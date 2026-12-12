"""Private #1438 L0 adapter. No changes to the city's BAY1 writer or verifier."""

import argparse
import struct
from pathlib import Path
from typing import NamedTuple

FALLBACK, SHOP, GARAGE, LOADING, LOBBY, HOME = range(6)
UNKNOWN, INFERRED, EXISTING = range(3)
CATEGORIES = (
    "", "bakery", "bank", "bar", "books", "boutique", "burger", "cinema", "coffee",
    "corner_store", "fitness", "florist", "grocery", "hardware", "ice_cream", "market",
    "pharmacy", "pizza", "restaurant", "salon", "service", "supermarket", "urgent_care",
)
LAND = ("unknown", "residential", "mixed", "commercial", "industrial", "civic")
HEADER = struct.Struct("<4sI")
RECORD = struct.Struct("<12i")


class Segment(NamedTuple):
    """Offsets along a directed exterior edge, and absolute ground Y, in 10 cm cells."""

    edge: int  # relative to the building until mapped to a tile
    parent: int
    lo: int
    hi: int
    entrance: int  # -1 without an entrance
    grade: int
    use: int
    category: int
    year: int
    land: int
    height: int
    confidence: int


def encode(rows):
    if not rows:
        return b""
    return HEADER.pack(b"SFF1", len(rows)) + b"".join(RECORD.pack(*r) for r in rows)


def decode(tail):
    """Only called at the known end of the verified base, never by scanning for magic."""
    if not tail:
        return []
    if len(tail) < HEADER.size:
        raise ValueError("short trial header")
    magic, count = HEADER.unpack_from(tail)
    if magic != b"SFF1" or not count or len(tail) != HEADER.size + count * RECORD.size:
        raise ValueError("invalid trial trailer")
    rows = []
    for words in RECORD.iter_unpack(tail[HEADER.size:]):
        row = Segment(*words)
        if (
            row.edge < 0 or row.parent <= 0 or not 0 <= row.lo < row.hi
            or (row.entrance != -1 and not row.lo <= row.entrance < row.hi)
            or not -32768 <= row.grade <= 32767 or not 0 <= row.height <= 32767
            or not 0 <= row.year <= 9999
            or not FALLBACK <= row.use <= HOME or not UNKNOWN <= row.confidence <= EXISTING
            or not 0 <= row.category < len(CATEGORIES) or not 0 <= row.land < len(LAND)
            or (rows and (row.edge, row.lo) < (rows[-1].edge, rows[-1].hi))
        ):
            raise ValueError("invalid or overlapping trial segment")
        rows.append(row)
    return rows


def fixture():
    """One synthetic 20 m north wall. Keep a stoop and garage beside a new shop."""
    head = struct.pack("<16i", 0x31594142, 0, 0, 320, 10, 33, 0, 0, 5, 64, 0, 0, 1, 4, 0, 0)
    ground = struct.pack("<h", 100) * 33**2
    built = [12 <= x < 52 and 12 <= z < 32 for z in range(64) for x in range(64)]
    top = b"".join(struct.pack("<h", 196 if b else -32768) for b in built)
    surface = bytes(17 if b else 1 for b in built) + bytes([9]) * 64**2
    house = struct.pack("<6i", 0, 4, 9 | 48 << 8, 265, 32 | 40 << 8 | 1 << 16, 100)
    front = 3 | 128 | 196 << 8 | 14 << 24
    corners = struct.pack("<12i", 60, 60, front, 260, 60, 1, 260, 160, 1, 60, 160, 5)
    base = head + ground + top + surface + house + corners
    door = Segment(0, 42, 0, 35, 18, 100, HOME, 0, 1930, 2, 96, EXISTING)
    garage = door._replace(lo=110, hi=155, entrance=132, use=GARAGE)
    shop = door._replace(lo=40, hi=100, entrance=70, use=SHOP, category=8, confidence=INFERRED)
    return {
        "legacy": base,
        "before": base + encode([door, garage]),
        "after": base + encode([door, shop, garage]),
    }


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("dest", type=Path, help="write three small synthetic tiles to a fresh folder")
    dest = parser.parse_args().dest
    dest.mkdir(parents=True)
    for name, blob in fixture().items():
        (dest / (name + ".bay")).write_bytes(blob)
