"""Street-level publication passes over a BAY1 square and its retained observations."""

import gzip
import json
import math
import struct
import zlib
from collections import Counter, defaultdict
from pathlib import Path
import zipfile

import numpy as np
from PIL import Image, ImageDraw
from shapely.geometry import Polygon, Point, shape
from shapely.strtree import STRtree

from street_furniture import bake as furniture, decode, encode
from street_detail_sources import palm_kind
from earth import BUILT, CANOPY, metre_ground, style
from street_sources import UTM
from mapped_water import for_square as square_water, level_of, levelled, mask as water_mask
from street_graph import cells
from bake import grow, rings


class Square:
    def __init__(self, path, *, with_fixtures=False):
        self.segments = []
        self.data = bytearray(path.read_bytes())
        self.h = list(struct.unpack_from("<16i", self.data))
        h = self.h
        self.at = 64

        def take(dtype, count, width):
            v = np.frombuffer(self.data, dtype, count, self.at)
            self.at += v.nbytes
            return v.reshape(-1, width)

        self.ground = take("<i2", h[5] ** 2, h[5])
        self.top = take("<i2", h[9] ** 2, h[9])
        self.cls = take("u1", h[9] ** 2, h[9])
        self.tint = take("u1", h[9] ** 2, h[9])
        self.end = self.at
        self.rows = take("<i4", h[12] * 6, 6).tolist()
        self.verts = take("<i4", h[13] * 3, 3).tolist()
        self.trunks = take("<i4", h[14] * 4, 4).tolist()
        if with_fixtures:
            self.segments = decode(self.data[self.at:])
        if (not with_fixtures and self.at != len(self.data)) or h[4] != 10 or h[8] != 5:
            raise ValueError("expected a complete full-resolution square")
        self.g2 = np.repeat(np.repeat(self.ground[:-1, :-1], 2, 0), 2, 1)

    def write(self, path):
        self.h[12:15] = map(len, (self.rows, self.verts, self.trunks))
        tmp = path.with_suffix(".part")
        with tmp.open("wb") as out:
            out.write(struct.pack("<16i", *self.h))
            out.write(memoryview(self.data)[64 : self.end])
            for values in (self.rows, self.verts, self.trunks):
                out.write(np.asarray(values, dtype=np.int64).astype("<i4").tobytes())
            out.write(encode(self.segments))
        tmp.replace(path)

    def polygon(self, row):
        result, ring = [], []
        for x, z, flags in self.verts[row[0] : row[0] + row[1]]:
            ring.append((x, z))
            if flags & 4:
                result.append(ring)
                ring = []
        return result

    def window(self, poly):
        """A mask bounded by the square, covering this polygon's half-metre samples."""
        h = self.h
        pts = [((x - h[10]) / 5, (z - h[11]) / 5) for x, z in poly[0]]
        x0, z0 = np.floor(np.min(pts, axis=0)).astype(int).clip(0, h[9])
        x1, z1 = (np.ceil(np.max(pts, axis=0)).astype(int) + 1).clip(0, h[9])
        if x0 >= x1 or z0 >= z1:
            return None
        mask = Image.new("1", (x1 - x0, z1 - z0))
        draw = ImageDraw.Draw(mask)
        for k, ring in enumerate(poly):
            draw.polygon(
                [((x - h[10]) / 5 - x0, (z - h[11]) / 5 - z0) for x, z in ring],
                fill=int(k == 0),
            )
        return (slice(z0, z1), slice(x0, x1)), np.asarray(mask)

    def add(self, poly, window, mask, roof, seed):
        first = len(self.verts)
        for ring in poly:
            signed = sum(
                x * v - z * u for (x, z), (u, v) in zip(ring, ring[1:] + ring[:1])
            )
            for k, (x, z) in enumerate(ring):
                u, v = ring[(k + 1) % len(ring)]
                length = max(1, np.hypot(u - x, v - z))
                normal = np.array([v - z, x - u]) * (1 if signed > 0 else -1) / length
                flags = 1
                for distance in (20, 40, 65, 90):
                    i, j = np.floor(
                        (
                            (np.array([x + u, z + v]) / 2 + normal * distance)
                            - self.h[10:12]
                        )
                        / 5
                    ).astype(int)
                    if (
                        0 <= i < self.h[9]
                        and 0 <= j < self.h[9]
                        and (self.cls[j, i] & 7) in (0, 1)
                    ):
                        flags |= 2
                        break
                self.verts.append([x, z, flags | (4 if k == len(ring) - 1 else 0)])
        base = int(np.percentile(self.g2[window][mask], 5))
        self.rows.append(
            [
                first,
                len(self.verts) - first,
                *style(seed, False, (roof - base) / 10),
                base,
            ]
        )


def outlines(geometry):
    for polygon in rings(geometry):
        yield [[tuple(cells(*p[:2])) for p in ring[:-1]] for ring in polygon]


def buildings(sq, src, detail, stats):
    occupied = np.zeros(sq.top.shape, bool)
    for row in sq.rows:
        part = sq.window(sq.polygon(row))
        if part:
            w, m = part
            occupied[w] |= m
    fine = np.load(src.open("top_mm.npy")).reshape(sq.h[9], 2, sq.h[9], 2)
    measured = fine.max(axis=(1, 3))
    measured = np.where(
        measured == -2147483648, -32768, np.rint(measured / 100 - 10)
    ).astype("<i2")
    del fine
    features = json.loads(src.read("footprints.geojson"))["features"]

    def candidates():
        for f in features:
            for poly in outlines(f["geometry"]):
                yield "DataSF", f["properties"]["sf16_bldgid"], poly
        for f in detail["extraDataSF"]:
            for poly in outlines(f["geometry"]):
                yield "DataSF", f["id"], poly
        for id_, outer in detail["osmBuildings"]:
            yield "OSM", str(id_), [outer]

    flags, added, recheck = [], [], []
    for source, id_, poly in candidates():
        part = sq.window(poly)
        if part is None:
            continue
        w, m = part
        area = np.count_nonzero(m)
        if area < 16:
            continue
        seen = occupied[w][m].mean()
        ground = sq.g2[w].astype(int)
        observed = measured[w]
        high = observed > ground + 22
        supported = (m & high).sum() / area
        if source == "DataSF":
            stats["dataSFPartsChecked"] += 1
            stand = (occupied[w] & (sq.top[w] > ground + 18))[m].mean()
            if stand < 0.8:
                recheck.append((id_, poly))
                flags.append([id_, round(float(stand), 3), round(float(supported), 3)])
            if seen >= 0.8 and stand < 0.8 and supported >= 0.7:
                fix = m & high & (sq.top[w] < ground + 18)
                sq.top[w][fix] = observed[fix]
                stats["truncatedRoofSamplesRestored"] += int(fix.sum())
        if seen > 0.15 or supported < 0.7:
            continue
        # Require a compact, locally continuous elevated surface. A tall crown
        # alone must not validate an old or incorrectly aligned outline.
        roofs = observed[m & high]
        roof = int(np.median(roofs))
        flat = np.abs(observed.astype(int) - roof) <= 22
        if np.count_nonzero(m & flat) / area < 0.5:
            continue
        sq.add(poly, w, m, roof, zlib.crc32((source + id_).encode()))
        sq.top[w][m] = np.where(
            high & (np.abs(observed.astype(int) - roof) < 45), observed, roof
        )[m]
        sq.cls[w][m] &= 247
        occupied[w] |= m
        added.append([source, id_, round(area / 4, 1), roof / 10])
    stats["addedStands"] = len(added)
    remaining = []
    for id_, poly in recheck:
        w, m = sq.window(poly)
        fraction = (occupied[w] & (sq.top[w] > sq.g2[w] + 18))[m].mean()
        if fraction < 0.8:
            remaining.append([id_, round(float(fraction), 3)])
    return {"added": added, "lowCoverageDataSF": flags, "lowCoverageAfter": remaining}


def walls(sq, stats):
    """Estimate eaves on each surveyed wall from the same roof, inward of glass returns."""
    labels = np.zeros(sq.top.shape, np.int32)
    starts, ends, sign, owner, vertex = [], [], [], [], []
    for i, row in enumerate(sq.rows, 1):
        poly = sq.polygon(row)
        part = sq.window(poly)
        if not part:
            continue
        w, mask = part
        labels[w][mask] = i
        k = row[0]
        for j, ring in enumerate(poly):
            area = sum(
                x * v - z * u for (x, z), (u, v) in zip(ring, ring[1:] + ring[:1])
            )
            starts.extend(ring)
            ends.extend(ring[1:] + ring[:1])
            sign.extend([(1 if area > 0 else -1) * (-1 if j else 1)] * len(ring))
            owner.extend([i] * len(ring))
            vertex.extend(range(k, k + len(ring)))
            k += len(ring)
    # Sample in bounded batches. Only fit a level eave where the middle
    # half of the inward returns agree within 80 cm; keep pitched roof lines.
    origin = np.array(sq.h[10:12])
    for k in range(0, len(vertex), 8192):
        part = slice(k, k + 8192)
        a = np.array(starts[part])
        d = np.array(ends[part]) - a
        length = np.hypot(d[:, 0], d[:, 1])
        normal = (
            np.stack((-d[:, 1], d[:, 0]), axis=1)
            * (np.array(sign[part]) / np.maximum(length, 1))[:, None]
        )
        samples = []
        for u in (0.12, 0.35, 0.5, 0.65, 0.88):
            for inset in (8, 14, 20):
                pos = np.floor((a + d * u + normal * inset - origin) / 5).astype(int)
                x, z = pos.clip(0, sq.h[9] - 1).T
                good = (labels[z, x] == owner[part]) & (sq.top[z, x] > sq.g2[z, x] + 22)
                samples.append(np.where(good, sq.top[z, x], np.nan))
        samples = np.stack(samples, axis=1)
        enough = np.isfinite(samples).sum(1) >= 6
        if not enough.any():
            continue
        lo, mid, hi = np.nanpercentile(samples[enough], [25, 50, 75], axis=1)
        for index, roof in zip(np.where(enough)[0][hi - lo <= 8], mid[hi - lo <= 8]):
            # Bit 7 marks an absolute signed int16 eave in bits 8..23.
            sq.verts[vertex[k + index]][2] |= 128 | ((round(roof) & 65535) << 8)
            stats["surveyedWallEaves"] += 1


def facades(sq, src, detail, stats):
    lots = json.loads(src.read("landuse.geojson"))["features"]
    lots = [
        f
        for f in lots
        if f["geometry"] and f["properties"].get("geography_type") == "parcel"
    ]
    tree = STRtree([shape(f["geometry"]) for f in lots])
    for row in sq.rows:
        poly = sq.polygon(row)
        center = Polygon(poly[0], poly[1:]).representative_point()
        point = Point(UTM.transform(500000 + center.x / 10, 4250000 - center.y / 10))
        matches = tree.query(point, predicate="intersects")
        if not len(matches):
            continue
        lot = lots[matches[0]]["properties"]
        year, units, stories = detail["assessor2025"].get(
            lot.get("mapblklot"), (0, 0, 0)
        )
        if year:
            stats["datedBuildings"] += 1
        units = max(units, int(float(lot.get("resunits") or 0)))
        home = units > 0
        if home:
            row[4] |= 1 << 16
        pts = np.array(poly[0])
        next_ = np.roll(pts, -1, axis=0)
        d = next_ - pts
        length = np.hypot(d[:, 0], d[:, 1])
        signed = np.sum(pts[:, 0] * next_[:, 1] - pts[:, 1] * next_[:, 0])
        outward = (
            np.stack((d[:, 1], -d[:, 0]), axis=1)
            / np.maximum(1, length)[:, None]
            * np.sign(signed)
        )
        mid = (pts + next_) / 2
        near = np.zeros(len(pts), bool)
        clear = np.ones(len(pts), bool)
        # Search up to 23 m outward so hillside/setback houses with front yards are still classified as street-facing (#60).
        for dist in (15, 30, 55, 80, 110, 145, 185, 230):
            ij = np.floor((mid + outward * dist - sq.h[10:12]) / 5).astype(int)
            x, z = ij.clip(0, sq.h[9] - 1).T
            clear &= (ij == ij.clip(0, sq.h[9] - 1)).all(1)
            ground = sq.cls[z, x] & 7
            near |= clear & (ground == 0)
            clear &= (sq.top[z, x] < sq.g2[z, x] + 22) | ((sq.cls[z, x] & 8) != 0)
        fronts = [
            i
            for i in range(len(pts))
            if length[i] >= 7 and (near[i] or sq.verts[row[0] + i][2] & 2)
        ]
        if not fronts:
            continue
        facade_features(sq, row, fronts, length, year, units, stories, stats)


def facade_features(sq, row, fronts, length, year, units, stories, stats):
    home = units > 0
    ground_floor = (row[4] >> 20) & 7
    # Do not attach synthetic bay extrusion (`features |= 1`) when the surveyed footprint already traces faceted bays (#60).
    faceted_bays = len(length) >= 7 and sum(1 for i in fronts if 5 <= length[i] <= 45) >= 3
    main = max(fronts, key=lambda i: length[i])
    for i in fronts:
        # Flags describe this wall, not every elevation of the parcel.
        features = 0
        if home and not faceted_bays and (not year or year < 1960) and length[i] >= 35:
            features |= 1
        # Only emit protruding flat-parapet cornices where lidar confirmed a level eave (bit 128) and the edge is
        # not an isolated short corner stub, avoiding floating white turrets on pitched gables (#60).
        has_flat_eave = bool(sq.verts[row[0] + i][2] & 128)
        if has_flat_eave and length[i] >= 14 and ((year and year < 1960) or stories >= 2):
            features |= 2
        if (
            i == main
            and home
            and ground_floor in (0, 2)
            and length[i] >= 45
            and (ground_floor == 2 or (year >= 1920 and units <= 4))
        ):
            features |= 4
        if i == main and home and ground_floor not in (1, 3, 5) and length[i] >= 25:
            features |= 8
        if ground_floor == 1 and length[i] >= 28:
            features |= 16
        if (
            i == main
            and 0 < year < 1950
            and units >= 3
            and stories >= 3
            and length[i] >= 35
        ):
            features |= 32
        sq.verts[row[0] + i][2] |= 3 | (features << 24)
        for bit, name in enumerate(
            (
                "bayFronts",
                "cornices",
                "garageFronts",
                "stoops",
                "awningFronts",
                "fireEscapes",
            )
        ):
            if features & (1 << bit):
                stats[name] += 1


