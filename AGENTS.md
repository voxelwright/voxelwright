# Working on Voxelwright

Voxelwright is one systemic, multiplayer 3D voxel world that people make by talking, where their own agents live as characters. Active stack: `engine/` (core Rust/Wasm + WebGPU page + kit), `kits/`, `games/`, `services/{master,site,deploy}/`, and `guide/`. It is the owner's hobby project with no customers or production — build the real thing, iterate hard, and pivot early when an approach stops improving.

## Privacy, authority, and naming

- Never print credentials or copy personal login files into the repo, logs, fixtures, or evidence. Never work around a block on a tool, model, or account — ask the owner.
- Granted to the lead: merging to `main`, creating repos, pushing branches/PRs, isolated Linux proofs, and serving on the owner's private network. Still the owner's call: anything newly public on the internet, machine/account access changes, spending money, outside accounts, and real personal data.
- **No real vehicle brand/model names** in issues, PRs, filenames, mesh IDs, or shipped JSON metadata — use strictly in-game names (`valor_duelist`, `hoshi_wrt`, `marconi_3`, `caliber_hawk`, `jager_t_pose`, etc.) and keep real reference photos private.
- **No other commercial games' names** (or their mods/studios) in issues, PRs, commits, or new repo text — describe the behaviour itself.
- **Easter eggs stay in production:** keep `EGG_OVERLAY_TAG` set and `services/deploy/ship.mjs` including local egg media by default.

## Delivery and checks

- Track work in GitHub issues; branch as `feature/<slug>` off `origin/main`; commit as `[#<issue>] <change>`.
- Never run `npm ci` in a linked worktree — start every worktree with `node scripts/worktree-link.mjs` (to update packages, edit manifest/lockfile and rerun `worktree-link.mjs` from the repo root).
- Update docs in the same PR (`docs-coverage` enforces this; add a `Docs-unchanged: <reason>` line in the commit or PR body when no page changes).
- Capture new owner product vision or cutline decisions in `release/v1-vision.md` before settling a thread.
- Include a short plain-English `## Release notes` section in PRs touching `engine/` or `services/` (`none` for internal/tooling PRs).
- **Checks by package** (name the command and exact count when reporting):
  - Engine: `npm --prefix engine run check -- --changed` (iterate) and targeted/full `npm --prefix engine run check -- --only ...`; add `npm --prefix engine run sf` when SF realm changes.
  - Site / deploy / master: `npm --prefix services/site run check`, `npm --prefix services/deploy test`, `cargo test` in `services/master/`.
  - Root docs/skills/hygiene gate (runs no engine code): `npm run check -- --ci --webgl`.
- **Hardware:** Development runs on `knz-omarchy` (RTX 4090, 31 GiB RAM — keep `engine/heavy.mjs` at 2 CPU slots) and Colab. MacBook and `steamdeck` are retired dev hosts (do not schedule or run anything on them).
- **Paused:** `run-agent` / `queued` GitHub issue triggers do not work; launch threads directly instead.

## Quality and engineering

- **Look before you score.** Inspect full-size output frames beside references; a gate must read real output against human bounds (never self-relative bounds). Smoothness claims cite `node engine/test/play-gate.mjs`.
- **Every defect gets an automated check** in the same branch (fails before, passes after), or explain why no program can catch it.
- **Rust (`engine/core`, Wasm) from the start** for dense ≥50K-cell voxel kernels, packed binary codecs, deterministic worldgen/support/physics. No new dual-language mirrors; keep shared structs aligned with `engine/core/src/abi_check.rs` and `engine/test/ffi-abi.mjs`.
- Keep AudioWorklet DSP (`engine/page/sound/dsp.ts`, zero-import single module) pure; prefer maintained tools, honest metric/state names, and tested failure paths.
- Local interactive dev: `npm run dev` (`engine/serve.mjs --studio`). Where `voxelwright-game` MCP tools are available, load `game-studio` and prefer `game_*` tools over ad-hoc browser scripts.

## Pointers (load on demand)

- **Orchestration, model routing, wave units & PR review rules:** `.agents/skills/lead-orchestration/SKILL.md`
- **UI & hardware surfaces:** `DESIGN.md`
- **Vehicle sculpting & Drive masters:** `.agents/skills/vehicle-sculpt-workflow/SKILL.md` and `engine/factory/sculpt/README.md`
- **Cloud backups & private data catalog:** `guide/backups.md`
- **Project map:** `guide/project.md`
