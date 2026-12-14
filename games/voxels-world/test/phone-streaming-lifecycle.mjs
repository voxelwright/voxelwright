// Headless phone-tier GPU, JS heap, and Wasm streaming lifecycle regression gate (#544).
//
// Proves without Chrome or a GPU that driving across San Francisco on phone bounds all three live
// memory-slope sources identified after PR #1316:
//   1. `characters.ts`: phone 512 px texture decode cap (4x VRAM reduction), LRU eviction of idle
//      non-pinned character GPU models (calling `.destroy()` on evicted buffers/textures), and
//      post-upload shedding of CPU geometry/image buffers + fetched `.chr` ArrayBuffer.
//   2. `hero-mesh.ts` + `street-mesh.ts`: phone 1024 px hero-atlas cap (saving ~16.8 MB/car on
//      2048 px atlases), shedding raw HMS1 atlas bytes from JS heap after upload, and LRU eviction
//      of idle sleeping street-mesh car types so `hero-mesh` GPU assets drop to refcount 0 and destroy.
//   3. `brotli.wasm` + `brotli.ts`: `trim()` releases oversized decode scratch buffers and phone-tier
//      idle termination tears down `brotli-worker.ts` (counted in `wasmMakers`/`wasmCore`) cleanly.
//   4. `worker.ts` + `world.ts`: phone tier propagates via worker URL `&tier=phone` so sector makers
//      invoke `world_budget(2, 4, 0, 0)` (enabling `bay::reuse_packs`) and recycle at 32 MiB.
//   5. `walkin-interiors.ts`: phone shell cache stays bounded at 2 MiB.
//
// Run: node games/voxels-world/test/phone-streaming-lifecycle.mjs
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { brotliCompressSync } from 'node:zlib'
import { installWebKitResponse } from '../../../engine/test/webkit-response.mjs'
import { readSource } from '../../../engine/test/lib/page-source.mjs'

// Mock WebGPU constants and phone-like browser globals before importing page modules.
Object.defineProperty(globalThis, 'navigator', {
  value: { maxTouchPoints: 5, userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)', hardwareConcurrency: 4, deviceMemory: 4 },
  configurable: true,
})
globalThis.screen = { width: 390, height: 844 }
globalThis.location = { search: '?tier=phone&bay=1', href: 'http://localhost/?tier=phone&bay=1' }
globalThis.GPUBufferUsage = { MAP_READ: 1, MAP_WRITE: 2, COPY_SRC: 4, COPY_DST: 8, INDEX: 16, VERTEX: 32, UNIFORM: 64, STORAGE: 128, INDIRECT: 256, QUERY_RESOLVE: 512 }
globalThis.GPUTextureUsage = { COPY_SRC: 1, COPY_DST: 2, TEXTURE_BINDING: 4, STORAGE_BINDING: 8, RENDER_ATTACHMENT: 16 }
globalThis.GPUShaderStage = { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 }
globalThis.GPUMapMode = { READ: 1, WRITE: 2 }
globalThis.GPUColorWrite = { RED: 1, GREEN: 2, BLUE: 4, ALPHA: 8, ALL: 15 }

const {
  PHONE_MAX_CHAR_MODELS,
  PHONE_MAX_CHAR_TEX,
  createCharacterRenderer,
} = await import('../../../kits/characters/characters.ts')
const {
  HeroHeat,
  createHeroRenderer,
  decodeMesh,
  heroCacheStats,
  heroDoorFLHinge,
  heroWindscreenFrit,
  setHeroSurfaceMaskTier,
} = await import('../../../engine/page/hero-mesh.ts')
const {
  HERO_PART_ID,
  HERO_SUBROLES,
} = await import('../../../engine/page/hero-limits.mjs')
const HERO_LAYER_ID = { PAINT: 0, GLASS: 1, TRIM_MATTE: 2, CHROME_METAL: 3, LAMP: 4 }
const {
  PHONE_MAX_STREET_MESH_TYPES,
  createStreetMesh,
} = await import('../../../engine/page/street-mesh.ts')
const {
  PHONE_MAX_WHEEL_MESHES,
  wheels,
} = await import('../../../engine/page/wheels.ts')
const {
  PHONE_MAX_WHEEL_PACKS,
  clearWheelPackCache,
  encodeWheelPack,
  getCachedWheelPack,
  loadWheelPack,
  setWheelPackCacheCap,
} = await import('../../../engine/page/wheel-pack.ts')
const {
  brotliWorkerActive,
  decodeBrotli,
  decodeWith,
  setBrotliIdleMs,
} = await import('../../../engine/page/brotli.ts')
const { fetchStored } = await import('../../../engine/page/stored.ts')
const { World } = await import('../../../engine/page/world.ts')
const { ball, rows } = await import('../../../engine/page/edits.ts')
const { BUDGETS, setBudgetTier } = await import('../../../engine/page/bay.ts')
const { createStorefrontSigns } = await import('../../../engine/page/storefront-signs.ts')
const { rewindBudgetBytes } = await import('../../../engine/page/rewind.ts')
const { WARM_TILES_PHONE } = await import('../../../engine/page/nav-warm.ts')

let passed = 0
let failed = 0
const check = (cond, msg) => {
  if (cond) {
    console.log(`  ok   ${msg}`)
    passed++
  } else {
    console.error(`  FAIL ${msg}`)
    failed++
  }
}

const MB = 1048576

/** Mock GPUDevice that accounts exact live/peak buffer & texture VRAM bytes and tracks `.destroy()`. */
function createTrackingDevice() {
  const liveBuffers = new Set()
  const liveTextures = new Set()
  let liveBufferBytes = 0
  let liveTextureBytes = 0
  let peakGpuBytes = 0
  let destroyedBuffers = 0
  let destroyedTextures = 0
  const texturesByLabel = new Map()
  const buffersByLabel = new Map()
  const writesByLabel = new Map()

  const mipBytes = (w, h, mips, bpp = 4) => {
    let sum = 0
    for (let i = 0; i < mips; i++) sum += Math.max(1, w >> i) * Math.max(1, h >> i) * bpp
    return sum
  }
  const bumpPeak = () => {
    const total = liveBufferBytes + liveTextureBytes
    if (total > peakGpuBytes) peakGpuBytes = total
  }

  const device = {
    limits: { maxBufferSize: 256 << 20, maxStorageBufferBindingSize: 128 << 20, maxTextureDimension2D: 8192, maxTextureDimension3D: 2048, minUniformBufferOffsetAlignment: 256 },
    features: new Set(),
    lost: new Promise(() => {}),
    pushErrorScope() {},
    async popErrorScope() { return null },
    createShaderModule() { return { getCompilationInfo: async () => ({ messages: [] }) } },
    createBindGroupLayout(d) { return { label: d?.label } },
    createPipelineLayout(d) { return { label: d?.label } },
    createBindGroup(d) { return { label: d?.label } },
    createSampler(d) { return { label: d?.label } },
    createRenderPipeline(d) { return { label: d?.label, getBindGroupLayout: () => ({}) } },
    async createRenderPipelineAsync(d) { return { label: d?.label, getBindGroupLayout: () => ({}) } },
    createComputePipeline(d) { return { label: d?.label, getBindGroupLayout: () => ({}) } },
    async createComputePipelineAsync(d) { return { label: d?.label, getBindGroupLayout: () => ({}) } },
    createBuffer(desc) {
      const size = desc.size ?? 0
      const buf = {
        label: desc.label ?? '',
        size,
        destroyed: false,
        destroy() {
          if (this.destroyed) return
          this.destroyed = true
          if (liveBuffers.delete(this)) {
            liveBufferBytes -= size
            destroyedBuffers++
          }
        },
      }
      liveBuffers.add(buf)
      liveBufferBytes += size
      if (!buffersByLabel.has(buf.label)) buffersByLabel.set(buf.label, [])
      buffersByLabel.get(buf.label).push(buf)
      bumpPeak()
      return buf
    },
    createTexture(desc) {
      const sz = Array.isArray(desc.size) ? desc.size : [desc.size.width, desc.size.height ?? 1, desc.size.depthOrArrayLayers ?? 1]
      const w = sz[0], h = sz[1] ?? 1, d = sz[2] ?? 1
      const mips = desc.mipLevelCount ?? 1
      const bpp = desc.format === 'r8uint' || desc.format === 'r8unorm' ? 1
        : desc.format === 'rgba16float' ? 8
        : 4
      const bytes = mipBytes(w, h, mips, bpp) * d
      const tex = {
        label: desc.label ?? '',
        width: w,
        height: h,
        mipLevelCount: mips,
        format: desc.format,
        bytes,
        destroyed: false,
        createView() { return { tex } },
        destroy() {
          if (this.destroyed) return
          this.destroyed = true
          if (liveTextures.delete(this)) {
            liveTextureBytes -= bytes
            destroyedTextures++
          }
        },
      }
      liveTextures.add(tex)
      liveTextureBytes += bytes
      if (!texturesByLabel.has(tex.label)) texturesByLabel.set(tex.label, [])
      texturesByLabel.get(tex.label).push(tex)
      bumpPeak()
      return tex
    },
    queue: {
      writeBuffer(buf, _offset, data) {
        const bytes = data?.byteLength ?? 0
        if (buf?.label) {
          if (!writesByLabel.has(buf.label)) writesByLabel.set(buf.label, [])
          writesByLabel.get(buf.label).push(bytes)
        }
      },
      writeTexture() {},
      copyExternalImageToTexture() {},
      async onSubmittedWorkDone() {},
    },
  }

  return {
    device,
    stats: () => ({
      liveBuffers: liveBuffers.size,
      liveTextures: liveTextures.size,
      liveBufferBytes,
      liveTextureBytes,
      liveGpuBytes: liveBufferBytes + liveTextureBytes,
      peakGpuBytes,
      destroyedBuffers,
      destroyedTextures,
      texturesByLabel,
      buffersByLabel,
      writesByLabel,
    }),
  }
}

/** Builds a minimal valid HMS1 binary payload with the requested square atlas resolution. */
function makeSyntheticHms1(atlasSide = 2048) {
  const vertexCount = 3
  const indexCount = 3
  const rangeCount = 1
  const vertexBytes = 20
  const vertexOffset = 32 + rangeCount * 16
  const indexOffset = vertexOffset + vertexCount * vertexBytes
  const indexEnd = indexOffset + indexCount * 2
  const atlasOffset = (indexEnd + 3) & ~3
  const atlasBytes = atlasSide * atlasSide * 4
  const total = atlasOffset + atlasBytes
  const buf = new ArrayBuffer(total)
  const dv = new DataView(buf)
  const u8 = new Uint8Array(buf)

  dv.setUint32(0, 0x31534d48, true) // 'HMS1'
  dv.setUint32(4, total, true)
  dv.setUint32(8, vertexCount, true)
  dv.setUint32(12, indexCount, true)
  dv.setUint32(16, rangeCount, true)
  dv.setUint32(20, atlasSide, true)
  dv.setUint32(24, atlasSide, true)
  dv.setUint32(28, 0, true)

  // Single paint draw range: first=0, count=3, layer=0, subrole=0
  dv.setUint32(32, 0, true)
  dv.setUint32(36, 3, true)
  dv.setUint32(40, 0, true)
  dv.setUint32(44, 0, true)

  // 3 valid half-float vertices (pos: [0,0,0],[1,0,0],[0,1,0], w=1.0=0x3c00, oct normal=(0,0), uv=(0,0), layer=0, flags=1)
  const coords = [[0, 0, 0], [0x3c00, 0, 0], [0, 0x3c00, 0]]
  for (let i = 0; i < 3; i++) {
    const p = vertexOffset + i * vertexBytes
    dv.setUint16(p + 0, coords[i][0], true)
    dv.setUint16(p + 2, coords[i][1], true)
    dv.setUint16(p + 4, coords[i][2], true)
    dv.setUint16(p + 6, 0x3c00, true) // 1.0 in f16
    dv.setUint16(p + 8, 0, true)
    dv.setUint16(p + 10, 0, true)
    dv.setUint16(p + 12, 0, true)
    dv.setUint16(p + 14, 0, true)
    u8[p + 16] = 0 // layer
    u8[p + 17] = 1 // HERO_FLAG_ALBEDO_ATLAS
    u8[p + 18] = 0 // subrole
    u8[p + 19] = 0 // part
  }
  dv.setUint16(indexOffset + 0, 0, true)
  dv.setUint16(indexOffset + 2, 1, true)
  dv.setUint16(indexOffset + 4, 2, true)
  u8.fill(180, atlasOffset, atlasOffset + atlasBytes)
  return buf
}

