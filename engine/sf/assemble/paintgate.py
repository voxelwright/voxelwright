# Paint gate (#2004): is the source picture's paint marked as paint wherever it shows outside glass and lamps? Where it is not, a respray
# leaves the source picture's colour on the car (on the Hoshi, strips of blue beside every lamp).
#   python -I paintgate.py <car.glb> <out paintgate.json>      (CAR_MM set)
#   python -I paintgate.py --selftest
# Reads only the finished car.glb: the outside's colour map, mask map and material map, as husk-pack.mjs takes them. The paint's hue is
# read from the colour map itself. A texel counts when it has that hue strongly, lies on a face a person can see (its normal reaches open
# air and does not point at the road), is inside no part of the mask, and the material's paint channel is under half.
# The bound is what a person sees: at the chase camera one screen pixel is about 5.5 mm (0.3 cm2), so MAX_CM2 is about 330 pixels of
# leftover colour over the whole car. A car whose paint has no hue (white, black, silver) is not judged: its leftover reads as paint.
import io, json, os, sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import numpy as np
from PIL import Image
import glbw
import lampmask as LM

MAX_CM2 = 100.0
STRONG_CHROMA, HUE_TOL = 45, .2          # of 255; a channel of the normalised hue


def pigment(rgb):
    """The paint's normalised hue from texels (n, 3) 0..255, or None when under a quarter of them are saturated."""
    lo, hi = rgb.min(1), rgb.max(1); s = (hi - lo > 55) & (hi > 90)
    if s.sum() < .25 * len(rgb): return None
    return np.median((rgb[s] - lo[s, None]) / (hi - lo)[s, None], 0)


def judge(rgb, part, paint, seen, area_cm2):
    """rgb (n, 3) 0..255; part, paint (n,) 0..1; seen (n,) bool; area_cm2 (n,). Returns the report."""
    mode = pigment(rgb[seen])
    if mode is None: return dict(PASS=True, judged=False, why='the paint has no hue to tell apart from trim: not judged')
    lo, hi = rgb.min(1), rgb.max(1); ch = hi - lo
    hue = (ch > STRONG_CHROMA) & (np.abs((rgb - lo[:, None]) / np.maximum(ch, 1)[:, None] - mode).max(1) < HUE_TOL)
    left = hue & seen & (part <= .5) & (paint <= .5)
    cm2 = float(area_cm2[left].sum())
    return dict(PASS=cm2 <= MAX_CM2, judged=True, unpainted_cm2=round(cm2, 1), limit_cm2=MAX_CM2, unpainted_texels=int(left.sum()),
                paint_hue_texels=int((hue & seen & (part <= .5)).sum()), pigment=mode.round(3).tolist(),
                why='the source paint is marked as paint' if cm2 <= MAX_CM2 else f'{cm2:.0f} cm2 of the source paint colour outside glass and lamps is not marked paint (at most {MAX_CM2:.0f})')


def read(car):
    J, B = glbw.load(car)
    node = next(n for n in J['nodes'] if n.get('name') == 'outside'); prim = J['meshes'][node['mesh']]['primitives'][0]
    mat = J['materials'][prim['material']]
    def acc(i, dtype, n):
        a = J['accessors'][i]; v = J['bufferViews'][a['bufferView']]
        return np.frombuffer(B, dtype, count=a['count'] * n, offset=v.get('byteOffset', 0) + a.get('byteOffset', 0)).reshape(a['count'], n)
    def image(info):
        if not info: return None
        v = J['bufferViews'][J['images'][J['textures'][info['index']]['source']]['bufferView']]; o = v.get('byteOffset', 0)
        return Image.open(io.BytesIO(B[o:o + v['byteLength']]))
    idx = J['accessors'][prim['indices']]
    extras = mat.get('extras') or {}
    return (acc(prim['attributes']['POSITION'], np.float32, 3).astype(np.float64), acc(prim['attributes']['NORMAL'], np.float32, 3).astype(np.float64),
            acc(prim['attributes']['TEXCOORD_0'], np.float32, 2).astype(np.float64), acc(prim['indices'], {5123: np.uint16, 5125: np.uint32}[idx['componentType']], 1).reshape(-1, 3).astype(np.int64),
            image(mat['pbrMetallicRoughness'].get('baseColorTexture')), image(extras.get('maskTexture')), image(extras.get('materialTexture')))


def exposed(P, N, idx, Q, n):
    """Whether each texel's normal reaches open air: an underside, a liner or the inside of a lip does not."""
    import cutlamps as CL
    hit = CL.cast(CL.scene_of(P, idx), Q + 3.0 * n, n)
    return ~np.isfinite(hit['t_hit']) & (n[:, 1] > -.5)


def judge_pbr_classes(rgb, mask_rgba, mat_rgba):
    """Verify 5-class automotive PBR separation on `(N, 3)` RGB 0..255, `(N, 4)` mask 0..1, `(N, 4)` material 0..1."""
    paint, rough, metal, coat = mat_rgba.T
    part = mask_rgba.max(1)
    non_part = part <= 0.1
    paint_sel = (paint >= 0.95) & non_part
    dark_trim_sel = (paint <= 0.02) & (metal <= 0.1) & non_part & (rgb.max(1) < 110.0)
    intake_sel = (paint <= 0.02) & (metal <= 0.1) & non_part & (rgb.max(1) < 40.0)
    chrome_sel = (metal >= 0.85) & (rgb.min(1) > 120.0) & non_part
    rubber_sel = (paint <= 0.02) & (metal <= 0.1) & (rough >= 0.78) & (coat <= 0.02) & non_part
    reasons = []
    bright_non_part = non_part & (rgb.max(1) > 55.0)
    if non_part.any() and int(bright_non_part.sum()) >= max(4, int(0.10 * int(non_part.sum()))):
        if not paint_sel.any() and not chrome_sel.any():
            reasons.append('material map missing body paint classification on bright exterior')
    if paint_sel.any():
        p5_coat = float(np.percentile(coat[paint_sel], 5))
        if p5_coat < 0.92:
            reasons.append(f'body paint clearcoat p5 {p5_coat:.2f} < 0.92')
    if dark_trim_sel.any():
        p95_trim_coat = float(np.percentile(coat[dark_trim_sel], 95))
        if p95_trim_coat > 0.15:
            reasons.append(f'dark trim clearcoat p95 {p95_trim_coat:.2f} > 0.15')
    if intake_sel.any():
        p95_intake_coat = float(np.percentile(coat[intake_sel], 95))
        p5_intake_rough = float(np.percentile(rough[intake_sel], 5))
        if p95_intake_coat > 0.10 or p5_intake_rough < 0.55:
            reasons.append(f'matte intake out of range (coat p95={p95_intake_coat:.2f}, rough p5={p5_intake_rough:.2f})')
    if chrome_sel.any():
        p95_chrome_rough = float(np.percentile(rough[chrome_sel], 95))
        if p95_chrome_rough > 0.30:
            reasons.append(f'chrome roughness p95 {p95_chrome_rough:.2f} > 0.30')
    return dict(
        PASS=not reasons,
        why='5-class PBR materials separated' if not reasons else '; '.join(reasons),
        paint_texels=int(paint_sel.sum()),
        dark_trim_texels=int(dark_trim_sel.sum()),
        intake_texels=int(intake_sel.sum()),
        chrome_texels=int(chrome_sel.sum()),
        rubber_texels=int(rubber_sel.sum()),
        paint_coat_p5=round(float(np.percentile(coat[paint_sel], 5)), 3) if paint_sel.any() else None,
        dark_trim_coat_p95=round(float(np.percentile(coat[dark_trim_sel], 95)), 3) if dark_trim_sel.any() else None,
    )


