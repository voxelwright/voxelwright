"""How many steps a roof scan shows in a building, how high and how far in (#2580). Measure only: the building's style
designs it (`engine/core/src/houses/`).

There is always an answer. The roof survey is split into the few levels that explain it best, and each level becomes the
simplest plan that covers it: the wall below it, or straight walls along the building's own axes. Where the scan has
gaps, noise or a neighbour's roof in it, the volume is made up from the footprint and the height instead.

Coordinates are world decimetres, heights are over the building's base. A tier is {parent, top, ring}. The first has an
empty ring and stands on the outline itself.
"""
import math

import cv2
import numpy as np
import shapely
from shapely import affinity

from tower_sites import areas

STEP = 5  # the survey's grid
MAX_TIERS = 8
MAX_RING = 120
PLANT = 90  # the highest a small part of the roof can stand over its deck and still be plant
NOISE = 12  # a kerb, a duct or a sample's error
LEVEL = 2.0  # what one more level has to put right, in dm over the whole plan
CORNER = 0.007  # and what one more corner has to, as a share of the plan


# ── The survey of one roof ──
def filled(heights, seen, inside, base):
    """The roof over every column. A gap takes the roof beside it, and a spike or hole of a few samples goes."""
    known = seen & inside & (heights >= base - 30)
    if known.sum() < 12:
        return None
    _, labels = cv2.distanceTransformWithLabels((~known).astype("u1"), cv2.DIST_L2, 5, labelType=cv2.DIST_LABEL_PIXEL)
    value = np.zeros(labels.max() + 1, "f4")
    value[labels[known]] = heights[known]
    out = np.where(known, heights, value[labels]).astype("f4") - base
    return cv2.medianBlur(cv2.medianBlur(np.maximum(out, 0), 5), 5)


