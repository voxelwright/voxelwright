// Headless checks for #1878: the pipelines a first storefront, car normal map and destruction used to compile after the
// loader are made behind it, once a device, and the dynamic-SBV renderer shares one compile per pipeline and forgets a
// failed warmup. Real modules on a mock device; no GPU.
//
//   node --test games/voxels-world/test/first-use-warmup.mjs
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { firstUseWarmupProviders } from '../places/sf/main/first-use-warmup.ts'
import { createDynamicSbvRenderer, warmDynamicSbvPipelines } from '../../../engine/page/dynamic-sbv.ts'
import { createSbvEnsureGate } from '../places/sf/main/sbv-ensure-gate.ts'
import { warmCharacterPipelines, warmDrawCharacterPipelines } from '../../../kits/characters/characters.ts'
import { warmHizPipelines } from '../../../engine/page/hiz-cull.ts'
import { createHeroRenderer, warmHeroShadowPipelines } from '../../../engine/page/hero-mesh.ts'
import { warmAvbdRubblePipelines } from '../../../engine/page/avbd-rubble.ts'
import { warmCleavePipelines } from '../../../engine/page/cleave.ts'
import { warmNormalOctPipelines } from '../../../engine/page/normal-oct.ts'
import { getPipelineRegistrySnapshot, initPipelineRegistry, markLoaderDismissed, runHiddenWarmupFrames } from '../../../engine/page/pipeline-registry.ts'
import { warmStorefrontSignPipelines } from '../../../engine/page/storefront-signs.ts'

globalThis.GPUShaderStage ??= { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 }
globalThis.GPUBufferUsage ??= { MAP_READ: 1, MAP_WRITE: 2, COPY_SRC: 4, COPY_DST: 8, INDEX: 16, VERTEX: 32, UNIFORM: 64, STORAGE: 128, INDIRECT: 256, QUERY_RESOLVE: 512 }
globalThis.GPUTextureUsage ??= { COPY_SRC: 1, COPY_DST: 2, TEXTURE_BINDING: 4, STORAGE_BINDING: 8, RENDER_ATTACHMENT: 16 }

const tick = () => new Promise((r) => setTimeout(r, 0))

/** An object that answers any property or call with another such object, so a renderer can be built without a GPU. */
function stub(name) {
  return new Proxy(function stubbed() {}, {
    get: (_t, key) => (key === 'then' ? undefined : key === 'label' ? name : key === Symbol.toPrimitive ? () => 0 : stub(`${name}.${String(key)}`)),
    apply: () => stub(`${name}()`),
  })
}

/**
 * A device whose pipeline creation is recorded and can be held or failed. Everything else is a stub.
 * `hold` makes compiles wait for `release()`, `failNext(n, label?)` rejects the next `n` compiles (of labels matching `label`).
 */
function mockDevice() {
  const compiled = []
  const allocated = { buffers: 0, textures: 0 }
  let gate = null
  let failures = 0
  let failLabel = null
  const make = (kind) => async (desc) => {
    compiled.push({ kind, label: desc.label ?? '' })
    if (gate) await gate.promise
    await tick()
    if (failures > 0 && (!failLabel || failLabel.test(desc.label ?? ''))) { failures--; throw new Error(`compile failed: ${desc.label}`) }
    return { label: desc.label, kind, getBindGroupLayout: () => stub('bgl') }
  }
  const own = {
    features: new Set(),
    limits: { maxTextureDimension2D: 8192 },
    createTexture: () => { allocated.textures++; return stub('texture') },
    createBuffer: (d) => { allocated.buffers++; return { label: d.label, size: d.size, getMappedRange: () => new ArrayBuffer(d.size), unmap() {}, destroy() {}, mapAsync: async () => {} } },
    createShaderModule: (d) => ({ label: d.label, getCompilationInfo: async () => ({ messages: [] }) }),
    createRenderPipelineAsync: make('render'),
    createComputePipelineAsync: make('compute'),
    compiled,
    allocated,
    hold() {
      let release
      gate = { promise: new Promise((r) => { release = r }) }
      return () => { gate = null; release() }
    },
    failNext(n, label = null) { failures = n; failLabel = label },
  }
  return new Proxy(own, { get: (t, k) => (k in t ? t[k] : stub(String(k))) })
}

const fresh = () => {
  const device = mockDevice()
  initPipelineRegistry(device)
  return device
}

const phasesOf = (device) => getPipelineRegistrySnapshot(device).byPhase

// ── (a) phones register the storefront and normal-oct pipelines, and only pipelines ────────────────────────────────────

