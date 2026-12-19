# Lamp mask map (#961): the key views' flat-colour lamps and glass, projected onto the game car's outside mesh as one RGBA8
# texture on its colour UVs, in the format husk-pack.mjs reads.
#   python -I lampmask.py <body.glb> <car-normal.glb> <key views dir> <mesh views dir> <out car-masked.glb> <out lampmask.png> <out lampmask.json> [debug.png]
# CAR_MM set. The key views (front, left, rear, right .png) are the car's views edited so glass is flat magenta, head lamps green,
# tail lamps blue and markers and reflectors yellow. They are registered to the glassless body (cutlamps.register_view,
# the way glassmask.py registers the sheet views: the views the body was made from (no wheels) register to the mesh, and each key view
# registers to its mesh view image to image, cutlamps.to_frame), then each texel of the outside mesh's colour atlas takes a vote from every view that
# sees it square: weight clip((cos - 0.15) / 0.3, 0, 1), visible when a ray from the view hits the body within VIS_MM of the texel's
# point. A texel is a lamp (or glass) when more than half the weight says so, so views that disagree leave it paint. Head, tail and
# reflector texels are dilated DILATE texels so the texture filter does not bleed paint into the lamp.
# Channels (husk-pack.mjs): R glass, G head lamp, B tail lamp, A reflector, stored as is (the pack inverts A itself).
# Opt-in (#2096): when <mesh views dir> holds render_views.py's ortho_meta.json (or --ortho-meta <file> names one), the mesh views are
# exact orthographic renders and their cameras come from it instead of a silhouette fit; each key view still fits its render
# (render_views.key_fit), because an image editor may hand the picture back a few pixels off.
# --sam-snap moves mask edges by at most about 3 mm onto the mesh view's edges (sam_snap.py; --cpu-fallback keeps it off the GPU).
import sys, os, json, time, io
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import numpy as np
from scipy import ndimage as ndi
from PIL import Image, ImageDraw
import cutlamps as CL
from glbw import attach_mask
import projection
import lampgate

SIZE, VIS_MM, DILATE, KEY_TOL, MIN_GRAZE = 1024, 6.0, 2, 60, 0.15
# Chart-isolated glass edge cleanup (#961): fill small raycast dropouts, drop detached specks on painted UV charts,
# smooth 1-3 px sawtooth teeth into a sub-texel anti-aliased ramp centred at 0.5, then bleed into uncovered UV gutters.
GLASS_SMOOTH_SIGMA, GLASS_RAMP_GAIN, GLASS_MIN_INTERIOR_SPECK, GLASS_MIN_BORDER_SPECK, GLASS_MAX_HOLE = 1.6, 1.35, 50, 16, 250
CLASSES = ('glass', 'head', 'tail', 'reflector')          # the channels R, G, B, A
KEYS = {'glass': (255, 0, 255), 'head': (0, 255, 0), 'tail': (0, 0, 255), 'reflector': (255, 255, 0)}


def key_mask(rgb8, target, tol=KEY_TOL):
    """Pixels within tol per channel of the key colour and saturated (the same reader as keysheet/measure.py)."""
    a = rgb8.astype(np.int16); close = np.all(np.abs(a - np.array(target, np.int16)) <= tol, axis=2)
    mx, mn = a.max(2), a.min(2)
    return close & ((mx - mn) >= 100) & ((mx - mn) >= 0.5 * np.maximum(mx, 1))


def raster_ids(uv, idx, size):
    """Per texel the triangle it lies in (index + 1; 0 where the atlas is empty). UV v is the image row, as the pack reads it."""
    im = Image.new('I', (size, size), 0); dr = ImageDraw.Draw(im)
    for t in range(len(idx)):
        q = uv[idx[t]] * size - 0.5
        dr.polygon([tuple(p) for p in q.tolist()], fill=t + 1)
    return np.asarray(im).astype(np.int64)


