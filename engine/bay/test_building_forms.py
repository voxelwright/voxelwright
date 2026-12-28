"""Focused tests for the record of a building of any outline (#2580). Nothing outside the repository is read."""

import unittest

import shapely

import building_forms as bf


class Plumb(unittest.TestCase):
    base = shapely.box(0, 0, 420, 420)

    def test_a_step_the_scan_made_up_is_no_step(self):
        upper = shapely.Polygon([(1.5, 1.5), (418, 2), (419, 380), (1, 381)])
        got = bf.plumb(upper.exterior.coords, self.base)
        self.assertEqual(got.bounds[:3], (0, 0, 420))
        self.assertAlmostEqual(got.bounds[3], 381, delta=1)
        self.assertLess(got.difference(self.base).area, 1)

    def test_a_step_of_a_metre_stays(self):
        upper = shapely.box(10, 10, 410, 410)
        self.assertTrue(bf.plumb(upper.exterior.coords, self.base).equals(upper))

    def test_a_corner_cut_off_stays_cut(self):
        base = shapely.Polygon([(20, 0), (420, 0), (420, 420), (0, 420), (0, 20)])
        upper = shapely.Polygon([(21, 1), (419, 1), (419, 419), (1, 419), (1, 21)])
        self.assertTrue(bf.plumb(upper.exterior.coords, base).equals(base))


class Words(unittest.TestCase):
    def test_every_word_for_a_colour_is_one_of_the_worlds(self):
        for c in (*bf.SOLID.values(), *bf.GLASS.values()):
            self.assertIn(c, range(1, 256))


if __name__ == "__main__":
    unittest.main()
