import * as THREE from 'three';

/**
 * Procedural placeholder textures. Each is a small tile that repeats in world
 * space (UVs are in metres; `metres` is the tile's real-world size). Real CC0
 * materials from Poly Haven / ambientCG replace these through the asset manifest.
 */

type Paint = (g: CanvasRenderingContext2D, s: number, rand: () => number) => void;

export function seeded(seed: number) {
  let s = seed >>> 0 || 1;
  return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296);
}

function canvasTexture(size: number, paint: Paint, seed = 1, srgb = true): THREE.CanvasTexture {
  const c = document.createElement('canvas');
  c.width = c.height = size;
  const g = c.getContext('2d')!;
  paint(g, size, seeded(seed));
  const t = new THREE.CanvasTexture(c);
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.anisotropy = 4;
  if (srgb) t.colorSpace = THREE.SRGBColorSpace;
  t.generateMipmaps = true;
  t.minFilter = THREE.LinearMipmapLinearFilter;
  return t;
}

function noise(g: CanvasRenderingContext2D, s: number, rand: () => number, n: number, alpha: number, light = true) {
  for (let i = 0; i < n; i++) {
    const v = light ? 255 : 0;
    g.fillStyle = `rgba(${v},${v},${v},${rand() * alpha})`;
    const r = 1 + rand() * 2.5;
    g.fillRect(rand() * s, rand() * s, r, r);
  }
}

/** Limestone ashlar: courses 0.6 m high, blocks 1.2 m long, 2.4 m tile. Joints sell the scale. */
const limestone: Paint = (g, s, rand) => {
  g.fillStyle = '#ece4d6';
  g.fillRect(0, 0, s, s);
  noise(g, s, rand, 2400, 0.05, false);
  noise(g, s, rand, 1200, 0.06, true);
  const rows = 4, cols = 2;
  for (let r = 0; r < rows; r++) {
    const y = (r / rows) * s;
    // Faint per-block tone variation.
    for (let c = 0; c <= cols; c++) {
      const x = ((c + (r % 2) * 0.5) / cols) * s;
      g.fillStyle = `rgba(${rand() < 0.5 ? '120,100,80' : '255,250,240'},${0.03 + rand() * 0.04})`;
      g.fillRect(x - s / cols, y, s / cols, s / rows);
    }
    g.fillStyle = 'rgba(110,95,78,0.55)';
    g.fillRect(0, y, s, 2);
    for (let c = 0; c <= cols; c++) {
      const x = ((c + (r % 2) * 0.5) / cols) * s;
      g.fillRect(x - 1, y, 2, s / rows);
    }
  }
};

const plaster: Paint = (g, s, rand) => {
  g.fillStyle = '#f0e9dc';
  g.fillRect(0, 0, s, s);
  noise(g, s, rand, 1500, 0.035, false);
  noise(g, s, rand, 800, 0.05, true);
};

/** Met-style marble floor: large cream slabs with darker borders and soft veining. */
const marble: Paint = (g, s, rand) => {
  const n = 2;
  for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) {
    const dark = (i + j) % 2 === 1;
    g.fillStyle = dark ? '#cdbfa8' : '#efe7d8';
    g.fillRect((i * s) / n, (j * s) / n, s / n, s / n);
    // Veins.
    g.strokeStyle = dark ? 'rgba(90,70,50,0.18)' : 'rgba(120,110,95,0.16)';
    g.lineWidth = 1;
    for (let v = 0; v < 4; v++) {
      g.beginPath();
      let x = (i * s) / n + rand() * (s / n), y = (j * s) / n;
      g.moveTo(x, y);
      for (let k = 0; k < 8; k++) { x += (rand() - 0.5) * 18; y += s / n / 8; g.lineTo(x, y); }
      g.stroke();
    }
  }
  noise(g, s, rand, 900, 0.04, false);
  g.fillStyle = 'rgba(80,65,50,0.35)';
  for (let i = 0; i <= n; i++) { g.fillRect((i * s) / n - 1, 0, 2, s); g.fillRect(0, (i * s) / n - 1, s, 2); }
};

const terrazzo: Paint = (g, s, rand) => {
  g.fillStyle = '#d9d2c4';
  g.fillRect(0, 0, s, s);
  const chips = ['#9a8f7e', '#f7f2e8', '#7c6f5f', '#b9a58a', '#5f584f'];
  for (let i = 0; i < 1800; i++) {
    g.fillStyle = chips[Math.floor(rand() * chips.length)];
    const r = 1 + rand() * 3;
    g.beginPath(); g.arc(rand() * s, rand() * s, r, 0, Math.PI * 2); g.fill();
  }
  g.fillStyle = 'rgba(70,60,50,0.4)';
  g.fillRect(0, 0, s, 2); g.fillRect(0, 0, 2, s);
};

