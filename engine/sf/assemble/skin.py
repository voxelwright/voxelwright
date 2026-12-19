"""Finish uncut paint in surface coordinates, never in chart borders.

The atlas has no notion of which sides of an island actually touch. Sample
the colour map's own footprint on the 3D shell. Only strengthen joints
supported by the photograph or the independently fitted front door.
"""
import io
import os
import numpy as np
from PIL import Image
from scipy import ndimage
from scipy.spatial import cKDTree
import cutlamps as CL
import doorline
import grille
from optics import field, ramp


def hood(points, faces, uv, colour):
    """Trace a dark joint visible on both sides of the bonnet, if present."""
    length, height, width = np.ptp(points, axis=0)
    step = doorline.STEP
    x = np.arange(.20 * length, .418 * length, step)
    z = np.arange(.28 * width, .46 * width, step)
    if min(len(z), len(x)) < 20:
        return None
    scene = CL.scene_of(points, faces)
    X, Z = np.meshgrid(x, z, indexing='ij')
    samples = []
    for sign in [-1, 1]:
        rays = np.c_[X.ravel(), np.full(X.size, height + 10), sign * Z.ravel()]
        hit = CL.cast(scene, rays, [0., -1., 0.])
        ok = np.isfinite(hit['t_hit']) & (hit['primitive_normals'][:, 1] > .45)
        f = faces[hit['primitive_ids'][ok]]
        w = hit['primitive_uvs'][ok]
        st = np.einsum('ij,ijk->ik', np.c_[1-w.sum(1), w], uv[f])
        col, row = ((st % 1) * colour.shape[1::-1]).astype(int).T
        light = np.full(X.size, np.nan)
        light[ok] = colour[row, col, :3].mean(1)
        samples.append(light.reshape(X.shape))
    dips = doorline.dips(np.array(samples), 2)
    # Allow a few mm of photographic asymmetry, but no one-sided painted
    # sticker or floating trim. A robust cubic excludes handles and vents.
    evidence = ndimage.maximum_filter1d(dips, 3, axis=2).min(0)
    best = np.argmax(np.minimum(evidence, 32).mean(0))
    # A dark windscreen border or headlight can be stronger than the
    # panel gap. Stay near the line which persists along the bonnet and
    # use a local centre of contrast for sub-pixel alignment.
    evidence[:, abs(z-z[best]) > .02*width] = 0
    path = doorline.follow(evidence, best, 4)
    good = evidence[np.arange(len(x)), path] > doorline.DIP
    weights = np.maximum(dips, 0).mean(0) * (abs(z - z[path, None]) <= 10.)
    joint = np.divide(weights @ z, weights.sum(1), out=z[path].copy(), where=weights.sum(1) > 0)
    for _ in range(3):
        if good.mean() < .58:
            return None
        line = np.polyval(np.polyfit(x[good], joint[good], 3), x)
        good &= abs(joint-line) < 15
    if not good.any():
        return None
    line = ndimage.gaussian_filter1d(np.interp(x, x[good], joint[good]), 6.)
    if np.max(np.abs(np.diff(line))) > .7 * step:
        return None
    ends = np.flatnonzero(good)
    if len(ends) < .58 * len(x):
        return None
    ix = slice(ends[0], ends[-1] + 1)
    return x[ix], line[ix]


def paths(xyz, entry, bonnet):
    x, y, z = xyz.T
    z = abs(z)
    d = np.full(len(x), np.inf)
    if bonnet is not None:
        xs, zs = bonnet
        at = (x >= xs[0]) & (x <= xs[-1]) & (y > entry['belt'] * .57)
        d[at] = np.abs(z[at] - np.interp(x[at], xs, zs))
    if 'profile' in entry:
        ys, rear, front = np.array(entry['profile']).T
        at = (z > .79*entry['halfWidth']) & (y >= ys[0]) & (y < entry['belt']-12)
        a, b = np.interp(y[at], ys, rear), np.interp(y[at], ys, front)
        d[at] = np.minimum(d[at], np.minimum(abs(x[at]-a), abs(x[at]-b)))
        sill = (z > .79*entry['halfWidth']) & (x >= rear[0]) & (x <= front[0])
        d[sill] = np.minimum(d[sill], abs(y[sill]-ys[0]))
    return d


