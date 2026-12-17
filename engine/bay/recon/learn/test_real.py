"""Real sheets: a label moves with its outline, the survey lands on the right face, and the hand reader's marks land where labels do."""
import json
import pathlib
import tempfile
from unittest.mock import patch
import sys
import unittest

import numpy as np

HERE = pathlib.Path(__file__).resolve().parent
sys.path[:0] = [str(HERE), str(HERE.parent)]
import parsed_answer  # noqa: E402
import real  # noqa: E402
from sheets import ANSWER, KINDS, load, wrong  # noqa: E402

# a wall 4 m long with a bay 1 m deep in its middle, seen from +z: origin 0, running along x
FRONT = [[0, 0], [1, 0], [1, 1], [3, 1], [3, 0], [4, 0]]
SPEC = {'origin': [100., 200.], 'along': [1, 0], 'masses': [{'y': [10., 13.], 'front': FRONT, 'wall': 'wall'}],
        'colours': {'wall': [9, 2], 'sash': [10, 14], 'glass': [11, 242], 'trim': [9, 1]}, 'marks': []}


class Real(unittest.TestCase):
    def test_carry_past_the_end(self):
        label = {'shapes': [{'kind': 'trim', 'box': [4.2, 0, 5, 1]}, {'kind': 'wall', 'box': [-.1, 0, 4.1, 1]}]}
        got = real.carry(label, [0, 2, 4], [0, 3, 4])
        np.testing.assert_allclose([s['box'] for s in got['shapes']], [s['box'] for s in label['shapes']])

    def test_carry(self):
        label = {'shapes': [{'box': [1., 0, 2., 1]}, {'poly': [[0., 0], [4., 0], [3., 1]]}]}
        got = real.carry(label, [0, 2, 4], [0, 3, 4])
        self.assertEqual(got['shapes'][0]['box'], [1.5, 0, 3., 1])
        self.assertEqual([p[0] for p in got['shapes'][1]['poly']], [0, 4, 3.5])
        self.assertEqual(label['shapes'][0]['box'], [1., 0, 2., 1])
        with self.assertRaises(ValueError):
            real.carry(label, [0, 2, 4], [0, 4])

    def test_survey(self):
        wall = real.Wall(SPEC, 0, 30, 60)
        self.assertEqual((wall.h, wall.w), (240, 480))
        n, t = wall.n[2], wall.t[2]
        # a return 12 cm out of the bay's front, 0.55 m along it and 1.05 m under the top; one behind the wall by 5 m; one over it
        at = wall.p[2] + .55 * t + .12 * n
        points = np.array([[at[0], 11.95, at[1]], [at[0] - 5 * n[0], 11.95, at[1] - 5 * n[1]], [at[0], 13.5, at[1]]])
        got = real.survey(wall, 30, 60, points)
        self.assertEqual(np.argwhere(np.isfinite(got)).tolist(), [[10, 25]])
        self.assertAlmostEqual(float(got[10, 25]), .12, 2)

    def test_wall_returns(self):
        wall = real.Wall(SPEC, 0, 30, 60)
        # Explicit building, ground, vegetation, wires and noise at the same location.
        codes = [6, 2, 3, 4, 5, 7, 13, 14, 18]
        points = [[100.2, 11, 200]] * len(codes)
        # Unclassified wall alongside an isolated horizontal wire.
        vertical = [[102, y, 201] for y in [10.1, 10.6, 11.1, 11.6]]
        wire = [[x, 12, 202] for x in [101, 101.1, 101.2, 101.3]]
        kept = real.wall_returns(wall, np.array(points + vertical + wire), np.array(codes + [1] * 8))
        np.testing.assert_allclose(kept, [points[0], *vertical])

    def test_dates(self):
        strip = real.unroll.Strip(SPEC, 0)
        cams = {i: (np.array([102., 11., z]),) for i, z in enumerate([207., 208., 220.])}
        self.assertEqual(real.unroll.pick(strip, cams, 2), [0, 1])
        self.assertEqual(real.unroll.pick(strip, cams, 2, {0: 1, 1: 1, 2: 2}), [0, 2])

    def test_without_labels(self):
        with tempfile.TemporaryDirectory() as d, patch.object(real.world, 'ROOT', pathlib.Path(d)):
            root = pathlib.Path(d)
            for folder in ('fronts', 'orig', 'unrolled/A'):
                (root / folder).mkdir(parents=True)
            (root / 'fronts/A.json').write_text(json.dumps(SPEC))
            pose = {'centre': [102., 11., 209.], 'R': np.eye(3).tolist()}
            meta = {'views': ['1', '2'], 'cameras': {'1': dict(pose, centre=[102., 11., 300.]), '2': pose}}
            (root / 'unrolled/A/unrolled.json').write_text(json.dumps(meta))
            drive = {'id': '2', 'sequence': 'second', 'captured_at': 1000}
            (root / 'images.json').write_text(json.dumps([drive]))
            real.cv2.imwrite(str(root / 'orig/2.jpg'), np.full((64, 128, 3), 100, np.uint8))
            with patch.object(real.world, 'lidar', return_value=(np.empty((0, 3)), np.empty(0))), \
                    patch.object(sys, 'argv', ['real.py', 'cut', d, 'A-0', '--unlabelled']):
                real.main()
            got = load(root / 'A-0.npz')
            self.assertFalse(set(got).intersection(ANSWER))
            self.assertEqual(wrong(got, answer=False), [])
            self.assertEqual(got['relief'].shape, (30, 60))
            self.assertEqual((root / 'A-0.views').read_text(), '2')
            self.assertEqual(json.loads((root / 'A-0.drives.json').read_text()), [drive])
            with patch.object(sys, 'argv', ['real.py', 'relief', str(root / 'A-0.npz')]):
                real.main()

    def test_parsed(self):
        spec = dict(SPEC, marks=[{'mass': 0, 'face': 2, 'a': [.5, 1.5], 'y': [11., 12.], 'kind': 'window', 'deep': .2, 'sash': 'sash', 'rails': [.5]},
                                 {'mass': 0, 'face': 'all', 'y': [12.5, 12.7], 'kind': 'band', 'out': .3, 'colour': 'trim'}])
        got = parsed_answer.answer(spec, 0, 30, 60)
        name = lambda r, c: KINDS[got['kind'][r, c]]
        self.assertEqual([name(17, c) for c in (24, 25, 26, 33, 34, 35)], ['wall', 'frame', 'glass', 'glass', 'frame', 'wall'])
        self.assertEqual((got['out'][12, 30], got['out'][3, 0], got['out'][20, 0]), (-2, 3, 0))
        self.assertEqual(name(3, 59), 'trim')
        with self.assertRaises(ValueError):
            parsed_answer.answer(spec, 0, 30, 61)


