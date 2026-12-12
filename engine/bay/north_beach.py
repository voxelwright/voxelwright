"""Refit retained survey squares in one private pair of SF builds."""

import argparse
import gzip
import itertools
import json
import math
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
import zipfile
import zlib
from collections import Counter
from copy import copy
from pathlib import Path

import numpy as np
from shapely import STRtree, contains_xy, get_parts, line_merge
from shapely.geometry import LineString, Point, Polygon, box
from shapely.ops import split

import appearance
import intermediate
import street_detail
import street_graph
import street_trees
import surface_detail
from bake import PLASTER
from coverage import bounds
from evidence_tile import WALL_BIT
from frontage_segments import Building, edges, exterior, infer, inventory, land_use, project
from frontage_trial import fixture
from full_run import BAY, HERE, digest, save, verify
from north_beach_stage import Refit, combine, outline_key, stage

NAME = "551.7_4183.5"
LOT = 76.2  # 25 feet, in 10 cm cells. All lengths and heights below are in cells.


def fit_floors(rise, year, stories):
    """Allow a taller shop or raised entrance, but reject unit-level condo counts."""
    typical = 35 if 0 < year < 1920 else 32 if not year or year < 1960 else 30
    keep = stories > 0 and typical - 6 <= rise / stories <= typical + 7
    floors = stories if keep else max(1, round(rise / typical))
    return floors, max(20, round(rise / floors)), keep


def module_width(width):
    # frontage::bay_module projects alternate full modules. Give each 25 ft
    # of frontage two slots, one flat (the entrance) and one projecting.
    bays = max(1, round(width / LOT))
    return max(16, math.floor(width / (2 * bays)))


def front(vertices):
    """Measure the projected run of a faceted front, without counting the returns twice."""
    sides = [
        (a, b, math.dist(a[:2], b[:2])) for a, b in exterior(vertices) if a[2] & 2 and a[:2] != b[:2]
    ]
    if not sides:
        return None
    a, b, length = max(sides, key=lambda s: (bool(s[0][2] >> 24 & 8), s[2]))
    start, end = np.array(a[:2]), np.array(b[:2])
    axis = (end - start) / length
    # Consider the bays and cheeks within 2 m of this wall, on the same elevation.
    points = [p[:2] for u, v, _ in sides for p in (u, v)]
    local = np.array(points) - start
    along = local[np.abs(local @ [-axis[1], axis[0]]) <= 20] @ axis
    return start, end, float(np.ptp(along))


def sample(grid, origin, points):
    x, z = np.floor((points - origin) / 5).astype(int).T
    return grid[z, x].astype(float)


def section(shape, grid, origin):
    """Roof returns inside this part, excluding the half-metre facade fringe."""
    x0, z0, x1, z1 = shape.bounds
    x, z = np.meshgrid(
        *[
            np.arange(math.floor((lo - o) / 5), math.ceil((hi - o) / 5)) * 5 + o + 2.5
            for lo, hi, o in ((x0, x1, origin[0]), (z0, z1, origin[1]))
        ]
    )
    mask = contains_xy(shape.buffer(-5), x, z)
    values = sample(grid, origin, np.column_stack((x[mask], z[mask])))
    good = values[values > -32768]
    if len(good) < max(12, len(values) * 0.6):
        return None
    return round(float(np.median(good)))


def roof_step(shape, seam, grid, origin):
    """The roof must actually step at the lot line, not just slope across the lot."""
    if seam.is_empty:
        return False
    a, b = np.array(seam.coords)[[0, -1]]
    length = math.dist(a, b)
    # The sampler uses one normal. Never replace a dogleg with a diagonal cut.
    if length < 35 or seam.length > length + 1e-6:
        return False
    axis = (b - a) / length
    normal = np.array([-axis[1], axis[0]])
    mid = a + np.arange(5, length - 4, 5)[:, None] * axis
    # The two surveys can be offset. Look for a jump between two
    # samples within a metre of the line and stable surfaces either side.
    offsets = (-15, -10, 10, 15)
    points = [mid + d * normal for d in offsets]
    ok = contains_xy(shape, *points[0].T) & contains_xy(shape, *points[-1].T)
    heights = np.array([sample(grid, origin, p[ok]) for p in points])
    outer_l, left, right, outer_r = heights[:, (heights > -32768).all(axis=0)]
    step = left - right
    slope = abs(outer_l - left) + abs(outer_r - right)
    delta = step[abs(step) > 2 * slope]
    return max(np.sum(delta >= 10), np.sum(delta <= -10)) >= max(6, 0.6 * len(mid))


