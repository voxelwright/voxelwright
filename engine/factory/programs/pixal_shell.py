#!/usr/bin/env python3
"""Closed shell extraction from Pixal3D raw decoded mesh without nvdiffrast (#1970).

Runs inside the clean Pixal3D venv (GPU, CuMesh narrow-band dual contouring, 3-11 s):
  fill_holes -> cumesh.remeshing.remesh_narrow_band_dc -> simplify(target) -> c-shell.glb + c-shell.json

Usage:
  <venv-clean/bin/python> -u -B engine/factory/programs/pixal_shell.py <resolution> <run_dir> [target_faces]
"""

import hashlib
import importlib.util
import json
import os
import struct
import sys
import time
from pathlib import Path

assert importlib.util.find_spec('nvdiffrast') is None, (
    'nvdiffrast is installed in this Python venv: zero-nvdiffrast local mesh policy refuses to run'
)
assert importlib.util.find_spec('nvdiffrec_render') is None

import cumesh  # noqa: E402
import numpy as np  # noqa: E402
import torch  # noqa: E402


def read_bare_glb(path: Path):
    raw = path.read_bytes()
    n = struct.unpack('<I', raw[12:16])[0]
    j = json.loads(raw[20:20 + n])
    b = raw[28 + n:]
    a, idx_a = j['accessors'][0], j['accessors'][1]
    v = np.frombuffer(b, '<f4', a['count'] * 3, 0).reshape(-1, 3).copy()
    f = np.frombuffer(b, '<u4', idx_a['count'], v.nbytes).reshape(-1, 3).astype('i4')
    return v, f


def write_bare_glb(path: Path, v, f):
    v = np.ascontiguousarray(v, '<f4')
    f = np.ascontiguousarray(f, '<u4')
    b = v.tobytes() + f.tobytes()
    j = {
        'asset': {'version': '2.0', 'generator': 'voxelwright pixal_shell.py (#1970)'},
        'scene': 0,
        'scenes': [{'nodes': [0]}],
        'nodes': [{'mesh': 0}],
        'meshes': [{'primitives': [{'attributes': {'POSITION': 0}, 'indices': 1}]}],
        'accessors': [
            {
                'bufferView': 0,
                'componentType': 5126,
                'count': len(v),
                'type': 'VEC3',
                'min': v.min(0).tolist(),
                'max': v.max(0).tolist(),
            },
            {'bufferView': 1, 'componentType': 5125, 'count': f.size, 'type': 'SCALAR'},
        ],
        'bufferViews': [
            {'buffer': 0, 'byteOffset': 0, 'byteLength': v.nbytes, 'target': 34962},
            {'buffer': 0, 'byteOffset': v.nbytes, 'byteLength': f.nbytes, 'target': 34963},
        ],
        'buffers': [{'byteLength': len(b)}],
    }
    js = json.dumps(j).encode('utf-8')
    js += b' ' * (-len(js) % 4)
    tmp = path.with_suffix(path.suffix + f'.{os.getpid()}.part')
    try:
        with tmp.open('wb') as out:
            out.write(struct.pack('<4s3I4s', b'glTF', 2, 28 + len(js) + len(b), len(js), b'JSON'))
            out.write(js)
            out.write(struct.pack('<I4s', len(b), b'BIN\0'))
            out.write(b)
        tmp.replace(path)
    except Exception:
        tmp.unlink(missing_ok=True)
        raise


def main():
    if len(sys.argv) < 3:
        raise SystemExit('usage: pixal_shell.py <resolution> <run_dir> [target_faces]')
    res = int(sys.argv[1])
    run_dir = Path(sys.argv[2])
    target = int(sys.argv[3]) if len(sys.argv) > 3 else 1_000_000

    t0 = time.monotonic()
    torch.cuda.reset_peak_memory_stats()
    v, f = read_bare_glb(run_dir / 'a-raw.glb')
    steps = [['in', int(len(v)), int(len(f))]]

    m = cumesh.CuMesh()
    m.init(torch.tensor(v).cuda(), torch.tensor(f).cuda())
    m.fill_holes(max_hole_perimeter=3e-2)
    v, f = m.read()
    steps.append(['fill', int(len(v)), int(len(f))])

    bvh = cumesh.cuBVH(v, f)
    m.init(
        *cumesh.remeshing.remesh_narrow_band_dc(
            v,
            f,
            center=torch.zeros(3).cuda(),
            scale=(res + 3) / res,
            resolution=res,
            band=1,
            project_back=0,
            verbose=False,
            bvh=bvh,
        )
    )
    steps.append(['remesh', int(m.num_vertices), int(m.num_faces)])

    m.simplify(target, verbose=False)
    v, f = m.read()
    steps.append(['simplify', int(len(v)), int(len(f))])
    torch.cuda.synchronize()

    shell_path = run_dir / 'c-shell.glb'
    write_bare_glb(shell_path, v.cpu().numpy(), f.cpu().numpy())

    nv_mods = sorted(k for k in sys.modules if 'nvdiff' in k.lower())
    assert not nv_mods, f'forbidden nvdiffrast modules loaded: {nv_mods}'

    rec = {
        'dir': str(run_dir),
        'resolution': res,
        'target': target,
        'steps': steps,
        'seconds': round(time.monotonic() - t0, 3),
        'torch_peak_MiB': torch.cuda.max_memory_allocated() >> 20,
        'sha256': hashlib.sha256(shell_path.read_bytes()).hexdigest(),
        'nvdiff_modules': nv_mods,
    }
    tmp_json = run_dir / f'c-shell.{os.getpid()}.part.json'
    tmp_json.write_text(json.dumps(rec, indent=2) + '\n', encoding='utf-8')
    tmp_json.replace(run_dir / 'c-shell.json')
    print(json.dumps(rec), flush=True)


if __name__ == '__main__':
    main()
