"""What a synthetic sheet answers, checked with no renderer: the sampling rule, a front whose answer is known, the streets. One small picture of a pane
needs Blender and is skipped without it."""
import json
import os
import pathlib
import shutil
import subprocess
import sys
import tempfile
import unittest

sys.path[:0] = [str(pathlib.Path(__file__).resolve().parent), str(pathlib.Path(__file__).resolve().parent.parent)]
import cv2
import numpy as np

import ornament as orn
import synth
from front import DARK, MAT, NOT, K, Atlas, Mass, Mesh, cells, lin, look, prism
from sheets import PX
from styles import STYLES, House, cloth, front, streamer

BLENDER = os.environ.get('VW_BLENDER', 'blender')
WALL, TRIM = lin(200, 100, 90), lin(250, 250, 250)


def flat(wide=4., high=3.):
    m = Mass([(0, 0), (wide, 0)], 0, high)
    m.wall(0, 'paint', WALL)
    return m


def house(seed=5):
    return House(np.random.default_rng(seed), Atlas())


class Rule(unittest.TestCase):
    def points(self, h=1, w=3):
        return np.full((h * PX, w * PX), K['glass'], np.uint8), np.full((h * PX, w * PX), -.1, np.float32), np.full((h * PX, w * PX, 3), .04, np.float32)

    def test_a_thin_bar_that_runs_through_is_frame(self):
        k, d, c = self.points()
        k[:, 10:12], d[:, 10:12], c[:, 10:12] = K['frame'], -.06, .9
        kind, out, col = cells(k, d, c)
        self.assertEqual(kind[0].tolist(), [K['glass'], K['frame'], K['glass']])
        self.assertEqual(out[0].tolist(), [-1, -1, -1])
        self.assertAlmostEqual(float(col[0, 1, 0]), .9, 2)      # the colour of the bar alone, not of the pane behind it

    def test_a_bar_between_two_cells_is_one_cell(self):
        for at, want in (((7, 9), 0), ((7, 10), 1), ((6, 9), 0)):
            k, d, c = self.points()
            k[:, at[0]:at[1]] = K['frame']
            self.assertEqual(np.flatnonzero(cells(k, d, c)[0][0] == K['frame']).tolist(), [want], at)

    def test_a_bar_that_only_touches_a_cell_is_not_frame(self):
        k, d, c = self.points()
        k[:4, 10:12] = K['frame']
        self.assertEqual(cells(k, d, c)[0][0, 1], K['glass'])

    def test_a_level_bar_counts_as_an_upright_one(self):
        k, d, c = self.points(3, 1)
        k[11:13] = K['frame']
        self.assertEqual(cells(k, d, c)[0][:, 0].tolist(), [K['glass'], K['frame'], K['glass']])

    def test_a_thin_line_of_trim_is_not_kept(self):
        k, d, c = self.points()
        k[:, 10:12] = K['trim']
        self.assertEqual(cells(k, d, c)[0][0, 1], K['glass'])

    def test_half_a_cell_goes_to_the_larger_share(self):
        k, d, c = self.points()
        k[:, 8:13], d[:, 8:13] = K['wall'], 0
        kind, out, _ = cells(k, d, c)
        self.assertEqual((kind[0, 1], out[0, 1]), (K['wall'], 0))


