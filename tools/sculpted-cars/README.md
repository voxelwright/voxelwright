# Sculpted car Python build scripts

Per-car Blender Python build scripts live here so future fixups, variants, and rebuilds edit parametric source instead of reverse-engineering baked `.blend` files (#2234).

## Layout

- `tools/sculpted-cars/<car_id>/` — bespoke build scripts for one vehicle (clean of private reference paths and real-world brand names; point brand artwork at `engine/page/brands/`).
- `tools/sculpted-cars/shared/` — strictly curated, lean Blender helpers shared across multiple vehicles.

## Post-run curation rule

Review each run's `.py` scripts **separately after the run finishes**:

1. Separate what is bespoke to that car from small utilities that genuinely help other cars.
2. Put bespoke scripts in `tools/sculpted-cars/<car_id>/`.
3. Promote only lean, self-contained, multi-car helpers into `tools/sculpted-cars/shared/`. Do not turn `shared/` into a framework or dump car-specific panel math into it.
4. Keep large binary `.blend` / `.glb` masters and private reference photos out of git — sync latest workable versions to the project's Google Drive with `node engine/factory/sculpt/drive-sync.mjs push <car_id> <run>`.
