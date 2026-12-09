# Labels for the split: per source face 0 = outside part only, 1 = cabin part only, 2 = both (overlap band).
#   python -I split.py <faired.glb> <classes.npy (classify+well fix)> <out dir>   -> <out>/labels.npy, <out>/split.json
# Rule: the cabin is the largest edge-connected piece of cabin-class faces (after welding); smaller cabin-class pieces
# (lamp sockets, grille and vent recesses) go back to the outside part and are listed as socket candidates.
# candidates.npy: per face, the number (1..) of each smaller cabin-class piece over 2000 faces (0 elsewhere). panes.py takes those
# recessed closed pieces as candidate openings (a small quarter window can be one); the glass stage keeps the ones with glass over them.
# Overlap: cabin faces within BAND_MM of an outside-part vertex stay in the outside part too, so the free edges of the two
# reduced parts overlap instead of opening a crack.
import sys, os, json, time
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import numpy as np
from scipy.spatial import cKDTree
import glbio
from open_parts import weld, face_components
BAND_MM = 25.0
src, clsp, out = sys.argv[1:4]
t = time.time(); m = glbio.read(src, want_image=False); cls = np.load(clsp)
P = m['pos']; MM = float(os.environ['CAR_MM']) / np.ptp(P[:, 0]); w = weld(P); t3 = w[m['idx']]; nv = w.max() + 1
cab = np.where(cls == 1)[0]; n, lab = face_components(t3[cab], nv); cnt = np.bincount(lab); big = np.argmax(cnt)
main = np.zeros(len(cls), bool); main[cab[lab == big]] = True
c = (P.min(0) + P.max(0)) / 2
small = []; cand = np.zeros(len(cls), np.int32)
for k in np.argsort(-cnt)[1:]:
    if cnt[k] < 2000: break
    f = cab[lab == k]; cand[f] = len(small) + 1; small.append({'faces': int(cnt[k]), 'centre_mm': np.round((P[m['idx'][f]].mean((0, 1)) - c) * MM).tolist()})
# band: main-cabin faces with a vertex within BAND_MM of an outside-part vertex
outv = np.unique(t3[~main]); cabv = np.unique(t3[main])
wpos = np.zeros((nv, 3)); wpos[w] = P
d = cKDTree(wpos[outv]).query(wpos[cabv], distance_upper_bound=BAND_MM / MM)[0]
near = np.zeros(nv, bool); near[cabv[np.isfinite(d)]] = True
band = main & near[t3].any(1)
lab3 = np.where(main, 1, 0).astype(np.uint8); lab3[band] = 2
np.save(f'{out}/labels.npy', lab3); np.save(f'{out}/candidates.npy', cand)
rep = {'faces': len(cls), 'outside_only': int((lab3 == 0).sum()), 'cabin': int(main.sum()), 'band': int(band.sum()),
       'cabin_pieces': int(n), 'returned_to_outside_faces': int(len(cab) - main.sum()), 'socket_candidates_over_2000_faces': small,
       'band_mm': BAND_MM, 's': round(time.time() - t, 1)}
json.dump(rep, open(f'{out}/split.json', 'w'), indent=1); print(json.dumps({k: v for k, v in rep.items() if k != 'socket_candidates_over_2000_faces'}))