def texel_points(P, N, uv, idx, ids, size):
    """The 3D point and unit normal of every covered texel's centre, from its triangle's barycentrics."""
    yy, xx = np.nonzero(ids); tri = ids[yy, xx] - 1
    c = (np.stack([xx, yy], 1) + 0.5) / size
    a, b, d = uv[idx[tri, 0]], uv[idx[tri, 1]], uv[idx[tri, 2]]
    v0, v1, v2 = b - a, d - a, c - a
    den = v0[:, 0] * v1[:, 1] - v1[:, 0] * v0[:, 1]; den = np.where(np.abs(den) < 1e-12, 1e-12, den)
    w1 = (v2[:, 0] * v1[:, 1] - v1[:, 0] * v2[:, 1]) / den; w2 = (v0[:, 0] * v2[:, 1] - v2[:, 0] * v0[:, 1]) / den
    w1, w2 = np.clip(w1, 0, 1), np.clip(w2, 0, 1); s = np.maximum(w1 + w2, 1.0); w1, w2 = w1 / s, w2 / s; w0 = 1 - w1 - w2
    pt = w0[:, None] * P[idx[tri, 0]] + w1[:, None] * P[idx[tri, 1]] + w2[:, None] * P[idx[tri, 2]]
    nr = w0[:, None] * N[idx[tri, 0]] + w1[:, None] * N[idx[tri, 1]] + w2[:, None] * N[idx[tri, 2]]
    return yy, xx, tri, pt, nr / np.maximum(np.linalg.norm(nr, axis=1, keepdims=True), 1e-12)


def visible(scn, cam, u, w, pt, cand):
    O, D = cam.rays(u[cand], w[cand]); th = CL.cast(scn, O, D)['t_hit'] - CL.FAR
    return cand[np.abs(th + pt[cand] @ cam.t) < VIS_MM]


def vote_texels(scn, cams, masks, pt, nr, second_pass=True, visibility=None):
    """The votes: (num per class, den, texels seen per view, unmarked votes added). Each view that sees a texel square votes its key colour's weight
    clip((cos - MIN_GRAZE) / 0.3, 0, 1); a texel is visible to a view when a ray from it hits the body within VIS_MM of the texel.
    second_pass=False is the first pass alone (selftest.py holds that it spills). cams {view: Cam}; masks {view: {class: (H, W) float}} in the mesh views' frames; pt, nr the texels' points and unit normals."""
    n = len(pt); num = {c: np.zeros(n) for c in CLASSES}; den = np.zeros(n); seen, left_out = {}, {}; best = {c: np.zeros(n) for c in CLASSES}
    for v, cam in cams.items():
        H, W = masks[v]['glass'].shape; u, w = cam.proj(pt)
        wt = np.clip((nr @ cam.t - MIN_GRAZE) / 0.3, 0, 1)
        inside = (u > 1) & (u < W - 2) & (w > 1) & (w < H - 2)
        vals = {c: np.zeros(n) for c in CLASSES}
        for c in CLASSES: vals[c][inside] = ndi.map_coordinates(masks[v][c], [w[inside], u[inside]], order=1, mode='constant')
        # rays go only to texels near a key colour (12 px); the rest are left for the second pass below, which only the texels that win a class need
        reach = np.zeros((H, W), bool)
        for c in CLASSES: reach |= masks[v][c] > 0.01
        reach = ndi.binary_dilation(reach, iterations=12)
        cand = np.where(inside & (wt > 0) & reach[np.clip(w.astype(int), 0, H - 1), np.clip(u.astype(int), 0, W - 1)])[0]
        if visibility is None:
            cand = visible(scn, cam, u, w, pt, cand)
        else:
            # The gates reproject all square-on texels, including paint, independently
            # of this vote. Query their visibility against this same source BVH once.
            ray = np.where(inside & (wt > 0))[0]
            seen_ray = np.zeros(n, bool)
            seen_ray[visible(scn, cam, u, w, pt, ray)] = True
            visibility[v] = seen_ray
            cand = cand[seen_ray[cand]]
        for c in CLASSES:
            num[c][cand] += wt[cand] * vals[c][cand]; best[c][cand] = np.maximum(best[c][cand], wt[cand] * (vals[c][cand] > 0.5))
        den[cand] += wt[cand]
        seen[v] = int(len(cand)); left_out[v] = (cam, u, w, wt, inside & (wt > 0), cand)
    # Second pass (#1002, the tail-lamp spill): a view that sees a texel but marks nothing within reach of it was left out above, so a texel the
    # rear view sees square and calls paint could still win a lamp from a side view's sliver of weight (the patrol's deck and spoiler took the
    # tail lamp from the side views' wrap-around lamp ends: 1800 px a side over the rear lamps). A texel that wins a class takes the vote of a
    # view that was left out (value 0, its weight) when that view sees it more squarely than every view that marked the class: the squarest
    # view has to agree. A view that sees it more obliquely does not veto (a head lamp the front key marks and the side key leaves paint at 45 deg
    # stays a lamp), and the vote is taken again.
    cls = np.argmax(np.stack([num[c] for c in CLASSES]), 0); wbest = np.stack([best[c] for c in CLASSES])[cls, np.arange(n)]
    won = np.zeros(n, bool)
    for c in CLASSES: won |= (den > 0.05) & (num[c] > 0.5 * den)
    won &= second_pass; added = 0
    for v, (cam, u, w, wt, sees, cand) in left_out.items():
        was = np.zeros(n, bool); was[cand] = True
        todo = np.where(won & sees & ~was & (wt > wbest))[0]
        if not len(todo): continue
        todo = visible(scn, cam, u, w, pt, todo) if visibility is None else todo[visibility[v][todo]]
        den[todo] += wt[todo]; added += len(todo)
    return num, den, seen, added


