"""test_place.py: what place.py does without a GPU. Seconds."""
import pathlib
import sys

import numpy as np

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
import place as Q  # noqa: E402
import things as T  # noqa: E402

K, W, NONE = T.K, T.W, T.NONE
bare = lambda h, w: {'kind': np.full((h, w), K['wall'], np.uint8), 'out': np.zeros((h, w), np.int8)}


def sash(box=(2, 3, 18, 14), split=8):
    t = T.blank('window', box, K['glass'])
    t['rim'], t['split'] = 1, split
    t['ux'][0], t['lx'][:2] = 5, (3, 7)
    return t


# a thing said as lines and read back is the same thing, with a split and without, at the wall's corner too
for t in (sash(), sash(split=NONE), sash((0, 0, 16, 11))):
    if t['split'] == NONE:
        t['lx'] = NONE
    up, low, level, split = Q.lines(t, (20, 30))
    y0, x0, y1, x1 = (int(t[k]) for k in ('y0', 'x0', 'y1', 'x1'))
    got = Q.thing('window', (y0, x0, y1, x1), Q.make(t), up[x0:x1], low[x0:x1], level[y0:y1], split - y0 if split != NONE else NONE)
    a, b = (T.paint(np.array([q], T.ROW), bare(20, 30))['kind'] for q in (t, got))
    assert (a == b).all(), (t, got)

# a door with lights is glass between stiles of door; a plain one is all leaf; an open grille has nothing between its bars
on = np.array([1, 0, 0, 1], bool)
assert Q.thing('door', (0, 0, 4, 4), 1, on, on, on)['fill'] == K['glass'] and Q.thing('door', (0, 0, 4, 4), 0)['fill'] == K['door']
assert Q.thing('grille', (0, 0, 4, 4), 1, on, on, on)['fill'] == 0
assert Q.make(Q.thing('window', (0, 0, 4, 4), 2, on, on, on)) == 2

# one bar of two likely neighbours, two where both are sure
assert Q.thin(np.array([.1, .7, .6, .1])).tolist() == [False, True, False, False]
assert Q.thin(np.array([.1, .9, .95, .1])).tolist() == [False, True, True, False]
assert Q.thin(np.array([0, .25, .4, .3, 0, 0, .3, 0])).tolist() == [False, False, True] + [False] * 5          # in one of three places, and hardly there

# chance left over beside a bar is that bar's, not a second one two cells on (a sash of W02-1 came out with two)
assert np.flatnonzero(Q.thin(np.array([0, .59, .25, .27, .02, 0]))).tolist() == [1]
assert np.flatnonzero(Q.thin(np.array([.09, .19, .26, .14, .63, .13]))).tolist() == [4]
assert np.flatnonzero(Q.thin(np.array([0, .7, .1, .7, 0]))).tolist() == [1, 3]          # two bars that are each sure stay

# a door is not laid over another door or a window by much more than a jamb (three doors in one at W08-0)
two = lambda k, b: np.array([T.blank('door', (26, 144, 45, 154), K['door']), T.blank(k, b, 1)], T.ROW)
for kind in ('door', 'window'):
    assert len(Q.choose(two(kind, (26, 150, 45, 163)), np.array([-.6, -1.]), -2)) == 1
    assert len(Q.choose(two(kind, (26, 153, 45, 166)), np.array([-.6, -1.]), -2)) == 2          # one shared column is a jamb

# the surest of one sort takes the place; letters over a window and the group round it stay
door, window, sign, group = (T.blank(k, b, 1) for k, b in (('door', (0, 0, 20, 10)), ('window', (1, 0, 20, 10)), ('sign', (2, 2, 6, 8)), ('group', (0, 0, 20, 30))))
rows = np.array([door, window, sign, group], T.ROW)
assert [T.WHATS[k] for k in rows['what'][Q.choose(rows, np.array([.5, .9, .4, .3]), .2)]] == ['group', 'window', 'sign']
assert len(Q.choose(rows, np.array([.5, .9, .4, .3]), .95)) == 0

# a window over a door is not the door, and one answer is not two things
truth = np.array([door, sign], T.ROW)
assert Q.matched(np.array([window, sign], T.ROW), np.array([.9, .8]), truth).tolist() == [NONE, 1]
assert (Q.matched(np.array([door], T.ROW), np.array([.9]), np.array([door, door], T.ROW)) >= 0).sum() == 1

# the layer says no kind a thing should hold, and a thing takes its depth from the cells of its kind
c = bare(20, 30) | {'colour': np.full((20, 30, 3), .5, np.float16), 'chance': np.zeros((20, 30, len(T.KINDS)), np.float16)}
c['chance'][..., K['glass']], c['chance'][..., K['trim']] = .6, .3
assert (Q.under(c)['kind'] == K['trim']).all()
c['kind'][2:18, 3:14], c['out'][2:18, 3:14] = K['glass'], -2
t = Q.stood(np.array([sash()], T.ROW), c)
assert t['out'][0] == -2 and t['source'][0][0] == T.SOURCES.index('guessed')
assert Q.agreement(np.array([T.blank('window', (3, 4, 9, 9), K['glass'])], T.ROW), c['chance'])[0] > 3

# the prior gives a box the bars most like it have, in the box's own size
known = np.array([sash() for _ in range(5)], T.ROW)
u = Q.Usual(known)('window', (0, 0, 32, 22))
assert u['split'] == 16 and (u['ux'] != NONE).sum() == 1 and (u['lx'] != NONE).sum() == 2 and (u['rim'] == 1).all()
print('place: good')
