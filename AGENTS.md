# Working on Voxelwright

Voxelwright is a systemic, multiplayer 3D voxel world people make by talking, where their agents live as characters. Stack: `engine/` (Rust/Wasm + WebGPU page + kit), `kits/`, `games/`, `services/{master,site,deploy}/`, `guide/`. Hobby project — build the real thing, iterate hard, pivot early when an approach stalls.

## Privacy, authority, and naming

- Never print credentials or copy personal login files into the repo, logs, fixtures, or evidence. Never work around a blocked tool, model, or account — ask the owner.
- Lead authority: merge to `main`, create repos, push branches/PRs, isolated Linux proofs, private-network serving. Owner's call: newly public internet changes, machine/account access, spending money, outside accounts, real personal data.
- **No real vehicle brand/model names** in issues, PRs, filenames, mesh IDs, or shipped JSON — use in-game names (`valor_duelist`, `hoshi_wrt`, `marconi_3`, `caliber_hawk`, `jager_t_pose`) and keep reference photos private.
- **No commercial game/mod/studio names** in issues, PRs, commits, or new repo text — describe the behaviour.
- **Easter eggs stay in production:** keep `EGG_OVERLAY_TAG` set and `services/deploy/ship.ts` including local egg media by default.

## Delivery and checks

- Track work in GitHub issues; branch `feature/<slug>` off `origin/main`; commit `[#<issue>] <change>`.
- Never run `npm ci` in a linked worktree (only `--prefix services/site` is safe) — start every worktree with `node scripts/worktree-link.ts` (to update packages, edit manifest/lockfile and rerun from repo root).
- New code files are TypeScript (`.ts`): the `check` job refuses a new `.js` or `.mjs` file (#2877, `guide/building.md`).
- Update docs in the same PR (`docs-coverage` enforces this; add `Docs-unchanged: <reason>` when no page changes).
- Capture new owner product vision or cutline decisions in `release/v1-vision.md` in-place as present-tense truth (no append-only log) before settling a thread.
- Include a short plain-English `## Release notes` section in PRs touching `engine/` or `services/` (`none` for internal/tooling PRs).
- **Checks** (name command + exact count):
  - Engine: `npm --prefix engine run check -- --changed`, targeted `npm --prefix engine run check -- --only ...`, plus `npm --prefix engine run sf` for SF changes.
  - Services: `npm --prefix services/site run check`, `npm --prefix services/deploy test`, `cargo test` in `services/master/`.
  - Root docs/skills/hygiene gate (no engine code): `npm run check -- --ci --webgl`.
- **Hardware:** Dev runs on `knz-omarchy` (RTX 4090, 31 GiB RAM — keep `engine/heavy.ts` at 2 CPU slots) and Colab. MacBook and `steamdeck` are retired dev hosts.
- **Paused:** `run-agent` / `queued` GitHub issue triggers do not work; launch threads directly.

## Quality and engineering

- **Look before you score.** Inspect full-size frames beside references; gates read real output against human bounds (never self-relative). Smoothness claims cite `node engine/test/play-gate.mjs`.
- **Every defect gets an automated check** in the same branch (fails before, passes after), or explain why none can catch it.
- **Rust (`engine/core`, Wasm) from the start** for >=50K-cell voxel kernels, packed codecs, deterministic worldgen/support/physics. No new dual-language mirrors; keep shared structs aligned with `engine/core/src/abi_check.rs` and `engine/test/ffi-abi.mjs`.
- Keep AudioWorklet DSP (`engine/page/sound/dsp.ts`, zero-import module) pure; prefer maintained tools, honest names, and tested failure paths.
- Local dev: `npm run dev` (`engine/serve.ts --studio`). When `voxelwright-game` MCP tools are available, load `game-studio` and prefer `game_*` over ad-hoc browser scripts.

## Pointers (load on demand)

- **Orchestration, model routing, waves & reviews:** `.agents/skills/lead-orchestration/SKILL.md`
- **Performance, shader and look checks (Perf Lab, `npm --prefix engine run -s perf -- help`):** `guide/perf-lab.md`
- **UI & hardware surfaces:** `DESIGN.md`
- **Vehicle sculpting & Drive masters:** `.agents/skills/vehicle-sculpt-workflow/SKILL.md`, `engine/factory/sculpt/README.md`
- **Cloud backups & private data:** `guide/backups.md`
- **Project map:** `guide/project.md`
