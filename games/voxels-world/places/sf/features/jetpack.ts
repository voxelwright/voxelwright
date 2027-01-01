// The jetpack in the city (#2451): what is worn on the back while it is out, its flames, and what its flight does to the
// lens. How it flies is engine/page/jetpack.ts, on the body (person.ts `me.jet`); how the pack's parts move is
// engine/page/jetpack-pack.ts; whether it is the player's is jetpack-kept.ts.
import type { Feature } from '../../../../../engine/page/feature-registry.ts'
import type { Me } from '../../../../../engine/page/person.ts'
import { JET, type V3 } from '../../../../../engine/page/jetpack.ts'
import type { GpuParticles } from '../../../../../engine/page/gpu-particles.ts'
import type { Puffs } from '../../../../../engine/page/puffs.ts'
import type { WeaponMount } from '../../../../../engine/page/weapon-mesh.ts'
import { createPack, type JetpackPack } from '../../../../../engine/page/jetpack-pack.ts'

/** What cruise, and the boost over it, open the lens by (degrees), and how much of the body's bank the eye takes. */
const CRUISE_FOV = 9, BOOST_FOV = 10, BANKS = 0.3
/** How much of the speed's blur cruise has, and the boost (0 to 1). */
const CRUISE_ENERGY = 0.3, BOOST_ENERGY = 0.9
/** A flame's length (cells) idling, at cruise and boosting, and how wide it is at the nozzle's mouth. */
const FLAME = { idle: 4.5, cruise: 9, boost: 19 }, FLAME_WIDE = 0.72

/** Lower than this over the Bay it throws up spray (cells): two sheets off the way it goes faster than this (cells a second), a ring of mist round it slower. Over the ground, dust. */
const SPRAY_UNDER = 70, SPRAY_FROM = 180, DUST_UNDER = 45
/**
 * The sheets: one throw to each side every so many cells flown, so they are as thick at any speed and frame rate, of so
 * many drops, thrown from up to `AHEAD` cells before the wearer. The eye is 9 m behind them and goes as fast, and 3 m over
 * the Bay the picture's lower edge meets the water 4 m before them: what stays low, or is thrown from behind them, is
 * never in it. So the sheets stand up higher than the wearer, and go most of the way along with them.
 */
const SHEET_EVERY = 9, SHEET_DROPS = 4, SHEET_MOST = 6, AHEAD = 55
/** Drops of the ring a second, and how far out they are blown off the water (cells); seconds between two throws of dust, and between two rings on the water. */
const MIST = 420, WASH = [15, 150] as const, DUSTS = 0.12, RINGS = 0.28
/** Linear colour of spray by day (night has a share of it), and of dust. */
const SPRAY = [0.74, 0.82, 0.88] as const, DUST = [0.42, 0.39, 0.35] as const

export interface JetpackInit {
  readonly me: Pick<Me, 'on' | 'jet' | 'chest' | 'figure' | 'packed' | 'feet' | 'lift' | 'carEntryPose' | 'emoting' | 'onJet'>
  readonly ears: () => { jet(flight: { throttle: number; boost: number; speed: number } | null): void; readonly environment: { jet(event: 'lit' | 'boost' | 'out'): void } } | null | undefined
  readonly smoke: Pick<Puffs, 'steam' | 'dust'>
  /** Drops and mist, drawn drawn-out along the way they fly (the wheels' spray in the rain is the same); absent on phones and low tiers. */
  readonly spray: () => Pick<GpuParticles, 'emitRaw'> | null | undefined
  /** How much of a day it is, 0 to 1. */
  readonly day: () => number
  /** Rings on the Bay; absent on phones and low tiers. */
  readonly wakes: () => { addBlastRing(x: number, y: number, z: number, radius: number): void } | null | undefined
  /** How high the ground is there (cells), or null over the Bay, whose surface is at 0. */
  readonly ground: (x: number, z: number) => number | null
  /** What the body ran into at this speed (cells a second), and where: a crash hurts, a scrape does not. */
  readonly hurt: (speed: number, at: { x: number; z: number }) => void
  readonly setFlightLens: (fovAdd: number, rollAdd: number, energy: number) => void
  /** Whether the player asks for less motion: then the lens stays as it is on foot. */
  readonly still: () => boolean
}

/** What the picture draws of it besides the pack: flames at the mouths, and the vapour that trails from the fins' tips and the mouths. */
export interface JetPlumes {
  readonly mouths: readonly [V3, V3]
  readonly along: V3
  /** The way it flies, for trails to lie along. */
  readonly ahead: V3
  /** Where the trails begin: the fins' tips, then the mouths, whose are the broader (driving-vfx.ts). */
  readonly tips: readonly V3[]
  readonly length: number
  readonly wide: number
  readonly strength: number
  readonly boosting: boolean
  readonly kmh: number
  readonly bank: number
  /** How strong the trails are (0 to 1), and how many times as wide as a car's. */
  readonly vapour: { readonly strength: number; readonly wide: number }
}

