# The uncut route's glass gate (#1002): does the mask map in car.glb reproduce the key views' glass?
#   python -I maskgate.py <body.glb> <car.glb> <key views dir> <mesh views dir> <out maskgate.json>      (CAR_MM set)
# Reads the finished car.glb (its outside mesh and its mask map, the way lampgate.py does), registers each key view to the body as
# lampmask.py does (the mesh view to the body by silhouette, the key view onto the mesh view), takes the outside texels that view sees
# square (weight > 0.3 and a ray from the view hits the body within VIS_MM of the texel), splats each class onto the view's image and
# compares the splat with the key view's own class mask. Per view and class: IoU, recall (key pixels the mask covers) and precision.
# Glass also gets its edge error: the distance from each edge pixel of the mask's glass to the nearest edge pixel of the key glass,
# in pixels and in mm by the view's scale (pieces of 400 px or more: windscreen, door glass, rear glass).
# The row that fails the gate is GLASS IoU per view (floor IOU_FLOOR = 0.85), glass edge quality (#961: smooth
# chart-local seam `jaggy_ratio <= 0.18`, detached specks on paint charts `speck_px <= 120`, interior glass gutters
# bled `gutter_miss_share <= 0.05`, anti-aliased seam ramp `aa_seam_share >= 0.80` with tight width
# `aa_ramp_width_px <= 6.0`), AND rendered close-up bright glass-speck pixels `render_bright_speck_px <= 120` measured
# directly on the shader-blended RGB renders of car.glb. On two-mesh cars (`pane_*` parts present), glass is drawn on
# the pane meshes so `outside` must carry zero glass texels (`R == 0`). Lamps are reported here; their area is gated
# by lampgate.py. This compares the mask with the key views, which are edited reference pictures: it is not a
# comparison against a photograph.
import sys, os, io, json
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import numpy as np
from scipy import ndimage as ndi
from PIL import Image
import cutlamps as CL
import glbw
import lampmask as LM
import lampgate
import projection

IOU_FLOOR, MIN_KEY_PX = 0.85, 400
# Glass-edge quality bounds (#961), derived from a 4.6 m car on a 1024 px outside atlas (~7 mm/texel) viewed at a
# ~3 m chase cam (~5.5 mm/screen px, so 1 mask texel ~= 1.3 screen px):
# - EDGE_SMOOTH_SIGMA = 2.0 (~14 mm reference curve); EDGE_JAGGY_MAX = 0.18 texels bounds mean contour ripple to
#   < 0.25 screen px (~1.3 mm) at 3 m chase cam.
# - SPECK_INTERIOR_MAX_PX = 50 (~24 cm2, far below the smallest real vent glass > 300 cm2) drops stray paint-chart
#   islands; SPECK_BORDER_MAX_PX = 16 (~8 cm2) keeps narrow UV-border corner slices; SPECK_PX_MAX = 120 (< 60 cm2).
# - GUTTER_MISS_MAX = 0.05 limits interior glass texels bordering unbled R <= 127 UV gutters (bilinear/mip dark seams).
# - AA_SEAM_MIN = 0.80 ensures fwidth sharpening has sub-texel gradient data; AA_RAMP_WIDTH_MAX = 6.0 texels (~42 mm
#   total 1..254 band, <= 21 mm per side, matching window weatherstrip width) rejects over-blurred masks.
# - RENDER_BRIGHT_SPECK_PX_MAX = 120 (< 15 cm2 across all 4 rendered views at ~3.5 mm/px) catches paint peeking through
#   dark glass in the actual shader-blended RGB output.
EDGE_SMOOTH_SIGMA = 2.0
EDGE_JAGGY_MAX, SPECK_INTERIOR_MAX_PX, SPECK_BORDER_MAX_PX, SPECK_PX_MAX = 0.18, 50, 16, 120
GUTTER_MISS_MAX, AA_SEAM_MIN, AA_RAMP_WIDTH_MAX = 0.05, 0.80, 6.0
RENDER_BRIGHT_SPECK_PX_MAX, RENDER_HOLE_MAX_PX, RENDER_DARK_SPECK_MAX_PX = 120, 20, 20
# A distance map (#2004, partmaps.py) reads the same on both sides of a UV cut, so a sliver of a pane on a chart of its own is not a speck
# and its two-texel contour has no smooth curve to stray from. The per-chart rules then judge charts of at least this many texels
# (about 13 dm2 at 1024 px); the rendered views below still read every sliver.
DISTANCE_CHART_MIN_PX = 3000


