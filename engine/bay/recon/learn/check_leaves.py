"""Does a door leaf stand at the back of every surveyed entrance? Read from the built cells, not from the answer.

    check_leaves.py ANSWERS GAME DIST     # as passages.py, and the city release under the street for the pavement

Every column of an approach is walked in from the street until something solid, at each of the HIGH heights over the
pavement and SILL above. A leaf is joinery or glass standing there on the approach's own plane: in every column at least
HIGH of those cells show it, so a step or a support block may hide SILL of them. Part of it
must be solid joinery that is plainly lighter than the dark lining: a hole, the lining itself and a black board all fail.
`leaves.OPEN` names the entrances left open because the photographs show a way through."""
import json
from pathlib import Path
import sys

import numpy as np

import answer_cells as ac
import build
import cells
import leaves as leaves_of

HIGH, SILL, LIGHTER = leaves_of.DOOR, leaves_of.SILL, leaves_of.LIGHTER
JOINERY, OPEN = leaves_of.JOINERY, leaves_of.OPEN
LINING = 7 | ac.LINING << 8


def lightness(kinds, paints):
    """OKLab L of every cell as the game draws it."""
    return np.array([leaves_of.lightness(k, paints) for k in np.asarray(kinds).ravel().tolist()]).reshape(np.shape(kinds))


def standing(grid, ground, f, approach, paints, built):
    """What stands at the back of one approach: (columns with a leaf, columns, share of its board cells that are lit).
    `ground`: the first free row over the pavement, for every column of `f`. `built`: the columns (x, z) the front's
    solid has cells in. One the pack then left empty over the pavement went to the building next door and is not counted."""
    left, right, depth = approach
    _, col, d = leaves_of.faced(f, left, right)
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
        if leaf.sum() >= HIGH:       # of HIGH + SILL: a step or a repair may hide SILL cells of it
            good += 1
            board = kind[leaf & ((kind & 15) != ac.MATERIAL['glass'])]
            solid += int(leaf.sum())
            lit += int((lightness(board, paints) >= lightness(LINING, []) + LIGHTER).sum())
    return good, right - left - given, lit / max(solid, 1)


def leaves(game, entry, front, answer, paints, dist, overlay, built):
    """One row for every approach of a front: (name, passes, columns with a leaf, columns, lit share)."""
    approaches = answer['approaches']
    if not len(approaches):
        return
    ox, oy, oz = entry['origin']
    nx, ny, nz = entry['size']
    packed = np.memmap(game / f"{entry['sort']}.cells", '<u2', 'r', offset=4 * nx * nz, shape=(ny, nz, nx))
    grid = dict(cells=packed, origin=(ox, oz), shape=(nx, ny, nz))
    f, free = leaves_of.floor(front, approaches, dist, overlay, int(cells.index(ac.bake.SEA)))
    ground = free - int(cells.index(ac.bake.SEA)) - oy
    for i, approach in enumerate(approaches.tolist()):
        good, width, lit = standing(grid, ground, f, approach, paints, built)
        yield f"{front['id']}-{i}", good == width >= 4 and lit >= .15, good, width, lit


def main(answers, game, dist):
    import world
    total, missing, opened = 0, [], []
    for entry in json.loads((game / 'audit.json').read_text()):
        front = json.loads((world.ROOT / 'fronts' / entry['file']).read_text())
        first = next(i for i, m in enumerate(front['masses']) if not m.get('slab'))
        solid = json.loads((answers / 'solids' / entry['file']).read_text())
        built = set(map(tuple, cells.unpack(solid['runs'])[0][:, [0, 2]].tolist()))
        with np.load(answers / f"{front['id']}-{first}.npz") as answer:
            for name, ok, good, width, lit in leaves(game, entry, front, answer, solid.get('paints', []),
                                                     dist, answers / 'solids/tiles', built):
                total += 1
                if name in OPEN:
                    opened.append(name)
                elif not ok:
                    missing.append(f'{name} ({good}/{width} columns, {lit:.0%} lit)')
    print(total, 'survey approaches,', total - len(missing) - len(opened), 'with a leaf,', len(opened), 'left open,',
          len(missing), 'without')
    for name in opened:
        print(' open', name, OPEN[name])
    for name in missing:
        print(' no leaf', name)
    if missing:
        sys.exit(1)


if __name__ == '__main__':
    main(*map(Path, sys.argv[1:]))
