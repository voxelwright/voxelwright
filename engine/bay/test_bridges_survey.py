"""The deck height rule (#2265): a vehicle on a deck's line must not lift the deck."""

import contextlib
import io
import json
import math
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import bridges_survey as survey
from bridges_survey import across_offsets, despike_profile, reheight_profile, robust_deck_top


def truck_profile():
    """A 1.3% deck sampled every 4.5 m, with a 4 m return on its line (and 1.25 m either side) for 25 m."""
    s = [4.5 * i for i in range(20)]
    road = [14.0 + 0.013 * x for x in s]
    offs = across_offsets(7.8, 7.8)
    truck = [40.0 <= x <= 65.0 for x in s]
    lane = [r + (4.0 if t else 0.0) for r, t in zip(road, truck)]
    across = [[r + (4.0 if t and abs(o) <= 1.3 else 0.0) + 0.02 * ((k % 3) - 1) for k, o in enumerate(offs)] for r, t in zip(road, truck)]
    return s, road, lane, across


class DeckHeightRule(unittest.TestCase):
    def test_sparse_split_has_no_deck_top(self):
        self.assertIsNone(robust_deck_top(10.0, [14.0], [1.25]))

    def test_supported_crest_survives_the_along_track_filter(self):
        road = [10.0, 10.6, 10.0]
        across = [[y] * 4 for y in road]
        self.assertEqual(reheight_profile([0, 20, 40], road, road, across, across_offs=[[1, -1, 2, -2]] * 3), road)

    def test_offsets_stay_inside_the_deck(self):
        offs = across_offsets(7.8, 3.0)
        self.assertEqual(max(offs), 6.25)
        self.assertEqual(min(offs), -2.5)
        self.assertNotIn(0.0, offs)

    def test_the_line_alone_follows_the_truck(self):
        s, road, lane, _ = truck_profile()
        # The old rule: the deck's height is the top on its own line.
        self.assertGreater(max(l - r for l, r in zip(lane, road)), 3.5)

    def test_across_read_drops_the_truck(self):
        s, road, lane, across = truck_profile()
        tops = [robust_deck_top(l, a) for l, a in zip(lane, across)]
        self.assertLess(max(abs(t - r) for t, r in zip(tops, road)), 0.05)

    def test_a_banked_deck_is_read_on_its_line(self):
        # 3% across: the truck hides the line and the low side next to it, so the median of the rest leans uphill.
        offs = across_offsets(7.8, 7.8)
        across = [10.0 + 0.03 * o + (4.0 if -1.3 <= o <= 0 else 0.0) for o in offs]
        self.assertGreater(robust_deck_top(14.0, across) - 10.0, 0.03)
        self.assertLess(abs(robust_deck_top(14.0, across, offs) - 10.0), 0.005)

    def test_reheight_lowers_a_lifted_deck_to_the_road(self):
        s, road, lane, across = truck_profile()
        # The surveyed deck climbed up to 1.45 m to meet the truck.
        old = [r + (1.45 if 40.0 <= x <= 65.0 else 0.35 if 30.0 <= x <= 75.0 else 0.0) for x, r in zip(s, road)]
        new = reheight_profile(s, old, lane, across, across_offs=[across_offsets(7.8, 7.8)] * len(s))
        self.assertLess(max(abs(n - r) for n, r in zip(new, road)), 0.05)
        # The line alone: the along-track check cannot take out a 25 m truck, and the deck stays up.
        before = reheight_profile(s, old, lane, [[] for _ in s])
        self.assertGreater(max(abs(n - r) for n, r in zip(before, road)), 0.5)

    def test_reheight_never_raises_and_ignores_small_or_huge_drops(self):
        s = [4.5 * i for i in range(10)]
        old = [10.0] * 10
        lane = [12.0, 9.9, 9.9, 10.0, 10.0, 10.0, 10.0, 10.0, 6.0, 10.0]
        new = reheight_profile(s, old, lane, [[] for _ in s])
        self.assertEqual(new, old)

    def test_despike_takes_a_wide_bump_out_along_the_deck(self):
        s = [4.5 * i for i in range(10)]
        tops = [10.0 + 0.02 * x for x in s]
        tops[5] += 2.0
        out = despike_profile(s, tops)
        self.assertAlmostEqual(out[5], 10.0 + 0.02 * s[5], places=6)
        self.assertEqual(out[:5], tops[:5])


