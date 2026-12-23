"""How wide a street is where nobody surveyed its kerb, read from the aerial picture and the laser survey (#2418).

    uv run --no-project --with scikit-learn --with shapely --with pillow --with numpy --with pyproj \\
        python engine/bay/street_width.py engine/bay/sf-street-widths.json

A road without a kerb used to get its width from its lane count, which is within 2 m of the truth on six streets in ten.
Most of a city's streets do have a surveyed kerb, so they teach a small model what a street of a given width looks like
across: its colour, the kerb's step in the laser heights, and asphalt's weak reflection. It reads the others.
Squares held out of the lesson say how good it is. It takes the painted strip beside a bike path for the edge, so those
are measured: a mapped path with no kerb before it is road, out to the first kerb behind it. The table this writes is an input of
ground_stage.py: {way: [left, right]}, in cells from the centreline, for the sides without a kerb. Left is (-dz, dx) of the
way's own direction, null where the side has one. A new city runs this once with its own kerbs. `fetch.py city`
gets the kerbs and the bike paths.
"""
import argparse
import io
import json
import warnings
import zipfile
from collections import defaultdict
from concurrent.futures import ProcessPoolExecutor
from pathlib import Path

import numpy as np
import shapely
from PIL import Image
from pyproj import Transformer
from shapely.geometry import LineString

from coverage import bounds
from street_detail import furthest, half_width
from street_graph import ground_way

BAY = Path.home() / ".village/engine/bay"
OUT = np.arange(0, 150, 5)  # cells from the centreline
FINE = np.arange(0, 150, 2.5)  # the laser grid's own quarter metres
STEP, ROWS = 50, 5  # a profile every 5 m along a way, read five at a time
LESSONS = 25000  # windows are enough, and more only take longer
KERBED = 130  # a kerb further off than this is another street's
MINOR = ("service", "busway")
LEVEL = 8  # cm: half a kerb. Ground this far over the gutter is up on the pavement
BESIDE = 30  # cells past a bike path in which its own kerb is looked for


def rows(line, side):
    """Points across one side of a street, (rows, len(OUT), 2), and each row's own start and direction."""
    line = LineString(line)
    at = np.arange(STEP / 2, max(line.length, STEP), STEP)
    a, b = [shapely.get_coordinates(shapely.line_interpolate_point(line, np.clip(at + d, 0, line.length))) for d in (-5, 5)]
    way = (b - a) / np.maximum(np.hypot(*(b - a).T), 1e-6)[:, None]
    out = np.stack([-way[:, 1], way[:, 0]], 1) * side
    mid = (a + b) / 2
    return mid[:, None] + out[:, None] * OUT[None, :, None], mid, out, way


def scan(src, name):
    grids = [np.load(io.BytesIO(src.read(k + ".npy"))) for k in ("top_mm", "intensity")]
    frame = json.loads(src.read("frame.json"))
    return grids, (frame["west"] - 500000) * 10, (4250000 - frame["north"]) * 10


def laser(scanned, mid, out, way):
    """Height over the middle of the road, in cm, and reflection against it: medians of five lines a metre apart."""
    (top, bright), x0, z0 = scanned
    at = mid[:, None, None] + way[:, None, None] * np.arange(-20, 21, 10)[None, :, None, None] + out[:, None, None] * FINE[None, None, :, None]
    col, row = [np.floor((at[..., k] - o) / 2.5).astype(int) for k, o in ((0, x0), (1, z0))]
    ok = (col >= 0) & (row >= 0) & (col < top.shape[1]) & (row < top.shape[0])
    col, row = np.where(ok, col, 0), np.where(ok, row, 0)
    high = np.where(ok & (top[row, col] > -2**31), top[row, col] / 10, np.nan)
    light = np.where(ok & (bright[row, col] > 0), np.log1p(bright[row, col].astype(np.float32)), np.nan)
    with warnings.catch_warnings():
        warnings.simplefilter("ignore", RuntimeWarning)  # a line with no return at all
        high, light = [np.nanmedian(v - np.nanmedian(v[..., :10], axis=2, keepdims=True), axis=1) for v in (high, light)]
    return np.nan_to_num(np.hstack([high.clip(-200, 200), light]))


def kerb_distance(mid, out, tree):
    rays = shapely.linestrings(np.stack([mid, mid + out * 200], 1))
    best = np.full(len(rays), np.inf)
    i, k = tree.query(rays, predicate="intersects")
    np.minimum.at(best, i, shapely.distance(shapely.intersection(rays[i], tree.geometries[k]), shapely.points(mid[i])))
    return best


