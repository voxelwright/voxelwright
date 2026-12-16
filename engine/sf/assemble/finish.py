"""Join the parallel uncut builds. The cabin and emblem append their own parts
without changing the outside's UVs. Encode its normal map once, with the final
glass mask present. This step never accepts the temporary flat normal slot.
"""
import io
import json
import os
import sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import numpy as np
from PIL import Image
import badge
import glassfit
import glbw
import png16


def finish(report, raw, dst, src):
    with open(report) as f:
        part = json.load(f)['parts']['outside']
    J, B, mesh, views = badge.read_outside(src)
    tex = np.load(raw, allow_pickle=False, mmap_mode='c')
    w, h = part['texture_px']
    if not part['texels'] or tex.dtype != np.uint16 or tex.shape != (h, w, 3):
        raise ValueError('finish: outside has no valid normal bake')
    if views['normal'] is None or views['mask'] is None:
        raise ValueError('finish: missing outside normal or mask')
    with Image.open(io.BytesIO(badge.view_bytes(J, B, views['mask']))) as mask:
        glass = np.asarray(mask.getchannel('R'))
    surfaces = []
    count = glassfit.fit(mesh, glass, tex, float(os.environ['CAR_MM']), surfaces)
    outside = next(n for n in J['nodes'] if n.get('name') == 'outside')
    outside.setdefault('extras', {})['glassSurfaces'] = surfaces
    data = png16.write(tex)
    glbw.save(dst, J, B, {views['normal']: data})
    print(f"outside: {part['texels']} baked texels, {count} fitted glass normals, {len(data)} bytes")


if __name__ == '__main__':
    finish(*sys.argv[1:])
