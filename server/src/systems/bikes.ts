import { BIKE, consolePos, initialFleet, nearestFreeSlot, slotsOf, type ServerEvents } from '@museum/shared';
import { BikeT, type PartyState, type PlayerT } from '../state/schema.js';

type Emit = <K extends keyof ServerEvents>(type: K, msg: ServerEvents[K]) => void;

/**
 * Citi Bikes (server-authoritative docks and ownership; the rider's client moves
 * the bike, like it moves its own head, and the server sanity-checks it).
 */
export class BikeSystem {
  /** groundY: the server has no park height grid; clients place docked bikes on their own ground. */
  constructor(private state: PartyState, private emit: Emit, private groundY: (x: number, z: number) => number = () => 0) {
    for (const b of initialFleet()) {
      const s = new BikeT();
      s.id = b.id; s.kind = b.kind; s.status = 'docked'; s.dockId = b.dockId; s.slot = b.slot;
      s.x = b.x; s.z = b.z; s.yaw = b.yaw; s.y = this.groundY(b.x, b.z);
      state.bikes.set(b.id, s);
    }
  }

  ridingOf(p: PlayerT): BikeT | undefined {
    for (const b of this.state.bikes.values()) if (b.rider === p.id) return b;
    return undefined;
  }

  private taken = (dockId: string, index: number) => {
    for (const b of this.state.bikes.values()) {
      if (b.dockId === dockId && b.slot === index && (b.status === 'docked' || b.status === 'unlocking' || b.status === 'ready')) return true;
    }
    return false;
  };

  private canAct(p: PlayerT) { return p.status === 'active'; }

  /** Fob into the console beside a docked bike. */
  unlock(p: PlayerT, bikeId: string) {
    const b = this.state.bikes.get(bikeId);
    const deny = () => this.emit('bike', { type: 'denied', bikeId, pos: [p.head.px, p.head.py, p.head.pz], playerId: p.id });
    if (!b || b.status !== 'docked' || !this.canAct(p) || this.ridingOf(p)) return deny();
    // One bike at a time: a fob already reading another console is cancelled.
    for (const o of this.state.bikes.values()) if (o.unlockBy === p.id && (o.status === 'unlocking' || o.status === 'ready')) { o.status = 'docked'; o.unlockBy = ''; o.until = 0; }
    const slot = slotsOf(b.dockId)[b.slot];
    if (!slot) return deny();
    const [cx, cz] = consolePos(slot);
    if (Math.hypot(p.head.px - cx, p.head.pz - cz) > BIKE.consoleReach) return deny();
    b.status = 'unlocking'; b.unlockBy = p.id; b.until = Date.now() + BIKE.unlockMs;
    this.emit('bike', { type: 'unlocking', bikeId, pos: [cx, b.y + 1, cz], playerId: p.id });
  }

  /** Take a released bike (yours) or a parked one. */
  mount(p: PlayerT, bikeId: string) {
    const b = this.state.bikes.get(bikeId);
    if (!b || !this.canAct(p) || this.ridingOf(p)) return;
    const mine = b.status === 'ready' && b.unlockBy === p.id;
    if (!mine && b.status !== 'parked') return;
    if (Math.hypot(p.head.px - b.x, p.head.pz - b.z) > 3) return;
    b.status = 'ridden'; b.rider = p.id; b.unlockBy = ''; b.until = 0; b.dockId = ''; b.slot = -1; b.speed = 0;
  }

  /** The rider's bike pose. */
  ride(p: PlayerT, m: { x: number; y: number; z: number; yaw: number; speed: number }) {
    const b = this.ridingOf(p);
    if (!b) return;
    const v = [m.x, m.y, m.z, m.yaw, m.speed];
    if (!v.every(Number.isFinite)) return;
    if (Math.hypot(m.x - b.x, m.z - b.z) > 25 || Math.abs(m.speed) > 14) return;
    b.x = m.x; b.y = m.y; b.z = m.z; b.yaw = m.yaw; b.speed = m.speed;
  }

  /** Get off: the bike stays where it is. */
  leave(p: PlayerT) {
    const b = this.ridingOf(p);
    if (!b) return;
    b.status = 'parked'; b.rider = ''; b.speed = 0;
  }

  /** Ride into an empty slot. */
  dock(p: PlayerT) {
    const b = this.ridingOf(p);
    if (!b) return;
    const s = nearestFreeSlot(b.x, b.z, this.taken);
    if (!s) return;
    b.status = 'docked'; b.rider = ''; b.speed = 0; b.dockId = s.dockId; b.slot = s.index;
    b.x = s.x; b.z = s.z; b.yaw = s.yaw; b.y = this.groundY(s.x, s.z);
    this.emit('bike', { type: 'docked', bikeId: b.id, pos: [s.x, b.y + 0.5, s.z], playerId: p.id });
  }

  /** A race: put the player on a fresh bike of their own (not from a dock). */
  giveRaceBike(p: PlayerT, kind: 'classic' | 'ebike', x: number, z: number, yaw: number) {
    this.leave(p);
    const id = `race-${p.id}`;
    let b = this.state.bikes.get(id);
    if (!b) { b = new BikeT(); b.id = id; this.state.bikes.set(id, b); }
    b.kind = kind; b.status = 'ridden'; b.rider = p.id; b.dockId = ''; b.slot = -1;
    b.x = x; b.z = z; b.yaw = yaw; b.y = this.groundY(x, z); b.speed = 0; b.battery = 100; b.unlockBy = ''; b.until = 0;
  }

  /** After a race: race bikes go away (the docks keep theirs). */
  removeRaceBikes() {
    for (const id of [...this.state.bikes.keys()]) if (id.startsWith('race-')) this.state.bikes.delete(id);
  }

  /** A rider left the party: their bike is left parked. */
  dropRider(p: PlayerT) { this.leave(p); }

  tick() {
    const now = Date.now();
    for (const b of this.state.bikes.values()) {
      if (b.status === 'unlocking' && now >= b.until) {
        b.status = 'ready'; b.until = now + BIKE.relockMs;
        this.emit('bike', { type: 'unlocked', bikeId: b.id, pos: [b.x, b.y + 1, b.z], playerId: b.unlockBy });
      } else if (b.status === 'ready' && now >= b.until) {
        b.status = 'docked'; b.unlockBy = ''; b.until = 0;
        this.emit('bike', { type: 'relocked', bikeId: b.id, pos: [b.x, b.y + 1, b.z], playerId: '' });
      } else if (b.status === 'ridden' && b.kind === 'ebike' && b.speed > 1) {
        // About 25 km of range: plenty for several laps of the loop.
        b.battery = Math.max(0, b.battery - (b.speed * 0.05) / 250);
      }
    }
  }
}
