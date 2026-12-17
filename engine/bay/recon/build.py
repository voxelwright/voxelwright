"""Turns a parsed frontage into cells.

A frontage says what is there, in metres, and nothing about cells:

    {"origin": [x, z], "along": [ux, uz],            # plan frame: s runs along the street, d points out to it
     "colours": {"wall": [material, colour], ...},
     "masses": [{"y": [y0, y1], "front": [[s, d], ...], "wall": "wall", "thick": 0.3, "top": [[a, y], ...]?}],
     "marks":  [{"mass": 0, "face": 2 | "all", "a": [a0, a1], "y": [y0, y1], "kind": ..., "colour": ..., ...}]}

`front` is a polyline walked with the street on its right, seen from above; face k runs from point k to k + 1, and `a` is the distance
along that face (along the whole front for "all"). Marks are laid in order. Kinds: `band` stands `out` metres proud of
the wall; `paint` colours the wall's face; `cut` removes the wall and what stands on it; `fill` puts wall back; `window` cuts `deep` metres in and sets glass, a
sash and what is drawn behind it. Every mark keeps its `source` (seen, repeated, guessed) for the provenance table."""
import json
import sys

import numpy as np

import cells

REACH = 2.      # metres either side of a front that its marks may touch
SOURCES = {'seen': 1, 'repeated': 2, 'guessed': 3}


class Front:
    """Distance out from a polyline and distance along it, for every column of cells near it."""

    def __init__(self, points, origin, along, reach):
        along = np.asarray(along, float) / np.linalg.norm(along)
        out = np.array([-along[1], along[0]])
        self.p = np.asarray(origin) + np.outer([p[0] for p in points], along) + np.outer([p[1] for p in points], out)
        lo, hi = np.floor((self.p.min(0) - reach) * 10).astype(int), np.ceil((self.p.max(0) + reach) * 10).astype(int)
        x, z = np.meshgrid(np.arange(lo[0], hi[0]), np.arange(lo[1], hi[1]), indexing='ij')
        self.xz = np.c_[x.ravel(), z.ravel()]
        c = (self.xz + .5) / 10
        a, b = self.p[:-1], self.p[1:]
        self.length = np.linalg.norm(b - a, axis=1)
        self.start = np.r_[0, np.cumsum(self.length)]
        best = np.full(len(c), np.inf)
        self.face, self.a, self.d = np.zeros(len(c), int), np.zeros(len(c)), np.zeros(len(c))
        for k, (u, v) in enumerate(zip(a, b)):
            t = (v - u) / self.length[k]
            n = np.array([-t[1], t[0]])
            s = ((c - u) @ t)
            q = np.clip(s, 0, self.length[k])
            far = np.linalg.norm(c - u - np.outer(q, t), axis=1)
            side = (c - u) @ n
            # at a corner two faces are equally near: the one the column faces more squarely names its side
            nearer = (far < best - 1e-9) | ((abs(far - best) <= 1e-9) & (abs(side) > abs(self.d)))
            self.face[nearer], self.a[nearer] = k, q[nearer]
            self.d[nearer] = np.where(side[nearer] >= 0, far[nearer], -far[nearer])
            best = np.minimum(best, far)
        keep = best <= reach
        self.xz, self.face, self.a, self.d = self.xz[keep], self.face[keep], self.a[keep], self.d[keep]
        t = (b - a) / self.length[:, None]
        # the thickness at which a slanted sheet has no gap between face neighbours
        self.sheet = (.1 * abs(t).sum(1))[self.face]
        self.along = self.start[self.face] + self.a


def build(spec):
    """Cells, their kinds, and the source of each."""
    colour = {k: v[0] | v[1] << 8 for k, v in spec['colours'].items()}
    world, source = {}, {}

    def put(columns, ys, kind, why=1):
        for x, z in columns:
            for y in ys:
                world[x, y, z] = kind
                source[x, y, z] = why

    fronts = []
    for m in spec['masses']:
        f = Front(m['front'], spec['origin'], spec['along'], REACH)
        fronts.append(f)
        y0, y1 = (int(np.floor(v * 10 + 1e-9)) for v in m['y'])
        q = (f.d < 0) & (f.d >= -m.get('thick', .3))
        top = np.full(q.sum(), y1)
        if 'top' in m:
            top = np.floor(np.interp(f.along[q], *np.transpose(m['top'])) * 10).astype(int)
        for (x, z), t in zip(f.xz[q].tolist(), top.tolist()):
            put([(x, z)], range(y0, t), colour[m.get('wall', 'wall')], SOURCES[m.get('source', 'seen')])

    for mark in spec['marks']:
        f = fronts[mark['mass']]
        along, on = (f.along, np.ones(len(f.d), bool)) if mark['face'] == 'all' else (f.a, f.face == mark['face'])
        a0, a1 = mark.get('a', [-1, 1e9])
        on = on & (along >= a0) & (along < a1)
        ys = range(int(round(mark['y'][0] * 10)), int(round(mark['y'][1] * 10)))
        why, kind = SOURCES[mark.get('source', 'seen')], mark['kind']
        pick = lambda lo, hi: f.xz[on & (f.d >= lo) & (f.d < hi)].tolist()
        if kind == 'band':
            put(pick(0, mark['out']), ys, colour[mark['colour']], why)
        elif kind == 'paint':
            put(pick(-f.sheet, 0), ys, colour[mark['colour']], why)
        elif kind == 'cut':
            put(pick(-mark.get('deep', .4), REACH), ys, 0, why)
        elif kind == 'fill':
            put(pick(-mark['deep'], 0), ys, colour[mark['colour']], why)
        elif kind == 'window':
            deep, sheet = mark.get('deep', .1), f.sheet
            put(pick(-2, REACH), ys, 0, why)
            put(pick(-deep - sheet, -deep), ys, colour[mark.get('glass', 'glass')], why)
            if mark.get('behind'):
                put(pick(-deep - .2 - sheet, -deep - .2), ys, colour[mark['behind']], why)
            if mark.get('sash'):
                frame = pick(-deep - sheet, -deep)
                a_of = dict(zip(map(tuple, f.xz.tolist()), along.tolist()))
                bars = [a0 + (a1 - a0) * v for v in mark.get('mullions', [])]
                rails = {ys[0], ys[-1]} | {ys[0] + int(round((len(ys) - 1) * v)) for v in mark.get('rails', [])}
                for x, z in frame:
                    a = a_of[x, z]
                    upright = a < a0 + .1 or a >= a1 - .1 or any(abs(a - b) <= .05 for b in bars)
                    put([(x, z)], ys if upright else rails, colour[mark['sash']], why)
        else:
            raise ValueError(f'unknown mark {kind}')
    c = np.array(list(world), np.int32)
    return c, np.array(list(world.values()), np.int32), np.array(list(source.values()), np.uint8)


if __name__ == '__main__':
    spec = json.load(open(sys.argv[1]))
    c, k, why = build(spec)
    rows = cells.runs(c, k)
    json.dump({'runs': rows.ravel().tolist(), 'box': [int(v) for v in np.r_[c.min(0), c.max(0) + 1]]}, open(sys.argv[2], 'w'))
    print(f'{int((k > 0).sum())} cells, {len(rows)} runs, lost {cells.lost(c, k, rows)}, sources {np.bincount(why).tolist()}')