def main(car, out):
    P, N, uv, idx, art, mask, material = read(car)
    if mask is None or material is None: res = dict(PASS=False, judged=False, why='car.glb carries no mask map or no material map')
    else:
        size = mask.width; mm = float(os.environ['CAR_MM']) / np.ptp(P[:, 0]); P = (P - (P.min(0) + P.max(0)) / 2) * mm
        N = N / np.maximum(np.linalg.norm(N, axis=1, keepdims=True), 1e-12)
        ids = LM.raster_ids(uv, idx, size); yy, xx, tri, Q, n = LM.texel_points(P, N, uv, idx, ids, size)
        a, b, c = (P[idx[:, k]] for k in range(3)); ua, ub, uc = (uv[idx[:, k]] * size for k in range(3))
        flat = np.abs((ub - ua)[:, 0] * (uc - ua)[:, 1] - (ub - ua)[:, 1] * (uc - ua)[:, 0]) / 2
        # a triangle's area shared among the texels that fell to it
        texels = np.bincount(tri, minlength=len(idx))
        area = (np.linalg.norm(np.cross(b - a, c - a), axis=1) / 2 / 100.0 / np.maximum(texels, flat * .5).clip(1))[tri]
        def at(im, mode):
            conv = im.convert(mode)
            if conv.size == (size, size): arr = np.asarray(conv, np.float64)
            elif mode == 'RGBA': arr = np.stack([np.asarray(ch.resize((size, size), Image.Resampling.BOX), np.float64) for ch in conv.split()], axis=-1)
            else: arr = np.asarray(conv.resize((size, size), Image.Resampling.BOX), np.float64)
            return arr[yy, xx]
        art_rgb = at(art, 'RGB'); mask_rgba = at(mask, 'RGBA') / 255.0; mat_rgba = at(material, 'RGBA') / 255.0
        res = judge(art_rgb, mask_rgba.max(1), mat_rgba[:, 0], exposed(P, N, idx, Q, n), area)
        res['pbr_classes'] = judge_pbr_classes(art_rgb, mask_rgba, mat_rgba)
    json.dump(res, open(out, 'w'), indent=1); print(json.dumps(res))


