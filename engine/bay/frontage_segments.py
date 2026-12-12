"""Match public place points to refitted, directed street edges once per survey square."""

import hashlib
import math
import struct
from collections import Counter, defaultdict
from typing import NamedTuple

from shapely import STRtree
from shapely.geometry import LineString, Point

from frontage_trial import (
    CATEGORIES, EXISTING, FALLBACK, GARAGE, HOME, INFERRED, LOADING, LOBBY, SHOP, UNKNOWN, Segment,
)
from street_detail import along

MIN_WIDTH = 24  # One small storefront, in 10 cm cells.
MAX_WIDTH = 50
CLEARANCE = 5
ALIGNMENT = math.cos(math.radians(10))


class Building(NamedTuple):
    row: list
    year: int
    land: int
    height: int
    original: bool  # One unchanged, uniquely identifiable civic outline, for the old control only.


def land_use(parcel, units):
    def positive(field):
        return float(parcel.get(field) or 0) > 0

    if units:
        return 2 if any(positive(k) for k in ("total_comm", "retail", "mips", "pdr")) else 1
    if positive("pdr"):
        return 4
    if positive("cie"):
        return 5
    return 3 if any(positive(k) for k in ("total_comm", "retail", "mips", "visitor")) else 0


def edges(vertices):
    first = 0
    for i, v in enumerate(vertices):
        yield v, vertices[first if v[2] & 4 else i + 1]
        if v[2] & 4:
            first = i + 1


def exterior(vertices):
    for a, b in edges(vertices):
        yield a, b
        if a[2] & 4:
            break


def walls(sq, building):
    start, count = building.row[:2]
    return list(exterior(sq.verts[start:start + count]))


def project(sq, catalog, shops):
    """Compare both perpendicular distance and the *outward* normal before taking a match."""
    lines, sides = [], []
    for key, building in catalog.items():
        ring = walls(sq, building)
        area2 = sum(a[0] * b[1] - a[1] * b[0] for a, b in ring)
        sign = 1 if area2 > 0 else -1
        for edge, (a, b) in enumerate(ring):
            length = math.dist(a[:2], b[:2])
            if length < MIN_WIDTH:
                continue
            dx, dz = (b[0] - a[0]) / length, (b[1] - a[1]) / length
            lines.append(LineString([a[:2], b[:2]]))
            sides.append((key, edge, a, dx, dz, length, sign))
    tree = STRtree(lines)
    matches, stats = defaultdict(list), Counter()
    x0, z0, size = sq.h[1:4]
    for shop in shops:
        x, z = shop["x"] * 10, shop["z"] * 10
        if not (x0 <= x < x0 + size and z0 <= z < z0 + size):
            continue
        stats["places"] += 1
        nx, nz = shop["nx"], shop["nz"]
        norm = math.hypot(nx, nz)
        if not norm or not math.isfinite(norm):
            stats["invalidNormal"] += 1
            continue
        hits = []
        for i in tree.query(Point(x, z), predicate="dwithin", distance=1.5):
            key, edge, a, dx, dz, length, sign = sides[i]
            u = (x - a[0]) * dx + (z - a[1]) * dz
            if CLEARANCE <= u <= length - CLEARANCE and sign * (nx * dz - nz * dx) >= ALIGNMENT * norm:
                hits.append((key, edge, a[2], round(u)))
        if len(hits) != 1:
            stats["ambiguous" if hits else "unmatched"] += 1
            continue
        stats["aligned"] += 1
        key, edge, flags, u = hits[0]
        if flags & 3 != 3:
            stats["offStreet"] += 1
            continue
        stats["street"] += 1
        kind = catalog[key].row[4] >> 20 & 7
        uses = ("unspecified", "retail", "garage", "loading", "lobby", "arcade")
        stats[uses[kind] if kind < len(uses) else "unknownUse"] += 1
        category = shop.get("c")
        matches[key, edge].append((u, CATEGORIES.index(category) if category in CATEGORIES else 0))
    stats["matchedBuildings"] = len({key for key, _ in matches})
    return matches, stats


def protected_spans(style, flags, length):
    """Reserve the approach as well as the opening. Rust still owns the actual joinery."""
    end = math.floor(length)
    detail = flags >> 24
    use = style >> 20 & 7
    garage = bool(detail & 4)
    if detail & 8:
        # Include the stair cheeks and the short-wall fallback entrance.
        if garage:
            centre = round(min(18, max(7, length * 0.22)))
            stop = min(centre + 10, math.floor(length * 0.66 - min(19, length * 0.23)))
        else:
            centre = round(length / 2 if length < 40 else min(20, length * 0.28))
            stop = centre + 16
        yield 0, min(end, stop), centre, HOME, EXISTING
    if garage:
        centre = round(length * 0.66)
        half = min(19, length * 0.23)
        yield math.floor(length * 0.66 - half), min(end, math.ceil(length * 0.66 + half + 1)), centre, GARAGE, EXISTING
    elif detail & 8 and use == 0:
        # A long row may have a level carriage entrance in its last complete bay.
        module = (style >> 8) & 255
        if module >= 32 and length >= 3 * module:
            centre = round(length - (length % module + module) / 2)
            yield centre - 17, end, centre, GARAGE, INFERRED