test('the first-use providers are the same on a phone, each in the first5m phase and each alone', () => {
  const device = fresh()
  const calls = []
  const warmers = {
    storefrontSigns: async (d, f) => { calls.push(['signs', d, f]) },
    normalOct: async (d) => { calls.push(['normal', d]) },
    avbdRubble: async (d, f) => { calls.push(['rubble', d, f]) },
    cleave: async (d, f) => { calls.push(['cleave', d, f]) },
    dynamicSbv: async (d, f) => { calls.push(['sbv', d, f]) },
    heroShadows: async (d) => { calls.push(['heroShadows', d]) },
    characters: async (d, f, skinCache) => { calls.push(['characters', d, f, skinCache]) },
  }
  const providers = firstUseWarmupProviders({ device, format: 'rg11b10ufloat', phone: true, query: new URLSearchParams(), off: new Set(), warmers })
  assert.deepEqual(providers.map((p) => p.id), [
    'first-use-storefront-signs', 'first-use-normal-oct', 'first-use-characters', 'first-use-dynamic-sbv', 'first-use-rubble', 'first-use-cleave',
  ])
  for (const p of providers) assert.deepEqual(p.phases, ['first5m'], `${p.id} must warm in first5m`)
  return Promise.all(providers.map((p) => p.warm())).then(() => {
    assert.deepEqual(calls.map((c) => c[0]).sort(), ['characters', 'cleave', 'normal', 'rubble', 'sbv', 'signs'])
    assert.equal(calls.find((c) => c[0] === 'characters')[3], false, 'a phone never warms the skinning-cache variants')
    assert.equal(calls.find((c) => c[0] === 'signs')[2], 'rg11b10ufloat', 'the sign pipelines are made for the scene format')
  })
})

test('the rubble pipelines stay out when the page runs without them', () => {
  const device = fresh()
  const base = { device, format: 'rgba16float', phone: false, warmers: {} }
  const ids = (extra) => firstUseWarmupProviders({ ...base, query: new URLSearchParams(), off: new Set(), ...extra }).map((p) => p.id)
  assert.ok(!ids({ query: new URLSearchParams('avbd=0') }).includes('first-use-rubble'))
  assert.ok(!ids({ off: new Set(['avbd']) }).includes('first-use-rubble'))
  assert.ok(ids({}).includes('first-use-rubble'))
})

test('tier2 registers the first-use providers for every honest boot, not only on desktop', () => {
  const src =
    readFileSync(new URL('../places/sf/main/tier2.ts', import.meta.url), 'utf8') + '\n'
    + readFileSync(new URL('../places/sf/main/tier2-boot-gate.ts', import.meta.url), 'utf8')
  const at = src.indexOf('firstUseWarmupProviders({')
  assert.ok(at > 0, 'tier2 calls firstUseWarmupProviders')
  const guard = src.lastIndexOf('if (', at)
  assert.equal(src.slice(guard, src.indexOf('{', guard) + 1).replace(/\s+/g, ' '), 'if (honestBoot) {', 'guarded by honestBoot alone, so a phone gets them')
})

// ── pipelines are made once a device, in a prewarm phase, and a later remake compiles nothing ──────────────────────────

test('storefront sign pipelines compile in first5m and a phone remaking its signs pass after the loader compiles nothing', async () => {
  const device = fresh()
  await warmStorefrontSignPipelines(device, 'rgba16float')
  const first = device.compiled.length
  assert.ok(first >= 4 && first % 2 === 0, `a lit and a velocity pipeline per variant, got ${first}`)
  assert.deepEqual(new Set(device.compiled.map((c) => c.label)), new Set(['storefront-signs', 'storefront-signs-vel']))
  assert.equal(phasesOf(device).lazy, 0)
  assert.equal(phasesOf(device).first5m, first)
  markLoaderDismissed(device)
  await warmStorefrontSignPipelines(device, 'rgba16float')
  assert.equal(device.compiled.length, first, 'a second warm after the loader asks the registry for nothing')
  assert.equal(getPipelineRegistrySnapshot(device).latePipelineCompiles, 0)
})

