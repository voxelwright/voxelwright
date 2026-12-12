"""Output measurements for the ten SF building decisions. No subjective score."""
from collections import defaultdict
import json
import math

import numpy as np
from PIL import Image, ImageFilter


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


def pixel_index(x, y):
    """Top-left RGB sample for bilinear interpolation at screen coordinates."""
    return np.clip(x-.5, 0, 1918).astype(int), np.clip(y-.5, 0, 1078).astype(int)


class View:
    """The actual High frame and first-hit ranges in metres. Coordinates below are in dm."""
    def __init__(self, root, name):
        self.name = name
        state = json.loads((root / (name+".json")).read_text())
        self.pose = state["live"]["pose"]
        with Image.open(root / (name+".png")) as im:
            if im.size != (1920, 1080) or self.pose["canvas"] != [1920, 1080]:
                raise ValueError(f"{name} needs a native High frame")
            self.rgb = np.asarray(im.convert("RGB"))
        raw = np.fromfile(root / (name+".depth"), "<u2").reshape(540, 960)
        self.depth = (raw & 32767) / 10
        self.displays = (raw & 32768) != 0

    def project(self, f, along, up, out=0):
        p = self.pose
        x = (f["x"] + along*f["nz"] + out*f["nx"])/10 - p["x"]
        y = (f["y"] + up)/10 - p["y"]
        z = (f["z"] - along*f["nx"] + out*f["nz"])/10 - p["z"]
        yaw, pitch = p["yaw"], p["pitch"]
        side = x*math.cos(yaw) + z*math.sin(yaw)
        ahead = x*math.sin(yaw) - z*math.cos(yaw)
        depth = ahead*math.cos(pitch) + y*math.sin(pitch)
        focal = 540/math.tan(math.radians(p["fov"])/2)
        scale = focal / np.maximum(depth, 0.01)
        return (960 + side*scale, 540 - (y*math.cos(pitch)-ahead*math.sin(pitch))*scale,
                np.sqrt(x*x+y*y+z*z), depth)

    def sample(self, x, y, distance, *, behind=3, front=.6, radius=0, guard=False):
        """Bilinear reads at pixel centres. Reject offscreen, foreground and missing hits."""
        visible = (x >= 1) & (x < 1919) & (y >= 1) & (y < 1079)
        i, j = pixel_index(x, y)
        dx, dy = np.clip(x-.5-i, 0, 1), np.clip(y-.5-j, 0, 1)
        # A thin pole can lie *between* two lattice sites and bleed through
        # the low-pass filter. Test the footprint in the native depth buffer.
        # Pillow uses three extended box passes. Bound their combined
        # support in native pixels, plus both non-zero bilinear taps.
        reach = 3*math.ceil(radius) if guard else 0
        left, top = (i-reach)//2, (j-reach)//2
        right, bottom = (i+reach+(dx > 0))//2, (j+reach+(dy > 0))//2
        for row in range(int((bottom-top).max())+1):
            v = np.clip(np.minimum(top+row, bottom), 0, 539)
            for col in range(int((right-left).max())+1):
                u = np.clip(np.minimum(left+col, right), 0, 959)
                observed = self.depth[v, u]
                visible &= (observed >= distance-front) & (observed <= distance+behind)
        dx, dy = dx[..., None], dy[..., None]
        src = self.rgb
        if radius:
            # The blur is in native pixels, before any decimation or perspective sampling.
            margin = max(reach, math.ceil(4*radius)) + 2
            l, t = max(0, i.min()-margin), max(0, j.min()-margin)
            region = src[t:j.max()+margin, l:i.max()+margin]
            src = np.asarray(Image.fromarray(region).filter(ImageFilter.GaussianBlur(float(radius))))
            i, j = i-l, j-t
        rgb = ((1-dy)*((1-dx)*src[j, i] + dx*src[j, i+1]) +
               dy*((1-dx)*src[j+1, i] + dx*src[j+1, i+1]))
        return rgb, visible


