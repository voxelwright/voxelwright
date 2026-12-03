---
name: game-mechanics
description: How one mechanic is specified, tuned and tested in Voxelwright (verbs, states, interruption paths, who is authoritative; the matrix of how systems meet, by the material table; edge cases between systems, sampled detection, event order, state that outlives its owner; numbers with units and reasons; strength and flow knobs; telling a broken mechanic from a badly tuned one; which checks cover which mechanic), with our facts and a review rubric. Load before writing, tuning or reviewing gameplay code in engine/rules/ (blows, things, hands, holding, built, bodies, sight), the wants in engine/world.mjs, engine/plugins/*/world.mjs, or the page's gameplay files (engine/page/stunts.ts, delivery*.ts, combat-tools.ts, sports-court.ts, spells.ts, wand.ts, cleave.ts, build-tools.ts, eggs*.ts, and their wiring in main.ts and link.ts).
---

# Game mechanics

Version 1, 2026-12-01 (#361). A discipline skill: how a mechanic is written down, how it meets the others, how its
numbers are chosen and how it is checked. What to build and why (verbs worth having, loops, feel, pacing, social
play, creation by talking) is `game-design`. Car handling is `vehicle-dynamics`; bodies, contacts, breaking and
support are `rigid-bodies`; clocks, steps and floats are `simulation-numerics`; the rule sandbox is
`quickjs-sandbox`; controls over the picture are `game-hud`. Fire, carving, stepping, contacts, the laser and car
handling are the core lead's code (#307, #333, #353 to #356): this skill says where they meet other systems and
prescribes nothing inside them.

Every quote and outside number comes from a source opened and listed in [sources.md](sources.md); every fact about
us names a file and a symbol. Depth lives in `references/`; read the file the task needs:

- [references/facts.md](references/facts.md): our facts. The rules API, timing, the material table, page
  mechanics, authority, the interaction matrix, and what is not a game mode. Owned here; `game-design` links to it.
- [references/interactions.md](references/interactions.md): the chemistry lens, how to build the matrix for a
  change, sampled detection, event order, state that outlives its owner, gates.
- [references/spec-tune-test.md](references/spec-tune-test.md): a spec small enough for a pull request, numbers
  that need a reason, tuning, broken against badly tuned, and which checks exist.

## Not a rulebook

The classics (Nintendo's chemistry, Harvey Smith's systemic design, Griesemer's knobs) were written for games a
designer finishes and tunes. Voxelwright is a world people make by talking, where their models write the rules and
nobody can hand-tune each one; most of its game logic is a rule's, checked by the world process, not ours. So
each rule below says when it does not apply to us. To challenge a rule, show the case in our code where it is wrong
and change this file in a pull request. What does not bend: units and arithmetic (a speed times an interval is a
distance; cells are 10 cm), and the fact that a page cannot be trusted to decide for others.

## Our ground truth

- **Units.** 1 cell = 10 cm; `G = 98` cells/s²; the core steps at 1/120 s; cells/s × 0.36 = km/h. San Francisco
  lies around x 516 000 and z 664 000 cells.
- **Two homes for mechanics.** *The world's*: `engine/world.mjs` runs one core everyone sees; rules ask it for
  things through wants that `obey` checks field by field (`engine/rules/*.mjs`), and refused wants are told back
  (`refused`). *The page's*: stunts, delivery, combat tools, tennis, the Cleave and the eggs run in one page and no
  one else sees them. Between them, `link.ts` forwards only `blast`, `ignite`, `ball` and `edit`
  ([Authority](references/facts.md#authority)).
- **Clocks.** Rules hear `tick` twice a second, `dt` at most 2 s, scaled by `world.clock`; the world's own loop runs
  every 100 ms with `Date.now()`; `simNow()` is the world clock. The page's `dt` is at most 0.1 s; while paused or
  in the map nothing but `watchers` runs ([Timing](references/facts.md#timing)).
- **The material table is our chemistry.** `engine/core/src/kinds.rs`: per material `weighs`, `breaks_at`, `burns`,
  `bears`, `spans`, `carries`, `gives`, `crumbles`, `leans`; bits `RUBBLE`, `CHARGED`, `FINE`, `POLISHED`. Fire,
  blasts, support and bodies all read it ([table](references/facts.md#the-material-table)).
- **Bounds are the balance.** Every verb a rule has is bounded: `TUNE`, `CAN`, `SPEED`, `PUSH_MOST`, `BLAST_MOST`,
  rates a second, `STRIKES`, `RULES_MOST` ([rules API](references/facts.md#the-rules-api)).
- **Gates.** Much page code returns when `far` (a shared world), when `paused`, while `resetInProgress`, when
  `FINE !== 1`, or without `LOCAL`; street life exists only `LOCAL?.street && lively && !far`. Find the gate before
  judging reach.
- **What is not a game mode:** `modes.ts` (sky), `runs.ts` (decoder), `scenarios.ts` (QA presets)
  ([list](references/facts.md#not-game-modes)).

## Rules

1. **Write the spec before the numbers, in the pull request.** Verbs, states with how each is left, numbers with
   units and reasons, interruptions, authority, meetings, invariants ([template](references/spec-tune-test.md)).
   *Why:* a mechanic without a written spec cannot be called broken, only disliked, and every report turns into
   tuning. *Chain:* no exit from a state → a stuck HUD or a combo that never banks → a timer added to force it out
   → a second path that skips the cleanup. *Spot:* a `phase` or `status` union whose members are not all left in
   the code; a state left only by a timer. *Does not apply:* a one-line toy; but its authority and gates still need
   saying. No design document: the spec is the header comment or the PR text (AGENTS.md, "Pace").

2. **Name the interruptions and handle each: pause, hidden tab, reload, leaving the car, reset or teleport, a frame
   spike, two events in one frame, a shared world, the rule taken out.** *Why:* these are the states players reach
   that a happy-path test never does. *Chain:* a deadline in `performance.now()` keeps running through pause, a
   penalty fires on return, a "grace" is added for the pause, and the grace is then exploited (delivery's offers and
   deadlines now advance on `frame` `dt` rather than `performance.now()`). *Spot:* `performance.now()` or
   `Date.now()` stored in mechanic state; a mechanic not in the `resetting` hooks; no line for `far`. *Does not
   apply:* a page-local effect that is meant to run through pause, if it says so (the eggs run via `page.watch`).

3. **Decide who is authoritative, once, and route through it.** Anything another person must see, or a rule must
   hear, is decided by the world process; the page proposes. Koster: "Never trust the client." Spawn routes even
   `Math.random` and `Date.now` through "ctx.random() and ctx.now(), seeded and shared, so every machine draws the
   same level". *Chain:* a page decides an outcome alone → others see a different world → a sync patch per
   mechanic → patches disagree. Today the rocket's `fight` returns under `far` while its `strike` reaches
   everyone. *Spot:* an outcome computed on the page and then sent as a fact; an ask `link.ts` will drop; a
   mechanic with no `far` gate that changes shared cells. *Does not apply:* page-local toys (stunts, delivery,
   eggs) that change nothing shared and say so.

4. **Behaviour comes from properties, not from ids.** A mechanic that meets materials reads `kinds.rs`
   (`burns`, `breaks_at`, `gives`) or adds a property there; it does not test `kind & 15 === n`. Smith: "Design
   object behaviors by type, rather than by instance." Nintendo's chemistry: "elements can change the state of
   materials" by rule, not by pair. *Chain:* a branch on one id → the next material is missed → a second branch →
   a list that drifts from the table. Today `rayHit` in `main.ts` sets `hard` for id 5 (water) while its comment in
   `combat-tools.ts` says "Steel, stone or glass". *Spot:* raw material ids or a private `MATERIALS` array in a
   mechanic. *Does not apply:* a cosmetic choice (which sound to play) where the table has no property; still use
   the named constant (`WATER`, `GLASS`), not the digit.

5. **Every pair of systems that can meet has a row: handled, refused, or not meeting by design.** Build the rows
   for your change ([how](references/interactions.md#building-the-matrix-for-a-change)) and add them to the
   [matrix](references/facts.md#interaction-matrix). Koster quotes J. C. Lawrence: "If you do it one place, you have
   to do it everywhere." *Chain:* a new verb meets fire, blasts and holding nobody thought of → a player finds it →
   a special case → the next verb misses it again. *Spot:* a new want or tool whose files never mention `blast`,
   `burn`, `held`, `built` or `far`. *Does not apply:* pairs that cannot co-occur, if the reason is written (tennis
   is off unless `FINE === 1`).

6. **Detection by sampling needs a computed bound: highest speed × time between looks against the smallest thing to
   notice.** *Why:* what starts and ends between two looks is never seen. Ours: `world.line` places are tested at
   each 100 ms step's two ends, and a rule may set `top` to 400 cells/s, so a place of `within` (a radius) under 20
   cells can be driven through unseen, at least; lines use a segment test. *Chain:* a missed checkpoint → the place widened → laps counted twice
   at low speed. *Spot:* a test of "inside now and not before" without a swept segment; a list read by remembered
   length while its producer drops from the front (`delivery.ts` and `stunts.ts` track the last `Struck` reference
   with `lastIndexOf`). *Does not apply:* when
   the bound shows the miss cannot happen; write the numbers beside the test.

7. **Order is defined, and doing a thing twice is harmless.** Say which system runs first in a frame or step, and
   whether two events in one frame merge, queue or refuse. *Why:* the same inputs must give the same outcome
   whatever order the loop met them in. *Chain:* a double-count (two hits in one frame) → a cap → the cap eats a
   real second hit. `heed` in `blows.mjs` strikes a person once per thing and the same pair again only after
   `AGAIN = 400` ms. *Spot:* an effect applied in two handlers of one event; the same edit written twice (today
   `change` in `main.ts` reaches the page core through `staff.changed` and `tellCore`; its cost is not measured).
   *Does not apply:* effects that are idempotent by construction, if a test shows it.

8. **State has an owner, and every way the owner ends takes it away.** Owners end by: rule taken out, person leaves,
   core swapped, world restarted, Reset world, leaving the car, reload ([table](references/interactions.md#state-that-outlives-its-owner)).
   *Chain:* a power-up outlives its rule → the next rule sees a fast car it did not make → it adds a reset → two
   resets fight. `drop` in `world.mjs` calls `.dropped` on each module; `blows.mjs` has none, so a `world.down` set by
   a rule runs its time after the rule is gone. *Spot:* a `Map` keyed by a person, thing or rule with no delete in
   the matching end path. *Does not apply:* state meant to persist (records in `localStorage`, builds kept with the
   world), when the spec says so.

9. **A failure is told, never silent and never turned into success.** A refused want, a put with no room, an ask
   dropped on the way: the asker hears why. `obey` does this for wants. *Chain:* a silent drop → the asker retries
   → duplicates once it works. Today `lay` in `world.mjs` returns without a word when `grasp.put` gives a reason, so
   a thing held by someone who left where there is no room stays in `held`. *Spot:* `if (why) return` with no
   message; a `catch` that only logs. *Does not apply:* never for the world; a page toy may drop quietly if nothing
   else waits on it.

10. **Every number has a unit, a reason and a bound, and one owner.** *Why:* a number with no reason cannot be
    revisited, one with no unit gets the wrong factor, and a copy does not hear a change (`onCrashEvent` in
    `delivery.ts` used to multiply a speed already in cells/s by 10, and gravity's `98` is written in at least eight
    files ([list](references/spec-tune-test.md#numbers-that-need-a-reason)). *Spot:* a bare literal in a formula; a factor of 10 or 3.6 near a speed; two files with the same
    literal. *Does not apply:* a literal used once with its reason beside it. The arithmetic of units: see
    `simulation-numerics` rule 12.

11. **One clock per mechanic, and say which: world, frame or wall.** World time (`simNow`) scales with
    `world.clock`; the page's frame `dt` stops while paused and is capped at 0.1 s; wall time does neither. *Chain:* half a mechanic on
    each clock → under slow motion they part → a fudge factor. Today `world.down` uses the world clock and a timed
    `world.thing(id, {for})` uses the wall clock (`now` from `Date.now()` in the 100 ms loop). *Spot:* `Date.now()`
    beside `simNow()` or `dt` in one mechanic. *Does not apply:* timeouts for people (a rule's `CALL_MOST`, a
    network wait), which are wall time on purpose.

12. **Tune flow before strength, constrain misuse instead of weakening, and change one thing a time.** Griesemer:
    "We didn't touch the Strength Knobs"; most imbalances "come from using a weapon outside its role";
    "cadence is the most flexible". Pozzi and Zimmerman: "change as little as possible each time (only one
    element)". *Chain:* a strength cut to fix misuse → the intended use is weak → a buff elsewhere → power creep.
    *Spot:* a PR changing several numbers of one mechanic with one playtest note. *Does not apply:* rule-written
    mechanics: we tune the engine's bounds, not each rule. Sirlin: "Self-balancing forces fix balance problems
    without us having know exactly what those problems even are."

13. **Telemetry finds problems; it does not judge fixes.** Griesemer: "Using statistics to find problems is fine;
    designers go wrong when they use statistics to evaluate solutions." Ambinder: "Averages hide extreme examples".
    *Chain:* a fix judged by an average → the tail that complained is unchanged → another fix. *Spot:* "the mean
    went down" as a PR's only evidence. *Does not apply:* performance budgets, where the number is the goal (see
    `performance`).

14. **Broken and badly tuned are different findings with different evidence.** Broken: violates its spec or an
    invariant in some state; shown by a test that fails on the old code. Badly tuned: meets the spec and feels
    wrong; shown by a playtest note or a measurement against a target. *Chain:* tuning around a bug hides it in the states tested; fixing it later
    leaves every tuned number wrong. *Spot:* a number changed to fix a report that names a state (paused, reset,
    full list, shared world). *Does not apply:* never; say which one a finding is.

15. **Test mechanics as scenarios with invariants, and leave fun to people.** A rule that is "no game" in a real
    world process, asks posted, outcomes read back; invariants asserted over many states; a check for each fault
    the owner finds that fails on the old output (AGENTS.md, "Quality"). Ambinder: playtesting is "Not bug
    testing / Not game balancing". *Chain:* only playtests → regressions found by the owner. *Spot:* a new want
    with no line in `engine/test/whole.mjs`; a mechanic with no check in the
    [list](references/spec-tune-test.md#testing). *Does not apply:* feel and readability, which only a person shows
    (`game-design`).

## Review rubric

This is the floor, not the list of what to look for. Reviewers handed only a list found less in batch 1; read the
whole mechanic and its callers first, then use these to make sure nothing basic was skipped.

1. **Facts first.** Load [facts.md](references/facts.md). For each finding, name the fact it rests on; if a fact is
   wrong, that is a finding against this skill.
2. **Gates and authority (rules 2, 3).** For the code in scope: does it run when `far`, paused, resetting,
   `FINE !== 1`, without `LOCAL`? Who decides its outcome? Does anything it decides reach other people?
3. **Spec (rule 1).** Write the states and exits from the code. Any state without an exit, any exit without its
   cleanup?
4. **Matrix (rules 4, 5).** List the systems it reads or writes; for each pair, the meeting line, its status and its
   check. Raw material ids, private material lists.
5. **Edges (rules 6 to 9).** Sampling bound with numbers; order inside a frame and two events at once; every owner
   end against every piece of state; every failure path told.
6. **Numbers and clocks (rules 10, 11).** Unit, reason, bound and owner of each constant cited; which clock each
   timer reads; convert outside numbers to cells and seconds.
7. **Tuning and evidence (rules 12 to 14).** Is a change to a number fixing a bug? Is a bug report being answered
   with a number?
8. **Checks (rule 15).** Which test covers this, and would it fail on the old code?

Report each finding as: `file` and symbol, the class, the rule, the evidence (quote the code), what a player would
see, the smallest fix, and how sure you are. Classes:

- **bug**: violates its spec or an invariant now, in a state a player can reach.
- **chain risk**: works now, and is the shortcut that breeds special cases or breaks with the next verb, material,
  shared world or phone.
- **tuning**: meets the spec and plays wrong; give the playtest note or the measurement.
- **design choice**: deliberate; name what would replace it, and send design questions to `game-design`.

A finding in the core lead's code (fire, carving, stepping, contacts, the laser, car handling) is reported as an ask
for that lane, not fixed here. Easter eggs stay in production. A finding not tied to a line is a question.
