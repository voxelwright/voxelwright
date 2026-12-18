"""A made-up wall at five angles to the grid: no member of it may hold on by an edge alone, as the game holds cells by faces."""
import unittest

import numpy as np
from scipy.ndimage import label

import answer_cells as ac
import block

ANGLES = 0, 5, 15, 29, 45


def wall(degrees, rows=40, columns=60):
    """A plain shop wall, 6 m by 4 m, with a band of door leaves 40 cm deep between its two ends."""
    turn = np.deg2rad(degrees)
    spec = dict(origin=[0, 0], along=[np.cos(turn), np.sin(turn)], colours=block.PLAIN, marks=[],
                masses=[dict(y=[0., rows / 10], front=[[0, 0], [columns / 10, 0]])])
    a = dict(kind=np.full((rows, columns), ac.K['wall'], np.uint8), out=np.zeros((rows, columns), np.int8),
             colour=np.tile(ac.TABLE[47], (rows, columns, 1)).astype(np.float16))
    a['kind'][12:36, 8:52] = ac.K['door']
    a['out'][12:36, 8:52] = -4
    return spec, a


def pieces(spec, a):
    """Solid pieces of the folded front by shared faces, and its cells."""
    (xyz, kinds, sources), _ = ac.front(spec, {0: a}, framed=True, bearing=True)
    solid = xyz[kinds != 0]
    full = np.zeros(np.ptp(solid, axis=0) + 1, bool)
    full[tuple((solid - solid.min(0)).T)] = True
    return label(full)[1], xyz, kinds, sources


class Askew(unittest.TestCase):
    def test_a_thin_rib_between_set_back_leaves_is_held_by_a_face(self):
        for degrees in ANGLES:
            for column in range(12, 48, 3):
                with self.subTest(degrees=degrees, column=column):
                    spec, a = wall(degrees)
                    a['kind'][20:23, column], a['out'][20:23, column] = ac.K['wall'], 0
                    self.assertEqual(pieces(spec, a)[0], 1)

    def test_a_wall_sample_one_cell_proud_is_held_by_a_face(self):
        for degrees in ANGLES:
            for column in range(12, 48, 3):
                with self.subTest(degrees=degrees, column=column):
                    spec, a = wall(degrees)
                    a['kind'][12:36, 8:52], a['out'][12:36, 8:52] = ac.K['wall'], -1
                    a['out'][20:23, column] = 0
                    self.assertEqual(pieces(spec, a)[0], 1)

    def test_ties_are_guesses_and_change_no_measured_cell(self):
        join, ac.join_tips = ac.join_tips, lambda rows, *_: rows
        try:
            loose = {}
            for degrees in ANGLES:
                spec, a = wall(degrees)
                a['kind'][20:23, 12:48:3], a['out'][20:23, 12:48:3] = ac.K['wall'], 0
                loose[degrees] = spec, a, pieces(spec, a)
        finally:
            ac.join_tips = join
        self.assertEqual(loose[0][2][0], 1)             # along the grid there is nothing to mend
        self.assertGreater(loose[29][2][0], 1)
        for degrees, (spec, a, (_, xyz, kinds, sources)) in loose.items():
            count, *after = pieces(spec, a)
            self.assertEqual(count, 1)
            got = {tuple(p): (k, s) for p, k, s in zip(after[0].tolist(), after[1], after[2])}
            was = {tuple(p): (k, s) for p, k, s in zip(xyz.tolist(), kinds, sources)}
            for p, (k, s) in got.items():
                if was.get(p, (0, 0))[0] != k:
                    self.assertEqual((was.get(p, (0, 0))[0], s), (0, ac.GUESSED))
            self.assertTrue(all(got[p][0] == k for p, (k, _) in was.items() if k))
            if not degrees:
                self.assertEqual(got, was)


if __name__ == '__main__':
    unittest.main()