def facade(period=None, seed=0, h=40, w=150):
    """A made-up wall in cells: a grid of windows `period` cells apart (None: each differently wide, so nothing repeats) on a bright wall
    with a little texture, as the picture a view takes of it, PX pixels a cell, plus its own noise and exposure."""
    rng = np.random.default_rng(seed)
    wall = np.full((h * real.PX, w * real.PX), 170., np.float32)
    x, k = 10, 0
    while x < w - 12:
        wide = (period - 6) if period else int(rng.integers(3, 9))
        for y in (6, 20):
            wall[y * real.PX:(y + 9) * real.PX, x * real.PX:(x + wide) * real.PX] = 40 + 20 * (k % 3)
            wall[(y + 4) * real.PX:(y + 5) * real.PX, x * real.PX:(x + wide) * real.PX] = 200
        x += period or wide + int(rng.integers(5, 12))
        k += 1
    return wall + rng.normal(0, 4, wall.shape).astype(np.float32)


def views_of(wall, shifts, noise=3, seed=1):
    """One sheet of views of a wall, each lying `shifts` cells (along, down) off the truth."""
    rng = np.random.default_rng(seed)
    px = real.PX
    rgb, seen = [], []
    for i, (a, d) in enumerate(shifts):
        g = np.roll(np.roll(wall, d * px, 0), a * px, 1) * (.7 + .1 * i) + rng.normal(0, noise, wall.shape)
        g = np.clip(g, 1, 255).astype(np.uint8)
        rgb.append(np.repeat(g[..., None], 3, -1))
        seen.append(np.ones(wall.shape, bool))
    h, w = wall.shape[0] // px, wall.shape[1] // px
    return {'rgb': np.stack(rgb), 'seen': np.stack(seen), 'ray': np.zeros((len(shifts), h, w, 3), np.float16) + np.float16([0, 0, 1]),
            'relief': np.full((h, w), np.nan, np.float16), 'turn': np.zeros(w, np.int16)}


