"""An answer made of whole shapes: what a net says cell by cell, said again with straight edges, one colour and one depth a shape.

The wall is painted the way a label script paints it: one ground, then rectangles over or under what is there. Every cell that
differs from the answer costs (its kind 1, its colour and depth less), and so does every shape; a rectangle goes on
the wall when it saves more than it costs. Nothing here knows what a window is: a ring of trim is a rectangle of trim under one of
glass because that is the cheap way to say it. COST holds the prices. `worth` is the
score they were chosen by.

    shapes.py ANSWER.npz OUT.npz        # kind, out and colour of one wall in, the same out"""
import sys

import numpy as np

from sheets import KINDS, agree, drawn, oklab, parts, tidy

# shape: cells a rectangle must save. colour: what a plainly wrong colour costs beside a wrong kind, and `near` how far off in
# OKLab is plainly wrong. depth: the same for FAR cells of depth. same: shapes of one kind closer than this share their colour
COST = {'shape': 9., 'colour': .4, 'near': .12, 'depth': .3, 'same': .05}
FAR = 3
SURE = 20
TOP = 10 ** 6
EPS = 1e-3              # a cell a rectangle gains nothing on: of two equal ones the smaller wins


def linear(lab):
    """Back from OKLab, held to 0..1."""
    lms = (lab @ np.linalg.inv(np.array([[.2104542553, .7936177850, -.0040720468], [1.9779984951, -2.4285922050, .4505937099], [.0259040371, .7827717662, -.8086757660]])).T) ** 3
    return np.clip(lms @ np.linalg.inv(np.array([[.4122214708, .5363325363, .0514459929], [.2119034982, .6806995451, .1073969566], [.0883024619, .2817188376, .6299787005]])).T, 0, 1)


def paints(kind, lab, out, near, least=4):
    """The few (kind, colour, depth) this wall is painted with: its commonest, and each next one that is not close to one before."""
    x = np.c_[lab / near, out[..., None] / FAR].reshape(-1, 4) if lab.ndim == 2 else np.concatenate([lab / near, out[..., None] / FAR], -1).reshape(-1, 4)
    k, got = kind.ravel(), []
    for one in np.unique(k[k > 0]) if k.any() else [0]:
        p = x[k == one]
        bins, of, n = np.unique(np.round(p * 3), axis=0, return_inverse=True, return_counts=True)
        of = of.ravel()
        middle = np.stack([np.bincount(of, p[:, i]) for i in range(4)], 1) / n[:, None]
        lead = []
        for i in np.argsort(-n, kind='stable'):
            if not lead or np.abs(middle[i] - middle[lead]).max(1).min() > .8:
                lead.append(i)
        at = np.linalg.norm(p[:, None] - middle[lead], axis=-1).argmin(1)
        for i in range(len(lead)):
            if (at == i).sum() >= least or i == 0:
                got.append((one, *np.median(p[at == i], axis=0)))
    got = np.array(got)
    return got[:, 0].astype(np.uint8), got[:, 1:4] * near, got[:, 4] * FAR


