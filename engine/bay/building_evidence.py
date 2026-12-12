"""Count photo-backed street edges in the actual L0 release, including seam copies once."""
from collections import Counter
from hashlib import sha256
import json
import struct
from pathlib import Path

from compact_store import split_tile
from evidence_tile import WALL_BIT, rows_at, load_reviewed


def count_edges(data, reviewed):
    h = struct.unpack_from("<16i", data)
    start = rows_at(h)
    points = start + 24 * h[12]
    _, paint = split_tile(data)
    painted = {struct.unpack_from("<I", row)[0] for row in paint or ()}
    counts = Counter()
    for first, n, wall, trim, _, _ in struct.iter_unpack("<6i", data[start:points]):
        vs = list(struct.iter_unpack("<3i", data[points + 12*first:points + 12*(first+n)]))
        match = None
        if reviewed:
            rec = reviewed.get(";".join(f"{x},{z}" for x, z, _ in vs))
            if rec and rec["ends"] == [i for i, (_, _, f) in enumerate(vs) if f & 4 or i+1 == n]:
                # WALL_BIT alone also marks documented cladding, and is absent
                # on material-only reviews. Check the actual approved fields.
                original = rec["fromWall"]
                expected = (original & ~15) | rec.get("material", original & 15)
                if "palette" in rec:
                    expected = expected & ~0xff00 | rec["palette"] << 8
                match = wall == expected and bool(trim & WALL_BIT) == ("palette" in rec)
        ring = 0
        for i, (x, z, flags) in enumerate(vs):
            end = bool(flags & 4) or i+1 == n
            u, v, _ = vs[ring if end else i+1]
            if end:
                ring = i + 1
            if not flags & 2 or (x, z) == (u, v):
                continue
            # Buildings are repeated in each intersecting tile with a halo.
            if not (2*h[1] <= x+u < 2*(h[1]+h[3]) and 2*h[2] <= z+v < 2*(h[2]+h[3])):
                continue
            counts["streetEdges"] += 1
            counts["reviewed"] += int(bool(match))
            counts["painted"] += int(first+i in painted)
            counts["either"] += int(bool(match) or first+i in painted)
    return counts


def coverage(manifest):
    doc = json.loads(manifest.read_text())
    reviews, _ = load_reviewed(Path(__file__).with_name("evidence-reviewed-sf.json"), doc["frame"])
    tiles = next(level for level in doc["levels"] if level["level"] == 0)["tiles"]
    counts = Counter()
    for key, meta in tiles.items():
        data = (manifest.parent / meta["path"]).read_bytes()
        if sha256(data).hexdigest() != meta["sha256"]:
            raise ValueError(f"tile {key} differs from the selected release")
        counts.update(count_edges(data, reviews.get(tuple(map(int, key.split("_"))))))
    return dict(counts, tiles=len(tiles), reviewedShare=counts["reviewed"]/counts["streetEdges"],
                eitherShare=counts["either"]/counts["streetEdges"])
