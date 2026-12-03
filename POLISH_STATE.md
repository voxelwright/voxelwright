# Richter K3 (`suv`) Polish & Destruction Handoff State

- **Branch / Commit**: `feature/262-auto-polish-main` @ `3a27277f157489c54883df2ea4f6db0379b6e4b8` (30 files; `v21` + workbench tooling committed, **NOT YET RENDERED**).
- **Scope & Gate**: Perfect **ONLY Richter K3 (`suv`)** until an unanchored independent reviewer scores **BOTH Track A & Track B `>= 9.0/10` with `0 [BLOCKING]`** before scaling to `saloon`/11-car fleet.
- **Persevere-vs-Pivot Gate**: Review #4 (`v18`): `5.2 / 4.3`; Review #5 (`v20`): **`5.5 / 5.0`**. Next step is rendering `v21` + Independent Review #6. If Track A still plateaus `< 7.5/10` due to 2.5 cm voxel silhouette stairs / 6-bit corner quantization, **pivot Track A** to a Hybrid Smooth Hero Mesh (keep 2.5 cm voxel skin + interior for Track B destruction).

## Reference Photos (`.user_uploaded/`)
Base: `/Users/pavlozahynailo/.t3/userdata/providers/antigravity/ac0a3dfd6dddb20962cecff6ee5fe65e19d3923be20e52c5ab52ff877f7e4c32/antigravity-acp/brain/d5368d94-7d6a-4461-a7ef-2d2d1a01828d/.user_uploaded/`
- **Ref 1 (Richter CNC roundel)**: `uploaded_media_0_1796231857702.jpg` | **Ref 2 (Marconi `M`)**: `uploaded_media_1_1796231857702.jpg`
- **Ref 6 (Smoked BMW headlight — louvered amber brow, twin hex U-DRLs, dual chrome projectors)**: `uploaded_media_3_1796244662743.jpg`
- **NFS Heat Studio Refs (A white LED darkroom, B magenta V-wall rear, C side)**: `uploaded_media_0_1796282453176.jpg`, `uploaded_media_1_1796282453176.jpg`, `uploaded_media_2_1796282453176.jpg`

## Fast Bake, Verify & Render Commands (~45 s Loop)
- **Checks (all PASS on `3a27277f`)**: `npm --prefix engine run typecheck && node engine/test/bake-mesh.mjs && node engine/test/skin-clip.mjs && node engine/test/car-destruction.mjs && node engine/test/workbench-tooling.mjs`
- **Fast `suv` rebake (~7.7 s)**: `node engine/sf/cars.mjs /tmp/vw-cars-final --cars suv --primary-only --baked ~/.village/engine/asset-bench/2026-11-28-kill-test/fal-out`
- **Seam audit**: `node -e "import('node:fs').then(async fs=>{const {auditBakedCarSeams}=await import('./engine/sf/trim-guard.mjs');console.log(auditBakedCarSeams(JSON.parse(fs.readFileSync('/tmp/vw-cars-final/suv.json','utf8'))).summary)})"` (current: `liningOnPaintedSeam=302, trimOnPaintedSeam=742`)
- **Warm daemon & reload**: `node engine/sf/workbench.mjs serve --workbench-dir /tmp/vw-cars-final --viewport 1280,720 --idle 3600 --detached` | after TS/WGSL edits: `node engine/sf/workbench.mjs reload --wait` (~8.9 s, no-cache `serve.mjs`)
- **Render `v21` batches**: `node engine/sf/workbench.mjs batch /tmp/vw-richter-podium/batch-v21-podium.json && node engine/sf/workbench.mjs batch /tmp/vw-richter-podium/batch-v21-city-trackb.json` (JSON specs already generated in `/tmp/vw-richter-podium/`)

