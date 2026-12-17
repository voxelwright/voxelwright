"""Pictures of a volume: cubes from a camera, and cuts through it. Reads a reserved photograph's camera, never the photograph.

    draw.py ID RUN [least sure]     # writes OUT/pics/RUN-ID-*.png"""
import json
import sys

import cv2
import numpy as np

import volume
import cut
import world

COLD, UNKNOWN = np.array([150, 120, 90.]), (40, 40, 40)
LIGHT = np.array([.75, 1., .6])      # how bright an east or west, level, and north or south side is drawn


def shots(name):
    r = json.loads((world.ROOT / 'reserved.json').read_text())
    cams = json.loads((world.ROOT / 'cameras_heldout.json').read_text())
    return [(i, np.array(cams[i]['centre'])) for i in r['deciding'][name] if i in cams]


def aim(c, at, w, h, f):
    return {'c': np.asarray(c, float), 'axes': cut.look(np.asarray(c, float), np.asarray(at, float)), 'f': f, 'w': w, 'h': h}


def whole(wall, c, w=1500, h=1000, pad=1.06):
    """A camera at `c` whose picture the front just fills."""
    ends = np.array([wall.o + wall.along * s + np.array([0, y, 0]) + wall.out * d for s in (0, wall.width) for y in (0, wall.height) for d in (0, 1)])
    at = ends.mean(0)
    for _ in range(8):
        axes = cut.look(c, at)
        q = (ends - c) @ axes.T
        q = q[:, :2] / q[:, 2:]
        mid = (q.max(0) + q.min(0)) / 2
        at = c + (np.r_[mid, 1] @ axes) * 10
    half = (q.max(0) - q.min(0)) / 2 * pad
    return aim(c, at, w, h, min(w / 2 / half[0], h / 2 / half[1]))


def march(grid, lo, cam, far=60.):
    """First full cell of every pixel: its flat index or -1, the axis of the side that was met, and the distance."""
    w, h = cam['w'], cam['h']
    u, v = np.meshgrid((np.arange(w) + .5 - w / 2) / cam['f'], (np.arange(h) + .5 - h / 2) / cam['f'])
    d = (np.stack([u, v, np.ones_like(u)], -1) @ cam['axes']).reshape(-1, 3)
    d = np.where(abs(d) < 1e-9, 1e-9, d)
    o, shape = cam['c'] * 10 - lo, np.array(grid.shape)
    a, b = -o / d, (shape - o) / d
    enter, leave = np.minimum(a, b), np.maximum(a, b)
    t0, t1 = np.maximum(enter.max(1), 0), leave.min(1)
    side, hit, dist = enter.argmax(1), np.full(len(d), -1, np.int64), np.full(len(d), np.inf)
    live = np.flatnonzero(t0 < t1)
    step = np.sign(d).astype(int)
    p = o + d * (t0[:, None] + 1e-6)
    cell = np.clip(np.floor(p).astype(int), 0, shape - 1)
    nxt = ((cell + (step > 0)) - o) / d
    grow, t = abs(1 / d), t0.copy()
    full = grid.ravel()
    mul = np.array([shape[1] * shape[2], shape[2], 1])
    while len(live):
        f = cell[live] @ mul
        on = full[f]
        hit[live[on]], dist[live[on]] = f[on], t[live[on]] / 10
        live = live[~on]
        k = nxt[live].argmin(1)
        t[live], side[live] = nxt[live, k], k
        nxt[live, k] += grow[live, k]
        cell[live, k] += step[live, k]
        live = live[(cell[live, k] >= 0) & (cell[live, k] < shape[k])]
    return hit.reshape(h, w), side.reshape(h, w), dist.reshape(h, w)


def paint(v, how='colour'):
    """Display colour 0..255 a cell: as photographed (brightened the same for a whole front), by state, or plain grey."""
    if how == 'plain':
        return np.full((len(v['cell']), 3), 205.)
    if how == 'sure':
        c = cv2.applyColorMap(np.rint(v['sure'] * 255).astype(np.uint8), cv2.COLORMAP_VIRIDIS)[:, 0, ::-1].astype(float)
        c[v['state'] == volume.STATE['lidar']] = (255, 90, 60)
        return c
    got = v['colour'].astype(float)
    known = np.isfinite(got).all(1)
    got = got / np.percentile(got[known], 97)
    return np.where(known[:, None], np.clip(got, 0, 1) ** (1 / 2.2) * 255, COLD)


