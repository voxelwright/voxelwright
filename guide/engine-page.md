---
title: The page
description: The browser side of the engine. Sectors live on the GPU, a ray is marched per pixel, and everything else draws over that.
---

`engine/page` is the browser side of [the engine](/engine). It keeps sectors around the eye in a paged GPU brick pool, draws the world by marching one visibility ray per pixel in WGSL, and composites dynamic geometry, characters, vehicles, weather, and hardware UI over that picture. It uses raw WebGPU with no framework or bundler: `engine/serve.mjs` serves TypeScript directly using Node type stripping with `Cross-Origin-Embedder-Policy: credentialless` so cross-origin isolation stays active while embedded media loads locally. Start it with `npm run serve` (in `engine/`) and open `/city`.

The [game client](/voxels-world) supplies gameplay through `startGame`. Development, live SF overlays, and unbundled builds serve engine modules under `/page/` alongside `/games/` and `/kits/`, rewriting relative imports so stateful modules load once.

San Francisco, the generated town, and the standalone player run exclusively on the unified `4³` paged Sparse Brick Volume (SBV) renderer (Phases 1–5 live; Phase 6 GI remains quarantined post-v1 behind `?gi_phase6=1`). A single GPU cell reader (`pagedLeafWgsl` in `engine/page/paged-bricks-wgsl.ts`) serves visibility, reflections, sky visibility, surface caches, smoke, particles, and sculpting. The lean browser core omits sports physics, while the developer build retains sports exports for court and rollback checks (`games/voxels-world/test/feature-cuts/compatibility.test.mjs`).

## Core runtime highlights

