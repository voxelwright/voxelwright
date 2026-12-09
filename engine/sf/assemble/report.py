# Part 1 numbers from the face classes: triangles, area, texels per class; exterior texel size; outside-only deviation;
# a replay of the 60K bake's rays to count texels whose colour came from the other side (outside <-> cabin).
#   python -I report.py <tag> <wells tag> <source.glb> <low.glb>...   -> report/<tag>.json (+ fault npz for the 60K)
# Classes: 0 outside, 1 cabin (first hit deeper than TAU through an opening), 2 never hit, 3 wheel well (a deep hit
# inside a well cylinder from wells.py: r < R + 60 mm from the arch centre and within 450 mm inboard of the lip).
import sys, os, json, time
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import numpy as np, open3d as o3d
import glbio
HERE = os.getcwd()  # its own CLI (no node runs it) writes report/ and classes/ in the working folder, not the checkout
NAMES = ['outside', 'cabin', 'never', 'well']
CAGE, RAY = 0.003, 0.012  # convert.py bake settings, model units

def frame(src_pos):
    c = (src_pos.min(0) + src_pos.max(0)) / 2; MM = float(os.environ['CAR_MM']) / np.ptp(src_pos[:, 0]); ymin = ((src_pos - c) * MM)[:, 1].min()
    return lambda p: ((p - c) * MM) - np.array([0, ymin, 0]), MM

def well_fix(cls, cen_mm, wells):
    cls = cls.copy()
    for key, w in wells['wheels'].items():
        r = np.hypot(cen_mm[:, 0] - w['arch_centre_x_mm'], cen_mm[:, 1] - w['arch_centre_y_mm'])
        lip = w['lip_plane_outboard_mm']
        inb = np.abs(cen_mm[:, 2]) > lip - 450
        same = np.sign(cen_mm[:, 2]) == (1 if key.endswith(wells['_left_sign_key']) else -1)
        sel = (cls == 1) & (r < w['arch_radius_mm'] + 60) & inb & same
        cls[sel] = 3
    return cls

def scene(pos, idx):
    s = o3d.t.geometry.RaycastingScene(); s.add_triangles(o3d.core.Tensor(pos.astype(np.float32)), o3d.core.Tensor(idx.astype(np.uint32))); return s

def main(tag, wtag, srcp, lows):
    wells = json.load(open(f'{HERE}/wells/{wtag}.json'))
    wells['_left_sign_key'] = 'left' if wells['front_is'] == 'x<0' else 'right'  # which key suffix sits at z>0
    os.makedirs(f'{HERE}/report', exist_ok=True)
    src = glbio.read(srcp); to_mm, MM = frame(src['pos'])
    out = {'mm_per_unit': MM, 'meshes': {}}
    classes = {}
    srcarea_mm = None
    for path in [srcp] + lows:
        m = src if path == srcp else glbio.read(path)
        name = 'source' if path == srcp else os.path.basename(path).split('-2k')[0]
        cls = np.load(f'{HERE}/classes/{tag}-{name}.npy')
        P = to_mm(m['pos']); T = P[m['idx']]; cen = T.mean(1)
        cls = well_fix(cls, cen, wells); classes[name] = cls; np.save(f'{HERE}/classes/{tag}-{name}-fixed.npy', cls)
        area = 0.5 * np.linalg.norm(np.cross(T[:, 1] - T[:, 0], T[:, 2] - T[:, 0]), axis=1)
        UV = m["uv"][m["idx"]]; e1 = UV[:, 1] - UV[:, 0]; e2 = UV[:, 2] - UV[:, 0]; uva = 0.5 * np.abs(e1[:, 0] * e2[:, 1] - e1[:, 1] * e2[:, 0])
        size = m['img'].shape[0]; tex = uva * size * size
        row = {'tris': len(cls), 'texture_px': size, 'island_fill_share': round(float(uva.sum()), 3)}
        for k, nm in enumerate(NAMES):
            s = cls == k
            row[nm] = {'tris': int(s.sum()), 'area_m2': round(float(area[s].sum() / 1e6), 3), 'texel_share_of_map': round(float(uva[s].sum()), 3),
                       'texel_mm': round(float(np.sqrt(area[s].sum() / max(tex[s].sum(), 1e-9))), 2) if s.any() else None}
        out['meshes'][name] = row
        if path == srcp:
            src_cls, src_area, srcT = cls, area, T
        else:
            # outside-only deviation: area-weighted samples on source outside faces -> distance to this copy (mm)
            rng = np.random.default_rng(3); o = np.where(src_cls == 0)[0]; pick = rng.choice(o, 300000, p=src_area[o] / src_area[o].sum())
            a, b = rng.random(300000), rng.random(300000); f = a + b > 1; a[f], b[f] = 1 - a[f], 1 - b[f]
            pts = srcT[pick, 0] + a[:, None] * (srcT[pick, 1] - srcT[pick, 0]) + b[:, None] * (srcT[pick, 2] - srcT[pick, 0])
            d = scene(P, m['idx']).compute_distance(o3d.core.Tensor(pts.astype(np.float32))).numpy()
            row['outside_deviation_mm'] = {'mean': round(float(d.mean()), 3), 'p99': round(float(np.percentile(d, 99)), 2), 'max': round(float(d.max()), 1)}
        print(name, json.dumps(row), flush=True)
        if name == 'body-60k': bake_replay(tag, m, cls, src, src_cls, out)
    json.dump(out, open(f'{HERE}/report/{tag}.json', 'w'), indent=1)