def clean_glass_mask(raw_bin, covered, smooth_sigma=GLASS_SMOOTH_SIGMA, ramp_gain=GLASS_RAMP_GAIN,
                     min_interior_speck=GLASS_MIN_INTERIOR_SPECK, min_border_speck=GLASS_MIN_BORDER_SPECK, max_hole=GLASS_MAX_HOLE):
    """Cleans a binary glass mask per UV chart (no cross-chart bleed) into a smooth 0..255 anti-aliased ramp centred
    at 0.5 (127.5), and Voronoi-bleeds into uncovered atlas gutters so bilinear/mipmap sampling never pulls 0 into glass."""
    H, W = covered.shape
    out = np.zeros((H, W), np.float32)
    struct8 = np.ones((3, 3), int)
    chart_id, _ = ndi.label(covered, structure=struct8)
    slices = ndi.find_objects(chart_id)
    glass_charts = np.unique(chart_id[raw_bin & covered])
    glass_charts = glass_charts[glass_charts > 0]
    pad = int(np.ceil(smooth_sigma * 3 + 4))
    for cid in glass_charts:
        sl = slices[cid - 1]
        y0 = max(0, sl[0].start - pad); y1 = min(H, sl[0].stop + pad)
        x0 = max(0, sl[1].start - pad); x1 = min(W, sl[1].stop + pad)
        sub_cov = (chart_id[y0:y1, x0:x1] == cid)
        sub_g = raw_bin[y0:y1, x0:x1] & sub_cov
        cov_px = int(sub_cov.sum()); g_px = int(sub_g.sum())
        if g_px == 0: continue
        if g_px >= 0.98 * cov_px or (cov_px < min_interior_speck and g_px >= 0.5 * cov_px):
            out[y0:y1, x0:x1][sub_cov] = 1.0
            continue
        sub_border = sub_cov & ndi.binary_dilation(~sub_cov, structure=struct8)
        _, idx = ndi.distance_transform_edt(~sub_cov, return_indices=True)
        pad_g = sub_g[idx[0], idx[1]]
        holes = ndi.binary_fill_holes(pad_g) & ~pad_g
        if holes.any():
            hl, _ = ndi.label(holes); hs = np.bincount(hl.ravel()); hs[0] = 0
            small_h = np.where((hs > 0) & (hs <= max_hole))[0]
            if len(small_h): pad_g = pad_g | np.isin(hl, small_h)
        # Balanced 1-iteration close-open removes 1-px notches and protrusions without area bias (closing alone
        # dilates into paint and drops Furia rear IoU below 0.85; note opening drops strips <= 2 px / ~14 mm,
        # narrower than a window weatherstrip). Then drop detached specks in one vectorized pass.
        pad_g = ndi.binary_opening(ndi.binary_closing(pad_g, iterations=1), iterations=1)
        sub_g2 = pad_g & sub_cov
        gl, gn = ndi.label(sub_g2)
        if gn > 0:
            gs = np.bincount(gl.ravel()); gs[0] = 0
            touches_border = np.bincount(gl[sub_border].ravel(), minlength=gn + 1) > 0
            limits = np.where(touches_border, min_border_speck, min_interior_speck)
            keep = np.where((np.arange(gn + 1) > 0) & (gs >= limits))[0]
            sub_g2 = np.isin(gl, keep)
        if not sub_g2.any(): continue
        sm = ndi.gaussian_filter(sub_g2[idx[0], idx[1]].astype(np.float32), smooth_sigma)
        # Re-check detached pieces clipped to this chart's covered texels after smoothing
        sub_clean = (sm > 0.5) & sub_cov
        gl2, gn2 = ndi.label(sub_clean)
        if gn2 > 0:
            gs2 = np.bincount(gl2.ravel()); gs2[0] = 0
            touches_border2 = np.bincount(gl2[sub_border].ravel(), minlength=gn2 + 1) > 0
            limits2 = np.where(touches_border2, min_border_speck, min_interior_speck)
            drop = np.where((np.arange(gn2 + 1) > 0) & (gs2 < limits2))[0]
            if len(drop):
                kept = sub_clean & ~np.isin(gl2, drop)
                if not kept.any(): continue
                sm = ndi.gaussian_filter(kept[idx[0], idx[1]].astype(np.float32), smooth_sigma)
        ramp = np.clip(0.5 + (sm - 0.5) * ramp_gain, 0.0, 1.0)
        out[y0:y1, x0:x1][sub_cov] = ramp[sub_cov]
    if covered.any() and not covered.all():
        near = ndi.distance_transform_edt(~covered, return_distances=False, return_indices=True)
        out[~covered] = out[near[0][~covered], near[1][~covered]]
        # A one-texel gutter can be equally close to a glass chart
        # and a paint chart. Nearest-neighbour tie breaking depends on atlas
        # orientation. Share that sample equally so neither chart gets a
        # full-strength stripe of its neighbour. Leave covered texels alone.
        glass = (out > .5) & covered
        paint = ~glass & covered
        shared = ~covered & ndi.binary_dilation(glass) & ndi.binary_dilation(paint)
        out[shared] = .5
    return np.clip(np.round(out * 255.0), 0, 255).astype(np.uint8)