class SurveyOutput(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        path = Path(survey.__file__).parent.parent / "sf" / "bridges-survey.json.br"
        cls.spans = json.loads(survey._brotli(path.read_bytes(), decompress=True))["spans"]

    def assert_grades(self, span):
        for i, (a, b) in enumerate(zip(span["v"], span["v"][1:])):
            self.assertLessEqual(abs(b[2] - a[2]) / 4, 0.11 * math.dist(a[:2], b[:2]),
                                 f"way {span['wid']} segment {i}")

    def test_short_descent_and_two_long_grades(self):
        for wid in ("1034687990", "23874736"):
            with self.subTest(wid=wid):
                self.assert_grades(next(sp for sp in self.spans if sp["wid"] == wid))

    def test_all_motorway_grades_in_the_packed_survey(self):
        for sp in self.spans:
            if sp["hw"] in ("motorway", "motorway_link"):
                self.assert_grades(sp)

    def test_grade_repair_keeps_the_open_merge_together(self):
        # On the approach to their shared run these vertex centres are less than half a metre apart.
        a, b = [next(sp for sp in self.spans if sp["wid"] == wid) for wid in ("661905443", "661905445")]
        self.assertLess(math.dist(a["v"][12][:2], b["v"][10][:2]), 5)
        self.assertLessEqual(abs(a["v"][12][2] - b["v"][10][2]), 2)

    def run_reheight(self, ways, rows, wid):
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp) / "survey.br"
            raw = json.dumps({"spans": ways, "piers": []}, separators=(",", ":")).encode()
            out.write_bytes(survey._brotli(raw))
            with patch("sys.argv", ["survey", "--reheight", "--wids", wid, "--out", str(out),
                                    "--inputs", tmp, "--hold-fixed", ""]), \
                    patch.object(survey, "sample_deck_top", side_effect=rows), contextlib.redirect_stdout(io.StringIO()):
                survey.main()
            return json.loads(survey._brotli(out.read_bytes(), decompress=True))["spans"]

    def test_limit_drops_in_both_directions_after_rounding(self):
        # Rounded segment lengths and proposed changes from the three regressions, in packed units.
        for wid, length, rise, drops in [("1034687990", 29, -5, (0, 46)),
                                         ("23874736", 176, 57, (57, 0)),
                                         ("23874736", 176, -47, (0, 51))]:
            with self.subTest(wid=wid, rise=rise):
                v = [[0, 0, 400, 40, 40, 0], [length, 0, 400 + rise, 40, 40, 0]]
                way = {"wid": wid, "hw": "motorway", "v": v, "thick": 12, "layer": 1}
                rows = [(None, (p[2] - drop) / 40, []) for p, drop in zip(v, drops)]
                updated, = self.run_reheight([way], rows, wid)
                self.assert_grades(updated)
                for p, q, drop in zip(v, updated["v"], drops):
                    self.assertTrue(0 <= p[2] - q[2] <= drop)

    def test_impossible_grade_cannot_force_a_pinned_joint_down(self):
        joint = [0, 0, 400, 40, 40, 0]
        road = {"wid": "1", "hw": "motorway", "layer": 1, "thick": 12,
                "v": [joint, [30, 0, 370, 40, 40, 0]]}
        neighbour = {**road, "wid": "2", "v": [joint, [0, 30, 400, 40, 40, 0]]}
        with self.assertRaisesRegex(ValueError, "pinned joint"):
            self.run_reheight([road, neighbour], [(None, None, [])] * 2, "1")

    def test_targeted_run_pins_a_joint_to_the_unselected_way(self):
        ways = [next(sp for sp in self.spans if sp["wid"] == wid) for wid in ("24548324", "8915027")]
        self.assertEqual(ways[0]["v"][0][:3], ways[1]["v"][0][:3])
        # A uniform 1.925 m drop would take the selected side of the joint with it.
        rows = [(None, p[2] / 40 - 1.925, []) for p in ways[0]["v"]]
        selected, other = self.run_reheight(ways, rows, "24548324")
        self.assertEqual(other, ways[1])
        self.assertEqual(selected["v"][0][2], other["v"][0][2])
        self.assertLess(selected["v"][-1][2], ways[0]["v"][-1][2])

    def test_refuse_nonfinite_survey_before_writing(self):
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp) / "survey.br"
            original = survey._brotli(b'{"spans":[],"piers":[[0,0,NaN]]}')
            out.write_bytes(original)
            with patch("sys.argv", ["survey", "--reheight", "--out", str(out), "--hold-fixed", ""]), \
                    contextlib.redirect_stdout(io.StringIO()), self.assertRaises(ValueError):
                survey.main()
            self.assertEqual(out.read_bytes(), original)

    def test_missing_tags_give_a_working_scratch_build_command(self):
        with tempfile.TemporaryDirectory() as tmp, patch("sys.argv", ["survey", "--graphs", tmp, "--heroes", ""]), \
                contextlib.redirect_stdout(io.StringIO()), self.assertRaises(SystemExit) as error:
            survey.main()
        self.assertIn("node engine/sf/build.mjs --fast --out <scratch>", str(error.exception))
        self.assertIn("<scratch>/sf/releases/<id>/graph", str(error.exception))


if __name__ == "__main__":
    unittest.main()
