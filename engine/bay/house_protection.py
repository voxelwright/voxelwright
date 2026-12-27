"""Keep photo paint that actually sets a release building's wall colour (#2580)."""

import struct

from compact_store import split_tile
from evidence_tile import WALL_BIT, painted_majority


def photo_wall_starts(data, rows):
    """First vertex of each outline whose SFPT paint wins in bay/pack.rs::read_bay1."""
    _, paint = split_tile(data)
    if not paint:
        return set()
    cells = {struct.unpack_from("<I", edge)[0]: edge[12:] for edge in paint}
    if len(cells) != len(paint):
        raise ValueError("duplicate SFPT edge")
    protected = set()
    for start, count, _, trim, *_ in rows:
        # A measured wall takes precedence over SFPT. Sparse paint may yield no colour.
        if trim & WALL_BIT:
            continue
        own = {i: cells[i] for i in range(start, start + count) if i in cells}
        if own and painted_majority(own, start, count) is not None:
            protected.add(start)
    return protected