// ── 1. characters.ts phone 512 px cap, LRU eviction, and CPU buffer shedding ──
console.log('\n1. characters.ts phone 512 px texture cap, LRU eviction, and CPU buffer shedding')
{
  const prevCreateBitmap = globalThis.createImageBitmap
  const prevFetch = globalThis.fetch
  const { device, stats } = createTrackingDevice()
  const mockBuf = device.createBuffer({ label: 'mock-shared', size: 64, usage: GPUBufferUsage.UNIFORM })
  const march = {
    globals: mockBuf,
    sun: { all: {} },
    localLights: { buffer: mockBuf },
    dynShadowSource: () => ({ uniform: mockBuf, view: {}, sampler: {} }),
  }

  // Real shipped `.chr` images are 1024x1024; simulate exact 1024x1024 decode and resize options.
  globalThis.createImageBitmap = async (source, opts) => {
    const w = opts?.resizeWidth ?? (source?.width ? source.width : 1024)
    const h = opts?.resizeHeight ?? (source?.height ? source.height : 1024)
    return { width: w, height: h, close() {} }
  }

  const charDir = new URL('../../../engine/sf/characters/', import.meta.url).pathname
  const chrFiles = readdirSync(charDir).filter((f) => f.endsWith('.chr')).sort().slice(0, 12)
  assert.ok(chrFiles.length >= 12, `expected at least 12 shipped .chr packs (found ${chrFiles.length})`)

  const fetchedBuffers = []
  const fetchedPacks = []
  globalThis.fetch = async (url) => {
    const slug = String(url).split('/').pop().replace(/\?.*$/, '')
    fetchedPacks.push(slug)
    const raw = readFileSync(join(charDir, slug))
    const ab = raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength)
    fetchedBuffers.push(ab)
    return { ok: true, status: 200, arrayBuffer: async () => ab }
  }

  try {
    check(PHONE_MAX_CHAR_TEX === 512, `PHONE_MAX_CHAR_TEX === 512 (got ${PHONE_MAX_CHAR_TEX})`)
    check(PHONE_MAX_CHAR_MODELS === 8, `PHONE_MAX_CHAR_MODELS === 8 (got ${PHONE_MAX_CHAR_MODELS})`)

    const renderer = createCharacterRenderer(device, march, {
      maxModels: PHONE_MAX_CHAR_MODELS,
      maxTextureSide: PHONE_MAX_CHAR_TEX,
    })

    // Stream 12 character skins sequentially as if driving past different pedestrians across SF.
    for (let i = 0; i < chrFiles.length; i++) {
      const slug = chrFiles[i].replace(/\.chr$/, '')
      // Advance 70 frames between neighborhood encounters so earlier un-drawn skins become idle (> 60 frames).
      for (let f = 0; f < 70; f++) renderer.beginFrame(i * 70 + f, 1 / 60)
      await renderer.load(slug)
    }
    for (let f = 0; f < 70; f++) renderer.beginFrame(900 + f, 1 / 60)

    const st = stats()
    let maxCharTexSide = 0
    for (const [label, list] of st.texturesByLabel) {
      if (!label.startsWith('char-tex-')) continue
      for (const t of list) maxCharTexSide = Math.max(maxCharTexSide, t.width, t.height)
    }
    const resident = renderer.stats().loadedModels
    const detachedCount = fetchedBuffers.filter((b) => b.byteLength === 0).length

    check(maxCharTexSide > 0 && maxCharTexSide <= PHONE_MAX_CHAR_TEX,
      `all character GPU textures capped to <= ${PHONE_MAX_CHAR_TEX} px on phone (max=${maxCharTexSide} px)`)
    check(resident.length <= PHONE_MAX_CHAR_MODELS,
      `idle character GPU models LRU-evicted to <= ${PHONE_MAX_CHAR_MODELS} (got ${resident.length} after streaming ${chrFiles.length})`)
    check(st.destroyedTextures >= 8 && st.destroyedBuffers >= 16,
      `evicted character models destroy GPU textures & buffers (destroyedTextures=${st.destroyedTextures}, destroyedBuffers=${st.destroyedBuffers})`)
    check(st.liveGpuBytes <= 35 * MB,
      `live character GPU VRAM plateaus <= 35 MB on phone (got ${(st.liveGpuBytes / MB).toFixed(2)} MB vs >140 MB uncapped)`)
    // The clip donor (`style-c`, #1279) is fetched besides the streamed skins; it is pinned, so nothing loads twice.
    check(detachedCount === fetchedBuffers.length && fetchedBuffers.length >= chrFiles.length,
      `fetched .chr ArrayBuffers detached immediately after parse (${detachedCount}/${fetchedBuffers.length})`)
    check(new Set(fetchedPacks).size === fetchedPacks.length,
      `no character pack is fetched twice while streaming (${fetchedPacks.length} fetches, ${new Set(fetchedPacks).size} packs)`)

    renderer.unload()

    // A missing take is optional. Hold its response body open while both
    // the primary avatar and the next resident use the phone's upload slot.
    const { parseCharacterPack, writeCharacterPack } = await import('../../../engine/page/character-format.ts')
    const bytes = readFileSync(join(charDir, 'style-c.chr'))
    const shipped = () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)
    const pack = parseCharacterPack(shipped())
    const legacy = writeCharacterPack({ ...pack, clips: pack.clips.filter(c => !c.name.startsWith('car_')) }).buffer
    const serve = globalThis.fetch
    const requests = []
    globalThis.fetch = async (url, opts) => {
      if (url.endsWith('/style-c.chr?shipped=1')) {
        return { ok: true, arrayBuffer: () => new Promise(finish => requests.push({ finish, signal: opts.signal })) }
      }
      if (url.endsWith('/style-c.chr')) return { ok: true, arrayBuffer: async () => legacy.slice(0) }
      return serve(url)
    }
    const nextTurn = () => new Promise(resolve => setImmediate(resolve))
    const drop = async (buffer = legacy.slice(0)) => {
      const before = requests.length
      await renderer.loadBuffer('style-c', buffer)
      await nextTurn()
      assert.equal(requests.length, before + 1, 'a new supplement started for this drop')
      const request = requests[before]
      assert.equal(request.signal.aborted, false)
      return request
    }
    const base = renderer.setPlayerAvatar('style-c')
    const residentLoad = renderer.load('resident-05-dog-walker')
    await nextTurn()
    assert.equal(requests.length, 1, 'supplement body requested')
    const pending = renderer.stats()
    check(pending.playerAvatar === 'style-c' && pending.loadedModels.length === 2,
      'a stalled donor download allows the base avatar and the next phone resident to load')
    const residentHasDoor = () => renderer.stats().loadedModels.find(m => m.id === 'resident-05-dog-walker')?.clipAliases.carEnter !== undefined
    for (let f = 0; f < 20; f++) renderer.beginFrame([0, 0, 0], f / 60)
    assert.equal(residentHasDoor(), false)
    requests[0].finish(shipped())
    const [baseInfo] = await Promise.all([base, residentLoad])
    await nextTurn()
    const info = () => renderer.stats().loadedModels.find(m => m.id === 'style-c')
    check(baseInfo.clipAliases.carEnter === undefined && info()?.clipAliases.carEnter !== undefined,
      'the late take reaches the already equipped rig')
    for (let f = 0; f < 20; f++) renderer.beginFrame([0, 0, 0], (20 + f) / 60)
    check(residentHasDoor(), 'a resident who tried before the supplement arrived borrows the new take')
    renderer.unload()
    const incomplete = await drop()
    await renderer.load('resident-05-dog-walker')
    const falling = { avatar: 'resident-05-dog-walker', at: [0, 0, 0], seed: 7, yaw: 0,
      down: 1, struck: { t: 0.38, way: [0,0,-1], pronePhase: 0.02 } }
    check(renderer.claim(falling) === 'skinned', 'the displaced driver stays drawn before learning the prone take')
    for (let f = 0; f < 20; f++) renderer.beginFrame([0, 0, 0], f / 60)
    assert.equal(residentHasDoor(), false)
    await renderer.loadBuffer('style-c', shipped())
    assert.ok(incomplete.signal.aborted)
    for (let f = 0; f < 20; f++) renderer.beginFrame([0, 0, 0], (20+f) / 60)
    check(residentHasDoor(), 'a complete replacement donor gives an existing resident the missing door take')
    const foreign = parseCharacterPack(legacy.slice(0))
    const nodes = foreign.nodes.map((node, i) => i === foreign.bones.hips ? { ...node, name: 'UnmatchedPelvis' } : node)
    const incompatible = await drop(writeCharacterPack({ ...foreign, nodes }).buffer)
    incompatible.finish(shipped())
    await nextTurn()
    check(info() && info().clipAliases.carEnter === undefined && /carEnter/.test(renderer.stats().lastError),
      'a downloaded take that cannot be retargeted leaves the rig equipped and names the missing take')
    // A completed download can be parked behind a resident request. Drop
    // the old bytes as soon as the model goes away, even if that slot stalls.
    let unblock
    const normal = globalThis.fetch
    globalThis.fetch = (url, opts) => url.endsWith('/resident-03-marina-runner.chr')
      ? new Promise(resolve => { unblock = () => resolve(serve(url)) }) : normal(url, opts)
    const waiting = renderer.load('resident-03-marina-runner')
    await nextTurn()
    assert.ok(unblock)
    for (const replace of [true, false]) {
      const pending = await drop()
      const bytes = shipped()
      pending.finish(bytes)
      await nextTurn()
      assert.ok(bytes.byteLength > 0 && info()?.clipAliases.carEnter === undefined)
      let oldClip
      if (replace && globalThis.gc) {
        assert.equal(renderer.claim({ avatar: 'style-c', at: [0,0,0], seed: 78, yaw: 0 }), 'skinned')
        oldClip = new WeakRef(renderer.animOf(78).asset.clips[0])
      }
      if (replace) await renderer.loadBuffer('style-c', legacy.slice(0))
      else renderer.unload('style-c')
      check(bytes.byteLength === 0, `queued donor detached immediately on ${replace ? 'replacement' : 'unload'}`)
      if (oldClip) {
        renderer.beginFrame([0, 0, 0], 1)
        await nextTurn()
        globalThis.gc()
        check(!oldClip.deref(), 'a stalled resident does not retain the replaced rig’s decoded clips')
      }
    }
    const deadline = new AbortController()
    const timeout = AbortSignal.timeout
    let expired
    try {
      AbortSignal.timeout = ms => ms === 15_000 ? deadline.signal : timeout(ms)
      expired = await drop()
    } finally { AbortSignal.timeout = timeout }
    const late = shipped()
    expired.finish(late)
    await nextTurn()
    assert.ok(late.byteLength > 0)
    deadline.abort(new DOMException('phone decode timed out', 'TimeoutError'))
    await nextTurn()
    check(!late.byteLength && /timed out/.test(renderer.stats().lastError),
      'the decode wait expires and frees donor bytes before the resident returns')
    unblock()
    await waiting
    await nextTurn()
    globalThis.fetch = normal
    check(info()?.clipAliases.carEnter === undefined && /timed out/.test(renderer.stats().lastError),
      'the expired download cannot publish when the queue resumes')
    const stale = await drop()
    const current = await drop()
    assert.ok(stale.signal.aborted && !current.signal.aborted)
    stale.finish(shipped())
    await nextTurn()
    check(info()?.clipAliases.carEnter === undefined && !renderer.stats().lastError,
      'a replaced avatar cancels its supplement and ignores a stale response')
    renderer.unload()
    current.finish(shipped())
    await nextTurn()
    check(current.signal.aborted && renderer.stats().loadedModels.length === 0 && !renderer.stats().lastError,
      'unloading during a supplemental request leaves no ghost avatar or error')
  } finally {
    globalThis.createImageBitmap = prevCreateBitmap
    globalThis.fetch = prevFetch
  }
}

