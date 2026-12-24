# Voxelwright's mechanics: the facts

Checked against the code at main `f6c6b401` on 2026-12-01 (#361). Every fact names a file and a symbol; re-read the
symbol before quoting a number, because these files are hot. This file owns the facts for both `game-mechanics` and
`game-design`; the second links here. Units: 1 cell = 10 cm, `G = 98` cells/s², the core steps at 1/120 s. A
speed in cells/s × 0.36 is km/h.

## The rules API

- **What a rule is.** Text a person or their model wrote (`engine/make/rules.mjs` writes one from words with the
  asker's own Claude Code). It runs in QuickJS in wasm on a thread of its own (`engine/rules/box.mjs`, `run.mjs`,
  `thread.mjs`): one string in (an event and a copy of the world), one string out (wants). Nothing else is bound in:
  no timers, network or files.
- **The world never runs a rule's code.** `obey` in `engine/world.mjs` checks every want and hands it to its entry
  in `does`; a want that fails is left, and the rule hears `refused` (at most `REFUSED_MOST = 8` listed per answer,
  `REFUSALS_A_SECOND = 4`). `obey` is called with `Date.now()`, a wall clock.
- **Limits** (`engine/rules/run.mjs`): `RULES_MOST = 16` rules a world, `SOURCE_MOST = 65536` characters,
  `START_MOST = 30_000` ms to start, `CALL_MOST = 1000` ms a call, `STRIKES = 5` failures with `MENDS = 0.25` taken
  off per good call, `KEEP_MOST` 64 KB kept. `engine/world.mjs`: `ACTORS_MOST = 64`, `WANTS_MOST = 64` an answer,
  `PEOPLE_MOST = 256`. `engine/rules/box.mjs`: `PAGES_MOST = 512` pages of 64 KB.
- **The guide** at `GET /world/` (`GUIDE` in `engine/serve.mjs` plus each plugin's `guide.txt`) is what models are
  shown. `engine/test/whole.mjs` holds every event and want in `HEARS` and `DOES`.
- **Events** a rule hears include `tick`, `near`, `crossed`, `struck`, `landed`, `ride`, `arrived`, `broke`, `act`,
  `pick`, `held`, `put`, `thrown`, `refused` (full list: `HEARS` in `engine/test/whole.mjs`).
- **Verbs** (wants), each in its own file under `engine/rules/`, each checking its own fields:
  - `hands.mjs`: `world.offer` makes a key or button of an id and a word; the rule hears `act`. `OFFERS_MOST = 16`,
    `ACTS_A_SECOND = 30`, aim meets a body within `GIRTH = 4` cells, reach `ARM = 26` cells. Its header: "Nothing
    here knows what an action is for."
  - `blows.mjs`: `world.throw` (`SPEED = [10, 700]` cells/s, `SIZE = [1, 4]`, `THROWS_A_SECOND = 20`),
    `world.push` (up to `PUSH_MOST = 400` cells/s), `world.down` (up to `DOWN_MOST = 60` s), blasts and fires from a
    rule (`BLAST_MOST = 40` cells, `FIRE_MOST = 8`, `BLASTS_A_SECOND = 4`, `FIRES_A_SECOND = 8`). A person throws
    what they hold at `OWN_THROW = 130` cells/s. An aimed throw adds `0.5 * 98 * (far / speed) ** 2` of lift:
    gravity, no drag.
  - `things.mjs`: `world.thing` brings a kept living thing (`kept.mjs`), `world.drive`, `world.seat`, `world.line`.
    A rule may tune only what it brought: `TUNE = { tough: [10, 2000], top: [0, 400], power: [0, 400], grip:
    [0.05, 3], steer: [0, 1.5], jump: [0, 300] }`, for up to `FOR_MOST = 600` s. `MADE_MOST = 16`, `LINES_MOST = 32`.
    A thing asked to go that makes under `NO_WAY = 5` cells of way for `WEDGED = 1500` ms is set back where it last
    went faster than `FREELY = 25` cells/s.
  - `bodies.mjs`: `world.person` sets `CAN = { pace: [0, 400], jump: [0, 300], climb: [0, 100000], fly: [0, 400],
    fall: [0, 3] }` (`fall` multiplies gravity); `world.clock` sets the world's rate from `SLOWEST = 0.05` to
    `FASTEST = 4`, sparing up to `SPARED_MOST = 64` people.
  - `holding.mjs`: a made thing is picked up (its cells leave the world in one edit), carried, put down "into air
    only". One thing a person, one person a thing; a hand takes at most `SIDE_MOST = 64` cells a side.
  - `built.mjs`: a rule's builds are ordinary edits tagged `built`; nothing is put or taken within `ROUND = 3` cells
    of someone at a page, or `LIVING = 16` of a living thing.
  - `sight.mjs`: `SIGHT = 600` cells, `WIDE = -0.2` (cosine of the half angle), `KEPT = 400` ms.
- **Cannot.** A model writing a rule also says what it could not do; that goes to `~/.village/engine/cannot.jsonl`
  and `POST /world/gap` (`engine/make/rules.mjs`).

## Timing

- **Rules hear `tick` twice a second** (`setInterval(..., 500)` in `engine/world.mjs`), only while someone who is not
  an actor is in the world, and not while the core is being swapped. `dt` is clamped to 2 s and multiplied by the
  world's rate (`body.rate`).
- **The world's own loop runs ten times a second** (`setInterval(..., 100)` in `engine/world.mjs`): in this order
  `blow.sweep` every tenth turn, `driven.step`, `driven.watch` (lines and places), `driven.carry`, then actors step. It passes
  `now = Date.now()`, a wall clock, and keeps `simNow()`, the world clock, scaled by `world.clock`.
- **So the engine owns everything fast.** A rule's `world.drive` is held until changed ("a rule is told the time
  only twice a second and a rider's word lasts one", `things.mjs` header). `crossed` is the world's, with `when`
  worked back along the step to the hundredth of a second.
- **Two clocks in the rules today.** `world.down` and the knock-down after a hard throw or push use the world
  clock (`simTime` in `blows.mjs`). A timed `world.thing(id, {for})` uses `until: now + for * 1000` with `now` from
  the wall clock (`things.mjs`), so under `world.clock` its seconds are wall seconds.
- **The page's frame** (`stepFrameClock` in `engine/page/steer.ts`): `dt = min(0.1, gap / 1000)` s; a gap over
  500 ms, a resume or the end of a rest is a `discontinuity`. While `paused` or the map is open, `frame` in
  `games/voxels-world/places/sf/main.ts` returns early after calling `watchers` with the raw gap; stunts, delivery, the spells'
  flights and the fight are not stepped.

## The material table

`engine/core/src/kinds.rs`: a cell's kind is `material | colour << 8`; `material(kind)` is `kind & 15`. Every
system reads the same properties, so changing a cell's material (the wand's `material` spell) changes them all at
once. Bits above the material: `RUBBLE = 16` (holds nothing up), `CHARGED = 32` (goes up when hit or beside fire,
`bodies.rs go_up`), `FINE = 64`, `POLISHED = 128` (a look only).

| Material (id) | `weighs` × water | `breaks_at` Δv cells/s | `burns` (tenths alight, catch /256 a tenth) | `bears` cells | `spans` cells | `carries` cells | `gives` 16ths of blast radius | `leans` cells |
|---|---|---|---|---|---|---|---|---|
| steel (12) | 7.8 | 500 | none | 400 000 | 150 | 20 000 | 4 | 9 |
| rock (2) | 2.6 | 70 | none | 40 000 | 40 | 2 000 | 7 | 1 |
| concrete (7) | 2.4 | 70 | none | 40 000 | 90 | 2 500 | 11 | 2 |
| glass (11) | 2.4 | 14 | none | 3 000 | 20 | 150 | 44 | 1 |
| asphalt (6) | 2.2 | 48 | none | 20 000 | 12 | 150 | 13 | 1 |
| brick (8) | 1.9 | 48 | none | 6 000 | 30 | 500 | 16 | 1 |
| plaster (9) | 1.6 | 38 | none | 4 000 | 30 | 400 | 18 | 1 |
| roofing (14) | 1.6 | 48 | 60, 6 | 4 000 | 50 | 400 | 16 | 1 |
| wood (10) | 0.6 | 90 | 80, 7 | 20 000 | 50 | 600 | 18 | 4 |
| leaves (13) | 0.15 | 60 | 14, 60 | unbounded | 40 | unbounded | 28 | 4 |
| grass (3) | 1.0 | 40 | 20, 9 | unbounded | 6 | 60 | 16 | 1 |
| earth (1), sand (4) | 1.6 | 40 | none | unbounded | 6 | 60 | 16 | 1 |
| water (5) | 1.0 | 40 | none | unbounded | 6 | 60 | 24 | 1 |
| lamp (15) | 1.9 | 48 | none | 4 000 | 40 | 500 | 18 | 9 |

- `weighs` is data: `set_weighs` lets whoever runs the core change it (0.05 to 50); "A body already made keeps the
  mass it was made with." `breaks_at` is the knock a *body* of the material takes. Loads in `support.rs` count
  cells, not kilograms (see `rigid-bodies`, destruction).
- **Fire** (`engine/core/src/fire.rs`, the core lead's, #353): `TICK = 0.1` s, whole numbers and hashes, "the same
  fire from the same spark"; a burning cell may light each neighbour that burns, the one above most readily; what
  burns away is an edit, "so what it held up comes loose and falls". `MOST = 60_000` cells alight; past it nothing
  new catches. Water, sea and rain put flames out.

## Page mechanics

Each is the page's alone unless the Authority section says otherwise. Paths are `engine/page/`.

| Mechanic | Where | Seen by others | Stepped while paused | Undone by Reset world |
|---|---|---|---|---|
| Stunts | `stunts.ts` (`createStuntEngine`, `stunts`); save `voxelwright.stunts.v1` (`save.prefs`) | no | no | `resetting` calls `stuntHud.reset()` before `alive.forget()`, discarding live runs |
| Delivery | `delivery*.ts`; save `vw.doorsmash.v1` (`save.prefs`); phone on `KeyP` only when `!far` | no | no (`frame` advances `playMs` from `dt`; wall timestamps sync on resume) | no hook |
| Combat tools | `combat-tools.ts`; `fight`, `carveCells`, `igniteCell` and `knock` in `main.ts` return when `far` (a warm one-time notice explains local-only weapons when picked/used in a shared world) | the rocket's crater only (see Authority) | no | `combat?.clear()` + `combat?.select(null)` |
| Player health | `player-health.ts`; one lethal hit queues `main/recovery.ts` with the body's position | Shared contacts are confirmed by the world; health and recovery run on the struck page | Regeneration and recovery wait while paused | Health and pending recovery reset |
| Tennis | `sports-court.ts`, `core/src/sports.rs`; off unless `FINE === 1`; the court ignores world cells (`useWorld` false) | no | no; `stepFight` passes `dt * worldRate` | `combat?.clear()` clears trails/racket |
| Wand and spells | `wand.ts`, `spells.ts`; the wheel's Experimental page, not while mounted | edits, blasts and fire: yes; the aim and the fireball's flight: no | no | `magic.clear()` empties in-flight fireballs |
| The Cleave | `cleave.ts`; `cleft` in `main.ts` returns when `far` | no; stepped by frame `dt` in `stepSpells`, not scaled by `world.clock` | `cleave?.clear()` |
| Build tools | `build-tools.ts`: a library no page module imports (#226) | n/a | n/a | n/a |
| Easter eggs | `eggs*.ts`, loaded when `LOCAL` | no | yes: `page.watch` runs with the raw gap | `page.onReset` calls `undo(true)` |

- **Reset world** (`reset` in `main.ts`) runs the `resetting` hooks (`eggs.ts`, `stuntHud.reset()`, `carSummon.clear()`, interiors/walk-ins) before `alive.forget()`, and calls `cleave?.clear()`, `rewind?.end()`, `rewind?.forget()`, `rubble?.clear()`, `combat?.clear()`, `magic.clear()`, and `combat?.select(null)`. In a shared world it does nothing but say "A shared world is put back by its keeper, not by one page".
- **Input** (`engine/page/input.ts`): a stack of modes; `blur` and a hidden tab release held keys and a held press
  (`release`, `clearAll`), and losing pointer lock calls each mode's `cancel`.
- **Crash events.** `street.ts` reports `StreetCrash.speed` as `relSpeed`, cells/s, and `main.ts` passes it on
  unchanged as `voxelwright:crash`. Both `stunts.ts` (`BUST_IMPACT_SPEED = 45` cells/s) and `delivery.ts`
  (`cargo.applyImpact`, cells/s) filter crashes to `alive.riding` (by `ridden`/`thingId` or hull proximity on `at`).
- **Impacts on the ridden car** are `alive.struck` in `living.ts`, kept to 64 by `shift()`. Both `stunts.ts` and
  `delivery.ts` track the last seen `Struck` reference via `lastIndexOf`.

## Authority

- **One world decides.** In a shared world (`?shared`, `?realm`, or a joined lobby) `engine/world.mjs` runs the one
  core everyone sees and pages apply its records. `link.ts` forwards to it only asks carrying `blast`, `ignite`,
  `ball` or `edit` (with `radius`, `spark`, `release`); every other ask is dropped there.
- **What the world does with them:** `bodies_blast`, `bodies_ignite`, `bodies_throw`, or `edit` then
  `bodies_release` at the ask's `release` point; then it echoes to every page.
- **Street life** (traffic, pedestrians, near misses, crashes) is made only when `LOCAL?.street && lively && !far` (zahynailo.dev's front page is a module of its own with no street life)
  (`main.ts`): a shared world has none.
- **The rocket.** `shockwaveBlast` in `main.ts` calls `fight` (returns under `far`) and then `strike`, which posts
  `{ blast }`: in a shared world the crater is made for everyone, without the shockwave and shrapnel.
- **Bodies of people.** Someone at a page moves their own body; the world keeps a ghost box for them
  (`BOX = [4, 17, 3]` cells in `blows.mjs`) and sends the hit and push to the struck page (`onblow` in
  `main/realms-making.ts`).
  A person who rides has no ghost ("it would stand inside what they ride and shove it about").
- **Rules are the only path** for player-made game logic everyone shares. A plugin's `world.mjs` adds wants; its
  `page.ts` draws.

## Interaction matrix

"Where" is where the two systems meet; "check" is the test that would fail if the meeting broke.

| Pair | Where they meet | Status | Check | Decides |
|---|---|---|---|---|
| Body × leaves | `gives_way` in `kinds.rs`; `Ground::stops`, the step's drag and tearing | handled by property: no touch, drag by share inside, a fast car tears through | `bodies/tests/foliage.rs` | world (core) |
| Fire × wood, leaves, grass, roofing | `burns` in `kinds.rs`; `fire.rs` | handled by property | `fire.rs` tests (`a_tree_set_alight_burns_away_and_the_fire_goes_out`) | world (core) |
| Fire × water and rain | `fire.rs` | handled | `water_extinguishes_static_and_dynamic_fire_emitting_steam_puffs` | world |
| Fire × support | a burnt cell is an edit; `support.rs` lets go | handled | none found by name in `fire.rs` tests; `dynamic_burning_wood_beam_spreads_chars_and_ignites_static_wall` covers spread to bodies | world |
| Blast × material | `gives`, `crumbles` in `kinds.rs` | handled by property | `engine/test/blast.mjs` (glass reached past the blast) | world |
| Blast × support | `support.rs` after `bodies_blast` | handled | `support.rs` tests (`a_house_with_its_ground_floor_blasted_out_comes_down_and_stays_down`) | world |
| Blast × CHARGED cells | `go_up` in `bodies.rs` | handled | `engine/test/chain.mjs` | world |
| Thrown thing × ghost | `heed` in `blows.mjs`; rules hear `struck` | handled; each thing strikes a person once, the same pair again after `AGAIN = 400` ms | `engine/test/blows.mjs`, `ghost.mjs`, `blows-swap.mjs` | world |
| Fall or collision × player | A landing reports descent speed; a crash reports closing speed | Local damage uses the landing, solver or ambient traffic contact. Ground contact on foot is counted by the landing alone | `games/voxels-world/test/player-recovery.mjs` | page; shared ghost contacts come from the world |
| Blast × player | Solo strike and solver bursts; shared blast reports from `world.mjs` | Damage falls with distance. At zero health the same recovery handles the move | `games/voxels-world/test/player-recovery.mjs`, `blows-swap.mjs` | page for solo, world for shared contacts |
| Player cannon or rule hazard × ghost | `blows.mjs` reports cannon or thrown object hits to the struck page | The page's health owner handles the hit and ignores it during recovery. Scripted pushes only move the body | `engine/test/blows-swap.mjs`, `player-recovery.mjs` | world for the contact |
| Held thing thrown × actor or seat | `heed`: `from?.thing` at `speed >= 30` puts them down 2500 ms | handled | `engine/test/hold.mjs` (thrown, landed); the knock-down: not checked | world |
| Driven thing × ghost | ghosts meet "what drives" (`blows.mjs` header) | handled; riders have no ghost | `engine/test/blows.mjs` ("A car driven into her") | world |
| Street car × pedestrian | `street.ts`: people are `obstacles` traffic waits for; `crashShocks` reach pedestrians; blasts `knock` in `main.ts` | page only, off when `far` | none found | page |
| Material spell × fire, weight, breaking, support | `material` deed in `spells.ts`: an edit of rows with a `release` point above | handled by property; a body already made keeps its mass | `engine/test/spells.mjs` | world when `far` |
| Polish × anything | `POLISHED` bit | a look only, by design | `spells.mjs` | world when `far` |
| Holding × edits | `placed` in `holding.mjs` cuts the put-down rows where cells now are | handled at put; today `lay` in `world.mjs` returns without trace when the put is refused | `engine/test/hold.mjs` (put down); a put with no room: not checked | world |
| Holding × leaving, restart | `grasp.left` on leave and away; `grasp.settle` on restart | handled | `engine/test/hold.mjs` | world |
| Rule build × blast | `take` in `built.mjs`: a cell goes back only if still what the build made | handled | `engine/plugins/build/check.mjs` | world |
| Rule build × people | `ROUND`, `UNDER`, `OVER`, `LIVING` in `built.mjs` | handled | `plugins/build/check.mjs` | world |
| Rule build × another rule's build | `put` in `built.mjs` refuses cells another rule's build holds | handled | `plugins/build/check.mjs` | world |
| Rule's tuning × things it did not bring | `made.get(id) === rule.id` in `things.mjs` | refused by design | none found (`engine/test/tough.mjs` covers ranges and timing) | world |
| Rule taken out × what it set | `drop` in `world.mjs` calls `.dropped` on hands, plugins, about, bodies, things and builds, and `minds.drop` | partly: `blows.mjs` has no `dropped`, so a `world.down` it set runs its time; `bodies.mjs` keeps one rule id per person (`can`), so with two rules on one person dropping either is wrong; the matter plugin has no `dropped`, so weights outlive the rule (#410) | `engine/test/powers.mjs`, `brings.mjs` | world |
| Carving (Cleave) × support | `cleave` ask to the mover; `cleft` returns when `far` | page only | `games/voxels-world/test/cleave-clock.mjs` (gesture only) | page |
| Rocket × shared world | `strike` posts `{ blast }` | crater shared, shockwave not | not checked | world for the crater |
| Stunts, delivery × crash | `voxelwright:crash`, `alive.struck` | page only; see Page mechanics for today's units and list | `engine/test/stunts.mjs`, `delivery.mjs` | page |
| Delivery × stunts (one car) | both read `alive.riding`, `telemetry`, `struck` | uncoupled, by design | none | page |
| Tennis ball × world cells | `TennisCourtController` is made in `combat-tools.ts` without `useWorld`, which defaults to false | not handled | `kits/test/sports-rollback.mjs` | page |
| Wand × made things | `Target.id` in `wand.ts`: declared, never set | not wired | none | page |
| Eggs × tools | the `eggs` input mode takes `use`, not `pointerDown` | eggs are page-local and stay | `engine/test/sf-eggs.mjs` | page |

## Not game modes

- `engine/page/modes.ts` is the sky chooser (light, dark, San Francisco now).
- `engine/page/runs.ts` is a run-length decoder for kept things' cells.
- `engine/page/scenarios.ts` is QA presets for memory and chaos tests (`engine/test/scenarios.mjs`).
- `engine/rules/living-city.mjs`, `statetree.mjs`, `stimulus.mjs`, `smart-objects.mjs` are the NPC lane's building
  blocks. The living-city vision is design talk only; meet them here only as surfaces other systems touch.
