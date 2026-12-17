"""Things to cells and back, on walls made here: no photograph, label or renderer is needed."""
import contextlib
import io
import os
import pathlib
import sys
import tempfile
import unittest

import numpy as np

sys.path[:0] = [str(pathlib.Path(__file__).resolve().parent), str(pathlib.Path(__file__).resolve().parent.parent)]
import synth  # noqa: E402
import things as T  # noqa: E402
from front import HIDES  # noqa: E402
from sheets import load, save, wrong  # noqa: E402

K = T.K


def bare(h=60, w=90):
    return {'kind': np.full((h, w), K['wall'], np.uint8), 'out': np.zeros((h, w), np.int8)}


def put(what, box, **more):
    t = T.blank(what, box, K[T.FILL[what]] if what != 'group' else 0)
    for k, v in more.items():
        if k in ('ux', 'uy', 'lx', 'ly'):
            t[k][:len(v)] = v
        else:
            t[k] = v
    return t


WALL = [put('door', (20, 60, 44, 74), fill=K['glass'], bar=K['door'], rim=(2, 2, 2, 5), ux=(6, 7), out=-3, rout=-2, case=K['trim'], cw=(2, 2, 2, 0), cout=1, square=1),
        put('window', (8, 8, 30, 22), out=-2, rout=-1, rim=(1, 1, 1, 2), split=9, ux=(4, 9), lx=(6,), case=K['trim'], cw=(2, 3, 2, 1), cout=1, square=1),
        put('window', (8, 34, 30, 46), out=-2, rout=-1, rim=(1, 1, 1, 1), uy=(11,), arch=5),
        put('awning', (36, 8, 41, 40), out=8, lean=-6),
        put('grille', (40, 36, 60, 42), fill=0, bar=K['metalwork'], rim=(1, 0, 1, 0), uy=tuple(range(2, 20, 3)), slant=12, rout=7),
        put('sign', (50, 8, 55, 30), out=1)]


class Both(unittest.TestCase):
    def test_things_come_back_as_they_were(self):
        s = T.paint(np.array(WALL, T.ROW), bare())
        got, layer = T.read(s['kind'], s['out'])
        again = T.paint(got, layer)
        self.assertTrue((again['kind'] == s['kind']).all())
        self.assertTrue((again['out'] == s['out']).all())
        got = got[got['what'] != T.W['group']]
        self.assertEqual(len(got), len(WALL))
        for a, b in zip(np.sort(np.array(WALL, T.ROW), order=['what', 'x0']), np.sort(got, order=['what', 'x0'])):
            shown = [k for k in T.ROW.names if k not in ('on', 'bar', 'rout', 'cout', 'case', 'source') or k in ('bar', 'rout') and a['rim'].any()]
            for k in shown:
                self.assertTrue((a[k] == b[k]).all(), f'{T.WHATS[a["what"]]} {k}: {a[k]} came back as {b[k]}')

    def test_every_cell_has_an_owner_or_is_the_layers(self):
        s = T.paint(np.array(WALL, T.ROW), bare())
        self.assertEqual(set(np.unique(s['of'])), {-1, 0, 1, 2, 3, 4, 5})
        self.assertTrue((s['kind'][s['of'] < 0] == K['wall']).all())

    def test_a_depth_set_later_moves_nothing_else_and_says_where_it_came_from(self):
        s = T.paint(np.array(WALL, T.ROW), bare())
        got, layer = T.read(s['kind'], s['out'])
        i = int(np.flatnonzero(got['what'] == T.W['awning'])[0])
        self.assertEqual([T.SOURCES[n] for n in got[i]['source']], ['read', 'read', 'not said', 'not said'])
        T.stand(got[i], 'measured', out=12)
        again = T.paint(got, layer)
        self.assertTrue((again['kind'] == s['kind']).all())
        self.assertEqual(again['out'][40, 20], 12)
        self.assertEqual([T.SOURCES[n] for n in got[i]['source']], ['measured', 'read', 'not said', 'not said'])

    def test_the_layer_cannot_mend_a_thing(self):
        s = T.paint(np.array(WALL[1:2], T.ROW), bare())
        kind = s['kind'].copy()
        kind[20, 10] = K['trim']        # one odd cell in a pane
        got, layer = T.read(kind, s['out'])
        self.assertEqual(T.paint(got, layer)['kind'][20, 10], K['glass'])

    def test_what_hides_a_window_does_not_cut_it(self):
        s = T.paint(np.array([WALL[1], put('sign', (14, 10, 18, 30), out=2)], T.ROW), bare())
        sure = np.ones(s['kind'].shape)
        sure[24:40, :14] = 0            # and a tree, of which a label says it does not know
        got, _ = T.read(s['kind'], s['out'], sure)
        box = [tuple(int(t[k]) for k in ('y0', 'x0', 'y1', 'x1')) for t in got if t['what'] == T.W['window']]
        self.assertEqual(box, [(8, 8, 30, 22)])

    def test_a_ladder_across_a_window_leaves_one_window(self):
        s = T.paint(np.array([WALL[1], put('grille', (2, 11, 36, 17), fill=0, bar=K['metalwork'], rim=(1, 0, 1, 0), uy=tuple(range(1, 34, 4)), out=6, rout=6)], T.ROW), bare())
        got, _ = T.read(s['kind'], s['out'])
        self.assertEqual([tuple(int(t[k]) for k in ('y0', 'x0', 'y1', 'x1')) for t in got if t['what'] == T.W['window']], [(8, 8, 30, 22)])

    def test_what_its_maker_tagged_as_nothing_is_still_found(self):
        row = np.array([put('opening', (8, x, 14, x + 2), out=-3) for x in range(10, 30, 4)], T.ROW)       # sky between balusters
        s = T.paint(row, bare())
        got, layer = T.read(s['kind'], s['out'], None, np.full(s['kind'].shape, T.NONE), [])
        self.assertEqual(len(got), len(row))
        self.assertTrue((T.paint(got, layer)['of'] >= 0).sum() == (s['of'] >= 0).sum())

    def test_a_door_keeps_a_surround_of_frame(self):
        s = T.paint(np.array([put('door', (20, 60, 44, 74), case=K['frame'], cw=(1, 1, 1, 0), square=1)], T.ROW), bare())
        got, _ = T.read(s['kind'], s['out'])
        self.assertEqual((len(got), int(got[0]['case']), got[0]['cw'].tolist()), (1, K['frame'], [1, 1, 1, 0]))

    def test_where_a_whole_wall_is_trim_no_casing_is_made_up(self):
        wall = bare() | {'kind': np.full((60, 90), K['trim'], np.uint8)}
        s = T.paint(np.array([WALL[1]], T.ROW), wall)
        got, _ = T.read(s['kind'], np.zeros_like(s['out']))
        self.assertFalse(got['cw'].any())

    def test_panes_that_no_one_grid_says_become_two_windows(self):
        a, b = put('window', (8, 8, 20, 22), rim=(1, 1, 1, 1), uy=(4,)), put('window', (8, 22, 20, 36), rim=(0, 1, 1, 1), uy=(7,))
        s = T.paint(np.array([a, b], T.ROW), bare())
        got, layer = T.read(s['kind'], s['out'])
        self.assertEqual([T.WHATS[w] for w in got['what']], ['group', 'window', 'window'])
        self.assertEqual(got['on'].tolist(), [-1, 0, 0])
        self.assertTrue((T.paint(got, layer)['kind'] == s['kind']).all())

    def test_a_thing_past_the_walls_end_is_cut(self):
        s = T.paint(np.array([put('window', (-4, 80, 10, 100), rim=(1, 1, 1, 1), cw=(2, 2, 2, 2), case=K['trim'])], T.ROW), bare())
        self.assertEqual((s['kind'] == K['glass']).sum(), 9 * 9)

    def test_nothing_on_a_bare_wall(self):
        s = bare()
        got, layer = T.read(s['kind'], s['out'])
        self.assertEqual(len(got), 0)
        self.assertTrue((T.paint(got, layer)['kind'] == s['kind']).all())


