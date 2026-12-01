# How systems meet: the lens, the matrix, and the edges between them

Quotes are from opened sources in [../sources.md](../sources.md). Our facts, and the matrix itself, are in
[facts.md](facts.md#interaction-matrix); this file is how to read it, extend it and find what it misses.

## The lens

- **Elements and materials (Nintendo, Breath of the Wild, GDC 2017; secondary report by Shacknews).** The
  chemistry engine divides the world into elements ("anything that doesn't hold a constant, solid form, such as
  water and fire") and materials ("Solids such as rocks, trees"), with three rules: "elements can change the state
  of materials", "elements can change the state of other elements", and "materials can interact with other
  materials, but they cannot change their state". Fujibayashi called the result multiplicative: actions, items and
  objects "multiplied together using this simple rule".
- **Ours.** Fire, blasts and water are our elements; `kinds.rs` is the material side, one row of properties a
  material (`burns`, `breaks_at`, `bears`, `spans`, `carries`, `gives`, `weighs`, `leans`). Fire reads `burns`; a
  blast reads `gives` and `crumbles`; support reads `bears`, `spans`, `carries`; a body reads `weighs` and
  `breaks_at`. A spell that changes a cell's material changes every answer at once. Where we differ from Nintendo's
  third rule: our materials do change each other's state through bodies (a hard landing crushes built cells,
  `crush` in `bodies.rs`, see `rigid-bodies`), because motion is simulated, not scripted.
- **By type, not by instance (Harvey Smith).** "Design object behaviors by type, rather than by instance. This is
  central to designing a behavior system rather than a set of puzzles." His essay *Moving Beyond Deus Ex*: the failures
  "tended to rely on special-case triggering or scripting"; in the flexible system "the bullet merely carries
  stimulus properties to which damageable object subclasses can respond". And "If you do it one place, you have to
  do it everywhere" (J. C. Lawrence's law, in Koster's *Laws*): players look for the rule everywhere once they see
  it once.
- **Not dogma.** A page-local toy (stunts, delivery, the eggs) may special-case freely: it changes nothing anyone
  else sees and no rule hears it. The property rule binds what reaches the world.

## Building the matrix for a change

1. List the systems the change touches (writes or reads). Use the table's "where" column to find each owner.
2. For each pair, find the line where they meet, or state the search that found none. "Not found" is a claim:
   say what was grepped.
3. Give each pair one status: **handled by property** (reads `kinds.rs` or another shared table), **handled by
   case** (a branch naming a material id, a tool or a rule), **refused** (the want or ask is rejected and someone is
   told), **not meeting by design** (say why), or **not handled**.
4. Name who decides (world or page) and the check that would fail if the meeting broke. A pair with no check is
   a finding of class chain risk, not a bug, unless you can show it wrong now.
5. A "handled by case" row is the first place to look for the missing twin: the same rule not applied to the
   next material, tool or verb. Today `rayHit` in `main.ts` marks `hard` by material id 5 (water) while its type's
   comment in `combat-tools.ts` says "Steel, stone or glass".

## Edges between systems

### Sampled detection: what happens between two looks

Anything tested by comparing two samples misses what starts and ends between them. Compute it, do not guess it:

- **The check.** Highest speed × time between looks, against the smallest thing that must be noticed. Ours:
  `world.line` places are tested only at each step's two ends (`over` in `things.mjs`), the steps are the world's
  100 ms loop, and a rule may set `top` up to 400 cells/s (`TUNE`): 40 cells a look, so a place with `within`
  (a radius) under 20 cells, 40 across, can be driven through unseen. That is a floor: kept cars' own `top` can be
  higher (the coupe's is 590, `HANDLING` in `engine/sf/fleet.mjs`). Lines use a segment test and are not affected. A sample older than
  1000 ms is dropped, so a frozen or swapped world never reports a crossing from a stale look.
- **Ghosts.** A page tells its position ten times a second; `track` in `blows.mjs` carries a moving ghost on for at
  most `CARRIED = 0.2` s ("at a run that is 45 cm a telling, and a shot that would have hit them passed behind").
- **Lists read by length.** A consumer that remembers "how many I have read" breaks when the producer caps the
  list by dropping from the front: the length stops growing and nothing new is read. Today that is
  `lastStruckLen` in `delivery.ts` against `alive.struck` (64, `shift()`) in `living.ts`. Read by sequence number
  or by identity (`stunts.ts` keeps the last item it saw).
- **The core's own contacts** are sampled at 120 Hz; see `rigid-bodies` rule 11 for tunnelling.

### Order of events, and two in one frame

- Write down the order the systems run in each loop: the page's `frame` (input, walk, stunts, phone, delivery,
  then the rest), the world's 100 ms loop (`blow.sweep` every tenth turn, `driven.step`, `driven.watch`, `driven.carry`, then actors), and the core's
  step (see `rigid-bodies`). A mechanic that reads another's output in the same tick sees this tick's or last
  tick's value; say which.
- Two events in one frame: decide whether they merge (`collectImpacts` in `stunts.ts` hands every new impact over as one list), queue (spells send several
  edits "at once and in order") or the second is refused. Then make the merge idempotent: `heed` in `blows.mjs`
  strikes each person once per thrown thing and the same pair again only after `AGAIN = 400` ms.
- An ask that fails must say so to whoever asked. `obey` answers an ask whose answer comes later "at once, as
  failed". The opposite case today: `lay` in `world.mjs` returns without a word when `grasp.put` gives a reason.

### State that outlives its owner

Every piece of state has an owner whose end must take it away or hand it on. List the ends and look for each:

| Owner ends by | What must go with it | Where ours is handled |
|---|---|---|
| A rule is taken out | its actors, things, builds, tuning, offers, clock, looks | `drop` in `world.mjs`; each module's `dropped`. `blows.mjs` has none |
| Someone leaves or is away | what they hold, their ghost, their seat | `grasp.left`; `seen` in `blows.mjs` drops the ghost of one `gone` |
| The core is swapped | ghosts, body ids, rule ticks | `blows.mjs` re-registers ghosts (`engine/test/blows-swap.mjs`); ticks skip while `swapping` |
| The world restarts | held things, builds | `grasp.settle`; `built.mjs` replays its edits |
| Reset world (page) | page mechanics' state | only hooks added to `resetting`; see [facts](facts.md#page-mechanics) |
| Leaving the car | a combo, cargo, a delivery | `stepIdle(dt, true)` banks the combo in `stunts.ts` |
| Reload | anything not in `localStorage` or the world | stunts and delivery keep profiles only |

A timer is state too: a deadline in wall time keeps running through a pause; one in frame or world time does not.
Delivery's offers and deadlines are `performance.now()` times while its cargo steps with frame `dt`.

### Gates that change a verdict

Before judging a mechanic, find its gates: does it run when `far` (shared), when `paused` or the map is open, under
`resetInProgress`, when `FINE !== 1`, when `LOCAL` is unset? Most "this is broken for everyone" findings on the
page are page-local, and most "this never runs" findings are gated. The gates are in
[facts.md](facts.md#page-mechanics) and [Authority](facts.md#authority).

## Bad play, not bugs

- **Undesirable emergence.** Smith's example: proximity mines stuck to walls as climbing steps, where
  "bulletproofing against these exploits requires time and effort". A rule written by a player's model will find
  such paths in our verbs too. The engine's limits (`TUNE`, `CAN`, `SPEED`, `BLAST_MOST`, rates a second) are where
  they stop, not a designer's patch.
- **Desirable emergence** is the reason for the property rule: Smith's MJ12 soldiers "exploded upon death", and
  "players were exploiting the system in order to open locked doors and safes". Ours: three `CHARGED` drums 2.5 m apart, a charge catching only the
  first, go up one after another from one property, with no chain scripted (`engine/test/chain.mjs`).
