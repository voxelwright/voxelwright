// Google AI (Lyria 3 / Flow Music) audio catalog for Voxelwright.
// Defines every place music mood, car radio FM station, ambient loop bed, and SFX sound-design source pack
// together with its target loudness, looping/slicing parameters, and cue mappings.
//
// Cost guide (Gemini Interactions API paid tier, November 2026):
//   lyria-3-clip-preview: $0.04 / 30s stereo clip
//   lyria-3-pro-preview:  $0.08 / full track (up to ~3 min)
// Total full catalog: 7 place music ($0.28) + 3 radio pro ($0.24) + 9 ambient beds ($0.36) + 18 SFX sources ($0.72) = ~$1.60.

export const MODELS = {
  clip: 'lyria-3-clip-preview',
  pro: 'lyria-3-pro-preview',
}

export const MODEL_COST_USD = {
  'lyria-3-clip-preview': 0.04,
  'lyria-3-pro-preview': 0.08,
  'lyria-3.5': 0.08,
}

/** Place music moods (engine/page/sound/music/compose.ts MOODS). All in key of D so crossfades stay harmonic. */
export const MUSIC_ITEMS = [
  {
    id: 'music/town',
    cue: 'town',
    kind: 'music',
    model: MODELS.clip,
    bpm: 116,
    lufs: -18,
    bitrate: '96k',
    loop: true,
    crossfadeSec: 2.5,
    prompt:
      'Instrumental deep melodic house background music for exploring sunny San Francisco streets, key of D Dorian, 116 BPM, warm Rhodes electric piano chords, smooth groovy bassline, crisp understated house percussion, relaxed modern urban atmosphere, seamless steady groove, purely instrumental, no vocals, no singing, no speech.',
  },
  {
    id: 'music/coast',
    cue: 'coast',
    kind: 'music',
    model: MODELS.clip,
    bpm: 84,
    lufs: -18,
    bitrate: '96k',
    loop: true,
    crossfadeSec: 2.5,
    prompt:
      'Instrumental warm coastal folk-ambient music in 6/8 waltz lilt, key of D Lydian, 84 BPM, fingerpicked acoustic guitar, airy wooden flute melody, soft warm analog synth pad, deep gentle bass, sunlit Pacific Ocean cliffs atmosphere, calm and uplifting, purely instrumental, no vocals, no lyrics.',
  },
  {
    id: 'music/sea',
    cue: 'sea',
    kind: 'music',
    model: MODELS.clip,
    bpm: 48,
    lufs: -20,
    bitrate: '96k',
    loop: true,
    crossfadeSec: 3.0,
    prompt:
      'Beatless meditative underwater ambient music, key of D pentatonic, no drums, no percussion, slow swelling low cello drones, distant shimmering glass bells and celesta harmonics, lush cavernous reverb, peaceful floating sensation, purely instrumental, no vocals.',
  },
  {
    id: 'music/snow',
    cue: 'snow',
    kind: 'music',
    model: MODELS.clip,
    bpm: 60,
    lufs: -19,
    bitrate: '96k',
    loop: true,
    crossfadeSec: 2.5,
    prompt:
      'Delicate crystalline winter ambient music, key of D pentatonic, 60 BPM, sparkling celesta notes, soft distant tubular bells, spacious airy pad, gentle warm sub bass, quiet snowfall stillness, purely instrumental, no vocals, no drums.',
  },
  {
    id: 'music/night',
    cue: 'night',
    kind: 'music',
    model: MODELS.clip,
    bpm: 66,
    lufs: -19,
    bitrate: '96k',
    loop: true,
    crossfadeSec: 2.5,
    prompt:
      'Intimate late-night city noir ambient music, key of D minor Aeolian, 66 BPM, sparse expressive felt piano melody, soft warm upright bass, subtle velvety analog pad, quiet San Francisco night fog glow, contemplative and warm, purely instrumental, no vocals.',
  },
  {
    id: 'music/danger',
    cue: 'danger',
    kind: 'music',
    model: MODELS.clip,
    bpm: 138,
    lufs: -16,
    bitrate: '96k',
    loop: true,
    crossfadeSec: 1.8,
    prompt:
      'High-energy cinematic action suspense soundtrack, key of D Phrygian, 138 BPM, driving low taiko drums and rhythmic toms, urgent pulsing wooden marimba ostinato, tense dark low brass drone, brisk hi-hat momentum, thrilling video game danger theme, purely instrumental, no vocals.',
  },
  {
    id: 'music/making',
    cue: 'making',
    kind: 'music',
    model: MODELS.clip,
    bpm: 122,
    lufs: -18,
    bitrate: '96k',
    loop: true,
    crossfadeSec: 2.0,
    prompt:
      'Playful inventive workshop crafting music, key of D pentatonic, 122 BPM, lively wooden marimba arpeggios, crisp light shakers, bouncy plucked upright bass, cheerful electric keyboard stabs, curious creative sandbox game soundtrack, purely instrumental, no vocals.',
  },
]

