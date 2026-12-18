import math
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import numpy as np
from scipy.ndimage import label

import build
import fronts

ALONG = np.array([.0834, 1.]) / np.hypot(.0834, 1)      # a street 5 degrees off the grid, as Valencia is
ORIGIN, OUT = np.array([100., 200.]), np.array([-ALONG[1], ALONG[0]])
rng = np.random.default_rng(3)


def face(a, b, y0, y1, per=10):
    """Returns on an upright wall between two plan points, 1.5 cm rough."""
    a, b = np.array(a, float), np.array(b, float)
    n = int(np.linalg.norm(b - a) * (y1 - y0) * per)
    return np.c_[a + rng.random((n, 1)) * (b - a) + rng.normal(0, .015, (n, 2)), rng.uniform(y0, y1, n)]


def level(s0, s1, d0, d1, y, per=45):
    n = int((s1 - s0) * (d1 - d0) * per)
    return np.c_[rng.uniform(s0, s1, n), rng.uniform(d0, d1, n), rng.normal(y, .02, n)]


def street(*more, shade=False):
    """A 16 m front: a turret round its near corner, one square bay 3 m wide and .9 m deep from 4 m up, 12 m tall.

    With `shade`, nine of ten returns on the wall behind the tree are gone, as they are behind a real one."""
    t = np.radians(np.linspace(58, 200, 24))
    turret = 1.7 * np.c_[np.cos(t), np.sin(t)] + [1.7, -.8]
    parts = [face(a, b, 4, 12) for a, b in zip(turret[:-1], turret[1:])]
    parts += [face([turret[0, 0], 0], [7, 0], 4, 12), face([7, 0], [7, .9], 4, 12), face([7, .9], [10, .9], 4, 12), face([10, .9], [10, 0], 4, 12), face([10, 0], [16, 0], 4, 12)]
    parts += [face([.1, 0], [16, 0], 0, 4, 1), level(0, 16, -8, 0, 12), level(7, 10, 0, .9, 12), level(-3, 19, .5, 6, 0)]
    p = np.vstack(parts)
    hidden = shade & (p[:, 0] > 11) & (p[:, 0] < 15) & (abs(p[:, 1]) < .1) & (rng.random(len(p)) < .9)
    p = np.vstack([p[~hidden], *more])
    xz = ORIGIN + np.outer(p[:, 0], ALONG) + np.outer(p[:, 1], OUT)
    return np.c_[xz[:, 0], p[:, 2], xz[:, 1]]


def tree(s, d, y, r, n):
    v = rng.normal(size=(n, 3))
    return [s, d, y] + v / np.linalg.norm(v, axis=1)[:, None] * r * rng.random((n, 1)) ** (1 / 3)


TREE = tree(13, 1.7, 7.5, 2, 4500) * [1, 1, 1.8] - [0, 0, 6]  # a tall street tree: its crown reaches over where a bay would stand
POLE = np.c_[rng.normal(11.3, .06, 300), rng.normal(1.1, .06, 300), rng.uniform(0, 10, 300)]
AWNING = level(10.5, 15, .1, 1.4, 3.4)


def fitted(p):
    return fronts.fit(p, ORIGIN, ALONG, 0, 16, -2.2, 1.6, 0., (True, False))


def sealed(spec, masses):
    """Whether no path through cell faces leads from the street to the inside, below the roofline and clear of both ends."""
    c, k, _ = build.build({'origin': spec['origin'], 'along': spec['along'], 'colours': {'wall': [9, 24]}, 'masses': masses, 'marks': []})
    walls = [m for m in masses if not m.get('slab')]
    ends = [p for m in walls for p in m['front']]
    s0, s1 = max(m['front'][0][0] for m in walls) + .5, min(m['front'][-1][0] for m in walls) - .5
    d0, d1 = min(d for _, d in ends) + .5, max(d for _, d in ends) + 1
    roof = min([walls[-1]['y'][1], *(y for _, y in walls[-1].get('top', []))])
    lo, hi = c.min(0) - 12, c.max(0) + 12
    y0, y1 = int(walls[0]['y'][0] * 10) + 1, int(roof * 10) - 1
    full = np.zeros(hi - lo, bool)
    full[tuple((c[k > 0] - lo).T)] = True
    x, z = np.meshgrid(np.arange(lo[0], hi[0]), np.arange(lo[2], hi[2]), indexing='ij')
    s, d = fronts.turn((np.c_[x.ravel(), z.ravel()] + .5) / 10, np.array(spec['origin']), np.array(spec['along']))
    s, d = s.reshape(x.shape), d.reshape(x.shape)
    here = (s > s0) & (s < s1) & (d > d0) & (d < d1)
    parts, _ = label((~full & here[:, None])[:, y0 - lo[1]:y1 - lo[1]])
    street, inside = (np.unique(parts.transpose(0, 2, 1)[q]) for q in (here & (d > d1 - .3), here & (d < d0 + .3)))
    return not set(street[street > 0]) & set(inside[inside > 0])


