// What changes over the marcher's life: reshading, the secondary warm-up, external passes, the env probe, froxel fog and destroy (#1603).
import type { MarchState } from './state.ts'
import { SUN_COMPUTE_ON, BEAM_ON } from './config.ts'
import { lightsNow } from './globals.ts'
import { buildModules, defaultSplitRefl, shading, makeBeamPipeline, makeVisPodiumPipeline, makeVisPipeline, makeReflClassifyPipeline, makeTileSpansPipeline, makeReflTracePipeline, makeReflDenoisePipeline, makeEnvProbePipeline, visKeyOf, warmSparseVis, installShadePair, warmActiveShadeVariants, warmNightClusterFallback, ensureBeam, ensureHalfGbuf, ensureVoxelizer, ensureReflPipelines, ensureReflNightPipelines, warmVis, envProbeOpts, adoptPendingEnvProbe, warmShade, preferClusteredLights, expectLocalOcc } from './pipelines.ts'
import { sunning, makeSunUpdater, makeSunBind0 } from './sun-tiles.ts'
import { makeBeamBind0, makeVisBind0, makeShadeBind0, makeReflWorldBind0, ensureRunoff, ensureGtaoSize, makeReflSkyBind2, bindTreeVeil, invalidateVisBind0, invalidateShadeBind3, rebuildShadeBind1 } from './resources.ts'
import { type EnvProbeSize, isEnvProbeSize, createEnvProbe, ENV_PROBE_LIFT_CELLS } from '../env-probe.ts'
import { paceRan, PACE_GPU_ENV_PROBE, mark, ENV_PROBE_WARMUP, PACE_GPU_FROXEL } from '../pace-probe.ts'
import type { MarcherExternalPasses } from './types.ts'
import type { FroxelFogUpdateParams, FroxelOrographicParams, FroxelSunMapParams } from '../froxel-fog.ts'
import { SUN_SIDE, SUN_TILE, SUN_AROUND } from '../sun.ts'
import { TRACE_PARAMS_VEIL_AT } from '../march-trace/common.ts'
import type { TreeVeil } from '../tree-veil.ts'

