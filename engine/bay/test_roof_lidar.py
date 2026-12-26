"""Unit tests for post-1930 Sunset/Parkside lidar roof classification and wiring (#2580)."""

import sys
import unittest
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent))

import bake_houses as bh
import roof_lidar as rl
from test_bake_houses import make_building_from_outline, make_outline_row, make_rect_verts
from test_bake_traits import sited_building


def _base_building(hood="Sunset/Parkside", parcel_status="single", **facts_overrides):
    b = sited_building(
        1,
        452800,
        716200,
        w=80,
        d=140,
        hood=hood,
        year_built=1939,
        year_status="known",
        use="house",
        storeys_assessor=2,
        storeys_measured=2,
        eave_m=6.6,
        units=1,
    )
    b["parcel"]["status"] = parcel_status
    b["facts"].update(facts_overrides)
    return b


def _synthetic_hip_band_grid(*, rear_z=6.0, band_peak=7.2, spike_col=None, spike_z=None, streets=("front",)):
    """Build a 0.5 m synthetic `(a, o)` roof grid: sloping front band `o in 0..3.5 m` over flat rear deck `o >= 4.0 m`."""
    a = np.arange(0.0, 9.01, 0.5)
    o = np.arange(0.0, 14.01, 0.5)
    z = np.full((len(o), len(a)), rear_z, dtype=np.float64)
    for j, dv in enumerate(o):
        if dv < 0.5:
            z[j, :] = rear_z + 0.10
        elif dv <= 2.0:
            t = (dv - 0.5) / 1.5
            z[j, :] = rear_z + t * (band_peak - rear_z)
        elif dv < 4.0:
            t = max(0.0, 1.0 - (dv - 2.0) / 1.5)
            z[j, :] = rear_z + t * (band_peak - rear_z)
    if spike_col is not None and spike_z is not None:
        z[3:6, spike_col] = spike_z
    eroded = np.zeros_like(z, dtype=bool)
    eroded[2:-2, 2:-2] = True
    return {
        "a": a,
        "o": o,
        "Z": z,
        "eroded": eroded,
        "W": float(a[-1] + 0.5),
        "D": float(o[-1] + 0.5),
        "streets": set(streets),
        "base_cells": 900,
    }


def _synthetic_hipped_grid(*, eave_z=4.6, peak_z=6.6, offset_peak=False):
    """Build a 0.5 m synthetic 4-sided pitched hip roof (`offset_peak=True` triggers v2-only without v1 `fg2/sg2`)."""
    a = np.arange(0.0, 10.01, 0.5)
    o = np.arange(0.0, 14.01, 0.5)
    aa, oo = np.meshgrid(a, o)
    if not offset_peak:
        dist_edge = np.minimum(np.minimum(aa, 10.0 - aa), np.minimum(oo, 14.0 - oo))
        z = eave_z + np.minimum(dist_edge / 4.5, 1.0) * (peak_z - eave_z)
    else:
        # Monotonic 2-axis slope (`|ga| = 0.28`, `|go| = 0.28`, `flat_f = 0`, `coh = 1.0`):
        # triggers `is_hipped_v2`, fails two-sided `fg2`/`sg2` (`is_hipped_v1 = False`).
        z = eave_z + 0.28 * aa + 0.28 * oo
    eroded = np.zeros_like(z, dtype=bool)
    eroded[2:-2, 2:-2] = True
    return {
        "a": a,
        "o": o,
        "Z": z,
        "eroded": eroded,
        "W": float(a[-1] + 0.5),
        "D": float(o[-1] + 0.5),
        "streets": {"front", "left"},
        "base_cells": 500,
    }