def px_per_mm_inverse(cam):
    """mm per image pixel of a view: the longest of the projected 1 m steps along x, y, z at the origin."""
    a = cam.proj(np.array([[0, 0, 0.0]]))
    steps = [np.hypot(*[(cam.proj(np.array([v]))[k] - a[k])[0] for k in (0, 1)]) for v in ([0, 0, 1000.0], [0, 1000.0, 0], [1000.0, 0, 0])]
    return 1000.0 / max(steps)


def distance_edges(car_p):
    """Whether the outside's mask map stores distances to outlines (partmaps.py marks its texture)."""
    J, _ = glbw.load(car_p)
    ni = next(i for i, n in enumerate(J['nodes']) if n.get('name') == 'outside')
    mat = J['materials'][J['meshes'][J['nodes'][ni]['mesh']]['primitives'][0]['material']]
    return (mat.get('extras', {}).get('maskTexture', {}).get('extras') or {}).get('edges') == 'distance'


def read_outside_base(car_p):
    """Outside material's baseColorTexture as float32 RGB in 0..1, or None if missing."""
    J, B = glbw.load(car_p)
    ni = next(i for i, n in enumerate(J['nodes']) if n.get('name') == 'outside')
    mat = J['materials'][J['meshes'][J['nodes'][ni]['mesh']]['primitives'][0]['material']]
    bt = mat.get('pbrMetallicRoughness', {}).get('baseColorTexture')
    if bt is None: return None
    bv = J['bufferViews'][J['images'][J['textures'][bt['index']]['source']]['bufferView']]
    o = bv.get('byteOffset', 0)
    return np.asarray(Image.open(io.BytesIO(B[o:o + bv['byteLength']])).convert('RGB'), dtype=np.float32) / 255.0


def load_car_atlas(body_p, car_p, cache=None, mesh_dir=None, key_dir=None):
    """The body, outside texels, class bools, mask RGBA8 array, covered-triangle id map, outside part, and has_panes flag."""
    parts = CL.read_glb(car_p)
    out = [p for p in parts if p['name'] == 'outside'][0]
    has_panes = any(p['name'].startswith('pane_') for p in parts)
    rgba = lampgate.read_outside_and_mask(car_p)[3]
    if rgba is None: raise SystemExit('car.glb carries no mask map')
    size = rgba.shape[0]
    body = projection.load(cache, body_p, out, size, mesh_dir, key_dir) if cache else None
    if body is None:
        body = CL.Body(CL.read_glb(body_p)[0], float(os.environ['CAR_MM']), geometry_only=True)
        ids = LM.raster_ids(out['uv'], out['idx'], size)
    else:
        ids = body.ids
    P = (out['pos'] - body.c0) * body.MM; N = out['nrm'] / np.maximum(np.linalg.norm(out['nrm'], axis=1, keepdims=True), 1e-12)
    yy, xx, tri, pt, nr = LM.texel_points(P, N, out['uv'], out['idx'], ids, size)
    return body, pt, nr, {c: rgba[yy, xx, k] > 127 for k, c in enumerate(LM.CLASSES)}, rgba, ids, out, has_panes


def load_car(body_p, car_p, cache=None, mesh_dir=None):
    """The body and the car's outside texels with the mask map's classes: (body, texel points pt, normals nr, {class: texel bool})."""
    return load_car_atlas(body_p, car_p, cache, mesh_dir)[:4]


