"""Lays what the models saw on a front's sheets: points from many views become one answer a cell.

    fuse.py ID RUN      # RUN is stereo, pose or lidar; writes ~/.cache/vw-1867/learn/exp1/sheets/RUN/ID-MASS.npz

A point belongs to the nearest wall line, and its distance out of that line is one opinion about that cell. A picture's
opinion is the middle of its points there, and the answer is the middle of the pictures' opinions."""
import json
import sys

import numpy as np

import cut
import sheets
import split
import unroll

IN, OUT = -.8, 1.3      # metres out of the wall line that can still be the front: past a deep entry, past a cornice
CELL = .1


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


def points(name, run):
    """(views, world points) of every depth picture of a run."""
    index = json.loads((cut.PACK / name / 'index.json').read_text())
    o, folder = np.array(index['origin']), split.OUT / 'out' / run / name
    if run.startswith('stereo'):
        for p in index['pair']:
            if not (folder / f"{p['name']}-R.npz").exists():
                continue
            L, R = (np.load(folder / f"{p['name']}-{s}.npz")['shift'] for s in 'LR')
            x = np.arange(L.shape[1])
            for side, d, other, sign in (('L', L, R, -1), ('R', R, L, 1)):
                to = np.rint(x + sign * d).astype(int)
                back = np.take_along_axis(other, np.clip(to, 0, L.shape[1] - 1), 1)
                good = (abs(back - d) < 1) & (to >= 0) & (to < L.shape[1])
                v = p[side]
                z = p['base'] * v['f'] / (d + p['base'] * v['f'] / p['zero'])
                q = (slice(None, None, 2),) * 2
                yield (p['L']['view'], p['R']['view']), (o + np.array(v['centre']) + rays(v, 2) * z[q][..., None])[good[q]]
    else:
        for t in index['tile']:
            f = folder / f"{t['name']}.npz"
            if f.exists():
                z = np.load(f)['z']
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
