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

L1–L3 use the listed segment counts for the tire and rim. The rotor and
hub have separate triangle budgets. Each role needs a primary mesh with
axial depth. L0 keeps all source meshes, including flat drill markings,
wear tracks and lug hardware. At lower levels the tool skips planar
details and ranks the remaining meshes by surface area times axial depth.
It keeps sections weighing at least 10% of the largest within each role
as long as eight segments per section still fit. This lets a separate
disc and raised hat share a budget. A primary section too complex to fit
raises an error.

Between consecutive Y stations, the builder traces inner and outer radii
of the crossing edges. This keeps raised hats and stepped bores. Separate
disconnected drums into individual meshes. Generated surfaces use the
first material of their source and smooth normals with edges above 50°
marked sharp. Spokes and calipers share the remaining budget by triangle
count. L4 replaces the spokes with disks colored by their mean
contribution over the rim opening.

The verifier checks triangle count, part split, pivot, tire width, radius
and lowest point at rest. During a full turn any moving point can line up
with a fixed point at the same azimuth. The verifier compares triangle
bounds in radius and Y, subdividing ambiguous pairs until it can certify
1 mm of clearance. It fails conservatively if a pair is still ambiguous
at 0.05 mm axial resolution. Read `clearance_by_role_m` for lower bounds
for the spokes, rotor and hub at L0–L3 or the caps at L4. The verifier
also requires a clear outboard ray from at least one caliper triangle
center past the rotor and hub at L0–L3.

A 128-square grid looking down −Y measures projected spoke coverage inside
the flange and mean linear base-color luminance with black gaps. Each tier
must stay within 20% of master brightness and L0–L3 within 20% of master
coverage. L4 reports cap coverage. Textures, reflections and the visible
brake behind the spokes need a separate visual check at game distances.
Recheck wheel-to-arch clearance after installation.

Run `blender -b -t 2 --factory-startup --python-exit-code 1 -P engine/factory/sculpt/test_wheel_lod.py`.
