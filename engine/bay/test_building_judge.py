"""Synthetic defects for the SF checkpoint. No browser or private data required."""
import io
import json
from pathlib import Path
import shutil
import struct
import subprocess
import sys
from tempfile import TemporaryDirectory
import unittest
import zipfile
from urllib.error import HTTPError
from unittest.mock import patch

import numpy as np
from PIL import Image

from building_checks import (ROWS, View, assess, blank_span, compare_layout, distance_faces, facade_checks, geometry, hill_rows,
                             interior, jagged, layout, matched_detail, pixel_index, pixels, row_pairs, wall_pixels, windows)
from building_evidence import WALL_BIT, count_edges
from building_judge import (ANCHORS, DIAGNOSTICS, EYES, HERE, ROAD_EYES, cameras, capture, checkpoint, check_pointer, photographs,
                            check_switched_displays, private_paths, source_digest, stage_build, stage_renderer_assets, staging_directory)
from full_run import digest, save
from north_beach_stage import tree_digest


class PairedCapture(unittest.TestCase):
    def setUp(self):
        root = Path(self.enterContext(TemporaryDirectory()))
        self.study, self.out, self.poses = root/"study", root/"frames", root/"poses.json"
        save(self.poses, {"A": {"street": [1, 2, 3, 90, 0]}, "B": {"street": [4, 5, 6, 8, 0]}})
        engine = self.engine = root/"repo/engine"
        self.enterContext(patch("building_judge.ENGINE", engine))
        for path in ("page/style.ts", "kit/src/index.ts", "make/maker.mjs", "blocks/renderer.ts", "probe/index.ts",
                     "package.json", "bay/building_faces.mjs", "player/serve.mjs", "test/style-c-anchors.mjs",
                     "test/kit.mjs", "test/sf-overlay.mjs", "test/sf-towers.mjs"):
            (engine/path).parent.mkdir(parents=True, exist_ok=True)
            (engine/path).write_text("committed")
        for dep in ("playwright", "playwright-core"):
            (engine/"node_modules"/dep).mkdir(parents=True)
        git = ["git", "-C", engine.parent, "-c", "user.name=Test", "-c", "user.email=test@example.invalid",
               "-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false"]
        subprocess.run([*git, "init", "-q"], check=True)
        subprocess.run([*git, "add", "engine"], check=True)
        subprocess.run([*git, "commit", "-qm", "fixture"], check=True)
        commit = subprocess.check_output([*git, "rev-parse", "HEAD"], text=True).strip()
        (engine/"sf/pilot").mkdir(parents=True)
        core = engine/"page/core.wasm"
        core.write_bytes(b"core")
        identity = dict(commit=commit, dirty=False, coreSha256=digest(core))
        self.enterContext(patch("north_beach.checkpoint_source", return_value=identity))
        inventory = self.study/"square/after-frontages.json"
        inventory.parent.mkdir(parents=True)
        save(inventory, [])
        square = dict(square="square", manualPhotoNotes=False, after=dict(sha256=digest(inventory)))
        report = dict(**identity, manualPhotoNotes=False, experiment="checkpoint", squares={"square": square},
                      buildSha256={})
        pins = {}
        for side, folder in (("before", "baseline"), ("after", "dist")):
            sf = self.study/folder/"sf"
            sf.mkdir(parents=True)
            (sf.parent/"page").mkdir()
            shutil.copyfile(core, sf.parent/"page/core.wasm")
            (sf.parent/"bay").mkdir()
            (sf.parent/"bay/marks.bin").write_bytes(b"original paint")
            manifest = sf/"manifest.json"
            save(manifest, {"side": side})
            pin = pins[side] = digest(manifest)
            rel = f"releases/{pin}/manifest.json"
            (sf/rel).parent.mkdir(parents=True)
            manifest.rename(sf/rel)
            save(sf/"current.json", dict(version=1, release=pin, manifest=rel))
            report["buildSha256"][side] = tree_digest(sf.parent)
        shutil.copyfile(self.study/"baseline/sf/current.json", engine/"sf/pilot/current.json")
        save(self.study/"comparison.json", dict(**pins, study=report))

        self.run_session = self.enterContext(patch("building_judge.run_session", side_effect=self.frames))
        self.png = root/"sample.png"
        Image.new("RGB", (1920, 1080)).save(self.png)

    def frames(self, args):
        self.assertIn("--building-pairs", args)
        out = args[args.index("--out")+1]
        out.mkdir()
        switched = "--shop-windows" in args
        self.assertEqual(switched, out.name == "after")
        source = json.loads(args[args.index("--building-source")+1])
        source["query"] = "shopWindows=1" if switched else ""
        names = args[args.index("--only")+1].split(",")
        for name in names:
            shutil.copyfile(self.png, out/f"{name}.png")
            save(out/f"{name}.json", dict(**source, camera=name, live=dict(shopWindows=switched)))
        save(out/"summary.json", dict(**source, cameras=dict.fromkeys(names)))

    def test_two_complete_sides(self):
        checkpoint(self.study, self.poses, self.out)
        result = json.loads((self.out/"checkpoint.json").read_text())
        self.assertEqual(self.run_session.call_count, 2)
        controls = {"A", "A-rain", "B", "B-rain", "columbus-road"}
        self.assertEqual(set(result["before"]["frames"]), controls)
        self.assertEqual(set(result["after"]["frames"]), controls | set(ANCHORS) |
                         {"columbus-rain", "homes-rain", "hill-day-car-rain"})
        self.assertNotEqual(result["before"]["snapshot"], result["after"]["snapshot"])
        self.assertEqual(result["comparisonSha256"], digest(self.study/"comparison.json"))
        self.assertEqual(result["before"]["buildSha256"], tree_digest(self.study/"baseline"))
        self.assertEqual(result["after"]["buildSha256"], tree_digest(self.study/"dist"))

    def test_older_study_cannot_self_certify_at_capture(self):
        comparison = self.study/"comparison.json"
        pins = json.loads(comparison.read_text())
        del pins["study"]["buildSha256"]
        save(comparison, pins)
        with self.assertRaisesRegex(ValueError, "pin both"):
            checkpoint(self.study, self.poses, self.out)
        self.run_session.assert_not_called()

    def test_replaced_road_paint_cannot_inherit_the_study_pin(self):
        for side in ("baseline", "dist"):
            marks = self.study/side/"bay/marks.bin"
            marks.write_bytes(b"replaced paint")
            with self.assertRaisesRegex(ValueError, "study build"):
                checkpoint(self.study, self.poses, self.out/side)
            self.assertFalse((self.out/side/"checkpoint.json").exists())
            marks.write_bytes(b"original paint")
        self.run_session.assert_not_called()

    def test_temporary_study_edit_never_reaches_the_server(self):
        served = []

        def edit(args):
            dist = args[args.index("--dist")+1]
            original = self.study/("dist" if "--shop-windows" in args else "baseline")/"bay/marks.bin"
            original.write_bytes(b"temporary edit")
            try:
                served.append((dist/"bay/marks.bin").read_bytes())
                self.frames(args)
            finally:
                original.write_bytes(b"original paint")

        self.run_session.side_effect = edit
        checkpoint(self.study, self.poses, self.out)
        self.assertEqual(served, [b"original paint"] * 2)
        self.assertFalse(list(self.out.glob(".building-judge-*")))

    def test_edit_between_preflight_and_copy_cannot_enter_clean_frames(self):
        def edited(out):
            (self.engine/"page/style.ts").write_text("late edit")
            (self.engine/"page/extra.js").write_text("untracked")
            (self.engine/"page/core.wasm").write_bytes(b"late rebuild")
            return staging_directory(out)

        seen = []

        def inspect(args):
            code = args[args.index("--code")+1]
            self.assertEqual((code/"page/core.wasm").read_bytes(), b"core")
            seen.append(((code/"page/style.ts").read_text(), (code/"page/extra.js").exists()))
            self.frames(args)

        self.run_session.side_effect = inspect
        with patch("building_judge.staging_directory", edited):
            checkpoint(self.study, self.poses, self.out)
        self.assertFalse(json.loads((self.out/"checkpoint.json").read_text())["dirty"])
        self.assertEqual(seen, [("committed", False)] * 2)

    def test_runner_rejects_shared_or_default_output_before_serving(self):
        self.out.mkdir()
        marker = self.out/"summary.json"
        marker.write_text("previous")
        args = ["node", HERE.parent/"test/style-c-anchors.mjs", "--building-pairs", "--building-poses", self.poses,
                "--building-source", json.dumps(dict(commit="a", snapshot="b", release="c")),
                "--dist", self.study, "--code", HERE.parent]
        for extra, reason in (([], "--checkpoint"), (["--out", self.out, "--shop-windows"], "EEXIST")):
            run = subprocess.run([*args, *extra], text=True, capture_output=True, timeout=15)
            self.assertNotEqual(run.returncode, 0)
            self.assertIn(reason, run.stderr)
            self.assertEqual(marker.read_text(), "previous")

    def test_interruption_cannot_mix_or_reuse_sides(self):
        def stop(args):
            if "--shop-windows" in args:
                raise InterruptedError
            self.frames(args)
        self.run_session.side_effect = stop
        with self.assertRaises(InterruptedError):
            checkpoint(self.study, self.poses, self.out)
        self.assertTrue((self.out/"before/session-1.json").is_file())
        self.assertFalse((self.out/"checkpoint.json").exists())
        with self.assertRaises(FileExistsError):
            checkpoint(self.study, self.poses, self.out)
        self.assertEqual(self.run_session.call_count, 2)

    def test_rebuilt_renderer_or_candidate(self):
        for flag in ("--code", "--dist"):
            def change(args):
                self.frames(args)
                if "--shop-windows" in args:
                    (args[args.index(flag)+1]/"main.js").write_text("rebuilt")
            self.run_session.side_effect = change
            out = self.out/flag
            with self.assertRaisesRegex(ValueError, "changed between camera sessions"):
                checkpoint(self.study, self.poses, out)
            self.assertFalse((out/"checkpoint.json").exists())

    def test_live_switch_disagrees_with_requested_query(self):
        def stale(args):
            self.frames(args)
            frame = args[args.index("--out")+1]/"A.json"
            data = json.loads(frame.read_text())
            data["live"]["shopWindows"] = True
            save(frame, data)
        self.run_session.side_effect = stale
        with self.assertRaisesRegex(ValueError, "switch"):
            checkpoint(self.study, self.poses, self.out)
        self.assertFalse((self.out/"checkpoint.json").exists())


