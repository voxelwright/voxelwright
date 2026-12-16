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
    path = doorline.follow(evidence, best, 25)
    good = evidence[np.arange(len(x)), path] > 10
    for _ in range(3):
        if good.mean() < .58:
            return None
        line = np.polyval(np.polyfit(x[good], z[path[good]], 3), x)
        good &= abs(z[path]-line) < 15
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


def png(array):
    buf = io.BytesIO()
    Image.fromarray(array).save(buf, 'PNG', compress_level=2)
    return buf.getvalue()


def finish(colour, mask, pos, tri, uv, frame, profile, projection):
    h, w = colour.shape[:2]
    points = frame.to(pos)
    bonnet = hood(points, tri, uv, colour)
    with np.load(projection, allow_pickle=False) as d:
        lens, origin, scale = d['lens'], d['origin'], float(d['scale'])
        if not np.array_equal(d['positions'], pos):
            raise ValueError('socket positions do not match the car')
        ids = d['ids']
    # Conservative coarse selection. Evaluate the actual pixel centres on
    # the full-resolution mesh, including the other side of every UV cut.
    centre = points[tri].mean(1)
    span = np.linalg.norm(points[tri]-centre[:, None], axis=2).max(1)
    take = ((abs(centre[:, 2])+span > profile['halfWidth']*.70) &
            (centre[:, 1]-span < profile['belt']*1.12))
    take |= (paths(centre, profile, bonnet) < span + 40)
    band = np.maximum(mask[..., 1], mask[..., 2]) > 30
    roi = ndimage.maximum_filter(band, 17) | ((ids > 0) & take[ids-1])
    y, x = np.nonzero(ndimage.zoom(roi, (h / len(roi), w / roi.shape[1]), order=0, grid_mode=True, mode='nearest'))
    layout = CL.scene_of(np.c_[uv, np.zeros(len(uv))], tri)
    hit = CL.cast(layout, np.c_[(x+.5)/w, (y+.5)/h, np.ones(len(x))], [0, 0, -1])
    ok = np.isfinite(hit['t_hit'])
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
    # A 4 mm joint, prefiltered to the albedo footprint. The signed lamp
    # field is continuous even where a lens is split over many UV islands.
    weight = np.exp(-.5*(seam / 2.2)**2) * paint
    rgb *= (1-.56*weight[:, None])
    optic = ndimage.maximum_filter(band, 13)[my, mx] & keep
    dist = field(lens, (p[optic]-origin)*scale)
    # Let the recessed mesh supply the rim. A second dark line drawn
    # along an imperfect key-view boundary would scratch the bumper.
    glass = ramp((dist+1)/6)
    q = rgb[optic]
    # Restore the dark projector and bright lens while preserving hue.
    q += glass[:, None] * .68 * (q-132)
    rgb[optic] = q
    out = colour[:, :, :3].copy()
    out[y, x] = np.clip(rgb+.5, 0, 255).astype(np.uint8)
    mat = material(out, mode)
    measured = dict(hood_samples=0 if bonnet is None else len(bonnet[0]), seam_texels=int((weight > .5).sum()),
                    paint_share=round(float(np.mean(mat[..., 0] > 127)), 3))
    return png(out), png(mat), measured
