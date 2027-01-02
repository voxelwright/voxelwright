// Per-frame overlay, hero/street mesh, Studio Podium planar reflection, shared TBDR overlay pass,
// 3D froxel volumetric fog, and plugin draw orchestration extracted from `engine/page/main.ts` (#165, #584, #630).
import { FITTINGS_ON, TREE_MESH_ON } from '../../../../../engine/page/bay.ts'
import type { SignSpec } from '../../../../../engine/page/storefront-signs.ts'
import type { Neighborhood } from '../../../src/neighborhood.ts'
import { huskStreet } from '../../../../../engine/page/husk-car.ts'
import { furnitureView, sparksView } from '../../../../../engine/page/street-furniture.ts'
import type { HuskStreet, HuskStreetInput } from '../../../../../engine/page/husk-street.ts'
import { FAR, NEAR, type Offscreen, type Target } from '../../../../../engine/probe/gpu.ts'
import type { CatenaryLighting } from '../../../../../engine/page/catenary-wires.ts'
import { streetLampTint } from '../../../../../engine/page/lights.ts'
import { MIRRORS, SHADOWS, type OverlayTemporal, type View } from '../../../../../engine/page/march.ts'
import type { SourceDisplayInput } from '../../../../../engine/page/oracle-glb.ts'
import { PACE_GPU_PIECES_HERO, paceRan } from '../../../../../engine/page/pace-probe.ts'
import type { Piece, Pieces } from '../../../../../engine/page/pieces.ts'
import type { StreetTreeView } from '../../../../../engine/page/street-tree-view.ts'
import { createPostOverlayFx } from './frame-post-fx.ts'
import { createOverlayPass } from './overlay-pass.ts'
import { createRenderGraph, type RenderGraph } from '../../../../../engine/page/render-graph.ts'
import { createHiZPyramid, lookupSharedHiZ, SHARED_HIZ_MIN_OCCLUDER_CELLS, type HiZSnapshot, type HiZPyramid } from '../../../../../engine/page/hiz-cull.ts'
import { createSceneColorCopy, isVehicleGlassRefractionEnabled } from '../../../../../engine/page/scene-color-copy.ts'
import { qualitySpecFor } from '../../../../../engine/page/perf-mode.ts'
import type { SkyLut } from '../../../../../engine/page/sky-lut.ts'
import { drawGhosts, type GhostDraw } from '../../../../../engine/page/ghost-look.ts'
import { SIDE } from '../../../../../engine/page/world.ts'
import { fogBank, getSkyControls, nightWeight } from '../../../../../engine/page/style.ts'
import { gateFog } from '../../../../../engine/page/weather.ts'
import type { PlayHooks } from '../../../../../engine/page/main/types.ts'

import type {
  OverlayCensus,
  OverlayDrawResult,
  OverlayFrameInput,
  OverlayPasses,
  OverlayRenderer,
  OverlayRendererDeps,
} from './frame-overlays-types.ts'

export type {
  OverlayCensus,
  OverlayDrawResult,
  OverlayFrameInput,
  OverlayPasses,
  OverlayProbeTarget,
  OverlayRenderer,
  OverlayRendererDeps,
  OverlayTimestampClock,
} from './frame-overlays-types.ts'

export const OVERLAY_STAGES = ['under', 'tracks', 'wheels', 'pieces', 'signs', 'people', 'crumbs'] as const

export type OverlayStage = (typeof OVERLAY_STAGES)[number]

interface MutableCatenaryLighting {
  sunDir: readonly [number, number, number]
  sunColor: [number, number, number]
  ambientColor: [number, number, number]
  hazeColor: [number, number, number]
  hazeDensity: number
  hazeNear: number
  day: number
  goldenLow: number
  fadeStart: number
  maxDist: number
}

const ZERO_V3: readonly [number, number, number] = [0, 0, 0]
const NDC_ZERO: readonly [number, number] = [0, 0]
const NOOP_TREE_RECEIVE = (): void => {}
const NO_SIGNS: readonly SignSpec[] = []
const EMPTY_SHADES: readonly import('../../../../../engine/page/under.ts').Shade[] = []

/** The pyramid's view is chosen during build (or reused from `far-cull` via `sharedSnapshot`). Only the indirect draws outside this graph are roots. */
export function addOverlayCulling(
  graph: RenderGraph, to: Target, pyramid: HiZPyramid | null,
  pieces: Pick<Pieces, 'dispatchCull'> | null,
  streetTrees: Pick<StreetTreeView, 'dispatchCull'> | null = null,
  sharedSnapshot: HiZSnapshot | null = null,
) {
  graph.beginFrame()
  let snapshot: HiZSnapshot | null = sharedSnapshot
  const dependsOn = !sharedSnapshot && pyramid ? [graph.addPass({
    name: 'hiz-build',
    kind: 'custom',
    reads: [graph.importTexture('scene-depth-hiz', null, to.depth)],
    execute: ({ encoder }) => { snapshot = pyramid.build(encoder, to.depth, to.size[0], to.size[1]) },
  })] : undefined
  if (pieces) graph.addPass({
    name: 'pieces-gpu-cull',
    kind: 'custom',
    dependsOn,
    sideEffect: true,
    execute: ({ encoder }) => { pieces.dispatchCull(encoder, snapshot) },
  })
  if (streetTrees) graph.addPass({
    name: 'street-trees-gpu-cull',
    kind: 'custom',
    dependsOn,
    sideEffect: true,
    execute: ({ encoder }) => { streetTrees.dispatchCull(encoder, snapshot) },
  })
}

/**
 * Builds the zero-allocation per-frame overlay, hero/street mesh, Studio Podium reflection,
 * shared TBDR overlay pass, 3D froxel fog, and plugin draw orchestrator.
 */
