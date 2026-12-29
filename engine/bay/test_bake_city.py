"""Focused tests for the whole city's file (bake_city.py, #2580): nothing old is left in it, and the game can look a
building up. Nothing outside the repository is read."""

import hashlib
import json
import math
import struct
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

import bake_city as bc
import building_forms as bf
import house_census as hc
import numpy as np
import shapely
from shapely import affinity
import tower_sites

SQUARE = [[0, 0, 0], [100, 0, 0], [100, 80, 0], [0, 80, 4]]


def site(key, verts=SQUARE, **told):
    return dict(id=key, shape="s", verts=verts, sliver=False, special=0, high=90, eave=80, **told)


class WholeCity(unittest.TestCase):
    def test_an_outline_that_runs_back_over_itself_keeps_its_ground(self):
        # The last corner comes twice and the ring ends in a spur. The repaired shape is a collection of a line and areas.
        ring = [[108, 76, 0], [8, 82, 0], [7, 82, 0], [9, 82, 0], [7, 48, 0], [2, 48, 0], [0, 6, 0], [3, 6, 0], [103, 0, 0], [102, 0, 0], [103, 0, 0], [108, 76, 0], [108, 76, 4]]
        self.assertGreater(tower_sites.polygon(ring).area, 7000)

    def test_a_building_without_a_house_is_told(self):
        line = [[0, 0, 0], [7, 0, 0], [7, 2, 4]]
        sites = [site("0a"), site("0b"), site("0c"), site("0d", line)]
        self.assertEqual([s["id"] for s in bc.left_over(sites, {"0b": "a landmark"}, ["0a"])], ["0c"])

    def test_only_a_plain_low_lot_is_told_as_one(self):
        record = dict(saturated=False, facts=dict(use="house"))
        self.assertTrue(bc.is_plain(site("0a"), record, set(), set()))
        for other in (dict(high=300), dict(eave=260), dict(sliver=True), dict(special=3)):
            self.assertFalse(bc.is_plain({**site("0a"), **other}, record, set(), set()))
        self.assertFalse(bc.is_plain(site("0a"), None, set(), set()))
        self.assertFalse(bc.is_plain(site("0a"), record, {"0a"}, set()))
        self.assertFalse(bc.is_plain(site("0a"), record, set(), {"0a"}))
        self.assertFalse(bc.is_plain(site("0a"), dict(record, facts=dict(use="industry")), set(), set()))

    def test_a_broad_building_of_several_wings_is_told_whole(self):
        # 31 by 61 m in the Western Addition: one wing touched its long side and left 35 m of it without a window.
        sites = [dict(site("0a"), area=1900.0), dict(site("0b"), area=1900.0), dict(site("0c"), area=180.0)]
        told = {"0a": [1, 2, 3, 4], "0b": [1], "0c": [1, 2]}
        self.assertEqual(bc.told_whole(sites, told), {"0a"})

    def test_houses_come_by_key_and_a_form_finds_its_own(self):
        row = lambda key: struct.pack("<Q", int(key, 16)) + bytes(bc.ROW - 8)
        form = dict(look=dict(storeys=3), rings=[[[(0, 0, 0, 0, True), (400, 0, 0, 0, False), (0, 400, 0, 0, False)]]], volumes=[(0, 0, 90)])
        data, keys = bc.pack([("0c", row("0c"), b"c" * bc.EXTRA, None), ("0b", row("0b"), bytes(bc.EXTRA), form), ("0a", row("0a"), b"a" * bc.EXTRA, None)])
        self.assertEqual(keys, ["0a", "0b", "0c"])
        self.assertEqual(data[:8], b"HSE1" + struct.pack("<I", 3))
        self.assertEqual([struct.unpack_from("<Q", data, 8 + i * bc.ROW)[0] for i in range(3)], [10, 11, 12])
        extras = data[8 + 3 * bc.ROW:]
        self.assertEqual(extras[:8], b"HSX2" + struct.pack("<I", 3))
        self.assertEqual(extras[8:8 + bc.EXTRA], b"a" * bc.EXTRA)
        self.assertEqual(extras[8 + 3 * bc.EXTRA:], bf.pack_forms([(1, form)]))

    def test_the_note_beside_a_pack_tells_what_it_holds(self):
        self.assertEqual(bc.told_of(b"HSE1", ["0a", "0a", "0b"], "925e", whole=True),
                         dict(version=1, whole=True, survey="925e", sha256=hashlib.sha256(b"HSE1").hexdigest(), houses=3, buildings=2))

    def test_a_city_of_only_some_sites_is_no_whole_one(self):
        # The sites are of buildings over 24 m unless every height is asked for, and may be of one place.
        every = dict(release="925e", least=0, near=None, rows=[])
        self.assertTrue(bc.whole_city(every, None))
        for part, near in ((every, "1,2,3"), (dict(every, near="1,2,3"), None), (dict(every, least=240), None), (dict(release="925e", rows=[]), None)):
            self.assertFalse(bc.whole_city(part, near))

    def test_a_city_is_made_from_the_survey_and_not_from_the_last_city(self):
        with TemporaryDirectory() as folder:
            root = Path(folder)
            put = lambda path, told: ((root / path).parent.mkdir(parents=True, exist_ok=True), (root / path).write_text(json.dumps(told)))
            put("pilot/current.json", dict(release="new", manifest="new.json"))
            with patch.object(hc, "PIN", root / "pilot/current.json"):
                put("pilot/new.json", dict(houses=dict(survey="old")))
                put("dist/sf/current.json", dict(release="old"))
                self.assertEqual(hc.survey_pin(root / "dist"), root / "dist/sf/current.json")
                put("dist/sf/current.json", dict(release="new"))
                with self.assertRaisesRegex(ValueError, "its survey, old"):
                    hc.survey_pin(root / "dist")
                put("pilot/new.json", {})  # the pin is a survey itself
                self.assertEqual(hc.survey_pin(root / "dist"), root / "dist/sf/current.json")

    def test_a_roof_is_as_light_as_the_middle_of_what_is_seen_of_it(self):
        side = 40
        tint = np.full((side, side), 3, "u1")
        tint[:, 14:] = 9     # the street
        tint[4:7, 4:9] = 200  # a green or blue sample says nothing of the grey

        class Tops:
            tints = {"0_0": tint}

            def grid(self, name):
                return (0, 0, None, np.ones((side, side), bool)) if name == "0_0" else None

        self.assertEqual(tower_sites.roof_light(shapely.box(0, 0, 70, 90), Tops()), 3)
        self.assertEqual(tower_sites.roof_light(shapely.box(0, 0, 0, 90), Tops()), 0)
        more = bc.seen_from_above(bytes([7] * 15 + [1]), 3)
        self.assertEqual((more[:15], more[15]), (bytes([7] * 15), 1 | 3 << 1))

    def test_a_side_with_nothing_against_it_is_on_a_yard(self):
        class Row:
            """A house on the right that is as high, a shed at the back, and nothing on the left."""
            def against(self, own, a, b, out):
                return [(0, 180, 200)] if out[0] > 0.5 else [(0, 100, 110)] if out[1] > 0.5 else []

        lot = dict(id="0a", corner=[0, 0], toward=[100, 0], depth=180, foot=100, streets=["front"])
        self.assertEqual(bc.yards(lot, [], Row()), 0b1010)
        self.assertEqual(bc.yards(dict(lot, streets=["front", "left"]), [], Row()), 0b1000)
        self.assertEqual(bc.yards(dict(lot, wingSeams=["back"]), [], Row()), 0b0010)
        # Its own other wing stands along most of the left side, or along a piece of it.
        self.assertEqual(bc.yards(lot, [shapely.box(-60, 20, 0, 180)], Row()), 0b1000)
        self.assertEqual(bc.yards(lot, [shapely.box(-60, 140, 0, 180)], Row()), 0b1010)


