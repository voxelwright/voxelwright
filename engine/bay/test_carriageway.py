"""Regression for #580: car-free Market Street baked as pavement from kerb to kerb.

OSM tags Market Street east of 10th `highway=tertiary` + `motor_vehicle=no`, and the Van Ness and Transbay lanes
`highway=busway`. The street graph keeps them out of `roads` (no car routes over them), and #417's
`street_detail.carriageway` demoted every road sample no road reached to pavement: Market Street became pavers under its
streetcars. Run: `~/.village/engine/bay/venv/bin/python -m unittest test_carriageway` from engine/bay.
"""

import gzip
import io
import json
import tempfile
import unittest
import zipfile
from collections import Counter
from pathlib import Path

import numpy as np
from PIL import Image
from pyproj import Transformer

import street_graph
from street_detail import carriageway

SQUARE = "552.7_4182.5"  # Market Street at 3rd lies in this lidar square
BACK = Transformer.from_crs(26910, 4326, always_xy=True)


def lonlat(e, n):
    return list(BACK.transform(e, n))


def build_graph(ways):
    """The street graph of SQUARE for these OSM ways ({id: (tags, [(easting, northing)...])})."""
    nodes, osm = {}, {}
    for wid, (tags, pts) in ways.items():
        refs = []
        for e, n in pts:
            ref = len(nodes) + 1
            nodes[str(ref)] = lonlat(e, n)
            refs.append(ref)
        osm[wid] = {"tags": tags, "nodes": refs}
    with tempfile.TemporaryDirectory() as tmp:
        tmp = Path(tmp)
        archive = tmp / "in.zip"
        with zipfile.ZipFile(archive, "w") as z:
            for layer in ("streets", "curbs"):
                z.writestr(layer + ".geojson", json.dumps({"type": "FeatureCollection", "features": []}))
        obs = tmp / "obs.json.gz"
        with gzip.open(obs, "wt") as f:
            json.dump({"roadTagVersion": 1, "nodes": nodes, "ways": osm, "relations": []}, f)
        street_graph.build(SQUARE, archive, obs, tmp / "graph.json")
        return json.loads((tmp / "graph.json").read_text())


# A straight east-west street through the square's middle, 400 m long.
E0, E1, N = 553000, 553400, 4183000
MARKET = {"highway": "tertiary", "lanes": "4", "motor_vehicle": "no", "name": "Market Street"}


class TransportSurvey(unittest.TestCase):
    def test_tags_precede_clipping_and_cannot_be_changed_by_controls(self):
        from transport import enrich

        graph = build_graph({
            "1": ({"highway": "motorway", "bridge": "yes", "layer": "2"}, [(E0, N), (E1, N)]),
            "2": ({"highway": "footway", "bridge": "yes", "layer": "1"}, [(E0, N), (E1, N)]),
            "3": ({"highway": "footway", "footway": "crossing", "tunnel": "yes"}, [(E0, N), (E1, N)]),
            "4": ({"highway": "busway", "tunnel": "yes", "layer": "-1"}, [(E0, N), (E1, N)]),
        })
        city = {"ways": {}, "controls": {}, "stopSigns": [], "signals": []}
        enrich(graph, {"nodes": {}}, {"points": []}, city)
        self.assertEqual(graph["roads"][0]["layer"], "2")
        self.assertEqual(graph["pavements"][0]["layer"], "1")
        self.assertEqual(graph["closed"][0]["layer"], "-1")
        for field in street_graph.TRANSPORT:
            self.assertFalse(street_graph.ground_way(graph[field][0]))
        del graph["pavements"][0]["bridge"]
        with self.assertRaisesRegex(ValueError, "missing transport tags"):
            street_graph.check_transport(graph)

    def test_unknown_legacy_inventory_and_unverified_graph_are_rejected(self):
        graph = build_graph({"1": ({"highway": "motorway"}, [(E0, N), (E1, N)])})
        with self.assertRaisesRegex(ValueError, "missing transport survey"):
            street_graph.assign_levels(graph, {})
        del graph["transportVersion"]
        with self.assertRaisesRegex(ValueError, "unverified transport survey"):
            street_graph.check_transport(graph)

    def test_legacy_inventory_includes_22nd_street_footbridge(self):
        survey = json.loads(Path(street_graph.__file__).with_name("sf-way-levels.json").read_text())
        bridge = next(row for row in survey["levels"] if 402330361 in row["ways"])
        self.assertEqual((bridge["bridge"], bridge["layer"]), ("yes", "1"))

    def test_only_ground_motorway_cuts_the_crossing_kerb(self):
        # Both ends of the long edge lie outside the corridor. Keep the parallel
        # local kerb and an open run crossing only a local road exactly as surveyed.
        motorway = {"line": [[500, 0], [500, 1000]], "highway": "motorway",
                    "bridge": "yes", "layer": "1", "tunnel": "no", "lanes": 4}
        local = {**motorway, "line": [[100, 0], [100, 1000]], "highway": "residential",
                 "bridge": "no", "layer": "0"}
        kerbs = [{"id": 1, "line": [[150, 50], [150, 500], [850, 500]]},
                 {"id": 2, "line": [[0, 700], [250, 700]]},
                 {"id": 3, "line": [[530, 100], [530, 900]]}]
        graph = dict(roads=[motorway, local], closed=[], pavements=[], kerbs=kerbs)
        street_graph.clip_motorway_kerbs(graph)
        self.assertEqual(graph["kerbs"], kerbs)
        motorway["bridge"] = "no"
        street_graph.clip_motorway_kerbs(graph)
        self.assertEqual(graph["kerbs"], kerbs, "positive layer alone protects the viaduct")
        motorway["layer"] = "0"
        street_graph.clip_motorway_kerbs(graph)
        left, right, other = graph["kerbs"]
        self.assertEqual(other, kerbs[1])
        self.assertEqual(left["survey"], kerbs[0]["line"])
        self.assertEqual(left["parts"], 2)
        self.assertEqual(left["line"][:2], kerbs[0]["line"][:2])
        self.assertLessEqual(left["line"][-1][0], 350)
        self.assertGreaterEqual(right["line"][0][0], 650)
        self.assertEqual(right["line"][-1], [850, 500])


