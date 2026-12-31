import os
from pathlib import Path
import struct
import tempfile
import unittest

import numpy as np
from shapely.geometry import LineString, box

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


def blob(x, z, size, gstep, tstep, margin, ground, kind):
    g, t = size // gstep + 1, (size + 2 * margin) // tstep
    head = struct.pack("<16i", 0x31594142, x, z, size, gstep, g, x, z, tstep, t, x - margin, z - margin, 0, 0, 0, 0)
    return head + np.full((g, g), ground, "<i2").tobytes() + bytes(2 * t * t) + np.full((t, t), kind, np.uint8).tobytes() + bytes(t * t)


class Copy(unittest.TestCase):
    def test_no_old_compressed_tile_goes_along(self):
        with tempfile.TemporaryDirectory() as folder:
            release, pinned = Path(folder, "out/release"), Path(folder, "pinned")
            (pinned / "tiles/2").mkdir(parents=True)
            for name in ("tiles/2/1_1.bay", "tiles/2/1_1.bay.br"):
                (pinned / name).write_bytes(b"pinned")
            G.copy(pinned, release)
            self.assertEqual([p.name for p in release.rglob("*.*")], ["1_1.bay"])
            self.assertEqual(len(list(pinned.rglob("*.br"))), 1)


class Resume(unittest.TestCase):
    def test_a_stopped_run_goes_on_with_the_tiles_it_had_left(self):
        with tempfile.TemporaryDirectory() as folder:
            release, pinned = Path(folder, "release"), Path(folder, "pinned")
            for root in (release, pinned):
                (root / "tiles/0").mkdir(parents=True)
                for key in ("1_1", "1_2"):
                    path = root / f"tiles/0/{key}.bay"
                    path.write_bytes(b"pinned")
                    os.utime(path, (1000, 1000))
            (release / "tiles/0/1_1.bay").write_bytes(b"laid")
            self.assertEqual(G.left(["1_1", "1_2"], release, pinned), ["1_2"])


class Far(unittest.TestCase):
    def test_the_far_view_follows_the_near_one(self):
        """From half a kilometre off, a street kept its old outline."""
        far = bytearray(blob(0, 0, 10000, 20, 20, 80, 5, 8 | G.PAVEMENT))
        G.planes(far)[2][60, 60] = 5  # water, which the near tile never was
        was, now = blob(2500, 0, 2500, 10, 5, 80, 5, G.PAVEMENT), blob(2500, 0, 2500, 10, 5, 80, 9, G.ASPHALT)
        _, ground, cls, _ = G.planes(G.follow(far, [(was, now)]))
        middle = (np.arange(508) * 20 - 80 + 10)
        inside = (middle >= 2500) & (middle < 5000)
        down = (middle >= 0) & (middle < 2500)
        want = np.where(np.outer(down, inside), 8 | G.ASPHALT, 8 | G.PAVEMENT)
        want[60, 60] = 5
        self.assertTrue((cls == want).all())
        self.assertEqual(ground[0, [124, 125, 250, 251]].tolist(), [5, 9, 9, 5])


class Heights(unittest.TestCase):
    def test_a_bank_that_ran_over_the_walk_starts_behind_it(self):
        height = np.full((40, 40), 100, "<i2")
        height[:, 12:] = 110
        height[:, 13:] = 140
        laid = G.relay(height, street(), CLEAR)
        self.assertLessEqual(int(np.abs(laid[:, 10:14] - 100).max()), 1)
        self.assertTrue((laid[:, 15:] == 140).all())
        self.assertTrue((laid[:, :10] == 100).all())

    def test_neighbours_that_disagree_go_back_to_the_baked_height(self):
        """One tile raised the water's edge 5.8 m and the next did not."""
        baked = {k: np.zeros((5, 5), "<i2") for k in ((0, 0), (1, 0), (0, 1), (1, 1))}
        now = {k: v.copy() for k, v in baked.items()}
        now[0, 0][:, 4], now[1, 0][:, 0] = 7, 7  # agreed, and a corner that the two tiles below do not have
        now[0, 0][2, 4] = 58
        self.assertEqual(G.mend(now, baked.get), {(0, 0), (1, 0)})
        self.assertEqual(now[0, 0][:, 4].tolist(), [7, 7, 0, 7, 0])
        self.assertEqual(now[1, 0][:, 0].tolist(), [7, 7, 0, 7, 0])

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

    def test_old_kerbs_round_a_hillside_do_not_pave_it(self):
        """Below Telegraph Hill the kerbs of a street's full planned width enclose trees beside the lane."""
        height = np.broadcast_to(100 + 3 * np.arange(40)[:, None], (40, 40))
        road, away = np.full((40, 40), ROAD), CLEAR.copy()
        away[:, 20:] = True
        bank, steep = G.banks(height, road, CLEAR, away)
        self.assertFalse(bank[:, :20].any())
        self.assertTrue(bank[3:-3, 20:].all())
        self.assertFalse(G.banks(height // 3, road, CLEAR, away)[0].any())
        self.assertTrue((classes(1, road, bank=bank)[3:-3, 20:] == 2).all())
        self.assertTrue((classes(0, road, bank=bank) == 0).all())  # what was baked as road stays road

    def test_stairs_beside_a_lane_are_not_paved_over(self):
        """The stairs up Telegraph Hill lie between kerbs drawn for a street, 14 m from the lane."""
        road, away, cls = np.full((40, 40), ROAD), CLEAR.copy(), np.full((40, 40), 65, np.uint8)
        away[:, 20:] = True
        ground = G.climbed(road, cls, away)
        self.assertTrue((ground[:, :20] == ROAD).all() and (ground[:, 20:] == STEPS).all())
        self.assertTrue((G.climbed(road, cls * 0, away) == ROAD).all())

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

    def test_a_lane_across_a_lot_ends_at_its_edge(self):
        """A lane in a shopping lot had no kerb and a metre of stray asphalt, so its edge was ragged."""
        got = classes(G.ASPHALT, street(NONE))
        self.assertTrue((got[:, :10] & 7 == G.ASPHALT).all())
        self.assertTrue((got[:, 14:] & 7 == G.PAVEMENT).all())
        self.assertTrue((classes(6, street(NONE))[:, 14:] & 7 == 6).all())

    def test_a_garden_that_reaches_the_road_leaves_a_paved_edge(self):
        ground = np.full((40, 40), NONE, np.uint8)
        ground[:, :10] = ROAD
        for kind in (G.GRASS, 6):
            got = classes(kind, ground) & 7
            self.assertTrue((got[:, 10:10 + G.RIM] == G.PAVEMENT).all())
            self.assertTrue((got[:, 10 + G.RIM:] == kind).all())

    def test_a_road_has_a_kerb_on_every_side_but_onto_a_bridge(self):
        road, inner = box(0, 0, 100, 1000), box(-50, -50, 150, 1050)
        self.assertAlmostEqual(G.edging(road, [], inner).length, 2200)
        left = G.edging(road, [box(-20, 990, 120, 2000)], inner)
        self.assertAlmostEqual(left.length, 100 + 2 * 990)

    def test_a_kerb_keeps_its_road_on_the_right(self):
        """The builder guessed the side from centrelines, and swapped the Embarcadero's lanes with its promenade."""
        road = box(0, 0, 100, 1000)
        north = [(100, 1000), (100, 0)]  # the walk is east, at (-dz, dx)
        for way in (north, north[::-1]):
            self.assertEqual(list(G.faced(LineString(way), road).coords), north)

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