def divide(shape, lots, grid, origin, stats, min_area=None):
    """Split at a surveyed boundary, keeping the entire footprint even where lots miss it."""
    if len(lots) < 2:
        return [shape]
    if min_area is None:
        min_area = 0.15 * shape.area
    reason = "noSharedLine"
    for i, lot in enumerate(lots):
        for other in lots[i + 1 :]:
            common = lot.boundary.intersection(other.boundary).intersection(shape)
            for seam in get_parts(line_merge(common)):
                if seam.geom_type != "LineString" or seam.length < 35:
                    continue
                reason = "noRoofStep"
                if not roof_step(shape, seam, grid, origin):
                    continue
                # Survey lines sometimes stop just inside a footprint or at a courtyard.
                a, b = np.array(seam.coords)[[0, -1]]
                axis = (b - a) / np.linalg.norm(b - a)
                cut = LineString([a - 30 * axis, b + 30 * axis])
                parts = list(split(shape, cut).geoms)
                reason = "ambiguousCut"
                if len(parts) != 2 or min(p.area for p in parts) < min_area:
                    continue
                if any(p.buffer(-16).is_empty for p in parts):
                    reason = "narrowStrip"
                    continue
                roofs = [section(p, grid, origin) for p in parts]
                if None in roofs or abs(roofs[0] - roofs[1]) < 10:
                    reason = "noDistinctSections"
                    continue
                # A third parcel can meet the first two at a T. Test the
                # remaining seams on the two smaller outlines independently.
                return [
                    child
                    for p in parts
                    for child in divide(
                        p,
                        [lot for lot in lots if lot.intersection(p).area >= min_area],
                        grid,
                        origin,
                        Counter(),
                        min_area,
                    )
                ]
    stats[reason] += 1
    return [shape]


def cut_vertices(part, original):
    """Copy facing only from the surveyed exterior. A new party wall stays closed."""
    source = [(LineString([a[:2], b[:2]]), a[2]) for a, b in edges(original) if a[:2] != b[:2]]
    result = []
    for ring in (part.exterior, *part.interiors):
        pts = []
        for x, z in ring.coords:
            q = (round(x), round(z))
            if not pts or pts[-1] != q:
                pts.append(q)
        if len(pts) < 4:
            return None
        for a, b in itertools.pairwise(pts):
            flags = next(
                (
                    f & 3
                    for line, f in source
                    if line.distance(Point(a)) < 0.8 and line.distance(Point(b)) < 0.8
                ),
                0,
            )
            result.append([*a, flags])
        result[-1][2] |= 4
    rings = list(ring_points(result))
    return result if Polygon(rings[0], rings[1:]).is_valid else None


def sash_edges(vertices):
    """Join strings of sub-metre street chords too narrow for even one sash.

    Keep the original corner samples and the ends of every run. The measured
    outline may move by at most 15 cm and no party wall may move.
    """
    if sum(bool(f & 4) for _, _, f in vertices) != 1:
        return vertices
    tiny = [bool(a[2] & 2) and math.dist(a[:2], b[:2]) < 10 for a, b in edges(vertices)]
    if all(tiny) or not any(tiny):
        return vertices
    start = tiny.index(False)
    chain = vertices[start:] + vertices[:start]
    tiny = tiny[start:] + tiny[:start]
    result = []
    i = 0
    while i < len(chain):
        j = i
        while j < len(chain) and tiny[j]:
            j += 1
        if j - i >= 3:
            run = chain[i:j] + [chain[j % len(chain)]]
            keep = set(LineString([v[:2] for v in run]).simplify(1.5).coords[:-1])
            result.extend(v for v in run[:-1] if tuple(v[:2]) in keep)
        if j - i < 3:
            result.append(chain[i])
            i += 1
        else:
            i = j
    if len(result) == len(vertices) or len(result) < 3 or not Polygon([v[:2] for v in result]).is_valid:
        return vertices
    out = [[x, z, flags & ~4] for x, z, flags in result]
    out[-1][2] |= 4
    return out