def build_mask_rgba(num, den, yy, xx, size, has_panes=False, sockets=False):
    """Packs per-texel votes into the RGBA8 mask atlas (R glass, G head, B tail, A reflector).
    On two-mesh cars (`has_panes=True`), glass is drawn by `pane_*` parts so R stays 0 on `outside`."""
    rgba = np.zeros((size, size, 4), np.uint8)
    covered = np.zeros((size, size), bool); covered[yy, xx] = True
    on = den > 0.05
    for k, c in enumerate(CLASSES):
        if c == 'glass' and has_panes: continue
        if sockets and c in ('head', 'tail'):
            continue  # optics.illumination owns both channels on this route
        m = np.zeros((size, size), bool); m[yy[on], xx[on]] = (num[c][on] / den[on]) > 0.5
        if c == 'glass':
            rgba[..., k] = clean_glass_mask(m, covered)
        else:
            m = ndi.binary_dilation(ndi.binary_fill_holes(ndi.binary_closing(m, iterations=2)), iterations=DILATE)   # close the gaps a rough lamp surface leaves, then the filter margin
            rgba[..., k] = m.astype(np.uint8) * 255
    return rgba


def register(body, key_dir, mesh_dir, ortho_meta=None, snap=None):
    """snap: None, 'auto' (SAM 3.1 when it can run, else the CPU edge snap) or 'cpu'."""
    cams, rep, masks, fits = {}, {}, {}, {}
    ortho, images = None, {}
    meta = ortho_meta or f'{mesh_dir}/ortho_meta.json'
    if ortho_meta or os.path.exists(meta):
        import render_views
        ortho = render_views.cameras_for(meta, body, mesh_dir)
    for v in CL.VIEWS:
        k8 = np.asarray(Image.open(f'{key_dir}/{v}.png').convert('RGB')); mv = CL.load_rgb(f'{mesh_dir}/{v}.png'); H, W = mv.shape[:2]
        if ortho and abs(k8.shape[1] / k8.shape[0] - W / H) > 0.01 * W / H:
            raise SystemExit(f'{key_dir}/{v}.png is {k8.shape[1]} x {k8.shape[0]}, not the shape of its {W} x {H} orthographic render')
        cam, reg = (ortho[v], 0.0) if ortho else CL.register_view(body, v, mv); cams[v] = cam
        kr = np.asarray(Image.fromarray(k8).resize((W, H), Image.Resampling.LANCZOS)).astype(np.float32) / 255.0
        # the key view's own scale and shift onto the mesh view
        q, fit = render_views.key_fit(mv, kr) if ortho else CL.fit_frame(mv, kr)
        fits[v] = np.r_[reg, q]
        masks[v] = {}
        for c in CLASSES:
            m = np.asarray(Image.fromarray(key_mask(k8, KEYS[c]).astype(np.float32), 'F').resize((W, H), Image.Resampling.BILINEAR))
            masks[v][c] = ndi.gaussian_filter(CL.warp_frame(q, m, (H, W)), 0.7)
        if snap: images[v] = mv
        rep[v] = dict(mesh_reg_mm=reg, key_fit=fit, key_px={c: int((masks[v][c] > 0.5).sum()) for c in CLASSES})
    if ortho: rep['projection'] = 'orthographic'
    if snap:
        import sam_snap
        masks, rep['sam_snap'] = sam_snap.snap(masks, images, {v: cams[v].mm_per_px() for v in cams}, cpu_fallback=snap == 'cpu')
    return cams, rep, masks, fits


