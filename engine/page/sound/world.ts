// The world heard (#247): what the page already knows happens (a tool used, a blast, bodies moving and coming to
// rest, fire, rain, where the sea is, how high and how fast the eye is) turned into patches played at places and the
// levels of the beds. The page tells it; it never asks the page to do anything, and the picture goes on without it.
//
// Body strikes are reported directly by the core (`told.struck` records), and turned into material-specific
// impact sounds here.
import { BUS, SET, type Play, type Sound } from './sound.ts'
import { fast, tunnel, type Mixer, type RacingFlag } from './mixer.ts'
import { applyRoomAcoustics, type AcousticProbe, type RoomAcoustics } from './acoustics.ts'
import { BREAK, HIT, MATERIALS, WORLD } from './kinds.ts'
import { LIKES } from './likes.ts'
import { toned, patch as readPatch, type Patch } from './patch.ts'
import type { Told } from '../told.ts'
import { heardOf } from '../living/blows.ts'
import { scrapeForce } from '../living/scrape.ts'
import { conductor } from './music/conductor.ts'
import { MODES, MOODS, PACE, moodKey, resolve } from './music/compose.ts'
import { played } from './things.ts'
import { createRadio } from './radio.ts'
import { COMBAT_PATCHES, combatSound } from './combat.ts'
import { speak, type Way } from './voice.ts'
import type { Things } from '../things.ts'
import { vehicleProbe } from './vehicle-probe.ts'
import type { Hud } from '../hud.ts'
import type { Input } from '../input.ts'
import { environmentSound } from './environment.ts'

/** What the page gives once: how to ask the land, and what is so now. */
export interface Scene {
  /** The land's own top at a column, in cells (the core's `ground_at`): under -1 is sea. */
  ground(x: number, z: number): number
  /** Local terrain material without allocating sectors, for ambience. */
  top?(x: number, z: number): number
  afoot?(): boolean
  /** Where flowing water lands, in cells. */
  falls?(): readonly (readonly [number, number, number])[]
  /** Pier and harbor moorings, in cells, for idling boat engine ambience. */
  piers?(): readonly (readonly [number, number, number])[]
  /** Nearby sidewalk and plaza pedestrian count around the listener for crowd chatter ambience. */
  crowd?(eye: readonly [number, number, number]): number
  /** What sort of ground is under someone on foot there (the core's `paving_at`: block sort 0..5, plus 8 when paved). */
  paving(x: number, z: number): number
  /** Live surveyed pavement under this shoe. 1 is iron and 2 is standing water. */
  roadStep?(x: number, z: number, y: number): number
  rain(): number
  under(): boolean
  /** Some of the cells that burn: x, y, z each. */
  flames(): Float32Array
  /** Bodies still moving. */
  bodies(): number
  /** The hour of the day, 0 to 24. */
  hour(): number
  /** Where someone or a living thing is shown now, by the name the world knows them by (cells): 'here' for whoever is at this page, null if they are not shown. For sounds that stay on them. */
  who?(id: string): readonly [number, number, number] | 'here' | null
  /** Whether something is being made for whoever is at this page. */
  making(): boolean
  /** Whether the player is in the world: loading is over and they have gone in. Until then the world is not heard (#1271). Left out, they are in. */
  entered?(): boolean
  /** What a cell is (the core's `world_kind`). */
  kind(x: number, y: number, z: number): number
  /** Single-call Wasm axis raycast (`core.world_axis_hit`), optional fallback to `kind` loop. */
  axisHit?: (sx: number, sy: number, sz: number, axis: number, step: number, maxCells: number) => number
  /** Whether the person at this page is currently riding a vehicle (suppresses walking footsteps). */
  riding?(): boolean
  /** Whose voice the player's body has, where that is known: an effort is heard in it. */
  voice?(): 'man' | null
  /** Whether the listener is sitting inside an enclosed vehicle cabin (warms cabin acoustics and softens exterior weather). */
  inside?(): boolean
  cabinSeal?(): number
  /** Whether a solver body id belongs to a person on foot (so bumps sound like a soft body thud, not a car crash). */
  person?(id: number): boolean
  /** Whether a crash is heard by what it took of the cars in it, once (#2017, the Race Tuner's `crashFeel`; left out: it is). False: by how fast they closed, for each meeting told. */
  crashFelt?(): boolean
  /** Whether each thing someone on foot breaks is heard as what it is made of, over the thud of their body (#2969). Left out or false: the thud alone. */
  breaksHeard?(): boolean
  /** Live driven car pose, speed (km/h), and nearby vehicles for car radio and Doppler pass-by whooshes. */
  driving?(): { at: readonly [number, number, number]; yaw: number; kmh: number; nearby?: readonly (readonly [number, number, number])[]; carId?: number; ambient?: boolean } | null
  /** The made things, the layer over the picture and the keys, once the page has them: for things that sound and are played. */
  seam?(): { things: Things; hud: Hud; input: Input }
  /** Optional live voxel-acoustics probe (from `createWasmAcoustics`) for dynamic room reverb, early reflections, and wall occlusion/diffraction. */
  acoustics?: AcousticProbe | null
}
/** A body as the page keeps it: how many cells, and a face of it (whose kind says what it is made of). */
interface Body { born: { cells: number; faces: Uint32Array } }

/** Cells a second a body's speed must change by, between two tellings, to count as a blow: 3 m/s. */
const BLOW = 30
/** The most blows played as themselves in one telling; the rest go into the rubble's bed. */
const BLOWS = 5
/** Seconds for which the same stuff, broken again by the same person, is not heard again, and within how many cells of where it was. */
const BREAK_QUIET = 0.22, BREAK_NEAR = 12
/**
 * Within how many cells the panes told of are one front's: as far as one tear (`core/src/bodies/breach/tear.rs`) reaches from
 * where it is told, at the chest of who made it. To the side half the opening (3), what is torn beside it (8) and what then
 * hangs on nothing (6); up to the top of the opening (8), and 9 and 6 more; and 9 along the way where the wall is at a slant:
 * hypot(17, 23, 9) = 30.
 */
const PANE_NEAR = 30
/** How hard at most the panes of a front someone ran through are heard, over the breaking of its frame. */
const PANE_MOST = 0.6
interface Pane { at: [number, number, number]; t: number }
const within = (a: readonly [number, number, number], b: readonly [number, number, number], cells: number) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]) <= cells
/** What walls are made of: broken by someone on foot, these have weight. */
const WALLS: ReadonlySet<string> = new Set(['plaster', 'brick', 'concrete'])
/**
 * What comes down after a wall is hit (#2969): broken stone, then bigger lumps of it, each so many seconds after the hit, as
 * hard and as big. The recordings of plaster and brick breaking are over in 0.1 s, and the torn pieces land from about 0.5 s on.
 * Levels and times by measurement against the music (`test/sound.mjs`).
 */
const RUBBLE = [
  { patch: BREAK.rock, after: 0.05, force: 0.68, size: 2.5 },
  { patch: BREAK.concrete, after: 0.24, force: 0.68, size: 5 },
] as const
/** Acoustic powertrain class for driven vehicles (routes distinct beds, foley, and horns). */
export type VehiclePowertrain = 'combustion' | 'electric' | 'scooter'
/** Lifelike exterior & stuck-in-traffic sound events emitted by autonomous Waymo/PayMo robotaxis. */
export type RobotaxiAudioKind = 'stuck' | 'hazard' | 'lidar' | 'brake' | 'support' | 'reverse' | 'yield'

const POWERTRAIN_CODE: Record<VehiclePowertrain, number> = { combustion: 0, electric: 1, scooter: 2 }

/** The player car's dual-tone horn voices (Ab4 + C5 major third), shared by player and traffic horns. */
export const HORN_TONES = [
  { pitch: 415, force: 0.75, gain: 0.55 },
  { pitch: 523, force: 0.7, gain: 0.48 },
] as const

/** How hard the recorded horn is played, the player's and the traffic's: matched by measurement to the synth pair
 * (`test/ai-audio.mjs`). A sound with a place takes its gain from the distance, so the level is set through `force`. */
const HORN_SAMPLE = { gain: 1, force: 0.41 } as const

const M = 10, G = 98

/** The racing mix's events from the page (`mixer.ts`): a near miss (`voxelwright:nearmiss`, which the street already sends), the Zone (`voxelwright:zone`, detail `{ active }`) and a smashed pursuit breaker (`voxelwright:pursuit-breaker-smash`). One listener set at a time: a newer `hearing()` replaces it. */
let racingOff: (() => void) | null = null
function listenRacing(mx: Mixer | undefined) {
  racingOff?.(); racingOff = null
  if (!mx || typeof addEventListener !== 'function') return
  const near = () => mx.pulse('nearMiss')
  const zone = (e: Event) => mx.set('zoneSlowMo', (e as CustomEvent<{ active?: boolean } | null>).detail?.active !== false)
  const smash = () => mx.pulse('pursuitBreakerSmash')
  addEventListener('voxelwright:nearmiss', near)
  addEventListener('voxelwright:zone', zone)
  addEventListener('voxelwright:pursuit-breaker-smash', smash)
  racingOff = () => { removeEventListener('voxelwright:nearmiss', near); removeEventListener('voxelwright:zone', zone); removeEventListener('voxelwright:pursuit-breaker-smash', smash) }
}

