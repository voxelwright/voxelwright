"""The building census on made-up streets (#2580). Reads nothing from outside the repository."""

import gzip
import json
import random
import tempfile
import unittest
import zipfile
from pathlib import Path

from shapely.geometry import box

import house_census as hc

EAVE = 128 | 90 << 8


def house(x, z, w, d, streets=(0,), style=30, tile=None):
    """A tile row for a rectangle. Its sides are numbered from the north one, clockwise on the map."""
    corners = [(x, z), (x + w, z), (x + w, z + d), (x, z + d)]
    verts = [[a, b, 1 | (2 | EAVE if i in streets else 0) | (4 if i == 3 else 0)] for i, (a, b) in enumerate(corners)]
    return {"tile": tile or f"{(x + w // 2) // hc.TILE}_{(z + d // 2) // hc.TILE}", "verts": verts, "style": style, "base": 0}


def pose(id, x, z, sequence=None, captured_at=None):
    return {"id": id, "x": x, "z": z, "square": "s", "sequence": sequence, "captured_at": captured_at}


def lot(id, x, z, w, d, **over):
    return {"id": id, "shape": box(x, z, x + w, z + d), "year": 1912, "units": 2, "storeys": 2, "retail": 0, "mips": 0, "pdr": 0,
            "cie": 0, "med": 0, "visitor": 0, "naics": set(), **over}


class Keys(unittest.TestCase):
    def test_both_ways_of_writing_bounds_make_one_key(self):
        corners = (519959, 668932, 520184, 669172)
        self.assertEqual(hc.extent_of(corners), (519959, 668932, 225, 240))
        self.assertEqual(hc.corners_of(hc.extent_of(corners)), corners)
        key = hc.pack_key(corners)
        self.assertEqual(((key >> 43) - (1 << 20), (key >> 22 & 0x1FFFFF) - (1 << 20), key >> 11 & 2047, key & 2047), hc.extent_of(corners))

    def test_seam_copies_are_one_outline_told_by_the_tile_that_holds_its_centre(self):
        far, own = house(2400, 100, 300, 80, tile="0_0"), house(2400, 100, 300, 80, streets=(0, 1), tile="1_0")
        turned = {**far, "verts": [[*v[:2], 4 if i == 3 else 0] for i, v in enumerate(far["verts"][2:] + far["verts"][:2])]}
        for rows in ([far, own, turned], [turned, own, far]):
            found, report = hc.audit(rows)
            self.assertEqual((len(found), report["seam_copies"], report["collisions"]), (1, 2, 0))
            self.assertEqual(found[0]["verts"], own["verts"])

    def test_two_shapes_under_one_key_are_both_rejected(self):
        square = house(0, 0, 100, 100)
        cut = {**square, "verts": [[0, 0, 0], [100, 0, 0], [100, 60, 0], [60, 100, 0], [0, 100, 4]]}
        other = house(500, 0, 100, 100)
        for rows in ([square, cut, other], [other, cut, square]):
            found, report = hc.audit(rows)
            self.assertEqual([o["bounds"] for o in found], [(500, 0, 600, 100)])
            self.assertEqual((report["collisions"], report["outlines_rejected"], report["saturated_collisions"]), (1, 2, 0))

    def test_a_key_at_its_ceiling_is_flagged_and_collides_with_a_longer_building(self):
        for w, full in ((2046, False), (2047, True), (2600, True)):
            found, report = hc.audit([house(0, 0, w, 100)])
            self.assertEqual((found[0]["saturated"], report["saturated_keys"]), (full, int(full)), w)
        found, report = hc.audit([house(0, 0, 2100, 100), house(0, 0, 2600, 100)])
        self.assertEqual((found, report["saturated_collisions"], report["collision_list"][0]["saturated"]), ([], 1, True))

    def test_the_census_will_not_write_into_a_repository(self):
        with self.assertRaises(SystemExit):
            hc.outside_git(Path(hc.__file__).with_name("pilot-manifest.json"))
        with tempfile.TemporaryDirectory() as folder:
            (Path(folder) / ".git").touch()
            with self.assertRaises(SystemExit):
                hc.outside_git(Path(folder) / "a/b.json")


