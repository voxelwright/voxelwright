import json
import pathlib
import tempfile
import unittest

import cv2
import numpy as np

import beside
import world


def front(rng, size, shift=(0, 0), invert=False):
    """Windows on a wall, drawn `shift` pixels across and down."""
    im = np.full((size, size, 3), 150, np.uint8)
    for y in range(60, size - 100, 130):
        for x in range(50, size - 90, 110):
            w, h = rng.integers(40, 70), rng.integers(60, 95)
            p = np.array([x + shift[0], y + shift[1]])
            cv2.rectangle(im, p.tolist(), (p + [w, h]).tolist(), (235, 235, 235), 8)
            cv2.rectangle(im, (p + 8).tolist(), (p + [w - 8, h - 8]).tolist(), (60, 50, 40), -1)
    return 255 - im if invert else im


def written(shift, seed=1, other=None, invert=False, bare=False):
    out, size, f, far = pathlib.Path(tempfile.mkdtemp()), 900, 600., 10.
    (out / 'game').mkdir()
    game = np.full((size, size, 3), 150, np.uint8) if bare else front(np.random.default_rng(seed), size)
    cv2.imwrite(str(out / 'game/a.png'), game)
    cv2.imwrite(str(out / 'a.photo.png'), front(np.random.default_rng(other or seed), size, shift, invert))
    np.full((size, size), far * 10, np.uint16).tofile(out / 'game/a.depth')
    np.tile(np.array([5, 5, 5, 8], np.int32), (size, size, 1)).tofile(out / 'game/a.cells.bin')
    (out / 'shots.json').write_text(json.dumps([{'name': 'a', 'w': size, 'h': size, 'f': f}]))
    return beside.score(out, np.array([0, 0, 0, 10, 10, 10]))


class Beside(unittest.TestCase):
    def test_a_front_in_its_place_agrees(self):
        s = written((0, 0))
        self.assertGreater(s['agree'], .9)

    def test_light_and_colour_do_not_matter(self):
        self.assertGreater(written((0, 0), invert=True)['agree'], .9)

    def test_a_front_30_cm_low_does_not_agree_and_says_so(self):
        s = written((0, 18))       # 18 px at 60 px a metre
        self.assertLess(s['agree'], .1)
        self.assertAlmostEqual(s['shared_up_cm'], -30, delta=3)
        self.assertAlmostEqual(s['shared_across_cm'], 0, delta=3)
        self.assertGreater(s['share'], .6)

    def test_a_bare_wall_finds_nothing(self):
        self.assertEqual(written((0, 0), bare=True)['found'], 0)
        self.assertGreater(written((0, 0))['found'], .9)

    def test_paint_counts_and_light_does_not(self):
        table = np.clip(beside.bake.palette(), 0, 1).astype(np.float32) ** 2.2
        rng, n = np.random.default_rng(3), 480
        paint = np.repeat(np.repeat(rng.choice([4, 20, 106, 60], (6, 6)), 80, 0), 80, 1)
        hit = np.zeros((n, n, 4), np.int32)
        hit[..., 3] = 9 | paint << 8
        def photo(index, sun):
            return np.clip((table[index] * sun) ** (1 / 2.2) * 255, 1, 255).astype(np.uint8)[..., ::-1]
        mine = np.ones((n, n), bool)
        self.assertLess(beside.tints(photo(paint, .5), hit, mine, table)[0], 2)
        self.assertGreater(beside.tints(photo(paint, .5), hit, mine, table)[1], .95)
        self.assertGreater(beside.tints(photo(np.full_like(paint, 20), .5), hit, mine, table)[0], 10)

    def test_a_level_view_of_a_perspective_photograph_puts_points_where_the_lens_did(self):
        R = np.array([[1., 0, 0], [0, -1, 0], [0, 0, -1]]) @ np.eye(3)       # looks north, upright
        K, k = np.array([[800., 0, 960], [0, 800, 540], [0, 0, 1]]), [-.16, .02, 0, 0, 0]
        c = {'centre': [0, 2, 0], 'R': R.tolist(), 'K': K.tolist(), 'distortion': k}
        points, photo = np.array([[-3., 4, -12], [2, 1, -10], [4, 5, -15]]), np.zeros((1080, 1920, 3), np.uint8)
        q = (points - c['centre']) @ R.T
        for u, v in cv2.projectPoints(q, np.zeros(3), np.zeros(3), K, np.array(k))[0][:, 0]:
            cv2.circle(photo, (int(round(u)), int(round(v))), 4, (255, 255, 255), -1)
        view = world.View(c['centre'], R, .1, .05, 1000, 1000, 700)
        cut = beside.cut_perspective(view, photo, c)[..., 0]
        for x, y, _ in zip(*view.project(points)):
            near = cut[int(y) - 12:int(y) + 13, int(x) - 12:int(x) + 13].astype(float)
            yy, xx = np.mgrid[-12:13, -12:13]
            self.assertLess(np.hypot((near * xx).sum() / near.sum() + int(x) + .5 - x, (near * yy).sum() / near.sum() + int(y) + .5 - y), 1.5)


if __name__ == '__main__':
    unittest.main()
