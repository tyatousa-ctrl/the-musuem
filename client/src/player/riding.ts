import * as THREE from 'three';
import type { MeshBVH } from 'three-mesh-bvh';
import { BIKE, bikeSpeedStep, consolePos, initialFleet, nearestFreeSlot, slotsOf, type BikeKind, type Hand } from '@museum/shared';
import type { Actions } from './input';
import type { Player } from './player';
import type { TrackedHand } from './hands';
import { resolveCapsule } from './collision';
import { bikeGeometry, bikeMaterial, buildDocks, fobGeometry, GRIPS, LIGHT, WHEELBASE } from '../world/park/bikes';

/**
 * Citi Bikes on the client: draws the fleet and docks, runs the key fob on your
 * hip, and rides your bike.
 *
 * Unlocking (VR): grab the fob from your left hip, push it into the console beside
 * a docked bike. The light reads yellow for 4 s, then green: grab a handlebar to
 * take the bike. Desktop: E at a console, then E at the bike.
 * Riding (VR): hold both grips and turn the bars to steer; right trigger pedals,
 * left trigger brakes (or the left stick). A / Space gets off: near an empty slot
 * and slow, the bike docks; otherwise it's left parked.
 */

export interface BikeEnv {
  groundAt(x: number, z: number): number;
  isWater(x: number, z: number): boolean;
  colliders: MeshBVH[];
  send(type: 'bikeUnlock' | 'bikeMount' | 'bikeLeave' | 'bikeDock', payload: Record<string, unknown>): void;
  sendRide(x: number, y: number, z: number, yaw: number, speed: number): void;
  haptic(hand: Hand, strength: number, ms: number): void;
  hint(text: string): void;
}

interface View { mesh: THREE.Mesh; kind: BikeKind; pos: THREE.Vector3; yaw: number }
interface Riding { id: string; kind: BikeKind; pos: THREE.Vector3; yaw: number; speed: number; steer: number }

const FOB_REACH = 0.16;       // m, hand to fob / fob to console key slot
const GRIP_REACH = 0.24;      // m, hand to a handlebar grip
const DRAW = 160;             // m, bikes drawn within
const MAX_YAW_RATE = 1.3;     // rad/s, kept gentle for comfort
const tmp = new THREE.Vector3(), tmp2 = new THREE.Vector3();
const UP = new THREE.Vector3(0, 1, 0);

/** Yaw (bike/player convention: 0 looks -z) of a bike-frame offset rotated into the world. */
function local(v: THREE.Vector3, pos: THREE.Vector3, yaw: number, out: THREE.Vector3) {
  return out.copy(v).applyAxisAngle(UP, yaw).add(pos);
}

export class BikeController {
  readonly group = new THREE.Group();
  private views = new Map<string, View>();
  private lights: THREE.InstancedMesh;
  private lightSlots: { key: string; pos: THREE.Vector3 }[] = [];
  private fob: THREE.Mesh;
  private fobHand: Hand | null = null;
  private fobAt: { bikeId: string; pos: THREE.Vector3; until: number } | null = null;
  private riding: Riding | null = null;
  private sendTimer = 0;
  private prevGrab: Record<Hand, boolean> = { left: false, right: false };
  private hintCooldown = 0;
  private time = 0;
  private offline: [string, BikeState][] | null = null;
  /** Race countdown: brakes on, no pedalling. */
  private frozen = false;

  constructor(private player: Player, private env: BikeEnv) {
    this.group.name = 'bikes';
    const docks = buildDocks(env.groundAt);
    this.group.add(docks.group);
    const lightGeo = new THREE.BoxGeometry(0.05, 0.03, 0.05);
    this.lights = new THREE.InstancedMesh(lightGeo, new THREE.MeshBasicMaterial({ toneMapped: false }), docks.lights.length);
    docks.lights.forEach((l, i) => {
      this.lightSlots.push({ key: `${l.slot.dockId}:${l.slot.index}`, pos: l.pos });
      this.lights.setMatrixAt(i, new THREE.Matrix4().makeTranslation(l.pos.x, l.pos.y, l.pos.z));
      this.lights.setColorAt(i, LIGHT.off);
    });
    this.lights.name = 'bikes:lights';
    this.group.add(this.lights);
    this.fob = new THREE.Mesh(fobGeometry(), bikeMaterial);
    this.fob.name = 'bikes:fob';
    this.group.add(this.fob);
  }