# Street observations adapted from © Mapillary and contributing photographers (CC BY-SA 4.0).
# DataSF IDs, observations from pairs of solved Mapillary panoramas on
# these blocks. The two comparison cameras are separate. The extra wedge
# camera illustrates the source itself and is not an independent comparison.
OBSERVED = {
    # Columbus, 1916426059088544 and 1115472129352541
    "201006.0070185": {"shop": True},  # keep the measured gold
    "201006.0076328": {"wall": 2, "shop": True},
    # Union, 1014937522643370 and 1265282280699837
    "201006.0019589": {"wall": 2, "shop": True},
    "201006.0151511": {"wall": 3, "trim": 95, "shop": True, "paired": True, "no_escape": True},
    "201006.0058215": {"wall": 48},  # ochre round bays
    # One white building over several shops, 1095193428863314 and 757456057258743
    "201006.0007619": {"wall": 2, "shop": True, "no_escape": True},
}


def swatches(year):
    # Ivory, gold, sage, coral and blue-grey for the older painted fronts.
    # Use soft tones rather than the seed tones the renderer reassigns by hue.
    if 0 < year < 1920:
        return (1, 48, 108, 38, 158, 28, 3)
    if 1920 <= year < 1960:
        return (3, 38, 138, 1, 48, 248, 108)
    return (2, 158, 4, 48, 138, 1)


def family(colour):
    return (colour - 16) // 10 if colour >= 16 else -1


def paint(houses):
    """Set measured walls first. Pick a different period swatch from touching neighbours."""
    shapes = [h[0] for h in houses]
    tree = STRtree(shapes)
    fixed = {
        i: row[2] >> 8
        for i, (_, row, _, measured) in enumerate(houses)
        if measured or row[2] & 255 != PLASTER
    }
    for i, (shape, row, year, _) in enumerate(houses):
        if i in fixed:
            continue
        # Style C compares wall hues on bounding boxes within a metre.
        # Include the fixed neighbours beyond the square or the renderer
        # can move one of those neighbours to resolve a clash (#1186).
        x, z, u, v = shape.bounds
        nearby = tree.query(box(x - 10, z - 10, u + 10, v + 10))
        taken = {family(fixed[j]) for j in nearby if j in fixed}
        choices = swatches(year)
        # Every lot has a stable place in the block, including children of a split.
        start = (round(shape.centroid.x / LOT) + round(shape.centroid.y / LOT)) % len(choices)
        colour = next(
            (c for c in choices[start:] + choices[:start] if family(c) not in taken), choices[start]
        )
        row[2] = PLASTER | colour << 8
        fixed[i] = colour


def prepare(sq, shape, vertices, base, parts, grid, origin, stats, *, simplify):
    """Fit all children before emitting any. Invalid cuts fall back to the intact parent."""

    def fit(part, piece):
        roof = section(part, grid, origin)
        if roof is None:
            return None, "sparseRoof"
        frontage = front(piece)
        grade = base
        if frontage:
            a, b, _ = frontage
            # Median grade on the entrance edge is a proxy for the doorstep.
            grade = round(float(np.median(street_detail.along([a, b], sq.ground, sq.h)[3])))
        if roof - grade < 24:
            return None, "lowRoof"
        return (part, piece, roof, frontage, grade), None

    if len(parts) > 1:
        children = []
        for part in parts:
            piece = cut_vertices(part, vertices)
            if not piece or not front(piece):
                stats["noSeparateFront"] += 1
                break
            child, reason = fit(part, piece)
            if reason:
                stats["invalidChild"] += 1
                break
            children.append(child)
        else:
            # Sample each new edge inwards on its own section. Pitched or
            # sparse returns must not acquire a flat parapet from the median.
            survey = copy(sq)
            survey.rows, survey.verts, survey.top = [], [], grid
            for _, piece, *_ in children:
                survey.rows.append([len(survey.verts), len(piece)])
                survey.verts.extend(piece)
            street_detail.walls(survey, Counter())
            stats["split"] += 1
            return children

    piece = sash_edges(vertices) if simplify else vertices
    parent, reason = fit(shape, piece)
    if reason:
        stats[reason] += 1
        return []
    if len(piece) < len(vertices):
        stats["joinedFronts"] += 1
    return [parent]


