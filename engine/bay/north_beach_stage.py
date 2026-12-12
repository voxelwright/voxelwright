"""Re-pin a private copy of a built SF release with only #1437's near building rows replaced."""

import json
import shutil
import struct
from pathlib import Path

from compact_store import split_tile
from coverage import tile_keys
from evidence_tile import WALL_BIT, rows_at
from full_run import digest, save, verify


def outline_key(vertices):
    return tuple((x, z, flags & 4) for x, z, flags in vertices)


def unpack(blob):
    base, paint = split_tile(blob)
    h = list(struct.unpack_from("<16i", base))
    start = rows_at(h)
    end = start + 24 * h[12]
    last = end + 12 * h[13]
    vertices = list(struct.iter_unpack("<3i", base[end:last]))
    buildings = [
        (first, row, vertices[first : first + count])
        for first, count, *row in struct.iter_unpack("<6i", base[start:end])
    ]
    return h, base[64:start], buildings, base[last:], paint or []


def protected(tiles):
    result = set()
    for path in tiles:
        _, _, buildings, _, paint = unpack(path.read_bytes())
        painted = {struct.unpack_from("<I", data)[0] for data in paint}
        for first, row, vertices in buildings:
            if row[1] & WALL_BIT or painted.intersection(range(first, first + len(vertices))):
                result.add(outline_key(vertices))
    return result


def replace(blob, changes, sq, seen):
    """Keep the published ground, lidar relief, trees, fixtures and per-edge paint."""
    h, terrain, buildings, tail, paint = unpack(blob)
    rows, verts, offsets = [], [], {}
    for first, original, vertices in buildings:
        key = outline_key(vertices)
        replacements = changes.get(key)
        if not replacements:
            offsets[first] = len(verts)
            rows.append((len(verts), len(vertices), *original))
            verts.extend(vertices)
            continue
        seen.add(key)
        for start, count, wall, trim, style, base in replacements:
            if len(replacements) == 1:
                offsets[first] = len(verts)
            if original[1] & WALL_BIT:
                wall, trim = original[:2]
            rows.append((len(verts), count, wall, trim, style, base))
            verts.extend(sq.verts[start : start + count])
    h[12:14] = len(rows), len(verts)
    result = struct.pack("<16i", *h) + terrain
    result += b"".join(struct.pack("<6i", *r) for r in rows)
    result += b"".join(struct.pack("<3i", *v) for v in verts) + tail
    if paint:
        result += struct.pack("<4sI", b"SFPT", len(paint))
        for record in paint:
            edge = struct.unpack_from("<I", record)[0]
            first = next(i for i, _, v in buildings if i <= edge < i + len(v))
            result += struct.pack("<I", offsets[first] + edge - first) + record[4:]
    return result


def stage(name, dist, output, rebuild):
    """Use a fresh copy. Never leave old Brotli twins or modify the shared build."""
    if output.resolve().is_relative_to(dist.resolve()) or output.exists():
        raise ValueError("use a fresh destination outside the source build")
    sf = dist / "sf"
    pointer = json.loads((sf / "current.json").read_text())
    old = pointer["release"]
    source = sf / "releases" / old
    if digest(source / "manifest.json") != old:
        raise ValueError("incorrect base release digest")
    manifest = json.loads((source / "manifest.json").read_text())
    tiles = manifest["levels"][0]["tiles"]
    files = {}
    for level, x, z in tile_keys(name, (8, 0, 0)):
        if level:
            continue
        key = f"{x}_{z}"
        relative = Path("tiles/0") / (key + ".bay")
        if key not in tiles:
            continue
        if tiles[key]["path"] != str(relative) or digest(source / relative) != tiles[key]["sha256"]:
            raise ValueError(f"incorrect base tile {key}")
        files[key] = relative
    changes, sq = rebuild(protected(source / rel for rel in files.values()))
    candidate = output / "sf/releases/candidate"
    for folder in ("assets", "bay", "kit", "page", "sf"):
        shutil.copytree(
            dist / folder, output / folder, ignore=shutil.ignore_patterns("*.br", "releases")
        )
    shutil.copytree(source, candidate, ignore=shutil.ignore_patterns("*.br"))
    seen = set()
    for key, rel in files.items():
        path = candidate / rel
        path.write_bytes(replace(path.read_bytes(), changes, sq, seen))
        x, z = map(int, key.split("_"))
        verify(path, x * 2500, z * 2500, 2500, 10, 5, 80, 0)
        tiles[key].update(bytes=path.stat().st_size, sha256=digest(path))
    if not seen or changes.keys() - seen:
        raise ValueError(f"absent from release: {len(changes.keys() - seen)} changed outlines")
    save(candidate / "manifest.json", manifest)
    pin = digest(candidate / "manifest.json")
    candidate.rename(candidate.with_name(pin))
    pointer.update(release=pin, manifest=f"releases/{pin}/manifest.json")
    save(output / "sf/current.json", pointer)
    page = output / "sf/index.html"
    page.write_text(page.read_text().replace(old, pin))
    print(f"{len(seen)} outlines in {len(files)} verified tiles, release {pin}")
