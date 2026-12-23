// The jetpack in the city (#2451): what is worn on the back while it is out, its flames, and what its flight does to the
// lens. How it flies is engine/page/jetpack.ts, on the body (person.ts `me.jet`); how the pack's parts move is
// engine/page/jetpack-pack.ts; whether it is the player's is jetpack-kept.ts.
import type { Feature } from '../../../../../engine/page/feature-registry.ts'
import type { Me } from '../../../../../engine/page/person.ts'
import { JET, type V3 } from '../../../../../engine/page/jetpack.ts'
import type { Crumbs } from '../../../../../engine/page/crumbs.ts'
import type { Puffs } from '../../../../../engine/page/puffs.ts'
import type { WeaponMount } from '../../../../../engine/page/weapon-mesh.ts'
import { createPack, type JetpackPack } from '../../../../../engine/page/jetpack-pack.ts'

/** What cruise, and the boost over it, open the lens by (degrees), and how much of the body's bank the eye takes. */
const CRUISE_FOV = 9, BOOST_FOV = 10, BANKS = 0.3
/** How much of the speed's blur cruise has, and the boost (0 to 1). */
const CRUISE_ENERGY = 0.3, BOOST_ENERGY = 0.9
/** A flame's length (cells) idling, at cruise and boosting, and how wide it is at the nozzle's mouth. */
const FLAME = { idle: 4.5, cruise: 9, boost: 19 }, FLAME_WIDE = 0.72

/** Lower than this over the Bay, and faster, it throws up spray (cells, cells a second); over the ground, dust. */
const SPRAY_UNDER = 55, SPRAY_FROM = 180, DUST_UNDER = 45
/** Seconds between two throws of spray, of dust, and between two rings on the water. */
const SPRAYS = 0.035, DUSTS = 0.12, RINGS = 0.28
/** Linear colour of foam and spray, and of dust. */
const FOAM = [0.72, 0.82, 0.88] as const, DUST = [0.42, 0.39, 0.35] as const

export interface JetpackInit {
  readonly me: Pick<Me, 'on' | 'jet' | 'chest' | 'feet' | 'lift' | 'carEntryPose' | 'emoting' | 'onJet'>
  readonly ears: () => { jet(flight: { throttle: number; boost: number; speed: number } | null): void; readonly environment: { jet(event: 'lit' | 'boost' | 'out'): void } } | null | undefined
  readonly smoke: Pick<Puffs, 'steam' | 'dust'>
  readonly debris: Pick<Crumbs, 'burst'>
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
  /** What people.ts draws on the wearer's back, moved on to now, and what is `beside`. */
  readonly mounts: () => readonly WeaponMount[]
  /** Its flames, or null while it is out or the wearer is not drawn (first person has none before the eye). */
  readonly plumes: JetPlumes | null
  /** Puts it on, as finding it does. Lighting it does so too; getting into a car, or sitting down, takes it off. */
  wear(): void
}

let init: JetpackInit | null = null
let fov = 0, roll = 0, energy = 0
let pack: JetpackPack | null = null
let worn = false, owed = 0, spray = 0, ring = 0, boosted = false
/** The trails' strength at cruise, what the boost and a hard turn add, and their width over a car's: it is all there is to see of the speed over open water. */
const VAPOUR = { cruise: 0.55, boost: 0.35, turn: 0.35, wide: 1.7, boostWide: 1 }
const plume = { mouths: [[0, 0, 0], [0, 0, 0]] as readonly [V3, V3], along: [0, -1, 0] as V3, ahead: [0, 0, -1] as V3, tips: [] as V3[], length: 0, wide: FLAME_WIDE, strength: 0, boosting: false, kmh: 0, bank: 0, vapour: { strength: 0, wide: 1 } }

/** What the jets throw up from what they blow at. */
function throwUp(dt: number) {
  const { me, smoke, debris, wakes, ground } = init!, f = me.feet, { jet } = me
  spray -= dt; ring -= dt
  if (!jet.on || !f) return
  const [x, y, z] = f.at, low = ground(x, z), v = jet.velocity, speed = Math.hypot(v[0], v[2])
  if (low === null) {
    if (y > SPRAY_UNDER) return
    const near = 1 - Math.max(0, y) / SPRAY_UNDER, fast = Math.min(1, speed / 570)
    if (spray <= 0) {
      spray = SPRAYS
      // Behind who flies: a sheet each side of the way, thrown the way they go.
      const back = 0.05 + 0.05 * Math.random(), side = Math.random() < 0.5 ? -1 : 1, d = speed || 1, out = (2 + 7 * near) * side
      const at = [x - v[0] * back - v[2] / d * out, 1.5, z - v[2] * back + v[0] / d * out] as const
      if (speed > SPRAY_FROM) debris.burst(at, 3 + 4 * near, Math.round(3 + 9 * near * fast), FOAM, 0.32, 0.9, 0.5 + 0.7 * fast)
      if (Math.random() < 0.35 * near) smoke.steam(at, 1)
    }
    if (ring <= 0) { ring = RINGS; wakes()?.addBlastRing(x, 0, z, 8 + 18 * near) }
  } else if (y - low < DUST_UNDER && spray <= 0) {
    spray = DUSTS
    const near = 1 - Math.max(0, y - low) / DUST_UNDER
    smoke.dust([x, low + 2, z], 5 + 9 * near, 1 + Math.round(2 * near), DUST)
  }
}

const drawn: WeaponMount[] = []

export const jetpackFeature: JetpackFeature = {
  id: 'jetpack',
  beside: null,
  init(o) {
    init = o; pack = createPack(); fov = roll = energy = owed = spray = ring = 0; worn = boosted = false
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
  },
  mounts() {
    if (!init || !pack) return []
    pack.step(owed, worn ? init.me.chest : null, init.me.jet)
    owed = 0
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
  destroy() { init?.setFlightLens(0, 0, 0); init?.ears()?.jet(null); if (init) init.me.onJet = null; init = pack = null; worn = false; drawn.length = 0; jetpackFeature.beside = null },
}
