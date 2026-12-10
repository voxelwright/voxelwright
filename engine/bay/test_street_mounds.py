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
            "pavements": [{"id": "fw1", "kind": "footway", "line": [[x0 + 500, z0 + 600], [x0 + 500, z0 + 900]]}],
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
                {"id": "sw_osm", "kind": "sidewalk", "line": [[x0, z0 + 700], [x0 + 1000, z0 + 700]]},
                {"id": "ped_br", "kind": "pedestrian", "bridge": "yes", "line": [[x0 + 750, z0 + 680], [x0 + 850, z0 + 680]]},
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






if __name__ == "__main__":
    unittest.main()
