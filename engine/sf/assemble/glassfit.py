"""Restore the continuous curvature of glass in the baked outside map.

Paint, recesses, pillars and trim stay on the source. A masked pane is a
shallow quadratic in its own frame. Differentiate that fit, then express its
normals in the exact frame used to draw the reduced mesh. No geometry moves.
"""
import numpy as np
from scipy import ndimage
import open3d as o3d
import frames
from normalbake import unit, at3, solve_frame

DIRECTIONS = unit(np.array([[.6, .8, 0], [-.6, .8, 0], [0, .3, -1], [0, .3, 1], [0, 1, 0]]))
MIN_SUPPORT = 500


def pane(points, normals, mm, direction=None):
    """Return indices, smooth normals and their affine field, or None for an unreliable fit."""
    if len(points) < MIN_SUPPORT or not np.isfinite(points).all() or not np.isfinite(normals).all():
        return None
    origin = np.median(points, axis=0)
    q = points.astype(np.float64) - origin
    # A small fraction of stray glass-masked pixels on the opposite mirror or a spoiler
    # end-plate can sit >500 mm off the window plane and inflate the L2 SVD thickness ratio.
    # Trim gross out-of-plane outliers along the group direction before computing the plane.
    q_svd = q[::16]
    in_plane_all = None
    if direction is not None and len(q_svd) >= 32:
        dir_vec = np.asarray(direction, dtype=np.float64)
        proj_all = np.abs(q @ dir_vec) * mm < 250.0
        if int(proj_all.sum()) * 2 >= len(q):
            in_plane_all = proj_all
            q_svd = q[in_plane_all][::16]
    _, extent, axes = np.linalg.svd(q_svd, full_matrices=False)
    if extent[1] * mm < 20 * np.sqrt(len(q_svd)) or extent[2] >= .4 * extent[1]:
        return None
    if axes[-1] @ normals.mean(0) < 0:
        axes[-1] *= -1
    x, y, z = (q @ axes.T).T
    A = np.column_stack([x*x, y*y, x*y, x, y, np.ones(len(x))])
    # Exclude misregistered borders and dividers. Use fixed samples, so a rebuild
    # of an unchanged mesh has the same fit regardless of the worker count.
    base_idx = np.flatnonzero(in_plane_all) if in_plane_all is not None else np.arange(len(q))
    sample = use = base_idx[::8]
    for _ in range(4):
        co, _, rank, _ = np.linalg.lstsq(A[use], z[use], rcond=None)
        if rank < 6:
            return None
        residual = abs(A[sample] @ co - z[sample]) * mm
        use = sample[residual < max(3.5, np.median(residual) * 3)]
        if len(use) * 2 < len(sample):
            return None
    a, b, c, d, e, _ = co
    smooth = unit(np.column_stack([-(2*a*x + c*y + d), -(2*b*y + c*x + e), np.ones(len(x))]) @ axes)
    residual = abs(A @ co - z) * mm
    cosine = np.einsum('ij,ij->i', smooth, normals)
    # A group of unrelated small windows may face one way but share no curvature.
    if np.median(residual) > 4 or np.median(cosine) < np.cos(np.deg2rad(6)):
        return None
    change = (cosine > np.cos(np.deg2rad(22))) & (residual < 17)
    # The transparent game pass uses vertex normals instead of the paint
    # texture. The gradient is affine, so the packer can evaluate it at any
    # new vertex introduced by reduction, a window boundary or a door cut.
    derivative = axes.T @ np.array([[-2*a, -c, 0], [-c, -2*b, 0], [0, 0, 0]]) @ axes
    field = dict(origin=origin.tolist(), normal=(np.array([-d, -e, 1]) @ axes).tolist(),
                 slope=derivative.ravel().tolist())
    return np.flatnonzero(change), smooth[change].astype(np.float32), field


def fit(mesh, glass, tex, length_mm, surfaces):
    """Update only covered glass texels in the uint16 tangent-space map."""
    h, w = tex.shape[:2]
    y, x = np.nonzero(ndimage.zoom(glass, (h / glass.shape[0], w / glass.shape[1]),
                                  order=0, grid_mode=True, mode='nearest') > 127)
    if len(x) < MIN_SUPPORT:
        return 0
    pos, uv, idx = mesh['pos'], mesh['uv'], mesh['idx']
    mm = length_mm / float(np.ptp(pos[:, 0]))
    scene = o3d.t.geometry.RaycastingScene()
    tensor = o3d.core.Tensor
    scene.add_triangles(tensor(np.c_[uv, np.zeros(len(uv))].astype(np.float32)), tensor(idx.astype(np.uint32)))
    rays = np.zeros((len(x), 6), np.float32)
    rays[:, 0], rays[:, 1], rays[:, 2], rays[:, 5] = (x+.5)/w, (y+.5)/h, 1, -1
    hits = scene.cast_rays(tensor(rays))
    ids = hits['primitive_ids'].numpy()
    ok = ids != scene.INVALID_ID
    y, x, faces = y[ok], x[ok], ids[ok]
    bb = hits['primitive_uvs'].numpy()[ok]
    weights = np.c_[1 - bb[:, 0] - bb[:, 1], bb]

    def at(v):
        return at3(v[idx].astype(np.float32), faces, weights)

    P, N = at(pos), at(mesh['nrm'])
    t, b = frames.vertex_frames(pos, mesh['nrm'], uv, idx)
    T, B = at(t), at(b)
    M = tex[y, x].astype(np.float32) / 32767.5 - 1
    high = unit(M[:, :1]*T + M[:, 1:2]*B + M[:, 2:]*N)
    facing = N @ DIRECTIONS.T
    raw_label = facing.argmax(1)
    # On +x-nose cars, forward-pitched windshields (nx > 0.18) whose upper rim curves toward the
    # roof can cross the 18.4 deg bisector into the flat sunroof bucket (direction 4, [0, 1, 0]),
    # leaving a sharp reflection step across the windshield. Try merging those forward-pitched
    # texels into direction 0, and fall back to raw_label if the merged group fails pane() (for
    # example when a separate forward-pitched domed roof sits behind the header).
    merged_facing = facing.copy()
    merged_facing[(N[:, 0] > 0.18) & (facing[:, 0] > .72), 4] = -1.0
    label = merged_facing.argmax(1)
    cached_front = None
    if (label != raw_label).any():
        merged_front = np.flatnonzero((label == 0) & (facing[:, 0] > .72))
        cached_front = pane(P[merged_front], high[merged_front], mm, direction=DIRECTIONS[0])
        if cached_front is None:
            label = raw_label
    updated = 0
    for i in range(len(DIRECTIONS)):
        group = np.flatnonzero((label == i) & (facing[:, i] > .72))
        target = cached_front if (i == 0 and cached_front is not None) else pane(P[group], high[group], mm, direction=DIRECTIONS[i])
        if target is None:
            continue
        indices, smooth, field = target
        k = group[indices]
        if not len(k):
            continue
        surfaces.append(dict(direction=DIRECTIONS[i].tolist(), **field))
        corrected = solve_frame(T[k], B[k], N[k], smooth)
        tex[y[k], x[k]] = np.round((corrected*.5 + .5) * 65535).astype(np.uint16)
        updated += len(k)
    return updated
