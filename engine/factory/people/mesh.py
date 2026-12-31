"""What every part of a person goes through on its way from a scan to the game (#2498): reduce, unwrap, bake, and skin weights.

Metres, Z up, facing -Y, their left at +X, standing in the rig's rest pose. A "part" is a dict: v, f (triangles), uv (a pair for each corner),
n, w (weights on the joints), and the texture set and surface it belongs to.
"""
import json
import os
import cv2
import numpy as np
import scipy.sparse as sp
import trimesh
from scipy import ndimage
from scipy.spatial import cKDTree
from trimesh.ray.ray_pyembree import RayMeshIntersector


def person(path):
    """A person's file, with the folders it names made whole (`~` is home, anything else is beside the file) and each part that is
    `like` another filled in from it."""
    p, here = json.load(open(path)), os.path.dirname(os.path.abspath(path))
    for k in ('body', 'scans'):
        p[k] = os.path.normpath(os.path.join(here, os.path.expanduser(p[k])))

    def over(a, b):
        return {**a, **{k: over(a[k], x) if isinstance(x, dict) and isinstance(a.get(k), dict) else x for k, x in b.items()}}

    def whole(name):
        q = dict(p['parts'][name])
        first = q.pop('like', None)
        return q if first is None else over({'scan': first, **whole(first)}, q)
    p['parts'] = {name: whole(name) for name in p['parts']}
    return p


def unit(a):
    return a / np.maximum(np.linalg.norm(a, axis=-1, keepdims=True), 1e-20)


def step(x, a, b):
    t = np.clip((x - a) / (b - a), 0, 1)
    return t * t * (3 - 2 * t)


def vnormals(v, f):
    """Normals of a triangle mesh, each corner counted by its angle."""
    o = np.zeros_like(v, float)
    for k in range(3):
        a, b, c = v[f[:, k]], v[f[:, (k + 1) % 3]], v[f[:, (k + 2) % 3]]
        n = np.cross(b - a, c - a)
        l = np.linalg.norm(n, axis=1)
        np.add.at(o, f[:, k], n / np.maximum(l, 1e-14)[:, None] * np.arctan2(l, ((b - a) * (c - a)).sum(1))[:, None])
    return unit(o)


def neighbours(f, n):
    e = np.vstack([f[:, [k, (k + 1) % f.shape[1]]] for k in range(f.shape[1])])
    A = sp.csr_matrix((np.ones(len(e)), (e[:, 0], e[:, 1])), (n, n))
    A = ((A + A.T) > 0).astype(float)
    return sp.diags(1 / np.maximum(np.asarray(A.sum(1)).ravel(), 1)) @ A


def smooth(x, f, rounds, share=.5, only=None):
    A = neighbours(f, len(x))
    for _ in range(rounds):
        d = A @ x - x
        x = x + d * share * (1 if only is None else only.reshape(-1, *[1] * (x.ndim - 1)))
    return x


def skin(p, voxel, gap):
    """One closed even skin all round a sheet given as dense points, `gap` off it on both sides.

    A scanned garment is an open sheet whose triangles face either way, so nothing about it says inside or outside. This does: it is
    the surface where the distance to the sheet is `gap`. `gap` must be over .87 of `voxel`, or the sheet slips between the cells.
    """
    from skimage.measure import marching_cubes
    lo = p.min(0) - 4 * voxel
    dim = np.ceil((p.max(0) + 4 * voxel - lo) / voxel).astype(int) + 1
    near = np.zeros(dim, bool)
    near[tuple(((p - lo) / voxel).round().astype(int).T)] = True
    r = int(np.ceil(gap / voxel + 1.5))
    ball = np.linalg.norm(np.mgrid[-r:r + 1, -r:r + 1, -r:r + 1], axis=0) <= r + .1
    near = ndimage.binary_dilation(near, ball)
    at = np.argwhere(near)
    away = np.full(dim, gap + 2 * voxel, np.float32)
    away[near] = cKDTree(p).query(at * voxel + lo, workers=-1, distance_upper_bound=gap + 2 * voxel)[0].clip(0, gap + 2 * voxel)
    v, f, _, _ = marching_cubes(away, gap)
    v, f = v.astype(float) * voxel + lo, f.astype(np.int64)
    if np.einsum('ij,ij->', v[f[:, 0]], np.cross(v[f[:, 1]], v[f[:, 2]])) < 0:
        f = f[:, ::-1]
    return v, f


