import unittest

import numpy as np

import check_patchwork as patchwork
import shapes
from sheets import KINDS


class Patchwork(unittest.TestCase):
    def test_same_trim_and_distinct_accent(self):
        # Separate shapes even where the trim is all one paint.
        label = dict(kind=np.full((1, 12), KINDS.index('trim')), out=np.repeat([[0, 1, 2]], 4, axis=1),
                     sure=np.ones((1, 12)))

        def rows(colours):
            lab = np.array([[.6, a, 0] for a in colours])
            return dict(colour=np.repeat(shapes.linear(lab)[None], 4, axis=1))

        label.update(rows([0, 0, .1]))
        plain = patchwork.samples(label, label)
        patches = patchwork.samples(label, rows([-.04, 0, .1]))
        lost = patchwork.samples(label, rows([0, 0, 0]))
        before = {'a': patches}
        self.assertFalse(patchwork.check(before, before))
        self.assertTrue(patchwork.check(before, {'a': plain}))
        self.assertFalse(patchwork.check(before, {'a': lost}))
        self.assertEqual(patchwork.rates({'a': patches, 'b': np.tile(plain, (10, 1))}), (.5, 0))

        # A different kind is outside both denominators.
        other = patches[:1].copy()
        other[0, 6] = KINDS.index('door')
        self.assertEqual(patchwork.rates({'a': np.vstack((plain, other))}), (0, 0))
        with self.assertRaisesRegex(ValueError, 'Different labelled'):
            patchwork.check(before, {'a': plain[:-1]})
        patches[1, 4] = np.nan
        with self.assertRaisesRegex(ValueError, 'Non-finite'):
            patchwork.check({'a': plain}, before)


if __name__ == '__main__':
    unittest.main()
