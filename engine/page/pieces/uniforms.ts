import { DEVICE } from '../bay.ts'
import {
  buildCrashField, crashSettings, crashSettingsRevision, hideCrashGrid, showCrashGrid,
  type CrashGridShown, type DeformState,
} from '../crash-field.ts'
import type { createDetailAtlas } from './detail.ts'

/** A piece's own numbers (struct U): twelve rows of four, crashInfo, four window crack origins, lampMask, texOffChar, detailSpan, then previous frame + VP temporal state. */
const OWN = 192, CRASH_INFO_BYTES = 16, CRACKS_BYTES = 16 * 4, TEMPORAL_BYTES = 36 * 4
export const CRASH_INFO_AT = OWN / 4, CRACKS_AT = (OWN + CRASH_INFO_BYTES) / 4
export const LAMP_MASK_AT = CRACKS_AT + 16, TEX_OFF_CHAR_AT = LAMP_MASK_AT + 4, DETAIL_SPAN_AT = TEX_OFF_CHAR_AT + 4
export const TEMPORAL_AT = DETAIL_SPAN_AT + 4
export const UNIFORMS = OWN + CRASH_INFO_BYTES + CRACKS_BYTES + 48 + TEMPORAL_BYTES // 464 bytes (fits uniformStride=512)

