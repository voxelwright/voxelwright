"""Unit and Python-vs-Node wire-parity tests for the general SF Data -> HSE1 baker (`engine/bay/bake_houses.py`, #2580).

CPU-only: reads nothing outside the repository and launches no browser or vision model.
"""

import contextlib
import hashlib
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


class SharedBoundaryTests(unittest.TestCase):
    @staticmethod
    def site(x, width=90, streets=("front",), angle=0, use="flats", depth=180):
        row = make_outline_row(make_rect_verts(510000 + x, 660000, width, depth, angle, streets))
        b = make_building_from_outline(1, row, use=use, storeys_assessor=3, eave_m=11.0, width_m=width / 10)
        return b, row

    def bake(self, *sites):
        census = {"splits": {"open": {"buildings": [b for b, _ in sites]}}}
        outlines = {row["id"]: row for _, row in sites}
        slope = lambda x, z: 500 + (x - 510000) * 0.14
        records, wire, summary = bh.bake_houses(census, outlines, slope)
        self.assertEqual(summary["counts"]["fitted"], len(sites))
        self.assertEqual(wire, bh.encode_hse1_bytes(records))
        return {r["id"]: r for r in records}

    @staticmethod
    def ends(record):
        left = record["corner"][0]
        return left, left + bh.js_round(math.dist(record["corner"], record["toward"]) * 4) / 4

    def test_chain_shares_only_walls_and_resamples_on_the_final_frame(self):
        a, b, c, d = [self.site(x) for x in (0, 84, 168, 300)]
        out = self.bake(a, b, c, d)
        self.assertEqual(out, self.bake(c, d, b, a))
        first, mid, last, far = [out[row["id"]] for _, row in (a, b, c, d)]
        self.assertEqual(far, self.bake(d)[d[1]["id"]])
        for left, right in ((first, mid), (mid, last)):
            overlap = self.ends(left)[1] - self.ends(right)[0]
            self.assertGreater(overlap, 0)
            self.assertLessEqual(overlap, 2)
        self.assertGreater(self.ends(mid)[0], 510084)
        self.assertLess(self.ends(mid)[1], 510174)
        self.assertEqual(mid["replaces"], list(b[1]["bounds"]))
        self.assertEqual(mid["depth"], 180)
        foot, ground = bh.sample_lot_ground(mid["corner"], (1, 0), (0, 1), math.dist(mid["corner"], mid["toward"]),
                                            180, lambda x, z: 500 + (x - 510000) * 0.14)
        self.assertEqual((mid["foot"], mid["ground"]), (foot, ground))

    def test_corner_is_fixed_and_stair_width_threshold_survives(self):
        a = self.site(0, streets=("front", "left"))
        b = self.site(83)
        self.assertEqual(self.bake(a, b)[a[1]["id"]], self.bake(a)[a[1]["id"]])
        self.assertGreaterEqual(self.ends(self.bake(a, b)[b[1]["id"]])[0], 510088)
        a = self.site(0, width=78)
        b = self.site(72)
        out = self.bake(a, b)
        self.assertGreaterEqual(self.ends(out[a[1]["id"]])[1], 510077.5)
        self.assertLessEqual(self.ends(out[a[1]["id"]])[1] - self.ends(out[b[1]["id"]])[0], 2)

    def test_skew_checks_far_end_in_loaded_quarter_cells(self):
        a, b = self.site(0), self.site(90, angle=2)
        out = self.bake(a, b)
        l, r = (out[row["id"]] for _, row in (a, b))
        dx, dz = (t - c for t, c in zip(r["toward"], r["corner"]))
        end = r["corner"][0] - r["depth"] * dz / math.hypot(dx, dz)
        self.assertLessEqual(self.ends(l)[1] - end, 2)
        self.assertEqual(r["streets"], ["front"])

    def test_keep_party_wall_alley_unresolved_parcel_and_crossing_street(self):
        a = self.site(0)
        for b in (self.site(89), self.site(95), self.site(85, use="shops"),
                  self.site(85, streets=("front", "left")), self.site(40)):
            self.assertEqual(self.bake(a, b), {**self.bake(a), **self.bake(b)})
        b = self.site(85)
        b[0]["parcel"]["status"] = "multi_building"
        self.assertEqual(self.bake(a, b), {**self.bake(a), **self.bake(b)})

    def test_protected_parcel_and_calibrated_shop_do_not_move_a_home(self):
        a, b = self.site(0), self.site(84)
        expected = self.bake(a)[a[1]["id"]]
        outlines = {row["id"]: row for _, row in (a, b)}
        census = {"splits": {"open": {"buildings": [a[0], b[0]]}}}
        with tempfile.TemporaryDirectory() as folder:
            grammar = Path(folder) / "shop.json"
            grammar.write_text(json.dumps({"buildings": {b[1]["id"]: {"consensus": {"shop_bays": 2}}}}))
            records, _, _ = bh.bake_houses(census, outlines, lambda x, z: 500 + (x - 510000) * 0.14,
                                            mode="calibrated", grammar_v2_paths=[grammar])
            self.assertEqual(records[1]["shopBays"], 2)
            self.assertEqual(records[0]["corner"], expected["corner"])
            self.assertEqual(records[0]["toward"], expected["toward"])
        b[0]["neighbourhood"] = hc.HELD_OUT
        self.assertEqual(self.bake(a, b)[a[1]["id"]], expected)

    def test_reserve_width_for_the_fixed_neighbour_first(self):
        for reverse in (False, True):
            sites = [self.site(0), self.site(80, width=84), self.site(159, streets=("front", "right"), depth=80)]
            if reverse:
                sites = [self.site(0, streets=("front", "left"), depth=80), self.site(85, width=84), self.site(159)]
            out = self.bake(*reversed(sites))
            ends = [self.ends(out[row["id"]]) for _, row in sites]
            for left, right in zip(ends, ends[1:]):
                self.assertLessEqual(left[1] - right[0], 2)
            self.assertGreaterEqual(ends[1][1] - ends[1][0], 77.5)

    def test_trim_preserves_observed_columns_across_width_threshold(self):
        a, b = self.site(0, width=71), self.site(63)
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "grammar.json"
            path.write_text(json.dumps({"buildings": {a[0]["id"]: {"consensus": {"upper_cols": 4}}}}))

            def first(*sites):
                census = {"splits": {"open": {"buildings": [site[0] for site in sites]}}}
                outlines = {row["id"]: row for _, row in sites}
                records, _, _ = bh.bake_houses(census, outlines, lambda x, z: 500,
                                                mode="calibrated", grammar_v2_paths=[path])
                return records[0]

            own, fitted = first(a), first(a, b)
        self.assertEqual(own["bayCols"], 4)
        self.assertLess(self.ends(fitted)[1] - self.ends(fitted)[0], 70)
        self.assertEqual(own, dict(fitted, toward=own["toward"]))

    def test_resolved_shop_does_not_participate(self):
        a, b = self.site(0), self.site(84, width=93)
        census = {"splits": {"open": {"buildings": [a[0], b[0]]}}}
        outlines = {row["id"]: row for _, row in (a, b)}
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "observed.json"
            front = {"front": 0, "primary": True, "views": [view("front", ground="shop")]}
            path.write_text(json.dumps({"split": "open", "synthetic": False, "buildings": [
                {"id": b[0]["id"], "neighbourhood": b[0]["neighbourhood"], "fronts": [front]}]}))
            records, _, _ = bh.bake_houses(census, outlines, lambda x, z: 500,
                                            mode="calibrated", observations_paths=[path])
            self.assertIn(records[1]["trade"], ("grocery", "cafe"))
            self.assertEqual(self.ends(records[0]), (510000, 510090))
            self.assertEqual(self.ends(records[1]), (510084, 510177))
        b[0]["tile_shop"] = True
        self.assertEqual(self.bake(a, b), {**self.bake(a), **self.bake(b)})

    def test_unsatisfied_width_budget_keeps_both_plans_and_reports_the_pair(self):
        a, b = self.site(0, width=52), self.site(46, width=52)
        lots = [bh.fit_lot_rect(building, row)[0] for building, row in (a, b)]
        before = [dict(lot) for lot in lots]
        self.assertEqual(bh._fit_shared_boundaries(lots), {"constrained": 1})
        self.assertEqual(lots, before)
        self.assertEqual(self.bake(a, b), {**self.bake(a), **self.bake(b)})

    def test_joined_wings_are_fixed_as_a_unit_and_never_fit_to_each_other(self):
        lots = [bh.fit_lot_rect(b, row)[0] for b, row in (self.site(0), self.site(84), self.site(168))]
        a, b, c = lots
        for i, lot in enumerate((a, b)):
            lot.update(wing_index=i, wing_count=2, replaces=a["replaces"], wing_seams=4 if not i else 2)
        wings = [dict(a), dict(b)]
        bh._fit_shared_boundaries(lots)
        self.assertEqual([a, b], wings)
        self.assertGreaterEqual(c["corner"][0], 510172)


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

    def test_a_hill_behind_a_home_costs_it_no_storey_and_a_fall_behind_it_adds_none(self):
        # The same 9.2 m home of #3295 on a level street. Only the ground behind it differs.
        facts = dict(hood="Noe Valley", year_built=1925, era="1907-1929", use="apartments", units=7, storeys_assessor=2, storeys_measured=3)
        front = 668000.0

        def floors(behind, eave_m, **more):
            """Upper storeys of the lot whose ground is `behind` cells over the street at its back."""
            base = 500 + min(behind, 0)
            verts = make_rect_verts(518000, 668000, 120, 180, street_sides=("front",), eave_abs=base + int(eave_m * 10))
            outline = make_outline_row(verts, base=base)
            bld = make_building_from_outline(0, outline, **{**facts, **more}, eave_m=eave_m, front_rise_m=0.0, site_relief_m=abs(behind) / 10)
            lot, reason = bh.fit_lot_rect(bld, outline)
            self.assertIsNone(reason)
            ground_at = lambda x, z: 500.0 + behind * min(1.0, max(0.0, (z - front) / 180.0))
            foot, ground = bh.sample_lot_ground(lot["corner"], lot["along"], lot["back"], lot["width_cells"], lot["depth_cells"], ground_at, streets=lot["streets"])
            self.assertLessEqual(max(ground["front"]) - min(ground["front"]), 10)
            return bh.map_house_record(bld, outline, lot, foot, ground)[0]["floors"]

        self.assertEqual(floors(0, 9.2), 2)
        self.assertEqual(floors(19, 9.2), 2, "a hill behind")
        self.assertEqual(floors(-19, 9.2), 1, "7.3 m over the street, and a fall behind")
        self.assertEqual(floors(19, 8.4), 1, "two storeys under a low eave")
        self.assertEqual(floors(19, 9.2, use="office", units=0), 1, "an office of two tall storeys")

    def test_corner_stoop_requests_windows_without_changing_the_ground_use(self):
        verts = make_rect_verts(518000, 668000, 120, 180, street_sides=("front", "left"), eave_abs=576)
        rec, _ = self._fit_and_map(
            3, verts=verts, year_built=1898, era="to-1906", use="house", units=1, storeys_assessor=2,
            storeys_measured=2, eave_m=7.6, width_m=7.6, place_categories=[], registered_naics=[],
        )
        self.assertEqual((rec["trade"], rec["floors"], rec.get("sideGround")), ("stoop", 1, "windows"))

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

    def test_wall_ci_calibrated_and_tile_survey_fallback_and_detail_flags(self):
        # Unobserved priors-only keeps raw BAY1 tile wall palette byte (`ci = 63`).
        rec_survey, meta_survey = self._fit_and_map(
            10, wall=bt.PLASTER | (63 << 8), base=520, year_built=1920, era="1907-1929",
            use="apartments", units=16, storeys_assessor=5, storeys_measured=5, eave_m=17.0, width_m=18.0,
        )
        self.assertEqual(rec_survey["wallCi"], 63)
        self.assertEqual(meta_survey["wall_ci_source"], "tile_survey")
        self.assertEqual(rec_survey["eave2dm"], 85)  # 170 cells / 2 = 85
        # Check fire_escape bit (0x40) on 1920s 5-storey apartment block.
        self.assertTrue(bool(rec_survey["detailFlags"] & bh.DETAIL_FIRE_ESCAPE))

        # Tile wall byte > 247 (reserved glazing) falls back to 0 (scheme).
        rec_glaze, meta_glaze = self._fit_and_map(
            11, wall=bt.GLASS | (252 << 8), year_built=1965, era="1946-1979", use="office",
            units=0, storeys_assessor=3, storeys_measured=3, eave_m=10.0, width_m=15.0,
        )
        self.assertEqual(rec_glaze["wallCi"], 0)
        self.assertEqual(meta_glaze["wall_ci_source"], "scheme")

        # Calibrated crop colour overrides tile survey byte AND sets dark_base + square bay + parapet + ribbon flags.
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


