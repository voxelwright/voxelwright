"""Patch matching over many views (COLMAP): cuts what it reads, and reads back its depth pictures.

    mvs.py cut SET ID      # writes BIG/mvs-SET/ID: images/, sparse/ and stereo/patch-match.cfg for gpu_mvs.py

SET is `pano` (the 2023 drive) or `all` (with the photographs of other days). Why this besides the stereo model: the other days' cameras
mostly look along the street and stand one behind the other, which level pairs cannot use; and it tilts its patches, so the side of a
bay or the underside of a canopy is a surface to it and not an edge. Its weak place is plain paint, where the stereo model is good."""
import json
import sys

import cv2
import numpy as np

import volume
import cut
import fusion
import pairs
import split
import world

SOURCES = 10


def settled(name, cams, bundle=True):
    """The cameras with the small moves found for a front: by `bundle.py` where it ran, which then also says which to leave out,
    else on the learning half of the lidar (fuse.settle, settle.py)."""
    files = [volume.OUT / f'moves/bundle-{name}.json'] if bundle else []
    if not (files and files[0].exists()):
        files = [split.OUT / f'stacks/move-stereo-{name}.npy', volume.OUT / f'moves/pano-{name}.json', volume.OUT / f'moves/{name}.json']
    for f in files:
        if not f.exists():
            continue
        if f.suffix == '.npy':
            got = dict(zip(json.loads((cut.PACK / name / 'index.json').read_text())['views'], np.load(f)))
        else:
            got = json.loads(f.read_text())
        for i, m in got.items():
            if i in cams and not getattr(cams[i], 'moved', False):
                cams[i].c, cams[i].R, cams[i].moved = cams[i].c + np.array(m[:3]), cams[i].R @ world.rotation(m[3:]), True
    return cams


