# Seam waviness on what the game draws (#951). Panel gaps, character lines and the borders of lamps, glass and trim are the
# places zebra.py leaves out (it measures nothing within 8 mm of a crease or a colour change), and they are where a generated
# car's reflections went wavy and jagged. A real car's seam is a smooth curve: walking along it, the shading normal and the
# colour change slowly. This measures how much they wander instead.
#   python -I seamgate.py <car.glb> <tag> <out dir> [--ref <glb>] [--wheels <wheels.json>] [--wells <wells/car.json>]
#                         [--views side,front34,rear34] [--mm-per-px 1.25] [--no-nmap] [--control]
# Shading: zebra.shade, the game's own (vertex normals turned by the normal map, base colour), at about 1.25 mm a pixel.
# --ref: the seams (where, which way they run, and of which kind) are found on this mesh at the same rays (the assembler passes
#   the faired body), so a change that melts a gap cannot shrink the set it is judged on; without it, on the car itself.
# Seam pixels: within SEAM_MM of a place where the normal turns faster than EDGE_DEG_PER_MM or the luminance changes faster than
#   EDGE_LUM_PER_MM (1 mm gradient scale), at least INSET_MM inside the silhouette and off the tyres.
# Direction: the structure tensor of those gradients smoothed over DIR_MM; the seam runs across the dominant gradient.
# Wobble at a seam pixel: sample the shading normal at -WIN_MM..+WIN_MM along the seam, take away a quadratic fit (so a seam's
#   own curvature is not counted), the RMS of what is left, in degrees (reported). Edge stray (gated): that residual over the normal's
#   turn across the seam (+-1 mm), in mm, where the normal turns at least MIN_TURN_DEG_PER_MM across: how far the shading edge wanders
#   sideways. Colour stray: the same on luminance over the luminance gradient across the seam, in mm; only on flank pixels with a clear gradient.
# Kinds, from the reference render, looking 6 mm to each side across the seam: border = one side is not paint (lamp, glass,
#   trim, cladding); gap = paint both sides and a dark line between (luminance at least GAP_DARK under both sides); crease = the rest.
# Verdict: PASS when, over all views, the gap and crease pixels' edge stray p90 is at most LIMIT_EDGE_MM (one pixel of this render) and
#   the gaps' colour stray p90 is at most LIMIT_STRAY_MM, besides the coverage, turn-kept and flat-run rows. Borders are reported, not gated.
# Why mm, not degrees (#976): the faired source itself read 5.4 deg of wobble on its gaps against itself (their walls turn 26 deg within
#   1.8 mm, so 0.2 mm of wander reads 5 deg), over the old 1.5 deg limit; in mm the Rove reads source 1.09, the bake 1.17, a point-sampled
#   bake whose gaps draw beads 1.34, the car before #1116 1.47 (gap p90).
import sys, os, json, time, math
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import numpy as np
from scipy import ndimage as nd
from PIL import Image
import zebra

CAR_MM = float(os.environ['CAR_MM'])
EDGE_DEG_PER_MM, EDGE_LUM_PER_MM, SEAM_MM, INSET_MM, DIR_MM, WIN_MM, SIDE_MM, GAP_DARK = 3.0, 0.02, 3.0, 12.0, 20.0, 12.0, 6.0, 0.10
MIN_PAINT_PANEL_M2 = 0.005   # smooth paint islands under 50 cm2 (honeycomb grille cells, dark trim ribs) are not body paint (#976)
LIMIT_EDGE_MM = float(os.environ.get('SEAM_LIMIT_EDGE_MM', '1.25'))   # one pixel of the gate's own 1.25 mm render
MIN_TURN_DEG_PER_MM = 2.0   # edge stray is read where the normal turns at least this fast across the seam
LIMIT_STRAY_MM = float(os.environ.get('SEAM_LIMIT_STRAY_MM', '1.0'))
MIN_COVERAGE = 0.8   # share of the reference's gap and crease pixels that must get a reading on the tested mesh
LUMA = np.array([0.2126, 0.7152, 0.0722])
SWING_MM, MIN_SWING_SHARE = 3.0, 0.5   # a seam kind must keep half the reference's normal turn across it, or it was melted
LOCAL_MM, MIN_REF_SWING_DEG, MAX_FLAT_RUN_MM = 5.0, 5.0, 50.0   # ... and so must every stretch of it: no run this long kept under half

