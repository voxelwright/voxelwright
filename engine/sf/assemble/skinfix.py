# Give back to the outside the outer skin that the 450 mm envelope ball cannot reach (under a mirror, behind an arch flare).
#   python -I skinfix.py <source.glb> <classes.npy in> <envelope.npz> <length_mm> <classes.npy out> [report.json]
# classify.py calls a first hit deeper than 30 mm "cabin"; but a pocket the ball cannot enter is not an opening. A cabin-class
# face is skin if (a) its envelope depth < DMAX, (b) its normal points out of the body (dot with -grad(depth) >= COSN),
# (c) a ray along its normal leaves the car (no hit within FREE), and (d) it is joined to outside-class faces through a chain of
# such faces whose neighbour normals differ < SMOOTH deg. One connected-components pass; no hand-picked places.
import sys, os, json, time
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import numpy as np, open3d as o3d
from scipy import ndimage, sparse
import glbio
from open_parts import weld
DMAX, COSN, FREE, SMOOTH = 200.0, 0.5, 400.0, 20.0
srcp, clsp, envp, Lmm, outp = sys.argv[1:6]; rep_p = sys.argv[6] if len(sys.argv) > 6 else None
t0 = time.time(); m = glbio.read(srcp, want_image=False); cls = np.load(clsp); env = np.load(envp)
P = m['pos']; I = m['idx']; MM = float(Lmm) / np.ptp(P[:, 0])
T = P[I]; cen = T.mean(1); fn = np.cross(T[:, 1] - T[:, 0], T[:, 2] - T[:, 0]); fn /= np.linalg.norm(fn, axis=1, keepdims=True) + 1e-20
dep = env['depth']; g = np.stack(np.gradient(dep), -1)
ijk = np.clip(np.round((cen - env['lo']) / env['vox']).astype(int), 0, np.array(dep.shape) - 1)
d = dep[ijk[:, 0], ijk[:, 1], ijk[:, 2]]; gr = -g[ijk[:, 0], ijk[:, 1], ijk[:, 2]]; gr /= np.linalg.norm(gr, axis=1, keepdims=True) + 1e-9
cand = (cls == 1) & (d < DMAX) & ((fn * gr).sum(1) >= COSN)
ci = np.nonzero(cand)[0]
s = o3d.t.geometry.RaycastingScene(); s.add_triangles(o3d.core.Tensor(P.astype(np.float32)), o3d.core.Tensor(I.astype(np.uint32)))
org = cen[ci] + fn[ci] * (0.5 / MM)
th = s.cast_rays(o3d.core.Tensor(np.concatenate([org, fn[ci]], 1).astype(np.float32)))['t_hit'].numpy()
free = ~(th * MM < FREE); cand[ci[~free]] = False
# face adjacency over welded edges
w = weld(P); t3 = w[I]; nv = int(w.max()) + 1; nf = len(I)
e = np.concatenate([t3[:, [0, 1]], t3[:, [1, 2]], t3[:, [2, 0]]]); e.sort(1); key = e[:, 0].astype(np.int64) * nv + e[:, 1]
fid = np.tile(np.arange(nf), 3); o = np.argsort(key, kind='stable'); ks = key[o]; fs = fid[o]
same = ks[1:] == ks[:-1]; a, b = fs[:-1][same], fs[1:][same]
smooth = (fn[a] * fn[b]).sum(1) >= np.cos(np.radians(SMOOTH))
ok = smooth & (cand[a] | (cls[a] == 0)) & (cand[b] | (cls[b] == 0)) & (cand[a] | cand[b])
A = sparse.coo_matrix((np.ones(ok.sum()), (a[ok], b[ok])), shape=(nf, nf))
n, lab = sparse.csgraph.connected_components(A, directed=False)
touch = np.zeros(n, bool); touch[lab[cls == 0]] = True  # components holding an outside-class face
flip = cand & touch[lab]
out = cls.copy(); out[flip] = 0; np.save(outp, out)
area = 0.5 * np.linalg.norm(np.cross(T[:, 1] - T[:, 0], T[:, 2] - T[:, 0]), axis=1) * MM * MM / 100  # cm2
rep = {'candidates': int(cand.sum()), 'flipped_faces': int(flip.sum()), 'flipped_cm2': round(float(area[flip].sum())),
       'rule': {'dmax_mm': DMAX, 'cos_normal': COSN, 'free_mm': FREE, 'smooth_deg': SMOOTH}, 's': round(time.time() - t0, 1)}
if rep_p: json.dump(rep, open(rep_p, 'w'), indent=1)
print(json.dumps(rep))
