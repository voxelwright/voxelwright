// Incremental `sun.ts` moving shadow-tile overlay & clean static tile backup cache for Dynamic SBV (#1776, #1883).
import { DYNAMIC_SBV_DESC_WORDS, DYNAMIC_SBV_MAX_ACTIVE } from './dynamic-sbv-desc.ts'
import {
  META_BYTES,
  META_FLOATS,
  SBV_SUN_CACHE_SLOTS,
  SBV_SUN_MAX_TILES,
  SUN_U_BYTES,
} from './dynamic-sbv-pipelines.ts'
import type { DynamicSbvSunCastOptions } from './dynamic-sbv.ts'
import { SUN_TILE, type SunMaps, type SunTile } from './sun.ts'

interface SunCacheEntry {
  active: boolean
  sunMaps: SunMaps | null
  tradeEpoch: number
  level: number
  slotX: number
  slotY: number
  tx: number
  ty: number
  staticGen: number
}

export interface DynamicSbvSunHost {
  readonly destroyed: boolean
  readonly activeCount: number
  readonly sunPipe: GPUComputePipeline | null
  readonly poolUsageRatio: number
  readonly warm: () => Promise<void>
  readonly flushDescs: () => void
  readonly rebuildMeta: (
    outF32: Float32Array,
    outU32: Uint32Array,
    anchor: readonly [number, number, number],
    eye: readonly [number, number, number],
    usage: number,
    updateHistory: boolean,
    resetHistory: boolean,
  ) => number
  readonly shadowCasterBounds: () => readonly (readonly [number, number, number, number, number, number])[]
}

export interface DynamicSbvSunCaster {
  readonly sunCasterIndices: Uint32Array
  readonly hasActiveOverlays: boolean
  readonly lastShadowCasterCount: number
  readonly lastSunTiles: number
  setLastShadowCasterCount(count: number): void
  clearStats(): void
  castSunShadows(
    encoder: GPUCommandEncoder,
    sunMaps: SunMaps,
    opts: DynamicSbvSunCastOptions,
    state: DynamicSbvSunHost,
  ): number
  destroy(): void
}

