import unittest

import numpy as np

import wallfoot as wf
import answer_cells as ac
from sheets import KINDS, PX, wrong


class Foot(unittest.TestCase):
    front = dict(origin=[0, 0], along=[1, 0], main=0,
                 masses=[dict(front=[[0, 0], [2, 0]], y=[20, 23])])

    def test_measured_then_installed_else_unknown(self):
        returns = np.array([[.1, 21.4, .1], [.2, 21.5, .2], [.3, 21.3, .3]])
        walk = np.tile([195, 780, 1, 7, 7], (20, 1))
        walk[-1, 4] = 0  # missing ground
        walk[-2, 2] = 6  # yard
        got = wf.profile(self.front, (30, 20), returns, lambda _: walk)
        self.assertEqual(got['foot_source'][0], 'lidar')
        self.assertEqual(got['foot_rows'][0], 14)
        self.assertEqual(got['foot_source'][10], 'pavement')
        self.assertEqual(got['foot_rows'][10], 5)
        self.assertTrue(np.all(got['foot_source'][-2:] == 'unknown'))
        self.assertTrue(np.isnan(got['foot'][-2:]).all())
        self.assertFalse(got['foot_rows'][-2:].any())

    def test_below_old_cut_needs_more_photograph(self):
        with self.assertRaisesRegex(ValueError, 'taller cut'):
            wf.profile(self.front, (30, 20), np.empty((0, 3)), lambda _: np.tile([185, 740, 1, 7, 7], (20, 1)))

    def test_recut_moves_all_inputs_and_pins_answer_at_top(self):
        h, w = 8, 3
        rows = np.arange(1, h+1, dtype=np.uint8)[:, None] + np.zeros(w, np.uint8)
        ray = np.zeros((1, h, w, 3), np.float16)
        ray[..., 1] = 1
        sheet = dict(turn=np.zeros(w, np.int16), relief=rows.astype(np.float16), ray=ray,
                     seen=np.ones((1, h*PX, w*PX), bool),
                     rgb=np.tile(rows.repeat(PX, 0).repeat(PX, 1)[None, ..., None], (1, 1, 1, 3)))
        info = dict(foot_rows=np.array([0, 2, 5]))
        cut = wf.cut(sheet, info)
        self.assertFalse(wrong(cut, answer=False))
        self.assertFalse(cut['seen'][0, :5*PX, -1].any())
        self.assertTrue(np.isnan(cut['relief'][:5, -1]).all())
        self.assertTrue(np.isfinite(cut['ray']).all())
        np.testing.assert_array_equal(cut['rgb'][0, -1, ::PX, 0], [8, 6, 3])
        kind = cut['rgb'][0, ::PX, ::PX, 0]
        answer = wf.restore(dict(kind=kind, colour=cut['ray'][0], out=kind.astype(np.int8),
                                 chance=np.eye(len(KINDS))[kind]), info)
        np.testing.assert_array_equal(answer['kind'][:3], rows[:3])
        np.testing.assert_array_equal(answer['kind'][:, 0], rows[:, 0])
        self.assertTrue(np.all(answer['kind'][3:, 2] == ac.K['not the building']))
        np.testing.assert_array_equal(answer['kind'], answer['chance'].argmax(-1))

    def test_foundation_does_not_borrow_a_pane_or_recess(self):
        m = self.front['masses'][0]
        k = np.full((30, 20), ac.K['glass'], np.uint8)
        k[-4:] = ac.K['not the building']
        a = dict(kind=k, colour=np.ones((*k.shape, 3)), out=np.full(k.shape, -4, np.int8),
                 foot_rows=np.full(20, 4))
        paint, depth, _, _ = ac.surface(m, a, 7)
        self.assertTrue((paint[-4:] == 7).all())
        self.assertFalse(depth[-4:].any())
        self.assertTrue((depth[:-4] == -.4).all())


if __name__ == '__main__':
    unittest.main()
