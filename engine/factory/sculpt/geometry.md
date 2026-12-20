# Inspect mesh geometry

In Blender 4.2, load the scene and call `geometry.run(config, out)`. Pass this module's options as a Python dict and an existing, fresh `pathlib.Path` directory. One Blender unit is one metre. The inspector reads evaluated meshes in the active view layer at the current frame, including modifiers and world transforms. It leaves the scene and options untouched.

```json
{
  "objects": ["Shell", "Fin"],
  "allow_open": ["Fin"],
  "sections": {"X": [-0.5, 0, 0.5], "Z": [0.3]}
}
```

- `objects` must list distinct exact mesh object names. Select at least one.
- `allow_open` defaults to `[]`. List selected sheets here to permit one-face boundary edges. Loose edges, edges with three or more faces, pinched vertices and inconsistent winding still fail.
- `sections` defaults to `{}`. Each uppercase Blender world axis takes a nonempty list of distinct finite stations in metres. Omit an axis to skip it.

Unknown options, invalid selections, missing or empty evaluated meshes and nonfinite coordinates raise `ValueError`. The returned dict is JSON serializable.

- `issues` is empty on success. Each topology message gives the object, count and first evaluated element index and world XYZ location. Component locations use a representative face.
- `objects[name]` gives `bounds` as minimum and maximum XYZ triples, `faces`, `open_components`, `closed_components`, `boundary_edges`, `nonmanifold_edges` (excluding boundaries), `nonmanifold_vertices`, `inconsistent_edges`, `degenerate_edges`, `degenerate_faces`, `degenerate_components` and `reversed_components`. A length ≤ 1e-9 m, area ≤ 1e-12 m² or absolute volume ≤ 1e-18 m³ counts as degenerate. Signed volume checks each consistently wound, closed, edge-connected shell independently, compensating for mirrored object transforms. Each shell is expected to face outwards.
- `sections` lists `axis`, `station`, `segments` and the relative SVG `file` in request order. Each named group contains triangle cuts in metres. Read X sections as Y/Z, Y as X/Z and Z as X/Y, with the second coordinate upwards. Vertices within 1e-7 m of the plane count as on it. Coplanar patches show their outline. A station with no line segments across the selection adds an issue and has no file.

Run the synthetic CPU checks from the repository root.

```sh
blender -b -t 2 --factory-startup --python-exit-code 1 -P engine/factory/sculpt/test_geometry.py
```
