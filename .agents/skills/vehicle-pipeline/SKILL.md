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

## Retired Gen 2 HMS1 pipeline (#1601)

The legacy Gen 2 curve-sliced HMS1 baking scripts and per-car cut specs were retired in #1601. Reusable helpers (`readGlb` in `engine/sf/glb-read.mjs`, `standingOut` in `engine/sf/standing-out.mjs`, `bakeHeroRimCenter` in `engine/sf/wheel-rim.mjs`, and `WHEEL_PRESETS` in `engine/sf/hero-vehicles.mjs`) remain active for Car Factory, wheels, and voxel fleet tooling.

## Checks

- `node engine/test/factory.mjs` — Car Factory workflow, runner, queue, and MCP checks.
- `node engine/test/husk-pack.mjs` and `node engine/test/husk-car.mjs` — HSK1 pack round-trip and runtime decoding.
- `npm --prefix engine run check -- --only wheel-pack` and `node engine/test/mesh-car-wheels.mjs` — WHL1 wheel packs and wheel-arch clearance.
- `node engine/test/valet-pipeline.mjs` — Valet HSK1 portrait pipeline and repo completeness.
- `node engine/test/workbench-tooling.mjs` and `node engine/test/workbench-determinism.mjs` — warm workbench CLI and shot pin checks.