def cameras(lo, hi, front):
    mid = (lo + hi) / 2; L = (hi - lo)[0]; fs = 1 if front == 'x>0' else -1
    up = np.array([0, 1.0, 0]); left = np.array([0, 0, -1.0 * fs]); fwd = np.array([fs * 1.0, 0, 0])
    return {'side': (mid, left + up * 0.08, L * 1.55, 2.4), 'front34': (mid, fwd * 0.8 + left * 0.6 + up * 0.28, L * 1.6, 1.8),
            'rear34': (mid, -fwd * 0.8 + left * 0.6 + up * 0.28, L * 1.6, 1.8)}

def render(path, views, mmpx, wheels=None, wells=None, control=False, use_nmap=True, frame=None):
    """Shade the views; frame = (lo, hi, front) of another mesh to use its cameras and tyres, so both meshes are seen along the
    same rays even when their bounds differ (the tested mesh is always drawn in the reference's frame)."""
    parts = zebra.load(path, control, use_nmap)
    if frame: lo, hi, front = frame
    else:
        front = json.load(open(wells))['front_is'] if wells else zebra.FRONT
        allp = np.concatenate([p['pos'] for p in parts]); lo, hi = allp.min(0), allp.max(0)
    MM = CAR_MM / (hi - lo)[0]
    scene, tyre = zebra.scene_of(parts, wheels, lo, hi, MM, front)
    cams = cameras(lo, hi, front); t = math.tan(math.atan(18 / 50)); out = {}
    for v in views:
        tgt, d, dist, aspect = cams[v]
        W = int(round(2 * t * dist * MM / mmpx)); H = int(round(W / aspect))
        out[v] = zebra.shade(parts, scene, tyre, *zebra.rays(tgt, d, dist, (W, H)), bilinear_colour=True)
        out[v]['mmpx'] = mmpx
    return out, (lo, hi, front)

def unit(N): return N / np.linalg.norm(N, axis=-1, keepdims=True).clip(1e-9)

def paint_mask(per):
    cols = np.concatenate([v['C'][v['valid'] & ~v['G'] & ~v['T']] for v in per.values()])
    q = np.clip((cols * 8).astype(int), 0, 7); key = q[:, 0] * 64 + q[:, 1] * 8 + q[:, 2]; mode = np.bincount(key).argmax()
    col = cols[key == mode].mean(0)
    return {k: v['valid'] & ~v['G'] & ~v['T'] & (np.linalg.norm(v['C'] - col, axis=-1) < 0.15) for k, v in per.items()}, col

