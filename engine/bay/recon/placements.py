"""Finds the places where advertising hangs, measures each face from solved photographs, and lists them.

    placements.py find              # detections in the solved panoramas, joined into places in the world
    placements.py look              # sharp crops of every candidate, and an open model's guess at what it is
    placements.py record            # measures what review.json accepts and merges it into ROOT/placements.json
    placements.py draw DIR [ID...]  # draws each recorded face back on its photographs
    placements.py solve             # poses for an area that has skyline poses only (Valencia has cameras.py)
    placements.py city OUT.json     # every advertising feature the city's sources hold, as metadata

Everything written is under world.ROOT and private. Only the place matters here: what an advertisement says is never
kept. `match` is the rule for IDs. `measure` is the rule for a face. README.md has the form of the list."""
import base64
import hashlib
import json
import math
import sys
from concurrent.futures import ThreadPoolExecutor

import cv2
import numpy as np
from scipy.optimize import linear_sum_assignment
from scipy.spatial import cKDTree

import world
from world import ROOT

SIGNS = ('object--sign--advertisement', 'object--banner', 'object--sign--store', 'object--sign--information')
WORK = ROOT / 'placements'
LEAST_ANGLE = 15.       # degrees between the two views furthest apart. Less than this and depth is a guess
OBLIQUE = 72.           # degrees off the face's own direction past which a view is not evidence for its corners


# ---- the list ----

def _order(p):
    f = p['face']
    return (*(round(v, 4) for v in (*f['centre'], f['turn'], f['tilt'], *f['size'])), p['kind'], p.get('id', ''))


def axes(face):
    """Right and up along the face as someone in front of it sees them, and the way it looks."""
    a, t = math.radians(face['turn']), math.radians(face['tilt'])
    out = np.array([math.sin(a) * math.cos(t), math.sin(t), -math.cos(a) * math.cos(t)])
    right = np.array([-math.cos(a), 0., -math.sin(a)])
    return right, np.cross(out, right), out


def _likeness(new, old):
    """2 for the same face, 0 for another. Place counts against the face's own size, so neighbours stay apart."""
    a, b = new['face'], old['face']
    right, up, out = axes(b)
    d = np.subtract(a['centre'], b['centre'])
    wide, tall = np.minimum(a['size'], b['size'])
    place = math.hypot(d @ right / max(.35, wide / 2), d @ up / max(.35, tall / 2), d @ out)
    turned = abs((a['turn'] - b['turn'] + 180) % 360 - 180) / 30
    size = abs(np.log(np.divide(a['size'], b['size']))).max() / math.log(1.5)
    return max(0., 2 - place - turned - size) if max(place, turned, size) < 1 else 0.


def _mint(p, used):
    """Six letters from the place itself, so the same photographs mint the same ID on any machine."""
    for salt in range(10000):
        h = hashlib.sha256(f"{_order(p)[:7]}{salt}".encode()).digest()
        name = 'ad-' + base64.b32encode(h).decode()[:6].lower()
        if name not in used:
            return name
    raise RuntimeError('no ID left')


def match(found, known):
    """The new list. A face found where a standing one was keeps its ID. A standing one nobody found is marked gone,
    and stays in the list so that its ID can never be minted again. One that comes back is a new placement."""
    found = sorted(({k: v for k, v in p.items() if k != 'id'} for p in found), key=_order)
    standing = sorted((p for p in known if p['state'] == 'standing'), key=_order)
    like = np.array([[_likeness(a, b) for b in standing] for a in found]).reshape(len(found), len(standing))
    pairs = {a: b for a, b in zip(*linear_sum_assignment(like, maximize=True)) if like[a, b] > 0}
    used = {p['id'] for p in known}
    out = [p for p in known if p['state'] != 'standing']
    out += [{**p, 'state': 'gone'} for n, p in enumerate(standing) if n not in pairs.values()]
    for n, p in enumerate(found):
        name = standing[pairs[n]]['id'] if n in pairs else _mint(p, used)
        used.add(name)
        out.append({'id': name, **p, 'state': 'standing'})
    return sorted(out, key=lambda p: p['id'])


# ---- one face ----

