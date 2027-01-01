---
name: developer-experience
description: "Check runners (scripts/check.ts, engine/test/all.mjs), error messages, and doc gates. Load before editing check runners or developer CLIs."
---

# Developer experience

Discipline skill for check runners, worktree ergonomics, error messages, doc gates, and creator/plugin APIs across Voxelwright. Related skills own agent orchestration (`agentic-development`, `lead-orchestration`), Studio/MCP QA (`game-studio`), debugging traces (`debugging`), runtime speed (`performance`), and player-facing UI (`DESIGN.md`, `game-hud`).

Depth and opened primary sources live in [sources.md](sources.md) and `references/` (read only what the task needs):
- [references/facts.md](references/facts.md): check runners, CI, docs gate, local tools, rules/plugin APIs, and model error messages.
- [references/checks-and-flakes.md](references/checks-and-flakes.md): check sizing, flake tracking, reruns, and quarantine traps.
- [references/errors-and-apis.md](references/errors-and-apis.md): error message structure and deep API design for rules/plugins.

## Ground truth

- **Distinct per-package check commands:**
  - Root (`node scripts/check.ts --ci --webgl`, wired to root `npm run check`): skills, docs gate, hygiene, architecture/pipeline lints, and local built-SF geometry checks — runs **no** engine code.
  - Engine (`npm --prefix engine run check -- --changed` / `--only ...`, `engine/test/all.mjs`): Rust unit tests, `tsc`, and engine/browser checks. CI splits core tests across 12 shards (`scripts/core-tests.ts`), runs `engine-core-clippy`, `engine-types`, `characters` (how people move), canaries, structure caps (`main-structure.mjs`, `place-boot.mjs`, `lazy-passes.mjs`), and catches orphaned test scripts (`scripts/checks.ts`).
  - Services: `npm --prefix services/site run check`, `npm --prefix services/deploy test`, `cargo test` in `services/master/`.
- **Linked worktrees & slices:** Always initialize every worktree with `node scripts/worktree-link.ts` (links shared `engine/dist-sf` and read-only `node_modules` by lockfile hash; **never** run `npm ci` in a linked worktree (`--prefix services/site` is safe: nothing links it), and never build into a linked `dist-sf`). Use `node scripts/check.ts --profile=fast|car|render|ai|audio` or `npm --prefix engine run check -- --changed` (`--list` explains mapping) for fast inner loops before running full verification.
- **GPU lease & heavy queue (`engine/test/kit.mjs`, `engine/heavy.ts`):** Browser checks take GPU turns (`ENGINE_TURNS`; printed times under contention are not quotable). Heavy bakes, captures, and ML jobs queue through `engine/heavy.ts` (VRAM- and RAM-aware, up to 3 GPU + 2 CPU slots on `knz-omarchy`, reserving 1 turn for interactive checks/MCP; `--exclusive` / `--alone` for timed runs; `submit` + `wait <id> --max 540`).
- **Docs gate:** Five root checks — `skills` (`node scripts/skills.ts check`), `docs` (`node scripts/docs.ts`), `docs-mentions` (`node scripts/docs.ts mentions`), `docs-coverage` (`node scripts/doc-coverage.ts`), and `docs-site` (Mintlify build).
- **Creator rules & plugins (`engine/world.ts`, `engine/plugins.ts`):** Rules subscribe via `on(event, (world, e) => ...)` and issue validated `world.<name>(...)` calls (rejections report under `error` in `GET /world/rules`).

## Rules

1. **One command per job, with its scope explicit.** Always qualify per-package commands (`npm --prefix engine run check`, never bare `npm run check` when verifying engine changes) so nobody mistakes root doc checks for engine verification.
2. **Keep the inner loop fast; run the full suite once.** Register every new check in `engine/test/changed.mjs` (`RULES`) with an accurate narrow file mapping (reserve `EVERY` for core/shared harness files) and give every root check a `seconds` estimate in `scripts/checks.ts`.
3. **Treat flaky checks as defects, not reruns.** Never add silent retry loops inside a check or skip/quarantine without a linked issue and evidence. One logged rerun (`again, alone`) distinguishes GPU contention from regression; mark contention-sensitive checks `serial` when needed.
4. **A check that did not run is never a pass.** `scripts/check.ts` enforces that an empty run or a requested check that skipped exits non-zero. Surface skip counts and explicit reasons (`needsFile`, `local`) in every runner summary.
5. **A gate must parse what the real consumer parses.** Avoid hand-rolled parsers that accept syntax the real runtime rejects (e.g. YAML frontmatter quoting, JSON, TOML), and verify real output artifacts rather than mocks.
6. **Errors state what failed, what was expected, and what to do next.** Replace bare `Assertion failed` / stack-only failures with one concise message naming value, expected shape, file path, and next command (e.g. `world.ts` field validation, `scripts/doc-options.ts`). Keep player-facing errors warm (`DESIGN.md`) and technical hints in Studio/CLI.
7. **Bind docs narrowly to their source of truth.** Use narrow `lines:` selectors in `guide/bindings.json` on declarations rather than whole-file (`file`) bindings on hot files (which cause rubber-stamping) or brittle line numbers in prose.
8. **Make creator and plugin APIs deep and strict.** Validate every incoming field as untrusted (`engine/plugins.ts`), reject unknown/bad shapes loudly instead of guessing, and keep `GET /world/` (`guideFor` + plugin `guide.txt`) synchronized with implementation.
9. **One owner for each rule.** Link to the canonical doc/skill rather than duplicating commands, constants, or policies across multiple files.
10. **Measure developer loops honestly.** Never quote timings from loaded or parallel runs; pair quantitative check times with friction notes (what blocked or flaked).

## Review checklist

Read the changed runner, CLI, or API whole first, then check:
- [ ] Every documented command runs as written from its stated directory (`--prefix` explicit).
- [ ] New/changed checks are registered in `engine/test/changed.mjs` / `scripts/checks.ts` with time estimates and justified skips.
- [ ] Empty runs or skipped requested checks cannot exit 0 or report as passed.
- [ ] No silent retry loops hiding failures or flake output.
- [ ] Every new error states actual value, expected form, and next step in one message.
- [ ] Gates parse inputs identically to their real consumer.
- [ ] `guide/bindings.json` uses narrow `lines:` selectors, not `file` on hot code.
- [ ] New rule/plugin APIs validate every field and appear in the model-facing guide.
- [ ] Zero duplicated rules across docs/skills and zero timings quoted from loaded runs.
