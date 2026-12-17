"""A sheet that breaks the contract must be refused, and a wrong answer must score worse than a right one."""
import pathlib
import tempfile
import unittest

import numpy as np

from sheets import KINDS, PX, agree, load, save, tidy, wrong


def sheet(h=6, w=9, v=2):
    ray = np.zeros((v, h, w, 3), np.float16)
    ray[..., 2] = 1
    kind = np.ones((h, w), np.uint8)
    kind[2:4, 3:6] = KINDS.index('glass')
    return {'rgb': np.zeros((v, h * PX, w * PX, 3), np.uint8), 'seen': np.ones((v, h * PX, w * PX), bool), 'ray': ray,
            'relief': np.full((h, w), np.nan, np.float16), 'turn': np.zeros(w, np.int16), 'kind': kind,
            'out': np.where(kind == 1, 0, -2).astype(np.int8), 'colour': np.full((h, w, 3), .5, np.float16),
            'sure': np.ones((h, w), np.float16), 'shown': np.ones((h, w), bool)}


class Sheets(unittest.TestCase):
    def test_a_good_sheet_passes(self):
        self.assertEqual(wrong(sheet()), [])

    def test_faults_are_named(self):
        for key, value, word in (('rgb', np.zeros((2, 6, 9, 3), np.uint8), 'rgb is'), ('ray', np.ones((2, 6, 9, 3), np.float16), 'unit'),
                                 ('kind', np.full((6, 9), 99, np.uint8), 'named'), ('kind', np.zeros((6, 9), np.uint8), 'unknown')):
            self.assertIn(word, ' '.join(wrong(sheet() | {key: value})))

    def test_a_saved_sheet_comes_back(self):
        s = sheet()
        s['rgb'][1] = 200
        with tempfile.TemporaryDirectory() as d:
            save(pathlib.Path(d) / 'a.npz', s)
            got = load(pathlib.Path(d) / 'a.npz')
        self.assertEqual(wrong(got), [])
        self.assertLess(np.abs(got['rgb'].astype(int) - s['rgb']).max(), 4)
        self.assertTrue((got['kind'] == s['kind']).all())

    def test_holes_and_ragged_panes_show(self):
        clean = sheet(20, 30)['kind']
        self.assertEqual(tidy(clean), {'holes': 0, 'corners': 1})
        bad = clean.copy()
        bad[3, 4], bad[0], bad[10:12, 10:15] = 1, 11, 11        # a bite out of the pane; sky on top is no hole, a patch in the wall is
        got = tidy(bad)
        self.assertEqual(got['holes'], .1)
        self.assertGreater(got['corners'], 1)

    def test_a_missed_window_and_a_flat_wall_cost(self):
        truth = sheet()
        blank = truth | {'kind': np.ones_like(truth['kind']), 'out': np.zeros_like(truth['out'])}
        self.assertEqual(agree(truth, truth)['mean overlap'], 1)
        got = agree(blank, truth)
        self.assertEqual(got['overlap']['glass'], 0)
        self.assertLess(got['depth within a cell'], 1)

    def test_a_blank_wall_finds_no_relief(self):
        truth = sheet(20, 30)
        got = agree(truth | {'kind': np.ones_like(truth['kind']), 'out': np.zeros_like(truth['out'])}, truth)
        self.assertGreater(got['depth within a cell'], .9)
        self.assertEqual((got['relief within a cell'], got['found']['glass']), (0, 0))

    def test_a_bar_one_cell_off_is_found_and_two_off_is_not(self):
        def bar(column):
            s = sheet(20, 30)
            s['kind'][:] = 1
            s['kind'][2:18, column] = KINDS.index('frame')
            return s
        self.assertEqual(agree(bar(11), bar(10))['overlap']['frame'], 0)
        self.assertEqual(agree(bar(11), bar(10))['found']['frame'], 1)
        self.assertEqual(agree(bar(12), bar(10))['found']['frame'], 0)

    def test_it_does_not_matter_who_is_called_the_truth(self):
        a, b = sheet(20, 30), sheet(20, 30)
        a['kind'][10:12, 10:12] = KINDS.index('door')
        b['kind'][2:4, 3:8] = KINDS.index('glass')
        self.assertEqual(agree(a, b)['found'], agree(b, a)['found'])
        self.assertEqual(agree(a, b)['found']['door'], 0)

    def test_frames_everywhere_are_not_found_for_free(self):
        truth = sheet(20, 30)
        truth['kind'][2:18, 10] = KINDS.index('frame')
        every = truth | {'kind': np.full_like(truth['kind'], KINDS.index('frame'))}
        self.assertLess(agree(every, truth)['found']['frame'], .25)

    def test_cells_nobody_knows_do_not_count(self):
        truth = sheet()
        truth['sure'][2:4, 3:6] = 0
        self.assertEqual(agree(truth | {'kind': np.ones_like(truth['kind'])}, truth)['same kind'], 1)


if __name__ == '__main__':
    unittest.main()
