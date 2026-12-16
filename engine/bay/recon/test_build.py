"""    python engine/bay/recon/test_build.py"""
import unittest

import numpy as np
from scipy.ndimage import label

import build
import cells

SPEC = {
    'origin': [10., 20.], 'along': [.0834, 1.],     # a street 5 degrees off the grid, as Valencia is
    'colours': {'wall': [9, 24], 'trim': [9, 23], 'glass': [11, 242], 'sash': [10, 14]},
    'masses': [{'y': [0, 6], 'front': [[0, -2], [0, 0], [3, 0], [3, .9], [6, .9], [6, 0], [9, 0], [9, -2]], 'thick': .3}],
}


def made(*marks):
    c, k, _ = build.build({**SPEC, 'marks': list(marks)})
    lo = c.min(0)
    grid = np.zeros(c.max(0) - lo + 1, np.int32)
    grid[tuple((c - lo).T)] = k
    return grid, c, k


class Building(unittest.TestCase):
    def sealed(self, grid):
        """Whether the wall keeps the street and the inside apart through cell faces."""
        mid = grid[:, 10:50]
        parts, _ = label(mid == 0)
        street, inside = parts[0, 5, mid.shape[2] // 2], parts[-1, 5, mid.shape[2] // 2]
        return street != inside

    def test_a_slanted_wall_with_bays_has_no_gap(self):
        grid, _, _ = made()
        self.assertTrue(self.sealed(grid))

    def test_glass_seals_its_opening_and_a_cut_does_not(self):
        hole = {'mass': 0, 'face': 3, 'a': [1, 2], 'y': [2, 4]}
        self.assertTrue(self.sealed(made({**hole, 'kind': 'window', 'sash': 'sash'})[0]))
        self.assertFalse(self.sealed(made({**hole, 'kind': 'cut'})[0]))

    def test_a_window_is_the_size_it_was_measured(self):
        _, c, k = made({'mass': 0, 'face': 3, 'a': [1, 2], 'y': [2, 4], 'kind': 'window'})
        pane = c[(k & 15) == 11]
        self.assertEqual(np.ptp(pane[:, 1]) + 1, 20)
        self.assertAlmostEqual(np.ptp(pane[:, 2]) + 1, 10, delta=1)

    def test_the_bay_stands_where_lidar_put_it(self):
        _, c, _ = made()
        x = lambda s: c[(c[:, 2] == int((20 + s) * 10)) & (c[:, 1] == 30)][:, 0].min()
        self.assertAlmostEqual((x(1.5) - x(4.5)) / 10, .9 - .0834 * 3, delta=.11)

    def test_nothing_is_lost_in_packing(self):
        _, c, k = made({'mass': 0, 'face': 'all', 'y': [3, 3.4], 'kind': 'band', 'out': .3, 'colour': 'trim'})
        self.assertEqual(sum(cells.lost(c, k, cells.runs(c, k)).values()), 0)


if __name__ == '__main__':
    unittest.main()
