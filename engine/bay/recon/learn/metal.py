"""Fire escapes as ironwork. A sheet holds one depth a cell, so a light iron balcony in it is a solid box that hides the
windows behind. Here the escape comes out of the sheet, the wall behind it is made whole, and the iron is written as bars.

Found from the net's metalwork: wide, well out of the wall, over the ground floor, with building round it (`bands`). Placed by
the photographs: each view is laid on a plane in front of the wall (`lay`). On the plane the iron stands on, the edge of the
floor and the top rail are long level lines that stop at one place in every view (`place`). Drawn by rule (`draw`): an open
floor whose edge is the lower rail, a top rail, balusters, end rails, brackets, a stair between floors, a ladder to the roof.

`bars` in an answer is N by 8: the two ends of a bar (along the front, up, out of the front line, metres in the frame of
the survey), then which of PARTS it is, then 1 where it is guessed. `iron` is their one paint. `cells_of` lays them in the world."""
import cv2
import numpy as np

from sheets import KINDS, PX

K = {k: i for i, k in enumerate(KINDS)}
PARTS = ['floor', 'rail', 'baluster', 'bracket', 'stair', 'ladder']
CELL = .1
WIDE, OUT, ROUND = 20, 6, .6    # a platform's least width in cells, how far out its iron stands (90th of 100), building round it
GROUND = 2.8                    # metres over the foot of the front: below it nothing is an escape
FINE = .02                      # metres a pixel on the plane


class Wall:
    """One mass of the survey: its line in the frame of the front, and the strip of a sheet along it."""

    def __init__(self, m):
        self.p = np.asarray(m['front'], float)
        self.seg = np.diff(self.p, axis=0)
        self.long = np.hypot(*self.seg.T)
        self.start = np.r_[0, np.cumsum(self.long)]
        self.y = m['y']

    def at(self, a):
        """Along and out of the front, for places along the strip in metres."""
        return np.interp(a, self.start, self.p[:, 0]), np.interp(a, self.start, self.p[:, 1])

    def out(self, s):
        """How far the wall stands out at places along the front, the furthest where it has a return."""
        s = np.asarray(s, float)
        got = np.full(s.shape, -np.inf)
        for (a, b), (c, d) in zip(self.p, self.p[1:]):
            on = (s >= min(a, c) - 1e-6) & (s <= max(a, c) + 1e-6)
            t = np.clip((s - a) / (c - a), 0, 1) if abs(c - a) > 1e-6 else np.zeros_like(s)
            got = np.where(on, np.maximum(got, b + t * (d - b) if abs(c - a) > 1e-6 else max(b, d)), got)
        return got


def mean(a, axis=None):
    """The mean of what is known, nan where nothing is."""
    n = np.isfinite(a).sum(axis)
    return np.where(n > 0, np.nansum(a, axis) / np.maximum(n, 1), np.nan)


def camera(wall, ray, seen):
    """Where a view was taken from (along, up, out), by the rays of its cells."""
    h, w = ray.shape[:2]
    a = (np.arange(w) + .5) * CELL
    t = wall.seg / wall.long[:, None]
    f = np.clip(np.searchsorted(wall.start, a, side='right') - 1, 0, len(t) - 1)
    s, out = wall.at(a)
    r = ray.astype(float)
    d = np.stack([r[..., 0] * t[f, 0] - r[..., 2] * t[f, 1], r[..., 1], r[..., 0] * t[f, 1] + r[..., 2] * t[f, 0]], -1)
    p = np.stack([np.repeat(s[None], h, 0), np.repeat((wall.y[1] - (np.arange(h) + .5) * CELL)[:, None], w, 1), np.repeat(out[None], h, 0)], -1)
    ok = np.isfinite(d).all(-1) & seen
    if ok.sum() < 50:
        return None
    p, d = p[ok], d[ok] / np.linalg.norm(d[ok], axis=1)[:, None]
    A = np.eye(3) - d[:, :, None] * d[:, None, :]
    return np.linalg.solve(A.sum(0), (A @ p[:, :, None]).sum(0))[:, 0]


