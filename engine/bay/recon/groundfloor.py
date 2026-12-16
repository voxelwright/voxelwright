"""Reads the ground floor of one building front: its doors, display windows, sill walls, recesses, signs and awnings.

    groundfloor.py look ID [FRONTAGE.json]    # ROOT/ground/ID/: the front as many photographs agree on it, at each of DEPTHS
    groundfloor.py find FOLDER...             # on a GPU: boxes what each picture shows. Needs detect.py, unroll.py and world.py beside it
    groundfloor.py read ID [FRONTAGE.json]    # ROOT/ground/ID.json: marks for build.py, what is fixed to the front, what stands before it
    groundfloor.py onto PARSED.json GROUND.json OUT.json    # a parsed front with its ground floor replaced

A shopfront is not flat. A door stands back from the glass, a sign hangs out over it, and a tree stands in the street. Laid
flat on the wall's plane such a thing moves from view to view. So the photographs are laid on planes at many depths, and the
middle value of the views is kept at each: a thing is sharp on its own plane, smeared on the others, and what hides it in a
few views is gone. A thing is measured on the plane where it is sharp. Pavement heights come from the survey, door by door."""
import json
import sys
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import cv2
import numpy as np

import check_parsed
import world

SCALE = 80          # pixels a metre
BACK = [round(.15 * k, 2) for k in range(18)]       # planes behind the wall, metres: a shop's entry is seldom deeper
FORE = [-.6, -1.2, -2., -3., -4., -5.]              # planes before it: signs and awnings, then the street's own things
VIEWS = 7           # the most views one column is taken from, the squarest first
LEAN = 1.           # how far along the wall a line of sight may run for each metre it goes in
BELOW, HIGH = .5, 5.        # metres under the pavement, and over it, that the pictures cover
PROMPTS = {'door': 'a photo of a door', 'double door': 'a photo of a double door', 'shop door': 'a photo of a glass shop door', 'gate': 'a photo of a metal security gate', 'garage': 'a photo of a garage door',
           'shutter': 'a photo of a roll-up shutter', 'shopfront': 'a photo of a storefront window', 'window': 'a photo of a window', 'transom': 'a photo of a transom window',
           'sign': 'a photo of a shop sign', 'blade': 'a photo of a hanging sign', 'awning': 'a photo of an awning', 'lamp': 'a photo of a wall lamp', 'steps': 'a photo of steps',
           'shelter': 'a photo of an outdoor dining shelter', 'tree': 'a photo of a tree trunk', 'pole': 'a photo of a street pole', 'car': 'a photo of a car', 'person': 'a photo of a person', 'bin': 'a photo of a trash can', 'mailbox': 'a photo of a mailbox'}


class Wall:
    """The ground floor's wall line: for every column of pixels a place, the way out to the street, the face it is on and the pavement."""

    def __init__(self, spec, mass=0):
        m = spec['masses'][mass]
        along = np.asarray(spec['along'], float) / np.linalg.norm(spec['along'])
        out = np.array([-along[1], along[0]])
        f = np.asarray(m['front'], float)
        self.p = np.asarray(spec['origin'], float) + np.outer(f[:, 0], along) + np.outer(f[:, 1], out)
        self.length = np.linalg.norm(np.diff(self.p, axis=0), axis=1)
        self.start = np.r_[0, np.cumsum(self.length)]
        t = np.diff(self.p, axis=0) / self.length[:, None]
        n = np.stack([-t[:, 1], t[:, 0]], 1)
        street = (n @ out) > .5                 # the faces that look at the street, not the ends and returns
        first, last = np.flatnonzero(street)[[0, -1]]
        self.s0, self.s1 = self.start[first], self.start[last + 1]
        self.w = int((self.s1 - self.s0) * SCALE)
        self.s = self.s0 + (np.arange(self.w) + .5) / SCALE
        self.face = np.clip(np.searchsorted(self.start, self.s, side='right') - 1, first, last)
        for k in np.flatnonzero(~street):       # a return a few centimetres long belongs to its neighbour
            self.face[self.face == k] = min(k + 1, last)
        self.xz = self.p[self.face] + (self.s - self.start[self.face])[:, None] * t[self.face]
        self.n = n[self.face]
        self.t = t[self.face]
        self.top = m['y'][1]

    def pave(self, points, cls):
        """Height of the pavement along the wall from survey returns on the ground just outside it: a straight line, as streets are, kept where returns are missing."""
        c = self.xz.mean(0)
        g = points[(cls == 2) & (np.hypot(points[:, 0] - c[0], points[:, 2] - c[1]) < (self.s1 - self.s0) / 2 + 4)]
        d, at = (g[:, 0, None] - self.xz[None, ::8, 0]), (g[:, 2, None] - self.xz[None, ::8, 1])
        k = np.argmin(np.hypot(d, at), 1)
        off = d[np.arange(len(g)), k] * self.n[::8][k, 0] + at[np.arange(len(g)), k] * self.n[::8][k, 1]
        q = (off > .2) & (off < 1.6)
        s, y = self.s[::8][k][q], g[q, 1]
        # pavement falls to the kerb at about 2 in 100; the wall's foot is that much higher than the returns' middle
        line = np.polyfit(s, y, 1)
        for _ in range(3):
            r = y - np.polyval(line, s)
            line = np.polyfit(s[abs(r) < .06], y[abs(r) < .06], 1)
        self.ground = np.polyval(line, self.s)
        self.ground_error = float(np.median(abs(y - np.polyval(line, s))))
        self.y0, self.y1 = float(self.ground.min()) - BELOW, float(min(self.ground.max() + HIGH, max(self.top, self.ground.max() + 3.2)))
        self.h = int(round((self.y1 - self.y0) * SCALE))
        self.y = self.y1 - (np.arange(self.h) + .5) / SCALE
        return self

    def at(self, s):
        return int(np.clip((s - self.s0) * SCALE, 0, self.w - 1))

    def plane(self, back):
        p = np.empty((self.h, self.w, 3))
        q = self.xz - back * self.n
        p[..., 0], p[..., 1], p[..., 2] = q[:, 0], self.y[:, None], q[:, 1]
        return p


