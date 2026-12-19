#!/usr/bin/env python3
"""Canonical-frame local-mesh import adapter for Voxelwright's car pipeline (#1970).

Normalizes any local or external generated car GLB into the engine's canonical source contract:
  - Single root node, single mesh, single primitive, identity transform (single_local = True)
  - Canonical right-handed frame: +X forward (nose), +Y up, +Z right (det(R) = +1), bbox-centred
  - Verified outward triangle winding (via outside-in raycast orientation check)
  - Finite, outward-oriented, unit-length float32 vertex normals
  - Valid finite TEXCOORD_0 and embedded image/png base-colour texture (no EXT_texture_webp)
    - Preserves existing UVs and texture pixels (re-encoding WebP/JPEG to lossless PNG)
    - Projects canonical 4-view orthographic UVs + PNG atlas when input is bare geometry and --views is given
    - Falls back to tri-planar UVs + neutral PNG when bare geometry has no --views

Usage:
  python -I -B engine/sf/assemble/canonical_import.py <in.glb> <out.glb> \
      [--views <views_dir>] [--nose auto|+x|-x|+z|-z] [--up auto|+y|-y|+z|-z] \
      [--report <report.json>]
  python -I -B engine/sf/assemble/canonical_import.py --selftest
"""

import argparse
import io
import json
import math
import os
import struct
import sys
import tempfile
import time
from pathlib import Path

import numpy as np
import open3d as o3d
from PIL import Image
from scipy import ndimage as ndi

Image.MAX_IMAGE_PIXELS = None

CT = {
    5120: np.int8,
    5121: np.uint8,
    5122: np.int16,
    5123: np.uint16,
    5125: np.uint32,
    5126: np.float32,
}
NC = {'SCALAR': 1, 'VEC2': 2, 'VEC3': 3, 'VEC4': 4}

AXIS_VECS = {
    '+x': np.array([1.0, 0.0, 0.0], dtype=np.float64),
    '-x': np.array([-1.0, 0.0, 0.0], dtype=np.float64),
    '+y': np.array([0.0, 1.0, 0.0], dtype=np.float64),
    '-y': np.array([0.0, -1.0, 0.0], dtype=np.float64),
    '+z': np.array([0.0, 0.0, 1.0], dtype=np.float64),
    '-z': np.array([0.0, 0.0, -1.0], dtype=np.float64),
}


def parse_glb(path):
    raw = Path(path).read_bytes()
    if len(raw) < 20 or raw[:4] != b'glTF':
        raise ValueError(f'{path}: not a GLB file')
    ver, total = struct.unpack_from('<II', raw, 4)
    if ver != 2 or total != len(raw):
        raise ValueError(f'{path}: unsupported GLB header (version={ver}, length={total} vs {len(raw)})')
    off = 12
    J = None
    B = None
    while off + 8 <= len(raw):
        ln, ty = struct.unpack_from('<II', raw, off)
        if off + 8 + ln > len(raw):
            raise ValueError(f'{path}: truncated GLB chunk at {off}')
        if ty == 0x4E4F534A:
            J = json.loads(raw[off + 8:off + 8 + ln].decode('utf-8'))
        elif ty == 0x004E4942:
            B = memoryview(raw)[off + 8:off + 8 + ln]
        off += 8 + ln
    if J is None or B is None:
        raise ValueError(f'{path}: missing JSON or BIN chunk')
    return J, B


def read_accessor(J, B, index):
    a = J['accessors'][index]
    if a.get('sparse'):
        raise ValueError(f'accessor {index}: sparse accessors are not supported')
    v = J['bufferViews'][a['bufferView']]
    o = v.get('byteOffset', 0) + a.get('byteOffset', 0)
    n = NC[a['type']]
    dt = np.dtype(CT[a['componentType']])
    stride = v.get('byteStride', 0)
    if stride and stride != n * dt.itemsize:
        raw = np.frombuffer(B, np.uint8, count=stride * a['count'], offset=o).reshape(a['count'], stride)
        arr = np.ascontiguousarray(raw[:, :n * dt.itemsize]).view(dt).reshape(a['count'], n)
    else:
        arr = np.frombuffer(B, dt, count=a['count'] * n, offset=o).reshape(a['count'], n).copy()
    return arr


def node_local_matrix(node):
    if 'matrix' in node:
        # glTF stores 4x4 matrices in column-major order.
        return np.array(node['matrix'], dtype=np.float64).reshape(4, 4).T
    M = np.eye(4, dtype=np.float64)
    if 'scale' in node:
        s = node['scale']
        S = np.diag([float(s[0]), float(s[1]), float(s[2]), 1.0])
        M = S @ M
    if 'rotation' in node:
        x, y, z, w = [float(c) for c in node['rotation']]
        n = math.sqrt(x * x + y * y + z * z + w * w)
        if n > 0:
            x, y, z, w = x / n, y / n, z / n, w / n
        R = np.array([
            [1 - 2 * (y * y + z * z), 2 * (x * y - z * w), 2 * (x * z + y * w), 0.0],
            [2 * (x * y + z * w), 1 - 2 * (x * x + z * z), 2 * (y * z - x * w), 0.0],
            [2 * (x * z - y * w), 2 * (y * z + x * w), 1 - 2 * (x * x + y * y), 0.0],
            [0.0, 0.0, 0.0, 1.0],
        ], dtype=np.float64)
        M = R @ M
    if 'translation' in node:
        t = node['translation']
        T = np.eye(4, dtype=np.float64)
        T[:3, 3] = [float(t[0]), float(t[1]), float(t[2])]
        M = T @ M
    return M


def collect_mesh_instances(J):
    nodes = J.get('nodes') or []
    scenes = J.get('scenes') or []
    roots = None
    if scenes:
        sc = scenes[J.get('scene', 0)]
        roots = sc.get('nodes') or []
    if not roots:
        children = {c for nd in nodes for c in nd.get('children', [])}
        roots = [i for i in range(len(nodes)) if i not in children]
    instances = []

    def walk(ni, parent_M):
        nd = nodes[ni]
        M = parent_M @ node_local_matrix(nd)
        if 'mesh' in nd:
            instances.append((nd['mesh'], M))
        for ci in nd.get('children', []):
            walk(ci, M)

    for r in roots:
        walk(r, np.eye(4, dtype=np.float64))
    if not instances and J.get('meshes'):
        for mi in range(len(J['meshes'])):
            instances.append((mi, np.eye(4, dtype=np.float64)))
    return instances


def texture_image_index(J, tex_idx):
    tex = J['textures'][tex_idx]
    if 'source' in tex:
        return tex['source']
    ext = tex.get('extensions') or {}
    for k in ('EXT_texture_webp', 'KHR_texture_basisu'):
        if k in ext and 'source' in ext[k]:
            return ext[k]['source']
    return None


def decode_image_bytes(J, B, img_idx):
    im = J['images'][img_idx]
    if 'bufferView' not in im:
        raise ValueError(f'image {img_idx}: external URI images are not supported')
    v = J['bufferViews'][im['bufferView']]
    o = v.get('byteOffset', 0)
    data = bytes(B[o:o + v['byteLength']])
    mime = im.get('mimeType', '')
    return data, mime


def ensure_png_bytes(data, mime):
    if mime == 'image/png' and data[:8] == b'\x89PNG\r\n\x1a\n':
        return data, False
    out = io.BytesIO()
    with Image.open(io.BytesIO(data)) as im:
        mode = 'RGBA' if ('A' in im.getbands()) else 'RGB'
        im.convert(mode).save(out, format='PNG')
    return out.getvalue(), True


