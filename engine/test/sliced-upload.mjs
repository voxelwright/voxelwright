// A sculpted car's tier is written over frames, never tens of megabytes in one task (#2269).
//
// The 2026-12-21 desktop report stalled 170-380 ms about every 10 s on the highway: each high tier (14-55 MB of RGBA8
// textures plus geometry) was written in one task whenever a car came within 24 m. This drives the real
// `createTierStorage` (and `createSlicedUpload` under it) with a fake device whose `nextFrame` counts frames, and holds
// every frame's bytes to the budget, with the bytes landing exactly where they were sent. No GPU, no timing.
import assert from 'node:assert/strict'

globalThis.GPUBufferUsage ??= { MAP_READ: 1, MAP_WRITE: 2, COPY_SRC: 4, COPY_DST: 8, INDEX: 16, VERTEX: 32, UNIFORM: 64, STORAGE: 128, INDIRECT: 256, QUERY_RESOLVE: 512 }
globalThis.GPUTextureUsage ??= { COPY_SRC: 1, COPY_DST: 2, TEXTURE_BINDING: 4, STORAGE_BINDING: 8, RENDER_ATTACHMENT: 16 }

const { createTierStorage } = await import('../page/sculpted-car-runtime/upload.ts')
const { measureSculpted } = await import('../page/sculpted-car-measure.ts')
globalThis.GPUShaderStage ??= { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 }
const { createSlicedUpload } = await import('../page/sliced-upload.ts')
const { VALOR_DUELIST_MANIFEST } = await import('../page/sculpted-car-manifest.ts')

const MB = 1024 * 1024
let passed = 0
const check = async (name, fn) => { await fn(); passed++; console.log(`  ok ${name}`) }

/** A device that keeps what is written, and the bytes written in each frame (task between `nextFrame`s). `features`: what it can compress. */
function fakeDevice(features = []) {
  const frames = [0]
  const buffers = [], textures = []
  const note = (n) => { frames[frames.length - 1] += n }
  /** What the texture compressor encoded into which level: its copies out of the block buffer. */
  const copies = []
  const device = {
    features: new Set(features),
    lost: new Promise(() => {}),
    createBindGroupLayout: () => ({}), createPipelineLayout: () => ({}), createSampler: () => ({}), createBindGroup: () => ({}),
    createShaderModule: () => ({}), createComputePipeline: () => { throw new Error('an encoder compiled in the frame') }, createComputePipelineAsync: async () => ({}),
    createCommandEncoder: () => ({
      beginComputePass: () => ({ setPipeline() {}, setBindGroup() {}, dispatchWorkgroups() {}, end() {} }),
      copyBufferToTexture: (_from, to, [w, h]) => copies.push({ label: to.texture.label, level: to.mipLevel, y: to.origin[1], w, h }),
      finish: () => ({}),
    }),
    createBuffer(d) {
      const b = { label: d.label, size: d.size, usage: d.usage, data: new Uint8Array(d.size), destroy() { b.gone = true } }
      if (d.mappedAtCreation) {
        b.getMappedRange = () => b.data.buffer
        b.unmap = () => note(d.size)
      }
      buffers.push(b)
      return b
    },
    createTexture(d) {
      const [w, h] = d.size
      const t = { label: d.label, levels: Array.from({ length: d.mipLevelCount ?? 1 }, (_, k) => new Uint8Array(Math.max(1, w >> k) * Math.max(1, h >> k) * 4)), width: w, createView: () => ({}), destroy() { t.gone = true } }
      textures.push(t)
      return t
    },
    queue: {
      submit() {},
      writeBuffer(buf, at, data, dataOffset = 0, size) {
        const src = new Uint8Array(data.buffer, data.byteOffset + dataOffset, size ?? data.byteLength - dataOffset)
        buf.data.set(src, at)
        note(src.byteLength)
      },
      writeTexture(dest, data, layout, [w, rows]) {
        if (dest.texture.label === 'tex-compress-stage') { // one band, on its way to be encoded
          assert.ok((layout.offset ?? 0) + rows * layout.bytesPerRow <= data.byteLength, 'the band lies within its level')
          note(rows * layout.bytesPerRow)
          return
        }
        const level = dest.texture.levels[dest.mipLevel]
        const y = dest.origin?.y ?? 0, rowBytes = layout.bytesPerRow, off = layout.offset ?? 0
        const tw = Math.max(1, dest.texture.width >> dest.mipLevel)
        assert.equal(rowBytes, w * 4)
        assert.equal(w, tw)
        level.set(new Uint8Array(data.buffer, data.byteOffset + off, rows * rowBytes), y * rowBytes)
        note(rows * rowBytes)
      },
      onSubmittedWorkDone: () => Promise.resolve(),
    },
  }
  // A frame begins when the wait resolves (as an animation frame's callback runs), not when it is asked for.
  const nextFrame = () => new Promise((resolve) => setTimeout(() => { frames.push(0); resolve() }, 0))
  return { device, frames, buffers, textures, copies, nextFrame }
}

