// One frame of the march (`Marcher.draw`, #1603): beam, visibility, half-res lighting, reflections, shading and overlays, on a render graph.
import type { MarchState } from './state.ts'
import { type Target, viewProjection, NEAR, FAR } from '../../probe/gpu.ts'
import type { View, MarcherDrawExtra } from './types.ts'
import { marchView, tell, lightsNow, wrap2048 } from './globals.ts'
import { PICK, COUNT, UNDER, PLAIN, HEAT, FLAT, GLOBALS_LIGHT_SUN_F32, MIRRORS, SHADOWS, SHADE_EXTRA_SKY_EXPOSURES_F32, SHADE_EXTRA_SKY_REFLECT_F32, SHADE_EXTRA_TRAIL_ORIGIN_F32, SHADE_EXTRA_TRAIL_PARAMS_F32, SHADE_EXTRA_VOL_CLOUDS_F32, SHADE_EXTRA_WIND_INFO_F32, SHADE_EXTRA_WIND_STATE_F32, SHADE_EXTRA_CLOUD_SHADOW0_F32, SHADE_EXTRA_CLOUD_SHADOW1_F32, SHADE_EXTRA_PAGED_MIP_F32, SHADE_EXTRA_DEFERRED_PARAMS_F32, BEAM_ON, VIS_NORMAL_FORMAT } from './config.ts'
import { packDeferredSurfaceWords } from '../deferred-surface-material.ts'
import type { QualityTier } from '../perf-mode.ts'
import { ensureVisPodium, warmVis, warmShade, visKeyOf, ensureReflPipelines, ensureReflNightPipelines, shadeKeyOf, warmShadeWith, trackCShadeMask, requireShadePipelineWith, warmSparseVis, requireVisPipeline, preferClusteredLights } from './pipelines.ts'
import { isLoaderDismissed } from '../pipeline-registry.ts'
import { DEFAULT_SKY_EXPOSURE } from '../style.ts'
import { ensureGtaoSize, auxFor, ensureVisTextures, resolveVisBind0, ensureCoarseVisTextures, ensureHalfGbufTextures, rebuildShadeBind1, ensureReflTextures, resolveShadeBind2, resolveShadeBind3 } from './resources.ts'
import { paceRan, PACE_GPU_VIS_TRACE, PACE_GPU_SHADE } from '../pace-probe.ts'
import { lightBudget } from '../light-budget.ts'
import { type RgPassId, type RgTextureHandle, RG_TRANSIENT_RGBA16F_USAGE } from '../render-graph.ts'
import { warmMarchNeon, warmSdfClay } from './overlays.ts'
import { addGiPasses, addRestirPasses } from './draw-lighting.ts'

