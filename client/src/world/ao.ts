import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { MeshBVH } from 'three-mesh-bvh';
import type { World } from './world';

/**
 * Ray-traced ambient occlusion, baked once and shipped (brief §9.2).
 *
 * The world's lighting is an analytic bake into vertex colours; it has no idea
 * that a corner, the underside of a cornice or the floor behind a column sees
 * less sky. `bakeAO` casts rays from every vertex of the museum's rooms against
 * the rooms' own drawn geometry and records how open each vertex is. It is slow
 * (a minute or two), so CI runs it in a headless browser (tools/bake-ao.ts) and
 * commits public/assets/bake/ao.bin. At load, `applyAO` multiplies it into the
 * vertex colours: no per-frame cost at all. The bake is keyed by the vertex
 * counts of every mesh; if the museum's geometry changes, a stale bake is
 * ignored until CI bakes again.
 */

const RAYS = 20;
const REACH = 2.6;      // m: occluders further away than this don't darken
const STRENGTH = 0.7;   // fully enclosed → 30 % brightness
/** Ceilings and soffits get a lighter touch: their big triangles smear vertex AO into bands. */
const DOWN_STRENGTH = 0.3;

/** Room meshes in a stable order: rooms in map order, meshes in build order. */
function bakeable(world: World): THREE.Mesh[] {
  const out: THREE.Mesh[] = [];
  for (const g of world.rooms.values()) {
    g.traverse((o) => {
      const m = o as THREE.Mesh;
      if (!m.isMesh || !m.geometry.attributes.color) return;
      const mat = m.material as THREE.MeshBasicMaterial;
      if (mat.transparent || !mat.vertexColors) return;
      // Paintings, labels and light-giving surfaces keep their own brightness.
      if (/:(emissive|labels|canvas\d*)$/.test(m.name)) return;
      out.push(m);
    });
  }
  return out;
}

function keyOf(meshes: THREE.Mesh[]): string {
  // FNV-1a over every mesh's vertex count.
  let h = 0x811c9dc5;
  for (const m of meshes) {
    const n = m.geometry.attributes.position.count;
    for (const b of [n & 255, (n >> 8) & 255, (n >> 16) & 255, (n >> 24) & 255]) { h ^= b; h = Math.imul(h, 0x01000193) >>> 0; }
  }
  return h.toString(16);
}

/** Cosine-weighted hemisphere directions around +Z (rotated onto each normal). */
const SAMPLES: THREE.Vector3[] = (() => {
  const out: THREE.Vector3[] = [];
  const golden = Math.PI * (3 - Math.sqrt(5));
  for (let i = 0; i < RAYS; i++) {
    const r = Math.sqrt((i + 0.5) / RAYS), a = i * golden;
    out.push(new THREE.Vector3(Math.cos(a) * r, Math.sin(a) * r, Math.sqrt(Math.max(0, 1 - r * r))));
  }
  return out;
})();

/** Bake (slow). Returns the key and one byte per vertex (255 = fully open). */
export async function bakeAO(world: World, onProgress?: (f: number) => void): Promise<{ key: string; counts: number[]; data: Uint8Array }> {
  const meshes = bakeable(world);
  const geos = meshes.map((m) => {
    const g = new THREE.BufferGeometry();
    const src = m.geometry.index ? m.geometry.toNonIndexed() : m.geometry;
    g.setAttribute('position', src.attributes.position.clone());
    g.applyMatrix4(m.matrixWorld);
    return g;
  });
  const bvh = new MeshBVH(mergeGeometries(geos, false)!);
  const total = meshes.reduce((s, m) => s + m.geometry.attributes.position.count, 0);
  const data = new Uint8Array(total);
  const ray = new THREE.Ray(), p = new THREE.Vector3(), n = new THREE.Vector3();
  const q = new THREE.Quaternion(), Z = new THREE.Vector3(0, 0, 1), d = new THREE.Vector3();
  let k = 0;
  for (const m of meshes) {
    const pos = m.geometry.attributes.position, nor = m.geometry.attributes.normal;
    for (let i = 0; i < pos.count; i++, k++) {
      p.fromBufferAttribute(pos, i).applyMatrix4(m.matrixWorld);
      n.fromBufferAttribute(nor, i).normalize();
      q.setFromUnitVectors(Z, n);
      // A per-vertex twist so neighbouring vertices don't share the same pattern (no banding).
      const twist = new THREE.Quaternion().setFromAxisAngle(n, ((i * 2654435761) % 6283) / 1000);
      ray.origin.copy(p).addScaledVector(n, 0.03);
      let occ = 0;
      for (const s of SAMPLES) {
        d.copy(s).applyQuaternion(q).applyQuaternion(twist);
        ray.direction.copy(d);
        const hit = bvh.raycastFirst(ray, THREE.DoubleSide);
        if (hit && hit.distance < REACH) occ += 1 - hit.distance / REACH;
      }
      const open = 1 - (n.y < -0.5 ? DOWN_STRENGTH : STRENGTH) * (occ / RAYS);
      data[k] = Math.round(Math.max(0, Math.min(1, open)) * 255);
    }
    onProgress?.(k / total);
    await new Promise((r) => setTimeout(r, 0));
  }
  return { key: keyOf(meshes), counts: meshes.map((m) => m.geometry.attributes.position.count), data };
}

/** Load the shipped bake and multiply it into the vertex colours. False if missing or stale. */
export async function applyAO(world: World): Promise<boolean> {
  try {
    const meta = await fetch('/assets/bake/ao.json');
    if (!meta.ok) return false;
    const { key } = (await meta.json()) as { key: string };
    const meshes = bakeable(world);
    if (key !== keyOf(meshes)) { console.info('[ao] bake is stale for this geometry; skipping'); return false; }
    const bin = await fetch('/assets/bake/ao.bin');
    if (!bin.ok) return false;
    const data = new Uint8Array(await bin.arrayBuffer());
    let k = 0;
    for (const m of meshes) {
      const col = m.geometry.attributes.color as THREE.BufferAttribute;
      for (let i = 0; i < col.count; i++, k++) {
        const a = (data[k] ?? 255) / 255;
        col.setXYZ(i, col.getX(i) * a, col.getY(i) * a, col.getZ(i) * a);
      }
      col.needsUpdate = true;
    }
    return true;
  } catch (err) {
    console.warn('[ao] not applied', err);
    return false;
  }
}