const pattern = (n, seed) => { const a = new Uint8Array(n); for (let i = 0; i < n; i++) a[i] = (i * 31 + seed) & 255; return a }
const mips = (w, h, seed) => { const levels = []; for (let k = 0; ; k++) { const lw = Math.max(1, w >> k), lh = Math.max(1, h >> k); levels.push(pattern(lw * lh * 4, seed + k)); if (lw === 1 && lh === 1) break } return levels }

/** A high tier the size of the shipped ones: a 2048x2048 and a 1824x646 texture with mips, 12 MB of vertices. */
function heavyTier() {
  const images = [
    { name: 'paint', width: 2048, height: 2048, srgb: true, nearest: false, kind: 'color', clamp: false, levels: mips(2048, 2048, 1) },
    { name: 'decal', width: 1824, height: 646, srgb: true, nearest: false, kind: 'color', clamp: true, levels: mips(1824, 646, 7) },
  ]
  const geo = pattern(12 * MB + 4, 3).buffer
  const indices = new Uint32Array(pattern(2 * MB, 5).buffer)
  const mats = new Float32Array(pattern(4096, 9).buffer)
  const info = { triangles: 1000, tierKind: 'hero' }
  return { info, images, geo, indices, mats, rig: [], batches: [], shadowCount: 0 }
}

const slot = () => ({ id: 'test_car', manifest: VALOR_DUELIST_MANIFEST })

await check('a high tier is spread over frames, none over the budget', async () => {
  const f = fakeDevice(), budget = 4 * MB
  const store = createTierStorage(f.device, { destroy() {} }, { budgetBytes: budget, nextFrame: f.nextFrame })
  const decoded = heavyTier()
  const tier = await store.uploadTier(slot(), measureSculpted(decoded), 0, 0, 'mem://hi', 0)
  const total = f.frames.reduce((a, b) => a + b, 0)
  assert.ok(total > 30 * MB, `the fixture writes a real tier's size (${(total / MB).toFixed(1)} MB)`)
  const worst = Math.max(...f.frames)
  assert.ok(worst <= budget, `no frame writes over ${budget / MB} MB (worst ${(worst / MB).toFixed(1)} MB in ${f.frames.length} frames)`)
  assert.ok(f.frames.length >= Math.ceil(total / budget), 'the upload took as many frames as its bytes need')
  assert.equal(tier.timing.textureBytes, decoded.images.reduce((s, im) => s + im.levels.reduce((t, l) => t + l.byteLength, 0), 0) + 4)
  // Every byte landed where it was sent.
  const vbo = f.buffers.find((b) => b.label.endsWith('vertex'))
  assert.equal(vbo.size, (decoded.geo.byteLength + 3) & ~3)
  assert.deepEqual(vbo.data.subarray(0, decoded.geo.byteLength), new Uint8Array(decoded.geo))
  assert.ok(vbo.usage & GPUBufferUsage.VERTEX && vbo.usage & GPUBufferUsage.COPY_DST)
  const ibo = f.buffers.find((b) => b.label.endsWith('index'))
  assert.deepEqual(ibo.data, new Uint8Array(decoded.indices.buffer))
  for (const im of decoded.images) {
    const tex = f.textures.find((t) => t.label.endsWith(im.name))
    im.levels.forEach((lv, k) => assert.deepEqual(tex.levels[k], lv, `${im.name} level ${k}`))
  }
})