def seams(v, paint):
    """Seam pixels, their along-seam direction and kind, from one rendered view."""
    mm = v['mmpx']; N = v['N']; lum = v['C'] @ LUMA; body = v['valid'] & ~v['T']
    s = max(1.0, 1.0 / mm)
    gl = nd.gaussian_gradient_magnitude(lum, s) / mm
    gn = np.sqrt(sum(nd.gaussian_gradient_magnitude(N[..., c], s) ** 2 for c in range(3))) / mm
    inner = nd.binary_erosion(body, iterations=int(round(INSET_MM / mm)))
    edge = ((np.degrees(gn) > EDGE_DEG_PER_MM) | (gl > EDGE_LUM_PER_MM)) & inner
    seam = nd.binary_dilation(edge, iterations=max(1, int(round(SEAM_MM / mm)))) & inner
    gx = nd.gaussian_filter(lum, s, order=(0, 1)); gy = nd.gaussian_filter(lum, s, order=(1, 0))
    Jxx, Jxy, Jyy = gx * gx, gx * gy, gy * gy
    for c in range(3):
        nx = nd.gaussian_filter(N[..., c], s, order=(0, 1)); ny = nd.gaussian_filter(N[..., c], s, order=(1, 0))
        Jxx = Jxx + nx * nx; Jxy = Jxy + nx * ny; Jyy = Jyy + ny * ny
    r = DIR_MM / mm; Jxx, Jxy, Jyy = (nd.gaussian_filter(J, r) for J in (Jxx, Jxy, Jyy))
    ang = 0.5 * np.arctan2(2 * Jxy, Jxx - Jyy)   # across the seam
    ax, ay = np.cos(ang), np.sin(ang); tx, ty = -ay, ax
    # Exclude fine high-gradient regions (e.g. a black honeycomb grille on a black car) whose colour matches paint:
    # erode smooth paint by 3 mm to break grille-bar skeletons, keep panels >= MIN_PAINT_PANEL_M2, then dilate back inside paint.
    smooth0 = paint & (np.degrees(gn) <= EDGE_DEG_PER_MM)
    er = max(1, int(round(3.0 / mm)))
    core = nd.binary_erosion(smooth0, iterations=er)
    lab, nl = nd.label(core)
    areas = nd.sum(np.ones_like(lab), lab, np.arange(1, nl + 1)) * (mm ** 2) / 1e6 if nl else np.zeros(0)
    big = np.isin(lab, 1 + np.nonzero(areas >= MIN_PAINT_PANEL_M2)[0])
    panel_paint = paint & nd.binary_dilation(big, iterations=er + max(1, int(round(SIDE_MM / mm))))
    ys, xs = np.nonzero(seam)
    h = SIDE_MM / mm
    def at(img, dy, dx, order=1): return nd.map_coordinates(img, [ys + dy, xs + dx], order=order, mode='nearest')
    pa = at(panel_paint.astype(float), h * ay[ys, xs], h * ax[ys, xs], 0) > 0.5; pb = at(panel_paint.astype(float), -h * ay[ys, xs], -h * ax[ys, xs], 0) > 0.5
    la = at(lum, h * ay[ys, xs], h * ax[ys, xs]); lb = at(lum, -h * ay[ys, xs], -h * ax[ys, xs])
    lmin = nd.minimum_filter(lum, size=max(3, int(round(4 / mm)) | 1))[ys, xs]
    # Dark-paint cars (luminance ~0.06) cannot drop by GAP_DARK=0.10: cap the drop to 40% of the darker flank (floor 0.02).
    drop = np.minimum(GAP_DARK, np.maximum(0.02, 0.4 * np.minimum(la, lb)))
    kind = np.where(~(pa & pb), 2, np.where(lmin < np.minimum(la, lb) - drop, 0, 1))   # 0 gap, 1 crease, 2 border
    return dict(ys=ys, xs=xs, tx=tx[ys, xs], ty=ty[ys, xs], ax=ax[ys, xs], ay=ay[ys, xs], kind=kind, seam=seam)

def swing(v, sm):
    """Normal turn across each seam pixel (deg): the shading normals SWING_MM to either side, across the seam."""
    mm = v['mmpx']; N = v['N']; h = SWING_MM / mm; ys, xs, ax, ay = sm['ys'], sm['xs'], sm['ax'], sm['ay']
    P = [np.stack([nd.map_coordinates(N[..., c], [ys + g * h * ay, xs + g * h * ax], order=1, mode='nearest') for c in range(3)], -1) for g in (1, -1)]
    return np.degrees(np.arccos(np.clip((unit(P[0]) * unit(P[1])).sum(-1), -1, 1)))

def flat_runs(rs, ts, kind, ys, xs, shape, mm):
    """Longest run (mm of seam) of each kind where the tested turn across the seam, averaged with the reference's over LOCAL_MM, is
    under MIN_SWING_SHARE of the reference's (and the reference turns at least MIN_REF_SWING_DEG there): one crease flattened
    while the others stay, which a kind-wide ratio would hide."""
    out = {}
    for k in range(2):
        m = kind == k
        if not m.any(): continue
        R = np.zeros(shape); T = np.zeros(shape); M = np.zeros(shape)
        R[ys[m], xs[m]] = rs[m]; T[ys[m], xs[m]] = ts[m]; M[ys[m], xs[m]] = 1
        sg = LOCAL_MM / mm; Mb = nd.gaussian_filter(M, sg).clip(1e-9)
        Rb = nd.gaussian_filter(R, sg) / Mb; Tb = nd.gaussian_filter(T, sg) / Mb
        flat = (M > 0) & (Rb >= MIN_REF_SWING_DEG) & (Tb < MIN_SWING_SHARE * Rb)
        lab, n = nd.label(flat, np.ones((3, 3)))
        px = nd.sum(flat, lab, np.arange(1, n + 1)) if n else np.zeros(0)
        out[KINDS[k]] = round(float(px.max() * mm ** 2 / (2 * SEAM_MM)), 1) if n else 0.0
    return out