def best(gain, price):
    """Rectangles of the greatest sum, none touching another, each worth more than `price`: (sum, y0, x0, y1, x1)."""
    ys, xs = np.nonzero(gain > 0)
    if not len(ys):
        return []
    top, left = ys.min(), xs.min()
    g = gain[top:ys.max() + 1, left:xs.max() + 1]
    down = np.vstack([np.zeros((1, g.shape[1])), g.cumsum(0)])
    rows, wide = [], g.shape[1]
    before, here = np.zeros((len(g), wide)), np.arange(wide)
    for y in range(len(g)):                         # all rectangles whose first row is y
        run = (down[y + 1:] - down[y]).cumsum(1)
        start = before[y:]
        start[:, 1:] = run[:, :-1]
        low = np.minimum.accumulate(start, 1)
        most = run - low
        if most.max() <= price:
            continue
        # for each last row the best end; more than one, so that windows side by side come in one go
        peak = most > price
        peak[:, :-1] &= most[:, :-1] >= most[:, 1:]
        peak[:, 1:] &= most[:, 1:] > most[:, :-1]
        b, x1 = peak.nonzero()
        x0 = np.maximum.accumulate(np.where(start[b] <= low[b], here, 0), 1)[np.arange(len(b)), x1] if len(b) < len(peak) else np.maximum.accumulate(np.where(start <= low, here, 0), 1)[b, x1]
        rows.append(np.stack([most[b, x1], np.full(len(b), y), x0, y + b + 1, x1 + 1], 1))
    if not rows:
        return []
    rows = np.concatenate(rows)
    rows = rows[np.argsort(-rows[:, 0], kind='stable')]
    got = []
    while len(rows) and len(got) < 40:
        r = rows[0]
        got.append((r[0], int(r[1]) + top, int(r[2]) + left, int(r[3]) + top, int(r[4]) + left))
        rows = rows[(rows[:, 1] >= r[3]) | (rows[:, 3] <= r[1]) | (rows[:, 2] >= r[4]) | (rows[:, 4] <= r[2])]
    return got


def cover(answer, cost=COST, cap=10 ** 9):
    """The shapes of an answer, from the ground up: the paints they may have and rows of (paint, y0, x0, y1, x1)."""
    kind, out = answer['kind'], answer['out'].astype(float)
    lab = oklab(answer['colour'])
    of = paints(kind, lab, out, cost['near'])
    if 'chance' in answer:          # of each kind, H, W, KINDS: a kind that nearly won costs little, one SURE times less likely costs 1
        p = np.maximum(answer['chance'].astype(np.float32), 1e-6)
        miss = np.minimum(np.log(p.max(-1, keepdims=True) / p) / np.log(SURE), 1)
    else:
        miss = np.arange(len(KINDS)) != kind[..., None]
    wrong = np.stack([miss[..., k] + cost['colour'] * np.minimum(np.linalg.norm(lab - c, axis=-1) / cost['near'], 1)
                      + cost['depth'] * np.minimum(np.abs(out - d) / FAR, 1) for k, c, d in zip(*of)]).astype(np.float32)
    h, w = kind.shape
    far = np.stack([(kind != k) & (kind > 0) for k in of[0]])
    wrong[:, kind == 0] = 0                 # nobody knows what is there: whatever lies there costs nothing
    ground = int(wrong.sum((1, 2)).argmin())
    # `deep`: how many shapes lie on one another at a cell. A new one goes on top, or under all that lies at `level` and above:
    # a ring round a pane is one rectangle slipped under it
    layers, now, deep, lost = [(ground, 0, 0, h, w)], wrong[ground].copy(), np.zeros((h, w), np.int16), far[ground].copy()
    offers = {(p, level): None for p in range(len(wrong)) for level in (1, 2, 3, TOP)}
    while len(layers) < cap:
        for (p, level), q in offers.items():
            if q is None:
                # a cell of the wrong kind before and after is left for a later shape to put right
                offers[p, level] = best(np.where((deep >= level) | (lost & far[p]), -EPS, now - wrong[p] - EPS), cost['shape']) if level == TOP or deep.max() >= level else []
        order = sorted(((*r, p, level) for (p, level), q in offers.items() for r in q), key=lambda r: -r[0])
        if not order:
            break
        taken, before = np.zeros((h, w), bool), now.copy()
        for gain, y0, x0, y1, x1, p, level in order:
            at = np.s_[y0:y1, x0:x1]
            if gain < .5 * order[0][0] or len(layers) >= cap:
                break
            if taken[at].any():
                continue
            taken[at] = True
            where = deep[at] < level
            now[at], lost[at] = np.where(where, wrong[p][at], now[at]), np.where(where, far[p][at], lost[at])
            layers.append((p, y0, x0, y1, x1, level))
        layers, deep = stack(layers, (h, w))
        worse = now > before + 1e-6
        for (p, level), q in offers.items():
            left = [r for r in q if not taken[r[1]:r[3], r[2]:r[4]].any()]
            # what is left is still worth the same; look again only when something is gone or may have come
            if len(left) < len(q) or (worse & (now > wrong[p])).any() or (not q and level != TOP):
                offers[p, level] = None
    return of, settle(layers, wrong, cost['shape'], (h, w))