def pigment(rgb, xyz, half_width, belt):
    """Undo baked-in shade on strongly coloured side panels. The game adds
    its own shadow. Leave neutral paint, glass, black trim and decals alone."""
    band = (abs(xyz[:, 2]) > .84*half_width) & (xyz[:, 1] < belt) & (abs(xyz[:, 0]) < 1100)
    if band.sum() < 256:
        return
    lo, hi = rgb.min(1), rgb.max(1)
    chroma = hi - lo
    seed = band & (chroma > 55) & (hi > 90)
    if seed.sum() < .45 * band.sum():
        return
    tint = (rgb-lo[:, None]) / np.maximum(chroma[:, None], 1)
    mode = np.median(tint[seed], 0)
    match = np.max(abs(tint - mode), 1)
    if np.median(match[seed]) > .12:
        return
    # Use the lit end of the same paint as the target. Blend across the
    # shoulder instead of drawing a line at the belt or at the wheel arch.
    peak = np.percentile(hi[seed], 96)
    amount = ramp((.30-match)/.17)*ramp((chroma-30)/65)
    amount *= ramp((abs(xyz[:, 2])/half_width-.71)/.19)*ramp((1.08-xyz[:, 1]/belt)/.45)
    gain = np.minimum(.62, np.maximum(0, peak / hi.clip(1) - 1))
    rgb *= (1+amount*gain)[:, None]
    return mode


# Five automotive PBR classes encoded into materialTex RGBA8 (paint, roughness, metallic, clearcoat).
PBR_CLASS_PAINT = (1.0, 0.28, 0.0, 1.0)
PBR_CLASS_SATIN_TRIM = (0.0, 0.72, 0.0, 0.06)
PBR_CLASS_INTAKE = (0.0, 0.68, 0.0, 0.0)
PBR_CLASS_CHROME = (0.0, 0.16, 0.95, 0.20)
PBR_CLASS_RUBBER = (0.0, 0.82, 0.0, 0.0)
PBR_CLASS_GLASS = (0.0, 0.08, 0.0, 1.0)

GRAZING_BLIND_COS = 0.28
GRAZING_DONOR_COS = 0.35


def _resize_mask(mask, shape, order=0):
    arr = np.asarray(mask, np.float32)
    if arr.shape[:2] == shape:
        return arr
    resample = Image.Resampling.NEAREST if order == 0 else Image.Resampling.BILINEAR
    return np.asarray(Image.fromarray(arr).resize((shape[1], shape[0]), resample), np.float32)


def _paint_score(rgb, mode):
    lo, hi = rgb.min(2), rgb.max(2)
    chroma = hi - lo
    if mode is not None:
        hue = (rgb - lo[..., None]) / np.maximum(chroma[..., None], 1.0)
        distance = np.abs(hue - mode).max(2)
        return ramp((chroma - 10.0) / 22.0) * ramp((.38 - distance) / .19), lo, hi, chroma
    return ramp((hi - 24.0) / 36.0) * ramp((.58 - chroma / hi.clip(1.0)) / .30), lo, hi, chroma