class Front(unittest.TestCase):
    def test_a_known_window(self):
        m = flat()
        m.hole(1, 2, 1, 2)
        m.box(1, 2, 1, 2, -.2, -.2, 'glass', 'glass', DARK)
        for a0, a1 in ((.9, 1), (2, 2.1)):
            m.box(a0, a1, 1, 2, 0, .1, 'trim', 'gloss', TRIM)
        kind, out, col = cells(*look(m.close(), .5))
        self.assertEqual(kind.shape, (35, 40))
        want = np.full((35, 40), K['wall'])
        want[:5] = NOT
        want[15:25, 10:20] = K['glass']
        want[15:25, 9] = want[15:25, 20] = K['trim']
        np.testing.assert_array_equal(kind, want)
        self.assertEqual({int(v) for v in out[want == K['glass']]}, {-2})
        self.assertEqual({int(v) for v in out[want == K['trim']]}, {1})
        self.assertEqual({int(v) for v in out[want == K['wall']]}, {0})
        np.testing.assert_allclose(col[want == K['wall']].mean(0), WALL, atol=.002)
        self.assertEqual(float(col[:5].max()), 0)

    def test_a_door_at_the_wall_plane_is_a_door_and_not_set_in(self):
        h, m = house(), flat()
        h.door(m, 1, 2, 0, 2.2, 0, 'plain', False, WALL)
        kind, out, _ = cells(*look(m.close(), 0))
        self.assertTrue((kind[10:30, 12:18] == K['door']).mean() > .9)
        self.assertTrue((out[10:30, 12:18] == 0).all())

    def test_a_door_in_a_recess_is_set_in(self):
        h, m = house(), flat()
        h.door(m, 1, 2, 0, 2.2, 1.2, 'plain', False, WALL)
        kind, out, _ = cells(*look(m.close(), 0))
        self.assertEqual(int(np.median(out[kind == K['door']])), -12)

    def test_painted_windows_are_wall(self):
        from styles import mural
        m, atlas = flat(), Atlas()
        m.box(1, 3, .5, 2.5, .003, .003, 'wall', 'image', WALL, im=atlas.add(mural(np.random.default_rng(1), 2, 2)))
        kind, out, col = cells(*look(m.close(), 0, atlas))
        self.assertEqual(set(kind.ravel().tolist()), {K['wall']})
        self.assertFalse(out.any())
        self.assertGreater(col[5:25, 10:30].astype(float).std(), .02)      # but in the colours of the paint

    def test_parts_are_mitred_round_a_corner(self):
        m = Mass([(0, -4), (0, 0), (5, 0)], 0, 3)
        a, b = m.fold(0, np.array([4.]), np.array([.5])), m.fold(1, np.array([4.]), np.array([.5]))
        np.testing.assert_allclose(a, b)
        np.testing.assert_allclose(a, [[-.5, .5]])

    def test_faces_look_out(self):
        m = flat()
        m.box(1, 2, 1, 2, 0, .1, 'trim', 'paint', TRIM)
        m.poly([(1, 1), (2, 1), (1.5, 2)], 0, .1, 'trim', 'paint', TRIM)
        m.poly([(1.5, 2), (2, 1), (1, 1)], 0, .1, 'trim', 'paint', TRIM)
        m.prof(1, 2, [(0, 1), (.1, 1), (.1, 2), (0, 2)], 'trim', 'paint', TRIM)
        for p in m.parts:
            v, polys = prism(m, p)
            mid = v.mean(0)
            for q in polys:
                c = v[q]
                n = sum(np.cross(c[i] - c[0], c[i + 1] - c[0]) for i in range(1, len(q) - 1))
                self.assertGreater(n @ (c.mean(0) - mid), -1e-9, (p['shape'], q))


