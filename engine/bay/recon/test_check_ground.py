import unittest

import numpy as np

import check_ground


class Buried(unittest.TestCase):
    ground = np.array([[x / 10, 21.9, z / 10] for x in range(40) for z in range(1, 8)])
    points = np.c_[np.arange(.05, 3, .1), np.full(30, .15)]
    normals = np.tile([0., 1.], (30, 1))

    def found(self, drawn, foot, ground=None):
        return check_ground.feet('X', foot, self.points, self.normals, np.full(30, drawn),
                                 self.ground if ground is None else ground)

    def test_a_step_and_a_sill_are_not_burial_and_more_is(self):
        self.assertEqual(self.found(20.9, 20.4), 0)
        self.assertEqual(self.found(22.0, 20.55), 1)

    def test_a_stretch_narrower_than_a_door_is_left_alone(self):
        self.assertEqual(check_ground.stretches(np.r_[[True] * 5, [False] * 3, [True] * 6]), [(8, 14)])

    def test_the_lidar_is_read_only_before_the_wall(self):
        behind = self.ground * [1, 1, -1]
        self.assertTrue(np.isnan(check_ground.seen(self.points, self.normals, behind)).all())
        np.testing.assert_allclose(check_ground.seen(self.points, self.normals, self.ground), 21.9)


if __name__ == '__main__':
    unittest.main()
