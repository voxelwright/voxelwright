"""The deck height rule (#2265): a vehicle on a deck's line must not lift the deck."""

import unittest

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


if __name__ == "__main__":
    unittest.main()
