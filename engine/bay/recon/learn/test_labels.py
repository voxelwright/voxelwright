"""A label must land on the right cells, the right way up, and say nothing about what nobody saw."""
import unittest

import numpy as np

from labels import answer, linear
from sheets import KINDS, agree, wrong


def label(*shapes, **more):
    return {'id': 'X', 'mass': 0, 'length': 2., 'y': [10., 11.5], 'kind': 'wall', 'colour': '#808080', 'shapes': list(shapes)} | more


def on(got, kind):
    """(rows, columns) that hold a kind."""
    r, c = np.nonzero(got['kind'] == KINDS.index(kind))
    return sorted(set(r.tolist())), sorted(set(c.tolist()))


GLASS = {'kind': 'glass', 'box': [.5, 10.5, 1.5, 11.2], 'out': -.2, 'colour': '#101010'}


class Labels(unittest.TestCase):
    def test_an_answer_keeps_the_contract_and_hangs_from_the_top(self):
        got = answer(label(GLASS))
        self.assertEqual(wrong(got, read=False), [])
        self.assertEqual(got['kind'].shape, (15, 20))
        self.assertEqual(on(got, 'glass'), (list(range(3, 10)), list(range(5, 15))))
        self.assertEqual((got['out'][5, 8], got['out'][0, 0]), (-2, 0))
        np.testing.assert_allclose(got['colour'][5, 8], linear('#101010'), atol=1e-3)

    def test_later_covers_earlier(self):
        door = {'kind': 'door', 'box': [.8, 10, 1.2, 11], 'colour': '#ff0000'}
        self.assertEqual(answer(label(GLASS, door))['kind'][7, 9], KINDS.index('door'))
        self.assertEqual(answer(label(door, GLASS))['kind'][7, 9], KINDS.index('glass'))

    def test_a_cell_takes_what_covers_most_of_it(self):
        got = answer(label({'kind': 'trim', 'box': [.56, 10, 1.14, 11], 'colour': '#ffffff'}))
        self.assertEqual(on(got, 'trim')[1], list(range(6, 11)))         # 4 cm of a cell is not most of it
        got = answer(label({'kind': 'trim', 'box': [.46, 10, 1.06, 11], 'colour': '#ffffff'}))
        self.assertEqual(on(got, 'trim')[1], list(range(5, 11)))

    def test_a_thin_bar_takes_one_line_of_cells(self):
        for middle, column in ((.95, 9), (1.0, 10), (1.02, 10)):
            bar = {'kind': 'frame', 'box': [middle - .015, 10.5, middle + .015, 11.2], 'out': -.1, 'colour': '#ffffff'}
            rows, columns = on(answer(label(GLASS, bar)), 'frame')
            self.assertEqual((rows, columns), (list(range(3, 10)), [column]))
        rail = {'kind': 'frame', 'box': [.5, 10.83, 1.5, 10.87], 'colour': '#ffffff'}
        self.assertEqual(on(answer(label(GLASS, rail)), 'frame'), ([6], list(range(5, 15))))
        # just a cell wide, and half in each of two
        astride = rail | {'box': [.5, 10.75, 1.5, 10.85]}
        self.assertEqual(on(answer(label(GLASS, astride)), 'frame'), ([7], list(range(5, 15))))
        # what is covered again is gone, and thin trim is not a bar
        self.assertEqual(on(answer(label(rail, GLASS)), 'frame'), ([], []))
        self.assertEqual(on(answer(label(GLASS, rail | {'kind': 'trim'})), 'trim'), ([], []))

    def test_a_slanted_bar_is_not_lost(self):
        bar = {'kind': 'metalwork', 'poly': [[.2, 10.2], [.24, 10.2], [1.24, 11.2], [1.2, 11.2]], 'colour': '#ffffff'}
        rows, columns = on(answer(label(bar)), 'metalwork')
        self.assertEqual((rows, columns), (list(range(3, 13)), columns))
        self.assertGreaterEqual(len(columns), 10)

    def test_a_polygon(self):
        got = answer(label({'kind': 'awning', 'poly': [[0, 10], [1, 10], [0, 11]], 'colour': '#00ff00'}))
        self.assertEqual(got['kind'][14, 0], KINDS.index('awning'))
        self.assertEqual(got['kind'][5, 8], KINDS.index('wall'))
        self.assertAlmostEqual((got['kind'] == KINDS.index('awning')).mean() * 300, 50, delta=6)

    def test_what_nobody_saw_does_not_count(self):
        truth = answer(label(GLASS, {'kind': 'unknown', 'box': [0, 10, 2, 11]}))
        self.assertEqual(wrong(truth, read=False), [])
        hidden = truth['kind'] == 0
        self.assertFalse(truth['sure'][hidden].any() or truth['shown'][hidden].any())
        self.assertEqual(agree(truth, truth)['cells'], int((~hidden).sum()))

    def test_faults_are_refused(self):
        for bad in ({'kind': 'widnow', 'box': [0, 10, 1, 11], 'colour': '#ffffff'}, {'kind': 'trim', 'box': [0, 10, 1, 11]},
                    {'kind': 'trim', 'box': [1, 10, 0, 11], 'colour': '#ffffff'}, {'kind': 'trim', 'poly': [[0, 10], [1, 11]], 'colour': '#ffffff'}):
            with self.assertRaises(ValueError):
                answer(label(bad))


if __name__ == '__main__':
    unittest.main()
