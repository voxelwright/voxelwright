"""A picture drawn in tints must be told from one drawn in paints, whatever the light."""
import unittest

import numpy as np

import check_drawn
import shapes


class Drawn(unittest.TestCase):
    def test_the_picture_names_what_it_was_drawn_in(self):
        rng = np.random.default_rng(1)
        lab = np.c_[rng.uniform(.5, .85, 40), rng.normal(0, .004, (40, 2))]
        paint, tint = shapes.linear(lab), shapes.linear(lab + np.c_[np.zeros(40), rng.normal(0, .03, (40, 2))])
        sun = np.array([1.1, 1., .8])
        for drawn, paints in ((paint, True), (tint, False)):
            rows = [(p, t, np.r_[np.tile(d * sun * .8, (60, 1)), np.tile(d * sun * .05, (60, 1))]) for p, t, d in zip(paint, tint, drawn)]
            a, b, picture = check_drawn.lit(rows)
            self.assertGreater(len(a), 30)
            self.assertEqual(check_drawn.off(a, picture) < check_drawn.off(b, picture), paints)


if __name__ == '__main__':
    unittest.main()
