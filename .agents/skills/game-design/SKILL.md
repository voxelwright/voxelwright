---
name: game-design
description: "Systemic world design, verbs, loops, pacing, multiplayer social play, and creation by talking. Load before designing modes, tools, or rules."
---

# Game design

Discipline skill for systemic world design, verbs, loops, game feel, pacing, social play, and creation by talking in Voxelwright — one systemic, multiplayer 3D voxel world (real San Francisco in 10 cm cells) that people shape by talking, where their own agents live as characters.

Neighbours:
- Mechanic state machines, interaction matrices, tuning, and engine facts (`facts.md`) -> `game-mechanics`
- Vehicle handling -> `vehicle-dynamics`; live play HUD -> `game-hud`; player UX/menus -> `game-ux`; audio -> `game-sound`

Depth and opened primary sources live in [sources.md](sources.md) and `references/` (read only what the task needs):
- [references/systemic.md](references/systemic.md): systemic vs special-case design, multiplicative chemistry, emergence.
- [references/loops-pacing.md](references/loops-pacing.md): nested loops, skill atoms, value chains, director pacing, economies.
- [references/feel.md](references/feel.md): latency budgets, forgiveness windows, layered juice.
- [references/social-creation.md](references/social-creation.md): player types, griefing bounds, creation by talking, remix lineage, agent characters.

Non-negotiables: units (`1 cell = 10 cm`, `G = 98 cells/s²`, `STEP = 1/120 s`) and end-to-end input latency arithmetic.

## Ground truth

Full API limits and tables live in `game-mechanics` ([facts.md](../game-mechanics/references/facts.md)). Design-level pillars:
- **Systemic material table (`engine/core/src/kinds.rs`):** Every material declares properties (`weighs`, `breaks_at`, `burns`, `bears`, `leans`, `gives`, `crumbles`, `spans`, `carries`) read across physics, fire, blasts, and support. Changing a cell's material changes every system's response at once (`engine/page/spells.ts`, `world.matter`).
- **Domain-agnostic engine (`engine/rules/hands.mjs`, `bodies.mjs`):** Core and rules know no hard-coded game genres — actions, movement traits, and wants are data validated by `obey` in `engine/world.mjs` (refused wants return `refused`).
- **Timing & authority:** Rules receive `tick` at 2 Hz while human players are present (`CALL_MOST = 1000 ms`, `engine/rules/run.mjs`), while the engine owns fast control loops (`world.drive`, `crossed`, unwedging in `engine/rules/things.mjs`). In multiplayer, `engine/world.mjs` runs the authoritative core (`engine/page/link.ts` forwards `blast`, `ignite`, `ball`, `edit`; offers/holds use `far.act`/`far.ask`; weapons use `far.shots` -> `rules/shots.mjs` & `rules/hits.mjs`).
- **Multiplayer safety (`engine/door.mjs` `LIMITS`, `engine/serve/blast-reach.mjs`):** Strangers have per-minute creation, object, cell, and range quotas; only admins install rules; strangers cannot edit or blast another maker's builds.
- **Creation by talking & pacing:** `engine/make/maker.mjs` / `library.mjs` / `best.mjs` turn wishes into edits; `engine/make/rules.mjs` (`FIRST`) asks for one complete loop with an exit; unsupported capabilities log to `~/.village/engine/cannot.jsonl` and `POST /world/gap`. `GET /world/` (`GUIDE` + plugin `guide.txt`) is the API models see. `engine/make/director.mjs` (`WISH`) paces calm -> build -> peak -> rest when `director: true` is active.

## Rules

1. **Add properties and verbs every system reads, never one-off special cases.** Systemic interactions multiply across every material and tool; special cases stall emergence and breed forgotten pairs. Never branch on raw material IDs outside `kinds.rs` (one-shot Easter eggs excepted).
2. **Behave consistently by type across modes.** Identical verbs should behave predictably everywhere so players learn the world rather than mode-specific quirks; if solo and shared play differ, communicate it clearly.
3. **Close every verb into a loop.** A verb whose outcome nothing reads is a brief toy (acceptable only at the initial toy prototype stage); close action -> system -> feedback -> updated model in the world or in a rule, with meaningful value chains.
4. **Nest loops across time scales and vary context.** Pair 3 s moment-to-moment actions inside 30 s encounters and 3 min arcs; leverage SF's neighborhoods, time of day, and weather so repetition stays fresh.
5. **Land immediate feedback inside the frame budget; let authority follow.** Keep response within 50–67 ms at 60 fps (`200 ms` is noticeably dead — West). Never wait on a 500 ms rule tick or network round trip to show a press state or play a local cue.
6. **Grant explicit, reasoned forgiveness windows.** Widen input/positioning grace windows (coyote time, input buffers, unwedging) in the player's favor with explicit units and reasons, except in head-to-head contests where the server arbitrates fairly.
7. **Scale juice with consequence, keep layers switchable, never replace clarity.** Gate heavy effects (`?grass=0`, `?avbd=0`, `?billows=0`) and reserve big hits for big actions; gameplay readability must hold with juice off.
8. **Design from player situations and interesting choices (Fullerton, Meier).** Define the situation you want the player in before listing features; avoid dominant always-pick or meaningless random choices, and acknowledge every decision.
9. **Pace by frequency, not raw difficulty amplitude.** Cycle calm -> build -> brief peak (3–5 s) -> fade -> rest (30–45 s) in the director rather than escalating health/damage endlessly.
10. **Pair every faucet with a drain and cap every pile.** Bound spawned objects, cells, and currencies (`door.mjs` `LIMITS`, shop sinks) so worlds do not fill with junk or meaningless inflation (personal records excepted).
11. **Shared outcomes belong to the server; pages own only local feel.** Never trust the client for shared scores, damage, or win states (`engine/world.mjs` decides for everyone).
12. **Make griefing bounded and boring.** Protect other players' builds and quotas (`blast-reach.mjs`, `LIMITS`, passive mode) so destructive verbs never empty a shared world of builders.
13. **Playable first, kit second; preserve remix lineage.** Ship a playable example for every new tool, want, or plugin, and preserve creator attribution (`by`) on remixed creations.
14. **Treat `GET /world/` as the model API surface and `cannot.jsonl` as its backlog.** Every new want or event must be documented in `GUIDE` and covered by `engine/test/whole.mjs` (`HEARS`/`DOES`).
15. **Agent characters have memory, hard budgets, and zero authority.** Rate-limit agent calls (`director.mjs` 12/min pattern) and treat model output strictly as untrusted data, never executable authority.

## Review rubric

Read the full design or diff first, then audit:
1. **Situation & choices (Rule 8):** what player situation does this serve, and are the choices meaningful?
2. **Systemic consistency (Rules 1–2):** do all systems read the new property/verb, with no raw material IDs or unexplained solo/shared splits?
3. **Loops, feel & pacing (Rules 3–7, 9–10):** which loops close at 3 s / 30 s / 3 min? What is total input-to-feedback latency? Are faucets capped and pacing varied by frequency?
4. **Shared play & creation (Rules 11–15):** who is authoritative, how is griefing bounded, is there a playable example + `GUIDE` line + test, and are agent budgets enforced?

Report each finding with `file:symbol`, class (`bug`, `chain risk`, `design choice`), rule number, evidence, player effect, smallest fix, and confidence.
