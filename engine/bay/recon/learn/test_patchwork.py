import unittest

import numpy as np

import check_patchwork as patchwork
import measured
import shapes
from sheets import KINDS, oklab


class Patchwork(unittest.TestCase):
    def test_same_trim_and_distinct_accent(self):
        # Separate shapes even where the trim is all one paint.
        label = dict(kind=np.full((1, 12), KINDS.index('trim')), out=np.repeat([[0, 1, 2]], 4, axis=1),
                     sure=np.ones((1, 12)))

        def rows(colours):
            lab = np.array([[.6, a, 0] for a in colours])
            return dict(colour=np.repeat(shapes.linear(lab)[None], 4, axis=1))

        label.update(rows([0, 0, .1]))
        plain = patchwork.samples(label, label)
        patches = patchwork.samples(label, rows([-.04, 0, .1]))
        lost = patchwork.samples(label, rows([0, 0, 0]))
        before = {'a': patches}
        self.assertFalse(patchwork.check(before, before))
        self.assertTrue(patchwork.check(before, {'a': plain}))
        self.assertFalse(patchwork.check(before, {'a': lost}))
        self.assertEqual(patchwork.rates({'a': patches, 'b': np.tile(plain, (10, 1))}), (.5, 0))

        # A different kind is outside both denominators.
        other = patches[:1].copy()
        other[0, 6] = KINDS.index('door')
        self.assertEqual(patchwork.rates({'a': np.vstack((plain, other))}), (0, 0))
        with self.assertRaisesRegex(ValueError, 'Different labelled'):
            patchwork.check(before, {'a': plain[:-1]})
        patches[1, 4] = np.nan
        with self.assertRaisesRegex(ValueError, 'Non-finite'):
            patchwork.check({'a': plain}, before)


class FrontPalette(unittest.TestCase):
    def test_no_usable_view_keeps_the_original_paint(self):
        owner = np.zeros((1, 8), int)
        rgb = np.broadcast_to([.18, .3, .21], (1, 8, 3)).astype(np.float16)
        net = dict(kind=np.full_like(owner, KINDS.index('wall')), out=owner, colour=rgb)
        table = {0: (np.zeros((1, 3)), np.zeros(1))}
        tables = [(table, np.array([8]))]
        result, _ = measured.front(tables, measured.solve(tables), [(net, owner)], [net])
        np.testing.assert_array_equal(result[0]['colour'], rgb)

    def test_agreement_adds_support_even_under_different_exposures(self):
        views = {}
        for i, light in enumerate((.4, .7, 1.)):
            rgb = np.full((4, 3), .3)
            rgb[1, 0] = (.1, .3, .7)[i]
            views[i] = np.log(rgb * light), np.array([1, 1, i == 0, 0])
        weight, count = measured.support(views, np.full(4, 8))
        np.testing.assert_array_equal(count, [3, 3, 1, 0])
        self.assertGreater(weight[0], weight[1])
        self.assertGreater(weight[0], weight[2])
        self.assertEqual(weight[3], 0)

    def test_walls_share_pale_trim_but_keep_small_accents(self):
        owner = np.repeat(np.arange(3), [100, 16, 4])[None]
        kinds = np.array([KINDS.index(k) for k in ('wall', 'trim', 'door')])[owner]
        net = dict(kind=kinds, out=np.zeros_like(kinds), colour=np.full((*owner.shape, 3), .7 ** 3))
        answers = [(net, owner)] * 2
        tables = []
        for cast, accent in [(.023, [.55, .15, .06]), (-.023, [.55, -.04, -.12])]:
            colours = shapes.linear(np.array([[.7, 0, 0], [.7, cast, 0], accent]))
            views = {i: (np.log(colours * light), np.ones(3)) for i, light in enumerate((.6, 1., 1.4))}
            tables.append((views, np.bincount(owner.ravel())))
        solved = measured.solve(tables)
        nets = [net, net]
        gain, neutral = measured.balance(tables, solved, answers, nets)
        old = [measured.repaint(net, owner, c, gain, net, neutral=n) for c, n in zip(solved, neutral)]
        new, _ = measured.front(tables, solved, answers, nets)

        def trim_gap(pair):
            a, b = [oklab(p['colour'][0, 100])[1:] for p in pair]
            return np.linalg.norm(a - b)

        self.assertGreater(trim_gap(old), .02)
        self.assertLess(trim_gap(new), .01)
        red, blue = [oklab(p['colour'][0, -1]) for p in new]
        self.assertGreater(red[1], .1)
        self.assertLess(blue[2], -.1)

    def test_a_crowd_of_pink_frames_cannot_turn_brown_brick_pink(self):
        self.check_wall([.7, .031, .032], [.7, .05, .002])

    def test_repeated_small_greys_do_not_erase_a_whole_wall(self):
        self.check_wall([.7, -.025, -.015], [.7, 0, 0])

    def check_wall(self, wall, frame):
        # A large wall in one mass, many small frames in another.
        # Together the frames have more votes, but the wall has its own evidence.
        answers, tables = [], []
        for name, sizes, colour in [('wall', [100], wall), ('frame', [10] * 12, frame)]:
            owner = np.repeat(np.arange(len(sizes)), sizes)[None]
            net = dict(kind=np.full_like(owner, KINDS.index(name)), out=np.zeros_like(owner),
                       colour=np.broadcast_to(shapes.linear(np.array(frame)), (*owner.shape, 3)))
            answers.append((net, owner))
            rgb = shapes.linear(np.tile(colour, (len(sizes), 1)))
            tables.append(({i: (np.log(rgb), np.ones(len(sizes))) for i in range(3)}, np.array(sizes)))
        walls, _ = measured.front(tables, measured.solve(tables), answers, [s for s, _ in answers])
        np.testing.assert_allclose(oklab(walls[0]['colour'][0, 0])[1:], wall[1:], atol=.002)
        if not any(frame[1:]):
            np.testing.assert_allclose(oklab(walls[1]['colour'][0, 0])[1:], 0, atol=.002)


if __name__ == '__main__':
    unittest.main()
