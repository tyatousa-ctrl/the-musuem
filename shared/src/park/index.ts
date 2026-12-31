import { PARK_META } from './meta.js';

/**
 * Central Park at real scale (tools/fetch-park.py). The museum's frame: x east,
 * z south (-z is uptown along Fifth Avenue), metres. The park and the city
 * around it lie outside every museum room, so positions there are checked
 * against these bounds instead.
 */
export { PARK_META };

export interface Dock { id: string; name: string; x: number; z: number; cap: number }

const [bx0, bz0, bx1, bz1] = PARK_META.bounds as readonly number[];
export const PARK_BOUNDS = { x0: bx0, z0: bz0, x1: bx1, z1: bz1 };

/** Inside the area the park data covers (park plus the city blocks around it). */
export function inParkArea(x: number, z: number): boolean {
  return x >= bx0 && x <= bx1 && z >= bz0 && z <= bz1;
}

export const DOCKS: readonly Dock[] = PARK_META.docks as readonly Dock[];

/** The 6.1-mile loop's checkpoints (every 400 m, counter-clockwise from behind the Met). */
export const LOOP_CHECKPOINTS: [number, number][] = (() => {
  const c = PARK_META.loop.checkpoints as readonly number[];
  const out: [number, number][] = [];
  for (let i = 0; i + 1 < c.length; i += 2) out.push([c[i], c[i + 1]]);
  return out;
})();
export const LOOP_LENGTH = PARK_META.loop.length as number;

/** Game position <-> latitude/longitude (for credits, debugging and future data). */
export function toLatLon(x: number, z: number): [number, number] {
  const f = PARK_META.frame;
  const lx = x - f.tx, lz = z - f.tz;
  const e = lx * f.un - lz * f.ue;
  const n = -lx * f.ue - lz * f.un;
  const kx = Math.cos((f.lat0 * Math.PI) / 180) * 111320;
  return [f.lat0 + n / 110540, f.lon0 + e / kx];
}
