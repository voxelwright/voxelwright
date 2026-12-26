"""Unit and Python-vs-Node wire-parity tests for the general SF Data -> HSE1 baker (`engine/bay/bake_houses.py`, #2580).

CPU-only: reads nothing outside the repository and launches no browser or vision model.
"""

import contextlib
import io
import json
import math
import struct
import subprocess
import tempfile
import unittest
from pathlib import Path

import numpy as np

import bake_houses as bh
import bake_traits as bt
import house_census as hc
import house_priors as hp
from test_bake_traits import make_crop_files, sited_building
from test_house_observe import view

REPO = Path(__file__).resolve().parents[2]


def make_rect_verts(cx, cz, width, depth, angle_deg=0.0, street_sides=("front",), clockwise=False, eave_abs=None):
    """Build synthetic BAY1 outer-ring vertices `[x, z, flags]` for an oriented rectangle.

    `angle_deg` rotates `along = (cos, sin)`, with building interior on right-hand side `back = (-sin, cos)`.
    Sides in `street_sides` receive `OPEN|STREET` (3) flags (and optional `EAVE` encoded in bits 8..23).
    """
    rad = math.radians(angle_deg)
    c, s = math.cos(rad), math.sin(rad)
    bx, bz = -s, c
    corners_local = [(0.0, 0.0), (width, 0.0), (width, depth), (0.0, depth)]
    # Edge order in CCW math plane (area > 0): 0:front (0->1), 1:right (1->2), 2:back (2->3), 3:left (3->0)
    edge_sides = ["front", "right", "back", "left"]
    pts = [(round(cx + a * c + o * bx), round(cz + a * s + o * bz)) for a, o in corners_local]
    if clockwise:
        # Reverse winding: p0 -> p3 (left), p3 -> p2 (back), p2 -> p1 (right), p1 -> p0 (front)
        pts = [pts[0], pts[3], pts[2], pts[1]]
        edge_sides = ["left", "back", "right", "front"]
    eave_bits = ((int(eave_abs) & 0xFFFF) << 8) | hc.EAVE if eave_abs is not None else 0
    verts = []
    for i, (px, pz) in enumerate(pts):
        flags = 3 if edge_sides[i] in street_sides else 0
        if i == len(pts) - 1:
            flags |= hc.RING_END
        flags |= eave_bits
        verts.append([px, pz, flags])
    return verts


def make_outline_row(verts, *, base=500, wall=bt.PLASTER | (42 << 8), trim=bt.PLASTER | (1 << 8), style=32):
    bounds = hc.bounds_of(verts)
    return {
        "id": f"{hc.pack_key(bounds):016x}",
        "bounds": bounds,
        "saturated": hc.saturated(bounds),
        "verts": verts,
        "wall": wall,
        "trim": trim,
        "style": style,
        "base": base,
    }


def make_building_from_outline(idx, outline, hood="Chinatown", **facts):
    x0, z0, x1, z1 = outline["bounds"]
    row = sited_building(idx, x0, z0, w=x1 - x0, d=z1 - z0, hood=hood, **facts)
    row["id"] = outline["id"]
    row["bounds"] = list(outline["bounds"])
    row["extent"] = list(hc.extent_of(outline["bounds"]))
    return row


def write_bay1_tile_with_wall(path, gx0, gz0, buildings, ground_fn=None):
    """Write a minimal valid raw BAY1 tile binary readable by `bake_houses.read_tile_outlines`."""
    gside = 32
    tside = 64
    gstep = 10
    tstep = 10
    rows = []
    verts = []
    for b in buildings:
        start = len(verts)
        for v in b["verts"]:
            verts.append((int(v[0]), int(v[1]), int(v[2])))
        rows.append((start, len(b["verts"]), int(b.get("wall", 0)), int(b.get("trim", 0)), int(b["style"]), int(b["base"])))
    header = struct.pack(
        "<16i",
        0x31594142,
        1,
        0,
        0,
        gstep,
        gside,
        gx0,
        gz0,
        tstep,
        tside,
        gx0,
        gz0,
        len(rows),
        len(verts),
        0,
        0,
    )
    g = np.zeros((gside, gside), dtype="<i2")
    for j in range(gside):
        for i in range(gside):
            x, z = gx0 + i * gstep, gz0 + j * gstep
            g[j, i] = int(round(ground_fn(x, z))) if ground_fn else 500
    top = np.full((tside, tside), 620, dtype="<i2")
    cls_tint = np.zeros(2 * tside * tside, dtype="u1")
    row_bytes = b"".join(struct.pack("<2i3Ii", *r) for r in rows)
    vert_bytes = b"".join(struct.pack("<3i", *v) for v in verts)
    Path(path).write_bytes(header + g.tobytes() + top.tobytes() + cls_tint.tobytes() + row_bytes + vert_bytes)


class LotFitterTests(unittest.TestCase):
    def test_oriented_frame_maps_all_vertices_inside_and_inward_points_into_building(self):
        for angle in (0, 23, 90, 137, 180, 247, 270, 331):
            for cw in (False, True):
                verts = make_rect_verts(518500, 668900, 140, 200, angle_deg=angle, street_sides=("front",), clockwise=cw)
                outline = make_outline_row(verts)
                bld = make_building_from_outline(1, outline)
                lot, reason = bh.fit_lot_rect(bld, outline)
                self.assertIsNone(reason, (angle, cw, reason))
                c, s = lot["along"]
                bx, bz = lot["back"]
                # Verify record.rs exact orthogonal right-hand frame: back = (-s, c).
                self.assertAlmostEqual(bx, -s, places=6)
                self.assertAlmostEqual(bz, c, places=6)
                self.assertAlmostEqual(c * c + s * s, 1.0, places=6)
                cx, cz = lot["corner"]
                w, d = lot["width_cells"], lot["depth_cells"]
                # Every outer polygon vertex must project within [0, width] x [0, depth] (within 0.1 cell cm rounding).
                ring = hc.rings_of(verts)[0]
                for px, pz in ring:
                    a = (px - cx) * c + (pz - cz) * s
                    o = (px - cx) * bx + (pz - cz) * bz
                    self.assertGreaterEqual(a, -0.2, (angle, cw, a))
                    self.assertLessEqual(a, w + 0.2, (angle, cw, a, w))
                    self.assertGreaterEqual(o, -0.2, (angle, cw, o))
                    self.assertLessEqual(o, d + 0.2, (angle, cw, o, d))
                # Polygon centroid must lie strictly inside along `inward = back`.
                cent = hc.polygon(verts).centroid
                cent_o = (cent.x - cx) * bx + (cent.y - cz) * bz
                self.assertGreater(cent_o, 0.4 * d, (angle, cw, cent_o, d))
                self.assertLess(cent_o, 0.6 * d, (angle, cw, cent_o, d))
                self.assertEqual(lot["streets"], ["front"])
                self.assertEqual(lot["streets_mask"], 1)
                self.assertGreater(lot["rectangularity"], 0.98)

    def test_street_side_detection_for_corner_through_and_bay_returns(self):
        # Corner building with front + left streets.
        verts_cl = make_rect_verts(518000, 668000, 180, 160, angle_deg=15, street_sides=("front", "left"))
        lot, reason = bh.fit_lot_rect(make_building_from_outline(1, make_outline_row(verts_cl)), make_outline_row(verts_cl))
        self.assertIsNone(reason)
        self.assertEqual(lot["streets"], ["front", "left"])
        self.assertEqual(lot["streets_mask"], 0b0011)

        # Through-lot with front + back streets.
        verts_fb = make_rect_verts(518000, 668000, 100, 220, angle_deg=0, street_sides=("front", "back"))
        lot_fb, reason_fb = bh.fit_lot_rect(
            make_building_from_outline(2, make_outline_row(verts_fb)), make_outline_row(verts_fb)
        )
        self.assertIsNone(reason_fb)
        self.assertEqual(lot_fb["streets"], ["front", "back"])
        self.assertEqual(lot_fb["streets_mask"], 0b1001)

        # Mid-block building with projecting front canted bay whose angled facets carry STREET flags
        # must align square to the street AND stay `streets == ['front']` (never falsely marking left/right!).
        bay_verts = [
            [0, 10, 3],
            [20, 10, 3],
            [26, 0, 3],
            [54, 0, 3],
            [60, 10, 3],
            [80, 10, 0],
            [80, 200, 0],
            [0, 200, hc.RING_END],
        ]
        outline_bay = make_outline_row(bay_verts)
        lot_bay, reason_bay = bh.fit_lot_rect(make_building_from_outline(3, outline_bay), outline_bay)
        self.assertIsNone(reason_bay)
        self.assertEqual(lot_bay["streets"], ["front"])
        self.assertEqual(lot_bay["streets_mask"], 1)
        # Straight street alignment along +x (turn ~ 0, not tilted by bay facets).
        self.assertLess(abs(lot_bay["turn"]), 1000)

    def test_rectangularity_bounds_special_and_saturated_filters(self):
        # L-shaped courtyard (area = 200*80 + 80*120 = 25600 vs rect 200*200 = 40000 => rect = 0.64 < 0.78).
        l_verts = [
            [0, 0, 3],
            [200, 0, 3],
            [200, 80, 0],
            [80, 80, 0],
            [80, 200, 0],
            [0, 200, hc.RING_END],
        ]
        o_l = make_outline_row(l_verts)
        lot_l, reason_l = bh.fit_lot_rect(make_building_from_outline(1, o_l), o_l)
        self.assertIsNone(lot_l)
        self.assertEqual(reason_l, "low_rectangularity")

        # Triangle (rect = 0.50 < 0.78).
        tri_verts = [[0, 0, 3], [160, 0, 0], [80, 160, hc.RING_END]]
        o_t = make_outline_row(tri_verts)
        lot_t, reason_t = bh.fit_lot_rect(make_building_from_outline(2, o_t), o_t)
        self.assertIsNone(lot_t)
        self.assertEqual(reason_t, "low_rectangularity")

        # Too narrow (< 4.0 m = 40 cells).
        narrow = make_rect_verts(0, 0, 30, 150, street_sides=("front",))
        o_n = make_outline_row(narrow)
        self.assertEqual(bh.fit_lot_rect(make_building_from_outline(3, o_n), o_n)[1], "out_of_bounds")

        # Too wide (> 60.0 m = 600 cells).
        wide = make_rect_verts(0, 0, 650, 150, street_sides=("front",))
        o_w = make_outline_row(wide)
        self.assertEqual(bh.fit_lot_rect(make_building_from_outline(4, o_w), o_w)[1], "out_of_bounds")

        # Special landmark skipped.
        rect_v = make_rect_verts(0, 0, 120, 160, street_sides=("front",))
        o_sp = make_outline_row(rect_v, style=32 | (1 << 17))
        self.assertEqual(bh.fit_lot_rect(make_building_from_outline(5, o_sp), o_sp)[1], "special")

        # Saturated bounds skipped (width >= 2047 cells).
        o_sat = make_outline_row(rect_v)
        b_sat = make_building_from_outline(6, o_sat)
        b_sat["saturated"] = True
        self.assertEqual(bh.fit_lot_rect(b_sat, o_sat)[1], "saturated")

        # No street front skipped.
        no_st = make_rect_verts(0, 0, 120, 160, street_sides=())
        o_ns = make_outline_row(no_st)
        self.assertEqual(bh.fit_lot_rect(make_building_from_outline(7, o_ns), o_ns)[1], "no_street_front")


class GroundSamplingTests(unittest.TestCase):
    def test_nine_knot_bilinear_slope_sampling_and_clamping(self):
        # Planar tilted terrain: g(x, z) = 500 + 0.1 * x + 0.2 * z (cells).
        ground = hc.Ground()
        gside, step = 40, 10
        levels = np.zeros((gside, gside), dtype="<i2")
        for j in range(gside):
            for i in range(gside):
                levels[j, i] = int(round(500 + 0.1 * (i * step) + 0.2 * (j * step)))
        ground.tiles[(0, 0)] = (0, 0, step, levels)

        foot, prof = bh.sample_lot_ground(
            corner=(100.0, 100.0),
            along=(1.0, 0.0),
            back=(0.0, 1.0),
            width_cells=80.0,
            depth_cells=120.0,
            ground_grids=ground,
            streets=("front",),
            out_cells=5.0,
        )
        # Lowest corner is front[0] at (100, 95) => 500 + 10 + 19 = 529.0 cells => foot = 529.
        self.assertEqual(foot, 529)
        self.assertEqual(len(prof["front"]), 9)
        self.assertEqual(prof["front"][0], 0)
        # front[8] at (180, 95) => 537.0 cells => +80 cm over foot.
        self.assertEqual(prof["front"][8], 80)
        # back[8] at (180, 220) => 500 + 18 + 44 = 562.0 cells => +330 cm over foot.
        self.assertEqual(prof["back"][8], 330)
        # Monotonic climb along both front (+x) and left (+z).
        self.assertEqual(prof["front"], sorted(prof["front"]))
        self.assertEqual(prof["left"], sorted(prof["left"]))

        # Extreme cliff clamps cleanly to [-1000..=3000].
        foot_cliff, prof_cliff = bh.sample_lot_ground(
            corner=(0.0, 0.0),
            along=(1.0, 0.0),
            back=(0.0, 1.0),
            width_cells=100.0,
            depth_cells=100.0,
            ground_grids=lambda x, z: 100.0 + 5.0 * z,
            streets=("front",),
        )
        self.assertEqual(foot_cliff, 75)
        self.assertEqual(max(prof_cliff["back"]), 3000)
        self.assertTrue(all(-1000 <= v <= 3000 for vals in prof_cliff.values() for v in vals))


class ArchitecturalMappingTests(unittest.TestCase):
    def _fit_and_map(self, idx, *, verts=None, wall=bt.PLASTER | (55 << 8), base=500, hood="Chinatown", obs_row=None, view_files=None, mode="priors-only", **facts):
        if verts is None:
            verts = make_rect_verts(518000 + idx * 300, 668000, 120, 180, street_sides=("front",), eave_abs=base + int(round((facts.get("eave_m") or 10.0) * 10)))
        outline = make_outline_row(verts, base=base, wall=wall)
        bld = make_building_from_outline(idx, outline, hood=hood, **facts)
        lot, reason = bh.fit_lot_rect(bld, outline)
        self.assertIsNone(reason)
        foot, ground = bh.sample_lot_ground(lot["corner"], lot["along"], lot["back"], lot["width_cells"], lot["depth_cells"], lambda x, z: float(base), streets=lot["streets"])
        return bh.map_house_record(bld, outline, lot, foot, ground, obs_row=obs_row, view_files=view_files, mode=mode, min_views=1)

    def test_all_five_styles_and_all_five_trades_from_general_rules(self):
        # 1. BrickCommercial + cafe (via place_categories)
        rec_brick, _ = self._fit_and_map(
            1, year_built=1915, era="1907-1929", use="mixed", units=12, storeys_assessor=3, storeys_measured=3,
            eave_m=11.0, width_m=18.0, place_categories=["coffee"], registered_naics=["722515"],
        )
        self.assertEqual(rec_brick["style"], "BrickCommercial")
        self.assertEqual(rec_brick["trade"], "cafe")
        self.assertEqual(rec_brick["floors"], 2)  # 3-storey => 2 upper floors

        # 2. ModernFlat + garages
        rec_mod, _ = self._fit_and_map(
            2, year_built=1962, era="1946-1979", use="industry", units=0, storeys_assessor=2, storeys_measured=2,
            eave_m=8.0, width_m=14.0, place_categories=[], registered_naics=[],
        )
        self.assertEqual(rec_mod["style"], "ModernFlat")
        self.assertEqual(rec_mod["trade"], "garages")
        self.assertEqual(rec_mod["floors"], 1)

        # 3. VictorianFlat + stoop (pre-1906 wood-frame home)
        rec_vic, _ = self._fit_and_map(
            3, hood="Noe Valley", year_built=1898, era="to-1906", use="house", units=1, storeys_assessor=2,
            storeys_measured=2, eave_m=7.6, width_m=7.6, place_categories=[], registered_naics=[],
        )
        self.assertEqual(rec_vic["style"], "VictorianFlat")
        self.assertEqual(rec_vic["trade"], "stoop")

        # 4. StuccoApartment + lobby (tall stucco apartment block)
        rec_stucco, _ = self._fit_and_map(
            4, year_built=1924, era="1907-1929", use="apartments", units=20, storeys_assessor=6, storeys_measured=6,
            eave_m=20.4, width_m=20.0, place_categories=[], registered_naics=[],
        )
        self.assertEqual(rec_stucco["style"], "StuccoApartment")
        self.assertEqual(rec_stucco["trade"], "lobby")
        self.assertEqual(rec_stucco["floors"], 5)  # 6-storey => 5 upper floors

        # 5. Edwardian + grocery (narrow 1910s mixed stucco canted-bay building with non-cafe retail)
        rec_edw, _ = self._fit_and_map(
            5, year_built=1914, era="1907-1929", use="mixed", units=2, storeys_assessor=3, storeys_measured=3,
            eave_m=10.8, width_m=8.0, place_categories=["salon"], registered_naics=["445110"],
        )
        self.assertEqual(rec_edw["style"], "Edwardian")
        self.assertEqual(rec_edw["trade"], "grocery")

        # Verify single-storey building maps cleanly to floors == 0 (1-storey).
        rec_1f, _ = self._fit_and_map(
            6, year_built=1902, era="to-1906", use="house", units=1, storeys_assessor=1, storeys_measured=1,
            eave_m=3.6, width_m=7.6, place_categories=[], registered_naics=[],
        )
        self.assertEqual(rec_1f["floors"], 0)
        self.assertEqual(rec_1f["eave2dm"], 18)  # 36 cells / 2 = 18

    def test_wall_ci_ignores_hashed_tile_bytes_uses_measured_pools_and_calibrated_crop(self):
        # Unobserved priors-only without a measured colour table ignores hashed BAY1 tile wall bytes (`ci = 63` or `252`)
        # and emits `wallCi == 0` (`scheme`) instead of propagating `bake.py`'s `crc32` tile colour hash.
        rec_unobs, meta_unobs = self._fit_and_map(
            10, wall=bt.PLASTER | (63 << 8), base=520, year_built=1920, era="1907-1929",
            use="apartments", units=16, storeys_assessor=5, storeys_measured=5, eave_m=17.0, width_m=18.0,
        )
        self.assertEqual(rec_unobs["wallCi"], 0)
        self.assertEqual(meta_unobs["wall_ci_source"], "scheme")
        self.assertEqual(rec_unobs["eave2dm"], 85)  # 170 cells / 2 = 85
        # Check fire_escape bit (0x40) on 1920s 5-storey apartment block.
        self.assertTrue(bool(rec_unobs["detailFlags"] & bh.DETAIL_FIRE_ESCAPE))

        # Tile wall byte > 247 (reserved glazing) also falls back to 0 (scheme).
        rec_glaze, meta_glaze = self._fit_and_map(
            11, wall=bt.GLASS | (252 << 8), year_built=1965, era="1946-1979", use="office",
            units=0, storeys_assessor=3, storeys_measured=3, eave_m=10.0, width_m=15.0,
        )
        self.assertEqual(rec_glaze["wallCi"], 0)
        self.assertEqual(meta_glaze["wall_ci_source"], "scheme")

        # Calibrated crop colour overrides everything AND sets dark_base + square bay + parapet + ribbon flags.
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            files = make_crop_files(root, "cal-v0", wall_rgb=(132, 74, 52), trim_rgb=(210, 205, 195), base_rgb=(42, 40, 38))
            view_files = {"cal-v0": (root / files["rectified"], root / files["rectified_mask"])}
            obs_row = {
                "fronts": [
                    {
                        "front": 0,
                        "primary": True,
                        "views": [
                            view(
                                "cal-v0",
                                floors=4,
                                ground="shop",
                                bay="square",
                                count=2,
                                roofEdge="parapet",
                                windows="ribbon",
                                skin="brick",
                                trim="light",
                                sockets=["fire_escape"],
                            )
                        ],
                    }
                ]
            }
            rec_cal, meta_cal = self._fit_and_map(
                12, wall=bt.PLASTER | (1 << 8), mode="calibrated", obs_row=obs_row, view_files=view_files,
                year_built=1920, era="1907-1929", use="mixed", units=6, storeys_assessor=4, storeys_measured=4,
                eave_m=14.0, width_m=15.0, place_categories=["bakery"],
            )
            self.assertEqual(meta_cal["wall_ci_source"], "calibrated_crop")
            self.assertTrue(1 <= rec_cal["wallCi"] <= bh.MAX_WALL_CI)
            self.assertNotEqual(rec_cal["wallCi"], 1)
            self.assertEqual(rec_cal["style"], "BrickCommercial")
            self.assertEqual(rec_cal["trade"], "cafe")
            self.assertEqual(rec_cal["floors"], 3)
            flags = rec_cal["detailFlags"]
            self.assertEqual((flags >> bh.DETAIL_BAY_SHIFT) & 3, 3)     # square
            self.assertEqual((flags >> bh.DETAIL_ROOF_SHIFT) & 3, 2)    # parapet
            self.assertEqual((flags >> bh.DETAIL_WINDOW_SHIFT) & 3, 3)  # ribbon
            self.assertTrue(bool(flags & bh.DETAIL_FIRE_ESCAPE))
            self.assertTrue(bool(flags & bh.DETAIL_DARK_BASE))


