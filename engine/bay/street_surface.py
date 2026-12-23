"""One owner for every piece of street ground, from the whole city's survey at once.

The bake used to grow asphalt pixel by pixel inside each 1 km square, with kerbs as walls. A square never received a
kerb that ran past its margin, so the road there spread to the buildings or stopped in a straight cut. What was left
over became paving or grass by the aerial picture, a speckle on every bank.

Here the kerbs, lots, roads and steps of the whole city divide the ground into shapes first. A shape has one surface:

    ROAD    what a drivable (or bus and streetcar) centreline reaches before a kerb or a lot
    WALK    between that road and the lots
    ISLAND  a surveyed traffic island or median
    STEPS   along a mapped flight, off the road
    OPEN    public ground with no road: a bank, an unbuilt street. The survey cannot say what covers it.

Coordinates are the engine's cells (10 cm, x east, z south). The answer for a place is the same whichever square or
tile asks, because every question is put to the one survey.
"""
import math
from collections import Counter, defaultdict

import numpy as np
import shapely
from shapely.geometry import LineString, MultiPolygon, Point, Polygon, box
from shapely.strtree import STRtree

NONE, ROAD, WALK, ISLAND, STEPS, OPEN = range(6)
MARGIN = 400  # cells asked for past the window, so a shape does not depend on where the window ends
CLOSE = 20  # a kerb whose own ends are this near is a closed block face
WALK_WIDTH = 30  # a walk beside a road with no surveyed kerb, where no lot ends it sooner
STRIP = 25  # half the width under which ground left between a walk and a lot is more of the walk, not a bank
MOUTH = 60  # cells past a road's furthest reach that it still looks for a kerb, for the mouth of a junction
JUNCTION = 400  # cells from where three roads meet that its kerbs can be
FLARE = 30  # cells. The curve a road's edge makes into a side street, where no kerb draws it
HOLE, PLOT = 1000, 25000  # square cells: the smallest gap in a road worth keeping, and where kerbs were surveyed
DEEP = 30  # cells inside a kerb loop where a street has its lanes there, and is not a line drawn along a median
POCKET = 80000  # square cells between a junction's lanes and its kerb
GAP = 300  # the widest mouth of an unbuilt street that a kerb line is carried across
PARKING, LANE = 30, 15  # cells of a road's half width that are parking, and the least that is lanes
GRID = 1 / 64  # overlays snap to this. Surveyed rings that share an edge to the last bit otherwise fail in GEOS
KERB = 1  # half the width a kerb that does not close is cut out with
LONE = 400  # cells. A longer piece of a street may be moved between its kerbs on its own
SEAM = 10  # cells one piece of a street reaches over the next, so no notch is left where it bends


def parts(geometry, kind="Polygon"):
    if geometry.geom_type == kind:
        if not geometry.is_empty:
            yield geometry
    elif hasattr(geometry, "geoms"):
        for g in geometry.geoms:
            yield from parts(g, kind)


def union(shapes):
    return shapely.union_all(list(shapes), grid_size=GRID)


def areas(geometry):
    """Only the polygons. Repairing or cutting a shape can leave a stray line, and GEOS refuses the mixture."""
    return geometry if geometry.geom_type == "Polygon" else MultiPolygon(list(parts(geometry)))


def overlay(op, a, b):
    """Cut or join two shapes on the grid. Slivers thinner than the grid can still break GEOS there, so it then puts
    both on the grid first, and last works off it."""
    try:
        return op(a, b, grid_size=GRID)
    except shapely.GEOSException:
        a, b = (areas(shapely.make_valid(shapely.set_precision(shapely.make_valid(g), GRID))) for g in (a, b))
    try:
        return op(a, b, grid_size=GRID)
    except shapely.GEOSException:
        return op(a, b)


def cut(a, *others):
    a = areas(a)
    for b in others:
        a = areas(overlay(shapely.difference, a, areas(b)))
    return a


def both(a, b):
    return areas(overlay(shapely.intersection, areas(a), areas(b)))


