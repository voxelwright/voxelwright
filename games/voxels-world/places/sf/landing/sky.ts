// The sky of zahynailo.dev's view (#2288): the light its first picture is already in, and the one the visitor's control
// asks for after. The page chose its still by the same rule before any of this ran (services/site/static/home/home.js
// `skyOf`), so the live city must open in that sky, never in another one that then slides over.
import { createAtmosphere, type Atmosphere } from '../../../../../engine/page/main/atmosphere.ts'
import type { Core } from '../../../../../engine/page/main/types.ts'
import type { Marcher } from '../../../../../engine/page/march.ts'
import { HOURS, chosenSky, modes, type Mode } from '../../../../../engine/page/modes.ts'
import { setSkyControls } from '../../../../../engine/page/style.ts'
import { OWN_HOUR, skies, type Skies } from '../../../../../engine/page/weather.ts'
import { SF, fresh, heavens, localHour, weatherOf } from '../almanac.ts'

export interface Sky {
  /** The choice whose sky is up, or null: the place's own light, or an hour set by hand. */
  readonly mode: Mode | null
  /** The hour the sky shows, 0 to 24. */
  readonly hour: number
  choose(mode: Mode): void
  /** The fader: the light goes round to that hour. */
  setHour(hour: number): void
  /** Whether the light is still on its way. */
  readonly moving: boolean
}

export interface SkyOwner extends Sky {
  readonly atmos: Atmosphere
  readonly skies: Skies
  /** A frame: `dt` seconds since the last. */
  step(dt: number): void
}

/** The city's own light on the sky over its roofs by night: warm at the horizon, gone by the top of the picture. */
const GLOW = { nightGlow: 1 } as const

/**
 * The sky the page opens in: the one the visitor chose here, else the city by night, whatever the system's theme or the
 * blog's (the owner, 22 December 2026). The game's own first light is its own (modes.ts `keptMode`).
 */
export function opensWith(): Mode {
  return chosenSky() ?? 'dark'
}

/**
 * San Francisco's sun and moon now, and full night from the moment the sun is under the horizon: the half hour of dusk
 * between is not a sky this page shows well yet, and its still for it is the night's (static/home/sky.js `stillOf`).
 */
function skyNow(now: number): ReturnType<typeof heavens> {
  const real = heavens(now), [x, y, z] = real.sun
  if (y >= 0 || y < DARK) return real
  const flat = Math.sqrt(1 - DARK * DARK) / (Math.hypot(x, z) || 1)
  return { ...real, sun: [x * flat, DARK, z * flat] }
}
/** How far down the sun is when the last of the day is gone (its height, a sine). */
const DARK = -0.3

/** Whether the lamps are lit in the sky the page opens in. Only what is compiled first hangs on it. */
export function opensAtNight(): boolean {
  const mode = opensWith()
  return mode === 'dark' || (mode === 'sf' && skyNow(Date.now()).sun[1] < 0.02)
}

export function atmosphereAt(o: { march: Marcher; core: Core; east(): number; changed(): void }): SkyOwner {
  const { march, core } = o
  // (An address says nothing here: the landing has no `?hour=` or `?rain=`.)
  const atmos = createAtmosphere({ march, core, query: new URLSearchParams(), resetTaa() {}, stageWorkbench: false })
  const sky = skies(march, () => atmos.hour, atmos.setHour, o.east)
  setSkyControls(GLOW)
  const opens = opensWith(), now = Date.now()
  if (opens === 'sf') atmos.setSky(localHour(now, SF.zone), skyNow(now), 1)
  else atmos.setHour(HOURS[opens])
  const chosen = modes({
    almanac: { SF, fresh, heavens: skyNow, localHour, weatherOf }, sky, hour: () => atmos.hour, setHour: atmos.setHour,
    setSky: (h, real, ease) => atmos.setSky(h, real, ease), pinned: false, weather: '', opens,
    // zahynailo.dev is static files: nothing there tells the weather (voxels.world's Worker does), so San Francisco's
    // own sky is its sun, its moon and its hour, and a clear one.
    weatherAdapter: { kind: 'none', fetch: async () => ({ condition: 'clear' }) } as unknown as NonNullable<Parameters<typeof modes>[0]['weatherAdapter']>,
  })
  chosen.start()
  let said = ''
  return {
    atmos, skies: sky,
    get mode() { return chosen.showing },
    get hour() { return sky.hour ?? atmos.hour ?? OWN_HOUR },
    choose(mode) { chosen.choose(mode); o.changed() },
    setHour(hour) { chosen.release(); if (atmos.hour === null) atmos.setHour(OWN_HOUR); sky.glide(hour); o.changed() },
    get moving() { return sky.moving || (chosen.showing === 'sf' && !chosen.settled) },
    step(dt) {
      sky.step(dt); chosen.step(dt); atmos.easeMood(dt)
      const is = `${this.mode} ${(this.hour * 10) | 0}`
      if (is !== said) { said = is; o.changed() }
    },
  }
}
