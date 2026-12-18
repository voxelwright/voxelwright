"""Made-up sheets and a made-up wall for entrance.py, the hand-set entrances of a test street (#1867)."""
import json
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import numpy as np

import answer_cells as ac
import build
import cells
import entrance
import graft
import leaves
from sheets import KINDS

WALL, GLASS, FRAME, DOOR = map(KINDS.index, ('wall', 'glass', 'frame', 'door'))
GROUND = 3


def sheet(approaches=()):
    """A wall 4 m wide and 6 m high."""
    ways = np.array(approaches, np.int32).reshape(-1, 3)
    return dict(kind=np.full((60, 40), WALL, np.uint8), out=np.zeros((60, 40), np.int8),
                colour=np.full((60, 40, 3), .4, np.float16), guessed=np.zeros((60, 40), bool), approaches=ways)


def rows(low, high):
    """Rows of a sheet from `low` to `high` cells over its foot."""
    return slice(60 - high, 60 - low)


def form(**more):
    return dict(id='T pair', outer=[1.0, 3.0], leaf=[1.4, 2.6], lights=[[1.5, .9, 1.9, 2.3], [2.1, .9, 2.5, 2.3]],
                head=2.5, top=2.8, depth=1.0, colour='#203040') | more


class Entrance(unittest.TestCase):
    def test_the_foot_is_cleared_to_the_pavement(self):
        answer = sheet()
        answer['kind'][rows(8, 26), 14:26], answer['out'][rows(8, 26), 14:26] = DOOR, -6
        answer['kind'][rows(0, 8), 16:20], answer['out'][rows(0, 8), 16:20] = WALL, -1        # a block before the door
        entrance.apply(answer, [form()], [(GROUND, GROUND)], True)
        np.testing.assert_array_equal(answer['out'][rows(0, 26), 14:26], -6)
        np.testing.assert_array_equal(answer['kind'][rows(0, 26), 14:26], DOOR)

    def test_a_pair_is_one_entrance(self):
        answer = sheet([[14, 20, -6], [20, 26, -6]])            # the reader made two of it
        entrance.apply(answer, [form()], [(GROUND, GROUND)], False)
        self.assertEqual(len(answer['approaches']), 1)
        self.assertEqual(answer['leaf_set'].tolist(), [True])
        left, right, depth = answer['approaches'][0]
        self.assertTrue(14 <= left < right <= 26)
        self.assertEqual(depth, -10)

    def test_another_entrance_keeps_its_door(self):
        answer = sheet([[4, 10, -6]])                           # the reader's next door, beside this recess
        answer['kind'][rows(0, 22), 4:12], answer['out'][rows(0, 22), 4:12] = DOOR, -6
        entrance.apply(answer, [form()], [(GROUND, GROUND)], False)
        np.testing.assert_array_equal(answer['kind'][rows(0, 22), 4:10], DOOR)

    def test_the_pane_of_a_cheek_ends_at_the_head_and_the_frame_runs_on(self):
        answer = sheet()
        entrance.apply(answer, [form(cheeks=dict(left='slant', right='slant', glass=.9))], [(GROUND, GROUND)], False)
        for column in (11, 28):
            self.assertTrue((answer['kind'][rows(9, 25), column] == GLASS).all())
            self.assertTrue((answer['kind'][rows(25, 28), column] == FRAME).all())

    def test_the_pavement_is_the_one_the_build_seats(self):
        front = dict(id='T', origin=[0., 0.], along=[1., 0.],
                     masses=[dict(y=[0., 6.], front=[[0., 0.], [4., 0.]])])

        def probe(dist, points, overlay=None):
            step = 2 if overlay == 'seated' else 1
            return np.stack([points[:, 0], np.full(len(points), step - int(cells.index(ac.bake.SEA)))], 1)
        with mock.patch.object(leaves.pavement, 'probe', probe):
            self.assertEqual(entrance.pavements(front, [form()], None, 'seated'), [(2, 2)])

    def test_a_front_without_a_form_is_unchanged(self):
        with tempfile.TemporaryDirectory() as tmp:
            tmp = Path(tmp)
            (tmp / 'fronts').mkdir()
            (tmp / 'fronts/T.json').write_text(json.dumps(dict(id='T')))
            (tmp / 'forms.json').write_text(json.dumps(dict(T=[form()])))
            for name in ('T', 'U'):
                np.savez(tmp / f'{name}-0.npz', **sheet([[14, 20, -6]]))
            before = (tmp / 'U-0.npz').read_bytes()
            with mock.patch.object(entrance, 'installed'), \
                    mock.patch.object(entrance, 'pavements', return_value=[(GROUND, GROUND)]):
                entrance.street(tmp, tmp / 'forms.json', tmp, None, False)
            self.assertEqual((tmp / 'U-0.npz').read_bytes(), before)
            with np.load(tmp / 'T-0.npz') as changed:
                self.assertTrue((changed['kind'] == DOOR).any())