def refit(sq, src, assessor, photo_rows, protected, *, catalog=None, whole=()):
    """Keep a map from each original outline to its replacement rows for every seam copy."""
    stats = Counter()
    lots, props = [], []
    for f in json.loads(src.read("landuse.geojson"))["features"]:
        if f["geometry"] and f["properties"].get("geography_type") == "parcel":
            for rings in street_detail.outlines(f["geometry"]):
                lots.append(Polygon(rings[0], rings[1:]).buffer(0))
                props.append(f["properties"])
    tree = STRtree(lots)
    origin = np.array(sq.h[10:12])
    # Second highest of four 25 cm returns, as in appearance.enhance. Missing
    # observations stay missing: a filled neighbouring pixel cannot vote for a split.
    mm = appearance.roof_returns(src, sq.h[9])
    grid = np.where(mm == -2147483648, -32768, np.rint(mm / 100 - 10)).astype("<i2")
    grid[grid <= sq.g2 + 22] = -32768
    ids = [
        f["properties"].get("sf16_bldgid")
        for f in json.loads(src.read("footprints.geojson"))["features"]
        for _ in street_detail.outlines(f["geometry"])
    ]
    id_counts = Counter(ids)
    old, old_verts = sq.rows, sq.verts
    if len(ids) > len(old) or any(
        (zlib.crc32(str(k).encode()) >> 24) != (r[4] >> 24 & 255) for k, r in zip(ids, old)
    ):
        raise ValueError("footprint order differs from the survey seed")
    sq.rows, sq.verts = [], []
    changed, houses = {}, []
    for index, original in enumerate(old):
        start, count = original[:2]
        vertices = old_verts[start : start + count]
        key = outline_key(vertices)
        rings = list(ring_points(vertices))
        shape = Polygon(rings[0], rings[1:])
        x, z, u, v = shape.bounds
        # The release may have a reviewed wall or a majority of painted
        # cells absent from the pilot. Reserve its visible hue for neighbours.
        fixed = [0, 0, protected[key]] if protected.get(key) is not None else original
        # Don't change landmarks or a house shared with a neighbouring square.
        if (
            not shape.is_valid
            or original[4] >> 17 & 7
            or not (sq.h[1] <= x < u < sq.h[1] + sq.h[3] and sq.h[2] <= z < v < sq.h[2] + sq.h[3])
        ):
            stats[
                "invalid" if not shape.is_valid else "landmark" if original[4] >> 17 & 7 else "margin"
            ] += 1
            sq.rows.append([len(sq.verts), *original[1:]])
            sq.verts.extend(vertices)
            houses.append((shape, fixed, 0, True))
            continue
        matches = sorted(
            ((shape.intersection(lots[i]).area, i) for i in tree.query(shape)), reverse=True
        )
        owners = [i for area, i in matches if area >= 0.15 * shape.area]
        parts = [shape]
        measured = index in photo_rows or bool(original[3] & WALL_BIT)
        if len(owners) >= 2:
            stats["candidates"] += 1
            # A colour measured on the unsplit parent cannot be attributed
            # to either child without a new match to the photograph.
            if key in protected or measured:
                stats["paintedEdge"] += 1
            else:
                parts = divide(shape, [lots[i] for i in owners], grid, origin, stats)
        fits = prepare(
            sq,
            shape,
            vertices,
            original[5],
            parts,
            grid,
            origin,
            stats,
            simplify=bool(owners) and key not in protected,
        )
        if not fits:
            sq.rows.append([len(sq.verts), *original[1:]])
            sq.verts.extend(vertices)
            houses.append((shape, fixed, 0, True))
            continue

        changed[key] = []
        for part, piece, roof, frontage, base in fits:
            row = [len(sq.verts), len(piece), *original[2:]]
            sq.rows.append(row)
            sq.verts.extend(piece)
            changed[key].append(row)
            prop = props[max(owners, key=lambda i: part.intersection(lots[i]).area)] if owners else {}
            year, units, stories = assessor.get(prop.get("mapblklot"), (0, 0, 0))
            units = max(units, int(float(prop.get("resunits") or 0)))
            if prop:
                row[4] = (row[4] & ~(1 << 16)) | int(units > 0) << 16
            if not frontage:
                stats["noFront"] += 1
            width = (
                frontage[2] if frontage else min(part.minimum_rotated_rectangle.exterior.length / 4, LOT)
            )
            floors, storey, accepted = fit_floors(roof - base, year, stories)
            stats["recordFloors" if accepted else "lidarFloors"] += 1
            row[4] = (row[4] & ~65535) | storey | module_width(width) << 8
            row[5] = base
            # The low bit of the existing decoration seed picks which slots
            # project. Leave the entrance slot free on a flat residential front.
            if units and frontage:
                row[4] |= 1 << 24
            # Only the historical #1437 comparison uses hand-read observations.
            evidence = {}
            if catalog is None:
                if index < len(ids) and len(fits) == 1:
                    evidence = OBSERVED.get(ids[index], {})
            else:
                outline = outline_key(piece)
                if outline in catalog:
                    raise ValueError("duplicate refitted outline")
                original_id = index < len(ids) and ids[index] and id_counts[ids[index]] == 1
                catalog[outline] = Building(
                    row, year, land_use(prop, units), roof - base, bool(original_id and key == outline)
                )
                if outline in whole:
                    row[4] = (row[4] & ~(7 << 20)) | 1 << 20
                    stats["wholeShops"] += 1
            if evidence:
                if "wall" in evidence and not measured:
                    row[2] = row[2] & 255 | evidence["wall"] << 8
                    measured = True
                if "trim" in evidence:
                    row[3] = row[3] & ~0xFF00 | evidence["trim"] << 8
                if evidence.get("shop"):
                    row[4] = (row[4] & ~(7 << 20)) | 1 << 20
                if evidence.get("paired"):
                    # Two paired sashes on a 6.7 m front in both views.
                    row[4] = (row[4] & ~0xFF00) | max(16, int(width / 4)) << 8
                stats["observedFronts"] += 1
            if measured and protected.get(key) is None:
                row[3] |= WALL_BIT
            if key in protected and not row[3] & WALL_BIT:
                houses.append((part, fixed, year, True))
            else:
                houses.append((part, row, year, measured))
            if measured:
                stats["photoWalls"] += 1
            if not prop:
                # Without a parcel, retain the pilot's original use and facade flags.
                continue
            lengths, fronts = [], []
            for i, (a, b) in enumerate(exterior(piece)):
                length = math.dist(a[:2], b[:2])
                lengths.append(length)
                if a[2] & 2 and length >= 7:
                    fronts.append(i)
                a[2] &= 0xFFFFFF
            if fronts:
                street_detail.facade_features(sq, row, fronts, lengths, year, units, floors, stats)
                if evidence.get("paired"):
                    # The older bay profile clips its own cheeks inside these
                    # narrow sash slots. Keep the paired casings on the wall.
                    for i in fronts:
                        if piece[i][2] >> 24 & 1:
                            piece[i][2] &= ~(1 << 24)
                            stats["bayFronts"] -= 1
                if evidence.get("no_escape"):
                    for i in fronts:
                        if piece[i][2] >> 24 & 32:
                            piece[i][2] &= ~(32 << 24)
                            stats["fireEscapes"] -= 1
    paint(houses)
    return changed, stats