export function hearing(voice: Sound, scene: Scene, { music: withMusic, query, defaultStation }: { music: boolean; query?: URLSearchParams; defaultStation?: string }) {
  const music = withMusic ? conductor(voice) : null
  const radio = createRadio(voice, { ambient: music, query, defaultStation })
  const probeVehicle = voice.vehicleAcoustics ? vehicleProbe(scene.kind, scene.axisHit) : null
  let wasDriving = false, vehLooked = -9, vehYaw = NaN, vehCarYaw = NaN
  const vehSrc = [NaN, NaN, NaN], vehEye = [NaN, NaN, NaN]
  let vehPacket: Float32Array | null = null
  const SEA_DIST = [15, 45, 130] as const
  const SEA_DX = Array.from({ length: 8 }, (_, a) => Math.sin((a * Math.PI) / 4))
  const SEA_DZ = Array.from({ length: 8 }, (_, a) => -Math.cos((a * Math.PI) / 4))
  const combat = combatSound(voice)
  const environment = environmentSound(voice, scene)
  listenRacing(voice.mixer)
  /** How much is going wrong near by, 0 to 1: blasts, things coming down, fire. It dies away over some seconds. */
  let threat = 0, snow = false, snowLooked = -9, place = ''
  /** Made things that sound and are played: there once the page's own parts are (asked each frame until they are). */
  let things: ReturnType<typeof played> | null = null
  const seen = new Map<number, { x: number; y: number; z: number; vx: number; vy: number; vz: number; t: number; quiet: number }>()
  /** Until when a body struck stays quiet, and how hard it was struck: a blow harder than that is not lost in it. */
  const struckQuiet = new Map<number, { until: number; hard: number }>()
  /** The same for two that met, whichever of them the core names first: a third that one of them meets next is heard. */
  const pairQuiet = new Map<number, { until: number; hard: number }>()
  /** What someone on foot broke last, by who and by what it is made of: until when it is quiet, and where it was. */
  const brokeQuiet = new Map<number, { until: number; at: [number, number, number]; bump: boolean }>()
  /** Panes heard lately as their dust, and as broken by someone on foot: neither is heard again as the other. Kept only while breaks are heard. */
  const paneDust: Pane[] = [], paneBroke: Pane[] = []
  const paneNear = (panes: readonly Pane[], at: readonly [number, number, number], now: number) => panes.some((p) => now - p.t < BREAK_QUIET && within(p.at, at, PANE_NEAR))
  const paneKept = (panes: Pane[], at: readonly [number, number, number], now: number) => {
    while (panes.length && now - panes[0].t >= BREAK_QUIET) panes.shift()
    panes.push({ at: [...at], t: now })
  }
  let breaksWarm = false
  /** When each scraping car's next stretch of the clip is due: each runs on under the one after it, so it is one sound. */
  const scrapeDue = new Map<number, number>()
  /** Cooldown map per vehicle for continuous shredded bare-rim asphalt scraping (#2168). */
  const rimScrapeDue = new Map<number, number>()
  /** Living things (driven cars, people) by when the solver last told of them as alive: their meetings are heard from
   * `struck`, so their own speeding up and braking must never be read as a blow (a driven car rang like a steel plate). */
  const living = new Map<number, number>()
  let hornIds: number[] = []
  let sirenId = 0, sirenPhase = 0, sirenLastClock = 0
  type SirenInfo = { at: readonly [number, number, number]; intensity: number; yelp: boolean }
  const sirenSlots: Record<'player' | 'police' | 'street', SirenInfo | null> = { player: null, police: null, street: null }
  const eye = [0, 0, 0] as [number, number, number]
  let yaw = 0, last = [0, 0, 0], shore = { level: 0, pan: 0 }, looked = 0, grind = 0, grindPan = 0, loose = 0, clock = 0
  let roomState: RoomAcoustics | null = null, roomLooked = -9, roomDirty = true, roomYaw = NaN, roomLook: (() => RoomAcoustics | null) | null = null
  const roomEye = [NaN, NaN, NaN]
  // (`scene.acoustics` may come after the hearing does: the voice is given it when it does, `step` below.)
  let voiceProbe: AcousticProbe | null = scene.acoustics ?? null
  if (voiceProbe) voice.setAcoustics?.(voiceProbe)
  const pendingGrind: { due: number; level: number; pan: number }[] = []
  const audioNow = () => (typeof voice.context?.currentTime === 'number' && voice.context.currentTime > 0 ? voice.context.currentTime : clock)
  /** What it has played: blows heard as themselves, blows folded into the heap's grinding. */
  const count = { blows: 0, folded: 0, tellings: 0, moved: 0, rules: 0, spoken: 0, followed: 0 }
  const stuff = (kind: number) => MATERIALS[kind & 15] ?? 'brick'
  /** How big a piece of so many cells is against a patch's own size (30 cm). */
  const sized = (cells: number) => Math.min(8, Math.max(0.4, (Math.cbrt(cells) / M) / 0.3))

  /**
   * What someone on foot went through (#2969), as what it is made of. How hard goes by what it cost them, the push
   * times the speed: a house's back wall at a run is 1, a partition 0.86, a table 0.45. Recordings only.
   * Answers whether the low thud under this break is its own, so that the body's is not heard on top of it.
   */
  const brokeThrough = (s: Told['struck'][number], now: number): boolean => {
    const mat = stuff(s.kindB), broken = mat === 'steel' ? WORLD.carCrunch : BREAK[mat] ?? BREAK.brick
    const hard = s.push * s.speed, key = s.a * 16 + (s.kindB & 15), last = brokeQuiet.get(key)
    if (!(hard > 0)) return false
    // A pane that broke is told as its dust too, and is heard there.
    if (broken === BREAK.glass && paneNear(paneDust, s.at, now)) return false
    // The same wall told again is one break, however hard it is told; another one just behind it is its own.
    if (last && now < last.until && within(last.at, s.at, BREAK_NEAR)) return last.bump
    if (brokeQuiet.size > 256) brokeQuiet.clear()
    const force = Math.min(1, (hard / 80000) ** 0.2), how = { at: s.at, reach: 18, travels: false, sampleOnly: true }
    const wall = WALLS.has(mat), bump = !wall && force > 0.5
    brokeQuiet.set(key, { until: now + BREAK_QUIET, at: [...s.at], bump })
    if (broken === BREAK.glass) paneKept(paneBroke, s.at, now)
    // Room is left for what sounds with it: the boom under a wall, the knock and often a pane with wood.
    const own = wall ? 0.35 * force : mat === 'wood' ? 0.36 + 0.2 * force : force
    // A wall has weight: the start of the boom's recording, loudest at once and falling away from there (`fade`), some
    // 15 dB down in a quarter of a second. Left at one level it swelled until it was cut. The music steps back for it
    // as for any loud hit (`ai.ts`), and nothing else a blast does is done.
    if (wall) voice.play(WORLD.boom, { ...how, force: 0.66 * force ** 4, size: 1.3, dur: 1.1, fade: 1.1 })
    voice.play(broken, { ...how, force: own, size: 0.8 + 0.7 * force })
    // What the wall was made of comes down behind the hit and runs on into the landings of its pieces.
    if (wall) for (const r of RUBBLE) voice.play(r.patch, { ...how, after: r.after, force: r.force * force, size: r.size * force })
    // The recordings of wood breaking are thin and up to 7 dB under the others: the knock on it gives it its body.
    if (mat === 'wood') voice.play(HIT.wood, { ...how, force: own, size: 0.9 + 0.5 * force })
    // Anything else met at a run is felt as a low thud under it; what gives as easily as a table is not.
    if (bump) voice.play(WORLD.carBump, { ...how, force: 0.4 * force ** 3, size: 1.5 })
    count.blows++
    return bump
  }

  /** A blast: its crack, for those near, and its boom, which carries. Heard as late as it is far. */
  const blast = (at: readonly [number, number, number], radius: number) => {
    roomDirty = true
    // The hammer is a small blast to the engine and a blow to the ear: what it struck answers (`used`), nothing explodes.
    if (radius < 8) return
    const reach = 6 * radius
    voice.play(WORLD.crack, { at, force: 1, size: 0.6 + radius / 20, reach: reach * 0.35 })
    voice.play(WORLD.boom, { at, force: 1, size: 0.7 + radius / 16, reach })
    const h = voice.hear(at, reach)
    const rumbleLevel = Math.min(0.5, radius / 50) * h.gain
    if (rumbleLevel > 0.01) {
      if (h.late > 0.02) pendingGrind.push({ due: audioNow() + h.late, level: rumbleLevel, pan: h.pan })
      else { grind = Math.max(grind, rumbleLevel); grindPan = h.pan }
    }
    // A charge near by is danger; a hammer blow is not, nor a blast a long way off.
    if (radius >= 10) threat = Math.max(threat, Math.min(1, h.gain * 3))
  }

  // ── The Cleave and Time (#226) ──────────────────────────────────────────
  // Their own sounds are heard in the head (BUS.head): the world's bus is hushed and dulled round them, and they are not.
  /** How far the world is hushed for the Cleave's instant and for a blast's landing (each with how long it holds before it eases back), how dull a blast has left the ears, and how much the hills send back. */
  let cutHush = 0, cutFor = 0, blastHush = 0, blastFor = 0, deaf = 0, hills = 0, simPaused = false
  let drawing = 0, time: 'live' | 'frozen' | 'rewinding' = 'live', wound = 1, tockIn = 0, tockAlt = false
  /** Behind the loader and on the first view (`Scene.entered`): the world's bus is shut. The radio is on its own bus and plays. */
  let shut = scene.entered?.() === false
  const inHead = (p: Patch, how: Play = {}) => voice.play(p, { ...how, bus: BUS.head })
  /** How hard the seam's held tone is begun, and how loud the synthesiser then makes it (dsp.ts `hold`: half the patch's gain times its force to the power 1.2). */
  const DRAWN = 0.8, DRAW_BEGAN = 0.5 * WORLD.cleaveDraw.gain * DRAWN ** 1.2
  const stopDrawing = () => { if (drawing) voice.release(drawing); drawing = 0 }
  /** How hushed the world's bus is now, and how dull (Hz), and what the hills send back: told to the synthesiser. */
  const tellWorldBus = () => {
    const hush = shut || simPaused ? 1 : Math.max(cutHush, blastHush, time === 'live' ? 0 : 0.7)
    voice.set(SET.worldHush, hush < 0.004 ? 0 : hush)
    voice.set(SET.earMuffle, Math.min(time === 'live' ? 20000 : 380, 20000 * (700 / 20000) ** deaf))
    voice.set(SET.hillGain, hills < 0.004 ? 0 : hills)
  }
  /**
   * The Cleave, beat by beat (page/cleave.ts): 'aim' the point taken out; 'draw' the seam being opened (told again as
   * it lengthens, `intensity` 0 to 1 of its span: the one held note is bent); 'cancel' put away; 'strike' let go (the
   * world is hushed for the frozen instant, steel is drawn and struck); 'hit' the cut lands (`intensity`: how much it cut).
   */
  const cleave = (phase: 'aim' | 'draw' | 'cancel' | 'strike' | 'hit', intensity = 0.5) => {
    const k = Math.min(1, Math.max(0, intensity))
    if (phase === 'aim') { stopDrawing(); inHead(WORLD.cleaveAim, { force: 0.6, gain: 0.5, room: 0.15 }) }
    else if (phase === 'draw') {
      if (!drawing) drawing = voice.hold(WORLD.cleaveDraw, { bus: BUS.head, force: DRAWN, gain: 0.6, room: 0.2 })
      // (a glide's loudness is the tone's own, not a share of how it began: from a little under how it began to twice that)
      if (drawing) voice.glide(drawing, 660 * 2 ** (0.6 * k), DRAW_BEGAN * (0.8 + 1.2 * k))
    } else if (phase === 'cancel') { stopDrawing(); inHead(WORLD.cleaveAim, { force: 0.3, size: 1.5, gain: 0.25 }) }
    else if (phase === 'strike') {
      stopDrawing()
      cutHush = 0.92; cutFor = 0.42; tellWorldBus()
      // Drawn as it is let go, so that it is at its sharpest just as the cut is made (a sixth of a second on); there, struck once; and the blade rings on.
      inHead(WORLD.cleaveStrike, { force: 0.9, gain: 0.7, room: 0.25 })
      inHead(WORLD.cleaveStrike, { after: 0.127, pitch: 2850, force: 1, gain: 0.45 })
      inHead(WORLD.cleaveAim, { after: 0.03, pitch: 3136, force: 0.55, gain: 0.3, room: 0.3 })
    } else {
      // The cut lands: a deep heavy hit in the head; out in the world stone gives, and the hills answer.
      inHead(WORLD.boom, { force: 0.85, size: 1.1, gain: 0.4 + 0.25 * k })
      if (k > 0.05) voice.play(BREAK.concrete, { after: 0.08, force: 0.45 + 0.45 * k, size: 2.2, gain: 0.55, room: 0.3 })
      hills = Math.max(hills, 0.2 + 0.25 * k); threat = Math.max(threat, 0.3 * k)
    }
  }
  /**
   * Time (page/rewind.ts): 'frozen' stopped, 'rewinding' wound back (`speed`: seconds of the world a second), 'live'
   * let go. While it is not live the world's bus is dulled and set back as through thick glass, and a heavy clock
   * goes in the head: slowly while time stands, fast while it is wound back.
   */
  const rewind = (state: 'live' | 'frozen' | 'rewinding', speed = 1) => {
    wound = Math.max(0.2, speed)
    if (state === time) return
    if (time === 'live') { inHead(WORLD.rewind, { size: 3.2, force: 0.9, gain: 0.8, room: 0.2 }); inHead(WORLD.boom, { force: 0.6, size: 0.9, gain: 0.4 }); tockIn = 1 }
    else if (state === 'live') inHead(WORLD.rewind, { size: 0.6, force: 0.8, gain: 0.6, room: 0.2 })
    else if (state === 'rewinding') tockIn = 0
    time = state
    tellWorldBus()
  }
  /** A blast lands near the ears (0 to 1: how hard): the world goes silent for the instant, the ears are dull after and come back over seconds, and the hills answer. */
  const blastHushed = (strength: number) => {
    const k = Math.min(1, Math.max(0, strength))
    if (k <= 0) return
    blastHush = Math.max(blastHush, k); blastFor = Math.max(blastFor, 0.05 + 0.25 * k); deaf = Math.max(deaf, k); hills = Math.max(hills, 0.2 + 0.25 * k)
    tellWorldBus()
  }
  /** Each frame, by the clock on the wall: the hushes ease back, the ears clear, the hills' answer dies away, and the clock of stopped time goes. */
  const worldBus = (dt: number) => {
    cutFor = Math.max(0, cutFor - dt); if (cutFor <= 0) cutHush *= Math.exp(-dt / 0.1)
    blastFor = Math.max(0, blastFor - dt); if (blastFor <= 0) blastHush *= Math.exp(-dt / 0.3)
    deaf *= Math.exp(-dt / (1.2 + 2 * deaf)); if (deaf < 0.004) deaf = 0
    hills *= Math.exp(-dt / 3)
    if (time !== 'live' && (tockIn -= dt) <= 0) {
      const back = time === 'rewinding'
      inHead(WORLD.rewind, { size: (tockAlt ? 1.3 : 1.05) * (back ? 0.8 : 1), force: 0.9, gain: back ? 0.75 : 1, pan: tockAlt ? -0.15 : 0.15 })
      tockAlt = !tockAlt; tockIn = back ? Math.max(0.085, 0.34 / wound) : 1
    }
    tellWorldBus()
  }

  /** Patches rules wrote, by their JSON: the last 96 that were played. A rule can write without end; these places cannot grow. */
  const written = new Map<string, Patch>()
  const num = (v: unknown, lo: number, hi: number, or: number) => (typeof v === 'number' && Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : or)
  /**
   * A sound a rule made (plugins/sound), as the world told it: {at, like | patch, force, size, hz, gap, for, reach}.
   * The world's process checked it; it is read again here as a stranger's, because this is where it is played.
   */
  const sounded = (v: unknown) => {
    if (!v || typeof v !== 'object') return
    const s = v as Record<string, unknown>, at = s.at
    if (!Array.isArray(at) || at.length !== 3 || !at.every((n) => typeof n === 'number' && Number.isFinite(n))) return
    let patches: Patch[], held = false
    if (typeof s.like === 'string' && Object.hasOwn(LIKES, s.like)) { patches = LIKES[s.like].patches; held = !!LIKES[s.like].held }
    else {
      const p = own(s.patch)
      if (!p) return
      patches = [p]; held = p.how === 'blown' || p.how === 'rubbed'
    }
    const hz = Array.isArray(s.hz) ? s.hz.slice(0, 8).map((n) => num(n, 16, 12000, 0)).filter((n) => n > 0) : []
    const force = num(s.force, 0.02, 1, 0.7), size = num(s.size, 0.25, 4, 1), gap = num(s.gap, 0, 1000, 0) / 1000, reach = num(s.reach, 2, 300, 10), dur = num(s.for, 0.05, 4, held ? 0.4 : 0)
    count.rules++
    const where = at as [number, number, number]
    for (let i = 0; i < Math.max(1, hz.length); i++) for (const p of patches) voice.play(p, { at: where, force: force * (0.94 + 0.12 * Math.random()), size, pitch: hz[i] ?? 0, dur, after: i * gap, reach })
  }
  /** A patch a rule wrote, read as a stranger's and kept by its JSON; null if it is not one. */
  const own = (data: unknown): Patch | null => {
    let key: string
    try { key = JSON.stringify(data) } catch { return null }
    if (!key || key.length > 1500) return null
    let p = written.get(key)
    if (!p) {
      const read = readPatch(data)
      if ('refused' in read) return null
      p = read.patch
      if (written.size >= 96) { const [oldest, gone] = written.entries().next().value!; written.delete(oldest); voice.forget(gone) }
    } else written.delete(key)
    written.set(key, p)
    return p
  }
  /**
   * Sounds that stay on someone (plugins/sound, `as`): what is so, said whenever it changes, every one of them each
   * time. Each is placed every frame where its maker is shown. One that is held is one note, moved and bent while
   * it sounds; one that is struck is made again as often as it says. Only the nearest few are sounded.
   */
  interface Follow { on: string; what: string; patches: Patch[]; held: boolean; hz: number; force: number; size: number; reach: number; every: number; ids: number[]; hzNow: number; forceNow: number; began: number; sent: number; put: string; next: number; gain: number; lost: number }
  const following = new Map<string, Follow>()
  const NEAREST = 6
  const quiet = (f: Follow) => { for (const id of f.ids) voice.release(id); f.ids = [] }
  const follows = (v: unknown) => {
    const list = v && typeof v === 'object' && Array.isArray((v as { follows?: unknown }).follows) ? (v as { follows: unknown[] }).follows.slice(0, 32) : []
    const seen = new Set<string>()
    for (const one of list) {
      if (!one || typeof one !== 'object') continue
      const s = one as Record<string, unknown>
      if (typeof s.key !== 'string' || s.key.length > 100 || typeof s.on !== 'string' || s.on.length > 100) continue
      let patches: Patch[], held: boolean, what: string
      if (typeof s.like === 'string' && Object.hasOwn(LIKES, s.like)) { patches = LIKES[s.like].patches; held = !!LIKES[s.like].held; what = s.like }
      else { const p = own(s.patch); if (!p) continue; patches = [p]; held = p.how === 'blown' || p.how === 'rubbed'; what = JSON.stringify(s.patch) }
      const every = held ? 0 : num(s.every, 80, 2000, 0) / 1000
      if (!held && !every) continue
      seen.add(s.key)
      const hz = num(s.hz, 16, 12000, 0), force = num(s.force, 0.02, 1, 0.7), size = num(s.size, 0.25, 4, 1), reach = num(s.reach, 2, 300, 10)
      const had = following.get(s.key)
      // The same sound, changed: its pitch and loudness move in the note that is sounding. Another sound, or another size, starts again.
      if (had && had.what === what && had.size === size) { had.on = s.on; had.hz = hz; had.force = force; had.reach = reach; had.every = every; continue }
      if (had) quiet(had)
      following.set(s.key, { on: s.on, what, patches, held, hz, force, size, reach, every, ids: [], hzNow: hz, forceNow: force, began: force, sent: 1, put: '', next: 0, gain: 0, lost: 0 })
    }
    for (const [key, f] of following) if (!seen.has(key)) { quiet(f); following.delete(key) }
  }
  /** Each frame: every sound that follows is put where its maker is shown, the nearest few sounded. */
  const followed = (eye: readonly [number, number, number], dt: number) => {
    if (simPaused || !following.size) return
    const now = voice.context.currentTime, placed: { key: string; f: Follow; at: readonly [number, number, number] }[] = []
    for (const [key, f] of following) {
      const w = scene.who?.(f.on) ?? null
      const at = w === 'here' ? eye : w
      f.gain = at ? voice.hear(at, f.reach, `follows ${key}`).gain : 0
      if (at && f.gain >= 0.004) placed.push({ key, f, at }); else quiet(f)
    }
    placed.sort((a, b) => b.f.gain - a.f.gain)
    const named = voice.told?.named
    for (let i = 0; i < placed.length; i++) {
      const { key, f, at } = placed[i]
      if (i >= NEAREST) { quiet(f); continue }
      // Pitch and loudness go to what the rule last said over a third of a second: a rule speaks twice a second, and a motor does not step.
      const k = 1 - Math.exp(-dt / 0.3)
      if (f.hz > 0 && f.hzNow > 0) f.hzNow *= (f.hz / f.hzNow) ** k; else f.hzNow = f.hz
      f.forceNow += (f.force - f.forceNow) * k
      if (!f.held) {
        // Struck again as often as it says, a little unevenly, where its maker is then.
        if (now >= f.next) { f.next = Math.max(now, f.next) + f.every * (0.92 + 0.16 * Math.random()); count.followed++; for (const p of f.patches) voice.play(p, { at, force: f.force * (0.9 + 0.2 * Math.random()), size: f.size, pitch: f.hz, reach: f.reach, travels: false }) }
        continue
      }
      // A held note that is no longer among those sounding (taken, or never begun) is begun again.
      if (f.ids.length && named && now - f.lost > 2 && !f.ids.every((id) => named.includes(id))) { quiet(f); f.lost = now }
      if (!f.ids.length) {
        if (now - f.lost < 0.3 && f.lost) continue
        f.began = f.forceNow; f.lost = now; f.sent = f.hzNow || 1; f.put = ''
        for (const p of f.patches) { const id = voice.hold(p, { at, force: f.began, size: f.size, pitch: f.hzNow, reach: f.reach, travels: false, bus: 0 }); if (id) f.ids.push(id) }
        if (f.ids.length) count.followed++
        continue
      }
      const bend = f.hzNow > 0 && Math.abs(f.hzNow / f.sent - 1) > 0.0005
      // The audio thread is told only when where it is heard from, or how loud it is, has changed.
      const h = voice.hear(at, f.reach, `follows ${key}`), level = Math.min(2, (f.forceNow / f.began) ** 1.2), put = `${h.gain.toFixed(3)} ${h.pan.toFixed(3)} ${Math.round(h.lp / 50)} ${level.toFixed(3)}`
      for (const id of f.ids) { if (put !== f.put) voice.place(id, at, f.reach, level); if (bend) voice.glide(id, f.hzNow) }
      f.put = put
      if (bend) f.sent = f.hzNow
    }
  }
  /** What the realm's music is like, if a rule has said: the mood's name and how much of it is in. */
  let realm: { key: string; pace: number; drive: number | null; now: boolean } | null = null
  /** How far rules lean on the music, -1 to 1 (plugins/music `lean`), and where it has got to: it is eased over a few seconds, up and back. */
  let lean = 0, leaning = 0
  /** What a rule said the realm's music is like (plugins/music), or null for the place's own: read again as a stranger's. */
  const tuned = (v: unknown) => {
    const m = v as Record<string, unknown> | null
    lean = m && typeof m === 'object' ? num(m.lean, -1, 1, 0) : 0
    if (!m || typeof m !== 'object' || typeof m.like !== 'string' || !Object.hasOwn(MOODS, m.like)) { realm = null; return }
    realm = { key: moodKey(m.like, 0, typeof m.mode === 'string' && Object.hasOwn(MODES, m.mode) ? m.mode : ''), pace: num(m.pace, PACE[0], PACE[1], 0), drive: typeof m.drive === 'number' ? num(m.drive, 0, 1, 0) : null, now: m.now === true }
  }
  return {
    environment,
    voice, blast, count, music, radio, combat, sounded, tuned, follows,
    /** The racing mix, for the page to tell what the race is doing: `racing('zoneSlowMo', true)`, `racingPulse('pursuitBreakerSmash')`. `highSpeed` and `inTunnel` are read from the driven car and the room each frame, when there is one. */
    racing(flag: RacingFlag, on: boolean) { voice.mixer?.set(flag, on) },
    racingPulse(flag: RacingFlag, seconds?: number) { voice.mixer?.pulse(flag, seconds) },
    get mixer() { return voice.mixer },
    cleave, rewind, blastHush: blastHushed,
    /** Silences continuous vehicle/world beds, active combat loops, and held cues while paused (music/radio stay live). */
    setPaused(on: boolean) {
      if (on === simPaused) return
      simPaused = on
      if (on) {
        voice.ai?.jet(null)
        voice.set(SET.engineRpm, 0)
        voice.set(SET.engineLoad, 0)
        voice.set(SET.engineTone, 0)
        voice.set(SET.tireSlip, 0)
        voice.set(SET.roadRoll, 0)
        voice.set(SET.roadRough, 0)
        voice.set(SET.turboBoost, 0)
        voice.set(SET.policeSiren, 0)
        voice.set(SET.waymoAvas, 0)
        voice.set(SET.rumble, 0)
        voice.set(SET.fire, 0)
        voice.set(SET.surf, 0)
        voice.set(SET.wind, 0)
        voice.set(SET.rain, 0)
        pendingGrind.length = 0
        grind = 0
        loose = 0
        if (sirenId) { voice.release(sirenId); sirenId = 0 }
        if (hornIds.length) {
          for (const id of hornIds) voice.release(id)
          hornIds = []
          radio.setHorn(false)
        }
        stopDrawing()
        combat.setPaused?.(true)
        for (const f of following.values()) quiet(f)
      } else {
        combat.setPaused?.(false)
      }
      tellWorldBus()
      voice.flush()
    },
    /** The player's jetpack this frame (#2451), or null while it is out. */
    jet(flight: Parameters<NonNullable<typeof voice.ai>['jet']>[0]) {
      if (simPaused && flight) return
      voice.ai?.jet(flight)
    },
    /** Updates the driven vehicle's continuous engine/motor, tire screech, and road roll beds (null silences them). */
    drive(v: { rpm: number; load: number; tone: number; slip: number; roll: number; rough: number; boost?: number; kind?: VehiclePowertrain; car?: string } | null) {
      if (simPaused && v) return
      // The car's own simulated engine, by its name (only combustion cars have one).
      voice.ai?.engineCar(v && (v.kind ?? 'combustion') === 'combustion' ? v.car ?? '' : null)
      if (v?.kind) voice.set(SET.engineKind, POWERTRAIN_CODE[v.kind] ?? 0)
      else if (!v) voice.set(SET.engineKind, 0)
      voice.set(SET.engineRpm, v ? v.rpm : 0)
      voice.set(SET.engineLoad, v ? v.load : 0)
      voice.set(SET.engineTone, v ? v.tone : 0)
      voice.set(SET.tireSlip, v ? v.slip : 0)
      voice.set(SET.roadRoll, v ? v.roll : 0)
      voice.set(SET.roadRough, v ? v.rough : 0)
      voice.set(SET.turboBoost, v?.boost ?? 0)
    },
    /** Plays a one-shot vehicle foley sound routed by powertrain (combustion vs electric car vs electric scooter). */
    carEvent(kind: 'door' | 'start' | 'shift' | 'pop' | 'thump' | 'exit' | 'handbrake' | 'stop' | 'window' | 'seatbelt' | 'trunk' | 'wiper', force = 0.75, powertrain: VehiclePowertrain = 'combustion') {
      const f = Math.min(1, Math.max(0.15, force)) * (0.92 + 0.16 * Math.random())
      const sz = 0.94 + 0.12 * Math.random()
      let patch: Patch | null = null
      if (powertrain === 'scooter') {
        if (kind === 'start') patch = WORLD.scooterUnlock
        else if (kind === 'exit') patch = WORLD.scooterLock
        else if (kind === 'pop') patch = WORLD.scooterBoost
        else if (kind === 'thump') patch = WORLD.scooterThump
        // Electric scooters have no car door, cabin glass, seat belt, trunk, wiper or gearbox shift.
      } else if (powertrain === 'electric') {
        if (kind === 'door' || kind === 'exit') patch = WORLD.evDoor
        else if (kind === 'start') patch = WORLD.evStart
        else if (kind === 'pop') patch = WORLD.evBoost
        else if (kind === 'thump') patch = WORLD.carThump
        else if (kind === 'handbrake') patch = WORLD.carHandbrake
        else if (kind === 'window') patch = WORLD.carWindow
        else if (kind === 'seatbelt') patch = WORLD.carSeatbelt
        else if (kind === 'trunk') patch = WORLD.carTrunk
        else if (kind === 'wiper') patch = WORLD.carWiper
        // Electric cars use direct-drive reduction gears — no combustion engine stop or shift burble.
      } else {
        const map = {
          door: WORLD.carDoor, exit: WORLD.carDoor, start: WORLD.carStart, stop: WORLD.carStop,
          handbrake: WORLD.carHandbrake, window: WORLD.carWindow, seatbelt: WORLD.carSeatbelt,
          trunk: WORLD.carTrunk, wiper: WORLD.carWiper, shift: WORLD.carShift, pop: WORLD.carPop, thump: WORLD.carThump,
        } as const
        patch = map[kind]
      }
      if (!patch) return
      // A car whose engine is simulated live changes gear and pops in its own exhaust (#2503).
      if (powertrain === 'combustion' && (kind === 'shift' || kind === 'pop') && voice.ai?.engineEvent(kind)) return
      voice.play(patch, { force: f, size: sz, gain: kind === 'wiper' ? 0.55 : 0.75, room: 0.12, bus: probeVehicle && kind === 'pop' ? BUS.vehicle : BUS.impact })
      if (kind === 'thump' && force > 0.55) radio.duck(force * 0.45, 0.2)
    },
    /** Plays a damped vehicle impact/crash at a world position (chassis thud, sheet-metal crunch at speed, glass shatter when severe). */
    carCrash(at: readonly [number, number, number], force: number, speed: number) {
      const f = Math.min(1, Math.max(0.12, force)) * (0.92 + 0.16 * Math.random())
      voice.play(WORLD.carBump, { at, force: Math.min(1, f * 0.95), size: 0.95 + 0.35 * f, reach: 16, travels: false, bus: BUS.impact })
      if (speed >= 36 || f >= 0.42) {
        const crunch = Math.min(1, Math.max(f * 0.75, (speed - 28) / 85))
        voice.play(WORLD.carCrunch, { at, force: crunch, size: 0.9 + 0.3 * f, reach: 18, travels: false, bus: BUS.impact })
      }
      if (speed > 60) voice.play(BREAK.glass, { at, force: Math.min(0.85, (speed - 55) / 90), size: 0.95, reach: 16, travels: false, bus: BUS.impact })
      if (speed > 32 || f > 0.45) radio.duck(f, 0.28)
    },
    /** Plays a spatialized pressurized air-escape hiss when a vehicle tire is punctured (#2168). */
    tireDeflate(at: readonly [number, number, number], force = 0.85) {
      if (simPaused) return false
      const f = Math.min(1, Math.max(0.18, Number.isFinite(force) ? force : 0.85)) * (0.94 + 0.12 * Math.random())
      return voice.play(WORLD.tireDeflate, { at, force: f, size: 0.96 + 0.08 * Math.random(), reach: 14, travels: false, bus: BUS.impact })
    },
    /** Plays cooldown-throttled bare-rim metallic scrape SFX while a vehicle rolls on a shredded rim (#2168). */
    rimScrape(id: number, at: readonly [number, number, number], intensity: number, pitch = 1) {
      if (simPaused || !Number.isFinite(intensity) || intensity <= 0.05) return false
      const now = audioNow()
      if (now < (rimScrapeDue.get(id) ?? 0)) return false
      rimScrapeDue.set(id, now + 0.22 + 0.06 * Math.random())
      if (rimScrapeDue.size > 64) rimScrapeDue.clear()
      const f = Math.min(1, Math.max(0.12, intensity)) * (0.92 + 0.16 * Math.random())
      const pMul = Math.min(1.6, Math.max(0.65, Number.isFinite(pitch) ? pitch : 1))
      return voice.play(WORLD.rimScrape, {
        at,
        force: 0.85 * f,
        pitch: WORLD.rimScrape.pitch * pMul,
        dur: 0.28,
        size: 1.15 - 0.25 * f + 0.1 * Math.random(),
        reach: 14,
        travels: false,
        bus: BUS.impact,
      })
    },
    /** Holds or releases a car horn, or rings a metallic handlebar bell on an electric scooter. */
    horn(on: boolean, powertrain: VehiclePowertrain = 'combustion') {
      radio.setHorn(on)
      if (powertrain === 'scooter') {
        if (on) voice.play(WORLD.scooterBell, { force: 0.85, size: 0.97 + 0.06 * Math.random(), gain: 0.82, room: 0.18, bus: BUS.impact })
        return
      }
      if (on && !hornIds.length) {
        // The recorded horn is already two-toned: one voice. The synth pair covers until it has loaded.
        const recorded = voice.holdSample?.(WORLD.carHorn, HORN_SAMPLE)
        if (recorded) hornIds.push(recorded)
        else for (const t of HORN_TONES) {
          const id = voice.hold(WORLD.carHorn, { ...t, room: 0.2, bus: BUS.impact })
          if (id) hornIds.push(id)
        }
      } else if (!on && hornIds.length) {
        for (const id of hornIds) voice.release(id)
        hornIds = []
      }
    },
    /** Plays a spatialized short blast (or double-honk when annoyed) of the player car's horn. */
    trafficHorn(at: readonly [number, number, number], annoyed = false) {
      const dur = annoyed ? 0.15 : 0.22
      if (voice.ai?.hasSample('world_car_horn')) {
        const how = { ...HORN_SAMPLE, at, reach: 18, travels: false, room: 0.2, bus: BUS.ambient }
        voice.play(WORLD.carHorn, { ...how, dur })
        if (annoyed) voice.play(WORLD.carHorn, { ...how, dur: 0.18, after: 0.21 })
        return
      }
      for (const t of HORN_TONES) {
        voice.play(WORLD.carHorn, { ...t, at, dur, reach: 18, travels: false, room: 0.2, bus: BUS.ambient, synth: true })
        if (annoyed) voice.play(WORLD.carHorn, { ...t, at, dur: 0.18, after: 0.21, reach: 18, travels: false, room: 0.2, bus: BUS.ambient, synth: true })
      }
    },
    /** Plays a spatialized lifelike autonomous robotaxi (Waymo/PayMo) exterior or stuck-in-traffic cue. */
    robotaxiEvent(kind: RobotaxiAudioKind, at: readonly [number, number, number]) {
      const cfg: Record<RobotaxiAudioKind, { patch: Patch; force: number; reach: number }> = {
        stuck: { patch: WORLD.waymoStuckChime, force: 0.82, reach: 18 },
        hazard: { patch: WORLD.waymoHazardTick, force: 0.56, reach: 12 },
        lidar: { patch: WORLD.waymoLidarScan, force: 0.62, reach: 13 },
        brake: { patch: WORLD.waymoBrakeSigh, force: 0.68, reach: 14 },
        support: { patch: WORLD.waymoSupportBeep, force: 0.78, reach: 18 },
        reverse: { patch: WORLD.waymoReverse, force: 0.76, reach: 17 },
        yield: { patch: WORLD.waymoYield, force: 0.72, reach: 16 },
      }
      const c = cfg[kind]
      voice.play(c.patch, { at, force: c.force * (0.94 + 0.12 * Math.random()), size: 0.96 + 0.08 * Math.random(), reach: c.reach, travels: false, room: 0.18, bus: BUS.ambient })
    },
    /** What a street lamp or a pole does as it goes down (#1450): its wires arc, and its glass breaks. Clips only. */
    crackle(at: readonly [number, number, number], size: number, kind: 'arc' | 'glass') {
      const how: Play = { at, travels: false, sampleOnly: true, size: 0.9 + 0.2 * Math.random() }
      if (kind === 'glass') voice.play(BREAK.glass, { ...how, force: 0.55 * size, reach: 12 })
      else if (size > 0.45) voice.play(COMBAT_PATCHES.saberClash, { ...how, force: Math.min(1, 0.35 + 0.6 * size), reach: 20 })
      else voice.play(COMBAT_PATCHES.parrySparks, { ...how, force: 0.25 + size, reach: 12 })
    },
    /** Updates the continuous spatialized emergency siren (`player` > closer of `police` / `street`; null clears that source). */
    policeSiren(incoming: { at: readonly [number, number, number]; intensity: number; yelp: boolean } | null, source: 'player' | 'police' | 'street' = 'police') {
      sirenSlots[source] = incoming && incoming.intensity > 0.02 ? incoming : null
      let info: SirenInfo | null = sirenSlots.player
      if (!info) {
        const p = sirenSlots.police, s = sirenSlots.street
        if (p && s) {
          const dp = Math.hypot(p.at[0] - eye[0], p.at[1] - eye[1], p.at[2] - eye[2])
          const ds = Math.hypot(s.at[0] - eye[0], s.at[1] - eye[1], s.at[2] - eye[2])
          info = dp <= ds ? p : s
        } else {
          info = p ?? s
        }
      }
      if (simPaused || !info || info.intensity <= 0.02) {
        voice.set(SET.policeSiren, 0)
        if (sirenId) { voice.release(sirenId); sirenId = 0 }
        return
      }
      const bed = info.yelp ? 'police_yelp' : 'police_wail'
      const h = voice.hear(info.at, 26, 'siren')
      const bedLevel = Math.min(1, h.gain * (0.28 + info.intensity * 0.72))
      voice.set(SET.policeSirenYelp, info.yelp ? 1 : 0)
      voice.set(SET.policeSirenPan, h.pan)
      voice.set(SET.policeSiren, bedLevel < 0.01 ? 0 : bedLevel)
      if (voice.ai?.hasBed(bed)) {
        if (sirenId) { voice.release(sirenId); sirenId = 0 }
        return
      }
      const dtS = Math.min(0.1, Math.max(0, clock - sirenLastClock))
      sirenLastClock = clock
      // Wail: ~0.32 Hz slow sweep (620..1240 Hz); Yelp: ~1.55 Hz urgent sweep (680..1460 Hz).
      const rate = info.yelp ? 1.55 : 0.32
      sirenPhase = (sirenPhase + dtS * rate) % 1
      const tri = sirenPhase < 0.5 ? sirenPhase * 2 : 2 - sirenPhase * 2
      const hz = info.yelp ? 680 + tri * 780 : 620 + tri * 620
      const level = Math.min(0.75, 0.18 + info.intensity * 0.57)
      if (!sirenId) {
        sirenId = voice.hold(WORLD.policeSiren, { at: info.at, pitch: hz, force: 0.65, reach: 26, travels: false, room: 0.22, bus: BUS.ambient })
      } else {
        voice.place(sirenId, info.at, 26, level)
        voice.glide(sirenId, hz)
      }
    },
    /** Updates the spatialized exterior AVAS hum for the nearest moving/maneuvering Waymo robotaxi in street traffic. */
    waymoNear(info: { at: readonly [number, number, number]; speed: number; stuck: boolean } | null) {
      if (simPaused || !info) {
        voice.set(SET.waymoAvas, 0)
        return
      }
      const h = voice.hear(info.at, 12, 'robotaxi')
      // Audible when gliding at low-to-moderate city speed or hovering/stuttering while stuck.
      const motion = info.stuck ? 0.52 : Math.min(1, 0.28 + info.speed / 55) * Math.max(0.25, 1 - Math.max(0, info.speed - 95) / 140)
      const level = Math.min(1, h.gain * motion * 1.35)
      voice.set(SET.waymoAvas, level < 0.01 ? 0 : level)
      voice.set(SET.waymoAvasPan, h.pan)
    },
    /** How far the music is leant on now, eased (-1 to 1). */
    get lean() { return leaning },
    /** The sounds that follow someone now, for checks: which is on whom, whether it sounds, its pitch as it is. */
    get following() { return [...following].map(([key, f]) => ({ key, on: f.on, sounding: f.held ? f.ids.length > 0 : f.gain >= 0.004, hz: f.hzNow, gain: f.gain })) },
    /** Someone said something (text, where): given a voice one of two ways, if the page asked for one (`?voices=babble` or `speech`). A direction being tried. */
    spoke(said: { name: string; text: string; at?: readonly [number, number, number] }, way: string | null) { if (way === 'babble' || way === 'speech') count.spoken += speak(voice, way as Way, said) },
    get things() { return things },
    /** Which place's music is wanted now. */
    get place() { return place },
    /** Latest probed voxel room acoustics signature, or null when no probe is attached. */
    get room() { return roomState },
    /** Forces an immediate acoustic room re-probe on the next frame (e.g. after carving a wall). */
    markAcousticsDirty() { roomDirty = true },
    /** A tool was used and this is what it met (what the page's tools return): the stuff struck answers. */
    used(tool: string, hit: { at: readonly [number, number, number]; material: number } | null | undefined) {
      if (tool === 'Cannon') { combat.cannonFire({ force: 0.9, reach: 20 }); return }
      if (!hit) return
      const own = things?.hit(hit.at), ownBreak = things?.breaks(hit.at)
      const name = MATERIALS[hit.material] ?? 'brick', vary = { size: 0.9 + 0.2 * Math.random(), force: 0.75 + 0.2 * Math.random() }
      if (tool === 'Hammer') { voice.play(own ?? HIT[name] ?? HIT.brick, { at: hit.at, ...vary, reach: 5, travels: false }); voice.play(ownBreak ?? BREAK[name] ?? BREAK.brick, { at: hit.at, force: 0.55, size: vary.size, reach: 6, travels: false }) }
      else if (tool === 'Charge' || tool === 'Big charge') voice.play(ownBreak ?? BREAK[name] ?? BREAK.brick, { at: hit.at, force: 0.9, size: tool === 'Charge' ? 2 : 3.5, reach: tool === 'Charge' ? 20 : 45 })
      else if (tool === 'Torch') voice.play(WORLD.catch, { at: hit.at, force: 0.7, reach: 4 })
      // The Cleave's own sounds are in the head (`cleave`): what it met answers here, as the cutter it replaces did.
      else if (tool === 'Cleave' || tool === 'Cutter') voice.play(WORLD.cut, { at: hit.at, force: 0.8, dur: 0.6, reach: 8 })
      else if (tool === 'Brick') voice.play(WORLD.place, { at: hit.at, force: 0.6, reach: 4 })
    },
    /** What the solver said, as it happens (never what a shared world kept from before): bodies loose, moving, struck, at rest; glass gone to dust; something gone up. */
    told(told: Told, moving: ReadonlyMap<number, Body>) {
      const now = performance.now() / 1000
      count.tellings++; count.moved += told.moves.length
      for (const b of told.bursts) blast(b.at, b.radius)
      if (told.edits.length > 0 || told.bursts.length > 0) roomDirty = true
      const breaks = scene.breaksHeard?.() === true
      // (Pushed level: what gives under someone who lands on it is no wall they ran through.)
      const through = breaks ? told.struck.filter((s) => (s.flags & 13) === 13 && s.b === 0 && Math.hypot(s.way[0], s.way[2]) > 0.5) : []
      let glassPlayed = 0, leavesPlayed = 0, panePlayed = false
      for (const d of told.dust) {
        if ((d.kind & 15) === 11 && d.amount >= 1 && glassPlayed < 3 && !(breaks && paneNear(paneBroke, d.at, now))) {
          // The panes of a front someone runs through are one crash with its frame, told as many rows: heard once, and not over the heaviest wall.
          const front = through.some((s) => within(s.at, d.at, PANE_NEAR))
          if (front && panePlayed) continue
          if (front) panePlayed = true
          glassPlayed++
          if (breaks) paneKept(paneDust, d.at, now)
          voice.play(BREAK.glass, { at: d.at, force: Math.min(front ? PANE_MOST : 1, 0.42 + d.amount / 40), reach: 8 })
        }
        // Something going through leaves (#1447): the solver tells it a few times a second, more for more of it in them.
        else if ((d.kind & 15) === 13 && leavesPlayed < 2) {
          leavesPlayed++
          voice.play(HIT.leaves, { at: d.at, force: Math.min(0.9, 0.3 + d.amount / 16), size: 0.85 + 0.3 * Math.random(), reach: 7, travels: false })
        }
      }
      // Real impacts reported by the core for living things (people bumping into cars/walls, or cars hitting walls, kerbs, props, or each other).
      for (const l of told.live) living.set(l.id, now)
      for (const s of told.struck) {
        if ((s.flags & 3) === 0) continue
        const isPerson = (s.flags & 24) !== 0 || !!(scene.person?.(s.a) || (s.b !== 0 && scene.person?.(s.b)))
        const bumped = through.includes(s) && brokeThrough(s, now)
        const felt = !isPerson && scene.crashFelt?.() !== false, hard = felt ? heardOf(s) : s.speed
        if (hard < (isPerson ? 22 : 16)) continue
        const pair = Math.min(s.a, s.b) * 0x4000000 + Math.max(s.a, s.b)
        const last = felt ? pairQuiet.get(pair) : struckQuiet.get(s.a)
        if (last && now < last.until && (!felt || hard < 1.5 * last.hard)) continue
        const quiet = { until: now + (isPerson ? 0.22 : 0.14), hard }
        if (felt) pairQuiet.set(pair, quiet)
        else {
          struckQuiet.set(s.a, quiet)
          if (s.b !== 0) struckQuiet.set(s.b, quiet)
        }
        if (isPerson) {
          // A person bumping into a car or wall gets a soft, muted body thud — never a ringing steel bell.
          const pf = Math.min(0.65, ((s.speed - 18) / 70) ** 0.85) * (0.9 + 0.2 * Math.random())
          voice.play(WORLD.bodyBump, { at: s.at, force: pf, size: 0.92 + 0.16 * Math.random(), reach: 8, travels: false })
          if (s.speed > 45 && !bumped) voice.play(WORLD.carBump, { at: s.at, force: Math.min(0.55, (s.speed - 40) / 90), size: 0.95, reach: 12, travels: false })
          count.blows++
          continue
        }
        // (What a car loses goes on to 270 cells a second and more, where the speed two closed at was all one from 120.)
        const f = Math.min(1, felt ? ((hard - 10) / 230) ** 0.6 : ((hard - 10) / 110) ** 0.85) * (0.9 + 0.2 * Math.random())
        const mat = stuff(s.kindB)
        // Damped chassis/bumper thud + sheet-metal crunch at speed; never ring HIT.steel/BREAK.steel like a church bell.
        voice.play(WORLD.carBump, { at: s.at, force: Math.min(1, f * 0.95), size: 0.95 + 0.35 * f, reach: 16, travels: false })
        if (hard >= 36) voice.play(WORLD.carCrunch, { at: s.at, force: Math.min(1, felt ? ((hard - 28) / 200) ** 0.7 : ((hard - 28) / 85) ** 0.9), size: 0.9 + 0.3 * f, reach: 18, travels: false })
        if (mat !== 'steel' && mat !== 'glass' && mat !== 'lamp') {
          voice.play(HIT[mat] ?? HIT.concrete, { at: s.at, force: f * 0.6, size: 1.0 + 0.3 * f, reach: 14, travels: false })
        }
        if ((s.flags & 4) !== 0) {
          const broken = mat === 'steel' ? WORLD.carCrunch : (BREAK[mat] ?? BREAK.brick)
          voice.play(broken, { at: s.at, force: Math.min(1, f * 0.9), size: 1.25, reach: 18, travels: false })
        }
        if (hard > 60) voice.play(BREAK.glass, { at: s.at, force: Math.min(0.8, (hard - 55) / (felt ? 180 : 90)), size: 0.9, reach: 14, travels: false })
        if (hard > 32) radio.duck(f, 0.28)
        count.blows++
      }
      if (struckQuiet.size > 256) struckQuiet.clear()
      if (pairQuiet.size > 256) pairQuiet.clear()
      if (scene.crashFelt?.() !== false) for (const r of told.scrapes ?? []) {
        const force = scrapeForce(r.slid, r.drag)
        if (force < 0.08 || now < (scrapeDue.get(r.id) ?? 0)) continue
        scrapeDue.set(r.id, now + 0.26 + 0.08 * Math.random())
        voice.play(WORLD.carScrape, { at: r.at, force: 0.8 * force, size: 1.7 - 0.4 * Math.min(1, r.slid / 300) + 0.15 * Math.random(), reach: 12, travels: false })
      }
      if (scrapeDue.size > 64) scrapeDue.clear()
      const blows: { at: [number, number, number]; hard: number; cells: number; kind: number }[] = []
      for (const m of told.moves) {
        if (now - (living.get(m.id) ?? -Infinity) < 2) { seen.delete(m.id); continue }
        const was = seen.get(m.id)
        if (!was) { seen.set(m.id, { x: m.pos[0], y: m.pos[1], z: m.pos[2], vx: 0, vy: 0, vz: 0, t: now, quiet: now + 0.15 }); continue }
        const dt = now - was.t
        if (dt < 0.004) continue
        const vx = (m.pos[0] - was.x) / dt, vy = (m.pos[1] - was.y) / dt, vz = (m.pos[2] - was.z) / dt
        // What its speed changed by, beyond what falling alone would have done.
        const change = Math.hypot(vx - was.vx, vy - (was.vy - G * dt), vz - was.vz), fast = Math.hypot(was.vx, was.vy, was.vz)
        if (change > BLOW && fast > BLOW && now > was.quiet) {
          const body = moving.get(m.id)
          if (body) blows.push({ at: m.pos, hard: Math.min(change, fast), cells: body.born.cells, kind: body.born.faces[1] >> 16 })
          was.quiet = now + 0.12
        }
        was.x = m.pos[0]; was.y = m.pos[1]; was.z = m.pos[2]; was.vx = vx; was.vy = vy; was.vz = vz; was.t = now
      }
      for (const g of told.gone) seen.delete(g.id)
      for (const id of told.broke) seen.delete(id)
      if (seen.size > 4096) seen.clear()
      if (living.size > 256) for (const [id, at] of living) if (now - at > 2) living.delete(id)
      // The heaviest blows are heard as themselves; the rest are the grinding of the heap.
      blows.sort((a, b) => b.hard * b.cells - a.hard * a.cells)
      for (let i = 0; i < blows.length; i++) {
        const b = blows[i], force = Math.min(1, (b.hard / 160) ** 0.8) * (0.9 + 0.2 * Math.random())
        if (i < BLOWS) count.blows++; else count.folded++
        if (i < BLOWS) voice.play(HIT[stuff(b.kind)] ?? HIT.brick, { at: b.at, force, size: sized(b.cells) * (0.9 + 0.2 * Math.random()), reach: 3 + Math.cbrt(b.cells) / 2, travels: false })
        else loose += force
      }
      if (blows.length > BLOWS) grindPan = voice.hear(blows[BLOWS].at).pan
    },
    /** Once a frame: where the ears are, and the beds brought to what is so there. */
    frame(at: readonly [number, number, number], facing: number, dt: number) {
      eye[0] = at[0]; eye[1] = at[1]; eye[2] = at[2]; yaw = facing
      if (!things && scene.seam) try { const s = scene.seam(); things = played(voice, s.things, s.hud, s.input); radio.attachHud(s.hud) } catch { /* the page has not made them yet */ }
      things?.frame(eye)
      clock += dt
      // The clips of what a runner breaks are not among those fetched at the start: fetched here, the first wall is heard too.
      if (!breaksWarm && voice.running && voice.ai?.hasCue('break_plaster') && scene.breaksHeard?.()) {
        breaksWarm = true
        voice.ai.warmup(['break_plaster', 'break_wood', 'break_glass', 'break_brick', 'break_concrete', 'break_rock', 'break_leaves', 'hit_wood', 'world_car_bump', 'world_car_crunch', 'world_boom'])
      }
      const waiting = scene.entered?.() === false
      if (waiting !== shut) { shut = waiting; if (shut) environment.quiet() }
      if (shut) {
        // No ambience, no weather, no city: only what the visitor chose to play. (The eye is kept, so that walking in
        // is not read as the speed of a jump from wherever it last was.)
        last[0] = eye[0]; last[1] = eye[1]; last[2] = eye[2]
        // What was over the ears goes too: left from a dive, it muffled the radio all through the first view.
        voice.set(SET.under, 0)
        voice.set(SET.muffle, 20000)
        voice.set(SET.cover, 0)
        radio.frame(eye, yaw, dt, 0, scene.kind)
        tellWorldBus()
        voice.listen(eye, yaw)
        return
      }
      const under = scene.under(), ground = scene.ground(Math.round(eye[0]), Math.round(eye[2])), high = Math.max(0, (eye[1] - Math.max(ground, 0)) / M)
      const speed = Math.hypot(eye[0] - last[0], eye[1] - last[1], eye[2] - last[2]) / M / Math.max(dt, 1e-3)
      const driving = scene.driving?.()
      const seal = probeVehicle && driving && !under ? scene.cabinSeal?.() ?? 0 : 0
      if (probeVehicle && voice.running && (driving || wasDriving)) {
        if (!driving) {
          vehPacket = probeVehicle(null, eye, yaw, 0, seal)
          vehSrc[0] = NaN; vehEye[0] = NaN; vehYaw = NaN; vehCarYaw = NaN; vehLooked = clock
        } else {
          const dxs = driving.at[0] - vehSrc[0], dys = driving.at[1] - vehSrc[1], dzs = driving.at[2] - vehSrc[2]
          const dxe = eye[0] - vehEye[0], dye = eye[1] - vehEye[1], dze = eye[2] - vehEye[2]
          const movedSq = dxs * dxs + dys * dys + dzs * dzs
          const eyeSq = dxe * dxe + dye * dye + dze * dze
          const sinceVeh = clock - vehLooked
          const moved = movedSq > 16 || eyeSq > 16 || Math.abs(yaw - vehYaw) > 0.12 || Math.abs(driving.yaw - vehCarYaw) > 0.12
          if (!vehPacket || !wasDriving || !Number.isFinite(movedSq) || (moved && sinceVeh >= 0.06) || sinceVeh >= 0.25) {
            vehLooked = clock
            vehSrc[0] = driving.at[0]; vehSrc[1] = driving.at[1]; vehSrc[2] = driving.at[2]
            vehEye[0] = eye[0]; vehEye[1] = eye[1]; vehEye[2] = eye[2]
            vehYaw = yaw; vehCarYaw = driving.yaw
            vehPacket = probeVehicle(driving.at, eye, yaw, driving.yaw, seal)
          } else {
            vehPacket[0] = seal
          }
        }
        voice.vehicleAcoustics?.(vehPacket, dt)
        wasDriving = !!driving
      }
      const cabin = probeVehicle ? seal > 0 : !under && !!scene.inside?.()
      voice.set(SET.under, under ? 1 : 0)
      voice.set(SET.muffle, under ? 650 : cabin ? 20000 - 16600 * (probeVehicle ? seal : 1) : 20000)
      voice.set(SET.cover, under ? 1 : cabin ? 0.45 * (probeVehicle ? seal : 1) : 0)
      if ((scene.acoustics ?? null) !== voiceProbe) { voiceProbe = scene.acoustics ?? null; voice.setAcoustics?.(voiceProbe) }
      if (scene.acoustics) {
        const dxr = eye[0] - roomEye[0], dyr = eye[1] - roomEye[1], dzr = eye[2] - roomEye[2]
        const movedSq = dxr * dxr + dyr * dyr + dzr * dzr
        const yawDiff = Math.abs(yaw - roomYaw)
        const sinceRoom = clock - roomLooked
        const moved = movedSq > 36 || yawDiff > 0.35
        if (!roomState || !Number.isFinite(movedSq)) {
          roomLooked = clock; roomDirty = false
          roomEye[0] = eye[0]; roomEye[1] = eye[1]; roomEye[2] = eye[2]; roomYaw = yaw
          roomState = scene.acoustics.probeRoom(eye, yaw)
          applyRoomAcoustics(voice.set, roomState, { under, cabin })
        } else if (roomLook) {
          const seen = roomLook()
          if (seen) { roomLook = null; roomState = seen; applyRoomAcoustics(voice.set, seen, { under, cabin }) }
        } else if (roomDirty || (moved && sinceRoom >= 0.2) || sinceRoom >= 0.5) {
          roomLooked = clock; roomDirty = false
          roomEye[0] = eye[0]; roomEye[1] = eye[1]; roomEye[2] = eye[2]; roomYaw = yaw
          if (scene.acoustics.lookRoom) roomLook = scene.acoustics.lookRoom(eye, yaw)
          else { roomState = scene.acoustics.probeRoom(eye, yaw); applyRoomAcoustics(voice.set, roomState, { under, cabin }) }
        }
      }
      // The racing mix: fast and in a tunnel are read from what is so here (the speed of the driven car, and the room the
      // ears are in, which `acoustics.rs` measured above); a near miss, the Zone and a pursuit breaker come as events.
      const mx = voice.mixer
      if (mx) {
        if (scene.driving) mx.set('highSpeed', fast(mx.racing.highSpeed, driving ? driving.kmh : 0))
        if (scene.acoustics) mx.set('inTunnel', tunnel(mx.racing.inTunnel, driving && !under ? roomState : null))
      }
      voice.set(SET.rain, scene.rain())
      // Wind: a little always, more the higher the ears are over the land and the faster they go through the air.
      voice.set(SET.wind, Math.min(1, 0.06 + high / 400 + speed / 90 + 0.2 * scene.rain()) * (cabin ? 0.6 : 1))
      // Fire: the nearer and the more of it, the louder; it comes from where most of it is.
      const flames = scene.flames()
      let fire = 0, fx = 0, fz = 0, near = Infinity
      for (let i = 0; i < flames.length; i += 3) {
        const dx = flames[i] - eye[0], dy = flames[i + 1] - eye[1], dz = flames[i + 2] - eye[2], d = Math.hypot(dx, dy, dz) / M, w = 1 / (1 + (d / 6) ** 2)
        fire += w; fx += dx * w; fz += dz * w; near = Math.min(near, d)
      }
      const where = fire > 0 ? voice.hear([eye[0] + fx / fire, eye[1], eye[2] + fz / fire], 4, 'fire') : null
      voice.set(SET.fire, Math.min(1, Math.sqrt(fire / 12)))
      if (where) { voice.set(SET.firePan, where.pan); voice.set(SET.fireLp, 600 + 19400 * Math.exp(-near / 60)) }
      // The sea: looked for a few times a second, eight ways round and three distances out.
      if (clock - looked > 0.4) {
        looked = clock
        let level = 0, sx = 0, sz = 0
        if (high < 300) for (let fi = 0; fi < SEA_DIST.length; fi++) {
          const far = SEA_DIST[fi], farM = far * M
          for (let a = 0; a < 8; a++) {
            const dx = SEA_DX[a], dz = SEA_DZ[a]
            if (scene.ground(Math.round(eye[0] + dx * farM), Math.round(eye[2] + dz * farM)) >= -1) continue
            const w = 1 / (1 + far / 25)
            level += w; sx += dx * w; sz += dz * w
          }
        }
        const pan = level ? voice.hear([eye[0] + (sx / level) * 300, eye[1], eye[2] + (sz / level) * 300]).pan * Math.min(1, Math.hypot(sx, sz) / level * 1.5) : 0
        shore.level = Math.min(1, level / 4) * Math.max(0, 1 - high / 300)
        shore.pan = pan
      }
      voice.set(SET.surf, under ? 0 : shore.level)
      voice.set(SET.surfPan, shore.pan)
      // The heap grinding: what blows were too many to play, dying away.
      if (pendingGrind.length) {
        const now = audioNow()
        let keep = 0
        for (let i = 0; i < pendingGrind.length; i++) {
          const p = pendingGrind[i]
          if (p.due <= now) { grind = Math.max(grind, p.level); grindPan = p.pan }
          else pendingGrind[keep++] = p
        }
        pendingGrind.length = keep
      }
      grind = Math.max(grind * Math.exp(-dt * 1.2), Math.min(0.5, loose / 10))
      loose *= Math.exp(-dt * 8)
      voice.set(SET.rumble, scene.bodies() > 0 || grind > 0.02 ? Math.min(0.55, grind + Math.min(0.15, scene.bodies() / 3000)) : 0)
      voice.set(SET.rumblePan, grindPan)
      environment.frame(eye, dt, under, cabin, speed, high)
      last[0] = eye[0]; last[1] = eye[1]; last[2] = eye[2]
      // The music follows the place. Danger first and at once; then making; then where the ears are.
      if (music) {
        threat = Math.max(threat * Math.exp(-dt / 7), Math.min(1, scene.bodies() / 150), fire > 6 ? 0.6 : 0)
        if (clock - snowLooked > 2) {
          snowLooked = clock
          // Snow is white sand lying high up (the core paints surf the same, at the sea's edge).
          const k = ground > 300 ? scene.kind(Math.round(eye[0]), ground, Math.round(eye[2])) : 0
          snow = (k & 15) === 4 && k >> 8 === 1
        }
        const hour = scene.hour(), sort = scene.paving(Math.round(eye[0]), Math.round(eye[2])) & 7
        place = threat > 0.4 ? 'danger' : scene.making() ? 'making' : under || high > 2500 ? 'sea' : snow ? 'snow' : hour < 5.5 || hour > 20.5 ? 'night' : shore.level > 0.3 || sort < 2 ? 'coast' : 'town'
        // A realm whose rule has said what its music is has that, whatever the place; one that has not keeps the place's.
        // A lean lies on top of either: more or less of the music in, and its pace up or down by as much as an eighth.
        leaning = Math.abs(lean - leaning) < 0.01 ? lean : leaning + (lean - leaning) * (1 - Math.exp(-dt / 2))
        const own = realm?.pace || resolve(realm ? realm.key : place).bpm, beats = leaning ? Math.round(Math.min(PACE[1], Math.max(PACE[0], own * (1 + 0.125 * leaning)))) : realm ? realm.pace : 0
        if (realm) { place = realm.key; music.want(realm.key, realm.now, beats); realm.now = false }
        else music.want(place, place === 'danger', beats)
        const drive = realm ? realm.drive : null
        music.drive = leaning ? Math.min(1, Math.max(0, (drive ?? 0.5) + 0.5 * leaning)) : drive
        music.steady = !!realm
        music.tick()
      }
      if (scene.driving) {
        const d = driving
        radio.setDriving(!!d, d ? { carId: d.carId, ambient: d.ambient } : undefined)
        if (d) radio.frame(d.at, d.yaw, dt, d.kmh, scene.kind, d.nearby)
        else radio.frame(eye, yaw, dt, 0, scene.kind)
      } else {
        radio.frame(eye, yaw, dt, speed * 3.6, scene.kind)
      }
      followed(eye, dt)
      worldBus(dt)
      voice.listen(eye, yaw)
    },
  }
}
