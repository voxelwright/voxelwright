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

A smooth rise can reverse curvature once. To distinguish this from
oscillation, the check follows the direction with the largest remaining
normal variation. It samples a section on the same connected sheet every
quarter radius, up to six radii either way. The first gap limits both
sides equally. A turn across the patch of at least `crease_deg` in that
direction counts as an intentional feature.

The section needs a crest and trough in its tilt, on opposite sides of
the underlying tilt trend. One must lie inside the patch. Both need a
quarter wavelength of context beyond them. Tilt changes below half the
patch RMS or 0.1° are ignored. The smaller excursion from the trend must
reach a quarter of the larger one. Each half also needs a measurable
departure from its own linear trend. Only qualifying patches contribute
their RMS as `ripple_deg`. Check `normal_residual_deg` and `turn_deg` for
the raw residual and angular spread.

In `results.fairness.objects`, `rms_deg` summarizes patch scores and `worst`
lists up to ten peaks with center `location_m` in world XYZ. Every window
over the limit counts toward `above_limit`. Each needs at least six
non-collinear samples. Centers use a grid of one third the radius.

`coverage` is `measured_area_m2` divided by `total_area_m2`. Each vertex
gets an equal share of each incident face. Overlapping windows count a
vertex once. Coverage below 65% or no measurable window raises a finding.
Inspect the surface sampling and select smooth paint separately from trim.

The 60 mm default radius catches the tested 2–3 mm waves with a 300 mm
wavelength. A wave near a seam can lack enough context, and one on
a strongly curved panel may never reverse the underlying bend. Multiple
intentional transitions close together can still register as a wave.
Inspect highlights in zebra light too. This check uses geometric normals and cannot see shader or custom-normal faults.

Run `blender -b -t 2 --factory-startup --python-exit-code 1 -P engine/factory/sculpt/test_fairness.py`.
