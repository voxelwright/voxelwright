---
name: developer-experience
description: "The loop whoever builds Voxelwright lives in, agents first: setup, which check command covers what, how long checks take, flaky checks and what they cost, error messages that say what to do next, gates that read what their consumer reads, docs that stay true (bindings, stamps, the coverage gate), and the APIs creators and models write against (rules, plugins, the kit). Load before changing scripts/, a check runner (scripts/check.mjs, engine/test/all.mjs, engine/test/changed.mjs), a check's list or skip reasons, an error message, a README or guide command, the game MCP server, or the rules, plugin or kit API."
---

# Developer experience

Version 1, 2026-12-01 (#363, part of #304). A discipline skill: what makes building Voxelwright fast and hard to
get wrong, for agents and for the owner. How agents are briefed, verified and reviewed is in
`agentic-development`; the docs procedure is in `documentation-maintenance` and `mintlify-docs`; the Studio and
`game_*` tools are in `game-studio`; reproducing a fault is in the debugging skill (#360); speed of the game itself
is in `performance`. This skill does not repeat them.

Every outside number below comes from a page that was opened and is listed in [sources.md](sources.md). Our own
facts are in [references/facts.md](references/facts.md), read from the code. Depth:

- [references/facts.md](references/facts.md): the two check runners, CI, the docs gate, local tools, the rules,
  plugin and kit APIs, and the error messages already worth copying.
- [references/checks-and-flakes.md](references/checks-and-flakes.md): test size, flake rates, rerun and quarantine,
  and how our runners record them.
- [references/errors-and-apis.md](references/errors-and-apis.md): the anatomy of a good error, and API depth for
  rules and plugins.

## Not a rulebook

The sources are Google's monorepo, Elm's and Rust's compilers, industry surveys and one design book. We are one
owner, a handful of agents, no customers, a GPU per machine, and checks that drive a real browser. Their numbers
describe their scale; the mechanisms usually carry over, the thresholds often don't. Say why when you break a rule.
DevEx's own warning applies: "A common misconception is that DevEx is primarily affected by tools." Clear goals
matter as much; for agents that is the brief (`agentic-development`).

## Our facts, in brief

Read [references/facts.md](references/facts.md) first. The load-bearing ones:

- **Two different `npm run check`s.** At the root: `scripts/check.mjs`, covering skills, the docs gate, hygiene, architecture and pipeline lints, and local built-SF geometry checks. In `engine/`: `test/all.mjs`, `cargo test`, `tsc` and about 150
  check scripts, about 100 of which open the real page in Chrome. CI skips drawing, `npm run sf` and `npm run lobby`.
  It compiles the core once in `engine-core-build` and runs the core's lib tests across twelve shards (as is and shifted, skipped
  when `engine/core` is untouched on a PR or matches a run that passed). It also checks types, architecture and pipeline rules,
  the game canaries, `games/voxels-world/test/place-boot.mjs` and `games/voxels-world/test/lazy-passes.mjs`. The runner check catches orphaned scripts under `engine/test`,
  `kits/test` and `games/voxels-world/test` and missing test paths in the workflow (#783, #801, #1604).
- **Worktrees: scope the run, share the build, borrow a GPU.** `node scripts/check.mjs --profile=fast|car|render|ai|audio`
  runs one slice (`fast`: the root's static checks, about 3 s; the others hand `engine/test/all.mjs` a fixed `--only`
  list, and `profileProblems` in `scripts/checks.mjs` fails a list naming a check `all.mjs` lacks or `city`, `blast`
  or `falls`, the checks that time out on an integrated GPU). A worktree has no `engine/dist-sf`, and `network-opt`
  then skips three of its six checks without saying so: `node scripts/worktree-link.mjs` links the main checkout's
  build (it reports the build's age; the build is shared, so never build into the link). It also links read-only packages by lockfile hash.
  Never run `npm ci` in a linked worktree. To change a package, update the manifest and lockfile, then rerun `node scripts/worktree-link.mjs` from the repository root.
  `node scripts/check-remote.mjs --host=<box>` syncs the worktree to a GPU box and runs the heavy checks there.
- **Iterate on what covers the change.** `npm --prefix engine run check -- --changed` (and `--list` to see why),
  then everything once on the head you report. Paths outside `engine/`, and docs and skills, map to no engine check.
- **The GPU is a lease.** Page checks that draw take turns (`engine/test/kit.mjs`); their printed times "are not for
  quoting". Known flakes under GPU load: `shared`, `falls`, `living`, `water` (#304).
- **Heavy jobs queue** (`engine/heavy.mjs`, #584): bakes, captures, fairs, splits, GPU checks, and ML runs (`ml` kind),
  VRAM-aware across up to 3 GPU + 2 CPU slots by default on `knz-omarchy` (2048 MB VRAM headroom, 4 `ENGINE_TURNS` total so
  1 turn stays free for interactive checks/MCP; `--vram <mb>`, `--exclusive` (its class to itself) and `--alone` (the whole queue, for what is timed) supported), each in a fresh process of the
  submitting worktree, logged with wait and run times (`node engine/heavy.mjs status`). `submit` returns at once and
  `wait <id> --max 540` exits 124 while the job goes on, so no tool call outlives its timeout. Its checks are
  `heavy-queue` and `workbench-daemon` (about 25 s, no GPU).
- **The docs gate** is five root checks: `skills`, `docs`, `docs-mentions`, `docs-coverage` and `docs-site` (the
  Mintlify build, about 30 s by its estimate). `node scripts/docs.mjs`, `node scripts/doc-coverage.mjs` and
  `node scripts/skills.mjs check` take about 1 s together once `node scripts/worktree-link.mjs` has linked the parser.
- **Creators write rules** that answer events with `on(event, (world, e) => ...)` (19 events in the world's guide on
  this date, from `start`, `said` and `tick` to `thought` and `refused`) and ask with `world.<name>(...)` calls; the
  world checks every field and reports a rejection under `error` in `GET /world/rules`.

## Rules

Each rule: why it exists, the chain of bugs it prevents, how to spot the root mistake, and when it does not apply.

### 1. One question, one command, and its name says which

**Why.** Cognitive load is "the amount of mental processing required for a developer to perform a task" (DevEx),
and Ousterhout names "unknown unknowns: it is unclear what code needs to be modified, or what information must be
considered". A command whose meaning depends on the directory is one of those.
**Chain.** AGENTS.md says "run `npm run check`" → an agent runs it at the root for an engine change → 18 docs and
paused-component checks pass → "checks green" is reported → the engine change was never exercised.
**Spot it.** The same command name doing different things in different folders; a README or brief that names a
command without its directory or `--prefix`; a check runner whose list doesn't say what it covers.
**When not.** npm's per-package `check` is a convention people expect. Keep it, and make every instruction say
which one (`npm --prefix engine run check`).

### 2. Keep the inner loop short; run the whole suite once

**Why.** "The slower a test suite, the less frequently it will be run, and the less benefit it provides" and
"Engineers don't wait for slow tests" (*Software Engineering at Google*). DevEx counts "time it takes to validate a
local change" (as satisfaction with it) among the feedback-loop measures. Ours: on Nov 21 the full engine suite rerun after every change
took up to 15.6 of 40.8 lane-hours (`lead-orchestration`).
**Chain.** Only a full suite exists → agents run it after each edit → lanes slow and the GPU queue grows → page
checks time out under load → flakes are blamed on the change → people stop running checks at all.
**Spot it.** A new check missing from `engine/test/changed.mjs` `RULES` (it then runs only under "everything"); a
rule that maps a narrow file to `EVERY`; a brief that asks for the full suite on each iteration; a check with no
`seconds` estimate in `scripts/checks.mjs`.
**When not.** Changes to `games/voxels-world/places/sf/main.ts`, the core or the checks' own kit really can break anything;
`changed.mjs` runs everything for them on purpose.

### 3. A flaky check is a defect with an owner, not a rerun

**Why.** Google defines a flaky result as "both a passing and a failing result with the same code"; about 16% of
their tests had some flakiness, and "about 84% of the transitions we observe from pass to fail involve a flaky
test". "It is human nature to ignore alarms when there is a history of false signals." Rerunning until green, or
quarantining, "could easily mask a real race condition".
**Chain.** A check fails under load → it is rerun until it passes → the next real failure in it is rerun too → a race
in the engine ships → the check is skipped → the area has no check.
**Spot it.** A `skip` or `local` reason with no measurement or issue; a retry loop inside a check; "flaky" in a PR
with no rerun output kept; a check that fails only alongside others but is not marked `serial`.
**When not.** One rerun, with its output kept, is how we tell load from regression (`lead-orchestration`). Some
flakes are the machine (a wedged GPU, a full disk); fix the machine, then the record.
See [references/checks-and-flakes.md](references/checks-and-flakes.md): size predicts flakiness.

### 4. A pass that didn't run is not a pass

**Why.** AGENTS.md: "Name states and metrics honestly." `scripts/check.mjs` already encodes it: "A check asked for
by name and skipped, or a run in which nothing ran, is not a pass."
**Chain.** A check silently skips (missing file, missing `node_modules`, no GPU) → the summary says 0 failed → the
PR claims green → the broken path ships.
**Spot it.** An exit code of 0 when nothing ran; skips counted with passes; a summary line without the skip count;
a check that returns early on a missing prerequisite without saying so.
**When not.** Skips that are declared and reasoned (`needsFile`, `local`) are fine when the summary shows them.

### 5. A gate must read what its consumer reads

**Why.** A check that parses differently from the tool it protects certifies the wrong thing. `scripts/skills.mjs`
reads frontmatter with its own parser; Claude Code reads YAML, where an unquoted ` #` starts a comment. Six skill
descriptions pass the check and arrive cut short (`agentic-development` facts). The same lesson is in AGENTS.md
"Quality": "A gate reads the output itself."
**Chain.** A gate built on a convenient parser → it passes input the real consumer reads differently → the fault is
invisible to everyone who trusts the gate → it surfaces as a symptom far away (a skill nobody loads).
**Spot it.** A hand-rolled parser for YAML, TOML, JSON with comments, URLs or shell quoting; a check that tests a
copy, a mock or a builder-written score instead of the artifact.
**When not.** When the real consumer can't run in the check (a phone, a model), say which proxy is used and what
it misses.

### 6. An error says what went wrong, in the reader's terms, and what to do next

**Why.** Czaplicki: "Compilers should be assistants, not adversaries"; "Every message has a useful hint." Rust's
guide: the main message "should be general and able to stand on its own", with fixes in a `help` note. Google:
"The worst-case scenario is to have an error that just says 'Assertion failed' and a stack trace." For agents this
is the rule SWE-agent measured: "Environment feedback should be informative but concise" (see
`agentic-development`).
**Chain.** A check fails with `expected true` → the agent guesses at the cause → it edits the wrong file or the
check → the real fault stays and the check is weakened.
**Spot it.** Messages with no value, no expected form, no path or no next step; one mistake producing several
errors; a stack trace as the only output; success that prints nothing.
**Copy these.** `world.mjs`: `where to go is to: [x, z] (or [x, y, z] for one that flies), or null to stop`;
`scripts/doc-options.mjs` (printed by `node scripts/docs.mjs`): `Install the docs parser with node scripts/worktree-link.mjs`. More in
[references/errors-and-apis.md](references/errors-and-apis.md).
**When not.** Errors seen by players are product language (DESIGN.md), not developer hints; keep them warm and
leave technical detail to the Workshop.

### 7. Docs stay true when they are bound to the claim's source

**Why.** "Documentation is often so tightly coupled to code that it should, as much as possible, be treated as code"
and "Documents without owners become stale". When Google retired its wiki, "around 90% of the documents had no
views or updates in the previous few months". Our gate binds each page to the source of its claims and turns it
red when that source changes (`guide/documentation.md`).
**Chain.** A README command changes in code but not in prose → a new agent runs the old command → it fails or does
something else → the agent works around it and writes the workaround into a brief → two truths now drift.
**Spot it.** A binding on a whole hot file (`file`), which turns red for every edit and trains people to re-stamp
without reading; a binding on a directory's history instead of the declaration; a stamp in a commit that didn't
touch or read the page; line numbers cited in a hot file.
**When not.** Historical notes (retrospectives, issue comments) are records, not docs; don't bind them.

### 8. Make the creator's API deep and its mistakes impossible

**Why.** Ousterhout: "Simple APIs are more important than a simple implementation"; "Push complexity down into
modules"; "Whenever possible, define errors out of existence". Our rules API is written against by people and by
models; `plugins.mjs` tells plugin authors to "check every field as if it came from a stranger: it did".
**Chain.** An API that accepts several shapes loosely → models write each shape a little wrong → the world guesses →
behaviour differs from what the guide says → the next model learns from the wrong behaviour.
**Spot it.** A `world.<name>` call that silently ignores a bad field; a plugin whose `guide.txt` documents a call its
`does` doesn't check; a new event or call missing from the guide a model reads (`guideFor` in
`engine/make/rules.mjs`); an option only a reader of the source would know.
**When not.** Engine-internal helpers used in one place can stay narrow and shallow; depth pays where many write
against it.

### 9. Keep one owner for each rule

**Why.** Ousterhout's "change amplification: a seemingly simple change requires code modifications in many
places". AGENTS.md: "Keep one owner for each rule." Docs, skills and briefs restating a rule drift apart.
**Chain.** A rule copied into three skills → one is updated → agents loading the others follow the old rule → the
owner sees the fault and a fourth copy is written.
**Spot it.** The same number or command in several pages without a binding; a skill restating AGENTS.md; two skills
that disagree.
**When not.** A one-line pointer to the owner is not a copy.

### 10. Measure the loop with several numbers, including how it feels

**Why.** SPACE: "productivity cannot be reduced to a single dimension (or metric!)"; use at least three dimensions,
at least one perceptual. DevEx: "neither alone can tell the full picture". For our agents, the perceptual measure is
the report: what slowed them, what failed for reasons unrelated to the change.
**Spot it.** Speed claimed from one timing; a check's time quoted from a loaded run; a lane report with no "what
got in the way".
**When not.** A one-off fix needs no measurement program.

## What this skill does not cover

Briefing, verifying and reviewing agents: `agentic-development`. Lead operations: `lead-orchestration`. Docs
procedure and Mintlify: `documentation-maintenance`, `mintlify-docs`. The Studio and `game_*` tools:
`game-studio`. Reproducing faults, the flight recorder, replay: the debugging skill (#360). Frame time and memory:
`performance`. Player-facing UI language: `DESIGN.md`, `game-hud`.

## Review rubric

This rubric is a floor, not the list of what to look for. In #304, reviewers given material up front (a skill, a
checklist, or only facts) returned fewer findings than those given nothing. Read the change first; use this afterwards to see what you skipped.

- Does every command in a README, guide page or brief run as written, from the directory it implies?
- Does a new or changed check appear in `engine/test/changed.mjs` or `scripts/checks.mjs` with a time estimate and,
  if skipped or local, a measured reason?
- Can a skipped or empty run exit 0 or print as passed?
- Does any check retry until green, or hide a failure's output?
- Does each new error name the value, the expected form and the next step, in one message?
- Does every gate parse its input the way the real consumer does?
- Are new bindings narrow `lines:` selectors on declarations, never `file` on a hot source?
- Do new rule or plugin calls check every field, and appear in the guide a model reads?
- Is a rule now stated in two places?
- Is any timing quoted from a loaded or parallel run?
