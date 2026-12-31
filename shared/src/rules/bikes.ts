import { DOCKS, PARK_BOUNDS, type Dock } from '../park/index.js';

/**
 * Citi Bike rules (pure functions; the server owns the state).
 *
 * Every station from the real feed is a row of slots along the kerb. Each slot
 * has a console beside it: put your key fob in, the light reads yellow while it
 * checks (4 s), then green, and the bike is released. Ride into an empty slot
 * to return it. Classic bikes are Citi blue; e-bikes are dark blue with a
 * battery and pedal assist.
 */

export type BikeKind = 'classic' | 'ebike';
/** docked: locked in a slot. unlocking: fob in, yellow light. ready: green, free to take. ridden. parked: left out of a dock. */
export type BikeStatus = 'docked' | 'unlocking' | 'ready' | 'ridden' | 'parked';

export const BIKE = {
  unlockMs: 4000,
  /** A released bike nobody takes locks itself again after this long. */
  relockMs: 30000,
  /** How close your hand (or you, on desktop) must be to a console to use it, m. */
  consoleReach: 2.4,
  /** Ride within this of an empty slot to dock, m. */
  dockReach: 1.4,
  /** DockSlot spacing along the dock, m. */
  slotSpacing: 0.9,
  /** Share of each dock filled at the start, and of those, every Nth is an e-bike. */
  fill: 0.55,
  ebikeEvery: 3,
} as const;

export interface DockSlot { dockId: string; index: number; x: number; z: number; /** facing of a docked bike (front wheel into the dock) */ yaw: number }

/**
 * Slots for a dock. Stations on the avenues (Fifth, Central Park West) run north-south
 * along the kerb; on 59th and 110th Streets they run east-west. Bikes face the kerb.
 */
export function dockSlots(d: Dock): DockSlot[] {
  const { x0, x1, z0, z1 } = PARK_BOUNDS;
  // Nearest edge of the data box decides the orientation (the box is the park plus a margin on each side).
  const dx = Math.min(Math.abs(d.x - x0), Math.abs(d.x - x1)) / (x1 - x0);
  const dz = Math.min(Math.abs(d.z - z0), Math.abs(d.z - z1)) / (z1 - z0);
  const alongZ = d.id === 'met' || dx < dz;
  const n = Math.max(1, d.cap);
  const out: DockSlot[] = [];
  for (let i = 0; i < n; i++) {
    const t = (i - (n - 1) / 2) * BIKE.slotSpacing;
    // Front wheels toward the street side: east (+x) faces yaw -90° in the museum's frame.
    out.push(alongZ
      ? { dockId: d.id, index: i, x: d.x, z: d.z + t, yaw: d.x > (x0 + x1) / 2 ? -Math.PI / 2 : Math.PI / 2 }
      : { dockId: d.id, index: i, x: d.x + t, z: d.z, yaw: d.z > (z0 + z1) / 2 ? Math.PI : 0 });
  }
  return out;
}

export interface BikeInit { id: string; kind: BikeKind; dockId: string; slot: number; x: number; z: number; yaw: number }

/** The starting fleet: each dock part filled, every third bike an e-bike. Deterministic. */
export function initialFleet(docks: readonly Dock[] = DOCKS): BikeInit[] {
  const out: BikeInit[] = [];
  let n = 0;
  for (const d of docks) {
    const slots = dockSlots(d);
    const count = d.id === 'met' ? Math.min(slots.length, 8) : Math.round(slots.length * BIKE.fill);
    // Leave gaps spread along the dock so there are always empty slots to return to.
    for (let k = 0; k < count; k++) {
      const s = slots[Math.floor((k * slots.length) / count)];
      out.push({ id: `bike${n}`, kind: n % BIKE.ebikeEvery === 1 ? 'ebike' : 'classic', dockId: d.id, slot: s.index, x: s.x, z: s.z, yaw: s.yaw });
      n++;
    }
  }
  return out;
}

const slotCache = new Map<string, DockSlot[]>();
export function slotsOf(dockId: string): DockSlot[] {
  let s = slotCache.get(dockId);
  if (!s) {
    const d = DOCKS.find((x) => x.id === dockId);
    s = d ? dockSlots(d) : [];
    slotCache.set(dockId, s);
  }
  return s;
}

/** Console position for a slot: beside the bike's front wheel, toward the kerb. */
export function consolePos(s: DockSlot): [number, number] {
  const f = 0.95; // m ahead of the slot centre along the bike's facing
  return [s.x - Math.sin(s.yaw) * f, s.z - Math.cos(s.yaw) * f];
}

/** Nearest empty slot within reach of (x, z), given which slots are taken. */
export function nearestFreeSlot(x: number, z: number, taken: (dockId: string, index: number) => boolean, reach: number = BIKE.dockReach): DockSlot | null {
  let best: DockSlot | null = null, bestD = reach;
  for (const d of DOCKS) {
    if (Math.abs(d.x - x) > 30 || Math.abs(d.z - z) > 30) continue;
    for (const s of slotsOf(d.id)) {
      if (taken(s.dockId, s.index)) continue;
      const dist = Math.hypot(s.x - x, s.z - z);
      if (dist < bestD) { bestD = dist; best = s; }
    }
  }
  return best;
}

export interface BikeDynamics { top: number; pedal: number; assist: number; brake: number; drag: number; coast: number }

/** Riding feel: speeds in m/s (classic tops out around 15 mph, e-bike assist to about 18 mph). */
export const BIKE_DYNAMICS: Record<BikeKind, BikeDynamics> = {
  classic: { top: 6.8, pedal: 1.5, assist: 0, brake: 5, drag: 0.012, coast: 0.25 },
  ebike: { top: 8.0, pedal: 1.5, assist: 1.6, brake: 5, drag: 0.012, coast: 0.25 },
};

/**
 * One step of bike speed along the ground. effort 0..1 (pedalling), brake 0..1,
 * slope = rise per metre ahead (+ uphill). Gravity matters: Harlem Hill is real.
 */
export function bikeSpeedStep(kind: BikeKind, v: number, effort: number, brake: number, slope: number, dt: number): number {
  const k = BIKE_DYNAMICS[kind];
  const s = Math.max(-0.25, Math.min(0.25, slope));
  // Pedalling fades out toward top speed; the e-bike's assist pushes on up to its top.
  const pedalLeft = Math.max(0, 1 - Math.max(0, v) / k.top);
  let a = effort * (k.pedal * pedalLeft + k.assist * (v < k.top ? 1 : 0));
  a -= 9.81 * s * 0.9;                                  // hills
  a -= k.drag * v * Math.abs(v) + (effort < 0.05 ? k.coast : 0) * Math.sign(v);
  let nv = v + a * dt;
  if (brake > 0) {
    const b = k.brake * brake * dt;
    nv = Math.abs(nv) <= b ? 0 : nv - Math.sign(nv) * b;
  }
  // No riding backwards (except a slow roll back down a hill).
  return Math.max(-1.2, Math.min(k.top * 1.6, nv));
}
