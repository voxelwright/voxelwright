# Face classes (outside / cabin / never) for a source and its reduced copies, from one envelope built on the source.
#   python -I classify.py <tag> <source.glb> <low.glb>...   -> classes/<tag>-<name>.npy, envelope/<tag>.npz
# Rule: an envelope is what a ball of radius R (45 cm) rolling from outside cannot reach (it cannot pass window openings,
# it dips at most r - sqrt(r^2 - (h/2)^2) into one). Orthographic ray grids from 300 view directions (elevation >= -10 deg)
# hit faces first; a first hit within TAU (3 cm) of the swept region marks the face OUTSIDE; a first hit deeper marks it
# reached through an opening (CABIN, unless also hit as outside). Faces never hit inherit the class of the nearest hit
# face centroid within 8 mm, else NEVER (underbody, deep wells, hidden backs).
import sys, os, time, json
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import numpy as np, open3d as o3d
from scipy import ndimage
from scipy.spatial import cKDTree
import glbio
HERE = os.getcwd()  # classes/, envelope/ and wells/ go in the working folder (the assembler runs each node there)
VOX_MM, R_MM, TAU_MM, PITCH_MM, NDIR = 15.0, 450.0, 30.0, 7.0, 300

def scene_of(m):
    s = o3d.t.geometry.RaycastingScene()
    s.add_triangles(o3d.core.Tensor(m['pos'].astype(np.float32)), o3d.core.Tensor(m['idx'].astype(np.uint32)))
    return s

def envelope(src, MM):
    vox = VOX_MM / MM; pad = int(R_MM / VOX_MM) + 6
    lo = src['pos'].min(0) - pad * vox; hi = src['pos'].max(0) + pad * vox
    dims = np.ceil((hi - lo) / vox).astype(int) + 1
    pts = np.concatenate([src['pos'], src['pos'][src['idx']].mean(1)])
    ijk = np.floor((pts - lo) / vox).astype(int)
    surf = np.zeros(dims, bool); surf[ijk[:, 0], ijk[:, 1], ijk[:, 2]] = True
    R = R_MM / VOX_MM
    dist = ndimage.distance_transform_edt(~surf)
    centres = dist > R
    lab, _ = ndimage.label(centres); outside_label = lab[0, 0, 0]; centres = lab == outside_label
    swept = ndimage.distance_transform_edt(~centres) <= R
    depth = ndimage.distance_transform_edt(~swept) * VOX_MM  # mm from the swept (outside) region
    return {'lo': lo, 'vox': vox, 'depth': depth.astype(np.float32), 'dims': dims}

def depth_at(env, p):
    ijk = np.clip(np.round((p - env['lo']) / env['vox']).astype(int), 0, np.array(env['dims']) - 1)
    return env['depth'][ijk[:, 0], ijk[:, 1], ijk[:, 2]]

def directions(n):
    # fibonacci points on the cap of view directions with elevation >= -10 deg (y up), equal area
    z0 = -np.sin(np.radians(10)); i = np.arange(n) + .5
    y = 1 - (1 - z0) * i / n; r = np.sqrt(1 - y * y); a = i * np.pi * (3 - np.sqrt(5))
    return np.stack([r * np.cos(a), y, r * np.sin(a)], 1)

def classify(m, env, MM, centre, radius):
    nf = len(m['idx']); s = scene_of(m)
    hit_out = np.zeros(nf, bool); hit_cab = np.zeros(nf, bool)
    pitch = PITCH_MM / MM; n = int(2 * radius / pitch) + 1; rng = np.random.default_rng(7)
    g = (np.arange(n) - n / 2) * pitch
    for v in directions(NDIR):
        a = np.cross(v, [0, 1, 0] if abs(v[1]) < .9 else [1, 0, 0]); a /= np.linalg.norm(a); b = np.cross(v, a)
        jx, jy = rng.random(2) * pitch
        U, V = np.meshgrid(g + jx, g + jy)
        org = centre + v * radius * 1.5 + U.reshape(-1, 1) * a + V.reshape(-1, 1) * b
        rays = np.concatenate([org, np.broadcast_to(-v, org.shape)], 1).astype(np.float32)
        r = s.cast_rays(o3d.core.Tensor(rays)); t = r['t_hit'].numpy(); pid = r['primitive_ids'].numpy()
        ok = np.isfinite(t); p = org[ok] - v * t[ok, None]; f = pid[ok]
        d = depth_at(env, p) <= TAU_MM
        hit_out[f[d]] = True; hit_cab[f[~d]] = True
    cls = np.full(nf, 2, np.int8); cls[hit_cab] = 1; cls[hit_out] = 0  # 0 outside, 1 cabin, 2 never
    cen = m['pos'][m['idx']].mean(1); hit = cls < 2
    tree = cKDTree(cen[hit]); dd, ii = tree.query(cen[~hit], distance_upper_bound=8.0 / MM)
    fill = np.full((~hit).sum(), 2, np.int8); okk = np.isfinite(dd); fill[okk] = cls[hit][ii[okk]]
    raw = cls.copy(); cls[~hit] = fill
    return cls, raw

if __name__ == '__main__':
    tag, srcp, lows = sys.argv[1], sys.argv[2], sys.argv[3:]
    os.makedirs(f'{HERE}/classes', exist_ok=True); os.makedirs(f'{HERE}/envelope', exist_ok=True)
    t0 = time.time(); src = glbio.read(srcp, want_image=False)
    L = np.ptp(src['pos'][:, 0]); MM = float(os.environ['CAR_MM']) / L
    env = envelope(src, MM); print('envelope', round(time.time() - t0, 1), 's dims', env['dims'], flush=True)
    np.savez_compressed(f'{HERE}/envelope/{tag}.npz', lo=env['lo'], vox=env['vox'], depth=env['depth'])
    centre = (src['pos'].min(0) + src['pos'].max(0)) / 2; radius = np.linalg.norm(np.ptp(src['pos'], 0)) / 2 * 1.02
    for path in [srcp] + lows:
        t = time.time(); m = src if path == srcp else glbio.read(path, want_image=False)
        cls, raw = classify(m, env, MM, centre, radius)
        name = 'source' if path == srcp else os.path.basename(path).split('-2k')[0]
        np.save(f'{HERE}/classes/{tag}-{name}.npy', cls)
        print(name, len(cls), 'raw hit', np.bincount(raw, minlength=3).tolist(), 'filled', np.bincount(cls, minlength=3).tolist(), round(time.time() - t, 1), 's', flush=True)
