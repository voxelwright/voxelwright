// The last pass itself (#1603): picks the composite pipeline variant, binds the frame and draws to the swapchain.
import type { GlowState } from './state.ts'
import { createRenderPipelineAsync } from '../pipeline-registry.ts'
import { shader } from '../../probe/gpu.ts'
import { PORTAL_CODE, GT7, TONEMAP_ACES } from './tonemap.ts'
import { DAY_EXPOSURE, NIGHT_EXPOSURE, EXPOSURE_OFFSET } from './exposure.ts'
import type { GlowSource, PortalMask, FxPass, WarmFirst5mOptions } from './types.ts'
import { type PostFx, warmFx, fxLive, fxNeedsFullPass, writeFx, fxPipeFor, fxOverlayPipeFor } from './lens-fx.ts'
import { type GlowLookInput, isMotionBlurActive, isDofActive, isLookCompositeActive, MOTION_TILE_K, packMotionUniforms, packLookUniforms } from '../looks.ts'
import { type CombatOpticsInput, isCombatOpticsActive, createCombatOptics } from '../combat-optics.ts'
import { type DrivingOpticsInput, isDrivingOpticsActive, createDrivingOptics } from '../driving-optics.ts'
import { type AtmosphereOpticsInput, isAtmosphereOpticsActive, createAtmosphereOptics } from '../atmosphere-optics.ts'
import { ensureLookSync, ensureLookComputeTargets, lookPipeFor } from './looks.ts'
import { keep } from './bloom.ts'
import { variantLabel, compositeConstants, bind } from './binds.ts'

export function lastPipeFor(gs: GlowState, mask: number): GPURenderPipeline {
  const ready = gs.lastPipes[mask]
  if (ready) return ready
  if (!gs.lastMaking[mask]) {
    gs.lastMaking[mask] = true
    void createRenderPipelineAsync(gs.device, {
      label: `glow last${variantLabel(gs, mask)}`,
      layout: gs.basePipeLayout,
      vertex: { module: gs.glowMod, entryPoint: 'vs' },
      fragment: { module: gs.glowMod, entryPoint: 'last', constants: compositeConstants(gs, mask), targets: [{ format: gs.gpu.format }] },
    }, { warmPhase: 'first5m' }).then((p) => { gs.lastPipes[mask] = p }, (e) => { gs.lastMaking[mask] = false; console.error('glow last variant failed', e) })
  }
  // Start the weather variant independently, even if the first rainy frame
  // is scoped. Dropping the scope bit limits the fallback to one lookup.
  if (mask & 4) return lastPipeFor(gs, mask & 3)
  return gs.lastPipes[mask & 1] ?? gs.lastPlain
}

export function warmPortalMaskVariant(gs: GlowState, scoped: 0 | 1) {
  if (!gs.portalMod || gs.portalMaskPipes[scoped] || gs.portalMaskMaking[scoped]) return
  gs.portalMaskMaking[scoped] = true
  void createRenderPipelineAsync(gs.device, {
    label: `glow applyPortalMask${scoped ? ' scope' : ''}`,
    layout: gs.portalPipeLayout,
    vertex: { module: gs.portalMod, entryPoint: 'vs' },
    fragment: {
      module: gs.portalMod,
      entryPoint: 'applyPortalMask',
      constants: { SCOPE: scoped },
      targets: [{
        format: gs.gpu.format,
        blend: {
          color: { srcFactor: 'zero', dstFactor: 'src-alpha', operation: 'add' },
          alpha: { srcFactor: 'one', dstFactor: 'zero', operation: 'add' },
        },
      }],
    },
  }, { warmPhase: 'lazy' }).then((p) => { gs.portalMaskPipes[scoped] = p }, (e) => { gs.portalMaskMaking[scoped] = false; console.error('glow applyPortalMask pipeline failed', e) })
}

export function warmPortalVariant(gs: GlowState, mask: number) {
  if (!gs.portalMod || gs.portalPipes[mask]) return
  // A failed fallback can retry while the scoped pipeline is still pending.
  if (mask & 4) warmPortalVariant(gs, mask & 3)
  if (gs.portalMaking[mask]) return
  gs.portalMaking[mask] = true
  void createRenderPipelineAsync(gs.device, {
    label: `glow lastPortal${variantLabel(gs, mask)}`,
    layout: gs.portalPipeLayout,
    vertex: { module: gs.portalMod, entryPoint: 'vs' },
    fragment: { module: gs.portalMod, entryPoint: 'lastPortal', constants: compositeConstants(gs, mask), targets: [{ format: gs.gpu.format }] },
  }, { warmPhase: 'lazy' }).then((p) => { gs.portalPipes[mask] = p }, (e) => { gs.portalMaking[mask] = false; console.error('glow lastPortal pipeline failed', e) })
}

export function warmPortal(gs: GlowState, mask: number = 0) {
  if (gs.portalMod) { warmPortalVariant(gs, mask); warmPortalMaskVariant(gs, (mask & 4) ? 1 : 0); return }
  if (gs.portalModMaking) return
  gs.portalModMaking = true
  void shader(gs.device, 'glow portal', PORTAL_CODE)
    .then((mod) => {
      gs.portalMod = mod
      warmPortalVariant(gs, 0)
      warmPortalMaskVariant(gs, 0)
      if (mask !== 0) warmPortalVariant(gs, mask)
      if (mask & 4) warmPortalMaskVariant(gs, 1)
    }, (e) => { gs.portalModMaking = false; console.error('glow portal shader failed', e) })
}

export function portalPipeFor(gs: GlowState, mask: number): GPURenderPipeline | null {
  const p = gs.portalPipes[mask]
  if (p) return p
  warmPortal(gs, mask)
  return gs.portalPipes[mask & 3] ?? gs.portalPipes[mask & 1] ?? gs.portalPipes[0]
}

