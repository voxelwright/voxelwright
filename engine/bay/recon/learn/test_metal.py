import pathlib
import sys
import unittest

import numpy as np

HERE = pathlib.Path(__file__).parent
sys.path[:0] = [str(HERE), str(HERE.parent), str(HERE.parent.parent)]
import answer_cells  # noqa: E402
import block  # noqa: E402
import check_metal  # noqa: E402
import metal  # noqa: E402
from sheets import KINDS  # noqa: E402

WALL, TRIM, GLASS, FRAME, IRON, NOT = (KINDS.index(k) for k in ('wall', 'trim', 'glass', 'frame', 'metalwork', 'not the building'))
FOOT = 100


def net(wide=30, out=10, row=50, x=20):
    """A wall with a window and, over it, the box the net makes of a platform with its railing."""
    s = dict(kind=np.full((128, 80), WALL, np.uint8), out=np.zeros((128, 80), np.int8), colour=np.full((128, 80, 3), .5, np.float16))
    s['kind'][40:56, 30:42], s['out'][40:56, 30:42], s['colour'][40:56, 30:42] = GLASS, -2, .1
    s['chance'] = np.zeros((128, 80, len(KINDS)), np.float32)
    s['chance'][..., WALL] = .2
    s['chance'][40:56, 30:42, GLASS] = .4
    box = slice(row - 8, row + 2), slice(x, x + wide)
    s['kind'][box], s['out'][box], s['colour'][box] = IRON, out, .3
    s['chance'][..., IRON][box] = .9
    return s


def found(**how):
    s = net(**how)
    return metal.bands(s['kind'], s['out'], FOOT)


class Bands(unittest.TestCase):
    def test_platform(self):
        (floor, a, b, _), = found()
        self.assertTrue(42 <= floor < 52 and (a, b) == (20, 50))

    def test_not_an_escape(self):
        self.assertEqual(found(wide=12), [])            # a window box
        self.assertEqual(found(out=3), [])              # a gate or grille flat on the wall
        self.assertEqual(found(row=115), [])            # the ground floor
        s = net(x=45)
        s['kind'][:, 45:][s['kind'][:, 45:] != IRON] = NOT      # it hangs on the house next door
        s['kind'][:, 40:45] = NOT
        self.assertEqual(metal.bands(s['kind'], s['out'], FOOT), [])

    def test_seam(self):
        s = net(row=8, out=3)
        self.assertEqual(metal.beneath(s, FOOT)['bands'], [])
        self.assertEqual(metal.beneath(s, FOOT)['seams'], [(0, 20, 50)])
        self.assertIsNone(metal.beneath(net(row=40, out=3), FOOT))


class Beneath(unittest.TestCase):
    def test_wall_and_window_are_whole(self):
        got = metal.beneath(net(), FOOT)
        self.assertFalse((got['kind'] == IRON).any())
        self.assertTrue((got['kind'][40:56, 30:42] == GLASS).all())
        self.assertTrue((got['out'][40:56, 30:42] == -2).all())
        self.assertTrue((got['out'][42:52, 20:30] == 0).all())

    def test_shopfront_is_left(self):
        s = net(row=95)
        s['kind'][100:] = TRIM
        self.assertFalse(metal.beneath(s, FOOT)['zone'][100:].any())

    def test_mend_changes_only_what_the_iron_hid(self):
        s = net()
        s['escape'] = metal.beneath(s, FOOT)
        r = np.random.default_rng(0)
        answer = {k: s[k].copy() for k in ('kind', 'out', 'colour')} | {'guessed': np.zeros((128, 80), bool)}
        answer['colour'] = r.random(answer['colour'].shape).astype(np.float16)
        answer['colour'][s['kind'] == GLASS] = .125
        answer['kind'][60:90, 60:78], answer['colour'][60:90, 60:78] = GLASS, .75       # a larger pane elsewhere
        s['escape']['kind'][60:90, 60:78] = GLASS
        before = {k: v.copy() for k, v in answer.items()}
        metal.mend(answer, s)
        hid = s['kind'] == IRON
        for k in ('kind', 'out', 'colour'):
            self.assertTrue((answer[k][~hid] == before[k][~hid]).all(), k)
        self.assertTrue((answer['colour'][hid & (answer['kind'] == GLASS)] == .125).all())      # the rest of its pane
        self.assertTrue(answer['guessed'][hid].all())


