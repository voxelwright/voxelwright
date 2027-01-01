// Headless phone-tier GPU, JS heap, and Wasm streaming lifecycle regression gate (#544).
//
// Proves without Chrome or a GPU that driving across San Francisco on phone bounds all three live
// memory-slope sources identified after PR #1316:
//   1. `characters.ts`: phone 512 px texture decode cap (4x VRAM reduction), LRU eviction of idle
//      non-pinned character GPU models (calling `.destroy()` on evicted buffers/textures), and
//      post-upload shedding of CPU geometry/image buffers + fetched `.chr` ArrayBuffer.
//   3. `brotli.wasm` + `brotli.ts`: `trim()` releases oversized decode scratch buffers and phone-tier
//      idle termination tears down `brotli-worker.ts` (counted in `wasmMakers`/`wasmCore`) cleanly.
//   4. `worker.ts` + `world.ts`: phone tier propagates via worker URL `&tier=phone` so sector makers
//      invoke `world_budget(2, 4, 0, 0)` (enabling `bay::reuse_packs`) and recycle at 32 MiB.
//   5. `walkin-interiors.ts`: phone shell cache stays bounded at 2 MiB.
//
// Run: node games/voxels-world/test/phone-streaming-lifecycle.mjs
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { brotliCompressSync } from 'node:zlib'
import { installWebKitResponse } from '../../../engine/test/webkit-response.mjs'
import { readSource } from '../../../engine/test/lib/page-source.ts'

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
const { HeroHeat } = await import('../../../engine/page/heat-field.ts')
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
    // The clip donor (`player-one`, #1279) is fetched besides the streamed skins; it is pinned, so nothing loads twice.
    check(detachedCount === fetchedBuffers.length && fetchedBuffers.length >= chrFiles.length,
      `fetched .chr ArrayBuffers detached immediately after parse (${detachedCount}/${fetchedBuffers.length})`)
    check(new Set(fetchedPacks).size === fetchedPacks.length,
      `no character pack is fetched twice while streaming (${fetchedPacks.length} fetches, ${new Set(fetchedPacks).size} packs)`)

    renderer.unload()

    // A missing take is optional. Hold its response body open while both
    // the primary avatar and the next resident use the phone's upload slot.
    const { parseCharacterPack, writeCharacterPack } = await import('../../../engine/page/character-format.ts')
    const bytes = readFileSync(join(charDir, 'player-one.chr'))
    const shipped = () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)
    const pack = parseCharacterPack(shipped())
    const legacy = writeCharacterPack({ ...pack, clips: pack.clips.filter(c => !c.name.startsWith('car_')) }).buffer
    const serve = globalThis.fetch
    const requests = []
    globalThis.fetch = async (url, opts) => {
      if (url.endsWith('/player-one.chr?shipped=1')) {
        return { ok: true, arrayBuffer: () => new Promise(finish => requests.push({ finish, signal: opts.signal })) }
      }
      if (url.endsWith('/player-one.chr')) return { ok: true, arrayBuffer: async () => legacy.slice(0) }
      return serve(url)
    }
    const nextTurn = () => new Promise(resolve => setImmediate(resolve))
    const drop = async (buffer = legacy.slice(0)) => {
      const before = requests.length
      await renderer.loadBuffer('player-one', buffer)
      await nextTurn()
      assert.equal(requests.length, before + 1, 'a new supplement started for this drop')
      const request = requests[before]
      assert.equal(request.signal.aborted, false)
      return request
    }
    const base = renderer.setPlayerAvatar('player-one')
    const residentLoad = renderer.load('resident-05-dog-walker')
    await nextTurn()
    assert.equal(requests.length, 1, 'supplement body requested')
    const pending = renderer.stats()
    check(pending.playerAvatar === 'player-one' && pending.loadedModels.length === 2,
      'a stalled donor download allows the base avatar and the next phone resident to load')
    // Clip loans slice their work by elapsed CPU time. Count slots here,
    // independent of how many 0.6 ms slices this host takes to bake one.
    const { mock } = await import('node:test')
    const { BORROWED_CLIPS } = await import('../../../kits/characters/character-borrow.ts')
    const lend = () => {
      const clock = mock.method(performance, 'now', () => 0)
      try {
        for (let f = 0; f < BORROWED_CLIPS.length; f++) renderer.beginFrame([0, 0, 0], (20 + f) / 60)
      } finally { clock.mock.restore() }
    }
    const residentHasDoor = () => renderer.stats().loadedModels.find(m => m.id === 'resident-05-dog-walker')?.clipAliases.carEnter !== undefined
    for (let f = 0; f < 20; f++) renderer.beginFrame([0, 0, 0], f / 60)
    assert.equal(residentHasDoor(), false)
    requests[0].finish(shipped())
    const [baseInfo] = await Promise.all([base, residentLoad])
    await nextTurn()
    const info = () => renderer.stats().loadedModels.find(m => m.id === 'player-one')
    check(baseInfo.clipAliases.carEnter === undefined && info()?.clipAliases.carEnter !== undefined,
      'the late take reaches the already equipped rig')
    lend()
    check(residentHasDoor(), 'a resident who tried before the supplement arrived borrows the new take')
    renderer.unload()
    const incomplete = await drop()
    await renderer.load('resident-05-dog-walker')
    const falling = { avatar: 'resident-05-dog-walker', at: [0, 0, 0], seed: 7, yaw: 0,
      down: 1, struck: { t: 0.38, way: [0,0,-1], pronePhase: 0.02 } }
    check(renderer.claim(falling) === 'skinned', 'the displaced driver stays drawn before learning the prone take')
    for (let f = 0; f < 20; f++) renderer.beginFrame([0, 0, 0], f / 60)
    assert.equal(residentHasDoor(), false)
    await renderer.loadBuffer('player-one', shipped())
    assert.ok(incomplete.signal.aborted)
    lend()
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
        assert.equal(renderer.claim({ avatar: 'player-one', at: [0,0,0], seed: 78, yaw: 0 }), 'skinned')
        oldClip = new WeakRef(renderer.animOf(78).asset.clips[0])
      }
      if (replace) await renderer.loadBuffer('player-one', legacy.slice(0))
      else renderer.unload('player-one')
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

    // #3252: the controller's first load, not just the renderer's donor cache, must recover,
    // and Voxelwright never falls back to legacy blocky voxel figures for player or NPCs.
    const { createAvatarController } = await import('../../../kits/characters/avatar-ctrl.ts')
    const { people } = await import('../../../engine/page/people.ts')
    const manifestJson = JSON.parse(readFileSync(join(charDir, 'manifest.json'), 'utf8'))
    const folkMarch = { ...march, day: 0.5, direct: 1, sun: { all: {}, s: [0.6, 0.5, 0.6] }, panes: () => ({}) }
    const folkView = { eye: [0, 9, 0], right: [1, 0, 0], up: [0, 1, 0], forward: [0, 0, -1], tanHalf: 0.55 }
    const folkTarget = { size: [1280, 720], format: 'rgba8unorm', color: {}, depth: {} }
    const makeFolk = async (actors) => {
      const f = await people(device, 'rgba8unorm', folkMarch)
      f.from.push(() => actors)
      return f
    }
    const boot = (query = '', extra = {}) => {
      const folk = extra.folk ?? {}
      const avatar = createAvatarController({
        device, march: folkMarch, folk, canvas: new EventTarget(), me: {}, hud: { notice() {} },
        query: new URLSearchParams(query), defaultPlayerAvatar: 'player-one',
        afterNearPaint: Promise.resolve(), getCharPbrLod: () => 'med', resetTaa() {},
        ...extra,
      })
      return { avatar, folk }
    }
    const own = { own: true, seed: 1, at: [0, 0, -40], yaw: 0 }
    const npc = { seed: 42, sfResident: true, at: [10, 0, -40], yaw: 0 }
    const serveWithManifest = async (url, init) => String(url).endsWith('/characters/manifest.json')
      ? { ok: true, status: 200, json: async () => manifestJson }
      : serve(url, init)
    const flushAsync = async (turns = 6) => { for (let i = 0; i < turns; i++) await nextTurn() }

    // Unconditional people.ts invariant: legacy voxel figure() is deleted, so unclaimed player and NPC always
    // stay hidden with 0 people and 0 body boxes whenever characters is null or has not claimed them.
    {
      const directFolk = await makeFolk([own, npc])
      directFolk.prepare(folkTarget, folkView, 0)
      check(directFolk.drawn.people === 0 && directFolk.drawn.boxes === 0 && directFolk.drawn.hidden === 2,
        `people.ts hides unclaimed player and NPC with 0 voxel boxes when characters is null (people=${directFolk.drawn.people}, boxes=${directFolk.drawn.boxes}, hidden=${directFolk.drawn.hidden})`)
      directFolk.destroy()
    }

    const stalled = new AbortController()
    let reading
    try {
      AbortSignal.timeout = () => stalled.signal
      globalThis.fetch = async (_, init) => ({
        ok: true,
        arrayBuffer: () => new Promise((_, reject) => {
          reading = init?.signal
          reading?.addEventListener('abort', () => reject(reading.reason), { once: true })
        }),
      })
      const stuck = renderer.load('player-one')
      await nextTurn()
      assert.ok(reading, 'a stalled pack body must not own the only phone slot forever')
      globalThis.fetch = serve
      const queued = renderer.load('resident-03-marina-runner')
      stalled.abort()
      await assert.rejects(stuck, { name: 'AbortError' })
      await queued
      renderer.unload()
    } finally { AbortSignal.timeout = timeout }
    mock.timers.enable({ apis: ['setTimeout'] })
    try {
      let attempts = 0
      globalThis.fetch = async url => url.endsWith('/player-one.chr') && ++attempts === 1
        ? { ok: false, status: 503 } : serveWithManifest(url)
      const { avatar, folk } = boot()
      await flushAsync()
      assert.equal(attempts, 1)
      mock.timers.tick(2000)
      await flushAsync()
      assert.equal(avatar.status().playerAvatar, 'player-one', 'a transient first load failure left the player unskinned')
      assert.equal(folk.characters.claim(own), 'skinned')
      folk.characters.destroy()

      globalThis.fetch = async url => url.endsWith('/player-one.chr') ? { ok: false, status: 503 } : serveWithManifest(url)
      const backup = boot()
      await flushAsync()
      mock.timers.tick(2000)
      await flushAsync()
      assert.equal(backup.avatar.status().playerAvatar, 'style-c')
      assert.equal(backup.folk.characters.claim(own), 'skinned')
      backup.folk.characters.destroy()

      const changed = boot()
      await flushAsync()
      await changed.avatar.use('resident-03-marina-runner')
      mock.timers.tick(30_000)
      await flushAsync()
      assert.equal(changed.avatar.status().playerAvatar, 'resident-03-marina-runner')
      changed.folk.characters.destroy()

      // Stalled afterNearPaint (>12 s) + persistent total network failure: NEVER draw voxel boxes for player OR NPC.
      {
        globalThis.fetch = async () => ({ ok: false, status: 503 })
        const realFolk = await makeFolk([own, npc])
        const totalFail = boot('', {
          folk: realFolk,
          sfResidents: true,
          defaultResidentSkins: true,
          afterNearPaint: new Promise(() => {}),
        })
        await flushAsync()
        realFolk.prepare(folkTarget, folkView, 0)
        const beforeBoxes = realFolk.drawn.boxes
        const beforeHidden = realFolk.drawn.hidden
        mock.timers.tick(30_000)
        await flushAsync()
        realFolk.prepare(folkTarget, folkView, 30)
        check(beforeBoxes === 0 && beforeHidden === 2 && realFolk.drawn.people === 0 && realFolk.drawn.boxes === 0 && realFolk.drawn.hidden === 2,
          `stalled >12 s loader + failed fetches draw 0 voxel boxes for player or NPC (before=${beforeBoxes}/${beforeHidden}, after30s=${realFolk.drawn.boxes}/${realFolk.drawn.hidden})`)
        const nextFolk = await makeFolk([own, npc])
        await totalFail.avatar.rebindGpu({ device, march, folk: nextFolk })
        nextFolk.prepare(folkTarget, folkView, 31)
        check(nextFolk.drawn.people === 0 && nextFolk.drawn.boxes === 0 && nextFolk.drawn.hidden === 2,
          'rebindGpu replacement People pass also draws 0 voxel boxes while fetches fail')
        nextFolk.destroy()
        realFolk.destroy()
      }

      // Stalled afterNearPaint (e.g. maker recovery behind loader) still loads BOTH player and NPC skins after fallback delay.
      {
        globalThis.fetch = serveWithManifest
        const realFolk = await makeFolk([own, npc])
        const stalledPaint = boot('', {
          folk: realFolk,
          sfResidents: true,
          defaultResidentSkins: true,
          afterNearPaint: new Promise(() => {}),
        })
        await flushAsync()
        realFolk.prepare(folkTarget, folkView, 0)
        assert.equal(realFolk.drawn.boxes, 0, 'no voxel boxes while waiting on stalled afterNearPaint')
        mock.timers.tick(11_000)
        for (let f = 0; f < 6; f++) {
          await flushAsync(10)
          realFolk.prepare(folkTarget, folkView, 11 + f * 0.1)
        }
        check(stalledPaint.avatar.status().playerAvatar === 'player-one' && realFolk.drawn.boxes === 0 && realFolk.characters?.claim(own) === 'skinned' && realFolk.characters?.claim(npc) === 'skinned',
          'stalled afterNearPaint recovers and equips both player and NPC skinned rigs without voxel fallback')
        realFolk.destroy()
      }

      // Transient /characters/manifest.json failure retries with backoff and equips full resident roster.
      {
        let manifestTries = 0
        globalThis.fetch = async (url, init) => {
          if (String(url).endsWith('/characters/manifest.json') && ++manifestTries === 1) {
            return { ok: false, status: 503 }
          }
          return serveWithManifest(url, init)
        }
        const realFolk = await makeFolk([own, npc])
        boot('', {
          folk: realFolk,
          sfResidents: true,
          defaultResidentSkins: true,
        })
        await flushAsync(10)
        realFolk.prepare(folkTarget, folkView, 0)
        const midBoxes = realFolk.drawn.boxes
        assert.equal(manifestTries, 1)
        mock.timers.tick(2_000)
        for (let f = 0; f < 6; f++) {
          await flushAsync(10)
          realFolk.prepare(folkTarget, folkView, 2 + f * 0.1)
        }
        const npcSkin = realFolk.characters?.avatarFor(npc)
        check(manifestTries === 2 && midBoxes === 0 && realFolk.drawn.boxes === 0 && Boolean(npcSkin?.startsWith('resident-')) && realFolk.characters?.claim(npc) === 'skinned',
          `transient manifest.json failure retries and equips resident skin (tries=${manifestTries}, skin=${npcSkin})`)
        realFolk.destroy()
      }

      // Persistent /characters/manifest.json failure falls back to shipped rigged packs for NPCs (never voxel or permanently invisible).
      {
        let manifestTries = 0
        globalThis.fetch = async (url, init) => {
          if (String(url).endsWith('/characters/manifest.json')) {
            manifestTries++
            return { ok: false, status: 503 }
          }
          return serve(url, init)
        }
        const realFolk = await makeFolk([own, npc])
        boot('', {
          folk: realFolk,
          sfResidents: true,
          defaultResidentSkins: true,
        })
        await flushAsync(10)
        mock.timers.tick(1_500)
        await flushAsync(10)
        mock.timers.tick(3_500)
        for (let f = 0; f < 6; f++) {
          await flushAsync(10)
          realFolk.prepare(folkTarget, folkView, 10 + f * 0.1)
        }
        const fallbackSkin = realFolk.characters?.avatarFor(npc)
        check(manifestTries >= 3 && realFolk.drawn.boxes === 0 && (fallbackSkin === 'style-c' || fallbackSkin === 'player-one') && realFolk.characters?.claim(npc) === 'skinned',
          `persistent manifest.json failure falls back to shipped rigged pack for NPCs (tries=${manifestTries}, skin=${fallbackSkin})`)

        // Once the network recovers, the cooldown retry fetches the full manifest and upgrades NPCs off the 2-body fallback (#3252).
        const triesBeforeRecover = manifestTries
        globalThis.fetch = async (url, init) => {
          if (String(url).endsWith('/characters/manifest.json')) {
            manifestTries++
            return { ok: true, status: 200, json: async () => manifestJson }
          }
          return serve(url, init)
        }
        mock.timers.tick(30_000)
        for (let f = 0; f < 6; f++) {
          await flushAsync(10)
          realFolk.prepare(folkTarget, folkView, 41 + f * 0.1)
        }
        const upgradedSkin = realFolk.characters?.avatarFor(npc)
        check(manifestTries > triesBeforeRecover && Boolean(upgradedSkin?.startsWith('resident-')) && realFolk.characters?.claim(npc) === 'skinned',
          `manifest.json cooldown retry upgrades NPCs from fallback to full resident roster (tries=${triesBeforeRecover}->${manifestTries}, skin=${upgradedSkin})`)
        realFolk.destroy()
      }

      // Short total network outage failing all 3 initial player attempts still recovers on cooldown when network returns (#3252).
      {
        let outage = true
        let playerFetches = 0
        globalThis.fetch = async (url, init) => {
          if (String(url).endsWith('/player-one.chr') || String(url).endsWith('/style-c.chr')) playerFetches++
          if (outage) return { ok: false, status: 503 }
          return serveWithManifest(url, init)
        }
        const realFolk = await makeFolk([own])
        const recovered = boot('', { folk: realFolk })
        // Exhaust initial chosen attempt, 1 s retry, and backup attempt while network is down.
        await flushAsync(10)
        mock.timers.tick(1_500)
        await flushAsync(10)
        realFolk.prepare(folkTarget, folkView, 2)
        const duringOutageAvatar = recovered.avatar.status().playerAvatar
        const duringOutageClaim = realFolk.characters?.claim(own) ?? 'hidden'
        // Restore network and advance past the 30 s cooldown.
        outage = false
        mock.timers.tick(30_000)
        for (let f = 0; f < 6; f++) {
          await flushAsync(10)
          realFolk.prepare(folkTarget, folkView, 33 + f * 0.1)
        }
        const afterAvatar = recovered.avatar.status().playerAvatar
        const afterClaim = realFolk.characters?.claim(own)
        check(playerFetches >= 4 && duringOutageAvatar === null && duringOutageClaim === 'hidden' && afterAvatar === 'player-one' && afterClaim === 'skinned',
          `short network outage recovers default player on cooldown (fetches=${playerFetches}, during=${duringOutageAvatar}/${duringOutageClaim}, after=${afterAvatar}/${afterClaim})`)
        realFolk.destroy()
      }

      // #3252 Round 2 regression gates: keep retrying desired player body after Settings/use() failure,
      // same-skin re-pick, pre-default use() failure, or GPU device loss while offline; stop on clear()/detach.
      {
        const { mySkin, setSkin } = await import('../../../engine/page/player-look.ts')
        const prevSkin = mySkin()
        try {
          // Scenario 1: Initial default attempts fail during outage, then player picks a body in Settings -> recovers on cooldown.
          {
            setSkin('player-one')
            let outage = true
            globalThis.fetch = async (url, init) => outage ? { ok: false, status: 503 } : serveWithManifest(url, init)
            const realFolk = await makeFolk([own])
            const s1 = boot('', { folk: realFolk })
            await flushAsync(10)
            mock.timers.tick(1_500)
            await flushAsync(10)
            setSkin('resident-03-marina-runner')
            await flushAsync(10)
            const duringOutage = s1.avatar.status().playerAvatar
            outage = false
            mock.timers.tick(30_000)
            for (let f = 0; f < 6; f++) {
              await flushAsync(10)
              realFolk.prepare(folkTarget, folkView, 60 + f * 0.1)
            }
            const after = s1.avatar.status().playerAvatar
            const claim = realFolk.characters?.claim(own) ?? 'hidden'
            check(duringOutage === null && after === 'resident-03-marina-runner' && claim === 'skinned',
              `Settings pick during outage recovers chosen body on cooldown (during=${duringOutage}, after=${after}/${claim})`)
            realFolk.destroy()
          }

          // Scenario 2: Re-picking the same body once network is back (via Settings setSkin early-return AND via direct ctrl.use).
          {
            setSkin('player-one')
            let outage = true
            globalThis.fetch = async (url, init) => outage ? { ok: false, status: 503 } : serveWithManifest(url, init)
            const realFolk = await makeFolk([own])
            const s2a = boot('', { folk: realFolk })
            await flushAsync(10)
            mock.timers.tick(1_500)
            await flushAsync(10)
            setSkin('resident-05-dog-walker')
            await flushAsync(10)
            outage = false
            setSkin('resident-05-dog-walker')
            await flushAsync(10)
            mock.timers.tick(30_000)
            for (let f = 0; f < 6; f++) {
              await flushAsync(10)
              realFolk.prepare(folkTarget, folkView, 70 + f * 0.1)
            }
            const afterSameSetSkin = s2a.avatar.status().playerAvatar
            const claimSameSetSkin = realFolk.characters?.claim(own) ?? 'hidden'
            realFolk.destroy()

            outage = true
            const realFolk2 = await makeFolk([own])
            const s2b = boot('', { folk: realFolk2 })
            await flushAsync(10)
            mock.timers.tick(1_500)
            await flushAsync(10)
            await s2b.avatar.use('resident-05-dog-walker').catch(() => null)
            outage = false
            await s2b.avatar.use('resident-05-dog-walker')
            realFolk2.prepare(folkTarget, folkView, 75)
            const afterSameUse = s2b.avatar.status().playerAvatar
            const claimSameUse = realFolk2.characters?.claim(own) ?? 'hidden'
            realFolk2.destroy()

            check(afterSameSetSkin === 'resident-05-dog-walker' && claimSameSetSkin === 'skinned'
              && afterSameUse === 'resident-05-dog-walker' && claimSameUse === 'skinned',
              `re-picking same body after outage recovers via cooldown setSkin (${afterSameSetSkin}/${claimSameSetSkin}) and immediate use() (${afterSameUse}/${claimSameUse})`)
          }

          // Scenario 3: Explicit use(id) before default is equipped fails during outage -> recovers on cooldown.
          {
            let outage = true
            globalThis.fetch = async (url, init) => outage ? { ok: false, status: 503 } : serveWithManifest(url, init)
            const realFolk = await makeFolk([own])
            const s3 = boot('', { folk: realFolk, afterNearPaint: new Promise(() => {}) })
            await s3.avatar.use('resident-03-marina-runner').catch(() => null)
            const duringOutage = s3.avatar.status().playerAvatar
            outage = false
            mock.timers.tick(30_000)
            for (let f = 0; f < 6; f++) {
              await flushAsync(10)
              realFolk.prepare(folkTarget, folkView, 80 + f * 0.1)
            }
            const after = s3.avatar.status().playerAvatar
            const claim = realFolk.characters?.claim(own) ?? 'hidden'
            check(duringOutage === null && after === 'resident-03-marina-runner' && claim === 'skinned',
              `pre-default use() failure during outage recovers chosen body on cooldown (during=${duringOutage}, after=${after}/${claim})`)
            realFolk.destroy()
          }

          // Scenario 4: GPU device loss while offline after player-one was already worn -> recovers on cooldown when network returns.
          {
            let outage = false
            globalThis.fetch = async (url, init) => outage ? { ok: false, status: 503 } : serveWithManifest(url, init)
            const realFolk = await makeFolk([own])
            const s4 = boot('', { folk: realFolk })
            await flushAsync(10)
            const beforeLoss = s4.avatar.status().playerAvatar
            outage = true
            const nextFolk = await makeFolk([own])
            await s4.avatar.rebindGpu({ device, march: folkMarch, folk: nextFolk })
            nextFolk.prepare(folkTarget, folkView, 90)
            const duringOutage = s4.avatar.status().playerAvatar
            outage = false
            mock.timers.tick(30_000)
            for (let f = 0; f < 6; f++) {
              await flushAsync(10)
              nextFolk.prepare(folkTarget, folkView, 121 + f * 0.1)
            }
            const after = s4.avatar.status().playerAvatar
            const claim = nextFolk.characters?.claim(own) ?? 'hidden'
            check(beforeLoss === 'player-one' && duringOutage === null && after === 'player-one' && claim === 'skinned',
              `GPU rebind failure while offline recovers player body on cooldown (before=${beforeLoss}, during=${duringOutage}, after=${after}/${claim})`)
            nextFolk.destroy()
            realFolk.destroy()
          }

          // Guard: clear() and detach() stop player retries strictly.
          {
            let outage = true
            let postStopFetches = 0
            let counting = false
            globalThis.fetch = async (url, init) => {
              if (counting) postStopFetches++
              return outage ? { ok: false, status: 503 } : serveWithManifest(url, init)
            }
            const clearFolk = await makeFolk([own])
            const cleared = boot('', { folk: clearFolk, afterNearPaint: new Promise(() => {}) })
            await cleared.avatar.use('resident-03-marina-runner').catch(() => null)
            cleared.avatar.clear()
            outage = false
            counting = true
            mock.timers.tick(90_000)
            await flushAsync(10)
            const clearAvatar = cleared.avatar.status().playerAvatar
            const clearFetches = postStopFetches
            clearFolk.destroy()

            outage = true
            counting = false
            postStopFetches = 0
            const detachFolk = await makeFolk([own])
            const detached = boot('', { folk: detachFolk, afterNearPaint: new Promise(() => {}) })
            await detached.avatar.use('resident-03-marina-runner').catch(() => null)
            detachFolk.destroy()
            outage = false
            counting = true
            mock.timers.tick(90_000)
            await flushAsync(10)
            const detachFetches = postStopFetches
            check(clearAvatar === null && clearFetches === 0 && detachFetches === 0,
              `clear() and detach() stop player retries strictly (clearAvatar=${clearAvatar}, clearFetches=${clearFetches}, detachFetches=${detachFetches})`)
          }

          // #3252 Round 3 regression gates: generation-keyed retryInFlight, non-blanking body swaps,
          // cached animated fallback on first restored frame after rebindGpu(), and prevDesired race.
          {
            const bodyA = 'resident-03-marina-runner'
            const bodyB = 'resident-05-dog-walker'

            // R3-1: Desktop body change with hung older retry + late failure -> desired body B recovers.
            setBudgetTier('desktop')
            try {
              let failA = true
              let failB = true
              let hangA = false
              let releaseA = null
              globalThis.fetch = async (url, init) => {
                const s = String(url)
                if (s.endsWith(`/${bodyA}.chr`)) {
                  if (hangA) {
                    hangA = false
                    return new Promise((resolve) => { releaseA = resolve })
                  }
                  return failA ? { ok: false, status: 503 } : serveWithManifest(url, init)
                }
                if (s.endsWith(`/${bodyB}.chr`)) {
                  return failB ? { ok: false, status: 503 } : serveWithManifest(url, init)
                }
                return serveWithManifest(url, init)
              }
              const realFolk = await makeFolk([own])
              const r1 = boot('', { folk: realFolk, afterNearPaint: new Promise(() => {}) })
              await r1.avatar.use(bodyA).catch(() => null)
              hangA = true
              mock.timers.tick(30_000)
              await flushAsync(10)
              assert.ok(releaseA, 'R3-1: retry A should be hung in flight')
              await r1.avatar.use(bodyB).catch(() => null)
              failB = false
              mock.timers.tick(30_000)
              for (let f = 0; f < 6; f++) {
                await flushAsync(10)
                realFolk.prepare(folkTarget, folkView, 200 + f * 0.1)
              }
              releaseA({ ok: false, status: 503 })
              await flushAsync(10)
              mock.timers.tick(30_000)
              for (let f = 0; f < 4; f++) {
                await flushAsync(10)
                realFolk.prepare(folkTarget, folkView, 231 + f * 0.1)
              }
              const after = r1.avatar.status().playerAvatar
              const claim = realFolk.characters?.claim(own) ?? 'hidden'
              check(after === bodyB && claim === 'skinned',
                `R3-1 desktop hung retry A + late failure still recovers desired body B (after=${after}/${claim})`)
              realFolk.destroy()
            } finally {
              setBudgetTier('phone')
            }

            // R3-2: Desktop body change with hung older retry + late success -> A never hijacks/cancels B; B recovers.
            setBudgetTier('desktop')
            try {
              let failA = true
              let failB = true
              let hangA = false
              let releaseA = null
              globalThis.fetch = async (url, init) => {
                const s = String(url)
                if (s.endsWith(`/${bodyA}.chr`)) {
                  if (hangA) {
                    hangA = false
                    return new Promise((resolve) => { releaseA = resolve })
                  }
                  return failA ? { ok: false, status: 503 } : serveWithManifest(url, init)
                }
                if (s.endsWith(`/${bodyB}.chr`)) {
                  return failB ? { ok: false, status: 503 } : serveWithManifest(url, init)
                }
                return serveWithManifest(url, init)
              }
              const realFolk = await makeFolk([own])
              const r2 = boot('', { folk: realFolk, afterNearPaint: new Promise(() => {}) })
              await r2.avatar.use(bodyA).catch(() => null)
              hangA = true
              mock.timers.tick(30_000)
              await flushAsync(10)
              assert.ok(releaseA, 'R3-2: retry A should be hung in flight')
              await r2.avatar.use(bodyB).catch(() => null)
              // First 30 s tick for B fires while A is still hung and B is still offline -> must reschedule B.
              mock.timers.tick(30_000)
              await flushAsync(10)
              // Now A settles with a late 200 success -> must NOT equip A or cancel B's retry.
              releaseA(await serveWithManifest(`/characters/${bodyA}.chr`))
              await flushAsync(10)
              const afterLateA = r2.avatar.status().playerAvatar
              // Network returns for B -> next 30 s cooldown equips desired B.
              failB = false
              mock.timers.tick(30_000)
              for (let f = 0; f < 6; f++) {
                await flushAsync(10)
                realFolk.prepare(folkTarget, folkView, 260 + f * 0.1)
              }
              const after = r2.avatar.status().playerAvatar
              const claim = realFolk.characters?.claim(own) ?? 'hidden'
              check(afterLateA === null && after === bodyB && claim === 'skinned',
                `R3-2 desktop hung retry A + late success does not hijack/cancel B (afterLateA=${afterLateA}, after=${after}/${claim})`)
              realFolk.destroy()
            } finally {
              setBudgetTier('phone')
            }

            // R3-3: Phone graphics recovery (rebindGpu) with hung older retry -> recovers when online,
            // and attaches cached animated backup immediately on the first restored frame.
            {
              // 3a: Total offline during rebindGpu while old retry A is hung -> recovers A once online.
              let outage = true
              let hangA = false
              let releaseA = null
              globalThis.fetch = async (url, init) => {
                const s = String(url)
                if (s.endsWith(`/${bodyA}.chr`) && hangA) {
                  hangA = false
                  return new Promise((resolve) => { releaseA = resolve })
                }
                return outage ? { ok: false, status: 503 } : serveWithManifest(url, init)
              }
              const oldFolk = await makeFolk([own])
              const r3a = boot('', { folk: oldFolk, afterNearPaint: new Promise(() => {}) })
              await r3a.avatar.use(bodyA).catch(() => null)
              hangA = true
              mock.timers.tick(30_000)
              await flushAsync(10)
              assert.ok(releaseA, 'R3-3a: retry A should be hung in flight on phone')
              const nextFolk = await makeFolk([own])
              await r3a.avatar.rebindGpu({ device, march: folkMarch, folk: nextFolk })
              outage = false
              mock.timers.tick(30_000)
              for (let f = 0; f < 6; f++) {
                await flushAsync(10)
                nextFolk.prepare(folkTarget, folkView, 290 + f * 0.1)
              }
              releaseA({ ok: false, status: 503 })
              await flushAsync(10)
              const offlineRebindAfter = r3a.avatar.status().playerAvatar
              const offlineRebindClaim = nextFolk.characters?.claim(own) ?? 'hidden'
              nextFolk.destroy()
              oldFolk.destroy()

              // 3b: Cached animated backup (player-one) available during rebindGpu while desired body A is offline ->
              // animated body visible immediately on the FIRST restored frame, then upgrades to A when network returns.
              let failA = true
              hangA = false
              releaseA = null
              globalThis.fetch = async (url, init) => {
                const s = String(url)
                if (s.endsWith(`/${bodyA}.chr`)) {
                  if (hangA) {
                    hangA = false
                    return new Promise((resolve) => { releaseA = resolve })
                  }
                  return failA ? { ok: false, status: 503 } : serveWithManifest(url, init)
                }
                return serveWithManifest(url, init)
              }
              const oldFolkB = await makeFolk([own])
              const r3b = boot('', { folk: oldFolkB, afterNearPaint: new Promise(() => {}) })
              await r3b.avatar.use(bodyA).catch(() => null)
              hangA = true
              mock.timers.tick(30_000)
              await flushAsync(10)
              assert.ok(releaseA, 'R3-3b: retry A should be hung in flight before rebindGpu')
              const restoredFolk = await makeFolk([own])
              await r3b.avatar.rebindGpu({ device, march: folkMarch, folk: restoredFolk })
              restoredFolk.prepare(folkTarget, folkView, 320)
              const firstFrameAvatar = r3b.avatar.status().playerAvatar
              const firstFrameClaim = restoredFolk.characters?.claim(own) ?? 'hidden'
              failA = false
              mock.timers.tick(30_000)
              for (let f = 0; f < 6; f++) {
                await flushAsync(10)
                restoredFolk.prepare(folkTarget, folkView, 351 + f * 0.1)
              }
              releaseA(await serveWithManifest(`/characters/${bodyA}.chr`))
              await flushAsync(10)
              const cachedRebindAfter = r3b.avatar.status().playerAvatar
              const cachedRebindClaim = restoredFolk.characters?.claim(own) ?? 'hidden'
              restoredFolk.destroy()
              oldFolkB.destroy()

              check(
                offlineRebindAfter === bodyA && offlineRebindClaim === 'skinned'
                && firstFrameAvatar === 'player-one' && firstFrameClaim === 'skinned'
                && cachedRebindAfter === bodyA && cachedRebindClaim === 'skinned',
                `R3-3 phone rebindGpu with hung retry recovers offline (${offlineRebindAfter}/${offlineRebindClaim}) and shows cached animated backup on first restored frame (${firstFrameAvatar}/${firstFrameClaim} -> ${cachedRebindAfter}/${cachedRebindClaim})`,
              )
            }

            // R3-4: Switching bodies while worn / prevDesired race: player-one worn, use(A) hangs, use(B) fails,
            // and GPU rebinds -> animated player stays visible & desired body B recovers (never abandoned A).
            setBudgetTier('desktop')
            try {
              let failB = true
              let failPlayerOne = false
              let hangA = true
              let releaseA = null
              globalThis.fetch = async (url, init) => {
                const s = String(url)
                if (s.endsWith(`/${bodyA}.chr`)) {
                  if (hangA) {
                    hangA = false
                    return new Promise((resolve) => { releaseA = resolve })
                  }
                  return serveWithManifest(url, init)
                }
                if (s.endsWith(`/${bodyB}.chr`)) {
                  return failB ? { ok: false, status: 503 } : serveWithManifest(url, init)
                }
                if (s.endsWith('/player-one.chr') || s.endsWith('/style-c.chr')) {
                  return failPlayerOne ? { ok: false, status: 503 } : serveWithManifest(url, init)
                }
                return serveWithManifest(url, init)
              }
              const realFolk = await makeFolk([own])
              const r4 = boot('', { folk: realFolk })
              await flushAsync(10)
              assert.equal(r4.avatar.status().playerAvatar, 'player-one')
              const hungUseA = r4.avatar.use(bodyA).catch(() => null)
              await flushAsync(6)
              assert.ok(releaseA, 'R3-4: use(A) should hang while player-one stays worn')
              const duringHangA = r4.avatar.status().playerAvatar
              await r4.avatar.use(bodyB).catch(() => null)
              const afterFailedB = r4.avatar.status().playerAvatar
              const claimAfterFailedB = realFolk.characters?.claim(own) ?? 'hidden'

              // Rebind with player-one cached/available and B still offline -> player-one stays visible on first restored frame.
              const nextFolk = await makeFolk([own])
              await r4.avatar.rebindGpu({ device, march: folkMarch, folk: nextFolk })
              nextFolk.prepare(folkTarget, folkView, 380)
              const firstRestoredAvatar = r4.avatar.status().playerAvatar
              const firstRestoredClaim = nextFolk.characters?.claim(own) ?? 'hidden'

              // Settle abandoned hung use(A) with late success -> must NOT equip abandoned A.
              releaseA(await serveWithManifest(`/characters/${bodyA}.chr`))
              await hungUseA
              await flushAsync(10)
              const afterLateA = r4.avatar.status().playerAvatar

              // Also verify totally offline rebindGpu still recovers desired B (not abandoned A).
              failPlayerOne = true
              const offlineFolk = await makeFolk([own])
              await r4.avatar.rebindGpu({ device, march: folkMarch, folk: offlineFolk })
              failB = false
              failPlayerOne = false
              mock.timers.tick(30_000)
              for (let f = 0; f < 6; f++) {
                await flushAsync(10)
                offlineFolk.prepare(folkTarget, folkView, 411 + f * 0.1)
              }
              const recoveredAvatar = r4.avatar.status().playerAvatar
              const recoveredClaim = offlineFolk.characters?.claim(own) ?? 'hidden'
              offlineFolk.destroy()
              nextFolk.destroy()
              realFolk.destroy()

              check(
                duringHangA === 'player-one'
                && afterFailedB === 'player-one' && claimAfterFailedB === 'skinned'
                && firstRestoredAvatar === 'player-one' && firstRestoredClaim === 'skinned'
                && afterLateA === 'player-one'
                && recoveredAvatar === bodyB && recoveredClaim === 'skinned',
                `R3-4 worn body swap + prevDesired race keeps animated player visible and recovers B, not abandoned A (hangA=${duringHangA}, failB=${afterFailedB}/${claimAfterFailedB}, restored=${firstRestoredAvatar}/${firstRestoredClaim}, lateA=${afterLateA}, recovered=${recoveredAvatar}/${recoveredClaim})`,
              )
            } finally {
              setBudgetTier('phone')
            }

            // R4-1: Successful rebindGpu() with a worn player MUST still restore resident roster, NPC default, and per-NPC overrides.
            {
              globalThis.fetch = serveWithManifest
              const ped = { seed: 9101, sfResident: true, at: [10, 0, -40], yaw: 0 }
              const vip = { seed: 9102, sfResident: true, at: [20, 0, -40], yaw: 0 }
              const oldFolk = await makeFolk([own, ped, vip])
              const r41 = boot('', { folk: oldFolk })
              await flushAsync(14)
              await r41.avatar.setNpcDefault('style-c')
              await r41.avatar.setNpc(vip.seed, bodyA)
              await flushAsync(10)
              oldFolk.prepare(folkTarget, folkView, 440)
              assert.equal(r41.avatar.status().playerAvatar, 'player-one')
              const nextFolk = await makeFolk([own, ped, vip])
              await r41.avatar.rebindGpu({ device, march: folkMarch, folk: nextFolk })
              for (let f = 0; f < 6; f++) {
                await flushAsync(10)
                nextFolk.prepare(folkTarget, folkView, 445 + f * 0.1)
              }
              const stats = r41.avatar.status()
              const playerClaim = nextFolk.characters?.claim(own) ?? 'hidden'
              const pedClaim = nextFolk.characters?.claim(ped) ?? 'hidden'
              const vipClaim = nextFolk.characters?.claim(vip) ?? 'hidden'
              const vipSkin = nextFolk.characters?.avatarFor(vip)
              nextFolk.destroy()
              oldFolk.destroy()
              check(
                stats.playerAvatar === 'player-one' && playerClaim === 'skinned'
                && stats.npcDefaultAvatar === 'style-c'
                && vipSkin === bodyA
                && pedClaim === 'skinned' && vipClaim === 'skinned',
                `R4-1 rebindGpu with worn player preserves NPC roster, default, and overrides (player=${stats.playerAvatar}/${playerClaim}, npcDefault=${stats.npcDefaultAvatar}, vipSkin=${vipSkin}, ped=${pedClaim}, vip=${vipClaim})`,
              )
            }

            // R4-2: Slow/hanging desired body during GPU recovery equips previously worn player-one immediately without blocking, then upgrades to B.
            setBudgetTier('desktop')
            try {
              let hangB = true
              const pendingB = []
              globalThis.fetch = async (url, init) => {
                const s = String(url)
                if (s.endsWith(`/${bodyB}.chr`) && hangB) {
                  return new Promise((resolve) => { pendingB.push(resolve) })
                }
                return serveWithManifest(url, init)
              }
              const oldFolk = await makeFolk([own])
              const r42 = boot('', { folk: oldFolk })
              await flushAsync(10)
              assert.equal(r42.avatar.status().playerAvatar, 'player-one')
              const hungUseB = r42.avatar.use(bodyB).catch(() => null)
              await flushAsync(6)
              assert.ok(pendingB.length >= 1, 'R4-2: use(B) should hang before rebindGpu')
              const nextFolk = await makeFolk([own])
              await r42.avatar.rebindGpu({ device, march: folkMarch, folk: nextFolk })
              nextFolk.prepare(folkTarget, folkView, 470)
              const firstFrameAvatar = r42.avatar.status().playerAvatar
              const firstFrameClaim = nextFolk.characters?.claim(own) ?? 'hidden'
              // Now B becomes reachable; next 30 s cooldown upgrades from player-one to desired B.
              hangB = false
              mock.timers.tick(30_000)
              for (let f = 0; f < 6; f++) {
                await flushAsync(10)
                nextFolk.prepare(folkTarget, folkView, 501 + f * 0.1)
              }
              while (pendingB.length > 0) pendingB.shift()({ ok: false, status: 503 })
              await hungUseB
              await flushAsync(6)
              const upgradedAvatar = r42.avatar.status().playerAvatar
              const upgradedClaim = nextFolk.characters?.claim(own) ?? 'hidden'
              nextFolk.destroy()
              oldFolk.destroy()
              check(
                firstFrameAvatar === 'player-one' && firstFrameClaim === 'skinned'
                && upgradedAvatar === bodyB && upgradedClaim === 'skinned',
                `R4-2 rebindGpu during hanging use(B) equips worn player-one immediately then upgrades to B (first=${firstFrameAvatar}/${firstFrameClaim}, upgraded=${upgradedAvatar}/${upgradedClaim})`,
              )
            } finally {
              setBudgetTier('phone')
            }
          }
        } finally {
          setSkin(prevSkin)
        }
      }

      // Partial manifest with specialists populated and incomplete resident list still skins ordinary NPCs (#3252).
      {
        const specialistOnlyManifest = {
          version: 1,
          characters: [
            { name: 'npc-s01-sfpd-patrol', file: 'npc-s01-sfpd-patrol.chr' },
            { name: 'resident-01-tech-founder', file: 'resident-01-tech-founder.chr' },
          ],
        }
        globalThis.fetch = async (url, init) => String(url).endsWith('/characters/manifest.json')
          ? { ok: true, status: 200, json: async () => specialistOnlyManifest }
          : serve(url, init)
        const specialist = { seed: 43, sfSpecialist: 'npc-s01-sfpd-patrol', at: [15, 0, -40], yaw: 0 }
        const realFolk = await makeFolk([own, npc, specialist])
        boot('', {
          folk: realFolk,
          sfResidents: true,
          defaultResidentSkins: true,
        })
        for (let f = 0; f < 8; f++) {
          await flushAsync(10)
          realFolk.prepare(folkTarget, folkView, 50 + f * 0.1)
        }
        const npcSkin = realFolk.characters?.avatarFor(npc)
        const specSkin = realFolk.characters?.avatarFor(specialist)
        check((npcSkin === 'style-c' || npcSkin === 'player-one') && specSkin === 'npc-s01-sfpd-patrol' && realFolk.characters?.claim(npc) === 'skinned' && realFolk.characters?.claim(specialist) === 'skinned',
          `partial specialist manifest skins both specialists and ordinary NPCs (npc=${npcSkin}, specialist=${specSkin})`)
        realFolk.destroy()
      }

      // `?avatar=0` no longer falls back to a voxel figure: default rigged player avatar still loads.
      globalThis.fetch = serveWithManifest
      const ignored = boot('avatar=0')
      await flushAsync(10)
      check(ignored.avatar.status().playerAvatar === 'player-one' && ignored.folk.characters?.claim(own) === 'skinned',
        '?avatar=0 does not disable rigged characters or fall back to a voxel figure')
      ignored.folk.characters?.destroy()

      // Non-SF worlds (`/city`, generated towns where `WORLD.release === null`) still equip default player + residents (#3252).
      {
        const { defaultAvatarConfig } = await import('../../../engine/page/avatar-api.ts')
        const cityDefault = defaultAvatarConfig({ stageWorkbench: false, local: null, query: new URLSearchParams(''), playerSkin: 'player-one' })
        const cityNoPeople = defaultAvatarConfig({ stageWorkbench: false, local: null, query: new URLSearchParams('people=0'), playerSkin: 'player-one' })
        const workbench = defaultAvatarConfig({ stageWorkbench: true, local: null, query: new URLSearchParams(''), playerSkin: 'player-one' })
        const landing = defaultAvatarConfig({ stageWorkbench: false, local: {}, query: new URLSearchParams(''), playerSkin: 'player-one' })
        const sfLocal = defaultAvatarConfig({ stageWorkbench: false, local: { street: {}, residentSkins: true, playerAvatar: 'player-one' }, query: new URLSearchParams(''), playerSkin: 'player-one' })
        check(
          cityDefault.sfResidents === true && cityDefault.defaultResidentSkins === true && cityDefault.defaultPlayerAvatar === 'player-one'
          && cityNoPeople.sfResidents === false && cityNoPeople.defaultResidentSkins === false && cityNoPeople.defaultPlayerAvatar === 'player-one'
          && workbench.sfResidents === false && workbench.defaultPlayerAvatar === undefined
          && landing.sfResidents === false && landing.defaultPlayerAvatar === undefined
          && sfLocal.sfResidents === true && sfLocal.defaultResidentSkins === true && sfLocal.defaultPlayerAvatar === 'player-one',
          'defaultAvatarConfig enables skinned player + resident roster on /city (non-SF release) while keeping workbench & landing zero-cost',
        )
      }
    } finally { mock.timers.reset() }
  } finally {
    globalThis.createImageBitmap = prevCreateBitmap
    globalThis.fetch = prevFetch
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
      house_quarters() {},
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
    const { BrickPages } = await import('../../../engine/page/paged-bricks.ts')
    const pages = new BrickPages(null, 1 << 20, [], { podium: false, furniture: false, fine: false })
    pages.close()
    assert.equal(new URL(spawnedUrls.at(-1)).searchParams.get('tier'), 'phone', 'paged worker needs the phone survey budget')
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
  // The mover is hired by physics-bridge.ts, the on-foot shadow by person-shadow.ts.
  const pbSrc = ['physics-bridge', 'person-shadow'].map((n) => readFileSync(new URL(`../places/sf/main/${n}.ts`, import.meta.url), 'utf8')).join('\n')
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
  const baySrc = readFileSync(new URL('../../../engine/page/bay/tile-cache.ts', import.meta.url), 'utf8')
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

  // 10c. HeroHeat detaches backing buffers on lineage release.
  const heat = new HeroHeat([48, 24, 24], 1)
  heat.seedBlast(0)
  const rawHeatBuf = heat.values?.buffer
  check(rawHeatBuf && rawHeatBuf.byteLength > 0, `HeroHeat allocates backing buffer on blast (${rawHeatBuf?.byteLength ?? 0} B)`)
  heat.release()
  check(heat.values === undefined && rawHeatBuf.byteLength === 0,
    `HeroHeat.release() detaches backing ArrayBuffer immediately (byteLength=${rawHeatBuf.byteLength})`)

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
  const baySrc2 = readFileSync(new URL('../../../engine/page/bay/residency.ts', import.meta.url), 'utf8')
  const piecesSrc = readSource(new URL('../../../engine/page/pieces.ts', import.meta.url), 'utf8')
  const streetSrc = readFileSync(new URL('../../../kits/open-world/street/models-render.ts', import.meta.url), 'utf8')
  check(bootSrc.includes('need(c, x, z, x + 1, z + 1, 16)') && moverSrc.includes('need(core, target[0], target[1], target[0] + 1, target[1] + 1, 16, 8000)'),
    'boot.ts & mover.ts load single L1 tile on phone (avoiding 2x2=4 L1 corner spikes)')
  check(baySrc2.includes('if (took && level === 0) taken(core, entry.x0, entry.z0, size)'),
    'bay.ts only invokes setTaken/world_regrow on fine L0 pack arrival (never coarse L1/L2)')
  check(piecesSrc.includes('const PHONE_MAX_BENT = 4') && piecesSrc.includes('const phoneBentIdleMs = 1_500'),
    'pieces.ts caps phone piece.bent GPU buffers at 4 and sweeps farCut/idle bent buffers after 1.5 s')
  check(streetSrc.includes("const heavyFaceCap = () => (DEVICE === 'phone' ? 2 : Math.floor(BUDGET.maxStreetFaces / 3))") && streetSrc.includes("DEVICE === 'phone' && heavyCount > heavyCap"),
    'street.ts caps phone heavy smooth street car face buffers at 2 and actively downgrades oldest excess to coarse lod[0]')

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
