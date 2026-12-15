---
name: agentic-development
description: "How Voxelwright runs coding agents and why: writing a brief, what context an agent gets and loses, writing a skill description that loads, verifying work instead of trusting completion, choosing a review shape (plain reviewers, a judge with facts, adversarial review), keeping a handed hypothesis from anchoring a reviewer, checking a summary against git, scaling process to risk, evaluating agents on small samples, and recording dispatches. Load before writing a brief or delegating, setting up a review or a sweep, writing or editing a skill or AGENTS.md, or changing .claude/hooks or scripts/skills.mjs."
---

# Agentic development

Version 1, 2026-12-01 (#363, part of #304). A discipline skill: why agent work goes wrong and what holds it. The
operational how-to for leads (taking stock, dispatch, landing, the machine) is in `lead-orchestration`; the
review protocol is in `adversarial-review`; vendor onboarding is in `technology-grounding`; the build and check
loop, error messages and docs are in `developer-experience`. This skill does not repeat them.

Every outside number below comes from a page that was opened and is listed in [sources.md](sources.md). Our own
numbers come from #304 and the code, in [references/facts.md](references/facts.md). Depth:

- [references/facts.md](references/facts.md): how agents are run here today, what #304 measured, the dispatch
  log, and the traps found while writing this.
- [references/reviews-and-evals.md](references/reviews-and-evals.md): review shapes and when each pays, judges,
  anchoring and sycophancy, self-correction, evaluating agents and skills.

## Not a rulebook

Most of the outside evidence comes from vendors describing their own agents (Anthropic, Google) and from
benchmarks (SWE-bench, GSM8K). Our agents are Opus, Neon and Fable working one shared repository, on one owner's
machines, mostly unattended, with lanes that run for hours. Treat each rule as a claim with a mechanism. Break it
when you can say why the mechanism does not hold here, and say so in the issue. Our own measurements are single
runs: observations, not rules. Arithmetic on tokens and counts is not up for debate; everything else is.

## Our facts, in brief

Read [references/facts.md](references/facts.md) before judging anything in this area. The load-bearing ones:

- **A skill did not load itself.** In #304 (one run) a fresh Opus agent with every skill linked answered a braking question
  in `living.rs` without loading `vehicle-dynamics`. Builders get their skills named in the brief from
  `node scripts/skills.mjs for <path>`.
- **Material handed to reviewers narrowed them.** On the former sports physics and court modules (one run per arm), plain
  reviewers returned 14 and 13 findings; those given the skill, its checklist or only its facts returned 8 to 10,
  and all three missed four rollback-client defects. The lead could not tell whether any material read up front
  narrows a review or one "host-authoritative" fact steered them. Only those with facts sized the worst bug right.
- **The sweep shape that followed:** two plain reviewers (one Opus, one Neon), then a judge given the area's facts.
  Round 1: 136 findings, 108 defects; the lead re-checked the 14 worst and all were real.
- **Two different checks are called `npm run check`**: the root one covers skills, the docs gate, hygiene, and arch/pipeline lints; `engine/`'s covers the active engine.
- **The dispatch log** (`.claude/hooks/dispatch-log.mjs`) writes to the shared machine-level `~/.village/dispatch-log.jsonl` (outside worktrees, overridable via `VOXELWRIGHT_DISPATCH_LOG`) and records both `effort` and Neon's `thought_level` for `delegate_task`, `t3_thread_launch`, and native `Agent` calls. Codex and Antigravity harnesses do not run `.claude/hooks/`.
- **Six skill descriptions are cut short in Claude Code** by an unquoted ` #`, which YAML reads as a comment;
  `scripts/skills.mjs check` uses its own parser and passes them.

## Rules

Each rule: why it exists, the chain of bugs it prevents, how to spot the root mistake, and when it does not apply.

### 1. A brief is the agent's whole world

**Why.** A delegate starts with nothing but the brief and what it can find. Anthropic's research system found that
"each subagent needs an objective, an output format, guidance on the tools and sources to use, and clear task
boundaries", and that short briefs like "research the semiconductor shortage" led subagents to misread the task
or repeat each other's searches.
**Chain.** A vague brief → the agent picks its own scope → two agents do the same work, a third leaves a gap → the
lead merges overlapping or missing results → the report reads complete and isn't.
**Spot it.** A brief with no stop condition, no output format, no "done means" command, no off-limits files, or a
command that is ambiguous here ("run `npm run check`" with no directory). `lead-orchestration` lists what a brief
contains; check against it.
**When not.** A one-line task to an agent that shares your checkout and context (a fork) needs less. A brief that
over-specifies the method fails the other way: Anthropic's context post warns against "hardcoding complex, brittle
logic in their prompts" as much as against vague guidance.

### 2. Give the code, not your conclusion

**Why.** Models move toward what the prompt suggests. Sharma et al. found that a user suggesting an incorrect
answer "can reduce accuracy by up to 27%", and that feedback on a text is more positive when the user says they
wrote it. In #304 three reviewers given facts that called multiplayer host-authoritative all missed four rollback-client
defects; a steering fact is one of the two explanations the lead could not separate.
**Chain.** A lead writes "I think the bug is in X" → the reviewer confirms X → the fix lands on X → the real fault
stays, now with a green review on record.
**Spot it.** A reviewer or verifier brief that names a suspected cause, says what the builder intended, includes
the builder's reasoning, or lists findings to confirm. Unverified leads go to the judge, not to the reviewers.
**When not.** Builders need the facts and the skills of their area. Judges need the area's facts to size findings
(#304: only reviewers with facts sized the worst bug). The rule is about who decides whether something is wrong.

### 3. Context is a budget, and the body of a skill spends it

**Why.** Anthropic's context-engineering post: "as the number of tokens in the context window increases, the
model's ability to accurately recall information from that context decreases"; good context is "the smallest
possible set of high-signal tokens". Claude Code's skills docs say to keep `SKILL.md` under 500 lines, and after
compaction re-attach only "the first 5,000 tokens" of each invoked skill within a shared 25,000-token budget.
**Chain.** A skill grows by accretion → it loads whole → the agent's working context fills with material for other
tasks → after compaction the tail (often the newest lessons) is dropped → the agent repeats a mistake the skill
recorded.
**Spot it.** A `SKILL.md` over about 500 lines (here `cell-engine` is 3,209), depth that belongs in `references/`,
or a brief that pastes whole files instead of naming paths for the agent to read when needed.
**When not.** A fact the agent cannot find by reading (a measurement, an owner decision, a trap) earns its tokens.
The Claude Code docs: "Only write down what Claude can't find by reading the repo".

### 4. A skill loads only if its description names the moment

**Why.** Agents see only each skill's name and description until they decide to read it: "Claude will use these
when deciding whether to trigger the skill" (Anthropic, Agent Skills). Antigravity works the same way. Claude
Code caps each entry at 1,536 characters and drops descriptions when the listing overflows its budget (1% of the
context window).
**Chain.** A description lists topics but no trigger → nobody loads it → the lesson it holds is relearnt the hard
way → someone writes a second skill for the same thing.
**Spot it.** A description without "Load before <act> <path>"; the key use case not first; an unquoted ` #` or
`: ` in the YAML value (quote it); a check that parses frontmatter differently from the tools that consume it.
**When not.** Even a good description is not a guarantee (#304). For work where the skill must be in play, name it
in the brief; for a rule that must never bend, make it a hook or a check: "If it's a rule that can't bend, turn it
into a hook or a deny rule" (Claude Code docs).

### 5. Completion is not verification

**Why.** "Claude stops when the work looks done. If it has nothing to run that tells it whether the work actually
*is* done, 'looks done' is all it has to go on" (Claude Code docs). Google's Antigravity guide: the most effective
way to get correct changes is "a local verification mechanism (such as unit tests, build commands, or formatting
scripts)". Huang et al. found models "struggle to self-correct their responses without external feedback", while
a code executor with tests "serves as the perfect verifier".
**Chain.** An agent reports done → the lead relays it → the owner finds the fault (six times in 14 days before the
Nov 20 retrospective) → trust in every report drops and process grows to compensate.
**Spot it.** A report with no command and result line, a check that was skipped or not named, a mocked provider
standing in for a model integration, "tests pass" for a suite that does not cover the change (the root `npm run
check` for an engine change), or a picture described rather than opened.
**When not.** Docs-only changes and skills have no runtime; their checks are the docs gate and an independent fact
check. A visual judgement needs eyes, not a test: the full-size frame beside the reference is the check.

### 6. A summary is a claim

**Why.** Every handoff compresses. Subagents return "a condensed, distilled summary" (often 1,000 to 2,000 tokens),
and Anthropic's research system had subagents write to files "to minimize the 'game of telephone'".
Sycophancy work found models "wrongly admit mistakes" when challenged and "mimic errors made by the user"; the
same pressure shapes a report written for a lead who wants it done.
**Chain.** A lane writes "all 22 fixed" → the lead trusts it → one was moved, not fixed → it resurfaces as a new bug
with no history.
**Spot it.** Counts with no list, "verified" with no command, claims about files not checked against `git log`,
`git diff` or the frame. `lead-orchestration`: "A lane's notes drift from the truth."
**When not.** A summary whose every claim carries its own check (a test name, a SHA, a path:line) can be spot-checked
instead of re-done.

### 7. Separate writing from checking, and choose the review shape by what you need

**Why.** "Handing the same task to a subagent doesn't make the answer any better. A fresh reviewer does help,
because it hasn't seen your reasoning" (Claude Code docs). But "a reviewer that's asked to find problems will
always find *something*", so findings need a filter. See [references/reviews-and-evals.md](references/reviews-and-evals.md).
**Shapes.** Breadth over an area: two plain reviewers on different models, then a judge with facts (#304). A change
you cannot fully test or a format others build on: `adversarial-review`. A small, fully tested change: the checks.
**Spot it.** The builder reviewing its own work; reviewers of one model only; a reviewer given the builder's
reasoning; every finding fixed with no judge, which grows needless code.
**When not.** AGENTS.md: "Reviews are a tool, not a gate." Skip review when a numeric check covers every flag.

### 8. Tools and messages are interfaces for agents

**Why.** SWE-agent's interface raised resolution by 64% relative (18.0% against 11.0% on SWE-bench Lite) over a plain shell with the same model; its edit linter, which
discards edits that break syntax, was worth 3 points on SWE-bench Lite, and an empty result says "Your command ran
successfully and did not produce any output". Anthropic: "Poka-yoke your tools."
**Chain.** A tool prints 2,000 lines or nothing → the agent reads all of it or guesses → its context fills or it
misreads silence as success → the next step builds on a wrong state.
**Spot it.** Output with no summary line; silence on success; an error that does not say what to do next; a hook
that guesses option names (`effortOf`); two commands with one name. `developer-experience` holds the error rules.
**When not.** A tool only a person uses interactively can favour humans; most of ours are used by agents first.

### 9. Scale effort and process to the risk

**Why.** Anthropic measured agents at about 4 times the tokens of chat and multi-agent systems at about 15 times,
and found early agents "spawning 50 subagents for simple queries". SWE-agent: "Agents succeed quickly and fail
slowly." AGENTS.md "Pace": the November 4 to 6 sessions produced "about ten lines of evidence for every line of
code".
**Chain.** Process added after each scare → every change pays for the worst one → lanes run long → branches drift
from main → conflicts and stale context produce the next scare.
**Spot it.** A review loop on a docs change; a receipt archive for a routine change; a lane past its time box with no
pivot raised; more delegates than the unit can use (our charter caps a lane lead at 2 at once, for the machine).
**When not.** Anything touching real people's data, privacy or authority gets the full treatment regardless.

### 10. Evaluate early, on small samples, by the end state

**Why.** Anthropic began with "a set of about 20 queries" because early changes have large effects ("from 30% to
80%"), and judged "whether it achieved the correct final state" rather than the path. One LLM judge with a rubric
was "most consistent and aligned with human judgements" in their setup.
**Chain.** No eval until a big one exists → changes to briefs and skills ship blind → a regression shows up as the
owner's complaint weeks later.
**Spot it.** A skill or brief change with no before/after run; a single run reported as a result (#304's pilot margin
was inside the noise between two identical runs); a judge scoring the path, not the outcome.
**When not.** The owner ruled out A/B gates for batch 2 skills (2026-12-01). A probe here informs; it does not block.

### 11. Record what you dispatched

**Why.** Routing improves only from a record: which model, which level, which task, what came back. AGENTS.md asks
for every dispatch in the local dispatch log (`~/.village/dispatch-log.jsonl`, shared outside worktrees so `hygiene.sh`
never deletes it).
**Spot it.** A delegate with no row; rows with `effort: null` for a level that was set; logs written inside ephemeral
worktrees.
**When not.** The hook sees `delegate_task`, `t3_thread_launch`, and native `Agent` calls from Claude Code; Codex and
Antigravity leads do not run `.claude/hooks/`, so append a row by hand or note it in the issue when routing should learn from it.

## What this skill does not cover

Lead operations and the machine: `lead-orchestration`. The review protocol: `adversarial-review`. New vendors and
dependencies: `technology-grounding`. Docs procedure: `documentation-maintenance`, `mintlify-docs`. The check loop,
errors and creator APIs: `developer-experience`. Reproducing a fault: the debugging skill (#360). Running Claude
Code from our own code: `claude-code-headless`, `claude-agent-sdk`.

## Review rubric

This rubric is a floor, not the list of what to look for. In #304, reviewers given material up front (a skill, a
checklist, or only facts) returned fewer findings than those given nothing. Read the brief, skill or hook first; use this afterwards to see what you skipped.

- Does each brief state objective, output format, sources, boundaries, a stop condition and a proving command that
  is unambiguous in this repository?
- Does any reviewer or verifier brief carry a conclusion, a suspected cause or the builder's reasoning?
- Does each skill description lead with when to load it, quote its YAML, and fit the 1,536-character cap?
- Is any `SKILL.md` past about 500 lines without its depth in `references/`?
- Does a "done" claim name the command, the suite and its result, and does that suite cover the change?
- Are counts and "verified" claims backed by a list, a SHA or a path:line?
- Is the review shape proportional to the change, with writer and checker separate?
- Do tools and hooks say what happened when they succeed silently, and what to do when they fail?
- Is the dispatch recorded with model and level?
- Do two rules (AGENTS.md, skills, briefs) contradict each other, or does one cite an issue number from the old
  tracker?
