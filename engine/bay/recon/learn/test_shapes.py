import pathlib
import sys
import unittest

import numpy as np

sys.path.insert(0, str(pathlib.Path(__file__).parent))
import measured  # noqa: E402
import shapes  # noqa: E402
from sheets import KINDS, PX, agree, drawn, parts, patchiness, tidy  # noqa: E402

WALL, TRIM, GLASS, FRAME, SIGN = (KINDS.index(k) for k in ('wall', 'trim', 'glass', 'frame', 'sign'))


def wall():
    """Two windows, each a ring of trim round a frame with a bar across, and a sign."""
    s = {'kind': np.full((40, 60), WALL, np.uint8), 'out': np.zeros((40, 60), np.int8), 'colour': np.full((40, 60, 3), (.2, .4, .4), np.float16)}

    def box(y0, x0, y1, x1, kind, out, colour):
        s['kind'][y0:y1, x0:x1], s['out'][y0:y1, x0:x1], s['colour'][y0:y1, x0:x1] = kind, out, colour
    for x in (5, 30):
        box(5, x, 27, x + 16, TRIM, 1, (.8, .8, .7))
        box(7, x + 2, 25, x + 14, FRAME, -1, (.1, .1, .1))
        box(8, x + 3, 15, x + 13, GLASS, -2, (.05, .1, .2))
        box(16, x + 3, 24, x + 13, GLASS, -2, (.05, .1, .2))
    box(32, 20, 36, 40, SIGN, 1, (.7, .1, .1))
    return s | {'sure': np.ones((40, 60), np.float16), 'shown': np.ones((40, 60), bool)}


def ragged(s, seed=0):
    """The same wall as a net says it: one cell in twelve wrong, and no two cells of one colour."""
    r = np.random.default_rng(seed)
    a = {k: s[k].copy() for k in ('kind', 'out', 'colour')}
    off = r.random(a['kind'].shape) < .08
    a['kind'][off] = np.roll(a['kind'], 1, 1)[off]
    a['kind'][r.random(off.shape) < .02] = TRIM
    a['colour'] = np.clip(a['colour'] * r.normal(1, .15, off.shape + (1,)) + r.normal(0, .01, off.shape + (3,)), 0, 1).astype(np.float16)
    return a


class Shapes(unittest.TestCase):
    def test_a_wall_of_shapes_comes_back_as_it_was(self):
        s = wall()
        got, n = shapes.shapes(s, count=True)
        np.testing.assert_array_equal(got['kind'], s['kind'])
        np.testing.assert_array_equal(got['out'], s['out'])
        np.testing.assert_allclose(got['colour'].astype(float), s['colour'].astype(float), atol=.003)
        self.assertLessEqual(n, 13)          # 10 were painted; strips for every side of every ring would be 24

    def test_a_ragged_answer_gets_straight_edges_and_one_colour_a_shape(self):
        s = wall()
        a = ragged(s)
        got = shapes.shapes(a)
        self.assertEqual({k: str(got[k].dtype) for k in got}, {'kind': 'uint8', 'out': 'int8', 'colour': 'float16'})
        self.assertGreater(tidy(a['kind'], a['colour'])['speckle'], .25)
        self.assertLess(tidy(got['kind'], got['colour'])['speckle'], .02)
        self.assertGreater(agree(got, s)['same kind'], .98)
        self.assertEqual(parts(got, s)['joined'], 0)
        self.assertGreater(drawn(got, s), drawn(a, s) + .2)

    def test_a_cap_keeps_what_matters_most(self):
        s = wall()
        got, n = shapes.shapes(s, cap=5, count=True)
        self.assertLessEqual(n, 5)
        self.assertGreater(agree(got, s)['same kind'], .85)

    def test_a_bar_that_wins_every_other_cell_is_whole_when_the_chances_are_told(self):
        s = wall()
        a = {k: s[k].copy() for k in ('kind', 'out', 'colour')}
        a['kind'][15, 8:18:2] = GLASS          # its colour and depth are the bar's all along
        chance = np.eye(len(KINDS), dtype=np.float16)[a['kind']]
        cheap = {**shapes.COST, 'shape': 4.}
        self.assertEqual(parts(shapes.shapes(a, cheap), s)['joined'], 1)
        chance[15, 8:18:2, FRAME] = .9         # glass won by a hair there
        chance[15, 9:18:2, GLASS] = .02
        self.assertEqual(parts(shapes.shapes({**a, 'chance': chance}, cheap), s)['joined'], 0)

    def test_what_nobody_knows_costs_no_shape(self):
        s = wall()
        s['kind'][0:3, 10:50] = 0
        got, n = shapes.shapes(s, count=True)
        self.assertEqual(n, shapes.shapes(wall(), count=True)[1])
        self.assertTrue((got['kind'] > 0).all())

    def test_the_best_rectangles(self):
        g = np.full((12, 20), -1.)
        g[2:6, 3:7] = 1
        g[2:6, 12:18] = 1
        self.assertEqual([tuple(map(float, r)) for r in shapes.best(g, 3)], [(24, 2, 12, 6, 18), (16, 2, 3, 6, 7)])
        self.assertEqual(shapes.best(g, 30), [])


