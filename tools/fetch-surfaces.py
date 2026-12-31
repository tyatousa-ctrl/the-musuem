#!/usr/bin/env python3
"""Fetch CC0 photo surfaces from Poly Haven and process them for the museum.

Reads tools/surfaces.json and writes, per material, into client/public/assets/textures/:
  <key>_col.jpg   colour (sRGB), balanced to the material's old base colour
  <key>_nor.jpg   tangent-space normal map, OpenGL convention (+Y up in the image)
  <key>_hgt.png   height (white = surface), only for materials with parallax
plus surfaces.json (the client manifest) and a credits block in docs/CREDITS.md.

Runs in CI (the graphics-compare workflow), which has network access.
Needs: python3, numpy, pillow.
"""
from __future__ import annotations

import hashlib
import io
import json
import math
import os
import random
import sys
import time
import urllib.request
import zipfile

import numpy as np
from PIL import Image, ImageDraw, ImageFilter

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SRC = os.path.join(ROOT, 'tools', 'surfaces.json')
OUT = os.path.join(ROOT, 'client', 'public', 'assets', 'textures')
CREDITS = os.path.join(ROOT, 'docs', 'CREDITS.md')
API = 'https://api.polyhaven.com'
UA = {'User-Agent': 'the-museum-build/1.0 (github.com/tyatousa-ctrl/the-musuem)'}


def stamp() -> str:
    h = hashlib.sha256()
    for p in (SRC, os.path.abspath(__file__)):
        with open(p, 'rb') as f:
            h.update(f.read())
    return h.hexdigest()[:16]


def get(url: str) -> bytes:
    for attempt in range(4):
        try:
            req = urllib.request.Request(url, headers=UA)
            with urllib.request.urlopen(req, timeout=90) as r:
                return r.read()
        except Exception as e:  # network blips: retry
            if attempt == 3:
                raise
            print(f'  retry {url}: {e}')
            time.sleep(3 * (attempt + 1))
    raise RuntimeError('unreachable')


def jget(url: str):
    return json.loads(get(url))


# ── image helpers (float32 arrays, 0..1) ─────────────────────────────────────

def load(url: str, mode: str) -> np.ndarray:
    im = Image.open(io.BytesIO(get(url)))
    if mode == 'L' and im.mode in ('I;16', 'I', 'F'):
        a = np.asarray(im, dtype=np.float32)
        a = (a - a.min()) / max(1e-6, a.max() - a.min())
        return a
    return np.asarray(im.convert(mode), dtype=np.float32) / 255.0


def resize(a: np.ndarray, w: int, h: int | None = None) -> np.ndarray:
    h = h or w
    if a.ndim == 2:
        im = Image.fromarray(np.clip(a * 255, 0, 255).astype(np.uint8), 'L')
    else:
        im = Image.fromarray(np.clip(a * 255, 0, 255).astype(np.uint8), 'RGB')
    return np.asarray(im.resize((w, h), Image.LANCZOS), dtype=np.float32) / 255.0


def lum(c: np.ndarray) -> np.ndarray:
    return c[..., 0] * 0.2126 + c[..., 1] * 0.7152 + c[..., 2] * 0.0722


def hexrgb(s: str) -> np.ndarray:
    s = s.lstrip('#')
    return np.array([int(s[i:i + 2], 16) / 255 for i in (0, 2, 4)], dtype=np.float32)


def balance(c: np.ndarray, target: np.ndarray, sat: float) -> np.ndarray:
    """Scale saturation, then match the mean colour to `target` (keeps the photo's variation)."""
    g = lum(c)[..., None]
    c = g + (c - g) * sat
    mean = c.reshape(-1, 3).mean(0)
    return np.clip(c * (target / np.maximum(mean, 1e-4)), 0, 1)


def dec(n: np.ndarray) -> np.ndarray:
    return n * 2 - 1


def enc(n: np.ndarray) -> np.ndarray:
    return np.clip(n * 0.5 + 0.5, 0, 1)


def normalize(n: np.ndarray) -> np.ndarray:
    return n / np.maximum(np.linalg.norm(n, axis=-1, keepdims=True), 1e-6)