def beside_entry(u, barriers, end):
    """A snapped point may be at the shared address door. Only infer an unambiguous neighbour."""
    at_home = False
    gaps = []
    cursor = 0
    for lo, hi, _, kind, confidence in sorted(barriers):
        if kind == GARAGE and confidence == INFERRED:
            return None
        if lo <= u < hi and kind == HOME and confidence == EXISTING:
            at_home = True
        if lo - cursor >= MIN_WIDTH:
            gaps.append((cursor, lo))
        cursor = hi
    if end - cursor >= MIN_WIDTH:
        gaps.append((cursor, end))
    if at_home and len(gaps) == 1:
        lo, hi = gaps[0]
        if hi - lo <= MAX_WIDTH:
            return lo, hi
    return None


def stalls(claims, barriers, end, stats):
    """Use at most one 5 m display per place. Do not choose a winner between crowded points."""
    ordered = sorted(claims)
    if len(ordered) == 1 and barriers:
        u, category = ordered[0]
        gap = beside_entry(u, barriers, end)
        if gap:
            lo, hi = gap
            stats["besideEntry"] += 1
            yield lo, hi, (lo + hi) // 2, SHOP, INFERRED, category
            return
    for i, (u, category) in enumerate(ordered):
        left = ordered[i - 1][0] if i else None
        right = ordered[i + 1][0] if i + 1 < len(ordered) else None
        if (left is not None and u - left < MIN_WIDTH) or (right is not None and right - u < MIN_WIDTH):
            stats["conflict"] += 1
            continue
        lo = 0 if left is None else (left + u) // 2
        hi = end if right is None else (u + right) // 2
        for start, stop, *_ in barriers:
            if stop <= u:
                lo = max(lo, stop)
            elif u < start:
                hi = min(hi, start)
            else:
                lo = hi = u
        if hi - lo < MIN_WIDTH or min(u - lo, hi - u) < CLEARANCE:
            stats["noRoom"] += 1
            continue
        width = min(MAX_WIDTH, hi - lo)
        start = max(lo, min(u - width // 2, hi - width))
        yield start, start + width, u, SHOP, INFERRED, category


def infer(sq, catalog, matches, stats):
    """A complete partition of each usable wall. Empty stretches keep the existing generator."""
    result, parents = {}, set()
    for key, building in catalog.items():
        data = b"".join(struct.pack("<3i", *v) for v in key)
        parent = int.from_bytes(hashlib.sha256(data).digest()[:4], "little") & 0x7FFFFFFF
        if not parent or parent in parents:
            raise ValueError("ambiguous trial parent")
        parents.add(parent)
        style = building.row[4]
        use = style >> 20 & 7
        rows = []
        for edge, (a, b) in enumerate(walls(sq, building)):
            length = math.dist(a[:2], b[:2])
            if a[2] & 3 != 3 or length < MIN_WIDTH:
                continue
            end = math.floor(length)
            spans = list(protected_spans(style, a[2], length))
            claims = matches.get((key, edge), ())
            if use in (0, SHOP):
                spans.extend(list(stalls(claims, spans, end, stats)))
            else:
                stats["protectedUse"] += len(claims)
            # Parcel evidence can reserve a whole frontage but never locates a specific door.
            default = use if use in (GARAGE, LOADING, LOBBY) else FALLBACK

            def add(lo, hi, entrance=-1, kind=default, confidence=None, category=0):
                if lo == hi:
                    return
                if confidence is None:
                    confidence = EXISTING if kind else UNKNOWN
                u = entrance if entrance >= 0 else (lo + hi) / 2
                point = [a[i] + (b[i] - a[i]) * u / length for i in (0, 1)]
                grade = round(float(along([point], sq.ground, sq.h)[3][0]))
                rows.append(Segment(edge, parent, lo, hi, entrance, grade, kind, category,
                                    building.year, building.land, building.height, confidence))

            at = 0
            for span in sorted(spans):
                add(at, span[0])
                add(*span)
                at = span[1]
            add(at, end)
        if rows:
            result[key] = rows
    return result


def inventory(sq, catalog, assignments, matches):
    """Human-readable inputs for the tenant lane. No names, addresses or photos."""
    buildings, sources, widths = [], Counter(), Counter()
    for key, rows in assignments.items():
        b = catalog[key]
        sides = walls(sq, b)
        segments = []
        for r in rows:
            a, c = sides[r.edge]
            if r.use == SHOP:
                source = "places"
            elif r.use == FALLBACK:
                source = "unknown"
            elif r.confidence == INFERRED:
                source = "possibleLastBay"
            elif r.entrance == -1:
                source = "parcelUse"
            else:
                source = "entryFlag"
            sources[source] += 1
            widths[source] += r.hi - r.lo
            segments.append(dict(
                edge=r.edge, start=a[:2], end=c[:2], lo=r.lo, hi=r.hi, entrance=r.entrance,
                grade=r.grade, use=r.use, category=CATEGORIES[r.category], confidence=r.confidence,
                source=source,
            ))
            if r.use == SHOP:
                claims = matches[key, r.edge]
                # Only a sole claim can be displaced by an existing entrance.
                segments[-1]["pointOffset"] = claims[0][0] if len(claims) == 1 else r.entrance
        buildings.append(dict(
            parent=rows[0].parent, year=b.year, land=b.land, height=b.height, base=b.row[5],
            storey=b.row[4] & 255, module=b.row[4] >> 8 & 255, groundFloor=b.row[4] >> 20 & 7,
            segments=segments,
        ))
    return buildings, dict(buildings=len(buildings), segments=sum(sources.values()),
                           sources=sources, cells=widths)