STEPS = 64  # on a pavement sample: a flight of steps, drawn as level treads (core bay.rs `STEPS`)
VACATED_STREET_LAYERS = frozenset(("PAPER_FWYS", "PAPER_WATER"))
MOTORWAY_HW = frozenset(("motorway", "motorway_link"))


def _is_ground_way(r):
    if r.get("bridge") not in (None, "no") or r.get("tunnel") not in (None, "no"):
        return False
    layer = r.get("layer")
    if layer is not None and r.get("highway") in MOTORWAY_HW:
        try:
            if int(layer) > 0:
                return False
        except (TypeError, ValueError):
            pass
    return True


def _motorway_half_width(r):
    lanes = max(1, int(r.get("lanes") or 1))
    if r.get("highway") == "motorway":
        return max(55.0, lanes * 17.5 + 20.0)
    return max(35.0, lanes * 17.5 + 10.0)


def _seg_dist(px, pz, ax, az, bx, bz):
    dx, dz = bx - ax, bz - az
    l2 = dx * dx + dz * dz
    t = max(0.0, min(1.0, ((px - ax) * dx + (pz - az) * dz) / l2)) if l2 > 0 else 0.0
    return math.hypot(px - (ax + dx * t), pz - (az + dz * t))


def _filtered_kerb_lines(network):
    """Drop phantom pre-freeway kerb pieces crossing ground roads or inside motorway corridors (#1824)."""
    kerbs = network.get("kerbs", ())
    if not kerbs:
        return []
    bucket = 200.0
    mw_grid, local_grid, all_grid, sw_grid = defaultdict(list), defaultdict(list), defaultdict(list), defaultdict(list)

    def file_seg(grid, a, b, extra=0.0):
        x0, x1 = int(math.floor(min(a[0], b[0]) / bucket)), int(math.floor(max(a[0], b[0]) / bucket))
        z0, z1 = int(math.floor(min(a[1], b[1]) / bucket)), int(math.floor(max(a[1], b[1]) / bucket))
        seg = (float(a[0]), float(a[1]), float(b[0]), float(b[1]), float(extra))
        for gx in range(x0, x1 + 1):
            for gz in range(z0, z1 + 1):
                grid[(gx, gz)].append(seg)

    for r in list(network.get("roads", ())) + list(network.get("closed", ())):
        if not _is_ground_way(r):
            continue
        line = r.get("line", ())
        is_mw = r.get("highway") in MOTORWAY_HW
        mw_half = _motorway_half_width(r) if is_mw else 0.0
        for a, b in zip(line, line[1:]):
            file_seg(all_grid, a, b)
            if is_mw:
                file_seg(mw_grid, a, b, mw_half)
            else:
                file_seg(local_grid, a, b)

    if not mw_grid:
        return [k["line"] for k in kerbs if len(k.get("line", ())) >= 2]

    for p in network.get("pavements", ()):
        if not _is_ground_way(p) or p.get("kind") != "sidewalk":
            continue
        line = p.get("line", ())
        for a, b in zip(line, line[1:]):
            file_seg(sw_grid, a, b)

    def near_dist(grid, px, pz):
        gx, gz = int(math.floor(px / bucket)), int(math.floor(pz / bucket))
        best, best_extra = 1e9, 0.0
        for dx in (-1, 0, 1):
            for dz in (-1, 0, 1):
                for ax, az, bx, bz, ex in grid.get((gx + dx, gz + dz), ()):
                    d = _seg_dist(px, pz, ax, az, bx, bz)
                    if d < best:
                        best, best_extra = d, ex
        return best, best_extra

    def crosses_road(a, b):
        ax, az, bx, bz = a[0], a[1], b[0], b[1]
        x0, x1 = int(math.floor(min(ax, bx) / bucket)), int(math.floor(max(ax, bx) / bucket))
        z0, z1 = int(math.floor(min(az, bz) / bucket)), int(math.floor(max(az, bz) / bucket))

        def ccw(p0, p1, q0, q1, r0, r1):
            return (r1 - p1) * (q0 - p0) > (q1 - p1) * (r0 - p0)

        for gx in range(x0, x1 + 1):
            for gz in range(z0, z1 + 1):
                for cx, cz, dx, dz, _ in all_grid.get((gx, gz), ()):
                    if ccw(ax, az, cx, cz, dx, dz) != ccw(bx, bz, cx, cz, dx, dz) and ccw(ax, az, bx, bz, cx, cz) != ccw(ax, az, bx, bz, dx, dz):
                        return True
        return False

    def point_blocked(px, pz):
        d_mw, mw_half = near_dist(mw_grid, px, pz)
        if d_mw >= 150.0:
            return False
        d_loc, _ = near_dist(local_grid, px, pz)
        if d_mw < mw_half:
            return d_mw < d_loc
        return d_mw < d_loc and near_dist(sw_grid, px, pz)[0] > 30.0

    out = []
    for k in kerbs:
        raw = k.get("line", ())
        if len(raw) < 2:
            continue
        near_mw = any(near_dist(mw_grid, p[0], p[1])[0] < 180.0 for p in raw)
        if not near_mw:
            out.append(raw)
            continue
        cur = []
        for a, b in zip(raw, raw[1:]):
            l = math.hypot(b[0] - a[0], b[1] - a[1])
            n = max(1, int(math.ceil(l / 50.0)))
            for s in range(n):
                p0 = a if s == 0 else [a[0] + (b[0] - a[0]) * s / n, a[1] + (b[1] - a[1]) * s / n]
                p1 = b if s + 1 == n else [a[0] + (b[0] - a[0]) * (s + 1) / n, a[1] + (b[1] - a[1]) * (s + 1) / n]
                mx, mz = (p0[0] + p1[0]) * 0.5, (p0[1] + p1[1]) * 0.5
                blocked = crosses_road(p0, p1) or point_blocked(mx, mz) or point_blocked(p0[0], p0[1]) or point_blocked(p1[0], p1[1])
                if blocked:
                    if len(cur) >= 2:
                        out.append(cur)
                    cur = []
                else:
                    if not cur:
                        cur = [p0, p1]
                    else:
                        cur.append(p1)
        if len(cur) >= 2:
            out.append(cur)
    return out


def _road_grade_masks(sq, network):
    """Per-pixel (0.5 m) grade-compatibility masks against ground OSM road centrelines (#1824).

    Distinguishes real longitudinal SF hills (where carriageway & sidewalk rise with the road centreline)
    from grade-separated embankments (where elevation diverges perpendicularly from the road).
    """
    if getattr(sq, "ground", None) is None:
        return None
    h, tw = sq.h, sq.h[9]
    g = sq.ground.astype(np.float64)
    gh, gw = g.shape
    if gh < 3 or gw < 3 or (sq.ground <= -28).all():
        return None
    gy, gx = np.gradient(g / 10.0)
    slope_1m = np.hypot(gx, gy)
    steep_1m = slope_1m > 0.25

    # Deduplicate ground road segments and sum lanes (both directions on two-way roads).
    segs = {}
    for r in list(network.get("roads", ())) + list(network.get("closed", ())):
        if not _is_ground_way(r):
            continue
        line = r.get("line", ())
        if len(line) < 2:
            continue
        for a, b in zip(line, line[1:]):
            key = (tuple(a), tuple(b)) if tuple(a) <= tuple(b) else (tuple(b), tuple(a))
            rec = segs.get(key)
            if rec is None:
                segs[key] = [
                    float(key[0][0]),
                    float(key[0][1]),
                    float(key[1][0]),
                    float(key[1][1]),
                    int(r.get("lanes") or 1),
                    r.get("highway") in MOTORWAY_HW,
                    r.get("highway") or "",
                ]
            else:
                rec[4] += int(r.get("lanes") or 1)
                if r.get("highway") in MOTORWAY_HW:
                    rec[5] = True
                    rec[6] = r.get("highway") or rec[6]

    near_ok = np.zeros((gh, gw), dtype=bool)
    reach_ok = np.zeros((gh, gw), dtype=bool)
    sw_ok = np.zeros((gh, gw), dtype=bool)
    near_mw = np.zeros((gh, gw), dtype=bool)
    mw_lane_ok = np.zeros((gh, gw), dtype=bool)
    min_local_d = np.full((gh, gw), 1e9, dtype=np.float64)
    min_mw_d = np.full((gh, gw), 1e9, dtype=np.float64)

    gx0, gz0, gstep = float(h[6]), float(h[7]), float(h[4])
    xs_1d = gx0 + np.arange(gw, dtype=np.float64) * gstep
    zs_1d = gz0 + np.arange(gh, dtype=np.float64) * gstep

    def sample_ground(cx, cz):
        fx = np.clip((cx - gx0) / gstep, 0.0, gw - 1.001)
        fz = np.clip((cz - gz0) / gstep, 0.0, gh - 1.001)
        i = fx.astype(np.int32)
        j = fz.astype(np.int32)
        u = fx - i
        v = fz - j
        return (g[j, i] * (1.0 - u) + g[j, i + 1] * u) * (1.0 - v) + (
            g[j + 1, i] * (1.0 - u) + g[j + 1, i + 1] * u
        ) * v

    for ax, az, bx, bz, lanes, is_mw, hw in segs.values():
        if is_mw:
            half = _motorway_half_width({"lanes": lanes, "highway": hw})
            most = half + 25.0
            pad = 300.0
        else:
            half = half_width(lanes)
            most = furthest(lanes)
            pad = max(most, half + 55.0)
        i0 = max(0, int(math.floor((min(ax, bx) - pad - gx0) / gstep)))
        i1 = min(gw - 1, int(math.ceil((max(ax, bx) + pad - gx0) / gstep)))
        j0 = max(0, int(math.floor((min(az, bz) - pad - gz0) / gstep)))
        j1 = min(gh - 1, int(math.ceil((max(az, bz) + pad - gz0) / gstep)))
        if i0 > i1 or j0 > j1:
            continue
        dx, dz = bx - ax, bz - az
        l2 = dx * dx + dz * dz
        wx = xs_1d[i0 : i1 + 1][None, :]
        wz = zs_1d[j0 : j1 + 1][:, None]
        if l2 > 1e-6:
            f = np.clip(((wx - ax) * dx + (wz - az) * dz) / l2, 0.0, 1.0)
        else:
            f = np.zeros_like(wx + wz)
        cx = ax + dx * f
        cz = az + dz * f
        dist = np.hypot(wx - cx, wz - cz)
        if is_mw:
            near_mw[j0 : j1 + 1, i0 : i1 + 1] |= dist <= 300.0
        in_reach = dist <= max(most, 0.0 if is_mw else half + 55.0)
        if not in_reach.any():
            continue
        y_axis = sample_ground(cx, cz)
        sub_g = g[j0 : j1 + 1, i0 : i1 + 1]
        dy = np.abs(sub_g - y_axis)
        sub_steep = steep_1m[j0 : j1 + 1, i0 : i1 + 1]
        # On flat/gentle ground allow normal crown/cross-slope (up to 1.2 m); on steep ground (>25%)
        # stay tightly coupled to the road's own centreline grade (<= 0.6 m) so embankments separate cleanly
        # while longitudinal SF hills (Filbert 31%, Lombard 27%, Jones 25%) stay fully at-grade.
        tol = np.where(sub_steep, 6.0, np.minimum(12.0, np.maximum(6.0, 0.14 * dist)))
        ok = (sub_g > -28) & (y_axis > -28) & (dy <= tol)
        near_ok[j0 : j1 + 1, i0 : i1 + 1] |= ok & (dist <= half)
        reach_ok[j0 : j1 + 1, i0 : i1 + 1] |= ok & (dist <= most)
        if is_mw:
            lane_half = max(35.0, lanes * 17.5 + 10.0) if hw == "motorway" else max(30.0, lanes * 17.5 + 5.0)
            mw_lane_ok[j0 : j1 + 1, i0 : i1 + 1] |= ok & (dist <= lane_half)
            min_mw_d[j0 : j1 + 1, i0 : i1 + 1] = np.minimum(min_mw_d[j0 : j1 + 1, i0 : i1 + 1], dist)
        else:
            min_local_d[j0 : j1 + 1, i0 : i1 + 1] = np.minimum(min_local_d[j0 : j1 + 1, i0 : i1 + 1], dist)
            sw_tol = np.where(sub_steep, 6.5, np.minimum(12.0, np.maximum(6.5, 0.15 * dist)))
            sw_ok[j0 : j1 + 1, i0 : i1 + 1] |= (sub_g > -28) & (y_axis > -28) & (dy <= sw_tol) & (dist <= half + 55.0)

    mw_lane_ok &= min_mw_d < min_local_d

    def up(mask):
        return np.repeat(np.repeat(mask[:-1, :-1], 2, 0), 2, 1)[:tw, :tw]

    return {
        "near_ok": up(near_ok),
        "reach_ok": up(reach_ok),
        "sw_ok": up(sw_ok),
        "near_mw": up(near_mw),
        "mw_lane_ok": up(mw_lane_ok),
    }


def half_width(lanes):
    """Half a road's width in cells from its lanes (both ways): 1.75 m a lane and 3.5 m for kerbside parking, at least
    5 m (9 m total for 1-lane alleys, 13 m for 2+ lanes), less half a metre. Within it a road is always road."""
    return max(50, 17.5 * lanes + 35) - 5


def furthest(lanes):
    """How far from an OSM road's centreline its carriageway may reach at all (cells): half its width and 6 m more, for
    a line OSM draws off the middle of the kerbs, less a metre and a half for a surveyed kerb to settle the edge.
    sf/check-carriageway.mjs allows half the width and 6 m."""
    return max(70, 17.5 * lanes + 35) + 45


def chained(edges):
    """Street graph edges (`id` way/from/to) joined into each way's lines of points, from an end."""
    ways = {}
    for e in edges:
        ways.setdefault(e["id"].split("/")[0], []).append(e)
    out = []
    for list_ in ways.values():
        at = {}
        for e in list_:
            for n in e["nodes"]:
                at.setdefault(n, []).append(e)
        used = set()
        for start in sorted(at, key=lambda n: len(at[n])):
            node, line = start, None
            while (e := next((e for e in at[node] if id(e) not in used), None)) is not None:
                used.add(id(e))
                forward = e["nodes"][0] == node
                line = line or [e["line"][0 if forward else 1]]
                line.append(e["line"][1 if forward else 0])
                node = e["nodes"][1 if forward else 0]
            if line:
                out.append(line)
    return out


