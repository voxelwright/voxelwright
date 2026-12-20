"""Measure selected pairs of evaluated Blender surfaces in world metres."""

import math
from itertools import islice

import bpy
import numpy as np
from mathutils.kdtree import KDTree

CONTACT_M = 1e-7
_HASH_P1 = np.int64(2_000_003)
_HASH_P2 = np.int64(2_000_029)
_CLOSEST_BATCH = 16384
_QUERY_CELL_BUDGET = 262_144
_QUERY_CELL_CAP_MAX = 4096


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


def _aabb(triangles):
    if not len(triangles):
        empty = np.empty((0, 3), dtype=np.float64)
        return empty, empty
    lo = np.minimum(np.minimum(triangles[:, 0], triangles[:, 1]), triangles[:, 2])
    hi = np.maximum(np.maximum(triangles[:, 0], triangles[:, 1]), triangles[:, 2])
    return lo, hi


def _aabb_overlap_pairs(alo, ahi, blo, bhi, b_cols=None):
    """Return exact (ia, ib) pairs where AABBs [alo, ahi] and [blo, bhi] overlap."""
    if not len(alo) or not len(blo):
        empty = np.empty(0, dtype=np.int64)
        return empty, empty
    if b_cols is not None:
        bx0, by0, bz0, bx1, by1, bz1 = b_cols
        a_min, a_max = alo.min(axis=0), ahi.max(axis=0)
        ib = np.flatnonzero((bx0 <= a_max[0]) & (bx1 >= a_min[0]))
        if len(ib):
            ib = ib[(by0[ib] <= a_max[1]) & (by1[ib] >= a_min[1])]
        if len(ib):
            ib = ib[(bz0[ib] <= a_max[2]) & (bz1[ib] >= a_min[2])]
        if not len(ib):
            empty = np.empty(0, dtype=np.int64)
            return empty, empty
        b_min, b_max = blo[ib].min(axis=0), bhi[ib].max(axis=0)
        ia = np.flatnonzero(((alo <= b_max) & (ahi >= b_min)).all(axis=1))
        if not len(ia):
            empty = np.empty(0, dtype=np.int64)
            return empty, empty
    else:
        b_min, b_max = blo.min(axis=0), bhi.max(axis=0)
        ia = np.flatnonzero(((alo <= b_max) & (ahi >= b_min)).all(axis=1))
        if not len(ia):
            empty = np.empty(0, dtype=np.int64)
            return empty, empty
        a_min, a_max = alo[ia].min(axis=0), ahi[ia].max(axis=0)
        ib = np.flatnonzero(((blo <= a_max) & (bhi >= a_min)).all(axis=1))
        if not len(ib):
            empty = np.empty(0, dtype=np.int64)
            return empty, empty

    a_lo, a_hi = alo[ia], ahi[ia]
    b_lo, b_hi = blo[ib], bhi[ib]
    swapped = len(ia) > len(ib)
    if swapped:
        ia, ib = ib, ia
        a_lo, a_hi, b_lo, b_hi = b_lo, b_hi, a_lo, a_hi

    x0 = np.ascontiguousarray(b_lo[:, 0])
    x1 = np.ascontiguousarray(b_hi[:, 0])
    y0 = np.ascontiguousarray(b_lo[:, 1])
    y1 = np.ascontiguousarray(b_hi[:, 1])
    z0 = np.ascontiguousarray(b_lo[:, 2])
    z1 = np.ascontiguousarray(b_hi[:, 2])

    hits_a, hits_b = [], []
    for k in range(len(ia)):
        j = np.flatnonzero((x0 <= a_hi[k, 0]) & (x1 >= a_lo[k, 0]))
        if not len(j):
            continue
        j = j[(y0[j] <= a_hi[k, 1]) & (y1[j] >= a_lo[k, 1])]
        if not len(j):
            continue
        j = j[(z0[j] <= a_hi[k, 2]) & (z1[j] >= a_lo[k, 2])]
        if len(j):
            hits_a.append(np.full(len(j), ia[k], dtype=np.int64))
            hits_b.append(ib[j].astype(np.int64, copy=False))
    if not hits_a:
        empty = np.empty(0, dtype=np.int64)
        return empty, empty
    pa = hits_a[0] if len(hits_a) == 1 else np.concatenate(hits_a)
    pb = hits_b[0] if len(hits_b) == 1 else np.concatenate(hits_b)
    return (pb, pa) if swapped else (pa, pb)