def lay(wall, eye, rgb, good, s, y, out):
    """A view on the upright plane `out` metres out of the front line: its light at (y, s) and where it is known. A sheet holds what
    the view shows on the wall, so each place of the plane is looked up where its ray goes on to meet the wall."""
    u, far = np.full(len(s), np.nan), np.full(len(s), np.inf)
    dx, dz = s - eye[0], out - eye[2]
    for k, ((x0, z0), (ex, ez)) in enumerate(zip(wall.p, wall.seg)):
        with np.errstate(all='ignore'):
            den = dx * ez - dz * ex
            lam, mu = ((x0 - eye[0]) * ez - (z0 - eye[2]) * ex) / den, ((x0 - eye[0]) * dz - (z0 - eye[2]) * dx) / den
        hit = (mu >= -1e-6) & (mu <= 1 + 1e-6) & (lam > .97) & (lam < far)
        u[hit], far[hit] = (wall.start[k] + mu * wall.long[k])[hit], lam[hit]
    up = eye[1] + (y[:, None] - eye[1]) * far[None]
    X = np.repeat((u / CELL * PX - .5)[None], len(y), 0)
    Y = (wall.y[1] - up) / CELL * PX - .5
    off = ~np.isfinite(X) | ~np.isfinite(Y)
    X, Y = (np.where(off, -9, q).astype(np.float32) for q in (X, Y))
    return cv2.remap(rgb, X, Y, cv2.INTER_LINEAR), cv2.remap(good.astype(np.uint8), X, Y, cv2.INTER_NEAREST) > 0


def beneath(net, foot):
    """The net's answer with its fire escapes taken out, or None when it has none. What stood behind is the net's own next choice of
    wall, trim, glass and frame, at the depth its kind has beside the escape. Also `bands`, `behind` (the cells that were put
    back) and `zone` (those that may change)."""
    found, seam = bands(net['kind'], net['out'], foot), []
    if not found:
        found = seam = seams(net['kind'])
    if not found:
        return None
    kind, out, colour = net['kind'].copy(), net['out'].copy(), net['colour'].copy()
    h, w = kind.shape
    iron, zone = kind == K['metalwork'], np.zeros((h, w), bool)
    under = zone.copy()
    for floor, a, b, _ in found:
        zone[:min(floor + 14, foot), max(a - 6, 0):b + 6] = True
        under[floor:min(floor + 14, foot), max(a - 6, 0):b + 6] = True
    out_of = [K['wall'], K['trim'], K['glass'], K['frame']]
    if 'chance' in net:
        second = np.array(out_of)[net['chance'][..., out_of].argmax(-1)]
    else:
        i = cv2.distanceTransformWithLabels(iron.astype(np.uint8), cv2.DIST_L2, 3, labelType=cv2.DIST_LABEL_PIXEL)[1]
        of = np.zeros(i.max() + 1, np.uint8)
        of[i[~iron]] = kind[~iron]
        second = np.where(np.isin(of[i], out_of), of[i], K['wall'])
    # the edge of the floor and its brackets read as trim: it is, only where the trim runs on past the escape
    beside = ~zone & ~np.isin(kind, [K['unknown'], K['not the building']])
    runs = ((kind == K['trim']) & beside).sum(1) >= .5 * np.maximum(beside.sum(1), 1)
    take = iron & zone
    near = cv2.dilate(take.astype(np.uint8), np.ones((9, 9), np.uint8)) > 0
    scrap = near & under & (kind == K['trim']) & ~runs[:, None]
    second[scrap] = K['wall']
    take |= scrap
    zone &= ~under | near           # the shopfront under an escape is not its own
    near &= ~take
    second = np.where((second == K['trim']) & ~runs[:, None], K['wall'], second)
    kind[take] = second[take]
    for k in out_of:
        mine = kind == k
        clear = mine & beside if (mine & beside).any() else mine & ~take & ~near
        usual = int(np.median(out[clear])) if clear.any() else {K['glass']: -2, K['frame']: -1}.get(k, 0)
        out[mine & (take | near & (out > usual + 1))] = usual
        if clear.any():
            colour[mine & take] = np.median(colour[clear].astype(float), 0)
    return dict(kind=kind, out=out, colour=colour, bands=[f[:3] for f in found if not seam], seams=[f[:3] for f in seam], behind=take, zone=zone)


