"""Measure selected pairs of evaluated Blender surfaces in world metres."""

import math
from itertools import islice

import bpy
import numpy as np
from mathutils.kdtree import KDTree

CONTACT_M = 1e-7


def _dot(a, b):
    return np.einsum("...i,...i->...", a, b)


def _ratio(a, b):
    return np.divide(a, b, out=np.zeros_like(a), where=b != 0)


def _closest(a, b):
    """One squared distance and witness midpoint per pair of triangles."""
    best = np.full(len(a), np.inf)
    where = np.empty((len(a), 3))

    def consider(p, q, valid=True):
        delta = p - q
        d2 = np.where(valid, _dot(delta, delta), np.inf).reshape(len(a), -1)
        col = d2.argmin(axis=1)
        row = np.flatnonzero(d2[np.arange(len(a)), col] < best)
        best[row] = d2[row, col[row]]
        where[row] = (p + q).reshape(len(a), -1, 3)[row, col[row]] * 0.5

    da, db = np.roll(a, -1, axis=1) - a, np.roll(b, -1, axis=1) - b
    for x, dx, y, dy in ((a, da, b, db), (b, db, a, da)):
        # Project each vertex onto each opposing segment, including endpoints.
        offset = x[:, :, None] - y[:, None]
        t = _ratio(_dot(offset, dy[:, None]), _dot(dy, dy)[:, None]).clip(0, 1)
        consider(x[:, :, None], y[:, None] + t[..., None] * dy[:, None])

        # Vertex projections and edge piercings must lie inside all three
        # half-planes of the opposing face. Coplanar crossings use edges below.
        normal = np.cross(dy[:, 0], dy[:, 1])[:, None]
        inward = np.cross(normal, dy)
        height = _dot(x - y[:, :1], normal)
        end = np.roll(height, -1, axis=1)
        projection = x - _ratio(height, _dot(normal, normal))[..., None] * normal
        cut = x + _ratio(height, height - end)[..., None] * dx
        for p, q, valid in ((x, projection, True), (cut, cut, height * end < 0)):
            sides = _dot(q[:, :, None] - y[:, None], inward[:, None])
            consider(p, q, valid & (sides >= 0).all(axis=2))

    # Interior closest points on skew segments. Parallel and clamped cases
    # already have an endpoint witness from the two directed passes.
    u, v = da[:, :, None], db[:, None]
    n = np.cross(u, v)
    nn = _dot(n, n)
    delta = b[:, None] - a[:, :, None]
    s = _ratio(_dot(np.cross(delta, v), n), nn)
    t = _ratio(_dot(np.cross(delta, u), n), nn)
    consider(a[:, :, None] + s[..., None] * u, b[:, None] + t[..., None] * v,
             (nn > 0) & (s >= 0) & (s <= 1) & (t >= 0) & (t <= 1))
    return best, where


def _index(triangles):
    # Index bounding spheres by size. Blender's single-precision nearest-face
    # search can discard a contact in the interior of a very thin triangle.
    centers = triangles.mean(axis=1)
    radii = np.linalg.norm(triangles - centers[:, None], axis=2).max(axis=1)
    buckets = np.frexp(radii)[1]
    sizes, counts = np.unique(buckets, return_counts=True)
    for size in sizes[np.argsort(-counts)]:
        ids = np.flatnonzero(buckets == size)
        tree = KDTree(len(ids))
        for i in ids:
            tree.insert(centers[i], int(i))
        tree.balance()
        yield tree, radii[ids].max()


def _measure(a, b, index):
    centers = a.mean(axis=1)
    radii = np.linalg.norm(a - centers[:, None], axis=2).max(axis=1)
    # Centroids lie on their triangles. Any centroid pair gives an upper
    # bound on the gap. Use the most populous bucket for a tight first bound.
    tree = index[0][0]
    bound = min(tree.find(c)[2] for c in centers)
    pad = 1e-5 * max(1, np.abs(a).max(), np.abs(b).max())

    def candidates():
        # Any closer pair must have centers within both radii plus the gap.
        for tree, radius in index:
            for i, c in enumerate(centers):
                for _, j, _ in tree.find_range(c, radii[i] + radius + bound + pad):
                    yield i, j

    pairs = candidates()
    contacts, distance = 0, math.inf
    while batch := list(islice(pairs, 2048)):
        i, j = np.asarray(batch).T
        d2, points = _closest(a[i], b[j])
        contacts += int(np.count_nonzero(d2 <= CONTACT_M ** 2))
        k = d2.argmin()
        if d2[k] < distance ** 2:
            distance, location = math.sqrt(d2[k]), points[k].tolist()
            bound = min(bound, distance)
    if not math.isfinite(distance):
        raise ValueError("No finite surface distance found")
    return dict(intersections=contacts, distance_m=0.0 if contacts else distance, location_m=location)