def stack(layers, shape):
    """The shapes in the order they are painted, those just added (they carry the level they go under) put in their place."""
    deep, got = np.zeros(shape, np.int16), []
    old, new = [r for r in layers if len(r) == 5], [r for r in layers if len(r) == 6]
    rank = []
    for r in old:
        at = np.s_[r[1]:r[3], r[2]:r[4]]
        d = int(deep[at].max()) + 1 if got else 0
        got.append(r)
        rank.append(d)
        deep[at] = d
    for r in new:
        got.append(r[:5])
        rank.append(r[5] - .5)
    got = [got[i] for i in np.argsort(rank, kind='stable')]
    deep[:] = 0
    for r in got[1:]:
        at = np.s_[r[1]:r[3], r[2]:r[4]]
        deep[at] = deep[at].max() + 1
    return got, deep


def own(layers, shape):
    """Which shape a cell shows."""
    o = np.zeros(shape, np.int32)
    for n, (_, y0, x0, y1, x1) in enumerate(layers):
        o[y0:y1, x0:x1] = n
    return o


def settle(layers, wrong, price, shape, rounds=2):
    """Moves each side of each shape where that makes fewer cells wrong, and drops shapes that no longer pay."""
    at = np.arange(shape[0])[:, None], np.arange(shape[1])
    for _ in range(rounds):
        moved = False
        n = 1
        while n < len(layers):
            p, *box = layers[n]
            y0, x0, y1, x1 = box
            a, b, c, d = max(y0 - 2, 0), max(x0 - 2, 0), min(y1 + 2, shape[0]), min(x1 + 2, shape[1])
            near = np.s_[a:c, b:d]
            under, over = np.full((c - a, d - b), layers[0][0]), np.zeros((c - a, d - b), bool)
            for m, (q, t, l, u, r) in enumerate(layers):
                if m != n and t < c and u > a and l < d and r > b:
                    part = np.s_[max(t - a, 0):max(u - a, 0), max(l - b, 0):max(r - b, 0)]
                    if m < n:
                        under[part] = q
                    else:
                        over[part] = True
            save = np.take_along_axis(wrong[(slice(None), *near)], under[None], 0)[0] - wrong[p][near]
            save[over] = 0
            s = np.pad(save, ((1, 0), (1, 0))).cumsum(0).cumsum(1)
            worth = lambda t, l, u, r: s[u, r] - s[t, r] - s[u, l] + s[t, l]
            here = [y0 - a, x0 - b, y1 - a, x1 - b]
            got = worth(*here)
            for side in (0, 1, 2, 3) * 2:
                for step in (-2, -1, 1, 2):
                    q = here.copy()
                    q[side] += step
                    if 0 <= q[0] < q[2] <= c - a and 0 <= q[1] < q[3] <= d - b and worth(*q) > got + 1e-4:
                        here, got, moved = q, worth(*q), True
            if got < price:
                layers.pop(n)
                moved = True
                continue
            layers[n] = (p, here[0] + a, here[1] + b, here[2] + a, here[3] + b)
            n += 1
        if not moved:
            break
    return layers


def alike(colour, kinds, size, same, seen=None, close=0.):
    """Which shapes are one paint: each joins the larger one of its kind whose colour is nearest, if closer than `same`. Shade makes one
    paint lighter here and darker there, so lightness counts half. `seen`: a second colour of each shape, nan where there is none;
    two closer than `close` in it are one paint whatever `colour` says."""
    colour = colour * [.5, 1, 1]
    seen = np.full(colour.shape, np.nan) if seen is None else seen * [.5, 1, 1]
    group = np.arange(len(kinds))
    for k in np.unique(kinds):
        lead = []
        for n in sorted(np.nonzero(kinds == k)[0], key=lambda n: -size[n]):
            far = [np.linalg.norm(colour[n] - colour[m]) for m in lead]
            photo = [np.nan_to_num(np.linalg.norm(seen[n] - seen[m]), nan=np.inf) for m in lead]
            if lead and min(far) < same:
                group[n] = lead[int(np.argmin(far))]
            elif lead and min(photo) < close:
                group[n] = lead[int(np.argmin(photo))]
            else:
                lead.append(n)
    return group


