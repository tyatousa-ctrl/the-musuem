#!/usr/bin/env python3
"""Build Central Park at real scale from open data.

Sources (all fetched here, in CI, which has network access):
  - OpenStreetMap via the Overpass API (ODbL; credit "© OpenStreetMap contributors"):
    the park boundary, drives, paths, transverse roads, water, lawns, woods,
    rock, buildings in and around the park, mapped trees, the Met's footprint
    and Fifth Avenue.
  - Elevation: AWS Terrain Tiles (Terrarium PNG, public, no key).
  - Citi Bike station positions: the public GBFS feed.

Game frame: metres, x = east (across the avenues), y = up, z = south (downtown),
so -z is uptown along Fifth Avenue. The Manhattan grid is rotated, so the
transform is fitted to Fifth Avenue's direction near the Met, and anchored so
the Fifth Avenue centreline level with the Met's middle sits at game (69, 0),
where the existing avenue is drawn. Height: Fifth Avenue there is y = -2.4.

Writes:
  client/public/assets/park/park.json  geometry for the client (large)
  shared/src/park/meta.ts              small: transform, bounds, loop, docks (a TS module)
and a credits block in docs/CREDITS.md.

Needs: python3, numpy, pillow.
"""
from __future__ import annotations

import base64
import hashlib
import io
import json
import math
import os
import sys
import time
import urllib.parse
import urllib.request

import numpy as np
from PIL import Image

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT_CLIENT = os.path.join(ROOT, 'client', 'public', 'assets', 'park', 'park.json')
OUT_META = os.path.join(ROOT, 'shared', 'src', 'park', 'meta.ts')
CREDITS = os.path.join(ROOT, 'docs', 'CREDITS.md')
UA = {'User-Agent': 'the-museum-build/1.0 (github.com/tyatousa-ctrl/the-musuem)'}

# Query box: the park plus a few blocks of city on every side (S, W, N, E).
BBOX = (40.7600, -73.9880, 40.8030, -73.9420)
OVERPASS = ['https://overpass-api.de/api/interpreter', 'https://overpass.kumi.systems/api/interpreter']
GBFS = 'https://gbfs.citibikenyc.com/gbfs/en/station_information.json'
TILES = 'https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png'
TILE_Z = 15

FIFTH_NAMES = ('Fifth Avenue', '5th Avenue')
EDGE_NAMES = (*FIFTH_NAMES, 'Central Park West', 'Central Park South', 'Central Park North', 'West 59th Street', 'West 110th Street', 'Cathedral Parkway', 'Frederick Douglass Circle', 'Duke Ellington Circle')
AVENUE_X = 69.0      # existing Fifth Avenue centreline in game x
AVENUE_Y = -2.4      # existing avenue level
HEIGHT_RES = 4.0     # metres per height sample
CITY_MARGIN = 350.0  # metres of city kept around the park boundary
SKYLINE_MIN_H = 120  # towers kept out to the whole box, for the skyline


def stamp() -> str:
    with open(os.path.abspath(__file__), 'rb') as f:
        return hashlib.sha256(f.read()).hexdigest()[:16]


def get(url: str, data: bytes | None = None, timeout=240) -> bytes:
    for attempt in range(5):
        try:
            req = urllib.request.Request(url, data=data, headers=UA)
            with urllib.request.urlopen(req, timeout=timeout) as r:
                return r.read()
        except Exception as e:
            if attempt == 4:
                raise
            print(f'  retry {url[:80]}: {e}')
            time.sleep(5 * (attempt + 1))
    raise RuntimeError


def overpass(q: str) -> dict:
    last = None
    for ep in OVERPASS:
        try:
            return json.loads(get(ep, urllib.parse.urlencode({'data': q}).encode()))
        except Exception as e:
            last = e
            print(f'overpass {ep} failed: {e}')
    raise RuntimeError(f'all overpass endpoints failed: {last}')


# ── geometry helpers ─────────────────────────────────────────────────────────

class Frame:
    """lat/lon <-> game metres."""
    def __init__(self, lat0: float, lon0: float):
        self.lat0, self.lon0 = lat0, lon0
        self.kx = math.cos(math.radians(lat0)) * 111320.0
        self.ky = 110540.0
        self.ue, self.un = 0.0, 1.0   # uptown unit vector in (east, north)
        self.tx, self.tz = 0.0, 0.0

    def en(self, lat, lon):
        return (np.asarray(lon) - self.lon0) * self.kx, (np.asarray(lat) - self.lat0) * self.ky

    def raw(self, lat, lon):
        e, n = self.en(lat, lon)
        x = e * self.un - n * self.ue
        z = -(e * self.ue + n * self.un)
        return x, z

    def xz(self, lat, lon):
        x, z = self.raw(lat, lon)
        return x + self.tx, z + self.tz

    def latlon(self, x, z):
        x = np.asarray(x) - self.tx
        z = np.asarray(z) - self.tz
        # inverse of the rotation above
        e = x * self.un - z * self.ue
        n = -x * self.ue - z * self.un
        return self.lat0 + n / self.ky, self.lon0 + e / self.kx