export function portalMaskPipeFor(gs: GlowState, mask: number): GPURenderPipeline | null {
  const scoped: 0 | 1 = (mask & 4) ? 1 : 0
  const p = gs.portalMaskPipes[scoped]
  if (p) return p
  warmPortal(gs, mask)
  return gs.portalMaskPipes[0]
}

/** The softening behind an open wheel (#2414): its blur's radius as a share of the picture's height, and the light it keeps. */
const VEIL_RADIUS = 0.0042, VEIL_LIGHT = 0.6

export function writeU(gs: GlowState, idx: number, stepX: number, stepY: number, strength: number, pad: number, tr: number, tg: number, tb: number, ta: number, uvMaxX: number, uvMaxY: number, uvClampX: number, uvClampY: number, spreadMaxX: number = 1, spreadMaxY: number = 1, exposure: number = DAY_EXPOSURE, rcasSharp: number = 0, rainAspect: number = 1, rainT: number = 0, rainStr: number = 0, sW: number = 1, sH: number = 1, sStepX: number = 0, sStepY: number = 0, sheltered: boolean = false) {
  gs.scratch[0] = stepX; gs.scratch[1] = stepY; gs.scratch[2] = strength; gs.scratch[3] = pad
  gs.scratch[4] = tr; gs.scratch[5] = tg; gs.scratch[6] = tb; gs.scratch[7] = ta
  gs.scratch[8] = uvMaxX; gs.scratch[9] = uvMaxY; gs.scratch[10] = uvClampX; gs.scratch[11] = uvClampY
  gs.scratch[12] = spreadMaxX; gs.scratch[13] = spreadMaxY; gs.scratch[14] = rcasSharp; gs.scratch[15] = exposure
  gs.scratch[16] = rainAspect; gs.scratch[17] = rainT; gs.scratch[18] = rainStr; gs.scratch[19] = sheltered ? 1 : 0
  gs.scratch[20] = sW; gs.scratch[21] = sH; gs.scratch[22] = sStepX; gs.scratch[23] = sStepY
  // The final composite alone is softened behind an open wheel: a blur as wide on every screen, and the light it keeps.
  const veiled = idx === 3 && gs.veiled
  const radius = veiled ? (uvMaxY / Math.max(sStepY, 1e-6)) * VEIL_RADIUS : 0
  gs.scratch[24] = radius * sStepX; gs.scratch[25] = radius * sStepY; gs.scratch[26] = veiled ? VEIL_LIGHT : 1; gs.scratch[27] = veiled ? 1 : 0
  gs.device.queue.writeBuffer(gs.blocks[idx], 0, gs.scratch)
}

export function pass(gs: GlowState, encoder: GPUCommandEncoder, pipeline: GPURenderPipeline, bg: GPUBindGroup, to: GPUTextureView, onto: boolean = false, viewport?: readonly [number, number]) {
  const p = encoder.beginRenderPass({ label: 'glow-composite', colorAttachments: [{ view: to, loadOp: onto ? 'load' : 'clear', storeOp: 'store', clearValue: [0, 0, 0, 1] }] })
  if (viewport) {
    p.setViewport(0, 0, viewport[0], viewport[1], 0, 1)
    p.setScissorRect(0, 0, viewport[0], viewport[1])
  }
  p.setPipeline(pipeline)
  p.setBindGroup(0, bg)
  p.draw(3)
  p.end()
}

export function setExposureScale(gs: GlowState, scale: number) {
  gs.exposureScale = Number.isFinite(scale) ? Math.max(0.05, Math.min(8.0, scale)) : 1.0
}