class Views:
    """The photographs that see a wall, balanced in brightness, with the columns each is used for."""

    def __init__(self, wall):
        self.wall = wall
        cams = json.loads((world.ROOT / 'cameras.json').read_text())
        rows = []
        for i, c in cams.items():
            v = np.array(c['centre'])[[0, 2]] - wall.xz
            out, lean = (v * wall.n).sum(1), (v * wall.t).sum(1)
            ok = (out > 4) & (out < 24) & (abs(lean) < LEAN * out)
            if ok.any() and (world.ROOT / f'orig/{i}.jpg').exists():
                rows.append((i, np.array(c['centre']), np.array(c['R']), ok, lean / np.maximum(out, .1), out))
        near = np.stack([np.where(r[3], abs(r[4]), 9) for r in rows])
        rank = np.argsort(np.argsort(near, 0), 0)
        self.rows = [(i, c, R, ok & (rank[k] < VIEWS), lean, out) for k, (i, c, R, ok, lean, out) in enumerate(rows)]
        self.rows = [r for r in self.rows if r[3].any()]
        self.use = np.stack([r[3] for r in self.rows])
        self.lean = np.stack([r[4] for r in self.rows])
        self.out = np.stack([r[5] for r in self.rows])
        self.height = np.array([r[1][1] for r in self.rows])
        with ThreadPoolExecutor(8) as pool:
            self.panos = list(pool.map(lambda r: cv2.imread(str(world.ROOT / f'orig/{r[0]}.jpg')), self.rows))
        flat = self.raw(0)
        level = np.array([np.percentile(f[:, u], 70) if u.sum() > 20 else np.nan for f, u in zip(flat, self.use)])
        self.gain = np.where(np.isnan(level), 1, np.nanmedian(level) / level).astype(np.float32)

    def raw(self, back):
        p = self.wall.plane(back)

        def one(a):
            (i, c, R, *_), pano = a
            u, v = world.pano_pixel((p - c) @ R.T, *pano.shape[:2])
            return cv2.remap(pano, u.astype(np.float32), v.astype(np.float32), cv2.INTER_LINEAR, borderMode=cv2.BORDER_WRAP)
        with ThreadPoolExecutor(8) as pool:
            return np.stack(list(pool.map(one, zip(self.rows, self.panos))))

    def lay(self, back):
        """Every view on one plane as floats, not a number where it is not used."""
        f = self.raw(back).astype(np.float32) * self.gain[:, None, None, None]
        f[np.broadcast_to(~self.use[:, None, :, None], f.shape)] = np.nan
        return f


def lift(img):
    """A dark picture made readable: shops are black in a street photograph exposed for the sky."""
    t = np.nan_to_num(img).astype(np.float32)
    t = (255 * np.clip(t / max(np.percentile(t, 98), 1), 0, 1) ** .5).astype(np.uint8)
    g = cv2.cvtColor(t, cv2.COLOR_BGR2LAB)
    g[..., 0] = cv2.createCLAHE(2., (4, 12)).apply(g[..., 0])
    return cv2.cvtColor(g, cv2.COLOR_LAB2BGR)


def middle(stack):
    with np.errstate(all='ignore'):
        return np.nanmedian(stack, 0)


def agree(stack):
    """How well the views tell one story at each pixel, -1 to 1, at a quarter of the picture's size: their fine detail, each made equally strong, compared pair by pair."""
    total = square = count = None
    for f in stack:
        g = cv2.resize(f.mean(-1), None, fx=.5, fy=.5, interpolation=cv2.INTER_AREA)
        seen = ~np.isnan(g)
        g = np.where(seen, g, 0)
        g = g - cv2.GaussianBlur(g, (0, 0), 5)
        g = np.where(seen, g / np.sqrt(cv2.GaussianBlur(g * g, (0, 0), 5) + 2), 0).astype(np.float32)
        total, square, count = (g, g * g, seen.astype(np.float32)) if total is None else (total + g, square + g * g, count + seen)
    pairs = np.maximum(count * (count - 1), 1)
    a = cv2.GaussianBlur(total * total - square, (0, 0), 5) / cv2.GaussianBlur(pairs, (0, 0), 5)
    return cv2.resize(a, None, fx=.5, fy=.5, interpolation=cv2.INTER_AREA).astype(np.float32)


def look(name, path):
    wall = Wall(json.loads(Path(path).read_text())).pave(*world.lidar())
    views, out = Views(wall), world.ROOT / 'ground' / name
    out.mkdir(parents=True, exist_ok=True)
    story = []
    for b in FORE + BACK:
        stack = views.lay(b)
        flat = middle(stack)
        cv2.imwrite(str(out / f'{b:+.2f}.jpg'), lift(flat))
        cv2.imwrite(str(out / f'as{b:+.2f}.jpg'), np.clip(np.nan_to_num(flat), 0, 255))      # as photographed, for colours
        story.append(agree(stack))
    np.save(out / 'agree.npy', np.array(story, np.float16))
    (out / 'look.json').write_text(json.dumps({'id': name, 'frontage': str(path), 'scale': SCALE, 'views': [r[0] for r in views.rows], 'planes': FORE + BACK}))
    print(f'{name}: {len(views.rows)} views, {wall.w} x {wall.h}, pavement {wall.ground[0]:.2f} to {wall.ground[-1]:.2f} within {wall.ground_error:.3f} m')


STRICT = {'door': 1., 'double door': 1., 'gate': 1., 'garage': .6, 'shutter': .6, 'shop door': .6}    # what a name is worth as a door
PANES = ('window', 'shopfront', 'transom')
WIDE, TALL = (.6, 2.5), (1.6, 3.2)      # a leaf or a pair with its frame
REACHES = (-.5, .2)     # how far a door's lowest edge may lie from the pavement on its own plane
SURE, SURE_NAME = .15, .2       # the least score of a door seen by its shape, and by name
FIXED, LOOSE = ('sign', 'blade', 'awning', 'lamp'), ('shelter', 'tree', 'pole', 'car', 'person', 'bin', 'mailbox')


DEEP = 1.5          # behind this, shape alone is the inside of a shop seen through its glass


def over(a, b):
    """Shared length of two spans as a share of the shorter."""
    return max(min(a[1], b[1]) - max(a[0], b[0]), 0) / max(min(a[1] - a[0], b[1] - b[0]), 1e-6)


def weighted(v, w):
    """Weighted median."""
    v, w = np.asarray(v, float), np.asarray(w, float)
    o = np.argsort(v)
    c = np.cumsum(w[o])
    return float(v[o][np.searchsorted(c, c[-1] / 2)])


