"""Synthetic street and camera controls for the offline SF survey."""
import hashlib
import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from zipfile import ZipFile

from shapely import LineString, STRtree

from street_audit import HERE, cameras, network, triage, views


def station(x):
    return dict(target=[x, 0], normal=[0, 1], widthCm=300)


def routes(road=-80, stairs=()):
    return {role: STRtree([LineString([(-10, z), (1000, z)]) for z in offsets])
            for role, offsets in [('roads', [road]), ('sidewalk', [0]), ('steps', stairs)]}


class StreetSurvey(unittest.TestCase):
    def test_source_conflicts(self):
        # Filbert stairs and a Divisadero median can both look like lost paving.
        for role, trees in [('steps', routes(stairs=[18])), ('roads', routes(road=2))]:
            run = dict(samples=[station(x) for x in range(0, 80, 10)])
            triage(run, {(0, -1): [dict(at=[0, -100], id='1')]}, trees, ['Street'])
            self.assertTrue(run['views'])
            self.assertEqual(run['conflicts'], [role])
            self.assertEqual(run['status'], 'map-conflict')

    def test_missing_sidewalk_is_not_a_veto(self):
        trees = dict(routes(), sidewalk=STRtree([]))
        run = dict(samples=[station(x) for x in range(0, 80, 10)])
        triage(run, {(0, -1): [dict(at=[0, -100], id='1')]}, trees, ['Street'])
        self.assertEqual(run['status'], 'inspect')
        self.assertFalse(run['sidewalkMapped'])
        self.assertFalse(run['conflicts'])

    def test_crossing_at_one_end_does_not_mask_the_block(self):
        trees = routes()
        trees['roads'] = STRtree([LineString([(0, -100), (0, 100)])])
        run = dict(samples=[station(x) for x in range(0, 1201, 10)])
        triage(run, {(2, -1): [dict(at=[600, -100], id='1')]}, trees, ['Street'])
        self.assertEqual(run['status'], 'inspect')
        self.assertEqual(run['target'], [600, 0])
        self.assertTrue(run['sidewalkMapped'])
        self.assertGreater(run['conflictStations'], 0)

    def test_camera_side_distance_and_heading(self):
        index = {(0, -1): [dict(at=[0, -80], id='near'), dict(at=[0, -130], id='same'),
                           dict(at=[0, -160], id='second'), dict(at=[200, -10], id='grazing')],
                 (0, 0): [dict(at=[0, 100], id='behind')],
                 (0, -2): [dict(at=[0, -251], id='far')]}
        selected = views(index, station(0))
        self.assertEqual([v['id'] for v in selected], ['near', 'second'])
        self.assertEqual(selected[0]['yaw'], 180)

    def test_missing_photo_and_no_pooling_distant_views(self):
        for index, expected in [({}, 'no-view'), ({
                (0, -1): [dict(at=[0, -100], id='a')],
                (4, -1): [dict(at=[1000, -100], id='b')]}, 'inspect')]:
            run = dict(samples=[station(x) for x in range(0, 1001, 10)])
            triage(run, index, routes(), ['Street'])
            self.assertEqual(run['status'], expected)
            self.assertEqual(len(run['views']), int(bool(index)))

    def test_archive_excludes_panel_missing_and_duplicate_images(self):
        panel = json.loads((HERE / 'neighbourhoods.json').read_bytes())[0]['image']
        row = dict(camera_type='spherical', computed_rotation=[0, 1, 0],
                   computed_geometry=dict(coordinates=[-122.4, 37.8]))
        with TemporaryDirectory() as folder:
            with ZipFile(Path(folder) / 'a.zip', 'w') as z:
                photos = [dict(row, id=k) for k in (panel, '1', '1', '2')]
                z.writestr('photos/cameras.json', json.dumps(photos))
                for k in (panel, '1'):
                    z.writestr(f'photos/{k}.jpg', b'fixture')
            index = cameras(Path(folder), ['a'])
            self.assertEqual([v['id'] for vs in index.values() for v in vs], ['1'])

    def test_length_both_directions_and_overlapping_graphs(self):
        edge = dict(id='123/1/2', nodes=[1, 2], line=[[0, 0], [100, 0]],
                    bridge='no', tunnel='no', layer='0', highway='residential')
        other = dict(edge, id='123/2/1', nodes=[2, 1], line=edge['line'][::-1])
        with TemporaryDirectory() as folder:
            path = Path(folder) / 'a.json'
            extra = [dict(edge, id=f'{way}/1/2', **tag) for way, tag in enumerate(
                [dict(bridge='yes'), dict(tunnel='yes'), dict(layer='1'), dict(layer='-1')])]
            path.write_text(json.dumps(dict(transportVersion=1, roads=[edge, other, *extra],
                                            closed=[], pavements=[], crossings=[])))
            row = dict(path=path.name, sha256=hashlib.sha256(path.read_bytes()).hexdigest())
            metres, _, _ = network(path.parent, {'a': row, 'b': row}, {})
            self.assertEqual(metres['roads']['none'], 10)
            path.write_text('{}')
            with self.assertRaisesRegex(ValueError, 'changed graph'):
                network(path.parent, {'a': row}, {})


if __name__ == '__main__':
    unittest.main()
