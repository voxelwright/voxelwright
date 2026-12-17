import unittest
from unittest.mock import patch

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
        self.assertEqual(self.found(21.0, 20.4), 1)
        self.assertEqual(self.found(22.0, 20.55), 1)

    def test_one_floating_column_counts_beyond_a_single_step(self):
        wall = self.points, self.normals, np.arange(30), np.full(30, 21.)
        drawn = np.full(30, 20.8)
        self.assertEqual(check_ground.floating('X', wall, drawn), 0)
        drawn[5] -= .025
        self.assertEqual(check_ground.floating('X', wall, drawn), 1)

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


class Survey(unittest.TestCase):
    def test_a_missed_door_still_counts_and_a_leaf_counts_once(self):
        door = dict(kind='door', face=0, a=[.5, 1.5])
        survey = dict(origin=[0, 0], along=[1, 0], front=[[0, 0], [5, 0]],
                      marks=[door, door, dict(door, a=[2, 3])])
        self.assertEqual(list(check_ground.surveyed(survey, [])), [None, None, None])
        self.assertEqual(list(check_ground.surveyed(survey, [[10, -5], [24, -8]])), [0, None, 1])

    def test_raised_door_is_walked_from_the_sidewalk_across_the_yard(self):
        front = dict(masses=[{}, {'front': [[0, 0], [5, 0]]}])
        profile = np.zeros(2), np.array([1, 0]), np.array([0, 1]), [0, 5], [7, 7], -4
        door = np.array([15, 0]), np.array([0, 1]), 10, 13

        def installed(dist, points):
            return np.c_[points[:, 1] < 65, np.zeros(len(points))]

        with patch('pavement.profile', return_value=profile), patch('pavement.entrances', return_value=[door]), \
                patch('pavement.probe', side_effect=installed):
            path, = check_ground.raised_paths(front, 1, {}, 'game')
        self.assertEqual(path.shape[0], 6)
        self.assertEqual(path[0, -1, 1], 64)
        self.assertLess(path[0, 0, 1], 0)

    def test_walk_uses_the_installed_height_across_both_leaf_courses(self):
        area = np.zeros((6, 15, 25), int)
        area[:, :, :5] = [150, 600, 1, 7, 7]
        area[:, :2, 5:23] = 10
        self.assertEqual(check_ground.through(area), (0, 0, 0, 0))
        area[:, 0, 0] += 3
        self.assertEqual(check_ground.through(area)[0], 30)
        area[:, 0, 0] -= 3
        area[2, 0, 6:] = 0
        self.assertEqual(check_ground.through(area)[2], 1)
        area[:, 8:, 0] -= 4
        self.assertEqual(check_ground.through(area)[1], 1)


if __name__ == '__main__':
    unittest.main()
