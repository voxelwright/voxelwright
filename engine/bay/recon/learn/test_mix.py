"""test_mix.py: the rules of the mixed answer (mix.py), one wall each. Seconds, no GPU."""
import pathlib
import sys

import numpy as np

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
import mix as M  # noqa: E402
import things as T  # noqa: E402

K, W, NONE = T.K, T.W, T.NONE


def wall(h=30, w=40):
    kind = np.full((h, w), K['wall'], np.uint8)
    return {'kind': kind, 'out': np.zeros((h, w), np.int8), 'colour': np.full((h, w, 3), .5, np.float16)}


def put(a, box, kind, colour=None):
    y0, x0, y1, x1 = box
    a['kind'][y0:y1, x0:x1] = K[kind]
    if colour is not None:
        a['colour'][y0:y1, x0:x1] = colour


def window(box, what='window'):
    t = T.blank(what, box, K[T.FILL[what]])
    t['rim'] = 1
    return t


def answer(today, *things):
    t = np.array(list(things), T.ROW) if things else np.zeros(0, T.ROW)
    return M.mixed(today, today, t, np.zeros(len(t)))


# only windows are taken: a sign, a door and a group of the things net leave no trace
a = wall()
got = answer(a, window((2, 2, 10, 10), 'sign'), window((12, 2, 28, 10), 'door'))
assert (got['kind'] == a['kind']).all()
# and a window goes on
got = answer(a, window((5, 5, 15, 12)))
assert (got['kind'][6:14, 6:11] == K['glass']).all() and got['kind'][5, 5] == K['frame']

# the cells' ragged window, two cells off: its leftover is wall, in the wall's colour
a = wall()
put(a, (7, 7, 17, 14), 'glass', .1)
got = answer(a, window((5, 5, 15, 12)))
left = got['kind'].copy()
left[5:15, 5:12] = K['wall']
assert (left == K['wall']).all(), np.argwhere(left != K['wall'])
assert np.allclose(got['colour'][16, 13], .5) and got['cleared'][16, 13]

# a wide window of which the placed one covers a small part stays: never a hole. Only the ring next to the new window goes
a = wall()
put(a, (5, 10, 15, 36), 'glass')
got = answer(a, window((5, 5, 15, 11)))
assert (got['kind'][5:15, 12:36] == K['glass']).all()
assert (got['kind'][6:14, 11] == K['wall']).all()

# two sashes over one joined blob: both count, so what bridges them goes
a = wall()
put(a, (5, 5, 15, 21), 'glass')
got = answer(a, window((5, 5, 15, 12)), window((5, 14, 15, 21)))
assert (got['kind'][5:15, 12:14] == K['wall']).all()

# a sign the cells show stays, under a window too; a door is kept and a window mostly on it is dropped
a = wall()
put(a, (8, 6, 11, 11), 'sign')
put(a, (18, 2, 28, 10), 'door')
got = answer(a, window((5, 5, 15, 12)), window((18, 2, 28, 10)))
assert (got['kind'][8:11, 6:11] == K['sign']).all()
assert (got['kind'][18:28, 2:10] == K['door']).all() and (got['of'][18:28, 2:10] == -1).all()

# the ragged window's casing stays when the new one brings none, goes when it brings its own; a cornice that runs on stays
a = wall()
put(a, (2, 0, 4, 40), 'trim')
put(a, (6, 6, 18, 15), 'trim')
put(a, (7, 7, 17, 14), 'glass')
got = answer(a, window((6, 6, 16, 13)))
assert (got['kind'][17, 6:15] == K['trim']).all() and (got['kind'][6:18, 14] == K['trim']).all()
t = window((6, 6, 16, 13))
t['case'], t['cw'] = K['frame'], 1
got = answer(a, t)
assert (got['kind'][2:4] == K['trim']).all() and not (got['kind'][4:] == K['trim']).any()

# what is left of a ragged window in a wall of trim becomes trim, in its colour and depth
a = wall()
a['kind'][:], a['out'][:] = K['trim'], 2
put(a, (7, 7, 17, 14), 'glass', .1)
got = answer(a, window((5, 5, 15, 12)))
assert got['kind'][16, 13] == K['trim'] and got['out'][16, 13] == 2 and np.allclose(got['colour'][16, 13], .5)

# cells no window touches are today's, to the value
a = wall()
put(a, (2, 30, 12, 38), 'glass', .1)
got = answer(a, window((15, 5, 25, 12)))
assert (got['kind'][:13] == a['kind'][:13]).all() and (got['colour'][:13] == a['colour'][:13]).all()

# a band that touches the ragged window but runs on past it is a cornice, not casing
a = wall()
put(a, (6, 0, 7, 40), 'trim')
put(a, (7, 7, 17, 14), 'glass')
t = window((8, 8, 18, 15))
t['case'], t['cw'] = K['frame'], 1
assert (answer(a, t)['kind'][6, :7] == K['trim']).all() and (answer(a, t)['kind'][6, 16:] == K['trim']).all()

# a window mostly on a door is that door misread: nothing of it is painted, also not beside the door
a = wall()
put(a, (5, 5, 25, 12), 'door')
got = answer(a, window((8, 8, 22, 15)))
assert (got['kind'] == a['kind']).all()
# metalwork, a shutter and an awning are the cells' own too
for k in ('metalwork', 'shutter', 'awning'):
    a = wall()
    put(a, (8, 3, 10, 14), k)
    assert (answer(a, window((5, 5, 15, 12)))['kind'][8:10, 3:14] == K[k]).all(), k
print('ok')