def solid(points):
    """A valid polygon of a surveyed ring, or None where the ring encloses nothing."""
    if len(points) < 4:
        return None
    ring = Polygon(points)
    ring = ring if ring.is_valid else shapely.make_valid(ring)
    found = list(parts(ring))
    return union(found) if found else None


def sides(kerb, line):
    """A kerb's pieces as (from, to, foot of from, foot of to), the feet on a road's centreline."""
    # A long straight kerb may have no point beside the road at all, only one past each end.
    for piece in parts(shapely.segmentize(kerb, 40), "LineString"):
        points = shapely.points(piece.coords)
        feet = shapely.get_coordinates(shapely.line_interpolate_point(line, shapely.line_locate_point(line, points)))
        points = shapely.get_coordinates(points)
        out = points - feet
        length = np.hypot(*out.T)
        for i in range(len(points) - 1):
            # One drawn across the lanes has no side.
            if length[i] >= 1 and length[i + 1] >= 1 and out[i] @ out[i + 1] > 0:
                yield points[i], points[i + 1], feet[i], feet[i + 1]


def quads(corners):
    hulls = (shapely.convex_hull(shapely.multipoints(c)) for c in corners)
    return [q for q in hulls if q.geom_type == "Polygon"]


def behind(kerb, line, far):
    """What a kerb hides from a road's centreline, out to `far`. A kerb often just ends, at a driveway or where the
    survey stops, and a road that only has to be joined to its centreline would run round the end and back along the
    walk behind it."""
    end = lambda p, foot: foot + (p - foot) / np.hypot(*(p - foot)) * (far + 2)
    return quads([a, b, end(b, fb), end(a, fa)] for a, b, fa, fb in sides(kerb, line))


def facing(kerb, line, others=(), beyond=lambda point: True, reach=math.inf):
    """The pieces of kerb that edge a road, each as (from, to, foot of from, foot of to). A kerb that turns off belongs to the corner of a side
    street, so its turn counts only where one of the `others` (lines) is there and runs another way. Where nobody
    built the side street, the road's edge goes straight past. Past the road's own `reach` a kerb counts only
    where `beyond` says so of it."""
    def keep(a, b, foot):
        piece = (b - a) / max(np.hypot(*(b - a)), 1e-6)
        way, out = heading(line, foot), (a - foot) / np.hypot(*(a - foot))
        if abs(out @ way) > 0.5:
            return False  # past this road's end, where the next one answers
        turn = abs(across(piece, way))
        if np.hypot(*(a - foot)) > reach and not beyond(a):
            return False
        return turn < 0.3 or turn < 0.75 and any(abs(across(heading(o, a), way)) > 0.6 for o in others)
    return [side for side in sides(kerb, line) if keep(side[0], side[1], side[2])]


def bridges(runs, lines):
    """The ground between the centrelines and the gaps in a kerb line: two ends that point at each other, with a road
    beside the whole gap. Without one they are the kerbs of a street that was never built, on both sides of the gap."""
    merged = shapely.line_merge(shapely.union_all(runs, grid_size=GRID))
    ends, ways = [], []
    for run in parts(merged, "LineString"):
        for at, inside in ((0, 10), (run.length, run.length - 10)):
            end, back = shapely.get_coordinates(shapely.line_interpolate_point(run, [at, np.clip(inside, 0, run.length)]))
            if np.hypot(*(end - back)) > 1:
                ends.append(end)
                ways.append((end - back) / np.hypot(*(end - back)))
    out = []
    if len(ends) > 1:
        ends, ways = np.array(ends), np.array(ways)
        for i, (end, way) in enumerate(zip(ends[:-1], ways)):
            to = ends[i + 1:] - end
            far = np.maximum(np.hypot(*to.T), 1e-6)
            level = np.minimum(to @ way, -(to * ways[i + 1:]).sum(axis=1)) / far
            for j in np.flatnonzero((far > 1) & (far < GAP) & (level > 0.93)):
                line = np.linspace(end, ends[i + 1 + j], 5)
                feet = np.array([shapely.get_coordinates(shapely.shortest_line(p, lines))[1] for p in shapely.points(line)])
                beside = np.abs((line - feet) @ (to[j] / far[j])) < 0.4 * np.hypot(*(line - feet).T)
                if beside.all():
                    out.append([end, ends[i + 1 + j], feet[-1], feet[0]])
    return quads(out)


