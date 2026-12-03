// The sounds of living in the world that were silent before the recorded packs (#648): feet by what is underfoot,
// jumps and landings, water, thunder, traffic going by someone on foot, the hands, doors, travel, fireworks, the
// city's bells, people answering, the interface, and the place's ambience beds. Each plays a patch from kinds.ts;
// a patch tagged with a recorded cue plays the recording when the pack has it (ai.ts), and the synthesiser otherwise.
//
// The page tells it what happened; it never asks the page to do anything. Everything that can repeat is held to a rate.
import { AMB, BUS, type Sound } from './sound.ts'
import { MATERIALS, UI, WORLD } from './kinds.ts'
import type { Patch } from './patch.ts'
import type { Scene } from './world.ts'
import type { FootEvent } from '../person.ts'

/** What is underfoot, as it is heard. */
export type Surface = 'hard' | 'soft' | 'loose' | 'grass' | 'sand' | 'snow' | 'wood' | 'metal' | 'leaves' | 'water' | 'mud'
export type UiCue = keyof typeof UI_RATE
export type PassKind = 'car' | 'truck' | 'moto' | 'tram'

const STEP: Record<Surface, Patch> = {
  hard: WORLD.step, soft: WORLD.stepSoft, loose: WORLD.stepLoose, grass: WORLD.stepGrass, sand: WORLD.stepSand, snow: WORLD.stepSnow,
  wood: WORLD.stepWood, metal: WORLD.stepMetal, leaves: WORLD.stepLeaves, water: WORLD.stepWater, mud: WORLD.stepMud,
}
const LAND: Record<Surface, Patch> = {
  hard: WORLD.land, soft: WORLD.landSoft, loose: WORLD.landSoft, grass: WORLD.landSoft, sand: WORLD.landSand, snow: WORLD.landSnow,
  wood: WORLD.landWood, metal: WORLD.landMetal, leaves: WORLD.landSoft, water: WORLD.landWater, mud: WORLD.landSoft,
}
const PASS: Record<PassKind, { patch: Patch; size: number; reach: number }> = {
  car: { patch: WORLD.passCar, size: 1, reach: 12 },
  truck: { patch: WORLD.passTruck, size: 1.2, reach: 16 },
  moto: { patch: WORLD.passMoto, size: 0.95, reach: 14 },
  tram: { patch: WORLD.passTram, size: 1.3, reach: 18 },
}
/** Least seconds between two of each interface sound, and how loud each is in the head. */
const UI_RATE = { click: 0.06, hover: 0.04, open: 0.12, close: 0.12, confirm: 0.2, deny: 0.2, notice: 2.5, equip: 0.15, holster: 0.15 } as const
const UI_GAIN: Record<UiCue, number> = { click: 0.5, hover: 0.35, open: 0.55, close: 0.5, confirm: 0.6, deny: 0.6, notice: 0.45, equip: 0.55, holster: 0.5 }

/** A share 0..1 from a ramp between two values. */
const ramp = (v: number, lo: number, hi: number) => Math.min(1, Math.max(0, (v - lo) / (hi - lo)))
const M = 10
/** Rings round the ears that the ground's top is looked at on, metres: how green and how built a place is. */
const LOOK_RINGS = [8, 22] as const

/** What the frame knows that this needs (world.ts works it out once). */
export interface LifeFrame { under: boolean; cabin: boolean; high: number; speed: number; shore: number; hour: number; dt: number }

