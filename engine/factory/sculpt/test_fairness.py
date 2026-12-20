"""Compare the same curved panel with a wave and with an intentional fold."""
import json
import math
from pathlib import Path
import sys

import bpy

sys.path.insert(0, str(Path(__file__).resolve().parent))
import fairness


def check(wave=0, crease=0, frequency=55):
    bpy.ops.wm.read_factory_settings(use_empty=True)
    bpy.ops.mesh.primitive_grid_add(x_subdivisions=80, y_subdivisions=36, size=2)
    panel = bpy.context.object
    panel.name = "Fender"
    panel.location = (2, -1, .5)
    panel.rotation_euler.z = math.pi / 2
    for v in panel.data.vertices:
        x, y = v.co.x * .6, v.co.y * .27
        falloff = math.exp(-((x - .24)**2 + y*y) / (.012 if frequency == 55 else .09))
        z = .35*x*x + .12*y*y + crease * abs(x) + wave * falloff * math.sin(frequency*(x - .24))
        v.co = x, y, z
    panel.data.update()
    report = fairness.run(dict(objects=["Fender"]), None)
    json.dumps(report, allow_nan=False)
    return report["issues"], report["objects"]["Fender"]


for fold in [0, .5]:
    issues, stats = check(crease=fold)
    assert not issues and stats["patches"] > 100, (issues, stats)
for amplitude in [.0015, .003]:
    issues, stats = check(wave=amplitude)
    peak = stats["worst"][0]
    assert issues and stats["above_limit"] and peak["ripple_deg"] > .65, stats
    assert math.dist(peak["location_m"], (2, -.76, .52)) < .06, peak
assert fairness.run(dict(objects=["Fender"], radius_m=.001), None)["issues"]

def bent_strip(radius, degrees):
    bpy.ops.wm.read_factory_settings(use_empty=True)
    bpy.ops.mesh.primitive_grid_add(x_subdivisions=100, y_subdivisions=24, size=2)
    panel = bpy.context.object
    angle = math.radians(degrees / 2)
    for v in panel.data.vertices:
        # Two tangent flats connected by a cylinder. Sample the tight fillet
        # densely enough that each edge is well below the crease threshold.
        u = v.co.x
        a = max(-1, min(1, u*3)) * angle
        if not radius:
            a = math.copysign(angle, u)
        tail = max(abs(u)-1/3, 0) * .35 if radius else abs(u) * .35
        x = radius * math.sin(abs(a)) + tail * math.cos(a)
        z = radius * (1-math.cos(a)) + tail * math.sin(abs(a))
        v.co = math.copysign(x, u), v.co.y*.18, z
    panel.data.update()
    return fairness.run(dict(objects=[panel.name]), None)


def shoulder(height, width, curve):
    bpy.ops.wm.read_factory_settings(use_empty=True)
    bpy.ops.mesh.primitive_grid_add(x_subdivisions=80, y_subdivisions=20, size=2)
    panel = bpy.context.object
    for v in panel.data.vertices:
        x = v.co.x * .4
        t = min(1., max(0., x/width + .5))
        # Quintic transition joins both flats with zero slope and curvature.
        v.co = x, v.co.y*.15, curve*x*x + height * t**3 * (10 - 15*t + 6*t*t)
    panel.data.update()
    return fairness.run(dict(objects=[panel.name]), None)


def mixed_density():
    bpy.ops.wm.read_factory_settings(use_empty=True)
    bpy.ops.mesh.primitive_grid_add(x_subdivisions=32, y_subdivisions=16, size=.16)
    strip = bpy.context.object
    bpy.ops.mesh.primitive_grid_add(x_subdivisions=12, y_subdivisions=12, size=.96, location=(.6, 0, 0))
    coarse = bpy.context.object
    for v in coarse.data.vertices:
        v.co.z = .005 * math.sin(v.co.x * 31)
    coarse.data.update()
    strip.select_set(True)
    bpy.ops.object.join()
    return fairness.run(dict(objects=[coarse.name]), None)


failures = []
for radius, degrees in [(.02, 30), (.15, 60), (0, 11)]:
    result = bent_strip(radius, degrees)
    if result["issues"]:
        failures.append((radius, degrees, result["issues"]))
for height, width in [(.020, .300), (.010, .100)]:
    for curve in [0., .08]:
        result = shoulder(height, width, curve)
        stats, = result["objects"].values()
        if result["issues"] or stats["coverage"] < .8:
            failures.append((height, width, curve, result["issues"]))
for amplitude in [.002, .003]:
    issues, stats = check(wave=amplitude, frequency=2*math.pi/.3)
    peak = stats["worst"][0]
    if not issues or not stats["above_limit"] or math.dist(peak["location_m"], (2, -.76, .52)) > .06:
        failures.append((amplitude, peak))
result = mixed_density()
if not any("coverage" in s for s in result["issues"]):
    failures.append("unmeasured strip")
else:
    stats, = result["objects"].values()
    assert stats["total_area_m2"] > .9 and 0 < stats["measured_area_m2"] < .03
assert not failures, failures
print("fairness: fair curve, crease, fillet, shoulder, character line, four C2 shoulders, four waves and two coverage controls passed")
