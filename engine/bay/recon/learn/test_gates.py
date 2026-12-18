"""Synthetic photographs and a closed gate on a surveyed wall."""
import unittest
from unittest.mock import patch

import numpy as np
from scipy.ndimage import label

import answer_cells as ac
import block
import check_gates
import gates
from sheets import KINDS, PX

MASS = dict(front=[[0, 0], [4, 0]], y=[0., 5.])
BOX = np.s_[26:50, 4:36]


def example(form, dark=False):
    kind = np.full((50, 40), gates.WALL, np.uint8)
    kind[BOX] = gates.METAL
    chance = np.eye(len(KINDS), dtype=np.float32)[kind]
    chance[BOX] *= .8
    chance[BOX][..., gates.GLASS] = .2
    rgb = np.full((2, 50*PX, 40*PX, 3), 128, np.uint8)
    y, x = np.indices((24*PX, 32*PX))
    stripes = x % 16 < 2
    slats = y % 16 < 2
    pattern = dict(upright=stripes, mesh=stripes | slats, shutter=slats, solid=np.zeros_like(stripes),
                   lattice=((2*x+y) % 32 < 4) | ((2*x-y) % 32 < 4))[form]
    rgb[:, 26*PX:, 4*PX:36*PX] = np.where((pattern ^ dark)[..., None], [200, 190, 160], [30, 25, 20])
    seen = np.ones(rgb.shape[:-1], bool)
    value = np.full((*kind.shape, 3), .22, np.float16)
    net = dict(kind=kind, colour=value, out=np.zeros_like(kind, np.int8), chance=chance)
    answer = {key: net[key].copy() for key in ('kind', 'out', 'colour')}
    answer['guessed'] = np.zeros_like(kind, bool)
    return net, answer, dict(rgb=rgb, seen=seen), ~seen