export interface JetpackFeature extends Feature<'jetpack', JetpackInit> {
  /** What else is drawn as the pack is: the case it is found in (jetpack-find.ts). */
  beside: (() => readonly WeaponMount[]) | null
  /** What people.ts draws on the wearer's back, moved on to now and as much of a ghost as they are, and what is `beside`. */
  readonly mounts: (ghost?: number) => readonly WeaponMount[]
  /** Its flames, or null while it is out or the wearer is not drawn (first person has none before the eye). */
  readonly plumes: JetPlumes | null
  /** Puts it on, as finding it does. Lighting it does so too; getting into a car, or sitting down, takes it off. */
  wear(): void
}

let init: JetpackInit | null = null
let fov = 0, roll = 0, energy = 0
let pack: JetpackPack | null = null
let worn = false, owed = 0, thrown = 0, dusty = 0, ring = 0, boosted = false
/** The trails' strength at cruise, what the boost and a hard turn add, and their width over a car's: it is all there is to see of the speed over open water. */
const VAPOUR = { cruise: 0.55, boost: 0.35, turn: 0.35, wide: 1.7, boostWide: 1 }
const plume = { mouths: [[0, 0, 0], [0, 0, 0]] as readonly [V3, V3], along: [0, -1, 0] as V3, ahead: [0, 0, -1] as V3, tips: [] as V3[], length: 0, wide: FLAME_WIDE, strength: 0, boosting: false, kmh: 0, bank: 0, vapour: { strength: 0, wide: 1 } }

/** One drop (or a wisp of mist), thrown from `x`, `z` on the water, in the air for `life` seconds and up to four fifths longer. */
function drop(to: Pick<GpuParticles, 'emitRaw'>, x: number, z: number, vx: number, vy: number, vz: number, life: number, size: number, alpha: number, long: number) {
  const light = 0.16 + 0.84 * init!.day(), k = Math.random()
  to.emitRaw(x, 0.8 + k * 1.2, z, vx, vy, vz, life * (1 + 0.8 * k), SPRAY[0] * light, SPRAY[1] * light, SPRAY[2] * light, size * (0.75 + 0.5 * k), -long, 2, 2.2, 0, alpha, 0.1, Math.floor(k * 255))
}

/** What the jets throw up from what they blow at. */
function throwUp(dt: number) {
  const { me, smoke, spray, wakes, ground } = init!, f = me.feet, { jet } = me
  dusty -= dt; ring -= dt
  if (!jet.on || !f) { thrown = 0; return }
  const [x, y, z] = f.at, low = ground(x, z), v = jet.velocity, speed = Math.hypot(v[0], v[2])
  if (low === null) {
    if (y > SPRAY_UNDER) { thrown = 0; return }
    const near = 1 - Math.max(0, y) / SPRAY_UNDER, fast = Math.min(1, speed / JET.cruise), to = spray()
    if (speed > SPRAY_FROM) {
      thrown += speed * dt / SHEET_EVERY
      const n = Math.min(SHEET_MOST, Math.floor(thrown)), ax = v[0] / speed, az = v[2] / speed
      thrown -= Math.floor(thrown)
      if (to) for (let i = 0; i < n * SHEET_DROPS * 2; i++) {
        // Off to one side and up, and some of the way along with them.
        const side = i & 1 ? 1 : -1, on = Math.random() * AHEAD, off = side * (3 + 3 * Math.random() + 3 * (1 - near)), out = side * (40 + 110 * Math.random()) * (0.5 + 0.5 * fast)
        const along = speed * (0.7 + 0.25 * Math.random()), up = (70 + 150 * Math.random()) * (0.5 + 0.5 * near) * (0.5 + 0.5 * fast)
        drop(to, x + ax * on - az * off, z + az * on + ax * off, ax * along - az * out, up, az * along + ax * out, 0.5, 2 + 2 * fast, (0.3 + 0.4 * near) * (0.6 + 0.4 * fast), 0.9 + 1.7 * fast)
      }
    } else {
      thrown += MIST * near * dt
      const n = Math.min(SHEET_MOST * 2, Math.floor(thrown))
      thrown -= Math.floor(thrown)
      if (to) for (let i = 0; i < n; i++) {
        const turn = Math.random() * Math.PI * 2, c = Math.cos(turn), q = Math.sin(turn), from = WASH[0] + (WASH[1] - WASH[0]) * Math.random(), out = 110 + 190 * Math.random()
        drop(to, x + c * from, z + q * from, v[0] * 0.6 + c * out, 25 + 55 * Math.random(), v[2] * 0.6 + q * out, 1, 6, 0.2 + 0.3 * near, 0.8)
      }
    }
    if (ring <= 0) { ring = RINGS; wakes()?.addBlastRing(x, 0, z, 8 + 18 * near) }
  } else if (y - low < DUST_UNDER && dusty <= 0) {
    dusty = DUSTS
    const near = 1 - Math.max(0, y - low) / DUST_UNDER
    smoke.dust([x, low + 2, z], 5 + 9 * near, 1 + Math.round(2 * near), DUST)
  }
}