def simplify(pts: np.ndarray, tol: float) -> np.ndarray:
    """Douglas-Peucker on an (N, 2) array. Closed rings are split at their farthest point first."""
    if len(pts) < 3:
        return pts
    if np.linalg.norm(pts[0] - pts[-1]) < 1e-6:
        ring = pts[:-1]
        if len(ring) < 3:
            return pts
        far = int(np.argmax(np.linalg.norm(ring - ring[0], axis=1)))
        a = _dp(ring[:far + 1], tol)
        b = _dp(np.vstack([ring[far:], ring[:1]]), tol)
        return np.vstack([a, b[1:]])
    return _dp(pts, tol)


def _dp(pts: np.ndarray, tol: float) -> np.ndarray:
    if len(pts) < 3:
        return pts
    keep = np.zeros(len(pts), bool)
    keep[0] = keep[-1] = True
    stack = [(0, len(pts) - 1)]
    while stack:
        a, b = stack.pop()
        if b <= a + 1:
            continue
        p, q = pts[a], pts[b]
        d = q - p
        L = math.hypot(*d) or 1e-9
        seg = pts[a + 1:b]
        dist = np.abs(d[0] * (seg[:, 1] - p[1]) - d[1] * (seg[:, 0] - p[0])) / L
        i = int(np.argmax(dist))
        if dist[i] > tol:
            m = a + 1 + i
            keep[m] = True
            stack += [(a, m), (m, b)]
    return pts[keep]


def poly_area(r: np.ndarray) -> float:
    x, z = r[:, 0], r[:, 1]
    return 0.5 * float(np.dot(x, np.roll(z, -1)) - np.dot(z, np.roll(x, -1)))


def point_in_poly(x: float, z: float, ring: np.ndarray) -> bool:
    inside = False
    n = len(ring)
    j = n - 1
    for i in range(n):
        xi, zi = ring[i]
        xj, zj = ring[j]
        if (zi > z) != (zj > z) and x < (xj - xi) * (z - zi) / (zj - zi + 1e-12) + xi:
            inside = not inside
        j = i
    return inside


def dist_to_ring(x: float, z: float, ring: np.ndarray) -> float:
    a = ring
    b = np.roll(ring, -1, axis=0)
    d = b - a
    t = np.clip(((x - a[:, 0]) * d[:, 0] + (z - a[:, 1]) * d[:, 1]) / np.maximum((d ** 2).sum(1), 1e-9), 0, 1)
    px = a[:, 0] + t * d[:, 0]
    pz = a[:, 1] + t * d[:, 1]
    return float(np.sqrt((px - x) ** 2 + (pz - z) ** 2).min())


def flat(pts: np.ndarray) -> list[float]:
    return [round(float(v), 1) for v in pts.reshape(-1)]


def length(pts: np.ndarray) -> float:
    return float(np.sqrt((np.diff(pts, axis=0) ** 2).sum(1)).sum())


# ── OSM parsing ──────────────────────────────────────────────────────────────

def way_pts(el, fr: Frame) -> np.ndarray:
    g = el.get('geometry') or []
    if not g:
        return np.zeros((0, 2))
    lat = np.array([p['lat'] for p in g])
    lon = np.array([p['lon'] for p in g])
    x, z = fr.xz(lat, lon)
    return np.stack([x, z], 1)


def assemble_rings(member_ways: list[np.ndarray]) -> list[np.ndarray]:
    """Join open way pieces of a multipolygon into closed rings."""
    pieces = [w for w in member_ways if len(w) >= 2]
    rings = []
    while pieces:
        cur = pieces.pop(0)
        changed = True
        while changed and np.linalg.norm(cur[0] - cur[-1]) > 0.5:
            changed = False
            for i, p in enumerate(pieces):
                if np.linalg.norm(cur[-1] - p[0]) < 0.5:
                    cur = np.vstack([cur, p[1:]]); pieces.pop(i); changed = True; break
                if np.linalg.norm(cur[-1] - p[-1]) < 0.5:
                    cur = np.vstack([cur, p[::-1][1:]]); pieces.pop(i); changed = True; break
        if len(cur) >= 4:
            rings.append(cur)
    return rings


def polygons(el, fr: Frame) -> list[np.ndarray]:
    if el['type'] == 'way':
        p = way_pts(el, fr)
        return [p] if len(p) >= 4 else []
    if el['type'] == 'relation':
        outers = []
        for m in el.get('members', []):
            if m.get('type') == 'way' and m.get('role', 'outer') in ('outer', ''):
                g = m.get('geometry') or []
                if g:
                    lat = np.array([p['lat'] for p in g]); lon = np.array([p['lon'] for p in g])
                    x, z = fr.xz(lat, lon)
                    outers.append(np.stack([x, z], 1))
        return assemble_rings(outers)
    return []


def building_height(tags: dict) -> float:
    for k in ('height', 'building:height'):
        v = tags.get(k)
        if v:
            try:
                return float(str(v).split()[0].replace('m', ''))
            except ValueError:
                pass
    lv = tags.get('building:levels')
    if lv:
        try:
            return float(lv) * 3.3 + 2
        except ValueError:
            pass
    return 0.0


