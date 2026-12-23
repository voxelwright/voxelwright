// The sky of zahynailo.dev's view (#2288): night over the city, for everyone who comes (the owner, 22 December 2026). The
// page's still is of the same hour (services/site/static/home/sky.js), so the live city opens in the light the page is
// already in, and the visitor's Time fader moves it from there.
import { createAtmosphere, type Atmosphere } from '../../../../../engine/page/main/atmosphere.ts'
import type { Core } from '../../../../../engine/page/main/types.ts'
import type { Marcher } from '../../../../../engine/page/march.ts'
import { setSkyControls } from '../../../../../engine/page/style.ts'
import { skies, type Skies } from '../../../../../engine/page/weather.ts'

/** The hour the page opens at, 0 to 24. */
export const OPENS_AT = 21.5

export interface Sky {
  /** The hour the sky shows, 0 to 24. */
  readonly hour: number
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
const GLOW = { cityGlow: 1 } as const

export function atmosphereAt(o: { march: Marcher; core: Core; east(): number; changed(): void }): SkyOwner {
  const { march, core } = o
  // (An address says nothing here: the landing has no `?hour=` or `?rain=`.)
  const atmos = createAtmosphere({ march, core, query: new URLSearchParams(), resetTaa() {}, stageWorkbench: false })
  const sky = skies(march, () => atmos.hour, atmos.setHour, o.east)
  setSkyControls(GLOW)
  atmos.setHour(OPENS_AT)
  sky.set('clear')
  let said = -1
  return {
    atmos, skies: sky,
    get hour() { return sky.hour ?? atmos.hour ?? OPENS_AT },
    setHour(hour) { sky.glide(hour); o.changed() },
    get moving() { return sky.moving },
    step(dt) {
      sky.step(dt); atmos.easeMood(dt)
      const is = (this.hour * 10) | 0
      if (is !== said) { said = is; o.changed() }
    },
  }
}