class Ornament(unittest.TestCase):
    def seen(self, hang, wide=4., high=4., above=0, **kw):
        h, m = house(**kw), flat(wide, high)
        h.wall = ('paint', WALL)
        hang(h, m)
        return cells(*look(m.close(), above, h.atlas))

    def test_a_column_is_trim_as_far_out_as_it_stands(self):
        kind, out, _ = self.seen(lambda h, m: orn.column(h, m, 2.05, 0, 3, .3, .4, kind='round'))
        self.assertTrue((kind[15:35, 20] == K['trim']).all())
        self.assertEqual(int(np.median(out[15:35, 20])), 7)      # its back .4 out, its middle .55, its face .68
        self.assertTrue((kind[15:35, :17] == K['wall']).all())

    def test_every_frieze_is_one_field_of_trim(self):
        for k in orn.FRIEZES:
            kind, out, _ = self.seen(lambda h, m: orn.frieze(h, m, 1, 3, 1, 1.5, k))
            self.assertTrue((kind[25:30, 10:30] == K['trim']).all(), k)
            self.assertEqual(int((kind == K['trim']).sum()), 100, k)
            self.assertLessEqual(out[25:30, 10:30].max(), 1, k)

    def test_heads_brackets_and_belts_stand_out_and_stay_in_place(self):
        for k in ('triangle', 'arc', 'broken', 'crest'):
            kind, out, _ = self.seen(lambda h, m: orn.pediment(h, m, 1, 3, 2, k, .2, .5))
            on = np.argwhere(kind == K['trim'])
            self.assertTrue(len(on) > 25 and on[:, 1].min() >= 10 and on[:, 1].max() < 30 and on[:, 0].max() < 20, k)
            self.assertEqual(int(out[kind == K['trim']].max()), 2, k)
        kind, out, _ = self.seen(lambda h, m: orn.bracket(m, 2, 2, .2, .5, .4, TRIM))
        self.assertTrue((kind[21:24, 20:22] == K['trim']).all())
        self.assertGreater(out[20, 20], out[24, 20])      # it reaches further out the higher it is
        kind, _, _ = self.seen(lambda h, m: orn.belt(h, m, [0], 2, 'teeth', .2))
        self.assertTrue((kind[19] == K['trim']).all())

    def test_a_porch_carries_its_work_out_with_it(self):
        for seed in range(6):
            kind, out, _ = self.seen(lambda h, m: orn.porch(h, m, 1, 3, 0, 2.5, 1.), seed=seed)
            self.assertGreaterEqual(int(np.median(out[13:14, 12:28])), 10, seed)

    def test_the_sky_shows_between_balusters(self):
        kind, out, _ = self.seen(lambda h, m: orn.balusters(h, m, .5, 3.5, 4, .9), above=1.3)
        rows = kind[6:10, 8:32]
        self.assertTrue((rows == K['opening']).any() and (rows == K['trim']).any())
        self.assertTrue((kind[:3] == NOT).all())

    def test_a_parapet_is_wall_against_the_sky(self):
        for k in ('step', 'curve', 'gable', 'teeth'):
            kind, _, _ = self.seen(lambda h, m: orn.parapet(h, m, 0, k), above=1.4)
            self.assertTrue((kind[:14] == K['wall']).any() and (kind[:14] == NOT).any(), k)

    def test_close_bars_are_one_sheet(self):
        for hang in (lambda h, m: h.bars(m, 1, 2, 1, 2, .05), lambda h, m: h.folding(m, 1, 2, 1, 2, .05), lambda h, m: h.rail(m, 1, 2, .94, 1.06, .05, .12)):
            kind, _, _ = self.seen(hang)
            self.assertTrue((kind[20:30, 10:20] == K['metalwork']).all())

    def test_a_dark_way_in_is_an_opening(self):
        for seed in range(8):
            kind, out, _ = self.seen(lambda h, m: h.entry(m, 1, 2.5, 0, 2.2, .8), seed=seed)
            on = kind[20:, 12:23] == K['opening']
            self.assertGreater(on.mean(), .7)
            self.assertEqual(set(out[20:, 12:23][on].tolist()), {-8})

    def test_cloth_hides_the_wall_and_is_no_part_of_it(self):
        """Flags and bunting are drawn and never answered; a lettered banner is a sign and nothing else is."""
        drawn = signs = 0
        for seed in range(60):
            h, m = house(seed), flat(6, 5)
            m.start = np.array([-1., 0, 6, 7])      # as a front between its two sides
            m.length = np.array([1., 6, 1])
            cloth(h, m, False)
            for p in m.parts:
                if p['mat'] == MAT['cloth']:
                    self.assertIsNone(p['kind'])
                    drawn += 1
                self.assertIn(p['kind'], (None, K['sign'], K['opening']))
                signs += p['kind'] == K['sign']
        self.assertTrue(drawn and signs)

    def test_letters_are_a_sign_in_their_own_colour(self):
        kind, _, col = self.seen(lambda h, m: h.letters(m, 1, 3, 1, 1.3, .01, 'MARKET', (250, 240, 30)))
        on = kind == K['sign']
        self.assertGreater(on.sum(), 20)
        np.testing.assert_allclose(col[on].mean(0), lin(250, 240, 30), atol=.02)

    def test_letters_have_nothing_between_them(self):
        h, m = house(), flat()
        h.letters(m, 1, 3, 1, 1.3, .01, 'MARKET', (250, 240, 30))
        x, y, w, high = m.parts[-1]['im']
        solid = h.atlas.clear[y:y + high, x:x + w]
        self.assertTrue(.1 < (solid > 128).mean() < .7)
        self.assertTrue((h.atlas.img[y:y + high, x:x + w] == (250, 240, 30)).all())


