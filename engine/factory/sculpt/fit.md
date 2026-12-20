# Check installed clearance

Pass these options to `fit.run(config, out)` with the scene loaded in Blender 4.2.

```json
{
  "pairs": [
    {"a": "Lens", "b": "Surround", "clearance_m": 0.001},
    {"a": ["Tyre", "Rim"], "b": "Arch", "clearance_m": 0.003, "near_m": 0.003,
     "sweep": {"axis": [0, 0, 1], "pivot": [1, 0, 0.3], "degrees": [-30, 30], "samples": 13}},
    {"a": "Tyre", "b": ["Arch", "Liner"],
     "sweep": {"axis": [0, 0, 1], "translation_m": [-0.04, 0.06], "samples": 11}}
  ]
}
```

Use exact mesh object names in the active view layer. Each member of `a` is checked against every member of `b`. Contacts always raise an issue. Set `clearance_m` to flag smaller gaps too (default zero).

Set optional `near_m` (a finite nonnegative distance in metres) on a pair to enable spatial-grid broad-phase acceleration with exact float64 narrow-phase checks. The effective search radius is `max(near_m, clearance_m, 1e-7)`. When `near_m` is set, only `(a, b, pose)` rows with contact or `distance_m < r` are emitted in `measurements`, while distant pairs are pruned without losing any contact or clearance violation. Omit `near_m` to measure and emit every `(a, b, pose)` row with the legacy exact-distance path.

Omit `sweep` for the installed pose. Otherwise `a` moves rigidly from that pose about a pivot for steering, roll or a hinge, or along an axis for suspension. Use Blender world coordinates in metres and a nonzero axis. Samples are evenly spaced, including both endpoints (minimum two). Increase the count near tight spots. Contact between samples can be missed.

Read `issues` and `measurements` in the returned report. Each row names both parts and gives the pose, intersecting triangle pair count, minimum surface distance in metres and `location_m` at contact or midway across the shortest gap. The check includes face interiors and skew edges. Touching within 0.0000001 m counts as contact. A sealed part entirely inside another with no surface contact reads as a gap.

When any pair sets `near_m`, the report also includes:

- `summary`: one entry per `(pair, pose)` for pairs using `near_m`, with `pair` (0-based index), pose keys (if swept), `checked` (`len(a) * len(b)`), `near` (emitted row count), and either `min_distance_m` (when `near > 0`) or `beyond_m` (the effective search radius when `near == 0`).
- `stats`: broad-phase counters `grid_builds`, `rows_checked`, `aabb_survivors`, `candidate_pairs`, and `fallback_queries` (query triangles whose widened cell span exceeded the grid cap and fell back to direct AABB overlap) across all `near_m` pairs.

The check copies evaluated faces once across all pairs. It leaves transforms untouched and writes no files. Realize instances first. Invalid options, repeated names within a pair, unavailable meshes and empty or degenerate surfaces raise `ValueError`.

Run `blender -b -t 2 --factory-startup --python-exit-code 1 -P engine/factory/sculpt/test_fit.py` from the repository root.