def _check_grazing_apillar_inpaint():
    import cutlamps as CL, skin
    paint_rgb = np.array([35.0, 95.0, 210.0], np.float32)
    glass_rgb = np.array([14.0, 16.0, 20.0], np.float32)
    smear_rgb = np.array([18.0, 20.0, 24.0], np.float32)
    trim_rgb = np.array([42.0, 44.0, 48.0], np.float32)

    # Synthetic A-pillar + windshield + fender + lower dark trim patch:
    # 0..39: well-seen painted A-pillar/fender (max_cos >= 0.50)
    # 40..59: grazing A-pillar blind-spot texels (max_cos < 0.28) smeared dark
    # 60..79: windshield glass texels (mask R=255), physically adjacent to grazing A-pillar
    # 80..99: well-seen dark trim (max_cos >= 0.60)
    # 100..109: blind-spot dark trim (max_cos < 0.28) adjacent to well-seen dark trim
    n_tot = 110
    p_mm = np.zeros((n_tot, 3), np.float64)
    nrm = np.zeros((n_tot, 3), np.float64)
    rgb = np.zeros((n_tot, 3), np.float32)
    mask_at = np.zeros((n_tot, 4), np.uint8)

    # Well-seen painted A-pillar/fender along X=600..650, Y=900..1100, Z=520..560
    p_mm[:40] = np.c_[np.linspace(600, 650, 40), np.linspace(900, 1080, 40), np.full(40, 540.0)]
    nrm[:40] = np.array([0.45, 0.72, 0.526]); nrm[:40] /= np.linalg.norm(nrm[:40], axis=1, keepdims=True)
    rgb[:40] = paint_rgb

    # Grazing A-pillar blind spot (max_cos ~ 0.18 < 0.28), 15 mm from painted edge and 8 mm from glass
    p_mm[40:60] = np.c_[np.linspace(610, 645, 20), np.linspace(920, 1060, 20), np.full(20, 526.0)]
    nrm[40:60] = np.array([0.16, 0.968, 0.18]); nrm[40:60] /= np.linalg.norm(nrm[40:60], axis=1, keepdims=True)
    rgb[40:60] = smear_rgb

    # Windshield glass (R=255), right beside the grazing A-pillar at Z=518
    p_mm[60:80] = np.c_[np.linspace(610, 645, 20), np.linspace(920, 1060, 20), np.full(20, 518.0)]
    nrm[60:80] = np.array([0.16, 0.968, 0.18]); nrm[60:80] /= np.linalg.norm(nrm[60:80], axis=1, keepdims=True)
    rgb[60:80] = glass_rgb
    mask_at[60:80, 0] = 255

    # Well-seen dark trim (lower rocker/diffuser, Y=120)
    p_mm[80:100] = np.c_[np.linspace(800, 900, 20), np.full(20, 120.0), np.full(20, 600.0)]
    nrm[80:100] = np.array([0.0, 0.20, 0.98]); nrm[80:100] /= np.linalg.norm(nrm[80:100], axis=1, keepdims=True)
    rgb[80:100] = trim_rgb

    # Blind-spot dark trim edge (Y=105, max_cos ~ 0.18)
    p_mm[100:110] = np.c_[np.linspace(810, 890, 10), np.full(10, 105.0), np.full(10, 592.0)]
    nrm[100:110] = np.array([0.0, 0.984, 0.18]); nrm[100:110] /= np.linalg.norm(nrm[100:110], axis=1, keepdims=True)
    rgb[100:110] = trim_rgb

    # Failing-before check: smeared A-pillar texels have huge error & dark smear
    before_err = float(np.abs(rgb[40:60] - paint_rgb).mean())
    assert before_err > 80.0, f'expected dark smear before fix, got err={before_err}'

    mode = np.array([0.0, (95.0 - 35.0) / (210.0 - 35.0), 1.0])
    fixed, stats = skin.fix_grazing_smears(rgb, p_mm, nrm, mask_at, mode=mode)
    assert stats['inpainted'] >= 20, stats
    after_err = float(np.abs(fixed[40:60] - paint_rgb).max())
    after_std = float(fixed[40:60].std(axis=0).max())
    assert after_err <= 3.0 and after_std <= 2.0, f'grazing A-pillar not cleanly inpainted: err={after_err}, std={after_std}, sample={fixed[40]}'
    assert np.allclose(fixed[60:80], glass_rgb, atol=0.5), f'glass altered: {fixed[60]}'
    assert np.allclose(fixed[100:110], trim_rgb, atol=3.0), f'dark trim boundary violated: {fixed[100]}'

    # Sharpened view-angle projection weighting (cos^4): curved bumper corner seen squarely by left (cos=0.85)
    # and grazing by front (cos=0.20, dark smear in front view).
    red_rgb = np.array([205.0, 42.0, 38.0], np.float32)
    im_front = np.full((64, 64, 3), 18.0, np.float32)   # grazing front smears dark background/shadow
    im_left = np.full((64, 64, 3), 18.0, np.float32)
    im_left[10:54, 10:54] = red_rgb                    # clean bumper corner in square left view
    fg_front = np.ones((64, 64), bool); fg_left = np.ones((64, 64), bool)
    cam_front = CL.Cam('front', [0.05, 0.05, 32.0, 32.0])
    cam_left = CL.Cam('left', [0.05, 0.05, 32.0, 32.0])
    views = {
        'front': (cam_front, im_front, fg_front, np.ones(120, bool)),
        'left': (cam_left, im_left, fg_left, np.ones(120, bool)),
    }
    bp_mm = np.zeros((120, 3), np.float64)
    bp_mm[:, 0] = np.linspace(-200, 200, 120)
    bp_mm[:, 1] = 0.0
    bp_mm[:, 2] = 0.0
    bnrm = np.zeros((120, 3), np.float64)
    # 0..79: well-seen reference (cos_left >= 0.70); 80..119: curved bumper corner (cos_left=0.45, cos_front=0.20)
    bnrm[:80] = np.array([0.10, 0.0, -0.995])
    bnrm[80:] = np.array([0.20, 0.87, -0.45]); bnrm[80:] /= np.linalg.norm(bnrm[80:], axis=1, keepdims=True)
    brgb = np.tile(red_rgb, (120, 1))
    brgb[80:] = smear_rgb  # dark grazing smear before fix
    bmask = np.zeros((120, 4), np.uint8)
    assert float(np.abs(brgb[80:] - red_rgb).mean()) > 60.0
    bfixed, _ = skin.fix_grazing_smears(brgb, bp_mm, bnrm, bmask, views=views)
    assert float(np.abs(bfixed[80:] - red_rgb).max()) <= 3.0, f'bumper corner grazing smear remained: {bfixed[80]}'

    # Regression (#2113 review): visible clean painted A-pillar (cos=0.40) projecting onto dark windshield
    # pixels in a view must NOT be darkened into glass.
    im_glass_view = np.full((64, 64, 3), glass_rgb, np.float32)
    views_glass = {'front': (cam_front, im_glass_view, np.ones((64, 64), bool), np.ones(20, bool))}
    gp_mm = np.zeros((20, 3), np.float64)
    gnrm = np.tile(np.array([0.40, 0.9165, 0.0]), (20, 1))
    grgb = np.tile(paint_rgb, (20, 1))
    gmask = np.zeros((20, 4), np.uint8)
    gfixed, _ = skin.fix_grazing_smears(grgb, gp_mm, gnrm, gmask, mode=mode, views=views_glass)
    assert float(np.abs(gfixed - paint_rgb).max()) <= 1.0, f'reprojection smeared dark glass onto clean paint: {gfixed[0]}'


