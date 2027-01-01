// CPU unit test for #2017 Slice P4: prewarm `char-gi-probe` compute pipeline before loader handoff.
//
// Verifies with a fake GPUDevice (zero GPU/browser required):
//   1. GI-capable session: 1 `char-gi-probe` compute compile during prewarm/boot, 0 additional compiles on first
//      visible character `recordGiProbe` (and subsequent frames / renderers), 0 late compute compiles, and immediate probe dispatch.
//   2. GI-disabled session: 0 compute compiles during prewarm and 0 after first visible character.
//   3. Failed prewarm is forgotten for retry, and in-flight prewarm deduplicates with `recordGiProbe`.
//
//   node kits/test/character-gi-probe.mjs
import assert from 'node:assert/strict'
import {
  CHR_STATIC_FLOATS,
  DEFAULT_CHARACTER_HEIGHT_CELLS,
  writeCharacterPack,
} from '../../engine/page/character-format.ts'
import {
  getPipelineRegistrySnapshot,
  initPipelineRegistry,
  markLoaderDismissed,
} from '../../engine/page/pipeline-registry.ts'
import {
  createCharacterRenderer,
  warmCharacterGiProbe,
  warmCharacterPipelines,
} from '../characters/characters.ts'

globalThis.GPUShaderStage ??= { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 }
globalThis.GPUBufferUsage ??= {
  MAP_READ: 1,
  MAP_WRITE: 2,
  COPY_SRC: 4,
  COPY_DST: 8,
  INDEX: 16,
  VERTEX: 32,
  UNIFORM: 64,
  STORAGE: 128,
  INDIRECT: 256,
  QUERY_RESOLVE: 512,
}
globalThis.GPUTextureUsage ??= {
  COPY_SRC: 1,
  COPY_DST: 2,
  TEXTURE_BINDING: 4,
  STORAGE_BINDING: 8,
  RENDER_ATTACHMENT: 16,
}

const tick = () => new Promise((r) => setTimeout(r, 0))

let passed = 0
const ok = (msg) => {
  passed++
  console.log(`  ok  ${msg}`)
}

function stub(name) {
  return new Proxy(function stubbed() {}, {
    get: (_t, key) =>
      key === 'then'
        ? undefined
        : key === 'label'
          ? name
          : key === Symbol.toPrimitive
            ? () => 0
            : stub(`${name}.${String(key)}`),
    apply: () => stub(`${name}()`),
  })
}