class Grid:
    """Uniform spatial hash grid over static float64 triangles with an overflow cap."""

    def __init__(self, triangles, max_cells_per_tri=64, min_cell_size=0.0):
        if type(max_cells_per_tri) is not int or max_cells_per_tri < 1:
            raise ValueError("max_cells_per_tri must be a positive integer")
        if not _number(min_cell_size) or min_cell_size < 0:
            raise ValueError("min_cell_size must be a finite nonnegative distance")
        self.max_cells_per_tri = max_cells_per_tri
        self.last_fallback_queries = 0
        triangles = np.asarray(triangles, dtype=np.float64)
        self.n = len(triangles)
        if not self.n:
            empty_box = np.empty((0, 3), dtype=np.float64)
            empty_idx = np.empty(0, dtype=np.int64)
            self.lo = empty_box
            self.hi = empty_box
            self.gmin = np.full(3, np.inf, dtype=np.float64)
            self.gmax = np.full(3, -np.inf, dtype=np.float64)
            self.h = 1.0
            self.origin = np.zeros(3, dtype=np.float64)
            self.min_cell = np.zeros(3, dtype=np.int64)
            self.max_cell = np.full(3, -1, dtype=np.int64)
            self.grid_gmin = self.gmin
            self.grid_gmax = self.gmax
            self.keys = empty_idx
            self.ids = empty_idx
            self.overflow = empty_idx
            self.overflow_lo = empty_box
            self.overflow_hi = empty_box
            self._cols = None
            return

        self.lo, self.hi = _aabb(triangles)
        self.gmin = self.lo.min(axis=0)
        self.gmax = self.hi.max(axis=0)
        ext = (self.hi - self.lo).max(axis=1)
        self.h = max(float(np.quantile(ext, 0.9)), float(min_cell_size), 1e-6)
        self.origin = self.gmin

        f0 = np.floor((self.lo - self.origin) / self.h)
        f1 = np.floor((self.hi - self.origin) / self.h)
        fspan = f1 - f0 + 1.0
        over = ((fspan > self.max_cells_per_tri).any(axis=1)
                | (fspan[:, 0] * fspan[:, 1] * fspan[:, 2] > self.max_cells_per_tri)
                | (np.abs(f0) > 1e15).any(axis=1)
                | (np.abs(f1) > 1e15).any(axis=1))

        self.overflow = np.flatnonzero(over).astype(np.int64)
        self.overflow_lo = self.lo[self.overflow]
        self.overflow_hi = self.hi[self.overflow]

        keep = np.flatnonzero(~over).astype(np.int64)
        if len(keep):
            kc0 = f0[keep].astype(np.int64)
            kc1 = f1[keep].astype(np.int64)
            self.min_cell = kc0.min(axis=0)
            self.max_cell = kc1.max(axis=0)
            self.grid_gmin = self.lo[keep].min(axis=0)
            self.grid_gmax = self.hi[keep].max(axis=0)
            ids, keys = self._expand(kc0, kc1, keep)
            order = np.argsort(keys, kind="stable")
            self.keys = keys[order]
            self.ids = ids[order]
        else:
            empty_idx = np.empty(0, dtype=np.int64)
            self.min_cell = np.zeros(3, dtype=np.int64)
            self.max_cell = np.full(3, -1, dtype=np.int64)
            self.grid_gmin = np.full(3, np.inf, dtype=np.float64)
            self.grid_gmax = np.full(3, -np.inf, dtype=np.float64)
            self.keys = empty_idx
            self.ids = empty_idx

        self._cols = (
            np.ascontiguousarray(self.lo[:, 0]),
            np.ascontiguousarray(self.lo[:, 1]),
            np.ascontiguousarray(self.lo[:, 2]),
            np.ascontiguousarray(self.hi[:, 0]),
            np.ascontiguousarray(self.hi[:, 1]),
            np.ascontiguousarray(self.hi[:, 2]),
        )

    @staticmethod
    def _expand(c0, c1, ids):
        span = c1 - c0 + 1
        n = span[:, 0] * span[:, 1] * span[:, 2]
        total = int(n.sum())
        if not total:
            empty = np.empty(0, dtype=np.int64)
            return empty, empty
        out_ids = np.repeat(ids, n)
        off = np.arange(total, dtype=np.int64) - np.repeat(np.cumsum(n, dtype=np.int64) - n, n)
        sx = np.repeat(span[:, 0], n)
        sy = np.repeat(span[:, 1], n)
        cx = np.repeat(c0[:, 0], n) + (off % sx)
        cy = np.repeat(c0[:, 1], n) + ((off // sx) % sy)
        cz = np.repeat(c0[:, 2], n) + (off // (sx * sy))
        with np.errstate(over="ignore"):
            keys = (cx * _HASH_P1 + cy) * _HASH_P2 + cz
        return out_ids, keys

    def _lookup_cells(self, c0, c1, ids, qlo, qhi, static_mask, parts_a, parts_b):
        ia, keya = self._expand(c0, c1, ids)
        if not len(keya):
            return
        s = np.searchsorted(self.keys, keya, "left")
        e = np.searchsorted(self.keys, keya, "right")
        n = e - s
        total = int(n.sum())
        if not total:
            return
        pa = np.repeat(ia, n)
        off = (np.arange(total, dtype=np.int64)
               - np.repeat(np.cumsum(n, dtype=np.int64) - n, n))
        pb = self.ids[np.repeat(s, n) + off]
        if static_mask is not None:
            keep = static_mask[pb]
            pa, pb = pa[keep], pb[keep]
        if len(pa):
            ok = ((qlo[pa] <= self.hi[pb]) & (qhi[pa] >= self.lo[pb])).all(axis=1)
            if ok.any():
                parts_a.append(pa[ok])
                parts_b.append(pb[ok])

    def query(self, triangles, r, static_mask=None, bounds=None):
        """Return deduplicated (qa, sb) indices whose r-inflated and static AABBs overlap."""
        self.last_fallback_queries = 0
        if bounds is not None:
            alo, ahi = bounds
            n_q = len(alo)
        else:
            triangles = np.asarray(triangles, dtype=np.float64)
            n_q = len(triangles)
            if not n_q or not self.n:
                empty = np.empty(0, dtype=np.int64)
                return empty, empty
            alo, ahi = _aabb(triangles)
        if not n_q or not self.n:
            empty = np.empty(0, dtype=np.int64)
            return empty, empty
        alo = alo - r
        ahi = ahi + r
        ka = np.flatnonzero(((alo <= self.gmax) & (ahi >= self.gmin)).all(axis=1)).astype(np.int64)
        if not len(ka):
            empty = np.empty(0, dtype=np.int64)
            return empty, empty

        qlo, qhi = alo[ka], ahi[ka]
        parts_a, parts_b = [], []
        big_local = np.zeros(len(ka), dtype=bool)

        if len(self.keys):
            gi = np.flatnonzero(((qlo <= self.grid_gmax) & (qhi >= self.grid_gmin)).all(axis=1)).astype(np.int64)
            if len(gi):
                clo = np.maximum(qlo[gi], self.grid_gmin)
                chi = np.minimum(qhi[gi], self.grid_gmax)
                gc0 = np.maximum(np.floor((clo - self.origin) / self.h).astype(np.int64), self.min_cell)
                gc1 = np.minimum(np.floor((chi - self.origin) / self.h).astype(np.int64), self.max_cell)
                span = gc1 - gc0 + 1
                query_cell_cap = max(self.max_cells_per_tri, min(_QUERY_CELL_CAP_MAX, self.n // 16))
                big = ((span > query_cell_cap).any(axis=1)
                       | (span[:, 0].astype(np.float64) * span[:, 1] * span[:, 2] > query_cell_cap))
                if (~big).any():
                    norm = ~big
                    nc0, nc1, nids = gc0[norm], gc1[norm], gi[norm]
                    ncells = span[norm, 0] * span[norm, 1] * span[norm, 2]
                    if int(ncells.sum()) <= _QUERY_CELL_BUDGET:
                        self._lookup_cells(nc0, nc1, nids, qlo, qhi, static_mask, parts_a, parts_b)
                    else:
                        cum = np.cumsum(ncells, dtype=np.int64)
                        pos = 0
                        while pos < len(nids):
                            limit = (int(cum[pos - 1]) if pos else 0) + _QUERY_CELL_BUDGET
                            end = int(np.searchsorted(cum, limit, side="right"))
                            if end <= pos:
                                end = pos + 1
                            self._lookup_cells(
                                nc0[pos:end], nc1[pos:end], nids[pos:end],
                                qlo, qhi, static_mask, parts_a, parts_b,
                            )
                            pos = end
                if big.any():
                    bi = gi[big]
                    self.last_fallback_queries = len(bi)
                    big_local[bi] = True
                    pa_b, pb_b = _aabb_overlap_pairs(qlo[bi], qhi[bi], self.lo, self.hi, self._cols)
                    if static_mask is not None and len(pb_b):
                        keep = static_mask[pb_b]
                        pa_b, pb_b = pa_b[keep], pb_b[keep]
                    if len(pa_b):
                        parts_a.append(bi[pa_b])
                        parts_b.append(pb_b)

        if len(self.overflow):
            rem = np.flatnonzero(~big_local).astype(np.int64)
            if len(rem):
                if static_mask is not None:
                    ov_keep = static_mask[self.overflow]
                    ov_ids = self.overflow[ov_keep]
                    ov_lo = self.overflow_lo[ov_keep]
                    ov_hi = self.overflow_hi[ov_keep]
                else:
                    ov_ids = self.overflow
                    ov_lo = self.overflow_lo
                    ov_hi = self.overflow_hi
                if len(ov_ids):
                    pa_o, pk_o = _aabb_overlap_pairs(qlo[rem], qhi[rem], ov_lo, ov_hi)
                    if len(pa_o):
                        parts_a.append(rem[pa_o])
                        parts_b.append(ov_ids[pk_o])

        if not parts_a:
            empty = np.empty(0, dtype=np.int64)
            return empty, empty
        pa = parts_a[0] if len(parts_a) == 1 else np.concatenate(parts_a)
        pb = parts_b[0] if len(parts_b) == 1 else np.concatenate(parts_b)
        if not len(pa):
            empty = np.empty(0, dtype=np.int64)
            return empty, empty
        n_static = np.int64(self.n)
        u = np.unique(pa.astype(np.int64) * n_static + pb.astype(np.int64))
        pa = u // n_static
        pb = u % n_static
        ok = ((qlo[pa] <= self.hi[pb]) & (qhi[pa] >= self.lo[pb])).all(axis=1)
        return ka[pa[ok]], pb[ok]


def _rotation(axis, degrees):
    angle = math.radians(degrees)
    c = math.cos(angle)
    return (c * np.eye(3) + math.sin(angle) * np.cross(np.eye(3), axis)
            + (1 - c) * np.outer(axis, axis))


def _parse_sweep(pair):
    if "sweep" not in pair:
        return None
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
    pivot = _vector(sweep, "pivot") if key == "degrees" else None
    return key, axis, np.linspace(start, stop, samples), pivot


def _poses(a, pair):
    spec = _parse_sweep(pair)
    if spec is None:
        yield {}, a
        return
    key, axis, values, pivot = spec
    for value in values:
        if key == "translation_m":
            yield {key: float(value)}, a + value * axis
        else:
            rotation = _rotation(axis, float(value))
            yield {key: float(value)}, (a - pivot) @ rotation.T + pivot


def _format_issue(a, b, minimum, pose, hits, gap):
    at = ""
    if "degrees" in pose:
        at = f" at {pose['degrees']:g}°"
    elif "translation_m" in pose:
        at = f" at {pose['translation_m']:g} m of travel"
    if hits:
        return f"{a} and {b} make contact{at}."
    if gap < minimum:
        return f"{a} and {b} have a {gap:g} m gap{at}, below {minimum:g} m."
    return None


def _build_static(names, mesh_cache, min_cell_size=0.0):
    tris = np.concatenate([mesh_cache[n] for n in names])
    counts = np.array([len(mesh_cache[n]) for n in names], dtype=np.int64)
    owners = np.repeat(np.arange(len(names), dtype=np.int64), counts)
    slo = np.empty((len(names), 3), dtype=np.float64)
    shi = np.empty((len(names), 3), dtype=np.float64)
    for k, n in enumerate(names):
        pts = mesh_cache[n].reshape(-1, 3)
        slo[k] = pts.min(axis=0)
        shi[k] = pts.max(axis=0)
    grid = Grid(tris, min_cell_size=min_cell_size)
    name_to_idx = {n: k for k, n in enumerate(names)}
    return tris, owners, slo, shi, grid, name_to_idx


def _run_near_pair(pair_index, moving, fixed, minimum, near_m, sweep, swap,
                   static_names, min_cell_size, mesh_cache, grid_cache,
                   issues, measurements, summary, stats):
    if static_names not in grid_cache:
        grid_cache[static_names] = _build_static(static_names, mesh_cache, min_cell_size=min_cell_size)
        stats["grid_builds"] += 1
    S, so, slo, shi, grid, s_name_to_idx = grid_cache[static_names]

    q_names = fixed if swap else moving
    Q = np.concatenate([mesh_cache[n] for n in q_names])
    q_counts = np.array([len(mesh_cache[n]) for n in q_names], dtype=np.int64)
    qo = np.repeat(np.arange(len(q_names), dtype=np.int64), q_counts)
    qstart = np.cumsum(q_counts) - q_counts

    n_moving = len(moving)
    n_fixed = len(fixed)
    n_pairs = n_moving * n_fixed
    if swap:
        s_allowed = np.ones(len(static_names), dtype=bool)
        s_to_out = np.full(len(static_names), -1, dtype=np.int64)
        for a_idx, name in enumerate(moving):
            s_to_out[s_name_to_idx[name]] = a_idx
    else:
        s_allowed = np.zeros(len(static_names), dtype=bool)
        s_to_out = np.full(len(static_names), -1, dtype=np.int64)
        for b_idx, name in enumerate(fixed):
            si = s_name_to_idx[name]
            s_allowed[si] = True
            s_to_out[si] = b_idx
    all_s_allowed = bool(s_allowed.all())

    m_max = max(float(np.abs(mesh_cache[n]).max()) for n in moving)
    f_max = max(float(np.abs(mesh_cache[n]).max()) for n in fixed)
    scale = max(1.0, m_max, f_max)
    if sweep is not None:
        s_key, s_axis, s_values, s_pivot = sweep
        if s_pivot is not None:
            scale = max(scale, float(np.abs(s_pivot).max()) + float(np.linalg.norm(s_pivot)))
        else:
            scale = max(scale, m_max + float(np.abs(s_values).max()))
        pose_values = list(s_values)
    else:
        s_key = s_axis = s_pivot = None
        pose_values = [None]

    r = float(max(near_m, minimum, CONTACT_M))
    pad = 1e-5 * scale
    r_pad = r + pad
    contact_d2 = CONTACT_M ** 2

    for value in pose_values:
        if s_key is None:
            pose = {}
            P = Q
            rot = None
            shift = None
        elif s_key == "translation_m":
            v = float(value)
            pose = {s_key: v}
            shift = v * s_axis
            P = Q - shift if swap else Q + shift
            rot = None
        else:
            v = float(value)
            pose = {s_key: v}
            rot = _rotation(s_axis, v)
            P = (Q - s_pivot) @ (rot if swap else rot.T) + s_pivot
            shift = None

        tlo, thi = _aabb(P)
        plo = np.minimum.reduceat(tlo, qstart) - r_pad
        phi = np.maximum.reduceat(thi, qstart) + r_pad
        ok = ((plo[:, None] <= shi[None]) & (phi[:, None] >= slo[None])).all(axis=2)
        if not all_s_allowed:
            ok[:, ~s_allowed] = False

        stats["rows_checked"] += n_pairs
        stats["aabb_survivors"] += int(ok.sum())

        results = {}
        if ok.any():
            kq = np.flatnonzero(ok.any(axis=1)[qo]).astype(np.int64)
            s_active = ok.any(axis=0)
            static_mask = None if s_active.all() else s_active[so]
            iq_local, is_ = grid.query(None, r_pad, static_mask=static_mask, bounds=(tlo[kq], thi[kq]))
            stats["fallback_queries"] += grid.last_fallback_queries
            iq = kq[iq_local]
            keep = ok[qo[iq], so[is_]]
            iq, is_ = iq[keep], is_[keep]
            stats["candidate_pairs"] += len(iq)

            if len(iq):
                if swap:
                    b_ids = qo[iq]
                    a_ids = s_to_out[so[is_]]
                else:
                    a_ids = qo[iq]
                    b_ids = s_to_out[so[is_]]
                pair_keys = b_ids * n_moving + a_ids

                for start in range(0, len(iq), _CLOSEST_BATCH):
                    sl = slice(start, start + _CLOSEST_BATCH)
                    if swap:
                        d2, pts = _closest(S[is_[sl]], P[iq[sl]])
                    else:
                        d2, pts = _closest(P[iq[sl]], S[is_[sl]])
                    bp = pair_keys[sl]
                    order = np.argsort(bp, kind="stable")
                    sp = bp[order]
                    sd2 = d2[order]
                    spts = pts[order]
                    cuts = np.flatnonzero(np.diff(sp)) + 1
                    starts = np.r_[0, cuts]
                    ends = np.r_[cuts, len(sp)]
                    for st, en in zip(starts, ends):
                        pk = int(sp[st])
                        seg_d2 = sd2[st:en]
                        c = int(np.count_nonzero(seg_d2 <= contact_d2))
                        k = int(seg_d2.argmin())
                        best_d2 = float(seg_d2[k])
                        prev = results.get(pk)
                        if prev is None:
                            results[pk] = [c, best_d2, spts[st + k]]
                        else:
                            prev[0] += c
                            if best_d2 < prev[1]:
                                prev[1] = best_d2
                                prev[2] = spts[st + k]

        near_count = 0
        min_d = math.inf
        for pk in sorted(results):
            contacts, best_d2, loc = results[pk]
            dist = 0.0 if contacts else math.sqrt(best_d2)
            if not contacts and dist >= r:
                continue
            b_idx, a_idx = divmod(pk, n_moving)
            a_name, b_name = moving[a_idx], fixed[b_idx]
            if swap:
                if rot is not None:
                    loc = (loc - s_pivot) @ rot.T + s_pivot
                elif shift is not None:
                    loc = loc + shift
            measurements.append(dict(
                a=a_name, b=b_name, clearance_m=minimum, **pose,
                intersections=contacts, distance_m=dist, location_m=loc.tolist(),
            ))
            issue = _format_issue(a_name, b_name, minimum, pose, contacts, dist)
            if issue is not None:
                issues.append(issue)
            near_count += 1
            if dist < min_d:
                min_d = dist

        if near_count:
            summary.append(dict(
                pair=pair_index, **pose, checked=n_pairs, near=near_count, min_distance_m=min_d,
            ))
        else:
            summary.append(dict(
                pair=pair_index, **pose, checked=n_pairs, near=0, beyond_m=r,
            ))


def run(config, out):
    """Return the report to the caller. All motion is on copies, never the scene."""
    if (not isinstance(config, dict) or set(config) != {"pairs"}
            or not isinstance(config["pairs"], list) or not config["pairs"]):
        raise ValueError("Specify a nonempty pairs list")
    graph = bpy.context.evaluated_depsgraph_get()
    mesh_cache = {}
    parsed = []
    any_near = False
    for pair_index, pair in enumerate(config["pairs"]):
        if not isinstance(pair, dict) or set(pair) - {"a", "b", "clearance_m", "sweep", "near_m"}:
            raise ValueError("Expected a pair with a, b and optional clearance_m, sweep and near_m")
        moving, fixed = _names(pair.get("a")), _names(pair.get("b"))
        if len(set(moving + fixed)) != len(moving + fixed):
            raise ValueError("A mesh may occur only once per pair")
        minimum = pair.get("clearance_m", 0)
        if not _number(minimum) or minimum < 0:
            raise ValueError("clearance_m must be a finite nonnegative distance")
        near_m = None
        if "near_m" in pair:
            near_m = pair["near_m"]
            if not _number(near_m) or near_m < 0:
                raise ValueError("near_m must be a finite nonnegative distance")
            any_near = True
        sweep = _parse_sweep(pair)
        for name in moving + fixed:
            if name not in mesh_cache:
                mesh_cache[name] = _mesh(name, graph)
        parsed.append((pair_index, pair, moving, fixed, minimum, near_m, sweep))

    # Option F: non-swapped near_m pairs sharing the same mesh union with distinct fixed sets
    # share one static grid built over that union.
    union_fixed_sets = {}
    for pair_index, pair, moving, fixed, minimum, near_m, sweep in parsed:
        if near_m is None:
            continue
        m_tris = sum(len(mesh_cache[n]) for n in moving)
        f_tris = sum(len(mesh_cache[n]) for n in fixed)
        if m_tris <= f_tris:
            union_key = frozenset(moving) | frozenset(fixed)
            union_fixed_sets.setdefault(union_key, set()).add(frozenset(fixed))

    # Plan static grid keys and max 2*r cell-size floor across pairs sharing each grid.
    pair_plans = {}
    static_min_cell = {}
    for pair_index, pair, moving, fixed, minimum, near_m, sweep in parsed:
        if near_m is None:
            continue
        m_tris = sum(len(mesh_cache[n]) for n in moving)
        f_tris = sum(len(mesh_cache[n]) for n in fixed)
        swap = m_tris > f_tris
        if swap:
            static_names = tuple(sorted(moving))
        else:
            union_key = frozenset(moving) | frozenset(fixed)
            if len(union_fixed_sets[union_key]) > 1:
                static_names = tuple(sorted(union_key))
            else:
                static_names = tuple(sorted(fixed))
        r = float(max(near_m, minimum, CONTACT_M))
        pair_plans[pair_index] = (swap, static_names)
        if 2.0 * r > static_min_cell.get(static_names, 0.0):
            static_min_cell[static_names] = 2.0 * r

    issues, measurements, summary = [], [], []
    stats = dict(grid_builds=0, rows_checked=0, aabb_survivors=0, candidate_pairs=0, fallback_queries=0)
    grid_cache = {}

    for pair_index, pair, moving, fixed, minimum, near_m, sweep in parsed:
        if near_m is None:
            for b in fixed:
                triangles = mesh_cache[b]
                index = list(_index(triangles))
                for a in moving:
                    for pose, surface in _poses(mesh_cache[a], pair):
                        result = _measure(surface, triangles, index)
                        measurements.append(dict(a=a, b=b, clearance_m=minimum, **pose, **result))
                        issue = _format_issue(
                            a, b, minimum, pose, result["intersections"], result["distance_m"],
                        )
                        if issue is not None:
                            issues.append(issue)
            continue

        swap, static_names = pair_plans[pair_index]
        _run_near_pair(
            pair_index, moving, fixed, minimum, near_m, sweep, swap,
            static_names, static_min_cell[static_names], mesh_cache, grid_cache,
            issues, measurements, summary, stats,
        )

    if any_near:
        return dict(issues=issues, measurements=measurements, summary=summary, stats=stats)
    return dict(issues=issues, measurements=measurements)
