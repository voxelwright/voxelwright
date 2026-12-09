"""Cut labelled face classes out of a closed skin as their own pieces, and give each removed piece a smooth replacement.
Knows nothing about cars: a class id names a set of faces, a piece is one edge-connected set of them.
usage: python -I open_parts.py <body.glb> <labels.u8> <out.glb> --class glass=1 [--class head_lamp=2 ...] [--remove glass]
       [--mm-per-unit 4791] [--sliver-mm2 500] [--blend-mm 15] [--report out.json]
The first mesh node of <body.glb> is the skin the labels index (one byte a face, in index-buffer order); other mesh nodes
(wheels) are copied through. Removed classes leave the body and are written as <class>_<i> (original faces, UVs, textured
material), <class>_<i>_smooth (the same triangles moved onto a fitted bicubic height field, rim pinned) and <class>_slivers.
Classes not in --remove are only split and reported."""
import argparse, json, os, struct, sys, time
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import numpy as np
from scipy import sparse
from scipy.sparse.csgraph import connected_components
from scipy.spatial import cKDTree

T = {}


def tick(k, t):
    T[k] = round(T.get(k, 0) + time.time() - t, 2)
    return time.time()


def read_glb(path):
    raw = open(path, 'rb').read()
    n = struct.unpack_from('<I', raw, 12)[0]
    j = json.loads(raw[20:20 + n]); off = 20 + n
    blen = struct.unpack_from('<I', raw, off)[0]
    return j, memoryview(raw)[off + 8:off + 8 + blen]


CT = {5121: np.uint8, 5123: np.uint16, 5125: np.uint32, 5126: np.float32}
NC = {'SCALAR': 1, 'VEC2': 2, 'VEC3': 3, 'VEC4': 4}


def accessor(j, buf, i):
    a = j['accessors'][i]; bv = j['bufferViews'][a['bufferView']]
    o = bv.get('byteOffset', 0) + a.get('byteOffset', 0); k = NC[a['type']]
    x = np.frombuffer(buf, np.dtype(CT[a['componentType']]), a['count'] * k, o)
    return x.reshape(a['count'], k) if k > 1 else x


def mesh_nodes(j, buf):
    out = []
    for node in j['nodes']:
        if 'mesh' not in node:
            continue
        for p in j['meshes'][node['mesh']]['primitives']:
            at = p['attributes']
            out.append(dict(name=node.get('name', ''), pos=accessor(j, buf, at['POSITION']).astype(np.float32),
                            nor=accessor(j, buf, at['NORMAL']).astype(np.float32) if 'NORMAL' in at else None, uv=accessor(j, buf, at['TEXCOORD_0']).astype(np.float32) if 'TEXCOORD_0' in at else None,
                            tri=accessor(j, buf, p['indices']).astype(np.int64).reshape(-1, 3), material=p.get('material', 0)))
    return out


def weld(pos):
    _, inv = np.unique(pos.round(6), axis=0, return_inverse=True)
    return inv.reshape(-1)


def face_edges(t):
    """t: (F,3) welded ids -> (3F,2) sorted edges, and the face of each."""
    e = np.concatenate([t[:, [0, 1]], t[:, [1, 2]], t[:, [2, 0]]]); e.sort(1)
    return e, np.tile(np.arange(len(t)), 3)


def edge_keys(e, nv):
    return e[:, 0] * np.int64(nv) + e[:, 1]


def face_components(t, nv):
    """edge-connected components of faces t (welded ids)."""
    e, f = face_edges(t); k = edge_keys(e, nv)
    o = np.argsort(k, kind='stable'); k, f = k[o], f[o]
    s = k[1:] == k[:-1]
    a, b = f[:-1][s], f[1:][s]
    F = len(t)
    return connected_components(sparse.csr_matrix((np.ones(len(a), np.int8), (a, b)), shape=(F, F)), directed=False)


