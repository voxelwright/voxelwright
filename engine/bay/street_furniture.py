"""Bake visible street fixtures as short material-bearing segments in engine cells."""

from collections import Counter
import math
import struct

import numpy as np
from shapely.geometry import LineString, Point, box
from shapely.ops import nearest_points
from shapely.strtree import STRtree


def encode(segments):
    if not segments:
        return b""
    return (
        struct.pack("<4sI", b"SFST", len(segments))
        + np.asarray(segments, dtype="<i4").tobytes()
    )


def decode(tail):
    if not tail:
        return []
    if (
        len(tail) < 8
        or tail[:4] != b"SFST"
        or len(tail) != 8 + 32 * struct.unpack_from("<I", tail, 4)[0]
    ):
        raise ValueError("invalid street fixtures")
    return list(struct.iter_unpack("<8i", tail[8:]))


def utility_evidence(sq, src, graph, survey, stats):
    """Pairs of narrow elevated returns joined by an observed overhead span.

    A narrow return near a photographed pole is as often a point on the pole's own wire, so a lone one is not drawn:
    only the two ends of a measured span stand as poles (#450, 24,076 of 25,132 city-wide were lone and stood as
    pillars to the wire's height)."""
    from PIL import Image, ImageDraw

    h = sq.h
    fine = np.load(src.open("top_mm.npy"))
    high = fine.reshape(h[9], 2, h[9], 2).max(axis=(1, 3))
    del fine
    height = np.where(high == -2147483648, -32768, np.rint(high / 100 - 10)).astype(
        np.int32
    )
    sidewalk = Image.new("1", (h[9], h[9]))
    draw = ImageDraw.Draw(sidewalk)

    def pixel(p):
        return ((p[0] - h[10]) / 5, (p[1] - h[11]) / 5)

    for k in graph["kerbs"]:
        draw.line([pixel(p) for p in k["line"]], width=12, fill=1)
    # Exclude surveyed lights, actual roof and crown edges.
    for p in survey["lamps"]:
        x, z = pixel(p)
        draw.ellipse((x - 7, z - 7, x + 7, z + 7), fill=0)
    from bake import grow

    clear = ~grow(sq.top > sq.g2 + 20, 4)
    over = height - sq.g2
    candidate = np.asarray(sidewalk) & clear & (over >= 65) & (over <= 135)
    # A mast is a narrow local maximum with open air below the wire height to
    # either side. Reject vehicle roofs, canopies and broad horizontal surfaces.
    around = np.zeros(height.shape, "u1")
    for z, x in ((0, 3), (0, -3), (3, 0), (-3, 0), (2, 2), (-2, 2), (2, -2), (-2, -2)):
        around += np.roll(height, (z, x), (0, 1)) < height - 20
    candidate &= around >= 6
    candidate[:4] = candidate[-4:] = False
    candidate[:, :4] = candidate[:, -4:] = False
    observed = Image.new("1", (h[9], h[9]))
    dots = ImageDraw.Draw(observed)
    for pt in survey["photoPoles"]:
        x, z = pixel(pt)
        dots.ellipse((x - 4, z - 4, x + 4, z + 4), fill=1)
    candidate &= np.asarray(observed)
    zz, xx = np.nonzero(candidate)
    centers = []
    for k in np.argsort(-height[zz, xx], kind="stable"):
        z, x = zz[k], xx[k]
        if candidate[z, x]:
            centers.append((int(x), int(z)))
            candidate[z - 3 : z + 4, x - 3 : x + 4] = False
    points = [Point(p) for p in centers]
    tree = STRtree(points)
    possible = []
    poles = set()
    for i, p in enumerate(points):
        a = np.array(centers[i])
        for j in tree.query(p.buffer(110)):
            if j <= i:
                continue
            b = np.array(centers[j])
            d = b - a
            length = np.linalg.norm(d)
            if not 32 < length < 110:
                continue
            top_a, top_b = height[a[1], a[0]], height[b[1], b[0]]
            # The mast heads may be a metre above the attachment. Require
            # seven separated occupied bins; paired posts alone are insufficient.
            side = np.rint(np.array([-d[1], d[0]]) / length * 4).astype(int)
            hits = []
            for t in np.arange(0.1, 0.91, 0.1):
                x, z = np.rint(a + t * d).astype(int)
                delta = height[z - 1 : z + 2, x - 1 : x + 2] - (
                    top_a + (top_b - top_a) * t
                )
                single = np.count_nonzero((delta >= -19) & (delta <= 3))
                # A wire is narrow. A swath at the same elevation is a roof or crown.
                head = top_a + (top_b - top_a) * t

                def open_side(direction):
                    u, v = np.array([x, z]) + side * direction
                    return (
                        1 <= u < h[9] - 1
                        and 1 <= v < h[9] - 1
                        and (height[v - 1 : v + 2, u - 1 : u + 2] < head - 22).all()
                    )

                hits.append(
                    0 < single <= 4 and clear[z, x] and open_side(-1) and open_side(1)
                )
            if sum(hits) < 7:
                continue
            possible.append((-sum(hits), length, i, j))
    degree = Counter()
    spans = []
    for _, __, i, j in sorted(possible):
        if degree[i] >= 2 or degree[j] >= 2:
            continue
        degree[i] += 1
        degree[j] += 1
        pair = (centers[i], centers[j])
        spans.append(
            [(u * 5 + sq.h[10], v * 5 + sq.h[11], int(height[v, u])) for u, v in pair]
        )
        poles.update(pair)
    stats["photoAndLidarPoles"] = len(centers)
    stats["polesWithMeasuredSpans"] = len(poles)
    stats["lidarSupportedWireSpans"] = len(spans)
    return [
        (u * 5 + sq.h[10], v * 5 + sq.h[11], int(height[v, u]))
        for u, v in centers
        if (u, v) in poles
    ], spans


