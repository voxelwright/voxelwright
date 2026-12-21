---
name: vehicle-sculpt-workflow
description: "Lead a barebones, deterministic 3-artist Blender car sculpt using static templated prompts (persistent exterior, high wheels, xhigh interior), Google Drive asset sync, curated per-car/shared script storage, and shipping into San Francisco, the Car Podium, and Valet. Load before launching, syncing, curating, or shipping a sculpted vehicle. Skip if you are the artist building a part."
---

# Lead a vehicle sculpt

Barebones, deterministic 3-artist workflow built on [Valor](references/valor.md) (#2234). Keep this skill and all repo instructions out of the sculptors' workspace and prompts.

Run the artists on GPT-6.3 Astra (`codex2`, `gpt-6.3-astra`). Never tell sculptors where to look or not look, never describe the car in words, and never add engineering contracts, traps, JSON handoff maps, visual reviewers, or fix passes.

## 1. Prepare references and official dimensions

Follow [vehicle-reference-preparation](../vehicle-reference-preparation/SKILL.md) to collect the cleared reference views, brand artwork, and official manufacturer dimensions into `<run>/refs/`.

- Supply **only exact official manufacturer figures** (overall length, width, height, kerb weight, and published wheelbase/track/tire sizes). If a figure is not published, leave it out — or omit dimensions completely and let the artist read proportions from the references. Never use legacy in-game numbers or design targets.
- Pull or back up private references and latest workable masters via the project's Google Drive (`assets/vehicles/<car_id>/latest/`):

```sh
node engine/factory/sculpt/drive-sync.mjs pull <car_id> <run>
```

## 2. Generate static prompts deterministically

Never draft or rewrite sculptor prompts with an LLM. Render the static templates in [references/briefs.md](references/briefs.md) mechanically:

```sh
node engine/factory/sculpt/render-prompts.mjs <run>
```

This writes frozen prompt files and a dispatch manifest into `<run>/prompts/`, filling only reference paths, exact official measurements (or nothing), optional curated shared helpers from `tools/sculpted-cars/shared/`, and output paths. Pass `--no-dimensions` if no official figures exist.

## 3. Run the three artists in clean worktrees

Give each artist a separate worktree on a throwaway local commit with `AGENTS.md`, `.agents/skills`, and `.claude/skills` removed (never push or merge that commit). Send each rendered `.prompt.txt` verbatim:

| Stage | Part | Effort | Runs | Outputs |
| --- | --- | --- | --- | --- |
| 1 | Exterior | `persistent` | Parallel | `<run>/exterior.blend`, `<run>/exterior.glb` |
| 1 | Wheel unit | `high` | Parallel | `<run>/wheel_unit.blend`, `<run>/wheel_unit.glb` |
| 2 | Interior & merge | `xhigh` | After Stage 1 | `<run>/interior.blend`, `<run>/car.blend`, `<run>/car.glb` |

- **No visual reviewers and no fix passes.** When Stage 2 finishes, render one studio contact sheet from `car.blend` directly for the owner.
- Check `node engine/heavy.mjs status` before launch when GPU jobs are active. Record elapsed time and token use in the local dispatch log.

## 4. Additive variants and mods

Always sculpt the clean civilian car first. Never build a police or autonomous variant first and strip it down.

For Police gear, autonomous sensor suites, or bolt-on body kits/spoilers, freeze the civilian `car.blend` as read-only and render the additive `variant` template (`high` or `xhigh`):

```sh
node engine/factory/sculpt/render-prompts.mjs <run> \
  --variant <name> --base <run>/car.blend --refs <variant-refs-dir> --effort xhigh
```

The artist builds only the added parts inside a new collection (`Mod_<name>`) without altering any base meshes.

## 5. Curate scripts and sync workable versions to Google Drive

After a run finishes, keep both the scripts and the latest workable master organized:

1. **Curate `.py` build scripts in git ([tools/sculpted-cars/README.md](../../../tools/sculpted-cars/README.md)):**
   - Review the run's `.py` scripts separately after the run.
   - Commit bespoke car scripts under `tools/sculpted-cars/<car_id>/` (clean of private reference paths and real-world brand names; resolve brand artwork from `engine/page/brands/`).
   - Extract **only** genuinely generic, lean helpers used across multiple cars into `tools/sculpted-cars/shared/`. Be strict — never dump bespoke panel math or bloated frameworks into `shared/`.
2. **Back up latest workable masters & refs to Google Drive:**

```sh
node engine/factory/sculpt/drive-sync.mjs push <car_id> <run>
```

This pushes the run's reference folder and the latest workable `.blend`/`.glb` masters plus a SHA-256 manifest to `assets/vehicles/<car_id>/latest/` while excluding multi-GB scratch render folders.

## 6. LODs and shipping

Once the owner approves the master `car.blend`, follow [vehicle-lod](../vehicle-lod/SKILL.md) to build and verify the 5-tier game package (`L0`–`L4`), then follow [references/shipping.md](references/shipping.md) to land it across San Francisco, Car Podium, and Valet.
