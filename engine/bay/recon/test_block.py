"""A front must become the right building: its own lot, the roof at the street and not the shed behind it."""
import unittest

import numpy as np

import block


def front(roof):
    return {'id': 'T1', 'ground': 10., 'outline': [[0, 0], [8, 0], [8, -30], [0, -30]],
            'masses': [{'y': [10., 14.], 'front': [[0, -2], [0, 0], [8, 0], [8, -2]]},
                       {'y': [14., 22.], 'front': [[0, -2], [0, 0], [8, 0], [8, -2]]}],
            'roof': {'s0': 0, 'd0': -30, 'step': .5, 'y': roof}}


class Block(unittest.TestCase):
    def test_the_roof_is_the_one_behind_the_street_wall(self):
        # rows run along the street and columns into the lot, the far end first
        y = np.full((16, 60), 14.5)
        y[:, 40:] = 21.5
        y[3, 50] = np.nan
        roof, floors = block.heights(front(np.where(np.isnan(y), None, y).tolist()))
        self.assertEqual(roof, 21.5)
        self.assertEqual(floors, [14., 17.75])

    def test_a_roof_nobody_saw_is_refused(self):
        with self.assertRaisesRegex(ValueError, 'roof'):
            block.heights(front([[None] * 60] * 16))

    def test_only_the_outer_ring_of_a_lot_counts(self):
        corners = np.array([[0, 0, 0], [9, 0, 0], [9, 9, 4], [2, 2, 0], [3, 3, 4]])
        self.assertEqual(block.ring(corners).tolist(), [[0, 0], [9, 0], [9, 9]])


if __name__ == '__main__':
    unittest.main()