def interior(view, f):
    """Keep shop glass clear of signs and street. Include the casing on upper windows."""
    shop = f["form"] == 0
    w = f["width"] - 5 if shop else f["width"] * (0.9 if f["form"] == 11 else 1.1)
    low, high = (7.5, 23.5) if shop else (-1.5, f["height"]+1.5)
    offset = 1.3 if shop else 0.84 if f["form"] == 11 else 1.22
    x, y, d, z = view.project(f, np.array([-w, w, w, -w])/2, np.array([high, high, low, low]), offset)
    if z.min() < 1 or w <= 0 or high <= low or x.max() < 0 or x.min() >= 1920 or y.max() < 0 or y.min() >= 1080:
        return None
    # Reject tiny or grazing-angle windows before expanding the crop.
    width, height = min(x[1]-x[0], x[2]-x[3]), min(y[3]-y[0], y[2]-y[1])
    if width < (80 if shop else 20) or height < (32 if shop else 24):
        return None
    u, v = np.meshgrid(np.linspace(-w/2, w/2, 144 if shop else 48), np.linspace(high, low, 60))
    px, py, distance, _ = view.project(f, u, v, offset)
    reduction = max(width/u.shape[1], height/u.shape[0])
    rgb, mask = view.sample(px, py, distance, radius=.5*reduction if reduction > 1 else 0, guard=True)
    if mask.mean() < 0.7:
        return None
    # Mark only actual visible display glass, not every selected category
    # or a world where the capability was turned on.
    i, j = pixel_index(px, py)
    display = view.displays[j//2, i//2]
    return rgb.astype(np.float32), mask, dict(quad=np.round(np.stack((x, y), axis=1), 1).tolist(),
                                             visible=float(mask.mean()), display=float((mask & display).mean()),
                                             rangeM=float(d.mean()))


def blank_span(row):
    """Largest exposed, opening-free rectangle at cell pitch, including voxel-only glazing."""
    width = math.floor(row["length"])
    floor = min(row["a"], row["b"])
    height = row["top"] - floor
    if height <= 0:
        raise ValueError("No exposed wall on " + row["id"])
    wall = np.arange(height)[:, None] + floor >= np.linspace(row["a"], row["b"], width)
    for f in row["features"]:
        if f["form"] not in (0, 10, 11, 17, 25):
            continue
        half = f["width"]/2
        x0, x1 = math.floor(f["along"]-half), math.ceil(f["along"]+half)
        y = f["y"] - floor
        head = 31 if f["form"] == 0 else f["height"]
        wall[max(0, math.floor(y)):max(0, math.ceil(y+head)), max(0, x0):x1] = False
    for x, y, end in row["glass"]:
        wall[max(0, y-floor):max(0, end-floor), x-1:x+2] = False
    # A full storey by two window bays. Search all qualifying rectangles,
    # so a long thin spandrel cannot eclipse a smaller qualifying blank.
    heights = np.zeros(width, int)
    best = None
    for y, line in enumerate(wall):
        heights = (heights + 1)*line
        stack = []
        for x, h in enumerate(heights.tolist()+[0]):
            start = x
            while stack and stack[-1][1] > h:
                start, tall = stack.pop()
                w = x-start
                if w >= 40 and tall >= 30 and (not best or w*tall > best["areaM2"]*100):
                    best = dict(alongM=start/10, bottomM=(floor+y+1-tall)/10,
                                widthM=w/10, heightM=tall/10, areaM2=w*tall/100)
            if h and (not stack or stack[-1][1] < h):
                stack.append((start, h))
    return dict(id=row["id"], camera=row["camera"], largest=best, totalSolidM2=int(wall.sum())/100)


def hill_rows(lots):
    """Compare features in world height to the change in pavement, including unequal eaves."""
    fronts = [((r["x"]+r["u"])/20, (r["z"]+r["w"])/20,
               r["nx"], r["nz"], r["length"]/10) for r in lots]
    rows, entries, pairs = {}, [], []
    for i, r in enumerate(lots):
        if abs(r["a"]-r["b"]) <= .05*r["length"]:
            continue
        features = r["features"]
        for f in features:
            if f["form"] in (0, 17, 25):
                # Landing height belongs to the flight. Measure the foot of
                # the stair or garage, not the raised door above it.
                entries.append(dict(id=r["id"], camera=r["camera"], **f,
                                    errorM=(f["y"]-f["grade"])/10))
        # Compare the lowest corresponding bands, not an arbitrary upper storey.
        bands = {}
        for key, forms in (("cornice", (13,)), ("base", (24,)), ("sill", (10, 11)),
                           ("entrance", (0, 17, 25))):
            fit = [f for f in features if f["form"] in forms]
            if not fit:
                continue
            def level(f):
                # The cornice profile is fixed relative to its origin.
                # Only the plinth uses the fitted height for the top edge.
                return f["y"] + (f["height"] if key == "base" else 0)
            lowest = min(map(level, fit))
            line = [f for f in fit if level(f) < lowest + r["storey"]*.5]
            bands[key] = (float(np.median([level(f) for f in line])),
                          float(np.median([f["grade"] for f in line])))
        rows[i] = bands
    for i, j in neighbours(fronts):
        if i not in rows or j not in rows:
            continue
        changes = {}
        for band in rows[i]:
            if band not in rows[j]:
                continue
            y, grade = rows[i][band]
            other, at = rows[j][band]
            step, rise = other-y, at-grade
            # Three ordinary risers of grade change, yet less than half
            # that change in the built line (or a step the wrong way).
            changes[band] = dict(stepM=step/10, gradeM=rise/10, errorM=(step-rise)/10,
                                 continuous=abs(rise) >= 5 and abs(step) < .5*abs(rise),
                                 reversed=abs(rise) >= 5 and step*rise < 0)
        pairs.append(dict(a=lots[i]["id"], b=lots[j]["id"], bands=changes))
    return dict(pairs=pairs, approaches=entries)


def structure(lots):
    large = [blank_span(r) for r in lots if r["length"] >= 80 and r["top"]-r["base"] >= 60]
    hill = hill_rows(lots)
    lines = [b for p in hill["pairs"] for b in p["bands"].values()]
    return dict(walls=large, hill=hill, blank=sum(bool(r["largest"]) for r in large),
                continuous=sum(b["continuous"] for b in lines), reversed=sum(b["reversed"] for b in lines),
                offsets=sum(abs(f["errorM"]) > .2 for f in hill["approaches"]))


def wall_examples(view, lots, survey, out):
    """Locate survey findings in the real frame. Some surveyed fronts face away."""
    spans = {w["id"]: w["largest"] for w in survey["walls"] if w["largest"]}
    hills = {p[k] for p in survey["hill"]["pairs"] for k in ("a", "b")}
    examples = []
    for i, r in enumerate(lots):
        if r["camera"] != view.name or (r["id"] not in spans and r["id"] not in hills):
            continue
        # Survey distances increase from the first vertex. Orient the
        # plane accordingly, irrespective of which end is screen left.
        sign = 1 if (r["u"]-r["x"])*r["nz"] > (r["w"]-r["z"])*r["nx"] else -1
        plane = dict(r, y=0)
        def project(start, bottom, width, height):
            u, v = np.meshgrid(np.linspace(start, start+width, 41), np.linspace(bottom+height, bottom, 31))
            x, y, d, z = view.project(plane, sign*u, v)
            _, mask = view.sample(x, y, d, front=2, behind=2)
            mask &= z > 0
            return mask, x, y
        ground = min(r["a"], r["b"])
        mask, x, y = project(0, ground, r["length"], r["top"]-ground)
        if not mask.any():
            continue
        left, top = int(x[mask].min()), int(y[mask].min())
        right, bottom = int(x[mask].max())+1, int(y[mask].max())+1
        item = dict(id=r["id"], camera=view.name, visible=float(mask.mean()), bounds=[left, top, right, bottom])
        if r["id"] in spans:
            s = spans[r["id"]]
            valid, _, _ = project(s["alongM"]*10, s["bottomM"]*10, s["widthM"]*10, s["heightM"]*10)
            item["blankVisible"] = float(valid.mean())
        if right-left >= 40 and bottom-top >= 30:
            item["file"] = f"wall-{i}.png"
            Image.fromarray(view.rgb[top:bottom, left:right]).save(out/item["file"])
        examples.append(item)
    return examples


def cosine(a, b):
    energy = float(np.sum(a*a)*np.sum(b*b))
    return float(np.sum(a*b)/math.sqrt(energy)) if energy else 0.


def inset(mask, radius=1):
    result = mask.copy()
    for dim in (0, 1):
        line = result.copy()
        for d in range(1, radius+1):
            result &= np.roll(line, d, dim) & np.roll(line, -d, dim)
    result[:radius] = result[-radius:] = False
    result[:, :radius] = result[:, -radius:] = False
    return result


def layout(rgb, mask, shop):
    """Edge location and orientation, independent of paint and absolute exposure."""
    lum = luma(rgb)
    mask = mask.copy()
    if shop:
        # Mask the long vertical posts in the glass. A common frame must
        # not stand in for matching objects behind it.
        mid = np.median(lum, axis=0)
        posts = mid < .65*np.maximum(np.roll(mid, -6), np.roll(mid, 6))
        mask[:, posts] = False
    else:
        # Fine overhead lines can be composited without writing depth.
        # Remove narrow dark ridges that cross most of the opening.
        dark = lum + 5 < .65*np.minimum(np.roll(lum, 3, 0), np.roll(lum, -3, 0))
        dark[:3] = dark[-3:] = False
        crossing = np.logical_or.reduce([np.roll(dark, d, 0) for d in range(-2, 3)]).mean(axis=1) > .5
        mask[crossing] = False
    mask = inset(mask)
    # Pool signed central differences over small neighbourhoods. A bright
    # lamp can contribute only its own footprint, not the whole decision.
    dy, dx = np.gradient(lum)
    edges = np.maximum(0, np.stack([dy, -dy, dx, -dx], axis=-1))
    edges = np.minimum(edges, 20)
    edges[~mask] = 0
    return edges, mask


def compare_layout(a, b, shop):
    """Allow small parallax shifts, comparing only jointly visible evidence."""
    (ea, ma), (eb, mb) = a, b
    # Each band needs its own support. Register horizontal and vertical
    # displacement of about a tenth of a display, or one small sash offset.
    best = None
    fixtures = [dict(correlation=0.) for _ in range(3)]
    bands = (slice(0, 4), slice(4, 9), slice(9, 15))
    for dy in (-3, 0, 3):
        for dx in (range(-12, 13, 3) if shop else (-3, 0, 3)):
            mask = ma & np.roll(mb, (dy, dx), (0, 1))
            if dy > 0:
                mask[:dy] = False
            elif dy < 0:
                mask[dy:] = False
            if dx > 0:
                mask[:, :dx] = False
            elif dx < 0:
                mask[:, dx:] = False
            if mask.mean() < .35:
                continue
            shifted = np.roll(eb, (dy, dx), (0, 1))
            def pool(e):
                return (e*mask[..., None]).reshape(15, 4, -1, 4, 4).mean(axis=(1, 3))
            first, second = pool(ea), pool(shifted)
            # Unsupported patches cannot become distinct by going blank.
            if min(np.mean(first**2), np.mean(second**2)) < 1:
                continue
            if not shop and any(np.mean(e[s]**2) < 1 for e in (first, second) for s in (bands[0], bands[-1])):
                continue  # no usable head or sill in one of the two windows
            if shop:
                # Pendants, stock and foreground objects lie at different
                # depths. They need not shift together when seen obliquely.
                # Keep at least two thirds of the display in each search.
                for i, s in enumerate(bands):
                    for x in (0, 6, 12):
                        left, right = first[s, x:x+24], second[s, x:x+24]
                        if min(np.mean(left**2), np.mean(right**2)) < 1:
                            continue
                        agreement = cosine(left, right)
                        if agreement > fixtures[i]["correlation"]:
                            fixtures[i] = dict(correlation=agreement, shift=[dx, dy], start=x*4)
            match = cosine(first, second)
            if best is None or match > best["correlation"]:
                best = dict(correlation=match, bands=[cosine(first[s], second[s]) for s in bands],
                            shift=[dx, dy], overlap=float(mask.mean()), repeated=match >= math.sqrt(.5))
    if shop and best:
        best["fixtures"] = fixtures
        common = [f["shift"] for f in fixtures if f["correlation"] >= math.sqrt(.5)]
        close = any(abs(a[0]-b[0]) <= 6 and abs(a[1]-b[1]) <= 3
                    for i, a in enumerate(common) for b in common[i+1:])
        best["repeated"] = (best["repeated"] and sum(v >= .5 for v in best["bands"]) >= 2) or close
    elif best:
        # A universal centre rail cannot show that heads and sills repeat.
        first, _, last = best["bands"]
        best["repeated"] &= min(first, last) >= .5
    return best


def matched_detail(near, far, mask):
    """Credit signed changes at the same locations, never total edge density."""
    # One-pixel margin for the filter footprint and another for differences.
    valid = inset(mask, 2)
    a = np.stack(np.gradient(luma(near)), axis=-1)[valid]
    field = np.stack(np.gradient(luma(far)), axis=-1)
    field[~inset(mask)] = 0
    # Allow one residual sample of registration for the complete face.
    # Never choose offsets edge by edge, or change the reference set.
    best, shift = field[valid], [0, 0]
    unregistered = score = cosine(a, best)
    for dy in (-1, 0, 1):
        for dx in (-1, 0, 1):
            candidate = np.roll(field, (dy, dx), (0, 1))[valid]
            agreement = cosine(a, candidate)
            if agreement > score:
                score, best, shift = agreement, candidate, [dx, dy]
    signal = np.linalg.norm(a, axis=1)
    # 12 display levels across a two-sample step. Flat near patches and
    # silhouettes are not evidence for or against retention.
    reference = signal >= 6
    strength = np.linalg.norm(best, axis=1)
    dot = (a*best).sum(axis=1)
    aligned = (dot > math.sqrt(.5)*signal*strength) & (strength >= .5*signal)
    count, kept = int(reference.sum()), int((reference & aligned).sum())
    return dict(valid=len(a), reference=count, retained=kept, share=kept/count if count else None,
                correlation=score, shift=shift, unregistered=unregistered,
                unmatched=int(((strength >= 6) & ~reference).sum()))


def relief(view, face, u, v, x, y, distance, mask):
    """Unproject each near hit to the actual bay or recess in wall coordinates."""
    camera = view.pose
    i, j = pixel_index(x, y)
    ratio = np.where(mask, view.depth[j//2, i//2]/distance - 1, 0)
    dx = face["x"] - 10*camera["x"] + u*face["nz"]
    dz = face["z"] - 10*camera["z"] - u*face["nx"]
    dy = face["y"] - 10*camera["y"] + v
    return (u + ratio*(dx*face["nz"] - dz*face["nx"]), v + ratio*dy,
            ratio*(dx*face["nx"] + dz*face["nz"]))


def distance_faces(near, far, lots, out):
    """Sample the same upper wall on a common 20 cm lattice at both distances."""
    records = []
    for i, r in enumerate(lots):
        face = dict(x=(r["x"]+r["u"])/2, z=(r["z"]+r["w"])/2,
                    y=r["base"], nx=r["nx"], nz=r["nz"])
        w, h = int(r["length"]/2), int((r["top"]-r["base"]-30)/2)
        if w < 10 or h < 10:
            continue
        u, v = np.meshgrid(2*np.arange(w)+1-w, 30+2*np.arange(h)[::-1]+1)
        samples, masks, ranges, pitches = [], [], [], []
        for view in (near, far):
            x, y, d, z = view.project(face, u, v)
            if z.min() <= 0 or x.max() < 0 or x.min() > 1920:
                break
            pitch = [float(np.median(np.abs(np.diff(t, axis=axis)))) for t, axis in ((x, 1), (y, 0))]
            if min(pitch) < 1:  # foreshortened below a native pixel
                break
            if view is far and samples:
                x, y, d, z = view.project(face, *surface)
            pixels, mask = view.sample(x, y, d, front=2, behind=2, radius=.8*max(pitch), guard=True)
            if not samples:
                surface = relief(view, face, u, v, x, y, d, mask)
            samples.append(pixels)
            masks.append(mask)
            ranges.append(float(d.mean()))
            pitches.append(pitch)
        if len(samples) != 2 or not (25 <= ranges[0] <= 45 and 100 <= ranges[1] <= 300):
            continue
        mask = masks[0] & masks[1]
        result = matched_detail(*samples, mask)
        file = f"distance-{i}.png"
        Image.fromarray(np.hstack([np.where(mask[..., None], p, 0) for p in samples]).astype(np.uint8)).save(out/file)
        records.append(dict(id=r["id"], rangeM=ranges, pixelsPerSample=pitches, file=file,
                            reliefM=float(np.abs(surface[2]).max()/10),
                            sites=mask.size, visible=[int(m.sum()) for m in masks], **result))
    return records


def row_pairs(fronts, crops):
    """Keep rejected attempts, stopping at the nearest usable aperture on the right."""
    for i, f in enumerate(fronts):
        candidates = []
        for j, g in enumerate(fronts):
            if bool(f["form"]) != bool(g["form"]) or abs(f["y"]-g["y"]) > 12:
                continue
            if f["nx"]*g["nx"] + f["nz"]*g["nz"] < .94:
                continue
            dx, dz = g["x"]-f["x"], g["z"]-f["z"]
            if abs(dx*f["nx"] + dz*f["nz"]) > 18:
                continue
            along = dx*f["nz"] - dz*f["nx"]
            if 5 < along <= (f["width"]+g["width"])/2 + 70:
                candidates.append((along, j))
        for skipped, (_, j) in enumerate(sorted(candidates)):
            match = compare_layout(crops[i], crops[j], not f["form"])
            yield i, j, skipped, match
            if match is not None:
                break


def rendered_rows(root, apertures, out, lots, survey):
    crops, pairs, coverage = {}, [], {}
    upper = []

    def compare(a, b, kind, camera):
        result = compare_layout(crops[a], crops[b], kind not in ("upper", "neighbours"))
        pairs.append(dict(a=a, b=b, kind=kind, camera=camera, match=result))

    # Keep the two Union slots tied to the view. A distant third display
    # must not silently replace the missing neighbour in this comparison.
    targets = {"union": (700, 1080), "union-rain": (700, 1080), "grant": (380,)}
    slots = {}
    for name, candidates in apertures.items():
        view = View(root, name)
        faces, regions = [], []
        for f in candidates:
            if f["form"] and f["y"] + f["height"]/2 <= view.pose["y"]*10:
                continue
            patch = interior(view, f)
            if patch is None:
                continue
            rgb, mask, raw = patch
            shop = not f["form"]
            file = f"{name}-{len(faces)}.png"
            edges, support = layout(rgb, mask, shop)
            crops[file] = edges, support
            Image.fromarray(np.where(support[..., None], rgb, 0).astype(np.uint8)).save(out/file)
            regions.append(dict(file=file, face=f, support=float(support.mean()), **raw))
            faces.append(f)
            if not shop and f["lot"]:
                upper.append((name, f["lot"], file))
        coverage[name] = dict(candidates=len(candidates), regions=regions,
                              displayHits=int(view.displays.sum()),
                              walls=wall_examples(view, lots, survey, out))
        for i, j, skipped, match in row_pairs(faces, [crops[r["file"]] for r in regions]):
            a, b = faces[i].get("lot"), faces[j].get("lot")
            kind = "neighbours" if a and b and a != b else "upper"
            pairs.append(dict(a=regions[i]["file"], b=regions[j]["file"], camera=name, skipped=skipped,
                              kind=kind if faces[i]["form"] else "shop", match=match))
        if name in targets:
            picks = []
            for x in targets[name]:
                matches = [p for p in regions if not p["face"]["form"] and
                           min(u for u, _ in p["quad"]) <= x <= max(u for u, _ in p["quad"])]
                picks.append(matches[0]["file"] if len(matches) == 1 else None)
            slots[name] = picks
            if len(picks) == 2 and all(picks) and picks[0] != picks[1]:
                compare(*picks, name, name)
    # Independent cameras see the same shelf, pendant row and plant on the
    # default page even when the florist has no display at all.
    if slots["union"][0] and slots["grant"][0]:
        compare(slots["union"][0], slots["grant"][0], "crossStreet", "union/grant")
    # A known positive control from actual frames. The same display should
    # register across relighting, never count it as a neighbouring repeat.
    day, wet = slots["union"][0], slots["union-rain"][0]
    control = compare_layout(crops[day], crops[wet], True) if day and wet else None
    # Estimate how common the same pattern is outside the row. These
    # unrelated lots can still share genuine windows. Never label a whole
    # house copied on the strength of a matching pair of windows.
    unrelated = []
    for i, (name, lot, a) in enumerate(upper):
        other, parent, b = upper[(i+len(upper)//2) % len(upper)]
        if name != other and lot != parent and a < b:
            unrelated.append(dict(a=a, b=b, match=compare_layout(crops[a], crops[b], False)))
    return dict(views=coverage, slots=slots, pairs=pairs, relighting=control, unrelated=unrelated)


def assess(structural, rows, distance):
    missing, failures = [], []
    if not rows["relighting"] or not rows["relighting"]["repeated"]:
        missing.append("Union day and wet-night control did not register")
    for name in ("union", "grant"):
        if not any(p["camera"] == name and p["kind"] in ("neighbours", "upper") and p["match"]
                   for p in rows["pairs"]):
            missing.append(f"No usable upper row on {name}")
    if not any(p["match"] for p in rows["unrelated"]):
        missing.append("No comparison between unrelated lots")
    for kind in ("neighbours", "upper", "shop", "union", "union-rain", "crossStreet"):
        results = [p["match"] for p in rows["pairs"] if p["kind"] == kind and p["match"]]
        repeats = sum(p["repeated"] for p in results)
        if not results:
            missing.append(f"No usable {kind} comparison")
        elif repeats:
            failures.append(f"{kind} repeated in {repeats}/{len(results)} comparisons")
    if not structural["walls"]:
        missing.append("No large walls")
    if structural["blank"]:
        failures.append(f'{structural["blank"]} surveyed walls with blank spans, '
                        f'{structural["visibleBlank"]} at least half visible')
    hill = structural["hill"]
    for band in ("entrance", "sill", "base", "cornice"):
        bands = [p["bands"][band] for p in hill["pairs"] if band in p["bands"]]
        if not any(abs(item["gradeM"]) >= .5 for item in bands):
            missing.append(f"No sloping {band} pairs")
        # An extra storey downhill can reverse the eave legitimately.
        bad = sum(item["continuous"] or (band != "cornice" and item["reversed"]) for item in bands)
        if bad:
            failures.append(f"{band} does not step with grade in {bad}/{len(bands)} pairs")
    if not hill["approaches"]:
        missing.append("No fitted hill entrances")
    if structural["offsets"]:
        failures.append(f'{structural["offsets"]} entrance approaches exceed one step')
    # Require several independent faces, with at least a square metre of
    # resolvable structure each at the common five samples per metre.
    supported = [r for r in distance if r["reference"] >= 25]
    if len(supported) < 3:
        missing.append("Fewer than three matched distance faces")
    lost = sum(r["share"] < .5 or r["correlation"] < .5 for r in supported)
    if lost:
        failures.append(f"Lost facade detail on {lost}/{len(supported)} matched faces")
    return dict(missing=missing, failures=failures)


def facade_checks(root, data, out=None):
    out = out or root/"examples"
    out.mkdir()
    structural = structure(data["lots"])
    rows = rendered_rows(root, data["apertures"], out, data["lots"], structural)
    structural["visibleBlank"] = sum(w.get("blankVisible", 0) >= .5 for v in rows["views"].values()
                                     for w in v["walls"])
    park = [r for r in data["lots"] if r["camera"] == "Painted Ladies"]
    distance = distance_faces(View(root, "park-near"), View(root, "park-far"), park, out)
    return dict(rows=rows, structure=structural, distance=distance, distanceCandidates=len(park),
                **assess(structural, rows, distance))
