import unittest

import numpy as np
import shapely
from shapely.geometry import LineString

from street_width import FINE, beside, past


def ground(kerb=None, tilt=0.0, bus=None):
    """Heights across one side, in cm: a road falling 2 cm a metre to its gutter, the kerb, a tilt across, a bus."""
    high = -0.2 * np.minimum(FINE, kerb or 999) + tilt * FINE
    if kerb:
        high = high + 15 * (FINE >= kerb)
    if bus:
        high = high + 310 * ((FINE >= bus[0]) & (FINE < bus[1]))
    return high


class BikePaths(unittest.TestCase):
    def reach(self, high):
        return past(np.array([high]), np.array([90.0]), np.array([15]))[0]

    def test_a_road_reaches_the_kerb_behind_a_bike_path(self):
        self.assertEqual(self.reach(ground(kerb=115)), 115)
        self.assertEqual(self.reach(ground(kerb=115, bus=(60, 80))), 115)
        self.assertEqual(self.reach(ground(kerb=115, tilt=0.8)), 115)

    def test_without_a_kerb_near_it_the_path_itself_is_the_edge(self):
        self.assertEqual(self.reach(ground()), 105)

    def test_a_path_up_a_kerb_is_not_road(self):
        self.assertEqual(self.reach(ground(kerb=70)), 0)

    def test_only_the_side_the_path_is_on_grows(self):
        mid = np.array([[0.0, 0.0], [0.0, 50.0]])
        bikes = shapely.STRtree([LineString([(90, -200), (90, 200)])]), [15]
        high = np.array([ground(), ground()])
        self.assertEqual(beside(mid, np.array([[1.0, 0.0]] * 2), high, bikes).tolist(), [105, 105])
        self.assertEqual(beside(mid, np.array([[-1.0, 0.0]] * 2), high, bikes).tolist(), [0, 0])
        self.assertEqual(beside(mid, np.array([[1.0, 0.0]] * 2), high, (shapely.STRtree([]), [])).tolist(), [0, 0])


if __name__ == "__main__":
    unittest.main()