/** Damask-style wall fabric; white so per-room vertex tint gives the jewel colour. */
const damask: Paint = (g, s, rand) => {
  g.fillStyle = '#d8d8d8';
  g.fillRect(0, 0, s, s);
  g.fillStyle = 'rgba(255,255,255,0.35)';
  const n = 4;
  for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) {
    const cx = ((i + 0.5 + (j % 2) * 0.5) / n) * s, cy = ((j + 0.5) / n) * s, r = s / n / 2.6;
    g.beginPath();
    g.ellipse(cx, cy, r * 0.55, r, 0, 0, Math.PI * 2);
    g.fill();
    g.beginPath();
    g.ellipse(cx, cy, r, r * 0.35, 0, 0, Math.PI * 2);
    g.fill();
  }
  noise(g, s, rand, 700, 0.05, false);
};

/** Carved glyph positions, shared by the sandstone colour map and its height map so they line up. */
function sandstoneGlyphs(s: number): [number, number, number, number][] {
  const r = seeded(4242);
  return Array.from({ length: 26 }, () => [r() * s, r() * s, 3 + r() * 6, 6 + r() * 10]);
}

const sandstone: Paint = (g, s, rand) => {
  g.fillStyle = '#c9a77a';
  g.fillRect(0, 0, s, s);
  noise(g, s, rand, 3000, 0.08, false);
  noise(g, s, rand, 1200, 0.07, true);
  g.fillStyle = 'rgba(90,60,30,0.45)';
  for (let r = 0; r < 3; r++) g.fillRect(0, (r / 3) * s, s, 2);
  for (let r = 0; r < 3; r++) for (let c = 0; c < 2; c++) g.fillRect(((c + (r % 2) * 0.5) / 2) * s, (r / 3) * s, 2, s / 3);
  // Faint carved glyph bands.
  g.fillStyle = 'rgba(80,50,25,0.22)';
  for (const [x, y, w, h] of sandstoneGlyphs(s)) g.fillRect(x, y, w, h);
};

const concreteBlock: Paint = (g, s, rand) => {
  g.fillStyle = '#b8bcb6';
  g.fillRect(0, 0, s, s);
  noise(g, s, rand, 2500, 0.06, false);
  g.fillStyle = 'rgba(70,75,70,0.5)';
  for (let r = 0; r < 5; r++) g.fillRect(0, (r / 5) * s, s, 2);
  for (let r = 0; r < 5; r++) for (let c = 0; c < 2; c++) g.fillRect(((c + (r % 2) * 0.5) / 2) * s, (r / 5) * s, 2, s / 5);
};

const concrete: Paint = (g, s, rand) => {
  g.fillStyle = '#9ea19c';
  g.fillRect(0, 0, s, s);
  noise(g, s, rand, 3000, 0.07, false);
  noise(g, s, rand, 1000, 0.06, true);
};

const wood: Paint = (g, s, rand) => {
  g.fillStyle = '#7b5232';
  g.fillRect(0, 0, s, s);
  for (let i = 0; i < 60; i++) {
    g.strokeStyle = `rgba(${rand() < 0.5 ? '40,22,10' : '160,110,70'},0.18)`;
    g.beginPath();
    const y = rand() * s;
    g.moveTo(0, y);
    g.bezierCurveTo(s * 0.3, y + (rand() - 0.5) * 12, s * 0.6, y + (rand() - 0.5) * 12, s, y);
    g.stroke();
  }
};

const asphalt: Paint = (g, s, rand) => {
  g.fillStyle = '#3c3d40';
  g.fillRect(0, 0, s, s);
  noise(g, s, rand, 4000, 0.08, true);
};

/** Generic city facade card: brick or stone with rows of windows. */
const facade: Paint = (g, s, rand) => {
  g.fillStyle = '#8a6f5c';
  g.fillRect(0, 0, s, s);
  noise(g, s, rand, 2000, 0.06, false);
  const cols = 4, rows = 4;
  for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) {
    const lit = rand() < 0.25;
    g.fillStyle = lit ? '#f3d9a0' : '#2d3440';
    const w = s / cols, h = s / rows;
    g.fillRect(c * w + w * 0.25, r * h + h * 0.2, w * 0.5, h * 0.6);
    g.fillStyle = 'rgba(230,220,200,0.6)';
    g.fillRect(c * w + w * 0.22, r * h + h * 0.8, w * 0.56, 3);
  }
};

