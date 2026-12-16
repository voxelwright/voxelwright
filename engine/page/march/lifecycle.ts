// What changes over the marcher's life: reshading, the secondary warm-up, external passes, the env probe, froxel fog and destroy (#1603).
import type { MarchState } from './state.ts'
import { SUN_COMPUTE_ON, BEAM_ON } from './config.ts'
import { lightsNow } from './globals.ts'
import { buildModules, defaultSplitRefl, shading, makeBeamPipeline, makeVisPodiumPipeline, makeVisPipeline, makeReflClassifyPipeline, makeReflTracePipeline, makeReflDenoisePipeline, makeEnvProbePipeline, visKeyOf, warmSparseVis, shadeKeyOf, warmShadeWith, ensureBeam, ensureHalfGbuf, ensureVoxelizer, ensureReflPipelines, ensureReflNightPipelines, warmVis, envProbeOpts, adoptPendingEnvProbe, warmShade, defaultUseGtao, preferClusteredLights, expectLocalOcc } from './pipelines.ts'
import { sunning, makeSunUpdater, makeSunBind0 } from './sun-tiles.ts'
import { makeBeamBind0, makeVisBind0, makeShadeBind0, makeReflWorldBind0, ensureRunoff, ensureGtaoSize, makeReflSkyBind2, invalidateVisBind0, invalidateShadeBind3, rebuildShadeBind1 } from './resources.ts'
import { type EnvProbeSize, isEnvProbeSize, createEnvProbe, ENV_PROBE_LIFT_CELLS } from '../env-probe.ts'
import { paceRan, PACE_GPU_ENV_PROBE, mark, ENV_PROBE_WARMUP, PACE_GPU_FROXEL } from '../pace-probe.ts'
import type { MarcherExternalPasses } from './types.ts'
import type { FroxelFogUpdateParams, FroxelOrographicParams, FroxelSunMapParams } from '../froxel-fog.ts'
import { SUN_SIDE, SUN_TILE, SUN_AROUND } from '../sun.ts'

