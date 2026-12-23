---
name: lead-orchestration
description: "Lead only: coordinating parallel agents, model routing, wave units, review shapes, and landing work. Skip for single-slice builders or artists."
---

# Lead orchestration

This skill holds what the leads have learned from running Voxelwright's factory
since November 2026. AGENTS.md has the rules. This skill explains how to follow
them. The evidence is in the November 20 and 21, 2026 retrospectives and in
old-tracker issue 465 (numbers written as `#465` and `#450` below are from the
tracker before this repository and do not resolve here). Why these rules hold,
and when to break them, is in `agentic-development`.

## Taking stock

- Read what happened before you act. Use `gh pr list`, `gh issue view`, each
  lane thread's final message, and `git rev-list --count` between the branches.
  Check every lane worktree for uncommitted or unpushed work
  (`git status --short`, `git log origin/<branch>..HEAD`). Finished work has
  been stranded before.
- A lane's notes drift from the truth. Check claims against git and against the
  pictures.
- Write the inventory once, as a GitHub issue with three buckets: blocks
  landing, agent follow-ups, owner only. Keep it current, and tick items as they
  land.
- Before you trust a projection, check what bounds it. A worker had capped
  itself at 160 Mapillary requests an hour, while the documented limit is
  10,000 a minute. That cap produced a 65 to 127 day estimate, and the lead
  passed it on.

## Dispatching

