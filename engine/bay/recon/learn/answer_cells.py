"""Fold 10 cm answer sheets onto a surveyed front. No marks or object detection.

Read the sheet at each world cell centre, rather than rounding projected pixels
(which skip cells on diagonals). build.Front assigns corners to the closest face.
Distances are signed outwards. A surface at out=0 ends at the wall line.
"""
import pathlib
import sys

import numpy as np
from scipy.ndimage import distance_transform_edt, minimum_filter

HERE = pathlib.Path(__file__).resolve().parent
sys.path[:0] = [str(HERE), str(HERE.parent), str(HERE.parent.parent)]
import bake  # noqa: E402
import build  # noqa: E402
import cells  # noqa: E402
from sheets import KINDS  # noqa: E402

K = {name: i for i, name in enumerate(KINDS)}
MATERIAL = dict(wall=9, trim=9, glass=11, frame=10, door=10, opening=0, awning=10, sign=10, metalwork=12, shutter=12)
TABLE = bake.palette() ** 2.2
GUESSED = build.SOURCES['guessed']


def packed(kind, colour):
    """Game material and nearest tint in linear RGB, for a name or an array of sheet indices."""
    k = np.asarray(K[kind] if isinstance(kind, str) else kind)
    rgb = np.asarray(colour, float)
    if rgb.shape != k.shape + (3,) or not np.issubdtype(k.dtype, np.integer) or np.any((k < 0) | (k >= len(KINDS))):
        raise ValueError('expected sheet kinds and one RGB triple per cell')
    material = np.array([MATERIAL.get(name, 0) for name in KINDS], np.int32)[k]
    use = material != 0
    if not np.isfinite(rgb[use]).all() or np.any((rgb[use] < 0) | (rgb[use] > 1)):
        raise ValueError('expected linear RGB between 0 and 1')
    # Tint zero selects the material default. It is not black.
    tint = bake.nearest(np.where(use[..., None], rgb, 0).reshape(-1, 1, 3), TABLE, np.arange(1, 256))
    return np.where(use, material | (tint.reshape(k.shape).astype(np.int32) << 8), 0).astype(np.int32)[()]


def grid(m):
    length = np.linalg.norm(np.diff(m['front'], axis=0), axis=1).sum()
    lo, hi = m['y']
    return round((hi - lo) / .1), round(length / .1)


def surface(m, answer, plain):
    """Fill gaps only inside the measured outline. Never extend air into a gap."""
    h, w = grid(m)
    kind, depth, rgb = (answer[key] for key in ('kind', 'out', 'colour'))
    if not h or not w or kind.shape != (h, w) or depth.shape != (h, w) or rgb.shape != (h, w, 3):
        raise ValueError(f'expected a {h} by {w} sheet, got {kind.shape}, {depth.shape}, {rgb.shape}')
    if kind.dtype != np.uint8 or kind.max() >= len(KINDS) or depth.dtype != np.int8:
        raise ValueError('expected sheet kinds (uint8) and depths (int8)')
    inside = np.ones((h, w), bool)
    if 'top' in m:
        top = np.interp((np.arange(w) + .5) / 10, *np.transpose(m['top']))
        inside = m['y'][1] - (np.arange(h)[:, None] + .5) / 10 < top
    missing = (kind == K['unknown']) | (kind == K['not the building'])
    fill = missing & inside
    stats = {name: int((fill & (kind == K[name])).sum()) for name in ('unknown', 'not the building')}
    donors = inside & ~missing & (kind != K['opening'])
    paint = packed(kind, rgb)
    paint[missing] = plain
    depth = np.where(missing | ~inside, 0, depth).astype(float) / 10
    if donors.any() and fill.any():
        wall = donors & (kind == K['wall'])
        near = tuple(distance_transform_edt(~(wall if wall.any() else donors), return_distances=False, return_indices=True)[:, fill])
        paint[fill], depth[fill] = paint[near], depth[near]
    return paint, depth, fill, stats


def fold(spec, m, answer, plain):
    paint, depth, fill, stats = surface(m, answer, plain)
    # Behind the nearer sample close the step down to the farther one,
    # including across a turn or a column missed by a diagonal.
    back = minimum_filter(depth, size=3, mode='nearest')
    reach = max(.5, abs(depth).max() + .3)
    f = build.Front(m['front'], spec['origin'], spec['along'], reach)
    along = np.asarray(spec['along']) / np.linalg.norm(spec['along'])
    s = ((f.xz + .5) / 10 - spec['origin']) @ along
    left, right = np.min(m['front'], axis=0)[0], np.max(m['front'], axis=0)[0]
    between = (s >= left + .05) & (s < right - .05)
    col = np.clip(cells.index(f.along), 0, depth.shape[1] - 1)
    y0, y1 = cells.index(m['y'])
    top = cells.index(np.interp(f.along, *np.transpose(m['top']))) if 'top' in m else y1
    wall = max(m.get('thick', .3), .5)
    rows = []
    for y in range(y0, y1):
        # Row zero hangs from y1. Keep the same floor-quantised interval
        # as solid, extending the final sample over a partial cell.
        row = np.clip(cells.index(m['y'][1] - .05) - y, 0, len(depth) - 1)
        at, face = depth[row, col], paint[row, col]
        skin = (f.d < at) & (f.d >= at - f.sheet) & (face != 0)
        # A step has plaster sides, never a stack of panes or iron bars.
        # Leave the room behind a pane to solid. A cut clears only to its depth.
        thick = (face & 15) != 11
        side = (f.d < at) & (face != 0) & ((f.d >= back[row, col] - f.sheet) | (thick & (f.d >= np.minimum(-wall, at - .4))))
        air = (f.d >= at) & (f.d < 0)
        keep = (y < top) & (skin | side | air) & ((f.d < 0) | between)
        x, z = f.xz[keep].T
        kinds = np.where(air, 0, np.where(skin, face, (face & ~15) | 12))
        src = np.where(fill[row, col] | (~skin & ~air), GUESSED, build.SOURCES['seen'])
        rows.append(np.column_stack([x, np.full_like(x, y), z, kinds[keep], src[keep]]))
    return np.concatenate(rows), stats


def front(spec, answers):
    """Return build.build's (xyz, packed kinds, sources) and a report per non-slab mass."""
    all_rows, report = [], {}
    for j, m in enumerate(spec['masses']):
        material, tint = spec['colours'][m.get('wall', 'wall')]
        if j not in answers:
            c, k, _ = build.build({**spec, 'masses': [dict(m, thick=max(.5, m.get('thick', .3)))], 'marks': []})
            rows, stats = np.column_stack([c, k, np.full_like(k, GUESSED)]), {'plain': True}
        else:
            rows, stats = fold(spec, m, answers[j], material | tint << 8)
        all_rows.append(rows)
        report[j] = stats
    rows = np.concatenate(all_rows).astype(np.int32)
    return (rows[:, :3], rows[:, 3], rows[:, 4].astype(np.uint8)), report