def extract_primary_geometry(J, B):
    """Flatten scene node transforms and collect body primitive(s) into one world-space mesh."""
    instances = collect_mesh_instances(J)
    if not instances:
        raise ValueError('GLB contains no meshes')

    raw_prims = []
    for mi, M in instances:
        mesh = J['meshes'][mi]
        L = M[:3, :3]
        det = float(np.linalg.det(L))
        if abs(det) < 1e-12:
            continue
        inv_T = np.linalg.inv(L).T
        for pr in mesh.get('primitives', []):
            if pr.get('mode', 4) != 4 or 'POSITION' not in pr.get('attributes', {}):
                continue
            pos_local = read_accessor(J, B, pr['attributes']['POSITION']).astype(np.float64)
            pos = pos_local @ L.T + M[:3, 3]
            if 'indices' in pr:
                idx = read_accessor(J, B, pr['indices']).reshape(-1, 3).astype(np.int64)
            else:
                cnt = (len(pos) // 3) * 3
                idx = np.arange(cnt, dtype=np.int64).reshape(-1, 3)
            if det < 0:
                idx = idx[:, [0, 2, 1]]
            nrm = None
            if 'NORMAL' in pr['attributes']:
                n_loc = read_accessor(J, B, pr['attributes']['NORMAL']).astype(np.float64)
                n_w = n_loc @ inv_T.T
                ln = np.linalg.norm(n_w, axis=1, keepdims=True)
                good = np.isfinite(n_w).all(axis=1, keepdims=True) & (ln > 1e-12)
                nrm = np.where(good, n_w / np.maximum(ln, 1e-12), 0.0)
            uv = None
            if 'TEXCOORD_0' in pr['attributes']:
                uv = read_accessor(J, B, pr['attributes']['TEXCOORD_0']).astype(np.float64)
            mat_idx = pr.get('material', None)
            raw_prims.append({
                'pos': pos, 'idx': idx, 'nrm': nrm, 'uv': uv, 'mat_idx': mat_idx,
                'had_transform': not np.allclose(M, np.eye(4), atol=1e-6),
            })

    if not raw_prims:
        raise ValueError('GLB contains no triangle primitives')

    # Pick largest primitive's material if multiple distinct materials exist; merge primitives sharing it.
    largest = max(raw_prims, key=lambda p: len(p['idx']))
    mat_idx = largest['mat_idx']
    selected = [p for p in raw_prims if p['mat_idx'] == mat_idx]
    dropped_prims = len(raw_prims) - len(selected)

    if len(selected) == 1:
        p = selected[0]
        pos, idx, nrm, uv = p['pos'], p['idx'], p['nrm'], p['uv']
    else:
        pos_list, idx_list, nrm_list, uv_list = [], [], [], []
        all_nrm = all(p['nrm'] is not None for p in selected)
        all_uv = all(p['uv'] is not None for p in selected)
        base = 0
        for p in selected:
            pos_list.append(p['pos'])
            idx_list.append(p['idx'] + base)
            if all_nrm:
                nrm_list.append(p['nrm'])
            if all_uv:
                uv_list.append(p['uv'])
            base += len(p['pos'])
        pos = np.concatenate(pos_list, axis=0)
        idx = np.concatenate(idx_list, axis=0)
        nrm = np.concatenate(nrm_list, axis=0) if all_nrm else None
        uv = np.concatenate(uv_list, axis=0) if all_uv else None

    base_png = None
    mr_png = None
    tex_reencoded = False
    mat_factors = {'metallicFactor': 0.0, 'roughnessFactor': 0.5}
    if mat_idx is not None and J.get('materials') and mat_idx < len(J['materials']):
        mat = J['materials'][mat_idx]
        pbr = mat.get('pbrMetallicRoughness') or {}
        if 'metallicFactor' in pbr:
            mat_factors['metallicFactor'] = float(pbr['metallicFactor'])
        if 'roughnessFactor' in pbr:
            mat_factors['roughnessFactor'] = float(pbr['roughnessFactor'])
        bct = pbr.get('baseColorTexture')
        if bct is not None:
            img_i = texture_image_index(J, bct['index'])
            if img_i is not None:
                raw_b, mime = decode_image_bytes(J, B, img_i)
                base_png, reenc = ensure_png_bytes(raw_b, mime)
                tex_reencoded = tex_reencoded or reenc
        mrt = pbr.get('metallicRoughnessTexture')
        if mrt is not None:
            img_i = texture_image_index(J, mrt['index'])
            if img_i is not None:
                raw_m, mime = decode_image_bytes(J, B, img_i)
                mr_png, reenc = ensure_png_bytes(raw_m, mime)
                tex_reencoded = tex_reencoded or reenc

    return {
        'pos': pos,
        'idx': idx,
        'nrm': nrm,
        'uv': uv,
        'base_png': base_png,
        'mr_png': mr_png,
        'tex_reencoded': tex_reencoded,
        'mat_factors': mat_factors,
        'input_primitives': len(raw_prims),
        'merged_primitives': len(selected),
        'dropped_primitives': dropped_prims,
        'had_node_transform': any(p['had_transform'] for p in selected),
        'input_nodes': len(J.get('nodes') or []),
    }


def load_view_foreground(img_path):
    """Return (rgb uint8 array, bool foreground mask, bbox (x0, y0, x1, y1)) for alpha or studio-backdrop PNG."""
    im = Image.open(img_path)
    arr = np.asarray(im)
    if arr.ndim == 3 and arr.shape[2] == 4 and int(arr[:, :, 3].min()) < 250:
        rgb = arr[:, :, :3].copy()
        fg = arr[:, :, 3] > 127
    else:
        rgb = np.asarray(im.convert('RGB'))
        h, w = rgb.shape[:2]
        m = max(4, min(20, w // 20, h // 20))
        border = np.concatenate([
            rgb[:m, :].reshape(-1, 3),
            rgb[-m:, :].reshape(-1, 3),
            rgb[:, :m].reshape(-1, 3),
            rgb[:, -m:].reshape(-1, 3),
        ], axis=0)
        bg = np.median(border, axis=0)
        fg0 = ndi.binary_fill_holes(
            ndi.binary_closing(np.abs(rgb.astype(np.float32) - bg).max(axis=-1) > 14.0, iterations=3)
        )
        fg1 = ndi.binary_opening(fg0, iterations=2)
        lab, nlab = ndi.label(fg1)
        if nlab:
            fg = lab == (np.argmax(np.bincount(lab.ravel())[1:]) + 1)
            fg = ndi.binary_fill_holes(ndi.binary_dilation(fg, iterations=2) & fg0)
        else:
            fg = fg0
    rows = np.where(fg.any(axis=1))[0]
    cols = np.where(fg.any(axis=0))[0]
    if not len(rows) or not len(cols):
        raise ValueError(f'{img_path}: empty foreground mask')
    bbox = (int(cols[0]), int(rows[0]), int(cols[-1]) + 1, int(rows[-1]) + 1)
    return rgb, fg, bbox


def detect_canonical_basis(pos, up_spec='auto', nose_spec='auto', views_dir=None):
    """Return 3x3 right-handed rotation matrix R (columns=[ex, ey, ez]) mapping source -> (+X nose, +Y up, +Z right)."""
    lo = pos.min(axis=0)
    hi = pos.max(axis=0)
    ext = hi - lo
    if np.any(ext <= 1e-9):
        raise ValueError(f'degenerate mesh bounding box: {ext.tolist()}')

    # 1. Determine Up axis (ey)
    if up_spec != 'auto':
        ey = AXIS_VECS[up_spec].copy()
        up_axis = int(np.argmax(np.abs(ey)))
    else:
        # Car proportions: height is the smallest dimension. Default to +Y unless Z is clearly the smallest axis.
        min_ax = int(np.argmin(ext))
        if min_ax == 2 and ext[2] < ext[1] * 0.85:
            up_axis = 2
        else:
            up_axis = 1
        # Verify upright (+ vs -): upper 25% of a car (greenhouse/roof) is narrower than lower 50% (body/fenders).
        u_norm = (pos[:, up_axis] - lo[up_axis]) / ext[up_axis]
        other = [a for a in (0, 1, 2) if a != up_axis]
        w_ax = other[int(np.argmin([ext[a] for a in other]))]
        top_w = float(np.ptp(pos[u_norm > 0.78, w_ax])) if np.any(u_norm > 0.78) else ext[w_ax]
        bot_w = float(np.ptp(pos[u_norm < 0.22, w_ax])) if np.any(u_norm < 0.22) else ext[w_ax]
        up_sign = -1.0 if (bot_w < top_w * 0.72) else 1.0
        ey = np.zeros(3, dtype=np.float64)
        ey[up_axis] = up_sign

    # 2. Determine Longitudinal axis (longest axis orthogonal to ey)
    horiz = [a for a in (0, 1, 2) if a != up_axis]
    long_axis = horiz[0] if ext[horiz[0]] >= ext[horiz[1]] else horiz[1]

    # 3. Determine Nose direction (+long_axis vs -long_axis)
    nose_method = 'explicit'
    nose_evidence = {}
    if nose_spec != 'auto':
        ex = AXIS_VECS[nose_spec].copy()
        if abs(float(ex @ ey)) > 0.5:
            raise ValueError(f'--nose {nose_spec} is parallel to up axis {ey.tolist()}')
    else:
        coord_up = pos @ ey
        up_min, up_max = float(coord_up.min()), float(coord_up.max())
        up_span = max(up_max - up_min, 1e-9)
        coord_L = pos[:, long_axis]
        L_min, L_max = float(coord_L.min()), float(coord_L.max())
        L_span = max(L_max - L_min, 1e-9)

        # Prefer roof-profile comparison against views/left.png when available.
        left_path = Path(views_dir) / 'left.png' if views_dir else None
        if left_path and left_path.is_file():
            _, fg, (x0, y0, x1, y1) = load_view_foreground(left_path)
            crop = fg[y0:y1, x0:x1]
            # In canonical left view, image-left is nose (+X) and image-right is tail (-X).
            cols = np.linspace(0, crop.shape[1] - 1, 128).astype(int)
            roof_img = 1.0 - np.argmax(crop[:, cols], axis=0) / max(crop.shape[0], 1)
            u_L = (coord_L - L_min) / L_span
            u_Y = (coord_up - up_min) / up_span
            # If +L is nose, image-left (bin 0) corresponds to u_L = 1 and image-right (bin 127) to u_L = 0.
            bins_pos = np.zeros(128, dtype=np.float64)
            np.maximum.at(bins_pos, np.minimum(((1.0 - u_L) * 128).astype(int), 127), u_Y)
            bins_neg = bins_pos[::-1]
            err_pos = float(np.mean(np.abs(bins_pos - roof_img)))
            err_neg = float(np.mean(np.abs(bins_neg - roof_img)))
            nose_sign = 1.0 if err_pos <= err_neg else -1.0
            nose_method = 'left_view_roof_profile'
            nose_evidence = {'err_pos': round(err_pos, 4), 'err_neg': round(err_neg, 4)}
        else:
            # Match wells.py:78-80: the bonnet (last 12% of length) stands lower than the rear/hatch.
            neg_h = float(coord_up[coord_L < L_min + 0.12 * L_span].max() - up_min)
            pos_h = float(coord_up[coord_L > L_max - 0.12 * L_span].max() - up_min)
            if abs(neg_h - pos_h) > 0.02 * up_span:
                nose_sign = 1.0 if pos_h < neg_h else -1.0
                nose_method = 'end_height_12pct'
            else:
                # Fallback for flat/symmetric ends: upper greenhouse centroid sits slightly rearward of midpoint.
                upper_L = float(np.mean(coord_L[coord_up > up_min + 0.70 * up_span]))
                mid_L = 0.5 * (L_min + L_max)
                nose_sign = 1.0 if upper_L < mid_L else -1.0
                nose_method = 'greenhouse_centroid'
            nose_evidence = {
                'neg_end_h_ratio': round(neg_h / up_span, 4),
                'pos_end_h_ratio': round(pos_h / up_span, 4),
            }
        ex = np.zeros(3, dtype=np.float64)
        ex[long_axis] = nose_sign

    ez = np.cross(ex, ey)
    ez /= np.linalg.norm(ez)
    R = np.column_stack([ex, ey, ez])
    det = float(np.linalg.det(R))
    if abs(det - 1.0) > 1e-6:
        raise RuntimeError(f'canonical basis is not right-handed (det={det})')

    def axis_name(vec):
        i = int(np.argmax(np.abs(vec)))
        return ('+' if vec[i] > 0 else '-') + 'xyz'[i]

    info = {
        'source_to_canonical': {
            'canonical_x_nose_from': axis_name(ex),
            'canonical_y_up_from': axis_name(ey),
            'canonical_z_right_from': axis_name(ez),
        },
        'rotation_matrix_cols_xyz': np.round(R, 6).tolist(),
        'det': round(det, 6),
        'nose_method': nose_method,
        'nose_evidence': nose_evidence,
    }
    return R, info


def compute_vertex_normals(pos, idx):
    v0 = pos[idx[:, 0]]
    v1 = pos[idx[:, 1]]
    v2 = pos[idx[:, 2]]
    fn = np.cross(v1 - v0, v2 - v0)
    nrm = np.zeros_like(pos, dtype=np.float64)
    for k in range(3):
        nrm[:, k] = np.bincount(idx.ravel(), weights=np.repeat(fn[:, k], 3), minlength=len(pos))
    ln = np.linalg.norm(nrm, axis=1, keepdims=True)
    bad = ln[:, 0] < 1e-18
    nrm[bad] = np.array([0.0, 1.0, 0.0], dtype=np.float64)
    ln[bad] = 1.0
    return nrm / ln


def probe_outer_surface(pos, idx):
    """Raycast from outside along +/-X, +/-Y, +/-Z to check outward winding and double-wall thinness."""
    ext = np.ptp(pos, axis=0)
    L = float(ext.max())
    sc = o3d.t.geometry.RaycastingScene()
    sc.add_triangles(
        o3d.core.Tensor(pos.astype(np.float32)),
        o3d.core.Tensor(idx.astype(np.uint32)),
    )
    lo, hi = pos.min(axis=0), pos.max(axis=0)
    margin = 0.5 * L + 1.0

    origins = []
    dirs = []
    # Cast from +Z/-Z (sides), +Y/-Y (top/bottom), +X/-X (front/rear)
    for ax, sign in ((2, 1.0), (2, -1.0), (1, 1.0), (1, -1.0), (0, 1.0), (0, -1.0)):
        o1, o2 = [a for a in (0, 1, 2) if a != ax]
        g1 = np.linspace(lo[o1] + 0.08 * ext[o1], hi[o1] - 0.08 * ext[o1], 24)
        g2 = np.linspace(lo[o2] + 0.08 * ext[o2], hi[o2] - 0.08 * ext[o2], 16)
        G1, G2 = np.meshgrid(g1, g2)
        org = np.zeros((G1.size, 3), dtype=np.float32)
        org[:, o1] = G1.ravel()
        org[:, o2] = G2.ravel()
        org[:, ax] = (hi[ax] + margin) if sign > 0 else (lo[ax] - margin)
        d = np.zeros_like(org)
        d[:, ax] = -sign
        origins.append(org)
        dirs.append(d)

    O = np.concatenate(origins, axis=0)
    D = np.concatenate(dirs, axis=0)
    r1 = sc.cast_rays(o3d.core.Tensor(np.concatenate([O, D], axis=1)))
    t1 = r1['t_hit'].numpy()
    n1 = r1['primitive_normals'].numpy()
    ok = np.isfinite(t1)
    if not np.any(ok):
        return {'outward_hit_share': 1.0, 'thin_second_hit_share': 0.0, 'hits': 0}

    dots = np.einsum('ij,ij->i', n1[ok], D[ok])
    outward_share = float(np.mean(dots < 0))

    # Probe immediately behind first hit to detect thin double-walled shells (< 2% of car length).
    eps = max(1e-4 * L, 1e-6)
    O2 = O[ok] + D[ok] * (t1[ok, None] + eps)
    r2 = sc.cast_rays(o3d.core.Tensor(np.concatenate([O2, D[ok]], axis=1)))
    t2 = r2['t_hit'].numpy()
    thin_share = float(np.mean(np.isfinite(t2) & (t2 < 0.02 * L)))
    fin2 = t2[np.isfinite(t2)]
    med_t2_ratio = float(np.median(fin2) / L) if len(fin2) else None
    return {
        'outward_hit_share': round(outward_share, 4),
        'thin_second_hit_share': round(thin_share, 4),
        'median_second_hit_len_ratio': round(med_t2_ratio, 5) if med_t2_ratio is not None else None,
        'hits': int(ok.sum()),
    }


def signed_volume(pos, idx):
    tri = pos[idx]
    return float(np.sum(np.einsum('ij,ij->i', tri[:, 0], np.cross(tri[:, 1], tri[:, 2]))) / 6.0)


def topology_stats(pos, idx):
    _, inv = np.unique((pos.astype(np.float32) + np.float32(0.0)).view('V12').ravel(), return_inverse=True)
    W = inv.reshape(-1)[idx]
    e = np.concatenate([W[:, [0, 1]], W[:, [1, 2]], W[:, [2, 0]]], axis=0)
    ek = np.sort(e, axis=1)
    k64 = ek[:, 0].astype(np.int64) * int(W.max() + 1) + ek[:, 1].astype(np.int64)
    _, counts = np.unique(k64, return_counts=True)
    return {
        'boundary_edges': int((counts == 1).sum()),
        'nonmanifold_edges': int((counts > 2).sum()),
    }


def default_max_crevice_island(n_faces):
    """Scale small-crevice preservation threshold proportionally with mesh face count."""
    return max(80, int(round(120.0 * int(n_faces) / 1_000_000.0)))


def strip_inner_shell(pos, idx, *, max_crevice_island=None):
    """Extract the exterior-visible single-layer outer shell from a double-walled or cabin-filled mesh.

    Casts outward-hemisphere rays (normal + 8 at 55 deg + 8 at 75 deg) from each triangle centroid
    using Open3D Embree raycasting. Triangles whose outward hemisphere escapes to infinity belong to
    the outer skin; small enclosed crevice islands (<= max_crevice_island faces, scaled proportionally
    with mesh face count so dense shells keep narrow shadowed wiper-cowl crevices intact) surrounded by
    outer skin are preserved so mirror stalks, handles, and arch corners stay intact, while large internal
    shells/cabins/baffles are dropped cleanly. Returns boolean face mask of kept triangles and stats.
    """
    from scipy.sparse import coo_matrix
    from scipy.sparse.csgraph import connected_components

    t0 = time.monotonic()
    if max_crevice_island is None:
        max_crevice_island = default_max_crevice_island(len(idx))
    ext = np.ptp(pos, axis=0)
    L = float(ext.max())
    sc = o3d.t.geometry.RaycastingScene()
    sc.add_triangles(
        o3d.core.Tensor(pos.astype(np.float32)),
        o3d.core.Tensor(idx.astype(np.uint32)),
    )

    tri = pos[idx]
    fn = np.cross(tri[:, 1] - tri[:, 0], tri[:, 2] - tri[:, 0])
    fn_len = np.linalg.norm(fn, axis=1, keepdims=True)
    fn_u = fn / np.maximum(fn_len, 1e-12)
    cen = tri.mean(axis=1)
    eps = 0.0003 * L  # ~1.4 mm on a 4.6 m car
    org = (cen + eps * fn_u).astype(np.float32)

    ref = np.where(np.abs(fn_u[:, 1:2]) < 0.9, np.array([0.0, 1.0, 0.0]), np.array([1.0, 0.0, 0.0]))
    t1 = np.cross(ref, fn_u)
    t1 /= np.maximum(np.linalg.norm(t1, axis=1, keepdims=True), 1e-12)
    t2 = np.cross(fn_u, t1)

    escaped = np.isinf(
        sc.cast_rays(o3d.core.Tensor(np.concatenate([org, fn_u.astype(np.float32)], axis=1)))['t_hit'].numpy()
    )
    rem = np.flatnonzero(~escaped)
    for tilt_cos, tilt_sin, phase in ((0.5736, 0.8192, 0.0), (0.2588, 0.9659, 0.5)):
        for k in range(8):
            if not len(rem):
                break
            ang = (k + phase) * (2.0 * math.pi / 8.0)
            d_k = (
                tilt_cos * fn_u[rem]
                + tilt_sin * (math.cos(ang) * t1[rem] + math.sin(ang) * t2[rem])
            ).astype(np.float32)
            hit_inf = np.isinf(
                sc.cast_rays(o3d.core.Tensor(np.concatenate([org[rem], d_k], axis=1)))['t_hit'].numpy()
            )
            escaped[rem[hit_inf]] = True
            rem = rem[~hit_inf]

    # Build welded face-edge adjacency to recover tiny exterior crevice islands without pulling in inner walls.
    _, inv = np.unique((pos.astype(np.float32) + np.float32(0.0)).view('V12').ravel(), return_inverse=True)
    W = inv.reshape(-1)[idx]
    nv = int(W.max()) + 1
    ek = np.sort(np.concatenate([W[:, [0, 1]], W[:, [1, 2]], W[:, [2, 0]]], axis=0), axis=1)
    keys = ek[:, 0].astype(np.int64) * nv + ek[:, 1].astype(np.int64)
    fids = np.tile(np.arange(len(idx), dtype=np.int64), 3)
    order = np.argsort(keys, kind='mergesort')
    sk, sf = keys[order], fids[order]
    same = sk[:-1] == sk[1:]
    fa, fb = sf[:-1][same], sf[1:][same]

    # Label connected components of UNSEEN faces; restore tiny islands (<= max_crevice_island) touching seen faces.
    unseen = ~escaped
    u_mask = unseen[fa] & unseen[fb]
    n_u, u_lab = connected_components(
        coo_matrix((np.ones(int(u_mask.sum())), (fa[u_mask], fb[u_mask])), shape=(len(idx), len(idx))),
        directed=False,
    )
    u_counts = np.bincount(u_lab, minlength=n_u)
    border_unseen = np.zeros(len(idx), dtype=bool)
    border_unseen[fa[unseen[fa] & escaped[fb]]] = True
    border_unseen[fb[unseen[fb] & escaped[fa]]] = True
    touch_labels = np.unique(u_lab[border_unseen])
    small_crevice = np.zeros(n_u, dtype=bool)
    if len(touch_labels):
        small_crevice[touch_labels] = u_counts[touch_labels] <= max_crevice_island
    keep = escaped | (unseen & small_crevice[u_lab])

    # Keep largest welded edge-connected component of kept faces.
    keep_idx = np.flatnonzero(keep)
    if len(keep_idx):
        Wk = W[keep_idx]
        ek2 = np.concatenate([Wk[:, [0, 1]], Wk[:, [1, 2]], Wk[:, [2, 0]]], axis=0)
        _, lab2 = connected_components(
            coo_matrix((np.ones(len(ek2)), (ek2[:, 0], ek2[:, 1])), shape=(nv, nv)),
            directed=False,
        )
        fl2 = lab2[Wk[:, 0]]
        best_c = int(np.argmax(np.bincount(fl2)))
        final_mask = np.zeros(len(idx), dtype=bool)
        final_mask[keep_idx[fl2 == best_c]] = True
    else:
        final_mask = np.ones(len(idx), dtype=bool)

    stats = {
        'triangles_in': int(len(idx)),
        'escaped_triangles': int(escaped.sum()),
        'crevice_restored': int((keep & ~escaped).sum()),
        'max_crevice_island': int(max_crevice_island),
        'triangles_out': int(final_mask.sum()),
        'seconds': round(time.monotonic() - t0, 3),
    }
    return final_mask, stats


def subdivide_midpoint(pos, idx):
    """Exact 1->4 midpoint triangle subdivision on welded vertices.

    Preserves surface geometry, outward winding, bilateral symmetry, and 0/0 manifold topology
    while halving edge length so bilateral normal fairing has dense vertices on coarse shells.
    """
    _, inv = np.unique((pos.astype(np.float32) + np.float32(0.0)).view('V12').ravel(), return_inverse=True)
    W = inv.reshape(-1)[idx]
    nv_w = int(W.max()) + 1
    # Canonical welded positions (one per unique welded vertex)
    w_pos = np.empty((nv_w, 3), dtype=np.float64)
    w_pos[inv.reshape(-1)] = pos

    e01 = np.sort(W[:, [0, 1]], axis=1)
    e12 = np.sort(W[:, [1, 2]], axis=1)
    e20 = np.sort(W[:, [2, 0]], axis=1)
    all_e = np.concatenate([e01, e12, e20], axis=0)
    keys = all_e[:, 0].astype(np.int64) * nv_w + all_e[:, 1].astype(np.int64)
    uniq_k, first_idx, edge_inv = np.unique(keys, return_index=True, return_inverse=True)
    ue = all_e[first_idx]
    mids = 0.5 * (w_pos[ue[:, 0]] + w_pos[ue[:, 1]])
    new_pos = np.concatenate([w_pos, mids], axis=0)

    nf = len(W)
    m01 = nv_w + edge_inv[:nf]
    m12 = nv_w + edge_inv[nf:2 * nf]
    m20 = nv_w + edge_inv[2 * nf:]
    a, b, c = W[:, 0], W[:, 1], W[:, 2]
    new_idx = np.concatenate([
        np.stack([a, m01, m20], axis=1),
        np.stack([m01, b, m12], axis=1),
        np.stack([m20, m12, c], axis=1),
        np.stack([m01, m12, m20], axis=1),
    ], axis=0).astype(np.int64)
    return new_pos, new_idx


def project_four_views(pos, nrm, idx, views_dir, *, report_out=None):
    """Project canonical 4-view orthographic UVs with silhouette registration and ray-cast occlusion rejection.

    Reuses `cutlamps.register_view` (falling back to bounding-box coordinates when registration error exceeds
    45 mm or on degenerate synthetic views) so projected base colour aligns with the assembler's mask cameras.
    Casts orthographic visibility rays per view with Open3D so occluded cavities (wheel-well liners, underbody,
    deep recesses) never receive outer-panel paint bleed and instead map to a neutral dark charcoal swatch.
    """
    from types import SimpleNamespace
    import open3d as o3d

    here = os.path.dirname(os.path.abspath(__file__))
    if here not in sys.path:
        sys.path.insert(0, here)
    import cutlamps as CL

    vdir = Path(views_dir)
    names = ('left', 'right', 'front', 'rear')
    view_dirs = np.array([
        [0.0, 0.0, -1.0],  # left
        [0.0, 0.0,  1.0],  # right
        [1.0, 0.0,  0.0],  # front
        [-1.0, 0.0, 0.0],  # rear
    ], dtype=np.float64)

    lo = pos.min(axis=0)
    hi = pos.max(axis=0)
    ext = np.maximum(hi - lo, 1e-9)
    q = (pos - lo) / ext - 0.5  # [-0.5, 0.5] in canonical (+X nose, +Y up, +Z right)

    # Nominal 4600 mm centered body frame matching cutlamps.py (X forward, Y up from 0, Z right).
    scale_mm = 4600.0 / float(ext[0])
    mid = 0.5 * (lo + hi)
    P_mm = (pos - mid) * scale_mm
    P_mm[:, 1] -= P_mm[:, 1].min()
    sc_mm = o3d.t.geometry.RaycastingScene()
    sc_mm.add_triangles(o3d.core.Tensor(P_mm.astype(np.float32)), o3d.core.Tensor(idx.astype(np.uint32)))
    body_mm = SimpleNamespace(P=P_mm, scn=sc_mm)

    views = {}
    cams = {}
    reg_mm_map = {}
    for nm in names:
        p = vdir / f'{nm}.png'
        if not p.is_file():
            raise FileNotFoundError(f'missing view {p} for bare-mesh projection')
        views[nm] = load_view_foreground(p)
        try:
            mv = CL.load_rgb(str(p))
            cam, reg_mm = CL.register_view(body_mm, nm, mv)
            reg_mm_map[nm] = round(float(reg_mm), 2)
            cams[nm] = cam if float(reg_mm) <= 45.0 else None
        except Exception:
            reg_mm_map[nm] = None
            cams[nm] = None

    # Exact ray-cast orthographic visibility per face in canonical mesh coordinates.
    # Keep ray start offset well under 5 mm (~1.4 mm normal + ~0.9 mm along ray on a 4.6 m car)
    # so thin liners behind outer panels cannot skip through the occluding panel.
    sc = o3d.t.geometry.RaycastingScene()
    sc.add_triangles(o3d.core.Tensor(pos.astype(np.float32)), o3d.core.Tensor(idx.astype(np.uint32)))
    v0, v1, v2 = pos[idx[:, 0]], pos[idx[:, 1]], pos[idx[:, 2]]
    fn = np.cross(v1 - v0, v2 - v0)
    fn /= np.maximum(np.linalg.norm(fn, axis=1, keepdims=True), 1e-12)
    fc = (v0 + v1 + v2) / 3.0
    fc_q = (fc - lo) / ext - 0.5
    eps_n = float(ext.max()) * 0.0003
    eps_v = float(ext.max()) * 0.0002

    n_faces = len(idx)
    dots = fn @ view_dirs.T  # (F, 4)
    vis = np.zeros((n_faces, 4), dtype=bool)
    for vi in range(4):
        cand = np.flatnonzero(dots[:, vi] > 0.05)
        if not len(cand):
            continue
        orig = (fc[cand] + eps_n * fn[cand] + eps_v * view_dirs[vi]).astype(np.float32)
        dirs = np.broadcast_to(view_dirs[vi].astype(np.float32), orig.shape).copy()
        t_hit = sc.cast_rays(o3d.core.Tensor(np.concatenate([orig, dirs], axis=1)))['t_hit'].numpy()
        vis[cand, vi] = ~np.isfinite(t_hit)

    # Cast upward sky ray for upward-facing exterior faces so flat horizontal panels (hood, scoop top,
    # roof, trunk deck, wing top) that are severely foreshortened in 0°-elevation studio views can use a
    # clean shoulder-propagated top-down tile (panel 5) instead of grazing ceiling glare or intake bleed.
    up_cand = np.flatnonzero(fn[:, 1] > 0.50)
    sky_open_all = np.zeros(n_faces, dtype=bool)
    if len(up_cand):
        orig_up = (fc[up_cand] + eps_n * fn[up_cand] + eps_v * np.array([0.0, 1.0, 0.0])).astype(np.float32)
        dirs_up = np.broadcast_to(np.array([0.0, 1.0, 0.0], dtype=np.float32), orig_up.shape).copy()
        t_up_all = sc.cast_rays(o3d.core.Tensor(np.concatenate([orig_up, dirs_up], axis=1)))['t_hit'].numpy()
        sky_open_all[up_cand] = ~np.isfinite(t_up_all)

    vis_score = np.where(vis, dots, -10.0)
    max_vis_dot = np.where(vis, dots, -1.0).max(axis=1)

    any_vis = vis.any(axis=1)
    face_view = np.full(n_faces, 4, dtype=np.int64)
    face_view[any_vis] = vis_score[any_vis].argmax(axis=1)

    # Distinguish truly enclosed cavities (wheel-well liners, underbody, enclosed upper/lower pockets ->
    # panel 4 dark charcoal) from grazing/self-occluded exterior surfaces (flat roof/fender crest open
    # to sky, or inner spoiler endplates open fore/aft along oblique exterior rays -> rescue onto their
    # best facing exterior view). Every rescued face must prove actual exterior exposure.
    rem = np.flatnonzero(face_view == 4)
    if len(rem):
        probe_dirs = np.array([
            [0.0, 1.0, 0.0],
            [0.85, 0.52, 0.0], [-0.85, 0.52, 0.0],
            [0.0, 0.52, 0.85], [0.0, 0.52, -0.85],
            [0.94, 0.0, 0.34], [0.94, 0.0, -0.34],
            [-0.94, 0.0, 0.34], [-0.94, 0.0, -0.34],
        ], dtype=np.float64)
        probe_dirs /= np.linalg.norm(probe_dirs, axis=1, keepdims=True)
        sky_open = np.zeros(len(rem), dtype=bool)
        oblique_open = np.zeros(len(rem), dtype=bool)
        for pi, pd in enumerate(probe_dirs):
            sel = np.flatnonzero(fn[rem, 1] > -0.15) if pi == 0 else np.flatnonzero((fn[rem] @ pd) > 0.05)
            if not len(sel):
                continue
            ri = rem[sel]
            orig = (fc[ri] + eps_n * fn[ri] + eps_v * pd).astype(np.float32)
            dirs = np.broadcast_to(pd.astype(np.float32), orig.shape).copy()
            t_hit = sc.cast_rays(o3d.core.Tensor(np.concatenate([orig, dirs], axis=1)))['t_hit'].numpy()
            hit_free = ~np.isfinite(t_hit)
            if pi == 0:
                sky_open[sel] = hit_free
            else:
                oblique_open[sel] |= hit_free
        ext_rescue = (sky_open & (fn[rem, 1] > -0.15)) | ((fc_q[rem, 1] > 0.12) & (fn[rem, 1] > -0.35) & oblique_open)
        r_idx = rem[ext_rescue]
        if len(r_idx):
            side_choice = np.where(fc_q[r_idx, 2] <= 0, 0, 1)
            end_dom = np.abs(fn[r_idx, 0]) > np.maximum(np.abs(fn[r_idx, 2]), 0.45)
            end_choice = np.where(fn[r_idx, 0] >= 0, 2, 3)
            face_view[r_idx] = np.where(end_dom, end_choice, side_choice)

    # Precompute halo-stripped EDT fills and silhouette top rows for all 4 views before building panel 5.
    filled_views = {}
    top_rows_orig = {}
    for nm in names:
        rgb, fg, (x0, y0, x1, y1) = views[nm]
        inner = ndi.binary_erosion(fg, iterations=4)
        eroded2 = ndi.binary_erosion(fg, iterations=2)
        h_img, w_img = rgb.shape[:2]
        m_px = max(4, min(20, w_img // 20, h_img // 20))
        border = np.concatenate([
            rgb[:m_px, :].reshape(-1, 3),
            rgb[-m_px:, :].reshape(-1, 3),
            rgb[:, :m_px].reshape(-1, 3),
            rgb[:, -m_px:].reshape(-1, 3),
        ], axis=0)
        bg = np.median(border, axis=0)
        with Image.open(vdir / f'{nm}.png') as raw_im:
            raw_arr = np.asarray(raw_im)
            has_alpha = raw_arr.ndim == 3 and raw_arr.shape[2] == 4 and int(raw_arr[:, :, 3].min()) < 250
        if has_alpha:
            fg_core = eroded2
        else:
            rim = eroded2 & ~inner
            fg_core = inner | (rim & (np.abs(rgb.astype(np.float32) - bg).max(axis=-1) > 22.0))
        if not fg_core.any():
            fg_core = ndi.binary_erosion(fg, iterations=1)
        if not fg_core.any():
            fg_core = fg
        iy, ix = ndi.distance_transform_edt(~fg_core, return_distances=False, return_indices=True)
        filled_views[nm] = rgb[iy, ix, :3]
        has_fg = fg.any(axis=0)
        top_rows_orig[nm] = np.where(has_fg, np.argmax(fg, axis=0), y0).astype(np.float64)

    # Build panel 5 (panel 5 = lower horizontal decks: hood, scoop top, trunk, wing; panel 6 = upper
    # cabin roof) using height-separated shoulder-propagated top-down tiles so grazing flat upward
    # exterior surfaces avoid ceiling glare and intake bleed without overwriting raked cabin glass
    # (windshield / rear window, which are well-conditioned in front/rear views) or cross-bleeding
    # two-tone roofs onto lower fenders.
    # Protect raked front windshields (including low-cowl / tall-roof-pod cars where the base sits
    # around y_q=0.08) and shallow fastback rear windows inside the cabin greenhouse from top-tile
    # overwrite so cabin glass stays on well-conditioned front/rear views.
    front_glass_zone = (fc_q[:, 1] > 0.06) & (fc_q[:, 0] < 0.24) & vis[:, 2] & (dots[:, 2] >= 0.20)
    rear_glass_zone = (fc_q[:, 1] > 0.08) & (fc_q[:, 0] > -0.36) & (fc_q[:, 0] < 0.0) & vis[:, 3] & (dots[:, 3] >= 0.16)
    cabin_slope = front_glass_zone | rear_glass_zone
    # Keep lower bumper/grille/headlamp/diffuser horizontal shelves (y_q <= -0.01) on their facing
    # end views so panel 5 body paint never bleeds into headlamp lenses or lower grille bezels.
    top_deck_elig = sky_open_all & (fc_q[:, 1] > -0.01) & ~cabin_slope
    flat_top = top_deck_elig & (fn[:, 1] > 0.70) & (max_vis_dot < 0.62)
    # Close isolated upward-crest glare islands (where raw mesh noise dips fn.y slightly below 0.70
    # inside a surrounding panel-5 hood/fender deck) by majority-filling edge-adjacent faces that
    # remain sky-open upward surfaces above the lower-trim floor.
    if flat_top.any():
        grow_elig = top_deck_elig & (fn[:, 1] > 0.52)
        e01 = np.sort(idx[:, [0, 1]], axis=1)
        e12 = np.sort(idx[:, [1, 2]], axis=1)
        e20 = np.sort(idx[:, [2, 0]], axis=1)
        all_e = np.vstack([e01, e12, e20])
        f_of_e = np.tile(np.arange(n_faces, dtype=np.int64), 3)
        ek = all_e[:, 0].astype(np.int64) * len(pos) + all_e[:, 1].astype(np.int64)
        ord_e = np.argsort(ek)
        ek_s, fe_s = ek[ord_e], f_of_e[ord_e]
        same = ek_s[1:] == ek_s[:-1]
        # Skip non-manifold triples if any by keeping pure pairs (same & not adjacent same)
        pair_m = same.copy()
        if len(pair_m) > 1:
            dup3 = same[:-1] & same[1:]
            pair_m[:-1][dup3] = False
            pair_m[1:][dup3] = False
        fa = fe_s[:-1][pair_m]
        fb = fe_s[1:][pair_m]
        for _ in range(6):
            cnt = np.zeros(n_faces, dtype=np.int8)
            np.add.at(cnt, fa, flat_top[fb].astype(np.int8))
            np.add.at(cnt, fb, flat_top[fa].astype(np.int8))
            add = (~flat_top) & grow_elig & (cnt >= 2)
            if not add.any():
                break
            flat_top[add] = True
    side_dot = np.maximum(np.where(vis[:, 0], dots[:, 0], -1.0), np.where(vis[:, 1], dots[:, 1], -1.0))
    outer_fender = (
        (side_dot >= 0.65)
        & (fn[:, 1] >= -0.05) & (fn[:, 1] <= 0.35)
        & (np.abs(fc_q[:, 2]) > 0.36)
        & (fc_q[:, 1] > -0.16) & (fc_q[:, 1] < 0.02)
        & (fc_q[:, 0] >= -0.20) & (fc_q[:, 0] <= 0.12)
    )
    roof_rail = (
        (side_dot >= 0.40)
        & (fn[:, 1] >= -0.05) & (fn[:, 1] <= 0.65)
        & (fc_q[:, 1] > 0.34)
        & (np.abs(fc_q[:, 2]) > 0.18)
        & (fc_q[:, 0] > -0.32) & (fc_q[:, 0] < 0.22)
    )

    def _build_top_layer(seed_mask, *, clamp_band=False):
        sd_idx = np.flatnonzero(seed_mask)
        if len(sd_idx) < 8:
            return None
        fc_mm = (P_mm[idx[:, 0]] + P_mm[idx[:, 1]] + P_mm[idx[:, 2]]) / 3.0
        sd_view = np.where(
            np.where(vis[sd_idx, 0], dots[sd_idx, 0], -1.0) >= np.where(vis[sd_idx, 1], dots[sd_idx, 1], -1.0),
            0, 1,
        )
        sd_rgb = np.zeros((len(sd_idx), 3), dtype=np.float32)
        for vi, nm in ((0, 'left'), (1, 'right')):
            m_s = sd_view == vi
            if not m_s.any():
                continue
            fi = sd_idx[m_s]
            im_s = filled_views[nm]
            im_h, im_w = im_s.shape[:2]
            _, _, (bx0, by0, bx1, by1) = views[nm]
            bh = max(by1 - by0, 1.0)
            cam = cams[nm]
            if cam is not None:
                u_o, v_o = cam.proj(fc_mm[fi])
            else:
                u_n = 0.5 - fc_q[fi, 0] if nm == 'left' else 0.5 + fc_q[fi, 0]
                v_n = 0.5 - fc_q[fi, 1]
                u_o = bx0 + 0.5 + np.clip(u_n, 0.0, 1.0) * max(bx1 - bx0 - 1.0, 1.0)
                v_o = by0 + 0.5 + np.clip(v_n, 0.0, 1.0) * max(by1 - by0 - 1.0, 1.0)
            ux = np.clip(np.round(u_o).astype(int), 0, im_w - 1)
            if clamp_band:
                # Stay below the 2-4 px studio ceiling glint and above side-window weatherstrip/glass.
                inset_lo = max(3.5, 0.025 * bh)
                inset_hi = max(8.0, 0.048 * bh)
                v_safe = np.clip(v_o, top_rows_orig[nm][ux] + inset_lo, top_rows_orig[nm][ux] + inset_hi)
            else:
                v_safe = np.maximum(v_o, top_rows_orig[nm][ux] + 3.0)
            vy = np.clip(np.round(v_safe).astype(int), 0, im_h - 1)
            sd_rgb[m_s] = im_s[vy, ux]
        tw, th = 192, 112
        gx = np.clip(((fc_q[sd_idx, 0] + 0.5) * (tw - 1)).astype(int), 0, tw - 1)
        gz = np.clip(((fc_q[sd_idx, 2] + 0.5) * (th - 1)).astype(int), 0, th - 1)
        cell_id = gz * tw + gx
        top_y = np.full(th * tw, -10.0, dtype=np.float64)
        np.maximum.at(top_y, cell_id, fc_q[sd_idx, 1])
        near_top = fc_q[sd_idx, 1] >= (top_y[cell_id] - 0.06)
        top_rgb = np.zeros((th * tw, 3), dtype=np.float32)
        top_cnt = np.zeros(th * tw, dtype=np.int32)
        for ch in range(3):
            np.add.at(top_rgb[:, ch], cell_id[near_top], sd_rgb[near_top, ch])
        np.add.at(top_cnt, cell_id[near_top], 1)
        valid = top_cnt > 0
        if not valid.any():
            return None
        top_grid = np.zeros((th, tw, 3), dtype=np.float32)
        top_grid.reshape(-1, 3)[valid] = top_rgb[valid] / top_cnt[valid, None]
        valid2d = valid.reshape(th, tw)
        tiy, tix = ndi.distance_transform_edt(~valid2d, return_distances=False, return_indices=True)
        filled_top = top_grid[tiy, tix].copy()
        for _ in range(35):
            sm = np.stack([ndi.uniform_filter(filled_top[..., ch], size=5) for ch in range(3)], axis=-1)
            filled_top[~valid2d] = sm[~valid2d]
        filled_top = np.stack([ndi.gaussian_filter(filled_top[..., ch], sigma=3.0) for ch in range(3)], axis=-1)
        return Image.fromarray(np.clip(filled_top, 0, 255).astype(np.uint8)).resize((1024, 112), Image.Resampling.LANCZOS)

    top_lower_im = None
    top_upper_im = None
    if flat_top.any():
        top_lower_im = _build_top_layer(outer_fender, clamp_band=False)
        top_upper_im = _build_top_layer(roof_rail, clamp_band=True)
        upper_roof_zone = (fc_q[:, 1] > 0.30) & (fc_q[:, 0] > -0.32) & (fc_q[:, 0] < 0.22)
        if top_lower_im is not None:
            face_view[flat_top & ~upper_roof_zone] = 5
        if top_upper_im is not None:
            face_view[flat_top & upper_roof_zone] = 6

    if report_out is not None:
        report_out['view_reg_mm'] = reg_mm_map
        report_out['view_faces'] = {nm: int((face_view == i).sum()) for i, nm in enumerate(names)}
        report_out['occluded_dark_faces'] = int((face_view == 4).sum())
        report_out['top_propagated_faces'] = int(((face_view == 5) | (face_view == 6)).sum())
        report_out['top_lower_faces'] = int((face_view == 5).sum())
        report_out['top_roof_faces'] = int((face_view == 6).sum())

    split, new_idx = np.unique((idx + face_view[:, None] * len(pos)).ravel(), return_inverse=True)
    src_v = split % len(pos)
    panel = split // len(pos)
    qc = q[src_v]
    P_mm_s = P_mm[src_v]
    nc = nrm[src_v]

    # Power-of-two 2048x1024 atlas: four 1024x448 view tiles (y=0..896), a 2048x112 shoulder-propagated
    # top-down tile (y=896..1008) for grazing flat upward paint, and a 16 px dark charcoal strip
    # (y=1008..1024) for genuinely occluded interior/wheel-well/underbody faces.
    tile_w, tile_h = 1024, 448
    atlas = Image.new('RGB', (2048, 1024), (28, 30, 34))
    uv = np.empty((len(split), 2), dtype=np.float64)

    for i, nm in enumerate(names):
        _, _, (x0, y0, x1, y1) = views[nm]
        filled = Image.fromarray(filled_views[nm])
        top_row = top_rows_orig[nm]
        im_w, im_h = filled.size
        sx, sy = tile_w / im_w, tile_h / im_h
        if (im_w, im_h) != (tile_w, tile_h):
            filled = filled.resize((tile_w, tile_h), Image.Resampling.LANCZOS)
        bx0, by0, bx1, by1 = x0 * sx, y0 * sy, x1 * sx, y1 * sy
        ox, oy = (i % 2) * tile_w, (i // 2) * tile_h
        atlas.paste(filled, (ox, oy))

        sel = panel == i
        if not np.any(sel):
            continue
        cam = cams[nm]
        if cam is not None:
            u_orig, v_orig = cam.proj(P_mm_s[sel])
            u_px = u_orig * sx
            v_px = v_orig * sy
        else:
            if nm == 'left':
                u_norm = 0.5 - qc[sel, 0]
            elif nm == 'right':
                u_norm = 0.5 + qc[sel, 0]
            elif nm == 'front':
                u_norm = 0.5 - qc[sel, 2]
            else:  # rear
                u_norm = 0.5 + qc[sel, 2]
            v_norm = 0.5 - qc[sel, 1]
            bw = max(bx1 - bx0 - 1.0, 1.0)
            bh = max(by1 - by0 - 1.0, 1.0)
            u_px = bx0 + 0.5 + np.clip(u_norm, 0.0, 1.0) * bw
            v_px = by0 + 0.5 + np.clip(v_norm, 0.0, 1.0) * bh

        # Upward-facing roof/fender crest surfaces on side views sit at a grazing silhouette edge
        # where the topmost 2–5 px are studio ceiling glint or backdrop anti-aliasing.
        if nm in ('left', 'right'):
            grazing_up = nc[sel, 1] > 0.55
            if np.any(grazing_up):
                col_orig = np.clip(np.round(u_px[grazing_up] / sx).astype(int), 0, im_w - 1)
                bh = max(by1 - by0 - 1.0, 1.0)
                inset_px = max(5.0, 0.028 * bh)
                min_v_px = top_row[col_orig] * sy + inset_px
                v_px[grazing_up] = np.maximum(v_px[grazing_up], min_v_px)

        uv[sel, 0] = (ox + np.clip(u_px, 0.5, tile_w - 0.5)) / 2048.0
        uv[sel, 1] = (oy + np.clip(v_px, 0.5, tile_h - 0.5)) / 1024.0

    if top_lower_im is not None:
        atlas.paste(top_lower_im, (0, 896))
        top_sel = panel == 5
        if np.any(top_sel):
            u_top = 1.5 + np.clip(qc[top_sel, 0] + 0.5, 0.0, 1.0) * (1024.0 - 3.0)
            v_top = 896.0 + 1.5 + np.clip(qc[top_sel, 2] + 0.5, 0.0, 1.0) * (112.0 - 3.0)
            uv[top_sel, 0] = u_top / 2048.0
            uv[top_sel, 1] = v_top / 1024.0

    if top_upper_im is not None:
        atlas.paste(top_upper_im, (1024, 896))
        roof_sel = panel == 6
        if np.any(roof_sel):
            u_top = 1024.0 + 1.5 + np.clip(qc[roof_sel, 0] + 0.5, 0.0, 1.0) * (1024.0 - 3.0)
            v_top = 896.0 + 1.5 + np.clip(qc[roof_sel, 2] + 0.5, 0.0, 1.0) * (112.0 - 3.0)
            uv[roof_sel, 0] = u_top / 2048.0
            uv[roof_sel, 1] = v_top / 1024.0

    occ = panel == 4
    if np.any(occ):
        uv[occ, 0] = 0.5
        uv[occ, 1] = 1016.0 / 1024.0

    png_buf = io.BytesIO()
    atlas.save(png_buf, format='PNG')
    return pos[src_v], nrm[src_v], uv, new_idx.reshape(-1, 3).astype(np.int64), png_buf.getvalue()


def fallback_triplanar_uv_and_png(pos, nrm):
    """Deterministic finite tri-planar UVs + 64x64 neutral grey PNG when bare geometry has no views."""
    lo = pos.min(axis=0)
    ext = np.maximum(np.ptp(pos, axis=0), 1e-9)
    q = (pos - lo) / ext
    an = np.abs(nrm)
    dom = np.argmax(an, axis=1)
    uv = np.empty((len(pos), 2), dtype=np.float64)
    m0 = dom == 0
    m1 = dom == 1
    m2 = dom == 2
    uv[m0, 0], uv[m0, 1] = q[m0, 2], 1.0 - q[m0, 1]
    uv[m1, 0], uv[m1, 1] = q[m1, 0], q[m1, 2]
    uv[m2, 0], uv[m2, 1] = q[m2, 0], 1.0 - q[m2, 1]
    uv = np.clip(uv, 0.0, 1.0)
    im = Image.new('RGB', (64, 64), (184, 184, 184))
    buf = io.BytesIO()
    im.save(buf, format='PNG')
    return uv, buf.getvalue()


def write_canonical_glb(out_path, pos, nrm, uv, idx, base_png, mr_png=None, mat_factors=None, extras=None):
    pos_f = np.ascontiguousarray(pos, dtype=np.float32)
    nrm_f = np.ascontiguousarray(nrm, dtype=np.float32)
    uv_f = np.ascontiguousarray(uv, dtype=np.float32)
    idx_u = np.ascontiguousarray(idx.ravel(), dtype=np.uint32)

    buf = bytearray()
    views = []

    def put(data):
        while len(buf) % 4:
            buf.append(0)
        off = len(buf)
        buf.extend(data)
        views.append({'buffer': 0, 'byteOffset': off, 'byteLength': len(data)})
        while len(buf) % 4:
            buf.append(0)
        return len(views) - 1

    accessors = []

    def add_acc(arr, kind, comp_type):
        bv = put(arr.tobytes())
        a = {
            'bufferView': bv,
            'count': int(len(arr)),
            'componentType': comp_type,
            'type': kind,
        }
        if kind == 'SCALAR':
            a['min'] = [int(arr.min())]
            a['max'] = [int(arr.max())]
        else:
            a['min'] = [float(x) for x in arr.min(axis=0)]
            a['max'] = [float(x) for x in arr.max(axis=0)]
        accessors.append(a)
        return len(accessors) - 1

    pos_acc = add_acc(pos_f, 'VEC3', 5126)
    nrm_acc = add_acc(nrm_f, 'VEC3', 5126)
    uv_acc = add_acc(uv_f, 'VEC2', 5126)
    idx_acc = add_acc(idx_u, 'SCALAR', 5125)

    images = [{'bufferView': put(base_png), 'mimeType': 'image/png'}]
    textures = [{'source': 0}]
    pbr = {
        'baseColorTexture': {'index': 0},
        'metallicFactor': float((mat_factors or {}).get('metallicFactor', 0.0)),
        'roughnessFactor': float((mat_factors or {}).get('roughnessFactor', 0.5)),
    }
    if mr_png is not None:
        images.append({'bufferView': put(mr_png), 'mimeType': 'image/png'})
        textures.append({'source': 1})
        pbr['metallicRoughnessTexture'] = {'index': 1}

    asset = {'version': '2.0', 'generator': 'voxelwright canonical_import.py (#1970)'}
    if extras:
        asset['extras'] = extras

    gltf = {
        'asset': asset,
        'scene': 0,
        'scenes': [{'nodes': [0]}],
        'nodes': [{'name': 'body', 'mesh': 0}],
        'meshes': [{
            'name': 'body',
            'primitives': [{
                'attributes': {
                    'POSITION': pos_acc,
                    'NORMAL': nrm_acc,
                    'TEXCOORD_0': uv_acc,
                },
                'indices': idx_acc,
                'material': 0,
            }],
        }],
        'materials': [{'name': 'body', 'pbrMetallicRoughness': pbr}],
        'textures': textures,
        'images': images,
        'accessors': accessors,
        'bufferViews': views,
        'buffers': [{'byteLength': len(buf)}],
    }

    js = json.dumps(gltf, separators=(',', ':')).encode('utf-8')
    if len(js) % 4:
        js += b' ' * (4 - (len(js) % 4))
    total = 12 + 8 + len(js) + 8 + len(buf)
    header = struct.pack('<4s3I4s', b'glTF', 2, total, len(js), b'JSON')
    bin_head = struct.pack('<I4s', len(buf), b'BIN\0')
    out_p = Path(out_path)
    out_p.parent.mkdir(parents=True, exist_ok=True)
    tmp = out_p.with_suffix(out_p.suffix + f'.{os.getpid()}.part')
    try:
        with tmp.open('wb') as f:
            f.write(header)
            f.write(js)
            f.write(bin_head)
            f.write(buf)
        tmp.replace(out_p)
    except Exception:
        tmp.unlink(missing_ok=True)
        raise


def canonicalize(in_path, out_path, *, views_dir=None, nose='auto', up='auto', strip_inner='off', min_faces=0, report_path=None):
    t0 = time.monotonic()
    J, B = parse_glb(in_path)
    geom = extract_primary_geometry(J, B)
    pos, idx, nrm, uv = geom['pos'], geom['idx'], geom['nrm'], geom['uv']

    # Drop degenerate/non-finite triangles and compact vertices.
    tri = pos[idx]
    finite_tri = np.isfinite(tri).all(axis=(1, 2))
    area2 = np.linalg.norm(np.cross(tri[:, 1] - tri[:, 0], tri[:, 2] - tri[:, 0]), axis=1)
    distinct = (idx[:, 0] != idx[:, 1]) & (idx[:, 1] != idx[:, 2]) & (idx[:, 0] != idx[:, 2])
    keep_tri = finite_tri & distinct & (area2 > 1e-18)
    dropped_degenerate = int((~keep_tri).sum())
    idx = idx[keep_tri]
    if not len(idx):
        raise ValueError(f'{in_path}: no valid non-degenerate triangles remain')

    used, inv = np.unique(idx.ravel(), return_inverse=True)
    pos = pos[used]
    idx = inv.reshape(-1, 3)
    if nrm is not None:
        nrm = nrm[used]
    if uv is not None:
        uv = uv[used]

    # Detect canonical rotation and apply to centered positions and normals.
    R, basis_info = detect_canonical_basis(pos, up_spec=up, nose_spec=nose, views_dir=views_dir)
    center = 0.5 * (pos.min(axis=0) + pos.max(axis=0))
    pos = (pos - center) @ R
    if nrm is not None:
        nrm = nrm @ R

    # Verify outward winding via outside-in raycasts.
    probe = probe_outer_surface(pos, idx)
    flipped_winding = False
    if probe['hits'] > 0 and probe['outward_hit_share'] < 0.5:
        idx = idx[:, [0, 2, 1]]
        flipped_winding = True
        probe = probe_outer_surface(pos, idx)

    # Optionally strip double-walled inner shell & interior baffles (auto triggers when thin_second_hit_share > 0.35).
    inner_strip_stats = None
    do_strip = (strip_inner == 'force') or (strip_inner == 'auto' and probe['thin_second_hit_share'] > 0.35)
    if do_strip:
        keep_mask, inner_strip_stats = strip_inner_shell(pos, idx)
        idx = idx[keep_mask]
        used2, inv2 = np.unique(idx.ravel(), return_inverse=True)
        pos = pos[used2]
        idx = inv2.reshape(-1, 3)
        if nrm is not None:
            nrm = nrm[used2]
        if uv is not None:
            uv = uv[used2]
        probe = probe_outer_surface(pos, idx)

    # Optionally refine coarse bare/projected local outer shells via exact midpoint subdivision so
    # downstream bilateral normal fairing has dense vertices along curved panels without moving geometry.
    # Never drop UVs on an input whose own texture is being preserved.
    base_png = geom['base_png']
    mr_png = geom['mr_png']
    preserving_uv = uv is not None and len(uv) == len(pos) and bool(np.all(np.isfinite(uv))) and base_png is not None
    subdiv_stats = None
    if min_faces > 0 and len(idx) < min_faces and not preserving_uv:
        faces_before = int(len(idx))
        passes = 0
        while len(idx) < min_faces and passes < 2:
            pos, idx = subdivide_midpoint(pos, idx)
            passes += 1
        nrm = None
        uv = None
        subdiv_stats = {'passes': passes, 'faces_before': faces_before, 'faces_after': int(len(idx))}

    # Ensure finite, unit-length, outward-aligned normals.
    recomputed_normals = False
    need_nrm = nrm is None
    if not need_nrm:
        ln2 = np.sum(nrm * nrm, axis=1)
        if not np.all(np.isfinite(nrm)) or np.any((ln2 < 0.25) | (ln2 > 4.0)):
            need_nrm = True
        else:
            nrm = nrm / np.sqrt(ln2)[:, None]
            fn = np.cross(pos[idx[:, 1]] - pos[idx[:, 0]], pos[idx[:, 2]] - pos[idx[:, 0]])
            vn = nrm[idx].mean(axis=1)
            align = float(np.mean(np.einsum('ij,ij->i', fn, vn) > 0))
            if align < 0.5:
                nrm = -nrm
                align = 1.0 - align
            if align < 0.85:
                need_nrm = True
    if need_nrm:
        nrm = compute_vertex_normals(pos, idx)
        recomputed_normals = True

    # Ensure valid UVs and embedded PNG base colour.
    projection_info = None
    has_valid_uv = uv is not None and len(uv) == len(pos) and bool(np.all(np.isfinite(uv)))
    if has_valid_uv and base_png is not None:
        texture_source = 'preserved_reencoded_png' if geom['tex_reencoded'] else 'preserved_png'
    elif views_dir is not None and all((Path(views_dir) / f'{v}.png').is_file() for v in ('left', 'right', 'front', 'rear')):
        projection_info = {}
        pos, nrm, uv, idx, base_png = project_four_views(pos, nrm, idx, views_dir, report_out=projection_info)
        mr_png = None
        texture_source = 'projected_4view_png'
    else:
        uv, base_png = fallback_triplanar_uv_and_png(pos, nrm)
        mr_png = None
        texture_source = 'fallback_neutral_png'

    # Final safety assertions matching source-fair.mjs:154-158 and glbio.py:32.
    ln2 = np.sum(nrm.astype(np.float32) ** 2, axis=1)
    assert np.all(np.isfinite(pos)) and np.all(np.isfinite(uv)), 'non-finite position or UV'
    assert np.all((ln2 > 0.8) & (ln2 < 1.2)), 'vertex normal not unit length'

    vol = signed_volume(pos, idx)
    topo = topology_stats(pos, idx)
    ext = np.ptp(pos, axis=0)
    canon_meta = {
        'frame': '+X_forward_+Y_up_+Z_right',
        'source_to_canonical': basis_info['source_to_canonical'],
        'texture_source': texture_source,
    }
    write_canonical_glb(
        out_path, pos, nrm, uv, idx, base_png,
        mr_png=mr_png, mat_factors=geom['mat_factors'],
        extras={'voxelwrightCanonical': canon_meta},
    )

    report = {
        'input': str(in_path),
        'output': str(out_path),
        'frame': '+X_forward_+Y_up_+Z_right',
        'basis': basis_info,
        'vertices': int(len(pos)),
        'triangles': int(len(idx)),
        'dropped_degenerate_triangles': dropped_degenerate,
        'input_nodes': geom['input_nodes'],
        'input_primitives': geom['input_primitives'],
        'merged_primitives': geom['merged_primitives'],
        'dropped_primitives': geom['dropped_primitives'],
        'had_node_transform': geom['had_node_transform'],
        'flipped_winding': flipped_winding,
        'inner_shell_stripped': inner_strip_stats,
        'subdivided': subdiv_stats,
        'recomputed_normals': recomputed_normals,
        'texture_source': texture_source,
        **({'projection': projection_info} if projection_info else {}),
        'bounds_extents': [round(float(x), 6) for x in ext],
        'signed_volume': round(vol, 6),
        'outer_probe': probe,
        'topology': topo,
        'seconds': round(time.monotonic() - t0, 3),
    }
    if report_path:
        rp = Path(report_path)
        rp.parent.mkdir(parents=True, exist_ok=True)
        rp.write_text(json.dumps(report, indent=2) + '\n')
    return report


def _make_synthetic_car_box():
    """Closed car-proportioned prism in canonical frame (+X nose lower than -X rear, +Y up, +Z right)."""
    # 8-vertex wedge-topped car body: X in [-2.3, +2.3], Z in [-1.0, +1.0],
    # bottom Y=0, rear top Y=1.40, front bonnet top Y=0.85 so nose is unambiguously +X.
    verts = np.array([
        [-2.3, 0.0, -1.0],  # 0 rear-bot-left
        [ 2.3, 0.0, -1.0],  # 1 front-bot-left
        [ 2.3, 0.0,  1.0],  # 2 front-bot-right
        [-2.3, 0.0,  1.0],  # 3 rear-bot-right
        [-2.3, 1.4, -0.8],  # 4 rear-top-left (narrower greenhouse)
        [ 2.3, 0.85, -0.8], # 5 front-top-left (lower bonnet)
        [ 2.3, 0.85,  0.8], # 6 front-top-right
        [-2.3, 1.4,  0.8],  # 7 rear-top-right
    ], dtype=np.float64)
    # Outward CCW faces (verified right-handed: cross(v1-v0, v2-v0) points outward)
    faces = np.array([
        [0, 1, 2], [0, 2, 3],  # bottom (-Y)
        [4, 7, 6], [4, 6, 5],  # top (+Y)
        [0, 4, 5], [0, 5, 1],  # left (-Z)
        [3, 2, 6], [3, 6, 7],  # right (+Z)
        [1, 5, 6], [1, 6, 2],  # front (+X)
        [0, 3, 7], [0, 7, 4],  # rear (-X)
    ], dtype=np.int64)
    # Subdivide once so raycasts hit cleanly and vertices have non-trivial normals
    for _ in range(2):
        new_f = []
        vlist = verts.tolist()
        mid_cache = {}
        def mid(a, b):
            k = (min(a, b), max(a, b))
            if k not in mid_cache:
                mid_cache[k] = len(vlist)
                vlist.append(((verts[a] + verts[b]) * 0.5).tolist())
            return mid_cache[k]
        for a, b, c in faces:
            ab, bc, ca = mid(a, b), mid(b, c), mid(c, a)
            new_f.extend([[a, ab, ca], [ab, b, bc], [ca, bc, c], [ab, bc, ca]])
        verts = np.array(vlist, dtype=np.float64)
        faces = np.array(new_f, dtype=np.int64)
    return verts, faces


def selftest():
    """Unit & regression tests for canonical_import.py."""
    sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
    import glbio

    with tempfile.TemporaryDirectory(prefix='vw-canon-') as td:
        td = Path(td)
        v_can, f_can = _make_synthetic_car_box()
        n_can = compute_vertex_normals(v_can, f_can)
        uv_can, png_bytes = fallback_triplanar_uv_and_png(v_can, n_can)
        # Ensure our test prism is outward-wound
        assert signed_volume(v_can, f_can) > 0, 'test prism must have positive signed volume'

        # 1. X-aligned vs Z-aligned (-Z nose, Pixal3D convention) vs +Z nose vs -X nose vs Z-up
        rotations = {
            'canon_pos_x': np.eye(3),
            'pixal_neg_z': np.array([[0, 0,  1], [0, 1, 0], [-1, 0, 0]], dtype=np.float64),  # canon -> -Z nose
            'alt_pos_z':   np.array([[0, 0, -1], [0, 1, 0], [ 1, 0, 0]], dtype=np.float64),  # canon -> +Z nose
            'alt_neg_x':   np.array([[-1, 0, 0], [0, 1, 0], [0, 0, -1]], dtype=np.float64),  # canon -> -X nose
            'z_up_pos_x':  np.array([[1, 0, 0], [0, 0, -1], [0, 1, 0]], dtype=np.float64),   # Z-up (+Z up, +X nose)
        }
        # Note: v_rot = v_can @ M_c2s.T; verify det == +1 for all test rotations.
        ref_pos = None
        for tag, M in rotations.items():
            assert abs(np.linalg.det(M) - 1.0) < 1e-9
            vr = (v_can + np.array([1.25, -0.4, 0.7])) @ M.T
            nr = n_can @ M.T
            in_p = td / f'in_{tag}.glb'
            out_p = td / f'out_{tag}.glb'
            write_canonical_glb(in_p, vr, nr, uv_can, f_can, png_bytes)
            rep = canonicalize(in_p, out_p)
            m = glbio.read(str(out_p))
            assert m['single_local'], f'{tag}: single_local must be True'
            ext = np.ptp(m['pos'], axis=0)
            assert ext[0] > ext[2] > ext[1], f'{tag}: canonical extents must satisfy X > Z > Y, got {ext}'
            assert rep['outer_probe']['outward_hit_share'] > 0.99, f'{tag}: outward_hit_share failed'
            # Check vertex-by-vertex equivalence against canonical X-aligned output!
            if ref_pos is None:
                ref_pos = m['pos']
            else:
                diff = float(np.max(np.abs(m['pos'] - ref_pos)))
                assert diff < 1e-4, f'{tag}: canonicalized vertices drifted by {diff} from X-aligned reference'
            print(f'  ok   canonical_import {tag}: {rep["basis"]["source_to_canonical"]} max_diff={0.0 if ref_pos is m["pos"] else diff:.2e}')

        # 2. Inverted winding + WebP texture + multi-node TRS transform -> repaired, PNG, single_local
        in_bad = td / 'in_bad.glb'
        out_bad = td / 'out_bad.glb'
        webp_buf = io.BytesIO()
        Image.new('RGB', (32, 32), (200, 40, 40)).save(webp_buf, format='WEBP')
        webp_bytes = webp_buf.getvalue()
        # Write a 2-node GLB with 90-deg Y rotation in node TRS, inverted winding, WebP image via EXT_texture_webp
        v_raw = v_can.astype(np.float32)
        n_raw = (-n_can).astype(np.float32)
        f_inv = f_can[:, [0, 2, 1]].astype(np.uint32).ravel()
        uv_raw = uv_can.astype(np.float32)
        buf = bytearray()
        bvs = []
        def put(d):
            while len(buf) % 4: buf.append(0)
            o = len(buf); buf.extend(d); bvs.append({'buffer': 0, 'byteOffset': o, 'byteLength': len(d)})
            while len(buf) % 4: buf.append(0)
            return len(bvs) - 1
        accs = [
            {'bufferView': put(v_raw.tobytes()), 'count': len(v_raw), 'componentType': 5126, 'type': 'VEC3', 'min': v_raw.min(0).tolist(), 'max': v_raw.max(0).tolist()},
            {'bufferView': put(n_raw.tobytes()), 'count': len(n_raw), 'componentType': 5126, 'type': 'VEC3'},
            {'bufferView': put(uv_raw.tobytes()), 'count': len(uv_raw), 'componentType': 5126, 'type': 'VEC2'},
            {'bufferView': put(f_inv.tobytes()), 'count': len(f_inv), 'componentType': 5125, 'type': 'SCALAR'},
        ]
        img_bv = put(webp_bytes)
        j_bad = {
            'asset': {'version': '2.0'},
            'extensionsUsed': ['EXT_texture_webp'],
            'extensionsRequired': ['EXT_texture_webp'],
            'scene': 0, 'scenes': [{'nodes': [0]}],
            'nodes': [
                {'name': 'world', 'rotation': [0.0, math.sqrt(0.5), 0.0, math.sqrt(0.5)], 'translation': [3.0, 2.0, -1.0], 'children': [1]},
                {'name': 'geometry_0', 'mesh': 0},
            ],
            'meshes': [{'primitives': [{'attributes': {'POSITION': 0, 'NORMAL': 1, 'TEXCOORD_0': 2}, 'indices': 3, 'material': 0}]}],
            'materials': [{'pbrMetallicRoughness': {'baseColorTexture': {'index': 0}}}],
            'textures': [{'extensions': {'EXT_texture_webp': {'source': 0}}}],
            'images': [{'bufferView': img_bv, 'mimeType': 'image/webp'}],
            'accessors': accs, 'bufferViews': bvs, 'buffers': [{'byteLength': len(buf)}],
        }
        js = json.dumps(j_bad).encode('utf-8')
        js += b' ' * (-len(js) % 4)
        in_bad.write_bytes(struct.pack('<4s3I4s', b'glTF', 2, 28 + len(js) + len(buf), len(js), b'JSON') + js + struct.pack('<I4s', len(buf), b'BIN\0') + bytes(buf))
        rep_bad = canonicalize(in_bad, out_bad)
        assert rep_bad['flipped_winding'], 'inverted winding must be detected and flipped'
        assert rep_bad['texture_source'] == 'preserved_reencoded_png', f'WebP must be re-encoded to PNG, got {rep_bad["texture_source"]}'
        assert rep_bad['had_node_transform'], 'TRS node transform must be baked'
        J_out, _ = parse_glb(out_bad)
        assert 'extensionsUsed' not in J_out and J_out['images'][0]['mimeType'] == 'image/png'
        m_bad = glbio.read(str(out_bad))
        assert m_bad['single_local'] and float(np.max(np.abs(m_bad['pos'] - ref_pos))) < 1e-4
        print('  ok   canonical_import bad-input: baked TRS, flipped winding, WebP->PNG, single_local=True')

        # 3. Bare geometry (no NORMAL, no TEXCOORD_0, no material/image) + 4-view projection
        vdir = td / 'views'
        vdir.mkdir()
        colors = {'left': (220, 30, 30), 'right': (30, 220, 30), 'front': (30, 30, 220), 'rear': (220, 220, 30)}
        for nm, rgb in colors.items():
            im = Image.new('RGBA', (256, 128), (0, 0, 0, 0))
            arr = np.asarray(im).copy()
            # Car silhouette box with lower nose on image-left in left.png
            if nm == 'left':
                arr[56:112, 20:110] = (*rgb, 255)   # bonnet (lower)
                arr[24:112, 110:236] = (*rgb, 255) # cabin/rear (higher)
            else:
                arr[30:112, 24:232] = (*rgb, 255)
            Image.fromarray(arr).save(vdir / f'{nm}.png')

        in_bare = td / 'in_bare.glb'
        out_bare = td / 'out_bare.glb'
        # Rotate bare mesh to Z-longitudinal with nose at -Z
        vb = (v_can @ rotations['pixal_neg_z'].T).astype(np.float32)
        fb = f_can.astype(np.uint32).ravel()
        buf2 = bytearray(); bvs2 = []
        def put2(d):
            while len(buf2) % 4: buf2.append(0)
            o = len(buf2); buf2.extend(d); bvs2.append({'buffer': 0, 'byteOffset': o, 'byteLength': len(d)})
            while len(buf2) % 4: buf2.append(0)
            return len(bvs2) - 1
        j_bare = {
            'asset': {'version': '2.0'},
            'scene': 0, 'scenes': [{'nodes': [0]}], 'nodes': [{'mesh': 0}],
            'meshes': [{'primitives': [{'attributes': {'POSITION': 0}, 'indices': 1}]}],
            'accessors': [
                {'bufferView': put2(vb.tobytes()), 'count': len(vb), 'componentType': 5126, 'type': 'VEC3', 'min': vb.min(0).tolist(), 'max': vb.max(0).tolist()},
                {'bufferView': put2(fb.tobytes()), 'count': len(fb), 'componentType': 5125, 'type': 'SCALAR'},
            ],
            'bufferViews': bvs2, 'buffers': [{'byteLength': len(buf2)}],
        }
        js2 = json.dumps(j_bare).encode('utf-8'); js2 += b' ' * (-len(js2) % 4)
        in_bare.write_bytes(struct.pack('<4s3I4s', b'glTF', 2, 28 + len(js2) + len(buf2), len(js2), b'JSON') + js2 + struct.pack('<I4s', len(buf2), b'BIN\0') + bytes(buf2))
        rep_bare = canonicalize(in_bare, out_bare, views_dir=vdir)
        assert rep_bare['texture_source'] == 'projected_4view_png'
        assert rep_bare['recomputed_normals']
        m_bare = glbio.read(str(out_bare))
        assert m_bare['single_local'] and 'nrm' in m_bare and 'uv' in m_bare and m_bare['img'].shape == (1024, 2048, 3)
        print('  ok   canonical_import bare-geometry: Z->X via left.png, normals computed, 4-view 2048x1024 PNG projected')

        # 4. Double-walled thin shell + internal cabin baffle -> strip_inner='auto' removes inner wall & baffle
        v_outer = v_can - 0.5 * (v_can.min(0) + v_can.max(0))
        v_inner = v_outer * 0.97  # inner wall ~1.5% inside (inward normals -> reversed winding)
        f_inner = f_can[:, [0, 2, 1]] + len(v_outer)
        v_baffle = v_outer * 0.50  # internal cabin baffle
        f_baffle = f_can + len(v_outer) + len(v_inner)
        v_dw = np.concatenate([v_outer, v_inner, v_baffle], axis=0)
        f_dw = np.concatenate([f_can, f_inner, f_baffle], axis=0)
        n_dw = compute_vertex_normals(v_dw, f_dw)
        uv_dw = np.concatenate([uv_can, uv_can, uv_can], axis=0)
        in_dw = td / 'in_dw.glb'
        out_dw = td / 'out_dw.glb'
        write_canonical_glb(in_dw, v_dw, n_dw, uv_dw, f_dw, png_bytes)
        rep_dw = canonicalize(in_dw, out_dw, strip_inner='auto')
        assert rep_dw['inner_shell_stripped'] is not None, 'double-walled shell must trigger auto inner strip'
        assert rep_dw['triangles'] == len(f_can), f'expected only outer {len(f_can)} tris, got {rep_dw["triangles"]}'
        assert rep_dw['outer_probe']['thin_second_hit_share'] < 0.05
        print(f'  ok   canonical_import strip-inner-shell: {len(f_dw)} -> {rep_dw["triangles"]} tris, thin_second_hit={rep_dw["outer_probe"]["thin_second_hit_share"]}')

        # 5. Roof grazing paint-band inset + halo stripping: blue car with 2-px grey studio fringe on top silhouette
        #    must project blue (not studio grey) onto upward-facing roof vertices.
        vdir_halo = td / 'views_halo'
        vdir_halo.mkdir()
        for nm in ('left', 'right', 'front', 'rear'):
            im_h = np.full((256, 512, 3), 128, dtype=np.uint8)
            im_h[60:200, 60:452] = (40, 95, 195)   # vibrant blue body
            im_h[60:63, 60:452] = (146, 146, 146)  # 3-px anti-aliased grey/white studio top fringe (>14 from bg 128)
            Image.fromarray(im_h).save(vdir_halo / f'{nm}.png')
        out_halo = td / 'out_halo.glb'
        canonicalize(in_bare, out_halo, views_dir=vdir_halo, nose='-z')
        m_halo = glbio.read(str(out_halo))
        pos_h, nrm_h, uv_h, img_h = m_halo['pos'], m_halo['nrm'], m_halo['uv'], m_halo['img']
        roof_sel = nrm_h[:, 1] > 0.7
        assert roof_sel.any()
        px_h = np.clip((uv_h[roof_sel, 0] * img_h.shape[1]).astype(int), 0, img_h.shape[1] - 1)
        py_h = np.clip((uv_h[roof_sel, 1] * img_h.shape[0]).astype(int), 0, img_h.shape[0] - 1)
        med_roof = np.median(img_h[py_h, px_h], axis=0)
        assert float(med_roof[2] - med_roof[0]) > 60.0, f'roof bled grey silhouette halo: median RGB {med_roof.tolist()}'
        print(f'  ok   canonical_import roof-halo: top roof median RGB {med_roof.astype(int).tolist()} (blue preserved, grey fringe stripped)')

        # 6. Mid-grey / gunmetal car on #808080 backdrop (with alpha or dark trim) must keep its interior grey paint
        #    intact rather than having the silhouette-rim halo filter overwrite interior body pixels.
        vdir_grey = td / 'views_grey'
        vdir_grey.mkdir()
        for nm in ('left', 'right', 'front', 'rear'):
            im_g = np.full((256, 512, 3), 128, dtype=np.uint8)
            im_g[60:200, 60:452] = (132, 132, 134)   # mid-grey metallic paint (within 22 of bg 128)
            im_g[60:64, 60:452] = (20, 20, 20)       # dark body trim border so fg mask detects silhouette
            im_g[196:200, 60:452] = (20, 20, 20)
            im_g[60:200, 60:64] = (20, 20, 20)
            im_g[60:200, 448:452] = (20, 20, 20)
            im_g[80:115, 160:350] = (30, 35, 40)     # dark side window
            Image.fromarray(im_g).save(vdir_grey / f'{nm}.png')
        out_grey = td / 'out_grey.glb'
        canonicalize(in_bare, out_grey, views_dir=vdir_grey, nose='-z')
        m_grey = glbio.read(str(out_grey))
        img_g = m_grey['img']
        # Left tile is [0:512, 0:1024]; lower body band around y=300..360, x=250..750 must remain mid-grey (~132), not window dark (30).
        body_patch = img_g[300:360, 250:750]
        med_grey = np.median(body_patch.reshape(-1, 3), axis=0)
        assert float(med_grey[0]) > 110.0, f'interior grey paint was overwritten by halo stripping: median RGB {med_grey.tolist()}'
        print(f'  ok   canonical_import grey-car: interior grey body median RGB {med_grey.astype(int).tolist()} preserved')

        # 7. Midpoint subdivision via --min-faces preserves 0/0 manifold topology, bounds, volume, and symmetry,
        #    and skips textured inputs without --views so existing UVs/textures are never dropped.
        out_sub = td / 'out_sub.glb'
        rep_sub = canonicalize(in_bare, out_sub, views_dir=vdir_halo, nose='-z', min_faces=len(f_can) * 3)
        assert rep_sub['subdivided'] is not None and rep_sub['subdivided']['passes'] == 1
        assert rep_sub['triangles'] == len(f_can) * 4, f'expected 4x faces, got {rep_sub["triangles"]}'
        assert rep_sub['topology'] == {'boundary_edges': 0, 'nonmanifold_edges': 0}, f'subdiv broke topology: {rep_sub["topology"]}'
        assert abs(rep_sub['signed_volume'] - signed_volume(v_can, f_can)) < 1e-4
        out_sub_tex = td / 'out_sub_tex.glb'
        rep_sub_tex = canonicalize(td / 'in_canon_pos_x.glb', out_sub_tex, min_faces=len(f_can) * 3)
        assert rep_sub_tex['subdivided'] is None and rep_sub_tex['texture_source'] == 'preserved_png', (
            f'textured input without --views must not drop UVs: {rep_sub_tex}'
        )
        print(f'  ok   canonical_import subdivide-midpoint: {len(f_can)} -> {rep_sub["triangles"]} tris, topology 0/0 & textured-input guard preserved')

        # 8. Occlusion rejection in project_four_views:
        #    (a) deeply enclosed lower liner, (b) close-spaced thin occluder (5 mm behind outer wall on a 4.6 m car),
        #    and (c) enclosed upper cavity (>62% body height) must ALL map to dark charcoal rather than outer blue paint.
        # Use a clean closed rectangular hull around the inner liners so outer wall Z is exact everywhere.
        bx0, bx1 = -0.5, 0.5
        by0, by1 = 0.0, 0.30
        bz0, bz1 = -0.20, 0.20
        v_hull = np.array([
            [bx0, by0, bz0], [bx1, by0, bz0], [bx1, by1, bz0], [bx0, by1, bz0],
            [bx0, by0, bz1], [bx1, by0, bz1], [bx1, by1, bz1], [bx0, by1, bz1],
        ], dtype=np.float64)
        f_hull = np.array([
            [0, 2, 1], [0, 3, 2],  # -Z
            [4, 5, 6], [4, 6, 7],  # +Z
            [0, 1, 5], [0, 5, 4],  # -Y
            [3, 7, 6], [3, 6, 2],  # +Y
            [0, 4, 7], [0, 7, 3],  # -X
            [1, 2, 6], [1, 6, 5],  # +X
        ], dtype=np.int64)
        z_thin_box = bz1 - (5.0 / 4600.0) * (bx1 - bx0)  # 5 mm behind +Z outer wall on 4.6 m car
        v_occ = np.vstack([
            v_hull,
            # (a) Deep lower liner facing +Z
            np.array([[-0.10, 0.03, 0.10], [0.10, 0.03, 0.10], [0.10, 0.10, 0.10], [-0.10, 0.10, 0.10]], dtype=np.float64),
            # (b) Thin-gap liner 5 mm behind +Z wall, facing +Z
            np.array([[-0.10, 0.05, z_thin_box], [0.10, 0.05, z_thin_box], [0.10, 0.12, z_thin_box], [-0.10, 0.12, z_thin_box]], dtype=np.float64),
            # (c) Enclosed upper cavity wall above 62% height (y=0.21..0.27 -> 70%..90%), facing +Z
            np.array([[-0.10, 0.21, 0.10], [0.10, 0.21, 0.10], [0.10, 0.27, 0.10], [-0.10, 0.27, 0.10]], dtype=np.float64),
        ])
        b0, b1, b2 = len(v_hull), len(v_hull) + 4, len(v_hull) + 8
        f_occ = np.vstack([
            f_hull,
            np.array([[b0, b0 + 1, b0 + 2], [b0, b0 + 2, b0 + 3]], dtype=np.int64),
            np.array([[b1, b1 + 1, b1 + 2], [b1, b1 + 2, b1 + 3]], dtype=np.int64),
            np.array([[b2, b2 + 1, b2 + 2], [b2, b2 + 2, b2 + 3]], dtype=np.int64),
        ])
        n_occ = compute_vertex_normals(v_occ, f_occ)
        proj_rep = {}
        p_o, n_o, uv_o, idx_o, png_o = project_four_views(v_occ, n_occ, f_occ, vdir_halo, report_out=proj_rep)
        img_o = np.asarray(Image.open(io.BytesIO(png_o)).convert('RGB'))
        for label, sl in (('deep-lower', slice(-6, -4)), ('thin-5mm', slice(-4, -2)), ('enclosed-upper', slice(-2, None))):
            lv = np.unique(idx_o[sl].ravel())
            lx = np.clip((uv_o[lv, 0] * img_o.shape[1]).astype(int), 0, img_o.shape[1] - 1)
            ly = np.clip((uv_o[lv, 1] * img_o.shape[0]).astype(int), 0, img_o.shape[0] - 1)
            lrgb = np.median(img_o[ly, lx], axis=0)
            assert float(lrgb.max()) < 50.0, f'{label} liner bled outer paint instead of dark charcoal: rgb={lrgb.tolist()}, rep={proj_rep}'
        assert proj_rep['occluded_dark_faces'] >= 6, f'expected >=6 dark faces, got {proj_rep}'
        # Also verify silhouette registration succeeded on the matching rectangular views.
        assert all(v is not None and v <= 45.0 for v in proj_rep['view_reg_mm'].values()), (
            f'expected silhouette registration success (<=45 mm), got {proj_rep["view_reg_mm"]}'
        )
        print(f'  ok   canonical_import occlusion-reject: deep-lower + 5mm-thin + enclosed-upper dark, reg_mm={proj_rep["view_reg_mm"]}')

        # 9. Registration fallback: a view with an empty/degenerate foreground must fall back cleanly to bbox
        #    projection without crashing and produce valid finite UVs in [0, 1].
        vdir_fb = td / 'views_fallback'
        vdir_fb.mkdir()
        for nm in ('left', 'right', 'front', 'rear'):
            im_f = np.full((256, 512, 3), 128, dtype=np.uint8)
            if nm == 'left':
                # Tiny 6x6 corner speck cannot register against the full car silhouette -> triggers fallback
                im_f[10:16, 10:16] = (40, 95, 195)
            else:
                im_f[60:200, 60:452] = (40, 95, 195)
            Image.fromarray(im_f).save(vdir_fb / f'{nm}.png')
        fb_rep = {}
        _, _, uv_fb, _, _ = project_four_views(v_hull, compute_vertex_normals(v_hull, f_hull), f_hull, vdir_fb, report_out=fb_rep)
        assert np.isfinite(uv_fb).all() and float(uv_fb.min()) >= 0.0 and float(uv_fb.max()) <= 1.0
        assert fb_rep['view_reg_mm']['left'] is None or fb_rep['view_reg_mm']['left'] > 45.0, (
            f'degenerate left view should fail registration and fall back: {fb_rep["view_reg_mm"]}'
        )
        print(f'  ok   canonical_import registration-fallback: left reg_mm={fb_rep["view_reg_mm"]["left"]} fell back cleanly')

        # 10. Scaled crevice preservation threshold in strip_inner_shell: an unseen interior pocket connected to the
        #     outer skin is preserved when its face count <= max_crevice_island and stripped when strictly above.
        # Build a 2x2 grid pocket of 8 unseen faces inside the box attached along an outer edge.
        v_p = list(v_hull)
        f_p = list(f_hull)
        # Replace one outer triangle [4, 5, 6] with an inward-protruding closed pocket of 6 faces whose outward normals
        # face inward into the enclosed box (unseen by exterior rays) and share edges with the outer skin.
        base_p = len(v_p)
        # Two enclosed interior triangles sharing edge (4, 5) with the outer box and facing inward (-Y / -Z)
        # Create a small 4-face enclosed baffle touching edge (4,5) inside the hull.
        v_p.extend([
            [0.0, 0.05, 0.0],
            [0.0, 0.15, 0.0],
            [-0.2, 0.10, 0.0],
            [0.2, 0.10, 0.0],
        ])
        # Four inward-facing enclosed tris forming one edge-connected 4-face unseen island touching outer edge (4, 5).
        f_p.extend([
            [4, base_p, 5],
            [5, base_p, base_p + 1],
            [base_p, base_p + 2, base_p + 1],
            [base_p + 2, base_p + 3, base_p + 1],
        ])
        v_p_arr = np.array(v_p, dtype=np.float64)
        f_p_arr = np.array(f_p, dtype=np.int64)
        assert default_max_crevice_island(100_000) == 80
        assert default_max_crevice_island(1_000_000) == 120
        assert default_max_crevice_island(4_000_000) == 480
        keep_hi, st_hi = strip_inner_shell(v_p_arr, f_p_arr, max_crevice_island=4)
        keep_lo, st_lo = strip_inner_shell(v_p_arr, f_p_arr, max_crevice_island=3)
        assert st_hi['max_crevice_island'] == 4 and st_lo['max_crevice_island'] == 3
        assert st_hi['crevice_restored'] == 4 and st_lo['crevice_restored'] == 0, (
            f'crevice threshold must keep 4-face island at max=4 and strip at max=3: hi={st_hi}, lo={st_lo}'
        )
        print(f'  ok   canonical_import crevice-threshold: max=4 kept {int(keep_hi.sum())}/{len(f_p_arr)}, max=3 kept {int(keep_lo.sum())}/{len(f_p_arr)}')

        # 11. Grazing hood/roof top-tile projection + two-tone roof + low-cowl windshield + shallow fastback
        #     preservation + narrow-roof fallback:
        #     Build a closed sedan/fastback profile (flat hood y=0.76, low-cowl windshield starting at y_q=0.075
        #     with fn.y=0.87 > 0.70 & fn.x=0.48 < 0.62, flat roof y=1.35, and shallow ~11° fastback rear glass
        #     with fn.x=-0.19). Verify exact panel UV membership + colors for every surface, plus verify that a
        #     narrow roof with <8 roof_rail seeds keeps its original side projection instead of receiving panel 5.
        vdir_top = td / 'views_top'
        vdir_top.mkdir()
        for nm in ('left', 'right'):
            im_t = np.full((256, 512, 3), 128, dtype=np.uint8)
            im_t[60:200, 60:452] = (40, 95, 195)    # vibrant blue body fenders
            im_t[60:86, 170:340] = (22, 24, 28)     # black two-tone roof rails (top ~18% over cabin)
            im_t[60:64, 60:452] = (180, 180, 182)   # studio top glare fringe
            Image.fromarray(im_t).save(vdir_top / f'{nm}.png')
        for nm in ('front', 'rear'):
            im_e = np.full((256, 512, 3), 128, dtype=np.uint8)
            im_e[60:200, 120:392] = (40, 95, 195)
            # Distinct dark glass colors on front (green-tinted) and rear (purple-tinted) so assertions
            # prove front/rear panel membership rather than accepting dark roof/charcoal fallback.
            if nm == 'front':
                im_e[60:155, 120:392] = (52, 74, 62)
            else:
                im_e[60:140, 120:392] = (72, 54, 78)
            Image.fromarray(im_e).save(vdir_top / f'{nm}.png')
        def _build_profile_mesh(stations):
            sv, sf = [], []
            for sx, sy, sz in stations:
                sv.append([sx, 0.0, -0.95])
                sv.append([sx, 0.0,  0.95])
                sv.append([sx, min(0.72, sy - 0.05), -0.95])
                sv.append([sx, min(0.72, sy - 0.05),  0.95])
                sv.append([sx, sy, -sz])
                sv.append([sx, sy,  sz])
            def _q(a, b, c, d):
                sf.extend([[a, b, c], [a, c, d]])
            for k in range(len(stations) - 1):
                o0, o1 = k * 6, (k + 1) * 6
                _q(o0 + 0, o1 + 0, o1 + 1, o0 + 1)  # bottom (-Y)
                _q(o0 + 0, o0 + 2, o1 + 2, o1 + 0)  # lower left (-Z)
                _q(o0 + 2, o0 + 4, o1 + 4, o1 + 2)  # upper left (-Z)
                _q(o0 + 1, o1 + 1, o1 + 3, o0 + 3)  # lower right (+Z)
                _q(o0 + 3, o1 + 3, o1 + 5, o0 + 5)  # upper right (+Z)
                _q(o0 + 4, o0 + 5, o1 + 5, o1 + 4)  # top (+Y)
            _q(0, 1, 3, 2)
            _q(2, 3, 5, 4)
            e = (len(stations) - 1) * 6
            _q(e + 0, e + 2, e + 3, e + 1)
            _q(e + 2, e + 4, e + 5, e + 3)
            return subdivide_midpoint(*subdivide_midpoint(np.array(sv, dtype=np.float64), np.array(sf, dtype=np.int64)))

        stations = [
            (-2.2, 0.90, 0.86),  # 0 rear trunk corner
            (-1.5, 1.15, 0.82),  # 1 shallow fastback base (slope ~11 deg from -0.5.. -1.5: fn.x~-0.19, fn.y~0.98)
            (-0.5, 1.35, 0.68),  # 2 roof rear
            ( 0.15, 1.35, 0.68), # 3 roof front
            ( 1.05, 0.76, 0.86), # 4 low-cowl windshield base (y_q=0.063 -> mid-lower glass around y_q=0.08..0.11)
            ( 2.2, 0.72, 0.86),  # 5 front hood nose
        ]
        v_top, f_top = _build_profile_mesh(stations)
        n_top = compute_vertex_normals(v_top, f_top)
        top_rep = {}
        p_t, n_t, uv_t, idx_t, png_t = project_four_views(v_top, n_top, f_top, vdir_top, report_out=top_rep)
        img_t = np.asarray(Image.open(io.BytesIO(png_t)).convert('RGB'))
        assert top_rep['top_lower_faces'] >= 32 and top_rep['top_roof_faces'] >= 16, f'expected flat_top faces on panel 5/6, got {top_rep}'
        lo_t, hi_t = p_t.min(axis=0), p_t.max(axis=0)
        qt = (p_t - lo_t) / np.maximum(hi_t - lo_t, 1e-6) - 0.5
        # (a) Flat bonnet top: must land on panel 5 (u < 0.5, v in [896/1024, 1008/1024)) and stay vibrant blue.
        hood_v = (qt[:, 0] > 0.28) & (qt[:, 0] < 0.46) & (n_t[:, 1] > 0.85)
        assert hood_v.any()
        assert float(((uv_t[hood_v, 0] < 0.5) & (uv_t[hood_v, 1] >= 896.0 / 1024.0) & (uv_t[hood_v, 1] < 1008.0 / 1024.0)).mean()) > 0.9
        hx = np.clip((uv_t[hood_v, 0] * img_t.shape[1]).astype(int), 0, img_t.shape[1] - 1)
        hy = np.clip((uv_t[hood_v, 1] * img_t.shape[0]).astype(int), 0, img_t.shape[0] - 1)
        hood_rgb = np.median(img_t[hy, hx], axis=0)
        assert float(hood_rgb[2] - hood_rgb[0]) > 60.0, f'hood bled front-view grey instead of blue: {hood_rgb.tolist()}'
        # (b) Flat roof top over black roof rails: must land on panel 6 (u >= 0.5, v in [896/1024, 1008/1024)) and stay dark.
        roof_v = (qt[:, 0] > -0.09) & (qt[:, 0] < 0.01) & (np.abs(qt[:, 2]) < 0.30) & (qt[:, 1] > 0.45) & (n_t[:, 1] > 0.90)
        assert roof_v.any()
        assert float(((uv_t[roof_v, 0] >= 0.5) & (uv_t[roof_v, 1] >= 896.0 / 1024.0) & (uv_t[roof_v, 1] < 1008.0 / 1024.0)).mean()) > 0.9
        rx = np.clip((uv_t[roof_v, 0] * img_t.shape[1]).astype(int), 0, img_t.shape[1] - 1)
        ry = np.clip((uv_t[roof_v, 1] * img_t.shape[0]).astype(int), 0, img_t.shape[0] - 1)
        roof_rgb = np.median(img_t[ry, rx], axis=0)
        assert float(roof_rgb.max()) < 90.0, f'two-tone black roof lost dark rail colour: {roof_rgb.tolist()}'
        # (c) Low-cowl windshield (including y_q in [0.08, 0.14]): must stay on front panel (u < 0.5, v in [448/1024, 896/1024)).
        ws_v = (qt[:, 0] > 0.06) & (qt[:, 0] < 0.22) & (np.abs(qt[:, 2]) < 0.30) & (qt[:, 1] > 0.07) & (qt[:, 1] < 0.45) & (n_t[:, 0] >= 0.35) & (n_t[:, 1] > 0.70)
        assert ws_v.any(), 'fixture must contain low-cowl raked windshield vertices'
        assert float(((uv_t[ws_v, 0] < 0.5) & (uv_t[ws_v, 1] >= 448.0 / 1024.0) & (uv_t[ws_v, 1] < 896.0 / 1024.0)).mean()) > 0.95, (
            'low-cowl windshield must stay mapped to the front view panel'
        )
        wx = np.clip((uv_t[ws_v, 0] * img_t.shape[1]).astype(int), 0, img_t.shape[1] - 1)
        wy = np.clip((uv_t[ws_v, 1] * img_t.shape[0]).astype(int), 0, img_t.shape[0] - 1)
        ws_rgb = np.median(img_t[wy, wx], axis=0)
        assert float(ws_rgb[1]) > float(ws_rgb[0]) + 10.0, f'windshield did not sample front glass tile: {ws_rgb.tolist()}'
        # (d) Shallow fastback rear glass (fn.x ~ -0.19): must stay on rear panel (u >= 0.5, v in [448/1024, 896/1024)).
        fb_v = (qt[:, 0] > -0.32) & (qt[:, 0] < -0.14) & (np.abs(qt[:, 2]) < 0.30) & (qt[:, 1] > 0.30) & (n_t[:, 0] <= -0.16) & (n_t[:, 1] > 0.70)
        assert fb_v.any(), 'fixture must contain shallow fastback rear glass vertices'
        assert float(((uv_t[fb_v, 0] >= 0.5) & (uv_t[fb_v, 1] >= 448.0 / 1024.0) & (uv_t[fb_v, 1] < 896.0 / 1024.0)).mean()) > 0.95, (
            'shallow fastback rear glass must stay mapped to the rear view panel'
        )
        # (e) Lower front bumper/headlamp/grille horizontal shelf (y_q < -0.08, sky-open upward): must NOT receive
        #     panel 5 body paint (prevents blue bleed into headlamp lenses and lower grille bezels).
        shelf_v = list(v_top)
        shelf_f = list(f_top)
        sb = len(shelf_v)
        # Upward-facing horizontal shelf protruding slightly ahead of front bumper at y=0.45 (y_q=-0.17)
        shelf_v.extend([
            [2.21, 0.45, -0.4], [2.32, 0.45, -0.4], [2.32, 0.45, 0.4], [2.21, 0.45, 0.4],
            [2.21, 0.40, -0.4], [2.32, 0.40, -0.4], [2.32, 0.40, 0.4], [2.21, 0.40, 0.4],
        ])
        shelf_f.extend([
            [sb+0, sb+2, sb+1], [sb+0, sb+3, sb+2],  # +Y top shelf
            [sb+1, sb+2, sb+6], [sb+1, sb+6, sb+5],  # +X front lip
        ])
        v_sh, f_sh = np.array(shelf_v, dtype=np.float64), np.array(shelf_f, dtype=np.int64)
        p_sh, n_sh, uv_sh, _, _ = project_four_views(v_sh, compute_vertex_normals(v_sh, f_sh), f_sh, vdir_top)
        sh_top = (p_sh[:, 0] > 2.22) & (p_sh[:, 1] > 0.43) & (n_sh[:, 1] > 0.70)
        assert sh_top.any()
        assert float((uv_sh[sh_top, 1] < 896.0 / 1024.0).mean()) == 1.0, (
            'lower front horizontal shelf (headlamp/grille height) must never map to panel 5 body paint'
        )
        # (f) Narrow roof with <8 roof_rail seeds (|z| <= 0.16): panel 6 unavailable -> roof must NOT receive panel 5 blue paint.
        narrow_stations = [
            (-2.2, 0.90, 0.86), (-1.4, 0.92, 0.86), (-0.8, 1.35, 0.25),
            ( 0.15, 1.35, 0.25), ( 1.05, 0.85, 0.86), ( 2.2, 0.78, 0.86),
        ]
        v_nr, f_nr = _build_profile_mesh(narrow_stations)
        nr_rep = {}
        p_nr, n_nr, uv_nr, _, png_nr = project_four_views(v_nr, compute_vertex_normals(v_nr, f_nr), f_nr, vdir_top, report_out=nr_rep)
        assert nr_rep['top_roof_faces'] == 0, f'narrow roof should have no panel-6 roof seeds, got {nr_rep}'
        lo_nr, hi_nr = p_nr.min(axis=0), p_nr.max(axis=0)
        qnr = (p_nr - lo_nr) / np.maximum(hi_nr - lo_nr, 1e-6) - 0.5
        nr_roof = (qnr[:, 0] > -0.14) & (qnr[:, 0] < 0.02) & (qnr[:, 1] > 0.40) & (n_nr[:, 1] > 0.85)
        assert nr_roof.any()
        assert float((uv_nr[nr_roof, 1] < 896.0 / 1024.0).mean()) > 0.95, (
            'when panel 6 is unavailable, narrow roof must keep original projection instead of panel 5 body paint'
        )
        print(f'  ok   canonical_import top-tile: hood RGB {hood_rgb.astype(int).tolist()} (panel5), roof RGB {roof_rgb.astype(int).tolist()} (panel6), low-cowl ws & fastback glass kept on front/rear, narrow-roof fallback preserved')


def main(argv=None):
    ap = argparse.ArgumentParser(description='Canonicalize a generated car GLB for Voxelwright fairing and assembly.')
    ap.add_argument('input', nargs='?', help='Input GLB path')
    ap.add_argument('output', nargs='?', help='Output canonical GLB path')
    ap.add_argument('--views', default=None, help='Optional 4-view directory (front/rear/left/right .png)')
    ap.add_argument('--nose', default='auto', choices=('auto', '+x', '-x', '+z', '-z'), help='Source nose axis override')
    ap.add_argument('--up', default='auto', choices=('auto', '+y', '-y', '+z', '-z'), help='Source up axis override')
    ap.add_argument('--strip-inner-shell', default='off', choices=('off', 'auto', 'force'),
                    help='Strip double-walled inner shell & internal cabin baffles (auto triggers at >35%% thin double-wall)')
    ap.add_argument('--min-faces', type=int, default=0,
                    help='Minimum outer-shell triangle count; applies up to 2 exact midpoint subdivision passes when below')
    ap.add_argument('--report', default=None, help='Optional JSON report output path')
    ap.add_argument('--selftest', action='store_true', help='Run unit and regression tests')
    args = ap.parse_args(argv)
    if args.selftest:
        selftest()
        return
    if not args.input or not args.output:
        ap.error('input and output GLB paths are required unless --selftest is given')
    rep = canonicalize(
        args.input, args.output,
        views_dir=args.views, nose=args.nose, up=args.up,
        strip_inner=args.strip_inner_shell, min_faces=args.min_faces, report_path=args.report,
    )
    print(json.dumps(rep, indent=2))


if __name__ == '__main__':
    main()
