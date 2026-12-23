import unittest

import numpy as np

import ground_stage as G
from street_surface import NONE, OPEN, ROAD, STEPS, WALK

CLEAR = np.zeros((40, 40), bool)


def street(far=OPEN):
    """A flat 10 m road, a 4 m walk beside it, then other ground, in metres."""
    ground = np.full((40, 40), far, np.uint8)
    ground[:, :10], ground[:, 10:14] = ROAD, WALK
    return ground


def classes(kind, ground, bank=CLEAR, steep=CLEAR, leaf=0.0):
    cls = np.broadcast_to(np.uint8(kind), ground.shape).copy()
    return G.resurface(cls, cls * 0, ground, np.full(ground.shape, leaf), ~CLEAR, CLEAR, bank, steep)[0]


class Heights(unittest.TestCase):
    def test_a_bank_that_ran_over_the_walk_starts_behind_it(self):
        height = np.full((40, 40), 100, "<i2")
        height[:, 12:] = 110
        height[:, 13:] = 140
        laid = G.relay(height, street(), CLEAR)
        self.assertLessEqual(int(np.abs(laid[:, 10:14] - 100).max()), 1)
        self.assertTrue((laid[:, 15:] == 140).all())
        self.assertTrue((laid[:, :10] == 100).all())

    def test_a_walk_on_a_hill_climbs_with_its_road(self):
        # A street at 25% whose kerb runs across the grid, with a bank over the back of the walk.
        z, x = np.indices((60, 60))
        across = x - 10 - z / 8
        ground = np.select([across < 0, across < 5], [ROAD, WALK], OPEN).astype(np.uint8)
        height = np.rint(100 + 2.5 * z + np.where(across > 2, 9, 0)).astype("<i2")
        laid = G.relay(height, ground, np.zeros((60, 60), bool)).astype(int)
        walk = ground == WALK
        both = walk[10:-10, 1:] & walk[10:-10, :-1]
        self.assertLessEqual(int(np.abs(np.diff(laid[10:-10], axis=1))[both].max()), 1)
        self.assertLessEqual(np.abs(laid - 100 - 2.5 * z)[10:-10][walk[10:-10]].max(), 2.5)

    def test_a_walk_on_a_wall_above_its_road_and_steps_stay(self):
        height = np.full((40, 40), 100, "<i2")
        height[:, 10:] = 130
        self.assertTrue((G.relay(height, street(), CLEAR) == height).all())
        height[:, 10:] = 110
        self.assertTrue((G.relay(height, street(), ~CLEAR) == height).all())

    def test_one_lump_leaves_open_ground_and_the_hill_stays(self):
        hill = np.broadcast_to(100 + 3 * np.arange(40), (40, 40)).astype("<i2")
        rough = hill.copy()
        rough[20, 30] += 12
        self.assertTrue((G.relay(rough, np.full((40, 40), OPEN), CLEAR)[1:-1, 1:-1] == hill[1:-1, 1:-1]).all())


class Banks(unittest.TestCase):
    def test_a_steep_street_is_not_a_bank(self):
        height = np.broadcast_to(100 + 3 * np.arange(40)[:, None], (40, 40))
        bank, steep = G.banks(height, street(WALK), CLEAR)
        self.assertFalse(bank.any())
        self.assertFalse(steep[:, :15].any())
        self.assertTrue(steep[3:-3, 16:].all())

    def test_a_garden_wall_leaves_the_yard_and_a_hillside_does_not(self):
        wall = np.broadcast_to(np.where(np.arange(40) < 20, 100, 125), (40, 40))
        hill = np.broadcast_to(100 + 8 * np.arange(40), (40, 40))
        yard = np.full((40, 40), NONE)
        self.assertFalse(G.banks(wall, yard, CLEAR)[0].any())
        self.assertTrue(G.banks(hill, yard, CLEAR)[0][3:-3, 3:-3].all())


class Surfaces(unittest.TestCase):
    def test_paving_on_the_road_becomes_road_and_road_on_the_walk_becomes_paving(self):
        self.assertTrue((classes(1, street())[:, :10] == 0).all())
        self.assertTrue((classes(0, street())[:, 10:14] == 1).all())

    def test_asphalt_paving_and_yard_do_not_climb_a_bank(self):
        for kind in (1, 2, 6):
            for ground in (ROAD, WALK, OPEN, NONE):
                got = classes(kind, np.full((40, 40), ground), bank=~CLEAR)
                # Paving on a lot may be a real concrete wall.
                want = 1 if (kind, ground) == (1, NONE) else 2
                self.assertTrue((got == want).all(), (kind, ground))

    def test_buildings_and_steps_on_a_bank_stay(self):
        self.assertTrue((classes(6 | 16, np.full((40, 40), NONE), bank=~CLEAR) == 22).all())
        self.assertTrue((classes(1 | 64, np.full((40, 40), STEPS), bank=~CLEAR) == 65).all())

    def test_the_picture_decides_flat_open_ground(self):
        open_ground = np.full((40, 40), OPEN)
        self.assertTrue((classes(1, open_ground, leaf=0.9) == 2).all())
        self.assertTrue((classes(2, open_ground, leaf=0.0) == 1).all())


if __name__ == "__main__":
    unittest.main()