class Fronts(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.points = street(TREE, POLE, AWNING, shade=True)
        cls.model = fitted(cls.points)

    def test_a_tall_neighbour_does_not_raise_the_roof(self):
        # A strip of a much higher roof reaches over one end of the low one.
        x, d = np.meshgrid(np.arange(0, 9, .05), np.arange(-2, .1, .1))
        y = np.where((x > 7) & (x < 8), 40., 7.)
        points = np.c_[x.ravel(), d.ravel(), y.ravel()]
        top = fronts.roofline(points, [[0, 0], [9, 0]], ['wall'], 7., 2.)
        self.assertEqual(max(y for _, y in top), 7.)

    def test_sparse_half_does_not_discard_a_measured_front(self):
        f = dict(origin=ORIGIN, along=ALONG, s=[0, 16], d=[0, 1.2], side='E', footprint='one',
                 open=[True, False], behind=[0, 16], plan=fronts.box(0, -8, 16, 0))
        centre = np.array([ORIGIN, ORIGIN + 16 * ALONG])
        with tempfile.TemporaryDirectory() as d, patch.object(fronts, 'street', return_value=centre), \
                patch.object(fronts, 'frontages', return_value=[f]), \
                patch.object(fronts, 'fit', side_effect=[self.model, ValueError('too few points')]):
            row, = fronts.block({'addresses': []}, self.points, 'A', 'B', 'C', Path(d))
            self.assertTrue((Path(d) / row['file']).is_file())
            self.assertEqual(row['heldout'], {'error': 'too few points'})

    def test_the_bay_has_its_depth_and_width(self):
        bays = [r for r in self.model['runs'] if r['kind'] == 'bay']
        self.assertEqual(len(bays), 1)
        self.assertAlmostEqual(bays[0]['level'] - self.model['main'], .9, delta=.03)
        self.assertAlmostEqual(bays[0]['s'][1] - bays[0]['s'][0], 3, delta=.1)

    def test_nothing_stands_where_the_tree_the_pole_and_the_awning_are(self):
        for mass in fronts.shape(self.model, fronts.local(self.points, self.model))[0]:
            far = [d - self.model['main'] for s, d in mass['front'] if s > 10.5]
            self.assertLess(max(far), .05)

    def test_without_its_three_guards_the_tree_is_taken_for_wall(self):
        """The fixture can fail: the same tree moves the front once every upright return counts, open air is not asked for and a wall may be seen through."""
        kept = fronts.sheet, fronts.solid_face, fronts.SEEN_THROUGH
        fronts.sheet, fronts.solid_face, fronts.SEEN_THROUGH = lambda p, **_: ~fronts.flat(p), lambda *_: True, 0
        try:
            got = fitted(self.points)
        finally:
            fronts.sheet, fronts.solid_face, fronts.SEEN_THROUGH = kept
        self.assertGreater(max(r['level'] - got['main'] for r in got['runs'] if r['s'][1] > 11), .25)

    def test_the_turret_is_an_arc(self):
        (end, c), = self.model['arcs']
        self.assertEqual(end, 0)
        self.assertAlmostEqual(c['radius'], 1.7, delta=.05)

    def test_the_bay_starts_above_the_ground_floor(self):
        masses, _ = fronts.shape(self.model, fronts.local(self.points, self.model))
        self.assertEqual(len(masses), 2)
        self.assertAlmostEqual(masses[1]['y'][0], 4, delta=.15)
        self.assertAlmostEqual(max(d for _, d in masses[0]['front']), self.model['main'], delta=.01)
        self.assertAlmostEqual(masses[1]['top'][0][1], 12, delta=.1)

    def test_the_built_front_has_no_gap_and_needs_its_lids(self):
        masses, _ = fronts.shape(self.model, fronts.local(self.points, self.model))
        self.assertTrue(sealed(self.model, masses + fronts.lids(masses)))
        self.assertFalse(sealed(self.model, masses))

    def test_a_low_wing_keeps_its_own_height(self):
        wing = np.vstack([face([-.1, 0], [4.9, 0], 0, 3.6), level(0, 4.9, -8, 0, 3.6), face([5, 0], [16, 0], 0, 12), level(5, 16, -8, 0, 12), level(-3, 19, .5, 6, 0)])
        xz = ORIGIN + np.outer(wing[:, 0], ALONG) + np.outer(wing[:, 1], OUT)
        p = np.c_[xz[:, 0], wing[:, 2], xz[:, 1]]
        m = fitted(p)
        mass = fronts.shape(m, fronts.local(p, m))[0][-1]
        size = np.r_[0, np.cumsum(np.linalg.norm(np.diff(np.array(mass['front']), axis=0), axis=1))]
        high = lambda s: np.interp(np.interp(s, [v[0] for v in mass['front'][1:-1]], size[1:-1]), *np.transpose(mass['top']))
        self.assertAlmostEqual(high(3), 3.6, delta=.2)
        self.assertAlmostEqual(high(12), 12, delta=.2)

    def test_a_railing_before_a_wall_is_not_the_wall(self):
        rail = np.vstack([face([11, .9], [15, .9], y, y + 1, 12) for y in (5, 8)])
        got = fitted(street(rail))
        self.assertLess(max(r['level'] - got['main'] for r in got['runs'] if r['s'][1] > 11), .05)


if __name__ == '__main__':
    unittest.main()
