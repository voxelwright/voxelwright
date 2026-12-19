---
name: car-assembler
description: "The stack under Voxelwright's car assembler (engine/sf/assemble, #1001): the Python venv (CPython 3.13, open3d 0.20, SciPy, NumPy, Pillow, xatlas) and Blender 4.2 LTS, how to make the venv from scratch, how the runner calls each, measured node times, and the traps met moving it from a scratch folder. Load before running the assembler, changing nodes.json or a stage program, or upgrading its Python packages or Blender."
---

# Car assembler stack

Adopted December 8, 2026 for #1001. The assembler is `engine/sf/assemble`: a node list (`nodes.json`), one runner
(`run.mjs`) and the stage programs. Its README says what it takes and writes. This skill covers the tools under it.

## Versions in use

Measured on knz-omarchy, December 8, 2026 (`pip list` in the venv the acceptance run used; `blender --version`):

| Tool | Version | Used by |
| --- | --- | --- |
| CPython | 3.13.18 (uv-managed) | every `python` node |
| numpy | 2.5.5 | every Python stage |
| scipy | 1.18.1 | `ndimage`, `sparse`, `spatial.cKDTree`, `Delaunay`, `optimize` |
| open3d | 0.20.0 | `t.geometry.RaycastingScene` (ray casts in classify, panes, gates), mesh welding |
| Pillow | 13.0.0 | reading views and GLB textures, writing pictures |
| xatlas | 0.0.11 | `reduce_fast.py` (UV atlas) |
| Node (the one running `run.mjs`) with `meshoptimizer` 1.3.0 and `mikktspace` 1.1.1 from `engine/node_modules` | Node 26.12 here | `reduce_dec.mjs`, `reduce_mikk.mjs`, called by `reduce_fast.py` as `VW_NODE` (settings in [mesh-reduction](../mesh-reduction/SKILL.md)) |
| Blender | 4.2.23 LTS | `pack.py` (glTF export), `render5.py` (Cycles renders), `rear_hardware.py` (opt-in `--rear-hardware`), and `reduce.py` (decimate, unwrap, bake) only with `--reduce blender` |

The pins are in `engine/sf/assemble/requirements.txt` (the npm pins are in `engine/package.json`; `npm --prefix engine ci` installs them). open3d pulls in dash, plotly, Flask, nbformat and others; the
stages use none of them.

## Make the venv

```sh
uv venv --python 3.13 ~/.village/engine/assemble/venv
uv pip install --python ~/.village/engine/assemble/venv/bin/python -r engine/sf/assemble/requirements.txt
```

That is the runner's default Python. Elsewhere pass `--python` or set `VW_ASSEMBLE_PYTHON`. The five pins resolve
together on CPython 3.13 (`uv pip install --dry-run`, December 8, 2026). A full install from scratch was not run.
open3d 0.20 also resolves on CPython 3.14, but no stage has run there. Blender is a separate download. The runner
uses `blender` on the PATH, or `--blender` or `VW_BLENDER`. Blender runs its own bundled Python and needs no venv.

## How the runner calls them

- Python stages: `nice <python> -I -B <program> <args>`, with the working directory set to `<out>/work` and `CAR_MM` set
  to `--length-mm`. `-I` drops the program's folder from `sys.path`, so every stage puts its own folder back to import
  its siblings (`glbio`, `open_parts`, `report`, `glbx`, `glbw`, `wheelview`, `meshside`, `glbslice`, `cutlamps`). `-B`
  keeps `__pycache__` out of the checkout: `-I` ignores `PYTHONDONTWRITEBYTECODE`.