class Slipped(unittest.TestCase):
    def test_a_view_that_lies_off_is_found_and_mended(self):
        s = views_of(facade(), [(0, 0)] * 5 + [(17, 0)])       # one of six 1.7 m along
        got = real.slip(s)
        self.assertEqual([i for i, g in enumerate(got['views']) if max(abs(g['along']), abs(g['up'])) > real.NEAR], [5])
        self.assertAlmostEqual(got['views'][5]['along'], -17, delta=1)
        self.assertTrue(got['views'][5]['sure'])
        fixed, ids, notes = real.mend(s, list('abcdef'))
        self.assertEqual(ids, list('abcdef'))
        self.assertTrue(notes[0].endswith('moved'), notes)
        # after the move it matches the others over the cells it still reaches
        inner = np.s_[:, 20 * real.PX:-20 * real.PX]
        a, b = (fixed['rgb'][i][inner].astype(float).mean(-1) / (.7 + .1 * i) for i in (0, 5))
        self.assertLess(np.abs(a - b)[fixed['seen'][5][inner]].mean(), 12)

    def test_views_that_agree_are_left_alone(self):
        s = views_of(facade(seed=3), [(0, 0), (0, 1), (1, 0), (0, 0), (0, 0)])
        got = real.slip(s)
        self.assertFalse(any(max(abs(g['along']), abs(g['up'])) > real.NEAR for g in got['views']), got)
        fixed, ids, notes = real.mend(s)
        self.assertEqual((ids, notes), ([0, 1, 2, 3, 4], []))
        self.assertTrue((fixed['rgb'] == s['rgb']).all())

    def test_a_repeated_facade_is_not_taken_for_agreement(self):
        # windows every 22 cells: a view one window over matches as well as the right place, so the place is a guess, and is not moved
        s = views_of(facade(period=22), [(0, 0)] * 5 + [(22, 0)])
        got = real.slip(s)
        g = got['views'][5]
        self.assertFalse(g['sure'] and abs(g['along']) <= real.NEAR, g)
        fixed, ids, notes = real.mend(s)
        # whatever it does with the view, it must not say the repeat was the same place and leave it unmentioned
        self.assertTrue(max(abs(g['along']), abs(g['up'])) > real.NEAR or g['margin'] < real.RIVAL, g)

    def test_two_equal_groups_are_not_decided_by_the_photographs(self):
        s = views_of(facade(seed=5), [(0, 0)] * 3 + [(18, 0)] * 3)
        got = real.slip(s)
        self.assertTrue(got['undecided'])
        fixed, ids, notes = real.mend(s)
        self.assertEqual(ids, [0, 1, 2, 3, 4, 5])
        self.assertTrue((fixed['rgb'] == s['rgb']).all())
        self.assertTrue(all(n.endswith('left') for n in notes), notes)

    def test_a_sheet_keeps_three_views(self):
        s = views_of(facade(seed=7), [(0, 0)] * 2 + [(15, 7)])
        fixed, ids, notes = real.mend(s)
        self.assertGreaterEqual(len(ids), real.FEWEST)
        self.assertEqual(len(fixed['rgb']), len(ids))

    def test_a_reserved_photograph_is_refused(self):
        with tempfile.TemporaryDirectory() as d, patch.object(real.world, 'ROOT', pathlib.Path(d)):
            (pathlib.Path(d) / 'reserved.json').write_text(json.dumps({'reserved': ['7'], 'shots': {'E01': ['8']}, 'deciding': {'E01': ['9']}}))
            self.assertEqual(real.reserved(), {'7', '8', '9'})
            with patch.object(real.world, 'ROOT', pathlib.Path(d)), self.assertRaises(ValueError):
                real.sheet('X', 0, None, {'views': ['8']}, {}, None)


if __name__ == '__main__':
    unittest.main()