export function createPieceUniforms(
  device: GPUDevice, own: GPUBindGroupLayout, looks: GPUBuffer,
  dummyCrashView: GPUTextureView, crashSampler: GPUSampler,
  atlas: ReturnType<typeof createDetailAtlas>, deferDestroy: (buf: GPUBuffer) => void,
) {
  const { detailView, detailSampler } = atlas
  const align = Math.max(256, device.limits?.minUniformBufferOffsetAlignment ?? 256)
  const uniformStride = Math.ceil(UNIFORMS / align) * align
  const uniformFloats = uniformStride >>> 2
  // Growable single dynamic-offset uniform slab shared by every piece.
  let uniformCap = 256
  let uniformBuf = device.createBuffer({ label: 'pieces uniforms', size: uniformCap * uniformStride, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
  const bindOwn = (crashView: GPUTextureView = dummyCrashView) => device.createBindGroup({
    layout: own,
    entries: [
      { binding: 0, resource: { buffer: uniformBuf, offset: 0, size: UNIFORMS } },
      { binding: 1, resource: { buffer: looks } },
      { binding: 2, resource: detailView() },
      { binding: 3, resource: detailSampler },
      { binding: 4, resource: crashView },
      { binding: 5, resource: crashSampler },
    ],
  })
  let ownBind = bindOwn()
  let ownBindGen = 0
  const rebind = () => {
    ownBind = bindOwn()
    ownBindGen++
  }
  let uniformStage = new ArrayBuffer(uniformCap * uniformStride)
  let uniformF32 = new Float32Array(uniformStage)
  let uniformI32 = new Int32Array(uniformStage)
  const ensureUniformCap = (needed: number) => {
    if (needed <= uniformCap) return
    let next = uniformCap
    while (next < needed) next *= 2
    const oldBuf = uniformBuf
    uniformCap = next
    uniformBuf = device.createBuffer({ label: 'pieces uniforms', size: uniformCap * uniformStride, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
    rebind()
    uniformStage = new ArrayBuffer(uniformCap * uniformStride)
    uniformF32 = new Float32Array(uniformStage)
    uniformI32 = new Int32Array(uniformStage)
    deferDestroy(oldBuf)
  }

  interface PieceCrashEntry {
    texture: GPUTexture | null
    view: GPUTextureView | null
    dims: readonly [number, number, number] | null
    revision: number
    repairEpoch: number
    settings: number
    texel: number
    seen: number
    built: number
    cpu: CrashGridShown | null
    bind: GPUBindGroup | null
    bindGen: number
  }
  /** Pace subsequent per-car crash-field rebuilds to at most once every 4 drawn frames (matching `hero-mesh.ts` `CRASH_FIELD_GAP`). */
  const PIECE_CRASH_GAP = 4
  const pieceCrashGrids = new Map<DeformState, PieceCrashEntry>()
  const pieceCrashFor = (state: DeformState | undefined, publishCpu: boolean, drawnFrame: number): PieceCrashEntry | null => {
    if (!state || !state.impactCount) return null
    let entry = pieceCrashGrids.get(state)
    const settingsRev = crashSettingsRevision()
    const repEpoch = state.repairEpoch ?? 0
    const needsRebuild = !entry || entry.settings !== settingsRev || entry.repairEpoch !== repEpoch
      || (entry.revision !== state.revision && drawnFrame - entry.built >= PIECE_CRASH_GAP)
    if (needsRebuild) {
      const built = buildCrashField(state, crashSettings().halfRes)
      let texture: GPUTexture | null = null
      let view: GPUTextureView | null = null
      let dims: readonly [number, number, number] | null = null
      let texel = 1
      let cpu: CrashGridShown | null = null
      if (built) {
        dims = [built.dims[0], built.dims[1], built.dims[2]]
        const canReuse = entry?.texture && entry.dims
          && entry.dims[0] === dims[0] && entry.dims[1] === dims[1] && entry.dims[2] === dims[2]
        if (canReuse) {
          texture = entry!.texture
          view = entry!.view
        } else {
          if (entry?.texture) {
            const oldTex = entry.texture
            const done = device.queue.onSubmittedWorkDone?.()
            if (done) void done.then(() => oldTex.destroy(), () => oldTex.destroy())
            else oldTex.destroy()
          }
          texture = device.createTexture({
            label: 'pieces-crash-field',
            size: [...built.dims],
            dimension: '3d',
            format: 'rgba16float',
            usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
          })
          view = texture.createView({ dimension: '3d' })
        }
        device.queue.writeTexture({ texture: texture! }, built.view, { bytesPerRow: built.dims[0] * 8, rowsPerImage: built.dims[1] }, built.dims)
        texel = built.texel
        // Hero pieces share `piece.deform` with `hero-mesh.ts`, which owns the rigged `showCrashGrid` entry (#1147).
        // Only non-hero voxel pieces publish or hide the CPU-visible grid so hero picking never loses its stage-2 rig.
        cpu = publishCpu ? showCrashGrid(state, built) : null
      } else if (entry?.texture && entry.repairEpoch === repEpoch) {
        texture = entry.texture
        view = entry.view
        dims = entry.dims
        texel = entry.texel
        cpu = entry.cpu
      } else {
        if (entry?.texture) {
          const oldTex = entry.texture
          const done = device.queue.onSubmittedWorkDone?.()
          if (done) void done.then(() => oldTex.destroy(), () => oldTex.destroy())
          else oldTex.destroy()
        }
        if (publishCpu) hideCrashGrid(state, entry?.cpu ?? null)
      }
      const reusedBind = entry?.view === view && entry?.bindGen === ownBindGen ? entry.bind : null
      entry = { texture, view, dims, revision: state.revision, repairEpoch: repEpoch, settings: settingsRev, texel, seen: drawnFrame, built: drawnFrame, cpu, bind: reusedBind, bindGen: ownBindGen }
      pieceCrashGrids.set(state, entry)
    }
    if (!entry) return null
    entry.seen = drawnFrame
    // A grid the core refused leaves the piece in its rest pose (legacy 6-dent fallback retired in #1147).
    if (!entry.view) return null
    if (!entry.bind || entry.bindGen !== ownBindGen) {
      entry.bind = bindOwn(entry.view)
      entry.bindGen = ownBindGen
    }
    return entry
  }

  const sweep = (drawnFrame: number) => {
    const crashSweepMask = DEVICE === 'phone' ? 31 : 63
    const crashIdleFrames = DEVICE === 'phone' ? 120 : 600
    if ((drawnFrame & crashSweepMask) === 0 && pieceCrashGrids.size) {
      for (const [st, entry] of pieceCrashGrids) {
        if (drawnFrame - entry.seen < crashIdleFrames) continue
        if (entry.texture) {
          const oldTex = entry.texture
          const done = device.queue.onSubmittedWorkDone?.()
          if (done) void done.then(() => oldTex.destroy(), () => oldTex.destroy())
          else oldTex.destroy()
        }
        hideCrashGrid(st, entry.cpu)
        pieceCrashGrids.delete(st)
      }
    }
  }

  return {
    uniformStride, uniformFloats, ensureUniformCap, pieceCrashFor, sweep,
    get uniformF32() { return uniformF32 },
    get uniformI32() { return uniformI32 },
    get ownBind() { return ownBind },
    get generation() { return ownBindGen },
    detail(key: string, image: ImageBitmap, replace = false) {
      return atlas.detail(key, image, replace, rebind)
    },
    flush(ringBase: number, visibleCount: number) {
      if (visibleCount > 0) {
        device.queue.writeBuffer(uniformBuf, ringBase * uniformStride, uniformStage, 0, visibleCount * uniformStride)
      }
    },
    clearCrashGrids() {
      for (const [, entry] of pieceCrashGrids) {
        try { entry.texture?.destroy() } catch { /* ignore */ }
      }
      pieceCrashGrids.clear()
    },
    destroy() {
      try { uniformBuf.destroy() } catch { /* ignore */ }
    },
  }
}

export type PieceUniforms = ReturnType<typeof createPieceUniforms>
