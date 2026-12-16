"""    python engine/bay/recon/test_build.py"""
import unittest

import numpy as np
from scipy.ndimage import label

import build
import cells

SPEC = {
    'origin': [10., 20.], 'along': [.0834, 1.],     # a street 5 degrees off the grid, as Valencia is
    'colours': {'wall': [9, 24], 'trim': [9, 23], 'glass': [11, 242], 'sash': [10, 14], 'handle': [13, 5], 'dark': [9, 9]},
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

    def closed(self, grid):
        """Whether the street and the inside are apart over the whole height, with a floor and a roof put on the grid."""
        parts, _ = label(np.pad(grid == 0, ((0, 0), (0, 0), (0, 0))))
        street, inside = parts[0, 30, grid.shape[2] // 2], parts[-1, 30, grid.shape[2] // 2]
        shut = np.copy(grid)
        shut[:, [0, -1]] = 1
        parts, _ = label(shut == 0)
        return parts[0, 30, grid.shape[2] // 2] != parts[-1, 30, grid.shape[2] // 2]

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

    DOOR = {'mass': 0, 'face': 1, 'kind': 'door', 'a': [1, 2], 'y': [1, 3.2], 'deep': .8, 'entry': [.6, 2.4], 'transom': [3.2, 3.7], 'handle': 'bar', 'kick': .2, 'behind': 'dark'}

    def test_a_set_back_door_is_closed_all_round(self):
        for change in ({}, {'deep': 0}, {'deep': .6, 'entry': [1, 2]}, {'fill': 'bars'}, {'fill': 'solid', 'leaves': 2, 'handle': 'left'}, {'deep': 2, 'entry': [.2, 2.8]}, {'deep': 2.5, 'entry': [.2, 2.8]}):
            with self.subTest(change):
                grid, *_ = made({**self.DOOR, **change})
                self.assertTrue(self.closed(grid))
        grid, *_ = made({**self.DOOR, 'deep': .8}, {'mass': 0, 'face': 1, 'a': [1.4, 1.6], 'y': [1.5, 2], 'kind': 'cut', 'deep': 2})
        self.assertFalse(self.closed(grid))      # the same test sees a hole in the leaf

    def test_a_door_stands_where_it_was_measured_and_reaches_the_floor(self):
        _, c, k = made(self.DOOR)
        glass = c[(k & 15) == 11]
        out = lambda q: -((q[:, 0] + .5) / 10 - 10 - ((q[:, 2] + .5) / 10 - 20) * .0834) / np.hypot(1, .0834)
        self.assertTrue((abs(abs(out(glass)) - .85) < .11).all())
        leaf = c[(k == (10 | 14 << 8))]
        self.assertEqual(leaf[:, 1].min(), 10)
        self.assertAlmostEqual(np.ptp(leaf[:, 2]) + 1, 10, delta=1)
        bar = c[k == (13 | 5 << 8)]
        self.assertEqual(set(bar[:, 1]), {10, 11, 20})       # the plate at its foot and the bar a metre up

    def test_a_post_and_a_sill_wall_keep_one_colour_to_their_edges(self):
        # two windows with a 30 cm post between them over a 60 cm sill wall, and the post has no stray or missing cell
        _, c, k = made(*({'mass': 0, 'face': 3, 'a': a, 'y': [1.6, 4], 'kind': 'window', 'sash': 'sash'} for a in ([.4, 1.3], [1.6, 2.6])))
        face = (c[:, 2] >= 232) & (c[:, 2] < 258)
        for y in range(11, 16):
            self.assertEqual(set(k[face & (c[:, 1] == y)]), {9 | 24 << 8})
        for y in range(17, 39):
            z = c[face & (c[:, 1] == y) & (k == (9 | 24 << 8))][:, 2]
            post = sorted(set(z[(z > 239) & (z < 250)]))
            self.assertIn(len(post), (2, 3, 4))
            self.assertEqual(post, list(range(post[0], post[-1] + 1)))

    def test_nothing_is_lost_in_packing(self):
        _, c, k = made({'mass': 0, 'face': 'all', 'y': [3, 3.4], 'kind': 'band', 'out': .3, 'colour': 'trim'})
        self.assertEqual(sum(cells.lost(c, k, cells.runs(c, k)).values()), 0)


if __name__ == '__main__':
    unittest.main()
