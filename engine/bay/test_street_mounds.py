"""Unit and integration tests for build-time street mound repair in street_detail.py (#1115).

Covers:
  1. Carriageway 1D corridor flattening (flattens isolated road mounds smoothly without raising ground
     or leaving a hard rim step, while preserving convex hill crests, split-level parallel roads, and bridges).
  2. Sidewalk strip bump capping (including leafy NAIP-NIR GRASS mounds restored to PAVEMENT, skipping STEPS).
  3. Steep off-corridor hillside bank paving reclassified to GRASS/ROCK instead of cutting cliffs.
  4. DataSF street-tree replacement when a tree was baked into a flattened mound with no lidar trunk within 3.5 m.

Run: `~/.village/engine/bay/venv/bin/python -m unittest test_street_mounds` from engine/bay.
"""

import io
import json
import unittest
import zipfile
from collections import Counter

import numpy as np
from PIL import Image
from pyproj import Transformer

import street_detail
import street_graph

BACK = Transformer.from_crs(26910, 4326, always_xy=True)


def lonlat(e, n):
    return list(BACK.transform(e, n))


class SyntheticSquare:
    """100 m x 100 m square (101 x 101 ground at 1 m, 200 x 200 class/top at 0.5 m)."""

    def __init__(self, x0=520000, z0=670000, base_g=200):
        gw, tw = 101, 200
        self.h = [0] * 16
        self.h[1], self.h[2], self.h[3] = x0, z0, 1000
        self.h[4], self.h[5], self.h[6], self.h[7] = 10, gw, x0, z0
        self.h[8], self.h[9], self.h[10], self.h[11] = 5, tw, x0, z0
        self.ground = np.full((gw, gw), base_g, dtype=np.int16)
        self.g2 = np.repeat(np.repeat(self.ground[:-1, :-1], 2, 0), 2, 1)
        self.top = np.full((tw, tw), -32768, dtype=np.int16)
        self.cls = np.full((tw, tw), 6, dtype=np.uint8)  # YARD default
        self.tint = np.zeros_like(self.cls)
        self.rows = []
        self.verts = []
        self.trunks = []

    def sync_g2(self):
        self.g2 = np.repeat(np.repeat(self.ground[:-1, :-1], 2, 0), 2, 1)

    def window(self, poly):
        return street_detail.Square.window(self, poly)

    def polygon(self, row):
        return street_detail.Square.polygon(self, row)


def make_archive(tw=200, *, trees=(), leafy=False):
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as z:
        red = (80, 110, 80) if leafy else (110, 110, 110)
        nir = (180, 180, 180) if leafy else (95, 95, 95)
        for name, col in (("naip.png", red), ("naip-nir.png", nir)):
            png = io.BytesIO()
            Image.new("RGB", (tw, tw), col).save(png, "PNG")
            z.writestr(name, png.getvalue())
        z.writestr("trees.geojson", json.dumps({"type": "FeatureCollection", "features": list(trees)}))
    buf.seek(0)
    return zipfile.ZipFile(buf)


