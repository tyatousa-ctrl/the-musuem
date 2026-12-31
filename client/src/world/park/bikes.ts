import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { DOCKS, consolePos, slotsOf, type BikeKind, type DockSlot } from '@museum/shared';

/**
 * Citi Bike models and docks, built from simple parts with colours baked into
 * vertices (one draw call per bike, one per dock). A bike faces -z in its own
 * frame, like the player; yaw 0 points uptown.
 */

const SUN = new THREE.Vector3(-0.55, 0.75, 0.35).normalize();
export const WHEEL_R = 0.33;
export const WHEELBASE = 1.1;
/** Handlebar grips in the bike's frame (where VR hands hold on). */
export const GRIPS = { left: new THREE.Vector3(-0.3, 1.04, -0.36), right: new THREE.Vector3(0.3, 1.04, -0.36) };
/** Where the rider's feet are (the rig sits here), in the bike's frame. */
export const SADDLE_FLOOR = new THREE.Vector3(0, 0.12, 0.12);

const CITI_BLUE = 0x1f6fd1;
const EBIKE_NAVY = 0x18294d;

function paint(g: THREE.BufferGeometry, hex: number, k = 1): THREE.BufferGeometry {
  const geo = g.index ? g.toNonIndexed() : g;
  geo.deleteAttribute('uv');
  const n = geo.attributes.normal as THREE.BufferAttribute;
  const c = new THREE.Color(hex), out = new THREE.Color(), v = new THREE.Vector3();
  const cols = new Float32Array(n.count * 3);
  for (let i = 0; i < n.count; i++) {
    v.fromBufferAttribute(n, i);
    out.copy(c).multiplyScalar((0.62 + 0.45 * Math.max(0, v.dot(SUN))) * k);
    cols.set([out.r, out.g, out.b], i * 3);
  }
  geo.setAttribute('color', new THREE.BufferAttribute(cols, 3));
  return geo;
}

/** A tube from a to b. */
function tube(a: THREE.Vector3, b: THREE.Vector3, r: number, hex: number, seg = 6): THREE.BufferGeometry {
  const len = a.distanceTo(b);
  const g = new THREE.CylinderGeometry(r, r, len, seg, 1);
  g.translate(0, len / 2, 0);
  const q = new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 1, 0), b.clone().sub(a).normalize());
  g.applyQuaternion(q);
  g.translate(a.x, a.y, a.z);
  return paint(g, hex);
}

function box(w: number, h: number, d: number, x: number, y: number, z: number, hex: number, rotX = 0): THREE.BufferGeometry {
  const g = new THREE.BoxGeometry(w, h, d);
  if (rotX) g.rotateX(rotX);
  g.translate(x, y, z);
  return paint(g, hex);
}

function wheel(z: number): THREE.BufferGeometry[] {
  const tire = new THREE.TorusGeometry(WHEEL_R - 0.025, 0.03, 6, 20);
  tire.rotateY(Math.PI / 2); tire.translate(0, WHEEL_R, z);
  const rim = new THREE.TorusGeometry(WHEEL_R - 0.06, 0.012, 4, 20);
  rim.rotateY(Math.PI / 2); rim.translate(0, WHEEL_R, z);
  const hub = new THREE.CylinderGeometry(0.035, 0.035, 0.12, 8);
  hub.rotateZ(Math.PI / 2); hub.translate(0, WHEEL_R, z);
  const parts = [paint(tire, 0x1d1d1f), paint(rim, 0xb8bcc2), paint(hub, 0x8a8f96)];
  // A few spokes (enough to read as a wheel).
  for (let i = 0; i < 8; i++) {
    const a = (i / 8) * Math.PI * 2;
    parts.push(tube(new THREE.Vector3(0, WHEEL_R, z), new THREE.Vector3(0, WHEEL_R + Math.sin(a) * (WHEEL_R - 0.06), z + Math.cos(a) * (WHEEL_R - 0.06)), 0.004, 0xc9ccd1, 3));
  }
  return parts;
}

