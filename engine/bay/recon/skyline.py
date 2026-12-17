"""A first camera pose for a street panorama, from its skyline and the lidar's. No learned model.

The published poses on Valencia Street are about 2.7 m off. The sky is whatever bright region joins the zenith.
The lidar's skyline is its highest return at each azimuth from a trial position. The pose that brings the two
together is found from a grid of starts 5 m each way, so it does not depend on the published position being close.
This is good to a few decimetres: the survey misses thin parapet tops. Use it to start a joint adjustment.

    skyline.py IMAGE_ID...        # reads ROOT/orig and ROOT/lidar/wide.npz, writes ROOT/skyline/IMAGE_ID.json"""
import json
import sys

import cv2
import numpy as np
from scipy.ndimage import maximum_filter1d
from scipy.optimize import minimize

import world

BINS = 1440
H, W = 960, 1920
CLIP = .12      # radians: an unscanned pole or a grown tree costs no more than this
REACH = 115.    # metres
WORST = .07     # radians: solved panoramas end at .027 to .054, one whose sky was not found at CLIP
AZIMUTH = (np.arange(BINS) / BINS - .5) * 2 * np.pi     # from north, towards east


def sky(img):
    """Sky of a panorama: what is smooth, and either bright or clearly blue, and joined to the zenith. Whatever is
    not joined to the ground (wires, lamps, a bird, specks of noise) counts as sky."""
    g = cv2.GaussianBlur(img, (0, 0), 1.2)
    b, r = g[..., 0].astype(int), g[..., 2].astype(int)
    value, low = g.max(2).astype(int), g.min(2).astype(int)
    grey = cv2.cvtColor(g, cv2.COLOR_BGR2GRAY).astype(np.float32)
    rough = cv2.blur(abs(cv2.Laplacian(grey, cv2.CV_32F)), (5, 5))
    cloud = (value > 150) & (b >= r - 12) & (value - low < .24 * value)
    blue = (b > r + 25) & (value > 70)
    ok = (cloud | blue) & (rough < 6)
    ok[int(len(ok) * .56):] = False
    ok = cv2.morphologyEx(ok.astype(np.uint8), cv2.MORPH_CLOSE, np.ones((5, 5), np.uint8))     # wires do not split it
    _, part = cv2.connectedComponents(ok, connectivity=4)
    top = np.unique(part[:int(len(ok) * .2)])
    ok = np.isin(part, top[top > 0])
    _, part = cv2.connectedComponents((~ok).astype(np.uint8), connectivity=8)
    return part != part[-1, 0]


def bins(x, z):
    return ((np.arctan2(x, -z) / (2 * np.pi) + .5) * BINS).astype(int) % BINS


def photo_profile(mask, R):
    d = world.rays(H, W) @ R
    out = np.full(BINS, -2.)
    np.maximum.at(out, bins(d[..., 0], d[..., 2]).ravel(), np.where(mask, -2, np.arcsin(d[..., 1].clip(-1, 1))).ravel())
    return out


def lidar_profile(p, c):
    d = p - c
    h = np.hypot(d[:, 0], d[:, 2])
    q = (h > 4) & (h < 110) & (d[:, 1] > 0)
    out = np.zeros(BINS)
    np.maximum.at(out, bins(d[q, 0], d[q, 2]), np.arctan2(d[q, 1], h[q]))
    return maximum_filter1d(out, 3, mode='wrap')


def register(pano, centre, R, points):
    """Corrected centre and rotation, the mean clipped error in radians, and how far the best four starts ended apart."""
    c0 = np.array(centre, float)
    near = np.hypot(points[:, 0] - c0[0], points[:, 2] - c0[2])
    ground = points[near < 6][:, 1]
    c0[1] = np.percentile(ground, 20) + 2.2
    p = points[(near < REACH) & (points[:, 1] > c0[1])]
    _, first = np.unique(np.floor(p / .25).astype(np.int64) @ np.array([1, 100003, 100003 ** 2]), return_index=True)
    p = p[first]
    prof = photo_profile(sky(cv2.resize(pano, (W, H), interpolation=cv2.INTER_AREA)), R)
    at, wrapped = np.arange(BINS), np.r_[prof, prof[0]]

    def cost(v):
        turned = np.interp((at + v[3] / (2 * np.pi) * BINS) % BINS, np.arange(BINS + 1), wrapped)
        e = turned - lidar_profile(p, c0 + v[:3]) - v[4] * np.cos(AZIMUTH) - v[5] * np.sin(AZIMUTH)
        return np.minimum(abs(e), CLIP).mean()

    starts = []
    for dx in range(-5, 6):
        for dz in range(-5, 6):
            line = lidar_profile(p, c0 + [dx, 0, dz])
            starts += [(np.minimum(abs(np.roll(prof, -s) - line), CLIP).mean(), dx, dz, s / BINS * 2 * np.pi) for s in range(-40, 41, 4)]
    ends = []
    for _, dx, dz, yaw in sorted(starts)[:4]:
        v = np.array([dx, 0, dz, yaw, 0, 0])
        simplex = v + np.vstack([np.zeros(6), np.diag([.6, .4, .6, .02, .015, .015])])
        ends.append(minimize(cost, v, method='Nelder-Mead', options={'initial_simplex': simplex, 'maxiter': 500, 'xatol': 1e-3, 'fatol': 1e-6}))
    ends.sort(key=lambda e: e.fun)
    v = ends[0].x
    # The photograph's azimuths drop by v[3] and its elevations by the tilt.
    true_from_published = world.rotation([-v[4], 0, -v[5]]) @ world.rotation([0, v[3], 0])
    spread = max(np.hypot(*(e.x - v)[[0, 2]]) for e in ends)
    return c0 + v[:3], R @ true_from_published.T, float(ends[0].fun), float(spread), v


if __name__ == '__main__':
    meta, (points, cls) = world.images(), world.lidar()
    points = points[cls != 7]
    out = world.ROOT / 'skyline'
    out.mkdir(exist_ok=True)
    failed = 0
    for i in sys.argv[1:]:
        c, R = world.mapillary_camera(meta[i], 0)
        centre, turned, error, spread, v = register(cv2.imread(str(world.ROOT / f'orig/{i}.jpg')), c, R, points)
        moved = centre - c
        if error > WORST or spread > 1:
            print(f'{i} NOT SOLVED: error {error:.4f} rad, starts {spread:.2f} m apart', flush=True)
            (out / f'{i}.json').unlink(missing_ok=True)
            failed += 1
            continue
        (out / f'{i}.json').write_text(json.dumps({'id': i, 'centre': centre.tolist(), 'R': turned.tolist(), 'error': error, 'spread': spread}))
        print(f'{i} moved east {moved[0]:+.2f} south {moved[2]:+.2f} turned {np.degrees(v[3]):+.2f} tilted {np.degrees(v[4]):+.2f} {np.degrees(v[5]):+.2f} deg, error {error:.4f} rad, starts agree to {spread:.2f} m', flush=True)
    sys.exit(failed > 0)
