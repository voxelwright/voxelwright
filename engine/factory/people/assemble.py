"""The parts of a person -> one GLB on the game's rig, ready for engine/sf/character-dress.mjs (#2498).

    python assemble.py PERSON.json PARTS_DIR OUT.glb [SLOT=NAME ...]

`wears` in PERSON.json lists the parts, from the skin out. SLOT=NAME puts another part in a slot for this build ("top=tee"), or
leaves the slot empty ("top="). Each part keeps its own maps and its own triangles, and each primitive of the GLB says which slot it
fills, so a garment is changed without touching the rest.

The skeleton is the rig's own 34 joints by name, then a joint for every finger bone at its true knuckle, which names the rig joint
whose turn it takes. Metres, Y up, facing +Z, standing in the rig's rest pose.
"""
import json
import struct
import sys
import numpy as np
from scipy.spatial import cKDTree
from mesh import Body, Caster, compact, neighbours, open_sky, person, pieces, smooth, split, step, tangents, unit

SLOTS = ('head', 'body', 'hair', 'under', 'top', 'bottom', 'shoes')
OPEN = ('under', 'top')  # one sheet of cloth, seen from inside at the neck and the hem; knit edges have a lining of their own
MAPS = ('base', 'normal', 'orm')


def four(w):
    """The four strongest joints of each vertex, summing to one."""
    i = np.argsort(-w, 1)[:, :4]
    x = np.take_along_axis(np.maximum(w, 0), i, 1)
    x[x < .004] = 0
    x /= x.sum(1, keepdims=True)
    i[x == 0] = 0
    return i.astype(np.uint16), x.astype(np.float32)


def load(folder, name):
    p = {k: d for k, d in np.load(f'{folder}/{name}.npz').items()}
    p['name'], p['slot'], p['maps'] = name, str(p['slot']), str(p.get('maps', name))
    if p['slot'] not in SLOTS:
        raise SystemExit(f"{name} fills \"{p['slot']}\", which is none of: {', '.join(SLOTS)}")
    return p


def other(p, body):
    """The same part on the other side."""
    turn = [body.ix[n.replace('Left', '@').replace('Right', 'Left').replace('@', 'Right')] for n in body.names]
    return dict(p, v=p['v'] * [-1, 1, 1], n=p['n'] * [-1, 1, 1], f=p['f'][:, ::-1], uv=p['uv'][:, ::-1], w=p['w'][:, turn])


def tucked(p, layer, body, room=.005):
    """Moves a part under the one worn over it, wherever the two scans ran through each other, and lets it go with that one from there on."""
    skin = cKDTree(body.v[body.used])
    out = ((layer['v'] - body.v[body.used][skin.query(layer['v'])[1]]) * layer['n']).sum(1) > 0  # its outside, not its lining
    q, n = layer['v'][out], layer['n'][out]
    tree, v = cKDTree(q), p['v'].copy()
    for _ in range(6):
        d, i = tree.query(v, k=6)
        w = 1 / np.maximum(d, 1e-4) ** 2
        w /= w.sum(1, keepdims=True)
        m = unit((n[i] * w[..., None]).sum(1))
        over = ((v - (q[i] * w[..., None]).sum(1)) * m).sum(1) + room
        v = v - smooth(m * np.where((over > 0) & (d[:, 0] < .06), over, 0)[:, None], p['f'], 2)
    # Cloth under cloth does not slide: with weights of its own it comes through as soon as an arm is raised.
    share = smooth(1 - step(d[:, :1], .02, .06), p['f'], 2)
    return dict(p, v=v, w=p['w'] * (1 - share) + (layer['w'][out][i] * w[..., None]).sum(1) * share)


def unseen(p, worn):
    """Leaves out what the layers above cover, but for a margin that shows when they move."""
    v, f = p['v'], p['f']
    n = np.cross(v[f[:, 1]] - v[f[:, 0]], v[f[:, 2]] - v[f[:, 0]])
    on = np.zeros(len(v))
    # Nobody looks up into a hem from the ground.
    seen = open_sky(v[f].mean(1), unit(n), [Caster(v, f), *worn], rays=300, lift=1.5e-3, above=-.3) > .006
    on[f[seen]] = 1
    A = neighbours(f, len(v))
    for _ in range(3):
        on = ((A @ on + on) > 0).astype(float)
    k = np.nonzero((on[f] > 0).all(1))[0]
    # A scrap that shows at a hem is where two scans ran through each other, not a shirt that hangs out.
    if p['slot'] == 'under':
        one = pieces(f[k], len(v))
        k = k[np.bincount(one, np.linalg.norm(n[k], axis=1) / 2 * seen[k])[one] > .006]
    f, uv, made = f[k], p['uv'][k], p['made'][k]
    v, f, nn, w = compact(v, f, p['n'], p['w'])
    return dict(p, v=v, f=f, uv=uv, made=made, n=nn, w=w)


