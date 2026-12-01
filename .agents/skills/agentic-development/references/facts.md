# How agents are run here: facts, read on 2026-12-01

Checked against `main` at `f6c6b401`, issue #304 and this machine. The code wins over this page.

## The rules that govern agents

- `AGENTS.md` holds the rules. "Agents and models" routes work: Claude Opus 5.5 and Gemini 4 Neon are first-class
  defaults (Opus for 3D, look work and ambiguity; Neon for server, systems logic, QA tooling and bugfixing), Fable
  5.2 for the hardest work under its own limit, Sonnet and Codex only for tightly specified tasks. Neon is reached
  only through T3 Code's Antigravity provider (`antigravity`, `gemini-4-neon`, option `thought_level`).
- `.agents/skills/lead-orchestration` holds the leads' operational lessons: taking stock, dispatch, brief contents,
  landing, the machine. This skill holds the reasons behind them; it does not repeat the how-to.
- `.agents/skills/adversarial-review` is the reviewer-plus-critic protocol; AGENTS.md says to run it "when you
  expect it to find something".

## Skills and how they are found

- One source: `.agents/skills/<name>/SKILL.md`, read natively by Codex and Antigravity; Claude Code reads
  `.claude/skills/<name>`, relative links made by `node scripts/skills.mjs link` (#312). 38 skills on this date.
- What decides loading is the frontmatter `description`. `scripts/skills.mjs` parses frontmatter with its own
  reader (`parseFrontmatter`), which does not treat ` #` as a comment. A YAML parser does: an unquoted description
  containing ` #` is cut there. Six skills' descriptions contain ` #` on this date (`claude-code-headless`,
  `facade-evidence`, `fal-model-api`, `lobby-transport`, `master-server`, `seat-transport`), and the session's
  skill listing showed them cut before the issue number. `skills.mjs check` passes them. PyYAML's `safe_load` also rejects four more descriptions outright for an unquoted
  `: ` (`raw-webgpu`, `rust-wasm-core`, `sf-sky`, `site-craft`); Claude Code's listing still shows those whole, so
  its parser is more lenient there, but other tools may not be.
- `node scripts/skills.mjs for <path>...` lists the skills bound to a path in `guide/bindings.json`. This is how a
  builder's brief gets its skills (`lead-orchestration`, "Dispatching").
- Skill sizes vary from 20 lines (`documentation-maintenance`) to 3,209 lines (`cell-engine`). A skill's body
  enters the context whole when it loads.

## What #304 measured (single runs: observations, not rules)

- **Reviewers given material found less.** On `sports.rs` and `sports-court.ts`, reviewers given nothing returned 14
  and 13 findings; reviewers given the full skill, its checklist, or only its facts returned 8 to 10 (one run per
  arm). Only those given facts sized the
  worst bug right.
- **A handed fact may have steered them.** The facts called multiplayer host-authoritative; all three reviewers given
  them missed four rollback-client defects the no-skill runs found. The lead could not tell this apart from "any
  material read up front narrows a review".
- **A skill did not load itself (one run).** A fresh Opus agent, asked about braking grip in `living.rs` with every skill
  linked, did not load `vehicle-dynamics`. It ran three greps and answered in about 20 seconds.
- **The sweep design that came out of it:** two reviewers per area with no skill loaded (one Opus, one Neon), then a
  judge given the area's facts. Round 1: 136 findings in five areas, 108 defects, 76 wrong in play today; judges
  ruled none of 136 wrong; the lead checked the 14 most severe, all real, one misfiled. So the reviewers were
  accurate and the judges sorted loosely.
- **Adversarial review found real faults every round** it ran on #336 (3 rounds), #331 (2) and #341 (the critic
  caught a regression the reviewer missed).

## Dispatch and its record

- `.claude/hooks/dispatch-log.mjs`, a PostToolUse hook in `.claude/settings.json`, appends one row per
  `delegate_task` or `t3_thread_launch` to `.agents/dispatch-log.jsonl` in the project directory (`gitignore`d).
- It is per checkout. On knz-omarchy at 19:35 UTC on this date the rows were spread over nine worktrees' logs (73
  rows), and nothing gathers them.
- It reads effort with `effortOf`, which looks for an option id matching `/effort/i`. Neon's option is
  `thought_level`, so every Neon row records `effort: null` (48 of 48 at 19:35 UTC, including this lane's two
  dispatches with `thought_level: high`).

## Verification as practised

- AGENTS.md: "A change lands when the lead has run the changed flow and `npm run check` for what it touches, and
  says which. A mocked provider proves orchestration only, never a model integration."
- The root `npm run check` covers the docs gate and the paused `home/`, `host/` and `street/`; the engine's checks
  are `npm --prefix engine run check` (see `developer-experience`'s facts). A brief that says "run `npm run check`"
  without a directory leaves the choice to the agent.
- The `voxelwright-game` MCP tools worked for the lead and failed for some delegates (#304 handoff, 2026-12-01).
- Known flakes under GPU contention: `shared`, `falls`, `living`, `water`; they pass alone (#304 handoff).

## Issue numbers point into two histories

Commits before the move use `[534]`-style numbers from an earlier tracker; this repository's issues start again at
#1. Some skill text cites the old numbers with a `#`: `lead-orchestration` cites #465 and #450, which don't exist
here, and `cell-engine` and `rust-wasm-core` cite "#140" for the engine, which here is "Touch driving control
schemes". An agent that follows such a reference reads the wrong issue or none.
