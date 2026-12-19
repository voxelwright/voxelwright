---
name: mesh-reduction
description: "The three libraries under the car assembler's fast `reduce` node (engine/sf/assemble/reduce_fast.py, #1002): meshoptimizer 1.3.0 (simplifier, npm, wasm), xatlas 0.0.11 (UV atlas, Python wheel) and mikktspace 1.1.1 (tangents, npm, wasm). Versions, licences, the calls used and their settings, measured times and quality on two cars, and the traps found (V-flipped UVs for the MikkTSpace basis, the vertex-normal smoothing angle, border locking, lazy .npz loads). Load before changing the reduce route, its settings or budgets, upgrading any of the three, or reusing them for another mesh job."
---

# Mesh reduction

On the uncut route, `--reduce fast` uses `reduce_tiles.mjs` and `reduce_panels.mjs`. Tiled reduction preserves border vertices before the global pass. Projection groups large smooth panels and keeps small disconnected features separate. When the charts cannot pack at 4 mm a texel on the 4 px grid, a second pass packs them on a 2 px grid with the same 2 px padding (#2098: 4,091 charts on one low wide body). Inspect winding, overlap, atlas coverage and the actual reduced phone UVs. Run `npm --prefix engine run check -- --only car-panels` after changing charts or tiles.

Use `--reduce xatlas` on that route for comparison. Both uncut choices defer the normal map to the 16-bit geometry bake. The placeholder in the intermediate GLB is unsuitable for judging highlights. The MikkTSpace bake and the older timings below refer to the split route or earlier measurements.

Adopted December 8, 2026 for #1002. They replace the Blender `reduce` stage (118 s, one Blender process) with
`reduce_fast.py`: one Python process and two short Node calls, about 27 s on the same car. Blender stays behind
`--reduce blender`. The stack under the other nodes (open3d, SciPy, Blender) is in [car-assembler](../car-assembler/SKILL.md).

## Versions and licences

| Package | Version | Licence | Where it lives | Primary source |
| --- | --- | --- | --- | --- |
| `meshoptimizer` | 1.3.0 (npm, wasm) | MIT | `engine/package.json` (exact pin, `package-lock.json`) | https://github.com/zeux/meshoptimizer (its js folder's README) |
| `mikktspace` | 1.1.1 (npm, wasm) | MIT | `engine/package.json` | https://github.com/donmccurdy/mikktspace-wasm; the algorithm is Morten S. Mikkelsen's, http://www.mikktspace.com |
| `xatlas` | 0.0.11 (PyPI wheel, CPython 3.13, manylinux x86_64) | MIT | `engine/sf/assemble/requirements.txt` | https://github.com/mworchel/xatlas-python over https://github.com/jpcy/xatlas |

`npm --prefix engine ci` installs the first two; the assembler's Python needs the third (`uv pip install -r engine/sf/assemble/requirements.txt`).
The runner gives the Python stages its own Node as `VW_NODE`, so the Node that runs `run.mjs` is the Node that loads the wasm.
Both npm packages are wasm with no native build. xatlas ships a compiled wheel; a platform without one needs a C++ toolchain.

## The calls, and why these settings

All measured on the Rove (3.64M-face outside part, 1.83M-face cabin; knz-omarchy, 32 cores, load 7 to 20) in the spike
`~/.cache/vw-fastcar/speed1/reduce/report.md` (rounds 1 to 5) and in the node's own run.

| Step | Call | Settings | Why |
| --- | --- | --- | --- |
| Decimate to 300K (outside) and 8K (cabin) | `MeshoptSimplifier.simplifyWithUpdate(idx, pos, 3, nrm, 3, [w, w, w], null, target * 3, 1.0, [])` on the welded part | `w = 0.01` normal weight, target error 1.0 (the triangle target decides), no flags | `simplify` keeps vertices on source positions: deviation p99 1.58 mm. `...WithUpdate` places them at the quadric optimum: 1.14. `Regularize` made it worse (2.96). `LockBorder` made it worse. `simplifyWithAttributes` closed borders and drifted further |
| Finish the outside to 60K | open3d `simplify_quadric_decimation(60000)` on the 300K result | none | meshoptimizer alone cannot reach p99 0.8 mm even at 72K triangles (0.83); the quadric from 3.6M takes 21 to 29 s (1.00 mm); from 300K it takes 1 s (0.78 mm). The two stages are what reach the gate |
| Fit | Not a library: `fit()` in `reduce_fast.py`, 1.5M area samples, closest point on the low mesh, sparse least squares, Laplacian and identity regularisation 1e-3, **open-border vertices locked**, 3 rounds, hits kept only within 4 mm and 60 degrees | | p99 0.78 to 0.55 mm. Free borders were no better (0.91 vs 0.88 in the first fit) and move the lips the glass gate reads |
| Unwrap | `xatlas.Atlas().add_mesh(P, I)`, `generate(ChartOptions(), PackOptions())`, then `atlas[0]` gives `(vertex mapping, indices, uvs in 0..1)` | `PackOptions.resolution` = texture size, `padding` 4 (2048 px) or 2 (1024 px), defaults otherwise | Outside 60K: 4.2 to 4.6 s, 1,707 charts, 47K vertices after seams, texel 3.8 mm (Blender Smart UV: 5.9 s, 4.07 mm). `max_iterations=1` and no brute force did not help. xatlas is single-threaded |
| Tangents | `generateTangents(positions, normals, uvs)` from `mikktspace`, on **de-indexed** arrays, one entry per triangle corner | 0.2 s for 60K | The result is a vec4 per corner; the node sums the corners at each vertex and takes the sign of the sum of w |

Weld first (positions rounded to 1e-6, as `remove_doubles`), because meshoptimizer collapses only through shared vertices and the
source is a triangle soup with split normals.

## Traps found

- **MikkTSpace on V-flipped UVs.** Blender reads a glTF's UV with V flipped, then builds MikkTSpace. Measured by decoding the reference's
  baked map on the reference mesh and comparing with the high normals: MikkTSpace on the glTF's own UVs, median 12.9 degrees and p90 69
  (no better than no map); MikkTSpace on `1 - v`, median 1.39 and p90 24. The node flips V before `generateTangents`, builds
  `B = sign * (N x T)` and encodes with green +Y. Another basis bakes a map every other consumer reads wrongly, most at the chart borders.
- **The vertex-normal smoothing angle.** A clear coat reflects the interpolated vertex normal, not the normal map. Each low vertex takes
  the mean of the high normals at a 28-point lattice over its faces (same layer only), then 8 rounds of 1-ring averaging **only over
  neighbours within acos(0.8) = 37 degrees of the vertex's own normal**. With no smoothing the tail lamp, door handle and tailgate draw thin
  white lines inside triangles (round 3). With a 60 degree limit the rounds walk a vertex round the bumper bend by 30 to 51 degrees and a
  bright wedge appears (round 4). 0.9 loses the lamp fix; 0.7 brings the wedge back. 0.8 is the measured balance, not a theory.
- **Vertex normals by least squares on the uncut route (#1002).** The paint there carries no normal map (an 8-bit delta steps a reflection line 10 to 45 mm on a flat door), so the vertex normals are the paint's shading. `NMODE=ls` (the default with `--outside-only`) solves for the welded vertex normals whose barycentric interpolation over each face best matches the high normals at the 28 lattice points (normal equations of 3x3 blocks, `splu`, a 1e-3 ridge), then the same 8 gated rounds. Measured on the Rove, no map (side / front34 mm, limit 15): 8 rounds of the mean 12.2 / 15.2, 24 rounds 8.2 / 10.7, 60 rounds worse on front34; least squares with 0 rounds 26.8 / 28.9 (it fits the lattice noise), 4 rounds 14.7 / 14.3, 8 rounds 12.9 / 13.0, 16 rounds 10.1 / 11.8. More rounds help the no-map number and flat paint stops following (the paint edge's base-map band is the floor, about 14), and they cost crease, so 8. The two-mesh route keeps the mean.
- **The closest point on the high mesh is the wrong layer on lamps and thin gaps.** Rays go both ways (out 0.003, in 0.012 source units) and
  a hit counts only where the high normal is within 60 degrees of the low normal; up to four passes re-cast past a rejected hit. Without it a
  white smear sat on the tailgate above the bumper (154 cm2, the gate's colour-patch row).
- **meshoptimizer merges what the cabin keeps apart.** The cabin's 15 pieces become one (Blender kept them separate); the cabin-bare row
  moved from 1,361 to 1,586 rays and stays a row both routes fail.
- **Per-vertex tangents on 3.6M triangles** took 4.1 s with `np.add.at`; `np.bincount` and only the faces around vertices a texel hit make it
  under 1 s. Do not write `add.at` loops on the high mesh.
- **`np.load` of an `.npz` is lazy**: each `env['depth']` decompresses the file again. Read it once with `dict(np.load(...))` (see the
  car-assembler skill; the same trap sat in `openings` and `gate`).
- **Scale in the fit.** The fit's 4 mm cutoff needs mm per source unit. The spike hard-coded the Rove's 4690.09; the node derives it from
  `CAR_MM` over the longest side, the way `reduce.py` does.
- **Do not use `reduceSoup`** (the repository's decimator): both parts are open shells, so it takes its uniform-grid clustering fallback,
  which welds the two sides of thin panels.
- A normal bake has to be judged against the high mesh, not against the Blender reference: the reference has a bumper wedge and squiggles of its own.
- **`Permissive` draws what lies between charts** (#1818, `engine/sf/husk-pack.mjs`). It lets a collapse cross a UV seam, and the triangle
  then samples everything between the two charts: blue paint in black inserts. 398 faces, 1,602 cm² on the Hoshi's phone mesh. Use it
  only below the count where the mesh stalls without it.
- **A reduced mesh needs its normal map rewritten** (#1818, `engine/sf/normal-carry.mjs`). A collapse keeps the corner's old normal, so a
  corner from a groove tilts the whole panel it ends up on. With the full mesh's map 5.8% of the Hoshi's body shaded over 20 degrees off,
  0.4% after the rewrite. Recomputing the corner normals instead barely helped.
- **A flat-coloured swatch is the cheapest thing to collapse.** Trim that takes its colour from one texel has no UV error to slow a collapse,
  so whole badges go first. Lock the smallest swatches.
- **Thin sheets change places** (#1818, `engine/sf/trim-settle.mjs`). A lens, its black surround and the paint lie about a millimetre apart, and
  a reduction moves each by as much, so black wedges cut through clear lamps. More triangles did not cure it: at 11,500 for the trim 3.7% of
  it still showed the wrong colour, 2.9% when cut from the full level and not from the GLB, under 2% once corners moved back into order.
- **Give trim and shell their own weights.** Loose normals (0.03) suit trim, but on the shell they left a black speck on the hood and stray
  lines on the windscreen.

## Measured, one process (December 8, 2026)

Rove, load average about 11: load 1.2, weld 1.0, split 2.2, meshoptimizer 7.8 (both parts, incl. Node start), quadric 1.1, fit 4.9,
unwrap 4.2 + 0.2, normals 1.7, MikkTSpace 0.2, outside maps about 5, cabin about 1: 32 s. Rerun at load 6 to 12: Rove 26.9 s, car 2 26.3 s
(Blender, same cars: 118 s and 134 s). Inside a full run at load 40 to 45 the same node took 84 s (Rove) and 114 s (car 2): it is CPU-bound and
shares cores, so quote its time with the load. The spike's separate processes took 41 to 68 s. Maps are byte-identical on a rerun.
Peak memory was not measured per process; the run fit beside other jobs with 6 to 9 GB free.

Gates against the Blender route on both cars: no pass row flips to fail; deviation p99 0.74 to 0.55 mm (Rove) and 0.73 to 0.54 (car 2), car 2's
max 2.1 to 3.6 mm; the Rove's zebra verdict FAIL to PASS. The tail-lamp inner end, lower front bumper and grille still draw a few bright
lines the high mesh does not have, as the Blender route does in other places; no check catches them yet (the spike's crease detector is not in the repository).

## Not verified

- Other platforms: no xatlas wheel check on macOS or Windows; meshoptimizer from Rust (`engine/core`) was not tried.
- `PackOptions.bruteForce` and `blockAlign` at quality settings above the default (the spike tried `max_iterations=1` only).
- A decimator that meets p99 0.8 mm without the quadric stage: none found. `simplifyWithUpdate` plus `Sparse` or `Permissive` flags were not tried.

## Refresh when

- Any of the three changes version: rerun two cars and compare the run's gate files, the gates folder and the renders. The decimation
  is deterministic on one version; the node's maps were byte-identical on a rerun.
- The glTF importer or the game's tangent rule changes (the normal map is baked in MikkTSpace on V-flipped UVs).
- A car needs a different budget (`OUT_TRIS`, `CAB_TRIS`): the outside's meshoptimizer target is 5x the budget.