const foliage: Paint = (g, s, rand) => {
  g.fillStyle = '#3f5e2e';
  g.fillRect(0, 0, s, s);
  for (let i = 0; i < 900; i++) {
    g.fillStyle = `rgba(${60 + rand() * 60},${90 + rand() * 70},${30 + rand() * 30},0.6)`;
    g.beginPath(); g.arc(rand() * s, rand() * s, 2 + rand() * 5, 0, Math.PI * 2); g.fill();
  }
};

/** Park grass: white-ish so the terrain's vertex colour gives lawn, woodland floor or path verge. */
const turf: Paint = (g, s, rand) => {
  g.fillStyle = '#d6d6d6';
  g.fillRect(0, 0, s, s);
  noise(g, s, rand, 2500, 0.12, false);
  noise(g, s, rand, 1500, 0.1, true);
  g.lineCap = 'round';
  for (let i = 0; i < 2200; i++) {
    const x = rand() * s, y = rand() * s, l = 2 + rand() * 4, a = -Math.PI / 2 + (rand() - 0.5) * 0.9;
    g.strokeStyle = rand() < 0.5 ? `rgba(255,255,255,${0.15 + rand() * 0.2})` : `rgba(0,0,0,${0.08 + rand() * 0.12})`;
    g.lineWidth = 0.7;
    g.beginPath(); g.moveTo(x, y); g.lineTo(x + Math.cos(a) * l, y + Math.sin(a) * l); g.stroke();
  }
};

const bone: Paint = (g, s, rand) => {
  g.fillStyle = '#b9a789';
  g.fillRect(0, 0, s, s);
  noise(g, s, rand, 2000, 0.1, false);
};

export type TexKey =
  | 'limestone' | 'plaster' | 'marble' | 'terrazzo' | 'damask' | 'sandstone'
  | 'block' | 'concrete' | 'wood' | 'parquet' | 'asphalt' | 'facade' | 'foliage' | 'bone' | 'turf';

const painters: Record<TexKey, [Paint, number]> = {
  limestone: [limestone, 512], plaster: [plaster, 256], marble: [marble, 512], terrazzo: [terrazzo, 256],
  damask: [damask, 256], sandstone: [sandstone, 512], block: [concreteBlock, 256], concrete: [concrete, 256],
  wood: [wood, 256], parquet: [wood, 256], asphalt: [asphalt, 256], facade: [facade, 256], foliage: [foliage, 128], bone: [bone, 128], turf: [turf, 256],
};

const cache = new Map<TexKey, THREE.Texture>();
export function texture(key: TexKey): THREE.Texture {
  const photo = photos.get(key);
  if (photo) return photo.col;
  let t = cache.get(key);
  if (!t) {
    const [paint, size] = painters[key];
    t = canvasTexture(size, paint, key.length * 7919);
    cache.set(key, t);
  }
  return t;
}

// ─── Photo surfaces ───────────────────────────────────────────────────────────
/**
 * CC0 photo-scanned surfaces (colour, normal, optional height), fetched and
 * processed by tools/fetch-surfaces.py into public/assets/textures/. Any key
 * without one keeps its procedural painter. Load before the world is built.
 */
export interface PhotoSurface { col: THREE.Texture; nor: THREE.Texture; hgt?: THREE.Texture; metres: number; depth?: number }
interface PhotoEntry { col: string; nor: string; hgt?: string; metres: number; depth?: number }
const photos = new Map<TexKey, PhotoSurface>();

export async function loadPhotoSurfaces(): Promise<number> {
  try {
    const res = await fetch('/assets/textures/surfaces.json');
    if (!res.ok) return 0;
    const manifest = (await res.json()) as { materials: Record<string, PhotoEntry> };
    const loader = new THREE.TextureLoader();
    const load = async (file: string, srgb: boolean) => {
      const t = await loader.loadAsync(`/assets/${file}`);
      t.wrapS = t.wrapT = THREE.RepeatWrapping;
      t.anisotropy = 4;
      t.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
      t.minFilter = THREE.LinearMipmapLinearFilter;
      t.generateMipmaps = true;
      return t;
    };
    await Promise.all(Object.entries(manifest.materials).map(async ([key, e]) => {
      if (!(key in painters)) return;
      const [col, nor, hgt] = await Promise.all([load(e.col, true), load(e.nor, false), e.hgt ? load(e.hgt, false) : Promise.resolve(undefined)]);
      photos.set(key as TexKey, { col, nor, hgt, metres: e.metres, depth: e.depth });
    }));
  } catch (err) {
    console.warn('[surfaces] photo surfaces unavailable, using procedural', err);
  }
  return photos.size;
}
export function photoSurface(key: TexKey): PhotoSurface | undefined { return photos.get(key); }