// ── 2. hero-mesh.ts + street-mesh.ts idle car-type LRU eviction & GPU buffer/texture destruction ──
console.log('\n2. hero-mesh.ts + street-mesh.ts idle type LRU eviction & GPU destruction')
{
  const { device, stats } = createTrackingDevice()
  setHeroSurfaceMaskTier(true)
  const sampleHms = makeSyntheticHms1(256)
  const hmsBySha = new Map()
  const makeModel = (idx) => {
    const buf = sampleHms.slice(0)
    // Vary 1 texel so each car gets its own unique SHA-256 and distinct deviceAssets entry.
    new Uint8Array(buf)[buf.byteLength - 4] = idx
    const sha256 = createHash('sha256').update(new Uint8Array(buf)).digest('hex')
    hmsBySha.set(`${sha256}.hms`, buf)
    return {
      id: `phone_car_${idx}`,
      size: [4, 4, 4],
      looks: [{ size: [16, 16, 16], per: 4, low: [0, 0, 0] }],
      variants: [{ name: 'oem', paints: {} }],
      motor: { front: 0, feet: [[0, 0, 0], [1, 0, 0], [0, 0, 1], [1, 0, 1]] },
      heroMesh: {
        version: 1,
        url: `${sha256}.hms`,
        sha256,
        byteLength: buf.byteLength,
      },
      heroRestBox: { size: [16, 16, 16], per: 4, low: [0, 0, 0] },
    }
  }

  const heroGet = async (url) => {
    const name = String(url).split('/').pop()
    const payload = hmsBySha.get(name)
    if (payload) {
      return new Response(payload.slice(0), { status: 200, headers: { 'content-type': 'application/octet-stream' } })
    }
    return new Response(null, { status: 404 })
  }

  try {
    check(PHONE_MAX_STREET_MESH_TYPES === 2, `PHONE_MAX_STREET_MESH_TYPES === 2 (got ${PHONE_MAX_STREET_MESH_TYPES})`)

    const heroRenderer = await createHeroRenderer(device, heroGet)
    const streetMesh = createStreetMesh({
      renderer: async () => heroRenderer,
      cars: new URL('http://localhost/cars/index.json'),
      primary: () => 0,
      cells: async () => new Uint16Array(64),
      body: () => new Uint16Array(64).fill(10 | (32 << 8)),
      maxTypes: PHONE_MAX_STREET_MESH_TYPES,
    })

    // Stream 9 distinct sleeping car models (pose -> drive past -> release), simulating driving through SF traffic variety.
    const waitReady = async (m) => {
      for (let t = 0; t < 200; t++) {
        if (streetMesh.type(m, 0)) return true
        await new Promise((r) => setTimeout(r, 10))
      }
      return false
    }

    let bytesAt5 = 0
    for (let i = 0; i < 9; i++) {
      const m = makeModel(i)
      const ok = await waitReady(m)
      assert.ok(ok, `street car model ${m.id} loaded`)
      const posed = streetMesh.pose(1000 + i, m, 0, [i * 200, 0, 0], [0, 0, 0, 1], [0, 0, 0, 0])
      assert.ok(posed, `street car model ${m.id} posed`)
      streetMesh.release(1000 + i)
      if (i === PHONE_MAX_STREET_MESH_TYPES - 1) bytesAt5 = stats().liveGpuBytes
    }

    const st = stats()
    const cachedAssets = heroCacheStats(device)

    check(streetMesh.typeCount <= PHONE_MAX_STREET_MESH_TYPES,
      `street-mesh cached types bounded <= ${PHONE_MAX_STREET_MESH_TYPES} (got ${streetMesh.typeCount} after 9 models)`)
    check(cachedAssets.length <= PHONE_MAX_STREET_MESH_TYPES,
      `hero-mesh deviceAssets cache dropped evicted types to <= ${PHONE_MAX_STREET_MESH_TYPES} (got ${cachedAssets.length})`)
    check(st.destroyedTextures >= 4 && st.destroyedBuffers >= 12,
      `evicted car types destroy GPU atlas textures & geometry buffers (destroyedTextures=${st.destroyedTextures}, destroyedBuffers=${st.destroyedBuffers})`)
    check(st.liveGpuBytes <= bytesAt5 + 64 * 1024,
      `live street/hero GPU VRAM stays flat after reaching ${PHONE_MAX_STREET_MESH_TYPES}-type cap (${(bytesAt5 / MB).toFixed(2)} -> ${(st.liveGpuBytes / MB).toFixed(2)} MB across 9 models)`)

    streetMesh.clear()

    // 2b. Strict active-type ceiling + HMS1 payload ArrayBuffer release (#544):
    // When 5 types are actively posed (not released), demanding a 6th/7th type must NOT load past the 5-type cap,
    // and raw fetched HMS1 ArrayBuffers must be detached immediately after GPU upload.
    const fetchedHmsPayloads = []
    const trackingHeroGet = async (url) => {
      const name = String(url).split('/').pop()
      const payload = hmsBySha.get(name)
      if (payload) {
        const copy = payload.slice(0)
        fetchedHmsPayloads.push(copy)
        return { ok: true, status: 200, arrayBuffer: async () => copy }
      }
      return new Response(null, { status: 404 })
    }
    const { device: activeDev, stats: activeStats } = createTrackingDevice()
    const activeHero = await createHeroRenderer(activeDev, trackingHeroGet)
    const activeStreet = createStreetMesh({
      renderer: async () => activeHero,
      cars: new URL('http://localhost/cars/index.json'),
      primary: () => 0,
      cells: async () => new Uint16Array(64),
      body: () => new Uint16Array(64).fill(10 | (32 << 8)),
      maxTypes: PHONE_MAX_STREET_MESH_TYPES,
    })
    const activeModels = Array.from({ length: 7 }, (_, i) => makeModel(40 + i))
    for (let i = 0; i < PHONE_MAX_STREET_MESH_TYPES; i++) {
      const m = activeModels[i]
      let ready = false
      for (let t = 0; t < 200 && !ready; t++) {
        ready = Boolean(activeStreet.type(m, 0))
        if (!ready) await new Promise((r) => setTimeout(r, 10))
      }
      assert.ok(ready, `active model ${m.id} loaded`)
      assert.ok(activeStreet.pose(2000 + i, m, 0, [i * 20, 0, 0], [0, 0, 0, 1], [0, 0, 0, 0]), `active model ${m.id} posed`)
    }
    // Now demand 2 more distinct models while all cap slots are actively worn: must refuse rather than exceed cap!
    for (let t = 0; t < 20; t++) {
      activeStreet.type(activeModels[PHONE_MAX_STREET_MESH_TYPES], 0)
      activeStreet.type(activeModels[PHONE_MAX_STREET_MESH_TYPES + 1], 0)
      await new Promise((r) => setTimeout(r, 5))
    }
    const liveAtlasesAtFull = (activeStats().texturesByLabel.get('hero-atlas') ?? []).filter((t) => !t.destroyed).length
    check(activeStreet.typeCount === PHONE_MAX_STREET_MESH_TYPES && liveAtlasesAtFull === PHONE_MAX_STREET_MESH_TYPES,
      `active ${PHONE_MAX_STREET_MESH_TYPES}-type cap refuses extra simultaneous hero types (typeCount=${activeStreet.typeCount}, liveAtlases=${liveAtlasesAtFull})`)
    const detachedHms = fetchedHmsPayloads.filter((b) => b.byteLength === 0).length
    check(detachedHms === fetchedHmsPayloads.length && fetchedHmsPayloads.length === PHONE_MAX_STREET_MESH_TYPES,
      `raw HMS1 payload ArrayBuffers detached immediately after GPU upload (${detachedHms}/${fetchedHmsPayloads.length})`)
    // Releasing one active car immediately frees a slot for the next model and destroys the evicted GPU assets.
    activeStreet.release(2000)
    let nextReady = false
    for (let t = 0; t < 200 && !nextReady; t++) {
      nextReady = Boolean(activeStreet.type(activeModels[PHONE_MAX_STREET_MESH_TYPES], 0))
      if (!nextReady) await new Promise((r) => setTimeout(r, 10))
    }
    const liveAtlasesAfterSwap = (activeStats().texturesByLabel.get('hero-atlas') ?? []).filter((t) => !t.destroyed).length
    check(nextReady && activeStreet.typeCount <= PHONE_MAX_STREET_MESH_TYPES && liveAtlasesAfterSwap <= PHONE_MAX_STREET_MESH_TYPES,
      `releasing an active car admits next model while keeping live GPU types <= ${PHONE_MAX_STREET_MESH_TYPES} (liveAtlases=${liveAtlasesAfterSwap})`)
    activeStreet.clear()
    activeHero.destroy()

    // 2c. P0 HMS1 upload + render + post-upload query regression gate (#544):
    // Proves `prepareAssetPaced` / `uploadPreparedAsset` uploads full non-zero `hero-vertices` and `hero-indices`
    // (failing with 0-byte hero-vertices on commit 7e6e6c313 where `encodeBackingDepth` aliased `occluded`),
    // records non-zero `pass.drawIndexed(n)` in both range and opaque-glass merged draw paths, AND keeps
    // `skin.lampSources`, `skin.pick`, `heroWindscreenFrit`, and `heroDoorFLHinge` working after payload detach.
    {
      const toF16 = (val) => {
        const f32 = new Float32Array([val])
        const bits = new Uint32Array(f32.buffer)[0]
        const sign = (bits >>> 16) & 0x8000
        const exp = ((bits >>> 23) & 0xff) - 127 + 15
        const mant = (bits >>> 13) & 0x03ff
        if (exp <= 0) return sign
        if (exp >= 31) return sign | 0x7c00
        return sign | (exp << 10) | mant
      }
      // Multi-part HMS1 car: body paint, >=36 raked windscreen glass verts (>=16 center), >=9 DOOR_FL verts, and headlamp lens.
      const verts = [
        // Range 0: body paint (layer=0, sub=0, part=BODY)
        { p: [60, 20, 40], n: [0, 0, 1], uv: [0.1, 0.1], layer: HERO_LAYER_ID.PAINT, sub: 0, part: HERO_PART_ID.BODY },
        { p: [120, 20, 40], n: [0, 0, 1], uv: [0.5, 0.1], layer: HERO_LAYER_ID.PAINT, sub: 0, part: HERO_PART_ID.BODY },
        { p: [90, 42, 40], n: [0, 0, 1], uv: [0.3, 0.5], layer: HERO_LAYER_ID.PAINT, sub: 0, part: HERO_PART_ID.BODY },
      ]
      const glassStart = verts.length
      // 12 windscreen triangles (36 verts): spans z=20..60 (center band z=28..52 has >=18 verts) and y=30..52, x=96..126.
      for (let t = 0; t < 12; t++) {
        const zBase = 24 + (t % 4) * 10
        const yBase = 32 + Math.floor(t / 4) * 6
        const xBase = 122 - Math.floor(t / 4) * 8
        verts.push(
          { p: [xBase, yBase, zBase], n: [0.6, 0.8, 0], uv: [0.1, 0.1], layer: HERO_LAYER_ID.GLASS, sub: 0, part: HERO_PART_ID.BODY },
          { p: [xBase, yBase, zBase + 6], n: [0.6, 0.8, 0], uv: [0.5, 0.1], layer: HERO_LAYER_ID.GLASS, sub: 0, part: HERO_PART_ID.BODY },
          { p: [xBase - 6, yBase + 6, zBase + 3], n: [0.6, 0.8, 0], uv: [0.3, 0.5], layer: HERO_LAYER_ID.GLASS, sub: 0, part: HERO_PART_ID.BODY },
        )
      }
      const glassCount = verts.length - glassStart
      const doorStart = verts.length
      // 3 DOOR_FL triangles (9 verts >= 8 threshold).
      for (let t = 0; t < 3; t++) {
        const x0 = 80 + t * 12
        verts.push(
          { p: [x0, 14, 2], n: [0, 0, -1], uv: [0.1, 0.1], layer: HERO_LAYER_ID.PAINT, sub: 0, part: HERO_PART_ID.DOOR_FL },
          { p: [x0 + 14, 14, 2], n: [0, 0, -1], uv: [0.6, 0.1], layer: HERO_LAYER_ID.PAINT, sub: 0, part: HERO_PART_ID.DOOR_FL },
          { p: [x0 + 12, 34, 4], n: [0, 0, -1], uv: [0.6, 0.6], layer: HERO_LAYER_ID.PAINT, sub: 0, part: HERO_PART_ID.DOOR_FL },
        )
      }
      const doorCount = verts.length - doorStart
      const lampStart = verts.length
      verts.push(
        { p: [180, 22, 14], n: [1, 0, 0], uv: [0.1, 0.1], layer: HERO_LAYER_ID.LAMP, sub: HERO_SUBROLES.LAMP.FL, part: HERO_PART_ID.LAMPS_FRONT },
        { p: [180, 22, 26], n: [1, 0, 0], uv: [0.8, 0.1], layer: HERO_LAYER_ID.LAMP, sub: HERO_SUBROLES.LAMP.FL, part: HERO_PART_ID.LAMPS_FRONT },
        { p: [180, 30, 20], n: [1, 0, 0], uv: [0.4, 0.8], layer: HERO_LAYER_ID.LAMP, sub: HERO_SUBROLES.LAMP.FL, part: HERO_PART_ID.LAMPS_FRONT },
      )
      const vCount = verts.length, iCount = verts.length, rCount = 4, atlasSide = 128
      const vOff = 32 + rCount * 16, iOff = vOff + vCount * 20, iEnd = iOff + iCount * 2, aOff = (iEnd + 3) & ~3
      const hms = new ArrayBuffer(aOff + atlasSide * atlasSide * 4)
      const dv = new DataView(hms), u8 = new Uint8Array(hms)
      dv.setUint32(0, 0x31534d48, true); dv.setUint32(4, hms.byteLength, true)
      dv.setUint32(8, vCount, true); dv.setUint32(12, iCount, true); dv.setUint32(16, rCount, true)
      dv.setUint32(20, atlasSide, true); dv.setUint32(24, atlasSide, true); dv.setUint32(28, 0, true)
      const rangeDefs = [
        [0, 3, HERO_LAYER_ID.PAINT, 0],
        [glassStart, glassCount, HERO_LAYER_ID.GLASS, 0],
        [doorStart, doorCount, HERO_LAYER_ID.PAINT, 0],
        [lampStart, 3, HERO_LAYER_ID.LAMP, HERO_SUBROLES.LAMP.FL],
      ]
      for (let r = 0; r < rCount; r++) {
        const o = 32 + r * 16
        dv.setUint32(o, rangeDefs[r][0], true); dv.setUint32(o + 4, rangeDefs[r][1], true)
        dv.setUint32(o + 8, rangeDefs[r][2], true); dv.setUint32(o + 12, rangeDefs[r][3], true)
      }
      for (let i = 0; i < vCount; i++) {
        const vt = verts[i], o = vOff + i * 20
        const [nx0, ny0, nz0] = vt.n
        const l1 = Math.abs(nx0) + Math.abs(ny0) + Math.abs(nz0) || 1
        let ox = nx0 / l1, oy = ny0 / l1
        if (nz0 < 0) [ox, oy] = [(1 - Math.abs(oy)) * Math.sign(ox || 1), (1 - Math.abs(ox)) * Math.sign(oy || 1)]
        dv.setUint16(o, toF16(vt.p[0]), true); dv.setUint16(o + 2, toF16(vt.p[1]), true); dv.setUint16(o + 4, toF16(vt.p[2]), true)
        dv.setUint16(o + 6, 0x3c00, true)
        dv.setInt16(o + 8, Math.round(ox * 32767), true); dv.setInt16(o + 10, Math.round(oy * 32767), true)
        dv.setUint16(o + 12, Math.round(vt.uv[0] * 65535), true); dv.setUint16(o + 14, Math.round(vt.uv[1] * 65535), true)
        u8[o + 16] = vt.layer; u8[o + 17] = 1; u8[o + 18] = vt.sub; u8[o + 19] = vt.part
        dv.setUint16(iOff + i * 2, i, true)
      }
      const hmsSha = createHash('sha256').update(new Uint8Array(hms)).digest('hex')
      let fetchedPayload = null
      const { device: regDev, stats: regStats } = createTrackingDevice()
      const regRenderer = await createHeroRenderer(regDev, async () => {
        fetchedPayload = hms.slice(0)
        return { ok: true, status: 200, arrayBuffer: async () => fetchedPayload }
      }, 'rgba16float')
      const regSize = [184, 60, 80]
      const regSkin = await regRenderer.loadSkin('reg-car', 1, {
        descriptor: { version: 1, url: 'reg-car.hms', sha256: hmsSha, byteLength: hms.byteLength },
        baseline: { size: [46, 15, 20], kinds: new Uint16Array(46 * 15 * 20).fill(10 | (32 << 8)), restSize: regSize, per: 4, origin: [0, 0, 0] },
      })
      const expVertBytes = vCount * 20
      const expIdxBytes = aOff - iOff
      const vBufs = regStats().buffersByLabel.get('hero-vertices') ?? []
      const vWrites = regStats().writesByLabel.get('hero-vertices') ?? []
      check(fetchedPayload && fetchedPayload.byteLength === 0,
        `HMS1 raw payload detached after upload (byteLength=${fetchedPayload?.byteLength})`)
      check(regSkin.bytes.vertices === expVertBytes && vBufs[0]?.size === expVertBytes && vWrites[0] === expVertBytes,
        `HMS1 hero-vertices GPU buffer uploaded intact (${regSkin.bytes.vertices}/${expVertBytes} B, writeBuffer=${vWrites[0]} B)`)
      check(regSkin.bytes.indices === expIdxBytes && expIdxBytes > 0,
        `HMS1 hero-indices GPU buffer uploaded intact (${regSkin.bytes.indices}/${expIdxBytes} B)`)
      // Exercise drawIndexed via both per-range and opaque-glass merged draw paths.
      const dummyBuf = regDev.createBuffer({ label: 'reg-dummy', size: 64, usage: GPUBufferUsage.UNIFORM })
      const dummyTex = regDev.createTexture({ label: 'reg-tex', size: [1, 1], format: 'rgba16float', usage: GPUTextureUsage.TEXTURE_BINDING })
      const dummyView = dummyTex.createView()
      const dummySampler = regDev.createSampler({})
      const idMat = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]
      const heroView = {
        vp: idMat, eye: [90, 30, 120], sun: [0.3, 0.9, 0.2, 1], sunColour: [1, 1, 1, 1],
        ambient: [0.2, 0.2, 0.2, 1], tubeAnchor: [0, 0, 0], tubeLights: dummyBuf, knobs: dummyBuf,
        lighting: { globals: dummyBuf, sunMap: dummyView, localLights: dummyBuf, skyView: dummyView, skySampler: dummySampler, skySh: dummyBuf },
      }
      const heroTarget = { format: 'rgba16float', width: 390, height: 844 }
      const heroTemporal = { ndcJitter: [0, 0], prevVP: idMat, writeVelocity: false, main: true }
      const drawCounts = []
      const fakePass = {
        setPipeline() {}, setBindGroup() {}, setVertexBuffer() {}, setIndexBuffer() {},
        drawIndexed(n) { drawCounts.push(n) }, draw() {},
      }
      const inst = { skin: regSkin, worldMat: idMat, tint: [0.8, 0.1, 0.1], opaqueGlass: false }
      const frameRange = regRenderer.prepare(heroView, heroTarget, heroTemporal, [inst])
      frameRange.recordOpaque(fakePass)
      frameRange.recordGlass(fakePass)
      frameRange.discard()
      // Allow background prewarm of merged whole-mesh pipeline to settle, then verify merged drawIndexed(iCount).
      await new Promise((r) => setTimeout(r, 10))
      const frameWhole = regRenderer.prepare(heroView, heroTarget, heroTemporal, [{ ...inst, opaqueGlass: true }])
      frameWhole.recordOpaque(fakePass)
      frameWhole.discard()
      dummyTex.destroy()
      dummyBuf.destroy()
      check(drawCounts.length >= 2 && drawCounts.every((n) => n > 0) && drawCounts.includes(iCount),
        `HMS1 drawIndexed emits non-zero index counts in range & merged paths (counts=${JSON.stringify(drawCounts)})`)
      // Exercise post-upload CPU queries (`lampSources`, `pick`, `heroWindscreenFrit`, `heroDoorFLHinge`).
      const lamps = regSkin.lampSources
      const hit = regSkin.pick(inst, [90, 28, 100], [0, 0, -1], 200)
      const decodedCopy = decodeMesh(hms.slice(0))
      const frit = heroWindscreenFrit(decodedCopy, regSize, false, false)
      const hinge = heroDoorFLHinge(decodedCopy, regSize, false, false)
      check(lamps.length >= 1, `post-upload skin.lampSources resolves headlamp (${lamps.length})`)
      check(Boolean(hit && hit.distanceCells > 0 && hit.triangle === 0),
        `post-upload skin.pick hits HMS1 body triangle (dist=${hit?.distanceCells?.toFixed(1)}, tri=${hit?.triangle})`)
      check(Boolean(frit && Number.isFinite(frit.yFoot) && frit.yHeader > frit.yFoot),
        `heroWindscreenFrit resolves windscreen bounds cleanly (${JSON.stringify(frit)})`)
      check(Boolean(hinge && hinge[0] > 100),
        `heroDoorFLHinge resolves DOOR_FL pivot cleanly (${JSON.stringify(hinge)})`)
      regSkin.release()
      regRenderer.destroy()
    }

    // 2d. Combined phone hero-surface-mask cap (player hero car + street-mesh <= 4 total) & serialized phone loads (#544):
    {
      const prevCreateBitmap = globalThis.createImageBitmap
      const prevOffscreen = globalThis.OffscreenCanvas
      globalThis.createImageBitmap = async () => ({ width: 256, height: 256, close() {} })
      globalThis.OffscreenCanvas = class MockOffscreen {
        constructor(w, h) { this.w = w; this.h = h }
        getContext() {
          return {
            drawImage() {},
            getImageData: () => ({ data: new Uint8ClampedArray(this.w * this.h * 4) }),
          }
        }
      }
      try {
        const { device: maskDev, stats: maskStats } = createTrackingDevice()
        const maskBytesByUrl = new Map()
        const hmsBytesByUrl = new Map()
        let inFlight = 0, maxInFlight = 0
        const makeMaskedModel = (idx) => {
          const buf = sampleHms.slice(0)
          new Uint8Array(buf)[buf.byteLength - 4] = 100 + idx
          const sha256 = createHash('sha256').update(new Uint8Array(buf)).digest('hex')
          const maskBuf = new ArrayBuffer(64)
          new Uint8Array(maskBuf)[0] = idx + 1
          const maskSha = createHash('sha256').update(new Uint8Array(maskBuf)).digest('hex')
          hmsBytesByUrl.set(`${sha256}.hms`, buf)
          maskBytesByUrl.set(`${maskSha}.png`, maskBuf)
          return {
            id: `masked_car_${idx}`,
            size: [4, 4, 4],
            looks: [{ size: [16, 16, 16], per: 4, low: [0, 0, 0] }],
            variants: [{ name: 'oem', paints: {} }],
            motor: { front: 0, feet: [[0, 0, 0], [1, 0, 0], [0, 0, 1], [1, 0, 1]] },
            heroMesh: {
              version: 1,
              url: `${sha256}.hms`,
              sha256,
              byteLength: buf.byteLength,
            },
            heroSurfaceMask: { url: `${maskSha}.png`, sha256: maskSha, byteLength: maskBuf.byteLength, side: 256 },
            heroRestBox: { size: [16, 16, 16], per: 4, low: [0, 0, 0] },
          }
        }
        const maskHeroGet = async (url) => {
          const name = String(url).split('/').pop()
          const isHms = name.endsWith('.hms')
          if (isHms) { inFlight++; if (inFlight > maxInFlight) maxInFlight = inFlight }
          await new Promise((r) => setTimeout(r, 8))
          const payload = isHms ? hmsBytesByUrl.get(name) : maskBytesByUrl.get(name)
          if (isHms) inFlight--
          if (payload) return { ok: true, status: 200, arrayBuffer: async () => payload.slice(0) }
          return new Response(null, { status: 404 })
        }
        const maskRenderer = await createHeroRenderer(maskDev, maskHeroGet)
        // Player's own awake hero car holds 1 external `hero-surface-mask` texture.
        const playerModel = makeMaskedModel(0)
        const playerSkin = await maskRenderer.loadSkin('player-car', 1, {
          descriptor: { version: 1, url: playerModel.heroMesh.url, sha256: playerModel.heroMesh.sha256, byteLength: playerModel.heroMesh.byteLength },
          surfaceMask: playerModel.heroSurfaceMask,
          baseline: { size: [4, 4, 4], kinds: new Uint16Array(64).fill(1), restSize: [16, 16, 16], per: 4, origin: [0, 0, 0] },
        })
        const maskStreet = createStreetMesh({
          renderer: async () => maskRenderer,
          cars: new URL('http://localhost/cars/index.json'),
          primary: () => 0,
          cells: async () => new Uint16Array(64),
          body: () => new Uint16Array(64).fill(10 | (32 << 8)),
          maxTypes: PHONE_MAX_STREET_MESH_TYPES,
        })
        const streetModels = Array.from({ length: 5 }, (_, i) => makeMaskedModel(i + 1))
        for (let i = 0; i < 5; i++) {
          let ready = false
          for (let t = 0; t < 150 && !ready; t++) {
            ready = Boolean(maskStreet.type(streetModels[i], 0))
            if (!ready) await new Promise((r) => setTimeout(r, 10))
          }
          if (ready) maskStreet.pose(5000 + i, streetModels[i], 0, [i * 20, 0, 0], [0, 0, 0, 1], [0, 0, 0, 0])
        }
        const liveMasks = (maskStats().texturesByLabel.get('hero-surface-mask') ?? []).filter((t) => !t.destroyed).length
        check(liveMasks === PHONE_MAX_STREET_MESH_TYPES && maskRenderer.surfaceMaskKeys().size === PHONE_MAX_STREET_MESH_TYPES && maskStreet.typeCount === PHONE_MAX_STREET_MESH_TYPES - 1,
          `combined player (1) + street (${maskStreet.typeCount}) hero-surface-mask textures capped at ${PHONE_MAX_STREET_MESH_TYPES} on phone (liveMasks=${liveMasks}, keys=${maskRenderer.surfaceMaskKeys().size})`)
        // Verify phone street-mesh skips subMeshes & lod1 (1 hero-vertices + 1 hero-atlas per sleeping model)
        // AND actively evicts LRU sleeping types when a 2nd external awake car arrives (#544 Wave 7C-2).
        const richModel = makeMaskedModel(9)
        richModel.heroMeshLod1 = { ...richModel.heroMesh }
        richModel.heroSubMeshes = [
          { slot: 'cockpit', id: 'cockpit-0', descriptor: { ...richModel.heroMesh } },
          { slot: 'engineBay', id: 'engine-0', descriptor: { ...richModel.heroMesh } },
        ]
        maskStreet.clear()
        let richReady = false
        for (let t = 0; t < 150 && !richReady; t++) {
          richReady = Boolean(maskStreet.type(richModel, 0))
          if (!richReady) await new Promise((r) => setTimeout(r, 10))
        }
        const liveHeroVertsAfterRich = (maskStats().buffersByLabel.get('hero-vertices') ?? []).filter((b) => !b.destroyed).length
        const liveHeroAtlasesAfterRich = (maskStats().texturesByLabel.get('hero-atlas') ?? []).filter((t) => !t.destroyed).length
        check(richReady && liveHeroVertsAfterRich === 2 && liveHeroAtlasesAfterRich === 2,
          `phone street-mesh skips subMeshes & lod1 so player (1) + sleeping model (1) stay at 2 hero-vertices & 2 hero-atlas (verts=${liveHeroVertsAfterRich}, atlases=${liveHeroAtlasesAfterRich})`)
        maskStreet.pose(5999, richModel, 0, [0, 0, 0], [0, 0, 0, 1], [0, 0, 0, 0])
        // A 2nd awake external car arrives -> effectiveTypeCap drops to 0 -> active sleeping car evicted back to voxels.
        const awakeModel2 = makeMaskedModel(10)
        const awakeSkin2 = await maskRenderer.loadSkin('awake-car-2', 1, {
          descriptor: { version: 1, url: awakeModel2.heroMesh.url, sha256: awakeModel2.heroMesh.sha256, byteLength: awakeModel2.heroMesh.byteLength },
          surfaceMask: awakeModel2.heroSurfaceMask,
          baseline: { size: [4, 4, 4], kinds: new Uint16Array(64).fill(1), restSize: [16, 16, 16], per: 4, origin: [0, 0, 0] },
        })
        maskStreet.type(streetModels[0], 0)
        const liveMasksAfterAwake2 = (maskStats().texturesByLabel.get('hero-surface-mask') ?? []).filter((t) => !t.destroyed).length
        check(maskStreet.typeCount === 0 && liveMasksAfterAwake2 === PHONE_MAX_STREET_MESH_TYPES,
          `street-mesh actively evicts sleeping hero type when external awake cars fill cap (streetTypes=${maskStreet.typeCount}, liveMasks=${liveMasksAfterAwake2})`)
        awakeSkin2.release()
        maskStreet.clear()
        // Verify concurrent hero loadSkin calls serialize on phone (max 1 HMS1 fetch in flight).
        maxInFlight = 0
        const concModels = Array.from({ length: 3 }, (_, i) => makeMaskedModel(20 + i))
        const concSkins = await Promise.all(concModels.map((cm, i) => maskRenderer.loadSkin(`conc-${i}`, 1, {
          descriptor: { version: 1, url: cm.heroMesh.url, sha256: cm.heroMesh.sha256, byteLength: cm.heroMesh.byteLength },
          baseline: { size: [4, 4, 4], kinds: new Uint16Array(64).fill(1), restSize: [16, 16, 16], per: 4, origin: [0, 0, 0] },
        })))
        check(maxInFlight === 1, `phone hero-mesh acquire serializes concurrent HMS1 fetches (maxInFlight=${maxInFlight})`)
        for (const s of concSkins) s.release()
        playerSkin.release()
        maskRenderer.destroy()
      } finally {
        globalThis.createImageBitmap = prevCreateBitmap
        globalThis.OffscreenCanvas = prevOffscreen
      }
    }

    // A camera standing still with more types in range than the cap: prewarms must settle, not reload one another.
    let loads = 0
    const capped = createStreetMesh({
      renderer: async () => heroRenderer,
      cars: new URL('http://localhost/cars/index.json'),
      primary: () => 0,
      cells: async () => new Uint16Array(64),
      body: () => { loads++; return new Uint16Array(64).fill(10 | (32 << 8)) },
      maxTypes: 1,
    })
    const [a, b] = [makeModel(20), makeModel(21)]
    for (let t = 0; t < 30; t++) {
      capped.warm(a, 0)
      capped.warm(b, 0)
      await new Promise((r) => setTimeout(r, 10))
    }
    check(loads <= 2 && capped.typeCount === 1,
      `prewarming 2 types past a cap of 1 settles instead of reloading (body reads=${loads}, cached=${capped.typeCount})`)
    let demanded = false
    for (let t = 0; t < 200 && !demanded; t++) {
      demanded = Boolean(capped.type(b, 0))
      if (!demanded) await new Promise((r) => setTimeout(r, 10))
    }
    check(demanded, 'a car that is drawn still loads its type when the prewarm cap is full')
    capped.clear()
    heroRenderer.destroy()
  } finally {
    setHeroSurfaceMaskTier(false)
  }
}

