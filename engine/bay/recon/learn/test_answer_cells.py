"""Only synthetic fronts are needed to check placement, cuts and provenance."""
import pathlib
import tempfile
import unittest

import numpy as np

import answer_cells as ac
import block
import cells
import solid


class Answers(unittest.TestCase):
    def test_palette(self):
        for name, material in ac.MATERIAL.items():
            self.assertEqual(ac.packed(name, ac.TABLE[47]), material | 47 << 8 if material else 0)
        with self.assertRaises(ValueError):
            ac.packed('wall', [0, 0, np.nan])
        # An unused background colour may be undefined.
        self.assertEqual(ac.packed('not the building', [np.nan] * 3), 0)

    def test_sparse_volume_keeps_air_and_multiple_layers(self):
        spec = dict(origin=[0, 0], along=[1, 0], colours=block.PLAIN, marks=[],
                    masses=[dict(y=[0, 5], front=[[0, -2], [0, 0], [5, 0], [5, -2]])])
        xyz = np.array([[25, 22, z] for z in (2, -1, -2, -3)], np.int32)
        kinds = np.array([12, 0, 0, 11 | 32 << 8], np.int32)
        sources = np.array([1, 1, 3, 1], np.uint8)
        with tempfile.TemporaryDirectory() as folder:
            path = pathlib.Path(folder) / 'T.npz'
            np.savez(path, xyz=xyz, kinds=kinds, sources=sources)
            got = solid.solid(spec, [[0, 0], [50, 0], [50, -100], [0, -100]], 5, [], front=block.volume(path))
            c, k = cells.unpack(got['runs'])
            np.testing.assert_array_equal(c, xyz[::-1])
            np.testing.assert_array_equal(k, kinds[::-1])
            self.assertEqual(got['frontSources'], [0, 3, 0, 1])
            np.savez(path, xyz=xyz * 0, kinds=kinds, sources=sources)
            with self.assertRaisesRegex(ValueError, 'duplicate'):
                block.volume(path)


if __name__ == '__main__':
    unittest.main()
