"""Stage a private copy of the pinned city with its street ground re-made from the citywide survey (#2418).

    PYTHON engine/bay/ground_stage.py OUT [--around X Z METRES]

Reads the pinned release and the retained inputs, and changes neither. OUT becomes a staged folder for
`node engine/sf/build.mjs --fast --staged OUT --out DIR`. Buildings and trees are left as they are.
"""
import argparse
from concurrent.futures import ProcessPoolExecutor
from functools import lru_cache
import gc
import io
import json
from hashlib import sha256
from multiprocessing import get_context
from pathlib import Path
import struct
import subprocess
import zipfile

import numpy as np
from PIL import Image
from scipy.ndimage import binary_dilation, binary_opening, distance_transform_edt, gaussian_filter, median_filter, uniform_filter
import shapely
from shapely.geometry import LineString, Point, box, shape
from shapely.ops import linemerge

from coverage import bounds
from street_detail import furthest, half_width
from street_graph import PROJECT, ground_way
from street_surface import ISLAND, NONE, OPEN, ROAD, STEPS, WALK, Survey, mask, parts

HERE = Path(__file__).resolve().parent
BAY = Path.home() / ".village/engine/bay"
ASPHALT, PAVEMENT, GRASS, STAIR = np.uint8([0, 1, 2, 64])
STEEP = 0.2  # nobody paves open ground this steep without steps
BANK = 0.5  # no street, sidewalk or yard climbs like this. The city's steepest street is near 0.3
ASIDE = 60  # cells past its lanes that a street may still be paved on a slope. Beyond, old kerbs enclose a hillside
WIDE = 5  # metres from the road where a sidewalk ends and a slope counts as open ground
CROSS = 0.02  # a walk's fall towards its kerb
LEVEL = 1  # cells a walk may stand off its road's grade before it is laid again
UPPER = 15  # cells. A walk this far off its road's grade at the kerb stands on a wall of its own and stays there
SERVICE = 20  # half a driveway's or a parking aisle's width, in cells, where no kerb says more
RIM = 2  # half metres of paving between a road and a garden
REACH = 24  # metres of the neighbours' ground a tile reads, so both sides of an edge get one height
LEAFY = 0.35  # of the picture within 7.5 m. Open ground greener than this is planted


def frame(points):
    p = np.asarray(points, float)[:, :2]
    e, n = PROJECT.transform(p[:, 0], p[:, 1])
    return np.c_[(np.asarray(e) - 500000) * 10, (4250000 - np.asarray(n)) * 10]


def lines(geometry):
    return [geometry["coordinates"]] if geometry["type"] == "LineString" else geometry["coordinates"]


def read_kerbs(path):
    """(layer, objectid, points) of the city's whole kerb file."""
    return [(f["properties"]["layer"], f["properties"]["objectid"], frame(line))
            for f in json.loads(Path(path).read_bytes())["features"] if f["geometry"] for line in lines(f["geometry"])]


def sides(road, known):
    """What the aerial picture says of a road's width on the sides without a kerb. Its lanes answer for the others."""
    return known and tuple(half_width(road["lanes"]) if v is None else v for v in known)


def survey(inputs, graphs, kerbs, widths):
    lots, roads, steps, raised = {}, {}, {}, {}
    for name, graph in graphs.items():
        with zipfile.ZipFile(inputs / (name + ".zip")) as src:
            for f in json.loads(src.read("landuse.geojson"))["features"]:
                if f["geometry"]:
                    g = shapely.transform(shape(f["geometry"]), frame)
                    lots[g.wkb] = g
        for r in graph["roads"] + graph["closed"]:
            key = tuple(sorted(map(tuple, r["line"])))
            (roads if ground_way(r) else raised)[key] = (
                r["line"], SERVICE if r["highway"] == "service" else half_width(r["lanes"]), furthest(r["lanes"]),
                r["highway"] in ("service", "busway"), sides(r, widths.get(r["id"].split("/")[0])))
        for e in graph["pavements"]:
            if e["kind"] == "steps" and ground_way(e):
                steps[tuple(sorted(map(tuple, e["line"])))] = e["line"]
    return (Survey([(layer, points) for layer, _, points in kerbs], lots.values(), roads.values(), steps.values()),
            [LineString(line).buffer(far) for line, _, far, *_ in raised.values()])