class Glb:
    def __init__(self):
        self.bins, self.size, self.views, self.accessors = [], 0, [], []

    def raw(self, b, **more):
        self.views.append(dict(buffer=0, byteOffset=self.size, byteLength=len(b), **more))
        b += b'\0' * (-len(b) % 4)
        self.bins.append(b)
        self.size += len(b)
        return len(self.views) - 1

    def put(self, a, component, kind, bounds=False, **more):
        a = np.ascontiguousarray(a)
        x = dict(bufferView=self.raw(a.tobytes(), **more), componentType=component, count=len(a), type=kind)
        if bounds:
            x.update(min=[float(t) for t in a.min(0)], max=[float(t) for t in a.max(0)])
        self.accessors.append(x)
        return len(self.accessors) - 1

    def write(self, path, js):
        js.update(accessors=self.accessors, bufferViews=self.views, buffers=[dict(byteLength=self.size)])
        j = json.dumps(js).encode()
        j += b' ' * (-len(j) % 4)
        b = b''.join(self.bins)
        with open(path, 'wb') as o:
            o.write(struct.pack('<III', 0x46546C67, 2, 28 + len(j) + len(b)))
            o.write(struct.pack('<II', len(j), 0x4E4F534A) + j + struct.pack('<II', len(b), 0x004E4942) + b)
        return 28 + len(j) + len(b)


def up(a):
    """Z up to Y up."""
    return np.stack([a[:, 0], a[:, 2], -a[:, 1]], 1)


def skeleton(body):
    """Nodes and inverse binds of the rig's joints and of the fingers' own."""
    rig = body.rig
    world = {n: np.array(rig['rest'][n]) for n in body.joints}
    parent = {n: rig['parent'][n] for n in body.joints}
    follows = {}
    for n in body.extra:
        side = 'Left' if n.startswith('Left') else 'Right'
        finger, k = n[len(side) + 4:-1], int(n[-1])
        src = f"{side}Hand{'Thumb' if finger == 'Pollex' else 'Index'}{k}"
        bone = f"{side}Hand{ {'Fore': 'Index', 'Pollex': 'Thumb'}.get(finger, finger)}{k}"
        at, want = body.at[bone], unit(body.at[bone + '.tail'] - body.at[bone])
        # The source's axes, turned the short way so that Y runs down this bone: then its turn bends this one as it bends the source.
        m = world[src].copy()
        y = unit(m[:3, 1])
        ax = np.cross(y, want)
        s = np.linalg.norm(ax)
        ax = ax / max(s, 1e-9)
        K = np.array([[0, -ax[2], ax[1]], [ax[2], 0, -ax[0]], [-ax[1], ax[0], 0]])
        m[:3, :3] = (np.eye(3) + s * K + (1 - y @ want) * K @ K) @ m[:3, :3]
        m[:3, 3] = at
        world[n], follows[n] = m, src
        parent[n] = f'{side}Hand' if k == 1 else f'{side}HandThumb1' if finger == 'Pollex' and k == 2 else f'{n[:-1]}{k - 1}'
    G = np.array([[1, 0, 0, 0], [0, 0, 1, 0], [0, -1, 0, 0], [0, 0, 0, 1.0]])
    at = {n: G @ world[n] for n in body.names}
    nodes = []
    for n in body.names:
        m = at[n] if parent[n] is None else np.linalg.inv(at[parent[n]]) @ at[n]
        node = dict(name='mixamorig' + n, matrix=[float(x) for x in m.T.ravel()])
        kids = [body.ix[c] for c in body.names if parent[c] == n]
        if kids:
            node['children'] = kids
        if n in follows:
            node['extras'] = dict(follows='mixamorig' + follows[n], gain=1.0)
        nodes.append(node)
    roots = [body.ix[n] for n in body.names if parent[n] is None]
    return nodes, roots, np.array([np.linalg.inv(at[n]).T for n in body.names], np.float32).reshape(-1, 16)


