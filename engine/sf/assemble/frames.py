# The game's tangent frame per vertex, from the engine's own rule (frames.mjs -> engine/sf/oracle-diff.mjs vertexTangentFrames).
# One owner: this module only moves arrays to Node and back (#976).
import os, shutil, subprocess, tempfile
import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
NODE = os.environ.get('VW_NODE') or shutil.which('node') or 'node'

def vertex_frames(pos, nrm, uv, idx):
    """(T, B) per vertex, unit, as the page interpolates them (B already carries the handedness)."""
    with tempfile.TemporaryDirectory(prefix='vw-frames-') as d:
        pre = os.path.join(d, 'm')
        for k, a, t in (('pos.f32', pos, np.float32), ('nrm.f32', nrm, np.float32), ('uv.f32', uv, np.float32), ('idx.u32', idx, np.uint32)):
            np.ascontiguousarray(a, t).tofile(f'{pre}_{k}')
        r = subprocess.run([NODE, os.path.join(HERE, 'frames.mjs'), pre], capture_output=True, text=True)
        if r.returncode != 0: raise RuntimeError(f'frames.mjs failed ({r.returncode}): {r.stderr.strip()[-600:]}')
        f = np.fromfile(f'{pre}_frame.f32', np.float32).reshape(-1, 9).astype(np.float64)
    if len(f) != len(pos): raise RuntimeError(f'frames.mjs returned {len(f)} frames for {len(pos)} vertices')
    return f[:, 0:3], f[:, 3:6]
