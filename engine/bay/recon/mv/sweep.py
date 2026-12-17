"""Depth from several views on the processor: for every pixel the plane, out of a few families, on which the views look alike.

    sweep.py SET ID [REFERENCE ...]      # SET is pano or all; writes BIG/sweep-SET/ID/{index.json,VIEW.npz}

The same idea as patch matching (mvs.py) with the tilts given instead of searched: facing the street, level, across the street, and the
slopes between, which are the faces a front, its bays, its canopies and its signs are made of. Cameras may stand anywhere."""
import json
import os
import sys
import time

import cv2
import numpy as np

import volume
import cut
import fusion
import mvs
import pairs
import world

STEP = .04          # metres between planes that face the street; others grow with how steeply they are seen
SIDE = 4            # half a window, pixels
PIXELS = 7e5
POOR = set()        # views whose sweeps disagree with the settled drive
cv2.setNumThreads(int(os.environ.get('OMP_NUM_THREADS', 4)))


def families(wall):
    o, u, a = wall.out, np.array([0, 1., 0]), wall.along
    r = np.sqrt(.5)
    return {'street': o, 'level': u, 'across': a, 'slope': r * (o + u), 'left': r * (o - a), 'right': r * (o + a)}


def grey(c, t, photo, mask):
    rays = cut.pinhole(c.c, np.array(t['axes']), t['f'], t['w'], t['h'])
    pic, clear = c.cut(rays, t['f'], photo, mask)
    g = cv2.cvtColor(pairs.exposed(pic, clear), cv2.COLOR_BGR2GRAY).astype(np.float32)
    return g, clear, pic[..., ::-1]


def small(t):
    k = min(1., np.sqrt(PIXELS / (t['w'] * t['h'])))
    return {**t, 'f': t['f'] * k, 'w': int(t['w'] * k), 'h': int(t['h'] * k)}


def alike(a, b, on, stats):
    """How alike two pictures are round every pixel, -1..1, and -1 where the second has nothing."""
    size = (2 * SIDE + 1, 2 * SIDE + 1)
    ma, va = stats
    mb = cv2.boxFilter(b, -1, size)
    vb = cv2.boxFilter(b * b, -1, size) - mb * mb
    ab = cv2.boxFilter(a * b, -1, size) - ma * mb
    s = ab / np.sqrt(np.maximum(va, 4) * np.maximum(vb, 4))
    s[cv2.erode(on, np.ones(size, np.uint8)) == 0] = -1
    return s


def solve(wall, t, g, clear, others):
    """Depth and likeness of picture `t` against `others` (tile, grey)."""
    c, axes = np.array(t['centre']) + wall.o, np.array(t['axes'])
    h, w = g.shape
    Ka = np.array([[t['f'], 0, t['w'] / 2 - .5], [0, t['f'], t['h'] / 2 - .5], [0, 0, 1.]])
    size = (2 * SIDE + 1, 2 * SIDE + 1)
    ma = cv2.boxFilter(g, -1, size)
    stats = ma, cv2.boxFilter(g * g, -1, size) - ma * ma
    best, depth, which, street = np.full((h, w), -1, np.float32), np.full((h, w), np.nan, np.float32), np.zeros((h, w), np.uint8), np.full((h, w), -1, np.float32)
    corners = np.array([wall.o + wall.along * s + np.array([0, y, 0]) + wall.out * d for s in (-.8, wall.width + .8) for y in (-.2, wall.height + .8) for d in (-2., 2.4)])
    u, v = np.meshgrid(np.arange(w) + .5, np.arange(h) + .5)
    ray = np.stack([(u - w / 2) / t['f'], (v - h / 2) / t['f'], np.ones_like(u)], -1).astype(np.float32) @ axes.astype(np.float32)
    rel = lambda p: p - wall.o
    for k, (name, n) in enumerate(families(wall).items()):
        lo, hi = (corners @ n).min(), (corners @ n).max()
        slant = abs(ray @ n.astype(np.float32))
        for e in np.arange(lo, hi, STEP if name == 'street' else STEP * 1.5):
            far = e - c @ n
            if abs(far) < .3:
                continue
            with np.errstate(divide='ignore', invalid='ignore'):
                z = np.float32(far) / (ray @ n.astype(np.float32))
            p = rel(c) + ray * np.where((z > 1) & (z < 50), z, 0)[..., None]
            s, y, d = p @ wall.along, p[..., 1], p @ wall.out
            ok = (z > 1) & (z < 50) & (s > -.9) & (s < wall.width + .9) & (y > -.2) & (y < wall.height + .9) & (d > -2.2) & (d < 2.5) & (slant > .12)
            if ok.mean() < .002:
                continue
            rows, cols = np.flatnonzero(ok.any(1)), np.flatnonzero(ok.any(0))
            y0, y1, x0, x1 = max(rows[0] - SIDE, 0), min(rows[-1] + SIDE + 1, h), max(cols[0] - SIDE, 0), min(cols[-1] + SIDE + 1, w)
            part = np.s_[y0:y1, x0:x1]
            shift = np.array([[1, 0, x0], [0, 1, y0], [0, 0, 1.]])
            got = []
            for tb, gb, cb in others:
                R = np.array(tb['axes']) @ axes.T
                T = np.array(tb['axes']) @ (c - wall.o - np.array(tb['centre']))
                Kb = np.array([[tb['f'], 0, tb['w'] / 2 - .5], [0, tb['f'], tb['h'] / 2 - .5], [0, 0, 1.]])
                H = Kb @ (R + np.outer(T, axes @ n) / far) @ np.linalg.inv(Ka) @ shift
                flags = cv2.INTER_LINEAR | cv2.WARP_INVERSE_MAP
                b = cv2.warpPerspective(gb, H, (x1 - x0, y1 - y0), flags=flags)
                on = cv2.warpPerspective(cb, H, (x1 - x0, y1 - y0), flags=cv2.INTER_NEAREST | cv2.WARP_INVERSE_MAP)
                got.append(alike(g[part], b, on, [m[part] for m in stats]))
            got = np.sort(np.stack(got), 0)[::-1]
            # the two views that fit best, because any of them may have something in the way
            score = np.where(ok[part], got[:2].mean(0) if len(got) > 1 else got[0], -1)
            if name != 'street':
                score = score - .03        # a street plane wins a tie
            better = score > best[part]
            best[part] = np.where(better, score, best[part])
            depth[part] = np.where(better, z[part], depth[part])
            which[part] = np.where(better, k, which[part])
    return np.where(clear & (stats[1] > 6), depth, np.nan), best, which


