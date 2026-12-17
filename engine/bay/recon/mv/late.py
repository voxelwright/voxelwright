"""The late addition: the trained reader's flat answer, with confident cells of a volume laid over it and nothing retrained.

    late.py ID RUN ...            # scores the reader alone, then with each run, on the half of the lidar that only judges
    late.py ID RUN ... --tune     # the same on the learning half, the only one a choice in here may be made on

A cell of the volume speaks when at least VIEWS cameras agree on it and it is SURE. Where one speaks for a 10 cm of wall, the outermost of
those within REACH of the reader's surface moves the surface; one that stands further out is kept as a thing of its own before the wall.
(On the learning half the outermost does better than the one most cameras agree on.) Everywhere else the reader is left as it was. Every return counts: the reader answers everywhere.
Things before the wall are scored by the nearest in space, which is kinder; `surface moved only` leaves them out."""
import json
import sys

import numpy as np
from scipy.spatial import cKDTree

import volume
import cut
import fronts
import fuse
import measure
import split
import unroll
import world
from judge import STOREY
from names import ANSWER
from sheets import KINDS

VIEWS, SURE, REACH = 4, .6, .5


def reader(name):
    """The strips the reader answered and, for each, metres its surface stands out of the strip, NaN where it says: not the building."""
    spec = json.loads((world.ROOT / f'fronts/{name}.json').read_text())
    with np.load(ANSWER) as f:
        masses = [m for m in range(len(spec['masses'])) if f'{name}-{m}/out' in f]
        sheets = [np.where(f[f'{name}-{m}/kind'] == KINDS.index('not the building'), np.nan, f[f'{name}-{m}/out'] / 10.) for m in masses]
    return [unroll.Strip(spec, m, 0) for m in masses], sheets


def place(strips, sheets, p):
    """Strip, row, column and metres out of points."""
    strip, along, y, out = fuse.locate(strips, p)
    top, h, w = (np.array(v) for v in zip(*((s.y1, *a.shape) for s, a in zip(strips, sheets))))
    row, col = ((top[strip] - y) / .1).astype(int), (along / .1).astype(int)
    return strip, np.clip(row, 0, h[strip] - 1), np.clip(col, 0, w[strip] - 1), out


def over(strips, sheets, v):
    """The sheets with the volume's confident cells in, and the places of what stands before the wall."""
    q = (v['views'] >= VIEWS) & (v['sure'] >= SURE) & (v['state'] == volume.STATE['seen'])
    at = v['at'][q].astype(float)
    strip, row, col, out = place(strips, sheets, at)
    made, off, changed = [s.copy() for s in sheets], [], 0
    for j, sheet in enumerate(sheets):
        k = strip == j
        was = sheet[row[k], col[k]]
        near = abs(out[k] - was) <= REACH
        off.append(at[k][out[k] - was > REACH])
        order = np.argsort(out[k][near])
        made[j][row[k][near][order], col[k][near][order]] = out[k][near][order]
        changed += np.mean(made[j] != sheet) * sheet.size
    return made, np.concatenate(off), changed / sum(s.size for s in sheets)


def main(name, runs, half=1):
    wall = cut.Wall(name)
    strips, sheets = reader(name)
    p = measure.near(wall, split.halves()[half])[0]
    strip, row, col, truth = place(strips, sheets, p)
    q = strip >= 0
    p, strip, row, col, truth = p[q], strip[q], row[q], col[q], truth[q]
    kind, low, stands = measure.kinds(name, p) if name in measure.PARSED else np.zeros(len(p), int), p[:, 1] - wall.o[1] < STOREY, fronts.sheet(p)
    was = np.array([sheets[j][r, c] for j, r, c in zip(strip, row, col)])
    groups = {'all': kind >= 0, 'wall': (kind == 0) & stands, 'openings': kind == 2, 'cornices and ledges': kind == 1, 'shopfront storey': low,
              'stands more than 30 cm off the reader': abs(truth - was) > .3}

    def say(tag, made, off):
        e = abs(np.array([made[j][r, c] for j, r, c in zip(strip, row, col)]) - truth)
        if len(off):
            e = np.fmin(e, cKDTree(off).query(p)[0])
        e = np.where(np.isfinite(e), e, np.inf)
        print(f'{name} {tag:18s}', ' | '.join(f'{g} {q.sum()}: {np.median(e[q]) * 100:.1f} cm {(e[q] < .1).mean():.2f}' for g, q in groups.items() if q.any()))
    say('reader alone', sheets, [])
    for run in runs:
        made, off, share = over(strips, sheets, volume.load(volume.OUT / run / f'{name}.npz'))
        say(f'+ {run}', made, off)
        say('  surface moved only', made, [])
        print(f'    it spoke for {share:.2f} of the wall, and put {len(off)} cells before it')


if __name__ == '__main__':
    main(sys.argv[1], [a for a in sys.argv[2:] if a[0] != '-'], 0 if '--tune' in sys.argv else 1)