def main(path, folder, out, *swaps):
    who = person(path)
    body = Body(who['body'])
    swaps = dict(s.split('=') for s in swaps)
    if set(swaps) - set(SLOTS):
        raise SystemExit(f"no such slot: {', '.join(set(swaps) - set(SLOTS))}; there are {', '.join(SLOTS)}")
    parts = []
    for name in who['wears']:
        p = load(folder, name)
        if p['slot'] not in swaps:
            parts.append(p)
    for slot, name in swaps.items():
        if name:
            p = load(folder, name)
            if p['slot'] != slot and not (p['slot'] == 'under' and slot == 'top'):
                raise SystemExit(f"{name} fills \"{p['slot']}\", not \"{slot}\"")
            parts.append(dict(p, slot=slot))
    parts = [q for p in parts for q in ([p, other(p, body)] if bool(p.get('mirror', False)) else [p])]
    # What lies over each slot, and so hides part of it.
    over = {'under': ('top', 'bottom'), 'head': ('under', 'top', 'hair')}
    for i, p in enumerate(parts):
        if p['slot'] in over and p['name'] not in ('eyes', 'lashes'):
            for q in parts if p['slot'] == 'under' else []:
                if q['slot'] in over['under']:
                    p = tucked(p, q, body)
                    parts[i] = p
            worn = [Caster(q['v'], q['f']) for q in parts if q['slot'] in over[p['slot']]]
            if worn:
                parts[i] = unseen(p, worn)
    g, prims, mats, sets, total = Glb(), [], [], [], 0
    for p in parts:
        if p['maps'] not in sets:
            sets.append(p['maps'])
        V, F, U, src = split(p['v'], p['f'], p['uv'])
        area = np.linalg.norm(np.cross(V[F[:, 1]] - V[F[:, 0]], V[F[:, 2]] - V[F[:, 0]]), axis=1)
        whole = area > 1e-10
        N = unit(p['n'][src])
        if 'flow' in p:  # hair: the shader finds the strand across the tangent
            T = np.c_[unit(np.cross(p['flow'][src], N)), np.ones(len(V))]
        else:
            T = tangents(V, F, U, N)
        J, W = four(p['w'][src])
        A = dict(POSITION=g.put(up(V).astype(np.float32), 5126, 'VEC3', True, target=34962), NORMAL=g.put(up(N).astype(np.float32), 5126, 'VEC3', target=34962),
                 TANGENT=g.put(np.c_[up(T[:, :3]), T[:, 3]].astype(np.float32), 5126, 'VEC4', target=34962),
                 TEXCOORD_0=g.put(np.c_[U[:, 0], 1 - U[:, 1]].astype(np.float32), 5126, 'VEC2', target=34962),
                 JOINTS_0=g.put(J, 5123, 'VEC4', target=34962), WEIGHTS_0=g.put(W, 5126, 'VEC4', target=34962))
        for s in dict.fromkeys(p['made'].tolist()):
            t = F[(p['made'] == s) & whole]
            if not len(t):
                continue
            name = f"{p['maps']}:{s}"
            if name not in [m['name'] for m in mats]:
                b = sets.index(p['maps']) * 3
                cut = bool(p.get('cut', False))
                mats.append(dict(name=name, pbrMetallicRoughness=dict(baseColorTexture=dict(index=b), metallicRoughnessTexture=dict(index=b + 2)),
                                 normalTexture=dict(index=b + 1), occlusionTexture=dict(index=b + 2), doubleSided=cut or (p['slot'] in OPEN and s != 'rib'), **(dict(alphaMode='MASK', alphaCutoff=.5) if cut else {})))
            prims.append(dict(attributes=A, indices=g.put(t.astype(np.uint32).ravel(), 5125, 'SCALAR', target=34963), material=[m['name'] for m in mats].index(name),
                              extras=dict(slot=p['slot'], part=p['name'])))
            total += len(t)
        print(f"{p['slot']:7} {p['name']:9} {len(F):6} triangles, {len(V):6} vertices, {', '.join(dict.fromkeys(p['made'].tolist()))}")
    images = []
    for s in sets:
        for k in MAPS:
            images.append(dict(name=f'{s}_{k}', bufferView=g.raw(open(f'{folder}/{s}_{k}.png', 'rb').read()), mimeType='image/png'))
    nodes, roots, ibm = skeleton(body)
    ibm = g.put(ibm, 5126, 'MAT4')
    name = who['name']
    size = g.write(out, dict(asset=dict(version='2.0', generator='voxelwright people'), scene=0, scenes=[dict(nodes=roots + [len(nodes)])],
                             nodes=nodes + [dict(name=name, mesh=0, skin=0)], meshes=[dict(name=name, primitives=prims)],
                             skins=[dict(joints=list(range(len(nodes))), inverseBindMatrices=ibm)], materials=mats,
                             textures=[dict(source=i) for i in range(len(images))], images=images))
    print(f'{total} triangles, {len(nodes)} joints, {len(sets)} sets of maps, {size / 1e6:.1f} MB')


if __name__ == '__main__':
    main(*sys.argv[1:])