def carriageway(sq, src, network, stats):
    """Carriageway only where OSM has a road (#364): a drivable one, or one closed to cars that buses and streetcars
    still run on (#580). The bake grows asphalt out from every DataSF centreline,
    and paper streets and stair streets have one with no road under it: over raw ground they were lumpy ramps up to
    300%. Here each road sample belongs to whichever centreline reaches it first through the road, kerbs being walls:
    an OSM drivable road's, or a DataSF centreline's where it runs beyond `furthest` of every OSM road (#704).
    Nothing grows past the end of an OSM road that no road carries straight on from (a dead end, the stem of a T, the
    foot of Kearny Street's steps), nor `furthest` from its centreline. Within half a road's width of an OSM road stays
    road whatever reaches it, so a road keeps its edge where a stair street meets it. What else was road becomes pavement, or grass where the aerial
    picture is leafy."""
    h, tw = sq.h, sq.h[9]

    def pixel(p):
        return ((p[0] - h[10]) / 5, (p[1] - h[11]) / 5)

    road = (sq.cls & 7) == 0
    lanes, joins = Counter(), {}
    # Roads cars may drive, and carriageways closed to them (`closed`, #580: car-free Market Street, busways). A graph
    # from before #580 has no `closed` and must be rebuilt, not read as none: that was Market Street paved over.
    for r in network["roads"] + network["closed"]:
        key = tuple(sorted(map(tuple, r["line"])))
        lanes[key] += r["lanes"]
    for a, b in lanes:
        joins.setdefault(a, []).append(b)
        joins.setdefault(b, []).append(a)
    walked = np.array([p for e in network["pavements"] for p in e["line"]] or [[0, 0]], float)
    inside = lambda p: h[1] - 50 <= p[0] <= h[1] + h[3] + 50 and h[2] - 50 <= p[1] <= h[2] + h[3] + 50
    near, axis, walls, steps_mask, paper, past, reach = (Image.new("1", (tw, tw)) for _ in range(7))
    dn, da, dw, ds, dp, dpast, dr = map(ImageDraw.Draw, (near, axis, walls, steps_mask, paper, past, reach))
    for (a, b), n in lanes.items():
        half, most = half_width(n) / 5, furthest(n) / 5
        dn.line([pixel(a), pixel(b)], fill=1, width=round(2 * half))
        dr.line([pixel(a), pixel(b)], fill=1, width=round(2 * most))
        for x, z in (pixel(a), pixel(b)):
            dr.ellipse((x - most, z - most, x + most, z + most), fill=1)
        da.line([pixel(a), pixel(b)], fill=1, width=3)
        for end, other in ((a, b), (b, a)):
            x, z = pixel(end)
            ux, uz = end[0] - other[0], end[1] - other[1]
            length = max(np.hypot(ux, uz), 1e-6)
            ux, uz = ux / length, uz / length
            # Square where a stairway or path goes on from a dead end (Greenwich Street's top), else round.
            if len(joins[end]) > 1 or np.hypot(*(walked - end).T).min() > 50:
                dn.ellipse((x - half, z - half, x + half, z + half), fill=1)
            ahead = any((f[0] - end[0]) * ux + (f[1] - end[1]) * uz > 0.5 * np.hypot(f[0] - end[0], f[1] - end[1]) for f in joins[end] if f != other)
            if ahead or not inside(end):
                continue
            # At a T it starts past the road across, its half width and a metre and a half, so that road keeps its edge.
            across = max((half_width(lanes[tuple(sorted((end, f)))]) + 15 for f in joins[end] if f != other), default=0) / 5
            x, z, side = x + ux * across, z + uz * across, half + 4
            dpast.polygon([(x - uz * side, z + ux * side), (x + uz * side, z - ux * side),
                           (x + uz * side + ux * 36, z - ux * side + uz * 36), (x - uz * side + ux * 36, z + ux * side + uz * 36)], fill=1)
    kerb_lines = _filtered_kerb_lines(network)
    for line in kerb_lines:
        dw.line([pixel(p) for p in line], fill=1, width=2)
    for e in network["pavements"]:
        if e["kind"] == "steps":
            pts = [pixel(p) for p in e["line"]]
            dw.line(pts, fill=1, width=2)
            ds.line(pts, fill=1, width=2)
    all_centrelines = []
    for f in json.loads(src.read("streets.geojson"))["features"]:
        p, g = f["properties"], f["geometry"]
        if (
            g is None
            or p.get("active") in (False, "false")
            or p.get("date_dropped")
            or p.get("layer") in VACATED_STREET_LAYERS
        ):
            continue
        for line in g["coordinates"] if g["type"] == "MultiLineString" else [g["coordinates"]]:
            all_centrelines.append([cells(*q[:2]) for q in line])
            dp.line([pixel(q) for q in all_centrelines[-1]], fill=1, width=3)
    reach_arr = np.asarray(reach)
    # Keep only DataSF centrelines that run beyond every OSM road's reach (paper streets, not drivable roads).
    sq.centrelines = []
    for line in all_centrelines:
        pts = np.asarray(line, float)
        if len(pts) < 2:
            continue
        run = np.concatenate([[0], np.cumsum(np.hypot(*np.diff(pts, axis=0).T))])
        if run[-1] < 20:
            continue
        t = np.arange(0, run[-1] + 1e-6, 10.0)
        px = np.rint((np.interp(t, run, pts[:, 0]) - h[10]) / 5).astype(int)
        pz = np.rint((np.interp(t, run, pts[:, 1]) - h[11]) / 5).astype(int)
        ok = (px >= 0) & (px < tw) & (pz >= 0) & (pz < tw)
        if ok.any() and (~reach_arr[pz[ok], px[ok]]).any():
            sq.centrelines.append(line)
    steep = np.zeros((tw, tw), bool)
    slope_2 = np.zeros((tw, tw), np.float32)
    if getattr(sq, "ground", None) is not None:
        gy, gx = np.gradient(sq.ground.astype(np.float32) / 10.0)
        slope_1m = np.hypot(gx, gy)
        slope_2 = np.repeat(np.repeat(slope_1m[:-1, :-1], 2, 0), 2, 1)[:tw, :tw]
        steep = (slope_2 > 0.40) & ~grow(np.asarray(axis), 4)
    grade_masks = _road_grade_masks(sq, network)
    if grade_masks is not None:
        sq.reach_grade_ok = grade_masks["reach_ok"]
        sq.sidewalk_grade_ok = grade_masks["sw_ok"]
        sq.near_motorway = grade_masks["near_mw"]
        near_ok = grade_masks["near_ok"]
        reach_ok = grade_masks["reach_ok"]
        near_mw = grade_masks["near_mw"]
        mw_lane_ok = grade_masks["mw_lane_ok"]
    else:
        near_ok = np.ones((tw, tw), bool)
        reach_ok = np.ones((tw, tw), bool)
        near_mw = np.zeros((tw, tw), bool)
        mw_lane_ok = np.zeros((tw, tw), bool)
    # Restore active ground motorway travel lanes where bake.py's raw curb walls or Caltrans landuse parcels
    # left PAVEMENT/YARD inside the freeway carriageway (#1824).
    if mw_lane_ok.any():
        open_top = (sq.top == -32768) | ((sq.cls & 8) != 0) if getattr(sq, "top", None) is not None else np.ones((tw, tw), bool)
        promote_mw = mw_lane_ok & open_top & ~steep & np.isin(sq.cls & 7, (1, 6))
        if promote_mw.any():
            sq.cls[promote_mw] = sq.cls[promote_mw] & 24
            road = (sq.cls & 7) == 0
        stats["motorwayLanesRestored"] = int(promote_mw.sum())
    near = np.asarray(near) & ~np.asarray(steps_mask) & ~steep & near_ok
    past = np.asarray(past) & ~near
    free = road & ~(np.asarray(walls) | steep) & reach_arr & reach_ok
    mine = np.asarray(axis) & road
    # A DataSF centreline is a paper street's only beyond every OSM road's reach. Seeded nearer, its front won the race to
    # the lanes beside OSM's axis and paved them over in strips (out of the Broadway Tunnel's portals, #704).
    theirs = np.asarray(paper) & ~reach_arr & road & ~mine
    for _ in range(36):  # as far as the bake grows a carriageway (18 m)
        mine = grow(mine) & free & ~theirs & ~past
        theirs = grow(theirs) & free & ~mine
    mine = grow(mine) & road & reach_arr & reach_ok & ~theirs & ~past  # the kerb line itself is the road's, as in the bake
    demote = road & ~mine & ~near
    with src.open("naip.png") as f:
        red = np.asarray(Image.open(f).convert("RGB"))[:, :, 0].astype(np.float32)
    with src.open("naip-nir.png") as f:
        nir = np.asarray(Image.open(f).convert("RGB"))[:, :, 0].astype(np.float32)
    m = (red.shape[0] - tw) // 2
    red, nir = red[m : m + tw, m : m + tw], nir[m : m + tw, m : m + tw]
    leafy = (nir - red) / (nir + red + 1) > 0.12
    # Off-grade steep freeway embankments demoted from ROAD become GRASS rather than concrete PAVEMENT (#1824).
    bank_grass = ~reach_ok & (slope_2 > 0.25) & near_mw
    sq.cls[demote] = (sq.cls[demote] & 24) | np.where(leafy[demote] | bank_grass[demote], 2, 1).astype(np.uint8)
    stats["carriagewayToPavement"] = int((demote & ~(leafy | bank_grass)).sum())
    stats["carriagewayToGrass"] = int((demote & (leafy | bank_grass)).sum())
    # The paving of paper streets and stairways: what was carriageway, and pavement out of every OSM road's reach.
    sq.paper = demote | (((sq.cls & 7) == 1) & ~reach_arr)
    # Within 15 m of a DataSF centreline that runs where no OSM road does: a paper street's right of way and its banks.
    sq.alongside = grow(np.asarray(paper) & ~reach_arr, 30)


def ground_samples(sq, px):
    """A half-metre mask as the 1 m ground samples whose interpolation reaches only samples of it (core `ground_height`
    reads samples i and i + 1 for half-metre samples 2i to 2i + 1)."""
    n = sq.h[5]
    full = np.zeros((2 * n + 2, 2 * n + 2), bool)
    full[2 : 2 + px.shape[0], 2 : 2 + px.shape[1]] = px
    out = np.ones((n, n), bool)
    for dz in range(4):
        for dx in range(4):
            out &= full[dz : dz + 2 * n : 2, dx : dx + 2 * n : 2]
    return out


def along(line, g, h):
    """A line's points (cells) every half metre, how far along each is, and the ground there (bilinear, cells)."""
    pts = np.asarray(line, float)
    run = np.concatenate([[0], np.cumsum(np.hypot(*np.diff(pts, axis=0).T))])
    t = np.arange(0, run[-1] + 1e-6, 5.0)
    x, z = np.interp(t, run, pts[:, 0]), np.interp(t, run, pts[:, 1])
    n = g.shape[0]
    fx, fz = np.clip((x - h[6]) / h[4], 0, n - 1.001), np.clip((z - h[7]) / h[4], 0, n - 1.001)
    i, j = fx.astype(int), fz.astype(int)
    u, v = fx - i, fz - j
    y = (g[j, i] * (1 - u) + g[j, i + 1] * u) * (1 - v) + (g[j + 1, i] * (1 - u) + g[j + 1, i + 1] * u) * v
    return pts, run, t, y


def smoothed(y, k):
    """A running median over 2k + 1 samples, then a running mean over the same."""
    y = np.array([np.median(y[max(0, s - k) : s + k + 1]) for s in range(len(y))])
    return np.array([y[max(0, s - k) : s + k + 1].mean() for s in range(len(y))])


def rising(y):
    """The nearest profile that only rises or only falls, end to end (pool adjacent violators)."""
    up = y[-1] >= y[0]
    blocks = []
    for value in y if up else y[::-1]:
        blocks.append([value, 1])
        while len(blocks) > 1 and blocks[-2][0] > blocks[-1][0]:
            v2, w2 = blocks.pop()
            blocks[-1] = [(blocks[-1][0] * blocks[-1][1] + v2 * w2) / (blocks[-1][1] + w2), blocks[-1][1] + w2]
    out = np.concatenate([[v] * w for v, w in blocks])
    return out if up else out[::-1]


def lay(g, h, mask, lines, reach, square=False, grade=None):
    """Each ground sample of `mask` within `reach` (cells) of one of `lines` ((pts, run, t, y) each) takes the height of
    the line it is nearest, where it is nearest it. Returns how many were laid. With `square`, a line whose ends lie
    within 15 degrees of an axis and which runs steadily along it is read along that axis alone, so its rises run
    straight across the grid, not in a stagger of short steps, and its height never jumps where it bends (#425);
    `grade`, if given, takes the line's own rise there (cells a cell)."""
    n = g.shape[0]
    gx, gz = np.meshgrid(h[6] + np.arange(n) * h[4], h[7] + np.arange(n) * h[4])
    rows, cols = np.nonzero(mask)
    sx, sz = gx[rows, cols].astype(float), gz[rows, cols].astype(float)
    best, height = np.full(sx.shape, float(reach)), np.full(sx.shape, np.nan)
    rise = np.full(sx.shape, np.nan)
    for pts, run, t, y in lines:
        slope = np.abs(np.gradient(y, t)) if len(t) > 1 else np.zeros_like(y)
        lo, hi = pts.min(0) - reach, pts.max(0) + reach
        near = np.nonzero((sx >= lo[0]) & (sx <= hi[0]) & (sz >= lo[1]) & (sz <= hi[1]))[0]
        if not len(near):
            continue
        px, pz = sx[near], sz[near]
        # The axis the whole line runs along, if it runs steadily along one: then a sample's station is read from its
        # coordinate on that axis alone, the same whichever stretch of the line it is nearest.
        axis = None
        if square and len(pts) > 1:
            chord = pts[-1] - pts[0]
            k = 0 if abs(chord[0]) >= abs(chord[1]) else 1
            c = pts[:, k]
            if abs(chord[k]) > np.hypot(*chord) * np.cos(np.radians(15)) and (np.all(np.diff(c) > 0) or np.all(np.diff(c) < 0)):
                order = np.argsort(c)
                axis = (k, c[order], run[order])
        for (ax, az), (bx, bz), a0, a1 in zip(pts[:-1], pts[1:], run[:-1], run[1:]):
            d2 = (bx - ax) ** 2 + (bz - az) ** 2
            f = np.clip(((px - ax) * (bx - ax) + (pz - az) * (bz - az)) / max(d2, 1e-9), 0, 1)
            d = np.hypot(px - ax - f * (bx - ax), pz - az - f * (bz - az))
            closer = d < best[near]
            best[near[closer]] = d[closer]
            if axis is None:
                station = (a0 + f * (a1 - a0))[closer]
            else:
                station = np.interp((px if axis[0] == 0 else pz)[closer], axis[1], axis[2])
            height[near[closer]] = np.interp(station, t, y)
            rise[near[closer]] = np.interp(station, t, slope)
    laid = ~np.isnan(height)
    g[rows[laid], cols[laid]] = height[laid]
    if grade is not None:
        grade[rows[laid], cols[laid]] = rise[laid]
    return int(laid.sum())


