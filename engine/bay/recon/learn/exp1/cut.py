"""Cuts what the models read, from solved panoramas and the wall lines of `split.py`. Coordinates are metres from a
corner of the front, because cameras sit 70 km from the world's origin and half precision cannot hold that.

    cut.py E01 W03      # writes ~/.cache/vw-1867/learn/exp1/pack/ID/{pin,tile,pair}

pin:  one upright picture of the whole front a view, for models that read one picture
tile: a square of the front seen from several views at about the panorama's own sharpness, with the depth of the wall lines
pair: two views turned to look squarely at the wall, rows level with each other, so relief is a shift along a row.
      Zero shift lies BEHIND metres behind the wall"""
import json
import math
import sys

import cv2
import numpy as np

import split
import unroll
import world

PACK = split.OUT / 'pack'
NEAR = {'E01': 12, 'W03': 10}       # views a front is read from, nearest first
BEHIND, FRONT = 1.5, 2.5            # metres either side of the main line that a pair can see


class Wall:
    """The wall lines of a front as strips and as upright planes a ray can meet."""

    def __init__(self, name):
        self.spec = json.loads((split.OUT / f'fronts/{name}.json').read_text())
        ms = self.spec['masses']
        self.masses = [k for k, m in enumerate(ms) if m['y'][1] - m['y'][0] > .5]      # without the lids
        self.strips = [unroll.Strip(self.spec, k, unroll.ABOVE if k == self.masses[-1] else 0) for k in self.masses]
        along = np.asarray(self.spec['along']) / np.linalg.norm(self.spec['along'])
        self.along, self.out = np.array([along[0], 0, along[1]]), np.array([-along[1], 0, along[0]])
        o = np.asarray(self.spec['origin'])
        self.o = np.array([o[0], self.spec['ground'], o[1]]) + self.spec['main'] * self.out     # foot of the main line
        self.width, self.height = self.spec['width'], self.strips[-1].y1 - self.spec['ground']

    def depth(self, c, d):
        """Distance along rays `d` from `c` to the wall lines, inf where they miss."""
        best = np.full(d.shape[:-1], np.inf)
        for s in self.strips:
            for k in range(len(s.length)):
                n = np.array([s.n[k][0], 0, s.n[k][1]])
                with np.errstate(divide='ignore', invalid='ignore'):
                    t = ((s.p[k][0] - c[0]) * n[0] + (s.p[k][1] - c[2]) * n[2]) / (d @ n)
                p = c + t[..., None] * d
                a = (p[..., 0] - s.p[k][0]) * s.t[k][0] + (p[..., 2] - s.p[k][1]) * s.t[k][1]
                on = (t > 0) & (a >= 0) & (a <= s.length[k]) & (p[..., 1] >= s.y0) & (p[..., 1] <= s.y1) & (d @ n < 0)
                best = np.where(on & (t < best), t, best)
        return best


def pinhole(c, axes, f, w, h, cx=None, cy=None):
    """World rays (z = 1 in the camera) of a picture whose rows of `axes` are right, down and forward."""
    cx, cy = w / 2 if cx is None else cx, h / 2 if cy is None else cy
    u, v = np.meshgrid((np.arange(w) + .5 - cx) / f, (np.arange(h) + .5 - cy) / f)
    return np.stack([u, v, np.ones_like(u)], -1) @ axes


def take(pano, R, rays, f):
    """The picture along world rays. A picture coarser than the panorama is averaged down, not skipped over."""
    sharp = pano.shape[1] / (2 * math.pi)
    k = max(1, round(sharp / f))
    if k > 1:
        pano = cv2.GaussianBlur(pano, (0, 0), .4 * sharp / f)
    u, v = world.pano_pixel(rays @ R.T, *pano.shape[:2])
    return cv2.remap(pano, u.astype(np.float32), v.astype(np.float32), cv2.INTER_CUBIC, borderMode=cv2.BORDER_WRAP)


def look(c, at):
    """Axes of a level camera at `c` that looks at a point."""
    f = (at - c) / np.linalg.norm(at - c)
    r = np.array([-f[2], 0, f[0]]) / np.hypot(f[0], f[2])
    return np.array([r, np.cross(f, r), f])