def mend(answer, net):
    """Puts the wall behind the escapes of `net` into a painted answer. Only the cells round an escape change, so the rest of the front
    keeps every cell and paint it had. A cell put back takes the paint its kind has where it meets it, else the nearest. What no
    view shows stays the plain wall it was made."""
    whole = net['escape']
    use = whole['zone'] & ~answer['guessed']
    use &= whole['behind'] | (answer['kind'] != whole['kind'])          # what was right keeps its own paint
    colour = answer['colour'].copy()
    for k in np.unique(whole['kind'][use]):
        mine = (answer['kind'] == k) & ~whole['behind'] & ~answer['guessed']
        if not mine.any():
            colour[use & (whole['kind'] == k)] = whole['colour'][use & (whole['kind'] == k)]
            continue
        n, of = cv2.connectedComponents((use & (whole['kind'] == k)).astype(np.uint8), connectivity=4)
        for i in range(1, n):
            me, reach = of == i, 12 if k == K['wall'] else 1       # a wall is as it is a metre round, a pane as the rest of it
            while True:                         # else the nearest of its kind
                ring = (cv2.dilate(me.astype(np.uint8), np.ones((2 * reach + 1, 2 * reach + 1), np.uint8)) > 0) & mine
                if ring.any() or reach > max(me.shape):
                    break
                reach *= 2
            paints, many = np.unique(answer['colour'][ring], axis=0, return_counts=True)
            colour[me] = paints[many.argmax()]
    answer['kind'] = np.where(use, whole['kind'], answer['kind'])
    answer['out'] = np.where(use, whole['out'], answer['out'])
    answer['colour'] = colour
    answer['guessed'] = answer['guessed'] | whole['behind']


def bands(kind, out, foot):
    """The platforms a net's answer shows: (row of the floor, first column, last column) and the blob each is of. `foot`: the row
    under which nothing counts."""
    iron = kind == K['metalwork']
    near = cv2.dilate(iron.astype(np.uint8), np.ones((1, 7), np.uint8))
    n, of = cv2.connectedComponents(near, connectivity=8)
    none, got = np.isin(kind, [K['unknown'], K['not the building']]), []
    for i in range(1, n):
        me = iron & (of == i)
        wide = me.sum(1)
        if wide.max(initial=0) < WIDE or np.percentile(out[me], 90) < OUT:
            continue
        ring = (cv2.dilate(me.astype(np.uint8), np.ones((7, 7), np.uint8)) > 0) & ~me
        if not ring.any() or 1 - none[ring].mean() < ROUND:
            continue
        depth = np.where(me, out, 0).sum(1) / np.maximum(wide, 1)
        on = np.r_[0, (wide >= .6 * wide.max()).astype(int), 0]
        for a, b in zip(np.flatnonzero(np.diff(on) == 1), np.flatnonzero(np.diff(on) == -1)):
            if b - a < 4:
                continue
            floor = a + int(np.argmax(np.convolve(np.where(wide >= WIDE, depth, 0)[a:b], np.ones(3), 'same')))
            x = np.flatnonzero(me[max(a, floor - 3):floor + 4].any(0))
            if floor < foot and len(x) >= WIDE:
                got.append((floor, int(x[0]), int(x[-1]) + 1, me))
    return got


def seams(kind):
    """Metalwork as wide as a platform that runs on over the top or foot of a mass: a piece of an escape, if the mass next to it
    has one there."""
    got, h = [], len(kind)
    for edge, rows in ((0, slice(0, 4)), (h, slice(h - 4, h))):
        x = np.flatnonzero((kind[rows] == K['metalwork']).any(0))
        if len(x) >= WIDE:
            got.append((edge, int(x[0]), int(x[-1]) + 1, None))
    return got


def views(wall, sheet, hide):
    """Every view that has a place: its eye, its picture and where it shows the front and nothing before it."""
    got = []
    for v in range(len(sheet['rgb'])):
        seen = sheet['seen'][v]
        h, w = sheet['ray'].shape[1:3]
        eye = camera(wall, sheet['ray'][v], seen.reshape(h, PX, w, PX).any((1, 3)))
        if eye is not None:
            got.append((eye, np.ascontiguousarray(sheet['rgb'][v]), seen & ~hide[v]))
    return got