def paths(sq, network, stats):
    """Paper streets and flights of steps smooth to walk (#364). Open paving and planting within 15 m of a paper
    street's DataSF centreline (one that runs where no OSM road does) takes its ground from one smooth profile along the
    centreline it is nearest, so where its paving climbs more than one in ten (marked STEPS) the treads run straight
    across the street, and no tread is cut from raw, lumpy ground. Along each of OSM's flights of steps elsewhere (a
    park's stair) the ground rises steadily and never falls back, and those samples are marked STEPS too. Nothing within
    3 m of a road is marked, so a stepped sidewalk along a road keeps its ramp and every flight's foot is a kerbed
    pavement; and no ground sample a road reaches is moved, so a road's grade is never touched."""
    h, tw = sq.h, sq.h[9]
    g = sq.ground.astype(np.float64)
    open_ground = (sq.top == -32768) | ((sq.cls & 8) != 0)
    soft = open_ground & np.isin(sq.cls & 7, (1, 2))
    alongside = getattr(sq, "alongside", np.zeros((tw, tw), bool))
    laid = ground_samples(sq, soft) & ~ground_samples(sq, ~alongside) & (sq.ground > -28)
    profiles = []
    for line in getattr(sq, "centrelines", []):
        pts, run, t, y = along(line, g, h)
        if run[-1] >= 20:
            profiles.append((pts, run, t, smoothed(y, 6)))
    raw = g.copy()
    grade = np.zeros(g.shape)
    stats["paperGroundLaid"] = lay(g, h, laid, profiles, 150, square=True, grade=grade)
    # Ground beside a laid paper street that keeps its own height (a wall's or a building's lidar kept it out of the
    # profile) and stands more than half a metre off it is the bank beside the flight (#425).
    beside = ground_samples(sq, alongside) & ~laid & (sq.ground > -28)
    level = raw.copy()
    lay(level, h, beside, profiles, 150, square=True)
    bank = beside & (np.abs(level - raw) > 5)
    movable = ground_samples(sq, ((sq.cls & 7) != 0) & open_ground) & (sq.ground > -28) & ~laid
    flights = Image.new("1", (tw, tw))
    draw = ImageDraw.Draw(flights)
    stairs = []
    for line in chained([e for e in network["pavements"] if e["kind"] == "steps"]):
        pts, run, t, y = along(line, g, h)
        if run[-1] < 20:
            continue
        stairs.append((pts, run, t, rising(smoothed(y, 5))))
        draw.line([((p[0] - h[10]) / 5, (p[1] - h[11]) / 5) for p in line], fill=1, width=4)
    stats["flightsOfSteps"] = len(stairs)
    lay(g, h, movable, stairs, 15)
    sq.ground[:] = np.rint(g).astype(np.int16)
    sq.g2 = np.repeat(np.repeat(sq.ground[:-1, :-1], 2, 0), 2, 1)
    # Half-metre samples 2i and 2i + 1 read ground samples i and i + 1 (`ground_samples`): those that read only `a`, or any.
    corners = lambda a: (a[:-1, :-1], a[1:, :-1], a[:-1, 1:], a[1:, 1:])
    every = lambda a: np.repeat(np.repeat(np.logical_and.reduce(corners(a)), 2, 0), 2, 1)[:tw, :tw]
    some = lambda a: np.repeat(np.repeat(np.logical_or.reduce(corners(a)), 2, 0), 2, 1)[:tw, :tw]
    away = ~grow((sq.cls & 7) == 0, 6)
    # Its paving is planting, not a second path climbing the bank beside the flight: the flight keeps one edge (#425).
    banked = some(bank) & ((sq.cls & 7) == 1) & getattr(sq, "paper", np.zeros((tw, tw), bool)) & ~np.asarray(flights) & away
    sq.cls[banked] = (sq.cls[banked] & 24) | 2
    stats["bankPavingPlanted"] = int(banked.sum())
    # On the laid street, paving and planting meet along clean lines: an open sample there takes what most of the open
    # 5 by 5 around it is (on the street or off it), twice, so no loose slab lies in the planting and no edge is notched
    # sample by sample (#425).
    street = every(laid) & open_ground & np.isin(sq.cls & 7, (1, 2)) & away & ~np.asarray(flights)
    for _ in range(2):
        paved = np.pad(((sq.cls & 7) == 1) & open_ground, 2).astype(np.int32)
        sown = np.pad(((sq.cls & 7) == 2) & open_ground, 2).astype(np.int32)
        sums = lambda a: sum(a[dz : dz + tw, dx : dx + tw] for dz in range(5) for dx in range(5))
        more, fewer = sums(paved), sums(sown)
        lay_paving = street & ((sq.cls & 7) == 2) & (more > fewer) & ~banked
        plant = street & ((sq.cls & 7) == 1) & (fewer > more)
        sq.cls[lay_paving] = (sq.cls[lay_paving] & 24) | 1
        sq.cls[plant] = (sq.cls[plant] & 24) | 2
        stats["streetEdgesTidied"] = stats.get("streetEdgesTidied", 0) + int(lay_paving.sum() + plant.sum())
    # Steps where the profile itself climbs more than one in ten, and only where all the ground a tread reads was laid
    # from it, so a flight's edges run straight across and no tread tilts up into the bank beside it (#425).
    terraced = every(laid & (grade > 0.1)) & ((sq.cls & 7) == 1) & open_ground & away
    marked = (np.asarray(flights) & ((sq.cls & 7) != 0) & open_ground & ((sq.cls & 7) != 5) & away) | terraced
    sq.cls[marked] = (sq.cls[marked] & 24) | 1 | STEPS
    stats["stepSamples"] = int(marked.sum())
    stats["terracedSamples"] = int(terraced.sum())


def streets(sq, network, stats):
    h = sq.h

    def pixel(point):
        return tuple((np.asarray(point) - h[10:12]) / 5)

    walk = Image.new("1", (h[9], h[9]))
    draw = ImageDraw.Draw(walk)
    for edge in network["pavements"]:
        if edge["kind"] in ("sidewalk", "pedestrian"):
            draw.line([pixel(p) for p in edge["line"]], fill=1, width=5)
    # Aerial NIR sees the tree over the pavement. The mapped sidewalk, or a
    # crown above grass-coloured ground alongside a kerb, identifies the paving.
    kerb = Image.new("1", (h[9], h[9]))
    edge = ImageDraw.Draw(kerb)
    for line in _filtered_kerb_lines(network):
        edge.line([pixel(p) for p in line], width=11, fill=1)
    sort = sq.cls & 7
    paved = ((sort == 2) | (sort == 6)) & (
        np.asarray(walk) | (np.asarray(kerb) & ((sq.cls & 8) != 0))
    )
    sq.cls[paved] = (sq.cls[paved] & 248) | 1
    stats["pavementSamplesRestored"] = int(paved.sum())
    # Survey heights already contain the gutter/kerb step. Fit only the
    # travelled surface, excluding roofs, water and park ground at each tap.
    surface = sq.cls & 7
    hard = np.zeros(sq.ground.shape, bool)
    hard[:-1, :-1] = (surface[::2, ::2] <= 1) & (sq.ground[:-1, :-1] > -28)
    g = sq.ground.astype(float)
    total = np.zeros_like(g)
    weight = np.zeros_like(g)
    for dz in range(-3, 4):
        for dx in range(-3, 4):
            z = slice(max(0, -dz), min(h[5], h[5] - dz))
            x = slice(max(0, -dx), min(h[5], h[5] - dx))
            nz = slice(z.start + dz, z.stop + dz)
            nx = slice(x.start + dx, x.stop + dx)
            w = (
                (4 - abs(dx))
                * (4 - abs(dz))
                * hard[nz, nx]
                * (np.abs(g[z, x] - g[nz, nx]) <= 4 + 4 * np.hypot(dx, dz))
            )
            total[z, x] += w * g[nz, nx]
            weight[z, x] += w
    # Bound any change to 20 cm so a ramp or a crest keeps its grade.
    corrected = np.rint(np.clip(total / np.maximum(weight, 1), g - 2, g + 2))
    valid = hard & (weight > 0)
    stats["gradeSamplesSmoothed"] = int(np.count_nonzero(valid & (corrected != g)))
    sq.ground[valid] = corrected[valid]
    marks = Image.new("1", (h[9], h[9]))
    paint = ImageDraw.Draw(marks)
    for c in network["crossings"]:
        if c["markings"] in ("no", "unmarked"):
            continue
        a, b = map(lambda p: np.array(pixel(p)), c["line"])
        length = np.linalg.norm(b - a)
        if length < 2:
            continue
        normal = np.array([a[1] - b[1], b[0] - a[0]]) / length
        for t in np.arange(0, length, 3):
            mid = a + (b - a) * t / length
            paint.line([tuple(mid - normal * 2.5), tuple(mid + normal * 2.5)], fill=1)
    # Estimate the lip above the road grade on surveyed kerbs. Extrapolate
    # two road DEM samples across the kerb to remove the street's own slope.
    high = np.zeros(surface.shape, bool)
    for dz, dx in ((0, 1), (0, -1), (1, 0), (-1, 0)):

        def shift(a, n):
            return np.roll(a, (dz * n, dx * n), (0, 1))

        road_near = shift(surface, 2) == 0
        road_in = shift(surface, 4) == 0
        excess = (
            sq.g2.astype(np.int32)
            - 2 * shift(sq.g2.astype(np.int32), 2)
            + shift(sq.g2, 4)
        )
        high |= road_near & road_in & (excess >= 2) & (excess <= 4)
    high &= (surface == 1) & np.asarray(kerb)
    high[:4] = high[-4:] = False
    high[:, :4] = high[:, -4:] = False
    sq.cls[high] |= 128
    # Where a mapped crossing joins the pavement, lower the lip over a wheelchair width.
    ramps = Image.new("1", (h[9], h[9]))
    ramp = ImageDraw.Draw(ramps)
    for c in network["crossings"]:
        for pt in c["line"]:
            x, z = pixel(pt)
            ramp.ellipse((x - 2, z - 2, x + 2, z + 2), fill=1)
    flush = np.asarray(ramps) & (surface == 1)
    sq.cls[flush] = (sq.cls[flush] & 127) | 32
    stats["raisedKerbSamples"] = int((high & ~flush).sum())
    stats["flushCrossingSamples"] = int(flush.sum())
    stripes = np.asarray(marks) & (surface == 0)
    stats["newCrosswalkSamples"] = int((stripes & ((sq.cls & 32) == 0)).sum())
    sq.cls[stripes] |= 32


def _solve_pentadiagonal(d0, d1, d2, rhs):
    """Solve symmetric positive-definite pentadiagonal linear system in O(n) via LDL^T."""
    n = len(d0)
    l1 = np.zeros(n, dtype=np.float64)
    l2 = np.zeros(n, dtype=np.float64)
    inv_d = np.zeros(n, dtype=np.float64)
    for i in range(n):
        di = float(d0[i])
        if i >= 1:
            di -= l1[i - 1] * l1[i - 1] / inv_d[i - 1]
        if i >= 2:
            di -= l2[i - 2] * l2[i - 2] / inv_d[i - 2]
        inv_d[i] = 1.0 / max(di, 1e-9)
        if i + 1 < n:
            s1 = float(d1[i])
            if i >= 1:
                s1 -= l1[i - 1] * l2[i - 1] / inv_d[i - 1]
            l1[i] = s1 * inv_d[i]
        if i + 2 < n:
            l2[i] = float(d2[i]) * inv_d[i]
    x = rhs.astype(np.float64, copy=True)
    for i in range(n):
        if i >= 1:
            x[i] -= l1[i - 1] * x[i - 1]
        if i >= 2:
            x[i] -= l2[i - 2] * x[i - 2]
    x *= inv_d
    for i in range(n - 1, -1, -1):
        if i + 1 < n:
            x[i] -= l1[i] * x[i + 1]
        if i + 2 < n:
            x[i] -= l2[i] * x[i + 2]
    return x


def _fit_asymmetric_profile(raw_y, valid, lam=8.0, break_mask=None):
    """Fit a smooth 1D longitudinal street profile via asymmetric IRLS smoothing spline.

    Follows convex hill crests and relaxes curvature at surveyed junction nodes (`break_mask`) while
    passing cleanly beneath localised upward mounds and resisting downward potholes.
    """
    n = len(raw_y)
    if n < 3 or int(np.count_nonzero(valid)) < 2:
        return raw_y.astype(np.float64, copy=True)
    idx = np.nonzero(valid)[0]
    y = np.interp(np.arange(n, dtype=np.float64), idx.astype(np.float64), raw_y[idx].astype(np.float64))
    w = valid.astype(np.float64)
    for it in range(8):
        cur_lam = lam * 8.0 if it < 3 else lam
        d0 = w + 1e-6
        d1 = np.zeros(n, dtype=np.float64)
        d2 = np.zeros(n, dtype=np.float64)
        rhs = w * raw_y + 1e-6 * y
        for k in range(1, n - 1):
            lk = cur_lam * 0.005 if (break_mask is not None and break_mask[k]) else cur_lam
            d0[k - 1] += lk
            d0[k] += 4.0 * lk
            d0[k + 1] += lk
            d1[k - 1] -= 2.0 * lk
            d1[k] -= 2.0 * lk
            d2[k - 1] += lk
        eps1 = 0.05
        d0[:-1] += eps1
        d0[1:] += eps1
        d1[:-1] -= eps1
        y = _solve_pentadiagonal(d0, d1, d2, rhs)
        r = raw_y - y
        w = np.where(
            ~valid,
            0.0,
            np.where(
                r > 1.2,
                0.04 / np.maximum(r / 1.2, 1.0) ** 2,
                np.where(r < -2.5, 0.25 / np.maximum(np.abs(r) / 2.5, 1.0), 1.0),
            ),
        )
    return y


