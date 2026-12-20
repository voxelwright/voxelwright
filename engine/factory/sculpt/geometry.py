"""Read-only Blender 4.2 mesh inspection. See geometry.md for the run contract."""
import math
from xml.etree import ElementTree as ET

import bmesh
import bpy
import numpy as np


def _selection(config):
    if not isinstance(config, dict) or config.keys() - {"objects", "allow_open", "sections"}:
        raise ValueError("Expected geometry options objects, allow_open and sections")
    names, sheets = config.get("objects"), config.get("allow_open", [])
    for key, values in (("objects", names), ("allow_open", sheets)):
        if (not isinstance(values, list) or any(not isinstance(v, str) or not v.strip() for v in values)
                or len(values) != len(set(values))):
            raise ValueError(f"{key} must list distinct object names")
    if not names or not set(sheets) <= set(names):
        raise ValueError("Select meshes in objects and include every allow_open name")
    sections = config.get("sections", {})
    if not isinstance(sections, dict) or sections.keys() - set("XYZ"):
        raise ValueError("sections must map X, Y or Z to stations in metres")
    for axis, stations in sections.items():
        if (not isinstance(stations, list) or not stations
                or any(type(x) not in (int, float) or not math.isfinite(x) for x in stations)
                or len(stations) != len(set(stations))):
            raise ValueError(f"Expected distinct finite stations for {axis}")
    graph = bpy.context.evaluated_depsgraph_get()
    objects = {}
    for name in names:
        obj = bpy.context.view_layer.objects.get(name)
        if obj is None or obj.type != "MESH":
            raise ValueError(f"{name!r} is not a mesh in this view layer")
        obj = obj.evaluated_get(graph)
        if not obj.is_evaluated or not obj.data.polygons:
            raise ValueError(f"{name!r} has no evaluated mesh faces")
        objects[name] = obj
    return objects, sheets, sections


def _components(bm):
    """Walk each edge once, including edges shared by more than two faces."""
    for seed in bm.faces:
        if seed.tag:
            continue
        seed.tag = True
        faces = [seed]
        closed = consistent = True
        for face in faces:
            for edge in face.edges:
                if edge.tag:
                    continue
                edge.tag = True
                closed &= edge.is_manifold
                consistent &= edge.is_contiguous
                for other in edge.link_faces:
                    if not other.tag:
                        other.tag = True
                        faces.append(other)
        yield faces, closed, consistent


def _inspect(obj, sheet, issues, cuts):
    mesh = obj.data
    # Blender's evaluated tessellation also handles concave polygons.
    verts = np.empty((len(mesh.vertices), 3), np.float32)
    mesh.vertices.foreach_get("co", verts.ravel())
    matrix = np.array(obj.matrix_world)
    xyz = verts @ matrix[:3, :3].T + matrix[:3, 3]
    if not np.isfinite(xyz).all():
        raise ValueError(f"{obj.name!r} has non-finite world coordinates")
    tris = np.empty((len(mesh.loop_triangles), 3), np.int32)
    mesh.loop_triangles.foreach_get("vertices", tris.ravel())
    polygons = np.empty(len(tris), np.int32)
    mesh.loop_triangles.foreach_get("polygon_index", polygons)
    for (axis, station), parts in cuts.items():
        parts[obj.name] = _segments(xyz, tris, "XYZ".index(axis), station)

    bm = bmesh.new()
    try:
        bm.from_mesh(mesh)
        return _topology(obj, bm, xyz, verts, tris, polygons, sheet, issues)
    finally:
        bm.free()