- **Corridor streaming & near-cascade grids.** Surveyed SF uses asymmetric near-cascade grids (`[16,8,16]` L0, `[20,8,20]` L1, `[16,8,16]` L2 on desktop; `[16,8,16]` L0, `[20,8,20]` L1, `[12,8,12]` L2 and `[8,8,8]` L3+ on phone) so L0 spans at least 48 m and L1/L2 span at least 100 m in every direction without inflating coarse memory. Every ~60 ms the road predictor updates a 250–400 m driving corridor and probes two junctions down forks within 150 m. Sector makers stage outer columns and vertical halo sectors, short-circuit unedited underground Bay sectors to uniform earth, and check coordinates, height range, edits, and core generation before reuse. The mover keeps the nearest four fine collision tiles and ingests furniture independently of sector completion. Starting a race caches the corridor in the content-addressed store, waiting for at most 40 MB before countdown ([keeping a Place](/sf-release#keeping-a-place-on-the-device)).
- **Line of sight.** Both the Bay Bridge intro and free-roam police query `world_los` for occlusion: glass, foliage, and water remain transparent while solid walls block sight until an edit opens a gap.
- **Hardware UI & input ergonomics.** The browser submits the world encoder before drawing the hardware UI so a hardware shader failure never blanks the rendered frame. Steady-state HUD plates composite straight into the primary swapchain via scissored retained blending (`rg11b10ufloat` `hw-ui-incident` guide target when renderable), while raised modals (Settings, report window) fall back cleanly to CSS. The radial weapon wheel renders over plates in the same submission through refractive glass. On portrait phones (`>= 375` px), Phone and Settings sit above Horn, Radio, Camera, and Exit while driving; narrower phones use two rows of three, and the docked phone preserves 48 px of road visibility above the car. In the F8 report window, pins map to full-picture coordinates, `Shift+Enter` adds a newline, and `Enter` submits.
- **Walk-in shops & breakable storefronts.** In solo play, `walkin-interiors.ts` fits food and grocery interiors to nearby street frontages once terrain tiles and resident L0 sectors (`World.isBoxReady`) arrive, keeping up to 8 active rooms on desktop (4 on phone) within 46 m / 24 m (evicting past 56 m / 38 m; extended for active pickups). Rooms build on foot one at a time in 120,000-cell slices with furniture staged up to 8 modules and 96 KiB per frame, caching built shells (24 MB desktop, 2 MB phone) and exposing `pushOutFoot` geometric separation alongside props and cars.
  - Where a shopfront has a real-voxel display recipe (`shop-front.ts`, `shop-joinery.ts`, `?shopWindows=1`, up to 12 desktop / 3 phone), recessed doors, glazing, mullions, `DISPLAY_LAMP` bulbs, and stock are carved as real breakable cells; panes shatter as a sheet and remain out across reload/re-stream, and permanent cuts reconcile cleanly across worker loss, core swaps, and phone memory pressure. `interior-blueprint.ts` and `sf-resident-roster.ts` assign contextual specialist models (barista, street chef, bodega clerk, DoorSmash rider) to venues.
- **Sidewalk furniture & prop breakage.** `neighborhood.ts` places café tables, chairs, produce stands, and joinery in 1 ms frame slices (`slices.ts`) on exact `pavementAt` (`surface4_at`) heights while respecting neighbour clearances, entrance openings, and 45 cm seated heights (`SITTER_OUT`). `prop-breakage.ts` and `street-goods.ts` break café sets, boards, crates, and planters under vehicle impact (steel planters slide as heavy bodies; brick planters carve in place) while returning calibrated deceleration through `alive.kick` without spinning the car.
- **Free-roam dares & records.** `free-roam.ts` and `free-roam-records.ts` (`vw.free-roam.v1`) track street dares, speed traps, and timed North Beach deliveries (`north-beach.ts`, `street-records.ts`), pinning destination roads until the car settles (`Living.asleep`) and merging completed runs/ghosts across tabs.
- **Settings & upscaling.** The landing view gear opens Settings before play. Settings exposes TSR and Spatial upscaling presets (`auto`, `native`, `quality`, `balanced`, `performance`), Dynamic Resolution, Sharpness, Motion Blur, and look effects; when Dynamic Resolution is OFF, preset changes keep the governor strictly pinned off across reloads, while `?scale=` pins resolution for a visit.

## Concepts

### Paged world, slots, and streaming

- **Box & slot state** (`Level` in `engine/page/world-slots.ts`, used by `engine/page/world.ts` and sibling modules `world-{types,pillars,edits,frustum,ingest,lifecycle,dispatch}.ts`). Each cascade level is a fixed toroidal grid of sector slots centred on the eye (L0 = 10 cm cells; each coarser box doubles cell size and reach). `Level` is the sole writer of slot state (`MISSING`, `QUEUED`, `FLYING`, `READY`, `STALE`, `STALE_FLYING`) via zero-allocation typed-array transitions (`queue`, `dispatch`, `claim`, `awaits`, `abandon`, `invalidate`, `publish`, `restore`, `vacate`). Answers land only while `awaits(slot, id)` holds, dropping obsolete or evicted replies cleanly.
- **Maker jobs** (`engine/page/world-jobs.ts`). `JobLedger` assigns ask IDs, tracks build epochs (`firstCoreAsk`), cancels in-flight look-ahead jobs across core swaps or Studio releases, maintains per-maker `busy` counts, and backs off columns on `postMessage` errors without losing the maker.
- **Bay streaming & holds** (`engine/page/bay.ts`, `engine/page/bay/*`, `engine/page/bay-tiles.ts`). Each page, worker, or server import owns its own stream (`manifest.ts`, `packs.ts`, `tiles.ts`, `fetch.ts`, `storage.ts`, `cook.ts`, `tile-cache.ts`, `fixtures.ts`, `workers.ts`, `worker-port.ts`, `prepare.ts`, `ingest.ts`). `createTileHold` manages ref-counted raw tile readers, sticky pins, and budget eviction; `createFixtureLedger` tracks content-hashed street fixtures so `saveCooked` rejects stale hashes; `bay/residency.ts` guarantees `waiters` and `unpin` release cleanly on throws (`engine/test/world-ownership.mjs`).
- **Paged brick pool & upload ring** (`BrickPages` in `paged-bricks.ts`, `SectorUploadRing` in `sector-upload.ts`). A single GPU storage buffer (`trees`) holds the unified paged `4³` SBV brick pool owned by `paged-worker.ts`. Sector and brick patches stage through a triple-buffered ring (`SECTOR_RING_SLOTS = 3`), coalescing contiguous offsets under a per-frame byte budget (`1.5 MB` desktop, `768 KiB` phone) flushed before `boxes` publishes updated roots. A stationary single-sector edit writes only four words in its column; moved boxes or GPU-predicted levels upload a full root table.
- **Per-sector `UNREADY` fallback & voxel-to-far handover** (`world.ts`, `march/globals.ts`, `march-trace/{core,vis}.ts`, `march/wgsl-lib.ts`). Unbuilt sectors carry `UNREADY` (`0x80000000`) with mask bit set and column roof at box top so primary and beam rays walk each box whole (`reachOf`) and fall through to the next coarser box only at unbuilt columns instead of truncating the entire L0 box (`stream-reach.mjs`, `stream-unmade-frame.mjs`). Across the ±50 m voxel-to-far band around 500 m (`ditherReach` / `HANDOVER`), primary visibility and `far.ts` share a per-frame Halton-rotated Interleaved Gradient Noise threshold so TSR/TAA blends the handover into a smooth cross-fade (collapsing to a hard line when TAA is off; `?farnoise=still|hard` for A/B). Sparse flat-fill skips `handoverBand` pixels, and `far.ts` calls the marcher's shared `surfaceAir` so height haze and aerial perspective match seamlessly across the seam.
- **High-speed traversal & OPFS caching** (`stream-traversal.ts`, `sun.ts`, `survey-scheduler.ts`, `far.ts`, `bay.ts`, `world.ts`).
  - *Toroidal sun strip invalidation:* `SunMaps.age` projects `World.movedShifts` via 2D zonotope SAT in sun `(u, v)` space to age only newly wrapped shadow strips on smooth motion, reserving full cascade invalidation for teleports.
  - *Off-rAF survey scheduling:* `createSurveyScheduler()` runs `roadFinish`, `roadField`, and `wallField` Wasm updates in post-submit `setTimeout(0)` slices with double-buffered staging and at most one GPU upload per frame.
  - *Velocity-biased clipmap centering & road priority:* `ClipmapCenterBias` shifts L0–L1 origins forward up to 28% at speed (`±3` sectors clamped, decaying on braking/J-turns). Above 25 m/s on desktop, visible L0 columns within 32 m and along the forward road rank ahead of flanks (192-column plan, up to 2 MiB upload ring slice); on phones, visible columns within 24 m and 20 m of the path rank ahead of skirts (64-column queue, 2 makers × 2 columns).
  - *Breadcrumb hysteresis & turn-burst bandwidth:* `BreadcrumbTrail` pins traversed L0–L2 columns and Bay tiles for 14 s (`BREADCRUMB_TTL_MS`) for instant 180° turns; `TurnBurstController` activates a 400 ms burst above `|yawRate| > 1.8 rad/s`, pausing `.far` band-1/2 fetches and rear-hemisphere baking while cancelling stale rear asks (`stream-r2.mjs`).
  - *Local OPFS caching:* Unhashed `/bay/tiles/` support optional index hashes, bounded `localStorage` HTTP validators (`304 Not Modified`), and `sha256(raw)` OPFS cooked `BAYC` lookups before invoking `bay-cook` (`stream-r3-cache.mjs`).

### Deferred visibility-buffer ray marcher

The marcher (`march.ts`, `march-trace.ts`, `march-shade.ts`) splits traversal, lighting, and shading into decoupled passes to keep shader compilation fast and register pressure low.

- **Pipeline chokepoint, registry, and honest boot gate** (`engine/probe/gpu.ts`, `engine/page/pipeline-registry.ts`, `games/voxels-world/places/sf/main/{boot-gate,pipelines}.ts`).
  - `installPipelineChokepoint` wraps `GPUDevice` pipeline creation once (`gpu.pipelines`), routing all render and compute pipelines through `pipeline-registry.ts` with mandatory `warmPhase` (`boot` | `first5m` | `upgrade` | `idle` | `lazy` | `studio`) and deterministic WGSL (enforced by `scripts/pipeline-registry-lint.mjs`).
  - Critical boot passes launch `create*PipelineAsync` concurrently with `getCompilationInfo()` (`withShader`). `compileSlotsFor` bounds concurrent compiles (4–8 total / 2–3 heavy march shaders on desktop; 2 / 1 on phones and Safari) so lightweight passes never starve behind `march-shade`.
  - `createBootGate` holds the loading cover through **World & collision**, **Fleet meshes**, and **Shaders & warmup**, running two hidden warmup frames behind the cover (exercising `boost`, `tracers`, `explosions`, `glass`, `rain`, `tracks`, `puffs`, `pieces`, `husk`, `debrisShards`, `gpuParticles`, and `-vel` pipelines plus the underwater dive pair), draining `onSubmittedWorkDone()`, and sealing the chokepoint (`markShadersReadyFinal()`) before handoff. Post-dismiss non-studio compiles emit structured `latePipelineCompile` telemetry.
  - Pipelines with a compatible stand-in compile asynchronously as `'upgrade'` passes behind play (`?shader_upgrades=0` disables; disabled on Safari). Night openings pass `lightOpening` at boot so the active lamplight shader warms behind the loader. During gameplay, `sculpted-car-worker.ts`, `mip-pictures.ts`, and `stored-bytes.ts` offload car GLB fetch/measurement, character mip scaling, and pack verification onto idle-reclaimed workers (`idle-worker.ts`, 3 s idle stop).
  - `march.shadeDrawn.key`, `requestedKey`, `requestedState`, and `whenWarm()` expose live pipeline swap state; `cold-boot.mjs --dist <dir> --built` benchmarks cold driver-cache startups.
- **Pass 0 — 1/4-res conservative beam pre-pass (`march-trace.ts`, `cs_beam`).** `@workgroup_size(8, 8)` into grow-only `r32float` `beamDepth` at `ceil(w/4) × ceil(h/4)`. Marches conservative cones inflated around tight AABBs and pulled back ≥ 2 cells to skip empty sky/air without clipping wires or roof edges; skipped on debug/underwater views and `?beam=0`.
- **Pass 1 — Compute visibility (`march-trace.ts`, `cs_vis` or 3-stage compacted `cs_vis_coarse` → `cs_vis_flat` → `cs_vis_edges`).** Reads the 2×2 minimum of `beamDepth` as `t0`, applies Halton(2, 3) ray jitter when TAA is active, and runs a single low-register `march()` loop (28 loop-carried scalars; one call per leg across fine cells, far-model skips, and up to 4 glass panes) writing `vis0` (`rgba32uint`: hit cell + packed kind/level/face/flags) and `vis1` (`rgba32float`: hit `t`, pane metadata, step count).
  - With `BUDGET.sparseVis = true` (desktop, tablet, and all phone tiers), `cs_vis_coarse` traces 2×2 coarse rays, `cs_vis_flat` performs `5×5` shared-memory same-plane fill and compacts silhouettes into `edgeListRW`, and `cs_vis_edges` dispatches indirectly across a 2D `EDGE_WG_X = 32768` grid (supporting 4K+ frames within WebGPU's 65,535 workgroup limit). `march.pick()` traces one ray through the already-compiled `cs_vis` pipeline into a 1-texel readback without compiling variants or touching `vis0`/`vis1`.
- **Pass 1.5 — Half-res GTAO, shared G-buffer, Voxel GI + SVGF, and ReSTIR-DI (`gtao.ts`, `gi-world.ts`, `gi.ts`, `restir.ts`).**
  - *GTAO (`gtao.ts`, `?gtao=0`):* Half-res compute GTAO reads `vis1.x`, `vis0` face bits, and `visSurfTag` plane IDs directly (~0.1–0.3 ms) with 1-cell ground slope-riser smoothing; desktop/tablet run 2 horizon steps + temporal plane-ID accumulation (`BUDGET.taaMeta`), while phones stay spatial-only (3 steps, zero history).
  - *Shared half-res G-buffer (`cs_refl_classify` / `march-surface`):* Populates half-res normal+linearZ (`rgba16float`), velocity (`rgba16float`), 2-layer `rgba8unorm` material+albedo (`visSurfTag` + cascade LOD code), and `r32float` reversed-Z depth directly in compute from the already-loaded `vis0`/`vis1` texels (staying within WebGPU's 4-storage-texture limit). `march-half-gbuf` is only compiled if requested (`?cs_surface_gbuf=0`, `?legacy_half_gbuf=1`, or quarantined Phase 6 GI). GI and ReSTIR read depth through an `unfilterable-float` layout accepting either `r32float` or `depth32float` without conversion.
  - *Voxel-native 3D clipmap GI + SVGF (`gi-world.ts`, `gi.ts`, High/Ultra, `?gi=0/1`):* Voxelizes the active paged SBV world (through L4 and below the far-model skip level, including coherent lit windows `242..255` and flames) into three toroidal `64×32×64` cascades (`0.8 m`, `3.2 m`, `12.8 m`), shifting overlapping slabs via `copyTextureToTexture` (`planGiSlabShift`) and amortizing Z slices across cascades (cascade 0 every call, cascade 1 odd calls, cascade 2 every fourth call, tracking skipped 64-bit Z masks; `--paired giCascadeStride` for A/B). Runs 1-spp cosine-weighted hemisphere tracing (`traceClipmapDDA` with f64-wrapped `traceBase`) + temporal and 3-pass `visSurfTag`-guided à-trous SVGF denoising; also exposes `GI_SPECULAR_WGSL` (`sampleSpecularGI`) for glossy reflection cones and optional demand-activated gather (`?gi_demand=0`, `GI_MAX_ACTIVE_CELLS = 16,384`, indirect worklists).
  - *ReSTIR-DI (`restir.ts`, High/Ultra when active local lights > 0, `?restir=0/1`):* Clustered RIS + temporal and Pairwise-MIS spatial resampling using real paged-brick raymarching (`restirOcclusionWgsl`), `visSurfTag` edge-stopping, depth-consistent reprojection, and albedo-demodulated diffuse + specular output (`12` candidates / `3` neighbors / `20`-frame cap on desktop; `8` / `2` / `12` on phone, scaled above 60 Hz). Skips cleanly at `0.00 ms` when 0 local lights are active. Optional `?restir_fold=1` (slice R3a, off by default) folds ReSTIR diffuse into GI's filters and ReSTIR specular into `cs_refl_denoise_lamps`.
  - *Phase 6 GI (quarantined post-v1, `?gi_phase6=1`, desktop High/Ultra only):* Adds 256-bin wavefront secondary-ray sorting (`secondary-rays.ts`), 6-axis NAADF coarse brick acceleration (`secondary-accel.ts`), and 32-bit WebGPU SHaRC + Split Radiance Cascades (`sharc-gi.ts`) with zero default-path VRAM or compile coupling.
- **Pass 1.6 — Compacted material-split reflections (`march-trace.ts`, `march.ts`, desktop/tablet `med`+, `?split_refl=0`).** `cs_refl_classify` scans half-res 2×2 Bayer tiles and compacts only reflective/glass/water/wet-puddle/rough-GGX tiles into `reflListRW` + indirect `reflArgsRW` (0 workgroups on matte scenes); `cs_refl_trace` traces mirror or R2-rotated rough GGX rays against the paged SBV pool and Hillaire Sky LUTs; `cs_refl_denoise` runs a 3×3 `visSurfTag` bilateral spatial filter + virtual-depth (`hit.t + reflT`) temporal accumulation. Optional `?rough_refl_clipmap=1` (slice R5, off by default) shades rough hits (`roughness >= 0.14..0.18`) from the GI clipmap via `radianceAt(p, n)`.
- **16×16 disjoint shade-class tile spans (`march-shade/shade-class.ts`, `tile-lists.ts`, slices S5/S7b).** When `cs_refl_classify` runs, each 8×8 half-res workgroup classifies its 16×16 full-res pixel tile via `shadeClassOf`, reduces a 5-bit mask with workgroup `atomicOr`, and writes its disjoint bucket (`0` mixed/clear fallback; `1..4` pure `sky`, `ground`, `wall`, `soft`) into linear `tileGridBuf` with zero global atomics; `cs_shade_tile_spans` (`workgroup_size(256)`, dispatched `(1, 1, 1)` in the same compute pass for viewports up to `16,384 × 4,096`) then coalesces contiguous same-bucket horizontal runs in strict top-to-bottom, left-to-right scanline order into packed spans (`tx0 | ((spanLen - 1) << 10) | (ty << 20)`) and 80-byte `DrawIndirectParameters` in `tileArgsBuf` (`?tile_lists=0` or `tileListsOff` skips emission for paired costing).
- **Tiled class shading (`march-shade/finish.ts`, `march/pipelines.ts`, `march/draw.ts`, slices S7a/S7b).** `@vertex fn vsTile` sits beside full-screen `vs`, reads `@group(0) @binding(11) var<storage, read> shadeTileLists` (4-byte dummy when inactive so monolith and tiled passes share `shadeLayout` with zero new fragment bindings), and expands each packed horizontal span to exact clipped NDC bounds. Five disjoint class pipelines (`0` fallback/mixed+clear; `1..4` pure `sky`/`ground`/`wall`/`soft` with `CLASS_EXACT = true`, `CLASS_CHECK_DISCARD = false`) warm strictly as `warmPhase: 'upgrade'` behind `takesUpgrades(device)` (`+0` boot/loader pipelines; capped to `<= 2` active/neighbour variants = `<= 10` pipelines). Once all 5 pipelines for the active shade variant are ready and `cs_shade_tile_spans` emitted this frame's spans, `march-shade` binds groups 0–3 once inside the same single render pass and runs 5× `drawIndirect(tileArgsBuf, b * 16)` (reporting `march.shadeDrawn.tiled = true`), falling back cleanly to monolith `draw(3)` otherwise or under `classShade` in `engine.off` (for `shade-class-parity.mjs` and `scripts/frame-ledger.mjs --paired classShade`). Governor shed steps `giOff`/`restirOff` preserve the active shade key via zero fallback views and `shadeExtra.moonshotInfo.zw` (`shade-class-pipelines.mjs`).
- **Pass 2 — Deferred PBR shading (`march-shade.ts`, `fs`).** Fullscreen pass (strictly `@group(0)..@group(3)`) consuming `vis0`/`vis1`, `gtaoTex`, `giTex`, `restirTex`, and `reflTex`, solving shared half-res bilateral weights once per pixel (`computeHalfBilateral`, `--paired wgsl:SHARED_UPSAMPLE=false` for A/B) and separate Bayer bilateral weights for split reflections.
  - Compile-time `override` flags specialize pipelines cleanly (`MIRRORS`, `SPLIT_REFL`, `INLINE_REFL`, `SUN_SHADOW_TRACE`, `USE_STUDIO_PODIUM`, `USE_GTAO`, `USE_CLUSTER_LIGHTS`, `USE_GI`, `USE_RESTIR`, `USE_VOL_CLOUDS`, `AUTOTILE`, `TERRACE_SUN`, `FAST_SHADE`, `UNDERWATER`, `FAR_MODEL`, `FOGGY`, `NIGHT`, `LOCAL_OCCLUDE`) and use `vec3<f16>` intermediates when `gpu.canF16` is enabled.
  - Evaluates 32-bit `SurfaceAttr` and `.vxshader` deferred surface micro-detail (`deferred-surface-material.ts`), directional 6-face SGGX cascade mips (`paged-cascade-mips.ts`), `sunlitSoft` variable-penumbra sun shadows + wind-synced `canopyLeafDapple` leaf-shadow flecks on foliage-shaded ground (`<= 80 m`, gated under `HAS_TREADS` before dynamic trunk/vehicle shadows) + 2-cascade dynamic shadows, foliage/awning backlit SSS, Lagarde wetness & puddles, clustered/ReSTIR night lights, and Hillaire Sky/Aerial LUTs. Outputs linear HDR (`rg11b10ufloat` or `rgba16float`), unified infinite reversed-Z `depth32float` (`NEAR / d`, clear `0.0`, `greater`), jitter-compensated `rg16float` motion vectors, `rgba16float` `surfaceAux` (matte demodulation albedo + reactive weight), and `rgba16float` glass `panes` MRT into grow-only targets.

### Render graph, culling, and GPU lifecycle

- **Declarative render graph & VRAM aliasing (`render-graph.ts`).** Provides topological scheduling, explicit dead-pass culling (`cullUnused: 'explicit'`, starting backward walks only from final `importOutput` writers, imported buffer writes, and `sideEffect` passes), interval-colored `TransientTexturePool` aliasing (sharing raw AO, half-res geometry, raw GI, ReSTIR scratch, and raw reflection textures), and adjacent pass auto-merging (`runOverlayAux`, `post-overlay`, `march-neon` + `march-sdf-clay`). Podium reflections record straight into the main encoder via per-slot/dynamic uniform buffers with zero mid-frame `queue.submit()`.
- **Hi-Z occlusion culling, dynamic SBVs, and chipped debris (`hiz-cull.ts`, `pieces-indirect.ts`, `dynamic-sbv.ts`, `debris-shards.ts`).**
  - `hiz-build` generates a conservative power-of-two `r32float` min-depth pyramid over reversed-Z `to.depth` (`512×256` desktop, `256×128` phone) in 3 shared-memory SPD compute dispatches (`HIZ_SPD_BASE_WGSL` + `HIZ_SPD_TAIL_WGSL`).
  - `pieces-gpu-cull` runs `cs_cull_pieces` + `cs_expand_piece_faces` over shared 32,768-face geometry slabs (`pieces/slab.ts`), while `pieces.ts` specializes `GHOST` / `SOLID_CULL` overrides, culls tiny distant pieces (`ang < 0.004`), and draws distant (`> 26 m`) voxel glass opaque.
  - `dynamic-sbv.ts` (Pass 2c-sbv) raytraces active 64-byte `DynamicSbvDesc` collapsing volumes directly from the unified `4³` paged brick pool via 2-pass Reversed-Z Hi-Z culling + 8×8 screen-tile binning + indirect tile-quad draws, writes depth and TAA velocity, composites moving sun shadows into `sun.ts` against a clean 32-layer static depth backup, and steps coarse brick LOD (`0..3`) under pool pressure.
  - `debris-shards.ts` renders 6 pre-baked 20-triangle chipped 3D micro-meshes in one `drawIndexedIndirect` call, inheriting struck voxel `SurfaceAttr`, vertex `sunMap` + L2 `skySh` lighting, compute reversed-Z depth + L0 occupancy collisions (`5–10 s` resting rubble), `< 1 px` culling, and continuous `taa-reactive` weights (`~0.14 ms` for 2,000 shards).
- **Contact shadows, vehicle glass refraction split, and car reflections (`gtao.ts`, `scene-color-copy.ts`, `car-reflections.ts`).**
  - `post-contact-shadows` (desktop `med`+, `?contact=0/1`) multiplies 6-step screen-space sun-raymarched contact shadows over unified `to.depth` onto curbs, tires, shoes, debris, and props while gating on direct sun visibility (`csSunVisibility`) so indoor rooms and cast building shadows stay untouched.
  - On `med`+ when visible vehicles carry transparent glass, `overlayPass.glass(...)` splits `overlay-tbdr` into `overlay-tbdr-glass` after copying the active viewport of `to.texture` into a grow-only read-only snapshot (`scene-color-copy.ts`), letting glass refraction shaders sample opaque scene color with zero WebGPU read/write hazards (`min` skips the copy and binds a 1×1 fallback).
  - `car-reflections.ts` runs after `post-contact-shadows` across five tiers (`off | low | med | high | ultra`, shifted one step lighter on phones; `?car_refl=`), packing up to 64 active vehicles into anchor-relative OBBs and an 8×8 XZ bitmask grid for analytical proxy shading (`low`), car-bounded roughness-mip SSR (`med`–`ultra`), 3×3 `visSurfTag` wet-streak filtering (`high`/`ultra`), and full-res temporal accumulation (`ultra`). Slice R6 early-rejects dry/matte pixels before distance/wetness decode, skips empty 3×3 filter neighborhoods, and limits dry mip chains to mip 1 (`carReflCull` in `engine.off` for paired A/B).
- **Lazy pass ownership & in-place `device.lost` recovery (`lazy-owner.ts`, `lazy-passes.ts`, `gpu-recovery.ts`).** Secondary passes build asynchronously under a single owner that discards stale completions if settings changed or `destroy()` ran (`engine.settingsTrace` and `engine.graphics.effects` report requested vs installed state). Every GPU pass exposes clean `destroy()`/`dispose()`, and on `device.lost` `main.ts` tears down and rebuilds the GPU stack in place (up to 3 automatic retries; `?gpuRecover=0` falls back to the reload card) preserving camera pose, hour, and graphics settings.

### Atmosphere, sky, fog, shadows, and local lights

- **Physically based Sky LUTs & decoupled sky/IBL/haze controls (`sky-lut.ts`, `style.ts`, `?sky_lut=0`).** 3-tier dirty-tracked Hillaire Transmittance, Multi-Scattering, Sky-View, Aerial Perspective 3D, and L2 SH irradiance LUTs driven by unclamped `rawSun`, blending smoothly into the calibrated navy night sky as `dayFade -> 0`.
  - `style.ts` (`engine.style`) owns decoupled sky/IBL/haze gains (`visibleSkyGain`, `reflectedSkyGain`, `skyShGain`, `aerialGain` 2.0, `atmoHazeFloor`), natural SF clear-sky grading (`rayleighScale` `[0.42, 0.79, 1.10]`, `horizonWhiten` 0.35, `clearCloudCover` 0.45, `reflectedSkyWhiten`, `goldenHorizonWarm`, `dawnHorizonWhiten`), coastal dawn fog-bank shaping (`fogLowLying`, `fogBankBreakup`, `fogBankReach`, `fogBankWarm`, `fogBankCloudCover`), and night controls (`nightZenith`, `nightHorizon`, `nightFill`, cool sky-matched `nightFillTint` `[0.90, 0.96, 1.0]`, `nightFillChroma`, `nightOvercast`, `nightFogTint`, `cityGlow`, `NIGHT_LIFT`, `NIGHT_GLOW` reduced to 35% now that real shopfronts and lit panes emit light, `NIGHT_RAIN_*` brick room spill, `STREET_LAMP_*`, `WINDOW_AMBER`). A visit opens under the exact weather requested in its URL (`weather.ts`, e.g. `?hour=18.4&rain=0.7&clouds=0.5&haze=0.12`).
- **Volumetric 3D clouds (`volumetric-clouds.ts`, desktop Ultra default, `?vol_clouds=0/1`).** Quarter-res 4×4 parity-balanced Latin-square temporally amortized cumulus/stratus layer over a 64³ Perlin-Worley shape LUT + 30 km weather + 1 km detail LUTs (120 km seam-free LCM), with altitude-band occupancy skipping, rigid wind-advected Catmull-Rom temporal reprojection, indirect disocclusion tracing (`cs_disocc_args` + `cs_trace_disocc`), and 4-tap cubic B-spline upsampling folded into `march-shade.ts`'s sky-miss branch behind `override USE_VOL_CLOUDS`.
- **3D froxel volumetric fog (`froxel-fog.ts`, desktop High `128×72×48` / Ultra `200×112×80` during fog/rain/overcast/golden hour, `?froxel_fog=0` falls back to `fog.ts`).** Temporally reprojected scattering volume integrating toroidal `SunMaps` shadow shafts, coastal mist, golden-hour Mie haze, and up to 64 prioritized local lights (`localLights.feedFroxel`), composited in `post-overlays-color` with a per-column/slice discontinuity bitmask (4-tap depth+light bilateral tap on marked edges) and open-sky sea-plane intersection under low coastal fog banks.
- **Dynamic-object directional shadows (`dynamic-shadows.ts`, `med`+ in daylight, `?dyn_shadows=0`).** 2-cascade texel-snapped `depth32float` shadow maps (`1024²×2` at 22 m / 110 m on High; `512²` Med; `2048²` Ultra) fed by non-mesh voxel pieces, sculpted cars, trunk shadow boxes, and skinned characters, sampled via 4-tap rotated PCF. While active, `under.ts` contact shades stay centred beneath vehicles; when off, they shift up to 0.8 m away from the sun.
- **Local lights & 512-light 3D frustum clustering (`lights.ts`, `lights-cluster.ts`, `sign-light.ts`, `shop-light.ts`).** Zero-GC dual-backend sink shared by `march.ts`, `pieces.ts`, `people.ts`, `wheels.ts`, and `froxel-fog.ts`. Combines vehicle beams (anchored to sculpted pack lamp coordinates; twin head/tail lamps on Med/High, paired center lights on Low), SF `SFST` street lamps, automatic `LAMP` emitters, fire/blasts, portals, landmark/house lamps (`landmark-lamps.ts`), lit shop signs (`sign-light.ts`, top 24 High/Ultra, 10 Med, `?signlight=0`), and lit shop windows (`shop-light.ts`, top 16 High/Ultra, 8 Med, `?shoplight=0`). Selects top 512 lights from a 2,048-candidate pool into a `16×9×24` compute frustum grid (`?cluster_lights=0` falls back to the 48-light uniform grid). By full day under open sky, washed-out car lamps are skipped (fading over 300 ms at dusk or indoors) so daylight frames avoid the night shading shader.

### Temporal super-resolution, post-processing, and optics

- **Temporal super-resolution (`engine/page/taa.ts`, `engine.upscaler`, `?taa=0`).** Default `tsr` mode resolves Halton(2, 3)-jittered dynamic-resolution HDR frames to native resolution before bloom and grading (bypassed on debug views).
  - *Surface matching & change rejection:* Follows foreground silhouettes, compares f64-differenced predicted depths, respects per-object and virtual reflection motion vectors, discards history on `(2, 2)` sentinels and moving-character foot disocclusions (`leftByMesh`), separates uniform exposure/lighting shifts from flicker, and shortens accumulation via `surfaceAux.a` and the continuous `r8unorm` reactive mask (including departing embers).
  - *Reconstruction & prepared compute path:* Signed Lanczos reconstruction with positive sparse fallback and 2×-per-axis luminance history (`rgba16float` colour + optional 16 B/px `rg32uint` metadata pair; skipped on phones, which use cubic colour history). On the prepared path (`cs_prepare` 16×16 shared tile → `cs_accumulate` 16×8 → `cs_sharpen`), desktop `high`/`ultra` pack 32 B/px metadata while phone/headset/`med` use a compact 24 B/px layout with 1-tap flat-pixel bilinear lookup (`?tsr=legacy` selects the single-pass path). Spatial-only `easu` (12-tap Karis-HDR FSR 1 + perceptual RCAS) remains available.
  - *Frame-rate-independent history (`dtBlendAlpha`, `dtSampleCap`, `DT_BLEND_WGSL`):* TSR, ReSTIR's denoiser, and froxel fog blend by `1 - exp(-dt / tau)` using render-frame `dt` (even in slow motion) and scale static sample caps above 60 Hz.
- **Post-processing, filmic tonemapping & scope optics (`engine/page/glow.ts`).** Scene passes output linear HDR with zero per-shader tonemapping. `glow.ts` extracts HDR bloom via Karis-averaged 4-tap extraction (`BLOOM_*` thresholds: 1.9 lamps/gloss day, 2.35 matte day, 1.10 night) into a 4-mip shared-memory SPD pyramid (`glow/bloom.ts`), then combines bloom, optional folded 5-tap perceptual RCAS (`override RCAS`), calibrated filmic tonemapping (default — `1.20` filmic toe paired with neutral `[1.00, 0.16]` atmosphere grade, Oklab UCS blend, 0.80× noon exposure fading to 1.0 at night; `?tonemap=agx|aces` diagnostic overrides), optional 16-sample auto-exposure (`?adapt=1`), vignette, hour/realm grading, wheel veil (`setVeil`), and folded rain streaks (`override RAIN`) in one swapchain pass.
  - Dedicated sniper scopes (`#1427`) apply radial distortion, slight chromatic separation, and reciprocal-depth off-axis blur in the final composite while keeping the HUD reticle crisp. YouTube skyline playback (`youtube-skyline.ts`) routes single videos `<= 15` min through the on-demand H.264/AAC transcoder (`?yt_egg=`) into the native `videoPicture()` pipeline, falling back for playlists/livestreams/`?yt_egg=0` to a `farModel.portalMask` premultiplied-alpha cutout over the live YouTube IFrame.

### Plaster & Chrome materials, surfaces, and street optics

Plaster & Chrome is a 5-tier material, geometry, and colour contract that stays invariant across every hour, weather state, and SF neighbourhood: matte, chalky, textureless 10 cm voxels in quiet real SF tones; smooth OEM-clearcoat sculpted cars; planar matte-satin 3D characters; opaque wind-animated instanced foliage; and true-thickness instanced awnings, signs, ironwork, and murals. Gloss belongs strictly to cars, glass, water, and enamel.

- **Unified Lagarde porosity wetness (`material/wetness.ts`, `march-trace/sky.ts`, `material/wall-rain.ts`, `shop-shading.ts`).** Primary shading, reflection classification, reflection tracing, and vehicle reflections share one `SURFACE_WETNESS_WGSL` / `WET_POOL_WGSL` model: damp pores (`0.02..0.60`), standing film (`0.45..0.95`), narrow footprint-floored mirror pools (`k = max(0.022, pixelFootprint)`), `~0.10` damp rim margins, continuous roughness (`fn_wet_roughness`), dielectric water `F0` (`0.04 → 0.02`), and rippled pool normals (`fn_wet_normal`). Quadratic Lagarde porosity darkening (`0.70` asphalt, `0.65` concrete/paving/kerb, `0.55..0.60` masonry/wood/roofing, `0.0` metal) keeps wet paving neutral so it cools naturally from sky reflection rather than a blue tint, with a grounded `0.26` pool mirror floor.
  - Upright faces (`wall-rain.ts`) take a 50–80 cm splash band, animated vertical run-down streaks, and damp cover (brick `0.85`, concrete/kerb `0.65`, bare wood `0.55`, stucco `0.45`, stone `0.40`, painted boards `0.20`, metal `0`, excluding interior plaster, glass, and covered overhangs). Awning canvas tops soak (`0.75`) while undersides stay dry (`SHOP_RAIN_WGSL`). On wet asphalt at night (`asphalt-look.ts`), reflections dim open-sky hits between pools while preserving bright lamp/neon streaks (`wetLightSheen`) and retroreflective lane paint (`retroLocalLights`, 100 m player low beam / 150 m high beam):

    | Launch option | Mirror roughness | Reflection share |
    | --- | ---: | ---: |
    | Normal launch | 0.20 | 0.34 |
- **Smooth walls, cladding & whole-building grids (`wall-surface.ts`, `material/surface-class.ts`, `house-surface.ts`, `brick-surface.ts`).** Within 64 m, `wall-surface.ts` projects intact outermost angled building cells onto their surveyed planes (`?walls=0` shows raw steps). Cladding is chosen strictly from material metadata (never inferred from paint hue): brick, stone, wood siding, concrete, and hand-troweled stucco (`baseRough` 0.78) carry calmed Plaster & Chrome unit relief (`surface-class.ts`) that attenuates smoothly over 12–25 m so mid/far buildings stay clean beside vehicles; interior room walls and quarter cells stay plain plaster, and walls use truthful ungreyed albedo matching vehicles and characters under the same sun (`test/plaster-chrome.mjs`).
  - `house-surface.ts` snaps quarter cells and panes of [whole buildings](/sf-release#whole-buildings) onto each lot's own rotated grid. `brick-surface.ts` runs an incremental GPU compute cache over L0 `4³` bricks (`brickSurf`: 49,152 desktop / 16,384 phone slots, `?bricksurf=0`) packing 7+7-bit octahedral smooth/bent normals, 6-bit directional crevice AO (soft-min with GTAO), and 3×4-bit weathering channels (sill streaks, base damp, SW sun-fade), paired with `microBevelNormal` and f32-safe triplanar detail on non-surveyed surfaces.
- **Street trim, signs, and upper-window parallax (`storefront-signs.ts`, `street-trim.ts`, `shop-joinery.ts`, `shop-shading.ts`, `joinery-damage.ts`, `upper-window.ts`).** The sign pass renders close-up casings, sills, brackets, door surrounds, bays, awnings, and shop displays (up to 8,192 panels in a 640 KiB buffer; 64 desktop / 32 phone atlas slots) sharing the voxel wall's sunlight, shadows, GTAO, and GI (awning undersides keep full occlusion down to `0.06` without inheriting background road occlusion).
  - Blasts subdivide struck trim panels into 2-cell tiles (`joinery-damage.ts`, `world_trim_edited`), clearing removed wall backing and showing burst panes/sooty timber while leaving intact bays untouched. Sealed upper-story panes (`GLASS` indices `242..247`, strictly disjoint from street shopfronts `248..255`) draw a single-exit parallax 3D interior (`upperRoomParallax`, `?upperparallax=0`) until a bullet or blast calls `createUpperWindowMaterializer` (`bay_upper_window_at`) to carve the matching breakable 10 cm voxel room.
- **Sidewalks, roads, and runoff (`sidewalks.ts`, `road-surface.ts`, `asphalt-look.ts`, `marks.ts`, `decals.ts`, `world-marks.ts`).** `sidewalks.ts` aligns slab joints, returns, inspection lids, and crossing tactile pads to measured kerb widths; surveyed kerbs cut at 1.25 cm (`roadCut`) keep straight edges at any angle. Within 48 m on surveyed SF asphalt, `road-surface.ts` refines depth and smooth slope from the same knots as vehicle suspension, adds an 80 m relief/water-retention field at 25 cm spacing, and integrates a 48 m moving runoff map in rain (`road-runoff.mjs`). `asphalt-look.ts` provides dry tyre-polished tracks, aggregate grain, hairline cracks, and clean contrast-preserving lane wear (`markWear`). `world-marks.ts` routes bullet, rocket, blast, laser, and sliding tyre rubber (`decals.ts` `addTireSkid`, 900 s dry / rain-washed) into bounded decal boxes drawn over shaded pixels (`march-decals`).
- **Golden Gate deck, lamps, sea fog & built water (`march/span.ts`, `span-light.ts`, `span-glow.ts`, `span-fog.ts`, `march-shade-wgsl.ts`).** `deckHit` projects Golden Gate roadway steps onto the smooth surveyed deck (`hero_line`/`hero_mark`); `spanLight`, `spanMirror`, and `span-glow.ts` render distant bridge lamps, tower floodlights, water reflections, and air halos; `span-fog.ts` raymarches the coastal ocean fog bank under the bridge at half-res (skipped on phones/Min/podium, `?gatefog=`), and both `span-glow.ts` and `span-fog.ts` prewarm behind the loader in the `first5m` warmup queue (`warmSpanOverlays`) so dusk or fog transitions never compile pipelines during play. `WATER_FACE_WGSL` shades seawall caps as concrete and `POLISHED` water as still pools across visibility, shading, and reflections. `broadway-wgsl.ts` supplies AABB-guarded analytical normals, ceramic subway tiles, portal relief, and retroreflective signage for the twin-bore Broadway Tunnel.

### Far model

- **Baking, fetching, and Early-Z drawing (`far.ts`, `far-fetch.ts`, `far-unpack.ts`, `far-upload.ts`, `far-cull.ts`, `far-own.ts`).** Beyond voxel reach, San Francisco renders as baked faces (`farCover`), while `World` skips redundant coarse tiles over verified `far.ground` (streaming fallback cells on error or edit overflow). `far-unpack.ts` fetches VXPK packs or individual `.far` files off-thread in its own LRU cache, and `far-upload.ts` writes at most 262,140 bytes per `writeBuffer` call inside a 3 ms / 1.5 MB per-frame budget before exposing a tile.
- **Two-stage opaque/boundary split & GPU face culling.** `FarDraws` caches flat typed-array section lists when view and tiles hold steady. Full-tile distant sections past `reach * 1.15` render first on zero-`discard` `fsOpaque*` pipelines (with marched depth pre-seeded by `vsSeed`/`fsSeed`) for hardware Early-Z/HSR; handover, dissolving, landmark, and edited sections run a depth prepass (`fsBoundaryDepth*`) followed by `depthCompare: 'equal'` shading (`fs*`) emitting camera-reprojected velocity. On desktop, `far-cull.ts` packs bands into 64 MB `FacePages` and runs a compute Hi-Z/frustum/backface pass emitting one indirect draw per page (`?farcull=0` disables; phones, portals, and capture tools draw sections whole). The Golden Gate Bridge and Fort Point ship dedicated tiles (`far-own.ts`).
- **Distant skyline, water, and hillside filtering.** Far towers filter windows per axis (`farPane`) so vertical storeys hold crisp rows across pixel-wide bays and diagonal slivers (`farSliver`, `farRows`), while preserving white-tower windows (`FAR_WALL_WHITE`) and matching near wall colours cleanly across the handover. Bay water (`march-shade-wgsl.ts`) evaluates six footprint-filtered broadband chop octaves with pinpoint wave glints, turquoise-to-azure depth gradients, and long-range bridge reflections up to 3.4 km; distant hills (`> 1.2 km` / `> 3.2 km`) blend into a 240 m macro fold field to avoid per-voxel speckle.

### Sculpted vehicles (`VLOD1`) and wheels

- **Auto-activated 5-tier `VLOD1` fleet (`sculpted-car-{manifest,decode,lod,rig,shader,runtime,release}.ts`, `husk-street.ts`).** Every launch vehicle ships as a 5-tier sculpted polygon package (`L0`–`L4`) in `realm.sculpted` and auto-activates with zero query overrides (`?sculptedCar=0` opts out for A/B). At boot, only `<id>_base.vlod` (`L1`–`L4` + shared materials/textures) decodes off-thread (`sculpted-car-worker.ts`) and uploads through `sliced-upload.ts` (≤ 8 MB per 16 ms window, read-ahead of up to 2 desktop / 1 phone decoded cars via `read-ahead.ts`).
  - `<id>_hi.glb` (`L0`) streams on demand within 24 m (or for the driven hero; desktop only, `MAX_L0_CARS = 2`, evicted after 4.0 s past 40 m; phones cap `maxL0 = 0` and hold 2 detailed models on Min / 4 on Med+). `SculptedLodController` runs a 0.25 s complementary IGN dither cross-fade (`fs_sculpted*_dither`) before returning to zero-`discard` Early-Z (`fs_sculpted*`) across hysteretic bands (`15/18`, `30/36`, `65/78`, `135/160`, `450/510 m`).
- **Frozen 28-bone rig & modular vehicle-agnostic PBR (`vehicle-pbr-{compose,paint,interior,glass,wheels,lights}.ts`).** One frozen 28-bone skeletal contract (`0` body, `1..2` front doors, `3..10` 4× wheel knuckle + detachable `*_Roll`, `11..15` cabin controls, `16..19` hub-mounted `*_Rotor`, `20..25` 6× breakaway panels, `26..27` rear doors) feeds `SCULPTED_POSE_LAYOUT` (940 floats/car, up to 256 instances) and 32-float `SculptedMaterial` structs. `vehicle-pbr-compose.ts` deterministically composes `SCULPTED_CAR_COLOR_WGSL` and `SCULPTED_CAR_SHADOW_WGSL` across six hook modules (zero per-car shaders):
  - *Paint (`vehicle-pbr-paint.ts`):* 3D object-space Voronoi metallic micro-flakes with Nyquist footprint AA, dual-octave clearcoat orange-peel, micro-swirl roughness, Snell-refracted clearcoat flop, studio LED tube reflections, and exterior-only `HuskPaintOverride` repainting preserving baked AO/shading.
  - *Interior (`vehicle-pbr-interior.ts`):* Estevez-Kulla fabric sheen, AA leather grain/perforation, guarded-tangent brushed metal, piano-black clearcoat, and sheltered cabin cavity AO (`envProbeMip` fades rough cabin reflections out of the outdoor probe).
  - *Glass (`vehicle-pbr-glass.ts`):* Thin-slab 3D Snell screen-space refraction sampling `sceneColorTex` on `med`+ (Beer-Lambert premultiplied fallback on `min`), optical path-length tinting, energy-conserving dual-surface Fresnel, ceramic-frit borders (`m.flags.w == 7.0`), crystal headlamp lenses, and night-dimming electrochromic mirrors (`6.0`).
  - *Wheels & brakes (`vehicle-pbr-wheels.ts`, `wheel-pack.ts`, `wheels.ts`):* Decoupled `WHL1` reusable wheel packages indexed strictly by in-game `wheelId`, dusty tread vs satin sidewall rubber, radial lathe-turned rotor and diamond-cut spoke anisotropy, glossy calipers, thermal rotor glow, geometric specular AA, and 3-tier indexed wheel LODs (`48 → 16 → 8` radial segments).
  - *Lights & weather (`vehicle-pbr-lights.ts`):* Depth-parallax headlamp/taillight optics, asymmetric per-side `lampDamage` flicker, 7-segment cluster speed + P/R/N/D display, night cabin backlighting, velocity-aligned raindrop streaks/beading, and wet clearcoat darkening.
- **Environment probes & octahedral normals (`env-probe.ts`, `normal-oct.ts`, `husk-materials.ts`).** `march.updateEnvProbe` traces the city cubemap anchored with distance hysteresis to the driven or nearest mesh car and prefilters all mips in one compute pass; `envProbeMip` maps roughness to physical blur angle identically across 64, 128, and 256 px probes. Tangent-space normal maps decode from 12-bit octahedral `rg16float` (`nrmOctDecode`), and `edges: 'distance'` packs sharpen part outlines by pixel footprint. In Bay 2 starter inspection, neutral strip lights feed the tube buffer and Intel GPUs split close-up paint vertices for smooth highlight shading.

### Planar skeletal characters and street simulation

- **Zero voxel characters & `CHR1` binary packs (`character-format.ts`, `characters.ts`, `character-materials.ts`, `engine/sf/character-pack.mjs`, `character-dress.mjs`).** Every player and NPC renders as a planar matte-satin skeletal mesh (never voxel fallback; only unarmed/unrostered fallback paths use `figure()`).
  - `player-one.chr` (`SF_PLAYER_SKIN`) is dressed on the 34-joint donor rig (`style-c.chr`) with 18-byte vertices, per-vertex surface IDs (`SURFACES`: translucent skin, anisotropic hair, wet eyes, nylon, jersey, rib, leather — with matte rain-beading skin), baked bind-pose vertex AO (`character-ao.mjs`), finger follower joints (`character-followers.ts`), wardrobe `SLOTS`, and 13 limb rods (`character-limbs.ts`) that exempt self-lit clothes above the ankle from screen-space contact shadows. Phones cap character textures at 512 px, LRU-evict idle non-pinned GPU models past 8 (`PHONE_MAX_CHAR_MODELS`), and release CPU buffers after upload.
- **Crowd budget, skeletal LODs, and world lighting (`people.ts`, `characters.ts`).** Up to 96 concurrent GPU-skinned instances draw in `overlay-tbdr` (nearest `NPC_DRAW_BUDGET = 86` NPCs within a smoothly adapting radius `<= 120 m`, dithering out over the outer 15%). Three skeletal LOD tiers with 3 m hysteresis step pose updates and geometry (`LOD 0 < 24 m` 60 Hz + full IK; `LOD 1 24–50 m` staggered 30 Hz + 60 Hz root; `LOD 2 > 50 m` staggered 15 Hz, reduced-triangle index buffer, no dynamic shadow casting). Characters cast skinned dynamic sun shadows (`shadowCascadeMask`), sample a 6-face waist-height GI probe (`recordGiProbe`) on High/Ultra, take local lights and behind-glass attenuation, and emit per-vertex skeletal TAA velocity.
- **Real clips, motion matching, IK, and ragdolls (`character-graph.ts`, `character-anim.ts`, `character-borrow.ts`, `character-ik.ts`, `motion-match.ts`, `foot-ground.ts`, `character-ragdoll.ts`, `character-rise.ts`, `traverse.ts`, `decks.ts`, `weapon-hold.ts`).**
  - *Locomotion & motion matching:* The player's on-foot locomotion runs `motion-match.ts` over 181 recorded takes (`player.mot`, fitted one take per frame via `motion-wear.ts`), while NPCs and fallback states use the declarative `character-graph.ts` blend tree + `PoseInertializer` (hemisphere-safe `so(3)` C1 Hermite inertialization) over 28 canonical clips + 13 Kimodo open-world/crowd clips (`Fall Loop`, `Soft Landing`, `Crouch`, `Unarmed Hit`, `Startle`, `Cower`, `Film Phone`, `Yell`, `Melee`, `Idle Fidgets`). Missing clips borrow and retarget lazily (`character-borrow.ts`, 1 bake/frame).
  - *Foot placement, pivots & climbing:* `foot-ground.ts` (`footGroundAt`), `character-ik.ts`, and `stepDampedFootOffsets` keep soles grounded across slopes, 1-voxel steps, and stops without 1-frame snaps; `matchPivot`/`turnStep` plant and step around 110°–177° reversals; `traverse.ts` and `decks.ts` drive ledge climbing and car-roof vaulting/riding against `world_columns` and vehicle outlines.
  - *Weapons, emotes, ragdolls & recovery:* `weapon-hold.ts` fits two-bone hand grips, reloads, stowed hip draws, scope eye alignment, and body/jetpack clearance over locomotion clips. `emotes.ts` exposes donor emotes and seated benches (`me.sit`). Struck characters spawn 13-segment ragdolls directly from their last drawn skeleton (`character-ragdoll.ts` `segmentsOf`, joint-clamped in `ragdoll/build.rs`), and `character-rise.ts` / `folk-rise.ts` roll them off cars, crawl clear of low ceilings, and blend smoothly into `getUpProne`/`getUpSupine` where they lie.
- **Multi-door car entry & exit (`car-entry.ts`, `car-doors.ts`, `car-climb.ts`, `car-seat-actor.ts`, `car-entry-runtime.ts`).** `waysIn` reads each vehicle's real door and seat geometry (`driver`, `front`, `rearLeft`, `rearRight`), mirroring left-door takes onto right doors (`MIRRORED_CLIPS`) and climbing across passenger seats (`car-climb.ts`) when blocked. Players reach the wheel in ~2.0 s (`CAR_ENTRY_HANDOVER` hands over steering while the door finishes closing), ejecting seated traffic drivers onto the street; seated feet stay above the floorpan via `fitCabinFeet`. Exiting a stopped car reverses sit/door clips with landing-ground checks.
- **Data-oriented street simulation (`kits/open-world/street/*`).** Vehicles (`VehicleTable`) and pedestrians (`PedTable`) live in Structure-of-Arrays typed buffers with generational 32-bit handles, explicit `VehicleLifecycle` / `VehicleOccupantState` unions, and O(1) `SpatialHashGrid` neighborhood queries. Traffic densities, speed units, and `drivingSide` (`right`/`left`) come from `PlaceManifest`. Multi-level decks (`bay_bridge_y`), twin-bore Broadway Tunnel routing (`bay_tunnel_y`), parked kerb alignment, RVO pedestrian avoidance around seated patrons, and time-sliced nav-tile baking (`nav_upkeep`) keep street simulation bounded per frame.

## How sectors reach the GPU

```mermaid
sequenceDiagram
  participant M as main/frame-loop.ts frame
  participant W as world.ts World
  participant K as worker.ts (core instance)
  participant G as GPU buffers
  M->>W: update(eye)
  W->>W: move boxes, mark slots MISSING or STALE
  W->>K: Ask {level, sx, sz, y0, y1, edits, heights}
  K->>K: sector_span, edits_room, make_sector per sector
  K-->>W: Answer {sizes, words, ms}
  W->>G: writeBuffer trees (pool), boxes (slot table)
  M->>G: march.draw reads trees and boxes
```

All realms run on paged Sparse Brick Volume storage: makers send pristine [BMD2](/cells#sending-a-change) seeds without edit histories, while one `paged-worker.ts` per world owns the mutable Rust core, paged arena, and diffs. `BrickPages` validates slot versions, uploads pool copies before publishing root pointers, and lets closer sectors displace up to four cold outer slots per update.

The paged worker samples struck materials, opens sealed upper rooms before applying cuts, and updates lamps, far exclusions, rubble floors, canopies, and smoke grids. Impact replies flush via microtask immediately (with an `impact-reveal.ts` 100 ms fallback so blast audio/particles never stall), while movement and `drawAhead` continue asynchronously. Each worker turn is bounded to 12 ms (`paged-runtime.ts`): interactive blasts jump ahead of disjoint bulk debris (pulling overlapping debris via transitive `promote`), exit immediately after finishing blasts so impact replies return right away, fold queued same-sector debris/fire writes (up to 8 sectors) into one commit, and amortize rubble-floor sampling (~4 ms/turn).

A visible-time watchdog (`paged-bricks.ts`) treats a worker as lost after 20 s unanswered (60 s opening), reopening from the committed log, cancelling unanswered local rockets/rubble stamps, replaying server/solver writes once, and halting only after 4 reopenings in 2 minutes or 3 consecutive unresponsive workers (`World.pagedHealth()`, `engine/test/paged-watchdog.mjs`).

On 100% resident `L0` sectors, `paged-predict.ts` / `paged-predict-wgsl.ts` execute Frame-0 subtractive blast prediction (`0.11–0.77 ms` CPU dispatch) in a 4-word-aligned scratch tail of `poolBuffer`, propagating dirty bricks through `L1`–`L2` and reconciling monotonically against authoritative `world_rev` deltas while forwarding speculative openings to `mover` (`paged_predict_blast`/`ack`/`rollback`). Read `engine.world.paged.stats` for pool, delta, and prediction telemetry.

Both `?asknow=1` (`World.askOnAnswer`, asking a maker for its next column immediately on answer) and `?nearlead=1` (`World.leadAsks`, prioritizing eye + velocity lead + frustum) are enabled by default across all tiers (`=0` reverts for A/B).

### Edits and worker recovery

Paged makers never receive per-column edit histories: `World.edits` keeps the ordered save/recovery log while `BrickPages` applies each live intent once in the paged worker. `World.reach` tracks edited-column membership so edited columns are never skipped by the far mesh or evicted as pristine. If a maker worker fails, `World` replaces it (`hire`), records `stats.lastFailure`, and requeues its columns; stale answers are dropped.

Column asks can carry `pillars` physics commands (`drainPillars` returns events such as cable snaps and steam bursts); standalone calls use `World.runPillars(commands, { drain: true })` routed to the least busy maker.

{/* schema engine/page/worker.ts Ask,Answer */}
```ts
export interface Ask {
    id: number;
    level: number;
    sx: number;
    sz: number;
    y0: number;
    y1: number;
    edits: Int32Array;
    heights: Int32Array;
    fine?: number;
    bricks?: boolean;
    paged?: boolean;
    pillars?: readonly PillarCommand[];
    drainPillars?: boolean;
}

export interface Answer {
    id: number;
    level: number;
    sx: number;
    sz: number;
    y0: number;
    sizes: Uint32Array<ArrayBuffer>;
    words: Uint32Array<ArrayBuffer>;
    ms: number;
    refused: number;
    lacking?: boolean;
    failed?: string;
    stack?: string;
    wasmBytes?: number;
    baseWasmBytes?: number;
    pillarResults?: PillarResult[];
    pillarEvents?: DrainedPillarEvents;
    furniture?: {
        tile: string;
        words: Int32Array<ArrayBuffer>;
    }[];
}
```

In `sizes`, each sector from `y0` up stores `0` for air, `1` for uniform kind, or its word count in `words`. `edits` follows [the edit format](/engine-core#the-edit-format). `lacking` indicates a missing/timed-out SF tile: finer boxes leave those sectors `MISSING` under backoff (woken by `World.wakeLacking` on arrival) while coarser boxes retry via `again`. `failed` reports a worker trap or OOM with an optional 2 KB `stack`.

## Files to know

The SF browser entry (`main.ts`), its `main/` modules, and place-specific features live under `games/voxels-world/places/sf/`. All other modules below live under `engine/page/` unless a path is given.

| File | Owns |
| --- | --- |
| `app-shell-boot.ts` | Connects the game runtime to Studio modes; cold Studio visits skip booting SF until requested. |
| `main.ts`, `main/tier2.ts`, `steer.ts` | SF entry (`bootVoxelsWorldRuntime`) installing ordered `engine.use(...)` plugins (`core-gpu-shell`..`tier2-world`), loading `PlaceManifest` + `WeatherAdapter`, wiring typed `GameServices` (`main/services.ts`) and `globalThis.engine` (`main/compat-global.ts`), dynamically importing `main/tier2.ts` for deferred overlay passes, physics, street life, UI, and `boot-gate.ts`. |
| `main/boot*.ts`, `main/pipelines*.ts`, `main/frame-*.ts` | Core SF boot & frame pipeline: `boot.ts` (WebGPU + Wasm init, fixed-arity Wasm wrappers, budget/tier setup), `boot-gate.ts` (3-stage honest loader gate), `pipelines.ts` + `pipeline-{warmup,prewarm}.ts` + `behind-loader.ts`, `graphics-settings.ts` (`target-fit.ts`), `frame-scene.ts`, `frame-overlays.ts` + `overlay-pass.ts` + `frame-{post-fx,froxel}.ts`, `frame-loop.ts` + `frame-{scratch,gpu-times,budget,stream-hint}.ts`, `fail-card.ts` + `gpu-recovery.ts`. |
| `main/{camera,physics,play}*.ts` | Runtime subsystems: `camera.ts` + `film.ts`, `atmosphere.ts`, `local-lights.ts`, `physics-bridge.ts` + `physics-{sbv-bridge,mover-effects}.ts` + `person-shadow.ts`, `smoother.ts`, `living-wiring.ts`, `map-nav.ts`, `realms-making.ts`, `combat-spells.ts` + `combat-{optics-feed,knockback,vec,vehicle-hits}.ts`, `tools-api.ts`, `street-kept.ts`, `local-ui.ts`, `play-features.ts`, `telemetry.ts`, `racing-boot.ts`, `stage-boot.ts`. |
| `feature-registry.ts`, `features/` | Phase-ordered optional features (`pacing`, `delivery`, `intro`, `garages`, `tireRubber`, `racing`, `racingMix`, `raceTuner`, `carplay`) implementing only needed hooks (`onStep`, `onTick`, `onLights`, `onOverlay`) with zero per-frame allocations. |
| `save.ts`, `remember.ts` | Versioned `voxelwright.save` (`place`, `car`, `visit`, `intro`, `driver`, `owned`, `money`, `loader`, `save.prefs`) with batched writes, Web Lock cross-tab merge, and corrupt-save quarantine (`voxelwright.save.aside`); `remember.ts` persists pose/car from the frame loop ([gameplay](/gameplay#what-the-game-remembers)). |
| `runtime/*.ts` | Place-agnostic runtime primitives (`AppHsm` activity/pause/modal/pointer-lock/keydown stack, `SimClock` unified f64 clock, `PlaceManifest` + `place-loader.ts` + HTTP weather adapters, `createEngine` topological plugin lifecycle & reverse shutdown). |
| `hw-ui/` | [WebGPU hardware UI pass](/kit#the-webgpu-hardware-pass) with `MutationObserver`/`ResizeObserver` DOM tracking (0 steady-state layout reads), lazy sequential theme compilation (0 pipelines on `min`), `depth16unorm` Early-Z occlusion (`hw-ui-occlude`), scissored retained swapchain blending, Settings hardware rendering, and refractive radial weapon wheel (`wgsl/wheel.ts`). `engine.off` `hwui` skips it. |
| `app-shell.ts`, `studio-modes.ts`, `load-strip.ts`, `key-gate.ts` | Zero-reload Game ↔ Studio SPA router (default ON, `?appshell=0` disables; [below](#the-app-shell)), live Studio modes, shared LED transition/loading strip, and capture-phase key gate. |
| `glow.ts`, `taa.ts` | Linear HDR temporal super-resolution (`taa.ts`: TSR + spatial EASU + RCAS) and post-processing (`glow.ts`: Karis bloom, filmic/AgX/ACES tonemap, `?adapt=1`, lens FX, scope optics, wheel veil, rain streaks). |
| `world.ts`, `worker.ts`, `paged-bricks.ts`, `paged-worker.ts`, `paged-predict.ts` | Cascade boxes, slot ledger, maker pool (with `world_budget` & phone recycling), paged brick pool, off-thread mutable world worker, and Frame-0 GPU blast prediction. |
| `march.ts`, `march-trace.ts`, `march-shade.ts`, `broadway-wgsl.ts`, `gtao.ts`, `sun-compute.ts` | Deferred visibility-buffer ray marcher (`cs_beam`, sparse `cs_vis_*`, half-res GTAO, `cs_refl_*`, `S5` tile lists, single-dispatch compute sun maps, deferred PBR shading, Broadway Tunnel analytical shader, terrace sun smoothing, world-fixed f64 pattern lattices) plus split sibling folders (`march/`, `march-trace/`, `march-shade/`, `glow/`, `gi/`, `pieces/`). |
| `gi.ts`, `gi-world.ts`, `restir.ts` | 3-cascade toroidal voxel clipmap GI + SVGF denoiser (`?gi=0/1`) and 512-light ReSTIR-DI shadowed local-light resampling (`?restir=0/1`), with quarantined Phase 6 GI (`phase6-gi.ts`, `secondary-rays.ts`, `secondary-accel.ts`, `sharc-gi.ts`) behind `?gi_phase6=1`. |
| `lights.ts`, `lights-cluster.ts`, `sign-light.ts`, `shop-light.ts` | Unified local-light sink (vehicles, street lamps, `LAMP` emitters, fire, signs, shopfronts) feeding 8×8 uniform grids (`?cluster_lights=0`) and 512-light `16×9×24` 3D frustum clustering. |
| `sky-lut.ts`, `style.ts`, `volumetric-clouds.ts`, `froxel-fog.ts`, `dynamic-shadows.ts` | Hillaire physical Sky/Aerial LUTs, decoupled sky/IBL/haze/night controls (`engine.style`), quarter-res volumetric clouds, 3D froxel fog, and 2-cascade dynamic-object directional shadows. |
| `street-furniture*.ts`, `wire-ties.ts`, `catenary-wires.ts`, `lamp-reflections.ts` | Instanced SF street lamps, signs, poles, and live arcing downed overhead lines (`street-furniture.ts`, `street-sparks.ts`), wet-night lamp reflection grid (`lamp-reflections.ts`), and single-draw analytic catenary wire ribbons + 2-cascade wire shadow maps (`catenary-wires.ts`, `?catenary=0`, `?wire_shadows=0`). |
| `sun.ts`, `far*.ts`, `eggs-*.ts`, `water.ts`, `people.ts`, `pieces.ts`, `crumbs.ts`, `puffs.ts`, `smoke-grid.ts` | Sun-map scheduler, far-model planner/worker/uploader/GPU face culler (`far-cull.ts`), skyline drone/video Easter eggs (`eggs-sky.ts`, `eggs-pictures.ts`, `boards.ts`), water, people, batched/indirect pieces, compute crumbs/sparks, soft-particle puffs, and 32³ Eulerian `SmokeGrid`. |
| `sculpted-car-*.ts`, `vehicle-pbr-*.ts`, `vehicle-damage-*.ts`, `crash-field.ts`, `vehicle-plates*.ts` | Auto-activated 5-tier `VLOD1` sculpted car loader/LOD/rig/runtime, modular 6-hook PBR shader composer, Rust `crash_field.rs` displacement bridge, progressive panel/glass/tire/wheel/under-structure destruction, and California rear license plates. |
| `fine.ts`, `fine-core.ts`, `runs.ts`, `streetfaces.ts`, `edits.ts`, `build-tools.ts`, `voxel-shell.ts` | Fine-cell RLE/meshing codecs, off-thread `streetfaces.ts` smoother worker (`lent.ts`), core edit encoders, voxel shell sealers, and the hand-building kernel (`build-tools.ts`). |
| `mover.ts`, `link.ts` | Off-thread local physics/destruction worker (bounded by device memory budget, `wasmView` safe views) or shared-world binary stream client (`link.ts`). |
| `cleave.ts`, `rewind.ts` | Small Magic spells (Cleave gesture/seam, time stop/rewind) composed into `worldPace` and `PostFx`. |
| `grass.ts`, `avbd-rubble.ts`, `billows.ts`, `debris-shards.ts`, `dynamic-sbv.ts` | Incremental-row grass/wildflowers (`?grass=0`), GPU visual rubble slabs (`?avbd=0`; drawn as broken pieces with cooling hot patches, lit by street lamps, colliding as boxes), half/quarter-res smoke & flame billows (`?billows=0`), chipped 3D GPU debris shards, and raytraced Dynamic SBV collapse volumes. |
| `combat-tools.ts`, `weapon-mesh.ts`, `weapon-pose.ts`, `ragdoll-*.ts` | Real `.glb` weapons (Fists, 6.7 Pistol, Deagle .50, Mac-10, AK47, AWP, Rocket, Laser, Lightsaber), barrel ray probes, upper-body poses, and live ragdoll pose bridging (`?ragdolls=0`). |
| `living.ts`, `person.ts`, `residents.ts`, `rain-cover.ts`, `swim.ts`, `traverse.ts`, `decks.ts`, `jetpack*.ts`, `play-clock.ts` | Living vehicles/tyres/motors, player body, roof rain shelter, swimming (`swim.ts`), climbing & car-roof decks (`traverse.ts`, `decks.ts`), Blender-built jetpack (`jetpack.ts`, `build_jetpack.py`), and menu-pausing `play-clock.ts`. |
| `kits/open-world/street/`, `neighborhood.ts`, `street-goods.ts`, `storefront-signs.ts`, `sign-*.ts`, `ad-paint.ts`, `unlocks.ts` | SoA SF traffic/pedestrian/robotaxi simulation, sidewalk storefronts/props/patio crowds, off-thread canvas sign/plate/ad painting (`sign-words.ts`), and persistent unlocks (`vw.unlocks.v1`). |
| `input.ts`, `hud.ts`, `hud-enter.ts`, `play-hud.ts` | Mode-stacked keyboard/pointer/touch/gamepad input (`pointerrawupdate`, Ctrl-hotkey & `Ctrl+W` guards, multi-touch tap-to-click), zero-reflow HUD text-node updates, desktop `--hud-scale` zoom, and contextual enter-car prompts. |
| `racing/*`, `radio-*.ts`, `sound/radio*.ts` | Slipstream/nitrous/abilities (`Zone`, `Roar`, `Agro`), Quick Race HUD/minimap/menu (`F6`), Quick Radio smoked-glass tuner (`Q`/`N`), offline FM radio, and YouTube Music/playlist streaming. |
| `ask.ts`, `making.ts`, `kept.ts`, `maker.ts`, `models.ts` | Ask bar, making in the page, and kept ghosts ([making](/making)). |
| `tachometer.ts`, `drive-cam.ts`, `camera-occluders.ts`, `drive-touch.ts`, `cockpit.ts`, `wheels.ts`, `wheel-pack.ts`, `summon.ts`, `gamepad.ts`, `stunts.ts`, `entry.ts`, `explore.ts` | Driving tachometer (`needleStep`, N₂O crown), cameras + dynamic vehicle/pole OBB sightline resolution (`camera-occluders.ts`), touch driving layouts, first-person cockpit windshield mask, `WHL1` 3D wheels, Valet car summoning, gamepad, stunts, and 3D map-dive entry. |
| `minimap*.ts`, `map-search.ts`, `world-map-ui.ts`, `map-gpu.ts`, `gps.ts`, `carplay.ts` | Corner 3D minimap (`glyphSprites` off-page north badge), BayOS frosted-obsidian full-screen World Map (`data-vx-surface="software"`), POI search, GPS routing, friends/car pins (`minimap/{people,friends}.ts`), and live 3D in-car CarPlay (`carplay.ts`, zero GPU readback). |
| `player-health.ts`, `player-recovery.ts`, `main/recovery.ts` | Contact health/regeneration and state-machine recovery (`Wasted`, `Busted`, Bay shore splash/fade, `Unstuck`), running time-sliced `findOpenLanding` / `headingSearch` searches so on-foot arrivals have horizontal player clearance, ≥ 8 m open ahead, ≥ 2 m unobstructed unwedged follow-camera sightline behind, and open sidewalk/street frontage at hospitals and police stations ([gameplay](/gameplay#health-and-recovery)). |
| `realms.ts`, `portal.ts`, `wheel.ts`, `presence.ts`, `passive.ts`, `ghost-look.ts`, `door.ts`, `lobbies*.ts`, `plugins.ts` | Portal realm switching, shared-world player/car tracking & shared sky, ghosted passive mode (`drawGhosts`), lobby join/latency/WebRTC, and page plugin pass registry. |
| `recorder.ts`, `recorder/*.ts`, `feedback.ts`, `stall-blame.ts`, `scenarios.ts` | 30 s flight recorder, 7 modular passive anomaly probes, `vw.crashbox.v1` crash black box, F8 Hardware Craft diagnostic console (`multipart/form-data` + IndexedDB offline queue), per-lap stall blame, and 7 deterministic downtown QA scenarios. |
| `studio/*`, `pwa.ts`, `pwa-play.ts`, `bay.ts`, `pack.ts` | Local-dev T3 Studio IDE (`F2`), PWA install/Wake Lock/Media Session/Keyboard Lock runtime, SF tile/survey/fixture/wire loader (`bay.ts`), and `VXPK` binary pack reader (`pack.ts`). |

## The app shell

On a bundled SF visit, `offline.ts` checks the installed Place before reading the inline realm, resolving static files from verified local copies while Settings can stage release updates in the background ([Keeping a Place on the device](/sf-release#keeping-a-place-on-the-device)).

`app-shell.ts` (default ON; `?appshell=0` or `localStorage['vw.appShell'] = '0'` disables; `?appshell=slow` slows packs by 1.5 s for inspection) switches seamlessly without a page reload across six same-origin routes: `/` (or `/city` on dev), `/studio` (VWS-01 Hub), `/studio/podium`, `/studio/audio`, `/studio/finish`, and `/studio/ui-kit` (leaving `/studio/bootstrap` to the dev server bridge).

- **Delta packs & memory safety.** Each mode declares its packs (`MODE_PACKS`). Cold visits to `/studio/*` skip booting SF completely (`coldBootPacks`). Transitions load light packs while the outgoing mode runs, unmount the outgoing mode and release heavy GPU/world packs (`world.releaseForStudio()`, `farModel.releaseHeld()`, `core.world_forget()`, ensuring SF and Podium never coexist in mobile RAM), then load incoming heavy packs and mount.
- **Scopes, history & Cancel.** Each mounted mode owns a `scope` tracking rAF callbacks, listeners, and GPU resources (`scope.track`), disposing them on unmount. History updates via `history.pushState()` once mounted (`popstate` runs the same transition). **Cancel** or `Esc` aborts via generation token and `AbortController`, re-mounting the outgoing mode cleanly if already unmounted.
- **Transition strip, key gate & visuals.** A bottom-right hardware strip (`load-strip.ts`) displays source/target chevrons, a 24-segment LED bar, amber percentage, and **Cancel** (`ESC` on desktop). `key-gate.ts` shuts off game `keydown` handlers while in Studio so `Esc`/`M` never trigger game overlays. Launching SF from VWS-01 drives a full-screen map-zoom transition; leaving a sub-studio plays a diagonal-split handoff. Checked headlessly by `node games/voxels-world/test/app-shell.mjs`.

## The building kernel

`engine/page/build-tools.ts` provides pure world-building arithmetic reading through a caller-supplied `sample(x, y, z)` and returning `edits.ts` row runs (not yet wired to player UI):

- **Shape stamps (`stampRuns`, `stampEdit`):** Wall, slab, stairs, arch, roof, pillar, window cut, and door cut rotated by yaw/pitch/roll to add or carve.
- **Rake (`rakeRuns`):** Levels ground in a round brush to a flat or sloping plane (`<= 72°`, bounded by `maxDeltaY`, ignoring water).
- **Undo (`EditUndoStack`):** Undo/redo/rewind up to 64 steps and 4,000,000 numbers, guarding each restored cell against intervening edits.
- **Snap (`snapPlacement`):** `global` quarter-turn grid, `local` face-flush alignment, and `free` oriented extents (`into` sinks carving shapes), paired with a gold/crimson wand preview box. Checked by `node engine/test/build-tools.mjs`.

## Trims from a cell's neighbours

`autotile` (`march.ts`, called by `surfaceOf` after base paint) shades 10 cm L0 voxel faces by their immediate neighbours without changing geometry or collision (open = air/glass; terrain = earth/grass/sand):

| Trim | Faces | Where | What it draws |
| --- | --- | --- | --- |
| Coping or sill | Concrete, brick, plaster, wood walls | Open or non-terrain material above | Stone cap with lit top edge and foot shadow line |
| Lintel | The same | Open below, no coping, air one cell down-front | Stone course with foot drip line |
| Plinth | The same | Solid one cell down-front (excluding kerbs) | Darker stone course with lit chamfer and top joint |
| Arris | The same | Glass beside, or air beside with no solid behind | Lit chamfer and groove on corners, jambs, and posts |
| Wall / top seam | Masonry, asphalt, plaster, wood | Terrain below-front or beside | Feathered moss (grass) or dirt (earth/sand) stain |

Plaster and wood take trim light/shadow without stone recolouring. `kindNear` caches the cell's 16-cell block lookup (≤ 5 wall / 2 top reads). Trims fade in between 2.5 and 6.5 px per cell (grooves/joints 6–12 px), run only on L0 non-sloped/non-fine interior cells, and toggle off with `?autotile=0` (`node engine/test/autotile.mjs`).

## A far wall's steps

Diagonal walls beyond 205 m (`> 40 cm` cells) break into single-cell risers that otherwise catch sunlight differently from their facade. By day past 205 m, `stepWall` (`march-shade.ts`) lights 1–2 cell risers along masonry/wood/steel/roof walls by their long-face normal (leaving corners and fins alone), using block-cached `solidNear` probes (`?nearprobes=0` disables caching) to cut tree reads by ~⅔. Nearer walls with ground one cell down-front smooth hill steps; far cells require three cells of depth so tower ledges stay crisp. `?stepwalls=0` disables both for A/B comparison.

## The sun's share of a frame

A sun-map tile traces 4,096 rays up-sun. While the eye moves faster than 1 m/s, `sunMost` (`main.ts`) caps tile updates to 1/12th of frame GPU time; standing still allows up to 8 tiles/frame. `march.tend` dispatches all scheduled tiles in one compute pass (`sun-compute.ts`, `?sun_compute=0` falls back to `fs_sun` render passes), measuring per-tile ms into `engine.sunRoom` (`?suntiles=N` pins a fixed count).

- Each level's map builds once its own box and coarser boxes are whole (`wholeFrom`), so coarse maps never stall behind fast-moving L0 columns. Sun rays pass through glass (L0–L1) and fine steel wires (L0–L2).
- Unbuilt tiles fall back to the next coarser map; `sunProud` (`march/wgsl-lib.ts`) ignores coarse self-shadowing within one coarse cell of upright walls so coarse reconstructions never stripe fine facades (`node engine/test/sun-walls.mjs`).

## A street in play

Street lighting and surfaces form a coupled Plaster & Chrome system: lit shopfronts illuminate pavements and GI, one wetness model governs roads/walls/awnings, per-class materials supply micro-relief and roughness, shopfronts take scene AO/GI, and shadow contrast stays deep without crushing sidewalks black.

| What you see | Where | Check |
| --- | --- | --- |
| Cladding chosen strictly from material metadata (never paint hue): brick, stone, wood siding, concrete, and hand-troweled stucco (`baseRough` 0.78) with relief attenuating smoothly by 25 m | `wall-surface.ts`, `material/surface-class.ts` | `test/plaster-chrome.mjs`, `test/surface-class.mjs` |
| Deep coloured shade (AO floor `0.05`, no artificial GI floor, `giOpenness` sky sheltering, `LOCAL_DIFFUSE_KNEE` `0.55` lamp pools) | `march-shade/lit-primary.ts`, `march/wgsl-lib.ts`, `wall-surface.ts`, `march-shade-wgsl.ts` | `test/contrast-tuning.mjs` |
| Lit shop windows throwing warm colour onto dusk/night pavement (top 16 High/Ultra, 8 Med; `?shoplight=0`) | `shop-light.ts` | `test/shop-light.mjs`, `games/voxels-world/test/shop-light-frame.mjs` |
| Lit windows injecting bounce into GI even inside mostly solid wall cells | `gi-world.ts` | `test/gi-pane.mjs` |
| Shopfronts, awnings, and signs taking depth-gated GTAO and GI (dark awning undersides) | `storefront-signs.ts`, `shop-shading.ts` | `test/shopfront-light.mjs` |
| GGX split-sum grazing reflections on matte walls/roads (`envSplit`, scaled by openness/AO) | `march/wgsl-lib.ts` (`shadePbrAo`) | `test/contrast-tuning.mjs` |
| Wet roads with crisp pool edges, grounded `0.26` pool mirror floor, and neutral wet paving | `material/wetness.ts`, `march-trace/sky.ts`, `asphalt-look.ts` | `test/wetness.mjs`, `test/asphalt-look.mjs` |
| Rain splash on lower walls/foundations, slow vertical streaks, soaked awning tops, dry undersides | `material/wall-rain.ts`, `march-shade/surface.ts`, `shop-shading.ts`, `street-trim.ts` | `test/wetness.mjs`, `test/shopfront-light.mjs` |
| Neon blade wall halos (20% neutral fill) and blurred wet-road sign reflections | `sign-light.ts`, `lamp-reflections.ts` | `test/sign-light.mjs`, `test/wet-sign.mjs` |
| Shaded daytime streets stay dark without crushing black, walls keep truthful ungreyed albedo matching vehicles and characters, distant street haze (`townAir`), dusk storm sky, far white towers | `march/wgsl-lib.ts` (`dayFill`), `march-shade-wgsl.ts`, `far.ts` | `test/plaster-chrome.mjs`, `test/day-street.mjs`, `test/city-air.mjs`, `test/storm-sky.mjs` |
| Soft car under-shade in building shade; matte rain-beading character skin vs wet cloth/leather | `under.ts`, `character-materials.ts` | `test/under-shade.mjs`, `kits/test/character-materials.mjs` |
| Black trim staying dark under lamps; silver panel flop; tyre smoke; near-lens shard fade & landing | `lights.ts`, `vehicle-pbr-paint.ts`, `puffs.ts`, `crumbs.ts`, `debris-shards*.ts` | `test/trim-lamp-gpu.mjs`, `test/bits-near-gpu.mjs`, `test/phase4c-gpu.mjs` |

### Street-tree tiles

`StreetTrees` (`engine/page/street-trees.ts`), `createStreetTreeAtlas` (`engine/page/street-tree-atlas.ts`), `engine/page/street-tree-mesh.ts`, and `createStreetTreeView` (`engine/page/street-tree-view.ts`) render surveyed SF street trees, palms, hedges, and planter shrubs as realistic PBR instanced meshes matching vehicle lighting (`?treeMesh` enabled by default; `?treeMesh=0` restores voxel crowns for A/B comparison, #2647). Sector makers transfer 12-word records from `bay_trees` over dedicated 500-cell tile reply ports.

- **Procedural PBR atlas & templates:** At init, `createStreetTreeAtlas` synthesizes two mipmapped `rgba8unorm` textures (`512×512` desktop / `256×256` phone, zero network fetches) on a gutter-padded 4×2 grid: five fine-scaled botanical foliage tiles (56–68 realistic overlapping leaves per cluster, zero painted brown twigs) with Castano coverage-preserving mip alpha plus three seamless tileable tiles (fissured rough bark, rich dark tree-well soil with fallen leaf flecks, light weathered concrete rim) with tangent-space normals, roughness, and micro-AO/translucency. All 22 deduplicated 48-byte template ranges upload once: 64-card L0 irregular multi-tuft curved botanical leaf-card canopies across all 5 broadleaf forms with volumetric spherical normals, lifted underside AO, and 32 clump IDs, lush multi-tier arched palmate fan and pinnate feather palm fronds, organically S-curved flared trunks with 4-station curved 2-level 3D scaffold branching and slope-aligned recessed concrete sidewalk tree wells (lifted across the full well footprint above discrete sloped sidewalk steps from `ground_at`/`surface4_at`/`world_kind` for all `FLAG_PLANTED` and paved sidewalk trees, hidden when felled), plus companion scattered fallen well leaves.
- **Dual prewarmed pipelines & species PBR:** Four `first5m` pipelines compile and warm-draw before loader dismissal (`street-trees-opaque`, `street-trees-opaque-vel` with back-face culling and Early-Z for trunks, branches, and wells; `street-trees-foliage`, `street-trees-foliage-vel` double-sided alpha-clipped at 0.45 for canopies, fronds, and fallen leaves). The shader applies shared `shadePbrAo`, wrap-diffuse and multi-scatter canopy fill, subtly desaturated SF botanical greens with per-tree hue/value variety, species-authentic bark/branching silhouettes and realistic urban trunk girth across all 7 DataSF forms (`broadleaf`, `plane`, `ficus`, `gum`, `cypress`, `fan`, `feather`), warm backlit foliage translucency, shared `g.weather.x` rain darkening with spherical-normal satin leaf sheen (capped `<= 0.04`), continuous wind sway plus UV-weighted leaf-tip flutter (keeping tree wells static), and `rg16float` TAA velocity.
- **Budgets:** Desktop reaches 260 m (1,280 trees, 8,192 tree parts + 4,096 hedge lobes to 80 m; at most 24 draws, 3 MB GPU buffers); phone reaches 120 m (320 trees, 1,536 parts + 512 hedge lobes to 40 m; at most 12 draws, 0.8 MB buffers, 1.6 MB total including the 256×256 atlas and veil, and 32,000 in-view triangles). `pack()` writes 48-byte instances and advances its upload revision; `markUploaded(revision)` runs strictly after `queue.writeBuffer`.
- **Veil, trunks, damage & felled trees:** `tree-veil.ts` maintains an eye-following `rg16uint` column veil (`520²` desktop / `240²` phone) with texel-diagonal and drooping palm-frond margins so primary `cs_vis` rays skip voxel leaves where mesh crowns are drawn whole while sun maps, GI, reflections, picks, and physics keep reading the underlying voxel crown. Makers omit trunks at `<= 40 cm` (`tree_trunks_drawn(1)`) while keeping mover collision solid; `castTrunkShadows` feeds up to 128 nearest trunk boxes (`<= 110 m`, desktop only) into dynamic shadows. `editLeaf` / `applyEdit` / `followEdits` collapse torn clumps (`clumpMask32`) in the vertex shader, and `FallenTrees` (`fallen-trees.ts`) transitions felled trees seamlessly to posed lying instances (`MAX_DOWN = 16`, `piece.meshDrawn = true`). Checked by `street-tree-atlas.mjs`, `street-tree-mesh.mjs`, `street-trees.mjs`, `street-tree-view.mjs`, `tree-veil.mjs`, `wgsl-dawn-check.mjs`, and `street-tree-look.mjs`.
- **Wind-synced dappled canopy shadows:** `canopyLeafDapple` (`engine/page/march-shade/sun-sky.ts`, called from `lit-primary.ts` under `HAS_TREADS` before `sampleDynamicSunShadow`) probes at most two `kindNear` cells along `g.sun` at `sunBlock` (1.2–30 m) and lifts shadowed daytime ground (`earth`, `grass`, `sand`, `asphalt`, `concrete`) within 80 m only when the blocker is non-cloth `LEAVES` (`(bKind & 15u) == 13u && (bKind & 128u) == 0u`). Its period-128 sun-plane pattern (`g.sunLevel[0].base`) drifts with `shadeExtra.windInfo` / `windState`, fades cleanly over 45–80 m, and leaves building, pole, awning, car, and dynamic trunk shadows solid. Checked by `engine/test/dappled-leaf-shadow.mjs`.

### Architectural fittings

`Fittings` (`engine/page/fittings.ts`) and `createFittingsView` (`engine/page/fittings-view.ts`) draw awnings, shop signs, fire escapes, railings, and brackets as true-thickness parametric meshes in place of cells by default on SF (`?fittings=0` restores legacy ironwork cells for A/B; zero buffers or frame work when off). Sector makers (`worker.ts`) transfer 16-word records and UTF-8 lettering over 250-cell tile ports (`fitting-wire.ts`), and both makers and the paged core (`paged-runtime.ts`, `paged-bricks.ts`, `world.ts`) set `fittings_drawn(1)` so edited/reloaded sectors omit ironwork cells at `<= 40 cm` while physics cores keep `fittings_drawn(0)`.

| Limit | Desktop | Phone |
| --- | --- | --- |
| Fittings drawn | 512 | 128 |
| Reach | 200 m | 80 m |
| Draws | 12 | 8 |
| Triangles | 120,000 | 20,000 |
| Memory (page + GPU) | 1 MB | 0.35 MB |

Templates deform from base+slope vertex buffers so awnings scale without stretching hems, prewarm in `first5m` (`warmFittingPipelines`), share `shadeExtra.windInfo`/`windState` awning sway, and read `shopSceneLightWgsl` lighting plus shared Plaster & Chrome rain wetness directly from `g.weather.x` with zero new bind-group entries (awning `0.86` → `0.45` at `0.62x` with dry undersides, enamel `0.32` → `0.12`, painted ironwork `0.52` → `0.25`, wood/plaster trim `0.62`/`0.78`). Unlit sign boards and lent atlas lettering (`StorefrontSigns.lend`, up to a quarter of slots) receive dusk/night local street-lamp irradiance plus a `0.22` night readability floor; procedural `shop-joinery.ts` awnings only run on legacy outlines and never overlap `House.fittings` canopies. Knocked-down fittings retire via `fallenFittings` (last 4,096 IDs); checked by `engine/test/fittings.mjs`, `games/voxels-world/test/wgsl-dawn-check.mjs`, and `engine/test/fittings-look.mjs`.

## Where a moving thing is drawn

Because `mover.ts` steps bodies off-thread and answers a frame later, `drawAhead` (`main/physics-bridge.ts`) extrapolates vehicle and awake Dynamic SBV poses (`physics-sbv-bridge.ts`) from the last two solver answers and `simDt`, bounded by the next tick's `poseHorizon`, two sample intervals, or 100 ms wall time (up to 200 ms queued on desktop straight driving; cancelled on impact knocks `KNOCK_SPIN > 3 rad/s`, easing heading mismatches over 0.12 s and small position errors by 2.5 cm/frame). Gauges and acceleration read motor speed, while wheels and suspension use the drawn chassis pose.

On foot, `person.ts` extrapolates the player body the same way against walls, ground, parked cars, and people (`person-pace.mjs`). If the solo mover stalls past 0.1 s during a heavy collapse, `walkOn` temporarily walks the player locally against the page's world and reconciles cleanly (`place` + `kick`) once the mover replies (`foot-late.mjs`). `footEye` (`engine/page/eye.ts`) casts 3–25 cached clearance rays (≤ 37 max) around doorways, shelves, and corners to keep the third-person camera smooth and wall-free (`person-camera.mjs`). `?ahead=0` or `engine.ahead = false` disables extrapolation for A/B measurement.

## Traffic collisions

SF posts street impulses before requesting the next physics step and pauses additional street collision responses while an earlier step is in flight so pre-impact replies never double rebounds. Street checks use solver ground velocity along travel (never `drawAhead`). Buses on route rebound only the inward normal component, preserving sliding momentum, with a 0.45 s cooldown allowing up to 10 cm clearance recovery per fresh pose. Waking traffic joins the solver with incoming velocity while clamping further inward overlap until placed (`games/voxels-world/test/traffic-impact.mjs`).

## Summon a car

Open the in-game phone (`↑` or touch phone button) → **Valet** → **Your vehicle** to pick from the launch fleet, preview a paint swatch, and press **Request vehicle** on foot to park it on a clear nearby street (`G` or touch car key repeats the current choice, replacing the previous summoned car). In shared worlds, the server owns parking and keeps each player to one active Valet car ([the valet](/multiplayer#cars-by-valet)).

## Paint finishes

Fictional makes display flat icons and metallic badges from `engine/page/brands/` across Valet, Respray, vehicle-entry notices, and Auto Stores (`games/voxels-world/test/brand-ui.mjs`). Garage cameras frame the car beside the paint rail on desktop and in the upper half above GPU-drawn swatches on phones.

Respray finishes map to OEM material IDs (`OEM_MATERIALS` in `husk-materials.ts`, listed once in `FINISHES` in `paint.ts`): **Gloss** (`4`), **Metallic** (`0`), **Pearl** (`1`), **Satin** (`2`), **Matte** (`10` — zero clearcoat/metal, roughness `0.78`, flat flop), and **Brushed** (`3`). `save.ts` stores Matte alongside a backwards-compatible Satin flag; Garage Respray, Auto Stores, and the Car Podium share one `paintPicker` (`engine/test/podium-craft.mjs`).

## License plates

Every sculpted road vehicle except the scooter wears a real-proportion California rear plate (`vehicle-plates.ts`, `vehicle-plate-{mesh,atlas}.ts`, `vehicle-pbr-plate.ts`):

- **Placement:** `plates` in `sculpted-car-manifest.ts` defines center, tilt, parent part, and holder depth so plates deform and detach with their panel.
- **Uniqueness:** `PlateRegister` prevents duplicate visible serials, retaining serials across parked wakes and Valet recalls (releasing after 7,200 undrawn frames). Shared worlds derive plates from body IDs and transmit only bare mounts (`plate: null`).
- **Format & rendering:** Standard plates use `8ABC123`, `9ABC123`, or ~1/12th mirrored `123ABC1` (filtering `REFUSED` words), with month/year stickers (blue/yellow/red/green/orange rotation, 2027 green; 1/25th expired); buses, trolleybuses, and patrol cars wear 7-digit `CA EXEMPT` plates with no stickers. Plates append as each tier's final batch (omitted on L4 > 450 m), sampling one shared 1024×400 SDF atlas (`plate-atlas-data.ts`, rebuilt via `engine/factory/plates/bake.py`) with embossing, screws, road film, and night plate-lamp glow (`engine/test/license-plates.mjs`).

## Vehicle damage

Vehicle damage unifies authoritative 120 Hz Rust physics (`engine/core/src/bodies/living/`), the 10 cm Rust displacement field (`crash_field.rs`), and sculpted `VLOD1` PBR destruction with zero voxel pop-back across intact, crumpled, panel-detached, wheel-detached, tire-shredded, glass-shattered, and burned-hulk states:

- **Impacts & scrapes (`living/blows.ts`, `living/scrape.ts`, `crash-field.ts`).** `STRUCK` records report impact location, closing speed, impulse, and flags (ignoring pedestrian bumps so walking into a car never dents it). `living/blows.ts` merges multi-frame bumper-then-body hits within 5 frames for camera shake, audio, rumble, and sparks; `living/scrape.ts` turns sustained rubbing (`SCRAPE`) into a 0..1 intensity for sparks and grinding audio without shaking the camera. Blows `>= 1.8 m/s` append to `DeformState.impacts` (no cap or merge), enforcing a rigid occupant survival box (`computeOccupantSurvivalEnvelope`) so high-speed frontal, pole, T-bone, and rollover crashes keep `0.0 mm` interior cabin intrusion.
- **10 cm Rust crash field & GPU bridge (`crash-field.ts`, `vehicle-damage-bridge.ts`, `vehicle-damage-wgsl.ts`).** The sole live deformation mode is `'field'` (`setCrashMode('legacy')` throws `RangeError`). On impact list changes, `crash_field.rs` builds an `rgba16float` 3D displacement+strain texture (1 car/frame, nearest first, throttled to every `CRASH_FIELD_GAP = 4` frames after the initial blow; half-res on phones) clamping texels clear of the survival box and wheel envelopes.
  - Intact sculpted cars (`impactCount === 0`) stay on fast instanced Early-Z pipelines (`SCULPTED_CRASH_DEFORM = false`, binding a 1×1×1 zero texture); damaged cars partition onto prewarmed per-car pipelines (`SCULPTED_CRASH_DEFORM = true`, retaining 1-frame `prevCrashGrid` for TAA velocity) applying `vehicleDamageFacets` (crisp folded plates guarded against triangle inversion), `vehicleDamageScrape` (primer/bare-steel streaks along strain ridges while buckled lacquer stays glossy), and `vehicleDamageLampCrack` (smoked shattered headlamp/taillight lenses + electrical flicker). `crashPointCpu` samples the exact uploaded grid on CPU for wheels and vents.
- **Progressive panels, loose debris & under-structure (`vehicle-damage-{map,panels,understructure}.ts`).** `vehicle-damage-map.ts` maps the 6 authoritative `panel_health[6]` slots, breakaway bones, 6 glass panes, and wheel corners across all LODs `L0`–`L4` (`computeSculptedHiddenMask` prevents regrowth on LOD swaps). `PanelSpringTracker` drives fixed-120 Hz unlatch, hood cowl-hinge lift, drooping bumpers, bouncing tailgates, and jammed doors (combining core `panel_health` with local `DeformState.panelLoose` so chase-camera hits spring rear lids visibly). `DetachedPanelTracker` retargets detached panels straight onto `living/mod.rs` rigid bodies (`piece.meshDrawn = true`). `computeUnderstructureRevealMask` lazily renders internal mechanical structure across 8 reveal zones (0 draws when intact) and resolves radiator/engine-bay anchors into `puffs.ts` steam (`>= 0.25`) → smoke (`>= 0.52`) → fire (`>= ENGINE_FIRE` / `NEAR_WRECK_WEAR`).
- **Glazing & bullet damage (`vehicle-damage-glass.ts`, `cockpit.ts`).** Distinguishes laminated windscreens (crisp bullet hole + growing radial/concentric Voronoi crack web packed into `SculptedPose.dash.yzw`, bounded against photo-measured contrast in `kits/test/vehicle-bullet-glass.mjs`) from tempered side/rear panes (single-shot full pane shatter tracked via `DeformState.shatteredPanes`, retaining opaque ceramic-frit borders and spawning tumbling shards + shatter SFX). Bodywork triangles stop lower-door rounds from breaking far windows. `syncCockpitWindshieldDamage` projects the exact windshield aperture into `cockpit.ts`, clearing wipers/rain on shatter and restoring cleanly on repair.
- **Shootable & deflatable tires, buckled & detached wheels (`vehicle-damage-tires.ts`, `vehicle-damage-wheels.ts`, `wheels.ts`).** Firearm rays intersect steered tire annuli outside `TIRE_RIM_RATIO = 0.62`, bleeding `tire_pressure` at 120 Hz over ~0.87 s (`WORLD.tireDeflate`), dropping that corner 8–10 cm, cutting grip, pulling steering toward the flat side, adding wobble, and shredding the tire off the rim above 30 km/h (bare-rim sparks + `WORLD.rimScrape`). `vehicleDamageTireSquash` squashes flat sidewalls with zero `crashGrid` reads; shredded tires hide `*_Tire` spans while retaining sparking `*_Forging` rims; `DetachedWheelTracker` renders detached rolling GLB wheels while leaving calipers/rotors mounted on the hub.
- **Burned hulks, vents, snapshots & Repair (`sculpted-wreck.ts`, `vent-face.ts`, `vehicle-damage.ts`).** Exploded sculpted cars render as charred hulks (soot/rust/ash via `vehicleDamageChar`, flat tires, detached panels as loose sculpted bodies; non-planar cleaved chunks fall back to dark voxel pieces). `resolveEngineVent` anchors fire tongues and trailing smoke inside the crushed bonnet (thinning within 1.2–4.5 m of the camera). Shared worlds persist compact revisioned `controls.damage` snapshots (including `bulletGlass` and tire states) so late joiners and server restarts rebuild identical damage; solo play queries `Ask.hurts` (`coreHurt`). Pressing `F` (touch **Repair**, D-pad right) clears dents, cracks, panels, tires, and engine fire.

## What the page refuses

`engine/test/client-security.mjs` verifies every boundary guard:

- **Body rebirth (`BORN`):** A `BORN` record for an existing ID destroys the old piece cleanly; `Born.carved` retires fine looks permanently while `living.ts` keeps seats, lamps, and damage state aligned.
- **Server records (`told.ts`):** Truncated or misaligned records stop parsing cleanly while retaining prior valid records.
- **Host messages (`host.ts`):** Accepts and posts messages only to the same origin, `https://zahynailo.dev`, or `127.0.0.1`/`localhost` (never `'*'`).
- **Sign images (`screens.ts`):** Allows only same-origin paths, `https:` URLs, and raster base64 `data:image/{png,jpeg,gif,webp}` (rejecting `javascript:`, `blob:`, cross-origin `http:`, and SVG).
- **Far-model paths (`far.ts`):** `?far=` and `?farlanding=` must pass `samePath` (no scheme, `//`, `..`, or backslash, even percent-encoded).
- **Bounded URL numbers (`march.ts` `bounded`):** Clamps `workers` (1–8), `pool` (16–2048 MiB), `levels`, `grid` (2–32), `suntiles` (0–64), `fine` (0–2), `scale` (0.25–1.5), `tries` (1–64), `panes` (1–8), `through` (0.1–64), `farfaces` (100k–20M), `farreach` (0–20 km), `farthest` (100 m–50 km), `farnear` (0–5 km), and `fardetail` (0.05–16). `bay.ts` forwards `?ll=` only as two finite coordinates.

## Device classes and what each holds

`bay.ts` decouples OS memory ceilings (`memoryTierOf`: `'constrained'` for iOS/iPadOS WebKit, `< 600` px touch screens, and `<= 4 GB` RAM → `BUDGETS.phone`; `'standard'` → `BUDGETS.desktop`; `'large'` gated on `>= 12` cores, `>= 2 GiB` `maxBufferSize`, and `ultra` → `BUDGETS.ultra`) from GPU render quality (`min | med | high | ultra`) and touch-only input (`TOUCH_ONLY`). `BUDGETS` in `bay/budgets.ts` is the single fixed memory map per tier.

| Resource | Phone (`constrained`) | Tablet | Desktop (`standard`) |
| --- | --- | --- | --- |
| GPU brick pool (`trees`) | 64 MiB (80 MiB Med+, ≤ 112 MiB cap) | 160 MiB | 256 MiB |
| Sector maker workers | 1–2 | up to 3 | up to 6 |
| Main / mover sector cache (`Kept::Cells`) | 4–8 / 10–16 | 24 / 48 | 32 / 64 |
| Tile bytes / VXPK pack cache (page & far worker) | 16 MiB / 8 packs (16 MiB) | 36 MiB / 8 packs (32 MiB) | 96 MiB / 24 packs (128 MiB) |
| Far model faces (20 B each) | 1,500,000 (~30 MiB) | 5,000,000 | 12,000,000 |
| Max canvas cap / render scale / sun / dyn shadow | `1.44M` Med (`1.60M` High+) / 1.0× / 512 / 512 | 0.85× / 1024 / 1024 | 1.0× / 1024 / 1024 |
| Voxel GI / ReSTIR-DI / Froxel fog | off (auto-detect cap `med`) / lazy `80×48×32` | on / `120×68×48` | on / `160×90×64` |
| TAA sharpen / meta / sparse vis / split refl / GTAO | on (`med`+) / off / on / off / spatial half-res | on / on / on / on / temporal | on / on / on / on / temporal |
| Storefront signs / People plates / Map raster | 256×64 (4 MiB) / 2×8 (4 MiB) / ½× (1 MiB) | 512×128 / 4×8 / 1× | 512×128 / 4×8 / 1× |
| AI audio PCM cache (`sound/ai.ts`) | 16 MiB streams + 4 MiB SFX (beds lazy) | 48 MiB + 12 MiB SFX | 192 MiB + 32 MiB SFX |
| Play caps: ambient living / bodies / fires / edits | 6 / 48 / 1,200 / 3 MiB | 16 / 240 / 12,000 / lossless | unbounded / 240 / 60,000 / lossless |
| Street radius / held 1 km squares / faces | 450 m / 6 / 48 | 1,200 m / 12 / 160 | 1,500 m / unbounded / 256 |

Three specialized tiers handle edge hardware (`?tier=` overrides ahead of auto-detect):
- **`igpu`** (Intel UHD 770 / Iris Xe / Vega): caps backing canvas at 921,600 px (`480k` px on `min`), selects `Min` preset (`512` sun maps, `64` px env probe, `FAST_SHADE` + `20` local lights, `4.5` march detail, `12` px far cutoff, 1 shadow tile/frame, see-through sky/Fresnel glass, no GI/ReSTIR/GTAO/clouds/froxels/TSR), and defaults to locked 30 fps when 60 fps is unreachable (`shouldDefaultTo30Fps`).
- **`ultra`** (high-end desktop): `2048` sun & dynamic shadow maps, 24M far faces, 512 MiB brick pool, `200×112×80` froxels, volumetric clouds, `256` px env probes, 2.4 km street radius, and `1.0` scale (supersampling opt-in). `maxBodies` stays 240 on both `desktop` and `ultra` to protect single-threaded solver step time.
- **`xr`** (headset): two eyes, no ReSTIR, `1.0` scale, and short `0.75` temporal history.

- **Boot micro-probe & zero-stutter live auto-adjust (`auto-detect.ts`, `gpu-probe.ts`, `graphics-setup.ts`).** On a cold cache miss (`village.autodetect`, 30-day resolution-independent `hardwareFingerprint` cache; bypassed by `?bench=0`, `?tier=`, `?quality=`, or `navigator.webdriver`), `probeGpuCapacity` runs a `<= 180 ms` offscreen WebGPU micro-probe (`300 ms` manual), subtracting paired 0-draw `fenceMs` overhead, converging batches to within 12%, and keeping the lower quartile (`__vwProbe`, `__vwBoot`). `selectQualityTier` evaluates frame cost against `dpr <= 2` backing pixels with an 8% hysteresis margin (`TIER_DECISION_BAND`), decoupling iOS jetsam memory caps from GPU shading tier so flagship phones probe onto `med`.
  - During active gameplay, `STUTTER_INDUCING_SETTINGS` (pipeline recompiles, target reallocations) never auto-adjust; live adaptation uses only `ZERO_STUTTER_LIVE_KNOBS` (`renderScale`, pre-warmed `QUALITY_STEPS`, and `createAutoSettler`'s silent session-only 30 fps pacer lock). Manual preset changes show `"Applying settings, please wait…"`, yield one paint, compile asynchronously while reusing compatible pipelines, and release disabled passes cleanly (`releaseDisabledPasses`).
- **Frame pacing, lock climbing, and resolution governor (`perf-mode.ts`, `res-governor.ts`, `gpu-frame-cost.ts`).**
  - `createRefreshMeter` measures display cadence from rAF timestamps (`refreshPeriodOf`, gated by `shareOnPeriod >= 0.5`) and `createFramePacer` locks to whole refresh multiples (`Quality >= 30`, `Performance` nearest 60 — e.g. 55 on 165 Hz, 72 on 144 Hz, 60 on 120/60 Hz). `createLockClimber` steps Performance up to faster whole refreshes (e.g. `55 → 82 → 165` on 165 Hz, `?climb=0` disables) once 95/100 frames finish under 88% of the shorter interval, stepping back if 7/64 frames come late; above 72 fps, `turns.ts` alternates GI/froxel and traffic/ped updates. `createFixedStep` runs physics at 60/120/240 Hz independently of display rate.
  - On non-Apple desktop GPUs (`passesInOrder`, `?framecost=0` disables), `gpu-frame-cost.ts` timestamps every render/compute pass and steers `res-governor.ts` toward 85% of the frame budget (shedding optional passes before reducing scale). On tile-based GPUs and unclocked browsers (Safari, phones), the governor steers on GPU-caused late intervals (filtering out CPU-bound frames and arrival/compile settle windows). When the floor with all steps shed still exceeds the target (`> 15%` slow late share), the governor restores resolution and asks the pacer to hold the next slower whole-refresh lock evenly (`lockMs`, releasing only when a periodic check drops `<= 5%` late), eliminating 1-refresh/2-refresh judder.

### What the realm holds in memory on a phone

On iOS WebKit, `com.apple.WebKit.WebContent` hits the OS jetsam `per-process-limit` at **2048 MiB**, with WebGPU buffers and textures charged to `WebContent`. Target operating footprint is **`< 1.3 GB`**, guarded at `1331 MiB` boot peak and `1640 MiB` play peak (`engine/test/webkit-footprint.mjs`, `engine/test/phone-memory.mjs` 1200 MB page-counted ceiling / `stress-memory.mjs --guard` 1050 MB).

Key mobile memory reclamation paths:
- **GPU texture compression & compact targets (`tex-compress.ts`, `target-fit.ts`).** Requests `texture-compression-astc` / `texture-compression-bc` to compress car, character, and street-furniture mips in `<= 1 MiB` bands (`astc-6x6` 9× smaller albedo, `astc-4x4`/`bc7` 4× smaller material maps, uncompressed semantic alpha masks), uses `rg11b10ufloat` for alpha-free HDR targets, runs `MapGpu` at 1× (no MSAA) with simplified low-rise geometry, drains `onSubmittedWorkDone()` before orientation-flip target reallocations, and releases screen targets on `visibilitychange: hidden`.
- **Demand-loaded landmarks & lean Wasm workers (`bay/landmark-demand.ts`, `bay.ts`, `worker.ts`, `wasm.ts`).** Splits `landmarks.bin` into a ~0.5 MB stub plus gzipped per-ID packs (`PHONE_MAX_LOADED_LANDMARKS = 6`), pre-evicts old Bay packs via `bay_drop` before loading new ones (`MAX_PHONE_INFLIGHT_TILES = 2`), serializes non-isolated static-pack worker handoffs, detaches consumed one-shot `ArrayBuffer`s via `releaseBuffer` (`ArrayBuffer.prototype.transfer(0)`), runs makers in lean recycle mode (`bay_lean_recycle(1)`, 40 MiB worker ceiling, 256 KiB scratch), and caps `World.edits` at 3 MiB on phones.
- **Bounded far bands, street squares & model residency (`far.ts`, `kits/open-world/street/`, `husk-residency.ts`).** Defaults phones to an 8 km far radius (6 km under `saveData`/3G), disables unseen finer-band prefetch, trims stale out-of-view bands down to `unseenBudget`, evicts street squares behind `streetRadius + 150 m`, shares one idle-reclaimed `streetfaces.ts` worker (`350 ms` idle), caps phone wheel/character/car GPU models via LRU eviction, and drops `piece.bent` buffers after 1.5–3 s off-screen.

Key memory and smoothness verification scripts:
- `node engine/test/play-gate.mjs [--profile desktop-ultrawide|desktop|owner|phone|phone-landscape] [--prefs auto|min|med|high|ultra] [--dist <dir> | --url <site>] [--route clay|columbus] [--seconds 30] [--stand] [--json file]` — primary smoothness and GPU/CPU attribution gate (`play-verdict.mjs`: median ≥ 90% target, p95 ≥ 50% target, ≤ 1 stall > 150 ms/min, max gap ≤ 250 ms, ≥ 90% even refresh pacing, zero late compiles on phone, zero GPU errors). `--profile owner` tests headed Chrome on a 3384×1289 164.9 Hz headless Sway output (`screen165.mjs`, requiring ≥ 97% locked 82/165 fps + input-to-screen timing). Diagnostic modes (`--trace`, `--census`, `--ablate`, `--shots`, `--record`, `--chrome-trace`) exit 2 (void) so profiling runs never stand in for smoothness claims.
- `node engine/test/scenarios.mjs --all --dist <dir>` — 7 deterministic downtown SF stress presets (`pileup-intersection`, `blasted-block`, `rush-hour-rain-night`, `freeway-chain`, `settings-mid-chaos`, `streaming-dash`, `tower-collapse`) with `--smooth-guard` and inbox anomaly capture.
- `node engine/test/drive-soak.mjs --dist <dir>` & `node engine/test/chaos-soak.mjs --dist <dir>` — multi-minute deterministic high-rise crash/rocket/streaming soaks guarding against per-km memory growth and ground glitches.
- `node engine/test/stress-memory.mjs --dist <dir> --guard` & `npm --prefix engine run sf -- --only sf-phone-min-memory --dist <dir>` — 5 km scripted phone memory & tier-switch reclamation checks.
- `node engine/test/replay-session.mjs --all --dist <dir>` & `node engine/test/wasm-core-memory-soak.mjs` — recorded session replay and 5 km headless Wasm soak (`<= 2 MiB/km` slope).
- `node engine/test/stream-r3.mjs` & `node engine/test/stream-r3-gpu.mjs [--phone]` — high-speed 150 mph streaming, forward-cone, and invisible-hit gates.
- `node engine/test/sf-logos.mjs --dist <dir>` — rooftop logo legibility & worker-paint verification.

## Loading time

`loading.html` shares the hardware progress strip (`load-strip.ts`) with the app shell, inlining ~5 KB of kit CSS (`sf/loading-page.mjs`, reading `vw.hwBuild`) so postcards and progress chrome render before stylesheets arrive. Elapsed digits step on the browser compositor (with a screen-reader text clock). Each stage estimates remaining time from timed launch ranges weighted by live progress, persisting the last three uninterrupted launches in `voxelwright.loadingTimes.v1`.

## When it cannot open, or the GPU is lost

Public builds check for WebGPU and unsupported in-app social webviews before loading the game, offering **Copy link** or **Try again** on module errors ([deploy assembly](/deploy#assembly)). Once running, `loading.fail()` releases loader guards and `main/fail-card.ts` shows a modal reload/retry card preserving the first root-cause diagnostic.

On tab backgrounding, the frame loop pauses drawing and reconfigures the swapchain on return; `left-page.ts` holds a Web Lock to prevent multi-GB BFCache retention and immediately terminates workers and destroys the GPU device on `pagehide`. Browsers with blocked storage keep progress in memory with a notice once play begins (`games/voxels-world/test/public-launch.mjs`, `engine/test/sf-lost.mjs`).

## The frame-pace probe

Phones cap submitted in-flight GPU frames at two (`?gpuCap=0|2|3` overrides); skipped refreshes do not consume a pacing slot (`duePacedRefresh`), while input and fixed simulation continue.

`?pace=1` enables the zero-allocation frame-pace ring (`pace-probe.ts`, default 3,600 frames, up to `?pace-frames=36000`; 1 boolean check when off). Each frame logs:
- **Timing:** `presentDtMs` (rAF-to-rAF delta), `targetMs`, `refreshMs`, `simSteps`, `renderScale`, `shed`, and `eye` (SF metres).
- **CPU buckets (`main.ts` `laps`):** `playerTickMs` (`steer`), `wasmSimMs` (`fallOn` + `step`), `streetAiMs`, `tileUnpackMs` (`update` + `spoil`), `gpuEncodeMs`, `swapWaitMs` (`present`), `domHudMs`, and `gapMs` (vsync wait + off-frame handlers/GC).
- **GPU buckets:** `visTrace`, `shade`, `gi`, `restir`, `froxel`, `envProbe`, `piecesHero`, `postFx`. `main.ts`'s frame clock is the sole `timestamp-query` owner (adding `PACE_CLOCK_PHASE` every other timed frame when `?pace=1` is active); buckets that ran unstamped report `untimed` (never `0`) — `shade`, `piecesHero`, `visTrace`, `restir`, and `envProbe` stay `untimed` where render-pass/indirect timestamps are unreliable or cause driver device loss on tile-based backends.
- **Event bits (`mark`):** `TILE_SWAP`, `FAR_UPLOAD`, `BOX_SHIFT`, `POOL_EVICT`, `BODY_SPAWN`, `SHADER_COMPILE`, `ENV_PROBE_WARMUP`, `BREAKER_SMASH`, `CHECKPOINT_BURST`, `HUD_REFLOW`.

Read the ring via Studio extension `pace` (`game_ext_pace_status`/`dump`/`reset`) or drive headed Chrome with `scripts/frame-pace.mjs` (writing `pace-report.json` schema `voxelwright.pace-report/3` and `pace-strip.png`):

```sh
node scripts/frame-pace.mjs --mode quality --seconds 60 --out out/q30
node scripts/frame-pace.mjs --sf --dist engine/dist-sf --fps 60 --eval "..."
node scripts/frame-pace.mjs --dump out/ring.json --target-ms 33.333
node scripts/frame-pace.mjs --compare out/before.json out/after.json
node scripts/frame-pace.mjs --race bay-to-broadway --mode quality --dist DIR --out out/race
node scripts/frame-pace.mjs --race bay-to-broadway --mode performance --stall 5 --dist DIR --out out/race
node scripts/frame-pace.mjs --bench --scale 0.7 --sf --dist DIR --eval "..." --seconds 30 --out out/bench
python3 -I scripts/blown-pixels.py frame.png
```

- `--bench` measures raw frame cost (fixed 1920×1080 `--size`, pinned `--scale`, governor/pacer off, `--disable-gpu-vsync --disable-frame-rate-limit`).
- `--race <course-id>` drives the Quick Race course end-to-end using [scripts/race-pilot.mjs](https://github.com/voxelwright/voxelwright/blob/main/scripts/race-pilot.mjs) (corridor wall clearance, traffic passing/braking, stuck-reverse recovery) and logs race hitches with course metres and SF coordinates (`--stall N` saves screenshots and ring excerpts on stalls).
- `analysePace` (`pace-probe.ts`) evaluates whole-vsync metrics (`periodMs`, `vsyncs`, `targetVsyncs`, `lockPct`, `sawtoothP95`, `alternatingPct`, `hitchesMissed`, `hitches25x`, `longestFreezeMs`, plus `raw` pre-vsync fields), blaming each late frame on the largest CPU/GPU bucket excess over median. Target pacing bar: `lockPct >= 95`, `sawtoothP95 <= 2.5 ms`, and `0` `hitches25x`.

## The motion probe and gameplay-slice playtests

`?motion=1` records per-frame ridden-car drawn vs solver poses, speedometer, eye, inputs, TAA history resets, mover sim time, contacts, LOD changes, and solo mover worker timing (`queueWaitMs`, `readyMs`, `waitHereMs`, `supportMs`, plus `step-stats.ts` stage breakdowns and core `work` counts on handlers `>= 30 ms`, `__motion.dump()`). On desktop, `step-budget.ts` caps each mover step to what recent steps finish within 33 ms (≥ 2 solver steps) while scaling `poseHorizon` to match (`mover-pace.mjs`).

- `node engine/test/playtest-action-slice.mjs` (Action Slice 1): walks to a car, drives into traffic and a wall, dismounts, and fires rockets/charges, judging driving smoothness, slow-motion, snaps, speedometer, eye jerks, stalls, late compiles, and `cold-draws` after loader dismiss (`playtest-action-slice-unit.mjs` runs headless unit checks).
- `node engine/test/playtest-slice2.mjs` (Gameplay Slice 2, 22:00): drives 130 km/h along Post St to a walk-in restaurant, dismounts, sprints, jumps, enters and exits the shop, adding night speed, streaming-ahead, doorway-crossing, and `engine.walkIn` readiness assertions (`playtest-slice2-unit.mjs`).

## The frame-cost ledger

`scripts/frame-ledger.mjs` attributes per-pass frame milliseconds in running SF (`ledger.json` and `ledger.md`) using `engine.burst(n)` (back-to-back unthrottled GPU frames), the page's frame clock, and `engine.off` ablations along the recorded chase rail (`scripts/frame-ledger-rail.json`):

```sh
node engine/sf/build.mjs --fast --reuse <an earlier dist> --out DIR
node scripts/frame-ledger.mjs --dist DIR --out out/ledger
node scripts/frame-ledger.mjs --dist DIR --only sweep --stations start
node scripts/frame-ledger.mjs --report out/ledger/ledger.json
ENGINE_TURNS=4 node scripts/frame-ledger.mjs --dist DIR --shared --paired wgsl:NEAR_PROBES=false,wgsl:OCTANT_SKIP=false
ENGINE_TURNS=4 node scripts/frame-ledger.mjs --dist DIR --shared --only census
```

Experiments (`--only`): `sweep`, `sizes`, `ablate`, `speed`, `cars`, `race`, `march` (freezes individual march passes via `march.ablate` or compiles out `SHADE_CUT` / `wgsl:` switches via `march.reshade`, with `--overlay` and `--budget-vis-per-mp` / `--budget-shade-per-mp` guardrails), and `census` (`engine.stepsBy()` step histograms, clock-free). On a busy machine, always use `--shared --paired <part>` to interleave A/B bursts under identical contention rather than trusting raw wall times.

## The stream probe

`?stream=1` (`stream-probe.ts`, Studio extension `stream` / `game_ext_stream_*`) splits `gapMs` between rAF ticks (`rafTicks`, `rafHoleMs`, `rafLateMs`), GPU queue completion (`gpuDoneMs`), sector takes (`takeMs`, `takes`, `evicts`), far uploads (`farMs`, `farTiles`, `farBytes`), `World.update` sub-stages, `aheadM` (`wholeAhead`), `heapMB`, browser long tasks, and worker message handler holds (`held`: `mover`, `smoother`, `shadow`, `bay take`). `analyseStream` classifies every late interval (`>= 1.5×` target):

| Class | What the interval showed | `by` |
| --- | --- | --- |
| `main-thread` | rAF ran late: something held the thread when due | `sectors`, `far`, a `held` handler, named script, `gc?` (`>= 8 MB` drop), or `unknown` |
| `no-refresh` | Thread was free and browser offered no refresh | `gpu-queue` (`gpuDoneMs > p90`) or `compositor` |
| `frame-work` | Previous frame overran its own laps | `world.update` sub-stage or pace CPU bucket |
| `pacer` | Refreshes arrived on time and were skipped | |

### The streaming bench

[scripts/stream-bench.mjs](https://github.com/voxelwright/voxelwright/blob/main/scripts/stream-bench.mjs) flies the eye along a course's racing line at fixed speeds so two runs request identical sectors at identical timestamps (writing `stream.json`, `stream-report.json`, and `stream-bench.json`):

```sh
node engine/sf/build.mjs --fast --out /tmp/sf-qa
node scripts/stream-bench.mjs --dist /tmp/sf-qa --speeds 0,20,40,80 --mode quality --out out/stream
node scripts/stream-bench.mjs --dist /tmp/sf-qa --speeds 40,80 --query "" --query "nearlead=1&asknow=1" --out out/ab
node scripts/stream-bench.mjs --dist /tmp/sf-qa --race --out out/race-stream
node scripts/stream-bench.mjs --compare out/before/stream-bench.json out/after/stream-bench.json
node scripts/stream-bench.mjs --judge out/stream/v40
node scripts/stream-bench.mjs --dist /tmp/sf-qa --speeds 0,67 --from 100 --to 2000 --profile --out out/prof
node scripts/frame-pace.mjs --compare out/before/v40/pace-report.json out/after/v40/pace-report.json
```

Use `--shared --paired tidy` for busy-machine A/B diffs and `--stall-budget 8` to fail on any main-thread hold over 8 ms.

### The stream simulator

`node engine/test/stream-sim.mjs` runs `World` headlessly along a recorded `--track out/stream/v20/stream.json` or `--line out/stream/stream-bench.json` under synthetic `--make-ms` makers (`--ask-a-frame` / `--no-lead` test legacy defaults). `engine/test/stream-at-speed.mjs` checks ask rates, ordering, and `askOnAnswer` throughput.

## The lighting budget

`light-budget.ts` and `perf-mode.ts` (`qualityProfileFor`, `profileStepMask`) enforce **Crisp Resolution First**: under sustained GPU load in Performance mode, the governor sheds optional lighting and detail steps before lowering render scale, keeping automatic floors at `>= 0.80×` desktop (`0.85×` Ultra; `0.70×` `fastMin` only at `>= 72 fps` limit on High/Ultra with TSR) and `>= 0.90×` phone (`0.95×` on Med over `1.44M` px + RCAS). When headroom returns, resolution recovers first, then shed steps restore in reverse order (interval-steered devices wait `5 s` calm / `30 s` probe before raising scale). `engine.graphics.resolution` exposes `pinned`, `pinnedReason`, effective floor, and `effective.steps`.

| Step | What it does |
| --- | --- |
| `fogHalfRate` | Refreshes froxel fog volume every other frame. |
| `giHalfRate` | Halves GI Z-slice voxelization rate (1/16 instead of 1/8) while keeping cascade cadence. |
| `giFarLean` | Quadruples medium/coarse GI Z-slice intervals (1/32 or 1/64), caps gather rays at 4 and à-trous at 2. |
| `sunTilesHalfShare` | Halves moving-frame sun-map tile GPU time share. |
| `lightsBudget` | Caps clustered lights to 48 (20 on `min`/`fastShade`), 64/cluster, and 8 in fog, ranked by forward-weighted `lightImportance` in four stable `orderByBands` bands. |
| `restirOff` | Disables ReSTIR-DI so shading loops capped clustered lights directly (auto-skipped in daylight when `<= 40` lights are lit). |
| `giOff` | Disables voxel GI, falling back to Med ambient (restored only after 240-frame dwell). |
| `gtaoOff` | Skips GTAO compute passes and binds the `1.0` fallback AO texture with zero pipeline switch. |
| `rcasOff` | Skips RCAS sharpening while preserving strength for recovery. |
| `coarseDetail` | Widens march cone and culls small far faces using Min detail (or 3 px on Min). |

Putting any step name in `engine.off` sheds it individually (`shedAll` sheds all); checked by `games/voxels-world/test/light-budget.mjs`, `graphics-setup.mjs`, and `engine/test/governor-upscaler-gpu.mjs`.

## Invariants

- Play input routes through `input.ts` via stacked modes (`push`/`pop`), never ad-hoc global key listeners (exceptions: standalone landing/entry/AI DOM modals).
- Every overlay pass records into the frame's command encoder and depth-tests against unified reversed-Z `to.depth`.
- A shared-world page applies state changes strictly in stream order.

## Check a change

```sh
cd engine
npm run typecheck
node test/all.mjs --changed       # checks covering modified files
node test/bench.mjs               # frame cost before and after
node test/drive-smooth.mjs        # 180 km/h vs standing smoothness & sun-tile pacing
```

- `test/drive-smooth.mjs` supports `--curve` (0/60/120/180 km/h), `--car`, `--ahead`, `--busy`, `--profile`, and `--sf <folder>`.
- `test/shader-isa.mjs` inspects Mesa Intel (`INTEL_DEBUG=fs,cs`) instruction counts, SIMD widths, and register spills/fills for `marchShade`, `marchVis`, TAA, and `puffs` against `engine/shader-isa-baseline.json` (`--record` updates intentional wins; CI checks the parser on recorded driver output via `node engine/test/shader-isa-parse.mjs`).
- Pass `?pool=`, `?grid=`, or `?levels=` to `/city` to test alternative pool and cascade sizes.

### Measuring impacts

Run `npm --prefix engine run sf -- --only sbv-hit` with Chrome, WebGPU, and pinned SF tiles. It fires ten consecutive rockets at a surveyed plaster frontage on the paged renderer, checking wall opening, blast audio, worker acks, smoke masks, and cumulative main-thread edit work across deferred effects (`<= 50 ms` ceiling per span and per frame, plus a 220 ms control check). Full-frame inter-frame gap ceilings are `150 ms` on `min`, `50 ms` on `med`/`high`, and `25 ms` on `ultra` (`node engine/test/sbv-hit.mjs --quality med|high`).

### Passive telemetry detectors (`engine/page/recorder.ts`, `engine/page/recorder/`)

`recorder.ts` composes seven atomically attached and cleanly disposable probes (`runtime-probe.ts`, `timing-probe.ts`, `hud-probe.ts`, `vehicle-probe.ts`, `pedestrian-probe.ts`, `memory-probe.ts`, `recovery-probe.ts`; verified by `engine/test/recorder-probes.mjs`).

It tracks `player_stuck` (measured in simulation time, `stuck-clock.mjs`), `console_error`, `hud_overlap` and `hud_safe_area` (0.5 Hz, safe-area & virtual-keyboard aware), `pedestrian_glitch` (1 Hz, skipping `BED = -30` unloaded squares, time-rewind, and teleports), `vehicle_overlap` (controllable vehicles only, excluding streetcar/cable-car track envelopes), `vehicle_ground_glitch`, `input_lockup`, `frame_stall` (150 ms gap threshold with worst-40 retention, `steer.*`/`draw.*`/`overlay.*` sub-laps, `playCompilesStarted`, post-`cold_draw` gaps, and harness screenshot hold suppression), `low_frame_rate` (10 s active median gap `> 1.25×` target), and `memory_pressure` (spike, sustained growth, and cross-reset leak detection).

Main-thread stall hygiene across UI and streaming includes `{ willReadFrequently: true }` on all offscreen 2D upload canvases, GPU mip generation in `screens.ts`, per-frame budgets for storefront/plate painting (`MAX_PAINTS_PER_FRAME = 4`), `world.ts` column takes (`takeBudgetMs = 2.0`), `map-gpu.ts` building extrusion (6 ms/frame), off-thread `bay-cook.ts` tile cooking (`< 0.6 ms` `bay_load()`), batched `world_ped_blocked` pedestrian clearance, `pointerrawupdate` input coalescing, and skipping hidden Settings DOM sync.

### Crash black box (`engine/page/recorder.ts`, `engine/probe/gpu.ts`, `engine/inbox.mjs`, `engine/replay.mjs`)

To catch mobile WebContent kills (where neither `device.lost` nor `pagehide` runs), `engine.recorder` writes a compact `localStorage` breadcrumb (`vw.crashbox.v1`) every 2 s (`CRASH_HEARTBEAT_MS`), immediately on notable events (`settings_opened`, `graphics_changed`, `device_lost`, `error`, `unhandledrejection`, `cold_draw` via `onPipelineFirstUse`, `targets_grown`, `resize`, `garage_phase`), and whenever combined Wasm + GPU ledger bytes jump `>= 64 MB` (`CRASH_MEMORY_JUMP_BYTES`).

- **Breadcrumb payload:** Session ID, release digest, pose/mode/street, open UI, perf metrics (`frameMs`, `gpuMs`, `totalGpuMs`, `gpuPassMs` breakdown, `scale`, `graphics`), live world counts, Wasm memory across page + workers (`pagedWasm`) + live/peak GPU buffer/texture ledger from `openGpu()`, and the last 20 notable events.
- **Clean vs. unclean exit:** `pagehide` marks `clean: true` (unless `deviceLost` fired), while `visibilitychange: hidden` keeps `clean: false` with `hidden: true` so background jetsam kills report `unclean_exit` at `low` severity without a foreground toast. Per-session Web Locks (`vw.tab.<sessionId>`) prevent live tabs from triggering false positives. On next boot, an unlocked unclean breadcrumb within 24 h logs a `critical` `unclean_exit` anomaly, flushes via 60 KB-bounded `sendBeacon` (`fitBeaconPayload`), and attaches `previousCrash` to the next report.
- **Inbox, scan, and replay:** `engine/inbox.mjs` indexes crashes and session tags and extracts inline screenshots; `engine/scan.mjs` deduplicates anomalies/crashes, clusters system faults by cause, and filters `fault-injection` sessions by default (`--include-fault-injection`); `engine/replay.mjs` inspects and replays recorded keyframes and `unclean_exit` crashes (`engine/test/crash-blackbox.mjs`).