def ring_points(vertices):
    ring = []
    for x, z, flags in vertices:
        ring.append((x, z))
        if flags & 4:
            yield ring
            ring = []


def check_square(path, name):
    x, z, _, _ = bounds(name)
    verify(path, x * 10, z * 10, 10000, 10, 5, 160, 0)


def bake(inputs, seed, dest, name=NAME):
    """Replay the retained survey, including measured walls that equal their seed colour."""
    path = dest / (name + ".bay")
    archive = inputs / (name + ".zip")
    streets = inputs / (name + ".json.gz")
    graph = dest / "graph.json"
    pilot = json.loads((HERE / "pilot-hashes.json").read_text()).get(name)
    if pilot:
        if not seed.is_file() or digest(seed) != pilot[".bay"]:
            raise ValueError("incorrect pilot seed")
        shutil.copyfile(seed, path)
    else:
        # Same offline reconstruction as full_run.square, confined to one temporary root.
        with tempfile.TemporaryDirectory(dir=dest) as work:
            intermediate.restore(archive, Path(work) / "raw" / name)
            subprocess.run(
                [sys.executable, HERE / "bake.py", name],
                env={**os.environ, "VILLAGE_BAY_ROOT": work},
                check=True,
            )
            shutil.move(Path(work) / "packs" / path.name, path)
    street_graph.build(name, archive, streets, graph)
    with zipfile.ZipFile(archive) as src:
        street_trees.align(path, zipfile.Path(src, "trees.geojson"))
    photos = set()
    appearance.enhance(path, archive, streets, graph, photo_rows=photos)
    street_detail.apply(
        path, archive, inputs / (name + ".detail.json.gz"), graph, public_works_fixtures=True
    )
    surface_detail.apply(path, archive)
    check_square(path, name)
    save(dest / "photos.json", sorted(photos))


