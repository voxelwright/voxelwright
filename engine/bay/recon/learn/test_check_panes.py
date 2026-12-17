import contextlib
import io
import json
import pathlib
import sys
import tempfile
import unittest

import numpy as np

sys.path.insert(0, str(pathlib.Path(__file__).parent))
import check_panes as P  # noqa: E402
from sheets import KINDS  # noqa: E402

WALL, GLASS, FRAME = (KINDS.index(k) for k in ('wall', 'glass', 'frame'))


def front():
    """Panes A and B with a bar between them, then C and D apart, and the built cells: A and 40% of B in one pane, the rest of B in
    another, C walled up, D as it was."""
    label = np.full((20, 50), WALL, np.uint8)
    label[5:15, 2:8] = label[5:15, 9:19] = label[5:15, 25:31] = label[5:15, 37:43] = GLASS
    label[5:15, 8] = FRAME
    built = label.copy()
    built[5:15, 8] = GLASS
    built[5:15, 13] = FRAME
    built[5:15, 25:31] = WALL
    return {'kind': label, 'sure': np.ones(label.shape, np.float32)}, built


class Panes(unittest.TestCase):
    def test_each_fault_once(self):
        found = P.judge(*front())
        self.assertEqual([w for _, w in found[0]], ['merged', 'split', 'lost', 'kept'])
        self.assertEqual([w for _, w, _ in found[1]], ['broken'])
        self.assertEqual(P.counts(found)['faults'], 4)

    def test_bar_may_slip_a_cell_and_miss_one(self):
        label, _ = front()
        built = label['kind'].copy()
        built[5:15, 8], built[5:15, 9] = GLASS, FRAME
        built[9, 9] = GLASS
        self.assertEqual([w for _, w, _ in P.judge(label, built)[1]], ['whole'])
        built[10, 9] = GLASS
        self.assertEqual([w for _, w, _ in P.judge(label, built)[1]], ['broken'])

    def test_bar_lying_down(self):
        label, built = front()
        label = {k: v.T for k, v in label.items()}
        label['kind'], label['sure'] = label['kind'][::-1], label['sure'][::-1]
        self.assertEqual([w for _, w, _ in P.judge(label, built.T[::-1])[1]], ['broken'])

    def test_crumbs_are_part_and_unsure_cells_do_not_count(self):
        label, _ = front()
        built = label['kind'].copy()
        built[5:15, 37:43] = WALL
        built[5:10, 37:42] = GLASS      # 25 of 60 cells, one pane
        self.assertEqual(P.judge(label, built)[0][-1][1], 'part')
        label['sure'][:, 37:43] = 0
        self.assertEqual(len(P.judge(label, built)[0]), 3)

    def test_the_shop_ends_under_a_metre_without_glass_or_doors(self):
        kind = np.full((60, 20), WALL, np.uint8)
        kind[45:55, 2:12] = GLASS
        kind[37:40, 2:12] = GLASS       # a transom .5 m over it: still the shop
        kind[5:20, 2:12] = GLASS        # upstairs
        label = {'kind': kind, 'sure': np.ones(kind.shape, np.float32)}
        self.assertEqual(P.shop_top(label), 37)
        self.assertEqual(len(P.panes(label)[0]), 2)

    def test_command_reports_pictures_and_fails_above_most(self):
        with tempfile.TemporaryDirectory() as tmp:
            tmp = pathlib.Path(tmp)
            shapes = [{'kind': 'glass', 'box': [.2, .5, .8, 1.5], 'colour': '#203040'}]
            (tmp / 'X01-0.json').write_text(json.dumps({'y': [0, 2], 'length': 2, 'kind': 'wall', 'colour': '#808080', 'shapes': shapes}))
            np.savez(tmp / 'run.npz', **{'X01-0/kind': np.full((20, 20), WALL, np.uint8)})
            with contextlib.redirect_stdout(io.StringIO()) as said:
                run = [str(tmp), f'net={tmp}/run.npz', '--out', str(tmp / 'pics')]
                self.assertEqual(P.main(run), 0)
                self.assertEqual(P.main([*run, '--most', '1']), 0)
                self.assertEqual(P.main([*run, '--most', '0']), 1)
            self.assertIn('lost   1', said.getvalue())
            self.assertTrue((tmp / 'pics/X01-0.png').is_file())


if __name__ == '__main__':
    unittest.main()