def _check_5class_pbr_materials():
    import partmaps as PM, skin
    # 448x448 test sheet with all 5 classes + glass:
    # - Body paint (blue [35, 95, 210]): top half y < 224
    # - Satin plastic diffuser/trim ([58, 60, 64]): y in [224, 300), x < 224
    # - Matte black intake/grille ([16, 18, 20]): y in [224, 300), x >= 224
    # - Chrome metal ([215, 218, 222]): y in [300, 370)
    # - Glass (mask=1) at y in [390, 448) and rubber window seal ([24, 24, 26]) bordering glass at y in [374, 390)
    S = 448
    colour = np.full((S, S, 3), [35, 95, 210], np.uint8)
    colour[224:300, :224] = [58, 60, 64]
    colour[224:300, 224:] = [16, 18, 20]
    colour[300:370, :] = [215, 218, 222]
    colour[370:390, :] = [24, 24, 26]
    colour[390:, :] = [14, 16, 20]
    glass_mask = np.zeros((S, S), np.float32)
    glass_mask[390:, :] = 1.0

    # Failing-before check: legacy uniform trim clearcoat=0.25 fails judge_pbr_classes
    bad_mat = np.zeros((4, 4), np.float64)
    bad_mat[:, 1] = 0.63; bad_mat[:, 3] = 0.25
    bad_rgb = np.tile([58.0, 60.0, 64.0], (4, 1))
    assert not judge_pbr_classes(bad_rgb, np.zeros((4, 4)), bad_mat)['PASS'], 'excess trim clearcoat should fail'

    mode = np.array([0.0, (95.0 - 35.0) / (210.0 - 35.0), 1.0])
    mat = skin.material(colour, mode, glass_mask=glass_mask)
    m = mat.astype(np.float64) / 255.0

    # Class 1: body paint
    assert m[100, 100, 0] >= 0.95 and 0.22 <= m[100, 100, 1] <= 0.32 and m[100, 100, 2] <= 0.15 and m[100, 100, 3] >= 0.95, m[100, 100]
    # Class 2: satin plastic diffuser/trim
    assert m[260, 100, 0] <= 0.05 and m[260, 100, 2] <= 0.05 and m[260, 100, 3] <= 0.15 and m[260, 100, 1] >= 0.65, m[260, 100]
    # Class 3: matte black intake/grille
    assert m[260, 320, 0] <= 0.05 and m[260, 320, 2] <= 0.05 and m[260, 320, 3] == 0.0 and m[260, 320, 1] >= 0.60, m[260, 320]
    # Class 4: chrome / bare metal
    assert m[335, 200, 0] <= 0.05 and m[335, 200, 2] >= 0.85 and m[335, 200, 1] <= 0.25 and m[335, 200, 3] <= 0.25, m[335, 200]
    # Class 5: rubber window seal adjacent to glass
    assert m[388, 200, 0] <= 0.05 and m[388, 200, 1] >= 0.78 and m[388, 200, 2] == 0.0 and m[388, 200, 3] == 0.0, m[388, 200]

    # Whole-sheet judge_pbr_classes check
    mask_full = np.zeros((S, S, 4), np.float64)
    mask_full[390:, :, 0] = 1.0
    rep_pbr = judge_pbr_classes(colour.reshape(-1, 3).astype(np.float64), mask_full.reshape(-1, 4), m.reshape(-1, 4))
    assert rep_pbr['PASS'] and rep_pbr['rubber_texels'] > 0 and rep_pbr['chrome_texels'] > 0 and rep_pbr['intake_texels'] > 0, rep_pbr

    # Regressions (#2113 review):
    # 1) All-zero material map on bright paint must FAIL judge_pbr_classes.
    zero_rep = judge_pbr_classes(np.tile([35.0, 95.0, 210.0], (20, 1)), np.zeros((20, 4)), np.zeros((20, 4)))
    assert not zero_rep['PASS'], f'all-zero material map should fail: {zero_rep}'
    # 2) Single bilinear-filtered seam texel (coat=0.75 among 100 clean paint texels) must NOT fail the car,
    #    and paint/trim boundary texels (paint=0.09, coat=0.16) are excluded from interior dark_trim_sel.
    seam_mat = np.tile([1.0, 0.28, 0.0, 1.0], (100, 1))
    seam_mat[0, 3] = 0.75
    seam_rep = judge_pbr_classes(np.tile([35.0, 95.0, 210.0], (100, 1)), np.zeros((100, 4)), seam_mat)
    assert seam_rep['PASS'], f'single filtered seam texel should not fail car: {seam_rep}'
    bdy_mat = np.vstack([np.tile([0.0, 0.72, 0.0, 0.06], (20, 1)), np.tile([0.09, 0.68, 0.0, 0.16], (10, 1))])
    bdy_rep = judge_pbr_classes(np.tile([45.0, 46.0, 48.0], (30, 1)), np.zeros((30, 4)), bdy_mat)
    assert bdy_rep['PASS'] and bdy_rep['dark_trim_texels'] == 20, f'boundary trim texel polluted dark_trim_sel: {bdy_rep}'
    # 3) partmaps.py aperture protection: rough matte aperture [0, 173/255, 245/255, 0] stays protected,
    #    while smooth chrome [0, 0.16, 0.95, 0.20] is NOT mistaken for a grille aperture when paint rises to 1.
    aperture_old = np.array([[0.0, 173.0 / 255.0, 245.0 / 255.0, 0.0]], np.float64)
    remapped = PM.remap_material(aperture_old, np.array([1.0]), np.array([False]))
    assert np.allclose(remapped[0], aperture_old[0, 1:], atol=1e-6), f'partmaps broke aperture protection: {remapped[0]}'
    chrome_old = np.array([[0.0, 0.16, 0.95, 0.20]], np.float64)
    remapped_chrome = PM.remap_material(chrome_old, np.array([1.0]), np.array([False]))
    assert np.allclose(remapped_chrome[0], PM.PAINT, atol=1e-6), f'chrome was falsely treated as grille aperture: {remapped_chrome[0]}'

    # 4) Regression (#2097): 2048x2048->448x448 and 2048x2048->1024x1024 paint + dark-trim/intake
    #    edges (e.g. narrow grille/slat boundaries) must NOT bleed clearcoat or drop roughness onto
    #    adjacent dark trim/intake texels, including after partmaps.py's 1024x1024 remap_material.
    H2 = 2048
    hi_col = np.full((H2, H2, 3), [35, 95, 210], np.uint8)
    # Alternating 16px-wide matte-black intake slats and satin-trim strips beside bright blue paint
    for x0 in range(0, H2, 32):
        hi_col[0:1024, x0:x0 + 18] = [16, 18, 20]      # matte black intake beside blue paint
        hi_col[1024:H2, x0:x0 + 18] = [56, 58, 62]     # satin dark trim beside blue paint
    # Failing-before proof: legacy BOX-before-classify at 448 upsampled through partmaps.remap_material
    # leaves clearcoat bleed (> 0.15) on dark trim/intake texels.
    legacy_rgb = np.asarray(Image.fromarray(hi_col).resize((448, 448), Image.Resampling.BOX), np.float32)
    l_lo, l_hi = legacy_rgb.min(2), legacy_rgb.max(2); l_ch = l_hi - l_lo
    l_hue = (legacy_rgb - l_lo[..., None]) / np.maximum(l_ch[..., None], 1.0)
    l_p = np.clip((l_ch - 10.0) / 22.0, 0, 1) * np.clip((0.38 - np.abs(l_hue - mode).max(2)) / 0.19, 0, 1)
    l_rem = 1.0 - l_p
    l_in = l_rem * np.clip((44.0 - l_hi) / 12.0, 0, 1) * np.clip((20.0 - l_ch) / 8.0, 0, 1)
    l_sa = np.clip(l_rem - l_in, 0, 1)
    l_mat448 = np.clip(np.stack([
        l_p, 0.28 * l_p + 0.72 * l_sa + 0.68 * l_in, np.zeros_like(l_p), 1.0 * l_p + 0.06 * l_sa
    ], -1) * 255.0 + 0.5, 0, 255).astype(np.uint8)
    l_old1024 = PM.resize_rgba(Image.fromarray(l_mat448, 'RGBA'), 1024).reshape(-1, 4) / 255.0
    hi_1024 = np.asarray(Image.fromarray(hi_col).resize((1024, 1024), Image.Resampling.BOX), np.float64)
    cover_true = (hi_1024.reshape(-1, 3)[:, 2] > 120.0).astype(np.float64)
    l_gba = PM.remap_material(l_old1024, cover_true, np.zeros(len(cover_true), bool))
    l_rep = judge_pbr_classes(hi_1024.reshape(-1, 3), np.zeros((len(cover_true), 4)), np.column_stack([cover_true, l_gba]))
    assert not l_rep['PASS'], f'legacy 448 BOX resize should reproduce clearcoat bleed failure: {l_rep}'

    # Passing-after check: both explicit 448 and default 1024 skin.material() stay clean on edges
    for sz_opt in (448, None):
        fixed_mat = skin.material(hi_col, mode, size=sz_opt)
        fm = fixed_mat.astype(np.float64) / 255.0
        rgb_at = np.asarray(Image.fromarray(hi_col).resize((fixed_mat.shape[1], fixed_mat.shape[0]), Image.Resampling.BOX), np.float64)
        rep_dir = judge_pbr_classes(rgb_at.reshape(-1, 3), np.zeros((fm.shape[0] * fm.shape[1], 4)), fm.reshape(-1, 4))
        assert rep_dir['PASS'], f'skin.material(size={sz_opt}) failed direct 2048 edge check: {rep_dir}'
        if sz_opt is None:
            assert fixed_mat.shape[:2] == (1024, 1024), f'expected 1024x1024 for 2048 input, got {fixed_mat.shape}'
            old_1024 = PM.resize_rgba(Image.fromarray(fixed_mat, 'RGBA'), 1024).reshape(-1, 4) / 255.0
            gba = PM.remap_material(old_1024, cover_true, np.zeros(len(cover_true), bool))
            rep_pm = judge_pbr_classes(hi_1024.reshape(-1, 3), np.zeros((len(cover_true), 4)), np.column_stack([cover_true, gba]))
            assert rep_pm['PASS'], f'skin.material->partmaps failed 2048 edge check: {rep_pm}'


