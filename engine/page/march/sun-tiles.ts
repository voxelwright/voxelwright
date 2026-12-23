// The sun's shadow-map tiles: the compute updater (or the legacy render pass) and the few tiles tended each frame (#1603).
import type { MarchState } from './state.ts'
import { SUN_COMPUTE_ON, SUN_TILES_A_FRAME } from './config.ts'
import { createComputeSunUpdater, type ComputeSunUpdater, MAX_SUN_TILES, prepareSunTiles } from '../sun-compute.ts'
import { sunTraceWgsl, sunCode } from '../march-trace.ts'
import { createRenderPipelineAsync } from '../pipeline-registry.ts'
import { shader } from '../../probe/gpu.ts'
import type { View } from './types.ts'
import { marchView, tell } from './globals.ts'
import { SUN_TILE, type SunMaps } from '../sun.ts'

export function makeSunUpdater(st: MarchState) {
  return st.hasCompute && SUN_COMPUTE_ON
    ? createComputeSunUpdater(st.device, {
        worldLayout: st.beamLayout0,
        traceWgsl: sunTraceWgsl(st.world, st.traceDeps),
        fineSun: !!st.world.options.fineSun,
        label: 'march-sun-compute',
      })
    : Promise.resolve<ComputeSunUpdater | null>(null)
}

export function sunning(st: MarchState, mod: GPUShaderModule) {
  return createRenderPipelineAsync(st.device, {
  label: 'sun map',
  layout: st.sunLayout,
  vertex: { module: mod, entryPoint: 'vs' },
  fragment: { module: mod, entryPoint: 'fs_sun', targets: [{ format: 'r32float' }] },
}, { warmPhase: 'boot' })
}

export function ensureSunRender(st: MarchState) {
  if (st.sunPipeline || st.sunRenderLoading) return
  const gen = st.reshadeGen
  st.sunRenderLoading = shader(st.device, 'march-sun', sunCode(st.world, st.traceDeps))
    .then((mod) => sunning(st, mod))
    .then(
      (pipe) => { if (gen === st.reshadeGen && !st.sunPipeline) st.sunPipeline = pipe },
      (error: unknown) => { console.error('The march-sun pipeline could not be compiled', error) },
    ).finally(() => { st.sunRenderLoading = null })
}

export function ensureSunUpdater(st: MarchState) {
  if (!st.hasCompute || !SUN_COMPUTE_ON || st.sunUpdater || st.sunUpdaterLoading) return
  const gen = st.reshadeGen
  st.sunUpdaterLoading = makeSunUpdater(st).then(
    (u) => {
      if (!u) return
      if (gen === st.reshadeGen && !st.sunUpdater) st.sunUpdater = u
      else u.destroy()
    },
    (error: unknown) => { console.error('The march-sun-compute pipeline could not be compiled', error) },
  ).finally(() => { st.sunUpdaterLoading = null })
}

export function makeSunBind0(st: MarchState) {
  return st.device.createBindGroup({
  layout: st.sunLayout0,
  entries: [{ binding: 0, resource: { buffer: st.globals } }, { binding: 1, resource: { buffer: st.world.poolBuffer } }, { binding: 2, resource: { buffer: st.world.topBuffer } }],
})
}

/** The words of `globals` a tile is drawn by that are the light's own: towards it, and its map's two ways with how far along it the anchor is (globals.ts `tell`). */
const SUN_WORDS = [[16, 3], [28, 7]] as const
/**
 * Puts the light of the maps being drawn (`next`) in `globals`, or the light in use back: by the encoder, between the
 * passes, since what the queue writes is there before any of them. The words of both are written once a frame.
 */
function lightTiles(st: MarchState, encoder: GPUCommandEncoder, next: SunMaps | null, anchor: readonly number[]) {
  st.sunSwap ??= st.device.createBuffer({ label: 'sun-swap', size: 80, usage: GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST })
  if (next) {
    const { s, u, v } = next
    st.device.queue.writeBuffer(st.sunSwap, 0, Float32Array.of(...st.f.subarray(16, 19), ...st.f.subarray(28, 35), ...s, ...u, s[0] * anchor[0] + s[1] * anchor[1] + s[2] * anchor[2], ...v))
  }
  let from = next ? 40 : 0
  for (const [at, words] of SUN_WORDS) { encoder.copyBufferToBuffer(st.sunSwap, from, st.globals, at * 4, words * 4); from += words * 4 }
}