def measure(v, sm, paint_lum=0.5):
    """Wobble (deg) and colour stray (mm) at the seam pixels sm, on the tested render v."""
    mm = v['mmpx']; N = v['N']; lum = v['C'] @ LUMA; body = (v['valid'] & ~v['T']).astype(float)
    K = int(round(WIN_MM / mm)); ts = np.arange(-K, K + 1, dtype=float); T = ts / K
    B = np.stack([np.ones_like(T), T, T * T], 1); Pr = np.eye(len(T)) - B @ np.linalg.pinv(B)   # quadratic detrend
    ys, xs, tx, ty = sm['ys'], sm['xs'], sm['tx'], sm['ty']
    Y = ys[:, None] + ts[None] * ty[:, None]; X = xs[:, None] + ts[None] * tx[:, None]
    ok = nd.map_coordinates(body, [Y, X], order=0, mode='constant').min(1) > 0.5
    S = np.stack([nd.map_coordinates(N[..., c], [Y, X], order=1, mode='nearest') for c in range(3)], -1)
    R = np.einsum('ij,njc->nic', Pr, S); wob = np.degrees(np.sqrt((R ** 2).sum(-1).mean(1)))
    Ls = nd.map_coordinates(lum, [Y, X], order=1, mode='nearest'); lr = np.sqrt(((Ls @ Pr.T) ** 2).mean(1))
    s = max(1.0, 1.0 / mm)
    gx = nd.gaussian_filter(lum, s, order=(0, 1))[ys, xs]; gy = nd.gaussian_filter(lum, s, order=(1, 0))[ys, xs]
    across = np.abs(gx * sm['ax'] + gy * sm['ay']) / mm   # luminance per mm across the seam
    flank = across > min(0.03, max(0.008, 0.15 * paint_lum))
    stray = np.where(flank, lr / np.maximum(across, 1e-6), np.nan)
    # edge stray: the same residual of the normal (rad) over the normal's turn across the seam (rad/mm, +-1 mm), in mm: how far the shading
    # edge wanders sideways, the unit a person sees. Degrees are not: on a gap's 26 deg walls 0.2 mm of wander reads 5 deg.
    h = 1.0 / mm; P = [unit(np.stack([nd.map_coordinates(N[..., c], [ys + g * h * sm['ay'], xs + g * h * sm['ax']], order=1, mode='nearest') for c in range(3)], -1)) for g in (1, -1)]
    turn = np.arccos(np.clip((P[0] * P[1]).sum(-1), -1, 1)) / 2.0
    edge = np.where(np.degrees(turn) >= MIN_TURN_DEG_PER_MM, np.radians(wob) / np.maximum(turn, 1e-9), np.nan)
    wob[~ok] = np.nan; stray[~ok] = np.nan; edge[~ok] = np.nan
    return wob, stray, edge

KINDS = ('gap', 'crease', 'border')

def summarise(rows):
    out = {}
    for k, name in enumerate(KINDS):
        w = np.concatenate([r['wob'][r['kind'] == k] for r in rows]); s = np.concatenate([r['stray'][r['kind'] == k] for r in rows])
        e = np.concatenate([r['edge'][r['kind'] == k] for r in rows]) if all('edge' in r for r in rows) else np.zeros(0)
        w = w[np.isfinite(w)]; s = s[np.isfinite(s)]; e = e[np.isfinite(e)]; mmpx = rows[0]['mmpx']
        out[name] = {'length_m': round(float(w.size * mmpx ** 2 / (2 * SEAM_MM) / 1000), 2),
                     'wobble_deg_mean': round(float(w.mean()), 2) if w.size else None,
                     'wobble_deg_p90': round(float(np.percentile(w, 90)), 2) if w.size else None,
                     'stray_mm_p50': round(float(np.median(s)), 2) if s.size else None,
                     'stray_mm_p90': round(float(np.percentile(s, 90)), 2) if s.size else None,
                     'edge_mm_p50': round(float(np.median(e)), 2) if e.size else None,
                     'edge_mm_p90': round(float(np.percentile(e, 90)), 2) if e.size else None}
    return out

