# Join parallel normal and mask bakes. Both read the same outside geometry and UVs.
import sys, os
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from glbw import attach_mask

normal, png, out, *cache = sys.argv[1:]
positions = None
if cache:
    import numpy as np
    import projection
    import glbio
    part = glbio.read(normal, want_image=False)
    with np.load(cache[0], allow_pickle=False) as data:
        size = data['ids'].shape[0]
        if data['before'] != projection.shell_id(part, size):
            raise ValueError('lamp registration is stale')
        part['pos'] = positions = data['positions']
        if not np.isfinite(positions).all() or data['shell'] != projection.shell_id(part, size):
            raise ValueError('invalid recessed shell')
with open(png, 'rb') as f:
    attach_mask(normal, out, f.read(), positions=positions)
