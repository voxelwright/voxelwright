// The registry's warm sweep on a real device (#1658): it makes the tier passes a settings change or an Ultra boot adds,
// then has the sweep set every pipeline nothing has drawn. Each must be set with no validation error from the scratch
// resources built from its own layouts, leave `undrawnLabels`, and count as no cold draw in play. Only a pipeline made
// with `layout: 'auto'` (its layout cannot be read back) may stay undrawn.
//
//   node engine/test/warm-sweep.mjs
import { start } from './kit.mjs'

const { url, page: openPage, check, finish } = await start()
const expect = (what, ok, detail) => check(ok, `${what}: ${detail}`)

try {
  const page = await openPage({ size: [640, 360], dpr: 1 })
  await page.route('**/probe-warm-sweep', (r) => r.fulfill({ contentType: 'text/html', body: '<!doctype html><html><body></body></html>' }))
  await page.goto(`${url}/probe-warm-sweep`)

  const r = await page.evaluate(async () => {
    const registry = await import('/page/pipeline-registry.ts')
    const { firstUsesIn } = await import('/page/stall-blame.ts')
    const { openGpu } = await import('/probe/gpu.ts')
    const { device } = await openGpu()
    const uncaptured = []
    device.addEventListener('uncapturederror', (e) => uncaptured.push(e.error.message))

    // One pipeline of each kind using what the engine's own may not all use: MSAA with a multisampled input, two
    // targets, stencil, vertex and instance buffers, a dynamic offset, arrays, cubes, comparison and integer textures.
    const C = GPUShaderStage.COMPUTE, F = GPUShaderStage.FRAGMENT, V = GPUShaderStage.VERTEX
    const computeLayout = device.createBindGroupLayout({ entries: [
      { binding: 3, visibility: C, storageTexture: { format: 'rgba16float', viewDimension: '3d' } },
      { binding: 0, visibility: C, buffer: { type: 'uniform', hasDynamicOffset: true } },
      { binding: 1, visibility: C, buffer: { type: 'storage' } },
      { binding: 2, visibility: C, buffer: { type: 'storage' } },
      { binding: 4, visibility: C, texture: { sampleType: 'uint', viewDimension: '2d-array' } },
    ] })
    const compute = device.createShaderModule({ code: `
      @group(0) @binding(0) var<uniform> u: vec4f;
      @group(0) @binding(1) var<storage, read_write> a: array<u32>;
      @group(0) @binding(2) var<storage, read_write> b: array<u32>;
      @group(0) @binding(3) var out: texture_storage_3d<rgba16float, write>;
      @group(0) @binding(4) var t: texture_2d_array<u32>;
      @compute @workgroup_size(1) fn main() {
        a[0] = textureLoad(t, vec2i(0), 0, 0).r; b[0] = u32(u.x); textureStore(out, vec3i(0), u);
      }` })
    const synthetic = await registry.createComputePipelineAsync(device, {
      label: 'sweep-test compute',
      layout: device.createPipelineLayout({ bindGroupLayouts: [computeLayout] }),
      compute: { module: compute, entryPoint: 'main' },
    }, { warmPhase: 'lazy' })

    const renderLayout = device.createBindGroupLayout({ entries: [
      { binding: 0, visibility: V, buffer: { type: 'read-only-storage' } },
      { binding: 1, visibility: F, texture: { sampleType: 'depth', multisampled: true } },
      { binding: 2, visibility: F, texture: { sampleType: 'float', viewDimension: 'cube' } },
      { binding: 3, visibility: F, sampler: { type: 'filtering' } },
      { binding: 4, visibility: F, texture: { sampleType: 'depth' } },
      { binding: 5, visibility: F, sampler: { type: 'comparison' } },
      { binding: 6, visibility: F, texture: { sampleType: 'unfilterable-float', viewDimension: '3d' } },
    ] })
    const render = device.createShaderModule({ code: `
      @group(1) @binding(0) var<storage, read> a: array<vec4f>;
      @group(1) @binding(1) var ms: texture_depth_multisampled_2d;
      @group(1) @binding(2) var cube: texture_cube<f32>;
      @group(1) @binding(3) var s: sampler;
      @group(1) @binding(4) var d: texture_depth_2d;
      @group(1) @binding(5) var c: sampler_comparison;
      @group(1) @binding(6) var v: texture_3d<f32>;
      @vertex fn vs(@location(0) p: vec3f, @location(1) i: vec3f) -> @builtin(position) vec4f { return vec4f(p + i, 1) + a[0]; }
      struct Out { @location(0) x: vec4f, @location(1) y: vec4f }
      @fragment fn fs() -> Out {
        let q = textureSample(cube, s, vec3f(1)) + textureSampleCompare(d, c, vec2f(0), 0.5) + textureLoad(v, vec3i(0), 0);
        return Out(q, vec4f(textureLoad(ms, vec2i(0), 0)));
      }` })
    await registry.createRenderPipelineAsync(device, {
      label: 'sweep-test render',
      layout: device.createPipelineLayout({ bindGroupLayouts: [device.createBindGroupLayout({ entries: [] }), renderLayout] }),
      vertex: { module: render, entryPoint: 'vs', buffers: [
        { arrayStride: 12, attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x3' }] },
        { arrayStride: 2048, stepMode: 'instance', attributes: [{ shaderLocation: 1, offset: 2032, format: 'float32x3' }] },
      ] },
      fragment: { module: render, entryPoint: 'fs', targets: [{ format: 'rgba16float' }, { format: 'rgba16float' }] },
      depthStencil: { format: 'depth24plus-stencil8', depthWriteEnabled: true, depthCompare: 'greater' },
      multisample: { count: 4 },
    }, { warmPhase: 'lazy' })

    const load = async (name, make) => make(await import(`/page/${name}.ts`))
    const made = []
    const failed = []
    for (const [name, make] of [
      ['gtao', (m) => m.createGtao(device, [640, 360])],
      ['gtao', (m) => m.createContactShadowPass(device, 'rgba16float')],
      ['gi', (m) => m.createVoxelGI(device)],
      ['restir', (m) => m.createRestirDI(device)],
      ['volumetric-clouds', (m) => m.createVolumetricClouds(device, [640, 360])],
      ['froxel-fog', (m) => m.createFroxelFog(device)],
      ['span-fog', (m) => m.spanFog(device, 'rgba16float')],
      ['road-runoff', async (m) => {
        const [{ GLOBALS, GLOBALS_BYTES, SUNLIT }, { ROAD_BASIS, ROAD_WORDS }, { SKY_COLUMN, treeCommonWgsl }] = await Promise.all([
          import('/page/march.ts'), import('/page/road-surface.ts'), import('/page/march-trace.ts'),
        ])
        const { STORAGE, UNIFORM, COPY_DST } = GPUBufferUsage
        const world = {
          options: { grid: [8, 4, 8] }, stride: 332,
          topBuffer: device.createBuffer({ size: 332 * 4, usage: STORAGE | COPY_DST }),
          poolBuffer: device.createBuffer({ size: 16, usage: STORAGE }),
        }
        const globals = device.createBuffer({ size: GLOBALS_BYTES, usage: UNIFORM | COPY_DST })
        const survey = device.createBuffer({ size: ROAD_WORDS * 4, usage: STORAGE | COPY_DST })
        const sun = device.createTexture({ size: [4, 4, 1], format: 'r32float', usage: GPUTextureUsage.TEXTURE_BINDING })
        return m.createRoadRunoff(device, world, globals, survey, sun.createView({ dimension: '2d-array' }),
          GLOBALS + treeCommonWgsl(world) + SKY_COLUMN + SUNLIT + ROAD_BASIS)
      }],
      ['sculpted-car-runtime', async (m) => {
        const { createHuskGpu } = await import('/page/husk-view.ts')
        const gpu = createHuskGpu(device)
        const uniform = device.createBuffer({ size: 256, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
        const rt = m.createSculptedCarRuntime(device, gpu, uniform, ['valor_duelist'])
        await rt.warm('rgba16float', true, false)
        return rt
      }],
      ['taa', (m) => m.createTaa(device, [640, 360])],
      ['wind-field', (m) => m.createWindField(device)],
      ['ground-trails', (m) => m.createGroundTrails(device)],
      ['brick-surface', (m) => m.createBrickSurface(device)],
      ['cloth-banners', (m) => m.createClothBanners(device, 'rgba16float')],
      ['ambient-air', (m) => m.createAmbientAir(device, 'rgba16float')],
      ['grass', (m) => m.createGrass(device, 'rgba16float')],
      ['crumbs', (m) => m.crumbs(device, 'rgba16float')],
      ['driving-optics', (m) => m.createDrivingOptics(device)],
      ['combat-optics', (m) => m.createCombatOptics(device)],
    ]) {
      try {
        const pass = await load(name, make)
        // The optics compile their pipelines after they are returned.
        await pass?.whenReady?.()
        made.push(name)
      } catch (error) { failed.push(`${name}: ${error.message}`) }
    }

    registry.markLoaderDismissed(device)
    const before = registry.getPipelineRegistrySnapshot(device).undrawnLabels
    let frames = 0, sweeping = true
    const count = () => { frames++; if (sweeping) requestAnimationFrame(count) }
    requestAnimationFrame(count)
    const swept = await registry.warmUndrawnPipelines(device)
    sweeping = false
    const after = registry.getPipelineRegistrySnapshot(device)

    // The first real use of a swept pipeline is named to the stall log, and is no cold draw.
    const use = device.createCommandEncoder()
    const used = use.beginComputePass()
    used.setPipeline(synthetic)
    used.end()
    device.queue.submit([use.finish()])
    const named = firstUsesIn(0, performance.now()).includes('sweep-test compute (warmed)')
      && !registry.getPipelineRegistrySnapshot(device).coldDrawLabels.includes('sweep-test compute')

    // A warm draw that fails (a binding larger than the sweep's scratch, undeclared) leaves the first use still counted.
    const big = device.createShaderModule({ code: `
      @group(0) @binding(0) var<storage, read> a: array<vec4f, 327680>;
      @group(0) @binding(1) var<storage, read_write> b: array<vec4f>;
      @compute @workgroup_size(1) fn main() { b[0] = a[0]; }` })
    const oversized = await registry.createComputePipelineAsync(device, {
      label: 'sweep-test oversized',
      layout: device.createPipelineLayout({ bindGroupLayouts: [device.createBindGroupLayout({ entries: [
        { binding: 0, visibility: C, buffer: { type: 'read-only-storage' } },
        { binding: 1, visibility: C, buffer: { type: 'storage' } },
      ] })] }),
      compute: { module: big, entryPoint: 'main' },
    }, { warmPhase: 'lazy' })
    const failing = await registry.warmUndrawnPipelines(device)
    const stillListed = registry.getPipelineRegistrySnapshot(device).undrawnLabels.includes('sweep-test oversized')
    const encoder = device.createCommandEncoder()
    const pass = encoder.beginComputePass()
    pass.setPipeline(oversized)
    pass.end()
    device.queue.submit([encoder.finish()])
    const counted = registry.getPipelineRegistrySnapshot(device).coldDrawLabels.includes('sweep-test oversized')
    return {
      made: made.length, failed, before: before.length,
      drawn: swept.drawn, errors: swept.errors, undrawn: after.undrawnLabels, cold: after.coldDrawLabels, uncaptured,
      frames, failing: failing.errors, stillListed, counted, named,
    }
  })

  expect('every tier pass is made', r.failed.length === 0, `${r.made} made; ${r.failed.join(' | ') || 'none failed'}`)
  expect('the sweep sets the made pipelines with no validation error',
    r.errors.length === 0 && r.uncaptured.length === 0, `${r.drawn.length} of ${r.before} drawn; ${[...r.errors, ...r.uncaptured].join(' | ')}`)
  expect('both synthetic pipelines are drawn', ['sweep-test compute', 'sweep-test render'].every((label) => r.drawn.includes(label)), r.drawn.join(', '))
  expect('every made tier pass has an explicit layout and is warmed',
    r.drawn.length === r.before && r.undrawn.length === 0, `${r.undrawn.length} left: ${r.undrawn.join(', ') || 'none'}`)
  expect('previously cold-drawing passes are warmed by the sweep',
    ['froxel-discontinuity', 'road-runoff', 'span-fog', 'span-fog-lay', 'sculpted-car-shadow', 'vol-clouds-occupancy'].every((label) => r.drawn.includes(label)),
    r.drawn.filter((label) => /froxel-discontinuity|road-runoff|span-fog|sculpted-car-shadow|vol-clouds-occupancy/.test(label)).join(', '))
  expect('a warm draw in play is no cold draw', r.cold.length === 0, r.cold.join(', ') || 'none')
  expect("a swept pipeline's first real use is named to the stall log", r.named, String(r.named))
  expect('frames are drawn during a sweep in play', r.frames >= r.drawn.length / 2, `${r.frames} frames over ${r.drawn.length} warm draws`)
  expect('a failed warm draw is reported, stays listed and counts at its first use',
    r.failing.length === 1 && r.stillListed && r.counted, `${r.failing.length} error(s), listed ${r.stillListed}, counted ${r.counted}`)
} finally {
  await finish('warm sweep')
}
