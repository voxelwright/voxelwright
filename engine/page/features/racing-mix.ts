// What the race is doing, told to the racing mix (sound/mixer.ts, #666) as a feature (#661).
//
// sound/world.ts already reads `highSpeed` (the driven car's km/h) and `inTunnel` (the room the ears are in) every
// frame, and listens for `voxelwright:nearmiss`, `voxelwright:zone` and `voxelwright:pursuit-breaker-smash`. The street
// sends the near miss. This feature sends the other two from play:
//   - the Zone: time slowed by a spell (main.ts `spellRate`) below `ZONE_ON`, until it is back above `ZONE_OFF`;
//   - a pursuit breaker: the driven car smashes something hard (`crash` at `SMASH_FROM` or more, above `SMASH_KMH`)
//     while a police or ambulance siren is on in the street (`pursuit()`).
// It also holds the Race Tuner's Audio ducking (`duckScale`, mixer.ts `scale`).
// Strictly erasable TypeScript, so Node tests it as it is (engine/test/feature-registry.mjs).
import type { EngineFrame, Feature } from '../feature-registry.ts'
import type { Mixer } from '../sound/mixer.ts'

/** World rate below which time is slowed enough to be the Zone, and above which it stops being. */
export const ZONE_ON = 0.6, ZONE_OFF = 0.8
/** How hard a crash (living.ts `fx.crash` strength, 0..1) and how fast (km/h) a smash must be to break a pursuit. */
export const SMASH_FROM = 0.6, SMASH_KMH = 50

export interface RacingMixInit {
  /** The mixer, once sound has started (sound/world.ts `mixer`). */
  mixer(): Mixer | undefined
  /** Whether a siren is on in the street (street.ts `stats().activeEmergency > 0`). */
  pursuit(): boolean
  /** Where events go (the window). */
  readonly target?: { dispatchEvent(e: Event): boolean }
}

export interface RacingMixFeature extends Feature<'racingMix', RacingMixInit> {
  /** living.ts `fx.crash` for the driven car. Returns whether it counted as a pursuit-breaker smash. */
  crash(strength: number): boolean
  /** The Race Tuner's Audio ducking, 0..2. */
  duckScale: number
  readonly zone: boolean
  readonly smashes: number
}

let o: RacingMixInit | null = null
let zone = false, smashes = 0, kmh = 0, duck = 1

const send = (type: string, detail: unknown) => {
  const t = o?.target ?? (globalThis as { dispatchEvent?: (e: Event) => boolean })
  if (typeof t.dispatchEvent === 'function' && typeof CustomEvent === 'function') t.dispatchEvent(new CustomEvent(type, { detail }))
}

/** Whether the world is in the Zone, given whether it was. */
export const inZone = (was: boolean, worldRate: number): boolean => (was ? worldRate < ZONE_OFF : worldRate < ZONE_ON)

export const racingMixFeature: RacingMixFeature = {
  id: 'racingMix',
  get zone() { return zone },
  get smashes() { return smashes },
  get duckScale() { return duck },
  set duckScale(v: number) {
    duck = Number.isFinite(v) ? Math.max(0, Math.min(2, v)) : 1
    const mx = o?.mixer()
    if (mx) mx.scale = duck
  },
  init(init: RacingMixInit) { o = init; zone = false; smashes = 0 },
  onTick(_dt: number, frame: EngineFrame) {
    kmh = frame.driving?.kmh ?? 0
    const mx = o?.mixer()
    if (mx && mx.scale !== duck) mx.scale = duck
    // A frozen world (rate 0, a paused shared world) is not the Zone: only slowed time is.
    const z = frame.worldRate > 0 && inZone(zone, frame.worldRate)
    if (z !== zone) { zone = z; send('voxelwright:zone', { active: z }) }
  },
  crash(strength: number) {
    if (!o || !(strength >= SMASH_FROM) || kmh < SMASH_KMH || !o.pursuit()) return false
    smashes++
    send('voxelwright:pursuit-breaker-smash', { strength, kmh })
    return true
  },
  destroy() {
    if (zone) send('voxelwright:zone', { active: false })
    o = null; zone = false
  },
}