def _chain_ground_roads(network):
    """Deduplicate ground OSM roads (`roads` + `closed`, skipping bridges and tunnels) into smooth 1D chains."""
    dedup = {}
    for r in list(network.get("roads", ())) + list(network.get("closed", ())):
        if r.get("bridge") not in (None, "no") or r.get("tunnel") not in (None, "no"):
            continue
        way = str(r["id"]).split("/")[0]
        n0, n1 = r["nodes"][0], r["nodes"][1]
        if n0 <= n1:
            key, nodes, line = (way, n0, n1), (n0, n1), (r["line"][0], r["line"][1])
        else:
            key, nodes, line = (way, n1, n0), (n1, n0), (r["line"][1], r["line"][0])
        if key in dedup:
            if r["id"] not in dedup[key]["seen"]:
                dedup[key]["lanes"] += r.get("lanes", 1)
                dedup[key]["seen"].add(r["id"])
        else:
            dedup[key] = {
                "way": way,
                "nodes": nodes,
                "a": tuple(map(float, line[0])),
                "b": tuple(map(float, line[1])),
                "lanes": r.get("lanes", 1),
                "seen": {r["id"]},
            }
    segs = list(dedup.values())
    by_node = defaultdict(list)
    for idx, s in enumerate(segs):
        by_node[s["nodes"][0]].append(idx)
        by_node[s["nodes"][1]].append(idx)

    def seg_vec(s, from_node):
        p0, p1 = (s["a"], s["b"]) if s["nodes"][0] == from_node else (s["b"], s["a"])
        dx, dz = p1[0] - p0[0], p1[1] - p0[1]
        length = math.hypot(dx, dz) or 1.0
        return dx / length, dz / length

    used = [False] * len(segs)
    chains = []
    for i, s in enumerate(segs):
        if used[i]:
            continue
        used[i] = True
        pts = [s["a"], s["b"]]
        node_ids = [s["nodes"][0], s["nodes"][1]]
        fx, fz = seg_vec(s, s["nodes"][0])
        half_sum, count = half_width(s["lanes"]) + 5.0, 1

        def extend(end_node, vx, vz, prepend):
            nonlocal half_sum, count
            cur = end_node
            while True:
                best_idx, best_score = -1, 0.707
                for idx in by_node[cur]:
                    if used[idx]:
                        continue
                    cand = segs[idx]
                    ux, uz = seg_vec(cand, cur)
                    dot = vx * ux + vz * uz
                    bonus = 0.05 if cand["way"] == s["way"] else 0.0
                    if dot > best_score - bonus:
                        best_score = dot + bonus
                        best_idx = idx
                if best_idx < 0:
                    break
                used[best_idx] = True
                cand = segs[best_idx]
                forward = cand["nodes"][0] == cur
                next_pt = cand["b"] if forward else cand["a"]
                next_node = cand["nodes"][1] if forward else cand["nodes"][0]
                ux, uz = seg_vec(cand, cur)
                if prepend:
                    pts.insert(0, next_pt)
                    node_ids.insert(0, next_node)
                else:
                    pts.append(next_pt)
                    node_ids.append(next_node)
                half_sum += half_width(cand["lanes"]) + 5.0
                count += 1
                cur, vx, vz = next_node, ux, uz

        extend(s["nodes"][1], fx, fz, False)
        extend(s["nodes"][0], -fx, -fz, True)
        arr = np.asarray(pts, dtype=np.float64)
        run = np.concatenate([[0.0], np.cumsum(np.hypot(*np.diff(arr, axis=0).T))])
        if run[-1] < 10.0:
            continue
        junctions = [float(run[k]) for k, nid in enumerate(node_ids) if len(by_node[nid]) >= 3]
        chains.append((arr, run, junctions, half_sum / count))
    return chains


def _raster_kerb_wall(network, h):
    """Rasterise surveyed kerb polylines on the half-metre grid so parallel split-level roads never bleed."""
    tw = h[9]
    img = Image.new("1", (tw, tw), 0)
    draw = ImageDraw.Draw(img)
    for line in _filtered_kerb_lines(network):
        pts = [((p[0] - h[10]) / 5.0, (p[1] - h[11]) / 5.0) for p in line]
        if len(pts) >= 2:
            draw.line(pts, fill=1, width=2)
    return np.asarray(img, dtype=bool)


def _kerb_wall_crosses(wall, ax, az, bx, bz, h):
    tw = wall.shape[0]
    fx0, fz0 = (ax - h[10]) / 5.0, (az - h[11]) / 5.0
    fx1, fz1 = (bx - h[10]) / 5.0, (bz - h[11]) / 5.0
    steps = int(math.ceil(math.hypot(fx1 - fx0, fz1 - fz0)))
    if steps < 2:
        return False
    for s in range(1, steps):
        t = s / steps
        px = int(round(fx0 + (fx1 - fx0) * t))
        pz = int(round(fz0 + (fz1 - fz0) * t))
        if 0 <= px < tw and 0 <= pz < tw and wall[pz, px]:
            return True
    return False


def _smooth_lower_mounds(g, surf, eligible, open_higher_mask, *, trigger=2.5, skirt=0.5, max_cells=160, min_steep=3.0, bldg_mask=None):
    """Smoothly lower connected upward bumps exceeding `trigger` cells above `surf` using bounded harmonic interpolation.

    Never raises ground, never digs below `surf`, caps every open-ground adjacent step at `max(old_step + 0.5, 3.5)`
    cells/m (35% on previously gentle steps, +5 cm tolerance on already-steep steps), leaves shared square-seam
    edges (0 and gw-1) untouched, caps component area at `max_cells` and requires a steep side (`>= min_steep`
    cells/m) so smooth convex crests are preserved, and skips one-sided banks climbing into higher open terrain.
    """
    from collections import deque

    gh, gw = g.shape
    excess = np.where(eligible & np.isfinite(surf), g - surf, 0.0)
    above = excess > skirt
    # Leave shared square-seam border samples (0 and gw-1) untouched so neighbouring squares stay continuous.
    above[0, :] = False
    above[-1, :] = False
    above[:, 0] = False
    above[:, -1] = False
    vis = np.zeros((gh, gw), dtype=bool)
    out = g.copy()
    flattened = np.zeros((gh, gw), dtype=bool)
    ys, xs = np.nonzero(above & (excess >= trigger))
    for j0, i0 in zip(ys.tolist(), xs.tolist()):
        if vis[j0, i0]:
            continue
        q = deque([(j0, i0)])
        vis[j0, i0] = True
        comp = []
        while q:
            j, i = q.popleft()
            comp.append((j, i))
            for dj, di in ((-1, 0), (1, 0), (0, -1), (0, 1)):
                nj, ni = j + dj, i + di
                if 1 <= nj < gh - 1 and 1 <= ni < gw - 1 and above[nj, ni] and not vis[nj, ni]:
                    vis[nj, ni] = True
                    q.append((nj, ni))
        if len(comp) > max_cells:
            continue
        in_comp = set(comp)
        perim_total = 0
        perim_bank_high = 0
        perim_low = 0
        max_side_drop = 0.0
        dirichlet_count = 0
        for j, i in comp:
            gc = g[j, i]
            for dj, di in ((-1, 0), (1, 0), (0, -1), (0, 1)):
                nj, ni = j + dj, i + di
                if not (0 <= nj < gh and 0 <= ni < gw):
                    continue
                if eligible[nj, ni]:
                    max_side_drop = max(max_side_drop, float(gc - g[nj, ni]))
                if (nj, ni) in in_comp:
                    continue
                is_bldg = bldg_mask is not None and bool(bldg_mask[nj, ni])
                if not is_bldg:
                    dirichlet_count += 1
                perim_total += 1
                if eligible[nj, ni]:
                    if g[nj, ni] <= gc - 1.0:
                        perim_low += 1
                elif open_higher_mask[nj, ni] and g[nj, ni] >= gc - 2.0:
                    perim_bank_high += 1
        if perim_low < 2 or max_side_drop < min_steep or dirichlet_count < 2:
            continue
        if perim_total > 0 and (perim_bank_high / perim_total) > 0.35:
            continue
        # Discrete harmonic (Laplacian) interpolation inside `comp`:
        # - Open non-building boundary neighbours act as fixed Dirichlet values (`g[nj, ni]`), so a one-sided
        #   high shoulder or retaining wall grades smoothly instead of being undercut into a vertical cliff.
        # - Building neighbours act as zero-flux Neumann boundaries so an adjacent wall does not hold up a mound.
        u = {c: float(g[c[0], c[1]]) for c in comp}
        for _ in range(48):
            max_delta = 0.0
            for j, i in comp:
                total_nb = 0.0
                cnt_nb = 0
                for dj, di in ((-1, 0), (1, 0), (0, -1), (0, 1)):
                    nj, ni = j + dj, i + di
                    if not (0 <= nj < gh and 0 <= ni < gw):
                        continue
                    nb = (nj, ni)
                    if nb in u:
                        total_nb += u[nb]
                        cnt_nb += 1
                    elif bldg_mask is None or not bldg_mask[nj, ni]:
                        total_nb += float(g[nj, ni])
                        cnt_nb += 1
                if cnt_nb > 0:
                    avg = total_nb / cnt_nb
                    new_v = u[(j, i)] + 1.35 * (avg - u[(j, i)])
                    d = abs(new_v - u[(j, i)])
                    if d > max_delta:
                        max_delta = d
                    u[(j, i)] = new_v
            if max_delta < 1e-4:
                break
        # Strictly bounded candidate: never raises ground, never drops below the fitted street corridor `surf`
        # (no potholes), and never drops below the harmonic surface `u` (no rim cliffs or undercut banks).
        cand = {}
        max_drop = 0.0
        for j, i in comp:
            orig = float(g[j, i])
            val = min(orig, max(u[(j, i)], float(surf[j, i])))
            cand[(j, i)] = val
            if orig - val > max_drop:
                max_drop = orig - val
        if max_drop < 2.0:
            continue
        # Pre-commit step guard: never worsen any open-ground 1 m step beyond max(old_step + 0.5, 3.5).
        creates_cliff = False
        for j, i in comp:
            cv = cand[(j, i)]
            orig = float(g[j, i])
            for dj, di in ((-1, 0), (1, 0), (0, -1), (0, 1)):
                nj, ni = j + dj, i + di
                if not (0 <= nj < gh and 0 <= ni < gw):
                    continue
                if bldg_mask is not None and bldg_mask[nj, ni]:
                    continue
                nv = cand.get((nj, ni), float(g[nj, ni]))
                old_step = abs(orig - float(g[nj, ni]))
                new_step = abs(cv - nv)
                if new_step > max(old_step + 0.5, 3.5):
                    creates_cliff = True
                    break
            if creates_cliff:
                break
        if creates_cliff:
            continue
        for j, i in comp:
            out[j, i] = cand[(j, i)]
            if g[j, i] - cand[(j, i)] >= 2.0:
                flattened[j, i] = True
    return out, flattened