def laid(wall, shots, s, y, out):
    """The views on one plane, each as strength of fine level lines and of fine upright ones, nan where it knows nothing."""
    level, upright = [], []
    n = int(round(.08 / FINE))
    for eye, rgb, good in shots:
        g, ok = lay(wall, eye, rgb, good, s, y, out)
        g = np.log(np.maximum(g @ np.array([.299, .587, .114], np.float32), 8))
        g = np.where(ok, g, np.nan)
        a, b = np.full(g.shape, np.nan, np.float32), np.full(g.shape, np.nan, np.float32)
        a[n:-n] = g[n:-n] - (g[:-2 * n] + g[2 * n:]) / 2
        b[:, n:-n] = g[:, n:-n] - (g[:, :-2 * n] + g[:, 2 * n:]) / 2
        level.append(np.clip(a, -.5, .5))
        upright.append(np.clip(b, -.5, .5))
    return np.array(level), np.array(upright)


def planes(face, back):
    return np.arange(max(face + .1, back + .6), max(face + .7, back + 1.4), .1)


def place(wall, shots, s0, s1, y0):
    """Floor height, top rail, ends and stand-out of a platform the net puts at s0..s1 and y0, as the views show them. For each
    stand-out the floor and the rail are the pair of level lines that run the length of it, and the ends are where the lines stop
    in all views at once: only on its own plane do they stop together. Returns (y, rail, s0, s1, out, score) for each plane."""
    s = np.arange(s0 - 1.2, s1 + 1.2, FINE)
    y = np.arange(y0 + 2., y0 - .9, -FINE)
    inside = (s > s0 + .2) & (s < s1 - .2)
    face, back = wall.out(s[inside]).max(), np.median(wall.out(s[inside]))
    step, got = int(round(.4 / FINE)), []
    if not shots:
        return got, face, back
    for out in planes(face, back):
        level, _ = laid(wall, shots, s, y, out)
        known = np.isfinite(level)
        enough = known[:, :, inside].mean(2) > .25
        if not enough.any():
            continue
        row = np.where(enough, mean(np.where(known, level, np.nan)[:, :, inside], 2), np.nan)     # V, Y
        line = np.nan_to_num(mean(row, 0)) * np.sqrt(np.minimum(enough.sum(0), 4) / 4)
        line = np.abs(line)
        best = (-1,)
        for i in np.flatnonzero(np.abs(y - y0) <= .7):
            lo, hi = i - int(1. / FINE), i - int(.65 / FINE)
            if lo < 0:
                continue
            j = lo + int(line[lo:hi].argmax())
            score = min(line[i], 2 * line[j]) + line[j] - .02 * abs(y[i] - y0)
            best = max(best, (score, i, j))
        if best[0] < 0:
            continue
        _, i, j = best
        there = 0
        for r in (i, j):
            sign = np.sign(mean(row[:, r]))
            p = sign * level[:, r - 2:r + 3]
            p = np.nanmax(np.where(np.isfinite(p), p, np.nan), 1)
            n = np.isfinite(p).sum(0)
            m = np.where(n >= 2, mean(p, 0), np.nan)
            there = there + m
        known = np.isfinite(there)
        c = np.r_[0, np.cumsum(np.where(known, there, 0))]
        k = np.r_[0, np.cumsum(known)]
        a = np.arange(step, len(s) - step)
        with np.errstate(all='ignore'):
            right = np.where(k[a + step] - k[a] > step / 2, (c[a + step] - c[a]) / (k[a + step] - k[a]), np.nan)
            left = np.where(k[a] - k[a - step] > step / 2, (c[a] - c[a - step]) / (k[a] - k[a - step]), np.nan)
        jump = right - left
        L, R = np.where(np.abs(s[a] - s0) < 1, jump, np.nan), np.where(np.abs(s[a] - s1) < 1, -jump, np.nan)
        l, r = (int(np.nanargmax(q)) if np.isfinite(q).any() else None for q in (L, R))
        got.append((y[i], y[j], s[a[l]] if l is not None else None, s[a[r]] if r is not None else None, out,
                    best[0], L[l] if l is not None else 0., R[r] if r is not None else 0.))
    return got, face, back