class Poses(unittest.TestCase):
    def joined(self, poses, **config):
        (o,), _ = hc.audit([house(0, 0, 80, 200)])
        o["walls"] = hc.street_walls(o["verts"])
        o["fronts"] = hc.fronts_of(o["walls"])
        hc.join_poses([o], poses, {**hc.DEFAULTS, **config})
        return o, o["fronts"][0]

    def test_a_wall_looks_away_from_its_building_whichever_way_round_it_is_drawn(self):
        verts = house(0, 0, 80, 200)["verts"]
        back = [[*verts[i][:2], f] for i, f in ((0, 0), (3, 0), (2, 0), (1, 6))]
        for v in (verts, back):
            self.assertEqual([w[4:6] for w in hc.street_walls(v)], [(0, -1)])

    def test_the_radius_is_from_the_street_wall_and_a_pose_behind_it_faces_nothing(self):
        o, front = self.joined([pose("on", 40, -250), pose("past", 40, -251), pose("behind", 40, 100)])
        self.assertEqual((o["near"], o["facing"]), (["behind", "on"], ["on"]))
        self.assertFalse(front["diverse"])
        self.assertEqual(self.joined([pose("past", 40, -251)], radius_m=26)[0]["facing"], ["past"])

    def test_two_poses_are_diverse_by_baseline_or_by_angle(self):
        for apart, away, diverse in ((39, 240, False), (40, 240, True), (12, 40, True), (8, 200, False)):
            _, front = self.joined([pose("a", 40 - apart / 2, -away), pose("b", 40 + apart / 2, -away)])
            self.assertEqual(front["diverse"], diverse, (apart, away, front["baseline_m"], front["angle_deg"]))

    def test_passes_are_independent_only_where_the_records_show_it(self):
        hour = 3_600_000
        a, b, c, d = pose("a", 0, 0, "s1", hour), pose("b", 9, 0, "s1", 9 * hour), pose("c", 9, 0, "s2", hour + 60_000), pose("d", 9, 0, "s3", 40 * hour)
        bare, dateless = pose("e", 9, 0), pose("f", 9, 0, "s4")
        for poses, count, answer in (
            ([], None, "unknown"), ([a], 1, "single"), ([a, b], 1, "single"), ([a, c], 1, "single"), ([a, d], 2, "independent"),
            ([bare], None, "unknown"), ([a, bare], None, "unknown"), ([a, dateless], None, "unknown"), ([a, d, bare], 2, "independent"),
        ):
            for order in (poses, poses[::-1]):
                self.assertEqual(hc.passes(order, 3600)[:2], (count, answer), [p["id"] for p in poses])