// ── 3. brotli.wasm trim() + brotli.ts phone idle worker teardown ──
console.log('\n3. brotli.wasm trim() scratch release & brotli-worker phone idle teardown')
{
  const wasmBytes = readFileSync(new URL('../../../engine/page/brotli.wasm', import.meta.url))
  const inst = new WebAssembly.Instance(new WebAssembly.Module(wasmBytes), {})
  const exports = inst.exports
  check(typeof exports.trim === 'function', 'brotli.wasm exports trim()')

  const plain = new Uint8Array(600_000)
  for (let i = 0; i < plain.length; i++) plain[i] = (i * 31 + (i >> 7)) & 255
  const compressed = new Uint8Array(brotliCompressSync(plain))
  const out1 = decodeWith(exports, compressed)
  const out2 = decodeWith(exports, compressed)
  check(out1.byteLength === plain.byteLength && out1[0] === plain[0] && out1[plain.length - 1] === plain[plain.length - 1]
      && out2.byteLength === plain.byteLength && out2[12345] === plain[12345],
    'decodeWith + trim() returns exact bytes across repeated >512 KiB decodes')

  // Verify idle worker termination + clean respawn on phone tier via mocked Worker + document.
  const prevDoc = globalThis.document
  const prevWorker = globalThis.Worker
  let spawned = 0
  let terminated = 0
  globalThis.document = {}
  globalThis.Worker = class MockBrotliWorker {
    constructor() {
      spawned++
      this.onmessage = null
      this.onerror = null
    }
    postMessage(msg) {
      queueMicrotask(() => {
        const res = decodeWith(exports, new Uint8Array(msg.buf))
        this.onmessage?.({ data: { id: msg.id, buf: res.buffer } })
      })
    }
    terminate() { terminated++ }
  }
  try {
    setBrotliIdleMs(25)
    const r1 = await decodeBrotli(compressed.slice().buffer)
    check(r1.byteLength === plain.byteLength && brotliWorkerActive() && spawned === 1,
      'decodeBrotli spawns worker and decodes payload on phone')
    await new Promise((r) => setTimeout(r, 80))
    check(!brotliWorkerActive() && terminated === 1,
      `idle brotli-worker terminated on phone (active=${brotliWorkerActive()}, terminated=${terminated})`)
    const r2 = await decodeBrotli(compressed.slice().buffer)
    check(r2.byteLength === plain.byteLength && spawned === 2,
      `brotli-worker cleanly respawns on next decode (spawned=${spawned})`)
    await new Promise((r) => setTimeout(r, 80))
    check(!brotliWorkerActive() && terminated === 2,
      `respawned brotli-worker also terminates once idle (terminated=${terminated})`)
  } finally {
    setBrotliIdleMs(0)
    globalThis.document = prevDoc
    globalThis.Worker = prevWorker
  }
}