test('normal-oct pipelines: three, first5m, once a device, and a failed build is tried again', async () => {
  const device = fresh()
  device.failNext(1)
  await assert.rejects(warmNormalOctPipelines(device))
  device.failNext(0)
  const before = device.compiled.length
  await warmNormalOctPipelines(device)
  assert.ok(device.compiled.length > before, 'the failure was forgotten and the warm built again')
  const total = device.compiled.length
  await warmNormalOctPipelines(device)
  assert.equal(device.compiled.length, total, 'and once built, never again')
  assert.ok(device.compiled.some((c) => c.label === 'normal-oct-fs_oct') && device.compiled.some((c) => c.label === 'normal-oct-fs_rgb') && device.compiled.some((c) => c.label === 'normal-oct-fs_mip'))
  assert.equal(phasesOf(device).lazy, 0)
})

test('the first destruction compiles nothing: rubble (8) and cleave (2) are made in first5m, once', async () => {
  const device = fresh()
  await Promise.all([warmAvbdRubblePipelines(device, 'rgba16float'), warmAvbdRubblePipelines(device, 'rgba16float'), warmCleavePipelines(device, 'rgba16float')])
  const labels = device.compiled.map((c) => c.label).sort()
  assert.equal(labels.filter((l) => l.startsWith('avbd-')).length, 8, `eight rubble pipelines, got ${labels}`)
  assert.equal(labels.filter((l) => l.startsWith('cleave')).length, 2)
  assert.equal(phasesOf(device).lazy, 0, 'none left to the first impact')
  markLoaderDismissed(device)
  await warmAvbdRubblePipelines(device, 'rgba16float')
  await warmCleavePipelines(device, 'rgba16float')
  assert.equal(device.compiled.length, 10)
  assert.equal(getPipelineRegistrySnapshot(device).latePipelineCompiles, 0)
})

// ── hero shadows: made behind the loader where the pass is on, and the first car's shadow compiles nothing ────────────

const SHADOW_LABELS = ['hero-shadow-cap', 'hero-shadow-carved', 'hero-shadow-solid']

/** `mockDevice` with what a hero renderer reads, and its synchronous pipeline creation recorded rather than stubbed. */
function heroDevice() {
  const device = fresh()
  Object.assign(device.limits, { maxTextureDimension3D: 2048, minUniformBufferOffsetAlignment: 256 })
  device.lost = new Promise(() => {})
  device.popErrorScope = async () => null
  const sync = []
  device.createRenderPipeline = (desc) => { sync.push(desc.label); return { label: desc.label } }
  return { device, sync }
}

/** A one-triangle HMS1 mesh with a 128 px atlas, written by hand: `packHeroMesh` needs the built core. */
function triangleHms() {
  const atlasAt = 32 + 16 + 3 * 20 + 8
  const bytes = new Uint8Array(atlasAt + 128 * 128 * 4)
  const dv = new DataView(bytes.buffer)
  // 'HMS1', total, vertices, indices, ranges, atlas width and height; then one paint range of three indices.
  ;[0x31534d48, bytes.length, 3, 3, 1, 128, 128, 0, 0, 3, 0, 0].forEach((v, i) => dv.setUint32(i * 4, v, true))
  // Half-float positions (0,0,0), (1,0,0), (0,1,0) with w = 1; then the indices 0, 1, 2.
  ;[[0, 0], [0x3c00, 0], [0, 0x3c00]].forEach(([x, y], i) => [x, y, 0, 0x3c00].forEach((v, k) => dv.setUint16(48 + i * 20 + k * 2, v, true)))
  ;[0, 1, 2].forEach((v, i) => dv.setUint16(48 + 60 + i * 2, v, true))
  return bytes
}

/** One car's skin in a real renderer, and a call that casts its shadow into cascade 0. */
async function heroCar(device) {
  const size = [4, 4, 4]
  const mesh = triangleHms()
  const payload = () => mesh.slice().buffer
  const renderer = await createHeroRenderer(device, async () => ({ ok: true, status: 200, arrayBuffer: async () => payload() }))
  const skin = await renderer.loadSkin('car', 1, {
    descriptor: { version: 1, url: '/car.hms', sha256: createHash('sha256').update(mesh).digest('hex'), byteLength: mesh.byteLength },
    baseline: { size, kinds: new Uint8Array(64).fill(1) }, charts: [[0, 0, 0, 0, 1, 1]],
  })
  const shadows = {
    uniformBuffer: stub('shadow-uniform'),
    stats: () => ({ sunDir: [0, 1, 0], snappedOrigins: [[0, 0, 0], [0, 0, 0]], cascadeRadii: [1000, 4000], cascade0Alone: 500 }),
  }
  const worldMat = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]
  /** Records cascade 0 and returns the pipelines it bound. */
  const record = () => {
    const bound = []
    renderer.recordShadow({ setPipeline: (p) => bound.push(p.label), setBindGroup() {}, setVertexBuffer() {}, setIndexBuffer() {}, draw() {}, drawIndexed() {} }, 0)
    return bound
  }
  return { cast: () => renderer.castShadows(shadows, [{ skin, worldMat }]), record, stats: () => renderer.shadowStats() }
}