def _mesh(name, graph):
    obj = bpy.context.view_layer.objects.get(name)
    if not obj or obj.type != 'MESH':
        raise ValueError(f"Expected a mesh in the current view layer: {name!r}")
    obj = obj.evaluated_get(graph)
    if not obj.is_evaluated:
        raise ValueError(f"Enable {name!r} in the viewport so Blender can evaluate its modifiers")
    mesh = obj.data
    vertices = np.empty((len(mesh.vertices), 3), np.float32)
    indices = np.empty((len(mesh.loop_triangles), 3), np.int32)
    mesh.vertices.foreach_get("co", vertices.ravel())
    mesh.loop_triangles.foreach_get("vertices", indices.ravel())
    matrix = np.array(obj.matrix_world)
    triangles = (vertices @ matrix[:3, :3].T + matrix[:3, 3])[indices]
    normals = np.cross(triangles[:, 1] - triangles[:, 0], triangles[:, 2] - triangles[:, 0])
    if not len(triangles) or not np.isfinite(triangles).all() or (_dot(normals, normals) == 0).any():
        raise ValueError(f"{name!r} has missing, invalid or degenerate faces")
    return triangles


def _names(value):
    names = [value] if isinstance(value, str) else value
    if not isinstance(names, list) or not names or not all(isinstance(n, str) and n.strip() for n in names):
        raise ValueError("Select a mesh name or a nonempty list of mesh names")
    return names


def _number(x):
    return type(x) in (int, float) and math.isfinite(x)


def _vector(options, key, size=3):
    v = options.get(key)
    if not isinstance(v, list) or len(v) != size or not all(map(_number, v)):
        raise ValueError(f"{key} needs {size} finite numbers")
    return np.array(v, float)


def _poses(a, pair):
    if "sweep" not in pair:
        yield {}, a
        return
    sweep = pair["sweep"]
    if not isinstance(sweep, dict) or set(sweep) not in (
            {"axis", "samples", "degrees", "pivot"}, {"axis", "samples", "translation_m"}):
        raise ValueError("Sweep needs axis, samples and either degrees with pivot or translation_m")
    axis, samples = _vector(sweep, "axis"), sweep["samples"]
    if not axis.any() or type(samples) is not int or samples < 2:
        raise ValueError("Sweep needs a nonzero axis and at least two samples")
    axis /= math.hypot(*axis)
    key = "degrees" if "degrees" in sweep else "translation_m"
    start, stop = _vector(sweep, key, 2)
    if key == "degrees":
        pivot = _vector(sweep, "pivot")
    for value in np.linspace(start, stop, samples):
        if key == "translation_m":
            yield {key: float(value)}, a + value * axis
        else:
            angle = math.radians(value)
            c = math.cos(angle)
            rotation = (c * np.eye(3) + math.sin(angle) * np.cross(np.eye(3), axis)
                        + (1 - c) * np.outer(axis, axis))
            yield {key: float(value)}, (a - pivot) @ rotation.T + pivot


def run(config, out):
    """Return the report to the caller. All motion is on copies, never the scene."""
    if (not isinstance(config, dict) or set(config) != {"pairs"}
            or not isinstance(config["pairs"], list) or not config["pairs"]):
        raise ValueError("Specify a nonempty pairs list")
    graph = bpy.context.evaluated_depsgraph_get()
    issues, measurements = [], []
    for pair in config["pairs"]:
        if not isinstance(pair, dict) or set(pair) - {"a", "b", "clearance_m", "sweep"}:
            raise ValueError("Expected a pair with a, b and optional clearance_m and sweep")
        moving, fixed = _names(pair.get("a")), _names(pair.get("b"))
        if len(set(moving + fixed)) != len(moving + fixed):
            raise ValueError("A mesh may occur only once per pair")
        minimum = pair.get("clearance_m", 0)
        if not _number(minimum) or minimum < 0:
            raise ValueError("clearance_m must be a finite nonnegative distance")
        meshes = {name: _mesh(name, graph) for name in moving + fixed}
        for b in fixed:
            triangles = meshes[b]
            index = list(_index(triangles))
            for a in moving:
                for pose, surface in _poses(meshes[a], pair):
                    result = _measure(surface, triangles, index)
                    measurements.append(dict(a=a, b=b, clearance_m=minimum, **pose, **result))
                    hits, gap = result["intersections"], result["distance_m"]
                    at = ""
                    if "degrees" in pose:
                        at = f" at {pose['degrees']:g}°"
                    elif "translation_m" in pose:
                        at = f" at {pose['translation_m']:g} m of travel"
                    if hits:
                        issues.append(f"{a} and {b} make contact{at}.")
                    elif gap < minimum:
                        issues.append(f"{a} and {b} have a {gap:g} m gap{at}, below {minimum:g} m.")
    return dict(issues=issues, measurements=measurements)
