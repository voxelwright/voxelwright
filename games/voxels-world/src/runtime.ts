// Layer 3 Game (`games/voxels-world/src`): Place-agnostic Voxels.World runtime composition root (#1508, #1509).
// Boots any validated `PlaceManifest` onto `createEngine(config)` + opt-in `kits/` with zero imports from `places/*`
// and zero hardcoded place-id branches.
import {
  createEngine,
  loadPlaceManifest,
  resolvePlaceWeatherAdapter,
  type Engine,
  type EnginePlugin,
  type PlaceLoadOptions,
  type PlaceManifest,
  type WeatherAdapter,
  type WeatherAdapterRegistry,
} from '../../../engine/runtime/index.ts'
import { createCharacterKitPlugin, type CharacterKitServices } from '../../../kits/characters/index.ts'
import { createCombatKitPlugin, type CombatKitServices } from '../../../kits/combat/index.ts'
import {
  createOpenWorldKitPlugin,
  formatPlaceSpeed,
  placeHasLoop,
  type OpenWorldKitServices,
} from '../../../kits/open-world/index.ts'
import { createVehicleKitPlugin, type VehicleKitServices } from '../../../kits/vehicles/index.ts'
import { resolvePlaceBiomes, type ResolvedPlaceBiomes } from '../biomes/index.ts'
import { selectFleetForActivityProfile, type FleetVehicleEntry } from '../catalog/index.ts'
import { createPlaceRoadGridSim, type PlaceRoadGrid, type PlaceRoadGridSim } from './traffic-sim.ts'

export interface VoxelsWorldServices
  extends OpenWorldKitServices,
    VehicleKitServices,
    CharacterKitServices,
    CombatKitServices {
  biomes?: ResolvedPlaceBiomes
  fleet?: readonly FleetVehicleEntry[]
  roadGridSim?: PlaceRoadGridSim | null
  introEnabled?: boolean
  hudSpeedText?: string
}

export interface BootVoxelsWorldOptions {
  /** Place loading options (explicit manifest object, `?place=<slug>`, or URLs). */
  readonly place: PlaceLoadOptions
  /** Optional road grid data loaded for the Place (e.g. from the Place's pack/fixture). */
  readonly roadGrid?: PlaceRoadGrid | null
  /** Explicit weather adapter override. */
  readonly weather?: WeatherAdapter
  /** Custom weather adapter registry for Places with `weather.kind === 'custom'`. */
  readonly weatherRegistry?: WeatherAdapterRegistry
  /** Optional wall-clock timestamp (ms) for deterministic almanac/weather evaluation. */
  readonly nowMs?: number
  /** Fixed simulation timestep in seconds (default `1 / 60`). */
  readonly fixedDt?: number
}

export interface VoxelsWorldSession {
  readonly engine: Engine<VoxelsWorldServices>
  readonly place: PlaceManifest
  readonly services: VoxelsWorldServices
  teardown(): Promise<void>
}

function createVoxelsWorldPlacePlugin(roadGrid: PlaceRoadGrid | null): EnginePlugin<VoxelsWorldServices> {
  return {
    id: 'voxels-world:place',
    order: 40,
    requires: ['kit:open-world', 'kit:vehicles', 'kit:characters', 'kit:combat'],
    boot(ctx) {
      if (!ctx.place) {
        throw new Error('voxels-world:place requires a validated PlaceManifest in engine config')
      }
      const openWorld = ctx.services.openWorld
      if (!openWorld) {
        throw new Error('voxels-world:place requires kit:open-world to initialize services.openWorld')
      }
      const biomes = resolvePlaceBiomes(ctx.place)
      const fleet = selectFleetForActivityProfile(ctx.place.activityProfile)
      const sim = roadGrid ? createPlaceRoadGridSim(roadGrid, openWorld.placeConfig, fleet) : null

      ctx.services.biomes = biomes
      ctx.services.fleet = fleet
      ctx.services.roadGridSim = sim
      ctx.services.introEnabled = ctx.place.intro?.enabled === true
      ctx.services.hudSpeedText = formatPlaceSpeed(0, openWorld.placeConfig.speedUnit)
    },
    fixedUpdate(ctx, step) {
      ctx.services.roadGridSim?.step(step.fixedDt)
      const openWorld = ctx.services.openWorld
      const speedMps = ctx.services.vehicle?.state.speedMps ?? 0
      if (openWorld) {
        ctx.services.hudSpeedText = formatPlaceSpeed(speedMps, openWorld.placeConfig.speedUnit)
      }
    },
    teardown(ctx) {
      ctx.services.roadGridSim = null
      ctx.services.fleet = undefined
      ctx.services.biomes = undefined
    },
  }
}

/**
 * Boots any validated Voxels.World Place onto `createEngine(config)` + opt-in Kits.
 * Works identically for SF (`places/sf/place.json`) and any synthetic/new Place fixture.
 */
export async function bootVoxelsWorldPlace(options: BootVoxelsWorldOptions): Promise<VoxelsWorldSession> {
  const place = await loadPlaceManifest(options.place)
  if (!place) {
    throw new Error('bootVoxelsWorldPlace: no PlaceManifest was resolved from options.place')
  }

  const weather =
    options.weather ??
    resolvePlaceWeatherAdapter(place, {
      registry: options.weatherRegistry,
      fetch: options.place.fetch,
      baseUrl: options.place.baseUrl,
    })

  const services: VoxelsWorldServices = {}
  const spawn = place.spawns?.find((s) => s.kind === 'player') ?? place.spawns?.[0]

  const engine = createEngine<VoxelsWorldServices>({
    place,
    weather: weather ?? undefined,
    weatherRegistry: options.weatherRegistry,
    fixedDt: options.fixedDt,
    hsm: { attach: false },
    scheduler: null,
    services,
  })

  engine
    .use(createOpenWorldKitPlugin<VoxelsWorldServices>({ nowMs: options.nowMs }))
    .use(
      createVehicleKitPlugin<VoxelsWorldServices>({
        car: {
          id: `${place.id}-player-car`,
          startX: spawn?.position[0] ?? 0,
          startY: spawn?.position[1] ?? 0,
          startZ: spawn?.position[2] ?? 0,
          startYaw: spawn?.yawRad ?? 0,
        },
      }),
    )
    .use(createCharacterKitPlugin<VoxelsWorldServices>())
    .use(createCombatKitPlugin<VoxelsWorldServices>())
    .use(createVoxelsWorldPlacePlugin(options.roadGrid ?? null))

  await engine.boot()

  return {
    engine,
    place,
    services,
    teardown: () => engine.teardown(),
  }
}

export { placeHasLoop }