def slanted(wall, shots, low, high, s0, s1, out):
    """The stair between two floors: (along at its foot, along at its head, how clearly it is seen). Off its own plane the views do
    not agree, so a window's upright sides do not add up."""
    s, y = np.arange(s0, s1, FINE), np.arange(high - .15, low + .9, -FINE)
    if len(y) < 20 or len(s) < 40 or not shots:
        return None
    _, up = laid(wall, shots, s, y, out)
    many = np.isfinite(up).sum(0)
    line = np.where(many >= 2, np.nan_to_num(mean(up, 0)), 0)
    t = (y - low) / (high - low)
    best = (0, None, None)
    ends = np.arange(s0 + .3, s1 - .3, .06)
    for foot in ends:
        for run in np.r_[np.arange(-2.2, -.5, .1), np.arange(.6, 2.3, .1)]:
            head = foot + run
            if not s0 + .2 < head < s1 - .2:
                continue
            i = np.clip(((foot + t * run - s0) / FINE).astype(int), 0, len(s) - 1)
            v = line[np.arange(len(y)), i]
            score = abs(v.mean()) * (v != 0).mean()
            best = max(best, (score, foot, head))
    return best


def ladder(wall, shots, low, high, places, clear, outs):
    """The upright ladder over the top floor: (how clearly it is seen, along, out). Two fine upright lines 40 to 50 cm apart. A window has
    such lines too, so each of `places` counts as much as it is `clear` of glass."""
    s, y, best = np.arange(places[0] - .4, places[-1] + .4, FINE), np.arange(high, low, -FINE), (0, None, None)
    if len(y) < 20 or not shots:
        return best
    for out in outs:
        _, up = laid(wall, shots, s, y, out)
        many = np.isfinite(up).sum(0)
        line = np.where(many >= 2, np.nan_to_num(mean(up, 0)), np.nan)
        line = np.where(np.isfinite(line).mean(0) > .3, mean(line, 0), 0)
        for gap in (20, 22, 24):
            a, b, mid = line[:-gap], line[gap:], s[:-gap] + gap * FINE / 2
            pair = np.where(a * b > 0, np.minimum(abs(a), abs(b)), 0) * np.interp(mid, places, clear)
            i = int(pair.argmax())
            best = max(best, (float(pair[i]), float(mid[i]), float(out)))
    return best


POST = .5           # metres between balusters. Real ones stand 12 cm apart, which 10 cm cells cannot hold. At cells of 20 cm a row of these is
                    # still half open (.56, of 40 cm .45, of 30 cm .27), at 40 cm nearly closed (.14, 0, 0), at 80 cm closed whatever the spacing
RUNG = .4           # metres between rungs, real ones 30 cm: closer, a ladder of 10 cm cells closes the railing it stands behind
SEEN = {'ends': .5, 'stair': .07, 'ladder': .1}     # how clear a thing must be in the views to count as seen