function fender(z: number, hex: number): THREE.BufferGeometry {
  const g = new THREE.TorusGeometry(WHEEL_R + 0.03, 0.035, 3, 12, Math.PI * 0.75);
  g.rotateY(Math.PI / 2);
  g.rotateX(z < 0 ? Math.PI * 0.15 : Math.PI * 0.1);
  g.translate(0, WHEEL_R, z);
  return paint(g, hex);
}

const modelCache = new Map<BikeKind, THREE.BufferGeometry>();
/** One merged geometry per kind. */
export function bikeGeometry(kind: BikeKind): THREE.BufferGeometry {
  let g = modelCache.get(kind);
  if (g) return g;
  const frame = kind === 'ebike' ? EBIKE_NAVY : CITI_BLUE;
  const V = (x: number, y: number, z: number) => new THREE.Vector3(x, y, z);
  const rear = V(0, WHEEL_R, WHEELBASE / 2), front = V(0, WHEEL_R, -WHEELBASE / 2);
  const bb = V(0, 0.3, 0.06), head = V(0, 0.86, -0.4), headLow = V(0, 0.7, -0.44), seat = V(0, 0.82, 0.22);
  const parts: THREE.BufferGeometry[] = [
    ...wheel(rear.z), ...wheel(front.z),
    fender(rear.z, frame), fender(front.z, frame),
    // Step-through frame: a big swooping down tube, seat tube, stays.
    tube(headLow, bb, 0.034, frame, 8), tube(head, headLow, 0.032, frame, 8),
    tube(bb, seat, 0.03, frame, 8), tube(bb, rear, 0.018, frame), tube(V(0, 0.72, 0.2), rear, 0.016, frame),
    // Fork, stem, handlebars and grips.
    tube(head, front, 0.022, frame), tube(head, V(0, 1.02, -0.38), 0.02, 0x2a2d31),
    tube(V(-0.3, 1.04, -0.36), V(0.3, 1.04, -0.36), 0.013, 0x2a2d31),
    tube(V(-0.3, 1.04, -0.36), V(-0.2, 1.04, -0.36), 0.02, 0x111214), tube(V(0.2, 1.04, -0.36), V(0.3, 1.04, -0.36), 0.02, 0x111214),
    // Seat post and saddle.
    tube(seat, V(0, 0.96, 0.27), 0.014, 0x9aa0a6), box(0.16, 0.06, 0.28, 0, 0.99, 0.28, 0x151515),
    // Front rack with the branded plate, chain guard, pedals.
    box(0.38, 0.035, 0.32, 0, 0.92, -0.62, 0x26292d), box(0.36, 0.14, 0.02, 0, 0.84, -0.79, 0xf3f3f3),
    box(0.34, 0.05, 0.022, 0, 0.84, -0.80, frame),
    tube(V(0, 0.92, -0.48), V(0, 0.92, -0.62), 0.012, 0x26292d),
    box(0.03, 0.16, 0.42, 0.06, 0.33, 0.3, frame),
    box(0.1, 0.02, 0.06, 0.17, 0.3, 0.1, 0x222222), box(0.1, 0.02, 0.06, -0.17, 0.3, 0.02, 0x222222),
    // Lights.
    box(0.06, 0.05, 0.03, 0, 0.98, -0.47, 0xfff6d8), box(0.05, 0.04, 0.02, 0, 0.62, 0.86, 0xc8202a),
  ];
  if (kind === 'ebike') {
    // Battery on the down tube, a hub motor, white accents.
    parts.push(box(0.11, 0.1, 0.36, 0, 0.52, -0.2, 0x2f3540, -0.65), box(0.112, 0.02, 0.2, 0, 0.6, -0.26, 0xffffff, -0.65));
    const motor = new THREE.CylinderGeometry(0.08, 0.08, 0.1, 12); motor.rotateZ(Math.PI / 2); motor.translate(0, WHEEL_R, rear.z);
    parts.push(paint(motor, 0x3a3f47));
  }
  g = mergeGeometries(parts)!;
  g.computeBoundingSphere();
  modelCache.set(kind, g);
  return g;
}

export const bikeMaterial = new THREE.MeshBasicMaterial({ vertexColors: true });

