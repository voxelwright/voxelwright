"""Scores a volume with exp1's table: the same held-out returns, the same groups, so the two routes compare.

    judge.py ID RUN ...

A return is compared with the outermost cell of the volume in the same 10 cm of wall (`cells`), and with the middle of that
cell's points (`points`). `of` is the share of returns with any answer. `exp1` is the flattened stereo on the same returns
where both answer. `any` is the nearest cell to the return in space: it says whether a surface stands there at all, and it
flatters, because it may pick among several."""
import sys

import numpy as np
from scipy.spatial import cKDTree

import volume
import cut
import fuse
import measure
import split
import fronts


def outermost(v, wall, least):
    """For each strip the outermost cell of every 10 cm of wall: by its centre, and by the points in it."""
    q = (v['sure'] >= least) & (v['state'] != volume.STATE['inferred'])
    place = v['at'][q].astype(float)
    centre = (v['cell'][q] + .5) / 10
    strip, along, y, out = fuse.locate(wall.strips, place)
    # out of the same wall face for the cell's own centre: shifted along the normal only
    _, _, _, middle = fuse.locate(wall.strips, centre)
    got = []
    for j, (s, (h, w)) in enumerate(zip(wall.strips, fuse.grid(wall.strips))):
        k = strip == j
        row, col = np.clip(((s.y1 - y[k]) / .1).astype(int), 0, h - 1), np.clip((along[k] / .1).astype(int), 0, w - 1)
        a, b = np.full((h, w), np.nan), np.full((h, w), np.nan)
        order = np.argsort(out[k])
        a[row[order], col[order]], b[row[order], col[order]] = middle[k][order], out[k][order]
        got.append((a, b))
    return [g[0] for g in got], [g[1] for g in got]


def main(name, runs, least=0.):
    wall = cut.Wall(name)
    p, strip, along, y, truth = measure.near(wall, split.halves()[1])
    kind, stands = measure.kinds(name, p), fronts.sheet(p)
    groups = {'wall': (kind == 0) & stands, 'openings': kind == 2, 'cornices and ledges': kind == 1, 'all': kind >= 0}
    with np.load(split.OUT / f'stacks/stereo+fit-{name}.npz') as f:
        old = measure.read(wall, [np.rint(fuse.middle(f[f's{j}'].astype(float)) * 10) / 10 for j in range(len(wall.strips))], strip, along, y)
    show = lambda e: '{n:4d} {median:>5}/{p90:<5} {within10:<4}'.format(**{'median': '-', 'p90': '-', 'within10': '-', **measure.say(e)})
    for run in runs:
        v = volume.load(volume.OUT / run / f'{name}.npz')
        a, b = (measure.read(wall, sheet, strip, along, y) for sheet in outermost(v, wall, least))
        q = v['sure'] >= least
        near = cKDTree(v['at'][q]).query(p)[0]
        both = np.isfinite(a) & np.isfinite(old)
        print(f'== {name} {run} least {least}: median/p90 cm, share within 10')
        for g, q in groups.items():
            print(f'  {g:20s} of {np.isfinite(a[q]).mean():.2f} (exp1 {np.isfinite(old[q]).mean():.2f})  cells {show((a - truth)[q])}  points {show((b - truth)[q])} | both: cells {show((a - truth)[q & both])}  exp1 {show((old - truth)[q & both])} | any {show(near[q])}')


if __name__ == '__main__':
    least = [float(a[2:]) for a in sys.argv if a.startswith('>=')]
    main(sys.argv[1], [a for a in sys.argv[2:] if not a.startswith('>=')], *least)
