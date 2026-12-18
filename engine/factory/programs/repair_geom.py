#!/usr/bin/env python3
"""Topology repair for bare local-generated closed shell GLBs (#1970).

Runs under the assembler's Python venv (open3d, scipy, numpy; CPU only, ~3 s):
  1. Drop zero-area / degenerate triangles and duplicate faces (cancelling opposite windings).
  2. Drop edge-connected components unreachable by rays from outside.
  3. Split edges with >2 incident faces by pairing around the edge with 0.2 mm midpoint offsets.
  4. Fill 3-edge boundary holes.

Usage:
  python -I -B engine/factory/programs/repair_geom.py <in.glb> <out.glb> [--report <report.json>]
"""

import argparse
import json
import os
import struct
import time
from collections import defaultdict
from pathlib import Path

import numpy as np
import open3d as o3d
from scipy.sparse import coo_matrix
from scipy.sparse.csgraph import connected_components


def repair_glb(in_path: Path, out_path: Path, report_path: Path = None):
    t0 = time.monotonic()
    raw = in_path.read_bytes()
    n = struct.unpack('<I', raw[12:16])[0]
    j = json.loads(raw[20:20 + n])
    b = raw[28 + n:]

    def acc(i):
        a = j['accessors'][i]
        v = j['bufferViews'][a['bufferView']]
        dt = {5126: '<f4', 5125: '<u4', 5123: '<u2'}[a['componentType']]
        k = {'VEC3': 3, 'VEC2': 2, 'SCALAR': 1}[a['type']]
        return np.frombuffer(b, dt, a['count'] * k, v.get('byteOffset', 0) + a.get('byteOffset', 0)).reshape(a['count'], k)

    pr = j['meshes'][0]['primitives'][0]
    at = pr['attributes']
    _p = acc(at['POSITION']).astype('f4')
    V = [_p, np.tile(np.array([0, 1, 0], 'f4'), (len(_p), 1)), np.zeros((len(_p), 2), 'f4')]
    F = acc(pr['indices']).reshape(-1, 3).astype('i8')
    max_ext = float(np.ptp(V[0], axis=0).max())
    if max_ext <= 1e-9:
        raise ValueError(f'{in_path}: degenerate bounding box')
    mm = 4595.0 / max_ext
    stats = {'triangles_in': int(len(F))}

    def weld():
        _, inv = np.unique((V[0] + np.float32(0)).view('V12').ravel(), return_inverse=True)
        return inv.ravel()

    w = weld()

    # 1. Degenerate & duplicate faces
    W = w[F]
    p = V[0][F].astype('f8')
    area = np.linalg.norm(np.cross(p[:, 1] - p[:, 0], p[:, 2] - p[:, 0]), axis=1)
    keep = (W[:, 0] != W[:, 1]) & (W[:, 1] != W[:, 2]) & (W[:, 0] != W[:, 2]) & (area > 0)
    stats['degenerate_dropped'] = int((~keep).sum())
    F = F[keep]
    W = w[F]
    s = np.sort(W, 1)
    _, g, c = np.unique(s, axis=0, return_inverse=True, return_counts=True)
    g = g.ravel()
    r = W.argmin(1)
    rot = W[np.arange(len(W))[:, None], (r[:, None] + np.arange(3)) % 3]
    sign = np.where(rot[:, 1] < rot[:, 2], 1, -1)
    drop = np.zeros(len(F), bool)
    for gid in np.nonzero(c > 1)[0]:
        ids = np.nonzero(g == gid)[0]
        total = int(sign[ids].sum())
        drop[ids] = True
        if total:
            drop[ids[sign[ids] == np.sign(total)][0]] = False
    stats['duplicate_dropped'] = int(drop.sum())
    F = F[~drop]

    # 2. Drop enclosed hidden components
    W = w[F]
    nv = int(w.max()) + 1
    e = np.concatenate([W[:, [0, 1]], W[:, [1, 2]]])
    _, lab = connected_components(
        coo_matrix((np.ones(len(e)), (e[:, 0], e[:, 1])), shape=(nv, nv)),
        directed=False,
    )
    fl = lab[W[:, 0]]
    sc = o3d.t.geometry.RaycastingScene()
    sc.add_triangles(o3d.core.Tensor(V[0]), o3d.core.Tensor(F.astype('u4')))
    dirs = np.array(
        [[x, y, z] for x in (-1, 0, 1) for y in (-1, 0, 1) for z in (-1, 0, 1) if x or y or z],
        'f4',
    )
    dirs /= np.linalg.norm(dirs, axis=1)[:, None]
    p = V[0][F]
    cen = p.mean(1)
    order = np.argsort(fl, kind='stable')
    starts = np.searchsorted(fl[order], np.unique(fl))
    groups = np.split(order, starts[1:])
    rng = np.random.default_rng(0)
    hidden = np.zeros(len(F), bool)
    ndrop = 0
    main_gr = max(groups, key=len)
    for gr in groups:
        if gr is main_gr:
            continue
        pick = gr if len(gr) <= 64 else rng.choice(gr, 64, replace=False)
        org = np.repeat(cen[pick], len(dirs), 0)
        d = np.tile(dirs, (len(pick), 1))
        rays = np.concatenate([org + d * (0.2 / mm), d], 1).astype('f4')
        if not np.isinf(sc.cast_rays(o3d.core.Tensor(rays))['t_hit'].numpy()).any():
            hidden[gr] = True
            ndrop += 1
    stats.update(
        components=len(groups),
        hidden_components_dropped=ndrop,
        hidden_triangles_dropped=int(hidden.sum()),
    )
    F = F[~hidden]

    # 3. Split non-manifold edges (> 2 faces)
    def edge_table():
        W_e = w[F]
        edges = np.concatenate([W_e[:, [0, 1]], W_e[:, [1, 2]], W_e[:, [2, 0]]])
        key = np.sort(edges, 1)
        k64 = key[:, 0] * int(w.max() + 1) + key[:, 1]
        _, iv, cnt = np.unique(k64, return_inverse=True, return_counts=True)
        return W_e, edges, iv.ravel(), cnt

    added = 0
    moved = 0.2 / mm
    odd = 0
    it = 0
    for it in range(8):
        W, e, iv, c = edge_table()
        bad = np.nonzero(c[iv] > 2)[0]
        if not len(bad):
            break
        by = defaultdict(list)
        for h in bad:
            by[iv[h]].append(h)
        used = set()
        F2 = []
        gone = []
        newV = [[], [], []]
        base = len(V[0])
        for _edge, hs in by.items():
            faces = [h % len(F) for h in hs]
            if any(f in used for f in faces) or len(set(faces)) != len(faces):
                continue
            a, _bb = sorted(e[hs[0]])
            info = []
            for h, f in zip(hs, faces):
                side = h // len(F)
                ia, ib, ic = F[f][side], F[f][(side + 1) % 3], F[f][(side + 2) % 3]
                info.append((f, ia, ib, ic, 1 if W[f][side] == a else -1))
            pa = V[0][info[0][1] if info[0][4] == 1 else info[0][2]].astype('f8')
            pb = V[0][info[0][2] if info[0][4] == 1 else info[0][1]].astype('f8')
            ax = (pb - pa) / max(np.linalg.norm(pb - pa), 1e-12)

            def perp(q):
                dq = q - pa
                dq = dq - ax * (dq @ ax)
                return dq / max(np.linalg.norm(dq), 1e-12)

            ref = perp(V[0][info[0][3]].astype('f8'))
            ref2 = np.cross(ax, ref)
            for x in range(len(info)):
                q = perp(V[0][info[x][3]].astype('f8'))
                info[x] = info[x] + (np.arctan2(q @ ref2, q @ ref), q)
            info.sort(key=lambda t: t[5])
            left = list(range(len(info)))
            pairs = []
            for x in range(len(info)):
                if x not in left or info[x][4] != 1:
                    continue
                for st in range(1, len(info)):
                    y = (x + st) % len(info)
                    if y in left and info[y][4] == -1:
                        pairs.append((x, y))
                        left.remove(x)
                        left.remove(y)
                        break
            odd += len(left) if it == 0 else 0
            if len(pairs) < 1:
                continue
            for pn, (x, y) in enumerate(pairs):
                d = info[x][6] + info[y][6]
                d = d / max(np.linalg.norm(d), 1e-12)
                mid = (pa + pb) / 2 + d * moved * (1 + pn * 0.5)
                for z in (x, y):
                    f, ia, ib, ic = info[z][:4]
                    m = base + len(newV[0])
                    nn = V[1][ia] + V[1][ib]
                    nn = nn / max(np.linalg.norm(nn), 1e-12)
                    newV[0].append(mid.astype('f4'))
                    newV[1].append(nn.astype('f4'))
                    newV[2].append(((V[2][ia] + V[2][ib]) / 2).astype('f4'))
                    F2.append([ia, m, ic])
                    F2.append([m, ib, ic])
                    gone.append(f)
                    used.add(f)
                    added += 1
        if not gone:
            break
        V = [np.concatenate([V[i], np.array(newV[i], 'f4')]) for i in range(3)]
        mask = np.ones(len(F), bool)
        mask[gone] = False
        F = np.concatenate([F[mask], np.array(F2, 'i8')])
        w = weld()
    stats.update(
        nonmanifold_passes=it + 1,
        faces_split=added,
        faces_left_without_partner=odd,
        midpoint_offset_mm=0.2,
    )

    # 4. Fill 3-edge holes
    W, e, iv, c = edge_table()
    bh = np.nonzero(c[iv] == 1)[0]
    nxt = {}
    for h in bh:
        nxt.setdefault(int(e[h][0]), []).append((int(e[h][1]), int(h)))
    filled = 0
    seen = set()
    for a, l in nxt.items():
        for bb, h in l:
            for cc, h2 in nxt.get(bb, []):
                for dd, h3 in nxt.get(cc, []):
                    key = frozenset((h, h2, h3))
                    if dd == a and key not in seen:
                        seen.add(key)
                        vi = [F[x % len(F)][x // len(F)] for x in (h, h2, h3)]
                        F = np.concatenate([F, [[vi[0], vi[2], vi[1]]]])
                        filled += 1
                        break
    stats['three_edge_holes_filled'] = filled

    W, e, iv, c = edge_table()
    d = np.bincount(iv, weights=np.where(e[:, 0] < e[:, 1], 1, -1))
    stats.update(
        triangles_out=int(len(F)),
        boundary_edges=int((c == 1).sum()),
        nonmanifold_edges=int((c > 2).sum()),
        same_direction_pairs=int(((c == 2) & (np.abs(d) == 2)).sum()),
    )

    used_v, inv_v = np.unique(F.ravel(), return_inverse=True)
    v = V[0][used_v].astype('<f4')
    I = inv_v.astype('<u4')
    b_out = v.tobytes() + I.tobytes()
    j_out = {
        'asset': {'version': '2.0', 'generator': 'voxelwright repair_geom.py (#1970)'},
        'scene': 0,
        'scenes': [{'nodes': [0]}],
        'nodes': [{'mesh': 0}],
        'meshes': [{'primitives': [{'attributes': {'POSITION': 0}, 'indices': 1}]}],
        'accessors': [
            {
                'bufferView': 0,
                'componentType': 5126,
                'count': len(v),
                'type': 'VEC3',
                'min': v.min(0).tolist(),
                'max': v.max(0).tolist(),
            },
            {'bufferView': 1, 'componentType': 5125, 'count': I.size, 'type': 'SCALAR'},
        ],
        'bufferViews': [
            {'buffer': 0, 'byteOffset': 0, 'byteLength': v.nbytes, 'target': 34962},
            {'buffer': 0, 'byteOffset': v.nbytes, 'byteLength': I.nbytes, 'target': 34963},
        ],
        'buffers': [{'byteLength': len(b_out)}],
    }
    js = json.dumps(j_out).encode('utf-8')
    js += b' ' * (-len(js) % 4)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    tmp = out_path.with_suffix(out_path.suffix + f'.{os.getpid()}.part')
    try:
        with tmp.open('wb') as f_out:
            f_out.write(struct.pack('<4s3I4s', b'glTF', 2, 28 + len(js) + len(b_out), len(js), b'JSON'))
            f_out.write(js)
            f_out.write(struct.pack('<I4s', len(b_out), b'BIN\0'))
            f_out.write(b_out)
        tmp.replace(out_path)
    except Exception:
        tmp.unlink(missing_ok=True)
        raise

    stats['seconds'] = round(time.monotonic() - t0, 3)
    if report_path is not None:
        report_path.parent.mkdir(parents=True, exist_ok=True)
        tmp_r = report_path.with_suffix(report_path.suffix + f'.{os.getpid()}.part')
        tmp_r.write_text(json.dumps(stats, indent=2) + '\n', encoding='utf-8')
        tmp_r.replace(report_path)
    return stats


def main(argv=None):
    ap = argparse.ArgumentParser(description='Repair closed-shell local GLB topology before canonical import.')
    ap.add_argument('input', help='Input GLB path')
    ap.add_argument('output', help='Output repaired GLB path')
    ap.add_argument('--report', default=None, help='Optional JSON report path')
    args = ap.parse_args(argv)
    stats = repair_glb(Path(args.input), Path(args.output), Path(args.report) if args.report else None)
    print(json.dumps(stats))


if __name__ == '__main__':
    main()
