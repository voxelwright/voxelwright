"""What each cell is, looked up in the trained reader's answer for the same place. No rule of ours decides a name.

The reader (learn/probe.py, arm AB) answers flat sheets, and answered each front with that front left out of its training. A cell takes
the name of the sheet cell it lies in front of or behind, when the reader put its surface within REACH of it. A cell elsewhere, such as a
sign that hangs a metre before the wall, stays unknown."""
import json
import pathlib

import numpy as np

import volume
import fuse
import unroll
import world

ANSWER = pathlib.Path('~/.cache/vw-1867/learn/probe/out/AB-0.npz').expanduser()
REACH = .3


def named(name, v):
    kind = np.zeros(len(v['cell']), np.uint8)
    spec = json.loads((world.ROOT / f'fronts/{name}.json').read_text())
    with np.load(ANSWER) as f:
        masses = [m for m in range(len(spec['masses'])) if f'{name}-{m}/kind' in f]
        if not masses:
            return kind
        strips = [unroll.Strip(spec, m, 0) for m in masses]
        strip, along, y, out = fuse.locate(strips, v['at'].astype(float))
        for j, (m, s) in enumerate(zip(masses, strips)):
            k, d = f[f'{name}-{m}/kind'], f[f'{name}-{m}/out']
            q = np.flatnonzero(strip == j)
            row, col = np.clip(((s.y1 - y[q]) / .1).astype(int), 0, k.shape[0] - 1), np.clip((along[q] / .1).astype(int), 0, k.shape[1] - 1)
            kind[q] = np.where(abs(out[q] - d[row, col] / 10) <= REACH, k[row, col], 0)
    kind[v['state'] == volume.STATE['inferred']] = 0
    return kind