export function draw(gs: GlowState, encoder: GPUCommandEncoder, from: GlowSource, to: GPUTextureView, rain: number = 0, time: number = 0, grade: readonly [number, number] = [1.25, 0.35], night: number = 0, tint: readonly [number, number, number] = [1, 1, 1], drive: number = 0, drift: number = 0, fx: PostFx | null = null, depth: GPUTextureView | null = null, portal: PortalMask | null = null, look: GlowLookInput | null = null, skyDay: number = 1 - night, gameRate: number = 1, lowSun: number = 0, rcas: number = 0, scope?: readonly [number, number] | "warm", combatOptics: CombatOpticsInput | null = null, shelteredSize?: readonly [number, number], drivingOptics: DrivingOpticsInput | null = null, atmosphereOptics: AtmosphereOpticsInput | null = null) {
  const scopeSize = scope === 'warm' ? undefined : scope
  const depthSize = scopeSize ?? shelteredSize
  const wantMotion = isMotionBlurActive(look)
  const wantDof = isDofActive(look)
  const wantLookComposite = isLookCompositeActive(look)
  const wantAlbedoBloom = Boolean(look?.buffers?.surfaceAux && look.albedoPreserveBloom !== false)
  const anyLookPass = wantMotion || wantDof || wantLookComposite || wantAlbedoBloom

  const ls = anyLookPass ? ensureLookSync(gs) : null
  const buffers = look?.buffers ?? null
  const effDepth = buffers?.depth ?? depth ?? null
  const srcW = from.size[0], srcH = from.size[1]
  const auxW = buffers?.renderSize ? buffers.renderSize[0] : srcW
  const auxH = buffers?.renderSize ? buffers.renderSize[1] : srcH

  // Optional pre-bloom linear HDR stages: Stage A (McGuire 2-stage velocity-tile motion blur) -> Stage B (Halo-free DoF + anamorphic bokeh).
  let workSrc: GlowSource = from
  if (ls && (wantMotion || wantDof)) {
    const lookAlloc = from.allocSize ?? from.size
    ensureLookComputeTargets(gs, ls, Math.max(srcW, lookAlloc[0]), Math.max(srcH, lookAlloc[1]), wantMotion, wantDof)
    const groupsX = (srcW + 7) >> 3
    const groupsY = (srcH + 7) >> 3

    if (wantMotion && buffers?.velocity && effDepth && ls.tileMaxView && ls.neighborMaxView && ls.motionOutTex && ls.motionOutView) {
      const activeTileW = Math.max(1, Math.ceil(srcW / MOTION_TILE_K))
      const activeTileH = Math.max(1, Math.ceil(srcH / MOTION_TILE_K))
      const mStrength = Math.max(0, Math.min(6, look?.motionBlur ?? 0))
      const mMaxPx = Math.max(4, Math.min(48, look?.motionBlurMaxPx ?? 24))
      const workAlloc = workSrc.allocSize ?? workSrc.size
      packMotionUniforms(
        gs.motionScratch,
        srcW, srcH, auxW, auxH,
        activeTileW, activeTileH, mStrength, mMaxPx,
        srcW / workAlloc[0], srcH / workAlloc[1], time,
        look?.view, look?.aspect ?? (srcW / Math.max(1, srcH)), look?.heroMask,
      )
      gs.device.queue.writeBuffer(ls.motionUbo, 0, gs.motionScratch)

      if (
        !ls.mBgTile || !ls.mBgNeigh || !ls.mBgGather
        || ls.mVel !== buffers.velocity || ls.mDepth !== effDepth || ls.mColor !== workSrc.color
        || ls.mTileOut !== ls.tileMaxView || ls.mNeighOut !== ls.neighborMaxView || ls.mOut !== ls.motionOutView
      ) {
        ls.mVel = buffers.velocity
        ls.mDepth = effDepth
        ls.mColor = workSrc.color
        ls.mTileOut = ls.tileMaxView
        ls.mNeighOut = ls.neighborMaxView
        ls.mOut = ls.motionOutView
        ls.mBgTile = gs.device.createBindGroup({
          layout: ls.motionLayout,
          entries: [
            { binding: 0, resource: { buffer: ls.motionUbo } },
            { binding: 1, resource: buffers.velocity },
            { binding: 2, resource: effDepth },
            { binding: 3, resource: ls.dummyColor },
            { binding: 4, resource: ls.dummyColor },
            { binding: 5, resource: workSrc.color },
            { binding: 6, resource: ls.tileMaxView },
          ],
        })
        ls.mBgNeigh = gs.device.createBindGroup({
          layout: ls.motionLayout,
          entries: [
            { binding: 0, resource: { buffer: ls.motionUbo } },
            { binding: 1, resource: buffers.velocity },
            { binding: 2, resource: effDepth },
            { binding: 3, resource: ls.tileMaxView },
            { binding: 4, resource: ls.dummyColor },
            { binding: 5, resource: workSrc.color },
            { binding: 6, resource: ls.neighborMaxView },
          ],
        })
        ls.mBgGather = gs.device.createBindGroup({
          layout: ls.motionLayout,
          entries: [
            { binding: 0, resource: { buffer: ls.motionUbo } },
            { binding: 1, resource: buffers.velocity },
            { binding: 2, resource: effDepth },
            { binding: 3, resource: ls.tileMaxView },
            { binding: 4, resource: ls.neighborMaxView },
            { binding: 5, resource: workSrc.color },
            { binding: 6, resource: ls.motionOutView },
          ],
        })
      }

      // Stage 1: TileMax (16x16 workgroup reduction)
      const p1 = encoder.beginComputePass({ label: 'glow-motion-tilemax' })
      p1.setPipeline(ls.tileMaxPipe)
      p1.setBindGroup(0, ls.mBgTile)
      p1.dispatchWorkgroups(activeTileW, activeTileH)
      p1.end()

      // Stage 2: NeighborMax (3x3 tile dilation)
      const p2 = encoder.beginComputePass({ label: 'glow-motion-neighbormax' })
      p2.setPipeline(ls.neighborMaxPipe)
      p2.setBindGroup(0, ls.mBgNeigh)
      p2.dispatchWorkgroups((activeTileW + 7) >> 3, (activeTileH + 7) >> 3)
      p2.end()

      // Stage 3: Soft depth-aware directional gather
      const p3 = encoder.beginComputePass({ label: 'glow-motion-blur' })
      p3.setPipeline(ls.motionBlurPipe)
      p3.setBindGroup(0, ls.mBgGather)
      p3.dispatchWorkgroups(groupsX, groupsY)
      p3.end()

      gs.motionWorkSrc.texture = ls.motionOutTex
      gs.motionWorkSrc.color = ls.motionOutView
      gs.motionWorkSizeScratch[0] = srcW; gs.motionWorkSizeScratch[1] = srcH
      gs.motionWorkAllocScratch[0] = ls.capW; gs.motionWorkAllocScratch[1] = ls.capH
      workSrc = gs.motionWorkSrc
    }

    if (wantDof && look?.dof && effDepth && ls.dofCocView && ls.dofOutTex && ls.dofOutView) {
      const d = look.dof
      const focusDepth = Math.max(1, d.focusDepth)
      const aperture = Math.max(0, Math.min(24, d.aperture))
      const focusRange = Math.max(0, d.focusRange ?? focusDepth * 0.08)
      const aniso = Math.max(1, Math.min(3, d.anamorphicRatio ?? 1.0))
      const bokehBoost = Math.max(0, Math.min(6, d.bokehBoost ?? 1.6))
      const hasSurfAux = Boolean(buffers?.surfaceAux)

      gs.dofScratch[0] = srcW; gs.dofScratch[1] = srcH; gs.dofScratch[2] = auxW; gs.dofScratch[3] = auxH
      gs.dofScratch[4] = focusDepth; gs.dofScratch[5] = aperture; gs.dofScratch[6] = focusRange; gs.dofScratch[7] = Math.max(4, Math.min(24, aperture * 1.35))
      gs.dofScratch[8] = aniso; gs.dofScratch[9] = bokehBoost; gs.dofScratch[10] = hasSurfAux ? 1 : 0; gs.dofScratch[11] = 0
      gs.dofScratch[12] = 0; gs.dofScratch[13] = 0; gs.dofScratch[14] = 0; gs.dofScratch[15] = 0
      gs.dofScratch[16] = 0; gs.dofScratch[17] = 0; gs.dofScratch[18] = 0; gs.dofScratch[19] = 0
      gs.device.queue.writeBuffer(ls.dofUbo, 0, gs.dofScratch)

      const surfAuxView = buffers?.surfaceAux ?? ls.dummySurfAux
      if (
        !ls.dBgCoc || !ls.dBgGather
        || ls.dColor !== workSrc.color || ls.dDepth !== effDepth || ls.dSurfAux !== surfAuxView
        || ls.dCocOut !== ls.dofCocView || ls.dOut !== ls.dofOutView
      ) {
        ls.dColor = workSrc.color
        ls.dDepth = effDepth
        ls.dSurfAux = surfAuxView
        ls.dCocOut = ls.dofCocView
        ls.dOut = ls.dofOutView
        ls.dBgCoc = gs.device.createBindGroup({
          layout: ls.dofLayout,
          entries: [
            { binding: 0, resource: { buffer: ls.dofUbo } },
            { binding: 1, resource: workSrc.color },
            { binding: 2, resource: effDepth },
            { binding: 3, resource: surfAuxView },
            { binding: 4, resource: ls.dummyColor },
            { binding: 5, resource: ls.dofCocView },
          ],
        })
        ls.dBgGather = gs.device.createBindGroup({
          layout: ls.dofLayout,
          entries: [
            { binding: 0, resource: { buffer: ls.dofUbo } },
            { binding: 1, resource: workSrc.color },
            { binding: 2, resource: effDepth },
            { binding: 3, resource: surfAuxView },
            { binding: 4, resource: ls.dofCocView },
            { binding: 5, resource: ls.dofOutView },
          ],
        })
      }
      const pc = encoder.beginComputePass({ label: 'glow-dof-coc' })
      pc.setPipeline(ls.dofCocPipe)
      pc.setBindGroup(0, ls.dBgCoc)
      pc.dispatchWorkgroups(groupsX, groupsY)
      pc.end()

      const pg = encoder.beginComputePass({ label: 'glow-dof-gather' })
      pg.setPipeline(ls.dofGatherPipe)
      pg.setBindGroup(0, ls.dBgGather)
      pg.dispatchWorkgroups(groupsX, groupsY)
      pg.end()

      gs.dofWorkSrc.texture = ls.dofOutTex
      gs.dofWorkSrc.color = ls.dofOutView
      gs.dofWorkSizeScratch[0] = srcW; gs.dofWorkSizeScratch[1] = srcH
      gs.dofWorkAllocScratch[0] = ls.capW; gs.dofWorkAllocScratch[1] = ls.capH
      workSrc = gs.dofWorkSrc
    }
  }

  const dayCurve = Math.pow(Math.max(0, 1 - night), 1.8)
  // Match the brighter GT7 midtones at noon. Fade out before twilight so the red lamp shoulder stays intact.
  const highSun = Math.max(0, 1 - lowSun)
  const noonScale = GT7 ? 1 - 0.20 * skyDay * highSun * highSun : 1
  const baseExposure = TONEMAP_ACES ? 0.43 : (NIGHT_EXPOSURE + (DAY_EXPOSURE - NIGHT_EXPOSURE) * dayCurve) * noonScale
  const exposure = gs.exposureScale === 1.0 ? baseExposure : baseExposure * gs.exposureScale
  gs.lastExposure = exposure

  // Optional third-person combat optics Render Graph pass (0 passes / 0 ms when idle; calibrated to current exposure, #1566).
  if (isCombatOpticsActive(combatOptics)) {
    gs.combatOpticsPass ??= createCombatOptics(gs.device)
    workSrc = gs.combatOpticsPass.apply(encoder, workSrc, combatOptics, exposure)
  } else if (gs.combatOpticsPass) {
    gs.combatOpticsPass.apply(encoder, workSrc, null, exposure)
  }

  // Optional high-speed driving & street-racing optics Render Graph pass (0 passes / 0 ms when idle, #1567).
  if (isDrivingOpticsActive(drivingOptics)) {
    gs.drivingOpticsPass ??= createDrivingOptics(gs.device)
    workSrc = gs.drivingOpticsPass.apply(encoder, workSrc, drivingOptics, exposure)
  } else if (gs.drivingOpticsPass) {
    gs.drivingOpticsPass.apply(encoder, workSrc, null, exposure)
  }

  // Optional hot-asphalt heat mirage Render Graph pass (0 passes / 0 ms when idle/wet/night/Low, #1568).
  if (isAtmosphereOpticsActive(atmosphereOptics)) {
    gs.atmosphereOpticsPass ??= createAtmosphereOptics(gs.device)
    workSrc = gs.atmosphereOpticsPass.apply(encoder, workSrc, atmosphereOptics)
  } else if (gs.atmosphereOpticsPass) {
    gs.atmosphereOpticsPass.apply(encoder, workSrc, null)
  }

  const { k, binds, spdBaseBg } = keep(gs, workSrc)
  const alloc = workSrc.allocSize ?? workSrc.size
  const srcUvX = srcW / alloc[0], srcUvY = srcH / alloc[1]
  const srcStepX = 1 / alloc[0], srcStepY = 1 / alloc[1]
  // Size the bloom pyramid to the render resolution (#704) so sub-native scaling cuts bloom fill-rate & VRAM too,
  // while still reading the temporally-stable resolved HDR image.
  const bloomW = Math.max(1, Math.min(srcW, Math.round(workSrc.bloomSize?.[0] ?? srcW)))
  const bloomH = Math.max(1, Math.min(srcH, Math.round(workSrc.bloomSize?.[1] ?? srcH)))
  const brightStepX = srcUvX / bloomW, brightStepY = srcUvY / bloomH

  const qW = Math.max(1, Math.min(k.quarter[0], Math.ceil(bloomW / 4)))
  const qH = Math.max(1, Math.min(k.quarter[1], Math.ceil(bloomH / 4)))
  const qUvX = qW / k.quarter[0], qUvY = qH / k.quarter[1]
  const qStepX = 1 / k.quarter[0], qStepY = 1 / k.quarter[1]
  gs.qActiveScratch[0] = qW; gs.qActiveScratch[1] = qH
  const nightBloom = Math.min(1, night * 1.45)
  // Sole owner of overall day/night bloom strength (cs_bloom_upsample is strictly unit-sum): 0.38 by day,
  // 2.04 at full night (matching the prior 1.62 * 1.26 = 2.0412 constant-field energy without upsample amplification).
  const bloomGain = 0.38 + nightBloom * 1.66
  const rcasSharp = Number.isFinite(rcas) ? Math.max(0, Math.min(1, rcas)) : 0
  const rainStr = rain > 0 ? rain * 0.4 : 0
  const compMask = (rcasSharp > 1e-4 ? 1 : 0) | (rainStr > 0 ? 2 : 0) | (scopeSize && effDepth ? 4 : 0)

  const srcClampX = Math.max(srcStepX * 0.5, srcUvX - srcStepX * 0.5)
  const srcClampY = Math.max(srcStepY * 0.5, srcUvY - srcStepY * 0.5)

  // 0: bright extraction UBO (used by optional albedo-preserving brightAlbedo pass)
  writeU(gs, 0, brightStepX, brightStepY, night, 0, 1, 1, 1, 1, srcUvX, srcUvY, srcClampX, srcClampY, 1, 1, exposure)
  // 3: final composite + folded RCAS + display transform + folded rain -> swapchain (#1182)
  writeU(gs, 
    3, grade[0], grade[1], bloomGain, Math.max(0, Math.min(1, drive)),
    tint[0], tint[1], tint[2], Math.max(-1, Math.min(1, drift)),
    srcUvX, srcUvY, srcClampX, srcClampY,
    qUvX, qUvY, exposure,
    rcasSharp, srcW / Math.max(1, srcH), time, rainStr,
    depthSize?.[0] ?? srcW, depthSize?.[1] ?? srcH, srcStepX, srcStepY, !!shelteredSize && !!effDepth,
  )

  // Pack shared-memory bloom SPD uniform (exposure at byte offset 28 overwritten by histogram when active).
  gs.bloomSpdF32[0] = srcUvX; gs.bloomSpdF32[1] = srcUvY; gs.bloomSpdF32[2] = srcClampX; gs.bloomSpdF32[3] = srcClampY
  gs.bloomSpdF32[4] = brightStepX; gs.bloomSpdF32[5] = brightStepY; gs.bloomSpdF32[6] = night; gs.bloomSpdF32[7] = exposure
  gs.bloomSpdU32[8] = qW; gs.bloomSpdU32[9] = qH; gs.bloomSpdU32[10] = k.mipCount; gs.bloomSpdF32[11] = night > 0 ? nightBloom : 0
  gs.bloomSpdF32[12] = qStepX; gs.bloomSpdF32[13] = qStepY
  gs.bloomSpdF32[14] = Math.max(qStepX * 0.5, qUvX - qStepX * 0.5)
  gs.bloomSpdF32[15] = Math.max(qStepY * 0.5, qUvY - qStepY * 0.5)
  gs.device.queue.writeBuffer(gs.bloomSpdUbo, 0, gs.bloomSpdRaw)

  // ── 64-bin compute HDR log-luminance histogram auto-exposure (#1557) ──
  // Skip when time <= 0 (static tool/screenshot blits) so off-screen captures never disturb live eye adaptation state.
  if (gs.autoExposureOn && time > 0) {
    const dt = gs.lastEyeTime < 0 ? 0 : (time > gs.lastEyeTime ? Math.min(time - gs.lastEyeTime, 0.25) : 0)
    gs.lastEyeTime = time
    const dayFactor = Math.max(0, Math.min(1, skyDay))
    // `time` (`rainTime`) already advances at `dt * worldRate`, so do not multiply by `gameRate` twice.
    const alphaDark = dt > 0 ? -Math.expm1(-dt / 1.15) : 0
    const alphaBright = dt > 0 ? -Math.expm1(-dt / 0.45) : 0
    // Stride 4 meters 1/16th of active pixels (~57k samples at 1280x720): flicker-free and lightweight on Mobile/Low.
    const stride = Math.min(srcW, srcH) >= 128 ? 4 : 2
    gs.histU32[0] = srcW; gs.histU32[1] = srcH; gs.histU32[2] = stride
    gs.histU32[3] = (gs.resetEyeNext ? 1 : 0) | 2
    gs.resetEyeNext = false
    // Log2 range [-8.0, 4.0] (12 EV), trimmed [10%, 90%] mean.
    gs.histF32[4] = -8.0; gs.histF32[5] = 1.0 / 12.0; gs.histF32[6] = 0.10; gs.histF32[7] = 0.90
    // Neutral deadband locks sunlit SF daylight strictly to 1.000x baseExposure (#1407); shifts down smoothly at night.
    gs.histF32[8] = -4.80 + (-2.65 - -4.80) * dayFactor
    gs.histF32[9] = -0.80 + (-0.07 - -0.80) * dayFactor
    // By day the eye opens a little further for a street that lies in the houses' shade (#2569). Not as far as the street would
    // like: at 0.8 a third of the sunlit towers at its end burnt out (#2571).
    gs.histF32[10] = 0.45 + 0.10 * dayFactor
    gs.histF32[11] = 0.35
    gs.histF32[12] = exposure
    gs.histF32[13] = alphaDark
    gs.histF32[14] = alphaBright
    gs.histF32[15] = 1.85
    gs.device.queue.writeBuffer(gs.histUbo, 0, gs.histRaw)

    let hBg = gs.histGroups.get(workSrc.color)
    if (!hBg) {
      hBg = gs.device.createBindGroup({
        label: 'glow-hist-bg',
        layout: gs.histBgl,
        entries: [
          { binding: 0, resource: { buffer: gs.histUbo } },
          { binding: 1, resource: workSrc.color },
          { binding: 2, resource: { buffer: gs.histBins } },
          { binding: 3, resource: { buffer: gs.eye } },
        ],
      })
      gs.histGroups.set(workSrc.color, hBg)
    }
    const hp = encoder.beginComputePass({ label: 'glow-auto-exposure' })
    hp.setPipeline(gs.histBuildPipe)
    hp.setBindGroup(0, hBg)
    const sampleW = Math.max(1, Math.ceil(srcW / stride))
    const sampleH = Math.max(1, Math.ceil(srcH / stride))
    hp.dispatchWorkgroups((sampleW + 15) >>> 4, (sampleH + 15) >>> 4, 1)
    hp.setPipeline(gs.histReducePipe)
    hp.setBindGroup(0, hBg)
    hp.dispatchWorkgroups(1, 1, 1)
    hp.end()
    encoder.copyBufferToBuffer(gs.eye, 0, gs.bloomSpdUbo, gs.BLOOM_SPD_EXPOSURE_OFFSET, 4)
    encoder.copyBufferToBuffer(gs.eye, 0, gs.blocks[0], EXPOSURE_OFFSET, 4)
    encoder.copyBufferToBuffer(gs.eye, 0, gs.blocks[3], EXPOSURE_OFFSET, 4)
  } else if (time > 0) {
    // TSR reads the same gain as the display even when the player switches
    // off adaptation. Static tool draws leave the live eye untouched.
    gs.device.queue.writeBuffer(gs.eye, 0, gs.bloomSpdF32, 7, 1)
  }

  // ── Shared-memory Single-Pass Downsampler (SPD) Bloom Pyramid + Tent Upsample (#1557) ──
  const wgSpdX = (qW + 15) >>> 4
  const wgSpdY = (qH + 15) >>> 4
  if (ls && wantAlbedoBloom && buffers?.surfaceAux) {
    const baFlags = (buffers.vis1 ? 1 : 0) | (effDepth ? 2 : 0)
    gs.brightAuxScratch[0] = auxW; gs.brightAuxScratch[1] = auxH; gs.brightAuxScratch[2] = baFlags; gs.brightAuxScratch[3] = 1
    gs.device.queue.writeBuffer(ls.brightAuxUbo, 0, gs.brightAuxScratch)
    const baVis1 = buffers.vis1 ?? ls.dummyVis1
    const baDepth = effDepth ?? ls.dummyDepth
    if (!ls.baBind || ls.baSurfAux !== buffers.surfaceAux || ls.baVis1 !== baVis1 || ls.baDepth !== baDepth) {
      ls.baSurfAux = buffers.surfaceAux
      ls.baVis1 = baVis1
      ls.baDepth = baDepth
      ls.baBind = gs.device.createBindGroup({
        layout: ls.brightAuxLayout,
        entries: [
          { binding: 0, resource: { buffer: ls.brightAuxUbo } },
          { binding: 1, resource: buffers.surfaceAux },
          { binding: 2, resource: baVis1 },
          { binding: 3, resource: baDepth },
        ],
      })
    }
    const baBind = ls.baBind
    const pb = encoder.beginRenderPass({ label: 'glow-bloom-bright', colorAttachments: [{ view: k.pyrMipViews[0], loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 1] }] })
    pb.setViewport(0, 0, gs.qActiveScratch[0], gs.qActiveScratch[1], 0, 1)
    pb.setScissorRect(0, 0, gs.qActiveScratch[0], gs.qActiveScratch[1])
    pb.setPipeline(ls.brightAlbedoPipe)
    pb.setBindGroup(0, binds[0])
    pb.setBindGroup(1, baBind)
    pb.draw(3)
    pb.end()

    const bp = encoder.beginComputePass({ label: 'glow-bloom-spd-albedo' })
    if (k.mipCount > 1) {
      bp.setPipeline(gs.bloomSpdMip0Pipe)
      bp.setBindGroup(0, k.spdMip0Bg)
      bp.dispatchWorkgroups(wgSpdX, wgSpdY, 1)
    }
    bp.setPipeline(gs.bloomUpsamplePipe)
    bp.setBindGroup(0, k.spdUpsampleBg)
    bp.dispatchWorkgroups((qW + 7) >>> 3, (qH + 7) >>> 3, 1)
    bp.end()
  } else {
    const bp = encoder.beginComputePass({ label: 'glow-bloom-spd' })
    bp.setPipeline(gs.bloomSpdPipe)
    bp.setBindGroup(0, spdBaseBg)
    bp.dispatchWorkgroups(wgSpdX, wgSpdY, 1)
    bp.setPipeline(gs.bloomUpsamplePipe)
    bp.setBindGroup(0, k.spdUpsampleBg)
    bp.dispatchWorkgroups((qW + 7) >>> 3, (qH + 7) >>> 3, 1)
    bp.end()
  }
  // The resolved picture can alternate between temporal history textures.
  // Cache each scene/depth pair, keeping the ordinary bloom bindings unchanged.
  let composite = binds[3]
  if (depthSize && effDepth) {
    let byDepth = gs.scopeBinds.get(composite)
    if (!byDepth) { byDepth = new WeakMap(); gs.scopeBinds.set(composite, byDepth) }
    let group = byDepth.get(effDepth)
    if (!group) {
      group = bind(gs, workSrc.color, k.spreadView, gs.blocks[3], effDepth)
      byDepth.set(effDepth, group)
    }
    composite = group
  }

  // Composite priority (#1491):
  // - Full spell takeovers (`fxNeedsFullPass`) run `lastFx`;
  // - Active Look Themes run `lastLook`, layering transient FX (`doom` hit flashes, `white`, `blaze`, `haze`, `shock`) via `lastFxOverlay` so brief hits never drop the look;
  // - Skyscraper portals (`portal`) use the single-pass `lastPortal` fast path when neither FX nor Look ran, or apply `applyPortalMask` on top so portals are never silently dropped.
  if (fx && !gs.fxBuilding) void warmFx(gs)
  const hasLiveFx = Boolean(fx && gs.fxPass && fxLive(fx))
  const hasLook = Boolean(ls && look && wantLookComposite)
  const runFullFx = hasLiveFx && (!hasLook || fxNeedsFullPass(fx!))
  const getFxBind = (fp: FxPass): GPUBindGroup => {
    const view = effDepth ?? fp.none
    let bg = fp.binds.get(view)
    if (!bg) {
      bg = gs.device.createBindGroup({
        layout: fp.layout,
        entries: [{ binding: 0, resource: { buffer: fp.block } }, { binding: 1, resource: view }, { binding: 2, resource: fp.runes }],
      })
      fp.binds.set(view, bg)
    }
    return bg
  }
  const getPortalBind = (pm: PortalMask): GPUBindGroup => {
    let bg = gs.portalBinds.get(pm.view)
    if (!bg) {
      bg = gs.device.createBindGroup({
        layout: gs.portalLayout,
        entries: [{ binding: 0, resource: pm.view }, { binding: 1, resource: { buffer: gs.portalBlock } }],
      })
      gs.portalBinds.set(pm.view, bg)
    }
    gs.portalScratch[0] = pm.uvMax[0]; gs.portalScratch[1] = pm.uvMax[1]
    gs.portalScratch[2] = pm.uvClamp[0]; gs.portalScratch[3] = pm.uvClamp[1]
    gs.device.queue.writeBuffer(gs.portalBlock, 0, gs.portalScratch)
    return bg
  }

  if (runFullFx) {
    const fp = gs.fxPass!
    const bg = getFxBind(fp)
    writeFx(gs, fp, fx!, srcW, srcH, !!effDepth)
    const p = encoder.beginRenderPass({ label: 'glow-fx', colorAttachments: [{ view: to, loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 1] }] })
    if (scope === 'warm') fxPipeFor(gs, fp, compMask | 4)
    p.setPipeline(fxPipeFor(gs, fp, compMask))
    p.setBindGroup(0, composite)
    p.setBindGroup(1, bg)
    p.draw(3)
    p.end()
  } else if (hasLook) {
    const l = ls!
    const hasVis = Boolean(buffers?.vis0 && buffers?.vis1)
    const hasSurfAux = Boolean(buffers?.surfaceAux)
    const hasVel = Boolean(buffers?.velocity)
    const hasDepth = Boolean(effDepth)
    packLookUniforms(gs.lookScratch, look!, srcW, srcH, auxW, auxH, hasVis, hasSurfAux, hasVel, hasDepth, look!.time ?? time)
    gs.device.queue.writeBuffer(l.lookUbo, 0, gs.lookScratch)
    const lVis0 = buffers?.vis0 ?? l.dummyVis0
    const lVis1 = buffers?.vis1 ?? l.dummyVis1
    const lSurfAux = buffers?.surfaceAux ?? l.dummySurfAux
    const lVel = buffers?.velocity ?? l.dummyVel
    const lDepth = effDepth ?? l.dummyDepth
    if (!l.lBind || l.lVis0 !== lVis0 || l.lVis1 !== lVis1 || l.lSurfAux !== lSurfAux || l.lVel !== lVel || l.lDepth !== lDepth) {
      l.lVis0 = lVis0
      l.lVis1 = lVis1
      l.lSurfAux = lSurfAux
      l.lVel = lVel
      l.lDepth = lDepth
      l.lBind = gs.device.createBindGroup({
        layout: l.lookLayout,
        entries: [
          { binding: 0, resource: { buffer: l.lookUbo } },
          { binding: 1, resource: lVis0 },
          { binding: 2, resource: lVis1 },
          { binding: 3, resource: lSurfAux },
          { binding: 4, resource: lVel },
          { binding: 5, resource: lDepth },
        ],
      })
    }
    const p = encoder.beginRenderPass({ label: 'glow-look', colorAttachments: [{ view: to, loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 1] }] })
    if (scope === 'warm') lookPipeFor(gs, l, compMask | 4)
    p.setPipeline(lookPipeFor(gs, l, compMask))
    p.setBindGroup(0, composite)
    p.setBindGroup(1, l.lBind)
    p.draw(3)
    p.end()
    if (hasLiveFx) {
      const fp = gs.fxPass!
      const bg = getFxBind(fp)
      writeFx(gs, fp, fx!, srcW, srcH, !!effDepth)
      if (scope === 'warm') fxOverlayPipeFor(gs, fp, compMask | 4)
      const po = encoder.beginRenderPass({ label: 'glow-fx-overlay', colorAttachments: [{ view: to, loadOp: 'load', storeOp: 'store' }] })
      po.setPipeline(fxOverlayPipeFor(gs, fp, compMask))
      po.setBindGroup(0, composite)
      po.setBindGroup(1, bg)
      po.draw(3)
      po.end()
    }
  } else if (portal) {
    if (scope === 'warm') warmPortal(gs, compMask | 4)
    const pPipe = portalPipeFor(gs, compMask)
    if (pPipe) {
      const bg = getPortalBind(portal)
      const p = encoder.beginRenderPass({ label: 'glow-portal', colorAttachments: [{ view: to, loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 1] }] })
      p.setPipeline(pPipe)
      p.setBindGroup(0, composite)
      p.setBindGroup(1, bg)
      p.draw(3)
      p.end()
    } else {
      pass(gs, encoder, lastPipeFor(gs, compMask), composite, to)
    }
  } else {
    if (scope === 'warm') lastPipeFor(gs, compMask | 4)
    pass(gs, encoder, lastPipeFor(gs, compMask), composite, to)
  }

  // Preserve active skyscraper portal cutout after `lastFx` or `lastLook` rendered to `to`.
  if (portal && (runFullFx || hasLook)) {
    if (scope === 'warm') warmPortal(gs, compMask | 4)
    const pmPipe = portalMaskPipeFor(gs, compMask)
    if (pmPipe) {
      const bg = getPortalBind(portal)
      const pm = encoder.beginRenderPass({ label: 'glow-portal-mask', colorAttachments: [{ view: to, loadOp: 'load', storeOp: 'store' }] })
      pm.setPipeline(pmPipe)
      pm.setBindGroup(0, composite)
      pm.setBindGroup(1, bg)
      pm.draw(3)
      pm.end()
    }
  }
}

