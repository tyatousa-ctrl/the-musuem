/**
 * Central Park geometry from public/assets/park/park.json (tools/fetch-park.py):
 * the height grid, land cover, drives, paths, water, lawns, woods, rock,
 * buildings and mapped trees, all in the museum's frame (x east, z south, metres).
 */

export interface Line { p: number[]; n?: string; b?: number; w?: number }
export interface Poly { p: number[]; n?: string; y?: number; h?: number; park?: number }

export interface ParkJson {
  credit: string;
  park: number[];
  bounds: [number, number, number, number];
  height: { x0: number; z0: number; res: number; w: number; h: number; dm: string; cover: string };
  loop: number[];
  loopLength: number;
  drives: Line[]; transverse: Line[]; paths: Line[]; steps: Line[]; bridle: Line[]; streets: Line[];
  water: Poly[]; grass: Poly[]; woods: Poly[]; rock: Poly[]; pitches: Poly[]; buildings: Poly[];
  trees: number[];
}

/** Land cover codes on the height grid. */
export const COVER = { city: 0, ground: 1, lawn: 2, woods: 3, rock: 4, water: 5, pitch: 6 } as const;

export class ParkData {
  readonly x0: number; readonly z0: number; readonly res: number; readonly w: number; readonly h: number;
  readonly heights: Float32Array;
  readonly cover: Uint8Array;
  constructor(readonly json: ParkJson) {
    const g = json.height;
    this.x0 = g.x0; this.z0 = g.z0; this.res = g.res; this.w = g.w; this.h = g.h;
    const raw = Uint8Array.from(atob(g.dm), (c) => c.charCodeAt(0));
    const dm = new Int16Array(raw.buffer, raw.byteOffset, raw.byteLength / 2);
    this.heights = new Float32Array(dm.length);
    for (let i = 0; i < dm.length; i++) this.heights[i] = dm[i] / 10;
    this.cover = Uint8Array.from(atob(g.cover), (c) => c.charCodeAt(0));
  }

  /** Is (x, z) on the grid? */
  covers(x: number, z: number) {
    return x >= this.x0 && z >= this.z0 && x <= this.x0 + (this.w - 1) * this.res && z <= this.z0 + (this.h - 1) * this.res;
  }

  /** Ground height (bilinear), or NaN off the grid. */
  heightAt(x: number, z: number): number {
    const fx = (x - this.x0) / this.res, fz = (z - this.z0) / this.res;
    if (fx < 0 || fz < 0 || fx > this.w - 1 || fz > this.h - 1) return NaN;
    const ix = Math.min(this.w - 2, Math.floor(fx)), iz = Math.min(this.h - 2, Math.floor(fz));
    const tx = fx - ix, tz = fz - iz, i = iz * this.w + ix, H = this.heights;
    return (H[i] * (1 - tx) + H[i + 1] * tx) * (1 - tz) + (H[i + this.w] * (1 - tx) + H[i + this.w + 1] * tx) * tz;
  }

  /** Land cover at (x, z) (nearest cell). */
  coverAt(x: number, z: number): number {
    const ix = Math.round((x - this.x0) / this.res), iz = Math.round((z - this.z0) / this.res);
    if (ix < 0 || iz < 0 || ix >= this.w || iz >= this.h) return COVER.city;
    return this.cover[iz * this.w + ix];
  }
}

let cached: Promise<ParkData | null> | null = null;
/** Load the park once. Resolves to null if the data isn't there (the museum still works). */
export function loadPark(): Promise<ParkData | null> {
  cached ??= (async () => {
    try {
      const res = await fetch('/assets/park/park.json');
      if (!res.ok) return null;
      return new ParkData((await res.json()) as ParkJson);
    } catch (err) {
      console.warn('[park] no park data', err);
      return null;
    }
  })();
  return cached;
}

/** Flat [x, z, x, z, …] to points. */
export function pts(a: number[]): [number, number][] {
  const out: [number, number][] = [];
  for (let i = 0; i + 1 < a.length; i += 2) out.push([a[i], a[i + 1]]);
  return out;
}