const firstUse = (extra) => firstUseWarmupProviders({
  format: 'rgba16float', phone: false, dynShadows: true, query: new URLSearchParams(), off: new Set(), ...extra,
})

test('hero shadows: the loader makes all three with no buffer or texture, and the first car\'s shadow compiles nothing', async () => {
  const { device, sync } = heroDevice()
  const provider = firstUse({ device }).find((p) => p.id === 'first-use-hero-shadows')
  assert.ok(provider, 'a med boot warms the hero shadow pipelines')
  assert.deepEqual(provider.phases, ['first5m'])
  await provider.warm()
  assert.deepEqual(device.compiled.map((c) => c.label).sort(), SHADOW_LABELS)
  assert.deepEqual(device.allocated, { buffers: 0, textures: 0 })
  assert.equal(phasesOf(device).first5m, 3)
  markLoaderDismissed(device)
  await provider.warm()
  const car = await heroCar(device)
  assert.equal(car.cast(), true)
  assert.deepEqual(car.record(), ['hero-shadow-solid'], 'the car is drawn into the shadow map with a warmed pipeline')
  assert.ok(car.stats().draws > 0)
  assert.equal(device.compiled.length, 3)
  assert.deepEqual(sync, [], 'nothing compiled synchronously')
  assert.equal(getPipelineRegistrySnapshot(device).latePipelineCompiles, 0)
})

