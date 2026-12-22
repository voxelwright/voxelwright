"""Check actual K3 game sheets against measured exterior landmarks (NumPy only).

    python check_exterior.py suv_hi.glb suv_traffic.glb

The game GLBs are uncompressed, indexed, in metres, with translation-only
pivots in the closed pose. In this file X points forward, Y up and Z right.
"""
import json
from pathlib import Path
import struct
import sys

import numpy as np

# Measured scanlines of the rear elevation, in a 640 x 480 frame.
# Each pair is (row, distance to the centreline). Exclude mirrors and tyres.
OUTLINE = [
    (37, 155), (45, 162), (54, 168), (65, 173), (75, 177), (89, 181),
    (100, 186), (114, 193), (125, 198), (136, 202), (144, 207), (153, 210),
    (160, 217), (166, 226), (175, 232), (182, 234), (195, 239), (205, 245),
    (217, 249), (227, 251), (238, 251), (250, 252), (270, 252), (285, 252),
    (295, 252), (306, 251), (318, 249), (330, 248), (349, 245), (364, 241),
    (375, 237), (390, 231),
]


def exterior(path):
    raw = path.read_bytes()
    size = struct.unpack_from('<I', raw, 12)[0]
    gltf = json.loads(raw[20:20+size])

    def array(index):
        a = gltf['accessors'][index]
        view = gltf['bufferViews'][a['bufferView']]
        if 'byteStride' in view or 'sparse' in a:
            raise ValueError('Expected tightly packed K3 game geometry')
        dtype = {5126: '<f4', 5123: '<u2', 5125: '<u4'}[a['componentType']]
        offset = 28 + size + view.get('byteOffset', 0) + a.get('byteOffset', 0)
        count = a['count'] * {'VEC3': 3, 'SCALAR': 1}[a['type']]
        return np.frombuffer(raw, dtype, count, offset).reshape(-1, 3)

    meshes = {}

    def visit(i, origin):
        node = gltf['nodes'][i]
        name = node['name']
        if name in ('Wheels', 'Interior') or name.startswith('Cabin.'):
            return
        if any(k in node for k in ('rotation', 'scale', 'matrix')):
            raise ValueError(f'Unexpected transform on {name}')
        origin = origin + node.get('translation', [0, 0, 0])
        if 'mesh' in node:
            for p in gltf['meshes'][node['mesh']]['primitives']:
                attributes = p['attributes']
                v = array(attributes['POSITION']) + origin
                n = array(attributes['NORMAL'])
                meshes.setdefault(name, []).append(np.column_stack((v, n))[array(p['indices'])])
        for child in node.get('children', []):
            visit(child, origin)

    for root in gltf['scenes'][gltf.get('scene', 0)]['nodes']:
        visit(root, np.zeros(3))
    return {name: np.concatenate(parts) for name, parts in meshes.items()}


def project(p):
    # Fixed perspective calibrated once on axle centres, fin and mirror tips.
    x, y, z = np.moveaxis(p[..., :3], -1, 0)
    depth, height = x+13.0792953, y-1.1438294
    c, s = np.cos(-.02628213), np.sin(-.02628213)
    scale = 3105.214 / (depth*c + height*s)
    return np.stack((scale*z, 240 - scale*(height*c-depth*s)), axis=-1)


def cuts(triangles, rows):
    # Intersect edges so a long triangle cannot hide between sample rows.
    a = triangles.reshape(-1, 2)
    b = np.roll(triangles, -1, axis=1).reshape(-1, 2)
    for y in rows:
        hit = (a[:, 1] <= y) != (b[:, 1] <= y)
        start = a[hit]
        dx, dy = (b[hit]-start).T
        yield start[:, 0] + (y-start[:, 1])*dx/dy


def section(mesh, axis, side, height, across):
    """Sample depth and interpolated normal of the outermost surface."""
    lo, hi = mesh[:, :, 1].min(1), mesh[:, :, 1].max(1)
    face = mesh[(lo <= height) & (hi >= height)]
    a, b, c = face.transpose(1, 0, 2)
    other = 2-axis
    u, v = b-a, c-a
    det = u[:, other]*v[:, 1] - v[:, other]*u[:, 1]
    result = []
    for w in across:
        dw, dh = w-a[:, other], height-a[:, 1]
        with np.errstate(invalid='ignore', divide='ignore'):
            r = (dw*v[:, 1]-dh*v[:, other])/det
            t = (dh*u[:, other]-dw*u[:, 1])/det
            valid = (r >= -1e-7) & (t >= -1e-7) & (r+t <= 1.0000001)
        if not valid.any():
            raise ValueError(f'Missing surface at height {height}, station {w}')
        p = a[valid] + r[valid, None]*u[valid] + t[valid, None]*v[valid]
        result.append(p[(side*p[:, axis]).argmax()])
    return np.array(result).T


def reflector_clearance(meshes, suffix):
    """Distance from each flute's rear tip to the side marker at that height."""
    name = 'Tail lamp • side marker'+suffix
    marker = meshes[name] if name in meshes else meshes['Light_marker_'+name]
    clearances = []
    for name, mesh in meshes.items():
        if name.startswith('Tail lamp • outer striation'+suffix):
            vertices = mesh.reshape(-1, 6)
            x, y = vertices[vertices[:, 0].argmin(), :2]
            edge = next(cuts(marker[:, :, :2], [y]))
            if edge.size:
                clearances.append(x-edge.max())
    if len(clearances) != 4:
        raise ValueError(f'Expected four flutes beside the reflector{suffix}')
    return min(clearances)*1000