// ─── Height maps (displacement) ───────────────────────────────────────────────
/**
 * Grey height maps for per-pixel displacement (see surface.ts). White is
 * the stone face, black the bottom of a joint. Each one draws its joints at the
 * same pixel positions as the matching colour map above, so relief and colour
 * line up. Linear data, not sRGB.
 */
export type HeightKey = 'limestone' | 'marble' | 'sandstone' | 'block' | 'concrete';

const grey = (v: number) => { const c = Math.max(0, Math.min(255, Math.round(v))); return `rgb(${c},${c},${c})`; };

/** A V-shaped groove centred on a line: widest and shallowest first, darkest in the middle. */
function groove(g: CanvasRenderingContext2D, x0: number, y0: number, x1: number, y1: number, width: number, depth: number) {
  const prev = g.globalCompositeOperation;
  g.globalCompositeOperation = 'darken'; // grooves only ever cut into the face
  const steps = Math.max(3, Math.ceil(width));
  for (let i = steps; i >= 1; i--) {
    const t = i / steps;
    g.strokeStyle = grey(255 * (1 - depth * (1 - t) ** 0.7));
    g.lineWidth = width * t;
    g.beginPath(); g.moveTo(x0, y0); g.lineTo(x1, y1); g.stroke();
  }
  g.globalCompositeOperation = prev;
}

/** Running-bond courses: joints at the colour map's positions (band y..y+2, x-1..x+1), wrapped so the tile is seamless. */
function coursedHeight(g: CanvasRenderingContext2D, s: number, rand: () => number, rows: number, cols: number, jointPx: number, jointDepth: number, faceLo: number, faceHi: number) {
  g.fillStyle = grey(245); g.fillRect(0, 0, s, s);
  const bw = s / cols, rh = s / rows;
  for (let r = 0; r < rows; r++) for (let c = -1; c <= cols; c++) {
    const x = ((c + (r % 2) * 0.5) / cols) * s;
    g.fillStyle = grey(faceLo + rand() * (faceHi - faceLo)); // slight per-block lippage
    g.fillRect(x, r * rh, bw, rh);
  }
  for (let r = 0; r <= rows; r++) groove(g, 0, r * rh + 1, s, r * rh + 1, jointPx, jointDepth);
  for (let r = 0; r < rows; r++) for (let c = -1; c <= cols; c++) {
    const x = ((c + (r % 2) * 0.5) / cols) * s;
    groove(g, x, r * rh, x, (r + 1) * rh, jointPx, jointDepth);
  }
}

/**
 * Stone surface: broad soft undulation, then fine grain and short chisel
 * strokes. Kept small and shallow; round pits read as foam, not stone.
 */
function tooling(g: CanvasRenderingContext2D, s: number, rand: () => number, n: number, amp: number) {
  const dab = (x: number, y: number, r: number, a: number) => {
    g.fillStyle = rand() < 0.5 ? `rgba(255,255,255,${a})` : `rgba(0,0,0,${a})`;
    g.beginPath(); g.arc(x, y, r, 0, Math.PI * 2); g.fill();
  };
  for (let i = 0; i < n / 40; i++) dab(rand() * s, rand() * s, s * (0.02 + rand() * 0.05), amp * 0.35 * rand());
  for (let i = 0; i < n; i++) dab(rand() * s, rand() * s, 0.5 + rand() * 0.9, amp * 0.6 * rand());
  g.lineCap = 'round';
  for (let i = 0; i < n / 8; i++) {
    const x = rand() * s, y = rand() * s, a = (rand() - 0.5) * 0.6 + (rand() < 0.5 ? 0 : Math.PI / 2), l = 2 + rand() * 5;
    g.strokeStyle = `rgba(0,0,0,${amp * 0.5 * rand()})`;
    g.lineWidth = 0.8 + rand() * 0.8;
    g.beginPath(); g.moveTo(x, y); g.lineTo(x + Math.cos(a) * l, y + Math.sin(a) * l); g.stroke();
  }
}