// ── 4. worker.ts + world.ts phone tier propagation & 32 MiB recycle ceiling ──
console.log('\n4. worker.ts world_budget(2, 4, 0, 0) & world.ts phone worker URL + 32 MiB ceiling')
{
  const probe = `
    import { registerHooks } from 'node:module'
    const mem = new WebAssembly.Memory({ initial: 16 })
    const budgetCalls = []
    const fakeCore = {
      memory: mem,
      edits_room() { return 64 },
      fine_cells() {},
      fine_refused() { return 0 },
      sector_span() { return 0 },
      make_sector() { return 0 },
      make_finer() { return 0 },
      tree_words() { return 0 },
      world_budget(tier, keeps, maxBodies, maxFires) { budgetCalls.push([tier, keeps, maxBodies, maxFires]) },
    }
    registerHooks({
      resolve(specifier, context, nextResolve) {
        if (specifier === './bay.ts') return { url: 'vw-mock:bay', shortCircuit: true }
        return nextResolve(specifier, context)
      },
      load(url, context, nextLoad) {
        if (url === 'vw-mock:bay') {
          return {
            format: 'module',
            shortCircuit: true,
            source: 'export const open = async () => globalThis.__fakeCore; export const need = async () => true; export const dropped = () => {}; export const levels = () => []',
          }
        }
        return nextLoad(url, context)
      },
    })
    globalThis.__fakeCore = fakeCore
    globalThis.location = new URL('http://localhost/page/worker.ts?bay=1&wasm=1&tier=phone')
    globalThis.self = { onmessage: null, postMessage() {} }
    await import(${JSON.stringify(new URL('../../../engine/page/worker.ts', import.meta.url).href)})
    await new Promise((r) => setTimeout(r, 20))
    console.log(JSON.stringify({ budgetCalls }))
  `
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', probe], {
    cwd: new URL('../../../engine', import.meta.url),
    encoding: 'utf8',
    timeout: 15_000,
  })
  const { budgetCalls } = JSON.parse(out.trim().split('\n').at(-1))
  check(budgetCalls.length === 1 && budgetCalls[0][0] === 2 && budgetCalls[0][1] === 4,
    `worker.ts calls world_budget(2, 4, 0, 0) on ?tier=phone (got ${JSON.stringify(budgetCalls)})`)

  // Verify World spawns phone workers with &tier=phone and defaults maxWorkerWasmBytes to 32 MiB on phone.
  const prevWorker = globalThis.Worker
  const spawnedUrls = []
  globalThis.Worker = class SpyWorker {
    constructor(url) { spawnedUrls.push(String(url)) }
    postMessage() {}
    terminate() {}
  }
  const { device } = createTrackingDevice()
  try {
    const world = new World(device, { grid: [4, 4, 4], levels: 1, poolWords: 512, workers: 1 })
    check(spawnedUrls.length === 1 && spawnedUrls[0].includes('tier=phone'),
      `World.hire() forwards &tier=phone to sector worker URL (${spawnedUrls[0]})`)
    check(world.maxWorkerWasmBytes === (24 << 20),
      `World phone maxWorkerWasmBytes tightened to 24 MiB (got ${world.maxWorkerWasmBytes / MB} MiB)`)
    world.close?.()
    // The worker is told the tier the page resolved, not the one the hardware suggests (`?tier=tablet`, a saved choice).
    setBudgetTier('tablet')
    try {
      const tablet = new World(device, { grid: [4, 4, 4], levels: 1, poolWords: 512, workers: 1 })
      check(spawnedUrls.at(-1).includes('tier=tablet'),
        `World.hire() forwards the resolved tier to the sector worker (${spawnedUrls.at(-1)})`)
      tablet.close?.()
    } finally {
      setBudgetTier('phone')
    }
  } finally {
    globalThis.Worker = prevWorker
  }
}

