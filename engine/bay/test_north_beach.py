"""#1437. Set NORTH_BEACH_DIST to check the actual game tiles as well."""

import json
import os
import struct
import unittest
from collections import Counter
from pathlib import Path
from types import SimpleNamespace

import numpy as np
from shapely.geometry import box

from evidence_tile import WALL_BIT
from north_beach import (
    NAME,
    PLASTER,
    cut_vertices,
    divide,
    edges,
    fit_floors,
    front,
    module_width,
    paint,
    sash_edges,
    section,
)
from north_beach_stage import outline_key, replace, tile_keys, unpack


class Building(unittest.TestCase):
    def setUp(self):
        self.shape = box(10, 10, 162, 140)
        self.lots = [box(0, 0, 86, 150), box(86, 0, 170, 150)]
        self.grid = np.full((30, 35), 120, np.int16)
        self.grid[:, 17:] = 156
        self.origin = np.zeros(2)
        self.outline = [[10, 10, 3], [162, 10, 0], [162, 140, 0], [10, 140, 4]]

    def parts(self):
        return divide(self.shape, self.lots, self.grid, self.origin, Counter())

    def test_stepped_roofs_split_without_opening_party_walls(self):
        parts = self.parts()
        self.assertEqual(len(parts), 2)
        self.assertTrue(parts[0].union(parts[1]).equals(self.shape))
        self.assertEqual(sorted(section(p, self.grid, self.origin) for p in parts), [120, 156])
        for p in parts:
            vertices = cut_vertices(p, self.outline)
            self.assertEqual(front(vertices)[2], 76)
            shared = [a[2] & 3 for a, b in edges(vertices) if a[0] == b[0] == 86]
            self.assertEqual(shared, [0])

    def test_common_roof_ramp_void_and_narrow_strip_stay_whole(self):
        self.grid[:] = 156
        self.assertEqual(self.parts(), [self.shape])
        self.grid[:] = 120 + np.arange(35) * 4
        self.assertEqual(self.parts(), [self.shape])
        self.grid[:, 17:] = -32768
        self.assertEqual(self.parts(), [self.shape])
        self.grid[:] = 120
        self.grid[:, 7:] = 156
        self.lots = [box(0, 0, 35, 150), box(35, 0, 175, 150)]
        self.assertEqual(self.parts(), [self.shape])

    def test_record_is_plausible_for_the_period_or_lidar_wins(self):
        self.assertEqual(fit_floors(124, 1910, 3), (3, 41, True))
        self.assertEqual(fit_floors(124, 1980, 3), (4, 31, False))
        for count in [0, 1]:
            self.assertEqual(fit_floors(105, 1910, count), (3, 35, False))

    def test_one_door_and_one_bay_per_25_feet(self):
        self.assertEqual([w // module_width(w) for w in (76, 152)], [2, 4])
        self.assertEqual(front(self.outline)[2], 152)

    def test_chords_allow_sashes_without_moving_a_party_wall(self):
        outline = [[i, 0, 3] for i in range(0, 41, 5)] + [[45, 0, 0], [45, 50, 0], [0, 50, 4]]
        self.assertEqual(sash_edges(outline), [[45, 0, 0], [45, 50, 0], [0, 50, 0], [0, 0, 7]])

    def test_palette_yields_to_the_photo_and_avoids_a_touching_repeat(self):
        houses = [
            (box(i * 76, 0, i * 76 + 76, 100), [0, 4, PLASTER | 48 << 8], 1908, i == 1) for i in range(3)
        ]
        paint(houses)
        a, b, c = [row[2] >> 8 for _, row, _, _ in houses]
        self.assertEqual(b, 48)
        self.assertNotIn(b, (a, c))

    def test_keep_a_margin_neighbours_hue_even_when_its_tone_differs(self):
        # The Vallejo podium's tone 107 gets nudged if a neighbour takes 108.
        margin = [0, 4, PLASTER | 107 << 8]
        inside = [0, 4, PLASTER]
        paint([(box(0, 0, 76, 76), margin, 0, True), (box(85, 0, 161, 76), inside, 1908, False)])
        self.assertNotIn(inside[2] >> 8, range(106, 116))
        self.assertEqual(margin[2] >> 8, 107)

    def test_paint_index_tracks_an_earlier_split(self):
        head = struct.pack("<16i", 0x31594142, 0, 0, 0, 10, 1, 0, 0, 5, 1, 0, 0, 2, 8, 0, 0)
        rows = struct.pack("<12i", 0, 4, 9, 265, 42, 0, 4, 4, 521, 265 | WALL_BIT, 32, 0)
        other = [[x + 200, z, f] for x, z, f in self.outline]
        verts = b"".join(struct.pack("<3i", *v) for v in self.outline + other)
        record = struct.pack("<IiHHB", 6, 20, 1, 1, 123)
        tile = head + bytes(6) + rows + verts + struct.pack("<4sI", b"SFPT", 1) + record
        pieces = [cut_vertices(p, self.outline) for p in self.parts()]
        sq = SimpleNamespace(verts=pieces[0] + pieces[1] + other)
        changes = {
            outline_key(self.outline): [[0, 4, 9, 265, 38, 0], [4, 4, 9, 265, 39, 0]],
            outline_key(other): [[8, 4, 9, 265, 40, 0]],
        }
        _, _, buildings, _, records = unpack(replace(tile, changes, sq, set()))
        self.assertEqual(buildings[-1][1], [521, 265 | WALL_BIT, 40, 0])
        self.assertEqual(records, [struct.pack("<I", 10) + record[4:]])


@unittest.skipUnless(os.getenv("NORTH_BEACH_DIST"), "requires a staged San Francisco release")
class ReleasedFronts(unittest.TestCase):
    """Read every seam copy from the release, independently of the bake's counts."""

    @classmethod
    def setUpClass(cls):
        sf = Path(os.environ["NORTH_BEACH_DIST"]) / "sf"
        manifest = sf / json.loads((sf / "current.json").read_text())["manifest"]
        cls.rows = {}
        for level, x, z in tile_keys(NAME, (8, 0, 0)):
            if level:
                continue
            path = manifest.parent / f"tiles/0/{x}_{z}.bay"
            for _, row, vertices in unpack(path.read_bytes())[2]:
                cls.rows.setdefault(vertices[0][:2], []).append((row, vertices))

    def copies(self, x, z):
        self.assertIn((x, z), self.rows, f"missing front at {x}, {z}")
        return self.rows[x, z]

    def test_columbus_two_upper_floors_over_a_shop(self):
        for (_, _, style, base), _ in self.copies(519576, 661783):
            self.assertEqual((base, style & 255, style >> 20 & 7), (240, 38, 1))

    def test_union_green_casings_paired_windows_and_no_false_escape(self):
        for (wall, trim, style, _), vertices in self.copies(521766, 661174):
            self.assertTrue(trim & WALL_BIT)
            self.assertEqual((wall >> 8, trim >> 8 & 255), (3, 95))
            self.assertEqual((style & 255, style >> 8 & 255, style >> 20 & 7), (36, 16, 1))
            self.assertFalse(any(f >> 24 & 32 for _, _, f in vertices))

    def test_round_bay_has_room_for_sashes(self):
        for (wall, _, _, _), vertices in self.copies(521777, 661237):
            self.assertEqual(wall >> 8, 48)
            self.assertGreaterEqual(
                sum(
                    a[1] > 661200 and a[2] & 2 != 0 and abs(b[0] - a[0]) >= 10
                    for a, b in edges(vertices)
                ),
                2,
            )

    def test_white_wedge_is_one_measured_wall_over_shops(self):
        for (wall, trim, style, _), _ in self.copies(521817, 663550):
            self.assertEqual((wall >> 8, bool(trim & WALL_BIT), style >> 20 & 7), (2, True, 1))

    def test_each_side_of_a_real_parcel_cut_has_its_own_eave(self):
        for x, z, roof in [
            (521037, 662945, 364),
            (521146, 662927, 311),
            (521135, 657315, 485),
            (521163, 657479, 575),
        ]:
            for _, vertices in self.copies(x, z):
                self.assertEqual({f >> 8 & 65535 for _, _, f in vertices if f & 128}, {roof})