def _check_uniform_base_paint():
    """Regression (#2097 Slice A): clean uniform automotive base paint eliminates baked 2D studio
    softbox glare stripes (L* > 90) while preserving crisp 2-px dark door shutlines (L* ~ 18),
    matte black trim, chrome bordering dark trim, and passing judge_pbr_classes on both chromatic
    and neutral cars."""
    import skin

    S = 256
    # 1) Chromatic blue painted panel with:
    #    - Broad rally blue panel y in [0, 192), RGB [52, 98, 196] (L* ~ 44)
    #    - Bright white 2D studio softbox reflection stripe across y in [48, 80) (L* > 90, RGB [236, 240, 248])
    #      plus soft washed-out shoulder halo y in [40, 48) and [80, 88) (RGB [165, 185, 224])
    #    - Crisp 2-px dark door shutline along x in [127, 129), y in [0, 192) (RGB [22, 38, 68], L* ~ 18)
    #    - Adjacent matte black trim y in [192, 232) (RGB [18, 20, 22])
    #    - Chrome strip bordering matte black trim y in [232, 256) (RGB [215, 218, 222])
    col = np.full((S, S, 3), [52, 98, 196], np.uint8)
    col[40:48, :] = [165, 185, 224]
    col[48:80, :] = [236, 240, 248]
    col[80:88, :] = [165, 185, 224]
    col[:192, 127:129] = [22, 38, 68]
    col[192:232, :] = [18, 20, 22]
    col[232:, :] = [215, 218, 222]

    panel_area = np.zeros((S, S), bool)
    panel_area[:192, :] = True
    shutline_area = np.zeros((S, S), bool)
    shutline_area[:192, 127:129] = True
    glare_area = np.zeros((S, S), bool)
    glare_area[48:80, :] = True
    glare_area &= ~shutline_area
    broad_paint = panel_area & ~shutline_area

    L_before, _, _ = skin._srgb_to_lab_f32(col)
    spread_before = float(np.percentile(L_before[broad_paint], 95) - np.percentile(L_before[broad_paint], 50))
    glare_L_before = float(np.median(L_before[glare_area]))
    shut_L_before = float(np.median(L_before[shutline_area]))
    # Failing-before check: raw panel has severe studio glare stripe (L* > 90, huge p95 - p50 spread)
    assert glare_L_before > 90.0 and spread_before > 35.0, (glare_L_before, spread_before)
    assert 12.0 <= shut_L_before <= 24.0, shut_L_before

    cleaned, st = skin.uniform_base_paint(col, mode='auto')
    assert st['glare_core_px'] > 0 and st['shutline_px'] > 0, st
    L_after, _, _ = skin._srgb_to_lab_f32(cleaned)
    spread_after = float(np.percentile(L_after[broad_paint], 95) - np.percentile(L_after[broad_paint], 50))
    glare_L_after = float(np.median(L_after[glare_area]))
    panel_L_after = float(np.median(L_after[broad_paint]))
    shut_L_after = float(np.median(L_after[shutline_area]))

    # (a) Studio glare stripe eliminated (small p95 - p50 spread, no washed white specular!)
    assert spread_after <= 4.0, f'glare spread not eliminated: before={spread_before:.2f}, after={spread_after:.2f}'
    assert abs(glare_L_after - panel_L_after) <= 4.0 and glare_L_after < 55.0, (glare_L_after, panel_L_after)
    assert float((cleaned[glare_area, 2].astype(np.float32) - cleaned[glare_area, 0].astype(np.float32)).mean()) > 90.0, (
        f'glare stripe stayed washed out instead of recovering blue chroma: {cleaned[64, 40].tolist()}'
    )
    # (b) Crisp 2-px dark door shutline stays dark & sharp
    assert shut_L_after <= shut_L_before + 2.0 and (panel_L_after - shut_L_after) >= 20.0, (
        f'shutline washed out: before={shut_L_before:.2f}, after={shut_L_after:.2f}, panel={panel_L_after:.2f}'
    )
    # (c) Matte black trim and chrome strip bordering dark trim stay bit-exact untouched
    assert np.array_equal(cleaned[192:232], col[192:232]), 'matte black trim was altered'
    assert np.array_equal(cleaned[232:], col[232:]), 'chrome strip bordering dark trim was altered'
    # (d) skin.material() + judge_pbr_classes PASSES cleanly on cleaned panel
    mode = skin._infer_paint_mode(cleaned.astype(np.float32), np.ones((S, S), bool))
    mat = skin.material(cleaned, mode, size=S)
    rep = judge_pbr_classes(cleaned.reshape(-1, 3).astype(np.float64), np.zeros((S * S, 4)), mat.reshape(-1, 4).astype(np.float64) / 255.0)
    assert rep['PASS'] and rep['paint_texels'] > 0 and rep['intake_texels'] > 0 and rep['chrome_texels'] > 0, rep

    # 2) Neutral silver paint (mode=None): blown white softbox stripe suppressed, 2-px dark shutline
    #    and adjacent matte black trim untouched.
    silver = np.full((S, S, 3), [172, 174, 178], np.uint8)
    silver[48:80, :] = [248, 248, 250]   # blown white studio reflection stripe (L* ~ 97)
    silver[:192, 127:129] = [38, 40, 42] # crisp 2-px dark door shutline (L* ~ 16)
    silver[192:, :] = [20, 22, 24]       # matte black trim
    Ls0, _, _ = skin._srgb_to_lab_f32(silver)
    assert float(np.median(Ls0[glare_area])) > 95.0
    sil_clean, _ = skin.uniform_base_paint(silver, mode=None)
    Ls1, _, _ = skin._srgb_to_lab_f32(sil_clean)
    assert float(np.percentile(Ls1[broad_paint], 95) - np.percentile(Ls1[broad_paint], 50)) <= 4.0
    assert float(np.median(Ls1[glare_area])) < 78.0
    assert float(np.median(Ls1[shutline_area])) <= float(np.median(Ls0[shutline_area])) + 1.0
    assert np.array_equal(sil_clean[192:], silver[192:]), 'neutral mode altered matte black trim'

    # 3) Flat roof (> 90 mm from any well-seen donor) and steeply raked A-pillar (0.28 <= cos < 0.35)
    #    grazing fill recovers bleached roof & brown A-pillar smears to base paint while preserving
    #    dark hood shutline, glass, and dark trim.
    paint_rgb = np.array([245.0, 118.0, 28.0], np.float32)
    roof_glare = np.array([212.0, 168.0, 142.0], np.float32)
    apillar_smear = np.array([58.0, 34.0, 26.0], np.float32)
    hood_seam = np.array([22.0, 18.0, 16.0], np.float32)
    n_t = 120
    p_mm = np.zeros((n_t, 3), np.float64)
    nrm = np.zeros((n_t, 3), np.float64)
    rgb = np.zeros((n_t, 3), np.float32)
    mask_at = np.zeros((n_t, 4), np.uint8)
    # 0..49: well-seen orange side doors (max_cos ~ 0.98)
    p_mm[:50] = np.c_[np.linspace(-200, 200, 50), np.full(50, 650.0), np.full(50, 820.0)]
    nrm[:50] = [0.0, 0.20, 0.98]; nrm[:50] /= np.linalg.norm(nrm[:50], axis=1, keepdims=True)
    rgb[:50] = paint_rgb
    # 50..79: flat horizontal roof center 500 mm from donors (max_cos ~ 0.05 < 0.28), bleached beige
    p_mm[50:80] = np.c_[np.linspace(-200, 200, 30), np.full(30, 1250.0), np.full(30, 0.0)]
    nrm[50:80] = [0.05, 0.9987, 0.0]; nrm[50:80] /= np.linalg.norm(nrm[50:80], axis=1, keepdims=True)
    rgb[50:80] = roof_glare
    # 80..99: steeply raked A-pillar in grazing band (max_cos ~ 0.31, 0.28..0.35) near well-seen paint, muddy brown smear
    p_mm[80:100] = np.c_[np.linspace(-100, 100, 20), np.full(20, 665.0), np.full(20, 800.0)]
    nrm[80:100] = [0.31, 0.9507, 0.0]; nrm[80:100] /= np.linalg.norm(nrm[80:100], axis=1, keepdims=True)
    rgb[80:100] = apillar_smear
    # 100..119: dark hood shutline on flat hood (> 90 mm from donors, hi < 25) must stay dark
    p_mm[100:120] = np.c_[np.linspace(500, 700, 20), np.full(20, 900.0), np.full(20, 100.0)]
    nrm[100:120] = [0.05, 0.9987, 0.0]; nrm[100:120] /= np.linalg.norm(nrm[100:120], axis=1, keepdims=True)
    rgb[100:120] = hood_seam

    fixed_g, gstats = skin.fix_grazing_smears(rgb, p_mm, nrm, mask_at)
    assert gstats['grazing_filled'] >= 50, gstats
    assert float(np.abs(fixed_g[50:80] - paint_rgb).max()) <= 15.0, f'flat roof glare not filled: {fixed_g[50]}'
    assert float(np.abs(fixed_g[80:100] - paint_rgb).mean()) < float(np.abs(apillar_smear - paint_rgb).mean()) * 0.55, (
        f'raked A-pillar brown smear not reduced: {fixed_g[80]}'
    )
    assert np.allclose(fixed_g[100:120], hood_seam, atol=0.5), f'flat hood dark shutline was overwritten: {fixed_g[100]}'

    # 4) Review regression #1: black ([30,32,35]), dark red ([90,14,24]), and dark blue ([24,46,96])
    #    cars with chrome trim ([215,218,222]) must NEVER get chrome-silver roofs or dimmed chrome
    #    (both under mode='auto' and mode=None when pigment() returns None).
    chrome_rgb = np.array([215, 218, 222], np.uint8)
    for label, body_col in (
        ('black', np.array([30, 32, 35], np.uint8)),
        ('dark_red', np.array([90, 14, 24], np.uint8)),
        ('dark_blue', np.array([24, 46, 96], np.uint8)),
    ):
        sheet = np.full((S, S, 3), body_col, np.uint8)
        sheet[220:, :] = chrome_rgb  # ~14% bright chrome trim minority
        for m_arg in ('auto', None):
            out_d, st_d = skin.uniform_base_paint(sheet, mode=m_arg)
            assert st_d['base_rgb'] is None or max(st_d['base_rgb']) <= int(body_col.max()) + 15, (
                f'{label} (mode={m_arg}) estimated chrome as base paint: {st_d["base_rgb"]}'
            )
            assert float(out_d[:220].max()) <= float(body_col.max()) + 12.0, (
                f'{label} (mode={m_arg}) body/roof pulled toward chrome: {out_d[64, 64].tolist()}'
            )
            assert np.array_equal(out_d[220:], sheet[220:]), (
                f'{label} (mode={m_arg}) chrome trim altered: {out_d[235, 64].tolist()}'
            )
        # Grazing roof & raked A-pillar check: 80 well-seen body + 20 well-seen chrome donors (20%
        # minority, >= 16) + 20 flat blind roof + 10 grazing A-pillar texels (cos=0.31)
        dp = np.zeros((130, 3), np.float64)
        dn = np.zeros((130, 3), np.float64)
        dr = np.zeros((130, 3), np.float32)
        dm = np.zeros((130, 4), np.uint8)
        dp[:80] = np.c_[np.linspace(-200, 200, 80), np.full(80, 650.0), np.full(80, 820.0)]
        dn[:80] = [0.0, 0.20, 0.98]; dn[:80] /= np.linalg.norm(dn[:80], axis=1, keepdims=True)
        dr[:80] = body_col.astype(np.float32)
        dp[80:100] = np.c_[np.linspace(-200, 200, 20), np.full(20, 700.0), np.full(20, 820.0)]
        dn[80:100] = [0.0, 0.20, 0.98]; dn[80:100] /= np.linalg.norm(dn[80:100], axis=1, keepdims=True)
        dr[80:100] = chrome_rgb.astype(np.float32)
        dp[100:120] = np.c_[np.linspace(-200, 200, 20), np.full(20, 1250.0), np.full(20, 0.0)]
        dn[100:120] = [0.05, 0.9987, 0.0]; dn[100:120] /= np.linalg.norm(dn[100:120], axis=1, keepdims=True)
        dr[100:120] = body_col.astype(np.float32)
        dp[120:130] = np.c_[np.linspace(-100, 100, 10), np.full(10, 720.0), np.full(10, 810.0)]
        dn[120:130] = [0.31, 0.9507, 0.0]; dn[120:130] /= np.linalg.norm(dn[120:130], axis=1, keepdims=True)
        dr[120:130] = body_col.astype(np.float32)
        dfix, _ = skin.fix_grazing_smears(dr, dp, dn, dm)
        assert float(dfix[100:].max()) <= float(body_col.max()) + 12.0, (
            f'{label} roof/A-pillar turned chrome-silver in fix_grazing_smears: roof={dfix[100]}, apillar={dfix[120]}'
        )

    # 5) Review regression #2: blue car with 20 px silver badge, chrome strip bordering glass mask,
    #    chrome surround around lamp mask, and narrow 8 px white/chrome stripe -> ALL stay silver/white.
    b_col = np.full((S, S, 3), [52, 98, 196], np.uint8)
    b_msk = np.zeros((S, S, 4), np.uint8)
    # 20x20 silver badge surrounded 100% by blue paint
    b_col[20:40, 20:40] = [215, 218, 222]
    # Chrome strip bordering glass mask
    b_msk[80:120, 20:100, 0] = 255
    b_col[80:120, 20:100] = [18, 22, 28]
    b_col[120:136, 20:100] = [215, 218, 222]
    # Chrome surround completely enclosing a headlamp mask
    b_col[20:64, 150:220] = [215, 218, 222]
    b_msk[28:56, 158:212, 1] = 255
    b_col[28:56, 158:212] = [235, 238, 240]
    # Narrow 8 px crisp white/chrome racing stripe across blue paint
    b_col[170:178, 20:236] = [242, 244, 248]
    b_clean, _ = skin.uniform_base_paint(b_col, mask=b_msk, mode='auto')
    assert np.array_equal(b_clean[20:40, 20:40], b_col[20:40, 20:40]), f'20px silver badge turned blue: {b_clean[30, 30].tolist()}'
    assert np.array_equal(b_clean[120:136, 20:100], b_col[120:136, 20:100]), f'chrome strip bordering glass turned blue: {b_clean[128, 60].tolist()}'
    lamp_ring = np.zeros((S, S), bool)
    lamp_ring[20:64, 150:220] = True
    lamp_ring[28:56, 158:212] = False
    assert np.array_equal(b_clean[lamp_ring], b_col[lamp_ring]), f'chrome lamp surround turned blue: {b_clean[24, 180].tolist()}'
    assert np.array_equal(b_clean[170:178, 20:236], b_col[170:178, 20:236]), f'8px white/chrome stripe turned blue: {b_clean[174, 128].tolist()}'

    # 6) Review regression #3: silver & graphite neutral cars with chrome [215,218,222] & alloy
    #    [150,152,156] trim -> chrome and alloy trim MUST NOT be flattened toward body paint.
    alloy_rgb = np.array([150, 152, 156], np.uint8)
    for n_label, n_body in (
        ('silver', np.array([172, 174, 178], np.uint8)),
        ('graphite', np.array([68, 70, 74], np.uint8)),
    ):
        n_col = np.full((S, S, 3), n_body, np.uint8)
        n_col[24:44, 30:220] = chrome_rgb  # standalone chrome trim strip on body paint
        n_col[70:94, 30:220] = alloy_rgb   # standalone alloy trim strip on body paint
        n_col[200:224, :] = [20, 22, 24]   # matte black trim
        n_col[224:, :] = chrome_rgb        # chrome bordering dark trim
        n_clean, _ = skin.uniform_base_paint(n_col, mode=None)
        assert np.array_equal(n_clean[24:44, 30:220], n_col[24:44, 30:220]), (
            f'{n_label} flattened standalone chrome trim: {n_clean[34, 100].tolist()}'
        )
        assert np.array_equal(n_clean[70:94, 30:220], n_col[70:94, 30:220]), (
            f'{n_label} flattened alloy trim: {n_clean[82, 100].tolist()}'
        )
        assert np.array_equal(n_clean[224:, :], n_col[224:, :]), (
            f'{n_label} flattened chrome bordering dark trim: {n_clean[240, 100].tolist()}'
        )

    # 7) Review regression #4: orange car with dark black roof [70,74,80], silver roof rails
    #    [195,198,202], dark cowl (hi=40), dark seal [38,40,40], and dark glass trim [50,52,55]
    #    in flat blind & grazing bands -> NONE turned orange.
    black_roof = np.array([70.0, 74.0, 80.0], np.float32)
    silver_rail = np.array([195.0, 198.0, 202.0], np.float32)
    dark_cowl = np.array([36.0, 38.0, 40.0], np.float32)
    dark_seal = np.array([38.0, 40.0, 40.0], np.float32)
    glass_trim = np.array([50.0, 52.0, 55.0], np.float32)
    n4 = 170
    p4 = np.zeros((n4, 3), np.float64)
    nrm4 = np.zeros((n4, 3), np.float64)
    rgb4 = np.zeros((n4, 3), np.float32)
    msk4 = np.zeros((n4, 4), np.uint8)
    # 0..49: well-seen orange doors
    p4[:50] = np.c_[np.linspace(-200, 200, 50), np.full(50, 650.0), np.full(50, 820.0)]
    nrm4[:50] = [0.0, 0.20, 0.98]; nrm4[:50] /= np.linalg.norm(nrm4[:50], axis=1, keepdims=True)
    rgb4[:50] = paint_rgb
    # 50..69: flat black roof (> 90 mm from donors, blind)
    p4[50:70] = np.c_[np.linspace(-200, 200, 20), np.full(20, 1250.0), np.full(20, 0.0)]
    nrm4[50:70] = [0.05, 0.9987, 0.0]; nrm4[50:70] /= np.linalg.norm(nrm4[50:70], axis=1, keepdims=True)
    rgb4[50:70] = black_roof
    # 70..89: silver roof rails (both far > 90 mm and close 40 mm to doors, blind)
    p4[70:80] = np.c_[np.linspace(-200, 200, 10), np.full(10, 1250.0), np.full(10, 450.0)]
    p4[80:90] = np.c_[np.linspace(-200, 200, 10), np.full(10, 690.0), np.full(10, 810.0)]
    nrm4[70:90] = [0.05, 0.9987, 0.0]; nrm4[70:90] /= np.linalg.norm(nrm4[70:90], axis=1, keepdims=True)
    rgb4[70:90] = silver_rail
    # 90..109: occluded dark cowl (hi=40) in grazing band (cos=0.31) within 30 mm of painted fender
    p4[90:110] = np.c_[np.linspace(-100, 100, 20), np.full(20, 670.0), np.full(20, 800.0)]
    nrm4[90:110] = [0.31, 0.9507, 0.0]; nrm4[90:110] /= np.linalg.norm(nrm4[90:110], axis=1, keepdims=True)
    rgb4[90:110] = dark_cowl
    # 110..129: dark seal [38,40,40] in grazing band (cos=0.31)
    p4[110:130] = np.c_[np.linspace(-100, 100, 20), np.full(20, 675.0), np.full(20, 805.0)]
    nrm4[110:130] = [0.31, 0.9507, 0.0]; nrm4[110:130] /= np.linalg.norm(nrm4[110:130], axis=1, keepdims=True)
    rgb4[110:130] = dark_seal
    # 130..149: dark glass trim [50,52,55] in grazing band bordering windshield glass (150..169)
    p4[130:150] = np.c_[np.linspace(-100, 100, 20), np.full(20, 680.0), np.full(20, 790.0)]
    nrm4[130:150] = [0.31, 0.9507, 0.0]; nrm4[130:150] /= np.linalg.norm(nrm4[130:150], axis=1, keepdims=True)
    rgb4[130:150] = glass_trim
    p4[150:170] = np.c_[np.linspace(-100, 100, 20), np.full(20, 680.0), np.full(20, 775.0)]
    nrm4[150:170] = [0.31, 0.9507, 0.0]; nrm4[150:170] /= np.linalg.norm(nrm4[150:170], axis=1, keepdims=True)
    rgb4[150:170] = [14.0, 16.0, 20.0]
    msk4[150:170, 0] = 255
    fix4, _ = skin.fix_grazing_smears(rgb4, p4, nrm4, msk4)
    assert np.allclose(fix4[50:70], black_roof, atol=0.5), f'black roof turned orange: {fix4[50]}'
    assert np.allclose(fix4[70:90], silver_rail, atol=0.5), f'silver roof rails turned orange: {fix4[70]} / {fix4[80]}'
    assert np.allclose(fix4[90:110], dark_cowl, atol=0.5), f'dark cowl turned orange: {fix4[90]}'
    assert np.allclose(fix4[110:130], dark_seal, atol=0.5), f'dark seal turned orange: {fix4[110]}'
    assert np.allclose(fix4[130:150], glass_trim, atol=0.5), f'dark glass trim turned orange: {fix4[130]}'

    # 7b) Re-review regression: neutral bright blind-spot ceiling glare (cos=0.18, 20 mm from
    #     well-seen paint donors with agreeing normals) must still be repaired across chromatic
    #     and neutral cars when no well-seen silver rail donor is nearby.
    for p_col, s_col in (
        ([35.0, 95.0, 210.0], [200.0, 202.0, 205.0]),
        ([180.0, 30.0, 30.0], [235.0, 236.0, 238.0]),
        ([90.0, 92.0, 96.0], [200.0, 202.0, 205.0]),
        ([172.0, 174.0, 178.0], [235.0, 236.0, 238.0]),
    ):
        pg = np.zeros((110, 3), np.float64)
        ng = np.zeros((110, 3), np.float64)
        rg = np.zeros((110, 3), np.float32)
        mg = np.zeros((110, 4), np.uint8)
        pg[:80] = np.c_[np.linspace(-200, 200, 80), np.full(80, 900.0), np.full(80, 600.0)]
        ng[:80] = [0.0, 0.72, 0.694]; ng[:80] /= np.linalg.norm(ng[:80], axis=1, keepdims=True)
        rg[:80] = p_col
        pg[80:] = np.c_[np.linspace(-150, 150, 30), np.full(30, 916.0), np.full(30, 588.0)]
        ng[80:] = [0.0, 0.9837, 0.18]; ng[80:] /= np.linalg.norm(ng[80:], axis=1, keepdims=True)
        rg[80:] = s_col
        fg, _ = skin.fix_grazing_smears(rg, pg, ng, mg)
        assert np.allclose(fg[80:], p_col, atol=2.0), f'blind-spot glare {s_col} on {p_col} not repaired: {fg[80]}'

    # 8) Review regression #5: blue panel with plain shading step (L* ~ 43 | L* ~ 20) must have
    #    ZERO fake dark contour band along the step, while both a crisp 2-px dark shutline AND a
    #    faint 2-px panel gap (L* ~ base - 4) are preserved cleanly.
    step_col = np.full((S, S, 3), [50, 96, 192], np.uint8)   # L* ~ 43.2 on left (x < 128)
    step_col[:, 128:] = [22, 46, 100]                         # L* ~ 20.2 on right (x >= 128)
    step_col[:, 50:52] = [20, 36, 66]                         # crisp 2-px dark shutline (L* ~ 16)
    step_col[:, 88:90] = [42, 85, 174]                        # faint 2-px panel gap (L* ~ 38.7, base - 4.5)
    L_step_in, _, _ = skin._srgb_to_lab_f32(step_col)
    assert 41.0 <= float(L_step_in[128, 20]) <= 45.0 and 18.0 <= float(L_step_in[128, 200]) <= 22.0
    step_clean, _ = skin.uniform_base_paint(step_col, mode='auto')
    L_step_out, _, _ = skin._srgb_to_lab_f32(step_clean)
    # No fake dark contour on shaded side right beside the step (x in 128..148 vs far shaded interior x in 180..240)
    near_step_L = float(L_step_out[64:192, 128:148].min())
    far_shaded_L = float(np.median(L_step_out[64:192, 180:240]))
    assert far_shaded_L - near_step_L <= 0.6, (
        f'plain shading step gained fake dark contour: near_step_L={near_step_L:.2f}, far_shaded_L={far_shaded_L:.2f}'
    )
    # Crisp 2-px dark shutline and faint 2-px panel gap both preserved
    panel_left_L = float(np.median(L_step_out[64:192, 10:40]))
    shut2_L = float(np.median(L_step_out[64:192, 50:52]))
    faint2_L = float(np.median(L_step_out[64:192, 88:90]))
    assert panel_left_L - shut2_L >= 20.0, f'2-px dark shutline lost: panel={panel_left_L:.2f}, shut={shut2_L:.2f}'
    assert panel_left_L - faint2_L >= 3.0, f'faint 2-px panel gap washed out: panel={panel_left_L:.2f}, faint={faint2_L:.2f}'