def height_to_normal(h: np.ndarray, strength: float) -> np.ndarray:
    """Tileable Sobel. strength = height range in metres / metres per pixel. Image rows run down, +Y is up."""
    def r(a, dy, dx):
        return np.roll(np.roll(a, dy, 0), dx, 1)
    dx = (r(h, -1, -1) + 2 * r(h, 0, -1) + r(h, 1, -1) - r(h, -1, 1) - 2 * r(h, 0, 1) - r(h, 1, 1)) / 8
    dy = (r(h, -1, -1) + 2 * r(h, -1, 0) + r(h, -1, 1) - r(h, 1, -1) - 2 * r(h, 1, 0) - r(h, 1, 1)) / 8
    # dx = h(x+1) - h(x-1) style slope along +x; dy = slope along +row (down)
    n = np.stack([-dx * strength, dy * strength, np.ones_like(h)], -1)
    return normalize(n)


def blend_normals(base: np.ndarray, detail: np.ndarray) -> np.ndarray:
    """Whiteout blend of two decoded tangent-space normals."""
    return normalize(np.stack([base[..., 0] + detail[..., 0], base[..., 1] + detail[..., 1], base[..., 2] * detail[..., 2]], -1))


def wrap_tile(a: np.ndarray, size: int) -> np.ndarray:
    """Tile a seamless texture until it covers size x size, then crop."""
    reps = (math.ceil(size / a.shape[0]), math.ceil(size / a.shape[1])) + ((1,) if a.ndim == 3 else ())
    return np.tile(a, reps)[:size, :size]


def save_rgb(a: np.ndarray, path: str, q: int = 88):
    Image.fromarray(np.clip(a * 255 + 0.5, 0, 255).astype(np.uint8), 'RGB').save(path, quality=q, subsampling=0, optimize=True)


def save_l(a: np.ndarray, path: str):
    Image.fromarray(np.clip(a * 255 + 0.5, 0, 255).astype(np.uint8), 'L').save(path, optimize=True)


# ── Poly Haven ───────────────────────────────────────────────────────────────

def pick(catalog: dict, m: dict) -> str | None:
    for c in m.get('candidates', []):
        if c in catalog:
            return c
    s = m.get('search')
    if s:
        bad = m.get('exclude', [])
        hits = sorted(k for k in catalog if s in k and not any(b in k for b in bad))
        if hits:
            return hits[0]
    return None


def map_url(files: dict, names: list[str], res: str) -> str | None:
    lower = {k.lower(): k for k in files}
    for n in names:
        k = lower.get(n.lower())
        if not k:
            continue
        by_res = files[k]
        r = by_res.get(res) or by_res.get('2k') or by_res.get('1k')
        if not r:
            continue
        for fmt in ('jpg', 'png'):
            if fmt in r:
                return r[fmt]['url']
    return None


class AcgSource:
    """An ambientCG material (CC0): a zip with Color, NormalGL and Displacement maps."""
    def __init__(self, aid: str, res: str):
        self.id = aid
        self.name = aid
        self.authors = 'ambientCG'
        self.metres = 2.0
        size = {'1k': '1K', '2k': '2K', '4k': '4K'}.get(res, '2K')
        raw = get(f'https://ambientcg.com/get?file={aid}_{size}-JPG.zip')
        self.files = {}
        with zipfile.ZipFile(io.BytesIO(raw)) as z:
            for n in z.namelist():
                low = n.lower()
                for key, tag in (('col', '_color.'), ('nor', '_normalgl.'), ('hgt', '_displacement.')):
                    if tag in low:
                        self.files[key] = z.read(n)
        if 'col' not in self.files or 'nor' not in self.files:
            raise RuntimeError(f'{aid}: zip lacks colour or normal map')

    def _img(self, key, mode):
        im = Image.open(io.BytesIO(self.files[key]))
        return np.asarray(im.convert(mode), dtype=np.float32) / 255.0

    def col(self): return self._img('col', 'RGB')
    def nor(self): return self._img('nor', 'RGB')
    def hgt(self): return self._img('hgt', 'L') if 'hgt' in self.files else None


