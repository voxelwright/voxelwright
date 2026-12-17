"""Random shown cells for reading by eye, without showing what the model said.

    blind.py ID RUN draw            # crops of a pair round each cell: left with a cross, right centred where the wall line would put it
    blind.py ID RUN score d1 d2 ... # how many pixels right of its centre the same thing is in the right crop; x where it cannot be read"""
import json
import sys

import cv2
import numpy as np

import cut
import fuse
import other_day
import split

PAIR = {'E01': ('2-1024586935336952-768035585127174', '2-330005893014335-215205788253813'), 'W03': ('2-3005049249625874-224183997346836',)}
N, SIDE, UP = 24, 34, 4


def cells(name, run):
    wall, index = cut.Wall(name), json.loads((cut.PACK / name / 'index.json').read_text())
    with np.load(split.OUT / f'stacks/{run}-{name}.npz') as f:
        sheet = [fuse.middle(f[f's{j}'].astype(float)) for j in range(len(wall.strips))]
    move = np.load(split.OUT / f"stacks/move-{run.removesuffix('+fit')}-{name}.npy")
    pair = next(p for p in index['pair'] if p['name'] == PAIR[name][0])
    A, B = (move[index['views'].index(pair[s]['view'])] for s in 'LR')
    o, everything = np.array(index['origin']), []
    for j, (s, m) in enumerate(zip(wall.strips, sheet)):
        flat, real = (other_day.surface(s, v)[0].reshape(-1, 3) - o for v in (np.zeros_like(m), np.nan_to_num(m)))
        x0, y0, z0 = fuse.project(pair['L'], A, flat)
        xr, _, _ = fuse.project(pair['R'], B, flat)
        x1, _, _ = fuse.project(pair['L'], A, real)
        x2, _, _ = fuse.project(pair['R'], B, real)
        # centimetres out of the wall for a pixel of shift, here
        step = fuse.project(pair['L'], A, flat + .1 * np.repeat(s.n[np.clip(np.searchsorted(s.start, (np.arange(m.shape[1]) + .5) * .1, 'right') - 1, 0, len(s.length) - 1)][None], m.shape[0], 0).reshape(-1, 2) @ np.array([[1, 0, 0], [0, 0, 1]]))[0]
        step2 = fuse.project(pair['R'], B, flat + .1 * np.repeat(s.n[np.clip(np.searchsorted(s.start, (np.arange(m.shape[1]) + .5) * .1, 'right') - 1, 0, len(s.length) - 1)][None], m.shape[0], 0).reshape(-1, 2) @ np.array([[1, 0, 0], [0, 0, 1]]))[0]
        face = np.repeat((abs(s.n @ np.array([wall.out[0], wall.out[2]])) > .5)[np.clip(np.searchsorted(s.start, (np.arange(m.shape[1]) + .5) * .1, 'right') - 1, 0, len(s.length) - 1)][None], m.shape[0], 0).ravel()
        ok = np.isfinite(m).ravel() & (x0 > SIDE) & (xr > SIDE) & (x0 < pair['L']['w'] - SIDE) & (xr < pair['R']['w'] - SIDE) & (y0 > SIDE) & (y0 < pair['L']['h'] - SIDE) & face & (z0 > 1)
        for v, a in ((pair['L'], A), (pair['R'], B)):      # both cameras must see the cell past the bays of the wall lines: no model in this
            c = np.array(v['centre']) + a[:3]
            ray = flat - c
            far = np.linalg.norm(ray, axis=-1)
            ok &= abs(wall.depth(o + c, ray / far[:, None]) - far) < .25
        everything.append(np.c_[np.full(ok.sum(), j), np.flatnonzero(ok), x0[ok], y0[ok], xr[ok], ((x0 - xr) - (x1 - x2))[ok], ((step - step2) - (x0 - xr))[ok] / 10, np.nan_to_num(m).ravel()[ok]])
    everything = np.concatenate(everything)
    return pair, everything[np.random.default_rng(40).choice(len(everything), N, replace=False)]


if __name__ == '__main__':
    name, run, what = sys.argv[1:4]
    pair, got = cells(name, run)
    if what == 'draw':
        L, R = (cv2.imread(str(cut.PACK / f"{name}/pair/{pair['name']}-{s}.jpg")) for s in 'LR')
        tiles = []
        for k, (_, _, x, y, xr, *_) in enumerate(got):
            row = []
            for im, c in ((L, x), (R, xr)):
                t = im[int(round(y)) - SIDE:int(round(y)) + SIDE, int(round(c)) - SIDE:int(round(c)) + SIDE]
                t = cv2.resize(t, None, fx=UP, fy=UP, interpolation=cv2.INTER_CUBIC).astype(np.float32)
                t = np.clip((t - t.min()) * 255 / max(60, np.percentile(t, 99) - t.min()), 0, 255).astype(np.uint8)
                mid = SIDE * UP
                for d in range(-30, 31, 5):
                    cv2.line(t, (mid + d * UP, 0), (mid + d * UP, 14 if d % 10 == 0 else 7), (0, 255, 255), 1)
                    if d % 10 == 0:
                        cv2.putText(t, str(d), (mid + d * UP - 8, 26), 0, .4, (0, 255, 255), 1)
                cv2.line(t, (mid, mid - 12), (mid, mid + 12), (0, 0, 255), 1)
                cv2.line(t, (mid - 12, mid), (mid + 12, mid), (0, 0, 255), 1)
                row.append(t)
            cv2.putText(row[0], f'{k}', (6, 2 * SIDE * UP - 8), 0, .9, (0, 255, 0), 2)
            tiles.append(np.pad(np.hstack(row), ((3, 3), (3, 3), (0, 0))))
        cv2.imwrite(str(split.OUT / f'work/blind-{name}.png'), np.vstack([np.hstack(tiles[k:k + 4]) for k in range(0, N, 4)]))
    else:
        miss = []
        for k, (g, d) in enumerate(zip(got, sys.argv[4:])):
            if d == 'x':
                print(f'  {k}: cannot be read'); continue
            eye = -float(d) / g[6]      # the thing lies `d` pixels right of where the wall line puts it: a smaller shift
            miss.append(g[7] * 100 - eye)
            print(f'  {k}: by eye {eye:6.1f} cm out of the wall line, sheet {g[7] * 100:6.1f}, off {miss[-1]:+6.1f}   ({1 / g[6]:.1f} cm a pixel)')
        miss = abs(np.array(miss))
        print(f'{name} {run}: {(miss <= 10).sum()} of {len(miss)} within 10 cm, median {np.median(miss):.1f} cm')