export function life(voice: Sound, scene: Scene) {
  /** Context seconds, or a clock of our own before the context runs. */
  let clock = 0
  const now = () => (voice.context && voice.context.currentTime > 0 ? voice.context.currentTime : clock)
  const last = new Map<string, number>()
  /** Whether `key` may sound now at most once every `gap` seconds; marks it as sounded if so. */
  const may = (key: string, gap: number) => { const t = now(), was = last.get(key) ?? -1e9; if (t - was < gap) return false; last.set(key, t); return true }
  const vary = (k = 0.15) => 1 - k + 2 * k * Math.random()

  /** What is underfoot at a place on the ground (cells): the cell under the feet, and the one they stand in when it is water. */
  const surfaceAt = (at: readonly [number, number, number]): Surface => {
    const x = Math.floor(at[0]), y = Math.floor(at[1] + 0.5), z = Math.floor(at[2])
    if ((scene.kind(x, y, z) & 15) === 5) return 'water'
    let k = scene.kind(x, y - 1, z)
    if (!(k & 15)) k = scene.kind(x, y - 2, z)
    const wet = scene.rain() > 0.3
    const m: (typeof MATERIALS)[number] | undefined = MATERIALS[k & 15]
    switch (m) {
      case 'earth': return wet ? 'mud' : (scene.paving(x, z) & 7) === 1 ? 'loose' : 'soft'
      case 'rock': return (scene.paving(x, z) & 7) === 1 ? 'loose' : 'hard'
      case 'grass': return wet ? 'mud' : 'grass'
      case 'sand': return k >> 8 === 1 ? 'snow' : 'sand'
      case 'water': return 'water'
      case 'wood': return 'wood'
      case 'steel': case 'lamp': return 'metal'
      case 'leaves': return 'leaves'
      case 'air': case 'asphalt': case 'concrete': case 'brick': case 'plaster': case 'glass': case 'roofing': case undefined: return 'hard'
    }
  }

  // ── The feet ──
  let foot = 0, lastFoot = -1e9, lastUi = -1e9
  const voiceAt = (patch: Patch, force: number) => { if (may('voice', 1.5)) voice.play(patch, { force, size: vary(0.06), gain: 0.8, room: 0.08 }) }
  /** A footfall, a jump, a landing or a canopy (person.ts), heard in the head: one's own body is all round one. */
  const feet = (e: FootEvent) => {
    if (scene.riding?.() || scene.under()) return
    lastFoot = now()
    if (e.kind === 'step') {
      if (!may('step', 0.12)) return
      const s = surfaceAt(e.at)
      foot ^= 1
      voice.play(STEP[s], { force: Math.min(0.85, 0.3 + e.pace / 90) * vary(), size: vary(0.08), pan: foot ? 0.1 : -0.1, gain: 0.85 })
    } else if (e.kind === 'jump') {
      if (may('jump', 0.25)) voice.play(WORLD.jump, { force: 0.55 * vary(), size: vary(0.06), gain: 0.8 })
    } else if (e.kind === 'land') {
      if (!may('land', 0.2)) return
      const s = surfaceAt(e.at), force = Math.min(1, Math.max(0.2, 0.25 + (e.impact - 20) / 110))
      voice.play(LAND[s], { force: force * vary(0.08), size: 0.95 + 0.25 * force, gain: 0.9 })
      // (A hard landing is heard in the breath; a fall that would hurt, as a hurt. One a second and a half at most.)
      if (e.impact > 150) voiceAt(WORLD.voiceHurt, Math.min(1, 0.5 + (e.impact - 150) / 200))
      else if (e.impact > 85) voiceAt(WORLD.voiceLand, Math.min(0.9, 0.4 + (e.impact - 85) / 150))
    } else if (may('chute', 0.5)) voice.play(WORLD.chute, { force: 0.8, size: vary(0.06), gain: 0.85 })
  }

  // ── Water, weather, the hour ──
  let wasUnder = false, underSince = 0, swimIn = 0, thunderIn = 25 + 30 * Math.random(), lastHour = NaN
  const water = (f: LifeFrame) => {
    if (f.under !== wasUnder) {
      // (The surface a camera bobs through is crossed many times a second: one splash for each settled crossing.)
      if (clock - underSince > 0.5 && !scene.riding?.() && may('splash', 0.6)) voice.play(f.under ? WORLD.splashIn : WORLD.splashOut, { force: Math.min(1, 0.4 + f.speed / 10), size: vary(0.1), gain: 0.9 })
      wasUnder = f.under; underSince = clock
    }
    if (f.under && f.speed > 0.6 && (swimIn -= f.dt) <= 0) {
      swimIn = 0.9 + 0.4 * Math.random()
      voice.play(WORLD.swim, { force: Math.min(0.8, 0.35 + f.speed / 8) * vary(), size: vary(0.1), pan: Math.random() < 0.5 ? -0.15 : 0.15, gain: 0.8 })
    } else if (!f.under) swimIn = 0
  }
  /** Thunder in a storm: far off every 20 to 60 s, now and then near. Heard through walls as less of it. */
  const weather = (f: LifeFrame) => {
    const rain = scene.rain()
    if (rain < 0.7 || f.under) { thunderIn = Math.max(thunderIn, 8 + 12 * Math.random()); return }
    if ((thunderIn -= f.dt) > 0) return
    thunderIn = 20 + 40 * Math.random()
    const near = Math.random() < 0.15, a = Math.random() * Math.PI * 2, far = (near ? 40 + 40 * Math.random() : 150 + 150 * Math.random()) * M
    const at: [number, number, number] = [eye[0] + Math.sin(a) * far, eye[1] + (near ? 300 : 800), eye[2] - Math.cos(a) * far]
    const walled = scene.indoors?.() || f.cabin ? 0.4 : 1
    voice.play(near ? WORLD.thunderNear : WORLD.thunder, { at, force: (0.7 + 0.3 * rain) * walled * vary(0.1), size: (near ? 1.4 : 1.8) * vary(0.1), reach: near ? 200 : 400 })
  }
  /** A church bell far off at each whole hour from eight in the morning to nine at night, outdoors in town. */
  const bells = (f: LifeFrame, town: number) => {
    const h = f.hour, was = lastHour
    lastHour = h
    if (!Number.isFinite(was) || h - was <= 0 || h - was > 0.5) return
    const crossed = Math.floor(h)
    if (crossed === Math.floor(was) || crossed < 8 || crossed > 21) return
    if (f.under || f.high > 120 || scene.indoors?.() || town < 0.3 || !may('bells', 45)) return
    // (Somewhere to the north-east over the roofs, the same place every time.)
    voice.play(WORLD.bells, { at: [eye[0] + 3200, eye[1] + 600, eye[2] - 2600], force: 0.45, size: 1.6, reach: 120, travels: false })
  }

  // ── The place's beds ──
  const eye: [number, number, number] = [0, 0, 0]
  /** How built (paved, roofed) and how green the ground round the ears is, 0..1, looked at twice a second. */
  let town = 0, green = 0, built = 0, looked = -9
  const lookAround = () => {
    let paved = 0, grown = 0, n = 0
    for (const r of LOOK_RINGS) for (let a = 0; a < 8; a++) {
      const x = Math.round(eye[0] + Math.sin((a * Math.PI) / 4) * r * M), z = Math.round(eye[2] - Math.cos((a * Math.PI) / 4) * r * M)
      const g = scene.ground(x, z)
      if (g < -1) continue
      n++
      // (The land's own top where the page has it: asking `kind` would make a sector of the world for each look.)
      const m = MATERIALS[(scene.top ? scene.top(x, z) : scene.kind(x, g, z)) & 15]
      if (m === 'asphalt' || m === 'concrete' || m === 'brick' || m === 'plaster' || m === 'roofing') paved++
      else if (m === 'grass' || m === 'leaves') grown++
    }
    town = n ? ramp(paved / n, 0.1, 0.45) : 0
    green = n ? ramp(grown / n, 0.15, 0.6) : 0
  }
  const levels = { city: 0, night: 0, crickets: 0, park: 0, crowd: 0, traffic: 0, water: 0, indoor: 0 }
  const ambience = (f: LifeFrame) => {
    lookAround()
    const indoors = !!scene.indoors?.()
    const h = f.hour, nightK = h < 5 || h > 21.5 ? 1 : h < 6.5 ? 1 - ramp(h, 5, 6.5) : ramp(h, 19.5, 21.5)
    const rain = scene.rain(), alt = 1 - ramp(f.high, 40, 200), out = f.under ? 0 : (indoors ? 0.3 : 1) * alt
    const near = scene.around?.() ?? null, people = near?.people ?? 0, cars = near?.cars ?? 0
    built = Math.max(town, ramp(cars, 0, 3))
    let fall = 0
    for (const at of scene.falls?.() ?? []) {
      const d = Math.hypot(at[0] - eye[0], at[1] - eye[1], at[2] - eye[2]) / M
      fall = Math.max(fall, 1 / (1 + (d / 9) ** 2))
    }
    levels.city = (1 - nightK) * built * (1 - 0.5 * green) * (1 - 0.5 * f.shore) * out
    levels.night = nightK * Math.max(built, 0.35) * out
    levels.crickets = nightK * green * (1 - rain) * out
    levels.park = (1 - nightK) * green * (1 - 0.7 * rain) * out
    levels.crowd = ramp(people, 4, 18) * out
    levels.traffic = ramp(cars, 1, 7) * out
    levels.water = (fall < 0.02 ? 0 : fall) * (f.under ? 0 : indoors ? 0.3 : 1)
    levels.indoor = indoors && !f.under ? 1 : 0
    for (const [name, v] of Object.entries(levels) as [keyof typeof levels, number][]) voice.set(AMB[name], v < 0.01 ? 0 : Math.min(1, v))
  }

  return {
    feet,
    /** How built the place round the ears is (0..1): paved or roofed ground, or moving traffic near. For the music's place. */
    get town() { return built },
    /** Whether the feet were heard lately (the eye's own steps then keep quiet). */
    get walking() { return now() - lastFoot < 1.5 },
    /** A street vehicle going by someone on foot, at its nearest (cells), going so fast (km/h). */
    pass(kind: PassKind, at: readonly [number, number, number], kmh: number) {
      if (!scene.afoot?.() || scene.riding?.() || scene.under() || !may('pass', 0.8)) return
      const p = PASS[kind]
      voice.play(p.patch, { at, force: Math.min(1, Math.max(0.3, 0.35 + (kmh - 20) / 80)) * vary(0.08), size: p.size * vary(0.06), reach: p.reach, travels: false })
    },
    /** The hands (hands.ts): something taken up, thrown, set down. */
    hands(what: 'take' | 'toss' | 'put') {
      if (!may(`hands-${what}`, 0.2)) return
      voice.play(what === 'take' ? WORLD.pickup : what === 'toss' ? WORLD.toss : WORLD.put, { force: 0.6 * vary(), size: vary(0.08), gain: 0.75 })
    },
    /** In through a door, or out. */
    door(open: boolean) { if (may('door', 0.4)) voice.play(open ? WORLD.doorOpen : WORLD.doorClose, { force: 0.7 * vary(0.08), size: vary(0.06), gain: 0.8, room: 0.12 }) },
    /** The eye gone somewhere else at once (a trip on the map, a step to a realm). */
    teleport() { if (may('teleport', 1)) voice.play(WORLD.teleport, { bus: BUS.head, force: 0.7, gain: 0.6, room: 0.15 }) },
    /** A firework bursting (cells). */
    firework(at: readonly [number, number, number]) { if (may('firework', 0.15)) voice.play(WORLD.firework, { at, force: 0.9 * vary(0.08), size: 1.4 * vary(0.1), reach: 120 }) },
    /** Someone answering (social.ts), at their feet (cells): a laugh when it is one. */
    bark(at: readonly [number, number, number], laugh: boolean) {
      if (!may('bark', 0.6)) return
      voice.play(laugh ? WORLD.npcLaugh : WORLD.npcVoice, { at: [at[0], at[1] + 16, at[2]], force: 0.7 * vary(), size: 0.85 + 0.35 * Math.random(), reach: 6, travels: false })
    },
    /** The interface's own sounds, in the head, quiet and held to a rate. A press is not heard over what it did (a panel opening, a tool taken up). */
    ui(what: UiCue) {
      const t = now()
      if (what === 'click' && t - lastUi < 0.12) return
      if (!may(`ui-${what}`, UI_RATE[what])) return
      lastUi = t
      voice.play(UI[what], { bus: BUS.head, force: 0.7, size: vary(0.03), gain: UI_GAIN[what], room: 0.04 })
    },
    /** Once a frame from world.ts: water, weather and the hour; twice a second the beds. */
    frame(at: readonly [number, number, number], f: LifeFrame) {
      clock += f.dt
      eye[0] = at[0]; eye[1] = at[1]; eye[2] = at[2]
      water(f)
      weather(f)
      if (clock - looked >= 0.5) { looked = clock; ambience(f); bells(f, built) }
    },
  }
}
export type Life = ReturnType<typeof life>
