// Hybrid AI audio catalog for Voxelwright:
//   - Music & Car Radio FM stations: Google AI Lyria 3 (`lyria-3-clip-preview`, `lyria-3-pro-preview`) via Gemini API
//   - Ambient/Vehicle Beds & Sound Effects: ElevenLabs Sound Effects v3 (`fal-ai/elevenlabs/sound-effects/v3`) via fal.ai
//
// Cost guide (November 2026):
//   Gemini Lyria 3 Clip:            $0.04 / 30s clip (7 place moods = $0.28)
//   Gemini Lyria 3 Pro:             $0.08 / full song (3 radio stations = $0.24)
//   fal.ai ElevenLabs SFX v3:       $0.002 / second (11 seamless beds + 86 bespoke SFX cues ≈ ~$0.55 total)

export const MODELS = {
  clip: 'lyria-3-clip-preview',
  pro: 'lyria-3-pro-preview',
  falSfx: 'fal-ai/elevenlabs/sound-effects/v3',
}

export const MODEL_COST_USD: Record<string, number> = {
  'lyria-3-clip-preview': 0.04,
  'lyria-3-pro-preview': 0.08,
  'lyria-3.5': 0.08,
}

export const FAL_SFX_COST_PER_SEC = 0.002

/** What to ask which model for, and how to finish the answer. Each kind of item below says which of these it always has. */
interface ItemSettings {
  id: string
  model: string
  prompt: string
  provider?: 'gemini' | 'fal'
  bpm?: number
  lufs?: number
  /** For ffmpeg, such as `96k`. */
  bitrate?: string
  loop?: boolean
  crossfadeSec?: number
  trimSec?: number
  durationSec?: number
  promptInfluence?: number
  variations?: number
}

/** Place music, or a radio station's own theme. */
export interface MusicItem extends ItemSettings {
  cue: string
  kind: 'music' | 'radio'
  provider: 'gemini'
  bpm: number
  lufs: number
  bitrate: string
  loop: boolean
  crossfadeSec: number
  slices?: undefined
}

/** An ambient or vehicle loop. */
export interface BedItem extends ItemSettings {
  cue: string
  kind: 'bed'
  provider: 'fal'
  durationSec: number
  promptInfluence: number
  lufs: number
  bitrate: string
  loop: boolean
  crossfadeSec: number
  slices?: undefined
}

/** A cue cut from a longer clip: `dur` seconds, `variations` times. */
export interface SfxSlice {
  cue: string
  dur: number
  variations: number
}

/** A cue with a prompt of its own. */
export interface SfxCue extends SfxSlice {
  prompt: string
  loop?: boolean
  promptInfluence?: number
}

/** A clip that several cues are cut from. It has no cue of its own. */
export interface SfxSource extends ItemSettings {
  kind?: undefined
  cue?: undefined
  slices: SfxSlice[]
}

/** A sound effect to ask for by itself. */
export interface FalSfxItem extends ItemSettings {
  cue: string
  kind: 'sfx-fal'
  provider: 'fal'
  durationSec: number
  variations: number
  loop: boolean
  promptInfluence: number
  slices?: undefined
}

/** One sound to make. */
export type CatalogItem = MusicItem | BedItem | FalSfxItem | SfxSource

/** Where in a sound pack's zip a recorded take is, and how much of it to keep. */
export interface PackSlice {
  archive: string
  entry: string
  startSec: number
  minDurSec: number
  maxDurSec: number
  /** One more ffmpeg audio filter. */
  filter?: string
}

/** A cue cut from recordings in a sound pack: one variation for each slice. */
export interface PackSfxCue {
  cue: string
  pack: string
  license: string
  source: string
  attribution: string
  targetRmsDb: number
  bitrate: string
  slices: PackSlice[]
}

export interface PackSfxItem extends Pick<PackSfxCue, 'cue' | 'pack' | 'license' | 'source' | 'attribution'> {
  id: string
  kind: 'sfx-pack'
  provider: 'pack'
  variations: number
}