test('hero shadows: not warmed where the shadow pass is off', () => {
  const ids = (extra) => firstUse({ device: fresh(), warmers: {}, ...extra }).map((p) => p.id)
  assert.ok(ids({}).includes('first-use-hero-shadows'))
  assert.ok(!ids({ phone: true, dynShadows: false }).includes('first-use-hero-shadows'), 'min, and a med phone')
  assert.ok(!ids({ off: new Set(['dynShadows']) }).includes('first-use-hero-shadows'))
  const gate = readFileSync(new URL('../places/sf/main/tier2-boot-gate.ts', import.meta.url), 'utf8')
  assert.match(gate, /firstUseWarmupProviders\(\{[^}]*dynShadows: pipelines\.dynShadowsEnabled/, 'the boot passes the pass\'s own switch')
})

test('hero shadows: a car drawn while the warmup compiles casts no shadow that frame rather than compile again', async () => {
  const { device, sync } = heroDevice()
  const car = await heroCar(device)
  const release = device.hold()
  const warming = warmHeroShadowPipelines(device)
  assert.equal(car.cast(), false)
  assert.deepEqual(sync, [])
  release()
  await warming
  assert.equal(car.cast(), true)
  assert.equal(device.compiled.length, 3)
  assert.deepEqual(sync, [])
})

test('hero shadows: a failed warmup is forgotten, and a device never warmed still draws them', async () => {
  const { device, sync } = heroDevice()
  device.failNext(1, /^hero-shadow-/)
  await assert.rejects(warmHeroShadowPipelines(device))
  await warmHeroShadowPipelines(device)
  assert.equal(device.compiled.length, 6, 'the second warm compiled again')

  const cold = heroDevice()
  const car = await heroCar(cold.device)
  assert.equal(car.cast(), true, 'the shadow pass turned on in play')
  assert.deepEqual(cold.sync.sort(), SHADOW_LABELS)
  assert.deepEqual(sync, [])
})

// ── dynamic-sbv: one compile per trace pipeline, and a failed warmup can be tried again ───────────────────────────────

const sbvDescs = () => {
  const words = new Uint32Array(16)
  words[0] = 1
  return words
}
const renderTarget = (format) => ({ size: [64, 64], format, depth: stub('depth'), color: stub('color'), view: stub('view') })

test('dynamic-sbv: frames asking for one trace pipeline while it compiles share a single compile', async () => {
  const device = fresh()
  const sbv = createDynamicSbvRenderer(device, { format: 'rgba16float' })
  await sbv.warm()
  const warmed = device.compiled.length
  assert.ok(warmed >= 6, `cull, bin, sun and two trace pipelines compile in the warm, got ${warmed}`)
  sbv.setRawDescriptors(sbvDescs(), 1, { positionsF64: new Float64Array(3) })
  const release = device.hold()
  const enc = stub('encoder')
  for (let frame = 0; frame < 5; frame++) sbv.render(enc, renderTarget('bgra8unorm'), stub('view'), { format: 'bgra8unorm' })
  await tick()
  const extra = device.compiled.slice(warmed).filter((c) => c.label.startsWith('dynamic-sbv-trace-bgra8unorm:0'))
  assert.equal(extra.length, 1, `five frames, one compile; got ${extra.length}`)
  release()
  await tick()
  sbv.destroy()
})

test('dynamic-sbv: a failed warmup is forgotten so the next warm builds again', async () => {
  const device = fresh()
  const sbv = createDynamicSbvRenderer(device, { format: 'rgba16float' })
  // One of its own pipelines fails once (the Hi-Z pair failing is the test above).
  device.failNext(1, /^dynamic-sbv-/)
  await assert.rejects(sbv.warm())
  assert.equal(sbv.ready, false)
  const afterFail = device.compiled.length
  await sbv.warm()
  assert.ok(device.compiled.length > afterFail, 'the second warm compiled again instead of replaying the rejection')
  assert.equal(sbv.ready, true)
  assert.equal(phasesOf(device).lazy, 0, 'its pipelines are first5m, none lazy')
  sbv.destroy()
})

// ── Hi-Z: one pair of pipelines a device, and a failed build does not poison the next pyramid ─────────────────────────

const hizCompiles = (device) => device.compiled.filter((c) => c.label.startsWith('hiz-spd')).length

test('hi-z: the previous and current pyramid of a renderer share one pair of pipelines', async () => {
  const device = fresh()
  const sbv = createDynamicSbvRenderer(device, { format: 'rgba16float' })
  await sbv.warm()
  assert.equal(hizCompiles(device), 2, 'two pyramids, two compiles, not four')
  sbv.destroy()
})

test('hi-z: a failed warmup is forgotten, so the renderer that asked can try again and recover', async () => {
  const device = fresh()
  device.failNext(1, /^hiz-spd/)
  const sbv = createDynamicSbvRenderer(device, { format: 'rgba16float' })
  await assert.rejects(sbv.warm())
  assert.equal(sbv.ready, false)
  await sbv.warm()
  assert.equal(sbv.ready, true, 'the rejection was not replayed')
  sbv.destroy()
})

// ── dynamic-sbv: the loader's warmup makes pipelines and allocates nothing ────────────────────────────────────────────

test('dynamic-sbv: the pipelines-only warmup allocates no buffer or texture, and the renderer then compiles nothing', async () => {
  const device = fresh()
  await warmDynamicSbvPipelines(device, 'rg11b10ufloat')
  assert.deepEqual(device.allocated, { buffers: 0, textures: 0 })
  const labels = device.compiled.map((c) => c.label).sort()
  assert.deepEqual(labels, [
    'dynamic-sbv-bin-tiles', 'dynamic-sbv-cull-pass1', 'dynamic-sbv-cull-pass2', 'dynamic-sbv-sun-overlay',
    'dynamic-sbv-trace-rg11b10ufloat:0', 'dynamic-sbv-trace-rg11b10ufloat:1', 'hiz-spd-base-pipe', 'hiz-spd-tail-pipe',
  ])
  assert.equal(phasesOf(device).lazy, 0)
  const warmed = device.compiled.length
  markLoaderDismissed(device)
  const sbv = createDynamicSbvRenderer(device, { format: 'rg11b10ufloat' })
  await sbv.warm()
  assert.equal(device.compiled.length, warmed, 'the first blast compiles nothing')
  assert.equal(getPipelineRegistrySnapshot(device).latePipelineCompiles, 0)
  assert.equal(sbv.ready, true)
  sbv.destroy()
})

test('dynamic-sbv: a failed pipelines-only warmup is forgotten and the next one builds', async () => {
  const device = fresh()
  device.failNext(1, /^dynamic-sbv-/)
  await assert.rejects(warmDynamicSbvPipelines(device, 'rgba16float'))
  await warmDynamicSbvPipelines(device, 'rgba16float')
  await warmHizPipelines(device)
})

// ── characters ────────────────────────────────────────────────────────────────────────────────────────────────────────

test('characters: a phone warms lit, velocity and aux pipelines and allocates nothing; the skin cache adds six', async () => {
  const device = fresh()
  await warmCharacterPipelines(device, 'rg11b10ufloat', { skinCache: false })
  assert.equal(device.compiled.length, 6)
  assert.ok(device.compiled.some((c) => c.label === 'char-vel:rg11b10ufloat:0') && device.compiled.some((c) => c.label === 'char-lit:rg11b10ufloat:0'))
  assert.deepEqual(device.allocated, { buffers: 0, textures: 0 })
  assert.equal(phasesOf(device).lazy, 0)
  await warmCharacterPipelines(device, 'rg11b10ufloat', { skinCache: false })
  assert.equal(device.compiled.length, 6, 'once a device')
  await warmCharacterPipelines(device, 'rg11b10ufloat', { skinCache: true })
  assert.equal(device.compiled.length, 12)
})

test('characters: first-use boot wiring warms char-gi-probe only for GI-capable sessions (#2017)', async () => {
  const devOn = fresh()
  const provOn = firstUse({ device: devOn, gi: true }).find((p) => p.id === 'first-use-characters')
  assert.ok(provOn)
  await provOn.warm()
  assert.equal(devOn.compiled.filter((c) => c.kind === 'compute' && c.label === 'char-gi-probe').length, 1)
  assert.deepEqual(devOn.allocated, { buffers: 0, textures: 0 })

  for (const [label, extra] of [
    ['gi: false', { gi: false }],
    ['gi omitted', {}],
    ['off has gi', { gi: true, off: new Set(['gi']) }],
    ['?gi=0', { gi: true, query: new URLSearchParams('gi=0') }],
    ['?charGi=0', { gi: true, query: new URLSearchParams('charGi=0') }],
  ]) {
    const dev = fresh()
    const prov = firstUse({ device: dev, ...extra }).find((p) => p.id === 'first-use-characters')
    await prov.warm()
    assert.equal(dev.compiled.filter((c) => c.kind === 'compute').length, 0, `${label}: zero compute compiles`)
  }

  const gateSrc = readFileSync(new URL('../places/sf/main/tier2-boot-gate.ts', import.meta.url), 'utf8')
  assert.match(gateSrc, /firstUseWarmupProviders\(\{[^}]*\bgi:/, 'tier2-boot-gate passes GI switch')
  const prewarmSrc = readFileSync(new URL('../places/sf/main/pipeline-prewarm.ts', import.meta.url), 'utf8')
  assert.match(prewarmSrc, /warmCharacterPipelines\([\s\S]*?giProbe:/, 'pipeline-prewarm passes giProbe switch')
})

test('characters: warmDrawCharacterPipelines exercises char-vel/char-lit pre-dismiss with zero leaks or post-dismiss cold_draws (#1658, #1924)', async (t) => {
  const prevRenderPass = globalThis.GPURenderPassEncoder
  const setPipelines = []
  class MockRenderPassEncoder {
    setPipeline(p) { setPipelines.push(p) }
    setBindGroup() {}
    setVertexBuffer() {}
    setIndexBuffer() {}
    draw() {}
    drawIndexed() {}
    end() {}
  }
  globalThis.GPURenderPassEncoder = MockRenderPassEncoder
  t.after(() => { globalThis.GPURenderPassEncoder = prevRenderPass })

  const base = mockDevice()
  let liveWarmupBuffers = 0
  let liveWarmupTextures = 0
  const device = new Proxy(Object.assign(base, {
    createBuffer: (d) => {
      const w = String(d?.label ?? '').startsWith('warmup-')
      if (w) liveWarmupBuffers++
      return {
        label: d?.label ?? '',
        size: d?.size ?? 0,
        getMappedRange: () => new ArrayBuffer(d?.size ?? 0),
        unmap() {},
        destroy() { if (w) liveWarmupBuffers-- },
        mapAsync: async () => {},
      }
    },
    createTexture: (d) => {
      const w = String(d?.label ?? '').startsWith('warmup-')
      if (w) liveWarmupTextures++
      return {
        label: d?.label ?? '',
        createView: () => stub('view'),
        destroy() { if (w) liveWarmupTextures-- },
      }
    },
    createCommandEncoder: () => ({
      beginRenderPass: () => new MockRenderPassEncoder(),
      finish: () => ({}),
    }),
    pushErrorScope() {},
    popErrorScope: async () => null,
    queue: {
      submit() {},
      writeBuffer() {},
      onSubmittedWorkDone: async () => {},
    },
  }), { get: (target, k) => (k in target ? target[k] : stub(String(k))) })

  initPipelineRegistry(device)
  await warmCharacterPipelines(device, 'rg11b10ufloat', { skinCache: true })
  const march = {
    globals: stub('globals'),
    sun: { all: stub('sun-all') },
    localLights: { buffer: stub('localLights') },
    tubeLights: { buffer: stub('tubeLights') },
    knobs: { buffer: stub('knobs') },
    dynShadowSource: () => ({ uniform: stub('dynU'), view: stub('dynV'), sampler: stub('dynS') }),
  }
  const res = await runHiddenWarmupFrames(device, {
    sceneFormat: 'rg11b10ufloat',
    displayFormat: 'bgra8unorm',
    frames: 2,
    effects: {
      sceneVel: (ctx) => ctx.frameIndex === 0 ? warmDrawCharacterPipelines(device, ctx.encoder, 'rg11b10ufloat', march, ctx) : true,
    },
  })
  assert.deepEqual(res.coveredEffects, ['sceneVel'])
  assert.equal(liveWarmupBuffers, 0, 'temporary character warmup buffers destroyed')
  assert.equal(liveWarmupTextures, 0, 'temporary character warmup textures destroyed')
  const warmed = new Set(setPipelines.map((p) => p.label))
  assert.ok(warmed.has('char-vel:rg11b10ufloat:0'), 'char-vel warmed pre-dismiss')
  assert.ok(warmed.has('char-lit:rg11b10ufloat:0'), 'char-lit warmed pre-dismiss')
  assert.ok(warmed.has('char-cache:vel:rg11b10ufloat:0'), 'char-cache:vel warmed pre-dismiss')
  assert.ok(warmed.has('char-cache:lit:rg11b10ufloat:0'), 'char-cache:lit warmed pre-dismiss')

  markLoaderDismissed(device)
  const postPass = new MockRenderPassEncoder()
  for (const p of setPipelines.slice()) postPass.setPipeline(p)
  const snap = getPipelineRegistrySnapshot(device)
  assert.equal(snap.coldDrawCount, 0, `expected 0 post-dismiss cold_draws, got ${snap.coldDrawLabels.join(', ')}`)
})

// ── physics-bridge: a build from a device that has been replaced settles into nothing ─────────────────────────────────

test('sbv ensure gate: one build at a time and a pause after a failure', () => {
  let t = 0
  const gate = createSbvEnsureGate(() => t, 2000)
  const a = gate.begin()
  assert.equal(a, 0)
  assert.equal(gate.begin(), null, 'one at a time')
  assert.equal(gate.settle(a, false), true)
  assert.equal(gate.begin(), null, 'paused after a failure')
  t = 2000
  assert.notEqual(gate.begin(), null)
})

test('sbv ensure gate: a rejection from the old device cannot touch the new device\'s build or deadline', () => {
  let t = 1000
  const gate = createSbvEnsureGate(() => t, 2000)
  const old = gate.begin()
  gate.reset() // the device was lost and replaced
  const fresh = gate.begin()
  assert.notEqual(fresh, null, 'the new device may start straight away')
  assert.equal(gate.settle(old, false), false, 'the old build is stale')
  assert.equal(gate.begin(), null, 'the new build is still in flight: the old rejection did not clear it')
  assert.equal(gate.settle(fresh, true), true)
  const next = gate.begin()
  assert.notEqual(next, null, 'and no retry deadline was set by the old failure')
  gate.settle(next, true)
})

test('rocket and storefront first draws use only scratch resources and leave no cold variants (#1658, #1924)', async (t) => {
  const { firstDrawWarmups } = await import('../places/sf/main/pipeline-prewarm.ts')
  const { GpuBrickPredictor } = await import('../../../engine/page/paged-predict.ts')
  const { createBillows } = await import('../../../engine/page/billows.ts')
  const { createCombatTools } = await import('../../../kits/combat/combat-tools.ts')
  const { withColdDraws } = await import('../../../engine/test/playtest-action-slice-lib.mjs')
  const draws = []
  class Pass {
    setPipeline(pipe) { this.pipe = pipe }
    setBindGroup() {}
    setVertexBuffer(_index, buffer) { assert.ok(scratch.has(buffer)) }
    draw(n) { assert.ok(n >= 3); draws.push(this.pipe) }
    dispatchWorkgroups(n) { assert.equal(n, 1); draws.push(this.pipe) }
    end() {}
  }
  for (const key of ['GPURenderPassEncoder', 'GPUComputePassEncoder']) {
    const old = globalThis[key]
    globalThis[key] = Pass
    t.after(() => { globalThis[key] = old })
  }
  const device = fresh()
  const sceneFormat = 'rg11b10ufloat'
  const predictor = new GpuBrickPredictor(device, { async: true })
  const billows = await createBillows(device, sceneFormat)
  await predictor.whenWarm()
  billows.spawnBlast([1, 2, 3], 10)
  billows.addFlame([4, 5, 6])
  billows.step(0.1)
  const stats = billows.stats
  const { pending, effects } = firstDrawWarmups(device, sceneFormat, new URLSearchParams(), true, predictor.overlayBuf, () => billows)
  await Promise.all(pending)
  const scratch = new Set()
  let drained = false
  function resource() {
    const item = {
      createView: () => stub('view'),
      destroy() { assert.ok(drained); assert.ok(scratch.delete(item)) },
    }
    scratch.add(item)
    return item
  }
  const overrides = {
    createBuffer: resource, createTexture: resource,
    createBindGroup({ entries }) {
      for (const { resource } of entries) {
        if ('buffer' in resource) assert.ok(scratch.has(resource.buffer), 'never bind a live buffer')
      }
      return {}
    },
    createCommandEncoder: () => ({ beginRenderPass: () => new Pass(), beginComputePass: () => new Pass(), finish() {} }),
    pushErrorScope() {}, popErrorScope: async () => null,
    queue: {
      writeBuffer(buffer) { assert.ok(scratch.has(buffer), 'never write a live buffer') },
      submit() {}, async onSubmittedWorkDone() { drained = true },
    },
  }
  const before = Object.fromEntries(Object.keys(overrides).map(key => [key, device[key]]))
  Object.assign(device, overrides)
  const res = await runHiddenWarmupFrames(device, { sceneFormat, displayFormat: 'bgra8unorm', effects })
  Object.assign(device, before)
  assert.deepEqual(res.errors ?? [], [])
  assert.equal(res.coveredEffects.length, 7)
  assert.equal(scratch.size, 0)
  assert.deepEqual(billows.stats, stats)
  assert.equal(predictor.ready, true)
  const expected = [
    'combat-tools', 'combat-tools-react', 'paged-predict-blast', 'paged-predict-cascade', 'paged-predict-commit',
    'avbd-predict', 'avbd-bp-clear', 'avbd-bp-insert', 'avbd-neighbors', 'avbd-solve', 'avbd-finalize',
    'avbd-rubble-draw', 'avbd-rubble-draw-vel', 'billows-solid', 'billows-solid-vel', 'billows-solid-vel-react',
    'billows-small', 'flame-tongues-solid', 'flame-tongues-solid-vel', 'flame-tongues-solid-vel-react',
    'dynamic-sbv-cull-pass1', 'dynamic-sbv-cull-pass2', 'dynamic-sbv-bin-tiles',
    'dynamic-sbv-trace-rg11b10ufloat:0', 'dynamic-sbv-trace-rg11b10ufloat:1',
    'storefront-signs', 'storefront-signs-vel', 'storefront-signs', 'storefront-signs-vel',
  ]
  assert.deepEqual(draws.map(p => p.label).sort(), expected.sort())
  assert.equal(new Set(draws).size, expected.length, 'lit and unlit signs have distinct pipelines')
  const coldDrawGaps = expected.map(pipeline => ({ pipeline, t: 101 }))
  const gate = withColdDraws({ verdict: 'PASS', checks: [] }, { meta: { loaderDismissedAtMs: 100, coldDrawGaps } })
  assert.deepEqual(gate.checks[0].unexpected, coldDrawGaps, 'no warmed label remains exempt on desktop')
  markLoaderDismissed(device)
  const count = device.compiled.length
  const tools = await createCombatTools(device, sceneFormat)
  assert.equal(device.compiled.length, count, 'tools opened later reuse the warmed pipelines')
  const pass = new Pass()
  for (const pipe of draws) pass.setPipeline(pipe)
  assert.equal(getPipelineRegistrySnapshot(device).coldDrawCount, 0)
  tools.destroy()
  billows.dispose()
  predictor.destroy()
  assert.equal(effects.pagedPredict({ device }), false, 'a destroyed predictor cannot warm')
})

test('rubble warmup follows the boot switch, not a query named after the runtime off set', async () => {
  const { firstDrawWarmups } = await import('../places/sf/main/pipeline-prewarm.ts')
  for (const [search, enabled] of [['off=avbd', true], ['avbd=0', false]]) {
    const device = fresh()
    const { pending, effects } = firstDrawWarmups(device, 'rg11b10ufloat', new URLSearchParams(search), true, undefined, () => undefined)
    await Promise.all(pending)
    assert.equal(Boolean(effects.avbdRubble), enabled, search)
    assert.equal(device.compiled.some(p => p.label === 'avbd-predict'), enabled, search)
  }
})
