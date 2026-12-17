"""(Copy of engine/bay/recon/learn/labels.py from origin/t3/1867-building-front-labels, so exp1 can read the hand labels.)

A label: one wall described by a person who looked at its photographs, turned into the answer part of a sheet.

A label file is JSON, one per front and mass, at ROOT/labels/<ID>-<mass>.json. Metres along the wall and metres of
height, as in unroll.py's strips; colours are sRGB hex, the paint's own.
    id, mass, length, y: [y0, y1]        the strip it describes. Row 0 of the answer hangs from y1
    kind, colour, out                    the wall itself
    read, check                          the photographs it was read from, and those it was only checked against
    shapes: [{kind, box: [a0, y0, a1, y1] or poly: [[a, y], ...], out, colour, note}]
Later shapes cover earlier ones. `out` is metres out of the wall line, negative for set back. A shape without one lies
on the wall line. `unknown` is what no photograph shows: it needs no colour, and is neither sure nor shown.

A cell takes the kind that covers most of it, and the depth and colour of that kind's largest shape there. A frame or a
piece of metalwork no wider than a cell may never win, so it takes the one line of cells it runs through.

    labels.py LABEL.json [OUT.npz]       # says what is wrong with it and what it holds, and can write the answer"""
import json
import sys

import cv2
import numpy as np

from sheets import KINDS, wrong

CELL = .1
FINE = 10           # samples along a cell's side: 1 cm
THIN = 'frame', 'metalwork'


def linear(hexed):
    """Linear RGB of an sRGB hex colour."""
    c = np.array([int(hexed[i:i + 2], 16) for i in (1, 3, 5)]) / 255
    return np.where(c <= .04045, c / 12.92, ((c + .055) / 1.055) ** 2.4)


def corners(s):
    if 'box' in s:
        a0, y0, a1, y1 = s['box']
        if a0 >= a1 or y0 >= y1:
            raise ValueError(f'an empty box: {s}')
        return np.array([[a0, y0], [a1, y0], [a1, y1], [a0, y1]], float)
    p = np.array(s['poly'], float)
    if len(p) < 3:
        raise ValueError(f'a shape of {len(p)} corners: {s}')
    return p


def share(mask, h, w):
    """How much of each cell a fine mask covers."""
    return mask.reshape(h, FINE, w, FINE).mean((1, 3))


def line(s, p, mine, h, w, top):
    """The cells a shape no wider than a cell runs through, where it is still on top. None for a shape that is not thin."""
    x, y = p[:, 0], p[:, 1]
    area = abs(np.dot(x, np.roll(y, 1)) - np.dot(y, np.roll(x, 1))) / 2
    wide = 2 * area / np.linalg.norm(p - np.roll(p, 1, 0), axis=1).sum()      # of a long strip: its width
    if 'box' in s:
        wide = min(np.ptp(x), np.ptp(y))
    if wide > CELL + 1e-9:          # one just a cell wide can lie half in each of two, and win neither
        return None
    on = share(mine, h, w)
    if 'poly' in s:
        return on > .4 * wide / CELL
    # a box on the line between two cells must not take both: it goes to the one its middle is in
    across, along = (0, 1) if np.ptp(x) <= np.ptp(y) else (1, 0)
    middle = (p[:, 0].min() + p[:, 0].max()) / 2 if across == 0 else top - (y.min() + y.max()) / 2
    k = int(np.floor(middle / CELL + 1e-6))
    out = np.zeros((h, w), bool)
    if 0 <= k < (w if across == 0 else h):
        near = slice(max(k - 1, 0), k + 2)
        run = on[:, near].sum(1) if across == 0 else on[near].sum(0)          # its share of the cells it crosses
        run = run >= .5 * wide / CELL - 1e-9
        if across == 0:
            out[:, k] = run
        else:
            out[k] = run
    return out


def answer(label):
    """The answer part of a sheet, in cells of 10 cm."""
    (y0, top), length = label['y'], label['length']
    h, w = int(round((top - y0) / CELL)), int(round(length / CELL))
    shapes = [{k: v for k, v in label.items() if k in ('kind', 'colour', 'out')}, *label['shapes']]
    for s in shapes:
        if s['kind'] not in KINDS:
            raise ValueError(f'a kind nobody named: {s}')
        if s['kind'] != 'unknown' and 'colour' not in s:
            raise ValueError(f'no colour: {s}')
    owner = np.zeros((h * FINE, w * FINE), np.int32)
    thin = []
    for n, s in enumerate(shapes[1:], 1):
        p = corners(s)
        # a sample is on when its middle is inside: fillPoly paints the border too, half a centimetre too much
        grid = np.round((np.c_[p[:, 0], top - p[:, 1]] / CELL * FINE - .5) * 256).astype(np.int32)
        if 'box' in s:
            (l, t), (r, b) = grid.min(0) / 256, grid.max(0) / 256
            owner[max(int(np.ceil(t)), 0):max(int(np.ceil(b)), 0), max(int(np.ceil(l)), 0):max(int(np.ceil(r)), 0)] = n
        else:
            cv2.fillPoly(owner, [grid], n, shift=8)
        thin.append((n, s, p))
    kinds = np.array([KINDS.index(s['kind']) for s in shapes])
    of = kinds[owner]
    cover = np.stack([share(of == k, h, w) for k in range(len(KINDS))])
    kind = cover.argmax(0)
    mine, best = np.zeros((h, w), int), np.full((h, w), -1.)
    for n in np.unique(owner):
        c = share(owner == n, h, w)
        more = (kinds[n] == kind) & (c > best)
        mine[more], best[more] = n, c[more]
    for n, s, p in thin:
        if s['kind'] in THIN:
            runs = line(s, p, owner == n, h, w, top)
            if runs is not None:
                mine[runs] = n
    kind = kinds[mine]
    known = kind != 0
    colour = np.array([linear(s.get('colour', '#000000')) for s in shapes])
    out = np.array([round(s.get('out', 0) / CELL) for s in shapes])
    return {'kind': kind.astype(np.uint8), 'out': out[mine].astype(np.int8), 'colour': colour[mine].astype(np.float16),
            'sure': known.astype(np.float16), 'shown': known}


def read(path):
    with open(path) as f:
        return answer(json.load(f))


if __name__ == '__main__':
    got = read(sys.argv[1])
    faults = wrong(got, read=False)
    held = {name: round(float((got['kind'] == k).mean()), 3) for k, name in enumerate(KINDS) if (got['kind'] == k).any()}
    print('; '.join(faults) or 'good', got['kind'].shape, held)
    if len(sys.argv) > 2:
        np.savez_compressed(sys.argv[2], **got)
    sys.exit(bool(faults))