def main(which, name, only=()):
    wall = cut.Wall(name)
    cams = mvs.settled(name, pairs.panoramas())
    if which == 'all':
        cams |= mvs.settled(name, pairs.more())
    mid = wall.o + wall.along * wall.width / 2
    cams = {i: c for i, c in cams.items() if np.hypot(*(c.c - mid)[[0, 2]]) < 36 + wall.width / 2 and (c.K is not None or getattr(c, 'moved', False))}
    tiles = []
    for c in cams.values():
        t = mvs.crop(wall, c) if (c.c - wall.o) @ wall.out > 2 else None
        if t:
            tiles.append({**small(t), 'o': wall.o})
    out = volume.BIG / f'sweep-{which}' / name
    out.mkdir(parents=True, exist_ok=True)
    (out / 'index.json').write_text(json.dumps([{k: v for k, v in t.items() if k not in ('P', 'o')} for t in tiles]))
    cache = {}

    def ready(k):
        if k not in cache:
            c = cams[tiles[k]['view']]
            m = world.ROOT / f'masks_more/{c.i}.png'
            g, clear, rgb = grey(c, tiles[k], volume.photograph(c.path), cv2.imread(str(m), 0) if c.K is not None and m.exists() else None)
            cache[k] = g, clear, rgb
        return cache[k]
    for k, t in enumerate(tiles):
        if only and t['view'] not in only or which == 'all' and t['day'] == pairs.NOW:      # `pano` holds the drive's own
            continue
        since, near = time.time(), mvs.sources(tiles, k)[:5]
        if not near:
            print(name, t['view'], 'no picture to compare with')
            continue
        g, clear, rgb = ready(k)
        z, best, fam = solve(wall, t, g, clear, [(tiles[j], ready(j)[0], ready(j)[1].astype(np.uint8)) for j in near])
        np.savez_compressed(out / f"{t['view']}.npz", z=z.astype(np.float32), alike=best.astype(np.float16), family=fam, rgb=rgb)
        print(name, which, t['view'], t['day'], g.shape, len(near), 'sources', f'{(best > .6).mean():.2f} alike', round(time.time() - since), 's', flush=True)


def whole(z, least):
    """Drops patches of fewer than `least` pixels whose depth hangs together: a chance match has no neighbours that agree."""
    mm = np.where(np.isfinite(z), z * 200, 0)
    mm = np.clip(mm, 0, 32000).astype(np.int16)       # steps of 5 mm
    cv2.filterSpeckles(mm, 0, least, 6)
    return np.where(mm > 0, z, np.nan)


def load(which, name, least=.72, patch=60):
    """The answers as fusion.Picture. Each has a second, shared witness: a pixel needed two other views to look alike."""
    wall, out = cut.Wall(name), volume.BIG / f'sweep-{which}' / name
    tiles = json.loads((out / 'index.json').read_text())
    got = []
    for t in tiles:
        if not (out / f"{t['view']}.npz").exists() or t['view'] in POOR:
            continue
        volume.allowed([t['view']])
        with np.load(out / f"{t['view']}.npz") as f:
            z = whole(np.where(f['alike'] > least, f['z'], np.nan), patch)
            got.append(fusion.Picture((t['view'], 'alike'), wall.o + np.array(t['centre']), t['axes'], t['f'], t['w'] / 2, t['h'] / 2, z, f['rgb'], t['f'] * 5., t['day'] == pairs.NOW))
    return got


if __name__ == '__main__':
    main(sys.argv[1], sys.argv[2], sys.argv[3:])