def read_bikeways(path):
    """Bike paths on the ground that walkers do not share, as lines and half widths."""
    kept = [e for e in json.loads(path.read_text())["elements"]
            if e["tags"].get("highway") == "cycleway" and e["tags"].get("foot") not in ("yes", "designated")
            and e["tags"].get("cycleway") != "crossing" and not {"bridge", "tunnel"} & set(e["tags"])]
    metres = Transformer.from_crs(4326, 26910, always_xy=True)
    lines = []
    for e in kept:
        x, y = metres.transform([p["lon"] for p in e["geometry"]], [p["lat"] for p in e["geometry"]])
        lines.append(LineString(np.stack([(np.array(x) - 500000) * 10, (4250000 - np.array(y)) * 10], 1)))
    return lines, [10 if e["tags"].get("oneway") == "yes" else 15 for e in kept]


def past(high, far, half):
    """How far a road reaches where a bike path lies `far` from its centreline, by row: to the first kerb beyond the path,
    or the path's edge when none is near. 0 where the ground steps up before the path, which is then on the pavement."""
    tilt = np.median(np.diff(high[:, 2:18], axis=1), axis=1).clip(0)  # a street across a hill climbs without a kerb
    ground = high - tilt[:, None] * np.arange(len(FINE))
    rise = ground - np.minimum.accumulate(ground, axis=1)
    on = (rise[np.arange(len(high)), (far / 2.5).astype(int).clip(0, len(FINE) - 1)] < LEVEL)
    kerb = (rise >= LEVEL) & (FINE > far[:, None]) & (FINE <= (far + half + BESIDE)[:, None])
    return np.where(on, np.where(kerb.any(1), FINE[kerb.argmax(1)], far + half), 0)


def beside(mid, out, high, bikes):
    """How far a road reaches over the bike path on its level, by row: 0 without one."""
    tree, half = bikes
    if not len(half):
        return np.zeros(len(mid))
    rays = shapely.linestrings(np.stack([mid, mid + out * KERBED], 1))
    reach = np.zeros(len(rays))
    i, k = tree.query(rays, predicate="intersects")
    far = shapely.distance(shapely.intersection(rays[i], tree.geometries[k]), shapely.points(mid[i]))
    np.maximum.at(reach, i, past(high[i], far, np.asarray(half)[k]))
    return reach


def picture(src):
    rgb = np.asarray(Image.open(io.BytesIO(src.read("naip.png"))).convert("RGB"), np.float32)
    nir = np.asarray(Image.open(io.BytesIO(src.read("naip-nir.png"))).convert("L"), np.float32)
    return np.dstack([rgb, nir])


def look(name, graph, inputs, kerbs, bikeways):
    """Every way's sides in a square: (way, side, highway, lanes, profiles, kerb distances, bike path reaches)."""
    tree, bikes = shapely.STRtree(kerbs), (shapely.STRtree(bikeways[0]), bikeways[1])
    with zipfile.ZipFile(inputs / (name + ".zip")) as src:
        image, scanned = picture(src), scan(src, name)
    w, n, _, _ = [v * 10 for v in bounds(name)]
    pad = (image.shape[1] - 2000) // 2
    found = defaultdict(lambda: ([], [], []))
    kinds = {}
    for r in graph["roads"] + graph["closed"]:
        if not ground_way(r) or r["highway"] in MINOR:
            continue
        for side in (1, -1):
            at, mid, out, way = rows(r["line"], side)
            col, row = (at[..., 0] - w) // 5 + pad, (at[..., 1] - n) // 5 + pad
            ok = ((col >= 0) & (row >= 0) & (col < image.shape[1]) & (row < image.shape[0])).all(1)
            if not ok.any():
                continue
            key = r["id"].split("/")[0], side
            kinds[key] = r["highway"], r["lanes"]
            seen = np.log1p(image[row[ok].astype(int), col[ok].astype(int)])
            seen = (seen - seen[:, 1:5].mean(1, keepdims=True)).reshape(ok.sum(), -1)
            heights = laser(scanned, mid[ok], out[ok], way[ok])
            found[key][0].extend(np.hstack([seen, heights]).astype(np.float16))
            found[key][1].extend(kerb_distance(mid[ok], out[ok], tree))
            found[key][2].extend(beside(mid[ok], out[ok], heights[:, :len(FINE)], bikes))
    return [(*key, *kinds[key], *map(np.array, rows)) for key, rows in found.items()]


def windows(profiles):
    n = max(len(profiles) - ROWS + 1, 1)
    return np.array([np.median(profiles[i:i + ROWS], 0) for i in range(0, n, 2)])


def features(seen, kinds, highway, lanes):
    """A profile against its own middle, its steps, and what the map says of the road."""
    n, c, f = len(seen), 4 * len(OUT), len(FINE)
    colour, high, light = seen[:, :c].reshape(n, -1, 4), seen[:, c:c + f], seen[:, c + f:]
    said = [lanes, half_width(lanes), *(highway == k for k in kinds)]
    return np.hstack([seen, np.diff(colour, axis=1).reshape(n, -1), high[:, 3:] - high[:, :-3], light[:, 4:] - light[:, :-4],
                      np.tile(np.array(said, np.float32), (n, 1))]).astype(np.float32)


