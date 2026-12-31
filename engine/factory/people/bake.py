"""Reading a scan at the points of a light mesh (#2498): its surface, its normals and the pictures it was made from."""
import json
import cv2
import numpy as np
from scipy.spatial import cKDTree
from mesh import Caster, unit


def dense_normals(v, f):
    """Area-weighted normals for millions of triangles."""
    n = np.zeros((len(v), 3), np.float32)
    for i in range(0, len(f), 2_000_000):
        t = f[i:i + 2_000_000]
        k = np.cross(v[t[:, 1]] - v[t[:, 0]], v[t[:, 2]] - v[t[:, 0]])
        for j in range(3):
            for x in range(3):
                n[:, x] += np.bincount(t[:, j], k[:, x], len(v)).astype(np.float32)
    return unit(n)


def faced(v, f, near, n):
    """Turns every triangle of a scan, in place, the way the surface nearest to it faces: a scan's own winding means nothing."""
    n = n[cKDTree(near).query(v, workers=-1)[1]].astype(np.float32)
    for i in range(0, len(f), 2_000_000):
        t = f[i:i + 2_000_000]
        k = np.cross(v[t[:, 1]] - v[t[:, 0]], v[t[:, 2]] - v[t[:, 0]])
        back = (k * (n[t[:, 0]] + n[t[:, 1]] + n[t[:, 2]])).sum(1) < 0
        f[i:i + 2_000_000][back] = t[back][:, ::-1]


class Pictures:
    """The posed views a scan was made from, looked up at points of the scan."""

    def __init__(self, folder, v):
        T = json.load(open(f'{folder}/transforms.json'))
        self.t = np.tan(T['camera_angle_x'] / 2)
        self.views = []
        for fr in T['frames']:
            im = cv2.imread(f"{folder}/{fr['file_path']}", -1).astype(np.float32) / 255
            M = np.array(fr['transform_matrix'])
            r, u, b, o = M[:3, 0], M[:3, 1], M[:3, 2], M[:3, 3]
            a = im[..., 3]
            inner = cv2.erode(a, np.ones((5, 5)))  # the outline of a cut-out mixes with its backdrop
            view = dict(im=im[..., 2::-1], a=inner, r=r, u=u, b=b, o=o, name=fr['name'])
            x, y, z = self.at(view, v)
            depth = np.full((1024, 1024), np.inf, np.float32)
            i, j = np.clip(y.astype(int), 0, 1023), np.clip(x.astype(int), 0, 1023)
            np.minimum.at(depth, (i, j), z.astype(np.float32))
            view['depth'] = cv2.erode(cv2.blur(np.where(np.isfinite(depth), depth, 99), (1, 1)), np.ones((3, 3)))
            self.views.append(view)

    def at(self, w, p):
        q = p - w['o']
        z = -(q @ w['b'])
        return ((q @ w['r']) / z / self.t * .5 + .5) * 1024 - .5, (.5 - (q @ w['u']) / z / self.t * .5) * 1024 - .5, z

    def sample(self, p, n, sharp=4, skip=(), blind=.006, first=None):
        """Colour at each point from the views that see it squarely, and how well it was seen. Generated views never agree to the
        millimetre, so where the view called `first` sees a point well enough the others stay out."""
        lead = next((n @ w['b'] for w in self.views if w['name'] == first), None)
        col, tot = np.zeros((len(p), 3), np.float32), np.zeros(len(p), np.float32)
        for w in self.views:
            if w['name'] in skip:
                continue
            x, y, z = (a.astype(np.float32) for a in self.at(w, p))
            look = lambda im: cv2.remap(im, x.reshape(-1, 1).clip(0, 1023), y.reshape(-1, 1).clip(0, 1023), cv2.INTER_LINEAR).reshape(len(p), *im.shape[2:]) if len(p) < 32767 else np.concatenate([
                cv2.remap(im, x[i:i + 30000].reshape(-1, 1).clip(0, 1023), y[i:i + 30000].reshape(-1, 1).clip(0, 1023), cv2.INTER_LINEAR).reshape(-1, *im.shape[2:]) for i in range(0, len(p), 30000)])
            free = z < look(w['depth']) + blind
            k = np.clip(n @ w['b'], 0, 1) ** sharp * free * (look(w['a']) > .9)
            if lead is not None and w['name'] != first:
                k = k * (1 - np.clip((lead - .22) / .2, 0, 1))
            col += look(w['im']) * k[:, None].astype(np.float32)
            tot += k.astype(np.float32)
        return col / np.maximum(tot, 1e-6)[:, None], tot


class Surface:
    """Millions of triangles that all face out, with their normals, to be looked up under points nearby."""

    def __init__(self, v, f, n=None):
        self.v, self.f = v, f
        self.n = dense_normals(v, f) if n is None else n
        self.cast = Caster(v, f)

    def under(self, p, n, up, down):
        """The scan's surface under each point of the light mesh: triangle, weights in it, and where there is one."""
        o, d = p + n * up, -n
        t, far = self.cast.first(o, d)
        ok = (t >= 0) & (far < up + down)
        # Hardly any surface here: the ray slid along a wall.
        k = np.zeros(len(p))
        k[ok] = (unit(np.cross(self.v[self.f[t[ok], 1]] - self.v[self.f[t[ok], 0]], self.v[self.f[t[ok], 2]] - self.v[self.f[t[ok], 0]])) * n[ok]).sum(1)
        ok &= np.abs(k) > .1
        w = np.zeros((len(p), 3))
        w[ok] = self.cast.bary(t[ok], o[ok] + d[ok] * far[ok, None])
        # Where the ray finds none, the nearest point of the scan stands in.
        miss = np.nonzero(~ok)[0]
        if len(miss):
            if not hasattr(self, 'tree'):
                self.some = np.arange(0, len(self.v), 5)
                self.tree = cKDTree(self.v[self.some])
            _, i = self.tree.query(p[miss], k=6, workers=-1)
            i = self.some[i]
            s = np.abs((self.n[i] * n[miss][:, None]).sum(2))
            i = i[np.arange(len(miss)), np.argmax(s, 1)]
        else:
            i = miss
        return t, w, ok, miss, i

    def carry(self, a, hit):
        t, w, ok, miss, i = hit
        out = np.zeros((len(t), *a.shape[1:]), np.float32)
        out[ok] = np.einsum('ij,ijk->ik', w[ok], a[self.f[t[ok]]])
        out[miss] = a[i]
        return out
