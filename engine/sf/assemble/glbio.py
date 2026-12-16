# Minimal GLB reader: first/largest primitive's positions, normals, uvs, indices, and its base-colour image (decoded);
# want_normal also decodes its normal texture (`nimg`, None when the material has none).
import json, struct, io
import numpy as np
from PIL import Image
Image.MAX_IMAGE_PIXELS = None
CT = {5120: np.int8, 5121: np.uint8, 5122: np.int16, 5123: np.uint16, 5125: np.uint32, 5126: np.float32}
NC = {'SCALAR': 1, 'VEC2': 2, 'VEC3': 3, 'VEC4': 4}

def read(path, want_image=True, want_normal=False, *, compact=False, image_pool=None):
    b = open(path, 'rb').read(); off = 12; J = B = None
    while off < len(b):
        ln, ty = struct.unpack_from('<II', b, off)
        if ty == 0x4E4F534A: J = json.loads(b[off + 8:off + 8 + ln])
        elif ty == 0x004E4942: B = memoryview(b)[off + 8:off + 8 + ln]
        off += 8 + ln
    def acc(i):
        a = J['accessors'][i]; v = J['bufferViews'][a['bufferView']]
        o = v.get('byteOffset', 0) + a.get('byteOffset', 0); n = NC[a['type']]; dt = np.dtype(CT[a['componentType']])
        stride = v.get('byteStride', 0)
        if stride and stride != n * dt.itemsize:
            raw = np.frombuffer(B, np.uint8, count=stride * a['count'], offset=o).reshape(a['count'], stride)[:, :n * dt.itemsize]
            return np.ascontiguousarray(raw).view(dt).reshape(a['count'], n)
        return np.frombuffer(B, dt, count=a['count'] * n, offset=o).reshape(a['count'], n)
    prims = [p for m in J['meshes'] for p in m['primitives']]
    p = max(prims, key=lambda p: J['accessors'][p['attributes']['POSITION']]['count'])
    def attr(name):
        return acc(p['attributes'][name]).astype(np.float32 if compact else np.float64, copy=not compact)
    out = {'pos': attr('POSITION'), 'idx': acc(p['indices']).reshape(-1, 3).astype(np.uint32 if compact else np.int64, copy=not compact)}
    # A committed scene can serve both transfers only when the standalone
    # normal baker would read precisely this primitive in the same frame.
    out['single_local'] = len(prims) == 1 and len(J.get('nodes', [])) == 1 and not any(
        k in J['nodes'][0] for k in ('matrix', 'scale', 'rotation', 'translation'))
    if 'NORMAL' in p['attributes']: out['nrm'] = attr('NORMAL')
    if 'TEXCOORD_0' in p['attributes']: out['uv'] = attr('TEXCOORD_0')
    if want_image:
        mat = J['materials'][p.get('material', 0)]
        t = mat['pbrMetallicRoughness']['baseColorTexture']['index']; im = J['images'][J['textures'][t]['source']]
        v = J['bufferViews'][im['bufferView']]; o = v.get('byteOffset', 0)
        def decode(data):
            return np.asarray(Image.open(io.BytesIO(data)).convert('RGB'))
        data = B[o:o + v['byteLength']]
        out['img'] = image_pool.submit(decode, data) if image_pool is not None else decode(data)
    if want_normal:   # the material's normal texture (RGB), or None when it has none
        nt = J['materials'][p.get('material', 0)].get('normalTexture')
        out['nimg'] = None
        if nt is not None:
            im = J['images'][J['textures'][nt['index']]['source']]; v = J['bufferViews'][im['bufferView']]; o = v.get('byteOffset', 0)
            out['nimg'] = np.asarray(Image.open(io.BytesIO(B[o:o + v['byteLength']])).convert('RGB'))
    return out
