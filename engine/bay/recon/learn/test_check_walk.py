"""Synthetic survey, closed thresholds and a lost walk. No street files required."""
import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

import numpy as np

import check_walk as walk
import film_walk


class WalkTest(unittest.TestCase):
    def test_face_after_return(self):
        survey = dict(id='T', origin=[11, 20], along=[0, 2], front=[[0, -4], [0, 0], [5, 0]],
                      marks=[dict(kind='window'), dict(kind='door', face=1, mass=0, a=[1, 2], deep=.7, y=[4, 7])])
        door, = walk.marks(survey)
        np.testing.assert_allclose(door['at'], [117, 215])
        np.testing.assert_allclose(door['normal'], [-1, 0])

    def test_distinct_and_shifted(self):
        rows = [dict(at=np.array([x, 0]), width=1.2, normal=np.array([0, 1])) for x in (0, 8, 20)]
        walk.match(rows, [dict(point=np.array([4, 0])), dict(point=np.array([20, 5]))])
        self.assertEqual(sum('leaf' in r for r in rows), 2)
        self.assertEqual(sum(r.get('shifted', False) for r in rows), 1)
        self.assertEqual(walk.classify(dict(rows[-1], standing=True)), ('MISPLACED', 'Recess depth'))
        wide = dict(at=np.zeros(2), width=6, normal=np.array([0, 1]))
        walk.match([wide], [dict(point=np.array([11, 0]))])
        self.assertTrue(wide['shifted'])

    def test_both_starts_and_height(self):
        trip = dict(reached=True, feet=[0, 10, 0])
        row = dict(standing=True, trips=[trip, trip], leaf=dict(sill=11))
        self.assertEqual(walk.classify(row)[0], 'REACHED')
        self.assertEqual(walk.classify(dict(row, standing=False))[0], 'NOT BUILT')
        self.assertEqual(walk.classify(dict(row, leaf=dict(sill=24)))[0], 'BLOCKED')
        self.assertEqual(walk.classify(dict(row, trips=[trip, dict(reached=False)]))[0], 'BLOCKED')

    def test_lost_even_when_another_opens(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            baseline = root / 'saved.json'
            baseline.write_text(json.dumps(dict(reached=['A', 'B'])))
            report = dict(reached=['B', 'C'])
            with patch.object(sys, 'argv', ['check_walk.py', folder, folder, '--against', str(baseline)]), \
                    patch.object(walk, 'measure', return_value=report), patch.object(walk, 'markdown', return_value=''):
                with self.assertRaisesRegex(SystemExit, 'entrances A'):
                    walk.main()
            self.assertEqual(json.loads((root / 'walk.json').read_text()), report)
            self.assertFalse(walk.lost(report, report))

    def test_missing_front_still_walks_the_mark(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            for part in ['fronts', 'ground', 'game']:
                (root / part).mkdir()
            frame = dict(id='F', side='E', origin=[0, 0], along=[1, 0], width=4, main=0)
            (root / 'fronts/index.json').write_text(json.dumps(dict(fronts=[dict(file='F.json')])))
            (root / 'fronts/F.json').write_text(json.dumps(frame))
            (root / 'game/audit.json').write_text('[]')
            door = dict(kind='door', face=0, mass=0, a=[1, 2], deep=.7, y=[4, 7])
            (root / 'ground/F.json').write_text(json.dumps(dict(frame, front=[[0, 0], [4, 0]], marks=[door])))
            with patch.object(walk.world, 'ROOT', root):
                row, = walk.plan(root)['rows']
            self.assertEqual(walk.classify(row)[0], 'NOT BUILT')

    def test_camera_pace_and_heading(self):
        track = [[x / 60, 1.65, 0] for x in range(600)]
        movie = film_walk.cameras(track)
        frames = np.array(movie['frames'])
        np.testing.assert_allclose(np.diff(frames[:, 0]) * movie['fps'], 1.4)
        np.testing.assert_allclose(frames[:, 1], 1.65)
        np.testing.assert_allclose(frames[:, 3], np.pi / 3)
        corner = track + [track[-1]] * 60 + [[10, 1.65, z / 60] for z in range(600)]
        frames = np.array(film_walk.cameras(corner)['frames'])
        speeds = np.linalg.norm(np.diff(frames[:, [0, 2]], axis=0), axis=1) * movie['fps']
        np.testing.assert_allclose(speeds, 1.4, atol=.02)

    def test_owners_and_height_runs(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            (root / 'audit.json').write_text(json.dumps([dict(file='F.json', sort=1, origin=[2, 3, 4], size=[1, 2, 1])]))
            (root / '1.cells').write_bytes(bytes(4) + np.array([10, 10], '<u2').tobytes())
            trip = dict(cells=[[2, 3, 4, 10, 0], [2, 4, 4, 10, 0], [2, 5, 4, 12, 1]])
            walk.explain(trip, walk.owners(root, 2))
            self.assertEqual([(s['owner'], s['top']) for s in trip['stops']], [('F', 5), ('tile 1_2', 6)])


if __name__ == '__main__':
    unittest.main()