function makeFakeDevice() {
  const renderCompiles = []
  const computeCompiles = []
  const allocated = { buffers: 0, textures: 0 }
  let gate = null
  let failComputeCount = 0
  let failComputeLabel = null

  const own = {
    features: new Set(),
    limits: { maxTextureDimension2D: 8192 },
    createBindGroupLayout: (d) => ({ label: d?.label ?? 'bgl' }),
    createPipelineLayout: (d) => ({ label: d?.label ?? 'layout', bindGroupLayouts: d?.bindGroupLayouts ?? [] }),
    createBindGroup: (d) => ({ label: d?.label ?? 'bg', entries: d?.entries ?? [] }),
    createSampler: (d) => ({ label: d?.label ?? 'sampler' }),
    createTexture: (d) => {
      allocated.textures++
      return {
        label: d?.label ?? 'tex',
        createView: () => ({ label: `${d?.label ?? 'tex'}.view` }),
        destroy() {},
      }
    },
    createBuffer: (d) => {
      allocated.buffers++
      return {
        label: d?.label ?? 'buf',
        size: d?.size ?? 0,
        getMappedRange: () => new ArrayBuffer(d?.size ?? 0),
        unmap() {},
        destroy() {},
        mapAsync: async () => {},
      }
    },
    createShaderModule: (d) => ({
      label: d?.label ?? 'shader',
      getCompilationInfo: async () => ({ messages: [] }),
    }),
    createRenderPipeline: (d) => {
      renderCompiles.push({ sync: true, label: d?.label ?? '' })
      return { label: d?.label ?? '', kind: 'render', getBindGroupLayout: () => stub('bgl') }
    },
    createRenderPipelineAsync: async (d) => {
      renderCompiles.push({ sync: false, label: d?.label ?? '' })
      await tick()
      return { label: d?.label ?? '', kind: 'render', getBindGroupLayout: () => stub('bgl') }
    },
    createComputePipeline: (d) => {
      computeCompiles.push({ sync: true, label: d?.label ?? '' })
      return { label: d?.label ?? '', kind: 'compute', getBindGroupLayout: () => stub('bgl') }
    },
    createComputePipelineAsync: async (d) => {
      computeCompiles.push({ sync: false, label: d?.label ?? '' })
      if (gate) await gate.promise
      await tick()
      if (failComputeCount > 0 && (!failComputeLabel || failComputeLabel.test(d?.label ?? ''))) {
        failComputeCount--
        throw new Error(`compute compile failed: ${d?.label ?? ''}`)
      }
      return { label: d?.label ?? '', kind: 'compute', getBindGroupLayout: () => stub('bgl') }
    },
    pushErrorScope() {},
    popErrorScope: async () => null,
    queue: {
      writeBuffer() {},
      writeTexture() {},
      submit() {},
      onSubmittedWorkDone: async () => {},
    },
    renderCompiles,
    computeCompiles,
    allocated,
    holdCompute() {
      let release
      gate = { promise: new Promise((r) => { release = r }) }
      return () => {
        gate = null
        release()
      }
    },
    failNextCompute(n, label = null) {
      failComputeCount = n
      failComputeLabel = label
    },
  }
  const device = new Proxy(own, { get: (t, k) => (k in t ? t[k] : stub(String(k))) })
  initPipelineRegistry(device)
  return device
}

/** Builds a tiny valid 1-triangle, 1-joint CHR1 pack with zero image textures so upload needs no ImageBitmap. */
function makeMinimalChrBuffer() {
  const staticVertices = new Float32Array(3 * CHR_STATIC_FLOATS)
  // 3 vertices forming a small triangle above y=0
  staticVertices.set([0, 0, 0, 0, 0, 1, 1, 0, 0, 1, 0, 0], 0)
  staticVertices.set([1, 0, 0, 0, 0, 1, 1, 0, 0, 1, 1, 0], CHR_STATIC_FLOATS)
  staticVertices.set([0, 1, 0, 0, 0, 1, 1, 0, 0, 1, 0, 1], 2 * CHR_STATIC_FLOATS)
  const skinJoints = new Uint16Array(3 * 4)
  const skinWeights = new Uint16Array(3 * 4)
  for (let v = 0; v < 3; v++) skinWeights[v * 4] = 65535
  const indices = new Uint32Array([0, 1, 2])
  const idMat = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1])
  const asset = {
    name: 'test-char',
    source: 'test-char',
    vertexCount: 3,
    triangleCount: 1,
    staticVertices,
    skinJoints,
    skinWeights,
    indices,
    primitives: [{ firstIndex: 0, indexCount: 3, materialIndex: 0 }],
    materials: [{
      name: 'mat0',
      baseColorFactor: [1, 1, 1, 1],
      metallicFactor: 0,
      roughnessFactor: 0.8,
      baseColorImage: -1,
      normalImage: -1,
      metallicRoughnessImage: -1,
      emissiveImage: -1,
      emissiveFactor: [0, 0, 0],
      alphaMode: 'OPAQUE',
      alphaCutoff: 0.5,
      doubleSided: false,
    }],
    images: [],
    nodes: [{ name: 'mixamorigHips', parent: -1, translation: [0, 0, 0], rotation: [0, 0, 0, 1], scale: [1, 1, 1] }],
    evalOrder: new Int32Array([0]),
    jointNodes: new Int32Array([0]),
    inverseBindMatrices: idMat,
    rootNorm: idMat,
    bindMeshMatrix: idMat,
    bones: {
      hips: 0,
      spine: -1,
      chest: -1,
      neck: -1,
      head: -1,
      leftUpperArm: -1,
      leftForeArm: -1,
      leftHand: -1,
      rightUpperArm: -1,
      rightForeArm: -1,
      rightHand: -1,
      leftUpLeg: -1,
      leftLeg: -1,
      leftFoot: -1,
      rightUpLeg: -1,
      rightLeg: -1,
      rightFoot: -1,
    },
    rightHandBasis: new Float32Array([0, 0, -1, 0, -1, 0, -1, 0, 0]),
    rightHandPalmOffset: 0.7,
    bounds: {
      min: [-0.5, 0, -0.5],
      max: [0.5, DEFAULT_CHARACTER_HEIGHT_CELLS, 0.5],
      heightCells: DEFAULT_CHARACTER_HEIGHT_CELLS,
    },
    clips: [{ name: 'Idle', duration: 1, channels: [] }],
    clipAliases: { idle: 0 },
    clipByLowerName: new Map([['idle', 0]]),
  }
  const packed = writeCharacterPack(asset)
  return packed.buffer.slice(packed.byteOffset, packed.byteOffset + packed.byteLength)
}