# ── elevation ────────────────────────────────────────────────────────────────

def tile_xy(lat, lon, z):
    n = 2 ** z
    x = (lon + 180) / 360 * n
    y = (1 - math.log(math.tan(math.radians(lat)) + 1 / math.cos(math.radians(lat))) / math.pi) / 2 * n
    return x, y


class Elevation:
    def __init__(self, bbox):
        s, w, n, e = bbox
        x0, y1 = tile_xy(s, w, TILE_Z)
        x1, y0 = tile_xy(n, e, TILE_Z)
        self.tx0, self.ty0 = int(x0), int(y0)
        tx1, ty1 = int(x1), int(y1)
        W = (tx1 - self.tx0 + 1) * 256
        H = (ty1 - self.ty0 + 1) * 256
        self.img = np.zeros((H, W), np.float32)
        for ty in range(self.ty0, ty1 + 1):
            for tx in range(self.tx0, tx1 + 1):
                raw = get(TILES.format(z=TILE_Z, x=tx, y=ty), timeout=60)
                a = np.asarray(Image.open(io.BytesIO(raw)).convert('RGB'), np.float32)
                elev = a[..., 0] * 256 + a[..., 1] + a[..., 2] / 256 - 32768
                # No-data pixels decode to -32768: fill with the tile's median.
                bad = elev < -200
                if bad.any():
                    elev[bad] = float(np.median(elev[~bad])) if (~bad).any() else 0.0
                oy, ox = (ty - self.ty0) * 256, (tx - self.tx0) * 256
                self.img[oy:oy + 256, ox:ox + 256] = elev
        print(f'elevation: {(tx1 - self.tx0 + 1) * (ty1 - self.ty0 + 1)} tiles, {self.img.min():.1f}..{self.img.max():.1f} m')

    def sample(self, lat, lon):
        lat = np.asarray(lat, np.float64); lon = np.asarray(lon, np.float64)
        n = 2 ** TILE_Z
        px = ((lon + 180) / 360 * n - self.tx0) * 256 - 0.5
        lr = np.radians(lat)
        py = ((1 - np.log(np.tan(lr) + 1 / np.cos(lr)) / math.pi) / 2 * n - self.ty0) * 256 - 0.5
        x0 = np.clip(np.floor(px).astype(int), 0, self.img.shape[1] - 2)
        y0 = np.clip(np.floor(py).astype(int), 0, self.img.shape[0] - 2)
        fx = np.clip(px - x0, 0, 1); fy = np.clip(py - y0, 0, 1)
        I = self.img
        return (I[y0, x0] * (1 - fx) * (1 - fy) + I[y0, x0 + 1] * fx * (1 - fy)
                + I[y0 + 1, x0] * (1 - fx) * fy + I[y0 + 1, x0 + 1] * fx * fy)


# ── the loop ─────────────────────────────────────────────────────────────────

def find_loop(drive_ways: list[dict], fr: Frame) -> tuple[np.ndarray, list[str]]:
    """Longest simple cycle (8-11.5 km) through the park drives: the 6.1-mile loop."""
    adj: dict[int, dict[int, float]] = {}
    pos: dict[int, np.ndarray] = {}
    names: dict[tuple[int, int], str] = {}
    for w in drive_ways:
        ids = w.get('nodes') or []
        pts = way_pts(w, fr)
        if len(ids) != len(pts):
            continue
        for i, nid in enumerate(ids):
            pos[nid] = pts[i]
        for a, b in zip(ids, ids[1:]):
            d = float(np.linalg.norm(pos[a] - pos[b]))
            adj.setdefault(a, {})[b] = d
            adj.setdefault(b, {})[a] = d
            names[(a, b)] = names[(b, a)] = w.get('tags', {}).get('name', '')
    if not adj:
        return np.zeros((0, 2)), []
    # Contract degree-2 chains into edges between junctions (each chain once, with an id).
    junction = {n for n, nb in adj.items() if len(nb) != 2}
    if not junction:
        junction = {next(iter(adj))}
    edges: dict[int, list[tuple[int, int, float, list[int]]]] = {j: [] for j in junction}
    walked: set[tuple[int, int]] = set()
    eid = 0
    for j in junction:
        for nb in adj[j]:
            if (j, nb) in walked:
                continue
            path = [j, nb]
            dist = adj[j][nb]
            prev, cur = j, nb
            while cur not in junction:
                nxt = [k for k in adj[cur] if k != prev]
                if not nxt:
                    break
                prev, cur = cur, nxt[0]
                dist += adj[prev][cur]
                path.append(cur)
            walked.add((path[0], path[1]))
            walked.add((path[-1], path[-2]))
            if cur in junction:
                edges[j].append((eid, cur, dist, path))
                edges[cur].append((eid, j, dist, path[::-1]))
                eid += 1
    best: tuple[float, list[int]] = (0.0, [])
    deadline = time.time() + 60

    def dfs(start, node, dist, used_nodes, used_edges, path):
        nonlocal best
        if time.time() > deadline:
            return
        for e_id, nxt, d, p in edges.get(node, []):
            if e_id in used_edges:
                continue
            tot = dist + d
            if tot > 11500:
                continue
            if nxt == start:
                if 8000 <= tot and tot > best[0]:
                    best = (tot, path + p[1:])
            elif nxt not in used_nodes:
                used_nodes.add(nxt); used_edges.add(e_id)
                dfs(start, nxt, tot, used_nodes, used_edges, path + p[1:])
                used_nodes.discard(nxt); used_edges.discard(e_id)

    for s0 in list(junction):
        dfs(s0, s0, 0.0, {s0}, set(), [s0])
    if not best[1]:
        return np.zeros((0, 2)), []
    pts = np.array([pos[n] for n in best[1]])
    used = sorted({names.get((a, b), '') for a, b in zip(best[1], best[1][1:])} - {''})
    return pts, used


