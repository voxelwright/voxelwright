---
title: Sound
description: How the engine plays recorded samples and synthesized sounds, and how it checks the mix.
---

The engine mixes recorded and generated samples with sounds made live by an AudioWorklet synthesizer. Feet, impacts, weather, cars and music use samples when available. The synthesizer plays instruments, custom sounds from rules, and fallback effects. A **patch** is a small JSON object that describes what is struck, plucked, blown or rubbed.

The code lives in [engine/page/sound/](https://github.com/voxelwright/voxelwright/tree/main/engine/page/sound). The judge that scores how it sounds lives in [engine/ears/](https://github.com/voxelwright/voxelwright/tree/main/engine/ears).

## The picture

```mermaid
flowchart LR
  W[world.ts: tools, blasts, the solver, steps, vehicles] --> P[a patch]
  T[things.ts: a made thing's own sounds] --> P
  R[rules: plugins/sound] --> P
  M[music/: the conductor] --> P
  P --> C[patch.ts: check and compile]
  C --> S[sound.ts: where, how loud, how late]
  S -- "notes, 12 numbers each" --> D[dsp.ts: the synthesiser, audio thread]
  W -- "bed levels (SET)" --> D
  S --> A[ai.ts sampled sounds]
  A --> L[shared master ceiling]
  D --> L
  L --> O[speakers]
```

The main thread chooses sounds, positions them and starts samples. For synthesized sounds it sends compiled patches, batches of notes and bed levels to the AudioWorklet.

<Note>
These hold everywhere in the sound code:

- **A patch is data, never code.** `patch()` reads it as a stranger's: anything that is not exactly the form is refused with a reason, and every number has a range.
- **The master output caps the combined mix at −1 dBFS.** The synthesizer also limits its own output and resets if a sample is non-finite.
- **Nothing is allocated on the audio thread after the constructor.** Voices come from fixed pools; a full pool gives up its quietest voice.
- **The sample rate is the device's.** Nothing may assume 48 kHz.
</Note>

## How it starts

`sound()` in [sound.ts](https://github.com/voxelwright/voxelwright/blob/main/engine/page/sound/sound.ts) makes one `AudioContext` with `latencyHint: 'interactive'`, loads `dsp.ts` as the worklet module and connects the `village-voice` worklet and the Web Audio samples to the shared master ceiling.

- Browsers only allow sound after a gesture. The context is resumed by the first `pointerup`, `touchend`, `click` or `keydown` anywhere (or immediately if `navigator.userActivation.hasBeenActive` is already true when deferred audio finishes starting), and again after a call, a lock or an app switch has stopped it. A touch going down is not enough; its coming up is.
- On an iPhone the ringer switch silences page audio unless the page says it is playing media, so `sound()` sets `navigator.audioSession.type = 'playback'` where it exists.
- The page suspends the context while it is hidden (`visibilitychange` hidden, `pagehide`, or `freeze`) and pauses active external streaming providers (`radio.ts`), resuming on foreground (`visibilitychange` visible / `pageshow`) or iOS interruption recovery (`statechange`) without mutating saved mute preferences. On fatal GPU loss, `main/fail-card.ts` calls `silenceAudio` (`voice.silence()` in `main/pipelines.ts`) so gesture and visibility wake listeners are removed, `out.gain` is muted, and the context stays suspended instead of resuming ambient beds over a stopped canvas.
- User **Master**, **SFX**, and **Music** levels plus quick **Mute** live in Settings → Audio & System (`audio-prefs.ts`, persisted as `vw.audioPrefs.v1`) and scale `dsp.ts` buses, `ai.ts` buses, external radio providers, and Voxelmorphism kit switch clicks cleanly without overwriting internal radio or ducking gains. Paused simulation (`hearing.setPaused(true)`) releases sustained combat/cleave/siren/horn loops so nothing runs away in the background.
- On playable San Francisco boots, the honest boot gate (`games/voxels-world/places/sf/main/boot-gate.ts`, #1611) initializes `sound()` behind the opaque loading cover alongside UI and fleet meshes so audio is ready at camera handoff; non-SF and static landing pages still defer `sound()` until after the loader clears (`afterLoaderGone`). A worklet that fails to load leaves a silent page, not a broken one.

`dsp.ts` has no runtime imports, so the same file runs in Node as `new Synth(rate).render(left, right)`. Sample-rate filter and envelope coefficients are precomputed in the constructor, and undriven modal resonators and unity-cutoff voices take fast paths. The checks and the benchmark render the exact code the page plays.

## Recorded world sound

Nothing of the world is heard until the loading screen has gone and, where the realm opens on its still first view, you have gone in. The radio is on its own bus: if you start it from the first view, it plays.

Footsteps and landings follow the player’s body and the material it touches. On surveyed asphalt a foot on a utility cover sounds like metal. An exposed pool in rain gives a splash. The query uses the live top cell, even when the smooth surface dips inside it. The landing uses descent from the physics updates, so it can play even if the display skips the last part of the fall. Once a canopy carries the player, landing volume follows the glide. Rain, wind, surf and fire use field recordings. Insects at night follow green spaces. Birds by day are heard only where it is really green, such as a park, and not along a street with a few trees: quietly, in a spell of about ten to sixteen seconds, then not again for most of a minute or more. Moving water becomes audible near the base of falls, and entering or leaving water plays a splash. A car driven into the Bay plays the same recording, larger and louder the faster it goes in (`carSplash`), or the shorter `impact_water` recording if that one has not loaded. Hard landings can trigger a grunt, and a resident who laughs can play a short recorded laugh. On foot a step is heard as the drawn shoe comes down, and at a run from recordings of running steps. Going over things (`engine/page/move-sounds.ts`, #2498) has a palm on each edge taken hold of, a shoe that pushes off or treads on a wall, the scrape of a slide for as long as it lasts, cloth in a roll and a breath of effort, all from recordings.

The game build carries Sonniss recordings for city ambience by day and night, crowd and playground chatter, idling boats at the piers, passing vehicles (cars, trams, trains and freight trucks), gravel skids on loose ground, dog barks, thunder, the jetpack's burners, fans and rush of air, concrete and steel impacts, broken glass, and the Marconi store's burglar alarm and the ring of the player's phone (`alarm` and `ring` in `engine/page/sound/environment.ts`). The new environment effects stay quiet while their recordings load. Synthesized cues remain gaps in the launch sound audit.

The bundled game carries processed Nox Sound recordings (including vehicle doors, ignition, engine stop, handbrake, electric windows, seat belt, trunk and windshield wipers). The public San Francisco build also carries the Sonniss recordings listed above. Passing vehicles, dog barks and thunder play from samples and stay quiet in synth mode. See the [pack build and licence notes](https://github.com/voxelwright/voxelwright/tree/main/engine/sound/packs).

## A patch

{/* schema engine/page/sound/patch.ts How,Patch,Sounds */}
```ts
export type How = 'struck' | 'plucked' | 'blown' | 'rubbed';

export interface Patch {
    how: How;
    hard: number;
    rough: number;
    shape?: string;
    modes?: [
        number,
        number
    ][];
    pitch: number;
    ring: number;
    damp: number;
    where?: number;
    bend?: number;
    waver?: number;
    pieces?: {
        count: number;
        over: number;
        spread: number;
    };
    air?: {
        from: number;
        to: number;
        for: number;
        gain: number;
        q?: number;
    };
    gain: number;
}

export type Sounds = Partial<Record<(typeof ROLES)[number], Patch>> & {
    surface?: Surface;
};
```

The type is the shape. The rules are in `patch()`, the only reader:

| Key | Required | Range | Meaning |
| --- | --- | --- | --- |
| `how` | yes | `struck`, `plucked`, `blown`, `rubbed` | how it is set sounding |
| `hard` | yes | 0 to 1 | how hard the two things that meet are (felt 0.1, steel 1). Harder is a shorter touch and a brighter sound |
| `rough` | yes | 0 to 1 | grit in the touch, breath in a tone |
| `shape` or `modes` | exactly one | a shape name, or 1 to 12 `[ratio 1 to 40, loudness 0 to 1]` | what rings |
| `pitch` | yes | 20 to 8000 Hz | the lowest mode, for a piece about 30 cm across |
| `ring` | yes | 0.01 to 12 s | time for that mode to die away by 60 dB |
| `damp` | yes | 0 to 1 | how much sooner high modes die (metal low, wood high) |
| `gain` | yes | 0 to 1 | loudness of its own |
| `where` | no | 0 to 0.5 | where along it it is struck or plucked |
| `bend` | no | -2 to 2 octaves | starts off its pitch and settles (a drum skin up, a drop of water down) |
| `waver` | no | 0 to 1 | how much a held tone trembles |
| `pieces` | no | `count` 1 to 40, `over` 0.02 to 4 s, `spread` 0 to 1 | smaller pieces of the same stuff after the blow (breaking, gravel) |
| `air` | no | `from`/`to` 40 to 12000 Hz, `for` 0.01 to 6 s, `gain` 0 to 1, `q` 0.3 to 12 | a rush of noise sweeping between two pitches (a crash, a whoosh) |

The shapes are `bar`, `plate`, `bell`, `skin`, `string`, `tube`, `pipe`, `hollow`, `lump` and `cup`. Each is a list of mode ratios in `SHAPES`. A thing's `sounds` holds at most one patch for each of `hit`, `break`, `step`, `use`, `hum` and `play`, plus a `surface` when it is an instrument (`sounds()` refuses a surface with no `play`).

`compile()` turns a checked patch into numbers only: mode ratios and gains, a contact time from `hard`, and flags that pick the synthesis model. Only a patch that `patch()` passed may be compiled.

## From a patch to a note

`voice.play(patch, how)` is the one call everything uses. `how` can give a place (`at`, in cells), `force`, `size`, a `pitch` in Hz, a held `dur`, a delay, a `reach` and a bus.

1. **The patch gets a number.** The first time a patch object is played it is compiled and sent to the worklet under an id (at most 4,096). `forget(patch)` gives the id back; the page does this for patches strangers send, so they cannot use up the table.
2. **The place becomes numbers.** `hear(at, reach)` works out, from where the ears are:
   - loudness: half as loud at `reach` metres, fading to nothing at sixty times `reach`;
   - side: the pan grows from none at your feet to full at 1.5 m, so a thing beside you is all round you;
   - dullness: a low-pass at `400 + 19600 * exp(-metres / 90)` Hz, a little duller behind;
   - delay: metres / 343 s, so a far blast (and its trailing rubble rumble) is heard after it is seen (`travels: false` turns this off);
   - room: more of a far sound goes to the reverb.
3. **The note is twelve numbers** (`NOTE` in `dsp.ts`): when (in frames of the audio clock), patch id, pitch, size, force, hold time, left gain, right gain, low-pass, room send, bus, and a last slot that marks a piece of something breaking or names a held note.
4. **Notes go once a frame.** `listen(eye, yaw)` moves the ears and sends everything asked for since. Notes on the play bus (an instrument under your fingers) and on the head bus (a spell's own sounds) are sent at once.

A held note (`hold()`) has a name, and `release()` lets it go: a tone dies away by its patch, a string or a struck thing is damped. While a held tone sounds, `glide()` bends its pitch and loudness and `place()` moves it. The worklet reports which named notes still sound once a second (`told.named`).

## Inside the synthesiser

A note starts on one of four fixed pools, chosen by its compiled patch. A fifth pool, grains, is used by the beds:

| Pool | Voices | Plays | Model |
| --- | --- | --- | --- |
| modes | 64 (up to 12 modes each) | struck things, plucked things that are not strings, rubbed things that ring | a bank of two-pole resonators excited by a contact pulse, or by noise for as long as it rubs |
| strings | 16 | a plucked `string` | a delay line with a loss filter in the loop (Karplus-Strong) |
| tones | 16 | anything blown, and a rubbed `string`, `tube`, `pipe` or `hollow` | a sine and a softened saw through a low-pass, with breath noise |
| air | 24 | a patch's `air` | noise through a band that sweeps from `from` to `to` |
| grains | 40 | drops of rain, cracks of fire, bubbles | short chirps the beds start by themselves |

When a pool is full the quietest voice gives way. A voice on the play bus is never taken for the world or the music, and neither is one on the head bus.

There are seven buses (`BUS`): `world`, `music`, `play` and `head`, and `vehicle`, `impact` and `ambient`, which [the racing mix](#the-racing-mix) sorts into its tiers. The head bus is for what is heard inside the head: the Cleave's and Time's own sounds. Three `SET` values act on the world bus alone and never reach the head bus: `worldHush` (0 none to 1 silent), `earMuffle` (a two-pole low-pass in Hz, 20,000 for none) and `hillGain` (how much of the world bus is sent to the hills). All three default to no effect, and with them at their defaults the synthesiser renders the same samples as before they existed.

**The hills** are one delay line a side, fed from the world bus: what is sent comes back 0.71 s later through a 1,250 Hz low-pass, and 0.34 of that goes round again. Their answer returns into the world bus, so it is hushed and dulled with the rest. The line is not run while nothing is sent and it has been silent for two trips.

**Beds** are not patches. Rain, wind, fire, surf, the sea overhead, rubble grinding, and the driven vehicle's engine (with its turbo and boost whine), tyres and road roll are code in `dsp.ts` that runs all the time at a level the page sets through `SET`. Every level is clamped to its own range where it is set (`LEAST` and `MOST`).

- **The room and early reflections** (`ACOUSTIC` channels `31..46` and `{ acoustics }` messages in `dsp.ts`): the four-line FDN reverb now takes material-driven high-frequency damping (`ACOUSTIC.roomDamp`, defaulting to `0.55` for exact compatibility with the legacy `0.45` loop filter) alongside a zero-allocation 4-tap fractional-delay early-reflection engine (`erGain`, `erDamp`, `erDelay0..3`, `erGain0..3`, `erPan0..3`) for wall slap-echoes, tunnels, urban canyons, and rooms, plus an architectural `enclosure` channel that shields exterior weather beds inside enclosed buildings.
- **Voxel-raytraced acoustics** ([acoustics.ts](https://github.com/voxelwright/voxelwright/blob/main/engine/page/sound/acoustics.ts) + `engine/core/src/acoustics.rs`): `createWasmAcoustics(core)` reads the core's zero-copy 20-float room signature (`acoustics_probe_room`) and 8-float source-to-listener path signature (`acoustics_probe_path`) over the live 10 cm voxel world. Passing an optional `acoustics` probe to `sound()` or `Scene.acoustics` in `world.ts` updates FDN RT60, HF damping, and 4 stereo early-reflection taps as you move or blast walls, and modulates `hear()` gain, low-pass cutoff, and apparent stereo direction through solid masonry or freshly breached doorways and holes.

```mermaid
flowchart LR
  V[voices: modes, strings, tones, air] --> LP[each voice's own low-pass and pan]
  LP --> WB[world bus]
  LP --> MB[music bus]
  LP --> PB[play bus]
  LP --> RS[room send]
  LP --> HB[head bus]
  LP --> AB[ambient bus]
  LP --> IB[player tier: impact and vehicle buses, never ducked]
  B[beds] --> AB
  DV[the driven vehicle] --> IB
  WB --> DW[world tier: DUCK gain and low-pass]
  AB --> DA[city tier: DUCK gain and low-pass]
  MB --> DR[radio tier: DUCK low-pass]
  DW --> WB2[world bus, joined]
  DA --> WB2
  IB --> WB2
  RS --> RM[room: 12 ms pre-delay, 4-line damped FDN + 4-tap early reflections] --> WB2
  WB2 --> HL[hills: 0.71 s, 1,250 Hz low-pass, 0.34 fed back] --> WB2
  WB2 --> WH[worldHush, then earMuffle low-pass] --> SUM[sum x master]
  DR --> DK[ducked under a loud world, then compressed] --> SUM
  PB --> SUM
  SUM --> MU[muffle low-pass: under the sea, in a car]
  MU --> HS[head bus joins]
  HB --> HS
  HS --> DC[DC blocker, 20 Hz]
  DC --> LIM[limiter, 3 ms look-ahead]
  LIM --> CL[hard stop at CEILING]
  CL --> OUT[left and right out]
```

The limiter's look-ahead is why a key on an instrument leaves the synthesiser 3 ms after it is pressed. The head bus joins after the hush and both low-passes but before the limiter, so nothing on it can pass `CEILING` either.

## Where the world's sounds come from

[world.ts](https://github.com/voxelwright/voxelwright/blob/main/engine/page/sound/world.ts) `hearing()` turns what the page already knows into plays and bed levels. The page calls it; it never asks the page for anything.

| What happens | What is heard | Where |
| --- | --- | --- |
| A tool is used | the hammer plays the struck material's `HIT` and `BREAK` patches, a charge its `BREAK` alone; the torch and brick have their own, and the cannon calls `combat.cannonFire()`; `Cleave` (and the older `Cutter`) plays `WORLD.cut` on what it met | `used()` |
| The Cleave, beat by beat | on the head bus: `cleaveAim` as the point is taken out; `cleaveDraw`, one held tone bent up as the stroke lengthens; on release `cleaveStrike` drawn and struck again 127 ms on, with the world bus hushed by 0.92 for 0.42 s; as the cut lands a boom in the head, concrete breaking out in the world, and the hills opened | `cleave(phase, intensity)` |
| Time stopped or wound back | the world bus hushed by 0.7 and dulled to 380 Hz for as long as it lasts; on the head bus the `rewind` patch as a deep stroke when time stops, a clock once a second while it stands and up to twelve times a second while it is wound back | `rewind(state, speed)` |
| A blast landing close | the world bus silent for 50 to 300 ms, the ears dull after (down to 700 Hz) and clearing over a few seconds, and the hills opened so that its boom comes back off them. The page calls it; `blast()` alone does not | `blastHush(strength)` |
| A blast | a crack for those near and a boom that carries, late by distance. A blast under 8 cells (the hammer) plays nothing here: the hammer is heard through `used()` | `blast()` |
| The solver's report | a living thing striking something (`told.struck`, with its speed and material): a person bumping a car or wall is silent at walking speed and plays a muted `bodyBump` when running, while vehicle impacts play damped `carBump`, `carCrunch` at speed and `BREAK.glass` on severe crashes (never ringing `HIT.steel`), once for each crash and as loud as the speed it took off the car hit hardest, whichever of the two the solver names first, so a row of cars is heard car by car; the body of the car you drive rubbing along something (`told.scrapes`) plays `carScrape`, a generated metal scrape pitched down, again about every 0.3 s while it lasts, so it is one sound with an end; loose bodies whose speed changed sharply play their five heaviest blows and fold the rest into the rubble's grinding bed; a living body (a driven car, a person) is never read this way, so speeding up and braking make no sound of their own | `told()` |
| Glass turning to dust | the glass `BREAK` patch (`amount >= 1`, including single-cell bullet glass chips) | `told()` |
| Each frame | rain, wind (stronger with height and speed), fire (louder and closer with more flames nearby), surf (the sea looked for in eight directions), the sea overhead | `frame()` |
| Walking | a step every 75 cm with the eye at head height, hard, soft or loose by the ground's paving | `frame()` |
| Driving | engine, tyre (with gravel skid off-road) and road beds from `drive()`, whose `boost` sets the turbo whine; the tyre bed follows how hard the car's own wheels slide, and the engine turns with the driven ones, so it flares as they spin up and is held back by traction control (#2017); one-shots from `carEvent()` (door, start, stop, handbrake, window, seatbelt, trunk, wiper, shift, pop, thump); damped collisions from `carCrash()`; `horn()`, a recorded car horn that loops while held (`holdSample()`; the two-note synth covers until the clip has loaded), also used for short traffic honks; pausing (`setPaused(true)`) silences continuous vehicle/world beds, releases held horns/sirens, and hushes the world bus while keeping music/radio and head buses live | called from `engine/page/living.ts`, through the hooks `main/living-wiring.ts` / `main/tools-api.ts` hand it (paused from `main/frame-loop.ts`) |
| Flying by jetpack | three beds from `jet()`, told each frame how hard it burns, how much of the boost is in use and how fast it goes: the burners open up with the thrust, the fans rise in pitch with it, and the rush of air grows with the square of the speed (about -31 dBFS hovering, -26 at cruise and -22 boosting). `environment.jet()` plays the lighting, the boost coming in and the fans running down | `jet()`, `environment.jet()` |
| Driving fast past something | a pass-by whoosh, and the radio | `radio.ts`, below |
| A made thing | its own `hit` and `break` in place of its material's; one with a surface can be played | [things.ts](https://github.com/voxelwright/voxelwright/blob/main/engine/page/sound/things.ts) |
| A rule's sound | a kept word or the rule's own patch, placed where the rule says, or following someone | `sounded()`, `follows()` |
| Someone speaks | a voice, if the page asked for one | `spoke()` |

The world's own patches are in [kinds.ts](https://github.com/voxelwright/voxelwright/blob/main/engine/page/sound/kinds.ts): `HIT` and `BREAK` for each of the core's materials, and `WORLD` for sounds that are no material's (steps, the blast's crack and boom, tools, vehicle foley, and the Cleave's and Time's `cleaveAim`, `cleaveDraw`, `cleaveStrike` and `rewind`). A rule picks from a small kept set of words in [likes.ts](https://github.com/voxelwright/voxelwright/blob/main/engine/page/sound/likes.ts) (`bell`, `drum`, `horn`, `engine` and others), or sends a patch of its own. How a rule makes a sound, and its limits, is on [Engine plugins](/engine-plugins).

## Combat, lightsabers, ballistics and tennis

[combat.ts](https://github.com/voxelwright/voxelwright/blob/main/engine/page/sound/combat.ts) exports `COMBAT_PATCHES`, `WEAPON_PATCHES`, `IMPACT_PATCHES`, and `VOCAL_PATCHES` (strict data patches validated by `patch.ts`) and `combatSound(voice)`, a self-contained foley controller that drives `dsp.ts` (and `ai.ts` pack cues when loaded in `manifest.json`) through the standard `Sound` interface without modifying the worklet:

| System | Patches | Controller methods & behavior |
| --- | --- | --- |
| Melee clash & parry | `parryClash`, `parrySparks` | `parryClash({ impulse, size, at })`: inharmonic steel-blade flexural/torsional modal ring (low metal loss factor) layered with high-impulse spark crackle bursts |
| Blade friction & blunt strikes | `bladeStab`, `bladeScrape`, `bluntHit` | `bladeStab({ force, dur, pullOut, material })` and `bladeScrape({ force, dur, speed })` drive noise-excited modal resonators (`how: 'rubbed'`); `bluntHit({ force, material })` plays a damped low-mid impact thud |
| Lightsaber / plasma blade | `saberIgnite`, `saberRetract`, `saberHum`, `saberHumHarmonic`, `saberSwing`, `saberClash` | `saberIgnite()` plays snap-hiss ignition and holds a continuous dual-oscillator warm plasma hum (`saberHum` + detuned `saberHumHarmonic`); `saberUpdate(speed, angularSpeed, clashing, at)` (aliased `updateSaber`) bends both oscillators with velocity-driven Doppler pitch and filter-brightness sweeps, triggers fast-swing air sweeps, and fires high-voltage plasma clash crackles; `saberRetract()` releases the hum with a descending retraction whine |
| Ranged ballistics & thermal laser | `bulletCrack`, `ricochet`, `shockwaveBoom`, `shockwaveCrack`, `shockwaveOccluded`, `laserSizzle`, `laserHum` | `bulletCrack({ speed })` plays a supersonic N-wave crack/whiz; `ricochet()` plays a fast downward-chirping metallic zing; `shockwaveBoom({ occluded })` layers an open-air shock crack with the boom or crossfades to a low-pass muffled sub-thump when occluded; `laserSizzle({ active, heat, dur })` and `laserStop()` run continuous or timed thermal laser hum and ablation sizzle |
| Firearms & mechanical foley | `WEAPON_PATCHES` (`sixSeven*`, `deagle*`, `mac10*`, `ak47*`, `awp*`, `weaponBoom`, `awpBolt`, `awpZoom`, `reload`, `dryFire`, `shellCasing`, `rocketLaunch`, `cannonFire`) | `sixSeven()`, `deagle()`, `mac10()`, `ak47()`, `awp()` (and `gunshot()`) layer supersonic synth transients, chamber body punch, `weapon_boom`, and delayed `shellCasing()` tinkles; `awpBolt()` (`weapon_bolt`), `awpZoom()`, `reload()` (`weapon_reload`), `dryFire()` (`weapon_dryfire`), `rocketLaunch()`, and `cannonFire()` cover mechanical cycling and launchers |
| Material bullet impacts & vocals | `IMPACT_PATCHES`, `VOCAL_PATCHES` | `bulletImpact(mat, at, dist)` plays material-specific hits (`steel`, `concrete`, `brick`, `wood`, `glass`, `water`, `flesh`, and `headshot` dink) via `impact_*` / `headshot_dink` or synth fallback; `npcVocal({ seed, voice, kind })` triggers deterministic male/female hit/pain reactions (`npcVoiceOf(seed)` -> `npc_hit_*` / `npc_pain_*`); `policeShotsFired()` triggers cooldown-throttled police/witness dispatch radio (`police_shots_fired`) |
| Tennis mini-game | `tennisPop`, `tennisFrame`, `tennisBounce`, `tennisNet` | `tennisBounce({ surface, velocity })` pitches the hollow-sphere court bounce by surface (`hard` > `clay` > `grass`); `tennisPop({ velocity, sweetSpot })` blends tight stringbed resonance at the sweet spot with a duller off-center frame-hit clank near the rim; `tennisNet()` snaps the net cord |

Every patch stays within `CEILING` (-1 dBFS) even when all systems fire together.

## Music

The place's music is off unless the page has `?music=1` (the car radio below is separate). It follows the place the ears are in, and is composed as it plays. [music/](https://github.com/voxelwright/voxelwright/tree/main/engine/page/sound/music) has four parts:

- `rules.ts`: named rules, each scoring a candidate pattern from 0 to 1 for one thing (a groove's syncopation, a melody's steps, coming back to a figure), each with its source. Cached Euclid/metre tables, per-candidate note-list reuse, and zero-allocation `judgeTotal` scoring keep candidate search fast without changing candidate selection.
- `compose.ts`: the moods (`town`, `coast`, `sea`, `snow`, `night`, `danger`, `making`), and the radio's three in `RADIO_MOODS`, all on the tonic D, so a change of place is a change of mode, never of key. For each voice it makes `TRIES` random patterns, scores them against that voice's rules and keeps the best.
- `worker.ts`: composes off the main thread, because a section takes several frames.
- `conductor.ts` and `perform.ts`: play sections on the audio clock a third of a second ahead, bring a piece in a layer at a time, and at a change of place hand over at the next bar line. No piece is played twice; calm places rest between pieces.

`world.ts` picks the place in this order: danger (blasts, many falling bodies or a large fire nearby), making, under the sea or very high, snow, night, coast, town. A realm's rule can set the mood, mode, pace and drive instead (`plugins/music`, read by `tuned()`).

## In a car

Three things change while you drive.

**The cabin.** In the driver's seat (V in landscape when **Behind-the-wheel camera** is enabled in **Settings → Controls → Experimental** or via `?seat=1`; see [cameras](/gameplay#cameras)), `world.ts` sets the muffle low-pass to 3,400 Hz instead of 20,000 and the cover to 0.45, so rain, wind and surf play at 55%. Wind is cut by a further 40%. The muffle applies to the synthesized mix, including the FM stations.

**The radio.** `radio.ts` works everywhere — on the main landing page, on foot, and while driving — and plays built-in and custom FM stations (`STATIONS`): Bay Drive FM (104.7, synthwave, 116 BPM, Dorian), Twin Peaks Chill (91.3, Rhodes lo-fi, 86 BPM, Lydian, swung) and Fillmore Funk (98.5, funk bass and brass stabs, 108 BPM, Mixolydian). Each is a mood in `RADIO_MOODS`, composed by the same rules and search as the place's music. They are kept out of `MOODS`, which realm rules and the benchmark read, and `resolve()` finds both. The radio has a conductor of its own that plays pieces with no rest between them. A change of station plays a dial click and, on a station, a burst of static, then cuts to the new mood (`cut()` in `conductor.ts`). While a station plays, the place's music is paused.

- The **Quick Radio Head-Unit Tuner** (`engine/page/radio-tuner.ts`, checked by `engine/test/radio-tuner.mjs`) drops a ~84% smoked-polycarbonate Hardware Craft deck (`data-vx-surface="hardware"`, live 7-preset Finish & Fittings inheritance) into the upper dash or mobile upper sky band without pausing gameplay: `FM` / `YOUTUBE` (`FM` / `YT` on mobile) PBT switches with recessed circular LED lenses, flanking `<` / `>` carousel tiles (`91.3`, `104.7`, `98.5`, custom stations, or YouTube curated playlists), static etched `⏻ RADIO` keycap with Signal Emerald `#2EE578` recessed LED groove when ON and dark unlit groove when OFF, horizontal frequency scrubber rail, and clean 2-line OLED readout.
- **Controls:** On desktop, tap `Q` (driving) or `N` (on foot) to toggle power On/Off; hold `Q`/`N` to open the quick tuner (scroll wheel, mouse aim + click, `,`/`.`, or `↑`/`↓`, releasing to lock), press `,`/`.` open or closed to step prev/next, or `Shift+Q` / `Shift+N` to open the full BayOS Phone Radio app (`radio-ui.ts`). On mobile touch, tap the live-animated `Radio` waveform (`|||`) octagon to toggle power or press-and-hold (lighting Vermilion `#FF4F24`) to drop the compact upper-sky deck. On gamepad, tap D-pad Left to toggle power, double-tap for next station, hold D-pad Left + Right Stick + `A`/`X` to browse or power off, or swipe up/down on supported touchpads.
- The horn ducks the radio by 60%. A hard landing or a crash ducks it for a moment. It never drops below 32%, and it comes back slowly.
- Playback continues seamlessly between the landing page, walking on foot, and getting in or out of a car.
- The radio remembers the last station or playlist you used and the exact track and timestamp where you stopped (the save's `voxelwright.radio.pref`, with `ai.ts` `getTrackPosition` / `setTrackPosition` and YouTube `getCurrentTime` / `seekTo`), resuming from that moment when you press Play, switch back to that station, or reload the page.
- The now-playing line and the station toast name the song and the station, never the model or synth that made it; `test/radio.mjs` fails if a generator credit shows.
- The hosted Car Podium opens with Bay Drive FM and remembers the listener’s choice. In the city, the radio starts off for new players and stays off when they enter their own car, while entering an NPC car turns on a random station and re-entering that car plays the last station used in it. Tap `N` on foot, `Q` while driving, or the Radio waveform on mobile to start or pause immediately; hold to tune in the quick deck. A `?radio=` override can set the starting station.

Open the full Phone Radio / playlist browser from BayOS Phone (`P`), `Shift+N` on foot (`Shift+Q` while driving), Radio in settings, or by tapping the station toast. YouTube plays through its embedded player. Spotify and Apple Music are behind `?radio_providers=all` and require provider configuration. The horn and crashes also duck streaming audio. Whenever radio is active, `pwa.ts` mirrors the active station or streaming track to `navigator.mediaSession` so lock screens, Control Center and hardware media keys control playback and station or track changes.

**Pass-by whooshes.** Above 70 km/h, a `whoosh` patch (a band of noise sweeping from 2,800 Hz down to 260 Hz) and a lower `whooshTail` 55 ms later are played on the side something passes. They are triggered three ways:

- every 55 ms the radio looks 2.6 m and 4.6 m to each side, 1 m ahead, for a solid cell, and plays when one side becomes solid, at most every 0.36 s a side;
- another living vehicle within 1.4 to 7.5 m to the side and 5.5 m along, once a vehicle every 0.9 s;
- the street's `voxelwright:nearmiss` event, panned to where it happened and louder the closer it was.

A faster pass is higher, and a faster or closer one is louder. It is a played sweep, not a pitch shift of the passing thing's own sound: nothing in the engine is Doppler-shifted.

## Instruments and voices

An instrument is a made thing whose `sounds` hold a `play` patch and a `surface`: a flat layout of parts, each a rectangle, oval or polygon that sounds a note, is a string, sets a chord, strums, or slides between two pitches. Parts that do none of these are drawing. [surface.ts](https://github.com/voxelwright/voxelwright/blob/main/engine/page/sound/surface.ts) is its form and only reader:

{/* schema engine/page/sound/surface.ts Part,Surface */}
```ts
export interface Part {
    shape: 'rect' | 'round' | 'poly';
    at?: [
        number,
        number,
        number,
        number
    ];
    points?: [
        number,
        number
    ][];
    colour?: string;
    label?: string;
    key?: string;
    note?: number;
    slide?: {
        to: number;
        along: 'x' | 'y';
    };
    level?: 'x' | 'y';
    string?: number;
    chord?: number[];
    strum?: number;
}

export interface Surface {
    size: [
        number,
        number
    ];
    release?: 'rings' | 'stops';
    parts: Part[];
}
```

`instrument.ts` draws it as SVG from those numbers and names (a colour is a name from `COLOURS`, a label is at most six plain characters), never from markup a model wrote. Walk within 4 m of one and press E or the button to play it by keys or touch; Escape or E puts it away. `instruments.ts` keeps three: a guitar, an ocarina and a piano.

What people say has no voice unless the address asks for one. In a shared world, `?voices=babble` sounds speech as wordless syllables in the synthesiser, placed where the speaker is drawn, and `?voices=speech` uses the browser's own speech synthesis, which is not placed and bypasses the synthesiser.

## Switches

| Query parameter | Effect |
| --- | --- |
| `?sound=0` | no sound at all |
| `?audio=ai` or `?audio=synth` | prefer pre-generated Google AI (Lyria 3 / Flow Music) assets when present (default), or force the procedural AudioWorklet synth |
| `?music=1` | the place's music |
| `?voices=babble` or `?voices=speech` | a voice for what people say (shared world only) |
| `?radio=0`, `?radio=1`, `?radio=baydrive`, `twinpeaks` or `fillmore` | the car radio's first station: off, Bay Drive FM, or the one named |
| `?engines=sim` | each combustion car plays its own simulated engine (below) instead of the shared engine beds; the same as Settings → Engine sound → Simulated, for this visit |

## A car's own engine

Every combustion car plays its own engine, simulated (**Settings → Engine sound → Simulated**, the default since #2503). **Shared** (or `?engines=shared` for one visit) plays one recorded engine for every car. The choice can be switched while driving, to hear the two side by side, and it is kept in the browser (`vw.engineSound`). All eight combustion engines now run on the simulator's multi-source physical tailpipe model, soft driveline load, and free-idling governor (below). [engine-sim](https://github.com/ange-yaghi/engine-sim) by Ange Yaghi (MIT), kept and changed in [tools/engine-sim](https://github.com/voxelwright/voxelwright/tree/main/tools/engine-sim), simulates the crank, pistons, valves and gas of an engine design and makes its sound from the exhaust, intake, block and mechanical bay. Every combustion car's engine is now simulated live as you drive ([below](#a-live-engine)). The loops described here play only where the live engine cannot run: [engine-loops.mjs](https://github.com/voxelwright/voxelwright/blob/main/engine/sound/engine-loops.mjs) renders each engine ahead of time and the page plays the loops.

| Car the loops were made for | Engine |
| --- | --- |
| Richter K3 | 3.0 L inline-six turbo |
| sports coupe | 4.5 L flat-plane V8 |
| Apex Courier RS | 2.5 L turbo flat-four, unequal-length headers |
| blue saloon, and any car a player makes | 2.0 L inline-four |
| delivery van | 3.5 L 60-degree V6 |
| box truck | 7.4 L big-block V8 |
| kart | 206 cc single (a racing kart's four-stroke) |
| FogRunner 150 moped | 150 cc single |

Several of these cars have since left the game. Which car plays which loop is [profiles.json](https://github.com/voxelwright/voxelwright/blob/main/tools/engine-sim/engines/voxelwright/profiles.json): its `match` is tested against the car's name. Electric cars and scooters keep their own beds.

**How a set is made.** For each engine, `engine-loops.mjs` runs engine-sim on a soft driveline load at a ladder of rpm from idle to redline, each rung at most 28% above the last, once with the throttle open (on load) and once closed (off load: the car coasting, the engine turned by the wheels), plus a 4 s free-idling loop on its own governor at idle. From each render it cuts a loop of a whole number of engine cycles (two turns of the crank), about 1.2 s (4 s for free idle), on the crank marks the renderer writes, and folds its last 30 ms over its first so it comes round without a click. Each loop is set to a designed loudness, from -27 dB at idle to -17 dB at redline on load, and off load 4 dB under that at idle (the game idles on the off-load set) and 8 dB under at redline, and the loops are laid end to end, each twice, in one 128 kbps mono MP3 per engine (about 0.6–0.9 MB). The manifest's `engines` entry says where each loop's window starts. The window starts half a loop in, so if a browser's decoder shifts the file by a few milliseconds the window still holds the same periodic sound.

**An engine that is not held still.** A real engine never repeats a cycle: each burn is a little faster or slower than the last, the crank speeds up at every firing, and an idle wanders by half a percent to a percent. Measured against real vehicle recordings, the first renders were the same cycle over and over, suffered from collector-to-valve comb cancellation and orifice-singularity overrun noise, and ran through notched legacy impulse responses. The simulator now draws each burn (flame speed, kernel delay, per-cylinder port variance, and rare partial burns/misfires) and radiates five coupled physical paths at 22,050 Hz: linear acoustic tailpipe outflow, primary-delayed outward valve blowdown pulses through physically parameterized cavity/pipe formants and silencer roll-off, RPM- and Mach-scaled exhaust turbulence, throttle-gated intake airbox induction pulses, and engine-block low-end combustion thrust with a displacement-scaled steady mechanical bay bed. All eight profiles in `profiles.json` use `"load": "soft"` and `"free_idle": true`.

**How it plays.** [sim-engine.ts](https://github.com/voxelwright/voxelwright/blob/main/engine/page/sound/sim-engine.ts) cuts each loop out of the decoded file and hands them to the synthesiser's audio thread ([dsp.ts](https://github.com/voxelwright/voxelwright/blob/main/engine/page/sound/dsp.ts) `EngineLoops`, the `village-engine` worklet). The game's rpm (0.15 at idle, 1 at the shift) becomes the engine's own between its idle and redline, with smooth flywheel gear-shift ramps, brief shift throttle cuts, and smoothed load in [living.ts](https://github.com/voxelwright/voxelwright/blob/main/engine/page/living.ts). Every loop is read from one engine phase using 4-point Catmull-Rom cubic interpolation so each sounds cleanly at any rpm and the two rungs either side stay in step; they are crossfaded by amplitude on log rpm. When the loops arrive, each rung's mean cycle is lined up with its neighbour's, so a decoder that shifts the file cannot put them out of step. The pedal crossfades on load and off load (equal power, eased over 60 ms). It goes into `VehicleAcoustics` (cabin FIR/tail tuned to keep comb coloration under 2.7 dB alongside moving-wall Doppler image sources). While it sounds, the shared `engine` and `engine_high` beds and the synthesiser's engine stay silent; the `turbo` whistle, tyres, road and foley are unchanged. Until a car's engine has loaded, or when there is no engine pack, the shared beds play as before.

**Checked by** `node engine/test/engine-loops.mjs`: each loop turns within 2% of the rpm it is played as and sits on the harmonics of its own engine cycle (rpm / 120 for a four-stroke), at least 6 dB above the gaps between them and above the same comb a semitone off, there is no click where it comes round, the window is periodic, the player's level between any two rungs stays within 3 dB at any start phase (and the check fails when the rungs are put out of step), off load is at least 3 dB under on load, and on load does not get quieter as rpm rises. An engine that idles by itself is held differently at idle: its loop must be 0.6 to 0.93 like itself one cycle later (a held or motored engine is 0.98, and that check fails on the Richter's old file), the comb is not applied to it (a 1% wander moves its 48th harmonic half a tooth, and real idles score 0 to 23 dB on it), and between it and the rung above the level may dip 4 dB, since a firing idle and a driven engine are different sounds. It also holds the player's sums and that every car in `profiles.json` gets its engine.

To change an engine, edit its `.mr` under `tools/engine-sim/engines/voxelwright/`, then:

```sh
uvx cmake -S tools/engine-sim -B tools/engine-sim/build && uvx cmake --build tools/engine-sim/build -j 16
node engine/sound/engine-loops.mjs --only b58
node engine/test/engine-loops.mjs --only b58
```

### A live engine

Every car in the Valet that burns fuel is simulated while you drive (#2503). A loop can only repeat what was rendered, so a lift, a gear change or the limiter was a crossfade between steady sounds. A live engine does them itself.

| Car | Engine |
| --- | --- |
| Richter K3 | 3.0 L turbo straight six |
| Sports coupe | 4.5 L flat-plane V8 |
| Hoshi WRT | 2.5 L turbo flat four, unequal headers |
| Kensho Rove, and any car a player makes | 2.0 L four |
| Racing kart | 206 cc single |
| Caliber Interceptor | 6.2 L cross-plane V8 |
| Valor Duelist, Caliber Hawk | 6.2 L supercharged cross-plane V8 |
| Adler V8 GT | 4.0 L twin-turbo cross-plane V8 |
| Steiner 990 Turbo | 3.7 L twin-turbo flat six |
| Toro Furia Classic, Toro Furia 6.0 | 6.0 L V12 |
| City Bus | 8.9 L turbo diesel six |

The Valet's other nine vehicles are electric and keep their own sounds. A car added to the Valet that burns fuel needs a name in `LIVE_ENGINES`, or `engine-live.mjs` fails.

**The simulation** is [engine/core/engine-sound](https://github.com/voxelwright/voxelwright/blob/main/engine/core/engine-sound/src/sim.rs), a small Rust crate ported from the sound part of [Firing Order](https://github.com/Meenic/firing-order) by Meenic (MIT). It works out the gas in each cylinder and the pressure waves in the intake and exhaust pipes, with a turbo and its blow-off or a supercharger, a diesel's clatter, pops off the throttle, a limiter and an idle governor. It adds the noise of the engine bay, which the original leaves thin at idle. [spec.rs](https://github.com/voxelwright/voxelwright/blob/main/engine/core/engine-sound/src/spec.rs) describes each engine: its cylinders, firing order, pipes, idle and redline. It runs at twice the speaker's rate and costs about 0.15 to 0.2 ms of each 2.7 ms audio block on the desktop.

**The game stays in charge of the revs.** Its rpm, pedal and gears are unchanged. The simulated crank is pulled to the game's rpm through a springy driveline, almost free at idle and loose at the limiter, so it follows within 5% of the redline and still shakes, flares and bounces by itself. Gear changes and exhaust pops reach it as events, and it makes their sounds in place of the samples. The `turbo` bed is silent while it plays, since it has a turbo of its own.

**In the page**, [live-engine.ts](https://github.com/voxelwright/voxelwright/blob/main/engine/page/sound/live-engine.ts) picks the engine by the car's name (`LIVE_ENGINES`, in the order of `ENGINES` in `spec.rs`; a car with none of its own plays the 2.0 L four) and loads `engine/page/engine-sound.wasm` (71 KB) the first time one is wanted. The `village-live-engine` worklet in [dsp.ts](https://github.com/voxelwright/voxelwright/blob/main/engine/page/sound/dsp.ts) runs it in the audio thread. If the wasm does not load or fails, or the device spends over 60% of its audio time on it for two seconds running (`Pace` in `dsp.ts`), the car plays its rendered loops for the rest of the visit.

**Checked by** `cargo test` in `engine/core/engine-sound` (it idles by itself, keeps to the game's revs, bounces off the limiter, costs nothing when silent) and `node engine/test/engine-live.mjs`: the sound is on the harmonics of its own cycle at the rpm asked for, the idle has at least -20 dB of itself between 500 Hz and 2 kHz and no hiss, a pop is heard, every fuel-burning car in the Valet has one engine and no engine is without a car, leaving the car silences it, a block stays under 1.2 ms on average, and a page that cannot load the wasm plays the loops. `--wav <dir>` writes a drive to listen to, peaking at -12 dBFS.

## AI audio (Google AI Lyria 3 music + fal.ai ElevenLabs SFX v3)

When a pre-generated AI audio pack is present in `engine/page/sound/ai/manifest.json`, [ai.ts](https://github.com/voxelwright/voxelwright/blob/main/engine/page/sound/ai.ts) replaces procedural place music and car radio FM stations (`baydrive`, `twinpeaks`, `fillmore`) with **Google AI Lyria 3** tracks, replaces all 16 continuous ambient/vehicle beds and 101 built-in world, vehicle, combat, delivery, and stunt SFX with **fal.ai ElevenLabs Sound Effects v3** clips, and serves 17 recorded combat, impact, vocal, and weapon-handling Foley cues (`PACK_SFX_CUES` / `PACK_SFX_ITEMS` in [ai-catalog.mjs](https://github.com/voxelwright/voxelwright/blob/main/engine/sound/ai-catalog.mjs)) extracted from Nox Essentials (CC0) and Sonniss GDC 2026 (EULA) archives by [engine/sound/packs/](https://github.com/voxelwright/voxelwright/tree/main/engine/sound/packs).

- **Powertrain-aware vehicles & autonomous Waymo/PayMo audio**: Driven vehicles route distinct beds, one-shot foley, and horns by powertrain (`SET.engineKind` via `powertrainOf` in [living.ts](https://github.com/voxelwright/voxelwright/blob/main/engine/page/living.ts)):
  - **Combustion cars**: each car's own simulated engine, live or as loops (see [A car's own engine](#a-car%E2%80%99s-own-engine)); the shared dual-RPM `engine` + `engine_high` crossfade plays until it loads or when there is none. Also the `turbo` boost whistle, 6-speed shifts, and exhaust overrun pops.
  - **Electric cars** (PayMo robotaxis, Pious Hybrid, EVs): single-speed direct drive with low-speed AVAS harmonic hum (`ev_hum`), smooth traction inverter whine (`ev_motor`), soft power-latch door (`world_ev_door`), boot chime (`world_ev_start`), and electric torque surge (`world_ev_boost`) with zero combustion shift or exhaust pops.
  - **Electric scooters** (`VoltZip E-Scooter`): brushless hub-motor whirr (`scooter_motor`), light 10-inch wheel asphalt buzz (`scooter_roll`), rental unlock/lock digital chirps (`world_scooter_unlock`/`lock`), metallic handlebar bell (`world_scooter_bell`), and light curb landing clack (`world_scooter_thump`).
  - **Autonomous robotaxis in SF traffic**: spatialized passing AVAS hum (`waymo_avas`) plus lifelike stuck-in-traffic cues (`world_waymo_stuck_chime`, `world_waymo_hazard_tick`, `world_waymo_lidar_scan`, `world_waymo_brake_sigh`, `world_waymo_support_beep`, `world_waymo_reverse`, and `world_waymo_yield`).
  - **Police & emergency sirens (CC0)**: spatialized `police_wail` and `police_yelp` siren loops (falling back to the `policeSiren` synth voice under `?audio=synth`), plus Audio Studio-editable `police_hilo`, `police_piercer`, `police_wail_alt`, `police_yelp_alt` beds and `police_airhorn` / `police_manual_blip` one-shots from Freesound pack `3714` (`guitarguy1985`, CC0).
- **Same spatialization and ceiling**: Every AI sample and bed routes through Web Audio distance attenuation, stereo panning, speed-of-sound delay (`far / 343` s), distance low-pass, underwater/cabin muffle, Cleave/Time `worldHush`, music ducking, and a shared `-1 dBFS` master ceiling stage on `voice.out`. MP3 warmup is deferred until `AudioContext` unlocks so cold page load stays under the wire budget. Decoded PCM `AudioBuffer`s are split into two bounded LRU pools: streaming tracks/beds (`BUDGET.audioCacheBytes`: 16 MiB on phones, 48 MiB on tablets, 192 MiB on desktop) and a dedicated short-SFX pool (`sfxCache`: 4 MiB on phones, 12 MiB on tablets, 32 MiB on desktop). Stream eviction always drops idle tracks/beds oldest-first and never evicts the newly admitted buffer or any currently playing bed or track (temporarily exceeding the cap instead of silencing audio), while short one-shot SFX never share eviction pressure with music/beds/radio and never thrash; on a cold SFX miss, `playSfx` starts decoding in the background. The recorded-world one-shots stay quiet while their samples load. Older gameplay paths can still use synthesized effects. Phones also skip eager bed warmup and multi-variation SFX pre-decoding, lazy-loading each bed/clip on demand, and preload the next radio station track only when its decoded PCM fits alongside playing audio.
- **Live synthesis**: `dsp.ts` plays instruments, custom realm-rule patches and modes, and legacy built-in effects when their samples are unavailable. New environmental cues use samples only.
- **Generating or importing assets**:
  ```sh
  # Preview fal.ai ElevenLabs SFX v3 catalog (~$0.50 for all 16 seamless beds + 101 bespoke SFX)
  node engine/sound/generate-ai-audio.mjs --provider fal --dry-run

  # Generate all beds and SFX via fal.ai (uses FAL_KEY or the OS keyring `village-fal`: macOS Keychain or Linux `secret-tool`)
  node engine/sound/generate-ai-audio.mjs --provider fal

  # Generate place music & car radio tracks via Gemini Interactions API (Lyria 3 Clip / Pro)
  GEMINI_API_KEY=... node engine/sound/generate-ai-audio.mjs --provider gemini --only music,radio

  # Or import exported .mp3/.wav tracks from Google Flow Music (flowmusic.app)
  node engine/sound/generate-ai-audio.mjs --import /path/to/flow-music-exports

  # Rebuild pack inventory metadata and extract/verify recorded Nox & Sonniss combat Foley cues (<5 ms onset, <= -1 dBFS)
  node engine/sound/packs/inventory.mjs
  node engine/sound/packs/extract.mjs --verify-only
  ```

Pass `?audio=synth` (or toggle **Google AI (Lyria)** vs **Procedural Synth** in `/page/sound/lab.html`) to A/B compare against the AudioWorklet synthesiser. See the [game-sound skill](https://github.com/voxelwright/voxelwright/blob/main/.agents/skills/game-sound/SKILL.md) for audio pipeline details.

## The opening mission's voices and score

Act 0 has its own clips in `engine/page/sound/ai/intro/` (#1972). `games/voxels-world/sound/intro-catalog.mjs` says what each one is, `games/voxels-world/sound/intro-audio.mjs` makes them and writes the table the game reads (`games/voxels-world/places/sf/intro/clips.ts`). Every clip peaks at or under -12 dBFS. The builder refuses a louder one.

- **Score** (`intro/score.ts`): Lyria 3 sections in D minor at 120 BPM that follow the chase's beats: a muted bass on the bridge, the full band downtown, almost nothing while hidden, an easy groove once clear, one last chord at delivery. At a smash, a drop or a jump the music gets out of the way and leaves one hit. `moveFor` is the whole table of what happens when.
- **Voices** (`intro/radio.ts`): a line is found by its words, so a rewritten line loses its old clip. Its caption lasts as long as the clip. A line with no clip is a caption only; the browser's own voice speaks none of the mission's lines. The engine, the score and any station step back while someone talks.
- **The car's radio** (`scene-music.ts`): a station left playing last visit is held silent during Act 0 and comes back after Mack's scene. A station the player picks meanwhile wins, and the score stops.

```sh
node games/voxels-world/sound/intro-audio.mjs score             # build the score (asks Lyria only for takes it has not kept)
node games/voxels-world/sound/intro-audio.mjs voices            # list the lines without a take, and what they would cost
node games/voxels-world/sound/intro-audio.mjs voices --spend    # ask Gemini's speech model for them (paid, at most 100 calls)
node games/voxels-world/test/intro-sound.mjs        # the clips, their peaks, the captions, the score's hand-overs
```

## Add a sound

<Steps>
<Step title="Write the patch">
A material or world sound goes in `kinds.ts`, a word rules can ask for goes in `likes.ts`, and a made thing's sounds go in its record's `sounds`. To have a model write a thing's sounds, `voice.mjs` asks your own Claude Code with the brief in `brief.ts` and checks the reply with `sounds()`:

```sh
cd engine
node voice.mjs "a kalimba" --out kalimba.json
```
</Step>
<Step title="Play it from where it happens">
Call `voice.play(patch, { at, force, size, reach })` from `world.ts` or the code that knows the event. For a sound that lasts, use `hold()` and `release()`, or a new bed level in `SET`.
</Step>
<Step title="Listen">
Run `npm run serve` in `engine/` and open `http://127.0.0.1:5740/page/sound/lab.html`. The lab plays every sound by hand, takes a patch of your own, and shows what is sounding and what the audio thread costs.
</Step>
<Step title="Check">
Run the checks below. A new word in `likes.ts` must also be written into `plugins/sound/guide.txt`, or the sound plugin's check fails. A new `SET` level needs its slot in `SET`, `SETS`, `LEAST`, `MOST` and the constructor's starting levels. A new benchmark clip changes the baseline: accept it on purpose.
</Step>
</Steps>

## Judged with nobody listening

The agents that build the engine cannot hear it, so a judge scores it instead. It renders fixed clips, measures them, and compares each measure with the range that well-made reference audio of the same kind lies in.

```mermaid
flowchart LR
  B[ears/bench.mjs: renders the benchmark clips through dsp.ts in Node] --> W[WAV files and manifest.json]
  W --> J[judge.py measure] --> MJ[measures.json]
  MJ --> SC[score.py clips, against ranges.json] --> SJ[score.json]
  SJ --> G[test/judged.mjs, against baseline.json] --> V[ok or FAIL]
```

- **The clips** are what the engine plays: steps, blows on each material, breaks, blasts, kept words, held tones, beds, the three instruments, each mood's music from two seeds, a handover between places, and three mixes of music with the world over it. Each mix is also rendered as world alone and music alone. The seeds are fixed, so a different result is the change's own.
- **The measures** ([measures.py](https://github.com/voxelwright/voxelwright/blob/main/engine/ears/measures.py)) are numbers an ear would name: loudness and its range, peak to loudness, stereo width, spectral balance in bands (sub, bass, mud, harsh, air), sharpness, roughness, beating, attack and decay times, how many partials ring, and for music its pulse, key clarity, onsets and whether it comes back to a figure. Timbre is measured with the clip brought to -23 LUFS, so no measure is loudness in disguise.
- **The ranges** ([ranges.json](https://github.com/voxelwright/voxelwright/blob/main/engine/ears/ranges.json)) are the 5th to 95th percentile of each measure over reference recordings, grouped by kind (impact, step, break, blast, one-shot, bed, music, instrument and others). The recordings stay outside the repository; only the ranges are kept, so the check needs no reference audio.
- **The score** of a clip is 100 less the mean cost of its measures (a measure outside its range costs how far out it is, in range widths, up to one), less 25 for each hard fault: clipping, DC offset, or a world event buried under the music. Each fault is printed in words, such as "thin: no low end".
- **The gate** ([test/judged.mjs](https://github.com/voxelwright/voxelwright/blob/main/engine/test/judged.mjs)) fails on any hard fault, on a measure newly outside its range, on a clip more than 1.5 below its accepted score, or on a mean more than half a point down. `--accept` writes the new scores to `baseline.json`; say in the pull request what moved.

Commands, setup and every file are in the [ears README](https://github.com/voxelwright/voxelwright/blob/main/engine/ears/README.md).

## Audio Workbench and MCP

For iterating on the pre-generated AI sound effects, ambient/vehicle beds, place music, and FM car radio stations (`engine/page/sound/ai/`), run the local Audio Workbench:

```sh
npm run audio
```

It serves a local studio web app at `http://127.0.0.1:5750` (`engine/sound/workbench/server.mjs`) backed by `engine/sound/workbench/library.mjs` (persisting custom prompt/config edits and stations in a local JSON overrides file beside `engine/sound/ai-catalog.mjs` on save):

- Inspect every sound, bed, place music track, and FM radio track alongside its prompt, model, duration, prompt influence, variations, loop/LUFS settings, and waveform.
- Quickly regenerate any sound with the same or edited settings (`fal-ai/elevenlabs/sound-effects/v3` or Gemini `lyria-3-clip-preview` / `lyria-3-pro-preview`), upload a local audio file, or import from an HTTP(S) audio link into a staged preview draft — A/B compare against the saved audio, then save to `engine/page/sound/ai/` and `manifest.json` or discard.
- Manage FM car radio stations: create new custom stations, edit metadata, add tracks (by AI generation, file upload, link, or existing library track), reorder playlists, and remove tracks. Custom stations and multi-track playlists load automatically in-car via `manifest.json`.
- The page is the **Audio-03** mastering console built on the [Voxelmorphism kit](/kit) and its modular hardware craft runtime (`data-vx-surface="hardware"`): a full-bleed stitched desk mat frames the straight-on console chassis, inheriting all nine persisted `vw.hwBuild` axes live across the seven presets (`Obsidian & Walnut`, `Prism Poly`, `Bay Mist Horizon`, `Carbon Low-Pro`, `Glossy White Ceramic`, `Atomic Jade`, `Atomic Purple`) via `applyHardwareBuild` and linking to [Finish & Fittings](https://voxels.world/studio/finish) (a relative link when the page is served under `/studio/audio/` or `/audio/`). The top header pairs `Audio Studio` / `VOXELWRIGHT · Audio-03` and an emerald equalizer LED with a recessed 4-tab mechanical bank (`Effects`, `Beds`, `Music`, `Radio`, carrying the continuous Ridgeline field inlay on `Bay Mist Horizon`), provider pinhole LEDs (`fal.ai`, `Lyria 3`), sculpted PBT keycaps (`drafts`, `MCP`, `Save all`, `Finish & Fittings`), and zero quick-switch theme dots. The left cue browser uses a recessed scrollable aperture (`.vx-craft-aperture`) with upper/lower clipping lips, a milled vertical fader scrollbar (`data-vx-fader`) synced bidirectionally with wheel/drag/keyboard scroll, and plain cue rows (`.vx-craft-row`) with unlit/lit left LED grooves and play keycaps in dark sockets. The right workspace pairs a recessed smoked-glass `FIELD SCOPE` (dual Vermilion + emerald oscilloscope traces) with a horizontal dual-row discrete circular pinhole LED `STEREO VU dBFS` panel (`-24` to `0 dBFS`, strictly semantic emerald → amber → vermilion across every theme via `mountStereoVu`), four `MONITOR TRIM` knurled rotary encoders (`GAIN`, `PITCH`, `DECAY`, `LOWPASS`), a 3-tab mechanical workshop bank (`AI prompt`, `Upload file`, `Import link`) over a dark matte prompt cavity, and a docked bottom transport bar with a sculpted play keycap, recessed OLED readout with raised 3D `<kbd>` hints (hidden on coarse pointers), a dark-troughed slotted scrub fader (`bindHardwareRange`), a `Loop` keycap with pinhole LED, and a horizontal cylindrical knurled `VOL` roller. The server sends `engine/kit/`, `engine/blocks/` and `engine/probe/` itself (TypeScript with its types stripped, as `engine/kit/tools/serve.mjs` does), so the kit draws with the engine's renderer from the same origin on `127.0.0.1` and through Tailscale Serve. The library list keeps its own plain rows (with inline mini waveform previews on mobile) so 103 cues cost no GPU canvases; the detail pane releases range bindings and kit parts on every rebuild with full bottom clearance above the docked transport bar.
- The Audio Studio scope draws the saved waveform in cyan and the draft in amber. The stereo meter illuminates individual segments. The channel controls and save row sit above the transport.
- Keys: Space plays or stops, ↑ and ↓ move through the list, Enter or Space on a focused cue or station row opens its detail, R (etched on the Regenerate key) regenerates, ⌘S (Ctrl+S) saves the selected draft. Below 860 px wide the page shows the list or the detail, with a back key, 44 px touch targets and 16 px fields; below 560 px (including `390×844` mobile portrait) safe-area-constrained enclosure rails frame the rack, the header collapses cleanly to `Audio Studio` / `VOXELWRIGHT · Audio-03` beside a single status LED dot + `Finish` + `MCP` + `Save all` with zero overlap, the 4-tab bar sits cleanly below, `<kbd>` hints hide on coarse pointers, and the compact transport houses the play key, readout, scrub fader, `Loop` keycap, and `VOL` roller. A phone on its side (at most 520 px tall, at least 640 px wide) gets one row of mode keys, one row of transport, and the library beside the detail. No pane scrolls sideways.
- The server hands the page the kit's own modules and the engine modules they import (`engineModules()` in `engine/kit/browser.mjs`), and nothing else from `engine/page/`.
- **MCP access (`voxelwright-audio`)**: `engine/sound/workbench/mcp.mjs` (wired in `.mcp.json`, `.claude/settings.json`, `.codex/config.toml`, and `.agents/plugins/voxelwright-audio/`, and mounted at `POST /mcp` on the workbench server) exposes 17 tools so AI agents can inspect, regenerate, import, save drafts, and manage radio stations with live SSE updates in the browser UI.
- **Public hosting ([Audio Studio](https://voxels.world/studio/audio/))**. `deploy/assemble-audio.mjs` and `deploy/audio-worker.mjs` serve the bundled UI, kit, and fallback audio directly from Cloudflare Workers Static Assets for public read-only listening, while locking all edits, drafts, staging audio, and remote MCP behind Cloudflare Zero Trust Access and forwarding live API/`ffmpeg` operations to `engine/sound/workbench/server.mjs --mode hosted` (`services/deploy/audio-server/`). Remote clients send Streamable HTTP requests to `https://voxels.world/studio/audio/mcp`. The local workbench still exposes `POST /mcp` at its own origin.

The Audio Studio scope draws the peak envelope of the selected cue. When analysis is unavailable, the scope shows its grid until peaks are available. The public studio can open in a same-origin frame inside the game. Local preview uses the public catalogue and has no authoring credentials.

## The racing mix

While you race, `mixer.ts` ducks the mix by priority, in the manner of RAGE's. There are four tiers, highest first:

| Tier | What is in it | Ducked? |
| --- | --- | --- |
| Player | the engine, turbo, tyre and road beds, the vehicle's own foley, your horn, crashes and pass-by whooshes (`BUS.impact`, and `BUS.vehicle`) | never |
| World | everything else on the world's bus (`BUS.world`): blasts, breaking things, rubble, tool blows, steps, combat, a rule's sounds, the radio's tuning clicks | a little |
| Radio | the FM stations, the place's music, and an external stream's volume | a lot |
| City | rain, wind, surf, fire, far robotaxis and traffic horns (`BUS.ambient`) | the most |

Five flags say what the race is doing. Each lowers the lower tiers by some decibels and takes the top off them, with its own attack and release (seconds to cover 90% of the way). Depths add, to at most -30 dB; the low-pass is the lowest of those on.

| Flag | Where it comes from | Attack / release | World | Radio | City |
| --- | --- | --- | --- | --- | --- |
| `zoneSlowMo` | the page: `voxelwright:zone` with `{ active }`, or `hearing().racing('zoneSlowMo', on)` | 0.12 s / 0.9 s | -4 dB, 5 kHz | -10 dB, 1.8 kHz | -14 dB, 1.4 kHz |
| `inTunnel` | read each frame from the room `acoustics.rs` measured (enclosure 0.6 and RT60 0.9 s to enter, 0.45 and 0.7 s to leave) | 0.25 s / 0.7 s | none | -2 dB | -12 dB, 2.5 kHz |
| `nearMiss` | `voxelwright:nearmiss`, held 0.6 s | 0.03 s / 0.5 s | -2 dB | -6 dB, 5 kHz | -6 dB |
| `pursuitBreakerSmash` | `voxelwright:pursuit-breaker-smash`, held 1.4 s | 0.015 s / 1.1 s | -3 dB | -16 dB, 1.2 kHz | -18 dB, 1 kHz |
| `highSpeed` | the driven car's speed, on at 130 km/h and off under 110 | 0.5 s / 1.2 s | none | -2 dB | -6 dB, 8 kHz |

The ducks reach the synthesiser as six numbers (`DUCK`: a gain and a cutoff for the world, radio and city tiers). It applies them before the room, and what a ducked tier sends to the room goes down with it, so the room's signature (`acoustics.rs`: RT60, early reflections, breach diffraction) is never touched: a crash in a tunnel keeps the tunnel's tail while the weather and the radio sink under it. The sample layer is told the same gains: the radio and the beds it plays are scaled by the tier's gain, and a one-shot is scaled when it is played. The low-pass reaches the synthesiser, one-shot samples, the AI pack's music bus (one filter at its head) and its city beds (rain, wind, fire, surf, robotaxi hum, through their own filters). The player's beds share a bus with the city's, so they are never filtered. The matrix stacks with the older duckers, which are still there: the synthesiser's own world-over-music sidechain, and the horn and crash duck in `radio.ts`. With every flag on, the radio and the city reach the -30 dB floor. The page raises both events itself (`features/racing-mix.ts`): the Zone while a spell has slowed the world below 0.6 of its pace (until it is back above 0.8), and a pursuit-breaker smash when the driven car crashes hard (a crash strength of 0.6 or more) above 50 km/h while a police or ambulance siren is on in the street. The Race Tuner's Audio ducking sets the mixer's `scale` (0 to 2): every depth is multiplied by it and every dulling goes that much of its way, so 0 never ducks and 1 is the matrix above.

## Checks

All eight are in `npm run check` in `engine/`. To run one:

```sh
cd engine
node test/sound.mjs     # Node only
node ../games/voxels-world/test/sound-audit.mjs # Node only: volume/mute routing, tab-blur suspend, iOS unlock, footsteps, sirens & pause cleanup
node test/music.mjs     # Node only
node test/judged.mjs    # Node and uv
node test/heard.mjs     # the installed Chrome
node test/played.mjs    # the installed Chrome
node test/sounded.mjs   # the real server and Chrome
node test/drive-quiet.mjs # the real page and Chrome
node test/radio.mjs     # Node, then the installed Chrome (--node-only for Node alone)
node ../kits/test/sound-combat.mjs # Node only: offline DSP checks for combat, lightsabers, ballistics, and tennis
node test/acoustics.mjs    # Node only: compiled Wasm core voxel acoustics + Synth early reflections, RT60, breach diffraction & CEILING
node ears/race-mix.mjs     # Node only: the racing mix, a fixed ten-second race through the ducking matrix
node test/ai-audio.mjs  # Node + Chrome: Lyria 3 CLI/importer/slicer + real Web Audio Google AI playback & ceiling
node test/audio-workbench.mjs # Node + Chrome: Audio Workbench service, HTTP + stdio MCP, radio CRUD & web UI
node test/listen.mjs --out clip.webm   # not a check: records picture and sound together
```

| Check | What it proves |
| --- | --- |
| `ai-audio` | Lyria 3 response parsing, Flow Music import & ffmpeg loop/onset slicing, Web Audio Google AI music/bed/SFX replacement, spatial delay, underwater muffle, `-1 dBFS` ceiling, and `?audio=synth` fallback |
| `audio-workbench` | Audio Workbench catalog & prompt persistence, staged regeneration/upload/URL drafts, A/B waveform analysis, FM radio station & multi-track playlist CRUD, HTTP & stdio `voxelwright-audio` MCP, kit files served same-origin (and on `*.ts.net`) with nothing outside `kit/`, `blocks/` and `probe/`, Audio-03 hardware craft controls & 7-theme runtime, headless DOM canvas lifecycle, and the Chrome web UI on kit & hardware craft parts with no part or canvas build-up over 20 cue switches; at 1440×900, 390×844 and 844×390 every view and sub-tab has no sideways scroll, no clipped tabs, selects or key banks, and landscape shows the list beside the detail |
| `sound` | patches do what their words say (steel rings longer than brick, a bigger piece is lower, strings are in tune), the form refuses what is not a patch, nothing passes the ceiling, and what a block costs |
| `sound-audit` | Master/SFX/Music volume scaling & Mute persistence (`vw.audioPrefs.v1`), iOS `audioSession` & interruption recovery, tab-hide suspend across `sound.ts`/`radio.ts`/`kit`, elevated/landing footsteps & water splash, unified street/police sirens, phone/garage SFX, and pause loop cleanup |
| `sound-combat` | every combat, lightsaber, ballistic, and tennis patch validates as strict data, renders non-silent output under `CEILING` with zero NaN/Inf, and hits its spectral/modulation checks (`parryClash` brighter than `bluntHit`/`shockwaveBoom`, `saberUpdate` Doppler pitch/brightness modulation, open vs occluded shockwave, sweet-spot vs rim tennis pop) |
| `acoustics` | compiled Wasm core 32–64 ray room probes (open sky vs concrete tunnel slap-echo vs concrete/wood/foliage rooms) and live wall-breach diffraction wired into `dsp.ts` `Synth` and `world.ts` `hearing()` at 44.1 and 48 kHz with zero NaNs and strict `CEILING` headroom |
| `race-mix` (`ears/race-mix.mjs`) | a fixed ten-second race (cruise, tunnel, near miss, Zone, pursuit-breaker smash, recovery) rendered with the racing mix on and off, each tier measured as the synthesiser leaves it: the player's tier is identical sample for sample, the radio and city duck by what the matrix says and in tier order, each flag's attack and release are inside bounds, the low-pass dulls what it should, a tunnel crash keeps its RT60 and early reflections, the mix peaks under the ceiling with nothing dropped or reset, and the same race renders to the same samples |
| `music` | the rules measure what they say, the search beats chance, every note is in the mood's scale, a handover leaves no hole and no click |
| `judged` | the judge, above |
| `heard` | the real page with its sound tapped as it leaves the synthesiser: what the page does makes the sound it should, when it should, as loud as it should |
| `played` | the lab with real keys and touches: a key sounds the right note soon, a held note lasts as long as the key, a piano key let go is damped |
| `sounded` | a rule's sound on the real server and page: placed where the rule put it, late by distance, and what no rule should send is not heard |
| `drive-quiet` | a car driven on clear road up to about 55 km/h and braked plays no struck-material sound (a driven car's own speed changes once rang `HIT.steel` a few times a second) |
| `radio` | each station composes in scale with no gap and stays under the ceiling, the tuning sounds and whooshes are bounded, a whoosh is silent below 70 km/h, pans to its side and sweeps down, and NPC cars start with a random station and remember the last station used per car; in Chrome, Q opens the full radio UI while driving (N and R do not), the name shows and fades, the station is remembered, the horn ducks it, and the near-miss event whooshes |

`listen.mjs` records a clip for someone who was not there; it measures nothing. No check can say whether a hammer on brick sounds like one. That is what the lab is for.

The [game-sound skill](https://github.com/voxelwright/voxelwright/blob/main/.agents/skills/game-sound/SKILL.md) holds the sources, measurements and limits behind all of this. The kit's interface cues in `engine/kit/src/core/sound.js` (recorded switch clicks and a few short synthesized cues) are separate from this engine; see [the kit](/kit).

## Vehicle acoustics

Vehicle acoustics are enabled by default. In landscape (with **Behind-the-wheel camera** enabled in Settings or `?seat=1`), press V while driving to switch views. Drive the same narrow street in chase and cockpit views, then pass under a roof with walls on both sides. Damage a window while seated and compare the seal before and after repair. Add `acoustics=0` to the URL and reload for the original mix with the same seat camera. Both sampled vehicle beds and the procedural engine, road and exhaust pop use this path.

Five rays read the edited 10 cm world around the driven vehicle when it moves (`> 4` cells or `> 0.12` rad, spaced at least `0.06 s`, or every `0.25 s` stationary, and immediately on entering or leaving a car; cabin `seal` still updates every frame). The four horizontal rays reach 12.5 m and the roof ray reaches 6.5 m. Up to four voxel faces return directional echoes whose pitch follows the changing mirror-to-ear distance. Glass, concrete, steel and rock return brighter echoes than brick or plaster. Opposing lateral walls within 10 m and a roof feed the echoes back into a tunnel tail.

To keep audio updates allocation-free during gameplay, `sound.ts` tracks sent `SET` values so unchanged parameters are not posted to the AudioWorklet each frame, and `sound/ai.ts` dirty-tracks `AudioParam` ramps and coalesces `refreshBeds()` across calls within the same turn via a microtask while starting newly audible beds synchronously.

Inside an enclosed cockpit, eight nonzero stereo impulse-response taps model arrivals from 1.3 to 41 ms. A damped feedback line extends the decay to a nominal 80 ms RT60. The synthetic response uses a measured cabin decay as its target. Tap placement is approximate. Each window's damage reduces the seal, with full damage opening it. The game currently has no separately operable car window or door. [Kaplanis, figure 7](https://vbn.aau.dk/ws/files/549544266/PHD_Neofytos_Kaplanis_E_pdf.pdf#page=45)

Run `node engine/test/acoustics.mjs` after building the core to check tunnel geometry, Doppler, transition sample steps and CPU on the current machine. The fixed vehicle buffers occupy about 75.4 KiB at 48 kHz (at most 105.3 KiB at higher rates), including two mix blocks and control data. Browser overhead and whole-tab iPhone memory require a device measurement.
