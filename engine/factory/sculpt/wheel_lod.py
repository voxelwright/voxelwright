"""Build a five-level wheel library from a single hub-local master. See wheel_lod.md."""
import argparse
import json
import math
from pathlib import Path
import sys
import tempfile

import bpy
import numpy as np
from mathutils.bvhtree import BVHTree

sys.path.insert(0, str(Path(__file__).resolve().parent))
from sculpt_visibility import renderable_objects

BUDGETS = (50000, 12000, 3500, 900, 120)
ROLES = {"tire", "rim", "spoke", "hub", "rotor", "caliper"}


def _load(path):
    bpy.ops.wm.read_factory_settings(use_empty=True)
    if path.suffix.lower() == ".blend":
        status = bpy.ops.wm.open_mainfile(filepath=str(path), load_ui=False, use_scripts=False)
    elif path.suffix.lower() == ".glb":
        status = bpy.ops.import_scene.gltf(filepath=str(path), import_shading='NORMALS')
    else:
        raise ValueError("Expected a .blend or .glb wheel")
    if 'FINISHED' not in status:
        raise RuntimeError(f"Cannot load {path}")
    graph = bpy.context.evaluated_depsgraph_get()
    visible = renderable_objects(bpy.context.scene)
    groups = {}
    for obj in sorted(graph.objects, key=lambda o: o.name):
        if obj.type != 'MESH' or obj.original not in visible:
            continue
        role = obj.get("wheel_role", obj.name.split(".")[0].lower())
        if role not in ROLES | {"cap"} or not obj.data.polygons:
            raise ValueError(f"Missing role or empty wheel mesh: {obj.name}")
        mesh = bpy.data.meshes.new_from_object(obj, depsgraph=graph)
        for i, slot in enumerate(obj.material_slots):
            mesh.materials[i] = slot.material.original if slot.material else None
        mesh.transform(obj.matrix_world)
        if obj.matrix_world.is_negative:
            mesh.flip_normals()
        groups.setdefault(role, []).append(mesh)
    return groups


def _points(meshes):
    return [v.co.copy() for mesh in meshes for v in mesh.vertices]


def _profile(meshes):
    points = _points(meshes)
    return (max(math.hypot(p.x, p.z) for p in points), min(p.y for p in points),
            max(p.y for p in points), -min(p.z for p in points))


def _material(mesh):
    if not mesh.materials or not mesh.materials[0]:
        raise ValueError(f"{mesh.name} needs a material")
    return mesh.materials[0]


def _color(material):
    if material.use_nodes:
        for node in material.node_tree.nodes:
            if node.type == 'BSDF_PRINCIPLED':
                return node.inputs["Base Color"].default_value[:3]
    return material.diffuse_color[:3]


def _face_metrics(meshes, radius):
    # Orthographic samples count overlapping spokes only once. Use the
    # frontmost triangle's linear base colour, without lighting or textures.
    verts, faces, colors = [], [], []
    for mesh in meshes:
        base = len(verts)
        verts.extend(v.co.copy() for v in mesh.vertices)
        palette = [_color(m) for m in mesh.materials]
        for tri in mesh.loop_triangles:
            faces.append(tuple(i+base for i in tri.vertices))
            colors.append(palette[tri.material_index])
    tree = BVHTree.FromPolygons(verts, faces, all_triangles=True)
    hits = samples = 0
    total = [0., 0., 0.]
    front = max(v.y for v in verts) + 1
    for i in range(-64, 64):
        for j in range(-64, 64):
            x, z = (i+.5)/64, (j+.5)/64
            if x*x + z*z > 1:
                continue
            samples += 1
            index = tree.ray_cast((x*radius, front, z*radius), (0, -1, 0))[2]
            if index is not None:
                hits += 1
                for k in range(3):
                    total[k] += colors[index][k]
    mean = [c / samples for c in total]
    return hits / samples, sum(c*w for c, w in zip(mean, (.2126, .7152, .0722))), mean


