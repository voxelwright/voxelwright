"""What may put a shop front on a building (#2319)."""

import unittest

import numpy as np

from shop_evidence import GARAGE, LOADING, LOBBY, OUT, PLAIN, SHOP, WITH_GARAGE, Places, encode, ground_use, outline

HOUSE = [[0, 0, 3], [80, 0, 1], [80, 200, 1], [0, 200, 5]]


class Evidence(unittest.TestCase):
    def test_a_registration_needs_a_listed_place_or_retail_floor_area(self):
        rental, cafe, office = {"72"}, {"72", "54"}, {"54"}
        for lot, business, listed, use in [
            ({}, rental, False, PLAIN),
            ({}, cafe, True, SHOP),
            ({}, office, True, PLAIN),
            ({"retail": "850"}, set(), False, SHOP),
            ({"retail": "0", "pdr": "900"}, cafe, False, LOADING),
            ({"mips": "900"}, cafe, False, LOBBY),
            ({"mips": "900"}, cafe, True, SHOP),
            ({"garage": True, "retail": "850"}, cafe, True, GARAGE),
        ]:
            self.assertEqual(ground_use(lot, business, True, listed), use, (lot, business, listed))
        self.assertEqual(ground_use({"mips": "900"}, set(), False, False), PLAIN)

    def test_a_place_counts_only_on_the_buildings_own_wall(self):
        for x, z, on in [(4, 0, True), (4, -1.4, True), (4, -1.6, False), (9.6, 10, False)]:
            self.assertEqual(Places([{"x": x, "z": z}]).on(HOUSE), on, (x, z))

    def test_a_courtyard_does_not_replace_the_street_outline(self):
        court = [[30, 50, 1], [50, 50, 1], [50, 90, 5]]
        self.assertEqual(outline(HOUSE + court).area, 80 * 200)

    def test_the_list_is_sorted_and_the_committed_one_is_whole(self):
        lost = {(500, 40, 570, 130): LOBBY, (-8, 40, 52, 130): PLAIN | WITH_GARAGE}
        words = np.frombuffer(encode(lost), "<i4").reshape(-1, 4).tolist()
        self.assertEqual(words, [[-8, 40, 60 | 90 << 16, 16], [500, 40, 70 | 90 << 16, 4]])
        city = np.frombuffer(OUT.read_bytes(), "<i4").reshape(-1, 4)
        self.assertGreater(len(city), 1000)
        keys = [(x, z, size & 65535, size >> 16) for x, z, size, _ in city.tolist()]
        self.assertEqual(keys, sorted(set(keys)))
        self.assertFalse(np.isin(city[:, 3] & 7, [SHOP, 5, 6, 7]).any())


if __name__ == "__main__":
    unittest.main()