class UnitEvidence(unittest.TestCase):
    def read(self, *squares):
        """A parcel repeated across archives. Keep unrelated layers empty."""
        ring = [[0, 0], [0, .001], [.001, .001], [.001, 0], [0, 0]]
        with tempfile.TemporaryDirectory() as folder:
            for i, (assessor, land, *changes) in enumerate(squares):
                path = Path(folder) / str(i)
                props = dict(geography_type="parcel", mapblklot="A", ludb_id="1", resunits=land)
                if changes:
                    props.update(changes[0])
                feature = dict(properties=props, geometry=dict(type="Polygon", coordinates=[ring]))
                with zipfile.ZipFile(path.with_suffix(".zip"), "w") as archive:
                    for name in ("landuse", "footprints", "streets"):
                        archive.writestr(name + ".geojson", json.dumps({"features": [feature] if name == "landuse" else []}))
                rows = {} if assessor is None else {"A": [1912, assessor, 2]}
                with gzip.open(path.with_suffix(".detail.json.gz"), "wt") as f:
                    json.dump(dict(assessor2025=rows, extraDataSF=[], osmBuildings=[]), f)
                with gzip.open(path.with_suffix(".json.gz"), "wt") as f:
                    json.dump(dict(businesses=[]), f)
            parcels, _, _, _, conflicts = hc.read_records(Path(folder))
        for i, p in enumerate(parcels):
            p["shape"] = box(200 * i, 0, 200 * i + 100, 200)
        return parcels, conflicts

    def facts(self, parcels, *others, **flags):
        found, _ = hc.audit([house(0, 0, 100, 100), *others])
        for o in found:
            o["shape"] = hc.polygon(o["verts"])
        hc.join_parcels(found, parcels)
        o = next(o for o in found if o["bounds"][0] == 0)
        o.update(fronts=[], categories=[], osm={}, **flags)
        return hc.describe(o, lambda x, z: None)

    def test_source_counts_and_legacy_maximum_are_distinct(self):
        for assessor, land, counts, maximum, use, agreed in (
            (1, "1.00", (1, 1), 1, "house", 1), (8, 8, (8, 8), 8, "apartments", 8),
            (None, "2", (None, 2), 2, "flats", None), (1, None, (1, None), 1, "house", None),
            (0, "0", (0, 0), 0, "unknown", None), (1, "2", (1, 2), 2, "flats", None),
            (2, "1", (2, 1), 2, "flats", None), (1, "1.5", (1, None), 1, "house", None),
            (1, "1.00000000000000001", (1, None), 1, "house", None),
        ):
            with self.subTest(assessor=assessor, land=land):
                facts = self.facts(self.read((assessor, land))[0])
                self.assertEqual((facts.get("units_assessor"), facts.get("units_land_use")), counts)
                self.assertEqual((facts["units"], facts["use"], facts.get("agreed_units")), (maximum, use, agreed))
                if agreed:
                    self.assertIs(type(facts.get("agreed_units")), int)

    def test_invalid_counts_never_agree(self):
        for pair in ((True, 1), (1, True), (-1, -1), (1.5, 1.5), (1.0, 1), (1, 1.0),
                     (1, "nan"), (1, "bad"), (1, "inf"), (1, "1", {"ludb_id": ""})):
            with self.subTest(pair=pair):
                self.assertIsNone(self.facts(self.read(pair)[0]).get("agreed_units"))

    def test_check_copies_before_first_row_wins_in_either_order(self):
        first = (1, "1")
        self.assertEqual(self.facts(self.read(first, first)[0]).get("agreed_units"), 1)
        for other in ((2, "1"), (True, "1"), (1, "2"), (1, None), (1, "1", {"retail": 200}),
                      (1, "2", {"ludb_id": "2"}), (1, "1", {"ludb_id": "2"})):
            for a, b in ((first, other), (other, first)):
                with self.subTest(a=a, b=b):
                    parcels, conflicts = self.read(a, b, a)
                    self.assertEqual(conflicts, int(other[0] == 2))
                    facts = self.facts(parcels)
                    self.assertEqual(facts["units"], 1 if len(parcels) > 1 else max(a[0], int(a[1] or 0)))
                    self.assertIsNone(facts.get("agreed_units"))

    def test_require_one_clear_assignment_and_fresh_evidence(self):
        parcels, _ = self.read((1, "1"))
        for facts in (self.facts([]), self.facts([lot("old", 0, 0, 100, 100, units=1)]),
                      self.facts(parcels, house(0, 110, 100, 80)),
                      self.facts(parcels + [lot("B", 0, 0, 50, 100)]),
                      self.facts(parcels, saturated=True), self.facts(parcels, held_out=True)):
            self.assertIsNone(facts.get("agreed_units"))
        # A tied neighbour goes to the lower name in the legacy join. It could belong to A too.
        self.assertIsNone(self.facts(parcels + [lot("0", 100, 100, 100, 100)], house(50, 110, 100, 80)).get("agreed_units"))

    def test_a_rejected_neighbour_can_still_share_the_parcel(self):
        parcels, _ = self.read((1, "1"))
        for x, expected in ((0, None), (300, 1)):
            rectangle = house(x, 110, 100, 80)
            triangle = {**rectangle, "verts": [[x, 110, 0], [x + 100, 110, 0], [x, 190, 4]]}
            facts = self.facts(parcels, triangle, rectangle)
            self.assertEqual((facts["units"], facts["use"]), (1, "house"))
            self.assertEqual(facts["agreed_units"], expected)
        found, _ = hc.audit([house(0, 0, 100, 100)])
        found[0]["shape"] = hc.polygon(found[0]["verts"])
        hc.join_parcels(list(found), parcels)
        self.assertEqual(found[0]["parcel"]["status"], "single")
        self.assertIsNone(hc.unit_facts(found[0])["agreed_units"])


