"""Lead's installed-car checks. See contract.md for selectors and motion."""
import fnmatch
from itertools import chain
import json
import math
from pathlib import Path
import sys

import bpy
from mathutils.bvhtree import BVHTree

if __name__ == "__main__":
    sys.path.insert(0, str(Path(__file__).resolve().parent))

import fit
from sculpt_visibility import renderable_objects


def _sheen(tree):
    for node in tree.nodes:
        if node.type == 'BSDF_PRINCIPLED':
            weight = node.inputs["Sheen Weight"]
            if weight.is_linked or weight.default_value > 0:
                return True
        if node.type == 'GROUP' and node.node_tree and _sheen(node.node_tree):
            return True
    return False


def _finish(objects, issues):
    materials = set()
    for obj in objects:
        mesh = obj.data
        layers = [layer for layer in mesh.uv_layers if layer.active_render]
        if not layers:
            issues.append(f"{obj.name} has no render UVs")
        for layer in layers:
            for t in mesh.loop_triangles:
                a, b, c = (layer.data[i].uv for i in t.loops)
                area = abs((b.x-a.x)*(c.y-a.y) - (b.y-a.y)*(c.x-a.x))
                # Twice the UV area. Reject footprints below 1/1000
                # of one texel at 4096 square, including tiny nonzero UVs.
                if not math.isfinite(area) or area < 2e-3 / 4096**2:
                    issues.append(f"{obj.name} has collapsed UVs at triangle {t.index}")
                    break
        for slot in obj.material_slots:
            material = slot.material
            if material and material not in materials:
                materials.add(material)
                if material.use_nodes and _sheen(material.node_tree):
                    issues.append(f"{material.name} needs unlinked zero Sheen Weight for glTF")


def _rays(shell, seats, targets, issues):
    vertices, faces = [], []
    for obj in shell:
        base = len(vertices)
        vertices.extend(obj.matrix_world @ v.co for v in obj.data.vertices)
        winding = -1 if obj.matrix_world.is_negative else 1
        faces.extend(tuple(base+i for i in tuple(t.vertices)[::winding]) for t in obj.data.loop_triangles)
    tree = BVHTree.FromPolygons(vertices, faces, all_triangles=True)
    directions = [(x, y, z) for x in (-1, 0, 1) for y in (-1, 0, 1)
                  for z in (-1, 0, 1) if x or y or z]
    for i in range(4096):
        z = (i + .5) / 2048 - 1
        r, a = math.sqrt(1-z*z), i * math.pi * (3-math.sqrt(5))
        directions.append((r*math.cos(a), r*math.sin(a), z))
    misses, seat_checks = [], []
    for seat in seats:
        aimed = [tuple(t-s for t, s in zip(point, seat)) for point in targets]
        close = backs = 0
        for i, direction in enumerate(directions + aimed):
            if not any(direction):
                raise ValueError("A ray target coincides with a seat")
            hit, normal, _, distance = tree.ray_cast(seat, direction)
            if hit is None:
                misses.append(dict(seat_m=seat, direction=direction))
            elif i < len(directions):  # Extra targeted probes must not bias the seat check.
                close += distance < .1
                backs += sum(a*b for a, b in zip(normal, direction)) > 0
        seat_checks.append(dict(seat_m=seat, close=close, back_faces=backs, samples=len(directions)))
        if close > len(directions)/2:
            issues.append(f"Seat {seat} is too close to the shell on {close} rays")
        if backs > len(directions)/2:
            issues.append(f"Seat {seat} sees mostly back faces ({backs} rays), check placement and winding")
    if misses:
        issues.append(f"{len(misses)} cabin rays escaped, first {misses[0]}")
    return dict(seats=seat_checks, samples=len(seats)*(len(directions)+len(targets)), escaped=len(misses), first=misses[:20])


def _points(values):
    if not isinstance(values, list):
        raise ValueError("Expected a list of world points")
    return [fit._vector({"point": v}, "point").tolist() for v in values]


