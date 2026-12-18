"""A street front as parts: one list that is both the model a renderer draws and the answer a sheet must hold.

A front is a stack of masses, each a wall line (build.py's `masses`) with parts hung on it. A part has a place in the
flat strip of its mass, in metres: `a` along the strip, `y` up, `d` out of the wall line, and it has a kind (sheets.py's
KINDS), a material and its own colour. `mesh` folds the parts round the wall line for a renderer. `answer` looks at the
same parts flat, with no renderer, and says what each 10 cm cell is. So a label cannot drift from what is drawn.

The sampling rule
    The strip is looked at squarely, 8 by 8 points a cell. At each point the part standing furthest out counts.
    1. A cell is the kind that covers most of its points.
    2. A sash, bar or piece of metalwork thinner than a cell still counts where it runs through: if its points fill at
       least three quarters of some column or row of the cell, the cell is `frame` (or `metalwork`). A bar that falls on
       the line between two cells belongs to the one that holds more of it, the first on a tie.
    3. `out` is the median depth, and `colour` the mean own colour, of the points of the chosen kind alone.
    Glass takes the colour of a blind or curtain close behind it, else a dark grey: it has no colour of its own.
    An `opening` has nothing at the wall line; its `out` is how far in the first thing behind it stands. The back wall
    beside a door in a recess is `wall`, as deep as it is.
    Bars closer than two cells (a railing, a gate, a grille) are one sheet of `metalwork` and hide what is behind. A carved or framed
    panel is `trim` all over. Letters on a wall or a pane are one `sign` in their own colour. Between balusters is an `opening`.
    Cloth hung on a front (strings of flags, bunting, a flag on a staff) and wires are no kind: the answer is what is behind them.
    A picture painted on a wall is `wall`, in the colours of the paint, whatever it shows. A poster or a board is `sign`.
    Cells over the roofline, under the pavement or behind the house next door are `not the building`, with out and
    colour 0."""
import contextlib

import cv2
import numpy as np

from sheets import KINDS, PX

K = {k: i for i, k in enumerate(KINDS)}
NOT = K['not the building']
CELL = .1
FINE = CELL / PX
THROUGH = .75
MATS = ['paint', 'clapboard', 'shingle', 'stucco', 'brick', 'concrete', 'tile', 'glass', 'metal', 'wood', 'cloth', 'image',
        'leaf', 'room', 'curtain', 'blind', 'asphalt', 'pavement', 'gloss', 'bark', 'mirror', 'corrugated', 'lit', 'shine', 'decal']
MAT = {m: i for i, m in enumerate(MATS)}
DARK = (.035, .04, .045)
HIDES = ['nothing', 'tree', 'car', 'person', 'pole', 'street', 'cloth', 'building', 'out of view']      # what stands between a view and a cell. street: bins, parklets, wires


def lin(*c):
    """Linear colour from sRGB 0..255."""
    c = np.asarray(c[0] if len(c) == 1 else c, float) / 255
    return tuple(np.where(c <= .04045, c / 12.92, ((c + .055) / 1.055) ** 2.4))


class Atlas:
    """Every painted picture, poster and lettered board of a scene on one sheet."""

    def __init__(self, size=4096):
        self.img = np.full((size, size, 3), 128, np.uint8)
        self.clear = np.full((size, size), 255, np.uint8)      # how solid each place is: letters have nothing between them
        self.x = self.y = self.row = 0

    def add(self, img, solid=255):
        h, w = img.shape[:2]
        if self.x + w > self.img.shape[1]:
            self.x, self.y, self.row = 0, self.y + self.row + 2, 0
        if self.y + h > self.img.shape[0]:
            return None
        self.img[self.y:self.y + h, self.x:self.x + w] = img
        self.clear[self.y:self.y + h, self.x:self.x + w] = solid
        at = (self.x, self.y, w, h)
        self.x, self.row = self.x + w + 2, max(self.row, h)
        return at