class Records(unittest.TestCase):
    def joined(self, houses, lots):
        found, _ = hc.audit(houses)
        for o in found:
            o["shape"] = hc.polygon(o["verts"])
        hc.join_parcels(found, lots)
        return found

    def test_the_largest_overlap_wins_and_a_tie_goes_to_the_lowest_number_marked_ambiguous(self):
        clear = [lot("B", 0, 0, 90, 300), lot("A", 90, 0, 100, 300)]
        tie = [lot("B", 0, 0, 50, 300), lot("A", 50, 0, 100, 300)]
        for lots, id, status in ((clear, "B", "single"), (tie, "A", "ambiguous"), ([lot("A", 900, 0, 9, 9)], None, "missing")):
            for order in (lots, lots[::-1]):
                (o,) = self.joined([house(0, 0, 100, 200)], order)
                self.assertEqual((o["parcel"].get("id"), o["parcel"]["status"]), (id, status))

    def test_every_building_of_a_shared_parcel_says_so(self):
        found = self.joined([house(0, 0, 80, 100), house(0, 150, 80, 100), house(200, 0, 80, 100)], [lot("A", 0, 0, 100, 300), lot("B", 190, 0, 100, 300)])
        self.assertEqual([(o["parcel"]["id"], o["parcel"]["status"], o["parcel"]["buildings"]) for o in sorted(found, key=lambda o: o["bounds"])],
                         [("A", "multi_building", 2), ("A", "multi_building", 2), ("B", "single", 1)])

    def test_1900_and_nothing_are_not_years(self):
        for year, answer in ((1900, (None, "uncertain_1900")), (0, (None, "missing")), (None, (None, "missing")), (1899, (1899, "known")), (2050, (None, "out_of_range")), (12, (None, "out_of_range"))):
            self.assertEqual(hc.year_of(year), answer)
        self.assertEqual([hc.era_of(y) for y in (None, 1906, 1907, 1980)], ["unknown", "to-1906", "1907-1929", "1980-on"])

    def test_the_facts_are_in_metres_and_unknown_stays_unknown(self):
        (o,) = self.joined([house(0, 0, 80, 200)], [lot("A", 0, 0, 80, 300, year=1900, storeys=0, retail=900)])
        o.update(walls=hc.street_walls(o["verts"]), categories=[], osm={})
        o["fronts"] = hc.fronts_of(o["walls"])
        facts = hc.describe(o, lambda x, z: x / 10)
        self.assertEqual({k: facts[k] for k in ("year_built", "year_status", "storeys_assessor", "use", "units", "width_m", "depth_m", "eave_m", "storeys_measured", "front_rise_m", "front_slope")},
                         {"year_built": None, "year_status": "uncertain_1900", "storeys_assessor": None, "use": "mixed", "units": 2, "width_m": 8, "depth_m": 20, "eave_m": 9, "storeys_measured": 3, "front_rise_m": 0.8, "front_slope": 0.1})
        self.assertIsNone(hc.describe(o, lambda x, z: None)["front_slope"])

    def test_measured_falls_back_to_non_street_eave_then_tile_top(self):
        # 1. Street EAVE still wins when present.
        with_street = house(0, 0, 80, 160, streets=(0,), style=34)
        self.assertEqual(hc.measured(with_street), (9.0, 3))
        self.assertEqual(hc.measured_with_source(with_street), (9.0, 3, "street"))

        # 2. Street edge lacks EAVE bit, but non-street ring vertices carry EAVE (8.0 m above base=100).
        non_street_eave = {
            "tile": "0_0",
            "style": 34,
            "base": 100,
            "verts": [
                [0, 0, 1 | 2],
                [80, 0, 1 | 128 | (180 << 8)],
                [80, 160, 1 | 128 | (180 << 8)],
                [0, 160, 4 | 128 | (180 << 8)],
            ],
        }
        self.assertEqual(hc.measured(non_street_eave), (8.0, 2))
        self.assertEqual(hc.measured_with_source(non_street_eave), (8.0, 2, "ring"))

        # 3. No EAVE bit on any vertex -> falls back to tile `top` height (carried through `audit`).
        no_eave = {
            "tile": "0_0",
            "style": 33,
            "base": 100,
            "top": 242,
            "verts": [[0, 0, 1 | 2], [80, 0, 1], [80, 160, 1], [0, 160, 4]],
        }
        (audited,), _ = hc.audit([no_eave])
        self.assertEqual(audited["top"], 242)
        self.assertEqual(hc.measured(audited), (14.2, 4))
        self.assertEqual(hc.measured_with_source(audited), (14.2, 4, "top"))

        # 4. Neither EAVE nor top > base -> still returns (None, None).
        self.assertEqual(hc.measured({**no_eave, "top": 100}), (None, None))
        self.assertEqual(hc.measured_with_source({k: v for k, v in no_eave.items() if k != "top"}), (None, None, "none"))

    def test_has_tile_shop_checks_ground_floor_and_open_street_wall(self):
        shop_style = 34 | (1 << 20)
        plain_style = 34
        self.assertTrue(hc.has_tile_shop(house(0, 0, 80, 160, streets=(0,), style=shop_style)))
        self.assertFalse(hc.has_tile_shop(house(0, 0, 80, 160, streets=(0,), style=plain_style)))
        # Too short street wall (< 12 cells) or no street wall -> no tile shopfront.
        self.assertFalse(hc.has_tile_shop(house(0, 0, 10, 160, streets=(0,), style=shop_style)))
        self.assertFalse(hc.has_tile_shop(house(0, 0, 80, 160, streets=(), style=shop_style)))
        # Garage/stoop detail bit on the only street wall -> Shop::layout returns None -> False.
        garaged = house(0, 0, 80, 160, streets=(0,), style=shop_style)
        garaged["verts"][0][2] |= 4 << 24
        self.assertFalse(hc.has_tile_shop(garaged))