export function tendSunTiles(st: MarchState, encoder: GPUCommandEncoder, rawView: View, ready: number | boolean, most: number = SUN_TILES_A_FRAME, timing?: { querySet: GPUQuerySet; begin: number; end: number; }) {
  const view = marchView(st, rawView)
  const canCompute = st.hasCompute && SUN_COMPUTE_ON && typeof encoder.beginComputePass === 'function'
  if (canCompute && !st.sunUpdater) {
    ensureSunUpdater(st)
    return 0
  }
  const useCompute = st.sunUpdater !== null && typeof encoder.beginComputePass === 'function'
  if (!useCompute && !st.sunPipeline) {
    ensureSunRender(st)
    return 0
  }
  // Maps for where the sun has gone, all drawn: they are the city's from this frame on.
  if (st.sunMaps.following && st.sunMaps.whole) st.sunMaps.take(encoder)
  const anchor = tell(st, view, [1, 1], 0, 0)
  // While they are being drawn they have every other frame; every third while these have tiles of their own to draw.
  const maps = st.sunMaps.following && ++st.sunBeat % (st.sunMaps.undrawn > 0 ? 3 : 2) === 0 ? st.sunMaps.ahead! : st.sunMaps, ahead = maps !== st.sunMaps
  const sbv = st.extDynamicSbv ?? st.ownedDynamicSbv
  const sbvBounds = sbv && sbv.count > 0 ? sbv.shadowCasterBounds() : null
  const tiles = maps.plan(view.eye, Math.min(useCompute ? MAX_SUN_TILES : SUN_TILES_A_FRAME, most), ready)
  let updated = 0
  if (ahead) st.sunMaps.followed(Math.min(tiles.length, maps.wanting))
  if (tiles.length) {
    if (ahead) lightTiles(st, encoder, maps, anchor)
    if (useCompute) {
      updated = st.sunUpdater!.dispatch(encoder, prepareSunTiles(tiles, maps, anchor), maps.all, st.beamBind0, timing)
    } else {
      const activeSun = st.sunPipeline!
      tiles.forEach((tile, i) => {
        const { buffer, bind: tileBind } = st.sunTiles[i], corner = maps.corner(tile, anchor), tileBlock = new ArrayBuffer(32)
        new Float32Array(tileBlock).set([corner[0], corner[1], 1 << tile.level, 0, tile.slotX * SUN_TILE, tile.slotY * SUN_TILE])
        new Uint32Array(tileBlock)[3] = tile.level
        st.device.queue.writeBuffer(buffer, 0, tileBlock)
        const first = timing && i === 0, last = timing && i === tiles.length - 1
        const pass = encoder.beginRenderPass({ label: 'sun-map-tile', colorAttachments: [{ view: maps.layers[tile.level], loadOp: 'load', storeOp: 'store' }], ...(first || last ? { timestampWrites: { querySet: timing!.querySet, ...(first ? { beginningOfPassWriteIndex: timing!.begin } : {}), ...(last ? { endOfPassWriteIndex: timing!.end } : {}) } } : {}) })
        pass.setPipeline(activeSun)
        pass.setBindGroup(0, st.sunBind0)
        pass.setBindGroup(1, tileBind)
        pass.setViewport(tile.slotX * SUN_TILE, tile.slotY * SUN_TILE, SUN_TILE, SUN_TILE, 0, 1)
        pass.setScissorRect(tile.slotX * SUN_TILE, tile.slotY * SUN_TILE, SUN_TILE, SUN_TILE)
        pass.draw(3)
        pass.end()
      })
      updated = tiles.length
    }
    if (ahead) lightTiles(st, encoder, null, anchor)
  }
  // Composite active Dynamic SBV moving shadows directly into `sunMaps.texture` (preserving and restoring
  // clean static depth via `sunStaticCacheTex` without starving ordinary `sunMaps.plan` tiles, #1776).
  if (sbv && ((sbvBounds && sbvBounds.length > 0) || sbv.hasActiveSunOverlays) && typeof encoder.beginComputePass === 'function') {
    const pagedStats = st.world.paged?.stats
    if (pagedStats) sbv.setPoolPressure(pagedStats.committedBytes, st.world.poolBuffer.size)
    sbv.castSunShadows(encoder, st.sunMaps, {
      poolBuffer: st.world.poolBuffer,
      anchor: anchor as [number, number, number],
      eye: view.eye,
      sunFar: st.f[31],
      fineSun: Boolean(st.world.options.fineSun),
    })
  }
  return updated
}
