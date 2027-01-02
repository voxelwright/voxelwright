"""Regression tests for single-tenant anchor houses (ANC1), parking lots (PKL1), and OSM parking semantics (#3232)."""

import struct
import unittest
from pathlib import Path

import numpy as np
from shapely.geometry import LineString, Polygon

import anchor_houses
import parking_lots
import street_sources


class TestSupermarketAndParkingLots(unittest.TestCase):
    def test_find_anchor_keys_selects_sole_supermarket_and_skips_multi_tenant_malls(self):
        dtype = np.dtype([
            ("key", "<u8"), ("x", "<i4"), ("z", "<i4"), ("turn", "<i4"), ("foot", "<i4"),
            ("w", "<u2"), ("d", "<u2"), ("style", "u1"), ("floors", "u1"), ("streets", "u1"),
            ("trade", "u1"), ("scheme", "u1"), ("wall_ci", "u1"), ("eave", "u1"), ("detail", "u1"),
            ("seed", "<u4"), ("gnd", "<i2", (36,)),
        ])
        houses = np.zeros(3, dtype=dtype)
        # House 0: wide single-storey sole supermarket (like 3950 24th St) -> MUST match.
        houses[0]["key"] = 0x1111
        houses[0]["x"] = 10000  # 1000 cells = 100 m
        houses[0]["z"] = 10000
        houses[0]["w"] = 4200  # 42 m
        houses[0]["d"] = 2700  # 27 m
        houses[0]["floors"] = 0
        houses[0]["trade"] = 3  # Cafe
        # House 1: wide strip mall with supermarket + competing salon -> MUST NOT match.
        houses[1]["key"] = 0x2222
        houses[1]["x"] = 30000
        houses[1]["z"] = 10000
        houses[1]["w"] = 5000
        houses[1]["d"] = 2500
        houses[1]["floors"] = 0
        houses[1]["trade"] = 0  # Grocery
        # House 2: tall 7-storey office/tower with supermarket -> MUST NOT match.
        houses[2]["key"] = 0x3333
        houses[2]["x"] = 50000
        houses[2]["z"] = 10000
        houses[2]["w"] = 5000
        houses[2]["d"] = 3000
        houses[2]["floors"] = 7
        houses[2]["trade"] = 2  # Lobby

        shops = [
            {"n": "Whole Foods Market", "c": "supermarket", "b": "Whole Foods Market", "x": 120.0, "z": 100.5, "w": 14.0},
            {"n": "Boss Supermarket", "c": "supermarket", "x": 310.0, "z": 100.5, "w": 14.0},
            {"n": "Neighbor Nail Salon", "c": "salon", "x": 330.0, "z": 100.5, "w": 6.0},
            {"n": "Tower Market", "c": "supermarket", "x": 520.0, "z": 100.5, "w": 14.0},
        ]
        keys = anchor_houses.find_anchor_keys(houses, shops)
        self.assertEqual(keys, [0x1111])
        encoded = anchor_houses.encode_anc1(keys)
        self.assertEqual(encoded[:4], b"ANC1")
        self.assertEqual(struct.unpack_from("<IQ", encoded, 4), (1, 0x1111))

    def test_encode_pkl1_preserves_interior_islands_and_aisles(self):
        # Polygon with an interior planted island hole and one parking aisle centerline.
        pg = Polygon(
            [(1000, 2000), (1400, 2000), (1400, 2300), (1000, 2300)],
            holes=[[(1160, 2100), (1240, 2100), (1240, 2200), (1160, 2200)]],
        )
        aisles = [LineString([(1050, 2020), (1050, 2280)])]
        rec = parking_lots.extract_polygon_record(pg, aisles)
        self.assertIsNotNone(rec)
        self.assertEqual(len(rec.holes), 1, "interior planted island ring must be preserved")
        self.assertEqual(len(rec.aisles), 1, "clipped parking aisle segment must be preserved")

        blob = parking_lots.encode_pkl1([rec])
        self.assertEqual(blob[:4], b"PKL1")
        count, lx, lz, hx, hz, nv, nh, na = struct.unpack_from("<IiiiiHBB", blob, 4)
        self.assertEqual((count, lx, lz, hx, hz, nv, nh, na), (1, 1000, 2000, 1400, 2300, 4, 1, 1))
        expected_len = 8 + 20 + 4 * 4 + (2 + 4 * 4) + 1 * 8
        self.assertEqual(len(blob), expected_len)

    def test_street_sources_extracts_surface_parking_not_garages(self):
        items = {
            ("way", 1): {"type": "way", "id": 1, "nodes": [10, 11, 12, 10], "tags": {"amenity": "parking", "parking": "surface"}},
            ("way", 2): {"type": "way", "id": 2, "nodes": [20, 21, 22, 20], "tags": {"amenity": "parking", "parking": "multi-storey", "building": "yes"}},
            ("way", 3): {"type": "way", "id": 3, "nodes": [30, 31, 32, 30], "tags": {"amenity": "parking", "parking": "underground"}},
        }
        sem = street_sources.extract_semantics(items)
        self.assertEqual([p["id"] for p in sem["parking"]], [1])

    def test_checked_in_sf_tables_cover_3950_24th_st_with_islands_and_aisles(self):
        sf = Path(__file__).resolve().parents[1] / "sf"
        anc = (sf / "anchor-houses.bin").read_bytes()
        self.assertEqual(anc[:4], b"ANC1")
        n = struct.unpack_from("<I", anc, 4)[0]
        keys = struct.unpack_from(f"<{n}Q", anc, 8)
        self.assertIn(0xbd2bfeba954db931, keys)
        pkl = (sf / "parking-lots.bin").read_bytes()
        self.assertEqual(pkl[:4], b"PKL1")
        m = struct.unpack_from("<I", pkl, 4)[0]
        self.assertGreater(m, 500)
        # Walk binary records and confirm preserved interior islands and aisle segments exist citywide.
        off = 8
        total_holes = 0
        total_aisles = 0
        for _ in range(m):
            lx, lz, hx, hz, nv, nh, na = struct.unpack_from("<iiiiHBB", pkl, off)
            off += 20 + nv * 4
            total_holes += nh
            total_aisles += na
            for _ in range(nh):
                hn = struct.unpack_from("<H", pkl, off)[0]
                off += 2 + hn * 4
            off += na * 8
        self.assertEqual(off, len(pkl))
        self.assertGreater(total_holes, 50, "citywide PKL1 must preserve interior planted islands")
        self.assertGreater(total_aisles, m, "citywide PKL1 must carry aisle segments for stall markings")


if __name__ == "__main__":
    unittest.main()
