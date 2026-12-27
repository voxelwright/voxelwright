"""Private FAR pilots must be confined to surveyed, previously owned columns."""
import json
from pathlib import Path
from tempfile import TemporaryDirectory
import subprocess
import unittest
from unittest.mock import patch

import numpy as np
from shapely import box

import bake
import towers


class TowerTest(unittest.TestCase):
    def setUp(self):
        self.root = box(10, 10, 70, 70)
        self.plan = [
            dict(parent=None, top=204, ring=[]),
            dict(parent=0, top=335, ring=[[20, 20], [20, 60], [60, 60], [60, 20]]),
            dict(parent=1, top=381, ring=[[30, 30], [30, 50], [50, 50], [50, 30]]),
        ]
        self.x = np.arange(5, 85, 10)
        self.h = np.full((8, 8), 26)
        self.ids = np.ones_like(self.h)
        self.floor = np.full_like(self.h, 3)
        self.protected = np.zeros_like(self.h, dtype=bool)

    def apply(self, plans):
        towers.apply(plans, self.x, self.x, self.h, self.floor, self.ids, [self.protected], np.ones_like(self.protected))

    def test_empty_and_injected(self):
        self.apply({})
        np.testing.assert_array_equal(self.h, 26)
        self.apply({1: towers.levels(self.root, 30, self.plan)})
        expected = np.full_like(self.h, 26)
        expected[1:7, 1:7] = 20
        expected[2:6, 2:6] = 34
        expected[3:5, 3:5] = 38
        np.testing.assert_array_equal(self.h, expected)

    def test_exclusions_and_neighbour_wall(self):
        self.ids[3, 3] = 2
        self.h[3, 3] = 50
        self.ids[1, 3] = 0
        self.floor[1, 5] = 21
        self.protected[4, 4] = True
        self.apply({1: towers.levels(self.root, 30, self.plan)})
        self.assertEqual(self.h[3, 3], 50)
        for z, x in [(2, 3), (4, 3), (3, 2), (3, 4), (1, 3), (1, 5), (4, 4)]:
            self.assertEqual(self.h[z, x], 26)
        self.assertEqual(self.h[5, 5], 34)

    def test_invalid_child(self):
        for change in [dict(parent=1), dict(parent=False), dict(top=200), dict(top=2**32),
                       dict(ring=[[0, 0], [10, 20], [10, 10]]), dict(ring=[])]:
            with self.subTest(change=change), self.assertRaises(ValueError):
                towers.levels(self.root, 30, [self.plan[0], self.plan[1] | change])

    def test_wedge_crossing_without_a_corner_inside(self):
        far = {'wedge': {'at': [-10, 2500], 'from': 87, 'to': 93, 'far': 800}}
        self.assertTrue(towers.protected(far, '0_0'))
        self.assertFalse(towers.protected(far, '4_4'))
        self.assertTrue(towers.protected({'landing': {'tiles': {'4_4': {}}}}, '4_4'))
        self.assertTrue(towers.protected({'landmarks': ['4_4']}, '4_4'))

    def test_survey_join_and_collision(self):
        # Synthetic projection in world decimetres, a single feature with a courtyard.
        rings = [[[20, 20], [100, 20], [100, 100], [20, 100], [20, 20]],
                 [[40, 40], [60, 40], [60, 60], [40, 60], [40, 40]]]
        feature = dict(geometry=dict(type='Polygon', coordinates=rings), properties=dict(gnd_min_m=4))
        key = towers.census.pack_key((20, 20, 100, 100))
        plan = dict(id=f'{key:016x}', base=30, tiers=self.plan[:1])
        with patch.object(towers.pyproj.Transformer, 'from_crs') as transform:
            transform.return_value.transform.side_effect = lambda x, z: (bake.E0 + x / 10, bake.N0 - z / 10)
            plans = towers.plans_for([feature], [plan], '0_0')
            heights = np.full((12, 12), 26)
            towers.apply(plans, np.arange(5, 125, 10), np.arange(5, 125, 10), heights, np.zeros_like(heights),
                         np.ones_like(heights), [], np.ones_like(heights, dtype=bool))
            self.assertEqual(heights[4, 4], 26)
            self.assertEqual(heights[3, 3], 20)
            for features, rows in [([feature, feature], [plan]), ([feature], [plan, plan]),
                                   ([feature], [plan | dict(base=31)])]:
                with self.assertRaises(ValueError):
                    towers.plans_for(features, rows, '0_0')

    def test_bake_and_pack(self):
        # Flat terrain with a single surveyed building, using the normal face writer.
        frame = dict(west=bake.E0, north=bake.N0)
        footprint = np.zeros((64, 64), dtype=np.int32)
        footprint[4:28, 4:28] = 1
        layers = dict(top_mm=np.where(footprint, 27000, 4000), count=np.ones_like(footprint),
                      multi=np.zeros_like(footprint), intensity=np.ones_like(footprint),
                      ground=np.full((17, 17), 4), footprint=footprint)
        square = '500.0_4249.0'
        plans = {1: towers.levels(self.root, 30, self.plan)}

        def inject(xs, zs, h, floor, ids, excluded, own, names):
            towers.apply(plans, xs, zs, h, floor, ids, excluded, own)

        def build(home, **kwargs):
            source = home / 'source'
            with (patch.object(bake, 'archive', return_value=__file__),
                  patch.object(bake, 'load', return_value=(frame, layers.__getitem__, [dict(properties={})])),
                  patch.object(bake, 'square_water', return_value=[]), patch.object(bake, 'named', return_value={}),
                  np.errstate(invalid='ignore')):
                bake.bake(square, cell=1.0, out=source, **kwargs)
            subprocess.run(['node', Path(__file__).with_name('pack.mjs'), '--out', home, '--squares', source,
                            '--place', home / 'none', '--heroes', home / 'none', '--plain-band1'],
                           check=True, capture_output=True)
            return json.loads((home / 'far.json').read_text())['tiles']['0_0']

        with TemporaryDirectory() as tmp:
            base = Path(tmp)
            old = build(base / 'full')
            self.assertEqual(build(base / 'tile', tile='0_0'), old)
            new = build(base / 'new', tile='0_0', adjust=inject)
            self.assertNotEqual(new, old)
            # Decode through the page codec and inspect the exposed setback and its inherited windows.
            words = []
            for rec in filter(None, new):
                body = (base / 'new' / rec['path']).read_bytes()
                self.assertNotIn(b'"delta":', body)
                flat = subprocess.check_output(['node', Path(__file__).with_name('codec.mjs')], input=body)
                words.extend(np.frombuffer(flat, '<u4').reshape(-1, 5))
            self.assertTrue(any((y >> 16, y & 65535, col >> 24) == (380, 340, 2)
                                for _, y, _, col, _ in words))
            self.assertEqual({y >> 16 for _, y, shape, _, bid in words if bid and not (shape >> 10 & 3)},
                             {200, 340, 380})

    def test_release_guard_and_relative_paths(self):
        far = dict(tiles={'0_0': [dict(path='far/a', bytes=1, sha256='old'), None],
                          '1_1': [dict(path='far/b'), None]},
                   landing=dict(tiles={'1_1': dict(path='landing/b')}))
        with TemporaryDirectory() as tmp:
            out = Path(tmp) / 'out'
            with self.assertRaises(ValueError):
                towers.overlay(far, '/release/', '0_0', [], [], Path(tmp), out)
            self.assertFalse(out.exists())
            (Path(tmp) / 'far').mkdir()
            (Path(tmp) / 'far/a').write_bytes(b'a')
            towers.overlay(far, '/release/', '0_0', far['tiles']['0_0'],
                           [dict(path='far/a', bytes=1, sha256='new'), None], Path(tmp), out)
            result = json.loads((out / 'far.json').read_text())
            self.assertEqual(result['tiles']['0_0'][0]['path'], 'far/a')
            self.assertEqual(result['tiles']['1_1'][0]['path'], '/release/far/b')
            self.assertEqual(result['landing']['tiles']['1_1']['path'], '/release/landing/b')
            self.assertEqual((out / 'far/a').read_bytes(), b'a')
            self.assertEqual(far['tiles']['0_0'][0]['sha256'], 'old')


if __name__ == '__main__':
    unittest.main()