class Streets(unittest.TestCase):
    def test_no_style_rules(self):
        self.assertAlmostEqual(sum(STYLES.values()), 1)
        self.assertLess(max(STYLES.values()), .25)
        turn = [synth.build(synth.EVEN + i)['masses'][0].style for i in range(len(STYLES))]
        self.assertEqual(sorted(turn), sorted(f.__name__ for f in STYLES))

    def test_every_style_holds_together(self):
        for style in STYLES:
            for seed in range(6):
                atlas, mesh = Atlas(), Mesh()
                for m in front(np.random.default_rng(seed), atlas, 0., style):
                    kind, out, col = cells(*look(m, 0, atlas))
                    self.assertTrue(np.isfinite(col).all() and col.min() >= 0 and col.max() <= 1)
                    self.assertGreater((kind == K['wall']).sum() + (kind == NOT).sum(), 0)
                    mesh.mass(m)
                a = mesh.arrays()
                self.assertEqual(a['sizes'].sum(), len(a['loops']))
                self.assertLess(a['loops'].max(), len(a['v']))

    def test_no_two_parts_share_a_front_face(self):
        """Faces in one place draw black: two lintels that overlapped left a dark notch between them."""
        for style in STYLES:
            for seed in range(12):
                for m in front(np.random.default_rng(seed), Atlas(), 0., style):
                    b = np.array([(*p['a'], *p['y'], p['d'][1]) for p in m.parts if p['shape'] == 'box' and p['mat'] is not None], float).reshape(-1, 5)
                    wide = np.minimum(b[:, None, 1], b[None, :, 1]) - np.maximum(b[:, None, 0], b[None, :, 0])
                    tall = np.minimum(b[:, None, 3], b[None, :, 3]) - np.maximum(b[:, None, 2], b[None, :, 2])
                    same = np.triu((abs(b[:, None, 4] - b[None, :, 4]) < 3e-6) & (wide > .02) & (tall > .02), 1)
                    self.assertFalse(same.any(), (style, seed, b[np.argwhere(same)[:1]].round(3).tolist(), int(same.sum())))

    def test_nothing_indoors_comes_out_through_a_wall(self):
        indoors = {MAT[k] for k in ('room', 'lit', 'blind', 'curtain')}
        for style in STYLES:
            for seed in range(12):
                for m in front(np.random.default_rng(seed), Atlas(), 0., style):
                    shape = (m.line * 1000).astype(np.int32)
                    for p in m.parts:
                        if p['mat'] in indoors:
                            v, _ = prism(m, p)
                            for x, d in m.fold(m.face((v[:, 0].min() + v[:, 0].max()) / 2), v[:, 0], v[:, 2]):
                                self.assertGreater(cv2.pointPolygonTest(shape, (x * 1000, d * 1000), True), -2, (style.__name__, seed))

    def test_a_seed_gives_one_street(self):
        a, b = synth.build(11), synth.build(11)
        np.testing.assert_array_equal(a['mesh'].arrays()['v'], b['mesh'].arrays()['v'])
        self.assertEqual(synth.choose(a), synth.choose(b))

    def test_many_seeds_build_and_are_seen(self):
        for seed in (140, 471, *range(500, 520)):      # the first two have a tree whose stem is most of its height
            with self.subTest(seed=seed):
                views = synth.choose(synth.build(seed))
                self.assertTrue(6 <= len(views) <= 12)
                for v in views:
                    x0, y0, x1, y1 = v['box']
                    self.assertTrue(0 <= x0 < x1 <= synth.PANO and 0 <= y0 < y1 <= synth.PANO // 2)

    def test_the_wall_line_moves_as_far_as_it_says(self):
        spec = synth.build(3)['spec']
        for seed in range(20):
            got, off = synth.crooked(spec, np.random.default_rng(seed))
            self.assertTrue(.02 <= abs(off) <= .08)
            p, q = (np.array(s['masses'][0]['front']) for s in (spec, got))
            self.assertLess(np.abs(np.hypot(*(p - q).T) - abs(off)).max(), .08)

    def test_an_exr_is_read(self):
        h, w = 3, 5
        img = np.arange(h * w * 3, dtype='<f2').reshape(h, w, 3)
        ch = b''.join(n + b'\0' + (1).to_bytes(4, 'little') + bytes(4) + (1).to_bytes(4, 'little') * 2 for n in (b'B', b'G', b'R')) + b'\0'
        win = np.array([0, 0, w - 1, h - 1], '<i4').tobytes()
        head = b'v/1\x01' + bytes([2, 0, 0, 0]) + b''.join(n + b'\0' + t + b'\0' + len(v).to_bytes(4, 'little') + v for n, t, v in
                                                          ((b'channels', b'chlist', ch), (b'compression', b'compression', b'\0'), (b'dataWindow', b'box2i', win))) + b'\0'
        body = b''.join(np.int32([y, w * 6]).tobytes() + img[y].T[::-1].tobytes() for y in range(h))
        with tempfile.TemporaryDirectory() as d:
            p = pathlib.Path(d) / 'a.exr'
            p.write_bytes(head + bytes(8 * h) + body)
            np.testing.assert_array_equal(synth.exr(p), img)

    def test_a_plain_wall_is_as_mottled_as_a_photographed_one(self):
        """Real views at 2 cm a pixel hold 1.9 to 5.3 levels of fine texture in their quietest parts. The first sheets held .9."""
        got = []
        for seed in range(12):
            r = np.random.default_rng(seed)
            img = synth.film(np.full((300, 300, 3), .3, np.float32), r, np.ones(3), .16, 1.)
            grey = cv2.resize(img, None, fx=.625, fy=.625, interpolation=cv2.INTER_AREA).mean(-1)[20:-20, 20:-20]
            got.append((grey - cv2.GaussianBlur(grey, (0, 0), 1.5)).std())
        self.assertTrue(1.9 < np.median(got) < 5.3, np.median(got))

    def test_a_sky_is_smoother_than_a_wall(self):
        """Walls and sky once came out with one grain. A camera leaves the sky smooth, and the edge between them sharp."""
        sky = np.zeros((300, 300), bool)
        sky[:150] = True
        for seed in range(8):
            img = synth.film(np.where(sky[..., None], .9, .3).astype(np.float32) * np.ones(3, np.float32), np.random.default_rng(seed), np.ones(3), .16, 1., sky).astype(np.float32).mean(-1)
            fine = img - cv2.GaussianBlur(img, (0, 0), 1.5)
            self.assertLess(fine[20:120, 20:-20].std(), .6 * fine[180:280, 20:-20].std(), seed)

    def test_an_edge_is_looked_for_where_its_depth_puts_it(self):
        """A board 30 cm out of the wall, drawn by hand as a camera to the right and below would see it."""
        h, w, n = 20, 20, 3
        kind, put, col = np.ones((h, w), np.uint8), np.zeros((h, w), np.int8), np.full((h, w, 3), .05, np.float16)
        kind[5:15, 5:15], put[5:15, 5:15], col[5:15, 5:15] = 2, n, .8
        q = np.array([.5, -.5, np.sqrt(.5)])
        ray = np.broadcast_to(q, (1, h, w, 3)).astype(np.float16)
        by = round(n * PX * .5 / np.sqrt(.5))      # to the left, as the camera is to the right; and up, as it is below
        img = np.full((h * PX, w * PX, 3), 60, np.uint8)
        img[5 * PX - by:15 * PX - by, 5 * PX - by:15 * PX - by] = 200
        s = {'rgb': img[None], 'seen': np.ones((1, h * PX, w * PX), bool), 'ray': ray, 'kind': kind, 'out': put, 'colour': col}
        off, weak, _ = synth.check(s, 0)
        self.assertEqual((len(off), weak), (4, 0))
        self.assertLess(np.abs(off).max(), 2)
        for far in (0, 12):      # and a label moved by 12 pixels is found out
            s['rgb'] = np.roll(img, far, 1)[None]
            off, *_ = synth.check(s, 0)
            self.assertEqual((np.abs(off) > PX).sum(), 2 if far else 0)


@unittest.skipUnless(shutil.which(BLENDER), 'no Blender here')
class Drawn(unittest.TestCase):
    def test_light_reaches_a_curtain_behind_a_pane(self):
        """Two white cards under an even sky, one behind glass. The pane once held back nine tenths of the light."""
        m, mesh = Mass([(-3, 0), (3, 0)], 0, 3), Mesh()
        for a in (0, 3):
            m.box(a, a + 3, 0, 3, -.06, -.06, None, 'paint', (.8, .8, .8))
        m.box(0, 3, 0, 3, 0, 0, 'glass', 'glass', DARK)
        mesh.mass(m)
        R = [[1, 0, 0], [0, -1, 0], [0, 0, -1]]
        light = {'seed': 1., 'cloud': 3., 'grey': 1., 'sky': 1., 'sun': 0., 'zenith': [1, 1, 1], 'horizon': [1, 1, 1]}
        with tempfile.TemporaryDirectory() as d:
            p = pathlib.Path(d) / '0'
            p.mkdir()
            np.savez(p / 'scene.npz', **mesh.arrays())
            cv2.imwrite(str(p / 'atlas.png'), np.zeros((4, 4, 3), np.uint8))
            (p / 'scene.json').write_text(json.dumps({'light': light, 'views': [{'c': [0, 1.5, 4], 'R': R, 'pano': [512, 256], 'box': [200, 110, 312, 146]}]}))
            (p / 'ready').touch()
            (pathlib.Path(d) / 'last').touch()
            subprocess.run([BLENDER, '-b', '--factory-startup', '-P', str(synth.HERE / 'synth_render.py'), '--', d, '64'], check=True, capture_output=True, timeout=120)
            img, far = synth.exr(p / '0-c.exr').mean(-1), synth.exr(p / '0-d.exr')[..., 0]
        # what the pane mirrors is an even sky of 1, a ninth of it at most: take it off before comparing the cards
        behind, bare = np.median(img[8:28, 25:45]) - .13, np.median(img[8:28, 67:87])
        self.assertGreater(behind / bare, .4)
        self.assertLess(abs(far[18, 56] - 4), .1)      # and distance is along the ray, in metres


if __name__ == '__main__':
    unittest.main()
