"""Focused tests for the record of a building of any outline (#2580). Nothing outside the repository is read."""

import struct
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


class Record(unittest.TestCase):
    look = dict(style="works", storeys=1)

    def told(self, verts, shape, tiers=()):
        site = dict(id="0a", base=100, verts=verts)
        return bf.record(site, [dict(top=60), *tiers], shape, None, self.look)

    def test_a_well_too_narrow_to_tell_is_no_hole_and_a_wide_one_is(self):
        for wide, loops in ((0.1, 1), (12, 2)):
            shape = shapely.box(0, 0, 200, 100).difference(shapely.box(50, 50, 50 + wide, 80))
            _, form = self.told(None, shape)
            self.assertEqual([len(r) for r in form["rings"]], [loops], wide)

    def test_a_mass_too_thin_to_tell_goes_with_its_ring(self):
        thin, thick = (dict(ring=list(shapely.box(20, 20, 20 + w, 80).exterior.coords), use="rooms", top=t) for w, t in ((0.05, 90), (60, 120)))
        _, form = self.told(None, shapely.box(0, 0, 200, 100), [thin, thick])
        self.assertEqual((len(form["rings"]), form["volumes"]), (2, [(0, 0, 60), (1, 0, 120)]))

    def test_a_wall_of_a_building_is_as_wide_as_the_game_takes(self):
        row, _ = self.told(None, shapely.box(0, 0, 200, 1))
        self.assertEqual(struct.unpack_from("<HH", row, 24), (2000, 50))


class Words(unittest.TestCase):
    def test_every_word_for_a_colour_is_one_of_the_worlds(self):
        for c in (*bf.SOLID.values(), *bf.GLASS.values()):
            self.assertIn(c, range(1, 256))


if __name__ == "__main__":
    unittest.main()
