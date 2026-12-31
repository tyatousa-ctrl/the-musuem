import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { MeshBVH } from 'three-mesh-bvh';
import { BUILDING } from '@museum/shared';
import { material, type MatKey } from '../sink';
import { seeded } from '../textures';
import { COVER, pts, type Line, type ParkData } from './data';

/**
 * Central Park at real scale, built from ParkData for a standalone headset:
 *  - terrain in 128 m chunks from the 4 m height grid, coloured by land cover,
 *    with light baked into vertex colours (the world is unlit, brief §9.2);
 *  - drives, paths, steps, the bridle path and city streets as ribbons on the ground;
 *  - lakes at their shoreline level; buildings extruded from their footprints;
 *  - instanced trees: a low-poly tree near you, two crossed cards further away;
 *  - a low stone wall along the park boundary with gaps where paths enter.
 * Everything is culled by distance (and hidden in fog); towers stay as a skyline.
 * Ground height for walking comes from the grid (ParkData.heightAt), not from
 * collision triangles; only walls and buildings are colliders.
 */

const CHUNK = 128;
const SUN = new THREE.Vector3(-0.55, 0.75, 0.35).normalize();

export interface Park {
  group: THREE.Group;
  collider: MeshBVH | null;
  data: ParkData;
  /** Show what is within drawDistance of the viewer. */
  update(viewer: THREE.Vector3): void;
  setDrawDistance(d: number): void;
  /** Walkable ground height at (x, z), or NaN where the museum's own floors apply. */
  groundAt(x: number, z: number): number;
  /** Is (x, z) open water deeper than wading? */
  isWater(x: number, z: number): boolean;
}

/** Areas the museum builder already draws: the building and the plaza and avenue in front. */
function museumOwns(x: number, z: number): boolean {
  if (x > BUILDING.x0 - 2 && x < BUILDING.x1 + 1 && z > BUILDING.z0 - 2 && z < BUILDING.z1 + 2) return true;
  if (x >= BUILDING.x1 && x < 62 && Math.abs(z) < 80) return true;   // the plaza
  if (x >= 56 && x < 102 && Math.abs(z) < 200) return true;          // sidewalks, Fifth Avenue, the block front
  return false;
}

// ─── geometry accumulators ───────────────────────────────────────────────────
class Acc {
  pos: number[] = []; nor: number[] = []; col: number[] = []; uv: number[] = []; idx: number[] = [];
  vert(x: number, y: number, z: number, n: THREE.Vector3, c: THREE.Color, u = x, v = z) {
    this.pos.push(x, y, z); this.nor.push(n.x, n.y, n.z); this.col.push(c.r, c.g, c.b); this.uv.push(u, v);
    return this.pos.length / 3 - 1;
  }
  quad(a: number, b: number, c: number, d: number) { this.idx.push(a, b, c, a, c, d); }
  get empty() { return this.idx.length === 0; }
  geometry(): THREE.BufferGeometry {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(this.pos, 3));
    g.setAttribute('normal', new THREE.Float32BufferAttribute(this.nor, 3));
    g.setAttribute('color', new THREE.Float32BufferAttribute(this.col, 3));
    g.setAttribute('uv', new THREE.Float32BufferAttribute(this.uv, 2));
    g.setIndex(this.pos.length / 3 > 65535 ? new THREE.Uint32BufferAttribute(this.idx, 1) : new THREE.Uint16BufferAttribute(this.idx, 1));
    g.computeBoundingSphere();
    return g;
  }
}

interface Chunk { cx: number; cz: number; center: THREE.Vector3; group: THREE.Group; near: THREE.Object3D[]; mid: THREE.Object3D[]; far: THREE.Object3D[] }

const UP = new THREE.Vector3(0, 1, 0);
const tmpN = new THREE.Vector3();
const tmpC = new THREE.Color();

/** Baked light for a surface normal: sky fill plus a soft sun. */
function shade(n: THREE.Vector3, base: THREE.Color, out: THREE.Color, ao = 1): THREE.Color {
  const sun = Math.max(0, n.dot(SUN));
  const k = (0.62 + 0.5 * sun) * ao;
  return out.copy(base).multiplyScalar(k);
}

const COVER_COLOUR: Record<number, THREE.Color> = {
  [COVER.city]: new THREE.Color(0xa9a59d),    // pavement
  [COVER.ground]: new THREE.Color(0x7d9a52),  // mixed grass and verge
  [COVER.lawn]: new THREE.Color(0x86ad55),    // mown lawn
  [COVER.woods]: new THREE.Color(0x5f6a3a),   // leaf litter under trees
  [COVER.rock]: new THREE.Color(0x8d8a82),    // Manhattan schist outcrop
  [COVER.water]: new THREE.Color(0x4a5a3c),   // lake bed (seen through water)
  [COVER.pitch]: new THREE.Color(0x92b25e),   // ball fields
};

