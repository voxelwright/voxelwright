"""Sheets of real walls, cut from the photographs themselves, optionally with the answer a person gave (labels.py).

The strip, `seen` and `ray` are made as synth.py makes them, so a model cannot tell the two apart by how they were cut.
Cameras are those unroll.py settled for the front (ROOT/unrolled/ID/unrolled.json), or those in `--settled FOLDER/ID.json`.

A label is written along the outline its strips had. When the front was measured again since, `carry` moves the label to
today's outline, corner by corner. `--as-written` leaves it: look at both over a photograph before believing either.

    real.py settle ID FOLDER                 # cameras settled on today's outline, when unrolled.json has an older one
    real.py cut OUT ID-MASS ... [--settled FOLDER] [--as-written] [--labels FOLDER] [--mend]
    real.py cut OUT ID-MASS ... --unlabelled  # inputs only, with the drive and time of each view
    real.py blank OUT [ID ...]               # walls nobody has read, for a model to teach itself on: no answers in them
    real.py relief SHEET ...                 # how much of each sheet the survey reached
    real.py slip SHEET ...                   # views that lie off where the others put the wall, in cells
"""
import argparse
import json
import pathlib
import sys

import cv2
import numpy as np

HERE = pathlib.Path(__file__).resolve().parent
sys.path[:0] = [str(HERE), str(HERE.parent)]
import fronts  # noqa: E402
import labels  # noqa: E402
import unroll  # noqa: E402
import world  # noqa: E402
from sheets import ANSWER, KINDS, PX, save, wrong  # noqa: E402

CELL = .1
PARTY = 44              # cells: a party wall is 4 m, and may show the house next door
LEAST = .05             # a view that reaches less of the wall than this is left out
OUT, IN = 2.2, 2.2      # metres either side of the wall line where a return is taken for the wall's


class Wall(unroll.Strip):
    """A strip of a label's own size, PX pixels a cell. Its last column may lie a few centimetres past the wall's end."""

    def __init__(self, spec, mass, h, w):
        super().__init__(spec, mass, 0)
        self.h, self.w = h * PX, w * PX
        self.a = (np.arange(self.w) + .5) * CELL / PX
        self.y = self.y1 - (np.arange(self.h) + .5) * CELL / PX
        self.face = np.clip(np.searchsorted(self.start, self.a, side='right') - 1, 0, len(self.length) - 1)
        self.xz = self.p[self.face] + (self.a - self.start[self.face])[:, None] * self.t[self.face]


def carry(label, old, new):
    """A label whose shapes lie along an outline with corners `old`, moved to one with corners `new`."""
    if len(old) != len(new):
        raise ValueError('the outline has another number of corners: read the wall again')
    # A shape read past the wall's end keeps its size there: pressed onto the end it would be empty.
    to = lambda a: float(np.interp(a, old, new) + a - np.clip(a, old[0], old[-1]))
    moved = json.loads(json.dumps(label))
    for s in moved['shapes']:
        if 'box' in s:
            s['box'][0], s['box'][2] = to(s['box'][0]), to(s['box'][2])
        else:
            s['poly'] = [[to(a), y] for a, y in s['poly']]
    return moved


def wall_returns(wall, points, code):
    """LAS buildings (6), plus unclassified returns (1) supported by a vertical surface.
    This survey leaves buildings, wires and trees together in class 1. Keep neighbours
    beyond a strip's edges so a narrow strip can borrow evidence from the next storey."""
    lo, hi = wall.p.min(0) - IN - .5, wall.p.max(0) + OUT + .5
    near = ((points[:, 0] > lo[0]) & (points[:, 0] < hi[0]) & (points[:, 2] > lo[1]) & (points[:, 2] < hi[1])
            & (points[:, 1] > wall.y0 - 2) & (points[:, 1] < wall.y1 + 2))
    q, c = points[near], code[near]
    keep = c == 6
    keep[c == 1] = fronts.sheet(q[c == 1])
    return q[keep]