def segment(cnn, name, a, b, nodes, area):
    return {"cnn": cnn, "name": name, "from": nodes[0], "to": nodes[1], "line": [a, b], "areas": [area]}


def town():
    """Clay and Powell crossing, one street in Noe Valley, one across its line and two in other places."""
    raw, lots, poses, segments = [], [], [], []

    def row(x, z, n, first, area, kinds=1):
        """`n` houses each side of a street that runs east from (x, z), with cameras down its middle."""
        for i in range(n):
            for side, (top, street) in enumerate(((z - 260, 2), (z + 60, 0))):
                corner = {1, street} if i == n - 1 else {street}
                raw.append(house(x + 100 * i, top, 100, 200, corner, tile="0_0"))
                name = f"{first}{i:02}{side}"
                lots.append(lot(name, x + 100 * i, top, 100, 200, year=1912 + 30 * (i % kinds), retail=800 * (i == n - 1)))
            for k, day in enumerate((1, 1, 5)):
                poses.append(pose(f"{first}p{i:02}{k}", x + 100 * i + 30 * k, z, f"{first}s{day}", day * 86_400_000 + i))

    segments += [
        segment(cnn, name, a, b, (str(a), str(b)), "Chinatown")
        for cnn, name, a, b in (
            ("1", "CLAY ST", (-40, 0), (300, 0)), ("2", "CLAY ST", (300, 0), (640, 0)), ("3", "CLAY ST", (640, 0), (1280, 0)),
            ("4", "ALLEY PL", (300, 0), (300, -300)), ("5", "ALLEY PL", (300, 0), (300, 900)),
            ("6", "POWELL ST", (640, 0), (640, -900)), ("7", "POWELL ST", (640, 0), (640, 900)),
            ("8", "WASHINGTON ST", (640, -900), (1280, -900)), ("9", "SACRAMENTO ST", (300, 900), (640, 900)),
            ("10", "STOCKTON ST", (1280, 0), (1280, -900)), ("11", "TAYLOR ST", (-40, 0), (-40, 900)),
        )
    ]
    row(0, 0, 6, "c", "Chinatown")
    row(20_000, 0, 13, "n", "Noe Valley")
    segments += [segment("20", "JERSEY ST", (20_000, 0), (21_340, 0), "op", "Noe Valley"), segment("21", "NOE ST", (21_340, 0), (21_340, 900), "pq", "Noe Valley"),
                 segment("22", "NOE ST", (21_340, -900), (21_340, 0), "rp", "Noe Valley")]
    row(22_000, 0, 4, "e", "Edge")  # 50 to 90 m past Noe Valley's line: inside the margin
    segments.append(segment("30", "EDGE ST", (22_000, 0), (22_400, 0), "ef", "Mission"))
    row(40_000, 0, 8, "m", "Mission", kinds=3)
    segments.append(segment("40", "VALENCIA ST", (40_000, 0), (40_800, 0), "gh", "Mission"))
    hoods = [("Chinatown", box(-900, -900, 9_000, 900)), ("Noe Valley", box(19_000, -900, 21_500, 900)), ("Mission", box(21_500, -900, 50_000, 900))]
    return raw, poses, lots, segments, hoods


