import { FAR, NEAR } from '../../probe/gpu.ts'
import { DEVICE } from '../bay.ts'
import { writeFrustumPlanesFromCamera, type GpuCamera } from '../gpu-particles.ts'
import type { Marcher } from '../march.ts'
import { writeLitViewProj } from '../oracle-glb.ts'
import {
  PIECE_REC_WORDS,
  PREC_AABB_MAX, PREC_AABB_MIN, PREC_C0_REV, PREC_C1_HEAD, PREC_C2_AXIS, PREC_CELLS_GHOST, PREC_CENTER_RADIUS,
  PREC_COM_BRAKE, PREC_CRACKS, PREC_DETAIL_SPAN, PREC_FACE_SPAN, PREC_FLAG_OPAQUE_GLASS, PREC_FLAG_SKIP_ANG_CULL,
  PREC_LAMP_MASK, PREC_MID_FRONT, PREC_POS_CELL, PREC_PREV_C0, PREC_PREV_C1, PREC_PREV_C2, PREC_PREV_POS_HAS,
  PREC_SMOOTH_DETAIL, PREC_TEX_OFF_CHAR, type PieceIndirectCuller,
} from '../pieces-indirect.ts'
import type { PieceMeshes } from './meshes.ts'
import type { PiecePipelines, Pipes } from './pipelines.ts'
import type { Faces, Held, PieceDebugView, Pieces, PiecesStats } from './types.ts'
import {
  CRACKS_AT, CRASH_INFO_AT, DETAIL_SPAN_AT, LAMP_MASK_AT, TEMPORAL_AT, TEX_OFF_CHAR_AT, type PieceUniforms,
} from './uniforms.ts'

export const DEBUG_VIEW_CODES: Record<PieceDebugView, number> = {
  beauty: 0,
  role: 1,
  material: 2,
  atlas: 3,
  normal: 4,
  deform: 5,
}

export type PieceSettings = Pick<Pieces, 'smooth' | 'shaped' | 'debugView' | 'farCut' | 'gpuIndirectEnabled'>

// One reusable pass snapshot per renderer. Record uses the pipelines selected at prepare time,
// even when a different set finishes warming between passes.
export interface PieceFrame {
  visiblePieces: Held[]
  visibleFaces: Faces[]
  visibleOffsets: number[]
  visibleBinds: GPUBindGroup[]
  visibleOpaqueGlass: boolean[]
  visibleCount: number
  pipes: Pipes | undefined
  indirectPipes: Pipes | undefined
  alpha: boolean
  writeVelocity: boolean
  tubes: GPUBuffer
  panes: GPUTextureView | null
  mirrors: boolean
  glass: boolean
  indirectPrepared: boolean
  indirectDispatched: boolean
  indirectCandidateCount: number
  indirectSolidFaces: number
  indirectGlassFaces: number
  indirectSolidBg: GPUBindGroup | null
  indirectGlassBg: GPUBindGroup | null
  telemetry: PiecesStats
}

