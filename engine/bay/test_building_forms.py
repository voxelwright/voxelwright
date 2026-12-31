"""Focused tests for the record of a building of any outline (#2580). Nothing outside the repository is read."""

import math
import struct
import unittest

import shapely

import building_forms as bf
import building_masses as bm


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


class Fronted(unittest.TestCase):
    def test_a_storey_that_goes_up_from_the_front_is_no_plant(self):
        # Half of a shed in SoMa, a storey over the rest of it: it was built as a wall of steel over the street.
        below = shapely.box(0, 0, 200, 420)
        self.assertTrue(bm.fronted(shapely.box(0, 0, 200, 180), below, 41))
        self.assertTrue(bm.fronted(shapely.box(3, 4, 198, 180), below, 41))

    def test_what_stands_back_or_is_low_is_plant(self):
        below = shapely.box(0, 0, 400, 420)
        self.assertFalse(bm.fronted(shapely.box(60, 60, 200, 180), below, 41))
        self.assertFalse(bm.fronted(shapely.box(0, 60, 180, 180), below, 41))  # a stair's head against one wall
        self.assertFalse(bm.fronted(shapely.box(0, 0, 400, 180), below, 20))


class Blunt(unittest.TestCase):
    def test_a_wall_that_doubles_back_on_itself_is_no_wall(self):
        # The upper floors of a tower on Nob Hill, their outline running 3 m out along a wall and back 30 cm beside it.
        out = shapely.Polygon([(0, 0), (300, 0), (300, 200), (170, 200), (199, 203), (0, 203)])
        inward = shapely.Polygon([(0, 0), (300, 0), (300, 200), (150, 200), (151, 120), (152, 200), (0, 200)])
        for shape in (out, inward, shapely.Polygon(inward.exterior, [[(20, 20), (60, 20), (60, 60), (20, 60), (58, 21)]])):
            got = bf.blunt(shape)
            self.assertTrue(got.is_valid)
            self.assertAlmostEqual(got.area, shape.area, delta=0.03 * shape.area)
            for ring in (got.exterior, *got.interiors):
                pts = list(ring.coords)[:-1]
                for p, q, r in zip(pts[-1:] + pts, pts, pts[1:] + pts[:1]):
                    u, v = (p[0] - q[0], p[1] - q[1]), (r[0] - q[0], r[1] - q[1])
                    self.assertLess((u[0] * v[0] + u[1] * v[1]) / (math.hypot(*u) * math.hypot(*v)), 0.94)

    def test_the_wedge_of_a_flatiron_stays(self):
        wedge = shapely.Polygon([(0, 0), (300, 0), (0, 200)])
        self.assertTrue(bf.blunt(wedge).equals(wedge))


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
