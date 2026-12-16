// Headless checks for #1878: the pipelines a first storefront, car normal map and destruction used to compile after the
// loader are made behind it, once a device, and the dynamic-SBV renderer shares one compile per pipeline and forgets a
// failed warmup. Real modules on a mock device; no GPU.
//
//   node --test games/voxels-world/test/first-use-warmup.mjs
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { firstUseWarmupProviders } from '../places/sf/main/first-use-warmup.ts'
import { createDynamicSbvRenderer } from '../../../engine/page/dynamic-sbv.ts'
import { warmAvbdRubblePipelines } from '../../../engine/page/avbd-rubble.ts'
import { warmCleavePipelines } from '../../../engine/page/cleave.ts'
import { warmNormalOctPipelines } from '../../../engine/page/normal-oct.ts'
import { getPipelineRegistrySnapshot, initPipelineRegistry, markLoaderDismissed } from '../../../engine/page/pipeline-registry.ts'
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
    createBuffer: (d) => ({ label: d.label, size: d.size, getMappedRange: () => new ArrayBuffer(d.size), unmap() {}, destroy() {}, mapAsync: async () => {} }),
    createShaderModule: (d) => ({ label: d.label, getCompilationInfo: async () => ({ messages: [] }) }),
    createRenderPipelineAsync: make('render'),
    createComputePipelineAsync: make('compute'),
    compiled,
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
  }
  const ensureDynamicSbv = async () => { calls.push(['sbv']); return null }
  const providers = firstUseWarmupProviders({ device, format: 'rg11b10ufloat', query: new URLSearchParams(), off: new Set(), ensureDynamicSbv, warmers })
  assert.deepEqual(providers.map((p) => p.id), [
    'first-use-storefront-signs', 'first-use-normal-oct', 'first-use-dynamic-sbv', 'first-use-rubble', 'first-use-cleave',
  ])
  for (const p of providers) assert.deepEqual(p.phases, ['first5m'], `${p.id} must warm in first5m`)
  return Promise.all(providers.map((p) => p.warm())).then(() => {
    assert.deepEqual(calls.map((c) => c[0]).sort(), ['cleave', 'normal', 'rubble', 'sbv', 'signs'])
    assert.equal(calls.find((c) => c[0] === 'signs')[2], 'rg11b10ufloat', 'the sign pipelines are made for the scene format')
  })
})

test('the rubble pipelines stay out when the page runs without them', () => {
  const device = fresh()
  const base = { device, format: 'rgba16float', ensureDynamicSbv: async () => null, warmers: {} }
  const ids = (extra) => firstUseWarmupProviders({ ...base, query: new URLSearchParams(), off: new Set(), ...extra }).map((p) => p.id)
  assert.ok(!ids({ query: new URLSearchParams('avbd=0') }).includes('first-use-rubble'))
  assert.ok(!ids({ off: new Set(['avbd']) }).includes('first-use-rubble'))
  assert.ok(ids({}).includes('first-use-rubble'))
})

test('tier2 registers the first-use providers for every honest boot, not only on desktop', () => {
  const src = readFileSync(new URL('../places/sf/main/tier2.ts', import.meta.url), 'utf8')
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
  // One of its own pipelines fails once. (The Hi-Z pyramids it also warms keep a rejected warmup of their own in
  // hiz-cull.ts, outside this change: flagged on #1878.)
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
