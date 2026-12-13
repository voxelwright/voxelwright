# Systemic design

Part of `game-design`. Sources in [../sources.md](../sources.md). How systems meet pair by pair (fire with wood,
cars with people, carving with support) is the interaction matrix in
[game-mechanics facts](../../game-mechanics/references/facts.md#interaction-matrix); this file is why we build that
way and how to judge a new feature against it.

## What the sources say

**Breath of the Wild** (Fujibayashi, Dohta, Takizawa at GDC 2017, as reported by Shacknews; a secondary report):

- Earlier Zeldas were additive: each dungeon added an item for its own gates. BotW is multiplicative: "When the
  player's diverse actions, items, landscape, and objects that react in various ways are multiplied together using
  this simple rule, an active game was created where countless different events occur for which the user can freely
  create solutions."
- Action games are "collision, plus movement, plus changing state", and the chemistry engine "calculates changes in
  the state of things". It splits the world into elements (fire, water, wind, electricity) and materials (rock,
  trees, metal, flesh), with three rules: elements change materials; elements change other elements; materials
  interact with materials but cannot change each other's state.
- The prototype looked 2D but "actually existed as a 3D game space, the extra dimension used to hold data related to
  chemistry and physics": they proved the multiplication before building the world.
- "By transforming walls, which were used to represent boundaries, into another optional path, it's as if the entire
  landscape that lies before the user opens up."

**Harvey Smith** (2001 essay; *Systemic Level Design* slides):

- "Special case level design is the creation of gameplay out of the notions of a particular designer, as needed for
  a specific, localized occurrence." "Systemic level design is the creation of gameplay out of combinations of
  existing game elements with globally defined, consistent characteristics and behaviors."
- "Design object behaviors by type, rather than by instance." His doors: three classes (light, medium, heavy) in a
  property tree, "Not entered for each of 500 doors by hand"; change the medium class and all of them change.
- Stimulus and response: rather than code bullet-against-glass, "the bullet merely carries stimulus properties to
  which damageable object subclasses can respond".
- Unify what the player and the AI perceive: Deus Ex 2 and Thief 3 used one sound model so "the player will be able
  to make assumptions about whether a guard will hear him or not based on the player's own perception."
- Wanted and unwanted emergence: MJ12 soldiers exploded on death, so players lured them to locked safes; players
  also stuck proximity mines to walls and climbed them out of the map. Deus Ex's forced alarm, which no stealth could
  avoid: "Players felt completely robbed."
- He sets "Playing the Game Designer versus Playing the Game": with consistent systems, "Plans fail or succeed
  comprehensibly", and "The system does not care".

**Warren Spector** (Deus Ex postmortem, his 1997 rules): "Always show the goal." "Problems not puzzles … there
should always be more than one way to get past a game obstacle. Always." "No forced failure." "Players do; NPCs
watch." Maps need "loops (horizontal and vertical) and areas with multiple entrance and exit points".

**Emergence and story.** Lantz and Zimmerman: each Go piece "relates to the others through localized rules that are
simpler than the rules of Chess; but when these rules are multiplied across the field of play, they produce a higher
order of complexity." Sylvester: a Left 4 Dead sacrifice "wasn't authored into the game exactly as it occurred. Yet,
it was authored into the possibility space of the game mechanics". He warns the "balancer" designer can end up
"balancing out the fun". Brouard on RimWorld and Dwarf Fortress: story generators stand on a set framework, NPCs
under partial control, and an event system, and they rely on apophenia (players read meaning into simple figures)
and ellipses (what happens off screen). Schell's Lens of Elegance: count each element's purposes, and merge or cut
those with one or two.

## What it means for us

Our materials are BotW's materials: `engine/core/src/kinds.rs`, a row per material with what every system reads
(how much it weighs, at what change of speed it breaks, whether and how it burns, how much it bears, how far it leans,
and more). Our elements are fire (`fire.rs`), water putting fire out, blasts, cuts and the wand's changes. Our
stimulus bus is the rules API: events are what a rule hears, wants are its responses, and `obey` keeps every want
inside the world's rules.

Where we differ from BotW's third rule: our materials do change each other's state. A car that loses more than its
`tough` in a step breaks, cells break at `breaks_at`, and what support no longer holds falls. That is more
simulation than BotW allowed itself, and it is still linear in cost, because every pair meets through properties (a
speed, a weight, a strength) rather than through a handler written for the pair. Keep it that way: a new material is
one row read by everything, never a list of the materials it treats specially.

Our own walls are paths. Anything can be blasted, burned, cut or built over (rules 1 and 12 of the skill), so a
design that uses a wall, a door or a locked room as a gate fails the first time someone blasts it. Spector's
"problems not puzzles" is not a style choice here; it is the only kind of obstacle that survives a world like this.
If a rule needs a barrier, make it a thing the rule watches (a mark, a line, a place it hears `near` for) rather than
cells it hopes stay standing.

## Special cases we have today

Each is a place where a material's behaviour lives outside its row. They are examples of the pattern, for the sweep
to judge, not a list of everything:

- `rayHit` in `games/voxels-world/places/sf/main.ts` decides a world hit's `mirror` by `(kind & 15) === 11` (glass) and `hard` by
  `(kind & 15) === 5`, which is `WATER` in `kinds.rs`.
- `clear` in `engine/rules/sight.mjs` decides what is seen through by id: `k === 0 || k === 5 || k === 11` (air,
  water, glass).
- `blast` in `main.ts` breaks glass into more, smaller debris by `hit.material === 11` (cosmetic), beside `gives`
  in `kinds.rs`, which already says glass "goes far beyond the hole".

Three places hold their own idea of "glass", and `hard` is decided by `WATER`'s id; whether that is meant is for
the sweep to settle. A column in the material table
(see-through, hard, reflective) would give the renderer, the rifle, sight and debris one answer, and the next
material would get it for free. `WEIGHS` already went this way: it became data at run time, and a rule can set it
(`world.matter`, `engine/plugins/matter`), which changes "how things that fall, fly and strike behave" in every
system that moves bodies.

## Checking a new feature

Before building:

1. **Name the verb or the property.** If the feature is "a thing that does X when Y", find the general verb or the
   property underneath. `gives` in `kinds.rs` is the model: "what a thing is made of decides how it breaks", so
   every blast treats glass as brittle without knowing it is a window.
2. **Count verbs × objects** (Schell's Lens of Emergence). A new verb should act on every cell, body and person it
   can reach. A verb that acts on one kind of object is a special case unless that object is a class.
3. **Find every reader.** For a new property: who reads it today, who should (the solver, fire, support, sight, the
   renderer, sound, the page's tools)? For a new event: which rules could hear it, and does the director see it?
4. **Wire it into rules.** If it is not in the guide (`GUIDE` in `serve.mjs` or a plugin's `guide.txt`), models
   writing rules will never use it. If it is in the guide, it needs a line in `HEARS` or `DOES`
   (`engine/test/whole.mjs`).
5. **Decide who decides.** In a shared world, does `world.mjs` decide it, or one page? (`social-creation.md`.)
6. **Look for the exploit.** Lambert's law, on Koster's page: "Players will eventually find the shortest path to the
   cheese." What does it do beside a rule that sets `climb` to 100000 (`CAN` in `bodies.mjs`), or one that sets off
   40-cell blasts four times a second (`BLAST_MOST`, `BLASTS_A_SECOND` in `blows.mjs`)?

The mechanics of the result (its numbers, its pairs with every other system, its edge cases, its tests) are
`game-mechanics`'s.