def glass_edge_quality(glass_u8, covered, speck_interior_max_px=SPECK_INTERIOR_MAX_PX, speck_border_max_px=SPECK_BORDER_MAX_PX, min_chart_px=0):
    """Measures glass-mask edge quality directly from the 8-bit glass channel (R) and covered atlas mask (ids > 0):
    - gutter_miss_share: interior glass texels (not on a glass/paint seam) 8-adjacent to an uncovered texel with R <= 127.
    - jaggy_ratio: share of covered glass/paint seam band disagreeing with a chart-local smooth contour (sigma=2.0).
    - speck_px / specks: detached glass islands (< speck_interior_max_px strictly inside paint, or < speck_border_max_px
      at a UV chart border) sitting on UV charts that also contain paint.
    - holes_px: covered non-glass pixels completely enclosed inside glass within a UV chart.
    - aa_seam_share: share of covered glass/paint seam texels (both sides) carrying intermediate ramp values (1..254).
    - aa_ramp_width_px: mean width in texels of intermediate (1..254) covered texels per glass/paint seam texel.
    """
    H, W = covered.shape
    g = (glass_u8 > 127) & covered
    paint = covered & ~g
    struct8 = np.ones((3, 3), int)
    seam_all = g & ndi.binary_dilation(paint, structure=struct8)
    g_interior = g & ~seam_all
    uncov_adj_g = g_interior & ndi.binary_dilation(~covered, structure=struct8)
    uncov_low_adj_g = g_interior & ndi.binary_dilation((~covered) & (glass_u8 <= 127), structure=struct8)
    gutter_miss_px = int(uncov_low_adj_g.sum())
    gutter_miss_share = float(gutter_miss_px / max(int(uncov_adj_g.sum()), 1)) if uncov_adj_g.any() else 0.0

    chart_id, _ = ndi.label(covered, structure=struct8)
    slices = ndi.find_objects(chart_id)
    glass_charts = np.unique(chart_id[g])
    glass_charts = glass_charts[glass_charts > 0]
    seam_total = 0; jaggy_total = 0; holes_total = 0; specks = 0; speck_px = 0
    aa_num = 0; aa_den = 0; aa_inter_total = 0
    pad = 8
    for cid in glass_charts:
        sl = slices[cid - 1]
        y0 = max(0, sl[0].start - pad); y1 = min(H, sl[0].stop + pad)
        x0 = max(0, sl[1].start - pad); x1 = min(W, sl[1].stop + pad)
        sub_cov = (chart_id[y0:y1, x0:x1] == cid)
        if sub_cov.sum() < min_chart_px: continue
        sub_g = g[y0:y1, x0:x1] & sub_cov
        sub_p = sub_cov & ~sub_g
        if not sub_p.any(): continue
        sub_r = glass_u8[y0:y1, x0:x1]
        sub_border = sub_cov & ndi.binary_dilation(~sub_cov, structure=struct8)
        seam_g = sub_g & ndi.binary_dilation(sub_p, iterations=1)
        seam_p = sub_p & ndi.binary_dilation(sub_g, iterations=1)
        seam_n = int(seam_g.sum())
        if seam_n == 0: continue
        seam_total += seam_n
        seam_both = seam_g | seam_p
        aa_num += int(((sub_r[seam_both] > 0) & (sub_r[seam_both] < 255)).sum())
        aa_den += int(seam_both.sum())
        aa_inter_total += int(((sub_r > 0) & (sub_r < 255) & sub_cov).sum())
        gl, gn = ndi.label(sub_g)
        if gn > 0:
            gs = np.bincount(gl.ravel()); gs[0] = 0
            touches_border = np.bincount(gl[sub_border].ravel(), minlength=gn + 1) > 0
            limits = np.where(touches_border, speck_border_max_px, speck_interior_max_px)
            is_speck = (np.arange(gn + 1) > 0) & (gs < limits)
            specks += int(is_speck.sum()); speck_px += int(gs[is_speck].sum())
        _, idx = ndi.distance_transform_edt(~sub_cov, return_indices=True)
        pad_g = sub_g[idx[0], idx[1]]
        holes_total += int((ndi.binary_fill_holes(pad_g) & ~pad_g & sub_cov).sum())
        sm = ndi.gaussian_filter(pad_g.astype(np.float32), EDGE_SMOOTH_SIGMA) > 0.5
        band = ndi.binary_dilation(seam_g, iterations=3) & sub_cov
        jaggy_total += int(((sub_g ^ sm) & band).sum())
    return {
        'seam_px': seam_total,
        'jaggy_ratio': round(float(jaggy_total / max(seam_total, 1)), 3) if seam_total else 0.0,
        'specks': specks,
        'speck_px': speck_px,
        'holes_px': holes_total,
        'gutter_miss_px': gutter_miss_px,
        'gutter_miss_share': round(gutter_miss_share, 3),
        'aa_seam_share': round(float(aa_num / max(aa_den, 1)), 3) if aa_den else 1.0,
        'aa_ramp_width_px': round(float(aa_inter_total / max(seam_total, 1)), 2) if seam_total else 0.0,
    }


