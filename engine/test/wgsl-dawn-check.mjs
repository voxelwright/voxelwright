// Compile the #601 WGSL libraries (and #810's asphalt look and road marks, #1066's character shaders) in headless Chrome without starting the renderer.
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
      { MARK_RAIN_WGSL, MARKS },
      { ASPHALT_LOOK_WGSL },
      { CATENARY_WIRES_WGSL, CATENARY_WIRE_SHADOW_CASTER_WGSL, WIRE_SHADOW_WGSL, wireShadowBindings },
      { LIT_WGSL, LIT_NO_WORLD_WGSL, LIT_INSTANCED_SHADER_WGSL },
      { HUSK_WORLD_WGSL, GLASS_WGSL, HUSK_SHADOW_WGSL },
      { HERO_SHADER, HERO_SHADOW_WGSL },
      { WHEELS_WGSL },
      { NORMAL_OCT_BUILD_WGSL },
      { CHAR_WGSL, CHAR_SHADOW_WGSL, CHAR_GI_PROBE_WGSL },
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
      import('/page/asphalt-look.ts'),
      import('/page/catenary-wires.ts'),
      import('/page/oracle-glb.ts'),
      import('/page/husk-view.ts'),
      import('/page/hero-mesh.ts'),
      import('/page/wheels.ts'),
      import('/page/normal-oct.ts'),
      import('/page/characters.ts'),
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
      ASPHALT_LOOK_WGSL,
      CATENARY_WIRES_WGSL,
      CATENARY_WIRE_SHADOW_CASTER_WGSL,
      WIRE_SHADOW_WGSL: WIRE_SHADOW_WGSL + wireShadowBindings(0, 0),
      // The source view's lit shader without a world, and the street's mesh car with the world's light (#948).
      ORACLE_LIT: LIT_WGSL + LIT_NO_WORLD_WGSL,
      HUSK_LIT: LIT_WGSL + HUSK_WORLD_WGSL + GLASS_WGSL,
      HUSK_LIT_INSTANCED: LIT_INSTANCED_SHADER_WGSL + HUSK_WORLD_WGSL + GLASS_WGSL,
      HERO_SHADER,
      HERO_SHADOW_WGSL,
      HUSK_SHADOW_WGSL,
      // The wheels with the world's sun maps (#948).
      WHEELS: WHEELS_WGSL,
      NORMAL_OCT_BUILD: NORMAL_OCT_BUILD_WGSL,
      // Skinned characters: the colour pass, the shadow caster and the GI ambient probe (#1066).
      CHAR: CHAR_WGSL,
      CHAR_SHADOW: CHAR_SHADOW_WGSL,
      CHAR_GI_PROBE: CHAR_GI_PROBE_WGSL,
      // The road's marks with stand-ins for the march's uniforms they read (g: the frame, looks: the palette).
      MARKS: 'const SHADE_CUT: u32 = 0u;\nvar<private> tally: u32 = 0u;\n'
        + 'struct MarkG { fog: vec4f, fogTint: vec4f, sea: f32, pixel: f32 }\n@group(0) @binding(0) var<uniform> g: MarkG;\n'
        + 'struct MarkLooks { palette: array<vec4f, 64> }\n@group(0) @binding(1) var<uniform> looks: MarkLooks;\n' + MARKS,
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