  get isRiding() { return !!this.riding; }

  private ground(x: number, z: number) { const h = this.env.groundAt(x, z); return Number.isFinite(h) ? h : NaN; }

  private hint(t: string) { if (this.hintCooldown <= 0) { this.env.hint(t); this.hintCooldown = 4; } }

  /** Call before Player.update each frame. */
  update(dt: number, a: Actions, state: { bikes?: { forEach(fn: (b: BikeState, id: string) => void): void } } | undefined, myId: string, hands: Record<Hand, TrackedHand>, xr: boolean, head: THREE.Vector3, frozen = false) {
    this.time += dt;
    this.frozen = frozen;
    this.hintCooldown -= dt;
    this.myId = myId;
    const bikes: [string, BikeState][] = [];
    state?.bikes?.forEach((b, id) => bikes.push([id, b]));
    // Offline (no server): show the starting fleet in its docks.
    if (!bikes.length) {
      this.offline ??= initialFleet().map((f) => [f.id, { id: f.id, kind: f.kind, status: 'docked', dockId: f.dockId, slot: f.slot, x: f.x, y: 0, z: f.z, yaw: f.yaw, speed: 0, rider: '', unlockBy: '', until: 0, battery: 100 }]);
      bikes.push(...this.offline);
    }
    const bySlot = new Map<string, BikeState>();
    for (const [, b] of bikes) if (b.dockId && b.slot >= 0) bySlot.set(`${b.dockId}:${b.slot}`, b);
    const grabEdge = (h: Hand) => { const held = h === 'left' ? a.grabLeft : a.grabRight; const edge = held && !this.prevGrab[h]; return edge; };
    const edges: Record<Hand, boolean> = { left: grabEdge('left'), right: grabEdge('right') };
    this.prevGrab = { left: a.grabLeft, right: a.grabRight };

    // ── Server says who rides what.
    const mine = myId ? bikes.find(([, b]) => b.rider === myId) : undefined; // offline: nobody rides
    if (mine && !this.riding) {
      const [id, b] = mine;
      const g = this.ground(b.x, b.z);
      this.riding = { id, kind: b.kind as BikeKind, pos: new THREE.Vector3(b.x, Number.isFinite(g) ? g : b.y, b.z), yaw: b.yaw, speed: 0, steer: 0 };
      this.fobAt = null; this.fobHand = null;
      this.hint(xr ? 'Hold both grips to steer · right trigger pedals · A to get off' : 'W pedal · S brake · A/D steer · Space to get off');
    } else if (!mine && this.riding) {
      this.stopRiding(false);
    }

    if (this.riding) this.ride(dt, a, hands, xr);
    else this.onFoot(a, edges, hands, xr, head, bikes, bySlot);

    // ── Draw the fleet.
    const seen = new Set<string>();
    for (const [id, b] of bikes) {
      seen.add(id);
      let v = this.views.get(id);
      if (!v) {
        v = { mesh: new THREE.Mesh(bikeGeometry(b.kind as BikeKind), bikeMaterial), kind: b.kind as BikeKind, pos: new THREE.Vector3(b.x, b.y, b.z), yaw: b.yaw };
        v.mesh.matrixAutoUpdate = false;
        this.group.add(v.mesh);
        this.views.set(id, v);
      }
      if (this.riding?.id === id) { v.pos.copy(this.riding.pos); v.yaw = this.riding.yaw; }
      else if (b.status === 'ridden') {
        // Someone else's bike: ease toward the latest pose.
        const k = Math.min(1, dt * 10);
        v.pos.lerp(tmp.set(b.x, b.y, b.z), k);
        v.yaw += Math.atan2(Math.sin(b.yaw - v.yaw), Math.cos(b.yaw - v.yaw)) * k;
      } else {
        const g = this.ground(b.x, b.z);
        v.pos.set(b.x, Number.isFinite(g) ? g : b.y, b.z); v.yaw = b.yaw;
      }
      const vis = Math.hypot(v.pos.x - head.x, v.pos.z - head.z) < DRAW;
      v.mesh.visible = vis;
      if (vis) { v.mesh.matrix.makeRotationY(v.yaw).setPosition(v.pos); v.mesh.matrixWorldNeedsUpdate = true; }
    }
    for (const [id, v] of this.views) if (!seen.has(id)) { this.group.remove(v.mesh); this.views.delete(id); }

    // ── Console lights near you.
    const blink = Math.sin(this.time * 10) > 0;
    this.lightSlots.forEach((l, i) => {
      if (Math.abs(l.pos.x - head.x) > 80 || Math.abs(l.pos.z - head.z) > 80) return;
      const b = bySlot.get(l.key);
      const c = !b ? LIGHT.off : b.status === 'unlocking' ? (blink ? LIGHT.reading : LIGHT.off) : b.status === 'ready' ? LIGHT.free : LIGHT.locked;
      this.lights.setColorAt(i, c);
    });
    if (this.lights.instanceColor) this.lights.instanceColor.needsUpdate = true;

    // ── The fob: on your hip, in your hand, or in a console.
    if (this.fobAt) {
      this.fob.position.copy(this.fobAt.pos);
      const b = bikes.find(([id]) => id === this.fobAt!.bikeId)?.[1];
      if (performance.now() > this.fobAt.until || !b || b.status === 'ready' || b.status === 'ridden') this.fobAt = null;
    } else if (this.fobHand) {
      const h = hands[this.fobHand];
      this.fob.position.copy(h.pos); this.fob.quaternion.copy(h.quat);
    } else {
      // Left hip: below and left of the head, turned with it.
      const yaw = this.player.yaw;
      tmp.set(-0.2, 0, 0.05).applyAxisAngle(UP, yaw);
      this.fob.position.set(head.x + tmp.x, head.y - 0.78, head.z + tmp.z);
      this.fob.rotation.set(0, yaw, 0);
    }
    this.fob.visible = !this.riding && (xr || !!this.fobAt);
  }

