"""    python engine/bay/recon/mv/test_mv.py      # made-up depth only: no photograph, no lidar, no network"""
import pathlib
import tempfile
import types
import unittest
from unittest import mock

import numpy as np

import volume
import bundle
import fusion
import world

WALL = types.SimpleNamespace(o=np.array([0., 0, 0]), along=np.array([1., 0, 0]), out=np.array([0, 0, 1.]), width=6., height=6.)


def scene(c, d):
    """How far rays go: an upper storey at z = 0, a shop 1.2 m behind it, and a bar 12 cm thick hung 1 m before the wall."""
    t = np.full(d.shape[:-1], np.inf)
    for z, x0, x1, y0, y1 in ((0, 0, 6, 3, 6), (-1.2, 0, 6, 0, 3), (1, 2, 4, 3.5, 3.62)):
        with np.errstate(divide='ignore', invalid='ignore'):
            s = (z + .02 - c[2]) / d[..., 2]
        p = c + s[..., None] * d
        on = (s > 0) & (p[..., 0] >= x0) & (p[..., 0] <= x1) & (p[..., 1] >= y0) & (p[..., 1] <= y1)
        t = np.where(on & (s < t), s, t)
    return np.where(np.isfinite(t), t, np.nan)


def pictures(xs=(0, 1.5, 3, 4.5, 6)):
    axes, f, w, h = np.array([[1., 0, 0], [0, -1, 0], [0, 0, -1]]), 300., 520, 360
    u, v = np.meshgrid((np.arange(w) + .5 - w / 2) / f, (np.arange(h) + .5 - h / 2) / f)
    rays = np.stack([u, v, np.ones_like(u)], -1) @ axes
    got = []
    for k, x in enumerate(xs):
        c = np.array([x, 3., 8.])
        got.append(fusion.Picture((str(k),), c, axes, f, w / 2, h / 2, scene(c, rays), np.full((h, w, 3), 128, np.uint8), f))
    return got


class Volume(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.v = fusion.build(WALL, pictures(), np.array([[3., 5., .02], [3., 5.55, 2.5]]))
        cls.full = set(map(tuple, cls.v['cell']))

    def test_storeys_stay_at_their_own_depths(self):
        up, down = (self.v['at'][(self.v['cell'][:, 1] >= a) & (self.v['cell'][:, 1] < b) & (self.v['cell'][:, 2] < 8) & (self.v['state'] == 1)][:, 2] for a, b in ((40, 58), (4, 24)))
        np.testing.assert_allclose([np.median(up), np.median(down)], [.02, -1.18], atol=.01)
        self.assertLess(abs(up - .02).max(), .05)
        self.assertLess(abs(down + 1.18).max(), .05)

    def test_a_thin_bar_before_the_wall_survives(self):
        bar = [c for c in self.full if c[2] == 10 and 35 <= c[1] <= 36]
        self.assertGreater(len({c[0] for c in bar}), 17)

    def test_air_and_unknown_are_not_the_same(self):
        empty = set(map(tuple, self.v['empty']))
        self.assertIn((30, 20, 15), empty)                 # between the cameras and the shop
        behind = (30, 50, -15)
        self.assertNotIn(behind, empty)
        self.assertNotIn(behind, self.full)
        self.assertFalse(empty & self.full)

    def test_a_return_no_photograph_agrees_with_is_marked(self):
        k = np.flatnonzero((self.v['cell'] == (30, 55, 25)).all(1))
        self.assertEqual(self.v['state'][k].tolist(), [volume.STATE['lidar']])

    def test_two_cameras_are_not_enough(self):
        v = fusion.build(WALL, pictures((1, 4)), np.zeros((0, 3)))
        self.assertEqual(len(v['cell']), 0)

    def test_it_reads_back(self):
        with tempfile.TemporaryDirectory() as d:
            volume.save(pathlib.Path(d) / 'a.npz', self.v)
            back = volume.load(pathlib.Path(d) / 'a.npz')
        for k, v in self.v.items():
            np.testing.assert_array_equal(back[k], v)


class Cameras(unittest.TestCase):
    def test_the_solve_turns_as_the_rest_does(self):
        r = np.random.default_rng(3).normal(0, .01, (4, 3))
        np.testing.assert_allclose(bundle.turn(r), [world.rotation(k) for k in r], atol=1e-12)


class Shifts(unittest.TestCase):
    def test_the_kept_form_reads_as_the_written_one(self):
        v = np.array([[-1.5, 0, 1820.2]], np.float32)
        with tempfile.TemporaryDirectory() as d:
            np.savez(f'{d}/a.npz', shift=v)
            np.savez(f'{d}/b.npz', shift=np.rint((v + 16) * 32).astype(np.uint16))
            np.testing.assert_array_equal(fusion.shifts(f'{d}/a.npz'), v)
            np.testing.assert_allclose(fusion.shifts(f'{d}/b.npz'), v, atol=1 / 64)


class Reserved(unittest.TestCase):
    def test_a_reserved_photograph_is_not_opened(self):
        with mock.patch.object(volume, 'reserved', lambda: frozenset({'123'})):
            for bad in ('orig/123.jpg', 'pair/2all-5-123-L.jpg'):
                with self.assertRaises(PermissionError):
                    volume.photograph(pathlib.Path(bad))
            with self.assertRaises(PermissionError):
                volume.allowed(['5', '123'])
            self.assertEqual(volume.allowed(['5']), ['5'])


if __name__ == '__main__':
    unittest.main()