export function createOverlayRenderer(deps: OverlayRendererDeps): OverlayRenderer {
  const {
    device,
    sceneFormat,
    phone,
    query,
    off,
    march,
    farModel,
    podiumHost,
    pluginDraws,
    getSourceDisplay,
    getFalling,
    getCarWheels,
    getShade,
    getRoadTracks,
    getFolk,
    getDebris,
    getSmoke,
    getCombat,
    getStaff,
    getPodiumRefl,
    getSkyLut,
    getFroxelFog,
    getCatenaryWires,
    getWindField,
    getClothBanners,
    getStreetTrees,
    getStreetTreeView,
    getFittings,
    getFittingsView,
    getTileWorker,
    getWorld,
    getNeighborhood,
    getWalkInSys,
    getCarplayUnit,
    getRacing,
    getSpanGlow,
    ensureSpanGlow,
    getSpanFog,
    ensureSpanFog,
    getHour,
    getPlayHooks,
    getShaderProbeGpu,
    getTaaPass,
    getClock,
    getEagerAll,
    getSeenFirst,
  } = deps

  /** This frame's people in passive mode and their cars, for as long as it takes to draw them. */
  const ghosts: GhostDraw[] = []
  const overlayPasses: OverlayPasses = {
    passes: 0,
    merged: 0,
    mask: 0,
    census: { pieces: 0, piecesVisible: 0, pieceFaces: 0 },
    get stages() {
      const out: string[] = []
      for (let i = 0; i < OVERLAY_STAGES.length; i++) if (this.mask & (1 << i)) out.push(OVERLAY_STAGES[i])
      return out
    },
  }

  // Persistent probe state across frames.
  let lastProbeAnchor: object | undefined
  let lastHuskProbePiece: Piece | undefined
  let lastProbePosX = NaN
  let lastProbePosY = NaN
  let lastProbePosZ = NaN
  let lastCatenaryActive = false

  // Pre-allocated scratch containers for zero per-frame heap allocations.
  const heroSunScratch: [number, number, number, number] = [0, 0, 0, 1]
  const envProbeOptsScratch = {
    cameraCut: false,
    fog: 0,
    shadows: false,
    podiumDarkroom: false,
  }
  const huskWorldEnvProbeScratch: { texture: GPUTextureView; sampler: GPUSampler; weight: number; maxMip: number; exposureScale: number; softboxGain: number } = {
    texture: null as unknown as GPUTextureView,
    sampler: null as unknown as GPUSampler,
    weight: 1,
    maxMip: 0,
    exposureScale: 1,
    softboxGain: 1,
  }
  const huskWorldSkyShScratch: { shBuffer: GPUBuffer; exposure: number; blend: number } = {
    shBuffer: null as unknown as GPUBuffer,
    exposure: 1,
    blend: 0,
  }
  const huskWorldScratch: HuskStreetInput['world'] = {
    globals: march.globals,
    sunMap: march.sun.all,
    localLights: march.localLights.buffer,
    envProbe: null,
    skySh: null,
    sceneColorTex: null,
    sceneColorSampler: null,
    sceneColorEnabled: false,
    sceneColorUvScale: null,
    sceneColorUvClamp: null,
  }
  const streetGlass = { carKey: 0, mode: 'except' as const, hasCockpit: false, hasOther: false }
  const cockpitGlass = { carKey: 0, mode: 'only' as const }
  const huskDriverScratch = { carKey: 0, rpm: 0, kmh: 0, gear: 0, throttle: 0 }
  const probeSizeScratch: [number, number, number] = [44, 15, 20]
  const probeOffScratch: [number, number, number] = [0, 7, 0]
  const huskDetachedPiecesScratch: Piece[] = []
  let huskWheelSparkAcc = 0
  const huskWheelSparkOptsScratch = { speed: 70, lasts: 0.45, size: 0.16, spread: 0.65 }
  const huskReducedMotion = typeof matchMedia === 'function' ? matchMedia('(prefers-reduced-motion: reduce)') : null
  let huskLivePhRef: PlayHooks | null = null
  const huskLivePieceLookup = (bodyId: number): Piece | undefined => {
    const phCur = huskLivePhRef
    if (!phCur) return undefined
    const m = phCur.moving.get(bodyId)
    if (m) return m
    const lying = phCur.getLying?.()
    if (lying) {
      for (let i = 0; i < lying.length; i++) {
        if (lying[i].piece.born.id === bodyId) return lying[i].piece
      }
    }
    return undefined
  }
  const huskInputScratch: { -readonly [K in keyof HuskStreetInput]?: HuskStreetInput[K] } = {
    world: huskWorldScratch,
  }
  const sceneColorCopy = createSceneColorCopy(device)
  // Pre-allocated scratch args + callback so `overlayPass.glass(...)` allocates zero closures per frame.
  let sceneColorCopyEncoder: GPUCommandEncoder | null = null
  let sceneColorCopySrc: GPUTexture | null = null
  let sceneColorCopySize: readonly [number, number] = [1, 1]
  const runSceneColorCopy = (): void => {
    if (sceneColorCopyEncoder && sceneColorCopySrc) {
      sceneColorCopy.copyFrom(sceneColorCopyEncoder, sceneColorCopySrc, sceneColorCopySize)
    }
  }

  // Reusable GPU render pass attachments and descriptors.
  const reflColorAttach: [GPURenderPassColorAttachment] = [
    { view: null as unknown as GPUTextureView, loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 0] },
  ]
  const reflDepthAttach: GPURenderPassDepthStencilAttachment = {
    view: null as unknown as GPUTextureView,
    depthLoadOp: 'clear',
    depthClearValue: 0,
    depthStoreOp: 'store',
  }
  const reflPassDesc: GPURenderPassDescriptor = {
    label: 'podium-refl-scene',
    colorAttachments: reflColorAttach,
    depthStencilAttachment: reflDepthAttach,
  }

  /** Whose sign pass letters the fittings' boards now, and with what. */
  let letteredBy: Neighborhood | null = null, lettered = NO_SIGNS
  const overlayPass = createOverlayPass()
  // Load the already fogged scene, preserving the reactive mask even when a cockpit pane follows.
  const loadColor = (): GPURenderPassColorAttachment => ({ view: null as unknown as GPUTextureView, loadOp: 'load', storeOp: 'store' })
  const lateColor = loadColor(), lateVelocity = loadColor(), lateReactive = loadColor()
  const lateTargets = [[lateColor], [lateColor, lateVelocity], [lateColor, lateVelocity, lateReactive]]
  const wireDepth: GPURenderPassDepthStencilAttachment = { view: null as unknown as GPUTextureView, depthReadOnly: true }
  const lateDesc: GPURenderPassDescriptor = { colorAttachments: lateTargets[0], depthStencilAttachment: wireDepth }
  const beginLate = (frame: OverlayFrameInput, label: string, reactive: GPUTextureView | null) => {
    const { to, encoder, taaActive } = frame
    lateColor.view = to.color
    if (taaActive) lateVelocity.view = march.velocityView
    if (reactive) lateReactive.view = reactive
    lateDesc.label = label
    lateDesc.colorAttachments = lateTargets[reactive ? 2 : taaActive ? 1 : 0]
    wireDepth.view = to.depth
    const pass = encoder.beginRenderPass(lateDesc)
    pass.setViewport(0, 0, to.size[0], to.size[1], 0, 1)
    pass.setScissorRect(0, 0, to.size[0], to.size[1])
    overlayPasses.passes++
    return pass
  }
  /** The Gate's fog as it is told each frame (span-fog.ts), how many frames of it there were, and `?gatefog=`: so much of it, whatever the hour. */
  const bankLight = { sun: [0, 1, 0] as readonly number[], sunLight: [0, 0, 0, 0] as readonly number[], sky: [0, 0, 0, 0] as readonly number[], horizon: [0, 0, 0] as readonly number[], horizonSun: [0, 0, 0] as readonly number[], lamps: 0 }
  const bankWeather = { fog: 0, rain: 0 }
  const bankQuery = query.get('gatefog'), bankAsked = bankQuery === null ? null : Math.max(0, Math.min(1.5, Number(bankQuery) || 0))
  let bankFrames = 0
  // However the hour or the weather is set, the fog takes its time: from none to all of a clear night's in four seconds.
  let bankNow = -1, bankAt = 0
  const bankEased = (to: number, seconds: number) => {
    const most = 0.25 * Math.max(0, Math.min(0.1, seconds - bankAt))
    bankNow = bankNow < 0 ? to : bankNow + Math.max(-most, Math.min(most, to - bankNow))
    bankAt = seconds
    return bankNow
  }

  const probeColorAttach: [GPURenderPassColorAttachment] = [
    { view: null as unknown as GPUTextureView, loadOp: 'load', storeOp: 'store' },
  ]
  const probePassDesc: GPURenderPassDescriptor = {
    label: 'workbench-shader-probe',
    colorAttachments: probeColorAttach,
  }

  // Pre-allocated catenary and froxel fog parameter blocks.
  const catenarySunScratch: [number, number, number] = [0, 0, 0]
  const catenaryAmbientScratch: [number, number, number] = [0, 0, 0]
  const catenaryHazeScratch: [number, number, number] = [0, 0, 0]
  const catenaryLightingScratch: MutableCatenaryLighting = {
    sunDir: ZERO_V3,
    sunColor: catenarySunScratch,
    ambientColor: catenaryAmbientScratch,
    hazeColor: catenaryHazeScratch,
    hazeDensity: 0,
    hazeNear: 360,
    day: 1,
    goldenLow: 0,
    fadeStart: 1500,
    maxDist: 2750,
  }

  const resultScratch: OverlayDrawResult = {
    drewPieces: false,
    lastCatenaryActive: false,
    deferCockpit: false,
    froxelFogRan: false,
    fogCarried: false,
    deferredFroxelSkyWeight: null,
  }
  const overlayGraph = createRenderGraph(device, { cullUnused: 'explicit', mergePasses: true })
  const hizPyramid = createHiZPyramid(device, { maxWidth: phone ? 256 : 512, maxHeight: phone ? 128 : 256 })
  const overlayFrameStats = {
    declaredPassCount: 0,
    compiledPassCount: 0,
    culledPassCount: 0,
    renderPassCount: 0,
    openedRenderPassCount: 0,
    mergedRenderPassCount: 0,
    virtualCount: 0,
    virtualBytes: 0,
    physicalCount: 0,
    physicalBytes: 0,
    savedBytes: 0,
    aliasingRatio: 1,
    poolTextureCount: 0,
    poolBytes: 0,
  }
  const resetOverlayFrameStats = () => {
    overlayFrameStats.declaredPassCount = 0
    overlayFrameStats.compiledPassCount = 0
    overlayFrameStats.culledPassCount = 0
    overlayFrameStats.renderPassCount = 0
    overlayFrameStats.openedRenderPassCount = 0
    overlayFrameStats.mergedRenderPassCount = 0
    overlayFrameStats.virtualCount = 0
    overlayFrameStats.virtualBytes = 0
    overlayFrameStats.physicalCount = 0
    overlayFrameStats.physicalBytes = 0
    overlayFrameStats.savedBytes = 0
    overlayFrameStats.aliasingRatio = 1
    overlayFrameStats.poolTextureCount = 0
    overlayFrameStats.poolBytes = 0
  }
  const accumOverlayFrameStats = (st: ReturnType<typeof overlayGraph.stats>) => {
    overlayFrameStats.declaredPassCount += st.declaredPassCount
    overlayFrameStats.compiledPassCount += st.compiledPassCount
    overlayFrameStats.culledPassCount += st.culledPassCount
    overlayFrameStats.renderPassCount += st.renderPassCount
    overlayFrameStats.openedRenderPassCount += st.openedRenderPassCount
    overlayFrameStats.mergedRenderPassCount += st.mergedRenderPassCount
    overlayFrameStats.virtualCount += st.virtualCount
    overlayFrameStats.virtualBytes += st.virtualBytes
    overlayFrameStats.physicalCount = Math.max(overlayFrameStats.physicalCount, st.physicalCount)
    overlayFrameStats.physicalBytes = Math.max(overlayFrameStats.physicalBytes, st.physicalBytes)
    overlayFrameStats.savedBytes = Math.max(0, overlayFrameStats.virtualBytes - overlayFrameStats.physicalBytes)
    overlayFrameStats.aliasingRatio = overlayFrameStats.virtualBytes > 0 ? overlayFrameStats.physicalBytes / overlayFrameStats.virtualBytes : 1
    overlayFrameStats.poolTextureCount = st.poolTextureCount
    overlayFrameStats.poolBytes = st.poolBytes
  }
  const postFx = createPostOverlayFx(deps, overlayGraph, accumOverlayFrameStats)
  const piecesMainRingScratch = { append: false, tubeLights: march.tubeLights.buffer }
  const piecesReflRingScratch = { append: false, tubeLights: march.tubeLights.buffer }
  const drawCarplay = (
    encoder: GPUCommandEncoder,
    to: Offscreen,
    v: View,
    seconds: number,
    taaActive: boolean,
    overlayTemporal: OverlayTemporal,
  ): void => {
    getCarplayUnit()?.draw(
      encoder,
      to,
      v,
      seconds,
      march.day,
      march.dull,
      farModel.depth,
      taaActive ? march.velocityView : null,
      overlayTemporal,
    )
  }

  return {
    overlayPasses,
    get lastCatenaryActive() { return lastCatenaryActive },
    resetStats() {
      lastCatenaryActive = false
      overlayPasses.passes = 0
      overlayPasses.merged = 0
      overlayPasses.mask = 0
    },
    draw(frameInput: OverlayFrameInput): OverlayDrawResult {
      const {
        encoder,
        to,
        view: v,
        overlayTemporal,
        seconds,
        dt,
        qualityTier = 'high',
        flags,
        podiumActive,
        podiumDarkroom,
        isDebugOrPlain,
        cameraCut,
        taaActive,
        overlayAuxNeeded = false,
        taaReset,
        fogLvl,
        overcast,
        goldenHaze,
        dayFade,
        physSun,
        skyLutActive,
        giActive,
        dynShadowRan,
        skyExposure,
        aerialStrength,
        shownDirect,
        shownLow,
        lampPhases,
        drawPeople,
        catenaryWanted,
        activeProbe,
      } = frameInput

      resetOverlayFrameStats()
      const falling = getFalling()
      const carWheels = getCarWheels()
      const shade = getShade()
      const roadTracks = getRoadTracks()
      const folk = getFolk()
      const debris = getDebris()
      const smoke = getSmoke()
      const combat = getCombat()
      const staff = getStaff()
      const podiumRefl = getPodiumRefl()
      const skyLut = getSkyLut()
      const froxelFog = getFroxelFog()
      const catenaryWires = getCatenaryWires()
      const windField = getWindField?.() ?? null
      const clothBanners = getClothBanners?.() ?? null
      if (debris && windField && windField.enabled) {
        const wh = windField.windHeader
        debris.setWind(wh[0], wh[1], wh[2])
      }
      const neighborhood = getNeighborhood()
      const walkInSys = getWalkInSys()
      const racing = getRacing()
      const ph = getPlayHooks()
      const shaderProbeGpu = getShaderProbeGpu()
      const taaPass = getTaaPass()
      const clock = getClock()
      const eagerAll = getEagerAll()
      const seenFirst = getSeenFirst()

      let drewPieces = false
      const sourceDisplayInputScratch = {
    width: 1,
    height: 1,
    format: sceneFormat,
    view: null as unknown as View,
    prevView: undefined as View | undefined,
    prevAspect: undefined as number | undefined,
    ndcJitter: NDC_ZERO as readonly [number, number],
    writeVelocity: false,
    cameraCut: false,
    main: true,
    reflected: false,
    piece: null as unknown as Piece,
    sun: heroSunScratch,
    sunColour: [1, 1, 1, 1] as readonly [number, number, number, number],
    ambient: [1, 1, 1, 1] as readonly [number, number, number, number],
    clipBelowY: -1e9,
    tubeLights: march.tubeLights.buffer,
    knobs: march.knobs.buffer,
    target: undefined as Offscreen | undefined,
    temporal: undefined as OverlayTemporal | undefined,
    floorY: 0,
    debug: 'beauty' as SourceDisplayInput['debug'],
    lampPhases: 0 as number | undefined,
  }

      const huskActive = huskStreet() as HuskStreet | null
      const huskOwns = huskActive && !off.has('husk') && !podiumActive ? huskActive : null
      const fallingList = falling ? falling.list() : null
      let probePos: readonly [number, number, number] | undefined
      let probeAnchorPiece: Piece | undefined
      // Anchor the city envProbe to the player's ridden car or the nearest mesh-drawn car piece with 20% distance
      // hysteresis (0.64 on d^2) so equidistant cars never flicker the rolling cubemap origin. When no mesh car
      // is active, leave probePos undefined so envProbe incurs zero idle tracing cost (#961).
      if (probePos === undefined && huskActive && huskActive.hasVisible && !podiumActive && !off.has('husk')) {
        const ridden = ph?.alive.riding !== null && ph?.alive.riding !== undefined ? ph.alive.where(ph.alive.riding)?.at : undefined
        let bestPiece: Piece | undefined
        let riddenPiece: Piece | undefined
        let riddenMesh = false
        if (fallingList) {
          let bestD2 = Infinity
          let keepD2 = Infinity
          for (let i = 0; i < fallingList.length; i++) {
            const p = fallingList[i]
            if (!p.meshDrawn || p.cellsCast) continue
            if (ridden) {
              const rdx = p.pos[0] - ridden[0], rdy = p.pos[1] - ridden[1], rdz = p.pos[2] - ridden[2]
              if (rdx * rdx + rdy * rdy + rdz * rdz < 1600) { riddenMesh = true; riddenPiece = p }
            }
            const dx = p.pos[0] - v.eye[0], dy = p.pos[1] - v.eye[1], dz = p.pos[2] - v.eye[2]
            const d2 = dx * dx + dy * dy + dz * dz
            if (p === lastHuskProbePiece) keepD2 = d2
            if (d2 < bestD2) { bestD2 = d2; bestPiece = p }
          }
          if (Number.isFinite(keepD2) && bestPiece !== lastHuskProbePiece && !(bestD2 < keepD2 * 0.64)) {
            bestPiece = lastHuskProbePiece
          }
        }
        if (ridden && riddenMesh) {
          probePos = ridden
          probeAnchorPiece = riddenPiece
          lastHuskProbePiece = undefined
        } else if (bestPiece) {
          lastHuskProbePiece = bestPiece
          probePos = bestPiece.pos
          probeAnchorPiece = bestPiece
        } else {
          lastHuskProbePiece = undefined
        }
      } else {
        lastHuskProbePiece = undefined
      }
      let probeJumped = false
      if (probePos !== undefined) {
        const px = probePos[0], py = probePos[1], pz = probePos[2]
        if (lastHuskProbePiece !== lastProbeAnchor || !Number.isFinite(lastProbePosX)) {
          if (podiumHost || !Number.isFinite(lastProbePosX)) {
            probeJumped = true
          } else {
            const dx = px - lastProbePosX, dy = py - lastProbePosY, dz = pz - lastProbePosZ
            probeJumped = dx * dx + dy * dy + dz * dz > 600 * 600
          }
          lastProbeAnchor = lastHuskProbePiece
        } else {
          const dx = px - lastProbePosX, dy = py - lastProbePosY, dz = pz - lastProbePosZ
          if (dx * dx + dy * dy + dz * dz > 600 * 600) probeJumped = true
        }
        lastProbePosX = px; lastProbePosY = py; lastProbePosZ = pz
      }
      envProbeOptsScratch.cameraCut = cameraCut || taaReset || probeJumped
      envProbeOptsScratch.fog = fogLvl
      envProbeOptsScratch.shadows = (flags & SHADOWS) !== 0
      envProbeOptsScratch.podiumDarkroom = podiumDarkroom
      const envProbeNow = probePos !== undefined && !podiumDarkroom && !isDebugOrPlain && !off.has('envProbe')
        ? march.updateEnvProbe(encoder, probePos, envProbeOptsScratch)
        : null

      const sourceDisplay = getSourceDisplay?.() ?? null
      const showSource = Boolean(sourceDisplay?.active && sourceDisplay.standalone && !off.has('hero'))
      // A reduced copy is the body only (#947): the engine's own wheels stand in its arches. The full source has its own.
      const hideWheels = showSource && !sourceDisplay?.bodyOnly
      const prepareSourceDisplay = (
        target: Offscreen,
        camera: View,
        temporal?: OverlayTemporal,
        reflected = false,
      ): boolean => {
        if (!showSource || !sourceDisplay) return false
        heroSunScratch[0] = march.sun.s[0]
        heroSunScratch[1] = march.sun.s[1]
        heroSunScratch[2] = march.sun.s[2]
        heroSunScratch[3] = reflected ? 0 : 1
        sourceDisplayInputScratch.width = target.size[0]
        sourceDisplayInputScratch.height = target.size[1]
        sourceDisplayInputScratch.format = target.format
        sourceDisplayInputScratch.view = camera
        sourceDisplayInputScratch.prevView = temporal?.prevView ?? undefined
        sourceDisplayInputScratch.prevAspect = temporal?.prevAspect
        sourceDisplayInputScratch.ndcJitter = temporal?.ndcJitter ?? NDC_ZERO
        sourceDisplayInputScratch.writeVelocity = temporal?.writeVelocity ?? false
        sourceDisplayInputScratch.cameraCut = taaReset
        sourceDisplayInputScratch.main = !reflected
        sourceDisplayInputScratch.reflected = reflected
        sourceDisplayInputScratch.sun = heroSunScratch
        sourceDisplayInputScratch.sunColour = march.overlaySun
        sourceDisplayInputScratch.ambient = march.overlayAmbient
        sourceDisplayInputScratch.clipBelowY = reflected ? march.tubeLights.stageCenter[1] - Math.floor(camera.eye[1] / 64) * 64 : -1e9
        sourceDisplayInputScratch.tubeLights = reflected ? march.tubeLights.bufferFor(1) : march.tubeLights.buffer
        sourceDisplayInputScratch.knobs = march.knobs.buffer
        sourceDisplayInputScratch.target = target
        sourceDisplayInputScratch.temporal = temporal
        sourceDisplayInputScratch.floorY = march.tubeLights.stageCenter[1]
        sourceDisplayInputScratch.debug = (falling?.debugView ?? 'beauty') as SourceDisplayInput['debug']
        sourceDisplayInputScratch.lampPhases = lampPhases
        return sourceDisplay.prepare(sourceDisplayInputScratch as SourceDisplayInput)
      }

      // Share the exact city HDR envProbeTex, L2 sky SH, and calibrated overlay solar/ambient with carWheels (#1094)
      // so wheels match the car body across day sun, overcast, rainy night street lamps, headlights, and Studio Podium.
      if (carWheels && !off.has('wheels')) {
        if (envProbeNow) {
          huskWorldEnvProbeScratch.texture = envProbeNow.texture
          huskWorldEnvProbeScratch.sampler = envProbeNow.sampler
          huskWorldEnvProbeScratch.weight = 1
          huskWorldEnvProbeScratch.maxMip = envProbeNow.maxMip
          huskWorldEnvProbeScratch.exposureScale = 1
          huskWorldEnvProbeScratch.softboxGain = 1
        }
        if (skyLutActive && skyLut) {
          huskWorldSkyShScratch.shBuffer = skyLut.shBuffer
          huskWorldSkyShScratch.exposure = skyExposure
          huskWorldSkyShScratch.blend = dayFade * (1 - 0.90 * overcast)
        }
        carWheels.setEnv?.(envProbeNow ? huskWorldEnvProbeScratch : null, skyLutActive && skyLut ? huskWorldSkyShScratch : null)
        carWheels.light(march.sun.s, march.day, shownDirect, march.overlaySun, march.overlayAmbient)
      }

      // Real-time planar wet-floor Studio Podium reflection (#630, #1495): render reflected vehicle (pieces + wheels + hero)
      // into a half-res HDR target with an exact det=+1 Y-mirrored camera directly on the main `encoder` using ring/dynamic
      // uniform offsets (slot 1 for tube lights / wheels / hero / source, ring-appended dynamic offsets for pieces) so zero
      // mid-frame `queue.submit()` flush occurs before `overlay-tbdr`.
      let drawPodiumRefl = false
      let piecesReflPrepared = false
      if (podiumActive && podiumRefl && falling && carWheels && !off.has('pieces') && march.tubeLights.floorGloss > 0.2 && (falling.count > 0 || carWheels.count > 0)) {
        const floorY = march.tubeLights.stageCenter[1]
        if (v.eye[1] > floorY + 0.5) {
          const reflView = podiumRefl.mirrorView(v, floorY)
          const reflTarget = podiumRefl.acquireTarget(to.size, false)
          const rAx = Math.floor(reflView.eye[0] / 64) * 64
          const rAy = Math.floor(reflView.eye[1] / 64) * 64
          const rAz = Math.floor(reflView.eye[2] / 64) * 64
          const reflTubes = march.tubeLights.bufferFor(1)
          march.tubeLights.upload(rAx, rAy, rAz, 1)
          piecesReflRingScratch.append = false
          piecesReflRingScratch.tubeLights = reflTubes
          const rw = !hideWheels && !off.has('wheels') && carWheels.prepare(reflTarget, reflView, undefined, false, 1, reflTubes)
          const rp = !showSource && falling.prepare(reflTarget, reflView, march.sun.s, (flags & MIRRORS) !== 0, undefined, undefined, false, piecesReflRingScratch)
          piecesReflPrepared = Boolean(rp)
          const rSource = showSource && prepareSourceDisplay(reflTarget, reflView, undefined, true)
          if (rw || rp || rSource) {
            reflColorAttach[0].view = reflTarget.color
            reflDepthAttach.view = reflTarget.depth
            const rpass = encoder.beginRenderPass(reflPassDesc)
            rpass.setViewport(0, 0, reflTarget.size[0], reflTarget.size[1], 0, 1)
            rpass.setScissorRect(0, 0, reflTarget.size[0], reflTarget.size[1])
            if (rw) carWheels.record(rpass)
            if (rp) falling.record(rpass)
            if (rSource && sourceDisplay) sourceDisplay.record(rpass)
            if (rp) falling.recordGlass(rpass)
            if (rSource && sourceDisplay) sourceDisplay.recordGlass?.(rpass)
            rpass.end()
            drawPodiumRefl = podiumRefl.prepareComposite(
              to.size,
              v,
              march.tubeLights.stageCenter,
              march.tubeLights.fadeRadius,
              march.tubeLights.floorGloss,
              march.tubeLights.darkBackdrop,
              overlayTemporal,
              march.knobs.values.podiumReflGain,
              march.knobs.values.podiumReflBlur,
            )
          }
        }
      }

      // Shared TBDR overlay pass (#165): run all CPU prep, queue.writeBuffer uploads, and crumbs-compute BEFORE
      // beginning ONE shared GPURenderPassEncoder over (to.color, to.depth) (plus velocityView when TSR is active).
      const shadeLight = Math.max(march.day, march.tubeLights.active ? 0.94 : 0.52)
      const shadeList = shade && ph && !off.has('under') ? ph.shades() : EMPTY_SHADES
      const shadeEditSeq = deps.getWorld?.()?.editCount ?? 0
      const shadeRoadEpoch = deps.getRoadEpoch?.() ?? 0
      const drawShade = Boolean(shade && ph && shadeList.length > 0 && shade.prepare(to, v, shadeList, ph.groundUnder, shadeLight, march.sun.s, overlayTemporal, march.knobs.values.contactShadowStrength, march.knobs.values.scorchGain, dynShadowRan, shadeEditSeq, shadeRoadEpoch))
      const drawTracks = Boolean(roadTracks && ph && !off.has('under') && roadTracks.prepare(to, v, ph.groundUnder, overlayTemporal))
      const drawWheels = Boolean(!hideWheels && carWheels && !off.has('wheels') && carWheels.prepare(to, v, overlayTemporal, true, 0))
      if (falling) falling.farCut = off.has('fineFar') ? 600 : Infinity
      piecesMainRingScratch.append = piecesReflPrepared
      piecesMainRingScratch.tubeLights = march.tubeLights.buffer
      const drawPieces = Boolean(!showSource && falling && !off.has('pieces') && !off.has('fine') && falling.prepare(to, v, march.sun.s, (flags & MIRRORS) !== 0, activeProbe ? undefined : encoder, overlayTemporal, true, piecesMainRingScratch))
      const drawSource = showSource && prepareSourceDisplay(to, v, overlayTemporal, false)
      // Analytic overhead catenary wires (#836) + dynamic GPU spring-mass cloth street banners (#1561).
      let drawWires = false
      let drawBanners = false
      const bannersWanted = Boolean(
        !podiumActive && march.tubeLights.darkBackdrop <= 0.01 && !isDebugOrPlain
        && clothBanners && clothBanners.count > 0 && !phone && !off.has('wind') && !off.has('banners')
        && ((frameInput.qualitySpec ?? qualitySpecFor(qualityTier, phone)).windField || query.get('wind') === '1' || query.get('banners') === '1'),
      )
      if ((catenaryWanted && catenaryWires && catenaryWires.count > 0) || bannersWanted) {
        const sunC = march.overlaySun
        const ambC = march.overlayAmbient
        const horC = march.overlayHorizon
        const fogC = march.overlayFogTint
        const fogAir = fogLvl * (1 - 0.85 * getSkyControls().fogLowLying * fogBank(fogLvl))
        const fogMix = Math.min(1, fogAir * 1.15 + march.rain * 0.55 + march.cloud * 0.35)
        const gMix = goldenHaze * (1 - fogMix)
        // Ground distant wire haze in shaded ambient + damped horizon/fog so wires never glow brighter than shadowed streets behind them (`froxelFog` also runs after `overlay-tbdr`).
        const hScale = 0.24 + 0.20 * fogMix
        catenaryHazeScratch[0] = ambC[0] * 0.32 + (horC[0] + (fogC[0] - horC[0]) * fogMix) * hScale + gMix * 0.14
        catenaryHazeScratch[1] = ambC[1] * 0.32 + (horC[1] + (fogC[1] - horC[1]) * fogMix) * hScale + gMix * 0.07
        catenaryHazeScratch[2] = ambC[2] * 0.32 + (horC[2] + (fogC[2] - horC[2]) * fogMix) * hScale - gMix * 0.03
        const hazeNear = fogLvl > 0.45 ? 240 : 360
        const hazeDensity = 0.00007 * aerialStrength + gMix * 0.00010 + fogAir * 0.00042 + march.rain * 0.00022
        catenarySunScratch[0] = sunC[0]; catenarySunScratch[1] = sunC[1]; catenarySunScratch[2] = sunC[2]
        catenaryAmbientScratch[0] = ambC[0]; catenaryAmbientScratch[1] = ambC[1]; catenaryAmbientScratch[2] = ambC[2]
        catenaryLightingScratch.sunDir = march.sun.s
        catenaryLightingScratch.hazeDensity = hazeDensity
        catenaryLightingScratch.hazeNear = hazeNear
        catenaryLightingScratch.day = march.day
        catenaryLightingScratch.goldenLow = shownLow * march.day * shownDirect * (1 - fogMix * 0.85)
        catenaryLightingScratch.fadeStart = phone ? 1100 : 1500
        catenaryLightingScratch.maxDist = phone ? 1900 : 2750
        if (catenaryWanted && catenaryWires && catenaryWires.count > 0) {
          drawWires = catenaryWires.prepare(to, v, catenaryLightingScratch as CatenaryLighting, farModel.depth, overlayTemporal)
        }
        if (bannersWanted && clothBanners) {
          drawBanners = clothBanners.prepare(to, v, catenaryLightingScratch as CatenaryLighting, overlayTemporal)
        }
      }
      lastCatenaryActive = drawWires
      // A carried volume still composites every frame. Never use the refresh flag to select this route.
      const activeFog = frameInput.froxelFogActive && !frameInput.studioDarkBackdrop ? froxelFog : null
      const wireFog = drawWires ? activeFog : null
      const inlineWires = drawWires && !wireFog
      // The occupied glass must see the fogged street even as wire spans stream in and out.
      // Living mesh keys are physical thing IDs.
      const cockpitKey = activeFog && ph?.alive.inside ? ph.alive.riding?.id : undefined
      if (cockpitKey !== undefined) streetGlass.carKey = cockpitGlass.carKey = cockpitKey
      // Generated cars drawn as their HSK1 meshes on the street (#961, `?huskCar=` / `?huskCars=`): intact voxel looks were hidden in collectAll.
      // Prepare the opaque scene-color snapshot for vehicle glass refraction on tier >= med (1x1 fallback + 0 copy cost on min/low, #2181).
      const husk = huskActive; let drawHusk = false
      const wantSceneColorCopy = Boolean(
        husk && !podiumActive && !off.has('husk') && to.texture
        && isVehicleGlassRefractionEnabled(qualityTier, off),
      )
      const sceneColorSnap = sceneColorCopy.prepare(to.size[0], to.size[1], to.format, wantSceneColorCopy, to.allocSize)
      if (husk && !podiumActive && !off.has('husk')) {
        heroSunScratch[0] = march.sun.s[0]; heroSunScratch[1] = march.sun.s[1]; heroSunScratch[2] = march.sun.s[2]; heroSunScratch[3] = 1
        const h = huskInputScratch; h.width = to.size[0]; h.height = to.size[1]; h.format = to.format; h.view = v; h.cameraCut = taaReset
        h.prevView = overlayTemporal?.prevView ?? undefined; h.prevAspect = overlayTemporal?.prevAspect
        h.temporal = overlayTemporal
        h.ndcJitter = overlayTemporal?.ndcJitter ?? NDC_ZERO; h.writeVelocity = overlayTemporal?.writeVelocity ?? false
        h.sun = heroSunScratch; h.sunColour = march.overlaySun; h.ambient = march.overlayAmbient
        h.tubeLights = march.tubeLights.buffer; h.knobs = march.knobs.buffer
        huskWorldScratch.globals = march.globals
        huskWorldScratch.sunMap = march.sun.all
        huskWorldScratch.localLights = march.localLights.buffer
        if (envProbeNow) {
          huskWorldEnvProbeScratch.texture = envProbeNow.texture
          huskWorldEnvProbeScratch.sampler = envProbeNow.sampler
          huskWorldEnvProbeScratch.weight = 1
          huskWorldEnvProbeScratch.maxMip = envProbeNow.maxMip
          huskWorldEnvProbeScratch.exposureScale = 1
          huskWorldEnvProbeScratch.softboxGain = 1
          huskWorldScratch.envProbe = huskWorldEnvProbeScratch
        } else {
          huskWorldScratch.envProbe = null
        }
        if (skyLutActive && skyLut) {
          huskWorldSkyShScratch.shBuffer = skyLut.shBuffer
          huskWorldSkyShScratch.exposure = skyExposure
          huskWorldSkyShScratch.blend = dayFade * (1 - 0.90 * overcast)
          huskWorldScratch.skySh = huskWorldSkyShScratch
        } else {
          huskWorldScratch.skySh = null
        }
        huskWorldScratch.sceneColorTex = sceneColorSnap.view
        huskWorldScratch.sceneColorSampler = sceneColorSnap.sampler
        huskWorldScratch.sceneColorEnabled = sceneColorSnap.enabled
        huskWorldScratch.sceneColorUvScale = sceneColorSnap.uvScale
        huskWorldScratch.sceneColorUvClamp = sceneColorSnap.uvClamp
        h.world = huskWorldScratch
        h.sceneColorTex = sceneColorSnap.view
        h.sceneColorSampler = sceneColorSnap.sampler
        h.sceneColorEnabled = sceneColorSnap.enabled
        h.sceneColorUvScale = sceneColorSnap.uvScale
        h.sceneColorUvClamp = sceneColorSnap.uvClamp
        h.wheels = carWheels?.state
        h.rain = march.rain
        h.simTimeSec = seconds
        h.dtSec = dt
        h.skyLos = deps.skyLos
        h.probePos = envProbeNow ? probePos : null
        if (envProbeNow && probeAnchorPiece) {
          const pCell = probeAnchorPiece.cell
          const bSize = probeAnchorPiece.born.size
          const bCom = probeAnchorPiece.born.com
          probeSizeScratch[0] = bSize[0] * pCell; probeSizeScratch[1] = bSize[1] * pCell; probeSizeScratch[2] = bSize[2] * pCell
          probeOffScratch[0] = bCom[0] * pCell; probeOffScratch[1] = bCom[1] * pCell; probeOffScratch[2] = bCom[2] * pCell
          h.probeSize = probeSizeScratch
          h.probeOff = probeOffScratch
        } else {
          h.probeSize = null
          h.probeOff = null
        }
        h.probeCut = Boolean(envProbeOptsScratch.cameraCut)
        h.worldEditSeq = shadeEditSeq
        h.worldRoadEpoch = shadeRoadEpoch
        h.reducedMotion = Boolean(huskReducedMotion?.matches)
        huskDetachedPiecesScratch.length = 0
        if (husk.sculptedModels?.length && ph?.moving.size) {
          for (const piece of ph.moving.values()) huskDetachedPiecesScratch.push(piece)
        }
        h.detachedPieces = huskDetachedPiecesScratch.length > 0 ? huskDetachedPiecesScratch : undefined
        huskLivePhRef = ph ?? null
        h.livePieceById = ph ? huskLivePieceLookup : undefined
        const riding = ph?.alive.riding
        const telem = ph?.alive.telemetry
        if (riding && telem) {
          huskDriverScratch.carKey = riding.id
          huskDriverScratch.rpm = telem.rpm
          huskDriverScratch.kmh = telem.kmh
          huskDriverScratch.gear = telem.gear
          huskDriverScratch.throttle = ph?.alive.wheelDrive?.throttle ?? 0
          h.driver = huskDriverScratch
        } else {
          h.driver = undefined
        }
        h.glassSplit = cockpitKey === undefined ? undefined : streetGlass
        drawHusk = husk.prepare(huskInputScratch as HuskStreetInput)
        const wheelSparks = husk.wheelSparks?.()
        if (wheelSparks && wheelSparks.length > 0 && debris && !huskReducedMotion?.matches && dt > 0) {
          // Bound combined wheel-spark emission to the documented <= 96 sparks/sec peak across active corners (#2187, #2189).
          let totalRate = 0
          for (let i = 0; i < wheelSparks.length; i++) {
            if (wheelSparks[i].intensity > 0.01 && wheelSparks[i].rate > 0) totalRate += wheelSparks[i].rate
          }
          const cappedRate = Math.min(96, totalRate)
          huskWheelSparkAcc += dt * cappedRate
          const budget = Math.min(8, Math.floor(huskWheelSparkAcc))
          if (budget > 0) {
            huskWheelSparkAcc -= budget
            let left = budget
            for (let i = 0; i < wheelSparks.length && left > 0; i++) {
              const s = wheelSparks[i]
              if (s.intensity <= 0.01 || s.rate <= 0) continue
              const share = i === wheelSparks.length - 1
                ? left
                : Math.min(left, Math.max(1, Math.round((s.rate / Math.max(1e-3, totalRate)) * budget)))
              left -= share
              huskWheelSparkOptsScratch.speed = 65 + s.intensity * 55
              huskWheelSparkOptsScratch.lasts = 0.40 + s.intensity * 0.22
              huskWheelSparkOptsScratch.size = 0.14 + s.intensity * 0.05
              debris.spark(s.anchorWorld, share, huskWheelSparkOptsScratch)
            }
          }
        } else {
          huskWheelSparkAcc = 0
        }
      }
      if (ph?.alive.inside) {
        ph.alive.syncCockpitWindshield?.(v, to.size[0] / Math.max(1, to.size[1]))
      }
      // Awnings, shop signs and ironwork as shapes (#2647). Before the signs, which paint these boards' letters too.
      const fittings = FITTINGS_ON && !podiumActive ? (getFittings?.() ?? null) : null
      const fittingsView = fittings ? (getFittingsView?.() ?? null) : null
      let drawFittings = false
      if (fittings && fittingsView) {
        const shown = !off.has('fittings')
        if (shown) {
          fittings.update(v.eye[0], v.eye[2])
          const maker = getTileWorker?.() ?? null
          if (maker) fittings.request(maker)
          drawFittings = fittingsView.prepare(to, v, fittings, march, seconds, overlayTemporal)
        }
        const letters = shown ? fittings.signs() : NO_SIGNS
        if (neighborhood?.enabled && neighborhood.ready && (letters !== lettered || neighborhood !== letteredBy)) {
          neighborhood.lendSigns(letters)
          letteredBy = neighborhood
          lettered = letters
        }
      }
      const drawSigns = !podiumActive && !off.has('signs') && (neighborhood?.prepareSigns(to, v, march.sun.s, march.day, march.dull, farModel.depth, overlayTemporal) ?? false)
      const drawWalkInSigns = !podiumActive && !off.has('signs') && (walkInSys?.prepareSigns(to, v, march.sun.s, march.day, march.dull, overlayTemporal) ?? false)
      let drawCrumbs = false
      if (debris && (seenFirst > 0 || eagerAll) && !off.has('crumbs')) {
        // (crumbs and sparks bounce off what the picture shows, #166)
        debris.setDepthSource(off.has('crumbdepth') ? null : to.depth)
        debris.light(march.sun.s, march.day, shownDirect, march.overlaySun, march.overlayAmbient)
        debris.defer(overlayTemporal)
        debris.draw(encoder, to, v, overlayTemporal)
        drawCrumbs = debris.ready
      }
      const drawTubes = march.tubeLights.prepare(to.size, v, overlayTemporal)
      // A race's checkpoint beacons (#704): added light, depth-tested against the world, no depth written.
      const drawBeacons = !off.has('beacons') && (racing?.prepareBeacons(to, v, overlayTemporal) ?? false)
      // The sea's fog in the Gate (#2325): over everything solid, under what shines.
      const bankSpan = !podiumActive && !phone && !isDebugOrPlain && !march.under && qualityTier !== 'min' && !off.has('spanFog') ? march.span : null
      bankWeather.fog = fogLvl; bankWeather.rain = march.rain
      const bankAmount = bankSpan ? bankAsked ?? bankEased(gateFog(getHour?.() ?? null, bankWeather), seconds) : 0
      const bank = bankAmount > 0 ? getSpanFog?.() ?? null : null
      if (bankAmount > 0 && !bank) ensureSpanFog?.()
      let drawBank = false
      if (bank) {
        bankLight.sun = march.sun.s; bankLight.sunLight = march.overlaySun; bankLight.sky = march.overlayAmbient; bankLight.horizon = march.overlayHorizon; bankLight.horizonSun = march.overlayHorizonSun
        // (By day, in fog weather, the lamps are lit too, and daylight drowns most of what they throw.)
        bankLight.lamps = march.lights > 0.02 ? Math.min(1, march.lights * 1.25) * (1 - 0.75 * march.day) : 0
        drawBank = bank.prepare(to.size, v, bankSpan, bankAmount, bankLight, seconds, taaActive ? bankFrames++ : 0, qualityTier === 'ultra' || qualityTier === 'high' ? 64 : 40, overlayTemporal.ndcJitter, to.allocSize)
      }
      froxelFog?.veil(drawBank && bank ? bank.cover.view : null, bank?.cover.x, bank?.cover.y)
      // The glow round a lit bridge's lamps (#2325, prewarmed behind the loader with lazy fallback): added light too.
      const spanLit = !podiumActive && Boolean(march.span?.lights) && march.lights > 0.02 && !off.has('spanGlow')
      const glowing = spanLit ? getSpanGlow?.() ?? null : null
      if (spanLit && !glowing) ensureSpanGlow?.()
      const drawGlow = glowing?.prepare(to, v, march.span, march.lights, Math.min(1, fogLvl + 0.5 * march.rain), seconds, overlayTemporal, drawBank ? bank?.field ?? null : null) ?? false
      // The street's lamps, stop signs and poles (#1450), lit as the pieces are.
      const furnishing = furnitureView()
      const drawFurniture = Boolean(furnishing && !podiumActive && !off.has('furniture') && furnishing.prepare(to, v, { globals: march.globals, sunMap: march.sun.all, localLights: march.localLights.buffer }, { lit: march.lights, tint: streetLampTint(nightWeight(march.day)) }, farModel.depth, overlayTemporal))
      const sparkling = sparksView(), drawSparks = Boolean(sparkling && drawFurniture && !off.has('sparks') && sparkling.prepare(to, v, march.day, overlayTemporal))
      // Surveyed SF street trees, palms, and stems (#2647), enabled by default (`?treeMesh=0` restores voxel crowns for A/B).
      const streetTrees = TREE_MESH_ON && !podiumActive && !off.has('trees') ? (getStreetTrees?.() ?? null) : null
      const streetTreeView = streetTrees ? (getStreetTreeView?.() ?? null) : null
      let drawStreetTrees = false
      if (streetTrees && streetTreeView) {
        streetTrees.update(v.eye[0], v.eye[2])
        const treeWorker = getTileWorker?.() ?? null
        if (treeWorker) streetTrees.request(treeWorker, NOOP_TREE_RECEIVE)
        const treeWorld = getWorld?.()
        if (treeWorld) streetTrees.followEdits(treeWorld)
        drawStreetTrees = streetTreeView.prepare(to, v, streetTrees, march, seconds, overlayTemporal)
      }
      const overlayMask = (drawShade ? 1 : 0) | (drawTracks ? 2 : 0) | (drawWheels ? 4 : 0) | (drawPieces ? 8 : 0) | ((drawSigns || drawWalkInSigns) ? 16 : 0) | (drawPeople ? 32 : 0) | (drawCrumbs ? 64 : 0) | (drawTubes ? 128 : 0) | (drawPodiumRefl ? 256 : 0) | (drawBeacons ? 1024 : 0) | (inlineWires ? 2048 : 0) | (drawSource ? 4096 : 0) | (drawHusk ? 8192 : 0) | (drawFurniture ? 16384 : 0) | (drawBanners ? 32768 : 0) | (drawGlow ? 65536 : 0) | (drawStreetTrees ? 131072 : 0) | (drawFittings ? 262144 : 0)
      overlayPasses.mask = overlayMask | (wireFog ? 2048 : 0)
      overlayPasses.merged = (drawShade ? 1 : 0) + (drawTracks ? 1 : 0) + (drawWheels ? 1 : 0) + (drawPieces ? 1 : 0) + ((drawSigns || drawWalkInSigns) ? 1 : 0) + (drawPeople ? 1 : 0) + (drawCrumbs ? 1 : 0) + (drawTubes ? 1 : 0) + (drawPodiumRefl ? 1 : 0) + (drawBeacons ? 1 : 0) + (inlineWires ? 1 : 0) + (drawSource ? 1 : 0) + (drawHusk ? 1 : 0) + (drawFurniture ? 1 : 0) + (drawBanners ? 1 : 0) + (drawGlow ? 1 : 0) + (drawStreetTrees ? 1 : 0) + (drawFittings ? 1 : 0)
      // TSR (`taa.ts`) and albedo-preserving bloom (`looks.ts` `brightAlbedo`) only read `surfaceAux` on marched
      // world pixels (`isMarchedDepth` / `lookIsMarched`), never overlays; skip the extra overlay aux geometry passes
      // unless a stylized look theme or DoF actually reads overlay `surfaceAux` (#957).
      const runOverlayAux = taaActive && overlayAuxNeeded && !off.has('heroAux')
      const drawSourceAux = Boolean(runOverlayAux && drawSource && sourceDisplay)
      const drawHuskAux = Boolean(runOverlayAux && drawHusk && husk)
      const drawPeopleAux = Boolean(runOverlayAux && drawPeople && folk?.hasSkinned)
      const anyOverlayAux = drawSourceAux || drawHuskAux || drawPeopleAux
      const drawVoxelGlass = Boolean(drawPieces && falling?.hasGlass)
      const sculptedGlass = drawHusk && (husk?.hasGlass ?? true)
      const deferCockpit = sculptedGlass && cockpitKey !== undefined && streetGlass.hasCockpit
      const earlyGlass = sculptedGlass && (!deferCockpit || streetGlass.hasOther)
      const copySceneColorForGlass = sceneColorSnap.enabled && earlyGlass
      const glassReactiveView =
        sculptedGlass && husk && taaActive && taaPass && husk.glassReactiveReady?.()
          ? taaPass.reactiveTarget(to.allocSize ?? to.size)
          : null
      const inlineCarplay = Boolean(overlayMask && !off.has('pieces') && !off.has('carplay') && getCarplayUnit()?.prepareMips(encoder))
      // All active overlay-aux passes share `(march.surfaceAuxView, to.depth)` and auto-merge into 1 pass via RenderGraph (#1495).
      overlayPasses.passes = (overlayMask ? 1 : 0) + (drawBank ? 1 : 0) + (drawCrumbs && !off.has('crumbsInline') ? 1 : 0) + (copySceneColorForGlass ? 1 : 0) + (anyOverlayAux ? 1 : 0)
      // GPU-driven Reversed-Z Hi-Z pyramid + compute culling for pieces & street trees (#1495, #2646; sculpted street cars cull on the CPU, #2239).
      // Scheduled through the declarative Render Graph before `overlay-tbdr` opens so `hiz-build` orders strictly before cull dispatches.
      const runPiecesCull = Boolean(drawPieces && falling && !activeProbe)
      const runTreesCull = Boolean(drawStreetTrees && streetTreeView && !activeProbe)
      if (runPiecesCull || runTreesCull) {
        const useHiZ = !podiumActive && !off.has('hiz') && Boolean(to.depth) && (runPiecesCull || qualityTier !== 'min')
        const sharedHiZ = useHiZ && !off.has('far')
          ? lookupSharedHiZ(encoder, to.depth, to.size[0], to.size[1], SHARED_HIZ_MIN_OCCLUDER_CELLS)
          : null
        addOverlayCulling(
          overlayGraph,
          to,
          useHiZ ? hizPyramid : null,
          runPiecesCull ? falling : null,
          runTreesCull ? streetTreeView : null,
          sharedHiZ,
        )
        accumOverlayFrameStats(overlayGraph.execute(encoder))
      }
      let glassWroteReactive = false
      if (overlayMask) {
        paceRan(PACE_GPU_PIECES_HERO)
        const pass = overlayPass.begin(encoder, to.color, taaActive ? march.velocityView : null, to.depth, to.size)
        if (drawPodiumRefl && podiumRefl) podiumRefl.recordComposite(pass)
        if (drawShade && shade) shade.record(pass)
        if (drawTracks && roadTracks) roadTracks.record(pass)
        if (drawWheels && carWheels) carWheels.record(pass)
        if (drawPieces && falling) { falling.record(pass); drewPieces = true }
        if (inlineCarplay) {
          getCarplayUnit()?.record(pass, to, v, seconds, march.day, march.dull, farModel.depth, Boolean(taaActive && overlayTemporal.writeVelocity), overlayTemporal)
        }
        if (drawSource && sourceDisplay) sourceDisplay.record(pass)
        if (drawHusk && husk) husk.record(pass)
        if (drawFurniture) furnishing?.record(pass)
        if (drawStreetTrees && streetTreeView) streetTreeView.record(pass)
        if (drawFittings && fittingsView) fittingsView.record(pass)
        if (drawSigns && neighborhood) neighborhood.recordSigns(pass)
        if (drawWalkInSigns && walkInSys) walkInSys.recordSigns(pass)
        if (drawPeople && folk) folk.record(pass)
        if (inlineWires && catenaryWires) catenaryWires.record(pass)
        if (drawBanners && clothBanners) clothBanners.record(pass)
        // People in passive mode and their cars, over all that is solid and stands behind them.
        if (drawHusk && husk) husk.ghosts(ghosts)
        if (drawPeople && folk) folk.ghosts(ghosts)
        drawGhosts(pass, ghosts)
        // The crumbs and all after them in a pass of their own, in the same order (main/overlay-pass.ts, #957).
        let tail = drawCrumbs && debris ? overlayPass.tail(encoder, pass, to.size, off.has('crumbsInline')) : pass
        if (drawCrumbs && debris) debris.record(tail)
        if (drawSparks) sparkling?.record(tail)
        // The Gate's fog (span-fog.ts): what is solid stands in it, what shines shines through it.
        if (drawBank && bank) tail = overlayPass.air(encoder, tail, to.size, () => bank.draw(encoder, to))
        if (drawTubes) march.tubeLights.record(tail)
        if (drawBeacons) racing?.recordBeacons(tail)
        if (drawGlow) glowing?.record(tail)
        const glassInlineReactive = Boolean(copySceneColorForGlass && glassReactiveView && !drawSource)
        // Opaque -> scene-color snapshot copy -> transparent vehicle glass split (#2181, tier >= med, 0 copy cost on min/low).
        if (copySceneColorForGlass) {
          sceneColorCopyEncoder = encoder
          sceneColorCopySrc = to.texture
          sceneColorCopySize = to.size
          overlayPass.setGlassReactive(glassInlineReactive ? glassReactiveView : null)
          tail = overlayPass.glass(encoder, tail, to.size, runSceneColorCopy)
          sceneColorCopyEncoder = null
          sceneColorCopySrc = null
        }
        // The glass last of all: it lays its nearest pane's depth, and whoever is behind it (the driver) is seen through it.
        if (drawSource && sourceDisplay) sourceDisplay.recordGlass?.(tail)
        if (earlyGlass && husk) {
          if (glassReactiveView && !glassInlineReactive) {
            tail = overlayPass.carGlass(encoder, tail, to.size, glassReactiveView)
            overlayPasses.passes++
          }
          husk.recordGlass(tail, Boolean(glassReactiveView), deferCockpit ? streetGlass : undefined)
          glassWroteReactive = Boolean(glassReactiveView)
          // Voxel glass has no third colour target. Drop it only after the sculpted draw.
          if (glassReactiveView && drawVoxelGlass) {
            tail = overlayPass.tail(encoder, tail, to.size, false)
            overlayPasses.passes++
          }
        }
        // Voxel fs_near already discards panes containing the eye. Other panes need their depth before fog.
        if (drawVoxelGlass && falling) falling.recordGlass(tail)
        tail.end()
        if (anyOverlayAux) {
          // Declarative Render Graph auto-merges adjacent overlay-aux passes sharing `(surfaceAuxView, to.depth)` into ONE pass (#1495).
          overlayGraph.beginFrame()
          const auxColH = overlayGraph.importOutput('surface-aux', null, march.surfaceAuxView)
          const auxDepH = overlayGraph.importTexture('scene-depth', null, to.depth)
          const auxCol = [{ texture: auxColH, loadOp: 'load' as const, storeOp: 'store' as const }]
          const auxDep = { texture: auxDepH, depthReadOnly: true }
          if (drawSourceAux && sourceDisplay) {
            overlayGraph.addPass({
              name: 'source-aux',
              kind: 'render',
              colorAttachments: auxCol,
              depthStencilAttachment: auxDep,
              viewport: to.size,
              execute: ({ pass }) => sourceDisplay.recordAux(pass),
            })
          }
          if (drawHuskAux && husk) {
            overlayGraph.addPass({
              name: 'husk-aux',
              kind: 'render',
              colorAttachments: auxCol,
              depthStencilAttachment: auxDep,
              viewport: to.size,
              execute: ({ pass }) => husk.recordAux(pass),
            })
          }
          if (drawPeopleAux && folk) {
            overlayGraph.addPass({
              name: 'people-aux',
              kind: 'render',
              colorAttachments: auxCol,
              depthStencilAttachment: auxDep,
              viewport: to.size,
              execute: ({ pass }) => folk.recordAux(pass),
            })
          }
          accumOverlayFrameStats(overlayGraph.execute(encoder))
        }
        // On-demand scissored workbench shader probe pass reading final `to.depth` explicitly so occluded interior faces
        // can never overwrite frontmost visible surface samples regardless of driver early-Z behavior (#584).
        if (activeProbe && shaderProbeGpu && (drawShade || drawPieces)) {
          probeColorAttach[0].view = to.color
          const probePass = encoder.beginRenderPass(probePassDesc)
          probePass.setViewport(0, 0, to.size[0], to.size[1], 0, 1)
          probePass.setScissorRect(activeProbe.scissor[0], activeProbe.scissor[1], activeProbe.scissor[2], activeProbe.scissor[3])
          if (drawShade && shade) shade.probe(probePass, shaderProbeGpu.queryBuffer, shaderProbeGpu.outBuffer, to.depth)
          if (drawPieces && falling) {
            falling.probeSolid(probePass, shaderProbeGpu.queryBuffer, shaderProbeGpu.outBuffer, to.depth)
            falling.probeGlass(probePass, shaderProbeGpu.queryBuffer, shaderProbeGpu.outBuffer, to.depth)
          }
          probePass.end()
        }
      }
      if (!overlayMask && drawBank) bank?.draw(encoder, to)
      if (!overlayMask && !off.has('pieces') && !off.has('carplay')) {
        drawCarplay(encoder, to, v, seconds, taaActive, overlayTemporal)
      }
      const census = overlayPasses.census
      if (falling) {
        const ps = falling.stats()
        census.pieces = ps.total
        census.piecesVisible = drawPieces ? ps.visible : 0
        census.pieceFaces = drawPieces ? ps.faces : 0
      }
      // Screens write colour and depth before fog prepares its depth edges, even on a carried volume.
      const splitPlugins = frameInput.froxelFogActive && froxelFog && !frameInput.studioDarkBackdrop
      if (!podiumActive && splitPlugins) pluginDraws.draw(encoder, to, v, seconds, 'world')
      // Froxel fog, contact grounding and the effects that only read depth follow the shared overlay pass.
      resultScratch.glassWroteReactive = glassWroteReactive
      resultScratch.lastCatenaryActive = lastCatenaryActive
      resultScratch.deferCockpit = deferCockpit
      postFx.record(frameInput, resultScratch)
      let pass: GPURenderPassEncoder | null = null
      if (wireFog && catenaryWires) {
        pass = beginLate(frameInput, 'post-froxel-wires', null)
        catenaryWires.record(pass, wireFog)
      }
      if (deferCockpit && husk) {
        // Share the wire pass unless a snapshot or a reactive attachment requires a break.
        if (sceneColorSnap.enabled || glassReactiveView) {
          pass?.end()
          pass = null
          if (sceneColorSnap.enabled) sceneColorCopy.copyFrom(encoder, to.texture, to.size)
        }
        pass ??= beginLate(frameInput, 'cockpit-glass', glassReactiveView)
        husk.recordGlass(pass, Boolean(glassReactiveView), cockpitGlass)
      }
      pass?.end()

      // Ordinary plugin draws and halos stay after the cockpit and before the wand's marker.
      if (!podiumActive) pluginDraws.draw(encoder, to, v, seconds, splitPlugins ? 'late' : undefined)
      staff?.draw(encoder, to, v, seconds)
      if (activeProbe && shaderProbeGpu) { shaderProbeGpu.captureHdr(encoder, to.color); shaderProbeGpu.copyForReadback(encoder) }
      resultScratch.drewPieces = drewPieces
      return resultScratch
    },
    renderGraph: overlayGraph,
    renderGraphStats: () => ({ ...overlayFrameStats }),
    carReflectionsStats: () => postFx.carReflectionsStats(),
    releaseScreenTargets() {
      sceneColorCopy.releaseTargets()
      postFx.releaseScreenTargets()
      hizPyramid.releaseTarget()
      overlayGraph.releaseAll()
    },
    destroy() {
      sceneColorCopy.destroy()
      postFx.destroy()
      hizPyramid.destroy()
      overlayGraph.destroy()
    },
  }
}
