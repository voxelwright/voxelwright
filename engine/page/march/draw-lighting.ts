import type { MarchState } from './state.ts'
import { NEAR, FAR } from '../../probe/gpu.ts'
import type { View, MarcherDrawExtra } from './types.ts'
import { lightsNow } from './globals.ts'
import { GLOBALS_LIGHT_SUN_F32 } from './config.ts'
import { rebuildShadeBind1, ensureRestirPacked, restirPackedLayers } from './resources.ts'
import { paceRan, PACE_GPU_GI, PACE_GPU_RESTIR } from '../pace-probe.ts'
import { GI_BOUNCE_FEEDBACK, GI_SKY_GAIN, GI_SUN_GAIN } from '../gi/sample.ts'
import { type RgPassId, type RgTextureHandle, RG_TRANSIENT_RGBA16F_USAGE } from '../render-graph.ts'

export type HalfGbuffer = Record<'normal' | 'depth' | 'velocity' | 'material' | 'albedo', RgTextureHandle>

/**
 * Whether a frame traces the bounce light's volumes as an earlier one left them (engine/page/turns.ts). Not that it is timed:
 * the clock takes a frame that makes them (`Marcher.giCarried`), else every timed frame made them, turn or not.
 */
export const carriesLight = (extra: Pick<MarcherDrawExtra, 'giCarry' | 'giForceFull' | 'giReset' | 'giTiming'> | undefined, lit: boolean): boolean =>
  Boolean(extra?.giCarry) && !extra?.giForceFull && !extra?.giReset && lit

/**
 * The march's half-resolution lighting passes, added to the frame's render graph by `drawMarch` (#1603): the voxel
 * GI trace with its temporal and a-trous filters, and ReSTIR direct light from the clustered local lights. Both read
 * the half-res G-buffer that `drawMarch` writes first.
 */
