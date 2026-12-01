# Verbs, loops, pacing and economies

Part of `game-design`. Sources in [../sources.md](../sources.md). Facts about our code are as of main f6c6b401;
the full lists live in [game-mechanics facts](../../game-mechanics/references/facts.md#page-mechanics).

## Verbs are the unit

Zimmerman: "Rather than asking what the game is about, ask what the player is actually doing from moment to moment
as they play." Schell's Lens of Emergence asks three things: "How may verbs do my players have?", "How many objects
can each verb act on?" and "How many ways can players achieve their goals?" Cook's skill atom is one verb's loop:
action, simulation, feedback, the player's updated model. So judge a feature by the verbs it adds and what each acts
on.

## Our verbs and which loops close

"Closes" means something reads the verb's result and gives the player a reason to do it again (Cook's loop), and
"for whom" says whether that loop exists in a shared world. Checked in code at f6c6b401.

| Verb | Where | Acts on | In a shared world | What reads the result today |
|---|---|---|---|---|
| Walk, run, jump, fly, chute | `engine/page/person.ts` (`AS_IT_IS`: pace 45 cells/s, jump 7.4 cells); a rule sets the numbers (`world.person`) | the body | the page moves its own body; the world judges blows | the EXPLORE map and the city; a rule's lines (`crossed`) and places (`near`). No goal of its own. |
| Drive | `engine/page/living.ts`, `engine/core/src/bodies/living.rs`; G summons a coupe (`summon.ts`, not in a shared world) | living things | the world moves them; `world.drive` for rules | stunts (`stunts.ts`: combo, multiplier up to `MAX_MULTIPLIER` = 5, banks after `GRACE_SECONDS` = 2.8 s, records in the browser) and delivery (`delivery.ts`: pay, then `selectOrBuyVehicle`, `buyUpgrade`). Both page-local; a shared world has no street life, so no near misses there. A rule's `crossed`, `arrived`, `broke`. |
| Blast | tools Hammer, Charge, Big charge (`blast` in `main.ts`, radius 5, 12, 32), Cannon, the Rocket's crater, fireballs | any cell; support decides what falls | yes, through `link.ts` (`blast`) | support, fire (with a spark) and debris. A rule hears `struck` when loose things meet a body, and `look` finds what changed. No event tells a rule that someone blasted; a page's blast shows only as a `blast` entry in `world.city`'s recent events (`shock` → `emitWorldStimulus` in `world.mjs`). |
| Burn | Torch (`ignite(4)`), fireball | cells whose material `burns` (`kinds.rs`) | yes (`ignite`) | fire spreads by the material table; what burns away is an edit, so what it held falls. No rule event. |
| Cleave | `engine/page/cleave.ts`; `CLEAVE_REACH` = 450 cells in `main.ts` | everything within 45 m along a cut | page only today (`cleft` in `main.ts` returns on `far`) | support: what is above the cut slides. |
| Build | Brick (`place` in `main.ts`), a rule's `world.build`; `build-tools.ts` has no caller yet | cells | yes (`edit`) | support; a rule's own builds answer `built`. |
| Wand spells | `engine/page/wand.ts`, `engine/page/spells.ts`: point, area, thing; colour, material, shiny, size, fireball | any cell or a thing's cells | yes (`edit`, `blast`, `ignite`) | the material table: a material spell changes weight, strength and burning at once. The most systemic verb we have. |
| Hold, throw | `engine/rules/holding.mjs`, `hands.ts` (G, T) | made things | shared worlds only | `held`, `thrown`, `landed`, `struck` for rules. |
| Weapons | `engine/page/combat-tools.ts` | cells, bodies, people | visuals only, except the Rocket's crater (`fight`, `knock` return on `far`) | ragdolls on a page alone. |
| Make by talking | the ask bar; `engine/make/maker.mjs` | a new thing in the world | yes (one edit), within the door's `LIMITS` | the shelf keeps it; a made car can be driven. Nothing asks the player to make more. |
| Write a rule | `write` in `engine/make/rules.mjs`; admins only in a lobby | the world's game | yes: rules are the one shared game logic | everything above that a rule hears, and its own `offer`, `show`, score and meters. |

What this shows:

- The shared world's only goal structure is rules. Stunts, delivery and tennis close their loops, but on one page.
- The destructive verbs (blast, burn, cleave) feed the material table and support, which is good systemic design,
  but no rule hears them happen (a blast reaches only the `world.city` snapshot). A rule that wants "knock the tower
  down" has to look. That is a gap for the workshop (rule 14), not a fault in the verbs.