def lesson(sides, kinds):
    x, y = [], []
    for _, _, highway, lanes, profiles, kerb, _ in sides:
        for i in range(0, len(profiles) - ROWS + 1, 2):
            near = kerb[i:i + ROWS]
            if near.max() < KERBED and np.ptp(near) < 8:
                x.append(features(np.median(profiles[i:i + ROWS], 0)[None], kinds, highway, lanes)[0])
                y.append(np.median(near))
    some = np.random.default_rng(0).permutation(len(x))[:LESSONS]
    return np.array([x[i] for i in some]), np.array([y[i] for i in some])


def read(model, sides, kinds):
    """A width for each side, asked of the model in one go."""
    asked = [features(windows(s[4]), kinds, s[2], s[3]) for s in sides]
    said = np.split(model.predict(np.vstack(asked)), np.cumsum([len(a) for a in asked])[:-1])
    return [int(round(np.clip(np.median(g), 20, furthest(s[3])))) for g, s in zip(said, sides)]


def main():
    from sklearn.ensemble import ExtraTreesRegressor

    from ground_stage import read_kerbs, survey
    cli = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    cli.add_argument("out", type=Path)
    cli.add_argument("--bay", type=Path, default=BAY)
    args = cli.parse_args()
    pin = json.loads((Path(__file__).resolve().parent.parent / "sf/pilot/current.json").read_text())["release"]
    graphs = args.bay / "450-city-paint/sf/releases" / pin / "graph"
    inputs = args.bay / "sf-450-city/inputs"
    rows = read_kerbs(args.bay / "raw/city/curbs.geojson")
    city, _ = survey(inputs, {p.stem: json.loads(p.read_bytes()) for p in graphs.glob("*.json")}, rows, {})
    gone = shapely.union_all(city.gone).buffer(1)
    shapely.prepare(gone)
    kerbs = [k.difference(gone) if gone.intersects(k) else k for k in (LineString(p) for _, _, p in rows if len(p) > 1)]
    bikeways = read_bikeways(args.bay / "raw/city/bikeways.json")
    names = sorted(p.stem for p in graphs.glob("*.json"))
    with ProcessPoolExecutor(5) as pool:
        jobs = [pool.submit(look, n, json.loads((graphs / (n + ".json")).read_bytes()), inputs,
                            [k for k in kerbs if k.intersects(shapely.box(*[v * 10 for v in bounds(n)]).buffer(300))], bikeways) for n in names]
        squares = {n: job.result() for n, job in zip(names, jobs)}
    print(sum(map(len, squares.values())), "sides read", flush=True)
    kinds = sorted({s[2] for sides in squares.values() for s in sides})
    fit = lambda sides: ExtraTreesRegressor(200, min_samples_leaf=3, max_features=0.3, n_jobs=6, random_state=0).fit(*lesson(sides, kinds))

    names = np.random.default_rng(0).permutation(sorted(squares))
    held = set(names[: len(names) // 4])
    model = fit([s for n in squares if n not in held for s in squares[n]])
    test = [s for n in held for s in squares[n] if np.isfinite(s[5]).all() and np.median(s[5]) < KERBED]
    truth = np.array([np.median(s[5]) for s in test])
    for label, guess in (("lanes", [half_width(s[3]) for s in test]), ("survey", read(model, test, kinds))):
        off = np.abs(np.array(guess) - truth)
        print(f"{label}: {len(off)} held-out sides, median {np.median(off) / 10:.1f} m off, {np.mean(off <= 20):.0%} within 2 m, bias {np.mean(guess - truth) / 10:+.1f} m")

    model = fit([s for sides in squares.values() for s in sides])
    ways, widened = defaultdict(lambda: ([], [])), 0
    for sides in squares.values():
        bare = [s for s in sides if np.mean(s[5] < KERBED) < 0.7]
        for s, width in zip(bare, read(model, bare, kinds) if bare else ()):
            # A path along most of the side counts: one that only crosses it, or ends, does not. What stands on
            # the road looks like a kerb too soon, never too late, so the far side of the middle is nearer the truth.
            path = int(np.percentile(s[6][s[6] > 0], 75)) if np.mean(s[6] > 0) > 0.5 else 0
            widened += path > width
            ways[s[0]][s[1] < 0].append((max(width, path), len(s[4])))
    table = {way: [round(np.average([g for g, _ in a], weights=[n for _, n in a])) if a else None for a in pair]
             for way, pair in sorted(ways.items())}
    args.out.write_text("{\n" + ",\n".join(f'"{k}": {json.dumps(v)}' for k, v in table.items()) + "\n}\n")
    print(f"{len(table)} ways have a side without a kerb, {widened} sides reach over a bike path")


if __name__ == "__main__":
    main()
