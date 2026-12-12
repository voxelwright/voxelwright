"""Synthetic defects for the SF checkpoint. No browser or private data required."""
import json
from pathlib import Path
import struct
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

import numpy as np
from PIL import Image

from building_checks import ROWS, geometry, jagged, pixels, wall_pixels, windows
from building_evidence import WALL_BIT, count_edges
from building_judge import ANCHORS, EYES, HERE, ROAD_EYES, cameras, capture, photographs


class BuildingJudge(unittest.TestCase):
    def setUp(self):
        self.lots = [dict(x=100*i, u=100*i+100, z=0, w=0, length=100, nx=0, nz=-1,
                          storey=30, module=24, cornice=7, colours=1, residential=True,
                          a=10, b=20, base=25, stone=0, top=130, raised=False, openings=0)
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
            r.update(top=130+10*i, stone=15, openings=3, raised=True)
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
        frame = np.zeros((1080, 1920, 3), np.uint8)
        self.assertEqual(windows(frame, frame)["meanVariance"], 0)
        x, y = ROWS[1][1]
        frame[y-5:y+6, x-4:x+5] = [210, 130, 60]
        result = windows(frame, frame)
        self.assertGreater(result["meanVariance"], 0)
        self.assertEqual(result["lit"], 1)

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
            self.assertEqual(photographs(rows, p, p, p/"out"), [r["place"] for r in rows])

    def test_serial_capture(self):
        rows = json.loads((HERE / "neighbourhoods.json").read_text())
        seen = []
        with TemporaryDirectory() as tmp:
            out = Path(tmp)

            revision = "a"

            def run(args, check):
                self.assertTrue(check)
                group = args[args.index("--only")+1].split(",")
                self.assertLessEqual(len(group), 8)
                seen.extend(group)
                (out / "summary.json").write_text(json.dumps(dict(commit=revision, query="")))

            with patch("building_judge.subprocess.run", side_effect=run):
                capture(out, out, out/"poses.json", rows)
            self.assertEqual(seen, list(ANCHORS) + [r["place"] for r in rows])

            def changed(args, check):
                nonlocal revision
                run(args, check)
                revision = "b"

            with patch("building_judge.subprocess.run", side_effect=changed):
                with self.assertRaisesRegex(ValueError, "changed between camera sessions"):
                    capture(out, out, out/"poses.json", rows)

    def test_cached_photos(self):
        rows = json.loads((HERE / "neighbourhoods.json").read_text())
        with TemporaryDirectory() as tmp:
            p = Path(tmp)
            cache = p / "references"
            cache.mkdir()
            for row in rows:
                Image.new("RGB", (960, 540)).save(cache / (row["place"] + ".jpg"))
            self.assertEqual(photographs(rows, p, p, p/"out"), [])
            Image.new("RGB", (540, 960)).save(cache / (rows[0]["place"] + ".jpg"))
            with self.assertRaisesRegex(ValueError, "Wrong panel reference size"):
                photographs(rows, p, p, p/"bad")


if __name__ == "__main__":
    unittest.main()