export async function reshade(st: MarchState, change: (wgsl: string) => string, changeTrace?: ((wgsl: string) => string)) {
  const began = performance.now()
  const gen = ++st.reshadeGen
  const wantSunRender = !st.hasCompute || !SUN_COMPUTE_ON || st.sunPipeline !== null
  const wantPodium = st.visPodiumPipeline !== null
  const wantRefl = st.reflModNow !== null || st.reflClassifyPipe !== null || st.splitReflOn
  const wantReflNight = wantRefl && (st.day < 0.35 || lightsNow(st) > 0 || st.screen.up > 0 || st.reflTraceNightPipe !== null || st.envProbeNightPipe !== null)
  const wantSurface = st.reflClassifyPipe !== null || st.surfaceLoading !== null
  const nextMods = await buildModules(st, change, changeTrace, {
    all: false,
    sunRender: wantSunRender,
    beam: BEAM_ON && st.beamPipeline !== null,
    visPodium: wantPodium,
    halfGbuf: false,
    refl: wantRefl,
    surface: wantSurface,
  })
  // With split reflections off the module is there for the half G-buffer's pass alone.
  const splitMod = st.splitReflOn ? nextMods.reflMod : null
  const compiled = performance.now() - began
  const useGtaoDefault = st.gtaoWanted && st.gtaoPass !== null
  const useSplitDefault = defaultSplitRefl(st, true)
  const [[nextMirrors, nextPlain], nextSun, nextBeam, nextVisPodium, nextVisPlain, nextVisMirrors, nextReflCls, nextTileSpans, nextReflDay, nextReflNight, nextReflDen, nextEnvDay, nextEnvNight, nextSunUpdater] = await Promise.all([
    shading(st, nextMods.shadeMod, false, useGtaoDefault, useSplitDefault),
    nextMods.sunMod ? sunning(st, nextMods.sunMod) : Promise.resolve(null),
    makeBeamPipeline(st, nextMods.beamMod),
    makeVisPodiumPipeline(st, nextMods.visPodiumMod),
    makeVisPipeline(st, nextMods.visMod, false, false, false),
    makeVisPipeline(st, nextMods.visMod, true, false, false),
    makeReflClassifyPipeline(st, nextMods.reflMod),
    makeTileSpansPipeline(st, nextMods.reflMod),
    makeReflTracePipeline(st, splitMod, false),
    wantReflNight ? makeReflTracePipeline(st, splitMod, true) : Promise.resolve(null),
    makeReflDenoisePipeline(st, splitMod),
    makeEnvProbePipeline(st, splitMod, false),
    wantReflNight ? makeEnvProbePipeline(st, splitMod, true) : Promise.resolve(null),
    st.hasCompute && SUN_COMPUTE_ON ? makeSunUpdater(st) : Promise.resolve(null),
  ])
  if (gen !== st.reshadeGen) {
    nextSunUpdater?.destroy()
    return { compiled, ms: performance.now() - began }
  }
  st.shadeModNow = nextMods.shadeMod
  st.visModNow = nextMods.visMod
  st.reflModNow = nextMods.reflMod
  st.beamPipeline = nextBeam
  st.visPodiumPipeline = nextVisPodium
  st.sunPipeline = nextSun
  st.reflClassifyPipe = nextReflCls
  st.tileSpansPipe = nextTileSpans
  st.reflTraceDayPipe = nextReflDay
  st.reflTraceNightPipe = nextReflNight
  st.reflDenoisePipe = nextReflDen
  st.envProbeDayPipe = nextEnvDay
  st.envProbeNightPipe = nextEnvNight
  st.envProbe?.invalidate()
  st.reflNeedsReset = true
  if (nextSunUpdater) { st.sunUpdater?.destroy(); st.sunUpdater = nextSunUpdater }
  st.visPipelines.clear()
  st.sparsePipelines.clear()
  if (nextVisPlain) st.visPipelines.set(visKeyOf(st, false, false, false), nextVisPlain)
  if (nextVisMirrors) st.visPipelines.set(visKeyOf(st, true, false, false), nextVisMirrors)
  if (st.sparseVisOn) {
    warmSparseVis(st, false, false, false)
    warmSparseVis(st, true, false, false)
  }
  installShadePair(st, nextMirrors, nextPlain)
  st.shadeClassCompileByVariant.clear()
  st.lastClassCompileKey = ''
  st.diveWarmFormat = undefined
  st.coldShadeToken++
  st.coldShadePending = false
  st.lastDrawnShade = null
  st.lastShadeTiled = false
  st.requestedShadeKey = ''
  st.beamBind0 = makeBeamBind0(st)
  st.visBind0 = makeVisBind0(st)
  st.shadeBind0 = makeShadeBind0(st)
  st.sunBind0 = makeSunBind0(st)
  if (st.reflWorldBind0) st.reflWorldBind0 = makeReflWorldBind0(st)
  return { compiled, ms: performance.now() - began }
}