def run(config, out):
    required = {"body", "glass", "cabin_trim", "steering", "pedals", "doors", "wheels", "seats_m"}
    if not required <= config.keys() or config.keys() - required - {"targets_m"}:
        raise ValueError("Unknown contract option or missing required selectors")
    if not isinstance(config["doors"], list) or not config["doors"] or set(config["wheels"]) != {"FL", "FR", "RL", "RR"}:
        raise ValueError("Specify doors and four wheel corners")
    seats = _points(config["seats_m"])
    if not seats:
        raise ValueError("Specify seat points")
    graph = bpy.context.evaluated_depsgraph_get()
    visible = renderable_objects(bpy.context.scene)
    objects = {o.name: o for o in graph.objects if o.original in visible}
    meshes = {n: o for n, o in objects.items() if o.type == 'MESH' and o.data.polygons}
    issues, matches, pairs = [], {}, []

    def select(key, value, marker=False):
        found = set()
        for pattern in fit._names(value):
            names = fnmatch.filter(objects if marker else meshes, pattern)
            if not names:
                issues.append(f"{key}: no match for {pattern!r}")
            found.update(names)
        matches[key] = sorted(found)
        if marker and len(found) != 1:
            issues.append(f"{key} needs one pivot")
        return matches[key]

    parts = {k: select(k, config[k]) for k in ("body", "glass", "cabin_trim", "steering", "pedals")}
    doors = [select(f"door.{i}", d["parts"]) for i, d in enumerate(config["doors"])]
    pivots = set()

    def motion(key, spec, moving, fixed, marker):
        expected = {"parts", marker, "axis", "degrees", "samples", "clearance_m"}
        if marker == "hub":
            expected.add("arch")
        if spec.keys() != expected:
            raise ValueError(f"{key} needs {sorted(expected)}")
        names = select(key + "." + marker, spec[marker], True)
        if len(names) != 1:
            return
        pivot = names[0]
        if pivot in pivots:
            issues.append(f"{key} reuses pivot {pivot}")
        pivots.add(pivot)
        location = list(objects[pivot].matrix_world.translation)
        start, stop = fit._vector(spec, "degrees", 2)
        if start == stop or start*stop > 0:
            raise ValueError(f"{key} must sweep through the installed pose")
        sweep = dict(axis=spec["axis"], degrees=spec["degrees"], samples=spec["samples"], pivot=location)
        pair = dict(a=moving, b=sorted(set(fixed)), clearance_m=spec["clearance_m"])
        pairs.append(dict(pair, sweep=sweep))
        if start and stop:
            pairs.append(pair)  # Even sample counts can skip zero.

    for i, door in enumerate(config["doors"]):
        others = [n for j, group in enumerate(doors) if i != j for n in group]
        motion(f"door.{i}", door, doors[i], parts["body"] + others, "hinge")
    wheels = set()
    for corner, wheel in sorted(config["wheels"].items()):
        moving = select(corner, wheel["parts"])
        if wheels.intersection(moving):
            issues.append(f"{corner} shares a wheel mesh with another corner")
        wheels.update(moving)
        motion(corner, wheel, moving, select(corner + ".arch", wheel["arch"]), "hub")
    result = dict(issues=issues, matches=matches)
    if issues:
        return result
    # Instance transforms are unnecessary for UV and material checks. Inspect
    # each evaluated source once while the depsgraph iterator is valid.
    def instances():
        seen = {o.original for o in meshes.values()}
        for item in graph.object_instances:
            if not item.is_instance or item.parent.original not in visible:
                continue
            obj = item.object
            if (obj.type == 'MESH' and obj.data.polygons and not obj.hide_render
                    and obj.original not in seen):
                seen.add(obj.original)
                yield obj

    _finish(chain(meshes.values(), instances()), issues)
    shell = set(parts["body"] + parts["glass"]).union(*doors)
    result["rays"] = _rays([meshes[n] for n in sorted(shell)], seats, _points(config.get("targets_m", [])), issues)
    report = fit.run(dict(pairs=pairs), out)
    issues.extend(report["issues"])
    result["measurements"] = report["measurements"]
    return result


if __name__ == "__main__":
    # Second -P in the same Blender process, following the stock worker.
    import fairness
    import worker

    directory = Path(sys.argv[sys.argv.index("--") + 1])
    request = json.loads((directory / "request.json").read_text())
    path = directory / "results.json"
    results = json.loads(path.read_text())
    for name, options in request["additional"].items():
        check = {"fairness": fairness.run, "contract": run}[name]
        worker.load(request["source"], "geometry" if name == "fairness" else name)
        output = directory / name
        output.mkdir()
        results[name] = check(options, output)
    path.write_text(json.dumps(results, allow_nan=False))