class Mass:
    def __init__(self, line, y0, y1):
        self.line, self.y0, self.y1 = np.asarray(line, float), round(y0, 1), round(y1, 1)
        seg = np.diff(self.line, axis=0)
        self.length = np.hypot(*seg.T)
        self.start = np.r_[0, np.cumsum(self.length)]
        self.t = seg / self.length[:, None]
        self.n = np.stack([-self.t[:, 1], self.t[:, 0]], 1)
        self.parts, self.holes, self.walls = [], [], {}
        self.things, self.now, self.who = [], -1, 0      # what the parts belong to (things.py): (class, the thing it is part of); what of the street this is

    @contextlib.contextmanager
    def thing(self, what):
        """Everything hung on the wall inside this is one thing, and part of the one around it."""
        before = self.now
        self.things.append((what, before))
        self.now = len(self.things) - 1
        try:
            yield
        finally:
            self.now = before

    def face(self, a):
        return int(np.clip(np.searchsorted(self.start, a, side='right') - 1, 0, len(self.length) - 1))

    # parts ------------------------------------------------------------------------------------------------------------
    def put(self, shape, a, y, d, kind, mat, col, **more):
        if shape in ('box', 'poly') and (d[1] > d[0] or mat in ('room', 'lit')):     # two faces in one place draw black: each part gets its own hair of depth
            hair = 1e-5 * (len(self.parts) % 499)
            d = (d[0], d[1] + hair) if d[1] > d[0] else (d[0] - hair, d[1] - hair)
        of = self.now
        if kind == 'sign' and (of < 0 or self.things[of][0] != 'sign'):      # a poster or a board hung on another thing is a thing of its own
            self.things.append(('sign', of))
            of = len(self.things) - 1
        self.parts.append({'shape': shape, 'a': a, 'y': y, 'd': d, 'kind': K[kind] if kind else None, 'mat': MAT[mat] if mat else None, 'col': tuple(col), 'of': of, 'who': 0 if kind else self.who, **more})

    def box(self, a0, a1, y0, y1, d0, d1, kind, mat, col, **more):
        if a1 - a0 > 1e-4 and y1 - y0 > 1e-4:
            self.put('box', (a0, a1), (y0, y1), (d0, d1), kind, mat, col, **more)

    def poly(self, pts, d0, d1, kind, mat, col, **more):
        """A flat outline (along, up), pulled out from d0 to d1."""
        p = np.asarray(pts, float)
        self.put('poly', p[:, 0], p[:, 1], (d0, d1), kind, mat, col, **more)

    def prof(self, a0, a1, pts, kind, mat, col, **more):
        """An outline (out, up) drawn along the wall, as a cornice or an awning is. Points run from the bottom up its front."""
        p = np.asarray(pts, float)
        self.put('prof', (a0, a1), p[:, 1], p[:, 0], kind, mat, col, **more)

    def bar(self, p, q, r, kind, mat, col, **more):
        """A straight rod between two places (along, up, out)."""
        p, q = np.asarray(p, float), np.asarray(q, float)
        self.put('bar', (p[0], q[0]), (p[1], q[1]), (p[2], q[2]), kind, mat, col, r=r, **more)

    def hole(self, a0, a1, y0, y1):
        self.holes.append((a0, a1, y0, y1))

    def wall(self, f, mat, col, kind='wall'):
        self.walls[f] = (mat, col, kind)

    def close(self):
        """Walls fill every face around its holes."""
        for f, (mat, col, kind) in self.walls.items():
            a0, a1 = self.start[f], self.start[f + 1]
            holes = [h for h in self.holes if h[0] < a1 - 1e-6 and h[1] > a0 + 1e-6 and h[2] < self.y1 and h[3] > self.y0]
            ys = np.unique(np.clip([self.y0, self.y1] + [v for h in holes for v in h[2:]], self.y0, self.y1))
            for lo, hi in zip(ys[:-1], ys[1:]):
                at = a0
                for h in sorted(h for h in holes if h[2] < hi - 1e-6 and h[3] > lo + 1e-6):
                    if h[0] > at:
                        self.box(at, h[0], lo, hi, 0, 0, kind, mat, col)
                    at = max(at, h[1])
                if at < a1:
                    self.box(at, a1, lo, hi, 0, 0, kind, mat, col)
        return self

    # folded -----------------------------------------------------------------------------------------------------------
    def fold(self, f, a, d):
        """Front-frame (along, out) of strip places. At a corner of the wall line parts are mitred, so a cornice runs round."""
        p = self.line[f] + (a - self.start[f])[:, None] * self.t[f] + d[:, None] * self.n[f]
        for end, g in ((self.start[f], f - 1), (self.start[f + 1], f + 1)):
            if 0 <= g < len(self.length):
                q = abs(a - end) < 1e-4
                if q.any():
                    m = (self.n[f] + self.n[g]) / max(1 + self.n[f] @ self.n[g], .3)
                    p[q] = self.line[f if g < f else f + 1] + d[q, None] * m
        return p