def main(name):
    wall, cams = Wall(name), unroll.cameras()
    mid = wall.o + wall.along * wall.width / 2
    ids = sorted(cams, key=lambda i: np.hypot(*(cams[i][0] - mid)[[0, 2]]))[:NEAR[name]]
    ids.sort(key=lambda i: (cams[i][0] - mid) @ wall.along)
    panos = {i: cv2.imread(str(world.ROOT / f'orig/{i}.jpg')) for i in ids}
    out = PACK / name
    for k in ('pin', 'tile', 'pair'):
        (out / k).mkdir(parents=True, exist_ok=True)
    index = {'id': name, 'origin': wall.o.tolist(), 'views': ids, 'pin': [], 'tile': [], 'pair': []}

    def put(kind, label, i, axes, f, w, h, cx=None, cy=None, prior=False):
        c = cams[i][0]
        rays = pinhole(c, axes, f, w, h, cx, cy)
        cv2.imwrite(str(out / kind / f'{label}.jpg'), take(panos[i], cams[i][1], rays, f), [cv2.IMWRITE_JPEG_QUALITY, 97, cv2.IMWRITE_JPEG_SAMPLING_FACTOR, cv2.IMWRITE_JPEG_SAMPLING_FACTOR_444])
        if prior:
            t = wall.depth(c, rays)
            np.savez_compressed(out / kind / f'{label}.npz', z=np.where(np.isfinite(t), t, 0).astype(np.float32))
        return {'name': label, 'view': i, 'centre': (c - wall.o).tolist(), 'axes': axes.tolist(), 'f': f, 'w': w, 'h': h,
                'cx': w / 2 if cx is None else cx, 'cy': h / 2 if cy is None else cy}

    corners = np.array([wall.o + wall.along * s + np.array([0, y, 0]) + wall.out * .9 for s in (-.5, wall.width + .5) for y in (0, wall.height)])
    for i in ids:
        c = cams[i][0]
        axes = look(c, wall.o + wall.along * wall.width / 2 + np.array([0, wall.height * .5, 0]))
        for _ in range(6):      # centre the front in the picture, then fill it
            q = (corners - c) @ axes.T
            q = q[:, :2] / q[:, 2:]
            centre = (q.max(0) + q.min(0)) / 2
            axes = look(c, c + np.array([centre[0], centre[1], 1]) @ axes)
        half = (q.max(0) - q.min(0)).max() / 2 * 1.04
        index['pin'].append(put('pin', f'{i}', i, axes, 512 / half, 1024, 1024))
    side = 6. if name == 'E01' else 4.5
    nu, nv = math.ceil(wall.width / side), math.ceil(wall.height / side)
    for a in range(nu):
        for b in range(nv):
            at = wall.o + wall.along * (a + .5) * wall.width / nu + np.array([0, (b + .5) * wall.height / nv, 0]) + wall.out * .4
            best = sorted(ids, key=lambda i: abs((cams[i][0] - at) @ wall.along))[:8]
            for i in best:
                far = np.linalg.norm(at - cams[i][0])
                index['tile'].append({**put('tile', f'{a}-{b}-{i}', i, look(cams[i][0], at), 518 * far / (side * 1.25), 518, 518, prior=True), 'tile': f'{a}-{b}'})
    px = .0125
    for step in (1, 2, 3, 4):
        for i, j in zip(ids, ids[step:]):
            ci, cj = cams[i][0], cams[j][0]
            flip = (cj - ci) @ np.cross([0, -1, 0], -wall.out) < 0      # the left picture is the one on the viewer's left
            left, right = (j, i) if flip else (i, j)
            x = cams[right][0] - cams[left][0]
            base = np.linalg.norm(x)
            z = -wall.out - (-wall.out @ x) * x / base ** 2
            z /= np.linalg.norm(z)
            axes = np.array([x / base, np.cross(z, x / base), z])
            zero = (wall.o - cams[left][0]) @ z + BEHIND
            f = zero / px
            top = (wall.o + np.array([0, wall.height + .6, 0]) + wall.along * wall.width / 2 - cams[left][0]) @ axes.T
            low = (wall.o - np.array([0, .3, 0]) + wall.along * wall.width / 2 - cams[left][0]) @ axes.T
            grow = zero / (zero - BEHIND - FRONT)
            ends = np.array([((wall.o + wall.along * s - cams[left][0]) @ axes.T)[0] for s in (-.6, wall.width + .6)])
            y0, y1 = top[1] * zero / (zero - BEHIND - 1) / px, low[1] * grow / px
            reach = np.outer(ends, [zero / (zero - BEHIND), zero / (zero - BEHIND - 1.9)])      # the wall line, and a cornice before it
            x0, x1 = reach.min() / px, reach.max() / px
            w, h = int(math.ceil((x1 - x0) / 32) * 32), int(math.ceil((y1 - y0) / 32) * 32)
            label = f'{step}-{left}-{right}'
            L = put('pair', label + '-L', left, axes, f, w, h, -x0, -y0)
            R = put('pair', label + '-R', right, axes, f, w, h, -x0 + base * f / zero, -y0)
            index['pair'].append({'name': label, 'base': base, 'zero': zero, 'L': L, 'R': R})
    (out / 'index.json').write_text(json.dumps(index))
    print(name, len(ids), 'views', len(index['tile']), 'tile pictures', len(index['pair']), 'pairs', {(p['L']['w'], p['L']['h']) for p in index['pair']})


if __name__ == '__main__':
    for n in sys.argv[1:]:
        main(n)
