"""Finish uncut paint in surface coordinates, never in chart borders.

The atlas has no notion of which sides of an island actually touch. Sample
the colour map's own footprint on the 3D shell. Only strengthen joints
supported by the photograph or the independently fitted front door.
"""
import io
import numpy as np
from PIL import Image
from scipy import ndimage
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


def material(colour, mode):
    """Classify the actual albedo, including the padding copied across UVs.

    The paint fallback on a GLB with no material texture recolours the whole
    body, including black plastic, wipers and bright metal. For a saturated
    finish the side panels give a reliable hue even in baked shadow. A neutral
    finish has no hue, so protect very dark and highly chromatic trim.
    """
    # This map carries broad material regions, not the sharp lens edges.
    # 448 square costs 1.07 MB including mip levels.
    rgb = np.asarray(Image.fromarray(colour).resize((448, 448), Image.Resampling.BOX), np.float32)
    lo, hi = rgb.min(2), rgb.max(2)
    chroma = hi - lo
    if mode is not None:
        hue = (rgb - lo[..., None]) / np.maximum(chroma[..., None], 1)
        distance = abs(hue - mode).max(2)
        paint = ramp((chroma - 10)/22) * ramp((.38-distance)/.19)
    else:
        paint = ramp((hi-24)/36) * ramp((.58 - chroma / hi.clip(1))/.3)
    # Matte dark trim, silver metal and the original clearcoated body.
    metal = (1-paint) * ramp((lo-95)/85) * ramp((45-chroma)/30)
    trim = 1 - paint - metal
    result = np.stack([paint, .35*paint + .63*trim + .25*metal, .8*metal, paint + .12*trim + .3*metal], -1)
    return np.clip(result * 255 + .5, 0, 255).astype(np.uint8)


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
    bonnet = hood(points, tri, uv, colour)
    with np.load(projection, allow_pickle=False) as d:
        lens, origin, scale = d['lens'], d['origin'], float(d['scale'])
        if not np.array_equal(d['positions'], pos):
            raise ValueError('socket positions do not match the car')
        ids = d['ids']
        camera = CL.Cam('front', d['front_camera'])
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
    y, x = np.nonzero(ndimage.zoom(roi, (h / len(roi), w / roi.shape[1]), order=0, grid_mode=True, mode='nearest'))
    layout = CL.scene_of(np.c_[uv, np.zeros(len(uv))], tri)
    hit = CL.cast(layout, np.c_[(x+.5)/w, (y+.5)/h, np.ones(len(x))], [0, 0, -1])
    ok = np.isfinite(hit['t_hit'])
    empty = np.zeros((h, w), bool)
    empty[y[~ok], x[~ok]] = True
    y, x = y[ok], x[ok]
    bw = hit['primitive_uvs'][ok]
    f = tri[hit['primitive_ids'][ok]]
    p = np.einsum('ij,ijk->ik', np.c_[1-bw.sum(1), bw], pos[f])
    xyz = frame.to(p)
    mx, my = x*mask.shape[1]//w, y*mask.shape[0]//h
    keep = mask[my, mx, 0] < 40
    rgb = colour[y, x, :3].astype(np.float32)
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
    out = colour[:, :, :3].copy()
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
    iy, ix = ndimage.distance_transform_edt(empty, return_distances=False, return_indices=True)
    near = iy[empty], ix[empty]
    out[empty] = out[near]
    aperture[empty] = aperture[near]
    mat = material(out, mode)
    a = np.asarray(Image.fromarray(aperture).resize(mat.shape[1::-1], Image.Resampling.BOX))
    mat = np.rint(mat + a[..., None]*(np.array([0, 198, 245, 0]) - mat)).astype(np.uint8)
    measured = dict(hood_samples=0 if bonnet is None else len(bonnet[0]), seam_texels=int((weight > .5).sum()),
                    paint_share=round(float(np.mean(mat[..., 0] > 127)), 3), grilles=grilles)
    return png(out), png(mat), measured