def corners(face):
    """Top left, top right, bottom right, bottom left, as seen from in front."""
    right, up, _ = axes(face)
    w, h = np.array(face['size']) / 2
    return np.array(face['centre']) + np.array([-right * w + up * h, right * w + up * h, right * w - up * h, -right * w - up * h])


def meet(c, d):
    """The point nearest to every ray from `c` along unit `d`."""
    m = np.eye(3) - d[:, :, None] * d[:, None, :]
    return np.linalg.solve(m.sum(0), (m @ c[:, :, None]).sum(0))[:, 0]


def on_plane(c, d, centre, out):
    return c + d * (((centre - c) @ out) / (d @ out))[..., None]


def measure(c, d):
    """A face from the rays of its four corners: `c` is n camera centres, `d` n x 4 unit rays in the world.

    error_cm is the greatest distance between the places any two views put the same corner, on the fitted plane."""
    middle = d.mean(1)
    middle /= np.linalg.norm(middle, axis=1, keepdims=True)
    spread = np.degrees(np.arccos((middle @ middle.T).clip(-1, 1)).max())
    if len(c) < 2 or spread < LEAST_ANGLE:
        raise ValueError(f'{len(c)} views {spread:.1f} degrees apart cannot place a face')
    p = np.array([meet(c, d[:, k]) for k in range(4)])
    centre = p.mean(0)
    out = np.linalg.svd(p - centre)[2][2]
    if (c.mean(0) - centre) @ out < 0:
        out = -out
    face = {'centre': centre.tolist(), 'turn': math.degrees(math.atan2(out[0], -out[2])) % 360,
            'tilt': math.degrees(math.asin(out[1]))}
    right, up, _ = axes(face)
    x, y = (p - centre) @ right, (p - centre) @ up
    face['size'] = [float(x[1] + x[2] - x[0] - x[3]) / 2, float(y[0] + y[1] - y[2] - y[3]) / 2]
    put = np.array([on_plane(a, b, centre, out) for a, b in zip(c, d)])
    apart = np.linalg.norm(put[:, None] - put[None], axis=3)
    square = np.linalg.norm(corners(face) - p, axis=1).max()
    return {**face, 'error_cm': float(apart.max() * 100), 'spread': float(spread), 'out_of_square_cm': float(square * 100)}


# ---- photographs ----

class Photo:
    """A posed panorama: pixels to rays in the world and back."""

    def __init__(self, i, pose, size=(3840, 7680)):
        self.id, self.c, self.R, self.size = i, np.array(pose['centre']), np.array(pose['R']), size
        self._pixels = None

    @property
    def pixels(self):
        if self._pixels is None:
            self._pixels = cv2.imread(str(ROOT / f'orig/{self.id}.jpg'))
            self.size = self._pixels.shape[:2]
        return self._pixels

    def ray(self, uv):
        uv = np.asarray(uv, float)
        h, w = self.size
        u, v = ((uv[..., 0] + .5) / w - .5) * 2 * np.pi, ((uv[..., 1] + .5) / h - .5) * np.pi
        return np.stack([np.cos(v) * np.sin(u), np.sin(v), np.cos(v) * np.cos(u)], -1) @ self.R

    def pixel(self, p):
        u, v = world.pano_pixel((np.asarray(p) - self.c) @ self.R.T, *self.size)
        return np.stack([u, v], -1)

    def sample(self, p):
        uv = self.pixel(p).astype(np.float32)
        return cv2.remap(self.pixels, uv[..., 0], uv[..., 1], cv2.INTER_LINEAR, borderMode=cv2.BORDER_WRAP)


def photos_held():
    meta = world.images()
    return {i: Photo(i, p, (meta[i]['height'], meta[i]['width'])) for i, p in json.loads((ROOT / 'cameras.json').read_text()).items()}


def facing(photo, face):
    """Degrees between the face's own direction and the camera."""
    d = photo.c - np.array(face['centre'])
    return math.degrees(math.acos(np.clip(d @ axes(face)[2] / np.linalg.norm(d), -1, 1)))


def flat(photo, face, around, scale):
    """The photograph laid on the face's plane: upright, `around` metres past each edge, `scale` pixels a metre."""
    right, up, _ = axes(face)
    w, h = np.array(face['size']) + 2 * around
    x = (np.arange(round(w * scale)) + .5) / scale - w / 2
    y = h / 2 - (np.arange(round(h * scale)) + .5) / scale
    return photo.sample(np.array(face['centre']) + x[None, :, None] * right + y[:, None, None] * up)


