"""Output measurements for the ten SF building decisions. No subjective score."""
from collections import defaultdict
import math

import numpy as np
from PIL import Image


def neighbours(fronts):
    """One nearest neighbour along the same side of a street, once per pair.
    Front coordinates and widths in metres. Reject corners and cross streets.
    """
    grid = defaultdict(list)
    for i, (x, z, *_) in enumerate(fronts):
        grid[x//32, z//32].append(i)
    for i, (x, z, nx, nz, width) in enumerate(fronts):
        best = math.inf
        for a in range(-1, 2):
            for b in range(-1, 2):
                for j in grid.get((x//32+a, z//32+b), ()):
                    u, w, mx, mz, other = fronts[j]
                    dx, dz = u-x, w-z
                    side = dx*nx + dz*nz
                    along = dx*nz - dz*nx
                    if (nx*mx+nz*mz > 0.94 and abs(side) <= 3 and
                            0.5 < along < best and along <= min(32, (width+other)/2+5)):
                        best, found = along, j
        if best < math.inf:
            yield i, found


def signature(r):
    return r["storey"], r["module"], r["cornice"], r["colours"]


def geometry(lots, shops):
    fronts = [((r["x"]+r["u"])/20, (r["z"]+r["w"])/20,
               r["nx"], r["nz"], r["length"]/10)
              for r in lots]
    links = list(neighbours(fronts))
    same = {i:j for i, j in links if signature(lots[i]) == signature(lots[j])}
    same_shape = sum(signature(lots[i])[:3] == signature(lots[j])[:3] for i, j in links)
    longest = 1
    for start in same:
        run = {start}
        while start in same and same[start] not in run:
            start = same[start]
            run.add(start)
        longest = max(longest, len(run))

    def slope(r):
        return abs(r["a"]-r["b"]) > 0.05*r["length"]

    steep = [r for r in lots if slope(r) and r["residential"]]
    steps = [abs(lots[i]["top"]-lots[j]["top"])/10 for i, j in links
             if slope(lots[i]) and slope(lots[j])]
    # The fitted foundation is clipped to the local grade. Subtract its dressed
    # height from the exposed base to isolate the remaining plain wall.
    bases = [max(0, r["base"] - min(r["a"], r["b"]) - r["stone"])/10 for r in steep]
    large = [r for r in lots if r["length"] >= 80 and r["top"]-r["base"] >= 60]
    blank = sum(not r["hasOpening"] for r in large)
    roof_m = sum(r["length"] for r in lots)/10
    caps = sum(r["cornice"] > 0 for r in lots)
    pairs = [(shops[i], shops[j]) for i, j in neighbours([
        (s["x"], s["z"], s["nx"], s["nz"], s["width"]) for s in shops])]
    repeat = sum(a["category"] == b["category"] or
                 (a["room"] is not None and a["room"] == b["room"]) for a, b in pairs)
    if not (links and steps and steep and large and pairs):
        raise ValueError("Incomplete street sample. Check release, Style C core and panel poses.")
    raised = sum(r["raised"] for r in steep)
    return {
        "Separate houses": dict(longestRun=longest, identicalPairs=len(same), sameShapePairs=same_shape, pairs=len(links)),
        "Hill stepping": dict(pairs=len(steps), medianStepM=float(np.median(steps)),
                              levelPairs=steps.count(0), maxPlainBaseM=max(bases)),
        "Shops": dict(repeated=repeat, pairs=len(pairs), share=repeat/len(pairs)),
        "Rooflines": dict(cornicesPer100m=caps*100/roof_m, largeWalls=len(large),
                          blank=blank, blankShare=blank/len(large)),
        "Entrances": dict(raised=raised, slopedLots=len(steep), share=raised/len(steep)),
    }


def luma(rgb):
    return rgb @ np.array([0.2126, 0.7152, 0.0722], dtype=np.float32)


def sv(rgb):
    v = rgb.max(axis=-1)
    return np.stack((1 - rgb.min(axis=-1)/np.maximum(v, 1e-6), v), axis=-1)


def wall_pixels(rgb, visibility, palette):
    material, colour, distance, pane = visibility.transpose(2, 0, 1)
    wall = (material >= 7) & (material <= 9) & (pane == 0)
    # One point in every 4x4 square. Measure detail at native pixel pitch.
    y, x = np.nonzero(wall | (material == 11))
    d = distance[y, x].astype(float)*2
    y, x = 4*y+2, 4*x+2
    lum = luma(rgb)
    centre = lum[y, x]
    adjacent = np.stack([lum[y+dy, x+dx] for dx, dy in ((0,-1), (-1,0), (1,0), (0,1))])
    contrast = np.max(np.abs(adjacent-centre), axis=0)
    # Keep edges for the distance test. For paint, require the same material
    # and tint 4 px away in four directions, clear of trim and window edges.
    field = wall & (colour != 0)
    for axis in (0, 1):
        for shift in (-1, 1):
            field &= np.roll(wall, shift, axis) & (np.roll(colour, shift, axis) == colour)
            field &= np.roll(material, shift, axis) == material
    field[[0, -1], :] = False
    field[:, [0, -1]] = False
    keep = field[y//4, x//4] & (d <= 40)
    grain = (centre - adjacent.mean(axis=0))[keep]
    keep &= contrast < 20  # Exclude edges for paint only, never censor strong grain.
    paint = sv(rgb[y[keep], x[keep]]/255)
    target = sv(palette[colour[y[keep]//4, x[keep]//4]])
    return grain, contrast[(26 <= d) & (d <= 34)], contrast[(100 <= d) & (d <= 300)], paint, target


def jagged(rgb):
    # Follow the actual top of the angled brick wall, not the smooth roof mesh.
    # Two unobstructed spans either side of the projecting upper sash. A jump
    # in chroma separates brick from the grey soffit even in its shadow.
    chroma = rgb.max(axis=-1) - rgb.min(axis=-1)
    residuals = []
    for x in (np.arange(1174, 1211), np.arange(1276, 1301)):
        line = np.rint(163 + 0.412*(x-1172)).astype(int)
        y = line + np.arange(-6, 7)[:, None]
        strength = chroma[y+1, x] - chroma[y-1, x]
        if np.median(strength.max(axis=0)) < 12:
            raise ValueError("Lost the angled brick wall in the hillside view")
        edge = line + strength.argmax(axis=0) - 6
        residuals.extend(edge - np.polyval(np.polyfit(x, edge, 1), x))
    return float(np.std(residuals))


# Centres of the upper lights, away from mullions, on the two sides of Grant.
ROWS = [
    [(135, 103), (538, 212)],
    [(862, 407), (981, 389), (1065, 392), (1118, 419)],
    [(862, 546), (981, 539), (1069, 542), (1122, 553)],
    [(1678, 253), (1803, 207), (1874, 182)],
    [(1631, 346), (1697, 388), (1832, 354), (1903, 331)],
    [(1658, 564), (1722, 523), (1859, 510)],
]


def windows(day, night):
    def sample(frame, row):
        return np.array([np.median(frame[y-5:y+6, x-4:x+5], axis=(0, 1)) for x, y in row])
    variance = [float(sample(day, row).var(axis=0).mean()) for row in ROWS]
    panes = np.concatenate([sample(night, row) for row in ROWS])
    # Estimate occupied panes from the night image. A cool lamp can be
    # blue-led, but saturated blue street reflections are bright as well.
    lit = int(np.sum((luma(panes) >= 70) & (panes[:, 0] * 2 >= panes[:, 2])))
    return dict(rowVarianceRGB=variance, meanVariance=float(np.mean(variance)),
                lit=lit, windows=len(panes), litShare=lit/len(panes))


def pixels(root, palette):
    def frame(name):
        with Image.open(root / (name + ".png")) as image:
            if image.size != (1920, 1080):
                raise ValueError(f"{name} must be 1920x1080")
            return np.asarray(image.convert("RGB"), np.float32)

    table = np.asarray(palette).reshape(-1, 4)[:, :3] ** (1/2.2)
    samples = []
    for name in ("columbus", "grant", "hill-day-car", "homes"):
        vis = np.fromfile(root / (name + ".walls"), np.uint8).reshape(270, 480, 4)
        samples.append(wall_pixels(frame(name), vis, table))
    grain, near, far, paint, target = map(np.concatenate, zip(*samples))
    if min(len(grain), len(near), len(far), len(paint)) == 0:
        raise ValueError("Missing wall pixels. Check visibility buffer and render scale.")
    near_edges, far_edges = float(np.mean(near > 12)), float(np.mean(far > 12))
    brick = frame("homes")
    homes = luma(brick)
    if not near_edges:
        raise ValueError("No reference edges at 30 m")
    # Red brick pier beneath the cap versus the same pier in open light.
    shadow = homes[178:190, 1180:1196].mean()
    light = homes[228:245, 1180:1196].mean()
    iron = homes[401:685, 692:743]
    return {
        "Walls": dict(grainRms=float(np.sqrt(np.mean(grain**2))), edgeResidualPx=jagged(brick), samples=len(grain)),
        "Distance": dict(nearShare=near_edges, farShare=far_edges, ratio=far_edges/near_edges,
                         nearSamples=len(near), farSamples=len(far)),
        "Windows": windows(frame("grant"), frame("rain")),
        "Colour": dict(wallSV=paint.mean(axis=0).tolist(), paletteSV=target.mean(axis=0).tolist(),
                       corniceDrop=float(light-shadow)),
        "Ironwork": dict(darkShare=float(np.mean(iron < 65)), pixels=iron.size),
    }