def options(args):
    """Takes the opt-in flags out, leaving the positional arguments the graph passes. Returns (args, register's keywords)."""
    args, opt = list(args), {}
    if '--ortho-meta' in args:
        i = args.index('--ortho-meta'); opt['ortho_meta'] = args[i + 1]; del args[i:i + 2]
    if '--sam-snap' in args: opt['snap'] = 'cpu' if '--cpu-fallback' in args else 'auto'
    elif '--cpu-fallback' in args: raise SystemExit('lampmask: --cpu-fallback only means something with --sam-snap')
    return [a for a in args if a not in ('--sam-snap', '--cpu-fallback')], opt


def paint_texels(body_path, car_path, key_dir, mesh_dir, size=SIZE, cache=None, sockets=False, body=None, registered=None):
    """Returns (rgba uint8 (size, size, 4), report dict, per-texel covered-triangle ids, outside part in mesh mm)."""
    t0 = time.time(); mm = float(os.environ['CAR_MM'])
    if body is None: body = CL.Body(CL.read_glb(body_path)[0], mm, geometry_only=True)
    parts = CL.read_glb(car_path)
    out = [p for p in parts if p['name'] == 'outside'][0]
    has_panes = any(p['name'].startswith('pane_') for p in parts)
    P = (out['pos'] - body.c0) * body.MM; N = out['nrm'] / np.maximum(np.linalg.norm(out['nrm'], axis=1, keepdims=True), 1e-12)
    ids = raster_ids(out['uv'], out['idx'], size)
    yy, xx, tri, pt, nr = texel_points(P, N, out['uv'], out['idx'], ids, size)
    cams, rep, masks, fits = registered or register(body, key_dir, mesh_dir)
    visibility = {} if cache else None
    num, den, seen, extra = vote_texels(body.scn, cams, masks, pt, nr, visibility=visibility)
    if cache:
        geometry = {}
        if sockets:
            import optics
            sample = optics.samples(pt, nr, cams, masks, visibility, num, den)
            positions = optics.recess(P, N, out['idx'], sample)
            pos = (positions / body.MM + body.c0).astype(np.float32).astype(np.float64)
            depth = np.linalg.norm((pos - out['pos']) * body.MM, axis=1)
            moved = depth > .001
            rep['sockets'] = dict(points=len(sample), vertices=int(moved.sum()), depth_mm=round(float(depth.max()), 3))
            geometry.update(before=projection.shell_id(out, size), positions=pos, lens=sample)
            out['pos'] = pos
            # Visibility must describe the final surface. Recast the small
            # subset of samples whose supporting triangles have moved.
            affected = moved[out['idx']].any(1)[tri]
            if affected.any():
                placed = texel_points((pos - body.c0)*body.MM, N, out['uv'], out['idx'], ids, size)[3]
                for v, cam in cams.items():
                    u, w = cam.proj(placed)
                    H, W = masks[v]['glass'].shape
                    ray = np.flatnonzero(affected & (nr @ cam.t > MIN_GRAZE) &
                                         (u > 1) & (u < W-2) & (w > 1) & (w < H-2))
                    visibility[v][affected] = False
                    if ray.size:
                        visibility[v][visible(body.scn, cam, u, w, placed, ray)] = True
        projection.save(cache, body_path, body, out, size, mesh_dir, key_dir, ids, cams, fits, visibility, **geometry)
    for v in cams: rep[v]['texels_seen'] = seen[v]
    rep['unmarked_votes_added'] = extra
    rep['has_panes'] = has_panes
    rgba = build_mask_rgba(num, den, yy, xx, size, has_panes=has_panes, sockets=cache and sockets)
    if cache and sockets:
        optics.illumination(rgba, yy, xx, pt, sample, num, den)
    rep['s'] = round(time.time() - t0, 1)
    return rgba, rep, ids, out, body


