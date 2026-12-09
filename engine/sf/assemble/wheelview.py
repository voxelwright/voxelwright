# Default tyre radius from the reference side views (left.png, right.png), as the `views` node writes them: backdrop pure
# white, whatever it was in the source pictures (views.py).   python -I wheelview.py <views dir> <car length mm>
# Pixel constants are for 2752 px wide views and scale with the width (sc). Wheels: solid dark (< 60, holes filled, so a light
# rim inside a dark tyre counts) runs wider than 100 sc px in the row 40 sc px above the car's lowest row. Floor: lowest dark
# pixel in the wheel's column band. Tyre (#1002): the outline circle, found from what every side view has, the tyre's dark edge
# against the light backdrop on the lower arc (8-72 and 108-172 degrees below the hub line, skipping the contact patch, where
# the tyre flattens, and the top half, where the wheel well joins the tyre). Search over centre x across the run, outline
# radius, and deflection (outline bottom up to 0.08 R below the floor: a loaded tyre's hub is nearer the floor than its outline
# radius); score = mean of max(0, outside - inside) grey, 3 sc px and 0.75 px each side of the circle (the wide pair finds
# the edge through anti-aliasing, the narrow pair places it). Hub: the outline's centre, unless a
# light hub badge (the largest light > 110 blob enclosed by dark near the run middle) sits within 0.05 R of it and gives a
# radius within 5%: then the badge, which is the axle itself where perspective shows a little tread on one side. Radius =
# floor - hub row, scaled by car length / the car's length in px. The arch (wells.json) bounds it from above in wheels.py.
import sys, json, numpy as np
from PIL import Image
from scipy import ndimage
TH = np.deg2rad(np.r_[np.arange(8, 72, 2), np.arange(110, 174, 2)])  # y down: 90 is the bottom of the tyre
def _score(im, cxs, cy, R, k):
    c, s_ = np.cos(TH)[None], np.sin(TH)[None]; cx = np.asarray(cxs, float)[:, None]
    def at(r):
        xs = cx + c * r; ys = np.broadcast_to(cy + s_ * r, xs.shape)
        return ndimage.map_coordinates(im, [ys.ravel(), xs.ravel()], order=1, mode='nearest').reshape(xs.shape)
    return (np.maximum(at(R + k) - at(R - k), 0) + np.maximum(at(R + 0.75) - at(R - 0.75), 0)).mean(1) / 2
def outline(im, a, b, floor, sc):
    """The tyre's outline circle over the dark run a..b with its lowest dark row at floor: (cx, cy, R, score, at_edge)."""
    half = (b - a) / 2; k = max(1.5, 3 * sc); st = max(0.5, sc); fl = floor + 0.5; best = (-1, 0, 0, 0)
    def search(cxs, Rs, dls):
        nonlocal best
        for R in Rs:
            for dl in dls(R):
                sc_ = _score(im, cxs, fl - R + dl, R, k); j = int(np.argmax(sc_))
                if sc_[j] > best[0]: best = (float(sc_[j]), float(cxs[j]), float(fl - R + dl), float(R))
    lo, hi = a - 0.1 * half, b + 0.1 * half
    search(np.arange(lo, hi, 2 * st), np.arange(0.5 * half, 2.6 * half, 2 * st), lambda R: np.arange(0, 0.08 * R, 2 * st))
    _, cx0, cy0, R0 = best
    search(np.arange(cx0 - 3 * st, cx0 + 3 * st, 0.5 * st), np.arange(R0 - 3 * st, R0 + 3 * st, 0.5 * st),
           lambda R: np.arange(max(0, fl - R - cy0 - 3 * st), min(0.08 * R, fl - R - cy0 + 3 * st) + 1e-9, 0.5 * st))
    score, cx, cy, R = best
    return cx, cy, R, score, bool(cx < lo + 4 * st or cx > hi - 4 * st)