# ---- edges ----

def _edge(img, at, band, upright):
    """A straight edge near column `at` (row, if not upright): its place at both ends, and the share of lines on it."""
    g = cv2.GaussianBlur(img, (0, 0), 1.).astype(np.float32)
    g = np.abs(cv2.Sobel(g, cv2.CV_32F, int(upright), int(not upright))).max(2)
    g = g if upright else g.T
    lo, hi = max(1, round(at - band)), min(g.shape[1] - 1, round(at + band) + 1)
    if hi - lo < 3:
        return None
    strip = g[:, lo:hi]
    strip = strip / (strip.max(1, keepdims=True) + 12)
    n, best = len(strip), (-1, 0, 0)
    rows = np.arange(n)
    for a in np.arange(0, hi - lo - 1, .5):
        for b in np.arange(max(0, a - band / 2), min(hi - lo - 1, a + band / 2) + .1, .5):
            c = a + (b - a) * rows / (n - 1)
            k = c.astype(int)
            score = (strip[rows, k] * (1 - c + k) + strip[rows, np.minimum(k + 1, hi - lo - 1)] * (c - k)).mean()
            score -= .1 * abs((a + b) / 2 + lo - at) / band
            best = max(best, (score, a + lo, b + lo))
    return best


def find_corners(photo, face, band):
    """The four corners in one photograph, and the weakest edge's strength, searching `band` metres round `face`."""
    far = np.linalg.norm(photo.c - np.array(face['centre']))
    scale = float(np.clip(photo.size[1] / (2 * np.pi) / far, 20, 400))
    scale = min(scale, 900 / max(face['size']))
    around = band * 1.5
    img = flat(photo, face, around, scale)
    w, h = np.array(face['size']) * scale
    m, b = around * scale, max(3., band * scale)
    inner_y, inner_x = slice(round(m), round(m + h)), slice(round(m), round(m + w))
    sides = [_edge(img[inner_y], m, b, True), _edge(img[inner_y], m + w, b, True),
             _edge(img[:, inner_x], m, b, False), _edge(img[:, inner_x], m + h, b, False)]
    if any(s is None or s[0] < 0 for s in sides):
        return None, 0.
    left, right, top, bottom = sides

    def cross(v, t):        # x = v1 + (v2 - v1) (y - m) / h, and the same turned for y
        p, q = (v[2] - v[1]) / h, (t[2] - t[1]) / w
        y = (t[1] + q * (v[1] - p * m - m)) / (1 - p * q)
        return v[1] + p * (y - m), y

    at = np.array([cross(left, top), cross(right, top), cross(right, bottom), cross(left, bottom)]) + .5
    r, u, _ = axes(face)
    ww, hh = img.shape[1] / scale, img.shape[0] / scale
    p = np.array(face['centre']) + (at[:, :1] / scale - ww / 2) * r + (hh / 2 - at[:, 1:] / scale) * u
    return photo.pixel(p), min(s[0] for s in sides)


def solve_face(views, quads):
    return measure(np.array([p.c for p in views]), np.array([p.ray(q) for p, q in zip(views, quads)]))


def settle(views, quads):
    """Drops the views that disagree until the rest put every corner within 10 cm, or only three are left."""
    views, quads = list(views), list(quads)
    while True:
        got = solve_face(views, quads)
        if got['error_cm'] < 10 or len(views) <= 3:
            return got, views, quads
        c = corners(got)
        off = [np.linalg.norm(on_plane(p.c, p.ray(q), np.array(got['centre']), axes(got)[2]) - c, axis=1).max() for p, q in zip(views, quads)]
        for n in np.argsort(off)[::-1]:      # the worst one that the rest can do without
            rest = [k for k in range(len(views)) if k != n]
            try:
                solve_face([views[k] for k in rest], [quads[k] for k in rest])
            except ValueError:
                continue
            views, quads = [views[k] for k in rest], [quads[k] for k in rest]
            break
        else:
            return got, views, quads