def compact(v, f, *more):
    used, inv = np.unique(f, return_inverse=True)
    return (v[used], inv.reshape(f.shape), *(m[used] for m in more))


def pieces(f, n):
    from scipy.sparse.csgraph import connected_components
    e = np.vstack([f[:, [0, 1]], f[:, [1, 2]]])
    _, l = connected_components(sp.csr_matrix((np.ones(len(e)), (e[:, 0], e[:, 1])), (n, n)), False)
    return l[f[:, 0]]


def directions(n, seed=0):
    i = np.arange(n) + .5
    z = 1 - 2 * i / n
    a = np.pi * (1 + 5 ** .5) * i + seed
    r = np.sqrt(1 - z * z)
    return np.c_[r * np.cos(a), r * np.sin(a), z]


class Caster:
    """Rays against a mesh."""

    def __init__(self, v, f):
        self.v, self.f = np.asarray(v, float), f
        self.t = RayMeshIntersector(trimesh.Trimesh(self.v, f, process=False), scale_to_box=False)

    def blocked(self, o, d):
        return self.t.intersects_any(o, d)

    def first(self, o, d):
        """Triangle hit first (-1: none), and how far."""
        t = self.t.intersects_first(o, d)
        hit = t >= 0
        far = np.full(len(o), np.inf)
        a, b, c = (self.v[self.f[t[hit], k]] for k in range(3))
        n = np.cross(b - a, c - a)
        far[hit] = ((a - o[hit]) * n).sum(1) / np.where(np.abs((d[hit] * n).sum(1)) < 1e-20, 1e-20, (d[hit] * n).sum(1))
        return t, far

    def bary(self, t, p):
        a, b, c = (self.v[self.f[t, k]] for k in range(3))
        e1, e2, d = b - a, c - a, p - a
        aa, bb, ab, da, db = (e1 * e1).sum(1), (e2 * e2).sum(1), (e1 * e2).sum(1), (d * e1).sum(1), (d * e2).sum(1)
        k = np.maximum(aa * bb - ab * ab, 1e-24)
        x, y = (bb * da - ab * db) / k, (aa * db - ab * da) / k
        w = np.clip(np.c_[1 - x - y, x, y], 0, 1)
        return w / w.sum(1, keepdims=True)


def open_sky(p, n, casters, rays=64, lift=2e-3, seed=0, reach=None, above=-1):
    """How much of the half dome over each point is free: 1 out in the open. Directions steeper down than `above` do not count."""
    seen, tot = np.zeros(len(p)), np.zeros(len(p))
    for u in directions(rays, seed):
        if u[2] < above:
            continue
        c = n @ u
        s = c > .02
        o = p[s] + n[s] * lift
        d = np.repeat(u[None], s.sum(), 0)
        free = np.ones(s.sum(), bool)
        for k in casters:
            if reach is None:
                free &= ~k.blocked(o, d)
            else:
                free &= k.first(o, d)[1] > reach
        seen[s] += free * c[s]
        tot[s] += c[s]
    return seen / np.maximum(tot, 1e-9)


def turned_to(p, n, own, body, rays=70, lift=1e-3):
    """How much of what each point faces is the body: a lining looks at it, the outside of a sleeve at the garment or the sky."""
    seen, tot = np.zeros(len(p)), np.zeros(len(p))
    for u in directions(rays, 1):
        c = n @ u
        s = np.nonzero(c > .1)[0]
        o = p[s] + n[s] * lift
        d = np.repeat(u[None], len(s), 0)
        seen[s] += (body.first(o, d)[1] < own.first(o, d)[1]) * c[s]
        tot[s] += c[s]
    return seen / np.maximum(tot, 1e-9)


def reduce(v, f, count):
    import fast_simplification as fs
    a, b = fs.simplify(v.astype(np.float32), f.astype(np.uint32), target_count=int(count), agg=4)
    return a.astype(float), b.astype(np.int64)


def unwrap(v, f, size, pad=4, groups=None):
    """UVs for each corner, packed in one square of `size` texels."""
    import xatlas
    at = xatlas.Atlas()
    c, p = xatlas.ChartOptions(), xatlas.PackOptions()
    c.max_cost, c.normal_deviation_weight, c.roundness_weight, c.straightness_weight, c.max_iterations = 6.0, 1.2, .01, 3.0, 3
    p.resolution, p.padding, p.bilinear, p.rotate_charts, p.create_image = size, pad, True, True, False
    for g in groups if groups is not None else [np.arange(len(f))]:
        at.add_mesh(v.astype(np.float32), f[g].astype(np.uint32))
    at.generate(c, p)
    uv = np.zeros((len(f), 3, 2))
    for i, g in enumerate(groups if groups is not None else [np.arange(len(f))]):
        m, idx, u = at[i]
        # xatlas may drop or reorder nothing: triangle k in is triangle k out.
        uv[g] = u[idx]
    return uv, at.chart_count, at.utilization