export function addGiPasses(st: MarchState, half: HalfGbuffer, shadeInputs: RgPassId[], giAtrousCount: number, extra: MarcherDrawExtra | undefined, view: View, anchor: [number, number, number], w: number, h: number, halfW: number, halfH: number, jx: number, jy: number): RgTextureHandle | null {
  let outH: RgTextureHandle | null = null
  const giRawH = st.marchGraph.createTransient({
    label: 'gi-raw',
    size: [st.halfAllocW, st.halfAllocH],
    format: 'rgba16float',
    usage: RG_TRANSIENT_RGBA16F_USAGE,
  })
  if (giAtrousCount === 2) {
    outH = st.marchGraph.createTransient({
      label: 'gi-atrous-1',
      size: [st.halfAllocW, st.halfAllocH],
      format: 'rgba16float',
      usage: RG_TRANSIENT_RGBA16F_USAGE,
    })
  }
  const atrous1H = outH ?? giRawH
  shadeInputs.push(st.marchGraph.addPass({
    name: 'march-gi',
    kind: 'custom',
    reads: [half.normal, half.depth, half.velocity, half.material],
    writes: outH ? [giRawH, outH] : [giRawH],
    sideEffect: true, // Persistent radiance cascades and SVGF history, including reset frames.
    execute({ encoder: enc, resolveTexture, resolveView }) {
      const lb = GLOBALS_LIGHT_SUN_F32
      const hDay = st.day
      const golden = st.low * hDay * (1 - Math.max(st.rain, st.cloud))
      const sunScale = GI_SUN_GAIN.base + GI_SUN_GAIN.day * hDay
      st.giSunIrrBuf[0] = st.f[lb] * sunScale
      st.giSunIrrBuf[1] = st.f[lb + 1] * sunScale
      st.giSunIrrBuf[2] = st.f[lb + 2] * sunScale
      const skyZenDay = GI_SKY_GAIN.base + GI_SKY_GAIN.day * hDay
      st.giSkyZenithBuf[0] = st.f[lb + 4] * (1 + 0.08 * golden) * skyZenDay
      st.giSkyZenithBuf[1] = st.f[lb + 5] * (1 + 0.03 * golden) * skyZenDay
      st.giSkyZenithBuf[2] = st.f[lb + 6] * (1 - 0.04 * golden) * skyZenDay
      const skyHorDay = 1.04 + 1.56 * hDay
      const horWarm = 0.28 * golden
      const baseHorR = (st.f[lb + 4] * 0.62 + st.f[lb + 12] * 0.38 * 1.16) * hDay + st.f[lb + 4] * (1 - hDay)
      const baseHorG = (st.f[lb + 5] * 0.62 + st.f[lb + 13] * 0.38 * 1.01) * hDay + st.f[lb + 5] * (1 - hDay)
      const baseHorB = (st.f[lb + 6] * 0.62 + st.f[lb + 14] * 0.38 * 0.84) * hDay + st.f[lb + 6] * (1 - hDay)
      st.giSkyHorizonBuf[0] = (baseHorR * (1 - horWarm) + st.f[lb + 16] * horWarm * 0.65) * skyHorDay
      st.giSkyHorizonBuf[1] = (baseHorG * (1 - horWarm) + st.f[lb + 17] * horWarm * 0.65) * skyHorDay
      st.giSkyHorizonBuf[2] = (baseHorB * (1 - horWarm) + st.f[lb + 18] * horWarm * 0.65) * skyHorDay
      const gndDay = 0.28 + 0.24 * hDay
      st.giSkyGroundBuf[0] = gndDay * (1.14 + 0.24 * golden) * st.f[lb + 7]
      st.giSkyGroundBuf[1] = gndDay * (1.00 + 0.10 * golden) * st.f[lb + 7]
      st.giSkyGroundBuf[2] = gndDay * (0.84 - 0.08 * golden) * st.f[lb + 7]
      st.giSkyObj.sunGlow = (0.15 + 0.32 * st.low) * hDay * (1 - Math.max(st.rain, st.cloud))

      // QUARANTINED POST-V1 (#1875): Phase 6 GI only executes when explicitly opted in and active.
      if (st.extPhase6Gi?.isActive) {
        const p6View = st.extPhase6Gi.dispatch(enc, {
          depth: st.halfDepthView,
          normal: resolveView(half.normal),
          albedo: st.halfAlbedoView,
          material: st.halfMatView,
          worldBindGroup: st.beamBind0,
          renderSize: [halfW, halfH],
          camera: {
            eyeWorld: view.eye,
            forward: view.forward,
            right: view.right,
            up: view.up,
            tanHalf: view.tanHalf,
            aspect: w / h,
            near: NEAR,
            far: FAR,
          },
          anchorCells: anchor,
          jitter: [jx, jy],
          fullRes: [w, h],
          sunDir: st.sunMaps.s,
          sunIrradiance: st.giSunIrrBuf,
          skyZenith: st.giSkyZenithBuf,
          skyHorizon: st.giSkyHorizonBuf,
          dt: extra?.dt,
          forceRefresh: Boolean(extra?.giForceFull || extra?.giReset),
          reset: Boolean(extra?.giReset),
        })
        if (p6View) {
          if (p6View !== st.boundGiView) {
            st.boundGiView = p6View
            rebuildShadeBind1(st)
          }
          paceRan(PACE_GPU_GI)
          st.lastGiRan = true
          st.lastLegacyGiRan = false
          return
        }
      }
      if (!st.extGi || !st.voxelizer) return
      const giForceFull = Boolean(extra?.giForceFull || extra?.giReset)
      const giStride = giForceFull ? 1 : (extra?.giAmortizeStride ?? 8)
      const activeSkyline = extra?.giSkylineRadiance !== undefined ? extra.giSkylineRadiance : st.skylineFeed
      // Keep fast cascade gather & SVGF history whenever live dynamic emitters (blasts, driven
      // vehicle headlights, skyline video radiance, flames, or declarative emitters) are active.
      const giDynamicLighting = Boolean(
        giForceFull
        || st.voxelizer.emitterCount > 0
        || activeSkyline != null
        || (extra?.giFlames && extra.giFlames.length > 0)
        || (extra?.giEmitters && extra.giEmitters.length > 0),
      )
      const carried = carriesLight(extra, st.extGi.lit)
      st.lastGiCarried = carried
      if (!carried) {
        const sources = st.voxelizer!.voxelize(enc, {
          cameraPosCells: view.eye,
          anchor,
          dark: lightsNow(st),
          day: st.day,
          flames: extra?.giFlames,
          emitters: extra?.giEmitters,
          skylineRadiance: activeSkyline ?? undefined,
          amortizeStride: giStride,
          forceFull: giForceFull,
          beginTimestamp: extra?.giTiming?.cascadeBegin,
        })
        st.extGi!.inject(
          enc,
          {
            cameraPosCells: view.eye,
            cascadeSources: sources,
            sunDir: st.sunMaps.s,
            sunIrradiance: st.giSunIrrBuf,
            sky: st.giSkyObj,
            bounceFeedback: GI_BOUNCE_FEEDBACK,
            amortizeStride: giStride,
            gatherRays: giForceFull ? 8 : 6,
            forceFull: giForceFull,
            dynamicLighting: giDynamicLighting,
            reset: Boolean(extra?.giReset),
          },
          extra?.giTiming?.cascadeEnd ? { all: extra.giTiming.cascadeEnd } : undefined,
        )
      }
      const giOut = st.extGi!.traceAndDenoise(
        enc,
        {
          depth: st.halfDepthView,
          normal: resolveView(half.normal),
          velocity: st.halfVelView,
          renderSize: [halfW, halfH],
          allocSize: [st.halfAllocW, st.halfAllocH],
          camera: {
            eye: view.eye,
            forward: view.forward,
            right: view.right,
            up: view.up,
            tanHalf: view.tanHalf,
            aspect: w / h,
            near: NEAR,
            far: FAR,
          },
          sunDir: st.sunMaps.s,
          sky: st.giSkyObj,
          spp: 1,
          atrousPasses: 3,
          surfTag: st.halfMatView,
          reset: Boolean(extra?.giReset || extra?.giSvgfReset),
          dynamicLighting: giDynamicLighting,
          scratchRaw: { texture: resolveTexture(giRawH), view: resolveView(giRawH) },
          scratchAtrous: { texture: resolveTexture(atrous1H), view: resolveView(atrous1H) },
        },
        extra?.giTiming && (extra.giTiming.trace || extra.giTiming.svgfBegin || extra.giTiming.svgfEnd)
          ? {
              trace: extra.giTiming.trace,
              temporal: extra.giTiming.svgfBegin,
              atrous: extra.giTiming.svgfEnd,
            }
          : undefined,
      )
      if (giOut !== st.boundGiView) {
        st.boundGiView = giOut
        rebuildShadeBind1(st)
      }
      paceRan(PACE_GPU_GI)
      st.lastGiRan = true
      st.lastLegacyGiRan = true
    },
  }))
  return outH
}

