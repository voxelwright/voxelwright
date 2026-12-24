// Effects driven by contact and by where the listener is in the realm.
import { cueOf, tagCues } from './ai.ts'
import { IMPACT_PATCHES } from './combat.ts'
import { HIT, MATERIALS, WORLD } from './kinds.ts'
import { BUS, type Play, type Sound } from './sound.ts'
import type { Patch } from './patch.ts'
import type { Scene } from './world.ts'

/** Contact position in cells and body speed in cells per second. */
export type FootSound =
  | { kind: 'step'; at: readonly [number, number, number]; speed: number }
  | { kind: 'land'; at: readonly [number, number, number]; speed: number; /** It goes on in a roll. */ rolls?: boolean }
  /** Of a move over things (move-sounds.ts): a palm on an edge, a shoe that pushes off or treads on a wall, one scrape of a slide, cloth on the ground, a breath. */
  | { kind: 'grab' | 'scuff' | 'slide' | 'cloth' | 'effort'; at: readonly [number, number, number]; speed: number }

const extra = {
  stepGrass: { ...HIT.grass },
  stepWood: { ...WORLD.step, pitch: 155 },
  stepMetal: { ...WORLD.step, pitch: 260 },
  stepSand: { ...WORLD.stepLoose, pitch: 70 },
  stepSnow: { ...WORLD.stepLoose, pitch: 58 },
  stepLeaves: { ...HIT.leaves },
  stepMud: { ...WORLD.stepSoft, pitch: 55 },
  stepWater: { ...HIT.water },
  run: { ...WORLD.step },
  runSoft: { ...WORLD.stepSoft },
  runLoose: { ...WORLD.stepLoose },
  runGrass: { ...HIT.grass },
  runWood: { ...WORLD.step, pitch: 155 },
  runMetal: { ...WORLD.step, pitch: 260 },
  grab: { ...WORLD.stepSoft, pitch: 120 },
  scuff: { ...WORLD.stepLoose, pitch: 90 },
  slide: { ...WORLD.stepLoose, pitch: 60 },
  cloth: { ...WORLD.stepSoft, pitch: 80 },
  effort: { ...WORLD.bodyBump },
  land: { ...WORLD.bodyBump },
  landSoft: { ...HIT.earth },
  landGrass: { ...HIT.grass },
  landWood: { ...HIT.wood },
  landMetal: { ...HIT.steel, ring: 0.22 },
  landSand: { ...HIT.sand },
  landSnow: { ...HIT.sand, pitch: 70 },
  landWater: { ...HIT.water },
  splash: { ...HIT.water },
  landingVoice: { ...WORLD.bodyBump },
  npcLaugh: { ...WORLD.stepSoft },
  pass: { ...WORLD.stepLoose, pitch: 62, air: { from: 1100, to: 180, for: 0.65, gain: 0.7 } },
  passTram: { ...WORLD.stepLoose, pitch: 82, air: { from: 950, to: 160, for: 0.75, gain: 0.7 } },
  passTrain: { ...WORLD.stepLoose, pitch: 96, air: { from: 1300, to: 210, for: 0.85, gain: 0.75 } },
  passTruck: { ...WORLD.stepLoose, pitch: 48, air: { from: 700, to: 110, for: 0.75, gain: 0.75 } },
  dogBark: { ...WORLD.bodyBump, pitch: 240 },
  thunder: { ...WORLD.boom, pitch: 37 },
  alarm: { ...WORLD.bodyBump, pitch: 700 },
  phoneRing: { ...WORLD.bodyBump, pitch: 1400 },
  jetLight: { ...WORLD.boom, pitch: 60 },
  jetOff: { ...WORLD.stepLoose, pitch: 90 },
} satisfies Record<string, import('./patch.ts').Patch>
tagCues(extra, (key) => 'world_' + key.replace(/[A-Z]/g, (ch) => '_' + ch.toLowerCase()))
export const ENVIRONMENT_SFX = extra
/** How long one round of the alarm lasts (seconds): the next begins as it ends. */
export const ALARM_ROUND_S = 2.4

export type PassVehicleKind = 'car' | 'truck' | 'tram' | 'train'

const HARD = [WORLD.step, extra.land] as const
const SOFT = [WORLD.stepSoft, extra.landSoft] as const
const LOOSE = [WORLD.stepLoose, extra.landSoft] as const
const WATER = [extra.stepWater, extra.landWater] as const

/** Pick a surface from the contact column. World kinds store the base material in the low four bits. */
/** From this many cells a second a foot comes down as a run's does, ball first and harder: another recording, where there is one. */
const RUNS_FROM = 26
const RUNNING = new Map<Patch, Patch>([[WORLD.step, extra.run], [WORLD.stepSoft, extra.runSoft], [WORLD.stepLoose, extra.runLoose], [extra.stepGrass, extra.runGrass], [extra.stepWood, extra.runWood], [extra.stepMetal, extra.runMetal]])

