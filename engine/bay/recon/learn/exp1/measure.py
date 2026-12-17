"""Scores a run against lidar returns no step has read, beside what the wall lines alone would score.

    measure.py ID RUN ...

Each judge return is compared with the answer of the cell it falls in. `lines` is the answer "the surface is on the wall
line". `filled` is lidar with no model either: the middle of the nearest learning returns on the same wall, within 45 cm.
`half` compares two answers made from different photographs."""
import json
import sys

import numpy as np
from scipy.spatial import cKDTree

import cut
import fronts
import fuse
import split
import unroll
import world

PARSED = {'E01': 'b01', 'W03': 'W03'}


def kinds(name, p):
    """What the older parser's boxes call each point: used only to sort the scores, never to make an answer."""
    spec = json.loads((world.ROOT / f'parsed/{PARSED[name]}.json').read_text())
    keep = [k for k, m in enumerate(spec['masses']) if m['y'][1] - m['y'][0] > .5]
    strips = [unroll.Strip(spec, k, 1.2 if k == keep[-1] else 0) for k in keep]
    strip, along, y, _ = fuse.locate(strips, p)
    kind = np.where(strip >= 0, 0, -1)
    for order in (('band', 1), ('window', 2)):
        for m in spec['marks']:
            if m['kind'] != order[0] or m['mass'] not in keep or (order[1] == 1 and m.get('what') not in ('ledge', 'under the ledge')):
                continue
            j = keep.index(m['mass'])
            a = along - (0 if m['face'] == 'all' else strips[j].start[m['face']])
            kind[(strip == j) & (a >= m['a'][0]) & (a <= m['a'][1]) & (y >= m['y'][0]) & (y <= m['y'][1])] = order[1]
    return kind


def near(wall, p, slack=0):
    """Returns beside the front that do not lie on a roof or the pavement: their cells and distance out."""
    o = p - wall.o
    s, d = o @ wall.along, o @ wall.out
    p = p[(s > -1) & (s < wall.width + 1) & (d > -1.5) & (d < 3) & (o[:, 1] > .3) & (o[:, 1] < wall.height + 1)]
    p = p[~fronts.flat(p)]
    strip, along, y, out = fuse.locate(wall.strips, p)
    q = strip >= 0
    return p[q], strip[q], along[q], y[q], out[q]


def say(e):
    e = e[np.isfinite(e)] * 100
    lean, e = float(np.median(e)) if len(e) else 0, abs(e)
    return {'n': len(e), 'lean': round(lean, 1), 'median': round(float(np.median(e)), 1), 'p90': round(float(np.percentile(e, 90)), 1), 'within10': round(float((e <= 10).mean()), 2)} if len(e) else {'n': 0}


def read(wall, sheet, strip, along, y):
    v = np.full(len(strip), np.nan)
    for j, (s, m) in enumerate(zip(wall.strips, sheet)):
        q = strip == j
        v[q] = m[np.clip(((s.y1 - y[q]) / .1).astype(int), 0, m.shape[0] - 1), np.clip((along[q] / .1).astype(int), 0, m.shape[1] - 1)]
    return v


def main(name, runs):
    wall = cut.Wall(name)
    learn, judge = (near(wall, p) for p in split.halves())
    p, strip, along, y, truth = judge
    kind = kinds(name, p)
    stands = fronts.sheet(p)
    groups = {'wall': (kind == 0) & stands, 'openings': kind == 2, 'cornices and ledges': kind == 1, 'all': kind >= 0}
    far, who = cKDTree(np.c_[learn[1] * 100, learn[2], learn[3]]).query(np.c_[strip * 100, along, y], k=3, distance_upper_bound=.45)
    filled = np.array([np.median(learn[4][w[np.isfinite(f)]]) if np.isfinite(f[0]) else 0 for f, w in zip(far, who)])
    report = {}
    for run in runs:
        with np.load(split.OUT / f'stacks/{run}-{name}.npz') as f:
            each, views = [f[f's{j}'].astype(float) for j in range(len(wall.strips))], f['who']
        sheet = [fuse.middle(v) for v in each]
        mine = read(wall, sheet, strip, along, y)
        on = np.isfinite(mine)
        report[run] = {'shown': [round(float(np.isfinite(m).mean()), 2) for m in sheet]}
        for g, q in groups.items():
            q = q & on
            report[run][g] = {'model': say((mine - truth)[q]), 'in cells': say((np.rint(mine * 10) / 10 - truth)[q]), 'lines': say(truth[q]), 'filled': say((filled - truth)[q])}
        ids = {v: k % 2 for k, v in enumerate(json.loads((cut.PACK / name / 'index.json').read_text())['views'])}
        side = np.array([ids[a] if not b or ids[a] == ids[b] else -1 for a, b in views])
        if run + 'A' in runs or not run.startswith('stereo'):
            report[run]['half'] = None
        if run.startswith('stereo'):
            a, b = ([fuse.middle(v[side == k]) for v in each] for k in (0, 1))
            gap = np.concatenate([(m - n).ravel() for m, n in zip(a, b)])
            report[run]['half'] = say(gap) | {'of all cells': round(float(np.isfinite(gap).mean()), 2)}
    for tail in ('', '+fit'):
        if not {'lidar' + tail, 'lidarA' + tail, 'lidarB' + tail} <= set(runs):
            continue
        a, b = ([fuse.middle(f[f's{j}'].astype(float)) for j in range(len(wall.strips))] for f in (np.load(split.OUT / f'stacks/{r}{tail}-{name}.npz') for r in ('lidarA', 'lidarB')))
        report['lidar' + tail]['half'] = say(np.concatenate([(m - n).ravel() for m, n in zip(a, b)]))
    (split.OUT / f'measure-{name}.json').write_text(json.dumps(report, indent=1))
    for run, r in report.items():
        print(f"== {name} {run} shown {r['shown']} half {r['half']}")
        for g in groups:
            print(f'  {g:20s}', *(f"{k} {v['n']:4d} {v.get('lean')} {v.get('median')}/{v.get('p90')} {v.get('within10')}" for k, v in r[g].items()), sep='  ')


if __name__ == '__main__':
    main(sys.argv[1], sys.argv[2:])
