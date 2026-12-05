# Decisions and perception

Our decision code is `engine/rules/statetree.mjs`, `smart-objects.mjs`, `dispatch.mjs`, `memory.mjs` and
`barks.mjs`, gathered by `living-city.mjs`. In `world.mjs` it observes the actors and answers `/world/city`;
its intents do not move anyone (see [facts.md](facts.md)). The walkers people see are rules of place and time.

## Choosing an architecture

- **Finite and hierarchical state machines.** Game AI Pro ch. 4 (Dawe et al.): a hierarchical machine "adds
  additional hysteresis that isn't present in an FSM" through a history state that resumes the last sub-state
  after an interruption (a phone call during a patrol).
- **Behaviour trees.** Game AI Pro ch. 6 (Champandard, Dunstan): nodes return success, failure or running;
  sequences, selectors (and active selectors that re-check higher priorities), decorators, parallels. Pitfalls
  (Francis, Game AI Pro 3 ch. 9): too many organising classes, a whole programming language built in too early,
  and forcing all communication through a blackboard as dogma.
- **State trees.** Unreal's StateTree is a "general-purpose hierarchical state machine that combines the
  Selectors from behavior trees with States and Transitions from state machines". Selection descends from the
  root through enter conditions to a leaf; every state on that path is active and runs its tasks; transitions
  are checked from the leaf up; evaluators feed data each tick. Ours (`createStateTree`) follows that shape,
  with per-state tick intervals as a level of detail.
- **Utility.** Graham (Game AI Pro ch. 9): expected utility `Σ D_i·P_i`; response curves (linear, quadratic,
  custom, "exactly what The Sims uses"); buckets so an urgent need beats a larger but idle one; and two fixes
  for flip-flopping between equal scores: an inertia bonus for the running action, or a cooldown. Dill (Game AI
  Pro 2 ch. 3, Zoo Tycoon 2): each option gets a rank (only the best category competes) and a weight (random
  choice within it, `P = U/ΣU`). Lewis (Game AI Pro 3 ch. 13, Guild Wars 2, built on Dave Mark's Infinite Axis
  Utility System): each consideration maps an input to [0, 1] through a curve and the scores multiply. Ours:
  five curve shapes, vetoes, a 0.12 inertia bonus.
- **Planning.** Orkin (F.E.A.R., GDC 2006): the machine has three states (`Goto`, `Animate`,
  `UseSmartObject`), and the last is a data-driven `Animate`, so "only two states, Goto and Animate"; a STRIPS-like planner with action costs runs A* over a world state
  held as a fixed array of 4-byte values, so an AI "can only reason about one" weapon and one target and
  attention is chosen outside the planner. Squad talk is chosen after the decisions ("all smoke and mirrors").
  Zubek (Game AI Pro 3 ch. 34, Project Highrise) dropped a planner to reach 1 000 NPCs at 60 fps: stereotyped
  daily scripts chosen by time of day, about a dozen actions each, run open-loop and thrown away on surprise.
  We have no planner. A daily-routine crowd is closer to Zubek's scripts than to F.E.A.R.

## Smart objects

- Forbus and Wright (The Sims, 2001): every object carries behaviours, checks and advertisements of the needs it
  satisfies; a Sim picks "from all of the possible behaviors in all of the objects, the behavior that maximizes
  their current happiness", then runs the object's procedure in its own thread. Advertisements fade with
  distance.
- Unreal Smart Objects: a spatial database of definitions with slots, tags and behaviour definitions; "Smart
  Objects do not contain execution logic"; find, then claim, which returns a handle and marks the slot claimed.
- Ours: six slot kinds, tile buckets, claims with a lease (30 s default), `releaseAllFor`, and a penalty for
  recently used slots. Made things get slots from `inferAffordances`.

## Perception and awareness

- Walsh (Splinter Cell Blacklist, Game AI Pro 2 ch. 28): plain cones see too wide far away and miss the
  periphery, so it combined a box, a central cone and a peripheral shape; it rays to eight bones and needs a
  stance-dependent number of them; a meter fills over time with distance, light and state; rooms joined by
  choke points carry tactical tags; sound distance is propagated, not straight-line.
- Welsh (Crytek Target Tracks, Game AI Pro ch. 31): rays "start to get expensive very quickly", so they limit
  active agents to 16; stimuli are envelopes (attack, decay, sustain, release) plus pulses.
- Unreal AI Perception sight: sight radius, a larger lose-sight radius (hysteresis), peripheral half angle,
  auto-success range near the last seen place, and a max age after which a stimulus is forgotten.
- Ours: `sight.mjs` checks head and chest from the eyes, `SIGHT = 600` cells, about 203° in front and 25 cells
  all round, no separate lose-sight radius; its distance rings are not turned on by either caller. `stimulus.mjs` hears through materials along the
  straight line with linear decay. The Rust versions (`perception.rs`) are unused.

## Witnesses, memory, gossip

- Ours (`dispatch.mjs`, `memory.mjs`): no omniscience (no witness, no report), a report window the player can
  interrupt, descriptors of what was seen instead of who it was, gossip limited to two hops. These are
  observed-only today. No source opened for this skill measures witness systems; judge them against rules 3, 14
  and 16 of reference.md.