def check_reader(engine):
    tiles = fixture()
    probe = subprocess.run(
        ["node", HERE / "frontage-reader.mjs", engine / "page/core.wasm", str(len(tiles["legacy"]))],
        input=tiles["after"], capture_output=True,
    )
    if probe.returncode:
        raise ValueError(f"build a reader with SFF1 load and cook support in {engine} (#1439)")
    return probe.stdout.decode().strip()


def checkpoint_source(dist, reader):
    """Check the page's build stamp as well as the separately compiled core."""
    expected = ("page/core.wasm", "page/main.js", "sf/index.html", "sf-walks.js", "text.js")
    missing = [path for path in expected if not (dist / path).is_file()]
    if missing or digest(dist / "page/core.wasm") != reader:
        problem = "missing " + ", ".join(missing) if missing else "different core"
        raise ValueError(f"{problem}, rebuild --dist with --fast --no-bundle from this checkout")
    commit = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=HERE, text=True).strip()
    page = (dist / "sf/index.html").read_text()
    realm = re.search(r'<script type="application/json" id="realm">(.*?)</script>', page, re.S)
    if not realm or json.loads(realm[1]).get("commit") != commit[:12]:
        raise ValueError(f"expected the SF page built at {commit[:12]}, rebuild --dist")
    dirty = subprocess.check_output(["git", "status", "--porcelain", "--", "."], cwd=HERE.parent)
    return dict(commit=commit, dirty=bool(dirty), coreSha256=reader)


