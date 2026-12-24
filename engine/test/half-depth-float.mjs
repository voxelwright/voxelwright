// CPU checks for the half-res depth contract of GI and ReSTIR (#2646 R1b-1): the depth they read binds as
// `unfilterable-float` through `texture_2d<f32>`, so one layout takes a `depth32float` view or the `r32float` one a
// compute pass can write.
//   1. Naga validates every GI and ReSTIR shader that reads `depthTex`, and each declares it `texture_2d<f32>`.
//   2. Both factories run on a stub device whose `createBindGroup` applies WebGPU's format/sample-type rule, so a
//      layout left at `sampleType: 'depth'` refuses the `r32float` view here.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

Object.defineProperty(globalThis, 'navigator', {
  value: { maxTouchPoints: 0, userAgent: 'Mozilla/5.0 Chrome/158.0' },
  configurable: true,
})
globalThis.screen ??= { width: 1280, height: 720 }
globalThis.location ??= { search: '', href: 'http://localhost/' }
globalThis.GPUBufferUsage ??= { MAP_READ: 1, MAP_WRITE: 2, COPY_SRC: 4, COPY_DST: 8, INDEX: 16, VERTEX: 32, UNIFORM: 64, STORAGE: 128, INDIRECT: 256, QUERY_RESOLVE: 512 }
globalThis.GPUTextureUsage ??= { COPY_SRC: 1, COPY_DST: 2, TEXTURE_BINDING: 4, STORAGE_BINDING: 8, RENDER_ATTACHMENT: 16 }
globalThis.GPUShaderStage ??= { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 }
globalThis.GPUMapMode ??= { READ: 1, WRITE: 2 }

const { createVoxelGI } = await import('../page/gi.ts')
const { DEMAND_MARK_WGSL } = await import('../page/gi/demand.ts')
const { TRACE_WGSL } = await import('../page/gi/trace.ts')
const { TEMPORAL_WGSL } = await import('../page/gi/filters.ts')
const { createRestirDI } = await import('../page/restir.ts')
const { buildRisInitialWgsl, DEFAULT_OCCLUSION_WGSL } = await import('../page/restir-wgsl.ts')

/** The shaders that bind the half-res depth. */
const DEPTH_SHADERS = [
  ['gi-demand-mark', DEMAND_MARK_WGSL],
  ['gi-trace', TRACE_WGSL],
  ['gi-svgf-temporal', TEMPORAL_WGSL],
  ['restir-ris-initial', buildRisInitialWgsl(DEFAULT_OCCLUSION_WGSL)],
]

function findNaga() {
  for (const p of [process.env.NAGA, join(homedir(), '.cargo/bin/naga')]) {
    if (p && existsSync(p)) return p
  }
  return spawnSync('naga', ['--version']).status === 0 ? 'naga' : null
}

