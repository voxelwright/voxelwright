"""Keep the reader's recessed approaches clear, from the survey foot to the leaf."""
import json
from pathlib import Path
import sys

import numpy as np

import answer_cells as ac
import build
import cells
import displays


def columns(front, approaches):
    """The exact columns the fold samples, including a mitred corner."""
    if not len(approaches):
        return
    mass = next(m for m in front['masses'] if not m.get('slab'))
    f = build.Front(mass['front'], front['origin'], front['along'], max(2.5, -.1 * approaches[:, 2].min() + .5))
    col = cells.index(f.along)
    for left, right, depth in approaches:
        at = (f.d < 0) & (f.d >= depth / 10) & (col >= left) & (col < right)
        if not at.any():
            raise ValueError('empty approach')
        yield f.xz[at]


def retreat(point, normal, reach, cuts, passage):
    """Only move a shut leaf if one of its two courses crosses a measured cut."""
    if cuts:
        for _ in range(len(cuts) + 1):
            leaf = passage(point, normal, reach)[:, :2]
            if not any(tuple(q) in cuts for q in leaf.reshape(-1, 2)):
                break
            point = point - normal
            reach += 1
        else:
            raise ValueError('no room behind approach')
    return point, reach


def check(game, entry, front, approaches):
    mass = next(m for m in front['masses'] if not m.get('slab'))
    ox, oy, oz = entry['origin']
    nx, ny, nz = entry['size']
    path = game / f"{entry['sort']}.cells"
    packed = np.memmap(path, '<u2', 'r', offset=4 * nx * nz, shape=(ny, nz, nx))
    base = int(cells.index(mass['y'][0])) - int(cells.index(ac.bake.SEA))
    for xz in columns(front, approaches):
        x, z = (xz - [ox, oz]).T
        if ((x < 0) | (x >= nx) | (z < 0) | (z >= nz)).any() or not oy <= base <= oy + ny - 18:
            raise ValueError(f"{entry['file']}: approach outside packed cells")
        count = np.count_nonzero(packed[base-oy:base-oy+18, z, x])
        if count:
            raise ValueError(f"{entry['file']}: {count} solid cells across a survey approach")
    return len(approaches)


def main(answers, game):
    import world
    total = 0
    for entry in json.loads((game / 'audit.json').read_text()):
        front = json.loads((world.ROOT / 'fronts' / entry['file']).read_text())
        first = next(i for i, m in enumerate(front['masses']) if not m.get('slab'))
        with np.load(answers / f"{front['id']}-{first}.npz") as answer:
            total += check(game, entry, front, answer['approaches'])
    print(total, 'survey approaches clear in the installed cells')


def cavities(front, answer):
    """Keep the space immediately behind a pane clear of the baker's posts."""
    mass = next(m for m in front['masses'] if not m.get('slab'))
    flags = answer['display'][-displays.ROWS:]
    depth = answer['out'][-displays.ROWS:].astype(float) / 10
    pane = ((flags == displays.OPEN) | (flags == displays.SHALLOW)) & (answer['kind'][-displays.ROWS:] == ac.K['glass'])
    f = build.Front(mass['front'], front['origin'], front['along'], 2.5)
    col = cells.index(f.along).clip(0, depth.shape[1]-1)
    gap = depth[:, col] - f.d
    rear = np.where(flags == displays.SHALLOW, .4, .8)
    air = pane[:, col] & (gap >= f.sheet) & (gap <= rear[:, col])
    # Run-length encode the vertical gaps, as for the entrance sweeps.
    column, end = np.nonzero(np.diff(air.T, prepend=False, append=False, axis=1))
    top = int(cells.index(mass['y'][1])) - len(answer['kind']) + len(depth)
    return np.column_stack((f.xz[column[::2]], top-end[1::2], top-end[::2])).tolist()


if __name__ == '__main__':
    main(*map(Path, sys.argv[1:]))