def refine(face, views, bands=(.35, .2, .12)):
    """Finds the edges again in each view with a narrowing search. Returns the face and the views that hold it."""
    kept, quads = [], []
    for band in bands:
        band = min(band, min(face['size']) * .3)
        got = [(p, *find_corners(p, face, band)) for p in views if facing(p, face) < OBLIQUE]
        got = [g for g in got if g[1] is not None and g[2] > .3]
        if len(got) < 2:
            raise ValueError('edges found in fewer than two views')
        face, kept, quads = settle([g[0] for g in got], [g[1] for g in got])
    return face, kept, quads


# ---- candidates ----

def polygon(raw):
    """The rings of one detection, from the vector tile Mapillary stores it in, as shares of the image from its top left."""
    def fields(b):
        n = 0

        def number():
            nonlocal n
            v = shift = 0
            while True:
                v, shift, n = v | (b[n] & 127) << shift, shift + 7, n + 1
                if b[n - 1] < 128:
                    return v

        while n < len(b):
            key = number()
            if key & 7 == 2:
                size = number()
                n += size
                yield key >> 3, b[n - size:n]
            elif key & 7 == 0:
                yield key >> 3, number()
            else:
                raise ValueError('not a vector tile this reads')

    def numbers(b):
        v = shift = 0
        for x in b:
            v, shift = v | (x & 127) << shift, shift + 7
            if x < 128:
                yield v
                v = shift = 0

    rings = []
    for k, layer in fields(raw):
        if k != 3:
            continue
        parts = list(fields(layer))
        extent = next((v for k, v in parts if k == 5), 4096)
        for feature in (v for k, v in parts if k == 2):
            for ops in (list(numbers(v)) for k, v in fields(feature) if k == 4):
                at, n = np.zeros(2), 0
                while n < len(ops):
                    op, count = ops[n] & 7, ops[n] >> 3
                    n += 1
                    if op == 7:
                        continue
                    for _ in range(count):
                        at = at + [(v >> 1) ^ -(v & 1) for v in ops[n:n + 2]]
                        n += 2
                        if op == 1:
                            rings.append([])
                        rings[-1].append(at)
    return [np.array(r) / extent for r in rings]


def fetch_detections():
    import photos
    path = WORK / 'detections.json'
    held = json.loads(path.read_text()) if path.exists() else {}
    token = photos.TOKEN.read_text().strip()
    want = [i for i in json.loads((ROOT / 'cameras.json').read_text()) if i not in held]

    def one(i):
        got = photos.ask(f'{i}/detections', token, fields='id,value,geometry')['data']
        return i, [d for d in got if d['value'] in SIGNS]

    with ThreadPoolExecutor(4) as pool:
        held.update(pool.map(one, want))
    path.write_text(json.dumps(held))
    return held


def quad(uv, photo):
    """Four corners round a detected outline, in order from the top left, found in a view aimed at it."""
    d = photo.ray(uv)
    m = d.mean(0) / np.linalg.norm(d.mean(0))
    v = world.View(photo.c, photo.R, math.atan2(m[0], -m[2]), math.asin(m[1]), 2000, 2000, 3000)
    x, y, depth = v.project(photo.c + d)
    if (depth <= 0).any():
        return None
    hull = cv2.convexHull(np.float32(np.c_[x, y]))
    box = None
    for e in np.arange(.01, .12, .005):
        box = cv2.approxPolyDP(hull, e * cv2.arcLength(hull, True), True)
        if len(box) <= 4:
            break
    if len(box) != 4 or cv2.contourArea(box) < .8 * cv2.contourArea(hull):
        box = cv2.boxPoints(cv2.minAreaRect(hull))
    box = box.reshape(4, 2)
    box = box[np.argsort(np.arctan2(*(box - box.mean(0)).T[::-1]))]        # clockwise on the screen from the left
    box = np.roll(box, -int(np.argmin(box.sum(1))), axis=0)
    ray = v.f * v.forward + (box[:, :1] - v.w / 2) * v.right - (box[:, 1:] - v.h / 2) * v.up
    return photo.pixel(photo.c + ray)


