// Moving bodies (#140, #146) sit outside the marched world. The core merges their exposed faces into rows.
// We upload the rows once, then update transforms and draw against the world's depth and sun maps.
// Nearby pieces also cast dynamic shadows. Glass faces come last in each mesh so we can draw their depth,
// tint and reflection after opaque geometry. With mirrors off, the tint still lets the driver see through
// the windows (#74, #163). Fine meshes can carry a smooth normal and occlusion per corner (#38).
// A vehicle's crash field bends its faces, scuffs paint and cracks glass (#37, #1147). Only rows near
// dents and torn openings need to split into individual cells for the bent surfaces to meet.
import { materials, palette, type Marcher } from './march.ts'
import { createPieceIndirectCuller, PIECE_FRAME_BYTES } from './pieces-indirect.ts'
import { createDetailAtlas } from './pieces/detail.ts'
import { createPieceDraw } from './pieces/draw.ts'
import { emitPieceLights } from './pieces/lights.ts'
import { createPieceMeshes } from './pieces/meshes.ts'
import { createPiecePipelines, type Pipes } from './pieces/pipelines.ts'
import { createPieceShadows } from './pieces/shadows.ts'
import type { PieceDebugView, Pieces } from './pieces/types.ts'
import { createPieceUniforms, UNIFORMS } from './pieces/uniforms.ts'
import { createPieceVisibility, DEBUG_VIEW_CODES, type PieceSettings } from './pieces/visibility.ts'

export { sortFaces, type SortFacesScratch, type SortedFaces } from './sort-faces.ts'
export { detailImage } from './pieces/detail.ts'
export { BENT_GAP, bentMeshStale } from './pieces/meshes.ts'
export { PIECE_INDIRECT_WGSL } from './pieces/shader.ts'
export type { Piece, PieceDebugView, Pieces, PiecesStats } from './pieces/types.ts'