def render_frame_specks(rgb, glass_alpha, hit_mask, max_hole_px=RENDER_HOLE_MAX_PX, max_dark_px=RENDER_DARK_SPECK_MAX_PX):
    """Detects visible glass-seam specks directly in a rendered RGB frame (0..1 float or 0..255 uint8):
    - bright_hole_px: small enclosed non-glass holes (< max_hole_px) inside rendered glass showing bright paint (lum > 45).
    - interior_speck_px: isolated bright pixels strictly inside eroded dark glass (med5 < 40, lum - med5 > 35).
    - dark_speck_px: tiny detached dark glass islands (< max_dark_px) sitting on bright paint (med5 > 55, med5 - lum > 30).
    """
    arr = np.asarray(rgb, dtype=np.float32)
    if arr.max() <= 1.0 + 1e-6: arr = arr * 255.0
    lum = 0.2126 * arr[..., 0] + 0.7152 * arr[..., 1] + 0.0722 * arr[..., 2]
    ok = np.asarray(hit_mask, dtype=bool)
    rg = (np.asarray(glass_alpha, dtype=np.float32) > 0.5) & ok
    holes = ndi.binary_fill_holes(rg) & ~rg & ok
    hl, _ = ndi.label(holes); hs = np.bincount(hl.ravel()); hs[0] = 0
    bright_holes = np.isin(hl, np.where((hs > 0) & (hs < max_hole_px))[0]) & (lum > 45.0)
    med5 = ndi.median_filter(lum, size=5)
    rg_int = ndi.binary_erosion(rg, iterations=1)
    interior_specks = rg_int & (med5 < 40.0) & ((lum - med5) > 35.0)
    gl, _ = ndi.label(rg); gs = np.bincount(gl.ravel()); gs[0] = 0
    dark_specks = np.isin(gl, np.where((gs > 0) & (gs < max_dark_px))[0]) & (med5 > 55.0) & ((med5 - lum) > 30.0)
    bh, isp, dsp = int(bright_holes.sum()), int(interior_specks.sum()), int(dark_specks.sum())
    return {'bright_hole_px': bh, 'interior_speck_px': isp, 'bright_speck_px': bh + isp, 'dark_speck_px': dsp}


