"""Regression checks for engine/bay/transit_platforms.py (#3193)."""

import gzip
import importlib.util
import json
import tempfile
import unittest
from pathlib import Path

import numpy as np
from pyproj import Transformer
from shapely.geometry import LineString, Polygon

from transit_platforms import segments

INV = Transformer.from_crs(26910, 4326, always_xy=True)


def lonlat(cx, cz):
    e = 500000.0 + cx / 10.0
    n = 4250000.0 - cz / 10.0
    lon, lat = INV.transform(e, n)
    return [lon, lat]


def make_survey(path, ways, points):
    nodes = {str(nid): lonlat(x, z) for nid, (x, z) in points.items()}
    with gzip.open(path, "wt") as stream:
        json.dump({"nodes": nodes, "ways": ways}, stream)


def make_pack(gx0, gz0, gw=41, level=100):
    return {
        "gx0": gx0,
        "gz0": gz0,
        "gw": gw,
        "ground": np.full((gw, gw), level, dtype=np.int16),
    }


class TransitPlatformsTest(unittest.TestCase):
    def test_boundary_straddling_and_public_transport_platform_emitted_with_visible_rails(self):
        with tempfile.TemporaryDirectory() as tmp:
            survey = Path(tmp) / "survey.json.gz"
            # Pack spans x=[0, 400], z=[0, 400]. Platform straddles z=400 (z=[300..500])
            # and uses public_transport=platform without railway=platform.
            points = {
                1: (100, 0),
                2: (100, 600),
                10: (115, 300),
                11: (137, 300),
                12: (137, 500),
                13: (115, 500),
            }
            ways = {
                "1": {
                    "nodes": [1, 2],
                    "tags": {"railway": "light_rail", "electrified": "contact_line"},
                },
                "2": {
                    "nodes": [10, 11, 12, 13, 10],
                    "tags": {"public_transport": "platform"},
                },
            }
            make_survey(survey, ways, points)
            rods = segments(make_pack(0, 0), survey)
            concrete = [r for r in rods if r[7] == (7 | (7 << 8))]
            railings = [r for r in rods if r[7] == (12 | (10 << 8)) and r[1] > 102]
            self.assertGreater(len(concrete), 0, "clipped straddling public_transport=platform must emit slab rods")
            self.assertGreater(len(railings), 0, "traffic-side guardrail must be emitted")
            for r in railings:
                self.assertNotIn(
                    r[6], (5, 8, 12, 14, 16), "platform railings must not use radii hidden by furniture::left_out"
                )

    def test_center_island_between_two_tracks_emits_no_guardrail(self):
        with tempfile.TemporaryDirectory() as tmp:
            survey = Path(tmp) / "survey.json.gz"
            points = {
                1: (100, 0),
                2: (100, 400),
                3: (160, 0),
                4: (160, 400),
                10: (115, 100),
                11: (145, 100),
                12: (145, 300),
                13: (115, 300),
            }
            ways = {
                "1": {"nodes": [1, 2], "tags": {"railway": "light_rail", "electrified": "contact_line"}},
                "2": {"nodes": [3, 4], "tags": {"railway": "light_rail", "electrified": "contact_line"}},
                "3": {"nodes": [10, 11, 12, 13, 10], "tags": {"railway": "platform"}},
            }
            make_survey(survey, ways, points)
            rods = segments(make_pack(0, 0), survey)
            concrete = [r for r in rods if r[7] == (7 | (7 << 8))]
            railings = [r for r in rods if r[7] == (12 | (10 << 8)) and r[1] > 102]
            self.assertGreater(len(concrete), 0)
            self.assertEqual(len(railings), 0, "center island between two tracks must not block boarding with guardrails")

    def test_street_tags_trims_rail_gauge_open_lanes_and_crosswalk_guardrail_gaps(self):
        spec = importlib.util.spec_from_file_location(
            "street_tags", Path(__file__).resolve().parent.parent / "sf/street-tags.py"
        )
        st = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(st)
        # Track runs N-S at x=100; road runs N-S at x=145.
        tracks = [{"id": 1, "gauge": 1435, "line": [[100, 0], [100, 400]]}]
        road_lines = [LineString([(145, 0), (145, 400)])]
        lane_lines = [
            LineString([(145, 0), (145, 400)]),  # lane right of platform 10
            LineString([(315, 0), (315, 400)]),  # lane bisecting platform 20
        ]
        # Crosswalk crosses platform 10's guardrail at z=200.
        crossing_lines = [LineString([(80, 200), (180, 200)])]
        nodes = {
            # Platform 10: x=[105..135] (5 cells from rail, 10 cells from lane -> trimmed to ~[109..130]), z=[50..350].
            10: lonlat(105, 50), 11: lonlat(135, 50), 12: lonlat(135, 350), 13: lonlat(105, 350),
            # Platform 20: x=[305..325] (bisected by lane at x=315 -> omitted), z=[50..250].
            20: lonlat(305, 50), 21: lonlat(325, 50), 22: lonlat(325, 250), 23: lonlat(305, 250),
        }
        tracks.append({"id": 2, "gauge": 1435, "line": [[295, 0], [295, 400]]})
        platform_ways = {
            "10": ({"railway": "platform"}, [10, 11, 12, 13, 10]),
            "20": ({"railway": "platform"}, [20, 21, 22, 23, 20]),
        }
        plats = st.extract_platforms(
            platform_ways, nodes, tracks, road_lines, lane_lines=lane_lines, crossing_lines=crossing_lines
        )
        self.assertEqual([p["id"] for p in plats], [10], "bisected platform 20 must be omitted while platform 10 survives")
        p10 = plats[0]
        poly = Polygon(p10["poly"])
        self.assertGreaterEqual(poly.distance(LineString(tracks[0]["line"])), 8.0, "deck must stay clear of active rail gauge")
        self.assertGreaterEqual(poly.distance(lane_lines[0]), 13.0, "deck must stay clear of open traffic lane")
        self.assertEqual(len(p10["guards"]), 2, "crosswalk at z=200 must split traffic guardrail into 2 segments with a gap")
        for g in p10["guards"]:
            gl = LineString([(g[0], g[1]), (g[2], g[3])])
            self.assertGreaterEqual(gl.distance(crossing_lines[0]), 14.0, "guardrail must leave a crossing gap")


if __name__ == "__main__":
    unittest.main()