def survey(wall, h, w, points):
    """Relief: the middle of the returns in each cell, metres out of the wall line of the face they lie nearest."""
    q = points[(points[:, 1] > wall.y0) & (points[:, 1] < wall.y1)]
    lo, hi = wall.p.min(0) - OUT, wall.p.max(0) + OUT
    q = q[(q[:, [0, 2]] > lo).all(1) & (q[:, [0, 2]] < hi).all(1)]
    best, at, off = np.full(len(q), np.inf), np.zeros(len(q)), np.zeros(len(q))
    for k in range(len(wall.length)):
        v = q[:, [0, 2]] - wall.p[k]
        s, d = v @ wall.t[k], v @ wall.n[k]
        on = (s >= 0) & (s < wall.length[k]) & (d < OUT) & (d > -IN) & (abs(d) < best)
        best[on], at[on], off[on] = abs(d)[on], wall.start[k] + s[on], d[on]
    on = np.isfinite(best)
    c, r = (at[on] / CELL).astype(int), ((wall.y1 - q[on, 1]) / CELL).astype(int)
    out = np.full((h, w), np.nan, np.float16)
    ok = (r >= 0) & (r < h) & (c < w)
    cells, off = r[ok] * w + c[ok], off[on][ok]
    order = np.lexsort((off, cells))
    cells, off = cells[order], off[order]
    first = np.flatnonzero(np.r_[True, np.diff(cells) > 0]) if len(cells) else np.empty(0, int)
    last = np.r_[first[1:], len(cells)]
    for a, b in zip(first, last):
        out.flat[cells[a]] = np.median(off[a:b])
    return out


def settle(name):
    """Cameras moved until the views agree on today's outline, from the views unroll.py already picked."""
    spec = json.loads((world.ROOT / f'fronts/{name}.json').read_text())
    ids = json.loads((world.ROOT / f'unrolled/{name}/unrolled.json').read_text())['views']
    strips = [unroll.Strip(spec, k, 0) for k, m in enumerate(spec['masses']) if not m.get('slab')]
    panos = [cv2.imread(str(world.ROOT / f'orig/{i}.jpg')) for i in ids]
    now, report = unroll.agree(strips, unroll.cameras(), ids, panos)
    return {'views': ids, 'disagreement': report, 'cameras': {i: {'centre': c.tolist(), 'R': R.tolist()} for i, (c, R) in zip(ids, now)}}


def beside_labelled(name, index, labelled):
    """Whether a front touches one that has labels: its party walls may show that one."""
    at = {f['id']: f for f in index['fronts']}
    a = at[name]
    return any(at[q]['side'] == a['side'] and at[q]['street'][0] < a['street'][1] + 4 and at[q]['street'][1] > a['street'][0] - 4 for q in labelled if q != name)


def trim(s, n):
    """A sheet without the `n` columns at either end."""
    part = {'rgb': lambda q: q[:, :, n * PX:-n * PX], 'seen': lambda q: q[:, :, n * PX:-n * PX], 'ray': lambda q: q[:, :, n:-n], 'turn': lambda q: q[n:-n]}
    return {k: part.get(k, lambda q: q[:, n:-n])(q) for k, q in s.items()}


def reserved():
    """The photographs nothing that reconstructs, trains or tunes may read (ROOT/reserved.json: the held-out ones and the shots), as ids."""
    f = world.ROOT / 'reserved.json'
    if not f.exists():
        return frozenset()
    r = json.loads(f.read_text())
    return frozenset(r.get('reserved', ())).union(*r.get('shots', {}).values(), *(x for k in ('deciding', 'diagnostic') for x in
                                                                                  (r.get(k, {}).values() if isinstance(r.get(k), dict) else [r.get(k, [])])))