def render_glass_views(body, base, out, rgba, cams_and_shapes):
    """Renders car.glb's outside mesh across the 4 views with bilinear baseColor + mask.r + husk-view.ts litMask
    screen-space fwidth/smoothstep sharpening, then runs render_frame_specks on each rendered RGB image."""
    P = (out['pos'] - body.c0) * body.MM
    scn = CL.scene_of(P, out['idx'])
    UV, IDX = out['uv'], out['idx']
    bh, bw = base.shape[:2]; mh, mw = rgba.shape[:2]
    m_r = rgba[..., 0].astype(np.float32) / 255.0
    tint = np.array([0.02, 0.025, 0.03], dtype=np.float32)
    per_v = {}; tot_bh = 0; tot_isp = 0; tot_dsp = 0
    for v, (cam, H, W) in cams_and_shapes.items():
        pu, pw = cam.proj(P)
        x0, x1 = max(0, int(np.floor(pu.min())) - 4), min(W, int(np.ceil(pu.max())) + 5)
        y0, y1 = max(0, int(np.floor(pw.min())) - 4), min(H, int(np.ceil(pw.max())) + 5)
        ch, cw = y1 - y0, x1 - x0
        if ch <= 0 or cw <= 0: continue
        yy, xx = np.mgrid[y0:y1, x0:x1]
        O, D = cam.rays(xx.ravel().astype(np.float32), yy.ravel().astype(np.float32))
        hit = CL.cast(scn, O, D)
        ok = np.isfinite(hit['t_hit']) & (hit['primitive_ids'] != 0xFFFFFFFF); ok2 = ok.reshape(ch, cw)
        if not ok.any(): continue
        tid = hit['primitive_ids'][ok].astype(np.int64); buv = hit['primitive_uvs'][ok]
        w1, w2 = buv[:, 0], buv[:, 1]; w0 = 1.0 - w1 - w2
        tuv = w0[:, None] * UV[IDX[tid, 0]] + w1[:, None] * UV[IDX[tid, 1]] + w2[:, None] * UV[IDX[tid, 2]]
        u_b = np.clip(tuv[:, 0] * bw - 0.5, 0, bw - 1); v_b = np.clip(tuv[:, 1] * bh - 0.5, 0, bh - 1)
        u_m = np.clip(tuv[:, 0] * mw - 0.5, 0, mw - 1); v_m = np.clip(tuv[:, 1] * mh - 0.5, 0, mh - 1)
        col = np.stack([ndi.map_coordinates(base[..., c], [v_b, u_b], order=1, mode='nearest') for c in range(3)], -1)
        mr_img = np.zeros((ch, cw), np.float32); mr_img[ok2] = ndi.map_coordinates(m_r, [v_m, u_m], order=1, mode='nearest')
        dx = np.abs(np.diff(mr_img, axis=1, append=mr_img[:, -1:]))
        dy = np.abs(np.diff(mr_img, axis=0, append=mr_img[-1:, :]))
        fw = np.clip((dx + dy) * 0.65, 0.015, 0.49)
        t = np.clip((mr_img - (0.5 - fw)) / np.maximum(2.0 * fw, 1e-6), 0.0, 1.0)
        glass = t * t * (3.0 - 2.0 * t)
        img = np.full((ch, cw, 3), 0.5, np.float32)
        g_ok = glass[ok2][:, None]
        img[ok2] = col * (1.0 - g_ok) + tint * g_ok
        r = render_frame_specks(img, glass, ok2)
        per_v[v] = r; tot_bh += r['bright_hole_px']; tot_isp += r['interior_speck_px']; tot_dsp += r['dark_speck_px']
    return {'bright_hole_px': tot_bh, 'interior_speck_px': tot_isp, 'bright_speck_px': tot_bh + tot_isp, 'dark_speck_px': tot_dsp, 'views': per_v}


