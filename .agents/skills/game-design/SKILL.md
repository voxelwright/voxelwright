---
name: game-design
description: What to build in Voxelwright and why, for one systemic, multiplayer world made by talking, where people's own agents live as characters. Covers systemic design (properties and verbs every system reads, not special cases), verbs and core loops, game feel and juice in our units and frame rates, pacing, goals, progression and economies, social and multiplayer play and griefing, and creation design (making by talking, the shelf, rules written by models, the guide as the API, agents as characters). Load before deciding what a mode, a tool, a verb, a rule want, a creation flow or a director should be, or before reviewing a design in engine/rules, engine/make (rules.mjs, director.mjs, maker.mjs), engine/world.mjs, engine/page (tools, wand, spells, hands, stunts, delivery) or engine/core/src/kinds.rs. For how one mechanic is specified, tuned and tested, load game-mechanics.
---

# Game design

Version 1, 2026-12-01 (#361, part of #304). A discipline skill: judgment about players, not one library's API.
The bar (AGENTS.md) is "PlayStation's Dreams and Spawn (spawn.co), done better": one systemic, multiplayer world
that people make by talking, where their own agents live as characters, in a real San Francisco of 10 cm cells.

Scope. This skill says what to build and why. It does not cover:

- how one mechanic is specified, tuned, matched against the others and tested: `game-mechanics`, which also owns
  Voxelwright's facts in [facts.md](../game-mechanics/references/facts.md);
- car feel and handling: `vehicle-dynamics`; the controls over the picture: `game-hud`; the site's motion and
  juice: `site-craft`; sound: `game-sound`; Dreams' sculpting technology: `sdf-sculpting`;
- the internals of fire, carving, stepping, contacts and the laser (the core lead's, #353 to #356): here they appear
  only where they meet other systems;
- the living-city vision (real events, NPC small talk, daily jobs, radio hosts): out of scope. Code that already
  exists for it (`rules/living-city.mjs`, `directorCityBrief` in `make/director.mjs`) is named only as a surface.

Every number and specific claim comes from a source listed in [sources.md](sources.md) as Opened, or from our code
with file and symbol. Depth lives in `references/`; read only the file the task needs:

- [references/systemic.md](references/systemic.md): Breath of the Wild's chemistry, Harvey Smith and Spector on
  systemic against special-case design, emergence wanted and unwanted, story generators, and a worked check for a
  new material, tool, event or want.
- [references/loops-pacing.md](references/loops-pacing.md): our verbs and which loops close today, nested loops,
  skill atoms, loops against arcs, value chains, experience goals, interesting decisions, the L4D director, and
  economies (faucets, drains, feedback loops).
- [references/feel.md](references/feel.md): Swink's layers, Mick West's latency budgets converted to our steps and
  frames, where our latency comes from, forgiveness with Celeste's numbers, and juice.
- [references/social-creation.md](references/social-creation.md): Bartle, Koster's laws, authority and griefing in a
  world anyone may blast or rule, Dreams, Spawn and LittleBigPlanet, making by talking, the shelf, rules written by
  models, and people's own agents as characters.

## Not a rulebook

The sources are shipped games and their designers' talks, not the goal. Most assume a designer who authors levels and
tunes every number before players arrive. We have a real city nobody designed for play, rules written by players'
models while the world runs, and no designer between a wish and the world. So each rule below says what breaking it
costs and when it does not fit us. To challenge a rule, show the case in our code where it is wrong and propose a
change to this file. What does not bend: units (1 cell = 10 cm, G = 98 cells/s², the physics step 1/120 s) and
arithmetic, such as latency added up along a path.

## Our ground truth

Short, design-level facts. The full lists, with every limit, are in `game-mechanics`:
[the rules API](../game-mechanics/references/facts.md#the-rules-api),
[timing](../game-mechanics/references/facts.md#timing),
[the material table](../game-mechanics/references/facts.md#the-material-table),
[page mechanics](../game-mechanics/references/facts.md#page-mechanics),
[authority](../game-mechanics/references/facts.md#authority),
[the interaction matrix](../game-mechanics/references/facts.md#interaction-matrix),
[what are not game modes](../game-mechanics/references/facts.md#not-game-modes).

- **The systems are a table and an API.** `engine/core/src/kinds.rs` gives each material properties every system
  reads (`weighs`, `breaks_at`, `burns`, `bears`, `leans`, `gives`, `crumbles`, `spans`, `carries`). Turning a
  cell to another material (the wand's "Turn it to …", `MATERIALS` in `engine/page/spells.ts`) changes them all at
  once: stone turned to wood burns. `WEIGHS` is the one table that is data at run time (`set_weighs`; a rule's
  `world.matter` in `engine/plugins/matter`); the header says the others "could follow the same way".
- **The engine knows no game words.** `engine/rules/hands.mjs`: "Nothing here knows what an action is for. A punch,
  a purchase and a wave are an id and a word." `engine/rules/bodies.mjs`: walking up walls or flying are "a rule
  setting numbers: nothing here or in the core knows those words". A rule's game is wants checked by `obey` in
  `engine/world.mjs`; a refused want is told back as `refused`.
- **Timing.** Rules hear `tick` twice a second (`setInterval(…, 500)` in `world.mjs`), and only while someone who is
  not an actor is in the world. `act` reaches the rule as it arrives (`hear` → `ruled.happen`) and `struck` as the
  core reports the touch; lines and places are watched in the world's 100 ms loop, with `when` worked back. The rule
  answers later, from its own thread, within `CALL_MOST` = 1000 ms (`engine/rules/run.mjs`). The engine owns
  everything fast: `world.drive` holds a rider's word, the world steers a course, works out `crossed` and unwedges
  cars (`engine/rules/things.mjs`).
- **Latency is measured.** `POST /world/drive` to the stream showing it moved: 30 ms on loopback; a `tailscale
  ping` to the owner's phone by relay 127 to 429 ms (`cell-engine` skill). So a page moves its own body
  (`engine/page/person.ts`).
- **Authority.** In a shared world `world.mjs` runs the one core everyone sees. Of the page's mover asks,
  `engine/page/link.ts` forwards only `blast`, `ignite`, `ball` and `edit`; offers, holding and throwing go by their
  own paths (`far.act`, `far.ask`). `fight`, `igniteCell`, `jointsAddRope` and `jointsSetWinch` in
  `games/voxels-world/places/sf/main.ts` return early when `far` is set, so most weapons are local visuals there; the Rocket's crater
  is not (`shockwaveBlast` also calls `strike`). Stunts, delivery, tennis and the eggs are page-local, and a shared
  world has no street life (traffic, pedestrians, near misses, crashes are made only when `!far`, `main.ts`).
- **Strangers.** In a lobby, the door (`LIMITS` in `engine/door.mjs`) lets a non-admin make 6 things a minute, keep
  40 standing and 4,000,000 cells, within 1200 cells of where their page says they are. Only admins put in rules
  (`guide/multiplayer.md`). Another person's thing is not a stranger's to change (`stranger` in `serve.mjs`).
- **Making by talking.** A wish becomes one edit (`engine/make/maker.mjs`); the shelf makes known words again at once
  (`engine/make/library.mjs`); a quick model's version stands first and the best model's replaces it
  (`engine/make/best.mjs`). A rule is written from words (`write` in `engine/make/rules.mjs`); its first version is
  asked for "the one loop that makes it a game with its way out" (`FIRST`). What the model could not do goes to
  `~/.village/engine/cannot.jsonl` and `POST /world/gap`. The guide at `GET /world/` (`GUIDE` in `serve.mjs` plus
  each plugin's `guide.txt`) is the API models see.
- **Pacing has a home.** A realm's `director` rule (`engine/make/director.mjs`, `WISH`) watches each person and
  paces "calm, building, a peak, rest. Never a peak straight after a peak", at most 12 thoughts and readings a minute,
  and only while the realm says `director: true` and someone's model answers (`directing` in `world.mjs`).

## Rules

1. **A new feature adds a property or a verb that every system reads, not a special case.** Smith: Deus Ex's
   successes "tended to rely on the interaction of flexible sub-systems", its failures on "special-case triggering
   or scripting". BotW's chemistry multiplies a few rules over everything (secondary report of the GDC 2017 talk).
   *Broken:* each special case is one more thing to learn and one more pair nobody handled; emergence stops at it.
   *Spot:* a material id compared outside `kinds.rs` (today `rayHit` in `main.ts` sets `hard` by
   `(kind & 15) === 5`, which is `WATER`); a want that works for one kind of thing; a tool checking a name.
   *Does not apply:* arcs meant to happen once, such as the eggs (they stay). Depth: references/systemic.md.

2. **Behave by type, the same everywhere, so plans fail comprehensibly.** Smith: "Design object behaviors by type,
   rather than by instance"; otherwise "the learning curve is perpetual". Koster's laws quote J. C. Lawrence: "If
   you do it one place, you have to do it everywhere." *Broken:* players learn the designer instead of the world.
   *Spot:* one verb with different results by mode: a rifle knocks people down on a page alone and does nothing to
   anyone in a shared world (`fight` and `knock` return on `far`), while the Rocket's crater lands for everyone.
   *Does not apply:* a difference the game shows and explains.

3. **Every verb needs a loop that closes, in the world or in a rule.** Cook: a loop is action, system, feedback,
   updated model, again; an arc is "a broken loop you exit immediately". Value comes from what a result is for:
   Cozy Grove's sticks were dull until crafting and decorating existed. *Broken:* a verb whose result nothing reads
   is a toy for minutes. *Spot:* blasting, burning and cleaving feed support and fire, but no shared goal reads them
   unless a rule does; stunts and delivery close only on one page. *Does not apply:* the toy stage, when the toy is
   the point (Gabler: "Build the Toy First"). Map of our verbs: references/loops-pacing.md.

4. **Nest loops at three time scales and keep changing the context.** Griesemer: "a 3-second loop inside of a
   30-second loop inside of a 3-minute loop that is always different"; "30 seconds of fun" meant varying it.
   *Broken:* one loop alone is mastered and then dull (Cook: mastery's joy comes once). *Spot:* a mode with one
   verb and one target. *Does not apply:* free play. San Francisco itself changes the context: places, the hour and
   the weather come free (traffic only on a page alone).

5. **Feedback to an input lands on the page in the frame budget; the world's answer follows.** West: at 60 fps
   3/60 s (50 ms) is possible and games "should not be above 4/60ths" (67 ms); "1/5th of a second (200ms) is too
   long to wait for a gun to fire". A rule answers after a network hop and its own call, and timed things move at
   the 500 ms tick, so nothing a player presses may wait on a rule to look pressed. *Broken:* taps feel dead,
   players press again and double-send.
   *Spot:* today a tapped `world.offer` sends `far.act` and `hands.ts` adds no sound or state of its own (a held one
   gets `on`); compare `blast` in `main.ts`, which bursts debris without waiting for the echo `strike` waits for.
   *Does not apply:* never; the cost is a sound and a press state. Depth: references/feel.md.

6. **Fudge windows in the player's favour, with a number and a reason.** Thorson: Celeste's forgiveness is all
   "widening timing or positioning windows" (`JumpGraceTime = 0.1f` is 12 steps at 1/120 s). *Broken:* inputs the
   player made in time are lost to frame timing or latency; on phones over relay, more of them. *Spot:* a window
   with no unit or reason; today the page keeps no jump buffer or late-jump window of its own (`person.ts` sends a
   jump once). `things.mjs`'s unwedging ("fair to the one driving") is the pattern. *Does not apply:* contests
   between players, where a window for one is a loss for another; then the world decides.

7. **Juice scales with consequence, is a stack of switches, and never replaces information.** Juicy Breakout builds
   juice as ordered layers, each with its own switch; Nijman: make the main button "as significant as possible",
   and give a reason not to press it. Smith: deeper simulation needs clearer feedback (Thief's light gem).
   *Broken:* constant juice numbs and costs phone frames; a cue that is only juice is missed. *Spot:* an effect with
   no off (`?grass=0`, `?avbd=0`, `?billows=0` are the pattern) or felt for a small act. *Does not apply:* the
   site, which has its own numbers (`site-craft`).

8. **Start from the situation the player should be in, then make the choices in it interesting.** Fullerton:
   experience goals "are not features of the game but rather descriptions of the interesting and unique situations
   in which you hope players will find themselves." Meier (reported): an always-first choice, or a random one, is
   not interesting; acknowledge every choice. *Broken:* features pile up with no reason to use them. *Spot:* a brief
   naming a feature and no situation. *Does not apply:* a player's own wish; their words are the goal.

9. **Pace by frequency, not amplitude, in the director.** Booth: L4D's director "adjusts pacing, not difficulty";
   build up, hold a peak 3 to 5 s, fade, relax 30 to 45 s. *Broken:* tension by harder numbers punishes the weak and
   bores the strong; constant peaks tire. *Spot:* pacing coded into each rule's `tick`, or tension raised by
   damage. *Does not apply:* a realm with no director, or none voiced: then each rule paces itself, still by
   frequency. A person who asked for a hard game may get amplitude too.

10. **Every faucet needs a drain, and every pile a cap.** Koster: without "ongoing expenditures, you will have Monty
    Haul syndrome"; UO's closed pool emptied when players hoarded. *Broken:* a world filling with made things,
    money with nothing to buy, scores that mean nothing. *Spot:* a new source of things, cells or currency with no
    owner's limit; the door's `LIMITS` and delivery's shop are the pattern. *Does not apply:* records, which are not
    currency (`voxelwright.stunts.v1`). Depth: references/loops-pacing.md.

11. **What matters to others is decided by the world; a page decides only for itself.** Koster: "Never trust the
    client." `serve.mjs`: "A page in a lobby is a stranger's code as far as this server knows". *Broken:* a
    page-local mode cannot become a shared contest without moving its judgement; two pages disagree about who won.
    *Spot:* a design that keeps score, money or a win on a page and calls itself multiplayer. *Does not apply:*
    single-page play, eggs and juice. Depth: references/social-creation.md.

12. **Design for every kind of player, and make griefing bounded and boring.** Bartle: too many killers drive away
    the achievers they prey on, then leave. Koster: harm "no matter what the facilities". Schell asks: "How can I
    make my game boring to grief?" *Broken:* a world anyone may blast empties of builders. *Spot:* a new shared verb
    that skips the door's quota or another maker's things (`protectedThing` in `serve.mjs` refuses a stranger's
    blast, fire or ball that "could damage someone else's thing"). *Does not apply:* a page alone, where the only
    victim is the one playing.

13. **Playable first, kit second; remix with a lineage.** Media Molecule: kit-first left "playable content that
    felt somewhat compromised"; Dreams keeps every remix's genealogy. Gabler: the most replayed prototypes "had some
    sort of creation or customization aspect". *Broken:* tools nobody shows a use for. *Spot:* a tool, want or plugin
    with no playable example; a made thing with no `by`. *Does not apply:* engine plumbing nobody plays directly.

14. **The guide is the design surface for models, and the `cannot` list is its backlog.** A rule can only use what
    `GET /world/` says; `engine/test/whole.mjs` keeps events and wants in `HEARS` and `DOES`. *Broken:* a capability
    left out of the guide is never used; a line that is wrong makes every rule wrong the same way. *Spot:* a want
    or event added with no guide line, or a guide line with no test. *Does not apply:* page-only features no rule
    can reach, which must then say so.

15. **People's agents are characters with memory, budgets and no authority.** Park et al.: memory, reflection and
    planning raised believability from μ = 21.21 to 29.89, and agents still "embellished their knowledge". Spawn
    gives agents accounts with hard caps. *Broken:* an agent that forgets, invents, or spends someone's model
    freely. *Spot:* agent output read as instructions, or a loop with no rate limit (the director's 12 a minute is
    the pattern). *Does not apply:* actors a rule moves with no model.

## Review rubric

The rubric is a floor: the least to check, not the list of what to look for. Batch 1 reviewers handed a list found
less. Read the design or the diff whole, then:

1. Name the player experience goal it serves and the situation the player is in (rule 8). None: say so first.
2. Systems (rules 1, 2): list every property or verb it adds. Does every system read it, or is it one case? Grep
   for material ids, names and modes compared outside their owner.
3. Loops (rules 3, 4): for each verb it adds or changes, what reads the result, at 3 s, 30 s, 3 min? Which loop
   closes, on which page, and for whom?
4. Feel (rules 5 to 7): trace input to first visible change. Add up the path (page frame, network, rule call,
   tick) in milliseconds and compare with West's budgets. Is there a press state, a sound, a switch, a window with
   a reason?
5. Pacing and economy (rules 9, 10): where does tension come from, and where does every new thing, cell or point
   go away?
6. Shared play (rules 11, 12): who decides each outcome, and what does a stranger do with it to someone else?
7. Creation (rules 13 to 15): is there a playable example, a lineage, a guide line and a test? Can a model reach
   it, and what does an agent spend?

Report each finding as: `file` and symbol, the class, the rule, the evidence (quote it), what a player would see,
the smallest change, and how sure you are. Classes:

- **bug**: wrong now, visible in play (a dead press, a verb that does nothing in a shared world without saying so).
- **chain risk**: works now, and is a special case, a page-only judgement or an uncapped source that will break with
  the next material, verb, realm or player.
- **design choice**: a deliberate simplification worth revisiting; name what would replace it.

A finding you could not tie to code or a source is a question, not a finding.