function surface(scene: Scene, { at, kind }: FootSound) {
  const x = Math.floor(at[0]), y = Math.floor(at[1] + 0.4), z = Math.floor(at[2])
  const here = scene.kind(x, y, z)
  if (MATERIALS[here & 15] === 'water') return WATER
  // The landing ray can reach 2.4 cells below the drawn feet. Include a cell for rounding.
  const reach = kind === 'land' ? 4 : 2
  // A smoothed road may dip just inside the top asphalt cell.
  let k = MATERIALS[here & 15] === 'asphalt' ? here : 0, floor = y
  while (!k && y - floor < reach) k = scene.kind(x, --floor, z)
  switch (MATERIALS[k & 15]) {
    case 'asphalt': {
      const road = scene.roadStep?.(at[0], at[2], floor)
      return road === 1 ? [extra.stepMetal, extra.landMetal] as const : road === 2 ? WATER : HARD
    }
    case 'grass': return [extra.stepGrass, extra.landGrass] as const
    case 'wood': return [extra.stepWood, extra.landWood] as const
    case 'steel': case 'lamp': return [extra.stepMetal, extra.landMetal] as const
    case 'sand': return k >> 8 === 1 && y > 300
      ? [extra.stepSnow, extra.landSnow] as const
      : [extra.stepSand, extra.landSand] as const
    case 'water': return WATER
    case 'leaves': return [extra.stepLeaves, extra.landSoft] as const
    case 'earth': return scene.rain() > 0.4
      ? [extra.stepMud, extra.landSoft] as const
      : (scene.paving(x, z) & 7) === 1 ? LOOSE : SOFT
    case 'rock': return (scene.paving(x, z) & 7) === 1 ? LOOSE : HARD
    default: return HARD
  }
}

const unit = (n: number) => Math.min(1, Math.max(0, n))
const directions = [[1, 0], [0, 1], [-1, 0], [0, -1], [0.707, 0.707], [-0.707, 0.707], [-0.707, -0.707], [0.707, -0.707]] as const
/** Metres per second. Faster listener motion is treated as a relocation. */
const TELEPORT_SPEED = 110
const GRUNT_SPEED_CELLS_PER_SECOND = 85
const LANDING_GAIN_SPEED_CELLS_PER_SECOND = 170
const THUNDER_OFFSET_CELLS = 1100
const THUNDER_HEIGHT_CELLS = 350
const WATERFALL_RADIUS_CELLS = 280
const PIER_RADIUS_CELLS = 1600
/** Terrain sampling radii, in cells. */
const TERRAIN_PROBES = [80, 220] as const
/** Seconds between thunder sounds while the storm is active. */
const stormDelay = () => 25 + 35 * Math.random()
/** Seconds between distant neighborhood dog barks in calm weather. */
const barkDelay = () => 24 + 34 * Math.random()
// The daytime park bed is a recording of forest birds, and it was heard without end (#1271). It comes only where it is
// really green (not by a few street trees), never at full, and in short spells with long quiet between.
/** The share of green round the ears under which no bird sings. */
const BIRDS_FROM = 0.45
/** The most the birds' bed is played at, 0 to 1. */
export const BIRDS_MOST = 0.35
/** Seconds a spell of birdsong lasts, and the quiet after it. */
const birdSpell = () => 10 + 6 * Math.random()
const birdRest = () => 40 + 35 * Math.random()

