---
name: lead-orchestration
description: "Lead only: coordinating parallel agents, model routing, wave units, review shapes, and landing work. Skip for single-slice builders or artists."
---

# Lead orchestration

Operational playbook for coordinating parallel Voxelwright agents. Repository rules live in `AGENTS.md`; the reasoning behind briefs, context budgets, and review shapes lives in `agentic-development`.

## Taking stock

- Read git and GitHub before acting: `gh pr list`, `gh issue view`, each active thread's final message, and `git rev-list --count` across branches. Check lane worktrees for uncommitted or unpushed work (`git status --short`, `git log origin/<branch>..HEAD`).
- Verify claims against git and full-size frames — summaries drift from truth.
- Maintain one inventory per epic/wave as a GitHub issue with three buckets: **blocks landing**, **agent follow-ups**, **owner only**. Tick items as they land.
- Sanity-check projections against hard API/hardware limits before repeating estimates.

## Model routing & dispatch

Keep routing aligned with `release/lanes.json`:

| Role / work | Provider & model | Reasoning / effort |
| --- | --- | --- |
| Default engine, systems, perf, cars, reflections, backend, QA, bugfixes | `antigravity` / `gemini-4-neon` | `thought_level`: `low`–`xhigh` (default `high`) |
| 3D modeling, visual look/critique, diagnosis, retrospectives, complex merges | `claudeAgent` / `claude-opus-5-6` | `effort`: `medium` (merges) or `high`/`xhigh` |
| First-class alternate for systems, perf, and cross-provider reviews | `codex2` / `gpt-6.3-astra` | `reasoningEffort`: `medium`–`high` |
| Targeted, well-specified implementation slices (zero ambiguity) | `claudeAgent` / `claude-sonnet-5-6`, `antigravity` / `gemini-4-hydrogen`, `codex2` / `gpt-6.2-sol` | `high` |
| Image assets, concept art, stand-in references | Antigravity `image-generator` subagent (`agy`) | — |

- **Fresh thread per unit:** launch each task via `delegate_task` (`isolation: "worktree"` for separate checkout/PR). Never create a child's checkout in the shell, never queue a second unit into a running turn, and never reuse a long finished thread. Completed delegates wake the lead automatically — never poll.
- **`run-agent` is paused:** do not add `run-agent` or `queued` labels; launch threads directly (`delegate_task` or `t3_thread_launch` off `origin/main`).
- **Dispatch log:** record dispatches in `~/.village/dispatch-log.jsonl` (Claude Code logs automatically via `.claude/hooks/dispatch-log.ts`).
- **Split by file, not topic:** parallel delegates own disjoint files; each brief explicitly lists off-limit files. Serialize changes touching the same hot file (`march.ts`, `bay/mod.rs`). Stack dependent work on the pushed prerequisite branch rather than waiting for merge.
- **Review shapes:** skip review on small test-covered fixes; run one cross-provider review on non-trivial systems/rendering/math PRs (no automatic second round unless rejecting a blocker or changing ABI/architecture); run an adversarial reviewer+critic pass only on high-risk untestable changes, shared formats, or user-data handling.
- **Route open questions quickly:** ask delegates to surface cross-lane blockers and answer or route them promptly instead of letting them sit in issue comments.

## Wave split: Planner / Implementer / Verifier

Never brief 4–5 deliverables into one pillar-scoped thread. Split into three crisp units:

- **Planner (30–45 min, Neon `xhigh` / Opus `high`–`xhigh` / Astra `high`):** 1 fault or 1 rubric subcheck per thread; posts concrete slices on the issue (exact files, exact change, `<= 2` skills, failing-before/passing-after CPU check).
- **Implementer (`<= 20 min` target / `30 min` hard stop, Neon `high` / Sonnet `high` / Hydrogen `high` / Astra):** 1 slice = 1 PR (~100–250 LOC), fast CPU checks only, zero GPU/CI/review waiting; opens PR + 5-line issue relay and exits.
- **Verifier (`15 min` cap, Neon `high` / Astra `medium`):** launch only when `node engine/heavy.ts status` shows a free GPU slot; batches GPU checks and cold visual review on ready PR head(s), merges or files fix slices, updates proven `release/rubric.json` subchecks, and runs `node scripts/release-status.ts --snapshot`.
- **Tripwires:** `10` commits warn / `15` stop; implementer `> 20 min` (hard stop `30 min`) or idling on queue; `3` same-check failures; `3` waves with `0` rubric subchecks moved -> ask a fresh un-anchored Neon `high`–`xhigh` advisor *"do you agree with the direction and implementation?"*. Rotate coordinator after a wave lands or 6 hours.