/** Built-in car radio FM stations (engine/page/sound/radio.ts STATIONS). */
export const RADIO_ITEMS = [
  {
    id: 'radio/baydrive',
    cue: 'baydrive',
    kind: 'radio',
    model: MODELS.pro,
    bpm: 116,
    lufs: -16,
    bitrate: '112k',
    loop: true,
    crossfadeSec: 3.0,
    prompt:
      'Retro 1980s synthwave outrun night-driving radio track, key of D Dorian, 116 BPM, pulsing analog synth bassline, shimmering Juno arpeggios, lush nostalgic neon synth pads, punchy gated snare and driving four-on-the-floor kick, cruising across the San Francisco Bay Bridge at sunset, studio mastered radio mix, purely instrumental, no vocals.',
  },
  {
    id: 'radio/twinpeaks',
    cue: 'twinpeaks',
    kind: 'radio',
    model: MODELS.pro,
    bpm: 86,
    lufs: -17,
    bitrate: '112k',
    loop: true,
    crossfadeSec: 3.0,
    prompt:
      'Warm San Francisco sunset lo-fi chillhop and neo-soul radio instrumental, key of D Lydian, 86 BPM, dusty Rhodes electric piano jazz chords, mellow round electric bass, relaxed swung hip-hop boom-bap drums with soft rimshots, cozy analog tape warmth, cruising Twin Peaks overlook, purely instrumental, no vocals.',
  },
  {
    id: 'radio/fillmore',
    cue: 'fillmore',
    kind: 'radio',
    model: MODELS.pro,
    bpm: 108,
    lufs: -16,
    bitrate: '112k',
    loop: true,
    crossfadeSec: 3.0,
    prompt:
      'Upbeat 1970s San Francisco Fillmore jazz-funk driving radio track, key of D Mixolydian, 108 BPM, tight groovy slap and fingerstyle funk bass, funky wah clavinet riffs, punchy brass horn stabs, crisp pocket funk drum kit, sunny daytime cruising groove, studio mastered, purely instrumental, no vocals.',
  },
]