def scene():
    """Five views of a flat wall, with two light lines 1 m before it: the floor of a platform at 5 m and its rail at 5.9 m."""
    wall = metal.Wall({'front': [[0, 0], [12, 0]], 'y': [0, 10]})
    a, y = (np.arange(12 * 80) + .5) / 80, 10 - (np.arange(10 * 80) + .5) / 80
    shots = []
    for s in (1., 3.5, 6., 8.5, 11.):
        eye = np.array([s, 2.5, 12.])
        t = (12. - 1) / 12                                           # where the ray to the wall passes the plane of the iron
        S, Y = eye[0] + t * (a - eye[0]), eye[1] + t * (y - eye[1])
        line = ((abs(Y - 5) < .03) | (abs(Y - 5.9) < .03))[:, None] & ((S > 4) & (S < 8))[None]
        grey = np.random.default_rng(int(s)).normal(90, 4, line.shape)
        rgb = np.repeat(np.where(line, 190, grey)[..., None], 3, 2).astype(np.uint8)
        shots.append((eye, rgb, np.ones(line.shape, bool)))
    return wall, shots


class Place(unittest.TestCase):
    def test_floor_rail_ends_and_stand_out(self):
        wall, shots = scene()
        tries, _, _ = metal.place(wall, shots, 3.7, 8.3, 5.2)
        y, rail, s0, s1, out, *_ = max(tries, key=lambda t: t[6] + t[7])
        for got, want in ((y, 5), (rail, 5.9), (s0, 4), (s1, 8), (out, 1)):
            self.assertLess(abs(got - want), .11)

    def test_camera(self):
        wall, want = metal.Wall({'front': [[0, 0], [4, 0], [4, 1], [8, 1]], 'y': [0, 5]}), np.array([3., 2.5, 11.])
        a = (np.arange(90) + .5) / 10
        s, d = wall.at(a)
        ray = np.zeros((50, 90, 3), np.float32)
        turned = (a > 4) & (a < 5)                                  # on the return the sheet's own axes are turned
        for i in range(50):
            p = np.stack([s, np.full(90, 5 - (i + .5) / 10), d], 1) - want
            ray[i] = np.where(turned[:, None], np.stack([p[:, 2], p[:, 1], -p[:, 0]], 1), p)
        self.assertTrue(np.allclose(metal.camera(wall, ray, np.ones((50, 90), bool)), want, atol=.01))


def joined(cells):
    cells = set(map(tuple, cells))
    todo, many = [next(iter(cells))], len(cells)
    cells.discard(todo[0])
    seen = 1
    while todo:
        x, y, z = todo.pop()
        for q in ((x + 1, y, z), (x - 1, y, z), (x, y + 1, z), (x, y - 1, z), (x, y, z + 1), (x, y, z - 1)):
            if q in cells:
                cells.discard(q)
                todo.append(q)
                seen += 1
    return seen == many


def built():
    """One guessed escape of two floors before a flat wall, with no picture to place it by."""
    wall = metal.Wall({'front': [[0, 0], [12, 0]], 'y': [0, 12]})
    group = [dict(y=y, rail=.9, s0=3., s1=7., out=1., seen=False, clear=0., mass=0, back=0.) for y in (7.5, 4.)]
    answer = dict(kind=np.full((120, 120), WALL, np.uint8), out=np.zeros((120, 120), np.int8))
    return metal.draw(group, [wall], [[]], [answer])