await check('behind the opaque loader a tier goes up at once, and is spread from the moment the loader goes', async () => {
  const f = fakeDevice(), budget = 4 * MB
  let loader = true
  const store = createTierStorage(f.device, { destroy() {} }, { budgetBytes: budget, nextFrame: f.nextFrame, unseen: () => loader })
  await store.uploadTier(slot(), measureSculpted(heavyTier()), 0, 0, 'mem://hi', 0)
  assert.equal(f.frames.length, 1, `no frame waited for (${f.frames.length} frames)`)
  loader = false
  const before = f.frames.length
  await store.uploadTier(slot(), measureSculpted(heavyTier()), 0, 0, 'mem://hi', 0)
  const after = f.frames.slice(before)
  assert.ok(after.length >= 7 && Math.max(...after) <= budget, `spread again (${after.length} frames, worst ${(Math.max(...after) / MB).toFixed(1)} MB)`)
})

await check('textures the device compresses are spread the same way, every row of every level encoded', async () => {
  const f = fakeDevice(['texture-compression-bc']), budget = 4 * MB
  const store = createTierStorage(f.device, { destroy() {} }, { budgetBytes: budget, nextFrame: f.nextFrame })
  const decoded = heavyTier()
  const tier = await store.uploadTier(slot(), measureSculpted(decoded), 0, 0, 'mem://hi', 0)
  assert.ok(f.frames.reduce((a, b) => a + b, 0) > 30 * MB, 'the page still sends the raw bytes')
  const worst = Math.max(...f.frames)
  assert.ok(worst <= budget, `no frame writes over ${budget / MB} MB (worst ${(worst / MB).toFixed(1)} MB in ${f.frames.length} frames)`)
  const paint = f.copies.filter((c) => c.label.endsWith('paint'))
  for (let k = 0; k < 12; k++) {
    const side = Math.max(4, 2048 >> k), bands = paint.filter((c) => c.level === k).sort((a, b) => a.y - b.y)
    let y = 0
    for (const b of bands) { assert.equal(b.y, y); assert.equal(b.w, side); y += b.h }
    assert.equal(y, side, `level ${k} is encoded to its last row`)
  }
  assert.ok(tier.timing.textureBytes < 12 * MB, 'and it keeps a quarter of them')
})

await check('two cars loading at once share one budget a frame', async () => {
  const f = fakeDevice(), budget = 4 * MB
  const store = createTierStorage(f.device, { destroy() {} }, { budgetBytes: budget, nextFrame: f.nextFrame })
  await Promise.all([store.uploadTier(slot(), measureSculpted(heavyTier()), 0, 0, 'mem://a', 0), store.uploadTier({ ...slot(), id: 'other_car' }, measureSculpted(heavyTier()), 0, 0, 'mem://b', 0)])
  const worst = Math.max(...f.frames)
  assert.ok(worst <= budget, `no frame writes over ${budget / MB} MB between both (worst ${(worst / MB).toFixed(1)} MB)`)
})

