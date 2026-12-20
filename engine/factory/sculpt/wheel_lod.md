# Build a wheel library

Start with one wheel in metres, hub at the origin, +Y outboard and Z up.
The tire should reach its radius along both signs of X and Z within 0.1 mm.
Use solid base colors for the generated surfaces. Assign each renderable
mesh a string custom property `wheel_role` or use its name before the first
dot, such as `Spoke.002`. Include all six roles. The `tire`, `rim`, `spoke`,
`hub` and `rotor` roll. Only the `caliper` stays fixed. Realize instances
and export extras if using GLB with custom properties.

```sh
blender -b -t 2 --factory-startup --disable-autoexec --python-exit-code 1 \
  -P engine/factory/sculpt/wheel_lod.py -- /private/wheel.blend /private/library
```

Choose a new output directory. The tool stages and reopens all five GLBs
before publishing them alongside `manifest.json`. The manifest measures
tire radius, rim flange radius, tire width across the sidewall extremes
(`tread_width_m`) and signed tire midplane Y relative to the hub
(`offset_m`). Every exported mesh pivots at the origin and carries
`wheel_role` and `motion`. Each tier lists the rolling and fixed mesh names.

| Tier | Maximum triangles per wheel | Construction |
| --- | ---: | --- |
| L0 | 50,000 | Evaluated master |
| L1 | 12,000 | 128 segments |
| L2 | 3,500 | 64 segments |
| L3 | 900 | 24 segments |
| L4 | 120 | 12 segments, two solid caps and a fixed caliper box |

L1–L3 turn measured tire, rim, rotor and hub dimensions into surfaces of
revolution using the first material of each role. Spokes and calipers share
the remaining budget by triangle count. L4 replaces the spokes with disks
colored by their mean contribution over the rim opening.

The verifier checks triangle count, part split, pivot, tire width, radius
and lowest point at rest. The 1 mm caliper check uses the minimum axial
separation of each spoke or cap triangle from the entire caliper's Y range.
This bound holds throughout rotation. It can reject dished designs with
overlapping Y ranges even when the parts miss radially.

A 128-square grid looking down −Y measures projected spoke coverage inside
the flange and mean linear base-color luminance with black gaps. Each tier
must stay within 20% of master brightness and L0–L3 within 20% of master
coverage. L4 reports cap coverage. Textures, reflections and the visible
brake behind the spokes need a separate visual check at game distances.
Recheck wheel-to-arch clearance after installation.

Run `blender -b -t 2 --factory-startup --python-exit-code 1 -P engine/factory/sculpt/test_wheel_lod.py`.