def crop(wall, c):
    """An upright pinhole picture of what a camera sees of the front, or None."""
    P = pairs.surface(wall)
    v = c.c - P
    n = np.linalg.norm(v, axis=1)
    sees = c.pixel(P - c.c)[2] & (n < 36) & (v @ wall.out / n > .12)
    if sees.mean() < .08:
        return None
    P = P[sees]
    P = np.concatenate([P, P + wall.out * 1.5])
    axes = cut.look(c.c, P.mean(0))
    for _ in range(6):
        q = (P - c.c) @ axes.T
        q = q[q[:, 2] > .5]
        q = q[:, :2] / q[:, 2:]
        mid = (np.percentile(q, 98, 0) + np.percentile(q, 2, 0)) / 2
        axes = cut.look(c.c, c.c + np.r_[mid, 1] @ axes)
    half = np.minimum((np.percentile(q, 98, 0) - np.percentile(q, 2, 0)) / 2 * 1.05, 1.5)
    near = np.median(n[sees])
    f = min(c.sharp * 1.15, near / .008, np.sqrt(2.2e6 / (4 * half[0] * half[1])))
    w, h = (np.ceil(half * 2 * f / 16) * 16).astype(int)
    return {'view': c.i, 'day': c.day, 'centre': (c.c - wall.o).tolist(), 'axes': axes.tolist(), 'f': float(f), 'w': int(w), 'h': int(h), 'P': P[:len(P) // 2]}


def quaternion(R):
    w = np.sqrt(max(0, 1 + np.trace(R))) / 2
    if w > 1e-3:
        return np.r_[w, (R[2, 1] - R[1, 2]) / (4 * w), (R[0, 2] - R[2, 0]) / (4 * w), (R[1, 0] - R[0, 1]) / (4 * w)]
    k = np.linalg.eigh(np.array([[R[0, 0] - R[1, 1] - R[2, 2], 0, 0, 0], [R[0, 1] + R[1, 0], R[1, 1] - R[0, 0] - R[2, 2], 0, 0],
                                 [R[0, 2] + R[2, 0], R[1, 2] + R[2, 1], R[2, 2] - R[0, 0] - R[1, 1], 0],
                                 [R[2, 1] - R[1, 2], R[0, 2] - R[2, 0], R[1, 0] - R[0, 1], np.trace(R)]]) / 3)[1][:, -1]
    return np.r_[k[3], k[:3]] * np.sign(k[3] or 1)


def sources(tiles, k):
    """For one picture, those that see the same wall from 3 to 40 degrees away, the best spread first."""
    a = tiles[k]
    ca, score = np.array(a['centre']), []
    for j, b in enumerate(tiles):
        if j == k:
            continue
        cb = np.array(b['centre'])
        P = a['P'] - a['o']
        q = (P - cb) @ np.array(b['axes']).T
        with np.errstate(divide='ignore', invalid='ignore'):
            on = (q[:, 2] > 1) & (abs(q[:, 0] / q[:, 2] * b['f']) < b['w'] / 2) & (abs(q[:, 1] / q[:, 2] * b['f']) < b['h'] / 2)
        u, v = ca - P, cb - P
        ang = np.degrees(np.arccos(np.clip((u * v).sum(1) / np.linalg.norm(u, axis=1) / np.linalg.norm(v, axis=1), -1, 1)))
        good = on * np.exp(-((ang - 14) / 12) ** 2) * (ang > 4) * (1. if a['day'] == b['day'] else .6)
        score.append((good.mean(), j))
    return [j for s, j in sorted(score, reverse=True)[:SOURCES] if s > .03]


def main(which, name):
    wall = cut.Wall(name)
    cams = settled(name, pairs.panoramas())
    if which == 'all':
        cams |= settled(name, pairs.more())
    mid = wall.o + wall.along * wall.width / 2
    cams = {i: c for i, c in cams.items() if np.hypot(*(c.c - mid)[[0, 2]]) < 36 + wall.width / 2 and getattr(c, 'moved', False)}
    tiles = [t for c in cams.values() if (c.c - wall.o) @ wall.out > 2 and (t := crop(wall, c))]
    for t in tiles:
        t['o'] = wall.o
    out = volume.BIG / f'mvs-{which}' / name
    for k in ('images', 'sparse', 'stereo'):
        (out / k).mkdir(parents=True, exist_ok=True)
    use = [(t, s) for k, t in enumerate(tiles) if len(s := sources(tiles, k)) >= 2]
    cam, img = [], []
    for k, t in enumerate(tiles, 1):
        c = cams[t['view']]
        rays = cut.pinhole(c.c, np.array(t['axes']), t['f'], t['w'], t['h'])
        m = world.ROOT / f'masks_more/{c.i}.png'
        mask = cv2.imread(str(m), 0) if c.K is not None and m.exists() else None
        pic, clear = c.cut(rays, t['f'], volume.photograph(c.path), mask)
        cv2.imwrite(str(out / f"images/{c.i}.jpg"), pairs.exposed(pic, clear), [cv2.IMWRITE_JPEG_QUALITY, 96, cv2.IMWRITE_JPEG_SAMPLING_FACTOR, cv2.IMWRITE_JPEG_SAMPLING_FACTOR_444])
        cv2.imwrite(str(out / f"images/{c.i}.png"), clear.astype(np.uint8) * 255)
        R = np.array(t['axes'])
        q, T = quaternion(R), -R @ np.array(t['centre'])
        cam.append(f"{k} PINHOLE {t['w']} {t['h']} {t['f']} {t['f']} {t['w'] / 2} {t['h'] / 2}")
        img.append(f"{k} {' '.join(map(repr, map(float, [*q, *T])))} {k} {c.i}.jpg\n")
    (out / 'sparse/cameras.txt').write_text('\n'.join(cam) + '\n')
    (out / 'sparse/images.txt').write_text('\n'.join(img) + '\n')
    (out / 'sparse/points3D.txt').write_text('')
    (out / 'stereo/patch-match.cfg').write_text(''.join(f"{t['view']}.jpg\n{', '.join(tiles[j]['view'] + '.jpg' for j in s)}\n" for t, s in use))
    for k in ('depth_maps', 'normal_maps', 'consistency_graphs'):
        (out / 'stereo' / k).mkdir(exist_ok=True)
    (out / 'index.json').write_text(json.dumps([{k: v for k, v in t.items() if k not in ('P', 'o')} for t in tiles]))
    print(name, which, len(tiles), 'pictures', len(use), 'to solve', round(sum(t['w'] * t['h'] for t, _ in use) / 1e6), 'Mpx', [len(s) for _, s in use])


def load(which, name, folder=None):
    """COLMAP's answers as fusion.Picture."""
    wall, out = cut.Wall(name), folder or volume.BIG / f'mvs-{which}' / name
    got = []
    for t in json.loads((out / 'index.json').read_text()):
        f = out / 'depth' / f"{t['view']}.npz"
        if not f.exists():
            continue
        volume.allowed([t['view']])
        z = np.load(f)['z'].astype(np.float32)
        clear = cv2.imread(str(out / f"images/{t['view']}.png"), 0) > 0
        clear &= ~fusion.masked(f"mvs/{name}/images/{t['view']}.png", clear.shape)
        rgb = volume.photograph(out / f"images/{t['view']}.jpg")[..., ::-1]
        z = np.where((z > .5) & clear, z, np.nan)
        got.append(fusion.Picture((t['view'],), wall.o + np.array(t['centre']), t['axes'], t['f'], t['w'] / 2, t['h'] / 2, z, rgb, t['f'] * 6.))
    return got


if __name__ == '__main__':
    main(*sys.argv[2:4])
