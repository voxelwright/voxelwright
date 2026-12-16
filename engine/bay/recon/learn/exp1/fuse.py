"""Lays what the models saw on a front's sheets: points from many views become one answer a cell.

    fuse.py ID RUN      # RUN is stereo, pose or lidar; writes ~/.cache/vw-1867/learn/exp1/sheets/RUN/ID-MASS.npz

A point belongs to the nearest wall line, and its distance out of that line is one opinion about that cell. A picture's
opinion is the middle of its points there, and the answer is the middle of the pictures' opinions."""
import json
import sys

import numpy as np
from scipy.optimize import least_squares

import cut
import sheets
import split
import world

IN, OUT = -.8, 1.3      # metres out of the wall line that can still be the front: past a deep entry, past a cornice
CELL = .1
SAME = 1      # pixels the left and the right answer may differ by


def locate(strips, p):
    """Strip, distance along it, height and distance out of it for world points. Strip is -1 where nothing is near."""
    strip, along, out = np.full(len(p), -1), np.zeros(len(p), np.float32), np.zeros(len(p), np.float32)
    for j, s in enumerate(strips):
        on = np.flatnonzero((p[:, 1] >= s.y0) & (p[:, 1] < s.y1))
        xz, best = p[on][:, [0, 2]], np.full(len(on), np.inf)
        for k in range(len(s.length)):
            v = xz - s.p[k]
            a, e = v @ s.t[k], v @ s.n[k]
            c = np.clip(a, 0, s.length[k])
            far = np.hypot(a - c, e)
            q = far < best
            best[q], along[on[q]], out[on[q]] = far[q], s.start[k] + c[q], np.where(e[q] < 0, -far[q], far[q])
        strip[on] = np.where((out[on] > IN) & (out[on] < OUT), j, -1)
    return strip, along, p[:, 1], out


def grid(strips):
    return [(int(np.ceil((s.y1 - s.y0) / CELL - 1e-6)), int(np.ceil(s.start[-1] / CELL - 1e-6))) for s in strips]