function makeFakeMarch() {
  const panesView = { label: 'panes-view' }
  return {
    globals: { label: 'march-globals' },
    sun: { all: { label: 'sun-all' } },
    localLights: { buffer: { label: 'local-lights' } },
    fastShade: false,
    dynShadowSource: () => ({
      uniform: { label: 'dyn-u' },
      view: { label: 'dyn-v' },
      sampler: { label: 'dyn-s' },
    }),
    panes: () => panesView,
  }
}

function makeFakeGiPass() {
  return {
    cascadeViews: [{ label: 'gi-c0' }, { label: 'gi-c1' }, { label: 'gi-c2' }],
    cascadeSampler: { label: 'gi-sampler' },
    specularParams: { label: 'gi-spec-params' },
  }
}

function makeRecordingEncoder() {
  const dispatches = []
  return {
    dispatches,
    beginComputePass(desc) {
      let pipeline = null
      let workgroups = 0
      return {
        setPipeline(p) { pipeline = p },
        setBindGroup() {},
        dispatchWorkgroups(x) { workgroups += x },
        end() { dispatches.push({ label: desc?.label ?? '', pipeline, workgroups }) },
      }
    },
  }
}

function makeVisiblePerson() {
  return {
    seed: 101,
    own: false,
    at: [10, 0, 10],
    vel: [0, 0, 0],
    yaw: 0,
    speed: 0,
    onGround: true,
    inCar: false,
    crouch: 0,
    aloft: 0,
  }
}

const fakeTarget = { size: [1280, 720], format: 'rg11b10ufloat' }
const fakeView = {
  eye: [0, 15, 40],
  forward: [0, 0, -1],
  right: [1, 0, 0],
  up: [0, 1, 0],
  tanHalf: 0.5774,
}

async function runFirstVisibleCharacterFrame(renderer, giPass, seconds = 1) {
  // Whatever they do they stay skinned (or hidden while waiting on a borrowed clip): never a legacy voxel figure (#1059, #2405, #3252).
  renderer.beginFrame([0, 0, 0], seconds - 0.1, fakeView.tanHalf)
  for (const doing of [{ umbrella: true }, { canopy: 1, aloft: true }]) {
    assert.equal(renderer.claim({ ...makeVisiblePerson(), ...doing }, 30), 'skinned', `${Object.keys(doing)[0]}: must stay skinned`)
  }
  for (const doing of [{ reading: 0.9 }, { filming: 0.8 }]) {
    const res = renderer.claim({ ...makeVisiblePerson(), ...doing }, 30)
    assert.ok(res === 'skinned' || res === 'hidden', `${Object.keys(doing)[0]}: expected skinned or hidden, got ${res}`)
  }
  const enc = makeRecordingEncoder()
  renderer.beginFrame([0, 0, 0], seconds, fakeView.tanHalf)
  const placed = renderer.claim(makeVisiblePerson(), 30)
  assert.equal(placed, 'skinned', 'test character must be claimed as skinned')
  const prepared = renderer.prepare(fakeTarget, fakeView, null)
  assert.equal(prepared, true, 'renderer.prepare must succeed')
  renderer.recordGiProbe(enc, giPass)
  await tick()
  return enc.dispatches
}

