"""Synthetic controls for the extra cameras. No street pictures needed."""
import json
import tempfile
import unittest
from pathlib import Path

import cv2
import numpy as np

from more_masks import allowed, wires
from more_settle import accepted, check, consistent, monotone, offset, project, references, sensitivity, tangent


def camera():
    return dict(centre=[0., 0., 0.], R=np.eye(3).tolist(), kind='perspective',
                K=[[1000., 0., 959.5], [0., 1000., 539.5], [0., 0., 1.]],
                distortion=[-.25, .06, 0., 0., 0.])


class Tests(unittest.TestCase):
    def test_positive_list(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            data = [dict(id=i, camera_type='perspective') for i in ('1', '2', '../3', '4')]
            (root/'images.json').write_text(json.dumps(data))
            with self.assertRaises(FileNotFoundError):
                allowed(root)
            (root/'reserved.json').write_text(json.dumps(dict(reserved=['2'], shots={'test': [4]})))
            self.assertEqual(list(allowed(root)), ['1'])

    def test_sky_line(self):
        gray = np.full((300, 300), 200, np.uint8)
        cv2.line(gray, (10, 10), (290, 290), 5, 2)
        sky = np.indices(gray.shape)[0] < 75
        self.assertEqual(wires(gray, sky)[160, 160], 255)
        self.assertFalse(wires(gray, ~np.ones_like(sky)).any())

    def test_forward_and_tangent(self):
        pose = camera()
        p = np.array([[1., 2., 14.], [15., -2., 10.]])
        normal = np.array([[.2, .5, 1.], [1., .1, .2]])
        uv, _ = project(pose, p)
        expected = cv2.projectPoints(p, np.zeros(3), np.zeros(3),
                                     np.array(pose['K']), np.array(pose['distortion']))[0]
        np.testing.assert_allclose(uv, expected.reshape(-1, 2))
        dp = tangent(pose, p, normal)
        np.testing.assert_allclose((dp*normal[:, None]).sum(2), 0., atol=1e-12)
        for k in range(2):
            moved = project(pose, p+dp[:, k]*.001)[0]
            np.testing.assert_allclose((moved-uv)*1000, np.tile(np.eye(2)[k], (2, 1)), atol=1e-5)

    def test_no_fold(self):
        pose = dict(camera(), distortion=[.01, -.05, 0., 0., 0.])
        p = np.array([[0., 0., 5.], [10., 0., 5.], [0., 0., -3.]])
        uv, z = project(pose, p)
        self.assertTrue(np.all((uv[1] >= 0) & (uv[1] < [1920, 1080])))
        np.testing.assert_array_equal(monotone(pose, p, z), [True, False, False])

    def test_no_second_branch(self):
        pose = dict(camera(), distortion=[-1., .2, 0., 0., 0.])
        # The radial derivative is positive again out at r=2, after crossing zero twice.
        p = np.array([[.5, 0., 1.], [1., 0., 1.], [2., 0., 1.]])
        np.testing.assert_array_equal(monotone(pose, p, p[:, 2]), [True, False, False])

    def test_ambiguous(self):
        a = np.random.default_rng(11).integers(0, 256, (63, 63), dtype=np.uint8)
        b = a[7:26, 9:28].copy()
        np.testing.assert_allclose(offset(a, b)[0], [-13., -15.], atol=.05)
        a[35:54, 35:54] = b
        self.assertIsNone(offset(a, b))

    def test_two_views(self):
        rows = np.array([[1., 2., 3., 44., 88., .9, 1, 4], [1., 2., 3., 45., 88., .9, 1, 5]])
        self.assertEqual(len(consistent(camera(), rows[:1])), 0)
        self.assertEqual(consistent(camera(), rows)[0, 3], 44.5)
        rows[1, 3] += 4
        self.assertEqual(len(consistent(camera(), rows)), 0)

    def test_repeat_is_not_a_second_camera(self):
        rows = np.array([[1., 2., 3., 44.+j*.1, 88., .9, 1, j] for j in range(3)])
        self.assertEqual(len(consistent(camera(), rows, triple=True)), 1)
        rows[1, 7] = rows[0, 7]
        self.assertEqual(len(consistent(camera(), rows, triple=True)), 0)
        self.assertEqual(len(consistent(camera(), rows[:2])), 0)

    def test_view_across_road(self):
        centre = np.array([10., 0., 0.])
        p = np.tile([0., 0., 20.], (8, 1))
        # The first reference is nearer the camera, the second looks along the same ray.
        c = np.array([[5., 0., 0.], [5., 0., 10.]])
        self.assertEqual(next(references(p, centre, c, False))[0], 0)
        self.assertEqual(next(references(p, centre, c, True, 1))[0], 1)

    def test_far_plane_does_not_constrain_centre(self):
        # A distant, nearly flat wall can give a small pixel residual even with the wrong focal length and range.
        rng = np.random.default_rng(7)
        p = rng.uniform([-9, -6, 34.9], [9, 6, 35.1], (80, 3))
        self.assertGreater(sensitivity(camera(), p, 2), 20)
        p[:, 2] = rng.uniform(10, 35, len(p))
        self.assertLess(sensitivity(camera(), p, 2), 20)

    def test_settle_and_independent_check(self):
        rng = np.random.default_rng(1867)
        p = rng.uniform([-7, -4, 10], [7, 4, 28], (400, 3))
        pose = camera()
        xy = project(pose, p)[0]
        a = np.c_[p, xy, np.ones((len(p), 3))]
        b = a.copy()
        b[:, -1] += 1
        before = dict(pose, centre=[.08, -.03, .02])
        result = check(before, np.vstack([a, b]))
        self.assertTrue(accepted(result))
        self.assertLess(result['sigma_cm'], .5)
        self.assertGreater(result['raw_cm'], 7)
        test = np.floor(p).astype(int) @ [13, 7, 17] % 3 == 0
        a[test, 3] += 15
        b[test, 3] += 15
        bad = check(before, np.vstack([a, b]))
        self.assertFalse(accepted(bad))
        np.testing.assert_allclose(bad['centre'], result['centre'])


if __name__ == '__main__':
    unittest.main()