def prism(m, p):
    """Corner places (a, y, d) and the polygons over them of one part."""
    (a0, a1), s = (p['a'][0], p['a'][-1]), p['shape']
    if s == 'box':
        (y0, y1), (d0, d1) = p['y'], p['d']
        v = np.array([[a, y, d] for d in (d1, d0) for a, y in ((a0, y0), (a1, y0), (a1, y1), (a0, y1))])
        if d0 == d1:
            return v[:4], [[0, 1, 2, 3]]
        return v, [[0, 1, 2, 3], [5, 4, 7, 6], [4, 0, 3, 7], [1, 5, 6, 2], [3, 2, 6, 7], [4, 5, 1, 0]]
    if s == 'poly':
        a, y, n = np.asarray(p['a']), np.asarray(p['y']), len(p['a'])
        if ((np.roll(a, -1) - a) * (np.roll(y, -1) + y)).sum() > 0:     # anticlockwise seen from the street
            a, y = a[::-1], y[::-1]
        d0, d1 = p['d']
        v = np.r_[np.c_[a, y, np.full(n, d1)], np.c_[a, y, np.full(n, d0)]]
        if d0 == d1:
            return v[:n], [list(range(n))]
        return v, [list(range(n)), list(range(2 * n - 1, n - 1, -1))] + [[i, n + i, n + (i + 1) % n, (i + 1) % n] for i in range(n)]
    if s == 'prof':
        y, d, n = np.asarray(p['y']), np.asarray(p['d']), len(p['y'])
        v = np.r_[np.c_[np.full(n, a0), y, d], np.c_[np.full(n, a1), y, d]]
        return v, [[i, n + i, n + i + 1, i + 1] for i in range(n - 1)] + [list(range(n)), list(range(n, 2 * n))[::-1], [0, n - 1, 2 * n - 1, n]]
    e = np.array([[p['a'][i], p['y'][i], p['d'][i]] for i in (0, 1)])
    w = (e[1] - e[0]) / max(np.linalg.norm(e[1] - e[0]), 1e-9)
    u = np.cross(w, [0, 0, 1.] if abs(w[2]) < .9 else [1., 0, 0])
    u /= np.linalg.norm(u)
    k = np.cross(w, u)
    ring = [p['r'] * (u * np.cos(t) + k * np.sin(t)) for t in np.arange(6) * np.pi / 3]
    return np.array([c + o for c in e for o in ring]), [[i, (i + 1) % 6, 6 + (i + 1) % 6, 6 + i] for i in range(6)]