def pieces(s):
    """The shape each cell of an answer made of shapes is in: touching cells of one kind, depth and colour. And how many."""
    import cv2
    key = np.unique(np.concatenate([s['kind'][..., None], s['out'][..., None], s['colour']], -1).reshape(-1, 5).astype(float), axis=0, return_inverse=True)[1].reshape(s['kind'].shape)
    of, n = np.zeros(key.shape, np.int32), 0
    for k in np.unique(key):
        c, o = cv2.connectedComponents((key == k).astype(np.uint8), connectivity=4)
        of[o > 0] = o[o > 0] + n - 1
        n += c - 1
    return of, n


def paint(answer, of, layers, same):
    """The answer drawn from its shapes. Each takes the middle colour and depth of the cells it shows; shapes of one kind whose colours are
    hard to tell apart are one paint, and take it from all their cells."""
    kinds = of[0][[p for p, *_ in layers]]
    owner = own(layers, answer['kind'].shape)
    lab, out = oklab(answer['colour']).reshape(-1, 3), answer['out'].ravel()
    order = np.argsort(owner.ravel(), kind='stable')
    size = np.bincount(owner.ravel(), minlength=len(layers))
    cells = np.split(order, np.cumsum(size)[:-1])
    right = [c[answer['kind'].ravel()[c] == k] if len(c) else c for c, k in zip(cells, kinds)]       # a shape's colour is that of the cells it is right about
    cells = [r if len(r) else c for r, c in zip(right, cells)]
    colour = np.array([np.median(lab[c], axis=0) if len(c) else np.zeros(3) for c in cells])
    depth = np.array([np.median(out[c]) if len(c) else 0 for c in cells])
    group = alike(colour, kinds, size, same)
    for g in np.unique(group):
        mine = np.nonzero(group == g)[0]
        colour[mine] = np.median(np.concatenate([lab[cells[n]] for n in mine]), axis=0) if size[mine].sum() else 0
    return {'kind': kinds[owner].astype(np.uint8), 'out': np.round(depth)[owner].astype(np.int8), 'colour': linear(colour)[owner].astype(np.float16)}


def shapes(answer, cost=COST, cap=10 ** 9, count=False):
    of, layers = cover(answer, cost, cap)
    got = paint(answer, of, layers, cost['same'])
    return (got, len(layers)) if count else got


def worth(answers, truths, cost):
    """What prices give over known walls: mean found, corners, speckle, dividers joined, false parts."""
    got = []
    for n in answers:
        s, many = shapes(answers[n], cost, count=True)
        t, p, a = tidy(s['kind'], s['colour']), parts(s, truths[n]), agree(s, truths[n])
        got.append((a['mean found'], drawn(s, truths[n]), a['colour off'], t['corners'] or np.nan, t['speckle'], p['joined'], p['missed'], p['false'], many))
    got = np.array(got, float)
    return dict(zip(('found', 'drawn', 'colour off', 'corners', 'speckle', 'joined', 'missed', 'false', 'shapes'), np.r_[np.nanmean(got[:, :5], 0), got[:, 5:].sum(0)].round(3).tolist()))


if __name__ == '__main__':
    with np.load(sys.argv[1]) as f:
        a = {k: f[k] for k in ('kind', 'out', 'colour')}
    s, n = shapes(a, count=True)
    np.savez_compressed(sys.argv[2], **s)
    print(n, 'shapes', 'before', tidy(a['kind'], a['colour']), 'after', tidy(s['kind'], s['colour']))