def public(summary): return {k: {kk: vv for kk, vv in v.items() if not kk.startswith('_')} for k, v in summary.items()}

def verdict(car, cover, ref_has_gaps, kept=None, runs=None, ref_car=None, edge_cover=None):
    """car: summarise()'s rows; cover: share of the reference's pixels of each kind (gap, crease) the tested mesh gave a reading
    for, over the kinds the reference has. Returns (worst gap/crease edge stray p90 in mm, fails). Each kind is checked on its own
    against LIMIT_EDGE_MM (raised to the reference's own reading, capped at 2.0 mm, when the reference itself exceeds LIMIT_EDGE_MM
    so a bake that matches or beats its own 5M-triangle source does not fail on source-only geometry noise). A seam kind the tested
    mesh lost (an opening, a melted panel) fails on its own, so it cannot read as smooth or hide behind another kind's readings.
    kept: the tested mesh's mean normal turn across each kind's seams over the reference's; a kind smoothed away (a crease
    flattened into a plain panel reads no wobble) fails under MIN_SWING_SHARE. runs: flat_runs()'s longest flattened run of each
    kind over the views (mm), so one flattened crease fails even while the rest keep the kind's ratio up."""
    fails = [f'measured {c:.2f} of the reference {k} pixels < {MIN_COVERAGE}' for k, c in cover.items() if c < MIN_COVERAGE]
    fails += [f'measured {c:.2f} of the reference {k} edge-stray pixels < {MIN_COVERAGE}' for k, c in (edge_cover or {}).items() if c < MIN_COVERAGE]
    fails += [f'{k} seams keep {c:.2f} of the reference normal turn across them < {MIN_SWING_SHARE} (smoothed away)'
              for k, c in (kept or {}).items() if c < MIN_SWING_SHARE]
    fails += [f'a {r} mm run of {k} seam keeps under {MIN_SWING_SHARE} of the reference turn (> {MAX_FLAT_RUN_MM} mm: flattened)'
              for k, r in (runs or {}).items() if r > MAX_FLAT_RUN_MM]
    edges = {k: car[k].get('edge_mm_p90') for k in ('gap', 'crease') if car[k].get('edge_mm_p90') is not None}
    for k in ('gap', 'crease'):
        ref_needs = (k in cover) if ref_car is None else ref_car.get(k, {}).get('edge_mm_p90') is not None
        if ref_needs and k not in edges:
            fails.append(f'the reference has {k} seams but the tested mesh gave no edge stray reading')
    ep = max(edges.values(), default=None)
    if ep is None:
        if ref_car is None and not any('edge stray reading' in f for f in fails): fails.append('no gap or crease edge stray reading')
    else:
        for k, v in edges.items():
            rk = ref_car[k].get('edge_mm_p90') if ref_car and k in ref_car else None
            lim = min(2.0, max(LIMIT_EDGE_MM, rk)) if rk is not None else LIMIT_EDGE_MM
            if v > lim: fails.append(f'{k} edge stray p90 {v} mm > {lim}')
    wl = ep
    sp = car['gap']['stray_mm_p90']
    if sp is None and ref_has_gaps: fails.append('the reference has gaps but the tested mesh gave no colour stray reading')
    if sp is not None and sp > LIMIT_STRAY_MM: fails.append(f'gap colour stray p90 {sp} mm > {LIMIT_STRAY_MM}')
    return wl, fails