def sheet(name, mass, label, meta, panos, lidar, move=False):
    """One wall as sheets.py wants it."""
    held = reserved() & set(meta['views'])
    if held:
        raise ValueError(f'{name}-{mass}: views {sorted(held)} are reserved photographs')
    spec = json.loads((world.ROOT / f'fronts/{name}.json').read_text())
    if spec['masses'][mass].get('slab'):
        raise ValueError(f'{name}-{mass}: a slab is not a wall')
    if label is None:
        strip = unroll.Strip(spec, mass, 0)
        s = {}
        h, w = round((strip.y1 - strip.y0) / CELL), round(strip.start[-1] / CELL)
    else:
        s = labels.answer(label)
        h, w = s['kind'].shape
    g = Wall(spec, mass, h, w)
    if label is not None and (abs(g.start[-1] - label['length']) > .05 or abs(g.y1 - label['y'][1]) > .01):
        raise ValueError(f'{name}-{mass}: the label is for a wall {label["length"]} long under {label["y"][1]}, this one is {g.start[-1]:.3f} under {g.y1}')
    mid = np.arange(w) * PX + PX // 2
    rgb, seen, ray, ids = [], [], [], []
    for i in meta['views']:
        c, R = (np.array(meta['cameras'][i][k]) for k in ('centre', 'R'))
        sine, dist = g.seen(c)
        on = (sine >= unroll.SLANT) & (dist < unroll.FAR) & (g.a <= g.start[-1])
        if on.mean() < LEAST:
            continue
        if i not in panos:
            panos[i] = cv2.imread(str(world.ROOT / f'orig/{i}.jpg'))
        cut = g.cut(panos[i], c, R)[..., ::-1].copy()
        cut[:, ~on] = 0
        to = np.stack(np.broadcast_arrays(c[0] - g.xz[mid, 0], c[1] - (g.y1 - (np.arange(h)[:, None] + .5) * CELL), c[2] - g.xz[mid, 1]), -1)
        t, n = g.t[g.face[mid]], g.n[g.face[mid]]
        q = np.stack([to[..., 0] * t[:, 0] + to[..., 2] * t[:, 1], to[..., 1], to[..., 0] * n[:, 0] + to[..., 2] * n[:, 1]], -1)
        rgb.append(cut)
        seen.append(np.repeat(on[None], h * PX, 0))
        ray.append((q / np.linalg.norm(q, axis=-1, keepdims=True)).astype(np.float16))
        ids.append(i)
    if not ids:
        raise ValueError(f'{name}-{mass}: no view reaches the wall')
    points = wall_returns(g, *lidar)
    s = {'rgb': np.stack(rgb), 'seen': np.stack(seen), 'ray': np.stack(ray), 'relief': survey(g, h, w, points),
         'turn': g.face[mid].astype(np.int16), **s}
    if move:
        s, ids, notes = mend(s, ids)
        for line in notes:
            print(f'  {name}-{mass} {line}', flush=True)
    return s, ids


# Views that disagree about where the wall is. A view whose camera or settling is off puts a window elsewhere along the wall
# (clement-E01-1: three of six views 2 m off), and a model taught from pictures that disagree learns nothing from them.
Q = 4           # the pictures are compared at PX / Q pixels a cell
REACH = 40      # cells along the wall that a view may lie off: 4 m, past the period of a repeated facade (window to window 2 to 3 m)
RISE = 12       # cells up
NEAR = 2        # cells: a view this close to where the others put the wall is not slipped
GAIN = 8.       # evidence in z (the summed height of the peaks over each pair's correlation noise) a move must add over staying
RIVAL = 5.     # and over the best place more than NEAR cells away from it, else the place is a guess: a repeated facade
CONFIRM = 3     # views that, standing where the others put them, must back a shift for it to be applied; fewer: the view is left out
FEWEST = 3      # views a sheet keeps