class RoofLidarTests(unittest.TestCase):
    def test_eligibility_rejection_reasons(self):
        ok, meta = rl.is_eligible_post1930_sunset(_base_building())
        self.assertTrue(ok)
        self.assertEqual(meta["est_floors"], 2)

        # 1. Outside Sunset/Parkside
        self.assertFalse(rl.is_eligible_post1930_sunset(_base_building(hood="Mission"))[0])
        # 2. Pre-1930 year
        self.assertFalse(rl.is_eligible_post1930_sunset(_base_building(year_built=1925))[0])
        # 3. Uncertain year / multi-building parcel
        self.assertFalse(rl.is_eligible_post1930_sunset(_base_building(year_status="missing"))[0])
        self.assertFalse(rl.is_eligible_post1930_sunset(_base_building(parcel_status="multi"))[0])
        # 4. Ineligible use (apartments / shops)
        self.assertFalse(rl.is_eligible_post1930_sunset(_base_building(use="apartments"))[0])
        self.assertFalse(rl.is_eligible_post1930_sunset(_base_building(use="shops"))[0])
        # 5. Floors > 3
        self.assertFalse(
            rl.is_eligible_post1930_sunset(
                _base_building(storeys_assessor=4, storeys_measured=4, eave_m=13.2)
            )[0]
        )
        # 6. Missing lidar grid -> flat
        res_none = rl.classify_post1930_roof(None, est_floors=2, eave_m=6.6, foot=895)
        self.assertEqual(res_none["cls"], "flat")
        self.assertEqual(res_none["roof_extra"], 0)

    def test_hipped_requires_both_v1_and_v2_and_v2_only_becomes_flat(self):
        g_both = _synthetic_hipped_grid(eave_z=4.6, peak_z=6.6, offset_peak=False)
        r_both = rl.classify_post1930_roof(g_both, est_floors=1, eave_m=6.4, foot=495)
        self.assertEqual(r_both["cls"], "hipped")
        self.assertEqual(r_both["roof_extra"] & 0x0F, rl.ROOF_EXTRA_HIPPED)
        self.assertGreaterEqual((r_both["roof_extra"] >> 4) & 0x0F, 4)

        # Monotonic 2-axis slope triggers v2 `is_hipped_v2` without v1 `fg2/sg2` -> MUST become `flat`, NOT `hip_band`!
        g_v2_only = _synthetic_hipped_grid(eave_z=4.6, peak_z=7.4, offset_peak=True)
        r_v2_only = rl.classify_post1930_roof(g_v2_only, est_floors=2, eave_m=7.4, foot=495)
        self.assertEqual(r_v2_only["cls"], "flat")
        self.assertEqual(r_v2_only["source"], "hipped_v2_only_dropped")
        self.assertEqual(r_v2_only["roof_extra"], 0)

    def test_hip_band_crest_spike_cap_keeps_steep_front_and_clamps_turret_spike(self):
        # Clean steep front (`R046` archetype: cr80 == cr50): cap does not reduce rise.
        g_steep = _synthetic_hip_band_grid(rear_z=6.0, band_peak=7.4)
        r_steep = rl.classify_post1930_roof(g_steep, est_floors=2, eave_m=6.6, foot=898)
        self.assertEqual(r_steep["cls"], "hip_band")
        self.assertEqual(r_steep["roof_extra"] & 0x0F, rl.ROOF_EXTRA_HIP_BAND)
        self.assertAlmostEqual(r_steep["rise_m"], 1.4, places=1)

        # Chimney/turret edge spike (`R068` archetype): capping `cr80 <= cr50 + 0.5` clamps spike.
        g_spike = _synthetic_hip_band_grid(rear_z=6.8, band_peak=7.8, spike_col=slice(1, 6), spike_z=9.0)
        r_uncapped = rl.classify_post1930_roof(g_spike, est_floors=2, eave_m=7.7, foot=898, cap_crest_spike=False)
        r_capped = rl.classify_post1930_roof(g_spike, est_floors=2, eave_m=7.7, foot=898, cap_crest_spike=True)
        self.assertEqual(r_capped["cls"], "hip_band")
        self.assertGreater(r_uncapped["rise_m"], r_capped["rise_m"])
        self.assertLessEqual(r_capped["rise_m"], 1.6)

    def test_adjust_gutter_for_stoop_keeps_crest_invariant_and_rise_floor(self):
        extra_in = rl.ROOF_EXTRA_HIP_BAND | (7 << 4)
        extra_out, e2_out, bump = rl.adjust_gutter_for_stoop(
            extra_in,
            31,
            34,
            trade="garages",
            ground_pattern="garage_stoop",
            hse_floors=1,
            width_m=7.8,
            front_knots=[20] * 9,
        )
        self.assertEqual(bump, 1)
        self.assertEqual(e2_out, 32)
        self.assertEqual(extra_out & 0x0F, rl.ROOF_EXTRA_HIP_BAND)
        self.assertEqual((extra_out >> 4) & 0x0F, 6)
        self.assertEqual(e2_out + ((extra_out >> 4) & 0x0F), 31 + 7)

        # Never shrinks rise below 0.8 m (4 steps).
        extra_min = rl.ROOF_EXTRA_HIP_BAND | (4 << 4)
        extra_out2, e2_out2, bump2 = rl.adjust_gutter_for_stoop(
            extra_min,
            31,
            34,
            trade="garages",
            ground_pattern="garage_stoop",
            hse_floors=1,
            width_m=7.8,
            front_knots=[20] * 9,
        )
        self.assertEqual((extra_out2, e2_out2, bump2), (extra_min, 31, 0))

    def test_bake_houses_end_to_end_sunset_vs_non_sunset_parity(self):
        # 5-lot synthetic tile at 0.5 m (5 cells) resolution:
        #   0: Sunset HipBand, 1: Sunset Hipped (v1 & v2), 2: Sunset v2-only Hipped -> flat,
        #   3: Sunset Flat, 4: Mission HipBand-shaped lidar -> MUST stay byte-identical flat!
        tx0, tz0, tstep, tw = 12800, 12800, 5, 256
        tg = np.full((tw, tw), 560, dtype=np.int16)  # default 6.0 m above base=500

        specs = [
            ("sunset_band", "Sunset/Parkside", 13000, 13000, 80, 140, 2, 6.6),
            ("sunset_hip", "Sunset/Parkside", 13200, 13000, 100, 140, 1, 6.4),
            ("sunset_v2only", "Sunset/Parkside", 13400, 13000, 100, 140, 2, 7.4),
            ("sunset_flat", "Sunset/Parkside", 13600, 13000, 80, 140, 2, 6.0),
            ("mission_band", "Mission", 13800, 13000, 80, 140, 2, 6.6),
        ]
        # Paint each lot's synthetic roof into tg
        for gj in range(tw):
            pz = tz0 + gj * tstep
            for gi in range(tw):
                px = tx0 + gi * tstep
                for tag, _hood, x0, z0, w, d, _fl, _em in specs:
                    if x0 - 10 <= px <= x0 + w + 10 and z0 - 10 <= pz <= z0 + d + 10:
                        a_m = (px - x0) / 10.0
                        o_m = (pz - z0) / 10.0
                        if tag in ("sunset_band", "mission_band"):
                            if 0.5 <= o_m <= 2.0:
                                val = 6.0 + 1.4 * (o_m - 0.5) / 1.5
                            elif 2.0 < o_m <= 3.5:
                                val = 7.4 - 1.4 * (o_m - 2.0) / 1.5
                            else:
                                val = 6.0
                            tg[gj, gi] = int(round(500 + val * 10.0))
                        elif tag == "sunset_hip":
                            de = min(a_m, w / 10.0 - a_m, o_m, d / 10.0 - o_m)
                            val = 4.6 + min(max(0.0, de) / 4.5, 1.0) * 2.0
                            tg[gj, gi] = int(round(500 + val * 10.0))
                        elif tag == "sunset_v2only":
                            val = 4.6 + 0.28 * max(0.0, a_m) + 0.28 * max(0.0, o_m)
                            tg[gj, gi] = int(round(500 + val * 10.0))
                        elif tag == "sunset_flat":
                            tg[gj, gi] = 560

        tname = f"{13000 // bh.hc.TILE}_{13000 // bh.hc.TILE}"
        top_tiles = {tname: (tstep, tw, tx0, tz0, tg)}

        outlines_by_id = {}
        buildings = []
        id_by_tag = {}
        for idx, (tag, hood, x0, z0, w, d, fl, eave_m) in enumerate(specs, 1):
            verts = make_rect_verts(x0, z0, w, d, angle_deg=0.0, street_sides=("front",))
            orow = make_outline_row(verts, base=500)
            b = make_building_from_outline(
                idx,
                orow,
                hood=hood,
                year_built=1941,
                year_status="known",
                use="house",
                storeys_assessor=fl,
                storeys_measured=fl,
                eave_m=eave_m,
                units=1,
            )
            b["parcel"]["status"] = "single"
            outlines_by_id[orow["id"]] = orow
            buildings.append(b)
            id_by_tag[tag] = orow["id"]

        ground_grids = bh.hc.Ground()
        manifest = {"version": 1, "release": "test", "config": {}, "splits": {"test": {"buildings": buildings}}}

        rec_on, _, _ = bh.bake_houses(
            manifest, outlines_by_id, ground_grids, mode="priors-only", splits=["test"], top_tiles=top_tiles
        )
        rec_off, _, _ = bh.bake_houses(
            manifest, outlines_by_id, ground_grids, mode="priors-only", splits=["test"], top_tiles={}
        )
        by_on = {r["id"]: r for r in rec_on}
        by_off = {r["id"]: r for r in rec_off}

        self.assertEqual(by_on[id_by_tag["sunset_band"]].get("roofExtra", 0) & 0x0F, rl.ROOF_EXTRA_HIP_BAND)
        self.assertEqual(by_on[id_by_tag["sunset_hip"]].get("roofExtra", 0) & 0x0F, rl.ROOF_EXTRA_HIPPED)
        self.assertEqual(by_on[id_by_tag["sunset_v2only"]].get("roofExtra", 0), 0)
        self.assertEqual(by_on[id_by_tag["sunset_flat"]].get("roofExtra", 0), 0)
        # Non-Sunset (Mission) MUST stay 100% byte-identical!
        self.assertEqual(by_on[id_by_tag["mission_band"]], by_off[id_by_tag["mission_band"]])
        self.assertEqual(by_on[id_by_tag["mission_band"]].get("roofExtra", 0), 0)

    def test_streetless_rear_wing_stays_flat_at_pre_lidar_gutter(self):
        # L-shaped Sunset/Parkside house: primary front wing (`streets=["front"]`) gets `HipBand`,
        # while the streetless rear wing (`_w1`, `streets=[]`) MUST stay flat (`roofExtra=0`) at its
        # exact pre-lidar gutter (`eave2dm` identical to `top_tiles={}`).
        tx0, tz0, tstep, tw = 12800, 12800, 5, 256
        tg = np.full((tw, tw), 560, dtype=np.int16)
        x0, z0 = 13000, 13000
        for gj in range(tw):
            pz = tz0 + gj * tstep
            for gi in range(tw):
                px = tx0 + gi * tstep
                if x0 - 10 <= px <= x0 + 210 and z0 - 10 <= pz <= z0 + 210:
                    o_m = (pz - z0) / 10.0
                    if 0.5 <= o_m <= 2.0:
                        val = 6.0 + 1.4 * (o_m - 0.5) / 1.5
                    elif 2.0 < o_m <= 3.5:
                        val = 7.4 - 1.4 * (o_m - 2.0) / 1.5
                    else:
                        val = 6.0
                    tg[gj, gi] = int(round(500 + val * 10.0))

        l_verts = [
            [x0, z0, 3],
            [x0 + 200, z0, 3],
            [x0 + 200, z0 + 80, 0],
            [x0 + 80, z0 + 80, 0],
            [x0 + 80, z0 + 200, 0],
            [x0, z0 + 200, bh.hc.RING_END],
        ]
        orow = make_outline_row(l_verts, base=500)
        b = make_building_from_outline(
            1,
            orow,
            hood="Sunset/Parkside",
            year_built=1941,
            year_status="known",
            use="house",
            storeys_assessor=2,
            storeys_measured=2,
            eave_m=6.6,
            units=1,
        )
        b["parcel"]["status"] = "single"
        top_tiles = {f"{x0 // bh.hc.TILE}_{z0 // bh.hc.TILE}": (tstep, tw, tx0, tz0, tg)}
        manifest = {"version": 1, "release": "test", "config": {}, "splits": {"test": {"buildings": [b]}}}
        ground_grids = bh.hc.Ground()

        rec_on, _, _ = bh.bake_houses(
            manifest, {orow["id"]: orow}, ground_grids, mode="priors-only", splits=["test"], top_tiles=top_tiles
        )
        rec_off, _, _ = bh.bake_houses(
            manifest, {orow["id"]: orow}, ground_grids, mode="priors-only", splits=["test"], top_tiles={}
        )
        by_on = {r["id"]: r for r in rec_on}
        by_off = {r["id"]: r for r in rec_off}

        prim_id = orow["id"]
        wing_id = f"{prim_id}_w1"
        self.assertIn(wing_id, by_on)
        self.assertEqual(by_on[wing_id]["streets"], [])
        self.assertEqual(by_on[prim_id].get("roofExtra", 0) & 0x0F, rl.ROOF_EXTRA_HIP_BAND)
        self.assertEqual(by_on[wing_id].get("roofExtra", 0), 0)
        self.assertEqual(by_on[wing_id]["eave2dm"], by_off[wing_id]["eave2dm"])
        self.assertEqual(by_on[wing_id], by_off[wing_id])

    def test_garage_stoop_door_and_rise_matches_rust_parity_matrix(self):
        # Exact 13-case parity matrix mirrored in
        # `engine/core/src/houses/tests.rs::garage_stoop_door_and_rise_matches_python_roof_lidar_parity_matrix`:
        # (width_cm, hse_floors, eave_2dm, front_knots, bay_at_cells_or_None, expected_door_q, expected_stoop_rise_q).
        slope_up_right = [0, 8, 16, 24, 32, 40, 48, 56, 64]
        slope_mid = [0, 5, 10, 15, 20, 25, 30, 35, 40]
        cases = [
            (780, 1, 31, [0] * 9, None, 52, 32),
            (780, 1, 31, [10] * 9, None, 52, 32),
            (780, 1, 31, [18] * 9, None, 52, 24),
            (780, 1, 31, [28] * 9, None, 52, 24),
            (780, 1, 31, [38] * 9, None, 52, 16),
            (780, 1, 31, [48] * 9, None, 52, 16),
            (780, 1, 31, [58] * 9, None, 52, 0),
            (1000, 1, 31, slope_mid, None, 200, 24),
            (780, 1, 32, slope_up_right, 20.0, 260, 16),
            (780, 1, 32, slope_up_right, 58.0, 52, 32),
            (780, 1, 32, slope_up_right, 39.0, 52, 32),
            (800, 2, 46, [25] * 9, None, 52, 32),
            (800, 2, 45, [25] * 9, None, 52, 24),
        ]
        for w_cm, fl, e2, knots, bay_at, want_door, want_rise in cases:
            bays = [{"side": "front", "at": bay_at, "w": 32.0, "out": 7.0, "shape": "square"}] if bay_at is not None else []
            door_q, _avail_gh, rise_q = rl.garage_stoop_door_and_rise_q(
                hse_floors=fl,
                width_m=w_cm / 100.0,
                eave_2dm=e2,
                front_knots=knots,
                outline_bays=bays,
            )
            self.assertEqual(
                (door_q, rise_q),
                (want_door, want_rise),
                f"Python/Rust stoop drift for w_cm={w_cm} fl={fl} e2={e2} knots0={knots[0]} bay_at={bay_at}",
            )


if __name__ == "__main__":
    unittest.main()
