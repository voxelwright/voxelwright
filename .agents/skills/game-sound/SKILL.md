---
name: game-sound
description: "Engine audio: AI/recorded sample manifest, engine-sim loops, zero-import AudioWorklet DSP, loudness, and eval. Load before editing audio."
---

# Sound in the engine

Voxelwright plays recorded/AI-generated samples alongside a zero-import AudioWorklet synthesiser (`engine/page/sound/`).

## Layers

1. **AI & recorded sample layer (`engine/page/sound/ai.ts`, `engine/sound/ai-catalog.mjs`):**
   - Built-in music, FM car radio stations (Lyria 3 via Gemini API / Flow Music imports), ambient beds (`environment.ts`: `amb_city`, `amb_city_night`, `amb_crowd`, `amb_park`, `amb_water`, etc.), and built-in SFX play from `engine/page/sound/ai/manifest.json`.
   - `ai.ts` blends `tire_gravel` over `tire` off-road (`SET.roadRough`) and releases sampled beds after fade-out.
   - Verify with `node engine/test/ai-audio.mjs --local-packs` and `node engine/sound/packs/build-world.mjs --local --verify`.
2. **Engine-sim combustion loops (`tools/engine-sim/`, `engine/sound/engine-loops.mjs`, `engine/page/sound/sim-engine.ts`):**
   - With Settings → Engine sound → Simulated (the default; `?engines=shared` turns it off for a visit), combustion cars play rendered rpm/load loops through `dsp.ts` `EngineLoops`, muting shared engine beds while active.
   - **Live engines (#2503) play for every Valet car that burns fuel**, and only those have one; the loops are the fallback: `engine/core/engine-sound` (Rust) → `page/engine-sound.wasm` → `dsp.ts` `LiveEngine` → `live-engine.ts`. The game keeps rpm, pedal and gears. Add an engine in `spec.rs` and `LIVE_ENGINES` in the same order, then run `node engine/test/engine-live.mjs --wav <dir>`.
3. **AudioWorklet synthesiser (`engine/page/sound/dsp.ts`, `patch.ts`, `sound.ts`, `world.ts`):**
   - Runs playable instruments, custom realm-rule patches/modes, and `?audio=synth` fallback.
   - **Zero-import single module:** `dsp.ts` must have zero runtime imports so it loads cleanly as an AudioWorklet (`village-voice`) and runs identically in Node (`new Synth(rate).render(l, r)`).
   - **Patch form (`patch.ts`):** keys `how` (`struck`, `plucked`, `blown`, `rubbed`), `hard`, `rough`, `shape`/`modes`, `pitch`, `ring`, `damp`, optional `where`, `bend`, `waver`, `pieces`, `air`, `gain`. Refuse unknown/out-of-range keys explicitly.
   - **Vehicle acoustics (`?acoustics=0` disables):** feeds driven beds and exhaust pops through a stereo cabin FIR and moving wall delays (`engine/test/acoustics.mjs`).

## Mix, loudness, and evaluation

- **Buses:** `BUS.world`, `BUS.music`, `BUS.play`, `BUS.head`. Music plays at 0.95 through a bus compressor (-26 to -21 LUFS) and ducks up to ~11 dB under world activity. `BUS.head` bypasses world hush/ear muffle for in-head spell sounds.
- **Ceiling:** 20 Hz DC blocker before the limiter ceiling (3 ms look-ahead); target -24/-18 LUFS integrated, -1 dBTP.
- **Voice budgets:** 64 struck, 16 strings, 16 tones, 24 airs, 40 grains (quietest evicted first).
- **Distance & force:** harder blows scale loudness (`force^1.2`), shorter contact (`force^-0.2`), and upper modes; distance applies low-pass (`400 + 19600 exp(-d/90)` Hz), `d/343` s delay, and gentle close panning (`min(1, d/1.5 m)`).
- **Audio evaluation (`engine/ears/`, `node engine/test/judged.mjs`):** never claim sound improved without running the offline acoustic/loudness/spectral benchmark checks (`sound`, `music`, `judged`, `ai-audio`).

## iOS Safari / WebKit limits

- Unlock `AudioContext` on user gesture (`pointerup`, `touchend`, `click`, `keydown`) and recover on `statechange` interruptions; suspend cleanly on `visibilitychange`/`pagehide`/`freeze`.
- Keep all AudioWorklet DSP pure, allocation-free, and free of dynamic imports.
