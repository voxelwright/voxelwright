# Recorded sound packs

Repeatable metadata catalog and audio extraction pipeline for locally downloaded recorded sound packs ([#648](https://github.com/voxelwright/voxelwright/issues/648), [#860](https://github.com/voxelwright/voxelwright/issues/860)).

## Source packs & license boundary

| Pack | Archives in `~/Downloads/` | Raw WAVs | License |
| --- | --- | --- | --- |
| Nox Sound Essentials Series | `Essentials_Series_NOX_SOUND.zip` | 1,644 | CC0 |
| Sonniss #GameAudioGDC Bundle 2026 (Part 9) | `Sonniss.com-GDC2026-GameAudioBundle1of5..5of5.zip` | 347 | Sonniss GDC 2026 EULA |

The inventory lists 1,991 WAVs by library, archive, size and CRC. The inventory describes branded vehicle takes by archetype and the extractor resolves them by archive, CRC and size. It reads the ZIP directory without unpacking it. The build streams selected WAVs into a temporary folder, processes them and removes the folder.

[Nox Sound Essentials](https://nox-sound-design.itch.io/essentials-series-sfx-nox-sound) is CC0. The [Sonniss GDC licence](https://sonniss.com/gdc-bundle-license/) allows synchronized use in finished projects and restricts separate distribution of the effects, including edits. New Sonniss cuts live in the ignored local build inputs and the team's private deployment media release. The San Francisco build embeds them as one content-hashed game asset through [game-bank.mjs](game-bank.mjs).

## Rebuild and check the world mix

From the repository root, with FFmpeg and Python 3 available:

```sh
node engine/sound/packs/inventory.mjs
node engine/sound/packs/build-world.mjs
node engine/sound/packs/build-world.mjs --verify
node engine/sound/packs/build-world.mjs --local
node engine/sound/packs/build-world.mjs --local --verify
node engine/test/ai-audio.mjs --local-packs
node engine/serve.mjs --recorded-sound
```

Archives default to `~/Downloads` and both build commands accept `--downloads <folder>`. Pass cue names or bed names such as `world_step_wood` or `bed:rain` to rebuild or verify a subset. The local server uses the overlay at `http://127.0.0.1:5740`. The realm build reads the processed overlay from the local build folder or the directory in `VOXELWRIGHT_RECORDED_SOUND`. Public shipping checks for all of the Sonniss takes inside the assembled game.

[world-cues.mjs](world-cues.mjs) selects the recordings and [world-levels.json](world-levels.json) records the replaced mix levels. A cue's `filter` is an ffmpeg audio filter for the decode: the alarm's cuts its deep half away. One-shots use the loudest 50 ms RMS, and beds use whole-loop RMS. The builder splits long recordings at spaced energy rises or peaks, fades one-shot edges, and crossfades the end of each bed into its start. Decoded verification checks starts, loop joins, level and the −1 dBFS ceiling. Peak-limited one-shots may sit up to 6 dB below the reference level. Each new manifest entry records the source pack and ZIP CRCs. Clip names include a content hash so a failed build leaves the current manifest pointing to its original bytes. A successful rebuild removes superseded clips. Reload an open local game after rebuilding the overlay so it fetches the current manifest. Building only overlay cues leaves the bundled manifest alone.

The world builder streams long takes into a 20 ms RMS envelope and decodes only the selected cut windows into full audio buffers. The world builder, AI generator, audio importer and combat extractor share a manifest publication lock. Generation rechecks cue ownership after provider calls and keeps edits made during the wait. Imports and combat extraction stage their clips before taking the lock and publish only the entries they changed. Imports also retain pack provenance for effect variations they keep. If a publisher was forcibly stopped and the lock remains, check that no writer is active before removing the `.manifest-write-lock` directory in the reporting bank.

The bundled bank has eleven footstep surfaces walked and six of them run, a palm, a shoe's push, a slide's scrape, cloth and a man's effort for the moves over things (#2498, [move-sounds.ts](../../page/move-sounds.ts)), eight landing variants by surface, splashes, exertion and laughter, surface impacts, door, ignition, engine stop, handbrake, electric window, seat belt, trunk and wiper foley, and recorded rain, wind, fire, surf, engine, park, night and falling-water beds. The San Francisco build adds Sonniss city day and night, crowd and playground chatter, idling boat engines at the piers, passing cars, trams, trains and freight trucks, gravel skids on loose ground, dog barks, thunder, a showroom's alarm, a phone's ring, and concrete, steel and glass effects. Park, playground and night beds follow green spaces and time of day, crowd chatter follows nearby sidewalk pedestrians, boat idle follows pier proximity, and the falling-water bed follows proximity to a water feature. The engine and high-RPM recordings serve the shared engine mix when a per-car simulated engine is unavailable or disabled.

The car horn is the Nox exterior take. It is a short tap, so the builder repeats its steady middle (`sustain` in [world-cues.mjs](world-cues.mjs)) and writes `loop` points into the manifest; the player holds that loop and traffic honks play a short piece of it. `--verify` fails if the loop does not meet itself where it wraps. The synth pair sounds only while the clip is still loading, or under `?audio=synth`.

The new environmental one-shots stay quiet while their samples load. Tyre squeal on asphalt, turbo whine and the electric-car pedestrian alert, specialized vehicle chimes, tennis and other sport effects, underwater ambience, distinct break sounds per material, intelligible dialogue, and modern gunshots and shell drops still use existing generated, synthesized or speech sources where neither pack has a fit. Both Sonniss skid takes were checked for tire squeal: one is on gravel and the other is a motorcycle start-and-stop run. Synthesized cues remain gaps in the launch sound audit.

## Rebuild the existing combat mix

```sh
node engine/sound/packs/extract.mjs --dry-run
node engine/sound/packs/extract.mjs --cue npc_hit_male
node engine/sound/packs/extract.mjs --verify-only
```

## Extracted cues (Combat Phase 2A, #860)

All 17 cues are registered in [ai-catalog.mjs](../ai-catalog.mjs) (`PACK_SFX_CUES`, `PACK_SFX_ITEMS`) and [manifest.json](../../page/sound/ai/manifest.json) with decoded MP3 peak strictly `<= -1 dBFS` (`0.891` linear) and onset latency `< 5 ms`:

| Cue ID | Variations | Pack source | Role |
| --- | --- | --- | --- |
| `sfx/npc_hit_male` | 4 | Nox (`Voice_Essential_Male/Voice_Male_Hit`) | Short male vocal hit grunts |
| `sfx/npc_hit_female` | 4 | Nox (`Voice_Essential_Female/Voice_Female_Hit`) | Short female vocal hit grunts |
| `sfx/npc_pain_male` | 4 | Nox (`Voice_Essential_Male/Voice_Male_Pain`) | Male vocal pain reactions |
| `sfx/npc_pain_female` | 4 | Nox (`Voice_Essential_Female/Voice_Female_Pain`) | Female vocal pain reactions |
| `sfx/police_shots_fired` | 2 | Sonniss (`Epic Stock Media - AAA Game Character Police Officer`) | Close-mic & radio-filtered `"Emergency! Shots fired! Need backup!"` callouts |
| `sfx/headshot_dink` | 3 | Sonniss (`HD Game Materials` / `Tower Defense Game` / `Halloween Game`) | Sharp metallic helmet dink + gore crunch |
| `sfx/impact_steel` | 3 | Sonniss (`344 Audio - Historical Weapons Vol. 2` / `Haunting Ambiences Vol. 3`) | Metallic bullet impacts |
| `sfx/impact_concrete` | 3 | Sonniss (`InMotionAudio`) + Nox (`Footsteps_Tile`) | Hard concrete / pavement impacts |
| `sfx/impact_brick` | 3 | Nox (`Footsteps_Rock`) + Sonniss (`Sinister Textures 5`) | Masonry / stone chip impacts |
| `sfx/impact_wood` | 3 | Sonniss (`344 Audio - Historical Weapons Vol. 2`) + Nox (`Footsteps_Wood`) | Timber / wood impacts |
| `sfx/impact_glass` | 3 | Sonniss (`Elemental Mutation` / `100 kHz Designed Ice` / `Interface`) | Brittle glass / crystal shard impacts |
| `sfx/impact_water` | 3 | Nox (`Footsteps_Water`) + Sonniss (`Elemental Palette`) | Water splash impacts |
| `sfx/impact_flesh` | 4 | Sonniss (`344 Audio - Cinematic Fight Vol. 1`) | Dry body punch / flesh bullet impacts |
| `sfx/weapon_reload` | 3 | Sonniss (`HD Lock And Mechanism` / `344 Audio - Antique Luggage`) | Magazine / latch mechanical reload clicks |
| `sfx/weapon_dryfire` | 3 | Sonniss (`HD Lock And Mechanism` / `Board Game` / `USA Hotel`) | Dry-fire trigger / mechanism clicks |
| `sfx/weapon_bolt` | 3 | Sonniss (`HD Lock And Mechanism` / `Antique Small Metals`) | Mechanical spring slide / bolt-cycle clacks |
| `sfx/weapon_boom` | 3 | Sonniss (`Federico Soler - Effective Trailer Booms Vol. 2`) | Low-frequency sub-boom layer for heavy weapon punch |