STEEL, DARK, WOOD = 12 | 9 << 8, 12 | 14 << 8, 10 | 46 << 8
SENSED_POLE, SPAN_WIRE = 14, 3

WIRE_MAGIC = b"SFWR"
WIRE_VERSION = 1
WIRE_RECORD_BYTES = 28
WIRE_KIND_TROLLEY = 0
WIRE_KIND_UTILITY = 1
WIRE_KIND_SPAN = 2


def is_wire_segment(seg):
    """Return True for overhead wire segments (trolley, utility, lidar spans) rather than standing fixtures."""
    return seg[6] <= SPAN_WIRE and seg[7] == DARK


def _wire_sag_mm(ax, ay, az, bx, by, bz):
    length = math.hypot(bx - ax, bz - az)
    sag_cells = max(0.12, min(3.2, length * length * 0.000025))
    return max(10, min(65535, int(round(sag_cells * 100.0))))


def split_wire_segments(segments):
    """Separate standing fixtures from overhead wires and collapse V-midpoint lidar spans into pole-to-pole catenaries.

    Returns ``(fixtures, spans)`` where ``fixtures`` keeps all poles, crossarms, lamps, signs and hydrants intact and
    ``spans`` is a sorted, deduplicated list of ``(ax, ay, az, bx, by, bz, sag_mm, flags)`` tuples.
    """
    fixtures = []
    raw_wires = []
    for seg in segments:
        if is_wire_segment(seg):
            raw_wires.append(seg)
        else:
            fixtures.append(seg)
    if not raw_wires:
        return fixtures, []

    adj = {}
    for idx, seg in enumerate(raw_wires):
        a = (int(seg[0]), int(seg[1]), int(seg[2]))
        b = (int(seg[3]), int(seg[4]), int(seg[5]))
        if a == b:
            continue
        adj.setdefault(a, []).append((idx, b))
        adj.setdefault(b, []).append((idx, a))

    used = set()
    spans = set()
    for mid, links in adj.items():
        if len(links) != 2:
            continue
        (i0, a), (i1, b) = links
        if i0 in used or i1 in used or a == b:
            continue
        mx_exp = 0.5 * (a[0] + b[0])
        my_exp = 0.5 * (a[1] + b[1])
        mz_exp = 0.5 * (a[2] + b[2])
        if (
            abs(mid[0] - mx_exp) <= 2.5
            and abs(mid[2] - mz_exp) <= 2.5
            and mid[1] < my_exp - 2.0
            and math.hypot(b[0] - a[0], b[2] - a[2]) >= 20.0
        ):
            used.add(i0)
            used.add(i1)
            p0, p1 = (a, b) if a <= b else (b, a)
            sag_mm = max(10, min(65535, int(round((my_exp - mid[1]) * 100.0))))
            flags = WIRE_KIND_SPAN | (16 << 4)
            spans.add((*p0, *p1, sag_mm, flags))

    for idx, seg in enumerate(raw_wires):
        if idx in used:
            continue
        a = (int(seg[0]), int(seg[1]), int(seg[2]))
        b = (int(seg[3]), int(seg[4]), int(seg[5]))
        if math.hypot(b[0] - a[0], b[2] - a[2]) < 1.0:
            continue
        p0, p1 = (a, b) if a <= b else (b, a)
        sag_mm = _wire_sag_mm(*p0, *p1)
        flags = WIRE_KIND_TROLLEY | (15 << 4)
        spans.add((*p0, *p1, sag_mm, flags))

    return fixtures, sorted(spans)