SLOPE = lambda x, z: round(x / 40)


class Splits(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.town = town()
        cls.manifest, cls.summary = hc.census(*cls.town, SLOPE, config={"per_neighbourhood": 5})
        cls.ids = {n: {b["id"] for b in cls.manifest["splits"][n]["buildings"]} for n in hc.SPLITS}

    def test_no_building_photograph_or_parcel_is_in_two_splits(self):
        self.assertEqual({n: len(i) for n, i in self.ids.items()}, {"clay_powell": 12, "multi_neighbourhood_sample": 5, "noe_holdout": 26})
        self.assertEqual(len(set.union(*self.ids.values())), 43)
        for part in (lambda b: {p["id"] for f in b["fronts"] for p in f["poses"]}, lambda b: {b["parcel"]["id"]}):
            seen = [set().union(*map(part, self.manifest["splits"][n]["buildings"])) for n in hc.SPLITS]
            self.assertFalse(seen[2] & (seen[0] | seen[1]))

    def test_unit_evidence_changes_only_development_facts(self):
        inputs = town()
        for p in inputs[2]:
            p.update(units_assessor=2, units_land_use=2, unit_conflict=False)
        manifest, summary = hc.census(*inputs, SLOPE, config={"per_neighbourhood": 5})
        self.assertEqual(summary, self.summary)
        for name, split in manifest["splits"].items():
            for b in split["buildings"]:
                for key in ("units_assessor", "units_land_use", "agreed_units"):
                    if name == "noe_holdout":
                        self.assertNotIn(key, b["facts"])
                    else:
                        self.assertEqual(b["facts"][key], 2)
                        b["facts"][key] = None  # Old lots have no source counts.
        self.assertEqual(manifest, self.manifest)

    def test_the_first_block_runs_on_past_a_blind_alley_and_has_both_sides_and_its_corners(self):
        split = self.manifest["splits"]["clay_powell"]
        self.assertEqual([(b["street"], b["cnn"], len(b["fronts"])) for b in split["blocks"]],
                         [("CLAY ST", ["1", "2"], 12), ("CLAY ST", ["3"], 0), ("POWELL ST", ["6"], 1), ("POWELL ST", ["7"], 1)])
        self.assertEqual([b["bounds"][0] for b in split["buildings"] if b["corner"]], [500, 500])

    def test_a_street_that_passes_through_ends_the_block(self):
        segments = [*self.town[3], segment("12", "PINE ST", (300, -300), (640, -900), (str((300, -300)), str((640, -900))), "Chinatown")]
        self.assertEqual([b["cnn"] for b in hc.blocks_of(segments) if b["street"] == "CLAY ST"], [["1"], ["2"], ["3"]])

    def test_a_wall_behind_another_building_or_as_short_as_a_bays_side_is_no_front(self):
        segments = [segment("1", "CLAY ST", (0, 0), (300, 0), "ab", "x")]
        for houses, fronts in (([house(0, 60, 100, 100)], 1), ([house(0, 60, 19, 100)], 0), ([house(0, 150, 100, 100), house(0, 60, 100, 60, streets=())], 0)):
            found, _ = hc.audit(houses)
            for o in found:
                o.update(shape=hc.polygon(o["verts"]), walls=hc.street_walls(o["verts"]))
            blocks = hc.blocks_of(segments)
            hc.join_blocks(found, blocks)
            self.assertEqual(len(blocks[0]["fronts"]), fronts)

    def test_the_sample_keeps_clear_of_noe_valley_and_spreads_over_the_ages(self):
        rows = self.manifest["splits"]["multi_neighbourhood_sample"]["buildings"]
        self.assertEqual({b["neighbourhood"] for b in rows}, {"Mission"})
        self.assertTrue(all(b["bounds"][0] >= 40_000 and b["fronts"][0]["diverse"] for b in rows))
        self.assertEqual({b["facts"]["era"] for b in rows}, {"1907-1929", "1930-1945", "1946-1979"})
        wide, _ = hc.census(*self.town, SLOPE, config={"per_neighbourhood": 99, "holdout_margin_m": 0})
        self.assertTrue(any(b["bounds"][0] < 30_000 for b in wide["splits"]["multi_neighbourhood_sample"]["buildings"]))

    def test_the_held_out_block_qualifies_or_says_that_none_did(self):
        self.assertEqual({k: self.summary["noe_choice"][k] for k in ("status", "fronts", "mixed_corners", "three_pose_fronts")},
                         {"status": "qualified", "fronts": 26, "mixed_corners": 2, "three_pose_fronts": 26})
        _, flat = hc.census(*self.town, lambda x, z: 100)
        self.assertEqual((flat["noe_choice"]["status"], flat["noe_choice"]["blocks_qualified"]), ("shortfall", 0))

    def test_a_leak_stops_the_census(self):
        by_id = {i: {"held_out": i == "n", "neighbourhood": hc.HELD_OUT if i == "n" else "Mission", "near": ["p"] if i in "nx" else []} for i in "cmnx"}
        good = {"clay_powell": ["c"], "multi_neighbourhood_sample": ["m"], "noe_holdout": ["n"]}
        hc.check_splits(good, by_id)
        for name, ids in (("multi_neighbourhood_sample", ["c"]), ("multi_neighbourhood_sample", ["n"]), ("clay_powell", ["n"]), ("multi_neighbourhood_sample", ["x"]), ("clay_powell", ["x"])):
            with self.assertRaises(ValueError, msg=(name, ids)):
                hc.check_splits({**good, name: ids}, by_id)

    def test_the_order_of_the_inputs_changes_no_byte(self):
        want = [hc.encoded(v) for v in (self.manifest, self.summary)]
        for seed in range(3):
            shuffled = [random.Random(seed).sample(part, len(part)) for part in self.town]
            again = hc.census(*shuffled, SLOPE, config={"per_neighbourhood": 5})
            self.assertEqual([hc.encoded(v) for v in again], want)


if __name__ == "__main__":
    unittest.main()