def across(a, b):
    return a[0] * b[1] - a[1] * b[0]


def heading(line, point):
    """A line's direction at its nearest place to a point."""
    at = shapely.line_locate_point(line, shapely.points(point))
    a, b = (shapely.get_coordinates(shapely.line_interpolate_point(line, t))[0] for t in (max(at - 20, 0), at + 20))
    return (b - a) / max(np.hypot(*(b - a)), 1e-6)


def squarely(a, b, point):
    """Whether two lines cross at more than half a right angle's sine there."""
    (x, z), (u, v) = heading(a, point), heading(b, point)
    return abs(x * v - z * u) > 0.5


def between(line, half, kerbs, private):
    """A street's own line and the ground between its two kerbs, or None for that where it has not got both. A centreline
    drawn on top of a kerb is moved between the two. `kerbs` are the edges near it, and `private` the lots and blocks,
    which no street lies in."""
    spans, wide = [], 2 * (half + PARKING)
    places = np.arange(min(25, line.length / 2), line.length, 50)
    for at in places:
        x, z = shapely.get_coordinates(shapely.line_interpolate_point(line, at))[0]
        u, v = heading(line, (x, z))
        out = np.array([-v, u])
        across = LineString([(x, z) - out * 2 * wide, (x, z) + out * 2 * wide])
        met = sorted(float(np.dot(np.subtract(p.coords[0], (x, z)), out)) for p in parts(kerbs.intersection(across), "Point"))
        close = [m for m in met if abs(m) < LANE]
        left = lambda of: min((m for m in met if m > of), default=math.inf)
        right = lambda of: max((m for m in met if m < of), default=-math.inf)
        found = ([(close[0], left(close[0] + 2 * LANE)), (right(close[0] - 2 * LANE), close[0])] if close
                 else [(right(0), left(0))])
        found = [(lo, hi) for lo, hi in found if hi - lo < wide and not private.intersects(Point((x, z) + out * (lo + hi) / 2))]
        if len(found) == 1:
            spans.append(found[0])
    if len(spans) <= len(places) / 2:
        return line, None
    lo, hi = np.median(spans, axis=0)
    middle = shapely.offset_curve(line, (lo + hi) / 2)
    return line if lo < -LANE and hi > LANE else middle, middle.buffer((hi - lo) / 2, cap_style="flat").buffer(SEAM)


def bed(line, half, sides=None):
    """A road's own width about its centreline."""
    left, right = sides or (half, half)
    middle = shapely.offset_curve(line, (left - right) / 2) if left != right else line
    return middle.buffer((left + right) / 2)


class Layer:
    """Shapes with a spatial index."""

    def __init__(self, shapes):
        self.shapes = list(shapes)
        self.tree = STRtree(self.shapes)

    def near(self, area):
        return [self.shapes[i] for i in self.tree.query(area, predicate="intersects")]