test('naga validates the GI and ReSTIR depth shaders, which read texture_2d<f32> through .x', () => {
  const naga = findNaga()
  assert.ok(naga, 'expected naga CLI at $NAGA, ~/.cargo/bin/naga, or PATH')
  const dir = mkdtempSync(join(tmpdir(), 'half-depth-float-'))
  try {
    for (const [name, code] of DEPTH_SHADERS) {
      assert.match(code, /var depthTex: texture_2d<f32>;/, `${name}: depthTex is texture_2d<f32>`)
      assert.doesNotMatch(code, /texture_depth_2d/, `${name}: no depth texture type`)
      const loads = code.match(/textureLoad\(depthTex\b[^;]*;/g) ?? []
      assert.ok(loads.length > 0, `${name}: reads depthTex`)
      for (const load of loads) assert.match(load, /\)\.x;$/, `${name}: takes .x of ${load}`)
      // Sampling an unfilterable-float texture through a filtering sampler fails at pipeline creation.
      assert.doesNotMatch(code, /textureSample\w*\(\s*depthTex\b/, `${name}: depthTex is loaded, never sampled`)
      const file = join(dir, `${name}.wgsl`)
      writeFileSync(file, code, 'utf8')
      const res = spawnSync(naga, [file], { encoding: 'utf8' })
      assert.equal(res.status, 0, `naga failed on ${name}:\n${res.stderr || res.stdout}`)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

/** WebGPU's texture sample types by format, for the formats these passes bind (no `float32-filterable`). */
const SAMPLE_TYPES = {
  depth32float: ['depth', 'unfilterable-float'],
  r32float: ['unfilterable-float'],
  rgba32float: ['unfilterable-float'],
  rgba16float: ['float', 'unfilterable-float'],
  rgba8unorm: ['float', 'unfilterable-float'],
  rg16float: ['float', 'unfilterable-float'],
}

function stubDevice() {
  const layouts = new Map()
  const bindGroups = []
  const texture = (desc) => ({
    format: desc.format,
    createView() { return { texture: this } },
    destroy() {},
  })
  const buffer = (desc) => ({
    size: desc.size,
    destroy() {},
    mapAsync: async () => {},
    getMappedRange: () => new ArrayBuffer(desc.size),
    unmap() {},
  })
  const pass = () => ({ setPipeline() {}, setBindGroup() {}, dispatchWorkgroups() {}, dispatchWorkgroupsIndirect() {}, end() {} })
  const encoder = {
    beginComputePass: pass,
    copyBufferToBuffer() {},
    copyTextureToTexture() {},
    clearBuffer() {},
    finish: () => ({}),
  }
  const device = {
    features: new Set(),
    limits: { maxTextureDimension2D: 8192, maxTextureDimension3D: 2048, maxBufferSize: 1 << 28, maxStorageBufferBindingSize: 1 << 28, minUniformBufferOffsetAlignment: 256 },
    lost: new Promise(() => {}),
    pushErrorScope() {},
    popErrorScope: async () => null,
    createShaderModule: () => ({ getCompilationInfo: async () => ({ messages: [] }) }),
    createBuffer: buffer,
    createTexture: texture,
    createSampler: () => ({}),
    createBindGroupLayout(desc) {
      layouts.set(desc.label, desc)
      return desc
    },
    createPipelineLayout: (desc) => desc,
    createComputePipeline: (desc) => desc,
    createComputePipelineAsync: async (desc) => desc,
    createCommandEncoder: () => encoder,
    createBindGroup(desc) {
      for (const { binding, resource } of desc.entries) {
        const want = desc.layout.entries.find((e) => e.binding === binding)
        assert.ok(want, `${desc.label}: binding ${binding} is not in ${desc.layout.label}`)
        if (!want.texture) continue
        const sampleType = want.texture.sampleType ?? 'float'
        const { format } = resource.texture
        assert.ok(SAMPLE_TYPES[format]?.includes(sampleType), `${desc.label} binding ${binding}: a ${format} view cannot bind as ${sampleType}`)
      }
      bindGroups.push(desc)
      return desc
    },
    queue: { writeBuffer() {}, writeTexture() {}, submit() {}, onSubmittedWorkDone: async () => {} },
  }
  const view = (format) => texture({ format }).createView()
  return { device, encoder, layouts, bindGroups, view }
}

const SIZE = [64, 36]
const CAMERA = { eye: [0, 20, 0], forward: [0, 0, -1], right: [1, 0, 0], up: [0, 1, 0], tanHalf: 0.7, aspect: 16 / 9 }

/** [layout label, binding of its depth] */
const assertLayouts = (layouts, wanted) => {
  for (const [label, binding] of wanted) {
    const entry = layouts.get(label)?.entries.find((e) => e.binding === binding)
    assert.equal(entry?.texture?.sampleType, 'unfilterable-float', `${label} binding ${binding}`)
  }
}

/** Every bind group whose label starts with `prefix` took `depth` at `binding`, and there is one. */
const assertBound = (bindGroups, prefix, binding, depth) => {
  const found = bindGroups.filter((g) => g.label.startsWith(prefix))
  assert.ok(found.length > 0, `no ${prefix} bind group was made`)
  for (const group of found) assert.equal(group.entries.find((e) => e.binding === binding)?.resource, depth, `${group.label} depth`)
}

for (const format of ['depth32float', 'r32float']) {
  test(`voxel GI binds a ${format} half-res depth to demand, trace and temporal`, async () => {
    const stub = stubDevice()
    const gi = await createVoxelGI(stub.device, { maxSize: SIZE })
    assertLayouts(stub.layouts, [['gi-demand-mark-layout', 0], ['gi-trace-layout', 0], ['gi-svgf-temporal-layout', 1]])

    const depth = stub.view(format)
    const sky = { zenith: [0.2, 0.3, 0.6], horizon: [0.5, 0.5, 0.6] }
    const sunDir = [0.3, 0.9, 0.2]
    const source = { albedoOpacity: stub.view('rgba8unorm'), emissiveSun: stub.view('rgba16float'), size: [32, 32, 32], originCells: [0, 0, 0], voxelCells: 8 }
    const inject = { cameraPosCells: CAMERA.eye, source, sunDir, sunIrradiance: [1, 1, 1], sky, demand: { depth, renderSize: SIZE, camera: CAMERA } }
    // The first call has no history to gather against, so demand marking starts on the second.
    gi.inject(stub.encoder, inject)
    gi.inject(stub.encoder, inject)
    gi.traceAndDenoise(stub.encoder, { depth, normal: stub.view('rgba16float'), velocity: stub.view('rg16float'), renderSize: SIZE, camera: CAMERA, sunDir, sky })

    assertBound(stub.bindGroups, 'gi-demand-mark-bg', 0, depth)
    assertBound(stub.bindGroups, 'gi-trace-bg', 0, depth)
    assertBound(stub.bindGroups, 'gi-temporal-bg', 1, depth)
    gi.destroy()
  })

  test(`ReSTIR binds a ${format} half-res depth to its initial sampling`, async () => {
    const stub = stubDevice()
    const restir = await createRestirDI(stub.device, { maxSize: SIZE })
    assertLayouts(stub.layouts, [['restir-ris-bgl', 5]])

    const depth = stub.view(format)
    restir.dispatch(stub.encoder, {
      depth,
      normal: stub.view('rgba16float'),
      albedo: stub.view('rgba8unorm'),
      material: stub.view('rgba8unorm'),
      velocity: stub.view('rg16float'),
      lightsBuffer: stub.device.createBuffer({ size: 64 }),
      lightCount: 1,
      camera: CAMERA,
      renderSize: SIZE,
    })

    assertBound(stub.bindGroups, 'restir-ris-bg', 5, depth)
    restir.destroy()
  })
}