# Points the full 6.1-mile loop passes, listed from behind the Met (lat, lon): down the
# East Drive to the south end past 6th Avenue, up the West Drive past Strawberry Fields,
# over Harlem Hill at the north end, and back down the East Drive. They keep the route
# off the cross drives. The result is reversed to run counter-clockwise, the direction
# riders use (uptown on the East Drive).
LOOP_WAYPOINTS = [
    (40.7790, -73.9665, 'East Drive'),   # behind the Met
    (40.7700, -73.9715, 'East Drive'),   # 66th
    (40.7663, -73.9760, None),           # south end, near 6th Avenue
    (40.7690, -73.9800, 'West Drive'),   # 63rd
    (40.7770, -73.9745, 'West Drive'),   # 72nd
    (40.7880, -73.9660, 'West Drive'),   # 86th
    (40.7975, -73.9590, None),           # Harlem Hill, north end
    (40.7950, -73.9530, 'East Drive'),   # 104th
    (40.7860, -73.9580, 'East Drive'),   # 90th
]
# Cross drives and spurs that are not part of the loop.
NOT_LOOP = ('Terrace Drive',)


def loop_via_waypoints(drive_ways: list[dict], fr: Frame) -> tuple[np.ndarray, list[str]]:
    """Chain shortest paths through the drives between LOOP_WAYPOINTS (edges already used cost 20x)."""
    import heapq
    adj: dict[int, dict[int, float]] = {}
    pos: dict[int, np.ndarray] = {}
    names: dict[tuple[int, int], str] = {}
    node_names: dict[int, set[str]] = {}
    for w in drive_ways:
        nm = w.get('tags', {}).get('name', '')
        if nm in NOT_LOOP:
            continue
        ids = w.get('nodes') or []
        pts = way_pts(w, fr)
        if len(ids) != len(pts):
            continue
        for i, nid in enumerate(ids):
            pos[nid] = pts[i]
            node_names.setdefault(nid, set()).add(nm)
        for a, b in zip(ids, ids[1:]):
            d = float(np.linalg.norm(pos[a] - pos[b]))
            adj.setdefault(a, {})[b] = d
            adj.setdefault(b, {})[a] = d
            names[(a, b)] = names[(b, a)] = nm
    if not adj:
        return np.zeros((0, 2)), []
    # Drives that nearly touch without sharing a node (a common mapping gap): join each
    # dead end to the nearest node of another way within 25 m.
    way_of: dict[int, int] = {}
    for wi, w in enumerate(drive_ways):
        for nid in w.get('nodes') or []:
            way_of.setdefault(nid, wi)
    all_ids = list(pos)
    allP = np.array([pos[i] for i in all_ids])
    joined = 0
    for nid in [n for n, nb in adj.items() if len(nb) == 1]:
        dd = np.linalg.norm(allP - pos[nid], axis=1)
        for j in np.argsort(dd)[:12]:
            other = all_ids[int(j)]
            if other == nid or other in adj[nid] or way_of.get(other) == way_of.get(nid):
                continue
            if dd[j] < 25:
                adj[nid][other] = adj.setdefault(other, {})[nid] = float(dd[j])
                names[(nid, other)] = names[(other, nid)] = names.get(next(iter(((nid, k) for k in adj[nid] if k != other)), (0, 0)), '')
                joined += 1
            break
    print(f'loop: joined {joined} near-touching drive ends')
    wps = []
    for la, lo, want in LOOP_WAYPOINTS:
        x, z = fr.xz(la, lo)
        cand = [i for i in pos if want is None or want in node_names.get(i, ())]
        P = np.array([pos[i] for i in cand])
        wps.append(cand[int(np.argmin(np.linalg.norm(P - np.array([float(x), float(z)]), axis=1)))])
    used: set[tuple[int, int]] = set()
    route = [wps[0]]
    for a, b in zip(wps, wps[1:] + wps[:1]):
        dist = {a: 0.0}; prev: dict[int, int] = {}
        pq = [(0.0, a)]
        while pq:
            d, u = heapq.heappop(pq)
            if u == b:
                break
            if d > dist.get(u, 1e18):
                continue
            for v, w in adj[u].items():
                nd = d + w * (20 if (u, v) in used else 1)
                if nd < dist.get(v, 1e18):
                    dist[v] = nd; prev[v] = u; heapq.heappush(pq, (nd, v))
        if b not in dist:
            print(f'loop: no drive route between waypoints {a} -> {b}')
            return np.zeros((0, 2)), []
        seg = [b]
        while seg[-1] != a:
            seg.append(prev[seg[-1]])
        seg.reverse()
        for u, v in zip(seg, seg[1:]):
            used.add((u, v)); used.add((v, u))
        route += seg[1:]
    pts = np.array([pos[n] for n in route[:-1]])
    used_names = sorted({names.get((u, v), '') for u, v in zip(route, route[1:])} - {''})
    return pts, used_names