class BuildingJudge(unittest.TestCase):
    def setUp(self):
        self.lots = [dict(x=100*i, u=100*i+100, z=0, w=0, length=100, nx=0, nz=-1,
                          storey=30, module=24, cornice=7, colours=1, residential=True,
                          a=10, b=20, base=25, stone=0, top=130, raised=False, hasOpening=False)
                     for i in range(4)]
        self.shops = [dict(x=10*i, z=0, nx=0, nz=-1, width=10, category=i, room=None)
                      for i in range(4)]

    def test_trial_pin_and_switch(self):
        pin = "a"*64
        pointer = dict(version=1, release=pin, manifest=f"releases/{pin}/manifest.json")
        check_pointer(pointer, pin)
        for invalid in (None, pin[:8], "b"*64):
            with self.assertRaises(ValueError):
                check_pointer(pointer, invalid)
        with self.assertRaises(ValueError):
            check_pointer(dict(pointer, manifest="../other"), pin)
        with TemporaryDirectory() as tmp:
            out = Path(tmp)
            code = out/"code"
            code.mkdir()
            source = dict(snapshot=source_digest(code, code))

            def ignored(args):
                self.assertIn("--shop-windows", args)
                group = args[args.index("--only")+1].split(",")
                (out/"summary.json").write_text(json.dumps(dict(**source, cameras=dict.fromkeys(group), query="")))

            with patch("building_judge.run_session", side_effect=ignored), self.assertRaisesRegex(ValueError, "switch"):
                capture(out, code, out/"poses.json", [], code, source, shop_windows=True)

    def test_both_switched_union_windows_in_each_light(self):
        slots = {"union": ["a", "b"], "union-rain": ["c", "d"], "grant": ["e"]}
        views = {k: dict(regions=[dict(file=f, face=dict(form=0), display=.25) for f in files])
                 for k, files in slots.items()}
        rows = dict(slots=slots, views=views)

        def check(query):
            report = dict(query=query, rows=rows, missing=[])
            check_switched_displays(report)
            return report
        self.assertFalse(check("shopWindows=1")["missing"])
        views["union"]["regions"][1]["display"] = .24
        report = check("shopWindows=1")
        self.assertEqual(report["switchedDisplays"], ["a", "c", "d", "e"])
        self.assertEqual(len(report["missing"]), 1)
        slots["union-rain"][0] = None
        self.assertEqual(len(check("shopWindows=1")["missing"]), 2)
        self.assertFalse(check("")["missing"])

    def test_one_opening_does_not_cover_a_wall(self):
        row = dict(self.lots[0], id="left", camera="test", a=10, b=10, base=10, top=100,
                   features=[dict(form=17, along=10, width=20, y=10, height=30)], glass=[])
        found = blank_span(row)["largest"]
        self.assertEqual((found["areaM2"], found["widthM"]), (72, 8))
        # Decoration is not glazing. Closing the wall with actual openings clears the span.
        row["features"].append(dict(form=20, along=50, width=100, y=10, height=90))
        self.assertEqual(blank_span(row)["largest"], found)
        row["glass"] = [(x, 10, 100) for x in (25, 50, 75)]
        self.assertIsNone(blank_span(row)["largest"])

    def test_unequal_roofs_but_continuous_bands(self):
        def slope(step):
            lots = []
            for i, r in enumerate(self.lots):
                grade = i*10
                features = [dict(form=form, y=above+i*step, grade=grade, height=6)
                            for form, above in [(13, 100), (24, 0), (10, 35), (17, 0)]]
                lots.append(dict(r, id=str(i), camera="hill", top=100+i*step, features=features))
            return lots
        flat, stepped = slope(1), slope(10)
        for lots in (flat, stepped):
            pairs = hill_rows(lots)["pairs"]
            self.assertEqual(len(pairs), 3)
            for pair in pairs:
                self.assertEqual(set(pair["bands"]), {"cornice", "base", "sill", "entrance"})
        self.assertEqual(geometry(flat, self.shops)["Hill stepping"]["levelPairs"], 0)
        self.assertTrue(all(b["continuous"] for pair in hill_rows(flat)["pairs"] for b in pair["bands"].values()))
        self.assertTrue(all(not b["continuous"] and b["errorM"] == 0
                            for pair in hill_rows(stepped)["pairs"] for b in pair["bands"].values()))
        self.assertTrue(any(abs(f["errorM"]) > .2 for f in hill_rows(flat)["approaches"]))
        self.assertFalse(any(f["errorM"] for f in hill_rows(stepped)["approaches"]))

    def test_registered_display_not_paint_or_sign(self):
        view = View.__new__(View)
        view.pose = dict(x=0, y=1.6, z=10, yaw=0, pitch=0, fov=70)
        view.depth = np.full((540, 960), 10.)
        view.displays = np.zeros((540, 960), bool)
        view.rgb = np.full((1080, 1920, 3), 65, np.uint8)
        face = dict(x=0, y=0, z=0, width=50, height=39, nx=0, nz=1, form=0)

        def read():
            rgb, mask, _ = interior(view, face)
            return layout(rgb, mask, True)

        # Pendant row, stock, counter and a pot in front of it.
        for x in (830, 950, 1070):
            view.rgb[498:515, x:x+22] = 220
        for x in range(810, 1120, 18):
            view.rgb[537:555, x:x+9] = 145
        view.rgb[560:565, 800:1120] = 180
        view.rgb[552:594, 1020:1060] = 24
        old = read()
        self.assertEqual(interior(view, face)[2]["display"], 0)
        view.displays[:, 420:540] = True
        self.assertGreater(interior(view, face)[2]["display"], .5)
        view.rgb[:465] = [250, 20, 45]
        view.rgb[620:] = 255
        view.rgb[470:610] = .65*view.rgb[470:610] + [55, 5, 90]
        self.assertTrue(compare_layout(old, read(), True)["repeated"])
        view.rgb[470:610] = 80
        self.assertIsNone(compare_layout(old, read(), True))
        # Three machines in place of the shelf.
        y, x = np.ogrid[:1080, :1920]
        for cx in (864, 960, 1056):
            view.rgb[(x-cx)**2+(y-554)**2 < 39**2] = 205
            view.rgb[(x-cx)**2+(y-554)**2 < 30**2] = 45
        self.assertFalse(compare_layout(old, read(), True)["repeated"])
        view.depth[:, 420:540] = 4
        self.assertIsNone(interior(view, face))

    def test_same_window_new_colour_and_changed_sash(self):
        mask = np.ones((60, 48), bool)
        rgb = np.full((60, 48, 3), 30, np.float32)
        rgb[28:32] = 130
        rail = layout(rgb, mask, False)
        self.assertIsNone(compare_layout(rail, rail, False))
        rgb[5:8] = 150
        rgb[51:54] = 110
        old = layout(rgb, mask, False)
        changed = layout(rgb+[30, 0, 75], mask, False)
        self.assertTrue(compare_layout(old, changed, False)["repeated"])
        rgb[:] = 30
        rgb[:, 22:26] = 190
        self.assertFalse(compare_layout(old, layout(rgb, mask, False), False)["repeated"])
        row = [dict(x=i*24, y=50+i, z=0, nx=0, nz=1, width=15, form=10) for i in range(3)]
        row.extend([dict(row[1], y=85), dict(row[0], nz=-1), dict(row[2], z=50)])
        self.assertEqual([(i, j) for i, j, *_ in row_pairs(row, [old]*len(row))], [(0, 1), (1, 2)])
        attempts = list(row_pairs(row[:3], [old, rail, changed]))
        self.assertIsNone(attempts[0][-1])
        self.assertEqual(attempts[1][:3], (0, 2, 1))
        self.assertTrue(attempts[1][-1]["repeated"])

    def test_packed_sample_and_filter_footprint(self):
        i, j = pixel_index(np.array([960.2]), np.array([540.2]))
        self.assertEqual((i[0]//2, j[0]//2), (479, 269))
        view = View.__new__(View)
        view.rgb = np.zeros((1080, 1920, 3), np.uint8)
        view.depth = np.full((540, 960), 25.)
        view.rgb[:, 15] = 255
        view.depth[:, 7] = 5
        rgb, allowed = view.sample(np.array([20.5, 28.5]), np.array([90., 90.]), 25, radius=2, guard=True)
        self.assertGreater(rgb[0, 0], 0)
        self.assertEqual(allowed.tolist(), [False, True])
        # The second bilinear tap lies across a packed-block boundary.
        _, allowed = view.sample(np.array([14.2]), np.array([90.]), 25, guard=True)
        self.assertFalse(allowed[0])

    def test_fixture_parallax(self):
        mask = np.ones((60, 144), bool)
        rgb = np.full((60, 144, 3), 70, np.float32)
        for x in (16, 55, 94):
            rgb[4:10, x:x+6] = 225
        rgb[19:31, 18:130:7] = 15
        rgb[40:54, 80:98] = 120
        old = layout(rgb, mask, True)
        for start, end, dx in [(0, 16, 12), (16, 36, -9), (36, 60, 6)]:
            rgb[start:end] = np.roll(rgb[start:end], dx, 1)
        result = compare_layout(old, layout(rgb, mask, True), True)
        self.assertTrue(result["repeated"])
        self.assertTrue(all(f["correlation"] > .95 for f in result["fixtures"]))
        # A common pendant alone cannot condemn a different room.
        rgb[16:] = 70
        rgb[20:27, 20:102] = 170
        rgb[35:56, 25:62] = 130
        self.assertFalse(compare_layout(old, layout(rgb, mask, True), True)["repeated"])

    def test_prefiltered_detail_and_boundaries(self):
        y, x = np.mgrid[:120, :120]
        checker = ((x+y) % 2)*255
        facade = np.where((x % 30 < 12) & (y % 40 < 25), 10, 175)
        view = View.__new__(View)
        view.depth = np.full((540, 960), 100.)
        def sample(lum):
            view.rgb = np.repeat(lum[..., None], 3, axis=-1).astype(np.uint8)
            u, v = np.meshgrid(np.arange(6, 114, 3), np.arange(6, 114, 3))
            return view.sample(u+.5, v+.5, 100, radius=2.4)
        near, mask = sample(facade)
        far, _ = sample(facade*.7+25)
        result = matched_detail(near, far, mask)
        self.assertGreater(result["share"], .95)
        aliased, _ = sample(checker)
        self.assertEqual(matched_detail(near, aliased, mask)["retained"], 0)
        self.assertIsNone(matched_detail(aliased, aliased, mask)["share"])
        # The old raw edge fraction rewards precisely this failure.
        vis = np.full((30, 30, 4), [9, 1, 55, 0], np.uint8)
        self.assertTrue((wall_pixels(view.rgb, vis, np.ones((2, 3)))[2] > 12).all())
        view.depth[:, 30:] = 12
        edge, mask = sample(np.where(x >= 60, 255, 0))
        self.assertEqual(matched_detail(edge, edge, mask)["reference"], 0)

    def test_matched_distance_follows_real_scale(self):
        wall = dict(self.lots[0], x=-50, u=50, nz=1, base=0, top=120, id="house")
        def camera(distance, alias=False, side=0, projection=0):
            view = View.__new__(View)
            view.pose = dict(x=side, y=7, z=distance, yaw=0, pitch=0, fov=70)
            v, u = np.ogrid[:1080, :1920]
            pitch = (distance-projection)*np.tan(np.deg2rad(35))/540
            x, y = (u+.5-960)*pitch, (540-v-.5)*pitch
            view.depth = np.sqrt(x*x + y*y + (distance-projection)**2)[1::2, 1::2]
            # The same physical window grid at each perspective. Replace
            # it with one-pixel alternation for the false-detail control.
            pattern = ((x+side) % 2 < 1) & (y % 3 < 1.5) if not alias else (u+v) % 2
            view.rgb = np.repeat((20+200*pattern)[..., None], 3, axis=-1).astype(np.uint8)
            return view
        with TemporaryDirectory() as tmp:
            near, far = camera(35), camera(110)
            def measure(view):
                return distance_faces(near, view, [wall], Path(tmp))
            correct, = measure(far)
            self.assertGreater(correct["share"], .9)
            self.assertGreater(correct["correlation"], .9)
            self.assertEqual(measure(near), [])
            self.assertEqual(measure(camera(110, True))[0]["retained"], 0)
            # A narrow post off the centre of the sampled pixel. It
            # contaminates the prefilter even though the centre is clear.
            far.depth[:, 481] = 12
            _, visible = far.sample(np.array([960.5]), np.array([540.5]), 110, radius=1.2, guard=True)
            self.assertFalse(visible[0])
            # A bay a metre in front of the surveyed wall. Moving
            # sideways changes which part of its face each ray hits.
            near = camera(35, side=14, projection=1)
            bay, = measure(camera(110, side=-5, projection=1))
            self.assertGreater(bay["share"], .9)
            self.assertGreater(bay["reliefM"], .95)

    def test_thin_lines_over_glass(self):
        rgb = np.full((60, 48, 3), 55., np.float32)
        rgb[12:14] = 6
        rgb[22:24] = 4
        _, support = layout(rgb, np.ones((60, 48), bool), False)
        self.assertFalse(support[12:14].any())
        self.assertFalse(support[22:24].any())
        self.assertTrue(support[40, 20])

    def test_missing_evidence_cannot_clear(self):
        results = assess(dict(walls=[], blank=0, hill=dict(pairs=[], approaches=[]), offsets=0),
                         dict(pairs=[], relighting=None, unrelated=[]), [])
        self.assertIn("No usable union comparison", results["missing"])
        self.assertIn("No usable upper comparison", results["missing"])
        self.assertIn("No usable upper row on grant", results["missing"])
        self.assertIn("Union day and wet-night control did not register", results["missing"])
        self.assertIn("Fewer than three matched distance faces", results["missing"])

    def test_complete_controls_and_reversed_roof(self):
        # A downhill extra storey can reverse just the roof. All other
        # features should follow the same slope as their pavement.
        bands = {name: dict(gradeM=1, continuous=False, reversed=name == "cornice")
                 for name in ("cornice", "entrance", "base", "sill")}
        structure = dict(walls=[{}], blank=0, offsets=0, hill=dict(pairs=[dict(bands=bands)], approaches=[{}]))
        pairs = [dict(kind=k, camera="grant" if k == "upper" else "union", match=dict(repeated=False))
                 for k in ("upper", "neighbours", "shop", "union", "union-rain", "crossStreet")]
        rows = dict(pairs=pairs, relighting=dict(repeated=True), unrelated=[pairs[0]])
        distance = [dict(reference=100, share=1, correlation=1) for _ in range(3)]
        self.assertEqual(assess(structure, rows, distance), dict(missing=[], failures=[]))
        bands["cornice"]["continuous"] = True
        pairs[3]["match"]["repeated"] = True
        distance[0]["share"] = 0
        self.assertEqual(len(assess(structure, rows, distance)["failures"]), 3)

    def test_runs_and_slope(self):
        before = geometry(self.lots, self.shops)
        self.assertEqual(before["Separate houses"]["longestRun"], 4)
        self.assertEqual(before["Hill stepping"]["levelPairs"], 3)
        self.assertEqual(before["Hill stepping"]["maxPlainBaseM"], 1.5)
        self.assertEqual(before["Rooflines"]["blankShare"], 1)
        self.assertEqual(before["Entrances"]["share"], 0)
        for i, r in enumerate(self.lots):
            r.update(top=130+10*i, stone=15, hasOpening=True, raised=True)
        self.lots[1]["colours"] = 2
        self.lots[2]["cornice"] = 0
        self.lots[0]["b"] = 15  # Exactly five percent is excluded.
        after = geometry(self.lots, self.shops)
        self.assertEqual(after["Separate houses"]["longestRun"], 1)
        self.assertEqual(after["Hill stepping"], dict(pairs=2, medianStepM=1, levelPairs=0, maxPlainBaseM=0))
        self.assertEqual(after["Rooflines"]["cornicesPer100m"], 7.5)
        self.assertEqual(after["Rooflines"]["blankShare"], 0)
        self.assertEqual(after["Entrances"]["raised"], 3)

    def test_shop_pairs(self):
        self.assertEqual(geometry(self.lots, self.shops)["Shops"]["repeated"], 0)
        self.shops[0]["category"] = 1
        self.shops[1]["room"] = self.shops[2]["room"] = "cafe"
        self.shops[3]["nz"] = 1
        self.assertEqual(geometry(self.lots, self.shops)["Shops"], dict(repeated=2, pairs=2, share=1))
        with self.assertRaises(ValueError):
            geometry(self.lots, [])

    def test_window_light_and_variance(self):
        day = np.zeros((1080, 1920, 3), np.uint8)
        night = np.zeros_like(day)
        self.assertEqual(windows(day, night)["meanVariance"], 0)
        x, y = ROWS[1][1]
        day[y-5:y+6, x-4:x+5] = [210, 130, 60]
        result = windows(day, night)
        self.assertGreater(result["meanVariance"], 0)
        self.assertEqual(result["lit"], 0)
        for (x, y), colour in zip(ROWS[2], ([210, 130, 60], [108, 154, 189], [50, 82, 150])):
            night[y-5:y+6, x-4:x+5] = colour
        self.assertEqual(windows(day, night)["lit"], 2)
        self.assertEqual(windows(day, night)["meanVariance"], result["meanVariance"])
        self.assertEqual(windows(np.zeros_like(day), night)["lit"], 2)

    def test_wall_mask_depth_and_colour(self):
        frame = np.full((32, 32, 3), 100, np.float32)
        vis = np.full((8, 8, 4), [9, 1, 15, 0], np.uint8)
        vis[0] = [9, 1, 70, 0]
        vis[1] = [0, 0, 70, 0]
        frame[2, 2] = 150
        frame[18, 18] = 105
        grain, near, far, paint, palette = wall_pixels(frame, vis, np.array([[0, 0, 0], [1, 0, 0]]))
        self.assertEqual(len(near), 48)
        self.assertEqual(len(far), 8)
        self.assertEqual(sum(far > 12), 1)
        self.assertAlmostEqual(float(max(grain)), 5, places=4)
        self.assertTrue(np.all(paint[:, 0] == 0))
        self.assertTrue(np.all(palette == 1))
        frame[18, 18] = 125
        louder = wall_pixels(frame, vis, np.array([[0, 0, 0], [1, 0, 0]]))[0]
        self.assertEqual(len(louder), len(grain))
        self.assertGreater(np.mean(louder**2), np.mean(grain**2))

    def test_edge_iron_and_shadow(self):
        frame = np.zeros((1080, 1920, 3), np.uint8)
        with self.assertRaises(ValueError):
            jagged(frame)
        x = np.arange(1174, 1301)
        y = np.rint(163 + 0.412*(x-1172)).astype(int)
        frame[y, x, 0] = 220
        smooth = jagged(frame)
        frame[y, x] = 0
        frame[y + (x%8)-4, x, 0] = 220
        self.assertGreater(jagged(frame), smooth+1)
        with TemporaryDirectory() as tmp:
            out = Path(tmp)
            vis = np.full((270, 480, 4), [9, 1, 15, 0], np.uint8)
            vis[:10, :, 2] = 100
            frame[228:245, 1180:1196] = 90
            for name in ("grant", "rain", "homes", "columbus", "hill-day-car"):
                Image.fromarray(frame).save(out / (name+".png"))
                vis.tofile(out / (name+".walls"))
            a = pixels(out, [0]*4+[1]*4)
            self.assertEqual(a["Ironwork"]["darkShare"], 1)
            self.assertAlmostEqual(a["Colour"]["corniceDrop"], 90)
            frame[401:685, 692:743] = 150
            Image.fromarray(frame).save(out / "homes.png")
            self.assertEqual(pixels(out, [0]*4+[1]*4)["Ironwork"]["darkShare"], 0)

    def test_reviewed_seams_and_unrelated_flag(self):
        h = [0x31594142, 0, 0, 100] + [0]*8 + [1, 4, 0, 0]
        row = struct.pack("<6i", 0, 4, 265, WALL_BIT, 0, 0)
        outline = struct.pack("<12i", 10,10,2, 110,10,2, 110,30,0, 10,30,6)
        record = {"10,10;110,10;110,30;10,30": dict(ends=[3], fromWall=9, palette=1)}
        data = struct.pack("<16i", *h)+row+outline
        self.assertEqual(count_edges(data, {})["reviewed"], 0)
        self.assertEqual(count_edges(data, record)["reviewed"], 2)
        other = struct.pack("<6i", 0, 4, (2 << 8) | 9, WALL_BIT, 0, 0)
        counts = count_edges(struct.pack("<16i", *h)+other+outline, record)
        self.assertEqual((counts["streetEdges"], counts["reviewed"]), (2, 0))
        h[1] = 100
        self.assertEqual(count_edges(struct.pack("<16i", *h)+row+outline, record)["streetEdges"], 1)

    def test_panel_coverage(self):
        rows = json.loads((HERE / "neighbourhoods.json").read_text())
        self.assertEqual(set(EYES), {r["image"] for r in rows})
        poses = cameras(rows)
        for row in rows:
            name = row["place"]
            self.assertEqual(poses[name]["road"], name in ROAD_EYES)
            self.assertEqual(poses[name]["street"][3:], [row["yaw"], 0])
        with TemporaryDirectory() as tmp:
            p = Path(tmp)
            self.assertEqual(photographs(rows, p, p, p/"out"),
                             {r["place"]: "Survey archive missing" for r in rows})

    def test_judge_killed(self):
        # Start the real pipe watchers with a tiny Node session instead of Chrome.
        node = """
import { watchJudge } from '../test/style-c-anchors.mjs'
const timeout = setTimeout(() => process.exit(1), 8000)
watchJudge(() => { clearTimeout(timeout); console.log('stopped') })
console.log('ready')
"""
        script = """
from pathlib import Path
import sys
from building_judge import staging_directory, run_session
with staging_directory(Path(sys.argv[1])) as tmp:
    (tmp/'asset').write_bytes(b'private')
    run_session(['node', '--input-type=module', '-e', sys.argv[2]])
"""
        with TemporaryDirectory() as out, subprocess.Popen(
            [sys.executable, "-c", script, out, node], cwd=HERE, text=True,
            stdout=subprocess.PIPE, stderr=subprocess.PIPE,
        ) as judge:
            self.assertEqual(judge.stdout.readline().strip(), "ready")
            self.assertEqual(len(list(Path(out).glob("*/asset"))), 1)
            judge.kill()
            stdout, stderr = judge.communicate(timeout=12)
            self.assertEqual(stdout.strip(), "stopped", stderr)
            self.assertEqual(list(Path(out).iterdir()), [])

    def test_shutdown_during_staging(self):
        spawn = subprocess.Popen
        helpers = []

        def start(*args, **kwargs):
            helpers.append(spawn(*args, **kwargs))
            return helpers[-1]

        with TemporaryDirectory() as out, patch("building_judge.subprocess.Popen", side_effect=start):
            with staging_directory(Path(out)) as tmp:
                (tmp/"asset").write_bytes(b"private")
                helpers[0].terminate()  # Host shutdown signals the helper too.
            self.assertFalse(tmp.exists())

    def test_street_assets_in_both_builds(self):
        with TemporaryDirectory() as tmp:
            p = Path(tmp)
            engine = p/"engine"
            (engine/"page").mkdir(parents=True)
            (engine/"page/brotli.wasm").write_bytes(b"decoder")
            (engine/"kit").mkdir()
            (engine/"kit/voxelmorphism.css").write_text("sheet")
            for name in ("sf-walks.mjs", "text.mjs"):
                shutil.copyfile(HERE.parent/name, engine/name)
            for mode in ("bundled", "unbundled"):
                dist = p/mode
                dist.mkdir()
                if mode == "unbundled":
                    (dist/"sf-walks.js").write_text("throw Error('stale module')")
                    (dist/"sf-walks.js.br").write_bytes(b"stale")
                staged = stage_build(dist, p/(mode+"-copy"), [])
                with patch("building_judge.ENGINE", engine):
                    stage_renderer_assets(staged)
                self.assertFalse((staged/"sf-walks.js.br").exists())
                self.assertEqual((staged/"page/brotli.wasm").read_bytes(), b"decoder")
                self.assertEqual((staged/"kit/voxelmorphism.css").read_text(), "sheet")
                subprocess.run(["node", "--input-type=module", "-e", """
import { createWalkGraph } from './sf-walks.js'
import { text } from './text.js'
if (!createWalkGraph() || text('walk', 4) !== 'walk') process.exit(1)
"""], cwd=staged, check=True)

    def test_serial_capture(self):
        rows = json.loads((HERE / "neighbourhoods.json").read_text())
        seen = []
        with TemporaryDirectory() as tmp:
            out = Path(tmp)

            code = out / "private overlay"
            code.mkdir()
            dist = out / "dist"
            (dist / "sf").mkdir(parents=True)
            (dist / "sf/index.html").write_text("page")
            (dist / "bay").mkdir()
            (dist / "bay/places.json").write_text("{}")
            marks = dist / "bay/marks.bin"
            marks.write_bytes(b"before")
            core = code / "core.wasm"
            core.write_bytes(b"before")
            source = dict(commit="a", snapshot=source_digest(code, dist), release="pinned")

            def run(args):
                self.assertIn("--code", args)
                self.assertEqual(args[args.index("--code")+1], code)
                group = args[args.index("--only")+1].split(",")
                self.assertLessEqual(len(group), 8)
                seen.extend(group)
                (out / "summary.json").write_text(json.dumps(dict(**source, query="", cameras=dict.fromkeys(group))))

            with patch("building_judge.run_session", side_effect=run):
                capture(out, dist, out/"poses.json", rows, code, source)
            self.assertEqual(seen, list(ANCHORS) + DIAGNOSTICS + [r["place"] for r in rows])

            def changed(args):
                run(args)
                asset.write_bytes(b"after")

            for asset in (core, marks):
                with patch("building_judge.run_session", side_effect=changed):
                    with self.assertRaisesRegex(ValueError, "changed between camera sessions"):
                        capture(out, dist, out/"poses.json", rows, code, source)
                asset.write_bytes(b"before")

    def test_project_again_from_private_copy(self):
        row = json.loads((HERE / "neighbourhoods.json").read_text())[0]
        name, image = row["place"], row["image"]
        with TemporaryDirectory() as tmp:
            p = Path(tmp)
            (p / "references").mkdir()
            Image.new("RGB", (960, 540)).save(p / "references" / (name + ".jpg"))
            raw = p / "photos" / name
            raw.mkdir(parents=True)
            (raw / "cameras.json").write_text("[]")
            jpg = raw / (image + ".jpg")
            jpg.write_bytes(b"original")

            def fetch(inputs, cache, selected):
                copy = cache / name / jpg.name
                self.assertEqual(copy.read_bytes(), b"original")
                copy.write_bytes(b"download")
                return None

            x, _, z = EYES[image]
            with patch("building_judge.external_photo", side_effect=fetch), patch(
                    "building_judge.reference", return_value=(x, z)) as project:
                moved = dict(row, yaw=row["yaw"] + 10)
                self.assertEqual(photographs([moved], p, p, p/"out"), {})
                project.assert_called_once_with(p, p/"out", name, row["square"], image, moved["yaw"], None)
            self.assertEqual(jpg.read_bytes(), b"original")

    def test_cached_panorama_ids(self):
        row = json.loads((HERE / "neighbourhoods.json").read_text())[0]
        name, image = row["place"], row["image"]
        x, _, z = EYES[image]
        with TemporaryDirectory() as tmp, patch("recognition.cells", return_value=(x*10, z*10)):
            p = Path(tmp)
            raw = p/"photos"/name
            raw.mkdir(parents=True)
            photo = io.BytesIO()
            Image.new("RGB", (32, 16)).save(photo, "PNG")
            (raw/(image+".jpg")).write_bytes(photo.getvalue())
            camera = dict(computed_geometry={"coordinates": [0, 0]}, computed_rotation=[0, 0, 0])
            for source, id_ in (("string", image), ("numeric", int(image)), ("archive", int(image))):
                meta = json.dumps([dict(camera, id=id_)])
                (raw/"cameras.json").write_text(meta)
                with zipfile.ZipFile(p/(row["square"]+".zip"), "w") as archive:
                    archive.writestr("naip.png", photo.getvalue())
                    if source == "archive":
                        archive.writestr("photos/cameras.json", meta)
                        archive.writestr("photos/"+image+".jpg", photo.getvalue())
                with patch("neighbourhood_panel.BAY", p), patch("building_judge.BAY", p):
                    self.assertEqual(photographs([row], p, p, p/source), {})
                self.assertTrue((p/source/(name+".jpg")).is_file())

    def test_refresh_numeric_panorama(self):
        from neighbourhood_panel import external_photo
        row = json.loads((HERE / "neighbourhoods.json").read_text())[0]
        with TemporaryDirectory() as tmp:
            p = Path(tmp)
            with zipfile.ZipFile(p/(row["square"]+".zip"), "w"):
                pass
            folder = p/row["place"]
            folder.mkdir()
            meta = folder/"cameras.json"
            meta.write_text(json.dumps([dict(id=int(row["image"]))]))
            (p/"keys").mkdir()
            (p/"keys/mapillary.token").write_text("synthetic")
            camera = dict(id=int(row["image"]), camera_type="spherical", thumb_2048_url="synthetic")
            with patch("neighbourhood_panel.BAY", p), patch("neighbourhood_panel.fetch",
                    side_effect=[json.dumps(camera), b"photo"]):
                fresh = external_photo(p, p, row)
                self.assertEqual(external_photo(p, p, row), fresh)
            self.assertEqual(json.loads(meta.read_text()), [fresh[0]])

    def test_unavailable_panorama(self):
        row = json.loads((HERE / "neighbourhoods.json").read_text())[0]
        with TemporaryDirectory() as tmp:
            p = Path(tmp)
            with zipfile.ZipFile(p / (row["square"] + ".zip"), "w"):
                pass
            with patch("neighbourhood_panel.BAY", p), patch("building_judge.BAY", p):
                self.assertEqual(photographs([row], p, p, p/"no-token"),
                                 {row["place"]: "Mapillary token missing"})
            (p / "keys").mkdir()
            (p / "keys/mapillary.token").write_text("synthetic")
            for code in (404, 401, 500):
                error = HTTPError("https://example.invalid", code, "test", {}, None)
                with patch("neighbourhood_panel.BAY", p), patch("urllib.request.urlopen", side_effect=error):
                    if code == 404:
                        self.assertEqual(photographs([row], p, p, p/"out"),
                                         {row["place"]: "Panorama unavailable (HTTP 404)"})
                    else:
                        with self.assertRaisesRegex(RuntimeError, f"HTTP {code}"):
                            photographs([row], p, p, p/str(code))

    def test_linked_build(self):
        with TemporaryDirectory() as tmp:
            p = Path(tmp)
            dist, panel, release = p/"dist", p/"panel", p/"release"
            for folder in (dist, panel, release):
                folder.mkdir()
            ref = p/"ref.webp"
            ref.write_bytes(b"private")
            (panel/"cameras.json").write_text("[]")
            private = private_paths(dist, p/"out", panel, p/"inputs", [ref])
            (dist/"tiles").symlink_to(release, target_is_directory=True)
            for target in (ref, panel/"cameras.json", panel, p):
                alias = release/"alias"
                alias.symlink_to(target)
                with self.assertRaisesRegex(ValueError, "links to private data"):
                    stage_build(dist, p/"copy", private)
                self.assertFalse((p/"copy").exists())
                alias.unlink()
            (release/"data").write_bytes(b"tile")
            frozen = stage_build(dist, p/"copy", private)
            self.assertFalse((frozen/"tiles").is_symlink())
            self.assertEqual((frozen/"tiles/data").read_bytes(), b"tile")

    def test_rebuild_during_staging(self):
        with TemporaryDirectory() as tmp:
            p = Path(tmp)
            dist = p/"dist"
            dist.mkdir()
            (dist/"marks.bin").write_bytes(b"old")
            (dist/"current.json").write_text("{}")
            copy = shutil.copytree

            def rebuild(src, dest, **options):
                copy(src, dest, **options)
                (p/"replacement").write_bytes(b"new")
                (p/"replacement").replace(src/"marks.bin")

            with patch("building_judge.shutil.copytree", side_effect=rebuild):
                with self.assertRaisesRegex(ValueError, "changed during staging"):
                    stage_build(dist, p/"copy", [])

    def test_private_routes(self):
        with TemporaryDirectory() as tmp:
            p = Path(tmp)
            dist = p / "dist"
            dist.mkdir()
            (p / "alias").symlink_to(dist, target_is_directory=True)
            private_paths(dist, p/"out", p/"panel", p/"inputs", [p/"ref"])
            for args in ((dist/"out", p, p, []), (p, p/"alias", p, []), (p, p, p, [dist/"ref"])):
                with self.assertRaisesRegex(ValueError, "served SF build"):
                    private_paths(dist, *args)


if __name__ == "__main__" and sys.argv[1:2] == ["--baseline"]:
    # Optional replay against the faulty, pinned default. Read first hits
    # and native captures again. Never accept the builder's checks.json.
    root = Path(sys.argv[2])
    del sys.argv[1:3]

    class PinnedBaseline(unittest.TestCase):
        def test_fitted_awnings_occlude_the_window(self):
            # The old voxel hit at these training pixels was 27.8 and
            # 16.2 metres away. Both rays meet a fitted awning first.
            for name, x, y, wall in (("grant", 785, 632, 27.5), ("columbus", 1215, 561, 15.6)):
                depth = View(root, name).depth[y//2-6:y//2+6, x//2-4:x//2+4]
                self.assertGreater(np.median(depth), 0)
                self.assertLess(np.median(depth), wall-1)

        def test_existing_defects(self):
            data = json.loads((root/"faces.json").read_text())
            for name in [*ANCHORS, *DIAGNOSTICS, *cameras(json.loads((HERE/"neighbourhoods.json").read_text()))]:
                state = json.loads((root/(name+".json")).read_text())
                self.assertEqual(state["query"], "")
                self.assertTrue(state["release"].startswith("97b6418b9d4b"))
                self.assertEqual(state["snapshot"], json.loads((root/"union.json").read_text())["snapshot"])
            with TemporaryDirectory() as tmp:
                report = facade_checks(root, data, Path(tmp)/"examples")
            old = geometry(data["lots"], data["shops"]) | pixels(root, data["palette"])
            rows, s = report["rows"], report["structure"]
            self.assertEqual(old["Separate houses"]["sameShapePairs"], 0)
            for kind in ("upper", "neighbours", "crossStreet"):
                self.assertTrue(any(p["kind"] == kind and p["match"] and p["match"]["repeated"]
                                    for p in rows["pairs"]), kind)
            self.assertTrue(rows["relighting"]["repeated"])
            for name in ("union", "union-rain"):
                self.assertIn(f"No usable {name} comparison", report["missing"])
            self.assertEqual(old["Hill stepping"]["levelPairs"], 0)
            self.assertGreater(s["continuous"], 0)
            self.assertGreater(s["offsets"], 0)
            self.assertGreater(s["blank"], old["Rooflines"]["blank"])
            self.assertGreater(old["Distance"]["ratio"], 1)
            self.assertTrue(any(f.startswith("Lost facade detail") for f in report["failures"]))


if __name__ == "__main__":
    unittest.main()
