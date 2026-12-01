# Specifying, tuning and testing one mechanic

Quotes are from opened sources in [../sources.md](../sources.md); our facts are in [facts.md](facts.md).

## A spec small enough to write in the pull request

No design document (AGENTS.md, "Pace"). A mechanic's spec is a short block in the PR or the file's header comment,
in the house style of `engine/rules/*.mjs` headers. It names:

1. **Verbs.** What the player, a rule or the world does, each as one input and one effect. `hands.mjs` is the model:
   "A punch, a purchase and a wave are an id and a word."
2. **States and transitions.** A short list or a `type` union (`StuntPhase` in `stunts.ts`: idle, active, banked,
   busted; `RallyPhase` in `sports-court.ts`). Every state says how it is left. A state with no way out except a
   timer says whose clock the timer reads.
3. **Numbers.** Each with a unit, a reason (a source, a measurement or a feel target), and its bound: the least and
   most it may be, and what breaks past them. Write the unit in the name or the comment: `BUST_IMPACT_SPEED = 45 //
   cells/s (4.5 m/s hard wall/car impact)` in `stunts.ts` is the pattern.
4. **Interruptions.** For each, what happens, in one line: pause or the map; tab hidden; reload; leaving the car;
   Reset world or a teleport; a frame spike (the page caps `dt` at 0.1 s, so time beyond is lost); two events in one
   frame; a shared world (`far`); the rule taken out; the core swapped.
