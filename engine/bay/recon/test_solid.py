"""A synthetic party wall, clipped to its lot, must keep both storeys enclosed."""
import unittest

import numpy as np
from scipy.ndimage import label

import build
import cells
from solid import solid

SPEC = {
    'origin': [0, 0], 'along': [1, 0],
    'colours': {'wall': [9, 24], 'glass': [11, 242]},
    'masses': [{'y': [0, 7], 'front': [[0, -2], [0, 0], [10.4, 0], [10.4, -2]]}],
    'marks': [{'mass': 0, 'face': 1, 'kind': 'window', 'a': [2, 4], 'y': [4, 5]}],
}
OUTLINE = [[0, 0], [100, 0], [100, -100], [0, -100]]


class Solid(unittest.TestCase):
    def test_runs_split_when_only_provenance_changes(self):
        front = (np.array([[2, 4, -1], [1, 4, -1], [3, 4, -1]], np.int32),
                 np.full(3, 9, np.int32), np.array([3, 1, 3], np.uint8))
        made = solid(SPEC, OUTLINE, 7., [], front=front)
        self.assertEqual(made['frontGuesses'], [1])
        self.assertEqual(made['runs'], [1, 2, 4, -1, 9, 2, 4, 4, -1, 9])

    def test_glazed_shop_and_recessed_door_under_a_tall_wall(self):
        spec = dict(SPEC, origin=[0, 12], colours=dict(SPEC['colours'], sash=[10, 3], handle=[13, 5]),
                    masses=[{'y': [0, 16], 'front': [[0, -14], [0, -12], [10, -12], [10, -14]]}],
                    marks=[
                        dict(mass=0, face=1, kind='window', a=[.5, 6], y=[.5, 3], sash='sash', mullions=[.5]),
                        dict(mass=0, face=1, kind='door', a=[7, 8], entry=[6.5, 8.5], y=[.2, 2.4],
                             deep=.6, handle='bar', handle_source='guessed'),
                    ])
        data = solid(spec, OUTLINE, 16., [4., 7., 10., 13.])
        coord, kinds = cells.unpack(data['runs'])
        made = dict(zip(map(tuple, coord.tolist()), kinds.tolist()))
        seen, paint, _ = build.build(spec)
        for at, k in zip(map(tuple, seen.tolist()), paint.tolist()):
            if k:
                # Material as well as tint matters. Only the reader's
                # foliage code for hardware needs translating.
                self.assertEqual(made[at], k if k & 15 != 13 else (k & ~15) | 12)
        # The unframed cells remain the reference. Supports are requests
        # for the baker to check for visibility before accepting.
        self.assertEqual(made[32, 16, -3], 0)
        for x, y, z, k in data['supports']:
            self.assertFalse(made.get((x,y,z),0))
            made[x,y,z] = k
        self.assertEqual(made[32, 16, -3] & 15, 9)  # behind the mullion
        self.assertEqual(made[20, 29, -3] & 15, 9)  # lintel
        self.assertEqual(made[75, 24, -3] & 15, 9)
        self.assertEqual(made[75, 12, -6] & 15, 12)  # metal handle
        self.assertEqual(made[67, 15, -2] & 15, 9)  # behind the flared mouth
        self.assertEqual(made[67, 15, -3], 0)       # the jamb stays one sheet deep
        self.assertIn([75, -1, 2, 24], data['doorways'])
        self.assertIn([75, -10, 2, 24], data['doorways'])
        self.assertNotIn([67, -2, 2, 24], data['doorways'])
        framed, _, sources = build.build(spec, framed=True)
        provenance = dict(zip(map(tuple, framed.tolist()), sources.tolist()))
        for at in [(32, 16, -3), (20, 29, -3), (67, 15, -2), (75, 12, -6)]:
            self.assertEqual(provenance[at], build.SOURCES['guessed'])
        for (x, y, z), k in made.items():
            if 70 <= x < 80 and 2 <= y < 24 and z != -7 and not (z == -6 and y in (12, 13)):
                self.assertEqual(k, 0, (x, y, z))
        self.assertFalse(any(k & 15 == 12 for *_, k in data['guessed']))
        # Plain walls cover slab edges, including the roof.
        wall = 9 | 24 << 8
        for y in [0, 40, 70, 100, 130, 159]:
            self.assertEqual([k for a, b, c, d, z, k in data['guessed']
                              if a <= 0 < b and c <= y < d and z == -50][-1], wall)

    def test_a_cut_through_a_window_also_clears_its_posts(self):
        cut = dict(mass=0, face=1, a=[1.8, 2.5], y=[4., 5.], kind='cut', deep=.5)
        spec = dict(SPEC, marks=SPEC['marks'] + [cut])
        coord, kinds, _ = build.build(spec, framed=True)
        made = dict(zip(map(tuple, coord.tolist()), kinds.tolist()))
        self.assertEqual(made[20, 45, -3], 0)
        # This opening has no sash to conceal a post.
        self.assertEqual(made[39, 45, -3], 0)

    def test_return_trim_stops_at_the_next_front(self):
        mark = dict(mass=0, face=2, a=[0, 2], y=[5., 5.2], kind='band', out=.5, colour='wall')
        data = solid(dict(SPEC, marks=[mark]), OUTLINE, 7., [3.5])
        coord, kinds = cells.unpack(data['runs'])
        self.assertTrue(np.all(coord[kinds != 0, 0] < 104))

    def test_storeys_stay_enclosed_after_trimming_a_return(self):
        data = solid(SPEC, OUTLINE, 7., [3.5])
        self.assertEqual(data['levels'], [0, 35, 70])
        grid = np.zeros((115, 80, 130), np.uint16)
        for a, b, y, top, z, kind in data['guessed']:
            grid[a+5:b+5, y+1:top+1, z+105] = kind
        coord, kinds = cells.unpack(np.array(data['runs']).reshape(-1, 5))
        grid[tuple((coord + [5, 1, 105]).T)] = kinds
        grid[105:] = 0  # a neighbouring house starts here
        parts, _ = label(grid == 0)
        rooms = [parts[40, y+1, 65] for y in (20, 50)]
        self.assertEqual(len(set([0, parts[0, 0, 0], *rooms])), 4)
        self.assertEqual(grid[40, 70, 65] & 15, 14)
        self.assertTrue(np.any((grid & 15) == 11))

    def test_wall_planes_keep_bay_bearings_and_heights(self):
        spec = dict(SPEC, marks=[], masses=[
            {'y': [0, 3], 'front': [[0, 0], [10, 0]]},
            {'y': [3, 7], 'front': [[0, 0], [3, 0], [4, 1], [6, 1], [7, 0], [10, 0]]},
        ])
        planes = solid(spec, OUTLINE, 7., [3.5])['walls']
        for edge in [[0, 0, 100, 0, 0, 30], [30, 0, 40, 10, 30, 70],
                     [40, 10, 60, 10, 30, 70], [60, 10, 70, 0, 30, 70]]:
            self.assertIn(edge, planes)

    def test_finish_follows_each_face_without_repainting(self):
        original = solid(SPEC, OUTLINE, 7., [3.5])
        self.assertEqual(original['wallFinishes'], [1] * len(original['walls']))
        def finished(finish):
            return solid(dict(SPEC, masses=[dict(SPEC['masses'][0], finish=finish)]), OUTLINE, 7., [3.5])
        made = finished(['legacy', 'boards', 'brick'])
        tags = dict(zip(map(tuple, made['walls']), made['wallFinishes']))
        self.assertEqual(tags[0, -20, 0, 0, 0, 70], 0)
        self.assertEqual(tags[0, 0, 104, 0, 0, 70], 2)
        self.assertEqual(tags[104, 0, 104, -20, 0, 70], 3)
        self.assertEqual(made['runs'], original['runs'])
        self.assertEqual(finished('boards')['wallFinishes'].count(2), 3)
        for bad in ['siding', ['brick'], 2]:
            with self.assertRaisesRegex(ValueError, 'finish'):
                finished(bad)

    def test_storeys_must_fit_under_the_roof(self):
        with self.assertRaisesRegex(ValueError, 'storeys'):
            solid(SPEC, OUTLINE, 7., [3.5, 8.])


if __name__ == '__main__':
    unittest.main()