/** Place music moods (engine/page/sound/music/compose.ts MOODS). All in key of D so crossfades stay harmonic. */
export const MUSIC_ITEMS: MusicItem[] = [
  {
    id: 'music/town',
    cue: 'town',
    kind: 'music',
    provider: 'gemini',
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
    provider: 'gemini',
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
    provider: 'gemini',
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
    provider: 'gemini',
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
    provider: 'gemini',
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
    provider: 'gemini',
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
    provider: 'gemini',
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
export const RADIO_ITEMS: MusicItem[] = [
  {
    id: 'radio/baydrive',
    cue: 'baydrive',
    kind: 'radio',
    provider: 'gemini',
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
    provider: 'gemini',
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
    provider: 'gemini',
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

/**
 * Continuous ambient & vehicle loop beds (engine/page/sound/dsp.ts SET beds + layered car RPM beds).
 * Generated natively as seamless loops (`loop: true`) via fal.ai ElevenLabs Sound Effects v3.
 */
export const BED_ITEMS: BedItem[] = [
  {
    id: 'beds/rain',
    cue: 'rain',
    kind: 'bed',
    provider: 'fal',
    model: MODELS.falSfx,
    durationSec: 12,
    promptInfluence: 0.5,
    lufs: -22,
    bitrate: '64k',
    loop: true,
    crossfadeSec: 0.6,
    prompt: 'Steady natural rainfall pattering on city pavement and rooftops with crisp rain droplets and soft ambient rain wash, realistic field recording',
  },
  {
    id: 'beds/wind',
    cue: 'wind',
    kind: 'bed',
    provider: 'fal',
    model: MODELS.falSfx,
    durationSec: 12,
    promptInfluence: 0.5,
    lufs: -24,
    bitrate: '64k',
    loop: true,
    crossfadeSec: 0.6,
    prompt: 'Steady coastal wind blowing across city streets and hills, smooth airy rushing breeze with no whistling sirens or music, realistic field recording',
  },
  {
    id: 'beds/fire',
    cue: 'fire',
    kind: 'bed',
    provider: 'fal',
    model: MODELS.falSfx,
    durationSec: 10,
    promptInfluence: 0.55,
    lufs: -22,
    bitrate: '64k',
    loop: true,
    crossfadeSec: 0.6,
    prompt: 'Crackling wood bonfire with steady low flame draft roar and sharp organic wood ember pops, realistic outdoor fire recording',
  },
  {
    id: 'beds/surf',
    cue: 'surf',
    kind: 'bed',
    provider: 'fal',
    model: MODELS.falSfx,
    durationSec: 14,
    promptInfluence: 0.5,
    lufs: -22,
    bitrate: '64k',
    loop: true,
    crossfadeSec: 0.8,
    prompt: 'Pacific ocean surf waves rolling gently onto a sandy beach with natural foaming tide wash, realistic coastal field recording',
  },
  {
    id: 'beds/under',
    cue: 'under',
    kind: 'bed',
    provider: 'fal',
    model: MODELS.falSfx,
    durationSec: 10,
    promptInfluence: 0.5,
    lufs: -24,
    bitrate: '64k',
    loop: true,
    crossfadeSec: 0.6,
    prompt: 'Deep muffled underwater ocean submersion ambience with low aquatic pressure rumble and soft distant bubbles, heavily low-pass filtered',
  },
  {
    id: 'beds/rumble',
    cue: 'rumble',
    kind: 'bed',
    provider: 'fal',
    model: MODELS.falSfx,
    durationSec: 8,
    promptInfluence: 0.6,
    lufs: -22,
    bitrate: '64k',
    loop: true,
    crossfadeSec: 0.5,
    prompt: 'Continuous heavy concrete rubble settling, grinding masonry stones and gravel tumbling in a low seismic rumble, dry realistic destruction foley',
  },
  {
    id: 'beds/engine',
    cue: 'engine',
    kind: 'bed',
    provider: 'fal',
    model: MODELS.falSfx,
    durationSec: 8,
    promptInfluence: 0.7,
    lufs: -20,
    bitrate: '80k',
    loop: true,
    crossfadeSec: 0.45,
    prompt: 'Realistic sports sedan V6 car engine running smoothly at a completely steady constant low cruise RPM around 1800 RPM, warm mechanical exhaust purr, zero pitch sweeps, studio automotive loop recording',
  },
  {
    id: 'beds/engine_high',
    cue: 'engine_high',
    kind: 'bed',
    provider: 'fal',
    model: MODELS.falSfx,
    durationSec: 8,
    promptInfluence: 0.7,
    lufs: -20,
    bitrate: '80k',
    loop: true,
    crossfadeSec: 0.45,
    prompt: 'Realistic sporty V6 car engine held at a completely steady constant high RPM around 5200 RPM under load, throaty mechanical induction and rich exhaust roar, zero gear shifts or pitch ramps, automotive loop recording',
  },
  {
    id: 'beds/turbo',
    cue: 'turbo',
    kind: 'bed',
    provider: 'fal',
    model: MODELS.falSfx,
    durationSec: 6,
    promptInfluence: 0.65,
    lufs: -22,
    bitrate: '64k',
    loop: true,
    crossfadeSec: 0.4,
    prompt: 'Steady constant sports car turbocharger high-pitched air intake spool whistle and pressurized induction rush under boost, realistic automotive loop',
  },
  {
    id: 'beds/tire',
    cue: 'tire',
    kind: 'bed',
    provider: 'fal',
    model: MODELS.falSfx,
    durationSec: 6,
    promptInfluence: 0.65,
    lufs: -22,
    bitrate: '80k',
    loop: true,
    crossfadeSec: 0.4,
    prompt: 'Continuous realistic rubber car tires screeching and skidding hard across dry asphalt pavement during a drift, steady high-friction tire squeal',
  },
  {
    id: 'beds/road',
    cue: 'road',
    kind: 'bed',
    provider: 'fal',
    model: MODELS.falSfx,
    durationSec: 10,
    promptInfluence: 0.6,
    lufs: -24,
    bitrate: '64k',
    loop: true,
    crossfadeSec: 0.6,
    prompt: 'Realistic interior car cabin sound of rubber tires rolling steadily over smooth highway asphalt at 60 mph, low-mid filtered road hum and subtle wind rush',
  },
  {
    id: 'beds/ev_hum',
    cue: 'ev_hum',
    kind: 'bed',
    provider: 'fal',
    model: MODELS.falSfx,
    durationSec: 8,
    promptInfluence: 0.7,
    lufs: -22,
    bitrate: '80k',
    loop: true,
    crossfadeSec: 0.5,
    prompt: 'Realistic modern electric car low-speed AVAS pedestrian warning sound, smooth futuristic shimmering harmonic chordal hum gliding steadily at constant speed, clean pure electric tone with zero gasoline engine rumble or exhaust',
  },
  {
    id: 'beds/ev_motor',
    cue: 'ev_motor',
    kind: 'bed',
    provider: 'fal',
    model: MODELS.falSfx,
    durationSec: 8,
    promptInfluence: 0.7,
    lufs: -21,
    bitrate: '80k',
    loop: true,
    crossfadeSec: 0.45,
    prompt: 'Realistic modern electric car traction motor and power inverter steady constant smooth high-tech electric whir and tonal magnetic whine at cruising speed, zero combustion engine rumble or gear shifts, clean automotive loop',
  },
  {
    id: 'beds/waymo_avas',
    cue: 'waymo_avas',
    kind: 'bed',
    provider: 'fal',
    model: MODELS.falSfx,
    durationSec: 8,
    promptInfluence: 0.7,
    lufs: -23,
    bitrate: '80k',
    loop: true,
    crossfadeSec: 0.5,
    prompt: 'Realistic autonomous electric robotaxi exterior pedestrian alert hum on a San Francisco street, ethereal soft futuristic harmonic spaceship chordal glow at steady low speed with faint spinning roof LiDAR servo whir, zero gas engine sound',
  },
  {
    id: 'beds/scooter_motor',
    cue: 'scooter_motor',
    kind: 'bed',
    provider: 'fal',
    model: MODELS.falSfx,
    durationSec: 6,
    promptInfluence: 0.7,
    lufs: -21,
    bitrate: '64k',
    loop: true,
    crossfadeSec: 0.4,
    prompt: 'Realistic standing electric kick scooter small brushless hub motor steady constant high-pitched zippy electric whirr and light electronic controller hum while riding at steady speed, lightweight micro-mobility loop, zero car engine bass',
  },
  {
    id: 'beds/scooter_roll',
    cue: 'scooter_roll',
    kind: 'bed',
    provider: 'fal',
    model: MODELS.falSfx,
    durationSec: 8,
    promptInfluence: 0.65,
    lufs: -23,
    bitrate: '64k',
    loop: true,
    crossfadeSec: 0.5,
    prompt: 'Realistic small 10-inch rubber electric scooter wheels rolling briskly across city asphalt and concrete sidewalk seams, crisp light chassis buzz and subtle pavement rattle, zero heavy car tire rumble',
  },
  {
    id: 'beds/police_wail',
    cue: 'police_wail',
    kind: 'bed',
    provider: 'fal',
    model: MODELS.falSfx,
    durationSec: 15,
    promptInfluence: 0.7,
    lufs: -22,
    bitrate: '64k',
    loop: true,
    crossfadeSec: 0.4,
    prompt: 'Realistic American police cruiser electronic wail siren, steady slow rising and falling emergency siren tone, clean exterior recording',
  },
  {
    id: 'beds/police_yelp',
    cue: 'police_yelp',
    kind: 'bed',
    provider: 'fal',
    model: MODELS.falSfx,
    durationSec: 5,
    promptInfluence: 0.7,
    lufs: -22,
    bitrate: '64k',
    loop: true,
    crossfadeSec: 0.25,
    prompt: 'Realistic American police cruiser urgent electronic yelp siren, fast rising and falling pursuit siren tone, clean exterior recording',
  },
  {
    id: 'beds/police_hilo',
    cue: 'police_hilo',
    kind: 'bed',
    provider: 'fal',
    model: MODELS.falSfx,
    durationSec: 5,
    promptInfluence: 0.7,
    lufs: -22,
    bitrate: '64k',
    loop: true,
    crossfadeSec: 0.25,
    prompt: 'Realistic emergency vehicle electronic hi-lo two-tone alternating siren, clean exterior recording',
  },
  {
    id: 'beds/police_piercer',
    cue: 'police_piercer',
    kind: 'bed',
    provider: 'fal',
    model: MODELS.falSfx,
    durationSec: 5,
    promptInfluence: 0.7,
    lufs: -22,
    bitrate: '64k',
    loop: true,
    crossfadeSec: 0.25,
    prompt: 'Realistic police cruiser electronic piercer phaser siren, very fast oscillating emergency intersection-clearing tone',
  },
  {
    id: 'beds/police_wail_alt',
    cue: 'police_wail_alt',
    kind: 'bed',
    provider: 'fal',
    model: MODELS.falSfx,
    durationSec: 25,
    promptInfluence: 0.7,
    lufs: -22,
    bitrate: '64k',
    loop: true,
    crossfadeSec: 0.5,
    prompt: 'Realistic distant-to-near police cruiser wailing emergency siren, long continuous patrol wail loop',
  },
  {
    id: 'beds/police_yelp_alt',
    cue: 'police_yelp_alt',
    kind: 'bed',
    provider: 'fal',
    model: MODELS.falSfx,
    durationSec: 25,
    promptInfluence: 0.7,
    lufs: -22,
    bitrate: '64k',
    loop: true,
    crossfadeSec: 0.5,
    prompt: 'Realistic fast wailing emergency vehicle siren, urgent continuous pursuit siren loop',
  },
]

/**
 * Bespoke per-cue sound effects for fal.ai ElevenLabs Sound Effects v3 (`--provider fal`).
 * Every single cue gets its own purpose-built dry Foley/SFX prompt and exact duration (no slicing from music clips).
 */
export const SFX_CUES: SfxCue[] = [
  // ── Material hits ──────────────────────────────────────────────────────────
  { cue: 'hit_brick', dur: 0.55, variations: 2, prompt: 'Single crisp dry hammer strike hitting a solid red clay brick, short sharp masonry impact foley' },
  { cue: 'hit_concrete', dur: 0.6, variations: 2, prompt: 'Single heavy dry impact striking solid poured concrete slab, dense stone thud foley' },
  { cue: 'hit_rock', dur: 0.55, variations: 1, prompt: 'Single sharp hard rock-on-rock mineral clack impact, dry natural stone foley' },
  { cue: 'hit_asphalt', dur: 0.5, variations: 1, prompt: 'Single heavy dull thud striking rough street asphalt pavement, dry gritty impact foley' },
  { cue: 'hit_plaster', dur: 0.5, variations: 1, prompt: 'Single hollow dry knock hitting an interior drywall plaster wall, soft crisp thump' },
  { cue: 'hit_roofing', dur: 0.55, variations: 1, prompt: 'Single sharp hollow thwack hitting corrugated metal and shingle roofing, dry impact' },
  { cue: 'hit_wood', dur: 0.55, variations: 2, prompt: 'Single crisp natural wooden knock striking a solid timber beam, warm dry wood foley' },
  { cue: 'hit_earth', dur: 0.5, variations: 1, prompt: 'Single heavy muted thump striking packed dirt and soil ground, dry earthy impact' },
  { cue: 'hit_grass', dur: 0.5, variations: 1, prompt: 'Single soft dull thud landing on grassy turf lawn with light blade rustle' },
  { cue: 'hit_sand', dur: 0.5, variations: 1, prompt: 'Single gritty muted impact striking loose beach sand with brief granular scatter' },
  { cue: 'hit_leaves', dur: 0.55, variations: 1, prompt: 'Single crisp rustling brush striking dense green tree foliage and leaves' },
  { cue: 'hit_glass', dur: 0.6, variations: 1, prompt: 'Single sharp bright clink tapping a thick glass window pane without breaking it' },
  { cue: 'hit_steel', dur: 1.0, variations: 1, prompt: 'Single crisp metallic clang striking a solid structural steel girder with short natural ring' },
  { cue: 'hit_lamp', dur: 0.6, variations: 1, prompt: 'Single high delicate glass bulb and metal streetlamp housing clink' },
  { cue: 'hit_water', dur: 0.7, variations: 1, prompt: 'Single brisk heavy object plunging into water with crisp realistic liquid splash' },

  // ── Material breaks ────────────────────────────────────────────────────────
  { cue: 'break_brick', dur: 1.1, variations: 2, prompt: 'Brick masonry wall cracking and crumbling apart into falling terracotta chunks and dust, realistic destruction foley' },
  { cue: 'break_concrete', dur: 1.3, variations: 2, prompt: 'Heavy concrete pillar fracturing and collapsing with dense rubble chunks crashing down, realistic demolition foley' },
  { cue: 'break_rock', dur: 1.0, variations: 1, prompt: 'Large boulder splitting and cracking apart into tumbling stone pieces, dry rock shatter foley' },
  { cue: 'break_plaster', dur: 0.9, variations: 1, prompt: 'Drywall plaster wall punching through and breaking apart with dusty debris crumble' },
  { cue: 'break_wood', dur: 0.85, variations: 2, prompt: 'Solid wooden plank snapping and splintering apart loudly with dry timber crack foley' },
  { cue: 'break_earth', dur: 0.85, variations: 1, prompt: 'Clump of packed dirt and earth breaking apart and crumbling onto soil' },
  { cue: 'break_leaves', dur: 0.75, variations: 1, prompt: 'Tree branch snapping through leafy bush foliage with crisp leaf scatter' },
  { cue: 'break_glass', dur: 1.1, variations: 2, prompt: 'Large glass window pane shattering violently into cascading sparkling glass shards on pavement, crisp realistic foley' },
  { cue: 'break_steel', dur: 1.2, variations: 1, prompt: 'Heavy metal steel beam shearing and ripping apart with harsh metallic wrenching clang' },

  // ── World blasts, tools & footsteps ────────────────────────────────────────
  { cue: 'world_crack', dur: 0.65, variations: 2, prompt: 'Sharp immediate close-range high-explosive detonation snap crack, punchy dry shock transient' },
  { cue: 'world_boom', dur: 2.2, variations: 2, prompt: 'Massive deep low-frequency demolition explosion boom with rolling sub-bass shockwave tail' },
  { cue: 'world_shot', dur: 0.9, variations: 1, prompt: 'Heavy medieval iron cannon firing with punchy barrel thump and roaring black-powder blast' },
  { cue: 'world_place', dur: 0.5, variations: 1, prompt: 'Solid clay brick set firmly down onto stone masonry with crisp dry clack' },
  { cue: 'world_catch', dur: 0.7, variations: 1, prompt: 'Handheld flame torch igniting with a sudden warm airy fire whoosh burst' },
  { cue: 'world_cut', dur: 1.0, variations: 1, prompt: 'Heavy industrial diamond saw blade grinding and slicing cleanly through solid concrete stone' },
  { cue: 'world_step', dur: 0.5, variations: 3, prompt: 'Single crisp dry sneaker footstep stepping firmly on urban concrete sidewalk, isolated single step foley' },
  { cue: 'world_step_soft', dur: 0.5, variations: 3, prompt: 'Single soft dry shoe footstep on packed dirt park path and grass, isolated single step foley' },
  { cue: 'world_step_loose', dur: 0.5, variations: 3, prompt: 'Single gritty shoe footstep crunching on loose dry gravel and sand, isolated single step foley' },

  // ── Driven car foley, crashes, horn, radio & Doppler pass-by ───────────────
  { cue: 'world_car_door', dur: 0.6, variations: 2, prompt: 'Realistic modern car door closing with a heavy solid reassuring mechanical latch thump, dry automotive foley' },
  { cue: 'world_car_start', dur: 1.3, variations: 2, prompt: 'Realistic sporty V6 car engine starter cranking briefly and roaring to life with crisp exhaust ignition bark' },
  { cue: 'world_car_shift', dur: 0.55, variations: 2, prompt: 'Quick crisp sporty car gear upshift with brief mechanical clutch click and low exhaust burble' },
  { cue: 'world_car_pop', dur: 0.5, variations: 2, prompt: 'Sharp snappy sports car exhaust overrun backfire crackle pop on deceleration' },
  { cue: 'world_car_thump', dur: 0.6, variations: 2, prompt: 'Heavy car chassis and suspension landing firmly onto asphalt after a jump with damped rubber tire thud' },
  { cue: 'world_body_bump', dur: 0.5, variations: 1, prompt: 'Soft muted dull thud of a person bumping into a padded object or car body, short realistic foley' },
  { cue: 'world_car_bump', dur: 0.65, variations: 2, prompt: 'Heavy damped car bumper collision thud hitting a concrete curb or wall at moderate speed, dry automotive impact' },
  { cue: 'world_car_crunch', dur: 0.95, variations: 2, prompt: 'Realistic high-speed car crash metallic fender crunch, crumpling sheet metal and plastic bumper smash, no ringing bells' },
  { cue: 'world_car_horn', dur: 1.0, variations: 1, prompt: 'Realistic classic American sedan dual-tone car horn honk, steady clean warm brassy automotive horn blast' },

  // ── Electric cars (EV) foley & motor surges ────────────────────────────────
  { cue: 'world_ev_door', dur: 0.65, variations: 2, prompt: 'Realistic modern electric vehicle power soft-close sliding door gliding smoothly shut with a sleek refined electronic latch click, quiet luxury EV foley' },
  { cue: 'world_ev_start', dur: 1.1, variations: 2, prompt: 'Realistic modern electric car powering on with a crisp futuristic warm three-note welcome boot chime and faint high-voltage battery contactor relay click, zero gas starter crank' },
  { cue: 'world_ev_boost', dur: 0.75, variations: 2, prompt: 'Realistic electric supercar instant high-torque motor acceleration surge with futuristic rising inverter whine and smooth magnetic whoosh, zero combustion exhaust backfire' },

  // ── Autonomous Waymo / robotaxi exterior, stuck & maneuvering cues ─────────
  { cue: 'world_waymo_stuck_chime', dur: 0.85, variations: 2, prompt: 'Realistic autonomous electric robotaxi polite exterior alert chime when paused and rerouting in traffic, clean gentle modern two-tone electronic glass chime, calm futuristic AV audio' },
  { cue: 'world_waymo_hazard_tick', dur: 0.5, variations: 2, prompt: 'Realistic crisp subtle automotive 4-way hazard blinker relay tick paired with a tiny faint ultrasonic parking sensor ping, short clean dry electronic foley' },
  { cue: 'world_waymo_lidar_scan', dur: 0.9, variations: 2, prompt: 'Realistic spinning roof autonomous vehicle LiDAR sensor turret oscillating quickly back and forth with subtle high-tech electric stepper servo whir and tiny optical ticks' },
  { cue: 'world_waymo_brake_sigh', dur: 0.65, variations: 2, prompt: 'Realistic electric car electronic brake-by-wire actuator releasing and re-clamping briefly during a hesitant stop-start creep in traffic, soft pneumatic servo sigh and faint pad creak' },
  { cue: 'world_waymo_support_beep', dur: 0.9, variations: 2, prompt: 'Realistic polite automated autonomous taxi rider-support teleoperations connection double chime, friendly warm ascending soft marimba-like electronic notification tone' },
  { cue: 'world_waymo_reverse', dur: 1.0, variations: 2, prompt: 'Realistic modern San Francisco electric robotaxi exterior maneuvering and reversing warning sound, polite futuristic gentle pulsing harmonic warble tone, not a harsh truck beep' },
  { cue: 'world_waymo_yield', dur: 0.75, variations: 2, prompt: 'Realistic polite autonomous electric vehicle soft friendly pedestrian-yield and clear-to-go exterior chime, gentle rising two-note crystal bell tone' },

  // ── Electric scooter foley, bell & hub-motor cues ──────────────────────────
  { cue: 'world_scooter_unlock', dur: 0.8, variations: 2, prompt: 'Realistic San Francisco rental electric kick scooter unlocking with a cheerful bright three-note digital chirp beep followed by a light metallic kickstand snapping up' },
  { cue: 'world_scooter_lock', dur: 0.7, variations: 2, prompt: 'Realistic rental electric kick scooter locking with a crisp descending two-note digital chirp and light aluminum kickstand clicking down' },
  { cue: 'world_scooter_bell', dur: 0.8, variations: 2, prompt: 'Realistic crisp bright metallic bicycle and electric scooter handlebar thumb bell ringing twice clearly ding-ding on a city street, dry authentic foley' },
  { cue: 'world_scooter_boost', dur: 0.6, variations: 2, prompt: 'Realistic small electric kick scooter brushless hub motor zipping up in pitch with a quick lively high-pitched electronic torque chirp' },
  { cue: 'world_scooter_thump', dur: 0.5, variations: 2, prompt: 'Realistic lightweight aluminum electric kick scooter with small solid rubber wheels hopping off a sidewalk curb and landing with a crisp light rattling deck clack' },
  { cue: 'radio_click', dur: 0.5, variations: 1, prompt: 'Single tiny crisp mechanical car dashboard radio knob detent click' },
  { cue: 'radio_static', dur: 0.5, variations: 1, prompt: 'Very brief crisp analog FM car radio tuning static white-noise hiss burst between stations' },
  { cue: 'radio_whoosh', dur: 0.65, variations: 2, prompt: 'Fast dramatic aerodynamic Doppler wind whoosh of a speeding car zipping closely past a pole or vehicle, rapid downward pitch sweep' },
  { cue: 'radio_whoosh_tail', dur: 0.6, variations: 1, prompt: 'Low-mid receding aerodynamic air pressure wake whoosh trailing behind a fast passing car' },

  // ── Cleave & Time spells ───────────────────────────────────────────────────
  { cue: 'world_cleave_aim', dur: 0.85, variations: 1, prompt: 'Sharp bright crystalline katana steel glint chime with airy shimmer opening upward' },
  { cue: 'world_cleave_draw', dur: 1.4, variations: 1, prompt: 'Eerie glowing mystical energy seam humming steadily in midair with taut resonant tension' },
  { cue: 'world_cleave_strike', dur: 1.2, variations: 1, prompt: 'Razor-sharp anime katana flash steel slash slicing air with fierce metallic ring and sudden silence snap' },
  { cue: 'world_rewind', dur: 0.55, variations: 1, prompt: 'Heavy antique mechanical grandfather clock tick-tock pulse with subtle reversed air swoosh' },

  // ── Combat: melee, lightsabers, ballistics & tennis ────────────────────────
  { cue: 'combat_parry_clash', dur: 1.1, variations: 2, prompt: 'Fierce steel medieval sword blades clashing together in a sharp metallic parry with bright ring' },
  { cue: 'combat_parry_sparks', dur: 0.55, variations: 1, prompt: 'Sharp high-frequency burst of metallic sparks crackling off grinding steel blades' },
  { cue: 'combat_blunt_hit', dur: 0.55, variations: 1, prompt: 'Heavy damped blunt warhammer impact thud striking solidly with deep punch' },
  { cue: 'combat_blade_stab', dur: 0.6, variations: 1, prompt: 'Sharp steel sword blade thrusting and scraping cleanly with tense metallic slide' },
  { cue: 'combat_blade_scrape', dur: 0.85, variations: 1, prompt: 'Gritty harsh sound of a steel sword edge dragging and scraping slowly across another metal blade' },
  { cue: 'combat_saber_ignite', dur: 0.95, variations: 1, prompt: 'Dramatic sci-fi plasma energy sword igniting with explosive snap-hiss into pulsing electric hum' },
  { cue: 'combat_saber_retract', dur: 0.75, variations: 1, prompt: 'Sci-fi plasma energy sword powering down and retracting with descending electric whoosh' },
  { cue: 'combat_saber_hum', dur: 2.0, variations: 1, loop: true, prompt: 'Steady low pulsing sci-fi plasma energy blade hum with electric harmonic buzz' },
  { cue: 'combat_saber_swing', dur: 0.65, variations: 2, prompt: 'Dynamic sci-fi plasma energy sword swinging swiftly through air with warm Doppler buzz whoosh' },
  { cue: 'combat_saber_clash', dur: 0.85, variations: 2, prompt: 'Intense crackling electric impact of two sci-fi plasma energy blades clashing with voltage sizzle' },
  { cue: 'combat_laser_sizzle', dur: 0.6, variations: 1, prompt: 'Sharp sci-fi laser beam sizzling and scorching intensely against stone and metal' },
  { cue: 'combat_laser_hum', dur: 1.4, variations: 1, loop: true, prompt: 'Continuous high-energy sci-fi laser beam emitter electric hum and plasma crackle' },
  { cue: 'combat_bullet_crack', dur: 0.5, variations: 2, prompt: 'Sharp supersonic bullet whip snap cracking tightly past the ear in open air' },
  { cue: 'combat_ricochet', dur: 0.65, variations: 2, prompt: 'Classic sharp metallic bullet ricochet ping whining downward off steel and concrete' },
  { cue: 'combat_shockwave_boom', dur: 2.0, variations: 1, prompt: 'Massive kinetic shockwave bass blast expanding outward with deep atmospheric pressure thump' },
  { cue: 'combat_shockwave_crack', dur: 0.6, variations: 1, prompt: 'Fierce instantaneous supersonic pressure shockwave crack at close range' },
  { cue: 'combat_shockwave_occluded', dur: 1.6, variations: 1, prompt: 'Distant muffled explosion boom heard through thick concrete walls, heavy low-pass rumble' },
  { cue: 'combat_tennis_pop', dur: 0.5, variations: 2, prompt: 'Crisp taut tennis racket sweet-spot pop hitting a tennis ball cleanly on an outdoor court' },
  { cue: 'combat_tennis_frame', dur: 0.5, variations: 1, prompt: 'Hollow dull graphite tennis racket frame mishit thwack against a tennis ball' },
  { cue: 'combat_tennis_bounce', dur: 0.5, variations: 2, prompt: 'Single crisp hollow rubber tennis ball bouncing cleanly on an outdoor hard asphalt court' },
  { cue: 'combat_tennis_net', dur: 0.5, variations: 1, prompt: 'Tennis ball slapping sharply into a taut nylon tennis court net cord' },

  // ── Smartphone, DoorSmash delivery & stunt HUD UI cues ─────────────────────
  { cue: 'delivery_order', dur: 0.65, variations: 1, prompt: 'Crisp bright modern two-note glass marimba smartphone app order notification chime' },
  { cue: 'delivery_chat', dur: 0.5, variations: 1, prompt: 'Subtle clean soft water-drop smartphone chat message pop notification' },
  { cue: 'delivery_tap', dur: 0.5, variations: 1, prompt: 'Tiny subtle tactile smartphone touchscreen button tap click' },
  { cue: 'delivery_scan', dur: 0.5, variations: 1, prompt: 'Single crisp supermarket checkout barcode scanner high electronic beep' },
  { cue: 'delivery_seal', dur: 0.5, variations: 1, prompt: 'Crisp plastic takeout container lid snapping tightly shut' },
  { cue: 'delivery_spill', dur: 0.7, variations: 1, prompt: 'Messy liquid soup sloshing and splattering wetly inside a delivery bag' },
  { cue: 'delivery_eat', dur: 0.6, variations: 2, prompt: 'Crisp crunchy bite chewing tasty crispy takeout food foley' },
  { cue: 'delivery_finger', dur: 0.55, variations: 1, prompt: 'Short cheeky comical low brass trombone-like honk buzzer' },
  { cue: 'delivery_cash', dur: 0.75, variations: 1, prompt: 'Crisp bright metallic vintage cash register payout bell cha-ching chime' },
  { cue: 'delivery_likes', dur: 0.75, variations: 1, prompt: 'Delicate uplifting crystalline four-note shimmer chime notification' },
  { cue: 'delivery_thud', dur: 0.5, variations: 1, prompt: 'Hollow cardboard delivery box thudding and rattling lightly on a car seat' },
  { cue: 'delivery_door', dur: 0.7, variations: 1, prompt: 'Warm friendly neighborhood corner shop entrance brass door chime' },
  { cue: 'stunt_bank', dur: 0.75, variations: 1, prompt: 'Clean celebratory arcade combo score bank bright harmonic chime in D major' },
  { cue: 'stunt_tier', dur: 0.5, variations: 1, prompt: 'Short crisp ascending wooden chime tick for combo multiplier tier up' },
  { cue: 'stunt_bust', dur: 0.6, variations: 1, prompt: 'Short muted descending low thump indicating a lost stunt combo' },
  { cue: 'police_airhorn', dur: 1.0, variations: 1, prompt: 'Short sharp police cruiser electronic airhorn burp blast, clean exterior recording' },
  { cue: 'police_manual_blip', dur: 4.3, variations: 1, prompt: 'Short manual police siren wind-up and spin-down blip as if tapping the patrol car manual siren button' },
]

/** Legacy grouped SFX source packs for Gemini Lyria-only mode (kept for backward compatibility). */
export const SFX_SOURCES: SfxSource[] = [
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
      { cue: 'world_ev_door', dur: 0.5, variations: 1 },
      { cue: 'world_ev_start', dur: 0.9, variations: 1 },
      { cue: 'world_ev_boost', dur: 0.6, variations: 1 },
      { cue: 'world_waymo_stuck_chime', dur: 0.7, variations: 1 },
      { cue: 'world_waymo_hazard_tick', dur: 0.3, variations: 1 },
      { cue: 'world_waymo_lidar_scan', dur: 0.7, variations: 1 },
      { cue: 'world_waymo_brake_sigh', dur: 0.5, variations: 1 },
      { cue: 'world_waymo_support_beep', dur: 0.7, variations: 1 },
      { cue: 'world_waymo_reverse', dur: 0.8, variations: 1 },
      { cue: 'world_waymo_yield', dur: 0.6, variations: 1 },
      { cue: 'world_scooter_unlock', dur: 0.65, variations: 1 },
      { cue: 'world_scooter_lock', dur: 0.55, variations: 1 },
      { cue: 'world_scooter_bell', dur: 0.65, variations: 1 },
      { cue: 'world_scooter_boost', dur: 0.5, variations: 1 },
      { cue: 'world_scooter_thump', dur: 0.4, variations: 1 },
    ],
  },
]

/** Expands bespoke SFX_CUES into individual fal.ai SFX generation items. */
export const FAL_SFX_ITEMS = SFX_CUES.map((c): FalSfxItem => ({
  id: `sfx/${c.cue}`,
  cue: c.cue,
  kind: 'sfx-fal',
  provider: 'fal',
  model: MODELS.falSfx,
  durationSec: Math.max(0.5, c.dur),
  variations: c.variations ?? 1,
  loop: !!c.loop,
  promptInfluence: c.promptInfluence ?? 0.65,
  prompt: c.prompt,
}))

export const ALL_CATALOG_ITEMS: CatalogItem[] = [...MUSIC_ITEMS, ...RADIO_ITEMS, ...BED_ITEMS, ...SFX_SOURCES]
export const ALL_FAL_ITEMS: (BedItem | FalSfxItem)[] = [...BED_ITEMS, ...FAL_SFX_ITEMS]

/**
 * Recorded combat, material impact, vocal reaction, and mechanical weapon Foley cues extracted from
 * local sound packs (`Essentials_Series_NOX_SOUND.zip` CC0 + `Sonniss.com-GDC2026-GameAudioBundle1of5..5of5.zip` EULA).
 * Extracted and trimmed to game MP3s by `engine/sound/packs/extract.ts` (never commit raw WAVs).
 */
export const PACK_SFX_CUES: PackSfxCue[] = [
  // ── NPC vocal hit/pain & police radio ────────────────────────────────────
  {
    cue: 'npc_hit_male',
    pack: 'nox',
    license: 'CC0',
    source: 'nox-essentials',
    attribution: 'Nox Sound - Essentials Series (Voices Essentials, CC0)',
    targetRmsDb: -17,
    bitrate: '80k',
    slices: [
      { archive: 'Essentials_Series_NOX_SOUND.zip', entry: 'Essentials_Series_NOX_SOUND/Voices_Essentials_NOX_SOUND/Voice_Essential_Male/Voice_Male_Hit/Voice_Male_V1_Hit_Short_Mono_01.wav', startSec: 0, minDurSec: 0.2, maxDurSec: 0.45 },
      { archive: 'Essentials_Series_NOX_SOUND.zip', entry: 'Essentials_Series_NOX_SOUND/Voices_Essentials_NOX_SOUND/Voice_Essential_Male/Voice_Male_Hit/Voice_Male_V1_Hit_Short_Mono_02.wav', startSec: 0, minDurSec: 0.2, maxDurSec: 0.45 },
      { archive: 'Essentials_Series_NOX_SOUND.zip', entry: 'Essentials_Series_NOX_SOUND/Voices_Essentials_NOX_SOUND/Voice_Essential_Male/Voice_Male_Hit/Voice_Male_V2_Hit_Short_Mono_01.wav', startSec: 0, minDurSec: 0.2, maxDurSec: 0.45 },
      { archive: 'Essentials_Series_NOX_SOUND.zip', entry: 'Essentials_Series_NOX_SOUND/Voices_Essentials_NOX_SOUND/Voice_Essential_Male/Voice_Male_Hit/Voice_Male_V2_Hit_Short_Mono_03.wav', startSec: 0, minDurSec: 0.2, maxDurSec: 0.45 },
    ],
  },
  {
    cue: 'npc_hit_female',
    pack: 'nox',
    license: 'CC0',
    source: 'nox-essentials',
    attribution: 'Nox Sound - Essentials Series (Voices Essentials, CC0)',
    targetRmsDb: -17,
    bitrate: '80k',
    slices: [
      { archive: 'Essentials_Series_NOX_SOUND.zip', entry: 'Essentials_Series_NOX_SOUND/Voices_Essentials_NOX_SOUND/Voice_Essential_Female/Voice_Female_Hit/Voice_Female_V1_Hit_Short_Mono_01.wav', startSec: 0, minDurSec: 0.2, maxDurSec: 0.45 },
      { archive: 'Essentials_Series_NOX_SOUND.zip', entry: 'Essentials_Series_NOX_SOUND/Voices_Essentials_NOX_SOUND/Voice_Essential_Female/Voice_Female_Hit/Voice_Female_V1_Hit_Short_Mono_02.wav', startSec: 0, minDurSec: 0.2, maxDurSec: 0.45 },
      { archive: 'Essentials_Series_NOX_SOUND.zip', entry: 'Essentials_Series_NOX_SOUND/Voices_Essentials_NOX_SOUND/Voice_Essential_Female/Voice_Female_Hit/Voice_Female_V2_Hit_Short_Mono_01.wav', startSec: 0, minDurSec: 0.2, maxDurSec: 0.45 },
      { archive: 'Essentials_Series_NOX_SOUND.zip', entry: 'Essentials_Series_NOX_SOUND/Voices_Essentials_NOX_SOUND/Voice_Essential_Female/Voice_Female_Hit/Voice_Female_V2_Hit_Short_Mono_03.wav', startSec: 0, minDurSec: 0.2, maxDurSec: 0.45 },
    ],
  },
  {
    cue: 'npc_pain_male',
    pack: 'nox',
    license: 'CC0',
    source: 'nox-essentials',
    attribution: 'Nox Sound - Essentials Series (Voices Essentials, CC0)',
    targetRmsDb: -17,
    bitrate: '80k',
    slices: [
      { archive: 'Essentials_Series_NOX_SOUND.zip', entry: 'Essentials_Series_NOX_SOUND/Voices_Essentials_NOX_SOUND/Voice_Essential_Male/Voice_Male_Pain/Voice_Male_V1_Pain_Mono_01.wav', startSec: 0, minDurSec: 0.45, maxDurSec: 1.15 },
      { archive: 'Essentials_Series_NOX_SOUND.zip', entry: 'Essentials_Series_NOX_SOUND/Voices_Essentials_NOX_SOUND/Voice_Essential_Male/Voice_Male_Pain/Voice_Male_V1_Pain_Mono_03.wav', startSec: 0, minDurSec: 0.45, maxDurSec: 1.15 },
      { archive: 'Essentials_Series_NOX_SOUND.zip', entry: 'Essentials_Series_NOX_SOUND/Voices_Essentials_NOX_SOUND/Voice_Essential_Male/Voice_Male_Pain/Voice_Male_V2_Pain_Mono_01.wav', startSec: 0, minDurSec: 0.45, maxDurSec: 1.15 },
      { archive: 'Essentials_Series_NOX_SOUND.zip', entry: 'Essentials_Series_NOX_SOUND/Voices_Essentials_NOX_SOUND/Voice_Essential_Male/Voice_Male_Pain/Voice_Male_V2_Pain_Mono_03.wav', startSec: 0, minDurSec: 0.45, maxDurSec: 1.25 },
    ],
  },
  {
    cue: 'npc_pain_female',
    pack: 'nox',
    license: 'CC0',
    source: 'nox-essentials',
    attribution: 'Nox Sound - Essentials Series (Voices Essentials, CC0)',
    targetRmsDb: -17,
    bitrate: '80k',
    slices: [
      { archive: 'Essentials_Series_NOX_SOUND.zip', entry: 'Essentials_Series_NOX_SOUND/Voices_Essentials_NOX_SOUND/Voice_Essential_Female/Voice_Female_Pain/Voice_Female_V1_Pain_Mono_01.wav', startSec: 0, minDurSec: 0.35, maxDurSec: 1.0 },
      { archive: 'Essentials_Series_NOX_SOUND.zip', entry: 'Essentials_Series_NOX_SOUND/Voices_Essentials_NOX_SOUND/Voice_Essential_Female/Voice_Female_Pain/Voice_Female_V1_Pain_Mono_03.wav', startSec: 0, minDurSec: 0.35, maxDurSec: 1.0 },
      { archive: 'Essentials_Series_NOX_SOUND.zip', entry: 'Essentials_Series_NOX_SOUND/Voices_Essentials_NOX_SOUND/Voice_Essential_Female/Voice_Female_Pain/Voice_Female_V2_Pain_Mono_01.wav', startSec: 0, minDurSec: 0.45, maxDurSec: 1.25 },
      { archive: 'Essentials_Series_NOX_SOUND.zip', entry: 'Essentials_Series_NOX_SOUND/Voices_Essentials_NOX_SOUND/Voice_Essential_Female/Voice_Female_Pain/Voice_Female_V2_Pain_Mono_03.wav', startSec: 0, minDurSec: 0.3, maxDurSec: 1.0 },
    ],
  },
  {
    cue: 'police_shots_fired',
    pack: 'sonniss',
    license: 'Sonniss GDC 2026 EULA',
    source: 'sonniss-gdc-2026',
    attribution: 'Sonniss GDC 2026 (Epic Stock Media - AAA Game Character Police Officer)',
    targetRmsDb: -16,
    bitrate: '96k',
    slices: [
      { archive: 'Sonniss.com-GDC2026-GameAudioBundle2of5.zip', entry: 'Epic Stock Media - AAA Game Character Police Officer/VOXMale_Police Officer Custom Lines Vocal Male Emergency Shots Fired Need Backup.wav', startSec: 0.08, minDurSec: 1.4, maxDurSec: 2.0 },
      { archive: 'Sonniss.com-GDC2026-GameAudioBundle2of5.zip', entry: 'Epic Stock Media - AAA Game Character Police Officer/VOXMale_Police Officer Custom Lines Vocal Male Emergency Shots Fired Need Backup.wav', startSec: 0.08, minDurSec: 1.4, maxDurSec: 2.0, filter: 'highpass=f=320,lowpass=f=3200,acompressor=threshold=-20dB:ratio=4' },
    ],
  },

  // ── Material bullet impacts & headshot crunch/dink ───────────────────────
  {
    cue: 'headshot_dink',
    pack: 'sonniss',
    license: 'Sonniss GDC 2026 EULA',
    source: 'sonniss-gdc-2026',
    attribution: 'Sonniss GDC 2026 (Epic Stock Media - HD Game Materials / Tower Defense / Halloween)',
    targetRmsDb: -16,
    bitrate: '80k',
    slices: [
      { archive: 'Sonniss.com-GDC2026-GameAudioBundle2of5.zip', entry: 'Epic Stock Media - HD Game Materials/METLImpt_Metal Old File Impact Tap Against Tire Iron Metallic Hit 01_ESM_HDGM.wav', startSec: 0.08, minDurSec: 0.18, maxDurSec: 0.36 },
      { archive: 'Sonniss.com-GDC2026-GameAudioBundle2of5.zip', entry: 'Epic Stock Media - Tower Defense Game/WOODImpt_Hit Blood Spill Splat Wood Impact Light Hit Squelch Small Thump 03_ESM_TDG.wav', startSec: 0, minDurSec: 0.18, maxDurSec: 0.32 },
      { archive: 'Sonniss.com-GDC2026-GameAudioBundle2of5.zip', entry: 'Epic Stock Media - Halloween Game - Haunted House and Horror Audio Scare Kit/GORESplt_Gore Designed Transient Heavy Impact Smash 01_ESM_HALG.wav', startSec: 0, minDurSec: 0.25, maxDurSec: 0.48 },
    ],
  },
  {
    cue: 'impact_steel',
    pack: 'sonniss',
    license: 'Sonniss GDC 2026 EULA',
    source: 'sonniss-gdc-2026',
    attribution: 'Sonniss GDC 2026 (344 Audio - Historical Weapons Vol. 2 & Haunting Ambiences Vol. 3)',
    targetRmsDb: -17,
    bitrate: '80k',
    slices: [
      { archive: 'Sonniss.com-GDC2026-GameAudioBundle1of5.zip', entry: '344 Audio - Historical Weapons Vol. 2/WEAPSwrd_Sword Slide Cuts, Metallic, Impact CM4 2_344 Audio_Medieval Weapons Vol 2.wav', startSec: 4.30, minDurSec: 0.24, maxDurSec: 0.45 },
      { archive: 'Sonniss.com-GDC2026-GameAudioBundle1of5.zip', entry: '344 Audio - Historical Weapons Vol. 2/WEAPSwrd_Sword Slide Cuts, Metallic, Impact CM4 2_344 Audio_Medieval Weapons Vol 2.wav', startSec: 10.78, minDurSec: 0.24, maxDurSec: 0.45 },
      { archive: 'Sonniss.com-GDC2026-GameAudioBundle1of5.zip', entry: '344 Audio - Haunting Ambiences Vol. 3/METLImpt_Metal Bangs, Metal Hits, Banging On Doors_344 Audio_Haunting Ambiences Vol 3.wav', startSec: 22.58, minDurSec: 0.3, maxDurSec: 0.6 },
    ],
  },
  {
    cue: 'impact_concrete',
    pack: 'nox+sonniss',
    license: 'CC0 + Sonniss GDC 2026 EULA',
    source: 'sonniss-gdc-2026+nox-essentials',
    attribution: 'Sonniss GDC 2026 (InMotionAudio) + Nox Sound (Footsteps Essentials, CC0)',
    targetRmsDb: -17,
    bitrate: '80k',
    slices: [
      { archive: 'Sonniss.com-GDC2026-GameAudioBundle3of5.zip', entry: 'InMotionAudio - Instrument Case/OBJLug_CaseDown_Concrete12_InMotionAudio_InstrumentCase.wav', startSec: 0, minDurSec: 0.16, maxDurSec: 0.35 },
      { archive: 'Essentials_Series_NOX_SOUND.zip', entry: 'Essentials_Series_NOX_SOUND/Footsteps_Essentials_NOX_SOUND/Footsteps_Tile/Footsteps_Tile_Jump/Footsteps_Tile_Jump_Land_01.wav', startSec: 0, minDurSec: 0.16, maxDurSec: 0.32 },
      { archive: 'Essentials_Series_NOX_SOUND.zip', entry: 'Essentials_Series_NOX_SOUND/Footsteps_Essentials_NOX_SOUND/Footsteps_Tile/Footsteps_Tile_Jump/Footsteps_Tile_Jump_Land_02.wav', startSec: 0, minDurSec: 0.16, maxDurSec: 0.32 },
    ],
  },
  {
    cue: 'impact_brick',
    pack: 'nox+sonniss',
    license: 'CC0 + Sonniss GDC 2026 EULA',
    source: 'nox-essentials+sonniss-gdc-2026',
    attribution: 'Nox Sound (Footsteps Essentials, CC0) + Sonniss GDC 2026 (InMotionAudio)',
    targetRmsDb: -17,
    bitrate: '80k',
    slices: [
      { archive: 'Essentials_Series_NOX_SOUND.zip', entry: 'Essentials_Series_NOX_SOUND/Footsteps_Essentials_NOX_SOUND/Footsteps_Rock/Footsteps_Rock_Jump/Footsteps_Rock_Jump_Land_01.wav', startSec: 0, minDurSec: 0.18, maxDurSec: 0.35 },
      { archive: 'Essentials_Series_NOX_SOUND.zip', entry: 'Essentials_Series_NOX_SOUND/Footsteps_Essentials_NOX_SOUND/Footsteps_Rock/Footsteps_Rock_Jump/Footsteps_Rock_Jump_Land_02.wav', startSec: 0, minDurSec: 0.18, maxDurSec: 0.35 },
      { archive: 'Sonniss.com-GDC2026-GameAudioBundle3of5.zip', entry: 'InMotionAudio - Sinister Textures 5/GOREMisc_Concrete_MetalPipe02_InMotionAudio_SinisterTextures5.wav', startSec: 0.02, minDurSec: 0.18, maxDurSec: 0.34 },
    ],
  },
  {
    cue: 'impact_wood',
    pack: 'nox+sonniss',
    license: 'CC0 + Sonniss GDC 2026 EULA',
    source: 'sonniss-gdc-2026+nox-essentials',
    attribution: 'Sonniss GDC 2026 (344 Audio - Historical Weapons Vol. 2) + Nox Sound (CC0)',
    targetRmsDb: -17,
    bitrate: '80k',
    slices: [
      { archive: 'Sonniss.com-GDC2026-GameAudioBundle1of5.zip', entry: '344 Audio - Historical Weapons Vol. 2/WEAPBlnt_Spear And Stick Impact, Wooden MKH 2_344 Audio_Medieval Weapons Vol 2.wav', startSec: 1.94, minDurSec: 0.14, maxDurSec: 0.28 },
      { archive: 'Sonniss.com-GDC2026-GameAudioBundle1of5.zip', entry: '344 Audio - Historical Weapons Vol. 2/WEAPBlnt_Spear And Stick Impact, Wooden MKH 2_344 Audio_Medieval Weapons Vol 2.wav', startSec: 5.00, minDurSec: 0.16, maxDurSec: 0.32 },
      { archive: 'Essentials_Series_NOX_SOUND.zip', entry: 'Essentials_Series_NOX_SOUND/Footsteps_Essentials_NOX_SOUND/Footsteps_Wood/Footsteps_Wood_Jump/Footsteps_Wood_Jump_Land_01.wav', startSec: 0, minDurSec: 0.16, maxDurSec: 0.32 },
    ],
  },
  {
    cue: 'impact_glass',
    pack: 'sonniss',
    license: 'Sonniss GDC 2026 EULA',
    source: 'sonniss-gdc-2026',
    attribution: 'Sonniss GDC 2026 (Epic Stock Media / Alexander Kopeikin / Cinematic Sound Design)',
    targetRmsDb: -17,
    bitrate: '80k',
    slices: [
      { archive: 'Sonniss.com-GDC2026-GameAudioBundle2of5.zip', entry: 'Epic Stock Media - Elemental Mutation Whooshes and Impacts/GLASMvmt_Whoosh Glass Crystal Fragments Sharp Shards Dry 05_ESM_EMWI.wav', startSec: 1.02, minDurSec: 0.28, maxDurSec: 0.62 },
      { archive: 'Sonniss.com-GDC2026-GameAudioBundle2of5.zip', entry: 'Alexander Kopeikin - 100 kHz Designed Ice/ice, block of ice crushed, heavy-015.wav', startSec: 0.80, minDurSec: 0.28, maxDurSec: 0.56 },
      { archive: 'Sonniss.com-GDC2026-GameAudioBundle2of5.zip', entry: 'Cinematic Sound Design - Interface & Infographics/Interface Accept Glassy Snap.wav', startSec: 0, minDurSec: 0.16, maxDurSec: 0.32 },
    ],
  },
  {
    cue: 'impact_water',
    pack: 'nox+sonniss',
    license: 'CC0 + Sonniss GDC 2026 EULA',
    source: 'nox-essentials+sonniss-gdc-2026',
    attribution: 'Nox Sound (Footsteps Essentials Water, CC0) + Sonniss GDC 2026 (344 Audio)',
    targetRmsDb: -17,
    bitrate: '80k',
    slices: [
      { archive: 'Essentials_Series_NOX_SOUND.zip', entry: 'Essentials_Series_NOX_SOUND/Footsteps_Essentials_NOX_SOUND/Footsteps_Water/Footsteps_Water_Jump/Footsteps_Water_Jump_Big_01.wav', startSec: 0.18, minDurSec: 0.35, maxDurSec: 0.72 },
      { archive: 'Essentials_Series_NOX_SOUND.zip', entry: 'Essentials_Series_NOX_SOUND/Footsteps_Essentials_NOX_SOUND/Footsteps_Water/Footsteps_Water_Jump/Footsteps_Water_Jump_Big_03.wav', startSec: 0.12, minDurSec: 0.35, maxDurSec: 0.72 },
      { archive: 'Sonniss.com-GDC2026-GameAudioBundle1of5.zip', entry: '344 Audio - Elemental Palette Designed Vol. 1/WATRMisc_Water, Liquid Impact, Bubble, Sci Fi, Hit 04_344 Audio_Elemental Palette Designed Vol 1.wav', startSec: 0.10, minDurSec: 0.3, maxDurSec: 0.58 },
    ],
  },
  {
    cue: 'impact_flesh',
    pack: 'sonniss',
    license: 'Sonniss GDC 2026 EULA',
    source: 'sonniss-gdc-2026',
    attribution: 'Sonniss GDC 2026 (344 Audio - Cinematic Fight Vol. 1)',
    targetRmsDb: -16,
    bitrate: '80k',
    slices: [
      { archive: 'Sonniss.com-GDC2026-GameAudioBundle1of5.zip', entry: '344 Audio - Cinematic Fight Vol. 1/FGHTImpt_4 x Punch, Body 02_344 Audio_Cinematic Fight Vol 1.wav', startSec: 0.15, minDurSec: 0.18, maxDurSec: 0.32 },
      { archive: 'Sonniss.com-GDC2026-GameAudioBundle1of5.zip', entry: '344 Audio - Cinematic Fight Vol. 1/FGHTImpt_4 x Punch, Body 02_344 Audio_Cinematic Fight Vol 1.wav', startSec: 1.12, minDurSec: 0.18, maxDurSec: 0.34 },
      { archive: 'Sonniss.com-GDC2026-GameAudioBundle1of5.zip', entry: '344 Audio - Cinematic Fight Vol. 1/FGHTImpt_4 x Punch, Body 02_344 Audio_Cinematic Fight Vol 1.wav', startSec: 2.17, minDurSec: 0.18, maxDurSec: 0.30 },
      { archive: 'Sonniss.com-GDC2026-GameAudioBundle1of5.zip', entry: '344 Audio - Cinematic Fight Vol. 1/FGHTImpt_4 x Punch, Body 02_344 Audio_Cinematic Fight Vol 1.wav', startSec: 3.18, minDurSec: 0.18, maxDurSec: 0.34 },
    ],
  },

  // ── Weapon mechanical Foley & sub-boom punch ─────────────────────────────
  {
    cue: 'weapon_reload',
    pack: 'sonniss',
    license: 'Sonniss GDC 2026 EULA',
    source: 'sonniss-gdc-2026',
    attribution: 'Sonniss GDC 2026 (Epic Stock Media - HD Lock And Mechanism / 344 Audio)',
    targetRmsDb: -18,
    bitrate: '80k',
    slices: [
      { archive: 'Sonniss.com-GDC2026-GameAudioBundle2of5.zip', entry: 'Epic Stock Media - HD Lock And Mechanism Sound Design Kit/MACHMech_Mechanism Counting Machine Interact Loose Container Short 01_ESM_HDLM.wav', startSec: 0, minDurSec: 0.15, maxDurSec: 0.28 },
      { archive: 'Sonniss.com-GDC2026-GameAudioBundle1of5.zip', entry: '344 Audio - Antique Luggage/OBJLug_Suitcase Being Locked, Antique Suitcase 1_344 Audio_Antiques - Luggage.wav', startSec: 2.18, minDurSec: 0.16, maxDurSec: 0.32 },
      { archive: 'Sonniss.com-GDC2026-GameAudioBundle1of5.zip', entry: '344 Audio - Antique Luggage/OBJLug_Suitcase Being Locked, Antique Suitcase 1_344 Audio_Antiques - Luggage.wav', startSec: 7.78, minDurSec: 0.16, maxDurSec: 0.32 },
    ],
  },
  {
    cue: 'weapon_dryfire',
    pack: 'sonniss',
    license: 'Sonniss GDC 2026 EULA',
    source: 'sonniss-gdc-2026',
    attribution: 'Sonniss GDC 2026 (Epic Stock Media - HD Lock And Mechanism / InMotionAudio)',
    targetRmsDb: -18,
    bitrate: '80k',
    slices: [
      { archive: 'Sonniss.com-GDC2026-GameAudioBundle2of5.zip', entry: 'Epic Stock Media - HD Lock And Mechanism Sound Design Kit/MECHLtch_Click Deep Mechanism Latch Button Nearfield Thunk 02_ESM_HDLM.wav', startSec: 0, minDurSec: 0.10, maxDurSec: 0.20 },
      { archive: 'Sonniss.com-GDC2026-GameAudioBundle2of5.zip', entry: 'Epic Stock Media - Board Game - Sound Set Kit for Tabletop and Digital Games/UIClick_UI Button Analog Vintage Double Click Neutral Dry Press 11_ESM_BG.wav', startSec: 0, minDurSec: 0.10, maxDurSec: 0.18 },
      { archive: 'Sonniss.com-GDC2026-GameAudioBundle3of5.zip', entry: 'InMotionAudio - USA Hotel/MECHClik_USALightSwitch_On05_InMotionAudio_USAHotel.wav', startSec: 0, minDurSec: 0.10, maxDurSec: 0.18 },
    ],
  },
  {
    cue: 'weapon_bolt',
    pack: 'sonniss',
    license: 'Sonniss GDC 2026 EULA',
    source: 'sonniss-gdc-2026',
    attribution: 'Sonniss GDC 2026 (Epic Stock Media - HD Lock And Mechanism / 344 Audio - Antique Small Metals)',
    targetRmsDb: -18,
    bitrate: '80k',
    slices: [
      { archive: 'Sonniss.com-GDC2026-GameAudioBundle2of5.zip', entry: 'Epic Stock Media - HD Lock And Mechanism Sound Design Kit/MECHMisc_Tool Tape Measure Pull Retract Spring Slide Spin Long 07_ESM_HDLM.wav', startSec: 0.44, minDurSec: 0.20, maxDurSec: 0.42 },
      { archive: 'Sonniss.com-GDC2026-GameAudioBundle2of5.zip', entry: 'Epic Stock Media - HD Lock And Mechanism Sound Design Kit/MECHMisc_Tool Tape Measure Pull Retract Spring Slide Spin Long 07_ESM_HDLM.wav', startSec: 1.48, minDurSec: 0.20, maxDurSec: 0.42 },
      { archive: 'Sonniss.com-GDC2026-GameAudioBundle1of5.zip', entry: '344 Audio - Antique Small Metals/METLMvmt_  Tinkering Antique Lock_344 Audio_Antique Small Metals.wav', startSec: 3.26, minDurSec: 0.16, maxDurSec: 0.30 },
    ],
  },
  {
    cue: 'weapon_boom',
    pack: 'sonniss',
    license: 'Sonniss GDC 2026 EULA',
    source: 'sonniss-gdc-2026',
    attribution: 'Sonniss GDC 2026 (Federico Soler - Effective Trailer Booms Vol. 2)',
    targetRmsDb: -15,
    bitrate: '96k',
    slices: [
      { archive: 'Sonniss.com-GDC2026-GameAudioBundle2of5.zip', entry: 'Federico Soler - Effective Trailer Booms Vol. 2/EffectiveTrailer_Booms_Vol2_075.wav', startSec: 0.22, minDurSec: 0.55, maxDurSec: 0.95 },
      { archive: 'Sonniss.com-GDC2026-GameAudioBundle2of5.zip', entry: 'Federico Soler - Effective Trailer Booms Vol. 2/EffectiveTrailer_Booms_Vol2_214.wav', startSec: 0.22, minDurSec: 0.60, maxDurSec: 1.05 },
      { archive: 'Sonniss.com-GDC2026-GameAudioBundle2of5.zip', entry: 'Federico Soler - Effective Trailer Booms Vol. 2/EffectiveTrailer_Booms_Vol2_011.wav', startSec: 0.22, minDurSec: 0.55, maxDurSec: 0.95 },
    ],
  },
]

export const PACK_SFX_ITEMS = PACK_SFX_CUES.map((c): PackSfxItem => ({
  id: `sfx/${c.cue}`,
  cue: c.cue,
  kind: 'sfx-pack',
  provider: 'pack',
  pack: c.pack,
  license: c.license,
  source: c.source,
  attribution: c.attribution,
  variations: c.slices.length,
}))

/** What the price of an item depends on. */
export interface CostedItem extends Pick<ItemSettings, 'model' | 'provider' | 'durationSec' | 'variations'> {
  dur?: number
}

/** Estimate total API generation cost in USD for a filtered list of catalog items (Gemini + fal.ai). */
export function estimateCostUsd(items: readonly (CostedItem | PackSfxItem)[] = ALL_CATALOG_ITEMS, modelOverride: string | null = null): number {
  let total = 0
  for (const item of items) {
    if (item.provider === 'pack') continue
    const m = modelOverride || item.model
    if (m === MODELS.falSfx || item.provider === 'fal') {
      const secs = (item.durationSec ?? item.dur ?? 1.0) * (item.variations ?? 1)
      total += secs * FAL_SFX_COST_PER_SEC
    } else {
      total += MODEL_COST_USD[m] ?? 0.04
    }
  }
  return Math.round(total * 100) / 100
}
