"""train.py without a GPU: who may be trained on, changed pictures, the marks. And real.py's trimming of walls next to a labelled one."""
import pathlib
import sys

import numpy as np

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
import real  # noqa: E402
import train  # noqa: E402
from sheets import KINDS, PX, wrong  # noqa: E402

# a front is never tested by a net that saw any of its walls, and held made-up fronts are never trained on
walls, made = ['E01-0', 'E01-1', 'W02-0', 'W03-0', 'W08-2'], ['002003-0', 'v2-010001-1', '002016-0', 'v2-002020-1']
seen = []
for f, test, others, synth in train.folds(walls, made):
    assert {train.front(n) for n in test} == set(f) and not set(f) & {train.front(n) for n in others}
    assert sorted(test + others) == walls and synth == made[:2]
    seen += test
assert sorted(seen) == walls
pair = list(train.folds(walls, made, together=[('W02', 'W03', 'W09')]))
assert [q[0] for q in pair] == [('W02', 'W03'), ('E01',), ('W08',)] and pair[0][2] == ['E01-0', 'E01-1', 'W08-2']

# fronts every fold may learn from are in all of them and are never the test
kept = list(train.folds(walls, made, together=[('W02', 'W03')], always=['E01']))
assert [q[0] for q in kept] == [('W02', 'W03'), ('W08',)] and all({'E01-0', 'E01-1'} <= set(q[2]) for q in kept)

# two nets read as one: the likelier kind wins, and depth comes from the net that believes in it
c = np.zeros((2, 1, 1, len(KINDS)), np.float16)
c[0, ..., 3], c[0, ..., 4], c[1, ..., 3], c[1, ..., 4] = .9, .1, .4, .6
two = train.blend([{'chance': q, 'out': np.full((1, 1), o, np.int8), 'colour': np.zeros((1, 1, 3), np.float16)} for q, o in zip(c, (-4, 0))])
assert two['kind'][0, 0] == 3 and two['out'][0, 0] == -3 and abs(float(two['chance'][0, 0, 3]) - .65) < .01

# the party walls of W02 show W03: closed when W03 is the test, open otherwise
assert not train.usable('W02-1', 200, ('W03',))[[0, 43, 156, 199]].any() and train.usable('W02-1', 200, ('W03',))[44:156].all()
assert train.usable('W02-1', 200, ('E01',)).all() and train.usable('W02-1', 200, ()).all()

# a crossbar that may lie in three rows wins none of them, and is drawn once; glass with no bar in it stays glass
G, B = KINDS.index('glass'), KINDS.index('frame')
c = np.zeros((20, 30, len(KINDS)), np.float16)
c[..., G], c[9:12, :, G], c[9:12, :, B], c[10, :, B] = 1, .68, .3, .32
got = train.bars({'kind': np.full((20, 30), G, np.uint8), 'chance': c})['kind']
assert (got[10] == B).all() and (np.delete(got, 10, 0) == G).all()
c[9:12, :, B] = .1
assert (train.bars({'kind': np.full((20, 30), G, np.uint8), 'chance': c})['kind'] == G).all()

# changed pictures keep their shape, differ, stay black where the view does not reach, and come out the same for one seed
r, h, w = np.random.default_rng(0), 20, 30
rgb, on = r.integers(60, 200, (3, h * PX, w * PX, 3)).astype(np.uint8), np.ones((3, h, w), bool)
on[:, :, :5] = False
thing = [('tree', np.full((50, 40, 4), 255, np.uint8))]
a, b = (train.stir(rgb, on, np.random.default_rng(3), thing) for _ in range(2))
assert a.shape == rgb.shape and a.dtype == np.uint8 and (a == b).all() and not a[:, :, :5 * PX].any()
assert all(np.abs(a[v, :, 6 * PX:].astype(int) - rgb[v, :, 6 * PX:]).mean() > 3 for v in range(3))

# the squarest views, in their old order
ray = np.zeros((4, 5, 6, 3), np.float16)
ray[..., 2] = np.array([.2, .9, .5, .8])[:, None, None]
assert train.squarest({'ray': ray, 'seen': np.ones((4, 5, 6), bool)}, 2).tolist() == [1, 3]

# the truth scores itself full marks, and a hole counts as known only where the truth is
kind = np.full((40, 40), KINDS.index('wall'), np.uint8)
kind[10:20, 10:20] = KINDS.index('glass')
s = {'kind': kind, 'out': np.where(kind == KINDS.index('glass'), -3, 0).astype(np.int8), 'colour': np.zeros((40, 40, 3), np.float16),
     'sure': np.ones((40, 40), np.float16), 'shown': np.ones((40, 40), bool)}
g = train.marks(s, s)
assert g['found'] == 1 and g['relief'] == 1 and g['corners'] == 1 and g['holes'] == g['holes known'] == 0
s['sure'][25:35, 25:35] = 0
worse = dict(s, kind=kind.copy())
worse['kind'][25:35, 25:35] = worse['kind'][5:7, 30:35] = KINDS.index('not the building')
g = train.marks(worse, s)
assert g['holes'] == 1.1 and g['holes known'] == .1
assert train.summary({'E01-0': g, '002016-0': dict(g, relief=.7)})['made relief'] == .7

# a wall beside a labelled one loses its ends and is still a sheet; one across the street or further off is left whole
index = {'fronts': [{'id': i, 'side': i[0], 'street': q} for i, q in (('E01', (0, 10)), ('E02', (10, 20)), ('E03', (20, 30)), ('W01', (0, 12)))]}
assert [real.beside_labelled(i, index, {'E01'}) for i in ('E02', 'E03', 'W01')] == [True, False, False]
ray = np.zeros((2, 10, 120, 3), np.float16)
ray[..., 2] = 1
s = real.trim({'rgb': np.zeros((2, 10 * PX, 120 * PX, 3), np.uint8), 'seen': np.ones((2, 10 * PX, 120 * PX), bool), 'ray': ray,
               'relief': np.zeros((10, 120), np.float16), 'turn': np.arange(120, dtype=np.int16)}, 44)
assert s['relief'].shape == (10, 32) and s['turn'][0] == 44 and not wrong(s, answer=False)
print('ok')