class Survey:
    """The city's street survey. `kerbs` holds (layer name, points), `roads` (points, half width, furthest reach),
    `lots` polygons and `steps` lines of points. A road's fourth field marks a driveway or a busway, which may cross a
    block or an island and leave it one. Its fifth is its half width on the left and on the right, (-dz, dx) being left,
    where somebody knows better than its lanes do (street_width.py)."""

    def __init__(self, kerbs, lots, roads, steps):
        blocks, islands, open_kerbs, inside = [], [], [], []
        self.gone = []  # pieces of kerb loops with today's lanes running over them
        roads = [(LineString(line), half, reach, *more) for line, half, reach, *more in roads]
        streets = [road for road in roads if not any(road[3:4])]
        crossing = STRtree([road[0] for road in streets])

        def held(face, name):
            """The lanes of the streets inside a kerb loop, if one of them is well inside it."""
            within = [streets[i] for i in crossing.query(face, predicate="intersects")]
            inner = face.buffer(-DEEP)
            if not any(road[0].intersection(inner).length > 2 * DEEP for road in within):
                return [], None
            within = [road for road in within if road[0].intersection(face).length > 2 * DEEP]
            middle = [line.buffer(max(half - PARKING, LANE)) for line, half, *_ in within]
            return middle if name == "ISLANDS" else [road[0].buffer(road[1]) for road in within], union(middle)

        for name, points in kerbs:
            if len(points) < 2:
                continue
            face = solid(points) if math.dist(points[0], points[-1]) <= CLOSE else None
            lanes, middle = held(face, name) if face is not None else ([], None)
            if lanes:
                # The survey drew some loops round a street as well: a plaza with the lanes beside it, a block that has
                # since been divided. Their line is still a kerb, and a strip between it and the lanes is road. But where
                # it runs down the lanes themselves the street was rebuilt after the survey, and there is no kerb there.
                outline = LineString(points)
                open_kerbs.extend(parts(outline.difference(middle), "LineString"))
                self.gone.extend(parts(outline.intersection(middle), "LineString"))
                if name != "ISLANDS":
                    inside.extend(both(lane, face) for lane in lanes)
                rest = [g for g in parts(cut(face, union(lanes))) if not g.buffer(-STRIP).is_empty]
                (islands if name == "ISLANDS" else blocks).extend(rest)
            elif name == "ISLANDS":
                if face is not None:
                    islands.append(face)
            elif face is not None:
                blocks.append(face)
            else:
                open_kerbs.append(LineString(points))
        whole, open_kerbs = open_kerbs, []
        for kerb in whole:
            # No kerb runs across a street. One that does was there before the street was, or is drawn past its mouth.
            # One that only drifts over the centreline is a kerb, and it is the centreline that is drawn beside its road.
            over = [streets[i] for i in crossing.query(kerb, predicate="intersects")]
            lanes = [line.buffer(half) for line, half, *_ in over
                     if any(squarely(kerb, line, p.coords[0]) for p in parts(kerb.intersection(line), "Point"))]
            lanes = union(lanes) if lanes else Polygon()
            open_kerbs.extend(parts(kerb.difference(lanes), "LineString"))
            self.gone.extend(parts(kerb.intersection(lanes), "LineString"))
        self.blocks, self.islands, self.kerbs = Layer(blocks), Layer(islands), Layer(open_kerbs)
        self.lots = Layer(areas(g if g.is_valid else shapely.make_valid(g)) for g in lots)
        found = {}
        for k, (line, half, reach, *more) in enumerate(roads):
            if not any(more[:1]):
                around = line.buffer(2 * reach)
                # A lot over the centreline is drawn across the street, and says nothing.
                lots = self.lots.near(around)
                private = shapely.union_all([*self.blocks.near(around), *(g for g in lots if not g.intersects(line))])
                kerbs = shapely.union_all([*(g.boundary for g in self.blocks.near(around)), *self.kerbs.near(around)])
                middle, street = between(line, half, kerbs, private)
                if street is not None:
                    found[k] = middle, street, any(g.intersects(line) for g in lots)
        # A street moves as a whole. A lane that winds up a hill between the kerbs of a straight street nobody built
        # has pieces that lie on one, and those stay with the rest of it.
        ends = defaultdict(list)
        for k, (line, *_) in enumerate(roads):
            now = found[k][0] if k in found else line
            for was, end in zip((line.coords[0], line.coords[-1]), (now.coords[0], now.coords[-1])):
                ends[was].append((k, end))
        self.moved = []
        for k, (middle, street, lotted) in found.items():
            line = roads[k][0]
            if middle is not line and line.length < LONE and not any(
                    j != k and math.dist(end, new) < 2 * LANE for was, new in
                    zip((line.coords[0], line.coords[-1]), (middle.coords[0], middle.coords[-1])) for j, end in ends[was]):
                continue
            if lotted:
                inside.append(street)
            if middle is not line:
                self.moved.append((line, middle))
                roads[k] = (middle, *roads[k][1:])
        self.inside = Layer(inside)
        self.roads = [road[:3] for road in roads]
        self.beds = [bed(line, half, *more[1:]) for line, half, _, *more in roads]
        self.road_tree = STRtree([r[0].buffer(r[2] + MOUTH) for r in self.roads])
        met = Counter(tuple(end) for line in {r[0].wkb: r[0] for r in roads}.values() for end in (line.coords[0], line.coords[-1]))
        self.forks = STRtree([Point(p) for p, n in met.items() if n > 2])
        self.steps = Layer(LineString(s) for s in steps if len(s) > 1)

    def faces(self, x0, z0, x1, z1):
        """{surface: geometry} over a window in cells."""
        window = box(x0, z0, x1, z1)
        return {k: both(g, window) for k, g in self.around(window).items()}

    def around(self, window):
        """The surfaces of a window and its margin. Only the window's own part is settled."""
        area = window.buffer(MARGIN, join_style="mitre")
        roads = [self.roads[i] for i in self.road_tree.query(area)]
        beds = [self.beds[i] for i in self.road_tree.query(area)]
        blocks, lots, islands = (union(layer.near(area)) for layer in (self.blocks, self.lots, self.islands))
        core = union(line.buffer(max(half - PARKING, LANE)) for line, half, _ in roads)
        # A lot may be drawn across a road (a freeway's, a park's). It never takes the lanes themselves,
        # but the parking beside them is a guess and the lot line is not.
        # Where a block was divided the lots are still the old block's.
        lots = cut(lots, union(self.inside.near(area)))
        land = cut(lots, core)
        kerbs = union(k.buffer(KERB) for k in self.kerbs.near(area))
        seen, runs = [], []
        junction = lambda point: len(self.forks.query(Point(point), predicate="dwithin", distance=JUNCTION)) > 0
        for (line, _, far), lanes in zip(roads, beds):
            far += MOUTH
            full = line.buffer(far)
            near = [k.intersection(full) for k in self.kerbs.near(full)]
            hidden = [q for k in near for q in behind(k, line, far)]
            # A road is as wide as its lanes, and wider only where a kerb says so.
            edges = [g.boundary.intersection(full) for g in self.blocks.near(full)]
            others = [o for o, _, reach in roads if o is not line and o.distance(line) < reach]
            edging = [side for k in near + edges for side in facing(k, line, others, junction, far - MOUTH)]
            runs.extend(LineString([a, b]) for a, b, _, _ in edging)
            full = union([lanes, *(both(q, full) for q in quads([a, b, fb, fa] for a, b, fa, fb in edging))])
            walls = [areas(shapely.clip_by_rect(g, *full.bounds)) for g in (blocks, kerbs, land)]
            bed = cut(full, *walls, union(hidden)) if hidden else cut(full, *walls)
            # Only what this centreline runs through is its road. Asked a road at a time, so that where the window
            # ends cannot join or part two pieces.
            seen.extend(g for g in parts(bed) if g.intersects(line))
        # A street's edge runs straight on across the mouth of one that was never built.
        if runs:
            seen.extend(cut(q, blocks, land) for q in bridges(runs, shapely.union_all([r[0] for r in roads])))
        road = union(seen)
        # A junction opens wider than its roads' lanes. Fill its corners as far as a kerb or a lot, on the road's side.
        fill = road.buffer(FLARE).buffer(-FLARE)
        corners = cut(fill, road, blocks, kerbs, land)
        road = union([road, *(g for g in parts(corners) if g.buffer(2).intersection(road).area > 4 * FLARE)])
        road = cut(road.buffer(1.5 * KERB).buffer(-1.5 * KERB), blocks, islands)
        # Slivers between two roads' ends, and the middle of a wide junction. Where the survey drew kerbs it drew the
        # islands too, so anything meant to stand in a road there is an island, a kerb's block or a lot.
        def gap(ring):
            hole = Polygon(ring)
            return hole.area < HOLE or hole.area < PLOT and hole.distance(edges) < 150
        edges = shapely.union_all(runs) if runs else MultiPolygon()
        holes = [Polygon(h) for g in parts(road) for h in g.interiors if gap(h)]
        # A pocket between a junction's lanes and its kerb is road too. Between the two kerbs of an unbuilt street most
        # of the way round is kerb.
        closed = union([road, blocks, kerbs])
        rim = road.buffer(1)
        shapely.prepare(rim)
        for pocket in (Polygon(h) for g in parts(closed) for h in g.interiors):
            if pocket.area < POCKET and 0.5 < pocket.exterior.intersection(rim).length / pocket.length < 0.9:
                holes.append(pocket.buffer(2 * KERB))
        road = cut(union([road, *holes]), blocks, islands, land, kerbs)
        road = cut(road.buffer(1.5 * KERB).buffer(-1.5 * KERB), blocks, islands, land)
        public = cut(area, lots, road, islands)
        walk = both(public, union([blocks, road.buffer(WALK_WIDTH)]))
        rest = cut(public, walk)
        # A walk wider than WALK_WIDTH leaves a ribbon along the lots. A bank is wide enough to stand on.
        wide = rest.buffer(-STRIP).buffer(STRIP + 1)
        ribbon = both(cut(rest, wide), walk.buffer(2 * STRIP))
        walk, rest = union([walk, ribbon]), cut(rest, ribbon)
        steps = both(rest, union(s.buffer(15) for s in self.steps.near(area)))
        return {ROAD: road, WALK: walk, ISLAND: islands, STEPS: steps, OPEN: cut(rest, steps)}

    def raster(self, x0, z0, wide, step=5):
        """The surfaces as `wide` by `wide` samples `step` cells apart, each read at its middle."""
        out = np.zeros((wide, wide), np.uint8)
        faces = self.around(box(x0, z0, x0 + wide * step, z0 + wide * step))
        for surface in (OPEN, STEPS, WALK, ISLAND, ROAD):
            out[mask(faces[surface], x0, z0, wide, step)] = surface
        return out


