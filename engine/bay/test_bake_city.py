"""Focused tests for the whole city's file (bake_city.py, #2580): nothing old is left in it, and the game can look a
building up. Nothing outside the repository is read."""

import struct
import unittest

import bake_city as bc
import building_forms as bf
import numpy as np
import shapely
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


if __name__ == "__main__":
    unittest.main()
