"""Unit and JS parity tests for the city-wide ARC1 building-trait baker (`engine/bay/city_traits.py`, #2580).

Uses synthetic multi-tile outlines, parcels, streets, shops, and rectified crops; reads nothing outside the repository
and launches no browser or vision model.
"""

import contextlib
import gzip
import io
import json
import random
import struct
import subprocess
import tempfile
import unittest
import zipfile
from pathlib import Path

import numpy as np
from shapely.geometry import box

import bake_traits as bt
import city_traits as ct
import house_census as hc
import house_observe as ho
import house_priors as hp
from test_bake_traits import make_crop_files
from test_house_census import house, lot, segment
from test_house_observe import view

REPO = Path(__file__).resolve().parents[2]


def write_bay1_tile(path, gx0, gz0, buildings, ground_level=0, top_level=0):
    """Write a minimal valid raw BAY1 tile binary readable by `house_census.read_tiles`."""
    gside = 4
    tside = 64
    gstep = 10
    tstep = 10
    rows = []
    verts = []
    for b in buildings:
        start = len(verts)
        for v in b["verts"]:
            verts.append((int(v[0]), int(v[1]), int(v[2])))
        rows.append((start, len(b["verts"]), 0, 0, int(b["style"]), int(b["base"])))
    header = struct.pack(
        "<16i",
        0x31594142,  # 'BAY1'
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
    ground_arr = np.full((gside, gside), ground_level, dtype="<i2").tobytes()
    top_arr = np.full((tside, tside), top_level, dtype="<i2").tobytes()
    class_tint_arr = np.zeros(tside * tside * 2, dtype="u1").tobytes()
    rows_arr = np.array(rows, dtype="<i4").tobytes() if rows else b""
    verts_arr = np.array(verts, dtype="<i4").tobytes() if verts else b""
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(header + ground_arr + top_arr + class_tint_arr + rows_arr + verts_arr)


def synthetic_city():
    """Synthetic multi-tile city with seam duplicates, a key collision, saturated/special/zero-area outlines,
    shops, Mission/Chinatown/Noe Valley neighbourhoods, and a boundary street labelled Noe Valley."""
    # Mission building crossing tile seam between 0_0 and 1_0 (centre at x=2550 -> tile 1_0 owns it).
    seam_far = house(2400, 100, 300, 160, streets=(0,), tile="0_0")
    seam_own = house(2400, 100, 300, 160, streets=(0, 1), tile="1_0")
    seam_turned = {
        **seam_far,
        "verts": [[*v[:2], (v[2] & ~4) | (4 if i == 3 else 0)] for i, v in enumerate(seam_far["verts"][2:] + seam_far["verts"][:2])],
    }

    # Regular Chinatown & Mission buildings
    b_cp = house(200, 100, 180, 160, streets=(0,), tile="0_0")
    b_mission_a = house(3100, 100, 80, 160, streets=(0,), tile="1_0")
    b_mission_b = house(3300, 100, 90, 150, streets=(0,), tile="1_0")
    # Building whose parcel sits in Mission polygon, but fronts a street whose `areas` includes Noe Valley.
    b_noe_street = house(19400, 100, 80, 160, streets=(0,), tile="7_0")
    # Buildings strictly inside Noe Valley polygon.
    b_noe_1 = house(20200, 100, 76, 150, streets=(0,), tile="8_0")
    b_noe_2 = house(20400, 100, 82, 150, streets=(0,), tile="8_0")

    # Saturated building (width 2100 >= 2047) sharing a parcel with b_shared_normal to verify parcel join runs first.
    b_saturated = house(5000, 100, 2100, 160, streets=(0,), tile="2_0")
    b_shared_normal = house(7200, 100, 80, 160, streets=(0,), tile="2_0")

    # Special landmark (style >> 17 & 3 == 1) and zero-area degenerate sliver.
    b_special = house(8000, 100, 140, 140, streets=(0,), style=30 | (1 << 17), tile="3_0")
    b_sliver = {"tile": "3_0", "verts": [[8500, 100, 0], [8520, 100, 0], [8540, 100, 4]], "style": 30, "base": 0}

    # Two different shapes packing to the same key -> both rejected by audit.
    b_collide_1 = house(9000, 100, 100, 100, streets=(0,), tile="3_0")
    b_collide_2 = {
        **b_collide_1,
        "verts": [[9000, 100, 0], [9100, 100, 0], [9100, 160, 0], [9060, 200, 0], [9000, 200, 4]],
    }

    raw = [
        seam_far,
        seam_own,
        seam_turned,
        b_cp,
        b_mission_a,
        b_mission_b,
        b_noe_street,
        b_noe_1,
        b_noe_2,
        b_saturated,
        b_shared_normal,
        b_special,
        b_sliver,
        b_collide_1,
        b_collide_2,
    ]

    parcels = [
        lot("L_CP", 190, 90, 200, 180, year=1914, units=12, storeys=3, retail=1200),
        lot("L_SEAM", 2390, 90, 320, 180, year=1962, units=8, storeys=4),
        lot("L_MA", 3090, 90, 100, 180, year=1904, units=1, storeys=2),
        lot("L_MB", 3290, 90, 110, 180, year=1922, units=2, storeys=3),
        lot("L_SHARED", 4990, 90, 2320, 180, year=1910, units=2, storeys=2),
        lot("L_SPEC", 7990, 90, 160, 180, year=1933, units=0, storeys=6, cie=5000),
        lot("L_NOES", 19390, 90, 100, 180, year=1905, units=1, storeys=2),
        lot("L_NOE1", 20190, 90, 96, 180, year=1902, units=1, storeys=2),
        lot("L_NOE2", 20390, 90, 102, 180, year=1912, units=2, storeys=2, retail=600),
    ]

    segments = [
        segment("1", "CLAY ST", (100, 40), (600, 40), ("n1", "n2"), "Chinatown"),
        segment("2", "VALENCIA ST", (2300, 40), (3600, 40), ("n3", "n4"), "Mission"),
        segment("3", "CHURCH ST", (19300, 40), (19600, 40), ("n5", "n6"), hc.HELD_OUT),
        segment("4", "24TH ST", (20100, 40), (20600, 40), ("n7", "n8"), hc.HELD_OUT),
    ]

    hoods = [
        ("Chinatown", box(0, -500, 2000, 1000)),
        ("Mission", box(2000, -500, 20000, 1000)),
        (hc.HELD_OUT, box(20000, -500, 25000, 1000)),
    ]

    shops = [("coffee", 250, 95), ("bakery", 20420, 95)]
    ground = lambda x, z: round(x / 100)
    return raw, parcels, segments, hoods, ground, shops


class CityTraitsJoinAndBake(unittest.TestCase):
    def setUp(self):
        self.city = synthetic_city()
        raw, parcels, segments, hoods, ground, shops = self.city
        self.outlines, self.key_report, self.prot_hoods = ct.join_city_outlines(
            raw, parcels, segments, hoods, ground, shops=shops
        )
        self.by_x0 = {o["bounds"][0]: o for o in self.outlines}

    def test_dedup_collision_rejection_saturated_special_and_zero_area_skip(self):
        # 15 raw rows: 2 seam duplicates merged, 2 colliding shapes rejected -> 11 unique audited outlines.
        self.assertEqual(self.key_report["raw_rows"], 15)
        self.assertEqual(self.key_report["seam_copies"], 2)
        self.assertEqual(self.key_report["collisions"], 1)
        self.assertEqual(self.key_report["outlines_rejected"], 2)
        self.assertEqual(len(self.outlines), 11)

        # Seam building kept the owner tile's (1_0) street flags on both edges 0 and 1.
        seam = self.by_x0[2400]
        self.assertEqual(len(seam["fronts"]), 2)

        # Shared parcel saw BOTH b_saturated and b_shared_normal -> multi_building!
        self.assertEqual(self.by_x0[7200]["parcel"]["status"], "multi_building")
        self.assertTrue(self.by_x0[5000]["saturated"])

        # Bake skips saturated (1), special (1), and zero-area sliver (1) -> emits 8 buildings.
        payload, arc1, summary = ct.bake_city_traits(self.outlines, release="rel-city", mode="priors-only")
        c = summary["counts"]
        self.assertEqual(c["unique_outlines"], 11)
        self.assertEqual(c["skipped_saturated"], 1)
        self.assertEqual(c["skipped_special"], 1)
        self.assertEqual(c["skipped_zero_area"], 1)
        self.assertEqual(c["emitted"], 8)
        self.assertEqual(len(payload["traits"]), 8)
        self.assertEqual(len(arc1), 8 + 8 * bt.ARC1_RECORD_BYTES)

        emitted_keys = {t["key"] for t in payload["traits"]}
        self.assertNotIn(f"0x{self.by_x0[5000]['id']}", emitted_keys)
        self.assertNotIn(f"0x{self.by_x0[8000]['id']}", emitted_keys)
        self.assertNotIn(f"0x{self.by_x0[8500]['id']}", emitted_keys)

    def test_duplicate_key_direct_to_bake_raises(self):
        with self.assertRaisesRegex(ValueError, "duplicate building key"):
            ct.bake_city_traits([self.outlines[0], self.outlines[0]], mode="priors-only")

    def test_survey_colour_preserved_on_all_unobserved_buildings(self):
        payload, _, summary = ct.bake_city_traits(self.outlines, release="rel-city", mode="priors-only")
        self.assertEqual(summary["counts"]["survey_colour_preserved"], summary["counts"]["emitted"])
        self.assertEqual(summary["counts"]["calibrated_buildings"], 0)
        for rec in payload["traits"]:
            self.assertEqual(rec["wall"] >> 8, 0, f"unobserved building {rec['key']} overwrote survey wall colour")
            self.assertNotEqual(rec["wall"] & 15, 0, f"unobserved building {rec['key']} missing material")
            self.assertEqual(rec["trim"], 0)
            self.assertEqual(rec["baseKind"], 0)

    def test_pure_inherit_pruning(self):
        noop = {
            "key": "0x0000000000000001",
            "wall": 0,
            "trim": 0,
            "floors": 0,
            "bayForm": "inherit",
            "bayCount": 0,
            "ground": "inherit",
            "roofEdge": "inherit",
            "sockets": [],
            "baseKind": 0,
            "windowStyle": "inherit",
        }
        self.assertTrue(bt.is_noop_trait(noop))
        for field, val in (
            ("wall", bt.PLASTER),
            ("trim", bt.kind(bt.PLASTER, bt.grey(1))),
            ("baseKind", bt.kind(bt.CONCRETE, bt.grey(10))),
            ("floors", 2),
            ("bayForm", "none"),
            ("bayCount", 2),
            ("ground", "shop"),
            ("roofEdge", "cornice"),
            ("windowStyle", "sash"),
            ("sockets", ["authoritative"]),
        ):
            self.assertFalse(bt.is_noop_trait({**noop, field: val}), (field, val))

        drop_id = self.by_x0[3100]["id"]

        def selective_baker(b, **kw):
            rec, meta = bt.bake_building_trait(b, **kw)
            if b["id"] == drop_id:
                rec = {**noop, "key": rec["key"]}
            return rec, meta

        payload, arc1, summary = ct.bake_city_traits(
            self.outlines, release="rel-city", mode="priors-only", trait_baker=selective_baker
        )
        self.assertEqual(summary["counts"]["pruned_noop"], 1)
        self.assertEqual(summary["counts"]["emitted"], 7)
        self.assertEqual(len(arc1), 8 + 7 * bt.ARC1_RECORD_BYTES)
        self.assertNotIn(f"0x{drop_id}", {r["key"] for r in payload["traits"]})

    def test_calibrated_overlay_and_strict_holdout_isolation(self):
        b_cp = self.by_x0[200]
        b_ma = self.by_x0[3100]
        b_noe_street = self.by_x0[19400]
        b_noe_1 = self.by_x0[20200]
        b_noe_2 = self.by_x0[20400]

        # Both nhoods polygon (b_noe_1, b_noe_2) and street `areas` (b_noe_street) are protected as holdouts.
        self.assertTrue(b_noe_street["held_out"])
        self.assertTrue(b_noe_1["held_out"])
        self.assertTrue(b_noe_2["held_out"])
        self.assertFalse(b_cp["held_out"])

        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            views_dir = root / "views_cp"
            views_dir.mkdir()
            crop_files = make_crop_files(views_dir, f"{b_cp['id']}-0-0", wall_rgb=(112, 72, 54), trim_rgb=(210, 204, 192))
            views_manifest = {
                "version": 1,
                "split": "clay_powell",
                "release": "rel-city",
                "buildings": [
                    {
                        "id": b_cp["id"],
                        "neighbourhood": b_cp["neighbourhood"],
                        "fronts": [{"front": 0, "primary": True, "views": [{"name": f"{b_cp['id']}-0-0", "doubtful": False, "files": crop_files}]}],
                    }
                ],
            }
            (views_dir / "views-manifest.json").write_text(json.dumps(views_manifest))

            v_ok = view(
                f"{b_cp['id']}-0-0",
                floors=3,
                ground="shop",
                bay="round",
                count=2,
                centres=[250, 750],
                roofEdge="cornice",
                windows="arched",
                skin="brick",
                trim="light",
                sockets=["awning"],
                occluded=[],
            )
            obs_path = root / "obs.json"
            obs_path.write_text(
                json.dumps(
                    {
                        "version": 1,
                        "split": "clay_powell",
                        "release": "rel-city",
                        "synthetic": False,
                        "buildings": [
                            {
                                "id": b_cp["id"],
                                "neighbourhood": b_cp["neighbourhood"],
                                "fronts": [{"front": 0, "primary": True, "views": [v_ok]}],
                            }
                        ],
                    }
                )
            )

            # 1. Clean calibrated run: b_cp calibrated with crop colour, all others (incl. Noe Valley) stay priors-only!
            priors_pay, _, _ = ct.bake_city_traits(self.outlines, release="rel-city", mode="priors-only")
            cal_pay, cal_arc1, cal_sum = ct.bake_city_traits(
                self.outlines,
                release="rel-city",
                mode="calibrated",
                observations_paths=[obs_path],
                views_dirs=[views_dir],
                min_views=1,
            )
            priors_map = {r["key"]: r for r in priors_pay["traits"]}
            cal_map = {r["key"]: r for r in cal_pay["traits"]}

            self.assertEqual(cal_sum["counts"]["calibrated_buildings"], 1)
            self.assertEqual(cal_sum["counts"]["crop_coloured_buildings"], 1)
            self.assertEqual(cal_sum["counts"]["priors_only_buildings"], 7)
            self.assertEqual(cal_sum["counts"]["survey_colour_preserved"], 7)
            self.assertEqual(cal_sum["counts"]["holdout_candidates"], 3)
            self.assertEqual(cal_sum["counts"]["holdout_emitted"], 3)
            self.assertEqual(cal_sum["counts"]["holdout_photo_hits"], 0)
            self.assertEqual(cal_sum["counts"]["neighbourhoods"][hc.HELD_OUT]["calibrated"], 0)

            k_cp = f"0x{b_cp['id']}"
            self.assertEqual((cal_map[k_cp]["bayForm"], cal_map[k_cp]["bayCount"], cal_map[k_cp]["windowStyle"]), ("round", 2, "arched"))
            self.assertEqual(cal_map[k_cp]["wall"] & 15, bt.BRICK)
            self.assertNotEqual(cal_map[k_cp]["wall"] >> 8, 0)
            self.assertIn("awning", cal_map[k_cp]["sockets"])

            # Every unobserved & holdout building matches priors-only identically (and keeps wall_ci == 0).
            for key, prec in priors_map.items():
                if key != k_cp:
                    self.assertEqual(cal_map[key], prec, key)
                    self.assertEqual(cal_map[key]["wall"] >> 8, 0, key)

            # 2. --omit-holdouts drops all 3 holdout buildings (Noe Valley polygon + Noe Valley street).
            omit_pay, _, omit_sum = ct.bake_city_traits(
                self.outlines,
                release="rel-city",
                mode="calibrated",
                observations_paths=[obs_path],
                views_dirs=[views_dir],
                omit_holdouts=True,
                min_views=1,
            )
            self.assertEqual(omit_sum["counts"]["omitted_holdouts"], 3)
            self.assertEqual(omit_sum["counts"]["holdout_emitted"], 0)
            self.assertEqual(omit_sum["counts"]["emitted"], 5)
            omit_keys = {r["key"] for r in omit_pay["traits"]}
            for hb in (b_noe_street, b_noe_1, b_noe_2):
                self.assertNotIn(f"0x{hb['id']}", omit_keys)

            # 3. Noe Valley is ALWAYS protected even if holdout_neighbourhoods=() is passed.
            leaked_obs = root / "leaked_obs.json"
            leaked_obs.write_text(
                json.dumps(
                    {
                        "version": 1,
                        "split": "multi_neighbourhood_sample",
                        "release": "rel-city",
                        "synthetic": False,
                        "buildings": [
                            {
                                "id": b_noe_1["id"],
                                "neighbourhood": "FakeLabel",  # key-based protection catches even spoofed neighbourhood!
                                "fronts": [{"front": 0, "primary": True, "views": [v_ok]}],
                            }
                        ],
                    }
                )
            )
            with self.assertRaisesRegex(ValueError, "held-out"):
                ct.bake_city_traits(
                    self.outlines,
                    release="rel-city",
                    mode="calibrated",
                    observations_paths=[leaked_obs],
                    holdout_neighbourhoods=(),
                )

            # 4. Leaked street-labelled holdout building in observations is refused.
            leaked_street_obs = root / "leaked_street_obs.json"
            leaked_street_obs.write_text(
                json.dumps(
                    {
                        "version": 1,
                        "split": "multi_neighbourhood_sample",
                        "release": "rel-city",
                        "synthetic": False,
                        "buildings": [{"id": b_noe_street["id"], "neighbourhood": "Mission", "fronts": []}],
                    }
                )
            )
            with self.assertRaisesRegex(ValueError, "held-out"):
                ct.bake_city_traits(
                    self.outlines,
                    release="rel-city",
                    mode="calibrated",
                    observations_paths=[leaked_street_obs],
                )

            # 5. Leaked priors-model trained_on (Noe Valley OR custom --holdout-neighbourhood) raises ValueError.
            clean_obs = {b_ma["id"]: {"v": 1, "status": "full", "fields": {"bay": "none", "skin": "stucco"}, "abstained": {}}}
            model = hp.fit_rule_predictor([b_ma], clean_obs, [b_noe_1["id"], b_noe_2["id"]])
            leaked_noe_model = {**model, "trained_on": [*model["trained_on"], f"0x{b_noe_1['id'].upper()}"]}
            with self.assertRaisesRegex(ValueError, "Noe Valley"):
                ct.bake_city_traits(self.outlines, mode="priors-only", priors_model=leaked_noe_model)

            with self.assertRaisesRegex(ValueError, "Mission"):
                ct.bake_city_traits(
                    self.outlines,
                    mode="priors-only",
                    priors_model=model,
                    holdout_neighbourhoods=["Mission"],
                )

            # 6. priors-only refuses observations and views_dirs; calibrated refuses leaked views, mock obs, and wrong release.
            with self.assertRaisesRegex(ValueError, "priors-only"):
                ct.bake_city_traits(self.outlines, mode="priors-only", observations_paths=[obs_path])
            with self.assertRaisesRegex(ValueError, "priors-only"):
                ct.bake_city_traits(self.outlines, mode="priors-only", views_dirs=[views_dir])

            mock_obs = root / "mock_obs.json"
            mock_obs.write_text(json.dumps({"version": 1, "split": "clay_powell", "release": "rel-city", "synthetic": True, "buildings": []}))
            with self.assertRaisesRegex(ValueError, "mock"):
                ct.bake_city_traits(self.outlines, release="rel-city", mode="calibrated", observations_paths=[mock_obs])

            wrong_rel_obs = root / "wrong_rel.json"
            wrong_rel_obs.write_text(json.dumps({"version": 1, "split": "clay_powell", "release": "other-rel", "synthetic": False, "buildings": []}))
            with self.assertRaisesRegex(ValueError, "release"):
                ct.bake_city_traits(self.outlines, release="rel-city", mode="calibrated", observations_paths=[wrong_rel_obs])

            leaked_views = root / "views_noe_leak"
            leaked_views.mkdir()
            (leaked_views / "views-manifest.json").write_text(
                json.dumps(
                    {
                        "version": 1,
                        "split": "multi_neighbourhood_sample",
                        "release": "rel-city",
                        "buildings": [{"id": b_noe_2["id"], "neighbourhood": "Spoofed", "fronts": []}],
                    }
                )
            )
            with self.assertRaisesRegex(ValueError, "held-out"):
                ct.bake_city_traits(self.outlines, release="rel-city", mode="calibrated", views_dirs=[leaked_views])

            # 7. ARC1 round-trip decode matches JSON records cleanly.
            decoded = bt.decode_arc1_bytes(cal_arc1)
            self.assertEqual(decoded, cal_pay["traits"])

    def test_order_independence_and_js_arc1_binary_roundtrip(self):
        raw, parcels, segments, hoods, ground, shops = self.city
        _, want_bin, _ = ct.bake_city_traits(self.outlines, release="rel-city", mode="priors-only")

        for seed in range(3):
            rng = random.Random(seed)
            outlines_s, _, _ = ct.join_city_outlines(
                rng.sample(raw, len(raw)),
                rng.sample(parcels, len(parcels)),
                rng.sample(segments, len(segments)),
                rng.sample(hoods, len(hoods)),
                ground,
                shops=rng.sample(shops, len(shops)),
            )
            _, got_bin, _ = ct.bake_city_traits(outlines_s, release="rel-city", mode="priors-only")
            self.assertEqual(got_bin, want_bin, f"seed {seed} changed ARC1 bytes")

        # Verify byte-for-byte parity with Node `engine/sf/place-rules.mjs` `readBuildingTraits` & `decodeBuildingTraits`.
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            arc1_path = root / "city.arc1"
            json_path = root / "city.json"
            payload, arc1_bytes, _ = ct.bake_city_traits(self.outlines, release="rel-city", mode="priors-only")
            arc1_path.write_bytes(arc1_bytes)
            json_path.write_bytes(hc.encoded(payload))

            js_check = r"""
            import assert from 'node:assert/strict'
            import { readFileSync } from 'node:fs'
            import { decodeBuildingTraits, readBuildingTraits } from './engine/sf/place-rules.mjs'

            const [arc1Path, jsonPath] = process.argv.slice(1)
            const fromBin = readBuildingTraits(arc1Path)
            const fromJson = readBuildingTraits(jsonPath)
            const rawBin = readFileSync(arc1Path)
            assert.equal(Buffer.compare(Buffer.from(fromBin), rawBin), 0)
            assert.equal(Buffer.compare(Buffer.from(fromJson), rawBin), 0)
            const decoded = decodeBuildingTraits(fromBin)
            const parsed = JSON.parse(readFileSync(jsonPath, 'utf8'))
            assert.equal(decoded.length, parsed.traits.length)
            assert.deepEqual(decoded.map((r) => `0x${r.key.toString(16).padStart(16, '0')}`), parsed.traits.map((r) => r.key))
            """
            ran = subprocess.run(
                ["node", "--input-type=module", "-e", js_check, str(arc1_path), str(json_path)],
                cwd=REPO,
                capture_output=True,
                text=True,
            )
            self.assertEqual(ran.returncode, 0, f"stdout:\n{ran.stdout}\nstderr:\n{ran.stderr}")

    def test_cli_outside_git_and_end_to_end_synthetic_release(self):
        # 1. Refuses --out or --summary inside a git repo before reading any inputs.
        with self.assertRaisesRegex(SystemExit, "git repository"):
            ct.main(["--out", str(Path(__file__).parent / "leak.arc1")])
        with tempfile.TemporaryDirectory() as folder:
            with self.assertRaisesRegex(SystemExit, "git repository"):
                ct.main(["--out", str(Path(folder) / "ok.arc1"), "--summary", str(Path(__file__).parent / "leak.json")])

        # 2. End-to-end CLI run on a tiny synthetic release, square archive, nhoods.geojson, and places.json.br.
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            rel_dir = root / "sf"
            tiles_dir = rel_dir / "releases/rel-cli/tiles/0"
            b1 = house(200, 100, 80, 160, streets=(0,), tile="0_0")
            # b2 has no EAVE bit on any vertex -> read_tiles recovers height from the BAY1 `top` grid (112 cells = 11.2 m -> 3 storeys).
            b2 = {
                "tile": "0_0",
                "style": 34,
                "base": 0,
                "verts": [[340, 100, 1 | 2], [430, 100, 1], [430, 250, 1], [340, 250, 4]],
            }
            write_bay1_tile(tiles_dir / "0_0.bay", 0, 0, [b1, b2], top_level=112)
            manifest = {"levels": [{"level": 0, "tiles": {"0_0": {"path": "tiles/0/0_0.bay"}}}]}
            (rel_dir / "releases/rel-cli/manifest.json").write_text(json.dumps(manifest))
            pin_path = root / "current.json"
            pin_path.write_text(json.dumps({"version": 1, "release": "rel-cli", "manifest": "releases/rel-cli/manifest.json"}))

            inputs_dir = root / "inputs"
            inputs_dir.mkdir()
            with zipfile.ZipFile(inputs_dir / "sq.zip", "w") as zf:
                zf.writestr("landuse.geojson", json.dumps({"type": "FeatureCollection", "features": []}))
                zf.writestr("footprints.geojson", json.dumps({"type": "FeatureCollection", "features": []}))
                zf.writestr("streets.geojson", json.dumps({"type": "FeatureCollection", "features": []}))
            with gzip.open(inputs_dir / "sq.detail.json.gz", "wt") as gz:
                json.dump({"assessor2025": {}, "extraDataSF": [], "osmBuildings": [], "osmBuildingTags": {}}, gz)
            with gzip.open(inputs_dir / "sq.json.gz", "wt") as gz:
                json.dump({"businesses": []}, gz)

            nhoods_path = root / "nhoods.geojson"
            nhoods_path.write_text(
                json.dumps(
                    {
                        "type": "FeatureCollection",
                        "features": [
                            {
                                "type": "Feature",
                                "properties": {"nhood": "Mission"},
                                "geometry": {
                                    "type": "Polygon",
                                    "coordinates": [[[-123.0, 37.0], [-122.0, 37.0], [-122.0, 38.0], [-123.0, 38.0], [-123.0, 37.0]]],
                                },
                            }
                        ],
                    }
                )
            )

            places_path = root / "places-raw.json.br"
            pack_br = "const fs=require('fs'),z=require('zlib');fs.writeFileSync(process.argv[1],z.brotliCompressSync(Buffer.from('{\"shops\":[]}')))"
            subprocess.run(["node", "-e", pack_br, str(places_path)], check=True)

            out_arc1 = root / "out/city.arc1"
            out_summary = root / "out/city_summary.json"
            with contextlib.redirect_stdout(io.StringIO()):
                ct.main(
                    [
                        "--release",
                        str(rel_dir),
                        "--pin",
                        str(pin_path),
                        "--inputs",
                        str(inputs_dir),
                        "--nhoods",
                        str(nhoods_path),
                        "--places",
                        str(places_path),
                        "--mode",
                        "priors-only",
                        "--out",
                        str(out_arc1),
                        "--summary",
                        str(out_summary),
                    ]
                )

            self.assertTrue(out_arc1.is_file())
            self.assertTrue(out_summary.is_file())
            decoded = bt.decode_arc1_bytes(out_arc1.read_bytes())
            self.assertEqual(len(decoded), 2)
            by_k = {r["key"]: r for r in decoded}
            b2_key = f"0x{hc.pack_key(hc.bounds_of(b2['verts'])):016x}"
            self.assertEqual(by_k[b2_key]["floors"], 3, "tile top-grid fallback should recover 11.2 m -> 3 storeys")
            summary = json.loads(out_summary.read_text())
            self.assertEqual(summary["counts"]["emitted"], 2)
            self.assertEqual(summary["counts"]["holdout_photo_hits"], 0)
            self.assertEqual(summary["out_format"], "arc1")
            self.assertEqual(summary["out_bytes"], 8 + 2 * bt.ARC1_RECORD_BYTES)
            # Zero raw key/address/collision lists leaked into summary JSON.
            self.assertNotIn("collision_list", summary["keys"])
            self.assertNotIn("saturated_list", summary["keys"])
            self.assertNotIn("traits", summary)


if __name__ == "__main__":
    unittest.main()