def escapes(walls, shots, nets, foot):
    """The fire escapes of a front, over all its masses: platforms that stand over one another are one. Each is a list of platforms,
    top first: dict(y, rail, s0, s1, out, seen, mass). `foot`: the height of the front's foot."""
    found = []
    for i, (wall, mine, net) in enumerate(zip(walls, shots, nets)):
        for floor, a, b in net.get('escape', {}).get('bands', ()):
            (s0, s1), _ = wall.at(np.array([a, b]) * CELL)
            s0, s1, y0 = min(s0, s1), max(s0, s1), wall.y[1] - floor * CELL
            if y0 < foot + GROUND or s1 - s0 < WIDE * CELL * .8:        # wide only round a corner
                continue
            net['escape']['stands'] = True
            tries, face, back = place(wall, mine, s0, s1, y0)
            found.append(dict(y=y0, s0=s0, s1=s1, mass=i, tries=tries, face=face, back=back, size=b - a))
    groups = []
    for f in sorted(found, key=lambda f: -f['y']):
        for g in groups:
            if min(f['s1'], g[0]['s1']) - max(f['s0'], g[0]['s0']) > .5 * min(f['s1'] - f['s0'], g[0]['s1'] - g[0]['s0']):
                g.append(f)
                break
        else:
            groups.append([f])
    got = []
    for g in groups:
        clear = lambda t: max(t[6], 0) + max(t[7], 0)
        done = []
        for f in g:
            # the ends of all its floors together say how far out an escape stands
            def worth(t):
                return clear(t) + sum(max([clear(u) for u in o['tries'] if abs(u[4] - t[4]) < .06], default=0) for o in g if o is not f)
            if f['tries']:
                t = max(f['tries'], key=worth)
                ends = [e if c > .3 and e is not None and abs(e - n) < .45 else n for e, c, n in ((t[2], t[6], f['s0']), (t[3], t[7], f['s1']))]
                p = dict(y=t[0], rail=t[1] - t[0], s0=ends[0], s1=ends[1], out=t[4], seen=clear(t) >= SEEN['ends'], clear=round(float(clear(t)), 2))
            else:
                p = dict(y=f['y'], rail=.85, s0=f['s0'], s1=f['s1'], out=max(f['face'] + .2, f['back'] + .9), seen=False, clear=0.)
            p.update(mass=f['mass'], size=f['size'], back=f['back'])
            twin = next((q for q in done if abs(q['y'] - p['y']) < 1.6), None)      # one platform at the seam of two masses
            if twin is None:
                done.append(p)
            elif p['clear'] > twin['clear']:
                done[done.index(twin)] = p
        got.append(done)
    return got


