# Glass rake against the side photo (#960): a source the pane stage never reads.
#   CAR_MM=<car length mm> python -I photogate.py <car.glb> <side photo, front at left> <out.json>
# Front and rear glass cross the centre plane, so in a side photo the car's outline between roof and bonnet / roof and tailgate is
# the glass itself. Compares the lean of each pane's centre-line cut with the lean of the photo's outline over the middle half of
# the pane's height (heights counted down from the roof, both scaled by car length). Pass: within 4 degrees.
import sys, os, json, numpy as np
from PIL import Image
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__))); from glbslice import parts, segs
CAR_MM = float(os.environ['CAR_MM'])
C = parts(sys.argv[1]); co = C['outside'][0]; k = CAR_MM / np.ptp(co[:, 0]); zc = (co[:, 2].max() + co[:, 2].min()) / 2; top = co[:, 1].max() * k
a = np.asarray(Image.open(sys.argv[2]).convert('RGB')).astype(int); msk = np.abs(a - a[5, 5]).sum(2) > 40; ys = np.where(msk.any(1))[0]; xs = np.where(msk.any(0))[0]; s = CAR_MM / (xs[-1] - xs[0])
res = {'photo_mm_per_px': round(s, 2), 'panes': {}}
for name, rear in (('pane_windscreen', False), ('pane_rear', True)):
    V, I = C[name]; sg = np.array(segs(V, I, zc)).reshape(-1, 2) * k; d = top - sg[:, 1]   # mm below the roof
    lo, hi = np.percentile(d, 25), np.percentile(d, 75); mid = (d > lo) & (d < hi); pa = np.polyfit(d[mid], sg[mid, 0], 1)[0]
    front_min = (C['pane_windscreen'][0][:, 0].mean() < C['pane_rear'][0][:, 0].mean()); lean_p = np.degrees(np.arctan(abs(pa)))
    rows = np.arange(int(ys[0] + lo / s), int(ys[0] + hi / s)); edge = np.array([np.where(msk[r])[0].max() if rear else np.where(msk[r])[0].min() for r in rows])   # photo: front at left
    lean_f = np.degrees(np.arctan(abs(np.polyfit((rows - ys[0]) * s, edge * s, 1)[0]))); res['panes'][name] = {'pane_lean_deg': round(float(lean_p), 1), 'photo_lean_deg': round(float(lean_f), 1), 'diff_deg': round(float(lean_p - lean_f), 1)}
res['pass'] = {'glass_lean_within_4deg_of_side_photo': all(abs(p['diff_deg']) <= 4 for p in res['panes'].values())}; res['PASS'] = all(res['pass'].values())
json.dump(res, open(sys.argv[3], 'w'), indent=1); print(json.dumps(res))
