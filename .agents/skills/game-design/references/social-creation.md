# Social play, shared worlds and creation

Part of `game-design`. Sources in [../sources.md](../sources.md). Who decides what, in code, is
[game-mechanics facts: authority](../../game-mechanics/references/facts.md#authority). The transport is
`lobby-transport` and `seat-transport`; the door's code is `engine/door.mjs`; the rules sandbox is `quickjs-sandbox`.

## Players and populations

**Bartle** (1996): four kinds of player on two axes (acting on or interacting with; the world or other players):
achievers (points, levels), explorers (mapping, then how the world works), socialisers (other people; "The game is
merely a backdrop") and killers (imposing on others). They are an ecology: "too many killers will drive away the
achievers who form their main prey; this in turn will mean that killers will stop playing", and fewer explorers
means bored achievers.

For us: San Francisco serves explorers and socialisers before anything is built; stunts and delivery serve
achievers on one page; blasts serve everyone, killers included. A rule decides which of them a realm serves, so a
review of a realm's rules can ask which of the four it gives something to do, and who it hands to whom.

**Koster's laws** (as updated 2023), the ones that bind us:

- "Never trust the client. Never put anything on the client. The client is in the hands of the enemy."
- "Ideal community size is no larger than 250", and "administrative problems increase EXPONENTIALLY instead of
  linearly". Ours: `PEOPLE_MOST` = 256 bodies a world (`world.mjs`).
- "You're going to have violence done to people no matter what the facilities for it in the game are."
- Lambert: "A bored player is a potential and willing subversive."
- Ownership: "If they can build their own buildings, build a character, own possessions, hold down a job … then you
  have ownership." Making by talking is ownership by design.
- What players automate shows what is tedious; they "will decode every formula".
- Advancement: several ladders, easy switching, clear milestones ("having 600 meaningless milestones doesn't
  help").

**Grimes** (Valve, CS:GO economy): "In a multiplayer game, a big part of a good experience is provided by other
players." Design for what players give each other: a made thing others use, a rule others play.

**Spawn's question** for every shared game: "what happens to the other players when one of them wins."

## Who decides, and what that means for design

The facts (each in code, see facts.md):

- In a shared world `engine/world.mjs` runs the one core everyone sees; pages apply its records.
- A page moves its own player's body, because over a relay every step from the world would arrive late; the world
  still judges what strikes that body (a ghost box, `BOX` in `engine/rules/blows.mjs`) and tells the page the push.
- `engine/page/link.ts` forwards only `blast`, `ignite`, `ball` and `edit` asks. Weapons, carving, Cleave, ropes,
  stunts, delivery, tennis and the eggs act on one page.
- Rules are the only player-made game logic everyone shares, and only admins put them into a lobby's world.

What follows for design:

- A page-local mode is a single-player mode. Turning stunts into a shared contest means a rule (or `world.mjs`)
  that judges what counts, from what the world knows (`crossed`, `struck`, `world.things` speeds), not a page that
  reports its own score.
- A shared verb must be one the world can judge. If only a page can tell whether it happened (a page-only
  simulation such as GPU rubble), it cannot decide a shared outcome.
- Juice and forgiveness may stay on the page; outcomes may not. When a window must favour one player against
  another, the world decides it.

## Griefing in a world anyone can blast or rule

Schell's Lens of Griefing: "What systems in my game are easy to grief?", "How can I make my game boring to grief?",
"Am I ignoring any loopholes?" In a world of destructible cells, every verb is a griefing verb. What bounds it today
(`guide/multiplayer.md`, `door.mjs`, `serve.mjs`):

| Who | May |
|---|---|
| Everyone let in | read the stream, say where they are, talk, play what a rule offers (`act`, `pick`), drive only what they ride |
| Builders (everyone, or admins only, as an admin sets) | change the world by hand: blasts, fire, balls, bricks, made things, holding and throwing |
| Admins only | put in, change or take out rules; change the realm's record |
| Nobody | voice the world's people for a stranger (it would spend the host's model) |

- A stranger makes at most 6 things a minute, keeps 40 standing and 4,000,000 cells, within 1200 cells of where
  their page says they are (`LIMITS`).
- Another person's thing is theirs and an admin's to change, take out or pick up (`stranger` in `serve.mjs`).
- A stranger's blast, fire or ball that could reach another person's thing is refused ("that could damage someone
  else's thing", `protectedThing` in `serve.mjs`). An edit, or a blast without a spark, is judged by the box it
  reaches (a blast is refused wherever it is while another person's living thing stands); fire, sparked blasts and
  balls count as reaching every other person's thing, because they travel.
- What a rule built comes back out only where the cell is still what it made and nobody stands in or on it
  (`engine/rules/built.mjs`); a made thing is undone whole (`undo` in `engine/make/maker.mjs`).

The principles behind those choices, to keep when adding a verb:

1. **Bounded**: a quota per person, counted by who they are, not their connection ("joining again starts nothing
   afresh", `guide/multiplayer.md`).
2. **Attributed**: every made thing has a `by`; a verb whose result has no author cannot be policed.
3. **Reversible**: what can be done by one ask can be undone by one ask.
4. **Boring to grief**: harm with no audience and no lasting effect is boring. A realm that restores what was
   blasted, or a rule that turns blasting into a scored game with its own place, removes the payoff.
5. **The host decides**: admins set who builds. A realm is the host's, and its rules say what kind of place it is.

A new shared verb that skips any of these (no quota, no `by`, no way back, or acting on someone else's thing) is a
griefing tool, whatever it was made for.

## Creation: what Dreams, Spawn and LittleBigPlanet teach

**Dreams** (Media Molecule's docs and talks):

- "A remix is a new version of a creation which can be edited without affecting the original… Genealogy tells you
  the contents of a creation and its history, including any remixes."
- Logic for non-programmers is gadgets wired together, and a Microchip groups them so "you can snap it to your robot
  … and generally treat it as a unified object."
- Curation (Simpkins, 2021) looks for five things: realism, polish, novelty, functionality, heart; curators sort by
  New so the same creators are not always shown; events offer "a pumpkin to carve as well as a more ambitious
  project".
- *Ancient Dangers* postmortem: building the kit first "had previously led to playable content that felt somewhat
  compromised by the fact that the kit had come first"; creators needed "more trials and danger for the kits …
  contraptions, music, sound effects, enemies and hazards", not only art.

**LittleBigPlanet** (Reddy, 2009; process only): "We didn't start with a design document"; ideas were tried "via
code or pre-visualization", and "design documents often come together after you have tried something". The company
meant to stay at 20 people and grew to 31.

**Spawn** (its `llms.txt`, 2026):

- "Spawn is a place to make multiplayer games with Savi and play them in a browser. Describe your idea, try it, and
  change it together."
- "The world is a git repository, and the tree is the game"; "Most pushes reach the rooms in seconds". A push with a
  schema error is refused, naming the row, line and field.
- Starters (`3d`, `2d-top`, `2d-side`, `ui-game`, `3d-voxels`); a shared `ctx.random()` and `ctx.now()` so every
  client draws the same.
- Agents are first-class accounts that join rooms and read chat. An unlinked agent gets 3 worlds a day and 2 bodies
  at a time; every agent is held to 1000 distinct bodies a day, 60 body mints per token per 60 s and 3000 pushes per
  world per hour; none spends inference or GPU until a person links it, and then it rides that person's allowance.

## Ours, against them

| | Dreams | Spawn | Voxelwright |
|---|---|---|---|
| What is made | sculpts, gadgets, scenes | a game in a git tree | things of cells and rules, in one shared city |
| How | gadgets and wires, microchips | words to Savi, then code | words to the asker's own model (`maker.mjs`, `rules.mjs`) |
| Lineage | remix genealogy | git history | a made thing's `by` and `wish`; the shelf keeps the reply; no remix tree yet |
| Logic | the same gadgets | per-object scripts and `sim.js` | rules: one string in, wants out, checked by `obey` |
| Errors told to the maker | | the row, line and field | `refused` with why, and up to three retries in a trial world (`TRIES` in `rules.mjs`) |
| What could not be made | | | `CANNOT` lines to `cannot.jsonl` and `POST /world/gap` |
| Agents | | first-class accounts with caps | seats (`POST /world/join`), actors, minds voiced by someone's model |

Design consequences:

- **At once, then better.** Words the shelf knows are made with no model (`library.mjs`); new words stand first
  from a quick model and are replaced by the best model's version unless someone holds, moved or drove it
  (`best.mjs`). This is Gabler's "build the toy first" made into a pipeline: the player plays within a minute and
  the better thing arrives without asking. Keep both halves for anything new that is made by talking.
- **The first rule is one loop with a way out.** `FIRST` in `rules.mjs` asks for "the one loop that makes it a game
  with its way out (how what is against the player ends)" and leaves variety and polish to the fuller version. That
  is the loops rule applied to generated games; review a generated rule for its one loop first.
- **Playable first.** The shelf's nine kept things (`engine/make/kept`) and the realms that use them are our kits.
  Following *Ancient Dangers*, add hazards and contraptions with a playable example before adding more props.
- **The guide is the API.** A model knows only `GET /world/`. A new event or want reaches players' games only through
  its guide line, and models copy the guide's examples, so a guide line is design work: say what it is for, its
  limits, and how a game uses it. Spawn's errors name the field; ours should say why in words a model can act on.
- **The gaps are the backlog.** What models could not do is kept with who asked and what they wanted
  (`POST /world/gap`, `GET /gaps`). Read them before choosing what verb to add next: they are players asking.
- **Lineage is missing.** Dreams credits every remix. We keep `by` and the words, but a thing made from another
  thing, or a rule changed from another's, does not say so. Before remix becomes common, decide how credit travels.

## People's agents as characters

**Generative Agents** (Park et al., UIST 2023): 25 agents in a sandbox town.

- A memory stream with retrieval by recency (decay 0.995 per game hour), importance and relevance, equally weighted;
  reflection when recent importance sums past 150 (two or three times a game day); plans from the day down to 5 to
  15 minutes.
- One agent told to throw a Valentine's Day party led others, unscripted, to spread invitations and turn up.
- Believability (TrueSkill μ): full architecture 29.89; no reflection 26.88; no reflection or planning 25.64; human
  crowdworkers 22.95; no memory, reflection or planning 21.21.
- They "still exhibited instances of hallucination where they embellished their knowledge".

What we have: `world.think` and `world.read`, answered by someone's own model while the world is `voiced`, and
failing after 20 s; minds in `engine/mind`; seats for agents (`POST /world/join`); and the rule that "a model on
someone's own machine speaks as them, and that model never gets a say over the world" (`guide/living.md`).

Design rules for agents as characters:

- **Memory is what makes them people.** The ablation says memory, reflection and planning, in that order, carry
  believability. An agent with no memory of the player is a bark generator. A rule keeps at most 64 KB
  (`world.keep`), so memory must be summarised, as reflection does.
- **They embellish.** An agent's words are data. Act on its structured notes (`e.notes`), never on its words; the
  guide already says so for `thought` and `read`.
- **They spend someone's money.** Every agent thought is someone's model. Cap the rate (the director's 12 a minute),
  say who pays, and give a stranger no way to spend the host's model ("Nobody" in the table above).
- **They have no authority.** AGENTS.md: model output "cannot grant permissions, change audience or approve itself".
  An agent's character may persuade the player; it may not change the world except through wants a rule makes and
  `obey` checks.
- The living-city vision (real events, small talk, daily jobs, radio hosts) is out of scope for this skill.
