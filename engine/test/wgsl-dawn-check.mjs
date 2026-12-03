// Compile the #601 WGSL libraries in headless Chrome without starting the renderer.
// Run with node engine/test/wgsl-dawn-check.mjs.
import { start } from './kit.mjs'

const { url, page: open, check, finish } = await start()

try {
  const page = await open()
  const harnessUrl = `${url}/wgsl-dawn-harness.html`
  await page.route(harnessUrl, (route) => route.fulfill({
    contentType: 'text/html; charset=utf-8',
    headers: {
      'Cross-Origin-Opener-Policy': 'same-origin',
      'Cross-Origin-Embedder-Policy': 'require-corp',
    },
    body: '<!doctype html><title>Voxelwright WGSL Compilation Check</title>',
  }))
  await page.goto(harnessUrl)

  const results = await page.evaluate(async () => {
    const [
      { openGpu },
      { CLUSTER_GOBO_WGSL, CLUSTER_LIGHTS_WGSL, clusterGoboBindings, clusterLightsBindings },
      { DECAL_WGSL },
      { VOXEL_BVH_WGSL, voxelBvhBindings },
      { WATER_CAUSTICS_WGSL, waterCausticsBinding },
      { SKYLINE_RADIANCE_WGSL, skylineRadianceBinding },
      { SDF_SCULPT_WGSL },
      { TIME_BUBBLE_WGSL },
      { HOVER_HIGHLIGHT_WGSL },
      { VIS_SURF_TAG_WGSL },
      { MARK_RAIN_WGSL },
    ] = await Promise.all([
      import('/probe/gpu.ts'),
      import('/page/lights-cluster.ts'),
      import('/page/decals.ts'),
      import('/page/voxel-bvh.ts'),
      import('/page/water.ts'),
      import('/page/youtube-skyline.ts'),
      import('/page/sdf-sculpt.ts'),
      import('/page/rewind.ts'),
      import('/page/wand.ts'),
      import('/page/march-trace.ts'),
      import('/page/marks.ts'),
    ])
    const snippets = {
      CLUSTER_GOBO_WGSL: CLUSTER_LIGHTS_WGSL + clusterLightsBindings(0) + CLUSTER_GOBO_WGSL + clusterGoboBindings(0),
      DECAL_WGSL: DECAL_WGSL + '\n@group(0) @binding(0) var<storage, read> worldDecals: WorldDecalBuffer;',
      VOXEL_BVH_WGSL: VOXEL_BVH_WGSL + voxelBvhBindings(0),
      WATER_CAUSTICS_WGSL: WATER_CAUSTICS_WGSL + waterCausticsBinding(0, 0),
      SKYLINE_RADIANCE_WGSL: SKYLINE_RADIANCE_WGSL + skylineRadianceBinding(0, 0),
      SDF_SCULPT_WGSL: SDF_SCULPT_WGSL + '\n@group(0) @binding(0) var<storage, read> sculpt: SculptList;',
      TIME_BUBBLE_WGSL: TIME_BUBBLE_WGSL + '\n@group(0) @binding(0) var<uniform> timeBubbles: TimeBubbleUniforms;',
      HOVER_HIGHLIGHT_WGSL: VIS_SURF_TAG_WGSL + HOVER_HIGHLIGHT_WGSL,
      MARK_RAIN_WGSL,
    }

    const { device } = await openGpu()
    try {
      return await Promise.race([
        Promise.all(Object.entries(snippets).map(async ([label, code]) => {
          device.pushErrorScope('validation')
          const module = device.createShaderModule({ label, code })
          const validation = device.popErrorScope()
          const [{ messages }, validationError] = await Promise.all([module.getCompilationInfo(), validation])
          const errors = messages.filter(({ type }) => type === 'error')
            .map(({ lineNum, linePos, message }) => `${lineNum}:${linePos} ${message}`)
          return { label, errors, validationError: validationError?.message }
        })),
        device.lost.then(({ reason, message }) => { throw new Error(`WebGPU device lost (${reason}): ${message}`) }),
      ])
    } finally {
      device.destroy()
    }
  })

  for (const { label, errors, validationError } of results) {
    const diagnostics = errors.length ? errors : validationError ? [validationError] : []
    check(diagnostics.length === 0, `${label} — ${errors.length} compilation errors${diagnostics.length ? `\n    ${diagnostics.join('\n    ')}` : ''}`)
  }
} catch (error) {
  check(false, error.stack ?? String(error))
}

await finish('wgsl-dawn-check')