class Measured(unittest.TestCase):
    def test_the_paint_comes_back_from_views_of_different_light(self):
        """Five views, each with its own cast, two with a tree in front of one window, the cells shifted by their depth."""
        s, r = wall(), np.random.default_rng(1)
        h, w = s['kind'].shape
        owner, n = shapes.pieces(s)
        gains = np.exp(r.normal(0, .3, (5, 3)))
        gains /= np.exp(np.median(np.log(gains), 0))
        ray = np.array([(a, .1, np.sqrt(1 - .01 - a * a)) for a in (-.6, -.3, 0, .3, .6)])
        rgb = np.zeros((5, h * PX, w * PX, 3), np.uint8)
        y, x = np.mgrid[:h * PX, :w * PX]
        for v in range(5):
            light = np.zeros((h * PX, w * PX, 3))
            for out in np.unique(s['out']):           # from the back to the front: what each line of sight meets first
                px, py = x + out * PX * ray[v, 0] / ray[v, 2], y - out * PX * ray[v, 1] / ray[v, 2]
                cy, cx = np.clip(py // PX, 0, h - 1).astype(int), np.clip(px // PX, 0, w - 1).astype(int)
                hit = s['out'][cy, cx] == out
                light[hit] = s['colour'][cy, cx][hit]
            if v < 2:
                light[40:230, 30:180] = (.02, .06, .01)
            c = np.clip(light * gains[v] * .5, 0, 1)
            rgb[v] = np.round(255 * np.where(c <= .0031308, c * 12.92, 1.055 * c ** (1 / 2.4) - .055))
        sheet = {'rgb': rgb, 'seen': np.ones(rgb.shape[:3], bool), 'ray': np.broadcast_to(ray[:, None, None], (5, h, w, 3))}
        solved = measured.solve([measured.look(sheet, list('abcde'), owner, s['out'].astype(float))])
        gain = measured.anchor(solved, [(s, owner)])
        np.testing.assert_allclose(gain, np.log(2), atol=.12)
        got = measured.repaint({**s, 'colour': s['colour'] * 0 + .3}, owner, solved[0], gain, same=.02)
        self.assertLess(np.median(np.abs(got['colour'].astype(float) - s['colour'])), .03)
        red = got['colour'][34, 30]
        self.assertGreater(red[0], 4 * red[1])

    def test_a_tree_in_front_says_nothing_about_the_wall(self):
        """One view whose left half is a tree: with the tree hidden the wall is its own grey, without it the green leaks in."""
        h, w = 6, 8
        s = {'kind': np.full((h, w), KINDS.index('wall'), np.uint8), 'out': np.zeros((h, w), np.int8), 'colour': np.full((h, w, 3), .3, np.float16)}
        owner, _ = shapes.pieces(s)
        rgb = np.full((1, h * PX, w * PX, 3), 128, np.uint8)
        rgb[0, :, :w * PX // 2 + 8] = (20, 120, 20)         # most of the wall behind leaves
        sheet = {'rgb': rgb, 'seen': np.ones(rgb.shape[:3], bool), 'ray': np.broadcast_to(np.array([0, 0, 1.]), (1, h, w, 3))}
        hide = np.zeros(rgb.shape[:3], bool)
        hide[0, :, :w * PX // 2 + 8] = True
        out = s['out'].astype(float)
        green = measured.look(sheet, ['a'], owner, out)[0]['a'][0][0]
        clear = measured.look(sheet, ['a'], owner, out, hide)[0]['a'][0][0]
        self.assertGreater(green[1] - green[0], 1)
        self.assertLess(abs(clear[1] - clear[0]), .05)

    def test_one_paint_for_one_surface_unless_the_colours_say_two(self):
        def front(colours):
            s = {'kind': np.full((2, len(colours)), KINDS.index('wall'), np.uint8), 'out': np.zeros((2, len(colours)), np.int8)}
            s['colour'] = np.repeat(np.array(colours, np.float16)[None], 2, 0)
            return s
        patches = front([[.5, .5, .5], [.52, .5, .5], [.5, .5, .52], [.5, .52, .5]])           # shade and noise on one grey
        # each patch of the same size: no cell of the front is further than .02 from the middle
        one = measured.onepaint([patches], .01)[0]['colour'].astype(float)
        self.assertEqual(len(np.unique(one.reshape(-1, 3), axis=0)), 1)
        two = measured.onepaint([front([[.5, .5, .5]] * 3 + [[.1, .5, .1]] * 3)], .01)[0]['colour'].astype(float)
        self.assertEqual(len(np.unique(two.reshape(-1, 3), axis=0)), 2)

    def test_patchiness_flags_a_wall_painted_in_near_colours(self):
        def wall_of(colours):
            s = {'kind': np.full((12, 12 * len(colours)), KINDS.index('wall'), np.uint8), 'out': np.zeros((12, 12 * len(colours)), np.int8)}
            s['colour'] = np.concatenate([np.full((12, 12, 3), c, np.float16) for c in colours], 1)
            return s
        plain, patchy = wall_of([.5] * 6), wall_of([.30, .36, .42, .48, .54, .60])
        self.assertLessEqual(patchiness(plain['kind'], plain['out'], plain['colour']), 1.5 * 100 / (12 * 72 / 100))
        self.assertGreater(patchiness(patchy['kind'], patchy['out'], patchy['colour']), 3 * patchiness(plain['kind'], plain['out'], plain['colour']))

    def test_lightness_from_the_net_hue_from_the_photographs(self):
        s = wall()
        owner, n = shapes.pieces(s)
        solved = np.full((n, 4), np.log(.02))
        solved[:, 0] = np.log(.08)            # everything seen red and in deep shade
        net = {'colour': np.full(s['colour'].shape, .4)}
        got = measured.repaint(s, owner, solved, np.zeros(3), net=net)['colour'][0, 0].astype(float)
        self.assertGreater(got[0], 2.5 * got[1])
        self.assertGreater(got @ measured.Y, .12)

    def test_the_net_moves_the_light_halfway(self):
        s = wall()
        owner, n = shapes.pieces(s)
        solved = np.full((n, 4), np.log(.2))
        gain = measured.halfway([solved], [(s, owner)], [{'colour': np.full(s['colour'].shape, .8)}], np.zeros(3))
        np.testing.assert_allclose(gain, np.log(2), atol=.01)

    def test_a_shape_no_view_shows_takes_the_colour_of_its_kind(self):
        s = wall()
        owner, n = shapes.pieces(s)
        solved = np.full((n, 4), np.log(.5))
        solved[owner[10, 12]] = np.nan        # one pane
        solved[owner[34, 30]] = np.nan        # the only sign
        got = measured.repaint(s, owner, solved, np.zeros(3))['colour']
        np.testing.assert_allclose(got[10, 12].astype(float), .5, atol=.01)
        np.testing.assert_allclose(got[34, 30].astype(float), (.7, .1, .1), atol=.01)


class Counts(unittest.TestCase):
    def test_shade_is_one_paint_and_another_hue_is_two(self):
        wall, kinds, size = [.7, 0, 0], np.array([1, 1]), np.array([9, 4])
        self.assertEqual(list(shapes.alike(np.array([wall, [.63, 0, 0]]), kinds, size, .05)), [0, 0])
        self.assertEqual(list(shapes.alike(np.array([wall, [.7, .07, 0]]), kinds, size, .05)), [0, 1])

    def test_speckle_is_colour_change_inside_a_part_only(self):
        s = wall()
        self.assertEqual(tidy(s['kind'], s['colour'])['speckle'], 0)
        self.assertNotIn('speckle', tidy(s['kind']))

    def test_parts_counts_what_is_lost(self):
        s = wall()
        self.assertEqual(parts(s, s), {'panes': 4, 'missed': 0, 'joined': 0, 'signs': 1, 'signs lost': 0, 'ways': 0, 'ways lost': 0, 'false': 0})
        a = {k: q.copy() for k, q in s.items()}
        a['kind'][15, 8:18] = GLASS         # one bar gone
        a['kind'][32:36, 20:40] = WALL      # the sign gone
        a['kind'][30:34, 50:55] = SIGN      # and one where there is none
        a['kind'][7:25, 32:44] = FRAME      # a window boarded up
        got = parts(a, s)
        self.assertEqual((got['joined'], got['signs lost'], got['false'], got['missed']), (1, 1, 1, 2))

    def test_drawn_forgives_one_cell_but_not_a_ragged_edge(self):
        s = wall()
        self.assertEqual(drawn(s, s), 1)
        moved = {k: np.roll(q, 1, 1) for k, q in s.items()}
        self.assertGreater(drawn(moved, s), .95)
        torn = {k: q.copy() for k, q in s.items()}
        torn['kind'][6:26:2, [5, 20, 30, 45]] = WALL
        self.assertLess(drawn(torn, s), drawn(moved, s))


if __name__ == '__main__':
    unittest.main()
