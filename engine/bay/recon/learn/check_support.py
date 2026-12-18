"""Count installed backing visible through glass from the pavement."""
import json
from pathlib import Path
import sys

import numpy as np

import answer_cells as ac
import build
import cells
import world
import displays


def visible(grid, start, delta):
    """Walk from each candidate voxel centre to the eye, one crossed face at a time.
    Coordinates are x,y,z. A solid between the glass and the eye hides the candidate too.
    """
    q = start.copy()
    step = np.sign(delta).astype(int)
    stride = np.full(delta.shape, np.inf)
    np.divide(1, abs(delta), out=stride, where=delta != 0)
    enter = stride / 2
    hit = np.zeros(len(q), bool)
    active = np.arange(len(q))
    while len(active):
        axis = enter[active].argmin(1)
        at = active, axis
        advance = enter[at] <= 1
        active = active[advance]
        at = active, axis[advance]
        q[at] += step[at]
        enter[at] += stride[at]
        inside = ((q[active] >= 0) & (q[active] < np.array(grid.shape)[[2, 0, 1]])).all(1)
        active = active[inside]
        x, y, z = q[active].T
        kind = grid[y, z, x] & 15
        hit[active[kind == ac.MATERIAL['glass']]] = True
        blocked = (kind != 0) & (kind != ac.MATERIAL['glass'])
        hit[active[blocked]] = False
        active = active[~blocked]
    return hit


def measure(game, entry, front, answer):
    """Count the extra solid behind members and repair posts, excluding the dark rear wall."""
    ox, oy, oz = entry['origin']
    nx, ny, nz = entry['size']
    place = game / str(entry['sort'])
    volume = np.memmap(place.with_suffix('.cells'), '<u2', 'r', offset=4 * nx * nz, shape=(ny, nz, nx))
    mass = front['masses'][0]
    base = int(cells.index(mass['y'][0])) - int(cells.index(ac.bake.SEA)) - oy
    f = build.Front(mass['front'], front['origin'], front['along'], 2.5)
    col = cells.index(f.along).clip(0, answer['kind'].shape[1]-1)
    x, z = (f.xz - [ox, oz]).T
    bottom, top = cells.index(mass['y'])
    up = np.arange(min(displays.ROWS, top - bottom))[:, None]
    y = base + up
    row = np.minimum(len(answer['kind']) - 1, top - bottom - 1 - up)
    safe = (x >= 0) & (x < nx) & (z >= 0) & (z < nz) & (y >= 0) & (y < ny)
    r, c = np.nonzero(safe)
    at = row[r, 0], col[c]
    depth = answer['out'][at] / 10
    flags = answer.get('display', np.zeros_like(answer['kind']))
    # Include opaque backing put back by the fallback. A rear wall
    # directly behind the pane itself is the intended lining.
    behind = (f.d[c] < depth - f.sheet[c]) & (f.d[c] >= depth - .8)
    support = (flags[at] == displays.BRACED) & behind
    restored = (flags[at] == displays.ORIGINAL) & (answer['kind'][at] != displays.GLASS) & behind
    repairs = np.array(json.loads(place.with_suffix('.guessed.json').read_text()), int)
    added = np.isin(((base + r) * nz + z[c]) * nx + x[c], repairs)
    material = volume[base + r, z[c], x[c]] & 15
    repair = added & (material == 7)
    use = (support | restored | repair) & (material != 0) & (material != ac.MATERIAL['glass'])
    r, c = r[use], c[use]
    xyz = np.column_stack((x[c], base + r, z[c]))
    along = np.asarray(front['along'], float)
    along /= np.linalg.norm(along)
    normal = np.array([-along[1], along[0]])
    counts = []
    for side in (0, -1, 1):
        delta = np.zeros(xyz.shape, float)
        delta[:, [0, 2]] = (normal + side * along) * 40
        delta[:, 1] = 16 - r
        seen = visible(volume, xyz, delta)
        # Attribute a cell changed by the baker once, to the repair.
        for group in (support & ~repair, restored & ~repair, repair):
            counts.append(int((seen & group[use]).sum()))
    return counts


def main(answers, game):
    print('visible through glass, joinery / restored backing / baker repairs at 0, -45 and +45 degrees')
    total = np.zeros(9, int)
    for entry in json.loads((game / 'audit.json').read_text()):
        front = json.loads((world.ROOT / 'fronts' / entry['file']).read_text())
        with np.load(answers / f"{front['id']}-0.npz") as a:
            counts = measure(game, entry, front, dict(a))
            print(front['id'], *counts)
            total += counts
    print('street', *total)


if __name__ == '__main__':
    main(*map(Path, sys.argv[1:]))