def encode_wires(spans):
    """Encode pole-to-pole catenary spans as compact ``SFWR`` binary metadata (12-byte header + 28 bytes/span)."""
    if not spans:
        return b""
    buf = bytearray(struct.pack("<4sII", WIRE_MAGIC, WIRE_VERSION, len(spans)))
    for span in spans:
        buf.extend(struct.pack("<6iHH", *span))
    return bytes(buf)


def decode_wires(data):
    """Decode ``SFWR`` catenary wire span metadata back into ``(ax, ay, az, bx, by, bz, sag_mm, flags)`` tuples."""
    if not data:
        return []
    if len(data) < 12 or data[:4] != WIRE_MAGIC:
        raise ValueError("invalid catenary wire header")
    version, count = struct.unpack_from("<II", data, 4)
    if version != WIRE_VERSION or len(data) != 12 + WIRE_RECORD_BYTES * count:
        raise ValueError("invalid catenary wire payload")
    return list(struct.iter_unpack("<6iHH", data[12:]))


def standing(segments):
    """Drop sensed poles that end no measured span, as bake now does.

    A sensed pole is a vertical wood rod of radius 14 from the ground to the lidar top. A span's wire leaves each
    of its two poles 4 below that top. Squares baked before #450's fix still carry the lone ones; cutting tiles
    through this filter gives the same fixtures as a fresh bake."""
    ends = {
        end
        for ax, ay, az, bx, by, bz, r, m in segments
        if r == SPAN_WIRE and m == DARK
        for end in ((ax, ay, az), (bx, by, bz))
    }
    return [
        s
        for s in segments
        if not (s[6] == SENSED_POLE and s[7] == WOOD and s[0] == s[3] and s[2] == s[5])
        or (s[3], s[4] - 4, s[5]) in ends
    ]


