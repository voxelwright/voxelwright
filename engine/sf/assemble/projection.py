"""Geometry shared by mask construction and the independent readings of the final atlas.

The gates reuse visibility and camera fits. They read the mask directly from the
final car. The uncut route also carries the fitted socket positions to the assembler.
A changed surface or reference must be registered again, including during --only runs.
"""
import hashlib
import os
from types import SimpleNamespace

import numpy as np


def digest(path):
    with open(path, 'rb') as f:
        return hashlib.file_digest(f, 'sha256').hexdigest()


def shell_id(out, size):
    h = hashlib.sha256(str(size).encode())
    for attr in ('pos', 'nrm', 'uv', 'idx'):
        a = np.ascontiguousarray(out[attr])
        h.update(str((a.shape, a.dtype)).encode())
        h.update(a)
    return h.hexdigest()


def save(path, body_path, body, out, size, mesh_dir, key_dir, ids, cameras, fits, visible, **geometry):
    import cutlamps as CL
    data = dict(shell=shell_id(out, size), length=float(os.environ['CAR_MM']), source=digest(body_path),
                origin=body.c0, scale=body.MM, ids=ids.astype(np.int32))
    for v in CL.VIEWS:
        data[v + '_mesh'] = digest(f'{mesh_dir}/{v}.png')
        data[v + '_key'] = digest(f'{key_dir}/{v}.png')
        data[v + '_fit'] = fits[v]
        data[v + '_camera'] = cameras[v].A
        data[v + '_visible'] = visible[v]
    np.savez(path, **data, **geometry)


def load(path, body_path, out, size, mesh_dir, key_dir=None):
    """Return None for an edited shell. A new fit is then made directly on that shell."""
    import cutlamps as CL
    with np.load(path, allow_pickle=False) as d:
        if d['shell'] != shell_id(out, size) or d['length'] != float(os.environ['CAR_MM']) or d['source'] != digest(body_path):
            return None
        ids = d['ids'].astype(np.int64)
        if ids.shape != (size, size) or ids.min() < 0 or ids.max() > len(out['idx']):
            raise ValueError('invalid projected triangle ids')
        n = np.count_nonzero(ids)
        views = {}
        for v in CL.VIEWS if key_dir else ('rear',):
            if d[v + '_mesh'] != digest(f'{mesh_dir}/{v}.png') or (key_dir and d[v + '_key'] != digest(f'{key_dir}/{v}.png')):
                return None
            cam = CL.Cam(v, d[v + '_camera'])
            fit, visible = d[v + '_fit'], d[v + '_visible']
            if (fit.shape != (4,) or cam.A.shape != (4,) or not np.isfinite([fit, cam.A]).all()
                    or visible.dtype != bool or visible.shape != (n,)):
                raise ValueError('invalid projected camera or visibility')
            views[v] = (cam, float(fit[0]), fit[1:], visible)
        return SimpleNamespace(MM=float(d['scale']), c0=d['origin'], views=views, ids=ids)
