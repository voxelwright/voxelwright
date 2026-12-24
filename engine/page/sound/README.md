# page/sound: the sound engine

The sound engine plays recorded and generated samples alongside live synthesis. Samples in `ai/manifest.json` cover music, ambience and many built-in effects. A **patch** describes what is struck, plucked, blown or rubbed. `dsp.ts` is the AudioWorklet that synthesizes patches for instruments, rules and fallback sounds.

The concepts, the patch form, the signal chain and how sound is judged are in [guide/sound.md](../../../guide/sound.md). The sources and measurements behind it are in the [game-sound skill](../../../.agents/skills/game-sound/SKILL.md).

**Two rules hold in every file here.** A patch is data and is never run: `patch()` in `patch.ts` is its only reader and refuses anything outside the form. The combined Web Audio output is capped at `CEILING` (−1 dBFS).

## Files

| File | What it does |
| --- | --- |
| `patch.ts` | the patch form: `patch()` checks one, `sounds()` checks a thing's set of sounds, `compile()` turns a checked patch into numbers for the synthesiser |
| `dsp.ts` | the synthesiser (`Synth`): voice pools, beds, the room, the buses and the ceiling. No runtime imports, so the same file is the page's worklet (`village-voice`) and what the checks render in Node. It also holds `VehicleAcoustics` (cabin FIR/tail and moving-wall Doppler image sources, tuned to ≤2.7 dB comb coloration) and `EngineLoops` (the `village-engine` worklet playing phase-aligned car loops with 4-point Catmull-Rom cubic interpolation, #715) |
| `sim-engine.ts` | with Settings → Engine sound → Simulated (`ai.simEngines`, switchable live) or `?engines=sim`, chooses the driven car's simulated engine (`engineFor`, by name), cuts its loops out of the decoded file for `village-engine`, and sends it the rpm, throttle and level (#715) |
| `live-engine.ts` | the driven car's engine simulated live (#2503, the Richter K3 first): picks it by name, loads `page/engine-sound.wasm` (`core/engine-sound`) for the `village-live-engine` worklet in `dsp.ts` (`LiveEngine`), and sends it revs, pedal, level, gear changes and pops. If the wasm will not run, `sim-engine.ts` plays instead. Checked by `test/engine-live.mjs` |
| `sound.ts` | `sound()`: the audio context, the unlock on the first gesture, `play()`, `hold()`, `hear()`, user Master/SFX/Music volume & mute scaling, tab-hide suspend, and the shared `-1 dBFS` master ceiling merging `dsp.ts` and `ai.ts` |
| `audio-prefs.ts` | persists Master, SFX, and Music sliders plus quick Mute state (`vw.audioPrefs.v1`) via `save.ts` |
| `ai.ts` | the recorded and generated sample loader and Web Audio mixer: replaces place music, car radio FM stations, ambient/vehicle beds, and built-in SFX when `ai/manifest.json` is present, with seamless fallback to `dsp.ts` |
| `world.ts` | `hearing()`: turns what the page knows (tools, blasts, the solver's report, weather, steps, the driven vehicle, rules' sounds) into plays and bed levels each frame, and picks the place's music |
| `environment.ts` | maps player foot contacts to surface samples and drives splashes, passing cars/trams/trains/trucks, dog barks, thunder, recorded vocal reactions and location-dependent ambience (city, crowd, playground, park, night, falling water and pier boat idle) |
| `mixer.ts` | the racing mix: four priority tiers (player, world, radio, city) ducked and dulled by five race flags, with attack and release; pure numbers, no allocation, handed to `dsp.ts` (`DUCK`) and the sample layer by `sound.ts`. Checked by `ears/race-mix.mjs` |
| `radio.ts` | the car radio's stations, ducking and station memory, and the pass-by whooshes heard driving fast |
| `kinds.ts` | the world's own patches: `HIT` and `BREAK` for each of the core's materials, `WORLD` for steps, blasts, tools, vehicle foley, and damped body/car impacts (`bodyBump`, `carBump`, `carCrunch`) |
| `likes.ts` | `LIKES`: the small kept set of sounds a rule can ask for by a word (`bell`, `drum`, `horn` and others) |
| `things.ts` | `played()`: a made thing's own `hit` and `break`, and taking up a thing with a surface to play it |
| `surface.ts` | an instrument's surface form and `surface()`, its only reader |
| `instrument.ts` | `playable()`: draws a surface as SVG and plays it by keys, mouse and touch |
| `instruments.ts` | the three kept instruments: guitar, ocarina and piano |
| `voice.ts` | a voice for what people say, being tried: `babble` in the synthesiser or the browser's `speech` |
| `brief.ts` | what a model is told so that it can write a thing's sounds, and how its reply is read |
| `tap.ts` | a worklet that passes sound through and posts what passed, for checks and recordings |
| `lab.html`, `lab.ts` | the listening lab: every sound played by hand, with a scope, the audio thread's cost, and a box for a patch of your own |
| `music/rules.ts` | the named rules a pattern of music is scored by |
| `music/compose.ts` | the moods (`MOODS`, and the radio's `RADIO_MOODS`), modes and the search that composes a section |
| `music/worker.ts` | composes sections off the main thread |
| `music/conductor.ts` | plays sections on the audio clock, a layer at a time, and hands over between places at a bar line |
| `music/perform.ts` | turns a section into timed notes, for the conductor and the checks alike |
| `kept/` | seven model-written sounds kept as data (kalimba, theremin, steel drum, church bell, wind chime, vase, rubber duck); the checks read them and run no model |

## Listen

The engine's server strips the TypeScript types and serves this folder as it is on disk, so there is nothing to build for the lab:

```sh
cd ../..
npm run serve
```

Open `http://127.0.0.1:5740/page/sound/lab.html` and tap anywhere to start sound.

In the game page, `?sound=0` turns sound off, `?audio=ai` (default) or `?audio=synth` switches between recorded and generated samples (`ai/manifest.json`) and the procedural AudioWorklet fallback, `?music=1` turns the place's music on, `?radio=` picks the car radio's first station (`0`, `1` or a station's id), and `?voices=babble` or `?voices=speech` gives a voice to what people say in a shared world.

The [recorded packs](../../sound/packs/README.md) can be rebuilt from the original ZIP archives. The finished game carries the Sonniss city beds, passing vehicles, thunder, and material impacts in a single recording bundle. To audition the build inputs on the loopback server, run `node engine/serve.mjs --recorded-sound` from the repository root. Surface footsteps, landings, and the new environmental one-shots stay quiet as their clips load.

To generate or import AI audio assets into `engine/page/sound/ai/` (Google AI Lyria 3 for music/radio + fal.ai ElevenLabs SFX v3 for beds/SFX):

```sh
cd ../..
node sound/generate-ai-audio.mjs --provider fal --dry-run
node sound/generate-ai-audio.mjs --provider fal
GEMINI_API_KEY=... node sound/generate-ai-audio.mjs --provider gemini --only music,radio
node sound/generate-ai-audio.mjs --import /path/to/flow-music-exports
```

To browse every sound, bed, place music track, and FM radio station interactively — inspect prompts/configs, quickly regenerate with same or tweaked settings, upload local audio files or import from links, audition A/B drafts before saving, and add/remove radio tracks or create new FM stations — launch the local Audio Workbench:

```sh
cd ../..
npm run audio   # opens http://127.0.0.1:5750 (also mounts Streamable HTTP MCP at POST /mcp)
```

The `voxelwright-audio` MCP server (`engine/sound/workbench/mcp.mjs`, configured in `.mcp.json`, `.claude/settings.json`, `.codex/config.toml`, and `.agents/plugins/voxelwright-audio/`) exposes all of these operations to AI agents and syncs live with an open workbench browser tab via SSE.

To ask a model for a thing's sounds, or to stand a kept instrument in a shared world:

```sh
cd ../..
node voice.mjs "a kalimba" --out kalimba.json
node instrument.mjs piano --world http://127.0.0.1:5764
```

## Check

```sh
cd ../..
node test/sound.mjs     # the synthesiser in Node: materials, force, size, tuning, the form, the ceiling, cost
node ../games/voxels-world/test/sound-audit.mjs # Node: volume sliders/mute, tab-hide pause, iOS unlock, elevated footsteps, sirens & loop cleanup
node test/music.mjs     # the rules, the search and the handover between places
node test/judged.mjs    # the sound judge (needs uv; see ../../ears/README.md)
node test/heard.mjs     # the real page in Chrome, its sound tapped and measured
node test/played.mjs    # the instruments in the lab, with real keys and touches
node test/radio.mjs     # the radio's stations and whooshes in Node, then driving in Chrome (--node-only)
node test/ai-audio.mjs  # Google AI Lyria 3 generator/importer + browser Web Audio replacement, spatialization & ceiling
node test/audio-workbench.mjs # Audio Workbench library, HTTP API, stdio & HTTP MCP, radio CRUD, and Chrome UI
```

`npm run check` in `engine/` runs all of these. A rule's sounds are checked by `node test/sounded.mjs` and `node plugins/sound/check.mjs`. No check can say whether a sound is good to hear: use the lab.
