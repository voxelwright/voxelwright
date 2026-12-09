# Crease-sharpness guard (#976): normal turn across the car's character lines, at pixels frozen from a reference
# (the faired source with vertex normals), measured on candidates seen from the same cameras.
#   python -I crease.py <dir with n-*.npz> <ref tag> <tag>...   (zebra.py writes n-<tag>-<view>.npz)
# Crease pixels (reference only): paint, both neighbours 10 mm away along x or y also paint, and the normal turns by
# 15-60 deg between them (character lines, bonnet edges, shoulder; gaps are dark in colour so not paint; silhouettes
# are dropped by the paint rule on both sides). Metric: median turn at those pixels (deg). A candidate passes when
# its median is at least 80% of the reference's.
import sys, json, numpy as np
FLOOR = 0.8
def turn(N, k, ax):
    a = np.roll(N, k, ax); b = np.roll(N, -k, ax); return np.degrees(np.arccos(np.clip((a * b).sum(-1), -1, 1)))
def measure(d, ref, tags):
    out = {}
    for v in ('side', 'front34'):
        R = np.load(f'{d}/n-{ref}-{v}.npz'); N = R['N'].astype(np.float64); k = max(1, int(round(10 / float(R['mmpx'])))); pm = R['paint']
        mask = np.zeros(pm.shape, bool)
        for ax in (0, 1):
            both = pm & np.roll(pm, k, ax) & np.roll(pm, -k, ax); t = turn(N, k, ax); mask |= both & (t > 15) & (t < 60)
        out[v] = {'pixels': int(mask.sum())}
        for t_ in [ref] + list(tags):
            M = np.load(f'{d}/n-{t_}-{v}.npz')['N'].astype(np.float64)
            tt = np.maximum(turn(M, k, 0), turn(M, k, 1))[mask]; out[v][t_] = round(float(np.median(tt)), 2)
    r = {t: round(min(out[v][t] / out[v][ref] for v in out), 3) for t in tags}
    return {'median_turn_deg': out, 'min_share_of_ref': r, 'pass_at_0.8': {t: r[t] >= FLOOR for t in tags}}
if __name__ == '__main__':
    print(json.dumps(measure(sys.argv[1], sys.argv[2], sys.argv[3:])))