// ── 5. walkin-interiors.ts phone shell cache cap ──
console.log('\n5. walkin-interiors.ts phone shell cache cap')
{
  const src = readFileSync(new URL('../../../engine/page/walkin-interiors.ts', import.meta.url), 'utf8')
  const match = src.match(/const SHELL_CACHE_BYTES\s*=\s*\(DEVICE === 'phone'\s*\?\s*(\d+)\s*:\s*\d+\)\s*\*\s*1024\s*\*\s*1024/)
  check(Boolean(match) && Number(match[1]) <= 2,
    `walkin-interiors phone SHELL_CACHE_BYTES <= 2 MiB (got ${match ? `${match[1]} MiB` : 'unmatched'})`)
}

// ── 6. wheels.ts + wheel-pack.ts phone GPU & CPU LRU eviction (`wheels-vbuf-l0` / `gpuPieces` bound) ──
console.log('\n6. wheels.ts + wheel-pack.ts phone GPU & CPU LRU eviction')
{
  const { device, stats } = createTrackingDevice()
  const mockBuf = device.createBuffer({ label: 'mock-lights', size: 64, usage: GPUBufferUsage.STORAGE })
  const createdByLabel = new Map()
  const origCreateBuffer = device.createBuffer.bind(device)
  device.createBuffer = (desc) => {
    const buf = origCreateBuffer(desc)
    const list = createdByLabel.get(buf.label) ?? []
    list.push(buf)
    createdByLabel.set(buf.label, list)
    return buf
  }
  const prevFetch = globalThis.fetch
  const makeSyntheticWhl1 = (wheelId) => {
    const mkLod = (n, lod) => ({
      vertices: new Float32Array(n * 15).fill(0.25),
      indices: new Uint16Array(Array.from({ length: n }, (_, i) => i)),
      indexFormat: 'uint16',
      vertexCount: n,
      indexCount: n,
      lod,
    })
    return encodeWheelPack(
      {
        version: 1,
        id: wheelId,
        source: 'procedural',
        rimShare: 0.62,
        spokeCount: 5,
        tread: 'rib',
        shoulder: 0.2,
        lettering: false,
        caliper: [0.6, 0.1, 0.1],
        cap: [0.3, 0.3, 0.3],
        finish: { kind: 'painted', metalness: 0.9, roughness: 0.25, clearcoat: 0.5 },
        levels: [
          { lod: 0, vertexCount: 36, indexCount: 36, indexFormat: 'uint16' },
          { lod: 1, vertexCount: 18, indexCount: 18, indexFormat: 'uint16' },
          { lod: 2, vertexCount: 9, indexCount: 9, indexFormat: 'uint16' },
        ],
      },
      [mkLod(36, 0), mkLod(18, 1), mkLod(9, 2)],
    )
  }

  try {
    check(PHONE_MAX_WHEEL_MESHES === 8, `PHONE_MAX_WHEEL_MESHES === 8 (got ${PHONE_MAX_WHEEL_MESHES})`)
    check(PHONE_MAX_WHEEL_PACKS === 8, `PHONE_MAX_WHEEL_PACKS === 8 (got ${PHONE_MAX_WHEEL_PACKS})`)
    clearWheelPackCache()
    setWheelPackCacheCap(PHONE_MAX_WHEEL_PACKS)

    const wh = await wheels(device, 'bgra8unorm', mockBuf, undefined, { maxMeshes: PHONE_MAX_WHEEL_MESHES })
    const eye = [0, 20, 0]
    const feet = [
      { at: [8, 0, 2], max: 3, steers: true, drives: false },
      { at: [8, 0, 18], max: 3, steers: true, drives: false },
      { at: [36, 0, 2], max: 3, steers: false, drives: true },
      { at: [36, 0, 18], max: 3, steers: false, drives: true },
    ]
    // Stream 16 distinct procedural wheel styles one car at a time (each car appears, drives away, next car arrives).
    for (let i = 0; i < 16; i++) {
      const look = { spokes: 5 + (i % 6), rim: [0.5 + i * 0.02, 0.52, 0.55], rimRatio: 0.52 + (i % 5) * 0.04 }
      wh.step(1 / 60, [{
        id: 100 + i,
        pos: [0, 0, 0],
        rot: [0, 0, 0, 1],
        size: [44, 16, 20],
        low: [0, 0, 0],
        bornLow: [0, 0, 0],
        bornCom: [22, 8, 10],
        front: 0,
        steerLimit: 0.5,
        topSpeed: 300,
        feet,
        look,
        hasFine: false,
      }], () => 0)
    }
    // Wait a microtask for `queue.onSubmittedWorkDone()` deferred `.destroy()` callbacks.
    await Promise.resolve()
    const liveL0 = (createdByLabel.get('wheels-vbuf-l0') ?? []).filter((b) => !b.destroyed).length
    const destroyedL0 = (createdByLabel.get('wheels-vbuf-l0') ?? []).filter((b) => b.destroyed).length
    check(liveL0 <= PHONE_MAX_WHEEL_MESHES,
      `live wheels-vbuf-l0 GPU buffers bounded <= ${PHONE_MAX_WHEEL_MESHES} (got ${liveL0} after 16 styles, destroyed=${destroyedL0})`)
    check(destroyedL0 >= 8 && stats().destroyedBuffers >= 48,
      `evicted wheel sets destroy all 6 LOD GPU buffers (destroyedL0=${destroyedL0}, totalDestroyedBuffers=${stats().destroyedBuffers})`)

    // Verify WHL1 pack loading does NOT eagerly upload unused `whl1:<id>` meshes, detaches raw downloaded buffers,
    // and enforces PHONE_MAX_WHEEL_PACKS CPU LRU eviction.
    const downloadedWhlBufs = []
    globalThis.fetch = async (url) => {
      const m = String(url).match(/([a-z0-9_-]+)\.bin/i)
      const id = m ? m[1] : 'wheel_fallback'
      const raw = makeSyntheticWhl1(id)
      const ab = raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength)
      downloadedWhlBufs.push(ab)
      return { ok: true, status: 200, arrayBuffer: async () => ab }
    }
    const vbufsBeforePack = (createdByLabel.get('wheels-vbuf-l0') ?? []).length
    const packIds = Array.from({ length: 12 }, (_, i) => `phone_whl_${i}`)
    for (const id of packIds) {
      const loaded = await loadWheelPack(id, { baseHref: 'http://localhost/' })
      assert.ok(loaded, `loaded WHL1 pack ${id}`)
    }
    const vbufsAfterPack = (createdByLabel.get('wheels-vbuf-l0') ?? []).length
    const livePacks = packIds.filter((id) => getCachedWheelPack(id) !== null).length
    const detachedWhl = downloadedWhlBufs.filter((b) => b.byteLength === 0).length
    check(vbufsAfterPack === vbufsBeforePack,
      `onWheelPackLoaded skips eager unused whl1:<id> GPU upload (vbufs ${vbufsBeforePack} -> ${vbufsAfterPack})`)
    check(livePacks <= PHONE_MAX_WHEEL_PACKS,
      `wheel-pack CPU LRU cache bounded <= ${PHONE_MAX_WHEEL_PACKS} (got ${livePacks} after 12 packs)`)
    check(detachedWhl === downloadedWhlBufs.length && downloadedWhlBufs.length === 12,
      `raw WHL1 ArrayBuffers detached immediately after decode (${detachedWhl}/${downloadedWhlBufs.length})`)
    clearWheelPackCache()
  } finally {
    globalThis.fetch = prevFetch
  }
}

