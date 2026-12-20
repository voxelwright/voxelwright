# Match a perspective reference

Mark at least six distinct points you can locate on the sculpt and in one approved image. Spread them across the frame and in depth. Reserve a few outline points for an independent check. Keep the image, annotations and outputs private.

In Blender 4.2 with the sculpt loaded, call `alignment.run(config, out)` using a dict and an existing empty `pathlib.Path` directory. The example uses a 320 × 200 synthetic box. Replace the image and measurements together.

```json
{
  "reference": "view.png",
  "objects": ["Cube"],
  "landmarks": [
    {"name": "Front left upper", "xyz": [1.5, 0.75, 1.05], "uv": [96.98, 93.64]},
    {"xyz": [1.5, 0.75, 0.15], "uv": [91.13, 155.38]},
    {"xyz": [1.5, -0.75, 1.05], "uv": [58.31, 62.44]},
    {"xyz": [1.5, -0.75, 0.15], "uv": [54.84, 115.66]},
    {"xyz": [-1.5, 0.75, 1.05], "uv": [263.65, 84.57]},
    {"xyz": [-1.5, 0.75, 0.15], "uv": [253.00, 134.35]},
    {"xyz": [-1.5, -0.75, 1.05], "uv": [209.55, 60.15]}
  ],
  "profile": [[141.35, 61.19]],
  "max_error_px": 3
}
```

- `xyz` is a world position in metres (+X nose, +Y left, +Z up). `uv` and optional `profile` samples are full-resolution pixels from the top left, right and down. The first pixel centre is [0.5, 0.5]. Relative image paths start at the working directory.
- Omit `objects` to use visible meshes outside render-hidden objects and collections. List exact mesh names to isolate parts. The CPU casts one ray per pixel against opaque geometry with viewport modifiers. Realize instances and convert curves first.
- Inspect `overlay.png` at full size. Cyan follows the inner edge and black the outer edge. Append the camera object from `camera.blend` and set the image resolution at 100% with square pixels, or append its scene with those settings already applied.
- The result gives `size`, `lens_mm` on a 36 mm horizontal sensor and the requested and projected pixels with `error_px` per landmark and profile sample. `issues` lists misses above `max_error_px` (default 3). Profile samples measure distance to the nearest cyan pixel centre, including around holes. They never steer the fit and cannot catch unsampled protrusions.

Use a centred perspective view with square pixels and little lens distortion. Orthographic views, coplanar marks and ambiguous fits can’t calibrate this camera. A low pixel error alone cannot establish focal length reliably when depth varies little.

Run `blender -b -t 2 --factory-startup --python-exit-code 1 -P engine/factory/sculpt/test_alignment.py` from the repository root.