class ResidentialCornerTests(unittest.TestCase):
    def bake(self, *, left=False, width=240, depth=70, flank=40, end_start=0, opposite=0, notch=False, calibrated=False,
             use="flats", single=True, corner=True, slope=0, center=False, shop=False, rotated=False):
        # Two short pieces outvote a continuous street end in the census wall ranking.
        start = width // 3 if center else 0
        vertices = [(start, 0, 3), (start + flank, 0, 0), (width - flank, 0, 3)]
        if start:
            vertices.insert(0, (0, 0, 0))
        if end_start:
            vertices.append((width, 0, 0))
        vertices.extend([(width, end_start, 0 if left else 3), (width, depth, 0)])
        if notch:
            vertices.extend([(140, depth, 0), (140, 20, 0), (110, 20, 0), (110, depth, 0)])
        vertices.append((0, depth, 3 if left or opposite else 0))
        if 0 < opposite < depth:
            vertices.append((0, depth - opposite, 0))
        if rotated:
            vertices = [(3 * a - o, a + 3 * o, f) for a, o, f in vertices]
        outline = make_outline_row([[200000 + x, 300000 + z, f] for x, z, f in vertices])
        scale = math.sqrt(10) if rotated else 1
        house = make_building_from_outline(1, outline, width_m=width * scale / 10, depth_m=depth * scale / 10,
                                           use=use, eave_m=12)
        house.update(corner=corner, tile_shop=shop)
        if not single:
            house["parcel"]["status"] = "multiple"
        ground = lambda x, z: 500 + (z - 300000) * slope
        if calibrated:
            lot, reason = bh.fit_lot_rect(house, outline)
            self.assertIsNone(reason)
            foot, knots = bh.sample_lot_ground(lot["corner"], lot["along"], lot["back"], lot["width_cells"],
                                              lot["depth_cells"], ground, streets=lot["streets"])
            grammar = {"consensus": {"upper_cols": 8, "twin_bays": True}}
            return bh.map_house_record(house, outline, lot, foot, knots, mode="calibrated", grammar_v2_row=grammar)[0]
        records, _, _ = bh.bake_houses({"buildings": [house]}, {house["id"]: outline}, ground)
        self.assertEqual(len(records), 1)
        return records[0]

    def test_turn_either_way_and_keep_survey_and_grade(self):
        for left in (False, True):
            with self.subTest(left=left):
                before = self.bake(left=left, slope=0.1, corner=False)
                after = self.bake(left=left, slope=0.1)
                self.assertEqual(after["depth"], 240)
                self.assertEqual(after["corner"], [200000, 300070] if left else [200240, 300000])
                self.assertEqual(after["toward"], [200000, 300000] if left else [200240, 300070])
                self.assertEqual(after["streets"], ["front", "right" if left else "left"])
                for field in ("replaces", "seed", "foot", "floors", "trade", "eave2dm"):
                    self.assertEqual(before[field], after[field])
                g = before["ground"]
                expected = (dict(front=g["left"][::-1], back=g["right"][::-1], left=g["back"], right=g["front"])
                            if left else dict(front=g["right"], back=g["left"], left=g["front"][::-1], right=g["back"][::-1]))
                self.assertEqual(after["ground"], expected)

    def test_house_with_partial_street_end_on_a_downhill(self):
        r = self.bake(use="house", end_start=10, slope=-0.12)
        self.assertEqual(r["streets"], ["front", "left"])
        self.assertLess(r["ground"]["front"][-1], r["ground"]["front"][0])

    def test_turn_about_loaded_endpoint(self):
        # 76 * sqrt(10) cells rounds to 240.3 on wire and 240.25 in the loaded plan.
        r = self.bake(width=76, depth=22, flank=13, rotated=True)
        self.assertEqual(r["corner"], [200227.9, 300076])
        self.assertEqual(r["depth"], 240.3)

    def test_flank_window_counts_stay_with_the_observed_front(self):
        old = self.bake(calibrated=True, center=True)
        self.assertEqual(old["bayCols"], 8)
        self.assertTrue(old["ornament"] & bh.ORN_TWIN_BAYS)
        turned = self.bake(calibrated=True)
        self.assertEqual(turned["depth"], 240)
        self.assertNotIn("bayCols", turned)
        self.assertFalse(turned.get("ornament", 0) & bh.ORN_TWIN_BAYS)

    def test_street_wall_must_reach_the_stair_center(self):
        self.assertEqual(self.bake(end_start=13)["depth"], 240)
        self.assertEqual(self.bake(end_start=14)["depth"], 70)

    def test_preserve_other_fronts(self):
        for case in (dict(corner=False), dict(single=False), dict(use="mixed"), dict(shop=True),
                     dict(notch=True), dict(opposite=70), dict(opposite=28), dict(center=True), dict(end_start=30), dict(flank=54),
                     dict(slope=0.3), dict(slope=-0.3), dict(width=150), dict(depth=78),
                     dict(end_start=55), dict(use="apartments"), dict(use="shops")):
            with self.subTest(case=case):
                self.assertEqual(self.bake(**case)["corner"], [200000, 300000])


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
            self.assertEqual(by_id[b_noe["id"]]["wallCi"], 37)  # untouched tile survey colour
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
            tile = {"path": "0_0.bay", "sha256": hashlib.sha256(tile_path.read_bytes()).hexdigest()}
            manifest.write_text(json.dumps({"levels": [{"level": 0, "tiles": {"0_0": tile}}]}))
            release = hashlib.sha256(manifest.read_bytes()).hexdigest()
            pin = root / "current.json"
            pin.write_text(json.dumps({"release": release, "manifest": "manifest.json"}))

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
            census_path.write_text(json.dumps({"version": 1, "release": release, "splits": {"clay_powell": {"buildings": [bld]}}}))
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
            self.assertEqual(summary_doc["census_sha256"], hashlib.sha256(census_path.read_bytes()).hexdigest())

            args = ["--manifest", str(census_path), "--release", str(root), "--pin", str(pin), "--out", str(root / "wrong.json")]
            pin.write_text(json.dumps({"release": "other", "manifest": "manifest.json"}))
            with self.assertRaisesRegex(ValueError, "release"):
                bh.main(args)
            pin.write_text(json.dumps({"release": release, "manifest": "manifest.json"}))
            original = manifest.read_bytes()
            manifest.write_bytes(original + b" ")
            with self.assertRaisesRegex(ValueError, "manifest"):
                bh.main(args)
            manifest.write_bytes(original)
            tile_path.write_bytes(tile_path.read_bytes() + b"x")
            with self.assertRaisesRegex(ValueError, "tile"):
                bh.main(args)
            self.assertFalse((root / "wrong.json").exists())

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
    def test_single_home_is_an_explicit_boolean_and_can_be_the_only_extra(self):
        house = {
            "id": "home", "replaces": [0, 0, 80, 180],
            "corner": [0, 0], "toward": [80, 0], "depth": 180,
            "style": "StuccoApartment", "trade": "garages", "floors": 1, "streets": ["front"],
            "foot": 400, "seed": 620, "wallCi": 36, "eave2dm": 36,
            "ground": {s: [0] * 9 for s in bh.SIDES},
        }
        legacy = bh.encode_hse1_bytes([house])
        self.assertEqual(bh.encode_hse1_bytes([dict(house, singleHome=False)]), legacy)
        row = dict(house, singleHome=True)
        data = bh.encode_hse1_bytes([row])
        self.assertEqual(data, legacy + b"HSX2" + bytes([1, 0, 0, 0]) + bytes(15) + b"\1")
        self.assertTrue(bh.decode_hse1_bytes(data)[0]["singleHome"])
        script = "import {encodeHouses} from './engine/sf/houses.ts'; process.stdout.write(encodeHouses(JSON.parse(process.argv[1])))"
        self.assertEqual(subprocess.check_output(["node", "--input-type=module", "-e", script, json.dumps([row])], cwd=REPO), data)
        for invalid in [1, "true", None]:
            with self.assertRaises(ValueError):
                bh.encode_hse1_bytes([dict(house, singleHome=invalid)])
        with self.assertRaises(ValueError):
            bh.decode_hse1_bytes(data[:-1] + bytes([64]))
        self.assertEqual(bh.decode_hse1_bytes(data[:-1] + bytes([1 | 5 << 1]))[0]["roofLight"], 5)

    def test_measured_gable_rise_round_trips_and_requires_a_gable(self):
        house = {
            "id": "low_gable", "replaces": [0, 0, 85, 174],
            "corner": [0, 0], "toward": [85, 0], "depth": 174,
            "style": "ModernFlat", "trade": "garages", "floors": 1, "streets": ["front"],
            "foot": 230, "seed": 48, "eave2dm": 29, "roofExtra": bh.ROOF_EXTRA_GABLE_PEAK,
            "ground": {s: [0] * 9 for s in bh.SIDES},
        }
        legacy = bh.encode_hse1_bytes([house])
        self.assertEqual(legacy[-2:], b"\0\0")
        script = """
          import { encodeHouses } from './engine/sf/houses.ts'
          const rows = JSON.parse(process.argv[1])
          process.stdout.write(JSON.stringify(rows.map(r => {
            try { return encodeHouses([r]).toString('hex') }
            catch { return null }
          })))
        """
        rows = [dict(house, gableRiseDm=n) for n in (0, 10, 19, 30, 9, 31, -1, 18.5, True)]
        rows.append(dict(house, roofExtra=0, gableRiseDm=18))
        raw = subprocess.check_output(["node", "--input-type=module", "-e", script, json.dumps(rows)], cwd=REPO)
        encoded = json.loads(raw)
        for row, out in zip(rows[:4], encoded[:4], strict=True):
            rise = row["gableRiseDm"]
            data = bh.encode_hse1_bytes([row])
            self.assertEqual(data, legacy[:-2] + bytes([rise, 0]))
            self.assertEqual(bh.decode_hse1_bytes(data)[0].get("gableRiseDm", 0), rise)
            self.assertEqual(out, data.hex())
        for row, out in zip(rows[4:], encoded[4:], strict=True):
            with self.assertRaises(ValueError):
                bh.encode_hse1_bytes([row])
            self.assertIsNone(out)
        for suffix in (b"\x1f\0", b"\x12\1"):
            with self.assertRaises(ValueError):
                bh.decode_hse1_bytes(legacy[:-2] + suffix)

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

            # Verify Node `houses.ts` matches Python byte-for-byte from BOTH `.json` and pre-encoded `.hse1`.
            script = (
                "import { encodeHouses, readHouses, STYLES, TRADES } from './engine/sf/houses.ts';"
                f"const fromJson = encodeHouses(readHouses({json.dumps(str(json_path))}));"
                f"const fromBin = encodeHouses(readHouses({json.dumps(str(hse_path))}));"
                "if (!fromJson.equals(fromBin)) throw new Error('json vs bin mismatch');"
                "if (STYLES.length !== 5 || TRADES.length !== 5) throw new Error('bad style/trade table');"
                "process.stdout.write(fromJson.toString('hex'));"
            )
            res = subprocess.run(["node", "--input-type=module", "-e", script], cwd=REPO, check=True, capture_output=True, text=True)
            self.assertEqual(bytes.fromhex(res.stdout), py_bytes)

            # Also verify CLI `node engine/sf/houses.ts write <out> <in>` works on both JSON and binary inputs.
            subprocess.run(["node", "engine/sf/houses.ts", "write", str(cli_out), str(json_path)], cwd=REPO, check=True)
            self.assertEqual(cli_out.read_bytes(), py_bytes)
            subprocess.run(["node", "engine/sf/houses.ts", "write", str(cli_out), str(hse_path)], cwd=REPO, check=True)
            self.assertEqual(cli_out.read_bytes(), py_bytes)

            # Verify houses.ts rejects invalid wallCi > 247, floors > 10, unknown style/trade, and missing front.
            bad_script = (
                "import { encodeHouses } from './engine/sf/houses.ts';"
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

        # 3. HSX1 trailing section + secondary wing (streets=[]) matches Node `houses.ts` byte-for-byte.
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
                "import { encodeHouses, readHouses } from './engine/sf/houses.ts';"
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

    def test_blind_fixes_lime_green_canopy_neighbor_eave_bleed_and_pre1930_bays(self):
        # 1. Aerial lime-green tree-canopy bleed (hue 5..6, ci=66/67/77) is rejected on stucco, brick, and Edwardian.
        for style, clad in (("StuccoApartment", "stucco"), ("BrickCommercial", "brick"), ("Edwardian", "stucco"), ("VictorianFlat", "clapboard")):
            self.assertEqual(bh._sanitize_tile_wall_ci(66, style, cladding=clad), 0)
            self.assertEqual(bh._sanitize_tile_wall_ci(67, style, cladding=clad), 0)
            self.assertEqual(bh._sanitize_tile_wall_ci(77, style, cladding=clad), 0)
        # Authentic warm cream/buff (`hue 3`, ci=47) and terracotta brick (`hue 1`, ci=27) stay preserved.
        self.assertEqual(bh._sanitize_tile_wall_ci(47, "StuccoApartment", cladding="stucco"), 47)
        self.assertEqual(bh._sanitize_tile_wall_ci(27, "BrickCommercial", cladding="brick"), 27)

        # 2. Neighbor lidar-bleed guard: low 1-storey warehouse (`st_ass=1`, interior roof p50=6.6, p90=7.2)
        #    with perimeter EAVE bleeding to 12.7 m from a tall neighbor clamps to interior p50 and stays 1 storey!
        v = make_rect_verts(518400, 668800, 140, 140, street_sides=("front",), eave_abs=627)
        o = make_outline_row(v, base=500, wall=bt.PLASTER | (67 << 8))
        o["roof_stats"] = (6.0, 6.6, 7.2)
        b_low = make_building_from_outline(20, o, hood="Pacific Heights", year_built=1901, era="to-1906", use="shops", units=1, storeys_assessor=1, storeys_measured=4, eave_m=12.7, width_m=14.0)
        enr = bh._enrich_building(b_low, o)
        self.assertTrue(enr["facts"].get("eave_clamped_from_roof"))
        self.assertAlmostEqual(enr["facts"]["eave_m"], 6.6, places=1)
        self.assertEqual(hp.estimate_floors(enr), 1)

        # 3. Pre-1930 medium apartment (10 units, 11 m wide) gets canted bays, and post-1945 3-unit mixed building
        #    with no retail places gets garage ground + 3 storeys (not fake 2-storey grocery).
        b_apt = make_building_from_outline(21, o, hood="Pacific Heights", year_built=1929, era="1907-1929", use="apartments", units=10, storeys_assessor=3, storeys_measured=3, eave_m=11.0, width_m=11.1)
        self.assertEqual(hp.predict_prior(b_apt)["rules"]["bay"], "canted")
        b_mix55 = make_building_from_outline(22, o, hood="Pacific Heights", year_built=1955, era="1946-1979", use="mixed", units=3, storeys_assessor=2, storeys_measured=3, eave_m=10.3, width_m=14.0)
        self.assertEqual(hp.predict_prior(b_mix55)["rules"]["ground"], "garage")
        self.assertEqual(hp.estimate_floors(b_mix55), 3)

    def test_step3_side_ground_balconies_roofs_entries_tripartite_and_wire_parity(self):
        # Verify Step 3 blind no-photo rules fire cleanly across SF building archetypes AND match Node houses.ts byte-for-byte.
        with tempfile.TemporaryDirectory() as folder:
            # 1. Corner 1925 Mediterranean stucco apartment lobby -> sideGround="windows" + arched_portal/tripartite/tile_eave or shaped_parapet.
            v_med = make_rect_verts(518400, 668800, 140, 160, street_sides=("front", "left"), eave_abs=610)
            o_med = make_outline_row(v_med, base=500, wall=bt.PLASTER | (47 << 8))
            b_med = make_building_from_outline(30, o_med, hood="Pacific Heights", year_built=1925, era="1907-1929", use="apartments", units=18, storeys_assessor=3, storeys_measured=3, eave_m=11.0, width_m=14.0)

            # 2. Corner 1988 modern residential apartment -> ORN2_BALCONY + sideGround="garages" or "windows".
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

            # 6. Corner 1-storey shops -> the shop goes round the corner: its side street was a blank wall.
            v_sho = make_rect_verts(519400, 668800, 120, 160, street_sides=("front", "left"), eave_abs=550)
            o_sho = make_outline_row(v_sho, base=500, wall=bt.PLASTER | (47 << 8))
            b_sho = make_building_from_outline(35, o_sho, hood="Pacific Heights", year_built=1924, era="1907-1929", use="shops", units=1, storeys_assessor=1, storeys_measured=1, eave_m=5.0, width_m=12.0)

            census = {"version": 1, "release": "rel-s3", "splits": {"multi_neighbourhood_sample": {"buildings": [b_med, b_mod, b_civ, b_ind, b_gar, b_sho]}}}
            outlines = {o["id"]: o for o in (o_med, o_mod, o_civ, o_ind, o_gar, o_sho)}

            recs, raw, summary = bh.bake_houses(
                census,
                outlines,
                lambda x, z: 500.0,
                mode="priors-only",
                splits=["multi_neighbourhood_sample"],
                neighbourhoods=["Pacific Heights"],
                holdout_neighbourhoods=("Noe Valley", "Pacific Heights"),
            )
            self.assertEqual(len(recs), 6)
            by_id = {r["id"]: r for r in recs}

            self.assertEqual(by_id[b_med["id"]].get("sideGround"), "windows")
            self.assertNotEqual(by_id[b_sho["id"]].get("sideGround", "auto"), "plain")
            self.assertTrue(by_id[b_mod["id"]].get("ornament2", 0) & bh.ORN2_BALCONY)
            self.assertEqual(by_id[b_civ["id"]].get("roofExtra"), bh.ROOF_EXTRA_PEDIMENT)
            self.assertEqual(by_id[b_ind["id"]].get("sideGround"), "plain")
            self.assertEqual(by_id[b_gar["id"]].get("entryStyle"), "recessed_alcove")

            # Verify exact Python <-> Node houses.ts byte-for-byte HSX2 parity across all 6 Step 3 records.
            js_path = Path(folder) / "s3.json"
            js_path.write_text(json.dumps(recs))
            node_out = subprocess.check_output(
                [
                    "node",
                    "-e",
                    f"import {{ readFileSync }} from 'node:fs'; import {{ encodeHouses }} from './engine/sf/houses.ts'; "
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

        #    The other way round, an edge measured on an awning (3.6 m under a flat roof of 5.8 m) goes up to the roof,
        #    and the eave of a pitched roof stays where it is.
        for stats, eave in (((5.6, 5.8, 6.8), 5.8), ((5.2, 6.4, 7.6), 3.6)):
            o_low = dict(o_strip, roof_stats=stats)
            b_awning = make_building_from_outline(
                42, o_low, hood="Mission", year_built=1910, era="1907-1929",
                use="shops", units=1, storeys_assessor=1, storeys_measured=1, eave_m=3.6, width_m=7.9,
            )
            self.assertAlmostEqual(bh._enrich_building(b_awning, o_low)["facts"]["eave_m"], eave, places=1)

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


if __name__ == "__main__":
    unittest.main()
