"""The small loader fixture works without the survey archive or the bake venv."""

import struct
import unittest

from frontage_trial import decode, encode, fixture


class Trailer(unittest.TestCase):
    def test_one_wall_changes_only_by_adding_a_shop(self):
        tiles = fixture()
        base = tiles["legacy"]
        self.assertEqual(len(base), 64 + 2 * 33**2 + 4 * 64**2 + 24 + 4 * 12)
        for blob in tiles.values():
            self.assertTrue(blob.startswith(base))
        control = decode(tiles["before"][len(base):])
        tail = tiles["after"][len(base):]
        self.assertEqual(tail[:8], b"SFF1\x03\0\0\0")
        rows = decode(tail)
        self.assertEqual([rows[0], rows[2]], control)
        self.assertEqual([r.use for r in rows], [5, 1, 2])
        self.assertEqual(struct.unpack_from("<12i", tail, 56), (0, 42, 40, 100, 70, 100, 1, 8, 1930, 2, 96, 1))
        self.assertEqual(encode([]), b"")
        self.assertEqual(decode(b""), [])

    def test_corrupt_and_overlapping_ranges_fail_closed(self):
        tiles = fixture()
        tail = tiles["after"][len(tiles["legacy"]):]
        door, shop, garage = decode(tail)
        for bad in (
            tail[:6], tail[:-1], tail + b"!", b"oops" + tail[4:],
            encode([shop, door]), encode([door, shop._replace(lo=34)]),
            encode([garage._replace(entrance=garage.hi)]), encode([shop._replace(use=8)]),
        ):
            with self.assertRaises(ValueError):
                decode(bad)

    def test_metadata_matches_reader_limits(self):
        tiles = fixture()
        door = decode(tiles["before"][len(tiles["legacy"]):])[0]
        for field, low, high in (("year", 0, 9999), ("grade", -32768, 32767), ("height", 0, 32767)):
            for value in (low, high):
                row = door._replace(**{field: value})
                self.assertEqual(decode(encode([row])), [row])
            for value in (low - 1, high + 1):
                with self.subTest(field=field, value=value), self.assertRaises(ValueError):
                    decode(encode([door._replace(**{field: value})]))
