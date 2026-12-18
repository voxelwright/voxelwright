"""Scores a volume with exp1's table: the same held-out returns, the same groups, so the two routes compare.

    judge.py ID RUN ...

A return is compared with the outermost cell of the volume in the same 10 cm of wall (`cells`), and with the middle of that
cell's points (`points`). `of` is the share of returns with any answer. `exp1` is the flattened stereo on the same returns
where both answer. `any` is the nearest cell to the return in space: it says whether a surface stands there at all, and it
flatters, because it may pick among several.

Two more lines a run, because the paired score leaves out places with no answer and the outermost cell hides the others:
`covers` is the share of returns with a cell the photographs gave within 10 and within 20 cm in space, an unanswered place counting as a miss;
`in front` is the share of the volume's cells, where a return stands in the same 30 cm of wall, that stand more than 30 cm nearer the
street than every such return: false surface, or a thing the survey never met."""
import sys

import numpy as np
from scipy.spatial import cKDTree

import volume
import cut
import fuse
import measure
import split
import fronts

STOREY = 4.     # metres: the shops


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


def stood(wall, sheets):
    """The places a flat answer's cells take in the world."""
    got = []
    for s, sheet in zip(wall.strips, sheets):
        r, c = np.nonzero(np.isfinite(sheet))
        a = (c + .5) * .1
        k = np.clip(np.searchsorted(s.start, a, 'right') - 1, 0, len(s.length) - 1)
        x, z = (np.asarray(s.p)[k] + np.asarray(s.t)[k] * (a - np.asarray(s.start)[k])[:, None] + np.asarray(s.n)[k] * sheet[r, c][:, None]).T
        got.append(np.stack([x, s.y1 - (r + .5) * .1, z], -1))
    return np.concatenate(got)


def main(name, runs, least=0.):
    wall = cut.Wall(name)
    p, strip, along, y, truth = measure.near(wall, split.halves()[1])
    # only E01 and W03 have the older parser's boxes that sort returns into parts, and an exp1 to stand beside
    kind, stands = measure.kinds(name, p) if name in measure.PARSED else np.zeros(len(p), int), fronts.sheet(p)
    low = p[:, 1] - wall.o[1] < STOREY
    groups = {'wall': (kind == 0) & stands, 'openings': kind == 2, 'cornices and ledges': kind == 1, 'all': kind >= 0,
              'shopfront storey': (kind >= 0) & low, 'above it': (kind >= 0) & ~low}
    tree = cKDTree(np.c_[strip * 100, along, y])
    old, flat = np.full(len(p), np.nan), split.OUT / f'stacks/stereo+fit-{name}.npz'
    if flat.exists():
        with np.load(flat) as f:
            sheets = [np.rint(fuse.middle(f[f's{j}'].astype(float)) * 10) / 10 for j in range(len(wall.strips))]
        old = measure.read(wall, sheets, strip, along, y)
        near = cKDTree(stood(wall, sheets)).query(p)[0]
        print(f'== {name} exp1 covers, within 10 and 20 cm:', ', '.join(f'{g} {(near[q] < .1).mean():.2f} {(near[q] < .2).mean():.2f}' for g, q in groups.items()))
    show = lambda e: '{n:4d} {median:>5}/{p90:<5} {within10:<4}'.format(**{'median': '-', 'p90': '-', 'within10': '-', **measure.say(e)})
    for run in runs:
        v = volume.load(volume.OUT / run / f'{name}.npz')
        a, b = (measure.read(wall, sheet, strip, along, y) for sheet in outermost(v, wall, least))
        q = v['sure'] >= least
        near = cKDTree(v['at'][q & (v['state'] == volume.STATE['seen'])]).query(p)[0]      # photographs only: the flat answer holds no survey return
        both = np.isfinite(a) & np.isfinite(old)
        print(f'== {name} {run} least {least}: median/p90 cm, share within 10')
        for g, q in groups.items():
            print(f'  {g:20s} of {np.isfinite(a[q]).mean():.2f} (exp1 {np.isfinite(old[q]).mean():.2f})  cells {show((a - truth)[q])}  points {show((b - truth)[q])} | both: cells {show((a - truth)[q & both])}  exp1 {show((old - truth)[q & both])} | any {show(near[q])} covers {(near[q] < .1).mean():.2f} {(near[q] < .2).mean():.2f}')
        at = v['at'][(v['sure'] >= least) & (v['state'] == volume.STATE['seen'])]
        c = fuse.locate(wall.strips, at)
        met = tree.query_ball_point(np.c_[c[0] * 100, c[1], c[2]], .15)
        met = [(i, max(truth[m])) for i, m in enumerate(met) if c[0][i] >= 0 and m]
        i, far = np.array([m[0] for m in met]), np.array([m[1] for m in met])
        front, foot = c[3][i] - far > .3, at[i, 1] - wall.o[1] < STOREY
        print(f'  in front: {front.mean():.3f} of {len(i)} cells beside a return; shopfront storey {front[foot].mean():.3f}, above it {front[~foot].mean():.3f}')


if __name__ == '__main__':
    least = [float(a[2:]) for a in sys.argv if a.startswith('>=')]
    main(sys.argv[1], [a for a in sys.argv[2:] if not a.startswith('>=')], *least)