export async function reshade(st: MarchState, change: (wgsl: string) => string, changeTrace?: ((wgsl: string) => string)) {
  const began = performance.now()
  const gen = ++st.reshadeGen
  const wantSunRender = !st.hasCompute || !SUN_COMPUTE_ON || st.sunPipeline !== null
  const wantPodium = st.visPodiumPipeline !== null
  const wantRefl = st.reflModNow !== null || st.reflClassifyPipe !== null || st.splitReflOn
  const wantReflNight = wantRefl && (st.day < 0.35 || lightsNow(st) > 0 || st.screen.up > 0 || st.reflTraceNightPipe !== null || st.envProbeNightPipe !== null)
  const nextMods = await buildModules(st, change, changeTrace, {
    all: false,
    sunRender: wantSunRender,
    beam: BEAM_ON && st.beamPipeline !== null,
    visPodium: wantPodium,
    halfGbuf: false,
    refl: wantRefl,
  })
  const compiled = performance.now() - began
  const useGtaoDefault = st.gtaoWanted && st.gtaoPass !== null
  const useSplitDefault = defaultSplitRefl(st, true)
  const [[nextMirrors, nextPlain], nextSun, nextBeam, nextVisPodium, nextVisPlain, nextVisMirrors, nextReflCls, nextReflDay, nextReflNight, nextReflDen, nextEnvDay, nextEnvNight, nextSunUpdater] = await Promise.all([
    shading(st, nextMods.shadeMod, false, useGtaoDefault, useSplitDefault),
    nextMods.sunMod ? sunning(st, nextMods.sunMod) : Promise.resolve(null),
    makeBeamPipeline(st, nextMods.beamMod),
    makeVisPodiumPipeline(st, nextMods.visPodiumMod),
    makeVisPipeline(st, nextMods.visMod, false, false, false),
    makeVisPipeline(st, nextMods.visMod, true, false, false),
    makeReflClassifyPipeline(st, nextMods.reflMod),
    makeReflTracePipeline(st, nextMods.reflMod, false),
    wantReflNight ? makeReflTracePipeline(st, nextMods.reflMod, true) : Promise.resolve(null),
    makeReflDenoisePipeline(st, nextMods.reflMod),
    makeEnvProbePipeline(st, nextMods.reflMod, false),
    wantReflNight ? makeEnvProbePipeline(st, nextMods.reflMod, true) : Promise.resolve(null),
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
  st.reflTraceDayPipe = nextReflDay
  st.reflTraceNightPipe = nextReflNight
  st.reflDenoisePipe = nextReflDen
  st.envProbeDayPipe = nextEnvDay
  st.envProbeNightPipe = nextEnvNight
  st.envProbe?.invalidate()
  st.reflNeedsReset = true
  if (nextSunUpdater) { st.sunUpdater?.destroy(); st.sunUpdater = nextSunUpdater }
  st.visPipelines.clear()
  st.visMaking.clear()
  st.visCoarsePipelines.clear()
  st.visFlatPipelines.clear()
  st.visEdgePipelines.clear()
  st.visSparseMaking.clear()
  if (nextVisPlain) st.visPipelines.set(visKeyOf(st, false, false, false), nextVisPlain)
  if (nextVisMirrors) st.visPipelines.set(visKeyOf(st, true, false, false), nextVisMirrors)
  if (st.sparseVisOn) {
    warmSparseVis(st, false, false, false)
    warmSparseVis(st, true, false, false)
  }
  st.shadePipelines.clear()
  st.diveWarmFormat = undefined
  st.shadeMaking.clear()
  st.coldShadeToken++
  st.coldShadePending = false
  st.lastDrawnShade = null
  if (nextPlain) st.shadePipelines.set(shadeKeyOf(st, false, false, false, false, false, st.format, false, useGtaoDefault), nextPlain)
  if (nextMirrors) st.shadePipelines.set(shadeKeyOf(st, true, false, false, false, false, st.format, false, useGtaoDefault, false, false, false, useSplitDefault), nextMirrors)
  st.mirrorsStarted = true
  st.mirrorsReady = true
  st.beamBind0 = makeBeamBind0(st)
  st.visBind0 = makeVisBind0(st)
  st.shadeBind0 = makeShadeBind0(st)
  st.sunBind0 = makeSunBind0(st)
  if (st.reflWorldBind0) st.reflWorldBind0 = makeReflWorldBind0(st)
  return { compiled, ms: performance.now() - began }
}

export function warmSecondarySteps(st: MarchState) {
  if (st.secondaryWarmStarted) return []
  st.secondaryWarmStarted = true
  const wait = () => st.self.whenWarm()
  if (!st.hasCompute) {
    if (st.mirrorsEnabled && !st.mirrorsReady && !st.behind) {
      return [async () => {
        st.mirrorsStarted = true
        warmShadeWith(st, true, false, false, st.under, false, () => { st.mirrorsReady = true }, st.format, false, false, false, false, false, false)
        await wait()
      }]
    }
    return []
  }
  const steps: (() => Promise<void>)[] = []
  if (!st.podiumBoot) steps.push(async () => { ensureBeam(st); await wait() })
  if (st.world.options.surveyedWalls && st.detailedRain && !st.podiumBoot && !st.behind) {
    steps.push(async () => { ensureRunoff(st); await st.runoffLoading })
  }
  const targetGtao = st.gtaoWanted && !st.behind
  const targetSplit = defaultSplitRefl(st, true)
  if (targetGtao) steps.push(async () => { ensureGtaoSize(st, st.gtaoMax[0], st.gtaoMax[1]); await wait() })
  if ((st.giOn || st.extGi || st.extRestir) && !st.behind) steps.push(async () => { ensureHalfGbuf(st); await wait() })
  if ((st.giOn || st.extGi) && !st.behind) steps.push(async () => { ensureVoxelizer(st); await wait() })
  if (st.splitReflOn && st.mirrorsEnabled && !st.behind) {
    steps.push(async () => { ensureReflPipelines(st); await wait() })
    if (st.day < 0.35 || lightsNow(st) > 0 || st.screen.up > 0) {
      steps.push(async () => { ensureReflNightPipelines(st); await wait() })
    }
  }
  const wantMirrors = st.mirrorsEnabled
  if (wantMirrors) {
    steps.push(async () => {
      const hasFar = st.farMap[3] > 0
      warmVis(st, true, hasFar, st.under)
      if (st.foliageWarpEnabled && !st.fastShadeOn && !st.under) {
        warmVis(st, true, hasFar, st.under, true)
      }
      await wait()
    })
  }
  if (!st.bootMirrorsOnly || !wantMirrors) {
    steps.push(async () => {
      const hasFar = st.farMap[3] > 0
      if (hasFar || !wantMirrors) {
        warmVis(st, false, hasFar, st.under)
        if (!wantMirrors && st.foliageWarpEnabled && !st.fastShadeOn && !st.under) {
          warmVis(st, false, hasFar, st.under, true)
        }
        await wait()
      }
    })
  }
  if (st.sparseVisOn && !st.under) {
    if (wantMirrors) steps.push(async () => { warmSparseVis(st, true, st.farMap[3] > 0, st.under); await wait() })
    if (!st.bootMirrorsOnly || !wantMirrors) {
      steps.push(async () => { warmSparseVis(st, false, st.farMap[3] > 0, st.under); await wait() })
    }
  }
  if (!st.behind && !st.podiumBoot) {
    const activeSplit = wantMirrors && targetSplit
    const onMirrors = wantMirrors ? () => { st.mirrorsReady = true } : undefined
    steps.push(async () => {
      if (wantMirrors) st.mirrorsStarted = true
      const wantNightNow = lightsNow(st) > 0 || st.screen.up > 0 || st.localLights.count > 0
      const useCluster = wantNightNow && preferClusteredLights(st)
      const wantOcc = wantNightNow && expectLocalOcc(st)
      // Warm the active lighting mode first so night boots never block behind a daytime shade compile.
      warmShadeWith(st, wantMirrors, false, wantNightNow, st.under, wantOcc, onMirrors, st.format, false, targetGtao, useCluster, false, false, activeSplit)
      await wait()
    })
    if (st.giOn && !st.fastShadeOn) {
      steps.push(async () => {
        const wantNightNow = lightsNow(st) > 0 || st.screen.up > 0 || st.localLights.count > 0
        const useCluster = wantNightNow && preferClusteredLights(st)
        const useRestir = wantNightNow && Boolean(st.extRestir || st.restirExpected)
        warmShadeWith(st, wantMirrors, false, wantNightNow, st.under, false, onMirrors, st.format, false, targetGtao, useCluster, true, false, activeSplit)
        if (useRestir) {
          warmShadeWith(st, wantMirrors, false, true, st.under, true, onMirrors, st.format, false, targetGtao, useCluster, true, true, activeSplit)
        }
        await wait()
      })
    }
    steps.push(async () => {
      const wantNightNow = lightsNow(st) > 0 || st.screen.up > 0 || st.localLights.count > 0
      if (wantNightNow) {
        warmShadeWith(st, wantMirrors, false, false, st.under, false, onMirrors, st.format, false, targetGtao, false, false, false, activeSplit)
        await wait()
      } else {
        const useCluster = preferClusteredLights(st)
        const wantOcc = expectLocalOcc(st)
        warmShadeWith(st, wantMirrors, false, true, st.under, wantOcc, onMirrors, st.format, false, targetGtao, useCluster, false, false, activeSplit)
        if (wantOcc) {
          warmShadeWith(st, wantMirrors, false, true, st.under, false, onMirrors, st.format, false, targetGtao, useCluster, false, false, activeSplit)
        }
        if (st.giOn && !st.fastShadeOn) {
          warmShadeWith(st, wantMirrors, false, true, st.under, false, onMirrors, st.format, false, targetGtao, useCluster, true, false, activeSplit)
          if (wantOcc) {
            warmShadeWith(st, wantMirrors, false, true, st.under, true, onMirrors, st.format, false, targetGtao, useCluster, true, false, activeSplit)
          }
        }
        if (!st.fastShadeOn && (st.extRestir || st.restirExpected)) {
          warmShadeWith(st, wantMirrors, false, true, st.under, st.giOn, onMirrors, st.format, false, targetGtao, useCluster, st.giOn, true, activeSplit)
        }
        await wait()
      }
    })
  }
  return steps
}

export function warmSecondary(st: MarchState) {
  if (st.secondaryWarmStarted) return
  st.secondaryWarmStarted = true
  if (!st.hasCompute) {
    if (st.mirrorsEnabled && !st.mirrorsReady && !st.behind) {
      st.mirrorsStarted = true
      warmShadeWith(st, true, false, false, st.under, false, () => { st.mirrorsReady = true }, st.format, false, false, false, false, false, false)
    }
    return
  }
  if (!st.podiumBoot) ensureBeam(st)
  if (st.world.options.surveyedWalls && st.detailedRain && !st.podiumBoot && !st.behind) ensureRunoff(st)
  const wantMirrors = st.mirrorsEnabled
  const targetGtao = st.gtaoWanted && !st.behind
  const targetSplit = wantMirrors && defaultSplitRefl(st, true)
  if (targetGtao) ensureGtaoSize(st, st.gtaoMax[0], st.gtaoMax[1])
  if ((st.giOn || st.extGi || st.extRestir) && !st.behind) ensureHalfGbuf(st)
  if ((st.giOn || st.extGi) && !st.behind) ensureVoxelizer(st)
  if (st.splitReflOn && wantMirrors && !st.behind) {
    ensureReflPipelines(st)
    ensureReflNightPipelines(st)
  }
  const hasFar = st.farMap[3] > 0
  if (wantMirrors) {
    warmVis(st, true, hasFar, st.under)
    if (st.foliageWarpEnabled && !st.fastShadeOn && !st.under) {
      warmVis(st, true, hasFar, st.under, true)
    }
  }
  if (!wantMirrors || (hasFar && !st.bootMirrorsOnly)) {
    warmVis(st, false, hasFar, st.under)
    if (!wantMirrors && st.foliageWarpEnabled && !st.fastShadeOn && !st.under) {
      warmVis(st, false, hasFar, st.under, true)
    }
  }
  if (st.sparseVisOn && !st.under) {
    if (wantMirrors) warmSparseVis(st, true, hasFar, st.under)
    if (!wantMirrors || !st.bootMirrorsOnly) warmSparseVis(st, false, hasFar, st.under)
  }
  if (!st.behind && !st.podiumBoot) {
    if (wantMirrors) st.mirrorsStarted = true
    const onMirrors = wantMirrors ? () => { st.mirrorsReady = true } : undefined
    const useCluster = preferClusteredLights(st)
    const wantOcc = expectLocalOcc(st)
    warmShadeWith(st, wantMirrors, false, false, st.under, false, onMirrors, st.format, false, targetGtao, false, false, false, targetSplit)
    if (st.giOn && !st.fastShadeOn) {
      warmShadeWith(st, wantMirrors, false, false, st.under, false, onMirrors, st.format, false, targetGtao, false, true, false, targetSplit)
    }
    // Warm ONLY the active local-light night path (clustered when compute+clustered is active/expected;
    // never the brute-force USE_CLUSTER_LIGHTS=0 night loop or unused LOCAL_OCCLUDE=1, #1796).
    warmShadeWith(st, wantMirrors, false, true, st.under, wantOcc, onMirrors, st.format, false, targetGtao, useCluster, false, false, targetSplit)
    if (wantOcc) {
      warmShadeWith(st, wantMirrors, false, true, st.under, false, onMirrors, st.format, false, targetGtao, useCluster, false, false, targetSplit)
    }
    if (st.giOn && !st.fastShadeOn) {
      // Covers night frames with GI active and 0 local lights (wantOcc=false, runRestir=false) (#1796).
      warmShadeWith(st, wantMirrors, false, true, st.under, false, onMirrors, st.format, false, targetGtao, useCluster, true, false, targetSplit)
      if (wantOcc) {
        warmShadeWith(st, wantMirrors, false, true, st.under, true, onMirrors, st.format, false, targetGtao, useCluster, true, false, targetSplit)
      }
    }
    if (!st.fastShadeOn && (st.extRestir || st.restirExpected)) {
      warmShadeWith(st, wantMirrors, false, true, st.under, st.giOn, onMirrors, st.format, false, targetGtao, useCluster, st.giOn, true, targetSplit)
    }
  }
}

export function destroyMarcher(st: MarchState) {
  if (st.marchDestroyed) return
  st.marchDestroyed = true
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
  safe(() => st.localLights.destroy?.())
  safe(() => st.tubeLights.destroy())
  safe(() => st.knobs.buffer.destroy())
  safe(() => st.auxCache.destroyAll((gone) => {
    safe(() => gone.panes.destroy())
    safe(() => gone.velocity.destroy())
    safe(() => gone.visNormal.destroy())
  }))
  for (const tex of [
    st.gtaoFallbackTex, st.reflFallbackTex, st.zeroHalfTex, st.zeroHalfArrayTex, st.restirPackedTex, st.beamTex, st.vis0Tex, st.vis1Tex,
    st.vis0CoarseTex, st.vis1CoarseTex, st.halfDepthTex, st.halfVelTex, st.halfMatTex, st.halfAlbedoTex,
    st.screenTexture, st.clusterFallbackGoboTex, st.dynShadowFallbackTex, st.skyViewFallbackTex,
    st.skyAerialFallbackTex, st.wireShadowFallbackTex, st.volCloudsFallbackTex, st.groundTrailFallbackTex, st.windFallbackTex,
    st.pointTexture, st.pointDepthTex, st.photoScratchTex, st.photoScratchDepth,
    ...(st.reflHistTex ?? []), ...(st.reflMetaTex ?? []),
  ]) {
    if (tex) safe(() => tex.destroy())
  }
  st.runoff?.destroy()
  st.fallbackWaterMap.destroy()
  for (const buf of [
    st.globals, st.looks, st.traceParams, st.shadeExtra, st.roadBuffer, st.marksBuffer,
    st.clusterFallbackParams, st.clusterFallbackLights, st.clusterFallbackGrid, st.clusterFallbackIndices, st.clusterFallbackGobos,
    st.dynShadowFallbackUniform, st.waterCausticsFallbackBuf, st.wireShadowFallbackUniform, st.brickSurfaceFallbackBuf, st.windFallbackUniform,
    st.skyShFallbackBuf, st.edgeArgsResetBuf, st.edgeArgsBuf, st.edgeListBuf, st.edgeArgsReadBuf,
    st.reflParamsBuf, st.reflArgsResetBuf, st.reflArgsBuf, st.reflListBuf, st.reflArgsReadBuf, st.pointRead,
  ]) {
    if (buf) safe(() => buf.destroy())
  }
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
      warmVis(st, st.mirrorsReady, st.farMap[3] > 0, st.under, true)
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
      warmShade(st, m, false, false, st.under, false, undefined, st.format, false, defaultUseGtao(st), false, true, false)
      if (st.secondaryWarmStarted) {
        const useCluster = preferClusteredLights(st)
        warmShade(st, m, false, true, st.under, false, undefined, st.format, false, defaultUseGtao(st), useCluster, true, false)
        if (expectLocalOcc(st)) {
          warmShade(st, m, false, true, st.under, true, undefined, st.format, false, defaultUseGtao(st), useCluster, true, false)
        }
      }
    }
  }
  if (ext.phase6Gi !== undefined) {
    st.extPhase6Gi = ext.phase6Gi ?? null
    const nextGiView = (st.extPhase6Gi?.isActive && st.extPhase6Gi.giView)
      ? st.extPhase6Gi.giView
      : (st.extGi?.giView ?? st.zeroHalfView)
    if (nextGiView !== st.boundGiView) {
      st.boundGiView = nextGiView
      changedBind1 = true
    }
    if (st.extPhase6Gi?.isActive && !st.behind) ensureHalfGbuf(st)
  }
  if (ext.restir !== undefined && ext.restir !== st.extRestir) {
    st.extRestir = ext.restir ?? null
    st.boundRestirView = st.extRestir && st.restirPackedView ? st.restirPackedView : st.zeroHalfArrayView
    changedBind1 = true
    if (st.extRestir && !st.behind) ensureHalfGbuf(st)
    if (st.extRestir && !st.behind && !st.fastShadeOn && (lightsNow(st) > 0 || st.secondaryWarmStarted)) {
      const hasGi = Boolean(st.giOn || (st.extGi && st.voxelizer))
      warmShade(st, st.mirrorsEnabled, false, true, st.under, hasGi, undefined, st.format, false, defaultUseGtao(st), preferClusteredLights(st), hasGi, true)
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