class Mesh:
    """Polygons for a renderer: x along, y out, z up is left to it. Places here are (along, up, out)."""

    def __init__(self):
        self.v, self.loops, self.sizes, self.mat, self.col, self.uv, self.im, self.whose, self.who, self.n = [], [], [], [], [], [], [], [], 0, 0

    def add(self, v, polys, mat, col, uv, im=None, who=None):
        self.whose += [self.who if who is None else who] * len(polys)
        for q in polys:
            self.loops += [self.n + i for i in q]
            self.sizes.append(len(q))
            self.mat.append(mat)
            self.col.append(col)
            self.uv += [uv[i] for i in q]
            self.im += [im[i] for i in q] if im is not None else [(0, 0)] * len(q)
        self.v.append(v)
        self.n += len(v)

    def many(self, v, n, mat, col):
        """n loose four-cornered leaves at once."""
        self.loops += range(self.n, self.n + 4 * n)
        self.sizes += [4] * n
        self.whose += [self.who] * n
        self.mat += [mat] * n
        self.col += [tuple(c) for c in col]
        self.uv += [(0, 0)] * (4 * n)
        self.im += [(0, 0)] * (4 * n)
        self.v.append(v)
        self.n += 4 * n

    def mass(self, m, place=lambda v: v):
        for p in m.parts:
            if p['mat'] is None:
                continue
            v, polys = prism(m, p)
            f = p.get('face', m.face((v[:, 0].min() + v[:, 0].max()) / 2))
            flat = m.fold(f, v[:, 0], v[:, 2])
            im = None
            if 'im' in p:
                x, y, w, h = p['im']
                lo, hi = v.min(0), v.max(0)
                s = 4096
                im = np.c_[(x + (v[:, 0] - lo[0]) / (hi[0] - lo[0]) * w) / s, 1 - (y + (hi[1] - v[:, 1]) / (hi[1] - lo[1]) * h) / s]
            self.add(place(np.c_[flat[:, 0], v[:, 1], flat[:, 1]]), polys, p['mat'], p['col'], np.c_[v[:, 0] + (v[:, 2] if p['shape'] == 'box' else 0), v[:, 1]], im, p['who'])

    def arrays(self):
        return {'v': np.concatenate(self.v).astype(np.float32), 'loops': np.array(self.loops, np.int32), 'sizes': np.array(self.sizes, np.int32),
                'mat': np.array(self.mat, np.int32), 'who': np.array(self.whose, np.int32), 'col': np.array(self.col, np.float32), 'uv': np.array(self.uv, np.float32), 'im': np.array(self.im, np.float32)}


# the answer -----------------------------------------------------------------------------------------------------------
def look(m, above, atlas=None, whose=False):
    """Kind, depth and colour at every point of the strip, from squarely in front. Row 0 at the top. With `whose`, also the thing it is of."""
    w, h = int(m.start[-1] / CELL + 1e-6) * PX, int(round((m.y1 + above - m.y0) / CELL)) * PX
    top = m.y1 + above
    kind, depth, col = np.full((h, w), NOT, np.uint8), np.full((h, w), -99., np.float32), np.zeros((h, w, 3), np.float32)
    of = np.full((h, w), -1, np.int16)
    aa, yy = (np.arange(w) + .5) * FINE, top - (np.arange(h) + .5) * FINE

    def span(a0, a1, y0, y1):
        c0, c1 = np.searchsorted(aa, [a0, a1])
        r0, r1 = h - np.searchsorted(yy[::-1], [y1, y0])
        return slice(max(r0, 0), max(r1, 0)), slice(c0, c1)

    for p in m.parts:
        if p['kind'] is None:
            continue
        a, y, d = (np.asarray(p[k], float) for k in 'ayd')
        if p['shape'] == 'bar':
            r = p['r']
            rows, cols = span(a.min() - r, a.max() + r, y.min() - r, y.max() + r)
            if rows.stop <= rows.start or cols.stop <= cols.start:
                continue
            A, Y = np.meshgrid(aa[cols], yy[rows])
            e = np.array([a[1] - a[0], y[1] - y[0]])
            k = np.clip(((A - a[0]) * e[0] + (Y - y[0]) * e[1]) / max(e @ e, 1e-9), 0, 1)
            on, deep = np.hypot(A - a[0] - k * e[0], Y - y[0] - k * e[1]) <= r, d[0] + k * (d[1] - d[0]) + r
        else:
            rows, cols = span(a.min(), a.max(), y.min(), y.max())
            if rows.stop <= rows.start or cols.stop <= cols.start:
                continue
            if p['shape'] == 'prof':
                grid = yy[rows]
                deep = np.full(len(grid), -99.)
                for i in range(len(y) - 1):      # the furthest the outline reaches at each height
                    if y[i] != y[i + 1]:
                        q = (grid - y[i]) / (y[i + 1] - y[i])
                        deep = np.where((q >= 0) & (q <= 1), np.maximum(deep, d[i] + q * (d[i + 1] - d[i])), deep)
                deep = np.repeat(deep[:, None], cols.stop - cols.start, 1)
                on = deep > -99
            else:
                deep, on = np.float32(max(d)), True
                if p['shape'] == 'poly':
                    on = np.zeros((rows.stop - rows.start, cols.stop - cols.start), np.uint8)
                    q = np.c_[a / FINE - .5 - cols.start, (top - y) / FINE - .5 - rows.start]
                    cv2.fillPoly(on, [np.round(q * 256).astype(np.int32)], 1, shift=8)
                    on = on > 0
        at = (rows, cols)
        win = on & (deep >= depth[at] - 1e-6)
        depth[at] = np.where(win, deep, depth[at])
        kind[at] = np.where(win, p['kind'], kind[at])
        of[at] = np.where(win, p['of'], of[at])
        c = np.asarray(p['col'], np.float32)
        if 'im' in p and atlas is not None:
            x, yo, iw, ih = p['im']
            tile = atlas.img[yo:yo + ih, x:x + iw]
            u = np.clip((aa[cols] - a.min()) / (a.max() - a.min()) * iw, 0, iw - 1).astype(int)
            v = np.clip((y.max() - yy[rows]) / (y.max() - y.min()) * ih, 0, ih - 1).astype(int)
            t = tile[np.ix_(v, u)] / 255
            c = np.where(t <= .04045, t / 12.92, ((t + .055) / 1.055) ** 2.4).astype(np.float32)
        col[at] = np.where(win[..., None], c, col[at])
    depth[kind == NOT] = 0
    col[kind == NOT] = 0
    of[kind == NOT] = -1
    return (kind, depth, col, of) if whose else (kind, depth, col)