def material(colour, mode, glass_mask=None, empty_mask=None, glass_border=None, size=None):
    """Classify the actual albedo into 5 automotive PBR classes, including UV padding.

    Channels encode (paintMask, roughness, metallic, clearcoat):
      1. Gloss metallic/pearl body paint:  r=0.28, m=0.00, c=1.00
      2. Satin plastic diffuser/lip/trim:  r=0.72, m=0.00, c=0.06
      3. Matte black intake / grille mesh: r=0.68, m=0.00, c=0.00
      4. Bare / chrome metal:              r=0.16, m=0.95, c=0.20
      5. Rubber window seals / weatherstrip: r=0.82, m=0.00, c=0.00
    """
    # Match partmaps.SIZE (1024) for full-res textures so partmaps' resize_rgba never
    # bilinearly smears 448->1024 boundaries into intermediate paint/clearcoat ghosts;
    # keep 448 for smaller inputs/fixtures.
    h_in, w_in = colour.shape[:2]
    if size is None:
        size = 1024 if max(h_in, w_in) >= 1024 else 448
    shape = (size, size)

    # Classify paint BEFORE downsampling so BOX averaging across paint/dark-trim edges
    # never leaks paint chroma/clearcoat into neighboring dark trim or matte intakes.
    if max(h_in, w_in) > size:
        rgb_hi = np.asarray(colour, np.float32)
        paint_hi, _, _, _ = _paint_score(rgb_hi, mode)
        paint_frac = np.asarray(
            Image.fromarray(paint_hi.astype(np.float32), 'F').resize((size, size), Image.Resampling.BOX),
            np.float32,
        )
        paint = (paint_frac >= 0.5).astype(np.float32)
        np_mask = (paint_hi < 0.5).astype(np.float32)
        w_np = np.asarray(Image.fromarray(np_mask, 'F').resize((size, size), Image.Resampling.BOX), np.float32)
        rgb_box = np.asarray(Image.fromarray(colour).resize((size, size), Image.Resampling.BOX), np.float32)
        rgb_np_sum = np.stack([
            np.asarray(
                Image.fromarray(rgb_hi[..., c] * np_mask, 'F').resize((size, size), Image.Resampling.BOX),
                np.float32,
            )
            for c in range(3)
        ], axis=-1)
        rgb = np.where((w_np > 1e-4)[..., None], rgb_np_sum / np.maximum(w_np, 1e-4)[..., None], rgb_box)
        lo, hi = rgb.min(2), rgb.max(2)
        chroma = hi - lo
    else:
        rgb = np.asarray(
            Image.fromarray(colour).resize((size, size), Image.Resampling.BOX)
            if (h_in, w_in) != shape else colour,
            np.float32,
        )
        paint_soft, lo, hi, chroma = _paint_score(rgb, mode)
        paint = (paint_soft >= 0.5).astype(np.float32)

    if glass_mask is not None:
        gw = np.clip(_resize_mask(glass_mask, shape, order=1), 0.0, 1.0)
        if gw.max() > 1.5:
            gw = gw / 255.0
        glass_b = gw > 0.5
        gw = glass_b.astype(np.float32)
        paint = paint * (1.0 - gw)
    else:
        gw = np.zeros(shape, np.float32)
        glass_b = np.zeros(shape, bool)

    empty_b = None
    if empty_mask is not None:
        empty_b = _resize_mask(empty_mask, shape, order=0) > 0.5

    if glass_border is not None:
        rubber_zone = (_resize_mask(glass_border, shape, order=0) > 0.25) & ~glass_b
    elif glass_mask is not None and glass_b.any():
        dil = glass_b.copy()
        valid_step = ~empty_b if empty_b is not None else None
        for _ in range(3):
            dil = ndimage.binary_dilation(dil)
            if valid_step is not None:
                dil &= valid_step
        rubber_zone = dil & ~glass_b
    else:
        rubber_zone = np.zeros(shape, bool)

    rem = np.clip(1.0 - paint - gw, 0.0, 1.0)
    # Class 4: bright low-chroma bare / chrome metal (keep neutral white/silver paint protected via rem).
    chrome = rem * ramp((lo - 155.0) / 20.0) * ramp((32.0 - chroma) / 14.0)
    rem = np.clip(rem - chrome, 0.0, 1.0)
    # Class 5: rubber window seals / weatherstripping (dark borders adjacent to glass).
    rubber = rem * rubber_zone.astype(np.float32) * ramp((85.0 - hi) / 20.0) * ramp((30.0 - chroma) / 12.0)
    rem = np.clip(rem - rubber, 0.0, 1.0)
    # Class 3: matte black intake / recessed grille mesh vs Class 2: satin plastic diffuser/lip/trim.
    intake = rem * ramp((44.0 - hi) / 12.0) * ramp((20.0 - chroma) / 8.0)
    satin = np.clip(rem - intake, 0.0, 1.0)

    roughness = (
        PBR_CLASS_PAINT[1] * paint
        + PBR_CLASS_SATIN_TRIM[1] * satin
        + PBR_CLASS_INTAKE[1] * intake
        + PBR_CLASS_CHROME[1] * chrome
        + PBR_CLASS_RUBBER[1] * rubber
        + PBR_CLASS_GLASS[1] * gw
    )
    metallic = PBR_CLASS_CHROME[2] * chrome
    clearcoat = (
        PBR_CLASS_PAINT[3] * paint
        + PBR_CLASS_SATIN_TRIM[3] * satin
        + PBR_CLASS_CHROME[3] * chrome
        + PBR_CLASS_GLASS[3] * gw
    )
    result = np.stack([paint, roughness, metallic, clearcoat], -1)
    return np.clip(result * 255.0 + .5, 0, 255).astype(np.uint8)


def _welded_outward_normals(P_mm, tri, f_id, bw):
    """Smooth outward unit normals interpolated from position-welded mesh vertices."""
    v0, v1, v2 = P_mm[tri[:, 0]], P_mm[tri[:, 1]], P_mm[tri[:, 2]]
    fn = np.cross(v1 - v0, v2 - v0)
    fc = (v0 + v1 + v2) / 3.0
    mid = 0.5 * (P_mm.min(0) + P_mm.max(0))
    if np.median(np.einsum('ij,ij->i', fn, fc - mid)) < 0.0:
        fn = -fn
    _, w_inv = np.unique(np.round(P_mm * 100.0).astype(np.int64), axis=0, return_inverse=True)
    w_inv = w_inv.ravel()
    nw = int(w_inv.max()) + 1
    wn = np.stack([
        sum(np.bincount(w_inv[tri[:, k]], fn[:, j], nw) for k in range(3))
        for j in range(3)
    ], axis=1)
    wn /= np.maximum(np.linalg.norm(wn, axis=1, keepdims=True), 1e-12)
    vn = wn[w_inv]
    b0 = 1.0 - bw.sum(1)
    nrm = b0[:, None] * vn[tri[f_id, 0]] + bw[:, 0:1] * vn[tri[f_id, 1]] + bw[:, 1:2] * vn[tri[f_id, 2]]
    return nrm / np.maximum(np.linalg.norm(nrm, axis=1, keepdims=True), 1e-12)


