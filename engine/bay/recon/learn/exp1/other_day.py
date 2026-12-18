"""How well a sheet's colour survives different light: against itself, across a shadow, and against another day.

    other_day.py ID KIND RUN      # KIND is photo or albedo, from stacks/colour-KIND-ID.npz

The photographs of December 17, 2019 (overcast) are judges only: no model and no fit has seen them. Differences are CIE76
in Lab, after one gain for brightness; 2 is just visible, 10 is another colour."""
import json
import sys

import cv2
import numpy as np

import colour
import cut
import fuse
import split
import world

OTHER = {'E01': ['1207237669698018', '316331003223676', '1124241664747690', '318682866508907'], 'W03': ['910289689753518']}


def lab(c):
    return cv2.cvtColor(np.clip(c, 0, 1).reshape(-1, 1, 3).astype(np.float32), cv2.COLOR_RGB2LAB).reshape(-1, 3)


def apart(a, b, split_bright=False):
    """Differences between two lists of linear colours once `a` is brought to the brightness of `b`, and both to a common level."""
    q = np.isfinite(a).all(-1) & np.isfinite(b).all(-1)
    a, b = a[q], b[q]
    b = b * (.35 / np.median(b.mean(-1)))
    a = a * np.median(b.mean(-1) / np.maximum(a.mean(-1), 1e-4))
    A, B = lab(a), lab(b)
    e, hue = np.linalg.norm(A - B, axis=-1), np.linalg.norm(A[:, 1:] - B[:, 1:], axis=-1)
    return {'n': int(len(e)), 'median': round(float(np.median(e)), 1), 'p90': round(float(np.percentile(e, 90)), 1), 'hue only': round(float(np.median(hue)), 1),
            'lean a,b': np.round(np.median(A[:, 1:] - B[:, 1:], 0), 1).tolist()}


def surface(s, m):
    """World points of a strip's cells at their relief."""
    h, w = m.shape
    a, y = (np.arange(w) + .5) * .1, s.y1 - (np.arange(h) + .5) * .1
    k = np.clip(np.searchsorted(s.start, a, 'right') - 1, 0, len(s.length) - 1)
    xz = s.p[k] + s.t[k] * (a - np.asarray(s.start)[k])[:, None]
    xz = xz[None] + s.n[k][None] * m[..., None]
    return np.dstack([xz[..., 0], np.repeat(y[:, None], w, 1), xz[..., 1]]), s.n[k]


def judge(name, sheet, wall):
    """The other day's colour of every cell: the middle of its photographs."""
    cams, got = json.loads((world.ROOT / 'cameras_heldout.json').read_text()), []
    for i in OTHER[name]:
        c, im = cams[i], colour.linear(cv2.imread(str(world.ROOT / f'heldout/{i}.jpg'))[..., ::-1])
        R, C, K = np.array(c['R']), np.array(c['centre']), np.array(c['K'])
        im = cv2.blur(im, (9, 9))
        row = []
        for s, m in zip(wall.strips, sheet):
            X, n = surface(s, np.nan_to_num(m))
            q = (X.reshape(-1, 3) - C) @ R.T
            px = cv2.projectPoints(q[:, None], np.zeros(3), np.zeros(3), K, np.array(c['distortion']))[0][:, 0]
            to = C - X
            face = (to[..., [0, 2]] * n[None]).sum(-1) / np.linalg.norm(to, axis=-1)
            on = (q[:, 2] > 1) & (px[:, 0] > 5) & (px[:, 1] > 5) & (px[:, 0] < im.shape[1] - 6) & (px[:, 1] < im.shape[0] - 6) & np.isfinite(m).ravel() & (face.ravel() > .25)
            v = np.full((m.size, 3), np.nan, np.float32)
            v[on] = im[px[on, 1].astype(int), px[on, 0].astype(int)]
            row.append(v.reshape(*m.shape, 3))
        f = np.concatenate([v.reshape(-1, 3) for v in row])
        got.append([v / np.nanmedian(f) for v in row])
    return [np.nanmedian(np.stack(v), 0) for v in zip(*got)]


def main(name, kind, run):
    wall = cut.Wall(name)
    with np.load(split.OUT / f'stacks/{run}-{name}.npz') as f:
        sheet = [fuse.middle(f[f's{j}'].astype(float)) for j in range(len(wall.strips))]
    with np.load(split.OUT / f'stacks/colour-{kind}-{name}.npz') as f:
        each = [f[f's{j}'].astype(np.float32) for j in range(len(wall.strips))]
    gain = colour.level(each)
    even = [v * gain[:, None, None, None] for v in each]
    flat = lambda v: np.concatenate([x.reshape(-1, 3) for x in v])
    half = lambda v, k: flat([np.nanmedian(x[k::2], 0) for x in v])
    whole = [np.nanmedian(v, 0) for v in even]
    report = {'views raw, half against half': apart(half(each, 0), half(each, 1)), 'views levelled, half against half': apart(half(even, 0), half(even, 1)),
              'gain a view': np.round([gain.min(), gain.max()], 2).tolist()}
    level = [np.where(np.isfinite(m)[..., None], c, np.nan) for m, c in zip(sheet, whole)]
    other = judge(name, sheet, wall)
    wallish = [np.abs(np.nan_to_num(m, nan=9)) < .07 for m in sheet]
    a, b, w = flat(level), flat(other), np.concatenate([x.ravel() for x in wallish])
    report['against another day'] = apart(a, b)
    report['against another day, flat wall only'] = apart(a[w], b[w])
    np.savez_compressed(split.OUT / f'stacks/otherday-{name}.npz', **{f's{j}': v.astype(np.float16) for j, v in enumerate(other)})
    for k, v in report.items():
        print(f'  {name} {kind:7s} {k:38s} {v}')
    return report


if __name__ == '__main__':
    import warnings
    warnings.simplefilter('ignore')
    main(*sys.argv[1:])
