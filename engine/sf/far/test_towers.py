"""A selection's skyline: only surveyed, previously owned columns may change, and only to the selection's own tiers."""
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

# What `building_rules read` prints: a podium, a shaft and a deck on it, in cells at (1, 1) to (7, 7) metres.
ROWS = """tower {key} 30 204
v 10 10 1
v 70 10 0
v 70 70 0
v 10 70 4
tier 0 335 20 20 20 60 60 60 60 20
tier 1 381 30 30 30 50 50 50 50 30
"""
KEY = f'{towers.census.pack_key((10, 10, 70, 70)):016x}'


class TowerTest(unittest.TestCase):
    def setUp(self):
        self.tower = towers.read_towers(ROWS.format(key=KEY))[KEY]
        self.layers = towers.layers_of(self.tower)
        self.x = np.arange(5, 85, 10)
        self.h = np.full((8, 8), 26)
        self.ids = np.ones_like(self.h)
        self.floor = np.full_like(self.h, 3)
        self.protected = np.zeros_like(self.h, dtype=bool)

    def apply(self):
        for r, c, top in towers.edits_of(self.layers, 1, self.x, self.x, self.h.copy(), self.floor, self.ids, [self.protected]).values():
            self.h[r, c] = top

    def test_heights_are_the_selections_tiers(self):
        self.apply()
        expected = np.full_like(self.h, 26)
        expected[1:7, 1:7] = 20
        expected[2:6, 2:6] = 34
        expected[3:5, 3:5] = 38
        np.testing.assert_array_equal(self.h, expected)
        with self.assertRaises(ValueError):
            towers.read_towers('plan 0 0 0')

    def test_exclusions_and_neighbour_wall(self):
        self.ids[3, 3] = 2
        self.h[3, 3] = 50
        self.ids[1, 3] = 0
        self.floor[1, 5] = 21
        self.protected[4, 4] = True
        self.apply()
        self.assertEqual(self.h[3, 3], 50)
        for z, x in [(2, 3), (4, 3), (3, 2), (3, 4), (1, 3), (1, 5), (4, 4)]:
            self.assertEqual(self.h[z, x], 26)
        self.assertEqual(self.h[5, 5], 34)

    def test_survey_join(self):
        # Synthetic projection in world decimetres, a single feature with a courtyard.
        rings = [[[20, 20], [100, 20], [100, 100], [20, 100], [20, 20]],
                 [[40, 40], [60, 40], [60, 60], [40, 60], [40, 40]]]
        verts = [[20, 20, 0], [100, 20, 0], [100, 100, 0], [20, 100, 4], [40, 40, 0], [60, 40, 0], [60, 60, 0], [40, 60, 4]]
        key = f'{towers.census.pack_key((20, 20, 100, 100)):016x}'
        tower = dict(base=30, root=verts, tiers=[(None, 204, None)])
        feature = dict(geometry=dict(type='Polygon', coordinates=rings), properties=dict(gnd_min_m=4))
        # The same bounds, and so the same key, with a corner of the building gone.
        notched = [[20, 20, 0], [100, 20, 0], [100, 60, 0], [60, 60, 0], [60, 100, 0], [20, 100, 4]]
        several = dict(geometry=dict(type='MultiPolygon', coordinates=[rings, [[[0, 0], [5, 0], [5, 5]]]]), properties=dict(gnd_min_m=4))
        with patch.object(towers.pyproj.Transformer, 'from_crs') as transform:
            transform.return_value.transform.side_effect = lambda x, z: (bake.E0 + x / 10, bake.N0 - z / 10)
            self.assertEqual(towers.join([dict(feature, properties={'gnd_min_m': 9}, geometry=dict(type='Polygon', coordinates=[rings[1]])), feature], {key: tower}),
                             ({key: 2}, {}))
            for features, change, why in [([feature, feature], {}, 'ambiguous'), ([several], {}, 'ambiguous'),
                                          ([feature], dict(base=31), 'base'), ([feature], dict(root=notched), 'outline')]:
                found, refused = towers.join(features, {key: tower | change})
                self.assertEqual(found, {})
                self.assertIn(why, refused[key])
        shape = towers.layers_of(tower)[0][0]
        self.assertEqual(shape.area, 80 * 80 - 20 * 20)

    def test_places_that_keep_their_skyline(self):
        far = dict(tiles={'0_0': [], '1_0': []}, ground=['0_0', '1_0'],
                   wedge={'at': [-10, 2500], 'from': 87, 'to': 93, 'far': 800})
        at = lambda x, z: (f'{towers.census.pack_key((x, z, x + 100, z + 100)):016x}',
                           dict(root=[[x, z, 0], [x + 100, z, 0], [x + 100, z + 100, 0], [x, z + 100, 4]]))
        self.assertEqual(towers.place_reason(far, *at(4000, 2450)), 'photographed view')
        self.assertIsNone(towers.place_reason(far, *at(4000, 1000)))
        self.assertEqual(towers.place_reason(far, *at(9950, 1000)), 'outside the surveyed tiles')
        self.assertEqual(towers.place_reason(far | dict(landmarks=['0_0']), *at(4000, 1000)), 'outside the surveyed tiles')
        # The first view is a lens, with no end: 25 degrees tall and square looks 12.5 to each side of its bearing.
        cut = dict(eye=[-10, 900, 2500], yaw=np.pi / 2, fov=25, size=[100, 100], tiles={'1_0': {}})
        self.assertEqual(towers.place_reason(dict(far, landing=cut, wedge=None), *at(4000, 1800)), 'first view')
        self.assertIsNone(towers.place_reason(dict(far, landing=cut, wedge=None), *at(4000, 1000)))
        self.assertEqual(towers.place_reason(dict(far, landing=cut, wedge=None), *at(6000, 200)), 'first view')

    def test_tiles_and_squares(self):
        key = lambda *b: f'{towers.census.pack_key(b):016x}'
        self.assertEqual(towers.tiles_of(key(504_000, 665_100, 504_500, 665_400)), {'100_133'})
        self.assertEqual(towers.tiles_of(key(504_000, 664_900, 504_995, 665_400)), {'100_132', '100_133', '101_132', '101_133'})
        self.assertEqual(towers.squares_of('100_133'), {'549.7_4182.5'})
        self.assertEqual(towers.squares_of('101_133'), {'549.7_4182.5', '550.7_4182.5'})

    def test_two_squares_must_agree_at_their_seam(self):
        # The seam between the two squares is x = 507000.
        a, b, z = '549.7_4182.5', '550.7_4182.5', 670_005
        whole = {(x, z): (0, 0, 30) for x in range(506_905, 507_100, 10)}
        self.assertTrue(towers.meets({a: whole, b: whole}))
        self.assertTrue(towers.meets({a: whole, b: {k: v for k, v in whole.items() if k[0] > 506_980}}), 'each needs only its side')
        self.assertFalse(towers.meets({a: whole, b: {k: v for k, v in whole.items() if k[0] != 507_005}}))
        self.assertFalse(towers.meets({a: whole, b: whole | {(506_995, z): (0, 0, 31)}}))

    def test_band_layout(self):
        def body(head):
            head = json.dumps(head).encode()
            return b'FAR1' + len(head).to_bytes(4, 'little') + head
        key = f'{towers.census.pack_key((100, 100, 200, 200)):016x}'
        with TemporaryDirectory() as tmp:
            folder = Path(tmp)
            for head, plain in [(dict(grouped=True), True), (dict(grouped=True, delta=1), False)]:
                (folder / 'a').write_bytes(body(head))
                self.assertEqual(towers.plain_band1(folder, dict(tiles={'0_0': [None, dict(path='a'), None]}), {key: {}}), plain)
            for tiles in [{}, {'0_0': [dict(path='a'), None, None]}]:
                with self.assertRaisesRegex(ValueError, 'nothing to replace'):
                    towers.plain_band1(folder, dict(tiles=tiles), {key: {}})

    def test_bake_and_pack(self):
        # Flat terrain with a single surveyed building, using the normal face writer.
        frame = dict(west=bake.E0, north=bake.N0)
        footprint = np.zeros((64, 64), dtype=np.int32)
        footprint[4:28, 4:28] = 1
        layers = dict(top_mm=np.where(footprint, 27000, 4000), count=np.ones_like(footprint),
                      multi=np.zeros_like(footprint), intensity=np.ones_like(footprint),
                      ground=np.full((17, 17), 4), footprint=footprint)
        square = '500.0_4249.0'

        def inject(xs, zs, h, floor, ids, excluded, own, names, bid):
            for r, c, top in towers.edits_of(self.layers, 1, xs, zs, h.copy(), floor, ids, excluded).values():
                h[r, c] = top

        def build(home, plain=True, **kwargs):
            with (patch.object(bake, 'archive', return_value=__file__),
                  patch.object(bake, 'load', return_value=(frame, layers.__getitem__, [dict(properties={})])),
                  patch.object(bake, 'square_water', return_value=[]), patch.object(bake, 'named', return_value={}),
                  np.errstate(invalid='ignore')):
                bake.bake(square, cell=1.0, out=home / 'source', **kwargs)
            towers.pack(home / 'source', home, plain)
            return json.loads((home / 'far.json').read_text())['tiles']['0_0']

        with TemporaryDirectory() as tmp:
            base = Path(tmp)
            old = build(base / 'full')
            self.assertEqual(build(base / 'tile', tiles={'0_0'}), old)
            self.assertNotEqual(build(base / 'delta', plain=False), old)
            new = build(base / 'new', tiles={'0_0'}, adjust=inject)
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


if __name__ == '__main__':
    unittest.main()
