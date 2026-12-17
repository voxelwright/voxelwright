"""Brings cameras onto the depth that stands, so that photographs of other days can be matched cell for cell.

    settle.py pano ID                # the 2023 cameras on the learning half of the lidar: OUT/moves/pano-ID.json
    settle.py rest ID pano|all       # after bundle.py and the GPU's stereo: what is still left over
    settle.py ID [cameras.json]      # photographs of other days: OUT/moves/ID.json, metres and radians each camera moves by

The 2023 cameras were settled on the learning half of the lidar. Marks found both in a new photograph and in one of those have a place
in the world, read from that one's depth picture, and the new camera is turned and moved until it sees them where they are. The lens
stays as it was given. Half the marks of every camera are kept back, and the miss on them is what is printed."""
import json
import sys

import cv2
import numpy as np
from scipy.optimize import least_squares

import volume
import cut
import fusion
import mvs
import pairs
import world


def marks(img, clear, most=9000):
    grey = cv2.createCLAHE(3, (12, 12)).apply(cv2.cvtColor(img, cv2.COLOR_RGB2GRAY))
    k, d = cv2.SIFT_create(most, contrastThreshold=.015).detectAndCompute(grey, (cv2.erode(clear.astype(np.uint8), np.ones((9, 9))) * 255))
    d = np.sqrt(d / np.maximum(d.sum(1, keepdims=True), 1e-6))
    return np.array([p.pt for p in k], np.float32), d


def fit(t, X, px, c, sharp):
    """Small move of a camera (of crop t) that puts the places X on the pixels px, by a robust fit."""
    axes, o = np.array(t['axes']), c

    def miss(m, X=X, px=px):
        q = (X - o - m[:3]) @ world.rotation(m[3:]).T @ axes.T
        return np.stack([t['f'] * q[:, 0] / q[:, 2] + t['w'] / 2, t['f'] * q[:, 1] / q[:, 2] + t['h'] / 2], 1) - px
    firm = np.r_[.15, .1, .15, .01, .01, .01]
    f = lambda m: np.r_[miss(m * firm).ravel() / 2, m * .5]
    start = np.zeros(6)
    # many marks are wrong, so first the pose most of them share, if it lies near the given one
    K = np.array([[t['f'], 0, t['w'] / 2], [0, t['f'], t['h'] / 2], [0, 0, 1]])
    r0, x0 = cv2.Rodrigues(axes)[0], np.zeros((3, 1))
    ok, r, x, _ = cv2.solvePnPRansac((X - o).astype(np.float64), px.astype(np.float64), K, None, r0.copy(), x0, True, 5000, 5., .999, flags=cv2.SOLVEPNP_ITERATIVE)
    if ok:
        R = cv2.Rodrigues(r)[0]
        turn, move = cv2.Rodrigues(axes.T @ R)[0][:, 0], (-R.T @ x)[:, 0]
        if np.linalg.norm(move) < 1 and np.linalg.norm(turn) < .05:
            start = np.r_[move, turn] / firm
    rate = lambda m: (np.linalg.norm(miss(m * firm), axis=1) < 5).mean()
    start = max((start, np.zeros(6)), key=rate)
    got = least_squares(f, start, loss='cauchy', x_scale='jac', max_nfev=80).x * firm
    return got, miss


