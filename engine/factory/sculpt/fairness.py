"""Measure local departures from a smoothly turning normal field in world space."""
import math

import bmesh
import numpy as np
from mathutils import Vector
from mathutils.bvhtree import BVHTree

import geometry


def _oscillates(center, direction, tree, radius, rms):
    # Follow the strongest residual direction. Sample at physical intervals
    # so a dense strip doesn't get more votes than a sparse one.
    normal = center.normal
    step = radius / 4
    # Stop both sides at the first gap. A truncated section must not
    # bias the end-to-end trend towards one side of the center.
    origin = center.co + normal*radius
    left, right = [], []
    for i in range(1, 25):
        offset = direction*(step*i)
        a = tree.ray_cast(origin-offset, -normal, 2*radius)[0]
        b = tree.ray_cast(origin+offset, -normal, 2*radius)[0]
        if a is None or b is None:
            break
        left.append((a-center.co).dot(normal))
        right.append((b-center.co).dot(normal))
    span = len(left)
    if span < 4:
        return False
    heights = [*reversed(left), 0., *right]
    # Compare tilts over two intervals. One smooth S transition only turns
    # once. A wave must turn back again by a measurable amount.
    tilt = [math.atan((b-a)/(2*step)) for a, b in zip(heights, heights[2:])]
    # Remove the underlying constant curvature. A monotonic raised
    # shoulder has just one lobe in the remaining tilt. Look for a
    # substantial excursion to each side of the end-to-end trend.
    delta = np.asarray(tilt) - np.linspace(tilt[0], tilt[-1], len(tilt))
    tolerance = math.radians(max(.1, rms/2))
    if min(delta.max(), -delta.min()) < max(tolerance, .25*np.abs(delta).max()):
        return False
    # At the foot of a shoulder on a curved panel, one side can be
    # entirely explained by the background curvature.
    for side in (tilt[:span], tilt[span-1:]):
        baseline = np.linspace(side[0], side[-1], len(side))
        if np.abs(side - baseline).max() < tolerance:
            return False
    previous, trend, peak = tilt[0], 0, 1
    turns = []
    for i, angle in enumerate(tilt[1:], 2):
        if abs(angle - previous) >= tolerance:
            change = 1 if angle > previous else -1
            if trend and trend != change:
                turns.append(peak)
            trend = change
            previous, peak = angle, i
        elif (angle-previous)*trend > 0:
            previous, peak = angle, i
    # Require a crest and trough, with a quarter wavelength of context
    # beyond each. At least one turn must lie inside the RMS window.
    for i, j in zip(turns, turns[1:]):
        if min(i-1, len(tilt)-j) < (j-i)/2:
            continue
        if delta[i-1]*delta[j-1] < 0 and min(abs(i-span), abs(j-span)) <= 4:
            return True
    return False


def _patch(center, neighbors, radius, measured, tree, crease):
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
    measured.update(patch)
    residual = slopes - design @ fit
    rms = math.degrees(math.sqrt(float((residual ** 2).sum()) / len(patch)))
    _, vectors = np.linalg.eigh(residual.T @ residual)
    axis = vectors[:, -1]
    # A roundover can turn as far as a crease over several small edges.
    # Use the same angular cutoff for the whole patch in this direction.
    spread = np.ptp(np.arcsin(np.clip(slopes @ axis, -1., 1.)))
    reversal = bool(spread < crease and _oscillates(center, Vector(axes @ axis), tree, radius, rms))
    return dict(location_m=list(center.co), vertices=len(patch), normal_residual_deg=rms,
                turn_deg=math.degrees(spread), reversal=reversal, ripple_deg=rms if reversal else 0.)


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
        patches, measured = [], set()
        # Cast only against the connected sheet containing the center.
        # A second skin behind a door must not fill a gap in the section.
        for seed in bm.verts:
            if seed not in interior or seed.tag:
                continue
            sheet = [seed]
            seed.tag = True
            for v in sheet:
                for other in neighbors[v]:
                    if not other.tag:
                        other.tag = True
                        sheet.append(other)
            ids = {v: i for i, v in enumerate(sheet)}
            faces = [tuple(ids[w] for w in f.verts) for v in sheet for f in v.link_faces
                     if f.verts[0] == v and all(w in ids for w in f.verts)]
            if not faces:
                continue
            tree = BVHTree.FromPolygons([v.co for v in sheet], faces)
            covered = set()
            for v in sheet:
                # Thin the centers on dense meshes, retaining overlapping windows.
                cell = tuple(math.floor(x * 3 / radius) for x in v.co)
                if cell not in covered and (result := _patch(v, neighbors, radius, measured, tree, crease)):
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
