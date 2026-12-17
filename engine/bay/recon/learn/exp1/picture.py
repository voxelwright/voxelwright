"""One picture a front: the photograph, the relief as shading and as distance, and the colour, on the same sheet.

    picture.py ID RUN [KIND ...]      # writes ~/.cache/vw-1867/learn/exp1/ID-RUN.png, UP pixels a cell

KIND is photo, albedo or otherday: each adds a panel from stacks/colour-KIND-ID.npz (or stacks/otherday-ID.npz, the judge)."""
import sys

import cv2
import numpy as np

import colour
import cut
import fuse
import split
import unroll

UP = 8
TITLE = {'photo': 'colour in our photographs, as lit', 'albedo': "the paint's own colour, by the model", 'otherday': 'colour on December 17, 2019, overcast (judge only)'}


def relief(m, span=(-.4, 1.)):
    """Light from the upper left on the surface, and its distance out of the wall line in colour. Unknown is dark."""
    known = np.isfinite(m)
    z = np.where(known, m, 0)
    dx, dy = (np.roll(z, -1, 1) - np.roll(z, 1, 1)) / .2, (np.roll(z, -1, 0) - np.roll(z, 1, 0)) / .2
    n = np.stack([-dx, dy, np.ones_like(z)], -1)      # right, up, out
    n /= np.linalg.norm(n, axis=-1, keepdims=True)
    shade = np.clip(n @ np.array([-.5, .55, .67]), .05, 1)
    shade = np.where(known, shade * 255, 25).astype(np.uint8)
    far = cv2.applyColorMap((np.clip((z - span[0]) / (span[1] - span[0]), 0, 1) * 255).astype(np.uint8), cv2.COLORMAP_TURBO)
    far[~known] = 25
    return np.dstack([shade] * 3), far


def photograph(s, cams, ids):
    """The strip from the sharpest view of each column."""
    out, best = np.zeros((s.h, s.w, 3), np.uint8), np.full(s.w, unroll.SLANT * .3)
    for i in ids:
        c, R = cams[i][:2]
        sine, d = s.seen(c)
        gain = sine * np.clip(10 / d, 0, 1)
        q = gain > best
        if q.any():
            out[:, q] = s.cut(cv2.imread(str(split.world.ROOT / f'orig/{i}.jpg')), c, R)[:, q]
            best[q] = gain[q]
    return out


def paint(name, kind):
    """One colour a cell, as it would be seen on a screen. Unknown is dark."""
    with np.load(split.OUT / (f'stacks/otherday-{name}.npz' if kind == 'otherday' else f'stacks/colour-{kind}-{name}.npz')) as f:
        each = [f[k].astype(np.float32) for k in sorted(f.files)]
    if kind != 'otherday':
        gain = colour.level(each)
        each = [np.nanmedian(v * gain[:, None, None, None], 0) for v in each]
    bright = np.nanmedian(np.concatenate([v.reshape(-1, 3) for v in each]).mean(-1))
    out = []
    for v in each:
        v = np.clip(v * (1 if kind == 'albedo' else .35 / bright), 0, 1)
        v = np.where(v <= .0031308, v * 12.92, 1.055 * np.maximum(v, 1e-6) ** (1 / 2.4) - .055)
        out.append(np.where(np.isfinite(v), v * 255, 25).astype(np.uint8)[..., ::-1])
    return out


def main(name, run, *kinds):
    import json
    wall, cams = cut.Wall(name), unroll.cameras()
    ids = json.loads((cut.PACK / name / 'index.json').read_text())['views']
    wide = max(w for _, w in fuse.grid(wall.strips)) * UP
    stacks = np.load(split.OUT / f'stacks/{run}-{name}.npz')
    paints = [paint(name, k) for k in kinds]
    panels = [[] for _ in range(3 + len(kinds))]
    for j in reversed(range(len(wall.strips))):
        s, m = wall.strips[j], fuse.middle(stacks[f's{j}'].astype(float))
        pics = [photograph(s, cams, ids), *relief(m)]
        pics += [p[j] for p in paints]
        for panel, p in zip(panels, pics):
            h, w = m.shape
            p = cv2.resize(p, (w * UP, h * UP), interpolation=cv2.INTER_AREA if p.shape[0] > h * UP else cv2.INTER_NEAREST)
            left = int(round((4 - s.start[1]) / .1)) * UP      # the side walls differ in length between strips: line the fronts up
            q = np.full((h * UP, wide + 5 * UP, 3), 25, np.uint8)
            q[:, left:left + w * UP] = p[:, :q.shape[1] - left]
            panel += [q, np.full((3, q.shape[1], 3), 90, np.uint8)]
    out = split.OUT / f'{name}-{run}.png'
    rows = []
    for title, p in zip(['photograph, October 10, 2023', 'relief as shading', 'distance out of the wall line: blue -0.4 m, red +1.0 m', *[TITLE[k] for k in kinds]], panels):
        p = np.vstack(p)
        head = np.full((34, p.shape[1], 3), 25, np.uint8)
        cv2.putText(head, title, (10, 24), cv2.FONT_HERSHEY_SIMPLEX, .75, (235, 235, 235), 1, cv2.LINE_AA)
        rows.append(np.vstack([head, p]))
    rows += [np.zeros_like(rows[0])] * (len(rows) % 2)
    cv2.imwrite(str(out), np.vstack([np.hstack(rows[k:k + 2]) for k in range(0, len(rows), 2)]))
    print(out)


if __name__ == '__main__':
    main(*sys.argv[1:])
