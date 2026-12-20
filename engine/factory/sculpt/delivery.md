# Check the sculpt delivery

Save the sculpt, then export a static GLB with modifiers applied. Keep each
mesh part's name and transform. Check the paired PNGs, especially the glass.
Use a close camera if the material you care about is small or hidden.

In a disposable Blender 4.2 process with the saved source open, pass a fresh
existing output directory as a `pathlib.Path`.

```python
report = delivery.run({"glb": "/path/to/model.glb", "camera": "Front"}, out)
```

Omit `camera` for two opposite three-quarter views framed on the source.
A named perspective or orthographic source camera replaces both views.
The check uses a square frame without depth of field, resets Blender for the
actual import and never saves either input. Treat a failed process, absent
report or nonempty `issues` list as a failed delivery. Each row in `views`
names the source and GLB PNGs relative to `out`.

- A newer source file fails even if the pictures match. Regardless of date,
  the check compares evaluated mesh faces in the active view layer, skipping
  objects hidden from render and those only in render-hidden collections.
  It checks world matrices and oriented local
  triangles, allowing seam splits and reordered faces. Changed triangulation
  or baked transforms can fail. Use static, realized mesh parts with matching
  viewport and render modifiers.
- Both sides use the same neutral light and CPU Cycles settings at 192 × 192.
  The check compares premultiplied display RGB and alpha averaged over 8 × 8
  blocks. It flags a channel difference above 10% in any block or an average
  maximum channel difference above 3% weighted by total visible coverage.
  These are screening thresholds. Occluded details, tiny patches and shader
  differences specific to the game can escape the check.

Run the synthetic pairs from the repository root.

```sh
blender -b -t 2 --factory-startup --python-exit-code 1 -P engine/factory/sculpt/test_delivery.py
```