// The loader paces one slice per frame on WebKit. Other callers start the same
// work together. Recheck each queued slice against the live settings at dispatch.
function secondary(st: MarchState, paced: boolean) {
  const steps: (() => Promise<void>)[] = []
  if (st.secondaryWarmStarted || st.marchDestroyed) return steps
  st.secondaryWarmStarted = true
  st.deferMirrors = false
  const schedule = (needed: () => boolean, start: () => void) => {
    if (!needed()) return
    if (!paced) { start(); return }
    steps.push(async () => {
      if (st.marchDestroyed || !needed()) return
      start()
      await st.self.whenWarm()
    })
  }
  if (!st.hasCompute) {
    schedule(() => st.mirrorsEnabled && !st.initMirrors && !st.behind,
      () => warmShade(st, { mirrors: true, useGtao: false, useSplitRefl: false }))
    return steps
  }
  const needsLighting = () => !st.behind && Boolean(st.giOn || st.extGi || st.extRestir)
  const needsVoxelizer = () => !st.behind && Boolean(st.giOn || st.extGi)
  const needsSplit = () => st.splitReflOn && st.mirrorsEnabled && !st.behind
  schedule(() => !st.podiumBoot, () => ensureBeam(st))
  schedule(() => !!st.world.options.surveyedWalls && st.detailedRain && !st.podiumBoot && !st.behind, () => ensureRunoff(st))
  schedule(() => st.gtaoWanted && !st.behind, () => ensureGtaoSize(st, st.gtaoMax[0], st.gtaoMax[1]))
  schedule(needsLighting, () => ensureHalfGbuf(st))
  schedule(needsVoxelizer, () => ensureVoxelizer(st))
  schedule(needsSplit, () => ensureReflPipelines(st))
  schedule(() => needsSplit() && (!paced || st.day < 0.35 || lightsNow(st) > 0 || st.screen.up > 0), () => ensureReflNightPipelines(st))

  const plain = () => !st.bootMirrorsOnly || !st.mirrorsEnabled
  for (const mirrors of [true, false]) {
    schedule(() => mirrors ? st.mirrorsEnabled : plain(), () => {
      const hasFar = st.farMap[3] > 0
      if (!mirrors && !hasFar && st.mirrorsEnabled) return
      warmVis(st, mirrors, hasFar, st.under)
      if (mirrors === st.mirrorsEnabled && st.foliageWarpEnabled && !st.fastShadeOn && !st.under) {
        warmVis(st, mirrors, hasFar, st.under, true)
      }
    })
  }
  schedule(() => st.sparseVisOn && !st.under && st.mirrorsEnabled, () => warmSparseVis(st, true, st.farMap[3] > 0, st.under))
  schedule(() => st.sparseVisOn && !st.under && plain(), () => warmSparseVis(st, false, st.farMap[3] > 0, st.under))
  if (!st.behind && !st.podiumBoot) {
    if (paced) {
      schedule(() => true, () => warmActiveShadeVariants(st, 'current'))
      schedule(() => st.giOn && !st.fastShadeOn, () => warmActiveShadeVariants(st, 'lighting'))
      schedule(() => true, () => warmActiveShadeVariants(st, 'alternate'))
    } else warmActiveShadeVariants(st)
    // Keep the two heavy compiles in separate paced steps. The variant cache
    // reuses any that the active lighting path already requested.
    for (const useGi of [false, true]) {
      schedule(() => needsSplit() && st.giOn && !st.fastShadeOn && preferClusteredLights(st),
        () => warmNightClusterFallback(st, useGi))
    }
  }
  return steps
}

export function warmSecondarySteps(st: MarchState) { return secondary(st, true) }
export function warmSecondary(st: MarchState) { secondary(st, false) }

