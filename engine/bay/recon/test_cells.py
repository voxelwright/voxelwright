"""    python engine/bay/recon/test_cells.py"""
import unittest

import numpy as np

import cells


def wall():
    x, y = np.meshgrid(np.arange(40), np.arange(178, 344))
    c = np.c_[x.ravel(), y.ravel(), np.full(x.size, 7)].astype(np.int32)
    return c, 7 + 256 * (c[:, 0] // 5)


class Packing(unittest.TestCase):
    def test_every_cell_survives(self):
        c, k = wall()
        self.assertEqual(cells.lost(c, k, cells.runs(c, k)), {'missing': 0, 'added': 0, 'changed': 0, 'empty_courses': 0})

    def test_the_old_export_is_caught(self):
        c, k = wall()
        old = np.rint(c + .5).astype(np.int32)      # centres through rint, as the benchmark packed them
        _, first = np.unique(old, axis=0, return_index=True)
        lost = cells.lost(c, k, cells.runs(old[first], k[first]))
        self.assertGreaterEqual(lost['empty_courses'], 83)
        self.assertGreater(lost['missing'], len(c) / 2)

    def test_centres_are_refused(self):
        c, k = wall()
        with self.assertRaises(TypeError):
            cells.runs(c + .5, k)

    def test_centres_index_their_own_cell(self):
        c, _ = wall()
        self.assertTrue((cells.index((c + .5) / 10) == c).all())
        self.assertTrue((cells.index(c / 10) == c).all())

    def test_two_kinds_in_a_cell_is_an_error(self):
        with self.assertRaises(ValueError):
            cells.runs(np.array([[1, 2, 3], [1, 2, 3]]), [7, 8])


if __name__ == '__main__':
    unittest.main()