def mask(geometry, x0, z0, wide, step):
    """The samples whose middle lies in the polygons, by counting the edges west of each. A drawn polygon also takes
    the pixels its outline touches, so the same shape came out differently in two windows."""
    ends = [np.asarray(ring.coords)[:, :2] for g in parts(geometry) for ring in (g.exterior, *g.interiors)]
    if not ends:
        return np.zeros((wide, wide), bool)
    a, b = np.concatenate([r[:-1] for r in ends]), np.concatenate([r[1:] for r in ends])
    a, b = np.where((a[:, 1] <= b[:, 1])[:, None], a, b), np.where((a[:, 1] <= b[:, 1])[:, None], b, a)
    # The rows of middles each edge crosses: at or past its upper end and short of its lower.
    first, last = (np.clip(np.ceil((v[:, 1] - z0) / step - 0.5), 0, wide).astype(int) for v in (a, b))
    many = last - first
    edge = np.repeat(np.arange(len(a)), many)
    row = np.arange(len(edge)) - np.repeat(np.cumsum(many) - many, many) + first[edge]
    z = z0 + (row + 0.5) * step
    x = a[edge, 0] + (z - a[edge, 1]) * (b[edge, 0] - a[edge, 0]) / (b[edge, 1] - a[edge, 1])
    column = np.clip(np.ceil((x - x0) / step - 0.5), 0, wide).astype(int)
    crossed = np.zeros((wide, wide + 1), np.int32)
    np.add.at(crossed, (row, column), 1)
    return np.cumsum(crossed, axis=1)[:, :wide] % 2 == 1