def run(path, tag, out, ref=None, views=('side', 'front34', 'rear34'), mmpx=1.25, wheels=None, wells=None, control=False, use_nmap=True):
    t0 = time.time(); os.makedirs(out, exist_ok=True)
    if ref:
        rper, frame = render(ref, views, mmpx, wheels, wells, use_nmap=False)   # the reference shape is the faired geometry (#976)
        per, _ = render(path, views, mmpx, wheels, wells, control, use_nmap, frame=frame)
    else: per, frame = rper, _ = render(path, views, mmpx, wheels, wells, control, use_nmap)
    rpaint, pcol = paint_mask(rper); plum = float(pcol @ LUMA)
    res = {'tag': tag, 'glb': path, 'ref': ref, 'control': control, 'normal_map': use_nmap, 'mm_per_px': mmpx,
           'limit_edge_mm': LIMIT_EDGE_MM, 'limit_stray_mm': LIMIT_STRAY_MM, 'views': {}}
    rows = []; ref_rows = []; ref_px = [0, 0, 0]; got_px = [0, 0, 0]; ref_epx = [0, 0, 0]; got_epx = [0, 0, 0]; ref_sw = [0.0, 0.0, 0.0]; got_sw = [0.0, 0.0, 0.0]; runs = {}
    for vn in views:
        v, rv = per[vn], rper[vn]
        if v['N'].shape != rv['N'].shape: raise ValueError(f'seamgate: {vn} renders differ in size {v["N"].shape} vs {rv["N"].shape}')
        sm = seams(rv, rpaint[vn]); wob, stray, edge = measure(v, sm, paint_lum=plum)
        row = dict(wob=wob, stray=stray, edge=edge, kind=sm['kind'], mmpx=mmpx); rows.append(row)
        re = None
        if ref:
            rw, rs2, re = measure(rv, sm, paint_lum=plum)
            ref_rows.append(dict(wob=rw, stray=rs2, edge=re, kind=sm['kind'], mmpx=mmpx))
        rs, ts_ = swing(rv, sm), swing(v, sm)
        for kk, r in flat_runs(rs, ts_, sm['kind'], sm['ys'], sm['xs'], rv['N'].shape[:2], mmpx).items(): runs[kk] = max(runs.get(kk, 0.0), r)
        for k in range(3):
            m = sm['kind'] == k; ref_px[k] += int(m.sum()); got_px[k] += int((m & np.isfinite(wob)).sum())
            if re is not None:
                rm = m & np.isfinite(re); ref_epx[k] += int(rm.sum()); got_epx[k] += int((rm & np.isfinite(edge)).sum())
            ref_sw[k] += float(rs[m].sum()); got_sw[k] += float(ts_[m].sum())
        res['views'][vn] = public(summarise([row]))
        img = np.zeros(v['N'].shape[:2] + (3,), np.float32)
        sh = np.clip((v['N'] * np.array([0.3, 0.8, 0.5])).sum(-1), 0, 1) * 0.35 + 0.1; img[v['valid']] = sh[v['valid'], None]
        hm = np.clip(np.nan_to_num(edge) / (2 * LIMIT_EDGE_MM), 0, 1); img[sm['ys'], sm['xs']] = np.stack([hm, 1 - np.abs(hm - 0.5) * 2, 1 - hm], -1)
        Image.fromarray((img * 255).astype(np.uint8)).save(f'{out}/seam-{tag}-{vn}.png')
    car = summarise(rows); res['car'] = public(car)
    ref_car = summarise(ref_rows) if ref_rows else None
    if ref_car: res['ref_car'] = public(ref_car)
    cover = {KINDS[k]: round(got_px[k] / ref_px[k], 3) for k in range(2) if ref_px[k]}
    edge_cover = {KINDS[k]: round(got_epx[k] / ref_epx[k], 3) for k in range(2) if ref_epx[k]}
    kept = {KINDS[k]: round(got_sw[k] / ref_sw[k], 3) for k in range(2) if ref_sw[k] > 0}
    wl, fails = verdict(car, cover, ref_px[0] > 0, kept, runs, ref_car=ref_car, edge_cover=edge_cover)
    res['gap_crease_edge_mm_p90'] = wl; res['coverage'] = cover; res['edge_coverage'] = edge_cover; res['swing_kept'] = kept; res['longest_flat_run_mm'] = runs
    res['verdict'] = 'FAIL' if fails else 'PASS'; res['fails'] = fails; res['seconds'] = round(time.time() - t0, 1)
    json.dump(res, open(f'{out}/seam-{tag}.json', 'w'), indent=1)
    print(tag, res['verdict'], res['gap_crease_edge_mm_p90'], json.dumps(res['car']), res['seconds'], 's', flush=True)
    return res

if __name__ == '__main__':
    a = sys.argv[1:]
    def opt(k, d=None): return a[a.index(k) + 1] if k in a else d
    run(a[0], a[1], a[2], ref=opt('--ref'), views=tuple(opt('--views', 'side,front34,rear34').split(',')), mmpx=float(opt('--mm-per-px', '1.25')),
        wheels=opt('--wheels'), wells=opt('--wells'), control='--control' in a, use_nmap='--no-nmap' not in a)
