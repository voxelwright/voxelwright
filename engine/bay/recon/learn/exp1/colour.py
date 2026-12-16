"""The colour of every cell, from the same points that gave its relief, so that what stands in front stays out.

    colour.py ID RUN albedo|photo [FOLDER]      # writes stacks/colour-KIND-ID.npz: views by rows by columns by 3, linear RGB

`photo` is the photograph's own colour with the curve undone: the no-model answer to compare with."""
import json
import sys

import cv2
import numpy as np

import cut
import fuse
import split


def linear(v):
    v = v.astype(np.float32) / 255
    return np.where(v <= .04045, v / 12.92, ((v + .055) / 1.055) ** 2.4)


def main(name, run, kind, folder=None):
    index, wall = json.loads((cut.PACK / name / 'index.json').read_text()), cut.Wall(name)
    o, ids, pins = np.array(index['origin']), index['views'], {p['view']: p for p in index['pin']}
    pictures = {}
    for i in ids:
        if kind == 'photo':
            pictures[i] = linear(cv2.imread(str(cut.PACK / name / f'pin/{i}.jpg'))[..., ::-1])
        else:
            pictures[i] = np.moveaxis(np.load(f'{folder}/{name}/{i}.npy'), 0, -1).astype(np.float32)
    shape = fuse.grid(wall.strips)
    total, count = ([np.zeros((len(ids), h * w, c)) for h, w in shape] for c in (3, 1))
    # `points` gives each pair twice, from its left picture and then from its right
    move = None
    for n, (views, p) in enumerate(fuse.points(name, run)):
        if move is None:
            at = split.OUT / f"stacks/move-{run.removesuffix('+fit')}-{name}.npy"
            move = np.load(at) if run.endswith('+fit') else np.zeros((len(ids), 6))
        i = views[n % 2]
        k = ids.index(i)
        x, y, _ = fuse.project(pins[i], move[k], p - o)
        strip, along, up, _ = fuse.locate(wall.strips, p)
        q = (strip >= 0) & (x > 1) & (y > 1) & (x < pins[i]['w'] - 2) & (y < pins[i]['h'] - 2)
        h, w = pictures[i].shape[:2]      # a model may answer smaller than it was asked
        c = pictures[i][(y[q] * h / pins[i]['h']).astype(int), (x[q] * w / pins[i]['w']).astype(int)]
        for j, s in enumerate(wall.strips):
            on = strip[q] == j
            h, w = shape[j]
            cell = np.clip(((s.y1 - up[q][on]) / .1).astype(int), 0, h - 1) * w + np.clip((along[q][on] / .1).astype(int), 0, w - 1)
            for b in range(3):
                total[j][k, :, b] += np.bincount(cell, c[on, b], h * w)
            count[j][k, :, 0] += np.bincount(cell, minlength=h * w)
    out = {}
    for j, (h, w) in enumerate(shape):
        with np.errstate(invalid='ignore', divide='ignore'):
            out[f's{j}'] = np.where(count[j] >= 4, total[j] / count[j], np.nan).reshape(len(ids), h, w, 3).astype(np.float16)
    np.savez_compressed(split.OUT / f'stacks/colour-{kind}-{name}.npz', **out)
    print(name, kind, [round(float(np.isfinite(v).any(0).mean()), 2) for v in out.values()], 'of cells coloured')


def level(stack):
    """One gain a view, so that views whose whole picture came out lighter or darker can be compared: the middle ratio
    to the middle of all views, over cells they share."""
    flat = np.concatenate([v.reshape(len(v), -1, 3) for v in stack], 1)
    middle = np.nanmedian(flat, 0)
    with np.errstate(invalid='ignore', divide='ignore'):
        gain = np.array([np.nanmedian(middle.mean(-1) / f.mean(-1)) if np.isfinite(f).any() else 1. for f in flat])
    return gain


if __name__ == '__main__':
    main(*sys.argv[1:])