const heightPainters: Record<HeightKey, Paint> = {
  // Ashlar courses (4 rows x 2 blocks per 2.4 m tile): ~3 cm V-joints and tooled faces.
  limestone: (g, s, rand) => { coursedHeight(g, s, rand, 4, 2, 7, 0.9, 228, 252); tooling(g, s, rand, 2600, 0.07); },
  // Polished slabs (2 x 2 per tile): a narrow bevelled joint, faint lippage, no tooling.
  marble: (g, s, rand) => {
    g.fillStyle = grey(248); g.fillRect(0, 0, s, s);
    const n = 2;
    for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) { g.fillStyle = grey(238 + rand() * 17); g.fillRect((i * s) / n, (j * s) / n, s / n, s / n); }
    for (let i = 0; i <= n; i++) { groove(g, (i * s) / n, 0, (i * s) / n, s, 6, 0.85); groove(g, 0, (i * s) / n, s, (i * s) / n, 6, 0.85); }
  },
  // Temple blocks (3 rows x 2) with incised glyphs and a rough, weathered face.
  sandstone: (g, s, rand) => {
    coursedHeight(g, s, rand, 3, 2, 8, 0.9, 215, 250);
    tooling(g, s, rand, 4200, 0.12);
    for (const [x, y, w, h] of sandstoneGlyphs(s)) {
      g.fillStyle = grey(150); g.fillRect(x - 1, y - 1, w + 2, h + 2);
      g.fillStyle = grey(95); g.fillRect(x, y, w, h);
    }
  },
  // Painted concrete block (5 rows x 2): recessed mortar joints.
  block: (g, s, rand) => { coursedHeight(g, s, rand, 5, 2, 5, 0.8, 238, 252); tooling(g, s, rand, 1500, 0.06); },
  // Cast concrete: pitting only.
  concrete: (g, s, rand) => { g.fillStyle = grey(240); g.fillRect(0, 0, s, s); tooling(g, s, rand, 3500, 0.12); },
};
const heightSizes: Record<HeightKey, number> = { limestone: 512, marble: 512, sandstone: 512, block: 256, concrete: 256 };

const heightCache = new Map<HeightKey, THREE.Texture>();
export function hasHeight(key: TexKey): key is HeightKey { return key in heightPainters; }
export function heightTexture(key: HeightKey): THREE.Texture {
  let t = heightCache.get(key);
  if (!t) {
    t = canvasTexture(heightSizes[key], heightPainters[key], key.length * 104729, false);
    heightCache.set(key, t);
  }
  return t;
}
export function heightTextureSize(key: HeightKey): number { return heightSizes[key]; }

/**
 * Tangent-space normal map baked from a procedural height map (tileable Sobel),
 * for materials with no photo surface. `depth` is the joint depth in metres and
 * `metres` the tile size, so relief strength matches the parallax depth.
 */
const normalCache = new Map<HeightKey, THREE.Texture>();
export function proceduralNormal(key: HeightKey, depth: number, metres: number): THREE.Texture {
  let t = normalCache.get(key);
  if (t) return t;
  const size = heightSizes[key];
  const src = document.createElement('canvas');
  src.width = src.height = size;
  const g = src.getContext('2d', { willReadFrequently: true })!;
  heightPainters[key](g, size, seeded(key.length * 104729));
  const h = g.getImageData(0, 0, size, size).data;
  const out = g.createImageData(size, size);
  const k = depth / (metres / size) / 255;
  const at = (x: number, y: number) => h[(((y + size) % size) * size + ((x + size) % size)) * 4];
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    const dx = (at(x + 1, y - 1) + 2 * at(x + 1, y) + at(x + 1, y + 1) - at(x - 1, y - 1) - 2 * at(x - 1, y) - at(x - 1, y + 1)) / 8;
    const dy = (at(x - 1, y + 1) + 2 * at(x, y + 1) + at(x + 1, y + 1) - at(x - 1, y - 1) - 2 * at(x, y - 1) - at(x + 1, y - 1)) / 8;
    // Canvas rows run down; the texture's +v (and the normal's +Y) runs up.
    let nx = -dx * k, ny = dy * k, nz = 1;
    const l = Math.hypot(nx, ny, nz); nx /= l; ny /= l; nz /= l;
    const i = (y * size + x) * 4;
    out.data[i] = (nx * 0.5 + 0.5) * 255; out.data[i + 1] = (ny * 0.5 + 0.5) * 255; out.data[i + 2] = (nz * 0.5 + 0.5) * 255; out.data[i + 3] = 255;
  }
  g.putImageData(out, 0, 0);
  t = new THREE.CanvasTexture(src);
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.anisotropy = 4;
  t.minFilter = THREE.LinearMipmapLinearFilter;
  normalCache.set(key, t);
  return t;
}

