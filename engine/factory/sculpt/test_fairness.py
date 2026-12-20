"""Compare the same curved panel with a wave and with an intentional fold."""
import json
import math
from pathlib import Path
import sys

import bpy

sys.path.insert(0, str(Path(__file__).resolve().parent))
import fairness


def check(wave=0, crease=0):
    bpy.ops.wm.read_factory_settings(use_empty=True)
    bpy.ops.mesh.primitive_grid_add(x_subdivisions=80, y_subdivisions=36, size=2)
    panel = bpy.context.object
    panel.name = "Fender"
    panel.location = (2, -1, .5)
    panel.rotation_euler.z = math.pi / 2
    for v in panel.data.vertices:
        x, y = v.co.x * .6, v.co.y * .27
        falloff = math.exp(-((x - .24)**2 + y*y) / .012)
        z = .35*x*x + .12*y*y + crease * abs(x) + wave * falloff * math.sin(55*(x - .24))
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
print("fairness: fair curve, sharp crease, two localized waves and insufficient sampling passed")
