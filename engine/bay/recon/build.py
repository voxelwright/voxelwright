"""Turns a parsed frontage into cells.

A frontage says what is there, in metres, and nothing about cells:

    {"origin": [x, z], "along": [ux, uz],            # plan frame: s runs along the street, d points out to it
     "colours": {"wall": [material, colour], ...},
     "masses": [{"y": [y0, y1], "front": [[s, d], ...], "wall": "wall", "thick": 0.3, "top": [[a, y], ...]?}],
     "marks":  [{"mass": 0, "face": 2 | "all", "a": [a0, a1], "y": [y0, y1], "kind": ..., "colour": ..., ...}]}

`front` is a polyline walked with the street on its right, seen from above; face k runs from point k to k + 1, and `a` is the distance
along that face (along the whole front for "all"). Marks are laid in order. Kinds: `band` stands `out` metres proud of
the wall; `paint` colours the wall's face; `cut` removes the wall and what stands on it; `fill` puts wall back; `window` cuts `deep` metres in and sets glass, a
sash and what is drawn behind it. `door` sets a leaf `deep` metres back at the end of a closed entry (below). Every mark keeps its `source` (seen, repeated, guessed) for the provenance table."""
import json
import sys

import numpy as np

import cells

REACH = 2.      # metres either side of a front that its marks may touch
SOURCES = {'seen': 1, 'repeated': 2, 'guessed': 3}
DOOR = {'frame': 'sash', 'side': 'wall', 'floor': 'wall', 'ceiling': 'wall'}    # colours a door may name, and what it takes when it does not


FINISHES = ('legacy', 'smooth', 'boards', 'brick')


def wall_finishes(spec, walls):
    """Match surveyed edges after the shell has been closed and wound clockwise.
    A mass can name one finish or one per front segment. Unmeasured closing walls stay smooth."""
    u = np.asarray(spec['along'], float)
    u = u / np.linalg.norm(u)
    frame = np.array([u, [-u[1], u[0]]])
    def key(low, ends):
        a, b = sorted(tuple(np.round(p, 5)) for p in ends)
        return low, a, b

    by_edge = {}
    for m in spec['masses']:
        points = (np.asarray(m['front']) @ frame + spec['origin']) * 10
        names = m.get('finish', 'smooth')
        if isinstance(names, str):
            names = [names] * (len(points) - 1)
        if not isinstance(names, list) or len(names) != len(points) - 1 or any(v not in FINISHES for v in names):
            raise ValueError('expected one wall finish or one per face from ' + ', '.join(FINISHES))
        for a, b, name in zip(points, points[1:], names):
            by_edge[key(int(cells.index(m['y'][0])), [a, b])] = FINISHES.index(name)
    return [by_edge.get(key(low, [[a, b], [c, d]]), 1) for a, b, c, d, low, _ in walls]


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
        s = (c[keep] - origin) @ along
        ends = [p[0] for p in points]
        self.between_ends = (s >= min(ends)) & (s < max(ends))