def main(args, body=None, registered=None):
    args, opt = options(args)
    body_p, car_p, key_dir, mesh_dir, glb_out, png_out, json_out = args[:7]
    dbg = args[7] if len(args) > 7 else None
    # --project writes a projection cache in place of the GLB. The graph attaches
    # this PNG to the normal bake once both parallel branches have completed.
    cache = glb_out if args[8:9] == ['--project'] else None
    if opt:
        if body is None: body = CL.Body(CL.read_glb(body_p)[0], float(os.environ['CAR_MM']), geometry_only=True)
        registered = register(body, key_dir, mesh_dir, **opt)
    rgba, rep, ids, out, body = paint_texels(body_p, car_p, key_dir, mesh_dir, cache=cache, sockets=args[9:] == ['uncut'],
                                                   body=body, registered=registered)
    buf = io.BytesIO(); Image.fromarray(rgba, 'RGBA').save(buf, 'PNG'); png = buf.getvalue()
    open(png_out, 'wb').write(png)
    if not cache: attach_mask(car_p, glb_out, png)
    rep['areas_cm2'] = lampgate.measure_areas(out['pos'], out['uv'], out['idx'], rgba); rep['texels'] = {c: int(((rgba[..., k] > 127) & ((k != 0) | (ids > 0))).sum()) for k, c in enumerate(CLASSES)}
    json.dump(rep, open(json_out, 'w'), indent=1); print(json.dumps(rep))
    if dbg:
        t = np.zeros((SIZE, SIZE, 3), np.uint8); t[ids > 0] = 60
        for k, col in enumerate([(255, 0, 255), (0, 255, 0), (60, 60, 255), (255, 255, 0)]): t[(rgba[..., k] > 127) & ((k != 0) | (ids > 0))] = col
        Image.fromarray(t).save(dbg)


if __name__ == '__main__': main(sys.argv[1:])
