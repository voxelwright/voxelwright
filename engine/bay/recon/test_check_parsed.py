import unittest

import check_parsed


def mark(kind, a, y, **more):
    return {'kind': kind, 'a': a, 'y': y, 'source': 'seen', **more}


FRONT = {'ground': 19.05, 'address': ['901', '903', '907', '909']}


class CheckParsed(unittest.TestCase):
    def test_a_shopfront_whose_door_was_read_as_a_window_is_refused(self):
        # 900 Valencia, December 16, 2026: the owner saw it in a render
        got = check_parsed.faults({'marks': [mark('window', [5.807, 7.015], [19.41, 21.416]), mark('window', [7.198, 8.284], [19.41, 21.416], measured=[7.16, 19.14, 8.30, 21.35])]}, FRONT)
        self.assertEqual(len(got), 3)
        self.assertIn('4 street addresses', got[0])
        self.assertIn('bottom edge was moved 0.27 m', got[1])
        self.assertIn('no sill wall under it and no door in it', got[2])

    def test_the_same_shopfront_with_its_door_passes(self):
        self.assertEqual(check_parsed.faults({'marks': [mark('window', [5.807, 7.015], [19.41, 21.416]), mark('door', [7.2, 8.28], [19.1, 21.4], measured=[7.16, 19.14, 8.30, 21.35])]}, FRONT), [])

    def test_a_door_in_the_air_is_refused_and_one_up_a_stoop_is_not(self):
        high = mark('door', [2, 3], [20.4, 22.6])
        self.assertIn('hangs 1.35 m', check_parsed.faults({'marks': [high]}, FRONT)[0])
        self.assertEqual(check_parsed.faults({'marks': [{**high, 'stoop': True}]}, FRONT), [])

    def one(self, *marks):
        got = check_parsed.faults({'marks': list(marks)}, FRONT)
        self.assertEqual(len(got), 1, got)
        return got[0]

    def test_glass_down_to_the_pavement_is_refused_and_glass_over_a_sill_wall_is_not(self):
        door = mark('door', [5, 6], [19.1, 21.3])
        self.assertIn('reaches the pavement', self.one(door, mark('window', [2, 4], [19.1, 21.4])))
        self.assertEqual(check_parsed.faults({'marks': [door, mark('window', [2, 4], [19.5, 21.4])]}, FRONT), [])

    def test_one_door_read_twice_is_refused(self):
        # 910 Valencia, December 16, 2026: one leaf and the pair both came through
        self.assertIn('same place', self.one(mark('door', [10.33, 11.29], [19.1, 21.3]), mark('door', [10.68, 11.86], [19.1, 21.3])))
        self.assertEqual(check_parsed.faults({'marks': [mark('door', [10.3, 11.1], [19.1, 21.3]), mark('door', [11.1, 11.9], [19.1, 21.3])]}, FRONT), [])

    def test_a_window_laid_over_an_entry_is_refused(self):
        door, window = mark('door', [5, 6], [19.1, 21.3], entry=[4.7, 6.3]), mark('window', [3, 4.9], [19.5, 21.4])
        self.assertIn('covered by a window', self.one(door, window))
        self.assertEqual(check_parsed.faults({'marks': [window, door]}, FRONT), [])

    def test_a_sunken_door_a_low_transom_and_a_narrow_entry_are_refused(self):
        self.assertIn('sunk 0.45 m', self.one(mark('door', [5, 6], [18.6, 21.3])))
        self.assertIn('below its head', self.one(mark('door', [5, 6], [19.1, 21.3], transom=[21.0, 21.8])))
        self.assertIn('wider than the entry', self.one(mark('door', [5, 6], [19.1, 21.3], entry=[5.2, 6.])))

    def test_more_addresses_than_doors_is_a_warning_not_a_fault(self):
        one = {'marks': [mark('door', [5, 6], [19.1, 21.3])]}
        self.assertEqual(check_parsed.faults(one, FRONT), [])
        self.assertIn('4 street addresses but only 1 door:', check_parsed.warnings(one, FRONT)[0])
        self.assertEqual(check_parsed.warnings(one, {'address': ['9']}), [])


if __name__ == '__main__':
    unittest.main()