def selftest():
    """A blue car of 1 cm2 texels: paint, a tail lamp and black trim. Unmarked blue beside the lamp fails; marked, or under the bound, passes."""
    n = 2000; rgb = np.tile([40., 90, 200], (n, 1)); rgb[1800:] = [20, 20, 22]; part = np.zeros(n); part[1500:1800] = 1
    paint = np.zeros(n); paint[:1500] = 1; seen = np.ones(n, bool); area = np.ones(n)
    assert judge(rgb, part, paint, seen, area)['PASS']
    strip = paint.copy(); strip[1200:1500] = 0
    bad = judge(rgb, part, strip, seen, area); assert not bad['PASS'] and bad['unpainted_cm2'] == 300, bad
    hidden = seen.copy(); hidden[1200:1500] = False; assert judge(rgb, part, strip, hidden, area)['PASS']
    small = paint.copy(); small[1450:1500] = 0; assert judge(rgb, part, small, seen, area)['PASS']
    grey = np.tile([180., 182, 185], (n, 1)); assert judge(grey, part, strip, seen, area)['judged'] is False
    _check_grazing_apillar_inpaint()
    _check_5class_pbr_materials()
    _check_uniform_base_paint()
    print('paintgate selftest ok')


if __name__ == '__main__':
    selftest() if sys.argv[1:] == ['--selftest'] else main(*sys.argv[1:])