def street_mounds(sq, src, network, stats):
    """Flatten lidar mounds on surveyed carriageways and sidewalks, and reclassify steep off-corridor bank paving (#1115).

    1. Carriageways: fits a 1D asymmetric smoothing spline along every ground OSM road chain (skipping bridges/tunnels,
       relaxing curvature at degree >= 3 intersections, clamping cross-slope <= 18% between surveyed kerbs) and smoothly
       lowers carriageway DEM bumps > 25 cm above that surface — never raising ground and never cutting a rim step.
    2. Sidewalks: within the 3.0 m surveyed sidewalk strip behind kerbs (excluding STEPS, including leafy GRASS mounds
       where NAIP NIR saw tree leaves), caps upward bumps against the smooth kerb-to-frontage grade and restores
       flattened leafy sidewalk samples to PAVEMENT.
    3. Bank overlaps: steep (> 35%) un-walked off-corridor PAVEMENT climbing into higher off-street terrain is
       reclassified to GRASS/ROCK instead of cutting retaining cliffs.
    """
    h = sq.h
    gh, gw = sq.ground.shape
    tw = h[9]
    if gh < 3 or gw < 3 or tw < 4:
        return
    g = sq.ground.astype(np.float64)
    cls_g = sq.cls[::2, ::2]
    top_g = sq.top[::2, ::2]
    # Align 1 m ground grid (gh x gw) with 0.5 m class grid (tw x tw)
    ch, cw = min(gh, cls_g.shape[0]), min(gw, cls_g.shape[1])
    sort_g = np.full((gh, gw), 6, dtype=np.uint8)
    raw_g = np.full((gh, gw), 6, dtype=np.uint8)
    bldg_g = np.zeros((gh, gw), dtype=bool)
    sort_g[:ch, :cw] = cls_g[:ch, :cw] & 7
    raw_g[:ch, :cw] = cls_g[:ch, :cw]
    bldg_g[:ch, :cw] = (top_g[:ch, :cw] > sq.ground[:ch, :cw] + 18) & ((cls_g[:ch, :cw] & 8) == 0)
    # Exclude surveyed building footprints directly when available
    if getattr(sq, "rows", None):
        bldg_px = np.zeros((tw, tw), dtype=bool)
        for row in sq.rows:
            part = sq.window(sq.polygon(row))
            if part:
                w_sl, m_arr = part
                bldg_px[w_sl] |= m_arr
        bldg_g[:ch, :cw] |= bldg_px[::2, ::2][:ch, :cw]
    steps_g = (sort_g == 1) & ((raw_g & STEPS) != 0)
    water_g = (sort_g == 5) | (sq.ground <= -20)
    open_ground_g = ~bldg_g & ~water_g & ~steps_g

    kerb_wall = _raster_kerb_wall(network, h)
    # Also exclude samples within 12 m of OSM bridge segments (roads, closed carriageways, and pedestrian bridges,
    # with rounded 12 m endpoint caps) so bridge abutments stay untouched.
    bridge_img = Image.new("1", (tw, tw), 0)
    bdraw = ImageDraw.Draw(bridge_img)
    for r in list(network.get("roads", ())) + list(network.get("closed", ())) + list(network.get("pavements", ())):
        if r.get("bridge") not in (None, "no"):
            pts = [((p[0] - h[10]) / 5.0, (p[1] - h[11]) / 5.0) for p in r["line"]]
            if len(pts) >= 2:
                bdraw.line(pts, fill=1, width=48)  # 12 m radius on 0.5 m pixels
                for px, pz in pts:
                    bdraw.ellipse((px - 24, pz - 24, px + 24, pz + 24), fill=1)
    near_bridge_g = np.zeros((gh, gw), dtype=bool)
    near_bridge_g[:ch, :cw] = np.asarray(bridge_img, dtype=bool)[::2, ::2][:ch, :cw]

    # ── 1. Carriageways: 1D longitudinal profile along every ground OSM road chain.
    road_surf = np.full((gh, gw), np.nan, dtype=np.float64)
    road_dist = np.full((gh, gw), 1e9, dtype=np.float64)
    road_corridor_px = Image.new("1", (tw, tw), 0)
    rc_draw = ImageDraw.Draw(road_corridor_px)
    max_cross = 0.18
    station = 10.0  # 1 m in 10 cm cells

    for pts, run, junctions, half_w in _chain_ground_roads(network):
        rc_draw.line([((p[0] - h[10]) / 5.0, (p[1] - h[11]) / 5.0) for p in pts], fill=1, width=max(2, round(2 * (half_w + 15.0) / 5.0)))
        total = float(run[-1])
        t_vals = np.arange(0.0, total + 1e-6, station)
        if len(t_vals) < 2:
            continue
        sx = np.interp(t_vals, run, pts[:, 0])
        sz = np.interp(t_vals, run, pts[:, 1])
        in_sq = (sx >= h[6] - 50) & (sx <= h[6] + (gw - 1) * h[4] + 50) & (sz >= h[7] - 50) & (sz <= h[7] + (gh - 1) * h[4] + 50)
        if not in_sq.any():
            continue
        m = len(t_vals)
        raw_y = np.zeros(m, dtype=np.float64)
        valid = np.zeros(m, dtype=bool)
        cross_raw = np.zeros(m, dtype=np.float64)
        cross_valid = np.zeros(m, dtype=bool)
        break_mask = np.zeros(m, dtype=bool)
        for jrun in junctions:
            ji = int(round(jrun / station))
            break_mask[max(0, ji - 2) : min(m, ji + 3)] = True

        # Tangents & normals per station
        tx = np.gradient(sx)
        tz = np.gradient(sz)
        tl = np.maximum(np.hypot(tx, tz), 1e-6)
        nx_arr, nz_arr = -tz / tl, tx / tl

        for j in range(m):
            if not in_sq[j]:
                continue
            px, pz, nx, nz = float(sx[j]), float(sz[j]), float(nx_arr[j]), float(nz_arr[j])
            samples = []
            ci0 = int(round((px - h[6]) / h[4]))
            cj0 = int(round((pz - h[7]) / h[4]))
            center_g = float(g[cj0, ci0]) if (0 <= ci0 < gw and 0 <= cj0 < gh and sort_g[cj0, ci0] == 0 and open_ground_g[cj0, ci0]) else None
            for sign in (-1.0, 1.0):
                prev_g = center_g
                u = 0.0 if sign < 0 else 10.0
                while u <= half_w:
                    su = sign * u
                    wx, wz = px + nx * su, pz + nz * su
                    if u > 0 and _kerb_wall_crosses(kerb_wall, px, pz, wx, wz, h):
                        break
                    gi = int(round((wx - h[6]) / h[4]))
                    gj = int(round((wz - h[7]) / h[4]))
                    if not (0 <= gi < gw and 0 <= gj < gh):
                        u += 10.0
                        continue
                    if sort_g[gj, gi] != 0 or not open_ground_g[gj, gi]:
                        break
                    gv = float(g[gj, gi])
                    if prev_g is not None and u > 20.0 and abs(gv - prev_g) > 6.0:
                        break
                    prev_g = gv
                    samples.append((su, gv))
                    u += 10.0
            if len(samples) < 2:
                continue
            slopes = [
                (samples[q][1] - samples[p][1]) / (samples[q][0] - samples[p][0])
                for p in range(len(samples))
                for q in range(p + 1, len(samples))
                if abs(samples[q][0] - samples[p][0]) >= 20.0
            ]
            cs = 0.0
            if len(slopes) >= 2:
                cs = float(np.clip(np.median(slopes), -max_cross, max_cross))
                cross_raw[j] = cs
                cross_valid[j] = True
            raw_y[j] = float(np.median([yv - cs * u_val for u_val, yv in samples]))
            valid[j] = True

        if int(np.count_nonzero(valid)) < 2:
            continue
        fit_y = _fit_asymmetric_profile(raw_y, valid, lam=8.0, break_mask=break_mask)
        fit_c = np.zeros(m, dtype=np.float64)
        for j in range(m):
            win = cross_raw[max(0, j - 12) : min(m, j + 13)][cross_valid[max(0, j - 12) : min(m, j + 13)]]
            if len(win):
                fit_c[j] = float(np.median(win))

        proj_reach = half_w + 15.0
        for k_seg in range(len(pts) - 1):
            ax, az = float(pts[k_seg, 0]), float(pts[k_seg, 1])
            bx, bz = float(pts[k_seg + 1, 0]), float(pts[k_seg + 1, 1])
            seg_len = math.hypot(bx - ax, bz - az)
            if seg_len < 1e-4:
                continue
            dx, dz = bx - ax, bz - az
            nx, nz = -dz / seg_len, dx / seg_len
            i0 = max(0, int(math.floor((min(ax, bx) - proj_reach - h[6]) / h[4])))
            i1 = min(gw - 1, int(math.ceil((max(ax, bx) + proj_reach - h[6]) / h[4])))
            j0 = max(0, int(math.floor((min(az, bz) - proj_reach - h[7]) / h[4])))
            j1 = min(gh - 1, int(math.ceil((max(az, bz) + proj_reach - h[7]) / h[4])))
            if i0 > i1 or j0 > j1:
                continue
            for gj in range(j0, j1 + 1):
                wz = h[7] + gj * h[4]
                for gi in range(i0, i1 + 1):
                    if sort_g[gj, gi] != 0 or not open_ground_g[gj, gi] or near_bridge_g[gj, gi]:
                        continue
                    wx = h[6] + gi * h[4]
                    f = max(0.0, min(1.0, ((wx - ax) * dx + (wz - az) * dz) / (seg_len * seg_len)))
                    cx, cz = ax + dx * f, az + dz * f
                    dist = math.hypot(wx - cx, wz - cz)
                    if dist > proj_reach or dist >= road_dist[gj, gi]:
                        continue
                    if dist > 5.0 and _kerb_wall_crosses(kerb_wall, cx, cz, wx, wz, h):
                        continue
                    st = float(run[k_seg]) + f * seg_len
                    u_lat = (wx - cx) * nx + (wz - cz) * nz
                    y_hat = float(np.interp(st, t_vals, fit_y) + np.interp(st, t_vals, fit_c) * u_lat)
                    road_dist[gj, gi] = dist
                    road_surf[gj, gi] = y_hat

    road_elig = (sort_g == 0) & open_ground_g & ~near_bridge_g & np.isfinite(road_surf)
    open_non_bldg = ~bldg_g & ~water_g
    g_after_road, road_flat = _smooth_lower_mounds(
        g, road_surf, road_elig, open_non_bldg & ~road_elig, trigger=2.5, skirt=0.5, bldg_mask=bldg_g
    )
    stats["roadMoundSamplesFlattened"] = int(road_flat.sum())

    # ── 2. Sidewalks: cap upward bumps inside the 3.0 m surveyed sidewalk strip behind kerbs (including leafy GRASS).
    sw_surf = np.full((gh, gw), np.nan, dtype=np.float64)
    sw_dist = np.full((gh, gw), 1e9, dtype=np.float64)
    sw_strip_px = Image.new("1", (tw, tw), 0)
    sw_draw = ImageDraw.Draw(sw_strip_px)
    sw_max_reach = 30.0  # 3.0 m behind kerb

    for line in _filtered_kerb_lines(network):
        if len(line) < 2:
            continue
        sw_draw.line([((p[0] - h[10]) / 5.0, (p[1] - h[11]) / 5.0) for p in line], fill=1, width=13)
        pts = np.asarray(line, dtype=np.float64)
        run = np.concatenate([[0.0], np.cumsum(np.hypot(*np.diff(pts, axis=0).T))])
        total = float(run[-1])
        if total < 15.0:
            continue
        t_vals = np.arange(0.0, total + 1e-6, station)
        if len(t_vals) < 2:
            continue
        sx = np.interp(t_vals, run, pts[:, 0])
        sz = np.interp(t_vals, run, pts[:, 1])
        in_sq = (sx >= h[6] - 30) & (sx <= h[6] + (gw - 1) * h[4] + 30) & (sz >= h[7] - 30) & (sz <= h[7] + (gh - 1) * h[4] + 30)
        if not in_sq.any():
            continue
        tx = np.gradient(sx)
        tz = np.gradient(sz)
        tl = np.maximum(np.hypot(tx, tz), 1e-6)
        nx_arr, nz_arr = -tz / tl, tx / tl
        # Orient kerb normal toward the non-road (sidewalk) side using the square's own ROAD mask.
        left_road, right_road = 0, 0
        for j in range(0, len(t_vals), max(1, len(t_vals) // 16)):
            for side_sign, counter in ((1.0, 0), (-1.0, 1)):
                gi = int(round((sx[j] + nx_arr[j] * side_sign * 10.0 - h[6]) / h[4]))
                gj = int(round((sz[j] + nz_arr[j] * side_sign * 10.0 - h[7]) / h[4]))
                if 0 <= gi < gw and 0 <= gj < gh and sort_g[gj, gi] == 0:
                    if counter == 0:
                        left_road += 1
                    else:
                        right_road += 1
        if left_road > right_road:
            nx_arr, nz_arr = -nx_arr, -nz_arr

        m = len(t_vals)
        raw_y = np.zeros(m, dtype=np.float64)
        valid = np.zeros(m, dtype=bool)
        for j in range(m):
            if not in_sq[j]:
                continue
            vals = []
            for d in (5.0, 10.0, 15.0, 20.0):
                gi = int(round((sx[j] + nx_arr[j] * d - h[6]) / h[4]))
                gj = int(round((sz[j] + nz_arr[j] * d - h[7]) / h[4]))
                if 0 <= gi < gw and 0 <= gj < gh and open_ground_g[gj, gi] and sort_g[gj, gi] in (1, 2):
                    vals.append(float(g_after_road[gj, gi]))
            if not vals:
                gi = int(round((sx[j] - nx_arr[j] * 10.0 - h[6]) / h[4]))
                gj = int(round((sz[j] - nz_arr[j] * 10.0 - h[7]) / h[4]))
                if 0 <= gi < gw and 0 <= gj < gh and open_ground_g[gj, gi] and sort_g[gj, gi] == 0:
                    vals.append(float(g_after_road[gj, gi]) + 1.5)
            if vals:
                raw_y[j] = float(np.percentile(vals, 30))
                valid[j] = True
        if int(np.count_nonzero(valid)) < 2:
            continue
        fit_y = _fit_asymmetric_profile(raw_y, valid, lam=8.0)

        for k_seg in range(len(pts) - 1):
            ax, az = float(pts[k_seg, 0]), float(pts[k_seg, 1])
            bx, bz = float(pts[k_seg + 1, 0]), float(pts[k_seg + 1, 1])
            seg_len = math.hypot(bx - ax, bz - az)
            if seg_len < 1e-4:
                continue
            dx, dz = bx - ax, bz - az
            nx, nz = -dz / seg_len, dx / seg_len
            if left_road > right_road:
                nx, nz = -nx, -nz
            i0 = max(0, int(math.floor((min(ax, bx) - sw_max_reach - h[6]) / h[4])))
            i1 = min(gw - 1, int(math.ceil((max(ax, bx) + sw_max_reach - h[6]) / h[4])))
            j0 = max(0, int(math.floor((min(az, bz) - sw_max_reach - h[7]) / h[4])))
            j1 = min(gh - 1, int(math.ceil((max(az, bz) + sw_max_reach - h[7]) / h[4])))
            for gj in range(j0, j1 + 1):
                wz = h[7] + gj * h[4]
                for gi in range(i0, i1 + 1):
                    if not open_ground_g[gj, gi] or near_bridge_g[gj, gi] or sort_g[gj, gi] not in (1, 2):
                        continue
                    wx = h[6] + gi * h[4]
                    f = ((wx - ax) * dx + (wz - az) * dz) / (seg_len * seg_len)
                    if f < -0.05 or f > 1.05:
                        continue
                    fc = max(0.0, min(1.0, f))
                    rx, rz = wx - (ax + dx * fc), wz - (az + dz * fc)
                    signed = rx * nx + rz * nz
                    if signed < -1.0 or signed > sw_max_reach:
                        continue
                    dist = math.hypot(rx, rz)
                    if dist >= sw_dist[gj, gi]:
                        continue
                    st = float(run[k_seg]) + fc * seg_len
                    # Allow realistic 15% sidewalk frontage slope (up to 45 cm over 3 m) without flagging ramps.
                    sw_dist[gj, gi] = dist
                    sw_surf[gj, gi] = float(np.interp(st, t_vals, fit_y)) + 0.12 * max(0.0, signed - 10.0)

    # ── 2b. Mapped OSM sidewalks without a surveyed kerb: fill `sw_surf` only where no kerb fit applies.
    kerb_covered = np.isfinite(sw_surf)
    osm_sw_half = 18.0  # 1.8 m half-width along surveyed OSM sidewalk centrelines
    osm_sw_dist = np.full((gh, gw), 1e9, dtype=np.float64)
    for edge in network.get("pavements", ()):
        if edge.get("kind") not in ("sidewalk", "pedestrian"):
            continue
        if edge.get("bridge") not in (None, "no") or edge.get("tunnel") not in (None, "no"):
            continue
        pts = np.asarray(edge.get("line", ()), dtype=np.float64)
        if len(pts) < 2:
            continue
        diffs = np.diff(pts, axis=0)
        lens = np.hypot(diffs[:, 0], diffs[:, 1])
        keep_seg = lens > 1e-4
        if not keep_seg.any():
            continue
        run = np.concatenate(([0.0], np.cumsum(lens)))
        total = float(run[-1])
        if total < 15.0:
            continue
        t_vals = np.arange(0.0, total + 1e-6, station)
        m = len(t_vals)
        if m < 2:
            continue
        raw_y = np.zeros(m, dtype=np.float64)
        valid = np.zeros(m, dtype=bool)
        for j, s in enumerate(t_vals):
            idx = int(np.searchsorted(run, s, side="right")) - 1
            idx = max(0, min(len(pts) - 2, idx))
            seg_len = float(lens[idx])
            if seg_len < 1e-4:
                continue
            f = max(0.0, min(1.0, (s - run[idx]) / seg_len))
            px = pts[idx, 0] + diffs[idx, 0] * f
            pz = pts[idx, 1] + diffs[idx, 1] * f
            nx, nz = -diffs[idx, 1] / seg_len, diffs[idx, 0] / seg_len
            vals = []
            for d in (-10.0, -5.0, 0.0, 5.0, 10.0):
                gi = int(round((px + nx * d - h[6]) / h[4]))
                gj = int(round((pz + nz * d - h[7]) / h[4]))
                if 0 <= gi < gw and 0 <= gj < gh and open_ground_g[gj, gi] and not near_bridge_g[gj, gi]:
                    if sort_g[gj, gi] == 1 or (sort_g[gj, gi] == 2 and (raw_g[gj, gi] & 8)):
                        vals.append(float(g_after_road[gj, gi]))
            if not vals:
                continue
            raw_y[j] = float(np.quantile(vals, 0.30))
            valid[j] = True
        if int(valid.sum()) < 2:
            continue
        fit_y = _fit_asymmetric_profile(raw_y, valid, lam=8.0)
        for k_seg in range(len(pts) - 1):
            seg_len = float(lens[k_seg])
            if seg_len < 1e-4:
                continue
            ax, az = float(pts[k_seg, 0]), float(pts[k_seg, 1])
            dx, dz = float(diffs[k_seg, 0]), float(diffs[k_seg, 1])
            gi_lo = max(0, int(math.floor((min(ax, ax + dx) - osm_sw_half - h[6]) / h[4])))
            gi_hi = min(gw - 1, int(math.ceil((max(ax, ax + dx) + osm_sw_half - h[6]) / h[4])))
            gj_lo = max(0, int(math.floor((min(az, az + dz) - osm_sw_half - h[7]) / h[4])))
            gj_hi = min(gh - 1, int(math.ceil((max(az, az + dz) + osm_sw_half - h[7]) / h[4])))
            for gj in range(gj_lo, gj_hi + 1):
                wz = h[7] + gj * h[4]
                for gi in range(gi_lo, gi_hi + 1):
                    if kerb_covered[gj, gi] or not open_ground_g[gj, gi] or near_bridge_g[gj, gi]:
                        continue
                    if not (sort_g[gj, gi] == 1 or sort_g[gj, gi] == 2):
                        continue
                    wx = h[6] + gi * h[4]
                    f = ((wx - ax) * dx + (wz - az) * dz) / (seg_len * seg_len)
                    if f < -0.05 or f > 1.05:
                        continue
                    fc = max(0.0, min(1.0, f))
                    dist = math.hypot(wx - (ax + dx * fc), wz - (az + dz * fc))
                    if dist > osm_sw_half or dist >= osm_sw_dist[gj, gi]:
                        continue
                    st = float(run[k_seg]) + fc * seg_len
                    osm_sw_dist[gj, gi] = dist
                    sw_dist[gj, gi] = min(sw_dist[gj, gi], dist)
                    sw_surf[gj, gi] = float(np.interp(st, t_vals, fit_y))

    sw_elig = open_ground_g & ~near_bridge_g & np.isfinite(sw_surf) & ((sort_g == 1) | ((sort_g == 2) & (((raw_g & 8) != 0) | (sw_dist <= 25.0))))
    g_final, sw_flat = _smooth_lower_mounds(
        g_after_road, sw_surf, sw_elig, open_non_bldg & ~sw_elig & ~road_elig, trigger=2.5, skirt=0.5, bldg_mask=bldg_g
    )
    stats["sidewalkMoundSamplesFlattened"] = int(sw_flat.sum())

    flattened = road_flat | sw_flat
    sq.flattened_mounds = flattened
    sq.flattened_delta = np.maximum(0.0, g - g_final)
    if flattened.any():
        sq.ground[:] = np.rint(g_final).astype(np.int16)
        sq.g2 = np.repeat(np.repeat(sq.ground[:-1, :-1], 2, 0), 2, 1)
        # Leafy sidewalk mounds (GRASS under tree NIR) flattened on the surveyed sidewalk strip become PAVEMENT again.
        sw_flat_px = np.repeat(np.repeat(sw_flat[:-1, :-1], 2, 0), 2, 1)[:tw, :tw]
        restore_sw = sw_flat_px & ((sq.cls & 7) == 2)
        sq.cls[restore_sw] = (sq.cls[restore_sw] & 248) | 1
        stats["leafySidewalkMoundsRestored"] = int(restore_sw.sum())

    # ── 3. Bank overlaps (lots == 0 climbing hillsides): reclassify steep un-walked off-corridor PAVEMENT to GRASS/ROCK.
    # Also exclude elevated footbridges over motorways (even if untagged in OSM) from painting ground `walked_px` (#1824).
    mw_segs = [
        (r["line"][i], r["line"][i + 1])
        for r in list(network.get("roads", ())) + list(network.get("closed", ()))
        if _is_ground_way(r) and r.get("highway") in MOTORWAY_HW
        for i in range(len(r.get("line", ())) - 1)
    ]

    def _crosses_mw(line_pts):
        if not mw_segs:
            return False

        def ccw(p, q, r):
            return (r[1] - p[1]) * (q[0] - p[0]) > (q[1] - p[1]) * (r[0] - p[0])

        for a, b in zip(line_pts, line_pts[1:]):
            for c, d in mw_segs:
                if ccw(a, c, d) != ccw(b, c, d) and ccw(a, b, c) != ccw(a, b, d):
                    return True
        return False

    walked_px = Image.new("1", (tw, tw), 0)
    wdraw = ImageDraw.Draw(walked_px)
    for edge in network.get("pavements", ()):
        if edge.get("kind") in ("sidewalk", "pedestrian", "steps", "footway", "path", "cycleway"):
            if not _is_ground_way(edge):
                continue
            raw_line = edge.get("line", ())
            if len(raw_line) >= 2 and edge.get("kind") in ("footway", "path") and _crosses_mw(raw_line):
                continue
            pts = [((p[0] - h[10]) / 5.0, (p[1] - h[11]) / 5.0) for p in raw_line]
            if len(pts) >= 2:
                wdraw.line(pts, fill=1, width=7)
    walked_arr = np.asarray(walked_px, dtype=bool)
    paper_px = getattr(sq, "alongside", np.zeros((tw, tw), dtype=bool))
    corridor_px = grow(
        np.asarray(road_corridor_px, dtype=bool)
        | np.asarray(sw_strip_px, dtype=bool)
        | walked_arr,
        8,
    ) | paper_px
    gy_s, gx_s = np.gradient(sq.ground.astype(np.float32) / 10.0)
    slope_1m = np.hypot(gx_s, gy_s)
    slope_px = np.repeat(np.repeat(slope_1m[:-1, :-1], 2, 0), 2, 1)[:tw, :tw]
    # Off-corridor un-walked PAVEMENT (not STEPS, not ROAD, not under a building) climbing > 40% into a hillside bank,
    # PLUS steep (> 25%) off-grade embankment PAVEMENT separated in elevation from every nearby road (#1824).
    open_px = (sq.top == -32768) | ((sq.cls & 8) != 0)
    off_pave = ((sq.cls & 7) == 1) & ((sq.cls & STEPS) == 0) & open_px & ~corridor_px & (slope_px > 0.40)
    grade_masks = None
    if hasattr(sq, "reach_grade_ok") and hasattr(sq, "sidewalk_grade_ok"):
        reach_grade_ok = sq.reach_grade_ok
        sw_grade_ok = sq.sidewalk_grade_ok
        near_mw_px = getattr(sq, "near_motorway", np.zeros((tw, tw), dtype=bool))
    else:
        grade_masks = _road_grade_masks(sq, network)
        if grade_masks is not None:
            reach_grade_ok = grade_masks["reach_ok"]
            sw_grade_ok = grade_masks["sw_ok"]
            near_mw_px = grade_masks["near_mw"]
        else:
            reach_grade_ok = np.ones((tw, tw), dtype=bool)
            sw_grade_ok = np.ones((tw, tw), dtype=bool)
            near_mw_px = np.zeros((tw, tw), dtype=bool)
    grade_bank_pave = (
        ((sq.cls & 7) == 1)
        & ((sq.cls & STEPS) == 0)
        & open_px
        & near_mw_px
        & ~paper_px
        & ~walked_arr
        & ~reach_grade_ok
        & ~sw_grade_ok
        & (slope_px > 0.25)
    )
    off_pave = off_pave | grade_bank_pave
    if off_pave.any():
        # Reclassify to GRASS (2) where aerial NAIP NIR is leafy or beside grass, else ROCK (7) for bare steep bluffs.
        leafy_bank = grow((sq.cls & 7) == 2, 4) | ((sq.cls & 8) != 0)
        if near_mw_px.any():
            leafy_bank |= near_mw_px & (slope_px <= 0.75) & grow((sq.cls & 7) == 2, 10)
        if src is not None and "naip.png" in src.namelist() and "naip-nir.png" in src.namelist():
            with src.open("naip.png") as f:
                red = np.asarray(Image.open(f).convert("RGB"))[:, :, 0].astype(np.float32)
            with src.open("naip-nir.png") as f:
                nir = np.asarray(Image.open(f).convert("RGB"))[:, :, 0].astype(np.float32)
            m_off = (red.shape[0] - tw) // 2
            red, nir = red[m_off : m_off + tw, m_off : m_off + tw], nir[m_off : m_off + tw, m_off : m_off + tw]
            leafy_bank |= ((nir - red) / (nir + red + 1.0)) > 0.08
        to_grass = off_pave & leafy_bank
        to_rock = off_pave & ~leafy_bank
        sq.cls[to_grass] = (sq.cls[to_grass] & 248) | 2
        sq.cls[to_rock] = (sq.cls[to_rock] & 248) | 7
        stats["bankPavingReclassified"] = int(off_pave.sum())
    else:
        stats["bankPavingReclassified"] = 0


def inland_water(sq, detail, stats):
    """Stamp retained OSM inland water polygons (park ponds, lagoons, fountains) onto the surface class grid
    so elevated water bodies are rendered as reflective WATER rather than concrete YARD (#60)."""
    records = square_water(detail.get("square"), detail)
    if not records:
        return
    sample = np.arange(sq.h[9]) * sq.h[8]
    inside = water_mask(records, sq.h[10] + sample, sq.h[11] + sample)
    ground = sq.cls & 7
    # Aerial classification calls much of McBean Pond pavement. Keep roads and the mapped island.
    paint = inside & (ground != 0) & (ground != 5)
    sq.cls[paint] = (sq.cls[paint] & 248) | 5
    stats["inlandWaterSamples"] += int(paint.sum())
    # The renderer's water stands on the 1 m ground, and the DEM under a pond is a TIN across it: contours and a
    # triangle in the reflection. A surveyed body is one level, out to every sample a water cell's height is
    # interpolated from (core bay.rs `ground_height`), so the bank rises from the waterline and not inside the water.
    # A path or bridge sample (road in the 50 cm cells round it) keeps its own height, and islands stay dry.
    records = [r for r in records if level_of(r) is not None]
    if not records:
        return
    n = sq.h[5]
    corners = lambda cells: np.pad(cells, ((1, 0), (1, 0)))[: 2 * n, : 2 * n].reshape(-1, 2, n, 2).any(axis=(1, 3))
    sized = lambda cells: np.pad(cells, ((0, 2 * n - cells.shape[0]), (0, 2 * n - cells.shape[1])))
    keep = corners(sized((sq.cls & 7) == 0))
    wet = (sq.cls & 7) == 5

    def reach(record):
        # Cells 2i and 2i+1 lie between samples i and i+1.
        pairs = sized(water_mask([record], sq.h[10] + sample, sq.h[11] + sample) & wet).reshape(n, 2, n, 2).any(axis=(1, 3))
        pairs[1:] |= pairs[:-1].copy()
        pairs[:, 1:] |= pairs[:, :-1].copy()
        return pairs
    ground = sq.h[6] + np.arange(n) * sq.h[4], sq.h[7] + np.arange(n) * sq.h[4]
    moved = levelled(records, *ground, sq.ground, lambda m: round((m - 1.0) * 10), keep, reach)
    stats["levelledWaterSamples"] += moved
    if moved and hasattr(sq, "g2"):
        sq.g2 = np.repeat(np.repeat(sq.ground[:-1, :-1], 2, 0), 2, 1)


TRUNK_PALM = 1 << 16  # species bit: palm tree (0 = broadleaf/untagged, core bay.rs `TRUNK_PALM`)
TRUNK_SPECIES_KNOWN = 1 << 17  # DataSF/OSM species matched; suppresses legacy fallback on confirmed broadleaf
TRUNK_PALM_FAN = 1 << 18  # fan palm (Washingtonia / Trachycarpus) vs feather/date palm
# At full resolution buildings use outlines. Bit 16 paired with CANOPY
# marks a tree sample written by plant(). Coarse tiles rebuild this byte.
PLANTED_CROWN = CANOPY | BUILT
TRUNK_PLANTED = 1 << 22  # authored by plant(), never inferred by an inventory match


# Species bits 19..21 share the existing BAY1 trunk word with the two palm flags.
# Presets are (form bits, height in metres, crown radius in metres, stem radius in cells).
SHRUB_TINT = 16 + 7 * 10 + 5  # engine palette, leaf green hue 7, tone 5
PLANTS = {
    "broadleaf": (0, 6.5, 2.5, 1),
    "plane": (1 << 19, 9, 3.6, 2),
    "ficus": (2 << 19, 8, 4, 2),
    "gum": (3 << 19, 17, 4.5, 3),
    "cypress": (4 << 19, 12, 5.8, 3),
    "fan": (TRUNK_PALM | TRUNK_PALM_FAN, 14, 2.6, 1),
    "feather": (TRUNK_PALM, 11, 3.8, 2),
    "shrub": (0, 1.3, 1.4, 0),
}


def tree_form(species):
    palm = palm_kind(species)
    if palm:
        return palm
    name = (species or "").strip().lower()
    if "monterey cypress" in name or name.startswith(("cupressus macrocarpa", "hesperocyparis macrocarpa")):
        return "cypress"
    genus = name.partition(" ")[0]
    return {"platanus": "plane", "ficus": "ficus", "eucalyptus": "gum"}.get(genus, "broadleaf")


def planting_obstacles(sq):
    ground = sq.g2 if hasattr(sq, "g2") else np.repeat(np.repeat(sq.ground[:-1, :-1], 2, 0), 2, 1)
    buildings = (sq.top > ground + 18) & ((sq.cls & 8) == 0)
    for row in getattr(sq, "rows", ()):
        part = sq.window(sq.polygon(row))
        if part:
            window, mask = part
            buildings[window] |= mask
    return buildings


def _plant_patch(samples, root):
    """Only write the four-connected patch containing the root."""
    if root not in samples:
        return []
    patch = [root]
    seen = {root}
    for i, j in patch:
        for point in ((i-1, j), (i+1, j), (i, j-1), (i, j+1)):
            if point in samples and point not in seen:
                seen.add(point)
                patch.append(point)
    return patch


def plant(sq, x, z, form="broadleaf", *, height_m=None, radius_m=None, buildings=None):
    """Plant at world cell (x,z) on a full-resolution Square. Return False without changing the square if the plant cannot take root.
    Call after trees(), before Square.write(). Pass a precomputed building mask for batches.
    The half-metre samples bound the foliage. Rust grows the actual tree at every detail level.
    """
    bits, height, radius, stem = PLANTS[form]
    tall = round(10 * (height if height_m is None else height_m))
    reach = round(10 * (radius if radius_m is None else radius_m))
    if not (10 <= reach <= 64 and (5 <= tall < 28 if not stem else 40 <= tall <= 300)):
        raise ValueError("radius must be 1–6.4 m, height 0.5–2.7 m for shrubs or 4–30 m for trees")
    h = sq.h
    # Neighbouring squares carry duplicate samples in their margins.
    if not (h[1] <= x < h[1] + h[3] and h[2] <= z < h[2] + h[3]):
        return False
    i, j = (x - h[10]) // 5, (z - h[11]) // 5
    if not (0 <= i < h[9] and 0 <= j < h[9]):
        return False
    if buildings is None:
        buildings = planting_obstacles(sq)
    surface = int(sq.cls[j, i])
    if buildings[j, i] or (surface & 7) in (0, 5) or (surface & PLANTED_CROWN) == BUILT or (surface & 7 == 1 and surface & STEPS):
        return False
    base = metre_ground(sq.ground, x - h[6], z - h[7])
    if base is None or base <= -20:
        return False
    r = reach // 5
    samples = {}
    for v in range(max(0, j-r), min(h[9], j+r+1)):
        for u in range(max(0, i-r), min(h[9], i+r+1)):
            d2 = ((u-i)**2 + (v-j)**2) * 25
            if d2 > reach**2 or buildings[v, u]:
                continue
            cx, cz = h[10] + 5*u + 2, h[11] + 5*v + 2
            if not (h[1] <= cx < h[1] + h[3] and h[2] <= cz < h[2] + h[3]):
                continue
            if stem:
                # A shorter tree can share the taller tree's survey envelope.
                top = base + round(tall * (1 - 0.24 * d2 / reach**2))
            else:
                cls = int(sq.cls[v, u])
                if cls & 7 in (0, 5) or cls & (16 | STEPS):
                    continue
                grade = metre_ground(sq.ground, cx - h[6], cz - h[7])
                if grade is None or grade <= -20:
                    continue
                top = grade + tall
                if top <= sq.top[v, u]:
                    continue
            samples[u, v] = top
    patch = _plant_patch(samples, (i, j))
    # clean_canopy discards isolated street or tall returns of six samples
    # or fewer. Yard returns do not join the street component.
    if not patch:
        return False
    if bits & TRUNK_PALM:
        # A palm needs one nearby sample that survives cleanup, no more
        # than 4.5 m below its peak. A taller survey spike may disappear.
        if not any(
            abs(u-i) <= 3 and abs(v-j) <= 3 and sq.cls[v, u] & 7 in (0, 1, 2, 6)
            and samples[u, v] >= base + tall - 45
            and (samples[u, v] > sq.top[v, u] or sq.cls[v, u] & PLANTED_CROWN == PLANTED_CROWN)
            for u, v in patch
        ):
            return False
    else:
        # A tall tree needs a cluster around its leader, not just a long
        # one-sample strip. Match the six peers in clean_canopy's 5x5 window.
        if stem and tall > 60 and sum(
            abs(u-i) <= 2 and abs(v-j) <= 2 and samples[u, v] >= base + tall - 45
            for u, v in patch
        ) < 6:
            return False
        if not stem or surface & 7 in (1, 2):
            street = {(u, v) for u, v in patch if sq.cls[v, u] & 7 in (0, 1, 2)}
            # A planted trunk protects its crown fringe. Shrubs have no
            # trunk, so each component separated by yard must survive alone.
            for point in ([(i, j)] if stem else patch):
                if point not in street:
                    continue
                connected = _plant_patch(street, point)
                if len(connected) <= 6 and (tall >= 18 or any(sq.cls[v, u] & 7 == 1 for u, v in connected)):
                    return False
                street.difference_update(connected)
        elif stem and sum(sq.cls[v, u] & 7 == 6 for u, v in patch if abs(u-i) <= 3 and abs(v-j) <= 3) < 4:
            return False
    for u, v in patch:
        if samples[u, v] > sq.top[v, u]:
            sq.cls[v, u] |= PLANTED_CROWN if stem else CANOPY
            sq.top[v, u] = samples[u, v]
            if not stem:
                sq.tint[v, u] = SHRUB_TINT
    if stem:
        flags = stem | (reach << 8) | TRUNK_SPECIES_KNOWN | TRUNK_PLANTED | bits
        sq.trunks.append([int(x), int(z), base + tall, flags])
    return True


def trees(sq, src, detail, stats, *, replace_missing=False):
    """Tag baked trunks with DataSF street-tree and OSM `leaf_type=palm` species flags, and when
    `replace_missing=True` (or after `street_mounds` flattens a sidewalk/street lump), insert procedural
    trunks (+ broadleaf canopy domes) for DataSF trees lacking a matching lidar trunk within 3.5 m (#1115)."""
    bins = defaultdict(list)
    datasf_trees = []
    if "trees.geojson" in src.namelist():
        for feature in json.loads(src.read("trees.geojson")).get("features", ()):
            p = feature.get("properties") or {}
            if str(p.get("planttype", "")).lower() != "tree" or not p.get("longitude") or not p.get("latitude"):
                continue
            x, z = cells(float(p["longitude"]), float(p["latitude"]))
            pk = tree_form(p.get("species"))
            bins[x // 40, z // 40].append((x, z, pk, 0))
            datasf_trees.append((x, z, pk))
    for entry in detail.get("osmTrees", ()):
        if len(entry) < 4:
            continue
        x, z, tag = int(entry[1]), int(entry[2]), entry[3]
        pk = tag if tag in ("fan", "feather") else ("feather" if tag is True or tag == "palm" else "broadleaf")
        bins[x // 40, z // 40].append((x, z, pk, 1))
    if not bins:
        return
    mask = TRUNK_PALM | TRUNK_SPECIES_KNOWN | TRUNK_PALM_FAN | (7 << 19)
    palm_count, broad_count = 0, 0
    for tr in sq.trunks:
        if tr[3] & TRUNK_PLANTED:
            # A later inventory pass must preserve the chosen form.
            if tr[3] & TRUNK_PALM:
                palm_count += 1
            else:
                broad_count += 1
            continue
        tx, tz = tr[0], tr[1]
        bx, bz = tx // 40, tz // 40
        best_ds, best_any = None, None
        for dx in (-1, 0, 1):
            for dz in (-1, 0, 1):
                for x, z, pk, prio in bins.get((bx + dx, bz + dz), ()):
                    dist = math.hypot(tx - x, tz - z)
                    if dist > 35:
                        continue
                    cand = (dist, prio, pk)
                    if best_any is None or dist < best_any[0]:
                        best_any = cand
                    if prio == 0 and (best_ds is None or dist < best_ds[0]):
                        best_ds = cand
        match = best_ds if best_ds is not None and (best_any is None or best_ds[0] <= best_any[0] + 15) else best_any
        flags = int(tr[3]) & ~mask
        if match is not None:
            pk = match[2]
            flags |= TRUNK_SPECIES_KNOWN | PLANTS[pk][0]
            if flags & TRUNK_PALM:
                palm_count += 1
            else:
                broad_count += 1
        tr[3] = flags

    if replace_missing and datasf_trees and all(hasattr(sq, a) for a in ("h", "ground", "cls", "top")):
        h = sq.h
        tw = h[9]
        gh, gw = sq.ground.shape
        trunk_bins = defaultdict(list)
        for tr in sq.trunks:
            trunk_bins[tr[0] // 40, tr[1] // 40].append((tr[0], tr[1]))
        bldg_px = planting_obstacles(sq)
        flat_g = getattr(sq, "flattened_mounds", None)
        flat_delta = getattr(sq, "flattened_delta", None)
        inserted = 0
        for x, z, pk in datasf_trees:
            # Stay within the square's own interior so neighbouring squares never duplicate a border tree.
            if not (h[1] <= x < h[1] + h[3] and h[2] <= z < h[2] + h[3]):
                continue
            bx, bz = x // 40, z // 40
            if any(
                math.hypot(x - tx, z - tz) <= 35
                for dx in (-1, 0, 1)
                for dz in (-1, 0, 1)
                for tx, tz in trunk_bins.get((bx + dx, bz + dz), ())
            ):
                continue
            # Use containing-pixel floor division to match Pack::cell in engine/core/src/bay.rs.
            pi0 = int((x - h[10]) // 5)
            pj0 = int((z - h[11]) // 5)
            if not (0 <= pi0 < tw and 0 <= pj0 < tw):
                continue
            # Never plant inside a building, water, or steps; if the survey coordinate lands on ROAD at the kerb edge,
            # nudge up to 2.5 m onto the nearest open sidewalk/grass pixel so bay.rs keeps the trunk.
            tx, tz, pi, pj = x, z, pi0, pj0
            if bldg_px[pj, pi] or (sq.cls[pj, pi] & 7) == 5 or ((sq.cls[pj, pi] & 7) == 1 and (sq.cls[pj, pi] & STEPS) != 0):
                continue
            if (sq.cls[pj, pi] & 7) == 0:
                best = None
                for dj in range(-5, 6):
                    for di in range(-5, 6):
                        ni, nj = pi0 + di, pj0 + dj
                        if not (0 <= ni < tw and 0 <= nj < tw):
                            continue
                        if bldg_px[nj, ni]:
                            continue
                        s = sq.cls[nj, ni] & 7
                        if s not in (1, 2) or (s == 1 and (sq.cls[nj, ni] & STEPS) != 0):
                            continue
                        d2 = di * di + dj * dj
                        if d2 <= 25 and (best is None or d2 < best[0]):
                            best = (d2, ni, nj)
                if best is None:
                    continue
                _, pi, pj = best
                tx, tz = h[10] + pi * 5 + 2, h[11] + pj * 5 + 2
            gi = int(round((tx - h[6]) / h[4]))
            gj = int(round((tz - h[7]) / h[4]))
            if not (0 <= gi < gw and 0 <= gj < gh) or sq.ground[gj, gi] <= -20:
                continue
            # Require either a flattened mound within 4 m or NAIP-NIR canopy at the site (never sprout phantom trees
            # out of bare concrete sidewalk basins where lidar and aerial imagery saw no tree).
            s_here = sq.cls[pj, pi] & 7
            has_canopy = (sq.cls[pj, pi] & 8) != 0
            near_flat = False
            mound_boost = 0.0
            if flat_g is not None:
                sub = flat_g[max(0, gj - 4) : min(gh, gj + 5), max(0, gi - 4) : min(gw, gi + 5)]
                near_flat = bool(sub.any())
                if near_flat and flat_delta is not None:
                    mound_boost = float(flat_delta[max(0, gj - 4) : min(gh, gj + 5), max(0, gi - 4) : min(gw, gi + 5)].max())
            if not near_flat and not (has_canopy and s_here in (1, 2)):
                continue
            palm = pk in ("fan", "feather")
            height = min(8.5, 5.6 + mound_boost * 0.05) if pk == "broadleaf" else None
            if not plant(sq, tx, tz, pk, height_m=height, buildings=bldg_px):
                continue
            if palm:
                palm_count += 1
            else:
                broad_count += 1
            trunk_bins[tx // 40, tz // 40].append((tx, tz))
            inserted += 1
        stats["replacedMoundTrees"] = inserted
    stats["palmTrunks"] = palm_count
    stats["broadleafTrunks"] = broad_count


def apply(path, archive, sidecar, graph, stage=5, *, public_works_fixtures):
    sq = Square(path)
    stats = Counter()
    with zipfile.ZipFile(archive) as src, gzip.open(sidecar) as observations:
        detail = json.load(observations)
        if detail["version"] != 1 or detail["square"] != path.stem:
            raise ValueError("incorrect street detail input")
        trees(sq, src, detail, stats)
        audit = buildings(sq, src, detail, stats)
        inland_water(sq, detail, stats)
        if stage >= 2:
            walls(sq, stats)
        if stage >= 3:
            facades(sq, src, detail, stats)
        if stage >= 4:
            network = json.loads(graph.read_text())
            carriageway(sq, src, network, stats)
            streets(sq, network, stats)
            paths(sq, network, stats)
            street_mounds(sq, src, network, stats)
            trees(sq, src, detail, stats, replace_missing=True)
        if stage >= 5:
            survey = None
            if public_works_fixtures:
                fixture_file = sidecar.with_name(path.stem + ".fixtures.json.gz")
                with gzip.open(fixture_file) as file:
                    survey = json.load(file)
                if survey["square"] != path.stem or survey["version"] != 2:
                    raise ValueError("incorrect street furniture input")
            with gzip.open(sidecar.with_name(path.stem + ".stops.json.gz")) as file:
                stops = json.load(file)
            if stops["square"] != path.stem or stops["version"] != 1:
                raise ValueError("incorrect stop-sign observations")
            sq.segments = furniture(
                sq, src, detail, survey, stops["points"], network, stats
            )
    sq.write(path)
    return dict(stats), audit
