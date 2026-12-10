// The Car Podium's Palm Split lights (workbench-lights.ts `nfs-cyber`) hung round a car where it stands in the city
// (#1088, the Auto Stores): the same tubes, dark backdrop and gloss floor the podium opens in, with the sun put down and
// the rain and fog held off while they are up and the weather's own changes waiting (weather.ts `holdWeather`).
// Everything it changes is given back by `off`.
// Strictly erasable TypeScript.
import type { Atmosphere } from './main/atmosphere.ts'
import type { Marcher } from './march.ts'
import { holdWeather } from './weather.ts'
import { buildPresetState, buildWorldTubeConfig } from './workbench-lights.ts'

/** The preset the podium calls Palm Split: cyan from one side, magenta from the other. */
export const SHOWROOM_PRESET = 'nfs-cyber'

export interface ShowroomLightNeeds {
  march: Pick<Marcher, 'tubeLights' | 'rain' | 'fog' | 'moon' | 'invalidateEnvProbe'>
  fog: { strength: number }
  sky: Pick<Atmosphere, 'hour' | 'shown' | 'grade' | 'setHour' | 'setSunAngles' | 'lightBy'>
  resetTaa(): void
}

export interface ShowroomLight {
  /** Hangs the lights round `floor` (cells, the ground under the car), the rig turned `yawDeg` with it. Again moves them. */
  on(floor: readonly [number, number, number], yawDeg: number): void
  /** Each frame while up: the real sky moves on once a minute (modes.ts) and would bring the sun back. */
  keep(): void
  off(): void
  readonly up: boolean
}

export function showroomLight(n: ShowroomLightNeeds): ShowroomLight {
  const preset = buildPresetState(SHOWROOM_PRESET)
  let was: { hour: number | null; sun: [number, number, number]; raw: [number, number, number]; day: number; low: number; moon: Marcher['moon']; grade: [number, number]; rain: number; sea: number; fog: number } | null = null
  const night = () => {
    n.sky.setSunAngles(preset.sunAzimuthDeg, preset.sunElevationDeg)
    n.march.rain = preset.rain
    n.march.fog = 0
    n.fog.strength = preset.fog
    n.march.invalidateEnvProbe()
  }
  return {
    get up() { return was !== null },
    on(floor, yawDeg) {
      if (!was) {
        const s = n.sky.shown
        was = { hour: n.sky.hour, sun: [...s.sun], raw: [...s.rawSun], day: s.day, low: s.low, moon: n.march.moon, grade: [n.sky.grade[0], n.sky.grade[1]], rain: n.march.rain, sea: n.march.fog, fog: n.fog.strength }
        holdWeather(n.march, true)
        night()
      }
      n.march.tubeLights.setConfig(buildWorldTubeConfig({ ...preset, rigYawDeg: yawDeg }, floor))
      n.resetTaa()
    },
    keep() {
      if (was && n.sky.shown.day > 0) night()
    },
    off() {
      if (!was) return
      const w = was
      was = null
      n.march.tubeLights.clear()
      // The hour first (it says where the sun stands), then the light exactly as it was shown.
      n.sky.setHour(w.hour)
      n.sky.lightBy(w.sun, w.day, w.low, w.moon, w.grade, w.raw)
      n.march.rain = w.rain
      n.march.fog = w.sea
      holdWeather(n.march, false)
      n.fog.strength = w.fog
      n.march.invalidateEnvProbe()
      n.resetTaa()
    },
  }
}