def picture(v, cam, how='colour', least=0.):
    lo, hi = v['box']
    q = v['sure'] >= least
    c, tint = v['cell'][q], paint(v, how)[q]
    grid, which = np.zeros(hi - lo, bool), np.zeros(hi - lo, np.int32)
    grid[tuple((c - lo).T)] = True
    which[tuple((c - lo).T)] = np.arange(len(c))
    hit, side, _ = march(grid, lo, cam)
    out = np.full((*hit.shape, 3), 235.)
    on = hit >= 0
    out[on] = tint[which.ravel()[hit[on]]] * LIGHT[side[on]][:, None]
    return out.astype(np.uint8)


def cutting(v, wall, axis, at, thick=.15, px=6):
    """A cut: `plan` at a height over the pavement, or `section` at a distance along the front. White full, blue known empty, dark unknown."""
    lo, hi = v['box']
    grid = np.zeros(hi - lo, np.uint8)
    grid[tuple((v['empty'] - lo).T)] = 1
    grid[tuple((v['cell'] - lo).T)] = 2
    s = np.arange(-.5, wall.width + .5, .1 / px * 2) if axis == 'plan' else np.arange(-2.5, 2.9, .1 / px)
    t = np.arange(-2.5, 2.9, .1 / px * 2) if axis == 'plan' else np.arange(wall.height + 1, -.2, -.1 / px)
    best = np.zeros((len(t), len(s)), np.uint8)
    for k in np.arange(-thick, thick + .01, .1):
        S, T = np.meshgrid(s, t)
        if axis == 'plan':
            p = wall.o + S[..., None] * wall.along + T[..., None] * wall.out + np.array([0, at + k, 0])
        else:
            p = wall.o + (at + k) * wall.along + S[..., None] * wall.out + T[..., None] * np.array([0, 1., 0])
        i = np.floor(p * 10).astype(int) - lo
        on = ((i >= 0) & (i < np.array(grid.shape))).all(-1)
        best = np.maximum(best, np.where(on, grid[tuple(np.moveaxis(np.where(on[..., None], i, 0), -1, 0))], 0))
    out = np.array([UNKNOWN, (60, 110, 190), (255, 255, 255)], np.uint8)[best]
    line = np.argmin(abs((t if axis == 'plan' else s)))
    if axis == 'plan':
        out[line, ::4] = (255, 80, 80)
    else:
        out[::4, line] = (255, 80, 80)
    return out


def label(img, text):
    cv2.rectangle(img, (0, 0), (12 + 11 * len(text), 28), (0, 0, 0), -1)
    cv2.putText(img, text, (6, 20), cv2.FONT_HERSHEY_SIMPLEX, .6, (255, 255, 255), 1, cv2.LINE_AA)
    return img


def write(path, img):
    path.parent.mkdir(parents=True, exist_ok=True)
    cv2.imwrite(str(path), img[..., ::-1])


def close(name, run, tag, along, up, reach, side, above, way='colour', least=.4, span=5.):
    """One part close by: `along` and `up` metres on the front, seen from `reach` metres out, `side` along and `above` up from it."""
    v, wall = volume.load(volume.OUT / run / f'{name}.npz'), cut.Wall(name)
    at = wall.o + along * wall.along + np.array([0, up, 0]) + .5 * wall.out
    c = at + reach * wall.out + side * wall.along + np.array([0, above, 0])
    write(volume.OUT / f'pics/{run}-{name}-close-{tag}-{way}.png', label(picture(v, aim(c, at, 1000, 800, 800 * np.linalg.norm(c - at) / span), way, least), f'{name} {run} {tag}'))


if __name__ == '__main__':
    name, run = sys.argv[1:3]
    least = float((sys.argv[3:] or [0])[0])
    v, wall = volume.load(volume.OUT / run / f'{name}.npz'), cut.Wall(name)
    for i, c in shots(name):
        cam = whole(wall, c)
        for how in ('colour', 'plain'):
            write(volume.OUT / f'pics/{run}-{name}-{i}-{how}.png', label(picture(v, cam, how, least), f'{name} {run} {how} {i}'))
    wide = [label(cutting(v, wall, 'plan', y), f'plan {y} m up, street below') for y in (1.2, 2.6, 3.4, 7.)]
    write(volume.OUT / f'pics/{run}-{name}-plans.png', np.concatenate(wide))