- Choose models as AGENTS.md says. In practice:
  - Opus, medium effort: merges and conflict resolution.
  - Opus, high/xhigh: **3D modeling**, visual look work, diagnosis,
    look-closely passes and retrospectives.
  - Gemini 4 Neon (`antigravity`, `thought_level` tuned to task: `low`/`medium`/`high`/`xhigh`):
    first-class default on par with Opus; preferred for **server, backend,
    systems logic, QA tooling, and bugfixing**.
  - Fable, medium or high: the hardest design and engine problems.
  - GPT-6.3 Astra (`codex`, `gpt-6.3-astra`, `reasoningEffort` tuned to
    task): first-class default on par with Opus (owner, December 12, 2026).
    While Gemini is short it takes Neon's and Hydrogen's work, and it may take
    Opus's.
  - Sonnet and the older Codex models (6.2 Astra or Sol): use **only** for
    targeted, very well-specified tasks with no room for assumptions.
  - Image generation: strictly prefer the new **Nano Banana 3 via Antigravity
    CLI** (`agy`, or Antigravity's `image-generator` subagent) for all image
    assets, concept art, and stand-in references.
- Start each unit in a fresh thread (`delegate_task`). Do not send new orders
  into a long, finished lane thread: a 1,900-item thread carries stale context,
  and the owner stopped one. A completed delegate wakes the lead, so don't poll
  it.
- **`run-agent` is paused** (owner, December 9, 2026): do not add `run-agent` or `queued` labels; launch threads directly (`delegate_task` or `t3_thread_launch` off `origin/main`).
- **Dispatch log:** record dispatches in `~/.village/dispatch-log.jsonl` (Claude Code hooks log automatically via `.claude/hooks/dispatch-log.mjs`).
- **Review shapes:** reviews are a tool, not a gate. Skip review on small test-covered fixes; run one cross-provider review on non-trivial systems/rendering/math PRs (never auto-loop a second round unless rejecting a blocker or changing ABI/architecture); run an adversarial reviewer+critic pass only on high-risk un-testable changes, shared formats, or user-data handling.
- Split work by file, not by topic. Agents that run at once get separate files,
  and each brief says which files are off limits and who owns them. Five agents
  ran together without merge conflicts this way. Two agents that both edit
  `march.ts` or `bay/mod.rs` must run one after the other, or one keeps its change
  small and names it.
- Start dependent work as soon as the work it depends on is pushed. Stack it on
  that branch rather than waiting for the merge.
- One unit per delegate. New owner notes or a second unit go to a fresh
  delegate, stacked on the pushed branch, never queued into a running turn. On
  Nov 21 a lane ran as one turn for over six hours, kept alive by polling loops,
  so the lead's queued messages reached it 53 and 150 minutes late.
- **Planner / ≤20-min Implementer / 15-min Verifier wave split (owner, December 19, 2026):**
  Never brief 4–5 deliverables into one pillar-scoped thread. Instead:
  - **Planner (30–45 min, Neon `xhigh` / Opus `high`–`xhigh` / Fable `high`):**
    1 fault or 1 rubric subcheck per thread; writes concrete slices on the issue
    (exact files, exact change, ≤2 skills, failing-before/passing-after CPU check).
  - **Implementer (≤20 min target / 30 min hard stop, prioritize Neon `high` alongside Hydrogen / Sonnet / Astra):**
    1 slice = 1 PR (~100–250 LOC), fast CPU checks only, zero GPU/CI/review
    waiting, opens PR + 5-line relay on the issue and exits.
  - **Verifier (15 min cap, Neon `high` / Astra `medium`):**
    launch only when `node engine/heavy.mjs status` shows a free GPU slot;
    batches GPU checks & cold visual review on ready PR head(s), merges or files
    fix slices, updates proven `release/rubric.json` subchecks, and runs
    `node scripts/release-status.mjs --snapshot`.
  - **Counted tripwires (from git & thread metadata):** `10` commits warn / `15`
    stop; implementer `>20 min` (hard stop `30 min`) or idling on queue; `3`
    same-check failures; `3` waves with `0` rubric subchecks moved → fresh
    un-anchored Neon `high`–`xhigh` advisor with `"do you agree with the
    direction and implementation?"`. Rotate coordinator after a wave lands or
    6 hours. Keep `knz-omarchy` at 2 CPU slots while on 31 GiB RAM.
- Check file ownership at dispatch, against the lanes already running. On
  Nov 21 three lanes all edited `boards.ts`, `boards.json` and `sf-boards.mjs`.
  That cost four conflicted rebases and four failed budget runs.
- A brief is the agent's only context. It contains:
  - the repo, the worktree path and the branch;
  - the current state, with numbers;
  - for a builder, at most 2 relevant skills named explicitly (0 is fine). A sweep reviewer
    gets none and is told not to load any; the judge gets the area's facts (#304);
  - a numbered list of tasks;
  - what proves the work, as commands. Iterate with `--changed` checks, and
    run the full suite once, on the head you report. On Nov 21 the full suite
    reran after every change: up to 15.6 of 40.8 lane-hours;
  - done means proven. The report needs a before/after crop at the same camera
    for each owner note, and its `npm --prefix engine run sf` bytes against main. Before the
    report, a fresh agent hunts for defects in the shots;
  - end the turn while checks run: run them in the background and wake on the
    notification, with no polling loops or long foreground timeouts;
  - constraints: off-limit files, the shared GPU, disk, and Mapillary photos
    kept out of git and public posts; heavy vehicle steps (bake, capture, mask
    cut, split, fair) go through the machine's queue, `node engine/heavy.mjs`,
    never a private `flock` or a daemon the lane starts itself (see The machine);
  - commit format: `[#issue] change`, no co-author lines;
  - a short reply format with a line limit.
- Give each delegate an isolated worktree through `delegate_task`
  (`isolation: "worktree"`) — never create a child's checkout in the shell or
  ask a child to run `git worktree add`. The root checkout is old and detached.
  Never build in it.
- Run the lead itself from a checkout that is current with main, not the root
  checkout. The root checkout is at a Nov 6 commit with no `.claude/hooks`, so
  the dispatch-log hook never fired for the lead's 13 dispatches on Nov 21.
- Ask for the lane's open questions and requests to other lanes, and route each
  one within an hour. Requests left in issue comments went unanswered for 8 to
  10 hours.

## Looking closely

- Open every picture at full size before you relay it, and put it in the
  report. The owner was the first to name six visible faults in 14 days. Each
  of them was visible in pictures the lead had passed on.
- A gate must read the output itself. `panel_gate.py` used to compare a scores
  file written by the builder against the first baseline. The baseline already
  had the Nob Hill pillars, ribbed walls and narrow windows, so they passed for
  a day.
- Judge a baseline independently before it becomes a floor.
- Every fault the owner finds becomes a check that fails on the old output.
  Prove that before trusting it: round 1's banding and window measurements did
  not tell the old render from the new one.
- When a fix changes how something looks, ask for before and after shots at the
  same camera, next to the reference.

## Landing

- Ship to main behind a switch. No branch runs more than a day or 15 commits
  ahead. The #450 integration branch reached 96 commits ahead while main moved
  226, and every lane PR then had six or more conflicts.
- Merge lane PRs directly to `main` as soon as they are green (ship unfinished
  work behind a switch rather than maintaining a long-lived integration branch).
  A known, owned failure elsewhere (for example a byte budget another agent is
  fixing) does not block an unrelated merge. Record it in the tracker.
- Regenerate generated files from merged code. Don't hand-merge them.
- Before merging into main, run the gates for what the change touches, one GPU
  check at a time: the engine checks (`npm --prefix engine run check` or named
  checks), the SF realm's checks (`npm --prefix engine run sf` when SF is
  touched), the root docs/hygiene gate (`npm run check -- --ci --webgl`, which
  runs no engine code), and the kit gates when `engine/kit` or rendering is
  touched.
