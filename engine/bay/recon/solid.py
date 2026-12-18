"""Close one street frontage against its survey ring. All horizontal masks use cell centres.

The front is in metres, the plan in world cells. Each mass describes one height
interval, with returns on either end. The roof and storey levels are absolute
metres. The baker seats the lowest slab on the actual terrain in each column.
"""
import argparse
import json
from pathlib import Path

import numpy as np
import shapely as sh

import build
import cells


def close(plan, front):
    """Join both returns to a cross-section of the footprint behind the measured face."""
    back = min(p[1] for p in front) - .4
    left, bottom, right, _ = plan.bounds
    rear = plan.intersection(sh.box(left - 1, bottom - 1, right + 1, back))
    if rear.geom_type != 'Polygon' or rear.is_empty:
        raise ValueError('need a single rear footprint behind the returns')
    cut = rear.intersection(sh.LineString([(left - 1, back), (right + 1, back)]))
    if cut.geom_type != 'LineString' or cut.is_empty:
        raise ValueError('ambiguous return join')
    a, _, b, _ = cut.bounds
    collar = sh.Polygon([*front, (b, back), (a, back)])
    if not collar.is_valid:
        raise ValueError('front must run from left to right in plan coordinates')
    return rear.union(collar)


def clear_columns(xyz, kinds, base):
    """Keep continuous ground-level air cuts clear of the baker's supports."""
    y = xyz[:, 1]
    air = xyz[(kinds == 0) & (y >= base) & (y < base + 32)]
    if not len(air):
        return []
    x, y, z = air.T
    x, y, z = air[np.lexsort((y, z, x))].T
    start = np.r_[0, 1 + np.flatnonzero((np.diff(x) != 0) | (np.diff(z) != 0) | (np.diff(y) != 1))]
    end = np.r_[start[1:], len(x)]
    keep = (y[start] == base) & (end - start >= 18)
    return np.column_stack((x[start], z[start], y[start], y[end - 1] + 1))[keep].tolist()


