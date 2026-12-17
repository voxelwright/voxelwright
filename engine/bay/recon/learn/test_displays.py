"""Small display, bearing and passage regressions. No photographs."""
from pathlib import Path
from tempfile import TemporaryDirectory
import subprocess
import unittest

import numpy as np

import answer_cells as ac
import check_display
import check_support
import displays
import passages
import pavement
import shop
import shop_support


class Displays(unittest.TestCase):
    def setUp(self):
        self.k = np.full((32, 40), shop.WALL, np.uint8)
        self.d = np.zeros_like(self.k, np.int8)
        self.rgb = np.full((*self.k.shape, 3), .2, np.float16)
        self.k[6:26, 3:37] = shop.GLASS
        self.d[self.k == shop.GLASS] = -1
        self.answer = dict(kind=self.k, out=self.d, colour=self.rgb)
        self.mass = dict(front=[[0, 0], [4, 0]], y=[0, 3.2])
        self.front = dict(masses=[self.mass], origin=[0, 0], along=[1, 0])
        self.covered = np.zeros_like(self.k, bool)
        self.turn = np.zeros(40, int)
        self.support = np.zeros_like(self.d, float)

    def fit(self):
        self.answer['display'] = displays.fit(self.k, self.d, self.rgb, self.covered,
                                              self.turn, self.support, np.zeros_like(self.covered)).astype(np.uint8)

    def fold(self):
        return ac.fold(self.front, self.mass, self.answer, 9, True, bearing=True)[0]

    def test_lining_continues_up_the_light_and_across_a_wide_leaf(self):
        k = np.full((40, 40), shop.WALL, np.uint8)
        k[4:30, 2:7] = shop.GLASS
        k[6:30, 7:31] = shop.DOOR
        k[6:30, 32:] = shop.FRAME
        blind = np.zeros_like(k, bool)
        blind[6:30, 25] = True
        mask = np.zeros_like(blind)
        mask[8:30, 2:7] = True
        displays.continue_members(k, mask, blind)
        self.assertTrue(mask[5:30, 2:7].all())
        self.assertTrue(mask[6:30, 7:25].all())
        self.assertFalse(mask[:5].any())
        self.assertFalse(mask[:, 25:].any())

    def test_plane_sill_and_bars(self):
        self.d[7:22, 5:12] = -2
        self.k[24:26, 5:10] = shop.WALL
        self.k[26:28, 15:18] = shop.GLASS
        self.k[7:24, 20] = shop.FRAME
        self.k[12, 6:36] = shop.FRAME
        self.fit()
        self.assertTrue((self.d[self.k == shop.GLASS] == -1).all())
        self.assertTrue((self.k[25, 5:10] == shop.GLASS).all())
        self.assertTrue((self.k[26:] == shop.WALL).all())
        self.assertTrue((self.k[6:26, 20] == shop.FRAME).all())
        self.assertTrue((self.k[12, 3:37] == shop.FRAME).all())

    def test_only_a_short_upper_light_beside_the_pane(self):
        self.k[10:26, 3:8] = shop.WALL
        self.fit()
        self.assertTrue((self.k[10:26, 3:8] == shop.WALL).all())
        self.assertTrue((self.k[6:10, 3:8] == shop.GLASS).all())

    def test_corner_and_recess(self):
        self.turn[18:] = 1
        self.d[:, 18:] = -2
        self.d[12:15, 10] = -3
        self.k[8:, 25:31] = shop.DOOR
        self.d[8:, 25:31] = -7
        self.fit()
        self.assertEqual(self.d[11, 19], -2)
        self.assertTrue((self.d[12:15, 10] <= -3).all())
        self.assertTrue((self.d[8:, 25:31] == -7).all())
        self.assertTrue((self.k[8:, 25:31] == shop.DOOR).all())

    def test_blind_post_is_not_a_reading(self):
        self.covered[8:21, 18:20] = True
        self.k[self.covered] = shop.WALL
        self.fit()
        self.assertFalse(self.answer['display'][self.covered].any())
        self.assertTrue((self.k[self.covered] == shop.WALL).all())

    def test_skin_glass_air_lining_in_order(self):
        self.k[10:16, 9:16] = shop.SIGN
        self.d[10:16, 9:16] = 0
        self.rgb[10:16, 9:16] = [.8, .2, .1]
        self.support[self.k == shop.SIGN] = .8
        self.fit()
        rows = self.fold()
        ray = {z: (paint, source) for x, y, z, paint, source in rows if x == 12 and y == 18}
        self.assertEqual(ray[-1], (ac.packed('sign', self.rgb[13, 12]), ac.build.SOURCES['seen']))
        self.assertEqual(ray[-2][0] & 15, ac.MATERIAL['glass'])
        self.assertEqual(ray[-2][1], ac.GUESSED)
        self.assertEqual(ray[-3][0], 0)
        self.assertEqual(ray[-10][0], 7 | 14 << 8)

    def test_short_lining_still_anchors_the_sign_to_its_pane(self):
        self.k[10:16, 9:16] = shop.SIGN
        self.support[self.k == shop.SIGN] = .7
        self.fit()
        self.assertEqual(shop_support.brace(self.answer, [(3, 37)], 'short'), ['3-37'])
        self.assertFalse(shop_support.brace(self.answer, [(3, 37)], 'short'))
        ray = {z: paint for x, y, z, paint, _ in self.fold() if x == 12 and y == 18}
        self.assertEqual(ray[-1] & 15, ac.MATERIAL['sign'])
        self.assertEqual(ray[-2] & 15, ac.MATERIAL['glass'])
        self.assertEqual(ray[-3], 0)
        self.assertEqual(ray[-6], 7 | 14 << 8)

    def test_old_answer_uses_original_lining(self):
        rows = self.fold()
        self.assertTrue(any(x == 10 and y == 18 and z == -5 and p == 7 | 14 << 8 for x, y, z, p, _ in rows))
        self.answer['display'] = np.zeros_like(self.k)
        np.testing.assert_array_equal(rows, self.fold())
        self.fit()
        self.assertFalse(np.array_equal(rows, self.fold()))
        self.answer['display'][self.answer['display'] > 0] = 3
        np.testing.assert_array_equal(rows, self.fold())

    def test_splits_misses_and_scraps(self):
        truth = dict(kind=self.k.copy(), sure=np.ones_like(self.k))
        truth['kind'][:, :2] = shop.GLASS
        self.d[6:26, 3:13] = -2
        result = check_display.count(truth, self.answer)
        self.assertEqual((result['panes'], result['splits']), (1, 1))
        self.k[:] = shop.WALL
        self.assertEqual(check_display.count(truth, self.answer)['missing'], 1)

    def test_locate_failure_and_limit_support(self):
        self.k[6:26, 19:23] = shop.WALL
        self.k[:26, 4:16] = shop.FRAME
        self.k[:6, 10:16] = shop.DOOR
        self.fit()
        self.answer['approaches'] = []
        spans = shop_support.ranges(self.answer, self.front, [(8, -2)], False)
        shop_support.brace(self.answer, spans, False)
        supported = self.answer['display'] == 2
        self.assertTrue(supported.any())
        self.assertTrue((self.k[supported] == shop.FRAME).all())
        self.assertFalse(supported[10, 4])
        shop_support.brace(self.answer, spans, True)
        self.assertTrue((self.answer['display'][10, 25:30] == 1).all())

    def test_omitted_front_is_not_a_successful_diagnosis(self):
        report = subprocess.CompletedProcess([], 0, '10000 T.json\n', '')
        with self.assertRaises(RuntimeError):
            shop_support.failures(report)

    def test_unrelated_pack_failure_is_fatal(self):
        report = subprocess.CompletedProcess([], 1, '10000 T.json\n', 'missing tile')
        with self.assertRaises(RuntimeError):
            shop_support.failures(report)

    def test_protruding_backing_exposed_at_an_angle(self):
        grid = np.zeros((3, 10, 10), int)
        grid[1, 5, 3] = 10
        grid[1, 5, 4:] = 11
        pts = np.array([[3, 1, 3], [3, 1, 3]])
        rays = np.array([[0, 0, 6], [5, 0, 6]])
        self.assertEqual(check_support.visible(grid, pts, rays).tolist(), [False, True])
        grid[1, 7, :] = 9
        self.assertFalse(check_support.visible(grid, pts, rays).any())

    def test_visibility_distinguishes_restored_backing_from_baker_repairs(self):
        with TemporaryDirectory() as tmp:
            game = Path(tmp)
            entry = dict(sort=1, origin=[0, -10, -10], size=[40, 32, 14])
            data = np.zeros((34, 14, 40), '<u2')
            data[2+16, 7, [10, 20, 30]] = 7
            data[2+16, 8, [10, 20, 30]] = 11
            data.tofile(game / '1.cells')
            (game / '1.guessed.json').write_text(str([(16 * 14 + 7) * 40 + 30]))
            self.k[15, [10, 20, 30]] = shop.FRAME
            self.answer['display'] = np.zeros_like(self.k)
            self.answer['display'][15, [10, 20, 30]] = [displays.BRACED, displays.ORIGINAL, displays.ORIGINAL]
            count = check_support.measure(game, entry, self.front, self.answer)
            self.assertEqual(count[:3], [1, 1, 1])

    def test_retreat_only_if_forward_of_survey_leaf(self):
        cuts = set(map(tuple, next(passages.columns(self.front, np.array([[10, 16, -6]])))))
        n = np.array([0., 1.])
        p, reach = passages.retreat(np.array([13., -4.]), n, 12., cuts, pavement.passage)
        self.assertEqual((p.tolist(), reach), ([13., -6.], 14.))
        back = np.array([13., -8.])
        self.assertIs(passages.retreat(back, n, 12., cuts, pavement.passage)[0], back)

    def test_installed_cut_includes_head_after_sea_shift(self):
        with TemporaryDirectory() as tmp:
            game = Path(tmp)
            entry = dict(file='T.json', sort=1, origin=[0, -10, -10], size=[40, 32, 10])
            data = np.zeros((34, 10, 40), '<u2')
            cuts = np.array([[10, 16, -6]])
            data.tofile(game / '1.cells')
            self.assertEqual(passages.check(game, entry, self.front, cuts), 1)
            data[2+17, 8, 11] = 7
            data.tofile(game / '1.cells')
            with self.assertRaisesRegex(ValueError, 'solid cells'):
                passages.check(game, entry, self.front, cuts)

    def test_goods_need_a_second_view(self):
        self.k[9:13, 10:14] = self.k[9:13, 24:28] = shop.TRIM
        self.support[9:13, 10:14] = .7
        pane = self.k == shop.GLASS
        net = dict(kind=self.k.copy())
        goods = shop.glaze(self.k, self.d, self.rgb, net, pane, ~self.covered, self.covered, self.support)
        mask = displays.fit(self.k, self.d, self.rgb, self.covered, self.turn, self.support, goods)
        self.assertEqual(self.k[10, 25], shop.GLASS)
        self.assertEqual(self.k[10, 11], shop.TRIM)
        self.assertTrue(mask[10, 11])
        self.answer['display'] = mask.astype(np.uint8)
        ray = {z: paint for x, y, z, paint, _ in self.fold() if x == 11 and y == 21}
        self.assertEqual(ray[-1] & 15, ac.MATERIAL['trim'])
        self.assertEqual(ray[-2] & 15, ac.MATERIAL['glass'])

    def test_unconfirmed_sign_is_not_an_applied_layer(self):
        self.k[10:16, 9:16] = shop.SIGN
        self.fit()
        self.assertFalse(self.answer['display'][10:16, 9:16].any())

    def test_local_lining_keeps_the_other_end_of_a_wide_bay(self):
        self.fit()
        self.answer['approaches'] = []
        spans = shop_support.ranges(self.answer, self.front, [(8, -2)], True)
        shop_support.brace(self.answer, spans, True)
        self.assertEqual(self.answer['display'][10, 8], 3)
        self.assertEqual(self.answer['display'][10, 20], 1)

    def test_no_overload_needed_to_locate_a_detached_piece(self):
        result = subprocess.CompletedProcess([], 1,
            '10000 T.json\nloose 10000 3 4 -5\nskin 10000 checked 10 changed 0 extra 0 missing 0 loose 1 repairs 0 of 10\n',
            'rejected reconstructions')
        self.assertEqual(shop_support.failures(result), {'T': [(3, -5)]})

    def test_check_rejects_an_unchanged_street_or_a_lost_door(self):
        from collections import Counter
        total = Counter({'walls': 1, 'old panes': 1, 'old glass after': 100, 'new glass after': 100,
                         'old splits': 2, 'old steps': 3})
        with self.assertRaisesRegex(ValueError, 'opaque'):
            check_display.check(total)
        total['new glass after'] = 30
        check_display.check(total)
        total['new door lost'] = 1
        with self.assertRaisesRegex(ValueError, 'door'):
            check_display.check(total)

    def test_transom_width_does_not_raise_the_sill(self):
        self.k[:] = shop.WALL
        self.k[1:6, 1:39] = shop.GLASS
        self.k[9:23, 3:24] = shop.GLASS
        self.k[23:26, 9:24] = shop.GLASS
        self.k[26, 16:24] = shop.GLASS
        self.fit()
        self.assertTrue((self.k[25, 3:24] == shop.GLASS).all())
        self.assertTrue((self.k[26:, 3:24] == shop.WALL).all())

    def test_no_tail_cut_leaves_a_floating_glass_strip(self):
        self.k[26:30, 12:14] = shop.GLASS
        self.fit()
        self.assertFalse((self.k[26:, 12:14] == shop.GLASS).any())

    def test_keep_baker_posts_out_of_the_gap(self):
        self.fit()
        gaps = passages.cavities(self.front, self.answer)
        self.assertIn([10, -3, 6, 26], gaps)
        self.assertIn([10, -9, 6, 26], gaps)
        self.assertFalse(any(x == 10 and z == -10 for x, z, *_ in gaps))
        self.assertFalse(any(x == 10 and z == -2 for x, z, *_ in gaps))
        self.assertFalse(any(x == 2 for x, *_ in gaps))

    def test_folding_never_trusts_bad_backing_flags(self):
        self.answer['display'] = np.full_like(self.k, 17)
        with self.assertRaisesRegex(ValueError, 'display'):
            self.fold()


if __name__ == '__main__':
    unittest.main()
