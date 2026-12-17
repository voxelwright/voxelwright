import unittest

import check_parsed


def mark(kind, a, y, **more):
    return {'kind': kind, 'a': a, 'y': y, 'source': 'seen', **more}


FRONT = {'ground': 19.05, 'address': ['901', '903', '907', '909']}


class CheckParsed(unittest.TestCase):
    def test_a_shopfront_whose_door_was_read_as_a_window_is_refused(self):
        # 900 Valencia, December 16, 2026: the owner saw it in a render
        got = check_parsed.faults({'marks': [mark('window', [5.807, 7.015], [19.41, 21.416]), mark('window', [7.198, 8.284], [19.41, 21.416], measured=[7.16, 19.14, 8.30, 21.35])]}, FRONT)
        self.assertEqual(len(got), 2)
        self.assertIn('4 street addresses', got[0])
        self.assertIn('bottom edge was moved 0.27 m', got[1])

    def test_the_same_shopfront_with_its_door_passes(self):
        self.assertEqual(check_parsed.faults({'marks': [mark('window', [5.807, 7.015], [19.41, 21.416]), mark('door', [7.2, 8.28], [19.1, 21.4], measured=[7.16, 19.14, 8.30, 21.35])]}, FRONT), [])

    def test_a_door_in_the_air_is_refused_and_one_up_a_stoop_is_not(self):
        high = mark('door', [2, 3], [20.4, 22.6])
        self.assertIn('hangs 1.35 m', check_parsed.faults({'marks': [high]}, FRONT)[0])
        self.assertEqual(check_parsed.faults({'marks': [{**high, 'stoop': True}]}, FRONT), [])


if __name__ == '__main__':
    unittest.main()
