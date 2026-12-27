"""Choosing buildings for measured tiers and rooms (#2580). Synthetic tiles only."""

import gzip
import json
import random
import struct
import tempfile
import unittest
from pathlib import Path

import numpy as np

import building_selection as bs
import house_census as hc
from evidence_tile import WALL_BIT

EAVE = 180
SIDE = hc.TILE // bs.STEP
STYLE = 32 | 36 << 8 | 1 << 16


def flags(eave=EAVE, extra=0):
    return 3 | hc.EAVE | (eave & 0xFFFF) << 8 | extra


def box(x, z, w=100, d=150, eave=EAVE, street=0):
    out = [[x, z, 0], [x + w, z, 0], [x + w, z + d, 0], [x, z + d, hc.RING_END]]
    out[street][2] |= flags(eave)
    return out


class City:
    """A few near tiles, each with its outlines and one flat roof per outline."""

    def __init__(self):
        self.rows, self.tops, self.paint = {}, {}, {}

    def add(self, tile, verts, *, style=STYLE, base=100, wall=1, trim=1, roof=200, patch=None):
        self.rows.setdefault(tile, []).append((verts, wall, trim, style, base))
        x0, z0, x1, z1 = hc.bounds_of(verts)
        self.tops.setdefault(tile, []).append((x0, z0, x1, z1, roof, 0))
        if patch:
            self.tops[tile].append((*patch, 0)[:6])

    def seam(self, verts, *tiles, **how):
        for t in tiles:
            self.add(t, verts, **how)

    def bytes(self, name):
        x, z = (int(v) * hc.TILE for v in name.split("_"))
        n, pad = SIDE + 40, 20
        top, kinds = np.full((n, n), 100, "<i2"), np.full((n, n), 1, "u1")
        for x0, z0, x1, z1, y, leaves in self.tops.get(name, ()):
            j = slice(max(0, (z0 - z) // 5 + pad), max(0, (z1 - z) // 5 + pad + 1))
            i = slice(max(0, (x0 - x) // 5 + pad), max(0, (x1 - x) // 5 + pad + 1))
            top[j, i], kinds[j, i] = y, 6 | leaves
        rows, points = b"", []
        for verts, wall, trim, style, base in self.rows.get(name, ()):
            rows += struct.pack("<6i", len(points), len(verts), wall, trim, style, base)
            points += verts
        head = struct.pack("<16i", 0x31594142, x, z, hc.TILE, 2500, 2, x, z, 5, n, x - 100, z - 100, len(self.rows.get(name, ())), len(points), 0, 0)
        body = head + bytes(8) + top.tobytes() + kinds.tobytes() + bytes(n * n) + rows + b"".join(struct.pack("<3i", *v) for v in points)
        return body + self.paint.get(name, b"")

    def copies(self, order=None):
        return [c for t in order or sorted(self.rows) for c in bs.read_rows(t, self.bytes(t))]

    def index(self, groups, marks=None):
        """What the audited index says of the same rows. `marks` adds {id: flags}."""
        keys = [k for k, _ in groups]
        out = {}
        for at, own in groups.items():
            found = set().union(*(c.marks for c in own)) | set((marks or {}).get(at[0], ()))
            tiles = {c.tile for c in own}
            for name, yes in (("cross_tile", len(tiles) > 1), ("same_tile", len(own) > len(tiles)), ("saturated", hc.saturated(hc.bounds_of(bs.corners(own[0])))),
                              ("different_vertices_or_flags", len({c.verts for c in own}) > 1), ("different_style_or_base", len({(c.style, c.base) for c in own}) > 1)):
                if yes:
                    found.add(name)
            out[at] = {"bounds": hc.bounds_of(bs.corners(own[0])), "copies": {(c.tile, c.row) for c in own}, "flags": found, "hits": 0, "clay": False,
                       "use": "house", "aliased": keys.count(at[0]) > 1}
        return out

    def survey(self, marks=None, *, boxes=(), listings=(), towers=None, used=None, order=None, change=None):
        groups = bs.partition(self.copies(order))
        index = self.index(groups, marks)
        if change:
            change(index)
        bs.cross_check(groups, index)
        tops = bs.Tops(lambda name: self.bytes(name) if name in self.rows else None)
        used = {"clay": [], "district": [], "measured": [], **(used or {})}
        records, _ = bs.survey(groups, index, boxes, listings, towers or {}, used, tops)
        bs.audit(records)
        return records


def key(verts):
    return f"{hc.pack_key(hc.bounds_of(verts)):016x}"


class Identity(unittest.TestCase):
    def test_an_ordinary_home_is_available_and_whole(self):
        city, home = City(), box(400, 400)
        city.add("0_0", home)
        [r] = city.survey()
        self.assertEqual((r["reasons"], r["envelope"], r["interior"]), ([], True, True))
        self.assertEqual((r["id"], r["base"], r["roof"], r["eave"], r["storey"], r["copies"]), (key(home), 100, 200, 180, 32, [["0_0", 0]]))
        self.assertEqual(r["verts"], home)

    def test_a_building_on_a_seam_is_one_record_in_any_order(self):
        city, home = City(), box(2430, 400)
        city.seam(home, "0_0", "1_0")
        city.add("0_0", box(1200, 400))
        a, b = city.survey(), city.survey(order=["1_0", "0_0"])
        self.assertEqual(a, b)
        [r] = [r for r in a if r["id"] == key(home)]
        self.assertEqual((r["rows"], r["copies"], r["interior"]), (2, [["0_0", 0], ["1_0", 0]], True))

    def test_row_order_changes_no_record(self):
        city = City()
        for i in range(12):
            city.add("0_0", box(100 + 160 * i, 300))
        copies = city.copies()
        want = bs.partition(copies)
        random.Random(4).shuffle(copies)
        self.assertEqual(bs.partition(copies), want)

    def test_two_shapes_under_one_key_are_both_withheld(self):
        city, a = City(), box(400, 400)
        cut = [[400, 400, 3], [500, 400, 0], [500, 550, 0], [450, 550, 0], [400, 500, hc.RING_END]]
        self.assertEqual(key(a), key(cut))
        city.add("0_0", a)
        city.add("0_0", cut)
        got = city.survey()
        self.assertEqual([r["reasons"] for r in got], [["aliased_key"]] * 2)
        self.assertTrue(all(r.keys() == bs.SEALED_FIELDS and not r["interior"] for r in got))

    def test_every_disagreement_between_copies_stops_both_uses(self):
        other = lambda **how: ((box(2430, 400), {}), (how.pop("verts", box(2430, 400)), how))
        door, front = box(2430, 400), box(2430, 400)
        door[0][2] |= 8 << 24
        front[1][2] |= 3
        cases = {"variant_base": other(base=103), "variant_storey": other(style=STYLE + 1), "variant_ground": other(style=STYLE | 1 << 20),
                 "variant_style": other(style=STYLE | 1 << 24), "variant_door": other(verts=door), "variant_frontage": other(verts=front),
                 "variant_eave": other(verts=box(2430, 400, eave=190)), "variant_outline": other(verts=box(2430, 400)[1:] + box(2430, 400)[:1])}
        turned = cases["variant_outline"][1][0]
        turned[2][2] ^= hc.RING_END
        turned[3][2] |= hc.RING_END
        for why, pair in cases.items():
            with self.subTest(why):
                city = City()
                for tile, (verts, how) in zip(("0_0", "1_0"), pair):
                    city.add(tile, verts, **how)
                [r] = city.survey()
                self.assertIn(why, r["reasons"])
                self.assertFalse(r["envelope"] or r["interior"])

    def test_a_finish_that_differs_is_only_a_note(self):
        city = City()
        city.add("0_0", box(2430, 400), wall=1)
        city.add("1_0", box(2430, 400), wall=2)
        [r] = city.survey()
        self.assertEqual((r["reasons"], r["notes"]), ([], ["finish_differs"]))

    def test_saturated_duplicate_and_crossed_outlines_are_held(self):
        city = City()
        city.add("0_0", box(100, 100, w=2100))
        for _ in range(2):
            city.add("0_0", box(100, 900))
        crossed = [[600, 900, flags()], [700, 1000, 0], [700, 900, 0], [600, 1000, hc.RING_END]]
        city.add("0_0", crossed)
        got = {r["id"]: r for r in city.survey()}
        self.assertIn("saturated_key", got[key(box(100, 100, w=2100))]["reasons"])
        self.assertIn("duplicate_in_tile", got[key(box(100, 900))]["reasons"])
        self.assertIn("broken_outline", got[key(crossed)]["reasons"])
        self.assertFalse(any(r["envelope"] or r["interior"] for r in got.values()))


class Guards(unittest.TestCase):
    def setUp(self):
        self.city, self.home = City(), box(400, 400)
        self.city.add("0_0", self.home)

    def test_a_sealed_building_says_nothing_but_its_id(self):
        near = [(450, 400)]
        [r] = self.city.survey({key(self.home): {"protected_area", "landmark_bounds"}}, listings=near)
        self.assertEqual(r, {"id": key(self.home), "shape": r["shape"], "rows": 1, "pool": "sealed", "reasons": ["sealed"], "envelope": False, "interior": False})
        counts = bs.coverage([r], {})
        self.assertEqual((counts["pools"], counts["envelope"]["table"], counts["street_eave_40m"]), ({"sealed": 1}, {}, 0))

    def test_a_sealed_building_cannot_be_developed_on(self):
        with self.assertRaisesRegex(ValueError, "sealed"):
            self.city.survey({key(self.home): {"protected_area"}}, towers={key(self.home): (100, self.home)})
        [r] = self.city.survey({key(self.home): {"protected_area"}}, used={"district": [key(self.home)]})
        self.assertEqual(r["pool"], "sealed")

    def test_reasons_that_stop_both_uses(self):
        for flag, why in (("reviewed", "authored_survey"), ("override", "authored_survey"), ("cleared", "authored_survey"), ("landmark_reach", "landmark")):
            [r] = self.city.survey({key(self.home): {flag}})
            self.assertEqual((r["reasons"], r["envelope"], r["interior"]), ([why], False, False))

    def test_a_landmark_guards_what_a_wall_can_reach(self):
        for gap, held in ((15, True), (16, False)):  # core `OUT`
            [r] = self.city.survey(boxes=[[500 + gap, 0, 900, 900]])
            self.assertEqual(r["reasons"] == ["landmark"], held)

    def test_photo_and_authored_rows(self):
        for how in ({"trim": WALL_BIT}, {"style": STYLE | 1 << 17}):
            city = City()
            city.add("0_0", box(400, 400), **how)
            [r] = city.survey()
            self.assertFalse(r["envelope"] or r["interior"])
        self.city.paint["0_0"] = struct.pack("<4sI", b"SFPT", 1) + struct.pack("<IiHH", 0, 500, 1, 1) + b"\x05"
        [r] = self.city.survey()
        self.assertEqual(r["reasons"], ["photo_paint"])

    def test_a_listing_holds_its_building_or_the_nearest(self):
        far = box(900, 400)
        self.city.add("0_0", far)
        on = {r["id"]: r["reasons"] for r in self.city.survey(listings=[(450, 390)])}
        self.assertEqual(on, {key(self.home): ["tenant"], key(far): []})
        off = {r["id"]: r for r in self.city.survey(listings=[(850, 450)])}
        self.assertEqual((off[key(far)]["reasons"], off[key(far)]["envelope"], off[key(far)]["interior"]), (["tenant_unplaced"], True, False))

    def test_a_generic_shop_is_named_and_a_recorded_business_stops_rooms(self):
        city = City()
        city.add("0_0", self.home, style=STYLE | 1 << 20)
        [r] = city.survey()
        self.assertEqual((r["ground"], r["notes"], r["interior"]), ("shop", ["generic_shop"], True))
        [r] = city.survey({key(self.home): {"no_shop_rule"}})
        self.assertEqual((r["ground"], r["notes"]), ("plain", ["no_shop_rule"]))
        [r] = city.survey({key(self.home): {"source_category"}})
        self.assertEqual((r["envelope"], r["interior"]), (True, False))


class Shape(unittest.TestCase):
    def one(self, verts=None, **how):
        city = City()
        city.add("0_0", verts or box(400, 400), **how)
        [r] = city.survey()
        return r

    def test_a_crane_is_an_outlier_and_a_tier_is_not(self):
        crane = self.one(patch=(430, 430, 445, 445, 700))
        self.assertEqual((crane["reasons"], crane["interior"]), (["roof_outlier"], False))
        tier = self.one(patch=(400, 400, 460, 500, 700))
        self.assertEqual((tier["reasons"], tier["roof"], tier["size"]), ([], 700, "tower"))

    def test_a_single_spike_does_not_raise_the_ceiling(self):
        r = self.one(patch=(450, 450, 450, 450, 900))
        self.assertEqual((r["roof"], r["peak"], r["notes"], r["reasons"]), (200, 900, ["roof_spike"], []))

    def test_a_taller_neighbour_along_the_lot_line_is_not_this_roof(self):
        # 1 m of the next building's roof falls inside this outline: 10% of it, and 60 m up.
        strip = self.one(patch=(400, 400, 405, 550, 800))
        self.assertEqual((strip["roof"], strip["peak"], strip["size"], strip["reasons"]), (200, 800, "low", []))

    def test_a_ridge_is_part_of_the_roof(self):
        rows = np.arange(30)
        gable = np.tile(150 + 5 * np.minimum(rows, 29 - rows)[:, None], (1, 20))
        inside = np.ones(gable.shape, bool)
        self.assertEqual(bs.ceiling(gable, inside, inside, 0, 100, 150)[:2], (220, 220))

    def test_leaves_and_missing_samples_are_no_roof(self):
        tree = self.one(patch=(400, 400, 440, 440, 700, bs.CANOPY))
        self.assertEqual((tree["roof"], tree["peak"], tree["reasons"]), (200, 200, []))
        for hidden in ((400, 400, 500, 500, 700, bs.CANOPY), (400, 400, 500, 500, bs.NO_SAMPLE), (400, 400, 500, 500, 110)):
            gone = self.one(patch=hidden)
            self.assertEqual((gone["roof"], gone["reasons"], gone["envelope"]), (None, ["roof_unseen"], False))

    def test_tiles_that_disagree_on_a_roof_hold_it(self):
        city, home = City(), box(2430, 400)
        city.add("0_0", home, roof=200)
        city.add("1_0", home, roof=230)
        self.assertIn("roof_copies_differ", city.survey()[0]["reasons"])

    def test_rooms_need_a_door_wall_a_floor_and_space(self):
        narrow = [[400, 400, flags()], [410, 400, 0], [500, 400, 0], [500, 550, 0], [400, 550, hc.RING_END]]
        self.assertEqual(self.one(narrow)["reasons"], ["no_street_door"])
        self.assertEqual(self.one(box(400, 400, w=30, d=40))["reasons"], ["tiny_footprint"])
        tall = self.one(style=STYLE | 1 << 19, roof=400)
        self.assertEqual((tall["storey"], tall["reasons"]), (96, ["storey_pitch"]))
        self.assertEqual(self.one(box(400, 400, eave=115), roof=123)["reasons"], ["low_roof"])

    def test_a_court_keeps_its_ring_ends(self):
        court = [[430, 430, 0], [430, 500, 0], [470, 500, 0], [470, 430, hc.RING_END]]
        r = self.one(box(400, 400) + court)
        self.assertEqual([i for i, v in enumerate(r["verts"]) if v[2] & hc.RING_END], [3, 7])
        self.assertTrue(r["interior"])


class Pools(unittest.TestCase):
    def setUp(self):
        self.city = City()
        self.homes = [box(x, 400) for x in (100, 400, 2000, 2600)]
        for v in self.homes:
            self.city.add(f"{v[0][0] // hc.TILE}_0", v)
        self.ids = [key(v) for v in self.homes]

    def test_development_its_neighbours_and_the_rest_are_apart(self):
        got = {r["id"]: r for r in self.city.survey(used={"district": [self.ids[0]]})}
        self.assertEqual([got[i]["pool"] for i in self.ids], ["development", "buffer", "buffer", "untouched"])
        self.assertEqual([got[i].get("set") for i in self.ids], ["district", None, None, None])

    def test_a_building_that_was_only_measured_answers_for_itself(self):
        got = {r["id"]: r["pool"] for r in self.city.survey(used={"measured": [self.ids[2]]})}
        self.assertEqual([got[i] for i in self.ids], ["untouched", "untouched", "buffer", "untouched"])

    def test_next_to_a_sealed_building_is_not_untouched(self):
        got = {r["id"]: r["pool"] for r in self.city.survey({self.ids[0]: {"protected_area"}})}
        self.assertEqual([got[i] for i in self.ids], ["sealed", "buffer", "buffer", "untouched"])

    def test_the_tower_source_must_match_the_tiles(self):
        got = self.city.survey(towers={self.ids[0]: (100, self.homes[0])}, used={"district": [self.ids[0]]})
        self.assertEqual({r["id"]: r.get("set") for r in got}[self.ids[0]], "towers")
        with self.assertRaisesRegex(ValueError, "another outline"):
            self.city.survey(towers={self.ids[0]: (101, self.homes[0])})
        with self.assertRaisesRegex(ValueError, "not in this release"):
            self.city.survey(used={"measured": ["0" * 16]})


class ChangedInputs(unittest.TestCase):
    def setUp(self):
        self.city = City()
        self.city.seam(box(2430, 400), "0_0", "1_0")

    def test_the_index_must_describe_the_same_rows(self):
        def drop(index):
            index.popitem()

        def lose_a_copy(index):
            next(iter(index.values()))["copies"].pop()

        def other_bounds(index):
            next(iter(index.values()))["bounds"] = (0, 0, 1, 1)

        def unseen_mark(index):
            next(iter(index.values()))["flags"].add("effective")

        for change in (drop, lose_a_copy, other_bounds, unseen_mark):
            with self.subTest(change.__name__), self.assertRaises(ValueError):
                self.city.survey(change=change)

    def test_damaged_tiles_are_refused(self):
        good = self.city.bytes("0_0")
        with self.assertRaisesRegex(ValueError, "wrong tile header"):
            bs.read_rows("0_1", good)
        with self.assertRaisesRegex(ValueError, "short tile"):
            bs.read_rows("0_0", good[:-8])
        with self.assertRaisesRegex(ValueError, "broken rings"):
            self.city.add("0_0", [[1, 1, 4], [9, 1, 0], [9, 9, 0], [1, 9, 4]])
            bs.partition(self.city.copies())

    def test_a_pin_names_exact_bytes(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "ids.json"
            path.write_bytes(b"{}")
            self.assertEqual(bs.read_pinned(path, bs.sha(b"{}")), b"{}")
            path.write_bytes(b"{ }")
            with self.assertRaisesRegex(ValueError, "changed input: ids.json"):
                bs.read_pinned(path, bs.sha(b"{}"))

    def test_the_ledger_must_line_up_with_the_index(self):
        def files(use="house", release="r"):
            ledger = gzip.compress(bs.line(["hood", use, "<12m", 9.5, "fit", 1, ["cross_tile"], [], False]), mtime=0)
            head = {"release": "r", "ledger": bs.sha(ledger), "count": 1}
            row = ["00", "aa", [0, 0, 1, 1], ["0_0", 0], [["0_0", 0]], "candidate", "fit", "house", ["cross_tile"], 0, False, None, "model_only"]
            return gzip.compress(bs.line(head) + bs.line(row)), ledger, release

        self.assertEqual(bs.read_index(*files())["00", "aa"]["use"], "house")
        for bad in (files(use="flats"), files(release="other")):
            with self.assertRaises(ValueError):
                bs.read_index(*bad)


class Selection(unittest.TestCase):
    def setUp(self):
        self.city = City()
        self.homes = [box(100 + 160 * i, 400, d=120 + 10 * i) for i in range(10)]
        for i, v in enumerate(self.homes):
            self.city.add("0_0", v, roof=200 if i % 3 else 260)
        self.records = self.city.survey(listings=[(110, 400)], used={"district": [key(v) for v in self.homes[:9]]})

    def save(self, folder, records):
        blob = gzip.compress(b"".join(map(bs.line, records)), mtime=0)
        (Path(folder) / "buildings.jsonl.gz").write_bytes(blob)
        (Path(folder) / "manifest.json").write_text(json.dumps({"format": bs.FORMAT, "release": "r", "sha256": bs.sha(blob), "outlines": len(records)}))

    def test_a_sample_depends_on_the_seed_and_nothing_else(self):
        ready = [r for r in self.records if r["interior"]]
        want = bs.sample(ready, 5, "a")
        self.assertEqual(bs.sample(ready[::-1], 5, "a"), want)
        self.assertEqual(bs.sample(ready, 3, "a"), want[:3])
        self.assertNotEqual(bs.sample(ready, 5, "b"), want)
        self.assertEqual({r["size"] for r in want[:2]}, {"low", "mid"})
        with self.assertRaises(ValueError):
            bs.sample(self.records, 5)

    def test_loading_gives_development_unless_asked(self):
        with tempfile.TemporaryDirectory() as folder:
            self.save(folder, self.records)
            got = bs.load(folder, "interior", release="r")
            self.assertEqual({r["id"] for r in got}, {key(v) for v in self.homes[1:9]})
            self.assertEqual(bs.load(folder, "interior", sets={"towers"}), [])
            self.assertEqual({r["pool"] for r in bs.load(folder, "interior", ("buffer", "untouched"))}, {"buffer"})
            for bad in ({"kind": "interior", "pools": "sealed"}, {"kind": "rooms"}, {"kind": "interior", "release": "s"}):
                with self.assertRaises(ValueError):
                    bs.load(folder, **bad)
            with (Path(folder) / "buildings.jsonl.gz").open("ab") as f:
                f.write(b"x")
            with self.assertRaisesRegex(ValueError, "changed input"):
                bs.load(folder, "interior")

    def test_buildings_without_a_street_wall_are_a_list_of_their_own(self):
        def behind_a_garden(*at, **size):
            return [[x, z, 1 | looks & ~2] for x, z, looks in box(*at, **size)]

        city, small, big = City(), [behind_a_garden(100 + 160 * i, 400) for i in range(4)], box(100, 700)
        for v in (*small, big):
            city.add("0_0", v)
        city.add("0_0", behind_a_garden(900, 700, w=30, d=30))  # too small as well
        records = city.survey(listings=[(110, 410)], used={"district": [key(v) for v in (*small[:3], big)]})
        want = {key(v) for v in small[1:]}
        with tempfile.TemporaryDirectory() as folder:
            self.save(folder, records)
            got = bs.doorless(folder, release="r")
            self.assertEqual({r["id"] for r in got}, want)
            self.assertFalse(any(r["interior"] for r in got))
            self.assertEqual({r["id"] for r in bs.load(folder, "interior", ("development", "buffer", "untouched"))}, {key(big)})
            unseen = next(r for r in records if r["id"] == key(small[1]))
            unseen["pool"] = "untouched"
            del unseen["set"]
            self.save(folder, records)
            self.assertEqual({r["id"] for r in bs.doorless(folder)}, want - {key(small[1])})

    def test_an_edited_record_does_not_pass(self):
        def leak(r):
            r.update(pool="sealed", reasons=["sealed"], envelope=False, interior=False)

        def open_up(r):
            r.update(envelope=True, interior=True)

        def move(r):
            r["verts"][1][0] += 5

        def unclosed(r):
            r["verts"][-1][2] = 0

        held = next(i for i, r in enumerate(self.records) if r["reasons"] == ["tenant"])
        free = next(i for i, r in enumerate(self.records) if not r["reasons"])
        for i, change in ((free, leak), (held, open_up), (free, move), (free, unclosed)):
            records = json.loads(json.dumps(self.records))
            change(records[i])
            with self.subTest(change.__name__), self.assertRaises(ValueError):
                bs.audit(records)
        with self.assertRaisesRegex(ValueError, "order"):
            bs.audit(self.records[::-1])

    def test_the_output_stays_out_of_git(self):
        with self.assertRaises(SystemExit):
            hc.outside_git(Path(bs.__file__).parent / "census" / "manifest.json")


if __name__ == "__main__":
    unittest.main()
