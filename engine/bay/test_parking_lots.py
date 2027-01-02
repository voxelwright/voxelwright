"""Regression tests for single-tenant anchor houses (ANC1), parking lots (PKL1), and OSM parking semantics (#3232)."""

import struct
import unittest
from pathlib import Path

import numpy as np
from shapely.geometry import LineString, Point, Polygon

import anchor_houses
import parking_lots
import street_sources


def _parse_pkl1_polygons(blob: bytes) -> list[Polygon]:
    assert blob[:4] == b"PKL1"
    count = struct.unpack_from("<I", blob, 4)[0]
    off = 8
    polys: list[Polygon] = []
    for _ in range(count):
        lx, lz, _hx, _hz, nv, nh, na = struct.unpack_from("<iiiiHBB", blob, off)
        off += 20
        ext = []
        for _ in range(nv):
            dx, dz = struct.unpack_from("<hh", blob, off)
            off += 4
            ext.append((lx + dx, lz + dz))
        holes = []
        for _ in range(nh):
            hn = struct.unpack_from("<H", blob, off)[0]
            off += 2
            ring = []
            for _ in range(hn):
                dx, dz = struct.unpack_from("<hh", blob, off)
                off += 4
                ring.append((lx + dx, lz + dz))
            holes.append(ring)
        off += na * 8
        polys.append(Polygon(ext, holes=holes))
    assert off == len(blob)
    return polys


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
            {"n": "Whole Moods Market", "c": "supermarket", "b": "Whole Moods", "x": 120.0, "z": 100.5, "w": 14.0},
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

    def test_build_lot_fills_buffer_gaps_keeps_real_shrub_beds_and_rejects_cyan_cars(self):
        # Synthetic square: west_cells = 0, north_cells = 0, 100 m x 100 m (200x200 NAIP pixels at 0.5 m, pad=0).
        rgb = np.full((200, 200, 3), 120, dtype=np.uint8)
        nir = np.full((200, 200), 115.0, dtype=np.float32)  # bare asphalt: NDVI ~ -0.02
        gnd = np.full((100, 100), 10.0, dtype=np.float32)
        top = np.full((400, 400), 10000, dtype=np.int32)  # 10.0 m = flat ground

        # 1. Real planted shrub bed at x in [20..24 m], z in [20..23 m] (12 m^2, NDVI ~ 0.27, non-blue, height 2.0 m).
        rgb[40:46, 40:48] = (85, 92, 98)
        nir[40:46, 40:48] = 150.0
        top[80:92, 80:96] = 12000

        # 2. Bright cyan parked car at x in [35..37 m], z in [20..22 m] (4 m^2, high raw NDVI but B-G = +56, height 1.5 m).
        rgb[40:44, 70:74] = (49, 155, 211)
        nir[40:44, 70:74] = 164.0
        top[80:88, 140:148] = 11500

        aerial = parking_lots.SquareAerial(
            west_cells=0.0,
            north_cells=0.0,
            pad=0,
            rgb=rgb,
            nir=nir,
            gnd=gnd,
            top=top,
            frame={"west": 500000.0, "north": 4250000.0, "groundStep": 1.0, "step": 0.25},
        )
        parcel = Polygon([(50, 50), (500, 50), (500, 450), (50, 450)])
        # Two parallel aisles 19 m apart -> 8 m buffers leave an accidental 3 m non-leafy buffer-gap hole!
        aisle_a = LineString([(100, 100), (100, 400)]).buffer(80.0, cap_style="round")
        aisle_b = LineString([(290, 100), (290, 400)]).buffer(80.0, cap_style="round")
        aisle_top = LineString([(100, 100), (290, 100)]).buffer(80.0, cap_style="round")
        aisle_bot = LineString([(100, 400), (290, 400)]).buffer(80.0, cap_style="round")
        aisle_area = aisle_a.union(aisle_b).union(aisle_top).union(aisle_bot)
        self.assertGreater(len(aisle_area.interiors), 0, "precondition: aisle buffer loop has an interior gap")

        out = parking_lots.build_lot_with_verified_islands(parcel, aisle_area, None, None, aerial)
        self.assertEqual(len(out), 1)
        lot = out[0]
        # Accidental non-leafy buffer gap at (195, 250) must be filled (inside paved lot).
        self.assertTrue(lot.contains(Point(195, 250)), "non-leafy aisle-buffer gap must be filled")
        # Real aerial shrub bed at (220, 215) must be preserved outside paved lot (as a hole).
        self.assertFalse(lot.contains(Point(220, 215)), "real leaf-backed shrub bed must be cut out as a hole")
        # Cyan parked car at (360, 210) must NOT be preserved as an island (stays paved so pack.rs clears it).
        self.assertTrue(lot.contains(Point(360, 210)), "cyan parked car must not create a preserved shrub hole")

    def test_street_sources_extracts_surface_parking_not_garages(self):
        items = {
            ("way", 1): {"type": "way", "id": 1, "nodes": [10, 11, 12, 10], "tags": {"amenity": "parking", "parking": "surface"}},
            ("way", 2): {"type": "way", "id": 2, "nodes": [20, 21, 22, 20], "tags": {"amenity": "parking", "parking": "multi-storey", "building": "yes"}},
            ("way", 3): {"type": "way", "id": 3, "nodes": [30, 31, 32, 30], "tags": {"amenity": "parking", "parking": "underground"}},
        }
        sem = street_sources.extract_semantics(items)
        self.assertEqual([p["id"] for p in sem["parking"]], [1])

    def test_checked_in_sf_tables_cover_3950_24th_st_preserve_real_beds_and_clear_car_artifact(self):
        sf = Path(__file__).resolve().parents[1] / "sf"
        anc = (sf / "anchor-houses.bin").read_bytes()
        self.assertEqual(anc[:4], b"ANC1")
        n = struct.unpack_from("<I", anc, 4)[0]
        keys = struct.unpack_from(f"<{n}Q", anc, 8)
        self.assertIn(0xbd2bfeba954db931, keys)

        pkl = (sf / "parking-lots.bin").read_bytes()
        polys = _parse_pkl1_polygons(pkl)
        self.assertGreater(len(polys), 500)
        total_holes = sum(len(p.interiors) for p in polys)
        self.assertGreater(total_holes, 50, "citywide PKL1 must preserve real leaf-backed planted beds")

        def covered_by_any(cx: int, cz: int) -> bool:
            pt = Point(cx, cz)
            return any(p.contains(pt) for p in polys)

        # Site A (3950 24th St): open stalls & the parked cyan car artifact (50140.1, 71582.7) stay covered
        # so runtime paves the stalls and clears the parked-car lidar blob.
        self.assertTrue(covered_by_any(501380, 715800), "Site A open stalls must be covered by PKL1")
        self.assertTrue(covered_by_any(501401, 715827), "Site A cyan parked-car artifact must be covered for clearing")

        # Site B (bf8886d1): open asphalt stalls stay covered, while BOTH real planted shrub beds
        # (52098, 73852 and 52095, 73843) are excluded as verified planted holes so they survive intact.
        self.assertTrue(covered_by_any(520880, 738480), "Site B open asphalt stalls must be covered by PKL1")
        self.assertFalse(covered_by_any(520978, 738522), "Site B real planted shrub bed 1 (52098, 73852) must survive")
        self.assertFalse(covered_by_any(520952, 738429), "Site B real planted shrub bed 2 (52095, 73843) must survive")

        # 34 m^2 citywide hedge (48126, 65937) must also survive outside paved PKL1 polygons.
        self.assertFalse(covered_by_any(481260, 659370), "34 m^2 hedge at (48126, 65937) must survive")


if __name__ == "__main__":
    unittest.main()
