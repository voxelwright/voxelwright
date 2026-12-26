"""Unit and JS round-trip parity tests for the deterministic ARC1 building-trait baker (`engine/bay/bake_traits.py`, #2580).

No model runs, no browser launches, and nothing outside the repository is read."""

import contextlib
import io
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import numpy as np
from PIL import Image

import bake_traits as bt
import house_census as hc
import house_observe as ho
import house_priors as hp
import house_views as hv
from test_house_observe import building as base_building, view

REPO = Path(__file__).resolve().parents[2]


def sited_building(idx, x0, z0, w=80, d=160, hood="Chinatown", **facts):
    """Census row with real packed `bounds` matching `houses::record::key` bit-for-bit."""
    bounds = [x0, z0, x0 + w, z0 + d]
    key = hc.pack_key(bounds)
    row = base_building(idx, hood=hood, **facts)
    row["id"] = f"{key:016x}"
    row["bounds"] = bounds
    row["extent"] = [x0, z0, w, d]
    return row


def make_crop_files(root, name, wall_rgb, trim_rgb=None, base_rgb=None, size=(96, 120)):
    """Create synthetic rectified crop + binary mask PNGs inside a temp directory."""
    w, h = size
    img = np.zeros((h, w, 3), dtype=np.uint8)
    img[:, :] = wall_rgb
    if trim_rgb is not None:
        # Paint vertical trim frames (20% of pixels, outside TRIM_APART from wall).
        img[12:h - 12, 10:22] = trim_rgb
        img[12:h - 12, w - 22:w - 10] = trim_rgb
    if base_rgb is not None:
        img[int(h * 0.72):, :] = base_rgb
    msk = np.zeros((h, w), dtype=np.uint8)
    msk[6:h - 4, 6:w - 6] = 255
    crops = root / "crops"
    crops.mkdir(parents=True, exist_ok=True)
    rect_rel = f"crops/{name}-rectified.png"
    mask_rel = f"crops/{name}-rectified_mask.png"
    Image.fromarray(img).save(root / rect_rel)
    Image.fromarray(msk).save(root / mask_rel)
    return {"rectified": rect_rel, "rectified_mask": mask_rel}


