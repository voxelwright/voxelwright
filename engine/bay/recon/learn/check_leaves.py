"""Does a whole door leaf stand at the back of every surveyed entrance? Read from the built cells, not from the answer.

    check_leaves.py ANSWERS GAME DIST     # as passages.py, and the city release under the street for the pavement

Every column of an approach is walked in from the street until something solid, at each of the HIGH heights over the
pavement and SILL above. A leaf is joinery or glass standing there on the approach's own plane: in every column at least
HIGH of those cells show it, so a step or a support block may hide SILL of them. Part of it must be solid joinery that is
plainly lighter than the dark lining. Across the whole opening, up to the leaf's head, little may show nothing or the
lining, no dark lining may hang in front of the leaf, and no leaf may stand at a street corner past where one can.
The answer says only how wide the opening is. `leaves.OPEN` names the entrances left open because the photographs show a
way through."""
import json
from pathlib import Path
import sys

import numpy as np

import answer_cells as ac
import build
import cells
import leaves as leaves_of
import pavement

HIGH, SILL, LIGHTER = leaves_of.DOOR, leaves_of.SILL, leaves_of.LIGHTER
DOOR, HOLES = leaves_of.DOOR, .05      # the share of an opening that may still show nothing: the odd cell at a jamb
DARK = 3                               # cells of the dark lining that may hang in front of a leaf
WALK = 20                              # cells: how high the walk to a measured leaf is cut
JOINERY, OPEN = leaves_of.JOINERY, leaves_of.OPEN
LINING = 7 | ac.LINING << 8


def lightness(kinds, paints):
    """OKLab L of every cell as the game draws it."""
    return np.array([leaves_of.lightness(k, paints) for k in np.asarray(kinds).ravel().tolist()]).reshape(np.shape(kinds))


def taken_away(grid, f, at, depth, d, heights):
    """The heights of a column where air on the leaf's plane is not a hole this front left: the pack took a cell its solid
    has there (to the building next door), or it is in the walk to a measured leaf, cut to a walker's head."""
    out = np.zeros(len(heights), bool)
    for i in at[(d[at] > depth / 10 - .101) & (d[at] <= depth / 10 + .001)]:
        x, z = int(f.xz[i, 0]), int(f.xz[i, 1])
        gx, gz = x - grid['origin'][0], z - grid['origin'][1]
        for n, y in enumerate(heights.tolist()):
            air = not (0 <= gx < grid['shape'][0] and 0 <= gz < grid['shape'][2]) or not grid['cells'][y, gz, gx]
            out[n] |= air and ((x, y, z) in grid['solid'] or n < WALK and (x, z) in grid.get('walk', ()))
    return out


def holes(grid, ground, f, face_col_d, columns, depth):
    """What the way in meets in each column of an opening, from the pavement up: {column: (kinds, joinery on the leaf's plane,
    dark lining in front of that plane, cells the pack took away)}."""
    col, d = face_col_d
    met = {}
    for c in columns:
        at = np.flatnonzero((col == c) & (d < 0) & (d >= depth / 10 - .45))
        at = at[np.argsort(-d[at])]
        x, z = (f.xz[at] - grid['origin']).T
        ok = (x >= 0) & (x < grid['shape'][0]) & (z >= 0) & (z < grid['shape'][2])
        at, x, z = at[ok], x[ok], z[ok]
        if not len(at):
            continue
        heights = ground[at].max() + np.arange(leaves_of.TALL + SILL)
        heights = heights[(heights >= 0) & (heights < grid['shape'][1])]
        stack = grid['cells'][heights[:, None], z[None], x[None]]
        first = (stack != 0).argmax(1)
        kind = stack[np.arange(len(heights)), first]
        out = d[at][first] - depth / 10
        gone = taken_away(grid, f, at, depth, d, heights)
        if gone[:DOOR - 2].all():       # the whole foot of the column went: it is the neighbour's, or the walk's
            continue
        met[c] = kind, (np.abs(out) <= .35) & np.isin(kind & 15, JOINERY) & (kind != 0), (kind == LINING) & (out > .35), gone
    return met


def standing(grid, ground, f, approach, paints, built):
    """What stands at the back of one approach: (columns with a leaf, columns, share of its board cells that are lit).
    `ground`: the first free row over the pavement, for every column of `f`. `built`: the columns (x, z) the front's
    solid has cells in. One the pack then left empty over the pavement went to the building next door and is not counted."""
    left, right, depth = approach
    _, col, d = leaves_of.faced(f, left, right)     # `left`, `right`: already cut to what fits behind the corners
    good, lit, solid, given = 0, 0, 0, 0
    for c in range(left, right):
        at = np.flatnonzero((col == c) & (d < 0) & (d >= depth / 10 - .45))
        at = at[np.argsort(-d[at])]
        x, z = (f.xz[at] - grid['origin']).T
        ok = (x >= 0) & (x < grid['shape'][0]) & (z >= 0) & (z < grid['shape'][2])
        at, x, z = at[ok], x[ok], z[ok]
        if not len(at):
            continue
        heights = ground[at].max() + np.arange(HIGH + SILL)
        over = grid['cells'][max(heights[0], 0):, z, x].any(0)
        if not over.any() and any(tuple(q) in built for q in f.xz[at].tolist()):
            given += 1
            continue
        if heights[0] < 0 or heights[-1] >= grid['shape'][1]:
            continue
        stack = grid['cells'][heights[:, None], z[None], x[None]]
        first = (stack != 0).argmax(1)
        kind = stack[np.arange(len(heights)), first]
        leaf = (np.abs(d[at][first] - depth / 10) <= .35) & np.isin(kind & 15, JOINERY)
        gone = taken_away(grid, f, at, depth, d, heights) & ~leaf
        if leaf.any() and leaf.sum() + gone.sum() >= HIGH:       # of HIGH + SILL: a step or a repair may hide SILL cells of it
            good += 1
            board = kind[leaf & ((kind & 15) != ac.MATERIAL['glass'])]
            solid += int(leaf.sum())
            lit += int((lightness(board, paints) >= lightness(LINING, []) + LIGHTER).sum())
    return good, right - left - given, lit / max(solid, 1)


