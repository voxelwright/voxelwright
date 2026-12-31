"""Release photo paint and whole-building replacement (#2580)."""

import json
import struct
import tempfile
import unittest
from pathlib import Path

import bake_houses as bh
from evidence_tile import WALL_BIT
from test_bake_houses import make_building_from_outline, make_outline_row, make_rect_verts, write_bay1_tile_with_wall


class HouseProtection(unittest.TestCase):
    def bake(self, samples=None, *, measured=False, duplicate=False):
        # A two-wing building straddles the seam. The owner tile has no paint.
        elbow = make_outline_row([
            [2420, 20, 3], [2620, 20, 3], [2620, 100, 0],
            [2500, 100, 0], [2500, 220, 0], [2420, 220, 4],
        ])
        if measured:
            elbow["trim"] |= WALL_BIT
        adjacent = make_outline_row(make_rect_verts(2320, 20, 100, 200))
        ordinary = make_outline_row(make_rect_verts(2660, 20, 100, 180))
        buildings = [make_building_from_outline(i, row) for i, row in enumerate([elbow, adjacent, ordinary])]
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            west = root / "0_0.bay"
            write_bay1_tile_with_wall(west, 2300, 0, [adjacent, elbow])
            write_bay1_tile_with_wall(root / "1_0.bay", 2500, 0, [elbow, ordinary])
            if samples is not None:
                # The second street edge on the elbow, after the neighbour's four edges.
                with west.open("ab") as stream:
                    stream.write(struct.pack("<4sI8i", b"SFST", 1, 2350, 500, 10, 2350, 550, 10, 2, 7))
                    copies = 2 if duplicate else 1
                    stream.write(struct.pack("<4sI", b"SFPT", copies))
                    stream.write((struct.pack("<IiHH", 5, 500, 6, 5) + samples) * copies)
            tiles = {name: {"path": name + ".bay"} for name in ("0_0", "1_0")}
            (root / "manifest.json").write_text(json.dumps({"levels": [{"level": 0, "tiles": tiles}]}))
            pin = root / "current.json"
            pin.write_text(json.dumps({"manifest": "manifest.json"}))
            outlines, ground, _ = bh.read_tile_outlines(root, pin, target_bounds=[b["bounds"] for b in buildings])
            records, _, summary = bh.bake_houses({"buildings": buildings}, outlines, ground)
            return [r["replaces"] for r in records], summary["counts"]["skipped_reasons"]

    def test_non_owner_paint_protects_both_wings_and_keeps_neighbours(self):
        records, skipped = self.bake(bytes([40]) * 24 + bytes(6))
        self.assertEqual(records, [[2320, 20, 2420, 220], [2660, 20, 2760, 200]])
        self.assertEqual(skipped, {"photo_paint": 1})

    def test_sparse_or_rejected_paint_keeps_the_ordinary_bake(self):
        ordinary = self.bake()
        self.assertEqual(ordinary[0].count([2420, 20, 2620, 220]), 2)
        for samples in (bytes([40]) * 23 + bytes(7), bytes([1]) * 30, bytes([41]) * 30,
                        bytes([40, 50, 60, 70]) * 7 + bytes(2)):
            with self.subTest(samples=samples):
                self.assertEqual(self.bake(samples), ordinary)

    def test_measured_wall_takes_precedence_over_edge_paint(self):
        self.assertEqual(self.bake(bytes([40]) * 30, measured=True), self.bake(measured=True))

    def test_duplicate_paint_edge_fails_closed(self):
        with self.assertRaisesRegex(ValueError, "duplicate SFPT edge"):
            self.bake(bytes([40]) * 30, duplicate=True)


if __name__ == "__main__":
    unittest.main()
