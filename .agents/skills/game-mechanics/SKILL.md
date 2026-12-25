---
name: game-mechanics
description: "Mechanic state machines, interruptions, material interactions, and tuning. Load before editing engine/rules/, stunts, combat, or tools."
---

# Game mechanics

Discipline skill for specifying, bounding, integrating, tuning, and testing gameplay mechanics across `engine/rules/`, stunts, combat, and tools. Related skills own high-level loops/feel (`game-design`), vehicle handling (`vehicle-dynamics`), rigid bodies/support (`rigid-bodies`), stepping/clocks (`simulation-numerics`), and play HUD (`game-hud`).

Depth and opened primary sources live in [sources.md](sources.md) and `references/` (read only what the task needs):
- [references/facts.md](references/facts.md): rules API, timing, material table, page mechanics, authority, interaction matrix, and non-game-modes. **Read first.**
- [references/interactions.md](references/interactions.md): systemic interaction matrix, sampled detection, event order, state cleanup, gates.
- [references/spec-tune-test.md](references/spec-tune-test.md): PR-sized mechanic spec, tuning principles, broken vs badly tuned, automated checks.

Non-negotiables: units (`1 cell = 10 cm`, `G = 98 cells/s²`, `STEP = 1/120 s`, `cells/s × 0.36 = km/h`), arithmetic bounds, and server authority for shared outcomes.

## Ground truth

- **Two homes for mechanics:**
  - *World process (`engine/world.mjs`, `engine/rules/*.mjs`):* shared authoritative core; rules emit wants validated field-by-field by `obey` (`refused` on failure), bounded by `TUNE`, `CAN`, `SPEED`, `PUSH_MOST`, `BLAST_MOST`, `STRIKES`, `RULES_MOST` (`things.mjs`, `blows.mjs`, `hands.mjs`, `bodies.mjs`, `run.mjs`).
  - *Page-local:* stunts, DoorSmash delivery, solo combat tools, and Easter eggs run locally (`engine/page/link.ts` forwards `blast`, `ignite`, `ball`, `edit`; weapons forward via `far.shots`).
- **Clocks & gates:** Rules hear `tick` at 2 Hz (`dt <= 2 s`, scaled by `world.clock`); `world.mjs` runs its own 100 ms loop (`simNow()`). Page frame `dt <= 0.1 s` (paused/map freezes gameplay except `watchers`). Always check gates (`far`, `paused`, `resetInProgress`, `LOCAL`) before judging reachability.
- **Material table (`engine/core/src/kinds.rs`):** Single owner of `weighs`, `breaks_at`, `burns`, `bears`, `spans`, `carries`, `gives`, `crumbles`, `leans`, and flag bits (`RUBBLE`, `CHARGED`, `FINE`, `POLISHED`).
- **Not game modes:** `modes.ts` (sky), `runs.ts` (decoder), `scenarios.ts` (QA presets).

## Rules

1. **Spec before numbers (in the header comment or PR).** Name verbs, states and every exit path, numbers with units/reasons, interruptions, authority, system meetings, and invariants. Never leave a state reachable with no explicit exit or only a timer hack.
2. **Handle every interruption explicitly:** pause, hidden tab, reload, vehicle exit, reset/teleport, frame spike, same-frame double events, shared world (`far`), and rule removal. Advance gameplay timers on `frame` `dt` or `simNow()`, never wall-clock `performance.now()`/`Date.now()` that ticks through pause.
3. **One authority, decided once.** Anything visible to other players or rules is decided by `engine/world.mjs` (clients propose). Flag page-computed outcomes sent as facts or un-gated shared edits under `far`.
4. **Drive behaviour from material properties, never raw IDs.** Query `kinds.rs` (`burns`, `breaks_at`, `gives`, etc.) rather than testing magic numbers (`kind & 15 === n`) or duplicating private material arrays. Where a specific material check is truly cosmetic (e.g. sound choice), use named constants (`WATER`, `GLASS`), never bare digits.
5. **Account for every system interaction pair.** For any new verb/tool, specify how it meets `blast`, `burn`, `held`, `built`, and `far` (handled, refused, or impossible by design) and update [references/facts.md](references/facts.md#interaction-matrix).
6. **Prove sampling detection bounds mathematically.** Compute `max_speed × sample_interval` vs target radius (`world.line` uses swept segment tests; point-in-radius checks at 100 ms / `400 cells/s` miss anything `< 20 cells`). Never track ring-buffered events by raw array length (track references like `lastIndexOf`).
7. **Define execution order and make duplicate events harmless.** State frame/step ordering and whether same-frame events merge, queue, or debounce (e.g. `blows.mjs` `AGAIN = 400 ms`). Avoid double-applying one event across two handlers.
8. **Every piece of state cleans up when its owner ends.** Hook rule removal (`drop` -> `.dropped`), player disconnect, core swap, world reset, vehicle exit, and reload so buffs/holds/timers never outlive their owner.
9. **Surface failures; never silently drop them.** Refused wants, failed placements, and dropped asks must report why to the caller (`obey` / `refused`), never bare `if (why) return`.
10. **Every constant has a unit, reason, bound, and single owner.** Avoid bare magic literals, duplicate `G = 98` copies, or unlabelled `10`/`3.6` conversion factors (`simulation-numerics` Rule 12).
11. **One clock per mechanic.** Never mix `simNow()` / `frame dt` with `Date.now()` inside the same mechanic (reserve wall clock strictly for network/rule-execution timeouts like `CALL_MOST`).
12. **Tune flow before raw strength; change one knob at a time.** Constrain misuse of a tool outside its role rather than nerfing core power, and change one variable per playtest iteration.
13. **Use telemetry to find problems, not to declare fixes fun.** Means hide tail failures; verify play feel directly rather than relying on averages alone.
14. **Separate broken from badly tuned.** Broken violates a spec/invariant (guarded by an automated fail-before/pass-after test); badly tuned meets the spec but feels wrong (guided by playtest notes and targets). Never paper over a state bug by tweaking tuning numbers.
15. **Test mechanics as invariant scenarios.** Exercise real world/rule processes (`engine/test/whole.mjs` for every new want), assert invariants across interruptions, and keep feel judgment for live playtests (`game-design`).

## Review rubric

Load [references/facts.md](references/facts.md) and read the full mechanic and its callers first, then check:
1. **Gates & authority (Rules 2–3):** behavior under `far`, `paused`, `resetInProgress`, `LOCAL`; single authoritative owner.
2. **State machine & cleanup (Rules 1, 7–9):** every state has a clean exit, deterministic order, owner-end cleanup, and visible failure reporting.
3. **Interactions & bounds (Rules 4–6):** property-driven material logic, interaction matrix coverage, and `speed × interval` sampling bounds.
4. **Numbers, clocks & checks (Rules 10–15):** explicit units/owners, single clock per mechanic, bug vs tuning separation, and fail-before/pass-after scenario tests.

Report each finding with `file:symbol`, class (`bug`, `chain risk`, `tuning`, `design choice`), rule number, evidence, player effect, smallest fix, and confidence. Keep Easter eggs intact; route core physics/vehicle issues to their owning skills.