def judge_edge_quality(q, render_q=None):
    """Judges `glass_edge_quality` (and optional `render_glass_views`) against close-up seam ceilings/floors (#961)."""
    bad = []
    if q['seam_px'] > 0:
        if q['jaggy_ratio'] > EDGE_JAGGY_MAX: bad.append(f"jaggy_ratio {q['jaggy_ratio']} > {EDGE_JAGGY_MAX}")
        if q['speck_px'] > SPECK_PX_MAX: bad.append(f"speck_px {q['speck_px']} > {SPECK_PX_MAX} ({q['specks']} specks)")
        if q['aa_seam_share'] < AA_SEAM_MIN: bad.append(f"aa_seam_share {q['aa_seam_share']} < {AA_SEAM_MIN}")
        if q['aa_ramp_width_px'] > AA_RAMP_WIDTH_MAX: bad.append(f"aa_ramp_width_px {q['aa_ramp_width_px']} > {AA_RAMP_WIDTH_MAX}")
    if q['gutter_miss_share'] > GUTTER_MISS_MAX: bad.append(f"gutter_miss_share {q['gutter_miss_share']} > {GUTTER_MISS_MAX} ({q['gutter_miss_px']} px)")
    if render_q is not None and render_q['bright_speck_px'] > RENDER_BRIGHT_SPECK_PX_MAX:
        bad.append(f"render_bright_speck_px {render_q['bright_speck_px']} > {RENDER_BRIGHT_SPECK_PX_MAX}")
    limits = {'jaggy_ratio_max': EDGE_JAGGY_MAX, 'speck_px_max': SPECK_PX_MAX, 'gutter_miss_share_max': GUTTER_MISS_MAX,
              'aa_seam_share_min': AA_SEAM_MIN, 'aa_ramp_width_px_max': AA_RAMP_WIDTH_MAX,
              'render_bright_speck_px_max': RENDER_BRIGHT_SPECK_PX_MAX}
    out = {**q, 'limits': limits, 'PASS': not bad,
           'why': 'glass seam is smooth, anti-aliased, tight, speck-free and gutter-bled' if not bad else 'ragged glass edge: ' + '; '.join(bad)}
    if render_q is not None: out['render_specks'] = render_q
    return out


def project_view(body, pt, nr, v, mv):
    """One mesh view's frame: (cam, registration report, candidate texel ids, their pixels iy, ix, H, W). Texels the view sees square, as maskgate.measure reads them."""
    H, W = mv.shape[:2]
    cached = getattr(body, 'views', {}).get(v)
    cam, reg = cached[:2] if cached else CL.register_view(body, v, mv)
    u, w = cam.proj(pt); wt = np.clip((nr @ cam.t - LM.MIN_GRAZE) / 0.3, 0, 1)
    inside = (u > 1) & (u < W - 2) & (w > 1) & (w < H - 2); cand = np.where(inside & (wt > 0.3))[0]
    cand = cand[cached[3][cand]] if cached else LM.visible(body.scn, cam, u, w, pt, cand)
    # register_view fits integer pixel centres and vote_texels samples there.
    # Truncating the projected coordinates shifts both masks up and left.
    iy, ix = np.rint(w[cand]).astype(int), np.rint(u[cand]).astype(int)
    return cam, reg, cand, iy, ix, H, W


