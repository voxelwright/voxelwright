"""A made-up wall with one recessed entry, no photographs and no game."""
import unittest

import numpy as np

import answer_cells as ac
import build
import cells
import check_leaves
import leaves
from sheets import KINDS

FRONT = dict(id='T', origin=[0., 0.], along=[1., 0.],
             masses=[dict(y=[0., 6.], front=[[0., 0.], [4., 0.]])])
LEFT, RIGHT, DEPTH = 17, 23, -6
CEILING = 40


def answer():
    """A wall 4 m wide and 6 m high with an opening 1 m wide over 2.2 m, 60 cm deep."""
    kind = np.full((60, 40), KINDS.index('wall'), np.uint8)
    out = np.zeros((60, 40), np.int8)
    kind[-22:, 15:25], out[-22:, 15:25] = KINDS.index('opening'), DEPTH
    return dict(kind=kind, out=out, colour=np.full((60, 40, 3), .4, np.float16),
                approaches=np.array([[LEFT, RIGHT, DEPTH]], np.int32))


def close(supplied=None, **more):
    f = build.Front(FRONT['masses'][0]['front'], FRONT['origin'], FRONT['along'], 2.5)
    if supplied is None:
        supplied = np.zeros((0, 3), np.int32), np.zeros(0, np.int32), np.zeros(0, np.uint8)
    return f, leaves.close(FRONT, answer(), supplied, more.pop('clear', []), f, np.zeros(len(f.xz), int), CEILING, ())


def standing(f, supplied):
    """The check's answer for the approach on these cells."""
    xyz, kinds, _ = supplied
    low = f.xz.min(0)
    nx, nz = f.xz.max(0) - low + 1
    grid = np.zeros((60, nz, nx), np.uint16)
    inside = (xyz[:, 1] >= 0) & (xyz[:, 1] < 60)
    x, y, z = xyz[inside].T
    grid[y, z - low[1], x - low[0]] = kinds[inside]
    return check_leaves.standing(dict(cells=grid, origin=low, shape=(nx, 60, nz), solid=set()), np.zeros(len(f.xz), int), f,
                                 (LEFT, RIGHT, DEPTH), (), set(map(tuple, xyz[:, [0, 2]].tolist())))


