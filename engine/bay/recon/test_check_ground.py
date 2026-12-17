import unittest

import numpy as np

import check_ground


class Buried(unittest.TestCase):
    ground = np.array([[x / 10, 21.9, z / 10] for x in range(40) for z in range(1, 8)])
    points = np.c_[np.arange(.05, 3, .1), np.full(30, .15)]
    normals = np.tile([0., 1.], (30, 1))

    def found(self, drawn, foot, columns=None):
        columns = np.arange(30) if columns is None else columns
        wall = self.points, self.normals, columns, np.broadcast_to(foot, 30)
        return check_ground.feet('X', wall, np.broadcast_to(drawn, 30), (self.ground, self.ground))

    def test_a_step_and_a_sill_are_not_burial_and_more_is(self):
        self.assertEqual(self.found(20.9, 20.4), 0)
        self.assertEqual(self.found(22.0, 20.55), 1)

    def test_a_climbing_street_under_a_front_that_climbs_with_it_is_not_burial(self):
        climb = np.linspace(20.4, 22.4, 30)
        self.assertEqual(self.found(climb + .2, climb), 0)
        self.assertEqual(self.found(climb + .2, 20.4), 1)

    def test_a_stretch_narrower_than_a_door_or_across_a_gap_is_left_alone(self):
        down = np.r_[[True] * 5, [False] * 3, [True] * 6]
        self.assertEqual(check_ground.stretches(down, np.arange(14)), [(8, 14)])
        self.assertEqual(check_ground.stretches(np.full(8, True), np.r_[0:4, 9:13]), [])

    def test_a_column_starts_at_its_lowest_cell_of_this_building(self):
        front = {'origin': [0, 0], 'along': [1, 0], 'main': 0,
                 'masses': [{'front': [[0, 0], [1, 0]], 'y': [20, 23]}]}
        answer = np.full((30, 10), check_ground.K['wall'])
        answer[-8:, :3] = check_ground.K['not the building']
        answer[:, 9] = check_ground.K['not the building']
        _, _, columns, foot = check_ground.faces(front, answer)
        np.testing.assert_array_equal(columns, np.arange(9))
        np.testing.assert_allclose(foot, [20.8] * 3 + [20] * 6)

    def test_the_lidar_is_read_only_before_the_wall(self):
        behind = self.ground * [1, 1, -1]
        self.assertTrue(np.isnan(check_ground.seen(self.points, self.normals, behind)).all())
        np.testing.assert_allclose(check_ground.seen(self.points, self.normals, self.ground), 21.9)


if __name__ == '__main__':
    unittest.main()