def edging(road, raised, inner):
    """Where a road ends: its whole edge, but not across it where it runs on over a bridge. Without a line the core
    draws the edge from half-metre samples, and it wanders."""
    edge = road.boundary.intersection(inner)
    return shapely.difference(edge, shapely.union_all(raised)) if raised else edge


def faced(line, road):
    """The line with the road on its right as the core walks it: x east, z south, and (-dz, dx) towards the walk."""
    a, b = max(zip(line.coords, line.coords[1:]), key=lambda s: np.hypot(s[1][0] - s[0][0], s[1][1] - s[0][1]))
    (x, z), (u, v) = a, np.subtract(b, a) / np.hypot(*np.subtract(b, a))
    x, z = (a[0] + b[0]) / 2 - v, (a[1] + b[1]) / 2 + u
    return line.reverse() if road.contains(Point(x, z)) else line


def road_kerbs(name):
    """The square's kerbs as the edge of its road. The survey also has the kerbs of streets nobody built, and the core
    takes the ground between two kerbs for road."""
    w, n, e, s = [v * 10 for v in bounds(name)]
    faces = CITY.faces(w - 50, n - 50, e + 50, s + 50)
    inner = box(w - 49, n - 49, e + 49, s + 49)
    over = [RAISED.geometries[i] for i in RAISED.query(inner)]
    edge = list(parts(edging(faces[ROAD], over, inner), "LineString"))
    merged = linemerge(edge) if edge else shapely.MultiLineString()
    rows = []
    for i, line in enumerate(parts(merged, "LineString")):
        points = [[round(x), round(z)] for x, z in faced(shapely.simplify(line, 0.2), faces[ROAD]).coords]
        points = [p for k, p in enumerate(points) if k == 0 or p != points[k - 1]]
        if len(points) > 1 and line.length >= 10:
            rows.append({"id": f"{name}/{i}", "line": points, "road": "right"})
    return name, rows


def picture(inputs, squares, x0, z0, wide):
    """How leafy the aerial picture is around each sample, from the squares that cover it."""
    leaf, seen = np.zeros((wide, wide), np.float32), np.zeros((wide, wide), bool)
    for name in squares:
        w, n, e, s = [v * 10 for v in bounds(name)]
        if e <= x0 or w >= x0 + wide * 5 or s <= z0 or n >= z0 + wide * 5:
            continue
        with zipfile.ZipFile(inputs / (name + ".zip")) as src:
            red = np.asarray(Image.open(io.BytesIO(src.read("naip.png"))).convert("RGB"))[:, :, 0].astype(np.float32)
            nir = np.asarray(Image.open(io.BytesIO(src.read("naip-nir.png"))).convert("RGB"))[:, :, 0].astype(np.float32)
        pad = (red.shape[0] - 2000) // 2
        green = uniform_filter(((nir - red) / (nir + red + 1) > 0.12).astype(np.float32), 15)
        j, i = np.meshgrid(*[np.arange(wide)] * 2, indexing="ij")
        col, row = (x0 + i * 5 - w) // 5 + pad, (z0 + j * 5 - n) // 5 + pad
        ok = (col >= 0) & (col < red.shape[1]) & (row >= 0) & (row < red.shape[0]) & ~seen
        leaf[ok] = green[row[ok], col[ok]]
        seen |= ok
    return leaf, seen