def alike(a, b):
    w, h = min(a[2], b[2]) - max(a[0], b[0]), min(a[3], b[3]) - max(a[1], b[1])
    both = max(w, 0) * max(h, 0)
    return both / ((a[2] - a[0]) * (a[3] - a[1]) + (b[2] - b[0]) * (b[3] - b[1]) - both)


class Reading:
    """The pictures of one front with the boxes found on them. A span is metres along the strip; heights are metres over the pavement there."""

    def __init__(self, name, path):
        self.folder = world.ROOT / 'ground' / name
        self.spec = json.loads(Path(path).read_text())
        self.wall = w = Wall(self.spec).pave(*world.lidar())
        self.agree = np.load(self.folder / 'agree.npy').astype(np.float32)
        self.planes = FORE + BACK
        found = json.loads((self.folder / 'detections.json').read_text())['found']
        self.boxes = []
        for b in self.planes:
            for x0, y0, x1, y1, score, what in found[f'{b:+.2f}']:
                s0, s1 = w.s0 + x0 / SCALE, w.s0 + x1 / SCALE
                g = w.ground[w.at((s0 + s1) / 2)]
                self.boxes.append({'box': (s0, w.y1 - y1 / SCALE - g, s1, w.y1 - y0 / SCALE - g), 'plane': b, 'score': score, 'what': what})
        self.cache = {}

    def level(self, plane, kind=''):
        """One picture with the pavement made level: rows are LOW to HIGH metres over it, bottom first."""
        if (plane, kind) not in self.cache:
            w = self.wall
            img = cv2.cvtColor(cv2.imread(str(self.folder / f'{kind}{plane:+.2f}.jpg')), cv2.COLOR_BGR2LAB) if not kind else cv2.imread(str(self.folder / f'{kind}{plane:+.2f}.jpg'))
            self.up = np.arange(-.45, HIGH - .02, 1 / SCALE)
            x, y = np.meshgrid(np.arange(w.w), self.up)
            self.cache[plane, kind] = cv2.remap(img.astype(np.float32), x.astype(np.float32), ((w.y1 - (w.ground[None] + y)) * SCALE - .5).astype(np.float32), cv2.INTER_LINEAR)
        return self.cache[plane, kind]

    def told(self, span, low, high):
        """How well the views agree on this part of the front, plane by plane."""
        w, (n, h, wide) = self.wall, self.agree.shape
        a, b = int((span[0] - w.s0) * SCALE / 4 + .5), int((span[1] - w.s0) * SCALE / 4 + .5)
        g = w.ground[w.at(sum(span) / 2)]
        r0, r1 = int((w.y1 - g - high) * SCALE / 4), int((w.y1 - g - low) * SCALE / 4)
        return np.clip(self.agree[:, max(r0, 0):max(r1, 1), max(a, 0):max(b, a + 1)], -.05, .5).mean((1, 2))

    def upright(self, plane, at, low, high, reach=.15):
        """The strongest upright edge near `at`: its place and how steadily it runs from `low` to `high`."""
        img, w = self.level(plane), self.wall
        rows = (self.up >= low) & (self.up < high)
        x0, x1 = w.at(at - reach), w.at(at + reach) + 1
        band = cv2.GaussianBlur(img[rows][:, max(x0 - 6, 0):x1 + 6], (0, 0), 1.2)
        g = cv2.Sobel(band, cv2.CV_32F, 1, 0) / 8
        step = max(int(.15 * SCALE), 1)
        bins = np.stack([abs(g[k:k + step].mean(0)).sum(-1) for k in range(0, len(g) - step // 2, step)])
        line = np.minimum(bins, 12).mean(0)
        s = w.s0 + (np.arange(len(line)) + max(x0 - 6, 0) + .5) / SCALE
        k = int(np.argmax(line * np.exp(-.5 * ((s - at) / (.5 * reach)) ** 2)))
        return float(s[k]), float(line[k])

    def lying(self, plane, span, at, reach=.15):
        """The strongest level edge near height `at` across a span."""
        img, w = self.level(plane), self.wall
        inset = .12 * (span[1] - span[0])
        band = cv2.GaussianBlur(img[:, w.at(span[0] + inset):w.at(span[1] - inset) + 1], (0, 0), 1.2)
        line = abs((cv2.Sobel(band, cv2.CV_32F, 0, 1) / 8)).sum(-1)
        line = np.minimum(line, 25).mean(1) * np.exp(-.5 * ((self.up - at) / (.5 * reach)) ** 2) * (abs(self.up - at) <= reach)
        k = int(np.argmax(line))
        return float(self.up[k]), float(line[k])

    def foot(self, plane, span):
        """Where what stands on this plane meets the pavement: the strongest change of tone from 8 cm below to 8 cm above, column by column."""
        img, w = self.level(plane), self.wall
        c = np.cumsum(np.pad(cv2.blur(img, (13, 1)), ((1, 0), (0, 0), (0, 0))), 0)
        h, up = int(.08 * SCALE), self.up
        d = np.zeros(img.shape[:2])
        k = np.arange(h, len(up) - h)
        d[k] = abs(c[k + h] - 2 * c[k] + c[k - h]).sum(-1) / h
        d *= ((up > -.12) & (up < .75))[:, None] * np.exp(-np.clip(up, 0, 1) / 1.2)[:, None]
        return up[np.argmax(d, 0)][w.at(span[0]):w.at(span[1]) + 1]

    def named(self):
        """Doors by name: a box the size of a door that reaches the pavement, worth more the better the views agree on its plane."""
        out = []
        for q in self.boxes:
            s0, low, s1, high = q['box']
            if q['plane'] < 0 or q['what'] not in STRICT or not (WIDE[0] < s1 - s0 < WIDE[1] and TALL[0] < high - low < TALL[1] and REACHES[0] < low < REACHES[1]) or high - low < .85 * (s1 - s0):
                continue
            told = self.told((s0, s1), .2, 2.)[len(FORE):]
            k = BACK.index(q['plane'])
            worth = max(told[k], 0) / max(told.max(), .04)
            score = q['score'] * STRICT[q['what']] * (1 if q['what'] == 'gate' and q['plane'] < .3 else worth)
            # two leaves that are boxed one by one and together are one door
            half = [max((o['score'] for o in self.boxes if abs(o['plane'] - q['plane']) < .16 and o['what'] in STRICT and alike((*side, 1), (o['box'][0], 0, o['box'][2], 1)) > .75), default=0) for side in ((s0, 0, (s0 + s1) / 2), ((s0 + s1) / 2, 0, s1))] if 1.1 < s1 - s0 < 2.2 else [0]
            pair = min(half) >= .25
            out.append({'span': (s0, s1), 'plane': q['plane'], 'top': high, 'what': q['what'], 'score': score + pair * min(half) * worth, 'by': 'name', 'pair': pair})
        return out

    def stepped_back(self):
        """Doors by shape: a part of the front as wide as a door where the views agree on a plane behind the wall and not on the wall."""
        out, w = [], self.wall
        a = np.clip(self.agree[len(FORE):], -.05, .5)
        n, h, wide = a.shape
        up = (w.y1 - (np.arange(h) + .5) * 4 / SCALE)[:, None] - w.ground[(np.arange(wide) * 4 + 2).clip(0, w.w - 1)]
        bands = []
        for lo, hi in ((.12, .6), (.6, 1.2), (1.2, 2.)):
            m = (up > lo) & (up < hi)
            bands.append((a * m).sum(1) / np.maximum(m.sum(0), 1))
        c = np.cumsum(np.pad(np.array(bands), ((0, 0), (0, 0), (1, 0))), -1)
        for cells in (16, 18, 20, 23, 26, 32):
            q = (c[..., cells:] - c[..., :-cells]) / cells
            wall = np.maximum(q[:, :2].max(1).mean(0), 0)
            for b in range(2, n):
                far = [k for k in range(n) if abs(k - b) > 1]
                score = np.minimum(q[:, b], .3).mean(0) - .7 * wall - .3 * q[:, far].max(1).mean(0)
                for s in np.flatnonzero(score > .03):
                    span = (w.s0 + s * 4 / SCALE, w.s0 + (s + cells) * 4 / SCALE)
                    out.append({'span': span, 'plane': BACK[b], 'top': None, 'what': 'door', 'score': 3 * float(score[s]), 'by': 'shape'})
        return out

    def doors(self):
        """One door a place. Both kinds of evidence add up where they agree; an opening round a deeper door is its entry, not a second door."""
        every, kept = self.named() + self.stepped_back(), []
        gates = [d for d in every if d['what'] == 'gate' and d['plane'] < .3 and d['score'] >= .35]      # bars repeat, so they agree on false planes too
        every = [d for d in every if d['what'] == 'gate' and d['plane'] < .3 or not any(over(d['span'], g['span']) > .4 for g in gates)]
        for d in every:
            near = [o['score'] for o in every if o['by'] != d['by'] and over(d['span'], o['span']) > .7 and abs(o['plane'] - d['plane']) <= .31]
            d['total'] = d['score'] + max(near, default=0)
            d['ok'] = d['total'] >= (SURE if d['by'] == 'shape' else SURE_NAME) and (d['by'] == 'name' or d['plane'] <= DEEP)
        back, windows = [d for d in every if d['ok'] and d['plane'] >= .3 and self.peak(d)], []
        for d in sorted((d for d in every if d['ok']), key=lambda d: -d['total']):
            if d['plane'] < .3 and d['what'] != 'gate':
                # the mouth of an entry, or the glass beside one: a shop has its door in the entry
                if any(over(d['span'], o['span']) > .8 and o['total'] >= .4 * d['total'] for o in back) or any(self.beside(d, o) for o in back):
                    continue
            if d['plane'] >= .3 and not any(d is o for o in back):
                continue
            if d['total'] < .5 and (self.glazed(d['span']) or self.walled(d['span'])):
                windows.append(d['span'])       # a window with its wall under it
            if d['total'] < .5 and any(over(d['span'], o) > .5 for o in windows) or d['by'] == 'shape' and any(d['span'][0] < o['span'][1] + .15 and d['span'][1] > o['span'][0] - .15 for o in kept):
                continue        # or the side of an entry whose door is known
            if all(min(d['span'][1], o['span'][1]) - max(d['span'][0], o['span'][0]) < .1 for o in kept):
                kept.append(d)
        for d in kept:
            same = [o for o in every if over(d['span'], o['span']) > .7 and abs(o['plane'] - d['plane']) <= .31 and .55 < (o['span'][1] - o['span'][0]) / (d['span'][1] - d['span'][0]) < 1.6]
            w = np.array([o['score'] ** 2 for o in same])
            d['span'] = tuple(weighted([o['span'][k] for o in same], w) for k in (0, 1))
            tops = [(o['top'], o['score']) for o in same if o['top']]
            d['top'] = weighted(*zip(*tops)) if tops else None
        return sorted(kept, key=lambda d: d['span'])

    def glazed(self, span):
        """Whether a display window on the wall's own plane fills this span and ends well over the pavement."""
        return any(q['what'] in PANES and 0 <= q['plane'] <= .15 and q['score'] >= .25 and .4 < q['box'][1] < 1.2 and q['box'][3] > 1.6 and over(q['box'][::2], span) > .9 and min(q['box'][2], span[1]) - max(q['box'][0], span[0]) > .75 * (span[1] - span[0]) for q in self.boxes)

    def walled(self, span):
        """Whether the wall beside a span runs on under it, the same colour, at shin height: then this is a window."""
        img, w, q = self.level(0.), self.wall, (span[1] - span[0]) / 4
        img = img[(self.up > .12) & (self.up < .42)]
        tone = lambda a, b: np.median(img[:, w.at(a):w.at(b) + 1].reshape(-1, 3), 0)
        parts = [tone(span[0] + k * q, span[0] + (k + 1) * q) for k in range(4)]
        return any(sum(np.linalg.norm(p - side) < 6 for p in parts) >= 2 for side in (tone(span[0] - .8, span[0] - .3), tone(span[1] + .3, span[1] + .8)))

    def mouth(self, d):
        """The opening in the wall's plane that a set-back door is seen through, if one was boxed there."""
        wide = [o for o in self.boxes if 0 <= o['plane'] <= .15 and o['what'] in STRICT and o['box'][1] < REACHES[1] and o['box'][3] > 1.6 and o['box'][0] < d['span'][0] + .15 and o['box'][2] > d['span'][1] - .15
                and o['box'][2] - o['box'][0] < d['span'][1] - d['span'][0] + 2 * d['plane'] + .4]
        return max(wide, key=lambda o: o['score'])['box'][::2] if wide else d['span']

    def beside(self, d, deep):
        m = self.mouth(deep)
        return d['span'][1] - .25 < m[0] < d['span'][1] + .3 or d['span'][0] - .3 < m[1] < d['span'][0] + .25

    def peak(self, d):
        told = self.told(d['span'], .2, 2.)[len(FORE):]
        k = BACK.index(d['plane'])
        return told[k] >= .75 * told[2:].max() and (told[k] > 1.2 * max(told[:2].max(), 0) or d['by'] == 'name' and d['score'] >= .3)


    def measure(self, d):
        """A door's own plane, its four sides on that plane, what is over it, and the entry that leads to it."""
        told = self.told(d['span'], .2, 2.)[len(FORE):]
        k = BACK.index(d['plane'])
        near = [j for j in range(max(k - 2, 0), min(k + 3, len(BACK))) if (BACK[j] >= .3) == (d['plane'] >= .3)]
        k = max(near, key=lambda j: told[j]) if d['plane'] >= .3 else 0
        back = BACK[k]
        if 0 < k < len(BACK) - 1:
            l, m, r = told[k - 1:k + 2]
            back += .15 * float(np.clip(.5 * (l - r) / min(l - 2 * m + r, -1e-6), -.5, .5))
        plane = BACK[k]
        # a box on the door's own plane has its sides in place; on another plane they are off to one side
        own = [q for q in self.boxes if abs(q['plane'] - plane) < .01 and q['what'] in STRICT and REACHES[0] < q['box'][1] < REACHES[1] and q['box'][3] > TALL[0] and q['score'] >= .1 and over(q['box'][::2], d['span']) > .75 and .7 < (q['box'][2] - q['box'][0]) / (d['span'][1] - d['span'][0]) < 1.4]
        if own:
            d = {**d, 'span': tuple(weighted([q['box'][j] for q in own], [q['score'] ** 2 for q in own]) for j in (0, 2))}
        sides = [self.upright(plane, v, .15, 1.9, .08 if own else .15) for v in d['span']]
        span = (sides[0][0], sides[1][0]) if sides[1][0] - sides[0][0] > .6 else d['span']
        inner = (span[0] + .15 * (span[1] - span[0]), span[1] - .15 * (span[1] - span[0]))
        low = float(np.median(self.foot(plane, inner)))
        low = low if -.15 <= low <= .3 else 0.          # a thing before the door hides its foot: the pavement is where it stands
        top, crisp = self.lying(plane, span, d['top'] or 2.1, .2)
        over_it = [q for q in self.boxes if q['what'] in PANES and abs(q['plane'] - plane) <= .16 and over(q['box'][::2], span) > .8 and q['box'][2] - q['box'][0] < 1.4 * (span[1] - span[0])
                   and top - .15 <= q['box'][1] < top + .5 and q['box'][3] - q['box'][1] > .2]
        light = max(over_it, key=lambda q: q['score'])['box'][1::2] if over_it else None
        entry = None
        if back >= .3:
            m = self.mouth(d)
            if m is d['span']:
                m = (span[0] - .12, span[1] + .12)
            entry = [self.upright(0., v, .1, 1.9, .2)[0] for v in m]
            entry = [min(entry[0], span[0]), max(entry[1], span[1])]
        return {**d, 'span': span, 'plane': plane, 'deep': back if back >= .2 else .1, 'low': low, 'high': top, 'light': light, 'entry': entry, 'edge': [round(q[1], 1) for q in sides]}

    def panes(self, doors):
        """Display windows and the lights over them: boxes on the wall's own plane, side by side, each with the wall under it."""
        rows = [q for q in self.boxes if q['what'] in PANES and 0 <= q['plane'] <= .3 and .35 < q['box'][2] - q['box'][0] < 6.5 and .3 < q['box'][3] - q['box'][1] < 3.6]
        rows += [{**q, 'score': .5 * q['score']} for q in self.boxes if q['what'] == 'shop door' and q['plane'] <= .15 and 0 <= q['plane'] and .6 < q['box'][2] - q['box'][0] < 3 and q['score'] > .25]
        groups = []
        for q in sorted(rows, key=lambda q: -q['score']):
            for g in groups:
                if alike(q['box'], g[0]['box']) > .6:
                    g.append(q)
                    break
            else:
                groups.append([q])
        out, worth = [], lambda g: sum(q['score'] for q in g) / 3
        inside = lambda a, b: max(min(a[2], b[2]) - max(a[0], b[0]), 0) * max(min(a[3], b[3]) - max(a[1], b[1]), 0) / ((a[2] - a[0]) * (a[3] - a[1]))
        size = lambda b: (b[2] - b[0]) * (b[3] - b[1])
        groups = [g for g in groups if not any(worth(o) >= .12 and size(g[0]['box']) < size(o[0]['box']) / 4 and inside(g[0]['box'], o[0]['box']) > .85 and g[0]['box'][1] > o[0]['box'][1] + .3 and g[0]['box'][3] < o[0]['box'][3] - .3 for o in groups)]      # a poster on the glass
        for g in sorted(groups, key=lambda g: -worth(g)):
            votes = worth(g)
            if votes < (.12 if size(g[0]['box']) < 2 else .07):
                break
            box = [weighted([q['box'][k] for q in g], [q['score'] for q in g]) for k in range(4)]
            plane = 0.
            foot, head = max(box[1], .5), min(box[3], 4.)
            if head - foot < .3:
                continue
            x = [self.upright(plane, box[k], foot, head, .12)[0] for k in (0, 2)]
            high = self.lying(plane, x, box[3], .12)[0]
            if box[1] < .2:         # the box runs to the pavement: the sill is the strongest level line under the glass
                sill, strong = max((self.lying(plane, x, v, .15) for v in np.arange(.25, 1., .1)), key=lambda q: q[1])
                low = sill
            else:
                low = self.lying(plane, x, box[1], .12)[0]
            if x[1] - x[0] < .3 or high - low < .25:
                continue
            new = [x[0], low, x[1], high]
            shut = False
            for d in doors:
                m = d['entry'] or d['span']
                if over((x[0], x[1]), m) > .35 and low < d['high'] - .2:
                    shut = True
            cover = lambda a, b: max(min(a[2], b[2]) - max(a[0], b[0]), 0) * max(min(a[3], b[3]) - max(a[1], b[1]), 0) / min((a[2] - a[0]) * (a[3] - a[1]), (b[2] - b[0]) * (b[3] - b[1]))
            if shut or any(cover(new, o['box']) > .25 for o in out):
                continue
            out.append({'box': new, 'confidence': round(min(.95, votes), 2), 'planes': len({q['plane'] for q in g})})
        return sorted(out, key=lambda o: o['box'][0])

    def colour(self, plane, span, low, high):
        """The nearest colour of the game's palette to the middle colour of a part of one plane, under the photographs' own light."""
        if not hasattr(self, 'light'):
            img = self.level(0., 'as')
            floor = parse.linear(img[(self.up > -.4) & (self.up < -.1)].reshape(-1, 3))
            tint = np.median(floor, 0)
            self.light = 1 / (tint / tint.mean()) ** .75
            front = (parse.linear(img[self.up > .3].reshape(-1, 3)) * self.light).mean(1)
            self.light = self.light * .7 / max(np.percentile(front, 96), .02)
        img, w = self.level(plane, 'as'), self.wall
        q = img[(self.up >= low) & (self.up < max(high, low + .05))][:, w.at(span[0]):w.at(span[1]) + 1].reshape(-1, 3)
        rgb = np.median(parse.linear(q), 0) * self.light
        return parse.nearest(np.clip(rgb, 0, 1))[0]

    def things(self, names, planes):
        """What is fixed to the front or stands before it: each thing on the plane where the views agree on it best."""
        rows = sorted((q for q in self.boxes if q['what'] in names and planes[0] <= q['plane'] <= planes[1] and q['score'] >= .2 and self.wall.s0 < sum(q['box'][::2]) / 2 < self.wall.s1), key=lambda q: -q['score'])
        out = []
        for q in rows:
            same = [o for o in out if (o['what'] == q['what'] or {o['what'], q['what']} == {'sign', 'blade'}) and over(o['box'][::2], q['box'][::2]) > .5 and over(o['box'][1::2], q['box'][1::2]) > .5]
            if same:
                same[0]['seen'].add(q['plane'])
                continue
            g, (s0, low, s1, high) = None, q['box']
            told = self.told((s0, s1), low, high)
            k = [j for j, b in enumerate(self.planes) if planes[0] <= b <= planes[1]]
            best = max(k, key=lambda j: told[j])
            out.append({'what': q['what'], 'box': q['box'], 'out': -self.planes[best], 'seen': {q['plane']}, 'score': q['score']})
        return [o for o in out if o['score'] >= .3 or len(o['seen']) > 1]


def find(folders):
    """Runs alone on a GPU machine, with the detector the upper floors use."""
    import time
    import detect
    import torch
    from PIL import Image
    from transformers import AutoModelForZeroShotObjectDetection, AutoProcessor
    detect.PROMPTS = PROMPTS
    proc = AutoProcessor.from_pretrained(detect.BOXES[0], revision=detect.BOXES[1])
    det = AutoModelForZeroShotObjectDetection.from_pretrained(detect.BOXES[0], revision=detect.BOXES[1]).cuda().eval()
    for folder in map(Path, folders):
        meta, t, found = json.loads((folder / 'look.json').read_text()), time.time(), {}
        for b in meta['planes']:
            detect.TILES = (9.,) if b <= -2 else (4.5, 9.)
            found[f'{b:+.2f}'] = detect.boxes(Image.open(folder / f'{b:+.2f}.jpg').convert('RGB'), meta['scale'], proc, det)
        (folder / 'detections.json').write_text(json.dumps({'boxes': detect.BOXES, 'seconds': round(time.time() - t, 1), 'found': found}))
        print(folder.name, round(time.time() - t, 1), 's', sum(map(len, found.values())), 'boxes', torch.cuda.get_device_name(0), flush=True)


def read(name, path):
    """Writes ROOT/ground/ID.json: marks that replace the ground floor's, and everything seen that is not a mark."""
    global parse
    import parse
    r = Reading(name, path)
    w, colours, marks, bays = r.wall, {'glass': [11, 242], 'shade': [9, 9], 'handle': [13, 5]}, [], []

    def tone(index, material=9):
        colours[f'g{material}-{index}'] = [material, index]
        return f'g{material}-{index}'

    def mark(span, low, high, kind, **more):
        """One mark on the face it stands on. Heights are over the pavement at its middle; `measured` is left untouched by any rounding."""
        parts = [] if kind == 'door' else [(max(span[0], w.start[f]), min(span[1], w.start[f + 1])) for f in np.unique(w.face[w.at(span[0]):w.at(span[1]) + 1])]
        parts = [q for q in parts if q[1] - q[0] >= .1]
        if len(parts) > 1:                  # a wall that steps a few centimetres is several faces, and the step itself is painted too
            if kind == 'paint':
                for f in range(int(w.face[w.at(span[0])]), int(w.face[w.at(span[1])])):
                    if w.length[f] < .15:
                        marks.append({'mass': 0, 'face': f, 'a': [0, float(w.length[f])], 'y': [round(float(w.ground[w.at(sum(span) / 2)]) + v, 3) for v in (low, high)], 'kind': kind, **more})
            return [mark(q, low, high, kind, **{**more, 'mullions': []} if kind == 'window' else more) for q in parts]
        s = sum(span) / 2
        f, g = int(w.face[w.at(s)]), float(w.ground[w.at(s)])
        a = [round(float(v - w.start[f]), 3) for v in span]
        m = {'mass': 0, 'face': f, 'a': a, 'y': [round(g + low, 3), round(g + high, 3)], 'kind': kind, **more}
        if kind in ('door', 'window'):
            m['measured'] = [a[0], m['y'][0], a[1], m['y'][1]]
            m['pavement'] = round(g, 3)
        marks.append(m)
        return m

    doors = [r.measure(d) for d in r.doors()]
    for a, b in zip(doors, doors[1:]):
        if a['span'][1] > b['span'][0]:         # two leaves that share a post
            post = r.upright(a['plane'], (a['span'][1] + b['span'][0]) / 2, .5, 1.9, .2)[0]
            a['span'], b['span'] = (a['span'][0], post), (post, b['span'][1])
        if a['entry'] and b['entry'] and a['entry'][1] > b['entry'][0]:
            a['entry'], b['entry'] = [a['entry'][0], a['span'][1]], [b['span'][0], b['entry'][1]]
    for d in [d for d in doors if d['span'][1] - d['span'][0] < check_parsed.DOOR[0] + .05]:
        near = [o for o in doors if o is not d and o['plane'] == d['plane'] and max(o['span'][0] - d['span'][1], d['span'][0] - o['span'][1]) < .1]
        if near:            # too narrow to walk through and beside a door: its side light, in the same entry
            doors.remove(d)
            near[0]['entry'] = [min(near[0]['entry'][0], d['entry'][0]), max(near[0]['entry'][1], d['entry'][1])] if d['entry'] and near[0]['entry'] else near[0]['entry']
    panes = r.panes(doors)
    top = min(w.top - w.ground.mean(), HIGH - .1)
    # the wall itself, in the pieces the openings cut it into: each is one colour from the pavement to the ground floor's top
    cuts = sorted([tuple(d['entry'] or d['span']) for d in doors] + [(p['box'][0], p['box'][2]) for p in panes])
    joined = []
    for c in cuts:
        if joined and c[0] < joined[-1][1] + .12:
            joined[-1][1] = max(joined[-1][1], c[1])
        else:
            joined.append(list(c))
    edges = [w.s0] + [v for c in joined for v in c] + [w.s1]
    posts = [(a, b) for a, b in zip(edges[::2], edges[1::2]) if b - a >= .08]
    seen = [q for q in posts if r.told(q, .3, 3.)[len(FORE):][:2].max() > .04] or posts
    base = {q: r.colour(0., q, .5, 2.2) for q in seen}
    for a, b in posts:
        near = min(seen, key=lambda q: abs(sum(q) - a - b))     # a wall behind a shelter takes the nearest wall that was seen
        mark((a, b), -.3, top, 'paint', colour=tone(base[near]), what='post' if b - a < 1.2 else 'wall', source='seen' if near == (a, b) else 'guessed', confidence=.5)
    for a, b in joined:
        inside = [p['box'] for p in panes if a - .1 <= p['box'][0] and p['box'][2] <= b + .1] + [(d['span'][0], d['low'], d['span'][1], d['high']) for d in doors if a - .1 <= d['span'][0] and d['span'][1] <= b + .1]
        sills = [q for q in inside if .2 < q[1] < 1.3]
        near = min(seen, key=lambda q: abs(sum(q) - a - b))
        mark((a, b), -.3, top, 'paint', colour=tone(r.colour(0., max(sills, key=lambda q: q[2] - q[0])[::2], .1, max(min(q[1] for q in sills) - .08, .15)) if sills else base[near]), what='bay', source='seen', confidence=.5)
        high = max((q[3] for q in inside), default=2.2)
        if top - high > .25:
            mark((a, b), high + .02, top, 'paint', colour=tone(r.colour(0., (a, b), high + .05, min(high + .4, top))), what='sign band', source='seen', confidence=.5)
    for p in panes:
        s0, low, s1, high = p['box']
        if .15 < low < 1.3:
            mark((s0 - .05, s1 + .05), -.3, low, 'paint', colour=tone(r.colour(0., (s0, s1), .1, max(low - .08, .15))), what='sill wall', source='seen', confidence=p['confidence'])
        sash = tone(r.colour(0., (s0 - .06, s0 + .04), low + .1, high - .1), 10)
        wide = s1 - s0
        rail = r.lying(0., (s0, s1), 2.35, .45)[0] if high - low > 2.4 and low < 1.3 else None
        mark((s0, s1), low, high, 'window', rails=[round((rail - low) / (high - low), 3)] if rail else [], deep=.1, sash=sash, behind='shade', mullions=[k / round(wide / 1.6) for k in range(1, round(wide / 1.6))] if wide > 2.2 else [],
             what='display window' if low < 1.3 else 'transom', sill_wall=round(low, 2) if low < 1.3 else None, source='seen', confidence=p['confidence'])
    for d in doors:
        (s0, s1), plane = d['span'], d['plane']
        wide = s1 - s0
        bars = d['what'] == 'gate'
        inner = (s0 + .22 * wide, s1 - .22 * wide)
        img = r.level(plane)[(r.up > d['low'] + 1.) & (r.up < d['high'] - .25)][:, w.at(inner[0]):w.at(inner[1])][..., 0]
        plain = float(np.percentile(img, 88) - np.percentile(img, 12))
        fill = 'bars' if bars else 'solid' if plain < 30 else 'glass'
        panel, strong = max((r.lying(plane, inner, v, .12) for v in np.arange(d['low'] + .2, d['low'] + .5, .1)), key=lambda q: q[1])
        tones = [r.colour(plane, (s0 + .02, s0 + .1), d['low'] + .3, d['high'] - .2), r.colour(plane, (s1 - .1, s1 - .02), d['low'] + .3, d['high'] - .2), r.colour(plane, inner, d['high'] - .09, d['high'] - .02)]
        frame = tone(r.colour(plane, inner, d['low'] + .3, d['high'] - .2) if bars else sorted(tones, key=lambda t: parse.bake.palette()[t].sum())[1], 10)      # of the two stiles and the head, the middle one
        extra = {'frame': frame, 'leaf': frame if fill == 'glass' else tone(r.colour(plane, inner, d['low'] + .9, d['high'] - .2), 10), 'fill': fill, 'deep': round(d['deep'], 2), 'behind': 'shade', 'leaves': 2 if d.get('pair') else 1,
                 'side': tone(r.colour(0., (s0 - .3, s0), .5, 1.5)), 'floor': tone(r.colour(0., (s0, s1), -.35, -.1)), 'ceiling': 'shade', 'handle': 'bar' if fill == 'glass' else 'right', 'handle_source': 'guessed',
                 'what': {'gate': 'iron gate', 'garage': 'garage door', 'shutter': 'roll-up gate'}.get(d['what'], 'door'), 'by': d['by'], 'edge': d['edge'],
                 'panel': round(float(np.clip(panel - d['low'], .2, .6)), 2) if fill == 'glass' else 0, 'source': 'seen', 'confidence': round(min(.95, 2 * d['total']), 2)}
        m = mark((s0, s1), d['low'], d['high'], 'door', **extra)
        g = float(w.ground[w.at((s0 + s1) / 2)])
        if d['entry']:
            m['entry'] = [round(float(v - w.start[m['face']]), 3) for v in d['entry']]
        if d['light'] and not (plane >= .3 and any(over((s0, s1), p['box'][::2]) > .4 and over(d['light'], p['box'][1::2]) > .4 for p in panes)):
            m['transom'] = [round(g + max(d['light'][0], d['high'] + .1), 3), round(g + d['light'][1], 3)]
            if m['transom'][1] - m['transom'][0] < .2:
                del m['transom']
    marks.sort(key=lambda m: ('paint', 'window', 'door').index(m['kind']))      # doors last, so nothing is laid over an entry
    place = lambda t: {'what': t['what'], 's': [round(float(v), 2) for v in t['box'][::2]], 'y': [round(float(v + w.ground[w.at((t['box'][0] + t['box'][2]) / 2)]), 2) for v in t['box'][1::2]], 'out': t['out'], 'planes': len(t['seen']), 'source': 'seen', 'confidence': round(t['score'], 2)}
    for a, b in joined:
        bays.append({'s': [round(float(a), 2), round(float(b), 2)], 'doors': sum(d['span'][0] > a - .1 and d['span'][1] < b + .1 for d in doors), 'sill_wall': [round(p['box'][1], 2) for p in panes if a - .1 < p['box'][0] and p['box'][2] < b + .1 and p['box'][1] < 1.3]})
    told, step, unseen = r.agree.max(0), .5, []
    for a in np.arange(w.s0, w.s1 - step, step):
        if r.told((a, a + step), .2, 2.).max() < .05 and not any(over((a, a + step), c) > .5 for c in joined):
            if unseen and unseen[-1][1] > a - .01:
                unseen[-1][1] = round(float(a + step), 2)
            else:
                unseen.append([round(float(a), 2), round(float(a + step), 2)])
    out = {'id': name, 'frontage': str(path), 'origin': r.spec['origin'], 'along': r.spec['along'], 'front': r.spec['masses'][0]['front'], 'colours': colours, 'marks': marks, 'bays': bays,
           'fixed': [place(t) for t in r.things(FIXED, (-2., .15))], 'standing': [place(t) for t in r.things(LOOSE, (-5., -1.2))], 'unseen': unseen,
           'pavement': [round(float(w.ground[0]), 3), round(float(w.ground[-1]), 3)]}
    (world.ROOT / f'ground/{name}.json').write_text(json.dumps(out, indent=1, default=float))
    print(f"{name}: {len(doors)} doors, {len(panes)} windows, {len(out['fixed'])} fixed things, {len(out['standing'])} standing before it, unseen {unseen}")
    for m in marks:
        if m['kind'] == 'door':
            print(f"  door {m['a']} y {m['y']} back {m['deep']} {m['fill']} {m['what']} by {m['by']} confidence {m['confidence']}")


def walls(spec, mass=0):
    """Each face of a mass in the world: its start, its direction and its length."""
    along = np.array(spec['along'], float)
    along /= np.linalg.norm(along)
    out = np.array([-along[1], along[0]])
    p = np.array(spec['origin'], float) + np.array(spec['masses'][mass]['front'], float) @ np.stack([along, out])
    d = p[1:] - p[:-1]
    size = np.maximum(np.linalg.norm(d, axis=1), 1e-9)
    return p[:-1], d / size[:, None], size


def onto(parsed, ground):
    """The parsed front with its ground floor's marks replaced. The two may be drawn in different frames: a mark goes to the wall that stands at the same place in the world."""
    mine = {**ground, 'masses': [{'front': ground['front']}]}
    (p, d, size), (q, e, long) = walls(mine), walls(parsed)
    marks, lost = [], []
    for m in ground['marks']:
        f = m['face']
        ends = [p[f] + d[f] * a for a in m['a']]
        mid = (ends[0] + ends[1]) / 2
        off = [abs(float((mid - q[k]) @ np.array([-e[k][1], e[k][0]]))) + max(0, -float((mid - q[k]) @ e[k]), float((mid - q[k]) @ e[k]) - long[k]) + 9 * (abs(float(e[k] @ d[f])) < .99) for k in range(len(q))]
        k = int(np.argmin(off))
        if off[k] > .25:
            lost.append(m)
            continue
        shift = float((p[f] - q[k]) @ e[k])
        new = {**m, 'face': k, 'a': [round(v + shift, 3) for v in m['a']]}
        for key in ('measured', 'entry'):
            if key in m:
                new[key] = [round(v + shift, 3) if key == 'entry' or j in (0, 2) else v for j, v in enumerate(m[key])]
        marks.append(new)
    if len(lost) > .1 * len(ground['marks']):
        raise SystemExit(f"{len(lost)} of {len(ground['marks'])} marks have no wall within 25 cm: these are not the same front")
    top = max((m['y'][1] for m in marks if m['kind'] != 'paint'), default=0)
    kept, spans = [], [(m['face'], *m.get('entry', m['a'])) for m in marks if m['kind'] != 'paint']
    for m in parsed.get('marks', []):
        low = m.get('mass') == 0 and sum(m['y']) / 2 < top
        if not low or m['kind'] == 'window' and m['face'] != 'all' and not any(f == m['face'] and a < m['a'][1] + .05 and b > m['a'][0] - .05 for f, a, b in spans):
            kept.append(m)      # the upper floors, and a ground-floor window where this reader saw none
    paint = [m for m in marks if m['kind'] == 'paint']
    tone = paint[len(paint) // 2]['colour'] if paint else 'wall'
    colours = {'wall': ground['colours'].get(tone, [9, 165]), 'sash': [10, 14], **parsed.get('colours', {}), **ground['colours']}
    return {**parsed, 'colours': colours, 'marks': paint + kept + [m for m in marks if m['kind'] != 'paint']}


if __name__ == '__main__':
    what, rest = sys.argv[1], sys.argv[2:]
    if what == 'find':
        find(rest)
    elif what == 'look':
        look(rest[0], rest[1] if len(rest) > 1 else world.ROOT / f'fronts/{rest[0]}.json')
    elif what == 'read':
        read(rest[0], rest[1] if len(rest) > 1 else world.ROOT / f'fronts/{rest[0]}.json')
    elif what == 'onto':
        parsed, ground = (json.load(open(p)) for p in rest[:2])
        Path(rest[2]).write_text(json.dumps(onto(parsed, ground), default=float))