class Source:
    def __init__(self, catalog: dict, aid: str, res: str):
        self.id = aid
        info = catalog[aid]
        self.name = info.get('name', aid)
        self.authors = ', '.join(info.get('authors', {}).keys()) or 'Poly Haven'
        dims = info.get('dimensions') or [2000, 2000]
        self.metres = max(0.2, float(dims[0]) / 1000.0)
        f = jget(f'{API}/files/{aid}')
        self.col_url = map_url(f, ['Diffuse', 'diff', 'Color', 'col_01', 'col_1'], res)
        self.nor_url = map_url(f, ['nor_gl', 'Normal', 'nor'], res)
        self.hgt_url = map_url(f, ['Displacement', 'disp', 'Height'], res)
        if not self.col_url or not self.nor_url:
            raise RuntimeError(f'{aid}: missing colour or normal map (maps: {list(f)})')

    def col(self): return load(self.col_url, 'RGB')
    def nor(self): return load(self.nor_url, 'RGB')
    def hgt(self): return load(self.hgt_url, 'L') if self.hgt_url else None


# ── layouts ──────────────────────────────────────────────────────────────────

def groove_field(size: int, joints, width: float, depth: float) -> np.ndarray:
    """V-groove height: 1 on the face, 1 - depth at a joint centre. `joints(x, y)` gives distance in px to the nearest joint."""
    y, x = np.mgrid[0:size, 0:size].astype(np.float32)
    d = joints(x, y)
    t = np.clip(d / (width / 2), 0, 1)
    return 1 - depth * (1 - t) ** 0.7


def scaled_face(src: Source, px_per_m: float):
    """Colour, normal and height of a face photo resampled to px_per_m."""
    n = max(64, int(round(src.metres * px_per_m)))
    col = resize(src.col(), n)
    nor = resize(src.nor(), n)
    h = src.hgt()
    hgt = resize(h, n) if h is not None else np.full((n, n), 0.5, np.float32)
    return col, nor, hgt


def crop_wrap(a: np.ndarray, x0: int, y0: int, w: int, h: int, ox: int, oy: int) -> np.ndarray:
    ys = (np.arange(h) + oy) % a.shape[0]
    xs = (np.arange(w) + ox) % a.shape[1]
    return a[np.ix_(ys, xs)]


def paste_wrap(dst: np.ndarray, src: np.ndarray, x0: int, y0: int):
    S = dst.shape[0]
    ys = (np.arange(src.shape[0]) + y0) % S
    xs = (np.arange(src.shape[1]) + x0) % S
    dst[np.ix_(ys, xs)] = src


def build_blocks(src: Source, m: dict, rects, joints, rng: random.Random, tone):
    """Cut blocks from a face photo into `rects`, then cut V-grooves along `joints`."""
    S, metres = m['size'], m['metres']
    ppm = S / metres
    fcol, fnor, fhgt = scaled_face(src, ppm)
    col = np.zeros((S, S, 3), np.float32)
    nor = np.zeros((S, S, 3), np.float32)
    hgt = np.zeros((S, S), np.float32)
    F = fcol.shape[0]
    for i, (x0, y0, w, h) in enumerate(rects):
        ox, oy = rng.randrange(F), rng.randrange(F)
        c = crop_wrap(fcol, x0, y0, w, h, ox, oy) * tone(i, rng)
        paste_wrap(col, c, x0, y0)
        paste_wrap(nor, crop_wrap(fnor, x0, y0, w, h, ox, oy), x0, y0)
        paste_wrap(hgt, crop_wrap(fhgt, x0, y0, w, h, ox, oy) + rng.uniform(-0.06, 0.06), x0, y0)
    g = groove_field(S, joints, m['joint'], m['groove'])
    # Joints: darker, and the groove dominates the face relief.
    col *= (0.6 + 0.4 * np.clip((g - (1 - m['groove'])) / m['groove'], 0, 1) ** 0.6)[..., None]
    face_h = np.clip(hgt, 0, 1)
    height = g * (0.85 + 0.15 * face_h)
    groove_n = height_to_normal(g, m.get('pom', 0.02) / (metres / S))
    n = blend_normals(dec(nor), groove_n)
    return col, n, height