def kerb_grade(height, road, away):
    """The road's height at the kerb straight across from each sample: a plane through the road near it, read at the
    kerb. The nearest road sample would do on the flat, but on a hill it jumps along the kerb and leaves steps."""
    near = lambda a: gaussian_filter(a, 2.5, mode="constant", truncate=3.2)
    z, x = np.indices(height.shape, float)
    w = road.astype(float)
    total = near(w)
    ok = total > 1e-3
    safe = np.where(ok, total, 1)
    mz, mx, mh = [near(w * a) / safe for a in (z, x, height)]
    zz, xx, zx = near(w * z * z) / safe - mz * mz, near(w * x * x) / safe - mx * mx, near(w * z * x) / safe - mz * mx
    zh, xh = near(w * z * height) / safe - mz * mh, near(w * x * height) / safe - mx * mh
    zz, xx = zz + 0.1, xx + 0.1  # a sliver of road says nothing about the slope across it
    whole = zz * xx - zx * zx
    dz, dx = (zh * xx - xh * zx) / whole, (xh * zz - zh * zx) / whole
    nz, nx = np.gradient(total)
    size = np.maximum(np.hypot(nz, nx), 1e-9)
    kerb = np.maximum(away - 0.5, 0)
    return np.where(ok, mh + dz * (z + nz / size * kerb - mz) + dx * (x + nx / size * kerb - mx), np.nan)


def relay(height, ground, still):
    """Heights (1 m samples, 10 cm units) with each walk laid beside its road, and open ground cleared of lidar rubble.
    The bank behind a walk then starts at the walk's back, as a wall or a slope, instead of running down over it."""
    old = height.astype(float)
    road = ground == ROAD
    new = old.copy()
    if road.any():
        away = distance_transform_edt(~road)
        grade = kerb_grade(old, road, away) + 10 * CROSS * away
        off = np.abs(old - grade)
        walk = (ground == WALK) & (away <= 6) & ~still & ~np.isnan(grade)
        kerb = walk & (away < 2)
        if kerb.any():
            # A bank that spilled over the back of a walk is high too, so the kerb side answers for the whole width.
            j, i = distance_transform_edt(~kerb, return_distances=False, return_indices=True)
            walk &= (off[j, i] < UPPER) & (off > LEVEL)
            new[walk] = np.rint(grade[walk])
    # Three metres of median takes a lump out and leaves the hill. Only among open samples.
    rough = (ground == OPEN) & ~still
    calm = median_filter(new, 3)
    new[rough] = calm[rough]
    return new.astype(height.dtype)


def slope(height):
    z, x = np.gradient(uniform_filter(height.astype(float) / 10, 3))
    return np.hypot(z, x)


def banks(height, ground, still, astray=False):
    """Samples too steep for what the survey or the bake calls them, and open ground too steep to pave. On a lot
    only a broad slope counts: a garden wall is steep too, and both its sides are still yard. `astray` marks what lies
    well away from every lane. Kerbs drawn for a street's whole width enclose hillsides there that nobody paved."""
    climb = slope(height)
    away = distance_transform_edt(ground != ROAD) if (ground == ROAD).any() else np.full(ground.shape, np.inf)
    loose = (ground == OPEN) | ((ground == WALK) & (away > WIDE))
    bank = climb > np.where((ground == ROAD) & astray, STEEP, BANK)
    bank &= (ground > 0) | binary_opening(bank, np.ones((5, 5)))
    return bank & ~still, loose & (climb > STEEP) & ~still


@lru_cache(64)
def baked(a, b):
    """A pinned tile's heights, and which of those samples are steps. None where the city has no tile."""
    path = PINNED / f"tiles/0/{a}_{b}.bay"
    if not path.exists():
        return None
    blob = path.read_bytes()
    h = struct.unpack_from("<16i", blob)
    height = np.frombuffer(blob, "<i2", h[5] ** 2, 64).reshape(h[5], h[5])
    cls = np.frombuffer(blob, np.uint8, h[9] ** 2, 64 + 2 * h[5] ** 2 + 2 * h[9] ** 2).reshape(h[9], h[9])
    off = (h[6] - h[10]) // h[8]  # the heights start inside the surfaces' margin
    return height, (cls[off:, off:][::2, ::2][:h[5], :h[5]] & 71) == 65


