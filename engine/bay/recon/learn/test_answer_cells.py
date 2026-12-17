"""Only synthetic fronts are needed to check placement, cuts and provenance."""
import pathlib
import tempfile
import unittest

import numpy as np

import answer_cells as ac
import block
import cells
import labels
import shapes
import solid


class Answers(unittest.TestCase):
    def test_palette(self):
        for name, material in ac.MATERIAL.items():
            self.assertEqual(ac.packed(name, ac.TABLE[47]), material | 47 << 8 if material else 0)
        with self.assertRaises(ValueError):
            ac.packed('wall', [0, 0, np.nan])
        # An unused background colour may be undefined.
        self.assertEqual(ac.packed('not the building', [np.nan] * 3), 0)

    def test_one_hue_stays_one_hue(self):
        # Two browns of one brick wall (69 degrees) used to turn salmon (40) and yellow (92), two grey-greens grey and green.
        for pair in ((".621 .019 .051", ".702 .022 .057"), (".688 -.018 .007", ".670 -.020 -.001")):
            want = np.array([p.split() for p in pair], float)
            lab = ac.DRAWN[9][ac.packed(np.full(2, ac.K["wall"]), shapes.linear(want)) >> 8]
            turn = np.degrees([np.arctan2(*a[:0:-1]) - np.arctan2(*b[:0:-1]) for a, b in zip(lab, want)])
            self.assertLess(np.abs((turn + 180) % 360 - 180).max(), 12)
            self.assertGreater(np.hypot(lab[:, 1], lab[:, 2]).min(), .012)

    def test_a_front_names_each_paint_by_a_tint_of_its_own(self):
        rng = np.random.default_rng(1)
        lab = np.c_[rng.uniform(.3, .9, 90), rng.uniform(-.06, .06, (90, 2))]
        # Two that nobody can tell apart, and a pane.
        lab[1] = lab[0] + [.001, 0, 0]
        colour = shapes.linear(lab).astype(np.float16).reshape(9, 10, 3)
        kind = np.full((9, 10), ac.K['wall'], np.uint8)
        kind[3:] = ac.K['trim']
        kind[8] = ac.K['door']
        kind[0, 9] = ac.K['glass']
        own = ac.Own([dict(kind=kind, colour=colour)])
        made = ac.packed(kind, colour, own)
        table = dict(own.table)
        self.assertEqual(len(own.table), 88)
        self.assertNotIn(ac.LINING, table)
        self.assertEqual(made[0, 9], ac.packed('glass', colour[0, 9]))
        opaque = kind != ac.K['glass']
        code = np.array([table[t] for t in made[opaque] >> 8])
        paint = (np.stack([code >> s & 1023 for s in (0, 10, 20)], -1) / 1023) ** 2
        self.assertLess(np.linalg.norm(ac.oklab(paint) - ac.oklab(colour[opaque].astype(float)), axis=1).max(), .003)

    def test_escape_competes_for_a_fallback_tint_by_its_length(self):
        # Two near greys want the same tint. The bars cover about 500 cells,
        # five times the painted frame, even though they name their paint once.
        iron = np.full(3, .86 ** 3)
        bars = np.array([[x, 0, 1, x, 5, 1, 0, 0] for x in range(10)], float)
        sheet = dict(kind=np.full((10, 10), ac.K['frame']), colour=np.full((10, 10, 3), .84 ** 3),
                     bars=bars, iron=iron)
        own = ac.Own([sheet])
        tint = ac.packed('metalwork', iron, own) >> 8
        self.assertEqual(dict(own.table)[tint], ac.code(iron))
        self.assertLess(np.linalg.norm(ac.DRAWN[12][tint] - ac.oklab(iron)), .02)

    def test_slate_is_not_a_strong_blue(self):
        colour = labels.linear('#4d5772').astype(np.float16)
        want, got = ac.oklab(colour.astype(float)), ac.DRAWN[9][ac.packed('wall', colour) >> 8]
        self.assertLess(np.hypot(*got[1:]), np.hypot(*want[1:]) + .005)

    def test_sparse_volume_keeps_air_and_multiple_layers(self):
        spec = dict(origin=[0, 0], along=[1, 0], colours=block.PLAIN, marks=[],
                    masses=[dict(y=[0, 5], front=[[0, -2], [0, 0], [5, 0], [5, -2]])])
        xyz = np.array([[25, 22, z] for z in (2, -1, -2, -3)], np.int32)
        kinds = np.array([12, 0, 0, 11 | 32 << 8], np.int32)
        sources = np.array([1, 1, 3, 1], np.uint8)
        with tempfile.TemporaryDirectory() as folder:
            path = pathlib.Path(folder) / 'T.npz'
            np.savez(path, xyz=xyz, kinds=kinds, sources=sources)
            got = solid.solid(spec, [[0, 0], [50, 0], [50, -100], [0, -100]], 5, [], front=block.volume(path))
            c, k = cells.unpack(got['runs'])
            np.testing.assert_array_equal(c, xyz[::-1])
            np.testing.assert_array_equal(k, kinds[::-1])
            self.assertEqual(got['frontSources'], [0, 3, 0, 1])
            np.savez(path, xyz=xyz * 0, kinds=kinds, sources=sources)
            with self.assertRaisesRegex(ValueError, 'duplicate'):
                block.volume(path)

    def test_supplied_upper_course_retains_material_and_source(self):
        mass = dict(y=[0, 3], front=[[0, -2], [0, 0], [5, 0], [5, -2]])
        spec = dict(origin=[0, 0], along=[1, 0], colours=block.PLAIN, marks=[],
                    masses=[mass, dict(mass, y=[3, 6])])
        xyz = np.array([[23, 30, -1], [23, 31, -1]], np.int32)
        kind = np.array([9, 10], np.int32)
        sources = np.array([1, 1], np.uint8)
        made = solid.solid(spec, [[0, 0], [50, 0], [50, -100], [0, -100]], 6, [3],
                           front=(xyz, kind, sources))
        np.testing.assert_array_equal(cells.unpack(made['runs'])[1], [9, 10])
        self.assertEqual(made['frontSources'], [0, 2])

    def test_read_back_hand_built_bay_and_pane(self):
        # Return, bay, opposite return and a recessed light with a sash.
        m = dict(y=[2., 7.], front=[[0, -1], [0, 0], [1, 0], [1, .5], [4, .5], [4, 0], [5, 0], [5, -1]])
        marks = [dict(kind='window', mass=0, face=3, a=[.5, 2.5], y=[3., 4.], sash='sash', mullions=[.5]),
                 dict(kind='band', mass=0, face=3, a=[.3, 2.7], y=[4.5, 4.7], out=.2, colour='trim')]
        spec = dict(origin=[100, -100], along=[0, 2], colours=block.PLAIN, masses=[m], marks=marks)
        made = solid.solid(spec, [[1000, -1000], [1000, -950], [1100, -950], [1100, -1000]], 7, [])
        c, k = cells.unpack(made['runs'])
        answer, index = ac.unfold(spec, 0, c, k)
        # Check face coordinates independently against the strip, including
        # its returns. At 90 degrees, outward is -x.
        self.assertEqual(answer['kind'][34, 33], ac.K['glass'])
        self.assertEqual(answer['out'][34, 33], -1)
        self.assertEqual(answer['out'][24, 33], 2)
        np.testing.assert_array_equal(c[index[34, 33]], [996, 35, -982])
        np.testing.assert_array_equal(c[index[24, 33]], [993, 45, -982])
        (folded, kind, _), _ = ac.front(dict(spec, marks=[]), {0: answer})
        got = dict(zip(map(tuple, folded.tolist()), kind.tolist()))
        seen = index[index >= 0]
        self.assertGreater(len(seen), 3500)
        counts = ac.round_trip(spec, made['runs'])
        self.assertEqual(counts['surface'], {'total': len(seen), 'missing': 0, 'changed': 0})
        self.assertGreater(counts['all']['total'], len(seen))
        self.assertEqual(sum(got.get(tuple(c[i])) != k[i] for i in seen), 0)

    def test_cut_step_and_thin_materials(self):
        spec, a = example()
        # The recess is five cells deep. Its two jambs, head and sill
        # must meet the cut without leaving a slit into the room.
        a['kind'][4:8, 6:9] = ac.K['opening']
        a['out'][4:8, 6:9] = -5
        a['kind'][2:10, 12:17] = ac.K['glass']
        a['out'][2:10, 12:17] = -1
        a['kind'][:, 3] = ac.K['metalwork']
        a['out'][:, 3] = 2
        (xyz, k, _), _ = ac.front(spec, {0: a})
        got = dict(zip(map(tuple, xyz.tolist()), k.tolist()))
        for z in range(-5, 0):
            self.assertEqual(got[7, 5, z], 0)
            for x, y in [(5, 5), (9, 5), (7, 8), (7, 3)]:
                self.assertEqual(got[x, y, z] & 15, 9)
        self.assertNotIn((7, 5, -6), got)
        self.assertEqual(got[14, 5, -2] & 15, 11)
        self.assertNotIn((14, 5, -3), got)
        self.assertEqual([z for (x, y, z), v in got.items() if x == 3 and y == 6 and v & 15 == 12], [1])

    def test_framed_keeps_panes_clear_and_metal_thin(self):
        spec, a = example()
        a['kind'][:, 3:6] = ac.K['glass']
        a['out'][:, 3:6] = -1
        a['kind'][:, 8] = ac.K['metalwork']
        a['out'][:, 8] = 4
        a['kind'][:, -1] = ac.K['trim']
        a['out'][:, -1] = 2
        (xyz, k, src), _ = ac.front(spec, {0: a}, framed=True)
        row = {tuple(p): (value & 15, source) for p, value, source in zip(xyz, k, src)}
        self.assertEqual(row[4, 3, -1], (0, 1))
        self.assertEqual(row[4, 3, -2], (11, 1))
        for z in [-3, -4, -5]:
            self.assertEqual(row[4, 3, z], (0, ac.GUESSED))
        self.assertEqual([(z, mat) for (x, y, z), (mat, _) in row.items() if x == 8 and y == 3], [(3, 12)])
        self.assertEqual(row[19, 3, 1], (9, 1))
        self.assertEqual(row[19, 3, 0], (9, ac.GUESSED))
        self.assertEqual(((k & 15 == 12) & (src == 1)).sum(), 12)

    def test_bearing_keeps_every_read_cell_and_paints_the_room_dark(self):
        spec, a = example()
        a['kind'][:, 4:13] = ac.K['glass']
        a['out'][:, 3] = -4
        raw, _ = ac.front(spec, {0: a}, framed=True)
        fitted, report = ac.front(spec, {0: a}, framed=True, bearing=True)

        def measured(front):
            xyz, k, source = front
            return np.c_[xyz, k][source == 1]

        np.testing.assert_array_equal(measured(raw), measured(fitted))
        got = {tuple(p): (v, src) for p, v, src in zip(*fitted)}
        self.assertEqual(got[6, 6, -3][0], 0)
        self.assertEqual(got[6, 6, -6], (7 | 14 << 8, ac.GUESSED))
        self.assertEqual(got[4, 6, -4][0] & 15, 11)
        self.assertEqual(got[4, 6, -4][1], ac.GUESSED)
        self.assertGreater(report[0]['returns'], 0)
        self.assertGreater(report[0]['glass_edges'], 0)
        with self.assertRaisesRegex(ValueError, 'framed'):
            ac.front(spec, {0: a}, bearing=True)

    def test_display_has_one_unbroken_back_wall(self):
        spec, a = example()
        a['kind'][1:10, 1:19] = ac.K['glass']
        a['out'][1:10, 1:19] = -1
        (xyz, k, src), _ = ac.front(spec, {0: a}, framed=True, bearing=True)
        # Look through each pane, across three repetitions of the ties.
        # The first opaque cell must always be the same dark wall, set back.
        for x in range(1, 19):
            for y in range(2, 11):
                ray = (xyz[:, 0] == x) & (xyz[:, 1] == y)
                opaque = np.flatnonzero(ray & (k != 0) & ((k & 15) != 11))
                self.assertTrue(len(opaque))
                i = opaque[np.argmax(xyz[opaque, 2])]
                self.assertEqual((xyz[i, 2], k[i], src[i]), (-5, 7 | 14 << 8, ac.GUESSED))

    def test_bearing_does_not_close_a_walk_through_opening(self):
        spec, a = example()
        spec['masses'][0]['y'][1] = 2.4
        a = {k: np.tile(v, (2, 1) if v.ndim == 2 else (2, 1, 1)) for k, v in a.items()}
        a['kind'][:, 5:15] = ac.K['opening']
        a['out'][:, 5:15] = -5
        (xyz, k, _), _ = ac.front(spec, {0: a}, framed=True, bearing=True)
        self.assertFalse(k[(xyz[:, 0] >= 5) & (xyz[:, 0] < 15)].any())

    def test_bearing_supports_glass_steps_and_rail_backs(self):
        spec, a = example()
        a['kind'][2, 2:12] = ac.K['metalwork']
        a['out'][2, 2:12] = 6
        a['kind'][4:8, 4:17] = ac.K['glass']
        a['out'][4:8, 10:17] = -4
        a['kind'][8:, 6:9] = ac.K['opening']
        a['out'][8:, 6:9] = -9
        (xyz, k, src), _ = ac.front(spec, {0: a}, framed=True, bearing=True)
        got = {tuple(p): (v & 15, s) for p, v, s in zip(xyz, k, src)}
        self.assertEqual(got[6, 9, 5], (12, 1))
        self.assertEqual(got[6, 9, -3], (12, ac.GUESSED))
        self.assertEqual(got[9, 5, -1], (11, 1))
        self.assertEqual(got[9, 5, -3], (7, ac.GUESSED))
        self.assertEqual(got[7, 4, -8], (7, ac.GUESSED))
        self.assertEqual(got[7, 3, -8][0], 0)

    def test_wide_recess_and_clear_walk_through(self):
        spec, a = example()
        spec['masses'][0].update(y=[0., 2.4], front=[[0, 0], [4, 0]])
        a = {k: np.tile(v, (2, 2) if v.ndim == 2 else (2, 2, 1)) for k, v in a.items()}
        for height in (16, 20):
            a['kind'][-height:, 6:34] = ac.K['opening']
            a['out'][-height:, 6:34] = -9
            (xyz, k, src), report = ac.front(spec, {0: a}, framed=True, bearing=True)
            got = {tuple(p): (v & 15, s) for p, v, s in zip(xyz, k, src)}
            self.assertEqual(got[12, 8, -3][0], 0)
            self.assertEqual(got[20, 8, -10], (7, ac.GUESSED))
            if height == 16:
                self.assertEqual(got[20, 8, -3], (7, ac.GUESSED))
                self.assertGreater(report[0]['posts'], 0)
            else:
                self.assertEqual(report[0]['posts'], 0)
                self.assertFalse(k[(xyz[:, 0] >= 6) & (xyz[:, 0] < 34) & (xyz[:, 2] >= -9) & (xyz[:, 1] < 20)].any())

    def test_rounded_end_of_glass_return_has_a_cap(self):
        spec, a = example()
        spec['masses'][0]['front'] = [[0, -.5], [0, 0], [1, 0], [1, -.5]]
        a['kind'][:, :3] = ac.K['glass']
        (xyz, k, src), _ = ac.front(spec, {0: a}, framed=True, bearing=True)
        got = {tuple(p): (v & 15, s) for p, v, s in zip(xyz, k, src)}
        self.assertEqual(got[0, 6, -6], (11, 1))
        self.assertEqual(got[1, 6, -6], (7, ac.GUESSED))
        self.assertEqual(got[1, 6, -5][0], 0)

    def test_lining_stops_at_the_return(self):
        spec, a = example()
        spec['masses'][0]['front'] = [[0, -.5], [0, 0], [1, 0], [1, -.5]]
        (xyz, k, _), _ = ac.front(spec, {0: a}, framed=True, bearing=True)
        lining = k == (7 | 14 << 8)
        self.assertTrue(lining.any())
        self.assertFalse(lining[xyz[:, 2] < -5].any())

    def test_brackets_only_at_rail_ends_and_one_glass_riser(self):
        spec, a = example()
        a['kind'][2, 2:10] = ac.K['metalwork']
        a['out'][2, 2:10] = 4
        a['kind'][4:8, 4:17] = ac.K['glass']
        a['out'][4:8, 10:17] = -3
        (xyz, k, src), _ = ac.front(spec, {0: a}, framed=True)
        got = {tuple(p): (v & 15, s) for p, v, s in zip(xyz, k, src)}
        self.assertEqual(got[2, 9, 1], (12, ac.GUESSED))
        self.assertEqual(got[9, 9, 1], (12, ac.GUESSED))
        for x in range(3, 9):
            self.assertNotIn((x, 9, 1), got)
            self.assertEqual(got[x, 9, 3], (12, 1))
        self.assertEqual(got[8, 5, -2][0], 0)
        self.assertEqual(got[9, 5, -1], (11, 1))
        for z in (-2, -3, -4):
            self.assertEqual(got[9, 5, z], (11, ac.GUESSED))
        self.assertEqual(got[10, 5, -4], (11, 1))
        self.assertEqual(got[10, 5, -5][0], 0)

    def test_no_wall_donor_or_entirely_unknown(self):
        spec, a = example()
        a['kind'].fill(ac.K['unknown'])
        a['kind'][0, 1] = ac.K['opening']
        a['out'][0, 1] = -2
        (xyz, k, src), report = ac.front(spec, {0: a})
        self.assertEqual(report[0]['unknown'], 239)
        wall = xyz[:, 1] < 11
        self.assertTrue((k[wall] == (9 | block.PLAIN['wall'][1] << 8)).all())
        self.assertTrue((src[wall] == ac.GUESSED).all())
        self.assertEqual((k == 0).sum(), 2)

    def test_fill_and_fallback_preserve_mass_numbers(self):
        spec, a = example()
        a['kind'][0, 0] = 0
        a['kind'][7, 10:13] = ac.K['not the building']
        a['out'][7, 10:13] = 100
        a['colour'][7, 10:13] = np.nan
        m = spec['masses'][0]
        spec['masses'].append(dict(m, y=[1.2, 2.4]))
        survey = dict(spec, id='T', masses=[dict(m, slab=True), *spec['masses']])
        with tempfile.TemporaryDirectory() as folder:
            np.savez(pathlib.Path(folder) / 'T-1.npz', **a)
            (xyz, kinds, src), report, _ = block.answered(survey, spec, pathlib.Path(folder))
        self.assertEqual(spec['colours']['wall'], [9, 47])
        self.assertEqual(block.PLAIN['wall'], [9, 4])
        self.assertEqual(report, {1: {'unknown': 1, 'not the building': 3}, 2: {'plain': True}})
        at = (xyz == [11, 4, -1]).all(1)
        self.assertEqual(kinds[at].item(), 9 | 47 << 8)
        self.assertEqual(src[at].item(), ac.GUESSED)
        self.assertTrue((src[xyz[:, 1] >= 12] == ac.GUESSED).all())

    def test_diagonal_rib_is_connected(self):
        from scipy.ndimage import label
        spec, a = example()
        spec['along'] = [1, 1]
        a['kind'][5, 9] = ac.K['sign']
        a['out'][5, 9] = 10
        (xyz, kinds, _), _ = ac.front(spec, {0: a})
        cross = xyz[(xyz[:, 1] == 6) & (kinds != 0)][:, [0, 2]]
        self.assertGreater(np.ptp(cross[:, 1] - cross[:, 0]), 14)
        mask = np.zeros(np.ptp(cross, axis=0) + 1, bool)
        mask[tuple((cross - cross.min(0)).T)] = True
        self.assertEqual(label(mask)[1], 1)

    def test_refuse_misaligned_or_invalid_sheet(self):
        spec, a = example()
        with self.assertRaisesRegex(ValueError, 'sheet'):
            ac.front(spec, {0: dict(a, colour=a['colour'][:-1])})
        with self.assertRaisesRegex(ValueError, 'kinds'):
            ac.front(spec, {0: dict(a, kind=a['kind'] + 100)})


def example():
    spec = dict(origin=[0, 0], along=[1, 0], colours=block.PLAIN, marks=[],
                masses=[dict(y=[0., 1.2], front=[[0, 0], [2, 0]])])
    return spec, dict(kind=np.full((12, 20), ac.K['wall'], np.uint8), out=np.zeros((12, 20), np.int8),
                      colour=np.tile(ac.TABLE[47], (12, 20, 1)).astype(np.float16))


if __name__ == '__main__':
    unittest.main()
