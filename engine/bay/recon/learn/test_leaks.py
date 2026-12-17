"""A judging photograph that only a note or a script names must be found, also by the start of its id."""
import pathlib
import tempfile
import unittest

from leaks import consulted, leaking, named

IDS = ['316331003223676', '318682866508907', '1124241664747690', '1124249999999999']


class Leaks(unittest.TestCase):
    def test_a_short_name_counts_when_only_one_fits(self):
        self.assertEqual(named('heldout 316331 and 318682, at 22.62', IDS), {IDS[0], IDS[1]})
        self.assertEqual(named('112424 could be either, 31633 is too short', IDS), set())

    def test_the_script_behind_a_label_is_read(self):
        with tempfile.TemporaryDirectory() as d:
            (pathlib.Path(d) / 'src').mkdir()
            (pathlib.Path(d) / 'E01-0.json').write_text('{"read": ["318682866508907"]}')
            (pathlib.Path(d) / 'src/e01.py').write_text('# behind the parklet: read from 316331')
            self.assertEqual(list(consulted([d], {IDS[0], IDS[2]}, IDS)), [IDS[0]])

    def test_only_a_cleared_photograph_may_still_decide(self):
        found, decides = {IDS[0]: [], IDS[1]: [], IDS[2]: []}, {IDS[0]: 'E01', IDS[1]: 'W03'}
        self.assertEqual(leaking(found, decides, {}), {IDS[0], IDS[1]})
        self.assertEqual(leaking(found, decides, {IDS[1]: 'cut towards the other side'}), {IDS[0]})


if __name__ == '__main__':
    unittest.main()
