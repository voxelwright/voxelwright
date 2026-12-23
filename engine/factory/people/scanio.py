"""A dense scan as points: loading, normals, and quick pictures of it (#2498). Numpy only.

A scan's vertices are as fine as its voxels, so a picture is made by dropping the vertices themselves into pixels, nearest last.
"""
import numpy as np


class Scan:
    def __init__(self, v, n, c, f=None):
        self.v, self.n, self.c, self.f = v, n, c, f

    @classmethod
    def load(cls, path, faces=False):
        d = np.load(path)
        v, f, c = d['v'], d['f'], d['c']
        # The model does not wind its triangles one way, so a plain sum of their normals cancels out. Each vertex takes one of
        # its triangles as the reference and turns the others to it. Which side is out is left open: whoever reads a normal knows.
        ref = np.zeros_like(v)
        parts = [f[i:i + 4_000_000] for i in range(0, len(f), 4_000_000)]
        cross = lambda t: np.cross(v[t[:, 1]] - v[t[:, 0]], v[t[:, 2]] - v[t[:, 0]])
        for t in parts:
            k = cross(t)
            for j in range(3):
                ref[t[:, j]] = k
        n = np.zeros_like(v)
        for t in parts:
            k = cross(t)
            for j in range(3):
                i = t[:, j]
                w = np.sign(np.einsum('ij,ij->i', k, ref[i]))
                for x in range(3):
                    n[:, x] += np.bincount(i, k[:, x] * w, len(v)).astype(np.float32)
        n /= np.maximum(np.linalg.norm(n, axis=1, keepdims=True), 1e-20)
        return cls(v, n, c.astype(np.float32) / 255, f if faces else None)

    def keep(self, m):
        return Scan(self.v[m], self.n[m], self.c[m])


def turn(deg):
    """World to view for a camera that many degrees round from the front towards their left: x right, y up, z towards the eye."""
    t = np.radians(deg)
    c, s = np.cos(t), np.sin(t)
    return np.float32([[c, s, 0], [0, 0, 1], [s, -c, 0]])


def splat(v, attrs, R, centre, span, size, grow=1):
    """Pixels (size x size x channels) and the index of the vertex in each (-1: none), looking along R."""
    p = (v - np.float32(centre)) @ R.T
    x = ((p[:, 0] / span + .5) * size).astype(np.int64)
    y = ((.5 - p[:, 1] / span) * size).astype(np.int64)
    ok = (x >= 0) & (y >= 0) & (x < size - 1) & (y < size - 1)
    idx = np.nonzero(ok)[0]
    idx = idx[np.argsort(p[idx, 2], kind='stable')]
    who = np.full(size * size, -1, np.int64)
    for dx in range(grow):
        for dy in range(grow):
            k = (y[idx] + dy) * size + x[idx] + dx
            if dx or dy:
                z = np.full(size * size, -1e9, np.float32)
                has = who >= 0
                z[has] = p[who[has], 2]
                q = p[idx, 2] > z[k]
                who[k[q]] = idx[q]
            else:
                who[k] = idx
    who = who.reshape(size, size)
    out = np.where((who >= 0)[..., None], attrs[np.maximum(who, 0)], 0)
    return out, who


def clay(n, R, key=(-.45, .55, .70), fill=(.8, .1, .5)):
    """Grey clay under a studio key and a soft fill, for judging form."""
    m = n @ R.T
    m = m * np.where(m[:, 2:] < 0, -1, 1)
    u = lambda a: np.float32(a) / np.linalg.norm(a)
    k = np.clip(m @ u(key), 0, 1)
    h = np.clip(m @ u(np.float32(key) / np.linalg.norm(key) + [0, 0, 1]), 0, 1) ** 28
    s = .10 + .72 * k + .16 * np.clip(m @ u(fill), 0, 1) + .10 * h + .06 * m[:, 1]
    return np.repeat(np.clip(s, 0, 1)[:, None], 3, 1).astype(np.float32)


def sheet(scan, turns, centre, span, size=700, path=None, grow=1, colour=True):
    import cv2
    rows = []
    for how in (['clay', 'colour'] if colour else ['clay']):
        row = []
        for t in turns:
            R = turn(t)
            a = clay(scan.n, R) ** (1 / 1.6) if how == 'clay' else scan.c[:, :3]
            im, who = splat(scan.v, a, R, centre, span, size, grow)
            im = np.where((who < 0)[..., None], .22, im)
            row.append(im)
        rows.append(np.hstack(row))
    out = np.uint8(np.clip(np.vstack(rows)[..., ::-1], 0, 1) * 255)
    if path:
        cv2.imwrite(path, out)
    return out


def wound(v, f):
    """The triangles with one side out. Two that share an edge should run along it in opposite ways; where they do not, one is turned.
    Every connected piece is then turned so that it holds a volume and not a hole."""
    from numba import njit

    @njit(cache=True)
    def walk(start, near, way, n):
        turn = np.zeros(n, np.int8)
        piece = np.full(n, -1, np.int32)
        stack = np.empty(n, np.int64)
        k = 0
        for s in range(n):
            if piece[s] >= 0:
                continue
            piece[s] = k
            turn[s] = 1
            stack[0] = s
            top = 1
            while top:
                top -= 1
                a = stack[top]
                for i in range(start[a], start[a + 1]):
                    b = near[i]
                    if piece[b] < 0:
                        piece[b] = k
                        turn[b] = turn[a] * way[i]
                        stack[top] = b
                        top += 1
            k += 1
        return turn, piece, k

    n, L = len(v), len(f)
    f = f.astype(np.int64)
    a, b = f.ravel(), f[:, [1, 2, 0]].ravel()
    key = np.minimum(a, b) * n + np.maximum(a, b)
    o = np.argsort(key, kind='stable')
    key, up, who = key[o], (a < b)[o], (o // 3)
    # Only edges with exactly two triangles say anything; a third makes a fold no side can be told of.
    two = np.r_[False, key[1:] == key[:-1]] & ~np.r_[False, False, key[2:] == key[:-2]] & ~np.r_[key[2:] == key[:-2], False, False][:len(key)]
    i = np.nonzero(two)[0]
    p, q, way = who[i - 1], who[i], np.where(up[i - 1] != up[i], 1, -1).astype(np.int8)
    s, t, w = np.r_[p, q], np.r_[q, p], np.r_[way, way]
    o = np.argsort(s, kind='stable')
    start = np.r_[0, np.cumsum(np.bincount(s, minlength=L))]
    turn, piece, k = walk(start, t[o], w[o], L)
    c = v.mean(0)
    vol = np.einsum('ij,ij->i', v[f[:, 0]] - c, np.cross(v[f[:, 1]] - c, v[f[:, 2]] - c)) * turn
    sign = np.sign(np.bincount(piece, vol, k))
    flip = turn * np.where(sign == 0, 1, sign)[piece] < 0
    f = f.copy()
    f[flip] = f[flip][:, ::-1]
    return f, piece, len(i) / max(len(np.unique(key)), 1)