def around(a, b):
    """A tile's heights and steps with REACH metres of its neighbours. Edges of the city repeat their last sample."""
    height, steps = baked(a, b)
    n, r = height.shape[0] - 1, REACH
    height, steps = np.pad(height, r, mode="edge"), np.pad(steps, r)
    for dx in (-1, 0, 1):
        for dz in (-1, 0, 1):
            other = baked(a + dx, b + dz) if dx or dz else None
            if other is None:
                continue
            i0, i1 = max(-r, dx * n), min(n + r, dx * n + n)
            j0, j1 = max(-r, dz * n), min(n + r, dz * n + n)
            here = np.s_[j0 + r:j1 + r + 1, i0 + r:i1 + r + 1]
            there = np.s_[j0 - dz * n:j1 - dz * n + 1, i0 - dx * n:i1 - dx * n + 1]
            height[here], steps[here] = other[0][there], other[1][there]
    return height, steps


def climbed(ground, cls, astray):
    """Stairs that the bake has well away from every lane stay, though a street's old kerbs run round them."""
    return np.where((ground == ROAD) & ((cls & STAIR) > 0) & astray, STEPS, ground).astype(np.uint8)


def resurface(cls, tint, ground, leaf, seen, held, bank, steep):
    """New classes and tints. `held` samples (under a bridge or viaduct, or outside the survey) stay as baked, and so does a lot
    but for its banks and the asphalt beside its lanes, which were baked wider than they are."""
    kind, out, paint = cls & 7, cls.copy(), tint.copy()
    ours = np.isin(kind, (0, 1, 2, 6)) & ~held & (ground > 0)
    grass = steep | (ground == OPEN) & np.where(seen, leaf > LEAFY, kind == GRASS)
    # Open ground that was never street or paving keeps what the bake saw there: sand, water, a yard.
    want = np.select([ground == ROAD, ground == STEPS, grass, ground == WALK, ground == OPEN],
                     [ASPHALT, PAVEMENT, GRASS, PAVEMENT, PAVEMENT], kind)
    want = np.where((ground == ISLAND) & (kind == ASPHALT), PAVEMENT, want)
    want = np.where((ground == OPEN) & (kind == 6), kind, want)
    # A bank is planted whoever owns it. Buildings and steps keep theirs, and so does a street that was baked as one.
    bank = bank & ~held & ((cls & 80) == 0) & (ground != STEPS)
    want = np.where(bank & np.isin(kind, (1, 2, 6)), GRASS, want)
    # The core draws a kerb between road and paving only, so a garden that reaches the road leaves it a paved edge.
    rim = binary_dilation(ground == ROAD, iterations=RIM) & np.isin(kind, (2, 6)) & ((cls & 80) == 0)
    spill = (ground == NONE) & ((kind == ASPHALT) | rim) & ~held
    want = np.where(spill, PAVEMENT, want)
    ours |= spill | bank & (kind == 6)
    changed = ours & (want != kind)
    # Leaves and the building over a sample survive. Marks that only the old surface could carry do not.
    out[changed] = (cls[changed] & 24) | want[changed]
    out[ours & (ground == STEPS)] |= STAIR
    asphalt = tint[(cls & 159) == 0]
    if asphalt.size:
        paint[changed & (want == ASPHALT)] = np.median(asphalt)
    return out, paint, changed


def start(args, kerbs):
    global CITY, RAISED, INPUTS, SQUARES, OUT, PINNED
    INPUTS, OUT, PINNED = args.bay / "sf-450-city/inputs", args.release, args.pinned
    graphs = {p.stem: json.loads(p.read_bytes()) for p in (OUT / "graph").glob("*.json")}
    SQUARES = sorted(graphs)
    CITY, RAISED = survey(INPUTS, graphs, kerbs, json.loads((HERE / "sf-street-widths.json").read_text()))
    RAISED = shapely.STRtree(RAISED)


def under(x0, z0, wide, step):
    """Samples below a bridge or viaduct."""
    area = box(x0, z0, x0 + wide * step, z0 + wide * step)
    over = [RAISED.geometries[i] for i in RAISED.query(area)]
    return mask(shapely.union_all(over), x0, z0, wide, step) if over else np.zeros((wide, wide), bool)


def astray(x0, z0, wide, step):
    """Samples further than ASIDE from every street's lanes."""
    area = box(x0, z0, x0 + wide * step, z0 + wide * step)
    near = [line.buffer(half + ASIDE) for line, half, _ in (CITY.roads[i] for i in CITY.road_tree.query(area.buffer(ASIDE)))]
    return ~mask(shapely.union_all(near), x0, z0, wide, step)