def bake(sq, src, detail, survey, stop_points, graph, stats):
    h = sq.h
    margin = box(h[10], h[11], h[10] + 5 * h[9], h[11] + 5 * h[9])
    segments = set()

    def base(x, z):
        i, j = np.rint((np.array([x, z]) - h[6:8]) / 10).astype(int).clip(0, h[5] - 1)
        return int(sq.ground[j, i])

    def rod(a, b, r, material):
        segments.add(tuple(round(v) for v in (*a, *b, r, material)))

    steel, dark, wood = STEEL, DARK, WOOD
    white, red = 7 | 1 << 8, 12 | 20 << 8
    kerbs = [LineString(k["line"]) for k in graph["kerbs"] if len(k["line"]) > 1]
    kerb_tree = STRtree(kerbs)
    roads = [
        LineString(v)
        for v in {tuple(sorted(map(tuple, r["line"]))) for r in graph["roads"]}
    ]
    road_tree = STRtree(roads)
    sensed_poles, spans = utility_evidence(sq, src, graph, survey, stats) if survey is not None else ([], [])
    survey = survey or {"lamps": [], "trolley": []}
    lamp_pts = [Point(p) for p in survey["lamps"]]
    lamp_tree = STRtree(lamp_pts)
    fixtures = [
        (kind, x, z)
        for _, kind, x, z in detail["fixtures"]
        if kind != "street_lamp"
        or not lamp_pts
        or Point(x, z).distance(lamp_pts[lamp_tree.nearest(Point(x, z))]) > 35
    ]
    # A stop control sits in the road graph; the physical sign can be on either
    # kerb. Match triangulated signs within 11 m, merging repeat observations.
    observed = [Point(p) for p in stop_points]
    sign_tree = STRtree(observed)
    matched = set()
    resolved = []
    for kind, x, z in fixtures:
        if kind == "stop" and observed:
            near = sign_tree.query(Point(x, z), predicate="dwithin", distance=110)
            if len(near):
                matched.update(near)
                continue
        resolved.append((kind, x, z))
    while matched:
        i = min(matched)
        group = matched.intersection(
            sign_tree.query(observed[i], predicate="dwithin", distance=25)
        )
        x, z = np.median([stop_points[j] for j in group], axis=0)
        resolved.append(("observedStop", round(x), round(z)))
        matched.difference_update(group)
    fixtures = resolved
    fixtures.extend(("street_lamp", *p) for p in survey["lamps"])
    def surface_kind(x, z):
        i = math.floor((x - h[10]) / 5)
        j = math.floor((z - h[11]) / 5)
        if 0 <= i < h[9] and 0 <= j < h[9]:
            return int(sq.cls[j, i]) & 7, int(sq.top[j, i]) - int(sq.g2[j, i])
        return -1, 0

    dirs_16 = [
        (math.cos(a * math.tau / 16.0), math.sin(a * math.tau / 16.0))
        for a in range(16)
    ]

    def off_road_spot(ox, oz):
        """Relocate a road-standing fixture onto nearby pavement or street-grade verge clear of buildings."""
        base_y = base(ox, oz)

        def valid(x, z, want_pav):
            s, over = surface_kind(x, z)
            if s != (1 if want_pav else s) or (not want_pav and s not in (2, 6)):
                return False
            if over > 20 or abs(base(x, z) - base_y) > 15:
                return False
            return True

        best_pav = None
        best_verge = None
        for rad in range(4, 76, 4):
            for ux, uz in dirs_16:
                nx = round(ox + ux * rad)
                nz = round(oz + uz * rad)
                if best_pav is None and valid(nx, nz, True):
                    best_pav = (rad, nx, nz, ux, uz)
                elif best_verge is None and rad <= 48 and valid(nx, nz, False):
                    best_verge = (rad, nx, nz, ux, uz)
            if best_pav is not None:
                break
        if best_pav is not None and (best_verge is None or best_pav[0] <= best_verge[0] + 12):
            _, nx, nz, ux, uz = best_pav
            want_pav = True
        elif best_verge is not None:
            _, nx, nz, ux, uz = best_verge
            want_pav = False
        else:
            return None
        sx, sz = round(nx + ux * 4), round(nz + uz * 4)
        return (sx, sz) if valid(sx, sz, want_pav) else (nx, nz)

    kept_lamps = [
        (x, z)
        for kind, x, z in fixtures
        if kind == "street_lamp" and surface_kind(x, z)[0] != 0
    ]
    for kind, x, z in fixtures:
        pt = Point(x, z)
        if not margin.covers(pt):
            continue
        dx, dz = 1.0, 0.0
        snapped_from = None
        if roads:
            road = roads[road_tree.nearest(pt)]
            a, b = road.coords[0], road.coords[-1]
            length = max(1, road.length)
            dx, dz = (b[0] - a[0]) / length, (b[1] - a[1]) / length
            if kind in ("stop", "observedStop") and road.distance(pt) < 40 and kerbs:
                edge = kerbs[kerb_tree.nearest(pt)]
                if edge.distance(pt) > 160:
                    continue
                # OSM's stop node (and triangulated photo stops) can sit on the carriageway.
                # Place the physical sign a half metre behind its nearest surveyed kerb.
                kerb = nearest_points(pt, edge)[1]
                vx, vz = kerb.x - x, kerb.y - z
                size = max(1, math.hypot(vx, vz))
                x, z = kerb.x + 5 * vx / size, kerb.y + 5 * vz / size
            # A two-dimensional sign fix may fall on the wall behind its foot.
            # Search toward its road for the first sidewalk sample at street grade.
            if kind in ("stop", "observedStop"):
                foot = Point(x, z)
                at_road = nearest_points(foot, road)[1]
                road_grade = base(at_road.x, at_road.y)
                distance = foot.distance(at_road)
                if distance > 0 and base(x, z) > road_grade + 6:
                    toward = LineString((foot, at_road))
                    for along in np.arange(2, min(30, distance) + 1, 2):
                        q = toward.interpolate(along)
                        if base(q.x, q.y) <= road_grade + 4:
                            x, z = q.x, q.y
                            stats["signFeetAtStreetGrade"] += 1
                            break
        if surface_kind(x, z)[0] == 0:
            spot = off_road_spot(x, z)
            if spot is None:
                stats["roadFixturesDropped"] += 1
                continue
            if kind == "street_lamp" and any(
                (spot[0] - lx) ** 2 + (spot[1] - lz) ** 2 <= 25 * 25
                for lx, lz in kept_lamps
            ):
                stats["roadFixturesDropped"] += 1
                continue
            snapped_from = (x, z)
            x, z = spot
            if kind == "street_lamp":
                kept_lamps.append((x, z))
            stats["roadFixturesSnapped"] += 1
        y = base(x, z)
        if kind in ("stop", "observedStop"):
            rod((x, y, z), (x, y + 27, z), 5, steel)
            for k, width in enumerate((2, 3, 4, 4, 4, 3, 2)):
                rod(
                    (x + dz * width, y + 22 + k, z - dx * width),
                    (x - dz * width, y + 22 + k, z + dx * width),
                    5,
                    white if k in (0, 6) else red,
                )
        elif kind == "hydrant":
            rod((x, y, z), (x, y + 7, z), 15, white)
            rod((x - 2, y + 4, z), (x + 2, y + 4, z), 10, white)
            rod((x, y + 7, z), (x, y + 8, z), 12, white)
        elif kind == "street_lamp":
            # Reach over the carriageway from the mast.
            if snapped_from is not None:
                vx, vz = snapped_from[0] - x, snapped_from[1] - z
                length = max(1, math.hypot(vx, vz))
                dx, dz = vx / length, vz / length
            elif roads:
                target = nearest_points(Point(x, z), road)[1]
                dx, dz = target.x - x, target.y - z
                length = max(1, math.hypot(dx, dz))
                dx, dz = dx / length, dz / length
            rod((x, y, z), (x, y + 83, z), 12, steel)
            rod((x, y + 79, z), (x + 13 * dx, y + 85, z + 13 * dz), 5, steel)
            rod(
                (x + 13 * dx, y + 85, z + 13 * dz),
                (x + 18 * dx, y + 85, z + 18 * dz),
                12,
                15 | 46 << 8,
            )
        elif kind in ("pole", "metalPole"):
            rod((x, y, z), (x, y + 96, z), 16, wood if kind == "pole" else steel)
            rod(
                (x - 8 * dz, y + 88, z + 8 * dx),
                (x + 8 * dz, y + 88, z - 8 * dx),
                8,
                wood,
            )
        stats[kind] += 1

    wire_paths = [
        (kind, line)
        for _, kind, line in detail["wires"]
        if kind == "utility" or not survey["trolley"]
    ]
    wire_paths.extend(("trolley", line) for line in survey["trolley"])
    for kind, line in wire_paths:
        for a, b in zip(line, line[1:]):
            if a == b:
                continue
            clipped = LineString((a, b)).intersection(margin)
            if (
                clipped.geom_type != "LineString"
                or clipped.is_empty
                or clipped.length < 1
            ):
                continue
            a, b = np.array(clipped.coords[0]), np.array(clipped.coords[-1])
            d = b - a
            normal = np.array([-d[1], d[0]]) / clipped.length
            for offset in ((-3, 3) if kind == "trolley" else (0,)):
                prev = None
                for t in np.linspace(0, 1, max(2, math.ceil(clipped.length / 120) + 1)):
                    x, z = a + t * d + offset * normal
                    y = base(x, z) + (
                        57 if kind == "trolley" else 89 - 12 * t * (1 - t)
                    )
                    cur = (x, y, z)
                    if prev is not None:
                        rod(prev, cur, 3, dark)
                    prev = cur
            stats[kind + "WireSpans"] += 1
    for x, z, top in sensed_poles:
        rod((x, base(x, z), z), (x, top, z), SENSED_POLE, wood)
    for a, b in spans:
        ax, az, ay = a
        bx, bz, by = b
        mid = ((ax + bx) / 2, (ay + by) / 2 - 8, (az + bz) / 2)
        rod((ax, ay - 4, az), mid, SPAN_WIRE, dark)
        rod(mid, (bx, by - 4, bz), SPAN_WIRE, dark)
    return sorted(segments)


