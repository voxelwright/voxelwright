"""Small synthetic street, no photographs, models or game needed."""
from concurrent.futures import Future
import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

import numpy as np

import street
import answer_cells as ac
import block
from sheets import PX


class Street(unittest.TestCase):
    def setUp(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.path = self.root / 'T-0.npz'
        self.path.with_suffix('.views').write_text('12 13')
        self.rgb = np.full((2, 12 * PX, 20 * PX, 3), 150, np.uint8)
        self.seen = np.ones(self.rgb.shape[:-1], bool)
        self.ray = np.zeros((2, 12, 20, 3), np.float16)
        self.ray[..., 2] = 1

    def test_reserved_before_open(self):
        # There is no archive, so any attempt to open the photos fails this test.
        with self.assertRaisesRegex(ValueError, 'reserved'):
            street.read(self.path, {'13'})
        self.path.with_suffix('.views').unlink()
        with self.assertRaises(FileNotFoundError):
            street.read(self.path, set())

    def test_shop_meets_local_pavement_without_moving_measured_cells(self):
        xyz = np.array([[2, 10, 3], [2, 10, 2], [2, 11, 3]], np.int32)
        supplied = xyz, np.array([0, 10, 11], np.int32), np.ones(3, np.uint8)
        bottom = xyz[:, 1] == 10
        self.assertIs(block.pavement.extend(supplied, bottom, np.array([10, 12])), supplied)
        new, kinds, source = block.pavement.extend(supplied, bottom, np.array([7, 9]))
        np.testing.assert_array_equal(new[:3], xyz)
        self.assertEqual(new[:, 1].tolist(), [10, 10, 11, 7, 8, 9, 9])
        self.assertEqual(kinds.tolist(), [0, 10, 11, 0, 0, 0, 10])
        self.assertEqual(source.tolist(), [1, 1, 1] + [ac.GUESSED] * 4)

    def test_missing_mass_is_not_a_plain_wall(self):
        folder = self.root / 'fronts'
        folder.mkdir()
        (folder / 'index.json').write_text(json.dumps(dict(fronts=[dict(id='T', file='T.json')])))
        (folder / 'T.json').write_text(json.dumps(dict(masses=[{}, dict(slab=True), {}])))
        with self.assertRaisesRegex(ValueError, 'T-2'):
            street.check_fronts(self.root, {'T': [self.path]})
        street.check_fronts(self.root, {'T': [self.path, self.root / 'T-2.npz']})

    def test_covered_cells_take_the_most_frequent_visible_wall_paint(self):
        colours = np.array([[.1, .2, .3, .2, .3, .3, .3]], np.float16)
        answer = dict(kind=np.array([[1, 1, 3, 1, 3, 3, 3]], np.uint8),
                      colour=np.repeat(colours[..., None], 3, axis=2), out=np.ones((1, 7), np.int8))
        street.infill(answer, np.array([[False] * 6 + [True]]))
        np.testing.assert_array_equal(answer['colour'][0, -1], answer['colour'][0, 1])
        self.assertEqual(answer['out'][0, -1], 0)

    def test_dominant_green_does_not_turn_neutral_paint_pink(self):
        # Two masses share the same three photographs. Neither alone shows 20 shapes.
        # Both grey and green pieces have the same kind. The net underestimates the green.
        owner = np.arange(48).reshape(1, 48) // 4
        rgb = np.array([[.07, .19, .12]] * 10 + [[.6, .6, .6]] * 2)
        net = dict(kind=np.ones_like(owner), out=np.zeros_like(owner), colour=np.full((1, 48, 3), .25))
        answers = [(net, owner)] * 2
        tables = []
        for _ in answers:
            views = {}
            for name, light in enumerate(([.6, .7, .9], [.9, .8, .7], [.9, .9, .9])):
                pixels = np.round(255 * (1.055 * (rgb * light) ** (1 / 2.4) - .055)).astype(np.uint8)
                views[name] = np.repeat(np.repeat(pixels[owner], PX, 0), PX, 1)
            sheet = dict(rgb=np.stack(list(views.values())), seen=np.ones((3, PX, 48 * PX), bool),
                         ray=np.broadcast_to([0., 0., 1.], (3, 1, 48, 3)))
            tables.append(street.measured.look(sheet, list(views), owner, net['out']))
        solved = street.measured.solve(tables)
        previous = street.measured.net_gain(solved, answers, [net, net])
        gain, neutral = street.measured.balance(tables, solved, answers, [net, net])
        self.assertAlmostEqual(gain.mean(), previous.mean())
        self.assertEqual(np.isfinite(neutral[0][:, 0]).tolist(), [False] * 10 + [True, True])

        def paint(g, votes=None):
            result = street.measured.repaint(net, owner, solved[0], g, net=net, neutral=votes)
            return dict(result, guessed=np.zeros_like(owner, bool))

        with self.assertRaisesRegex(ValueError, 'tinted'):
            street.check_neutrals('test', paint(previous), owner, net['kind'], neutral[0])
        fixed = paint(gain, neutral[0])
        street.check_neutrals('test', fixed, owner, net['kind'], neutral[0])
        green = fixed['colour'][0, 0]
        self.assertGreater(green[1], 2 * green[0])
        fixed['colour'][0, -1] = (1, 0, 0)
        with self.assertRaisesRegex(ValueError, 'tinted'):
            street.check_neutrals('test', fixed, owner, net['kind'], neutral[0])
        # A different surface left after removing iron is outside the measured shape.
        fixed['kind'] = fixed['kind'].copy()
        fixed['kind'][0, -1] = ac.K['glass']
        street.check_neutrals('test', fixed, owner, net['kind'], neutral[0])
        fixed['kind'] = net['kind']
        fixed['guessed'][0, -1] = True
        street.check_neutrals('test', fixed, owner, net['kind'], neutral[0])

        # Too few independent samples for a white point. Keep the net gain.
        fallback, votes = street.measured.balance(tables[:1], solved[:1], answers[:1], [net])
        np.testing.assert_allclose(fallback, previous)
        self.assertTrue(np.isnan(votes[0]).all())

    def test_neutral_needs_a_majority_of_visible_views(self):
        owner = np.arange(100).reshape(1, 100) // 4
        net = dict(kind=np.ones_like(owner), colour=np.full((1, 100, 3), .4))
        table = {}
        for v in range(4):
            x = np.full((25, 3), .5)
            x[:3] = .2
            if v < 2:
                x[0, 0] = .4  # tie
            if v == 0:
                x[1, 0] = .4  # one outlier
            weight = np.ones(25)
            if v >= 2:
                weight[2] = 0  # two visible views
            table[v] = np.log(x), weight
        tables = [(table, np.bincount(owner.ravel()))]
        _, votes = street.measured.balance(tables, street.measured.solve(tables), [(net, owner)], [net])
        self.assertEqual(np.isfinite(votes[0][:3, 0]).tolist(), [False, True, False])

    def test_no_reference_paint(self):
        glass = dict(kind=np.full((2, 2), ac.K['glass']), colour=np.ones((2, 2, 3)), sure=np.ones((2, 2)))
        gain = street.measured.anchor([np.zeros((1, 4))], [(glass, np.zeros((2, 2), int))])
        self.assertTrue(np.isnan(gain).all())
        glass['out'] = np.ones((2, 2))
        street.infill(glass, np.ones((2, 2), bool))
        self.assertTrue(glass['guessed'].all())
        self.assertTrue((glass['colour'] == .18).all())
        self.assertTrue((glass['kind'] == ac.K['wall']).all())

    def test_whole_windows_go_on_the_wall_behind_a_fire_escape(self):
        """The iron is still found under the windows laid over it, and does not cut them."""
        k = ac.K
        kind = np.full((60, 80), k['wall'], np.uint8)
        kind[34:42, 10:60] = k['metalwork']
        out = np.where(kind == k['metalwork'], 9, 0).astype(np.int8)
        own = np.array([street.mix.T.blank('window', (22, 24, 40, 36), k['glass'])], street.mix.T.ROW)
        own['rim'] = 1
        answer = dict(kind=kind, out=out, colour=np.full((60, 80, 3), .3, np.float16))
        path = self.path.with_name('T-1.npz')          # an upper mass
        np.savez(path, **answer)
        _, plain, _ = street.shape(path)
        np.savez(path, **answer, things=own, sure=np.ones(1))
        a, net, _ = street.shape(path)
        self.assertEqual(net['escape']['bands'], plain['escape']['bands'])
        self.assertTrue((a['kind'][24:33, 26:34] == k['glass']).any())
        self.assertFalse((net['escape']['kind'][22:40, 24:36] == k['wall']).any())

    def test_view_count_checked_before_jpeg_decode(self):
        np.savez(self.path, jpg0=np.array([0], np.uint8))
        with self.assertRaisesRegex(ValueError, 'view count'):
            street.read(self.path, set())

    def test_mask_tracks_order_and_pixels(self):
        self.rgb[0] = 0
        with patch.object(street, 'segment', return_value=lambda p: p[..., 0] == 0) as segment:
            a, status = street.masks(self.path, self.rgb)
            self.assertEqual(status, 'made')
            self.assertTrue(a[0].all())
            self.assertEqual(street.masks(self.path, self.rgb)[1], 'cached')
            segment.assert_called_once()
            b, status = street.masks(self.path, self.rgb[::-1].copy())
            self.assertEqual(status, 'made')
            np.testing.assert_array_equal(a[::-1], b)

    def test_one_clear_pixel(self):
        hide = np.ones_like(self.seen)
        hide[1, 3, 2] = hide[0, 3, PX] = False
        self.seen[0, 3, PX] = False
        clear = ~street.unseen(self.seen, hide)
        self.assertEqual(clear.sum(), 1)
        self.assertTrue(clear[0, 0])

    def test_foot_survives_infill_on_its_own_mass(self):
        paths = [self.path, self.root / 'T-1.npz']
        jobs = {}
        cache, out = self.root / 'cache', self.root / 'out'
        cache.mkdir()
        out.mkdir()
        for i, path in enumerate(paths):
            info = {} if i else dict(foot_rows=np.full(20, 2), foot=np.full(20, .2),
                                     foot_source=np.full(20, 'lidar'))
            np.savez(path, kind=np.full((12, 20), ac.K['wall'], np.uint8),
                     out=np.zeros((12, 20), np.int8), colour=np.full((12, 20, 3), .3, np.float16), **info)
            jobs[path] = Future()
            jobs[path].set_result(street.shape(path))
            path.with_suffix('.views').write_text('12 13')
            np.savez(path, rgb=self.rgb, seen=self.seen, ray=self.ray)
        with patch.object(street, 'segment', return_value=lambda p: p[..., 0] == 0):
            street.paint(paths, jobs, cache, out, set())
        with np.load(out / paths[0].name) as a, np.load(out / paths[1].name) as b:
            self.assertTrue((a['kind'][-2:] == ac.K['not the building']).all())
            self.assertTrue((a['foot_source'] == 'lidar').all())
            self.assertTrue(a['guessed'][-2:].all())
            self.assertNotIn('foot_rows', b)
            self.assertTrue((b['kind'] == ac.K['wall']).all())

    def test_paint_and_guesses_reach_the_solid(self):
        cells, out, cache = self.root / 'cells', self.root / 'out', self.root / 'masks'
        cache.mkdir()
        cells.mkdir()
        out.mkdir()
        # A false protruding sign completely behind an obstruction.
        sign = np.s_[2:10, 4:10]
        kinds = np.full((12, 20), ac.K['wall'], np.uint8)
        kinds[sign] = ac.K['sign']
        depth = np.zeros_like(kinds, np.int8)
        depth[sign] = 5
        colours = np.full((12, 20, 3), .3, np.float16)
        colours[sign] = (1, 0, 0)
        np.savez(cells / self.path.name, kind=kinds, out=depth, colour=colours)
        self.rgb[:, 2*PX:10*PX, 4*PX:10*PX] = 0
        np.savez(self.path, rgb=self.rgb, seen=self.seen, ray=self.ray, kind=np.array([None]))
        with patch.object(street, 'segment', return_value=lambda p: p[..., 0] == 0):
            job = Future()
            job.set_result(street.shape(cells / self.path.name))
            street.paint([self.path], {self.path: job}, cache, out, set())
        with np.load(out / self.path.name) as a:
            np.testing.assert_array_equal(a['guessed'], depth > 0)
            self.assertTrue((a['colour'][sign] == a['colour'][0, 0]).all())
            self.assertTrue((a['kind'] == ac.K['wall']).all())
            self.assertFalse(a['out'].any())
        mass = dict(y=[0., 1.2], front=[[0, 0], [2, 0]])
        spec = dict(origin=[0, 0], along=[1, 0], colours=block.PLAIN, marks=[], masses=[mass])
        (xyz, kinds, sources), _, _ = block.answered(dict(id='T', masses=[mass]), spec, out)
        skin = (xyz[:, 2] == -1) & (xyz[:, 0] >= 0) & (xyz[:, 0] < 20)
        self.assertEqual((sources[skin] == ac.GUESSED).sum(), 48)
        self.assertEqual(len(np.unique(kinds[skin])), 1)


if __name__ == '__main__':
    unittest.main()
