// The overlay renderer (frame-overlays.ts) built from the game's services: each pass it draws over the scene is read
// live, so a pass that loads later, or is made again on a new device, is picked up.
import type { EngineContext } from '../../../../../engine/runtime/create-engine.ts'
import { jetpackFeature } from '../features/jetpack.ts'
import { createOverlayRenderer } from './frame-overlays.ts'
import type { GameServices } from './services.ts'
import type { createShaderProbeOwner } from './shader-probe-owner.ts'

export function wireOverlayRenderer(ctx: EngineContext<GameServices>, probe: ReturnType<typeof createShaderProbeOwner>) {
  const { env, gpu: gpuSvc, camera, sim, worldUi } = ctx.services
  const shell = gpuSvc.shell!
  const march = gpuSvc.pipelines!.march
  const farModel = gpuSvc.pipelines!.farModel
  const device = gpuSvc.device!
  const gpu = gpuSvc.gpu!
  const graphics = gpuSvc.graphics!
  return createOverlayRenderer({
    device,
    sceneFormat: gpu.sceneFormat,
    canvas: env.canvas,
    phone: env.phone,
    query: env.query,
    off: env.off,
    march,
    farModel,
    billowsAsked: env.query.get('billows') !== '0',
    initialCarReflections: graphics.activeSpec.carReflections,
    podiumHost: !!env.podiumHost,
    pluginDraws: env.pluginDraws,
    getSourceDisplay: () => worldUi.sourceDisplay,
    getFalling: () => gpuSvc.pipelines!.falling,
    getCarWheels: () => gpuSvc.pipelines!.carWheels,
    getShade: () => gpuSvc.pipelines!.shade,
    getRoadTracks: () => gpuSvc.pipelines!.roadTracks,
    getFolk: () => gpuSvc.pipelines!.folk,
    getDebris: () => gpuSvc.pipelines!.debris,
    getSmoke: () => gpuSvc.pipelines!.smoke,
    getAmbientAir: () => gpuSvc.pipelines!.ambientAir,
    getDrivingVfx: () => gpuSvc.pipelines!.drivingVfx,
    ensureDrivingVfx: () => gpuSvc.pipelines!.ensureDrivingVfx(),
    getJetPlumes: () => jetpackFeature.plumes,
    getRacingRibbon: () => gpuSvc.pipelines!.racingRibbon,
    ensureRacingRibbon: () => gpuSvc.pipelines!.ensureRacingRibbon(),
    getSpanGlow: () => gpuSvc.pipelines!.spanGlow,
    ensureSpanGlow: () => gpuSvc.pipelines!.ensureSpanGlow(),
    getSpanFog: () => gpuSvc.pipelines!.spanFog,
    ensureSpanFog: () => gpuSvc.pipelines!.ensureSpanFog(),
    getHour: () => gpuSvc.atmos?.hour ?? null,
    getRoosterParticles: () => gpuSvc.pipelines!.roosterParticles,
    getShallowWaterWakes: () => gpuSvc.pipelines!.shallowWaterWakes,
    ensureShallowWaterWakes: () => gpuSvc.pipelines!.ensureShallowWaterWakes(),
    getDebrisParticles: () => gpuSvc.pipelines!.debrisParticles,
    getGpuSmokeGrid: () => gpuSvc.pipelines!.gpuSmokeGrid,
    getGpuSdfSculpt: () => gpuSvc.pipelines!.gpuSdfSculpt,
    getVolClouds: () => gpuSvc.pipelines!.volClouds,
    getWorld: () => gpuSvc.world,
    getRoadEpoch: () => shell.core.bay_road_epoch?.() ?? 0,
    skyLos: shell.core.world_los
      ? (ax, ay, az, bx, by, bz) => shell.core.world_los!(ax, ay, az, bx, by, bz)
      : (shell.core.world_clear_way
        ? (ax, ay, az, bx, by, bz) => (shell.core.world_clear_way!(ax, ay, az, bx - ax, by - ay, bz - az) >= 0.99 ? 1 : 0)
        : undefined),
    groundAtM: (xM, zM) => { const g = shell.core.ground_at(Math.round(xM * 10), Math.round(zM * 10)); return g > -25 ? g / 10 : null },
    getCombat: () => worldUi.combat,
    getStaff: () => gpuSvc.pipelines!.staff,
    getPodiumRefl: () => gpuSvc.pipelines!.podiumRefl,
    getSkyLut: () => gpuSvc.pipelines!.skyLut,
    getFroxelFog: () => gpuSvc.pipelines!.froxelFog,
    getMarineStrength: () => gpuSvc.pipelines!.marine?.strength ?? 0,
    getCatenaryWires: () => gpuSvc.pipelines!.catenaryWires,
    getWindField: () => gpuSvc.pipelines?.windField ?? null,
    getClothBanners: () => gpuSvc.pipelines?.clothBanners ?? null,
    getStreetTrees: () => gpuSvc.pipelines?.streetTrees ?? null,
    getStreetTreeView: () => gpuSvc.pipelines?.streetTreeView ?? null,
    getFittings: () => gpuSvc.pipelines?.fittings ?? null,
    getFittingsView: () => gpuSvc.pipelines?.fittingsView ?? null,
    getTileWorker: () => gpuSvc.pipelines?.tileWorker ?? (env.phone ? gpuSvc.world?.tileWorker() ?? null : null),
    getNeighborhood: () => worldUi.neighborhood,
    getWalkInSys: () => worldUi.walkIn,
    getCarplayUnit: () => env.carplay.unit,
    getRacing: () => worldUi.racing,
    getPlayHooks: () => sim.playHooks,
    getShot: () => camera.controller?.shot ?? null,
    getShaderProbeGpu: probe.gpu,
    getTaaPass: () => gpuSvc.pipelines!.taaPass,
    getClock: () => gpuSvc.frameLoop!.clock,
    getEagerAll: () => shell.eagerAll,
    getSeenFirst: () => env.seen.first,
    getFroxelFogNeedsReset: () => gpuSvc.sceneRenderer!.froxelFogNeedsReset,
    setFroxelFogNeedsReset: (v) => { gpuSvc.sceneRenderer!.froxelFogNeedsReset = v },
    shedding: graphics.shedding,
  })
}
