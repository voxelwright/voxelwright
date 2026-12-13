"""Re-pin a pair of private SF builds, writing each shared tile only once."""

import json
import re
import shutil
import stat
import struct
from hashlib import sha256
from pathlib import Path
from typing import NamedTuple

import frontage_trial

from compact_store import split_tile
from coverage import tile_keys
from evidence_tile import GLASS_BIT, WALL_BIT, painted_majority, rows_at
from full_run import HERE, digest, save, verify


class Refit(NamedTuple):
    changes: dict
    verts: list
    segments: dict | None = None


def combine(models):
    """Join independent interior refits before computing any tile vertex indices."""
    trial = Refit({}, [], {})
    parents = set()
    for model in models:
        if model.segments is None:
            raise ValueError("checkpoint requires segment data for every square")
        if model.changes.keys() & trial.changes.keys() or model.segments.keys() & trial.segments.keys():
            raise ValueError("two survey squares claim the same outline")
        for rows in model.segments.values():
            if rows[0].parent in parents:
                raise ValueError("ambiguous trial parent across squares")
            parents.add(rows[0].parent)
        offset = len(trial.verts)
        for key, rows in model.changes.items():
            trial.changes[key] = [[start + offset, *fields] for start, *fields in rows]
        trial.verts.extend(model.verts)
        trial.segments.update(model.segments)
    return trial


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


def replace(blob, model, seen):
    """Keep the published ground, lidar relief, trees, fixtures and per-edge paint."""
    h, terrain, buildings, tail, paint = unpack(blob)
    rows, verts, offsets = [], [], {}
    painted = {struct.unpack_from("<I", data)[0] for data in paint}
    for first, original, vertices in buildings:
        key = outline_key(vertices)
        replacements = model.changes.get(key)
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
            verts.extend(model.verts[start : start + count])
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
        if root.exists():
            visit(root, set())
    return state


def tree_digest(root, label="dist", *, combined=None):
    """Pin every served file, including generated assets outside the terrain manifest."""
    result = sha256()
    for path in sorted(root.rglob("*")):
        if path.is_symlink():
            raise ValueError("Expected physical copies in the private capture")
        if path.is_file():
            row = (label + "/" + path.relative_to(root).as_posix()).encode() + b"\0" + bytes.fromhex(digest(path))
            result.update(row)
            if combined is not None:
                combined.update(row)
    return result.hexdigest()


def snapshot(dist, output, *, renderer_engine=None):
    """Keep both builds and their overlay independent of later rebuilds in the checkout."""
    if output.resolve().is_relative_to(dist.resolve()) or output.exists():
        raise ValueError("use a fresh destination outside the source build")
    sf = dist / "sf"
    # sf/build.mjs writes credits after the page, road files and street libraries.
    if not (sf / "CREDITS.txt").is_file():
        raise ValueError("incomplete SF build")
    folders = ("bay", "kit", "page", "sf")
    # Unbundled builds load the game client and its kits directly.
    optional = ("assets", "characters", "blocks", "make", "probe", "games", "kits", "render", "runtime")
    modules = ("sf-walks.js", "text.js")
    roots = ("page", "make", "kit/src", "blocks", "probe")
    engine = (renderer_engine or HERE.parent).resolve()
    if renderer_engine and not (engine / "page/core.wasm").is_file():
        raise ValueError("build the selected renderer core before staging")
    sources = [dist / folder for folder in folders + optional + modules]
    renderer_sources = {folder: engine / folder for folder in roots}
    for folder in ("runtime", "render", "sf-walks.mjs", "text.mjs"):
        if (engine / folder).exists():
            renderer_sources[folder] = engine / folder
    for folder in ("games/voxels-world/src", "games/voxels-world/places/sf", "kits/characters", "kits/combat", "kits/vehicles", "kits/open-world"):
        if (engine.parent / folder).is_dir():
            renderer_sources[folder] = engine.parent / folder
    sources.extend(renderer_sources.values())
    before = source_state(sources)
    pointer = json.loads((sf / "current.json").read_text())
    old = pointer["release"]
    if not re.fullmatch("[0-9a-f]{64}", old) or pointer["manifest"] != f"releases/{old}/manifest.json":
        raise ValueError("incorrect base pointer")
    page = (sf / "index.html").read_text()
    if "../assets/" in page and not (dist / "assets").is_dir():
        raise ValueError("missing bundled assets")
    if set(re.findall(r"releases/([0-9a-f]{64})/", page)) != {old}:
        raise ValueError("expected a single release pin for the page and street libraries")
    baseline = output.parent / "baseline"
    renderer = output.parent / "renderer"
    if any(renderer.resolve().is_relative_to(source) for source in renderer_sources.values()):
        raise ValueError("stage outside the renderer source folders")
    baseline.mkdir(parents=True)
    renderer.mkdir()
    for module in modules:
        if (dist / module).is_file():
            shutil.copyfile(dist / module, baseline / module)
    for folder in folders + optional:
        if folder in optional and not (dist / folder).is_dir():
            continue
        shutil.copytree(
            dist / folder, baseline / folder, ignore=shutil.ignore_patterns("*.br", "releases")
        )
    release = Path("sf/releases") / old
    shutil.copytree(dist / release, baseline / release, ignore=shutil.ignore_patterns("*.br"))
    for folder, source in renderer_sources.items():
        if source.is_dir():
            shutil.copytree(source, renderer / folder)
        else:
            shutil.copyfile(source, renderer / folder)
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