def _features(s):
    """For each view: its edges as a flat picture (local contrast evened, PX/Q pixels a cell) and where it is read."""
    out, mask = [], []
    for rgb, seen in zip(s['rgb'], s['seen']):
        g = cv2.cvtColor(rgb, cv2.COLOR_RGB2GRAY).astype(np.float32)
        g = cv2.resize(g, (g.shape[1] // Q, g.shape[0] // Q), interpolation=cv2.INTER_AREA)
        m = cv2.resize(seen.astype(np.uint8) * 255, (g.shape[1], g.shape[0]), interpolation=cv2.INTER_AREA) >= 250
        m = cv2.erode((m & (g > 0)).astype(np.uint8), np.ones((5, 5), np.uint8)).astype(np.float32)
        g = cv2.GaussianBlur(g, (0, 0), 1.)
        e = np.hypot(cv2.Sobel(g, cv2.CV_32F, 1, 0), cv2.Sobel(g, cv2.CV_32F, 0, 1))
        near = cv2.blur(e * m, (15, 15)) / np.maximum(cv2.blur(m, (15, 15)), 1e-3)
        out.append((e / (near + 4.) * m).astype(np.float32))
        mask.append(m)
    return out, mask


def _fit(fa, ma, fb, mb, dx, dy):
    """Normalised correlation of two masked pictures, for every shift of the second by up to dx, dy pixels: [dy + sy, dx + sx] holds
    how well `fa[x]` matches `fb[x + s]` over what both read. -1 where they share too little."""
    from scipy.signal import fftconvolve
    h, w = fa.shape
    cross = lambda x, y: fftconvolve(x, y[::-1, ::-1], mode='full')[h - 1 - dy:h + dy, w - 1 - dx:w + dx][::-1, ::-1]
    n, sa, sb = cross(ma, mb), cross(fa, mb), cross(ma, fb)
    aa, bb, ab = cross(fa * fa, mb), cross(ma, fb * fb), cross(fa, fb)
    k = np.maximum(n, 1)
    c = (ab - sa * sb / k) / np.sqrt(np.maximum((aa - sa * sa / k) * (bb - sb * sb / k), 1e-9))
    c[n < max(.4 * min(ma.sum(), mb.sum()), 200)] = -1
    return c


def _reach(s):
    """How far, in pixels, views are searched along and up: `REACH` cells, but no more than half the wall, else two views that read
    different parts of a narrow wall are matched on nothing."""
    return min(REACH, s['rgb'].shape[2] // PX // 2) * PX // Q, min(RISE, s['rgb'].shape[1] // PX // 2) * PX // Q


def _surfaces(s):
    """For each pair of views, how likely each shift is, in z: the correlation less its mean, over its spread. {(i, j): table}, the
    table for (j, i) being the other way round."""
    f, m = _features(s)
    dx, dy = _reach(s)
    got = {}
    for i in range(len(f)):
        for j in range(i + 1, len(f)):
            c = _fit(f[i], m[i], f[j], m[j], dx, dy)
            ok = c > -1
            if ok.sum() < 50:
                continue
            z = np.where(ok, (c - c[ok].mean()) / max(c[ok].std(), 1e-6), 0)
            got[i, j], got[j, i] = z, z[::-1, ::-1]
    return got


def _place(z, off, dy, dx):
    """`z` read as a function of where view i stands: z[s] seen from a view standing `off` from the frame, shifted by it."""
    out = np.zeros_like(z)
    sy, sx = int(off[0]), int(off[1])
    a = z[max(-sy, 0):z.shape[0] - max(sy, 0), max(-sx, 0):z.shape[1] - max(sx, 0)]
    out[max(sy, 0):max(sy, 0) + a.shape[0], max(sx, 0):max(sx, 0) + a.shape[1]] = a
    return out


def _lidar(s, f, m):
    """How well each view's edges, as cut, match the steps of the survey's relief, where it reached (about one cell in thirty): a
    correlation, None where too few cells overlap. The survey is in the frame of the cut, so a view that lies off matches it less."""
    r = s['relief'].astype(np.float32)
    ok = np.isfinite(r) & np.isfinite(np.roll(r, 1, 0)) & np.isfinite(np.roll(r, 1, 1))
    step = np.hypot(*np.gradient(np.nan_to_num(r)))
    k = PX // Q
    step, ok = (cv2.resize(a.astype(np.float32), (a.shape[1] * k, a.shape[0] * k), interpolation=cv2.INTER_NEAREST) for a in (step, ok))
    got = []
    for fi, mi in zip(f, m):
        use = (mi > 0) & (ok > 0)
        a, b = fi[use], step[use]
        got.append(float(np.corrcoef(a, b)[0, 1]) if use.sum() >= 100 and a.std() > 0 and b.std() > 0 else None)
    return got


def slip(s):
    """How far each view of a sheet lies from where the others put the wall, as {views: [dict]} in cells, along the wall (`along`, to the
    right is +) and `up`. A view lies where the sum, over the other views, of how well their edges match it is highest; it starts
    where it was cut. A view moves only when that adds `GAIN` over staying, and `sure` says it also beats the best place
    farther than `NEAR` cells from it by `RIVAL`: facades repeat, and the next window over is a good match too. `friends`:
    the other views whose own match backs the place. `margin` is the win over that rival, `gain` the win over staying.
    Views that stay together, within `NEAR`, are a group; the largest group is where the wall is, if it holds a third of the views
    (`scattered` otherwise: nothing is said). With two groups of one size the survey decides, if it can; else nobody knows
    which is right: `undecided`."""
    v = len(s['rgb'])
    dx, dy = _reach(s)
    z = _surfaces(s)
    off = np.zeros((v, 2), int)
    for _ in range(8):
        moved = False
        for i in range(v):
            tot = sum((_place(z[i, j], off[j], dy, dx) for j in range(v) if (i, j) in z), np.zeros((2 * dy + 1, 2 * dx + 1)))
            k = np.unravel_index(tot.argmax(), tot.shape)
            new = np.array([k[0] - dy, k[1] - dx])
            here = tot[tuple(np.clip(off[i] + [dy, dx], 0, [2 * dy, 2 * dx]))]
            if tot[k] > here + 1 and (new != off[i]).any():
                off[i], moved = new, True
        if not moved:
            break
    cell = PX // Q
    near = lambda a, b: (abs(a - b) <= NEAR * cell).all()
    group = [[j for j in range(v) if near(off[i], off[j])] for i in range(v)]
    size = np.array([len(g) for g in group])
    first = int(size.argmax())
    if size.max() < max(2, -(-v // 3)):         # nobody agrees with enough others to be where the wall is: nothing is said
        return {'lidar': None, 'scattered': True, 'undecided': False, 'groups': len({tuple(g) for g in group}), 'views': [
            {'along': 0., 'up': 0., 'gain': 0., 'margin': 0., 'friends': [], 'sure': False} for _ in range(v)]}
    undecided = bool(sum(len(g) == size.max() and not set(g) & set(group[first]) for g in group))
    here = np.array([sum(not off[j].any() for j in g) for g in group])
    ref = off[int(np.lexsort((-here, -size))[0])]
    lidar = None
    if undecided and 'relief' in s:
        # Two groups of one size: the survey, which no photograph made, says which lies right.
        f, m = _features(s)
        a = [i for i in range(v) if near(off[i], ref)]
        c = _lidar(s, f, m)
        mean = lambda g: float(np.mean([c[i] for i in g if c[i] is not None] or [np.nan]))
        sa, sb = mean(a), mean([i for i in range(v) if i not in a])
        lidar = (round(sa, 3), round(sb, 3))
        if np.isfinite(sa) and np.isfinite(sb) and abs(sa - sb) > .03:
            undecided = False
            if sb > sa:
                ref = off[[i for i in range(v) if i not in a][0]]
    out = []
    for i in range(v):
        tot = sum((_place(z[i, j], off[j] - ref, dy, dx) for j in range(v) if j != i and (i, j) in z), np.zeros((2 * dy + 1, 2 * dx + 1)))
        o = off[i] - ref
        k = np.array(np.unravel_index(tot.argmax(), tot.shape)) - [dy, dx]
        ok = (np.abs(o) <= [dy, dx]).all()
        at = lambda a: tot[tuple(np.clip(a + [dy, dx], 0, [2 * dy, 2 * dx]))]
        far = tot.copy()
        far[max(k[0] + dy - NEAR * cell, 0):k[0] + dy + NEAR * cell + 1, max(k[1] + dx - NEAR * cell, 0):k[1] + dx + NEAR * cell + 1] = -1e9
        friends = [j for j in range(v) if j != i and (i, j) in z and
                   z[i, j][tuple(np.clip(o - (off[j] - ref) + [dy, dx], 0, [2 * dy, 2 * dx]))] >= 3 and near(off[j], ref)]
        out.append({'along': round(float(o[1]) / cell, 1), 'up': round(float(-o[0]) / cell, 1),
                    'gain': round(float(at(o) - at(np.zeros(2, int))), 1), 'margin': round(float(tot[tuple(np.clip(o + [dy, dx], 0, [2 * dy, 2 * dx]))] - far.max()), 1) if ok else 0.,
                    'friends': friends, 'sure': bool(ok and at(o) - at(np.zeros(2, int)) >= GAIN and at(o) - far.max() >= RIVAL)})
    return {'lidar': lidar, 'scattered': False, 'views': out, 'undecided': undecided, 'groups': int(len({tuple(g) for g in group}))}


def move(s, v, down, right):
    """View `v` of a sheet with its picture, reach and rays moved `down`, `right` pixels of the sheet (negative: up, left). Where
    the picture no longer reaches, the view does not read the wall."""
    for k, scale in (('rgb', 1), ('seen', 1), ('ray', PX)):
        a, d, r = s[k][v], round(down / scale), round(right / scale)
        got = np.zeros_like(a) if k != 'ray' else np.empty_like(a)
        if k == 'ray':
            got[:] = a[np.clip(np.arange(a.shape[0]) - d, 0, a.shape[0] - 1)][:, np.clip(np.arange(a.shape[1]) - r, 0, a.shape[1] - 1)]
        else:
            h, w = a.shape[:2]
            got[max(d, 0):h + min(d, 0), max(r, 0):w + min(r, 0)] = a[max(-d, 0):h - max(d, 0), max(-r, 0):w - max(r, 0)]
        s[k][v] = got
    return s


def mend(s, ids=None):
    """A sheet whose slipped views are put right, or left out. A view `slip` is sure of (and is not one of two equal groups) moves by the
    plain shift if `CONFIRM` views that stand where the others put them back it, else it is left out; one it is not sure of stays, and
    is only reported. A sheet keeps `FEWEST` views: below that, nothing is left out. The sheet and `ids` are returned moved, with a
    line for every view that is not where the others put the wall."""
    got = slip(s)
    v = len(s['rgb'])
    ids = list(range(v)) if ids is None else list(ids)
    left, notes = [], []
    for i, g in enumerate(got['views']):
        if max(abs(g['along']), abs(g['up'])) <= NEAR:
            continue
        what = f'{g["along"]:+.1f} along {g["up"]:+.1f} up, gain {g["gain"]}, margin {g["margin"]}, {len(g["friends"])} views back it'
        if got['undecided']:
            notes.append(f'{ids[i]}: {what}: two groups of one size, left')
        elif not g['sure']:
            notes.append(f'{ids[i]}: {what}: not sure, left')
        elif len(g['friends']) >= CONFIRM:
            s = move(s, i, -g['up'] * PX, g['along'] * PX)
            notes.append(f'{ids[i]}: {what}: moved')
        elif v - len(left) > FEWEST:
            left.append(i)
            notes.append(f'{ids[i]}: {what}: nothing confirms the shift, left out')
        else:
            notes.append(f'{ids[i]}: {what}: nothing confirms it, but the sheet has only {FEWEST} views, left')
    keep = [i for i in range(v) if i not in left]
    s = {k: (q[keep] if k in ('rgb', 'seen', 'ray') else q) for k, q in s.items()}
    return s, [ids[i] for i in keep], notes


def reached(s):
    """The share of cells with a return: of all, of known ones, and of those the answer puts more than a cell off the wall line."""
    got, sure = np.isfinite(s['relief']), s['sure'] > 0
    off = sure & (abs(s['out'].astype(int)) > 1)
    return got.mean(), got[sure].mean(), got[off].mean() if off.any() else float('nan'), int((got & off).sum())


def main():
    cv2.setNumThreads(2)
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest='what', required=True)
    q = sub.add_parser('settle')
    q.add_argument('id')
    q.add_argument('folder', type=pathlib.Path)
    q = sub.add_parser('cut')
    q.add_argument('out', type=pathlib.Path)
    q.add_argument('walls', nargs='+')
    q.add_argument('--unlabelled', action='store_true')
    q.add_argument('--settled', type=pathlib.Path)
    q.add_argument('--as-written', action='store_true')
    q.add_argument('--labels', type=pathlib.Path, default=world.ROOT / 'labels')
    q.add_argument('--mend', action='store_true', help='move or leave out views that surely lie off where the others put the wall (some moves are false alarms: look at them)')
    q = sub.add_parser('blank')
    q.add_argument('out', type=pathlib.Path)
    q.add_argument('ids', nargs='*')
    q = sub.add_parser('relief')
    q.add_argument('sheets', nargs='+')
    q = sub.add_parser('slip')
    q.add_argument('sheets', nargs='+')
    a = ap.parse_args()
    if a.what == 'settle':
        a.folder.mkdir(parents=True, exist_ok=True)
        got = settle(a.id)
        (a.folder / f'{a.id}.json').write_text(json.dumps(got))
        print(a.id, 'patches of two views lie', np.round(got['disagreement'], 3), 'm apart, before to after')
    elif a.what == 'cut':
        a.out.mkdir(parents=True, exist_ok=True)
        lidar, panos, before = world.lidar(), {}, None
        images = world.images() if a.unlabelled else None
        for q in a.walls:
            name, mass = q.split('-')
            panos = panos if name == before else {}
            before = name
            old = json.loads((world.ROOT / f'unrolled/{name}/unrolled.json').read_text())
            own = a.settled / f'{name}.json' if a.settled else None
            meta = json.loads(own.read_text()) if own and own.exists() else old
            label = None
            if not a.unlabelled:
                label = json.loads((a.labels / f'{q}.json').read_text())
                if not a.as_written:
                    front = unroll.Strip(json.loads((world.ROOT / f'fronts/{name}.json').read_text()), int(mass), 0)
                    label = carry(label, old['strips'][int(mass)]['start'], front.start)
            s, ids = sheet(name, int(mass), label, meta, panos, lidar, a.mend)
            faults = wrong(s, answer=not a.unlabelled)
            if faults:
                sys.exit(f'{q}: {"; ".join(faults)}')
            if a.unlabelled:
                drives = [{k: images[i][k] for k in ('id', 'sequence', 'captured_at')} for i in ids]
                (a.out / f'{q}.drives.json').write_text(json.dumps(drives))
                save(a.out / f'{q}.npz', s)
            else:
                np.savez_compressed(a.out / f'{q}.npz', **s)
            (a.out / f'{q}.views').write_text(' '.join(ids))
            if a.unlabelled:
                print(q, s['relief'].shape, len(ids), 'views, relief in {:.2f} of cells'.format(np.isfinite(s['relief']).mean()), flush=True)
                continue
            print(q, s['kind'].shape, len(ids), 'views, relief in {:.2f} of cells, {:.2f} of known, {:.2f} of those off the wall ({} cells)'.format(*reached(s)), flush=True)
    elif a.what == 'blank':
        a.out.mkdir(parents=True, exist_ok=True)
        lidar, index = world.lidar(), json.loads((world.ROOT / 'fronts/index.json').read_text())
        known = {p.name[:3] for p in (world.ROOT / 'labels').glob('[EW][0-9][0-9]-*.json')}
        for name in a.ids or [f['id'] for f in index['fronts']]:
            if name in known:
                continue
            spec, panos = json.loads((world.ROOT / f'fronts/{name}.json').read_text()), {}
            meta = json.loads((world.ROOT / f'unrolled/{name}/unrolled.json').read_text())
            for mass, m in enumerate(spec['masses']):
                if m.get('slab'):
                    continue
                front = unroll.Strip(spec, mass, 0)
                s, ids = sheet(name, mass, {'kind': 'unknown', 'y': list(m['y']), 'length': float(front.start[-1]), 'shapes': []}, meta, panos, lidar)
                s = {k: q for k, q in s.items() if k not in ANSWER}
                if beside_labelled(name, index, known):
                    s = trim(s, PARTY)
                faults = wrong(s, answer=False)
                if faults:
                    sys.exit(f'{name}-{mass}: {"; ".join(faults)}')
                save(a.out / f'{name}-{mass}.npz', s)
                (a.out / f'{name}-{mass}.views').write_text(' '.join(ids))
                print(f'{name}-{mass}', s['relief'].shape, len(ids), 'views', flush=True)
    elif a.what == 'slip':
        from sheets import load
        for p in a.sheets:
            got, ids = slip(load(p)), pathlib.Path(p).with_suffix('.views')
            ids = ids.read_text().split() if ids.exists() else range(len(got['views']))
            print(pathlib.Path(p).stem, f'{len(got["views"])} views, {got["groups"]} groups' + (', no group of views agrees' if got['scattered'] else '') + (f', undecided (survey {got["lidar"]})' if got['undecided'] else ''))
            for i, g in zip(ids, got['views']):
                if max(abs(g['along']), abs(g['up'])) > NEAR:
                    print(f'    {i}: {g["along"]:+.1f} along, {g["up"]:+.1f} up (cells), gain {g["gain"]}, margin {g["margin"]}, friends {len(g["friends"])}, {"SURE" if g["sure"] else "unsure"}')
    else:
        for p in a.sheets:
            with np.load(p) as f:
                if 'kind' not in f:
                    print(pathlib.Path(p).stem, '{:.3f} of cells'.format(np.isfinite(f['relief']).mean()))
                    continue
                s = {k: f[k] for k in ('relief', 'sure', 'out', 'kind')}
            print(pathlib.Path(p).stem, '{:.3f} of cells, {:.3f} of known, {:.3f} of those off the wall ({} cells)'.format(*reached(s)))
            for k, kind in enumerate(KINDS):
                on = s['kind'] == k
                if k and on.any():
                    print(f'    {kind}: {np.isfinite(s["relief"])[on].mean():.3f} of {on.sum()}')


if __name__ == '__main__':
    main()