def _pack_far(sections):
    """Build a valid grouped `FAR1` blob from `(layer, pos, cell, c0, c2, words_Nx5)` tuples."""
    head_secs, chunks, start = [], [], 0
    for layer, pos, cell, c0, c2, words in sections:
        w = np.asarray(words, dtype="<u4").reshape(-1, 5)
        head_secs.append(dict(layer=layer, pos=pos, cell=cell, c0=c0, c2=c2, start=start, count=len(w)))
        chunks.append(w)
        start += len(w)
    flat = np.vstack(chunks) if chunks else np.zeros((0, 5), dtype="<u4")
    raw = flat.view(np.uint8).reshape(len(flat), 20).T.tobytes() if len(flat) else b""
    head = json.dumps(dict(version=1, grouped=True, sections=head_secs)).encode()
    pad = (len(head) + 3) & ~3
    return b"FAR1" + struct.pack("<I", pad) + head.ljust(pad, b" ") + raw


def _roof_face(x, z, lu, lw, y, rgb=0xC8C0B4, style=0, bid=0):
    w0 = (x & 0x7FF) | ((z & 0x7FF) << 11) | ((lu & 0x3FF) << 22)
    w1 = (y & 0xFFFF) | ((y & 0xFFFF) << 16)
    w2 = (lw & 0x3FF) | (0 << 10) | (1 << 12)
    w3 = (rgb & 0xFFFFFF) | ((style & 0xFF) << 24)
    return [w0, w1, w2, w3, bid]