def _view_fg_core(im_rgb):
    """Foreground mask eroded away from studio background/halo edges so grazing rays never sample backdrop."""
    Hv, Wv = im_rgb.shape[:2]
    m_px = max(4, min(20, Wv // 20, Hv // 20))
    border = np.concatenate([
        im_rgb[:m_px].reshape(-1, 3), im_rgb[-m_px:].reshape(-1, 3),
        im_rgb[:, :m_px].reshape(-1, 3), im_rgb[:, -m_px:].reshape(-1, 3),
    ], axis=0)
    bg = np.median(border, axis=0)
    fg = ndimage.binary_fill_holes(ndimage.binary_closing(np.abs(im_rgb - bg).max(2) > 14.0, iterations=3))
    core = ndimage.binary_erosion(fg, iterations=3)
    return core if core.any() else fg


def _load_projection_views(d, front_path, ids, cov_y, cov_x, h, w):
    """Load registered camera views + per-texel visibility from projection.npz and view PNGs."""
    view_dir = os.path.dirname(front_path) if front_path else None
    ps_h, ps_w = ids.shape
    my = np.clip((cov_y * ps_h) // h, 0, ps_h - 1)
    mx = np.clip((cov_x * ps_w) // w, 0, ps_w - 1)
    n_ids = int(np.count_nonzero(ids))
    need_fill = not (ids > 0).all()
    if need_fill:
        vy_n, vx_n = ndimage.distance_transform_edt(ids == 0, return_distances=False, return_indices=True)
    views = {}
    cam_dirs = {}
    vis_by_view = {}
    for name in CL.VIEWS:
        cam_key = f'{name}_camera'
        vis_key = f'{name}_visible'
        cam = CL.Cam(name, d[cam_key]) if cam_key in d else None
        cam_dirs[name] = cam.t if cam is not None else CL.VIEWS[name][0]
        if vis_key in d and d[vis_key].shape == (n_ids,):
            v2d = np.zeros(ids.shape, bool)
            v2d[ids > 0] = d[vis_key]
            if need_fill:
                v2d = v2d[vy_n, vx_n]
            vis_by_view[name] = v2d[my, mx]
        if cam is not None and view_dir:
            vp = front_path if (name == 'front' and front_path) else os.path.join(view_dir, f'{name}.png')
            if os.path.isfile(vp):
                im = np.asarray(Image.open(vp).convert('RGB'), np.float32)
                views[name] = (cam, im, _view_fg_core(im), vis_by_view.get(name))
    return (views if len(views) == len(CL.VIEWS) else None), cam_dirs, vis_by_view


def _paint_like_mask(rgb, mode):
    """Boolean mask of texels that match the body paint (chromatic hue or neutral finish)."""
    lo, hi = rgb.min(1), rgb.max(1)
    ch = hi - lo
    if mode is not None:
        hue = (rgb - lo[:, None]) / np.maximum(ch[:, None], 1.0)
        dist_hue = np.abs(hue - mode).max(1)
        return (ramp((ch - 10.0) / 22.0) * ramp((0.38 - dist_hue) / 0.19)) > 0.5
    return (ramp((hi - 24.0) / 36.0) * ramp((0.58 - ch / np.maximum(hi, 1.0)) / 0.30)) > 0.5


def fix_grazing_smears(rgb, p_mm, nrm, mask_at, mode=None, views=None, cam_dirs=None,
                       vis_by_view=None, cos_blind=GRAZING_BLIND_COS, cos_donor=GRAZING_DONOR_COS,
                       radius_mm=90.0):
    """Eliminate grazing-angle dark smears on raked A-pillars, mirrors, and bumper corners.

    1) When view images/cameras are supplied, re-evaluates transition/grazing texels using
       sharpened cos^4 view-angle weighting with a hard cutoff below cos=0.22 so nearly-tangent
       views never smear dark window or studio background pixels across curved panels.
    2) For grazing blind-spot texels (max_cos < 0.28), inpaints RGB from the nearest well-seen
       (max_cos >= 0.35) non-glass/non-lamp 3D neighbors with agreeing normals, respecting the
       paint vs dark-trim boundary so dark glass never bleeds onto painted A-pillars.
    """
    out_rgb = rgb.astype(np.float32, copy=True)
    n_tex = len(out_rgb)
    stats = dict(reprojected=0, inpainted=0, blind_texels=0)
    if n_tex == 0:
        return out_rgb, stats

    is_glass = mask_at[:, 0] > 40
    is_lamp = mask_at[:, 1:].max(1) > 20
    is_part = is_glass | is_lamp

    max_cos = np.zeros(n_tex, np.float64)
    if views:
        for name, (cam, im_v, fg_core, vis_v) in views.items():
            cos_v = nrm @ cam.t
            v_ok = (cos_v > 0.0) if vis_v is None else (vis_v & (cos_v > 0.0))
            max_cos = np.maximum(max_cos, np.where(v_ok, cos_v, 0.0))
    else:
        dirs = cam_dirs if cam_dirs is not None else {k: t for k, (t, _) in CL.VIEWS.items()}
        for name, t_dir in dirs.items():
            cos_v = nrm @ t_dir
            if vis_by_view is not None and name in vis_by_view:
                v_ok = vis_by_view[name] & (cos_v > 0.0)
            else:
                v_ok = cos_v > 0.0
            max_cos = np.maximum(max_cos, np.where(v_ok, cos_v, 0.0))

    # Step 1: Sharpened cos^4 multi-view projection for grazing/transition exterior texels.
    if views:
        proj_num = np.zeros((n_tex, 3), np.float64)
        proj_den = np.zeros(n_tex, np.float64)
        for name, (cam, im_v, fg_core, vis_v) in views.items():
            cos_v = nrm @ cam.t
            u, w = cam.proj(p_mm)
            Hv, Wv = im_v.shape[:2]
            iu = np.clip(np.round(u).astype(int), 0, Wv - 1)
            iw = np.clip(np.round(w).astype(int), 0, Hv - 1)
            in_fg = (u >= 1.0) & (u <= Wv - 2.0) & (w >= 1.0) & (w <= Hv - 2.0) & fg_core[iw, iu]
            v_ok = True if vis_v is None else vis_v
            wt = ramp((cos_v - 0.22) / 0.16) * (np.maximum(cos_v, 0.0) ** 4)
            wt = np.where((~is_part) & v_ok & in_fg & (cos_v > 0.22), wt, 0.0)
            use = np.flatnonzero(wt > 0.0)
            if not len(use):
                continue
            samp = np.stack([
                ndimage.map_coordinates(im_v[..., c], [w[use], u[use]], order=1, mode='nearest')
                for c in range(3)
            ], axis=1)
            # Reject dark low-chroma window/glass samples onto already-painted/bright non-glass texels
            # so a slightly misregistered view hitting the windshield never smears dark glass onto a clean A-pillar.
            samp_hi = samp.max(1)
            samp_ch = samp_hi - samp.min(1)
            cur_hi = out_rgb[use].max(1)
            cur_ch = cur_hi - out_rgb[use].min(1)
            glass_bleed = (samp_hi < 50.0) & (samp_ch < 22.0) & ((cur_hi > samp_hi + 25.0) | (cur_ch > 35.0))
            keep = ~glass_bleed
            if not keep.any():
                continue
            use_k = use[keep]
            proj_num[use_k] += wt[use_k, None] * samp[keep]
            proj_den[use_k] += wt[use_k]

        has_proj = proj_den > 1e-4
        if has_proj.any():
            proj_rgb = np.zeros((n_tex, 3), np.float32)
            proj_rgb[has_proj] = (proj_num[has_proj] / proj_den[has_proj, None]).astype(np.float32)
            ref = (~is_part) & (max_cos >= 0.65) & has_proj & (out_rgb.max(1) > 25.0) & (proj_rgb.max(1) > 25.0)
            if int(ref.sum()) >= 64:
                gain = np.clip(np.median(out_rgb[ref] / np.maximum(proj_rgb[ref], 1.0), axis=0), 0.75, 1.35)
                proj_rgb[has_proj] = np.clip(proj_rgb[has_proj] * gain[None, :], 0.0, 255.0)
            proj_hi = proj_rgb.max(1)
            proj_ch = proj_hi - proj_rgb.min(1)
            out_hi = out_rgb.max(1)
            out_ch = out_hi - out_rgb.min(1)
            dark_bleed = (proj_hi < 55.0) & (proj_ch < 25.0) & ((out_hi > proj_hi + 25.0) | (out_ch > 35.0))
            blend_mask = (~is_part) & has_proj & (~dark_bleed) & (max_cos >= cos_blind) & (max_cos < 0.58)
            if blend_mask.any():
                alpha = ramp((0.58 - max_cos[blend_mask]) / 0.14).astype(np.float32)
                smear_drop = (out_rgb[blend_mask].max(1) < 0.55 * proj_rgb[blend_mask].max(1)) & (proj_rgb[blend_mask].max(1) > 60.0)
                alpha = np.where(smear_drop, np.float32(1.0), alpha)[:, None]
                out_rgb[blend_mask] = (1.0 - alpha) * out_rgb[blend_mask] + alpha * proj_rgb[blend_mask]
                stats['reprojected'] = int(blend_mask.sum())

    # Infer paint hue from well-seen non-part texels when mode was not provided.
    if mode is None:
        ws = (~is_part) & (max_cos >= cos_donor)
        if ws.any():
            w_rgb = out_rgb[ws]
            lo, hi = w_rgb.min(1), w_rgb.max(1)
            sat = (hi - lo > 55.0) & (hi > 90.0)
            if int(sat.sum()) >= max(32, int(0.25 * len(w_rgb))):
                mode = np.median((w_rgb[sat] - lo[sat, None]) / (hi - lo)[sat, None], axis=0)

    # Step 2: Cleanly inpaint grazing blind-spot texels (max_cos < 0.28) from well-seen (max_cos >= 0.35)
    # 3D neighbors, excluding glass/lamps and respecting paint vs dark-trim boundaries.
    blind_mask = (~is_part) & (max_cos < cos_blind) & (nrm[:, 1] > -0.25)
    donor_mask = (~is_part) & (max_cos >= cos_donor)
    stats['blind_texels'] = int(blind_mask.sum())
    if not blind_mask.any() or not donor_mask.any():
        return out_rgb, stats

    is_paint_px = _paint_like_mask(out_rgb, mode)
    donor_idx = np.flatnonzero(donor_mask)
    blind_idx = np.flatnonzero(blind_mask)
    k = min(12, len(donor_idx))
    dist, nn = cKDTree(p_mm[donor_idx]).query(p_mm[blind_idx], k=k, distance_upper_bound=radius_mm, workers=4)
    if k == 1:
        dist, nn = dist[:, None], nn[:, None]

    valid = np.isfinite(dist) & (nn < len(donor_idx))
    j_safe = donor_idx[np.where(valid, nn, 0)]
    dot = np.einsum('ik,ijk->ij', nrm[blind_idx], nrm[j_safe])
    ok = valid & (dot > 0.25)
    w = np.where(ok, (dot ** 2) / (5.0 + np.where(valid, dist, 0.0)), 0.0)

    d_paint = is_paint_px[j_safe] & ok
    d_trim = (~d_paint) & (out_rgb[j_safe].max(2) < 95.0) & ok
    paint_w = (w * d_paint).sum(1)
    trim_w = (w * d_trim).sum(1)
    trim_dist = np.where(d_trim, dist, np.inf).min(1)

    # Painted texels take only paint donors; dark blind-spot texels keep dark trim only when
    # a genuine well-seen dark-trim surface lies nearby (< 40 mm), otherwise recover smeared paint.
    self_paint = is_paint_px[blind_idx]
    keep_trim = (~self_paint) & (trim_w > 0.35 * np.maximum(paint_w + trim_w, 1e-12)) & (trim_dist < 40.0)
    use_paint = self_paint | ((~keep_trim) & (paint_w > 0.0))

    w_use = np.where(
        use_paint[:, None],
        np.where(d_paint, w, 0.0),
        np.where(keep_trim[:, None], np.where(d_trim, w, 0.0), w),
    )
    w_sum = w_use.sum(1)
    got = w_sum > 0.0
    if got.any():
        donor_cols = out_rgb[j_safe[got]]
        out_rgb[blind_idx[got]] = (w_use[got, :, None] * donor_cols).sum(1) / w_sum[got, None]
        stats['inpainted'] = int(got.sum())

    return out_rgb, stats


def deglare_tail_lens(rgb, is_tail, glass):
    """Remove baked white studio softbox glare from red tail-lamp lenses using the registered 3D mask.

    A studio-lit photo of a glossy red polycarbonate lens adds a neutral white veil (min(G, B))
    on top of the red pigment; removing that veil strictly inside the registered tail-lamp mask
    keeps red body paint outside the lens and white reverse-light centres untouched, while capping
    the red subtraction at 25% of R keeps bright glints monotonically brighter than the lens.
    """
    if not np.any(is_tail):
        return rgb
    r, g, b = rgb[:, 0], rgb[:, 1], rgb[:, 2]
    chroma = r - np.maximum(g, b)
    w = is_tail.astype(np.float32) * glass * ramp((chroma - 35.0) / 40.0) * ramp((r - 85.0) / 30.0)
    if not np.any(w > 0.0):
        return rgb
    veil = np.minimum(g, b)
    sub_gb = 0.90 * veil * w
    sub_r = np.minimum(0.90 * veil, 0.25 * r) * w
    out = rgb.copy()
    out[:, 0] = np.clip(r - sub_r, 0.0, 255.0)
    out[:, 1] = np.clip(g - sub_gb, 0.0, 255.0)
    out[:, 2] = np.clip(b - sub_gb, 0.0, 255.0)
    return out


def neutralize_reverse_lens(rgb, is_tail, glass, xyz=None):
    """Neutralize warm pink/red cast on a clear reverse insert inside a red-and-clear tail lamp.

    Runs strictly inside each isolated physical tail-lamp housing (`is_tail`, clustered in 3D when
    `xyz` is given so a red housing cannot enable neutralization in a separate all-clear housing)
    and only when that housing contains a substantial red brake region (>= 20% of its texels)
    alongside a genuinely neutral bright insert (`min(G, B) > 85`, `R - max(G, B) < 35`,
    `|G - B| < 25`), preserving red lenses, warm yellow turn signals, and all-clear housings.
    """
    if not np.any(is_tail):
        return rgb
    r, g, b = rgb[:, 0], rgb[:, 1], rgb[:, 2]
    mx_gb = np.maximum(g, b)
    mn_gb = np.minimum(g, b)
    chroma = r - mx_gb
    red_px = is_tail & (r > 70.0) & (chroma > 35.0)
    eligible = np.zeros(len(rgb), bool)
    tail_idx = np.flatnonzero(is_tail)
    if xyz is not None and len(tail_idx):
        # Cluster tail texels into disconnected physical housings via 15 mm 6-connected 3D voxels
        # so nearby separate housings (e.g. a red lamp 30 mm from a clear reverse housing) stay isolated.
        pts = xyz[tail_idx]
        vox = np.floor(pts / 15.0).astype(np.int64)
        uniq, inv = np.unique(vox, axis=0, return_inverse=True)
        lo = uniq.min(axis=0)
        rel = uniq - lo
        dims = rel.max(axis=0) + 1
        if int(dims[0] * dims[1] * dims[2]) <= 2_000_000:
            grid = np.zeros(tuple(int(d) for d in dims), bool)
            grid[rel[:, 0], rel[:, 1], rel[:, 2]] = True
            lab3d, n_h = ndimage.label(grid, structure=ndimage.generate_binary_structure(3, 1))
            h_id = lab3d[rel[inv, 0], rel[inv, 1], rel[inv, 2]]
        else:
            h_id = np.where(pts[:, 2] < 0, 1, 2)
            n_h = 2
        for hid in range(1, n_h + 1):
            sel = tail_idx[h_id == hid]
            if len(sel) and int(red_px[sel].sum()) >= 0.20 * len(sel):
                eligible[sel] = True
    else:
        if int(red_px.sum()) >= 0.20 * int(is_tail.sum()):
            eligible = is_tail
    if not np.any(eligible):
        return rgb
    w = (eligible.astype(np.float32) * glass
         * ramp((35.0 - chroma) / 15.0)
         * ramp((mn_gb - 85.0) / 25.0)
         * ramp((25.0 - (mx_gb - r)) / 10.0)
         * ramp((25.0 - np.abs(g - b)) / 10.0)
         * (chroma > 0.0).astype(np.float32))
    if not np.any(w > 0.0):
        return rgb
    out = rgb.copy()
    out[:, 0] = r - chroma * w
    return out


def png(array):
    buf = io.BytesIO()
    Image.fromarray(array).save(buf, 'PNG', compress_level=2)
    return buf.getvalue()


def finish(colour, mask, pos, tri, uv, frame, profile, projection, front=None):
    h, w = colour.shape[:2]
    points = frame.to(pos)
    layout = CL.scene_of(np.c_[uv, np.zeros(len(uv))], tri)
    yg, xg = np.mgrid[0:h, 0:w]
    hit = CL.cast(layout, np.c_[(xg.ravel() + .5) / w, (yg.ravel() + .5) / h, np.ones(h * w)], [0, 0, -1])
    ok_2d = np.isfinite(hit['t_hit']).reshape(h, w)
    empty = ~ok_2d
    cov_y, cov_x = np.nonzero(ok_2d)
    ok_flat = np.flatnonzero(ok_2d)
    bw_all = hit['primitive_uvs'][ok_flat]
    f_ids_all = hit['primitive_ids'][ok_flat]
    p_all = np.einsum('ij,ijk->ik', np.c_[1 - bw_all.sum(1), bw_all], pos[tri[f_ids_all]])
    cov_my, cov_mx = cov_y * mask.shape[0] // h, cov_x * mask.shape[1] // w
    mask_cov = mask[cov_my, cov_mx]

    with np.load(projection, allow_pickle=False) as d:
        lens, origin, scale = d['lens'], d['origin'], float(d['scale'])
        if not np.array_equal(d['positions'], pos):
            raise ValueError('socket positions do not match the car')
        ids = d['ids']
        camera = CL.Cam('front', d['front_camera'])
        views, cam_dirs, vis_by_view = _load_projection_views(d, front, ids, cov_y, cov_x, h, w)

    p_mm_all = (p_all - origin) * scale
    nrm_all = _welded_outward_normals((pos - origin) * scale, tri, f_ids_all, bw_all)
    cov_rgb, grazing_stats = fix_grazing_smears(
        colour[cov_y, cov_x, :3], p_mm_all, nrm_all, mask_cov,
        views=views, cam_dirs=cam_dirs, vis_by_view=vis_by_view,
    )
    out = colour[:, :, :3].copy()
    out[cov_y, cov_x] = np.clip(cov_rgb + .5, 0, 255).astype(np.uint8)
    iy, ix = ndimage.distance_transform_edt(empty, return_distances=False, return_indices=True)
    near = iy[empty], ix[empty]
    out[empty] = out[near]

    bonnet = hood(points, tri, uv, out)
    openings = list(grille.fit(CL.load_rgb(front)*255, camera)) if front else []
    # Conservative coarse selection. Evaluate the actual pixel centres on
    # the full-resolution mesh, including the other side of every UV cut.
    centre = points[tri].mean(1)
    span = np.linalg.norm(points[tri]-centre[:, None], axis=2).max(1)
    take = ((abs(centre[:, 2])+span > profile['halfWidth']*.70) &
            (centre[:, 1]-span < profile['belt']*1.12))
    take |= (paths(centre, profile, bonnet) < span + 40)
    if openings:
        take |= (centre[:, 0]+span > points[:, 0].max() - 350)
    band = np.maximum(mask[..., 1], mask[..., 2]) > 30
    roi = ndimage.maximum_filter(band, 17) | ndimage.maximum_filter((ids > 0) & take[ids-1], 7)
    roi_full = ndimage.zoom(roi, (h / len(roi), w / roi.shape[1]), order=0, grid_mode=True, mode='nearest')
    in_roi = roi_full[cov_y, cov_x]
    y, x = cov_y[in_roi], cov_x[in_roi]
    p = p_all[in_roi]
    xyz = frame.to(p)
    mx, my = cov_mx[in_roi], cov_my[in_roi]
    keep = mask[my, mx, 0] < 40
    rgb = out[y, x, :3].astype(np.float32)
    paint = keep & (mask[my, mx, 1:].max(1) < 20)
    coated = rgb[paint]
    mode = pigment(coated, xyz[paint], profile['halfWidth'], profile['belt'])
    rgb[paint] = coated
    seam = paths(xyz, profile, bonnet)
    # The joint has a 4 mm core and a softer shadow at either lip. One
    # dark texel alone vanishes when the phone pack filters in linear light.
    weight = (1-ramp((seam - 2)/5)) * paint
    rgb *= (1-.69*weight[:, None])
    optic = ndimage.maximum_filter(band, 13)[my, mx] & keep
    dist = field(lens, (p[optic]-origin)*scale)
    # Let the recessed mesh supply the rim. A second dark line drawn
    # along an imperfect key-view boundary would scratch the bumper.
    glass = ramp((dist+1)/6)
    q = rgb[optic]
    is_tail = mask[my[optic], mx[optic], 2] > 127
    q = deglare_tail_lens(q, is_tail, glass)
    q = neutralize_reverse_lens(q, is_tail, glass, xyz[optic])
    # Restore the dark projector and bright lens while preserving hue.
    q += glass[:, None] * .68 * (q-132)
    rgb[optic] = q
    nose = paint & (xyz[:, 0] > points[:, 0].max()-350)
    trim = rgb[nose]
    weight_g = np.zeros(len(trim), np.float32)
    grilles = grille.apply(trim, (p[nose]-origin)*scale, camera, openings, weight_g)
    rgb[nose] = trim
    out[y, x] = np.clip(rgb+.5, 0, 255).astype(np.uint8)
    # The recessed joint and the mesh behind the grille have no clear
    # coat. Filter their coverage, too, or a reflected bar bridges a
    # dark gap and makes it disappear on the lower-resolution pack.
    aperture = np.zeros((h, w), np.float32)
    aperture[y, x] = weight
    if grilles:
        aperture[y[nose], x[nose]] = weight_g
    # Both maps must carry the new pigment through the filter footprint
    # outside every island. Leaving the old padding produces a sawtooth
    # along a joint that happens to coincide with a UV cut.
    out[empty] = out[near]
    aperture[empty] = aperture[near]

    glass_mask_full = np.zeros((h, w), np.float32)
    glass_mask_full[cov_y, cov_x] = mask_cov[:, 0].astype(np.float32) / 255.0
    glass_mask_full[empty] = glass_mask_full[near]
    glass_border_full = np.zeros((h, w), bool)
    glass_cov = mask_cov[:, 0] > 80
    if glass_cov.any() and (~glass_cov).any():
        non_glass = ~glass_cov
        d_glass, _ = cKDTree(p_mm_all[glass_cov]).query(p_mm_all[non_glass], distance_upper_bound=32.0, workers=4)
        near_g = np.isfinite(d_glass)
        glass_border_full[cov_y[non_glass][near_g], cov_x[non_glass][near_g]] = True
        glass_border_full[empty] = glass_border_full[near]

    mat = material(out, mode, glass_mask=glass_mask_full, empty_mask=empty, glass_border=glass_border_full)
    a = np.asarray(Image.fromarray(aperture).resize(mat.shape[1::-1], Image.Resampling.BOX))
    mat = np.rint(mat + a[..., None]*(np.array([0, 173, 245, 0]) - mat)).astype(np.uint8)
    measured = dict(hood_samples=0 if bonnet is None else len(bonnet[0]), seam_texels=int((weight > .5).sum()),
                    paint_share=round(float(np.mean(mat[..., 0] > 127)), 3), grilles=grilles,
                    grazing_inpainted=grazing_stats['inpainted'], grazing_reprojected=grazing_stats['reprojected'])
    return png(out), png(mat), measured