const chrBuf = makeMinimalChrBuffer()

// 1. GI-capable session: 1 compile during prewarm, 0 additional on first visible character & reuse across frames/renderers.
{
  const device = makeFakeDevice()
  await warmCharacterPipelines(device, 'rg11b10ufloat', { skinCache: false, giProbe: true })

  const giCompilesPre = device.computeCompiles.filter((c) => c.label === 'char-gi-probe')
  assert.equal(giCompilesPre.length, 1, `GI-capable prewarm must compile char-gi-probe once, got ${giCompilesPre.length}`)
  assert.equal(device.computeCompiles.length, 1, `expected exactly 1 compute compile at prewarm, got ${device.computeCompiles.length}`)
  assert.deepEqual(device.allocated, { buffers: 0, textures: 0 }, 'prewarm allocates zero buffers or textures')
  assert.equal(getPipelineRegistrySnapshot(device).byPhase.lazy, 0, 'no lazy-phase pipelines during prewarm')

  // Repeating prewarm on the same device compiles nothing more.
  await warmCharacterPipelines(device, 'rg11b10ufloat', { skinCache: false, giProbe: true })
  assert.equal(device.computeCompiles.length, 1, 'repeated prewarm must reuse memoized char-gi-probe')

  markLoaderDismissed(device)

  const renderer = createCharacterRenderer(device, makeFakeMarch())
  await renderer.loadBuffer('test-char', chrBuf.slice(0))
  renderer.setNpcAvatar(101, 'test-char')

  const giPass = makeFakeGiPass()
  const dispatches1 = await runFirstVisibleCharacterFrame(renderer, giPass, 1.0)
  assert.equal(device.computeCompiles.length, 1, 'first visible character recordGiProbe must trigger 0 additional compute compiles')
  const lateCompute = getPipelineRegistrySnapshot(device).lateCompiles.filter((e) => e.kind === 'compute' || e.label === 'char-gi-probe')
  assert.deepEqual(lateCompute, [], 'zero late char-gi-probe/compute compiles after loader dismiss')
  assert.equal(dispatches1.length, 1, 'char-gi-probe dispatches immediately on the first visible frame')
  assert.equal(dispatches1[0].pipeline?.label, 'char-gi-probe')
  assert.equal(renderer.stats().giProbed, 1, 'first visible character is GI-probed immediately')

  const dispatches2 = await runFirstVisibleCharacterFrame(renderer, giPass, 1.016)
  assert.equal(device.computeCompiles.length, 1, 'second frame still triggers 0 additional compute compiles')
  assert.equal(dispatches2.length, 1)
  assert.strictEqual(dispatches2[0].pipeline, dispatches1[0].pipeline, 'reuses the exact same warmed compute pipeline')

  // A second renderer on the same device also reuses the prewarmed pipeline with 0 compiles.
  const renderer2 = createCharacterRenderer(device, makeFakeMarch())
  await renderer2.loadBuffer('test-char', chrBuf.slice(0))
  renderer2.setNpcAvatar(101, 'test-char')
  const dispatches3 = await runFirstVisibleCharacterFrame(renderer2, giPass, 2.0)
  assert.equal(device.computeCompiles.length, 1, 'second renderer on same device triggers 0 additional compute compiles')
  assert.strictEqual(dispatches3[0].pipeline, dispatches1[0].pipeline)

  renderer.destroy()
  renderer2.destroy()
  ok('GI-capable session: 1 compile during prewarm, 0 on first visible character & reused across frames/renderers')
}