/**
 * Dock furniture for every station: a base plate under the row, a docking post with a
 * console beside each slot (screen, key slot), and a kiosk at one end. Returns the
 * meshes and where each slot's status light is, for the light instances.
 */
export function buildDocks(groundAt: (x: number, z: number) => number): { group: THREE.Group; lights: { slot: DockSlot; pos: THREE.Vector3 }[] } {
  const group = new THREE.Group();
  group.name = 'bikes:docks';
  const lights: { slot: DockSlot; pos: THREE.Vector3 }[] = [];
  for (const d of DOCKS) {
    const slots = slotsOf(d.id);
    if (!slots.length) continue;
    const parts: THREE.BufferGeometry[] = [];
    const ground = (x: number, z: number) => { const h = groundAt(x, z); return Number.isFinite(h) ? h : -2.4; };
    for (const s of slots) {
      const [cx, cz] = consolePos(s);
      const y = ground(cx, cz);
      const rot = new THREE.Matrix4().makeRotationY(s.yaw);
      const at = (g: THREE.BufferGeometry, ox: number, oy: number, oz: number) => { g.applyMatrix4(rot); g.translate(cx + ox, y + oy, cz + oz); return g; };
      // Post, console head angled toward the bike, dark screen and a grey key slot.
      parts.push(at(box(0.14, 0.9, 0.2, 0, 0.45, 0, 0x55606b), 0, 0, 0));
      parts.push(at(box(0.22, 0.26, 0.14, 0, 1.0, 0.02, 0x3c4651, 0.35), 0, 0, 0));
      parts.push(at(box(0.15, 0.09, 0.01, 0, 1.04, 0.1, 0x101418, 0.35), 0, 0, 0));
      parts.push(at(box(0.06, 0.02, 0.012, 0, 0.94, 0.12, 0x9aa3ad, 0.35), 0, 0, 0));
      // Wheel channel on the ground in front of the post.
      parts.push(at(box(0.1, 0.05, 0.5, 0, 0.025, 0.32, 0x6b737c), 0, 0, 0));
      const light = new THREE.Vector3(0, 1.12, 0.06).applyMatrix4(rot).add(new THREE.Vector3(cx, y, cz));
      lights.push({ slot: s, pos: light });
    }
    // Kiosk with a map panel at the first slot's end.
    const a = slots[0], b = slots[slots.length - 1];
    const dx = slots.length > 1 ? (a.x - b.x) / Math.hypot(a.x - b.x, a.z - b.z) : 1, dz = slots.length > 1 ? (a.z - b.z) / Math.hypot(a.x - b.x, a.z - b.z) : 0;
    const [kx0, kz0] = consolePos(a);
    const kx = kx0 + dx * 1.3, kz = kz0 + dz * 1.3, ky = ground(kx, kz);
    const krot = new THREE.Matrix4().makeRotationY(a.yaw);
    const k1 = box(0.55, 2.0, 0.35, 0, 1.0, 0, CITI_BLUE); k1.applyMatrix4(krot); k1.translate(kx, ky, kz);
    const k2 = box(0.45, 0.7, 0.02, 0, 1.4, 0.18, 0xe9ecef); k2.applyMatrix4(krot); k2.translate(kx, ky, kz);
    parts.push(k1, k2);
    const mesh = new THREE.Mesh(mergeGeometries(parts)!, bikeMaterial);
    mesh.name = `bikes:dock:${d.id}`;
    group.add(mesh);
  }
  return { group, lights };
}

/** Status light colours. */
export const LIGHT = {
  off: new THREE.Color(0x30353b),
  locked: new THREE.Color(0xb3261e),
  reading: new THREE.Color(0xffc21a),
  free: new THREE.Color(0x2fe05a),
};

/** The key fob: a small blue tag on a ring. */
export function fobGeometry(): THREE.BufferGeometry {
  const body = new THREE.BoxGeometry(0.034, 0.05, 0.009);
  const ring = new THREE.TorusGeometry(0.012, 0.002, 4, 12); ring.translate(0, 0.034, 0);
  return mergeGeometries([paint(body, CITI_BLUE, 1.15), paint(ring, 0xc9ccd1)])!;
}
