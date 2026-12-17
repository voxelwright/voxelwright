"""Real sheets: a label moves with its outline, the survey lands on the right face, and the hand reader's marks land where labels do."""
import pathlib
import sys
import unittest

import numpy as np

HERE = pathlib.Path(__file__).resolve().parent
sys.path[:0] = [str(HERE), str(HERE.parent)]
import parsed_answer  # noqa: E402
import real  # noqa: E402
from sheets import KINDS  # noqa: E402

# a wall 4 m long with a bay 1 m deep in its middle, seen from +z: origin 0, running along x
FRONT = [[0, 0], [1, 0], [1, 1], [3, 1], [3, 0], [4, 0]]
SPEC = {'origin': [100., 200.], 'along': [1, 0], 'masses': [{'y': [10., 13.], 'front': FRONT, 'wall': 'wall'}],
        'colours': {'wall': [9, 2], 'sash': [10, 14], 'glass': [11, 242], 'trim': [9, 1]}, 'marks': []}


class Real(unittest.TestCase):
    def test_carry_past_the_end(self):
        label = {'shapes': [{'kind': 'trim', 'box': [4.2, 0, 5, 1]}, {'kind': 'wall', 'box': [-.1, 0, 4.1, 1]}]}
        got = real.carry(label, [0, 2, 4], [0, 3, 4])
        np.testing.assert_allclose([s['box'] for s in got['shapes']], [s['box'] for s in label['shapes']])

    def test_carry(self):
        label = {'shapes': [{'box': [1., 0, 2., 1]}, {'poly': [[0., 0], [4., 0], [3., 1]]}]}
        got = real.carry(label, [0, 2, 4], [0, 3, 4])
        self.assertEqual(got['shapes'][0]['box'], [1.5, 0, 3., 1])
        self.assertEqual([p[0] for p in got['shapes'][1]['poly']], [0, 4, 3.5])
        self.assertEqual(label['shapes'][0]['box'], [1., 0, 2., 1])
        with self.assertRaises(ValueError):
            real.carry(label, [0, 2, 4], [0, 4])

    def test_survey(self):
        wall = real.Wall(SPEC, 0, 30, 60)
        self.assertEqual((wall.h, wall.w), (240, 480))
        n, t = wall.n[2], wall.t[2]
        # a return 12 cm out of the bay's front, 0.55 m along it and 1.05 m under the top; one behind the wall by 5 m; one over it
        at = wall.p[2] + .55 * t + .12 * n
        points = np.array([[at[0], 11.95, at[1]], [at[0] - 5 * n[0], 11.95, at[1] - 5 * n[1]], [at[0], 13.5, at[1]]])
        got = real.survey(wall, 30, 60, points)
        self.assertEqual(np.argwhere(np.isfinite(got)).tolist(), [[10, 25]])
        self.assertAlmostEqual(float(got[10, 25]), .12, 2)

    def test_parsed(self):
        spec = dict(SPEC, marks=[{'mass': 0, 'face': 2, 'a': [.5, 1.5], 'y': [11., 12.], 'kind': 'window', 'deep': .2, 'sash': 'sash', 'rails': [.5]},
                                 {'mass': 0, 'face': 'all', 'y': [12.5, 12.7], 'kind': 'band', 'out': .3, 'colour': 'trim'}])
        got = parsed_answer.answer(spec, 0, 30, 60)
        name = lambda r, c: KINDS[got['kind'][r, c]]
        self.assertEqual([name(17, c) for c in (24, 25, 26, 33, 34, 35)], ['wall', 'frame', 'glass', 'glass', 'frame', 'wall'])
        self.assertEqual((got['out'][12, 30], got['out'][3, 0], got['out'][20, 0]), (-2, 3, 0))
        self.assertEqual(name(3, 59), 'trim')
        with self.assertRaises(ValueError):
            parsed_answer.answer(spec, 0, 30, 61)


if __name__ == '__main__':
    unittest.main()