class HandSetLeaf(unittest.TestCase):
    FRONT = dict(id='T', origin=[0., 0.], along=[1., 0.],
                 masses=[dict(y=[0., 6.], front=[[0., 0.], [4., 0.]])])

    def test_it_is_not_redrawn_and_the_lining_across_it_takes_its_wood_paint(self):
        f = build.Front(self.FRONT['masses'][0]['front'], self.FRONT['origin'], self.FRONT['along'], 2.5)
        col = cells.index(f.along)
        plane = f.xz[(col >= 15) & (col < 25) & (f.d < -.6) & (f.d >= -.7)]     # 60 cm deep
        door, glass = ac.MATERIAL['door'] | 5 << 8, ac.MATERIAL['glass'] | 242 << 8
        lining = 7 | ac.LINING << 8
        xyz = np.array([[x, y, z] for x, z in plane.tolist() for y in range(24)], np.int32)
        kinds = np.array([lining if y in (10, 11) else door if y >= 20 else glass for _, y, _ in xyz], np.int32)
        supplied = xyz, kinds, np.ones(len(xyz), np.uint8)
        answer = sheet([[17, 23, -6]]) | dict(leaf_set=np.array([True]))
        (new, after, _), _, done = leaves.close(self.FRONT, answer, supplied, [], f, np.zeros(len(f.xz), int), 40, ())
        self.assertEqual(done, {})
        np.testing.assert_array_equal(new, xyz)
        inner = (col_of(f, new) >= 17) & (col_of(f, new) < 23)
        across = inner & np.isin(new[:, 1], (10, 11))
        np.testing.assert_array_equal(after[across] >> 8, 5)                    # what bears stays, in the door's paint
        self.assertFalse(np.isin(after[across] & 15, (0, ac.MATERIAL['glass'])).any())
        np.testing.assert_array_equal(after[~np.isin(new[:, 1], (10, 11))], kinds[~np.isin(new[:, 1], (10, 11))])