def outside(x0, z0, wide, step):
    """Samples beyond the squares with a survey. The city's far ground has roads there and no kerbs or lots."""
    x, z = [origin + step * np.arange(wide) + step / 2 for origin in (x0, z0)]
    out = np.ones((wide, wide), bool)
    for name in SQUARES:
        w, n, e, s = [v * 10 for v in bounds(name)]
        out &= ~(((z >= n) & (z < s))[:, None] & ((x >= w) & (x < e)))
    return out


def tile(key):
    path = OUT / "tiles/0" / (key + ".bay")
    blob = bytearray(path.read_bytes())
    h = struct.unpack_from("<16i", blob)
    if h[4] != 10 or h[8] != 5:
        raise ValueError(f"not a near tile: {key}")
    wide, x0, z0 = h[9], h[10], h[11]
    at = 64 + 2 * h[5] ** 2 + 2 * wide ** 2
    cls = np.frombuffer(blob, np.uint8, wide ** 2, at).reshape(wide, wide)
    tint = np.frombuffer(blob, np.uint8, wide ** 2, at + wide ** 2).reshape(wide, wide)
    ground = CITY.raster(x0, z0, wide)
    held = under(x0, z0, wide, 5) | outside(x0, z0, wide, 5)
    if held.all():
        return key, 0
    leaf, seen = picture(INPUTS, SQUARES, x0, z0, wide)
    height, steps = around(*map(int, key.split("_")))
    # Heights stand on whole metres. Each reads the surface of the half metre that starts there.
    gx, gz, n = h[6] - REACH * 10, h[7] - REACH * 10, height.shape[0]
    metres, still = CITY.raster(gx, gz, 2 * n)[::2, ::2], (under(gx, gz, 2 * n, 5) | outside(gx, gz, 2 * n, 5))[::2, ::2] | steps
    laid = relay(height, metres, still)
    j, i = [((origin + 5 * np.arange(wide) - start) // 10).clip(0, n - 1) for origin, start in ((z0, gz), (x0, gx))]
    bank, steep = [a[np.ix_(j, i)] for a in banks(laid, metres, still, astray(gx, gz, n, 10))]
    ground = climbed(ground, cls, astray(x0, z0, wide, 5))
    out, paint, changed = resurface(cls, tint, ground, leaf, seen, held, bank, steep)
    inner = np.s_[REACH:n - REACH, REACH:n - REACH]
    height, laid = height[inner], laid[inner]
    if (laid != height).any() or changed.any() or (out != cls).any():
        blob[64:64 + laid.nbytes] = laid.tobytes()
        blob[at:at + 2 * wide ** 2] = out.tobytes() + paint.tobytes()
        part = path.with_suffix(".part")
        part.write_bytes(blob)
        part.replace(path)  # never through a link to the pinned file, and whole or not at all
    return key, int(changed.sum())


def copy(pinned, release):
    """The pinned release without the compressed copies a build left beside its files. The game asks for those first,
    and one of a tile laid again is refused by its digest and never loads."""
    release.parent.mkdir(parents=True)
    subprocess.run(["cp", "-a", "--reflink=auto", pinned, release], check=True)
    for squeezed in release.rglob("*.br"):
        squeezed.unlink()


def left(keys, release, pinned):
    """The tiles a stopped run had not written. The copy keeps the pinned files' times, so a written tile has its own."""
    changed = lambda name: (release / name).stat().st_mtime_ns != (pinned / name).stat().st_mtime_ns
    return [k for k in keys if not changed(f"tiles/0/{k}.bay")]


def mend(heights, baked):
    """Neighbours share the samples on their edge. Where two still disagree, every tile there goes back to the baked
    height. `heights` and `baked` give a tile's (n, n) heights by (x, z). Returns the tiles that changed."""
    touched, again = set(), True
    while again:
        again = False
        for x, z in sorted(heights):
            for other, ours, theirs in (((x + 1, z), np.s_[:, -1], np.s_[:, 0]), ((x, z + 1), np.s_[-1, :], np.s_[0, :])):
                if other not in heights:
                    continue
                apart = np.flatnonzero(heights[x, z][ours] != heights[other][theirs])
                for key, side in (((x, z), ours), (other, theirs)):
                    was = baked(key)[side][apart] if apart.size else apart
                    if (heights[key][side][apart] != was).any():
                        heights[key][side][apart] = was
                        touched.add(key)
                        again = True
    return touched


def grades(path):
    with path.open("rb") as f:
        n = struct.unpack("<16i", f.read(64))[5]
        return np.frombuffer(f.read(2 * n * n), "<i2").reshape(n, n).copy()


def planes(blob):
    """A tile's header and its ground, class and tint, as views of its bytes."""
    h = struct.unpack_from("<16i", blob)
    g, t = h[5], h[9]
    at = 64 + 2 * g * g + 2 * t * t
    return (h, np.frombuffer(blob, "<i2", g * g, 64).reshape(g, g), np.frombuffer(blob, np.uint8, t * t, at).reshape(t, t),
            np.frombuffer(blob, np.uint8, t * t, at + t * t).reshape(t, t))


def follow(far, near):
    """Bring a coarse tile up to date with the near tiles inside it, each a pair of blobs before and after. A coarse
    sample is the middle one of its block and a coarse height the one at its corner (earth.py `coarsen`), so only the
    ones whose near sample changed move. What a coarse sample says of a roof or a crown stays."""
    far = bytearray(far)
    h, ground, cls, tint = planes(far)
    mid = h[8] // 2
    for was, now in near:
        (n, g0, c0, t0), (_, g1, c1, t1) = planes(was), planes(now)
        x, z, size = n[1:4]
        i, j = [np.arange(h[9]) * h[8] + h[o] + mid for o in (10, 11)]
        col, row = np.flatnonzero((i >= x) & (i < x + size)), np.flatnonzero((j >= z) & (j < z + size))
        fine = np.ix_((j[row] - n[11]) // n[8], (i[col] - n[10]) // n[8])
        here = np.ix_(row, col)
        a, b, old = c0[fine], c1[fine], cls[here]
        moved = (a & 7 != b & 7) & (old & 7 == a & 7)
        cls[here] = np.where(moved, old & 24 | b & 7, old)
        tint[here] = np.where(moved, t1[fine], tint[here])
        i, j = [np.arange(h[5]) * h[4] + h[o] for o in (6, 7)]
        col, row = np.flatnonzero((i >= x) & (i <= x + size)), np.flatnonzero((j >= z) & (j <= z + size))
        fine, here = np.ix_((j[row] - n[7]) // n[4], (i[col] - n[6]) // n[4]), np.ix_(row, col)
        ground[here] = np.where((g0[fine] != g1[fine]) & (ground[here] == g0[fine]), g1[fine], ground[here])
    return bytes(far)


def farther(job):
    level, key, keys = job
    path = OUT / f"tiles/{level}/{key}.bay"
    before = path.read_bytes()
    after = follow(before, (((PINNED / "tiles/0" / (k + ".bay")).read_bytes(), (OUT / "tiles/0" / (k + ".bay")).read_bytes())
                            for k in keys))
    if after != before:
        path.unlink()
        path.write_bytes(after)
    return after != before


def main():
    cli = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    cli.add_argument("out", type=Path)
    cli.add_argument("--kerbs", type=Path, default=BAY / "raw/city/curbs.geojson", help="the whole DataSF kerb layer (`fetch.py city`)")
    cli.add_argument("--around", type=int, nargs=3, action="append", metavar=("X", "Z", "METRES"),
                     help="only tiles near a cell. Repeat for more places")
    cli.add_argument("--bay", type=Path, default=BAY)
    cli.add_argument("--workers", type=int, default=4)
    cli.add_argument("--resume", action="store_true", help="finish the near tiles of a run that was stopped, with the same code and places")
    args = cli.parse_args()
    pin = json.loads((HERE.parent / "sf/pilot/current.json").read_text())["release"]
    args.release = args.out / "releases" / pin
    args.pinned = args.bay / "450-city-paint/sf/releases" / pin
    copied, joined = args.out / "copied", args.out / "joined"
    if args.resume:
        if not copied.exists() or joined.exists():
            cli.error("that run stopped outside its near tiles: start again in a fresh folder")
        for part in (args.release / "tiles/0").glob("*.part"):
            part.unlink()
    elif args.out.exists():
        cli.error("choose a fresh folder")
    else:
        copy(args.pinned, args.release)
        copied.touch()
    manifest = json.loads((args.release / "manifest.json").read_text())

    def record(row):
        data = (args.release / row["path"]).read_bytes()
        row.update(bytes=len(data), sha256=sha256(data).hexdigest())

    kerbs = read_kerbs(args.kerbs)
    tiles = manifest["levels"][0]["tiles"]
    keys = sorted(tiles)
    if args.around:
        near = shapely.union_all([box(x - m * 10, z - m * 10, x + m * 10, z + m * 10) for x, z, m in args.around])
        keys = [k for k in keys for a, b in [map(int, k.split("_"))]
                if near.intersects(box(a * 2500, b * 2500, a * 2500 + 2500, b * 2500 + 2500))]
    total = 0
    # Workers fork after the survey is read and share its pages. A copy each ran the machine out of memory (#2418).
    start(args, kerbs)
    gc.collect()
    gc.freeze()
    with ProcessPoolExecutor(args.workers, get_context("fork")) as pool:
        for key, count in pool.map(tile, left(keys, args.release, args.pinned) if args.resume else keys, chunksize=2):
            total += count
        joined.touch()
        address = lambda k: "_".join(map(str, k)) + ".bay"
        heights = {tuple(map(int, k.split("_"))): grades(args.release / "tiles/0" / (k + ".bay")) for k in tiles}
        for k in mend(heights, lambda k: grades(args.pinned / "tiles/0" / address(k))):
            path = args.release / "tiles/0" / address(k)
            blob = bytearray(path.read_bytes())
            blob[64:64 + heights[k].nbytes] = heights[k].tobytes()
            path.unlink()
            path.write_bytes(blob)
        for row in tiles.values():
            record(row)
        jobs = []
        for level, listing in enumerate(manifest["levels"][1:], 1):
            for key, row in listing["tiles"].items():
                h = struct.unpack_from("<16i", (args.release / row["path"]).read_bytes()[:64])
                x, z, wide = h[10], h[11], h[9] * h[8]
                inside = [k for k in keys for a, b in [map(int, k.split("_"))]
                          if x - 2500 < a * 2500 < x + wide and z - 2500 < b * 2500 < z + wide]
                if inside:
                    jobs.append((level, key, inside))
        far = sum(pool.map(farther, jobs))
        for level, key, _ in jobs:
            record(manifest["levels"][level]["tiles"][key])
        squares = [n for n in manifest["graph"] if not args.around or near.intersects(box(*[v * 10 for v in bounds(n)]))]
        cut = dict(pool.map(road_kerbs, squares))
        for name, row in manifest["graph"].items():
            path = args.release / row["path"]
            graph = json.loads(path.read_bytes())
            graph["ground"] = 1  # the build then takes the kerbs from here (sf/kerbs.mjs cityGraphs)
            if name in cut:
                graph["kerbs"] = cut[name]
            path.unlink()
            path.write_text(json.dumps(graph, separators=(",", ":")))
            record(row)
    copied.unlink()
    joined.unlink()
    text = json.dumps(manifest, separators=(",", ":"))
    (args.release / "manifest.json").unlink()
    (args.release / "manifest.json").write_text(text)
    new = sha256(text.encode()).hexdigest()
    args.release.rename(args.release.with_name(new))
    (args.out / "current.json").write_text(json.dumps(
        {"version": 1, "release": new, "manifest": f"releases/{new}/manifest.json"}))
    print(f"release {new}: {len(keys)} tiles, {total / 4:.0f} m2 of ground changed, {far} coarse tiles follow")


if __name__ == "__main__":
    main()
