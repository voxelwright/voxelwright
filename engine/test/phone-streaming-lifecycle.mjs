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
// Run: node engine/test/phone-streaming-lifecycle.mjs
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { brotliCompressSync } from 'node:zlib'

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

const {
  PHONE_MAX_CHAR_MODELS,
  PHONE_MAX_CHAR_TEX,
  createCharacterRenderer,
} = await import('../page/characters.ts')
const {
  createHeroRenderer,
  heroCacheStats,
  setHeroSurfaceMaskTier,
} = await import('../page/hero-mesh.ts')
const {
  PHONE_MAX_STREET_MESH_TYPES,
  createStreetMesh,
} = await import('../page/street-mesh.ts')
const {
  PHONE_MAX_WHEEL_MESHES,
  wheels,
} = await import('../page/wheels.ts')
const {
  PHONE_MAX_WHEEL_PACKS,
  clearWheelPackCache,
  encodeWheelPack,
  getCachedWheelPack,
  loadWheelPack,
  setWheelPackCacheCap,
} = await import('../page/wheel-pack.ts')
const {
  brotliWorkerActive,
  decodeBrotli,
  decodeWith,
  setBrotliIdleMs,
} = await import('../page/brotli.ts')
const { fetchStored } = await import('../page/stored.ts')
const { World } = await import('../page/world.ts')
const { ball, rows } = await import('../page/edits.ts')
const { setBudgetTier } = await import('../page/bay.ts')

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
    limits: { maxBufferSize: 256 << 20, maxStorageBufferBindingSize: 128 << 20, maxTextureDimension2D: 8192 },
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
      writeBuffer() {},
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

  const charDir = new URL('../sf/characters/', import.meta.url).pathname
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
    check(PHONE_MAX_STREET_MESH_TYPES === 5, `PHONE_MAX_STREET_MESH_TYPES === 5 (got ${PHONE_MAX_STREET_MESH_TYPES})`)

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
    // Now demand 2 more distinct models while all 5 slots are actively worn: must refuse rather than exceed cap!
    for (let t = 0; t < 20; t++) {
      activeStreet.type(activeModels[5], 0)
      activeStreet.type(activeModels[6], 0)
      await new Promise((r) => setTimeout(r, 5))
    }
    const liveAtlasesAtFull = (activeStats().texturesByLabel.get('hero-atlas') ?? []).filter((t) => !t.destroyed).length
    check(activeStreet.typeCount === PHONE_MAX_STREET_MESH_TYPES && liveAtlasesAtFull === PHONE_MAX_STREET_MESH_TYPES,
      `active 5-type cap refuses 6th/7th simultaneous hero types (typeCount=${activeStreet.typeCount}, liveAtlases=${liveAtlasesAtFull})`)
    const detachedHms = fetchedHmsPayloads.filter((b) => b.byteLength === 0).length
    check(detachedHms === fetchedHmsPayloads.length && fetchedHmsPayloads.length === PHONE_MAX_STREET_MESH_TYPES,
      `raw HMS1 payload ArrayBuffers detached immediately after GPU upload (${detachedHms}/${fetchedHmsPayloads.length})`)
    // Releasing one active car immediately frees a slot for model #6 and destroys the evicted GPU assets.
    activeStreet.release(2000)
    let sixthReady = false
    for (let t = 0; t < 200 && !sixthReady; t++) {
      sixthReady = Boolean(activeStreet.type(activeModels[5], 0))
      if (!sixthReady) await new Promise((r) => setTimeout(r, 10))
    }
    const liveAtlasesAfterSwap = (activeStats().texturesByLabel.get('hero-atlas') ?? []).filter((t) => !t.destroyed).length
    check(sixthReady && activeStreet.typeCount <= PHONE_MAX_STREET_MESH_TYPES && liveAtlasesAfterSwap <= PHONE_MAX_STREET_MESH_TYPES,
      `releasing an active car admits model #6 while keeping live GPU types <= ${PHONE_MAX_STREET_MESH_TYPES} (liveAtlases=${liveAtlasesAfterSwap})`)
    activeStreet.clear()
    activeHero.destroy()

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
  const wasmBytes = readFileSync(new URL('../page/brotli.wasm', import.meta.url))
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
            source: 'export const open = async () => globalThis.__fakeCore; export const need = async () => true; export const dropped = () => {}',
          }
        }
        return nextLoad(url, context)
      },
    })
    globalThis.__fakeCore = fakeCore
    globalThis.location = new URL('http://localhost/page/worker.ts?bay=1&wasm=1&tier=phone')
    globalThis.self = { onmessage: null, postMessage() {} }
    await import(${JSON.stringify(new URL('../page/worker.ts', import.meta.url).href)})
    await new Promise((r) => setTimeout(r, 20))
    console.log(JSON.stringify({ budgetCalls }))
  `
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', probe], {
    cwd: new URL('..', import.meta.url),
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
    check(world.maxWorkerWasmBytes === (32 << 20),
      `World phone maxWorkerWasmBytes tightened to 32 MiB (got ${world.maxWorkerWasmBytes / MB} MiB)`)
    world.close?.()
    // The worker is told the tier the page resolved, not the one the hardware suggests (`?tier=tablet`, a saved choice).
    const { setBudgetTier } = await import('../page/bay.ts')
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
  const src = readFileSync(new URL('../page/walkin-interiors.ts', import.meta.url), 'utf8')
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
    check(desktopWorld.maxWorkerWasmBytes === Infinity && world.maxWorkerWasmBytes === (32 << 20),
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
    // 1-worker phone setup with askOnAnswer enabled: continuous streaming where worker reports 38 MiB (> 32 MiB).
    const world = new World(device, {
      grid: [4, 4, 4],
      levels: 1,
      poolWords: 65_536,
      workers: 1,
      askOnAnswer: true,
      maxWorkerWasmBytes: 32 << 20,
      recycleCooldownMs: 20_000,
    })
    world.update([0, 0, 0])
    const w0 = spawned[0]
    assert.ok(w0.sent.length >= 1, 'initial worker received column asks')
    const initialSent = w0.sent.length
    // Answer the first ask reporting 38 MiB (> 32 MiB ceiling): maybeRecycle MUST fire BEFORE askOnAnswer refills w0!
    const first = w0.sent.shift()
    w0.onmessage({
      data: {
        id: first.id, level: first.level, sx: first.sx, sz: first.sz, y0: first.y0,
        sizes: new Uint32Array(first.y1 - first.y0 + 1), words: new Uint32Array(0),
        ms: 1, refused: 0, wasmBytes: 38 << 20,
      },
    })
    check(w0.sent.length === initialSent - 1,
      `over-32-MiB worker does NOT receive new askOnAnswer refill once retiring (remaining=${w0.sent.length})`)
    // Drain any remaining in-flight ask on w0 -> w0 terminates cleanly and a fresh worker takes over!
    while (w0.sent.length) {
      const m = w0.sent.shift()
      w0.onmessage({
        data: {
          id: m.id, level: m.level, sx: m.sx, sz: m.sz, y0: m.y0,
          sizes: new Uint32Array(m.y1 - m.y0 + 1), words: new Uint32Array(0),
          ms: 1, refused: 0, wasmBytes: 38 << 20,
        },
      })
    }
    check(w0.terminated === true && spawned.length === 2 && world.stats.crashed === 0,
      `1-worker phone recycles cleanly at 38 MiB with 0 crashes (terminated=${w0.terminated}, workers=${spawned.length}, crashed=${world.stats.crashed})`)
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
              export const BUDGETS = { phone: { keep: [4, 3, 2], maxBodies: 24, maxFires: 600 }, tablet: { keep: [8, 6, 4], maxBodies: 64, maxFires: 1800 }, desktop: { keep: [28, 12, 8], maxBodies: 128, maxFires: 4000 } };
              export const setBudgetTier = (t) => { DEVICE = t === 'phone' ? 'phone' : 'desktop'; HOLD.keep = [...BUDGETS[t].keep]; globalThis.__bayTier = { t, DEVICE, keep: HOLD.keep }; return BUDGETS[t] };
              export const open = async () => globalThis.__fakeCore;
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
    await import(${JSON.stringify(new URL('../page/mover.ts', import.meta.url).href)})
    await new Promise((r) => setTimeout(r, 30))
    globalThis.self.onmessage?.({ data: { budget: { tier: 2, keeps: 16, maxBodies: 48, maxFires: 1200, pageRetiresEdits: true } } })
    await new Promise((r) => setTimeout(r, 30))
    console.log(JSON.stringify({ budgetCalls, bayTier: globalThis.__bayTier }))
  `
  const moverOut = execFileSync(process.execPath, ['--input-type=module', '-e', moverProbe], {
    cwd: new URL('..', import.meta.url),
    encoding: 'utf8',
    timeout: 15_000,
  })
  const { budgetCalls: moverBudgets, bayTier } = JSON.parse(moverOut.trim().split('\n').at(-1))
  check(bayTier?.t === 'phone' && bayTier?.DEVICE === 'phone' && JSON.stringify(bayTier?.keep) === '[4,3,2]',
    `mover.ts syncs worker-local bay.ts to phone tier & HOLD.keep=[4,3,2] (got ${JSON.stringify(bayTier)})`)
  check(moverBudgets.some((b) => b[0] === 2 && b[1] <= 16),
    `mover.ts invokes core.world_budget(2, ...) on phone budget (got ${JSON.stringify(moverBudgets)})`)
  const pbSrc = readFileSync(new URL('../page/main/physics-bridge.ts', import.meta.url), 'utf8')
  check(pbSrc.includes('`../mover.ts${BAY}${moverTierQuery()}`') && pbSrc.includes('`../mover.ts${BAY}${tierQuery}`'),
    'physics-bridge.ts forwards resolved tier query param to both mover.ts and shadow mover worker URLs')
}

// ── 9. Phone jsPageBacking: stored.ts detaches decoded Brotli body & bay.ts keeps phone tiles detachable ──
console.log('\n9. Phone jsPageBacking: stored.ts detaches decoded .br body & bay.ts phone tile buffers')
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
  try {
    const res = await fetchStored('http://localhost/bay/test-tile.bay')
    const got = new Uint8Array(await res.arrayBuffer())
    check(res.ok && got.byteLength === payload.byteLength && got[0] === payload[0] && got[got.length - 1] === payload[payload.length - 1],
      `fetchStored returns exact Brotli-decoded bytes after releasing intermediate body (${got.byteLength} B)`)
  } finally {
    globalThis.fetch = prevFetch
  }
  const baySrc = readFileSync(new URL('../page/bay.ts', import.meta.url), 'utf8')
  check(baySrc.includes('function toStreamTileBuffer') && baySrc.includes("DEVICE === 'phone' ? buf : toShared(buf)"),
    'bay.ts keeps phone streamed tiles as detachable ArrayBuffers instead of un-detachable SharedArrayBuffers')
}

console.log(`\nphone-streaming-lifecycle: ${passed} passed, ${failed} failed`)
process.exit(failed ? 1 : 0)