def run(dest, inputs, dist, *, time_bake=False, name=NAME, experiment="observed", renderer_engine=None, extra=()):
    names = (name, *extra)
    if extra and experiment != "checkpoint":
        raise ValueError("repeat --square only with --experiment checkpoint")
    retained = json.loads((HERE / "sf-squares.json").read_text())["lidar"]
    if len(set(names)) != len(names) or set(names).difference(retained):
        raise ValueError("expected distinct retained lidar square names")
    manual = experiment == "observed"
    if manual and name != NAME:
        raise ValueError("the historical observation study is limited to North Beach")
    if not manual and dist.resolve() == (HERE.parent / "dist-sf").resolve():
        raise ValueError("use a separate, freshly built --dist for this experiment")
    if experiment == "checkpoint" and renderer_engine is not None:
        raise ValueError("run the checkpoint from one checkout without --renderer-engine")
    reader = check_reader(renderer_engine or HERE.parent) if experiment in ("segments", "checkpoint") else None
    source = checkpoint_source(dist, reader) if experiment == "checkpoint" else None

    def rebuild_square(protected, name, work):
        base = work / "base"
        base.mkdir(parents=True)
        start = time.monotonic()
        filename = name + ".bay"
        bake(inputs, BAY / "pilot450/packs" / filename, base, name)
        photos = set(json.loads((base / "photos.json").read_text()))
        with gzip.open(inputs / (name + ".detail.json.gz")) as f:
            data = json.load(f)

        def fit(catalog, whole=()):
            sq = street_detail.Square(base / filename, with_fixtures=True)
            with zipfile.ZipFile(inputs / (name + ".zip")) as src:
                changes, stats = refit(
                    sq, src, data["assessor2025"], photos, protected, catalog=catalog, whole=whole
                )
            return sq, Refit(changes, sq.verts), stats

        catalog = None if manual else {}
        sq, model, stats = fit(catalog)
        before = None
        report = {"square": name, "experiment": experiment, "manualPhotoNotes": manual}
        if not manual:
            places = dest / "baseline/bay/places.json"
            matches, counts = project(sq, catalog, json.loads(places.read_text())["shops"])
            report.update(placesSha256=digest(places), projection=counts)
            before = model
            if experiment == "whole":
                # The failed approach only knew how to address an unchanged civic outline.
                targets = {
                    k for k, _ in matches if catalog[k].original and not catalog[k].row[4] >> 20 & 7
                }
                report["beforeFlags"] = stats
                sq, model, stats = fit({}, targets)
            else:
                report["coreSha256"] = reader
                trial = infer(sq, catalog, matches, counts)
                before = None
                if experiment == "segments":
                    before = model._replace(segments=infer(sq, catalog, {}, Counter()))
                model = model._replace(segments=trial)
                for tag, side in (("before", before), ("after", model)):
                    if side is None:
                        continue
                    records, summary = inventory(sq, catalog, side.segments, matches)
                    path = work / (tag + "-frontages.json")
                    save(path, records)
                    report[tag] = dict(summary, sha256=digest(path))
        sq.write(work / filename)
        check_square(work / filename, name)
        report["bakeSeconds"] = round(time.monotonic() - start, 2)
        if time_bake:
            print(f"Square bake including verification: {report['bakeSeconds']} s")
        save(work / "counts.json", stats)
        print(stats, flush=True)
        return before, model, report

    def rebuild(protected):
        if reader and digest(dest / "renderer/page/core.wasm") != reader:
            raise ValueError("renderer changed since SFF1 preflight")
        if source and checkpoint_source(dest / "baseline", reader) != source:
            raise ValueError("build changed since SFF1 preflight")
        if experiment != "checkpoint":
            return rebuild_square(protected, name, dest)
        # Compare the unmodified publication to every automatic refit in one
        # release. Only the single-square segments study isolates the shop join.
        reports = {}

        def trials():
            for square in names:
                _, trial, reports[square] = rebuild_square(protected, square, dest / square)
                yield trial

        trial = combine(trials())
        return None, trial, dict(experiment=experiment, manualPhotoNotes=False, squares=reports, **source)

    stage(name, dist, dest / "dist", rebuild, renderer_engine=renderer_engine, extra=extra)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("dest", type=Path)
    parser.add_argument("--inputs", type=Path, default=BAY / "sf-450-city/inputs")
    parser.add_argument("--dist", type=Path, default=HERE.parent / "dist-sf")
    parser.add_argument("--square", action="append", help="Retained square, repeat for a combined checkpoint")
    parser.add_argument("--renderer-engine", type=Path, help="engine directory with the matching built reader")
    parser.add_argument(
        "--experiment", choices=("observed", "whole", "segments", "checkpoint"), default="observed",
        help="Historical comparison, whole-building control, wall segments, or publication vs automatic refits",
    )
    parser.add_argument(
        "--time-bake", action="store_true", help="Time the square, excluding release staging"
    )
    args = parser.parse_args()
    first, *extra = args.square or [NAME]
    run(args.dest, args.inputs, args.dist, time_bake=args.time_bake, name=first, extra=extra,
        experiment=args.experiment, renderer_engine=args.renderer_engine)