export function addRestirPasses(st: MarchState, half: HalfGbuffer, shadeInputs: RgPassId[], extra: MarcherDrawExtra | undefined, view: View, anchor: [number, number, number], w: number, h: number, halfW: number, halfH: number, jx: number, jy: number, clusterActiveCount: number): void {
  const restirAH = st.marchGraph.createTransient({
    label: 'restir-scratch-a',
    size: [st.halfAllocW, st.halfAllocH],
    format: 'rgba16float',
    usage: RG_TRANSIENT_RGBA16F_USAGE,
  })
  const restirBH = st.marchGraph.createTransient({
    label: 'restir-scratch-b',
    size: [st.halfAllocW, st.halfAllocH],
    format: 'rgba16float',
    usage: RG_TRANSIENT_RGBA16F_USAGE,
  })
  shadeInputs.push(st.marchGraph.addPass({
    name: 'march-restir',
    kind: 'custom',
    reads: Object.values(half),
    writes: [restirAH, restirBH],
    sideEffect: true, // Reservoir history and packed light layers (direct writes or fallback copies).
    execute({ encoder: enc, resolveView, resolveTexture }) {
      const c = st.localLights.clustered!
      st.restirJitterBuf[0] = jx * 0.5 - 0.25
      st.restirJitterBuf[1] = jy * 0.5 - 0.25
      const layers = restirPackedLayers(st, halfW, halfH)
      const scratchAView = resolveView(restirAH)
      const scratchBView = resolveView(restirBH)
      const restirOut = st.extRestir!.dispatch(
        enc,
        {
          depth: st.halfDepthView,
          normal: resolveView(half.normal),
          albedo: st.halfAlbedoView,
          material: st.halfMatView,
          velocity: st.halfVelView,
          lightsBuffer: c.lightsBuffer,
          lightCount: clusterActiveCount,
          cluster: {
            gridBuffer: c.clusterGridBuffer,
            indexBuffer: c.lightIndexBuffer,
            indexPoolCapacity: c.indexPoolCapacity,
          },
          occlusionBindGroup: st.beamBind0,
          camera: {
            eye: view.eye,
            forward: view.forward,
            right: view.right,
            up: view.up,
            tanHalf: view.tanHalf,
            aspect: w / h,
            near: NEAR,
            far: FAR,
            jitter: st.restirJitterBuf,
          },
          renderSize: [halfW, halfH],
          anchor,
          wetness: st.rain,
          shadowBias: 3.0,
          reset: Boolean(extra?.restirReset),
          frameIndex: extra?.restirFrame,
          dt: extra?.restirDt,
          lodDisocclusionAware: extra?.restirLodAware
            ?? (st.extPhase6Gi?.isActive ? st.extPhase6Gi.activeSpec.restirLodAware : undefined)
            ?? (!st.isPhone && !st.fastShadeOn && st.restirLodEnabled),
          editRegions: extra?.restirEditRegions ?? (st.pendingEditRegions?.length ? st.pendingEditRegions : undefined),
          scratchA: scratchAView,
          scratchB: scratchBView,
          outputLayers: layers,
        },
      )
      // The scene denoiser wrote the light into the shade's two layers itself (#1681); any other evaluator is copied in.
      if (restirOut !== layers.diffuse) {
        const packed = ensureRestirPacked(st, halfW, halfH)
        const diffuseSrc = restirOut === scratchAView
          ? resolveTexture(restirAH)
          : restirOut === scratchBView
            ? resolveTexture(restirBH)
            : st.extRestir!.outputTexture
        enc.copyTextureToTexture({ texture: diffuseSrc }, { texture: packed, origin: [0, 0, 0] }, [halfW, halfH, 1])
        const specSrc = st.extRestir!.specOutputTexture
        if (specSrc.width >= halfW && specSrc.height >= halfH) {
          enc.copyTextureToTexture({ texture: specSrc }, { texture: packed, origin: [0, 0, 1] }, [halfW, halfH, 1])
        }
      }
      if (st.restirPackedView && st.restirPackedView !== st.boundRestirView) {
        st.boundRestirView = st.restirPackedView
        rebuildShadeBind1(st)
      }
      paceRan(PACE_GPU_RESTIR)
      st.lastRestirRan = true
    },
  }))
}
