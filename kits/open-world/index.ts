// Layer 2 Kit (`kits/open-world`): Place-agnostic open-world traffic, crowd, HUD unit,
// and sky/weather integration kit (#1508). Imports strictly from `engine/`; zero `games/` imports.
import type { EnginePlugin } from '../../engine/runtime/create-engine.ts'
import {
  drivingSideSign,
  speedFromMps,
  type DrivingSide,
  type PlaceManifest,
  type SpeedUnit,
  type WeatherAdapter,
  type WeatherObservation,
} from '../../engine/runtime/place-manifest.ts'
import { placeHasLoop } from '../../engine/runtime/place-loader.ts'
import {
  DEFAULT_STREET_PLACE_CONFIG,
  resolveStreetPlaceConfig,
  scaledRingCaps,
  speedInPlaceUnit,
  speedKmhFromCells,
  type StreetPlaceConfig,
  type StreetPlaceInput,
  type StreetPlaceOverrides,
} from '../../engine/page/street/types.ts'
import { setDefaultSpeedUnit } from '../../engine/page/hud-shell.ts'
import { heavens, localHour, type Heavens } from '../../engine/page/almanac.ts'

export {
  DEFAULT_STREET_PLACE_CONFIG,
  drivingSideSign,
  heavens,
  localHour,
  placeHasLoop,
  resolveStreetPlaceConfig,
  scaledRingCaps,
  setDefaultSpeedUnit,
  speedFromMps,
  speedInPlaceUnit,
  speedKmhFromCells,
  type DrivingSide,
  type Heavens,
  type PlaceManifest,
  type SpeedUnit,
  type StreetPlaceConfig,
  type StreetPlaceInput,
  type StreetPlaceOverrides,
  type WeatherAdapter,
  type WeatherObservation,
}

export interface OpenWorldKitState {
  readonly placeConfig: StreetPlaceConfig
  readonly localHourAtBoot: number
  readonly skyAtBoot: Heavens | null
  weatherObservation: WeatherObservation | null
}

export interface OpenWorldKitServices extends Record<string, unknown> {
  openWorld?: OpenWorldKitState
}

export interface OpenWorldKitPluginOptions {
  readonly id?: string
  readonly order?: number
  readonly requires?: readonly string[]
  /** Optional wall-clock timestamp (ms) used to seed local sky/weather queries deterministically. */
  readonly nowMs?: number
  /** Whether to query `ctx.weather` during `boot()` (default `true`). */
  readonly fetchWeatherOnBoot?: boolean
}

/**
 * Formats a speed in m/s using a Place's configured display unit (`mph` or `kmh`).
 */
export function formatPlaceSpeed(speedMps: number, unit: SpeedUnit): string {
  const value = Math.round(speedFromMps(speedMps, unit))
  return unit === 'kmh' ? `${value} km/h` : `${value} mph`
}

/**
 * Computes lateral lane center offset (in meters) from road centerline along the road's right normal.
 * Right-hand driving (`drivingSign = +1`) places forward traffic on the right side (`+laneOffsetM`);
 * left-hand driving (`drivingSign = -1`) places forward traffic on the left side (`-laneOffsetM`).
 */
export function laneLateralOffsetM(laneIndex: number, laneWidthM: number, drivingSide: DrivingSide): number {
  const sign = drivingSideSign(drivingSide)
  return sign * (laneIndex + 0.5) * laneWidthM
}

/**
 * Registers the place-agnostic Open-World Kit plugin on `createEngine(config)`.
 * Reads `ctx.place` dynamically with zero hardcoded place names or coordinates.
 */
export function createOpenWorldKitPlugin<TServices extends OpenWorldKitServices = OpenWorldKitServices>(
  options: OpenWorldKitPluginOptions = {},
): EnginePlugin<TServices> {
  return {
    id: options.id ?? 'kit:open-world',
    order: options.order ?? 15,
    requires: options.requires,
    async boot(ctx) {
      const placeConfig = resolveStreetPlaceConfig(ctx.place)
      setDefaultSpeedUnit(placeConfig.speedUnit)

      const nowMs = options.nowMs ?? Date.now()
      const localHourAtBoot = ctx.place ? localHour(nowMs, ctx.place.timezone) : 12
      const skyAtBoot = ctx.place
        ? heavens(nowMs, { lat: ctx.place.origin.geo.lat, lon: ctx.place.origin.geo.lon })
        : null

      let weatherObservation: WeatherObservation | null = null
      if ((options.fetchWeatherOnBoot ?? true) && ctx.weather && ctx.place) {
        weatherObservation = await ctx.weather.fetch({
          placeId: ctx.place.id,
          lat: ctx.place.origin.geo.lat,
          lon: ctx.place.origin.geo.lon,
          timezone: ctx.place.timezone,
          nowMs,
          signal: ctx.signal,
        })
      }

      ctx.services.openWorld = {
        placeConfig,
        localHourAtBoot,
        skyAtBoot,
        weatherObservation,
      }
    },
    teardown(ctx) {
      ctx.services.openWorld = undefined
    },
  }
}
