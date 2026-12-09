# Sound Pack Inventory & Extractor (`engine/sound/packs/`)

Repeatable metadata catalog and audio extraction pipeline for locally downloaded recorded sound packs ([#648](https://github.com/voxelwright/voxelwright/issues/648), [#860](https://github.com/voxelwright/voxelwright/issues/860)).

## Source packs & license boundary

| Pack | Archives (`/home/pasha_knz/Downloads/`) | Raw WAVs | License |
| --- | --- | --- | --- |
| Nox Sound Essentials Series | `Essentials_Series_NOX_SOUND.zip` | 1,644 | CC0 |
| Sonniss #GameAudioGDC Bundle 2026 (Part 9) | `Sonniss.com-GDC2026-GameAudioBundle1of5..5of5.zip` | 347 | Sonniss GDC 2026 EULA |

- **No raw pack WAVs in git**: The Sonniss EULA forbids redistributing unpackaged sound effects or using them for AI training, while allowing trimmed, processed game clips inside a game. `inventory.mjs` inspects zip central directories only, and `extract.mjs` extracts candidate WAVs to a temporary directory that is removed immediately after encoding.
- Only trimmed, loudness-matched, re-encoded 44.1 kHz stereo MP3 clips under `engine/page/sound/ai/sfx/` and the metadata index [catalog.json](catalog.json) are committed.

## Commands

Run from the repository root:

```sh
# Rebuild committed metadata catalog from /home/pasha_knz/Downloads/
node engine/sound/packs/inventory.mjs

# Preview extraction plan without reading or encoding audio
node engine/sound/packs/extract.mjs --dry-run

# Extract, strip leading silence (<5 ms onset), loudness-match (<= -1 dBFS), and update manifest.json
node engine/sound/packs/extract.mjs

# Re-verify committed MP3s against -1 dBFS peak ceiling and <5 ms onset latency (no Downloads zip needed)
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

## Honest pack gaps

Verified across all 1,644 Nox WAVs and 347 Sonniss GDC 2026 WAVs:

- **Modern firearm gunshots & brass shell drops**: Neither pack includes recordings of modern firearm blasts (Five-Seven pistol, Desert Eagle .50, MAC-10 SMG, AK-47 rifle, AWP sniper) or brass shell casing drops. Those remain layered/synthesized in `#861` (combining crisp generated supersonic cracks with the pack mechanical clicks, bolt cycles, and sub-boom punch above).
- **World ambience & footsteps slice (#648)**: Remaining Nox/Sonniss environmental assets (surface footsteps, landings, city/park/night ambience, passing traffic, thunder) are catalogued in [catalog.json](catalog.json) for follow-up `#648` extraction slices.