def main(name, file=None):
    wall = cut.Wall(name)
    cams = pairs.more(file)
    known = fusion.known(name, 'pano')
    feats = []
    for p in known[::2] if len(known) > 20 else known:
        rgb = p.rgb.astype(np.uint8)
        img = pairs.exposed(np.ascontiguousarray(rgb), np.ones(rgb.shape[:2], bool))
        big = cv2.resize(img, None, fx=1.5, fy=1.5, interpolation=cv2.INTER_CUBIC)
        k, d = marks(big, np.ones(big.shape[:2], bool))
        u, v = (k / 1.5).T
        z = p.z[v.astype(int).clip(0, p.z.shape[0] - 1), u.astype(int).clip(0, p.z.shape[1] - 1)]
        q = np.isfinite(z)
        ray = np.stack([(u[q] + .5 - p.cx) / p.f, (v[q] + .5 - p.cy) / p.f, np.ones(q.sum())], -1) @ p.axes
        feats.append((p.c + ray * z[q][:, None].astype(float), d[q], p.who[0]))
    out, match = {}, cv2.BFMatcher()
    for i, c in cams.items():
        t = mvs.crop(wall, c) if (c.c - wall.o) @ wall.out > 2 else None
        if not t:
            continue
        mask = cv2.imread(str(world.ROOT / f'masks_more/{i}.png'), 0)
        rays = cut.pinhole(c.c, np.array(t['axes']), t['f'], t['w'], t['h'])
        pic, clear = c.cut(rays, t['f'], volume.photograph(c.path), mask)
        k, d = marks(pairs.exposed(pic[..., ::-1], clear), clear)
        X, px = [], []
        for place, dd, _ in feats:
            q = (place - c.c) @ np.array(t['axes']).T
            with np.errstate(divide='ignore', invalid='ignore'):
                at = np.stack([t['f'] * q[:, 0] / q[:, 2] + t['w'] / 2, t['f'] * q[:, 1] / q[:, 2] + t['h'] / 2], 1)
            near = np.where((q[:, 2] > 1) & (at > -50).all(1) & (at < [t['w'] + 50, t['h'] + 50]).all(1))[0]
            if len(near) < 20:
                continue
            for a, b in match.knnMatch(dd[near], d, k=2):
                j = near[a.queryIdx]
                if a.distance < .82 * b.distance and np.hypot(*(k[a.trainIdx] - at[j])) < .05 * t['f']:
                    X.append(place[j]), px.append(k[a.trainIdx])
        if len(X) < 30:
            print(f'  {i} {c.day} only {len(X)} marks')
            continue
        X, px = np.array(X), np.array(px)
        block = (px // 40).astype(int)      # one mark is often found from several panoramas: keep it on one side
        half = (block[:, 0] * 7 + block[:, 1] * 13) % 2 == 0
        m, miss = fit(t, X[half], px[half], c.c, t['f'])
        now, was = (np.linalg.norm(miss(v, X[~half], px[~half]), axis=1) for v in (m, np.zeros(6)))
        good = now < 4
        cm = np.median(now[good]) / t['f'] * np.median(np.linalg.norm(X[~half][good] - c.c, axis=1)) * 100 if good.any() else np.nan
        print(f"  {i} {c.day} {len(X)} marks, kept back: {good.mean():.2f} within 4 px (were {(was < 4).mean():.2f}), those miss {np.median(now[good]) if good.any() else 0:.1f} px = {cm:.1f} cm; moved {np.linalg.norm(m[:3]) * 100:.0f} cm {np.degrees(np.linalg.norm(m[3:])):.2f} degrees", flush=True)
        # a move is kept only when marks it was not fitted to say it is better
        if good.sum() >= 15 and good.mean() > max(.3, 1.2 * (was < 4).mean()):
            m, _ = fit(t, X, px, c.c, t['f'])
            out[i] = m.tolist()
    (volume.OUT / 'moves').mkdir(exist_ok=True)
    (volume.OUT / f'moves/{name}.json').write_text(json.dumps(out, indent=1))


def drive(name):
    """exp1's settling (fuse.settle: returns at their true depths, no wall plane) with shifts from OpenCV's matcher, which needs no GPU."""
    import fuse
    import measure
    import split
    folder, got = volume.BIG / 'pack-settle' / name, []
    pairs.pano(name, ((1, 0), (2, 0)), 'pack-settle', False)
    index = json.loads((folder / 'index.json').read_text())
    for p in index['pair']:
        if 'low' in p['name']:
            continue
        L, R = (cv2.resize(volume.photograph(folder / 'pair' / f"{p['name']}-{s}.jpg"), None, fx=.5, fy=.5, interpolation=cv2.INTER_AREA) for s in 'LR')
        b, far = p['base'] * p['L']['f'] / 2, p['zero']
        most = int(np.ceil(b * (1 / (far - fusion.BEHIND - 2.2) - 1 / far) / 16) * 16)
        m = cv2.StereoSGBM_create(0, most, 7, 8 * 3 * 49, 32 * 3 * 49, 2, 31, 10, 100, 2, cv2.STEREO_SGBM_MODE_SGBM_3WAY)
        d = m.compute(*(cv2.copyMakeBorder(v, 0, 0, most, 0, cv2.BORDER_CONSTANT) for v in (L, R)))[:, most:].astype(np.float32) / 16
        d = np.where(d > 1, d * 2, -999)
        got.append((p, cv2.resize(d, (p['L']['w'], p['L']['h']), interpolation=cv2.INTER_NEAREST)))
    wall = cut.Wall(name)
    move = fuse.settle(got, measure.near(wall, split.halves()[0])[0] - wall.o, index['views'])
    (volume.OUT / 'moves').mkdir(exist_ok=True)
    (volume.OUT / f'moves/pano-{name}.json').write_text(json.dumps(dict(zip(index['views'], move.tolist())), indent=1))


def rest(name, run):
    """What bundle.py's cameras still miss by, found the same way from the GPU's shifts: OUT/moves/pack-RUN-ID.json."""
    import fuse
    import measure
    import split
    got, views = [], []
    for which in ('pano', 'more')[:1 if run == 'pano' else 2]:
        folder = volume.BIG / f'pack-{which}' / name
        index = json.loads((folder / 'index.json').read_text())
        views += volume.allowed(index['views'])
        for p in index['pair']:
            files = [volume.BIG / f'out-{which}' / name / f"{p['name']}-{s}.npz" for s in 'LR']
            if not files[1].exists():
                continue
            L, R = (np.load(f)['shift'] for f in files)
            x = np.arange(L.shape[1])
            back = np.take_along_axis(R, np.clip(np.rint(x - L), 0, L.shape[1] - 1).astype(int), 1)
            fb = p['L']['f'] * p['base']
            good = (abs(back - L) < np.maximum(1, fusion.TWICE * (np.maximum(L, 0) + fb / p['zero']) ** 2 / fb)) & (L > fusion.EDGE)
            got.append((p, np.where(good, (L + back) / 2, -999)))
    wall, views = cut.Wall(name), sorted(set(views))
    move = fuse.settle(got, measure.near(wall, split.halves()[0])[0] - wall.o, views)
    (volume.OUT / f'moves/pack-{run}-{name}.json').write_text(json.dumps(dict(zip(views, move.tolist())), indent=1))


if __name__ == '__main__':
    if sys.argv[1] == 'rest':
        rest(*sys.argv[2:4])
    else:
        drive(sys.argv[2]) if sys.argv[1] == 'pano' else main(*sys.argv[1:3])