class ClosedToCars(unittest.TestCase):
    def test_market_street_is_a_closed_carriageway_not_a_road(self):
        g = build_graph({
            "1": (MARKET, [(E0, N), (E1, N)]),
            "2": ({"highway": "busway", "access": "no"}, [(E0, N + 100), (E1, N + 100)]),
            "3": ({"highway": "service", "access": "private"}, [(E0, N + 200), (E0 + 50, N + 200)]),
            "4": ({"highway": "residential"}, [(E0, N + 300), (E1, N + 300)]),
        })
        self.assertEqual([r["id"].split("/")[0] for r in g["roads"]], ["4", "4"])  # cars still route only on 4
        self.assertEqual(sorted({c["id"].split("/")[0] for c in g["closed"]}), ["1", "2"])
        market = next(c for c in g["closed"] if c["id"].startswith("1/"))
        self.assertEqual(market["lanes"], 4)


class FakeSquare:
    """A 100 m tile of half-metre samples, all ROAD (class 0): one street's asphalt as the bake grew it."""

    def __init__(self, x0, z0):
        tw = 200
        self.h = [0] * 16
        self.h[1], self.h[2], self.h[3] = x0, z0, 1000
        self.h[9], self.h[10], self.h[11] = tw, x0, z0
        self.cls = np.zeros((tw, tw), np.uint8)


def grey_zip(tw, streets=()):
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as z:
        for name in ("naip.png", "naip-nir.png"):
            png = io.BytesIO()
            Image.new("RGB", (tw, tw), (90, 90, 90)).save(png, "PNG")
            z.writestr(name, png.getvalue())
        features = []
        for item in streets:
            if isinstance(item, tuple):
                line, props = item
            else:
                line, props = item, {}
            features.append({"type": "Feature", "properties": props, "geometry": {"type": "LineString", "coordinates": line}})
        z.writestr("streets.geojson", json.dumps({"type": "FeatureCollection", "features": features}))
    buf.seek(0)
    return zipfile.ZipFile(buf)


