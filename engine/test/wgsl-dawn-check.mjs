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
          result[lane] = vec4f(h, n.x / n.y, ray.y - g.sea - f32(cell.y + 1));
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

  // Load a fresh module graph with Style C selected before the style module runs.
  await page.goto(harnessUrl)
  const street = await page.evaluate(async () => {
    history.replaceState(null, '', '?style=c')
    const { openGpu } = await import('/probe/gpu.ts')
    const { createStorefrontSigns } = await import('/page/storefront-signs.ts')
    const { createNeighborhood } = await import('/page/neighborhood.ts')
    const { GLOBALS_BYTES, GLOBALS_LIGHT_SUN_F32, MAX_LEVELS, SHADOWS, SHADE_EXTRA_SKY_EXPOSURES_F32, VELOCITY_FORMAT } = await import('/page/march.ts')
    const { SunMaps, setSunSide } = await import('/page/sun.ts')
    const { device } = await openGpu()
    try {
      device.pushErrorScope('validation')
      const uniform = size => device.createBuffer({ size, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
      const sky = device.createTexture({ size: [1, 1, 1], dimension: '3d', format: 'rgba16float', usage: GPUTextureUsage.TEXTURE_BINDING })
      // Boot can choose the small map after the renderer modules are imported.
      setSunSide(512)
      const sun = new SunMaps(device, 1, [0, 0, -1])
      const march = { globals: uniform(GLOBALS_BYTES), shadeExtra: uniform(1024), aerialView: sky.createView(), direct: 0, fineScale: 1, sun }
      const signs = await createStorefrontSigns(device, 'rgba8unorm', { rows: 1, slotW: 32, slotH: 16, painter: {}, march })
      const size = [1, 1]
      const target = format => device.createTexture({ size, format, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC })
      const colour = target('rgba8unorm'), velocity = target(VELOCITY_FORMAT), depth = target('depth24plus')
      const copy = device.createBuffer({ size: 512, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST })
      const globals = new Float32Array(GLOBALS_BYTES / 4)
      const eye = [664000.03, 0, 520000]
      // Aim above the bottles (local y = 23). Straddle the room corner by
      // a quarter cell to clear the vertex depth bias without crossing a shelf.
      async function sample(material, sunZ = -1, slope = 0, wall = 0) {
        const k = 1 / Math.hypot(slope, 1)
        const view = { eye, forward: [k*slope, 0, k], right: [k, 0, -k*slope], up: [0, 1, 0], tanHalf: 0.5 }
        signs.sync([], { originX: 664000, originZ: 520000, data: new Float32Array([
          0.03 + 100*slope, material === 1 ? -9 : 0, 100, -material, 20, 0, 0, 1, 0, 18, 0, 0, 0, 0, -1, 830, 40, 0, 36, 0,
        ]) })
        device.queue.writeBuffer(march.globals, 0, globals)
        signs.prepare({ size }, view, [0, 0, sunZ], 0.5, 0, null, { writeVelocity: true, ndcJitter: [0, 0] })
        const encoder = device.createCommandEncoder()
        const pass = encoder.beginRenderPass({
          colorAttachments: [colour, velocity].map(t => ({ view: t.createView(), loadOp: 'clear', storeOp: 'store' })),
          depthStencilAttachment: { view: depth.createView(), depthClearValue: wall ? 100000 / 99999 * (1 - 1 / (wall * march.fineScale)) : 1, depthLoadOp: 'clear', depthStoreOp: 'discard' },
        })
        signs.record(pass)
        pass.end()
        encoder.copyTextureToBuffer({ texture: colour }, { buffer: copy }, size)
        encoder.copyTextureToBuffer({ texture: velocity }, { buffer: copy, offset: 256 }, size)
        device.queue.submit([encoder.finish()])
        await copy.mapAsync(GPUMapMode.READ)
        const data = copy.getMappedRange()
        const pixel = { rgb: [...new Uint8Array(data, 0, 3)], motion: [...new Uint16Array(data, 256, 2)] }
        copy.unmap()
        return pixel
      }
      const trim = await sample(15), back = await sample(15, 1), fascia = await sample(3)
      // Seed the march depth buffer with opaque walls on either side of the 10 m rail.
      const occlusion = []
      for (const scale of [1, 2, 4]) {
        march.fineScale = scale
        occlusion.push([await sample(15, -1, 0, 90), await sample(15, -1, 0, 110)])
      }
      march.fineScale = 1
      const room = await sample(1, -1, 20.1 / 27.25), side = await sample(1, -1, 20.1 / 26.75)
      // Swap in a red aerial volume after the first draw. A stale bind
      // group or a pass that skips aerial perspective leaves the trim grey.
      const red = device.createTexture({ size: [1, 1, 1], dimension: '3d', format: 'rgba16float',
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST })
      device.queue.writeTexture({ texture: red }, new Uint16Array([0x4c00, 0, 0, 0x3c00]), {}, [1, 1, 1])
      march.aerialView = red.createView()
      const extra = new Float32Array(256)
      extra[28] = extra[37] = extra[39] = extra[SHADE_EXTRA_SKY_EXPOSURES_F32 + 3] = 1
      device.queue.writeBuffer(march.shadeExtra, 0, extra)
      const aerial = await sample(15)
      march.fineScale = 2
      const aerial2 = await sample(15)
      march.fineScale = 4
      const aerial4 = await sample(15)
      march.fineScale = 1
      device.queue.writeBuffer(march.shadeExtra, 0, extra.fill(0))
      march.direct = 1
      const lit = await sample(15)
      // A wall at z=111, seen from z=11. Aim one sun texel through the
      // panel centre. A blocker at 90 shades both the rail and the fascia.
      const bits = new Uint32Array(globals.buffer), sunAt = 36 + MAX_LEVELS * 20
      const anchor = [64,128,0], offset = [8.5,2.5,11]
      sun.plan(anchor.map((a,i) => a+offset[i]), 1, true)
      const tile = sun.tell(0, anchor)
      globals.set(offset)
      bits[15] = 1
      globals.set(sun.s, 16)
      bits[19] = SHADOWS
      globals.set(sun.u, 28)
      globals.set(sun.v, 32)
      bits[35] = 1
      globals[39] = 1
      globals.set(tile.base, sunAt)
      // The sun looks along -Z, so the map axes are -X and +Y.
      const origin = [Math.floor(tile.base[0] - offset[0]), Math.floor(tile.base[1] + offset[1]), 0]
      const blocker = z => device.queue.writeTexture({ texture: sun.texture, origin }, Float32Array.of(-z), {}, [1,1,1])
      blocker(90)
      const missing = await sample(15)
      bits.set(tile.drawn, sunAt + 4)
      const shade = await sample(15), shadedFascia = await sample(3), neon = await sample(9)
      bits[19] = 0
      const disabled = await sample(15)
      bits[19] = SHADOWS
      blocker(160)
      const clear = await sample(15), clearFascia = await sample(3), clearNeon = await sample(9)
      // At fine=1 the receiver is now at z=211 in march cells.
      march.fineScale = 2
      const fineShade = await sample(15)
      march.fineScale = 1
      globals.fill(0)
      // Dense green ground fog entirely covers this plane 10 m away.
      globals.set([1, 2000, 2000, 0, 0, 1, 0, 0], GLOBALS_LIGHT_SUN_F32 + 40)
      const fog = await sample(15)
      // Horizontal ray entirely below the fog ceiling. The same 10 m of
      // air spans 100, 200 or 400 march cells at the three resolutions.
      march.direct = 0
      globals[GLOBALS_LIGHT_SUN_F32 + 40] = 0.002
      const redInFog = []
      for (const scale of [1, 2, 4]) {
        march.fineScale = scale
        redInFog.push((await sample(15)).rgb[0])
      }
      let reads = 0
      const world = { coreReverted: false, corePending: false }
      const land = { memory: new WebAssembly.Memory({ initial: 1 }), bay_street_revision: () => 1n,
        bay_street_face_count: () => 1, bay_street_faces_local() {
          reads++
          new Float32Array(this.memory.buffer).set([0,0,100,20,0,-1,5,0,0,10,18,0])
          return 0
        } }
      const hood = await createNeighborhood({ device, format: 'rgba8unorm', land, world, shocks: [], hour: () => 12,
        loadPayload: async () => ({ shops: [], plazas: [] }) })
      const visible = () => hood.prepareSigns({ size }, { eye, forward: [0,0,1], right: [1,0,0], up: [0,1,0], tanHalf: 0.5 }, [0,0,-1], 1, 0)
      hood.frame({ eye })
      await Promise.resolve()
      hood.frame({ eye })
      land.memory.grow(1)
      hood.frame({ eye })
      const before = reads
      land.memory = new WebAssembly.Memory({ initial: 1 })
      hood.frame({ eye })
      const swapped = reads, fitted = visible()
      world.coreReverted = true
      hood.frame({ eye })
      const reverted = visible()
      world.coreReverted = false
      world.corePending = true
      land.memory = new WebAssembly.Memory({ initial: 1 })
      hood.frame({ eye })
      const waiting = visible()
      world.corePending = false
      hood.frame({ eye })
      const restored = visible()

      // Keep a real fascia while the fitted panels are suppressed. Inspect
      // the floats sent to WebGPU on opposite sides of an absolute f32 step.
      const shop = { n: 'Bay', c: 'books', x: 66401, z: 52000, nx: 0, nz: -1, w: 6, h: 8, p: 'none', bl: 0 }
      const retained = await createNeighborhood({ device, format: 'rgba8unorm', world, shocks: [], hour: () => 12,
        land: { memory: land.memory, ground_at: () => 1, top_at: () => 7, world_kind: () => 9 },
        loadPayload: async () => ({ shops: [shop], plazas: [] }) })
      const { signPainter } = await import('/page/sign-paint.ts')
      const painter = signPainter(), paint = painter.paint, write = device.queue.writeBuffer
      let signX, cameraX
      const separation = x => {
        retained.prepareSigns({ size }, { eye: [x,0,520000], forward: [0,0,1], right: [1,0,0], up: [0,1,0], tanHalf: 0.5 }, [0,0,-1], 1, 0)
        return signX - cameraX
      }
      let fallbackMotion, fallbackOffset
      try {
        painter.paint = async ({ w, h }) => {
          const canvas = new OffscreenCanvas(w, h)
          canvas.getContext('2d').fillRect(0, 0, w, h)
          return canvas.transferToImageBitmap()
        }
        device.queue.writeBuffer = function (buffer, offset, data, ...args) {
          if (buffer.usage & GPUBufferUsage.VERTEX) signX = data[0]
          if (buffer.usage & GPUBufferUsage.UNIFORM) cameraX = data[0]
          write.call(this, buffer, offset, data, ...args)
        }
        retained.frame({ eye })
        await Promise.resolve()
        retained.frame({ eye })
        await Promise.resolve()
        separation(664000.03)
        world.coreReverted = true
        retained.frame({ eye })
        fallbackOffset = separation(664000.03)
        fallbackMotion = fallbackOffset - separation(664000.04)
      } finally {
        device.queue.writeBuffer = write
        painter.paint = paint
      }
      return { trim, back, room, side, occlusion, aerial, aerial2, aerial4, lit, fog, redInFog, before, swapped, reads,
        shade, fineShade, fascia, shadedFascia, clearFascia, clear, disabled, missing, neon, clearNeon,
        fitted, reverted, waiting, restored, fallbackMotion, fallbackOffset, error: (await device.popErrorScope())?.message }
    } finally {
      device.destroy()
    }
  })
  const { trim, back, room, side, lit, fog } = street
  check(!street.error, street.error ?? 'Style C storefront colour and velocity passes validate')
  check(street.before === 1 && street.swapped === 2, 'A core replacement at equal revision refreshes stationary trim once')
  check(street.fitted && !street.reverted && !street.waiting && street.restored && street.reads === 3, 'Worker fallback removes fitted trim until matching sectors are visible')
  check(Math.abs(street.fallbackOffset - 9.97) < 1e-6 && Math.abs(street.fallbackMotion - 0.01) < 1e-6,
    `A retained sign moves by 0.01 cells during fallback (got ${street.fallbackMotion})`)
  check(trim.motion.every(v => v === 0) && room.motion.every(v => v === 0x4000), 'Only parallax glass rejects history with half-float (2, 2)')
  check(trim.rgb.every((v, i) => v > 0 && v === back.rgb[i] && v < lit.rgb[i]), 'Trim loses directional light at zero direct sun')
  const same = (a,b) => a.rgb.every((v,i) => Math.abs(v - b.rgb[i]) <= 1)
  check(street.occlusion.every(([near, far]) => near.rgb.every(c => c === 0) && same(far, trim)),
    'A 9 m wall hides a 10 m rail while an 11 m wall leaves it visible at all three scales')
  check(same(street.shade, trim) && same(street.fineShade, trim), 'A building shades fitted trim in world and fine cells')
  check(same(street.fascia, street.shadedFascia) && !same(street.fascia, street.clearFascia), 'A shaded shop fascia keeps only its ambient light')
  check([street.missing, street.disabled, street.clear].every(p => same(p, lit)), 'Missing, disabled and unobstructed sun tiles leave the facade lit')
  check(same(street.neon, street.clearNeon), 'World shadows leave neon emission intact')
  check(room.rgb.every((v, i) => Math.abs(v - side.rgb[i]) <= 8), 'Display pattern continues around the back corner')
  check(street.aerial.rgb[0] > trim.rgb[0] + 20 && street.aerial.rgb[1] === trim.rgb[1], 'Trim picks up the replacement aerial volume')
  check(fog.rgb.join() === '0,255,0', 'Ground fog covers fitted trim')
  check(street.aerial4.rgb[0] > street.aerial2.rgb[0] && street.aerial2.rgb[0] > street.aerial.rgb[0], 'Aerial perspective uses march distance in fine modes')
  check(street.redInFog.every((r,i) => Math.abs(r - trim.rgb[0] * Math.exp(-0.2 * (1 << i))) < 2), 'Fog attenuation uses march distance in all three modes')
} catch (error) {
  check(false, error.stack ?? String(error))
}

await finish('wgsl-dawn-check')
