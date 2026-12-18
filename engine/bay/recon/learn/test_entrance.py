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


def col_of(f, xyz):
    at = dict(zip(map(tuple, f.xz.tolist()), cells.index(f.along).tolist()))
    return np.array([at[x, z] for x, _, z in xyz.tolist()])


if __name__ == '__main__':
    unittest.main()