export async function pieces(device: GPUDevice, format: GPUTextureFormat, march: Marcher, options?: { defer?: boolean; warmVelocity?: boolean; warmReflection?: boolean }): Promise<Pieces> {
  const looks = march.looks
  // One layout for the solid faces and the glass, with dynamic uniform offsets so all visible pieces share one
  // uniform buffer and one bind group updated via a single `queue.writeBuffer` per frame.
  const both = GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT
  const own = device.createBindGroupLayout({
    entries: [
      { binding: 0, visibility: both, buffer: { type: 'uniform', hasDynamicOffset: true, minBindingSize: UNIFORMS } },
      { binding: 1, visibility: both, buffer: {} },
      { binding: 2, visibility: GPUShaderStage.FRAGMENT, texture: { viewDimension: '2d-array' } },
      { binding: 3, visibility: GPUShaderStage.FRAGMENT, sampler: {} },
      { binding: 4, visibility: GPUShaderStage.VERTEX, texture: { sampleType: 'float', viewDimension: '3d' } },
      { binding: 5, visibility: GPUShaderStage.VERTEX, sampler: { type: 'filtering' } },
    ],
  })
  const dummyCrashTex = device.createTexture({ label: 'pieces-dummy-crash', size: [1, 1, 1], dimension: '3d', format: 'rgba16float', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST })
  device.queue.writeTexture({ texture: dummyCrashTex }, new Uint16Array(4), { bytesPerRow: 8, rowsPerImage: 1 }, [1, 1, 1])
  const dummyCrashView = dummyCrashTex.createView({ dimension: '3d' })
  const crashSampler = device.createSampler({ magFilter: 'linear', minFilter: 'linear', addressModeU: 'clamp-to-edge', addressModeV: 'clamp-to-edge', addressModeW: 'clamp-to-edge' })
  const atlas = createDetailAtlas(device)
  const { detailView, detailSampler } = atlas
  const shared = device.createBindGroupLayout({ entries: [{ binding: 0, visibility: both, buffer: {} }, { binding: 1, visibility: both, texture: { sampleType: 'unfilterable-float', viewDimension: '2d-array' } }, { binding: 2, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'unfilterable-float' } }, { binding: 3, visibility: GPUShaderStage.FRAGMENT, buffer: {} }, { binding: 4, visibility: GPUShaderStage.FRAGMENT, buffer: {} }, { binding: 5, visibility: GPUShaderStage.FRAGMENT, buffer: {} }] })
  const layout = device.createPipelineLayout({ bindGroupLayouts: [own, shared] })
  // Storage-buffer material table (`palette[256]` + `material[16]`, 4,608 B) and GPU-driven indirect layout (#1495).
  const PIECE_MATERIALS_BYTES = 256 * 16 + 16 * 32
  const pieceMaterialsBuf = device.createBuffer({
    label: 'pieces-material-table',
    size: PIECE_MATERIALS_BYTES,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
  })
  {
    const pal = palette()
    const mats = materials()
    device.queue.writeBuffer(pieceMaterialsBuf, 0, pal, 0, pal.length)
    device.queue.writeBuffer(pieceMaterialsBuf, 256 * 16, mats, 0, mats.length)
  }
  const indirectOwn = device.createBindGroupLayout({
    label: 'pieces-indirect-own-bgl',
    entries: [
      { binding: 0, visibility: both, buffer: { type: 'uniform', minBindingSize: PIECE_FRAME_BYTES } },
      { binding: 1, visibility: both, buffer: { type: 'read-only-storage' } },
      { binding: 2, visibility: GPUShaderStage.FRAGMENT, texture: { viewDimension: '2d-array' } },
      { binding: 3, visibility: GPUShaderStage.FRAGMENT, sampler: {} },
      { binding: 4, visibility: both, buffer: { type: 'read-only-storage' } },
      { binding: 5, visibility: GPUShaderStage.VERTEX, buffer: { type: 'read-only-storage' } },
      { binding: 6, visibility: GPUShaderStage.VERTEX, buffer: { type: 'read-only-storage' } },
    ],
  })
  const indirectLayout = device.createPipelineLayout({ label: 'pieces-indirect-layout', bindGroupLayouts: [indirectOwn, shared] })
  const indirectCuller = createPieceIndirectCuller(device)
  const pipelines = createPiecePipelines(device, format, own, shared, layout, indirectLayout, indirectCuller, options)
  const { warm, warmReflection, ensureVelocity } = pipelines
  if (!options?.defer) await warm()

  const deferDestroy = (buf: GPUBuffer) => {
    const done = device.queue.onSubmittedWorkDone?.()
    if (done) void done.then(() => buf.destroy(), () => buf.destroy())
    else buf.destroy()
  }

  const uniforms = createPieceUniforms(device, own, looks, dummyCrashView, crashSampler, atlas, deferDestroy)
  const meshes = createPieceMeshes(device, deferDestroy)
  const { liveList, facesOf, storage } = meshes
  const { megaSlab } = storage
  const settings: PieceSettings = {
    smooth: true, shaped: true, debugView: 'beauty', farCut: Infinity, gpuIndirectEnabled: true,
  }
  const { frame, prepare } = createPieceVisibility(format, march, settings, meshes, uniforms, pipelines, indirectCuller)
  const { telemetry } = frame
  const draw = createPieceDraw(device, march, shared, frame, pipelines, indirectCuller)
  const shadows = createPieceShadows(liveList, facesOf)
  let destroyed = false

  const bindIndirect = (label: string, dv: GPUTextureView, faces: GPUBuffer) => device.createBindGroup({
    label,
    layout: indirectOwn,
    entries: [
      { binding: 0, resource: { buffer: indirectCuller.frameBuffer, offset: 0, size: PIECE_FRAME_BYTES } },
      { binding: 1, resource: { buffer: pieceMaterialsBuf } },
      { binding: 2, resource: dv },
      { binding: 3, resource: detailSampler },
      { binding: 4, resource: { buffer: indirectCuller.pieceRecsBuffer } },
      { binding: 5, resource: { buffer: megaSlab.buffer } },
      { binding: 6, resource: { buffer: faces } },
    ],
  })
  let indirectBgVersion = -1
  let indirectBgDetailGen = -1
  let indirectBgSlabVersion = -1
  const ensureIndirectBinds = () => {
    if (
      frame.indirectSolidBg && frame.indirectGlassBg
      && indirectBgVersion === indirectCuller.bufferVersion
      && indirectBgDetailGen === uniforms.generation
      && indirectBgSlabVersion === storage.version
    ) return
    indirectBgVersion = indirectCuller.bufferVersion
    indirectBgDetailGen = uniforms.generation
    indirectBgSlabVersion = storage.version
    const dv = detailView()
    frame.indirectSolidBg = bindIndirect('pieces-indirect-solid-bg', dv, indirectCuller.visibleSolidFacesBuffer)
    frame.indirectGlassBg = bindIndirect('pieces-indirect-glass-bg', dv, indirectCuller.visibleGlassFacesBuffer)
  }

  const self: Pieces = {
    detail: uniforms.detail,
    add: meshes.add,
    refit: meshes.refit,
    prepare,
    ...draw.passes,
    ...shadows,
    emitLights(sink) { emitPieceLights(liveList, sink) },
    get smooth() { return settings.smooth },
    set smooth(on: boolean) { settings.smooth = on },
    get shaped() { return settings.shaped },
    set shaped(on: boolean) { settings.shaped = on },
    get debugView() { return settings.debugView },
    set debugView(mode: PieceDebugView) { settings.debugView = mode in DEBUG_VIEW_CODES ? mode : 'beauty' },
    get farCut() { return settings.farCut },
    set farCut(cells: number) { settings.farCut = cells > 0 ? cells : Infinity },
    get gpuIndirectEnabled() { return settings.gpuIndirectEnabled },
    set gpuIndirectEnabled(on: boolean) { settings.gpuIndirectEnabled = Boolean(on) },
    list() { return liveList },
    get count() { return liveList.length },
    get faces() { let n = 0; for (let i = 0; i < liveList.length; i++) n += facesOf(liveList[i], false).count; return n },
    stats() { return telemetry },
    warm, warmReflection,
    ensureVelocity: options?.warmVelocity === false ? ensureVelocity : undefined,
    warmDraw(encoder, ctx) {
      const { colour, velocity, indirectColour, indirectVelocity } = pipelines
      if (destroyed || (!velocity && !colour && !indirectVelocity && !indirectColour)) return false
      const dummyVbo = device.createBuffer({ label: 'warmup-pieces-vbo', size: 24, usage: GPUBufferUsage.VERTEX })
      const dummyPanes = device.createTexture({ label: 'warmup-pieces-panes', size: [1, 1], format: 'rgba16float', usage: GPUTextureUsage.TEXTURE_BINDING })
      ctx.deferDestroy(dummyVbo)
      ctx.deferDestroy(dummyPanes)
      const sharedBg = device.createBindGroup({
        layout: shared,
        entries: [
          { binding: 0, resource: { buffer: march.globals } },
          { binding: 1, resource: march.sun.all },
          { binding: 2, resource: dummyPanes.createView() },
          { binding: 3, resource: { buffer: march.localLights.buffer } },
          { binding: 4, resource: { buffer: march.tubeLights.buffer } },
          { binding: 5, resource: { buffer: march.knobs.buffer } },
        ],
      })
      const runSet = (label: string, pipes: Pipes, colorAttachments: GPURenderPassColorAttachment[], indirect?: GPUBindGroup) => {
        const pass = encoder.beginRenderPass({
          label,
          colorAttachments,
          depthStencilAttachment: { view: ctx.depthView, depthLoadOp: 'load', depthStoreOp: 'store' },
        })
        if (indirect) pass.setBindGroup(0, indirect)
        else pass.setBindGroup(0, uniforms.ownBind, [0])
        pass.setBindGroup(1, sharedBg)
        if (!indirect) pass.setVertexBuffer(0, dummyVbo)
        for (let i = 0; i < pipes.length; i++) {
          pass.setPipeline(pipes[i])
          pass.draw(4, 1)
        }
        pass.end()
      }
      if (velocity) {
        runSet('warmup-pieces-vel', velocity, [
          { view: ctx.colorView, loadOp: 'load', storeOp: 'store' },
          { view: ctx.velocityView, loadOp: 'load', storeOp: 'store' },
        ])
      }
      if (colour) {
        runSet('warmup-pieces-col', colour, [{ view: ctx.colorView, loadOp: 'load', storeOp: 'store' }])
      }
      if (indirectVelocity || indirectColour) {
        const indBg = bindIndirect('warmup-pieces-indirect-bg', detailView(), indirectCuller.visibleSolidFacesBuffer)
        if (indirectVelocity) {
          runSet('warmup-pieces-indirect-vel', indirectVelocity, [
            { view: ctx.colorView, loadOp: 'load', storeOp: 'store' },
            { view: ctx.velocityView, loadOp: 'load', storeOp: 'store' },
          ], indBg)
        }
        if (indirectColour) {
          runSet('warmup-pieces-indirect-col', indirectColour, [{ view: ctx.colorView, loadOp: 'load', storeOp: 'store' }], indBg)
        }
      }
      return true
    },
    dispatchCull(encoder, hiz = null) {
      if (!frame.indirectPrepared || frame.indirectCandidateCount <= 0) return false
      const ff = indirectCuller.frameF32
      const fu = indirectCuller.frameU32
      if (hiz) {
        ff[23] = 1
        fu[24] = hiz.width >>> 0
        fu[25] = hiz.height >>> 0
        fu[26] = hiz.maxMip >>> 0
      } else {
        ff[23] = 0
        fu[24] = 1; fu[25] = 1; fu[26] = 0
      }
      fu[27] = frame.indirectCandidateCount >>> 0
      indirectCuller.upload(frame.indirectCandidateCount)
      const ran = indirectCuller.dispatch(encoder, frame.indirectCandidateCount, frame.indirectGlassFaces > 0, hiz)
      frame.indirectDispatched = ran
      telemetry.hizActive = Boolean(ran && hiz)
      if (ran) ensureIndirectBinds()
      return ran
    },
    get hasGlass() { return frame.glass },
    draw(encoder, to, view, sun, timing, mirrors = true, sharedPass) {
      const ready = self.prepare(to, view, sun, mirrors, sharedPass ? undefined : encoder)
      if (!ready && !(timing && liveList.length)) return
      if (ready && !sharedPass && frame.indirectPrepared && !frame.indirectDispatched) {
        self.dispatchCull(encoder, null)
      }
      if (sharedPass && !timing) { if (ready) { self.record(sharedPass); self.recordGlass(sharedPass) } return }
      const pass = encoder.beginRenderPass({
        label: 'pieces',
        colorAttachments: [{ view: to.color, loadOp: 'load', storeOp: 'store' }],
        depthStencilAttachment: { view: to.depth, depthLoadOp: 'load', depthStoreOp: 'store' },
        ...(timing ? { timestampWrites: timing } : {}),
      })
      pass.setViewport(0, 0, to.size[0], to.size[1], 0, 1)
      pass.setScissorRect(0, 0, to.size[0], to.size[1])
      if (ready) { self.record(pass); self.recordGlass(pass) }
      pass.end()
    },
    destroy() {
      destroyed = true
      meshes.destroy()
      uniforms.clearCrashGrids()
      storage.destroy()
      indirectCuller.destroy()
      try { pieceMaterialsBuf.destroy() } catch { /* ignore */ }
      uniforms.destroy()
      try { dummyCrashTex.destroy() } catch { /* ignore */ }
      atlas.destroy()
      draw.clear()
      frame.indirectSolidBg = null
      frame.indirectGlassBg = null
      frame.visibleCount = 0
      frame.indirectCandidateCount = 0
      frame.indirectPrepared = false
      frame.indirectDispatched = false
    },
  }
  return self
}
