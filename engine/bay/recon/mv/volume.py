"""A front as cells in the world, any number deep, with no flat strip under it. Everything that makes or reads one
comes through here.

A volume is one .npz a front, `<ID>.npz`. World cells are `floor(metres * 10)` on x, y, z (world.py):
    cell    int32   N, 3     cells that hold something, each once
    colour  float32 N, 3     linear RGB 0..1 as lit in the photographs of October 2023; NaN where no photograph gave one
    sure    float32 N        0..1: how many cameras agree on it, against how many look straight through it
    state   uint8   N        STATE: 1 seen (photographs), 2 lidar (a survey return, no photograph agrees), 3 inferred
    kind    uint8   N        sheets.KINDS, 0 (unknown) unless the trained reader covers the place
    views   uint8   N        cameras that agree
    against uint8   N        cameras that look through it. Above 0 the cell is contradicted, and `sure` is lower for it
    at      float32 N, 3     the middle of the points in the cell, metres, for measuring finer than a cell
    empty   int32   M, 3     cells at least two cameras look through and nothing stands in
    box     int32   2, 3     first cell and one past the last cell that was looked at
A cell of the box that is in neither list is UNKNOWN: no ray reached it. It is not wall and it is not air.

Photographs are opened with `photograph` only: it refuses the reserved ones, which judge and may not build."""
import functools
import json
import pathlib
import sys

import cv2
import numpy as np

HERE = pathlib.Path(__file__).resolve().parent
sys.path[:0] = [str(HERE.parent), str(HERE.parent / 'learn'), str(HERE.parent / 'learn/exp1')]
import world  # noqa: E402

OUT = pathlib.Path('~/.cache/vw-1867/learn/mv').expanduser()
BIG = pathlib.Path('~/.cache/vw-1867-staging/mv').expanduser()
STATE = {'seen': 1, 'lidar': 2, 'inferred': 3}
WANT = {'cell': ('int32', 3), 'colour': ('float32', 3), 'sure': ('float32', 0), 'state': ('uint8', 0), 'kind': ('uint8', 0),
        'views': ('uint8', 0), 'against': ('uint8', 0), 'at': ('float32', 3)}


@functools.cache
def reserved():
    return frozenset(map(str, json.loads((world.ROOT / 'reserved.json').read_text())['reserved']))


def allowed(ids):
    """Stops when a reserved photograph, or depth made from one, is about to be used."""
    bad = reserved() & {str(i) for i in ids}
    if bad:
        raise PermissionError(f'reserved photographs may only judge: {sorted(bad)}')
    return ids


def photograph(path):
    path = pathlib.Path(path)
    allowed([part for part in path.stem.replace('_', '-').split('-') if part.isdigit()])
    got = cv2.imread(str(path))
    if got is None:
        raise FileNotFoundError(path)
    return got


def wrong(v):
    """What breaks the contract, as sentences."""
    out = [f'no {k}' for k in (*WANT, 'empty', 'box') if k not in v]
    if out:
        return out
    n = len(v['cell'])
    for k, (kind, wide) in WANT.items():
        if v[k].dtype != kind or v[k].shape != ((n, wide) if wide else (n,)):
            out.append(f'{k} is {v[k].dtype} {v[k].shape}')
    if len(key(v['cell'])) != len(np.unique(key(v['cell']))):
        out.append('a cell is listed twice')
    if np.isin(key(v['cell']), key(v['empty'])).any():
        out.append('a cell is both full and empty')
    if n and (v['sure'].min() < 0 or v['sure'].max() > 1):
        out.append('sure is not within 0..1')
    return out


def key(c):
    c = np.asarray(c, np.int64)
    return (c[:, 0] << 42) + (c[:, 1] + 4096 << 24) + c[:, 2]


def save(path, v):
    if bad := wrong(v):
        raise ValueError(bad)
    np.savez_compressed(path, **v)


def load(path):
    with np.load(path) as f:
        return dict(f)