def opinions(strips, p, least):
    """One picture's points as a value a cell, NaN where fewer than `least` points fell."""
    strip, along, y, out = locate(strips, p)
    got = []
    for j, (s, (h, w)) in enumerate(zip(strips, grid(strips))):
        q = strip == j
        row, col = np.clip(((s.y1 - y[q]) / CELL).astype(int), 0, h - 1), np.clip((along[q] / CELL).astype(int), 0, w - 1)
        cell, e, m = row * w + col, out[q], np.full(h * w, np.nan, np.float32)
        order = np.lexsort((e, cell))
        cell, e = cell[order], e[order]
        at, first, n = np.unique(cell, return_index=True, return_counts=True)
        m[at] = np.where(n >= least, e[first + n // 2], np.nan)
        got.append(m.reshape(h, w))
    return got


def rays(v, step=1):
    u = (np.arange(0, v['w'], step) + .5 - v['cx']) / v['f']
    t = (np.arange(0, v['h'], step) + .5 - v['cy']) / v['f']
    return np.stack([*np.meshgrid(u, t), np.ones((len(t), len(u)))], -1).astype(np.float32) @ np.array(v['axes'], np.float32)


def project(v, pose, X):
    """Pixel x, pixel y and depth of points in a pair's picture whose camera was moved by `pose` (metres, radians)."""
    q = (X - np.array(v['centre']) - pose[:3]) @ world.rotation(pose[3:]).T @ np.array(v['axes']).T
    return v['f'] * q[:, 0] / q[:, 2] + v['cx'], v['f'] * q[:, 1] / q[:, 2] + v['cy'], q[:, 2]


def settle(pairs, returns, ids):
    """One small move a camera that brings every pair's shifts onto the learning half of the lidar.

    The solved cameras were fitted to walls, which hold them across the street and hardly along it, and a shift along a
    row is made of exactly that. A return that a tree hides from a pair disagrees by metres, so each pair starts where
    most of its returns agree and drops the rest."""
    use = []
    for p, shift in pairs:
        x, y, z = project(p['L'], np.zeros(6), returns)
        on = (z > 1) & (x > 2) & (x < p['L']['w'] - 3) & (y > 2) & (y < p['L']['h'] - 3)
        seen = shift[y[on].astype(int), x[on].astype(int)]
        off = p['base'] * p['L']['f'] * (1 / z[on] - 1 / p['zero']) - seen
        A = np.stack([np.ones(on.sum()), (x[on] - p['L']['w'] / 2) / 1000, (y[on] - p['L']['h'] / 2) / 1000], -1)
        at = np.arange(-25, 25, .5)
        c = np.r_[at[np.argmax([(abs(off - a) < 2).sum() for a in at])], 0, 0]
        for scale in (4, 3, 2, 2, 2):
            g = 1 / (1 + ((off - A @ c) / scale) ** 2) ** 2
            c = np.linalg.solve((A * g[:, None]).T @ A + np.diag([0, 2, 2]), (A * g[:, None]).T @ off)
        good = abs(off - A @ c) < 3
        if good.sum() >= 40:
            use.append((p, returns[on][good], seen[good], ids.index(p['L']['view']), ids.index(p['R']['view'])))
    firm = np.r_[.1, .05, .05, .006, .006, .006]

    def cost(t):
        t = t.reshape(-1, 6) * firm
        r = [(t / firm).ravel()]
        for p, X, seen, i, j in use:
            # shift is zero on the plane at `zero`, because the right picture's centre was moved to make it so
            e = project(p['L'], t[i], X)[0] - project(p['R'], t[j], X)[0] - seen
            e = e / 1.5
            r.append(np.sqrt(np.log1p(e ** 2)) * np.sign(e) * min(1, np.sqrt(60 / len(X))))
        return np.concatenate(r)

    t = least_squares(cost, np.zeros(6 * len(ids)), max_nfev=30).x.reshape(-1, 6) * firm
    left = np.concatenate([project(p['L'], t[i], X)[0] - project(p['R'], t[j], X)[0] - seen for p, X, seen, i, j in use])
    print(f'  {len(use)} pairs, shifts now {np.median(abs(left)):.2f} px from the lidar; cameras moved', np.round(np.hypot(*t[:, [0, 2]].T) * 100, 1), 'cm, turned', np.round(np.degrees(np.linalg.norm(t[:, 3:], axis=1)), 2), 'degrees')
    return t


def rescale(t, z, returns):
    """A scale and a slope that bring one depth picture onto the learning half of the lidar, as `settle` does for pairs."""
    x, y, far = project(t, np.zeros(6), returns)
    on = (far > 1) & (x > 1) & (x < t['w'] - 2) & (y > 1) & (y < t['h'] - 2)
    r = np.log(far[on] / z[y[on].astype(int), x[on].astype(int)])
    A = np.stack([np.ones(on.sum()), x[on] / t['w'] - .5, y[on] / t['h'] - .5], -1)
    if len(r) < 30:
        return np.nan
    at = np.arange(-.6, .6, .01)
    c = np.r_[at[np.argmax([(abs(r - a) < .02).sum() for a in at])], 0, 0]
    for width in (.05, .03, .02, .015, .015):
        g = 1 / (1 + ((r - A @ c) / width) ** 2) ** 2
        c = np.linalg.solve((A * g[:, None]).T @ A + np.diag([0, .2, .2]), (A * g[:, None]).T @ r)
    v, u = np.mgrid[:z.shape[0], :z.shape[1]]
    return np.exp(c[0] + c[1] * (u / t['w'] - .5) + c[2] * (v / t['h'] - .5)).astype(np.float32)


def points(name, run):
    """(views, world points) of every depth picture of a run. `RUN+fit` first settles the cameras on the lidar."""
    index = json.loads((cut.PACK / name / 'index.json').read_text())
    run, fit = run.removesuffix('+fit'), run.endswith('+fit')
    o, folder, ids = np.array(index['origin']), split.OUT / 'out' / run / name, index['views']
    if run.startswith('stereo'):
        there = [p for p in index['pair'] if (folder / f"{p['name']}-R.npz").exists()]
        load = lambda p, s: np.load(folder / f"{p['name']}-{s}.npz")['shift']
        move = np.zeros((len(ids), 6))
        if fit:
            import measure
            move = settle([(p, load(p, 'L')) for p in there], measure.near(cut.Wall(name), split.halves()[0])[0] - o, ids)
            (split.OUT / 'stacks').mkdir(exist_ok=True)
            np.save(split.OUT / f'stacks/move-{run}-{name}.npy', move)
        for p in there:
            L, R = load(p, 'L'), load(p, 'R')
            x = np.arange(L.shape[1])
            for side, d, other, sign in (('L', L, R, -1), ('R', R, L, 1)):
                to = x + sign * d
                at = np.rint(np.clip(to, 0, L.shape[1] - 1)).astype(int)
                good = (abs(np.take_along_axis(other, at, 1) - d) < SAME) & (to >= 0) & (to < L.shape[1])
                mine, yours = p[side], p['R' if side == 'L' else 'L']
                A, B = (move[ids.index(v['view'])] for v in (mine, yours))
                ray = rays(mine, 2) @ world.rotation(A[3:])
                axes = np.array(yours['axes']) @ world.rotation(B[3:])
                u = (to[::2, ::2] + .5 - yours['cx']) / yours['f']
                across = np.cross(u[..., None] * axes[0] + axes[2], axes[1])      # the upright sheet of sight of the other camera
                c, e = np.array(mine['centre']) + A[:3], np.array(yours['centre']) + B[:3]
                with np.errstate(divide='ignore', invalid='ignore'):
                    z = (across @ (e - c)) / (across * ray).sum(-1)
                q = good[::2, ::2] & np.isfinite(z) & (z > 1) & (z < 60)
                yield (p['L']['view'], p['R']['view']), (o + c + ray * z[..., None])[q]
    else:
        if fit:
            import measure
            returns = measure.near(cut.Wall(name), split.halves()[0])[0] - o
        for t in index['tile']:
            f = folder / f"{t['name']}.npz"
            if f.exists():
                z = np.load(f)['z']
                if fit:
                    z = z * rescale(t, z, returns)
                # an edge drawn as a ramp puts points where nothing is
                steep = np.maximum(abs(np.gradient(z, axis=0)), abs(np.gradient(z, axis=1))) > .03 * z / 5
                yield (t['view'],), (o + np.array(t['centre']) + rays(t) * z[..., None])[~steep]


def stack(name, run):
    """Every picture's opinion: for each strip an array of pictures by rows by columns, and the views behind each."""
    wall, who, all_ = cut.Wall(name), [], []
    for views, p in points(name, run):
        who.append(views)
        all_.append(opinions(wall.strips, p.reshape(-1, 3), 4 if run.startswith('stereo') else 2))
    return wall, who, [np.stack(v) for v in zip(*all_)]


def middle(v, least=2):
    """The middle opinion, where at least `least` pictures have one."""
    n = np.isfinite(v).sum(0)
    with np.errstate(all='ignore'):
        import warnings
        warnings.simplefilter('ignore')
        return np.where(n >= least, np.nanmedian(v, 0), np.nan)


if __name__ == '__main__':
    name, run = sys.argv[1:3]
    wall, who, each = stack(name, run)
    (split.OUT / 'sheets' / run).mkdir(parents=True, exist_ok=True)
    (split.OUT / 'stacks').mkdir(exist_ok=True)
    np.savez_compressed(split.OUT / f'stacks/{run}-{name}.npz', who=np.array([list(w) + [''] * (2 - len(w)) for w in who]), **{f's{j}': v.astype(np.float16) for j, v in enumerate(each)})
    for k, v in zip(wall.masses, each):
        m = middle(v)
        shown = np.isfinite(m)
        s = {'kind': np.zeros(m.shape, np.uint8), 'out': np.rint(np.nan_to_num(m) / CELL).astype(np.int8), 'colour': np.zeros((*m.shape, 3), np.float16),
             'sure': np.zeros(m.shape, np.float16), 'shown': shown}
        np.savez_compressed(split.OUT / f'sheets/{run}/{name}-{k}.npz', **s)
        print(name, run, 'mass', k, m.shape, f'shown {shown.mean():.2f}', sheets.wrong(s, read=False) or 'good')