/** Owns the 32-slot static sun-tile backup array, unchanged-caster short-circuiting, and sun overlay compute dispatch. */
export function createDynamicSbvSunCaster(
  device: GPUDevice,
  sunBgl: GPUBindGroupLayout,
  descBuf: GPUBuffer,
  descU32: Uint32Array,
  posF64: Float64Array,
): DynamicSbvSunCaster {
  const sunMetaBuf = device.createBuffer({
    label: 'dynamic-sbv-sun-meta',
    size: DYNAMIC_SBV_MAX_ACTIVE * META_BYTES,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
  })
  const sunUBuf = device.createBuffer({
    label: 'dynamic-sbv-sun-u',
    size: SUN_U_BYTES,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  })
  const sunCasterIdxBuf = device.createBuffer({
    label: 'dynamic-sbv-sun-casters',
    size: DYNAMIC_SBV_MAX_ACTIVE * 4,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
  })
  const sunScratchTex = device.createTexture({
    label: 'dynamic-sbv-sun-scratch',
    size: [SUN_TILE, SUN_TILE, SBV_SUN_CACHE_SLOTS],
    format: 'r32float',
    usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.COPY_SRC | GPUTextureUsage.TEXTURE_BINDING,
  })
  const sunScratchView = sunScratchTex.createView({ dimension: '2d-array' })

  const sunCacheSlots: SunCacheEntry[] = Array.from({ length: SBV_SUN_CACHE_SLOTS }, () => ({
    active: false,
    sunMaps: null,
    tradeEpoch: 0,
    level: 0,
    slotX: 0,
    slotY: 0,
    tx: 0,
    ty: 0,
    staticGen: 0,
  }))
  const assignedCacheLayers = new Int32Array(SBV_SUN_MAX_TILES)

  const sunMetaRaw = new ArrayBuffer(DYNAMIC_SBV_MAX_ACTIVE * META_BYTES)
  const sunMetaF32 = new Float32Array(sunMetaRaw)
  const sunMetaU32 = new Uint32Array(sunMetaRaw)
  const sunCasterIndices = new Uint32Array(DYNAMIC_SBV_MAX_ACTIVE)
  const emptyTiles: readonly SunTile[] = []
  const lastCasterWords = new Uint32Array(descU32.length)
  const lastCasterPositions = new Float64Array(posF64.length)
  const lastCasterLods = new Uint32Array(DYNAMIC_SBV_MAX_ACTIVE)
  const lastSunAnchor = new Float64Array(3)
  let lastCasterCount = 0
  let lastFineSun = false
  let lastShadowCasterCount = 0
  let lastSunTiles = 0

  const sunURaw = new ArrayBuffer(SUN_U_BYTES)
  const sunUF32 = new Float32Array(sunURaw)
  const sunUU32 = new Uint32Array(sunURaw)

  let cachedSunPool: GPUBuffer | null = null
  let cachedSunOut: GPUTextureView | null = null
  let cachedSunBg: GPUBindGroup | null = null

  // A slot owns a clean backup only while the same world tile and generation occupy it.
  function releaseSlot(encoder: GPUCommandEncoder, layer: number): void {
    const entry = sunCacheSlots[layer]
    const maps = entry.sunMaps
    if (maps && entry.tradeEpoch === maps.tradeEpoch) {
      const gen = maps.tileStaticGen(entry.level, entry.slotX, entry.slotY, entry.tx, entry.ty)
      if (gen && gen === entry.staticGen) {
        encoder.copyTextureToTexture(
          { texture: sunScratchTex, origin: [0, 0, layer] },
          { texture: maps.texture, origin: [entry.slotX * SUN_TILE, entry.slotY * SUN_TILE, entry.level] },
          [SUN_TILE, SUN_TILE, 1],
        )
      }
      if (gen) maps.clearDynamicShadowTile(entry.level, entry.slotX, entry.slotY)
    }
    entry.active = false
    entry.sunMaps = null
  }

  // Compare the actual caster inputs, including f64 sidecars and camera-dependent LOD.
  // Physics republishes descriptors even at rest. A dirty upload alone says nothing about motion.
  function sameCasters(count: number, maps: SunMaps, opts: DynamicSbvSunCastOptions): boolean {
    if (count !== lastCasterCount || cachedSunPool !== opts.poolBuffer || cachedSunOut !== maps.all ||
        lastFineSun !== Boolean(opts.fineSun) || sunUF32[3] !== Math.fround(opts.sunFar)) return false
    for (let k = 0; k < 3; k++) {
      if (lastSunAnchor[k] !== opts.anchor[k] || sunUF32[k] !== Math.fround(maps.s[k]) ||
          sunUF32[k + 4] !== Math.fround(maps.u[k]) || sunUF32[k + 8] !== Math.fround(maps.v[k])) return false
    }
    for (let c = 0; c < count; c++) {
      const i = sunCasterIndices[c]
      if (lastCasterLods[c] !== sunMetaU32[i * META_FLOATS + 15]) return false
      for (let k = 0; k < 3; k++) {
        if (lastCasterPositions[c * 3 + k] !== posF64[i * 3 + k]) return false
      }
      for (let k = 0; k < DYNAMIC_SBV_DESC_WORDS; k++) {
        if (lastCasterWords[c * DYNAMIC_SBV_DESC_WORDS + k] !== descU32[i * DYNAMIC_SBV_DESC_WORDS + k]) return false
      }
    }
    return true
  }

  return {
    sunCasterIndices,
    get hasActiveOverlays() {
      for (let i = 0; i < SBV_SUN_CACHE_SLOTS; i++) {
        if (sunCacheSlots[i].active) return true
      }
      return false
    },
    get lastShadowCasterCount() { return lastShadowCasterCount },
    get lastSunTiles() { return lastSunTiles },
    setLastShadowCasterCount(count: number) { lastShadowCasterCount = count },
    clearStats() {
      lastShadowCasterCount = 0
      lastSunTiles = 0
    },
    castSunShadows(encoder, sunMaps, opts, state) {
      if (state.destroyed) {
        lastSunTiles = 0
        return 0
      }

      let shadowCasters = 0
      let desiredTiles = emptyTiles
      if (state.activeCount > 0) {
        if (!state.sunPipe) {
          void state.warm().catch(() => {})
        } else {
          state.flushDescs()
          const usage = opts.poolUsageRatio ?? state.poolUsageRatio
          shadowCasters = state.rebuildMeta(sunMetaF32, sunMetaU32, opts.anchor, opts.eye, usage, false, false)
          if (shadowCasters > 0) {
            desiredTiles = opts.tiles ?? sunMaps.dynamicTilesFor(state.shadowCasterBounds(), SBV_SUN_MAX_TILES)
          }
        }
      }
      lastShadowCasterCount = shadowCasters
      const tileCount = Math.min(desiredTiles.length, SBV_SUN_MAX_TILES)
      assignedCacheLayers.fill(-1, 0, tileCount)
      let unchanged = sameCasters(shadowCasters, sunMaps, opts)

      // Step A: Reconcile previously overlaid tiles against clean static backups.
      // Any tile no longer overlapped (or when all casters vanish) is restored directly from clean static depth;
      // any tile freshly redrawn by static `sun-compute.ts` refreshes its clean static backup.
      for (let s = 0; s < SBV_SUN_CACHE_SLOTS; s++) {
        const entry = sunCacheSlots[s]
        if (!entry.active || entry.sunMaps !== sunMaps) continue
        if (entry.tradeEpoch !== sunMaps.tradeEpoch) {
          // Portal world-swap (`sunMaps.trade()`) occurred: drop cache entry without restoring stale world pixels.
          entry.active = false
          entry.sunMaps = null
          continue
        }
        const curGen = sunMaps.tileStaticGen(entry.level, entry.slotX, entry.slotY, entry.tx, entry.ty)
        if (curGen === 0) {
          entry.active = false
          entry.sunMaps = null
          continue
        }
        let matchIdx = -1
        for (let i = 0; i < tileCount; i++) {
          const t = desiredTiles[i]
          if (t.level === entry.level && t.slotX === entry.slotX && t.slotY === entry.slotY && t.tx === entry.tx && t.ty === entry.ty) {
            matchIdx = i
            break
          }
        }
        if (matchIdx >= 0) {
          if (curGen !== entry.staticGen) {
            unchanged = false
            encoder.copyTextureToTexture(
              { texture: sunMaps.texture, origin: [entry.slotX * SUN_TILE, entry.slotY * SUN_TILE, entry.level] },
              { texture: sunScratchTex, origin: [0, 0, s] },
              [SUN_TILE, SUN_TILE, 1],
            )
            entry.staticGen = curGen
          }
          assignedCacheLayers[matchIdx] = s
        } else {
          releaseSlot(encoder, s)
        }
      }

      if (tileCount <= 0 || shadowCasters <= 0 || !state.sunPipe) {
        lastSunTiles = 0
        return 0
      }

      // Step B: Snapshot clean static depth for newly overlapped tiles into free cache layers.
      for (let i = 0; i < tileCount; i++) {
        if (assignedCacheLayers[i] >= 0) continue
        unchanged = false
        let freeSlot = -1
        for (let s = 0; s < SBV_SUN_CACHE_SLOTS; s++) {
          if (!sunCacheSlots[s].active) { freeSlot = s; break }
        }
        if (freeSlot < 0) {
          for (let s = 0; s < SBV_SUN_CACHE_SLOTS; s++) {
            if (sunCacheSlots[s].sunMaps !== sunMaps) { freeSlot = s; break }
          }
        }
        // At most 16 of the 32 layers belong to this map after reconciliation.
        if (freeSlot < 0) throw new Error('Dynamic SBV sun cache exhausted')
        if (sunCacheSlots[freeSlot].active) releaseSlot(encoder, freeSlot)
        const tile = desiredTiles[i]
        const curGen = sunMaps.tileStaticGen(tile.level, tile.slotX, tile.slotY, tile.tx, tile.ty)
        encoder.copyTextureToTexture(
          { texture: sunMaps.texture, origin: [tile.slotX * SUN_TILE, tile.slotY * SUN_TILE, tile.level] },
          { texture: sunScratchTex, origin: [0, 0, freeSlot] },
          [SUN_TILE, SUN_TILE, 1],
        )
        const entry = sunCacheSlots[freeSlot]
        entry.active = true
        entry.sunMaps = sunMaps
        entry.tradeEpoch = sunMaps.tradeEpoch
        entry.level = tile.level
        entry.slotX = tile.slotX
        entry.slotY = tile.slotY
        entry.tx = tile.tx
        entry.ty = tile.ty
        entry.staticGen = curGen
        assignedCacheLayers[i] = freeSlot
      }

      if (unchanged) {
        lastSunTiles = 0
        return 0
      }
      lastCasterCount = shadowCasters
      lastFineSun = Boolean(opts.fineSun)
      lastSunAnchor.set(opts.anchor)

      // Compute exact sun-axis span covering every active shadow caster regardless of up-sun or down-sun distance.
      const sx = sunMaps.s[0], sy = sunMaps.s[1], sz = sunMaps.s[2]
      const eyeRelX = opts.eye[0] - opts.anchor[0]
      const eyeRelY = opts.eye[1] - opts.anchor[1]
      const eyeRelZ = opts.eye[2] - opts.anchor[2]
      const eyeSunDot = eyeRelX * sx + eyeRelY * sy + eyeRelZ * sz
      let sMax = -Infinity
      let sMin = Infinity
      for (let i = 0; i < shadowCasters; i++) {
        const idx = sunCasterIndices[i]
        const mOff = idx * META_FLOATS
        lastCasterLods[i] = sunMetaU32[mOff + 15]
        for (let k = 0; k < 3; k++) lastCasterPositions[i * 3 + k] = posF64[idx * 3 + k]
        for (let k = 0; k < DYNAMIC_SBV_DESC_WORDS; k++) {
          lastCasterWords[i * DYNAMIC_SBV_DESC_WORDS + k] = descU32[idx * DYNAMIC_SBV_DESC_WORDS + k]
        }
        const cx = sunMetaF32[mOff + 20]
        const cy = sunMetaF32[mOff + 21]
        const cz = sunMetaF32[mOff + 22]
        const r = sunMetaF32[mOff + 23]
        const sCenter = cx * sx + cy * sy + cz * sz
        if (sCenter + r > sMax) sMax = sCenter + r
        if (sCenter - r < sMin) sMin = sCenter - r
      }
      const startS = sMax + 64
      const rayStart = startS - eyeSunDot
      const raySpan = Math.max(128, (startS - sMin) + 64)

      device.queue.writeBuffer(sunMetaBuf, 0, sunMetaRaw, 0, state.activeCount * META_BYTES)
      device.queue.writeBuffer(sunCasterIdxBuf, 0, sunCasterIndices.buffer, 0, shadowCasters * 4)

      sunUF32[0] = sx; sunUF32[1] = sy; sunUF32[2] = sz; sunUF32[3] = opts.sunFar
      sunUF32[4] = sunMaps.u[0]; sunUF32[5] = sunMaps.u[1]; sunUF32[6] = sunMaps.u[2]; sunUF32[7] = shadowCasters
      sunUF32[8] = sunMaps.v[0]; sunUF32[9] = sunMaps.v[1]; sunUF32[10] = sunMaps.v[2]; sunUF32[11] = eyeSunDot
      sunUF32[12] = rayStart; sunUF32[13] = raySpan; sunUF32[14] = tileCount; sunUF32[15] = 0

      const fineMask = opts.fineSun ? 1 : 0
      for (let i = 0; i < tileCount; i++) {
        const tile = desiredTiles[i]
        const corner = sunMaps.corner(tile, opts.anchor)
        const o = 16 + i * 8
        sunUF32[o + 0] = corner[0]
        sunUF32[o + 1] = corner[1]
        sunUF32[o + 2] = 1 << tile.level
        sunUU32[o + 3] = tile.level >>> 0
        sunUU32[o + 4] = tile.slotX >>> 0
        sunUU32[o + 5] = tile.slotY >>> 0
        sunUU32[o + 6] = fineMask
        sunUU32[o + 7] = assignedCacheLayers[i] >>> 0
      }
      device.queue.writeBuffer(sunUBuf, 0, sunURaw, 0, 64 + tileCount * 32)

      if (cachedSunPool !== opts.poolBuffer || cachedSunOut !== sunMaps.all || !cachedSunBg) {
        cachedSunPool = opts.poolBuffer
        cachedSunOut = sunMaps.all
        cachedSunBg = device.createBindGroup({
          label: 'dynamic-sbv-sun-bg',
          layout: sunBgl,
          entries: [
            { binding: 0, resource: { buffer: sunUBuf } },
            { binding: 1, resource: { buffer: opts.poolBuffer } },
            { binding: 2, resource: { buffer: descBuf } },
            { binding: 3, resource: { buffer: sunMetaBuf } },
            { binding: 4, resource: { buffer: sunCasterIdxBuf } },
            { binding: 5, resource: sunScratchView },
            { binding: 6, resource: sunMaps.all },
          ],
        })
      }

      const pass = encoder.beginComputePass({ label: 'dynamic-sbv-sun-overlay' })
      pass.setPipeline(state.sunPipe)
      pass.setBindGroup(0, cachedSunBg)
      pass.dispatchWorkgroups(SUN_TILE / 8, SUN_TILE / 8, tileCount)
      pass.end()

      sunMaps.recordDynamicShadowTiles(desiredTiles.length === tileCount ? desiredTiles : desiredTiles.slice(0, tileCount))
      lastSunTiles = tileCount
      return tileCount
    },
    destroy() {
      for (let i = 0; i < SBV_SUN_CACHE_SLOTS; i++) {
        sunCacheSlots[i].active = false
        sunCacheSlots[i].sunMaps = null
      }
      const safe = (fn: () => void) => { try { fn() } catch { /* already destroyed or device lost */ } }
      safe(() => sunMetaBuf.destroy())
      safe(() => sunUBuf.destroy())
      safe(() => sunCasterIdxBuf.destroy())
      safe(() => sunScratchTex.destroy())
      cachedSunBg = null
      cachedSunPool = null
      cachedSunOut = null
    },
  }
}