def measure(path, car_mm):
    im = np.asarray(Image.open(path).convert('L')).astype(float); H, W = im.shape; sc = W / 2752
    fg = im < 235; cols = np.nonzero(fg.sum(0) > 3)[0]; x0, x1 = cols.min(), cols.max(); mmpx = car_mm / (x1 - x0)
    dark = im < 60; ground = np.nonzero(fg.sum(1) > 3)[0].max(); solid = ndimage.binary_fill_holes(dark)
    xs = np.nonzero(solid[ground - int(round(40 * sc))])[0]; runs = [r for r in np.split(xs, np.where(np.diff(xs) > 3)[0] + 1) if len(r) > 100 * sc]
    res = []
    for run in runs:
        a, b = run.min(), run.max(); xc = (a + b) / 2; half = (b - a) / 2
        floor = int(np.nonzero(dark[:, int(a + half * 0.5):int(b - half * 0.5)].any(1))[0].max())
        ocx, ocy, oR, oscore, at_edge = outline(im, a, b, floor, sc)
        if at_edge: continue
        y0 = max(0, int(floor - 4 * half)); win = (slice(y0, floor), slice(max(0, int(xc - 0.6 * half * 2)), int(xc + 0.6 * half * 2)))
        light = (im[win] > 110) & ndimage.binary_fill_holes(dark[win] | (im[win] > 110))
        # keep light blobs fully enclosed by dark (not touching the window edge or the white body)
        lab, n = ndimage.label(light); best = None
        for k in range(1, n + 1):
            ys, xs_ = np.nonzero(lab == k)
            if abs(xs_.mean() + win[1].start - xc) > 0.2 * half: continue  # the badge sits on the wheel's vertical centre line
            if len(ys) < 30 * sc * sc or ys.min() == 0 or xs_.min() == 0 or xs_.max() == light.shape[1] - 1: continue
            ring = ndimage.binary_dilation(lab == k, iterations=3) & ~(lab == k)
            if dark[win][ring].mean() < 0.7: continue
            if best is None or len(ys) > best[0]: best = (len(ys), ys.mean() + y0, xs_.mean() + win[1].start)
        oRad = floor - ocy; hub = 'outline'; cx, cy = ocx, ocy
        if best is not None and np.hypot(best[2] - ocx, best[1] - ocy) <= 0.05 * oRad and abs((floor - best[1]) / oRad - 1) <= 0.05:
            hub = 'badge'; cx, cy = best[2], best[1]
        R = floor - cy
        res.append({'run_px': [int(a), int(b)], 'centre_px': [round(cx, 1), round(cy, 1)], 'hub_from': hub, 'badge_px': best[0] if best else None, 'floor_px': floor,
                    'radius_px': round(R, 1), 'radius_mm': round(R * mmpx, 1), 'centre_vs_run_mid_px': round(cx - xc, 1),
                    'outline': {'centre_px': [round(ocx, 1), round(ocy, 1)], 'radius_px': round(floor - ocy, 1), 'outline_radius_px': round(oR, 1), 'score': round(oscore, 1)},
                    'badge_centre_px': [round(best[2], 1), round(best[1], 1)] if best else None})
    res = sorted(res, key=lambda r: r['run_px'][0])
    # Body landmarks in the same view (husk8): body lowest row = over the columns outside every tyre (|x - hub x| > 1.15 R),
    # the last row of the car before the white gap above the ground shadow; roof row = topmost foreground row.
    # Arch edge per wheel: in the columns within 0.25 R of the hub, scanning up from the tyre top, the top of the very
    # dark (< WELL) wheel-well run, which ends where the arch lip/cladding (lighter) begins.
    WELL = 14
    top = int(np.nonzero(fg.sum(1) > 3)[0].min()); low = []
    for c in range(x0 + 2, x1 - 1):
        if any(abs(c - w['centre_px'][0]) < 1.15 * w['radius_px'] for w in res): continue
        col = im[:, c]; dk = np.nonzero(col < 200)[0]
        if not len(dk): continue
        r = int(dk.min()); mid = int((top + ground) / 2)
        wh = np.nonzero(col[mid:] >= 250)[0]
        if len(wh): low.append((c, mid + wh[0] - 1))
    lowc = np.array(low); body_low = int(np.percentile(lowc[:, 1], 99)) if low else None
    # sill: median silhouette bottom over the columns between the two tyres (same rule as meshside.py)
    sill = None
    if len(res) == 2 and low:
        a_, b_ = res[0]['centre_px'][0], res[1]['centre_px'][0]; sel = (lowc[:, 0] > a_) & (lowc[:, 0] < b_)
        sill = float(np.median(lowc[sel, 1])) if sel.any() else None
    for w in res:
        cx, cy, R = w['centre_px'][0], w['centre_px'][1], w['radius_px']; edges = []
        for c in range(int(cx - 0.25 * R), int(cx + 0.25 * R) + 1):
            col = im[:, c]; r = int(cy - R) + 2
            while r > 0 and col[r] >= WELL: r -= 1          # tyre tread up to the well
            while r > 0 and col[r] < WELL: r -= 1           # through the dark well
            edges.append(r + 1)
        w['arch_edge_px'] = round(float(np.median(edges)), 1); w['gap_above_tyre_px'] = round(float(cy - R - w['arch_edge_px']), 1)
        w['body_low_above_floor_px'] = w['floor_px'] - body_low if body_low is not None else None
        w['sill_above_floor_px'] = round(w['floor_px'] - sill, 1) if sill is not None else None
    return {'mm_per_px': round(mmpx, 3), 'car_px': int(x1 - x0), 'roof_px': top, 'body_low_px': body_low, 'sill_px': sill, 'ground_px': int(ground), 'wheels': res}