def broad(mask, thick):
    """What of a mask is at least so many samples thick, with its own corners. The strip of a neighbour's roof goes."""
    pad = thick + 2
    disc = lambda n: cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (n, n))
    whole_ = cv2.morphologyEx(np.pad(mask.astype("u1"), pad), cv2.MORPH_CLOSE, disc(5))
    heart = cv2.morphologyEx(whole_, cv2.MORPH_OPEN, disc(thick))
    return (cv2.dilate(heart, disc(thick // 2 * 2 + 1)) & whole_)[pad:-pad, pad:-pad]


def split(h, most=6):
    """The levels that explain these heights best, lowest first, by the least total miss. A miss within `NOISE` is none."""
    top = int(h.max() // 10) + 1
    hist = np.bincount(np.minimum(h // 10, top).astype(int), minlength=top + 1).astype(float)
    at = np.flatnonzero(hist)
    n, w = len(at), hist[at] / hist.sum()
    mid = at * 10.0 + 5
    # cost[i, j]: one level for bins i..j, at their weighted middle.
    cost, level = np.zeros((n, n)), np.zeros((n, n))
    total = np.concatenate([[0], np.cumsum(w)])
    for i in range(n):
        for j in range(i, n):
            m = i + int(np.searchsorted(total[i + 1:j + 2] - total[i], (total[j + 1] - total[i]) / 2))
            level[i, j] = mid[min(m, j)]
            cost[i, j] = (w[i:j + 1] * np.maximum(np.abs(mid[i:j + 1] - level[i, j]) - NOISE, 0)).sum()
    best = [(cost[0, j], [(0, j)]) for j in range(n)]
    answer = best[-1][0] + LEVEL, best[-1][1]
    for k in range(2, most + 1):
        best = [min(((best[i - 1][0] + cost[i, j], best[i - 1][1] + [(i, j)]) for i in range(k - 1, j + 1)), key=lambda v: v[0],
                    default=(math.inf, [])) for j in range(n)]
        if best[-1][0] + k * LEVEL < answer[0]:
            answer = best[-1][0] + k * LEVEL, best[-1][1]
    return [(at[i] * 10, float(level[i, j])) for i, j in answer[1]]


# ── Areas ──
def biggest(shape):
    return max(areas(shape), key=lambda p: p.area, default=shapely.Polygon())


def area_of(mask, x0, z0, cell=STEP):
    """The columns of a mask as areas."""
    n = 4
    contours, tree = cv2.findContours(np.pad(np.kron(mask.astype("u1"), np.ones((n, n), "u1")), 1), cv2.RETR_CCOMP, cv2.CHAIN_APPROX_SIMPLE)
    if tree is None:
        return shapely.Polygon()
    ring = lambda c: shapely.make_valid(shapely.Polygon((c[:, 0, :] - 0.5) * (cell / n) + [x0, z0]))
    out = shapely.union_all(np.array([ring(c) for c, t in zip(contours, tree[0]) if len(c) > 2 and t[3] < 0] or [shapely.Polygon()], dtype=object))
    out = out.buffer(cell / n / 2, join_style="mitre")
    for c, t in zip(contours, tree[0]):
        if len(c) > 2 and t[3] >= 0:
            out = out.difference(ring(c).buffer(-cell / n / 2, join_style="mitre"))
    return out


def mask_of(shape, x0, z0, w, h, cell=STEP):
    out = np.zeros((h, w), "u1")
    for part in shapely.get_parts(shape):
        if part.geom_type != "Polygon":
            continue
        put = lambda r: [np.round(((shapely.get_coordinates(r) - [x0, z0]) / cell - 0.5) * 16).astype("i4")]
        cv2.fillPoly(out, put(part.exterior), 1, shift=4)
        for hole in part.interiors:
            cv2.fillPoly(out, put(hole), 0, shift=4)
    return out.astype(bool)


def axes_of(shape):
    """The directions its walls run in, in radians, the strongest first."""
    ring = shapely.get_coordinates(biggest(shape).exterior)
    d = np.diff(ring, axis=0)
    long = np.hypot(d[:, 0], d[:, 1])
    a = np.degrees(np.arctan2(d[:, 1], d[:, 0])) % 90
    away = lambda t: np.minimum(np.abs(a - t), 90 - np.abs(a - t))
    found = []
    for _ in range(2):
        t = max(np.unique(np.round(a, 1)), key=lambda t: float((long * (away(t) < 2.5) * all_apart(a, found)).sum()))
        near = (away(t) < 2.5) & all_apart(a, found)
        if long[near].sum() < (0.05 if not found else 0.2) * long.sum():
            break
        turn = (a[near] - t + 45) % 90 - 45
        found.append(float(t + (turn * long[near]).sum() / long[near].sum()))
    return [math.radians(t) for t in found] or [0.0]


def all_apart(a, found):
    out = np.ones(len(a), bool)
    for t in found:
        out &= np.minimum(np.abs(a - t), 90 - np.abs(a - t)) > 6
    return out


# ── Plans ──
def walls_in(mask, need, gap, most, snap=()):
    """Where the edge of a mask runs longest across each axis, in columns, `gap` apart at the least. Ends always count.
    A wall within half a gap of one in `snap` is that wall."""
    edge = np.abs(np.diff(np.pad(mask, ((0, 0), (1, 1))).astype("i1"), axis=1)).sum(0).astype("f4")
    run = np.convolve(edge, [0.7, 1, 0.7], "same")
    solid = np.flatnonzero(mask.sum(0) >= max(2, 0.12 * mask.any(1).sum()))
    if not len(solid):
        return []
    onto = lambda k: min((v for v in snap if abs(v - k) <= 5), key=lambda v: abs(v - k), default=k)
    taken = [onto(int(solid[0])), onto(int(solid[-1]) + 1)]
    for k in np.argsort(-run):
        if run[k] < need or len(taken) >= most:
            break
        k = onto(int(k))
        if taken[0] < k < taken[1] and all(abs(k - t) >= gap for t in taken):
            taken.append(k)
    return sorted(set(taken))


def straight(region, parent, turn, about, apart):
    """The region in straight walls along two axes. Walls stand where its edge runs longest, `apart` at the least."""
    turned, under = (affinity.rotate(s, -turn, origin=about, use_radians=True) for s in (region, parent))
    x0, z0, x1, z1 = under.bounds
    x0, z0 = x0 - STEP, z0 - STEP
    w, h = int((x1 - x0) / STEP) + 3, int((z1 - z0) / STEP) + 3
    mask, below = mask_of(turned, x0, z0, w, h), mask_of(under, x0, z0, w, h)
    gap = max(2, round(apart / STEP))
    xs, zs = (walls_in(m, max(5, 0.8 * gap, 0.2 * m.any(1).sum()), gap, 10, walls_in(p, 7, 3, 24)) for m, p in ((mask, below), (mask.T, below.T)))
    total = np.pad(np.cumsum(np.cumsum(mask.astype("i4"), 0), 1), ((1, 0), (1, 0)))
    parts = [shapely.box(x0 + a * STEP, z0 + c * STEP, x0 + b * STEP, z0 + d * STEP)
             for a, b in zip(xs, xs[1:]) for c, d in zip(zs, zs[1:])
             if 2 * (total[d, b] - total[c, b] - total[d, a] + total[c, a]) > (b - a) * (d - c)]
    if not parts:
        return shapely.Polygon()
    plan = biggest(shapely.union_all(np.array(parts, dtype=object))).simplify(0)
    return affinity.rotate(shapely.Polygon(plan.exterior), turn, origin=about, use_radians=True)


def plan_of(region, parent, turns, about):
    """The simplest plan for one level. Every corner earns its place against the ground it gets right."""
    region = biggest(region)
    if region.is_empty:
        return None
    size = region.area
    options = [parent]
    for depth in (8, 15, 25, 40, 60, 80):
        stepped = biggest(parent.buffer(-depth, join_style="mitre", mitre_limit=2.5))
        if stepped.area < 0.7 * size:
            break
        options.append(stepped.simplify(2))
    box = shapely.get_coordinates(region.minimum_rotated_rectangle)
    lean = math.atan2(box[1][1] - box[0][1], box[1][0] - box[0][0]) % (math.pi / 2)
    apart = lambda a, b: min(abs(a - b), math.pi / 2 - abs(a - b))
    tilts = [*turns, lean] if all(apart(lean, t) > 0.12 for t in turns) else turns
    for turn in tilts:
        options += [straight(region, parent, turn, about, gap) for gap in (20, 40, 80)]
    hull = region.convex_hull
    if hull.area < 1.1 * size:
        # A round or cut-off shaft. Out to the wall below it where that is near, and its own few corners elsewhere.
        options += [hull.simplify(d).buffer(e, join_style="mitre") for d in (5, 14, 30) for e in (3, 14)]
    best = None
    for k, option in enumerate(options):
        option = biggest(shapely.make_valid(option).intersection(parent)) if k else option
        if option.area < 80:
            continue
        ring = shapely.Polygon(option.exterior)
        for slack in (1, 3, 6, 10, 16):
            if len(ring.exterior.coords) - 1 <= MAX_RING:
                break
            ring = biggest(shapely.make_valid(ring.simplify(slack)))
        if len(ring.exterior.coords) - 1 > MAX_RING:
            continue
        # Corners it shares with the wall below are not its own.
        corners = shapely.points(shapely.get_coordinates(ring.simplify(3).exterior)[:-1])
        own = int((shapely.distance(parent.exterior, corners) > 1).sum())
        miss = ring.symmetric_difference(region).area / size + CORNER * own
        if best is None or miss < best[0]:
            best = miss, ring
    return best[1] if best else None


def round_court(region, turn):
    """A plan round a court cannot be one ring. A light well closes, a real court parts the plan in two."""
    region = biggest(region)
    courts = [w for w in map(shapely.Polygon, region.interiors) if w.area > 12000 and not w.buffer(-40).is_empty]
    if not courts:
        return [shapely.Polygon(region.exterior)]
    court = max(courts, key=lambda w: w.area)
    rest, c, far = shapely.Polygon(region.exterior).difference(court), court.centroid, 6000
    ux, uz = math.cos(turn) * far, math.sin(turn) * far
    halves = []
    for s in (1, -1):
        half = shapely.Polygon([(c.x - ux, c.y - uz), (c.x + ux, c.y + uz), (c.x + ux - uz * s, c.y + uz + ux * s), (c.x - ux - uz * s, c.y - uz + ux * s)])
        halves += [shapely.Polygon(p.exterior) for p in shapely.get_parts(rest.intersection(half)) if p.geom_type == "Polygon" and p.area > 3000]
    return halves


# ── Whole numbers, and nothing touching what it should not ──
def ring_of(shape):
    out = []
    for p in np.round(shapely.get_coordinates(shape.exterior)[:-1]).astype(int).tolist():
        if not out or p != out[-1]:
            out.append(p)
    return out[:-1] if len(out) > 1 and out[0] == out[-1] else out


def whole(shape, parent, others):
    """The plan on whole decimetres, inside its parent and clear of its siblings. It steps in until it is."""
    for back in (0, 1.5, 3, 5, 8, 14):
        s = biggest(shape.buffer(-back, join_style="mitre", mitre_limit=2.5)) if back else shape
        s = biggest(shapely.set_precision(s, 1)) if not s.is_empty else s
        if s.is_empty or s.area < 80:
            return None
        s = shapely.Polygon(s.exterior).simplify(0)
        inner = s.equals(parent) or parent.buffer(0.01).covers(s) and all(
            parent.exterior.distance(shapely.Point(p)) > 0.99 or on_wall(p, parent) for p in s.exterior.coords)
        if s.is_valid and inner and len(s.exterior.coords) - 1 <= MAX_RING and not any(s.distance(o) < 1 for o in others):
            return s
    return None


def on_wall(p, parent):
    """A corner on a wall has to be exactly on it, which whole numbers only allow at its corners and on straight ones."""
    c = np.round(shapely.get_coordinates(parent.exterior)).astype(int)
    d, e = c[1:] - c[:-1], np.round(p).astype(int) - c[:-1]
    cross = d[:, 0] * e[:, 1] - d[:, 1] * e[:, 0]
    dot = (d * e).sum(1)
    return bool(((cross == 0) & (dot >= 0) & (dot <= (d * d).sum(1))).any())


class Volumes:
    def __init__(self, root, top):
        self.root, self.tiers = root, [dict(parent=None, top=int(top), shape=biggest(root), use="rooms")]

    def add(self, parent, top, shape, use="rooms"):
        others = [t["shape"] for t in self.tiers if t["parent"] == parent]
        shape = whole(shape, self.root if parent == 0 and self.root.geom_type == "Polygon" else self.tiers[parent]["shape"], others)
        if shape is None or top <= self.tiers[parent]["top"] or len(self.tiers) >= MAX_TIERS:
            return None
        self.tiers.append(dict(parent=parent, top=int(top), shape=shape, use=use))
        return len(self.tiers) - 1

    def rows(self):
        return [dict(parent=t["parent"], top=t["top"], use=t["use"], ring=ring_of(t["shape"]) if i else []) for i, t in enumerate(self.tiers)]


def compose(site, root, heights, seen, inside):
    """(tiers, notes) for one building standing on `root`. `notes` say what was made up."""
    notes = []
    ground = biggest(root)
    x0, z0 = (v // STEP * STEP for v in site["bounds"][:2])
    turns, about = axes_of(ground), (ground.centroid.x, ground.centroid.y)
    tall = max(site["high"], site["eave"])
    h = filled(heights, seen, inside, site["base"])
    if h is None or (seen & inside).sum() < 0.35 * inside.sum() or site["high"] < 0.6 * site["eave"]:
        out = Volumes(root, tall)
        notes.append("height and outline only")
        plant(out, turns, about, site, None, None)
        return out.rows(), notes
    # Half of what a sample at a wall sees is the street, so the levels are read a metre in.
    core = cv2.erode(inside.astype("u1"), np.ones((5, 5), "u1")) > 0
    levels = split(h[core] if core.sum() > 60 else h[inside])
    # A plaza inside the outline is not the first floor of the tower on it.
    out = Volumes(root, max(30, levels[0][1]))
    owners = [(0, inside)]
    for cut, level in levels[1:]:
        thick = 7 if level - out.tiers[0]["top"] > PLANT else 5
        above = broad((h >= cut) & inside, thick)
        count, label, stats, _ = cv2.connectedComponentsWithStats(above, connectivity=4)
        fresh = []
        for k in sorted(range(1, count), key=lambda k: -stats[k][4]):
            if stats[k][4] * STEP * STEP < max(1200, 0.012 * ground.area):
                continue
            part = label == k
            over = [(i, m) for i, m in owners if (m & part).sum() > 0.6 * part.sum()]
            i = max(over or owners[:1], key=lambda o: out.tiers[o[0]]["top"])[0]
            under = out.tiers[i]["shape"]
            level_here = h[part & (h >= cut)]
            top = float(np.median(level_here[np.abs(level_here - level) < 40])) if (np.abs(level_here - level) < 40).any() else level
            region = area_of(part & inside, x0, z0).intersection(under)
            if region.is_empty:
                continue
            for piece in round_court(region, turns[0]):
                ring = plan_of(piece, under, turns, about)
                if ring is None:
                    continue
                if ring.area > 0.93 * under.area and not any(t["parent"] == i for t in out.tiers):
                    # The wall below goes straight up. There was no setback here.
                    out.tiers[i]["top"] = int(top)
                    fresh.append((i, part))
                    break
                if ring.area > 0.93 * under.area:
                    continue
                at = out.add(i, top, ring)
                if at is not None:
                    fresh.append((at, part))
        owners += fresh
    plant(out, turns, about, site, h, inside)
    masts(out, h, inside, x0, z0)
    return out.rows(), notes


def leaves(out):
    return [i for i in range(len(out.tiers)) if not any(t["parent"] == i for t in out.tiers)]


def fronted(deck, below, rise):
    """Whether what stands on a roof goes up from the walls of the building: a storey over a part of it, and no plant."""
    on = deck.exterior.intersection(below.exterior.buffer(6)).length
    return rise >= 25 and on > 40 and on >= 0.3 * deck.exterior.length


def plant(out, turns, about, site, h, inside):
    """The lift overrun and the machines beside it, on the highest deck that has none. Every tall building has one."""
    if len(out.tiers) >= MAX_TIERS:
        return
    i = max(leaves(out), key=lambda i: out.tiers[i]["top"])
    deck, top = out.tiers[i]["shape"], out.tiers[i]["top"]
    if i:
        below = out.tiers[out.tiers[i]["parent"]]
        if top - below["top"] <= PLANT and deck.area < 0.6 * below["shape"].area and not fronted(deck, below["shape"], top - below["top"]):
            out.tiers[i]["use"] = "plant"  # that is it
            return
    room = biggest(deck.buffer(-32, join_style="mitre", mitre_limit=2.5))
    if deck.area < 12000 or room.area < 4000:
        return
    spot, rise = None, 46 if top > 700 else 36
    if h is not None:
        # Clutter on the real roof says where it is, even where that is no level block.
        x0, z0 = (v // STEP * STEP for v in site["bounds"][:2])
        over = ((h > top + 14) & (h < top + 160) & inside).astype("u1")
        over = cv2.morphologyEx(cv2.morphologyEx(over, cv2.MORPH_OPEN, np.ones((3, 3), "u1")), cv2.MORPH_CLOSE, np.ones((9, 9), "u1"))
        found = biggest(area_of(over > 0, x0, z0).intersection(room))
        if found.area > 2500:
            spot, rise = found, int(np.clip(np.percentile(h[over > 0], 70) - top, 26, 70))
    turned = affinity.rotate(spot or room, -turns[0], origin=about, use_radians=True)
    a, b, c, d = turned.bounds
    if spot is None:
        p = turned.centroid if turned.contains(turned.centroid) else turned.representative_point()
        w, l = c - a, d - b
        w, l = (0.42 * w, 0.6 * l) if w < l else (0.6 * w, 0.42 * l)
        w, l = min(c - a, max(w, 45)), min(d - b, max(l, 45))
        a, b, c, d = p.x - w / 2, p.y - l / 2, p.x + w / 2, p.y + l / 2
    ring = biggest(affinity.rotate(shapely.box(a, b, c, d), turns[0], origin=about, use_radians=True).intersection(room))
    if ring.area > 1500:
        out.add(i, top + rise, ring, "plant")


def masts(out, h, inside, x0, z0):
    """A thin thing far over the roof keeps its height, on a small square."""
    top = max(t["top"] for t in out.tiers)
    count, label, stats, middle = cv2.connectedComponentsWithStats(((h > top + 70) & inside).astype("u1"), connectivity=8)
    for k in sorted(range(1, count), key=lambda k: -stats[k][4])[:2]:
        x, z, w, d, n = stats[k]
        edge = cv2.erode(np.pad(inside.astype("u1"), 1), np.ones((5, 5), "u1"))[1:-1, 1:-1] == 0
        if n < 5 or max(w, d) > 14 or max(w, d) > 2.5 * min(w, d) or (edge & (label == k)).any():
            continue
        x, z, half = middle[k][0] * STEP + x0 + 2, middle[k][1] * STEP + z0 + 2, 11
        on = [i for i, t in enumerate(out.tiers) if t["shape"].contains(shapely.Point(x, z).buffer(half * 1.5))]
        if on:
            out.add(max(on, key=lambda i: out.tiers[i]["top"]), np.percentile(h[label == k], 90), shapely.box(x - half, z - half, x + half, z + half), "mast")
