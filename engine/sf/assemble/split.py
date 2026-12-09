# Labels for the split: per source face 0 = outside part only, 1 = cabin part only, 2 = both (overlap band).
#   python -I split.py <faired.glb> <classes.npy (classify+well fix)> <out dir>   -> <out>/labels.npy, <out>/split.json
# Rule: the cabin is the largest edge-connected piece of cabin-class faces (after welding); smaller cabin-class pieces
# (lamp sockets, grille and vent recesses) go back to the outside part and are listed as socket candidates.
# Overlap: cabin faces within BAND_MM of an outside-part vertex stay in the outside part too, so the free edges of the two
# reduced parts overlap instead of opening a crack.
import sys, os, json, time
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import numpy as np
from scipy.spatial import cKDTree
import glbio
from open_parts import weld, face_components
BAND_MM = 25.0
# A glassless body has open window holes, so the cabin (the largest edge-connected piece of cabin-class faces) is a large share of all
# faces: measured cabin / faces on December 8, 2026 was 0.27 to 0.42 on every good body (0.272 car 2, 0.366 the Rove, 0.400 husk5, 0.422 husk4).
# A body whose windows came back as closed painted surfaces measured 0.0057 (car 2, no-glass retry). The floor sits between the two,
# 5%, well under the lowest good body and well above the closed one; below it the run stops here, before reduce spends minutes on it.
MIN_CABIN_SHARE = 0.05
src, clsp, out = sys.argv[1:4]
t = time.time(); m = glbio.read(src, want_image=False); cls = np.load(clsp)
P = m['pos']; MM = float(os.environ['CAR_MM']) / np.ptp(P[:, 0]); w = weld(P); t3 = w[m['idx']]; nv = w.max() + 1
cab = np.where(cls == 1)[0]; n, lab = face_components(t3[cab], nv); cnt = np.bincount(lab); big = np.argmax(cnt)
main = np.zeros(len(cls), bool); main[cab[lab == big]] = True
c = (P.min(0) + P.max(0)) / 2
small = []
for k in np.argsort(-cnt)[1:]:
    if cnt[k] < 2000: break
    f = cab[lab == k]; small.append({'faces': int(cnt[k]), 'centre_mm': np.round((P[m['idx'][f]].mean((0, 1)) - c) * MM).tolist()})
# band: main-cabin faces with a vertex within BAND_MM of an outside-part vertex
outv = np.unique(t3[~main]); cabv = np.unique(t3[main])
wpos = np.zeros((nv, 3)); wpos[w] = P
d = cKDTree(wpos[outv]).query(wpos[cabv], distance_upper_bound=BAND_MM / MM)[0]
near = np.zeros(nv, bool); near[cabv[np.isfinite(d)]] = True
band = main & near[t3].any(1)
lab3 = np.where(main, 1, 0).astype(np.uint8); lab3[band] = 2
np.save(f'{out}/labels.npy', lab3)
rep = {'faces': len(cls), 'outside_only': int((lab3 == 0).sum()), 'cabin': int(main.sum()), 'band': int(band.sum()),
       'cabin_pieces': int(n), 'returned_to_outside_faces': int(len(cab) - main.sum()), 'socket_candidates_over_2000_faces': small,
       'cabin_share': round(int(main.sum()) / len(cls), 4), 'min_cabin_share': MIN_CABIN_SHARE, 'band_mm': BAND_MM, 's': round(time.time() - t, 1)}
json.dump(rep, open(f'{out}/split.json', 'w'), indent=1); print(json.dumps({k: v for k, v in rep.items() if k != 'socket_candidates_over_2000_faces'}))
if rep['cabin_share'] < MIN_CABIN_SHARE:   # split.json is written above, so the number stays on disk (the runner removes a failed node's outputs, so it is in the log too)
    sys.exit(f"the glassless body has closed windows: {100 * main.sum() / len(cls):.1f}% of its faces are cabin (needs {100 * MIN_CABIN_SHARE:.0f}%); "
             f"its windows came back as surfaces, so generate the glassless body again")
