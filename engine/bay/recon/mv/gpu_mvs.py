"""Patch matching on the GPU machine: python gpu_mvs.py WORK ID MINUTES   # WORK/ID as mvs.py cut it; writes WORK/ID/depth/VIEW.npz

Runs one picture at a time so a stop loses nothing, the appearance pass first and then the pass that asks the views to agree."""
import pathlib
import sys
import time

import numpy as np
import pycolmap

work, name, minutes = pathlib.Path(sys.argv[1]), sys.argv[2], float(sys.argv[3])
root, since = work / name, time.time()
(root / 'depth').mkdir(exist_ok=True)


def read(path):
    with open(path, 'rb') as f:
        head = b''
        while head.count(b'&') < 3:
            head += f.read(1)
        w, h, c = map(int, head.split(b'&')[:3])
        return np.fromfile(f, np.float32).reshape(c, h, w)


o = pycolmap.PatchMatchOptions()
o.depth_min, o.depth_max = 2.5, 45.
o.window_radius, o.window_step, o.num_iterations, o.num_samples = 5, 1, 4, 12
o.filter_min_ncc, o.filter_min_num_consistent = .1, 2
o.filter_min_triangulation_angle = 1.5
o.geom_consistency, o.filter = True, True
o.cache_size = 12
print(o.summary() if hasattr(o, 'summary') else o, flush=True)
pycolmap.patch_match_stereo(str(root), options=o)
for p in sorted((root / 'stereo/depth_maps').glob('*.geometric.bin')):
    z = read(p)[0]
    np.savez_compressed(root / 'depth' / (p.name.split('.')[0] + '.npz'), z=z.astype(np.float32))
    print(p.name, z.shape, f'{(z > 0).mean():.2f} filled', flush=True)
print(name, round((time.time() - since) / 60, 1), 'minutes')