export async function buildPark(data: ParkData, opts: { drawDistance: number; onProgress?: (s: string) => void }): Promise<Park> {
  const J = data.json;
  const group = new THREE.Group();
  group.name = 'park';
  const rand = seeded(1859); // the year the park opened
  const [bx0, bz0, bx1, bz1] = J.bounds;
  const ncx = Math.ceil((bx1 - bx0) / CHUNK), ncz = Math.ceil((bz1 - bz0) / CHUNK);
  const chunkOf = (x: number, z: number) => {
    const cx = Math.min(ncx - 1, Math.max(0, Math.floor((x - bx0) / CHUNK)));
    const cz = Math.min(ncz - 1, Math.max(0, Math.floor((z - bz0) / CHUNK)));
    return cz * ncx + cx;
  };
  // Per-chunk accumulators by material.
  const accs = new Map<number, Map<MatKey, Acc>>();
  const acc = (chunk: number, mat: MatKey) => {
    let m = accs.get(chunk);
    if (!m) { m = new Map(); accs.set(chunk, m); }
    let a = m.get(mat);
    if (!a) { a = new Acc(); m.set(mat, a); }
    return a;
  };
  const colliders: THREE.BufferGeometry[] = [];
  const yield_ = () => new Promise((r) => setTimeout(r, 0));

  // ── Path mask: grid cells a path or road runs through (no trees there, gaps in the wall).
  const mask = new Uint8Array(data.w * data.h);
  const markLine = (l: Line, half: number) => {
    const p = pts(l.p);
    for (let i = 0; i + 1 < p.length; i++) {
      const [ax, az] = p[i], [bx, bz] = p[i + 1];
      const len = Math.hypot(bx - ax, bz - az), steps = Math.max(1, Math.ceil(len / 2));
      for (let s = 0; s <= steps; s++) {
        const x = ax + ((bx - ax) * s) / steps, z = az + ((bz - az) * s) / steps;
        const r = Math.ceil(half / data.res);
        const ix = Math.round((x - data.x0) / data.res), iz = Math.round((z - data.z0) / data.res);
        for (let dz = -r; dz <= r; dz++) for (let dx = -r; dx <= r; dx++) {
          const jx = ix + dx, jz = iz + dz;
          if (jx >= 0 && jz >= 0 && jx < data.w && jz < data.h) mask[jz * data.w + jx] = 1;
        }
      }
    }
  };
  for (const l of J.drives) markLine(l, 5);
  for (const l of J.transverse) markLine(l, 5);
  for (const l of J.streets) markLine(l, (l.w ?? 11) / 2);
  for (const l of [...J.paths, ...J.steps, ...J.bridle]) markLine(l, 2);
  const masked = (x: number, z: number) => {
    const ix = Math.round((x - data.x0) / data.res), iz = Math.round((z - data.z0) / data.res);
    return ix >= 0 && iz >= 0 && ix < data.w && iz < data.h && mask[iz * data.w + ix] === 1;
  };

  // ── Terrain chunks.
  opts.onProgress?.('Laying out Central Park…');
  const H = (ix: number, iz: number) => data.heights[Math.min(data.h - 1, Math.max(0, iz)) * data.w + Math.min(data.w - 1, Math.max(0, ix))];
  const per = CHUNK / data.res;
  for (let cz = 0; cz < ncz; cz++) {
    for (let cx = 0; cx < ncx; cx++) {
      const a = acc(cz * ncx + cx, 'turf');
      const ix0 = Math.round((bx0 + cx * CHUNK - data.x0) / data.res), iz0 = Math.round((bz0 + cz * CHUNK - data.z0) / data.res);
      const idx = new Int32Array((per + 1) * (per + 1)).fill(-1);
      for (let j = 0; j <= per; j++) for (let i = 0; i <= per; i++) {
        const ix = ix0 + i, iz = iz0 + j;
        if (ix >= data.w || iz >= data.h) continue;
        const x = data.x0 + ix * data.res, z = data.z0 + iz * data.res;
        const y = H(ix, iz);
        tmpN.set(H(ix - 1, iz) - H(ix + 1, iz), 2 * data.res, H(ix, iz - 1) - H(ix, iz + 1)).normalize();
        const cov = data.cover[iz * data.w + ix];
        const base = COVER_COLOUR[cov] ?? COVER_COLOUR[COVER.ground];
        // Variation: a little noise so lawns don't look painted.
        tmpC.copy(base).multiplyScalar(0.92 + rand() * 0.14);
        const ao = cov === COVER.woods ? 0.82 : 1;
        idx[j * (per + 1) + i] = a.vert(x, y, z, tmpN, shade(tmpN, tmpC, tmpC, ao));
      }
      for (let j = 0; j < per; j++) for (let i = 0; i < per; i++) {
        const v00 = idx[j * (per + 1) + i], v10 = idx[j * (per + 1) + i + 1], v01 = idx[(j + 1) * (per + 1) + i], v11 = idx[(j + 1) * (per + 1) + i + 1];
        if (v00 < 0 || v10 < 0 || v01 < 0 || v11 < 0) continue;
        const x = data.x0 + (ix0 + i + 0.5) * data.res, z = data.z0 + (iz0 + j + 0.5) * data.res;
        if (museumOwns(x, z)) continue;
        a.quad(v00, v01, v11, v10);
      }
    }
    if (cz % 6 === 0) await yield_();
  }

  // ── Ribbons: drives, paths, streets.
  opts.onProgress?.('Paving the drives and paths…');
  const ribbon = (l: Line, width: number, mat: MatKey, colour: number, lift: number, gain = 1, skipMuseum = true) => {
    const p = pts(l.p);
    if (p.length < 2) return;
    // Resample every 2 m so the ribbon follows the ground.
    const s: [number, number][] = [];
    for (let i = 0; i + 1 < p.length; i++) {
      const [ax, az] = p[i], [bx, bz] = p[i + 1];
      const n = Math.max(1, Math.ceil(Math.hypot(bx - ax, bz - az) / 2));
      for (let k = 0; k < n; k++) s.push([ax + ((bx - ax) * k) / n, az + ((bz - az) * k) / n]);
    }
    s.push(p[p.length - 1]);
    // Bridges span between their ends instead of following the ground below.
    const h0 = data.heightAt(s[0][0], s[0][1]), h1 = data.heightAt(s[s.length - 1][0], s[s.length - 1][1]);
    const base = new THREE.Color(colour).multiplyScalar(gain);
    let prev: [number, number] | null = null;
    let run: Acc | null = null;
    let lastL = -1, lastR = -1;
    for (let i = 0; i < s.length; i++) {
      const [x, z] = s[i];
      if ((skipMuseum && museumOwns(x, z)) || !data.covers(x, z)) { prev = null; lastL = lastR = -1; continue; }
      const nx = s[Math.min(s.length - 1, i + 1)], pv = s[Math.max(0, i - 1)];
      let dx = nx[0] - pv[0], dz = nx[1] - pv[1];
      const len = Math.hypot(dx, dz) || 1; dx /= len; dz /= len;
      const t = i / (s.length - 1);
      const ground = data.heightAt(x, z);
      const y = (l.b ? Math.max(ground, h0 + (h1 - h0) * t) + 0.25 : ground) + lift;
      const ox = -dz * width / 2, oz = dx * width / 2;
      const a = acc(chunkOf(x, z), mat);
      if (a !== run) { run = a; lastL = lastR = -1; prev = null; }
      tmpC.copy(base).multiplyScalar(0.62 + 0.5 * Math.max(0, UP.dot(SUN)));
      const L = a.vert(x + ox, y, z + oz, UP, tmpC), R = a.vert(x - ox, y, z - oz, UP, tmpC);
      if (prev && lastL >= 0) a.quad(lastL, L, R, lastR);
      lastL = L; lastR = R; prev = [x, z];
    }
  };
  // The asphalt photo is balanced dark (city streets); vertex colours above 1 lift it
  // to the mid-grey of the park's drives and the paler grey of its footpaths.
  for (const l of J.streets) ribbon(l, l.w ?? 11, 'asphalt', 0xffffff, 0.06, 1.25);
  for (const l of J.transverse) ribbon(l, 9, 'asphalt', 0xffffff, 0.08, 1.4);
  for (const l of J.drives) ribbon(l, 9, 'asphalt', 0xf4f2ee, 0.1, 1.85);
  await yield_();
  for (const l of J.paths) ribbon(l, 3.2, 'asphalt', 0xf2efe8, 0.12, 2.45);
  for (const l of J.bridle) ribbon(l, 3.6, 'concrete', 0xd9b98c, 0.11, 1.05);
  for (const l of J.steps) ribbon(l, 3, 'stone', 0xd2cab8, 0.14);
  await yield_();

  // ── Lakes.
  opts.onProgress?.('Filling the Reservoir…');
  const waterMeshes: { mesh: THREE.Mesh; center: THREE.Vector3; radius: number }[] = [];
  for (const w of J.water) {
    const ring = pts(w.p);
    if (ring.length < 4 || w.y === undefined) continue;
    const contour = ring.slice(0, -1).map(([x, z]) => new THREE.Vector2(x, z));
    const tris = THREE.ShapeUtils.triangulateShape(contour, []);
    const a = new Acc();
    const c = new THREE.Color(0x5d7f8f);
    const vs = contour.map((v) => a.vert(v.x, w.y!, v.y, UP, c));
    for (const [i, j, k] of tris) a.idx.push(vs[i], vs[k], vs[j]);
    if (a.empty) continue;
    const g = a.geometry();
    const mesh = new THREE.Mesh(g, waterMaterial());
    mesh.name = `park:water:${w.n ?? ''}`;
    mesh.renderOrder = 2;
    group.add(mesh);
    waterMeshes.push({ mesh, center: g.boundingSphere!.center.clone(), radius: g.boundingSphere!.radius });
  }
  await yield_();

  // ── Buildings: walls and a flat roof. Towers also go into an always-on skyline.
  opts.onProgress?.('Raising Fifth Avenue and Central Park West…');
  const skyline = new Acc();
  const skylineColour = new THREE.Color(0xa9b3c0);
  for (const b of J.buildings) {
    const ring = pts(b.p);
    if (ring.length < 4) continue;
    let cxm = 0, czm = 0;
    for (const [x, z] of ring) { cxm += x; czm += z; }
    cxm /= ring.length; czm /= ring.length;
    if (museumOwns(cxm, czm)) continue;
    let ground = Infinity;
    for (const [x, z] of ring) { const h = data.heightAt(x, z); if (Number.isFinite(h)) ground = Math.min(ground, h); }
    if (!Number.isFinite(ground)) continue;
    const height = Math.max(4, b.h ?? 15);
    const top = ground + height;
    const inPark = !!b.park;
    const wallMat: MatKey = inPark ? 'stone' : 'facade';
    const wallTint = new THREE.Color(inPark ? 0xcfc6b4 : [0xd9c3a8, 0xc9b49c, 0xe3d6c2, 0xb79c86, 0xd0c8bc][Math.floor(rand() * 5)]);
    const tower = height >= 120;
    const target = tower ? skyline : acc(chunkOf(cxm, czm), wallMat);
    const roof = tower ? skyline : acc(chunkOf(cxm, czm), 'concrete');
    // Walls.
    const wallGeo = new Acc();
    for (let i = 0; i + 1 < ring.length; i++) {
      const [ax, az] = ring[i], [bx, bz] = ring[i + 1];
      const len = Math.hypot(bx - ax, bz - az);
      if (len < 0.2) continue;
      tmpN.set(bz - az, 0, -(bx - ax)).normalize();
      // Winding: the footprint may run either way; face outward from the centroid.
      const mx = (ax + bx) / 2 - cxm, mz = (az + bz) / 2 - czm;
      const flip = tmpN.x * mx + tmpN.z * mz < 0;
      if (flip) tmpN.multiplyScalar(-1);
      shade(tmpN, tower ? skylineColour : wallTint, tmpC);
      // u runs along the wall (metres), v up, for the facade texture.
      const v0 = target.vert(ax, ground - 1, az, tmpN, tmpC, 0, ground - 1);
      const v1 = target.vert(bx, ground - 1, bz, tmpN, tmpC, len, ground - 1);
      const v2 = target.vert(bx, top, bz, tmpN, tmpC, len, top);
      const v3 = target.vert(ax, top, az, tmpN, tmpC, 0, top);
      if (flip) target.quad(v0, v1, v2, v3); else target.quad(v0, v3, v2, v1);
      if (!tower) {
        // Collider: the same wall.
        const c0 = wallGeo.vert(ax, ground - 1, az, tmpN, tmpC), c1 = wallGeo.vert(bx, ground - 1, bz, tmpN, tmpC);
        const c2 = wallGeo.vert(bx, top, bz, tmpN, tmpC), c3 = wallGeo.vert(ax, top, az, tmpN, tmpC);
        wallGeo.quad(c0, c1, c2, c3);
      }
    }
    if (!wallGeo.empty && height < 60) colliders.push(wallGeo.geometry());
    // Roof.
    const contour = ring.slice(0, -1).map(([x, z]) => new THREE.Vector2(x, z));
    const tris = THREE.ShapeUtils.triangulateShape(contour, []);
    shade(UP, tower ? skylineColour : new THREE.Color(0x8e8b86), tmpC);
    const rv = contour.map((v) => roof.vert(v.x, top, v.y, UP, tmpC));
    for (const [i, j, k] of tris) roof.idx.push(rv[i], rv[k], rv[j]);
  }
  await yield_();

  // ── Park wall along the boundary, open where paths and drives come in.
  opts.onProgress?.('Building the park wall…');
  {
    const ring = pts(J.park);
    const wallTint = new THREE.Color(0x9c978d);
    for (let i = 0; i + 1 < ring.length; i++) {
      const [ax, az] = ring[i], [bx, bz] = ring[i + 1];
      const len = Math.hypot(bx - ax, bz - az);
      const n = Math.max(1, Math.ceil(len / 2));
      for (let k = 0; k < n; k++) {
        const x0 = ax + ((bx - ax) * k) / n, z0 = az + ((bz - az) * k) / n;
        const x1 = ax + ((bx - ax) * (k + 1)) / n, z1 = az + ((bz - az) * (k + 1)) / n;
        const mx = (x0 + x1) / 2, mz = (z0 + z1) / 2;
        if (masked(mx, mz) || museumOwns(mx, mz)) continue;
        const g0 = data.heightAt(x0, z0), g1 = data.heightAt(x1, z1);
        if (!Number.isFinite(g0) || !Number.isFinite(g1)) continue;
        const a = acc(chunkOf(mx, mz), 'stone');
        const dx = (x1 - x0) / (len / n || 1), dz = (z1 - z0) / (len / n || 1);
        const ox = -dz * 0.25, oz = dx * 0.25;
        const h = 0.8;
        // Two faces and a top: enough at walking distance.
        for (const side of [1, -1]) {
          tmpN.set(-dz * side, 0, dx * side);
          shade(tmpN, wallTint, tmpC);
          const p0 = a.vert(x0 + ox * side, g0 - 0.3, z0 + oz * side, tmpN, tmpC, k * 2, g0);
          const p1 = a.vert(x1 + ox * side, g1 - 0.3, z1 + oz * side, tmpN, tmpC, k * 2 + 2, g1);
          const p2 = a.vert(x1 + ox * side, g1 + h, z1 + oz * side, tmpN, tmpC, k * 2 + 2, g1 + h);
          const p3 = a.vert(x0 + ox * side, g0 + h, z0 + oz * side, tmpN, tmpC, k * 2, g0 + h);
          if (side > 0) a.quad(p0, p3, p2, p1); else a.quad(p0, p1, p2, p3);
        }
        shade(UP, wallTint, tmpC);
        const t0 = a.vert(x0 + ox, g0 + h, z0 + oz, UP, tmpC), t1 = a.vert(x1 + ox, g1 + h, z1 + oz, UP, tmpC);
        const t2 = a.vert(x1 - ox, g1 + h, z1 - oz, UP, tmpC), t3 = a.vert(x0 - ox, g0 + h, z0 - oz, UP, tmpC);
        a.quad(t0, t1, t2, t3);
        const cg = new THREE.BoxGeometry(Math.hypot(x1 - x0, z1 - z0) + 0.1, h + 0.3, 0.5);
        cg.rotateY(-Math.atan2(z1 - z0, x1 - x0));
        cg.translate(mx, (g0 + g1) / 2 + (h - 0.3) / 2, mz);
        colliders.push(cg);
      }
    }
  }
  await yield_();

  // ── Assemble chunk meshes.
  const chunks: Chunk[] = [];
  for (let cz = 0; cz < ncz; cz++) for (let cx = 0; cx < ncx; cx++) {
    const id = cz * ncx + cx;
    const g = new THREE.Group();
    g.name = `park:chunk:${cx},${cz}`;
    const m = accs.get(id);
    if (m) for (const [mat, a] of m) {
      if (a.empty) continue;
      const mesh = new THREE.Mesh(a.geometry(), material(mat));
      mesh.matrixAutoUpdate = false;
      g.add(mesh);
    }
    group.add(g);
    chunks.push({ cx, cz, center: new THREE.Vector3(bx0 + (cx + 0.5) * CHUNK, 0, bz0 + (cz + 0.5) * CHUNK), group: g, near: [], mid: [], far: [] });
  }
  // Ribbons are lifted 6-14 cm above the ground (shared materials: no polygon offset, it would move the museum's walls too).

  // ── Trees: mapped trees, then scattered through woods and along verges.
  opts.onProgress?.('Planting 18,000 trees…');
  const treeList: { x: number; z: number; y: number; s: number; tint: number }[] = [];
  const addTree = (x: number, z: number, scale: number) => {
    if (museumOwns(x, z) || masked(x, z)) return;
    const y = data.heightAt(x, z);
    if (!Number.isFinite(y)) return;
    const cov = data.coverAt(x, z);
    if (cov === COVER.water || cov === COVER.city || cov === COVER.rock || cov === COVER.pitch) return;
    treeList.push({ x, z, y, s: scale, tint: rand() });
  };
  for (let i = 0; i + 1 < J.trees.length; i += 2) addTree(J.trees[i], J.trees[i + 1], 0.8 + rand() * 0.6);
  for (let iz = 0; iz < data.h; iz++) for (let ix = 0; ix < data.w; ix++) {
    const cov = data.cover[iz * data.w + ix];
    const p = cov === COVER.woods ? 0.3 : cov === COVER.ground ? 0.05 : cov === COVER.lawn ? 0.004 : 0;
    if (p && rand() < p) addTree(data.x0 + (ix + rand() - 0.5) * data.res, data.z0 + (iz + rand() - 0.5) * data.res, 0.75 + rand() * 0.7);
  }
  // A broadleaf park tree (oak, plane, elm): a forked trunk and a canopy of irregular
  // clumps, lit brighter on top and darker underneath. Two levels of detail plus cards.
  const treeModel = (clumps: [number, number, number, number][], branches: boolean) => {
    const parts: THREE.BufferGeometry[] = [];
    const bark = new THREE.Color(0x4f4032);
    const paintTo = (g: THREE.BufferGeometry, fn: (y: number, n: THREE.Vector3) => THREE.Color) => {
      const geo = g.index ? g.toNonIndexed() : g;
      geo.deleteAttribute('uv');
      const pos = geo.attributes.position as THREE.BufferAttribute, nor = geo.attributes.normal as THREE.BufferAttribute;
      const cols = new Float32Array(pos.count * 3);
      for (let i = 0; i < pos.count; i++) { tmpN.fromBufferAttribute(nor, i); const c = fn(pos.getY(i), tmpN); cols.set([c.r, c.g, c.b], i * 3); }
      geo.setAttribute('color', new THREE.BufferAttribute(cols, 3));
      return geo;
    };
    const limb = (ax: number, ay: number, az: number, bx: number, by: number, bz: number, r0: number, r1: number) => {
      const a = new THREE.Vector3(ax, ay, az), b = new THREE.Vector3(bx, by, bz), len = a.distanceTo(b);
      const g = new THREE.CylinderGeometry(r1, r0, len, 5, 1); g.translate(0, len / 2, 0);
      g.applyQuaternion(new THREE.Quaternion().setFromUnitVectors(UP, b.clone().sub(a).normalize())); g.translate(ax, ay, az);
      parts.push(paintTo(g, (_y, n) => shade(n, bark, tmpC)));
    };
    limb(0, -0.3, 0, 0, 4.2, 0, 0.36, 0.26);
    if (branches) { limb(0, 3.9, 0, 1.5, 6.6, 0.4, 0.2, 0.1); limb(0, 3.9, 0, -1.3, 6.8, -0.6, 0.2, 0.1); limb(0, 4.0, 0, 0.2, 7.2, 1.4, 0.18, 0.09); }
    const leaf = new THREE.Color(0x5f8a3c), out = new THREE.Color();
    clumps.forEach(([x, y, z, r], k) => {
      const g = new THREE.IcosahedronGeometry(r, 0);
      // Lumpy, not a ball.
      const pp = g.attributes.position as THREE.BufferAttribute;
      for (let i = 0; i < pp.count; i++) {
        // Keyed by position so the corners shared between faces move together (no cracks).
        const hsh = Math.abs(Math.round(pp.getX(i) * 997) * 73856093 ^ Math.round(pp.getY(i) * 997) * 19349663 ^ Math.round(pp.getZ(i) * 997) * 83492791 ^ k * 2654435761);
        const j = 0.82 + ((hsh % 997) / 997) * 0.36;
        pp.setXYZ(i, pp.getX(i) * j, pp.getY(i) * j * 0.85, pp.getZ(i) * j);
      }
      g.computeVertexNormals();
      g.translate(x, y, z);
      const tone = 0.88 + ((k * 37) % 11) / 11 * 0.24;
      parts.push(paintTo(g, (py, n) => {
        const up = THREE.MathUtils.clamp((py - 5.5) / 5.5, 0, 1);           // darker inside and underneath
        const sun = Math.max(0, n.dot(SUN));
        return out.copy(leaf).multiplyScalar((0.5 + 0.35 * up + 0.35 * sun) * tone);
      }));
    });
    return mergeGeometries(parts)!;
  };
  const treeNear = treeModel([
    [0, 8.4, 0, 3.0], [2.4, 7.6, 0.6, 2.3], [-2.2, 7.8, -0.8, 2.4], [0.7, 7.4, 2.3, 2.2], [-0.8, 7.5, -2.4, 2.2],
    [1.4, 9.9, -0.6, 2.2], [-1.2, 10.1, 0.9, 2.0], [0.2, 6.5, 0.1, 2.4],
  ], true);
  const treeMid = treeModel([[0, 8.3, 0, 3.6], [2.0, 7.6, 0.4, 2.6], [-1.8, 7.9, -0.5, 2.6], [0.1, 9.9, 0.2, 2.5]], false);
  const treeFar = (() => {
    // Two crossed quads with a canopy blob and trunk, from a tiny canvas.
    const g = new THREE.BufferGeometry();
    const P: number[] = [], U: number[] = [];
    for (const r of [0, Math.PI / 2]) {
      const c = Math.cos(r) * 4.4, s = Math.sin(r) * 4.4;
      P.push(-c, 0, -s, c, 0, s, c, 12.5, s, -c, 0, -s, c, 12.5, s, -c, 12.5, -s);
      U.push(0, 0, 1, 0, 1, 1, 0, 0, 1, 1, 0, 1);
    }
    g.setAttribute('position', new THREE.Float32BufferAttribute(P, 3));
    g.setAttribute('uv', new THREE.Float32BufferAttribute(U, 2));
    return g;
  })();
  const nearMat = new THREE.MeshBasicMaterial({ vertexColors: true });
  const farMat = new THREE.MeshBasicMaterial({ map: treeCardTexture(), alphaTest: 0.5, side: THREE.DoubleSide });
  const byChunk = new Map<number, typeof treeList>();
  for (const t of treeList) { const c = chunkOf(t.x, t.z); if (!byChunk.has(c)) byChunk.set(c, []); byChunk.get(c)!.push(t); }
  const M = new THREE.Matrix4(), Q = new THREE.Quaternion(), S = new THREE.Vector3(), T = new THREE.Vector3();
  const tint = new THREE.Color();
  for (const [c, list] of byChunk) {
    const near = new THREE.InstancedMesh(treeNear, nearMat, list.length);
    const mid = new THREE.InstancedMesh(treeMid, nearMat, list.length);
    const far = new THREE.InstancedMesh(treeFar, farMat, list.length);
    list.forEach((t, i) => {
      Q.setFromAxisAngle(UP, t.tint * Math.PI * 2);
      // Each tree its own proportions: some broad, some tall.
      const w = 0.85 + ((t.tint * 9301) % 1) * 0.35, h = 0.85 + ((t.tint * 4973) % 1) * 0.4;
      S.set(t.s * w, t.s * h, t.s * w); T.set(t.x, t.y - 0.2, t.z);
      M.compose(T, Q, S);
      near.setMatrixAt(i, M); mid.setMatrixAt(i, M); far.setMatrixAt(i, M);
      tint.setHSL(0.24 + t.tint * 0.07, 0.25 + t.tint * 0.2, 0.82 + t.tint * 0.2);
      near.setColorAt(i, tint); mid.setColorAt(i, tint); far.setColorAt(i, tint);
    });
    near.computeBoundingSphere(); mid.computeBoundingSphere(); far.computeBoundingSphere();
    near.name = 'park:trees:near'; mid.name = 'park:trees:mid'; far.name = 'park:trees:far';
    chunks[c].group.add(near, mid, far);
    chunks[c].near.push(near); chunks[c].mid.push(mid); chunks[c].far.push(far);
  }

  // ── Skyline (always drawn, no fog: towers are visible from everywhere).
  if (!skyline.empty) {
    const sk = new THREE.Mesh(skyline.geometry(), new THREE.MeshBasicMaterial({ vertexColors: true, fog: false }));
    sk.name = 'park:skyline';
    group.add(sk);
  }

  // ── Colliders: walls and buildings (the ground is the height grid).
  let collider: MeshBVH | null = null;
  if (colliders.length) {
    const merged = mergeGeometries(colliders.map((g) => { const n = new THREE.BufferGeometry(); n.setAttribute('position', g.index ? g.toNonIndexed().attributes.position : g.attributes.position); return n; }), false);
    if (merged) collider = new MeshBVH(merged);
  }

  let drawDistance = opts.drawDistance;
  // Detailed trees in the chunks you're in or next to; simpler ones further out; cards beyond.
  const NEAR_TREES = 40, MID_TREES = 170;
  return {
    group, collider, data,
    setDrawDistance(d) { drawDistance = d; },
    update(viewer) {
      for (const ch of chunks) {
        const d = Math.hypot(ch.center.x - viewer.x, ch.center.z - viewer.z) - CHUNK * 0.71;
        const vis = d < drawDistance;
        ch.group.visible = vis;
        if (!vis) continue;
        const lod = d < NEAR_TREES ? 0 : d < MID_TREES ? 1 : 2;
        for (const o of ch.near) o.visible = lod === 0;
        for (const o of ch.mid) o.visible = lod === 1;
        for (const o of ch.far) o.visible = lod === 2;
      }
      for (const w of waterMeshes) w.mesh.visible = Math.hypot(w.center.x - viewer.x, w.center.z - viewer.z) - w.radius < drawDistance;
    },
    groundAt(x, z) {
      // Inside the building its own floors apply; the plaza and avenue are on the grid (flattened to -2.4).
      if (x > BUILDING.x0 - 1 && x < BUILDING.x1 && z > BUILDING.z0 - 1 && z < BUILDING.z1 + 1) return NaN;
      return data.heightAt(x, z);
    },
    isWater(x, z) {
      return data.coverAt(x, z) === COVER.water;
    },
  };
}