def solid(spec, outline, roof, floors, *, front=None):
    u = np.array(spec['along'], float)
    u /= np.linalg.norm(u)
    frame = np.array([u, [-u[1], u[0]]]).T
    origin = np.array(spec['origin'])
    ring = np.asarray(outline)[:, :2]
    plan = sh.Polygon((ring / 10 - origin) @ frame)
    if plan.is_empty or not plan.is_valid:
        raise ValueError('expected one simple survey ring')
    # Leave backing for deep recesses, sashes and blinds. The mark indices
    # refer to the original order, even if a parser emits upper masses first.
    backed = [dict(m, thick=max(.5, m.get('thick', .3))) for m in spec['masses']]
    # The ground-floor reader uses material 13 (foliage) for door hardware.
    # It cannot join a leaf of wood or glass. Keep the measured tint.
    colours = dict(spec['colours'])
    if 'handle' in colours and colours['handle'][0] == 13:
        colours['handle'] = [12, colours['handle'][1]]
    doorways, supports = [], []
    supplied = front is not None
    if not supplied:
        front = build.build({**spec, 'masses': backed, 'colours': colours}, framed=True,
                            doorways=doorways, supports=supports)
    front, kinds, sources = front
    masses = sorted(spec['masses'], key=lambda m: m['y'][0])
    base = cells.index(masses[0]['y'][0]).item()
    if supplied:
        doorways = clear_columns(front, kinds, base)
    top = cells.index(roof).item()
    levels = [base, *cells.index(floors).tolist(), top]
    if min(np.diff(levels)) < 24:
        raise ValueError('need ordered storeys at least 2.4 m high')
    lo = np.minimum(front[:, [0, 2]].min(0), ring.min(0)) - 1
    hi = np.maximum(front[:, [0, 2]].max(0), ring.max(0)) + 2
    x, z = np.meshgrid(*map(np.arange, lo, hi))
    s, d = (((np.stack([x, z], -1) + .5) / 10 - origin) @ frame).transpose(2, 0, 1)

    # One mask becomes x spans, extruded over [y0, y1) by the native baker.
    def spans(mask):
        iz, ix = np.nonzero(np.diff(mask, prepend=False, append=False, axis=1))
        return np.c_[ix[::2] + lo[0], ix[1::2] + lo[0], iz[::2] + lo[1]].tolist()

    guessed, walls = [], []

    def add(mask, y0, y1, kind):
        if y1 > y0:
            guessed.extend([a, b, int(y0), int(y1), w, kind] for a, b, w in spans(mask))

    wall, tint = spec['colours']['wall']
    slab = 7 | 6 << 8
    starts = [int(cells.index(m['y'][0])) for m in masses] + [top]
    if min(np.diff(starts)) <= 0:
        raise ValueError('need one frontage per height interval below the roof')
    # Survey coordinates can start well out in the street.
    face = max(p[1] for p in masses[0]['front'])
    boundary = sh.contains_xy(plan, s, d) & ~sh.contains_xy(plan.buffer(-.3), s, d)
    for m, y0, y1 in zip(masses, starts, starts[1:]):
        shell = close(plan, m['front'])
        # Keep the planes used to cut these cells. Walk clockwise so the
        # left normal of each edge faces out, including bay and turret facets.
        edge = np.asarray(shell.exterior.coords)
        if shell.exterior.is_ccw:
            edge = edge[::-1]
        world = (edge @ frame.T + origin) * 10
        for a, b in zip(world, world[1:]):
            if np.linalg.norm(b - a) >= 1:
                walls.append([*a, *b, int(y0), int(y1)])
        inside = sh.contains_xy(shell, s, d)
        inner = sh.contains_xy(shell.buffer(-.3), s, d)
        # Guessed rooms share a spine and have an opening in each cross-wall.
        mid = (shell.bounds[0] + shell.bounds[2]) / 2
        cross = (np.abs((d + 3) % 6 - 3) < .1) & (d < -3) & (np.abs(s - mid) > 1.4)
        spine = (np.abs(s - mid) < .1) & (d < -3) & (np.abs((d + 3) % 6 - 3) > 1)
        add(inner & (cross | spine), y0, y1, 7 | 3 << 8)
        for level in levels[:-1]:
            if y0 <= level < y1:
                add(inside, level, level + 2, slab)
        if y1 == top:
            add(inside, top - 3, top - 1, slab)
            add(inside, top - 1, top, 14 | 8 << 8)

        # Slabs end inside the shell. Its plain finish wraps the rim of
        # every floor, including any overlap at the survey boundary.
        add(inside & (~inner | (boundary & (d < 0))), y0, y1, wall | tint << 8)
        if y0 == base:
            add(inner & (abs(d - face + 2.4) < .16) & (abs((s + 1.5) % 3 - 1.5) < .16), y0, y1, 7 | 3 << 8)
        if y0 != base:
            add(inner & (d > face - 3.5), y0, y0 + 3, slab)

    # The measured front wins, including its cuts through the guessed shell.
    # Equal paint can cross a change of provenance. Split there too, so
    # a room-side guess can be distinguished after the runs are sorted.
    coded = kinds.astype(np.int32) | ((sources == build.SOURCES['guessed']).astype(np.int32) << 16)
    runs = cells.runs(front, coded)
    guesses = np.flatnonzero(runs[:, 4] >> 16)
    runs[:, 4] &= 65535
    return dict(lot=[*ring.min(0).tolist(), *ring.max(0).tolist()], base=base,
                plan=spans(sh.contains_xy(plan, s, d)), guessed=guessed, walls=walls, doorways=doorways, supports=supports,
                wallFinishes=build.wall_finishes(spec, walls),
                runs=runs.ravel().tolist(), frontGuesses=guesses.tolist(),
                frontSources=np.bincount(sources).tolist(), levels=levels)


def in_game(data, sea_metres):
    """Convert every absolute survey height once, after folding and before packing."""
    sea = int(cells.index(sea_metres))
    data['base'] -= sea
    data['levels'] = [y - sea for y in data['levels']]
    for key, columns in [('walls', (4, 5)), ('doorways', (2, 3)), ('supports', (1,)), ('guessed', (2, 3))]:
        for row in data[key]:
            for i in columns:
                row[i] -= sea
    for i in range(2, len(data['runs']), 5):
        data['runs'][i] -= sea
    return data


if __name__ == '__main__':
    import sys
    sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
    import bake

    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('front', type=Path)
    parser.add_argument('building', type=Path)
    parser.add_argument('out', type=Path)
    parser.add_argument('--roof', type=float, required=True)
    parser.add_argument('--floors', type=float, nargs='*', default=[])
    args = parser.parse_args()
    survey = json.loads(args.building.read_text())
    result = solid(json.loads(args.front.read_text()), survey['verts'], args.roof, args.floors)
    result['release'] = survey.get('release')
    args.out.write_text(json.dumps(in_game(result, bake.SEA)))