def measure(body_p, car_p, key_dir, mesh_dir, cache=None):
    body, pt, nr, cls, rgba, ids, out, has_panes = load_car_atlas(body_p, car_p, cache, mesh_dir, key_dir)
    if has_panes:
        glass_px = int(((rgba[..., 0] > 0) & (ids > 0)).sum())
        ok = glass_px == 0
        edge_q = {'has_panes': True, 'outside_glass_px': glass_px, 'PASS': ok,
                  'why': 'two-mesh pane car leaves outside glass channel at 0' if ok else f'two-mesh pane car leaks {glass_px} glass texels onto outside'}
        return {}, edge_q
    res = {}; cams = {}
    for v in CL.VIEWS:
        k8 = np.asarray(Image.open(f'{key_dir}/{v}.png').convert('RGB')); mv = CL.load_rgb(f'{mesh_dir}/{v}.png'); H, W = mv.shape[:2]
        cam, reg, cand, iy, ix, H, W = project_view(body, pt, nr, v, mv)
        cams[v] = (cam, H, W)
        kr = np.asarray(Image.fromarray(k8).resize((W, H), Image.Resampling.LANCZOS)).astype(np.float32) / 255.0
        q = body.views[v][2] if hasattr(body, 'views') else CL.fit_frame(mv, kr)[0]
        key = {c: CL.warp_frame(q, np.asarray(Image.fromarray(LM.key_mask(k8, LM.KEYS[c]).astype(np.float32), 'F').resize((W, H), Image.Resampling.BILINEAR)), (H, W)) > 0.5 for c in LM.CLASSES}
        pxmm = px_per_mm_inverse(cam)
        seen = np.zeros((H, W), bool); seen[iy, ix] = True; seen = ndi.binary_closing(seen, iterations=3)
        r = {'mesh_reg_mm': reg, 'mm_per_px': round(float(pxmm), 3)}
        for c in LM.CLASSES:
            pred = np.zeros((H, W), bool); pred[iy, ix] = cls[c][cand]
            pred = ndi.binary_closing(pred, iterations=2) & seen; kk = key[c] & seen
            if kk.sum() < 30 and pred.sum() < 30: continue
            inter = (pred & kk).sum(); union = (pred | kk).sum()
            e = {'key_px': int(kk.sum()), 'mask_px': int(pred.sum()), 'iou': round(float(inter / max(union, 1)), 3), 'recall': round(float(inter / max(kk.sum(), 1)), 3), 'precision': round(float(inter / max(pred.sum(), 1)), 3)}
            if c == 'glass':
                lab, n = ndi.label(kk); big = np.isin(lab, [i for i in range(1, n + 1) if (lab == i).sum() >= MIN_KEY_PX])
                kedge = big & ~ndi.binary_erosion(big); mb = ndi.binary_dilation(big, iterations=6) & pred; medge = mb & ~ndi.binary_erosion(mb)
                if kedge.any() and medge.any():
                    d = np.r_[ndi.distance_transform_edt(~medge)[kedge], ndi.distance_transform_edt(~kedge)[medge]]
                    e['edge_mm_p50'] = round(float(np.median(d)) * float(pxmm), 1); e['edge_mm_p95'] = round(float(np.percentile(d, 95)) * float(pxmm), 1)
                e['pieces_over_400px'] = int(sum((lab == i).sum() >= MIN_KEY_PX for i in range(1, n + 1)))
            r[c] = e
        res[v] = r
    base = read_outside_base(car_p)
    render_q = render_glass_views(body, base, out, rgba, cams) if base is not None else None
    chart_min = DISTANCE_CHART_MIN_PX if distance_edges(car_p) else 0
    return res, judge_edge_quality(glass_edge_quality(rgba[..., 0], ids > 0, min_chart_px=chart_min), render_q)


def main():
    body_p, car_p, key_dir, mesh_dir, outp = sys.argv[1:6]
    views, edge_q = measure(body_p, car_p, key_dir, mesh_dir, sys.argv[6] if len(sys.argv) > 6 else None)
    if edge_q.get('has_panes'):
        res = {'has_panes': True, 'edge_quality': edge_q, 'PASS': bool(edge_q['PASS']), 'why': edge_q['why']}
        json.dump(res, open(outp, 'w'), indent=1); print(json.dumps(res)); return
    rows = {v: r['glass'] for v, r in views.items() if 'glass' in r and r['glass']['key_px'] >= MIN_KEY_PX}
    low = [f"{v} {g['iou']}" for v, g in rows.items() if g['iou'] < IOU_FLOOR]
    iou_ok = bool(rows) and not low
    edge_ok = bool(edge_q['PASS'])
    why = []
    if not rows: why.append('no view shows glass')
    elif low: why.append(f'glass IoU under {IOU_FLOOR}: {", ".join(low)}')
    if not edge_ok: why.append(edge_q['why'])
    res = {'iou_floor': IOU_FLOOR, 'glass_rows': {v: g['iou'] for v, g in rows.items()}, 'edge_quality': edge_q, 'views': views,
           'compared_with': 'the key views (edited reference pictures), not a photograph',
           'PASS': iou_ok and edge_ok,
           'why': 'glass IoU and edge quality hold in every view that shows glass' if (iou_ok and edge_ok) else '; '.join(why)}
    json.dump(res, open(outp, 'w'), indent=1); print(json.dumps({k: res[k] for k in ('iou_floor', 'glass_rows', 'edge_quality', 'PASS', 'why')}))


if __name__ == '__main__': main()