def draw(group, walls, shots, answers, post=POST):
    """The bars of one escape. `walls`, `shots`, `answers`: of every mass of the front."""
    bars, top = [], max(w.y[1] for w in walls)

    def bar(a, b, part, guessed):
        bars.append([*a, *b, PARTS.index(part), float(guessed)])

    def face(s, y):
        w = next((w for w in walls if w.y[0] <= y < w.y[1]), walls[-1])
        return float(w.out([s])[0])

    for n, p in enumerate(group):
        y, up, s0, s1, out = p['y'], p['y'] + p['rail'], p['s0'], p['s1'], p['out']
        g = not p['seen']
        bar((s0, y, out), (s1, y, out), 'floor', g)
        bar((s0, up, out), (s1, up, out), 'rail', g)
        for s in np.arange(s0, s1 + .01, 2 * CELL):         # open slats, from the wall to the edge
            bar((s, y, face(s, y) - CELL), (s, y, out), 'floor', True)
        bar((s0, y, (out + face((s0 + s1) / 2, y)) / 2), (s1, y, (out + face((s0 + s1) / 2, y)) / 2), 'floor', True)
        many = max(1, round((s1 - s0) / post))
        for s in np.linspace(s0, s1, many + 1):
            bar((s, y, out), (s, up, out), 'baluster', g)
        for s in (s0, s1):
            w = face(s, up)
            bar((s, up, w - CELL), (s, up, out), 'rail', g)
            for d in np.arange(out - post, w + .15, -post):
                bar((s, y, d), (s, up, d), 'baluster', g)
        many = max(1, round((s1 - s0 - .6) / 1.8))
        for s in np.linspace(s0 + .3, s1 - .3, many + 1):
            drop = y - min(.7, .3 + .4 * (out - face(s, y)))
            bar((s, y, out - .2), (s, drop, face(s, drop) - CELL), 'bracket', True)
    for high, low in zip(group, group[1:]):
        if not 2. < high['y'] - low['y'] < 5.5:
            continue
        s0, s1 = max(high['s0'], low['s0']), min(high['s1'], low['s1'])
        best, at = (0, None, None), None
        for i in {high['mass'], low['mass']}:
            for off in (.2, .4, .6):
                t = slanted(walls[i], shots[i], low['y'], high['y'], s0, s1, high['out'] - off)
                if t and t[0] > best[0]:
                    best, at = t, off
        seen = best[0] >= SEEN['stair']
        if not seen:
            run = min(1.4, s1 - s0 - .8)
            if run < .5:
                continue
            best = (0, (s0 + s1 - run) / 2, (s0 + s1 + run) / 2)
        _, a, b = best
        d1 = min(high['out'], low['out']) - 2 * CELL
        for d in (d1, d1 - .4):
            bar((a, low['y'], d), (b, high['y'], d), 'stair', not seen)
        t = 1 - .8 / (high['y'] - low['y'])             # its handrail, as far as the floor over it
        bar((a, low['y'] + .8, d1), (a + t * (b - a), high['y'], d1), 'stair', not seen)
        for t in np.arange(.3, high['y'] - low['y'] - .1, RUNG) / (high['y'] - low['y']):
            q = (a + t * (b - a), low['y'] + t * (high['y'] - low['y']))
            bar((*q, d1), (*q, d1 - .4), 'stair', not seen)
    p = group[0]
    w, net = walls[p['mass']], answers[p['mass']]
    if 1.5 < top - p['y'] < 7:
        i = np.arange(p['s0'] + .1, p['s1'] - .1, CELL)
        cols = np.searchsorted(w.at((np.arange(net['kind'].shape[1]) + .5) * CELL)[0], i).clip(0, net['kind'].shape[1] - 1)
        rows = slice(0, max(1, int((w.y[1] - p['y'] - 1) / CELL)))
        pane = np.isin(net['kind'][rows][:, cols], [K['glass'], K['frame']]).mean(0)
        pane = np.convolve(np.pad(pane, 2, mode='edge'), np.ones(5) / 5, 'valid')
        proud = np.maximum(net['out'][rows][:, cols], 0).max(0) * CELL
        planes_ = [d for d in np.arange(p['out'] - 1., p['out'] + .05, .1) if d > p['back'] + .25]
        best = ladder(w, shots[p['mass']], p['y'] + p['rail'] + .2, w.y[1] - .2, i, np.clip(1 - 2 * pane, 0, 1) * np.where(np.minimum(i - p['s0'], p['s1'] - i) < .9, 1, .6), planes_)   # it passes the floor at an end
        seen = best[0] >= SEEN['ladder']
        # too faint to say, it is guessed where it is likeliest, and with nothing at all beside the windows
        s = best[1] if best[0] >= SEEN['ladder'] / 3 else float(i[int(np.argmin(pane + .01 * np.abs(i - i.mean())))])
        j = int(np.abs(i - s).argmin())
        out = min(max(face(s, p['y'] + 1.5) + .3, w.out([s])[0] + proud[max(j - 3, 0):j + 4].max() + .15), max(p['out'], w.out([s])[0] + .3))
        for e in (s - .2, s + .2):
            bar((e, p['y'], out), (e, top + .8, out), 'ladder', not seen)
            bar((e, top + .8, out), (e, top + .8, out - .5), 'ladder', True)
            bar((e, top + .8, out - .5), (e, top - .1, out - .5), 'ladder', True)
            for y in np.arange(p['y'] + 1.2, top, 1.5):
                bar((e, y, face(e, min(y, top - .1)) - CELL), (e, y, out), 'ladder', True)
        for y in np.arange(p['y'] + .3, top + .7, RUNG):
            bar((s - .2, y, out), (s + .2, y, out), 'ladder', not seen)
        # the ladder fills the railing it passes: no balusters of the same platform beside it
        bars = [q for q in bars if not (q[6] == PARTS.index('baluster') and q[1] == p['y'] and q[2] > p['out'] - .05
                                        and abs(q[0] - s) < .45 and p['s0'] + .05 < q[0] < p['s1'] - .05)]
    return np.array(bars, np.float32)


def paint_of(group, wall, shots, kind, colour):
    """The iron's own colour: that of the level lines of its floor and rail, in the light each view has on the walls and trim whose
    paint is known."""
    s = np.arange(group['s0'] + .2, group['s1'] - .2, FINE)
    y = np.array([group['y'], group['y'] + group['rail']])
    known = np.isin(kind, [K['wall'], K['trim']])
    got = []
    for eye, rgb, good in shots:
        line, ok = lay(wall, eye, rgb, good, s, y, group['out'])
        h, w = kind.shape
        base = known & good.reshape(h, PX, w, PX).all((1, 3))
        if ok.mean() < .3 or base.sum() < 100:
            continue
        light = cv2.resize(rgb, (w, h), interpolation=cv2.INTER_AREA)[base].astype(float)
        light = np.percentile(np.maximum(light / 255, .02) ** 2.2 / np.maximum(colour[base].astype(float), .01), 70, axis=0)    # much of a front stands in shade
        got.append(np.median((line[ok] / 255.) ** 2.2, 0) / light)
    if not got:
        return np.array([.12, .12, .12])
    c = np.median(got, 0)
    return np.clip(c.mean() + .5 * (c - c.mean()), .02, .85)        # a line two pixels wide carries some of what is behind it