class Graft(unittest.TestCase):
    """Only an entrance's own cells are taken from a rebuilt front, and paint is held."""
    DOOR, WALL, GLASS = (ac.MATERIAL[k] for k in ('door', 'wall', 'glass'))

    def test_outside_the_span_nothing_changes_and_a_leaf_keeps_its_paint(self):
        f = build.Front(HandSetLeaf.FRONT['masses'][0]['front'], [0., 0.], [1., 0.], 2.5)
        col = cells.index(f.along)
        wall, leaf, other = self.WALL | 3 << 8, self.DOOR | 5 << 8, self.DOOR | 9 << 8
        xz = f.xz[(f.d < 0) & (f.d >= -.7)]
        xyz = np.array([[x, y, z] for x, z in xz.tolist() for y in range(30)], np.int32)
        where = col_of(f, xyz)
        door = (where >= 14) & (where < 26) & (xyz[:, 1] >= 8) & (xyz[:, 1] < 26)
        lining = xyz[:, 1] == 2                                                  # a course of lining, not a paint
        a = dict(runs=cells.runs(xyz, np.where(door, leaf, np.where(lining, 7 | ac.LINING << 8, wall))).ravel().tolist(),
                 guessed=[], frontGuesses=[0])
        # The rebuild painted everything another way, braced a column far off, and carried the leaf to the foot.
        way = (where >= 14) & (where < 26) & (xyz[:, 1] < 26)
        braced = where >= 35
        rebuilt = np.where(way, other, np.where(braced, ac.MATERIAL['metalwork'] | 1 << 8, self.WALL | 7 << 8))
        rebuilt = np.where(lining, 7 | 3 << 8, rebuilt)
        source = dict(runs=cells.runs(xyz, rebuilt).ravel().tolist(), guessed=[])
        before, after = sheet(), sheet()
        before['kind'][rows(8, 26), 14:26] = DOOR
        after['kind'][rows(0, 26), 14:26] = DOOR
        after['kind'][rows(0, 26), 35:] = FRAME
        at = graft.volume(f, 0, [form()], before, after)
        made, changed, _ = graft.graft(a, source, at)
        got = graft.values(made, xyz)
        low = way & (xyz[:, 1] < 8) & ~lining
        np.testing.assert_array_equal(got[~low], graft.values(a, xyz)[~low])        # outside it, and the leaf that stood
        self.assertTrue((got[low] & 15 == self.DOOR).all())
        self.assertTrue((got[low] >> 8 == 5).all())                                 # carried down in its own paint
        self.assertEqual(made['frontGuesses'][0], 0)
        self.assertEqual(made['runs'][:len(a['runs'])], a['runs'])
        asked = graft.flat(made)
        where = cells.unpack(asked['runs'])[0]
        self.assertEqual(len(np.unique(where, axis=0)), len(where))                 # no run lies over another
        np.testing.assert_array_equal(graft.values(asked, xyz), got)

    def test_in_the_way_to_a_door_only_what_is_before_its_face_is_taken(self):
        f = build.Front(HandSetLeaf.FRONT['masses'][0]['front'], [0., 0.], [1., 0.], 2.5)
        before, after = sheet(), sheet()
        before['kind'][rows(8, 26), 14:26], before['out'][rows(8, 26), 14:26] = DOOR, -6
        after['kind'][rows(0, 26), 14:26], after['out'][rows(0, 26), 14:26] = DOOR, -6
        at = graft.volume(f, 0, [form()], before, after)
        d = dict(zip(map(tuple, f.xz.tolist()), f.d.tolist()))
        deep = np.array([d[x, z] < -.75 for x, _, z in at.tolist()])
        self.assertTrue((deep & (at[:, 1] < 8)).any())                 # rows the sheet changed: down to the old depth
        self.assertFalse((deep & (at[:, 1] >= 8)).any())               # the walking height: never behind the leaf
        self.assertEqual(at[:, 1].max(), graft.WAY - 1)
        mine = graft.merged(before, after | dict(colour=np.zeros_like(after['colour'])), [(14, 26)])
        np.testing.assert_array_equal(mine['colour'][:, :14], before['colour'][:, :14])       # the sheet outside the recess
        np.testing.assert_array_equal(mine['kind'][:, 14:26], after['kind'][:, 14:26])
        self.assertTrue((mine['colour'][:, 14:26] == 0).all())
        x, z = at[0, 0], at[0, 2]
        left = graft.held(at, [(x, z, 0)])
        self.assertFalse(((left[:, 0] == x) & (left[:, 2] == z)).any())
        self.assertTrue(len(left))

    def test_a_loose_cell_holds_its_rows_and_not_its_column(self):
        at = np.array([[x, y, 7] for x in (10, 11) for y in range(6)])
        left = graft.held(at, [(10, 2, 7, 0)])                           # one cell: what a paint is kept with
        self.assertEqual(len(left), len(at) - 1)
        self.assertFalse(((left[:, 0] == 10) & (left[:, 1] == 2)).any())
        left = graft.held(at, [(10, 2, 7, 1)])
        self.assertEqual(sorted(set(left[left[:, 0] == 10, 1].tolist())), [0, 4, 5])
        self.assertEqual(sorted(set(left[left[:, 0] == 11, 1].tolist())), [0, 4, 5])
        self.assertEqual(len(graft.held(at, [(10, 7, 0)])), 6)          # a column, asked for by name
        report = '10000 A01.json\n10001 B02.json\nloose 10001 10 -2 7 ...\noverload 10001 11 3 7 ...\nfine\n'
        self.assertEqual(graft.rows(report), {'B02': [(10, -2, 7), (11, 3, 7)]})

    def test_a_hand_set_leaf_takes_the_paint_the_front_had(self):
        answer = sheet()
        answer['kind'][rows(8, 26), 14:26], answer['out'][rows(8, 26), 14:26] = DOOR, -6
        answer['colour'][rows(8, 26), 14:26] = .2
        entrance.apply(answer, [form(colour='#ff0000')], [(GROUND, GROUND)], False)
        leaf = answer['kind'] == DOOR
        self.assertTrue(leaf.any())
        np.testing.assert_allclose(answer['colour'][leaf], .2, atol=1e-3)


def col_of(f, xyz):
    at = dict(zip(map(tuple, f.xz.tolist()), cells.index(f.along).tolist()))
    return np.array([at[x, z] for x, _, z in xyz.tolist()])


if __name__ == '__main__':
    unittest.main()
