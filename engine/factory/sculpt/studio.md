# Sculpt studio

Open the private `reference.blend`, switch to a camera and align the photo to the axle crosses and body bounds. Sculpt in **Art**. Toggle **Guides** to hide the wire envelopes. Save your work as a separate file. The scene contains the actual photos, so keep it, the config and the renders outside git.

## Prepare

In a fresh Blender 4.2 process, call `studio.run(config, out)` with an empty scene and a new, existing private directory (`pathlib.Path`). All measurements are metres. The origin is on the ground under the middle of the body box, with +X toward the nose, +Y left and +Z up.

```json
{
  "mode": "prepare",
  "dimensions": [4.4, 1.9, 1.5],
  "axles": {
    "front": {"x": 1.3, "track": 1.6, "radius": 0.33, "width": 0.24},
    "rear": {"x": -1.3, "track": 1.6, "radius": 0.33, "width": 0.26}
  },
  "backgrounds": {"left": "left.png", "top": "top.png"}
}
```

Dimensions give length, width and height. Track runs between tire centers. Width and radius describe each tire resting on the ground. The five orthographic cameras accept optional stills keyed by `left`, `right`, `front`, `rear` and `top`. Relative paths start at the process working directory. Photos fit inside the 16∶9 frame without stretching. Adjust camera background scale and offset by eye. No lens or landmark calibration runs here.

## Inspect

Load the sculpt in a fresh process and call the same function. Omit `camera` for a fitted three-quarter view. This example frames a left front wheel.

```json
{
  "mode": "render",
  "camera": {"eye": [1.3, 3, 0.33], "target": [1.3, 0.8, 0.33], "scale": 1.2},
  "resolution": [384, 256],
  "samples": 16
}
```

The orthographic scale spans the longer image edge in metres. A close view can crop or include other parts. Hide obstructions first. Defaults are 1280 × 720 and 16 CPU Cycles samples. The studio takes a snapshot of visible mesh objects with viewport modifiers, excluding render-hidden objects and collections. Convert curves and realize instances first. Both transparent PNGs use the same camera. Neutral gray shows form under three area lights. The mirror reflects horizontal strips to reveal changes in surface normals. Flat faces can reflect a single shade.

Each call returns `issues` (strings) and `artifacts` (absolute paths keyed by `reference` or by `neutral` and `zebra`). Existing outputs are refused. On failure, discard the output directory even if it contains a partial render. The module leaves working data in memory and never saves over the source.

Run the synthetic check from the repository root with `blender -b -t 2 --factory-startup --python-exit-code 1 -P engine/factory/sculpt/test_studio.py`.
