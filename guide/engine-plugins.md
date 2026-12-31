---
title: Plugins, rules and realms
description: Rules are scripts anyone writes, run in a sandbox. Plugins are trusted engine code. Realms are worlds with their own record, kept by a server or built as a static page. How all three work.
---

A shared world (see [the engine](/engine)) changes while it runs, in two ways. A **rule** is a script anyone or their model wrote. It runs in a sandbox and can only ask the world for things. A **plugin** is trusted engine code from the checkout's `engine/plugins` folder. It adds something new that rules can hear or do, and it can draw on the page. Neither needs a restart or a page reload. A world with its own record is a **realm**: one server keeps many, each with its own rules, and a static page runs one alone.

## Concepts

- **Rule.** Source text of at most `SOURCE_MOST` characters, kept with the world under an id. It listens with `on(name, fn)`. The handler receives a copy of the world and returns what it wants done.
- **Want.** One thing a rule asks for, such as `world.actor(id, {...})`. Wants are data. The world process checks every field (`obey` in `engine/world.ts`, then the handler for that want) and refuses what is wrong. The rule hears `refused`.
- **Actor.** A body the world moves for a rule. Everyone sees it. See [living things and people](/living).
- **Guide.** The text served at `GET /world/`. It lists every event a rule hears and every want it may make, with limits. It is `GUIDE` in `engine/serve.ts` plus the `guide.txt` of each plugin that loaded. Models that write rules are shown this text, so it is the rule API.
- **Plugin.** A folder `engine/plugins/<name>/` with up to four files, below.
- **Realm.** A world with its own record. One server keeps many, each with its own file, rules and people, and one of them is home. A static page runs a realm of its own with no server ([below](#realms)).

## Where code runs

```mermaid
flowchart LR
  subgraph Proc["world.ts (one thread per world)"]
    Obey["obey: checks every want"]
    Does["does: name to handler"]
  end
  subgraph RuleThread["rules/thread.ts (one per rule)"]
    Box["rules/box.ts: QuickJS in wasm"]
  end
  Proc -- "event and a copy of the world, as a string" --> RuleThread
  RuleThread -- "wants, as a string" --> Obey
  Obey --> Does
  Plugin["plugins/&lt;name&gt;/world.ts"] -- "adds entries" --> Does
  Proc -- "stream frame PLUGGED" --> Page["page: plugins/&lt;name&gt;/page.ts"]
```

The world process never runs a line of a rule. It posts an event to the rule's thread and keeps its own clock. The answer comes back later as a message.

## Rules

Put a rule into a running world with one ask, then read how it is doing:

```sh
cd engine
node serve.ts --port 5741 --world ~/.village/engine/world/try.log   # then open /city?shared=1
curl -s -X POST http://127.0.0.1:5741/world/ask -d '{"by": "me", "rule": {"id": "greeter", "name": "A greeter", "source": "on(\"said\", (world, e) => world.actor(\"guide\", {name: \"Odile\", at: [700, 4009], say: \"Hello, \" + e.name}))"}}'
curl -s http://127.0.0.1:5741/world/rules   # running, calls, ms, what it got wrong
curl -s http://127.0.0.1:5741/world/         # the guide: everything a rule hears and may do
```

- **Changed while it runs.** Put again under the same id, a rule keeps its actors where they stand and what it kept in `world.keep`.
- **Kept with the world.** The asks that put a rule in and took it out are in the world's file. A world started again has its rules, each with its actors and what it kept (`<world file>.people.json`). Their `start` is told `why: "restart"`.
- **What a person types is something heard.** `e.text` and names reach a rule as text to match or to pass on, never as code.

The full list of events and wants is the guide itself. [engine/test/whole.mjs](https://github.com/voxelwright/voxelwright/blob/main/engine/test/whole.mjs) keeps most of them in `HEARS` and `DOES`, and fails a merge that takes one of those away. The table groups them.

| Area | A rule hears | A rule may ask | Lives in |
| --- | --- | --- | --- |
| Talk and time | `start`, `said`, `spoke`, `tick`, `near` | `actor`, `mark`, `gone` | `world.ts`, `plugins/gone` |
| Minds | `thought`, `read` | `think`, `read` | `engine/mind` ([living](/living)) |
| Bodies | `struck`, `landed`, `ride`, `crossed`, `arrived`, `broke` | `person`, `clock`, `throw`, `push`, `down`, `drive`, `seat`, `thing`, `line` | `engine/rules` |
| Hands | `act`, `pick`, `held`, `put`, `thrown` | `offer`, `show`, `give`, `take` | `rules/hands.ts`, `rules/holding.ts` |
| The world | `built`, `ground`, `seen` | `blast`, `ignite`, `build`, `ground`, `look`, `matter`, `paint` | `rules/blows.ts`, plugins |
| Living city | | `stimulus`, `social`, `smartObject` | `world.ts`, `rules/living-city.ts` |
| Sound | | `sound`, `music` | `plugins/sound`, `plugins/music` |
| Other rules and models | `asked`, `answered` | `ask`, `answer`, `make`, `write` | `plugins/ask`, `plugins/make`, `plugins/write` |
| Anything refused | `refused` | | `obey` in `world.ts` |

`world.people`, `world.near`, `world.residents`, `world.things`, `world.city` and `world.keep` are read from the copy each call gets. `world.city` carries a bounded read-only snapshot (`{now, heat, districts, witnesses, mood, smartObjects, recentEvents, directorBrief}`) from the world's `createLivingCity` coordinator, and the server exposes the same live state at `GET /world/city` and 0 ms Greet/Antagonize/Defuse/Intimidate/Apologize/Bribe interactions at `POST /world/social`.

### Rule offers on the page

When a rule calls `world.offer(...)`, `engine/page/hands.ts` maps each offer for this player to its requested yielded key or the next available `FREE` hotkey (`Y`, `Z`, `U` in `engine/page/keys.ts`) and registers the keyed offer dynamically in `engine/page/actions.ts`. Players can rebind those rule actions live under **Settings → Controls → Sandbox & Rules** (persisted in `vw.keybinds.v1` alongside standard bindings). Offers beyond the three `FREE` hotkeys are not dropped: they stay clickable in `[data-panel="offers"]` and remain usable via keyboard, mouse, and gamepad inside the **Quick Menu** (`K`, or `D-pad →` on foot).

### The rule sandbox

The limits are constants in `engine/rules/run.ts` and `engine/rules/box.ts`:

| Limit | Value | Where |
| --- | --- | --- |
| Rules per world | `RULES_MOST` = 16 | `run.ts` |
| Rule source | `SOURCE_MOST` = 65,536 characters | `run.ts` |
| Starting | `START_MOST` = 30 s to start and run its own text | `run.ts` |
| Memory | a WebAssembly memory with a maximum of `PAGES_MOST` = 512 pages (32 MB) | `box.ts` |
| Work per call | about 10 ms of interpreter steps (`ASKS` interrupt checks), then the call is interrupted | `box.ts` |
| Wall clock per call | `CALL_MOST` = 1000 ms, then the rule's thread is ended | `run.ts` |
| Answer size | `ANSWER_MOST` = 256 KB | `box.ts` |
| Kept memory (`world.keep`) | `KEEP_MOST` = 64 KB of JSON | `run.ts` |
| Failures | `STRIKES` = 5; a good call takes `MENDS` = 0.25 off. At the limit the rule is stopped. | `run.ts` |
| Actors per rule | `ACTORS_MOST` = 64 | `world.ts` |
| Wants per answer | `WANTS_MOST` = 64 | `world.ts` |

Nothing is bound into the interpreter: it has no timers, network, files or imports. One string goes in and one comes out. The memory limit is the WebAssembly maximum, not QuickJS's own setting, which a rule can outgrow. Interrupts count steps rather than time, so a busy machine does not stop a rule a quiet one would let run. The wall clock ends what the count does not see, such as a regex that backtracks. A stopped rule stays in the world's file and `GET /world/rules` says why. Putting it again starts it afresh.

### A model writes a rule

`engine/make/rules.ts` has the asker's own Claude Code write a rule from words, on their own machine:

```sh
cd engine
node make/rules.ts "a busker who plays when someone stops to listen" --world http://127.0.0.1:5741 --at 700,155,4060
```

1. The model is given the guide, fetched from the server each time, so it writes against what this build can really do.
2. It answers with the rule and with a list of what it could not do with what the engine offers. That list goes to `~/.village/engine/cannot.jsonl` and to the server (`POST /world/gap`). It is the input of [the workshop](https://github.com/voxelwright/voxelwright/tree/main/engine/workshop).
3. Before starting a trial world, `engine/make/rule-check.ts` runs an in-memory TypeScript 7 (`@typescript/native`) check against `engine/make/rule-world.d.ts` (the type description of `on`, `world`, people, things and every request in `does`, including bundled plugins). Clear mistakes — syntax errors, unknown names, unknown `world` members, misspelled known fields and missing required arguments — are all reported together with line numbers on the existing retry path in milliseconds, without waiting for a trial. Possible nulls and other type mismatches never refuse on their own (they are appended as short hints only when a rule is already refused), and neither does a global or a `world` member the rule makes itself or asks about first, since the sandbox runs both. The third and last try goes to its trial whatever the check says. When `@typescript/native` is not installed (such as in the packaged dedicated server), will not start or fails, the check logs one line and skips straight to the trial.
4. The rule is tried in a world of its own, with someone standing beside it who talks and walks. One that does not start, goes wrong or is slow is sent back with why, up to three times. After that the best one that kept running is put in, marked rough (one the engine stopped is refused).

`--change id` changes a rule that is there. The ask bar reaches the same writer through the helper's `/rule`, `/imagine` and `/realm`. A realm may also keep a rule under the id `director` (`engine/make/director.ts`), which watches how people play and stirs things up. The world lets it run only while the realm's record says `director: true` and someone's model answers for the world.

## Classical AI runtime

Alongside sandboxed rules, `engine/rules/` and `engine/make/` provide deterministic, zero-dependency building blocks for living-city NPC behavior:

| Module | Role |
| --- | --- |
| `engine/rules/statetree.ts` | Hierarchical StateTree (`createStateTree`) with event-driven transitions and scheduled per-state tick intervals for AI LOD, a typed per-actor Blackboard with dirty tracking, TTL expiry and bounded snapshots (`createBlackboard`), a Utility AI scorer with response curves and inertia (`evalCurve`, `selectUtility`), and `createCityNpcTree()` (`Routine`, `SmartActivity`, `WeatherShelter`, `ReactStimulus`, `Converse`). |
| `engine/rules/smart-objects.ts` | Tile-bucketed XZ Smart Object Registry (`createSmartObjectRegistry`) with reservation locks and lease expiry (`claim`, `release`, `sweepExpired`), MRU anti-repetition (`findBest`), city slot ingestion (`registerCitySlots`), player-made object registration (`registerMadeObject`), and geometric voxel scanning (`scanGeometricAffordances` for rain overhangs, waist-high cover and sittable ledges). |
| `engine/make/affordances.ts` | Pure-data affordance validator (`validateAffordances`, allowlisting `sit`, `shelter`, `browse`, `cover`, `spectacle`, `queue`, clamping coordinates inside bounds, capping at 8 slots and stripping unknown fields) and geometric + label auto-tagger (`inferAffordances`). |
| `engine/rules/stimulus.ts` | Spatial-hashed Acoustic & Visual Stimulus Event Bus (`createStimulusBus`) with propagation radius, voxel material wall attenuation (`rayAttenuation`), decay and deterministic divergent crowd reactions (`chooseReaction`: `flee`, `shelter`, `film`, `confront`, `call_help`, `glance`). |
| `engine/rules/sight.ts` | Line-of-sight engine (`sight`) with XZ spatial-hash bucketing, opt-in `actorToActor: true` NPC-to-NPC witness detection (default `false`), and per-actor LOD throttling (Ring 1 every `KEPT`, Ring 2 every `3 * KEPT`, Ring 3 skipped). |
| `engine/rules/living-city.ts` | Unified living-city coordinator (`createLivingCity`) wired lazily into `engine/world.ts` (~3.3 Hz tick cadence when active): auto-registers player-made `affordances` as Smart Objects, emits stimuli on blasts, crashes, shouts, and creations, serves `GET /world/city` and `POST /world/social`, and feeds `world.city` plus bounded `world.stimulus`, `world.social`, and `world.smartObject` wants. |

## Realms

One server keeps many worlds. Each realm is the same planet by the same rule, with its own file of what was done there, its own rules and people, a place where one arrives and a look of its own. Home is the world of `--world`, which `/world/…` and `?shared=1` mean.

```sh
cd engine
node serve.ts --port 5770 --world ~/.village/engine/realms/try/home.log --idle 300
curl -s -X POST http://127.0.0.1:5770/realms -d '{"by": "me", "name": "A grey dawn", "arrive": {"at": [9000, 4070], "yaw": 1.57}, "look": {"hour": 6.2, "rain": 0.3}}'
curl -s http://127.0.0.1:5770/realms
```

Then `/city?realm=a-grey-dawn` is a page in that realm.

| Fact | Value |
| --- | --- |
| What a realm is | Its file of asks. The `realm` asks in it say its `name`, `about`, `arrive` (`{at, yaw, pitch}`, cells and radians) and `look` (`{hour, rain, grade, tint}`). |
| Where the files are | `--realms dir`, by default `<world file without .log>.realms` |
| Routes | `GET /realms`, `POST /realms`, `GET` and `DELETE /realm/<id>`, and `/realm/<id>/world/…` for everything `/world/…` is |
| A process each | Started when first asked anything. Stopped after `--idle` seconds (300) with nobody reading its stream and nothing moving. |
| Most realms | `REALMS_MOST` = 64 kept, `AWAKE_MOST` = 16 awake (an idle one gives way) |
| Taken out | `DELETE` moves the file aside, never destroys it. Home cannot be taken out. |
| Lost when it rests | Bodies in seats, actors and what rules kept, as on a restart |

A realm's `look.hour` is the hour for everyone in it: the town's residents are out by it in the world process and on every page. A page steps between realms without reloading (`engine/page/realms.ts`), through a portal (`engine/page/portal.ts`) or the realm wheel (`engine/page/wheel.ts`).

<Warning>
Nobody is asked who they are. Whoever can reach the server can make a realm and take one out. Every realm route refuses a request whose `Origin` is another site's, as `/world/…` does.
</Warning>

A static page also has a realm of its own, with no server: a `realm.json` that the build puts into the page (typed as `Local` and `Rules` in `engine/page/local.ts`). Its `rules` say whether a visitor may use models, make things or join lobbies. San Francisco's is [engine/sf/realm.json](https://github.com/voxelwright/voxelwright/blob/main/engine/sf/realm.json).

SF owns the choice to offer **Powered Strike**. In `games/voxels-world/places/sf/main/`, `tools-api.ts` adds the tool only for a local solo development session with `?poweredStrike=1`. Public builds and shared sessions ignore the flag. The adapter in `local-strike.ts` connects input and the [page's mover bridge](/engine-page#edits-and-worker-recovery) to the reusable contact logic in `kits/combat/powered-strike.ts`. The kit can run its motion tests without loading SF. Tests that need the SF tool or bridge live in `games/voxels-world/test/`. This leaves the realm rules and plugin API unchanged.

## A plugin

`engine/plugins.ts` defines the form. `found` reads the folder and `plugger` loads it into a world process.

| File | Contract |
| --- | --- |
| `world.ts` | `export default (world) => ({ does, dropped, state, close, recored })`. Each entry of `does` is `name(rule, want, now, wrong)`, and a rule calls it as `world.<name>({...})`. Treat every field of `want` as a stranger's. The return value is ignored. To refuse, call `wrong(why)`: the rule hears `refused` and `GET /world/rules` shows the reason. A throw is caught and reported the same way. `recored` is called after the core is swapped. One file: it may import engine modules, but no file from its own folder. `world.ts` and `check.ts` work too, never beside their `.mjs`. |
| `page.ts` | Optional. `export default ({ engine, link }) => ({ state, once, close })`, typed as `PagePlugin` in [page plugin types](/plugin-types). Register a draw callback and optional depth-writing `world` callback together in `engine.draws`. Remove the named pass in `close` ([drawing from a page plugin](/render-passes)). |
| `guide.txt` | The plugin's lines of the guide. No blank lines, no lines in capitals only, and no lines that start with `GET` or `POST`. At most `GUIDE_MOST` characters. |
| `check.ts` | Its check against a real server, built on `engine/test/plugkit.mjs`. |

The `world` argument holds the doors a plugin may use: `builds`, `core()` (call it each time, because the core can be swapped), `folk`, `living`, `hasRule`, `during`, `duringMeta`, `lookRange`, `text`, `tell`, `release`, `look`, `stand`, `tall`, `happen`, `hear`, `pages.state`, `pages.once` and `was`. `pages.state(v)` reaches the page side's `state` on every page, including pages that join later. `pages.once(v)` reaches only pages there now. A plugin that needs another door adds it to `doors` in `engine/world.ts`.

A folder name must match `NAME`: a lower-case letter or digit, then up to 23 more of those or dashes. Each entry of `does` must match `DOES`: a lower-case letter, then up to 23 letters or digits. A plugin may not take a name that the engine or another plugin already has. When a new version fails to load, the old one stays and `GET /plugins` says why.

`engine/plugins/gone` is the smallest complete example: a small `world.ts`, a one-line `guide.txt` and a check. `engine/plugins/look` is the example the workshop's sessions follow.

## Loading while the world runs

1. Change a folder under `engine/plugins`.
2. `node plug.ts --port PORT` (in `engine/`) sends `POST /plugins/look`. The request carries nothing; the server reads its own folder again. With `--at <checkout>` it first brings that checkout to `origin/main`, or only its plugins folder when main changed more than plugins.
3. Each world process imports each changed `world.ts` by the hash of its text, passes the old version's `state()` to the new one as `was`, and swaps the entries of `does`.
4. Pages get a `PLUGGED` frame on the stream and import `/plugins/<name>/page.ts?v=<hash>`.

No request, rule, model reply or typed text can become a plugin. Plugin code comes only from the checkout the server runs.

For compatible changes, build [the core](/engine-core#check-a-change) with `npm --prefix engine run core`, then send `POST /core/look`. Check `error` and `worlds[].error` first: a server on [rebuilt buildings](/hosting#rebuilt-buildings) refuses every other core. If any realm failed, `changed` stays false and the server keeps its previous build identifier. On a retry or rollback, the server swaps only awake realms running a different build. The others keep their moving bodies and page receipts. The response lists only the attempted swaps in `worlds`. After a successful server-wide update, repeating the request with the file unchanged returns fresh `pages` counts without another swap.

At startup and on each look the server hashes one copy of the file with SHA-256. A waking realm waits for a rollout in progress and starts from the last build accepted across the server. Every awake realm records its build, even before its first swap. On rollback the server checks each record before deciding the file is unchanged.

A shared page gets its realm’s build hash in the HTML and fetches that version for itself and its workers. The server retains the last server-wide build and the builds still running in awake realms. A retired URL returns HTTP 410. If the build disappears during startup, the page asks the realm for its current hash and tries the new version once. Each pinned module download and the lookup have separate 12-second timeouts covering headers and response bodies. The stream announces the running build on join and on each successful swap. When a portal opens, the destination buffers its latest announcement until the player crosses. A disconnected destination cannot take over the current stream or apply a buffered update. The player can open the portal again. A page already running that build can confirm it without reinstalling it. A portal crossing still queues replacement sectors if the preview used a different module. The on-foot worker clears its fallback flag only after a successful simulation step from the replacement.

Each count covers live streams that received the latest notification. A silent reader stays `unconfirmed`. A streaming page missing nearby tiles reports `retrying` and keeps the previous core active. It tries again at the player’s current position after half a second, doubling the delay up to 15 seconds. A new realm notification cancels the wait. A manual reload has 12 seconds to complete. With the solo shop window experiment enabled, the page rejects a replacement that cannot track display cuts or retire grouped shop edits. The current page core remains active. If it fails or times out, a waiting realm update rechecks terrain at the current position. The page releases retired cores without asking them to unload tiles. A page reports `failed` if it rejects the build, or `applied` when it installs the new core and tells its workers. Rebuilding the visible sectors can take longer. Reports use a receipt unique to the stream and build, so a late reply cannot confirm another update. After a network failure or a temporary server error, the page resends the same report without reinstalling the core. A new result or notification supersedes any pending retry. Closing the stream or leaving the realm cancels pending reports and prevents any unfinished installation from replaying edits or replacing the core. Returning to the same address opens a new stream.

Check `pages[].workers.sectors` and `pages[].workers.shadow` for the builds the terrain workers and on-foot worker actually loaded. Each counts pages by build hash. A page can report `applied` while its workers still show an older build, `pending` or `mixed`. Other entries include `idle` for no worker, `failed` for an unsuccessful load and `unknown` before any worker report. Each update has a sequence number so a late retry cannot replace newer results.

The workers start on the pinned module. The page and workers reuse cooked terrain only with the build that prepared it. A different build reads the original tile data and infers wall colours for itself. Both forms share the cache budget. After three consecutive failures on the current build the terrain pool retires together and tries the stock file independently. Late replies from the previous build cannot count toward those failures. The on-foot worker can also fall back after three losses. If the current on-foot worker reports a failure from an earlier step, the page replaces it and ignores the outdated pose. When the page can hash the stock file and it matches the rejected build, it backs off before trying again. A worker reports the module it prepared, using `stock` for an unversioned default and `other` for a custom URL.

A fine terrain tile can arrive before its kerb survey. The cook worker receives the place's rules and copies of the bridge and kerb data, so the other workers retain their buffers. A cooked tile keeps the original land cover and elevations. Its optional `FIT1` section holds what the rules, the generated buildings and the kerbs make of the tile: the ground of the lots, the sidewalks and the driveways. A core with the same rules and survey replays it in one or two milliseconds. A late survey, other rules or a change to the building lots triggers a new fit, and so does a landmark within 20 m of the tile. In a city of generated buildings a fine tile waits for its kerbs before it is cooked. When testing a replacement core, include both load orders and a restored tile in the `tile-sharing` check.

For [paged brick storage](/cells#paged-sf-bricks) (now universal across SF, generated towns, and the standalone player, `#1876`), reload the page after replacing the Wasm core. The mutable worker and its page projection must use the same build. Switching to Studio ends the worker. Returning to the street starts a fresh worker and restores the saved edits. If the worker faults or stops answering for 20 seconds of visible play, the page also reopens the world from its saved edits, cancels the player's rockets still waiting for an answer, sends its other waiting writes to the new worker, and stops after three reopenings within two minutes or three in a row with no answer ([how sectors reach the GPU](/engine-page#how-sectors-reach-the-gpu)).

## Check a change

```sh
cd engine
node plugins/gone/check.ts     # one plugin's check
node test/plugged.mjs           # every plugin's check; a world side with no check fails
node test/rules.mjs             # rules run, change while running, survive a restart, stay in their box
node test/rulewrite.mjs         # a rule written from words, with kept replies and no model
node test/rule-check.mjs        # static rule type check, world.d.ts parity with does, and missing-package fallback
node test/realms.mjs            # realms start, rest, survive a restart and stay apart
node ../games/voxels-world/test/frame-worker-fixes.mjs # retry missing tiles and supersede a pending reload
node test/whole.mjs             # every event and want is still in the guide
node test/ai-statetree.mjs      # StateTree, Smart Objects, affordances, stimulus bus and upgraded sight
node test/world-living-city.mjs # live serve.ts + world.ts living-city API, blasts, social barks and rule wants
```