def make_courses(src: Source, m: dict, rng: random.Random):
    S, rows, cols = m['size'], m['rows'], m['cols']
    rh, bw = S / rows, S / cols
    rects = []
    for r in range(rows):
        off = (r % 2) * 0.5 * bw
        for c in range(cols):
            rects.append((int(round(off + c * bw)), int(round(r * rh)), int(math.ceil(bw)), int(math.ceil(rh))))

    def joints(x, y):
        r = np.floor(y / rh)
        dyy = y - r * rh
        dy = np.minimum(dyy, rh - dyy)
        off = (r % 2) * 0.5 * bw
        mx = np.mod(x - off, bw)
        dx = np.minimum(mx, bw - mx)
        return np.minimum(dx, dy)

    target = hexrgb(m['target'])
    col, n, h = build_blocks(src, m, rects, joints, rng, lambda i, rr: rr.uniform(0.94, 1.06))
    return balance(col, target, m.get('sat', 1)), n, h


def make_slabs(src: Source, m: dict, rng: random.Random):
    S, k = m['size'], m['slabs']
    w = S / k
    rects = [(int(round(i * w)), int(round(j * w)), int(math.ceil(w)), int(math.ceil(w))) for j in range(k) for i in range(k)]
    light, dark = hexrgb(m['light']), hexrgb(m['dark'])

    def joints(x, y):
        mx, my = np.mod(x, w), np.mod(y, w)
        return np.minimum(np.minimum(mx, w - mx), np.minimum(my, w - my))

    # Balance the photo once to neutral, then tone each slab light or dark (a checker).
    base = balance(src.col(), np.array([0.8, 0.8, 0.8], np.float32), m.get('sat', 1))
    src_col = src.col
    src.col = lambda: base  # type: ignore[assignment]
    try:
        def tone(i, rr):
            i_, j_ = i % k, i // k
            t = dark if (i_ + j_) % 2 else light
            return (t / 0.8) * rr.uniform(0.97, 1.03)
        col, n, h = build_blocks(src, m, rects, joints, rng, tone)
    finally:
        src.col = src_col  # type: ignore[assignment]
    return np.clip(col, 0, 1), n, h


def make_weave(src: Source, m: dict, rng: random.Random):
    """The damask motif (same layout as the procedural painter), embossed on a fabric photo."""
    S = m['size']
    ppm = S / m['metres']
    fcol, fnor, fhgt = scaled_face(src, ppm)
    fcol, fnor, fhgt = wrap_tile(fcol, S), wrap_tile(fnor, S), wrap_tile(fhgt, S)
    mask = Image.new('L', (S, S), 0)
    d = ImageDraw.Draw(mask)
    n = 4
    for i in range(n):
        for j in range(n):
            for dx in (-S, 0, S):
                cx = ((i + 0.5 + (j % 2) * 0.5) / n) * S + dx
                cy = ((j + 0.5) / n) * S
                r = S / n / 2.6
                d.ellipse([cx - r * 0.55, cy - r, cx + r * 0.55, cy + r], fill=255)
                d.ellipse([cx - r, cy - r * 0.35, cx + r, cy + r * 0.35], fill=255)
    p = np.asarray(mask.filter(ImageFilter.GaussianBlur(1.6)), dtype=np.float32) / 255.0
    weave = lum(fcol)
    weave = 1 + (weave - weave.mean()) * 0.9
    base = 0.847 + (1 - 0.847) * 0.35 * p
    col = np.clip((base * weave)[..., None].repeat(3, -1), 0, 1)
    emboss = height_to_normal(p, 0.0025 / (m['metres'] / S))
    nrm = blend_normals(dec(fnor), emboss)
    h = 0.75 + 0.2 * p + 0.05 * fhgt
    return col, nrm, h


def make_direct(src: Source, m: dict, rng: random.Random):
    S = m['size']
    col = balance(resize(src.col(), S), hexrgb(m['target']), m.get('sat', 1))
    nrm = dec(resize(src.nor(), S))
    h = src.hgt()
    h = resize(h, S) if h is not None else None
    return col, nrm, h


# ── main ─────────────────────────────────────────────────────────────────────

