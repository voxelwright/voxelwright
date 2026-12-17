"""Adversarial shop sheets. No photographs or trained model needed."""
import unittest

import numpy as np

import answer_cells as ac
import shop
import solid
import street
from sheets import KINDS, PX


class Display(unittest.TestCase):
    def setUp(self):
        h, w = 32, 48
        self.k = np.full((h, w), shop.WALL, np.uint8)
        self.d = np.zeros((h, w), np.int8)
        self.answer = dict(kind=self.k, out=self.d, colour=np.full((h, w, 3), .25, np.float16))
        self.chance = np.zeros((h, w, len(KINDS)), np.float16)
        self.rgb = np.random.default_rng(1).integers(0, 256, (2, h * PX, w * PX, 3), dtype=np.uint8)
        self.seen = np.ones(self.rgb.shape[:-1], bool)
        self.ray = np.zeros((2, h, w, 3), np.float16)
        self.ray[..., 2] = 1
        self.ray[1] = (.6, 0, .8)
        self.sheet = dict(rgb=self.rgb, seen=self.seen, ray=self.ray)
        self.hide = ~self.seen

    def refine(self):
        blind = street.unseen(self.seen, self.hide)
        net = dict(kind=self.k.copy(), chance=self.chance)
        guessed, records = shop.refine(self.answer, net, self.sheet, self.hide, blind, ['1', '2'])
        street.infill(self.answer, blind)
        self.answer['guessed'] |= guessed
        return records

    def test_supported_sign_survives_only_at_its_depth(self):
        # Second camera sees a sign 20 cm deep shifted 1.5 cells.
        self.k[3:29, 3:45] = shop.GLASS
        self.d[self.k == shop.GLASS] = -2
        self.k[:, 23] = shop.FRAME
        self.rgb[1] = np.roll(self.rgb[0], 12, 1)
        for x, depth, size, confidence in [(6, -2, 5, .9), (15, -2, 5, .3), (25, -1, 5, .9), (33, -2, 2, .9), (38, -2, 5, .9)]:
            box = np.s_[9:9 + size, x:x + size]
            self.k[box], self.d[box] = shop.SIGN, depth
            self.chance[box][..., shop.SIGN] = confidence
        self.hide[1, :, 38 * PX:] = True
        self.refine()
        self.assertTrue((self.k[9:14, 6:11] == shop.SIGN).all())
        self.assertTrue((self.k[:, 23] == shop.FRAME).all())
        for x in (15, 25, 33, 38):
            self.assertEqual(self.k[9, x], shop.GLASS)
            self.assertEqual(self.d[9, x], -2)
            self.assertTrue(self.answer['guessed'][9, x])

    def test_street_clutter_and_real_projection(self):
        self.rgb[1] = np.roll(self.rgb[0], -12, 1)
        self.k[14:24, 4:16] = self.k[14:24, 28:40] = shop.TRIM
        self.d[self.k == shop.TRIM] = 2
        self.hide[1, :, 24 * PX:] = True
        self.refine()
        self.assertEqual(self.d[18, 8], 2)
        self.assertEqual(self.d[18, 31], 0)
        self.assertTrue(self.answer['guessed'][18, 31])

    def test_repeated_camera_is_not_a_second_view(self):
        self.ray[1] = self.ray[0]
        self.rgb[1] = self.rgb[0]
        self.k[6:28, 5:40] = shop.GLASS
        self.k[12:17, 15:20] = shop.SIGN
        self.chance[..., shop.SIGN] = .9
        self.refine()
        self.assertEqual(self.k[14, 16], shop.GLASS)

    def test_masked_threshold_does_not_seal_a_visible_door(self):
        self.k[9:29, 10:16] = shop.DOOR
        self.d[9:29, 10:16] = -6
        self.hide[:, -3 * PX:, 10 * PX:16 * PX] = True
        self.assertEqual(self.refine(), [])
        self.assertTrue((self.d[-18:, 10:16] == -6).all())
        self.assertTrue(self.answer['guessed'][-3:, 10:16].all())

    def test_glazed_door_keeps_its_opaque_panel(self):
        # The visible part of the door can be only half a leaf.
        self.k[4:26, 4:42] = shop.GLASS
        self.k[10:19, 10:17] = shop.DOOR
        self.chance[..., shop.DOOR] = .35
        self.refine()
        self.assertTrue((self.k[10:19, 10:17] == shop.DOOR).all())

    def test_unknown_with_pinholes_is_one_flush_plane(self):
        region = np.s_[10:, 10:30]
        self.k[region], self.d[region] = shop.SIGN, 4
        self.hide[:, 10 * PX:, 10 * PX:30 * PX] = True
        self.hide[1, ::PX, ::PX] = False
        self.assertFalse(street.unseen(self.seen, self.hide).any())
        record, = self.refine()
        self.assertEqual(record['box'], [10, 10, 30, 32])
        self.assertEqual(record['blocked'], ['1', '2'])
        self.assertTrue((self.k[region] == shop.WALL).all())
        self.assertFalse(self.d.any())
        self.assertEqual(self.answer['guessed'].sum(), 440)

    def test_opaque_screen_hides_the_shop(self):
        self.k[10:, 9:27] = shop.METAL
        self.d[10:, 9:27] = -2
        self.d[-7:, 9:27] = 2
        record, = self.refine()
        self.assertIn('screen', record['why'])
        self.assertEqual(record['box'], [9, 10, 27, 32])
        self.assertTrue((self.k == shop.WALL).all())
        self.assertFalse(self.d.any())

    def test_recess_reaches_the_floor_even_across_a_pier(self):
        # A transom interrupted the full-height opening and the fold
        # used to put a concrete post right in the six-cell approach.
        self.k[5:26, 6:42] = shop.OPENING
        self.d[5:26, 6:42] = -8
        self.k[14:17, 6:42] = shop.DOOR
        self.k[26:, 22:26] = shop.OFF
        self.refine()
        self.assertTrue((self.d[-18:, 21:27] <= -8).all())
        mass = dict(y=[0., 3.2], front=[[0, 0], [4.8, 0]])
        spec = dict(origin=[0, 0], along=[1, 0])
        rows, _ = ac.fold(spec, mass, self.answer, 9, True, bearing=True)
        x, y, z, material, _ = rows.T
        passage = (x >= 21) & (x < 27) & (y < 18) & (z >= -8) & (z < 0)
        self.assertEqual(passage.sum(), 6 * 18 * 8)
        self.assertFalse(material[passage].any())

    def test_rounding_and_reinforcement_leave_full_headroom(self):
        self.k[-18:, 9:15] = shop.DOOR
        self.d[-18:, 9:15] = -6
        self.refine()
        # The sheet has 32 rows but the two survey endpoints give 31.
        mass = dict(y=[0., 3.16], front=[[0, 0], [4.8, 0]])
        spec = dict(origin=[0, 0], along=[1, 0], masses=[mass], colours={'wall': [9, 24]})
        front, _ = ac.front(spec, {0: self.answer}, framed=True, bearing=True)
        outline = [[0, 0], [48, 0], [48, -70], [0, -70]]
        made = solid.solid(spec, outline, 3.16, [], front=front)
        self.assertEqual(made['doorways'], [[x, z, 0, 18] for x in range(9, 15) for z in range(-6, 0)])


if __name__ == '__main__':
    unittest.main()
