"""Measure local departures from a smoothly turning normal field in world space."""
import math

import bmesh
import numpy as np

import geometry


def _patch(center, neighbors, radius):
    # Stay on this sheet. A spatial search alone jumps panel gaps and folds.
    seen = {center}
    patch = [center]
    for v in patch:
        for other in neighbors[v]:
            if other not in seen and (other.co - center.co).length <= radius:
                seen.add(other)
                patch.append(other)
    if len(patch) < 6:
        return None
    # In the tangent plane a constant curvature field turns normals linearly
    # to first order. Remove that trend, including cross curvature.
    tangent = center.normal.orthogonal().normalized()
    axes = np.array([tangent, center.normal.cross(tangent)]).T
    xy = (np.array([v.co for v in patch]) - np.array(center.co)) @ axes
    slopes = np.array([v.normal for v in patch]) @ axes
    design = np.column_stack((xy, np.ones(len(patch))))
    fit, _, rank, _ = np.linalg.lstsq(design, slopes, rcond=None)
    if rank < 3:
        return None
    residual = slopes - design @ fit
    rms = math.degrees(math.sqrt(float((residual ** 2).sum()) / len(patch)))
    return dict(location_m=list(center.co), vertices=len(patch), ripple_deg=rms)


def _panel(obj, radius, crease, limit, issues):
    bm = bmesh.new()
    try:
        bm.from_mesh(obj.data)
        bm.transform(obj.matrix_world)
        bm.normal_update()
        interior = {v for v in bm.verts if v.is_manifold and v.normal.length_squared and
                    all(e.is_contiguous and e.smooth and e.calc_face_angle() < crease for e in v.link_edges)}
        neighbors = {v: [e.other_vert(v) for e in v.link_edges if e.other_vert(v) in interior]
                     for v in interior}
        patches, covered = [], set()
        for v in bm.verts:
            if v not in interior:
                continue
            # Thin the centers on dense meshes, retaining overlapping windows.
            cell = tuple(math.floor(x * 3 / radius) for x in v.co)
            if cell not in covered and (result := _patch(v, neighbors, radius)):
                patches.append(result)
                covered.add(cell)
    finally:
        bm.free()
    patches.sort(key=lambda p: -p["ripple_deg"])
    if not patches:
        issues.append(f"{obj.name} has no measurable smooth interior at radius {radius:g} m")
        return dict(patches=0, worst=[])
    bad = sum(p["ripple_deg"] > limit for p in patches)
    peak = patches[0]
    if bad:
        issues.append(f"{obj.name} has {bad} wavy patches, peak {peak['ripple_deg']:.3g}° "
                      f"at XYZ {peak['location_m']} m")
    return dict(patches=len(patches), above_limit=bad, worst=patches[:10],
                rms_deg=math.sqrt(sum(p["ripple_deg"] ** 2 for p in patches) / len(patches)))


def run(config, out):
    if config.keys() - {"objects", "radius_m", "crease_deg", "limit_deg"}:
        raise ValueError("Unknown fairness option")
    objects, _, _ = geometry._selection({"objects": config.get("objects")})
    radius = config.get("radius_m", .06)
    crease = config.get("crease_deg", 25)
    limit = config.get("limit_deg", .65)
    if not all(type(x) in (int, float) and math.isfinite(x) and x > 0
               for x in (radius, crease, limit)) or crease > 180:
        raise ValueError("Expected positive radius and angles with crease_deg <= 180")
    issues = []
    stats = {name: _panel(obj, radius, math.radians(crease), limit, issues)
             for name, obj in objects.items()}
    return dict(issues=issues, objects=stats)