  private onFoot(a: Actions, edges: Record<Hand, boolean>, hands: Record<Hand, TrackedHand>, xr: boolean, head: THREE.Vector3, bikes: [string, BikeState][], bySlot: Map<string, BikeState>) {
    // Bikes you may take: released to you (green), or parked out of a dock.
    const takeable = bikes.filter(([, b]) => (b.status === 'ready' && b.unlockBy === this.myId) || b.status === 'parked');
    const near = (x: number, z: number, r: number) => Math.hypot(x - head.x, z - head.z) < r;

    if (xr) {
      // Take the fob off your hip.
      for (const h of ['left', 'right'] as Hand[]) {
        const hand = hands[h];
        if (edges[h] && !hand.heldId && !this.fobHand && hand.pos.distanceTo(this.fob.position) < FOB_REACH) {
          this.fobHand = h; this.env.haptic(h, 0.3, 30);
        }
      }
      if (this.fobHand && !(this.fobHand === 'left' ? a.grabLeft : a.grabRight)) this.fobHand = null;
      // Fob into a console's key slot.
      if (this.fobHand) {
        const target = this.consoleNear(this.fob.position, FOB_REACH + 0.12, bySlot);
        if (target) {
          this.env.send('bikeUnlock', { bikeId: target.bikeId });
          this.env.haptic(this.fobHand, 0.7, 60);
          this.fobAt = { bikeId: target.bikeId, pos: target.pos, until: performance.now() + BIKE.unlockMs + 2500 };
          this.fobHand = null;
        }
      }
      // Grab a handlebar to take a bike.
      for (const h of ['left', 'right'] as Hand[]) {
        if (!edges[h] || hands[h].heldId || this.fobHand === h) continue;
        for (const [id, b] of takeable) {
          if (!near(b.x, b.z, 3)) continue;
          const pos = tmp2.set(b.x, this.ground(b.x, b.z) || b.y, b.z);
          if (local(GRIPS.left, pos, b.yaw, tmp).distanceTo(hands[h].pos) < GRIP_REACH || local(GRIPS.right, pos, b.yaw, tmp).distanceTo(hands[h].pos) < GRIP_REACH) {
            this.env.send('bikeMount', { bikeId: id });
            this.env.haptic(h, 0.5, 50);
            break;
          }
        }
      }
    } else if (a.grabRightPressed) {
      // Desktop: E at a console puts the fob in; E at a released or parked bike takes it.
      const forward = new THREE.Vector3(-Math.sin(this.player.yaw), 0, -Math.cos(this.player.yaw));
      const bike = takeable.find(([, b]) => near(b.x, b.z, 2.4));
      if (bike) this.env.send('bikeMount', { bikeId: bike[0] });
      else {
        const target = this.consoleNear(tmp.copy(head).addScaledVector(forward, 0.9).setY(head.y - 0.6), 1.6, bySlot);
        if (target) {
          this.env.send('bikeUnlock', { bikeId: target.bikeId });
          this.fobAt = { bikeId: target.bikeId, pos: target.pos, until: performance.now() + BIKE.unlockMs + 2500 };
        }
      }
    }
    // A nudge when you walk up to a dock.
    if (!this.fobAt) {
      const c = this.consoleNear(tmp.copy(head).setY(head.y - 0.6), 2.2, bySlot);
      if (c) this.hint(xr ? 'Take the key fob from your left hip and put it in the console' : 'Press E to put your key fob in the console');
    }
  }

