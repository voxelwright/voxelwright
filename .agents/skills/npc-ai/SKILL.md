---
name: npc-ai
description: "Pedestrians, traffic, ORCA avoidance, city nav tiles, perception, state trees, and AI LOD. Load before editing street traffic, walkers, or nav."
---

# NPC AI

Discipline skill for pedestrians, traffic, ORCA avoidance, city navigation tiles, perception, state trees, and AI LOD across `kits/open-world/street/`, `engine/core/src/nav/`, `engine/rules/`, and `engine/mind/`. Related skills own stepping/clocks/`f32` precision (`simulation-numerics`), hot loops/budgets (`performance`), vehicle handling (`vehicle-dynamics`), and ragdolls (`rigid-bodies`).

Depth and opened primary sources live in [sources.md](sources.md) and `references/` (read only what the task needs):
- [references/facts.md](references/facts.md): current engine files and constants. **Read first.**
- [references/movement.md](references/movement.md): steering, ORCA, nav tiles, path search/smoothing, flow fields, crowds.
- [references/traffic.md](references/traffic.md): Intelligent Driver Model (IDM), MOBIL lane changes, junctions, gridlock.
- [references/decisions.md](references/decisions.md): FSMs, behaviour trees, state trees, utility, GOAP, smart objects, perception.
- [references/scale-and-authority.md](references/scale-and-authority.md): AI LOD, budgets, determinism, multiplayer authority.
- [references/language-models.md](references/language-models.md): LLM-backed characters, latency/cost bounds, keeping classical control loops separate.

Non-negotiables: units are **cells (10 cm), seconds, and kilograms**; judge what actually runs (unwired subsystems are not play defects, though overclaiming comments are). Use plain words (`cops`, `police`, `units`, `cruisers`) — `"Hawk"` is strictly the car model name.

## Ground truth

- **Units:** `1 m = 10 cells`; walking `1.1–1.5 m/s` = `11–15 cells/s` (`residents.ts`, `sf-walks.mjs`). Traffic (`kits/open-world/street/`): `GATHER = 18 cells/s²`, `BRAKE = 30 cells/s²`, `followGapCells = 18–38`; MOBIL `b_safe = 40 cells/s²`. Nav (`engine/core/src/nav/heightfield.rs`): `NAV_STEP = 4`, `PED_RVO_RADIUS = 3.05`, `AGENT_TALL = 18` (1.8 m). SF sits near `x ≈ 516k, z ≈ 664k` (`f32` `ULP = 0.0625 cells`).
- **What runs where (`far` in `games/voxels-world/places/sf/main/physics-bridge.ts`):**
  | Piece | Solo SF page | Shared world (`engine/world.mjs`) |
  |---|---|---|
  | Traffic, robotaxis, SF walkers, panic (`kits/open-world/street/`) | Yes | Off |
  | Procedural town walkers (`residents.ts`) | Outside SF | Outside SF (same rule on server & pages) |
  | Rule actors: path, A*, ORCA (`about.mjs`), rule vehicles (`rules/things.mjs`), sight (`rules/sight.mjs`) | No | Yes (10 Hz actors) |
  | Living city (`rules/living-city.mjs`, `statetree.mjs`, `stimulus.mjs`, `memory.mjs`, `dispatch.mjs`, `barks.mjs`) | No (`social.ts` inline barks) | Lazy-built observer |
  | Model replies (`engine/mind/think.mjs`) | No | Requested by rules, executed off-tick by helper |
  | `perception.rs`, `eqs.rs`, `about.mjs` `setThreats`/`fleeVector` | Tests only | Tests only |
- **Three walker stacks (name which before judging):** (1) SF walkers: deterministic place/time rule (`engine/sf-walks.mjs`) + ORCA + panic flow field in rings 1–2 (no path search); (2) Town walkers: place/time rule + analytic sidestep; (3) Rule actors: `nav_find_path`/JS A* + ORCA.
- **Clocks:** Page AI steps on frame `dt` (`<= 0.1 s`), plus `performance.now()` for some street timers and `folkClock` for synced signals/walkers. `world.mjs` steps actors every 100 ms; `living-city.mjs`/`sight.mjs` take ms while `memory.mjs`/`dispatch.mjs`/`barks.mjs` take seconds — guard every ms/s boundary.

## Rules