class FarScanSites(unittest.TestCase):
    def test_finder_accepts_building_and_rejects_crane_ship_wood_and_bridge(self):
        # Synthetic 500 m x 500 m world at bare ground y = 100 dm (10 m).
        # 1) Real rotated 30 m x 24 m tower at ~25 deg around (1000, 1000), height 60 m (y = 700), on YARD.
        ang = math.radians(25)
        c0 = [math.cos(ang), 0.0, math.sin(ang)]
        c2 = [-math.sin(ang), 0.0, math.cos(ang)]
        tower_faces = [_roof_face(0, 0, 30, 24, 700)]
        # Small 1 m jagged scan bump on one side: squaring must keep straight walls with no step < 3 m.
        tower_faces.append(_roof_face(10, 24, 1, 1, 700))

        # 2) Narrow tower crane boom (4 m x 28 m, 90 m tall) at (2200, 1000) + spiky crane pad at (2600, 1000).
        crane_narrow = [_roof_face(220, 100, 4, 28, 1000)]
        crane_spiky = [_roof_face(260, 100, 14, 14, 300), _roof_face(266, 106, 2, 2, 1100)]

        # 3) Ship (40 m x 20 m, 35 m tall) over WATER at (1000, 2400).
        ship_faces = [_roof_face(100, 240, 40, 20, 450)]

        # 4) Wood (36 m x 36 m, 40 m tall) over CANOPY at (2400, 2400), plus leafy face at (3200, 2400).
        wood_faces = [_roof_face(240, 240, 36, 36, 500), _roof_face(320, 240, 30, 30, 500, rgb=0x3E622E, style=0)]

        # 5) Bridge deck (80 m x 20 m, 45 m tall) at (1000, 3600) overlapping a bridge span.
        bridge_faces = [_roof_face(100, 360, 80, 20, 550)]

        blob = _pack_far([
            ("far", [1000, 0, 1000], 10, c0, c2, tower_faces),
            ("far", [0, 0, 0], 10, [1, 0, 0], [0, 0, 1], crane_narrow + crane_spiky + ship_faces + wood_faces + bridge_faces),
        ])

        class SyntheticSampler:
            def sample(self, xs, zs):
                xs, zs = np.asarray(xs, dtype=np.int64), np.asarray(zs, dtype=np.int64)
                gr = np.full(len(xs), 100, dtype=np.int32)
                cl = np.full(len(xs), tower_sites.YARD_CLASS, dtype=np.uint8)
                cl[(xs >= 900) & (xs <= 1500) & (zs >= 2300) & (zs <= 2700)] = tower_sites.WATER_CLASS
                cl[(xs >= 2300) & (xs <= 2900) & (zs >= 2300) & (zs <= 2900)] = tower_sites.YARD_CLASS | tower_sites.CANOPY_BIT
                cl[(xs >= 800) & (xs <= 1500) & (zs <= 980)] = tower_sites.ROAD_CLASS
                return gr, cl

        bridge_polys = [shapely.LineString([(900, 3700), (1900, 3700)]).buffer(180)]
        rows, roofs, replaced = tower_sites.find_far_sites(
            [blob], SyntheticSampler(), (0, 0, 5000, 5000), [], bridge_polys=bridge_polys, least=0
        )
        self.assertEqual(len(rows), 1, f"expected only the building, got {[(r['bounds'], r['high']) for r in rows]}")
        self.assertEqual(replaced, set())
        row = rows[0]
        self.assertEqual(row["source"], "far")
        self.assertEqual(row["base"], 100)
        self.assertEqual(row["id"], f"{hc.pack_key(row['bounds']):016x}")
        self.assertGreaterEqual(row["high"], 580)
        self.assertLessEqual(row["high"], 620)
        self.assertEqual(len(row["verts"]), 4)
        poly = tower_sites.polygon(row["verts"])
        el = tower_sites._edge_lengths(poly.exterior)
        self.assertGreaterEqual(float(el.min()), tower_sites.FAR_MIN_WALL_STEP - 2)
        self.assertIn(row["id"] + row["shape"], roofs)

        # Post-2015 era in bake_city feeds through the exact same building_forms.look_of path.
        facts, city_rows = bc.far_facts_and_rows([row], {}, {})
        self.assertGreaterEqual(facts[row["id"]]["year"], 2016)
        self.assertIn(row["id"], city_rows)
        look = bf.look_of(row, facts, {}, {})
        self.assertIn(look["style"], ("curtain", "residential"))

    def test_mass_replaces_much_smaller_enclosed_outline(self):
        # Old 12 m x 12 m outline at [1140..1260, 1140..1260] inside a new 40 m x 40 m 120 m tower [1000..1400, 1000..1400].
        old_verts = [[1140, 1140, 0], [1260, 1140, 0], [1260, 1260, 0], [1140, 1260, 4]]
        old_bounds = list(hc.bounds_of(old_verts))
        old_id = f"{hc.pack_key(old_bounds):016x}"
        old_row = dict(
            id=old_id, shape="old0", verts=old_verts, bounds=old_bounds, base=100,
            eave=300, middle=1150, high=1200, area=144.0, special=0, sliver=False,
        )
        # Unnumbered ring surrounding the old outline.
        ring_faces = [
            _roof_face(100, 100, 40, 14, 1300),
            _roof_face(100, 126, 40, 14, 1300),
            _roof_face(100, 114, 14, 12, 1300),
            _roof_face(126, 114, 14, 12, 1300),
            _roof_face(114, 114, 12, 12, 1300, bid=42),  # old numbered core
        ]
        blob = _pack_far([("far", [0, 0, 0], 10, [1, 0, 0], [0, 0, 1], ring_faces)])

        class FlatYard:
            def sample(self, xs, zs):
                n = len(xs)
                return np.full(n, 100, dtype=np.int32), np.full(n, tower_sites.YARD_CLASS, dtype=np.uint8)

        extra = lambda b: tower_sites.extract_far_faces_from_bytes([blob], FlatYard(), b, include_numbered=True)
        rows, roofs, replaced = tower_sites.find_far_sites(
            [blob], FlatYard(), (0, 0, 3000, 3000), [old_row], least=0, extra_faces_for_box=extra
        )
        self.assertEqual(len(rows), 1)
        self.assertEqual(replaced, {old_id})
        self.assertEqual(rows[0]["replaces"], [old_id])
        self.assertGreater(rows[0]["area"], 1400.0)
        _, city_rows = bc.far_facts_and_rows(rows, {}, {old_id: old_row})
        self.assertNotIn(old_id, city_rows)
        self.assertIn(rows[0]["id"], city_rows)


if __name__ == "__main__":
    unittest.main()