def resample(pts: np.ndarray, step: float) -> np.ndarray:
    seg = np.sqrt((np.diff(pts, axis=0) ** 2).sum(1))
    s = np.concatenate([[0], np.cumsum(seg)])
    t = np.arange(0, s[-1], step)
    return np.stack([np.interp(t, s, pts[:, 0]), np.interp(t, s, pts[:, 1])], 1)


# ── main ─────────────────────────────────────────────────────────────────────

def main():
    st = stamp()
    if '--force' not in sys.argv and os.path.exists(OUT_META):
        if f"stamp: '{st}'" in open(OUT_META).read():
            print('park data up to date')
            return
    s, w, n, e = BBOX
    bb = f'{s},{w},{n},{e}'
    q = f"""
[out:json][timeout:300];
(
  relation["leisure"="park"]["name"="Central Park"];
  way["leisure"="park"]["name"="Central Park"];
  way["highway"]({bb});
  way["natural"~"^(water|wood|scrub|bare_rock|grassland|tree_row)$"]({bb});
  relation["natural"~"^(water|wood|bare_rock)$"]({bb});
  way["water"]({bb});
  way["landuse"~"^(grass|meadow|forest|recreation_ground)$"]({bb});
  way["leisure"~"^(pitch|garden|playground|track|dog_park)$"]({bb});
  way["building"]({bb});
  relation["building"]({bb});
  node["natural"="tree"]({bb});
  way["name"~"Metropolitan Museum of Art"]({bb});
  relation["name"~"Metropolitan Museum of Art"]({bb});
);
out geom;
"""
    print('overpass query...')
    osm = overpass(q)
    els = osm.get('elements', [])
    print(f'osm elements: {len(els)}')

    # Provisional frame centred on the box, then fit to Fifth Avenue.
    fr = Frame((s + n) / 2, (w + e) / 2)
    met = [el for el in els if 'Metropolitan Museum of Art' in el.get('tags', {}).get('name', '') and el['type'] in ('way', 'relation') and (el.get('tags', {}).get('building') or el.get('tags', {}).get('tourism') == 'museum')]
    met_rings = [r for el in met for r in polygons(el, fr)]
    if not met_rings:
        raise RuntimeError('Met footprint not found in OSM')
    # The main building: the biggest footprint near the middle of the box.
    met_rings = [r for r in met_rings if np.linalg.norm(r.mean(0)) < 3000] or met_rings
    met_ring = max(met_rings, key=lambda r: abs(poly_area(r)))
    print(f'Met footprint: {len(met_rings)} candidates, chosen area {abs(poly_area(met_ring)):.0f} m2')
    met_c = met_ring.mean(0)
    fifth = [way_pts(el, fr) for el in els if el['type'] == 'way' and el.get('tags', {}).get('name') in FIFTH_NAMES and el.get('tags', {}).get('highway')]
    print(f'Fifth Avenue ways: {len(fifth)}')
    fifth_pts = np.vstack([p for p in fifth if len(p)]) if fifth else np.zeros((0, 2))
    near = fifth_pts[np.linalg.norm(fifth_pts - met_c, axis=1) < 900] if len(fifth_pts) else fifth_pts
    if len(near) < 4:
        raise RuntimeError('Fifth Avenue not found near the Met')
    # Direction of Fifth Avenue (first principal axis), pointing uptown (north).
    c = near.mean(0)
    u, sv, vt = np.linalg.svd(near - c)
    d = vt[0]
    lat_c, lon_c = fr.latlon(c[0], c[1])
    # Convert that direction back to (east, north) in the provisional frame (identity rotation there).
    de, dn = d[0], -d[1]  # provisional x=e, z=-n
    if dn < 0:
        de, dn = -de, -dn
    L = math.hypot(de, dn)
    fr.ue, fr.un = de / L, dn / L
    print(f'Fifth Avenue bearing: {math.degrees(math.atan2(fr.ue, fr.un)):.2f} deg east of north')
    # Anchor: the point on Fifth Avenue's line level with the Met's centre -> (AVENUE_X, 0).
    # Build lat/lon of the Met centre and Fifth's centre in the provisional (unrotated) frame.
    prov = Frame(fr.lat0, fr.lon0)
    met_lat, met_lon = prov.latlon(met_c[0], met_c[1])
    c_lat, c_lon = prov.latlon(c[0], c[1])
    mx, mz = fr.raw(met_lat, met_lon)
    cx, cz = fr.raw(c_lat, c_lon)
    # In the rotated frame Fifth runs along z: its x is cx; the Met's middle is at z = mz.
    fr.tx = AVENUE_X - float(cx)
    fr.tz = -float(mz)
    print(f'anchor: Fifth Ave x={AVENUE_X} at the Met (lat {met_lat:.5f}, lon {met_lon:.5f})')

    # ── classify
    park_rings: list[np.ndarray] = []
    for el in els:
        t = el.get('tags', {})
        if t.get('leisure') == 'park' and t.get('name') == 'Central Park':
            park_rings += polygons(el, fr)
    if not park_rings:
        raise RuntimeError('Central Park boundary not found')
    park = max(park_rings, key=lambda r: abs(poly_area(r)))
    park = simplify(park, 0.5)
    px0, pz0 = park.min(0); px1, pz1 = park.max(0)
    bx0, bz0, bx1, bz1 = px0 - CITY_MARGIN, pz0 - CITY_MARGIN, px1 + CITY_MARGIN, pz1 + CITY_MARGIN
    print(f'park extents: x {px0:.0f}..{px1:.0f}, z {pz0:.0f}..{pz1:.0f} ({px1 - px0:.0f} x {pz1 - pz0:.0f} m)')

    def in_park(p: np.ndarray, margin=0.0) -> bool:
        x, z = float(p[0]), float(p[1])
        return point_in_poly(x, z, park) or (margin > 0 and dist_to_ring(x, z, park) < margin)

    def in_box(p, pad=0.0):
        return bx0 - pad <= p[0] <= bx1 + pad and bz0 - pad <= p[1] <= bz1 + pad

    out = {
        'drives': [], 'transverse': [], 'paths': [], 'steps': [], 'bridle': [], 'streets': [],
        'water': [], 'grass': [], 'woods': [], 'rock': [], 'pitches': [], 'buildings': [], 'trees': [],
    }
    drive_ways = []
    stats: dict[str, float] = {}
    for el in els:
        if el['type'] != 'way':
            continue
        t = el.get('tags', {})
        hw = t.get('highway')
        if not hw:
            continue
        p = way_pts(el, fr)
        if len(p) < 2:
            continue
        mid = p[len(p) // 2]
        inside = in_park(mid)
        name = t.get('name', '')
        if t.get('tunnel') in ('yes', 'building_passage') or t.get('area') == 'yes':
            continue
        bridge = 1 if t.get('bridge') and t.get('bridge') != 'no' else 0
        rec = {'p': flat(simplify(p, 0.4)), 'b': bridge}
        if name:
            rec['n'] = name
        if inside and ('Drive' in name or (hw in ('service', 'unclassified') and 'Drive' in t.get('alt_name', ''))):
            out['drives'].append(rec); drive_ways.append(el)
            stats[name] = stats.get(name, 0) + length(p)
        elif 'Transverse' in name or ('Street' in name and inside and hw in ('secondary', 'tertiary', 'primary', 'residential')):
            out['transverse'].append(rec)
        elif inside and hw == 'steps':
            out['steps'].append(rec)
        elif inside and hw == 'bridleway':
            out['bridle'].append(rec)
        elif inside and hw in ('footway', 'path', 'cycleway', 'pedestrian', 'track', 'service', 'living_street'):
            out['paths'].append(rec)
        elif not inside and in_box(mid) and hw in ('primary', 'secondary', 'tertiary', 'residential', 'unclassified', 'trunk'):
            rec['w'] = 18 if name in EDGE_NAMES or hw in ('primary', 'secondary') else 11
            out['streets'].append(rec)
    print('drives by name:', {k: round(v) for k, v in sorted(stats.items())})

    for el in els:
        t = el.get('tags', {})
        kind = None
        if t.get('natural') == 'water' or t.get('water'):
            kind = 'water'
        elif t.get('natural') in ('wood', 'scrub') or t.get('landuse') == 'forest':
            kind = 'woods'
        elif t.get('natural') == 'bare_rock':
            kind = 'rock'
        elif t.get('landuse') in ('grass', 'meadow', 'recreation_ground') or t.get('natural') == 'grassland' or t.get('leisure') in ('garden', 'dog_park'):
            kind = 'grass'
        elif t.get('leisure') in ('pitch', 'track', 'playground'):
            kind = 'pitches'
        if kind:
            for r in polygons(el, fr):
                c0 = r.mean(0)
                if not in_park(c0, 30):
                    continue
                rs = simplify(r, 0.6)
                if len(rs) >= 4 and abs(poly_area(rs)) > 8:
                    rec = {'p': flat(rs)}
                    if t.get('name'):
                        rec['n'] = t['name']
                    out[kind].append(rec)
        if t.get('building') and el['type'] in ('way', 'relation') and 'Metropolitan Museum' not in t.get('name', ''):
            h = building_height(t)
            for r in polygons(el, fr):
                c0 = r.mean(0)
                inside = in_park(c0)
                if not in_box(c0):
                    continue
                near_edge = inside or dist_to_ring(float(c0[0]), float(c0[1]), park) < CITY_MARGIN
                if not near_edge and h < SKYLINE_MIN_H:
                    continue
                # Skip anything that overlaps the game museum's footprint (it has its own building).
                if -80 < c0[0] < 45 and -100 < c0[1] < 100:
                    continue
                # ...and the block front across Fifth that the exterior already draws.
                if 75 < c0[0] < 130 and abs(c0[1]) < 220:
                    continue
                rs = simplify(r, 0.8)
                if len(rs) < 4 or abs(poly_area(rs)) < 12:
                    continue
                rec = {'p': flat(rs), 'h': round(h or (8 if inside else 22), 1)}
                if inside:
                    rec['park'] = 1
                if t.get('name'):
                    rec['n'] = t['name']
                out['buildings'].append(rec)
        if el['type'] == 'node' and t.get('natural') == 'tree':
            x, z = fr.xz(el['lat'], el['lon'])
            if in_park(np.array([x, z]), 5):
                out['trees'] += [round(float(x), 1), round(float(z), 1)]
    print({k: len(v) for k, v in out.items()})

    # ── elevation grid over the box
    elev = Elevation(BBOX)
    gx = np.arange(bx0, bx1 + HEIGHT_RES, HEIGHT_RES)
    gz = np.arange(bz0, bz1 + HEIGHT_RES, HEIGHT_RES)
    X, Z = np.meshgrid(gx, gz)
    lat, lon = fr.latlon(X, Z)
    H = elev.sample(lat, lon)
    alat, alon = fr.latlon(AVENUE_X, 0.0)
    h0 = float(elev.sample(alat, alon))
    Y = H - h0 + AVENUE_Y
    # Flatten the game museum's lot and the avenue strip to their built levels.
    museum_lot = (X > -75) & (X < 41) & (Z > -95) & (Z < 95)
    avenue = (X >= 41) & (X <= 140) & (np.abs(Z) < 220)
    # Blend real terrain into the built levels over 60 m so there are no steps.
    def feather(mask_dist):
        return np.clip(1 - mask_dist / 60.0, 0, 1)
    d_lot = np.maximum.reduce([-75 - X, X - 41, -95 - Z, Z - 95, np.zeros_like(X)])
    d_ave = np.maximum.reduce([41 - X, X - 140, np.abs(Z) - 220, np.zeros_like(X)])
    w_ave = np.where(avenue, 1.0, feather(d_ave))
    w_lot = np.where(museum_lot, 1.0, feather(d_lot))
    Y = Y * (1 - w_ave) + AVENUE_Y * w_ave
    Y = Y * (1 - w_lot) + (-0.3) * w_lot
    # Lakes: the elevation data has water surfaces near sea level. Set each body's level
    # from its shoreline (just outside the edge) and carve a bed 1.2 m below it.
    for wrec in out['water']:
        ring = np.array(wrec['p']).reshape(-1, 2)
        c0 = ring.mean(0)
        out_ring = c0 + (ring - c0) * 1.0 + (ring - c0) / np.maximum(np.linalg.norm(ring - c0, axis=1, keepdims=True), 1e-6) * 6.0
        sl, so = fr.latlon(out_ring[:, 0], out_ring[:, 1])
        shore = elev.sample(sl, so) - h0 + AVENUE_Y
        level = float(np.percentile(shore, 25)) - 0.4
        wrec['y'] = round(level, 2)
        x0r, z0r = ring.min(0); x1r, z1r = ring.max(0)
        ix0 = max(0, int((x0r - gx[0]) / HEIGHT_RES)); ix1 = min(len(gx) - 1, int((x1r - gx[0]) / HEIGHT_RES) + 1)
        iz0 = max(0, int((z0r - gz[0]) / HEIGHT_RES)); iz1 = min(len(gz) - 1, int((z1r - gz[0]) / HEIGHT_RES) + 1)
        for iz in range(iz0, iz1 + 1):
            for ix in range(ix0, ix1 + 1):
                if point_in_poly(gx[ix], gz[iz], ring):
                    Y[iz, ix] = level - 1.2
                elif Y[iz, ix] < level and dist_to_ring(gx[ix], gz[iz], ring) < 8:
                    Y[iz, ix] = level + 0.2   # lift the bank back up where the data dips
    print(f'water levels: {sorted({w["y"] for w in out["water"]})[:8]}...')
    heights_dm = np.clip(np.round(Y * 10), -32768, 32767).astype('<i2')

    # Land cover on the same grid: 0 city, 1 park ground, 2 lawn, 3 woods, 4 rock, 5 water, 6 pitch.
    from PIL import ImageDraw
    cover = Image.new('L', (len(gx), len(gz)), 0)
    cd = ImageDraw.Draw(cover)
    to_px = lambda ring: [((x - gx[0]) / HEIGHT_RES, (z - gz[0]) / HEIGHT_RES) for x, z in ring]
    cd.polygon(to_px(park), fill=1)
    for kind, val in (('grass', 2), ('pitches', 6), ('woods', 3), ('rock', 4), ('water', 5)):
        for rec in out[kind]:
            cd.polygon(to_px(np.array(rec['p']).reshape(-1, 2)), fill=val)
    cover_b = np.asarray(cover, np.uint8)
    print(f'height grid {heights_dm.shape[1]} x {heights_dm.shape[0]} at {HEIGHT_RES} m; y {Y.min():.1f}..{Y.max():.1f}')

    # ── the loop and checkpoints
    loop, loop_names = loop_via_waypoints(drive_ways, fr)
    if not len(loop):
        loop, loop_names = find_loop(drive_ways, fr)
    loop_len = length(np.vstack([loop, loop[:1]])) if len(loop) else 0.0
    print(f'loop: {loop_len:.0f} m ({loop_len / 1609.34:.2f} mi) via {loop_names}')
    if len(loop):
        # Start/finish nearest the Met; run counter-clockwise (the direction riders use).
        if poly_area(loop) > 0:  # make sure it runs counter-clockwise on the map
            loop = loop[::-1]
            loop = np.vstack([loop[-1:], loop[:-1]])
        loop_s = simplify(np.vstack([loop, loop[:1]]), 0.5)
        checkpoints = resample(np.vstack([loop, loop[:1]]), 400.0)
    else:
        loop_s = loop
        checkpoints = loop

    # ── Citi Bike docks
    docks = []
    try:
        info = json.loads(get(GBFS, timeout=60))
        for stn in info['data']['stations']:
            x, z = fr.xz(stn['lat'], stn['lon'])
            p = np.array([float(x), float(z)])
            if in_box(p, -CITY_MARGIN + 160) and (in_park(p) or dist_to_ring(p[0], p[1], park) < 160):
                docks.append({'id': str(stn['station_id']), 'name': stn['name'], 'x': round(float(x), 1), 'z': round(float(z), 1), 'cap': int(stn.get('capacity') or 20)})
    except Exception as ex:
        print(f'citi bike feed failed: {ex}')
    # A dock on the park-side sidewalk south of the Met's steps, along the kerb.
    docks.append({'id': 'met', 'name': 'The Met, Fifth Ave', 'x': 60.4, 'z': 39.0, 'cap': 12})
    print(f'docks: {len(docks)}')

    data = {
        'stamp': st, 'credit': '© OpenStreetMap contributors (ODbL); elevation: AWS Terrain Tiles; docks: Citi Bike GBFS',
        'park': flat(park),
        'bounds': [round(bx0, 1), round(bz0, 1), round(bx1, 1), round(bz1, 1)],
        'height': {'x0': round(float(gx[0]), 1), 'z0': round(float(gz[0]), 1), 'res': HEIGHT_RES, 'w': int(len(gx)), 'h': int(len(gz)),
                   'dm': base64.b64encode(heights_dm.tobytes()).decode(),
                   'cover': base64.b64encode(cover_b.tobytes()).decode()},
        'loop': flat(loop_s), 'loopLength': round(loop_len, 1),
        **out,
    }
    meta = {
        'stamp': st,
        'frame': {'lat0': fr.lat0, 'lon0': fr.lon0, 'ue': fr.ue, 'un': fr.un, 'tx': fr.tx, 'tz': fr.tz},
        'bounds': data['bounds'], 'park': data['park'],
        'loop': {'length': round(loop_len, 1), 'names': loop_names, 'checkpoints': flat(checkpoints)},
        'docks': docks,
    }
    os.makedirs(os.path.dirname(OUT_CLIENT), exist_ok=True)
    os.makedirs(os.path.dirname(OUT_META), exist_ok=True)
    json.dump(data, open(OUT_CLIENT, 'w'), separators=(',', ':'))
    with open(OUT_META, 'w') as f:
        f.write('// Generated by tools/fetch-park.py. Do not edit.\n')
        f.write(f"export const PARK_META = {json.dumps(meta, indent=1)} as const;\n".replace('"stamp": "' + st + '"', f"stamp: '{st}'"))
    print(f'wrote {OUT_CLIENT} ({os.path.getsize(OUT_CLIENT) / 1e6:.1f} MB) and {OUT_META}')
    write_credits()


def write_credits():
    start, end = '<!-- park:start -->', '<!-- park:end -->'
    block = '\n'.join([start, '## Central Park', '',
        'Built by `tools/fetch-park.py`.', '',
        '- Map data © [OpenStreetMap](https://www.openstreetmap.org/copyright) contributors, ODbL 1.0.',
        '- Elevation: [AWS Terrain Tiles](https://registry.opendata.aws/terrain-tiles/) (USGS 3DEP and others; see their attribution).',
        '- Citi Bike station locations: [Citi Bike GBFS feed](https://citibikenyc.com/system-data), used under its data licence.', end])
    text = open(CREDITS).read() if os.path.exists(CREDITS) else '# Credits\n'
    if start in text and end in text:
        text = text[:text.index(start)] + block + text[text.index(end) + len(end):]
    else:
        text = text.rstrip() + '\n\n' + block + '\n'
    open(CREDITS, 'w').write(text)


if __name__ == '__main__':
    main()