class Gates(unittest.TestCase):
    def test_photograph_decides_pitch_direction_and_paint(self):
        for form in ('upright', 'mesh', 'lattice'):
            with self.subTest(form=form):
                net, answer, sheet, hide = example(form)
                readings = gates.read(sheet, hide, BOX)
                self.assertEqual(gates.pattern(readings)[0], form)
                if form == 'lattice':
                    self.assertAlmostEqual(gates.pattern(readings)[1], 16)
                gates.fit(MASS, net, answer, sheet, hide)
                self.assertTrue((answer['kind'][BOX] == gates.GLASS).all())
                self.assertTrue(answer['guessed'][BOX].all())
                self.assertEqual(answer['guessed'].sum(), 32*24)
                self.assertGreater(answer['gates']['colour'][BOX][0, 0, 0], .3)
        net, answer, sheet, hide = example('upright', dark=True)
        gates.fit(MASS, net, answer, sheet, hide)
        self.assertLess(answer['gates']['colour'][BOX][0, 0, 0], .1)

    def test_wall_paint_cannot_change_the_hue_of_the_bars(self):
        net, answer, sheet, hide = example('upright')
        answer['colour'][answer['kind'] == gates.WALL] = [.12, .25, .38]
        gates.fit(MASS, net, answer, sheet, hide)
        bar = answer['gates']['colour'][BOX][0, 0].astype(float)
        expected = gates.measured.linear([200, 190, 160])
        np.testing.assert_allclose(bar / bar.mean(), expected / expected.mean(), atol=.002)

    def test_sensor_noise_is_not_a_pattern_on_a_plain_door(self):
        net, answer, sheet, hide = example('solid')
        noise = np.random.default_rng(0).normal(0, 3, sheet['rgb'].shape)
        sheet['rgb'] = np.clip(sheet['rgb'] + noise, 0, 255).astype(np.uint8)
        gates.fit(MASS, net, answer, sheet, hide)
        self.assertNotIn('gates', answer)

    def test_solid_door_shutter_hidden_and_upstairs_stay_untouched(self):
        for form in ('solid', 'shutter', 'lattice'):
            net, answer, sheet, hide = example(form)
            hide[:] = form == 'lattice'
            gates.fit(MASS, net, answer, sheet, hide)
            self.assertNotIn('gates', answer)
        net['kind'][:] = gates.SHUTTER
        net['kind'][:12] = gates.METAL
        self.assertEqual(list(gates.panels(net, MASS)), [])

    def test_connected_and_closed_but_visible_through_at_two_scales(self):
        for form in ('upright', 'mesh', 'lattice'):
            iron = gates.bars((24, 32), form, 16, .5)
            self.assertEqual(label(iron)[1], 1)
            self.assertFalse(np.lib.stride_tricks.sliding_window_view(~iron, (18, 6)).all((2, 3)).any())
            self.assertGreater(1 - iron.mean(), .4)
            coarse = iron.reshape(12, 2, 16, 2).any((1, 3))
            self.assertGreater(1 - coarse.mean(), .1)

    def test_fold_has_two_planes_and_guessed_sources(self):
        net, answer, sheet, hide = example('lattice')
        # Like a screen the shop pass covered with guessed plaster.
        answer['kind'][BOX] = gates.WALL
        gates.fit(MASS, net, answer, sheet, hide)
        spec = dict(masses=[MASS], origin=[0, 0], along=[1, 0], colours=block.PLAIN)
        own = ac.Own([answer])
        (xyz, kinds, source), _ = ac.front(spec, {0: answer}, framed=True, bearing=True, own=own)
        x, y, z = xyz.T
        area = (x >= 4) & (x < 36) & (y < 24)
        self.assertTrue((source[area] == ac.GUESSED).all())
        self.assertTrue(((kinds[area & (z == -4)] & 15) == ac.MATERIAL['glass']).all())
        self.assertEqual(np.count_nonzero(area & (z == -4)), 32*24)
        self.assertEqual(np.count_nonzero(area & (z == -1) & ((kinds & 15) == 12)), answer['gates']['bar'].sum())
        self.assertFalse(np.any(area & (z == -2) & (kinds != 0)))

    def test_detector_rejects_flat_steel_plaster_and_a_patch_inside_bars(self):
        bars = gates.bars((24, 32), 'upright', 16, 0)
        material = np.where(bars, 12, 11)
        depth = np.where(bars, 0., -.3)
        self.assertFalse(check_gates.inspect(material, depth)[1])
        open_gate = material.copy()
        open_gate[-18:, 8:14] = 0
        self.assertEqual(check_gates.inspect(open_gate, depth)[1], 'walk-sized gap')
        self.assertFalse(check_gates.inspect(open_gate, depth, open_gate == 0)[1])
        for solid in (9, 12):
            self.assertTrue(check_gates.inspect(np.full_like(material, solid), np.zeros_like(depth))[1])
            bad = material.copy()
            bad[:6, :10] = solid
            depth[:6, :10] = 0
            self.assertTrue(check_gates.inspect(bad, depth)[1])

    def test_crown_and_the_pier_between_adjoining_gates(self):
        net, answer, sheet, hide = example('upright')
        k = net['kind'][BOX]
        k[:3, :5] = k[:3, 10:15] = gates.WALL
        q = net['chance'][BOX]
        q[:, 15:17, gates.METAL] = .2
        q[:, 15:17, gates.WALL] = .7
        gates.fit(MASS, net, answer, sheet, hide)
        self.assertFalse(answer['guessed'][BOX][:, 15:17].any())
        bars = answer['gates']['bar'][BOX]
        self.assertTrue(bars[0, 7])
        self.assertFalse(bars[0, 0])
        self.assertEqual(label(bars)[1], 2)

    def test_buried_bottom_rail_is_repeated_above_the_paving(self):
        net, answer, sheet, hide = example('upright')
        gates.fit(MASS, net, answer, sheet, hide)
        gate = answer['gates']
        spec = dict(masses=[MASS], origin=[0, 0], along=[1, 0])
        free = 4 - int(ac.cells.index(ac.bake.SEA))
        self.assertFalse(gate['bar'][-5, 4:36].all())
        with patch('pavement.probe', return_value=np.array([[0, free]])):
            gates.foot(spec, gate, None, None)
        self.assertTrue(gate['bar'][-5, 4:36].all())

    def test_keep_both_sides_of_a_passage_and_a_solid_shutter(self):
        net, answer, sheet, hide = example('upright')
        net['kind'][30:38, 16:22] = gates.SHUTTER
        gates.fit(MASS, net, answer, sheet, hide)
        self.assertFalse(answer['guessed'][:, 16:22].any())
        self.assertTrue(answer['guessed'][-1, [8, 32]].all())
        net, answer, sheet, hide = example('upright')
        answer['approaches'] = np.array([[16, 22, -6]])
        gates.fit(MASS, net, answer, sheet, hide)
        self.assertFalse(answer['guessed'][:, 16:22].any())
        self.assertTrue(answer['guessed'][-1, [8, 32]].all())

    def test_keep_the_approach_and_recess_a_leaf(self):
        net, answer, sheet, hide = example('upright')
        net['chance'][BOX][..., gates.DOOR] = .4
        net['out'][BOX][:, 12:21] = -6
        answer['approaches'] = np.array([[4, 10, -5]])
        gates.fit(MASS, net, answer, sheet, hide)
        self.assertFalse(answer['guessed'][:, :10].any())
        self.assertTrue((answer['kind'][BOX] == gates.FRAME).any())
        self.assertLess(answer['out'][BOX].min(), -4)


if __name__ == '__main__':
    unittest.main()