def bake_replay(tag, low, lcls, src, scls, out):
    t0 = time.time(); N = low['img'].shape[0]
    uv3 = np.concatenate([low['uv'], np.zeros((len(low['uv']), 1))], 1)
    su = scene(uv3, low['idx'])
    jj, ii = np.mgrid[0:N, 0:N]; org = np.stack([(ii + .5) / N, (jj + .5) / N, np.ones_like(ii, float)], -1).reshape(-1, 3)
    rays = np.concatenate([org, np.tile([0, 0, -1.0], (len(org), 1))], 1)
    r = su.cast_rays(o3d.core.Tensor(rays.astype(np.float32)))
    fid = r['primitive_ids'].numpy().astype(np.int64); bu = r['primitive_uvs'].numpy(); ok = np.isfinite(r['t_hit'].numpy())
    texel = np.where(ok)[0]; f = fid[ok]; w1, w2 = bu[ok, 0], bu[ok, 1]; w0 = 1 - w1 - w2
    tri = low['idx'][f]
    p = w0[:, None] * low['pos'][tri[:, 0]] + w1[:, None] * low['pos'][tri[:, 1]] + w2[:, None] * low['pos'][tri[:, 2]]
    n = w0[:, None] * low['nrm'][tri[:, 0]] + w1[:, None] * low['nrm'][tri[:, 1]] + w2[:, None] * low['nrm'][tri[:, 2]]
    n /= np.linalg.norm(n, axis=1, keepdims=True)
    ss = scene(src['pos'], src['idx'])
    rr = ss.cast_rays(o3d.core.Tensor(np.concatenate([p + n * CAGE, -n], 1).astype(np.float32)))
    th = rr['t_hit'].numpy(); hit = th <= CAGE + RAY; sf = rr['primitive_ids'].numpy().astype(np.int64)
    lc = lcls[f]; sc = np.where(hit, scls[np.where(hit, sf, 0)], -1)
    sn = rr['primitive_normals'].numpy(); back = hit & ((sn * n).sum(1) < 0)  # the bake ray met a surface facing the other way
    o2c = (lc == 0) & (sc == 1) & back; c2o = (lc == 1) & (sc == 0) & back; miss = ~hit
    out['bake_replay_60k_classmismatch_any_facing'] = {'outside_from_cabin': int(((lc == 0) & (sc == 1)).sum()), 'cabin_from_outside': int(((lc == 1) & (sc == 0)).sum())}
    out['bake_replay_60k_backface'] = {'outside_texels': int((back & (lc == 0)).sum()), 'cabin_texels': int((back & (lc == 1)).sum()), 'all': int(back.sum()),
        'outside_hit_dist_mm_p50_p99': [round(float(np.percentile(np.abs(th[hit & (lc == 0)] - CAGE), q)) * out['mm_per_unit'], 1) for q in (50, 99)]}
    dmm = np.abs(th - CAGE) * out['mm_per_unit']; mm = (lc == 0) & (sc == 1)
    out['bake_replay_60k_mismatch_detail'] = {'outside_from_cabin_label': int(mm.sum()), 'of_which_hit_beyond_5mm': int((mm & (dmm > 5)).sum()),
        'mismatch_dist_mm_p50_p99': [round(float(np.percentile(dmm[mm], q)), 1) for q in (50, 99)] if mm.any() else None,
        'all_outside_beyond_5mm': int((hit & (lc == 0) & (dmm > 5)).sum())}
    print('mismatch', json.dumps(out['bake_replay_60k_mismatch_detail']), flush=True)
    np.save(f'{HERE}/report/{tag}-mismatch-texels.npy', texel[mm])
    print('back', json.dumps(out['bake_replay_60k_backface']), json.dumps(out['bake_replay_60k_classmismatch_any_facing']), flush=True)
    # replay check: baked colour vs source colour at the replayed hit
    rng = np.random.default_rng(5); h = np.where(hit)[0]; smp = rng.choice(h, min(30000, len(h)), replace=False)
    sb = rr['primitive_uvs'].numpy()[smp]; stri = src['idx'][sf[smp]]; sw1, sw2 = sb[:, 0], sb[:, 1]
    suv = (1 - sw1 - sw2)[:, None] * src['uv'][stri[:, 0]] + sw1[:, None] * src['uv'][stri[:, 1]] + sw2[:, None] * src['uv'][stri[:, 2]]
    S = src['img'].shape[0]; sx = np.clip((suv[:, 0] * S).astype(int), 0, S - 1); sy = np.clip((suv[:, 1] * S).astype(int), 0, S - 1)
    scol = src['img'][sy, sx].astype(float); tx = texel[smp] % N; ty = texel[smp] // N; bcol = low['img'][ty, tx].astype(float)
    diff = np.abs(scol - bcol).mean(1)
    out['bake_replay_60k'] = {
        'texels_covered': int(len(texel)), 'outside_texels': int((lc == 0).sum()), 'cabin_texels': int((lc == 1).sum()),
        'outside_texels_from_cabin_source': int(o2c.sum()), 'cabin_texels_from_outside_source': int(c2o.sum()),
        'outside_texels_missed': int((miss & (lc == 0)).sum()), 'all_missed': int(miss.sum()),
        'replay_check_mean_abs_rgb_diff': round(float(diff.mean()), 1), 'replay_check_median': round(float(np.median(diff)), 1),
        'seconds': round(time.time() - t0, 1)}
    print('bake', json.dumps(out['bake_replay_60k']), flush=True)
    np.savez_compressed(f'{HERE}/report/{tag}-faults.npz', texel=texel[o2c | c2o], kind=o2c[o2c | c2o], p=p[o2c | c2o], n=n[o2c | c2o],
                        missout=texel[miss & (lc == 0)])

if __name__ == '__main__':
    main(sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4:])