class HoldoutAndSafetyTests(unittest.TestCase):
    def _fixture(self, root):
        v_cp = make_rect_verts(518400, 668800, 120, 180, street_sides=("front", "left"), eave_abs=640)
        v_noe = make_rect_verts(504000, 672000, 80, 160, street_sides=("front",), eave_abs=590)
        o_cp = make_outline_row(v_cp, base=520, wall=bt.PLASTER | (44 << 8))
        o_noe = make_outline_row(v_noe, base=500, wall=bt.WOOD | (37 << 8))
        b_cp = make_building_from_outline(1, o_cp, hood="Chinatown", year_built=1915, era="1907-1929", use="mixed", units=8, storeys_assessor=3, storeys_measured=3, eave_m=12.0, width_m=12.0)
        b_noe = make_building_from_outline(2, o_noe, hood="Noe Valley", year_built=1895, era="to-1906", use="house", units=1, storeys_assessor=2, storeys_measured=2, eave_m=9.0, width_m=8.0)
        census = {
            "version": 1,
            "release": "rel-test",
            "splits": {
                "clay_powell": {"buildings": [b_cp]},
                "multi_neighbourhood_sample": {"buildings": []},
                "noe_holdout": {"buildings": [b_noe]},
            },
        }
        outlines = {o_cp["id"]: o_cp, o_noe["id"]: o_noe}
        return census, outlines, b_cp, b_noe

    def test_holdout_leak_rejection_and_priors_only_guards(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            census, outlines, b_cp, b_noe = self._fixture(root)
            ground = lambda x, z: 500.0

            # priors-only refuses observations & views_dirs.
            obs_path = root / "obs.json"
            obs_path.write_text(json.dumps({"release": "rel-test", "split": "clay_powell", "synthetic": False, "buildings": []}))
            with self.assertRaises(ValueError):
                bh.bake_houses(census, outlines, ground, mode="priors-only", observations_paths=[obs_path])

            # Priors model trained on Noe Valley building is refused.
            leaked_model = {"version": 1, "min_support": 5, "min_share": 0.6, "contexts": [["prior"]], "tables": {a: [{}] for a in hp.LEARNED}, "trained_on": [b_noe["id"]]}
            with self.assertRaises(ValueError):
                bh.bake_houses(census, outlines, ground, mode="priors-only", priors_model=leaked_model)

            # Calibrated observations containing Noe Valley split or building are refused.
            noe_obs = root / "noe_obs.json"
            noe_obs.write_text(json.dumps({"release": "rel-test", "split": "noe_holdout", "synthetic": False, "buildings": [{"id": b_noe["id"], "neighbourhood": "Noe Valley", "fronts": []}]}))
            with self.assertRaises(ValueError):
                bh.bake_houses(census, outlines, ground, mode="calibrated", observations_paths=[noe_obs])

            # Calibrated mode over both splits keeps Noe Valley strictly priors-only (zero photo hits).
            files = make_crop_files(root, "cp-v0", wall_rgb=(140, 82, 60))
            views_manifest = root / "views-manifest.json"
            views_manifest.write_text(json.dumps({"release": "rel-test", "split": "clay_powell", "buildings": [{"id": b_cp["id"], "neighbourhood": "Chinatown", "fronts": [{"front": 0, "views": [{"name": "cp-v0", "files": files}]}]}]}))
            cp_obs = root / "cp_obs.json"
            cp_obs.write_text(json.dumps({"release": "rel-test", "split": "clay_powell", "synthetic": False, "buildings": [{"id": b_cp["id"], "neighbourhood": "Chinatown", "fronts": [{"front": 0, "primary": True, "views": [view("cp-v0", floors=3, ground="shop", bay="none", count=0, roofEdge="cornice", windows="sash", skin="brick", trim="light")]}]}]}))

            recs, raw, summary = bh.bake_houses(
                census, outlines, ground, mode="calibrated", observations_paths=[cp_obs], views_dirs=[views_manifest]
            )
            self.assertEqual(len(recs), 2)
            self.assertEqual(summary["counts"]["holdout_fitted"], 1)
            self.assertEqual(summary["counts"]["holdout_photo_hits"], 0)
            self.assertEqual(summary["counts"]["calibrated_buildings"], 1)
            by_id = {r["id"]: r for r in recs}
            self.assertEqual(by_id[b_noe["id"]]["wallCi"], 0)  # no hashed tile colour and zero photo hits
            self.assertEqual(by_id[b_noe["id"]]["style"], "VictorianFlat")
            self.assertIn(
                len(raw),
                (8 + 2 * bh.HOUSE_BYTES, 8 + 2 * bh.HOUSE_BYTES + 8 + 2 * bh.HOUSE_EXTRAS_BYTES),
            )
            self.assertEqual(len(bh.decode_hse1_bytes(raw)), 2)

            # grammar_v2 containing holdout split or building must be refused.
            noe_g2 = root / "noe_g2.json"
            noe_g2.write_text(json.dumps({"version": 2, "release": "rel-test", "split": "noe_holdout", "buildings": {b_noe["id"]: {"consensus": {"pilasters": True}}}}))
            with self.assertRaises(ValueError):
                bh.bake_houses(census, outlines, ground, mode="calibrated", grammar_v2_paths=[noe_g2])
            with self.assertRaises(ValueError):
                bh.bake_houses(census, outlines, ground, mode="priors-only", grammar_v2_paths=[noe_g2])

    def test_cli_refuses_out_or_summary_inside_git_and_reads_synthetic_bay1_tile(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            verts = make_rect_verts(50, 50, 100, 140, street_sides=("front",), eave_abs=620)
            tile_path = root / "0_0.bay"
            write_bay1_tile_with_wall(
                tile_path,
                0,
                0,
                [{"verts": verts, "wall": bt.BRICK | (45 << 8), "trim": bt.PLASTER | (1 << 8), "style": 32, "base": 500}],
                ground_fn=lambda x, z: 500 + 0.05 * x,
            )
            manifest = root / "manifest.json"
            manifest.write_text(json.dumps({"levels": [{"level": 0, "tiles": {"0_0": {"path": "0_0.bay"}}}]}))
            pin = root / "current.json"
            pin.write_text(json.dumps({"release": "rel-syn", "manifest": "manifest.json"}))

            by_id, ground, _ = bh.read_tile_outlines(root, pin, target_bounds=[hc.bounds_of(verts)])
            self.assertEqual(len(by_id), 1)
            only = next(iter(by_id.values()))
            self.assertEqual((only["wall"] >> 8) & 0xFF, 45)
            self.assertAlmostEqual(bh.sample_ground_cells(ground, 100.0, 50.0), 505.0, places=2)

            # `--out` inside git repository must be refused by `outside_git`.
            with self.assertRaises(SystemExit):
                with contextlib.redirect_stderr(io.StringIO()):
                    bh.main(["--out", str(REPO / "engine/bay/should_never_exist.json")])
            # `--summary` inside git repository must also be refused.
            with self.assertRaises(SystemExit):
                with contextlib.redirect_stderr(io.StringIO()):
                    bh.main(["--out", str(root / "ok.json"), "--summary", str(REPO / "engine/bay/bad_summary.json")])

            # End-to-end CLI writing `.json`, `.hse1`, and `--summary` outside git is deterministic and bit-exact.
            outline = only
            bld = make_building_from_outline(1, outline, hood="Chinatown", year_built=1920, era="1907-1929", use="mixed", units=6, storeys_assessor=3, storeys_measured=None, eave_m=None, width_m=10.0)
            census_path = root / "census.json"
            census_path.write_text(json.dumps({"version": 1, "release": "rel-syn", "splits": {"clay_powell": {"buildings": [bld]}}}))
            out_json = root / "out.json"
            out_bin = root / "out.hse1"
            out_sum = root / "summary.json"
            with contextlib.redirect_stdout(io.StringIO()):
                bh.main(["--manifest", str(census_path), "--release", str(root), "--pin", str(pin), "--split", "clay_powell", "--mode", "priors-only", "--out", str(out_json), "--summary", str(out_sum)])
                bh.main(["--manifest", str(census_path), "--release", str(root), "--pin", str(pin), "--split", "clay_powell", "--mode", "priors-only", "--out", str(out_bin)])
            emitted = json.loads(out_json.read_text())
            self.assertEqual(len(emitted), 1)
            # Missing manifest eave_m was recovered from tile EAVE (620 - 500 = 120 cells => eave_2dm ~ 60).
            self.assertGreater(emitted[0]["eave2dm"], 50)
            self.assertEqual(bh.encode_hse1_bytes(emitted), out_bin.read_bytes())
            summary_doc = json.loads(out_sum.read_text())
            self.assertEqual(summary_doc["counts"]["fitted"], 1)
            self.assertNotIn("skipped_by_id", summary_doc)

    def test_exclude_split_and_views_dir_holdout_leak_rejected(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            census, outlines, b_cp, b_noe = self._fixture(root)
            ground = lambda x, z: 500.0
            views_noe = root / "noe-views.json"
            views_noe.write_text(json.dumps({"release": "rel-test", "split": "noe_holdout", "buildings": [{"id": b_noe["id"], "neighbourhood": "Noe Valley", "fronts": []}]}))
            with self.assertRaises(ValueError):
                bh.bake_houses(census, outlines, ground, mode="calibrated", views_dirs=[views_noe])

            # `--exclude-split clay_powell` blocks clay_powell observations and model trained_on.
            obs_cp = root / "obs_cp.json"
            obs_cp.write_text(json.dumps({"release": "rel-test", "split": "clay_powell", "synthetic": False, "buildings": [{"id": b_cp["id"], "neighbourhood": "Chinatown", "fronts": []}]}))
            with self.assertRaises(ValueError):
                bh.bake_houses(census, outlines, ground, mode="calibrated", exclude_splits=("clay_powell",), observations_paths=[obs_cp])
            model_cp = {"version": 1, "min_support": 5, "min_share": 0.6, "contexts": [["prior"]], "tables": {a: [{}] for a in hp.LEARNED}, "trained_on": [b_cp["id"]]}
            with self.assertRaises(ValueError):
                bh.bake_houses(census, outlines, ground, mode="priors-only", exclude_splits=("clay_powell",), priors_model=model_cp)


class WireParityTests(unittest.TestCase):
    def test_python_and_node_encode_houses_match_byte_for_byte_across_all_styles_trades_and_legacy(self):
        # Includes a legacy Edwardian record (no wallCi/eave2dm/detailFlags => bytes 33..35 must be [0, 0, 0])
        # plus data-driven records spanning all 5 styles, all 5 trades, floors 0..10, and rotated lots.
        records = [
            {
                "id": "legacy_edwardian",
                "replaces": [0, 0, 225, 240],
                "corner": [12.0, 55.0],
                "toward": [189.0, 25.0],
                "depth": 210.0,
                "style": "Edwardian",
                "floors": 3,
                "streets": ["front", "left"],
                "trade": "grocery",
                "scheme": 0,
                "seed": 1909,
                "foot": 543,
                "ground": {
                    "front": [300, 280, 250, 210, 180, 150, 110, 80, 40],
                    "left": [330, 360, 380, 410, 440, 460, 480, 500, 530],
                    "right": [40, 70, 90, 120, 150, 170, 190, 210, 240],
                    "back": [530, 510, 480, 440, 410, 380, 340, 310, 270],
                },
            },
            {
                "id": "brick_cafe",
                "replaces": [518450, 668855, 518575, 669078],
                "corner": [518451.2, 668856.7],
                "toward": [518648.8, 668896.1],
                "depth": 182.4,
                "style": "BrickCommercial",
                "floors": 2,
                "streets": ["front", "right"],
                "trade": "cafe",
                "scheme": 255,
                "wallCi": 45,
                "eave2dm": 79,
                "detailFlags": bh.pack_detail_flags("none", "cornice", "sash", ["fire_escape"]),
                "seed": 0xDEADBEEF,
                "foot": 545,
                "ground": {
                    "front": [0, 15, 30, 45, 60, 75, 90, 105, 120],
                    "left": [0, 10, 20, 30, 40, 50, 60, 70, 80],
                    "right": [120, 130, 140, 150, 160, 170, 180, 190, 200],
                    "back": [80, 95, 110, 125, 140, 155, 170, 185, 200],
                },
            },
            {
                "id": "stucco_lobby",
                "replaces": [518600, 668900, 518820, 669120],
                "corner": [518600.5, 668902.0],
                "toward": [518600.5, 669120.0],
                "depth": 205.5,
                "style": "StuccoApartment",
                "floors": 10,
                "streets": ["front", "left", "back"],
                "trade": "lobby",
                "scheme": 255,
                "wallCi": 247,
                "eave2dm": 190,
                "detailFlags": bh.pack_detail_flags("square", "parapet", "grouped", ["fire_escape", "dark_base"]),
                "seed": 424242,
                "foot": 512,
                "ground": {s: [k * 25 for k in range(9)] for s in bh.SIDES},
            },
            {
                "id": "victorian_stoop",
                "replaces": [504100, 672100, 504180, 672260],
                "corner": [504180.0, 672260.0],
                "toward": [504100.0, 672260.0],
                "depth": 160.0,
                "style": "VictorianFlat",
                "floors": 0,
                "streets": ["front"],
                "trade": "stoop",
                "scheme": 255,
                "wallCi": 37,
                "eave2dm": 22,
                "detailFlags": bh.pack_detail_flags("canted", "gable", "sash", []),
                "seed": 7,
                "foot": 610,
                "ground": {s: [0] * 9 for s in bh.SIDES},
            },
            {
                "id": "modern_garages",
                "replaces": [510000, 670000, 510150, 670200],
                "corner": [510000.0, 670200.0],
                "toward": [510000.0, 670050.0],
                "depth": 145.0,
                "style": "ModernFlat",
                "floors": 4,
                "streets": ["front", "back"],
                "trade": "garages",
                "scheme": 255,
                "wallCi": 12,
                "eave2dm": 88,
                "detailFlags": bh.pack_detail_flags("none", "flat", "ribbon", ["dark_base"]),
                "seed": 99999999,
                "foot": 320,
                "ground": {s: [-20 + k * 10 for k in range(9)] for s in bh.SIDES},
            },
        ]

        py_bytes = bh.encode_hse1_bytes(records)
        self.assertEqual(len(py_bytes), 8 + len(records) * bh.HOUSE_BYTES)
        # Legacy Edwardian record bytes 33..35 must remain [0, 0, 0].
        self.assertEqual(list(py_bytes[8 + 33 : 8 + 36]), [0, 0, 0])

        decoded = bh.decode_hse1_bytes(py_bytes)
        self.assertEqual(len(decoded), len(records))
        self.assertEqual([d["style"] for d in decoded], list(bh.STYLES))
        self.assertEqual([d["trade"] for d in decoded], ["grocery", "cafe", "lobby", "stoop", "garages"])
        self.assertEqual([d["floors"] for d in decoded], [3, 2, 10, 0, 4])
        self.assertEqual([d["wallCi"] for d in decoded], [0, 45, 247, 37, 12])
        self.assertEqual([d["eave2dm"] for d in decoded], [0, 79, 190, 22, 88])

        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            json_path = root / "houses.json"
            hse_path = root / "houses.hse1"
            cli_out = root / "cli.hse1"
            json_path.write_text(json.dumps(records))
            hse_path.write_bytes(py_bytes)

            # Verify Node `houses.mjs` matches Python byte-for-byte from BOTH `.json` and pre-encoded `.hse1`.
            script = (
                "import { encodeHouses, readHouses, STYLES, TRADES } from './engine/sf/houses.mjs';"
                f"const fromJson = encodeHouses(readHouses({json.dumps(str(json_path))}));"
                f"const fromBin = encodeHouses(readHouses({json.dumps(str(hse_path))}));"
                "if (!fromJson.equals(fromBin)) throw new Error('json vs bin mismatch');"
                "if (STYLES.length !== 5 || TRADES.length !== 5) throw new Error('bad style/trade table');"
                "process.stdout.write(fromJson.toString('hex'));"
            )
            res = subprocess.run(["node", "--input-type=module", "-e", script], cwd=REPO, check=True, capture_output=True, text=True)
            self.assertEqual(bytes.fromhex(res.stdout), py_bytes)

            # Also verify CLI `node engine/sf/houses.mjs write <out> <in>` works on both JSON and binary inputs.
            subprocess.run(["node", "engine/sf/houses.mjs", "write", str(cli_out), str(json_path)], cwd=REPO, check=True)
            self.assertEqual(cli_out.read_bytes(), py_bytes)
            subprocess.run(["node", "engine/sf/houses.mjs", "write", str(cli_out), str(hse_path)], cwd=REPO, check=True)
            self.assertEqual(cli_out.read_bytes(), py_bytes)

            # Verify houses.mjs rejects invalid wallCi > 247, floors > 10, unknown style/trade, and missing front.
            bad_script = (
                "import { encodeHouses } from './engine/sf/houses.mjs';"
                f"const base = {json.dumps(records[1])};"
                "const bads = ["
                "  { ...base, style: 'Gothic' },"
                "  { ...base, trade: 'airport' },"
                "  { ...base, floors: 11 },"
                "  { ...base, wallCi: 248 },"
                "  { ...base, streets: ['left'] },"
                "  { ...base, ground: { ...base.ground, front: [0,0,0,0,0,0,0,0,3001] } },"
                "];"
                "for (const b of bads) {"
                "  let threw = false;"
                "  try { encodeHouses([b]); } catch { threw = true; }"
                "  if (!threw) throw new Error('failed to reject ' + JSON.stringify(b));"
                "}"
            )
            subprocess.run(["node", "--input-type=module", "-e", bad_script], cwd=REPO, check=True)

    def test_hsx1_extras_and_secondary_wing_match_node_byte_for_byte_and_decompose_l_shape(self):
        # 1. L-shaped courtyard polygon decomposes into 2 disjoint abutting wings with seams.
        l_verts = [
            [0, 0, 3],
            [200, 0, 3],
            [200, 80, 0],
            [80, 80, 0],
            [80, 200, 0],
            [0, 200, hc.RING_END],
        ]
        o_l = make_outline_row(l_verts)
        wings, reason = bh.fit_lot_wings(make_building_from_outline(99, o_l), o_l)
        self.assertIsNone(reason)
        self.assertEqual(len(wings), 2)
        self.assertEqual(sum(1 for w in wings if not w["is_secondary"]), 1)
        self.assertTrue(any(w["wing_seams"] != 0 for w in wings))

        # 2. Triangle is still rejected by fit_lot_wings (max inscribed rect area <= 50%).
        tri_verts = [[0, 0, 3], [160, 0, 0], [80, 160, hc.RING_END]]
        o_t = make_outline_row(tri_verts)
        self.assertIsNone(bh.fit_lot_wings(make_building_from_outline(100, o_t), o_t)[0])

        # 3. HSX1 trailing section + secondary wing (streets=[]) matches Node `houses.mjs` byte-for-byte.
        records = [
            {
                "id": "primary_wing",
                "replaces": [518450, 668855, 518650, 669055],
                "corner": [518450.0, 668855.0],
                "toward": [518650.0, 668855.0],
                "depth": 80.0,
                "style": "BrickCommercial",
                "floors": 2,
                "streets": ["front"],
                "trade": "grocery",
                "scheme": 255,
                "wallCi": 25,
                "eave2dm": 56,
                "detailFlags": bh.pack_detail_flags("none", "cornice", "sash", ["fire_escape"]),
                "roofExtra": bh.ROOF_EXTRA_AUTO,
                "ornament": bh.ORN_PILASTERS | bh.ORN_SPANDREL_PANELS | bh.ORN_RECESSED_ENTRY | bh.ORN_WARM_TRIM,
                "bayCols": 4,
                "trimCi": 44,
                "wingSeams": bh.SIDE_BITS["back"],
                "shopBays": 3,
                "groundPattern": "garage_stoop",
                "sideGround": "plain",
                "cladding": "brick",
                "bayExtra": "round",
                "ornament2": bh.ORN2_RAILING | bh.ORN2_FASCIA | bh.ORN2_BLADE,
                "entryStyle": "arched_portal",
                "baseCi": 11,
                "winExtra": "tripartite",
                "seed": 12345,
                "foot": 540,
                "ground": {s: [0] * 9 for s in bh.SIDES},
            },
            {
                "id": "secondary_courtyard_wing",
                "replaces": [518450, 668855, 518650, 669055],
                "corner": [518450.0, 668935.0],
                "toward": [518530.0, 668935.0],
                "depth": 120.0,
                "style": "BrickCommercial",
                "floors": 2,
                "streets": [],
                "trade": "lobby",
                "scheme": 255,
                "wallCi": 25,
                "eave2dm": 56,
                "detailFlags": 0,
                "roofExtra": bh.ROOF_EXTRA_GABLE_PEAK,
                "ornament": bh.ORN_SECONDARY_WING | bh.ORN_PILASTERS,
                "bayCols": 0,
                "trimCi": 44,
                "wingSeams": bh.SIDE_BITS["front"],
                "shopBays": 0,
                "seed": 67890,
                "foot": 540,
                "ground": {s: [0] * 9 for s in bh.SIDES},
            },
        ]
        py_bytes = bh.encode_hse1_bytes(records)
        self.assertEqual(len(py_bytes), 8 + 2 * bh.HOUSE_BYTES + 8 + 2 * bh.HOUSE_EXTRAS_BYTES)
        self.assertEqual(py_bytes[8 + 2 * bh.HOUSE_BYTES : 8 + 2 * bh.HOUSE_BYTES + 4], b"HSX2")
        decoded = bh.decode_hse1_bytes(py_bytes)
        self.assertEqual(decoded[0]["ornament"], records[0]["ornament"])
        self.assertEqual(decoded[0]["bayCols"], 4)
        self.assertEqual(decoded[0]["trimCi"], 44)
        self.assertEqual(decoded[0]["wingSeams"], bh.SIDE_BITS["back"])
        self.assertEqual(decoded[0]["shopBays"], 3)
        self.assertEqual(decoded[0]["groundPattern"], bh.GROUND_PATTERN_CODES["garage_stoop"])
        self.assertEqual(decoded[0]["sideGround"], bh.SIDE_GROUND_CODES["plain"])
        self.assertEqual(decoded[0]["cladding"], bh.CLADDING_CODES["brick"])
        self.assertEqual(decoded[0]["bayExtra"], bh.BAY_EXTRA_CODES["round"])
        self.assertEqual(decoded[0]["ornament2"], bh.ORN2_RAILING | bh.ORN2_FASCIA | bh.ORN2_BLADE)
        self.assertEqual(decoded[0]["entryStyle"], bh.ENTRY_STYLE_CODES["arched_portal"])
        self.assertEqual(decoded[0]["baseCi"], 11)
        self.assertEqual(decoded[0]["winExtra"], bh.WIN_EXTRA_CODES["tripartite"])
        self.assertEqual(decoded[1]["streets"], [])
        self.assertEqual(decoded[1]["roofExtra"], bh.ROOF_EXTRA_GABLE_PEAK)

        # Legacy 8-byte HSX1 binary still decodes cleanly and zero-extends the new slots.
        hse_only = py_bytes[: 8 + 2 * bh.HOUSE_BYTES]
        hsx1 = bytearray(8 + 2 * bh.HSX1_BYTES)
        struct.pack_into("<II", hsx1, 0, bh.HSX1_MAGIC, 2)
        struct.pack_into("<8B", hsx1, 8, 0, records[0]["ornament"], 4, 44, bh.SIDE_BITS["back"], 3, 0, 0)
        struct.pack_into("<8B", hsx1, 16, bh.ROOF_EXTRA_GABLE_PEAK, records[1]["ornament"], 0, 44, bh.SIDE_BITS["front"], 0, 0, 0)
        leg_dec = bh.decode_hse1_bytes(hse_only + bytes(hsx1))
        self.assertEqual(leg_dec[0]["bayCols"], 4)
        self.assertEqual(leg_dec[0]["groundPattern"], 0)
        self.assertEqual(leg_dec[1]["roofExtra"], bh.ROOF_EXTRA_GABLE_PEAK)
        # Non-zero reserved byte in legacy HSX1 is rejected clearly.
        bad_hsx1 = bytearray(hsx1)
        bad_hsx1[14] = 1
        with self.assertRaises(ValueError):
            bh.decode_hse1_bytes(hse_only + bytes(bad_hsx1))
        with tempfile.TemporaryDirectory() as folder:
            jp = Path(folder) / "wings.json"
            jp.write_text(json.dumps(records))
            script = (
                "import { encodeHouses, readHouses } from './engine/sf/houses.mjs';"
                f"process.stdout.write(encodeHouses(readHouses({json.dumps(str(jp))})).toString('hex'));"
            )
            res = subprocess.run(["node", "--input-type=module", "-e", script], cwd=REPO, check=True, capture_output=True, text=True)
            self.assertEqual(bytes.fromhex(res.stdout), py_bytes)


class Step2CarriedTraitsAndBlindRulesTests(unittest.TestCase):
    def test_consensus_extracts_pediment_court_slats_and_carried_traits_with_undrawn_visibility(self):
        # Verify `_extract_view_consensus` preserves pediment, court, slats, garage_stoop, round, turret, and sockets.
        obs_row = {
            "fronts": [
                {
                    "front": 0,
                    "primary": True,
                    "views": [
                        view(
                            "v0",
                            floors=3,
                            ground="garage_stoop",
                            bay="round",
                            count=2,
                            roofEdge="pediment",
                            windows="sash",
                            skin="slats",
                            trim="light",
                            sockets=["fascia", "bracket", "plant", "railing", "blade"],
                        )
                    ],
                }
            ]
        }
        cons = bh._extract_view_consensus(obs_row)
        self.assertEqual(cons["skin"], "slats")
        self.assertEqual(cons["roofEdge"], "pediment")
        self.assertEqual(cons["ground"], "garage_stoop")
        self.assertEqual(cons["bay"], "round")
        self.assertIn("fascia", cons["sockets"])
        self.assertIn("railing", cons["sockets"])

        # Verify court extraction too.
        obs_court = {"fronts": [{"front": 0, "views": [view("c0", ground="court", roofEdge="mansard", bay="recessed", windows="full_height")]}]}
        cons_c = bh._extract_view_consensus(obs_court)
        self.assertEqual(cons_c["ground"], "court")
        self.assertEqual(cons_c["roofEdge"], "mansard")
        self.assertEqual(cons_c["bay"], "recessed")

        # Full calibrated bake: carries garage_stoop, slats cladding, round bay, fascia/bracket/plant;
        # deliberately SKIPS low-precision railing/blade; makes pediment undrawn explicitly visible in summary!
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            v1 = make_rect_verts(518400, 668800, 80, 150, street_sides=("front",), eave_abs=610)
            o1 = make_outline_row(v1, base=500, wall=bt.WOOD | (37 << 8))
            b1 = make_building_from_outline(10, o1, hood="Chinatown", year_built=1915, era="1907-1929", use="flats", units=2, storeys_assessor=3, storeys_measured=3, eave_m=11.0, width_m=8.0)

            v2 = make_rect_verts(518600, 668800, 100, 160, street_sides=("front",), eave_abs=620)
            o2 = make_outline_row(v2, base=500, wall=bt.PLASTER | (44 << 8))
            b2 = make_building_from_outline(11, o2, hood="North Beach", year_built=1912, era="1907-1929", use="flats", units=2, storeys_assessor=3, storeys_measured=3, eave_m=11.0, width_m=10.0)

            census = {
                "version": 1,
                "release": "rel-s2",
                "splits": {
                    "clay_powell": {"buildings": [b1]},
                    "multi_neighbourhood_sample": {"buildings": [b2]},
                },
            }
            outlines = {o1["id"]: o1, o2["id"]: o2}
            obs_path = root / "obs.json"
            obs_path.write_text(json.dumps({"release": "rel-s2", "split": "clay_powell", "synthetic": False, "buildings": [{"id": b1["id"], "neighbourhood": "Chinatown", "fronts": obs_row["fronts"]}]}))

            recs, raw, summary = bh.bake_houses(
                census,
                outlines,
                lambda x, z: 500.0,
                mode="calibrated",
                splits=["clay_powell"],
                observations_paths=[obs_path],
                holdout_neighbourhoods=("Noe Valley", "North Beach"),
            )
            self.assertEqual(len(recs), 1)
            r1 = recs[0]
            self.assertEqual(r1["trade"], "garages")
            self.assertEqual(r1.get("groundPattern"), "garage_stoop")
            self.assertEqual(r1.get("cladding"), "slats")
            self.assertEqual(r1.get("bayExtra"), "round")
            self.assertEqual(r1.get("roofExtra"), bh.ROOF_EXTRA_PEDIMENT)
            orn2 = r1.get("ornament2", 0)
            self.assertTrue(orn2 & bh.ORN2_FASCIA)
            self.assertTrue(orn2 & bh.ORN2_BRACKET)
            self.assertTrue(orn2 & bh.ORN2_PLANT)
            self.assertFalse(orn2 & bh.ORN2_RAILING, "low-precision railing (55.6% P) must NOT be carried")
            self.assertFalse(orn2 & bh.ORN2_BLADE, "low-precision blade (50.0% P) must NOT be carried")

            # Summary explicitly exposes skipped low-precision fields; pediment is NOW drawn in Step 3 (0 undrawn!).
            hsx2_sum = summary["counts"]["hsx2_traits"]
            self.assertEqual(hsx2_sum["ground_pattern"].get("garage_stoop"), 1)
            self.assertEqual(hsx2_sum["roof_extra"].get("pediment"), 1)
            self.assertEqual(hsx2_sum["skipped_low_precision_fields"].get("railing"), 1)
            self.assertEqual(hsx2_sum["skipped_low_precision_fields"].get("blade"), 1)
            undrawn = summary["counts"]["undrawn_grammar"]
            self.assertNotIn("roof_pediment", undrawn["by_kind"])
            self.assertNotIn("roof_mansard", undrawn["by_kind"])

            # North Beach holdout isolation refuses leaked observations and filters cleanly via `neighbourhoods`.
            nb_leak = root / "nb_leak.json"
            nb_leak.write_text(json.dumps({"release": "rel-s2", "split": "multi_neighbourhood_sample", "synthetic": False, "buildings": [{"id": b2["id"], "neighbourhood": "North Beach", "fronts": []}]}))
            with self.assertRaises(ValueError):
                bh.bake_houses(census, outlines, lambda x, z: 500.0, mode="calibrated", observations_paths=[nb_leak], holdout_neighbourhoods=("Noe Valley", "North Beach"))

            nb_recs, _, nb_sum = bh.bake_houses(
                census,
                outlines,
                lambda x, z: 500.0,
                mode="priors-only",
                splits=["multi_neighbourhood_sample"],
                neighbourhoods=["North Beach"],
                holdout_neighbourhoods=("Noe Valley", "North Beach"),
            )
            self.assertEqual(len(nb_recs), 1)
            self.assertEqual(nb_sum["counts"]["holdout_fitted"], 1)
            self.assertEqual(nb_sum["counts"]["holdout_photo_hits"], 0)
            self.assertEqual(nb_sum["neighbourhoods"], ["North Beach"])
            # Pre-1930 Edwardian/Victorian in blind priors-only mode gets brackets (and stucco cladding decoupled if stucco skin).
            self.assertTrue(nb_recs[0].get("ornament2", 0) & bh.ORN2_BRACKET)

    def test_measured_colour_pools_trust_filtering_neighbourhood_support_and_holdout_isolation(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            v_cp = make_rect_verts(518400, 668800, 120, 180, street_sides=("front", "left"), eave_abs=640)
            v_low = make_rect_verts(519000, 668800, 100, 160, street_sides=("front",), eave_abs=610)
            v_noe = make_rect_verts(504000, 672000, 80, 160, street_sides=("front",), eave_abs=590)
            o_cp = make_outline_row(v_cp, base=520, wall=bt.PLASTER | (177 << 8))
            o_low = make_outline_row(v_low, base=500, wall=bt.PLASTER | (67 << 8))
            o_noe = make_outline_row(v_noe, base=500, wall=bt.WOOD | (243 << 8))
            b_cp = make_building_from_outline(1, o_cp, hood="Mission", year_built=1915, era="1907-1929", use="mixed", units=8, storeys_assessor=3, storeys_measured=3, eave_m=12.0, width_m=12.0)
            b_low = make_building_from_outline(2, o_low, hood="Tenderloin", year_built=1920, era="1907-1929", use="apartments", units=12, storeys_assessor=3, storeys_measured=3, eave_m=11.0, width_m=10.0)
            b_noe = make_building_from_outline(3, o_noe, hood="Noe Valley", year_built=1895, era="to-1906", use="house", units=1, storeys_assessor=2, storeys_measured=2, eave_m=9.0, width_m=8.0)

            # Build synthetic colours.jsonl:
            # - Mission has 10 trusted warm-cream rows (meets min_hood_support=10) + 1 untrusted trust=0 lime outlier.
            # - Tenderloin has only 2 trusted rows (< min_hood_support=10 -> must fall back to citywide).
            # - Noe Valley (held out!) has 12 bright-red trusted rows -> MUST NEVER leak into by_key, by_hood, OR citywide!
            # - b_cp itself has a distinct terracotta measured photo row (usable ONLY in calibrated mode).
            rows = []
            for i in range(10):
                rows.append({"id": f"{0x1000 + i:016x}", "neighbourhood": "Mission", "body": {"lab": [79.0 + i * 0.1, 1.0, 9.0], "trust": 1}})
            rows.append({"id": f"{0x1999:016x}", "neighbourhood": "Mission", "body": {"lab": [70.0, -45.0, 50.0], "trust": 0}})
            for i in range(2):
                rows.append({"id": f"{0x2000 + i:016x}", "neighbourhood": "Tenderloin", "body": {"lab": [80.0, 0.0, 3.0], "trust": 1}})
            for i in range(12):
                rows.append({"id": f"{0x3000 + i:016x}", "neighbourhood": "Noe Valley", "body": {"lab": [42.0, 55.0, 38.0], "trust": 2}})
            rows.append({"id": b_noe["id"], "neighbourhood": "Noe Valley", "body": {"lab": [42.0, 55.0, 38.0], "trust": 2}})
            rows.append({"id": b_cp["id"], "neighbourhood": "Mission", "body": {"lab": [52.0, 24.0, 18.0], "trust": 2}})

            col_path = root / "colours.jsonl"
            col_path.write_text("\n".join(json.dumps(r) for r in rows) + "\n")
            _write_ok_quality(col_path, rows)

            red_ci = bt.match_photo_palette_index([42.0, 55.0, 38.0], max_index=bh.MAX_WALL_CI)
            terracotta_ci = bt.match_photo_palette_index([52.0, 24.0, 18.0], max_index=bh.MAX_WALL_CI)
            lime_ci = bt.match_photo_palette_index([70.0, -45.0, 50.0], max_index=bh.MAX_WALL_CI)

            table = bh.load_measured_colours(
                col_path, protected_ids=[b_noe["id"]], protected_hoods=("Noe Valley",), fallback_tones_path=None,
            )
            self.assertNotIn("Noe Valley", table["by_hood"])
            self.assertNotIn(b_noe["id"], table["by_key"])
            self.assertNotIn(red_ci, table["citywide"])
            self.assertNotIn(lime_ci, table["citywide"])
            self.assertIn("Mission", table["by_hood"])
            self.assertNotIn("Tenderloin", table["by_hood"])
            self.assertEqual(table["source_rows_skipped_protected"], 13)

            # Holding out Mission too removes Mission from by_hood and citywide.
            census = {
                "version": 1,
                "release": "rel-col",
                "splits": {
                    "clay_powell": {"buildings": [b_cp, b_low]},
                    "multi_neighbourhood_sample": {"buildings": []},
                    "noe_holdout": {"buildings": [b_noe]},
                },
            }
            outlines = {o_cp["id"]: o_cp, o_low["id"]: o_low, o_noe["id"]: o_noe}

            # 1. priors-only: b_cp draws from Mission neighbourhood pool (NEVER its own terracotta photo!),
            #    b_low falls back to citywide, b_noe draws ONLY from Noe-excluded citywide (holdout_photo_hits == 0).
            recs_blind, _, sum_blind = bh.bake_houses(
                census, outlines, lambda x, z: 500.0, mode="priors-only", measured_colours=col_path,
                fallback_tones_path=None,
            )
            by_id_blind = {r["id"]: r for r in recs_blind}
            self.assertEqual(sum_blind["counts"]["holdout_photo_hits"], 0)
            self.assertIn(by_id_blind[b_cp["id"]]["wallCi"], table["by_hood"]["Mission"])
            self.assertNotEqual(by_id_blind[b_cp["id"]]["wallCi"], terracotta_ci)
            self.assertNotEqual(by_id_blind[b_cp["id"]]["wallCi"], 177)
            self.assertIn(by_id_blind[b_low["id"]]["wallCi"], table["citywide"])
            self.assertIn(by_id_blind[b_noe["id"]]["wallCi"], table["citywide"])
            self.assertNotEqual(by_id_blind[b_noe["id"]]["wallCi"], red_ci)
            self.assertEqual(sum_blind["counts"]["wall_ci_source"].get("measured_neighbourhood"), 1)
            self.assertEqual(sum_blind["counts"]["wall_ci_source"].get("measured_citywide"), 2)

            # 2. calibrated: b_cp gets its exact measured_photo terracotta colour, while held-out b_noe stays citywide.
            recs_cal, _, sum_cal = bh.bake_houses(
                census, outlines, lambda x, z: 500.0, mode="calibrated", measured_colours=col_path,
                fallback_tones_path=None,
            )
            by_id_cal = {r["id"]: r for r in recs_cal}
            self.assertEqual(by_id_cal[b_cp["id"]]["wallCi"], terracotta_ci)
            self.assertEqual(sum_cal["counts"]["wall_ci_source"].get("measured_photo"), 1)
            self.assertEqual(sum_cal["counts"]["holdout_photo_hits"], 0)
            self.assertNotEqual(by_id_cal[b_noe["id"]]["wallCi"], red_ci)

            # 3. Preloaded table missing a held-out neighbourhood raises ValueError cleanly.
            with self.assertRaisesRegex(ValueError, "Mission"):
                bh.bake_houses(
                    census, outlines, lambda x, z: 500.0, mode="priors-only",
                    measured_colours=table, holdout_neighbourhoods=("Noe Valley", "Mission"),
                )

            # 4. File without neighbourhood labels or nhoods.geojson refuses to silently bypass holdout isolation.
            nolabel_path = root / "nolabel.jsonl"
            nolabel_rows = [{"id": f"{0x9999:016x}", "body": {"lab": [78.0, 0.0, 4.0], "trust": 1}}]
            nolabel_path.write_text(json.dumps(nolabel_rows[0]) + "\n")
            _write_ok_quality(nolabel_path, nolabel_rows)
            with self.assertRaisesRegex(ValueError, "holdout neighbourhood isolation"):
                bh.load_measured_colours(nolabel_path, protected_hoods=("Noe Valley",))

            # 5. Spatial join via `[x, z, w, d]` key + `nhoods.geojson` excludes held-out polygon and resolves others.
            #    Tile cells `(518400, 668800, 120, 180)` -> EPSG:32610 E=551846, N=4183111 -> WGS84 approx (-122.411, 37.795).
            geo_dir = root / "geo"
            geo_dir.mkdir()
            nhoods_geojson = {
                "type": "FeatureCollection",
                "features": [
                    {
                        "type": "Feature",
                        "properties": {"nhood": "Chinatown"},
                        "geometry": {
                            "type": "Polygon",
                            "coordinates": [[[-122.43, 37.78], [-122.39, 37.78], [-122.39, 37.81], [-122.43, 37.81], [-122.43, 37.78]]],
                        },
                    },
                    {
                        "type": "Feature",
                        "properties": {"nhood": "Noe Valley"},
                        "geometry": {
                            "type": "Polygon",
                            "coordinates": [[[-122.46, 37.74], [-122.42, 37.74], [-122.42, 37.76], [-122.46, 37.76], [-122.46, 37.74]]],
                        },
                    },
                ],
            }
            (geo_dir / "nhoods.geojson").write_text(json.dumps(nhoods_geojson))
            # Point in Noe Valley bbox (-122.435, 37.75) ~ E=549750, N=4178150 -> x=497500, z=718500.
            spatial_rows = [
                {"key": [518400 + i * 20, 668800, 100, 150], "body": {"lab": [79.0, 0.5, 6.0], "trust": 1}}
                for i in range(10)
            ] + [
                {"key": [497500, 718500, 100, 150], "body": {"lab": [40.0, 50.0, 35.0], "trust": 2}}
            ]
            sp_path = geo_dir / "colours.jsonl"
            sp_path.write_text("\n".join(json.dumps(r) for r in spatial_rows) + "\n")
            _write_ok_quality(sp_path, spatial_rows)
            sp_table = bh.load_measured_colours(sp_path, protected_hoods=("Noe Valley",))
            self.assertIn("Chinatown", sp_table["by_hood"])
            self.assertNotIn("Noe Valley", sp_table["by_hood"])
            self.assertEqual(sp_table["source_rows_used"], 10)
            self.assertEqual(sp_table["source_rows_skipped_protected"], 1)

    def test_blind_fixes_neighbor_eave_bleed_and_pre1930_bays(self):
        # 1. Neighbor lidar-bleed guard: low 1-storey warehouse (`st_ass=1`, interior roof p50=6.6, p90=7.2)
        #    with perimeter EAVE bleeding to 12.7 m from a tall neighbor clamps to interior p50 and stays 1 storey!
        v = make_rect_verts(518400, 668800, 140, 140, street_sides=("front",), eave_abs=627)
        o = make_outline_row(v, base=500, wall=bt.PLASTER | (67 << 8))
        o["roof_stats"] = (6.0, 6.6, 7.2)
        b_low = make_building_from_outline(20, o, hood="Pacific Heights", year_built=1901, era="to-1906", use="shops", units=1, storeys_assessor=1, storeys_measured=4, eave_m=12.7, width_m=14.0)
        enr = bh._enrich_building(b_low, o)
        self.assertTrue(enr["facts"].get("eave_clamped_from_roof"))
        self.assertAlmostEqual(enr["facts"]["eave_m"], 6.6, places=1)
        self.assertEqual(hp.estimate_floors(enr), 1)

        # 2. Pre-1930 medium apartment (10 units, 11 m wide) gets canted bays, and post-1945 3-unit mixed building
        #    with no retail places gets garage ground + 3 storeys (not fake 2-storey grocery).
        b_apt = make_building_from_outline(21, o, hood="Pacific Heights", year_built=1929, era="1907-1929", use="apartments", units=10, storeys_assessor=3, storeys_measured=3, eave_m=11.0, width_m=11.1)
        self.assertEqual(hp.predict_prior(b_apt)["rules"]["bay"], "canted")
        b_mix55 = make_building_from_outline(22, o, hood="Pacific Heights", year_built=1955, era="1946-1979", use="mixed", units=3, storeys_assessor=2, storeys_measured=3, eave_m=10.3, width_m=14.0)
        self.assertEqual(hp.predict_prior(b_mix55)["rules"]["ground"], "garage")
        self.assertEqual(hp.estimate_floors(b_mix55), 3)

    def test_step3_side_ground_balconies_roofs_entries_tripartite_and_wire_parity(self):
        # Verify Step 3 blind no-photo rules fire cleanly across SF building archetypes AND match Node houses.mjs byte-for-byte.
        with tempfile.TemporaryDirectory() as folder:
            # 1. Corner 1925 Mediterranean stucco apartment lobby -> sideGround="windows" + arched_portal/tripartite/tile_eave or shaped_parapet.
            v_med = make_rect_verts(518400, 668800, 140, 160, street_sides=("front", "left"), eave_abs=610)
            o_med = make_outline_row(v_med, base=500, wall=bt.PLASTER | (47 << 8))
            b_med = make_building_from_outline(30, o_med, hood="Pacific Heights", year_built=1925, era="1907-1929", use="apartments", units=18, storeys_assessor=3, storeys_measured=3, eave_m=11.0, width_m=14.0)

            # 2. Corner 1988 modern residential apartment -> blind mode must NOT invent ORN2_BALCONY without photo evidence.
            v_mod = make_rect_verts(518600, 668800, 120, 150, street_sides=("front", "left"), eave_abs=615)
            o_mod = make_outline_row(v_mod, base=500, wall=bt.PLASTER | (44 << 8))
            b_mod = make_building_from_outline(31, o_mod, hood="Pacific Heights", year_built=1988, era="1980-on", use="apartments", units=8, storeys_assessor=3, storeys_measured=3, eave_m=11.5, width_m=12.0)

            # 3. Pre-1930 wide civic/hotel cornice building -> blind Pediment roofExtra.
            v_civ = make_rect_verts(518800, 668800, 150, 160, street_sides=("front",), eave_abs=630)
            o_civ = make_outline_row(v_civ, base=500, wall=bt.BRICK | (27 << 8))
            b_civ = make_building_from_outline(32, o_civ, hood="Pacific Heights", year_built=1914, era="1907-1929", use="civic", units=1, storeys_assessor=3, storeys_measured=3, eave_m=13.0, width_m=15.0)

            # 4. Corner 1-storey industrial warehouse -> sideGround="plain".
            v_ind = make_rect_verts(519000, 668800, 140, 140, street_sides=("front", "left"), eave_abs=550)
            o_ind = make_outline_row(v_ind, base=500, wall=bt.CONCRETE | (4 << 8))
            b_ind = make_building_from_outline(33, o_ind, hood="Pacific Heights", year_built=1935, era="1930-1945", use="industry", units=1, storeys_assessor=1, storeys_measured=1, eave_m=5.0, width_m=14.0)

            # 5. Mid-block 1962 stucco garages apartment -> entryStyle="recessed_alcove".
            v_gar = make_rect_verts(519200, 668800, 120, 150, street_sides=("front",), eave_abs=605)
            o_gar = make_outline_row(v_gar, base=500, wall=bt.PLASTER | (47 << 8))
            b_gar = make_building_from_outline(34, o_gar, hood="Pacific Heights", year_built=1962, era="1946-1979", use="flats", units=3, storeys_assessor=3, storeys_measured=3, eave_m=10.5, width_m=12.0)

            census = {"version": 1, "release": "rel-s3", "splits": {"multi_neighbourhood_sample": {"buildings": [b_med, b_mod, b_civ, b_ind, b_gar]}}}
            outlines = {o["id"]: o for o in (o_med, o_mod, o_civ, o_ind, o_gar)}

            recs, raw, summary = bh.bake_houses(
                census,
                outlines,
                lambda x, z: 500.0,
                mode="priors-only",
                splits=["multi_neighbourhood_sample"],
                neighbourhoods=["Pacific Heights"],
                holdout_neighbourhoods=("Noe Valley", "Pacific Heights"),
            )
            self.assertEqual(len(recs), 5)
            by_id = {r["id"]: r for r in recs}

            self.assertEqual(by_id[b_med["id"]].get("sideGround"), "windows")
            self.assertFalse(by_id[b_mod["id"]].get("ornament2", 0) & bh.ORN2_BALCONY)
            self.assertEqual(by_id[b_civ["id"]].get("roofExtra"), bh.ROOF_EXTRA_PEDIMENT)
            self.assertEqual(by_id[b_ind["id"]].get("sideGround"), "plain")
            self.assertEqual(by_id[b_gar["id"]].get("entryStyle"), "recessed_alcove")

            # Verify exact Python <-> Node houses.mjs byte-for-byte HSX2 parity across all 5 Step 3 records.
            js_path = Path(folder) / "s3.json"
            js_path.write_text(json.dumps(recs))
            node_out = subprocess.check_output(
                [
                    "node",
                    "-e",
                    f"import {{ readFileSync }} from 'node:fs'; import {{ encodeHouses }} from './engine/sf/houses.mjs'; "
                    f"const b = encodeHouses(JSON.parse(readFileSync({json.dumps(str(js_path))}, 'utf8'))); "
                    f"process.stdout.write(b);",
                ],
                cwd=str(Path(__file__).resolve().parents[2]),
            )
            self.assertEqual(raw, node_out, "Python and Node HSX2 Step 3 binary encoding must match byte-for-byte")

    def test_blind_fixes_flat_roof_bleed_clinic_lobby_relief_and_setback_cliff(self):
        # 1. Flat interior roof (`p20=6.6, p50=6.7, p90=8.5`) on a 1-storey `mixed` retail strip whose perimeter
        #    EAVE bled to `8.9 m` from a taller neighbor clamps to `6.7 m` and stays truthful 1 storey.
        v_strip = make_rect_verts(518400, 668800, 140, 140, street_sides=("front",), eave_abs=589)
        o_strip = make_outline_row(v_strip, base=500, wall=bt.PLASTER | (47 << 8))
        o_strip["roof_stats"] = (6.6, 6.7, 8.5)
        b_strip = make_building_from_outline(
            40, o_strip, hood="Pacific Heights", year_built=1906, era="to-1906",
            use="mixed", units=4, storeys_assessor=1, storeys_measured=3, eave_m=8.9, width_m=14.0,
        )
        enr_strip = bh._enrich_building(b_strip, o_strip)
        self.assertTrue(enr_strip["facts"].get("eave_clamped_from_roof"))
        self.assertAlmostEqual(enr_strip["facts"]["eave_m"], 6.7, places=1)
        self.assertEqual(hp.estimate_floors(enr_strip), 1)

        # 2. Institutional/clinic parcel (`use="unknown"`, `ground="plain"`, `tile_shop=False`, `storeys_assessor=2`,
        #    `eave_m=10.1`, steep `site_relief_m=3.7`) stays 2 storeys and maps to `"lobby"` (never fake `"grocery"`).
        b_clinic = make_building_from_outline(
            41, o_strip, hood="Pacific Heights", year_built=1958, era="1946-1979",
            use="unknown", units=0, storeys_assessor=2, storeys_measured=3, eave_m=10.1, width_m=15.0,
        )
        b_clinic["facts"]["site_relief_m"] = 3.7
        b_clinic["facts"]["registered_naics"] = ["621491"]
        self.assertEqual(hp.estimate_floors(b_clinic), 2)
        self.assertEqual(bh.classify_house_trade("plain", [], ["621491"], "unknown", 2, tile_shop=False), "lobby")
        self.assertEqual(bh.classify_house_trade("plain", [], [], "industry", 1, tile_shop=False), "garages")

        # 3. Recessed hillside setback cliff: when raw DEM at `o = -5` jumps `+1.4 m` above the real sidewalk at
        #    `o = -15`, `sample_lot_ground` snaps front street knots smoothly to sidewalk elevation.
        def cliff_ground(x, z):
            # Building front lies at z = 668800, back goes +z; street sidewalk lies at z <= 668790 (10 cells out).
            slope = 810.0 - 0.05 * (x - 518400.0)
            return slope + 14.0 if z > 668792.0 else slope

        foot, g = bh.sample_lot_ground(
            (518400.0, 668800.0), (1.0, 0.0), (0.0, 1.0), 120.0, 95.0, cliff_ground, streets=("front",),
        )
        # Front knots should smoothly follow the sidewalk slope (~60 -> 0 cm), not jump +140 cm onto the cliff!
        self.assertLessEqual(max(g["front"]) - min(g["front"]), 70)
        self.assertLessEqual(foot, 805)

    def test_blind_fixes_home_service_civic_floors_and_industrial_pins(self):
        # 1. Wide 1929 corner apartment with single home-based salon NAICS 812112, steep relief, and hashed tile wallCi=177:
        #    resolves to 4 storeys (floors=3), lobby (no fake grocery), flat bay (no wide-bay cliff), and wallCi=0 without table.
        v_apt = make_rect_verts(518400, 668800, 352, 169, street_sides=("front", "right"), eave_abs=672)
        o_apt = make_outline_row(v_apt, base=500, wall=bt.PLASTER | (177 << 8))
        b_apt = make_building_from_outline(
            50, o_apt, hood="Outer Richmond", year_built=1929, era="1907-1929",
            use="apartments", units=21, storeys_assessor=3, storeys_measured=5,
            eave_m=17.2, front_rise_m=3.1, site_relief_m=5.0, width_m=35.2,
            registered_naics=["236116", "53", "812112"], place_categories=[],
        )
        lot_apt, reason = bh.fit_lot_rect(b_apt, o_apt)
        self.assertIsNone(reason)
        foot_apt, g_apt = bh.sample_lot_ground(lot_apt["corner"], lot_apt["along"], lot_apt["back"], lot_apt["width_cells"], lot_apt["depth_cells"], lambda x, z: 500.0, streets=lot_apt["streets"])
        rec_apt, meta_apt = bh.map_house_record(b_apt, o_apt, lot_apt, foot_apt, g_apt, mode="priors-only")
        self.assertEqual(rec_apt["trade"], "lobby")
        self.assertEqual(rec_apt["floors"], 3)
        self.assertEqual(rec_apt["wallCi"], 0)
        self.assertEqual(meta_apt["wall_ci_source"], "scheme")
        self.assertEqual((rec_apt["detailFlags"] >> bh.DETAIL_BAY_SHIFT) & 3, bh.BAY_OVERRIDE_BITS["none"])

        # 2. Tall 1947 corner civic hall with stale assessor=1, eave=12.0 m, relief=3.7 m:
        #    promotes cleanly to 3 storeys (floors=2), lobby, and ignores appearance.py dark tile wallCi=11.
        v_civ = make_rect_verts(519000, 668800, 376, 309, street_sides=("front", "left"), eave_abs=620)
        o_civ = make_outline_row(v_civ, base=500, wall=bt.PLASTER | (11 << 8))
        b_civ = make_building_from_outline(
            51, o_civ, hood="Outer Richmond", year_built=1947, era="1946-1979",
            use="civic", units=2, storeys_assessor=1, storeys_measured=3,
            eave_m=12.0, front_rise_m=2.0, site_relief_m=3.7, width_m=37.6,
        )
        lot_civ, reason = bh.fit_lot_rect(b_civ, o_civ)
        self.assertIsNone(reason)
        foot_civ, g_civ = bh.sample_lot_ground(lot_civ["corner"], lot_civ["along"], lot_civ["back"], lot_civ["width_cells"], lot_civ["depth_cells"], lambda x, z: 500.0, streets=lot_civ["streets"])
        rec_civ, meta_civ = bh.map_house_record(b_civ, o_civ, lot_civ, foot_civ, g_civ, mode="priors-only")
        self.assertEqual(rec_civ["trade"], "lobby")
        self.assertEqual(rec_civ["floors"], 2)
        self.assertEqual(rec_civ["wallCi"], 0)
        self.assertEqual(meta_civ["wall_ci_source"], "scheme")

        # 3. Industrial building with noisy map pins (grocery/restaurant) gets garages, never a fictional cafe or grocery.
        v_ind = make_rect_verts(519600, 668800, 300, 180, street_sides=("front",), eave_abs=580)
        o_ind = make_outline_row(v_ind, base=500, wall=bt.CONCRETE | (9 << 8))
        b_ind = make_building_from_outline(
            52, o_ind, hood="Mission", year_built=1950, era="1946-1979",
            use="industry", units=0, storeys_assessor=2, storeys_measured=2,
            eave_m=8.0, width_m=30.0,
            registered_naics=["54", "541700"], place_categories=["grocery", "restaurant"],
        )
        lot_ind, reason = bh.fit_lot_rect(b_ind, o_ind)
        self.assertIsNone(reason)
        foot_ind, g_ind = bh.sample_lot_ground(lot_ind["corner"], lot_ind["along"], lot_ind["back"], lot_ind["width_cells"], lot_ind["depth_cells"], lambda x, z: 500.0, streets=lot_ind["streets"])
        rec_ind, meta_ind = bh.map_house_record(b_ind, o_ind, lot_ind, foot_ind, g_ind, mode="priors-only")
        self.assertEqual(rec_ind["trade"], "garages")
        self.assertEqual(rec_ind["wallCi"], 0)
        self.assertEqual(meta_ind["wall_ci_source"], "scheme")

    def test_full_range_cladding_aware_colour_pools_and_no_hotel_pediments(self):
        # Default core_fraction preserves full empirical range (including dark L<50 and saturated facades).
        self.assertEqual(bh.DEFAULT_COLOUR_CORE_FRACTION, 1.0)
        # Mixed neighbourhood pool containing mint-teal (126, hue=11) + warm terracotta/buff brick colours (25, 36, 46).
        measured = {
            "protected_hoods": [hc.HELD_OUT],
            "by_key": {},
            "by_hood": {"Mission": [126, 126, 126, 147, 25, 36, 46]},
            "citywide": [126, 147, 25, 36, 46, 8],
        }
        # Brick cladding never draws mint-teal (126) or sky-blue (147), while stucco keeps the full empirical pool.
        for key_i in range(1, 30):
            ci_brick, _ = bh.select_measured_wall_ci(key_i, "Mission", measured, cladding="brick")
            self.assertIn(ci_brick, (25, 36, 46, 8))
        stucco_draws = {bh.select_measured_wall_ci(key_i, "Mission", measured, cladding="stucco")[0] for key_i in range(1, 60)}
        self.assertIn(126, stucco_draws)
        self.assertIn(147, stucco_draws)

        # Pre-1930 SF hotels do NOT get invented blind triangular pediments (unlike pre-1930 civic halls).
        v_hot = make_rect_verts(511500, 705900, 157, 200, street_sides=("front",), eave_abs=600)
        o_hot = make_outline_row(v_hot, base=500, wall=bt.PLASTER | (1 << 8))
        b_hot = make_building_from_outline(
            53, o_hot, hood="Mission", year_built=1908, era="1907-1929",
            use="hotel", units=12, storeys_assessor=3, storeys_measured=3,
            eave_m=10.0, width_m=15.7, registered_naics=["721110", "722511"], place_categories=["restaurant"],
        )
        lot_hot, reason = bh.fit_lot_rect(b_hot, o_hot)
        self.assertIsNone(reason)
        foot_hot, g_hot = bh.sample_lot_ground(lot_hot["corner"], lot_hot["along"], lot_hot["back"], lot_hot["width_cells"], lot_hot["depth_cells"], lambda x, z: 500.0, streets=lot_hot["streets"])
        rec_hot, _ = bh.map_house_record(b_hot, o_hot, lot_hot, foot_hot, g_hot, mode="priors-only", measured_colours=measured)
        self.assertNotEqual(rec_hot.get("roofExtra", 0), bh.ROOF_EXTRA_PEDIMENT)
        self.assertIn(rec_hot["wallCi"], (25, 36, 46, 8))

        # Pre-1930 civic hall still keeps its genuine blind pediment.
        v_ch = make_rect_verts(516500, 682100, 150, 200, street_sides=("front",), eave_abs=640)
        o_ch = make_outline_row(v_ch, base=500, wall=bt.PLASTER | (2 << 8))
        b_ch = make_building_from_outline(
            54, o_ch, hood="Tenderloin", year_built=1899, era="to-1906",
            use="civic", units=0, storeys_assessor=4, storeys_measured=4, eave_m=14.0, width_m=15.0,
        )
        lot_ch, reason = bh.fit_lot_rect(b_ch, o_ch)
        self.assertIsNone(reason)
        foot_ch, g_ch = bh.sample_lot_ground(lot_ch["corner"], lot_ch["along"], lot_ch["back"], lot_ch["width_cells"], lot_ch["depth_cells"], lambda x, z: 500.0, streets=lot_ch["streets"])
        rec_ch, _ = bh.map_house_record(b_ch, o_ch, lot_ch, foot_ch, g_ch, mode="priors-only", measured_colours=measured)
        self.assertEqual(rec_ch.get("roofExtra", 0), bh.ROOF_EXTRA_PEDIMENT)

    def test_colour_group_conditioning_separates_tall_lobby_and_res_low_with_holdout_isolation(self):
        self.assertEqual(bh.colour_group_for(7, "plain"), "tall_lobby")
        self.assertEqual(bh.colour_group_for(3, "lobby_portal"), "tall_lobby")
        self.assertEqual(bh.colour_group_for(2, "garage"), "res_low")
        self.assertEqual(bh.colour_group_for(3, "garage_stoop"), "res_low")
        self.assertEqual(bh.colour_group_for(2, "stoop"), "res_low")
        self.assertEqual(bh.colour_group_for(2, "shop"), "other")

        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            col_path = root / "colours.jsonl"
            groups = {}
            lines = []
            # 14 light residential stucco rows (L~82) and 14 dark tall/lobby rows (L~32) outside holdout,
            # plus 14 bright-magenta rows inside protected Portola that must NEVER leak.
            for i in range(14):
                bid_r = f"{0x100 + i:016x}"
                groups[bid_r] = "res_low"
                lines.append(json.dumps({"id": bid_r, "neighbourhood": "Outer Richmond", "body": {"lab": [82.0, 0.0, 4.0], "trust": 1}}))
                bid_t = f"{0x200 + i:016x}"
                groups[bid_t] = "tall_lobby"
                lines.append(json.dumps({"id": bid_t, "neighbourhood": "Nob Hill", "body": {"lab": [32.0, 2.0, 5.0], "trust": 1}}))
                bid_p = f"{0x300 + i:016x}"
                groups[bid_p] = "res_low"
                lines.append(json.dumps({"id": bid_p, "neighbourhood": "Portola", "body": {"lab": [50.0, 60.0, -40.0], "trust": 1}}))
            col_path.write_text("\n".join(lines) + "\n")
            _write_ok_quality(col_path, [json.loads(ln) for ln in lines])

            tbl = bh.load_measured_colours(
                col_path,
                colour_groups_by_key=groups,
                protected_hoods=("Noe Valley", "Portola"),
                min_group_support=12,
                fallback_tones_path=None,
            )
            self.assertNotIn("Portola", tbl["by_hood"])
            self.assertNotIn(("Portola", "res_low"), tbl["by_hood_group"])
            self.assertIn("res_low", tbl["by_group"])
            self.assertIn("tall_lobby", tbl["by_group"])
            # Blind holdout residential house draws from `measured_citywide_group` (`res_low`), never tall/lobby dark!
            ci_res, src_res = bh.select_measured_wall_ci(
                0x999, "Portola", tbl, allow_direct_photo=False, is_protected=True, cladding="stucco", colour_group="res_low"
            )
            ci_tall, src_tall = bh.select_measured_wall_ci(
                0x999, "Portola", tbl, allow_direct_photo=False, is_protected=True, cladding="stucco", colour_group="tall_lobby"
            )
            self.assertEqual(src_res, "measured_citywide_group")
            self.assertEqual(src_tall, "measured_citywide_group")
            pal_lab = bt.engine_palette_lab()
            self.assertGreater(float(pal_lab[ci_res][0]), 70.0)
            self.assertLess(float(pal_lab[ci_tall][0]), 45.0)

    def test_multi_wing_partial_seam_preserves_open_street_and_rejects_skewed_front(self):
        # Wing Bug B: a U-shaped courtyard building whose back bar touches two side arms at its ends
        # must subtract only the touching seam spans and keep its open middle street wall flagged as street.
        x0, z0 = 520000, 668000
        # Outer U opening toward -Z (street at z=z0 along inner courtyard bar z=z0+180 and front ends of arms):
        # Left arm x=[0,80] z=[0,260], right arm x=[320,400] z=[0,260], back bar x=[0,400] z=[180,260].
        u_pts = [
            (x0, z0, 3),               # left arm front street (0..80, z=0) -> OPEN|STREET (3)
            (x0 + 80, z0, 3),          # left arm inner court street (x=80, z=0..180)
            (x0 + 80, z0 + 180, 3),    # middle open courtyard street wall (x=80..320, z=180)
            (x0 + 320, z0 + 180, 3),   # right arm inner court street (x=320, z=180..0)
            (x0 + 320, z0, 3),         # right arm front street (320..400, z=0)
            (x0 + 400, z0, 0),         # right party wall
            (x0 + 400, z0 + 260, 0),   # rear wall
            (x0, z0 + 260, 0),         # left party wall
        ]
        u_verts = [
            [px, pz, st | ((600 & 0xFFFF) << 8) | hc.EAVE | (hc.RING_END if i == len(u_pts) - 1 else 0)]
            for i, (px, pz, st) in enumerate(u_pts)
        ]
        o_u = make_outline_row(u_verts, base=500, wall=bt.PLASTER | (46 << 8))
        b_u = make_building_from_outline(401, o_u, hood="Chinatown", year_built=1925, era="1907-1929", use="apartments", units=24, storeys_assessor=4, storeys_measured=4, eave_m=14.0, width_m=40.0)
        wings_u, why_u = bh.fit_lot_wings(b_u, o_u)
        self.assertIsNotNone(wings_u, f"expected valid U-wing fit, got {why_u}")
        self.assertGreaterEqual(len(wings_u), 3)
        # The wide (~40 m) back bar wing MUST have its open middle courtyard street wall flagged as street (not blank!).
        wide_bar = max(wings_u, key=lambda w: max(w["width_m"], w["depth_m"]))
        self.assertTrue(wide_bar["streets"], f"wide U-bar lost its open street frontage: {wide_bar}")

        # Wing Bug A: a skewed trapezoidal lot whose street wall slices ~35 degrees off the wing axes
        # must be rejected rather than emitting orthogonal sawtooth boxes with blank walls on the street.
        skew_pts = [
            (x0, z0, 3),               # slanted street front edge (~36 deg off vertical!)
            (x0 + 75, z0 + 100, 0),    # bottom wall
            (x0 + 260, z0 + 100, 0),   # right rear wall
            (x0 + 260, z0 + 30, 0),    # step-in rear notch
            (x0 + 140, z0 + 30, 0),
            (x0 + 140, z0, 0),
        ]
        skew_verts = [
            [px, pz, st | ((600 & 0xFFFF) << 8) | hc.EAVE | (hc.RING_END if i == len(skew_pts) - 1 else 0)]
            for i, (px, pz, st) in enumerate(skew_pts)
        ]
        o_sk = make_outline_row(skew_verts, base=500, wall=bt.PLASTER | (46 << 8))
        b_sk = make_building_from_outline(402, o_sk, hood="Portola", year_built=2011, era="1980-on", use="flats", units=2, storeys_assessor=2, storeys_measured=3, eave_m=10.7, width_m=12.6)
        wings_sk, _ = bh.fit_lot_wings(b_sk, o_sk)
        if wings_sk is not None and len(wings_sk) > 1:
            walls_sk = hc.street_walls(skew_verts)
            fronts_sk = hc.fronts_of(walls_sk)
            self.assertTrue(bh._multi_wing_front_ok(wings_sk, walls_sk, fronts_sk))
        else:
            self.assertIsNone(wings_sk)

    def test_arched_lintels_not_overridden_to_tripartite(self):
        # Pre-1930 flat-wall stucco civic buildings with arched lintels must keep narrow rhythmic arched sashes
        # instead of being coin-flipped into wide tripartite window boxes.
        o = make_outline_row(make_rect_verts(520000, 668000, 110, 240, street_sides=("front",), eave_abs=605), base=500, wall=bt.PLASTER | (46 << 8))
        for key in (410, 411, 412, 413):
            b = make_building_from_outline(
                key, o, hood="South of Market", year_built=1906, era="to-1906",
                use="civic", units=0, storeys_assessor=2, storeys_measured=2, eave_m=10.5, width_m=11.0,
            )
            lot, why = bh.fit_lot_rect(b, o)
            self.assertIsNone(why)
            foot, ground = bh.sample_lot_ground(lot["corner"], lot["along"], lot["back"], lot["width_cells"], lot["depth_cells"], lambda x, z: 500.0, streets=lot["streets"])
            rec, _ = bh.map_house_record(b, o, lot, foot, ground, mode="priors-only")
            self.assertTrue(rec.get("ornament", 0) & bh.ORN_ARCHED_LINTELS)
            self.assertNotEqual(rec.get("winExtra"), "tripartite")

    def test_colour_draw_stays_stable_when_cladding_changes_between_compatible_finishes(self):
        # Changing cladding between compatible finishes (e.g. concrete -> stucco) must NEVER redraw a colour
        # that is already valid for both claddings just because the filtered pool has a different length.
        # Pool contains 10 neutral creams/greys (valid for concrete & stucco) + 3 vivid blues (stucco-only).
        pool = [3, 4, 46, 37, 47, 5, 46, 3, 4, 37, 157, 167, 177]
        tbl = {"by_key": {}, "by_hood": {}, "by_hood_group": {}, "by_group": {"other": pool}, "citywide": pool}
        stable_hits = 0
        for key in range(100, 140):
            ci_stucco, _ = bh.select_measured_wall_ci(key, "Portola", tbl, is_protected=True, cladding="stucco", colour_group="other")
            ci_conc, _ = bh.select_measured_wall_ci(key, "Portola", tbl, is_protected=True, cladding="concrete", colour_group="other")
            if bh._colour_allowed_for_cladding(ci_stucco, "concrete"):
                self.assertEqual(ci_stucco, ci_conc, f"compatible colour {ci_stucco} changed to {ci_conc} on cladding swap")
                stable_hits += 1
        self.assertGreater(stable_hits, 20)
        # Non-residential industrial garages belong to `other`, never residential pastel `res_low`.
        self.assertEqual(bh.colour_group_for(1, "garage", use="industry"), "other")
        self.assertEqual(bh.colour_group_for(2, "garage", use="house"), "res_low")

    def test_colour_draw_stays_stable_when_colour_group_changes_for_plausible_colours(self):
        # Moving a building between overlapping colour groups (`res_low` <-> `other`) via maximal coupling
        # must keep any colour that is equally/more common in both groups (avoiding 95% modulo scrambles).
        common = [1, 3, 4, 36, 37, 46]
        res_low = common * 4 + [146, 156]
        other = common * 4 + [44, 164]
        city = res_low + other
        tbl = {
            "by_key": {},
            "by_hood": {},
            "by_hood_group": {},
            "by_group": {"res_low": res_low, "other": other},
            "citywide": city,
        }
        unchanged = 0
        common_kept = 0
        common_total = 0
        for key in range(1000, 1200):
            c_res, _ = bh.select_measured_wall_ci(key, "Portola", tbl, is_protected=True, cladding="stucco", colour_group="res_low")
            c_oth, _ = bh.select_measured_wall_ci(key, "Portola", tbl, is_protected=True, cladding="stucco", colour_group="other")
            if c_res == c_oth:
                unchanged += 1
            if c_res in common:
                common_total += 1
                if c_res == c_oth:
                    common_kept += 1
        # Every shared colour present at equal density in both groups must stay 100% invariant.
        self.assertGreater(common_total, 120)
        self.assertEqual(common_kept, common_total)
        self.assertGreater(unchanged, 160)

    def test_era_cladding_dark_sash_flags_and_hse1_height_limit(self):
        o = make_outline_row(make_rect_verts(520000, 668000, 120, 200, street_sides=("front",), eave_abs=600), base=500, wall=bt.PLASTER | (46 << 8))
        # Concrete 2f industrial must carry ORN2_DARK_SASH; clapboard must stay light; 1980-on stucco is majority dark.
        b_conc = make_building_from_outline(501, o, hood="Pacific Heights", year_built=1965, era="1946-1979", use="industry", units=0, storeys_assessor=2, storeys_measured=2, eave_m=9.0, width_m=12.0)
        lot_c, _ = bh.fit_lot_rect(b_conc, o)
        foot_c, grd_c = bh.sample_lot_ground(lot_c["corner"], lot_c["along"], lot_c["back"], lot_c["width_cells"], lot_c["depth_cells"], lambda x, z: 500.0, streets=lot_c["streets"])
        rec_c, _ = bh.map_house_record(b_conc, o, lot_c, foot_c, grd_c, mode="priors-only")
        self.assertTrue(rec_c.get("ornament2", 0) & bh.ORN2_DARK_SASH)

        b_wood = make_building_from_outline(502, o, hood="Mission", year_built=1902, era="to-1906", use="flats", units=2, storeys_assessor=3, storeys_measured=3, eave_m=10.0, width_m=8.0)
        lot_w, _ = bh.fit_lot_rect(b_wood, o)
        foot_w, grd_w = bh.sample_lot_ground(lot_w["corner"], lot_w["along"], lot_w["back"], lot_w["width_cells"], lot_w["depth_cells"], lambda x, z: 500.0, streets=lot_w["streets"])
        rec_w, _ = bh.map_house_record(b_wood, o, lot_w, foot_w, grd_w, mode="priors-only")
        self.assertFalse(rec_w.get("ornament2", 0) & bh.ORN2_DARK_SASH)

        dark_80s = 0
        for k in range(600, 640):
            o8 = make_outline_row(make_rect_verts(520000 + k * 200, 668000, 80, 180, street_sides=("front",), eave_abs=600), base=500, wall=bt.PLASTER | (46 << 8))
            b80 = make_building_from_outline(k, o8, hood="Outer Richmond", year_built=1988, era="1980-on", use="flats", units=2, storeys_assessor=3, storeys_measured=3, eave_m=10.0, width_m=8.0)
            lot8, _ = bh.fit_lot_rect(b80, o8)
            f8, g8 = bh.sample_lot_ground(lot8["corner"], lot8["along"], lot8["back"], lot8["width_cells"], lot8["depth_cells"], lambda x, z: 500.0, streets=lot8["streets"])
            r8, _ = bh.map_house_record(b80, o8, lot8, f8, g8, mode="priors-only")
            if r8.get("ornament2", 0) & bh.ORN2_DARK_SASH:
                dark_80s += 1
        self.assertGreater(dark_80s, 20)
        self.assertLess(dark_80s, 36)

        # Encoded HSE1 eave_2dm limit (`MAX_EAVE_M = 51.0 m`): 50.8 m fits, 51.4 m skips as `too_tall`.
        self.assertEqual(bh.MAX_EAVE_CELLS, 510)
        o_ok = make_outline_row(make_rect_verts(520000, 668000, 160, 220, street_sides=("front",), eave_abs=1008), base=500, wall=bt.PLASTER | (46 << 8))
        o_tall = make_outline_row(make_rect_verts(520500, 668000, 160, 220, street_sides=("front",), eave_abs=1014), base=500, wall=bt.PLASTER | (46 << 8))
        b_ok = make_building_from_outline(701, o_ok, hood="Chinatown", year_built=1925, era="1907-1929", use="apartments", units=40, storeys_assessor=10, storeys_measured=10, eave_m=50.8, width_m=16.0)
        b_tall = make_building_from_outline(702, o_tall, hood="Chinatown", year_built=1965, era="1946-1979", use="apartments", units=120, storeys_assessor=20, storeys_measured=20, eave_m=51.4, width_m=16.0)
        census_stub = {"splits": {"test_tall": {"buildings": [b_ok, b_tall]}}}
        outlines_map = {hp.key_of(b_ok["id"]): o_ok, hp.key_of(b_tall["id"]): o_tall}
        recs, _raw, summary = bh.bake_houses(
            census_stub,
            outlines_map,
            lambda x, z: 500.0,
            splits=("test_tall",),
            mode="priors-only",
        )
        self.assertEqual([r["id"] for r in recs], [b_ok["id"]])
        self.assertEqual(summary["counts"]["skipped_reasons"].get("too_tall"), 1)
        self.assertEqual(summary["skipped_by_id"].get(hp.key_of(b_tall["id"])), "too_tall")

    def test_maximal_coupling_preserves_exact_target_marginals(self):
        # Independent `excess_u` in `_draw_from_pool_stable` prevents q-reuse bias when rejections occur at high
        # quantiles of `base_pool` (which previously inflated rare dark/teal excess entries by >2x).
        from collections import Counter

        base_pool = [1] * 60 + [2] * 25 + [36] * 10 + [145] * 1 + [12] * 4
        target_pool = [1] * 10 + [2] * 20 + [36] * 50 + [145] * 2 + [12] * 18
        table = {"by_key": {}, "by_hood": {}, "by_hood_group": {}, "by_group": {"g": target_pool}, "citywide": base_pool}
        counts = Counter()
        n = 10000
        for i in range(n):
            ci, _ = bh.select_measured_wall_ci(0x900000 + i, "Mission", table, is_protected=True, colour_group="g")
            counts[ci] += 1
        # Empirical frequencies across all 5 entries must track target_pool probabilities closely (max abs err < 1.5%),
        # and rare excess entry `145` (want=2.0%) must stay within 0.5% (q-reuse inflated it >2x).
        for ci, cnt in Counter(target_pool).items():
            want = cnt / len(target_pool)
            got = counts[ci] / n
            tol = 0.006 if want < 0.05 else 0.018
            self.assertAlmostEqual(got, want, delta=tol, msg=f"ci={ci}: got={got:.4f} want={want:.4f}")

    def test_round4_corner_front_flip_rotates_box_and_keeps_counterexamples(self):
        # 20.9 m long street wall + 8.3 m short street end (`front` + `right`): narrow corner flats must flip
        # so the 8.3 m end becomes FRONT (`width_m ~ 8.3`, `depth_m ~ 20.9`), bays unlock, and long side gets windows.
        o_narrow = make_outline_row(
            make_rect_verts(520000, 668000, 209, 83, street_sides=("front", "right"), eave_abs=629),
            base=500,
            wall=bt.PLASTER | (46 << 8),
        )
        b_flats = make_building_from_outline(
            901, o_narrow, hood="Nob Hill", year_built=1905, era="to-1906",
            use="flats", units=3, storeys_assessor=3, storeys_measured=3, eave_m=12.9, width_m=20.9,
        )
        lot_f, why_f = bh.fit_lot_rect(b_flats, o_narrow)
        self.assertIsNone(why_f)
        self.assertTrue(lot_f.get("front_flipped"))
        self.assertAlmostEqual(lot_f["width_m"], 8.3, delta=0.3)
        self.assertAlmostEqual(lot_f["depth_m"], 20.9, delta=0.3)
        self.assertIn("front", lot_f["streets"])
        self.assertTrue("left" in lot_f["streets"] or "right" in lot_f["streets"])
        foot_f, grd_f = bh.sample_lot_ground(lot_f["corner"], lot_f["along"], lot_f["back"], lot_f["width_cells"], lot_f["depth_cells"], lambda x, z: 500.0, streets=lot_f["streets"])
        rec_f, _ = bh.map_house_record(b_flats, o_narrow, lot_f, foot_f, grd_f, mode="priors-only")
        self.assertIn(rec_f.get("sideGround"), ("windows", "garages"))

        # Counter-example 1: broadside house 27.5 x 10.8 m (like bfc26edd) MUST NOT flip.
        o_broad = make_outline_row(
            make_rect_verts(520500, 668000, 275, 108, street_sides=("front", "right"), eave_abs=613),
            base=500,
            wall=bt.PLASTER | (46 << 8),
        )
        b_broad = make_building_from_outline(
            902, o_broad, hood="McLaren Park", year_built=1965, era="1946-1979",
            use="house", units=1, storeys_assessor=2, storeys_measured=2, eave_m=11.3, width_m=27.5,
        )
        lot_b, why_b = bh.fit_lot_rect(b_broad, o_broad)
        self.assertIsNone(why_b)
        self.assertFalse(lot_b.get("front_flipped", False))
        self.assertAlmostEqual(lot_b["width_m"], 27.5, delta=0.3)

        # Counter-example 2: apartments 20.9 x 8.3 m MUST NOT flip.
        b_apt = make_building_from_outline(
            903, o_narrow, hood="Outer Mission", year_built=1960, era="1946-1979",
            use="apartments", units=8, storeys_assessor=3, storeys_measured=3, eave_m=10.0, width_m=20.9,
        )
        lot_a, why_a = bh.fit_lot_rect(b_apt, o_narrow)
        self.assertIsNone(why_a)
        self.assertFalse(lot_a.get("front_flipped", False))
        self.assertAlmostEqual(lot_a["width_m"], 20.9, delta=0.3)

        # Explicit `ground="plain"` or 1-storey `"inherit"` on uncorroborated `shops` with empty places & NAICS
        # must NOT be overridden back to `"grocery"` by the legacy `tile_shop=True` flag on the survey tile.
        self.assertEqual(
            bh.classify_house_trade("plain", [], [], "shops", 3, tile_shop=True),
            "lobby",
        )
        self.assertEqual(
            bh.classify_house_trade("inherit", [], [], "shops", 1, tile_shop=True),
            "garages",
        )

    def test_round4_pack_wing_completeness_base_id_merge_and_roof_access(self):
        # 1. Multi-wing building without `wingSeams` on its primary record (like bdcb7e92):
        #    dropping `_w1` MUST fail `validate_pack_completeness` (both via `wingCount` AND vs source bake
        #    even when `wingCount` is stripped!), AND MUST fail Node `houses.mjs` `encodeHouses`.
        o_l = make_outline_row([
            [521000, 668000, 3], [521200, 668000, 0], [521200, 668090, 0],
            [521100, 668090, 0], [521100, 668200, 0], [521000, 668200, hc.RING_END],
        ], base=500, wall=bt.PLASTER | (46 << 8))
        b_l = make_building_from_outline(
            910, o_l, hood="Western Addition", year_built=1928, era="1907-1929",
            use="apartments", units=12, storeys_assessor=3, storeys_measured=3, eave_m=10.5, width_m=20.0,
        )
        o_house = make_outline_row(
            make_rect_verts(521500, 668000, 80, 150, street_sides=("front", "left"), eave_abs=596),
            base=500, wall=bt.PLASTER | (46 << 8),
        )
        b_house3 = make_building_from_outline(
            911, o_house, hood="McLaren Park", year_built=1962, era="1946-1979",
            use="house", units=1, storeys_assessor=3, storeys_measured=3, eave_m=9.6, width_m=8.0,
        )
        b_flats2 = make_building_from_outline(
            912, make_outline_row(make_rect_verts(521700, 668000, 80, 150, street_sides=("front",), eave_abs=572), base=500, wall=bt.PLASTER | (46 << 8)),
            hood="Nob Hill", year_built=1915, era="1907-1929",
            use="flats", units=2, storeys_assessor=2, storeys_measured=2, eave_m=7.2, width_m=8.0,
        )
        b_tall4 = make_building_from_outline(
            913, make_outline_row(make_rect_verts(521900, 668000, 80, 150, street_sides=("front",), eave_abs=630), base=500, wall=bt.PLASTER | (46 << 8)),
            hood="Nob Hill", year_built=1960, era="1946-1979",
            use="flats", units=4, storeys_assessor=4, storeys_measured=4, eave_m=13.0, width_m=8.0,
        )
        o_map = {
            hp.key_of(b_l["id"]): o_l,
            hp.key_of(b_house3["id"]): o_house,
            hp.key_of(b_flats2["id"]): make_outline_row(make_rect_verts(521700, 668000, 80, 150, street_sides=("front",), eave_abs=572), base=500, wall=bt.PLASTER | (46 << 8)),
            hp.key_of(b_tall4["id"]): make_outline_row(make_rect_verts(521900, 668000, 80, 150, street_sides=("front",), eave_abs=630), base=500, wall=bt.PLASTER | (46 << 8)),
        }
        census_stub = {"splits": {"s": {"buildings": [b_l, b_house3, b_flats2, b_tall4]}}}
        recs, raw_hse1, _ = bh.bake_houses(census_stub, o_map, lambda x, z: 500.0, splits=("s",), mode="priors-only")

        by_base = {}
        for r in recs:
            by_base.setdefault(bh.base_house_id(r["id"]), []).append(r)

        # Multi-wing building carries `wingCount` on every wing record.
        l_wings = by_base[b_l["id"]]
        self.assertGreaterEqual(len(l_wings), 2)
        for w in l_wings:
            self.assertEqual(w.get("wingCount"), len(l_wings))

        # Merging by base ID retains EVERY sibling wing!
        merged = bh.merge_house_packs([recs], target_ids=[b_l["id"], b_house3["id"]])
        self.assertEqual(len([r for r in merged if bh.base_house_id(r["id"]) == b_l["id"]]), len(l_wings))

        # Dropping `_w1` fails completeness check (with wingCount AND even with wingCount + wingSeams stripped vs source!).
        broken_with_wc = [r for r in merged if r["id"] != f"{b_l['id']}_w1"]
        with self.assertRaises(ValueError):
            bh.validate_pack_completeness(broken_with_wc)

        stripped_primary = dict(l_wings[0])
        stripped_primary.pop("wingCount", None)
        stripped_primary.pop("wingSeams", None)
        with self.assertRaises(ValueError):
            bh.validate_pack_completeness([stripped_primary], source_packs=[recs])

        # Node `houses.mjs` `encodeHouses` also rejects the incomplete wing pack AND matches Python HSX2 bytes on valid pack!
        with tempfile.TemporaryDirectory() as folder:
            valid_p = Path(folder) / "valid.json"
            broken_p = Path(folder) / "broken.json"
            valid_p.write_text(json.dumps(recs))
            broken_p.write_text(json.dumps(broken_with_wc))
            ok_script = (
                "import { encodeHouses, readHouses } from './engine/sf/houses.mjs';"
                f"process.stdout.write(encodeHouses(readHouses({json.dumps(str(valid_p))})).toString('hex'));"
            )
            ok_res = subprocess.run(["node", "--input-type=module", "-e", ok_script], cwd=REPO, check=True, capture_output=True, text=True)
            self.assertEqual(bytes.fromhex(ok_res.stdout), raw_hse1)

            bad_script = (
                "import { encodeHouses, readHouses } from './engine/sf/houses.mjs';"
                f"encodeHouses(readHouses({json.dumps(str(broken_p))}));"
            )
            bad_res = subprocess.run(["node", "--input-type=module", "-e", bad_script], cwd=REPO, capture_output=True, text=True)
            self.assertNotEqual(bad_res.returncode, 0, "Node encodeHouses must reject missing wing")
            self.assertIn("incomplete multi-wing", bad_res.stderr)

        # 2. Roof access hatch applies to all 1-3 storey primary buildings (Round 6J), NOT 4+ storey buildings.
        self.assertEqual(by_base[b_house3["id"]][0].get("roofAccess"), "hatch")
        self.assertEqual(by_base[b_flats2["id"]][0].get("roofAccess"), "hatch")
        self.assertNotIn("roofAccess", by_base[b_tall4["id"]][0])
        self.assertEqual(by_base[b_l["id"]][0].get("roofAccess"), "hatch")
        decoded = bh.decode_hse1_bytes(raw_hse1)
        by_dec_id = {d["id"]: d for d in decoded}
        self.assertEqual(by_dec_id[b_house3["id"]]["roofAccess"], bh.ROOF_ACCESS_CODES["hatch"])
        self.assertEqual(by_dec_id[b_tall4["id"]]["roofAccess"], bh.ROOF_ACCESS_CODES["auto"])

    def test_round5a_outline_bay_detection_wall_snap_both_directions_and_hsb1_parity(self):
        # 1. 4-canted-bay apartment footprint (bec31687 shape): bays project 1.15 m past the recessed wall.
        #    Must detect all 4 canted bays, snap main wall plane back by ~1.15 m, and override StuccoApartment prior `none`.
        x0, z0 = 522000, 668000
        st_f = hc.STREET | (620 << 2)
        canted_verts = [
            [x0, z0 + 11, st_f],
            [x0 + 15, z0 + 11, st_f],
            [x0 + 28, z0, st_f], [x0 + 39, z0, st_f], [x0 + 51, z0 + 11, st_f],
            [x0 + 66, z0 + 11, st_f],
            [x0 + 80, z0, st_f], [x0 + 91, z0, st_f], [x0 + 104, z0 + 11, st_f],
            [x0 + 116, z0 + 11, st_f],
            [x0 + 129, z0, st_f], [x0 + 139, z0, st_f], [x0 + 151, z0 + 11, st_f],
            [x0 + 168, z0 + 11, st_f],
            [x0 + 181, z0, st_f], [x0 + 194, z0, st_f], [x0 + 204, z0 + 11, st_f],
            [x0 + 210, z0 + 11, 0],
            [x0 + 210, z0 + 150, 0],
            [x0, z0 + 150, hc.RING_END],
        ]
        o_bec = make_outline_row(canted_verts, base=500, wall=bt.PLASTER | (46 << 8))
        b_bec = make_building_from_outline(
            950, o_bec, hood="Russian Hill", year_built=1935, era="1930-1945",
            use="apartments", units=12, storeys_assessor=3, storeys_measured=4, eave_m=12.0, width_m=21.0,
        )

        # 2. Flush-left square bay on a 1955 ModernFlat (b4df669b shape): must detect 1 square bay on left half!
        sq_x = 522400
        sq_verts = [
            [sq_x, z0, st_f], [sq_x + 38, z0, st_f], [sq_x + 38, z0 + 9, st_f],
            [sq_x + 80, z0 + 9, 0], [sq_x + 80, z0 + 150, 0], [sq_x, z0 + 150, hc.RING_END],
        ]
        o_sq = make_outline_row(sq_verts, base=500, wall=bt.PLASTER | (46 << 8))
        b_sq = make_building_from_outline(
            951, o_sq, hood="Lincoln Park", year_built=1955, era="1946-1979",
            use="flats", units=2, storeys_assessor=3, storeys_measured=3, eave_m=9.5, width_m=8.0,
        )

        # 3. Straight slanted wall (1.5 deg skew, bf78be8d) + shallow 0.20 m jog (bf0ca69a): MUST stay flat (0 bays),
        #    AND smooth to-1906 Victorian/Edwardian must beat its prior `canted` -> `none` (both directions!).
        sl_x = 522700
        slant_verts = [
            [sl_x, z0 + 3, st_f], [sl_x + 200, z0, st_f],
            [sl_x + 200, z0 + 160, 0], [sl_x, z0 + 160, hc.RING_END],
        ]
        o_slant = make_outline_row(slant_verts, base=500, wall=bt.BRICK | (26 << 8))
        b_slant = make_building_from_outline(
            952, o_slant, hood="Chinatown", year_built=1915, era="1907-1929",
            use="mixed", units=8, storeys_assessor=3, storeys_measured=3, eave_m=11.0, width_m=20.0,
        )
        sm_x = 523000
        o_smooth_vic = make_outline_row(
            make_rect_verts(sm_x, z0, 80, 150, street_sides=("front",), eave_abs=600),
            base=500, wall=bt.WOOD | (46 << 8),
        )
        b_smooth_vic = make_building_from_outline(
            953, o_smooth_vic, hood="Mission", year_built=1900, era="to-1906",
            use="flats", units=2, storeys_assessor=3, storeys_measured=3, eave_m=10.0, width_m=8.0,
        )

        census_stub = {"splits": {"s": {"buildings": [b_bec, b_sq, b_slant, b_smooth_vic]}}}
        o_map = {
            hp.key_of(b_bec["id"]): o_bec,
            hp.key_of(b_sq["id"]): o_sq,
            hp.key_of(b_slant["id"]): o_slant,
            hp.key_of(b_smooth_vic["id"]): o_smooth_vic,
        }
        recs, raw_hse1, _ = bh.bake_houses(census_stub, o_map, lambda x, z: 500.0, splits=("s",), mode="priors-only")
        by_id = {r["id"]: r for r in recs}

        # Check 4 canted bays + wall plane snapped inward to ~z0+11 (not stuck at bay tips z0!).
        r_bec = by_id[b_bec["id"]]
        self.assertEqual(r_bec["style"], "StuccoApartment")
        self.assertEqual(len(r_bec.get("bays", [])), 4)
        self.assertTrue(all(b["shape"] == "canted" and b["side"] == "front" for b in r_bec["bays"]))
        self.assertGreaterEqual(r_bec["corner"][1], z0 + 8.0, "main wall must snap back behind projecting bay tips")
        self.assertEqual((r_bec["detailFlags"] >> bh.DETAIL_BAY_SHIFT) & 3, bh.BAY_OVERRIDE_BITS["canted"])

        # Check 1 flush-left square bay on ModernFlat.
        r_sq = by_id[b_sq["id"]]
        self.assertEqual(len(r_sq.get("bays", [])), 1)
        self.assertEqual(r_sq["bays"][0]["shape"], "square")
        self.assertLess(r_sq["bays"][0]["at"], 30.0)
        self.assertEqual((r_sq["detailFlags"] >> bh.DETAIL_BAY_SHIFT) & 3, bh.BAY_OVERRIDE_BITS["square"])

        # Check slanted wall stays flat AND smooth to-1906 flat beats learned prior -> `none`.
        r_sl = by_id[b_slant["id"]]
        self.assertNotIn("bays", r_sl)
        self.assertEqual((r_sl["detailFlags"] >> bh.DETAIL_BAY_SHIFT) & 3, bh.BAY_OVERRIDE_BITS["none"])
        r_vic = by_id[b_smooth_vic["id"]]
        self.assertNotIn("bays", r_vic)
        self.assertEqual((r_vic["detailFlags"] >> bh.DETAIL_BAY_SHIFT) & 3, bh.BAY_OVERRIDE_BITS["none"])

        # Check Python HSB1 roundtrip AND exact Python <-> Node `houses.mjs` byte-for-byte parity!
        decoded = bh.decode_hse1_bytes(raw_hse1)
        dec_by_id = {d["id"]: d for d in decoded}
        self.assertEqual(len(dec_by_id[b_bec["id"]].get("bays", [])), 4)
        self.assertEqual(dec_by_id[b_sq["id"]]["bays"][0]["shape"], "square")
        self.assertNotIn("bays", dec_by_id[b_slant["id"]])

        with tempfile.TemporaryDirectory() as folder:
            p = Path(folder) / "r5a.json"
            p.write_text(json.dumps(recs))
            js_script = (
                "import { encodeHouses, readHouses } from './engine/sf/houses.mjs';"
                f"process.stdout.write(encodeHouses(readHouses({json.dumps(str(p))})).toString('hex'));"
            )
            res = subprocess.run(["node", "--input-type=module", "-e", js_script], cwd=REPO, check=True, capture_output=True, text=True)
            self.assertEqual(bytes.fromhex(res.stdout), raw_hse1, "Python and Node HSB1 wire bytes must match bit-for-bit")

    def test_round5b_one_storey_shop_roof_units_and_hsx2_parity(self):
        # 1. Pre-1930 1-storey shops predict `roofEdge="flat"` with no heavy bracketed cornice (`ORN2_BRACKET`).
        # 2. Distinct trading NAICS + long-row units drive whole-front `shopUnits` (filtering 53*/65*/00*), while
        #    multi-storey shops keep `shopUnits` omitted (0) so existing podiums stay unchanged.
        z0 = 669200
        v_narrow = make_rect_verts(518200, z0, 82, 240, street_sides=("front",), eave_abs=554)
        o_narrow = make_outline_row(v_narrow, base=500, wall=bt.PLASTER | (146 << 8))
        b_single = make_building_from_outline(
            960, o_narrow, hood="Bernal Heights", year_built=1955, era="1946-1979",
            use="shops", units=None, storeys_assessor=1, storeys_measured=1, eave_m=5.4, width_m=8.2,
            registered_naics=["722515", "531120"], place_categories=["cafe"],
        )
        v_twin = make_rect_verts(518400, z0, 99, 180, street_sides=("front",), eave_abs=558)
        o_twin = make_outline_row(v_twin, base=500, wall=bt.PLASTER | (44 << 8))
        b_twin = make_building_from_outline(
            961, o_twin, hood="Russian Hill", year_built=1915, era="1907-1929",
            use="shops", units=None, storeys_assessor=1, storeys_measured=1, eave_m=5.8, width_m=9.9,
            registered_naics=["6519", "7699", "812111"], place_categories=["shop"],
        )
        v_strip = make_rect_verts(518700, z0, 420, 127, street_sides=("front", "left"), eave_abs=574)
        o_strip = make_outline_row(v_strip, base=500, wall=bt.PLASTER | (136 << 8))
        b_strip = make_building_from_outline(
            962, o_strip, hood="Mission Bay", year_built=1990, era="1980-on",
            use="mixed", units=7, storeys_assessor=1, storeys_measured=1, eave_m=7.4, width_m=42.0,
            registered_naics=["451120", "72251", "722513"], place_categories=["restaurant"],
        )
        v_multi = make_rect_verts(519300, z0, 150, 180, street_sides=("front",), eave_abs=610)
        o_multi = make_outline_row(v_multi, base=500, wall=bt.PLASTER | (46 << 8))
        b_multi = make_building_from_outline(
            963, o_multi, hood="Portola", year_built=1920, era="1907-1929",
            use="mixed", units=4, storeys_assessor=3, storeys_measured=3, eave_m=11.0, width_m=15.0,
            registered_naics=["445110", "722511"], place_categories=["grocery"],
        )
        for bx in (b_single, b_twin, b_strip, b_multi):
            bx["tile_shop"] = True
        self.assertEqual(hp.predict_prior(b_twin)["rules"]["roofEdge"], "flat")
        self.assertNotIn("bracket", hp.predict_prior(b_twin)["rules"]["sockets"])
        self.assertEqual(hp.predict_prior(b_multi)["rules"]["roofEdge"], "cornice")

        census_stub = {"splits": {"s": {"buildings": [b_single, b_twin, b_strip, b_multi]}}}
        o_map = {
            hp.key_of(b_single["id"]): o_narrow,
            hp.key_of(b_twin["id"]): o_twin,
            hp.key_of(b_strip["id"]): o_strip,
            hp.key_of(b_multi["id"]): o_multi,
        }
        recs, raw_hse1, _ = bh.bake_houses(census_stub, o_map, lambda x, z: 500.0, splits=("s",), mode="priors-only")
        by_id = {r["id"]: r for r in recs}

        self.assertEqual(by_id[b_single["id"]].get("shopUnits"), 1)
        self.assertEqual(by_id[b_twin["id"]].get("shopUnits"), 2)
        self.assertEqual(by_id[b_twin["id"]].get("ornament2", 0) & bh.ORN2_BRACKET, 0)
        self.assertEqual(by_id[b_strip["id"]].get("shopUnits"), 7)
        self.assertNotIn("shopUnits", by_id[b_multi["id"]])

        decoded = bh.decode_hse1_bytes(raw_hse1)
        dec_by_id = {d["id"]: d for d in decoded}
        self.assertEqual(dec_by_id[b_strip["id"]].get("shopUnits"), 7)
        self.assertEqual(dec_by_id[b_twin["id"]].get("shopUnits"), 2)

        with tempfile.TemporaryDirectory() as folder:
            p = Path(folder) / "r5b.json"
            p.write_text(json.dumps(recs))
            js_script = (
                "import { encodeHouses, readHouses } from './engine/sf/houses.mjs';"
                f"process.stdout.write(encodeHouses(readHouses({json.dumps(str(p))})).toString('hex'));"
            )
            res = subprocess.run(["node", "--input-type=module", "-e", js_script], cwd=REPO, check=True, capture_output=True, text=True)
            self.assertEqual(bytes.fromhex(res.stdout), raw_hse1, "Python and Node HSX2 shopUnits bytes must match bit-for-bit")

    def test_round5b_shop_units_place_category_cap_and_zero_or_one_uncapped(self):
        # Wide >=20 m, units>=4 single-storey strips cap unit splits by distinct place categories when >=2 exist
        # (keeping trading NAICS count as floor), while 0 or 1 place category preserves today's uncapped unit count.
        z0 = 669500
        v_cap = make_rect_verts(518200, z0, 470, 140, street_sides=("front",), eave_abs=564)
        o_cap = make_outline_row(v_cap, base=500, wall=bt.PLASTER | (136 << 8))
        b_cap = make_building_from_outline(
            964, o_cap, hood="Russian Hill", year_built=1925, era="1907-1929",
            use="shops", units=8, storeys_assessor=1, storeys_measured=1, eave_m=6.4, width_m=47.0,
            registered_naics=["722511"], place_categories=["bar", "ice_cream", "pizza", "restaurant"],
        )
        v_floor = make_rect_verts(518800, z0, 470, 140, street_sides=("front",), eave_abs=564)
        o_floor = make_outline_row(v_floor, base=500, wall=bt.PLASTER | (136 << 8))
        b_floor = make_building_from_outline(
            965, o_floor, hood="Russian Hill", year_built=1925, era="1907-1929",
            use="shops", units=8, storeys_assessor=1, storeys_measured=1, eave_m=6.4, width_m=47.0,
            registered_naics=["722511", "722513", "445110", "445291", "812111"],
            place_categories=["bar", "restaurant"],
        )
        v_zero = make_rect_verts(519400, z0, 420, 140, street_sides=("front",), eave_abs=564)
        o_zero = make_outline_row(v_zero, base=500, wall=bt.PLASTER | (136 << 8))
        b_zero = make_building_from_outline(
            966, o_zero, hood="Mission Bay", year_built=1990, era="1980-on",
            use="shops", units=7, storeys_assessor=1, storeys_measured=1, eave_m=6.4, width_m=42.0,
            registered_naics=["722511"], place_categories=[],
        )
        for bx in (b_cap, b_floor, b_zero):
            bx["tile_shop"] = True
        census_stub = {"splits": {"s": {"buildings": [b_cap, b_floor, b_zero]}}}
        o_map = {
            hp.key_of(b_cap["id"]): o_cap,
            hp.key_of(b_floor["id"]): o_floor,
            hp.key_of(b_zero["id"]): o_zero,
        }
        recs, _, _ = bh.bake_houses(census_stub, o_map, lambda x, z: 500.0, splits=("s",), mode="priors-only")
        by_id = {r["id"]: r for r in recs}
        self.assertEqual(by_id[b_cap["id"]].get("shopUnits"), 4, ">=2 distinct place categories caps unit split to 4")
        self.assertEqual(by_id[b_floor["id"]].get("shopUnits"), 5, "distinct trading NAICS floor (5) still beats 2-category cap")
        self.assertEqual(by_id[b_zero["id"]].get("shopUnits"), 7, "0 place categories keeps uncapped unit split (7)")

    def test_round5c_bake_houses_uses_front_street_height_on_hidden_rear_drop(self):
        # Sloped lot whose rear sits 5.0 m below the front street: `bake_houses` passes physical `street_eave_min_m`
        # into `estimate_floors`, yielding 3 total storeys (`floors=2`) instead of 4 (`floors=3`).
        z0 = 670000
        v_slope = make_rect_verts(520200, z0, 80, 200, street_sides=("front",), eave_abs=639)
        o_slope = make_outline_row(v_slope, base=500, wall=bt.PLASTER | (46 << 8))
        b_slope = make_building_from_outline(
            967, o_slope, hood="Outer Mission", year_built=None, era="unknown",
            use="mixed", units=3, storeys_assessor=None, storeys_measured=4, eave_m=13.9, width_m=8.0,
            registered_naics=["445110"], place_categories=["grocery"],
        )
        b_slope["facts"]["year_status"] = "missing"
        b_slope["facts"]["site_relief_m"] = 5.3
        b_slope["tile_shop"] = True

        # Front wall at z = z0 (high street = 550 cells), rear wall at z = z0 + 200 (low yard = 500 cells).
        def hillside_ground(x, z):
            t = max(0.0, min(1.0, (z - z0) / 200.0))
            return 550.0 - 50.0 * t

        census_stub = {"splits": {"s": {"buildings": [b_slope]}}}
        o_map = {hp.key_of(b_slope["id"]): o_slope}
        recs, _, _ = bh.bake_houses(census_stub, o_map, hillside_ground, splits=("s",), mode="priors-only")
        self.assertEqual(len(recs), 1)
        self.assertEqual(recs[0]["floors"], 2, "hidden 5 m rear drop must bake 3 total storeys (floors=2), not 4")

        # Sloped front street (`bbf7deb6`-like): downhill side has 5.55 m (`>= 5.4 m`, 2 storeys) while median front
        # height is 4.75 m (`< 5.4 m`). Physical cap must use lowest front knot so 2-storey house is not crushed to 1.
        v_front_slope = make_rect_verts(520400, z0, 100, 120, street_sides=("front",), eave_abs=610)
        o_front_slope = make_outline_row(v_front_slope, base=500, wall=bt.PLASTER | (46 << 8))
        b_front_slope = make_building_from_outline(
            968, o_front_slope, hood="Twin Peaks", year_built=1935, era="1930-1945",
            use="house", units=1, storeys_assessor=2, storeys_measured=4, eave_m=11.0, width_m=10.0,
        )
        b_front_slope["facts"]["site_relief_m"] = 6.0

        def cross_sloped_ground(x, z):
            # Front edge rises from 554.5 cells at x=520400 to 570.5 cells at x=520500 (median 562.5 -> H_med=4.75 m, H_min=5.55 m)
            tx = max(0.0, min(1.0, (x - 520400.0) / 100.0))
            tz = max(0.0, min(1.0, (z - z0) / 120.0))
            return (554.5 + 16.0 * tx) * (1.0 - tz) + 500.0 * tz

        recs2, _, _ = bh.bake_houses(
            {"splits": {"s": {"buildings": [b_front_slope]}}},
            {hp.key_of(b_front_slope["id"]): o_front_slope},
            cross_sloped_ground,
            splits=("s",),
            mode="priors-only",
        )
        self.assertEqual(len(recs2), 1)
        self.assertEqual(recs2[0]["floors"], 1, "cross-sloped 2-storey house with H_min=5.55m must bake 2 storeys (floors=1), not 1")

        # Same cross-sloped geometry on `use='unknown'` or `use='shops'` (not house/flats) must cap against the median
        # front knot (`H_med=4.75 m < 5.4 m` -> 1 storey, preventing false bumps on annexes/shops like `bf7d5e8c`/`bcf496cd`).
        b_unknown_slope = make_building_from_outline(
            969, o_front_slope, hood="Chinatown", year_built=None, era="unknown",
            use="unknown", units=1, storeys_assessor=None, storeys_measured=4, eave_m=11.0, width_m=10.0,
        )
        b_unknown_slope["facts"]["site_relief_m"] = 6.0
        recs3, _, _ = bh.bake_houses(
            {"splits": {"s": {"buildings": [b_unknown_slope]}}},
            {hp.key_of(b_unknown_slope["id"]): o_front_slope},
            cross_sloped_ground,
            splits=("s",),
            mode="priors-only",
        )
        self.assertEqual(len(recs3), 1)
        self.assertEqual(recs3[0]["floors"], 0, "cross-sloped non-house/flats building must cap on median front knot (1 storey, floors=0)")

    def test_round5d_bay_cheek_street_sides_and_multistorey_retail_density(self):
        # 1. Rule B (bay-cheek coverage): a 10 m side covered end-to-end by two canted bay windows has
        #    straight aligned wall < 45% (4.2 m / 9.6 m) because 45° cheeks drop below cos=0.80, yet
        #    aligned >= 3.0 m and aligned+cheeks >= 45% flags the street side and detects its canted bays.
        x0, z0 = 521000, 670000
        # Front along z = z0 (length 20 m, x0..x0+200); left side along x = x0 (depth 10 m, z0..z0+100)
        # with two canted bays protruding -10 cells outward (-x) on z=[12..46] and z=[54..88].
        pts = [
            (x0, z0, hc.STREET | hc.EAVE),
            (x0 + 200, z0, hc.EAVE),
            (x0 + 200, z0 + 100, hc.EAVE),
            (x0, z0 + 100, hc.STREET | hc.EAVE),
            (x0, z0 + 88, hc.STREET | hc.EAVE),
            (x0 - 10, z0 + 78, hc.STREET | hc.EAVE),
            (x0 - 10, z0 + 64, hc.STREET | hc.EAVE),
            (x0, z0 + 54, hc.STREET | hc.EAVE),
            (x0, z0 + 46, hc.STREET | hc.EAVE),
            (x0 - 10, z0 + 36, hc.STREET | hc.EAVE),
            (x0 - 10, z0 + 22, hc.STREET | hc.EAVE),
            (x0, z0 + 12, hc.STREET | hc.EAVE),
        ]
        verts = [[x, z, fl | (hc.RING_END if i == len(pts) - 1 else 0)] for i, (x, z, fl) in enumerate(pts)]
        o_bay = make_outline_row(verts, base=500, wall=bt.PLASTER | (46 << 8))
        b_bay = make_building_from_outline(
            970, o_bay, hood="Russian Hill", year_built=1920, era="1907-1929",
            use="apartments", units=10, storeys_assessor=4, storeys_measured=4, eave_m=14.0, width_m=20.0,
        )
        lot, reason = bh.fit_lot_rect(b_bay, o_bay)
        self.assertIsNotNone(lot, f"expected clean single-rect fit, got {reason}")
        self.assertIn("left", lot["streets"], f"bay-fronted left street must be flagged: {lot['streets']}")
        left_bays = [b for b in bh.detect_outline_bays(hc.rings_of(verts)[0], lot) if b["side"] == "left"]
        self.assertEqual(len(left_bays), 2, f"expected 2 canted bays on left street, got {left_bays}")

        # Negative control: an oblique 45° cut corner with NO >= 3.0 m aligned wall on the left side stays unflagged.
        pts_oblique = [
            (x0, z0, hc.STREET | hc.EAVE),
            (x0 + 200, z0, hc.EAVE),
            (x0 + 200, z0 + 100, hc.EAVE),
            (x0 + 10, z0 + 100, hc.EAVE),
            (x0 + 10, z0 + 30, hc.STREET | hc.EAVE),
            (x0 - 10, z0 + 15, hc.STREET | hc.EAVE),
        ]
        verts_ob = [[x, z, fl | (hc.RING_END if i == len(pts_oblique) - 1 else 0)] for i, (x, z, fl) in enumerate(pts_oblique)]
        o_ob = make_outline_row(verts_ob, base=500, wall=bt.PLASTER | (46 << 8))
        b_ob = make_building_from_outline(
            971, o_ob, hood="Hayes Valley", year_built=1920, era="1907-1929",
            use="apartments", units=8, storeys_assessor=3, storeys_measured=3, eave_m=11.0, width_m=20.0,
        )
        lot_ob, _ = bh.fit_lot_rect(b_ob, o_ob)
        self.assertIsNotNone(lot_ob)
        self.assertNotIn("left", lot_ob["streets"], "oblique corner without >= 3 m straight wall must stay unflagged")

        # 2. Rule C2 (provisional multi-storey retail density): >= 3 distinct retail/food/service NAICS
        #    (44*/45*/722*/812*) sets `shopUnits`, while office/tech codes (`541*`) + 1 food code stay 0.
        v_rfs = make_rect_verts(521400, z0, 200, 260, street_sides=("front", "left"), eave_abs=650)
        o_rfs = make_outline_row(v_rfs, base=500, wall=bt.PLASTER | (46 << 8))
        b_rfs = make_building_from_outline(
            972, o_rfs, hood="Outer Richmond", year_built=1925, era="1907-1929",
            use="mixed", units=12, storeys_assessor=4, storeys_measured=4, eave_m=15.0, width_m=20.0,
            registered_naics=["456130", "722513", "722515", "812110"], place_categories=["restaurant"],
        )
        b_rfs["tile_shop"] = True

        v_ctrl = make_rect_verts(521700, z0, 200, 180, street_sides=("front", "left"), eave_abs=650)
        o_ctrl = make_outline_row(v_ctrl, base=500, wall=bt.PLASTER | (46 << 8))
        b_ctrl = make_building_from_outline(
            973, o_ctrl, hood="Chinatown", year_built=1925, era="1907-1929",
            use="mixed", units=12, storeys_assessor=4, storeys_measured=4, eave_m=15.0, width_m=20.0,
            registered_naics=["541511", "541512", "541940", "722515"], place_categories=["restaurant"],
        )
        b_ctrl["tile_shop"] = True

        recs, _, _ = bh.bake_houses(
            {"splits": {"s": {"buildings": [b_rfs, b_ctrl]}}},
            {hp.key_of(b_rfs["id"]): o_rfs, hp.key_of(b_ctrl["id"]): o_ctrl},
            lambda x, z: 500.0,
            splits=("s",),
            mode="priors-only",
        )
        by_id = {r["id"]: r for r in recs}
        self.assertEqual(by_id[b_rfs["id"]].get("shopUnits"), 4, ">=3 retail/food/service NAICS sets multi-storey shopUnits=4")
        self.assertNotIn("shopUnits", by_id[b_ctrl["id"]], "1 food + 3 tech NAICS must NOT set multi-storey shopUnits")

    def test_round5e_colour_quality_sidecar_dropped_brighter_exp_ratio_exclusions_and_closed_area_defaults(self):
        import gzip

        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            views_dir = root / "views"
            views_dir.mkdir()
            col_path = root / "colours.jsonl"

            # 1. Synthetic trusted rows covering:
            #    - id_drop_bright: dark voted colour (L=24) with 2 dark kept views + 1 clean bright view dropped ONLY for sun<0.5 (L~72) -> MUST distrust!
            #    - id_drop_dirty: dark voted colour (L=24) with 2 dark kept views + 1 bright view dropped for sun<0.5 AND veg>0.4 (dirty) -> MUST KEEP!
            #    - id_exp_bad: 2 lit views with exposure 1.0 and 1.8 (exp_ratio=1.80 > 1.50) -> MUST distrust!
            #    - id_audit_rej: passes both quality rules (exp_ratio=1.10) but listed in audit exclusions -> MUST exclude!
            #    - id_clean_*: 10 clean Mission rows (exp_ratio=1.10) -> MUST keep!
            #    - id_sunset / id_ir: closed confirmation areas (Sunset/Parkside & Inner Richmond) -> MUST exclude by default!
            id_drop_bright = f"{0x5001:016x}"
            id_drop_dirty = f"{0x5002:016x}"
            id_exp_bad = f"{0x5003:016x}"
            id_audit_rej = f"{0x5004:016x}"
            id_sunset = f"{0x5005:016x}"
            id_ir = f"{0x5006:016x}"
            clean_ids = [f"{0x5100 + i:016x}" for i in range(10)]

            col_rows = [
                {"id": id_drop_bright, "neighbourhood": "Mission", "body": {"lab": [24.0, 0.5, 1.0], "trust": 1}},
                {"id": id_drop_dirty, "neighbourhood": "Mission", "body": {"lab": [24.0, 0.5, 1.0], "trust": 1}},
                {"id": id_exp_bad, "neighbourhood": "Mission", "body": {"lab": [75.0, 1.0, 5.0], "trust": 1}},
                {"id": id_audit_rej, "neighbourhood": "Mission", "body": {"lab": [38.0, 0.0, 2.0], "trust": 1}},
                {"id": id_sunset, "neighbourhood": "Sunset/Parkside", "body": {"lab": [40.0, 45.0, -35.0], "trust": 2}},
                {"id": id_ir, "neighbourhood": "Inner Richmond", "body": {"lab": [40.0, -45.0, 35.0], "trust": 2}},
            ] + [
                {"id": cid, "neighbourhood": "Mission", "body": {"lab": [80.0 + i * 0.1, 1.0, 6.0], "trust": 1}}
                for i, cid in enumerate(clean_ids)
            ]
            col_path.write_text("\n".join(json.dumps(r) for r in col_rows) + "\n")

            # Corresponding views/*.jsonl.gz records:
            # linear RGB [0.44, 0.44, 0.44] has L* ~ 72.2; [0.04, 0.04, 0.04] has L* ~ 23.7.
            view_lines = [
                # id_drop_bright: two dark kept views (sun=None, exp=1.2/1.3) + one clean bright view dropped ONLY for sun=0.0!
                {"id": id_drop_bright, "sun": None, "exposure": 1.2, "veg": 0.0, "body": [0.04, 0.04, 0.04, 4000, 0.0, 1.0]},
                {"id": id_drop_bright, "sun": None, "exposure": 1.3, "veg": 0.0, "body": [0.04, 0.04, 0.04, 4000, 0.0, 1.0]},
                {"id": id_drop_bright, "sun": 0.0,  "exposure": 1.5, "veg": 0.1, "body": [0.44, 0.44, 0.44, 1200, 0.05, 0.8]},
                # id_drop_dirty: bright view dropped for sun=0.0 ALSO has veg=0.55 (>0.4), another has clip=0.35 (>0.2), another has bpx=300 (<500), another has exp=5.8 (>=5.7)
                {"id": id_drop_dirty, "sun": None, "exposure": 1.2, "veg": 0.0, "body": [0.04, 0.04, 0.04, 4000, 0.0, 1.0]},
                {"id": id_drop_dirty, "sun": None, "exposure": 1.3, "veg": 0.0, "body": [0.04, 0.04, 0.04, 4000, 0.0, 1.0]},
                {"id": id_drop_dirty, "sun": 0.0,  "exposure": 1.5, "veg": 0.55, "body": [0.44, 0.44, 0.44, 1200, 0.05, 0.8]},
                {"id": id_drop_dirty, "sun": 0.0,  "exposure": 1.5, "veg": 0.0, "body": [0.44, 0.44, 0.44, 1200, 0.35, 0.8]},
                {"id": id_drop_dirty, "sun": 0.0,  "exposure": 1.5, "veg": 0.0, "body": [0.44, 0.44, 0.44, 300,  0.0,  0.2]},
                {"id": id_drop_dirty, "sun": 0.0,  "exposure": 5.8, "veg": 0.0, "body": [0.44, 0.44, 0.44, 1200, 0.0,  0.8]},
                # id_exp_bad: exp_ratio = 1.80 > 1.50
                {"id": id_exp_bad, "sun": 1.0, "exposure": 1.0, "veg": 0.0, "body": [0.5, 0.5, 0.45, 5000, 0.0, 1.0]},
                {"id": id_exp_bad, "sun": 1.0, "exposure": 1.8, "veg": 0.0, "body": [0.5, 0.5, 0.45, 5000, 0.0, 1.0]},
                # id_audit_rej + closed + clean: all pass exp_ratio <= 1.50
                {"id": id_audit_rej, "sun": None, "exposure": 1.1, "veg": 0.0, "body": [0.1, 0.1, 0.1, 5000, 0.0, 1.0]},
                {"id": id_audit_rej, "sun": None, "exposure": 1.2, "veg": 0.0, "body": [0.1, 0.1, 0.1, 5000, 0.0, 1.0]},
                {"id": id_sunset, "sun": 1.0, "exposure": 1.1, "veg": 0.0, "body": [0.15, 0.05, 0.3, 5000, 0.0, 1.0]},
                {"id": id_sunset, "sun": 1.0, "exposure": 1.2, "veg": 0.0, "body": [0.15, 0.05, 0.3, 5000, 0.0, 1.0]},
                {"id": id_ir, "sun": 1.0, "exposure": 1.1, "veg": 0.0, "body": [0.05, 0.3, 0.05, 5000, 0.0, 1.0]},
                {"id": id_ir, "sun": 1.0, "exposure": 1.2, "veg": 0.0, "body": [0.05, 0.3, 0.05, 5000, 0.0, 1.0]},
            ]
            for cid in clean_ids:
                view_lines.append({"id": cid, "sun": 1.0, "exposure": 1.1, "veg": 0.0, "body": [0.55, 0.55, 0.50, 5000, 0.0, 1.0]})
                view_lines.append({"id": cid, "sun": 1.0, "exposure": 1.25, "veg": 0.0, "body": [0.55, 0.55, 0.50, 5000, 0.0, 1.0]})
            with gzip.open(views_dir / "test.jsonl.gz", "wt") as fh:
                for vl in view_lines:
                    fh.write(json.dumps(vl) + "\n")

            # Missing quality.json MUST fail loudly!
            with self.assertRaises(FileNotFoundError):
                bh.load_measured_colours(col_path, exclusions_path=None)

            # Build quality.json sidecar from views/*.jsonl.gz
            qdoc = bh.build_colour_quality_sidecar(col_path, views_dir=views_dir)
            self.assertEqual(qdoc["trusted_rows"], 16)
            self.assertEqual(qdoc["distrusted_rows"], 2)
            self.assertTrue(qdoc["rows"][id_drop_bright]["distrust"])
            self.assertIn("dropped_brighter", qdoc["rows"][id_drop_bright]["reasons"])
            self.assertFalse(qdoc["rows"][id_drop_dirty]["distrust"])
            self.assertTrue(qdoc["rows"][id_exp_bad]["distrust"])
            self.assertIn("exp_ratio", qdoc["rows"][id_exp_bad]["reasons"])
            qpath = root / "quality.json"
            qpath.write_text(json.dumps(qdoc))

            # Write audited exclusion file rejecting id_audit_rej
            ex_path = root / "exclusions.json"
            ex_path.write_text(json.dumps({"exclusions": [{"id": id_audit_rej, "reason": "deep canyon shadow"}]}))

            # Load with default protected_hoods -> excludes Sunset/Parkside & Inner Richmond, filters quality + exclusions!
            tbl = bh.load_measured_colours(col_path, exclusions_path=ex_path)
            self.assertNotIn(id_drop_bright, tbl["by_key"])
            self.assertIn(id_drop_dirty, tbl["by_key"])
            self.assertNotIn(id_exp_bad, tbl["by_key"])
            self.assertNotIn(id_audit_rej, tbl["by_key"])
            self.assertNotIn(id_sunset, tbl["by_key"])
            self.assertNotIn(id_ir, tbl["by_key"])
            self.assertNotIn("Sunset/Parkside", tbl["by_hood"])
            self.assertNotIn("Inner Richmond", tbl["by_hood"])
            self.assertEqual(tbl["source_rows_skipped_protected"], 2)
            self.assertEqual(tbl["source_rows_skipped_quality"], 2)
            self.assertEqual(tbl["source_rows_skipped_audited"], 1)
            self.assertEqual(tbl["source_rows_used"], 11)

            # A partial quality.json missing a trusted row MUST fail loudly!
            bad_q = dict(qdoc, rows={k: v for k, v in qdoc["rows"].items() if k != clean_ids[0]})
            qpath.write_text(json.dumps(bad_q))
            with self.assertRaisesRegex(ValueError, "missing from quality sidecar"):
                bh.load_measured_colours(col_path, exclusions_path=ex_path)

    def test_round5f_closed_area_priors_refusal_and_cool56_exclusions(self):
        # 1. Default `bake_houses()` (`holdout_neighbourhoods=DEFAULT_PROTECTED_HOODS`) MUST refuse any priors model
        #    whose `trained_on` includes a Sunset/Parkside or Inner Richmond building unless explicitly unlocked,
        #    while Noe Valley is ALWAYS refused.
        o_open = make_outline_row(make_rect_verts(522000, 668000, 80, 150, street_sides=("front",), eave_abs=590), base=500, wall=bt.PLASTER | (46 << 8))
        b_open = make_building_from_outline(951, o_open, hood="Mission", year_built=1925, era="1907-1929", use="flats", units=2, storeys_assessor=2, storeys_measured=2, eave_m=9.0, width_m=8.0)
        b_sp = make_building_from_outline(952, make_outline_row(make_rect_verts(440000, 720000, 80, 150, street_sides=("front",), eave_abs=590), base=500, wall=bt.PLASTER | (46 << 8)), hood="Sunset/Parkside", year_built=1940, era="1930-1945", use="house", units=1, storeys_assessor=2, storeys_measured=2, eave_m=9.0, width_m=8.0)
        b_ir = make_building_from_outline(953, make_outline_row(make_rect_verts(460000, 690000, 80, 150, street_sides=("front",), eave_abs=590), base=500, wall=bt.PLASTER | (46 << 8)), hood="Inner Richmond", year_built=1920, era="1907-1929", use="flats", units=2, storeys_assessor=2, storeys_measured=2, eave_m=9.0, width_m=8.0)
        census_stub = {"splits": {"multi": {"buildings": [b_open, b_sp, b_ir]}}}
        o_map = {hp.key_of(b_open["id"]): o_open}

        for leaked_b, hood_name in ((b_sp, "Sunset/Parkside"), (b_ir, "Inner Richmond")):
            leaked_model = {"version": 1, "min_support": 5, "min_share": 0.6, "contexts": [["prior"]], "tables": {a: [{}] for a in hp.LEARNED}, "trained_on": [leaked_b["id"]]}
            with self.assertRaisesRegex(ValueError, f"held-out neighbourhood {hood_name}"):
                bh.bake_houses(census_stub, o_map, lambda x, z: 500.0, splits=("multi",), mode="priors-only", priors_model=leaked_model)

        # Clean open-only model succeeds under default closed-area protection.
        clean_model = {"version": 1, "min_support": 5, "min_share": 0.6, "contexts": [["prior"]], "tables": {a: [{}] for a in hp.LEARNED}, "trained_on": [b_open["id"]]}
        recs, _, summary = bh.bake_houses(census_stub, o_map, lambda x, z: 500.0, splits=("multi",), neighbourhoods=("Mission",), mode="priors-only", priors_model=clean_model)
        self.assertEqual(len(recs), 1)
        self.assertIn("Sunset/Parkside", summary["holdout_neighbourhoods"])
        self.assertIn("Inner Richmond", summary["holdout_neighbourhoods"])

        # 2. Shipped `colour_audit_exclusions.json` contains 56 open-area exclusions and zero closed-area entries.
        excl_doc = json.loads(bh.DEFAULT_COLOUR_AUDIT_EXCLUSIONS.read_text())
        self.assertEqual(len(excl_doc["exclusions"]), 56)
        self.assertEqual(excl_doc["audited_open_cool_total"], 58)
        closed = set(bh.DEFAULT_PROTECTED_HOODS)
        for entry in excl_doc["exclusions"]:
            self.assertNotIn(entry.get("neighbourhood"), closed)

    def test_round5g_fallback_wall_tone_reweighting(self):
        from collections import Counter

        # 1. Shipped fallback_wall_tones.json has valid schema, 66 blind-labeled open entries, and 36:13:5 target.
        spec = bh.load_fallback_wall_tones()
        self.assertEqual(len(spec["tones"]), 66)
        self.assertEqual(spec["target_non_dark_counts"], {"warm": 36.0, "neutral": 13.0, "cool": 5.0})
        self.assertTrue(spec["keep_measured_dark_share"])

        # 2. Build a synthetic measured colour table using real labeled palette entries (cool-heavy like Outer Richmond/Mission):
        #    Mission (own pool: 16 rows) + Richmond (own pool: 14 rows) -> fallback citywide/group is 50% cool, 10% dark.
        pal_lab = bt.engine_palette_lab()
        rend_shift = np.asarray(bt.RENDER_LIGHT_SHIFT_LAB, dtype="f4")

        def photo_lab_for(ci):
            # Shift forward by RENDER_LIGHT_SHIFT_LAB so match_photo_palette_index round-trips to exact `ci`.
            return (pal_lab[int(ci)] + rend_shift).tolist()

        # Verify our chosen labeled entries round-trip cleanly:
        # warm: 46 (sand), 36 (peach); neutral: 2 (white); cool: 146 (sky), 136 (mint); dark: 165 (dark slate).
        for ci, want_tone in ((46, "warm"), (36, "warm"), (2, "neutral"), (146, "cool"), (136, "cool"), (165, "dark")):
            self.assertEqual(spec["tones"][ci], want_tone)
            self.assertEqual(bt.match_photo_palette_index(photo_lab_for(ci), max_index=bh.MAX_WALL_CI), ci)

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            # 30 rows total (all res_low):
            #   warm: 46 x 6, 36 x 2 (total 8 -> ratio 3:1 inside warm)
            #   neutral: 2 x 4 (total 4)
            #   cool: 146 x 10, 136 x 5 (total 15 -> ratio 2:1 inside cool)
            #   dark: 165 x 3 (total 3 -> measured dark share = 3/30 = 10.0%)
            plan = [
                ("Mission", 46, 4), ("Mission", 36, 1), ("Mission", 2, 2), ("Mission", 146, 5), ("Mission", 136, 3), ("Mission", 165, 1),
                ("Outer Richmond", 46, 2), ("Outer Richmond", 36, 1), ("Outer Richmond", 2, 2), ("Outer Richmond", 146, 5), ("Outer Richmond", 136, 2), ("Outer Richmond", 165, 2),
            ]
            rows = []
            groups = {}
            idx = 1
            for hood, ci, n in plan:
                for _ in range(n):
                    bid = f"{0x5000 + idx:016x}"
                    idx += 1
                    rows.append({"id": bid, "neighbourhood": hood, "body": {"lab": photo_lab_for(ci), "trust": 2}})
                    groups[bid] = "res_low"
            col_path = root / "colours.jsonl"
            col_path.write_text("\n".join(json.dumps(r) for r in rows) + "\n")
            _write_ok_quality(col_path, rows)

            tbl_off = bh.load_measured_colours(
                col_path, colour_groups_by_key=groups, exclusions_path=None, fallback_tones_path=None,
            )
            tbl_on = bh.load_measured_colours(
                col_path, colour_groups_by_key=groups, exclusions_path=None, fallback_tones_path=bh.DEFAULT_FALLBACK_WALL_TONES,
            )

            # A. Re-weighted fallback pools hit exact 36:13:5 non-dark shares, keep exact 10.0% measured dark share,
            #    and preserve exact measured within-tone relative weights (46:36 == 3:1, 146:136 == 2:1).
            for pool_name, wpool in (("citywide", tbl_on["fallback_citywide"]), ("res_low", tbl_on["fallback_by_group"]["res_low"])):
                self.assertIsNotNone(wpool, pool_name)
                by_tone = Counter()
                by_ci = {}
                for ci, w, _cnt in wpool:
                    by_tone[spec["tones"][ci]] += w
                    by_ci[ci] = w
                self.assertAlmostEqual(sum(by_tone.values()), 1.0, places=9)
                self.assertAlmostEqual(by_tone["dark"], 3.0 / 30.0, places=9)
                nd = 1.0 - by_tone["dark"]
                self.assertAlmostEqual(by_tone["warm"] / nd, 36.0 / 54.0, places=9)
                self.assertAlmostEqual(by_tone["neutral"] / nd, 13.0 / 54.0, places=9)
                self.assertAlmostEqual(by_tone["cool"] / nd, 5.0 / 54.0, places=9)
                self.assertAlmostEqual(by_ci[46] / by_ci[36], 6.0 / 2.0, places=9)
                self.assertAlmostEqual(by_ci[146] / by_ci[136], 10.0 / 5.0, places=9)

            # B. Own-pool areas (`Mission`, `Outer Richmond`) produce 100% identical wallCi across 500 keys & all claddings.
            for hood in ("Mission", "Outer Richmond"):
                for clad in ("stucco", "brick", "concrete"):
                    for k in range(1, 201):
                        a = bh.select_measured_wall_ci(k, hood, tbl_off, cladding=clad, colour_group="res_low")
                        b = bh.select_measured_wall_ci(k, hood, tbl_on, cladding=clad, colour_group="res_low")
                        self.assertEqual(a, b, f"own-pool {hood}/{clad} changed on key {k}: {a} -> {b}")

            # C. Full bake_houses() HSE1 bytes for an own-pool Mission building are byte-identical with vs without reweighting,
            #    while fallback draws (`Pacific Heights`) reflect the 36:13:5 warm/neutral/cool shares over 2000 deterministic keys.
            o_m = make_outline_row(make_rect_verts(522000, 668000, 80, 150, street_sides=("front",), eave_abs=590), base=500, wall=bt.PLASTER | (146 << 8))
            b_m = make_building_from_outline(961, o_m, hood="Mission", year_built=1925, era="1907-1929", use="flats", units=2, storeys_assessor=2, storeys_measured=2, eave_m=9.0, width_m=8.0)
            census_m = {"splits": {"multi": {"buildings": [b_m]}}}
            _, bytes_off, _ = bh.bake_houses(census_m, {hp.key_of(b_m["id"]): o_m}, lambda x, z: 500.0, splits=("multi",), mode="priors-only", measured_colours=tbl_off)
            _, bytes_on, _ = bh.bake_houses(census_m, {hp.key_of(b_m["id"]): o_m}, lambda x, z: 500.0, splits=("multi",), mode="priors-only", measured_colours=tbl_on)
            self.assertEqual(bytes_off, bytes_on)

            fb_tones = Counter()
            for k in range(1, 2001):
                ci, src = bh.select_measured_wall_ci(k, "Pacific Heights", tbl_on, cladding="stucco", colour_group="res_low")
                self.assertEqual(src, "measured_citywide_group")
                fb_tones[spec["tones"][ci]] += 1
            nd_draws = 2000 - fb_tones["dark"]
            self.assertAlmostEqual(fb_tones["dark"] / 2000.0, 0.10, delta=0.02)
            self.assertAlmostEqual(fb_tones["warm"] / nd_draws, 36.0 / 54.0, delta=0.03)
            self.assertAlmostEqual(fb_tones["neutral"] / nd_draws, 13.0 / 54.0, delta=0.03)
            self.assertAlmostEqual(fb_tones["cool"] / nd_draws, 5.0 / 54.0, delta=0.02)

            # D. Missing palette label in fallback_wall_tones.json MUST raise ValueError loudly!
            bad_tones = json.loads(bh.DEFAULT_FALLBACK_WALL_TONES.read_text())
            del bad_tones["tones"]["146"]
            bad_path = root / "bad_tones.json"
            bad_path.write_text(json.dumps(bad_tones))
            with self.assertRaisesRegex(ValueError, "146.*no eye-tone label"):
                bh.load_measured_colours(col_path, colour_groups_by_key=groups, exclusions_path=None, fallback_tones_path=bad_path)

    def test_round6b2_no_blind_coin_flip_tile_eave_or_shaped_parapet(self):
        # Blind `priors-only` 1907-1945 flat stucco houses/flats across 20 seeds must NEVER invent coin-flip
        # `ROOF_EXTRA_TILE_EAVE` (5) or `ROOF_EXTRA_SHAPED_PARAPET` (6) without photo/calibrated evidence (#2580).
        outlines = {}
        buildings = []
        for i in range(20):
            yr = 1924 if i < 10 else 1938
            era = "1907-1929" if i < 10 else "1930-1945"
            v = make_rect_verts(520000 + i * 200, 668000, 80, 150, street_sides=("front",), eave_abs=572)
            o = make_outline_row(v, base=500, wall=bt.PLASTER | (46 << 8))
            b = make_building_from_outline(
                980 + i, o, hood="Pacific Heights", year_built=yr, era=era,
                use="house", units=1, storeys_assessor=2, storeys_measured=2, eave_m=7.2, width_m=8.0,
            )
            outlines[hp.key_of(b["id"])] = o
            buildings.append(b)
        census = {"version": 1, "release": "rel-6b2", "splits": {"multi": {"buildings": buildings}}}
        recs, _, _ = bh.bake_houses(census, outlines, lambda x, z: 500.0, splits=("multi",), mode="priors-only")
        self.assertEqual(len(recs), 20)
        for rec in recs:
            self.assertNotIn(
                rec.get("roofExtra", 0),
                (bh.ROOF_EXTRA_TILE_EAVE, bh.ROOF_EXTRA_SHAPED_PARAPET),
                f"blind priors-only stucco house {rec['id']} invented coin-flip roofExtra={rec.get('roofExtra')}",
            )

    def test_round6i_plain_square_bay_split_at_1930(self):
        # Round 6I: >=1930 square-bay buildings emit `bayExtra="plain_square"`, while <1930 stay trimmed ("auto").
        # Make an L-protruding front outline whose front bay detects as `square` (`w=3.5m, out=0.7m`).
        def bay_verts(x0, z0):
            # 8.0 m wide x 15.0 m deep; left 3.6 m sticks out 0.7 m toward z0 - 7 (front street at z0)
            st_f = hc.STREET | (572 << 2)
            return [
                [x0, z0 - 7, st_f], [x0 + 36, z0 - 7, st_f], [x0 + 36, z0, st_f],
                [x0 + 80, z0, 0], [x0 + 80, z0 + 150, 0], [x0, z0 + 150, hc.RING_END],
            ]
        o_old = make_outline_row(bay_verts(520000, 668000), base=500, wall=bt.PLASTER | (46 << 8))
        o_new = make_outline_row(bay_verts(520200, 668000), base=500, wall=bt.PLASTER | (46 << 8))
        b_old = make_building_from_outline(
            991, o_old, hood="Russian Hill", year_built=1924, era="1907-1929",
            use="flats", units=2, storeys_assessor=2, storeys_measured=2, eave_m=7.4, width_m=8.0,
        )
        b_new = make_building_from_outline(
            992, o_new, hood="Sunset/Parkside", year_built=1941, era="1930-1945",
            use="house", units=1, storeys_assessor=2, storeys_measured=2, eave_m=7.0, width_m=8.0,
        )
        outlines = {hp.key_of(b_old["id"]): o_old, hp.key_of(b_new["id"]): o_new}
        census = {"version": 1, "release": "rel-6i", "splits": {"multi": {"buildings": [b_old, b_new]}}}
        recs, raw, _ = bh.bake_houses(census, outlines, lambda x, z: 500.0, splits=("multi",), mode="priors-only")
        by_id = {r["id"]: r for r in recs}
        self.assertTrue(any(b["shape"] == "square" for b in (by_id[b_old["id"]].get("bays") or ())))
        self.assertTrue(any(b["shape"] == "square" for b in (by_id[b_new["id"]].get("bays") or ())))
        self.assertNotEqual(by_id[b_old["id"]].get("bayExtra"), "plain_square", "<1930 square bay must remain trimmed")
        self.assertEqual(by_id[b_new["id"]].get("bayExtra"), "plain_square", ">=1930 square bay must emit plain_square")
        # HSX2 binary wire roundtrip check
        dec = bh.decode_hse1_bytes(raw)
        dec_by_id = {d["id"]: d for d in dec}
        self.assertEqual(dec_by_id[b_new["id"]]["bayExtra"], bh.BAY_EXTRA_CODES["plain_square"])
        self.assertEqual(dec_by_id[b_old["id"]]["bayExtra"], bh.BAY_EXTRA_CODES["auto"])

    def test_round6j_roof_hatch_on_all_1_to_3_storey_buildings(self):
        # Round 6J: 0/88 readable 1-3 storey SF photos show a roof stair box -> all 1-3f primary buildings
        # (including apartments, shops, industry, unknown) get compact `roofAccess="hatch"`, while 4+f keep `auto`.
        specs = [
            (993, "shops", 1, 4.5, True),
            (994, "unknown", 2, 6.8, True),
            (995, "industry", 2, 6.6, True),
            (996, "apartments", 3, 10.0, True),
            (997, "apartments", 4, 13.5, False),
        ]
        buildings, outlines = [], {}
        for idx, (seq, use, fl, eave, _) in enumerate(specs):
            v = make_rect_verts(520000 + idx * 250, 668500, 100, 150, street_sides=("front",), eave_abs=500 + int(eave * 10))
            o = make_outline_row(v, base=500, wall=bt.PLASTER | (46 << 8))
            b = make_building_from_outline(
                seq, o, hood="Mission", year_built=1944, era="1930-1945",
                use=use, units=6 if use == "apartments" else 0, storeys_assessor=fl, storeys_measured=fl, eave_m=eave, width_m=10.0,
            )
            outlines[hp.key_of(b["id"])] = o
            buildings.append(b)
        census = {"version": 1, "release": "rel-6j", "splits": {"multi": {"buildings": buildings}}}
        recs, _, _ = bh.bake_houses(census, outlines, lambda x, z: 500.0, splits=("multi",), mode="priors-only")
        by_id = {r["id"]: r for r in recs}
        for b, (_, use, fl, _, want_hatch) in zip(buildings, specs):
            got = by_id[b["id"]].get("roofAccess")
            if want_hatch:
                self.assertEqual(got, "hatch", f"{fl}f {use} must get roofAccess='hatch' (got {got!r})")
            else:
                self.assertIsNone(got, f"{fl}f {use} must keep default bulkhead (got {got!r})")

    def test_round6g_modern_flat_residential_frame_share_and_1f_house(self):
        # Round 6G: residential ModernFlat (incl. 1f bungalows & 1980-on homes) emits ~85% light / ~15% dark frames,
        # while commercial/industrial 1f garages stay dark (`ORN2_DARK_SASH`).
        buildings, outlines = [], {}
        for i in range(40):
            fl = 1 if i < 10 else 2
            yr = 1951 if i < 30 else 1985
            era = "1946-1979" if yr < 1980 else "1980-on"
            v = make_rect_verts(520000 + i * 200, 669000, 80, 140, street_sides=("front",), eave_abs=545 if fl == 1 else 568)
            o = make_outline_row(v, base=500, wall=bt.PLASTER | (46 << 8))
            b = make_building_from_outline(
                1000 + i, o, hood="Sunset/Parkside", year_built=yr, era=era,
                use="house", units=1, storeys_assessor=fl, storeys_measured=fl, eave_m=4.5 if fl == 1 else 6.8, width_m=8.0,
            )
            outlines[hp.key_of(b["id"])] = o
            buildings.append(b)
        v_ind = make_rect_verts(529000, 669000, 140, 200, street_sides=("front",), eave_abs=550)
        o_ind = make_outline_row(v_ind, base=500, wall=bt.PLASTER | (46 << 8))
        b_ind = make_building_from_outline(
            1050, o_ind, hood="Portola", year_built=1957, era="1946-1979",
            use="industry", units=0, storeys_assessor=1, storeys_measured=1, eave_m=5.0, width_m=14.0,
        )
        outlines[hp.key_of(b_ind["id"])] = o_ind
        buildings.append(b_ind)
        census = {"version": 1, "release": "rel-6g", "splits": {"multi": {"buildings": buildings}}}
        recs, _, _ = bh.bake_houses(census, outlines, lambda x, z: 500.0, splits=("multi",), mode="priors-only")
        by_id = {r["id"]: r for r in recs}
        mid_recs = [by_id[b["id"]] for b in buildings[:30] if by_id[b["id"]]["style"] == "ModernFlat"]
        late_recs = [by_id[b["id"]] for b in buildings[30:40] if by_id[b["id"]]["style"] == "ModernFlat"]
        self.assertGreaterEqual(len(mid_recs), 24)
        self.assertGreaterEqual(len(late_recs), 8)
        dark_mid = sum(1 for r in mid_recs if (r.get("ornament2") or 0) & bh.ORN2_DARK_SASH)
        dark_late = sum(1 for r in late_recs if (r.get("ornament2") or 0) & bh.ORN2_DARK_SASH)
        dark_1f = sum(1 for b in buildings[:10] if (by_id[b["id"]].get("ornament2") or 0) & bh.ORN2_DARK_SASH)
        self.assertLessEqual(dark_1f, 3, f"1f residential houses must not force 100% dark frames (got {dark_1f}/10)")
        self.assertLessEqual(dark_mid / len(mid_recs), 0.25, f"1946-1979 residential ModernFlat dark frames must be ~15% (got {dark_mid}/{len(mid_recs)})")
        self.assertGreaterEqual(dark_late / len(late_recs), 0.50, f"1980-on ModernFlat keeps majority dark anodized frames (got {dark_late}/{len(late_recs)})")
        self.assertTrue((by_id[b_ind["id"]].get("ornament2") or 0) & bh.ORN2_DARK_SASH, "1f industrial garage keeps dark sash")

    def test_round6h_seeded_40_60_residential_corner_side_garages(self):
        # Round 6H (#2580): ALL residential corners (houses, flats, apartments; 1f and multi-storey; flipped and
        # unflipped) share one seeded 40% `garages` / 60% `windows` side-street rule instead of 100% side garages
        # on unflipped multi-storey lots or 0% on 1f / flipped lots.
        buildings = []
        outlines = {}
        # 30 unflipped multi-storey residential corners (15 apartments + 15 broad houses/flats),
        # 10 1-storey corner houses, and 10 narrow flipped corner flats -> 50 residential corners total.
        for i in range(50):
            if i < 15:
                w_c, d_c, use, units, fl, eave = 140, 200, "apartments", 8, 3, 10.5
            elif i < 30:
                w_c, d_c, use, units, fl, eave = 180, 110, "house", 1, 2, 7.0
            elif i < 40:
                w_c, d_c, use, units, fl, eave = 160, 110, "house", 1, 1, 4.6
            else:
                w_c, d_c, use, units, fl, eave = 200, 82, "flats", 2, 3, 10.2
            v = make_rect_verts(520000 + i * 260, 670000, w_c, d_c, street_sides=("front", "right"), eave_abs=500 + int(eave * 10))
            o = make_outline_row(v, base=500, wall=bt.PLASTER | (46 << 8))
            b = make_building_from_outline(
                2000 + i, o, hood="Sunset/Parkside", year_built=1952 if i < 40 else 1922,
                era="1946-1979" if i < 40 else "1907-1929",
                use=use, units=units, storeys_assessor=fl, storeys_measured=fl, eave_m=eave, width_m=w_c / 10.0,
            )
            outlines[hp.key_of(b["id"])] = o
            buildings.append(b)
        # Commercial corner control: corroborated shop keeps `sideGround == "shop"`, industry keeps `"plain"`.
        v_ind = make_rect_verts(535000, 670000, 140, 180, street_sides=("front", "right"), eave_abs=560)
        o_ind = make_outline_row(v_ind, base=500, wall=bt.PLASTER | (46 << 8))
        b_ind = make_building_from_outline(
            2100, o_ind, hood="Portola", year_built=1955, era="1946-1979",
            use="industry", units=0, storeys_assessor=1, storeys_measured=1, eave_m=6.0, width_m=14.0,
        )
        outlines[hp.key_of(b_ind["id"])] = o_ind
        buildings.append(b_ind)

        census = {"version": 1, "release": "rel-6h", "splits": {"multi": {"buildings": buildings}}}
        recs, _, _ = bh.bake_houses(census, outlines, lambda x, z: 500.0, splits=("multi",), mode="priors-only")
        by_id = {r["id"]: r for r in recs}

        unflipped_multi = [by_id[b["id"]] for b in buildings[:30] if by_id[b["id"]]["trade"] in ("garages", "stoop")]
        one_f = [by_id[b["id"]] for b in buildings[30:40] if by_id[b["id"]]["trade"] in ("garages", "stoop")]
        flipped = [by_id[b["id"]] for b in buildings[40:50] if by_id[b["id"]]["trade"] in ("garages", "stoop")]
        all_res = unflipped_multi + one_f + flipped
        self.assertGreaterEqual(len(unflipped_multi), 20)
        self.assertGreaterEqual(len(one_f), 8)
        self.assertGreaterEqual(len(flipped), 8)
        for r in all_res:
            self.assertIn(r.get("sideGround"), ("garages", "windows"), f"residential corner must emit garages or windows, got {r.get('sideGround')}")
        unflipped_gar = sum(1 for r in unflipped_multi if r.get("sideGround") == "garages")
        one_f_gar = sum(1 for r in one_f if r.get("sideGround") == "garages")
        flipped_gar = sum(1 for r in flipped if r.get("sideGround") == "garages")
        total_gar = unflipped_gar + one_f_gar + flipped_gar
        self.assertLess(unflipped_gar, len(unflipped_multi), f"unflipped residential corners must not default 100% to garages ({unflipped_gar}/{len(unflipped_multi)})")
        self.assertGreater(one_f_gar, 0, "1f residential corners should share the 40% side-garage rule")
        self.assertGreater(flipped_gar, 0, "flipped residential corners should share the 40% side-garage rule")
        share = total_gar / len(all_res)
        self.assertTrue(0.24 <= share <= 0.56, f"residential corner side-garage share must be ~40% (got {total_gar}/{len(all_res)} = {share:.2f})")
        self.assertEqual(by_id[b_ind["id"]].get("sideGround"), "plain")

    def test_round6a_hip_roofs_not_emitted_by_baker_yet(self):
        # Round 6A (#2580): Hipped (4) and HipBand (8) geometry exist in Rust with high-nibble rise encoding,
        # but the baker MUST NOT emit them automatically yet after the 40-building locked validation failed.
        buildings = []
        outlines = {}
        for i in range(12):
            fl = 1 if i < 6 else 2
            v = make_rect_verts(520000 + i * 240, 672000, 80, 140, street_sides=("front",), eave_abs=546 if fl == 1 else 566)
            o = make_outline_row(v, base=500, wall=bt.PLASTER | (46 << 8))
            b = make_building_from_outline(
                3000 + i, o, hood="Sunset/Parkside", year_built=1950, era="1946-1979",
                use="house", units=1, storeys_assessor=fl, storeys_measured=fl, eave_m=4.6 if fl == 1 else 6.6, width_m=8.0,
            )
            outlines[hp.key_of(b["id"])] = o
            buildings.append(b)
        census = {"version": 1, "release": "rel-6a", "splits": {"multi": {"buildings": buildings}}}
        recs, _, _ = bh.bake_houses(census, outlines, lambda x, z: 500.0, splits=("multi",), mode="priors-only")
        for r in recs:
            re_code = int(r.get("roofExtra") or 0) & 0x0F
            self.assertNotIn(re_code, (bh.ROOF_EXTRA_HIPPED, bh.ROOF_EXTRA_HIP_BAND), f"baker must not auto-emit hip roofs yet: {r['id']}")
        # Verify hand-set high-nibble roofExtra encodes identically in Python and Node (`HSX2` byte 0).
        hand = [dict(recs[0], roofExtra=bh.ROOF_EXTRA_HIPPED | (10 << 4)), dict(recs[1], roofExtra=bh.ROOF_EXTRA_HIP_BAND | (8 << 4))]
        py_bytes = bh.encode_hse1_bytes(hand)
        self.assertIn(b"HSX2", py_bytes)
        hsx2_off = py_bytes.index(b"HSX2") + 8
        self.assertEqual(py_bytes[hsx2_off], 0xA4)
        self.assertEqual(py_bytes[hsx2_off + 16], 0x88)


def _write_ok_quality(col_path, rows):
    """Write a clean passing sibling `quality.json` for synthetic `colours.jsonl` test fixtures."""
    qrows = {}
    for r in rows:
        body = r.get("body")
        if not isinstance(body, dict) or int(body.get("trust") or 0) < 1:
            continue
        bk, _, _ = bh._colour_row_key_hex(r, col_path)
        qrows[bk] = {"distrust": False, "reasons": [], "exp_ratio": 1.1, "dropped_brighter_dl": None}
    qpath = Path(col_path).with_name("quality.json")
    qpath.write_text(json.dumps({"schema": "facade-colours-quality-v1", "rows": qrows}))


if __name__ == "__main__":
    unittest.main()