class ColourMapping(unittest.TestCase):
    def test_lab_to_kind_encodes_exact_rust_material_and_palette_bytes(self):
        cases = (
            ("brick", (118, 72, 50), bt.BRICK),
            ("stucco", (166, 154, 140), bt.PLASTER),
            ("clapboard", (184, 178, 158), bt.WOOD),
            ("slats", (92, 78, 66), bt.WOOD),
            ("concrete", (132, 132, 131), bt.CONCRETE),
            ("stone", (152, 146, 136), bt.CONCRETE),
            ("glass", (100, 114, 126), bt.GLASS),
        )
        pal_lab = bt.engine_palette_lab()
        for skin, rgb, want_mat in cases:
            k = bt.srgb_to_kind(rgb, skin)
            mat, ci = k & 15, (k >> 8) & 255
            self.assertEqual(mat, want_mat, skin)
            self.assertTrue(1 <= ci <= 255, skin)
            # Muted walls must never snap to neon tone 4.
            if ci >= 16:
                self.assertNotEqual((ci - 16) % 10, 4, (skin, ci))
            target_lab = hv.lab(hv.linear(np.array(rgb, dtype="f4")))
            de = float(np.linalg.norm(pal_lab[ci] - target_lab))
            self.assertLess(de, 18.0, (skin, rgb, ci, de))

    def test_light_dark_and_matched_trim_sampling_and_fallback(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            # Dark brick wall + crisp light trim
            files_light = make_crop_files(root, "b-light", wall_rgb=(92, 68, 52), trim_rgb=(205, 198, 184))
            img = np.asarray(Image.open(root / files_light["rectified"]))
            msk = np.asarray(Image.open(root / files_light["rectified_mask"])) > 127
            got_light = bt.sample_view_colours(img, msk, trim_hint="light")
            self.assertIsNotNone(got_light)
            self.assertIsNotNone(got_light["trim_lab"])
            self.assertGreater(got_light["trim_lab"][0], got_light["wall_lab"][0] + 20.0)

            # Light stucco wall + dark charcoal trim + dark ground base
            files_dark = make_crop_files(root, "b-dark", wall_rgb=(172, 162, 146), trim_rgb=(54, 52, 50), base_rgb=(58, 56, 54))
            img_d = np.asarray(Image.open(root / files_dark["rectified"]))
            msk_d = np.asarray(Image.open(root / files_dark["rectified_mask"])) > 127
            got_dark = bt.sample_view_colours(img_d, msk_d, trim_hint="dark")
            self.assertLess(got_dark["trim_lab"][0], got_dark["wall_lab"][0] - 20.0)
            self.assertIsNotNone(got_dark["base_lab"])
            self.assertTrue(got_dark["base_checked"])

            # Occluded ground band skips dark base sampling so prior base fallback survives.
            got_occ = bt.sample_view_colours(img_d, msk_d, occluded=("ground",), trim_hint="matched")
            self.assertIsNone(got_occ["base_lab"])
            self.assertFalse(got_occ["base_checked"])
            np.testing.assert_allclose(got_occ["trim_lab"], got_occ["wall_lab"])

            # Mildly shaded lower stucco (L* ~ 49 vs upper wall L* ~ 62, delta ~ -13) must NOT emit a dark charcoal base.
            files_shaded = make_crop_files(root, "b-shaded", wall_rgb=(156, 150, 140), base_rgb=(122, 118, 112))
            img_s = np.asarray(Image.open(root / files_shaded["rectified"]))
            msk_s = np.asarray(Image.open(root / files_shaded["rectified_mask"])) > 127
            got_shaded = bt.sample_view_colours(img_s, msk_s)
            self.assertTrue(got_shaded["base_checked"])
            self.assertIsNone(got_shaded["base_lab"], "lightly shaded cream lower wall must not be flagged as a dark plinth")

    def test_warm_cream_stucco_never_quantizes_to_cool_grey(self):
        pal_lab = bt.engine_palette_lab()
        # Both mid-tone shaded warm cream (`L* ~ 57, a* > 0, b* > 5`) and bright warm ivory (`L* ~ 82, a* > 0, b* > 5`)
        # must land on a warm hued cream/sandstone entry (`ci >= 16`, positive b*), never an achromatic grey (`ci < 16`).
        for warm_lab in (
            np.array([56.65, 1.03, 5.60], dtype="f4"),
            np.array([78.0, 1.2, 5.5], dtype="f4"),
            np.array([84.0, 1.5, 6.2], dtype="f4"),
        ):
            ci = bt.nearest_palette_index(warm_lab)
            self.assertGreaterEqual(ci, 16, f"warm cream {warm_lab} collapsed into achromatic grey ci={ci}")
            self.assertGreater(float(pal_lab[ci, 2]), 2.5, f"warm cream {warm_lab} picked non-warm ci={ci} ({pal_lab[ci]})")

        # Pure neutral concrete still lands on an achromatic grey (`1..=15`).
        neutral_ci = bt.nearest_palette_index(np.array([55.0, 0.0, 0.4], dtype="f4"))
        self.assertTrue(1 <= neutral_ci < 16, f"neutral grey should stay achromatic, got ci={neutral_ci}")

    def test_palette_matches_ts_and_unlight_photo_lab_reduces_rendered_error(self):
        # Verify Python `engine_palette_srgb()` matches `engine/page/palette.ts` linear RGB across all 256 swatches.
        script = (
            "import { palette } from './engine/page/palette.ts';"
            "const p = palette();"
            "console.log(JSON.stringify(Array.from({length:256},(_,i)=>[p[i*4],p[i*4+1],p[i*4+2]])));"
        )
        res = subprocess.run(
            ["node", "--no-warnings", "--input-type=module", "-e", script],
            cwd=REPO,
            check=True,
            capture_output=True,
            text=True,
        )
        ts_lin = np.asarray(json.loads(res.stdout), dtype="f4")
        py_lin = bt.engine_palette_srgb() ** 2.2
        np.testing.assert_allclose(py_lin, ts_lin, atol=1e-5)

        # Undoing the measured 4-condition stored->rendered light shift before `nearest_palette_index` must
        # reduce rendered CIELAB error (vs raw matching without light-undo) and keep bright cream walls from
        # blowing out above L*=90 under our sunlit/AgX renderer.
        pal_lab = bt.engine_palette_lab()
        shift = np.asarray(bt.RENDER_LIGHT_SHIFT_LAB, dtype="f4")
        samples = np.array(
            [
                [83.5, 0.2, 8.5],   # warm cream stucco
                [79.0, 2.5, 11.0],  # buff stucco
                [86.5, -0.2, 3.0],  # bright off-white stucco
                [74.0, 1.8, 9.5],   # warm sand stucco
                [68.0, 5.0, 14.0],  # warm ochre/terracotta
                [56.0, 7.5, 15.0],  # warm brick
                [76.0, -0.5, 0.5],  # neutral light grey
                [80.0, -2.0, -2.5], # pale cool grey-blue
            ],
            dtype="f4",
        )
        raw_err = [float(np.linalg.norm((pal_lab[bt.nearest_palette_index(s, max_index=247)] + shift) - s)) for s in samples]
        unlit_err = [
            float(np.linalg.norm((pal_lab[bt.match_photo_palette_index(s, max_index=247)] + shift) - s))
            for s in samples
        ]
        self.assertLess(float(np.mean(unlit_err)), float(np.mean(raw_err)) - 1.5, (raw_err, unlit_err))
        # Bright off-white photo (`L*=86.5`) must not pick an entry whose sunlit render blows past L*=90.
        ci_white = bt.match_photo_palette_index(samples[2], max_index=247)
        self.assertLess(float(pal_lab[ci_white, 0] + shift[0]), 90.0, f"ci={ci_white} blows out")
        # Near-neutral grey photos (`C* < 4.5`) must retain achromatic grey eligibility after undoing warm sun `db`
        # instead of getting forced out of `1..=15` into cyan-teal entries like `ci=154` or `ci=146`.
        for neutral_photo in (
            np.array([57.3, -1.2, -2.6], dtype="f4"),
            np.array([91.1, -1.4, -2.9], dtype="f4"),
        ):
            ci_n = bt.match_photo_palette_index(neutral_photo, max_index=247)
            self.assertTrue(1 <= ci_n < 16, f"neutral photo {neutral_photo} forced out of grey to ci={ci_n}")


class BakingAndSafety(unittest.TestCase):
    def setUp(self):
        self.b_cp1 = sited_building(1, 521_000, 663_000, w=210, d=180, hood="Chinatown", year_built=1914, use="mixed", units=12, storeys_assessor=3, storeys_measured=4, eave_m=15.0, width_m=21.0, registered_naics=["531110"])
        self.b_cp2 = sited_building(2, 521_300, 663_000, w=180, d=160, hood="Nob Hill", year_built=1986, use="apartments", units=16, storeys_assessor=6, storeys_measured=6, eave_m=18.5, width_m=18.0)
        self.b_multi = [
            sited_building(10 + i, 522_000 + i * 120, 664_000, w=90, d=150, hood="Mission", year_built=1922, use="flats", units=2, storeys_assessor=3, storeys_measured=3, eave_m=9.6, width_m=9.0)
            for i in range(6)
        ]
        self.b_noe = [
            sited_building(90 + i, 519_000 + i * 100, 668_000, w=76, d=150, hood=hc.HELD_OUT, year_built=1904, use="house", units=1, storeys_assessor=2, storeys_measured=2, eave_m=7.4, width_m=7.6)
            for i in range(3)
        ]
        self.census = {
            "version": 1,
            "release": "rel-test",
            "splits": {
                "clay_powell": {"buildings": [self.b_cp1, self.b_cp2]},
                "multi_neighbourhood_sample": {"buildings": self.b_multi},
                "noe_holdout": {"buildings": self.b_noe},
            },
        }
        self.held_ids = [b["id"] for b in self.b_noe]

    def test_strict_holdout_refusal_on_priors_model_observations_and_views(self):
        # 1. priors-only refuses observations or views_dir.
        with self.assertRaisesRegex(ValueError, "priors-only"):
            bt.bake_traits(self.census, mode="priors-only", observations_paths=[Path("/tmp/x.json")])
        with self.assertRaisesRegex(ValueError, "priors-only"):
            bt.bake_traits(self.census, mode="priors-only", views_dirs=[Path("/tmp/v")])

        # 2. A model trained_on a noe_holdout or --exclude-split building is refused.
        clean_obs = {b["id"]: {"v": 1, "status": "full", "fields": {"bay": "none", "skin": "stucco"}, "abstained": {}} for b in self.b_multi}
        model = hp.fit_rule_predictor(self.b_multi, clean_obs, self.held_ids)
        leaked_noe = {**model, "trained_on": [*model["trained_on"], self.b_noe[0]["id"]]}
        with self.assertRaisesRegex(ValueError, "noe_holdout"):
            bt.bake_traits(self.census, mode="priors-only", priors_model=leaked_noe)

        leaked_cp = {**model, "trained_on": [*model["trained_on"], self.b_cp1["id"]]}
        with self.assertRaisesRegex(ValueError, "noe_holdout"):
            bt.bake_traits(self.census, mode="priors-only", splits=["clay_powell"], exclude_splits=["clay_powell"], priors_model=leaked_cp)

        # Custom holdout neighbourhood leaked via trained_on is refused.
        with self.assertRaisesRegex(ValueError, "Mission"):
            bt.bake_traits(self.census, mode="priors-only", priors_model=model, holdout_neighbourhoods=["Mission"])

        # 3. Calibrated mode refuses observations or views from noe_holdout, --exclude-split, or mock backend.
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            noe_obs = root / "noe_obs.json"
            noe_obs.write_text(json.dumps({"version": 1, "split": "noe_holdout", "release": "rel-test", "synthetic": False, "buildings": []}))
            with self.assertRaisesRegex(ValueError, "noe_holdout"):
                bt.bake_traits(self.census, mode="calibrated", observations_paths=[noe_obs])

            cp_obs = root / "cp_obs.json"
            cp_obs.write_text(json.dumps({"version": 1, "split": "clay_powell", "release": "rel-test", "synthetic": False, "buildings": []}))
            with self.assertRaisesRegex(ValueError, "clay_powell"):
                bt.bake_traits(self.census, mode="calibrated", exclude_splits=["clay_powell"], observations_paths=[cp_obs])

            mock_obs = root / "mock_obs.json"
            mock_obs.write_text(json.dumps({"version": 1, "split": "clay_powell", "release": "rel-test", "synthetic": True, "buildings": []}))
            with self.assertRaisesRegex(ValueError, "mock"):
                bt.bake_traits(self.census, mode="calibrated", observations_paths=[mock_obs])

            noe_views = root / "views_noe"
            noe_views.mkdir()
            (noe_views / "views-manifest.json").write_text(json.dumps({"version": 1, "split": "noe_holdout", "release": "rel-test", "buildings": []}))
            with self.assertRaisesRegex(ValueError, "noe_holdout"):
                bt.bake_traits(self.census, mode="calibrated", views_dirs=[noe_views])

    def test_refuses_to_write_inside_git_repository(self):
        with self.assertRaisesRegex(ValueError, "git repository"):
            bt.outside_git(Path(__file__).parent / "traits.json")
        with tempfile.TemporaryDirectory() as folder:
            man = Path(folder) / "manifest.json"
            man.write_text(json.dumps(self.census))
            with self.assertRaisesRegex(SystemExit, "git repository"):
                bt.main(["--manifest", str(man), "--mode", "priors-only", "--out", str(Path(__file__).parent / "leak.json")])

    def test_calibrated_vs_priors_only_fallback_on_occluded_and_secondary_fronts(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            views_dir = root / "views_cp"
            views_dir.mkdir()
            f1 = make_crop_files(views_dir, f"{self.b_cp1['id']}-0-0", wall_rgb=(104, 70, 52), trim_rgb=(204, 198, 185))
            f2 = make_crop_files(views_dir, f"{self.b_cp2['id']}-1-0", wall_rgb=(162, 152, 138), trim_rgb=(162, 152, 138))
            views_manifest = {
                "version": 1,
                "split": "clay_powell",
                "release": "rel-test",
                "buildings": [
                    {"id": self.b_cp1["id"], "neighbourhood": self.b_cp1["neighbourhood"], "fronts": [{"front": 0, "primary": True, "views": [{"name": f"{self.b_cp1['id']}-0-0", "doubtful": False, "files": f1}]}]},
                    {"id": self.b_cp2["id"], "neighbourhood": self.b_cp2["neighbourhood"], "fronts": [{"front": 1, "primary": False, "views": [{"name": f"{self.b_cp2['id']}-1-0", "doubtful": False, "files": f2}]}]},
                ],
            }
            (views_dir / "views-manifest.json").write_text(json.dumps(views_manifest))

            # b_cp1 has occluded=['ground'], so ground & floors must fall back to prior while upper bay/roof/windows/skin/wall use observation + crop!
            v1 = view(
                f"{self.b_cp1['id']}-0-0",
                floors=5,
                ground="garage",
                bay="none",
                count=0,
                centres=[150, 400, 650, 850],
                roofEdge="cornice",
                windows="sash",
                skin="brick",
                trim="light",
                sockets=["fire_escape"],
                occluded=["ground"],
            )
            # b_cp2 has primary front doubtful, and secondary front clean with bay=round, count=2, trim=matched.
            v2_bad = view(f"{self.b_cp2['id']}-0-0", doubtful=True, bay="turret", count=1, centres=[500])
            v2_ok = view(f"{self.b_cp2['id']}-1-0", floors=6, ground="plain", bay="round", count=2, centres=[250, 750], roofEdge="flat", windows="grouped", skin="stucco", trim="matched", sockets=[], occluded=[])
            obs_payload = {
                "version": 1,
                "split": "clay_powell",
                "release": "rel-test",
                "synthetic": False,
                "buildings": [
                    {"id": self.b_cp1["id"], "neighbourhood": self.b_cp1["neighbourhood"], "fronts": [{"front": 0, "primary": True, "views": [v1], "fused": ho.fuse_observations([v1], self.b_cp1, min_views=2)}]},
                    {
                        "id": self.b_cp2["id"],
                        "neighbourhood": self.b_cp2["neighbourhood"],
                        "fronts": [
                            {"front": 0, "primary": True, "views": [v2_bad], "fused": ho.fuse_observations([v2_bad], self.b_cp2, min_views=2)},
                            {"front": 1, "primary": False, "views": [v2_ok], "fused": ho.fuse_observations([v2_ok], self.b_cp2, min_views=2)},
                        ],
                    },
                ],
            }
            obs_path = root / "cp_obs.json"
            obs_path.write_text(json.dumps(obs_payload))

            # Blind priors-only baseline
            prior_pay, prior_bin = bt.bake_traits(self.census, mode="priors-only", splits=["clay_powell"], exclude_splits=["clay_powell"])
            self.assertEqual((prior_pay["counts"]["calibrated_buildings"], prior_pay["counts"]["crop_coloured_buildings"]), (0, 0))
            prior_by_key = {t["key"]: t for t in prior_pay["traits"]}

            # Calibrated min_views=1
            cal_pay, cal_bin = bt.bake_traits(self.census, mode="calibrated", splits=["clay_powell"], observations_paths=[obs_path], views_dirs=[views_dir], min_views=1)
            self.assertEqual((cal_pay["counts"]["calibrated_buildings"], cal_pay["counts"]["crop_coloured_buildings"]), (2, 2))
            cal_by_key = {t["key"]: t for t in cal_pay["traits"]}

            k1 = f"0x{self.b_cp1['id']}"
            k2 = f"0x{self.b_cp2['id']}"
            # b_cp1: occluded ground fell back to prior ground ('shop') & prior floors (3) & prior baseKind, while upper traits calibrated!
            self.assertEqual(cal_by_key[k1]["ground"], prior_by_key[k1]["ground"])
            self.assertEqual(cal_by_key[k1]["floors"], 3)
            self.assertEqual(cal_by_key[k1]["baseKind"], prior_by_key[k1]["baseKind"])
            self.assertEqual((cal_by_key[k1]["bayForm"], cal_by_key[k1]["bayCount"], cal_by_key[k1]["wall"] & 15), ("none", 4, bt.BRICK))
            self.assertIn("authoritative", cal_by_key[k1]["sockets"])

            # b_cp2: skipped doubtful primary front and used clean secondary front (bay=round, count=2, matched trim == wall).
            self.assertEqual((cal_by_key[k2]["bayForm"], cal_by_key[k2]["bayCount"], cal_by_key[k2]["ground"]), ("round", 2, "lobby_portal"))
            self.assertEqual(cal_by_key[k2]["trim"], cal_by_key[k2]["wall"])

            # Calibrated with min_views=2 abstains on single-view buildings and matches priors-only.
            strict_pay, strict_bin = bt.bake_traits(self.census, mode="calibrated", splits=["clay_powell"], observations_paths=[obs_path], views_dirs=[views_dir], min_views=2)
            self.assertEqual(strict_pay["counts"]["calibrated_buildings"], 0)
            self.assertEqual(strict_bin, prior_bin)

            # Determinism: reversed building order produces identical ARC1 bytes.
            rev_census = {**self.census, "splits": {**self.census["splits"], "clay_powell": {"buildings": [self.b_cp2, self.b_cp1]}}}
            _, rev_bin = bt.bake_traits(rev_census, mode="calibrated", splits=["clay_powell"], observations_paths=[obs_path], views_dirs=[views_dir], min_views=1)
            self.assertEqual(rev_bin, cal_bin)

    def test_priors_only_preserves_survey_colours_matches_wide_bay_count_and_suppresses_blind_awnings(self):
        # Double-bay 1908 flats over a restaurant (7.8 m wide): priors-only must preserve survey colour (ci == 0),
        # keep trim/baseKind == 0, size bayCount = 2 for 7.5..13.5 m lots, and emit NO speculative blind awning.
        double_bay = sited_building(
            31,
            519_000,
            668_000,
            w=78,
            d=150,
            hood="Mission",
            year_built=1908,
            use="flats",
            units=2,
            storeys_assessor=2,
            storeys_measured=3,
            eave_m=10.3,
            width_m=7.8,
            place_categories=["restaurant"],
        )
        rec, _ = bt.bake_building_trait(double_bay, mode="priors-only")
        self.assertEqual(rec["wall"] >> 8, 0, "priors-only must emit material-only wall (ci == 0) to preserve survey colour")
        self.assertEqual(rec["trim"], 0, "priors-only must leave tile trim intact")
        self.assertEqual(rec["baseKind"], 0, "priors-only must not invent a dark base")
        self.assertEqual((rec["bayForm"], rec["bayCount"]), ("canted", 2))
        self.assertNotIn("awning", rec["sockets"], "priors-only must never guess striped awnings blindly")
        self.assertNotIn("dark_base", rec["sockets"])
        self.assertIn("authoritative", rec["sockets"])

        # Width-based unobserved projecting bayCount thresholds: < 7.5 -> 1, 7.5..13.5 -> 2, >= 13.5 -> >= 3.
        self.assertEqual(bt.map_bay_count("canted", None, None, sited_building(32, 0, 0, width_m=6.4)), 1)
        self.assertEqual(bt.map_bay_count("canted", None, None, sited_building(33, 0, 0, width_m=7.8)), 2)
        self.assertEqual(bt.map_bay_count("round", None, None, sited_building(34, 0, 0, width_m=14.2)), 3)

        # Observed calibrated fronts honour observed awnings and suppress unobserved awnings authoritatively.
        v_with = view(f"{double_bay['id']}-0-0", ground="shop", bay="canted", count=2, centres=[250, 750], sockets=["awning"])
        obs_with = {"id": double_bay["id"], "fronts": [{"front": 0, "primary": True, "views": [v_with]}]}
        rec_with, _ = bt.bake_building_trait(double_bay, obs_row=obs_with, mode="calibrated", min_views=1)
        self.assertIn("awning", rec_with["sockets"])

        v_without = view(f"{double_bay['id']}-0-0", ground="shop", bay="canted", count=2, centres=[250, 750], sockets=[])
        obs_without = {"id": double_bay["id"], "fronts": [{"front": 0, "primary": True, "views": [v_without]}]}
        rec_without, _ = bt.bake_building_trait(double_bay, obs_row=obs_without, mode="calibrated", min_views=1)
        self.assertNotIn("awning", rec_without["sockets"])
        self.assertIn("authoritative", rec_without["sockets"])

    def test_single_storey_open_data_shop_and_plain_guards_prevent_blank_cubes(self):
        # 1. Single-storey building with predicted ground='shop' and NO baked tile shopfront downgrades to ground='inherit', floors=0.
        no_tile_shop = sited_building(
            40, 512_365, 714_613, w=107, d=239, hood="Mission",
            year_built=1920, use="mixed", units=2, storeys_assessor=1, storeys_measured=2, eave_m=5.6, width_m=10.7,
            place_categories=["bar", "restaurant"],
        )
        no_tile_shop["tile_shop"] = False
        rec_no_shop, _ = bt.bake_building_trait(no_tile_shop, mode="priors-only")
        self.assertEqual((rec_no_shop["ground"], rec_no_shop["floors"]), ("inherit", 0))

        # 2. Single-storey building WITH a baked tile shopfront keeps ground='shop' but emits floors=0 (inherit) so side walls keep windows.
        with_tile_shop = {**no_tile_shop, "tile_shop": True}
        rec_with_shop, _ = bt.bake_building_trait(with_tile_shop, mode="priors-only")
        self.assertEqual((rec_with_shop["ground"], rec_with_shop["floors"]), ("shop", 0))

        # 3. Single-storey building with predicted ground='plain' downgrades to ground='inherit', floors=0 (never blanking all 4 walls).
        plain_1f = sited_building(
            41, 512_500, 714_613, w=100, d=150, hood="Mission",
            year_built=1955, use="office", units=0, storeys_assessor=1, storeys_measured=1, eave_m=4.2, width_m=10.0,
        )
        rec_plain, _ = bt.bake_building_trait(plain_1f, mode="priors-only")
        self.assertEqual((rec_plain["ground"], rec_plain["floors"]), ("inherit", 0))

        # 4. Calibrated explicit photo observation of floors=1 & ground='shop' is still honoured.
        v_obs = view(f"{no_tile_shop['id']}-0-0", floors=1, ground="shop", bay="none", count=0, centres=[], roofEdge="cornice", windows="sash", skin="stucco", trim="matched", sockets=[], occluded=[])
        obs_row = {"id": no_tile_shop["id"], "fronts": [{"front": 0, "primary": True, "views": [v_obs]}]}
        rec_obs, _ = bt.bake_building_trait(no_tile_shop, obs_row=obs_row, mode="calibrated", min_views=1)
        self.assertEqual((rec_obs["ground"], rec_obs["floors"]), ("shop", 1))

    def test_bit_for_bit_parity_with_js_place_rules_buildingKey_and_readBuildingTraits(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            man_path = root / "census.json"
            man_path.write_text(json.dumps(self.census))
            json_out = root / "traits.json"
            bin_out = root / "traits.arc1"

            with contextlib.redirect_stdout(io.StringIO()):
                bt.main(["--manifest", str(man_path), "--mode", "priors-only", "--out", str(json_out)])
                bt.main(["--manifest", str(man_path), "--mode", "priors-only", "--out", str(bin_out)])

            js_check = r"""
            import assert from 'node:assert/strict'
            import { readFileSync } from 'node:fs'
            import { buildingKey, decodeBuildingTraits, readBuildingTraits } from './engine/sf/place-rules.mjs'

            const [censusPath, jsonPath, binPath] = process.argv.slice(1)
            const census = JSON.parse(readFileSync(censusPath, 'utf8'))
            const fromJson = readBuildingTraits(jsonPath)
            const fromBin = readBuildingTraits(binPath)
            const rawBin = readFileSync(binPath)

            // Python binary ARC1 matches JS encodeBuildingTraits(json) byte-for-byte!
            assert.equal(Buffer.compare(Buffer.from(fromJson), Buffer.from(fromBin)), 0)
            assert.equal(Buffer.compare(Buffer.from(fromJson), rawBin), 0)

            const decoded = decodeBuildingTraits(fromJson)
            const expectedKeys = Object.values(census.splits)
              .flatMap((s) => s.buildings)
              .map((b) => buildingKey(b.bounds))
              .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
            assert.deepEqual(decoded.map((r) => r.key), expectedKeys)
            """
            ran = subprocess.run(["node", "--input-type=module", "-e", js_check, str(man_path), str(json_out), str(bin_out)], cwd=REPO, capture_output=True, text=True)
            self.assertEqual(ran.returncode, 0, f"stdout:\n{ran.stdout}\nstderr:\n{ran.stderr}")
            self.assertEqual(bt.decode_arc1_bytes(bin_out.read_bytes()), json.loads(json_out.read_text())["traits"])
            self.assertEqual(bt.decode_arc1_bytes(b""), [])


if __name__ == "__main__":
    unittest.main()
