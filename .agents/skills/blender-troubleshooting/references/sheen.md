# Bright fabric after GLB reimport

Compare the same fabric under the same lights and exposure. If it was already
bright in Blender, this export fix doesn't explain it. For constant Principled
inputs inspect the GLB material's `KHR_materials_sheen.sheenColorFactor`.
The Valor carpet used one RGB factor to carry both tint and strength.

With `p` the Principled BSDF node, set the inputs from the original tint once.
Repeatedly scaling the current tint will darken it.

```python
strength = .084
p.inputs["Sheen Weight"].default_value = 1.0
p.inputs["Sheen Roughness"].default_value = .66
p.inputs["Sheen Tint"].default_value = (.275*strength, .255*strength, .24*strength, 1)
```

On a Blender 4.2.23 test cube, weight 0.084 with unscaled tint exported
(0.275, 0.255, 0.24), losing the weight. The snippet exported
(0.0231, 0.02142, 0.02016) and preserved it on reimport. Reimport your patch
into a clean scene and compare the fabric crop. The builder reported a bright
carpet and headliner before the change. Across ten saved final view pairs,
whole-image mean absolute RGB differences ranged from 0.03683 to 0.07141
on a 0–255 scale. Those averages can hide local errors. Other viewers and
linked texture inputs weren't tested by that comparison.