export function destroyMarcher(st: MarchState) {
  if (st.marchDestroyed) return
  st.marchDestroyed = true
  st.shadePipelines.clear()
  st.shadeClassPipelines.clear()
  st.shadeClassCompileByVariant.clear()
  st.lastClassCompileKey = ''
  st.visPipelines.clear()
  st.sparsePipelines.clear()
  st.reshadeGen++
  st.gtaoGen++
  st.envProbeResize++
  const safe = (fn: () => void) => { try { fn() } catch { /* already destroyed or device lost */ } }
  safe(() => st.marchGraph.destroy())
  safe(() => st.gtaoPass?.destroy()); st.gtaoPass = null
  safe(() => st.voxelizer?.destroy()); st.voxelizer = null
  safe(() => st.ownedDecals?.destroy()); st.ownedDecals = null
  safe(() => st.ownedDynamicSbv?.destroy()); st.ownedDynamicSbv = null
  st.extDynamicSbv = null
  st.extPhase6Gi = null
  safe(() => st.envProbe?.destroy()); st.envProbe = null
  safe(() => st.pendingEnvProbe?.destroy()); st.pendingEnvProbe = null
  safe(() => st.photoPass?.destroy()); st.photoPass = null
  safe(() => st.waterCausticsFeed?.destroy()); st.waterCausticsFeed = null
  for (const tile of st.sunTiles) safe(() => tile.buffer.destroy())
  safe(() => st.sunMaps.destroy?.())
  safe(() => st.sunSwap?.destroy()); st.sunSwap = null
  safe(() => st.localLights.destroy?.())
  safe(() => st.tubeLights.destroy())
  safe(() => st.knobs.buffer.destroy())
  safe(() => st.auxCache.destroyAll((gone) => {
    safe(() => gone.panes.destroy())
    safe(() => gone.velocity.destroy())
    safe(() => gone.visNormal.destroy())
  }))
  for (const tex of new Set([
    st.gtaoFallbackTex, st.reflFallbackTex, st.zeroHalfTex, st.zeroHalfArrayTex, st.restirPackedTex, st.beamTex, st.vis0Tex, st.vis1Tex,
    st.vis0CoarseTex, st.vis1CoarseTex, st.halfDepthTex, st.halfDepthFloatTex, st.halfVelTex, st.halfMatTex, st.halfAlbedoTex,
    st.reflHalfGeomFallbackTex, st.reflHalfVelFallbackTex, st.reflHalfMatFallbackTex, st.reflHalfDepthFallbackTex,
    st.screenTexture, st.clusterFallbackGoboTex, st.dynShadowFallbackTex, st.skyViewFallbackTex,
    st.skyAerialFallbackTex, st.wireShadowFallbackTex, st.volCloudsFallbackTex, st.groundTrailFallbackTex, st.windFallbackTex, st.treeVeilFallbackTex,
    st.pointTexture, st.pointDepthTex, st.photoScratchTex, st.photoScratchDepth,
    ...(st.reflHistTex ?? []), ...(st.reflMetaTex ?? []),
  ])) {
    if (tex) safe(() => tex.destroy())
  }
  st.runoff?.destroy()
  st.fallbackWaterMap.destroy()
  for (const buf of [
    st.globals, st.looks, st.traceParams, st.shadeExtra, st.roadBuffer, st.marksBuffer,
    st.clusterFallbackParams, st.clusterFallbackLights, st.clusterFallbackGrid, st.clusterFallbackIndices, st.clusterFallbackGobos,
    st.dynShadowFallbackUniform, st.waterCausticsFallbackBuf, st.wireShadowFallbackUniform, st.brickSurfaceFallbackBuf, st.windFallbackUniform,
    st.skyShFallbackBuf, st.edgeArgsResetBuf, st.edgeArgsBuf, st.edgeListBuf, st.laterBuf, st.againBuf, st.laterResetBuf, st.laterNoneBuf, st.nearBuf, st.nearResetBuf, st.nearNoneBuf, st.edgeArgsReadBuf,
    st.reflParamsBuf, st.reflArgsResetBuf, st.reflArgsBuf, st.reflListBuf, st.reflNoListBuf, st.reflArgsReadBuf,
    st.tileArgsResetBuf, st.tileArgsBuf, st.tileArgsReadBuf, st.tileListsBuf, st.tileGridBuf, st.tileGridReadBuf, st.tileNoListBuf, st.tileListsDummyBuf, st.pointRead,
  ]) {
    if (buf) safe(() => buf.destroy())
  }
}

/** `Marcher.setTreeVeil`. `drawMarch` tells every view that there is no veil; this tells the frame just recorded otherwise. */
export function setTreeVeil(st: MarchState, veil: TreeVeil | null): boolean {
  if (st.marchDestroyed) return false
  const bound = bindTreeVeil(st, veil?.view ?? null)
  if (!veil || !st.hasCompute) return false
  veil.followEdits(st.world)
  veil.upload(st.device.queue)
  if (bound) st.device.queue.writeBuffer(st.traceParams, TRACE_PARAMS_VEIL_AT, veil.uniformWords(st.fineScale))
  return bound
}