let waterMat: THREE.MeshBasicMaterial | null = null;
/**
 * Lake water: deep green-blue looking down, the sky at grazing angles (Fresnel), with
 * slow ripples that break up the reflection. Unlit and cheap: no reflection pass.
 */
function waterMaterial(): THREE.MeshBasicMaterial {
  if (waterMat) return waterMat;
  const m = new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.94 });
  const uniforms = { uTime: { value: 0 } };
  m.onBeforeCompile = (sh) => {
    sh.uniforms.uTime = uniforms.uTime;
    sh.vertexShader = sh.vertexShader
      .replace('#include <common>', '#include <common>\nvarying vec3 vWPos;')
      .replace('#include <project_vertex>', '#include <project_vertex>\n  vWPos = (modelMatrix * vec4(transformed, 1.0)).xyz;');
    sh.fragmentShader = sh.fragmentShader
      .replace('#include <common>', '#include <common>\nvarying vec3 vWPos;\nuniform float uTime;')
      .replace('#include <color_fragment>', `
        vec2 p = vWPos.xz;
        float r1 = sin(p.x * 0.9 + uTime * 0.8) * sin(p.y * 0.7 - uTime * 0.6);
        float r2 = sin(p.x * 2.3 - p.y * 1.7 + uTime * 1.3) * 0.5;
        vec3 n = normalize(vec3((r1 + r2) * 0.05, 1.0, (r1 - r2) * 0.05));
        vec3 V = normalize(cameraPosition - vWPos);
        float fres = 0.08 + 0.92 * pow(1.0 - max(dot(n, V), 0.0), 4.0);
        vec3 deep = vec3(0.16, 0.27, 0.27);
        vec3 sky = vec3(0.78, 0.86, 0.93);
        vec3 c = mix(deep, sky, fres);
        // A soft sun glint.
        vec3 R = reflect(-V, n);
        c += vec3(1.0, 0.95, 0.85) * pow(max(dot(R, normalize(vec3(-0.55, 0.75, 0.35))), 0.0), 120.0) * 0.6;
        diffuseColor.rgb = c;`);
  };
  m.userData.tick = (t: number) => { uniforms.uTime.value = t; };
  waterMat = m;
  return m;
}
/** Advance the lake ripples. */
export function tickWater(t: number) { (waterMat?.userData.tick as ((t: number) => void) | undefined)?.(t); }

/** A soft tree silhouette for the far cards: canopy blob over a trunk, white so instance colour tints it. */
function treeCardTexture(): THREE.CanvasTexture {
  const c = document.createElement('canvas');
  c.width = 128; c.height = 256;
  const g = c.getContext('2d')!;
  g.fillStyle = '#5a4838';
  g.beginPath(); g.moveTo(58, 256); g.lineTo(70, 256); g.lineTo(67, 120); g.lineTo(61, 120); g.fill();
  const r = seeded(7);
  // Canopy clumps, darker low and inside, lighter on top and to the sun side.
  for (let i = 0; i < 260; i++) {
    const a = r() * Math.PI * 2, d = Math.sqrt(r());
    const x = 64 + Math.cos(a) * d * 54, y = 88 + Math.sin(a) * d * 70;
    const up = 1 - y / 170, sun = (x - 40) / 90;
    const v = 70 + up * 70 + sun * 25 + r() * 25;
    g.fillStyle = `rgb(${Math.round(v * 0.72)},${Math.round(v * 1.05)},${Math.round(v * 0.5)})`;
    g.beginPath(); g.arc(x, y, 5 + r() * 9, 0, Math.PI * 2); g.fill();
  }
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  return t;
}