SIDES = [(0, 0, 0), (1, 0, 0), (-1, 0, 0), (0, 1, 0), (0, -1, 0), (0, 0, 1), (0, 0, -1)]


def cells_of(bars, origin, along, wall=frozenset()):
    """World cells of the bars, each bar a chain of cells that touch by their faces, and which are guessed: what one bar shows and
    another guesses is shown. A cell of `wall` stays the wall's. A bracket stops one cell short of the wall: the baker sends a load down
    the shortest way, so brackets that touch would carry the whole escape on four cells of the wall, and break it."""
    along = np.asarray(along, float) / np.linalg.norm(along)
    out = np.array([-along[1], along[0]])
    got = {}
    for s0, y0, d0, s1, y1, d1, part, guessed in np.asarray(bars, float):
        n = max(2, int(np.ceil(np.linalg.norm([s1 - s0, y1 - y0, d1 - d0]) / .02)) + 1)
        t = np.linspace(0, 1, n)[:, None]
        q = np.array([s0, y0, d0]) + t * np.array([s1 - s0, y1 - y0, d1 - d0])
        ground = np.asarray(origin) + q[:, :1] * along + q[:, 2:] * out
        c = np.floor(np.c_[ground[:, 0], q[:, 1], ground[:, 1]] * 10 + 1e-9).astype(int)
        last = c[0]
        chain = [tuple(last)]
        for p in c[1:]:
            for axis in (0, 2, 1):              # a step over a corner goes round it
                if p[axis] != last[axis]:
                    last = last.copy()
                    last[axis] = p[axis]
                    chain.append(tuple(last))
        for p in chain:
            if part == PARTS.index('bracket') and any((p[0] + x, p[1] + y, p[2] + z) in wall for x, y, z in SIDES):
                break
            if p not in wall:
                got[p] = got.get(p, True) and guessed > 0
    return np.array(list(got), np.int32).reshape(-1, 3), np.array(list(got.values()), bool)


def front(survey, ids, seen, nets, answers):
    """Every escape of one front, written into the answers of its masses as `bars` and `iron`. `seen`: the sheet and its mask for each
    mass with bands. `answers` carry the final paints."""
    walls = [Wall(survey['masses'][i]) for i in ids]
    shots = [views(w, *q) if q else [] for w, q in zip(walls, seen)]
    groups = escapes(walls, shots, nets, survey['ground'])
    for wall, net in zip(walls, nets):
        for row, a, b in net.get('escape', {}).get('seams', ()):
            (s0, s1), _ = wall.at(np.array([a, b]) * CELL)
            near = [p for g in groups for p in g if -.6 < wall.y[1] - row * CELL - p['y'] < 1.4]
            if any(min(p['s1'], max(s0, s1)) - max(p['s0'], min(s0, s1)) > .5 * abs(s1 - s0) for p in near):
                net['escape']['stands'] = True
    for answer, net in zip(answers, nets):
        if net.get('escape', {}).get('stands'):      # no iron is taken out that is not drawn again
            mend(answer, net)
    for g in groups:
        bars = draw(g, walls, shots, answers)
        p = max(g, key=lambda p: p['clear'])
        a = answers[p['mass']]
        a['bars'] = np.concatenate([a['bars'], bars]) if 'bars' in a else bars
        a.setdefault('iron', paint_of(p, walls[p['mass']], shots[p['mass']], a['kind'], a['colour']).astype(np.float16))
        print('  escape of', len(g), 'platforms:', *(f"{p['y'] - survey['ground']:.1f} m up, {p['s1'] - p['s0']:.1f} m long" + ('' if p['seen'] else ' (guessed)') for p in g), flush=True)
    return groups
