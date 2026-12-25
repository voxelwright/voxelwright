---
title: The core
description: The Rust core compiled to WebAssembly. It decides what every cell is, applies edits and moves what comes loose.
---

The core is the Rust crate in `engine/core`, compiled to WebAssembly (`engine/page/core.wasm`). It owns world cell generation, voxel edits, structural support, rigid-body physics, vehicle dynamics, navigation, and acoustics. The page's workers, the mover, and the shared world process all load the same Wasm build. Read [the engine](/engine) for how the core fits into the runtime.

San Francisco, the generated town, and the standalone player run exclusively on the unified `4³` paged Sparse Brick Volume (SBV) pipeline with one tier-invariant physics policy. All lengths are in finest cells (10 cm). In San Francisco, `x` runs east and `z` runs south from the fixed UTM zone 10N origin, and `y` runs up from sea level.

## Build it

`npm run core` in `engine/` runs `engine/core/build.mjs`, compiling `engine/core` for `wasm32-unknown-unknown` with SIMD and bulk memory (`engine/core/.cargo/config.toml`) and copying the binary to `engine/page/core.wasm`:

- **Profiles:** `fast-wasm` (default, ~5 s, no LTO) for iteration; `--release` (~35 s, full LTO, single codegen unit, `strip = true`, plus `wasm-opt -O3 --one-caller-inline-max-function-size=2000` when Binaryen is in `PATH`, failing if any function exceeds 200 KB or if `VW_REQUIRE_WASM_OPT=1` without `wasm-opt`).
- **Feature gates:** Default local/test builds enable `offline-tools`, `test-ffi`, and `sports`. `npm --prefix engine run core:browser` (`node engine/core/build.mjs --release --browser`, used by non-`--fast` `engine/sf/build.mjs`) builds with `--no-default-features` for a slim browser binary without overwriting a local full-feature build.
- **Companion Wasm modules:** The same build produces `engine/page/brotli.wasm` (`engine/core/brotli`, loaded only by browsers without native `DecompressionStream('brotli')`) and `engine/page/engine-sound.wasm` (`engine/core/engine-sound`, the driven car's [live engine](/sound#a-car%E2%80%99s-own-engine) running in the AudioWorklet).
- **Reproducible & cached:** Paths remap to `/rustc`, `/cargo`, and `/core`. Clean committed trees cache under `~/.village/engine/core-cache` keyed by tree hash, `rustc`, and `wasm-opt` flags (`--no-cache` bypasses). A custom Wasm section embeds toolchain/opt metadata read by `engine/page/core-meta.ts` into flight-recorder `meta.coreBuild`.
- **ABI contract:** `engine/core/gen-abi.mjs` generates `engine/page/core-abi.d.ts` directly from the Rust exports and blast material constants (`gives`, `crumbles`, radius bounds). Every shared layout struct (`CrashImpact`, `CrashWheel`, `CrashRig`, `LivingDamage`, `DynamicSbvDesc`, `FittingWire`, `TreeWire`, `UpperWindowInfo`, BVH nodes, `ClusterLight`, acoustics signatures) is pinned in `engine/core/src/abi_check.rs` and checked by `engine/test/ffi-abi.mjs`.

## Concepts

### Cells, sectors, and edits

- **Kind (`engine/core/src/tree.rs`, `kinds.rs`):** A `u16` where the low byte holds material and flags and the high byte holds a 256-entry palette index. `0` is air.
- **Sector & level:** A `64³` cell region (`SIDE = 64`). At coarseness `lod`, each cell represents `2^lod` finest cells per axis. Direct paged makers (`paged/`) write surveyed or generated cells straight into `4³` brickmaps (`BMD2`) for the sole live renderer ([worlds as cells](/cells#paged-sf-bricks)).
- **Scratch (`engine/core/src/scratch.rs`):** Dense `64³` workspace used to generate a sector, apply edits, and grade sloped roads before encoding. At `L0`, fine strokes trace edit dependencies in order on shared planes and deduplicate identical fine blocks within a sector.
- **Edit (`engine/core/src/lib.rs`):** `Ball`, `Runs`, `Rows`, `Fine`, or `Boxes`, applied deterministically over the base world source.

### Rigid bodies, islands, and sleep

`Bodies` (`engine/core/src/bodies/`) simulates detached voxel chunks, living vehicles/walkers, and contraptions at a fixed 120 Hz step:

- **Broadphase & island solver (`broadphase.rs`, `engine/core/src/bodies/solver_step/`):** An incremental fat-AABB `DynamicBvh` (32-byte cache-packed `BvhHotNode`s with 4-wide `wasm32::simd128` traversal, zero cost for sleeping bodies) feeds connected awake islands into `IslandSolver` (substepped TGS-Soft / XPBD, 2–6 adaptive substeps on coupled/jointed/CCD islands, 1 substep on single-body world islands, hard 4,096 push budget per island). Contacts are graph-colored into 4-wide `WorldContactBatch4` and `ContactBatch4` SoA batches over 32-byte `SolverVel` records, with warm-starting via `ManifoldCache` (`solver.rs`), circle friction, bottom-up shock-propagation conditioning for high mass-ratio stacks, and zero-`libm` deterministic math (`math.rs`). Of more than 16 touches per pair, `keep` sorts by face normal and preserves each face's deepest touch and corners, preferring real contacts over speculative candidates.
- **Swept CCD & thin-wall breaching (`vehicle.rs`, `breach.rs`):** Fast bodies and vehicles run speculative contacts and 3D Amanatides-Woo DDA swept TOI checks so high-speed impacts never tunnel through 10 cm walls or panes. Before contact solving, `Bodies::break_through` checks whether a rolling vehicle hitting wood, glass, plaster, or single-cell brick has enough closing energy and open space behind to smash through; if so, it deducts energy/debris mass, drops those contacts, and releases the broken cells in `open_breaches`.
- **Single-owner sleep & wake (`bodies/sleep.rs`):** Nothing sleeps without support, and losing support wakes it on the next step. Support (`Hold`) is recomputed every step from upward contacts, grounded feet, or holding joints (never slack/off-plumb ropes or buoyant water). `settle` turns quiet loose debris resting strictly on the static world back into world cells (`rest`), sleeps held islands once quiet (`0.3 s` debris, `1.0 s` living/hung), and clears 24 s unsupported fragments as dust. All removals go through `take_out` / `take_out_retired_sleeper`, propagating wakes in O(N + E) over reusable CSR scratch buffers (`SleepScratch`). `Bodies::asleep_unsupported` independently verifies no sleeper floats (`engine/page/sleep-watch.ts`, checked by `engine/test/soak-faults.mjs`).
- **Floating origin (`Origin` in `bodies/mod.rs`):** Dynamic positions (bodies, joints, ragdolls, holds) are stored as `f32` offsets from an integer `(ox, oz)` cell origin (`recentre` moves it whenever the awake centroid drifts `> 512` cells) so San Francisco UTM coordinates retain full sub-cell precision. Pairwise contact math always uses relative body offsets, never world `f32` sums. Tests run with origin shifting active (`PROBE_SHIFT=37,-23` in `engine/core/tests/probe_shift.rs`).

### Structural support, blasts, carving, and the Cleave

- **Time-sliced `SupportJob` & `BrickGraph` (`support/mod.rs`, `support/brick_graph.rs`):** Blasts, burns, and crushes enqueue deferred support jobs (`release_box_below`, merging overlapping unstarted boxes up to `192×224×192` desktop / `80×112×80` phone, queue cap `8` desktop / `4` phone) stepped incrementally via a 60 Hz accumulator. `BrickGraph` evaluates tier-invariant `4³` brick connectivity and pure-integer compressive/bending stress so cantilevers and overloaded columns fail deterministically across `min`–`ultra`. Detached pieces are revalidated against `Ground::edit_gen` and `recent_mutations` before spawning so cleared cells never emit phantom bodies.
- **Blast & demolition bounds:** City blasts of radius 6–32 skip sampling cold sectors past the non-glass break radius while keeping the full blast in the edit log. `Ground::sector_bits_room` reserves headroom beyond body-pinned sectors, and `Bodies::bound_rubble` caps pending rubble placement queues (512 Ki cells desktop / 256 Ki phone, laid bottom-up at 1,024 cells per 60 Hz slice). Large skyscraper collapses route through `TallFar` wave-by-wave (`EDIT_BOXES = 15`).
- **Walk-in storefront support:** Radius-1 chips inside fitted walk-in shops run a local `20×32×20` support box so broken shelf stock falls without releasing upper storeys; house mass above a walk-in is re-checked without the shop cut (`keep_houses_round_shop` in `bodies/release.rs`) so ordinary shops do not prematurely collapse the building above. Permanent polished display-glass cuts emit `DISPLAY_CUT` (tag 17) with bounded crash-recovery replay (up to 48 tracked impacts).
- **Dynamic carving (`bodies/carve.rs`):** `carve_sphere`, `carve_capsule`, `carve_plane`, and fire burnout (`burn_cells`) slice moving bodies in place, splitting 6-connected components, conserving momentum, transferring fire, detaching carved-off vehicle wheels, and re-emitting surviving bodies as `BORN` under their original ID. Figures and ghosts are immune to carving.
- **The Cleave (`bodies/cleave.rs`):** Cuts a 2.5-cell planar kerf through struck targets (stopping at ground, kerbs, and neighbour party walls), floods unboxed 4-cell blocks above the cut (`cleave_flood`), keeps the last 8 cut planes (`CleavePlane`), stages moderate tops via `lift_step` / `CleaveHang` (wall-clock 0.2 s lift, 1.2 s hold, then slide/tip), and hands tall cuts (`> 36 m`) to `TallFar`. `capture_orbit` / `capture_fling` hold up to 1,000 loose bodies out of the solver; `set_pose` supports Time Rewind.

### Vehicles, hulls, and crash deformation

- **Vehicle archetypes (`engine/core/src/bodies/living/`):** Explicit typed archetypes (`Vehicle`, `Walker`, `Flyer`, `WallClinger`, plus `Boat` in `living/boat.rs`). Rolling vehicles run Rung-2 wheel-spin dynamics: per-wheel angular velocity, combined-slip Brush/Pacejka tyre friction ellipse (`PEAK_SLIP_RATIO = 0.10`, `PEAK_SLIP_ANGLE = 0.115 rad`), concave load-sensitive friction `mu(Fz)`, live per-wheel surface materials via `Ground::live_kind_no_alloc` (dry/wet asphalt, paint/steel stencils, kerb, off-road), open/LSD axle biasing, closed-loop ABS/TC, continuous hill-slope contact recovery (`ride_slope_contact`, `hill_under`), paired symmetric contact thinning (`thin_in_pairs`), uncapped 3D road-plane hill gravity, and explicit curb mass/ballast (`bodies/ballast.rs`, supporting mass 5–60,000 kg, principal moments, or front-axle weight share `0.25..0.75`). Walkers extract automatically if spawned or wedged inside solid `stops` voxels.
- **Rounded vehicle hulls (`bodies/hull.rs`):** Vehicle-vs-vehicle contacts use per-height rounded-corner hulls (up to 70 cm corner radius) so glancing clips slide past keeping 60–70%+ speed while head-on hits (`> ~75 cm` overlap) meet squarely; vertical separation triggers only below 40% height overlap so rear-ending does not vault one car onto another.
- **Walls & street trees (`bodies/vehicle.rs`, `bodies/trunk.rs`):** `Front` treats runs of house fronts (including pilasters/jambs up to 0.7 m and off-grid streets like Clay St) as continuous planes, and `slide_alley_corner` redirects glancing 10–30° corner clips on solid alley-end building corners onto the continuing street frontage over several steps (rejecting thin fences/roadblocks and square center-nose hits) so scrapes slide cleanly instead of snagging or rolling cars. Cars break street trees by kinetic energy (4 m sapling ~20 km/h, 9 m tree ~65 km/h; 12 m trees stop impacts up to ~100 km/h), felling them as a single `FELLED` tree body (`bodies/timber.rs`).
- **Crash damage & tires (`living/mod.rs`, `living/vehicle/impact.rs`):** From 12.6 km/h, severe impacts deform the collision hull inward (up to 23 cm, preserving a 55% cabin survival floor), propagate order-independent parked-row chain hits (`Live::chain`), shear damaged wheels and breakaway panels (updating `Body.cells` and `SKIN_CLIP` in place without phantom collision), and support shootable/deflatable/shreddable tires (`living_puncture_tire*`). `living_repair` restores panels, hull, crash-lost wheels, and all four tires; `LivingDamage` (27 words) snapshots/restores full vehicle damage state.
- **Crash field (`engine/core/src/crash_field.rs`):** Builds a 10 cm `rgba16float` 3D displacement-and-strain field from recorded impacts and wheel envelopes (inward contact crush, feathered outboard buckling pleats, cabin survival box clamp, wheel-arch clearance) plus `CrashRig` transforms (rigid headlamp/grille shift, hinged hood lift up to 3 cm, bumper spring-back, and flush door/fender/cabin seam feathering).
- **Direct 10 cm coarse-core voxelization (`bake.rs`, `hero_qem.rs`):** Offline tooling (`offline-tools` feature) provides bounded-heap QEM mesh reduction (`hero_qem.rs`, 1.5 GB heap cap) and `bake_coarse_core` (`voxelize_coarse_mesh`) to rasterize sculpted vehicle exteriors onto the 10 cm `Body.cells` grid with watertight filling, optional cabin hollowing (2-cell outer shell), and 6-connected pruning.

### Joints, fire, water, and sea

- **Joints (`engine/core/src/joints/`):** Warm-started TGS-Soft / XPBD 6-DOF solver interleaved with contacts per island (`Fixed` with plastic yield/snap, `Hinge`, `Ball`, `Slider`, `Distance` unilateral ropes/winches, `Spring6Dof`), 4-wide SIMD batching, settle-and-arm calibration (`calibrate_and_arm`), force/torque break events, and anchor-based structural invalidation (`VoxelAnchor`, automatically invalidated when blasts, edits, or carves remove anchored world or body cells).
- **Dynamic fire & extinguishing (`engine/core/src/fire.rs`):** Tracks static `Ground` fires and moving `BodyFire` cells in sector-sorted passes (preventing cache thrash and distant wakeups). Fire spreads upward inside bodies, chars/burns out cells at most once per second (`BURNOUT_TURNS`), transfers cleanly into settled rubble (`keep_burning_at_rest`), and quenches with steam bursts in water (`> 0.05` cells), sea level, or rain. Thermal beams (`beams.rs`) heat individual body cells via `Body::ray_cell` and reflect only off `POLISHED` cells.
- **Water, buoyancy, swimming & boats (`water.rs`, `bodies/float.rs`, `living/walker.rs`, `living/boat.rs`):** Combines 2.5D shallow water with the global sea plane (excluded from road tunnels) for per-cell buoyancy, trapped-air hull lift, center-of-buoyancy righting, flow push, and implicit Rayleigh rotational damping. Cars sample 6×3×3 hull points at sea and flood progressively once submerged past the lower third; walkers transition automatically into `SeaState` swimming out of their depth; footless living bodies configured via `Bodies::set_boat` simulate static draught, speed-squared planing lift, hull carving drag, and beach grounding.

## Modules

### World generation & San Francisco data

| Module | What it decides |
| --- | --- |
| `world_source.rs` | Place-agnostic `VoxelWorldSource` (`ProceduralTown`, `Podium`, `StreamedPacks`), local `(0, 0, 0)` `PlaceOriginFrame` (`world_set_origin`), and capability queries (`world_source_kind`, `world_source_caps`). |
| `city.rs`, `land.rs` | Procedural generated town (hills, streets, street furniture, shop fronts via `town_shop_front`, buildings, parks; zero voxel cars) and surrounding terrain. |
| `podium.rs` | Studio Podium world override (`world_podium(1)`): flat matte floor at `y = 255`, 13 m brushed-steel turntable, and empty sky for vehicle/asset inspection. |
| `bay/mod.rs` | Streamed San Francisco pack engine (`BAY1` / cooked `BAYC`): flat CSR `PatchIndex` lookups, `clean_ground` sinkhole repair, `level_street_mounds` harmonic flattening, `clean_sidewalks` wide-street restoration, steep-slope grass/rock reclassification, `bay/booms.rs` crane-boom removal, analytical parametric roof fitting (`roofs.rs`, `Flat` + parapets/rooftop boxes, `Shed`, `Gable`, `Hip`, plus `bay/decks.rs` flat-deck leveling and scanline `repair_building_roofs` fallback), surveyed kerbs (`bay_kerbs`), elevated viaducts (`bay_bridges`), thin L0–L2 overhead cables (`CABLE_CLEAR >= 4.5 m`), `arch.rs` Victorian relief, permanent Plaster & Chrome bay generation (no legacy style toggle), and multi-tier solid/cell/column caches (`footing()`, `SOLID_CACHE`, 8,192-cell `cell_cache`, 2,048-column `with_kept_column`). `bay_landmarks(on)` and `bay_roofs(on)` toggle layers before load. Unloaded areas are sea level. |
| `bay/paint.rs` | **Plaster & Chrome** wall colour truth, roof/foliage toning, and LOD colour consistency: every plaster wall keeps its truthful tone instead of lifting pale walls (`0, 1, 2, 7`) up to tone 3. Surveyed, photographed, and landmark walls (`guessed == false`), non-pale tones (mid, vivid, deep, dark, dusty), greys, white, material own-colours, and brick/concrete towers keep both hue and tone untouched (preserving quiet pale stucco and vibrant photographed accents alike). Guessed pale plaster walls keep their truthful pale tone while remapping off-plate hues onto the balanced SF hue spread (`style_c_in_family`, capping any single hue at 1/6 of guesses) and, on fine tiles, nudging adjacent same-hue guessed neighbours round the wheel (`style_c_nudge`) while preserving tone (clearing matching trim to white). Coarse pack walls run the same tone-preserving hue remap without nudging so buildings hold consistent colour across LODs (`engine/test/plaster-chrome.mjs`). |
| `bay/repair.rs`, `bay/walk_widths.rs`, `bay/park_walks.rs`, `bay/sidewalks.rs` | Surveyed [cleared-lot](/sf-release#bay1-a-tile) suppression (preserving row indices), sidewalk width-survey gap repair, George Sterling Park graded walks and retaining wall, and 128 m near-pavement kerb indexing (`bay_sidewalks`). |
| `bay/frontage.rs`, `bay/detail.rs`, `bay/street_faces.rs`, `bay/wall_planes.rs`, `bay/upper_rooms.rs`, `bay/segments.rs` | Street-front architectural generation and Plaster & Chrome surface queries: level shop sections and awning datums along sloped streets, decoupled 6-axis compositional facades (`bay_form` none/recessed/canted/round/square/turret, equal-height upper-storey vertical allocation anchored to the edge-constant eave datum above the highest sloped shop/ground datum when `ARC1` `floors` is set with safe short-span clamping, whole-bay hillside uphill ground clearance (`bay_max_ground`) so sloped streets never slice window panes mid-bay, flat-roof non-bayed belt suppression, material-only `ARC1` wall overrides (`ci == 0`) that apply predicted cladding while preserving the tile's baked/survey palette byte, hillside ground-storey detection, centered masonry lobby portals + flanking dark garages, dark plinth/shop bases, twin fire escapes on wide fronts, authoritative awning/socket flags, roofline edge profiles, and window styles), `emit_pack_fittings` city-wide ironwork (`Proxy::SolverOnly` fire escapes, railings, balconets, brackets, omitted from drawn cores when `fittings_drawn(1)` is active while solver cells stay intact), local wall-plane batches (`bay_street_faces_local`, skipping landmark footprints via `landmark_on_wall` and tracking `bay_street_revision` / `bay_street_blade_edited`), exact 64 m wall-plane fields (`bay_wall_field`), upper-story tower window lookup (`bay_upper_window_at`, disjoint palette `242..=247`), and the [local frontage trial](/sf-release#local-frontage-trial) (`segments.rs`). |
| `bay/vegetation.rs`, `bay/trees.rs` | Shared broadleaf crown scaffold (`vegetation::pads`) and `48`-byte `TreeWire` export (`bay_trees` / `bay_trees_told`) for street trees, species-aware palms (general, plane, ficus, eucalyptus, Monterey cypress, fan/feather palms), and 1 m trunkless shrub/hedge lobes. When `tree_trunks_drawn(1)` is enabled on drawing cores, trunk/limb wood is omitted at `<= 40 cm` cells while physics cores keep full solid trunks. |
| `bay/lot_lines.rs`, `houses/mod.rs` | [Whole buildings](/sf-release#whole-buildings) generated inside and out from multi-style architectural rules driven by `HSE1`'s `style: u8` (`HouseStyle` in `record.rs` & `HOUSE_STYLES` in `engine/sf/place-rules.mjs`, validating `style <= 4`: `0 Edwardian` bit-identical default, `1 BrickCommercial`, `2 StuccoApartment`, `3 VictorianFlat`, `4 ModernFlat`, sharing structural helpers in `common.rs`, joinery in `fittings.rs`, and interiors in `rooms.rs`) as on-demand column-evaluated `House` landmarks with mesh `Fitting` awnings/signs and neighbour survey pullback to true lot lines (`lot_lines.rs`). |
| `landmarks.rs`, `landmark_shapes.rs`, `tunnels.rs`, `place_rules.rs`, `arch.rs` | Streamed sidecar packs: compact SoA `LND1`/`LNDB` brickmap landmarks (`BrickStorage::Compact`, metadata stubs + `world_landmark_evict`, column-batched `column_at_world`), exact analytic shape landmarks (`landmark_shapes.rs`: boxes, bars, sagging cables, quarter-cell hangers, smooth decks, `LIGHTS` lamps), twin-bore `TUN1` road tunnels (`tunnels.rs`), `WRL1` place rules with order-independent trailing `HSE1` and `ARC1` sections (`place_rules.rs`: facade overrides, open lots, unevidenced shops, and zero-rebake 20-byte `ARC1` compositional building traits applied across both `BAY1` and `BAYC` v3 ingest; optional `--traits` on `engine/sf/build.mjs`, zero bytes when omitted), and shared 10 cm Victorian architectural grammar (`arch.rs`). |
| `bridges.rs` | Elevated highway viaducts, flyovers, and bridges (`BRDG` via `bay_bridges` / `bay_bridge_y`): up to 4 stacked decks and 2 piers per column, curved Jersey barrier miter/gore fusion, overlapping ramp cross-slope blending vs parallel carriageway split, grounded ramp-in tail blending (`yield_to_ground`), lane markings, box-girder soffits, and octagonal piers. |
| `road.rs` | Continuous quadratic-spline wearing surface over 1 m surveyed streets (dropping immediately to live voxels at craters, settled rubble, and landmark `deck_top_m` holes), swept-patch road marking/stencil/rail/iron grip sampling (`road-stencils.bin`), and water-depth hydroplaning drag. |
| `subsurface.rs`, `fittings.rs` | Deterministic L0 underground strata (`strata_kind`: asphalt, gravel, clay, sandstone/ore beds, indestructible `BEDROCK_Y = -12` basalt; `carve_dig_sphere`) and wall-mounted `Fitting` / `FittingsStore` registry (`64`-byte `FittingWire` + pooled UTF-8 sign text). |

### Paged bricks, encoding, and meshing

| Module | What it decides |
| --- | --- |
| `paged/` | Unified `4³` paged SBV arena ([paged SF bricks](/cells#paged-sf-bricks)): direct `BMD2` sector generation (`paged_make_sector`), copy-on-write edits, brick-indexed pristine survey cache (`pristine.rs`, bounded per-LOD `PARTIAL_COLS` LRU), `SurveyCols` rubble height cache, `paged_stamp_rubble` settled-rubble transactions, temporary group retirement (`REL1`), and dirty-range GPU upload flush. |
| `brick_attr.rs`, `scratch.rs`, `tree.rs`, `kinds.rs`, `fold.rs` | Shared `4³` brick attribute packing (inline, 4/16-entry palette, direct), `64³` sector build/grading/blast scratch, internal sector tree encoder (`tree.rs`, SVDAG deduplication for legacy fixtures/parity), material/palette/strength tables (`kinds.rs`), and edit-log compaction (`LastWords` in `fold.rs`). |
| `sbv.rs`, `fine.rs`, `bake.rs` | 64-byte `DynamicSbvDesc` ABI and `O(1)` generational `RegionRegistry` detach (`sbv.rs`); fine-voxel SIMD smooth meshing, RLE/base64 and delta-LEB128 codecs, and shell coarsening (`fine.rs`); offline true-surface mesh baker and 10 cm coarse-core voxelizer (`bake.rs`, `offline-tools`). |

### Physics, combat, AI, and acoustics

| Module | What it decides |
| --- | --- |
| `bodies/` (`mod.rs`, `ground.rs`, `queries.rs`, `solver_step/`, `release.rs`, `far.rs`, `breakup.rs`, `settle.rs`, `cleave.rs`, `drawn.rs`, `systems.rs`, `vehicle.rs`, `hull.rs`, `ballast.rs`, `carve.rs`, `sleep.rs`, `timber.rs`, `knock.rs`, `mend.rs`, `domino.rs`) | Rigid-body world, island solver, living vehicles/walkers/flyers/boats, crash damage and hull crush, dynamic carving, Cleave, sleep/wake, felled trees (`timber.rs`), knockable street lamps/signs/poles (`knock.rs`, `bay/furniture.rs`), shared-world sector mending (`mend.rs`), and Dynamic SBV domino crush + high-speed breakaway supports (`domino.rs`). |
| `broadphase.rs`, `solver.rs`, `support/` | Incremental SIMD `DynamicBvh`, `IslandSolver`, `ManifoldCache` contact warm-starting, sparse `BitGrid` support solver, `TallFar` skyscraper collapse, and tier-invariant `4³` `BrickGraph` stress solver (`support/brick_graph.rs`). |
| `joints/`, `ballistics.rs`, `beams.rs`, `melee/mod.rs`, `ragdoll/mod.rs` | 6-DOF joints/ropes/winches with anchor invalidation; DDA projectiles, penetration/ricochet, guided rockets, occluded 64-ray shockwaves; multi-bounce specular/Fresnel thermal beams; 240 Hz PD-spring melee/lightsabers; 13-bone active ragdolls with vehicle/drawn-car contact, survival reflexes, limb severing, and 67-byte `POSE` packing. |
| `fire.rs`, `water.rs` | Static and moving-body fire, burnout, rain/water quenching, steam/updraft plumes, 2.5D shallow-water flow, sea surface, and per-cell buoyancy/righting/drag. |
| `nav/`, `eqs.rs`, `perception.rs`, `acoustics.rs` | Multi-layer `6.4 m × 6.4 m` tiled voxel navmesh (40 cm columns, direct unedited-Bay extraction, resumable time-sliced `TileCache::upkeep`, HPA* portals, panic flow fields, 512-agent ORCA/RVO2 crowd avoidance), EQS-Lite cover/shelter/vantage queries, 3D DDA line-of-sight + 256-agent batch vision + acoustic attenuation, and Fibonacci-raytraced room RT60/early-reflection/breach-diffraction acoustics. |
| `hash.rs`, `math.rs`, `ffi/` | Deterministic hashing (`FastMap`/`FastSet`), zero-`libm` vector/quaternion/transcendental math, and modular `extern "C"` Wasm exports across `ffi/{mod,world,bodies,living,systemic,fine,bake,nav,ai,acoustics,pillars}.rs`. |

## The interface

The core has no generated runtime glue. Every call crosses `#[unsafe(no_mangle)] pub extern "C" fn` over the instance's linear memory (`engine/page/core-abi.d.ts`, locked by `engine/test/ffi-abi.mjs`). Data passes in two patterns (see `engine/page/worker.ts`):

- **Write in:** Call `*_room(n)` (e.g. `edits_room`, `bay_room`) to get a pointer, write `n` values into `memory.buffer`, then invoke the consuming export.
- **Read out:** A call returns a count, and a paired pointer export returns the buffer address (`make_sector` → `tree_words`, `bodies_advance` → `bodies_words`). Re-read pointers after any call that may grow Wasm memory.

### Wire telemetry & stepping contracts

- **Action dispatch & budgets:** The mover accepts at most one primary action per message (`actionOf` in `engine/page/worker-messages.ts`). `world_budget(tier, keeps, max_bodies, max_fires)` sets desktop (`0`), tablet (`1`), or phone (`2`) limits from `bay.ts` `BUDGETS`, followed by `bodies_sbv_tier_budget`. Mobile lean helpers (`bay_lean_recycle`, `bay_trim_lean`, `bay_furniture_lockstep`, `bay_furniture_tile_ready`) bound phone spare packs and keep street fixtures non-solid until their L0 tile uploads.
- **Interpolated poses (`DRAWN` & `MOVES`):** `bodies_draw_moves` publishes `DRAWN` (extending `MOVES` with two sub-`f32` residual floats per body so UTM-scale `x`/`z` coordinates add in `f64` without 3 mm jitter). Rendering interpolates one 120 Hz step behind using `bodies_last_pose_dt` and `bodies_pose_horizon`; `bodies_last_steps`, `bodies_last_dt`, and `bodies_last_dropped_dt` report executed substeps and capped frame time.
- **Impact, scrape, plough & tyre streams:**
  - `STRUCK` (tag `10`, 15 words): reports both closing speed and actual impulse speed change `took` along contact normal `way`, with per-vehicle 0.5 s blow-suppression flags (bits 128/256) and felled-post flag (bit 64), reserving a slot for the driven car's strongest non-road hit.
  - `SCRAPE` (tag `22`, 7 words): continuous wall/vehicle rubbing above 5 km/h for actively driven cars (excluding upright road and low kerb contacts).
  - `PLOUGH` (tag `19`, 5 words, up to 48/substep): loose boards/thin props pushed through by a rolling vehicle (eligible for `living_refill` boost reward).
  - `WHEELS` (tag `21`, 14 words): per-wheel slip ratio/angle, slide speed, load ratio, rim speed, spring compression, ABS/TC share, surface, and detachment for actively driven awake vehicles.
- **Step stats (`bodies_step_stats`):** Exposes per-call `StepStats` counters (`bodies/stats.rs`: substeps, bodies, contacts, queries, support slices, cold/stage sector builds, `bay_columns`, `tall_cells`) with negligible overhead; `bodies_sector_builds` tracks cumulative builds.

### Solver wire records (`bodies_words`)

Every `bodies_advance`, blast, carve, or shot emits length-delimited `u32` records read from `bodies_words()` (`abi_check.rs` pins the record tags against the page):

| Record | Tag | Contents & contract |
| --- | --- | --- |
| `MOVES` / `DRAWN` | — | Whole-step poses (`MOVES`, collisions/host) and sub-`f32` UTM-residual poses (`DRAWN`, via `bodies_draw_moves`) for jitter-free double-precision interpolation. |
| `BORN`, `GONE`, `BROKE` | — | Body lifecycle: surviving carved/re-weighed bodies re-emit `BORN` under their original ID (never `BROKE`) so vehicles retain drivers and meshes; bodies carved to zero emit `GONE` (or `BROKE` if living). |
| `LIVE` | — | 12-word living-body telemetry: signed forward speed, steering angle, horizontal speed (flag `64`), peak road pulse, missing wheel bits, repair/wrecked flags (`32`), and top-4-bit crumple wear in fifteenths. |
| `STRUCK` | `10` | 15 words: pair IDs, contact point, closing speed, push, materials, flags (`64` felled post, `128`/`256` recent-blow suppression), actual speed change `took`, and push normal `way`. |
| `POSE` | `14` | `ragdoll_id` + 17 `u32` words packing the 67-byte smallest-three 13-bone articulated ragdoll pose (`ragdoll::pack_pose`). |
| `EDIT_BOXES` | `15` | Batched 3D clearing/fill boxes (`x0, x1, y0, y1, z0, z1, kind`) emitted by `TallFar` skyscraper waves and structural collapses. |
| `DISPLAY_CUT` | `17` | Permanent polished display-glass cuts inside fitted walk-in storefronts (same 7-word box layout as `EDIT_BOXES`), retired independently from temporary phone debris. |
| `FELLED` | `18` | Whole knocked-down street lamps, signs, poles, and felled street trees (`TREE = 512`, tree ID, cut height, remaining stem height, cause bits). |
| `PLOUGH` | `19` | Up to 48 5-word records/substep (`body_id, x, y, z, kind`) for thin boards/props broken through by a rolling vehicle. |
| `WHEELS` | `21` | 14 words per actively driven awake vehicle: grounded count and 3 packed words per wheel (slip ratio/angle, slide speed, load ratio, rim speed, spring compression, ABS/TC share, surface, detached). |
| `SCRAPE` | `22` | 7 words per driven vehicle rubbing a wall or car above 5 km/h: contact point, slide speed, deceleration rate, and material. |
| `SKIN_CLIP` | — | Detached breakaway panels and blast-wrecked vehicle hulk bitmask + local blast direction vector so sculpted shaders hide lost panels cleanly. |

### Paged brick & pilot invariants

- **Paged survey caching (`paged/pristine.rs`):** Writes to uncached sectors evaluate only the touched brick columns (`make_columns`, bounded `PARTIAL_COLS` LRU: 4 L0 / 2 coarse desktop, 2 L0 / 1 coarse phone), keeping pristine caches within 10% of the arena (4–24 MB) and using a shared 2-way 8,192-column `SurveyCols` table (~622 KiB) for GPU rubble heightfields. All survey caches invalidate automatically on pack generation, world source, or origin change.
- **Paged confirmation (`paged_confirm`):** Receives L0 `BMD2` packets alongside 64-bit damage masks and `REL1` strictly increasing release indices (validated whole before mutating projections), preserving packed finer cells and enforcing per-sector fine budgets on subsequent local edits.
- **Pilots & convoys (`bodies/pilot.rs`):** `living_pilot(id, count, offset, speed)` steers rolling vehicles along a polyline inside every 120 Hz physics step (Stanley heading + lateral error + yaw damping + corner-speed lookahead) so slow frames never cause weave. `living_follow(id, lead, gap)` projects the lead's midpoint onto the follower's line and modulates speed (`+25 m/s` / `-20 m/s` clamped to pilot max) to hold convoy spacing without reading the lead's pilot (`cargo test --lib pilot`).
- **Dynamic SBV domino crush & breakaways (`bodies/domino.rs`):** High-momentum Dynamic SBV impacts carve batched footprint pockets in static bricks and chip leading edges after contact solving, feeding directly into `BrickGraph` cascades (`bodies_domino_crush_count`). Pre-solver oriented OBB checks (`step_breakaway_supports`) shear tagged 20–40 cm supports at 120–150 mph with a 5–12% tactile speed dip and `O(1)` `RegionHandle` detachment; settled SBV rubble batches commit transactionally via `paged_stamp_rubble`.

### Export groups

| Prefix | Role |
| --- | --- |
| `paged_*` | Sole live renderer pipeline: `paged_make_sector` (direct `BMD2` encoding), `paged_open`, `paged_levels`, `paged_room`, `paged_install`, `paged_apply_bmd2`, `paged_edit`, `paged_stamp_rubble`, `paged_retire`, `paged_changes`, `paged_flush`, `paged_uploads`, `paged_advance`, `paged_drop`, `paged_confirm` (with 64-bit damage masks and `REL1` releases), `paged_solid_box`, `paged_kind`, `paged_rubble_tile`. |
| `bay_*`, `hero_*` | SF tile loading (`bay_room`, `bay_load`, `bay_load_staged`), off-thread `BAY1` → `BAYC` cooking (`bay_cook`, `bay_cooked`), `bay_kerbs`, `bay_bridges`, `bay_bridge_y`, `bay_tunnel_y`, `bay_trees` / `bay_trees_told`, `tree_trunks_drawn`, `bay_street_faces_local`, `bay_wall_field`, `bay_upper_window_at`, `bay_sidewalks`, `bay_furniture`, `bay_street_probe`, `hero_light`, `hero_gg`. |
| `fittings*` | Wall-mounted architectural fittings (`fittings`, `fittings_drawn`, `fittings_told`, `fittings_text`, `fittings_text_len`) exporting 64-byte `FittingWire` records and pooled UTF-8 sign text; `fittings_drawn(1)` suppresses `<= 40 cm` ironwork voxels in drawn makers and the paged core (invalidating pristine cache on toggle) while solver cores keep `0`. |
| `edits_room`, `merge_rows`, `merged_words`, `make_sector`, `make_finer`, `tree_words`, `sector_span`, `sector_top8` | Streaming edit buffers, coarse row merging, and sector/fixture generation (`sector_top8` reads sub-column top eighths for `engine/sf/check-streets.mjs --only e`). |
| `ground_at`, `feet_at`, `surface4_at`, `paving_at`, `top_at`, `world_kind`, `world_solid`, `world_stops`, `world_solid_box`, `world_under`, `world_los`, `world_clear_way`, `world_axis_hit`, `rubble_tile` | Allocation-free single-cell, DDA line-of-sight, camera-clearance, axis-probe, 1-bit solidity box, and GPU rubble heightfield queries (`world_stops` excludes pass-through leaves). |
| `world_*`, `core_mem_stat` | World mode and memory management: `world_podium`, `world_edit`, `world_edit_transient`, `world_edit_walk_in`, `world_page_retires_edits`, `world_retire_edits`, `world_regrow`, `world_warm_sector`, `world_forget`, `world_set_focus`, `world_budget`, `world_memory_budget`, `core_mem_stat(0..=20)` heap telemetry, and shared-world [mending](/multiplayer#the-city-mends-itself) (`world_mend_rows`, `world_mend_words`, `world_give_back`, `world_bodies_in`, `world_burning_in`, `world_clear_ruins`). |
| `bodies_*`, `bodies_sbv_*`, `bodies_region_*`, `bodies_rubble_stamp_*`, `bodies_structural_brick_check` | Simulation stepping (`bodies_advance`, `bodies_flush`, `bodies_set_env`, `bodies_set_pose`), blasts, carving (`bodies_carve_*`), Cleave (`bodies_cleave`, `bodies_hang_tick`, `bodies_hanging`, `bodies_cleft_cells`), orbit/fling (`bodies_capture_*`), sleep checks (`bodies_asleep_unsupported*`), Dynamic SBV descriptors/f64 positions/rubble stamping, `O(1)` region detach, domino crush, and `4³` brick stress checks. |
| `living_*` | Living vehicles, walkers, flyers, and boats: `living_spawn`, `living_motor`, `living_traits`, `living_mass`, `living_drive`, `living_drive_aux`, `living_walk`, `living_place`, `living_repair`, `living_wear`, `living_keep`, `living_slides`, `living_breaks`, `living_blast`, `living_refill`, `living_damage_{get,ptr,set}`, `living_puncture_tire*`, `living_restore_cut`, `living_figure`, and Stanley/convoy autopilots (`living_pilot`, `living_follow`). |
| `joints_*`, `thruster_*`, `sensor_*`, `stress_*`, `pancake_*`, `cable_*`, `water_*`, `fire_*` | 6-DOF joints/ropes/winches, directional thrusters & sensors, structural stress/pancake collapse, live energized cables & electrified water propagation, and coupled fire quenching/steam/thermal updrafts. |
| `ragdoll_*`, `ballistics_*`, `shockwave_*`, `beams_*` | 13-bone active ragdolls (`ragdoll_spawn`, `ragdoll_spawn_drawn`, `ragdoll_hit`, `ragdoll_remove`, `bodies_drawn_cars`), DDA projectiles (`ballistics_fire`), occluded shockwaves (`shockwave_blast`), and thermal laser beams (`beams_fire`). |
| `nav_*`, `nav_flow_*`, `crowd_*`, `eqs_*`, `perception_*`, `acoustics_*` | Resumable tiled navmesh (`nav_upkeep`, `nav_fill`, `nav_find_path`), incremental panic flow fields (`nav_flow_anew`/`step`/`sample`), 512-agent ORCA crowd avoidance (`crowd_step`), EQS-Lite cover/shelter/vantage (`eqs_find_*`), batch vision/LOS/attenuation, and incremental voxel-raytraced room/path acoustics (`acoustics_room_begin`/`step`). |
| `fine_*`, `bake_*`, `sports_*`, `material_weighs` | Fine-voxel smooth meshing/codecs (`fine_trim`), offline mesh/coarse-core baking (`offline-tools`), 480 Hz court-local sports physics with rollback (`sports` feature), and runtime material density overrides. |

### Memory tiers & phone bounds

`world_budget` and `bay.ts` `BUDGETS` keep Wasm linear memory predictable across desktop, tablet, and iOS phones:

- **Desktop/tablet:** `bodies_keep_settle_region(1)` pre-allocates the `SETTLE` region (~11.5 MiB) and solve buffers (~15 MiB) inside `SUPPORT_SCRATCH` so mid-combat blasts never trigger sudden linear-memory growth; `Ground::edits` is never pruned.
- **Phone (`tier = 2`):** Hard caps enforce `<= 48` loose bodies (retiring leaf sleeping debris furthest from focus first, never living/held/jointed/burning bodies), `<= 32` small awake debris, `<= 1,200` burning cells, `64×96×64` local support boxes (`max_jobs = 2`), serialized `far`/`tall_far` queues, 1–2 spare Bay packs (`<= 6 MiB`), `40 → 28` nav tiles, and `Ground::edits` pruning (`1 MiB` soft / `1.5 MiB` hard, retiring distant `> 160 m` transient rubble groups while always preserving `Ball` craters, `Boxes` cuts, `Fine` edits, occupied walk-in shells, and live figures).

## The edit format

Edits travel as `Int32Array` words parsed by `read_edits` (built on the page by `engine/page/edits.ts`):

| First word | Edit | Payload |
| --- | --- | --- |
| `0` | `Ball` | `x, y, z, radius, kind` (`0` = blast) |
| `1` | `Runs` | `n`, then `n` rows of `x0, x1, y, z, kind` (sorted bottom-up by `y`) |
| `2` | `Rows` | Same as `1`, produced by `merge_rows` |
| `3`, `4` | `Fine` | Same as `1`, at quarter (`3`) or eighth (`4`) cell resolution |
| `5` | `Boxes` | `n`, then `n` boxes of `x0, x1, y0, y1, z0, z1, kind` (`EDIT_BOXES = 15`) |

Unknown tags default to `1`. Truncated streams stop cleanly, and external inputs never set the `FINE` flag.

## Invariants

- **Deterministic terrain & edits:** Identical edits in identical order produce identical cells on every machine. Dynamic bodies are authoritative on the host in multiplayer.
- **Coarse-to-fine clearing:** A coarser cell reflects finest-level edits (`fill_of`), tracks sub-cell occupancy (`Scratch::occ` in procedural worlds; `bay::kind_single` in SF) so hollow chimneys, thin posts, and diagonal facades clear cleanly once cut without leaving coarse ghosts, while single-cell chips in standing walls stay intact.
- **Tier-invariant physics:** Support connectivity (`BrickGraph`), vehicle handling, and collision response follow one deterministic policy across `min`–`ultra`.
- **Private memory layout:** Callers interact strictly through exported functions and documented ABI structs (`abi_check.rs`), never hardcoding internal offsets.

## Check a change

```sh
(cd engine/core && cargo test --release)                       # core unit & origin-shifted tests
npm --prefix engine run core                                   # build core.wasm, brotli.wasm, engine-sound.wasm
node engine/test/brickmap-bmd2.mjs                             # direct paged maker parity & worker tests
node engine/test/core-time.mjs --paged                         # paged benchmark on the pinned SF survey
npm --prefix engine run check                                  # engine checks
```

Targeted stress checks (against local SF tiles and a release core):
- `node engine/test/step-stats.mjs --barrage` (captured blast sequences, 112 MiB peak / 10 MiB per-call growth bounds)
- `node engine/test/city-demolition.mjs --made` (17-rocket + 9-cut ultra demolition budget check)
- `node engine/test/blast-mover.mjs` (per-explosive blast + idle tail timing)
- `node engine/test/crash-lab.mjs` (Clay St wall-scrape and impact tests)

CI compiles the test binary once (`engine-core-build`) and runs both unshifted and origin-shifted (`PROBE_SHIFT=37,-23`) passes across twelve shards via `scripts/core-tests.mjs` (run a single shard locally with `cargo test --locked --lib --no-run` in `engine/core` then `node scripts/core-tests.mjs --shard 2/12`).

For compatible core updates on a live shared-world server, build the core and send `POST /core/look`. Awake worlds on an older build swap to the new module and replay kept edits (losing only in-flight loose bodies); failed preparation releases the candidate without disturbing running realms ([loading while the world runs](/engine-plugins#loading-while-the-world-runs)).