export async function setEnvProbeSize(st: MarchState, size: EnvProbeSize) {
  if (st.marchDestroyed) return null
  if (!isEnvProbeSize(size)) throw new Error(`env probe size must be 64, 128 or 256 (got ${String(size)})`)
  st.requestedEnvProbeSize = size
  if (st.reflLoading) await st.reflLoading
  if (st.marchDestroyed || !st.envProbe || !st.hasCompute) return null
  // Every call takes a ticket, so an in-flight build from an earlier call never lands over a later one.
  const ticket = ++st.envProbeResize
  const current = st.pendingEnvProbe ?? st.envProbe
  if (current.size === size) return size
  const next = await createEnvProbe(st.device, envProbeOpts(st, size))
  // A later resize or destroy() won the race; drop this one.
  if (st.marchDestroyed || ticket !== st.envProbeResize) { next.destroy(); return (st.pendingEnvProbe ?? st.envProbe)?.size ?? null }
  st.pendingEnvProbe?.destroy()
  st.pendingEnvProbe = next
  return size
}

export function updateEnvProbe(st: MarchState, encoder: GPUCommandEncoder, worldPos: readonly [number, number, number], opts?: { cameraCut?: boolean; fog?: number; shadows?: boolean; podiumDarkroom?: boolean; timing?: GPUComputePassTimestampWrites; }) {
  adoptPendingEnvProbe(st)
  if (opts?.podiumDarkroom || !st.hasCompute) return null
  const useNight = lightsNow(st) > 0 || st.screen.up > 0
  if (!st.envProbe) {
    if (st.secondaryWarmStarted && st.splitReflOn && !st.behind) ensureReflPipelines(st)
    return null
  }
  if (useNight && !st.envProbeNightPipe && st.secondaryWarmStarted) ensureReflNightPipelines(st)
  const pipe = useNight ? st.envProbeNightPipe : st.envProbeDayPipe
  if (!pipe) return null
  if (!st.reflWorldBind0) st.reflWorldBind0 = makeReflWorldBind0(st)
  if (!st.reflSkyBind2) st.reflSkyBind2 = makeReflSkyBind2(st)
  if (!st.envProbeBind1) {
    st.envProbeBind1 = st.device.createBindGroup({
      label: 'march-env-probe-bg1',
      layout: st.envProbeLayout1,
      entries: [
        { binding: 1, resource: { buffer: st.shadeExtra } },
        { binding: 14, resource: { buffer: st.envProbe.paramsBuffer } },
        { binding: 15, resource: st.envProbe.mip0StorageView },
      ],
    })
  }
  const fogLvl = Math.max(st.fog, opts?.fog ?? 0)
  const liftedPos: [number, number, number] = [worldPos[0], worldPos[1] + ENV_PROBE_LIFT_CELLS, worldPos[2]]
  const plan = st.envProbe.plan({
    worldPos: liftedPos,
    anchor: st.lastDrawAnchor,
    fineScale: st.fineScale,
    cameraCut: Boolean(opts?.cameraCut),
    sunDir: st.sunMaps.s,
    day: st.day,
    fog: fogLvl,
    rain: st.rain,
    cloud: st.cloud,
  })
  const fogLit = 0.16 + 0.84 * st.day
  const fogTint: [number, number, number] = [0.68 * fogLit, 0.74 * fogLit, 0.82 * fogLit]
  paceRan(PACE_GPU_ENV_PROBE); if (plan.isWarmup) mark(ENV_PROBE_WARMUP)
  st.envProbe.writeParams(plan.originAnchorRel, plan.faceStart, plan.faceCount, opts?.shadows !== false, fogLvl, fogTint)
  const pass = encoder.beginComputePass({ label: 'march-env-probe-trace', timestampWrites: opts?.timing })
  pass.setPipeline(pipe)
  pass.setBindGroup(0, st.reflWorldBind0)
  pass.setBindGroup(1, st.envProbeBind1)
  pass.setBindGroup(2, st.reflSkyBind2)
  pass.dispatchWorkgroups(st.envProbe.size >> 3, st.envProbe.size >> 3, plan.faceCount)
  pass.end()
  st.envProbe.prefilterMips(encoder, plan.faceCount)
  return { texture: st.envProbe.cubeView, sampler: st.envProbe.sampler, maxMip: st.envProbe.mips - 1, stats: st.envProbe.stats }
}