await check('a VLOD1 base (L1-L4) is spread over frames and its tiers appear only when all are written', async () => {
  const f = fakeDevice(), budget = 4 * MB
  const store = createTierStorage(f.device, { destroy() {} }, { budgetBytes: budget, nextFrame: async () => { seen.push(s.tiers.filter(Boolean).length); await f.nextFrame() } })
  const seen = []
  const s = { ...slot(), tiers: [null, null, null, null, null], understructure: null, baseGpuBytes: 0, hiGpuBytes: 0, baseRig: null }
  const tier = (level, mb) => ({ level, geo: pattern(mb * MB, level).buffer, indices: new Uint32Array(pattern(MB, level + 1).buffer), tierKind: 'coarse', vertices: 10, triangles: 10, counts: { interior: 0, glass: 0 }, shadowCount: 0, batches: [] })
  const decoded = {
    mats: new Float32Array(pattern(4096, 2).buffer),
    images: [{ name: 'paint', width: 2048, height: 2048, srgb: true, nearest: false, kind: 'color', clamp: false, levels: mips(2048, 2048, 4) }],
    tiers: [tier(1, 8), tier(2, 4), tier(3, 2), tier(4, 1)],
    rig: [],
    info: { sha256: '', name: 'test', bytes: 0, materials: 1, textures: 1, geometryMs: 0, decodeMs: 0 },
  }
  const { primary } = await store.uploadVlodBase(s, measureSculpted(decoded), 0, 0, 'mem://base')
  assert.ok(Math.max(...f.frames) <= budget, `no frame over budget (worst ${(Math.max(...f.frames) / MB).toFixed(1)} MB)`)
  assert.ok(f.frames.length > 5, 'the base took several frames')
  assert.ok(seen.every((n) => n === 0), `no tier is on the slot while others are still being written (${seen.join(',')})`)
  assert.equal(s.tiers.filter(Boolean).length, 4)
  assert.equal(s.tiers[1], primary)
  assert.deepEqual(primary.model.levels.map((l) => l.level), [1, 2, 3, 4])
})

await check('a row wider than the budget is still written whole, alone in its frame', async () => {
  const f = fakeDevice()
  const w = createSlicedUpload(f.device, { budgetBytes: 4096, nextFrame: f.nextFrame })
  await w.buffer('small', new Uint8Array(100), GPUBufferUsage.VERTEX)
  await w.texture({ size: [2048, 4], mipLevelCount: 1 }, { width: 2048, height: 4, levels: [pattern(2048 * 4 * 4, 2)] })
  w.finish()
  assert.deepEqual(f.frames.slice(1), [8192, 8192, 8192, 8192])
  assert.equal(w.bytes, 100 + 4 * 8192)
})

await check('a load that fails or is dropped midway stops and leaves nothing on the GPU', async () => {
  for (const how of ['fails', 'is dropped']) {
    const f = fakeDevice()
    let wanted = true
    const store = createTierStorage(f.device, { destroy() {} }, { budgetBytes: 4 * MB, nextFrame: async () => { if (how === 'is dropped' && f.frames.length === 5) wanted = false; await f.nextFrame() } })
    if (how === 'fails') { const write = f.device.queue.writeTexture; f.device.queue.writeTexture = (...a) => { if (a[0].texture.label.endsWith('decal')) throw new Error('no room'); write(...a) } }
    await assert.rejects(store.uploadTier(slot(), measureSculpted(heavyTier()), 0, 0, 'mem://hi', 0, () => wanted), how === 'fails' ? /no room/ : { name: 'AbortError' })
    await new Promise((r) => setTimeout(r, 5))
    const made = [...f.buffers, ...f.textures].filter((r) => /^sculpted-/.test(r.label))
    assert.ok(made.length >= 2 && made.every((r) => r.gone), `${how}: ${made.filter((r) => !r.gone).map((r) => r.label)} left`)
    if (how === 'is dropped') assert.ok(f.frames.length <= 7, `it stopped at once (${f.frames.length} frames)`)
  }
})

await check('a hidden tab, which gets no animation frames, still finishes its upload', async () => {
  const was = globalThis.requestAnimationFrame
  globalThis.requestAnimationFrame = () => 0
  try {
    const f = fakeDevice(), w = createSlicedUpload(f.device, { budgetBytes: 4096 })
    await w.buffer('away', new Uint8Array(3 * 4096), GPUBufferUsage.VERTEX)
    assert.equal(w.bytes, 3 * 4096)
  } finally { globalThis.requestAnimationFrame = was }
})

await check('small uploads share one frame', async () => {
  const f = fakeDevice()
  const w = createSlicedUpload(f.device, { budgetBytes: MB, nextFrame: f.nextFrame })
  for (let i = 0; i < 10; i++) await w.buffer(`b${i}`, new Uint8Array(1000), GPUBufferUsage.STORAGE)
  w.finish()
  assert.equal(f.frames.length, 1)
  assert.equal(w.slices, 1)
})

console.log(`sliced-upload: ${passed} passed`)