def verify_tile_tail(tail, vertex_count):
    """A level-zero release tile may follow its fixtures with compact SFWR spans and/or indexed 30 cm wall texels."""
    if tail.startswith(b"SFST"):
        if len(tail) < 8:
            raise ValueError("short fixture header")
        end = 8 + 32 * struct.unpack_from("<I", tail, 4)[0]
        decode(tail[:end])
        tail = tail[end:]
    if tail.startswith(WIRE_MAGIC):
        if len(tail) < 12:
            raise ValueError("short wire span header")
        end = 12 + WIRE_RECORD_BYTES * struct.unpack_from("<I", tail, 8)[0]
        decode_wires(tail[:end])
        tail = tail[end:]
    if not tail:
        return
    if len(tail) < 8 or tail[:4] != b"SFPT":
        raise ValueError("invalid wall paint header")
    count = struct.unpack_from("<I", tail, 4)[0]
    seen = set()
    pos = 8
    for _ in range(count):
        if len(tail) - pos < 12:
            raise ValueError("short wall paint record")
        edge, _, width, height = struct.unpack_from("<IiHH", tail, pos)
        if edge >= vertex_count or edge in seen or not width or not height:
            raise ValueError("invalid painted edge")
        seen.add(edge)
        pos += 12 + width * height
    if len(tail) != pos:
        raise ValueError("wrong wall paint length")
