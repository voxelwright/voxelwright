"""Re-pin a private copy of a built SF release with only #1437's near building rows replaced."""

import json
import re
import shutil
import stat
import struct
from pathlib import Path

from compact_store import split_tile
from coverage import tile_keys
from evidence_tile import GLASS_BIT, WALL_BIT, painted_majority, rows_at
from full_run import HERE, digest, save, verify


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
    """Reserve the wall actually seen in the release, including painted edge majorities."""
    result = {}
    for path in tiles:
        _, _, buildings, _, paint = unpack(path.read_bytes())
        painted = {struct.unpack_from("<I", data)[0]: data[12:] for data in paint}
        for first, (wall, trim, *_), vertices in buildings:
            if trim & WALL_BIT:
                result[outline_key(vertices)] = wall
            elif not painted.keys().isdisjoint(range(first, first + len(vertices))):
                tint = painted_majority(painted, first, len(vertices))
                # Sparse texels still pin vertex indices, but the renderer
                # has no whole-wall colour from them. Keep any stronger copy.
                key = outline_key(vertices)
                if tint is None:
                    result.setdefault(key, None)
                else:
                    result[key] = (wall & 255) | tint << 8
    return result


def replace(blob, changes, sq, seen):
    """Keep the published ground, lidar relief, trees, fixtures and per-edge paint."""
    h, terrain, buildings, tail, paint = unpack(blob)
    rows, verts, offsets = [], [], {}
    painted = {struct.unpack_from("<I", data)[0] for data in paint}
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
            # Material-only reviews have no wall evidence bit. The experiment
            # never changes the published cladding or glass measurements.
            wall = (wall & ~15) | (original[0] & 15)
            if original[1] & GLASS_BIT:
                trim = (trim & 0x1FFFF) | (original[1] & ~0x1FFFF)
            has_paint = not painted.isdisjoint(range(first, first + len(vertices)))
            if original[1] & WALL_BIT or (has_paint and not trim & WALL_BIT):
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


def source_state(roots):
    """Follow the same links as copytree, including --fast builds with linked release folders."""
    state = {}

    def visit(path, ancestors):
        s = path.stat()
        identity = (s.st_dev, s.st_ino)
        state[path] = (*identity, s.st_size, s.st_mtime_ns, s.st_ctime_ns)
        if stat.S_ISDIR(s.st_mode):
            if identity in ancestors:
                raise ValueError(f"directory cycle in source build: {path}")
            parents = ancestors | {identity}
            for child in path.iterdir():
                if child.suffix != ".br":
                    visit(child, parents)

    for root in roots:
        if root.is_dir():
            visit(root, set())
    return state


def snapshot(dist, output):
    """Keep both builds and their overlay independent of later rebuilds in the checkout."""
    if output.resolve().is_relative_to(dist.resolve()) or output.exists():
        raise ValueError("use a fresh destination outside the source build")
    sf = dist / "sf"
    # sf/build.mjs writes credits after the page, road files and street libraries.
    if not (sf / "CREDITS.txt").is_file():
        raise ValueError("incomplete SF build")
    folders = ("assets", "bay", "kit", "page", "sf")
    optional = ("characters", "blocks", "make", "probe")
    roots = ("page", "make", "kit/src", "blocks", "probe")
    sources = [dist / folder for folder in folders + optional]
    sources.extend(HERE.parent / folder for folder in roots)
    before = source_state(sources)
    pointer = json.loads((sf / "current.json").read_text())
    old = pointer["release"]
    if not re.fullmatch("[0-9a-f]{64}", old) or pointer["manifest"] != f"releases/{old}/manifest.json":
        raise ValueError("incorrect base pointer")
    page = (sf / "index.html").read_text()
    if set(re.findall(r"releases/([0-9a-f]{64})/", page)) != {old}:
        raise ValueError("expected a single release pin for the page and street libraries")
    baseline = output.parent / "baseline"
    renderer = output.parent / "renderer"
    if any(renderer.resolve().is_relative_to(HERE.parent / folder) for folder in roots):
        raise ValueError("stage outside the renderer source folders")
    baseline.mkdir(parents=True)
    renderer.mkdir()
    for folder in folders + optional:
        if folder in optional and not (dist / folder).is_dir():
            continue
        shutil.copytree(
            dist / folder, baseline / folder, ignore=shutil.ignore_patterns("*.br", "releases")
        )
    release = Path("sf/releases") / old
    shutil.copytree(dist / release, baseline / release, ignore=shutil.ignore_patterns("*.br"))
    for folder in roots:
        shutil.copytree(HERE.parent / folder, renderer / folder)
    if not (baseline / "sf/CREDITS.txt").is_file() or source_state(sources) != before:
        raise ValueError("source build or renderer changed during copy")
    for path in (sf, baseline / "sf"):
        if (
            json.loads((path / "current.json").read_text()) != pointer
            or (path / "index.html").read_text() != page
        ):
            raise ValueError("source build changed during copy")
    if digest(baseline / release / "manifest.json") != old:
        raise ValueError("incorrect copied manifest digest")
    # The terrain manifest does not include the street graph's road markings.
    # Derive both builds from the same checked copy.
    shutil.copytree(baseline, output)
    for receipt in (output / release).glob("panel-*"):
        if receipt.is_file():
            receipt.unlink()
    return old, output / release


def stage(name, dist, output, rebuild):
    """Publish the side build only after its new pin and comparison are complete."""
    if output.exists() or (output.parent / "comparison.json").exists():
        raise ValueError("use a fresh study directory")
    pending = output.with_name("." + output.name + ".building")
    old, candidate = snapshot(dist, pending)
    manifest = json.loads((candidate / "manifest.json").read_text())
    tiles = manifest["levels"][0]["tiles"]
    files = {}
    for level, x, z in tile_keys(name, (8, 0, 0)):
        if level:
            continue
        key = f"{x}_{z}"
        relative = Path("tiles/0") / (key + ".bay")
        if key not in tiles:
            continue
        if tiles[key]["path"] != str(relative) or digest(candidate / relative) != tiles[key]["sha256"]:
            raise ValueError(f"incorrect base tile {key}")
        files[key] = relative
    changes, sq = rebuild(protected(candidate / rel for rel in files.values()))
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
    if pin == old:
        raise ValueError("refit did not change the release")
    candidate.rename(candidate.with_name(pin))
    save(
        pending / "sf/current.json",
        {"version": 1, "release": pin, "manifest": f"releases/{pin}/manifest.json"},
    )
    page = pending / "sf/index.html"
    page.write_text(page.read_text().replace(old, pin))
    pending.rename(output)
    save(output.parent / "comparison.json", {"before": old, "after": pin})
    print(f"{len(seen)} outlines in {len(files)} verified tiles, release {pin}")
