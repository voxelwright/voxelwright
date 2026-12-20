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
      "radius_m": 0.06, "crease_deg": 25, "limit_deg": 0.65
    }
  }
}
```

Only `objects` is required. The example gives the defaults. For each center,
walk connected smooth vertices within the specified world radius. Exclude
vertices on open boundaries, marked sharp edges and folds at or above
`crease_deg`. Project vertex normals onto the center tangent plane and
remove the best linear trend in the two tangent coordinates. A fair curved
panel has a small residual even when its normals turn significantly.

In `results.fairness.objects`, `rms_deg` summarizes the patch RMS values
and `worst` lists up to ten peak patches with center `location_m` in world
XYZ, vertex count and `ripple_deg` (small-angle RMS estimate). Each window
over the limit counts toward `above_limit`. Windows overlap. A panel with
no measurable window also raises a finding. Each window needs at least six
non-collinear samples. Center spacing uses a grid of one third the radius.

Choose a radius comparable to half the wavelength of concern. Increase mesh
density to resolve fine waves. A large window across a deliberately changing
curve can flag the design itself. Inspect the reported points in zebra light.
This measures geometric normals and cannot see shader or custom-normal faults.

Run `blender -b -t 2 --factory-startup --python-exit-code 1 -P engine/factory/sculpt/test_fairness.py`.
