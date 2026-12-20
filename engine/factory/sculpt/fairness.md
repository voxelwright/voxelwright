# Find ripples in a painted panel

Run `node engine/factory/sculpt/inspect.mjs checks.json` on this plan. Pick the
evaluated paint meshes in metres. Use the editable source for connectivity.
GLB import welds matching positions as for the geometry check.

```json
{
  "source": "master.blend",
  "checks": {
    "fairness": {
      "objects": ["Fender.L", "Door.L"],
      "radius_m": 0.06, "crease_deg": 25, "limit_deg": 0.30
    }
  }
}
```

Only `objects` is required. The example gives the defaults. For each center,
walk connected smooth vertices within the specified world radius. Exclude
vertices on open boundaries, marked sharp edges and folds at or above
`crease_deg`. Project vertex normals onto the center tangent plane and
remove the best linear trend in the two tangent coordinates. The RMS residual in degrees
is `normal_residual_deg`.

To separate an isolated shoulder or character line from a wave, also look
for a reversal of curvature in the same direction. Group edges by their
orientation in the tangent plane in 15° bins. Within 1.5 times the radius,
a bin must contain at least two edges bending each way by more than 0.08
radians per metre. This wider search includes extrema flanking the center.
A patch with a reversal gets the RMS residual as its `ripple_deg`. A patch
turning consistently in one direction scores zero.

In `results.fairness.objects`, `rms_deg` summarizes patch scores and `worst`
lists up to ten peaks with center `location_m` in world XYZ. Every window
over the limit counts toward `above_limit`. Each needs at least six
non-collinear samples. Centers use a grid of one third the radius.

`coverage` is `measured_area_m2` divided by `total_area_m2`. Each vertex
gets an equal share of each incident face. Overlapping windows count a
vertex once. Coverage below 65% or no measurable window raises a finding.
Inspect the surface sampling and select smooth paint separately from trim.

The 60 mm default radius catches the tested 2–3 mm waves with a 300 mm
wavelength. A wave on a strongly curved panel may never reverse the
underlying bend. Inspect highlights in zebra light too. This check uses
geometric normals and cannot see shader or custom-normal faults.

Run `blender -b -t 2 --factory-startup --python-exit-code 1 -P engine/factory/sculpt/test_fairness.py`.
