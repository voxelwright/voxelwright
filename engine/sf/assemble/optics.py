"""Fit shallow lamp sockets to registered photographs, in millimetres.

A chart boundary is never evidence of a lens edge. Combine the registered
front/rear and flanking views on the surface, then evaluate one field at all
copies of a geometric vertex. The original UVs and triangle order survive.
"""
import numpy as np
from scipy import ndimage as ndi
from scipy.spatial import cKDTree

DEPTH_MM = 2.4


def ramp(x):
    t = np.clip(x, 0., 1.)
    return t*t*(3 - 2*t)


def distances(image, mm):
    """Signed distance to the anti-aliased 50% contour, positive on glass."""
    # Close only single-pixel defects. Gaps between separate lamps must survive.
    inside = image >= .5
    holes, _ = ndi.label(ndi.binary_fill_holes(inside) & ~inside)
    inside |= (holes > 0) & (np.bincount(holes.ravel())[holes] == 1)
    ids, _ = ndi.label(inside)
    keep = np.bincount(ids.ravel()) * mm*mm >= 400
    keep[0] = False
    inside = keep[ids]
    if not inside.any():
        return None
    d = ndi.distance_transform_edt(inside) - ndi.distance_transform_edt(~inside)
    return ndi.gaussian_filter(d - np.sign(d)*.5, .8) * mm


def samples(points, normals, cams, masks, visible, num, den):
    """A band of signed distances around the agreed lamp regions.

    Weight near-normal views most. Ignore occluded samples and disjoint
    structures (rear spoilers, grilles, wheel arches) across the same ray.
    """
    lens = ((num['head'] + num['tail']) > .5*den) & (den > .05)
    if not lens.any():
        return np.empty((0, 4))
    close = cKDTree(points[lens]).query(points, distance_upper_bound=35)[0] < 35
    ids = np.flatnonzero(close)
    weights, signed = np.zeros(len(ids)), np.zeros(len(ids))
    for name, cam in cams.items():
        m = masks[name]
        distance = distances(np.maximum(m['head'], m['tail']), cam.mm_per_px())
        if distance is None:
            continue
        cosine = normals[ids] @ cam.t
        active = np.flatnonzero(visible[name][ids] & (cosine > .2))
        u, v = cam.proj(points[ids[active]])
        d = ndi.map_coordinates(distance, [v, u], order=1, cval=-36.)
        w = cosine[active]**2
        signed[active] += np.clip(d, -32, 32) * w
        weights[active] += w
    ok = weights > .05
    return np.c_[points[ids[ok]], signed[ok] / weights[ok]]


def field(samples, points):
    """Gaussian reconstruction in physical space. Never pull the other side of a thin sheet."""
    result = np.full(len(points), -50.)
    if len(samples) < 16:
        return result
    distance, index = cKDTree(samples[:, :3]).query(points, k=16, distance_upper_bound=19.)
    near = distance[:, 0] < 10
    w = np.exp(-.5*(distance[near]/6.)**2)
    values = np.r_[samples[:, 3], 0][index[near]]
    result[near] = (w*values).sum(1) / w.sum(1)
    return result


def illumination(rgba, yy, xx, points, samples, num, den):
    """Filter in millimetres, then pad into empty texels only. Dilating in
    atlas space leaks the lamp across unrelated islands on the bumper."""
    marked = (den > .05) & (np.maximum(num['head'], num['tail']) > .5*den)
    rgba[..., 1:3] = 0
    if not marked.any() or len(samples) < 16:
        return
    source = np.flatnonzero(marked)
    distance, nearest = cKDTree(points[source]).query(points, distance_upper_bound=12)
    at = np.flatnonzero(np.isfinite(distance))
    q = source[nearest[at]]
    channel = np.where(num['head'][q] > num['tail'][q], 1, 2)
    d = field(samples, points[at])
    # The average footprint of a mask texel is about 7 mm. Taper to
    # black outside the edge, never expand a white core onto the bumper.
    alpha = ramp((d+3.5)/7.)
    rgba[yy[at], xx[at], channel] = np.round(alpha*255).astype(np.uint8)
    # The nearest island owns each gutter. Do not let a projection that
    # ends next to a layout cut either glow across it or lose its edge.
    empty = np.ones(rgba.shape[:2], bool)
    empty[yy, xx] = False
    edge = ndi.binary_dilation(rgba[..., 1:3].max(2) > 0, iterations=3) & empty
    near = ndi.distance_transform_edt(empty, return_distances=False, return_indices=True)
    rgba[edge, 1:3] = rgba[near[0][edge], near[1][edge], 1:3]


def recess(pos, normals, triangles, sample):
    """Move all UV copies together. Bound depth, area loss and face rotation."""
    points, inverse = np.unique(pos, axis=0, return_inverse=True)
    inverse = inverse.ravel()
    n = np.zeros_like(points)
    np.add.at(n, inverse, normals)
    n /= np.maximum(np.linalg.norm(n, axis=1, keepdims=True), 1e-12)
    depth = DEPTH_MM * ramp((field(sample, points) + 1.) / 20.)
    tri = inverse[triangles]

    def area(p):
        a, b, c = p[tri].transpose(1, 0, 2)
        return np.cross(b-a, c-a)

    base = area(points)
    dot = lambda a, b: np.einsum('ij,ij->i', a, b)
    mag = dot(base, base)
    for _ in range(12):
        moved = points - depth[:, None]*n
        after = area(moved)
        along = dot(base, after)
        bad = (along < .68*mag) | (along**2 < .92*mag*dot(after, after))
        if not bad.any():
            return moved[inverse]
        depth[np.unique(tri[bad])] *= .5
    raise ValueError('Cannot recess lamps without distorting the shell')
