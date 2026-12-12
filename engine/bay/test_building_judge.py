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

from building_checks import ROWS, geometry, jagged, pixels, wall_pixels, windows
from building_evidence import WALL_BIT, count_edges
from building_judge import (ANCHORS, EYES, HERE, ROAD_EYES, cameras, capture, photographs,
                            private_paths, source_digest, stage_build, stage_renderer_assets, staging_directory)


class BuildingJudge(unittest.TestCase):
    def setUp(self):
        self.lots = [dict(x=100*i, u=100*i+100, z=0, w=0, length=100, nx=0, nz=-1,
                          storey=30, module=24, cornice=7, colours=1, residential=True,
                          a=10, b=20, base=25, stone=0, top=130, raised=False, hasOpening=False)
                     for i in range(4)]
        self.shops = [dict(x=10*i, z=0, nx=0, nz=-1, width=10, category=i, room=None)
                      for i in range(4)]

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
                (out / "summary.json").write_text(json.dumps(dict(**source, query="")))

            with patch("building_judge.run_session", side_effect=run):
                capture(out, dist, out/"poses.json", rows, code, source)
            self.assertEqual(seen, list(ANCHORS) + [r["place"] for r in rows])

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

            def rebuild(src, dest):
                copy(src, dest)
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


if __name__ == "__main__":
    unittest.main()