export function createPieceVisibility(
  format: GPUTextureFormat, march: Marcher, settings: PieceSettings, meshes: PieceMeshes,
  uniforms: PieceUniforms, pipelines: PiecePipelines, indirectCuller: PieceIndirectCuller,
) {
  const { liveList, facesOf, releaseBent } = meshes
  const { megaSlab } = meshes.storage
  const { ensureUniformCap, uniformStride, uniformFloats, pieceCrashFor } = uniforms
  const { warmReflection, ensureVelocity, warm } = pipelines
  let uniformRingCursor = 0
  // Pre-allocated parallel arrays for visible pieces (zero per-frame `{ piece, faces }` allocations).
  const visiblePieces: Held[] = []
  const visibleFaces: Faces[] = []
  const visibleOffsets: number[] = []
  const visibleBinds: GPUBindGroup[] = []
  const visibleOpaqueGlass: boolean[] = []
  // Pre-allocated 6-plane frustum buffer + anchor-relative camera wrapper (shared math with `createIndirectCuller`).
  const frustumPlanes = new Float32Array(new ArrayBuffer(24 * 4))
  const curVpScratch = new Float32Array(16)
  const prevVpScratch = new Float32Array(16)
  const cullEye: [number, number, number] = [0, 0, 0]
  const cullCam: GpuCamera = {
    eye: cullEye,
    forward: [0, 0, -1],
    right: [1, 0, 0],
    up: [0, 1, 0],
    tanHalf: 1,
  }
  const telemetry: PiecesStats = {
    total: 0,
    visible: 0,
    culled: 0,
    faces: 0,
    glassPieces: 0,
    lastPrepareMs: 0,
    indirectCandidates: 0,
    indirectDraws: 0,
    directDraws: 0,
    hizActive: false,
    megaSlabFaces: 0,
    megaSlabCap: megaSlab.cap,
  }
  const frame: PieceFrame = {
    visiblePieces, visibleFaces, visibleOffsets, visibleBinds, visibleOpaqueGlass, visibleCount: 0,
    pipes: undefined, indirectPipes: undefined, alpha: false, writeVelocity: false,
    tubes: march.tubeLights.buffer, panes: null, mirrors: true, glass: false,
    indirectPrepared: false, indirectDispatched: false, indirectCandidateCount: 0,
    indirectSolidFaces: 0, indirectGlassFaces: 0, indirectSolidBg: null, indirectGlassBg: null,
    telemetry,
  }

  const prevCamEye: [number, number, number] = [0, 0, 0]
  const prevCamWrap = { eye: prevCamEye, forward: [0, 0, -1] as readonly [number, number, number], right: [1, 0, 0] as readonly [number, number, number], up: [0, 1, 0] as readonly [number, number, number], tanHalf: 1 }
  /** Exact 6-plane sphere + tight world AABB frustum test matching `gpu-particles.ts` `testFrustumSphereAabb`. */
  const testFrustum6 = (
    cx: number, cy: number, cz: number, rad: number,
    minX: number, minY: number, minZ: number,
    maxX: number, maxY: number, maxZ: number,
  ): boolean => {
    for (let p = 0; p < 24; p += 4) {
      const nx = frustumPlanes[p], ny = frustumPlanes[p + 1], nz = frustumPlanes[p + 2], d = frustumPlanes[p + 3]
      if (nx * cx + ny * cy + nz * cz + d < -rad) return false
      const px = nx >= 0 ? maxX : minX
      const py = ny >= 0 ? maxY : minY
      const pz = nz >= 0 ? maxZ : minZ
      if (nx * px + ny * py + nz * pz + d < 0) return false
    }
    return true
  }

  const prepare: Pieces['prepare'] = (to, view, sun, mirrors = true, encoder, temporal, advanceHistory = true, ring) => {
    const t0 = performance.now()
    frame.tubes = ring?.tubeLights ?? march.tubeLights.buffer
    const ringBase = ring?.append ? uniformRingCursor : 0
    frame.indirectPrepared = false
    frame.indirectDispatched = false
    frame.indirectCandidateCount = 0
    frame.indirectSolidFaces = 0
    frame.indirectGlassFaces = 0
    if (advanceHistory) meshes.advance(t0)
    const { drawnFrame } = meshes
    uniforms.sweep(drawnFrame)
    const { colour, velocity, alphaPipes, indirectColour, indirectVelocity } = pipelines
    const { smooth, shaped, debugView, farCut, gpuIndirectEnabled } = settings
    const n = liveList.length
    frame.alpha = format !== 'rgba16float' && to.format === 'rgba16float'
    frame.writeVelocity = Boolean(temporal?.writeVelocity)
    frame.pipes = frame.alpha ? alphaPipes : frame.writeVelocity ? velocity : colour
    frame.indirectPipes = frame.writeVelocity ? indirectVelocity : indirectColour
    if (!n || !frame.pipes) {
      frame.visibleCount = 0
      frame.glass = false
      if (visiblePieces.length) { visiblePieces.length = 0; visibleFaces.length = 0; visibleOffsets.length = 0; visibleBinds.length = 0 }
      telemetry.total = n; telemetry.visible = 0; telemetry.culled = 0
      telemetry.faces = 0; telemetry.glassPieces = 0
      telemetry.indirectCandidates = 0; telemetry.indirectDraws = 0; telemetry.directDraws = 0
      telemetry.hizActive = false; telemetry.megaSlabFaces = megaSlab.used; telemetry.megaSlabCap = megaSlab.cap
      telemetry.lastPrepareMs = performance.now() - t0
      if (n) {
        if (frame.alpha) void warmReflection()
        else if (frame.writeVelocity) ensureVelocity()
        else void warm()
      }
      return false
    }
    frame.visibleCount = 0
    frame.glass = false
    const useGpuIndirect = Boolean(
      gpuIndirectEnabled && encoder && !frame.alpha && advanceHistory && !ring?.append
      && indirectCuller.ready && frame.indirectPipes,
    )
    const jx = temporal?.ndcJitter[0] ?? 0
    const jy = temporal?.ndcJitter[1] ?? 0
    const aspect = to.size[0] / to.size[1]
    const ex = view.eye[0], ey = view.eye[1], ez = view.eye[2]
    const anchorX = Math.floor(ex / 64) * 64, anchorY = Math.floor(ey / 64) * 64, anchorZ = Math.floor(ez / 64) * 64
    const rx = view.right[0], ry = view.right[1], rz = view.right[2]
    const ux = view.up[0], uy = view.up[1], uz = view.up[2]
    const fx = view.forward[0], fy = view.forward[1], fz = view.forward[2]

    const prevView = temporal?.prevView ?? null
    const hasPrevCam = prevView !== null
    let prevVP: Float32Array | null = null
    if (hasPrevCam) {
      prevCamEye[0] = prevView.eye[0] - anchorX
      prevCamEye[1] = prevView.eye[1] - anchorY
      prevCamEye[2] = prevView.eye[2] - anchorZ
      prevCamWrap.forward = prevView.forward
      prevCamWrap.right = prevView.right
      prevCamWrap.up = prevView.up
      prevCamWrap.tanHalf = prevView.tanHalf
      prevVP = writeLitViewProj(prevVpScratch, prevCamWrap.eye, prevCamWrap, temporal!.prevAspect, NEAR, FAR)
    }

    // Extract 6 inward-pointing frustum planes in anchor-relative space (zero GC).
    cullEye[0] = ex - anchorX; cullEye[1] = ey - anchorY; cullEye[2] = ez - anchorZ
    cullCam.forward = view.forward; cullCam.right = view.right; cullCam.up = view.up; cullCam.tanHalf = view.tanHalf
    writeFrustumPlanesFromCamera(frustumPlanes, 0, cullCam, aspect, NEAR, FAR)
    const eye0 = cullEye[0], eye1 = cullEye[1], eye2 = cullEye[2], tanHalf = view.tanHalf
    const sun0 = sun[0], sun1 = sun[1], sun2 = sun[2]
    const smoothF = smooth ? (shaped ? 2 : 1) : 0, mirrorsF = mirrors ? 1 : 0
    const debugCode = DEBUG_VIEW_CODES[debugView] ?? 0

    if (useGpuIndirect) {
      indirectCuller.ensureCapacity(n, 0, 0)
      const ff = indirectCuller.frameF32
      const fu = indirectCuller.frameU32
      ff[0] = eye0; ff[1] = eye1; ff[2] = eye2; ff[3] = tanHalf
      ff[4] = rx; ff[5] = ry; ff[6] = rz; ff[7] = aspect
      ff[8] = ux; ff[9] = uy; ff[10] = uz; ff[11] = mirrorsF
      ff[12] = fx; ff[13] = fy; ff[14] = fz; ff[15] = hasPrevCam ? 1 : 0
      ff[16] = sun0; ff[17] = sun1; ff[18] = sun2; ff[19] = temporal?.textureScale ?? 1
      ff[20] = jx; ff[21] = jy; ff[22] = debugCode; ff[23] = 0 // hizEnabled set in dispatchCull
      fu[24] = 1; fu[25] = 1; fu[26] = 0; fu[27] = 0 // hizDims + candidateCount
      const curVP = writeLitViewProj(curVpScratch, cullEye, cullCam, aspect, NEAR, FAR)
      ff.set(curVP, 28)
      if (prevVP) ff.set(prevVP, 44)
      else ff.fill(0, 44, 60)
      ff.set(frustumPlanes, 60)
    }

    ensureUniformCap(ringBase + n)
    const { uniformF32, uniformI32, ownBind } = uniforms
    const f = uniformF32, i32 = uniformI32
    const rf = useGpuIndirect ? indirectCuller.pieceRecsF32() : uniformF32
    const ri = useGpuIndirect ? indirectCuller.pieceRecsI32() : uniformI32
    const ru = useGpuIndirect ? indirectCuller.pieceRecsU32() : null

    let activeTotal = 0
    let culled = 0
    let drawnFaces = 0
    let glassPieces = 0

    const sweepBent = DEVICE === 'phone'
    const phoneBentIdleMs = 1_500
    for (let idx = 0; idx < n; idx++) {
      const piece = liveList[idx]
      // A piece of no size or no faces is not drawn: a living thing's own cells while it wears a finer look (living.ts), or what is held out of sight.
      if (!piece.cell || !piece.count || piece.meshDrawn || piece.sbvDrawn) {
        if (sweepBent && piece.bent && t0 - piece.bent.usedAt >= phoneBentIdleMs) releaseBent(piece)
        continue
      }
      if (farCut !== Infinity) {
        const fdx = piece.pos[0] - ex, fdy = piece.pos[1] - ey, fdz = piece.pos[2] - ez
        if (fdx * fdx + fdy * fdy + fdz * fdz > farCut * farCut) {
          if (sweepBent && piece.bent && t0 - piece.bent.usedAt >= phoneBentIdleMs) releaseBent(piece)
          culled++
          continue
        }
      }
      activeTotal++
      const [x, y, z, w] = piece.rot, b = piece.born, cell = piece.cell
      const m00 = 1 - 2 * (y * y + z * z), m10 = 2 * (x * y + z * w), m20 = 2 * (x * z - y * w)
      const m01 = 2 * (x * y - z * w), m11 = 1 - 2 * (x * x + z * z), m21 = 2 * (y * z + x * w)
      const m02 = 2 * (x * z + y * w), m12 = 2 * (y * z - x * w), m22 = 1 - 2 * (x * x + y * y)
      // Anchor-relative bounding sphere + tight rotated-OBB AABB bounds.
      const midX = b.size[0] * 0.5, midY = b.size[1] * 0.5, midZ = b.size[2] * 0.5
      const deformPad = piece.deform?.impactCount ? 2.0 : 0.0
      const hx = midX * cell + deformPad, hy = midY * cell + deformPad, hz = midZ * cell + deformPad
      const ox = (midX - b.com[0]) * cell, oy = (midY - b.com[1]) * cell, oz = (midZ - b.com[2]) * cell
      const cx = piece.pos[0] + m00 * ox + m01 * oy + m02 * oz - anchorX
      const cy = piece.pos[1] + m10 * ox + m11 * oy + m12 * oz - anchorY
      const cz = piece.pos[2] + m20 * ox + m21 * oy + m22 * oz - anchorZ
      const exA = Math.abs(m00) * hx + Math.abs(m01) * hy + Math.abs(m02) * hz
      const eyA = Math.abs(m10) * hx + Math.abs(m11) * hy + Math.abs(m12) * hz
      const ezA = Math.abs(m20) * hx + Math.abs(m21) * hy + Math.abs(m22) * hz
      const minX = cx - exA, minY = cy - eyA, minZ = cz - ezA
      const maxX = cx + exA, maxY = cy + eyA, maxZ = cz + ezA
      const rad = Math.hypot(hx, hy, hz)

      if (!testFrustum6(cx, cy, cz, rad, minX, minY, minZ, maxX, maxY, maxZ)) {
        if (sweepBent && piece.bent && t0 - piece.bent.usedAt >= phoneBentIdleMs) releaseBent(piece)
        culled++
        continue
      }
      // Render-scale-independent angular size cull (#957): skip non-emissive pieces whose entire bounding sphere
      // projects to < 0.4% of viewport height (~2.9 px at 720p), or heavy fine-voxel pieces (< 1.2%, ~8.6 px at 720p).
      const depthAlong = (cx - eye0) * fx + (cy - eye1) * fy + (cz - eye2) * fz
      if (depthAlong > rad && !piece.ghost && !piece.hasLamp && !(piece.lamps && piece.lamps.length > 0)) {
        const ang = rad / (depthAlong * tanHalf)
        if (ang < 0.004 || (cell < 0.9 && piece.count > 2000 && ang < 0.012)) {
          if (sweepBent && piece.bent && t0 - piece.bent.usedAt >= phoneBentIdleMs) releaseBent(piece)
          culled++
          continue
        }
      }

      const crash = piece.deform?.impactCount ? pieceCrashFor(piece.deform, !piece.hero, drawnFrame) : null
      const faces = facesOf(piece, advanceHistory, t0)
      const inMegaSlab = (faces === piece ? piece.held.slab : faces.slab) === megaSlab

      // GPU-driven indirect path (#1495): mega-slab standard pieces batch into `PieceRec` and are Hi-Z occluded +
      // expanded on GPU into 1 `drawIndirect` call (capped at 65,535 pieces to stay within WebGPU's 1D workgroup limit).
      if (useGpuIndirect && ru && inMegaSlab && !crash && !piece.ghost && faces.count > 0 && frame.indirectCandidateCount < 65_535) {
        const distSq = (cx - eye0) * (cx - eye0) + (cy - eye1) * (cy - eye1) + (cz - eye2) * (cz - eye2)
        const opaqueCut = 260 + rad
        const opaqueGlass = mirrors && faces.glass > 0 && cell >= 1 && distSq > opaqueCut * opaqueCut
        const solidCnt = opaqueGlass ? faces.count : faces.count - faces.glass
        const glassCnt = opaqueGlass ? 0 : faces.glass
        if (glassCnt > 0) { frame.glass = true; glassPieces++ }
        frame.indirectSolidFaces += solidCnt
        frame.indirectGlassFaces += glassCnt
        drawnFaces += faces.count

        const o = frame.indirectCandidateCount * PIECE_REC_WORDS
        const lamps = piece.lamps
        rf[o + PREC_POS_CELL] = piece.pos[0] - anchorX
        rf[o + PREC_POS_CELL + 1] = piece.pos[1] - anchorY
        rf[o + PREC_POS_CELL + 2] = piece.pos[2] - anchorZ
        rf[o + PREC_POS_CELL + 3] = cell
        rf[o + PREC_COM_BRAKE] = b.com[0]; rf[o + PREC_COM_BRAKE + 1] = b.com[1]; rf[o + PREC_COM_BRAKE + 2] = b.com[2]
        rf[o + PREC_COM_BRAKE + 3] = lamps ? lamps[0] : 0
        rf[o + PREC_C0_REV] = m00; rf[o + PREC_C0_REV + 1] = m10; rf[o + PREC_C0_REV + 2] = m20
        rf[o + PREC_C0_REV + 3] = lamps ? lamps[1] : 0
        rf[o + PREC_C1_HEAD] = m01; rf[o + PREC_C1_HEAD + 1] = m11; rf[o + PREC_C1_HEAD + 2] = m21
        rf[o + PREC_C1_HEAD + 3] = lamps ? lamps[2] : 0
        rf[o + PREC_C2_AXIS] = m02; rf[o + PREC_C2_AXIS + 1] = m12; rf[o + PREC_C2_AXIS + 2] = m22
        rf[o + PREC_C2_AXIS + 3] = lamps ? lamps[3] : 0
        ri[o + PREC_CELLS_GHOST] = b.low[0]; ri[o + PREC_CELLS_GHOST + 1] = b.low[1]; ri[o + PREC_CELLS_GHOST + 2] = b.low[2]
        ri[o + PREC_CELLS_GHOST + 3] = debugCode << 1
        rf[o + PREC_MID_FRONT] = midX; rf[o + PREC_MID_FRONT + 1] = midY; rf[o + PREC_MID_FRONT + 2] = midZ
        rf[o + PREC_MID_FRONT + 3] = (piece.deform?.front ?? 0) >= 2 ? 1 : 0
        const gc = piece.deform?.glassCrack
        const maxGlassCrack = gc ? Math.max(gc[0], gc[1], gc[2], gc[3]) : 0
        rf[o + PREC_SMOOTH_DETAIL] = piece.born.smooth ? smoothF || -1 : 0
        rf[o + PREC_SMOOTH_DETAIL + 1] = piece.detail ?? 0
        rf[o + PREC_SMOOTH_DETAIL + 2] = piece.deform?.health ?? 1
        rf[o + PREC_SMOOTH_DETAIL + 3] = maxGlassCrack
        const lm = piece.lampMask
        if (lm) { rf[o + PREC_LAMP_MASK] = lm[0]; rf[o + PREC_LAMP_MASK + 1] = lm[1]; rf[o + PREC_LAMP_MASK + 2] = lm[2]; rf[o + PREC_LAMP_MASK + 3] = lm[3] }
        else { rf[o + PREC_LAMP_MASK] = 1; rf[o + PREC_LAMP_MASK + 1] = 1; rf[o + PREC_LAMP_MASK + 2] = 1; rf[o + PREC_LAMP_MASK + 3] = 1 }
        const toOff = piece.texOffset
        if (toOff) { rf[o + PREC_TEX_OFF_CHAR] = toOff[0]; rf[o + PREC_TEX_OFF_CHAR + 1] = toOff[1]; rf[o + PREC_TEX_OFF_CHAR + 2] = toOff[2] }
        else { rf[o + PREC_TEX_OFF_CHAR] = 0; rf[o + PREC_TEX_OFF_CHAR + 1] = 0; rf[o + PREC_TEX_OFF_CHAR + 2] = 0 }
        rf[o + PREC_TEX_OFF_CHAR + 3] = piece.charred ?? 0
        const ds = piece.detailSpan
        if (ds) { rf[o + PREC_DETAIL_SPAN] = ds[0]; rf[o + PREC_DETAIL_SPAN + 1] = ds[1]; rf[o + PREC_DETAIL_SPAN + 2] = ds[2] }
        else { rf[o + PREC_DETAIL_SPAN] = 0; rf[o + PREC_DETAIL_SPAN + 1] = 0; rf[o + PREC_DETAIL_SPAN + 2] = 0 }
        rf[o + PREC_DETAIL_SPAN + 3] = piece.croppedDetail ? 1 : 0
        const cracks = piece.cracks
        for (let k = 0; k < 4; k++) {
          const c = cracks?.[k], strength = gc ? gc[k] : 0, co = o + PREC_CRACKS + k * 4
          if (c && strength > 0) { rf[co] = c[0]; rf[co + 1] = c[1]; rf[co + 2] = c[2]; rf[co + 3] = strength }
          else { rf[co] = 0; rf[co + 1] = 0; rf[co + 2] = 0; rf[co + 3] = 0 }
        }
        const pdx = piece.pos[0] - piece.prevPos[0], pdy = piece.pos[1] - piece.prevPos[1], pdz = piece.pos[2] - piece.prevPos[2]
        const objValid = piece.hasPrev && (pdx * pdx + pdy * pdy + pdz * pdz) <= 200 * 200
        const [pxq, pyq, pzq, pwq] = piece.prevRot
        const objMoved = objValid && (pdx !== 0 || pdy !== 0 || pdz !== 0 || x !== pxq || y !== pyq || z !== pzq || w !== pwq)
        rf[o + PREC_PREV_POS_HAS] = piece.prevPos[0] - anchorX
        rf[o + PREC_PREV_POS_HAS + 1] = piece.prevPos[1] - anchorY
        rf[o + PREC_PREV_POS_HAS + 2] = piece.prevPos[2] - anchorZ
        rf[o + PREC_PREV_POS_HAS + 3] = objValid ? (objMoved ? 2 : 1) : 0
        rf[o + PREC_PREV_C0] = 1 - 2 * (pyq * pyq + pzq * pzq); rf[o + PREC_PREV_C0 + 1] = 2 * (pxq * pyq + pzq * pwq); rf[o + PREC_PREV_C0 + 2] = 2 * (pxq * pzq - pyq * pwq); rf[o + PREC_PREV_C0 + 3] = 0
        rf[o + PREC_PREV_C1] = 2 * (pxq * pyq - pzq * pwq); rf[o + PREC_PREV_C1 + 1] = 1 - 2 * (pxq * pxq + pzq * pzq); rf[o + PREC_PREV_C1 + 2] = 2 * (pyq * pzq + pxq * pwq); rf[o + PREC_PREV_C1 + 3] = 0
        rf[o + PREC_PREV_C2] = 2 * (pxq * pzq + pyq * pwq); rf[o + PREC_PREV_C2 + 1] = 2 * (pyq * pzq - pxq * pwq); rf[o + PREC_PREV_C2 + 2] = 1 - 2 * (pxq * pxq + pyq * pyq); rf[o + PREC_PREV_C2 + 3] = 0
        rf[o + PREC_CENTER_RADIUS] = cx; rf[o + PREC_CENTER_RADIUS + 1] = cy; rf[o + PREC_CENTER_RADIUS + 2] = cz; rf[o + PREC_CENTER_RADIUS + 3] = rad
        rf[o + PREC_AABB_MIN] = minX; rf[o + PREC_AABB_MIN + 1] = minY; rf[o + PREC_AABB_MIN + 2] = minZ; rf[o + PREC_AABB_MIN + 3] = 0
        rf[o + PREC_AABB_MAX] = maxX; rf[o + PREC_AABB_MAX + 1] = maxY; rf[o + PREC_AABB_MAX + 2] = maxZ; rf[o + PREC_AABB_MAX + 3] = 0
        const skipAng = piece.hasLamp || (lamps !== undefined && lamps.length > 0)
        ru[o + PREC_FACE_SPAN] = faces.first >>> 0
        ru[o + PREC_FACE_SPAN + 1] = (faces.count - faces.glass) >>> 0
        ru[o + PREC_FACE_SPAN + 2] = faces.glass >>> 0
        ru[o + PREC_FACE_SPAN + 3] = (opaqueGlass ? PREC_FLAG_OPAQUE_GLASS : 0) | (skipAng ? PREC_FLAG_SKIP_ANG_CULL : 0)
        frame.indirectCandidateCount++
        continue
      }

      const base = frame.visibleCount * uniformFloats
      const lamps = piece.lamps
      f[base + 0] = eye0; f[base + 1] = eye1; f[base + 2] = eye2; f[base + 3] = tanHalf
      f[base + 4] = rx; f[base + 5] = ry; f[base + 6] = rz; f[base + 7] = aspect
      f[base + 8] = ux; f[base + 9] = uy; f[base + 10] = uz; f[base + 11] = midX
      f[base + 12] = fx; f[base + 13] = fy; f[base + 14] = fz; f[base + 15] = midY
      f[base + 16] = sun0; f[base + 17] = sun1; f[base + 18] = sun2; f[base + 19] = midZ
      f[base + 20] = piece.pos[0] - anchorX
      f[base + 21] = piece.pos[1] - anchorY
      f[base + 22] = piece.pos[2] - anchorZ
      f[base + 23] = cell
      i32[base + 24] = b.low[0]; i32[base + 25] = b.low[1]; i32[base + 26] = b.low[2]
      i32[base + 27] = (piece.ghost ? 1 : 0) | (debugCode << 1)
      f[base + 28] = b.com[0]; f[base + 29] = b.com[1]; f[base + 30] = b.com[2]
      f[base + 31] = lamps ? lamps[0] : 0
      // The turn as a matrix, a column at a time.
      f[base + 32] = m00; f[base + 33] = m10; f[base + 34] = m20; f[base + 35] = lamps ? lamps[1] : 0
      f[base + 36] = m01; f[base + 37] = m11; f[base + 38] = m21; f[base + 39] = lamps ? lamps[2] : 0
      f[base + 40] = m02; f[base + 41] = m12; f[base + 42] = m22; f[base + 43] = lamps ? lamps[3] : 0
      // (Smooth only once its smooth words have come: until then every face of it is as it was cut.)
      f[base + 44] = piece.born.smooth ? smoothF || -1 : 0
      f[base + 45] = mirrorsF
      f[base + 46] = (piece.deform?.front ?? 0) >= 2 ? 1 : 0
      f[base + 47] = piece.detail ?? 0
      const gc = piece.deform?.glassCrack
      const maxGlassCrack = gc ? Math.max(gc[0], gc[1], gc[2], gc[3]) : 0
      f[base + CRASH_INFO_AT] = crash?.texel ?? 1
      f[base + CRASH_INFO_AT + 1] = crash ? 1 : 0
      f[base + CRASH_INFO_AT + 2] = piece.deform?.health ?? 1
      f[base + CRASH_INFO_AT + 3] = maxGlassCrack
      const cracks = piece.cracks
      for (let k = 0; k < 4; k++) {
        const c = cracks?.[k], strength = gc ? gc[k] : 0, o = base + CRACKS_AT + k * 4
        if (c && strength > 0) { f[o] = c[0]; f[o + 1] = c[1]; f[o + 2] = c[2]; f[o + 3] = strength }
        else { f[o] = 0; f[o + 1] = 0; f[o + 2] = 0; f[o + 3] = 0 }
      }
      const lm = piece.lampMask, lo = base + LAMP_MASK_AT
      if (lm) { f[lo] = lm[0]; f[lo + 1] = lm[1]; f[lo + 2] = lm[2]; f[lo + 3] = lm[3] }
      else { f[lo] = 1; f[lo + 1] = 1; f[lo + 2] = 1; f[lo + 3] = 1 }
      const toOff = piece.texOffset, xo = base + TEX_OFF_CHAR_AT
      if (toOff) { f[xo] = toOff[0]; f[xo + 1] = toOff[1]; f[xo + 2] = toOff[2] }
      else { f[xo] = 0; f[xo + 1] = 0; f[xo + 2] = 0 }
      f[xo + 3] = piece.charred ?? 0
      const ds = piece.detailSpan, so = base + DETAIL_SPAN_AT
      if (ds) { f[so] = ds[0]; f[so + 1] = ds[1]; f[so + 2] = ds[2] }
      else { f[so] = 0; f[so + 1] = 0; f[so + 2] = 0 }
      f[so + 3] = piece.croppedDetail ? 1 : 0
      const tOff = base + TEMPORAL_AT
      const pdx = piece.pos[0] - piece.prevPos[0], pdy = piece.pos[1] - piece.prevPos[1], pdz = piece.pos[2] - piece.prevPos[2]
      const objValid = piece.hasPrev && (pdx * pdx + pdy * pdy + pdz * pdz) <= 200 * 200
      const [pxq, pyq, pzq, pwq] = piece.prevRot
      const objMoved = objValid && (pdx !== 0 || pdy !== 0 || pdz !== 0 || x !== pxq || y !== pyq || z !== pzq || w !== pwq)
      const pm00 = 1 - 2 * (pyq * pyq + pzq * pzq), pm10 = 2 * (pxq * pyq + pzq * pwq), pm20 = 2 * (pxq * pzq - pyq * pwq)
      const pm01 = 2 * (pxq * pyq - pzq * pwq), pm11 = 1 - 2 * (pxq * pxq + pzq * pzq), pm21 = 2 * (pyq * pzq + pxq * pwq)
      const pm02 = 2 * (pxq * pzq + pyq * pwq), pm12 = 2 * (pyq * pzq - pxq * pwq), pm22 = 1 - 2 * (pxq * pxq + pyq * pyq)
      f[tOff + 0] = piece.prevPos[0] - anchorX; f[tOff + 1] = piece.prevPos[1] - anchorY; f[tOff + 2] = piece.prevPos[2] - anchorZ; f[tOff + 3] = objValid ? (objMoved ? 2 : 1) : 0
      f[tOff + 4] = pm00; f[tOff + 5] = pm10; f[tOff + 6] = pm20; f[tOff + 7] = jx
      f[tOff + 8] = pm01; f[tOff + 9] = pm11; f[tOff + 10] = pm21; f[tOff + 11] = jy
      f[tOff + 12] = pm02; f[tOff + 13] = pm12; f[tOff + 14] = pm22; f[tOff + 15] = hasPrevCam ? 1 : 0
      if (prevVP) f.set(prevVP, tOff + 16)
      else f.fill(0, tOff + 16, tOff + 32)
      f[tOff + 32] = temporal?.textureScale ?? 1
      // Far coarse voxel pieces (near edge > 26 m, matching HERO_LOD1_DIST = 260, cell >= 1, non-ghost) draw glass
      // faces opaque in the single solid pass (#957) instead of 3 separate transparent glass passes, matching distant
      // hero cars' `opaqueGlass` rule while keeping smooth curved fine windows (#262) on the unculled glass pipeline.
      const distSq = (cx - eye0) * (cx - eye0) + (cy - eye1) * (cy - eye1) + (cz - eye2) * (cz - eye2)
      const opaqueCut = 260 + rad
      const opaqueGlass = mirrors && faces.glass > 0 && cell >= 1 && !piece.ghost && distSq > opaqueCut * opaqueCut
      if (faces.glass && !opaqueGlass) { frame.glass = true; glassPieces++ }
      drawnFaces += faces.count
      visiblePieces[frame.visibleCount] = piece
      visibleFaces[frame.visibleCount] = faces
      visibleOffsets[frame.visibleCount] = (ringBase + frame.visibleCount) * uniformStride
      visibleBinds[frame.visibleCount] = crash?.bind ?? ownBind
      visibleOpaqueGlass[frame.visibleCount] = opaqueGlass
      frame.visibleCount++
    }
    // On phones, cap live `piece.bent` GPU buffers to at most 4 by evicting the oldest non-current entries (#544).
    if (sweepBent && (drawnFrame & 15) === 0) {
      const PHONE_MAX_BENT = 4
      let bentCount = 0
      for (let idx = 0; idx < n; idx++) if (liveList[idx].bent) bentCount++
      while (bentCount > PHONE_MAX_BENT) {
        let victim: Held | null = null
        for (let idx = 0; idx < n; idx++) {
          const p = liveList[idx]
          if (!p.bent || p.bent.usedAt === t0) continue
          if (!victim || p.bent.usedAt < victim.bent!.usedAt) victim = p
        }
        if (!victim) break
        releaseBent(victim)
        bentCount--
      }
    }
    // Clear trailing slots so destroyed pieces and their `skin`/mesh buffers are never pinned across frames (#544).
    if (visiblePieces.length > frame.visibleCount) {
      visiblePieces.length = frame.visibleCount
      visibleFaces.length = frame.visibleCount
      visibleOffsets.length = frame.visibleCount
      visibleBinds.length = frame.visibleCount
      visibleOpaqueGlass.length = frame.visibleCount
    }


    uniforms.flush(ringBase, frame.visibleCount)
    uniformRingCursor = ringBase + frame.visibleCount

    if (useGpuIndirect && frame.indirectCandidateCount > 0) {
      indirectCuller.ensureCapacity(frame.indirectCandidateCount, frame.indirectSolidFaces, frame.indirectGlassFaces)
      indirectCuller.frameU32[27] = frame.indirectCandidateCount >>> 0
      frame.indirectPrepared = true
    }

    telemetry.total = activeTotal
    telemetry.visible = frame.visibleCount + frame.indirectCandidateCount
    telemetry.culled = culled
    telemetry.faces = drawnFaces
    telemetry.glassPieces = glassPieces
    telemetry.indirectCandidates = frame.indirectCandidateCount
    telemetry.indirectDraws = 0
    telemetry.directDraws = frame.visibleCount
    telemetry.hizActive = false
    telemetry.megaSlabFaces = megaSlab.used
    telemetry.megaSlabCap = megaSlab.cap
    telemetry.lastPrepareMs = performance.now() - t0

    if (advanceHistory) for (let idx = 0; idx < n; idx++) {
      const piece = liveList[idx]
      if (!piece.cell || !piece.count || piece.meshDrawn || piece.sbvDrawn) { piece.hasPrev = false; continue }
      piece.prevPos[0] = piece.pos[0]; piece.prevPos[1] = piece.pos[1]; piece.prevPos[2] = piece.pos[2]
      piece.prevRot[0] = piece.rot[0]; piece.prevRot[1] = piece.rot[1]; piece.prevRot[2] = piece.rot[2]; piece.prevRot[3] = piece.rot[3]
      piece.hasPrev = true
    }

    if (!frame.visibleCount && !frame.indirectCandidateCount) return false
    frame.panes = march.panes(to.allocSize ?? to.size)
    frame.mirrors = mirrors
    return true
  }

  return { frame, prepare }
}