/** Continuous ambient & vehicle loop beds (engine/page/sound/dsp.ts SET beds). */
export const BED_ITEMS = [
  {
    id: 'beds/rain',
    cue: 'rain',
    kind: 'bed',
    model: MODELS.clip,
    lufs: -22,
    bitrate: '64k',
    loop: true,
    trimSec: 16,
    crossfadeSec: 2.0,
    prompt:
      'Pure field recording style ambient soundscape of steady natural rainfall pattering on city pavement and rooftops, crisp water drops and soft wide rain wash, continuous steady texture, no musical instruments, no melody, no rhythm, no vocals.',
  },
  {
    id: 'beds/wind',
    cue: 'wind',
    kind: 'bed',
    model: MODELS.clip,
    lufs: -24,
    bitrate: '64k',
    loop: true,
    trimSec: 16,
    crossfadeSec: 2.5,
    prompt:
      'Pure field recording style ambient soundscape of natural coastal wind blowing steadily across urban hills and open streets, smooth airy broadband breeze rushing softly, continuous texture, no musical instruments, no melody, no drums, no vocals.',
  },
  {
    id: 'beds/fire',
    cue: 'fire',
    kind: 'bed',
    model: MODELS.clip,
    lufs: -22,
    bitrate: '64k',
    loop: true,
    trimSec: 14,
    crossfadeSec: 2.0,
    prompt:
      'Pure field recording style ambient soundscape of a roaring bonfire and crackling wood flames, organic wood snaps, warm ember pops, and low steady flame draft, continuous texture, no musical instruments, no melody, no vocals.',
  },
  {
    id: 'beds/surf',
    cue: 'surf',
    kind: 'bed',
    model: MODELS.clip,
    lufs: -22,
    bitrate: '64k',
    loop: true,
    trimSec: 18,
    crossfadeSec: 2.5,
    prompt:
      'Pure field recording style ambient soundscape of Pacific Ocean waves rolling gently onto a sandy beach, rhythmic soft surf wash and receding sea foam, natural coastal atmosphere, no musical instruments, no melody, no vocals.',
  },
  {
    id: 'beds/under',
    cue: 'under',
    kind: 'bed',
    model: MODELS.clip,
    lufs: -24,
    bitrate: '64k',
    loop: true,
    trimSec: 14,
    crossfadeSec: 2.5,
    prompt:
      'Deep muffled underwater ambient soundscape, low-frequency submerged ocean pressure resonance, very soft distant air bubbles, heavily low-pass filtered aquatic drone, calm and immersive, no melody, no vocals.',
  },
  {
    id: 'beds/rumble',
    cue: 'rumble',
    kind: 'bed',
    model: MODELS.clip,
    lufs: -22,
    bitrate: '64k',
    loop: true,
    trimSec: 12,
    crossfadeSec: 2.0,
    prompt:
      'Cinematic sound design texture of heavy stone rubble settling and deep low seismic masonry grinding rumble, gritty gravel shifting under weight, steady continuous dark rumble, no melody, no music, no vocals.',
  },
  {
    id: 'beds/engine',
    cue: 'engine',
    kind: 'bed',
    model: MODELS.clip,
    lufs: -21,
    bitrate: '64k',
    loop: true,
    trimSec: 10,
    crossfadeSec: 1.5,
    prompt:
      'Continuous steady automotive sound design texture of a sporty V6 car engine humming smoothly at constant mid RPM, rich low mechanical exhaust purr with subtle harmonic mechanical drone, completely steady pitch, no music, no melody, no vocals.',
  },
  {
    id: 'beds/tire',
    cue: 'tire',
    kind: 'bed',
    model: MODELS.clip,
    lufs: -22,
    bitrate: '64k',
    loop: true,
    trimSec: 8,
    crossfadeSec: 1.2,
    prompt:
      'Continuous raw automotive sound design texture of rubber car tires screeching and skidding across dry asphalt pavement during a drift, gritty high-friction tire squeal texture, steady continuous intensity, no music, no melody, no vocals.',
  },
  {
    id: 'beds/road',
    cue: 'road',
    kind: 'bed',
    model: MODELS.clip,
    lufs: -24,
    bitrate: '64k',
    loop: true,
    trimSec: 12,
    crossfadeSec: 2.0,
    prompt:
      'Continuous steady interior car cabin sound design texture of tires rolling smoothly over highway asphalt, low-mid filtered road hum and subtle chassis airflow, completely steady texture, no music, no melody, no vocals.',
  },
]

/**
 * Sound-design source packs generated with Lyria 3 Clip and sliced into crisp individual one-shot/loop SFX cues.
 * Each source clip costs $0.04 and yields multiple cleanly sliced cues & variations via ffmpeg transient slicing.
 */
