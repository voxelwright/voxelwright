"""python -m unittest test_street_surface (from engine/bay)"""
import unittest

import numpy as np
from shapely.geometry import box

from street_surface import mask, ISLAND, NONE, OPEN, ROAD, STEPS, WALK, Survey


def ring(x0, z0, x1, z1):
    return [(x0, z0), (x1, z0), (x1, z1), (x0, z1), (x0, z0)]


# A street 100 cells wide runs north to south between two blocks. Each has a walk of 30 cells in front of its lots.
WEST, EAST = ring(-2000, -3000, 450, 3000), ring(550, -3000, 3000, 3000)
LOTS = [box(-1970, -2970, 420, 2970), box(580, -2970, 2970, 2970)]
STREET = ([(500, -3000), (500, 3000)], 45, 115)


def city(kerbs=(("CURBS", WEST), ("CURBS", EAST)), lots=LOTS, roads=(STREET,), steps=()):
    return Survey(kerbs, lots, roads, steps)


class Surfaces(unittest.TestCase):
    def test_road_stops_at_the_kerb_and_the_walk_fills_to_the_lot(self):
        row = city().raster(0, 0, 200)[100]
        at = lambda x: row[x // 5]
        self.assertEqual([at(x) for x in (200, 430, 460, 500, 540, 560, 700)], [NONE, WALK, ROAD, ROAD, ROAD, WALK, NONE])

    def test_the_answer_does_not_depend_on_the_window(self):
        """The fault this replaces: a street changed surface where one bake square met the next."""
        whole = city().raster(0, 0, 400)
        quarters = np.block([[city().raster(x, z, 200) for x in (0, 1000)] for z in (0, 1000)])
        np.testing.assert_array_equal(whole, quarters)

    def test_samples_are_read_at_their_middle_in_any_window(self):
        from shapely import contains_xy
        from shapely.geometry import Point
        shape = Point(503.3, 498.7).buffer(311).difference(Point(520, 470).buffer(97.1))
        whole = mask(shape, 0, 0, 200, 5)
        x, z = np.meshgrid(np.arange(200) * 5 + 2.5, np.arange(200) * 5 + 2.5)
        np.testing.assert_array_equal(whole, contains_xy(shape, x, z))
        np.testing.assert_array_equal(whole[60:130, 90:160], mask(shape, 450, 300, 70, 5))

    def test_a_road_is_wider_than_its_lanes_only_towards_a_kerb(self):
        # A driveway of 40 cells may reach 115, and only the east side has a kerb, at 60.
        lane = ([(500, -3000), (500, 3000)], 20, 115)
        row = city(kerbs=(("CURBS", [(560, -3000), (560, 3000)]),), lots=(), roads=(lane,)).raster(0, 0, 200)[100]
        road = np.flatnonzero(row == ROAD) * 5
        self.assertEqual((road.min(), road.max()), (480, 555))

    def test_a_kerb_that_does_not_close_still_stops_the_road(self):
        line = [(550, -3000), (550, 3000)]
        row = city(kerbs=(("CURBS", WEST), ("CURBS", line))).raster(0, 0, 200)[100]
        self.assertEqual([row[x // 5] for x in (540, 565)], [ROAD, WALK])

    def test_a_wide_walk_reaches_the_lot(self):
        line = [(550, -3000), (550, 3000)]
        lots = [LOTS[0], box(600, -2970, 2970, 2970)]
        row = city((("CURBS", WEST), ("CURBS", line)), lots).raster(0, 0, 200)[100]
        self.assertEqual({row[x // 5] for x in range(555, 595, 5)}, {WALK})

    def test_a_straight_kerb_past_both_ends_of_a_short_road_widens_all_of_it(self):
        """Its only points lay beyond the road's ends, on opposite sides seen from there, and the kerb was ignored."""
        road = ([(500, 460), (500, 1300)], 45, 115)
        faces = city(kerbs=(("CURBS", [(580, -3000), (580, 3000)]),), lots=(), roads=(road,)).faces(400, 400, 700, 1400)
        self.assertTrue(faces[ROAD].covers(box(500, 480, 575, 1280)))

    def test_a_junction_without_kerbs_has_round_corners(self):
        side = ([(500, 1000), (3000, 1000)], 45, 115)
        got = city(kerbs=(), lots=(), roads=(STREET, side)).raster(0, 500, 200)
        self.assertEqual(got[(1050 - 500) // 5][550 // 5], ROAD)
        self.assertEqual(got[(1070 - 500) // 5][570 // 5], WALK)
        self.assertEqual(got[(1140 - 500) // 5][640 // 5], OPEN)
        # A corner kerb that nobody closed keeps its walk.
        kerb = ("CURBS", [(550, 3000), (550, 1060), (560, 1050), (3000, 1050)])
        got = city(kerbs=(kerb,), lots=(), roads=(STREET, side)).raster(0, 500, 200)
        self.assertEqual(got[(1060 - 500) // 5][565 // 5], WALK)

    def test_a_street_runs_straight_past_the_mouth_of_one_nobody_built(self):
        """Taylor at Vallejo: the kerbs turn off into a hillside, the road followed them, and left an apron between."""
        turn = lambda z, way: [(570 + 50 * (1 - np.cos(t)), z - way * 50 * np.sin(t)) for t in np.linspace(0, np.pi / 2, 9)]
        north = ("CURBS", [(570, -3000), *[(x, z) for x, z in turn(890, -1)], (3000, 940)])
        south = ("CURBS", [(570, 3000), *[(x, z) for x, z in turn(1110, 1)], (3000, 1060)])
        got = city(kerbs=(("CURBS", WEST), north, south), lots=()).raster(0, 500, 200)
        for z in range(800, 1200, 10):
            edge = np.flatnonzero(got[(z - 500) // 5] == ROAD).max() * 5
            self.assertTrue(550 <= edge <= 575, (z, edge))
        # Built, its corners belong to the road.
        side = ([(500, 1000), (3000, 1000)], 45, 115)
        got = city(kerbs=(("CURBS", WEST), north, south), lots=(), roads=(STREET, side)).raster(0, 500, 200)
        self.assertEqual(got[(940 - 500) // 5][580 // 5], ROAD)

    def test_the_middle_of_a_wide_junction_is_road_unless_the_survey_has_an_island(self):
        a, b, c = (840, 893), (1160, 893), (1000, 1213)
        roads = [(list(line), 45, 115) for line in ((a, b), (b, c), (c, a))]
        kerb = ("CURBS", [(740, 833), (1260, 833)])
        middle = lambda kerbs: city(kerbs=kerbs, lots=(), roads=roads).raster(0, 0, 500)[200, 200]
        self.assertNotEqual(middle(()), ROAD)
        self.assertEqual(middle((kerb,)), ROAD)
        self.assertEqual(middle((kerb, ("ISLANDS", ring(980, 980, 1020, 1020)))), ISLAND)

    def test_a_lot_drawn_over_a_road_yields_its_lanes_and_no_more(self):
        """A frontage 6 m from the centreline was paved as road, because the street might have had parking."""
        road = ([(500, -3000), (500, 3000)], 82, 132)
        row = city(kerbs=(), lots=[box(300, -2970, 2970, 2970)], roads=(road,)).raster(0, 0, 200)[100]
        at = lambda x: row[x // 5]
        self.assertEqual([at(x) for x in (440, 460, 545, 560, 580)], [NONE, ROAD, ROAD, NONE, NONE])

    def test_a_gap_between_a_dead_end_and_the_next_street_stays_unpaved(self):
        """Kerbs were surveyed along a street that was never built, through what is a garden."""
        dead, through = ([(-1500, 0), (0, 0)], 50, 100), ([(500, -3000), (500, 3000)], 50, 100)
        kerbs = [("CURBS", [(-1500, z), (440, z), (450, 2 * z), (450, 60 * z)]) for z in (-50, 50)]
        got = city(kerbs=kerbs, lots=(), roads=(dead, through)).raster(-500, -500, 240)
        at = lambda x, z: got[(z + 500) // 5, (x + 500) // 5]
        self.assertEqual([at(-100, 0), at(500, 0)], [ROAD, ROAD])
        self.assertNotIn(ROAD, [at(x, z) for x in (200, 300) for z in (-30, 0, 30)])

    def test_a_street_through_a_divided_block_is_as_wide_as_any(self):
        block = ("CURBS", ring(0, 0, 2000, 2000))
        got = city(kerbs=(block,), lots=[box(30, 30, 1970, 1970)], roads=[([(1000, -500), (1000, 2500)], 48, 98)]).raster(800, 900, 80)
        self.assertEqual([got[20, (x - 800) // 5] == ROAD for x in (900, 940, 960, 1040, 1055)], [False, False, True, True, False])

    def test_a_road_is_as_wide_as_each_side_was_seen_to_be(self):
        north = ([(500, 3000), (500, -3000)], 48, 115, False, (90, 60))  # (-dz, dx) of a road north is east
        got = city(kerbs=(), lots=(), roads=(north,)).raster(300, 0, 80)
        self.assertEqual([got[20, (x - 300) // 5] == ROAD for x in (435, 445, 585, 595)], [False, True, True, False])

    def test_a_wide_corner_fills_to_its_kerb(self):
        """Where three streets met round a wide bend, pockets of paving stood between the lanes and the kerb."""
        a, b, c = (1000, 700), (1300, 1000), (1000, 1300)
        ways = [(a, b), (b, c), (c, a), (a, (1000, -500)), (c, (1000, 2500)), (b, (2500, 1000))]
        roads = [(list(line), 45, 115) for line in ways]
        kerb = ("CURBS", [(1100, -500), (1100, 600), (1250, 800), (1400, 900), (2500, 900)])
        got = city(kerbs=(kerb,), lots=(), roads=roads).raster(900, 500, 120)
        at = lambda x, z: got[(z - 500) // 5, (x - 900) // 5]
        self.assertEqual([at(1150, 750), at(1230, 840), at(1000, 700)], [ROAD] * 3)

    def test_a_kerb_up_the_hill_belongs_to_another_street(self):
        """A waterfront road swelled 15 m up a bank to the kerb of a street nobody built."""
        shore = ([(500, -3000), (500, 3000)], 48, 115)
        got = city(kerbs=(("CURBS", [(650, -200), (650, 200)]),), lots=(), roads=(shore,)).raster(300, -500, 200)
        at = lambda x, z: got[(z + 500) // 5, (x - 300) // 5]
        self.assertEqual([at(540, 0) == ROAD, at(600, 0) == ROAD, at(640, 0) == ROAD], [True, False, False])

    def test_a_kerb_loop_with_a_street_inside_is_a_kerb_and_not_an_island(self):
        """The Ferry Plaza's loop takes in the northbound Embarcadero, which was paved from the plaza to the promenade."""
        loop = ("ISLANDS", ring(100, -2000, 560, 2000))
        at = lambda got, x: got[20, x // 5]
        street, track = ([(500, -3000), (500, 3000)], 60, 110), ([(250, -3000), (250, 3000)], 60, 110, True)
        got = city(kerbs=(loop,), lots=(), roads=(street, track)).raster(0, 0, 300)
        self.assertEqual([at(got, x) for x in (480, 500, 550)], [ROAD] * 3)
        self.assertEqual([at(got, x) for x in (200, 250, 450)], [ISLAND] * 3)
        self.assertEqual(at(got, 580), WALK)
        # Further on the loop's edge runs down the street's own lanes, which were laid after the survey.
        bent = ([(500, -3000), (500, 0), (540, 200), (540, 3000)], 60, 110)
        got = city(kerbs=(loop,), lots=(), roads=(bent,)).raster(0, 1000, 300)
        self.assertEqual([at(got, x) for x in (450, 520, 550, 580, 620)], [ISLAND, ROAD, ROAD, ROAD, WALK])
        # A busway through the plaza, or a centreline along a thin median, leaves it an island.
        got = city(kerbs=(loop,), lots=(), roads=((*street, True),)).raster(0, 0, 300)
        self.assertEqual(at(got, 500), ISLAND)
        got = city(kerbs=(("ISLANDS", ring(480, -2000, 520, 2000)),), lots=(), roads=(street,)).raster(0, 0, 300)
        self.assertEqual(at(got, 500), ISLAND)

    def test_an_old_kerb_across_a_street_gives_way(self):
        """Where a street was laid or moved after the survey, the old kerb cut it in two."""
        across = ("CURBS", [(300, -100), (700, 100)])
        got = city(kerbs=(across,), lots=()).raster(0, -500, 200)
        self.assertEqual({got[(z + 500) // 5, 100] for z in range(-400, 400, 20)}, {ROAD})
        # A centreline that drifts over its own kerb does not make a road of the walk.
        drift = ([(560, -3000), (560, -200), (530, 200), (530, 3000)], 60, 110)
        kerbs = (("CURBS", [(545, -3000), (545, 3000)]), ("CURBS", [(430, -3000), (430, 3000)]))
        survey = city(kerbs=kerbs, lots=(), roads=(drift,))
        self.assertEqual((len(survey.gone), len(survey.kerbs.shapes)), (0, 2))

    def test_a_centreline_drawn_on_a_kerb_moves_into_its_street(self):
        """Palace Drive and Minna Street: the road was laid on the walk, and the street beside it was not road."""
        west, east = ("CURBS", [(500, -3000), (500, 3000)]), ("CURBS", [(620, -3000), (620, 3000)])
        beside = [box(-600, -2970, 460, 2970), box(660, -2970, 1700, 2970)]
        for x, lots in ((492, beside), (508, beside), (492, [box(-600, -2970, 1700, 2970)])):
            got = city(kerbs=(west, east), lots=lots, roads=(([(x, -3000), (x, 3000)], 60, 110),)).raster(0, 0, 200)
            self.assertEqual([got[100, at // 5] == ROAD for at in (480, 510, 560, 610, 640)], [False, True, True, True, False])

    def test_a_lane_winding_between_the_kerbs_of_an_unbuilt_street_stays(self):
        """A lane up the hill at Potrero crosses the straight kerbs drawn for the street planned there."""
        kerbs = (("CURBS", [(440, -3000), (440, 3000)]), ("CURBS", [(560, -3000), (560, 3000)]))
        bends = [(500, -650), (380, -350), (436, -150), (436, 150), (380, 350), (500, 650)]
        roads = [([a, b], 47.5, 115) for a, b in zip(bends, bends[1:])]
        self.assertEqual(city(kerbs=kerbs, lots=(), roads=roads).moved, [])

    def test_a_lot_that_crosses_itself(self):
        """Repairing such an outline leaves lines beside its polygons, which stopped seven tiles of the city."""
        from shapely.geometry import Polygon
        spike = Polygon([(600, 0), (900, 0), (900, 300), (600, 300), (600, 0), (600, -400), (600, 0)])
        got = city(lots=[*LOTS, spike]).raster(0, 0, 200)
        self.assertEqual(got[100, 100], ROAD)

    def test_an_unbuilt_street_is_open_ground_with_its_steps(self):
        """Vallejo Street at Taylor: a gap between blocks with a flight of steps and no road."""
        north, south = ring(550, -3000, 3000, -200), ring(550, 200, 3000, 3000)
        lots = [LOTS[0], box(580, -2970, 2970, -230), box(580, 230, 2970, 2970)]
        kerbs = (("CURBS", WEST), ("CURBS", north), ("CURBS", south))
        got = city(kerbs, lots, steps=[[(600, 0), (1500, 0)]]).raster(400, -500, 200)
        at = lambda x, z: got[(z + 500) // 5, (x - 400) // 5]
        self.assertEqual(at(500, 0), ROAD)
        self.assertEqual(at(1000, 2), STEPS)
        self.assertEqual({at(1000, z) for z in (-150, -60, 60, 150)}, {OPEN})
        # One surface for the whole bank, with no road past the mouth's walk.
        self.assertNotIn(ROAD, got[:, (700 - 400) // 5:])

    def test_an_island_is_not_road(self):
        kerbs = (("CURBS", WEST), ("CURBS", EAST), ("ISLANDS", ring(490, 300, 510, 700)))
        got = city(kerbs).raster(0, 0, 200)
        self.assertEqual((got[100, 100], got[100, 95], got[20, 100]), (ISLAND, ROAD, ROAD))


if __name__ == "__main__":
    unittest.main()
