"""Measure local departures from a smoothly turning normal field in world space."""
import math

import bmesh
import numpy as np

import geometry


def _patch(center, neighbors, radius, measured):
    # Stay on this sheet. A spatial search alone jumps panel gaps and folds.
    seen = {center}
    region = [center]
    for v in region:
        for other in neighbors[v]:
            if other not in seen and (other.co - center.co).length <= radius * 1.5:
                seen.add(other)
                region.append(other)
    patch = [v for v in region if (v.co - center.co).length <= radius]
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
    measured.update(patch)
    # A shoulder or a character line can turn steeply, but keeps turning
    # the same way. Compare signed normal changes along similarly directed
    # edges (modulo pi) to avoid combining the two axes of a saddle.
    # Include adjacent extrema just outside the RMS window. The maximum
    # normal residual can lie halfway between those extrema.
    points = np.array([v.co for v in region])
    normals = np.array([v.normal for v in region])
    indices = {v: i for i, v in enumerate(region)}
    i, j = np.array([(i, indices[w]) for i, v in enumerate(region)
                     for w in neighbors[v] if w in indices and i < indices[w]]).T
    dx = points[j] - points[i]
    length2 = (dx * dx).sum(axis=1)
    bend = ((normals[j] - normals[i]) * dx).sum(axis=1) / np.maximum(length2, 1e-14)
    dx = dx @ axes
    bins = np.rint(np.arctan2(dx[:, 1], dx[:, 0]) * 12 / math.pi).astype(int) % 12
    # Ignore small normal noise below 0.08 radians per metre.
    positive = np.bincount(bins[bend > .08], minlength=12)
    negative = np.bincount(bins[bend < -.08], minlength=12)
    reversal = bool(((positive >= 2) & (negative >= 2)).any())
    residual = slopes - design @ fit
    rms = math.degrees(math.sqrt(float((residual ** 2).sum()) / len(patch)))
    return dict(location_m=list(center.co), vertices=len(patch), normal_residual_deg=rms,
                reversal=reversal, ripple_deg=rms if reversal else 0.)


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
        patches, covered, measured = [], set(), set()
        for v in bm.verts:
            if v not in interior:
                continue
            # Thin the centers on dense meshes, retaining overlapping windows.
            cell = tuple(math.floor(x * 3 / radius) for x in v.co)
            if cell not in covered and (result := _patch(v, neighbors, radius, measured)):
                patches.append(result)
                covered.add(cell)
        total = sampled = 0.
        for face in bm.faces:
            area = face.calc_area()
            total += area
            sampled += area * sum(v in measured for v in face.verts) / len(face.verts)
        coverage = sampled / total if total else 0.
        areas = dict(measured_area_m2=sampled, total_area_m2=total, coverage=coverage)
    finally:
        bm.free()
    patches.sort(key=lambda p: -p["ripple_deg"])
    if not patches:
        issues.append(f"{obj.name} has no measurable smooth interior at radius {radius:g} m")
        return dict(patches=0, worst=[], **areas)
    if coverage < .65:
        issues.append(f"{obj.name} smooth interior coverage {coverage:.1%} below 65%")
    bad = sum(p["ripple_deg"] > limit for p in patches)
    peak = patches[0]
    if bad:
        issues.append(f"{obj.name} has {bad} wavy patches, peak {peak['ripple_deg']:.3g}° "
                      f"at XYZ {peak['location_m']} m")
    return dict(**areas, patches=len(patches), above_limit=bad, worst=patches[:10],
                rms_deg=math.sqrt(sum(p["ripple_deg"] ** 2 for p in patches) / len(patches)))


def run(config, out):
    if config.keys() - {"objects", "radius_m", "crease_deg", "limit_deg"}:
        raise ValueError("Unknown fairness option")
    objects, _, _ = geometry._selection({"objects": config.get("objects")})
    radius = config.get("radius_m", .06)
    crease = config.get("crease_deg", 25)
    limit = config.get("limit_deg", .30)
    if not all(type(x) in (int, float) and math.isfinite(x) and x > 0
               for x in (radius, crease, limit)) or crease > 180:
        raise ValueError("Expected positive radius and angles with crease_deg <= 180")
    issues = []
    stats = {name: _panel(obj, radius, math.radians(crease), limit, issues)
             for name, obj in objects.items()}
    return dict(issues=issues, objects=stats)