class PlantTests(unittest.TestCase):
    def test_presets_on_blank_ground(self):
        for form, (bits, height, radius, stem) in street_detail.PLANTS.items():
            with self.subTest(form=form):
                sq = SyntheticSquare()
                self.assertTrue(street_detail.plant(sq, 520502, 670502, form))
                self.assertEqual(sq.top[100, 100], 200 + round(10 * height))
                self.assertGreater(np.count_nonzero(sq.cls & 8), 6)
                self.assertEqual(len(sq.trunks), int(bool(stem)))
                if stem:
                    self.assertEqual(sq.trunks[0][3], bits | street_detail.TRUNK_SPECIES_KNOWN
                                     | street_detail.TRUNK_PLANTED | (round(radius * 10) << 8) | stem)

    def test_blocked_or_invalid_root_leaves_tile_untouched(self):
        sq = SyntheticSquare()
        for surface in (0, 5, 1 | street_detail.STEPS, 6 | 16):
            sq.cls[100, 100] = surface
            self.assertFalse(street_detail.plant(sq, 520502, 670502, "plane"))
        with self.assertRaises(ValueError):
            street_detail.plant(sq, 520502, 670502, "shrub", height_m=4)
        self.assertFalse(sq.trunks)
        self.assertFalse((sq.cls & 8).any())

    def test_palms_require_a_nearby_supporting_surface_before_writing(self):
        for form in ("fan", "feather"):
            sq = SyntheticSquare()
            sq.cls.fill(7)  # ROCK
            sq.cls[100, 104] = 6  # outside the loader's three-sample search
            before = sq.cls.copy()
            self.assertFalse(street_detail.plant(sq, 520502, 670502, form))
            np.testing.assert_array_equal(sq.cls, before)
            self.assertTrue((sq.top == -32768).all() and not sq.tint.any() and not sq.trunks)
            sq.cls[100, 103] = 6
            # At the very edge of a narrow 30 m crown the only yard
            # sample is more than 4.5 m below the peak.
            self.assertFalse(street_detail.plant(sq, 520502, 670502, form, height_m=30, radius_m=1.5))
            self.assertFalse(sq.trunks or (sq.cls & 8).any())
            self.assertTrue(street_detail.plant(sq, 520502, 670502, form))
            self.assertEqual(len(sq.trunks), 1)

    def test_crown_marks_only_written_samples_and_allows_overlapping_roots(self):
        sq = SyntheticSquare()
        sq.cls[100, 102] = 2 | 8
        sq.top[100, 102] = 400  # taller survey return inside the planting radius
        self.assertTrue(street_detail.plant(sq, 520502, 670502, "plane"))
        self.assertEqual(sq.cls[100, 102], 2 | 8)
        self.assertEqual(sq.cls[100, 100], 6 | 8 | 16)
        self.assertTrue(street_detail.plant(sq, 520507, 670502, "cypress"))

    def test_grid_offsets_do_not_wrap_the_root_to_the_opposite_edge(self):
        sq = SyntheticSquare()
        sq.h[6] += 10
        self.assertFalse(street_detail.plant(sq, 520001, 670502))
        self.assertFalse(sq.trunks)

    def test_shrub_must_have_a_connected_bed_before_any_write(self):
        sq = SyntheticSquare()
        sq.cls.fill(1)
        blocked = np.ones_like(sq.cls, dtype=bool)
        blocked[100, 98:103] = False
        # Two extra diagonal samples make seven in total but only five connected.
        blocked[98, 100] = blocked[102, 100] = False
        self.assertFalse(street_detail.plant(sq, 520502, 670502, "shrub", radius_m=1, buildings=blocked))
        self.assertTrue((sq.top == -32768).all() and (sq.cls == 1).all() and not sq.tint.any())
        blocked[99, 100] = False
        self.assertTrue(street_detail.plant(sq, 520502, 670502, "shrub", radius_m=1, buildings=blocked))
        self.assertEqual(np.count_nonzero(sq.cls & 8), 7)
        self.assertFalse(street_detail.plant(sq, 520502, 670502, "shrub", radius_m=1, buildings=blocked))

    def test_shrub_checks_each_grass_or_pavement_patch_across_a_yard(self):
        for root in (6, 2):
            for fringe, height, accepted in ((2, 2.7, False), (1, 1.2, False),
                                             (2, 1.7, True), (6, 2.7, True)):
                with self.subTest(root=root, fringe=fringe, height=height):
                    sq = SyntheticSquare()
                    sq.cls[99:102, 99:102] = root
                    # A yard strip separates the centre from five more samples.
                    sq.cls[98:103, 103] = fringe
                    before = sq.cls.copy()
                    self.assertEqual(street_detail.plant(sq, 520502, 670502, "shrub",
                                                         height_m=height, radius_m=2), accepted)
                    if accepted:
                        self.assertTrue((sq.cls[98:103, 103] & 8).all())
                    else:
                        np.testing.assert_array_equal(sq.cls, before)
                        self.assertTrue((sq.top == -32768).all() and not sq.tint.any())

    def test_tall_plane_requires_a_supported_crown_before_writing(self):
        sq = SyntheticSquare()
        sq.cls.fill(1)
        blocked = np.ones_like(sq.cls, dtype=bool)
        blocked[100, 97:104] = False
        self.assertFalse(street_detail.plant(sq, 520502, 670502, "plane", radius_m=1.5, buildings=blocked))
        self.assertTrue((sq.top == -32768).all() and (sq.cls == 1).all() and not sq.trunks)
        blocked[99:102, 99:102] = False
        self.assertTrue(street_detail.plant(sq, 520502, 670502, "plane", radius_m=1.5, buildings=blocked))

    def test_minimum_shrub_follows_the_interpolated_grade(self):
        sq = SyntheticSquare()
        sq.ground[:] = 150 + np.arange(101)
        sq.sync_g2()
        self.assertTrue(street_detail.plant(sq, 520507, 670502, "shrub", height_m=0.5))
        self.assertEqual(list(sq.top[100, 100:103]), [205, 206, 206])

    def test_padding_cannot_own_a_plant(self):
        sq = SyntheticSquare()
        sq.h[1:4] = [520100, 670100, 800]
        for form in ("shrub", "plane"):
            self.assertFalse(street_detail.plant(sq, 520099, 670502, form))
            self.assertFalse(street_detail.plant(sq, 520900, 670502, form))
        self.assertFalse(sq.trunks or (sq.cls & 8).any())

    def test_neighbour_padding_does_not_erase_the_owned_crown_or_shrub(self):
        import struct
        from pathlib import Path
        from tempfile import TemporaryDirectory
        from unittest.mock import patch
        import earth
        import tiles

        def square(path, x, grade=200):
            data = bytearray(earth.pack(x, 0, 1000, 10, np.full((101, 101), grade), 5, x, 0,
                                        np.full((200, 200), -32768), np.full((200, 200), 2),
                                        np.zeros((200, 200))))
            struct.pack_into("<3i", data, 4, x + 100, 100, 800)
            path.write_bytes(data)
            return street_detail.Square(path)

        with TemporaryDirectory() as folder, patch.object(tiles, "PACKS", folder):
            owner, neighbour = Path(folder) / "a.bay", Path(folder) / "b.bay"
            sq = square(owner, 0)
            other = square(neighbour, 800, grade=212)
            for bed, x in [(sq, 897), (other, 902)]:
                self.assertTrue(street_detail.plant(bed, x, 702, "shrub", height_m=0.5))
            other.write(neighbour)
            self.assertTrue(street_detail.plant(sq, 852, 402, "plane"))
            self.assertTrue(street_detail.plant(sq, 852, 602, "shrub"))
            sq.write(owner)
            # Supply empty fallback terrain outside the two surveyed squares.
            fill = (200, -32768, 2, 0, None, [], [], [], None)
            with patch.object(earth, "parts", return_value=fill):
                tiles.cut([owner, neighbour], wanted={(0, 0, 0)})
            out = tiles.read(Path(folder) / "tiles/0/0_0.bay")
            self.assertEqual(out["trunks"], [tuple(sq.trunks[0])])
            # Both shrubs share the ground corner at x=900. Each must
            # still rise five cells above its own interpolated final grade.
            for x in (897, 902):
                k = (702 - out["tz0"]) // 5, (x - out["tx0"]) // 5
                i, u = divmod(x, 10)
                a, b = map(int, out["ground"][70, i:i+2])
                self.assertEqual(out["top"][k], (a*(10-u) + b*u + 5)//10 + 5)
            for z, height in [(402, 290), (602, 213)]:
                k = (z - out["tz0"]) // 5, (852 - out["tx0"]) // 5
                self.assertEqual(out["top"][k], height)
                self.assertTrue(out["class"][k] & 8)
                self.assertTrue((out["ground"][z//10:z//10+2, 85:87] == 200).all())

    def test_inventory_matching_keeps_planted_and_measured_trunks_distinct(self):
        sq = SyntheticSquare()
        sq.trunks = [[520502, 670502, 290, 2 | (25 << 8)], [520532, 670502, 290, 2 | (10 << 8)]]
        self.assertTrue(street_detail.plant(sq, 520502, 670482, "plane", radius_m=1))
        planted = sq.trunks[-1].copy()
        with make_archive() as src:
            street_detail.trees(sq, src, {"osmTrees": [[99, 520502, 670502, "broadleaf"]]}, Counter())
        for tr in sq.trunks[:2]:
            self.assertTrue(tr[3] & street_detail.TRUNK_SPECIES_KNOWN)
            self.assertFalse(tr[3] & street_detail.TRUNK_PLANTED)
        self.assertTrue(planted[3] & street_detail.TRUNK_PLANTED)
        self.assertEqual(sq.trunks[-1], planted)

    def test_a_recorded_tree_grows_to_its_trunk_diameter_and_an_empty_pit_grows_nothing(self):
        def record(x, species, dbh):
            lon, lat = lonlat(500000 + x / 10, 4250000 - 670502 / 10)
            return {"type": "Feature", "properties": {"planttype": "Tree", "species": species, "mapdbh": dbh,
                                                     "longitude": lon, "latitude": lat}}
        sq = SyntheticSquare()
        sq.cls.fill(2 | 8)  # leafy verge all over
        records = [record(520152, "Platanus x hispanica :: Sycamore", "3"),
                   record(520502, "Platanus x hispanica :: Sycamore", "25"),
                   record(520852, "Planting site :: Planting Site", "3")]
        with make_archive(trees=records) as src:
            street_detail.trees(sq, src, {}, Counter(), replace_missing=True)
        grown = sorted((x, top - 200, (flags >> 8) & 255) for x, _, top, flags in sq.trunks)
        self.assertEqual(grown, [(520152, 70, 22), (520502, 130, 40)])

    def test_species_names_use_the_same_presets(self):
        for name, form in [("Ficus microcarpa", "ficus"), ("Eucalyptus globulus", "gum"),
                           ("Hesperocyparis macrocarpa", "cypress"), ("Acer palmatum", "broadleaf")]:
            self.assertEqual(street_detail.tree_form(name), form)


class StreetMoundsRepairTests(unittest.TestCase):
    def test_carriageway_mound_flattened_smoothly_without_raising_or_rim_step(self):
        # Straight east-west road at z = z0 + 500 (j = 50 on 1 m grid, rows 88..112 on 0.5 m grid), 10% steady grade.
        x0, z0 = 520000, 670000
        sq = SyntheticSquare(x0, z0, base_g=200)
        for gi in range(101):
            sq.ground[:, gi] = 200 + gi  # 10% climb eastwards
        sq.cls[88:112, :] = 0  # ROAD (12 m wide)
        sq.cls[80:88, :] = 1   # north sidewalk
        sq.cls[112:120, :] = 1 # south sidewalk
        # Plant a 1.5 m Gaussian mound centred at (gi=50, gj=52) on the south lane (like 48th Ave 172_276).
        for gj in range(47, 56):
            for gi in range(45, 56):
                r2 = ((gi - 50) / 2.6) ** 2 + ((gj - 52) / 2.2) ** 2
                sq.ground[gj, gi] += int(round(15.0 * np.exp(-r2)))
        sq.sync_g2()
        before = sq.ground.copy()

        network = {
            "roads": [
                {
                    "id": "10/1/2",
                    "nodes": [1, 2],
                    "line": [[x0, z0 + 500], [x0 + 1000, z0 + 500]],
                    "lanes": 2,
                    "bridge": "no",
                    "tunnel": "no",
                }
            ],
            "closed": [],
            "kerbs": [
                {"id": "k1", "line": [[x0, z0 + 440], [x0 + 1000, z0 + 440]]},
                {"id": "k2", "line": [[x0, z0 + 560], [x0 + 1000, z0 + 560]]},
            ],
            "pavements": [],
        }
        stats = Counter()
        with make_archive() as src:
            street_detail.street_mounds(sq, src, network, stats)

        self.assertGreater(stats["roadMoundSamplesFlattened"], 8)
        # Peak was +15 cells above the 250 road grade; after lowering it must sit within 1 cell of 250.
        self.assertLessEqual(int(sq.ground[52, 50]), 251)
        self.assertGreaterEqual(int(sq.ground[52, 50]), 249)
        # Strictly non-raising everywhere (never digs up or lifts normal road).
        self.assertTrue((sq.ground <= before).all())
        # No hard rim step: max adjacent 1 m gradient across the flattened road stays <= 20% (2 cells/m).
        road_band = sq.ground[46:55, 40:61]
        max_step = max(int(np.abs(np.diff(road_band, axis=0)).max()), int(np.abs(np.diff(road_band, axis=1)).max()))
        self.assertLessEqual(max_step, 2)

    def test_convex_hill_crest_split_level_roads_and_bridges_preserved(self):
        # 1) Convex hill crest along an east-west road: +20% up to x=50 m, smoothly rounding over a 25 m crest, -20% down.
        x0, z0 = 520000, 670000
        sq = SyntheticSquare(x0, z0, base_g=200)
        for gi in range(101):
            # Smooth hyperbolic-secant/parabolic hill crest (~5 m tall over 100 m, max grade ~20%).
            u = (gi - 50) / 25.0
            sq.ground[:, gi] = int(round(200 + 50.0 / (1.0 + u * u)))
        sq.cls[88:112, :] = 0
        sq.sync_g2()
        before = sq.ground.copy()
        network = {
            "roads": [{"id": "20/1/2", "nodes": [1, 2], "line": [[x0, z0 + 500], [x0 + 1000, z0 + 500]], "lanes": 2, "bridge": "no", "tunnel": "no"}],
            "closed": [],
            "kerbs": [],
            "pavements": [],
        }
        stats = Counter()
        with make_archive() as src:
            street_detail.street_mounds(sq, src, network, stats)
        self.assertEqual(stats["roadMoundSamplesFlattened"], 0)
        np.testing.assert_array_equal(sq.ground, before)

        # 2) Split-level parallel hillside roads (like Market St & Grand View Ave 196_286): 6 m height difference across kerbs.
        sq2 = SyntheticSquare(x0, z0, base_g=300)
        sq2.ground[:48, :] = 360  # upper road at 36.0 m
        sq2.ground[48:52, :] = np.linspace(360, 300, 4, dtype=np.int16)[:, None]  # retaining wall
        sq2.ground[52:, :] = 300  # lower road at 30.0 m
        sq2.cls[60:94, :] = 0     # upper carriageway
        sq2.cls[94:106, :] = 1    # retaining wall strip
        sq2.cls[106:140, :] = 0   # lower carriageway
        sq2.sync_g2()
        before2 = sq2.ground.copy()
        net2 = {
            "roads": [
                {"id": "30/1/2", "nodes": [1, 2], "line": [[x0, z0 + 380], [x0 + 1000, z0 + 380]], "lanes": 2, "bridge": "no", "tunnel": "no"},
                {"id": "31/3/4", "nodes": [3, 4], "line": [[x0, z0 + 610], [x0 + 1000, z0 + 610]], "lanes": 2, "bridge": "no", "tunnel": "no"},
            ],
            "closed": [],
            "kerbs": [
                {"id": "ka", "line": [[x0, z0 + 470], [x0 + 1000, z0 + 470]]},
                {"id": "kb", "line": [[x0, z0 + 530], [x0 + 1000, z0 + 530]]},
            ],
            "pavements": [],
        }
        stats2 = Counter()
        with make_archive() as src:
            street_detail.street_mounds(sq2, src, net2, stats2)
        self.assertEqual(stats2["roadMoundSamplesFlattened"], 0)
        self.assertEqual(int(sq2.ground[38, 50]), 360)
        self.assertEqual(int(sq2.ground[61, 50]), 300)
        np.testing.assert_array_equal(sq2.ground[:47, :], before2[:47, :])
        np.testing.assert_array_equal(sq2.ground[53:, :], before2[53:, :])

    def test_leafy_sidewalk_mound_flattened_and_replaced_with_datasf_tree(self):
        # Road along z = z0 + 450, kerb at z0 + 500, sidewalk at z0 + 500..530.
        # A 1.4 m tree crown was baked into the sidewalk DEM and marked GRASS by NAIP NIR.
        x0, z0 = 520000, 670000
        sq = SyntheticSquare(x0, z0, base_g=200)
        sq.cls[80:100, :] = 0  # ROAD
        sq.cls[100:108, :] = 1  # PAVEMENT sidewalk strip (0..4 m south of kerb)
        # Leafy mound at gi=50, gj=51..52 (1..2 m south of kerb)
        for gj in range(50, 54):
            for gi in range(48, 53):
                r2 = ((gi - 50) / 1.8) ** 2 + ((gj - 51.5) / 1.4) ** 2
                sq.ground[gj, gi] += int(round(14.0 * np.exp(-r2)))
        sq.cls[100:107, 96:106] = 2 | 8  # GRASS + CANOPY (NIR blind spot)
        # Surveyed STEPS elsewhere on the sidewalk must NOT be touched.
        sq.cls[100:108, 150:166] = 1 | street_detail.STEPS
        sq.ground[51:53, 76:82] = 212
        sq.sync_g2()

        # DataSF broadleaf tree right at the flattened mound, a fan palm 15 m east with NAIP canopy but no lidar trunk,
        # a kerb-edge leafy tree at z0 + 498 (containing pixel 99 = ROAD, whereas round(498/5)=100 = PAVEMENT)
        # that must be relocated onto PAVEMENT so bay.rs Pack::cell does not discard it as ROAD, and a 4th record
        # on bare concrete far from any mound or canopy that must NOT sprout a phantom tree.
        tx_mound, tz_mound = x0 + 505, z0 + 515
        tx_palm, tz_palm = x0 + 655, z0 + 515
        tx_edge, tz_edge = x0 + 305, z0 + 498
        tx_bare, tz_bare = x0 + 155, z0 + 515
        sq.cls[102:105, 130:133] |= 8  # NAIP-NIR canopy at palm site
        sq.cls[100:103, 60:63] |= 8    # NAIP-NIR canopy on sidewalk beside kerb-edge tree
        lon_m, lat_m = lonlat(500000 + tx_mound / 10.0, 4250000 - tz_mound / 10.0)
        lon_p, lat_p = lonlat(500000 + tx_palm / 10.0, 4250000 - tz_palm / 10.0)
        lon_e, lat_e = lonlat(500000 + tx_edge / 10.0, 4250000 - tz_edge / 10.0)
        lon_b, lat_b = lonlat(500000 + tx_bare / 10.0, 4250000 - tz_bare / 10.0)
        tree_features = [
            {"type": "Feature", "properties": {"planttype": "Tree", "species": "Platanus x hispanica :: London Plane", "longitude": str(lon_m), "latitude": str(lat_m)}},
            {"type": "Feature", "properties": {"planttype": "Tree", "species": "Washingtonia robusta :: Mexican Fan Palm", "longitude": str(lon_p), "latitude": str(lat_p)}},
            {"type": "Feature", "properties": {"planttype": "Tree", "species": "Platanus x hispanica :: London Plane", "longitude": str(lon_e), "latitude": str(lat_e)}},
            {"type": "Feature", "properties": {"planttype": "Tree", "species": "Platanus x hispanica :: London Plane", "longitude": str(lon_b), "latitude": str(lat_b)}},
        ]

        network = {
            "roads": [{"id": "40/1/2", "nodes": [1, 2], "line": [[x0, z0 + 450], [x0 + 1000, z0 + 450]], "lanes": 2, "bridge": "no", "tunnel": "no"}],
            "closed": [],
            "kerbs": [{"id": "ks", "line": [[x0, z0 + 500], [x0 + 1000, z0 + 500]]}],
            "pavements": [],
        }
        stats = Counter()
        with make_archive(trees=tree_features) as src:
            street_detail.street_mounds(sq, src, network, stats)
            street_detail.trees(sq, src, {}, stats, replace_missing=True)

        self.assertGreater(stats["sidewalkMoundSamplesFlattened"], 3)
        self.assertLessEqual(int(sq.ground[51, 50]), 202)
        # Leafy sidewalk pixels restored to PAVEMENT (1), with CANOPY bit stamped by the replacement broadleaf tree!
        self.assertEqual(int(sq.cls[102, 100] & 7), 1)
        self.assertNotEqual(int(sq.cls[102, 100] & 8), 0)
        self.assertGreater(int(sq.top[102, 100]), 230)
        # Surveyed STEPS were untouched.
        self.assertEqual(int(sq.ground[52, 78]), 212)
        # All three DataSF trees were emitted into sq.trunks with proper species flags, and none sit on ROAD pixels.
        self.assertEqual(stats["replacedMoundTrees"], 3)
        self.assertEqual(len(sq.trunks), 3)
        self.assertEqual(stats["broadleafTrunks"], 2)
        self.assertEqual(stats["palmTrunks"], 1)
        for tr in sq.trunks:
            tpi, tpj = (tr[0] - x0) // 5, (tr[1] - z0) // 5
            self.assertNotEqual(int(sq.cls[tpj, tpi] & 7), 0, f"replacement trunk landed on ROAD pixel ({tpi},{tpj})")
        palm_tr = next(t for t in sq.trunks if t[3] & street_detail.TRUNK_PALM)
        self.assertNotEqual(palm_tr[3] & street_detail.TRUNK_PALM_FAN, 0)
        self.assertNotEqual(palm_tr[3] & street_detail.TRUNK_SPECIES_KNOWN, 0)
        # Replacement palm stamps CANOPY + top so core bay.rs `clean_canopy` retains it on load.
        palm_pi, palm_pj = (palm_tr[0] - x0) // 5, (palm_tr[1] - z0) // 5
        self.assertNotEqual(int(sq.cls[palm_pj, palm_pi] & 8), 0)
        self.assertGreater(int(sq.top[palm_pj, palm_pi]), 240)

    def test_off_corridor_steep_bank_paving_reclassified_without_cutting_cliff(self):
        # Road at z = z0 + 300; far off-corridor hillside at z0 + 600..900 climbs at 60% with un-walked PAVEMENT overlap.
        x0, z0 = 520000, 670000
        sq = SyntheticSquare(x0, z0, base_g=200)
        sq.cls[50:70, :] = 0  # ROAD
        sq.cls[120:180, 40:160] = 1  # off-corridor PAVEMENT climbing a 60% hillside
        for gj in range(60, 101):
            sq.ground[gj, :] = 200 + (gj - 60) * 6  # 60% continuous hillside slope
        sq.sync_g2()
        before_ground = sq.ground.copy()

        network = {
            "roads": [{"id": "50/1/2", "nodes": [1, 2], "line": [[x0, z0 + 300], [x0 + 1000, z0 + 300]], "lanes": 2, "bridge": "no", "tunnel": "no"}],
            "closed": [],
            "kerbs": [{"id": "kb", "line": [[x0, z0 + 350], [x0 + 1000, z0 + 350]]}],
            "pavements": [],
        }
        stats = Counter()
        with make_archive(leafy=True) as src:
            street_detail.street_mounds(sq, src, network, stats)

        self.assertGreater(stats["bankPavingReclassified"], 500)
        # Reclassified to GRASS (2) on the leafy hillside, and hillside ground was NEVER cut into a cliff.
        self.assertTrue(((sq.cls[130:170, 50:150] & 7) == 2).all())
        np.testing.assert_array_equal(sq.ground[60:, :], before_ground[60:, :])

    def test_steep_footway_preserved_and_square_seams_untouched(self):
        # A surveyed hillside `footway` must remain PAVEMENT, and a lump touching row 0 must leave seam row 0 unchanged.
        x0, z0 = 520000, 670000
        sq = SyntheticSquare(x0, z0, base_g=200)
        sq.cls[0:24, :] = 0  # ROAD running along north edge
        sq.cls[120:180, 40:160] = 1  # steep hillside with a surveyed footway down the middle (x = x0 + 500)
        for gj in range(60, 101):
            sq.ground[gj, :] = 200 + (gj - 60) * 6  # 60% slope
        # Lump touching seam row 0 at gi=50
        for gj in range(0, 4):
            for gi in range(48, 53):
                r2 = ((gi - 50) / 1.8) ** 2 + (gj / 1.8) ** 2
                sq.ground[gj, gi] += int(round(12.0 * np.exp(-r2)))
        sq.sync_g2()
        seam_row0 = sq.ground[0, :].copy()
        seam_row_end = sq.ground[-1, :].copy()
        seam_col0 = sq.ground[:, 0].copy()
        seam_col_end = sq.ground[:, -1].copy()

        network = {
            "roads": [{"id": "60/1/2", "nodes": [1, 2], "line": [[x0, z0 + 60], [x0 + 1000, z0 + 60]], "lanes": 2, "bridge": "no", "tunnel": "no"}],
            "closed": [],
            "kerbs": [],
            "pavements": [{"id": "fw1", "kind": "footway", "bridge": "no", "tunnel": "no", "line": [[x0 + 500, z0 + 600], [x0 + 500, z0 + 900]]}],
        }
        stats = Counter()
        with make_archive(leafy=True) as src:
            street_detail.street_mounds(sq, src, network, stats)

        # Surveyed footway centreline (col 100) stays PAVEMENT (1) while surrounding un-walked bank (col 60) turns GRASS (2).
        self.assertTrue(((sq.cls[130:170, 100] & 7) == 1).all())
        self.assertTrue(((sq.cls[130:170, 60] & 7) == 2).all())
        # Shared square-seam edges must never be mutated.
        np.testing.assert_array_equal(sq.ground[0, :], seam_row0)
        np.testing.assert_array_equal(sq.ground[-1, :], seam_row_end)
        np.testing.assert_array_equal(sq.ground[:, 0], seam_col0)
        np.testing.assert_array_equal(sq.ground[:, -1], seam_col_end)

    def test_smooth_lower_mounds_never_raises_ground_above_original(self):
        # Two-cell component [201, 205] above reference [198, 200] with all exterior neighbours at 203:
        # boundary floor min_bound=203 must lower 205 -> 203 without ever raising 201 -> 203.
        g = np.full((7, 7), 203.0, dtype=np.float32)
        surf = np.full((7, 7), 203.0, dtype=np.float32)
        g[3, 3], g[3, 4] = 201.0, 205.0
        surf[3, 3], surf[3, 4] = 198.0, 200.0
        elig = np.ones((7, 7), dtype=bool)
        open_hi = np.zeros((7, 7), dtype=bool)
        out, flat = street_detail._smooth_lower_mounds(g, surf, elig, open_hi, trigger=2.5, skirt=0.5, min_steep=2.0)
        self.assertTrue((out <= g).all(), "ground must never be raised above its original height")
        self.assertEqual(float(out[3, 3]), 201.0)
        self.assertAlmostEqual(float(out[3, 4]), 203.0, places=3)
        self.assertTrue(bool(flat[3, 4]))
        self.assertFalse(bool(flat[3, 3]))

    def test_bridge_endpoint_caps_unkerbed_osm_sidewalk_and_paper_street(self):
        # 1. Bridge ends at x = x0 + 300; approach lump 6 m past end (gi=36) stays untouched, lump 30 m past end (gi=60) flattens.
        # 2. Unkerbed mapped OSM sidewalk along z = z0 + 700 (no kerbs) flattens a sidewalk lump at gi=50, gj=70.
        # 3. Steep bare paper street marked in `sq.alongside` keeps PAVEMENT (not reclassified to ROCK).
        x0, z0 = 520000, 670000
        sq = SyntheticSquare(x0, z0, base_g=200)
        sq.cls[40:60, :] = 0  # ROAD at z = z0 + 250 (gj=25)
        sq.cls[132:148, :] = 1  # unkerbed OSM sidewalk at z = z0 + 700 (gj=70)
        sq.cls[160:196, 20:60] = 1  # steep hillside with paper street in col 30..40
        for gj in range(80, 101):
            sq.ground[gj, :] = 200 + (gj - 80) * 6  # 60% slope
        sq.alongside = np.zeros((200, 200), dtype=bool)
        sq.alongside[160:196, 30:40] = True
        for cx, cz in ((36, 25), (60, 25), (50, 70)):
            for gj in range(cz - 2, cz + 3):
                for gi in range(cx - 2, cx + 3):
                    r2 = ((gi - cx) / 1.7) ** 2 + ((gj - cz) / 1.7) ** 2
                    sq.ground[gj, gi] += int(round(12.0 * np.exp(-r2)))
        sq.sync_g2()
        before_abutment = int(sq.ground[25, 36])

        network = {
            "roads": [
                {"id": "70/1/2", "nodes": [1, 2], "line": [[x0, z0 + 250], [x0 + 300, z0 + 250]], "lanes": 2, "bridge": "yes", "tunnel": "no"},
                {"id": "71/2/3", "nodes": [2, 3], "line": [[x0 + 300, z0 + 250], [x0 + 1000, z0 + 250]], "lanes": 2, "bridge": "no", "tunnel": "no"},
            ],
            "closed": [],
            "kerbs": [],
            "pavements": [
                {"id": "sw_osm", "kind": "sidewalk", "bridge": "no", "tunnel": "no", "line": [[x0, z0 + 700], [x0 + 1000, z0 + 700]]},
                {"id": "ped_br", "kind": "pedestrian", "bridge": "yes", "tunnel": "no", "line": [[x0 + 750, z0 + 680], [x0 + 850, z0 + 680]]},
            ],
        }
        stats = Counter()
        with make_archive() as src:
            street_detail.street_mounds(sq, src, network, stats)

        self.assertEqual(int(sq.ground[25, 36]), before_abutment, "lump 6 m past bridge endpoint must stay untouched")
        self.assertLessEqual(int(sq.ground[25, 60]), 202, "lump 30 m past bridge endpoint must flatten")
        self.assertLessEqual(int(sq.ground[70, 50]), 202, "unkerbed mapped OSM sidewalk lump must flatten")
        self.assertTrue(((sq.cls[165:190, 32:38] & 7) == 1).all(), "paper street paving owned by paths() must stay PAVEMENT")
        self.assertTrue(((sq.cls[165:190, 46:54] & 7) == 7).all(), "unrelated steep bare hillside bank turns ROCK")

    def test_harmonic_bounding_prevents_rim_cliffs_on_one_sided_shoulder(self):
        # One-sided hillside shoulder beside an ineligible high retaining wall (306) and lower street (290):
        # bounded harmonic lowering must never carve a vertical cliff (> 35%) against the 306 wall.
        g = np.full((9, 9), 290.0, dtype=np.float64)
        surf = np.full((9, 9), 290.0, dtype=np.float64)
        g[:, 5:] = 306.0
        g[3:6, 3:5] = 306.0
        elig = np.ones((9, 9), dtype=bool)
        elig[:, 5:] = False  # retaining wall side is outside the eligible road/sidewalk mask
        open_hi = ~elig
        out, _ = street_detail._smooth_lower_mounds(g, surf, elig, open_hi, trigger=2.5, skirt=0.5, min_steep=2.5)
        self.assertTrue((out <= g).all())
        # Adjacent step between eligible col 4 and wall col 5 must stay smooth (no carved cliff).
        max_wall_step = float(np.abs(out[3:6, 4] - out[3:6, 5]).max())
        self.assertLessEqual(max_wall_step, 3.5)

    def test_harmonic_building_neumann_surf_floor_and_gentle_shoulder(self):
        # 1. Building-flanked mound: building wall (col 5, height 220) uses a zero-flux Neumann boundary so the mound
        #    on col 4 lowers cleanly to the open road (200) instead of hanging up on the wall height.
        g = np.full((9, 9), 200.0, dtype=np.float64)
        surf = np.full((9, 9), 200.0, dtype=np.float64)
        g[:, 5:] = 220.0
        g[3:6, 4] = 210.0
        elig = np.ones((9, 9), dtype=bool)
        elig[:, 5:] = False
        bldg = np.zeros((9, 9), dtype=bool)
        bldg[:, 5:] = True
        out, flat = street_detail._smooth_lower_mounds(
            g, surf, elig, np.zeros((9, 9), dtype=bool), trigger=2.5, skirt=0.5, min_steep=2.5, bldg_mask=bldg
        )
        self.assertTrue(bool(flat[4, 4]), "building-flanked mound must be lowered")
        self.assertLessEqual(float(out[4, 4]), 201.0, "Neumann building boundary must not hold up the mound")

        # 2. Pothole floor (`max(u, surf)`): when `surf` sits above the surrounding harmonic boundary (e.g. a convex
        #    crest at 204 over a 200 boundary), lowering must stop at `surf` instead of dipping to 200.
        g2 = np.full((9, 9), 200.0, dtype=np.float64)
        surf2 = np.full((9, 9), 200.0, dtype=np.float64)
        g2[3:6, 3:6] = 210.0
        surf2[3:6, 3:6] = 204.0
        out2, flat2 = street_detail._smooth_lower_mounds(
            g2, surf2, np.ones((9, 9), dtype=bool), np.zeros((9, 9), dtype=bool), trigger=2.5, skirt=0.5, min_steep=2.5
        )
        self.assertTrue(bool(flat2[4, 4]))
        self.assertAlmostEqual(float(out2[4, 4]), 204.0, places=3, msg="lowering must clamp at `surf`, never dig below it")

        # 3. Mild one-sided shoulder (294 vs 290 street): mound on col 3..4 must actually lower AND grade smoothly
        #    into the 294 shoulder without dropping to 290 and leaving a 4.0-cell cliff at col 4/5.
        g3 = np.full((9, 9), 290.0, dtype=np.float64)
        surf3 = np.full((9, 9), 290.0, dtype=np.float64)
        g3[:, 5:] = 294.0
        g3[3:6, 3:5] = 300.0
        elig3 = np.ones((9, 9), dtype=bool)
        elig3[:, 5:] = False
        out3, flat3 = street_detail._smooth_lower_mounds(
            g3, surf3, elig3, ~elig3, trigger=2.5, skirt=0.5, min_steep=2.5
        )
        self.assertTrue(bool(flat3[4, 4]), "gentle-shoulder mound must actually lower")
        self.assertLess(float(out3[4, 4]), 296.0)
        self.assertLessEqual(float(np.abs(out3[3:6, 4] - out3[3:6, 5]).max()), 3.5)

    def test_bank_reclassification_4m_margin_and_slope_threshold(self):
        # 1. Corridor margin: paving 3.5 m from road/sidewalk stays PAVEMENT; paving 4.5 m away on a > 40% slope turns ROCK.
        # 2. Slope threshold: un-walked bank on a 37% slope stays PAVEMENT; bank on a 45% slope turns ROCK.
        x0, z0 = 520000, 670000
        sq = SyntheticSquare(x0, z0, base_g=200)
        # Road along z = z0 + 250 (px rows 46..54; south edge at row 54, i.e. z0 + 270).
        sq.cls[46:55, :] = 0
        # 45% steep bank south of the road on the west half (px cols 20..80, rows 55..110).
        sq.cls[55:110, 20:80] = 1
        for gj in range(27, 60):
            sq.ground[gj, 10:41] = int(round(200 + (gj - 27) * 4.5))  # 45% slope
        # 37% moderate bank south of the road on the east half (px cols 120..180, rows 55..110).
        sq.cls[55:110, 120:180] = 1
        for gj in range(27, 60):
            sq.ground[gj, 60:91] = int(round(200 + (gj - 27) * 3.7))  # 37% slope
        sq.sync_g2()

        network = {
            "roads": [{"id": "80/1/2", "nodes": [1, 2], "line": [[x0, z0 + 250], [x0 + 1000, z0 + 250]], "lanes": 2, "bridge": "no", "tunnel": "no"}],
            "closed": [],
            "kerbs": [],
            "pavements": [],
        }
        stats = Counter()
        with make_archive(leafy=False) as src:
            street_detail.street_mounds(sq, src, network, stats)

        # West half (45% slope): `road_corridor_px` for a 2-lane road at row 50 extends to ~row 74 (12 m).
        # Row 78 is 2.0 m past `road_corridor_px` (inside the 4 m `grow(..., 8)` margin -> must stay PAVEMENT);
        # Row 86 is 6.0 m past `road_corridor_px` (outside the 4 m margin -> must turn ROCK on 45% slope).
        self.assertEqual(int(sq.cls[78, 50] & 7), 1, "paving inside 4 m corridor margin must stay PAVEMENT")
        self.assertEqual(int(sq.cls[86, 50] & 7), 7, "steep (>40%) paving outside 4 m margin must turn ROCK")
        # East half (37% slope): even well outside the 4 m margin (row 86), slope <= 40% stays PAVEMENT (1).
        self.assertEqual(int(sq.cls[86, 150] & 7), 1, "moderate (<=40%) bank paving must stay PAVEMENT")

    def test_apply_runs_paths_before_street_mounds_and_trees(self):
        # Stage 4 in street_detail.apply() must run paths() before street_mounds() and replace_missing trees()
        # so both passes see STEPS bits and laid paper-street ground.
        import gzip
        import tempfile
        from pathlib import Path
        from unittest import mock

        order = []
        with tempfile.TemporaryDirectory() as d:
            root = Path(d)
            sq_path = root / "test_sq.bin"
            sq_path.write_bytes(b"")
            sidecar = root / "test_sq.detail.json.gz"
            with gzip.open(sidecar, "wt") as f:
                json.dump({"version": 1, "square": "test_sq"}, f)
            graph = root / "test_sq.graph.json"
            graph.write_text(json.dumps({"transportVersion": 1, "roads": [], "closed": [], "crossings": [], "kerbs": [], "pavements": []}))
            archive = root / "test_sq.zip"
            with zipfile.ZipFile(archive, "w"):
                pass

            class DummySq:
                def __init__(self, _path):
                    pass

                def write(self, _path):
                    pass

            with mock.patch.object(street_detail, "Square", DummySq), \
                 mock.patch.object(street_detail, "trees", side_effect=lambda *a, **kw: order.append(("trees", bool(kw.get("replace_missing"))))), \
                 mock.patch.object(street_detail, "buildings", return_value={}), \
                 mock.patch.object(street_detail, "inland_water"), \
                 mock.patch.object(street_detail, "walls"), \
                 mock.patch.object(street_detail, "facades"), \
                 mock.patch.object(street_detail, "carriageway", side_effect=lambda *a, **kw: order.append(("carriageway", False))), \
                 mock.patch.object(street_detail, "streets", side_effect=lambda *a, **kw: order.append(("streets", False))), \
                 mock.patch.object(street_detail, "paths", side_effect=lambda *a, **kw: order.append(("paths", False))), \
                 mock.patch.object(street_detail, "street_mounds", side_effect=lambda *a, **kw: order.append(("street_mounds", False))):
                street_detail.apply(sq_path, archive, sidecar, graph, stage=4, public_works_fixtures=False)

        self.assertLess(order.index(("paths", False)), order.index(("street_mounds", False)))
        self.assertLess(order.index(("street_mounds", False)), order.index(("trees", True)))

    def test_motorway_embankment_paving_reclassified_while_local_sidewalk_kept(self):
        # Upper local street at z = z0 + 200 (33.0 m), motorway at z = z0 + 400 (30.0 m),
        # 3 m steep embankment at z = z0 + 260..320 (rows 52..64).
        # A surveyed elevated footway crossing the motorway must not protect embankment concrete below.
        x0, z0 = 520000, 670000
        sq = SyntheticSquare(x0, z0, base_g=300)
        sq.cls[:, :] = 1  # PAVEMENT everywhere initially
        sq.cls[32:48, :] = 0  # upper residential road (z0+160..240)
        sq.cls[68:96, :] = 0  # lower motorway (z0+340..480)
        sq.ground[:26, :] = 330
        for gj in range(26, 33):
            sq.ground[gj, :] = 330 - (gj - 25) * 4  # 40% embankment
        sq.ground[33:, :] = 300
        sq.sync_g2()

        network = {
            "roads": [
                {"id": "1/1/2", "nodes": [1, 2], "line": [[x0, z0 + 200], [x0 + 1000, z0 + 200]], "highway": "residential", "lanes": 1, "bridge": "no", "tunnel": "no"},
                {"id": "2/3/4", "nodes": [3, 4], "line": [[x0, z0 + 400], [x0 + 1000, z0 + 400]], "highway": "motorway", "lanes": 4, "layer": "0", "bridge": "no", "tunnel": "no"},
            ],
            "closed": [],
            "kerbs": [],
            "pavements": [
                {"id": "fw/5/6", "nodes": [5, 6], "line": [[x0 + 500, z0 + 220], [x0 + 500, z0 + 500]], "kind": "footway", "bridge": "yes", "tunnel": "no"},
            ],
        }
        stats = Counter()
        with make_archive(leafy=True) as src:
            street_detail.street_mounds(sq, src, network, stats)
        # Upper at-grade sidewalk beside residential street (row 50, z0+250, 33.0 m) stays PAVEMENT (1).
        self.assertEqual(int(sq.cls[50, 100] & 7), 1, "at-grade local sidewalk must stay PAVEMENT")
        # Mid-embankment (row 58, z0+290, 31.4 m) must be reclassified off PAVEMENT even under the footbridge.
        self.assertEqual(int(sq.cls[58, 100] & 7), 2, "steep off-grade motorway embankment paving must turn GRASS")


if __name__ == "__main__":
    unittest.main()