export function environmentSound(voice: Sound, scene: Scene) {
  const play = (patch: Patch, how: Play) => voice.play(patch, { ...how, sampleOnly: true })
  // Environment deadlines use elapsed scene time in seconds.
  let clock = 0
  let nextLook = 0
  let nextPass = 0
  let nextLaugh = 0
  let nextBark = 0
  let side = -1
  let thunderIn = stormDelay()
  let barkIn = barkDelay()
  let singing = false
  let birdsTurn = 0
  let wet: boolean | undefined
  let waterTime = 0
  let lastSplash = -Infinity
  let lastBuilt = 0
  let lastGrown = 0
  const levels = { amb_city: 0, amb_city_night: 0, amb_park: 0, amb_night: 0, amb_water: 0, amb_crowd: 0, amb_playground: 0, amb_boat: 0 }

  return {
    /** Puts the surroundings' beds away (the world is not to be heard, `Scene.entered`). */
    quiet() {
      for (const name of Object.keys(levels) as (keyof typeof levels)[]) levels[name] = 0
      voice.ai?.setAmbience(levels)
      nextLook = 0
    },
    feet(event: FootSound) {
      if (scene.riding?.() || scene.under()) return
      // (Off the body's own middle: heard close, not placed in the world.)
      if (event.kind === 'grab') return void play(extra.grab, { force: Math.min(0.8, 0.5 + event.speed / 160), size: 0.92 + Math.random() * 0.16 })
      if (event.kind === 'scuff') return void play(extra.scuff, { force: 0.5 + 0.15 * Math.random(), size: 0.9 + Math.random() * 0.2 })
      if (event.kind === 'slide') return void play(extra.slide, { force: Math.min(0.75, 0.25 + event.speed / 130), size: 1 + Math.random() * 0.25 })
      if (event.kind === 'cloth') return void play(extra.cloth, { force: 0.6, size: 0.95 + Math.random() * 0.1 })
      if (event.kind === 'effort') return void (scene.voice?.() === 'man' && play(extra.effort, { force: 0.45, size: 0.97 + Math.random() * 0.06 }))
      const [walk, land] = surface(scene, event)
      if (event.kind === 'step') {
        side = -side
        // (Their own steps lie over the street and well under a gun: a run's were 13 dB over the one and 2 under the other, #2590.)
        const step = event.speed >= RUNS_FROM ? RUNNING.get(walk) ?? walk : walk
        const how: Play = { force: Math.min(0.42, 0.27 + event.speed / 480), pan: side * 0.1, size: 0.94 + Math.random() * 0.12 }
        // (One not loaded yet is asked for by being played.)
        if (!play(step, how) && step !== walk) play(walk, how)
      } else {
        play(land, { force: Math.min(0.62, 0.27 + event.speed / LANDING_GAIN_SPEED_CELLS_PER_SECOND) })
        const cue = cueOf(extra.landingVoice)
        if (event.speed > GRUNT_SPEED_CELLS_PER_SECOND && cue && voice.ai?.hasSample(cue)) play(extra.landingVoice, { force: 0.65 })
      }
    },
    /** The driven car goes into the Bay at `at` (cells), `strength` 0 to 1 (#2362). `frame` tells only a person's own dive. */
    carSplash(at: readonly [number, number, number], strength: number) {
      const how: Play = { at, force: 0.45 + 0.5 * unit(strength), size: 1.2 + 0.8 * unit(strength), reach: 30, travels: false }
      if (!play(extra.splash, how)) play(IMPACT_PATCHES.water, how)
    },
    /** The jetpack is lit, its boost comes in, or it goes out (#2451). Its steady sound is `voice.ai.jet`. */
    jet(event: 'lit' | 'boost' | 'out') {
      if (event === 'out') play(extra.jetOff, { force: 0.6 })
      else play(extra.jetLight, { force: event === 'lit' ? 0.75 : 0.62, size: event === 'lit' ? 1 : 0.8 })
    },
    /** Vehicle position in cells, speed in kilometres per hour, and vehicle class. */
    pass(at: readonly [number, number, number], kmh: number, kind: PassVehicleKind = 'car') {
      if (!scene.afoot?.() || scene.riding?.() || scene.under() || clock < nextPass) return
      nextPass = clock + 1.8
      const patch = kind === 'tram' ? extra.passTram : kind === 'train' ? extra.passTrain : kind === 'truck' ? extra.passTruck : extra.pass
      const base = kind === 'tram' ? 12 : 20
      const reach = kind === 'train' || kind === 'truck' ? 22 : kind === 'tram' ? 18 : 15
      play(patch, { at, force: 0.4 + 0.45 * unit((kmh - base) / 45), reach, travels: false, bus: BUS.ambient })
    },
    bark(at: readonly [number, number, number]) {
      const cue = cueOf(extra.dogBark)
      if (!cue || !voice.ai?.hasSample(cue) || clock < nextBark || scene.under()) return
      nextBark = clock + 4
      play(extra.dogBark, { at, force: 0.46 + 0.2 * Math.random(), reach: 14, travels: false, bus: BUS.ambient })
    },
    /** One round (`ALARM_ROUND_S`) of a building's alarm, at its place in cells. */
    alarm(at: readonly [number, number, number]) {
      play(extra.alarm, { at, force: 0.8, reach: 24, travels: false, bus: BUS.ambient })
    },
    /** The player's phone rings, once through. Says whether it is heard: its clip may not be in yet. */
    ring: () => play(extra.phoneRing, { force: 0.7, bus: BUS.head }),
    laugh(at: readonly [number, number, number]) {
      const cue = cueOf(extra.npcLaugh)
      if (!cue || !voice.ai?.hasSample(cue) || clock < nextLaugh) return
      nextLaugh = clock + 1
      play(extra.npcLaugh, { at, force: 0.52, reach: 7, travels: false, bus: BUS.ambient })
    },
    /** Eye in cells, delta in seconds, speed in metres per second, height above terrain in metres. */
    frame(eye: readonly [number, number, number], dt: number, under: boolean, cabin: boolean, speed: number, high: number) {
      if (dt <= 0) return
      clock += dt
      // Wait for a settled crossing so a bobbing camera and a spawn in water stay quiet.
      if (wet === undefined || !scene.afoot?.() || scene.riding?.() || speed > TELEPORT_SPEED) {
        wet = under
        waterTime = 0
      } else if (under !== wet) {
        waterTime += dt
        if (waterTime >= 0.14) {
          wet = under
          waterTime = 0
          if (clock - lastSplash > 0.65) {
            lastSplash = clock
            play(extra.splash, { force: Math.min(0.8, 0.38 + speed / 20), size: under ? 1.1 : 0.85 })
          }
        }
      } else waterTime = 0

      const rain = scene.rain()
      if (rain >= 0.7 && !under && (thunderIn -= dt) <= 0) {
        thunderIn = stormDelay()
        const side = Math.random() * Math.PI * 2
        const at = [eye[0] + THUNDER_OFFSET_CELLS * Math.cos(side), eye[1] + THUNDER_HEIGHT_CELLS, eye[2] + THUNDER_OFFSET_CELLS * Math.sin(side)] as const
        play(extra.thunder, { at, force: cabin ? 0.45 : 0.75, reach: 140, travels: false, bus: BUS.ambient })
      }
      if (rain < 0.7 && !under && high < 60 && (lastBuilt > 0.12 || lastGrown > 0.12) && (barkIn -= dt) <= 0) {
        barkIn = barkDelay()
        const angle = Math.random() * Math.PI * 2
        const dist = 120 + 160 * Math.random()
        const at = [eye[0] + dist * Math.cos(angle), eye[1], eye[2] + dist * Math.sin(angle)] as const
        play(extra.dogBark, { at, force: cabin ? 0.28 : 0.5, reach: 14, travels: false, bus: BUS.ambient })
      }

      if (!voice.ai || clock < nextLook) return
      nextLook = clock + 0.5
      let urban = 0, green = 0, land = 0
      if (!under && scene.top && high < 100) {
        for (const radius of TERRAIN_PROBES) for (const [dx, dz] of directions) {
          const x = Math.round(eye[0] + radius * dx), z = Math.round(eye[2] + radius * dz)
          const kind = MATERIALS[scene.top(x, z) & 15]
          if (kind === 'air' || kind === 'water') continue
          land++
          if (kind === 'grass' || kind === 'leaves') green++
          else if (kind === 'asphalt' || kind === 'concrete' || kind === 'brick' || kind === 'roofing') urban++
        }
      }
      const hour = scene.hour()
      const night = 1 - unit(Math.min(hour - 5.5, 21 - hour) / 1.5)
      const outdoors = under ? 0 : (1 - unit(high / 100)) * (cabin ? 0.45 : 1)
      const built = unit(urban / Math.max(land, 1) * 1.6) * outdoors
      const grown = unit(green / Math.max(land, 1) * 1.6) * outdoors * (1 - rain * 0.7)
      lastBuilt = built
      lastGrown = grown
      let water = 0
      if (outdoors > 0) for (const at of scene.falls?.() ?? []) {
        const d = Math.hypot(at[0] - eye[0], at[1] - eye[1], at[2] - eye[2])
        water = Math.max(water, unit(1 - d / WATERFALL_RADIUS_CELLS))
      }
      let boat = 0
      if (outdoors > 0) for (const at of scene.piers?.() ?? []) {
        const d = Math.hypot(at[0] - eye[0], at[1] - eye[1], at[2] - eye[2])
        boat = Math.max(boat, unit(1 - d / PIER_RADIUS_CELLS))
      }
      // Crowd chatter only carries when a real group is nearby (never on sparse/empty streets), and hushes at night.
      const crowdCount = scene.crowd ? scene.crowd(eye) : 0
      const busy = unit((crowdCount - 6) / 14) * outdoors * (1 - rain * 0.75) * (1 - night * 0.65)
      // Playground chatter only carries in populated daytime parks, never empty streets or forested hills.
      const inhabited = unit((crowdCount - 2) / 5) * unit((built * 1.4 + Math.min(1, crowdCount / 4) - 0.15) / 0.45)
      const playChatter = unit((grown - 0.15) / 0.85) * inhabited * (1 - night) * (1 - rain * 0.85)
      levels.amb_city = built * (1 - night)
      levels.amb_city_night = built * night
      if (clock >= birdsTurn) {
        singing = !singing
        birdsTurn = clock + (singing ? birdSpell() : birdRest())
      }
      levels.amb_park = singing ? unit((grown - BIRDS_FROM) / (1 - BIRDS_FROM)) * BIRDS_MOST * (1 - night) : 0
      levels.amb_night = grown * night
      levels.amb_water = water * outdoors
      levels.amb_crowd = busy
      levels.amb_playground = playChatter
      levels.amb_boat = boat * outdoors
      voice.ai.setAmbience(levels)
    },
  }
}