## What every brief must contain

A delegate starts with zero parent history. Include:
1. Worktree strategy / base branch and current measured state.
2. Exact file ownership and explicit off-limit files.
3. For a builder, at most 2 relevant skills named explicitly (`0` is fine). Sweep reviewers load **no** skills; judges get the area's facts.
4. Numbered scope and exact proving commands (`--changed` while iterating; full targeted suite once on reported head).
5. Visual/size proof when applicable: same-camera before/after crops next to reference + `npm --prefix engine run sf` byte delta; run a fresh eyes-on defect check before reporting.
6. Execution rules: `node scripts/worktree-link.ts` (never `npm ci`), commit format `[#<issue>] <change>` (no co-author lines), background long checks without polling, keep private photos/credentials out of git, and a short reply format.

## Looking closely & landing

- **Inspect full-size frames** before relaying or embedding them; never trust a summary alone.
- **Gates must read real output** against independent human bounds — never self-relative baselines. Prove every new defect check fails on old output and passes after the fix.
- **Short branches, direct merge to `main`:** keep branches `<= 1` day / `<= 15` commits ahead; ship incomplete work behind a switch instead of maintaining integration branches. Merge green PRs directly to `main`; an unrelated, already-owned failure elsewhere does not block an unrelated merge. Regenerate generated files from merged code rather than hand-merging.
- **Pre-merge checks (one GPU check at a time):** `npm --prefix engine run check` (or targeted `--only`), `npm --prefix engine run sf` when SF changes, `npm run check -- --ci --webgl` for docs/skills/hygiene, and `services/{site,deploy,master}` checks when touched.
- **Release notes:** include a short plain-English `## Release notes` section in PRs touching `engine/` or `services/{site,deploy,master}/` (`none` for internal/tooling PRs) so `services/deploy/release.ts` publishes clean GitHub Releases.

## The machine (`knz-omarchy`)

- **GPU turns (`engine/test/kit.mjs` `ENGINE_TURNS`):** single RTX 4090 (24 GB VRAM) + 31 GiB RAM. Never wrap checks in private locks. Rerun a transient red page check once and keep its log before calling a regression.
- **Shared heavy queue (`engine/heavy.ts`):** submit heavy jobs with `node engine/heavy.ts submit cpu|gpu|ml [--ram <mb>] [--vram <mb>] [--exclusive|--alone] [--] <cmd...>` and wait via `node engine/heavy.ts wait <id> --max 540` (exit `124` = still running). Check live slots/VRAM with `node engine/heavy.ts status`. Keep CPU slots at **2** (31 GiB RAM ceiling; `release/lanes.json` `headless: 2`, `gpu: 3`). Use `--exclusive` / `--alone` only for timed gates or proven non-memory contention.
- **Share the GPU for functional work.** Queue independent captures with measured RAM and VRAM, keep one turn free for interactive use and release the GPU before replay, encoding or criticism. Use a single capture for multiple judgments when build, scene and inputs match. Reserve `--alone` for the timed command, with setup and analysis in separate jobs. Keep comparable runs isolated. For long scans, submit the [storefront check](../../../guide/sf-release.md) directly as a CPU job so it can yield between tiles. Check `node engine/heavy.ts stats --since 1h` for delays and gaps with GPU jobs waiting. Confirm the cause in individual job logs.
- **Disk & long jobs:** run `scripts/hygiene.sh` on demand to prune clean merged worktrees and watch the 60 GiB free-space alarm. Long data jobs (city bake, facade paint) run from pinned copies under `~/.village/engine/bay` and hand off cleanly at checkpoint boundaries.

## Generalizing fixes & reporting

- A defect seen in one building/car is usually a shared rule: fix the shared rule, check all call sites, and spot-check untouched holdouts.
- Report to the owner: lead with the result, then exact checks run, then what remains wrong, with full-size images embedded. Bring results and recommendations rather than permission prompts; batch owner-only items (physical phone/MacBook/Ally checks, listening, Cloudflare/public deploys, taste vetoes) at the end.