class CarriagewayKept(unittest.TestCase):
    def test_closed_carriageway_stays_road(self):
        g = build_graph({"1": (MARKET, [(E0, N), (E1, N)])})
        # The tile from the street's own coordinates, not from the graph, so a graph without Market fails on demotion.
        (x0, z), (x1, _) = (street_graph.cells(*lonlat(e, N)) for e in (E0, E1))
        sq = FakeSquare((x0 + x1) // 2 - 500, z - 500)
        stats = Counter()
        carriageway(sq, grey_zip(sq.h[9]), g, stats)
        # Within its half width (4 lanes: 10.5 m less half a metre) Market Street is road, not pavement.
        rows = slice(100 - 18, 100 + 18)
        self.assertTrue(((sq.cls[rows, :] & 7) == 0).all(), f"Market Street demoted: {dict(stats)}")

    def test_graph_without_closed_is_refused(self):
        g = build_graph({"1": (MARKET, [(E0, N), (E1, N)])})
        del g["closed"]
        sq = FakeSquare(E0 - 500000, 0)
        with self.assertRaises(KeyError):
            carriageway(sq, grey_zip(sq.h[9]), g, Counter())



class OwnLinesKept(unittest.TestCase):
    """#704: out of the Broadway Tunnel's west portal DataSF draws the bores' centrelines a few metres off OSM's Broadway.
    Seeded as a paper street's, such a line's front reached the lanes beside OSM's axis first and paved them in strips."""

    def test_datasf_line_within_reach_does_not_pave_the_lanes(self):
        g = build_graph({"1": ({"highway": "primary", "lanes": "2", "name": "Broadway"}, [(E0, N), (E1, N)])})
        (x0, z), (x1, _) = (street_graph.cells(*lonlat(e, N)) for e in (E0, E1))
        sq = FakeSquare((x0 + x1) // 2 - 500, z - 500)
        # A DataSF line 9 m south of OSM's axis: beyond the half width (6.5 m), within the reach (11.5 m).
        line = [lonlat(E0, N - 9), lonlat(E1, N - 9)]
        stats = Counter()
        carriageway(sq, grey_zip(sq.h[9], [line]), g, stats)
        rows = slice(100 + 13, 100 + 20)  # 6.5 to 10 m south of the axis
        self.assertTrue(((sq.cls[rows, :] & 7) == 0).all(), f"lanes paved beside the DataSF line: {dict(stats)}")


class CliffAndPaperCentrelines(unittest.TestCase):
    """Regressions for 265 Union St (Union St & Calhoun Terrace):
    (1) `carriageway` must not spill asphalt over `highway=steps` or down a >40% cliff beside a 1-lane alley;
    (2) `paths` must only lay ground from paper-street centrelines, never from a drivable OSM road's centreline."""

    def test_steps_and_cliff_demote_off_road_asphalt(self):
        # A 1-lane north-south alley (like Calhoun Terrace) at E0+50 with a >40% cliff and steps 6 m east.
        g = build_graph({
            "1": ({"highway": "residential", "lanes": "1", "name": "Calhoun Terrace"}, [(E0 + 50, N - 30), (E0 + 50, N + 30)]),
            "2": ({"highway": "steps"}, [(E0 + 56, N), (E0 + 70, N)]),
        })
        x, z = street_graph.cells(*lonlat(E0 + 50, N))
        sq = FakeSquare(x - 500, z - 500)
        sq.h[4], sq.h[5], sq.h[6], sq.h[7] = 10, sq.h[9] // 2 + 1, sq.h[10], sq.h[11]
        sq.ground = np.full((sq.h[5], sq.h[5]), 570, np.int16)
        # Drop ground at >40% east of x + 5.5 m (column 55 on 1 m grid).
        for col in range(56, sq.h[5]):
            sq.ground[:, col] = max(400, 570 - (col - 55) * 6)
        carriageway(sq, grey_zip(sq.h[9]), g, Counter())
        # East of the alley (6.5 m..9.5 m = px 113..119) must be demoted from ROAD (0) to pavement/grass.
        self.assertTrue(((sq.cls[95:105, 113:120] & 7) != 0).all(), "cliff/steps east of 1-lane alley remained ROAD")

    def test_drivable_osm_road_does_not_lay_paper_ground(self):
        from street_detail import paths

        # North-south drivable road at E0+50 (57.0 m), east-west paper street east of E0+50 along N (54.6 m).
        g = build_graph({
            "1": ({"highway": "residential", "lanes": "1", "name": "Calhoun Terrace"}, [(E0 + 50, N - 40), (E0 + 50, N + 40)]),
        })
        x, z = street_graph.cells(*lonlat(E0 + 50, N))
        sq = FakeSquare(x - 500, z - 500)
        sq.h[4], sq.h[5], sq.h[6], sq.h[7] = 10, sq.h[9] // 2 + 1, sq.h[10], sq.h[11]
        sq.top = np.full((sq.h[9], sq.h[9]), -32768, np.int16)
        sq.ground = np.full((sq.h[5], sq.h[5]), 546, np.int16)
        sq.ground[:, :53] = 570  # road corridor at 57.0 m; hillside east of it at 54.6 m
        datasf = [
            [lonlat(E0 + 50, N - 40), lonlat(E0 + 50, N + 40)],  # drivable Calhoun Terrace
            [lonlat(E0 + 50, N), lonlat(E0 + 120, N)],            # paper street Union St UPROW
        ]
        stats = Counter()
        carriageway(sq, grey_zip(sq.h[9], datasf), g, stats)
        paths(sq, g, stats)
        # 7 m east of Calhoun Terrace, 8.5 m south of Union St UPROW (gx=57, gz=58): must NOT jump to 57.0 m.
        self.assertLess(int(sq.ground[58, 57]), 555, f"drivable road raised hillside to {sq.ground[58, 57]}")

    def test_steep_axis_and_distant_road_survive_in_motorway_square(self):
        ways = {
            "1": ({"highway": "residential"}, [(E0 + 25, N - 40), (E0 + 25, N + 40)]),
            "2": ({"highway": "motorway"}, [(E0 + 48, N - 40), (E0 + 48, N + 40)]),
            "3": ({"highway": "residential"}, [(E0 + 90, N - 40), (E0 + 90, N + 40)]),
        }
        x, z = street_graph.cells(*lonlat(E0 + 50, N))
        sq = FakeSquare(x - 500, z - 500)
        sq.h[4:8] = [10, 101, sq.h[10], sq.h[11]]
        sq.ground = np.full((101, 101), 300, np.int16)
        sq.ground[:, 26:36] = 315  # abrupt surveyed change within the axis exemption
        sq.ground[:, 90:] += np.minimum(np.arange(11) * 3, 15).astype(np.int16)
        carriageway(sq, grey_zip(200), build_graph(ways), Counter())
        self.assertEqual(sq.cls[100, 52] & 7, 0, "within 2 m of local axis")
        self.assertEqual(sq.cls[100, 188] & 7, 0, "outside 30 m of freeway")

    def test_steep_toe_beyond_motorway_shoulder_does_not_grow_asphalt(self):
        graph = build_graph({
            "1": ({"highway": "motorway", "lanes": "4"}, [(E0 + 50, N - 40), (E0 + 50, N + 40)]),
        })
        x, z = street_graph.cells(*lonlat(E0 + 50, N))
        sq = FakeSquare(x - 500, z - 500)
        sq.h[4:8] = [10, 101, sq.h[10], sq.h[11]]
        sq.ground = np.full((101, 101), 300, np.int16)
        sq.ground[:, 61:] = 303
        sq.ground[:, 62:] = 308
        carriageway(sq, grey_zip(200), graph, Counter())
        self.assertEqual(sq.cls[100, 115] & 7, 0)
        self.assertEqual(sq.cls[100, 122] & 7, 2)

    def test_viaduct_neither_restores_yard_as_road_nor_seeds_paper_stairs(self):
        graph = build_graph({
            "1": ({"highway": "motorway", "bridge": "yes", "layer": "2"}, [(E0 + 50, N - 40), (E0 + 50, N + 40)]),
        })
        x, z = street_graph.cells(*lonlat(E0 + 50, N))
        sq = FakeSquare(x - 500, z - 500)
        sq.h[4:8] = [10, 101, sq.h[10], sq.h[11]]
        sq.ground = np.full((101, 101), 300, np.int16)
        sq.cls[:] = 6
        trace = [[lonlat(E0 + 50, N - 30), lonlat(E0 + 50, N + 30)]]
        carriageway(sq, grey_zip(200, trace), graph, Counter())
        self.assertFalse(np.any((sq.cls & 7) == 0))
        self.assertFalse(sq.alongside.any())
        self.assertEqual(sq.centrelines, [])

    def test_paper_fwys_ignored_while_real_paper_stairs_kept(self):
        from street_detail import paths

        g = build_graph({
            "1": ({"highway": "motorway", "lanes": "4", "oneway": "yes", "name": "Hwy 101"}, [(E0 + 30, N - 40), (E0 + 30, N + 40)]),
        })
        x, z = street_graph.cells(*lonlat(E0 + 50, N))
        sq = FakeSquare(x - 500, z - 500)
        sq.h[4], sq.h[5], sq.h[6], sq.h[7] = 10, sq.h[9] // 2 + 1, sq.h[10], sq.h[11]
        sq.top = np.full((sq.h[9], sq.h[9]), -32768, np.int16)
        sq.ground = np.full((sq.h[5], sq.h[5]), 300, np.int16)
        # Rising embankment east of the motorway
        for col in range(55, sq.h[5]):
            sq.ground[:, col] = 300 + (col - 54) * 3
        orig_ground = sq.ground.copy()
        datasf = [
            ([lonlat(E0 + 30, N), lonlat(E0 + 95, N)], {"layer": "PAPER_FWYS", "streetname": "22ND ST"}),
            ([lonlat(E0 + 30, N - 25), lonlat(E0 + 95, N - 25)], {"layer": "PAPER_WATER", "streetname": "TONQUIN ST"}),
        ]
        stats = Counter()
        carriageway(sq, grey_zip(sq.h[9], datasf), g, stats)
        self.assertEqual(sq.centrelines, [], "PAPER_FWYS and PAPER_WATER must not seed paper-street centrelines")
        paths(sq, g, stats)
        self.assertEqual(stats["paperGroundLaid"], 0)
        self.assertEqual(stats["stepSamples"], 0)
        self.assertTrue((sq.ground == orig_ground).all())

    def test_grade_separated_motorway_embankment_stops_asphalt_while_steep_hill_stays_road(self):
        # Upper local street at E0+35 (33.0 m), lower motorway at E0+55 (30.0 m), 3 m drop across E0+41..47.
        g = build_graph({
            "1": ({"highway": "residential", "lanes": "1", "name": "Vermont Street"}, [(E0 + 35, N - 40), (E0 + 35, N + 40)]),
            "2": ({"highway": "motorway", "lanes": "4", "oneway": "yes", "name": "Hwy 101"}, [(E0 + 55, N - 40), (E0 + 55, N + 40)]),
        })
        x, z = street_graph.cells(*lonlat(E0 + 50, N))
        sq = FakeSquare(x - 500, z - 500)
        sq.h[4], sq.h[5], sq.h[6], sq.h[7] = 10, sq.h[9] // 2 + 1, sq.h[10], sq.h[11]
        sq.ground = np.full((sq.h[5], sq.h[5]), 300, np.int16)
        sq.ground[:, :42] = 330
        for col in range(42, 48):
            sq.ground[:, col] = 330 - (col - 41) * 5  # 50% embankment slope between 33.0 m and 30.0 m
        carriageway(sq, grey_zip(sq.h[9]), g, Counter())
        # Upper street axis (px col 70) and motorway axis (px col 110) remain ROAD (0),
        # while mid-embankment (px cols 86..92, ~1.5 m off both levels) must not stay ROAD.
        self.assertEqual(int(sq.cls[100, 70] & 7), 0)
        self.assertEqual(int(sq.cls[100, 110] & 7), 0)
        self.assertTrue(((sq.cls[95:105, 86:92] & 7) != 0).all(), "grade-separated embankment stayed ROAD")

        # Legitimate 30% longitudinal SF hill (Filbert-style): road climbs along north-south axis, stays ROAD.
        g_hill = build_graph({
            "1": ({"highway": "residential", "lanes": "2", "name": "Filbert Street"}, [(E0 + 50, N - 40), (E0 + 50, N + 40)]),
        })
        sq_hill = FakeSquare(x - 500, z - 500)
        sq_hill.h[4], sq_hill.h[5], sq_hill.h[6], sq_hill.h[7] = 10, sq_hill.h[9] // 2 + 1, sq_hill.h[10], sq_hill.h[11]
        sq_hill.ground = np.zeros((sq_hill.h[5], sq_hill.h[5]), np.int16)
        for row in range(sq_hill.h[5]):
            sq_hill.ground[row, :] = 200 + row * 3  # 30% longitudinal slope along the street
        carriageway(sq_hill, grey_zip(sq_hill.h[9]), g_hill, Counter())
        self.assertTrue(((sq_hill.cls[40:160, 96:105] & 7) == 0).all(), "legitimate 30% hill carriageway was demoted")


if __name__ == "__main__":
    unittest.main()