def _topology(obj, bm, xyz, verts, tris, polygons, sheet, issues):
    stats = dict(bounds=[xyz.min(0).tolist(), xyz.max(0).tolist()], faces=len(bm.faces),
                 open_components=0, closed_components=0)

    def report(key, hits):
        stats[key] = len(hits)
        if len(hits) == 0 or (key == "boundary_edges" and sheet):
            return
        index = int(hits[0])
        if key == "nonmanifold_vertices":
            point = xyz[index]
        elif key.endswith("_edges"):
            point = xyz[list(obj.data.edges[index].vertices)].mean(0)
        else:
            point = xyz[list(obj.data.polygons[index].vertices)].mean(0)
        location = ", ".join(f"{v:.6g}" for v in point)
        label = key.replace("_", " ")
        if len(hits) == 1:
            label = "nonmanifold vertex" if key == "nonmanifold_vertices" else label.removesuffix("s")
        issues.append(f"{obj.name} has {len(hits)} {label} (first #{index} at XYZ [{location}] m)")

    report("boundary_edges", [e.index for e in bm.edges if e.is_boundary])
    report("nonmanifold_edges", [e.index for e in bm.edges if not e.is_boundary and not e.is_manifold])
    report("inconsistent_edges", [e.index for e in bm.edges if e.is_manifold and not e.is_contiguous])
    report("nonmanifold_vertices", [v.index for v in bm.verts if not v.is_manifold])
    edges = np.empty((len(bm.edges), 2), np.int32)
    obj.data.edges.foreach_get("vertices", edges.ravel())
    lengths = np.linalg.norm(xyz[edges[:, 0]] - xyz[edges[:, 1]], axis=1)
    report("degenerate_edges", np.flatnonzero(lengths <= 1e-9))

    origins = np.empty(len(bm.faces), np.int32)
    closed = []
    for faces, sealed, consistent in _components(bm):
        indices = [f.index for f in faces]
        origins[indices] = faces[0].verts[0].index
        stats["closed_components" if sealed else "open_components"] += 1
        if sealed and consistent:
            closed.append(indices)

    a, b, c = xyz[tris.T]
    cross = np.cross(b - a, c - a)
    areas = np.bincount(polygons, np.linalg.norm(cross, axis=1) / 2)
    report("degenerate_faces", np.flatnonzero(areas <= 1e-12))
    # Integrate near each island's origin before transforming. Rotating a flat
    # shell in world space introduces roundoff that can look like real volume.
    # Blender mirrors the normal frame along with negative object scales.
    local = verts.astype(np.float64)
    a, b, c = local[tris.T]
    heights = a - local[origins[polygons]]
    volumes = np.einsum("ij,ij->i", heights, np.cross(b - a, c - a)) / 6
    volume = np.bincount(polygons, volumes) * abs(np.linalg.det(np.array(obj.matrix_world)[:3, :3]))
    shells = [(ids[0], volume[ids].sum()) for ids in closed]
    report("reversed_components", [i for i, v in shells if v < -1e-18])
    report("degenerate_components", [i for i, v in shells if abs(v) <= 1e-18])
    return stats


def _segments(xyz, tris, axis, station):
    """Intersect triangles, retaining only the perimeter of coplanar patches."""
    d = xyz[:, axis] - station
    d[abs(d) <= 1e-7] = 0
    h = d[tris]
    uv = np.delete(xyz, axis, axis=1)
    segments, flat = set(), set()
    for tri in tris[(h.min(1) <= 0) & (h.max(1) >= 0)]:
        points = {tuple(uv[i]) for i in tri if d[i] == 0}
        for i, j in ((tri[0], tri[1]), (tri[1], tri[2]), (tri[2], tri[0])):
            if i > j:
                i, j = j, i
            if d[i] == d[j] == 0 and len(points) == 3:
                flat.symmetric_difference_update([(i, j)])
            elif d[i] * d[j] < 0:
                points.add(tuple(uv[i] + d[i] / (d[i] - d[j]) * (uv[j] - uv[i])))
        if len(points) == 2:
            segments.add(tuple(sorted(points)))
    for i, j in flat:
        segments.add(tuple(sorted((tuple(uv[i]), tuple(uv[j])))))
    return sorted(segments)


def _save(out, axis, station, parts, index):
    lines = [line for lines in parts.values() for line in lines]
    result = dict(axis=axis, station=station, segments=len(lines))
    if not lines:
        return result
    points = np.array(lines).reshape(-1, 2)
    x, y = points.min(0)
    width, height = np.ptp(points, axis=0)
    pad = max(width, height) * .03
    svg = ET.Element("svg", xmlns="http://www.w3.org/2000/svg", stroke="#15608a",
                     viewBox=f"{x-pad} {-y-height-pad} {width+2*pad} {height+2*pad}",
                     **{"stroke-width": str(pad / 16)})
    ET.SubElement(svg, "title").text = f"{axis} = {station} m"
    for name, lines in parts.items():
        group = ET.SubElement(svg, "g", transform="scale(1 -1)")
        ET.SubElement(group, "title").text = name
        for (u, v), (s, t) in lines:
            ET.SubElement(group, "line", x1=str(u), y1=str(v), x2=str(s), y2=str(t))
    result["file"] = f"section-{axis}-{index}.svg"
    with (out / result["file"]).open("xb") as stream:
        ET.ElementTree(svg).write(stream, encoding="utf-8")
    return result


def run(config, out):
    objects, sheets, sections = _selection(config)
    issues = []
    cuts = {(axis, x): {} for axis, stations in sections.items() for x in stations}
    stats = {name: _inspect(obj, name in sheets, issues, cuts) for name, obj in objects.items()}
    saved = []
    for index, ((axis, x), parts) in enumerate(cuts.items()):
        section = _save(out, axis, x, parts, index)
        if not section["segments"]:
            issues.append(f"No section at {axis} = {x} m across the selected meshes")
        saved.append(section)
    return dict(issues=issues, objects=stats, sections=saved)