if __name__ == '__main__':
    views, car_mm = sys.argv[1], float(sys.argv[2])
    out = {s: measure(f'{views}/{s}.png', car_mm) for s in ('left', 'right')}
    L = np.array(sorted(w['radius_mm'] for w in out['left']['wheels'])); R = np.array(sorted(w['radius_mm'] for w in out['right']['wheels']))
    out['left_right_diff'] = round(float(np.abs(L - R).max() / L.mean()), 4) if len(L) == len(R) and len(L) else None
    print(json.dumps(out, indent=1))

# husk10b (#960): the arch opening in the reference side view, measured like wells.py measures the mesh's.
# Well = very dark pixels (< WELL); the crescent between tyre and arch lip is one connected component above the hub.
# Per column within 1.4 R of the hub, the top of that component is the lip's inner edge; a Kasa circle fit on the edge
# points above the hub row gives the arch centre and radius (px). Returned per wheel in the measure() order.
def kasa(px, py):
    A = np.stack([px, py, np.ones_like(px)], 1); c = np.linalg.lstsq(A, px ** 2 + py ** 2, rcond=None)[0]
    cx, cy = c[0] / 2, c[1] / 2; return cx, cy, float(np.sqrt(c[2] + cx ** 2 + cy ** 2))
def arches(path, wheels, WELL=14):
    im = np.asarray(Image.open(path).convert('L')).astype(float); out = []
    for w in wheels:
        cx, cy, R = w['centre_px'][0], w['centre_px'][1], w['radius_px']
        y0, y1 = int(cy - 1.6 * R), int(cy); x0, x1 = int(cx - 1.4 * R), int(cx + 1.4 * R)
        well = im[y0:y1, x0:x1] < WELL; lab, n = ndimage.label(well)
        # the crescent: the largest dark component touching the column band over the hub
        band = lab[:, int(0.4 * (x1 - x0)):int(0.6 * (x1 - x0))]; ids, cnt = np.unique(band[band > 0], return_counts=True)
        sizes = ndimage.sum(well, lab, ids); k = ids[np.argmax(sizes)]; comp = lab == k
        cols = np.nonzero(comp.any(0))[0]; top = np.array([np.nonzero(comp[:, c])[0].min() for c in cols], float)
        px, py = cols + x0, top + y0; sel = py < cy - 0.05 * R
        ax, ay, aR = kasa(px[sel].astype(float), py[sel])
        res = np.hypot(px[sel] - ax, py[sel] - ay) - aR
        out.append({'arch_centre_px': [round(ax, 1), round(ay, 1)], 'arch_radius_px': round(aR, 1), 'fit_points': int(sel.sum()),
                    'fit_rms_px': round(float(np.sqrt((res ** 2).mean())), 2)})
    return out
