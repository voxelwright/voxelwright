"""Read the actual local tiles, without using the generator's statistics or edge lookup."""

import hashlib
import json
import math
import os
import struct
import unittest
from collections import Counter, defaultdict
from pathlib import Path

from coverage import tile_keys
from frontage_trial import CATEGORIES, SHOP, decode
from full_run import body_length
from north_beach import NAME
from north_beach_stage import outline_key, unpack


def read_tile(blob):
    pos = body_length(struct.unpack_from("<16i", blob))
    if blob[pos:pos + 4] == b"SFST":
        pos += 8 + struct.unpack_from("<I", blob, pos + 4)[0] * 32
    if blob[pos:pos + 4] == b"SFPT":
        count = struct.unpack_from("<I", blob, pos + 4)[0]
        pos += 8
        for _ in range(count):
            width, height = struct.unpack_from("<HH", blob, pos + 8)
            pos += 12 + width * height
    return blob[:pos], decode(blob[pos:])


def read_study(test, path):
    study = Path(os.environ[path])
    comparison = json.loads((study / "comparison.json").read_text())
    test.assertFalse(comparison["study"]["manualPhotoNotes"])
    for folder, phase in (("baseline", "before"), ("dist", "after")):
        if comparison["study"]["experiment"] == "segments":
            records = (study / (phase + "-frontages.json")).read_bytes()
            test.assertEqual(hashlib.sha256(records).hexdigest(), comparison["study"][phase]["sha256"])
        sf = study / folder / "sf"
        manifest = sf / json.loads((sf / "current.json").read_text())["manifest"]
        test.assertEqual(hashlib.sha256(manifest.read_bytes()).hexdigest(), comparison[phase])
        tiles = json.loads(manifest.read_text())["levels"][0]["tiles"]
        result = {}
        for level, x, z in tile_keys(comparison["study"]["square"], (8, 0, 0)):
            key = f"{x}_{z}"
            if level or key not in tiles:
                continue
            info = tiles[key]
            blob = (manifest.parent / info["path"]).read_bytes()
            test.assertEqual(hashlib.sha256(blob).hexdigest(), info["sha256"])
            test.assertEqual(len(blob), info["bytes"])
            result[key] = read_tile(blob)
        test.assertTrue(result)
        yield result


class Staged(unittest.TestCase):
    @unittest.skipUnless(os.getenv("WHOLE_STUDY"), "requires the North Beach whole-building control")
    def test_destructive_control_reproduces_the_missing_entrances(self):
        def flags(tiles):
            edges = {}
            for base, segments in tiles.values():
                self.assertFalse(segments)
                for _, _, vertices in unpack(base)[2]:
                    for i, (_, _, f) in enumerate(vertices):
                        edges[outline_key(vertices), i] = f >> 24
            return edges

        before, after = map(flags, read_study(self, "WHOLE_STUDY"))
        self.assertEqual(before.keys(), after.keys())
        losses = [sum(bool(before[k] & bit and not after[k] & bit) for k in before) for bit in (8, 4)]
        self.assertEqual(losses, [19, 3])
        self.assertEqual(sum(bool(after[k] & 16 and not before[k] & 16) for k in before), 47)

    @unittest.skipUnless(os.getenv("SEGMENT_STUDY"), "requires a local segment pair")
    def test_every_copy_keeps_the_wall_and_access_by_position(self):
        before, after = read_study(self, "SEGMENT_STUDY")
        self.assertEqual(before.keys(), after.keys())
        copies = Counter()
        by_parent = {}
        by_outline = {}
        for key, (base, rows) in after.items():
            control, old = before[key]
            self.assertEqual(base, control, key)
            self.assertEqual([r for r in rows if r.use > SHOP], [r for r in old if r.use > SHOP])
            lookup = defaultdict(list)
            for row in rows:
                lookup[row.edge].append(row)
            for first, _, vertices in unpack(base)[2]:
                signature = []
                parent = None
                for i, (x, z, flags) in enumerate(vertices):
                    spans = lookup.pop(first + i, [])
                    if not spans:
                        continue
                    self.assertEqual(flags & 3, 3)
                    end = vertices[0 if flags & 4 else i + 1][:2]
                    cursor = 0
                    for row in spans:
                        if parent is None:
                            parent = row.parent
                        self.assertEqual(row.parent, parent)
                        self.assertEqual(row.lo, cursor)
                        cursor = row.hi
                        signature.append((i, (x, z), end, *row[2:]))
                    self.assertEqual(cursor, math.floor(math.dist((x, z), end)))
                self.assertEqual(by_outline.setdefault(outline_key(vertices), parent), parent)
                if signature:
                    copies[parent] += 1
                    self.assertEqual(by_parent.setdefault(parent, signature), signature)
            self.assertFalse(lookup)
        self.assertGreater(max(copies.values()), 1)
        data = json.loads((Path(os.environ["SEGMENT_STUDY"]) / "after-frontages.json").read_text())
        self.assertEqual(set(by_parent), {b["parent"] for b in data})
        for b in data:
            self.assertEqual(by_parent[b["parent"]], [
                (s["edge"], tuple(s["start"]), tuple(s["end"]), s["lo"], s["hi"],
                 s["entrance"], s["grade"], s["use"], CATEGORIES.index(s["category"]),
                 b["year"], b["land"], b["height"], s["confidence"])
                for s in b["segments"]
            ])
        self.assertTrue(any(s["use"] == SHOP for b in data for s in b["segments"]))

    @unittest.skipUnless(os.getenv("SEGMENT_STUDY"), "requires the North Beach segment pair")
    def test_shops_beside_existing_entrances_on_previously_unspecified_walls(self):
        study = Path(os.environ["SEGMENT_STUDY"])
        if json.loads((study / "comparison.json").read_text())["study"]["square"] != NAME:
            self.skipTest("North Beach control")
        data = json.loads((study / "after-frontages.json").read_text())
        adjacent = []
        for b in data:
            if b["groundFloor"] == 0:
                doors = {s["edge"] for s in b["segments"] if s["source"] == "entryFlag"}
                adjacent.extend(s for s in b["segments"] if s["edge"] in doors and s["use"] == SHOP)
        self.assertEqual(len(adjacent), 7)
        self.assertEqual(sum(s["pointOffset"] != s["entrance"] for s in adjacent), 2)
