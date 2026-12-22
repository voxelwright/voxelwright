"""Re-form the approved Marconi 3 game meshes. Run via tiers.mjs."""
import json
import sys
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent))
from surfaces import alloy, body, reshape, unit, reflections
from brightwork import marks, finishes
from fenders import Fenders, roll_edges, support_rows


def to_car(v):
    return v[:, [0, 2, 1]] * [1, -1, 1]


def to_gltf(v):
    return v[:, [0, 2, 1]] * [1, 1, -1]


def refine(path, level):
    document = json.loads(path.with_suffix('.json').read_text())
    if any(m['name'].startswith('Exterior.Inlay.') for m in document['materials']):
        raise ValueError('Already pressed. Start from the original tiers')
    data = bytearray(path.with_suffix('.bin').read_bytes())
    nodes = document['nodes']
    parents = {c: n for n in nodes for c in n.get('children', [])}

    updates = {}

    def read(idx):
        if idx in updates:
            return updates[idx]
        a = document['accessors'][idx]
        v = document['bufferViews'][a['bufferView']]
        assert not v.get('byteStride') and not a.get('sparse')
        dtype = {5126: '<f4', 5123: '<u2', 5125: '<u4'}[a['componentType']]
        offset = v.get('byteOffset', 0) + a.get('byteOffset', 0)
        width = {'SCALAR': 1, 'VEC2': 2, 'VEC3': 3, 'VEC4': 4}[a['type']]
        return np.frombuffer(data, dtype, a['count'] * width, offset).reshape(-1, width if width > 1 else 3)

    def store(idx, array):
        indices = document['accessors'][idx]['type'] == 'SCALAR'
        updates[idx] = array.astype('<u4' if indices else '<f4')

    def encode(idx, v):
        a = document['accessors'][idx]
        view = document['bufferViews'][a['bufferView']]
        indices = a['type'] == 'SCALAR'
        if not indices:
            a.update(min=v.min(0).tolist(), max=v.max(0).tolist())
        elif 'min' in a:
            a.update(min=[int(v.min())], max=[int(v.max())])
        a.update(count=int(v.size if indices else len(v)), componentType=5125 if indices else 5126, byteOffset=0)
        view.update(byteOffset=len(data)+len(extra), byteLength=v.nbytes)
        extra.extend(v.tobytes())

    def replace(prim, p, n, f):
        store(prim['attributes']['POSITION'], to_gltf(p))
        store(prim['attributes']['NORMAL'], to_gltf(n))
        store(prim['indices'], f)

    def primitives(name):
        node = next(n for n in nodes if n['name'] == name)
        return document['meshes'][node['mesh']]['primitives']

    def reface(prim, p, n, threshold):
        # Long, thin return triangles can tip at the crease when their ends
        # move different amounts. Split only those corners, keeping UV seams.
        f = read(prim['indices']).astype(np.int32)
        a, b, c = p[f].transpose(1, 0, 2)
        cross = np.cross(b-a, c-a)
        keep = np.linalg.norm(cross, axis=1) >= 2.e-12
        fn = unit(cross[keep])
        f = f[keep]
        alignment = (fn[:, None]*n[f]).sum(-1)
        flip = alignment.sum(1) < 0
        f[flip] = f[flip, ::-1]
        fn[flip] *= -1
        alignment[flip] = -alignment[flip, ::-1]
        face, corner = np.nonzero(alignment < threshold)
        if not len(face) and not flip.any() and keep.all():
            return
        idx = f[face, corner]
        f[face, corner] = len(p) + np.arange(len(idx))
        for attr, key in prim['attributes'].items():
            src = read(key)
            ext = fn[face] if attr == 'NORMAL' else src[idx]
            store(key, np.vstack([src, ext]))
        store(prim['indices'], f)

    # Reuse the instance meshes at the opposite hubs. Only the door meshes
    # are stored relative to a displaced parent.
    seen, panels, affected, shell = set(), [], [], []
    for i, node in enumerate(nodes):
        if 'mesh' not in node or node['mesh'] in seen:
            continue
        seen.add(node['mesh'])
        name = node['name']
        if name in ('Exterior.Crest', 'Exterior.Script'):
            continue
        wheel = name.startswith('Wheels.')
        cabin = name.startswith('Interior.')
        shift = np.zeros(3) if wheel else parents[i].get('translation', [0, 0, 0])
        for prim in document['meshes'][node['mesh']]['primitives']:
            attrs = prim['attributes']
            pos, normal = read(attrs['POSITION']), read(attrs['NORMAL'])
            q, n = to_car(pos + shift), to_car(normal)
            enamel = document['materials'][prim['material']]['name'] == 'Exterior.Paint'
            if level < 4 and name == 'Exterior.Finish' and enamel:
                assert set(attrs) == {'POSITION', 'NORMAL'}
                q, n, f = roll_edges(q, n, read(prim['indices']).astype(np.int32), level)
                q, n, f = support_rows(q, n, f, level)
                replace(prim, q, n, f)
                pos, normal = read(attrs['POSITION']), read(attrs['NORMAL'])
            if cabin:
                mask = (q[:, 0] < -.25) & (q[:, 2] > .96)
                if not mask.any():
                    continue
                q[mask], n[mask] = reshape(q[mask], n[mask], body)
            else:
                q, n = reshape(q, n, alloy if wheel else body)
            pos[:] = to_gltf(q) - shift
            normal[:] = to_gltf(n)
            if not (wheel or cabin):
                shell.append((prim, q, pos, normal, shift, enamel))
            if enamel:
                panels.append((q, normal))
                if name == 'Exterior.Finish':
                    paint, triangles = q, read(prim['indices'])
            a = document['accessors'][attrs['POSITION']]
            a.update(min=pos.min(0).tolist(), max=pos.max(0).tolist())
            affected.append((prim, pos, normal, .02 if wheel or cabin else .515))

    fenders = Fenders([(q, read(p['indices'])) for p, q, _, _, _, enamel in shell if enamel])
    for prim, q, pos, normal, shift, enamel in shell:
        n = to_car(normal)
        fenders.fit(q, n, enamel)
        pos[:] = to_gltf(q) - shift
        normal[:] = to_gltf(n)
        a = document['accessors'][prim['attributes']['POSITION']]
        a.update(min=pos.min(0).tolist(), max=pos.max(0).tolist())

    if level < 3:
        points = np.vstack([q for q, _ in panels])
        normals = to_car(np.vstack([n for _, n in panels]))
        fair = to_gltf(reflections(points, normals))
        x, _, z = points.T
        dx = x-np.where(x>0,1.48475,-1.365)
        d = np.hypot(dx/np.where(x>0,.392,.391), np.maximum(z-np.where(x>0,.416,.411),0)/np.where(x>0,.351,.35))
        a = np.clip((d-1.125)/.09,0,1)[:,None]
        fair = unit(to_gltf(normals)*(1-a)+fair*a)
        start = 0
        for _, n in panels:
            n[:] = fair[start:start+len(n)]
            start += len(n)
    for prim, pos, normal, threshold in affected:
        reface(prim, pos.astype(float), normal, threshold)

    finish_ids = {}
    for name in ['Exterior.Crest', 'Exterior.Script']:
        if level == 4 and name == 'Exterior.Script':
            continue
        prims = primitives(name)
        for i, (finish, p, n, f) in enumerate(marks(paint, triangles, level, name == 'Exterior.Crest')):
            if finish not in finish_ids:
                colour, metal, roughness = finishes[finish]
                finish_ids[finish] = len(document['materials'])
                document['materials'].append(dict(name='Exterior.Inlay.'+finish, doubleSided=True,
                    extras=dict(vwRole='ordinary'), pbrMetallicRoughness=dict(
                        baseColorFactor=colour+[1.], metallicFactor=metal, roughnessFactor=roughness)))
            if i == len(prims):
                def new(kind):
                    idx = len(document['accessors'])
                    document['accessors'].append(dict(type=kind, bufferView=len(document['bufferViews'])))
                    document['bufferViews'].append(dict(buffer=0, target=34963 if kind == 'SCALAR' else 34962))
                    return idx
                prims.append(dict(attributes=dict(POSITION=new('VEC3'), NORMAL=new('VEC3')), indices=new('SCALAR')))
            prims[i]['material'] = finish_ids[finish]
            replace(prims[i], p, n, f)

    # Keep the refracting cover and the reflector bezel separate from the
    # emitters. Lighting the cover turns the whole headlamp into a white disc.
    if level < 3:
        beam = primitives('Light_head_Beam')
        for prim in list(beam):
            mat = document['materials'][prim['material']]
            if mat['name'] in ('Exterior.HeadLens', 'Exterior.Silver'):
                beam.remove(prim)
                primitives('Exterior.Optics').append(prim)
            elif mat['name'] == 'Exterior.MirrorChrome':
                # Only the row of projector cups emits. The same chrome on
                # mirrors and other trim must stay reflective.
                prim['material'] = len(document['materials'])
                document['materials'].append(dict(mat, name='Exterior.Projector',
                                                  emissiveFactor=[.098, .116, .142]))

    # Leave the calipers on the steered hub. Let the rotors spin separately
    # from the detachable wheel. Keep both rear door cards on their hinges.
    for index, node in enumerate(nodes):
        name = node['name']
        if name in ('Cabin.Door.RL', 'Cabin.Door.RR'):
            shell = next(d for d in nodes if d['name'] == 'Door_'+name[-2:])
            assert node['translation'] == shell['translation']
            node.setdefault('extras', {})['anim'] = 'DOOR_'+name[-2:]
        if node.get('extras', {}).get('role') == 'rotor':
            roll = parents[index]
            hub = next(n for n in nodes if n['name'] == 'Wheel_'+roll['name'][:2])
            assert roll['name'].endswith('_Roll') and 'translation' not in roll and 'rotation' not in roll
            roll['children'].remove(index)
            hub['children'].append(index)
            node['extras'].update(detachableWithWheel=False, spins=True)

    extra = bytearray()
    for idx, v in updates.items():
        encode(idx, v)
    path.with_suffix('.bin').write_bytes(data+extra)
    path.with_suffix('.json').write_text(json.dumps(document))


stage, *files = sys.argv[sys.argv.index('--')+1:]
for filename in files:
    refine(Path(stage)/filename, int(filename[1]))