def _mesh(name, points, faces, material):
    mesh = bpy.data.meshes.new(name)
    mesh.from_pydata(points, [], faces, shade_flat=False)
    mesh.set_sharp_from_angle(angle=math.radians(50))
    mesh.materials.append(material)
    return mesh


def _lathe(role, profile, segments, material):
    # Walk the section from the inboard shoulder toward the outboard one.
    points, faces, rings = [], [], []
    for radius, y in profile:
        ring = []
        for i in range(segments if radius else 1):
            a = 2*math.pi*i/segments
            ring.append(len(points))
            points.append((radius*math.cos(a), y, radius*math.sin(a)))
        rings.append(ring)
    for a, b in zip(rings, rings[1:]):
        if len(a) == len(b) == 1:  # A solid stretch of the bore lies on the axis.
            continue
        for i in range(segments):
            face = [a[i % len(a)], b[i % len(b)], b[(i+1) % len(b)], a[(i+1) % len(a)]]
            faces.append(tuple(dict.fromkeys(face)))
    return _mesh(role, points, faces, material)


def _sections(mesh):
    """Trace both walls of each axial interval, retaining steps at equal Y."""
    profile = [(round(math.hypot(v.co.x, v.co.z), 5), round(v.co.y, 5))
               for v in mesh.vertices]
    stations = sorted({y for _, y in profile})
    spans = {}
    for edge in mesh.edges:
        (r, y), (s, z) = (profile[i] for i in edge.vertices)
        if y > z:
            r, y, s, z = s, z, r, y
        if y < z:
            spans.setdefault((y, z), set()).add((r, s))
    outside, inside = [], []
    for a, b in zip(stations, stations[1:]):
        walls = [(r + (s-r)*(a-y)/(z-y), r + (s-r)*(b-y)/(z-y))
                 for (y, z), pairs in spans.items() if y <= a and b <= z for r, s in pairs]
        if not walls:
            continue
        for y, radii in zip((a, b), zip(*walls)):
            hi, lo = max(radii), min(radii)
            outside.append((hi, y))
            inside.append((lo if hi-lo > .00001 else 0, y))
    if not outside:
        return []  # A planar decal belongs only to the master.
    # Follow the bore back to the first station. A solid core just has
    # radius zero. Skip repeated rings and redundant cuts along cylinders.
    points = []
    for r, y in [inside[0], *outside, *reversed(inside)]:
        if points and (r, y) == points[-1]:
            continue
        if len(points) > 1 and points[-2][0] == points[-1][0] == r:
            points.pop()
        points.append((r, y))
    return points


