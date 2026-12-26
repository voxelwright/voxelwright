"""Offline unit tests for `score_blind.py` (#2580): doubtful/unsettled exclusion, baselines, and holdout-isolated colour LOO.

No model runs, and nothing outside the repository is read."""

import contextlib
import io
import json
import sys
import tempfile
import unittest
from pathlib import Path

import score_blind as sb
from test_house_observe import building, view

REPO = Path(__file__).resolve().parents[2]


class ScoreBlindTests(unittest.TestCase):
    def _synthetic_fixture(self, root):
        # 4 synthetic buildings across 2 neighbourhoods:
        # b1 (Mission): clean view (2f flats, garage_stoop, canted)
        # b2 (Mission): all-doubtful view -> MUST be unscored
        # b3 (Outer Richmond): clean view (4f 1929 apartment, plain, none)
        # b4 (North Beach): clean view, but marked unsettled in capture log -> MUST be unscored
        b1 = building(1, hood="Mission", year_built=1915, use="flats", units=2, storeys_assessor=2, storeys_measured=2, eave_m=7.0, width_m=7.6)
        b2 = building(2, hood="Mission", year_built=1960, use="office", units=0, storeys_assessor=3, storeys_measured=3, eave_m=10.0, width_m=18.0)
        b3 = building(
            3, hood="Outer Richmond", year_built=1929, use="apartments", units=21, storeys_assessor=3, storeys_measured=5,
            eave_m=17.2, front_rise_m=3.1, site_relief_m=5.0, width_m=35.2, registered_naics=["812112"], place_categories=[],
        )
        b4 = building(4, hood="North Beach", year_built=1950, use="industry", units=0, storeys_assessor=2, storeys_measured=2, eave_m=8.0, width_m=24.0, place_categories=["grocery"])

        census = {
            "version": 1,
            "release": "rel-score",
            "splits": {
                "clay_powell": {"buildings": [b1, b2]},
                "multi_neighbourhood_sample": {"buildings": [b3, b4]},
                "noe_holdout": {"buildings": []},
            },
        }
        obs = {
            "version": 1,
            "split": "multi_neighbourhood_sample",
            "release": "rel-score",
            "synthetic": False,
            "buildings": [
                {
                    "id": b1["id"],
                    "neighbourhood": "Mission",
                    "fronts": [{"front": 0, "primary": True, "views": [view("v1", floors=2, ground="garage_stoop", bay="canted", roofEdge="cornice", count=1, centres=[500])]}],
                },
                {
                    "id": b2["id"],
                    "neighbourhood": "Mission",
                    "fronts": [{"front": 0, "primary": True, "views": [view("v2", doubtful=True, floors=3, ground="plain", bay="none", roofEdge="flat", count=0, centres=[])]}],
                },
                {
                    "id": b3["id"],
                    "neighbourhood": "Outer Richmond",
                    "fronts": [{"front": 0, "primary": True, "views": [view("v3", floors=4, ground="plain", bay="none", roofEdge="cornice", count=0, centres=[])]}],
                },
                {
                    "id": b4["id"],
                    "neighbourhood": "North Beach",
                    "fronts": [{"front": 0, "primary": True, "views": [view("v4", floors=2, ground="garage", bay="none", roofEdge="flat", count=0, centres=[])]}],
                },
            ],
        }
        obs_path = root / "obs.json"
        obs_path.write_text(json.dumps(obs))

        captures_path = root / "captures.json"
        captures_path.write_text(
            json.dumps(
                [
                    {"id": b1["id"], "settled": True, "status": "settled"},
                    {"id": b3["id"], "settled": True, "status": "settled"},
                    {"id": b4["id"], "settled": False, "status": "timeout"},
                ]
            )
        )

        # Synthetic colours.jsonl:
        # - Mission: 11 trust=1 warm-cream rows + 1 trust=0 wild-green outlier (must be ignored)
        # - Outer Richmond: 11 trust=1 cool-sand rows (strictly separated from Mission in blind LONO)
        # - b4 in North Beach: trust=1 row that is marked unsettled in captures -> must be unscored!
        col_rows = []
        for i in range(11):
            col_rows.append({"id": f"{0x100 + i:016x}", "neighbourhood": "Mission", "body": {"lab": [78.0 + i * 0.1, 1.0, 9.0], "trust": 1}})
        col_rows.append({"id": f"{0x1ff:016x}", "neighbourhood": "Mission", "body": {"lab": [65.0, -45.0, 48.0], "trust": 0}})
        for i in range(11):
            col_rows.append({"id": f"{0x200 + i:016x}", "neighbourhood": "Outer Richmond", "body": {"lab": [76.0 + i * 0.1, -1.0, 2.0], "trust": 1}})
        col_rows.append({"id": b4["id"], "neighbourhood": "North Beach", "body": {"lab": [50.0, 20.0, 20.0], "trust": 1}})
        col_path = root / "colours.jsonl"
        col_path.write_text("\n".join(json.dumps(r) for r in col_rows) + "\n")
        _write_ok_quality(col_path)
        return census, obs_path, captures_path, col_path

    def test_excludes_doubtful_views_unsettled_captures_and_splits_by_neighbourhood_and_out_of_sample(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            census, obs_path, captures_path, col_path = self._synthetic_fixture(root)
            report = sb.score_blind(
                census,
                [obs_path],
                colours_path=col_path,
                release_root=root / "no-tiles",
                pin_path=root / "no-pin.json",
                captures_paths=[captures_path],
                exclude_hoods=("Outer Richmond",),
                min_hood_support=10,
            )

            # b2 (doubtful) and b4 (unsettled timeout) are strictly excluded as unscored.
            obs_s = report["observations"]
            self.assertEqual(obs_s["photographed_buildings"], 4)
            self.assertEqual(obs_s["scored_buildings"], 2)
            self.assertEqual(obs_s["skipped_doubtful_buildings"], 1)
            self.assertEqual(obs_s["skipped_unsettled_buildings"], 1)
            self.assertNotIn("North Beach", report["by_neighbourhood"])

            # Overall structural accuracy on b1 + b3: 2/2 storeys, 2/2 ground (0 fake shops), 2/2 bays, 2/2 roofEdge; beats always-commonest (1/2).
            ov_s = report["overall"]["structural"]
            self.assertEqual((ov_s["storeys"]["correct"], ov_s["storeys"]["total"]), (2, 2))
            self.assertEqual(ov_s["storeys"]["baseline_correct"], 1)
            self.assertEqual((ov_s["ground"]["correct"], ov_s["ground"]["total"], ov_s["ground"]["fake_shops"]), (2, 2, 0))
            self.assertEqual((ov_s["bay"]["correct"], ov_s["bay"]["total"]), (2, 2))
            self.assertEqual((ov_s["roofEdge"]["correct"], ov_s["roofEdge"]["total"]), (2, 2))

            # Out-of-sample excluding Outer Richmond scores only Mission (1 building, 11 trusted colour rows).
            oos = report["out_of_sample"]
            self.assertEqual(oos["excluded_neighbourhoods"], ["Outer Richmond"])
            self.assertEqual(oos["structural"]["storeys"]["total"], 1)
            self.assertEqual(oos["colour"]["n"], 11)

            # Colour LOO: trust=0 row ignored, b4 unsettled row ignored -> 22 trusted colour rows.
            # Because Mission (b*=9) and Outer Richmond (b*=2) have distinct measured palettes, hood-LOO beats blind-LONO!
            self.assertEqual(report["colour_meta"]["trusted_rows"], 22)
            self.assertEqual(report["colour_meta"]["skipped_unsettled"], 1)
            ov_c = report["overall"]["colour"]
            self.assertEqual(ov_c["n"], 22)
            self.assertLess(ov_c["hood_loo"]["median_de"], ov_c["blind_lono"]["median_de"])
            self.assertIsNotNone(ov_c["constant_baseline"]["median_de"])

            # Formatting renders cleanly without errors.
            txt = sb.format_report(report)
            self.assertIn("Out-of-sample (excluding Outer Richmond)", txt)
            self.assertIn("Per-neighbourhood breakdown", txt)
            self.assertIn("Mission", txt)

    def test_cli_refuses_json_out_inside_git_and_writes_clean_json_outside_git(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            census, obs_path, captures_path, col_path = self._synthetic_fixture(root)
            man_path = root / "manifest.json"
            man_path.write_text(json.dumps(census))
            out_json = root / "score.json"

            with self.assertRaises(SystemExit):
                with contextlib.redirect_stderr(io.StringIO()):
                    sb.main(["--manifest", str(man_path), "--observations", str(obs_path), "--json-out", str(REPO / "engine/bay/bad_score.json")])

            buf = io.StringIO()
            with contextlib.redirect_stdout(buf):
                sb.main(
                    [
                        "--manifest", str(man_path),
                        "--observations", str(obs_path),
                        "--colours", str(col_path),
                        "--captures", str(captures_path),
                        "--release", str(root / "no-tiles"),
                        "--pin", str(root / "no-pin.json"),
                        "--exclude-hood", "Outer Richmond",
                        "--json-out", str(out_json),
                    ]
                )
            self.assertIn("Blind Scorecard", buf.getvalue())
            written = json.loads(out_json.read_text())
            self.assertEqual(written["observations"]["scored_buildings"], 2)
            self.assertEqual(written["overall"]["colour"]["n"], 22)

    def test_load_bay_modules_isolates_sibling_sys_modules(self):
        import house_priors as current_hp

        with tempfile.TemporaryDirectory() as folder:
            alt = Path(folder)
            (alt / "house_priors.py").write_text("MARKER = 'alt-priors'\n")
            (alt / "bake_houses.py").write_text("import house_priors\nSEEN = house_priors.MARKER\n")

            hp_mod, bh_mod = sb.load_bay_modules(alt)
            self.assertEqual(hp_mod.MARKER, "alt-priors")
            self.assertEqual(bh_mod.SEEN, "alt-priors")
            self.assertIsNot(hp_mod, current_hp)
            self.assertIs(sys.modules.get("house_priors"), current_hp)

    def test_excludes_reserved_confirmation_neighbourhoods_from_totals_and_colour_pools_by_default(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            census, obs_path, captures_path, col_path = self._synthetic_fixture(root)
            # Add a reserved confirmation building (Sunset/Parkside) to census, observations, and colours.jsonl.
            res_b = building(
                99, hood="Sunset/Parkside", year_built=1938, use="house", units=1,
                storeys_assessor=2, storeys_measured=2, eave_m=7.0, width_m=7.6,
            )
            census["splits"]["multi_neighbourhood_sample"]["buildings"].append(res_b)
            obs_doc = json.loads(obs_path.read_text())
            obs_doc["buildings"].append(
                {
                    "id": res_b["id"],
                    "neighbourhood": "Sunset/Parkside",
                    "fronts": [{"front": 0, "primary": True, "views": [view("v99", floors=2, ground="garage", bay="none", roofEdge="flat", count=0, centres=[])]}],
                }
            )
            obs_path.write_text(json.dumps(obs_doc))
            with col_path.open("a") as fh:
                for i in range(12):
                    fh.write(json.dumps({"id": f"{0x900 + i:016x}", "neighbourhood": "Sunset/Parkside", "body": {"lab": [35.0, 25.0, -20.0], "trust": 1}}) + "\n")
            _write_ok_quality(col_path)

            # Default call excludes Sunset/Parkside from BOTH structural totals and colour pools.
            rep_default = sb.score_blind(
                census,
                [obs_path],
                colours_path=col_path,
                release_root=root / "no-tiles",
                pin_path=root / "no-pin.json",
                captures_paths=[captures_path],
                min_hood_support=10,
            )
            self.assertNotIn("Sunset/Parkside", rep_default["by_neighbourhood"])
            self.assertEqual(rep_default["observations"]["scored_buildings"], 2)
            self.assertEqual(rep_default["observations"]["skipped_reserved_buildings"], 1)
            self.assertEqual(rep_default["colour_meta"]["trusted_rows"], 22)
            self.assertEqual(rep_default["colour_meta"]["skipped_reserved"], 12)

            # Passing reserved_hoods=() (confirmation opt-in) includes Sunset/Parkside cleanly.
            rep_all = sb.score_blind(
                census,
                [obs_path],
                colours_path=col_path,
                release_root=root / "no-tiles",
                pin_path=root / "no-pin.json",
                captures_paths=[captures_path],
                reserved_hoods=(),
                min_hood_support=10,
            )
            self.assertIn("Sunset/Parkside", rep_all["by_neighbourhood"])
            self.assertEqual(rep_all["observations"]["scored_buildings"], 3)
            self.assertEqual(rep_all["colour_meta"]["trusted_rows"], 34)

    def test_unlock_hood_scores_only_named_confirmation_area_and_keeps_others_and_noe_locked(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            census, obs_path, captures_path, col_path = self._synthetic_fixture(root)
            ss = building(101, hood="Sunset/Parkside", year_built=1935, use="flats", units=2, storeys_assessor=2, storeys_measured=2, eave_m=7.0, width_m=7.6)
            ir = building(102, hood="Inner Richmond", year_built=1935, use="flats", units=2, storeys_assessor=2, storeys_measured=2, eave_m=7.0, width_m=7.6)
            census["splits"]["multi_neighbourhood_sample"]["buildings"].extend([ss, ir])
            obs_doc = json.loads(obs_path.read_text())
            obs_doc["buildings"].extend(
                [
                    {"id": ss["id"], "neighbourhood": "Sunset/Parkside", "fronts": [{"front": 0, "primary": True, "views": [view("v101", floors=2, ground="garage", bay="none", roofEdge="flat", count=0, centres=[])]}]},
                    {"id": ir["id"], "neighbourhood": "Inner Richmond", "fronts": [{"front": 0, "primary": True, "views": [view("v102", floors=2, ground="garage", bay="none", roofEdge="flat", count=0, centres=[])]}]},
                ]
            )
            obs_path.write_text(json.dumps(obs_doc))
            with col_path.open("a") as fh:
                for i in range(10):
                    fh.write(json.dumps({"id": f"{0xa00 + i:016x}", "neighbourhood": "Sunset/Parkside", "body": {"lab": [70.0, 2.0, 8.0], "trust": 1}}) + "\n")
                    fh.write(json.dumps({"id": f"{0xb00 + i:016x}", "neighbourhood": "Inner Richmond", "body": {"lab": [40.0, 15.0, -15.0], "trust": 1}}) + "\n")
            _write_ok_quality(col_path)

            rep = sb.score_blind(
                census,
                [obs_path],
                colours_path=col_path,
                release_root=root / "no-tiles",
                pin_path=root / "no-pin.json",
                captures_paths=[captures_path],
                unlock_hoods=("Sunset/Parkside",),
                min_hood_support=10,
            )
            self.assertIn("Sunset/Parkside", rep["by_neighbourhood"])
            self.assertNotIn("Inner Richmond", rep["by_neighbourhood"])
            self.assertEqual(rep["observations"]["scored_buildings"], 3)
            self.assertEqual(rep["observations"]["skipped_reserved_buildings"], 1)
            self.assertEqual(rep["colour_meta"]["trusted_rows"], 32)
            self.assertEqual(rep["colour_meta"]["skipped_reserved"], 10)

            with self.assertRaises(ValueError):
                sb.score_blind(
                    census,
                    [obs_path],
                    colours_path=col_path,
                    release_root=root / "no-tiles",
                    pin_path=root / "no-pin.json",
                    unlock_hoods=("Noe Valley",),
                )

            man_path = root / "manifest.json"
            man_path.write_text(json.dumps(census))
            with self.assertRaises(SystemExit):
                with contextlib.redirect_stderr(io.StringIO()):
                    sb.main(["--manifest", str(man_path), "--observations", str(obs_path), "--include-reserved"])

    def test_window_count_supporting_metric_and_wide_front_grouping(self):
        b_narrow = building(201, hood="Portola", year_built=1962, use="flats", units=2, storeys_assessor=3, storeys_measured=3, eave_m=9.0, width_m=7.6)
        b_wide = building(202, hood="Chinatown", year_built=1915, use="mixed", units=12, storeys_assessor=3, storeys_measured=3, eave_m=11.0, width_m=20.6)
        self.assertEqual(sb.predict_flat_window_count(b_narrow, {"bay": "none", "windows": "grouped", "skin": "stucco"}, 3), 2)
        self.assertEqual(sb.predict_flat_window_count(b_wide, {"bay": "none", "windows": "sash", "skin": "brick"}, 3), 4)

    def test_window_count_matches_rust_parity_matrix(self):
        # Exact 24-case parity matrix mirrored in `engine/core/src/houses/tests.rs::flat_window_count_matches_python_score_blind_parity_matrix`.
        cases = [
            (200, 2, "grouped", False, False, 1),
            (304, 3, "grouped", False, False, 2),
            (440, 3, "grouped", False, False, 3),
            (600, 3, "grouped", False, False, 3),
            (824, 3, "grouped", False, False, 4),
            (1120, 4, "grouped", False, False, 6),
            (240, 2, "ribbon", False, False, 1),
            (480, 2, "ribbon", False, False, 2),
            (736, 3, "ribbon", False, False, 3),
            (1040, 4, "ribbon", False, False, 5),
            (240, 3, "sash", False, False, 2),
            (480, 3, "sash", False, False, 3),
            (800, 4, "sash", False, False, 4),
            (240, 3, "sash", False, True, 1),
            (520, 3, "sash", False, True, 3),
            (824, 3, "sash", False, True, 4),
            (1120, 5, "sash", False, True, 6),
            (160, 2, "sash", True, False, 1),
            (416, 2, "sash", True, False, 3),
            (680, 2, "sash", True, False, 5),
            (200, 4, "sash", True, False, 2),
            (360, 4, "sash", True, False, 4),
            (560, 4, "sash", True, False, 6),
            (840, 4, "sash", True, False, 10),
        ]
        for w_q, total_floors, win_mode, arched, brick, want in cases:
            got = sb.flat_window_count_for_width(w_q, total_floors, win_mode=win_mode, arched=arched, brick=brick)
            self.assertEqual(got, want, f"drift on w_q={w_q} floors={total_floors} mode={win_mode} arched={arched} brick={brick}")

    def test_binary_bay_summary_and_report_line(self):
        rows = [
            {"truth_floors": None, "pred_floors": None, "truth_ground": None, "pred_ground": None, "truth_bay": "square", "pred_bay": "canted", "truth_roof": None, "pred_roof": None},
            {"truth_floors": None, "pred_floors": None, "truth_ground": None, "pred_ground": None, "truth_bay": "canted", "pred_bay": "none", "truth_roof": None, "pred_roof": None},
            {"truth_floors": None, "pred_floors": None, "truth_ground": None, "pred_ground": None, "truth_bay": "none", "pred_bay": "square", "truth_roof": None, "pred_roof": None},
            {"truth_floors": None, "pred_floors": None, "truth_ground": None, "pred_ground": None, "truth_bay": "none", "pred_bay": "none", "truth_roof": None, "pred_roof": None},
        ]
        s = sb._summarize_structural(rows)
        self.assertEqual(s["bay"]["correct"], 1)  # exact 4-class: only none==none
        self.assertEqual(s["bay_any"]["tp"], 1)   # square vs canted counts as real bay found!
        self.assertEqual(s["bay_any"]["fp"], 1)
        self.assertEqual(s["bay_any"]["actual_bays"], 2)
        self.assertEqual(s["bay_any"]["correct"], 2)

    def test_photo_storeys_corrections_file_and_dual_reporting(self):
        # Built-in photo corrections must never contain any reserved neighbourhood and must keep machine reads untouched.
        corr = sb.load_photo_storeys_corrections()
        self.assertGreaterEqual(len(corr), 10)
        for bk, entry in corr.items():
            self.assertNotIn(entry["neighbourhood"], sb.DEFAULT_RESERVED_HOODS)
            self.assertGreaterEqual(entry["floors"], 1)
            self.assertTrue(entry["reason"])

        with tempfile.TemporaryDirectory() as folder:
            bad = Path(folder) / "bad_corr.json"
            bad.write_text(json.dumps({
                "version": 1,
                "buildings": {"0000000000000001": {"neighbourhood": "Noe Valley", "floors": 2, "reason": "leak"}},
            }))
            with self.assertRaisesRegex(ValueError, "Noe Valley"):
                sb.load_photo_storeys_corrections(bad)

        rows = [
            {"truth_floors": 2, "truth_floors_photo_checked": 1, "pred_floors": 1, "truth_ground": None, "pred_ground": None, "truth_bay": None, "pred_bay": None, "truth_roof": None, "pred_roof": None},
            {"truth_floors": None, "truth_floors_photo_checked": 4, "pred_floors": 4, "truth_ground": None, "pred_ground": None, "truth_bay": None, "pred_bay": None, "truth_roof": None, "pred_roof": None},
        ]
        s = sb._summarize_structural(rows)
        self.assertEqual(s["storeys"]["total"], 1)
        self.assertEqual(s["storeys"]["correct"], 0)
        self.assertEqual(s["storeys_photo_checked"]["total"], 2)
        self.assertEqual(s["storeys_photo_checked"]["correct"], 2)


def _write_ok_quality(col_path):
    """Write a passing sibling `quality.json` covering every trusted row in synthetic `col_path`."""
    import bake_houses as bh

    qrows = {}
    for line in Path(col_path).read_text().splitlines():
        if not line.strip():
            continue
        r = json.loads(line)
        body = r.get("body")
        if not isinstance(body, dict) or int(body.get("trust") or 0) < 1:
            continue
        bk, _, _ = bh._colour_row_key_hex(r, col_path)
        qrows[bk] = {"distrust": False, "reasons": [], "exp_ratio": 1.1, "dropped_brighter_dl": None}
    Path(col_path).with_name("quality.json").write_text(
        json.dumps({"schema": "facade-colours-quality-v1", "rows": qrows})
    )


if __name__ == "__main__":
    unittest.main()