class MadeUp(unittest.TestCase):
    def test_made_up_fronts_lose_almost_nothing(self):
        panes = gone = 0
        for seed in (10066, 10068, 10069):
            b = synth.build(seed)
            for k, m in enumerate(b['masses']):
                kind, out, _, _, of = synth.answer(b, k)
                got, layer = T.read(kind, out, None, of, m.things)
                q = T.parts(T.paint(got, layer), {'kind': kind, 'sure': np.ones(kind.shape)})
                panes, gone = panes + q['panes'], gone + q['missed'] + q['joined'] + q['signs lost']
                self.assertTrue((got['on'] < len(got)).all())
                self.assertTrue((got['what'][got['on'][got['on'] >= 0]] == T.W['group']).all())
        self.assertGreater(panes, 100)
        self.assertLessEqual(gone, panes // 50)

    def test_a_sheet_keeps_its_things(self):
        s = T.paint(np.array(WALL, T.ROW), bare())
        with tempfile.TemporaryDirectory() as d:
            p = pathlib.Path(d) / 'a.npz'
            save(p, {'rgb': np.zeros((1, 8, 8, 3), np.uint8), 'things': np.array(WALL, T.ROW)} | s)
            back = load(p)
        self.assertEqual(back['things'].dtype, T.ROW)
        self.assertTrue((back['things'] == np.array(WALL, T.ROW)).all())

    @unittest.skipUnless(os.environ.get('VW_SHEETS'), 'VW_SHEETS names a folder of drawn sheets')
    def test_drawn_sheets_say_what_hides_the_wall(self):
        files = sorted(pathlib.Path(os.environ['VW_SHEETS']).glob('*.npz'))
        self.assertTrue(files)
        for p in files:
            s = load(p)
            self.assertEqual(wrong(s), [])
            self.assertEqual(s['hides'].shape, s['ray'].shape[:3])
            self.assertLess(s['hides'].max(), len(HIDES))
            self.assertTrue((s['shown'] | (s['hides'] > 0).all(0)).all())       # what a view shows bare, is shown


if __name__ == '__main__':
    with contextlib.redirect_stdout(io.StringIO()):
        unittest.main()