export function setExternalPasses(st: MarchState, ext: MarcherExternalPasses) {
  let changedBind3 = false
  if (ext.dynShadows !== undefined && ext.dynShadows !== st.extDynShadows) {
    st.extDynShadows = ext.dynShadows ?? null
    changedBind3 = true
  }
  if (ext.catenaryWires !== undefined && ext.catenaryWires !== st.extCatenaryWires) {
    st.extCatenaryWires = ext.catenaryWires ?? null
    changedBind3 = true
  }
  if (ext.skyLut !== undefined && ext.skyLut !== st.extSkyLut) {
    st.extSkyLut = ext.skyLut ?? null
    changedBind3 = true
    if (st.reflSkyBind2) st.reflSkyBind2 = makeReflSkyBind2(st)
  }
  if (ext.volClouds !== undefined && ext.volClouds !== st.extVolClouds) {
    st.extVolClouds = ext.volClouds ?? null
    changedBind3 = true
  }
  if (ext.groundTrails !== undefined && ext.groundTrails !== st.extGroundTrails) {
    st.extGroundTrails = ext.groundTrails ?? null
    changedBind3 = true
  }
  if (ext.brickSurface !== undefined && ext.brickSurface !== st.extBrickSurface) {
    st.extBrickSurface = ext.brickSurface ?? null
    changedBind3 = true
  }
  if (ext.windField !== undefined && ext.windField !== st.extWindField) {
    st.extWindField = ext.windField ?? null
    invalidateVisBind0(st)
    if (st.extWindField && st.foliageWarpEnabled && !st.fastShadeOn && st.secondaryWarmStarted && !st.behind) {
      warmVis(st, st.warmMirrors, st.farMap[3] > 0, st.under, true)
    }
  }
  if (changedBind3) invalidateShadeBind3(st)
  let changedBind1 = false
  if (ext.gi !== undefined && ext.gi !== st.extGi) {
    st.extGi = ext.gi ?? null
    st.boundGiView = st.extGi?.giView ?? st.zeroHalfView
    changedBind1 = true
    if (st.extGi && !st.behind) {
      ensureHalfGbuf(st)
      if (!st.voxelizer) ensureVoxelizer(st)
    }
    if (st.extGi && st.voxelizer && !st.behind && !st.fastShadeOn) {
      const m = st.mirrorsEnabled
      warmShade(st, { mirrors: m, useGi: true })
      if (st.secondaryWarmStarted) {
        const useCluster = preferClusteredLights(st)
        warmShade(st, { mirrors: m, night: true, useCluster, useGi: true })
        if (expectLocalOcc(st)) {
          warmShade(st, { mirrors: m, night: true, occ: true, useCluster, useGi: true })
        }
      }
    }
  }
  if (ext.phase6Gi !== undefined) {
    // QUARANTINED POST-V1 (#1875): keep default v1 paths isolated from inactive Phase 6 controllers.
    const activeP6 = ext.phase6Gi?.isActive ? ext.phase6Gi : null
    const leftP6 = !activeP6 && Boolean(st.extPhase6Gi)
    st.extPhase6Gi = activeP6
    const nextGiView = activeP6?.giView ?? (st.extGi?.giView ?? st.zeroHalfView)
    if (nextGiView !== st.boundGiView) {
      st.boundGiView = nextGiView
      changedBind1 = true
    }
    // Its half G-buffer is the render pass's; the frames after it go back to the compute one.
    if ((activeP6 || leftP6) && !st.behind) ensureHalfGbuf(st)
  }
  if (ext.restir !== undefined && ext.restir !== st.extRestir) {
    st.extRestir = ext.restir ?? null
    st.boundRestirView = st.extRestir && st.restirPackedView ? st.restirPackedView : st.zeroHalfArrayView
    changedBind1 = true
    if (st.extRestir && !st.behind) ensureHalfGbuf(st)
    if (st.extRestir && !st.behind && !st.fastShadeOn && (lightsNow(st) > 0 || st.secondaryWarmStarted)) {
      const hasGi = Boolean(st.giOn || (st.extGi && st.voxelizer))
      warmShade(st, { mirrors: st.mirrorsEnabled, night: true, occ: hasGi, useCluster: preferClusteredLights(st), useGi: hasGi, useRestir: true })
    }
  }
  if (ext.glow !== undefined) {
    st.extGlow = ext.glow ?? null
    if (st.extGlow && (st.lookTheme !== 'natural' || st.motionBlurStrength > 0 || st.dofSettings?.enabled)) {
      void st.extGlow.warmLook()
    }
  }
  if (ext.taa !== undefined) {
    st.extTaa = ext.taa ?? null
  }
  if (ext.froxelFog !== undefined) st.extFroxelFog = ext.froxelFog ?? null
  if (ext.rewind !== undefined) st.extRewind = ext.rewind ?? null
  if (ext.voxelBvh !== undefined) st.extVoxelBvh = ext.voxelBvh ?? null
  if (ext.dynamicSbv !== undefined) st.extDynamicSbv = ext.dynamicSbv ?? null
  if (ext.decalSystem !== undefined) st.extDecals = ext.decalSystem ?? null
  if (ext.sdfSculpt !== undefined) st.self.setSdfSculpt(ext.sdfSculpt ?? null)
  if (changedBind1) rebuildShadeBind1(st)
}