def _drums(role, meshes, n):
    # Rank by surface area times depth. Broad but shallow wear tracks and
    # small mounted details must not each turn into a full drum.
    ranked = []
    for mesh in meshes:
        _, lo, hi, _ = _profile([mesh])
        if round(hi, 5) > round(lo, 5):
            ranked.append((sum(f.area for f in mesh.polygons)*(hi-lo), mesh))
    if not ranked:
        raise ValueError(f"{role} needs at least one mesh with axial depth")
    ranked.sort(key=lambda item: -item[0])
    # Reserve space for both the raised hat and the disc at the far tier.
    # Each retained section needs at least eight angular segments.
    budget = max(4*n, 144 if role == "rotor" else 96)
    sections, cost = [], 0
    for weight, mesh in ranked:
        if weight < ranked[0][0] * .1:
            break
        profile = _sections(mesh)
        step = sum(int(r > 0) + int(s > 0) for (r, _), (s, _) in zip(profile, profile[1:]))
        if not step or (cost+step)*8 > budget:
            if not sections:
                raise ValueError(f"Primary {role} section cannot fit the {budget} triangle budget")
            continue
        sections.append((profile, mesh))
        cost += step
    return [_lathe(role, profile, budget // cost, _material(mesh)) for profile, mesh in sections]


def _reduce(mesh, budget):
    if len(mesh.loop_triangles) <= budget:
        return mesh
    temp = bpy.data.objects.new("Reduce", mesh)
    bpy.context.scene.collection.objects.link(temp)
    try:
        decimate = temp.modifiers.new("Reduce", 'DECIMATE')
        decimate.ratio = budget / len(mesh.loop_triangles)
        decimate.use_collapse_triangulate = True
        graph = bpy.context.evaluated_depsgraph_get()
        return bpy.data.meshes.new_from_object(temp.evaluated_get(graph), depsgraph=graph)
    finally:
        bpy.data.objects.remove(temp, do_unlink=True)


def _box(meshes):
    lo, hi = zip(*[(min(axis), max(axis)) for axis in zip(*_points(meshes))])
    points = [(x, y, z) for x in (lo[0], hi[0]) for y in (lo[1], hi[1]) for z in (lo[2], hi[2])]
    return _mesh("Caliper", points, [(0, 1, 3, 2), (4, 6, 7, 5), (0, 4, 5, 1),
                                     (2, 3, 7, 6), (0, 2, 6, 4), (1, 5, 7, 3)], _material(meshes[0]))


def _build(groups, level, mean):
    if not level:
        return groups
    n = (0, 128, 64, 24, 12)[level]
    r, lo, hi, _ = _profile(groups["tire"])
    rim, left, right, _ = _profile(groups["rim"])
    bevel = min((hi-lo)*.1, (r-rim)*.25)
    shoulder = [(r, lo), (r, hi)] if level == 4 else [
        (r-bevel, lo), (r, lo+bevel), (r, hi-bevel), (r-bevel, hi)]
    bead = (lo, hi) if level == 4 else (left, right)
    tire = _lathe("Tire", [(rim, bead[0]), *shoulder, (rim, bead[1])], n, _material(groups["tire"][0]))
    if level == 4:
        material = bpy.data.materials.new("Cap")
        material.diffuse_color = (*mean, 1)
        cap = _lathe("Cap", [(0, lo), (rim, lo)], n, material)
        front = _lathe("Cap", [(rim, hi), (0, hi)], n, material)
        return dict(tire=[tire], cap=[cap, front], caliper=[_box(groups["caliper"])])
    inner = rim * .93
    flange = [(inner, left), (rim, left), (rim, right), (inner, right), (inner, left)]
    result = dict(tire=[tire], rim=[_lathe("Rim", flange, n, _material(groups["rim"][0]))])
    for role in ("rotor", "hub"):
        result[role] = _drums(role, groups[role], n)
    remaining = BUDGETS[level] - sum(len(m.loop_triangles) for group in result.values() for m in group)
    if remaining <= 0:
        raise ValueError(f"L{level} rotor and hub sections leave no room for spokes or calipers")
    for role, share in (("spoke", .8), ("caliper", .2)):
        meshes = groups[role]
        total = sum(len(m.loop_triangles) for m in meshes)
        result[role] = [_reduce(m, int(remaining*share*len(m.loop_triangles)/total))
                        for m in meshes]
    return result


def _export(path, groups):
    # A fresh scene prevents input objects, parenting and modifiers from
    # leaking into a tier. Every motion origin is the hub.
    stage = bpy.data.scenes.new("Wheel")
    bpy.context.window.scene = stage
    names = {}
    for role, meshes in sorted(groups.items()):
        for i, mesh in enumerate(meshes):
            obj = bpy.data.objects.new(f"{role}.{i:03}", mesh)
            obj["wheel_role"] = role
            obj["motion"] = "fixed" if role == "caliper" else "rolling"
            stage.collection.objects.link(obj)
            names[obj.name] = (role, obj["motion"])
    result = bpy.ops.export_scene.gltf(filepath=str(path), export_format='GLB', use_active_scene=True,
                                       export_extras=True, export_animations=False)
    if 'FINISHED' not in result:
        raise RuntimeError(f"Could not write {path}")
    return names


def _triangles(meshes):
    parts = []
    for mesh in meshes:
        vertices = np.array([v.co for v in mesh.vertices])
        indices = np.array([t.vertices[:] for t in mesh.loop_triangles])
        parts.append(vertices[indices])
    return np.concatenate(parts)


def _bounds(tris):
    # Over a full turn the distance between two points reduces exactly to
    # distance in (radius, Y). Bound each triangle in that plane. Radial
    # minima can be inside an edge or on the axis, not just at vertices.
    p = tris[:, :, ::2]
    d = np.roll(p, -1, axis=1) - p
    t = -(p*d).sum(2) / np.maximum((d*d).sum(2), 1e-30)
    nearest = p + d*t.clip(0, 1)[:, :, None]
    lo = np.linalg.norm(nearest, axis=2).min(1)
    side = p[:, :, 0]*d[:, :, 1] - p[:, :, 1]*d[:, :, 0]
    lo[(side.min(1) > 0) | (side.max(1) < 0)] = 0
    hi = np.linalg.norm(p, axis=2).max(1)
    y = tris[:, :, 1]
    return np.column_stack((lo, hi, y.min(1), y.max(1)))


def _bisect(tris):
    # Split the edge with greatest axial span. At constant Y the radial
    # interval already describes the swept triangle exactly.
    rows = np.arange(len(tris))
    order = tris[:, :, 1].argsort(axis=1)
    a, b, c = (tris[rows, i] for i in order.T)
    mid = (a+c)/2
    return np.concatenate((np.stack((a, b, mid), 1), np.stack((mid, b, c), 1)))


def _gaps(a, b):
    dr = np.maximum(0, np.maximum(a[..., 0]-b[..., 1], b[..., 0]-a[..., 1]))
    dy = np.maximum(0, np.maximum(a[..., 2]-b[..., 3], b[..., 2]-a[..., 3]))
    return np.hypot(dr, dy)


def _refine(a, b):
    # Depth first in small batches. Test child pairs against their own
    # counterpart only, avoiding a Cartesian product of subdivided faces.
    if len(a) > 256:
        for start in range(0, len(a), 256):
            if not _refine(a[start:start+256], b[start:start+256]):
                return False
        return True
    sa, sb = np.ptp(a[:, :, 1], axis=1), np.ptp(b[:, :, 1], axis=1)
    if (np.maximum(sa, sb) < .00005).any():
        return False  # Still ambiguous at 0.05 mm. Fail conservatively.
    swap = (sa < sb)[:, None, None]
    left = _bisect(np.where(swap, b, a))
    right = np.tile(np.where(swap, a, b), (2, 1, 1))
    near = _gaps(_bounds(left), _bounds(right)) < .001
    return not near.any() or _refine(left[near], right[near])


def _clearance(moving, fixed):
    a, b = _bounds(moving), _bounds(fixed)
    best = math.inf
    for start in range(0, len(a), 64):
        gaps = _gaps(a[start:start+64, None], b)
        best = min(best, float(gaps.min()))
        rows, cols = np.nonzero(gaps < .001)
        for i in range(0, len(rows), 256):
            if not _refine(moving[start+rows[i:i+256]], fixed[cols[i:i+256]]):
                return 0.
    return max(best, .001)


def _visible(caliper, brakes):
    # Catch complete enclosure too. A caliper inside a solid drum need
    # never intersect the drum's surface. Exclude the rotating spokes.
    vertices = brakes.reshape(-1, 3)
    faces = np.arange(len(vertices)).reshape(-1, 3)
    tree = BVHTree.FromPolygons(vertices.tolist(), faces.tolist(), all_triangles=True)
    return any(tree.ray_cast(center, (0, 1, 0))[0] is None for center in caliper.mean(1))


def _verify(path, level, names, master):
    groups = _load(path)
    split = {"fixed": [], "rolling": []}
    actual = {}
    for obj in bpy.context.scene.objects:
        if obj.type == 'MESH':
            actual[obj.name] = (obj["wheel_role"], obj["motion"])
            split[obj["motion"]].append(obj.name)
            if obj.matrix_world.translation.length > 1e-6:
                raise ValueError("Lost hub origin")
    if actual != names:
        raise ValueError(f"Lost wheel roles at L{level}")
    triangles = 0
    for group in groups.values():
        for mesh in group:
            if any(t.area <= 0 for t in mesh.loop_triangles):
                raise ValueError(f"L{level} has collapsed faces")
            triangles += len(mesh.loop_triangles)
    if triangles > BUDGETS[level]:
        raise ValueError(f"L{level} exceeds budget: {triangles} triangles")
    radius, lo, hi, ground = _profile(groups["tire"])
    for measured, expected in zip((radius, lo, hi, ground), master["tire"]):
        if abs(measured-expected) > .0001:
            raise ValueError(f"L{level} tire contact or silhouette changed")
    if level < 4 and abs(_profile(groups["rim"])[0] - master["rim"]) > .0001:
        raise ValueError(f"L{level} rim radius changed")
    face = groups["cap" if level == 4 else "spoke"]
    fixed = _triangles(groups["caliper"])
    gaps = {}
    for role in (("spoke", "rotor", "hub") if level < 4 else ("cap",)):
        gaps[role] = _clearance(_triangles(groups[role]), fixed)
        if gaps[role] < .001:
            raise ValueError(f"L{level} {role} cannot certify 1 mm caliper clearance")
    if level < 4 and not _visible(fixed, _triangles(groups["rotor"] + groups["hub"])):
        raise ValueError(f"L{level} rotor or hub hides the caliper")
    fill, brightness, _ = _face_metrics(face, master["rim"])
    area_ratio = fill/master["fill"]
    ratio = brightness/master["brightness"]
    if not .8 <= ratio <= 1.2 or (level < 4 and not .8 <= area_ratio <= 1.2):
        raise ValueError(f"L{level} face fill or brightness changed too far")
    return dict(file=path.name, triangles=triangles, budget=BUDGETS[level],
                ground_contact_radius_m=ground, tire_radius_m=radius, tread_width_m=hi-lo,
                caliper_clearance_lower_bound_m=min(gaps.values()), clearance_by_role_m=gaps,
                face="cap" if level == 4 else "spoke",
                fill=fill, area_ratio=area_ratio, brightness_ratio=ratio,
                **{k: sorted(v) for k, v in split.items()})


def main(argv):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("master", type=Path)
    parser.add_argument("out", type=Path)
    args = parser.parse_args(argv)
    source, out = args.master.resolve(), args.out.resolve()
    if out.exists():
        raise FileExistsError(out)
    out.parent.mkdir(parents=True, exist_ok=True)
    groups = _load(source)
    if groups.keys() != ROLES:
        raise ValueError(f"Expected roles {sorted(ROLES)}")
    tire = _profile(groups["tire"])
    radius, lo, hi, ground = tire
    rim = _profile(groups["rim"])[0]
    points = _points(groups["tire"])
    if not all(abs(max(sign*p[axis] for p in points)-radius) <= .0001
               for axis in (0, 2) for sign in (-1, 1)):
        raise ValueError("Tire must reach its outer radius on both X and Z axes")
    if not 0 < rim < radius or hi <= lo or abs(radius-ground) > .0001:
        raise ValueError("Expected a hub-centered wheel with a grounded tire")
    fill, brightness, mean = _face_metrics(groups["spoke"], rim)
    if not fill or not brightness:
        raise ValueError("No measurable spokes")
    master = dict(tire=tire, rim=rim, fill=fill, brightness=brightness)
    manifest = dict(hub_axis=[0, 1, 0], tire_radius_m=radius, rim_flange_radius_m=rim,
                    tread_width_m=hi-lo, offset_m=(hi+lo)/2, spoke_fill=fill, tiers=[])
    with tempfile.TemporaryDirectory(dir=out.parent) as tmp:
        stage = Path(tmp) / "library"
        stage.mkdir()
        exports = []
        for level in range(5):
            path = stage / f"L{level}.glb"
            exports.append((path, level, _export(path, _build(groups, level, mean))))
        for path, level, names in exports:
            manifest["tiers"].append(_verify(path, level, names, master))
        (stage / "manifest.json").write_text(json.dumps(manifest, indent=2, allow_nan=False) + "\n")
        stage.rename(out)
    return manifest


if __name__ == "__main__":
    main(sys.argv[sys.argv.index("--") + 1:])