1. **Trace live callers before tuning.** Verify whether a module runs in solo SF (`main/street-kept.ts`, `kits/open-world/street/`), shared world (`world.mjs`, `about.mjs`), or tests only (`perception.rs`, `eqs.rs`). Keep comments honest about what is wired.
2. **Keep choose, steer, and move separated.** Decisions pick goals/intents; steering outputs preferred velocity; locomotion enforces kinematic/physical limits. Never let decisions write `at` directly or hide high-level decisions inside ORCA.
3. **One clock per simulation; mind ms vs s.** Never mix pausable/scaled sim `dt` with wall-clock `Date.now()`/`performance.now()` in the same timer (pauses/slow-mo will expire timers invisibly), and convert explicitly at every ms/s boundary.
4. **Rule-driven crowds must rejoin their rule.** Ambient walkers computed from place + time (`chance`, `Math.imul`) stay aligned across clients only if any temporary local state (ORCA/panic/shelter) has a deterministic return path (e.g. `1.7×` catch-up).
5. **In multiplayer, one server decides.** State-synced shared worlds require `world.mjs` as sole gameplay authority; never let page-only simulations (`kits/open-world/street/` when `far` is set) hit, block, or witness players.
6. **Cap steering velocity and damp arrival.** Truncate steering force/speed, ramp speed down inside arrival radius (`<= dist / dt`), and keep stateful wander rather than per-frame random jitter.
7. **Tell ORCA who does not reciprocate.** Standard reciprocal avoidance breaks on players, cars, and scripted actors (entering them as static obstacles/walls or `CROWD_FLAG_IGNORE_WORLD`); pair ORCA with stuck detection and an underlying route/flow field.
8. **Simulate crowds in local coordinates, not SF world `f32`.** At `z ≈ 664k`, `1 ULP = 0.0625 cells` quantizes slow walking at 120 Hz; pass origin-relative coordinates into Wasm crowd/nav/flow calls (`simulation-numerics`).
9. **Treat paths as volatile and budget every search.** Player edits invalidate nav tiles (`nav_mark_dirty`, `nav_rebake_budget`); re-check paths against dirty tiles, cap expansions (`MAX_FINE_EXPANSIONS = 16_384`, `MAX_PORTAL_EXPANSIONS = 4_096`, per-tick search cap 12), and handle search exhaustion gracefully instead of walking straight into craters.
10. **Match nav grid resolution to agent clearance.** `NAV_STEP = 4` cells vs `PED_RVO_RADIUS = 3.05` does not erode narrow gaps — check actual passage width before claiming wall clearance (`AGENT_TALL = 18` checks vertical headroom).
11. **Keep the IDM car-following law clean.** `a·[1 - (v/v0)^4 - (s*/s)^2]` with `s* = s0 + vT + vΔv / (2√(ab))` is stable for `dt < 0.5 s` and only requires clamping `v >= 0` with bumper-to-bumper gaps (stop lines as zero-length obstacles). Avoid stacking ad-hoc post-IDM clamps that mask bad gap/lead math.
12. **Gate lane changes on follower safety (MOBIL).** Only change lanes when the new follower's required deceleration stays within `b_safe` (`40 cells/s²`) and net gain exceeds a hysteresis threshold (`isLaneClear` box gaps + TTC).
13. **Gridlock recovery must be invisible or diegetic.** Never teleport or vanish stuck vehicles in full camera view — gate recycles (`stuck > 9.5/11.5/42 s`) on off-screen/distance checks (deliberate robotaxi freezes excepted).
14. **Use hysteresis on decisions and perception.** Hold current utility/state-tree choices via inertia (`scoreAction` `+0.12`) and distinct enter/exit thresholds (`rainThreshold` vs `rainClear`; separate sight-gain and sight-loss radii) to stop per-tick thrashing.
15. **Release every smart-object claim on every exit.** Every `claim` needs a TTL lease (`30_000 ms`) and explicit `release` on completion, interrupt, despawn, and error.
16. **Budget perception rays and avoid omniscience.** Cap per-tick active perception queries and distance rings (`sight.mjs` 400 / 1200 cells), fill awareness over time rather than instant wall-hack reactions, and never read player position without a sight/stimulus path.
17. **Enforce AI LOD caps and preserve state across ring transitions.** Ring caps (`RING1/2/3_RADIUS` 350/1100/3000 cells; `DEFAULT_RING_CAPS` 48/96/240) keep frame cost bounded; promoting/demoting an agent between rings must carry over its active intent rather than resetting it.
18. **Keep language models strictly out of the frame loop.** Model replies take seconds (`2.6–15 s` cloud). Answer immediately with deterministic barks, invoke `engine/mind/think.mjs` asynchronously on events/escalations with hard timeouts (`20 s`, `THOUGHT_MOST`/`TOGETHER_MOST`), and coerce outputs strictly to allowlisted intents (`BEHAVIOR_NOTES`) — never raw positions, IDs, or permissions.

## Review rubric

Read the full update path first, then check:
1. **Execution context:** solo SF, shared world, both, or tests only (Rule 1).
2. **Units, clocks, precision:** cells/s/kg, sim vs wall vs `folkClock`, ms vs s boundaries, local `Origin` coordinates (Rules 3, 8).
3. **Layers, movement & traffic:** choose/steer/move separation, authority, ORCA non-reciprocators, nav budgets/invalidation, IDM/MOBIL guards, off-screen gridlock recovery (Rules 2, 4–7, 9–13).
4. **Decisions, LOD & minds:** hysteresis, claim/release leaks, perception ray budgets, ring state continuity, async/allowlisted model replies (Rules 14–18). Defer hot-loop allocs/Wasm boundary checks to `performance`.

Report each finding with `file:symbol`, execution context, class (`bug`, `chain risk`, `design choice`), rule number, evidence, player effect, smallest fix, and confidence.
