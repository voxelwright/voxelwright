# Check installed clearance

Pass these options to `fit.run(config, out)` with the scene loaded in Blender 4.2.

```json
{
  "pairs": [
    {"a": "Lens", "b": "Surround", "clearance_m": 0.001},
    {"a": ["Tyre", "Rim"], "b": "Arch", "clearance_m": 0.003,
     "sweep": {"axis": [0, 0, 1], "pivot": [1, 0, 0.3], "degrees": [-30, 30], "samples": 13}},
    {"a": "Tyre", "b": ["Arch", "Liner"],
     "sweep": {"axis": [0, 0, 1], "translation_m": [-0.04, 0.06], "samples": 11}}
  ]
}
```

Use exact mesh object names in the active view layer. Each member of `a` is checked against every member of `b`. Contacts always raise an issue. Set `clearance_m` to flag smaller gaps too (default zero).

Omit `sweep` for the installed pose. Otherwise `a` moves rigidly from that pose about a pivot for steering, roll or a hinge, or along an axis for suspension. Use Blender world coordinates in metres and a nonzero axis. Samples are evenly spaced, including both endpoints (minimum two). Increase the count near tight spots. Contact between samples can be missed.

Read `issues` and `measurements` in the returned report. Each row names both parts and gives the pose, intersecting triangle pair count, minimum surface distance in metres and `location_m` at contact or midway across the shortest gap. The check includes face interiors and skew edges. Touching within 0.0000001 m counts as contact. A sealed part entirely inside another with no surface contact reads as a gap.

The check copies evaluated faces once. It leaves transforms untouched and writes no files. Realize instances first. Invalid options, repeated names within a pair, unavailable meshes and empty or degenerate surfaces raise `ValueError`.

Run `blender -b -t 2 --factory-startup --python-exit-code 1 -P engine/factory/sculpt/test_fit.py` from the repository root.