def main():
    cfg = json.load(open(SRC))
    os.makedirs(OUT, exist_ok=True)
    manifest_path = os.path.join(OUT, 'surfaces.json')
    st = stamp()
    if '--force' not in sys.argv and os.path.exists(manifest_path):
        if json.load(open(manifest_path)).get('stamp') == st:
            print('surfaces up to date')
            return
    catalog = jget(f'{API}/assets?t=textures')
    print(f'catalogue: {len(catalog)} textures')
    # Keep a copy of the catalogue (id, name, categories, tags, size) for choosing sources.
    with open(os.path.join(ROOT, 'docs', 'textures-catalog.tsv'), 'w') as f:
        f.write('id\tname\tcategories\ttags\tdimensions_mm\n')
        for k in sorted(catalog):
            i = catalog[k]
            f.write(f"{k}\t{i.get('name', '')}\t{','.join(i.get('categories', []))}\t{','.join(i.get('tags', []))}\t{'x'.join(str(d) for d in i.get('dimensions', []))}\n")
    res = cfg.get('resolution', '2k')
    manifest = {'stamp': st, 'materials': {}}
    credits = []
    for key, m in cfg['materials'].items():
        src = None
        for cand in [c for c in m.get('candidates', []) if c.startswith('acg:') or c in catalog] + ([pick(catalog, {'search': m['search'], 'exclude': m.get('exclude', [])})] if m.get('search') else []):
            if not cand:
                continue
            try:
                src = AcgSource(cand[4:], res) if cand.startswith('acg:') else Source(catalog, cand, res)
                break
            except Exception as e:
                print(f'{key}: {cand} unavailable ({e})')
        if not src:
            print(f'{key}: no source found, keeping procedural')
            continue
        aid = src.id
        print(f'{key}: {aid} ({m["mode"]})')
        try:
            rng = random.Random(key)
            mode = m['mode']
            if mode == 'courses':
                col, nrm, h = make_courses(src, m, rng)
                metres = m['metres']
            elif mode == 'slabs':
                col, nrm, h = make_slabs(src, m, rng)
                metres = m['metres']
            elif mode == 'weave':
                col, nrm, h = make_weave(src, m, rng)
                metres = m['metres']
            else:
                col, nrm, h = make_direct(src, m, rng)
                metres = m.get('metres', src.metres)
        except Exception as e:
            print(f'{key}: failed ({e}), keeping procedural')
            continue
        save_rgb(col, os.path.join(OUT, f'{key}_col.jpg'))
        save_rgb(enc(nrm), os.path.join(OUT, f'{key}_nor.jpg'), q=92)
        entry = {
            'col': f'textures/{key}_col.jpg', 'nor': f'textures/{key}_nor.jpg', 'metres': round(metres, 3),
            'source': {'id': aid, 'name': src.name, 'authors': src.authors, 'url': src_url(src)},
        }
        pom = float(m.get('pom', 0))
        hp = os.path.join(OUT, f'{key}_hgt.png')
        if pom > 0 and h is not None:
            hs = max(256, m['size'] // 2)
            save_l(resize(np.clip(h, 0, 1), hs), hp)
            entry['hgt'] = f'textures/{key}_hgt.png'
            entry['depth'] = pom
        elif os.path.exists(hp):
            os.remove(hp)
        manifest['materials'][key] = entry
        credits.append(f'| {key} | [{src.name}]({src_url(src)}) | {src.authors} | CC0 ({"ambientCG" if isinstance(src, AcgSource) else "Poly Haven"}) |')
    json.dump(manifest, open(manifest_path, 'w'), indent=2)
    write_credits(credits)
    print(f'wrote {len(manifest["materials"])} surfaces')


def src_url(src) -> str:
    return f'https://ambientcg.com/view?id={src.id}' if isinstance(src, AcgSource) else f'https://polyhaven.com/a/{src.id}'


def write_credits(lines: list[str]):
    start, end = '<!-- surfaces:start -->', '<!-- surfaces:end -->'
    block = '\n'.join([start, '## Photo surfaces', '', 'Processed by `tools/fetch-surfaces.py` from `tools/surfaces.json`.', '',
                       '| Material | Source | Author | Licence |', '|---|---|---|---|', *lines, end])
    text = open(CREDITS).read() if os.path.exists(CREDITS) else '# Credits\n'
    if start in text and end in text:
        text = text[:text.index(start)] + block + text[text.index(end) + len(end):]
    else:
        text = text.rstrip() + '\n\n' + block + '\n'
    open(CREDITS, 'w').write(text)


if __name__ == '__main__':
    main()
