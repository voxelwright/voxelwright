# Glass glare or washed-out paint

**A wheel looks flat or chalky.** Hold the crop and exposure steady. Move a
narrow light across the spokes with a glossy test sphere beside the rim.
If neither catches a strip, check the light's visibility and placement. If
only the sphere catches it, substitute the sphere material on a copy of the
rim. A returning strip points to the original material's roughness, metallic
input or texture color space. A broken strip on both rim materials warrants
a normals check. The neutral inspection view overrides materials, so run
this probe in a copy of the shaded scene.

**A broad white reflection hides the instruments.** Toggle one softbox at a
time. If the obstruction follows a fill, keep its diffuse contribution and
exclude it from the reflection rig. Valor used these settings on selected
Blender light objects in the studio copy:

```python
fill.visible_glossy = False
fill.visible_transmission = False
fill.data.specular_factor = 0
```

Check the dials through the original glass and the windshield from outside.
Retain a deliberate highlight strip. If the cabin is black, add interior
bounce independently. These controls depend on the renderer.

**Opaque only from inside, even without that fill.** Hoshi's builder replaced
single-pane Fresnel with a transparent/glossy mix driven by the absolute dot
of unit view and normal vectors, increasing reflection toward grazing angles.
The GLB used separate alpha-blended PBR glass. Test both sides in each output.

**Paint loses its contours.** Reduce broad softbox intensity while retaining
narrow reflection strips. One Valor setup used Standard at −1.32 EV. Check
that both paint and grille remain readable. A kink fixed to a panel under
moving strips warrants a surface check. Visual outcomes are builder reports.