export function releaseScreenTargets(gs: GlowState) {
  if (gs.destroyed) return
  gs.kept?.pyrTex.destroy()
  gs.kept?.spreadTex.destroy()
  gs.kept = null
  gs.drivingOpticsPass?.releaseTargets?.()
  gs.atmosphereOpticsPass?.releaseTargets?.()
  gs.combatOpticsPass?.releaseTargets?.()
  if (gs.lookState) {
    gs.lookState.tileMaxTex?.destroy(); gs.lookState.tileMaxTex = null; gs.lookState.tileMaxView = null
    gs.lookState.neighborMaxTex?.destroy(); gs.lookState.neighborMaxTex = null; gs.lookState.neighborMaxView = null
    gs.lookState.motionOutTex?.destroy(); gs.lookState.motionOutTex = null; gs.lookState.motionOutView = null
    gs.lookState.dofCocTex?.destroy(); gs.lookState.dofCocTex = null; gs.lookState.dofCocView = null
    gs.lookState.dofOutTex?.destroy(); gs.lookState.dofOutTex = null; gs.lookState.dofOutView = null
    gs.lookState.capW = 0; gs.lookState.capH = 0
    gs.lookState.tileW = 0; gs.lookState.tileH = 0
  }
}

export function destroy(gs: GlowState) {
  gs.destroyed = true
  gs.kept?.pyrTex.destroy()
  gs.kept?.spreadTex.destroy()
  gs.kept = null
  for (const t of gs.spdScratchTexs) t.destroy()
  for (const b of gs.blocks) b.destroy()
  gs.histUbo.destroy()
  gs.histBins.destroy()
  gs.eye.destroy()
  gs.bloomSpdUbo.destroy()
  gs.portalBlock.destroy()
  gs.emptyDepth.destroy()
  if (gs.fxPass) {
    gs.fxPass.block.destroy()
    gs.fxPass.runeTex.destroy()
    gs.fxPass = null
  }
  if (gs.combatOpticsPass) {
    gs.combatOpticsPass.destroy()
    gs.combatOpticsPass = null
  }
  if (gs.drivingOpticsPass) {
    gs.drivingOpticsPass.destroy()
    gs.drivingOpticsPass = null
  }
  if (gs.atmosphereOpticsPass) {
    gs.atmosphereOpticsPass.destroy()
    gs.atmosphereOpticsPass = null
  }
  if (gs.lookState) {
    gs.lookState.lookUbo.destroy()
    gs.lookState.brightAuxUbo.destroy()
    gs.lookState.motionUbo.destroy()
    gs.lookState.dofUbo.destroy()
    gs.lookState.dummyVis0Tex.destroy()
    gs.lookState.dummyVis1Tex.destroy()
    gs.lookState.dummySurfAuxTex.destroy()
    gs.lookState.dummyVelTex.destroy()
    gs.lookState.dummyDepthTex.destroy()
    gs.lookState.dummyColorTex.destroy()
    gs.lookState.tileMaxTex?.destroy()
    gs.lookState.neighborMaxTex?.destroy()
    gs.lookState.motionOutTex?.destroy()
    gs.lookState.dofCocTex?.destroy()
    gs.lookState.dofOutTex?.destroy()
    gs.lookState = null
  }
}