## What `v21` Changed (Unrendered)
- **Studio & Night Lighting (`main.ts`, `under.ts`, `tube-lights.ts`, `workbench-lights.ts`, `march-shade.ts`, `lights.ts`)**: Fixed contact shadows & wreck scorch stains in darkroom/night (`shadeLight >= 0.94`, `drawShade` on chunks, `throw_ = 0` when `sun.y <= 0.05`); balanced white/black softbox fill + closed tube end-caps; extended `nfs-neon` V-bars to `y=78` + rear magenta fill; damp concrete floor roughness (`0.045..0.42`); pulled night beam `fwdOff` back to remove bumper dead-zone.
- **Exterior Polish & Wheels (`pieces.ts`, `wheels.ts`, `bake-mesh.mjs`)**: Analytical 1-px stamped panel shutlines; polycarbonate lens Fresnel + stronger night projector cores; Ref-6 amber brow micro-louvers & brighter chrome shrouds; drilled/slotted lathe rotors + sculpted metallic caliper; aligned `glassCornerSet` `cMv` (`±0.85`) + `touchesGlass` stride-2 fairing + clamped interior A-pillar `intKeys` near glass; sealed 2-cell `LINING_KIND` wheel-well liner drum.
- **Track B Destruction (`living.ts`, `pieces.ts`, `wheels.ts`, `puffs.ts`, `workbench-vehicle.ts`, `chassis.mjs`)**: Unpowered cleaved nose lamps (`lampMask=[0,0,0,0]` + `drlBoost` gated on `lampPowered` without shattering); sheared bare-steel cut edges instead of black `lining`; cleaner `brokenLamp` + milky laminated `paneCrack` core; corner-biased Stage-1 steam; volumetric sunlit charcoal smoke + flame under-glow; centered level `shatter()` + squashed wreck tires (`ayScale=0.58`, droop `-1.55`); front A-arm/knuckle/strut legs + nose crash-bar backing.

## Top 8 Known Traps
1. **`march.day == 0` kills contact shadows & scorch**: `under.ts` used `march.day` and gated on `alive.things.length > 0`, erasing studio/night shadows AND charred-wreck scorch marks (chunks only).
2. **`voidFade` erases sky elements below horizon**: `evalNeonVWall` in `march-shade.ts` MUST stay outside `sky()` and composite AFTER `voidFade` or the neon V-wall cuts off in mid-air.
3. **`inCabinShell` & `lining` blackening exterior/cut faces**: Never let `!fromSeat` `inCabinShell` overwrite exterior `in.inner == 0u` faces; on cleaved chunks (`detailSpan.x > 0.5`), `filterCarvedSurface` strips smooth words so `in.inner == 1` triggers black `lining` unless handled (`cleavedExteriorPaint` / `cleavedCutSteel`).
4. **Glass `cMv` clamp cliff & HDR sky leaks**: Clamping `glassCornerSet` `cMv` tightly (`±0.36`) against body `±1.42` creates 1-cell window-frame stairs; `carveWheelWells` also punches sky gaps if the wheelhouse liner behind `cut` is < 2 cells thick.
5. **Ephemeral `$TMPDIR` daemon path**: `workbench.mjs` defaults `--state` to `os.tmpdir()` (per-session sandbox dir under T3); if a new shell can't see the daemon state file, pass explicit `--state /tmp/vw-workbench-daemon.json` or re-run `serve --detached`.
6. **Backticks inside WGSL template strings**: Never put backticks in WGSL comments inside `*.ts` (`pieces.ts`, `wheels.ts`, etc.) — `tsc --noEmit` fails silently on broken template literals.
7. **Forbidden `MAT_STEEL | (5 << 8)` sentinel**: `k(STEEL, grey(4))` (`1292`) is reserved by `bake-mesh.mjs` placeholder checks (`test/bake-mesh.mjs:295` fails if `chassis.mjs` uses `grey(4)` with `STEEL`).
8. **Unpowered vs shattered lamps on cleave**: Setting `lampMask = [0,0,0,0]` turns `cornerMask = 0`, which previously triggered `brokenLamp = 1` AND left daylight `drlBoost` glowing; always gate `drlBoost` on `lampPowered` and trigger `brokenLamp` only on deformed/impacted vehicles.
