# Lamp gate (#961): does the game car carry a mask map whose head and tail lamps cover a real area on each side?
#   python -I lampgate.py <car.glb> <out lampgate.json>
# Reads the finished car.glb the way husk-pack.mjs does (the outside node's material, `extras.maskTexture` or an image named
# `outside_mask`), counts each triangle whose middle the mask calls head lamp (G) or tail lamp (B) by its area, and splits them by
# the side of the car (z of the outside's box centre). A car with no mask map, or a lamp with less than FLOOR_CM2 on a side, fails.
# FLOOR_CM2 = 250: with the key views the Rove measures 1081 to 1155 cm2 of head and tail lamp on a side and car 2 1007 to 1496,
# so 250 is a quarter of the smallest side measured. A lamp the key views barely reach (one the registration missed, or a car whose
# key views carry no lamps) falls under it; a mask with a speck of lamp does not pass. Reflectors and glass are reported, not gated.
import sys, os, io, json
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import numpy as np
from PIL import Image
import glbw

FLOOR_CM2 = 250.0
CT = {5121: np.uint8, 5123: np.uint16, 5125: np.uint32, 5126: np.float32}
NC = {'SCALAR': 1, 'VEC2': 2, 'VEC3': 3}


def read_outside_and_mask(path):
    """(pos, uv, idx, rgba or None) of the outside node."""
    J, B = glbw.load(path)
    def acc(i):
        a = J['accessors'][i]; v = J['bufferViews'][a['bufferView']]; o = v.get('byteOffset', 0) + a.get('byteOffset', 0)
        return np.frombuffer(B, CT[a['componentType']], count=a['count'] * NC[a['type']], offset=o).reshape(a['count'], NC[a['type']])
    node = next(n for n in J['nodes'] if n.get('name') == 'outside'); prim = J['meshes'][node['mesh']]['primitives'][0]
    mat = J['materials'][prim['material']]; info = (mat.get('extras') or {}).get('maskTexture'); img = None
    if info is not None: img = J['images'][J['textures'][info['index']]['source']]
    else: img = next((im for im in J.get('images', []) if im.get('name') == 'outside_mask'), None)
    rgba = None
    if img is not None:
        v = J['bufferViews'][img['bufferView']]; o = v.get('byteOffset', 0)
        rgba = np.asarray(Image.open(io.BytesIO(B[o:o + v['byteLength']])).convert('RGBA'))
    return acc(prim['attributes']['POSITION']).astype(np.float64), acc(prim['attributes']['TEXCOORD_0']).astype(np.float64), acc(prim['indices']).reshape(-1, 3).astype(np.int64), rgba


def lamp_areas(path):
    """{class: {side_a_cm2, side_b_cm2}} for glass, head, tail, reflector, or None when the car has no mask map. side_a is z < the box centre."""
    return measure_areas(*read_outside_and_mask(path))


def measure_areas(pos, uv, idx, rgba):
    if rgba is None: return None
    mm = float(os.environ['CAR_MM']) / np.ptp(pos[:, 0]); a, b, c = (pos[idx[:, i]] for i in range(3))
    area = 0.5 * np.linalg.norm(np.cross(b - a, c - a), axis=1) * mm * mm / 100.0
    mid = ((a + b + c) / 3 - (pos.min(0) + pos.max(0)) / 2)[:, 2]; mu = uv[idx].mean(1)
    px = np.clip(np.floor((mu[:, 0] % 1.0) * rgba.shape[1]).astype(int), 0, rgba.shape[1] - 1)
    py = np.clip(np.floor((mu[:, 1] % 1.0) * rgba.shape[0]).astype(int), 0, rgba.shape[0] - 1)
    t = rgba[py, px]; res = {}
    for name, ch in (('glass', 0), ('head', 1), ('tail', 2), ('reflector', 3)):
        on = t[:, ch] > 127
        res[name] = {'side_a_cm2': round(float(area[on & (mid < 0)].sum()), 1), 'side_b_cm2': round(float(area[on & (mid >= 0)].sum()), 1)}
    return res


def main():
    car, outp = sys.argv[1:3]; areas = lamp_areas(car)
    res = {'floor_cm2': FLOOR_CM2, 'mask_map': areas is not None, 'areas_cm2': areas}
    if areas is None: res['PASS'] = False; res['why'] = 'car.glb carries no mask map (outside material has no extras.maskTexture and no image outside_mask)'
    else:
        low = [f'{k} {s}' for k in ('head', 'tail') for s in ('side_a_cm2', 'side_b_cm2') if areas[k][s] < FLOOR_CM2]
        res['PASS'] = not low; res['why'] = 'head and tail lamps cover the floor on both sides' if not low else f'under {FLOOR_CM2} cm2: {", ".join(low)}'
    json.dump(res, open(outp, 'w'), indent=1); print(json.dumps(res))


if __name__ == '__main__': main()