- Making closes only as self-expression. Koster on ownership ("If they can build their own buildings … then you have
  ownership") says that is a real anchor; Cook's value chains say it is stronger when something downstream uses what
  was made (a made car you then race in a rule's course).

## Nested loops

Griesemer (interview, 2011): "you have a 3-second loop inside of a 30-second loop inside of a 3-minute loop that is
always different". He says "30 seconds of fun" was meant with "taking that 30 seconds of fun and playing it in
different environments, with different weapons, different vehicles, against different enemies". For us:

| Scale | Example today | Who supplies the change of context |
|---|---|---|
| 3 s | a drift, a blast, a spell, a throw | the page, at frame rate (feel.md) |
| 30 s | a stunt combo (banks 2.8 s after the last stunt), a delivery's drive to the door | page code, or a rule hearing events |
| 3 min | a delivery shift, a rule's round, the director's beat | rules and the director; San Francisco's places, hour and weather |

A rule's `tick` comes twice a second, so a rule can own the 30 s and 3 min loops but never the 3 s one.

## Skill atoms and burnout

Cook (2007): players are "driven … to learn new skills high in perceived value". The joy of mastering an atom comes
once; after it, a mastered atom must lead somewhere or it burns out. "Players are unable to predict the value of a
new skill more than a couple atoms down the chain." So a verb needs a visible next use within two steps. Early burnout
(a first atom nobody masters) cuts off everything after it: the first minute of a mode matters most.

## Loops and arcs

Cook (2012): loops build "wisdom"; an arc is "a broken loop you exit immediately", whose payload is mostly feedback,
and a business of arcs runs on a "content treadmill". The test: "What repeats and what does not?" For us, the eggs and
a director's one-off beats are arcs; they are welcome as long as a loop sits under them. A model writing beats is a
cheap arc supply, which is the reason to want loops under them, not more beats.

## Value chains

Cook (2021): picking up sticks in Cozy Grove was not fun until "the crafting, the decorating, the daily pacing
structures" existed; "the value of sticks was entirely driven by their utility in reaching future goals". A chain
ends in an anchor of motivation (self-expression, mastery, belonging). Check any new resource or collectable: name
the chain it feeds and its anchor.

## Experience goals and decisions

- Fullerton: player experience goals "are not features of the game but rather descriptions of the interesting and
  unique situations in which you hope players will find themselves". Her loop: set goals, prototype, playtest,
  evaluate against the goals, repeat.
- MDA: designers see mechanics → dynamics → aesthetics; players see the reverse. Its eight aesthetics (sensation,
  fantasy, narrative, challenge, fellowship, discovery, expression, submission) are a vocabulary for goals.
- Meier (reported by Leigh Alexander, GDC 2012): an always-first choice or a random one is not interesting;
  interesting decisions have tradeoffs and are situational, personal, informed. "The worst thing you can do is just
  move on" after a choice: acknowledge it. He cuts "probably a third of the things that we try, if not more".
- Where it does not fit us: a person's wish is their goal. Experience goals apply to what we build (a tool, the
  director, the shelf), not to overriding what someone asked for.

## Pacing: the director

Booth (Valve, AIIDE 2009), on Left 4 Dead:

- "Structured unpredictability": mobs of 20 to 30 every 90 to 180 s on Normal, 75 % behind the players; bosses from
  a shuffled deck with no repeats in a row.
- The director tracks each survivor's intensity and moves through Build Up, Sustain Peak (3 to 5 s), Peak Fade and
  Relax (30 to 45 s).
- "Algorithm adjusts pacing, not difficulty"; "Amplitude (difficulty) is not changed, frequency (pacing) is".
  "Constant, unchanging combat is fatiguing"; "Long periods of inactivity are boring".

Ours: `engine/make/director.mjs` asks the model for exactly this shape ("calm, building, a peak, rest. Never a peak
straight after a peak"), per person, at most 12 thoughts and readings a minute, and only while a model answers. What
does not carry over: Booth measures intensity from damage in a shooter; a creation sandbox has no damage, so the
director reads what a person did (built, struck, rode) from rule events. Its inputs are limited to what rules hear
(above): it sees a page's blasts only through `world.city`, and burning, cutting and building by hand not at all.

RimWorld (Brouard's analysis, 2019) adds three pacing narrators over the same systems: one world, different
storytellers. Our realm record could pick a director's temperament the same way; that is a design option, not a fact.

## Economies

- Koster's laws: without "ongoing expenditures, you will have Monty Haul syndrome, infinite accumulation of wealth".
  His UO note: a closed pool "fell victim to player hoarding": shirts hoarded, the bank "ran out of wool, and then
  couldn't spawn more sheep". Hence faucets and drains.
- Machinations (Adams and Dormans): pools, sources, drains, converters, traders, gates; Monopoly's buy-property
  loop is positive feedback, the toilet cistern negative. Dormans: positive feedback "magnifies early successes";
  avoid too much randomness in one loop.
- MDA on Monopoly: leaders "penalize players with increasing effectiveness"; fixes are subsidies, taxes or a constant
  drain.
- Koster: players "will decode every formula", and what they automate shows what is tedious.

Our faucets and their drains or caps today:

| Faucet | Cap or drain |
|---|---|
| Things made by a stranger | 6 a minute, 40 standing, 4,000,000 cells, within 1200 cells (`LIMITS`, `door.mjs`) |
| Rules | `RULES_MOST` = 16 a world (`run.mjs`); admins only in a lobby |
| Debris and bodies | the core's budgets (`rigid-bodies` skill) |
| Delivery money | spent on vehicles, upgrades, paint, lights (`delivery-ui.ts`); page-local |
| Stunt points | none: records, not currency, which is fine while nothing buys with them |
| Drawings by fal | `--draw-most` 40 a day by default (`guide/making.md`) |

A rule that invents money must also invent the drain, and world.keep holds at most 64 KB, so a rule's economy is
small by force. Tuning numbers inside an economy is `game-mechanics`'s.
