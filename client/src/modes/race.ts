import * as THREE from 'three';
import { LOOP_CHECKPOINTS, LOOP_LENGTH } from '@museum/shared';
import type { ClientMode, ClientModeCtx } from './index';
import { timer } from './index';

/**
 * Loop Race on the client: a gate at every checkpoint round the drive (the next
 * one lit and pulsing, the one after it shown so you can line up), a chequered
 * start/finish arch, and the HUD.
 */
const N = LOOP_CHECKPOINTS.length;
const BLUE = 0x1f6fd1;
let group: THREE.Group | null = null;
const gates: THREE.Group[] = [];
let lit: THREE.MeshBasicMaterial | null = null;
let t = 0;

function chequer(): THREE.CanvasTexture {
  const c = document.createElement('canvas'); c.width = 128; c.height = 16;
  const g = c.getContext('2d')!;
  for (let i = 0; i < 16; i++) for (let j = 0; j < 2; j++) { g.fillStyle = (i + j) % 2 ? '#111' : '#f5f5f5'; g.fillRect(i * 8, j * 8, 8, 8); }
  const tex = new THREE.CanvasTexture(c); tex.colorSpace = THREE.SRGBColorSpace; tex.magFilter = THREE.NearestFilter;
  return tex;
}

function gate(finish: boolean, mat: THREE.Material, postMat: THREE.Material): THREE.Group {
  const g = new THREE.Group();
  const width = 12;
  for (const s of [-1, 1]) {
    const post = new THREE.Mesh(new THREE.CylinderGeometry(0.12, 0.14, 4.6, 8), postMat);
    post.position.set((s * width) / 2, 2.3, 0);
    g.add(post);
  }
  const banner = new THREE.Mesh(new THREE.BoxGeometry(width + 0.4, 0.9, 0.12), finish ? new THREE.MeshBasicMaterial({ map: chequer() }) : mat);
  banner.position.y = 4.6;
  g.add(banner);
  return g;
}

export const loopRace: ClientMode = {
  id: 'loopRace',
  enter(ctx: ClientModeCtx) {
    group = new THREE.Group();
    group.name = 'race:gates';
    lit = new THREE.MeshBasicMaterial({ color: BLUE, toneMapped: false });
    const dim = new THREE.MeshBasicMaterial({ color: 0xdfe6ee, transparent: true, opacity: 0.55 });
    const postMat = new THREE.MeshBasicMaterial({ color: 0xe9ecef });
    gates.length = 0;
    for (let i = 0; i < N; i++) {
      const [x, z] = LOOP_CHECKPOINTS[i];
      const [nx, nz] = LOOP_CHECKPOINTS[(i + 1) % N];
      const g = gate(i === 0, dim, postMat);
      const y = ctx.groundAt?.(x, z);
      g.position.set(x, Number.isFinite(y) ? (y as number) : 0, z);
      // Face along the drive (the banner spans across it).
      g.rotation.y = Math.atan2(-(nx - x), -(nz - z));
      g.userData.dim = dim;
      group.add(g);
      gates.push(g);
    }
    ctx.scene.add(group);
  },
  update(ctx, dt) {
    t += dt;
    const me = ctx.net.me();
    const passed = Number(me?.score ?? 0);
    const next = (passed + 1) % N, after = (next + 1) % N;
    gates.forEach((g, i) => {
      g.visible = i === next || i === after || i === 0;
      const banner = g.children[2] as THREE.Mesh;
      if (i !== 0) banner.material = i === next && lit ? lit : (g.userData.dim as THREE.Material);
      const s = i === next ? 1 + Math.sin(t * 4) * 0.04 : 1;
      g.scale.setScalar(s);
    });
  },
  exit(ctx) {
    if (group) ctx.scene.remove(group);
    group = null;
    gates.length = 0;
  },
  hud(ctx) {
    const me = ctx.net.me();
    const passed = Math.min(N, Number(me?.score ?? 0));
    const left = Math.max(0, LOOP_LENGTH * (1 - passed / N)) / 1609.34;
    return ['Loop Race', `Gate ${passed} of ${N}`, passed >= N ? 'Finished!' : `${left.toFixed(1)} mi to go`, timer(ctx)];
  },
  corner(ctx) {
    const s = ctx.net.state;
    if (s?.phase === 'countdown') return `GO in\n${Math.max(0, Math.ceil((s.phaseEndsAt - ctx.net.serverNow()) / 1000))}`;
    const me = ctx.net.me();
    const passed = Number(me?.score ?? 0);
    if (passed >= N) return '';
    const [x, z] = LOOP_CHECKPOINTS[(passed + 1) % N];
    const p = ctx.playerPos();
    return `Next gate\n${Math.round(Math.hypot(x - p.x, z - p.z))} m`;
  },
};
