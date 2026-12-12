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
      { VIS_SURF_TAG_WGSL, VIS_PACK_WGSL },
      { ROAD_SURFACE, ROAD_WORDS, ROAD_SIDE },
      { MARK_RAIN_WGSL, MARKS, grid },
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
      import('/page/road-surface.ts'),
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
      MARKS: 'const SHADE_CUT: u32 = 0u;\nconst ROAD_UNIT = 1.0;\nvar<private> tally: u32 = 0u;\n'
        + 'struct MarkG { fog: vec4f, fogTint: vec4f, sea: f32, pixel: f32 }\n@group(0) @binding(0) var<uniform> g: MarkG;\n'
        + 'struct MarkLooks { palette: array<vec4f, 64> }\n@group(0) @binding(1) var<uniform> looks: MarkLooks;\n' + MARKS,
    }

    const { device } = await openGpu()
    try {
      // Real ray/depth path over a 10% grade. Use a remote and shifted
      // camera, then take away one cell at a rounding boundary where a
      // simple "near grade" test would incorrectly pave the cut.
      const roadModule = device.createShaderModule({ code: VIS_PACK_WGSL + ASPHALT_LOOK_WGSL + `
        const SHADE_CUT = 0u;
        var<private> tally: u32;
        struct Frame { eye: vec3f, sea: f32, fog: vec4f, fogTint: vec4f, pixel: f32 }
        struct MarkLooks { palette: array<vec4f, 64> }
        var<private> looks: MarkLooks;
        var<private> g: Frame;
        var<private> ROAD_UNIT: f32 = 1.0;
        var<private> trench: bool;
        fn roadKind(cell: vec3i) -> u32 {
          let c = vec3i(floor(vec3f(cell) / ROAD_UNIT));
          if (trench && c.x >= 100005 && c.x < 100010) { return 0u; }
          return select(0u, 6u, c.y == 21 && c.z == -199990);
        }
        @group(0) @binding(0) var<storage, read_write> result: array<vec4f>;
      ` + ROAD_SURFACE + MARKS + `
        @compute @workgroup_size(8)
        fn main(@builtin(local_invocation_index) lane: u32) {
          let x = select(9.25 + f32(lane) * 0.25, 5.5, lane == 7u);
          g.eye = vec3f(x, 10.0, 10.5);
          g.fog.w = 100000.0;
          g.fogTint.a = -200000.0;
          g.sea = -16.0;
          let cut = lane == 7u;
          let cell = vec3i(100000 + i32(x), select(21, 20, cut), -199990);
          let h = roadHit(vec3f(0.0, -1.0, 0.0), select(4.0, 5.0, cut), cell, 3u, select(6u, 70u, lane % 2u == 1u));
          let flags = packVis0W(6u, 0u, 3u, true, false, 0u);
          let n = surfaceNormal(flags, h.y);
          let p = g.eye - vec3f(0.0, h.x, 0.0);
          let ray = roadRayPoint(p, flags, h.y, ROAD_UNIT);
          let sun = roadSunPoint(p, flags, h.y, n, f32(cell.y + 1) + g.sea, ROAD_UNIT) + n * 0.6;
          result[272u + lane] = vec4f(sun.y - p.y, 0.0, 0.0, 0.0);
          result[lane] = vec4f(h.xy, n.x / n.y, ray.y - g.sea - f32(cell.y + 1));
          // Inspect 32 adjacent samples per strip. Aggregate confined to
          // axis-aligned 2.5 cm squares changes almost only at every 8th step.
          for (var j = 0u; j < 32u; j++) {
            let f = vec3f(f32(j) / 32.0, 0.0, (f32(lane) + 0.25) / 8.0);
            let look = asphaltLook(vec3i(58, 21, 44), f, vec3f(0.0, 1.0, 0.0), 32.0, 0.0, vec3f(0.13), 0.9);
            result[8u + lane * 32u + j] = vec4f(look.albedo, 0.0);
          }
          // Two lenses, housing and paint. Repeat between double yellows
          // and in a 3 m dash's gap, on the same segments as the solver.
          let dash = lane >= 4u;
          let offset = array<f32, 4>(-0.28, 0.28, 0.0, 0.0)[lane % 4u];
          let track = select(30.0, 60.0, dash) + offset;
          let at = select(vec2f(track, select(60.0, 120.0, dash)), select(vec2f(30.0, 61.0), vec2f(12.0, 120.0), dash), lane % 4u == 3u);
          g.pixel = 0.001;
          result[264u + lane] = marked(vec3f(0.1), vec3f(at.x, 10.0, at.y), vec3f(0.0, -1.0, 0.0), 4.0, false);
          // The same physical point at each octree resolution. The oblique
          // ray strikes the far lip, then corrects towards the camera.
          let unit = f32(1u << (lane % 3u));
          ROAD_UNIT = unit;
          g.eye *= unit;
          g.sea *= unit;
          g.fog.w *= unit;
          g.fogTint.a *= unit;
          let scaled = cell * i32(unit) + vec3i(i32(unit) - 1);
          let sh = roadHit(vec3f(0.0, -1.0, 0.0), select(4.0, 5.0, cut) * unit, scaled, 3u, 6u);
          let lens = marked(vec3f(0.1), vec3f(30.28, 10.0, 60.0) * unit, vec3f(0.0, -1.0, 0.0), 4.0 * unit, false);
          result[280u + lane] = vec4f(sh.x / unit, sh.y, lens.a, 0.0);
          let dir = normalize(vec3f(1.0, -0.02, 0.0));
          g.eye = (vec3f(10.0, 5.01, 10.5) - dir * 4.0) * unit;
          let edge = vec3i(100010, 21, -199990) * i32(unit);
          let solid = roadHit(dir, 4.0 * unit, edge, 1u, 6u);
          trench = true;
          let open = roadHit(dir, 4.0 * unit, edge, 1u, 6u);
          result[288u + lane] = vec4f(solid.x / unit, solid.y, open.x / unit, open.y);
        }
      ` })
      const pipeline = await device.createComputePipelineAsync({ layout: 'auto', compute: { module: roadModule, entryPoint: 'main' } })
      const field = new Float32Array(ROAD_WORDS)
      field.set([100000, -200000])
      // Exercise coarse and fine hits up to 0.875 cell below their
      // voxel top. The filtered grade also falls below the raw cut's rounding
      // boundary. Using either plane for both tasks must fail this test.
      const plane = ROAD_SIDE * ROAD_SIDE
      for (let i = 0; i < plane; i++) {
        field[2 + i] = 21 + i % ROAD_SIDE
        field[2 + plane + i] = field[2 + i] - 0.75
      }
      const input = device.createBuffer({ size: field.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST })
      device.queue.writeBuffer(input, 0, field)
      const marks = grid(new Int32Array([0x4b52414d, 0, 2,
        100000, -199940, 100180, -199940, 3, 100000, -199880, 100180, -199880, 2]).buffer)
      const lines = device.createBuffer({ size: marks.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST })
      device.queue.writeBuffer(lines, 0, marks)
      const size = 296 * 16
      const output = device.createBuffer({ size, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC })
      const copy = device.createBuffer({ size, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST })
      const command = device.createCommandEncoder()
      const pass = command.beginComputePass()
      pass.setPipeline(pipeline)
      pass.setBindGroup(0, device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries: [
        { binding: 0, resource: { buffer: output } }, { binding: 4, resource: { buffer: input } },
        { binding: 6, resource: { buffer: lines } },
      ] }))
      pass.dispatchWorkgroups(1)
      pass.end()
      command.copyBufferToBuffer(output, 0, copy, 0, size)
      device.queue.submit([command.finish()])
      await copy.mapAsync(GPUMapMode.READ)
      const hits = new Float32Array(copy.getMappedRange())
      const errors = []
      for (let i = 0; i < 7; i++) {
        const t = 5.75 - (8.75 + i * 0.25) * 0.1
        if (!(Math.abs(hits[4 * i] - t) < 0.001 && Math.abs(hits[4 * i + 2] + 0.1) < 0.001))
          errors.push(`wrong depth or slope at sample ${i}`)
        const bias = hits[4 * (272 + i)]
        if (!(bias > t - 4 && bias < 1)) errors.push('sun receiver must clear the surface and stay below a one-cell curb')
        if (!(hits[4 * i + 3] > 0)) errors.push(`rain or reflection starts inside the original road at sample ${i}`)
      }
      if (hits[28] !== 5 || hits[29] !== -1 || hits[31] !== 0) errors.push('a cut was resurfaced or painted')
      for (let i = 0; i < 8; i++) {
        const a = (280 + i) * 4, b = (288 + i) * 4
        if (Math.abs(hits[a] - hits[4 * i]) > 0.001 || hits[a + 1] !== hits[4 * i + 1] || !(hits[a + 2] > 0.99))
          errors.push(`fine=${i % 3} changes grade, cut or lens placement at sample ${i}`)
        if (!(hits[b] < 3 && hits[b + 1] > 0 && hits[b + 2] === 4 && hits[b + 3] === -1))
          errors.push(`oblique ray failed to distinguish intact road from trench at fine=${i % 3}`)
      }
      let edges = 0, within = 0
      for (let j = 1; j < 256; j++) {
        if (j % 32 === 0) continue
        const k = 4 * (j + 8)
        const change = Math.abs(hits[k] - hits[k - 4])
        if (j % 8 === 0) edges += change
        else within += change
      }
      if (!(within > edges)) errors.push('aggregate is missing or locked to quarter-cell boundaries')
      for (const i of [264, 268]) {
        const lens = (j) => hits[(i + j) * 4 + 3]
        if (!(lens(0) > 0.99 && lens(1) > 0.99 && lens(2) === 0 && lens(3) === 0))
          errors.push('raised reflector lenses must be distinct from their housing and lane paint')
      }
      copy.unmap()
      const reports = await Promise.race([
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
      return [...reports, { label: 'Road depth, slope, grain, reflectors and crater readback', errors }]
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