// 2. GI-disabled session: 0 compute compiles before and after first visible character.
{
  const device = makeFakeDevice()
  await warmCharacterPipelines(device, 'rg11b10ufloat', { skinCache: false, giProbe: false })
  await warmCharacterPipelines(device, 'rg11b10ufloat', { skinCache: false })
  assert.equal(device.computeCompiles.length, 0, `GI-disabled prewarm must do 0 compute compiles, got ${device.computeCompiles.length}`)

  markLoaderDismissed(device)

  const renderer = createCharacterRenderer(device, makeFakeMarch())
  await renderer.loadBuffer('test-char', chrBuf.slice(0))
  renderer.setNpcAvatar(101, 'test-char')

  const dispatches = await runFirstVisibleCharacterFrame(renderer, null, 1.0)
  assert.equal(device.computeCompiles.length, 0, 'GI-disabled first visible character must do 0 compute compiles')
  assert.equal(dispatches.length, 0, 'no char-gi-probe compute pass dispatched when GI is disabled')
  assert.equal(renderer.stats().giProbed, 0)
  const lateComputeDisabled = getPipelineRegistrySnapshot(device).lateCompiles.filter((e) => e.kind === 'compute' || e.label === 'char-gi-probe')
  assert.deepEqual(lateComputeDisabled, [], 'zero late compute compiles when GI is disabled')

  renderer.destroy()
  ok('GI-disabled session: 0 compute compiles before and after first visible character')
}

// 3. Direct warmCharacterGiProbe memoizes once per device with zero allocations.
{
  const device = makeFakeDevice()
  await warmCharacterGiProbe(device)
  await warmCharacterGiProbe(device)
  assert.equal(device.computeCompiles.length, 1, 'warmCharacterGiProbe compiles char-gi-probe once per device')
  assert.equal(device.computeCompiles[0].label, 'char-gi-probe')
  assert.deepEqual(device.allocated, { buffers: 0, textures: 0 })
  ok('warmCharacterGiProbe memoizes once per device with zero buffer/texture allocations')
}

// 4. Failed prewarm is forgotten for retry, and in-flight prewarm deduplicates with recordGiProbe.
{
  const device = makeFakeDevice()
  device.failNextCompute(1, /^char-gi-probe$/)
  await assert.rejects(warmCharacterPipelines(device, 'rg11b10ufloat', { skinCache: false, giProbe: true }))
  assert.equal(device.computeCompiles.length, 1)

  const release = device.holdCompute()
  const warming = warmCharacterPipelines(device, 'rg11b10ufloat', { skinCache: false, giProbe: true })
  const renderer = createCharacterRenderer(device, makeFakeMarch())
  await renderer.loadBuffer('test-char', chrBuf.slice(0))
  renderer.setNpcAvatar(101, 'test-char')

  const giPass = makeFakeGiPass()
  await runFirstVisibleCharacterFrame(renderer, giPass, 1.0)
  // Both prewarm and recordGiProbe share the single in-flight build (1 failed + 1 retry = 2 total, not 3).
  assert.equal(device.computeCompiles.length, 2, 'in-flight prewarm and recordGiProbe share a single compile')
  release()
  await warming
  await tick()
  const dispatches = await runFirstVisibleCharacterFrame(renderer, giPass, 1.016)
  assert.equal(device.computeCompiles.length, 2, 'no extra compile after in-flight warmup resolves')
  assert.equal(dispatches.length, 1, 'probe dispatches once shared build settles')
  renderer.destroy()
  ok('failed prewarm is forgotten on error and in-flight prewarm deduplicates with recordGiProbe')
}

console.log(`character-gi-probe: ${passed} checks passed`)
