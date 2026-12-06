"""#704: which spatial predicate each DataSF layer is asked with. Run: `~/.village/engine/bay/venv/bin/python -m unittest test_fetch` from engine/bay.

`intersects` keeps a long centreline, kerb or building that runs past a square's box (The Embarcadero and Broadway at the
start of Course 1 were missing under `within_box`). The parcels (`landuse`) and the curbs must stay `within_box`: a parcel that
crosses the box is a whole park or island, and bake.py would read its outer ring as no street at all (555.7_4186.5 lost 73% of
its road); a curb polyline that crosses it is 1-3 km of park path or lake edge, a wall the carriageway cannot cross (35 squares
around Golden Gate Park lost 2-24%).
"""
import importlib.util
import unittest
from pathlib import Path

# By path: another test stubs `fetch` in sys.modules.
spec = importlib.util.spec_from_file_location('bay_fetch', Path(__file__).with_name('fetch.py'))
fetch = importlib.util.module_from_spec(spec)
spec.loader.exec_module(fetch)

BOX = (37.7, -122.4, 37.71, -122.39)


class Predicates(unittest.TestCase):
    def clause(self, name):
        column = dict((layer, column) for layer, _, column in fetch.LAYERS)[name]
        return fetch.box_clause(column, *BOX, name in fetch.WITHIN_BOX)

    def test_geometry_layers_intersect_the_box(self):
        for name in ('footprints', 'streets', 'addresses'):
            self.assertTrue(self.clause(name).startswith('intersects('), name)

    def test_parcels_and_curbs_stay_within_the_box(self):
        self.assertEqual(fetch.WITHIN_BOX, {'landuse', 'curbs'})
        for name in ('landuse', 'curbs'):
            self.assertTrue(self.clause(name).startswith('within_box(the_geom,37.7,-122.4,37.71,-122.39)'), name)

    def test_trees_are_filtered_by_number(self):
        self.assertIn('latitude::number>37.7', self.clause('trees'))

    def test_every_layer_has_a_predicate(self):
        for name, _, _ in fetch.LAYERS:
            self.assertTrue(self.clause(name))


if __name__ == '__main__':
    unittest.main()