- Blender stages: `nice <blender> -b -t 4 --python-exit-code 1 -P <program> -- <args>`.
- Node stages (`fairdark` #976, `hardware` #1970, `core` & `coregate` #1213): `nice <the runner's own node> <program> <args>`, so they import the engine's own modules (`engine/sf/source-fair.mjs`, `engine/sf/coarse-core.mjs`, `engine/sf/core-gate.mjs`) and the built Wasm core (`engine/core/src/bake.rs`) instead of porting them to Python, or wrap optional Blender stages (`hardware.mjs` passes through unchanged without `--rear-hardware` and exports `VW_BLENDER` when enabled). `core` emits `<out>/car-core.json` (10 cm `Body.cells`, zero 2.5 cm fine voxel skin) directly from `car.glb` + `car.json`, and `coregate` writes `<out>/gates/coregate.json` (`no_fine_skin`, `single_component`, `wheels_in_arches`, `mesh_agreement`), which `gate_uncut.py --coregate` folds into `<out>/gate.json` as the `coarse_core` row.
- Uncut reduction defaults to `fast` (panel UVs and tiles) with a global `xatlas` option. Two-mesh reduction has the older `blender` option.
  The runner exports its own Node as `VW_NODE` for Python stages.
- A stage needs current outputs, a matching command key and current inputs, program and `uses` modules. `<out>/work/args.json` records the command for inspection.
  Every game renderer dependency outside this folder also belongs in the factory's outer `assemble.deps`. The factory test checks this.

## Current factory route

Use the [assembler commands](../../../engine/sf/assemble/README.md#the-command) for clean timing and starter drives. The factory runs uncut with `--render packed`. This route needs a built core, Cargo for native fairing, and a WebGPU browser. It skips Cycles. Use `--jobs 1` for stage diagnosis or `--render scene` for the full workbench. Read both reports and inspect the actual packs. Stages overlap, so measure elapsed time through readback separately from the sum of stage times.

## Measured node times

knz-omarchy, December 8, 2026, a forced run from the checkout with the sheet flags and `--baseline`, while other agents'
jobs held the load average at 4 to 10. Times are in seconds:

| classify | wells | wellfix | skinfix | split | reduce | openings | glass | wheels | pack | paintcolour* | paint* |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 14.6 | 4.6 | 1.2 | 8.7 | 3.7 | 118.1 | 11.5 | 15.5 | 2.5 | 0.7 | 4.1 | 4.2 |

| paintcheck | reflection | crease | gateclasses | gate | render | manifest | wheelgate | sheetglass | glassgate | photogate |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 0.0 | 4.3 | 0.7 | 0.1 | 20.2 | 78.2 | 0.0 | 2.2 | 28.8 | 4.7 | 0.2 |

On the uncut route `interior` (the cabin behind the glass, #1214) takes 0.25 to 0.4 s a car and `interiorgate` 0.4 s (open3d ray casts; the Furia, December 9, 2026). `badge` (the brand's emblem as its own mesh, #1373) takes 0.7 s on the Rove and `badgegate` 7 s, most of it `badgeview.py`'s ray-cast pictures and the tangent frames it gets from `frames.mjs` (December 11, 2026). `badgegate.py --selftest` takes about 30 s.

The total is 329 s with the optional sheet node. No node takes 5 minutes; `reduce` (Blender) and `render` (pictures for
people) were 60% of it. (*December 9–10, #976: `paintcolour`, `paint` and `seamfair` (134 s on the Rove) are replaced by
`sourceref` (zebra on the source, 8.8 s) and `normals` (15.2 s at 4096 px / 1.81 mm pitch on the Rove, 16.9 s Patrol, 16.1 s Furia; budget 20 s); a forced uncut Rove run takes ~240 s, `fairdark` 57 s and `render` 70 s of it.) Since #1002 `reduce` runs the fast route by default: 26.9 s on that car and 26.3 s on a second, against 118 s
and 134 s for `--reduce blender` (a forced Rove run at load 6 to 12; at load 40 the same node took 84 s). The table above is the Blender
`reduce` (118.1 s), so the total with the fast route is about 240 s.

`openings` and `gate` were 148 s and 58 s until both loaded the envelope grid once (`dict(np.load(...))`): `np.load` on
an `.npz` returns a lazy file, so every `env['depth']` decompressed the whole grid again, 1,087 times in `openings`
and twice per view in `gate`. Their outputs are identical either way. When a stage is slow, profile it before reporting
its time (`python -m cProfile`); ask whether the time is an interpreter loop, native code on an oversized input, or the
same file loaded again.

## Traps

- The wheel stages assumed a white studio backdrop and a light hub badge on each wheel (foreground `< 235`, the hub a light
  blob enclosed by dark). A generated car on a flat grey backdrop with black wheels gave no wheels and `wheels` failed with
  `KeyError: 'front'` (#1002). The `views` node now owns the backdrop (made pure white in `<out>/work/views/`; only it reads
  `--views`), and `wheelview.py` finds each tyre as an outline circle with no badge. Two traps met building it: the circle
  through the outer ends of the dark rows above the floor reads the wheel well as tyre (297 px for a 185 px tyre), so only
  the lower arc is scored; and a loaded tyre's hub sits a few pixels nearer the floor than its outline radius, so the fit
  lets the outline's bottom fall up to 0.08 R below the floor. `selftest.py` (run by `engine/test/car-assembler.mjs` when
  the venv is present) covers both on a synthetic view.
- Tripo can return a "glassless" body whose windows are closed: solid surfaces painted to look like glass (#1002). The
  assembler did not notice: `split` gave a cabin of 28,545 of 4,998,656 faces (0.6%), `reduce` spent 200 s on it, `openings`
  wrote `{"openings_found": 0, "panes": []}` and exited 0, and `glass` died on `np.concatenate` of an empty list. Cabin /
  faces measured 0.27 to 0.42 on every good body (0.272 car 2, 0.366 the Rove, 0.400 husk5, 0.422 husk4) and 0.0057 on the
  closed one. `split.py` now stops under `MIN_CABIN_SHARE` (0.05) with the share, the floor and what to do, and `panes.py`
  exits non-zero when it finds no opening. The runner removes a failed node's outputs, so the number survives in the
  node's log and the runner's `last line:`. `selftest.py` holds a synthetic open and closed box for it. The fix for the
  stop is upstream: generate the glassless body again, never lower the floor to pass one car.
- `classify.py` and `wells.py` used to write their `classes`, `envelope` and `wells` folders beside the program. Run from the
  checkout, that put mesh-derived files in the repository. They now write to the working directory.
- `glasspanes.py` rewrote the panes' `.npz` and `.json` in place. It also preferred a stale `panes-holefit.npz` left by an
  earlier run, which the scratch script deleted by hand. `panes.py` now writes to `<out>/work/openings/`, and `glasspanes.py`
  reads from there and writes to `<out>/work/`. Each file then has one writer.
- A gate that fails still exits 0. A node stops the run only on a non-zero exit (`paintcheck` exits 1 when the paint bake
  took no texels).
- Several stages had `4600` (one car's length) as a default or a literal. They now read `CAR_MM`, and the runner always
  sets it.
- `photogate.py` loaded a GLB reader from another scratch folder with `exec`. That reader is now the `glbslice.py`
  module.

## Traps (lamp mask, #961)

- The key views are edited copies of the car's source views: they carry wheels, the glassless body does not. `register_view` on a key
  view put the side views 50 mm out (the wheels pull the silhouette fit); against the wheelless mesh views it is 7 to 8 mm.
  `lampmask.py` therefore registers the mesh view to the body and the key view to the mesh view (`cutlamps.to_frame`, the same
  call `glassmask.py` uses; both import it from `cutlamps.py`). Do not write a second registration.
- A vote that leaves a view out is a vote for the other views (#1002): `lampmask.py` casts rays only for texels within 12 px of a key colour in
  that view, so a texel the rear view sees square and calls paint got no rear vote, and a side view's sliver of weight (cos 0.2) painted the
  patrol's deck with tail lamp. `vote_texels` gives each texel that wins a class the vote (value 0) of any view that sees it more squarely than
  every view that marked it. Do not count the more oblique views: the Furia's front key marks its head lamps and its side key leaves them
  paint at 45 degrees.
- The key views are a different size from the mesh views (the Rove's key views 1000 px, its mesh views 836 px): resize the key view to
  the mesh view's size before `fit_frame`, whose scale grid stops at 0.85 to 1.15.
- `car.glb` has one writer, `paintcheck`. `lampmask` writes `car-masked.glb` and `paintcheck` copies that when `--key-views` is given, so
  no two nodes write the same file and the later nodes' inputs stay fresh.
- A mask is a glTF image the standard slots do not use. It is attached as `extras.maskTexture` on the outside material (and named
  `outside_mask`), which Blender and the other glTF readers ignore.
- Alpha is stored as is (255 where reflector); `husk-pack.mjs` inverts it for the pack.

## Traps (uncut route, #1002)

The default route when `--glass` is not given: one sealed mesh with glass and no wheels, the mask map for glass and lamps, the game's wheels from the arches, and the direct 10 cm coarse core (`core` -> `<out>/car-core.json`, `coregate` -> `<out>/gates/coregate.json`). `engine/sf/assemble/README.md` lists its nodes and gate rows (glass IoU, lamps, wheel fit, paint reflection, crease, coarse core, and tail-lamp shape with `--ref-views`).

- The wheel stage reads the arches (`wells.py`: circle fit and the lip edge over the hub) and nothing else; the gate measures the arch edge off the mesh again with its own rays (`meshside.py`). A gate that read the circle would only repeat the stage.
- A circle fit is not the arch on a squared-off flare. The Rove SUV's front circle top stood 22 mm over its flat lip, and its rear trace ran on into the valance corner (a dip at 176 mm, over sill + 40), so the fit came out R 469 and 69 mm low. `wells.arch_run` cuts the trace to one hump; `wheels_arch.py` places the tyre top under the measured lip, not the circle, and does not pin the hub to the circle centre's height.
- uncut1 (a hand run) borrowed another car's per-axle ratios for the wheels (hub 39 and 45 mm under the arch centre, tyre top 87 to 90 mm under the arch, tyre bottoms 25 mm apart front to rear). The accepted two-mesh cars were measured the same way on their photographs: 82 to 102 mm under the arch. They would fail this wheel gate too. The uncut rule is one constant for every car, the tyre top `ARCH_GAP = 0.07` of the arch radius under the lip edge, with the four tyre bottoms in one plane.
- The body's views carry no wheels (it was generated without them). Do not look for wheels in them.
- `--views` on this route is the views the body was made from, which the key views register to (it becomes `--key-mesh-views`). Registering a key view to its own silhouette puts the side views 50 mm out, because the key views carry wheels and the body does not (see the lamp-mask traps).
- `reduce_fast.py --outside-only` skips the cabin part, so the sealed body is reduced once; uncut1 reduced it twice (labels all 2) and took 64 s against 45 s here at load 23, about 27 s at idle. `pack.py --outside-only` and `manifest.py ... uncut` are the same programs as the other route with a flag.
- `zebra.py` reads actual glass pixels from `extras.maskTexture` (R >= 0.5) on uncut cars (and `sourceref` compares on the same mask via `--glass-from`), so `gate_uncut.py` gates both `paint_reflection` and `glass_reflection` within a zebra pixel of the faired source. The paint row failed both uncut cars while the paint carried an 8-bit map (Rove 28.9 / 18.6 mm, limit 15) though the raw draw passes (5.6 / 13.0): a whole code is 0.45 deg and a flat door turns 0.01 to 0.05 deg/mm, so one step moves a reflection line 10 to 45 mm. Two lanes then traded paint against crease with a flat-paint pick and an 8-bit seam resampler; both are gone (#976): see the next section.
- Edge and IoU numbers in `<out>/gates/maskgate.json` compare the mask with the key views, which are edited reference pictures, not photographs; the pixel size (about 5 mm) bounds the edge numbers from below.
- The tail-lamp row of the lamp gate fails on a car whose key sheet marks too little tail lamp (car2nb: 736 px). That is the gate working; fix the key sheet, never the floor.

## Traps (dark paint and the judging renders, #976)

- Before you call a streak "baked into the texture", render the car's albedo alone (Blender workbench, flat light, texture colour): the patrol's white
  "lightning" over its black C-pillar and quarters was not in its albedo. It came from the normals.
- `render5.py`'s clear coat read the low mesh's vertex normals only: Blender's glTF import links the normal map to the BSDF's `Normal` and leaves
  `Coat Normal` unlinked, while the game's coat reads the mapped normal (`engine/page/oracle-glb.ts`). The judging pictures therefore drew
  triangle-sized kinks as jagged white streaks that the game car does not have. `render5.py` now links the map to the coat too. Compare a car before
  and after only with one version of `render5.py`.
- Source fairing fairs normals above the luminance Otsu split only. On a dark car the split puts the whole body under it, so the body keeps the
  generator's crumple (the patrol's source measured 36.9 / 40.9 mm of paint stray; the pale cars' sources 3.4 to 13.7). The uncut route's `fairdark`
  node fairs the class under the split with source fairing's own filters (9.9 / 7.4 mm after). Measure a source with `zebra.py <fair.glb> src <dir>
  --no-nmap --wheels <wheels.json>`: whatever the source carries, every later stage inherits.
- Without the game's tyres in the scene, `zebra.py` and `crease.py` read the empty arches' liner as paint on a dark car (47K of the patrol's side
  crease pixels, half of them inside the arches). `--wheels` puts the default tyres in; `--wells <wells/car.json>` gives the front end (without it zebra assumes the front is x>0).
- One step makes the car's normal map (#976): `normals` (`normalbake.py`) bakes the faired source's geometry normals onto the
  packed car's UVs in the frame the page decodes in (`frames.py` calls the engine's `vertexTangentFrames` through `frames.mjs`;
  no Python port), auto-doubling up to 4096 px until texel pitch is at most 2.0 mm (`PITCH_MM`, `MAX_SIDE`), and writes them at 16 bits (`png16.py`). `engine/sf/husk-pack.mjs` reads that 16-bit PNG and ships it as octahedral 12-bit (as clean as float: 5.9 / 14.0 mm on the Rove, where 10 bits gave 10.7), and the page draws it as `rg16float` with fold-safe trilinear filtering (`engine/page/normal-oct.ts`, #1238). The generator's own normal texture is not read anywhere: it is 8-bit,
  crumpled and carries fake relief (the patrol's livery lettering). Three frames were in use before (MikkTSpace in `reduce_fast.py`,
  unweighted per-pixel frames in `zebra.py`, the page's per-vertex ones), so a gate could pass a map the game draws wrong. Where the
  source normal turns over 3 deg between texels the texel takes the mean over 2 x 2 layout-cast points of its footprint (point-sampled
  at 2K, the door gap and shoulder crease drew beads and dots), and the 1-ring UV chart border gutter is extrapolated into the source
  surface along the closest chart edge's tangent plane before distance-transform fill (copying interior normals across UV seams that xatlas
  places on creases drew bright loops on the Rove's shoulder crease). 15.2 s on the Rove (16.9 s Patrol, 16.1 s Furia); budget 20 s (`budgetS`, the runner fails a node over it).
- `crease.py` and `seamgate.py` take the faired source drawn from its geometry (`--no-nmap`) as the reference, never the packed
  car: the packed car carried the generator's 8-bit texture, so the gate scored closeness to the fault. `seamgate.py` erodes smooth
  paint components by 3 mm before keeping body panels (`>= 0.005 m²`) and scales its dark-gap threshold to the car's paint luminance
  so a dark car's honeycomb grille is not counted as painted creases.
- `zebra.py` and the other gates keep shading normals as float16 in their `.npz`: `arccos` of a dot product near 1 then reads
  1.8 deg on equal normals. Compare with `atan2(|a x b|, a . b)`.
- `zebra.py` skips pixels within 10 mm of a crease, so a jagged highlight running along a character line passes its gate. Look at the renders.

## Refresh when

- open3d, SciPy or NumPy changes a major or minor version. Rerun the assembler on the first car and compare
  `<out>/gate.json`, `<out>/gates/*.json` and `<out>/wheelgate.json`. Ray casts and decimation can move by a face.
- Blender leaves the 4.2 LTS line. The glTF exporter and Cycles bake settings in `reduce.py` and `pack.py` are 4.2's.

## Traps met bringing the Furia and the patrol through the uncut route (#1002)

- `wells.py` traced the arch lip as the lowest pixel within 50 mm of the side's 95th-percentile outboard position. A wide-fendered car (the Toro Furia: flares 130 mm wider than its skirt) has no such pixel under its arch tops, so the trace was flat and `np.nanmax` of an empty run raised. Now a second reading (the largest depth-step-free piece of the side view) runs where the first finds no 450 mm arch, and no arch at all is a plain `wells: no wheel arch found` exit. `selftest.py` builds a wide-fendered body from boxes and a box with no arch.
- `source-fair.mjs`'s mirror check cuts the body at 45% of its height and measures what stands outside the lower side. On the patrol the cut slices the door shoulder: 52 vertices, 3 cells long, 0.3 cell tall, 1.04 cells out, ratio 0.18, called a snapped-off mirror. Under `MIN_PROTRUSION_REACH` (2 cells) it is not judged; pious's real blades (3.0 cells) are still caught. The error now says where (x, y range in cells). No `sourceFix.thicken` was needed.
- The tail-lamp shape row reads the plain reference rear view, the one picture no stage reads; `--ref-views`.