def through(on):
    """Cells a thin thing runs through. `on`: cells high, PX, cells wide, PX."""
    cols, rows = on.mean(1) >= THROUGH, on.mean(3) >= THROUGH       # H W PX ; H PX W
    up, across = cols.sum(2).astype(int), rows.sum(1).astype(int)
    pad = np.pad(up, ((0, 0), (1, 1)))
    a = (up > 0) & (up > pad[:, :-2] * (cols[:, :, 0] & np.pad(cols[:, :, -1], ((0, 0), (1, 0)))[:, :-1])) & (up >= pad[:, 2:] * (cols[:, :, -1] & np.pad(cols[:, :, 0], ((0, 0), (0, 1)))[:, 1:]))
    pad = np.pad(across, ((1, 1), (0, 0)))
    b = (across > 0) & (across > pad[:-2] * (rows[:, 0] & np.pad(rows[:, -1], ((1, 0), (0, 0)))[:-1])) & (across >= pad[2:] * (rows[:, -1] & np.pad(rows[:, 0], ((0, 1), (0, 0)))[1:]))
    return a | b


def belongs(best, kind, of):
    """The thing each cell is of: the one most of the points of its kind are of."""
    h, w = best.shape
    q = np.where(kind[:h * PX, :w * PX] == np.repeat(np.repeat(best, PX, 0), PX, 1), of[:h * PX, :w * PX], -2)
    q = np.sort(q.reshape(h, PX, w, PX).transpose(0, 2, 1, 3).reshape(h, w, -1), -1)
    run, most, got = np.zeros((h, w), int), np.zeros((h, w), int), np.full((h, w), -1, np.int16)
    for i in range(PX * PX):
        run = np.where((i > 0) & (q[..., i] == q[..., i - 1]), run + 1, 1) * (q[..., i] > -2)
        got = np.where(run > most, q[..., i], got)
        most = np.maximum(most, run)
    return got


def cells(kind, depth, col):
    """The sampling rule: points to cells."""
    h, w = kind.shape[0] // PX, kind.shape[1] // PX
    k = kind[:h * PX, :w * PX].reshape(h, PX, w, PX)
    share = np.stack([(k == i).mean((1, 3)) for i in range(len(KINDS))])
    best = share.argmax(0).astype(np.uint8)
    for name in ('metalwork', 'frame'):
        best[through(k == K[name])] = K[name]
    mine = (k == best[:, None, :, None])
    d = np.where(mine, depth[:h * PX, :w * PX].reshape(h, PX, w, PX), np.nan).transpose(0, 2, 1, 3).reshape(h, w, -1)
    c = (col[:h * PX, :w * PX].reshape(h, PX, w, PX, 3) * mine[..., None]).sum((1, 3)) / mine.sum((1, 3))[..., None]
    return best, np.clip(np.round(np.nanmedian(d, -1) / CELL), -127, 127).astype(np.int8), np.clip(c, 0, 1).astype(np.float16)