/** Soft radial gradient used for light shafts, blob shadows and glows. */
export function radialTexture(inner = 'rgba(255,255,255,1)', outer = 'rgba(255,255,255,0)'): THREE.CanvasTexture {
  return canvasTexture(128, (g, s) => {
    const grad = g.createRadialGradient(s / 2, s / 2, 0, s / 2, s / 2, s / 2);
    grad.addColorStop(0, inner);
    grad.addColorStop(1, outer);
    g.fillStyle = grad;
    g.fillRect(0, 0, s, s);
  });
}

/** Vertical gradient for light-shaft cards: bright at top, fading down. */
export function shaftTexture(): THREE.CanvasTexture {
  const t = canvasTexture(64, (g, s) => {
    const grad = g.createLinearGradient(0, 0, 0, s);
    grad.addColorStop(0, 'rgba(255,248,230,0.55)');
    grad.addColorStop(1, 'rgba(255,248,230,0)');
    g.fillStyle = grad;
    g.fillRect(0, 0, s, s);
    const h = g.createLinearGradient(0, 0, s, 0);
    h.addColorStop(0, 'rgba(0,0,0,1)');
    h.addColorStop(0.5, 'rgba(0,0,0,0)');
    h.addColorStop(1, 'rgba(0,0,0,1)');
    g.globalCompositeOperation = 'destination-out';
    g.fillStyle = h;
    g.fillRect(0, 0, s, s);
  });
  t.wrapS = t.wrapT = THREE.ClampToEdgeWrapping;
  return t;
}

/** Sunset sky: deep blue overhead, rose and orange at the horizon, a low glowing sun. */
export function sunsetSkyTexture(): THREE.CanvasTexture {
  const t = canvasTexture(256, (g, s, rand) => {
    const grad = g.createLinearGradient(0, 0, 0, s);
    grad.addColorStop(0, '#2c3566');
    grad.addColorStop(0.25, '#6a4f86');
    grad.addColorStop(0.4, '#d9786a');
    grad.addColorStop(0.48, '#f6b36a');
    grad.addColorStop(0.52, '#7a5a52');
    grad.addColorStop(1, '#4a3e3a');
    g.fillStyle = grad;
    g.fillRect(0, 0, s, s);
    // The sun, low on the horizon, and a few lit cloud streaks.
    const sun = g.createRadialGradient(s * 0.3, s * 0.47, 0, s * 0.3, s * 0.47, s * 0.12);
    sun.addColorStop(0, 'rgba(255,240,200,1)');
    sun.addColorStop(0.25, 'rgba(255,190,110,0.8)');
    sun.addColorStop(1, 'rgba(255,140,80,0)');
    g.fillStyle = sun;
    g.fillRect(0, s * 0.3, s, s * 0.22);
    for (let i = 0; i < 10; i++) {
      const y = s * (0.3 + rand() * 0.14), w = 30 + rand() * 60;
      g.fillStyle = `rgba(255,${150 + Math.floor(rand() * 60)},120,0.35)`;
      g.fillRect(rand() * s, y, w, 2 + rand() * 3);
    }
  });
  t.wrapT = THREE.ClampToEdgeWrapping;
  return t;
}

/** Sky gradient for the sky dome. */
export function skyTexture(): THREE.CanvasTexture {
  const t = canvasTexture(256, (g, s, rand) => {
    const grad = g.createLinearGradient(0, 0, 0, s);
    grad.addColorStop(0, '#5b8fc9');
    grad.addColorStop(0.42, '#a9c8e6');
    grad.addColorStop(0.5, '#efe6d6');
    grad.addColorStop(1, '#cfc6b8');
    g.fillStyle = grad;
    g.fillRect(0, 0, s, s);
    // A few soft clouds.
    for (let i = 0; i < 14; i++) {
      const x = rand() * s, y = s * (0.12 + rand() * 0.28), r = 10 + rand() * 26;
      const cg = g.createRadialGradient(x, y, 0, x, y, r);
      cg.addColorStop(0, 'rgba(255,255,255,0.55)');
      cg.addColorStop(1, 'rgba(255,255,255,0)');
      g.fillStyle = cg;
      g.fillRect(x - r, y - r, r * 2, r * 2);
    }
  });
  t.wrapT = THREE.ClampToEdgeWrapping;
  return t;
}