// ── 7. World transient edit compaction (`w_edits` bounded), retired buffer release, & DEVICE tier parity ──
console.log('\n7. World transient edit compaction (w_edits bounded), retired buffer release, & DEVICE tier')
{
  const prevWorker = globalThis.Worker
  globalThis.Worker = class IdleSpyWorker {
    postMessage() {}
    terminate() {}
  }
  const { device } = createTrackingDevice()
  try {
    // Switching dynamically from desktop -> phone via setBudgetTier must apply phone World caps (`DEVICE === 'phone'`).
    setBudgetTier('desktop')
    const desktopWorld = new World(device, { grid: [4, 4, 4], levels: 1, poolWords: 512, workers: 1 })
    setBudgetTier('phone')
    const world = new World(device, { grid: [4, 4, 4], levels: 1, poolWords: 512, workers: 1 })
    check(desktopWorld.maxWorkerWasmBytes === Infinity && world.maxWorkerWasmBytes === (24 << 20),
      `World uses resolved DEVICE tier for maxWorkerWasmBytes (desktop=${desktopWorld.maxWorkerWasmBytes / MB} MiB, phone=${world.maxWorkerWasmBytes / MB} MiB)`)
    desktopWorld.close?.()

    world.update([0, 0, 0])
    world.setEditFocus(0, 0)
    const perm1 = ball(10, 10, 10, 2, 8)
    world.edit(perm1)
    const perm1Seq = world.editCount
    const retiredBuffers = []
    for (let i = 0; i < 400; i++) {
      const e = rows([i * 2, i * 2 + 1, 10, 10, 8], [i * 2, 10, 10, i * 2 + 1, 11, 11])
      e.transient = { id: i + 1, age: 0, serials: [i + 1], bytes: e.words.byteLength, box: e.box }
      retiredBuffers.push(e.words.buffer)
      world.edit(e)
    }
    const perm2 = ball(20, 10, 10, 2, 8)
    world.edit(perm2)
    const perm2Seq = world.editCount
    const seqBeforeRetire = world.editCount
    check(world.done().length === 402 && seqBeforeRetire === 402,
      `400 transient + 2 permanent edits recorded (done=${world.done().length}, editCount=${seqBeforeRetire})`)

    // Drive 2 km away -> all 400 transient edits retire and compact out of world.done() (`w_edits`).
    world.setEditFocus(20_000, 0)
    const afterDone = world.done()
    const detachedEdits = retiredBuffers.filter((b) => b.byteLength === 0).length
    check(afterDone.length === 2,
      `compacted retired transient edits out of w_edits (done.length 402 -> ${afterDone.length}; permanent edits kept)`)
    check(detachedEdits === retiredBuffers.length,
      `retired transient edit words buffers detached immediately (${detachedEdits}/${retiredBuffers.length})`)
    check(world.editCount === seqBeforeRetire && world.hasLiveEdit(perm1Seq) && world.hasLiveEdit(perm2Seq) && !world.hasLiveEdit(perm1Seq + 1),
      `monotonic editCount & hasLiveEdit survive compaction (editCount=${world.editCount}, perm1=${world.hasLiveEdit(perm1Seq)}, retired=${world.hasLiveEdit(perm1Seq + 1)})`)

    // Pushing a new edit after compaction must still be visible via editsSince(seqBeforeRetire) for boards.ts.
    const perm3 = ball(20_000, 10, 0, 2, 8)
    world.edit(perm3)
    const since = world.editsSince(seqBeforeRetire)
    check(since.length === 1 && since[0] === perm3 && world.editCount === seqBeforeRetire + 1,
      `editsSince() still tracks new edits after compaction (since=${since.length}, editCount=${world.editCount})`)
    world.close?.()

    // Over budget, a distant edit can be pruned by its own `edit()` call, and the caller (`change()` in
    // physics-bridge.ts) still hands those words to the core afterwards: they must not be detached.
    const tight = new World(device, { grid: [4, 4, 4], levels: 1, poolWords: 512, workers: 1, maxEditsBytes: 40 })
    tight.update([0, 0, 0])
    const older = rows([20_000, 20_001, 10, 10, 8], [20_000, 10, 10, 20_001, 11, 11])
    const olderBuffer = older.words.buffer
    tight.edit(older)
    const mine = rows([20_010, 20_011, 10, 10, 8], [20_010, 10, 10, 20_011, 11, 11])
    const length = mine.words.length
    tight.edit(mine)
    check(tight.done()[1] !== mine && olderBuffer.byteLength === 0,
      `over-budget distant edits are pruned and older words released (older=${olderBuffer.byteLength} B)`)
    check(mine.words.length === length,
      `edit() leaves the caller's words attached when it prunes that same edit (${mine.words.length}/${length} words)`)
    tight.close?.()
  } finally {
    setBudgetTier('phone')
    globalThis.Worker = prevWorker
  }
}

// ── 8. World over-32-MiB worker recycle before askOnAnswer refill + mover.ts phone tier sync ──
console.log('\n8. World over-32-MiB recycle before refill & mover.ts phone tier sync')
{
  const prevWorker = globalThis.Worker
  const spawned = []
  globalThis.Worker = class RecycleSpyWorker {
    constructor(url) {
      this.url = String(url)
      this.onmessage = null
      this.onerror = null
      this.sent = []
      this.terminated = false
      spawned.push(this)
    }
    postMessage(msg) {
      if (msg?.tiles) { msg.tiles.close?.(); return }
      this.sent.push(msg)
    }
    terminate() { this.terminated = true }
  }
  const { device } = createTrackingDevice()
  try {
    // 1-worker phone setup with askOnAnswer enabled: continuous streaming where worker reports 29 MiB (> 24 MiB * 1.15 hard-over).
    const world = new World(device, {
      grid: [4, 4, 4],
      levels: 1,
      poolWords: 65_536,
      workers: 1,
      askOnAnswer: true,
      maxWorkerWasmBytes: 24 << 20,
      recycleCooldownMs: 10_000,
    })
    world.update([0, 0, 0])
    const w0 = spawned[0]
    assert.ok(w0.sent.length >= 1, 'initial worker received column asks')
    const initialSent = w0.sent.length
    // Answer the first ask reporting 29 MiB (> 24 MiB * 1.15 ceiling): maybeRecycle MUST fire BEFORE askOnAnswer refills w0!
    const first = w0.sent.shift()
    w0.onmessage({
      data: {
        id: first.id, level: first.level, sx: first.sx, sz: first.sz, y0: first.y0,
        sizes: new Uint32Array(first.y1 - first.y0 + 1), words: new Uint32Array(0),
        ms: 1, refused: 0, wasmBytes: 29 << 20,
      },
    })
    check(w0.sent.length === initialSent - 1,
      `over-24-MiB worker does NOT receive new askOnAnswer refill once retiring (remaining=${w0.sent.length})`)
    // Drain any remaining in-flight ask on w0 -> w0 terminates cleanly and a fresh worker takes over!
    while (w0.sent.length) {
      const m = w0.sent.shift()
      w0.onmessage({
        data: {
          id: m.id, level: m.level, sx: m.sx, sz: m.sz, y0: m.y0,
          sizes: new Uint32Array(m.y1 - m.y0 + 1), words: new Uint32Array(0),
          ms: 1, refused: 0, wasmBytes: 29 << 20,
        },
      })
    }
    check(w0.terminated === true && spawned.length === 2 && world.stats.crashed === 0,
      `1-worker phone recycles cleanly at 29 MiB with 0 crashes (terminated=${w0.terminated}, workers=${spawned.length}, crashed=${world.stats.crashed})`)
    // Immediately crossing hard-over (> 24 * 1.15 MiB) on the replacement worker recycles with zero cooldown wait!
    world.update([0, 0, 0])
    const w1 = spawned[1]
    while (w1.sent.length) {
      const m = w1.sent.shift()
      w1.onmessage({
        data: {
          id: m.id, level: m.level, sx: m.sx, sz: m.sz, y0: m.y0,
          sizes: new Uint32Array(m.y1 - m.y0 + 1), words: new Uint32Array(0),
          ms: 1, refused: 0, wasmBytes: 29 << 20,
        },
      })
    }
    check(w1.terminated === true && spawned.length === 3 && world.stats.crashed === 0,
      `hard-over (> 27.6 MiB) phone worker recycles immediately with zero cooldown wait (workers=${spawned.length})`)
    world.close?.()
  } finally {
    globalThis.Worker = prevWorker
  }

  // Verify mover.ts applies phone budget to its worker-local bay.ts (`HOLD.keep = [4,3,2]`, `DEVICE = 'phone'`)
  // even when spawned without desktop screen/touch globals, and physics-bridge forwards `&tier=`.
  const moverProbe = `
    import { registerHooks } from 'node:module'
    const mem = new WebAssembly.Memory({ initial: 16 })
    const budgetCalls = []
    const fakeCore = {
      memory: mem,
      world_budget(tier, keeps, maxBodies, maxFires) { budgetCalls.push([tier, keeps, maxBodies, maxFires]) },
      world_set_focus() {},
      world_page_retires_edits() {},
    }
    let bayState = null
    registerHooks({
      resolve(specifier, context, nextResolve) {
        if (specifier === './bay.ts') return { url: 'vw-mock:mover-bay', shortCircuit: true }
        return nextResolve(specifier, context)
      },
      load(url, context, nextLoad) {
        if (url === 'vw-mock:mover-bay') {
          return {
            format: 'module',
            shortCircuit: true,
            source: \`
              export const HOLD = { keep: [28, 12, 8], pageKeep: [28, 12, 8], bytes: 128 << 20 };
              export let DEVICE = 'desktop';
              export const BUDGETS = { phone: { keep: [4, 2, 1], pageKeep: [4, 1, 0], maxBodies: 48, maxFires: 1200 }, tablet: { keep: [8, 6, 4], pageKeep: [8, 4, 4], maxBodies: 64, maxFires: 1800 }, desktop: { keep: [28, 12, 8], pageKeep: [28, 12, 8], maxBodies: 128, maxFires: 4000 } };
              export const setBudgetTier = (t, keepMode) => { DEVICE = t === 'phone' ? 'phone' : 'desktop'; HOLD.keep = [...BUDGETS[t].keep]; HOLD.pageKeep = [...BUDGETS[t].pageKeep]; globalThis.__bayTier = { t, DEVICE, keep: HOLD.keep, keepMode }; return BUDGETS[t] };
              export const open = async () => globalThis.__fakeCore;
              export const levels = () => [{ size: 2500 }];
              export const owning = () => {};
              export const near = async () => true;
              export const need = async () => true;
              export const ground = () => 0;
              export const holds = () => true;
              export const setTaken = () => {};
              export const unpin = () => {};
              export const dropped = () => {};
            \`,
          }
        }
        return nextLoad(url, context)
      },
    })
    globalThis.__fakeCore = fakeCore
    globalThis.location = new URL('http://localhost/page/mover.ts?bay=1&tier=phone')
    globalThis.self = { onmessage: null, postMessage() {} }
    await import(${JSON.stringify(new URL('../../../engine/page/mover.ts', import.meta.url).href)})
    await new Promise((r) => setTimeout(r, 30))
    globalThis.self.onmessage?.({ data: { budget: { tier: 2, keeps: 16, maxBodies: 48, maxFires: 1200, pageRetiresEdits: true } } })
    await new Promise((r) => setTimeout(r, 30))
    console.log(JSON.stringify({ budgetCalls, bayTier: globalThis.__bayTier }))
  `
  const moverOut = execFileSync(process.execPath, ['--input-type=module', '-e', moverProbe], {
    cwd: new URL('../../../engine', import.meta.url),
    encoding: 'utf8',
    timeout: 15_000,
  })
  const { budgetCalls: moverBudgets, bayTier } = JSON.parse(moverOut.trim().split('\n').at(-1))
  check(bayTier?.t === 'phone' && bayTier?.DEVICE === 'phone' && JSON.stringify(bayTier?.keep) === '[4,2,1]' && bayTier?.keepMode === 'page',
    `mover.ts syncs worker-local bay.ts to phone tier & page keepMode (got ${JSON.stringify(bayTier)})`)
  check(moverBudgets.some((b) => b[0] === 2 && b[1] <= 16),
    `mover.ts invokes core.world_budget(2, ...) on phone budget (got ${JSON.stringify(moverBudgets)})`)
  const pbSrc = readFileSync(new URL('../places/sf/main/physics-bridge.ts', import.meta.url), 'utf8')
  check(pbSrc.includes('/mover.ts${BAY}${moverTierQuery()}`') && pbSrc.includes('/mover.ts${BAY}${tierQuery}`'),
    'physics-bridge.ts forwards resolved tier query param to both mover.ts and shadow mover worker URLs')
}

// ── 9. Phone jsPageBacking: stored.ts hands WebKit a live decoded body & bay.ts keeps phone tiles detachable ──
console.log('\n9. Phone jsPageBacking: stored.ts decoded .br body survives WebKit & bay.ts phone tile buffers')
{
  const prevFetch = globalThis.fetch
  const payload = new Uint8Array(64 * 1024)
  for (let i = 0; i < payload.length; i++) payload[i] = (i * 17) & 255
  const compressed = new Uint8Array(brotliCompressSync(payload))
  globalThis.fetch = async (url) => {
    if (String(url).endsWith('.br')) {
      return new Response(compressed, { status: 200, headers: { 'content-type': 'application/octet-stream' } })
    }
    return new Response(null, { status: 404 })
  }
  // Read as an iPhone reads it: WebKit's Response keeps the decoded buffer rather than copying it, so detaching that
  // buffer once the Response is made empties the body there (the 2026-12-11 phone loader stall, webkit-response.mjs).
  const restoreResponse = installWebKitResponse()
  try {
    const res = await fetchStored('http://localhost/bay/test-tile.bay')
    const got = new Uint8Array(await res.arrayBuffer())
    check(res.ok && got.byteLength === payload.byteLength && got[0] === payload[0] && got[got.length - 1] === payload[payload.length - 1],
      `fetchStored returns the exact Brotli-decoded bytes under WebKit's Response, which keeps its buffer (${got.byteLength} B)`)
  } finally {
    restoreResponse()
    globalThis.fetch = prevFetch
  }
  const baySrc = readFileSync(new URL('../../../engine/page/bay.ts', import.meta.url), 'utf8')
  check(baySrc.includes('function toStreamTileBuffer') && baySrc.includes("DEVICE === 'phone' ? buf : toShared(buf)"),
    'bay.ts keeps phone streamed tiles as detachable ArrayBuffers instead of un-detachable SharedArrayBuffers')
}