export const SFX_SOURCES = [
  {
    id: 'sfx-src/stone-hit',
    model: MODELS.clip,
    prompt:
      'Isolated dry foley percussion sound design session: sparse heavy single strikes on stone, brick, concrete, and asphalt blocks with clear silence between hits, crisp raw masonry impacts, no melody, no background music, no vocals.',
    slices: [
      { cue: 'hit_brick', dur: 0.35, variations: 3 },
      { cue: 'hit_concrete', dur: 0.4, variations: 3 },
      { cue: 'hit_rock', dur: 0.35, variations: 2 },
      { cue: 'hit_asphalt', dur: 0.3, variations: 2 },
      { cue: 'hit_plaster', dur: 0.3, variations: 2 },
      { cue: 'hit_roofing', dur: 0.32, variations: 2 },
      { cue: 'world_place', dur: 0.25, variations: 2 },
    ],
  },
  {
    id: 'sfx-src/stone-break',
    model: MODELS.clip,
    prompt:
      'Cinematic foley sound design of crumbling brick walls, shattering concrete masonry, and falling stone debris crashes, dramatic distinct demolition crunches separated by quiet pauses, raw percussive destruction texture, no melody, no music, no vocals.',
    slices: [
      { cue: 'break_brick', dur: 0.9, variations: 2 },
      { cue: 'break_concrete', dur: 1.1, variations: 2 },
      { cue: 'break_rock', dur: 0.85, variations: 2 },
      { cue: 'break_plaster', dur: 0.75, variations: 2 },
    ],
  },
  {
    id: 'sfx-src/wood-earth',
    model: MODELS.clip,
    prompt:
      'Dry natural foley sound design of knocking hollow timber blocks, splintering wooden planks, heavy dull thuds on soft soil and grass, and crunching dry leaves and sand, sparse distinct hits with gaps, no music, no melody, no vocals.',
    slices: [
      { cue: 'hit_wood', dur: 0.35, variations: 2 },
      { cue: 'break_wood', dur: 0.65, variations: 2 },
      { cue: 'hit_earth', dur: 0.3, variations: 2 },
      { cue: 'hit_grass', dur: 0.28, variations: 2 },
      { cue: 'hit_sand', dur: 0.32, variations: 2 },
      { cue: 'hit_leaves', dur: 0.35, variations: 2 },
      { cue: 'break_earth', dur: 0.65, variations: 2 },
      { cue: 'break_leaves', dur: 0.55, variations: 2 },
    ],
  },
  {
    id: 'sfx-src/glass-metal',
    model: MODELS.clip,
    prompt:
      'Sharp percussive foley sound design of shattering glass panes, crystal tinkling shards, and resonant struck steel plates and hollow metal clangs, isolated dramatic hits separated by brief pauses, no melody, no music, no vocals.',
    slices: [
      { cue: 'hit_glass', dur: 0.45, variations: 2 },
      { cue: 'break_glass', dur: 0.95, variations: 3 },
      { cue: 'hit_steel', dur: 1.1, variations: 2 },
      { cue: 'break_steel', dur: 1.2, variations: 2 },
      { cue: 'hit_lamp', dur: 0.45, variations: 2 },
    ],
  },
  {
    id: 'sfx-src/water-splash',
    model: MODELS.clip,
    prompt:
      'Organic water foley sound design of brisk splashes, liquid sloshing spills, and water droplets plopping into a pool, isolated crisp wet impacts separated by quiet gaps, no melody, no music, no vocals.',
    slices: [
      { cue: 'hit_water', dur: 0.55, variations: 2 },
      { cue: 'delivery_spill', dur: 0.6, variations: 2 },
    ],
  },
  {
    id: 'sfx-src/explosion',
    model: MODELS.clip,
    prompt:
      'Massive cinematic action sound design of punchy detonation cracks, deep sub-bass explosion booms, heavy cannon blasts, and thunderous shockwaves rolling outward, isolated booming impacts separated by quiet tails, no melody, no music, no vocals.',
    slices: [
      { cue: 'world_crack', dur: 0.45, variations: 2 },
      { cue: 'world_boom', dur: 2.2, variations: 2 },
      { cue: 'world_shot', dur: 0.8, variations: 2 },
      { cue: 'combat_shockwave_boom', dur: 2.0, variations: 2 },
      { cue: 'combat_shockwave_crack', dur: 0.45, variations: 2 },
      { cue: 'combat_shockwave_occluded', dur: 1.6, variations: 2 },
    ],
  },
  {
    id: 'sfx-src/footsteps',
    model: MODELS.clip,
    prompt:
      'Minimalist acoustic percussion textures inspired by slow walking steps: soft muted low thuds on pavement, brushed earthy taps, and crisp dry sandy scuffs spaced widely apart with quiet pauses, purely percussive sound design, no melody, no music, no vocals.',
    slices: [
      { cue: 'world_step', dur: 0.22, variations: 3 },
      { cue: 'world_step_soft', dur: 0.24, variations: 3 },
      { cue: 'world_step_loose', dur: 0.26, variations: 3 },
    ],
  },
  {
    id: 'sfx-src/tools',
    model: MODELS.clip,
    prompt:
      'Experimental acoustic sound design textures: warm airy whoosh bursts of igniting firelight and resonant metallic scraping friction drawn across stone, isolated sparse sound gestures separated by silence, no melody, no music, no vocals.',
    slices: [
      { cue: 'world_catch', dur: 0.55, variations: 2 },
      { cue: 'world_cut', dur: 0.85, variations: 2 },
    ],
  },
  {
    id: 'sfx-src/vehicle-foley',
    model: MODELS.clip,
    prompt:
      'Automotive foley sound design: solid car door closing thump, sports car engine starter ignition bark, crisp exhaust gearshift burble, snappy exhaust backfire pop, and heavy car suspension landing thud, distinct isolated sounds, no music, no vocals.',
    slices: [
      { cue: 'world_car_door', dur: 0.35, variations: 2 },
      { cue: 'world_car_start', dur: 0.7, variations: 2 },
      { cue: 'world_car_shift', dur: 0.35, variations: 2 },
      { cue: 'world_car_pop', dur: 0.25, variations: 2 },
      { cue: 'world_car_thump', dur: 0.4, variations: 2 },
    ],
  },
  {
    id: 'sfx-src/vehicle-crash',
    model: MODELS.clip,
    prompt:
      'Automotive impact foley sound design: dull padded body thump, heavy car bumper collision thud, and metallic sheet-metal fender crunch crash, punchy isolated impacts without ringing bells, no melody, no music, no vocals.',
    slices: [
      { cue: 'world_body_bump', dur: 0.26, variations: 2 },
      { cue: 'world_car_bump', dur: 0.45, variations: 2 },
      { cue: 'world_car_crunch', dur: 0.75, variations: 2 },
    ],
  },
  {
    id: 'sfx-src/vehicle-horn',
    model: MODELS.clip,
    prompt:
      'Realistic urban automotive sound design of a classic dual-tone American sedan car horn honking steadily in clean sustained blasts, warm brassy Ab4 and C5 car horn tone, no music, no drums, no vocals.',
    slices: [
      { cue: 'world_car_horn', dur: 0.85, variations: 2 },
    ],
  },
  {
    id: 'sfx-src/radio-whoosh',
    model: MODELS.clip,
    prompt:
      'Tactile car dashboard radio dial click, brief FM radio static burst, and dramatic high-speed stereo aerodynamic wind pass-by Doppler whooshes sweeping rapidly downward, crisp isolated sound design cues, no melody, no music, no vocals.',
    slices: [
      { cue: 'radio_click', dur: 0.12, variations: 2 },
      { cue: 'radio_static', dur: 0.22, variations: 2 },
      { cue: 'radio_whoosh', dur: 0.5, variations: 3 },
      { cue: 'radio_whoosh_tail', dur: 0.5, variations: 2 },
    ],
  },
  {
    id: 'sfx-src/cleave-time',
    model: MODELS.clip,
    prompt:
      'Cinematic anime-style mystical blade and time-manipulation sound design: bright crystalline sword glint chime, eerie glowing resonant air hum, razor-sharp katana steel flash slash, and heavy antique mechanical clock tick-tock time rewind pulses, isolated cues, no music, no vocals.',
    slices: [
      { cue: 'world_cleave_aim', dur: 0.75, variations: 2 },
      { cue: 'world_cleave_draw', dur: 1.4, variations: 1 },
      { cue: 'world_cleave_strike', dur: 1.1, variations: 2 },
      { cue: 'world_rewind', dur: 0.42, variations: 2 },
    ],
  },
  {
    id: 'sfx-src/melee-combat',
    model: MODELS.clip,
    prompt:
      'Cinematic sword-fighting foley sound design: sharp steel blade parry clangs with metallic sparks, heavy blunt hammer body impact thuds, intense metal blade thrust, and gritty steel-on-steel scraping friction, isolated action hits, no music, no vocals.',
    slices: [
      { cue: 'combat_parry_clash', dur: 0.95, variations: 2 },
      { cue: 'combat_parry_sparks', dur: 0.4, variations: 2 },
      { cue: 'combat_blunt_hit', dur: 0.35, variations: 2 },
      { cue: 'combat_blade_stab', dur: 0.4, variations: 2 },
      { cue: 'combat_blade_scrape', dur: 0.7, variations: 2 },
    ],
  },
  {
    id: 'sfx-src/saber-laser',
    model: MODELS.clip,
    prompt:
      'Sci-fi plasma energy blade and laser sound design: dramatic plasma sword ignition snap-hiss, power-down retraction whoosh, low pulsing electric energy hum, Doppler plasma swing whoosh, crackling energy blade clash, and sharp laser beam zap sizzle, isolated cues, no melody, no vocals.',
    slices: [
      { cue: 'combat_saber_ignite', dur: 0.75, variations: 2 },
      { cue: 'combat_saber_retract', dur: 0.6, variations: 2 },
      { cue: 'combat_saber_hum', dur: 2.0, variations: 1 },
      { cue: 'combat_saber_swing', dur: 0.55, variations: 2 },
      { cue: 'combat_saber_clash', dur: 0.75, variations: 2 },
      { cue: 'combat_laser_sizzle', dur: 0.45, variations: 2 },
      { cue: 'combat_laser_hum', dur: 1.4, variations: 1 },
    ],
  },
  {
    id: 'sfx-src/ballistics',
    model: MODELS.clip,
    prompt:
      'Dry action sound design of supersonic bullet snap cracks whipping past the ear and sharp metallic bullet ricochet whines pinging off steel and stone, isolated crisp projectiles, no melody, no music, no vocals.',
    slices: [
      { cue: 'combat_bullet_crack', dur: 0.32, variations: 2 },
      { cue: 'combat_ricochet', dur: 0.55, variations: 2 },
    ],
  },
  {
    id: 'sfx-src/tennis',
    model: MODELS.clip,
    prompt:
      'Crisp outdoor tennis court foley sound design: taut strung tennis racket sweet-spot pop, hollow graphite frame mishit thwack, hollow rubber tennis ball bouncing cleanly on hard court, and nylon net cord slap, isolated hits, no music, no vocals.',
    slices: [
      { cue: 'combat_tennis_pop', dur: 0.25, variations: 2 },
      { cue: 'combat_tennis_frame', dur: 0.25, variations: 2 },
      { cue: 'combat_tennis_bounce', dur: 0.22, variations: 2 },
      { cue: 'combat_tennis_net', dur: 0.28, variations: 2 },
    ],
  },
  {
    id: 'sfx-src/ui-chimes',
    model: MODELS.clip,
    prompt:
      'Clean modern video game UI and foley sound design in key of D major: bright glass marimba notification chimes, soft water-drop message pop, crisp UI tap click, barcode scanner beep, plastic lid snap, crunchy food bite, cheeky low brass honk, metallic cash register bell, crystalline shimmer ping, cardboard box thud, cozy shop door bell, and triumphant arcade combo bank chime, distinct isolated cues, no background rhythm, no vocals.',
    slices: [
      { cue: 'delivery_order', dur: 0.55, variations: 1 },
      { cue: 'delivery_chat', dur: 0.28, variations: 1 },
      { cue: 'delivery_tap', dur: 0.12, variations: 1 },
      { cue: 'delivery_scan', dur: 0.22, variations: 1 },
      { cue: 'delivery_seal', dur: 0.18, variations: 1 },
      { cue: 'delivery_eat', dur: 0.45, variations: 2 },
      { cue: 'delivery_finger', dur: 0.42, variations: 1 },
      { cue: 'delivery_cash', dur: 0.65, variations: 1 },
      { cue: 'delivery_likes', dur: 0.65, variations: 1 },
      { cue: 'delivery_thud', dur: 0.32, variations: 1 },
      { cue: 'delivery_door', dur: 0.6, variations: 1 },
      { cue: 'stunt_bank', dur: 0.7, variations: 1 },
      { cue: 'stunt_tier', dur: 0.35, variations: 1 },
      { cue: 'stunt_bust', dur: 0.5, variations: 1 },
    ],
  },
]

export const ALL_CATALOG_ITEMS = [...MUSIC_ITEMS, ...RADIO_ITEMS, ...BED_ITEMS, ...SFX_SOURCES]

/** Estimate total Gemini API generation cost in USD for a filtered list of catalog items. */
export function estimateCostUsd(items = ALL_CATALOG_ITEMS, modelOverride = null) {
  let total = 0
  for (const item of items) {
    const m = modelOverride || item.model
    total += MODEL_COST_USD[m] ?? 0.04
  }
  return Math.round(total * 100) / 100
}
