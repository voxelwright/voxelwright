"""Small synthetic streets, including the failed approach to a shop on a slope."""
import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

import numpy as np

import beside
import check_ground
from learn.answer_cells import K
import pavement
import solid


class Pavement(unittest.TestCase):
    def test_survey_to_city_moves_camera_and_all_absolute_heights_once(self):
        shot = {'centre': [3, 2.5, 4], 'pitch': 1}
        self.assertEqual(beside.packed(shot), {'centre': [3, 1.5, 4], 'pitch': 1})
        self.assertEqual(shot['centre'], [3, 2.5, 4])
        data = dict(base=2, levels=[2, 26], walls=[[1, 2, 3, 4, 2, 26]], doorways=[[1, 2, 3, 21]],
                    supports=[[1, 5, 2, 9]], guessed=[[1, 2, 3, 4, 5, 6]], runs=[1, 2, 3, 4, 5, 2, 3, 4, 5, 6])
        self.assertEqual(solid.in_game(data, beside.bake.SEA),
                         dict(base=-8, levels=[-8, 16], walls=[[1, 2, 3, 4, -8, 16]], doorways=[[1, 2, -7, 11]],
                              supports=[[1, -5, 2, 9]], guessed=[[1, 2, -7, -6, 5, 6]],
                              runs=[1, 2, -7, 4, 5, 2, 3, -6, 5, 6]))

    def test_only_yard_and_grass_on_the_inner_walk_are_paved(self):
        offset = 64 + 2 * (6**2 + 10**2)
        blob = bytearray(offset + 100 + 16)
        header = np.frombuffer(blob, '<i4', 16)
        header[0], header[4], header[5], header[8], header[9] = 0x31594142, 10, 6, 5, 10
        cover = np.frombuffer(blob, 'u1', 100, offset).reshape(10, 10)
        cover[:] = 6
        cover[4, 3:6] = [2 | 8, 3, 1 | 32]
        cover[7, :] = 0
        profile = (np.array([0., 0.]), np.array([1., 0.]), np.array([0., 1.]),
                   np.array([0., 3.]), np.array([3.5, 3.5]), 1.)
        expected = cover.copy()
        expected[1:5, :7] = 1
        expected[4, 3:6] = [1 | 8, 3, 1 | 32]
        before = bytes(blob)
        pavement.pave(blob, [profile])
        np.testing.assert_array_equal(cover, expected)
        self.assertEqual(blob[:offset], before[:offset])
        self.assertEqual(blob[-16:], before[-16:])

    def test_gate_refuses_a_terrain_or_road_change_in_the_installed_tile(self):
        offset = 64 + 2 * (6**2 + 10**2)
        blob = bytearray(offset + 200)
        header = np.frombuffer(blob, '<i4', 16)
        header[5], header[9] = 6, 10
        blob[offset] = 6

        def install(dist, revision):
            sf = dist / 'sf'
            sf.mkdir(parents=True)
            (sf / 'current.json').write_text(json.dumps(dict(manifest='map.json')))
            tile = dict(path='0_0.bay', sha256=revision)
            (sf / 'map.json').write_text(json.dumps(dict(levels=[dict(tiles={'0_0': tile})])))
            (sf / '0_0.bay').write_bytes(blob)

        with TemporaryDirectory() as folder:
            before, after = Path(folder) / 'before', Path(folder) / 'after'
            install(before, 'one')
            blob[offset] = 1  # yard to pavement
            install(after, 'two')
            check_ground.check_tiles(before, after)
            blob[offset + 1] = 1  # asphalt to pavement
            tile = after / 'sf/0_0.bay'
            tile.write_bytes(blob)
            with self.assertRaisesRegex(ValueError, 'road'):
                check_ground.check_tiles(before, after)
            blob[offset + 1] = 0
            blob[64] = 1
            tile.write_bytes(blob)
            with self.assertRaisesRegex(ValueError, 'terrain'):
                check_ground.check_tiles(before, after)

    def test_foot_is_measured_on_the_pack_and_excludes_plain_foundation(self):
        front = dict(id='A', origin=[0, 0], along=[1, 0], main=0,
                     masses=[dict(front=[[0, -2], [0, 0], [2, 0], [2, -2]])])
        entry = dict(origin=[0, 0, -10], size=[20, 30, 20], sort=1)
        grade = np.full((20, 20), 3, '<i4')
        kinds = np.zeros((30, 20, 20), '<u2')
        kinds[4:, 9, :] = 9  # plaster
        kinds[4:11, 9, 2] = 7  # a 70 cm footing
        answer = np.full((30, 60), K['wall'])
        with TemporaryDirectory() as folder:
            (Path(folder) / '1.cells').write_bytes(grade.tobytes() + kinds.tobytes())
            _, foot, threshold, trimmed = check_ground.contacts(front, entry, Path(folder), answer)
        self.assertEqual(trimmed, 0)
        self.assertEqual(foot.tolist(), [4, 4, 11] + [4] * 17)
        self.assertFalse(threshold.any())

    def test_corner_leaf_uses_the_cells_on_the_street_side(self):
        front = dict(origin=[0, 0], along=[1, 0], main=0,
                     masses=[dict(front=[[0, -2], [0, 0], [4, 0], [4, -2]])])
        kind = np.zeros((50, 80), np.uint8)
        kind[-21:, 4:34] = K['door']  # most pixels lie on the return
        kind[-21:, 61:] = K['door']  # party wall
        kind[:16, 40:48] = K['door']  # storey above
        kind[-2:, 40:48] = K['door']  # isolated speck
        answer = dict(kind=kind, out=np.full_like(kind, -4, dtype=np.int8), colour=np.zeros((*kind.shape, 3)))
        [(point, normal, tint, reach)] = pavement.entrances(front, answer)
        np.testing.assert_allclose(point, [7, -4])
        self.assertEqual(tint & 15, 10)
        path = pavement.passage(point, normal, reach)
        self.assertEqual(path.shape, (6, 19, 2))
        np.testing.assert_array_equal(path[:, 1, 1], -5)
        np.testing.assert_array_equal(path[:, -1, 1], 12)

    def test_both_facings_and_diagonal_passages_end_at_the_plane(self):
        point = np.array([45.3, 20.7])
        for normal in ([1., 0.], [-1., 0.], [0., -1.], [.8, .6], [-.6, -.8]):
            path = pavement.passage(point, normal, 13)
            distance = (path + .5 - point) @ normal
            self.assertTrue((distance[:, 1] <= 1e-9).all())
            self.assertTrue((distance[:, 2] > 0).all())
            self.assertTrue((distance[:, -1] >= 12).all())

    def test_sill_and_head_clearance_on_a_slope(self):
        area = np.zeros((6, 13, 25), np.int32)
        area[:, :, :5] = [20, 80, 1, 7, 7]
        area[:, 0, 5:] = 10
        area[0, 5:, :2] = [22, 88]
        self.assertEqual(check_ground.clearance(area), (0, 0, 0, 0))
        area[1, 6, 24] = 9  # 1.9 m here, but only 1.7 above the highest foot
        self.assertEqual(check_ground.clearance(area), (0, 1, 0, 0))
        area[1, 6, 24] = 0
        area[:, 0, 5:8] = 9
        self.assertEqual(check_ground.clearance(area), (30, 0, 0, 0))
        area[2, 0, 5:] = 0
        self.assertEqual(check_ground.clearance(area), (30, 0, 1, 0))
        area[1, 3, 4] = 0
        self.assertEqual(check_ground.clearance(area), (30, 0, 1, 1))
        with self.assertRaisesRegex(ValueError, 'incomplete'):
            check_ground.clearance(area[:5])