export function drawMarch(st: MarchState, encoder: GPUCommandEncoder, to: Target, rawView: View, flags: number, time: number, timing?: GPURenderPassTimestampWrites, only?: readonly [number, number, number, number], starts?: readonly [number, number, number, number], extra?: MarcherDrawExtra) {
  const view = marchView(st, rawView)
  // Ensure topBuffer matches any poolBuffer writes that arrived between frames or while paused (#330).
  st.world.flush()
  const isReadback = (flags & (PICK | COUNT)) !== 0
  const runCompute = st.hasCompute && typeof encoder.beginComputePass === 'function'
  const wantUnder = !isReadback && (st.under || (flags & UNDER) !== 0)
  if (extra?.podiumActive && !st.visPodiumPipeline && runCompute && !isReadback) ensureVisPodium(st)
  const podiumFast = Boolean(
    extra?.podiumActive && st.visPodiumPipeline && st.fineScale === 1
    && !isReadback && !wantUnder && !only && runCompute
    && (flags & (PLAIN | PICK | HEAT | COUNT | UNDER)) === 0,
  )
  // On the pure flat Studio Podium, there are zero voxel crevices/corners, so FLAT (bit 32) skips openness()/GTAO/grime
  // with bit-identical AO=1.0 while letting USE_GTAO=1 dead-code-eliminate openness() from march-shade.
  const marchFlags = podiumFast ? (flags | FLAT) : flags
  const baseSkyExposure = extra?.skyExposure ?? DEFAULT_SKY_EXPOSURE
  const visibleSkyGain = extra?.visibleSkyGain ?? 1.0
  const reflectedSkyGain = extra?.reflectedSkyGain ?? 1.0
  const skyShExposure = extra?.skyShExposure ?? baseSkyExposure
  const aerialExposure = extra?.aerialExposure ?? baseSkyExposure
  if (!isReadback) {
    st.froxelsOwnFog = Boolean(extra?.froxelFogActive)
    st.skyGain[0] = visibleSkyGain
    st.skyGain[1] = reflectedSkyGain
    st.skyGain[2] = extra?.skyShExposure !== undefined && skyShExposure !== baseSkyExposure && baseSkyExposure > 0 ? skyShExposure / baseSkyExposure : 1.0
    st.skyGain[3] = extra?.aerialExposure !== undefined && aerialExposure !== baseSkyExposure && baseSkyExposure > 0 ? aerialExposure / baseSkyExposure : 1.0
  }
  const richRain = st.detailedRain && !st.fastShadeOn
  const film = st.runoff && !isReadback && !podiumFast ? st.runoff.advance(encoder, rawView.eye, time, st.rain, richRain) : st.rain
  st.f[GLOBALS_LIGHT_SUN_F32 + 29] = Math.max(st.rain, film)
  const anchor = tell(st, view, to.size, marchFlags, time, starts)
  if (!isReadback) {
    st.lastDrawAnchor[0] = anchor[0]
    st.lastDrawAnchor[1] = anchor[1]
    st.lastDrawAnchor[2] = anchor[2]
  }
  if (!isReadback) st.tubeLights.upload(anchor[0], anchor[1], anchor[2])
  const targetFormat: GPUTextureFormat = to.format ?? (isReadback ? st.pickFormat : st.format)
  const wantsMirrors = !isReadback && !podiumFast && (flags & MIRRORS) !== 0
  const wantsCluster = !isReadback && Boolean(extra?.clusterActive) && st.localLights.clustered !== null
  const clusterActiveCount = wantsCluster ? Math.max(st.localLights.clusterCount, st.localLights.clustered?.stats().lightCount ?? 0) : 0
  const hasLocal = !extra?.skipLocalLights && (st.localLights.count > 0 || clusterActiveCount > 0)
  const wantNight = !isReadback && (lightsNow(st) > 0 || st.screen.up > 0 || hasLocal)
  const wantFar = !wantUnder && !podiumFast && st.farMap[3] > 0
  const wantFog = !isReadback && !wantUnder && !podiumFast && st.fog > 0 && !extra?.froxelFogActive
  const wantClusterShade = wantNight && !wantUnder && wantsCluster
  const wantClusterGobo = Boolean(wantClusterShade && !podiumFast && (st.localLights.clustered?.stats().goboCount ?? 0) > 0)
  const wantCaustics = Boolean(!isReadback && !wantUnder && !podiumFast && st.waterCausticsEnabled && st.waterCausticsFeed !== null && (flags & (HEAT | COUNT | PICK | PLAIN)) === 0)
  // Run the march-neon wash only when an active neon blade emitter's reach can touch marched cells (never by day,
  // never under boards.dark, and not at the park, where 555 California is the far model's: far.ts washes it there).
  let wantNeon = false
  if (!isReadback && !wantUnder && wantNight && lightsNow(st) > 0 && st.neonLights.length > 0) {
    const farReach = st.farMap[3]
    const cellReachSq = (farReach + 640) * (farReach + 640)
    for (let i = 0; i < st.neonLights.length; i++) {
      const nl = st.neonLights[i]
      if (nl.span <= 0 || nl.range <= 0) continue
      if (farReach <= 0) { wantNeon = true; break }
      const dx = Math.max(0, Math.abs(nl.from[0] - view.eye[0]) - nl.range)
      const dz = Math.max(0, Math.abs(nl.from[2] - view.eye[2]) - nl.range)
      if (dx * dx + dz * dz < cellReachSq) { wantNeon = true; break }
      for (let ei = 0; ei < st.farEdits.length; ei++) {
        const eb = st.farEdits[ei]
        if (eb[3] >= nl.from[0] - nl.range && eb[0] <= nl.from[0] + nl.range && eb[5] >= nl.from[2] - nl.range && eb[2] <= nl.from[2] + nl.range) {
          wantNeon = true; break
        }
      }
      if (wantNeon) break
    }
  }

  // Only warm underwater shaders when actually close to water (< 2.4 m above sea level) so driving on
  // coastal streets (Embarcadero/Marina at ~3-11 m) never triggers late underwater compiles (#1796).
  if (!isReadback && !wantUnder && st.secondaryWarmStarted && rawView.eye[1] < 24 && (rawView.eye[1] < 12 || !wantNight || (st.lastShadeWanted && !st.shadeMaking.size))) {
    warmVis(st, false, false, true)
    warmShade(st, false, false, wantNight, true, false, undefined, targetFormat, false, false, false)
  }

  const allocSize = to.allocSize ?? to.size
  const w = Math.max(1, to.size[0]), h = Math.max(1, to.size[1])

  let runGtao = false
  if (st.gtaoWanted && !podiumFast && runCompute && st.gtaoPass && !isReadback && !wantUnder && !only && (flags & SHADOWS) !== 0 && (flags & (FLAT | HEAT | COUNT | PICK)) === 0 && w >= 16 && h >= 16) {
    if (allocSize[0] <= st.gtaoMax[0] && allocSize[1] <= st.gtaoMax[1]) runGtao = true
    else ensureGtaoSize(st, allocSize[0], allocSize[1])
  }
  // Reuse the leaner USE_GTAO=1 pipeline (which dead-code-eliminates openness()) while GTAO warms
  // (reading `gtaoFallbackView` = 1.0 when `runGtao` is false) and when shadows are off or FLAT is set.
  let shadeUseGtao = !isReadback && !wantUnder && (runGtao || (st.gtaoWanted && st.hasCompute && !st.behind && !only && (st.deferNonCritical || (st.gtaoPass !== null && ((marchFlags & SHADOWS) === 0 || (marchFlags & FLAT) !== 0)))))

  let runGi = Boolean(
    !podiumFast && runCompute && ((st.extGi && st.voxelizer) || st.extPhase6Gi?.isActive) && st.halfGbufPipeline
    && extra?.giActive
    && !isReadback && !wantUnder && !only
    && (flags & SHADOWS) !== 0
    && (flags & (FLAT | HEAT | COUNT | PICK | PLAIN)) === 0
    && w >= 16 && h >= 16,
  )
  let runRestir = Boolean(
    !podiumFast && runCompute && st.extRestir && st.halfGbufPipeline
    && extra?.restirActive
    && wantNight && wantsCluster && clusterActiveCount > 0
    && !isReadback && !wantUnder && !only
    && (flags & (HEAT | COUNT | PICK | PLAIN)) === 0
    && w >= 16 && h >= 16,
  )
  const wantGi = runGi
  const wantRestir = runRestir
  // Match expectLocalOcc while the loader attaches ReSTIR. Compiling both temporary occlusion
  // variants here can block the steady-state night shader for another minute on integrated GPUs.
  const waitingForRestir = st.deferNonCritical && st.restirExpected && !runRestir && !isLoaderDismissed(st.device)
  const wantOcc = !wantUnder && !podiumFast && wantNight && hasLocal && st.localLights.stats.quality === 'high' && !waitingForRestir

  // Select active vis + shade pipelines with non-blocking async warming so FAR_MODEL / MIRRORS / NIGHT / LOCAL_OCCLUDE / CLUSTER / GI / RESTIR
  // transitions never stall the main thread with synchronous Metal compilation.
  const deferWarmThisFrame = st.deferNonCritical && !st.secondaryWarmStarted
  const secondaryInFlight = Boolean(st.gtaoGrowing || st.reflLoading)
  const asDrawn = st.self.countAsDrawn && (flags & (PLAIN | PICK | HEAT | COUNT | UNDER)) === COUNT
  const needVisMirrors = (wantsMirrors || (asDrawn && (flags & MIRRORS) !== 0)) && !wantUnder
  let useFar = wantFar
  if (runCompute && wantFar && !st.visPipelines.has(visKeyOf(st, needVisMirrors, true, wantUnder))) {
    if (!deferWarmThisFrame) {
      warmVis(st, needVisMirrors, true, wantUnder)
      if (!needVisMirrors) warmVis(st, false, true, wantUnder)
    }
    if (st.visPipelines.has(visKeyOf(st, needVisMirrors, false, wantUnder))) useFar = false
  }

  let mirrors = false
  let useNight = wantNight
  let useOcc = wantOcc
  let useCluster = wantClusterShade
  let useClusterGobo = wantClusterGobo
  let useGi = runGi
  let useRestir = runRestir
  let useCaustics = wantCaustics
  if (wantNight && wantsMirrors && st.mirrorsEnabled && st.splitReflOn && st.secondaryWarmStarted && !isReadback && !wantUnder) {
    // The night trace alone cannot display a wet road. Start the common
    // classify/denoise passes with it, before speculative GI and ocean work.
    if (st.rain > 0.01 && wantsMirrors && !st.reflClassifyPipe) ensureReflPipelines(st)
    if (!st.reflTraceNightPipe) ensureReflNightPipelines(st)
  }
  const reflPipesReady = Boolean(st.reflClassifyPipe && st.reflDenoisePipe && (wantNight ? st.reflTraceNightPipe : st.reflTraceDayPipe))
  const canSplitRefl = Boolean(
    runCompute && !st.behind && st.splitReflOn
    && !(podiumFast && st.tubeLights.darkBackdrop > 0.5)
    && !isReadback && !wantUnder && !only
    && w >= 16 && h >= 16
    && (flags & (HEAT | COUNT | PICK | PLAIN)) === 0,
  )
  const wantSplitRefl = canSplitRefl && (reflPipesReady || st.deferNonCritical)
  const wantStudioPodium = !isReadback && !wantUnder && Boolean(st.podiumBoot || extra?.podiumActive || st.tubeLights.active || st.knobs.active)
  let useSplitRefl = wantSplitRefl
  if (wantsMirrors && !wantUnder) {
    const visMirrorsReady = !runCompute || st.visPipelines.has(visKeyOf(st, true, useFar, wantUnder))
    if (!visMirrorsReady && !deferWarmThisFrame) warmVis(st, true, useFar, wantUnder)
    const wantMirrorFog = wantFog && st.shadePipelines.has(shadeKeyOf(st, true, true, wantNight, wantUnder, wantOcc, targetFormat, false, shadeUseGtao, wantClusterShade, runGi, runRestir, wantSplitRefl, wantClusterGobo, wantCaustics, wantStudioPodium))
    if (visMirrorsReady && st.shadePipelines.has(shadeKeyOf(st, true, wantMirrorFog, wantNight, wantUnder, wantOcc, targetFormat, false, shadeUseGtao, wantClusterShade, runGi, runRestir, wantSplitRefl, wantClusterGobo, wantCaustics, wantStudioPodium))) {
      mirrors = true
      st.mirrorsReady = true
    } else if (visMirrorsReady && wantOcc && st.shadePipelines.has(shadeKeyOf(st, true, false, wantNight, wantUnder, false, targetFormat, false, shadeUseGtao, wantClusterShade, runGi, runRestir, wantSplitRefl, wantClusterGobo, wantCaustics, wantStudioPodium))) {
      mirrors = true
      useOcc = false
      if (!deferWarmThisFrame) warmShadeWith(st, true, false, wantNight, wantUnder, true, undefined, targetFormat, false, shadeUseGtao, wantClusterShade, runGi, runRestir, wantSplitRefl, wantClusterGobo, wantCaustics, wantStudioPodium)
    } else if (visMirrorsReady && (runGi || runRestir) && st.shadePipelines.has(shadeKeyOf(st, true, false, wantNight, wantUnder, wantOcc, targetFormat, false, shadeUseGtao, wantClusterShade, false, false, wantSplitRefl, wantClusterGobo, wantCaustics, wantStudioPodium))) {
      // Keep transparent glass alive while the GI/ReSTIR mirrors permutation warms in the background.
      mirrors = true
      useGi = false
      useRestir = false
      runGi = false
      runRestir = false
      if (!deferWarmThisFrame) warmShadeWith(st, true, false, wantNight, wantUnder, wantOcc, () => { st.mirrorsReady = true }, targetFormat, false, shadeUseGtao, wantClusterShade, wantGi, wantRestir, wantSplitRefl, wantClusterGobo, wantCaustics, wantStudioPodium)
    } else if (visMirrorsReady && wantNight && ((lightsNow(st) === 0 && st.screen.up === 0) || st.day > 0.5) && st.shadePipelines.has(shadeKeyOf(st, true, false, false, wantUnder, false, targetFormat, false, shadeUseGtao, false, runGi, false, wantSplitRefl, false, wantCaustics, wantStudioPodium))) {
      // Transient daytime local light or daytime rain onset: keep glass & split reflections alive while night+mirrors warms.
      mirrors = true
      useNight = false
      useOcc = false
      useCluster = false
      useClusterGobo = false
      useRestir = false
      runRestir = false
      if (!deferWarmThisFrame) warmShadeWith(st, true, false, true, wantUnder, wantOcc, () => { st.mirrorsReady = true }, targetFormat, false, shadeUseGtao, wantClusterShade, wantGi, wantRestir, wantSplitRefl, wantClusterGobo, wantCaustics, wantStudioPodium)
    } else if (!deferWarmThisFrame) {
      st.mirrorsStarted = true
      // Avoid compiling a throwaway intermediate mirrors variant while warmSecondary() is actively
      // bringing up GTAO / split-reflection pipelines and already warming the steady-state variant.
      const skipIntermediate = secondaryInFlight && !wantNight && !wantFog && ((st.gtaoWanted && !shadeUseGtao) || (st.splitReflOn && !wantSplitRefl))
      // Wet night boots can otherwise start two additional, short-lived
      // inline-reflection pipelines (with and without local occlusion).
      const waitingForSplit = canSplitRefl && !reflPipesReady && !wantSplitRefl && (st.reflLoading || (wantNight && st.reflNightLoading))
      // When clustered local lights are expected at boot and still attaching, do not compile a throwaway
      // brute-force non-clustered NIGHT=1, USE_CLUSTER_LIGHTS=0 permutation (#1796).
      const waitingForCluster = wantNight && !wantClusterShade && preferClusteredLights(st)
      if (!skipIntermediate && !waitingForSplit && !waitingForCluster) {
        warmShadeWith(st, true, false, wantNight, wantUnder, wantOcc, () => { st.mirrorsReady = true }, targetFormat, false, shadeUseGtao, wantClusterShade, runGi, runRestir, wantSplitRefl, wantClusterGobo, wantCaustics, wantStudioPodium)
        if (wantFog) warmShadeWith(st, true, true, wantNight, wantUnder, wantOcc, () => { st.mirrorsReady = true }, targetFormat, false, shadeUseGtao, wantClusterShade, runGi, runRestir, wantSplitRefl, wantClusterGobo, wantCaustics, wantStudioPodium)
      }
    }
  }
  const mirrorsPreferred = wantsMirrors && (st.secondaryWarmStarted || st.mirrorsStarted || st.mirrorsReady)
  if (!mirrors) useSplitRefl = false
  if (!mirrors && useOcc && !st.shadePipelines.has(shadeKeyOf(st, false, false, useNight, wantUnder, true, targetFormat, false, shadeUseGtao, useCluster, useGi, useRestir, false, useClusterGobo, useCaustics, wantStudioPodium))) {
    if (!deferWarmThisFrame && !mirrorsPreferred) warmShadeWith(st, false, false, useNight, wantUnder, true, undefined, targetFormat, false, shadeUseGtao, useCluster, useGi, useRestir, false, useClusterGobo, useCaustics, wantStudioPodium)
    if (st.shadePipelines.has(shadeKeyOf(st, false, false, useNight, wantUnder, false, targetFormat, false, shadeUseGtao, useCluster, useGi, useRestir, false, useClusterGobo, useCaustics, wantStudioPodium))) {
      useOcc = false
    }
  }
  let useFog = false
  if (wantFog) {
    if (st.shadePipelines.has(shadeKeyOf(st, mirrors, true, useNight, wantUnder, useOcc, targetFormat, false, shadeUseGtao, useCluster, useGi, useRestir, useSplitRefl, useClusterGobo, useCaustics, wantStudioPodium))) useFog = true
    else if (!deferWarmThisFrame && !(mirrorsPreferred && !mirrors)) warmShadeWith(st, mirrors, true, useNight, wantUnder, useOcc, undefined, targetFormat, false, shadeUseGtao, useCluster, useGi, useRestir, useSplitRefl, useClusterGobo, useCaustics, wantStudioPodium)
  }
  // On the plain fallback path, keep reusing an already-cached simpler pipeline while upgraded
  // GTAO / GI / ReSTIR / cluster / caustics (or transient daytime local-light night) permutations
  // compile asynchronously (zero sync stall in frame()).
  if (!isReadback && !wantUnder && !mirrors) {
    const fullPlainKey = shadeKeyOf(st, false, useFog, useNight, false, useOcc, targetFormat, false, shadeUseGtao, useCluster, useGi, useRestir, false, useClusterGobo, useCaustics, wantStudioPodium)
    if (!st.shadePipelines.has(fullPlainKey)) {
      const transientDayLight = useNight && ((lightsNow(st) === 0 && st.screen.up === 0) || st.day > 0.5)
      const hasUpgrades = useCluster || useClusterGobo || useGi || useRestir || useCaustics
      const gtaoPlainKey = hasUpgrades ? shadeKeyOf(st, false, useFog, useNight, false, useOcc, targetFormat, false, shadeUseGtao, false, false, false, false, false, false, wantStudioPodium) : ''
      const basePlainKey = (hasUpgrades || shadeUseGtao) ? shadeKeyOf(st, false, useFog, useNight, false, useOcc, targetFormat, false, false, false, false, false, false, false, false, wantStudioPodium) : ''
      const dayGtaoKey = transientDayLight ? shadeKeyOf(st, false, useFog, false, false, false, targetFormat, false, shadeUseGtao, false, false, false, false, false, false, wantStudioPodium) : ''
      const dayBaseKey = transientDayLight ? shadeKeyOf(st, false, useFog, false, false, false, targetFormat, false, false, false, false, false, false, false, false, wantStudioPodium) : ''
      if (gtaoPlainKey && st.shadePipelines.has(gtaoPlainKey)) {
        if (!deferWarmThisFrame && !(wantsMirrors && st.secondaryWarmStarted)) {
          warmShadeWith(st, false, useFog, useNight, false, useOcc, undefined, targetFormat, false, shadeUseGtao, useCluster, useGi, useRestir, false, useClusterGobo, useCaustics, wantStudioPodium)
        }
        useCluster = false; useClusterGobo = false; useGi = false; useRestir = false; useCaustics = false; runGi = false; runRestir = false
      } else if (basePlainKey && st.shadePipelines.has(basePlainKey)) {
        if (!deferWarmThisFrame && !(wantsMirrors && st.secondaryWarmStarted)) {
          warmShadeWith(st, false, useFog, useNight, false, useOcc, undefined, targetFormat, false, shadeUseGtao, useCluster, useGi, useRestir, false, useClusterGobo, useCaustics, wantStudioPodium)
        }
        shadeUseGtao = false; runGtao = false; useCluster = false; useClusterGobo = false; useGi = false; useRestir = false; useCaustics = false; runGi = false; runRestir = false
      } else if (dayGtaoKey && st.shadePipelines.has(dayGtaoKey)) {
        if (!deferWarmThisFrame && !(wantsMirrors && st.secondaryWarmStarted)) {
          warmShadeWith(st, false, useFog, true, false, useOcc, undefined, targetFormat, false, shadeUseGtao, useCluster, useGi, useRestir, false, useClusterGobo, useCaustics, wantStudioPodium)
        }
        useNight = false; useOcc = false; useCluster = false; useClusterGobo = false; useGi = false; useRestir = false; useCaustics = false; runGi = false; runRestir = false
      } else if (dayBaseKey && st.shadePipelines.has(dayBaseKey)) {
        if (!deferWarmThisFrame && !(wantsMirrors && st.secondaryWarmStarted)) {
          warmShadeWith(st, false, useFog, true, false, useOcc, undefined, targetFormat, false, shadeUseGtao, useCluster, useGi, useRestir, false, useClusterGobo, useCaustics, wantStudioPodium)
        }
        useNight = false; useOcc = false; shadeUseGtao = false; runGtao = false; useCluster = false; useClusterGobo = false; useGi = false; useRestir = false; useCaustics = false; runGi = false; runRestir = false
      }
    }
  }
  const wantShadeKey = shadeKeyOf(st, mirrors, useFog, useNight, wantUnder, useOcc, targetFormat, isReadback, shadeUseGtao, useCluster, useGi, useRestir, useSplitRefl, useClusterGobo, useCaustics, wantStudioPodium)
  let activeShade = st.shadePipelines.get(wantShadeKey)
  const curTrackCMask = trackCShadeMask(st, wantUnder, isReadback)
  const canReuseLast = !isReadback
    && !wantUnder
    && st.lastDrawnShade !== null
    && st.lastDrawnShade.format === targetFormat
    && (!runCompute || !st.lastDrawnShade.mirrors || st.visPipelines.has(visKeyOf(st, true, useFar, wantUnder)))
    && (
      !activeShade
      || (st.coldShadePending && st.lastDrawnShade.useFastShade === st.fastShadeOn && st.lastDrawnShade.useAutotile === st.autotileOn && st.lastDrawnShade.trackCMask === curTrackCMask && st.lastDrawnShade.useStudioPodium === wantStudioPodium)
    )
  if (canReuseLast && (!activeShade || !st.drawnShadePipelines.has(activeShade))) {
    // Pace cold `march-shade` Metal specialization to one pipeline per GPU drain and compile missing
    // interactive variants asynchronously while reusing the last compatible pipeline so the thread never stalls (#431, #903).
    // Never trigger a throwaway `mirrors=false` or non-clustered night compile while mirrors/cluster is warming (#1796).
    const skipThrowawayFallback = (mirrorsPreferred && !mirrors) || (useNight && !useCluster && preferClusteredLights(st))
    if (!activeShade && !deferWarmThisFrame && !skipThrowawayFallback) {
      warmShadeWith(st, mirrors, useFog, useNight, wantUnder, useOcc, undefined, targetFormat, false, shadeUseGtao, useCluster, useGi, useRestir, useSplitRefl, useClusterGobo, useCaustics, wantStudioPodium)
    }
    activeShade = st.lastDrawnShade!.pipeline
    st.lastShadeWanted = false
    mirrors = st.lastDrawnShade!.mirrors
    shadeUseGtao = st.lastDrawnShade!.useGtao
    if (!shadeUseGtao) runGtao = false
    useCluster = st.lastDrawnShade!.useCluster
    useClusterGobo = st.lastDrawnShade!.useClusterGobo
    useGi = st.lastDrawnShade!.useGi
    if (!useGi) runGi = false
    useRestir = st.lastDrawnShade!.useRestir
    if (!useRestir) runRestir = false
    useSplitRefl = st.lastDrawnShade!.useSplitRefl
    useCaustics = st.lastDrawnShade!.useCaustics
  } else {
    let bootFallbackKey: string | null = null
    if (!activeShade && !isReadback && !wantUnder && targetFormat === st.format) {
      // First interactive frame fallback: if the requested variant (e.g. night+cluster) is still warming
      // asynchronously, draw with the already-compiled boot pipeline instead of stalling synchronously (#1796).
      const bootMirrorsOk = st.initMirrors !== null && (!runCompute || st.visPipelines.has(visKeyOf(st, true, useFar, false)))
      const bootPlainOk = st.initPlain !== null && (!runCompute || st.visPipelines.has(visKeyOf(st, false, useFar, false)))
      if (wantsMirrors && bootMirrorsOk) {
        const skipThrowawayFallback = useNight && !useCluster && preferClusteredLights(st)
        if (!deferWarmThisFrame && !skipThrowawayFallback) {
          warmShadeWith(st, true, useFog, useNight, false, useOcc, () => { st.mirrorsReady = true }, targetFormat, false, shadeUseGtao, useCluster, useGi, useRestir, wantSplitRefl, useClusterGobo, useCaustics, wantStudioPodium)
        }
        activeShade = st.initMirrors!
        bootFallbackKey = st.initMirrorsKey
        mirrors = true
        shadeUseGtao = st.initUseGtao
        if (!shadeUseGtao) runGtao = false
        useSplitRefl = st.initUseSplitRefl
        useNight = false; useOcc = false; useCluster = false; useClusterGobo = false; useGi = false; useRestir = false; runGi = false; runRestir = false; useCaustics = false; useFog = false
      } else if (bootPlainOk) {
        const skipThrowawayFallback = (mirrorsPreferred && !mirrors) || (useNight && !useCluster && preferClusteredLights(st))
        if (!deferWarmThisFrame && !skipThrowawayFallback) {
          warmShadeWith(st, mirrors, useFog, useNight, false, useOcc, undefined, targetFormat, false, shadeUseGtao, useCluster, useGi, useRestir, useSplitRefl, useClusterGobo, useCaustics, wantStudioPodium)
        }
        activeShade = st.initPlain!
        bootFallbackKey = st.initPlainKey
        mirrors = false
        shadeUseGtao = st.initUseGtao
        if (!shadeUseGtao) runGtao = false
        useSplitRefl = false
        useNight = false; useOcc = false; useCluster = false; useClusterGobo = false; useGi = false; useRestir = false; runGi = false; runRestir = false; useCaustics = false; useFog = false
      }
    }
    if (!activeShade) activeShade = requireShadePipelineWith(st, mirrors, useFog, useNight, wantUnder, useOcc, targetFormat, isReadback, shadeUseGtao, useCluster, useGi, useRestir, useSplitRefl, useClusterGobo, useCaustics, wantStudioPodium)
    if (!isReadback && !wantUnder) {
      const usedBootFallback = bootFallbackKey !== null
      st.lastShadeKey = bootFallbackKey ?? wantShadeKey
      st.lastShadeWanted = !usedBootFallback
      if (!st.drawnShadePipelines.has(activeShade)) {
        st.drawnShadePipelines.add(activeShade)
        st.coldShadeDraws++
        if (typeof st.device.queue.onSubmittedWorkDone === 'function') {
          const token = ++st.coldShadeToken
          st.coldShadePending = true
          queueMicrotask(() => {
            void st.device.queue.onSubmittedWorkDone().then(
              () => { if (st.coldShadeToken === token) st.coldShadePending = false },
              () => { if (st.coldShadeToken === token) st.coldShadePending = false },
            )
          })
        }
      }
      st.lastDrawnShade = {
        pipeline: activeShade,
        mirrors,
        foggy: useFog,
        night: useNight,
        isUnder: wantUnder,
        occ: useOcc,
        useGtao: shadeUseGtao,
        useCluster,
        useClusterGobo,
        useGi,
        useRestir,
        useSplitRefl: mirrors && useSplitRefl,
        useCaustics,
        useFastShade: usedBootFallback ? st.initFastShade : st.fastShadeOn,
        useAutotile: usedBootFallback ? st.initAutotile : st.autotileOn,
        trackCMask: usedBootFallback ? st.initTrackCMask : curTrackCMask,
        useStudioPodium: wantStudioPodium,
        format: targetFormat,
      }
    }
  }

  const aux = isReadback ? st.lastAux : auxFor(st, allocSize)
  if (!isReadback) { st.lastAux = aux; st.auxCache.setActive(aux) }
  const jx = isReadback ? 0 : (extra?.jitter?.[0] ?? 0)
  const jy = isReadback ? 0 : (extra?.jitter?.[1] ?? 0)
  const aoW = runGtao ? Math.max(1, (w + 1) >> 1) : 1
  const aoH = runGtao ? Math.max(1, (h + 1) >> 1) : 1
  const halfW = Math.max(1, (w + 1) >> 1)
  const halfH = Math.max(1, (h + 1) >> 1)
  const runSplitRefl = Boolean(canSplitRefl && reflPipesReady && mirrors && useSplitRefl && !st.self.ablate?.has('refl'))

  if (extra?.resetHistory) { st.hasPrevView = false; st.reflNeedsReset = true }
  if (!isReadback) {
    st.lastCameraCut = !st.hasPrevView || Boolean(extra?.resetHistory)
    st.lastColorView = to.color
    st.lastDepthView = to.depth
    st.lastRenderW = w
    st.lastRenderH = h
    st.lastAllocW = allocSize[0]
    st.lastAllocH = allocSize[1]
    st.lastView = view
    st.lastAnchor[0] = anchor[0]; st.lastAnchor[1] = anchor[1]; st.lastAnchor[2] = anchor[2]
    st.lastTime = time
  }
  const reflFrame = extra === undefined
    ? 0
    : (extra.reflFrame !== undefined
        ? (extra.reflFrame >>> 0)
        : (extra.gtaoFrame !== undefined && extra.gtaoFrame > 0 ? (extra.gtaoFrame >>> 0) : ((st.reflAutoFrame++) >>> 0)))
  const reflTemporalValid = extra !== undefined && !st.reflNeedsReset && st.hasPrevView && !extra.resetHistory && st.prevReflW === halfW && st.prevReflH === halfH ? 1 : 0

  // Upload previous-frame unjittered viewProjection relative to CURRENT anchor + jitter + GTAO + GI/ReSTIR metadata
  // BEFORE Pass 1.5 so both `fs_half_gbuf` and Pass 2 `march-shade` share one exact upload with zero extra copies.
  if (!isReadback && st.hasPrevView) {
    st.prevEyeRel[0] = st.prevEye[0] - anchor[0]
    st.prevEyeRel[1] = st.prevEye[1] - anchor[1]
    st.prevEyeRel[2] = st.prevEye[2] - anchor[2]
    const vp = viewProjection(st.prevCam, st.prevAspect, NEAR, FAR)
    st.shadeExtraBuf.set(vp, 0)
    st.shadeExtraBuf[16] = 1
    st.shadeExtraBuf[17] = w
    st.shadeExtraBuf[18] = h
    st.shadeExtraBuf[19] = runSplitRefl ? (reflFrame & 3) : 0
  } else {
    st.shadeExtraBuf.fill(0)
    st.shadeExtraBuf[17] = w
    st.shadeExtraBuf[18] = h
    st.shadeExtraBuf[19] = runSplitRefl ? (reflFrame & 3) : 0
  }
  // Match `shadeExtra.jitter.zw` to the actual bound reflection texture dimensions (1x1 when falling back to
  // `reflFallbackView` with alpha=-1.0) so `sampleReflBilateral` never samples out-of-bounds zeros as black (#1796).
  const usingReflTex = Boolean(runSplitRefl && st.reflClassifyPipe && st.reflDenoisePipe && (useNight ? st.reflTraceNightPipe : st.reflTraceDayPipe))
  st.shadeExtraBuf[20] = jx
  st.shadeExtraBuf[21] = jy
  st.shadeExtraBuf[22] = usingReflTex ? halfW : 1
  st.shadeExtraBuf[23] = usingReflTex ? halfH : 1
  st.shadeExtraBuf[24] = aoW
  st.shadeExtraBuf[25] = aoH
  st.shadeExtraBuf[26] = runGtao ? 1 : 0
  st.shadeExtraBuf[27] = st.moon.disc < 0 ? 0 : (st.moon.fade ?? 1)
  // Atmosphere, volumetric clouds, dynamic shadows, cluster shading & anchor metadata (floats 28..43).
  const physSun = extra?.skySunDir ?? st.sunMaps.s
  const skyLutBlend = !isReadback && st.extSkyLut ? Math.max(0, Math.min(1, extra?.skyLutBlend ?? 0)) : 0
  st.shadeExtraBuf[28] = skyLutBlend
  st.shadeExtraBuf[29] = !isReadback && st.extVolClouds && extra?.volCloudsActive ? 1 : 0
  st.shadeExtraBuf[30] = !isReadback && st.extDynShadows && extra?.dynShadowActive ? 1 : 0
  st.shadeExtraBuf[31] = useCluster ? 1 : 0
  st.shadeExtraBuf[32] = physSun[0]
  st.shadeExtraBuf[33] = physSun[1]
  st.shadeExtraBuf[34] = physSun[2]
  st.shadeExtraBuf[35] = baseSkyExposure
  st.shadeExtraBuf[36] = extra?.skyOvercast ?? 0
  st.shadeExtraBuf[37] = extra?.aerialStrength ?? 0
  st.shadeExtraBuf[38] = extra?.camAltKm ?? Math.max(0.005, rawView.eye[1] * 0.0001)
  st.shadeExtraBuf[39] = extra?.dayFade ?? st.day
  st.shadeExtraBuf[40] = anchor[0]
  st.shadeExtraBuf[41] = anchor[1]
  st.shadeExtraBuf[42] = anchor[2]
  st.shadeExtraBuf[43] = extra?.skipLocalLights ? 1 : 0
  // Moonshot half-res G-Buffer dims, GI gain, and ReSTIR-DI active flag (floats 44..47).
  st.shadeExtraBuf[44] = halfW
  st.shadeExtraBuf[45] = halfH
  st.shadeExtraBuf[46] = useGi ? (extra?.giGain ?? 0.87) : 0
  st.shadeExtraBuf[47] = useRestir ? 1 : 0
  // World-fixed pattern lattice phases at the march anchor, wrapped in f64 mod 2048 into [-1024, 1024) so
  // noise2/soft (& 2047) stay seamless across 64-cell anchor hops with zero per-pixel anchor splitting (#407).
  const ax = anchor[0], ay = anchor[1], az = anchor[2]
  const wrap = ((x: number) => wrap2048(st, x))
  const wrap1 = (x: number) => ((x % 1) + 1) % 1
  st.shadeExtraBuf[48] = wrap(ax * 0.23); st.shadeExtraBuf[49] = wrap(az * 0.23)
  st.shadeExtraBuf[50] = wrap(az * 0.29); st.shadeExtraBuf[51] = wrap(ax * 0.29)
  st.shadeExtraBuf[52] = wrap(ax * 0.11 + time * 0.5); st.shadeExtraBuf[53] = wrap(az * 0.11 + time * 0.31)
  st.shadeExtraBuf[54] = wrap(az * 0.13 - time * 0.43); st.shadeExtraBuf[55] = wrap(ax * 0.13 - time * 0.27)
  st.shadeExtraBuf[56] = wrap(ax * 0.37 - time * 0.9); st.shadeExtraBuf[57] = wrap(az * 0.37)
  st.shadeExtraBuf[58] = wrap(az * 0.41); st.shadeExtraBuf[59] = wrap(ax * 0.41 + time * 0.8)
  st.shadeExtraBuf[60] = wrap(ax * 0.05 + time * 1.1); st.shadeExtraBuf[61] = wrap(az * 0.05 + time * 0.8)
  st.shadeExtraBuf[62] = wrap(az * 0.21 - time * 0.7); st.shadeExtraBuf[63] = wrap(ax * 0.21 - time * 1.3)
  st.shadeExtraBuf[64] = wrap1(ax / 7.5); st.shadeExtraBuf[65] = wrap1(ay / 14.0); st.shadeExtraBuf[66] = wrap1(az / 7.5); st.shadeExtraBuf[67] = 0
  st.shadeExtraBuf[68] = wrap(ax * 0.065); st.shadeExtraBuf[69] = wrap(ay * 0.065); st.shadeExtraBuf[70] = wrap(az * 0.065); st.shadeExtraBuf[71] = 0
  st.shadeExtraBuf[72] = wrap(ax * 0.034 + time * 0.21); st.shadeExtraBuf[73] = wrap(az * 0.034 + time * 0.13)
  st.shadeExtraBuf[74] = wrap(ax * 0.047 + 7.3 - time * 0.17); st.shadeExtraBuf[75] = wrap(az * 0.047 + 1.9 - time * 0.24)
  st.shadeExtraBuf[76] = wrap(ax * 0.09 + time * 0.5); st.shadeExtraBuf[77] = wrap(az * 0.09 + time * 0.3)
  st.shadeExtraBuf[78] = wrap(az * 0.11 - time * 0.4); st.shadeExtraBuf[79] = wrap(ax * 0.11 - time * 0.27)
  st.shadeExtraBuf[80] = wrap(ax * 0.13 + time * 0.4); st.shadeExtraBuf[81] = wrap(az * 0.13 + time * 0.23)
  st.shadeExtraBuf[82] = wrap(ax * 0.19 + 3.1 - time * 0.31); st.shadeExtraBuf[83] = wrap(az * 0.19 + 8.7 - time * 0.37)
  st.shadeExtraBuf[84] = wrap(ax * 0.023 + time * 0.05); st.shadeExtraBuf[85] = wrap(az * 0.023)
  st.shadeExtraBuf[86] = wrap(ax * 0.045 + time * 0.11); st.shadeExtraBuf[87] = wrap(az * 0.045 + time * 0.07)
  st.shadeExtraBuf[88] = wrap(ax * 0.006 + time * 0.05); st.shadeExtraBuf[89] = wrap(az * 0.006 + time * 0.035)
  st.shadeExtraBuf[90] = wrap(ax * 0.006); st.shadeExtraBuf[91] = wrap(az * 0.006)
  st.shadeExtraBuf[92] = wrap(ax * 0.023); st.shadeExtraBuf[93] = wrap(az * 0.023)
  st.shadeExtraBuf[94] = wrap(ax * 0.071); st.shadeExtraBuf[95] = wrap(az * 0.071)
  st.shadeExtraBuf[96] = wrap(ax * 0.25); st.shadeExtraBuf[97] = wrap(az * 0.25)
  st.shadeExtraBuf[98] = wrap(ax * 0.37); st.shadeExtraBuf[99] = wrap(az * 0.37)
  st.shadeExtraU32[100] = isReadback ? 0 : st.hoverWords[0]
  st.shadeExtraU32[101] = isReadback ? 0 : st.hoverWords[1]
  st.shadeExtraU32[102] = isReadback ? 0 : st.hoverWords[2]
  st.shadeExtraU32[103] = isReadback ? 0 : st.hoverWords[3]
  // Decoupled sky/IBL/aerial exposures (floats 104..107, #1042).
  st.shadeExtraBuf[SHADE_EXTRA_SKY_EXPOSURES_F32] = baseSkyExposure * visibleSkyGain
  st.shadeExtraBuf[SHADE_EXTRA_SKY_EXPOSURES_F32 + 1] = baseSkyExposure * reflectedSkyGain
  st.shadeExtraBuf[SHADE_EXTRA_SKY_EXPOSURES_F32 + 2] = skyShExposure
  st.shadeExtraBuf[SHADE_EXTRA_SKY_EXPOSURES_F32 + 3] = aerialExposure
  // Style C surface controls (floats 108..111, #1051, #1159): x = reflected-sky whitening, y = Bay water, z = clean foliage.
  st.shadeExtraBuf[SHADE_EXTRA_SKY_REFLECT_F32] = extra?.reflectedSkyWhiten ?? 0
  st.shadeExtraBuf[SHADE_EXTRA_SKY_REFLECT_F32 + 1] = extra?.bayWaterStyle ?? 0
  st.shadeExtraBuf[SHADE_EXTRA_SKY_REFLECT_F32 + 2] = extra?.foliageClean ?? 0
  st.shadeExtraBuf[SHADE_EXTRA_SKY_REFLECT_F32 + 3] = richRain ? (st.runoff && film > 0.01 ? 1 : 0) : -1
  // Rolling toroidal ground trails (floats 112..119, #1559).
  if (st.canGroundTrails && st.extGroundTrails && !isReadback) {
    const tp = st.extGroundTrails.shaderParams(anchor)
    st.shadeExtraBuf[SHADE_EXTRA_TRAIL_ORIGIN_F32] = tp.originRelX
    st.shadeExtraBuf[SHADE_EXTRA_TRAIL_ORIGIN_F32 + 1] = tp.originRelZ
    st.shadeExtraBuf[SHADE_EXTRA_TRAIL_ORIGIN_F32 + 2] = tp.wrapUvX
    st.shadeExtraBuf[SHADE_EXTRA_TRAIL_ORIGIN_F32 + 3] = tp.wrapUvZ
    st.shadeExtraBuf[SHADE_EXTRA_TRAIL_PARAMS_F32] = tp.active
    st.shadeExtraBuf[SHADE_EXTRA_TRAIL_PARAMS_F32 + 1] = tp.invDim
    st.shadeExtraBuf[SHADE_EXTRA_TRAIL_PARAMS_F32 + 2] = tp.trailTime
    st.shadeExtraBuf[SHADE_EXTRA_TRAIL_PARAMS_F32 + 3] = tp.snowSparkle
  } else {
    st.shadeExtraBuf[SHADE_EXTRA_TRAIL_ORIGIN_F32] = 0
    st.shadeExtraBuf[SHADE_EXTRA_TRAIL_ORIGIN_F32 + 1] = 0
    st.shadeExtraBuf[SHADE_EXTRA_TRAIL_ORIGIN_F32 + 2] = 0
    st.shadeExtraBuf[SHADE_EXTRA_TRAIL_ORIGIN_F32 + 3] = 0
    st.shadeExtraBuf[SHADE_EXTRA_TRAIL_PARAMS_F32] = 0
    st.shadeExtraBuf[SHADE_EXTRA_TRAIL_PARAMS_F32 + 1] = 0
    st.shadeExtraBuf[SHADE_EXTRA_TRAIL_PARAMS_F32 + 2] = 0
    st.shadeExtraBuf[SHADE_EXTRA_TRAIL_PARAMS_F32 + 3] = st.canGroundTrails && !isReadback ? 1 : 0
  }
  if (st.extVolClouds) {
    const vc = st.extVolClouds.compositeParams
    for (let i = 0; i < 12; i++) st.shadeExtraBuf[SHADE_EXTRA_VOL_CLOUDS_F32 + i] = vc[i]
  } else {
    for (let i = 0; i < 12; i++) st.shadeExtraBuf[SHADE_EXTRA_VOL_CLOUDS_F32 + i] = 0
  }
  if (st.extWindField && st.extWindField.enabled && !isReadback) {
    const wh = st.extWindField.windHeader
    const ws = st.extWindField.windState
    st.shadeExtraBuf[SHADE_EXTRA_WIND_INFO_F32] = wh[0]
    st.shadeExtraBuf[SHADE_EXTRA_WIND_INFO_F32 + 1] = wh[1]
    st.shadeExtraBuf[SHADE_EXTRA_WIND_INFO_F32 + 2] = wh[2]
    st.shadeExtraBuf[SHADE_EXTRA_WIND_INFO_F32 + 3] = wh[3]
    st.shadeExtraBuf[SHADE_EXTRA_WIND_STATE_F32] = ws[0]
    st.shadeExtraBuf[SHADE_EXTRA_WIND_STATE_F32 + 1] = ws[1]
    st.shadeExtraBuf[SHADE_EXTRA_WIND_STATE_F32 + 2] = ws[2]
    st.shadeExtraBuf[SHADE_EXTRA_WIND_STATE_F32 + 3] = ws[3]
  } else {
    st.shadeExtraBuf[SHADE_EXTRA_WIND_INFO_F32] = 0.84
    st.shadeExtraBuf[SHADE_EXTRA_WIND_INFO_F32 + 1] = 0.54
    st.shadeExtraBuf[SHADE_EXTRA_WIND_INFO_F32 + 2] = 0
    st.shadeExtraBuf[SHADE_EXTRA_WIND_INFO_F32 + 3] = 0
    st.shadeExtraBuf[SHADE_EXTRA_WIND_STATE_F32] = time
    st.shadeExtraBuf[SHADE_EXTRA_WIND_STATE_F32 + 1] = time
    st.shadeExtraBuf[SHADE_EXTRA_WIND_STATE_F32 + 2] = 0
    st.shadeExtraBuf[SHADE_EXTRA_WIND_STATE_F32 + 3] = 0
  }
  if (st.extVolClouds && st.extVolClouds.cloudShadowActive && !isReadback) {
    const cs = st.extVolClouds.cloudShadowParams
    // Wrap anchor XZ in f64 onto the same 256-cell cloud shadow lattice so camera hops never shift cloud shadows.
    const invPatch = cs[4]
    const axCloud = (((anchor[0] * invPatch) % 256) + 256) % 256
    const azCloud = (((anchor[2] * invPatch) % 256) + 256) % 256
    const driftX = (cs[0] + axCloud) % 256
    const driftZ = (cs[1] + azCloud) % 256
    st.shadeExtraBuf[SHADE_EXTRA_CLOUD_SHADOW0_F32] = driftX
    st.shadeExtraBuf[SHADE_EXTRA_CLOUD_SHADOW0_F32 + 1] = driftZ
    st.shadeExtraBuf[SHADE_EXTRA_CLOUD_SHADOW0_F32 + 2] = cs[2]
    st.shadeExtraBuf[SHADE_EXTRA_CLOUD_SHADOW0_F32 + 3] = cs[3]
    st.shadeExtraBuf[SHADE_EXTRA_CLOUD_SHADOW1_F32] = invPatch
    st.shadeExtraBuf[SHADE_EXTRA_CLOUD_SHADOW1_F32 + 1] = cs[5]
    st.shadeExtraBuf[SHADE_EXTRA_CLOUD_SHADOW1_F32 + 2] = cs[6]
    st.shadeExtraBuf[SHADE_EXTRA_CLOUD_SHADOW1_F32 + 3] = cs[7] - anchor[1]
  } else {
    st.shadeExtraBuf[SHADE_EXTRA_CLOUD_SHADOW0_F32] = 0
    st.shadeExtraBuf[SHADE_EXTRA_CLOUD_SHADOW0_F32 + 1] = 0
    st.shadeExtraBuf[SHADE_EXTRA_CLOUD_SHADOW0_F32 + 2] = 0
    st.shadeExtraBuf[SHADE_EXTRA_CLOUD_SHADOW0_F32 + 3] = 0
    st.shadeExtraBuf[SHADE_EXTRA_CLOUD_SHADOW1_F32] = 0
    st.shadeExtraBuf[SHADE_EXTRA_CLOUD_SHADOW1_F32 + 1] = 0
    st.shadeExtraBuf[SHADE_EXTRA_CLOUD_SHADOW1_F32 + 2] = 0
    st.shadeExtraBuf[SHADE_EXTRA_CLOUD_SHADOW1_F32 + 3] = 0
  }
  if (st.world.options.pagedCore && st.world.paged && !isReadback) {
    const mip = st.world.paged.cascadeMipLayout
    const tier: QualityTier = st.fastShadeOn ? 'min'
      : !st.brickSurfaceEnabled ? 'med'
      : st.extVolClouds ? 'ultra'
      : 'high'
    const constrained = !st.detailedRain && !st.brickSurfaceEnabled
    // Align directional cascade mip tier with engine-architecture.md:
    // 0 = min (linear), 1 = med/phone (6-face + emissive), 2 = high (+ SGGX), 3 = ultra (+ recess).
    const mipMode = tier === 'min' ? 0 : (tier === 'med' || constrained) ? 1 : tier === 'high' ? 2 : 3
    if (!extra?.preserveHistory) {
      // Encode Plane 3 directional mips onto the main frame encoder once per frame when active,
      // and disable tracking/dispatch completely on `min` (`mipMode === 0`) so streaming never stalls 60 fps (#1797).
      st.world.paged.syncCascadeMips?.(
        st.world.levels,
        st.world.poolBuffer,
        mipMode > 0,
        st.isPhone ? 4 : 16,
        runCompute ? encoder : undefined,
      )
    }
    st.shadeExtraU32[SHADE_EXTRA_PAGED_MIP_F32] = mip.mipBase >>> 0
    st.shadeExtraU32[SHADE_EXTRA_PAGED_MIP_F32 + 1] = mip.slotCount >>> 0
    st.shadeExtraU32[SHADE_EXTRA_PAGED_MIP_F32 + 2] = mipMode >>> 0
    st.shadeExtraU32[SHADE_EXTRA_PAGED_MIP_F32 + 3] = mip.stageEpoch >>> 0
    const dst = st.shadeExtraBuf.subarray(SHADE_EXTRA_DEFERRED_PARAMS_F32, SHADE_EXTRA_DEFERRED_PARAMS_F32 + 12)
    packDeferredSurfaceWords(tier, constrained, undefined, dst)
  } else {
    st.shadeExtraU32[SHADE_EXTRA_PAGED_MIP_F32] = 0
    st.shadeExtraU32[SHADE_EXTRA_PAGED_MIP_F32 + 1] = 0
    st.shadeExtraU32[SHADE_EXTRA_PAGED_MIP_F32 + 2] = 0
    st.shadeExtraU32[SHADE_EXTRA_PAGED_MIP_F32 + 3] = 0
    for (let i = 0; i < 12; i++) st.shadeExtraBuf[SHADE_EXTRA_DEFERRED_PARAMS_F32 + i] = 0
  }
  st.device.queue.writeBuffer(st.shadeExtra, 0, st.shadeExtraRaw)
  if (useCaustics && st.waterCausticsFeed) {
    st.causticsSunColor[0] = st.f[GLOBALS_LIGHT_SUN_F32]
    st.causticsSunColor[1] = st.f[GLOBALS_LIGHT_SUN_F32 + 1]
    st.causticsSunColor[2] = st.f[GLOBALS_LIGHT_SUN_F32 + 2]
    st.waterCausticsFeed.update({
      ...st.waterCausticsOpts,
      anchor,
      seaLevelCells: st.waterCausticsOpts.seaLevelCells ?? 0,
      time,
      sunDir: physSun,
      sunColor: st.causticsSunColor,
      overcast: st.waterCausticsOpts.overcast ?? Math.max(st.rain, st.cloud),
      pool: extra?.waterCausticsPool !== undefined ? extra.waterCausticsPool : (st.waterCausticsOpts.pool ?? null),
      enabled: true,
    })
  }

  st.lastGiRan = false
  st.lastLegacyGiRan = false
  st.lastRestirRan = false
  st.lastReflRan = false

  if (runCompute) {
    paceRan(PACE_GPU_VIS_TRACE)
    ensureVisTextures(st, allocSize[0], allocSize[1])
    const ox = only ? only[0] : 0
    const oy = only ? only[1] : 0
    const ow = only ? only[2] : w
    const oh = only ? only[3] : h
    const beamW = Math.max(1, Math.ceil(w / 4))
    const beamH = Math.max(1, Math.ceil(h / 4))
    const useBeam = !podiumFast
      && BEAM_ON
      && ((flags & (PLAIN | PICK | HEAT | COUNT | UNDER)) === 0 || asDrawn)
      && !st.under
      && w >= 16 && h >= 16
      && st.beamPipeline !== null
    const bx0 = Math.max(0, Math.floor(ox / 4) - 1)
    const by0 = Math.max(0, Math.floor(oy / 4) - 1)
    const bx1 = Math.min(beamW, Math.ceil((ox + ow) / 4) + 1)
    const by1 = Math.min(beamH, Math.ceil((oy + oh) / 4) + 1)

    st.traceParamsU32[0] = ox; st.traceParamsU32[1] = oy; st.traceParamsU32[2] = ow; st.traceParamsU32[3] = oh
    st.traceParamsU32[4] = bx0; st.traceParamsU32[5] = by0; st.traceParamsU32[6] = bx1; st.traceParamsU32[7] = by1
    st.traceParamsU32[8] = beamW; st.traceParamsU32[9] = beamH; st.traceParamsU32[10] = useBeam ? 1 : 0; st.traceParamsU32[11] = 0
    // When darkBackdrop is full darkroom void on podium, let cs_vis_podium emit sky misses past the voidFade
    // cutoff radius so march-shade takes its fast pure-sky early exit instead of running 14-tube PBR on black pixels.
    let podiumVoidCutoff = 0
    if (podiumFast && st.tubeLights.darkBackdrop > 0.99) {
      const rOut = Math.max(st.tubeLights.fadeRadius, 80)
      const vfStart = st.knobs.values.voidFadeStart >= 0 ? st.knobs.values.voidFadeStart : 0.18
      const vfEnd = st.knobs.values.voidFadeEnd >= 0 ? st.knobs.values.voidFadeEnd : 0.72
      const stageOff = Math.hypot(st.tubeLights.stageCenter[0], st.tubeLights.stageCenter[2])
      podiumVoidCutoff = rOut * Math.max(vfEnd, vfStart + 0.01) + stageOff + 16
    }
    st.traceParamsF32[12] = jx; st.traceParamsF32[13] = jy; st.traceParamsF32[14] = podiumVoidCutoff; st.traceParamsF32[15] = 0
    st.device.queue.writeBuffer(st.traceParams, 0, st.traceParamsRaw)

    const frozen = st.self.ablate
    const activeVisBind0 = resolveVisBind0(st)
    if (podiumFast && st.visPodiumPipeline && st.visBind1) {
      // Analytic Studio Podium fast-path (#584): exact flat-floor intersection at y = 256.0, skipping cs_beam and 3D octree cs_vis.
      const podiumPass = encoder.beginComputePass({
        label: 'march-vis-podium',
        ...(timing?.beginningOfPassWriteIndex !== undefined ? { timestampWrites: { querySet: timing.querySet, beginningOfPassWriteIndex: timing.beginningOfPassWriteIndex } } : {}),
      })
      podiumPass.setPipeline(st.visPodiumPipeline)
      podiumPass.setBindGroup(0, activeVisBind0)
      podiumPass.setBindGroup(1, st.visBind1)
      podiumPass.dispatchWorkgroups(Math.ceil(ow / 8), Math.ceil(oh / 8), 1)
      podiumPass.end()
    } else {
    // Pass 0: 1/4-res conservative cone beam pre-pass.
    if (useBeam && st.beamPipeline && st.beamBind1 && !frozen?.has('beam')) {
      const beamPass = encoder.beginComputePass({
        label: 'march-beam',
        ...(timing?.beginningOfPassWriteIndex !== undefined ? { timestampWrites: { querySet: timing.querySet, beginningOfPassWriteIndex: timing.beginningOfPassWriteIndex } } : {}),
      })
      beamPass.setPipeline(st.beamPipeline)
      beamPass.setBindGroup(0, st.beamBind0)
      beamPass.setBindGroup(1, st.beamBind1)
      beamPass.dispatchWorkgroups(Math.ceil((bx1 - bx0) / 8), Math.ceil((by1 - by0) / 8), 1)
      beamPass.end()
    }

    // Pass 1: Primary geometry + glass visibility pass (vis0/vis1), 3-stage compacted sparse 2x2 + indirect edge trace when warm.
    const visMirrors = (mirrors || (asDrawn && (flags & MIRRORS) !== 0 && (st.visPipelines.has(visKeyOf(st, true, useFar, false, false)) || st.visPipelines.has(visKeyOf(st, true, useFar, false, true))))) && !wantUnder
    const wantFoliageWarp = Boolean(st.foliageWarpEnabled && !st.fastShadeOn && !wantUnder && !podiumFast && st.extWindField && st.extWindField.enabled)
    let useFoliageWarp = wantFoliageWarp
    let activeVisKey = visKeyOf(st, visMirrors, useFar, wantUnder, useFoliageWarp)
    if (!st.visPipelines.has(activeVisKey) && useFoliageWarp) {
      if (!deferWarmThisFrame) warmVis(st, visMirrors, useFar, wantUnder, true)
      const noWarpKey = visKeyOf(st, visMirrors, useFar, wantUnder, false)
      if (st.visPipelines.has(noWarpKey)) {
        useFoliageWarp = false
        activeVisKey = noWarpKey
      }
    }
    if (!st.visPipelines.has(activeVisKey) && useFar && !visMirrors) {
      if (st.visPipelines.has(visKeyOf(st, false, false, wantUnder, useFoliageWarp))) {
        if (!deferWarmThisFrame) warmVis(st, false, true, wantUnder, useFoliageWarp)
        activeVisKey = visKeyOf(st, false, false, wantUnder, useFoliageWarp)
      } else if (useFoliageWarp && st.visPipelines.has(visKeyOf(st, false, false, wantUnder, false))) {
        if (!deferWarmThisFrame) warmVis(st, false, true, wantUnder, true)
        useFoliageWarp = false
        activeVisKey = visKeyOf(st, false, false, wantUnder, false)
      }
    }
    if (st.sparseVisOn && !wantUnder && !deferWarmThisFrame) warmSparseVis(st, visMirrors, useFar, wantUnder, useFoliageWarp)
    const coarsePipe = st.sparseVisOn && !only && w >= 32 && h >= 32 && ((flags & (PLAIN | PICK | HEAT | COUNT | UNDER)) === 0 || asDrawn) && !wantUnder
      ? st.visCoarsePipelines.get(activeVisKey) : undefined
    const flatPipe = coarsePipe ? st.visFlatPipelines.get(activeVisKey) : undefined
    const edgePipe = flatPipe ? st.visEdgePipelines.get(activeVisKey) : undefined
    if (coarsePipe && flatPipe && edgePipe) {
      ensureCoarseVisTextures(st, st.visAllocW, st.visAllocH)
      const cw = Math.max(1, (ow + 1) >> 1)
      const ch = Math.max(1, (oh + 1) >> 1)
      // (Frozen for a costing, a stage keeps what it last wrote: the edge list too, so the edge trace does the same work.)
      const noVis = frozen?.has('vis') ?? false, noFlat = noVis || (frozen?.has('visFlat') ?? false)
      if (!noFlat) encoder.copyBufferToBuffer(st.edgeArgsResetBuf!, 0, st.edgeArgsBuf!, 0, 16)

      const coarsePass = encoder.beginComputePass({
        label: 'march-vis-coarse',
        ...(!useBeam && timing?.beginningOfPassWriteIndex !== undefined ? { timestampWrites: { querySet: timing.querySet, beginningOfPassWriteIndex: timing.beginningOfPassWriteIndex } } : {}),
      })
      if (!noVis && !frozen?.has('visCoarse')) {
        coarsePass.setPipeline(coarsePipe)
        coarsePass.setBindGroup(0, activeVisBind0)
        coarsePass.setBindGroup(1, st.visCoarseBind1!)
        coarsePass.dispatchWorkgroups(Math.ceil(cw / 8), Math.ceil(ch / 8), 1)
      }
      coarsePass.end()

      if (!noFlat) {
        const flatPass = encoder.beginComputePass({ label: 'march-vis-flat' })
        flatPass.setPipeline(flatPipe)
        flatPass.setBindGroup(0, activeVisBind0)
        flatPass.setBindGroup(1, st.visFlatBind1!)
        flatPass.dispatchWorkgroups(Math.ceil(ow / 8), Math.ceil(oh / 8), 1)
        flatPass.end()
      }

      if (!noVis && !frozen?.has('visEdges')) {
        const edgePass = encoder.beginComputePass({ label: 'march-vis-edges' })
        edgePass.setPipeline(edgePipe)
        edgePass.setBindGroup(0, activeVisBind0)
        edgePass.setBindGroup(1, st.visEdgeBind1!)
        edgePass.dispatchWorkgroupsIndirect(st.edgeArgsBuf!, 0)
        edgePass.end()
      }
    } else {
      const activeVis = st.visPipelines.get(activeVisKey) ?? requireVisPipeline(st, visMirrors, useFar, wantUnder, useFoliageWarp)
      if (st.visBind1) {
        const visPass = encoder.beginComputePass({
          label: 'march-vis',
          ...(!useBeam && timing?.beginningOfPassWriteIndex !== undefined ? { timestampWrites: { querySet: timing.querySet, beginningOfPassWriteIndex: timing.beginningOfPassWriteIndex } } : {}),
        })
        if (!frozen?.has('vis')) {
          visPass.setPipeline(activeVis)
          visPass.setBindGroup(0, activeVisBind0)
          visPass.setBindGroup(1, st.visBind1)
          visPass.dispatchWorkgroups(Math.ceil(ow / 8), Math.ceil(oh / 8), 1)
        }
        visPass.end()
      }
    }
    }

    // Passes 1.5a..1.6 + Pass 2 + Pass 2b/2c: Declarative Render Graph (#1495) with lifetime-aliased
    // half-res `rgba16float` transient VRAM pool (gtao-raw, half-geom, gi-raw/atrous1, restir-scratch-a/b,
    // refl-raw) and automatic merging of adjacent color-only overlays (march-neon + march-sdf-clay).
    if ((runGi || runRestir) && st.halfGbufPipeline) ensureHalfGbufTextures(st, st.visAllocW, st.visAllocH)
    const runHalfGbuf = Boolean((runGi || runRestir) && st.halfGbufPipeline && st.halfGbufBind1)
    const runGiPass = Boolean(runHalfGbuf && runGi && ((st.extGi && st.voxelizer) || st.extPhase6Gi?.isActive))
    const runRestirPass = Boolean(runHalfGbuf && runRestir && st.extRestir && st.localLights.clustered)
    const reflTracePipe = runSplitRefl && st.reflClassifyPipe && st.reflDenoisePipe
      ? (useNight ? st.reflTraceNightPipe : st.reflTraceDayPipe)
      : null
    const runReflPass = Boolean(runSplitRefl && st.reflClassifyPipe && st.reflDenoisePipe && reflTracePipe)
    const runGtaoLive = Boolean(runGtao && st.gtaoPass && st.vis0View && st.vis1View && !frozen?.has('gtao'))
    const giAtrousCount = Math.max(0, Math.min(3, lightBudget().giAtrous, 3))
    const halfPoolW = Math.max(1, (st.visAllocW + 1) >> 1)
    const halfPoolH = Math.max(1, (st.visAllocH + 1) >> 1)

    st.marchGraph.beginFrame()
    // If GI is disabled this frame, drop any retained pooled GI view so trim() can never destroy a bound texture.
    let needShadeBindRebuild = false
    if (!runGiPass && st.boundGiView !== st.zeroHalfView) {
      st.boundGiView = st.zeroHalfView
      needShadeBindRebuild = true
    }
    // Periodically reclaim idle transient textures left behind by prior canvas/viewport resizes.
    if (st.marchGraph.trim(120) > 0) {
      st.halfGeomView = null
      st.reflRawView = null
      st.boundGiView = st.zeroHalfView
      needShadeBindRebuild = true
    }
    if (needShadeBindRebuild) rebuildShadeBind1(st)
    // Visibility was recorded above. Imported target stores escape to the rest of the frame or PICK/COUNT readback.
    const vis = [st.marchGraph.importTexture('vis0', st.vis0Tex, st.vis0View), st.marchGraph.importTexture('vis1', st.vis1Tex, st.vis1View)]
    const sceneColorH = st.marchGraph.importOutput(isReadback ? 'march-readback' : 'march-scene-color', null, to.color)
    const sceneDepthH = st.marchGraph.importOutput('march-scene-depth', null, to.depth)

    // Private denoised views are selected during execution. Keep their producers without extending raw scratch lifetimes.
    const shadeInputs: RgPassId[] = []
    const shadeReads = [...vis]
    const shadeWrites = [sceneColorH, sceneDepthH]
    if (!isReadback) {
      shadeWrites.push(st.marchGraph.importOutput('velocity', null, aux.velocityView),
        st.marchGraph.importOutput('surface-aux', null, aux.visNormalView))
      if (mirrors || st.panesWritten.has(aux.panes)) shadeWrites.push(st.marchGraph.importOutput('panes', aux.panes, aux.panesView))
    }
    if (runGtaoLive) {
      const gtaoH = st.marchGraph.createTransient({
        label: 'gtao-raw-ao',
        size: [halfPoolW, halfPoolH],
        format: 'rgba16float',
        usage: RG_TRANSIENT_RGBA16F_USAGE,
      })
      // Only the denoised view escapes. Raw AO can alias the next pass even when temporal AO is active.
      const ao = st.marchGraph.importOutput('gtao-denoised', st.gtaoPass!.texture, st.gtaoPass!.view)
      shadeReads.push(ao)
      st.marchGraph.addPass({
        name: 'march-gtao',
        kind: 'custom',
        reads: vis,
        writes: [gtaoH, ao],
        execute({ encoder: enc, resolveView }) {
          st.gtaoPass!.dispatch(enc, {
            vis0: st.vis0View,
            vis1: st.vis1View,
            normalSpace: 'world',
            normalEncoding: 'snorm',
            renderSize: [w, h],
            allocSize,
            projParams: {
              tanHalfFovY: view.tanHalf,
              aspect: w / h,
              near: NEAR,
              far: FAR,
              right: view.right,
              up: view.up,
              forward: view.forward,
            },
            radius: 12.0,
            power: 1.35,
            falloffRange: 0.55,
            maxScreenRadius: 96,
            slices: 2,
            steps: st.taaMetaOn ? 2 : 3,
            frameIndex: extra?.gtaoFrame ?? 0,
            halfRes: true,
            timestampWrites: extra?.gtaoTiming,
            prevViewProj: st.hasPrevView ? st.shadeExtraBuf.subarray(0, 16) : null,
            eyeLocal: [view.eye[0] - anchor[0], view.eye[1] - anchor[1], view.eye[2] - anchor[2]],
            eyeDelta: st.hasPrevView ? [view.eye[0] - st.prevEye[0], view.eye[1] - st.prevEye[1], view.eye[2] - st.prevEye[2]] : [0, 0, 0],
            prevForward: st.prevFwd,
            reset: !st.hasPrevView || Boolean(extra?.resetHistory),
            jitter: [jx, jy],
            surfTagInNormalAlpha: true,
            rawView: resolveView(gtaoH),
          })
          st.lastGtaoRan = true
        },
      })
    } else if (runGtao && st.gtaoPass && frozen?.has('gtao')) {
      st.lastGtaoRan = true
    } else {
      st.lastGtaoRan = false
    }

    let halfGeomH: RgTextureHandle | null = null
    let giAtrousOutH: RgTextureHandle | null = null
    if (runHalfGbuf) {
      ensureHalfGbufTextures(st, st.visAllocW, st.visAllocH)
      halfGeomH = st.marchGraph.createTransient({
        label: 'march-half-geom',
        size: [st.halfAllocW, st.halfAllocH],
        format: VIS_NORMAL_FORMAT,
        usage: RG_TRANSIENT_RGBA16F_USAGE,
      })
      const geomH = halfGeomH
      const half = {
        normal: geomH,
        depth: st.marchGraph.importTexture('half-depth', st.halfDepthTex, st.halfDepthView),
        velocity: st.marchGraph.importTexture('half-velocity', st.halfVelTex, st.halfVelView),
        material: st.marchGraph.importTexture('half-material', st.halfMatTex, st.halfMatView),
        albedo: st.marchGraph.importTexture('half-albedo', st.halfAlbedoTex, st.halfAlbedoView),
      }
      st.marchGraph.addPass({
        name: 'march-half-gbuf',
        kind: 'custom',
        reads: vis,
        writes: Object.values(half),
        execute({ encoder: enc, resolveView }) {
          const gView = resolveView(geomH)
          if (st.halfGeomView !== gView) {
            st.halfGeomView = gView
            rebuildShadeBind1(st)
          }
          const hgPass = enc.beginRenderPass({
            label: 'march-half-gbuf',
            colorAttachments: [
              { view: gView, loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 0] },
              { view: st.halfVelView, loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 0] },
              { view: st.halfMatView, loadOp: 'clear', storeOp: 'store', clearValue: [0.9, 0, 0, 0] },
              { view: st.halfAlbedoView, loadOp: 'clear', storeOp: 'store', clearValue: [1, 1, 1, 0] },
            ],
            depthStencilAttachment: { view: st.halfDepthView, depthLoadOp: 'clear', depthStoreOp: 'store', depthClearValue: 0 },
          })
          hgPass.setViewport?.(0, 0, halfW, halfH, 0, 1)
          hgPass.setScissorRect?.(0, 0, halfW, halfH)
          hgPass.setPipeline(st.halfGbufPipeline!)
          hgPass.setBindGroup(0, st.halfGbufBind0)
          hgPass.setBindGroup(1, st.halfGbufBind1!)
          hgPass.draw(3)
          hgPass.end()
        },
      })

      if (runGiPass) giAtrousOutH = addGiPasses(st, half, shadeInputs, giAtrousCount, extra, view, anchor, w, h, halfW, halfH, jx, jy)

      if (runRestirPass) addRestirPasses(st, half, shadeInputs, extra, view, anchor, w, h, halfW, halfH, jx, jy, clusterActiveCount)
    }

    if (runReflPass) {
      const reflRawH = st.marchGraph.createTransient({
        label: 'march-refl-raw',
        size: [halfPoolW, halfPoolH],
        format: 'rgba16float',
        usage: RG_TRANSIENT_RGBA16F_USAGE,
      })
      shadeInputs.push(st.marchGraph.addPass({
        name: 'march-refl',
        kind: 'custom',
        reads: vis,
        writes: [reflRawH],
        sideEffect: true, // Reset indirect args, advance ping-pong history and publish the new reflection view.
        execute({ encoder: enc, resolveView }) {
          ensureReflTextures(st, st.visAllocW, st.visAllocH, resolveView(reflRawH))
          st.reflParamsU32[0] = w; st.reflParamsU32[1] = h; st.reflParamsU32[2] = halfW; st.reflParamsU32[3] = halfH
          st.reflParamsU32[4] = reflFrame; st.reflParamsU32[5] = reflTemporalValid; st.reflParamsU32[6] = (flags & SHADOWS) !== 0 ? 1 : 0; st.reflParamsU32[7] = 0
          st.reflParamsF32[8] = st.prevReflW; st.reflParamsF32[9] = st.prevReflH; st.reflParamsF32[10] = st.prevFullW; st.reflParamsF32[11] = st.prevFullH
          st.device.queue.writeBuffer(st.reflParamsBuf!, 0, st.reflParamsRaw)
          enc.copyBufferToBuffer(st.reflArgsResetBuf!, 0, st.reflArgsBuf!, 0, 16)

          const clsPass = enc.beginComputePass({ label: 'march-refl-classify' })
          clsPass.setPipeline(st.reflClassifyPipe!)
          clsPass.setBindGroup(0, st.reflWorldBind0!)
          clsPass.setBindGroup(1, st.reflClassifyBind1!)
          clsPass.dispatchWorkgroups(Math.ceil(halfW / 8), Math.ceil(halfH / 8), 1)
          clsPass.end()

          const trPass = enc.beginComputePass({ label: 'march-refl-trace' })
          trPass.setPipeline(reflTracePipe!)
          trPass.setBindGroup(0, st.reflWorldBind0!)
          trPass.setBindGroup(1, st.reflTraceBind1!)
          trPass.setBindGroup(2, st.reflSkyBind2!)
          trPass.dispatchWorkgroupsIndirect(st.reflArgsBuf!, 0)
          trPass.end()

          const readIdx = st.reflPing
          const writeIdx = readIdx === 0 ? 1 : 0
          const denPass = enc.beginComputePass({ label: 'march-refl-denoise' })
          denPass.setPipeline(st.reflDenoisePipe!)
          denPass.setBindGroup(0, st.reflWorldBind0!)
          denPass.setBindGroup(1, st.reflDenoiseBind1![readIdx])
          denPass.dispatchWorkgroups(Math.ceil(halfW / 8), Math.ceil(halfH / 8), 1)
          denPass.end()

          st.reflPing = writeIdx
          st.prevReflW = halfW
          st.prevReflH = halfH
          st.prevFullW = w
          st.prevFullH = h
          st.lastReflTiles = halfW * halfH
          st.reflNeedsReset = false
          st.lastReflRan = true
          st.reflDispatches++
        },
      }))
    }

    // Keep halfGeom (and giAtrous1 when 2-pass) live through march-shade so nothing aliases over them.
    if (halfGeomH !== null) shadeReads.push(halfGeomH)
    if (giAtrousOutH !== null) shadeReads.push(giAtrousOutH)
    st.marchGraph.addPass({
      name: 'march-shade',
      kind: 'custom',
      dependsOn: shadeInputs,
      reads: shadeReads,
      writes: shadeWrites,
      execute({ encoder: enc }) {
        st.glassReady = !wantsMirrors || mirrors
        if (!isReadback) {
          if (mirrors) st.panesWritten.add(aux.panes)
          else if (st.panesWritten.has(aux.panes)) {
            enc.beginRenderPass({ label: 'march-panes-clear', colorAttachments: [{ view: aux.panesView, loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 0] }] }).end()
            st.panesWritten.delete(aux.panes)
          }
        }
        const colorAttachments: GPURenderPassColorAttachment[] = isReadback
          ? [{ view: to.color, loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 1] }]
          : [
              { view: to.color, loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 1] },
              { view: aux.velocityView, loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 0] },
              { view: aux.visNormalView, loadOp: 'clear', storeOp: 'store', clearValue: [1, 1, 1, 0] },
              ...(mirrors ? [{ view: aux.panesView, loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 0] } as const] : []),
            ]
        if (!isReadback) paceRan(PACE_GPU_SHADE)
        const passTiming: GPURenderPassTimestampWrites | undefined = timing
          ? timing.endOfPassWriteIndex !== undefined
            ? { querySet: timing.querySet, endOfPassWriteIndex: timing.endOfPassWriteIndex }
            : undefined
          : undefined
        const pass = enc.beginRenderPass({
          label: 'march-shade',
          colorAttachments,
          depthStencilAttachment: { view: to.depth, depthLoadOp: 'clear', depthStoreOp: 'store', depthClearValue: 0 },
          ...(passTiming ? { timestampWrites: passTiming } : {}),
        })
        pass.setViewport?.(0, 0, w, h, 0, 1)
        if (only) pass.setScissorRect?.(only[0], only[1], only[2], only[3])
        else pass.setScissorRect?.(0, 0, w, h)
        pass.setPipeline(activeShade)
        pass.setBindGroup(0, st.shadeBind0)
        const activeShadeBind1 = runSplitRefl && st.shadeBind1Refl ? st.shadeBind1Refl[st.reflPing] : st.shadeBind1
        if (activeShadeBind1) pass.setBindGroup(1, activeShadeBind1)
        pass.setBindGroup(2, resolveShadeBind2(st))
        pass.setBindGroup(3, resolveShadeBind3(st))
        if (!st.self.ablate?.has('shade')) pass.draw(3)
        pass.end()
      },
    })

    // Pass 2a: Deferred world decals projected over vis0/vis1 (blast scorches, laser scars, graffiti, posters).
    const activeDecals = st.extDecals ?? st.ownedDecals
    if (!isReadback && !only && st.vis0View && st.vis1View && activeDecals && activeDecals.count > 0 && (flags & (HEAT | COUNT | PICK | PLAIN)) === 0) {
      if (extra?.dt && extra.dt > 0) activeDecals.step(extra.dt, st.rain)
      if (activeDecals.count > 0) {
        st.marchGraph.addPass({
          name: 'march-decals',
          kind: 'custom',
          reads: [sceneColorH, ...vis],
          writes: [sceneColorH],
          execute({ encoder: enc }) {
            activeDecals.apply(enc, {
              target: to.color,
              format: targetFormat,
              vis0: st.vis0View,
              vis1: st.vis1View,
              view,
              aspect: w / h,
              viewportSize: [w, h],
              jitterPx: [jx, jy],
              rainWetness: st.rain,
              worldTime: time,
            })
          },
        })
      }
    }

    // Pass 2b + 2c: Adjacent color-only overlays (neon wall-wash + SDF clay preview) auto-merge via RenderGraph (#1495).
    if (wantNeon && st.vis0View && st.vis1View && (flags & (HEAT | COUNT | PICK | PLAIN)) === 0) {
      const neonPipe = st.neonPipelines.get(targetFormat)
      if (neonPipe) {
        if (!st.neonBind) {
          st.neonBind = st.device.createBindGroup({
            layout: st.neonLayout,
            entries: [
              { binding: 0, resource: { buffer: st.globals } },
              { binding: 1, resource: { buffer: st.looks } },
              { binding: 2, resource: st.vis0View },
              { binding: 3, resource: st.vis1View },
              { binding: 4, resource: { buffer: st.shadeExtra } },
            ],
          })
        }
        const nb = st.neonBind
        st.marchGraph.addPass({
          name: 'march-neon',
          kind: 'render',
          colorAttachments: [{ texture: sceneColorH, loadOp: 'load', storeOp: 'store' }],
          viewport: [w, h],
          scissor: only ? [only[0], only[1], only[2], only[3]] : [0, 0, w, h],
          reads: vis,
          execute({ pass: np }) {
            np.setPipeline(neonPipe)
            np.setBindGroup(0, nb)
            np.draw(3)
          },
        })
      } else {
        warmMarchNeon(st, targetFormat)
      }
    }

    if (!isReadback && !only && st.vis1View && st.extSdfSculpt && st.extSdfSculpt.count > 0 && (flags & (HEAT | COUNT | PICK | PLAIN)) === 0) {
      const clayPipe = st.sdfClayPipelines.get(targetFormat)
      if (clayPipe) {
        if (!st.sdfClayBind || st.sdfClayBoundBuf !== st.extSdfSculpt.buffer) {
          st.sdfClayBoundBuf = st.extSdfSculpt.buffer
          st.sdfClayBind = st.device.createBindGroup({
            label: 'march-sdf-clay-bg',
            layout: st.sdfClayLayout,
            entries: [
              { binding: 0, resource: { buffer: st.globals } },
              { binding: 1, resource: { buffer: st.shadeExtra } },
              { binding: 2, resource: { buffer: st.extSdfSculpt.buffer } },
              { binding: 3, resource: st.vis1View },
            ],
          })
        }
        const cb = st.sdfClayBind
        st.marchGraph.addPass({
          name: 'march-sdf-clay',
          kind: 'render',
          colorAttachments: [{ texture: sceneColorH, loadOp: 'load', storeOp: 'store' }],
          viewport: [w, h],
          scissor: [0, 0, w, h],
          reads: [vis[1]],
          execute({ pass: cp }) {
            cp.setPipeline(clayPipe)
            cp.setBindGroup(0, cb)
            cp.draw(3)
          },
        })
      } else {
        warmSdfClay(st, targetFormat)
      }
    }

    st.marchGraph.execute(encoder)
    if (!isReadback && st.pendingEditRegions.length) {
      let keep = 0
      for (let i = 0; i < st.pendingEditRegions.length; i++) {
        const e = st.pendingEditRegions[i]
        const age = (e.age ?? 0) + 1
        if (age <= 4) {
          e.age = age
          st.pendingEditRegions[keep++] = e
        }
      }
      st.pendingEditRegions.length = keep
    }
  } else {
    st.lastGtaoRan = false
    st.glassReady = !wantsMirrors || mirrors
    if (!isReadback) {
      if (mirrors) st.panesWritten.add(aux.panes)
      else if (st.panesWritten.has(aux.panes)) {
        encoder.beginRenderPass({ label: 'march-panes-clear', colorAttachments: [{ view: aux.panesView, loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 0] }] }).end()
        st.panesWritten.delete(aux.panes)
      }
    }
    const colorAttachments: GPURenderPassColorAttachment[] = isReadback
      ? [{ view: to.color, loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 1] }]
      : [
          { view: to.color, loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 1] },
          ...(mirrors ? [{ view: aux.panesView, loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 0] } as const] : []),
        ]
    if (!isReadback) paceRan(PACE_GPU_SHADE)
    const pass = encoder.beginRenderPass({
      label: 'march-shade',
      colorAttachments,
      depthStencilAttachment: { view: to.depth, depthLoadOp: 'clear', depthStoreOp: 'store', depthClearValue: 0 },
      ...(timing ? { timestampWrites: timing } : {}),
    })
    pass.setViewport?.(0, 0, w, h, 0, 1)
    if (only) pass.setScissorRect?.(only[0], only[1], only[2], only[3])
    else pass.setScissorRect?.(0, 0, w, h)
    pass.setPipeline(activeShade)
    pass.setBindGroup(0, st.shadeBind0)
    pass.setBindGroup(2, resolveShadeBind2(st))
    pass.setBindGroup(3, resolveShadeBind3(st))
    if (!st.self.ablate?.has('shade')) pass.draw(3)
    pass.end()
  }

  // Pass 2c-sbv: Opt-in raytraced tile-binned Dynamic SBVs reading from the unified 4^3 paged brick pool (#1776).
  // Runs strictly behind `?brickmap=paged` (`world.options.pagedCore`) with 0 cost on the Public Release 1 cutline.
  const activeSbv = st.world.options.pagedCore ? (st.extDynamicSbv ?? st.ownedDynamicSbv) : null
  if (!isReadback && !only && runCompute && activeSbv && (flags & (HEAT | COUNT | PICK | PLAIN)) === 0) {
    if (activeSbv.count > 0) {
      const pagedStats = st.world.paged?.stats
      if (pagedStats) activeSbv.setPoolPressure(pagedStats.committedBytes, st.world.poolBuffer.size)
      activeSbv.render(encoder, to, view, {
        poolBuffer: st.world.poolBuffer,
        globalsBuffer: st.globals,
        looksBuffer: st.looks,
        sunMapView: st.sunMaps.all,
        localLightsBuffer: st.localLights.buffer,
        anchor: anchor as [number, number, number],
        velocityView: aux.velocityView,
        jitterPx: [jx, jy],
        resetHistory: Boolean(extra?.resetHistory) || !st.hasPrevView,
        preserveHistory: Boolean(extra?.preserveHistory),
        format: targetFormat,
      })
    } else if (!extra?.preserveHistory) {
      activeSbv.noteEmptyFrame()
    }
  }

  // Pass 2d: Optional local time-bubble overlay (rewind.ts) when bubbles are active.
  if (!isReadback && !only && st.extRewind && st.extRewind.bubbles.count > 0 && targetFormat === st.format && (flags & (HEAT | COUNT | PICK | PLAIN)) === 0) {
    st.extRewind.drawBubbles(encoder, to, rawView, time, {
      velocityView: aux.velocityView,
      viewportSize: [w, h],
    })
  }

  if (!isReadback) {
    st.prevEye[0] = view.eye[0]; st.prevEye[1] = view.eye[1]; st.prevEye[2] = view.eye[2]
    st.prevFwd[0] = view.forward[0]; st.prevFwd[1] = view.forward[1]; st.prevFwd[2] = view.forward[2]
    st.prevRight[0] = view.right[0]; st.prevRight[1] = view.right[1]; st.prevRight[2] = view.right[2]
    st.prevUp[0] = view.up[0]; st.prevUp[1] = view.up[1]; st.prevUp[2] = view.up[2]
    st.prevCam.tanHalf = view.tanHalf
    st.prevAspect = w / h
    st.hasPrevView = true
  }
}
