---
name: google-ai-audio
description: How Voxelwright generates, imports, processes, and plays Google AI (Lyria 3 via Gemini API, plus Flow Music export imports) music, car radio stations, ambient beds, and sound effects (engine/sound/ai-catalog.mjs, engine/sound/generate-ai-audio.mjs, engine/page/sound/ai.ts). Load before generating AI audio assets, changing Lyria API integration, or modifying the browser sample/music playback pipeline.
---

# Google AI Audio (Lyria 3 & Flow Music)

Version 1, November 28, 2026.
Scope: `engine/sound/ai-catalog.mjs`, `engine/sound/generate-ai-audio.mjs`, `engine/page/sound/ai.ts`, `engine/page/sound/ai/`, and the browser audio wiring in `engine/page/sound/{sound,world,kinds,combat,radio,music/conductor}.ts`, `engine/page/{delivery-sound,stunts}.ts`.

## Primary sources

| Source | What it establishes |
| --- | --- |
| [Gemini Music Generation overview](https://gemini.google/overview/music-generation/) | Product overview for Google AI music generation powered by Lyria 3 / 3.5 (44.1 kHz stereo audio, instrumental/vocal control, SynthID watermark) |
| [Gemini API Music Generation & Interactions docs](https://ai.google.dev/gemini-api/docs/music-generation) | `POST https://generativelanguage.googleapis.com/v1beta/interactions` using `lyria-3-clip-preview` (~30s MP3 clip, $0.04/clip, paid tier) and `lyria-3-pro-preview` / `lyria-3.5` (full-length tracks up to ~3 min, $0.08/song, paid tier) |
| [fal.ai ElevenLabs Sound Effects v3](https://fal.ai/models/fal-ai/elevenlabs/sound-effects/v3/llms.txt) | `POST https://fal.run/fal-ai/elevenlabs/sound-effects/v3` ($0.002/second, `text`, `duration_seconds` 0.5–30, `prompt_influence` 0–1, native `loop: true`, `output_format: "mp3_44100_128"`, `X-Fal-Store-IO: 0`) — used for all 16 seamless ambient/vehicle beds and all 101 bespoke SFX cues |
| [Google Flow Music](https://www.flowmusic.app/) | Google Labs consumer web/iOS studio powered by Lyria 3 Pro / 3.5; **no official public API**. Unofficial third-party wrappers are forbidden. Users may export `.mp3`/`.wav` tracks from Flow Music and import them via `generate-ai-audio.mjs --import <dir>` |

## Official API contract (Gemini Interactions API)

- Endpoint: `POST https://generativelanguage.googleapis.com/v1beta/interactions`
- Auth header: `x-goog-api-key: <GEMINI_API_KEY>`
- Optional revision header: `Api-Revision: 2026-05-20` (supported by Interactions API; omit/fallback cleanly if API rejects unknown header)
- Request body:
  ```json
  {
    "model": "lyria-3-clip-preview",
    "input": "<prompt text>"
  }
  ```
- Response extraction: inspect `output_audio`, `outputs[]`, and `steps[].content[]` for `{ type: "audio", data: "<base64>", mime_type: "audio/..." }`, handling both REST and SDK shapes defensively.
- Auth lookup order in `engine/sound/generate-ai-audio.mjs` (never prints or persists keys in the repo):
  1. `--key-file <path>` (for T3 `request_secret` one-use file delivery)
  2. `GEMINI_API_KEY` or `GOOGLE_API_KEY` environment variable
  3. OS keyring service `village-gemini`: macOS login Keychain (`security find-generic-password -s village-gemini -w`) or, on Linux, Secret Service / GNOME Keyring (`secret-tool lookup service village-gemini`; store with `secret-tool store --label=village-gemini service village-gemini`)

## Architecture in Voxelwright

- **Offline pre-generation, zero per-play cost**: `engine/sound/generate-ai-audio.mjs` calls Lyria 3 once per catalog item (resumable raw cache under `~/.village/engine/sound/ai-raw/`), then post-processes with `ffmpeg` into compact MP3 assets under `engine/page/sound/ai/` plus `engine/page/sound/ai/manifest.json`.
- **Flow Music import path**: Drop exported `.mp3`, `.wav`, `.m4a`, or `.ogg` files named by catalog ID (e.g. `town.mp3`, `baydrive.mp3`, `rain.mp3`, or nested `music/town.mp3`, `radio/baydrive.mp3`) into a folder and run `node engine/sound/generate-ai-audio.mjs --import <dir>` to normalize, loop-crossfade, and update `manifest.json`.
- **Browser playback (`engine/page/sound/ai.ts`)**:
  - Loads `manifest.json` lazily on startup (never blocks rendering; if missing or `?audio=synth` is passed, falls back transparently to `dsp.ts`).
  - Routes all Google AI audio through a Web Audio mastering graph (`worldBus` with distance low-pass, stereo pan, `far / 343` speed-of-sound delay, `worldHush`, `earMuffle`, and underwater/cabin `muffle`; `musicBus` with `SET.music` gain + world ducking; `playBus` / `headBus` immune to world hush; master `-1 dBFS` ceiling clamp at `0.89`) merged into `voice.out` alongside `village-voice`.
  - **Patch-to-cue mapping (`WeakMap<Patch, string>`)**: Every built-in SFX patch (`HIT`, `BREAK`, `WORLD`, `COMBAT_PATCHES`, `RADIO_PATCHES`, `delivery-sound`, `stunts`) registers its Google AI cue ID. When a Google AI buffer is loaded for that cue, `voice.play()` plays a randomized variation from the AI pool (with `size`/`force` pitch & gain shaping) instead of synthesizing it. Playable instruments (`BUS.play` pitched notes), custom model-written patches (`plugins/sound`, `kept/`), and any unloaded cues fall back to `dsp.ts`.
  - **Beds**: When an AI loop bed (`rain`, `wind`, `fire`, `surf`, `under`, `rumble`, `engine`, `tire`, `road`) is loaded, `voice.set()` drives the Web Audio loop gain/pan/filter/playbackRate and sends `0` to `dsp.ts` for that bed so synth and AI never double up.
  - **Music & Radio**: Place moods (`town`, `coast`, `sea`, `snow`, `night`, `danger`, `making`) and FM radio stations (`baydrive`, `twinpeaks`, `fillmore`) play crossfaded looping Google AI tracks. Custom realm-rule musical modes (e.g. `town|0|minor` from `plugins/music`) continue using the rule conductor so programmatic mode/scale guarantees stay intact.

## Post-processing rules (`ffmpeg`)

- **Music & Radio**: Loudness-normalized to `-18 LUFS` integrated (`loudnorm`), seamless equal-power crossfade loop (`2.5 s` tail folded onto start), encoded at `96–112 kbps` 44.1 kHz stereo MP3.
- **Ambient Beds**: Loudness-normalized to `-22 LUFS`, trimmed to `12–16 s`, `2.0 s` seamless crossfade loop, encoded at `64 kbps` stereo MP3.
- **SFX One-Shots**: Extracted from sparse Lyria 3 sound-design source clips at peak-energy windows (up to 3 distinct variations per cue), trimmed to cue duration (`0.12 s–2.5 s`) with short fade-in/out (`4 ms / 25–120 ms`) to eliminate clicks, peak-normalized to `-3 dBFS`, encoded at `80 kbps` MP3.

## Known limits & verification status

- **Split provider lesson (November 29, 2026)**: Lyria 3 is a music model — great for the 7 place music loops and 3 full-length car radio stations, but poor for mechanical car Foley and dry impacts. All 16 seamless ambient/vehicle beds (dual-RPM combustion `engine`/`engine_high`/`turbo`, EV `ev_hum`/`ev_motor`, passing `waymo_avas`, e-scooter `scooter_motor`/`scooter_roll`) and all 101 SFX cues (including EV, Waymo stuck/maneuvering, and e-scooter cues) now generate individually via `fal-ai/elevenlabs/sound-effects/v3` (`--provider fal`, `$0.002/s`, ~$0.50 total) with leading silence trimmed (`silenceremove`) for instant <5 ms hit latency.
- **Verified live (November 29, 2026)**: Generated 7 place music moods + 3 ~2.7-min radio stations via Gemini Interactions API (`lyria-3-clip-preview` / `lyria-3-pro-preview`) and 16 seamless beds + 101 bespoke SFX cues via `fal-ai/elevenlabs/sound-effects/v3` (using macOS Keychain `village-fal`), and verified live Web Audio playback in Chrome with `engine/test/ai-audio.mjs` and `/page/sound/lab.html`.
- **Audio Workbench & `voxelwright-audio` MCP (`engine/sound/workbench/`)**: Local dev console on the Voxelmorphism kit's slim look (`data-vx-look="slim"`, `npm run audio`, `http://127.0.0.1:5750`; the server also sends `/kit/`, `/blocks/`, `/probe/`) + 17-tool MCP server (`engine/sound/workbench/mcp.mjs` stdio & `POST /mcp` Streamable HTTP) for inspecting prompts/configs, staging regenerated/uploaded/URL-imported preview drafts, saving to `engine/page/sound/ai/` and the local catalog overrides file beside `engine/sound/ai-catalog.mjs`, and creating/editing FM radio stations and multi-track playlists (stored in `manifest.json` `stations[]` and `radio[id].tracks[]` and played dynamically by `ai.ts`, `radio.ts`, and `radio-ui.ts`).
- **Recorded Sound Pack Foley (`engine/sound/packs/`, #648 & #860)**: `engine/sound/packs/inventory.mjs` indexes the local Nox Essentials (CC0, 1,644 WAVs) and Sonniss #GameAudioGDC Bundle 2026 (EULA, 347 WAVs) archives into `engine/sound/packs/catalog.json` without committing raw WAVs. `engine/sound/packs/extract.mjs` extracts, strips leading silence (`<5 ms` onset), loudness-matches (`<= -1 dBFS`), and writes 17 combat, material-impact, vocal-reaction, and mechanical weapon Foley cues (`PACK_SFX_CUES` / `PACK_SFX_ITEMS` in `engine/sound/ai-catalog.mjs`) as 55 MP3 variations under `engine/page/sound/ai/sfx/` in `manifest.json`. Modern firearm gunshots and brass shell drops are absent from both packs and remain layered/synthesized in `combat.ts`.
- **Recorded world mix (#648).** `engine/sound/packs/build-world.mjs` cuts and level-matches the archive recordings listed in `world-cues.mjs`. Nox cuts live in the bundled bank. The Sonniss cuts built with `--local` feed the loopback preview and the finished game build. `game-bank.mjs` combines them into one content-hashed game asset and maps clips to byte ranges. Public shipping verifies the assembled bank. The usual AI generator preserves recordings and their source CRCs. Environment beds decode on demand, fade across place changes, and release their buffers. The new environmental one-shots stay quiet while their samples load. `node engine/test/ai-audio.mjs --local-packs` exercises the packaged recordings in Chrome.
- **The opening's score and voices (#1972, December 18, 2026)**: `games/voxels-world/sound/intro-audio.mjs` builds them from `intro-catalog.mjs`. What was learned: `lyria-3-clip-preview` keeps a stated 120 BPM and key across separate clips (five of six measured 120.0 to 120.2; the sixth's beat could not be read off reliably), and every take starts within 0.1 s of zero, so whole bars cut from 0.06 s loop. It ignores "one hit, then silence" and "almost silence": all six takes came back as full, equally loud pieces. Cut a hit from where the band lands the last one, and make quiet with the playing level. The same key lists speech models (`gemini-3.8-flash-tts`, $9 per million audio tokens at 25 a second until January 1, 2027); the request in `say()` follows Google's page and **has not been run**.
- **Refresh triggers**: Update this pack when model IDs, schemas, or the catalog change.