5. **Authority.** Page-local or the world's. If others must see it or rules must hear it, it goes through the world
   ([Authority](facts.md#authority)). Koster: "Never trust the client."
6. **Meetings.** Its rows in the [interaction matrix](facts.md#interaction-matrix), new ones added.
7. **Invariants.** What is always true, in a form a test can assert: "a held thing is in one hand or in the world,
   never both, never neither"; "what a rule set goes back when it is taken out"; "momentum is kept through a split".

## Numbers that need a reason

- **Unit, reason, bound** on every constant, as above. A number without a reason is a design choice nobody can
  revisit; one without a unit gets multiplied by the wrong thing. Today `onCrashEvent` in `delivery.ts` multiplies
  a crash speed that is already cells/s by 10.
- **Convert before comparing.** Cells and metres (×10), cells/s and km/h (×0.36), ms and s, wall time and world time.
  `G = 98` cells/s² is 9.8 m/s².
- **One owner for shared numbers.** Today the literal `98` for gravity is written in `combat-tools.ts`,
  `person.ts`, `gather.ts`, `crumbs.ts`, `gpu-particles.ts`, `sports-court.ts` (`GRAVITY_CELLS`), `avbd-rubble.ts`
  and `blows.mjs`; cells per metre is `M = 10` in several page files; material ids appear as raw numbers (`=== 5`
  and `=== 11` in `rayHit`, `(top_at(...) & 15) === 6` in `delivery.ts`, `WATER = 5` in `build-tools.ts`) and as the
  `MATERIALS` array in `blows.mjs`. Import from one place, or say in a comment why a copy is safe.
- **Which clock.** World time (`simNow`, scaled by `world.clock`), the page's frame time (`dt`, capped at 0.1 s,
  not stepped while paused), or wall time (`Date.now()`, `performance.now()`). See [Timing](facts.md#timing) for where ours mix.

## Tuning

- **Strength knobs and flow knobs (Griesemer, GDC 2010).** "We didn't touch the Strength Knobs." "So most imbalances
  come from using a weapon outside its role, in which case changing the strength knobs won't fix anything, it will
  just make the weapon worse." "Of the components of flow, cadence is the most flexible, so many problems can be
  fixed by adjusting cadence." Ours: strength is `power`, `top`, `tough`, `BLAST_MOST`; flow is the rates a second
  (`THROWS_A_SECOND`, `BLASTS_A_SECOND`, `ACTS_A_SECOND`), `AGAIN`, `GRACE_SECONDS`, cooldowns.
- **Change one thing a time.** Pozzi and Zimmerman: "change as little as possible each time (only one element) so
  that you can understand better the exact effects of your change." Zimmerman's *LOOP* kept its parameters "in a text file that was read into the
  application when it ran"; ours that players tune live are rule-set numbers (`TUNE`, `CAN`) and `set_weighs`.
- **Telemetry finds problems; it does not judge fixes.** Griesemer: "Using statistics to find problems is fine;
  designers go wrong when they use statistics to evaluate solutions." Ambinder (Valve): "Averages hide extreme
  examples", and observation shows "what people do—not what they say". Riot's framework is "very helpful in pointing
  out champion balance outliers, it doesn't tell us how we should change a champion". Our sources of numbers:
  the page's `Recorder` (`engine/page/recorder.ts`, the last 30 s sent with F8), `cannot.jsonl`.
- **Balance when players write the rules.** We cannot hand-tune every rule a model writes; the engine's bounds are
  the balance. Sirlin: "Self-balancing forces fix balance problems without us having know exactly what those
  problems even are" (Guilty Gear's guard meter, "progressive gravity"). Ours are the ranges every want is checked
  against, the rates a second, the strikes that stop a failing rule, and `ROUND` round people for builds. Koster:
  "players will decode every formula, statistic, and algorithm in your world via experimentation", and what they
  automate shows "which parts of the game are tedious". A bound that is in the guide is a rule players will push
  against; that is its job.
- **Do not balance out the fun.** Sylvester: designers working on balance "can end up 'balancing out the fun' of
  a great goofy design". Griesemer: "the easiest way to avoid the trap of statistical design is to avoid systems that
  must be balanced mathematically in favor of those that can be balanced behaviorally." Feel and pacing are `game-design`'s; this file only says how to change a number safely.

## Broken or badly tuned

| | Broken | Badly tuned |
|---|---|---|
| Definition | violates its own spec or an invariant in some state | meets the spec and feels wrong |
| Shown by | a test that fails on the old code and passes on the new | a playtest note, a frame from a look, a measurement against a target |
| Example | a crash at 1.5 m/s scored as 15 m/s (unit) | cargo spills too readily at that speed |
| Fixed by | the code | a number, with its reason updated |

- **Why mixing them causes chains.** Tuning around a bug moves numbers until the bug is hidden in the states
  playtested, and the spec quietly changes. Fix the bug later and the tuned numbers are now wrong. Before turning a
  knob, show the mechanic meets its spec in the state the complaint came from. When a mechanic needs knob after
  knob and stops improving, the approach may be wrong: AGENTS.md, "Persevere or pivot".
- **Check every path to one effect.** Mick West, on input lag: "If the system is capable of 7, then all moves should
  start in 7. Developers should verify ALL their response times". The same habit serves mechanics: list every path
  that reaches one effect and compare their numbers. Today delivery's two paths to `cargo.applyImpact` differ: the
  crash event floors at 22 after the ×10, `alive.struck` skips anything under 18 cells/s. Whether that is wrong
  depends on a spec nobody wrote.

## Testing

- **Deterministic scenarios.** A rule that is "no game" in a real world process, driven by posted asks, checked by
  what the world reports: `engine/test/blows.mjs`, `hold.mjs`, `tough.mjs`, `brings.mjs`, `course.mjs`,
  `powers.mjs`, `sees.mjs`, `rules.mjs`, `engine/plugins/build/check.mjs`. In the core, Rust tests by sentence
  (`fire.rs`, `support.rs`, `bodies.rs`). Fire and support are integer and hashed, so the same spark gives the same
  fire; bodies are not bit-equal across machines (`rigid-bodies`).
- **Invariants and properties.** Assert what must hold over many states, not one outcome: every want in the guide
  (`engine/test/whole.mjs`, `HEARS` and `DOES`); a rule taken out leaves nothing (`powers.mjs`, `brings.mjs`); a build
  taken away restores the world except what was blasted (`plugins/build/check.mjs`); the fire cap holds under spread
  (`phone_fire_cap_holds_under_spread`).
- **Page mechanics in a real browser.** `engine/test/spells.mjs`, `wand.mjs`, `tools.mjs`, `stunts.mjs`,
  `delivery.mjs`, `combat-tools.mjs`, `sports-rollback.mjs`, `blast.mjs`, `falls.mjs`, `chain.mjs`. The
  `voxelwright-game` MCP tools (`game-studio`) drive the page for a reproduction.
- **Which checks run.** `npm run check -- --changed` picks checks for a change (`engine/test/changed.mjs`). Every
  fault the owner finds becomes a check that fails on the old output (AGENTS.md, "Quality").
- **What only a playtest shows.** Feel, readability, whether a verb is worth having, whether a bound is fun to push
  against. Ambinder: playtesting is for "Fun / Not bug testing / Not game balancing". Do not ask a playtest to find
  a bug a test could have found; do not ask a test whether something is fun. `game-design` owns how to run one.