// ── 10. Wave 7B-1: storefront-sign-atlas rows cap, rewind phone budget, HeroHeat release, FineBuf/Nav/Mover caps ──
console.log('\n10. Wave 7B-1: phone storefront atlas rows, rewind budget, HeroHeat detach, and Wasm/Mover caps')
{
  // 10a. Storefront sign atlas supports explicit `rows` cap so phone uses 2 MB (8 rows) main + 1 MB (4 rows) interior
  // instead of 2 × 4 MB = 8 MB pinned step jump.
  const gpu = createTrackingDevice()
  gpu.device.createCommandEncoder = () => ({ beginRenderPass: () => ({ end() {} }), finish: () => ({}) })
  gpu.device.queue.submit = () => {}
  const mockPainter = { paint: async () => ({ close() {} }), destroy() {} }
  const mainSigns = await createStorefrontSigns(gpu.device, 'rgba16float', { rows: 8, painter: mockPainter })
  const walkinSigns = await createStorefrontSigns(gpu.device, 'rgba16float', { rows: 4, painter: mockPainter })
  const atlases = gpu.stats().texturesByLabel.get('storefront-sign-atlas') ?? []
  check(atlases.length === 2, `created 2 storefront-sign-atlas textures (got ${atlases.length})`)
  const mainAtlasBytes = atlases[0].width * atlases[0].height * 4
  const walkinAtlasBytes = atlases[1].width * atlases[1].height * 4
  check(mainAtlasBytes === 2 * 1024 * 1024, `phone neighborhood storefront-sign-atlas is 2.0 MB (${atlases[0].width}x${atlases[0].height}, got ${(mainAtlasBytes / 1048576).toFixed(2)} MB)`)
  check(walkinAtlasBytes === 1 * 1024 * 1024, `phone walkin storefront-sign-atlas is 1.0 MB (${atlases[1].width}x${atlases[1].height}, got ${(walkinAtlasBytes / 1048576).toFixed(2)} MB)`)
  mainSigns.destroy()
  walkinSigns.destroy()
  check(atlases.every((t) => t.destroyed), 'storefront-sign-atlas textures destroy cleanly on teardown')

  const walkinSrc = readFileSync(new URL('../../../engine/page/walkin-interiors.ts', import.meta.url), 'utf8')
  const neighSrc = readFileSync(new URL('../src/neighborhood.ts', import.meta.url), 'utf8')
  const farSrc = readFileSync(new URL('../../../engine/page/far.ts', import.meta.url), 'utf8')
  const glowSrc = readSource(new URL('../../../engine/page/glow.ts', import.meta.url), 'utf8')
  check(neighSrc.includes("rows: DEVICE === 'phone' ? 8 : undefined"), 'neighborhood.ts caps phone storefront-sign-atlas to 8 rows (2 MB)')
  check(walkinSrc.includes("DEVICE === 'phone' ? { rows: 4 }") && walkinSrc.includes('signsPass.destroy()'),
    'walkin-interiors.ts caps phone atlas to 4 rows (1 MB) and destroys signsPass when leaving storefronts')
  check(farSrc.includes('isPhone ? 7_500 : 30_000') && farSrc.includes('stationary ? 0.45 : 0.55'),
    'far.ts tightens phone unseenMaxD and moving unseenBudget so gpuFar plateaus early')
  check(glowSrc.includes('const lookAlloc = from.allocSize ?? from.size'),
    'glow.ts sizes look compute targets from allocSize to avoid reallocs across dynamic scale steps')

  // 10b. Rewind phone budget (4 MB vs 64 MB desktop) and ArrayBuffer detachment on eviction/forget.
  check(rewindBudgetBytes('phone') === 4e6 && rewindBudgetBytes('desktop') === 64e6,
    `rewindBudgetBytes caps phone at 4 MB vs 64 MB desktop (got phone=${rewindBudgetBytes('phone')}, desktop=${rewindBudgetBytes('desktop')})`)
  const rewindSrc = readFileSync(new URL('../../../engine/page/rewind.ts', import.meta.url), 'utf8')
  check(rewindSrc.includes('releaseEntry(gone)') && rewindSrc.includes('releaseBuffer(e.ids.buffer)'),
    'rewind.ts detaches evicted/popped/forgotten entry TypedArrays via releaseBuffer')

  // 10c. HeroHeat detaches backing buffers on lineage release, and hero-mesh caps phone carve recursion/slots/crashGrids.
  const heat = new HeroHeat([48, 24, 24], 1)
  heat.seedBlast(0)
  const rawHeatBuf = heat.values?.buffer
  check(rawHeatBuf && rawHeatBuf.byteLength > 0, `HeroHeat allocates backing buffer on blast (${rawHeatBuf?.byteLength ?? 0} B)`)
  heat.release()
  check(heat.values === undefined && rawHeatBuf.byteLength === 0,
    `HeroHeat.release() detaches backing ArrayBuffer immediately (byteLength=${rawHeatBuf.byteLength})`)
  const heroSrc = readFileSync(new URL('../../../engine/page/hero-mesh/occupancy.ts', import.meta.url), 'utf8') + readFileSync(new URL('../../../engine/page/hero-mesh/carve.ts', import.meta.url), 'utf8') + readFileSync(new URL('../../../engine/page/hero-mesh/renderer.ts', import.meta.url), 'utf8')
  check(heroSrc.includes("const carveSubDepth = DEVICE === 'phone' ? 2 : 5")
    && heroSrc.includes("const keepFrames = DEVICE === 'phone' ? 180 : 600")
    && heroSrc.includes("DEVICE === 'phone' && freeSlots.length >= 8"),
    'hero-mesh.ts bounds phone makeCarveCaps recursion, crashGrid retention, and freeSlots pool')

  // 10d. Phone Wasm, Mover, GPU pieces, and render-scale caps + live core.wasm FineBuf/Nav regression check (#544, #1613).
  check(JSON.stringify(BUDGETS.phone.keep) === '[2,1,1]' && JSON.stringify(BUDGETS.phone.pageKeep) === '[4,1,0]',
    `BUDGETS.phone lean maker pack LRU caps tightened (keep=${JSON.stringify(BUDGETS.phone.keep)}, pageKeep=${JSON.stringify(BUDGETS.phone.pageKeep)})`)
  check(BUDGETS.phone.mainKeeps === 4 && BUDGETS.phone.moverKeeps === 10 && WARM_TILES_PHONE === 2,
    `BUDGETS.phone.mainKeeps=4, moverKeeps=10, WARM_TILES_PHONE=2 (got main=${BUDGETS.phone.mainKeeps}, mover=${BUDGETS.phone.moverKeeps}, nav=${WARM_TILES_PHONE})`)
  check(BUDGETS.phone.maxRenderScale === BUDGETS.phone.qualityRenderScale && BUDGETS.phone.maxRenderScale <= 1.0 && BUDGETS.phone.minRenderScale >= 0.90 && BUDGETS.phone.maxCanvasPixels <= 1_600_000,
    `BUDGETS.phone.maxRenderScale matches qualityRenderScale=${BUDGETS.phone.qualityRenderScale} with crisp phone floor=${BUDGETS.phone.minRenderScale} and maxCanvasPixels=${BUDGETS.phone.maxCanvasPixels} (#544, #1598)`)
  check(BUDGETS.phone.maxStreetFaces === 20,
    `BUDGETS.phone.maxStreetFaces tightened to 20 (got ${BUDGETS.phone.maxStreetFaces})`)

  const bootSrc = readFileSync(new URL('../places/sf/main/boot.ts', import.meta.url), 'utf8')
  const moverSrc = readFileSync(new URL('../../../engine/page/mover.ts', import.meta.url), 'utf8')
  const baySrc2 = readFileSync(new URL('../../../engine/page/bay.ts', import.meta.url), 'utf8')
  const piecesSrc = readSource(new URL('../../../engine/page/pieces.ts', import.meta.url), 'utf8')
  const streetSrc = readFileSync(new URL('../../../kits/open-world/street/models-render.ts', import.meta.url), 'utf8')
  const livingSrc = readFileSync(new URL('../../../kits/vehicles/living/controller.ts', import.meta.url), 'utf8') + '\n' + readFileSync(new URL('../../../kits/vehicles/living/skin.ts', import.meta.url), 'utf8')
  check(bootSrc.includes('need(c, x, z, x + 1, z + 1, 16)') && moverSrc.includes('need(core, target[0], target[1], target[0] + 1, target[1] + 1, 16, 8000)'),
    'boot.ts & mover.ts load single L1 tile on phone (avoiding 2x2=4 L1 corner spikes)')
  check(baySrc2.includes('if (took && level === 0) taken(core, entry.x0, entry.z0, size)'),
    'bay.ts only invokes setTaken/world_regrow on fine L0 pack arrival (never coarse L1/L2)')
  check(piecesSrc.includes('const PHONE_MAX_BENT = 4') && piecesSrc.includes('const phoneBentIdleMs = 1_500'),
    'pieces.ts caps phone piece.bent GPU buffers at 4 and sweeps farCut/idle bent buffers after 1.5 s')
  check(streetSrc.includes("const heavyFaceCap = () => (DEVICE === 'phone' ? 2 : Math.floor(BUDGET.maxStreetFaces / 3))") && streetSrc.includes("DEVICE === 'phone' && heavyCount > heavyCap"),
    'street.ts caps phone heavy smooth street car face buffers at 2 and actively downgrades oldest excess to coarse lod[0]')
  check(livingSrc.includes("return !thing.ambient && sub.slot === 'boltOn'") && livingSrc.includes('const lod1Config = phoneTier ? undefined : config.lod1'),
    'living.ts skips lod1 and non-ridden interior/ambient subMeshes on phone to bound hero-vertices/hero-atlas')

  const coreWasmBytes = readFileSync(new URL('../../../engine/page/core.wasm', import.meta.url))
  const { instance } = await WebAssembly.instantiate(coreWasmBytes, {})
  const c = instance.exports
  c.world_budget(2, BUDGETS.phone.mainKeeps, BUDGETS.phone.maxBodies, BUDGETS.phone.maxFires)
  const w = 96, h = 40, d = 48, n = w * h * d
  const ptr = c.fine_cells_room(n)
  const cells = new Uint16Array(c.memory.buffer, ptr, n)
  for (let y = 6; y < 34; y++) {
    for (let z = 6; z < 42; z++) {
      for (let x = 8; x < 88; x++) {
        if (y === 6 || y === 33 || z === 6 || z === 41 || x === 8 || x === 87) {
          cells[(y * d + z) * w + x] = 12 | (40 << 8)
        }
      }
    }
  }
  const faces = c.fine_faces_smooth(w, h, d, 5)
  const afterSmoothBytes = c.core_mem_stat(7)
  check(faces > 500 && afterSmoothBytes <= 2 * 1024 * 1024,
    `core.wasm phone FineBuf drops smooth scratch (${faces} faces, retained ${(afterSmoothBytes / 1048576).toFixed(2)} MB <= 2.0 MB)`)
  c.fine_trim()
  check(c.core_mem_stat(7) === 0, `core.wasm fine_trim() releases phone FineBuf to 0 B (got ${c.core_mem_stat(7)} B)`)
  c.nav_reset()
  for (let step = 0; step < 20; step++) c.nav_bake_area(step * 384, 0, WARM_TILES_PHONE, 25)
  const navTiles = c.nav_tile_count()
  const navBytes = c.core_mem_stat(20)
  check(navTiles <= 40 && navBytes > 0 && navBytes <= 4 * 1024 * 1024,
    `core.wasm phone nav stays <= 40 tiles and reports core_mem_stat(20) (${navTiles} tiles, ${(navBytes / 1048576).toFixed(2)} MB)`)
}

console.log(`\nphone-streaming-lifecycle: ${passed} passed, ${failed} failed`)
process.exit(failed ? 1 : 0)