- Read the diff against main before merging, and keep both sides of each
  conflict.
- Include a short plain-English `## Release notes` section in PR descriptions
  for `engine/`, `site/`, `deploy/`, or `master/` changes (player/visitor
  impact, no file dumps or check logs; use `none` for internal-only PRs) so
  `deploy/release.mjs` publishes readable GitHub Releases.

## The machine

- There is one GPU, and every page check takes a turn (`engine/test/kit.mjs`,
  `ENGINE_TURNS`). Never wrap a check in a private lock: on Nov 21 one waited
  90 minutes on its own parent. Rerun a red page check once, and keep its output, before
  calling it a regression. Nine checks fail under load. Track this in #465
  rather than retrying forever.
- Heavy jobs share one queue per machine (`engine/heavy.mjs`, #584): a lane
  runs `node engine/heavy.mjs submit bake|capture|fair|split|cpu|gpu|ml ...`
  (with optional `--ram <mb>` and `--vram <mb>`), which prints a job id at once,
  then `node engine/heavy.mjs wait <id> --max 540` (exit 124 means still going:
  call it again). By default on `knz-omarchy` (RTX 4090 24 GB) it overlaps up to
  3 GPU + 2 CPU jobs with live VRAM headroom gating (2048 MB floor, leaving 1 of
  4 `ENGINE_TURNS` for interactive checks/MCP; `quiet()` still claims all turns
  exclusively for timing gates), ordered by priority then arrival, each in a
  fresh process with the submitting worktree's own code; a capture gets a GPU
  turn before its daemon starts and the daemon is stopped when the capture ends.
  Main memory is what runs out first on this 32 GB machine, so a job starts beside
  others only with room for what it needs (#2456): `--ram`, else what its label
  took before, so keep one label per kind of run. Give a run with several pages
  about 5 GB for the first and 3 GB for each more. `--exclusive` (no other job of
  its class) and `--alone` (no other job) are for timed runs, or one shown to
  break beside another with memory to spare. They leave the card idle otherwise.
  `node engine/heavy.mjs status` shows what runs, what waits, live VRAM, lanes
  still on `flock ~/.village/heavy.lock` (the queue holds that lock too, so they
  still exclude each other) and who holds the GPU turns. Each job's record names
  its host (this machine only, for now), its data root (`VW_DATA_ROOT`, else
  the home folder's `.village`), what it needs (Node 24, WebGPU, the memory
  its kind last took), the files it reads and writes with their sha256 and
  how a copy elsewhere counts as equal (`--input`, `--output`, and a bake's or
  capture's own: a capture reads its bake's record, sidecars and provenance)
  and, once done, its wait in line, wait for the lock, run time and peak
  memory, so jobs can later move to other hosts. A job with no exit record
  is logged lost, never done, and `wait` fails on it. Before the queue, a bake of
  107-118 s took up to 1,223 s, and three idle daemons from one lane held both
  turns while another lane's captures timed out.
- Disk: `scripts/hygiene.sh` removes clean, merged worktrees and alarms below
  60 GiB free. Its `--install` makes a launchd job, which is macOS only, so nothing
  runs it hourly on the Linux hosts. Long data jobs (the city bake, facade
  paint) keep their own reserve and run from pinned copies under
  `~/.village/engine/bay`, so landing PRs doesn't disturb them.
- Long jobs hand off at a checkpoint boundary: drain, verify the checkpoints,
  restart on the new code, then verify the first unit after the restart.

## Generalizing fixes

A defect seen in one building is usually a rule that many buildings share.
Examples: a pole rule that made 25,132 rods, a wall texture, a window width.
When a fix lands:
- find every other place the same part or material is defined;
- fix the shared rule, not the instance;
- check a sample of other places, not only the one the owner pointed at.

Structure parts so that one edit reaches every use: a shared part or material
has one definition that every building reads.

## Reporting to the owner

- Lead with the result, then what you checked, then what is still wrong. Embed
  the picture.
- Bring results and things to try, not permission questions. When something is
  his to decide, ask once, with a recommendation.
- Things only the owner can do go in one batch at the end: a real phone,
  listening, uploads to Cloudflare, taste vetoes.