def split(v, f, uv, *more):
    """Vertices cut apart where their UVs differ, as the game stores them. Gives v, f, uv a vertex, and which vertex each was."""
    k = np.c_[f.ravel(), np.round(uv.reshape(-1, 2) * 65536)].astype(np.int64)
    _, first, inv = np.unique(k, axis=0, return_index=True, return_inverse=True)
    src = f.ravel()[first]
    return v[src], inv.reshape(-1, 3), uv.reshape(-1, 2)[first], src


def tangents(v, f, uv, n):
    e1, e2 = v[f[:, 1]] - v[f[:, 0]], v[f[:, 2]] - v[f[:, 0]]
    d1, d2 = uv[f[:, 1]] - uv[f[:, 0]], uv[f[:, 2]] - uv[f[:, 0]]
    s = np.sign(d1[:, 0] * d2[:, 1] - d1[:, 1] * d2[:, 0])[:, None]
    w = np.linalg.norm(np.cross(e1, e2), axis=1, keepdims=True)
    T, B = unit((e1 * d2[:, 1:] - e2 * d1[:, 1:]) * s) * w, unit((e2 * d1[:, :1] - e1 * d2[:, :1]) * s) * w
    t, b = np.zeros_like(v), np.zeros_like(v)
    for c in range(3):
        np.add.at(t, f[:, c], T), np.add.at(b, f[:, c], B)
    t = t - n * (t * n).sum(1, keepdims=True)
    bad = np.linalg.norm(t, axis=1) < 1e-12
    t[bad] = np.cross(n[bad], [.3, .5, .8])
    t = unit(t)
    return np.c_[t, np.where((np.cross(n, t) * b).sum(1) < 0, -1.0, 1.0)]


class Texels:
    """The texels a mesh covers, and where on it each one lies. UVs run up; pictures run down."""

    def __init__(self, v, f, uv, n, size):
        self.size, self.v, self.f, self.uv = size, v, f, uv
        ids = np.zeros((size, size), np.int32)
        q = np.stack([uv[:, 0] * size - .5, (1 - uv[:, 1]) * size - .5], -1)[f]
        for i, t in enumerate(np.int32(np.round(q * 256))):
            cv2.fillConvexPoly(ids, t, i + 1, lineType=8, shift=8)
        yx = np.argwhere(ids > 0)
        self.at = yx[:, 0] * size + yx[:, 1]
        self.t = t = ids[yx[:, 0], yx[:, 1]] - 1
        p = np.c_[(yx[:, 1] + .5) / size, 1 - (yx[:, 0] + .5) / size]
        a, b, c = (uv[f[t, k]] for k in range(3))
        e1, e2, d = b - a, c - a, p - a
        r = e1[:, 0] * e2[:, 1] - e1[:, 1] * e2[:, 0]
        r = np.where(np.abs(r) < 1e-14, 1e-14, r)
        x, y = (d[:, 0] * e2[:, 1] - d[:, 1] * e2[:, 0]) / r, (e1[:, 0] * d[:, 1] - e1[:, 1] * d[:, 0]) / r
        w = np.clip(np.c_[1 - x - y, x, y], -.35, 1.35)
        self.w = w / w.sum(1, keepdims=True)
        T = tangents(v, f, uv, n)
        self.p, self.n, self.tan = self.of(v), unit(self.of(n)), unit(self.of(T[:, :3]))
        self.sign = np.where(self.of(T[:, 3:])[:, 0] < 0, -1.0, 1.0)
        self.covered = ids > 0

    def of(self, a):
        return np.einsum('ij,ijk->ik', self.w, a[self.f[self.t]])

    def picture(self, a, fill=0.0):
        a = np.asarray(a, np.float32)
        out = np.full((self.size * self.size, *a.shape[1:]), fill, np.float32)
        out[self.at] = a
        return out.reshape(self.size, self.size, *a.shape[1:])

    def local(self, n):
        """A normal in the frame the game rebuilds at each texel (characters-wgsl.ts)."""
        t = unit(self.tan - self.n * (self.tan * self.n).sum(1, keepdims=True))
        b = np.cross(self.n, t) * self.sign[:, None]
        l = np.c_[(n * t).sum(1), (n * b).sum(1), np.maximum((n * self.n).sum(1), .05)]
        return unit(l)

    def world(self, l):
        """The other way: from the frame of each texel to the model's."""
        t = unit(self.tan - self.n * (self.tan * self.n).sum(1, keepdims=True))
        b = np.cross(self.n, t) * self.sign[:, None]
        return unit(t * l[:, :1] + b * l[:, 1:2] + self.n * l[:, 2:])