class Leaves(unittest.TestCase):
    def test_an_open_back_had_no_leaf_and_gets_one_marked_guessed(self):
        f = build.Front(FRONT['masses'][0]['front'], FRONT['origin'], FRONT['along'], 2.5)
        # The old behaviour: only the dark lining, behind the plane.
        back = f.xz[(cells.index(f.along) >= 15) & (cells.index(f.along) < 25) & (f.d < -.8) & (f.d >= -.9)]
        xyz = np.array([[x, y, z] for x, z in back.tolist() for y in range(22)], np.int32)
        old = xyz, np.full(len(xyz), 7 | ac.LINING << 8, np.int32), np.ones(len(xyz), np.uint8)
        self.assertEqual(standing(f, old)[:2], (0, 6))

        f, (supplied, _, done) = close(old)
        good, width, lit = standing(f, supplied)
        self.assertEqual((good, width), (6, 6))
        self.assertGreater(lit, .15)
        self.assertEqual(done['T-0']['columns'], [15, 25])
        new, kinds, sources = supplied
        added = (kinds & 15) != 7
        self.assertTrue((sources[added] == build.SOURCES['guessed']).all())
        self.assertTrue(set((kinds[added] & 15).tolist()) <= {10, 11})
        # Nothing but the leaf's own plane, and the old lining is as it was.
        col = dict(zip(map(tuple, f.xz.tolist()), f.d.tolist()))
        self.assertTrue(all(-.7 - 1e-9 <= col[x, z] < -.6 + 1e-9 for x, _, z in new[added].tolist()))
        np.testing.assert_array_equal(new[:len(xyz)], xyz)

    def test_a_leaf_that_stands_is_left_alone(self):
        _, (first, _, _) = close()
        _, (second, _, done) = close(first)
        self.assertEqual(done, {})
        for a, b in zip(first, second):
            np.testing.assert_array_equal(a, b)

    def test_a_part_of_a_leaf_is_drawn_over_by_one_whole_painted_leaf(self):
        # The net drew a red board 4 cells wide and 12 high where the entry is 10 wide: the old maker patched it with strips.
        f = build.Front(FRONT['masses'][0]['front'], FRONT['origin'], FRONT['along'], 2.5)
        col = cells.index(f.along)
        plane = f.xz[(col >= 18) & (col < 22) & (f.d < -.6) & (f.d >= -.7)]
        xyz = np.array([[x, y, z] for x, z in plane.tolist() for y in range(12)], np.int32)
        board = xyz, np.full(len(xyz), ac.MATERIAL['door'], np.int32), np.ones(len(xyz), np.uint8)
        given = answer()
        given['kind'][-19:, LEFT:RIGHT] = KINDS.index('door')
        given['colour'][-19:, LEFT:RIGHT] = .3, .05, .05
        supplied, _, done = leaves.close(FRONT, given, board, [], f, np.zeros(len(f.xz), int), CEILING, ())
        self.assertEqual((done['T-0']['solid'], done['T-0']['by']), (True, "the net's door"))
        cells_on = dict(zip(map(tuple, supplied[0].tolist()), supplied[1].tolist()))
        for x, z in f.xz[(col >= 15) & (col < 25) & (f.d < -.6) & (f.d >= -.7)].tolist():
            for y in range(19):
                self.assertIn(cells_on.get((x, y, z), 0) & 15, (10, 11), (x, y, z))

    def test_no_leaf_runs_past_a_street_corner(self):
        # A side wall 4 m long turning into the front: an entry 90 cm deep stops 90 cm short of the front line.
        f = build.Front([[0., -4.], [0., 0.], [6., 0.], [6., -4.]], [0., 0.], [1., 0.], 2.5)
        self.assertEqual(leaves.fit(f, 0, -9, [(0, 1)])[1], 32)
        self.assertEqual(leaves.fit(f, 0, -9, [])[1], 40)        # against a neighbour
        self.assertEqual(leaves.fit(f, 0, -3, [(0, 1)])[1], 40)  # within the wall itself

    def test_a_leaf_is_painted_or_glazed_by_what_stands_at_its_entry(self):
        given = answer()
        self.assertEqual(leaves.sort_of(given, 0, LEFT, RIGHT, DEPTH)[::2], (True, 'guessed: a house entry'))
        given['kind'][-30:, 25:40] = KINDS.index('glass')
        self.assertEqual(leaves.sort_of(given, 0, LEFT, RIGHT, DEPTH)[::2], (False, 'guessed: a shop entry'))
        given['kind'][-19:, LEFT:RIGHT] = KINDS.index('door')
        self.assertEqual(leaves.sort_of(given, 0, LEFT, RIGHT, DEPTH)[::2], (True, "the net's door"))

    def test_the_air_behind_a_pane_does_not_take_the_leaf(self):
        self.assertEqual(leaves.spare([[1, 2, 10, 15]], {(1, 12, 2)}), [[1, 2, 10, 12], [1, 2, 13, 15]])

    def test_a_listed_passage_stays_open(self):
        front = dict(FRONT, id='E03')
        f = build.Front(front['masses'][0]['front'], front['origin'], front['along'], 2.5)
        empty = np.zeros((0, 3), np.int32), np.zeros(0, np.int32), np.zeros(0, np.uint8)
        supplied, _, done = leaves.close(front, answer(), empty, [], f, np.zeros(len(f.xz), int), CEILING, ())
        self.assertEqual((len(supplied[0]), done), (0, {}))


if __name__ == '__main__':
    unittest.main()
