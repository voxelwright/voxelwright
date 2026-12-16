"""A synthetic party wall, clipped to its lot, must keep both storeys enclosed."""
import unittest

import numpy as np
from scipy.ndimage import label

import cells
from solid import solid

SPEC = {
    'origin': [0, 0], 'along': [1, 0],
    'colours': {'wall': [9, 24], 'glass': [11, 242]},
    'masses': [{'y': [0, 7], 'front': [[0, -2], [0, 0], [10.4, 0], [10.4, -2]]}],
    'marks': [{'mass': 0, 'face': 1, 'kind': 'window', 'a': [2, 4], 'y': [4, 5]}],
}
OUTLINE = [[0, 0], [100, 0], [100, -100], [0, -100]]


class Solid(unittest.TestCase):
    def test_storeys_stay_enclosed_after_trimming_a_return(self):
        data = solid(SPEC, OUTLINE, 7., [3.5])
        self.assertEqual(data['levels'], [0, 35, 70])
        grid = np.zeros((115, 80, 130), np.uint16)
        for a, b, y, top, z, kind in data['guessed']:
            grid[a+5:b+5, y+1:top+1, z+105] = kind
        coord, kinds = cells.unpack(np.array(data['runs']).reshape(-1, 5))
        grid[tuple((coord + [5, 1, 105]).T)] = kinds
        grid[105:] = 0  # a neighbouring house starts here
        parts, _ = label(grid == 0)
        rooms = [parts[40, y+1, 65] for y in (20, 50)]
        self.assertEqual(len(set([0, parts[0, 0, 0], *rooms])), 4)
        self.assertEqual(grid[40, 70, 65] & 15, 14)
        self.assertTrue(np.any((grid & 15) == 11))

    def test_wall_planes_keep_bay_bearings_and_heights(self):
        spec = dict(SPEC, marks=[], masses=[
            {'y': [0, 3], 'front': [[0, 0], [10, 0]]},
            {'y': [3, 7], 'front': [[0, 0], [3, 0], [4, 1], [6, 1], [7, 0], [10, 0]]},
        ])
        planes = solid(spec, OUTLINE, 7., [3.5])['walls']
        for edge in [[0, 0, 100, 0, 0, 30], [30, 0, 40, 10, 30, 70],
                     [40, 10, 60, 10, 30, 70], [60, 10, 70, 0, 30, 70]]:
            self.assertIn(edge, planes)

    def test_storeys_must_fit_under_the_roof(self):
        with self.assertRaisesRegex(ValueError, 'storeys'):
            solid(SPEC, OUTLINE, 7., [3.5, 8.])


if __name__ == '__main__':
    unittest.main()