def filler_gaps(meshes):
    # The game raises the wheel arches for suspension travel. Both edges
    # of the filler flap must follow the same adjustment as the quarter.
    stations = np.linspace(-1.67, -1.51, 9)
    flap = cuts(meshes['Fuel flap.R'][:, :, [1, 0]], stations)
    quarter = cuts(meshes['Roof frame & quarter panel.R'][:, :, [1, 0]], stations)
    for f, q in zip(flap, quarter):
        yield (f.min()-q[q < 1.04].max())*1000
        yield (q[q > 1.04].min()-f.max())*1000


def check(path):
    meshes = exterior(path)
    shell = np.concatenate([m for k, m in meshes.items() if not k.startswith('Mirror')])
    rear = project(shell[(shell[:, :, 0].min(1) < 0) & (np.abs(shell[:, :, 2]).max(1) > .49)])
    rows, widths = np.array(OUTLINE).T
    samples = list(cuts(rear, rows))
    errors = []

    def limit(label, value, maximum):
        print(f'{label:36s} {value:6.2f} <= {maximum}')
        if not value <= maximum:
            errors.append(label)

    for suffix, sign in [('.L', -1), ('.R', 1)]:
        diff = abs(np.array([max(sign*x) for x in samples])-widths)
        limit('Mean silhouette error (px)'+suffix, diff.mean(), 3)
        limit('Peak silhouette error (px)'+suffix, diff.max(), 7.5)
        lamp = meshes['Tail lamp • outer • cover'+suffix]
        hook = meshes['Light_tail_Tail lamp • hook • surround'+suffix]
        # Measure the glass under the actual outboard light guide. A light
        # that has moved round the corner must still be sampled at its tip.
        stations = (sign*hook[:, :, 2]).max() - np.arange(.055, 0, -.01)
        x = section(lamp, 0, -1, 1.02, sign*stations)[0]
        turn = np.degrees(np.arctan(abs(np.diff(x))/.01))
        limit('Lamp turn from rear (deg)'+suffix, turn.max(), 20)
        edge = np.array([max(sign*x) for x in cuts(project(hook), range(182, 202, 2))])
        limit('Lamp upright error (px)'+suffix, abs(edge-227).max(), 4)
        limit('Reflector overlap incl. 5 mm gap'+suffix, max(0, 5-reflector_clearance(meshes, suffix)), 0)
        # Measure the start of the cap along X relative to the tilted mirror
        # plane. The black rolled rim extends 12.4 mm past that plane.
        cap = meshes['Mirror • ice cap'+suffix]
        x, y, z = np.moveaxis(cap[:, :, :3], -1, 0)
        reveal = (x+.283*(sign*z-.949)+.037*(y-1.18)-.473).min()*1000 - 12.4
        limit('Mirror seam error (mm)'+suffix, abs(reveal-1), .8)
        wing = meshes['Front wing'+suffix]
        _, _, _, nx, _, nz = section(wing, 2, sign, 1.09, np.linspace(.825, .965, 15))
        yaw = np.degrees(np.arctan2(nx, sign*nz))
        limit('Front wing kink (deg/10 mm)'+suffix, abs(np.diff(yaw)).max(), 3)
        nose = meshes['Nose • sculpted fascia']
        depth = [section(nose, 0, 1, h, [sign*.598])[0, 0] for h in np.linspace(.54, .67, 14)]
        limit('Front apron step (mm/10 mm)'+suffix, abs(np.diff(depth)).max()*1000, 9)
        bumper = meshes['Rear bumper • colour apron']
        _, _, _, nx, _, nz = section(bumper, 2, sign, .745, np.linspace(-1.89, -2.17, 15))
        yaw = np.degrees(np.arctan2(-nx, sign*nz))
        limit('Rear haunch reversal (deg)'+suffix, max(0, -np.diff(yaw).min()), 2.5)

    limit('Filler seam error (mm)', abs(np.array(list(filler_gaps(meshes)))-5).max(), 2)
    plate = project(meshes['Liftgate • license back']).reshape(-1, 2)
    limit('Plate centre error (px)', abs(np.mean([min(plate[:, 1]), max(plate[:, 1])])-209), 5)
    # Leave at most 7 mm on either side of the standard SF plate.
    pad = meshes['Liftgate • license back']
    limit('Plate bed width error (mm)', abs(1000*np.ptp(pad[:, :, 2])-311.8), 7)
    gate = meshes['Liftgate • aluminium skin']
    _, _, _, nx, ny, nz = section(gate, 0, -1, 1.152, np.linspace(-.28, .28, 57))
    tilt = np.degrees(np.arctan2(ny, np.hypot(nx, nz)))
    limit('Hatch crease ripple (deg)', np.ptp(tilt), 2)
    if errors:
        raise ValueError(f'{path.name} failed {errors}')


if __name__ == '__main__':
    if len(sys.argv) == 1:
        sys.exit('Pass one or more K3 game GLBs (L0/L1)')
    for arg in sys.argv[1:]:
        print(Path(arg).name)
        check(Path(arg))
