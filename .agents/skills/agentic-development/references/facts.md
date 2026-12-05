# How agents are run here: facts, read on 2026-12-01

Checked against `main` at `f6c6b401`, issue #304 and this machine. The code wins over this page.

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

## Verification observations

- The `voxelwright-game` MCP tools worked for the lead and failed for some delegates (#304 handoff, 2026-12-01).
- Known flakes under GPU contention: `shared`, `falls`, `living`, `water`; they pass alone (#304 handoff).

## Issue numbers point into two histories

Commits before the move use `[534]`-style numbers from an earlier tracker; this repository's issues start again at
#1. Some skill text cites the old numbers with a `#`: `lead-orchestration` cites #465 and #450, which don't exist
here, and `cell-engine` and `rust-wasm-core` cite "#140" for the engine, which here is "Touch driving control
schemes". An agent that follows such a reference reads the wrong issue or none.