export async function warmFirst5m(gs: GlowState, opts?: WarmFirst5mOptions): Promise<void> {
  if (gs.destroyed) return
  const masks = opts?.scope ? [2, 3, 4, 5, 6, 7] : [2, 3]
  const pending: Promise<unknown>[] = masks
    .filter((mask) => !gs.lastPipes[mask] && !gs.lastMaking[mask])
    .map((mask) => {
      gs.lastMaking[mask] = true
      return createRenderPipelineAsync(gs.device, {
        label: `glow last${variantLabel(gs, mask)}`,
        layout: gs.basePipeLayout,
        vertex: { module: gs.glowMod, entryPoint: 'vs' },
        fragment: { module: gs.glowMod, entryPoint: 'last', constants: compositeConstants(gs, mask), targets: [{ format: gs.gpu.format }] },
      }, { warmPhase: 'first5m' }).then(
        (p) => { gs.lastPipes[mask] = p },
        (e) => { gs.lastMaking[mask] = false; console.error('glow last first5m warm failed', e) },
      )
    })
  if (opts?.optics && typeof gs.device.createComputePipelineAsync === 'function') {
    gs.drivingOpticsPass ??= createDrivingOptics(gs.device)
    gs.combatOpticsPass ??= createCombatOptics(gs.device)
    pending.push(gs.drivingOpticsPass.whenReady(), gs.combatOpticsPass.whenReady())
  }
  if (opts?.atmosphereOptics && typeof gs.device.createComputePipelineAsync === 'function') {
    gs.atmosphereOpticsPass ??= createAtmosphereOptics(gs.device)
    pending.push(gs.atmosphereOpticsPass.warm())
  }
  await Promise.all(pending)
}