def door(mark, f, ys, put, colour, why, brace=None, wall_top=None, doorways=None):
    """An entry cut back to the leaf and closed on every side but the street's, so no cell of it opens on the void.

    `a` and `y` bound the leaf with its frame, `deep` is how far its face stands behind the wall's. `entry` [a0, a1] is the
    mouth of the recess on the wall's plane when it is wider than the leaf: its sides then run slanted from the mouth to the
    leaf, as shop entries do. `transom` [y0, y1] is the glass over the leaf, `leaves` 1 or 2, `fill` `glass` (with `panel`, the
    height of its solid foot, and `kick`, that of the metal plate on it), `solid` or `bars`. `handle` is `bar`, `left` or `right`.
    `inset`, for a leaf closing a recess that must stay clear: the handle sits in the leaf's face, and a solid leaf keeps
    its stiles and head in the frame's colour."""
    paint = {k: colour[mark.get(k, v)] for k, v in DOOR.items()}
    (a0, a1), deep = mark['a'], max(mark.get('deep', .1), 0)
    # measured from the door's own face throughout: deep in an entry another face of the front may be nearer
    u, v = f.p[mark['face']], f.p[mark['face'] + 1]
    t = (v - u) / np.linalg.norm(v - u)
    at = (f.xz + .5) / 10 - u
    along, d, sheet = at @ t, at @ np.array([-t[1], t[0]]), .1 * abs(t).sum()
    m0, m1 = mark.get('entry', mark['a'])
    m0, m1 = min(m0, a0), max(m1, a1)
    y0, y1 = ys[0], ys[-1] + 1
    over = mark.get('transom')
    head = int(round(over[1] * 10)) if over else y1
    top = max(head, int(round(mark.get('head', 0) * 10)))        # where the entry's ceiling is
    back = d < 0
    far = np.clip(-d / max(deep, .1), 0, 1)
    lo, hi = m0 + (a0 - m0) * far, m1 + (a1 - m1) * far
    inside = back & (along >= lo) & (along < hi)
    cells_of = lambda q: f.xz[q].tolist()
    if deep >= .1:
        # the entry's shell: its sides first, then the air inside them, then what closes it above and below
        wide = back & (d >= -deep - sheet) & (along >= lo - .15) & (along < hi + .15)
        put(cells_of(wide & ~inside), range(y0 - 1, top + 1), paint['side'], why)
        hall = inside & (d >= -deep)
        put(cells_of(hall), range(y0, top), 0, why)
        put(cells_of(hall), [y0 - 1], paint['floor'], why)
        put(cells_of(hall), [top], paint['ceiling'], why)
    q = back & (along >= a0) & (along < a1)
    put(cells_of((along >= m0) & (along < m1) & (d >= 0) & (d < REACH)), range(y0, top), 0, why)      # nothing proud of the wall stands in the way
    leaf = q & (d >= -deep - sheet) & (d < -deep)
    put(cells_of(q & (d < -deep - sheet)), range(y0, head), 0, why)
    if brace:
        # The vestibule carries the inner ends of the splayed sides.
        for side in [(along >= a0 - .3) & (along < a0), (along >= a1) & (along < a1 + .3)]:
            brace(cells_of(side & (d < -deep - .4) & (d >= -deep - 2)), range(y0 - 6, wall_top))
        brace(cells_of(inside & (d >= -deep - sheet)), range(y0 - 6, y0 - 1))
        outside = back & (d >= -deep - .35) & (d < -.2) & ((along < lo) | (along >= hi))
        brace(cells_of(outside & (along >= lo - .45) & (along < hi + .45)), range(y0 - 6, top + 1))
    if doorways is not None:
        # Reserve the path on both sides of the leaf, including the threshold.
        path = (along >= a0) & (along < a1) & (d < REACH)
        doorways.extend([x, z, y0, y1] for x, z in cells_of(path))
    if brace:
        # A post one sheet back from the mouth, within a jamb's thickness
        # of each splayed side. Keep the whole width of the leaf clear.
        posts = ((along >= m0) & (along < lo + .15)) | ((along < m1) & (along >= hi - .15))
        brace(cells_of(posts & ~q & (d < -sheet) & (d >= -min(deep, 2 * sheet))), range(y0, top))
        # Carry the back of the entry up to the next floor.
        brace(cells_of(leaf), range(top, wall_top))
    put(cells_of(leaf), [y0 - 1], paint['floor'], why)
    put(cells_of(leaf), range(y0, top), paint['frame'], why)
    kind, glass = mark.get('fill', 'glass'), colour[mark.get('glass', 'glass')] if mark.get('fill', 'glass') != 'solid' else None
    at, both = along[leaf], mark.get('leaves', 1) == 2
    mid = (a0 + a1) / 2
    stile = (at < a0 + .1) | (at >= a1 - .1) | (both & (abs(at - mid) <= .05))
    foot = y0 + max(int(round(mark.get('panel', .2) * 10)), 1)
    body = np.array(cells_of(leaf)).reshape(-1, 2)
    if kind == 'solid':
        panel, rows = (body[~stile], range(y0, y1 - 1)) if mark.get('inset') else (body, range(y0, y1))
        put(panel.tolist(), rows, colour[mark.get('leaf', mark.get('frame', 'sash'))], why)
    elif kind == 'bars':
        put(body.tolist(), range(y0, y1), colour[mark.get('behind', mark.get('glass', 'glass'))], why)
        step = np.floor((at - a0) * 10 + 1e-6).astype(int)
        put(body[stile | (step % 2 == 0)].tolist(), range(y0, y1), paint['frame'], why)
        put(body.tolist(), [y0, (y0 + y1) // 2, y1 - 1], paint['frame'], why)
    else:
        put(body[~stile].tolist(), range(foot, y1 - 1), glass, why)
        if mark.get('behind'):
            put(cells_of(q & (d >= -deep - .2 - sheet) & (d < -deep - .2)), range(y0, head), colour[mark['behind']], why)
    if mark.get('kick'):
        put(body[~stile].tolist(), range(y0, y0 + max(int(round(mark['kick'] * 10)), 1)), colour[mark.get('plate', 'handle')], why)
    if over:
        put(body[~((at < a0 + .1) | (at >= a1 - .1))].tolist(), range(max(int(round(over[0] * 10)), y1), head - 1), colour[mark.get('glass', 'glass')], why)
    if mark.get('handle'):
        # a cell that stands on the leaf: in front of it where the entry leaves room, in its face where it does not
        why = SOURCES.get(mark.get('handle_source'), why)
        reach = leaf if deep < .1 or mark.get('inset') else q & (d >= -deep) & (d < -deep + .1)
        h, where = along[reach], np.array(cells_of(reach)).reshape(-1, 2)
        hand, lift = mark['handle'], y0 + 10
        if hand == 'bar':
            put(where[(h >= a0 + .1) & (h < a1 - .1)].tolist(), [lift], colour[mark.get('metal', 'handle')], why)
        else:
            spots = [mid - .15, mid + .15] if both else [a0 + .15 if hand == 'left' else a1 - .15]
            for s in spots:
                if len(h):
                    put(where[abs(h - s) <= max(.05, abs(h - s).min() + 1e-6)].tolist(), [lift, lift + 1], colour[mark.get('metal', 'handle')], why)


def build(spec, *, framed=False, doorways=None, supports=None):
    """Cells, their kinds, and the source of each."""
    colour = {k: v[0] | v[1] << 8 for k, v in spec['colours'].items()}
    world, source = {}, {}

    def put(columns, ys, kind, why=1):
        for x, z in columns:
            for y in ys:
                world[x, y, z] = kind
                source[x, y, z] = why

    # A window clears two metres back and can cross another face's frame
    # at a bay. Fit its backing last. A later door or cut still wins.
    backing, clear = set(), set()

    def brace(columns, ys):
        for x, z in columns:
            for y in ys:
                backing.add((x, y, z))

    def opening(columns, ys, kind, why):
        put(columns, ys, kind, why)
        if framed and not kind and backing:
            backing.difference_update((x, y, z) for x, z in columns for y in ys)

    fronts = []
    for n, m in enumerate(spec['masses']):
        deepest = max((q.get('deep', 0) for q in spec['marks'] if q['kind'] == 'door' and q['mass'] == n), default=0)
        f = Front(m['front'], spec['origin'], spec['along'], max(REACH, deepest + .6))      # a leaf out of reach would leave its entry open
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
            if framed:
                # Extruding a band on a return can put it across the next
                # frontage. Mitre it at the ends of this mass.
                on &= f.between_ends
            put(pick(0, mark['out']), ys, colour[mark['colour']], why)
        elif kind == 'paint':
            put(pick(-f.sheet, 0), ys, colour[mark['colour']], why)
        elif kind == 'cut':
            opening(pick(-mark.get('deep', .4), REACH), ys, 0, why)
        elif kind == 'fill':
            put(pick(-mark['deep'], 0), ys, colour[mark['colour']], why)
        elif kind == 'window':
            deep, sheet = mark.get('deep', .1), f.sheet
            put(pick(-2, REACH), ys, 0, why)
            if framed:
                for x, z in pick(-deep, REACH):
                    clear.update((x, y, z) for y in ys)
            put(pick(-deep - sheet, -deep), ys, colour[mark.get('glass', 'glass')], why)
            if mark.get('behind'):
                put(pick(-deep - .2 - sheet, -deep - .2), ys, colour[mark['behind']], why)
            bars = [a0 + (a1 - a0) * v for v in mark.get('mullions', [])]
            if framed and ys:
                # Match the width of the sash exactly. The old, wider posts
                # projected into the clear pane on each side of a mullion.
                back = on & (f.d < -deep - sheet) & (f.d >= -deep - .2)
                posts = (along < a0 + .1) | (along >= a1 - .1)
                for bar in bars:
                    posts |= abs(along - bar) <= .05
                if mark.get('sash'):
                    brace(f.xz[back & posts].tolist(), ys)
                    brace(f.xz[back].tolist(), [ys[-1], ys[0]])
                if mark.get('behind') and mark['mass'] == 0:
                    brace(f.xz[on & (f.d < -deep - .2 - sheet) & (f.d > -.58)].tolist(), ys)
            if mark.get('sash'):
                frame = pick(-deep - sheet, -deep)
                a_of = dict(zip(map(tuple, f.xz.tolist()), along.tolist()))
                rails = {ys[0], ys[-1]} | {ys[0] + int(round((len(ys) - 1) * v)) for v in mark.get('rails', [])}
                for x, z in frame:
                    a = a_of[x, z]
                    upright = a < a0 + .1 or a >= a1 - .1 or any(abs(a - b) <= .05 for b in bars)
                    put([(x, z)], ys if upright else rails, colour[mark['sash']], why)
        elif kind == 'door':
            wall_top = int(cells.index(spec['masses'][mark['mass']]['y'][1]))
            door(mark, f, ys, opening, colour, why, brace if framed else None, wall_top, doorways)
        else:
            raise ValueError(f'unknown mark {kind}')
    for x, z, bottom, top in doorways or ():
        backing.difference_update((x, y, z) for y in range(bottom, top))
    base = min(int(cells.index(m['y'][0])) for m in spec['masses'])
    for cell in sorted(backing - clear):
        if not world.get(cell) and cell[1] >= base:
            if supports is not None:
                # Let the baker fit this only if nothing sees it, after
                # applying the openings, side walls and party-wall trim.
                supports.append([*cell, colour['wall']])
                continue
            world[cell] = colour['wall']
            source[cell] = SOURCES['guessed']
    c = np.array(list(world), np.int32)
    return c, np.array(list(world.values()), np.int32), np.array(list(source.values()), np.uint8)


if __name__ == '__main__':
    spec = json.load(open(sys.argv[1]))
    c, k, why = build(spec)
    rows = cells.runs(c, k)
    json.dump({'runs': rows.ravel().tolist(), 'box': [int(v) for v in np.r_[c.min(0), c.max(0) + 1]]}, open(sys.argv[2], 'w'))
    print(f'{int((k > 0).sum())} cells, {len(rows)} runs, lost {cells.lost(c, k, rows)}, sources {np.bincount(why).tolist()}')
