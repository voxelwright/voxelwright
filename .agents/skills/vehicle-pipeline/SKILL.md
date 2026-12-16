---
name: vehicle-pipeline
description: "Load before building, polishing, packing, or reviewing any vehicle in engine/factory/, engine/sf/assemble/, engine/sf/husk-pack.mjs, engine/sf/wheel-pack.mjs, or engine/sf/workbench.mjs. Codifies Voxelwright's unified Car Factory HSK1 vehicle pipeline (the legacy Gen 2 HMS1 bake-mesh/hero-bake pipeline was retired in #1601)."
---

# Vehicle pipeline

Use **Car Factory** (`factory_car_create`, `engine/factory/workflows/car.json`, review, then `factory_job_add`) for every car. The same HSK1 car pack (`engine/sf/husk-pack.mjs`) drives parked, traffic, and player vehicles with a 10 cm coarse core (`engine/sf/coarse-core.mjs`, `engine/sf/core-gate.mjs`), two independently opening front doors carrying their glass and inner trim, and bespoke `WHL1` wheels (`engine/sf/wheel-pack.mjs`, `engine/sf/wheel-rim.mjs`). Ship its garage id with `engine/sf/ship-cars.mjs --add <id>`. See `engine/factory/README.md` and `engine/sf/assemble/README.md`.

## Pipeline stages

1. **Reference sheet & source mesh (`engine/factory/workflows/car.json`, `engine/sf/generate-car-glb.mjs`, `engine/sf/glb-read.mjs`)**: 2x2 studio sheet, wheel-less sheet, key-colour sheet for glass and lamps, view cutting (`engine/factory/programs/cut_sheet.py`), and 3D mesh generation.
2. **Source fairing & gates (`engine/sf/source-fair.mjs`, `engine/sf/source-gate.mjs`)**: removes per-vertex normal noise and panel lumps while verifying smoothness, symmetry, wheels, door handles, and arches.
3. **Car assembler (`engine/sf/assemble/run.mjs`, `engine/sf/assemble/nodes.json`, `engine/sf/interior-kit.mjs`, `engine/sf/coarse-core.mjs`, `engine/sf/core-gate.mjs`)**: paint, mask map for glass and lamps, arch wheels (`wheel_build.py`, `wheelview.py`), 12-bit octahedral normal maps (`engine/sf/oracle-diff.mjs` `vertexTangentFrames`), 10 cm coarse core, and output gates.
4. **Game pack & Valet portraits (`engine/sf/husk-pack.mjs`, `engine/sf/husk-read.mjs`, `engine/sf/valet-podium.mjs`, `engine/sf/workbench.mjs`)**: packs desktop (`car.bin`) and phone (`car.phone.bin`) HSK1 bundles, stages them on the warm Asset Workbench podium (`workbench.mjs serve|load|shot`), and photographs Valet portraits (`valet-podium.mjs`).

## Blender refinement before approval

1. Ask for the owner's private photos. Keep originals, generated images and model files outside git. Use the existing brand from `factory_brands`. For Nano Banana 3 use Antigravity CLI for images only. Check `factory_workflow` before creating a job. Reuse a version with `sheet`, `nowheels` and `key` set to `import`, or fork the car workflow and set those steps to `import` first. Use the workflow prompts and supply the three files with `factory_step_import`. Check paid steps and the owner's scope, then reuse one `intent` on retries. A completed mesh can be reused without another paid call.
2. At review, call `factory_job_refinement` with the job ID, approved in-game `markings` and any additional generated `studies`. Give a fresh GPT-6.3 Astra task with persistent reasoning the returned private brief and manifest. The tool only prepares files. Start from the measured game GLB named in the private manifest and inspect it against every original and generated view. Record the five most visible issues before editing.
3. Follow [the Blender brief](../../../engine/factory/refine.md) for bodywork and paint, fitted cabin and doors, reusable wheels, four fitted lamps and in-game branding. Resolve conflicts in favour of the original photos. Identify inferred details. Keep editable and game exports separate.
4. Compare the original Factory export, refined master and both game packs from matching viewpoints. A studio GLB still needs a flat packable export, its own core, the separate wheel and fresh checks. `factory_job_add` uses the job's own outputs. Verify the actual files before adding a car.

## Retired Gen 2 HMS1 pipeline (#1601)

The legacy Gen 2 curve-sliced HMS1 baking scripts and per-car cut specs were retired in #1601. Reusable helpers (`readGlb` in `engine/sf/glb-read.mjs`, `standingOut` in `engine/sf/standing-out.mjs`, `bakeHeroRimCenter` in `engine/sf/wheel-rim.mjs`, and `WHEEL_PRESETS` in `engine/sf/hero-vehicles.mjs`) remain active for Car Factory, wheels, and voxel fleet tooling.

## Checks

Review the paired export from `husk-pack.mjs --phone-out`. A desktop file over 25 MiB needs a smaller exterior normal map, which can change reflections. The phone file starts at its own near mesh (`HUSK_VARIANTS.phone.near`). Compare it with the desktop file from the `close-side`, `close-rear`, `close-front-left`, `front` and `rear` presets, since the three-quarter view hides most of the car. Inspect both badges, including rear plate clearance, and photograph each door alone and together with `workbench.mjs shot --doors leftRad,rightRad` on the actual export.

- `node engine/test/factory.mjs` — Car Factory workflow, runner, queue, and MCP checks.
- `node engine/test/husk-pack.mjs` and `node engine/test/husk-car.mjs` — HSK1 pack round-trip and runtime decoding.
- `npm --prefix engine run check -- --only wheel-pack` and `node engine/test/mesh-car-wheels.mjs` — WHL1 wheel packs and wheel-arch clearance.
- `node engine/test/valet-pipeline.mjs` — Valet HSK1 portrait pipeline and repo completeness.
- `node engine/test/workbench-tooling.mjs` and `node engine/test/workbench-determinism.mjs` — warm workbench CLI and shot pin checks.