const drawn: WeaponMount[] = []

export const jetpackFeature: JetpackFeature = {
  id: 'jetpack',
  beside: null,
  init(o) {
    init = o; pack = createPack(); fov = roll = energy = owed = thrown = dusty = ring = 0; worn = boosted = false
    o.me.onJet = (event, speed) => {
      const sound = o.ears()?.environment, at = o.me.feet?.at
      if (event === 'lit') {
        worn = true
        sound?.jet('lit')
        if (at) for (const s of [-1.6, 1.6]) o.smoke.steam([at[0] + s, at[1] + 4, at[2]], 3)
      } else if (event !== 'scraped') sound?.jet('out')
      if (event === 'crashed' && at) o.hurt(speed, { x: at[0], z: at[2] })
    }
  },
  onTick(dt) {
    if (!init) return
    const { me } = init, { jet } = me, still = !me.on || init.still(), cruising = still ? 0 : jet.cruising, boosting = still ? 0 : jet.boosting
    const ease = 1 - Math.exp(-dt * 4)
    fov += (cruising * CRUISE_FOV + boosting * BOOST_FOV - fov) * ease
    roll += ((still || !jet.on ? 0 : -jet.bank * BANKS) - roll) * ease
    energy += (cruising * CRUISE_ENERGY + boosting * (BOOST_ENERGY - CRUISE_ENERGY) - energy) * ease
    if (Math.abs(fov) < 0.01) fov = 0
    if (Math.abs(roll) < 1e-4) roll = 0
    if (energy < 1e-3) energy = 0
    init.setFlightLens(fov, roll, energy)
    owed += dt
    throwUp(dt)
    const boosts = jet.on && jet.boosting > 0.35
    if (boosts && !boosted) init.ears()?.environment.jet('boost')
    boosted = boosts
    init.ears()?.jet(jet.on ? { throttle: jet.throttle, boost: jet.boosting, speed: jet.speed / JET.cruise } : null)
    if (jet.on) worn = true
    else if (!me.on || me.carEntryPose || me.emoting?.name === 'sit') worn = false
    me.packed = worn
  },
  mounts(ghost = 0) {
    if (!init || !pack) return []
    pack.step(owed, worn ? init.me.chest : null, init.me.jet)
    owed = 0
    const fade = init.me.figure.nearEye?.fade
    for (const part of pack.mounts) { part.ghost = ghost; part.fade = fade }
    const more = jetpackFeature.beside?.()
    if (!more?.length) return pack.mounts
    drawn.length = 0
    drawn.push(...pack.mounts, ...more)
    return drawn
  },
  get plumes() {
    if (!init || !pack?.mounts.length || !init.me.jet.on) return null
    const { jet } = init.me, v = jet.velocity, speed = Math.hypot(v[0], v[1], v[2])
    plume.mouths = pack.mouths
    plume.along = pack.along
    if (speed > 1) for (let i = 0; i < 3; i++) plume.ahead[i] = v[i] / speed
    plume.tips[0] = pack.tips[0]; plume.tips[1] = pack.tips[1]; plume.tips[2] = pack.mouths[0]; plume.tips[3] = pack.mouths[1]
    plume.length = (FLAME.idle + (FLAME.cruise - FLAME.idle) * jet.cruising + (FLAME.boost - FLAME.cruise) * jet.boosting) * (0.8 + 0.2 * jet.throttle)
    plume.strength = 0.55 + 0.3 * jet.throttle + 0.15 * jet.boosting
    plume.boosting = jet.boosting > 0.3
    plume.kmh = speed * 0.36
    plume.bank = Math.abs(jet.bank)
    plume.vapour.strength = jet.cruising * (VAPOUR.cruise + VAPOUR.boost * jet.boosting + VAPOUR.turn * plume.bank)
    plume.vapour.wide = VAPOUR.wide + VAPOUR.boostWide * jet.boosting
    return plume
  },
  wear() { worn = true },
  destroy() { init?.setFlightLens(0, 0, 0); init?.ears()?.jet(null); if (init) { init.me.onJet = null; init.me.packed = false } init = pack = null; worn = false; drawn.length = 0; jetpackFeature.beside = null },
}