def join(photos, detections, reach=30., near=3., slack=.45):
    """Groups detections whose rays meet, one a photograph. The best supported place is taken first."""
    at = []
    for i, ds in sorted(detections.items()):
        if i not in photos:
            continue
        p = photos[i]
        for d in ds:
            rings = polygon(base64.b64decode(d['geometry']))
            if not rings:
                continue
            uv = max(rings, key=len) * p.size[::-1]
            if np.ptp(uv[:, 0]) > p.size[1] / 4 or np.ptp(uv, axis=0).min() < 12:
                continue
            q = quad(uv, p)
            if q is not None:
                r = p.ray(q)
                m = r.mean(0) / np.linalg.norm(r.mean(0))
                at.append((p, d['value'], q, m, np.linalg.norm(r[0] - r[2])))
    c, m = np.array([a[0].c for a in at]), np.array([a[3] for a in at])
    size = np.array([a[4] for a in at])
    cam = np.unique([a[0].id for a in at], return_inverse=True)[1]
    free = np.ones(len(at), bool)
    starts = []
    for a in range(len(at)):
        b = np.flatnonzero((np.arange(len(at)) > a) & (cam != cam[a]) & (np.linalg.norm(c - c[a], axis=1) < 25))
        cos = m[b] @ m[a]
        base = c[b] - c[a]
        ta = (base @ m[a] - cos * (base * m[b]).sum(1)) / np.maximum(1 - cos ** 2, 1e-9)
        tb = ta * cos - (base * m[b]).sum(1)
        p, q = c[a] + ta[:, None] * m[a], c[b] + tb[:, None] * m[b]
        ok = (cos < math.cos(math.radians(4))) & (ta > near) & (tb > near) & (ta < reach) & (tb < reach) & (np.linalg.norm(p - q, axis=1) < slack)
        starts += [((p[k] + q[k]) / 2) for k in np.flatnonzero(ok)]
    starts = np.array(starts).reshape(-1, 3)

    def members(p):
        v = p - c
        t = (v * m).sum(1)
        off = np.linalg.norm(v - t[:, None] * m, axis=1)
        real = size * t
        ok = free & (t > near) & (t < reach) & (off < np.minimum(slack, .5 * real))
        if not ok.any():
            return np.zeros(0, int)
        ok &= abs(np.log(np.maximum(real, 1e-6) / np.median(real[ok]))) < .7
        ix = np.flatnonzero(ok)
        ix = ix[np.argsort(off[ix])]
        return np.sort(ix[np.unique(cam[ix], return_index=True)[1]])

    groups = []
    _, keep = np.unique(np.round(starts / .15), axis=0, return_index=True)
    starts = starts[np.sort(keep)]
    count = np.array([len(members(p)) for p in starts])
    while len(count) and count.max() >= 2:
        n = int(count.argmax())
        now = members(starts[n])
        if len(now) < count[n]:
            count[n] = len(now)
            continue
        p = meet(c[now], m[now])
        again = members(p)
        now = again if len(again) >= len(now) else now
        free[now] = False
        count[n] = 0
        groups.append([at[k] for k in now])
    return groups, len(at), int(free.sum())


def find():
    WORK.mkdir(exist_ok=True)
    photos = photos_held()
    groups, used, alone = join(photos, fetch_detections())
    out, failed = [], 0
    for g in groups:
        votes = {v: sum(a[1] == v for a in g) for v in SIGNS}
        try:
            face, views, quads = settle([a[0] for a in g], [a[2] for a in g])
        except (ValueError, np.linalg.LinAlgError):
            failed += 1
            continue
        if not all(.2 < s < 25 for s in face['size']) or abs(face['tilt']) > 45:
            failed += 1
            continue
        out.append({'face': face, 'votes': votes, 'views': [[p.id, q.tolist()] for p, q in zip(views, quads)], 'seen_in': len(g)})
    out.sort(key=lambda c: c['face']['centre'][2])
    for n, c in enumerate(out):
        c['name'] = f'c{n:03d}'
    (WORK / 'candidates.json').write_text(json.dumps(out, indent=1))
    print(f'{used} detections, {len(groups)} places seen in two or more photographs, {alone} detections joined to nothing')
    print(f'{len(out)} candidates measured, {failed} places whose views could not place a face')


if __name__ == '__main__':
    what = sys.argv[1]
    if what == 'find':
        find()
