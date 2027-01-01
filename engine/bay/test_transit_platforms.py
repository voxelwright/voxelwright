"""Regression checks for engine/bay/transit_platforms.py (#3193)."""

import gzip
import json
import tempfile
import unittest
from pathlib import Path

import numpy as np
from pyproj import Transformer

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


if __name__ == "__main__":
    unittest.main()