def bleed(im, covered, rounds=24):
    """Colours run out past the edges of the pieces, so mips never meet the background."""
    im, m = np.asarray(im, np.float32).copy(), covered.astype(np.float32)
    k = np.ones((3, 3), np.float32)
    wide = lambda a: a[..., None] if im.ndim == 3 else a
    for _ in range(rounds):
        s = cv2.filter2D(im * wide(m), -1, k, borderType=cv2.BORDER_CONSTANT)
        c = cv2.filter2D(m, -1, k, borderType=cv2.BORDER_CONSTANT)
        new = (m < .5) & (c > 0)
        im[new] = (s[new].T / c[new]).T
        m[new] = 1
    im[m < .5] = im[covered].mean(0)
    return im


def save(path, im):
    im = np.uint8(np.clip(im, 0, 1) * 255 + .5)
    cv2.imwrite(path, im[..., ::-1] if im.shape[-1] == 3 else im[..., [2, 1, 0, 3]])


def linear(c):
    return np.where(c <= .04045, c / 12.92, ((c + .055) / 1.055) ** 2.4)


def srgb(c):
    return np.where(c <= .0031308, c * 12.92, 1.055 * np.maximum(c, 1e-9) ** (1 / 2.4) - .055)


class Body:
    """The shared body: `v`, its triangles, its weights on the rig's joints, and the joints."""

    def __init__(self, folder):
        d = np.load(f'{folder}/body.npz', allow_pickle=True)
        self.v, self.quads = d['v'].astype(float), d['faces4'][d['faces4'].max(1) < 13380].astype(np.int64)
        self.f = np.vstack([self.quads[:, [0, 1, 2]], self.quads[:, [0, 2, 3]]])
        rig = json.load(open(f'{folder}/rig_b.json'))
        self.rig, self.joints = rig, list(rig['joints'])
        self.at = {k: np.array(p) for k, p in json.load(open(f'{folder}/joints.json')).items()}
        sides = ('Left', 'Right')
        self.extra = [f'{s}Hand{f}{k}' for s in sides for f in ('Fore', 'Middle', 'Ring', 'Pinky') for k in (1, 2, 3)] + [f'{s}HandPollex{k}' for s in sides for k in (2, 3)]
        self.names = self.joints + self.extra
        self.ix = {n: i for i, n in enumerate(self.names)}
        self.w = np.zeros((13380, len(self.names)))
        for k, n in enumerate(str(x) for x in d['names']):
            self.w[:, self.ix[self.game(n)]] += d['W'][:13380, k]
        self.used = np.unique(self.quads)

    @staticmethod
    def game(n):
        """The joint of the game's rig that a bone of the body moves with."""
        for s in ('Left', 'Right'):
            for f in ('Index', 'Middle', 'Ring', 'Pinky'):
                if n.startswith(f'{s}Hand{f}'):
                    return f'{s}Hand' + ('Fore' if f == 'Index' else f) + n[-1]
            if n.startswith(f'{s}HandThumb') and n[-1] in '23':
                return f'{s}HandPollex{n[-1]}'
        return n

    def of(self, *starts):
        """The share of each vertex that moves with joints of these names."""
        return self.w[:, [i for i, n in enumerate(self.names) if any(s in n for s in starts)]].sum(1)

    def near(self, p, allow, k=10):
        """The weights of the nearest skin among the vertices allowed."""
        c = self.used[allow[self.used]]
        d, i = cKDTree(self.v[c]).query(p, k=k)
        w = 1 / np.maximum(d, 1e-4) ** 2
        return np.einsum('ij,ijk->ik', w / w.sum(1, keepdims=True), self.w[c][i])

    def shift(self, x, a, b, share):
        """Moves a share of the weight on joint a over to joint b."""
        m = x[:, self.ix[a]] * share
        x[:, self.ix[a]] -= m
        x[:, self.ix[b]] += m
        return x