export function updateFroxelFog(st: MarchState, encoder: GPUCommandEncoder, params: Omit<FroxelFogUpdateParams, "orographic"> & { orographic?: FroxelOrographicParams; }) {
  if (!st.extFroxelFog) return false
  paceRan(PACE_GPU_FROXEL)
  let sunMapParam: FroxelSunMapParams | undefined = params.sunMap ?? undefined
  if (!sunMapParam && params.sunMap === undefined && !params.sunShadowMap && st.maps && st.sunMaps.s[1] > 0.04) {
    const tilesSide = SUN_SIDE / SUN_TILE
    const needTiles = Math.max(1, (2 * SUN_AROUND + 1) * (2 * SUN_AROUND + 1) - 8)
    const countBits = (arr: Uint32Array): number => {
      let total = 0
      for (let i = 0; i < arr.length; i++) {
        let v = arr[i]
        v = v - ((v >>> 1) & 0x55555555)
        v = (v & 0x33333333) + ((v >>> 2) & 0x33333333)
        total += (((v + (v >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24
      }
      return total
    }
    const maxLvl = st.world.levels.length - 1
    const tryLevels = tilesSide >= 16 ? [Math.min(3, maxLvl), Math.min(4, maxLvl)] : [Math.min(4, maxLvl), Math.min(3, maxLvl)]
    for (const lvl of tryLevels) {
      const told = st.sunMaps.tell(lvl, st.lastAnchor)
      if (countBits(told.drawn) >= needTiles) {
        const texel = 1 << lvl
        const ex = params.view.eye[0], ey = params.view.eye[1], ez = params.view.eye[2]
        const su = st.sunMaps.u, sv = st.sunMaps.v, sd = st.sunMaps.s
        const eyeU = (((ex * su[0] + ey * su[1] + ez * su[2]) / texel) % SUN_SIDE + SUN_SIDE) % SUN_SIDE
        const eyeV = (((ex * sv[0] + ey * sv[1] + ez * sv[2]) / texel) % SUN_SIDE + SUN_SIDE) % SUN_SIDE
        const eyeS = ex * sd[0] + ey * sd[1] + ez * sd[2]
        sunMapParam = {
          view: st.sunMaps.layers[lvl],
          u: su,
          v: sv,
          dir: sd,
          texel,
          sunSide: SUN_SIDE,
          sunAroundTexels: SUN_AROUND * SUN_TILE - 2,
          eyeU,
          eyeV,
          eyeS,
          minVisibility: 0.14,
        }
        break
      }
    }
  }
  st.extFroxelFog.update(encoder, {
    ...params,
    orographic: params.orographic ?? st.orographicFog ?? undefined,
    sunMap: sunMapParam,
  })
  return true
}