def remap(blob, segments, copies):
    """Bind to the final tile order, including earlier splits, holes and closing edges."""
    rows = []
    for first, _, vertices in unpack(blob)[2]:
        key = outline_key(vertices)
        if key not in segments:
            continue
        copies.add(key)
        for row in segments[key]:
            edge = row.edge
            a = vertices[edge]
            b = vertices[0 if a[2] & 4 else edge + 1]
            if a[2] & 3 != 3 or row.hi**2 > (b[0] - a[0])**2 + (b[1] - a[1])**2:
                raise ValueError("trial interval outside street edge")
            rows.append(row._replace(edge=first + edge))
    return rows


def repin(root, old, files, model):
    release = root / "sf/releases" / old
    manifest = json.loads((release / "manifest.json").read_text())
    tiles = manifest["levels"][0]["tiles"]
    seen, copies = set(), set()
    additions = records = 0
    for key, rel in files.items():
        path = release / rel
        blob = replace(path.read_bytes(), model, seen)
        path.write_bytes(blob)
        x, z = map(int, key.split("_"))
        verify(path, x * 2500, z * 2500, 2500, 10, 5, 80, 0)
        if model.segments is not None:
            rows = remap(blob, model.segments, copies)
            tail = frontage_trial.encode(rows)
            with path.open("ab") as f:
                f.write(tail)
            with path.open("rb") as f:
                f.seek(len(blob))
                if frontage_trial.decode(f.read()) != rows:
                    raise ValueError(f"incorrect trial records in {key}")
            additions += len(tail)
            records += len(rows)
        tiles[key].update(bytes=path.stat().st_size, sha256=digest(path))
    if not seen or model.changes.keys() - seen:
        raise ValueError(f"absent from release: {len(model.changes.keys() - seen)} changed outlines")
    if model.segments is not None and copies != model.segments.keys():
        raise ValueError("unmapped frontage segments")
    for receipt in release.glob("panel-*"):
        if receipt.is_file():
            receipt.unlink()
    save(release / "manifest.json", manifest)
    pin = digest(release / "manifest.json")
    if pin == old:
        raise ValueError("refit did not change the release")
    release.rename(release.with_name(pin))
    save(root / "sf/current.json", {
        "version": 1, "release": pin, "manifest": f"releases/{pin}/manifest.json",
    })
    page = root / "sf/index.html"
    page.write_text(page.read_text().replace(old, pin))
    print(f"{len(seen)} outlines in {len(files)} verified tiles, release {pin}")
    return pin, dict(tiles=len(files), records=records, trailerBytes=additions)


def stage(name, dist, output, rebuild, *, renderer_engine=None, extra=()):
    """Publish the side build only after its new pin and comparison are complete."""
    if output.exists() or (output.parent / "comparison.json").exists():
        raise ValueError("use a fresh study directory")
    pending = output.with_name("." + output.name + ".building")
    old, candidate = snapshot(dist, pending, renderer_engine=renderer_engine)
    manifest = json.loads((candidate / "manifest.json").read_text())
    tiles = manifest["levels"][0]["tiles"]
    files = {}
    covered = {tile for square in (name, *extra) for tile in tile_keys(square, (8, 0, 0))}
    for level, x, z in sorted(covered):
        if level:
            continue
        key = f"{x}_{z}"
        relative = Path("tiles/0") / (key + ".bay")
        if key not in tiles:
            continue
        if tiles[key]["path"] != str(relative) or digest(candidate / relative) != tiles[key]["sha256"]:
            raise ValueError(f"incorrect base tile {key}")
        files[key] = relative
    before, after, report = rebuild(protected(candidate / rel for rel in files.values()))
    control = old
    if before is not None:
        control, report["controlTiles"] = repin(output.parent / "baseline", old, files, before)
    trial, report["trialTiles"] = repin(pending, old, files, after)
    if control == trial:
        raise ValueError("the experiment produced no difference")
    if report.get("experiment") == "checkpoint":
        report["buildSha256"] = {
            "before": tree_digest(output.parent / "baseline"),
            "after": tree_digest(pending),
        }
    pending.rename(output)
    save(output.parent / "comparison.json", {"before": control, "after": trial, "study": report})
