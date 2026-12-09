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

from street_furniture import bake as furniture, encode
from street_detail_sources import palm_kind
from earth import style
from street_sources import UTM
from mapped_water import for_square as square_water, level_of, levelled, mask as water_mask
from street_graph import cells
from bake import grow, rings


class Square:
    def __init__(self, path):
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
        if self.at != len(self.data) or h[4] != 10 or h[8] != 5:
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
        ground_floor = (row[4] >> 20) & 7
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
        # Do not attach synthetic bay extrusion (`features |= 1`) when the surveyed footprint already traces faceted bays (#60).
        faceted_bays = len(pts) >= 7 and sum(1 for i in fronts if 5 <= length[i] <= 45) >= 3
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
    for k in network["kerbs"]:
        dw.line([pixel(p) for p in k["line"]], fill=1, width=2)
    for e in network["pavements"]:
        if e["kind"] == "steps":
            pts = [pixel(p) for p in e["line"]]
            dw.line(pts, fill=1, width=2)
            ds.line(pts, fill=1, width=2)
    all_centrelines = []
    for f in json.loads(src.read("streets.geojson"))["features"]:
        p, g = f["properties"], f["geometry"]
        if g is None or p.get("active") in (False, "false") or p.get("date_dropped"):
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
    if getattr(sq, "ground", None) is not None:
        gy, gx = np.gradient(sq.ground.astype(np.float32) / 10.0)
        slope_1m = np.hypot(gx, gy)
        slope_2 = np.repeat(np.repeat(slope_1m[:-1, :-1], 2, 0), 2, 1)[:tw, :tw]
        steep = (slope_2 > 0.40) & ~grow(np.asarray(axis), 4)
    near = np.asarray(near) & ~np.asarray(steps_mask) & ~steep
    past = np.asarray(past) & ~near
    free = road & ~(np.asarray(walls) | steep) & reach_arr
    mine = np.asarray(axis) & road
    # A DataSF centreline is a paper street's only beyond every OSM road's reach. Seeded nearer, its front won the race to
    # the lanes beside OSM's axis and paved them over in strips (out of the Broadway Tunnel's portals, #704).
    theirs = np.asarray(paper) & ~reach_arr & road & ~mine
    for _ in range(36):  # as far as the bake grows a carriageway (18 m)
        mine = grow(mine) & free & ~theirs & ~past
        theirs = grow(theirs) & free & ~mine
    mine = grow(mine) & road & reach_arr & ~theirs & ~past  # the kerb line itself is the road's, as in the bake
    demote = road & ~mine & ~near
    with src.open("naip.png") as f:
        red = np.asarray(Image.open(f).convert("RGB"))[:, :, 0].astype(np.float32)
    with src.open("naip-nir.png") as f:
        nir = np.asarray(Image.open(f).convert("RGB"))[:, :, 0].astype(np.float32)
    m = (red.shape[0] - tw) // 2
    red, nir = red[m : m + tw, m : m + tw], nir[m : m + tw, m : m + tw]
    leafy = (nir - red) / (nir + red + 1) > 0.12
    sq.cls[demote] = (sq.cls[demote] & 24) | np.where(leafy[demote], 2, 1).astype(np.uint8)
    stats["carriagewayToPavement"] = int((demote & ~leafy).sum())
    stats["carriagewayToGrass"] = int((demote & leafy).sum())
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
    for k in network["kerbs"]:
        edge.line([pixel(p) for p in k["line"]], width=11, fill=1)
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


def trees(sq, src, detail, stats):
    """Tag baked trunks with DataSF street-tree and OSM `leaf_type=palm` species flags."""
    if not sq.trunks:
        return
    bins = defaultdict(list)
    if "trees.geojson" in src.namelist():
        for feature in json.loads(src.read("trees.geojson")).get("features", ()):
            p = feature.get("properties") or {}
            if str(p.get("planttype", "")).lower() != "tree" or not p.get("longitude") or not p.get("latitude"):
                continue
            x, z = cells(float(p["longitude"]), float(p["latitude"]))
            bins[x // 40, z // 40].append((x, z, palm_kind(p.get("species")), 0))
    for entry in detail.get("osmTrees", ()):
        if len(entry) < 4:
            continue
        x, z, tag = int(entry[1]), int(entry[2]), entry[3]
        pk = tag if tag in ("fan", "feather") else ("feather" if tag is True or tag == "palm" else None)
        bins[x // 40, z // 40].append((x, z, pk, 1))
    if not bins:
        return
    mask = TRUNK_PALM | TRUNK_SPECIES_KNOWN | TRUNK_PALM_FAN
    for tr in sq.trunks:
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
            flags |= TRUNK_SPECIES_KNOWN
            if pk is not None:
                flags |= TRUNK_PALM
                if pk == "fan":
                    flags |= TRUNK_PALM_FAN
                stats["palmTrunks"] += 1
            else:
                stats["broadleafTrunks"] += 1
        tr[3] = flags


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
