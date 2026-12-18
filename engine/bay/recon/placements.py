"""Finds the places where advertising hangs, measures each face from solved photographs, and lists them.

    placements.py find              # detections in the solved panoramas, joined into places in the world
    placements.py look              # sharp crops of every candidate, and an open model's guess at what it is
    placements.py record            # measures what review.json accepts and merges it into ROOT/placements.json
    placements.py draw DIR [ID...]  # draws each recorded face back on its photographs
    placements.py crops DIR         # every candidate's crop, filed as recorded, not measured or rejected
    placements.py solve             # poses for a small area from its photographs and survey (Valencia has cameras.py)
    placements.py tighten           # those poses again, with what is printed on each accepted face as extra matches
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
F = 7680 / (2 * np.pi)   # pixels a radian in a full-size panorama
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
    """A straight edge near column `at` (row, if not upright): its place at both ends, and its strength.

    The strength is that of its weaker half. A face's edge runs the whole way, a line of print inside it does not."""
    g = cv2.GaussianBlur(img, (0, 0), 1.).astype(np.float32)
    g = np.abs(cv2.Sobel(g, cv2.CV_32F, int(upright), int(not upright))).max(2)
    g = g if upright else g.T
    lo, hi = max(1, round(at - band)), min(g.shape[1] - 1, round(at + band) + 1)
    if hi - lo < 3:
        return None
    strip = g[:, lo:hi]
    strip = strip / (strip.max(1, keepdims=True) + 12)
    n, best = len(strip), (-1, 0, 0)
    if n < 8:
        return None
    rows, parts = np.arange(n), np.arange(8) * n // 8
    lengths = np.diff(np.r_[parts, n])
    for a in np.arange(0, hi - lo - 1, .5):
        for b in np.arange(max(0, a - band / 2), min(hi - lo - 1, a + band / 2) + .1, .5):
            c = a + (b - a) * rows / (n - 1)
            k = c.astype(int)
            line = strip[rows, k] * (1 - c + k) + strip[rows, np.minimum(k + 1, hi - lo - 1)] * (c - k)
            score = np.sort(np.add.reduceat(line, parts) / lengths)[:len(parts) // 2].mean()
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
    at, strength = _box(img, around * scale, w, h, max(3., band * scale))
    return (None, 0.) if at is None else (photo.pixel(_lay(face, at, img.shape, scale)), strength)


def solve_face(views, quads):
    return measure(np.array([p.c for p in views]), np.array([p.ray(q) for p, q in zip(views, quads)]))


def settle(views, quads, within=.1):
    """The face most views agree on, and those views. Poles, wires and a misread edge spoil some corners in any set,
    so each pair of views far enough apart proposes a face, and the one with the most support is measured again."""
    c, d = np.array([p.c for p in views]), np.array([p.ray(q) for p, q in zip(views, quads)])

    def off(face):
        out = axes(face)[2]
        put = np.array([on_plane(a, b, np.array(face['centre']), out) for a, b in zip(c, d)])
        e = np.linalg.norm(put - corners(face), axis=2).max(1)
        back = ((c - face['centre']) @ out) <= 0
        return np.where(back, np.inf, e)

    best = None
    pairs = [(a, b) for a in range(len(views)) for b in range(a + 1, len(views))]
    for pair in pairs[::max(1, len(pairs) // 400)]:
        try:
            face = measure(c[list(pair)], d[list(pair)])
        except (ValueError, np.linalg.LinAlgError):
            continue
        if min(face['size']) <= .1 or max(face['size']) > 30:
            continue
        slack = max(within, .04 * max(face['size']))
        e = off(face)
        score = (np.minimum(e, slack) / slack).sum()
        if best is None or score < best[0]:
            best = (score, face, slack)
    if best is None:
        raise ValueError('no two views can place a face')
    _, face, slack = best
    keep = None
    for limit in (slack, slack, max(within / 2, slack / 2), max(within / 2, slack / 2)):
        now = np.flatnonzero(off(face) < limit)
        if len(now) < 2:
            break
        try:
            face, keep = measure(c[now], d[now]), now
        except (ValueError, np.linalg.LinAlgError):
            break
    if keep is None:
        raise ValueError('the views do not agree')
    return face, [views[k] for k in keep], [quads[k] for k in keep]


def _box(img, m, w, h, b):
    """Four corners in a flattened picture whose face should start at `m` and be `w` x `h`, and the weakest edge."""
    inner_y, inner_x = slice(round(m), round(m + h)), slice(round(m), round(m + w))
    sides = [_edge(img[inner_y], m, b, True), _edge(img[inner_y], m + w, b, True),
             _edge(img[:, inner_x], m, b, False), _edge(img[:, inner_x], m + h, b, False)]
    if any(s is None or s[0] < 0 for s in sides):
        return None, 0.
    left, right, top, bottom = sides

    def cross(v, t):
        p, q = (v[2] - v[1]) / h, (t[2] - t[1]) / w
        y = (t[1] + q * (v[1] - p * m - m)) / (1 - p * q)
        return v[1] + p * (y - m), y

    at = np.array([cross(left, top), cross(right, top), cross(right, bottom), cross(left, bottom)]) + .5
    return at, min(s[0] for s in sides)


def _lay(face, at, shape, scale):
    """World points of pixels of a flattened picture."""
    r, u, _ = axes(face)
    return np.array(face['centre']) + (at[:, :1] / scale - shape[1] / scale / 2) * r + (shape[0] / scale / 2 - at[:, 1:] / scale) * u


def _line_up(img, ref):
    """The homography that takes one flattened picture onto another through what is printed on the face."""
    sift = cv2.SIFT_create(nfeatures=3000, contrastThreshold=.015)
    (ka, da), (kb, db) = sift.detectAndCompute(img, None), sift.detectAndCompute(ref, None)
    if da is None or db is None or min(len(da), len(db)) < 12:
        return None
    got = [m for m, *n in cv2.BFMatcher().knnMatch(da, db, k=2) if n and m.distance < .78 * n[0].distance]
    if len(got) < 12:
        return None
    a, b = np.float32([ka[m.queryIdx].pt for m in got]), np.float32([kb[m.trainIdx].pt for m in got])
    H, ok = cv2.findHomography(a, b, cv2.USAC_MAGSAC, 2.)
    if H is None or ok.sum() < 12 or np.ptp(b[ok.ravel() > 0], axis=0).min() < .25 * min(ref.shape[:2]):
        return None
    h, w = ref.shape[:2]
    box = np.float32([[0, 0], [w, 0], [w, h], [0, h]])
    moved = cv2.perspectiveTransform(box[None], H)[0]
    return H if np.linalg.norm(moved - box, axis=1).max() < .35 * max(w, h) else None


def together(face, views, band):
    """Corners in every view at once. The views are lined up on the sharpest one through the printed face, and their
    median loses the wires, poles and reflections that cross it. The edges are found once, on that median, and
    carried back into each photograph's own pixels."""
    around = max(band * 1.6, .06 * max(face['size']))
    near = min(np.linalg.norm(p.c - np.array(face['centre'])) for p in views)
    scale = min(float(np.clip(F / near, 20, 400)), 1400 / max(face['size']))
    imgs = [flat(p, face, around, scale) for p in views]
    sharp = [np.linalg.norm(p.c - np.array(face['centre'])) / math.cos(math.radians(facing(p, face))) for p in views]
    first = int(np.argmin(sharp))
    turn = [np.eye(3) if n == first else _line_up(a, imgs[first]) for n, a in enumerate(imgs)]
    use = [n for n, H in enumerate(turn) if H is not None]
    if len(use) < 3:
        return None
    shape = imgs[first].shape
    median = np.median([cv2.warpPerspective(imgs[n], turn[n], shape[1::-1], borderMode=cv2.BORDER_REPLICATE) for n in use], axis=0).astype(np.uint8)
    w, h = np.array(face['size']) * scale
    at, strength = _box(median, around * scale, w, h, max(3., band * scale))
    if at is None or strength < .12:
        return None

    def back(points):
        for n in use:
            mine = cv2.perspectiveTransform(np.float64(points - .5)[None], np.linalg.inv(turn[n]))[0] + .5
            yield views[n], views[n].pixel(_lay(face, mine, shape, scale))

    x, y = np.meshgrid(np.linspace(.12, .88, 10), np.linspace(.12, .88, 5))
    x, y = x.ravel()[:, None], y.ravel()[:, None]
    inside = (1 - y) * ((1 - x) * at[0] + x * at[1]) + y * ((1 - x) * at[3] + x * at[2])
    return list(back(at)), median, at, strength, list(back(inside))


def agreeing(face, views, quads, limit=.1):
    """The views whose corners all lie within `limit` metres of each other on the face, preferring many and far apart."""
    out, centre = axes(face)[2], np.array(face['centre'])
    put = np.array([on_plane(p.c, p.ray(q), centre, out) for p, q in zip(views, quads)])
    apart = np.linalg.norm(put[:, None] - put[None], axis=3).max(2)
    look = np.array([(p.c - centre) / np.linalg.norm(p.c - centre) for p in views])
    angle = np.degrees(np.arccos((look @ look.T).clip(-1, 1)))
    best = (0, None)
    for a, b in zip(*np.nonzero(np.triu(apart < limit * .9, 1))):
        if angle[a, b] < LEAST_ANGLE:
            continue
        now = [a, b]
        while True:
            worst = np.where(np.isin(np.arange(len(views)), now), np.inf, apart[:, now].max(1))
            n = int(worst.argmin())
            if worst[n] >= limit * .9:
                break
            now.append(n)
        score = min(angle[np.ix_(now, now)].max(), 90) / 90 + min(len(now), 10) / 10
        if score > best[0]:
            best = (score, sorted(now))
    if best[1] is None:
        raise ValueError('no two views agree')
    return [views[k] for k in best[1]], [quads[k] for k in best[1]]


def same_picture(face, views, least=.5):
    """The views that show the same thing on the face as most others do. Corners can agree on a neighbour's edges or
    on an opening behind the sign. What lies between them cannot."""
    scale = 90 / min(face['size'])
    flats = []
    for p in views:
        g = cv2.GaussianBlur(cv2.cvtColor(flat(p, face, 0, scale), cv2.COLOR_BGR2GRAY), (0, 0), 2.5).astype(float)
        flats.append((g - g.mean()) / (g.std() + 1e-6))
    like = np.array([[(a * b).mean() for b in flats] for a in flats])
    np.fill_diagonal(like, np.nan)
    score = np.nanmedian(like, axis=1) if len(views) > 2 else np.nanmax(like, axis=1)
    return [bool(v > least) for v in score]


def refine(face, views, bands=(.5, .3, .15)):
    """Finds the edges again with a narrowing search. Returns the face, the views that hold it and how it was done.

    The views together decide which edge is the face's. Then each photograph finds that edge for itself, so the
    corners it gives are its own evidence."""
    how = 'apart'
    for n, band in enumerate((*bands, bands[-1])):
        band = min(max(band, band * face['size'][1] / 3), min(face['size']) * .3)
        seen = [p for p in views if facing(p, face) < OBLIQUE]
        if len(seen) < 2:
            raise ValueError('fewer than two views face it')
        both = together(face, seen, band) if n < len(bands) else None
        if both:
            got, how = both[0], 'together'
        else:
            alone = [(p, *find_corners(p, face, band)) for p in seen]
            got = [(p, q) for p, q, s in alone if q is not None and s > .2]
        if len(got) < 2:
            raise ValueError('edges found in fewer than two views')
        face, kept, quads = settle([g[0] for g in got], [g[1] for g in got])
    return face, kept, quads, how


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


def join(photos, detections, reach=60., near=3., slack=.45):
    """Groups detections whose rays meet, one a photograph. The best supported place is taken first.

    A small sign is only worth joining within 30 m. A large face is seen further, and its outline's middle wanders more."""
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
        ok = free & (t > near) & (t < np.where(real > 4, reach, reach / 2)) & (off < np.maximum(np.minimum(slack, .5 * real), .07 * real))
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

    def placed(g):
        try:
            face, views, quads = settle([a[0] for a in g], [a[2] for a in g], .3)
        except (ValueError, np.linalg.LinAlgError):
            return None
        return (g, face, views, quads) if all(.2 < s < 25 for s in face['size']) and abs(face['tilt']) < 45 else None

    ready = []
    for new in sorted((x for x in map(placed, groups) if x), key=lambda x: -len(x[0])):
        # a large face whose outline the detector broke up comes out as several places on top of each other
        for n, old in enumerate(ready):
            if _likeness({'face': new[1]}, {'face': old[1]}):
                have = {a[0].id for a in old[0]}
                ready[n] = placed(old[0] + [a for a in new[0] if a[0].id not in have]) or old
                break
        else:
            ready.append(new)
    failed = len(groups) - len(ready)
    for g, face, views, quads in ready:
        votes = {v: sum(a[1] == v for a in g) for v in SIGNS}
        out.append({'face': face, 'votes': votes, 'views': [[p.id, q.tolist()] for p, q in zip(views, quads)], 'seen_in': len(g)})
    out.sort(key=lambda c: c['face']['centre'][2])
    for n, c in enumerate(out):
        c['name'] = f'c{n:03d}'
    (WORK / 'candidates.json').write_text(json.dumps(out, indent=1))
    print(f'{used} detections, {len(groups)} places seen in two or more photographs, {alone} detections joined to nothing')
    print(f'{len(out)} candidates measured, {failed} places merged or whose views could not place a face')


# ---- what a candidate is ----

# Words the open model chooses between, and what each one means here. Only an advertisement is a placement.
WORDS = {
    'a billboard advertisement': 'ad', 'a poster advertisement in a frame': 'ad', 'an advertising panel on a bus shelter': 'ad',
    'a digital advertising screen': 'ad', 'a large printed advertisement on a wall': 'ad',
    'the name sign of a shop or restaurant': 'shop', 'a shop awning with lettering': 'shop', 'a restaurant menu in a window': 'shop',
    'a neon sign in a window': 'shop', 'a street name sign': 'street', 'a traffic or parking sign': 'street',
    'a banner hanging from a lamp post': 'lamp banner', 'a real estate for sale or for lease sign': 'notice',
    'paper flyers taped to a wall or window': 'notice', 'a painted mural': 'mural', 'graffiti': 'mural',
    'a window with curtains': 'nothing', 'a plain building wall': 'nothing', 'a parked vehicle': 'nothing', 'a flag': 'nothing'}


def proposed(c):
    """Whether a candidate is probably advertising: the detector and the model must both say so. review.json decides."""
    votes, words = c['votes'], c['guess']
    return votes[SIGNS[0]] + votes[SIGNS[1]] > votes[SIGNS[2]] and max(words, key=words.get) in ('ad', 'lamp banner')


def drawn(photo, face, wide=900, room=2.2, height=700):
    """A pinhole view of a face from one photograph, with `room` times its span around it, and the same with its edge on."""
    p = corners(face)
    d = np.array(face['centre']) - photo.c
    far = np.linalg.norm(d)
    f = min(height / (room * max(face['size'][1], .6)), wide / (room * max(face['size'][0], .6))) * far
    v = world.View(photo.c, photo.R, math.atan2(d[0], -d[2]), math.asin(d[1] / far), wide, height, f)
    img = v.cut(photo.pixels)
    x, y, _ = v.project(p)
    return img, np.c_[x, y]


def look():
    """Refines every candidate, saves its two best views with and without the found edge, and asks the model."""
    photos = photos_held()
    held = json.loads((WORK / 'candidates.json').read_text())
    crops = WORK / 'crops'
    crops.mkdir(exist_ok=True)

    def one(c):
        mine = {i: Photo(i, {'centre': photos[i].c, 'R': photos[i].R}, photos[i].size) for i, _ in c['views']}
        near = sorted(mine.values(), key=lambda p: np.linalg.norm(p.c - c['face']['centre']) / max(.1, math.cos(math.radians(min(89, facing(p, c['face']))))))[:7]
        c['refined'] = False
        try:
            face, views, quads, how = refine(c['face'], near)
            shrunk = np.array(face['size']) / c['face']['size']
            if face['error_cm'] < max(10, c['face']['error_cm']) and (.6 < shrunk).all() and (shrunk < 1.6).all():
                c.update(face=face, views=[[p.id, q.tolist()] for p, q in zip(views, quads)], refined=how)
        except (ValueError, np.linalg.LinAlgError):
            pass
        c['best'] = [p.id for p in near]
        for n, p in enumerate(near[:2]):
            img, at = drawn(p, c['face'])
            cv2.imwrite(str(crops / f"{c['name']}-{n}.jpg"), img)
            cv2.polylines(img, [np.round(at * 16).astype(int)], True, (0, 0, 255), 2, cv2.LINE_AA, 4)
            cv2.imwrite(str(crops / f"{c['name']}-{n}-edge.jpg"), img)
        for p in mine.values():
            p._pixels = None
        return c

    with ThreadPoolExecutor(8) as pool:
        held = list(pool.map(one, held))
    (WORK / 'candidates.json').write_text(json.dumps(held, indent=1))
    print(f"{sum(bool(c['refined']) for c in held)} of {len(held)} found their edges again in the photographs")


def guess():
    """Zero-shot CLIP over the crops (openai/clip-vit-large-patch14, MIT). Needs torch and transformers."""
    import torch
    from PIL import Image
    from transformers import CLIPModel, CLIPProcessor
    torch.set_num_threads(8)
    name = 'openai/clip-vit-large-patch14'
    model, read = CLIPModel.from_pretrained(name).eval(), CLIPProcessor.from_pretrained(name)
    held = json.loads((WORK / 'candidates.json').read_text())
    words = list(WORDS)
    with torch.no_grad():
        text = read(text=['a photo of ' + w for w in words], return_tensors='pt', padding=True)
        text = torch.nn.functional.normalize(model.text_projection(model.text_model(**text).pooler_output), dim=-1)
        for c in held:
            crop = [Image.open(WORK / f"crops/{c['name']}-{n}.jpg") for n in (0, 1)]
            crop += [i.crop((i.width * .2, i.height * .2, i.width * .8, i.height * .8)) for i in crop]
            seen = model.visual_projection(model.vision_model(**read(images=crop, return_tensors='pt')).pooler_output)
            p = (model.logit_scale.exp() * torch.nn.functional.normalize(seen, dim=-1) @ text.T).softmax(-1).mean(0)
            c['guess'] = {}
            for w, v in zip(words, p.tolist()):
                c['guess'][WORDS[w]] = round(c['guess'].get(WORDS[w], 0) + v, 3)
    (WORK / 'candidates.json').write_text(json.dumps(held, indent=1))


# ---- the record ----

def support(face, mount):
    """What the survey shows behind and below a face. Returns the distance back to the wall, the posts, and how far
    the survey's own returns lie from the face. Any of them is None where the survey holds too little. For a free
    standing one the distance is how deep the whole frame is, its other face included. Seen from the air, a post
    under a catwalk is often missed: review.json may give posts marked in the photographs instead."""
    p, cls = world.lidar()
    p, cls = p[cls != 7], cls[cls != 7]
    right, up, out = axes(face)
    d = p - np.array(face['centre'])
    x, y, z = d @ right, d @ up, d @ out
    w, h = np.array(face['size']) / 2
    near = (abs(x) < w + 1.5) & (abs(y) < h + 1.) & (z > -3) & (z < .6)
    on = near & (abs(x) < w - .1) & (abs(y) < h - .1) & (abs(z) < .5)
    own = float(np.median(z[on])) if on.sum() >= 12 else None
    wall = None
    if mount == 'facade':
        ring = near & ~((abs(x) < w + .1) & (abs(y) < h + .1)) & (z < .15)
        if ring.sum() >= 12:
            count, at = np.histogram(z[ring], np.arange(-3, .25, .1))
            if count.max() >= 8:
                wall = float(-np.median(z[ring][abs(z[ring] - at[count.argmax()] - .05) < .15]))
    posts = []
    if mount in ('freestanding', 'roof'):
        body = (abs(x) < w - .2) & (abs(y) < h) & (z < .05) & (z > -3)
        count, at = np.histogram(z[body], np.arange(-3, .1, .25))
        if count.sum() > 60:
            wall = float(-at[np.flatnonzero(count > .25 * count.max())[0]])
        bottom = face['centre'][1] - h
        close = np.hypot(d[:, 0], d[:, 2]) < w + 4
        ground = np.median(p[close & (cls == 2), 1]) if (close & (cls == 2)).any() else None
        below = (abs(x) < w + .3) & (z > -2.5) & (z < .8) & (p[:, 1] < bottom - .2)
        if ground is not None:
            below &= p[:, 1] > ground + .4
            q, high = p[below], bottom - .2 - ground - .4
            cell = {}
            for a in q:
                cell.setdefault((round(a[0] / .4), round(a[2] / .4)), []).append(a)
            tall = {k: np.array(v) for k, v in cell.items() if len(set(np.floor(np.array(v)[:, 1] / .5))) > .5 * high / .5}
            while tall:
                group = [tall.popitem()]
                for g in group:
                    for k in [k for k in tall if max(abs(k[0] - g[0][0]), abs(k[1] - g[0][1])) <= 1]:
                        group.append((k, tall.pop(k)))
                a = np.vstack([v for _, v in group])
                posts.append([round(float(np.median(a[:, 0])), 2), round(float(ground), 2), round(float(bottom), 2), round(float(np.median(a[:, 2])), 2)])
    return wall, sorted(posts), own


def apart(found):
    """One entry a face. A detector that saw part of a face, or both of a pair as one, leaves others on top of it."""
    kept = []
    for p in sorted(found, key=lambda p: (-len(p['evidence']), p['error_cm'], _order(p))):
        right, up, out = axes(p['face'])
        for q in kept:
            d = np.subtract(q['face']['centre'], p['face']['centre'])
            wide, tall = np.maximum(p['face']['size'], q['face']['size']) / 2
            if axes(q['face'])[2] @ out > .8 and abs(d @ out) < .5 and abs(d @ right) < wide and abs(d @ up) < tall:
                break
        else:
            kept.append(p)
    return kept


def record():
    """Measures each candidate that review.json accepts and merges them into the area's list.

    review.json is what someone saw: {"c012": {"is": "ad", "kind": "poster", "mount": "facade", "light": "none"}, ...}
    "hold" gives the reason an advertisement whose drawn face was seen to be wrong stays out of the list."""
    photos, meta = photos_held(), world.images()
    held = {c['name']: c for c in json.loads((WORK / 'candidates.json').read_text())}
    found = []
    for name, seen in json.loads((WORK / 'review.json').read_text()).items():
        if seen['is'] != 'ad' or 'hold' in seen:
            continue
        face = held[name]['face']
        far = max(30, 4 * face['size'][0])
        views = [p for p in photos.values() if facing(p, face) < OBLIQUE and np.linalg.norm(p.c - np.array(face['centre'])) < far]
        if held[name]['seen_in'] < 12 and face['size'][0] < 4:       # a small one can be hidden: stay with what saw it
            views = [p for p in views if p.id in {i for i, _ in held[name]['views']} | set(held[name]['best'])]
        with ThreadPoolExecutor(8) as pool:
            list(pool.map(lambda p: p.pixels, views))
        try:
            every, kept, quads, how = refine(face, views)
            same = same_picture(every, kept)
            kept, quads = [v for v, ok in zip(kept, same) if ok], [v for v, ok in zip(quads, same) if ok]
            if len(kept) < 2:
                raise ValueError('its views do not show the same picture')
            some, corner = agreeing(every, kept, quads)
            got = solve_face(some, corner)
        except (ValueError, np.linalg.LinAlgError) as e:
            print(f'{name}: not recorded, {e}')
            continue
        finally:
            for p in views:
                p._pixels = None
        wall, posts, own = support(got, seen['mount'])
        unmeasured = [] if 'border' in seen else ['border']
        if 'deep' in seen or not wall or wall <= 0:
            wall = seen.get('deep')
            unmeasured += [] if wall else ['deep']
        posts = seen.get('posts', posts)
        if not posts and seen['mount'] in ('freestanding', 'roof'):
            unmeasured.append('posts')
        frame = {'border': seen.get('border', .05), 'deep': round(wall or .1, 2), 'posts': posts, **({'unmeasured': unmeasured} if unmeasured else {})}
        found.append({
            'kind': seen['kind'], 'mount': seen['mount'], 'host': seen.get('host'),
            'face': {'centre': [round(v, 3) for v in got['centre']], 'turn': round(got['turn'], 2) % 360, 'tilt': round(got['tilt'], 2), 'size': [round(v, 3) for v in got['size']]},
            'frame': frame, 'light': seen['light'], 'source': 'seen',
            'evidence': [{'image': p.id, 'taken': meta[p.id]['captured_at'], 'corners': np.round(q, 1).tolist()} for p, q in zip(some, corner)],
            'error_cm': round(got['error_cm'], 1)})
        shift = np.linalg.norm(np.subtract(every['centre'], got['centre'])) * 100
        print(f"{name}: {got['size'][0]:.2f} x {got['size'][1]:.2f} m, turn {got['turn']:.1f}, tilt {got['tilt']:.1f}, {len(some)} of {len(kept)} views agree, {got['spread']:.0f} degrees apart, "
              f"corners within {got['error_cm']:.1f} cm ({every['error_cm']:.0f} over all {len(kept)}, centre {shift:.1f} cm away), edges {how}, "
              f"survey {'sees no face' if own is None else f'{own * 100:+.0f} cm off the face'}, wall {'not measured' if not wall else f'{wall:.2f} m behind'}, {len(posts)} posts")
    found = apart(found)
    path = ROOT / 'placements.json'
    known = json.loads(path.read_text())['placements'] if path.exists() else []
    listed = match(found, known)
    path.write_text(json.dumps({'version': 1, 'placements': listed}, indent=1))
    print(f"{sum(p['state'] == 'standing' for p in listed)} standing, {sum(p['state'] == 'gone' for p in listed)} gone")


def crops(out):
    """Every candidate's crop, filed by what became of it, with index.json beside them, for someone else to judge."""
    import shutil
    from pathlib import Path
    out = Path(out).expanduser()
    seen = json.loads((WORK / 'review.json').read_text())
    listed = [p for p in json.loads((ROOT / 'placements.json').read_text())['placements'] if p['state'] == 'standing']
    index = []
    for c in json.loads((WORK / 'candidates.json').read_text()):
        r = seen.get(c['name'], {'is': 'not looked at'})
        near = [p['id'] for p in listed if r['is'] == 'ad' and _likeness(p, c)]
        became = 'recorded' if near else 'not-measured' if r['is'] == 'ad' else 'rejected'
        (out / became).mkdir(parents=True, exist_ok=True)
        name = f"{became}/{c['name']}-{r['is'].replace(' ', '-')}.jpg"
        shutil.copy(WORK / f"crops/{c['name']}-0-edge.jpg", out / name)
        index.append({'candidate': c['name'], 'became': became, 'is': r['is'], 'placement': near[0] if near else None, 'why': r.get('hold'),
                      'proposed': proposed(c) if 'guess' in c else None, 'crop': name, 'at': [round(v, 1) for v in c['face']['centre']], 'size': [round(v, 2) for v in c['face']['size']]})
    (out / 'index.json').write_text(json.dumps(index, indent=1))
    for k in ('recorded', 'not-measured', 'rejected'):
        print(k, sum(i['became'] == k for i in index))


def draw(out, *names):
    """Each recorded face over its evidence at the photograph's own scale: `ID-n.png` with the face drawn, `ID-n-plain.png` without."""
    from pathlib import Path
    out = Path(out).expanduser()
    out.mkdir(parents=True, exist_ok=True)
    photos = photos_held()
    for p in json.loads((ROOT / 'placements.json').read_text())['placements']:
        if p['state'] != 'standing' or names and p['id'] not in names:
            continue
        face = p['face']
        edge = corners(face)
        line = np.concatenate([edge[k] + np.linspace(0, 1, 60)[:, None] * (edge[(k + 1) % 4] - edge[k]) for k in range(4)])
        for n, e in enumerate(p['evidence']):
            photo = photos[e['image']]
            d = np.array(face['centre']) - photo.c
            far = np.linalg.norm(d)
            f = F * photo.size[1] / 7680
            span = np.array([1.35 * max(face['size'][0], 1) / far * f + 120, 1.8 * max(face['size'][1], 1) / far * f + 120])
            v = world.View(photo.c, photo.R, math.atan2(d[0], -d[2]), math.asin(d[1] / far), *(int(a) // 2 * 2 for a in span), f)
            img = v.cut(photo.pixels)
            big = cv2.resize(img, None, fx=2, fy=2, interpolation=cv2.INTER_CUBIC)
            cv2.imwrite(str(out / f"{p['id']}-{n}-plain.png"), big)
            x, y, _ = v.project(line)
            cv2.polylines(big, [np.round(np.c_[x, y] * 32).astype(int)], True, (0, 255, 255), 1, cv2.LINE_AA, 4)
            cv2.imwrite(str(out / f"{p['id']}-{n}.png"), big)
            photo._pixels = None


# ---- the whole city, as metadata ----

CITY = (-122.515, 37.708, -122.355, 37.812)
OVERPASS = 'https://overpass-api.de/api/interpreter'
MUNI = 'https://data.sf.gov/resource/i28k-bkz6.json?$select=stopid,latitude,longitude&$where=shelter=%271%27&$limit=5000'


def city(out):
    """Every sign-like feature Mapillary has placed in the city, OpenStreetMap's advertising and Muni's shelters.

    These are leads, not placements. Mapillary's points come from the published poses and are metres off."""
    import collections
    import urllib.parse
    import urllib.request
    import photos
    token = photos.TOKEN.read_text().strip()
    found, short = {}, []

    def ask(box, depth=0):
        w, s, e, n = box
        try:
            page = photos.ask('map_features', token, bbox=','.join(f'{v:.6f}' for v in box), limit=photos.LIMIT,
                              object_values=','.join(SIGNS[:3]), fields='id,object_value,geometry,first_seen_at,last_seen_at')['data']
        except RuntimeError:
            page = None
        if page is not None and len(page) < photos.LIMIT * .95:
            return page
        if depth == 4:
            short.append(box)
            return page or []
        x, y = (w + e) / 2, (s + n) / 2
        return [f for q in ((w, s, x, y), (x, s, e, y), (w, y, x, n), (x, y, e, n)) for f in ask(q, depth + 1)]

    w, s, e, n = CITY
    step = .005
    cells = [(w + i * step, s + j * step, w + (i + 1) * step, s + (j + 1) * step) for i in range(math.ceil((e - w) / step)) for j in range(math.ceil((n - s) / step))]
    with ThreadPoolExecutor(4) as pool:
        for page in pool.map(ask, cells):
            found.update({f['id']: f for f in page})
    leads = [{'source': 'mapillary', 'kind': f['object_value'], 'at': f['geometry']['coordinates'], 'last': f['last_seen_at'][:10]} for f in found.values()]
    query = f'[out:json][timeout:60];nwr["advertising"]({s},{w},{n},{e});out center tags;'
    ask_osm = urllib.request.Request(OVERPASS, urllib.parse.urlencode({'data': query}).encode(), {'User-Agent': 'python-client'})
    for f in json.loads(urllib.request.urlopen(ask_osm, timeout=90).read())['elements']:
        c = f.get('center', f)
        leads.append({'source': 'openstreetmap', 'kind': f['tags']['advertising'], 'at': [c['lon'], c['lat']], 'ref': f"{f['type']}/{f['id']}"})
    for f in json.loads(photos.get(MUNI)):
        leads.append({'source': 'muni', 'kind': 'shelter', 'at': [float(f['longitude']), float(f['latitude'])]})
    from pathlib import Path
    Path(out).expanduser().write_text(json.dumps(leads))
    for (source, kind), many in sorted(collections.Counter((f['source'], f['kind']) for f in leads).items()):
        recent = sum(f['source'] == source and f['kind'] == kind and f.get('last', '') >= '2022' for f in leads)
        print(f'{source:14} {kind:30} {many:6}' + (f', {recent} seen since 2022' if source == 'mapillary' else ''))
    if short:
        print(f'{len(short)} boxes did not answer in full, so these counts are low')


# ---- poses where there is no joint solve yet ----


def _features(photo):
    path = WORK / f'sift-{photo.id}.npz'
    if not path.exists():
        g = cv2.cvtColor(photo.pixels, cv2.COLOR_BGR2GRAY)
        h, w = g.shape
        top = round(h * .13)
        small = cv2.resize(g[top:round(h * .66)], None, fx=.85, fy=.85, interpolation=cv2.INTER_AREA)
        keys, desc = cv2.SIFT_create(nfeatures=18000, contrastThreshold=.012).detectAndCompute(small, None)
        uv = (np.float32([k.pt for k in keys]) + .5) / .85 - .5 + [0, top]
        np.savez(path, ray=photo.ray(uv) @ photo.R.T, desc=desc.astype(np.uint8))
        photo._pixels = None
    with np.load(path) as a:
        d = a['desc'].astype(np.float32)
        return a['ray'], np.sqrt(d / d.sum(1, keepdims=True))


def _triangulate(c, r, cam, point, ray, n):
    d = np.einsum('ni,nij->nj', ray, r[cam])
    m = np.eye(3) - d[:, :, None] * d[:, None, :]
    a, b = np.zeros((n, 3, 3)), np.zeros((n, 3))
    np.add.at(a, point, m)
    np.add.at(b, point, (m @ c[cam][:, :, None])[:, :, 0])
    return np.linalg.solve(a + 1e-9 * np.eye(3), b[:, :, None])[:, :, 0]


def _error(c, r, p, cam, point, ray):
    v = p[point] - c[cam]
    v /= np.linalg.norm(v, axis=1, keepdims=True)
    return F * np.linalg.norm(v - np.einsum('ni,nij->nj', ray, r[cam]), axis=1)


def _adjust(c, r, p, cam, point, ray, loose, ref, tie=None):
    """One Gauss-Newton step over every pose and point, with a Cauchy weight of `loose` pixels."""
    v = p[point] - c[cam]
    far = np.linalg.norm(v, axis=1)
    v /= far[:, None]
    d = np.einsum('ni,nij->nj', ray, r[cam])
    e = F * (v - d)
    w = 1 / (1 + (e ** 2).sum(1) / loose ** 2)
    jp = (np.eye(3) - v[:, :, None] * v[:, None, :]) * (F / far)[:, None, None]
    x, y, z = d.T
    o = np.zeros_like(x)
    jc = np.concatenate((-jp, F * np.stack((o, -z, y, z, o, -x, -y, x, o), 1).reshape(-1, 3, 3)), 2)
    n, m = len(c), len(p)
    hp, bp, hc, bc = np.zeros((m, 3, 3)), np.zeros((m, 3)), np.zeros((n, 6, 6)), np.zeros((n, 6))
    np.add.at(hp, point, np.einsum('nki,nkj,n->nij', jp, jp, w))
    np.add.at(bp, point, -np.einsum('nki,nk,n->ni', jp, e, w))
    np.add.at(hc, cam, np.einsum('nki,nkj,n->nij', jc, jc, w))
    np.add.at(bc, cam, -np.einsum('nki,nk,n->ni', jc, e, w))
    if tie is not None:
        ix, normal, off, strength = tie
        hp[ix] += strength[:, None, None] * normal[:, :, None] * normal[:, None, :]
        bp[ix] -= (strength * off)[:, None] * normal
    hc[:, range(3), range(3)] += 1 / .5 ** 2
    bc[:, :3] += (ref - c) / .5 ** 2
    inv = np.linalg.inv(hp + 1e-6 * np.eye(3))
    cross = np.einsum('nki,nkj,n->nij', jp, jc, w)          # one 3 x 6 block an observation
    from scipy import sparse
    e3, e6 = np.arange(3), np.arange(6)
    row = (3 * point[:, None, None] + e3[None, :, None]).repeat(6, 2).ravel()
    col = (6 * cam[:, None, None] + e6[None, None, :]).repeat(3, 1).ravel()
    big = sparse.csr_matrix((cross.ravel(), (row, col)), shape=(3 * m, 6 * n))
    inv = sparse.bsr_matrix((inv, np.arange(m), np.arange(m + 1))).tocsr()
    left = big.T @ inv
    full = sparse.block_diag([sparse.coo_array(b) for b in hc]).toarray() - (left @ big).toarray()
    dc = np.linalg.solve(full, bc.ravel() - left @ bp.ravel())
    p = p + (inv @ (bp.ravel() - big @ dc)).reshape(-1, 3)
    dc = dc.reshape(-1, 6)
    return c + dc[:, :3], np.array([a @ world.rotation(-q) for a, q in zip(r, dc[:, 3:])]), p


def _onto(a, b, slack, tries=3000):
    """The level turn and shift that puts points `a` on points `b`, whichever most agree on."""
    if len(a) < 2:
        return np.eye(3), np.zeros(3), 0
    rng = np.random.default_rng(1867)
    best = (0, None)
    for _ in range(tries):
        i, j = rng.choice(len(a), 2, replace=False)
        u, v = a[j] - a[i], b[j] - b[i]
        if np.hypot(u[0], u[2]) < 5 or abs(np.linalg.norm(u) - np.linalg.norm(v)) > 2 * slack:
            continue
        turn = world.rotation([0, math.atan2(v[0], v[2]) - math.atan2(u[0], u[2]), 0])
        shift = b[i] - turn @ a[i]
        good = np.linalg.norm(a @ turn.T + shift - b, axis=1) < slack
        if good.sum() > best[0]:
            best = (int(good.sum()), good)
    good = best[1]
    if good is None or best[0] < 2:
        return np.eye(3), np.zeros(3), 0
    u, v = a[good] - a[good].mean(0), b[good] - b[good].mean(0)
    s, _, t = np.linalg.svd(u.T @ v)
    turn = t.T @ np.diag([1, 1, np.linalg.det(t.T @ s.T)]) @ s.T
    return turn, b[good].mean(0) - turn @ a[good].mean(0), best[0]


def _merge_parts(c, r, part, cam, point, ray, count):
    """Bring every other reconstruction onto the largest, chaining through already-aligned ones."""
    parts, inv = np.unique(part, return_inverse=True)
    main = int(np.bincount(inv).argmax())
    aligned = {parts[main]}
    rest = [p for p in parts if p != parts[main]]
    while rest:
        B = np.isin(part[cam], list(aligned))
        b_counts = np.bincount(point[B], minlength=count) > 1
        pick = max(rest, key=lambda p: int(((np.bincount(point[part[cam] == p], minlength=count) > 1) & b_counts).sum()))
        rest.remove(pick)
        A = part[cam] == pick
        both = (np.bincount(point[A], minlength=count) > 1) & b_counts
        if both.sum() < 2:
            print(f'skipping pre-alignment of reconstruction {pick}: {int(both.sum())} shared points')
            continue
        pa = _triangulate(c, r, cam[A], point[A], ray[A], count)
        pb = _triangulate(c, r, cam[B], point[B], ray[B], count)
        ok = np.ones(count, bool)
        for P, M in ((pa, A), (pb, B)):
            worst = np.zeros(count)
            np.maximum.at(worst, point[M], _error(c, r, P, cam[M], point[M], ray[M]))
            ok &= worst < 6
        ok &= both & (np.linalg.norm(pa - c[part == pick].mean(0), axis=1) < 80)
        turn, shift, n = _onto(pa[ok], pb[ok], .4)
        if n < 3:
            print(f'skipping pre-alignment of reconstruction {pick}: {n} of {int(ok.sum())} shared points agreed')
            continue
        print(f'one reconstruction moved {np.linalg.norm(c[part == pick].mean(0) @ turn.T + shift - c[part == pick].mean(0)):.2f} m onto the other by {n} of {ok.sum()} shared points')
        c[part == pick] = c[part == pick] @ turn.T + shift
        r[part == pick] = r[part == pick] @ turn.T
        aligned.add(pick)


def _planes(tree, points, p):
    d, ix = tree.query(p, 12)
    near = points[ix]
    mid = near.mean(1)
    val, vec = np.linalg.eigh(np.einsum('nki,nkj->nij', near - mid[:, None], near - mid[:, None]) / 12)
    n = vec[:, :, 0]
    return d[:, 0], n, ((p - mid) * n).sum(1), np.sqrt(val[:, 0].clip(0)), np.sqrt(val[:, 1].clip(0))


def _supported(cam, point, n):
    """A pose needs three rays and a point needs two views, also after dropping unsupported poses."""
    keep = np.ones(len(cam), bool)
    while True:
        views = np.bincount(cam[keep], minlength=n) >= 3
        if not views.any():
            raise ValueError('not enough shared tracks for a camera solve')
        if views[cam[keep]].all():
            return keep, views
        keep &= views[cam]
        keep &= np.bincount(point[keep], minlength=point.max() + 1)[point] >= 2


def _survey_start(tree, high, about):
    """A common similarity transform for triangulated points and cameras.
    Matches alone leave their scale free. Even a few percent moves the ends of a block by metres."""
    from scipy.optimize import differential_evolution
    if len(high) < 3:
        raise ValueError('too few high points to align to the survey')
    sample = high[np.random.default_rng(1867).choice(len(high), min(len(high), 800), replace=False)] - about

    def cost(x):
        moved = sample @ world.rotation(x[3:6]).T * x[6] + about + x[:3]
        far = tree.query(moved, distance_upper_bound=1.2)[0]
        return np.minimum(far, 1.2).mean()

    bounds = [(-12, 12), (-2, 2), (-12, 12), (-.06, .06), (-.12, .12), (-.06, .06), (.8, 1.2)]
    x = differential_evolution(cost, bounds, seed=1867, x0=[0] * 6 + [1], popsize=8, maxiter=65, tol=.0001, polish=False).x
    return world.rotation(x[3:6]), x[:3], x[6]


def solve():
    """Poses for a small area: photographs against each other first, then all of them as one body onto the survey."""
    from scipy import sparse
    WORK.mkdir(exist_ok=True)
    meta = world.images()
    ids = sorted((f.stem for f in (ROOT / 'orig').glob('*.jpg')), key=lambda i: meta[i]['captured_at'])
    pose = [world.mapillary_camera(meta[i], meta[i]['computed_altitude']) for i in ids]
    c, r = np.array([a for a, _ in pose]), np.array([b for _, b in pose])
    part = np.array([meta[i]['merge_cc'] for i in ids])
    photos = [Photo(i, {'centre': a, 'R': b}, (meta[i]['height'], meta[i]['width'])) for i, a, b in zip(ids, c, r)]
    with ThreadPoolExecutor(8) as pool:
        held = list(pool.map(_features, photos))
    pairs = [(a, b) for a in range(len(ids)) for b in range(a + 1, len(ids)) if np.linalg.norm(c[a] - c[b]) < 22]

    def pair(ab):
        a, b = ab
        index = cv2.flann_Index(held[a][1], {'algorithm': 1, 'trees': 4})
        ix, d = index.knnSearch(held[b][1], 2, params={'checks': 64})
        k = np.flatnonzero(d[:, 0] < .76 ** 2 * d[:, 1])
        i = ix[k, 0]
        if part[a] == part[b]:      # their own poses agree well enough to test a match
            u, v = held[a][0][i] @ r[a], held[b][0][k] @ r[b]
            n = np.cross(u, c[b] - c[a])
            ok = abs((n * v).sum(1)) / np.linalg.norm(n, axis=1).clip(1e-9) < 8 / F
            i, k = i[ok], k[ok]
        return np.c_[np.full(len(k), a), i, np.full(len(k), b), k]

    with ThreadPoolExecutor(12) as pool:
        edges = np.vstack(list(pool.map(pair, pairs)))
    obs, inv = np.unique(edges.reshape(-1, 2) @ [40000, 1], return_inverse=True)
    a, b = inv.reshape(-1, 2).T
    _, label = sparse.csgraph.connected_components(sparse.coo_matrix((np.ones(len(a)), (a, b)), shape=(len(obs),) * 2), directed=False)
    cam, key = np.divmod(obs, 40000)
    order = np.lexsort((cam, label))
    twice = (np.diff(label[order]) == 0) & (np.diff(cam[order]) == 0)
    good = np.bincount(label) >= 3
    good[label[order[1:][twice]]] = False
    ix = order[good[label[order]]]
    _, point = np.unique(label[ix], return_inverse=True)
    cam = cam[ix]
    ray = np.array([held[q][0][k] for q, k in zip(cam, key[ix])])
    print(f'{len(ids)} photographs, {len(pairs)} pairs, {point.max() + 1} tracks')

    count = point.max() + 1
    _merge_parts(c, r, part, cam, point, ray, count)

    def cut(limit, p):
        nonlocal cam, point, ray, c, r, ids, ref
        e, far = _error(c, r, p, cam, point, ray), np.linalg.norm(p[point] - c[cam], axis=1)
        bad = np.zeros(len(p), bool)
        bad[point[(e > limit) | (far > 100) | (far < 2)]] = True
        keep = ~bad[point]
        cam, ray = cam[keep], ray[keep]
        point = point[keep]
        rows, views = _supported(cam, point, len(c))
        if not views.all():
            print(f'dropping {(~views).sum()} cameras without enough shared tracks')
            ids = [i for i, use in zip(ids, views) if use]
            c, r, ref = c[views], r[views], ref[views]
            cam, point, ray = (np.cumsum(views) - 1)[cam[rows]], point[rows], ray[rows]
        _, point = np.unique(point, return_inverse=True)
        return _triangulate(c, r, cam, point, ray, point.max() + 1)

    ref = c.copy()
    p = _triangulate(c, r, cam, point, ray, count)
    for loose, limit in ((20, 80), (12, 40), (6, 25), (4, 15), (3, 10), (2, 8), (2, 6), (1.5, 5), (1.5, 4), (1.5, 4), (1.5, 4)):
        p = cut(limit, p)
        c, r, p = _adjust(c, r, p, cam, point, ray, loose, ref)
    e = _error(c, r, p, cam, point, ray)
    print(f'{len(p)} tracks kept, error {np.median(e):.2f} px median, {np.percentile(e, 90):.2f} at 90%')

    survey, cls = world.lidar()
    survey = survey[cls != 7]
    tree, ground = cKDTree(survey), survey[cls[cls != 7] == 2]
    floor = cKDTree(ground[:, [0, 2]])
    c[:, 1:2] += 0
    drop = np.median(ground[floor.query(c[:, [0, 2]])[1], 1] + 2.1 - c[:, 1])
    c[:, 1] += drop
    p[:, 1] += drop
    wide = np.zeros(len(p))
    d = np.einsum('ni,nij->nj', ray, r[cam])
    first = np.unique(point, return_index=True)[1]
    np.maximum.at(wide, point, np.linalg.norm(d - d[first][point], axis=1))
    solid = p[(wide > .15) & (np.linalg.norm(p - c.mean(0), axis=1) < 70)]
    high = solid[solid[:, 1] > np.median(c[:, 1]) + .5]
    about = c.mean(0)
    R, t, scale = _survey_start(tree, high, about)
    print(f'survey start: scale {scale:.4f}, shift {t.round(2)} m')
    c, p, solid = [(a - about) @ R.T * scale + about + t for a in (c, p, solid)]
    r = r @ R.T
    for reach in [1.5, 1.2, 1, .8, .6] + [.4] * 6 + [.25] * 8 + [.15] * 10:
        far, n, off, rough, across = _planes(tree, survey, solid)
        ok = (far < reach + .4) & (abs(off) < reach) & (rough < .08) & (across > .05)
        about = solid.mean(0)
        J = np.c_[n, np.cross(solid - about, n), ((solid - about) * n).sum(1)][ok]
        w = 1 / (1 + (off[ok] / (reach / 2)) ** 2)
        x = -np.linalg.solve((J * w[:, None]).T @ J + 1e-6 * np.eye(7), J.T @ (w * off[ok]))
        R = world.rotation(x[3:6])
        c, p, solid = [(a - about) @ R.T * (1 + x[6]) + about + x[:3] for a in (c, p, solid)]
        r = r @ R.T
    print(f'on the survey: {ok.sum()} points, {100 * np.median(abs(off[ok])):.1f} cm median, {100 * np.percentile(abs(off[ok]), 90):.1f} at 90%')
    ref = c.copy()
    for reach in [.3] * 3 + [.15] * 5:
        far, n, off, rough, across = _planes(tree, survey, p)
        ok = np.flatnonzero((far < reach + .4) & (abs(off) < reach) & (rough < .08) & (across > .05))
        w = 8 / reach ** 2 / (1 + (off[ok] / (reach / 2)) ** 2) / 10
        c, r, p = _adjust(c, r, p, cam, point, ray, 1.5, ref, (ok, n[ok], off[ok], w))
    e = _error(c, r, p, cam, point, ray)
    print(f'together: {np.median(e):.2f} px median, {np.percentile(e, 90):.2f} at 90%, {len(ok)} points on the survey {100 * np.median(abs(off[ok])):.1f} cm median')
    (ROOT / 'cameras.json').write_text(json.dumps({i: {'centre': a.tolist(), 'R': b.tolist(), 'kind': 'pano'} for i, a, b in zip(ids, c, r)}))
    np.savez(WORK / 'solve.npz', ids=ids, c=c, r=r, p=p, cam=cam, point=point, ray=ray)


def tighten():
    """Solves the poses again with what is printed on each accepted face as extra matches.

    Only the inside of a face is used. Its edges stay out, so that edges found in each photograph alone can test it."""
    with np.load(WORK / 'solve.npz') as a:
        ids, c, r, p, cam, point, ray = (a[k] for k in ('ids', 'c', 'r', 'p', 'cam', 'point', 'ray'))
    photos, held = photos_held(), {x['name']: x for x in json.loads((WORK / 'candidates.json').read_text())}
    was, row = len(cam), {i: n for n, i in enumerate(ids)}
    old = np.ones(len(cam), bool)
    for name, seen in json.loads((WORK / 'review.json').read_text()).items():
        if seen['is'] != 'ad':
            continue
        face = held[name]['face']
        views = [q for q in photos.values() if facing(q, face) < OBLIQUE and np.linalg.norm(q.c - np.array(face['centre'])) < max(30, 4 * face['size'][0])]
        face, *_ = refine(face, views)
        both = together(face, views, .15)
        if not both:
            continue
        q = np.array([meet(np.array([v.c for v, _ in both[4]]), np.array([v.ray(uv[k]) for v, uv in both[4]])) for k in range(50)])
        for v, uv in both[4]:
            cam, point = np.r_[cam, np.full(50, row[v.id])], np.r_[point, len(p) + np.arange(50)]
            ray = np.vstack([ray, v.ray(uv) @ v.R.T])
        p = np.vstack([p, q])
        for v in views:
            v._pixels = None
    old = np.arange(len(cam)) < was
    survey, cls = world.lidar()
    survey = survey[cls != 7]
    tree, ref = cKDTree(survey), c.copy()

    def say(when):
        e = _error(c, r, p, cam, point, ray)
        print(f'{when}: street {np.median(e[old]):.2f} px median, {np.percentile(e[old], 90):.2f} at 90%. Faces {np.median(e[~old]):.2f}, {np.percentile(e[~old], 90):.2f}')

    say('before')
    for loose in (6, 4, 3, 2, 2, 2, 2, 2):
        far, n, off, rough, across = _planes(tree, survey, p)
        ok = np.flatnonzero((far < .6) & (abs(off) < .15) & (rough < .08) & (across > .05) & (np.arange(len(p)) < point[old].max() + 1))
        c, r, p = _adjust(c, r, p, cam, point, ray, loose, ref, (ok, n[ok], off[ok], 35 / (1 + (off[ok] / .08) ** 2)))
    say('after')
    print(f'survey {100 * np.median(abs(off[ok])):.1f} cm median over {len(ok)} points, cameras moved {100 * np.median(np.linalg.norm(c - ref, axis=1)):.1f} cm median')
    (ROOT / 'cameras.json').write_text(json.dumps({i: {'centre': a.tolist(), 'R': b.tolist(), 'kind': 'pano'} for i, a, b in zip(ids, c, r)}))


if __name__ == '__main__':
    if len(sys.argv) < 2 or sys.argv[1] not in ('find', 'look', 'guess', 'record', 'draw', 'solve', 'tighten', 'city', 'crops'):
        sys.exit(__doc__)
    globals()[sys.argv[1]](*sys.argv[2:])