def boundary(t, nv, P):
    """open edges of faces t: their vertex pairs, grouped into loops (connected components of the boundary graph)."""
    e, _ = face_edges(t); k = edge_keys(e, nv)
    uk, cnt = np.unique(k, return_counts=True)
    be = np.stack([uk[cnt == 1] // nv, uk[cnt == 1] % nv], 1)
    if not len(be):
        return be, np.zeros(0, np.int64), 0
    vs, inv = np.unique(be.ravel(), return_inverse=True); inv = inv.reshape(-1, 2)
    n, lab = connected_components(sparse.csr_matrix((np.ones(len(be), np.int8), (inv[:, 0], inv[:, 1])), shape=(len(vs), len(vs))), directed=False)
    return be, lab[inv[:, 0]], n


def tri_area(P, t):
    return 0.5 * np.linalg.norm(np.cross(P[t[:, 1]] - P[t[:, 0]], P[t[:, 2]] - P[t[:, 0]]), axis=1)


def poly_terms(u, v):
    return np.stack([np.ones_like(u), u, v, u * u, u * v, v * v, u ** 3, u * u * v, u * v * v, v ** 3], 1)


def smooth_pane(pos, tri_w, wv_local, rim_mask, mmu, blend_mm):
    """pos: (n,3) pane vertex positions (unwelded); returns moved positions, fit residuals (mm, per welded vertex)."""
    c = pos.mean(0); X = pos - c
    _, _, Vt = np.linalg.svd(X[np.random.default_rng(0).choice(len(X), min(len(X), 50000), replace=False)], full_matrices=False)
    ax_u, ax_v, ax_n = Vt
    u, v, w = X @ ax_u, X @ ax_v, X @ ax_n
    sc = max(np.abs(u).max(), np.abs(v).max(), 1e-9)
    A = poly_terms(u / sc, v / sc)
    coef, *_ = np.linalg.lstsq(A, w, rcond=None)
    fit = A @ coef
    res_mm = np.abs(w - fit) * mmu
    # pin the rim, blend to the fit over blend_mm (Euclidean distance to the nearest rim vertex)
    rim = pos[rim_mask]
    d = cKDTree(rim).query(pos)[0] * mmu if len(rim) else np.full(len(pos), 1e9)
    s = np.clip(d / blend_mm, 0, 1); s = s * s * (3 - 2 * s)
    new = pos + ((fit - w) * s)[:, None] * ax_n[None, :]
    full = pos + (fit - w)[:, None] * ax_n[None, :]
    return new.astype(np.float32), res_mm, full


def vertex_normals(P, t):
    fn = np.cross(P[t[:, 1]] - P[t[:, 0]], P[t[:, 2]] - P[t[:, 0]])
    n = np.zeros_like(P)
    for k in range(3):
        np.add.at(n, t[:, k], fn)
    return (n / np.maximum(np.linalg.norm(n, axis=1, keepdims=True), 1e-20)).astype(np.float32)


class Writer:
    def __init__(self):
        self.chunks = []; self.off = 0; self.views = []; self.acc = []

    def view(self, data, target=None):
        data = bytes(data); pad = (-self.off) % 4
        if pad:
            self.chunks.append(b'\0' * pad); self.off += pad
        bv = dict(buffer=0, byteOffset=self.off, byteLength=len(data))
        if target:
            bv['target'] = target
        self.views.append(bv); self.chunks.append(data); self.off += len(data)
        return len(self.views) - 1

    def accessor(self, arr, typ, ctype, target, minmax=False):
        arr = np.ascontiguousarray(arr)
        a = dict(bufferView=self.view(arr.tobytes(), target), componentType=ctype, count=int(arr.shape[0]), type=typ)
        if minmax:
            a['min'] = arr.min(0).tolist(); a['max'] = arr.max(0).tolist()
        self.acc.append(a)
        return len(self.acc) - 1

    def mesh(self, P, N, UV, tri, material):
        used, inv = np.unique(tri.ravel(), return_inverse=True)
        idx = inv.reshape(-1).astype(np.uint32)
        at = dict(POSITION=self.accessor(P[used].astype(np.float32), 'VEC3', 5126, 34962, True),
                  NORMAL=self.accessor(N[used].astype(np.float32), 'VEC3', 5126, 34962),
                  TEXCOORD_0=self.accessor(UV[used].astype(np.float32), 'VEC2', 5126, 34962))
        return dict(primitives=[dict(attributes=at, indices=self.accessor(idx, 'SCALAR', 5125, 34963), material=material)])


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('body'); ap.add_argument('labels'); ap.add_argument('out')
    ap.add_argument('--class', dest='classes', action='append', default=[], help='name=id')
    ap.add_argument('--remove', action='append', default=[])
    ap.add_argument('--mm-per-unit', type=float, default=1000.0)
    ap.add_argument('--sliver-mm2', type=float, default=500.0, help='pieces smaller than this are slivers')
    ap.add_argument('--blend-mm', type=float, default=15.0)
    ap.add_argument('--max-median-mm', type=float, default=5.0)
    ap.add_argument('--report')
    a = ap.parse_args()
    classes = dict((s.split('=')[0], int(s.split('=')[1])) for s in a.classes)
    mmu = a.mm_per_unit
    t0 = time.time(); t = t0
    j, buf = read_glb(a.body)
    nodes = mesh_nodes(j, buf)
    body = nodes[0]; P, tri = body['pos'], body['tri']; F = len(tri)
    lab = np.fromfile(a.labels, np.uint8)
    if len(lab) != F:
        sys.exit(f'label count {len(lab)} != face count {F}')
    t = tick('load', t)
    w = weld(P); nv = int(w.max()) + 1; tw = w[tri]
    PW = np.zeros((nv, 3), np.float32); PW[w] = P
    area = tri_area(P, tri) * mmu ** 2
    cen = P[tri].mean(1)
    t = tick('weld', t)
    rep = dict(input=os.path.abspath(a.body), faces=F, mm_per_unit=mmu, classes={}, body={})
    _, _, nloop0 = boundary(tw, nv, PW)
    ncomp0, _ = face_components(tw, nv)
    rep['body']['before'] = dict(boundary_loops=int(nloop0), components=int(ncomp0))
    t = tick('body_before', t)
    removed = np.zeros(F, bool); pieces = {}
    for name, cid in classes.items():
        fi = np.nonzero(lab == cid)[0]
        if not len(fi):
            rep['classes'][name] = dict(faces=0); continue
        n, cc = face_components(tw[fi], nv)
        ar = np.bincount(cc, weights=area[fi], minlength=n)
        order = np.argsort(-ar)
        big = [k for k in order if ar[k] >= a.sliver_mm2]
        sl = [k for k in order if ar[k] < a.sliver_mm2]
        pieces[name] = dict(faces=fi, cc=cc, big=big, slivers=sl)
        slivers = [dict(area_mm2=round(float(ar[k]), 1), faces=int((cc == k).sum()),
                        at=[round(float(x), 4) for x in cen[fi[cc == k]].mean(0)]) for k in sl]
        rep['classes'][name] = dict(id=cid, faces=int(len(fi)), pieces=len(big), sliver_count=len(sl),
                                    sliver_area_mm2=round(float(ar[sl].sum()), 1), slivers=slivers, panes=[])
        if name in a.remove:
            removed[fi] = True
    t = tick('split', t)
    keep = ~removed
    be, bl, nloop = boundary(tw[keep], nv, PW)
    ncomp, bcc = face_components(tw[keep], nv)
    barea = np.bincount(bcc, weights=area[keep], minlength=ncomp)
    main_c = int(np.argmax(barea))
    kc = cen[keep]
    islands = [dict(area_mm2=round(float(barea[k]), 1), faces=int((bcc == k).sum()), at=[round(float(x), 4) for x in kc[bcc == k].mean(0)])
               for k in np.argsort(-barea) if k != main_c]
    # each body loop: length, and which removed piece shares its vertices
    loop_len = np.bincount(bl, weights=np.linalg.norm(PW[be[:, 0]] - PW[be[:, 1]], axis=1) * mmu, minlength=nloop) if nloop else np.zeros(0)
    vert_piece = np.full(nv, -1, np.int64); piece_names = []
    for name in a.remove:
        if name not in pieces:
            continue
        pc = pieces[name]
        for k in pc['big'] + pc['slivers']:
            pid = len(piece_names); piece_names.append(f'{name}_{pc["big"].index(k)}' if k in pc['big'] else f'{name}_sliver')
            vert_piece[np.unique(tw[pc['faces'][pc['cc'] == k]])] = pid
    loop_piece = np.full(nloop, -1, np.int64)
    if nloop:
        lp = vert_piece[be[:, 0]]; ok = lp >= 0
        loop_piece[bl[ok]] = lp[ok]
    loop_at = np.zeros((max(nloop, 1), 3)); 
    if nloop:
        for k in range(3):
            loop_at[:, k] = np.bincount(bl, weights=PW[be[:, 0], k], minlength=nloop) / np.maximum(np.bincount(bl, minlength=nloop), 1)
    rep['body'].update(boundary_loops=int(nloop), new_boundary_loops=int(nloop - nloop0), components=int(ncomp),
                       detached_islands=islands[:50], detached_island_count=len(islands) - (ncomp0 - 1),
                       loops=[dict(length_mm=round(float(loop_len[i]), 1), piece=piece_names[loop_piece[i]] if loop_piece[i] >= 0 else None,
                                   at=[round(float(x), 4) for x in loop_at[i]])
                              for i in np.argsort(-loop_len)][:60])
    t = tick('body_topology', t)
    # write
    W = Writer(); meshes = []; gnodes = []
    mat0 = json.loads(json.dumps(j['materials'][0])); mat0['name'] = 'body'; mat0['doubleSided'] = True
    painted = json.loads(json.dumps(mat0)); painted['name'] = 'glass_painted'
    tint = dict(name='glass_tint', doubleSided=True, alphaMode='BLEND',
                pbrMetallicRoughness=dict(baseColorFactor=[0.03, 0.045, 0.055, 0.8], metallicFactor=0.0, roughnessFactor=0.05))
    materials = [mat0, painted, tint]

    def add(name, m, extras=None):
        meshes.append(dict(name=name, **m)); nd = dict(name=name, mesh=len(meshes) - 1)
        if extras:
            nd['extras'] = extras
        gnodes.append(nd)

    add('body', W.mesh(P, body['nor'], body['uv'], tri[keep], 0))
    for nd in nodes[1:]:
        add(nd['name'], W.mesh(nd['pos'], nd['nor'], nd['uv'], nd['tri'], 0))
    t = tick('write_body', t)
    for name in a.remove:
        if name not in pieces:
            continue
        pc = pieces[name]; fi, cc = pc['faces'], pc['cc']
        for i, k in enumerate(pc['big']):
            f = fi[cc == k]; pt = tri[f]
            add(f'{name}_{i}', W.mesh(P, body['nor'], body['uv'], pt, 1), dict(source_faces=int(len(f))))
            # rim: welded vertices on the piece's open edges
            pe, _, nl = boundary(tw[f], nv, PW)
            rimw = np.zeros(nv, bool); rimw[pe.ravel()] = True
            used = np.unique(pt.ravel())
            new, res, full = smooth_pane(P[used].astype(np.float64), None, None, rimw[w[used]], mmu, a.blend_mm)
            med, mx = float(np.median(res)), float(res.max())
            good = med <= a.max_median_mm
            loc = np.full(len(P), -1, np.int64); loc[used] = np.arange(len(used)); lt = loc[pt]
            def fnrm(X):
                n_ = np.cross(X[lt[:, 1]] - X[lt[:, 0]], X[lt[:, 2]] - X[lt[:, 0]]); return n_ / np.maximum(np.linalg.norm(n_, axis=1, keepdims=True), 1e-30)
            tilt = np.degrees(np.arccos(np.clip(np.abs((fnrm(new.astype(np.float64)) * fnrm(full)).sum(1)), 0, 1)))
            info = dict(name=f'{name}_{i}', area_mm2=round(float(area[f].sum()), 1), faces=int(len(f)),
                        at=[round(float(x), 4) for x in cen[f].mean(0)],
                        boundary_loops=int(nl), loop_length_mm=round(float(np.linalg.norm(PW[pe[:, 0]] - PW[pe[:, 1]], axis=1).sum() * mmu), 1),
                        fit_median_mm=round(med, 2), fit_p95_mm=round(float(np.percentile(res, 95)), 2), fit_max_mm=round(mx, 2),
                        smooth_area_tilted_over_20deg_pct=round(100 * float(area[f][tilt > 20].sum() / area[f].sum()), 2),
                        smooth='fit' if good else 'kept original faces (fit median above limit)')
            P2 = P.copy(); P2[used] = new if good else P[used]
            N2 = body['nor'].copy(); remap = np.full(len(P), -1, np.int64); remap[used] = np.arange(len(used))
            N2[used] = vertex_normals(P2[used].astype(np.float64), remap[pt]) if good else body['nor'][used]
            add(f'{name}_{i}_smooth', W.mesh(P2, N2, body['uv'], pt, 2), dict(smooth_of=f'{name}_{i}', fit=info['smooth']))
            rep['classes'][name]['panes'].append(info)
        if pc['slivers']:
            f = fi[np.isin(cc, pc['slivers'])]
            add(f'{name}_slivers', W.mesh(P, body['nor'], body['uv'], tri[f], 1), dict(source_faces=int(len(f))))
    t = tick('panes_fit_write', t)
    # images: copy the original bytes
    images = []
    for im in j.get('images', []):
        bv = j['bufferViews'][im['bufferView']]; o = bv.get('byteOffset', 0)
        images.append(dict(name=im.get('name', ''), mimeType=im['mimeType'], bufferView=W.view(buf[o:o + bv['byteLength']])))
    gl = dict(asset=dict(version='2.0', generator='open_parts.py'), scene=0, scenes=[dict(nodes=list(range(len(gnodes))))],
              nodes=gnodes, meshes=meshes, materials=materials, accessors=W.acc, bufferViews=W.views,
              buffers=[dict(byteLength=W.off + ((-W.off) % 4))], images=images, textures=j.get('textures', []), samplers=j.get('samplers', []))
    js = json.dumps(gl, separators=(',', ':')).encode(); js += b' ' * ((-len(js)) % 4)
    bin_ = b''.join(W.chunks); bin_ += b'\0' * ((-len(bin_)) % 4)
    with open(a.out, 'wb') as fo:
        fo.write(struct.pack('<III', 0x46546C67, 2, 12 + 8 + len(js) + 8 + len(bin_)))
        fo.write(struct.pack('<II', len(js), 0x4E4F534A)); fo.write(js)
        fo.write(struct.pack('<II', len(bin_), 0x004E4942)); fo.write(bin_)
    t = tick('write_glb', t)
    T['total'] = round(time.time() - t0, 2)
    rep['seconds'] = T
    s = json.dumps(rep, indent=1)
    if a.report:
        open(a.report, 'w').write(s)
    print(s)


if __name__ == '__main__':
    main()
