"""Local frontage inference, including the destructive whole-building control."""

import unittest
from collections import Counter
from types import SimpleNamespace

import numpy as np

from frontage_segments import Building, infer, land_use, project, stalls
from frontage_trial import CATEGORIES, EXISTING, FALLBACK, GARAGE, HOME, INFERRED, LOBBY, SHOP
from north_beach_stage import outline_key
from street_detail import facade_features


def place(x, z=60, **fields):
    return dict({"x": x / 10, "z": z / 10, "nx": 0, "nz": -1, "c": "coffee"}, **fields)


class Fronts(unittest.TestCase):
    def setUp(self):
        # 10% eastward rise. Only the north and east edges look onto streets.
        self.sq = SimpleNamespace(
            h=[0, 0, 0, 320, 10, 33, 0, 0],
            ground=np.tile(np.arange(100, 133), (33, 1)),
            verts=[[60, 60, 3], [260, 60, 3], [260, 160, 1], [60, 160, 5]],
        )
        self.row = [0, 4, 9, 265, 32 | 40 << 8 | 1 << 16, 100]
        self.key = outline_key(self.sq.verts)
        self.catalog = {self.key: Building(self.row, 1930, 2, 96, True)}
        facade_features(self.sq, self.row, [0, 1], [200, 100, 200, 100], 1930, 2, 3, Counter())

    def plan(self, *shops):
        match, counts = project(self.sq, self.catalog, shops)
        return infer(self.sq, self.catalog, match, counts)[self.key]

    def test_whole_shop_loses_both_accesses_but_a_segment_preserves_positions(self):
        before = self.plan()
        after = self.plan(place(130))
        access = [r for r in before if r.use in (HOME, GARAGE)]
        self.assertEqual([(r.entrance, r.grade) for r in access], [(18, 108), (132, 119)])
        self.assertEqual(access, [r for r in after if r.use in (HOME, GARAGE)])
        shop, = [r for r in after if r.use == SHOP]
        self.assertEqual((shop.edge, shop.entrance, shop.grade, shop.category), (0, 70, 113, 8))
        self.assertTrue(access[0].hi <= shop.lo < shop.hi <= access[1].lo)
        # The historical control reruns facade_features with a single use for every wall.
        self.row[4] |= 1 << 20
        for v in self.sq.verts:
            v[2] &= 0xFFFFFF
        facade_features(self.sq, self.row, [0, 1], [200, 100, 200, 100], 1930, 2, 3, Counter())
        self.assertFalse(any(v[2] >> 24 & 12 for v in self.sq.verts))
        self.assertEqual(sum(bool(v[2] >> 24 & 16) for v in self.sq.verts), 2)

    def test_reject_wrong_normal_short_clearance_setback_and_access_conflicts(self):
        for s in (
            place(130, nz=1), place(130, nz=0), place(130, nx=0.2),
            place(130, 61.51), place(64), place(78), place(192),
            place(130, 160, nz=1), place(float("nan")),
        ):
            self.assertFalse(any(r.use == SHOP for r in self.plan(s)), s)
        self.assertTrue(any(r.use == SHOP for r in self.plan(place(130, 61.5, nx=0.17))))

    def test_corner_and_competing_claims_are_order_independent(self):
        points = [place(120), place(125), place(260, 100, nx=1, nz=0, c="florist")]
        segments = self.plan(*points)
        self.assertEqual(segments, self.plan(*reversed(points)))
        self.assertEqual(len({r.parent for r in segments}), 1)
        self.assertEqual([(r.edge, r.category) for r in segments if r.use == SHOP],
                         [(1, CATEGORIES.index("florist"))])
        self.assertTrue(all(r.hi <= s.lo for r, s in zip(segments, segments[1:]) if r.edge == s.edge))

    def test_lobby_garage_and_last_bay_take_precedence(self):
        for use in (LOBBY, GARAGE):
            self.row[4] = self.row[4] & ~(7 << 20) | use << 20
            self.assertFalse(any(r.use == SHOP for r in self.plan(place(130))))
        self.row[4] &= ~(7 << 20)
        self.sq.verts[0][2] &= ~(4 << 24)
        segments = self.plan(place(240), place(130))
        self.assertEqual([r.entrance for r in segments if r.use == SHOP], [70])
        self.assertEqual([r.entrance for r in segments if r.use == GARAGE], [180])

    def test_single_claim_at_a_stoop_uses_the_only_shop_sized_gap_and_its_grade(self):
        self.sq.verts = [[60, 60, 3 | 8 << 24], [126, 60, 1], [126, 160, 1], [60, 160, 5]]
        self.key = outline_key(self.sq.verts)
        self.catalog = {self.key: Building(self.row, 1930, 2, 96, True)}
        door, gap = self.plan()
        self.assertEqual((door.use, door.hi, gap.hi), (HOME, 34, 66))
        preserved, shop = self.plan(place(72))
        self.assertEqual(door, preserved)
        self.assertEqual((shop.use, shop.lo, shop.hi, shop.entrance, shop.grade, shop.confidence),
                         (SHOP, gap.lo, gap.hi, 50, 111, INFERRED))

    def test_never_shift_a_claim_out_of_a_garage_or_choose_between_alternatives(self):
        home = (0, 35, 19, HOME, EXISTING)
        garage = (68, 100, 84, GARAGE, EXISTING)
        point = (12, 8)
        for claims, barriers, end in (
            ([point], [home], 58),  # too narrow
            ([point], [home], 150),  # room for multiple displays
            ([point], [home, garage], 131),  # two possible gaps
            ([point], [home, (*garage[:-1], INFERRED)], 100),
            ([(84, 8)], [home, garage], 100),
            ([point, (30, 8)], [home], 66),
        ):
            self.assertEqual(list(stalls(claims, barriers, end, Counter())), [])
        self.assertEqual(list(stalls([point], [home, garage], 100, Counter())),
                         [(35, 68, 51, SHOP, INFERRED, 8)])

    def test_interiors_and_ambiguous_adjacent_outlines_never_get_tenants(self):
        # A courtyard happens to face the same way as the exterior.
        self.sq.verts += [[90, 75, 3], [230, 75, 3], [230, 140, 3], [90, 140, 7]]
        self.row[1] = 8
        self.assertFalse(any(r.use == SHOP for r in self.plan(place(130, 75))))
        other = [[x, z + 1, f] for x, z, f in self.sq.verts[:4]]
        self.sq.verts += other
        self.catalog[outline_key(other)] = Building([8, 4, *self.row[2:]], 1910, 1, 96, True)
        self.assertFalse(any(r.use == SHOP for r in self.plan(place(130))))

    def test_unclassified_land_and_unused_street_retain_fallback(self):
        self.assertEqual(land_use({}, 0), 0)
        self.assertEqual(land_use({"retail": "100.0"}, 2), 2)
        self.assertEqual(land_use({"pdr": "100"}, 0), 4)
        self.assertTrue(any(r.use == FALLBACK for r in self.plan()))

    def test_corner_claim_keeps_existing_commercial_wall_on_fallback(self):
        # A 2.9 m return can fit a display but a point right at its corner is ambiguous.
        self.sq.verts = [[60, 60, 1], [60, 160, 1], [89, 160, 1], [89, 60, 7]]
        self.row[4] |= 1 << 20
        self.key = outline_key(self.sq.verts)
        self.catalog = {self.key: Building(self.row, 1930, 2, 96, True)}
        wall, = self.plan(place(60))
        self.assertEqual((wall.edge, wall.use, wall.lo, wall.hi, wall.entrance), (3, FALLBACK, 0, 29, -1))
        self.assertEqual(self.row[4] >> 20 & 7, SHOP)
        shop, = self.plan(place(70))
        self.assertEqual((shop.edge, shop.use, shop.entrance), (3, SHOP, 19))

    def test_unknown_ground_floor_code_never_grants_a_shop(self):
        self.row[4] |= 7 << 20
        self.assertEqual(self.plan(place(130)), self.plan())