class Bars(unittest.TestCase):
    along = np.array([.8, .6])          # no street runs with the cells

    def wall(self):
        s, y = np.meshgrid(np.arange(-.5, 12.5, .03), np.arange(0, 12, .1))
        n = np.array([-self.along[1], self.along[0]])
        return {tuple(c) for d in (-.05, -.12, -.2) for c in np.floor(np.c_[(s[..., None] * self.along + d * n)[..., 0].ravel(), y.ravel() + .01,
                (s[..., None] * self.along + d * n)[..., 1].ravel()] * 10).astype(int).tolist()}

    def test_one_piece_with_the_wall(self):
        wall = self.wall()
        cells, guessed = metal.cells_of(built(), [0, 0], self.along, wall)
        self.assertTrue(guessed.all())
        self.assertFalse(wall & set(map(tuple, cells.tolist())))
        self.assertTrue(joined(wall | set(map(tuple, cells.tolist()))))

    def test_bracket_hangs_clear_of_the_wall(self):
        bars, wall = built(), self.wall()
        only, _ = metal.cells_of(bars[bars[:, 6] == metal.PARTS.index('bracket')], [0, 0], self.along, wall)
        self.assertGreater(len(only), 20)
        self.assertFalse(any((x + a, y + b, z + c) in wall for x, y, z in only.tolist() for a, b, c in metal.SIDES))

    def test_seen_beats_guessed(self):
        bar = [0, 1, 1, 1, 1, 1, 0]
        _, guessed = metal.cells_of([bar + [1], bar + [0]], [0, 0], self.along)
        self.assertFalse(guessed.any())

    def test_railing_is_open_and_a_box_is_not(self):
        front = {'along': self.along.tolist(), 'origin': [0, 0]}
        bars = built()
        cells, _ = metal.cells_of(bars, [0, 0], self.along)
        (a, b, y, up, _), *_ = sorted(check_metal.platforms(bars), key=lambda p: p[2])
        self.assertEqual((a, b, y), (3, 7, 4))
        band = check_metal.square(cells, np.full(len(cells), 12), front, 3.1, 6.9, 4.1, up - .01)
        self.assertGreater((band != 12).mean(), check_metal.OPEN)
        s, h = np.meshgrid(np.arange(3, 7, .04), np.arange(4, 5, .05))
        n = np.array([-self.along[1], self.along[0]])
        g = s.ravel()[:, None] * self.along + n
        box = np.unique(np.floor(np.c_[g[:, 0], h.ravel(), g[:, 1]] * 10).astype(int), axis=0)
        band = check_metal.square(box, np.full(len(box), 12), front, 3.1, 6.9, 4.1, up - .01)
        self.assertLess((band != 12).mean(), .05)


class Fold(unittest.TestCase):
    def test_iron_is_added_and_the_wall_keeps_its_cells(self):
        spec = dict(origin=[0, 0], along=[1, 0], colours=block.PLAIN, marks=[], masses=[dict(y=[0., 3.], front=[[0, -2], [0, 0], [4, 0], [4, -2]])])
        h, n = 30, 80
        answer = dict(kind=np.full((h, n), WALL, np.uint8), out=np.zeros((h, n), np.int8), colour=np.full((h, n, 3), .5, np.float16))
        (xyz, kinds, _), _ = answer_cells.front(spec, {0: dict(answer)})
        before = dict(zip(map(tuple, xyz.tolist()), kinds.tolist()))
        bars = np.array([[1, 2, -.1, 1, 2, .9, 1, 1], [2, 2, -.1, 2, 2, .9, 1, 0]], np.float32)
        (xyz, kinds, source), report = answer_cells.front(spec, {0: answer | {'bars': bars, 'iron': np.array([.1, .1, .1], np.float16)}})
        after = dict(zip(map(tuple, xyz.tolist()), kinds.tolist()))
        self.assertEqual(len(xyz), len(after))
        self.assertTrue(all(after[p] == k for p, k in before.items()))
        iron = np.array([tuple(p) not in before for p in xyz.tolist()])
        self.assertEqual((iron.sum(), report[0]['iron']), (18, 18))
        self.assertEqual({k & 15 for k in kinds[iron].tolist()}, {12})
        self.assertEqual(len(set(source[iron].tolist())), 2)          # one bar is seen, one is guessed


if __name__ == '__main__':
    unittest.main()
