# GLB reader for the zebra check: every node's primitives (node transforms applied), normals, uvs, base-colour and
# normal-map images. No other dependencies than numpy and PIL.
import json, struct, io
import numpy as np
from PIL import Image
import os, sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import png16
Image.MAX_IMAGE_PIXELS = None
CT = {5120: np.int8, 5121: np.uint8, 5122: np.int16, 5123: np.uint16, 5125: np.uint32, 5126: np.float32}
NC = {'SCALAR': 1, 'VEC2': 2, 'VEC3': 3, 'VEC4': 4, 'MAT4': 16}

def _quat_mat(q):
    x, y, z, w = q
    return np.array([[1 - 2 * (y * y + z * z), 2 * (x * y - z * w), 2 * (x * z + y * w)],
                     [2 * (x * y + z * w), 1 - 2 * (x * x + z * z), 2 * (y * z - x * w)],
                     [2 * (x * z - y * w), 2 * (y * z + x * w), 1 - 2 * (x * x + y * y)]])

def read(path, images=True, *, normal_maps=True, colours=True, compact=False):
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
    imcache = {}
    def image(tex):
        if tex is None or not images: return None
        src = J['textures'][tex['index']]['source']
        if src not in imcache:
            v = J['bufferViews'][J['images'][src]['bufferView']]; o = v.get('byteOffset', 0)
            data = B[o:o + v['byteLength']]   # a 16-bit normal map (#976) keeps its 16 bits; Pillow would drop 8 of them
            imcache[src] = png16.read(data).astype(np.float32) / 65535.0 if png16.is16(data) else np.asarray(Image.open(io.BytesIO(data)).convert('RGB'), dtype=np.float32) / 255.0
        return imcache[src]
    parts = []
    for node in J['nodes']:
        if 'mesh' not in node: continue
        M = np.eye(3); t = np.zeros(3)
        if 'matrix' in node: m = np.array(node['matrix']).reshape(4, 4).T; M = m[:3, :3]; t = m[:3, 3]
        else:
            if 'scale' in node: M = M * np.array(node['scale'])[None, :]
            if 'rotation' in node: M = _quat_mat(node['rotation']) @ M
            if 'translation' in node: t = np.array(node['translation'])
        neg_det = np.linalg.det(M) < 0
        for p in J['meshes'][node['mesh']]['primitives']:
            at = p['attributes']; mat = J['materials'][p['material']] if 'material' in p else {}
            pos = acc(at['POSITION'])
            if not compact or not (np.array_equal(M, np.eye(3)) and np.all(t == 0)):
                pos = pos.astype(np.float64) @ M.T + t
            idx = acc(p['indices']).reshape(-1, 3).astype(np.uint32 if compact else np.int64, copy=not compact)
            if neg_det: idx = idx[:, [0, 2, 1]]
            part = {'name': node.get('name', ''), 'pos': pos, 'idx': idx}
            if 'NORMAL' in at:
                n = acc(at['NORMAL']).astype(np.float64) @ np.linalg.inv(M); part['nrm'] = n / np.linalg.norm(n, axis=1, keepdims=True).clip(1e-12)
            if 'TEXCOORD_0' in at: part['uv'] = acc(at['TEXCOORD_0']).astype(np.float32 if compact else np.float64, copy=not compact)
            if compact:
                for field in ('pos', 'nrm'):
                    if field in part: part[field] = part[field].astype(np.float32, copy=False)
            pbr = mat.get('pbrMetallicRoughness', {})
            part['col'] = image(pbr.get('baseColorTexture')) if colours else None; part['colf'] = np.array(pbr.get('baseColorFactor', [1, 1, 1, 1]))
            part['nmap'] = image(mat.get('normalTexture')) if normal_maps else None
            part['mask'] = image((mat.get('extras') or {}).get('maskTexture'))
            part['alpha_blend'] = mat.get('alphaMode') == 'BLEND'
            parts.append(part)
    return parts