  /** Who "you" are (set each frame), so a released bike can be matched to your fob. */
  private myId = '';

  /** The docked bike whose console key slot is nearest to `p`, within `r`. */
  private consoleNear(p: THREE.Vector3, r: number, bySlot: Map<string, BikeState>): { bikeId: string; pos: THREE.Vector3 } | null {
    let best: { bikeId: string; pos: THREE.Vector3 } | null = null, bestD = r;
    for (const [key, b] of bySlot) {
      if (b.status !== 'docked') continue;
      if (Math.abs(b.x - p.x) > 4 || Math.abs(b.z - p.z) > 4) continue;
      const [dockId, idx] = key.split(':');
      const s = slotsOf(dockId)[Number(idx)];
      if (!s) continue;
      const [cx, cz] = consolePos(s);
      const g = this.ground(cx, cz);
      const slotPos = new THREE.Vector3(0, 0.94, 0.12).applyAxisAngle(UP, s.yaw).add(new THREE.Vector3(cx, Number.isFinite(g) ? g : b.y, cz));
      const d = slotPos.distanceTo(p);
      if (d < bestD) { bestD = d; best = { bikeId: b.id, pos: slotPos }; }
    }
    return best && best.bikeId ? best : null;
  }

  private ride(dt: number, a: Actions, hands: Record<Hand, TrackedHand>, xr: boolean) {
    const r = this.riding!;
    // Inputs.
    let steerTarget = -a.move.x * 0.45;
    let effort = Math.max(0, a.move.y);
    let brake = Math.max(0, -a.move.y);
    if (xr) {
      const gl = local(GRIPS.left, r.pos, r.yaw, new THREE.Vector3()), gr = local(GRIPS.right, r.pos, r.yaw, new THREE.Vector3());
      const onL = a.grabLeft && hands.left.pos.distanceTo(gl) < 0.35, onR = a.grabRight && hands.right.pos.distanceTo(gr) < 0.35;
      if (onL && onR) {
        // Turn the bars: the angle of the line from left hand to right hand, in the bike's frame.
        const d = tmp.subVectors(hands.right.pos, hands.left.pos).applyAxisAngle(UP, -r.yaw);
        steerTarget = THREE.MathUtils.clamp(Math.atan2(-d.z, d.x), -0.6, 0.6);
      }
      if (a.useRight) effort = 1;
      if (a.useLeft) brake = 1;
    } else if (effort > 0) effort = a.sprint ? 1 : 0.75;
    if (this.frozen) { effort = 0; brake = 1; }
    r.steer += (steerTarget - r.steer) * Math.min(1, dt * 8);

    // Hills: rise over the next metre.
    const fx = -Math.sin(r.yaw), fz = -Math.cos(r.yaw);
    const g0 = this.ground(r.pos.x, r.pos.z), g1 = this.ground(r.pos.x + fx, r.pos.z + fz);
    const slope = Number.isFinite(g0) && Number.isFinite(g1) ? g1 - g0 : 0;
    r.speed = bikeSpeedStep(r.kind, r.speed, effort, brake, slope, dt);
    const yawRate = THREE.MathUtils.clamp((r.speed * Math.tan(r.steer)) / WHEELBASE, -MAX_YAW_RATE, MAX_YAW_RATE);
    r.yaw += yawRate * dt;

    // Move, then push out of walls (a bump costs most of your speed).
    const nx = r.pos.x + -Math.sin(r.yaw) * r.speed * dt, nz = r.pos.z + -Math.cos(r.yaw) * r.speed * dt;
    const g = this.ground(nx, nz);
    if (!Number.isFinite(g) || this.env.isWater(nx, nz)) {
      r.speed = 0;
    } else {
      tmp.set(nx, Math.max(g, r.pos.y - 0.5), nz);
      let bumped = false;
      for (const c of this.env.colliders) {
        const before = tmp.clone();
        resolveCapsule(c, tmp, 0.42, 1.7);
        if (Math.hypot(tmp.x - before.x, tmp.z - before.z) > 0.02) bumped = true;
      }
      if (bumped) {
        r.speed *= -0.15;
        if (xr) { this.env.haptic('left', 0.8, 90); this.env.haptic('right', 0.8, 90); }
      }
      r.pos.set(tmp.x, Math.max(g, tmp.y), tmp.z);
    }

    this.player.ride = { x: r.pos.x, y: r.pos.y, z: r.pos.z, yaw: r.yaw, vx: -Math.sin(r.yaw) * r.speed, vz: -Math.cos(r.yaw) * r.speed };
    this.sendTimer -= dt;
    if (this.sendTimer <= 0) { this.sendTimer = 1 / 15; this.env.sendRide(r.pos.x, r.pos.y, r.pos.z, r.yaw, r.speed); }

    // Getting off.
    if (a.jumpPressed) {
      const slot = Math.abs(r.speed) < 1.6 ? nearestFreeSlot(r.pos.x, r.pos.z, () => false, BIKE.dockReach + 0.6) : null;
      this.env.sendRide(r.pos.x, r.pos.y, r.pos.z, r.yaw, 0);
      this.env.send(slot ? 'bikeDock' : 'bikeLeave', {});
      this.stopRiding(true);
    }
  }

  private stopRiding(stepOff: boolean) {
    const r = this.riding;
    this.riding = null;
    this.player.ride = null;
    if (r && stepOff) {
      // Step off to the left of the bike.
      const x = r.pos.x + Math.cos(r.yaw) * -0.8, z = r.pos.z - Math.sin(r.yaw) * -0.8;
      const g = this.ground(x, z);
      this.player.placeAt(x, Number.isFinite(g) ? g : r.pos.y, z);
    }
  }
}

/** The synced bike fields the client reads. */
export interface BikeState {
  id: string; kind: string; status: string; dockId: string; slot: number;
  x: number; y: number; z: number; yaw: number; speed: number; rider: string; unlockBy: string; until: number; battery: number;
}