def walks(front, answer):
    """The columns (x, z) of the walk to every measured leaf."""
    return {tuple(q) for point, normal, _, reach in pavement.entrances(front, answer)
            for row in pavement.passage(point, normal, reach).tolist() for q in row}


def leaves(game, entry, front, answer, paints, dist, overlay, solid):
    """One row for every approach of a front: (name, passes, columns with a leaf, columns, lit share)."""
    approaches = answer['approaches']
    if not len(approaches):
        return
    ox, oy, oz = entry['origin']
    nx, ny, nz = entry['size']
    packed = np.memmap(game / f"{entry['sort']}.cells", '<u2', 'r', offset=4 * nx * nz, shape=(ny, nz, nx))
    built = set(map(tuple, solid[:, [0, 2]].tolist()))
    grid = dict(cells=packed, origin=(ox, oz), shape=(nx, ny, nz), walk=walks(front, answer),
                solid=set(map(tuple, (solid - [0, int(cells.index(ac.bake.SEA)) + oy, 0]).tolist())))
    f, free = leaves_of.floor(front, approaches, dist, overlay, int(cells.index(ac.bake.SEA)))
    ground = free - int(cells.index(ac.bake.SEA)) - oy
    mass = next(m for m in front['masses'] if not m.get('slab'))
    base = int(cells.index(mass['y'][0]))
    turns = leaves_of.corners(front)
    for i, (left, right, depth) in enumerate(approaches.tolist()):
        name = f"{front['id']}-{i}"
        face, col, d = leaves_of.faced(f, left, right)
        low, high = leaves_of.fit(f, face, depth, turns)
        start, stop = int(np.ceil(f.start[face] * 10 - .5)), int(np.floor(f.start[face + 1] * 10 + .5))
        # A leaf standing at the very corner, past where one can: half a door's height of joinery in one column.
        past = [c for c in range(start, stop) if c < low and c < start + 3 or c >= high and c >= stop - 3]
        free_standing = sum(int(on[:DOOR].sum()) for _, on, _, _ in holes(grid, ground, f, (col, d), past, depth).values()
                            if on[:DOOR].sum() >= DOOR // 2)
        first, last = max(left, low), min(right, high)
        if last - first < leaves_of.LEAST:
            yield name, not free_standing, 0, 0, 0., dict(corner=True, past=free_standing)
            continue
        good, width, lit = standing(grid, ground, f, (first, last, depth), paints, built)
        inside = (col >= left) & (col < right) & (d < 0) & (d >= depth / 10 - .45)
        level = int(np.median(free[inside])) - base
        a, b = leaves_of.span(answer, level, first, last, depth)
        met = holes(grid, ground, f, (col, d), range(max(a, low), min(b, high)), depth)
        tops = [np.flatnonzero(on).max() for c, (_, on, _, _) in met.items() if first <= c < last and on.any()]
        head = max(tops, default=DOOR - 1) + 1
        # Lining in front of the plane is a recess's side where the whole column is, and a dark block where it hangs over a leaf.
        empty = [((kind == 0) | (kind == LINING) & (~front | on.any()))[SILL:head] & ~gone[SILL:head]
                 for kind, on, front, gone in met.values()]
        share = float(np.concatenate(empty).mean()) if empty else 0.
        dark = int(sum(front[SILL:head].sum() for _, on, front, _ in met.values() if on[:head].sum() >= DOOR // 2))
        yield (name, good == width >= leaves_of.LEAST and lit >= .15 and share <= HOLES and dark <= DARK and not free_standing,
               good, width, lit, dict(holes=share, dark=dark, past=free_standing))


def filled(runs):
    """The solid's cells that hold something: it lists its air too, and air taken is nothing taken."""
    xyz, kinds = cells.unpack(runs)[:2]
    return xyz[np.asarray(kinds) != 0]


def main(answers, game, dist):
    import world
    total, missing, opened, corners = 0, [], [], []
    for entry in json.loads((game / 'audit.json').read_text()):
        front = json.loads((world.ROOT / 'fronts' / entry['file']).read_text())
        first = next(i for i, m in enumerate(front['masses']) if not m.get('slab'))
        solid = json.loads((answers / 'solids' / entry['file']).read_text())
        with np.load(answers / f"{front['id']}-{first}.npz") as answer:
            for name, ok, good, width, lit, more in leaves(game, entry, front, answer, solid.get('paints', []),
                                                     dist, answers / 'solids/tiles',
                                                           filled(solid['runs'])):
                total += 1
                if name in OPEN:
                    opened.append(name)
                elif not ok:
                    missing.append(f"{name} ({good}/{width} columns, {lit:.0%} lit, {more.get('holes', 0):.0%} of its opening "
                                   f"empty, {more.get('dark', 0)} cells of dark over the leaf, {more['past']} past the corner)")
                elif more.get('corner'):
                    corners.append(name)
    print(total, 'survey approaches,', total - len(missing) - len(opened) - len(corners), 'with a whole leaf,', len(opened),
          'left open,', len(corners), 'round a corner,', len(missing), 'failing')
    for name in opened:
        print(' open', name, OPEN[name])
    for name in missing:
        print(' failing', name)
    if missing:
        sys.exit(1)


if __name__ == '__main__':
    main(*map(Path, sys.argv[1:]))
