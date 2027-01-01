// Compile the #601 WGSL libraries (and #810's asphalt look and road marks, #1066's character shaders) in headless Chrome without starting the renderer.
// Run with node games/voxels-world/test/wgsl-dawn-check.mjs.
import { readFileSync, writeFileSync } from 'node:fs'
import { start } from '../../../engine/test/kit.mjs'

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
      { GTAO_WGSL },
      { VIS_SURF_TAG_WGSL, VIS_PACK_WGSL },
      { ROAD_SURFACE, roadCutWgsl, ROAD_WORDS, ROAD_SIDE, ROAD_BUFFER_WORDS, FINISH_SIDE },
      { MARK_RAIN_WGSL, MARKS, grid, STYLES: S },
      { ASPHALT_LOOK_WGSL, ASPHALT_WET_WGSL },
      { CATENARY_WIRES_WGSL, CATENARY_WIRE_SHADOW_CASTER_WGSL, WIRE_SHADOW_WGSL, wireShadowBindings },
      { LIT_WGSL, LIT_NO_WORLD_WGSL, LIT_INSTANCED_SHADER_WGSL },
      { HUSK_WORLD_WGSL, GLASS_WGSL, HUSK_SHADOW_WGSL },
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
      import('/page/march-shade-wgsl.ts'),
      import('/page/march-trace.ts'),
      import('/page/road-surface.ts'),
      import('/page/marks.ts'),
      import('/page/asphalt-look.ts'),
      import('/page/catenary-wires.ts'),
      import('/page/oracle-glb.ts'),
      import('/page/husk-view.ts'),
      import('/page/wheels.ts'),
      import('/page/normal-oct.ts'),
      import('/kits/characters/characters.ts'),
    ])
    const { STREET_FURNITURE_WGSL } = await import('/page/street-furniture-view.ts'), { STREET_SPARKS_WGSL } = await import('/page/street-sparks.ts')
    const { PAGED_PREDICT_WGSL } = await import('/page/paged-predict-wgsl.ts')
    const { DYNAMIC_SBV_CULL_WGSL, DYNAMIC_SBV_BIN_WGSL, DYNAMIC_SBV_TRACE_WGSL, DYNAMIC_SBV_SUN_WGSL } = await import('/page/dynamic-sbv-wgsl.ts')
    const { SHARD_COMPUTE_WGSL, SHARD_RENDER_WGSL, SHARD_RENDER_REACTIVE_WGSL } = await import('/page/debris-shards.ts')
    const { SCULPTED_CAR_COLOR_WGSL, SCULPTED_CAR_SHADOW_WGSL } = await import('/page/sculpted-car-shader.ts')
    const { composeSculptedCarShaders } = await import('/page/vehicle-pbr-compose.ts')
    const { VEHICLE_PBR_PAINT_WGSL } = await import('/page/vehicle-pbr-paint.ts')
    const { VEHICLE_PBR_INTERIOR_WGSL } = await import('/page/vehicle-pbr-interior.ts')
    const { VEHICLE_PBR_WHEELS_WGSL } = await import('/page/vehicle-pbr-wheels.ts')
    const { VEHICLE_PBR_LIGHTS_WGSL } = await import('/page/vehicle-pbr-lights.ts')
    const { VEHICLE_PBR_GLASS_WGSL } = await import('/page/vehicle-pbr-glass.ts')
    const { VEHICLE_DAMAGE_VERTEX_WGSL, VEHICLE_DAMAGE_WGSL } = await import('/page/vehicle-damage-wgsl.ts')
    // Probe uniform control flow (`fwidth` + `textureSample`) in every Wave 1-3 hook and shared
    // `sculptedPose`/`bodyPose`/`bonePose`/`strain` access across COLOR and SHADOW (#2163).
    const mustReplace = (src, from, to) => {
      if (!src.includes(from)) throw new Error(`sculpted-car uniform-CF probe target missing: ${from}`)
      return src.replace(from, to)
    }
    const probeDamageVertex = mustReplace(
      VEHICLE_DAMAGE_VERTEX_WGSL,
      'return VehicleVertexDeform(p, n, 0.0);',
      'let s = clamp(sculptedPose[car].tireDamage.x * length(bodyPose[1].xyz - bonePose[1].xyz), 0.0, 1.0); return VehicleVertexDeform(p, n, s);',
    )
    const probeSurface = mustReplace(
      VEHICLE_DAMAGE_WGSL.slice(VEHICLE_DAMAGE_VERTEX_WGSL.length),
      'return surf;',
      'var s = surf; let duv = fwidth(in.uv); let t = textureSample(albedoTex, albedoSampler, in.uv); s.wear = clamp(s.wear + duv.x * 0.0 + t.a * 0.0, 0.0, 1.0); return s;',
    )
    // sculptedLit now calls both damage hooks once and shares their results with the glass shade.
    const probeDamageFrag = mustReplace(
      mustReplace(
        probeSurface,
        'var outMod = VehicleGlassCrackMod(vec2f(0.0), 0.0, 0.0);',
        'let duv = fwidth(in.uv); let t = textureSample(albedoTex, albedoSampler, in.uv); var outMod = VehicleGlassCrackMod(duv * 0.0, t.a * 0.0, 0.0);',
      ),
      'var outHole = VehicleGlassBulletHoleMod(0.0, 0.0, 0.0, vec2f(0.0));',
      'let duv = fwidth(in.uv); let t = textureSample(albedoTex, albedoSampler, in.uv); var outHole = VehicleGlassBulletHoleMod(t.a * 0.0, 0.0, 0.0, duv * 0.0);',
    )
    const probePaint = mustReplace(
      mustReplace(
        mustReplace(
          VEHICLE_PBR_PAINT_WGSL,
          'var slope = vec2f(0.0);',
          'var slope = fwidth(panel) * 0.0;',
        ),
        'return surf;',
        'var s = surf; let duv = fwidth(in.uv); let t = textureSample(albedoTex, albedoSampler, in.uv); s.rough = clamp(s.rough + duv.x * 0.0 + t.a * 0.0, 0.055, 1.0); return s;',
      ),
      'return baseLit;',
      'let duv = fwidth(in.uv); let t = textureSample(albedoTex, albedoSampler, in.uv); return baseLit + vec3f(duv.x * 0.0 + t.r * 0.0);',
    )
    const probeComposed = composeSculptedCarShaders({
      damageVertex: probeDamageVertex,
      damage: probeDamageVertex + probeDamageFrag,
      paint: probePaint,
      interior: mustReplace(
        VEHICLE_PBR_INTERIOR_WGSL,
        'return surf;',
        'var s = surf; let duv = fwidth(in.uv); let t = textureSample(albedoTex, albedoSampler, in.uv); s.ao = clamp(s.ao + duv.x * 0.0 + t.a * 0.0, 0.0, 1.0); return s;',
      ),
      wheels: mustReplace(
        VEHICLE_PBR_WHEELS_WGSL,
        'return surf;',
        'var s = surf; let duv = fwidth(in.uv); let t = textureSample(albedoTex, albedoSampler, in.uv); s.aniso = duv.x * 0.0 + t.a * 0.0; return s;',
      ),
      lights: mustReplace(
        mustReplace(
          mustReplace(
            VEHICLE_PBR_LIGHTS_WGSL,
            'var slope = vec2f(0.0);',
            'var slope = fwidth(panel) * 0.0;',
          ),
          'var outSurf = surf;',
          'let duvW = fwidth(in.uv); let tW = textureSample(albedoTex, albedoSampler, in.uv); var outSurf = surf; outSurf.rough = clamp(outSurf.rough + duvW.x * 0.0 + tW.a * 0.0, 0.045, 1.0);',
        ),
        'var em = baseEm;',
        'let duv = fwidth(in.uv); let t = textureSample(albedoTex, albedoSampler, in.uv); var em = baseEm + vec3f(duv.x * 0.0 + t.r * 0.0);',
      ),
      glass: mustReplace(
        VEHICLE_PBR_GLASS_WGSL,
        'return vec4f(rad, alpha);',
        'let duv = fwidth(in.uv); let t = textureSample(albedoTex, albedoSampler, in.uv); return vec4f(rad + vec3f(duv.x * 0.0 + t.r * 0.0), alpha);',
      ),
    })
    const { HIZ_BUILD_WGSL, HIZ_MIP_WGSL } = await import('/page/hiz-cull.ts')
    const { PIECE_CULL_WGSL, PIECE_EXPAND_WGSL } = await import('/page/pieces-indirect.ts')
    const { PIECE_INDIRECT_WGSL } = await import('/page/pieces.ts')
    const { AMBIENT_AIR_WGSL } = await import('/page/ambient-air.ts')
    const { streetTreeWgsl } = await import('/page/street-tree-view.ts')
    const { fittingsWgsl } = await import('/page/fittings-view.ts')
    const snippets = {
      // #1558 Camera-wrapped toroidal GPU ambient-life volumes.
      AMBIENT_AIR_WGSL,
      // #1495 Wave 3B GPU-driven Hi-Z culling, mega-slab expansion, and indirect draw shaders.
      HIZ_BUILD_WGSL,
      HIZ_MIP_WGSL,
      PIECE_CULL_WGSL,
      PIECE_EXPAND_WGSL,
      PIECE_INDIRECT_WGSL,
      // #1765 Resident-L0 subtractive GPU blast prediction + cascade propagation + fail-closed commit.
      PAGED_PREDICT_WGSL,
      // #1776 Phase 4A Raytraced tile-binned Dynamic SBV culling, 8x8 tile binning, paged raytracing & moving sun shadows.
      DYNAMIC_SBV_CULL_WGSL,
      DYNAMIC_SBV_BIN_WGSL,
      DYNAMIC_SBV_TRACE_WGSL,
      DYNAMIC_SBV_SUN_WGSL,
      // #1778 Phase 4C 3D instanced chipped GPU debris shards (compute + HDR vertex-lit render + TAA reactive).
      SHARD_COMPUTE_WGSL,
      SHARD_RENDER_WGSL,
      SHARD_RENDER_REACTIVE_WGSL,
      // Street lamps, stop signs, poles and the sparks of a fallen one (#1450).
      STREET_FURNITURE_WGSL,
      STREET_SPARKS_WGSL,
      // Realistic PBR SF street trees, palms, branches, concrete tree wells, rain wetness & TAA velocity (#2647).
      STREET_TREE_WGSL: streetTreeWgsl(),
      // Architectural fittings: awnings, sign boards, fire escapes, railings, brackets & rain wetness (#2647).
      FITTINGS_WGSL: fittingsWgsl(),
      CLUSTER_GOBO_WGSL: CLUSTER_LIGHTS_WGSL + clusterLightsBindings(0) + CLUSTER_GOBO_WGSL + clusterGoboBindings(0),
      DECAL_WGSL: DECAL_WGSL + '\n@group(0) @binding(0) var<storage, read> worldDecals: WorldDecalBuffer;',
      VOXEL_BVH_WGSL: VOXEL_BVH_WGSL + voxelBvhBindings(0),
      WATER_CAUSTICS_WGSL: WATER_CAUSTICS_WGSL + waterCausticsBinding(0, 0),
      SKYLINE_RADIANCE_WGSL: SKYLINE_RADIANCE_WGSL + skylineRadianceBinding(0, 0),
      SDF_SCULPT_WGSL: SDF_SCULPT_WGSL + '\n@group(0) @binding(0) var<storage, read> sculpt: SculptList;',
      TIME_BUBBLE_WGSL: TIME_BUBBLE_WGSL + '\n@group(0) @binding(0) var<uniform> timeBubbles: TimeBubbleUniforms;',
      HOVER_HIGHLIGHT_WGSL: VIS_SURF_TAG_WGSL + HOVER_HIGHLIGHT_WGSL,
      MARK_RAIN_WGSL,
      ASPHALT_LOOK_WGSL: ASPHALT_WET_WGSL + ASPHALT_LOOK_WGSL,
      CATENARY_WIRES_WGSL,
      CATENARY_WIRE_SHADOW_CASTER_WGSL,
      WIRE_SHADOW_WGSL: WIRE_SHADOW_WGSL + wireShadowBindings(0, 0),
      // The source view's lit shader without a world, and the street's mesh car with the world's light (#948).
      ORACLE_LIT: LIT_WGSL + LIT_NO_WORLD_WGSL,
      HUSK_LIT: LIT_WGSL + HUSK_WORLD_WGSL + GLASS_WGSL,
      HUSK_LIT_INSTANCED: LIT_INSTANCED_SHADER_WGSL + HUSK_WORLD_WGSL + GLASS_WGSL,
      HUSK_SHADOW_WGSL,
      SCULPTED_CAR_COLOR: SCULPTED_CAR_COLOR_WGSL,
      SCULPTED_CAR_SHADOW: SCULPTED_CAR_SHADOW_WGSL,
      SCULPTED_CAR_HOOKS_UNIFORM_CF: probeComposed.color,
      SCULPTED_CAR_SHADOW_SHARED_DEFORM: probeComposed.shadow,
      // The wheels with the world's sun maps (#948).
      WHEELS: WHEELS_WGSL,
      NORMAL_OCT_BUILD: NORMAL_OCT_BUILD_WGSL,
      // Skinned characters: the colour pass, the shadow caster and the GI ambient probe (#1066).
      CHAR: CHAR_WGSL,
      CHAR_SHADOW: CHAR_SHADOW_WGSL,
      CHAR_GI_PROBE: CHAR_GI_PROBE_WGSL,
      // The road's marks with stand-ins for the march's uniforms they read (g: the frame, looks: the palette).
      MARKS: ASPHALT_WET_WGSL + ASPHALT_LOOK_WGSL + 'const FAST_SHADE = false;\nconst SHADE_CUT: u32 = 0u;\nconst ROAD_UNIT = 1.0;\nvar<private> tally: u32 = 0u;\n'
        + 'struct MarkG { fog: vec4f, fogTint: vec4f, sea: f32, pixel: f32, sun: vec3f }\n@group(0) @binding(0) var<uniform> g: MarkG;\n'
        + 'struct MarkLooks { palette: array<vec4f, 64> }\n@group(0) @binding(1) var<uniform> looks: MarkLooks;\n' + MARKS,
    }

    // A street's own surfacing (#1418), drawn by the real MARKS from real records at San Francisco's coordinates. Each
    // probe is one look at a named point; what it must read is what a driver must get.
    async function streetReadback(device, fast = false) {
      const X = 518000, Z = 664000
      const { ROAD_STENCILS: W, ROAD_IRON: I } = await import('/page/road-markings.ts')
      const style = (kind, payload = 0, ceiling = 0) => (kind | ceiling << 8 | payload << 24) | 0
      const records = [], probes = [], errors = [], names = new Map()
      const seg = (x0, z0, x1, z1, st) => records.push([X + x0, Z + z0, X + x1, Z + z1, st])
      // A name, where, a pixel's size in cells, railsOnly, how high the eye is and how far back along +x (0: straight down).
      const probe = (name, x, z, { across = 0.3, rails = 0, tall = 4, run = 0 } = {}) => { names.set(name, probes.length); probes.push([x, z, tall, across, rails, run, 0, 0]) }
      // Every area style runs east at its own site; the driver's right is +z.
      const sites = { red: style(S.transitRed), green: style(S.bikeGreen), dashes: style(S.bikeCrossing), stop: style(S.stopBar),
        repair: style(S.repair, 12), drain: style(S.iron, I.drain), manhole: style(S.iron, I.manhole) }
      const half = { red: 16, green: 8.5, dashes: 8.5, stop: 2.5, repair: 12, drain: 2.5 }
      let x = 0
      const at = {}
      for (const [name, st] of Object.entries(sites)) {
        at[name] = x
        const l = name === 'drain' ? 12 : name === 'manhole' ? 2 : 60
        seg(x, 0, x + l, 0, st)
        probe(name, x + (name === 'manhole' ? 4 : 6), 0.1)
        probe(`${name} rails`, x + 6, 0.1, { rails: 1 })
        if (half[name]) {
          probe(`${name} in`, x + 6, half[name] - 0.6); probe(`${name} out`, x + 6, half[name] + 0.8)
          probe(`${name} past`, x + l + 0.9, 0.1); probe(`${name} before`, x - 0.9, 0.1)
        }
        x += 200
      }
      // High-condition asphalt still shows both paths. On a green
      // lane rubber should be concentrated under the tyre, not at the edges.
      for (let j = 0; j < 30; j++) {
        probe('transit track ' + j, at.red + 2 + j * 1.8, 8, { across: 0.2 })
        probe('transit centre ' + j, at.red + 2 + j * 1.8, 0, { across: 0.2 })
        probe('bike centre ' + j, at.green + 2 + j * 1.8, 0, { across: 0.2 })
        probe('bike edge ' + j, at.green + 2 + j * 1.8, -6, { across: 0.2 })
      }
      // A continuous stripe painted over the edge of a green cycle lane.
      seg(at.green + 20, 8, at.green + 50, 8, style(S.whiteLine))
      probe('boundary', at.green + 30, 8)
      probe('inside cycle lane', at.green + 30, 6)
      probe('gap', at.dashes + 22, 0.1); probe('dash again', at.dashes + 36, 0.1)
      probe('seam', at.repair + 30, 12); probe('rim', at.manhole + 1, 5)
      // One coating in two pieces: the joint reads as the middle of a piece does.
      const joint = x; seg(x, 0, x + 40, 0, sites.red); seg(x + 40, 0, x + 80, 0, sites.red)
      for (const [n, o] of [['joint', 40], ['joint middle', 30]]) probe(n, joint + o, -12, { across: 4 })
      x += 200
      // Under a deck: a surface at the ceiling is the deck's and takes nothing; the street far under it keeps its own.
      const deck = x; for (const [i, [k, p]] of [[S.transitRed], [S.stencil, W.bus], [S.laneWear, 10], [S.repair, 12], [S.iron, 1]].entries()) seg(x, i * 60, x + 24, i * 60, style(k, p, 8))
      for (let i = 0; i < 5; i++) for (let j = 0; j < 12; j++) probe(`deck ${i}.${j}`, deck + 1 + j * 2, i * 60 - 9 + j * 1.6)
      x += 200
      seg(x, 0, x + 24, 0, style(S.transitRed, 0, 2000)); probe('under deck', x + 6, 0.1)
      x += 200
      // One crossroads twice, its records given in the opposite order.
      const pile = (o) => [[o, 0, o + 60, 0, sites.red], [o + 20, -40, o + 20, 40, style(S.bikeGreen)], [o + 5, 0, o + 29, 0, style(S.stencil, W.only)], [o, 0, o + 60, 0, style(S.laneWear, 20)],
        [o + 34, -30, o + 34, 30, style(S.stopBar)], [o + 8, 6, o + 50, 6, style(S.repair, 6)], [o + 44, 3, o + 44, 9, style(S.iron, 0)], [o, -8, o + 60, -8, 1], [o + 20, 20, o + 20, -20, 5]]
      // (Wear is keyed on the place: the two lie a whole 2048 cells apart, where it repeats.)
      const heap = x; for (const r of pile(heap)) seg(...r)
      for (const r of pile(heap + 2048).reverse()) seg(...r)
      for (let j = 0; j < 40; j++) for (const o of [0, 2048]) probe(`heap ${o} ${j}`, heap + o + 2 + (j * 17) % 56, -14 + (j * 11) % 29)
      x += 200
      // Read four 20 m stretches along a single worn wheel path, one point per cm.
      // Some local damage must show. It must not form a continuous dark track.
      seg(-880, 0, -40, 0, style(S.laneWear, 31))
      for (let i = 0; i < 8000; i++) probe('fatigue ' + i, -860 + i * 0.1, 8, { across: 0.04 })
      // Every stencil, going each of four ways: a 23 x 24 picture of it, the driver's right to the right and his way up.
      const ways = [[1, 0], [0, -1], [-1, 0], [0, 1]], size = { bicycle: 11 }
      for (const [w, code] of Object.entries(W)) for (const [k, [ux, uz]] of ways.entries()) {
        const ox = x + k * 100, oz = code * 100
        seg(ox, oz, ox + ux * 24, oz + uz * 24, style(S.stencil, code))
        if (k === 0 || code === W.only || code >= W.left) for (let v = 0; v < 24; v++) for (let h = 0; h < 24; h++)
          probe(`${w} ${k} ${h} ${v}`, ox + ux * (v + 0.5) - uz * (h - 11.5), oz + uz * (v + 0.5) + ux * (h - 11.5))
        // The same from a driver's eye, 1.4 m up and 25 m short of it: a pixel is 5 cells long there and a quarter wide.
        if (k === 0) for (let v = -6; v < 30; v++) for (let h = 0; h < 24; h++) probe(`${w} seat ${h} ${v}`, ox + v + 0.5, oz + h - 11.5, { across: 0.28, tall: 14, run: 250 })
        if (k === 0) { probe(`${w} beside`, ox + 12, oz + (size[w] ?? 23) / 2 + 1.2); probe(`${w} past`, ox + 25, oz); probe(`${w} far`, ox + 12, oz, { across: 30 }) }
      }
      x += 500
      // A worn lane, a sound one, and a line: what wheels, oil and beads do.
      for (const [n, pci] of [['worn', 15], ['sound', 95]]) {
        seg(x, 0, x + 120, 0, style(S.laneWear, pci)); at[n] = x
        for (let j = 0; j < 30; j++) for (const [part, side] of [['rut', 8], ['crown', 4.4], ['other rut', -8]]) probe(`${n} ${part} ${j}`, x + 10 + j * 3, side, { across: 1 })
        x += 300
      }
      seg(x, 0, x + 60, 0, 1); seg(x, 40, x + 60, 40, 7)
      probe('line', x + 20, 0.1); probe('line thin', x + 20, 0.1, { across: 8 }); probe('rail', x + 20, 47.5, { across: 0.1 })
      probe('bare', x + 20, 100)
      x += 200
      seg(x, 0, x + 24, 0, style(S.stencil, 9)); for (let j = 0; j < 24; j++) probe(`unknown ${j}`, x + j, (j * 7) % 23 - 11)

      // The two yellow strokes must end at the stop, without a line
      // curling around the gap. Check a continuous joint as well.
      x += 200
      seg(x, 0, x + 40, 0, 3); seg(x + 40, 0, x + 80, 0, 3)
      probe('U-turn', x - 1, 0); probe('divider', x + 40, 1); probe('gap at joint', x + 40, 0)
      seg(x, 0, x + 20, 0, style(S.repair, 8))
      probe('renewed', x + 10, 1)
      // At a grazing angle this pixel reaches a crossing 26 cells away. The
      // next 3.2 m bin excludes it, but the surrounding coarse square has it.
      const edge = Math.ceil((X + heap + 2048 + 500) / 256) * 256 + 64 - X
      seg(edge - 26, -40, edge - 26, 40, S.crossLines)
      probe('glancing crossing', edge + 0.2, 0, { across: 1.2, tall: 4, run: 160 })
      // Equal rainfall on bare tarmac, a white stop, and the two coatings.
      for (const name of ['red', 'green', 'stop', 'bare', 'boundary', 'inside cycle lane']) {
        const p = [...probes[names.get(name)]]
        p[7] = 0.6
        names.set('rain ' + name, probes.length); probes.push(p)
      }

      // Bake the same stencil coverage for the solver. At 5 cm spacing
      // each sample integrates a 16 cm tread, including the holes in letters.
      const startInk = probes.length
      for (let id = 1; id <= 7; id++) for (let j = 0; j < 48; j++) for (let i = 0; i < 48; i++)
        probes.push([i * 0.5 - 11.75, (j + 0.5) / 48, id === W.bicycle ? 18 : id >= W.straight ? 28 : 24, 0, 0, 0, id, 0])

      const code = `const FAST_SHADE = ${fast};
        const SHADE_CUT: u32 = 0u;
        const ROAD_UNIT = 1.0;
        var<private> tally: u32;
        struct Frame { fog: vec4f, fogTint: vec4f, sea: f32, pixel: f32, sun: vec3f }
        struct MarkLooks { palette: array<vec4f, 64> }
        var<private> looks: MarkLooks;
        var<private> g: Frame;
        @group(0) @binding(0) var<storage, read_write> result: array<vec4f>;
        @group(0) @binding(1) var<storage, read> probes: array<vec4f>;
      ` + ASPHALT_WET_WGSL + ASPHALT_LOOK_WGSL + MARKS + `
        @compute @workgroup_size(64)
        fn main(@builtin(global_invocation_id) id: vec3u) {
          if (id.x * 2u < arrayLength(&probes)) {
            let p = probes[id.x * 2u];
            let q = probes[id.x * 2u + 1u];
            if (q.z > 0.0) {
              let ink = markStencil(u32(q.z), p.x, p.y * p.z, p.z, 0.8, 0.8);
              result[id.x * 2u] = vec4f(clamp(ink, 0.0, 1.0));
              return;
            }
            looks.palette[2] = vec4f(0.617, 0.617, 0.603, 1.0);
            looks.palette[59] = vec4f(0.417, 0.417, 0.072, 1.0);
            g.fog.w = ${X}.0; g.fogTint.a = ${Z}.0; g.sea = 0.0;
            let look = vec3f(q.y, -p.z, 0.0);
            let away = length(look);
            let rd = look / away;
            g.pixel = p.w / away;
            // The surface is 6 cells up, as the decks' ceilings above take it.
            result[id.x * 2u] = marked(vec3f(0.13), vec3f(p.x - q.y, 6.0 + p.z, p.y), rd, away, q.x > 0.5);
            let film = coatingFilm(markFinish.coating, q.w, 0.0);
            result[id.x * 2u] *= vec4f(vec3f(film.x), 1.0);
            result[id.x * 2u + 1u] = vec4f(markFinish.beads, markFinish.lift, markFinish.gloss, select(markFinish.water, film.y, q.w > 0.0));
          }
        }`
      const pipeline = await device.createComputePipelineAsync({ layout: 'auto', compute: { module: device.createShaderModule({ code }), entryPoint: 'main' } })
      const from = (data) => { const b = device.createBuffer({ size: data.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST }); device.queue.writeBuffer(b, 0, data); return b }
      const size32 = probes.length * 32
      const output = device.createBuffer({ size: size32, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC })
      const copy = device.createBuffer({ size: size32, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST })
      const bound = [output, from(new Float32Array(probes.flat())), from(grid(new Int32Array([0x4b52414d, 0, records.length, ...records.flat()]).buffer))]
      const command = device.createCommandEncoder(), pass = command.beginComputePass()
      pass.setPipeline(pipeline)
      pass.setBindGroup(0, device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries: [0, 1, 6].map((binding, i) => ({ binding, resource: { buffer: bound[i] } })) }))
      pass.dispatchWorkgroups(Math.ceil(probes.length / 64))
      pass.end()
      command.copyBufferToBuffer(output, 0, copy, 0, size32)
      device.queue.submit([command.finish()])
      await copy.mapAsync(GPUMapMode.READ)
      const out = new Float32Array(copy.getMappedRange().slice(0))
      copy.unmap()
      const read = (name) => { const i = names.get(name) * 8; const [r, gr, b, lens, beads, lift, gloss, water] = out.subarray(i, i + 8); return { rgb: [r, gr, b], lum: 0.2126 * r + 0.7152 * gr + 0.0722 * b, lens, beads, lift, gloss, water } }
      const bare = read('bare'), must = (ok, what) => { if (!ok) errors.push(what) }
      const isBare = (name) => { const r = read(name); return r.rgb.every((c) => Math.abs(c - 0.13) < 1e-5) && r.lens === 0 && r.beads === 0 }
      must(out.every(Number.isFinite), 'a probe is not a number')
      must(read('glancing crossing').beads > 0.01, 'wide footprint loses the crossing across a fine bin edge')
      must(isBare('bare') && bare.lift === 1 && bare.gloss === 0, 'unmarked road is changed')
      if (fast) {
        must(isBare('repair'), 'Min should skip procedural tar and repair shading')
        must(read('divider').beads > 0.9 && read('gap at joint').beads === 0, 'Min lost the beaded divider or filled its gap')
        must(read('stop').lum > 0.5 && isBare('gap') && !isBare('dash again'), 'Min lost a stop bar or crossing')
        must(read('rail').lum > 0.2 && read('rail').beads === 0, 'Min lost the steel rails')
        return { errors }
      }
      for (const name of Object.keys(sites)) {
        must(!isBare(name), `${name} draws nothing`)
        must(isBare(`${name} rails`), `${name} is drawn on concrete (railsOnly)`)
        must(read(name).lens === 0, `${name} claims a reflector's lens`)
        if (half[name]) {
          must(!isBare(`${name} in`), `${name} is narrower than its contract`)
          // (A repair's poured seam stands a little proud of its cut.)
          if (name !== 'repair') for (const edge of ['out', 'past', 'before']) must(isBare(`${name} ${edge}`), `${name} spills ${edge} its rectangle`)
        }
      }
      const stripe = read('rain boundary')
      must(stripe.beads > 0.9 && stripe.water < 0.03 && stripe.lum > 0.9 * read('boundary').lum,
        'white boundary retained the wet colour film of the green lane')
      must(read('rain inside cycle lane').water > 0.15, 'white boundary stripped the adjacent coating')
      const red = read('red'), green = read('green')
      must(red.rgb[0] > red.rgb[1] * 2 && red.rgb[0] < 0.3 && green.rgb[1] > green.rgb[0] * 1.8, `coatings lost their colours: ${red.rgb} / ${green.rgb}`)
      must(read('U-turn').beads === 0 && read('divider').beads > 0.9 && read('gap at joint').beads === 0,
        'yellow strokes curl into the central gap or break at their joint')
      must(read('renewed').beads < read('divider').beads && read('renewed').lum < read('divider').lum * 0.9,
        'fresh repair has pristine, uninterrupted old paint')
      for (const name of ['red', 'green']) {
        const wet = read('rain ' + name)
        must(wet.lum < 0.72 * read(name).lum && wet.water > 0.15, 'wet ' + name + ' coating keeps its dry diffuse brightness or lacks a reflected film')
      }
      for (const name of ['bare', 'stop']) must(read('rain ' + name).lum === read(name).lum,
        'pigment absorption spills onto ' + name)
      must(isBare('gap') && !isBare('dash again'), 'the crossing is not 15 cells in every 30')
      must(read('seam').lum < 0.05 && read('seam').gloss > 0.8 && read('repair').lum < 0.08, 'a repair is not dark inside a darker, glossier seam')
      must(read('drain').beads === 0 && read('manhole').beads === 0 && isBare('rim') && read('manhole').lum < 0.1, 'iron is bright, beaded or wider than its 70 cm')
      must(read('stop').beads > 0.95 && read('stop').lum > 0.4 && red.beads < 0.4 && red.beads > 0.02, 'beads: a stop bar returns most, a coating little')
      const [j0, j1] = [read('joint'), read('joint middle')].map((r) => r.rgb[0] - r.rgb[1])
      must(Math.abs(j0 - j1) < 0.15 * j1, `a joint shows: ${j0} against ${j1}`)
      for (const name of names.keys()) if (name.startsWith('deck ')) must(isBare(name), `${name} paints a deck over its street`)
      must(!isBare('under deck'), 'a street far under its deck lost its coating')
      for (let j = 0; j < 40; j++) {
        const a = read(`heap 0 ${j}`), b = read(`heap 2048 ${j}`)
        must(a.rgb.every((c, i) => Math.abs(c - b.rgb[i]) < 2e-3) && Math.abs(a.beads - b.beads) < 5e-3 && Math.abs(a.gloss - b.gloss) < 5e-3, `records in another order draw another road at ${j}: ${a.rgb} / ${b.rgb}`)
      }
      // Stencils as pictures: where the ink lies says which letter, which way round and which way up.
      const picture = (w, k = 0) => Array.from({ length: 24 }, (_, v) => Array.from({ length: 24 }, (_, h) => Math.min(Math.max((read(`${w} ${k} ${h} ${v}`).lum - 0.13) / 0.45, 0), 1)))
      const ink = (pic, h0, h1, v0, v1) => { let n = 0, all = 0; for (let v = v0; v < v1; v++) for (let h = h0; h < h1; h++) { n += pic[v][h]; all++ } return n / all }
      for (const w of Object.keys(W)) {
        const all = ink(picture(w), 0, 24, 0, 24), far = read(`${w} far`)
        must(all > 0.07 && all < 0.6, `${w} covers ${all.toFixed(2)} of its box`)
        must(isBare(`${w} past`) && isBare(`${w} beside`), `${w} runs outside its box`)
        must(far.lum > 0.135 && far.lum < 0.45, `${w} far off is ${far.lum}, not its share of the pixel`)
      }
      for (let j = 0; j < 24; j++) must(isBare(`unknown ${j}`), 'a stencil of no known code draws one')
      // From the seat a stencil keeps its ink, is never brighter than paint, and its upright strokes stay apart.
      for (const w of Object.keys(W)) {
        let seat = 0, above = 0
        for (let h = 0; h < 24; h++) {
          for (let v = -6; v < 30; v++) { const l = read(`${w} seat ${h} ${v}`).lum; seat += l - 0.13; must(l < 0.62, `${w} from the seat is brighter than paint`) }
          for (let v = 0; v < 24; v++) above += read(`${w} 0 ${h} ${v}`).lum - 0.13
        }
        must(Math.abs(seat / above - 1) < 0.12, `${w} from the seat keeps ${(seat / above).toFixed(2)} of its ink`)
      }
      const upright = (h) => { let n = 0; for (let v = 10; v < 18; v++) n += read(`bus seat ${h} ${v}`).lum / 8; return n }
      must(upright(9) > 2 * upright(11), `the U of BUS closes up from the seat: ${upright(9).toFixed(3)} against ${upright(11).toFixed(3)}`)
      const bus = picture('bus'), only = picture('only'), taxi = picture('taxi')
      must(ink(bus, 0, 2, 4, 20) > 0.6 && ink(bus, 22, 24, 13, 19) < 0.35 && ink(bus, 9, 14, 20, 24) < 0.6 * ink(bus, 9, 14, 0, 3), 'BUS is mirrored or upside down')
      must(ink(only, 12, 16, 0, 2) > 1.5 * ink(only, 12, 16, 22, 24) && ink(only, 18, 24, 22, 24) > ink(only, 18, 24, 0, 2), 'ONLY is mirrored or upside down')
      must(ink(taxi, 0, 5, 22, 24) > 1.8 * ink(taxi, 0, 5, 0, 2) && ink(taxi, 20, 22, 6, 18) > 0.3, 'TAXI is mirrored or upside down')
      const left = picture('left'), right = picture('right'), on = picture('straight')
      must(ink(left, 4, 9, 14, 22) > 0.3 && ink(left, 4, 9, 0, 10) < 0.02 && ink(left, 17, 24, 0, 24) < 0.02, 'the left arrow does not point left')
      must(ink(right, 15, 20, 14, 22) > 0.3 && ink(right, 15, 20, 0, 10) < 0.02 && ink(right, 0, 7, 0, 24) < 0.02, 'the right arrow does not point right')
      must(ink(on, 7, 17, 15, 17) > 1.5 * ink(on, 7, 17, 2, 12) && ink(on, 7, 17, 22, 24) < 0.25, 'the arrow on does not point on')
      const wheels = picture('bicycle')
      must(ink(wheels, 6, 18, 0, 8) > 1.3 * ink(wheels, 6, 18, 16, 24), 'the bicycle stands on its rider')
      for (const w of ['only', 'left', 'right']) for (let k = 1; k < 4; k++) {
        const a = picture(w), b = picture(w, k)
        let off = 0
        for (let v = 0; v < 24; v++) for (let h = 0; h < 24; h++) off = Math.max(off, Math.abs(a[v][h] - b[v][h]))
        must(off < 0.4, `${w} turned ${k * 90} degrees reads otherwise (${off.toFixed(2)})`)
      }
      const mean = (name, f) => Array.from({ length: 30 }, (_, j) => f(read(`${name} ${j}`))).reduce((a, b) => a + b) / 30
      for (const part of ['rut', 'other rut']) {
        must(mean(`worn ${part}`, (r) => r.lum) < 0.92 * mean('worn crown', (r) => r.lum), `a worn lane's ${part} does not show`)
        must(mean(`worn ${part}`, (r) => r.water) > 0.5 && mean(`worn ${part}`, (r) => r.gloss) > 0.25, `a worn lane's ${part} neither polishes nor holds water`)
      }
      const depth = (n) => 1 - mean(`${n} rut`, (r) => r.lum) / mean(`${n} crown`, (r) => r.lum)
      must(depth('sound') > 0.08, 'even new asphalt needs distinct wheel paths')
      // Preserve visible pigment variation through the scene's contrast compression.
      must(mean('transit track', r => r.lum) < 0.75 * mean('transit centre', r => r.lum), 'red coating needs two distinct wheel paths')
      must(mean('bike centre', r => r.lum) < 0.82 * mean('bike edge', r => r.lum), 'green lane wear does not follow the tyre')
      must(depth('worn') > 1.5 * depth('sound') && mean('sound crown', (r) => r.lum) < mean('worn crown', (r) => r.lum), 'condition does not age a lane')
      let damaged = 0, consecutive = 0, longest = 0
      for (let metre = 0; metre < 80; metre++) {
        let deep = 0
        for (let cm = 0; cm < 100; cm++) if (read('fatigue ' + (metre * 100 + cm)).lum < 0.087) deep++
        damaged += deep
        consecutive = deep > 3 ? consecutive + 1 : 0
        longest = Math.max(longest, consecutive)
      }
      must(damaged > 0 && longest < 5, `broken pavement should come in patches, saw ${damaged} dark cm, ${longest} consecutive broken metres`)
      // A line a tenth of a pixel wide still returns its own share of a headlight, no more; steel returns none.
      const line = read('line'), thin = read('line thin'), share = (thin.lum * thin.beads) / (line.lum * line.beads)
      must(line.beads > 0.95 && share > 0.1 && share < 0.16, `a thin line returns ${share.toFixed(3)} of a full one, not its eighth`)
      must(read('rail').lum > 0.2 && read('rail').beads === 0, 'rails return headlights like paint')
      const tread = Array.from({ length: probes.length - startInk }, (_, i) => Math.round(out[(startInk + i) * 8] * 255))
      return { errors, ink: tread }
    }

    const { device } = await openGpu()
    try {
      // Real ray/depth path over a 10% grade. Use a remote and shifted
      // camera, then take away one cell at a rounding boundary where a
      // simple "near grade" test would incorrectly pave the cut.
      // In play these live in separate shader modules. Keep both real
      // bindings here, including the visibility pass's independent index.
      const visibility = ROAD_SURFACE.replace(/\b(WalkFrame|acrossWalk|walkWord|walkPair|walkAt)\b/g, 'vis$1')
      const roadModule = device.createShaderModule({ code: VIS_PACK_WGSL + GTAO_WGSL + ASPHALT_LOOK_WGSL + ASPHALT_WET_WGSL + `
        const FAST_SHADE = false;
        const SHADE_CUT = 0u;
        var<private> tally: u32;
        struct Frame { eye: vec3f, sea: f32, fog: vec4f, fogTint: vec4f, pixel: f32, sun: vec3f }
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
      ` + roadCutWgsl(false) + visibility + MARKS + `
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
          // The walking course sits one cell above the road. It follows
          // the same grade, without sinking to the drainage profile.
          let walk = roadHit(vec3f(0.0, -1.0, 0.0), select(3.0, 4.0, cut), cell + vec3i(0, 1, 0), 3u, 0x0607u);
          let flags = packVis0W(6u, 0u, 3u, true, false, 0u);
          let normal = vec3f(0.0, 1.0, 0.0);
          // The joint at 45 falls on an apron wing. Check the next
          // full slab at 60 and the unscored concrete on the wing.
          let sampleXZ = array<vec2f, 8>(vec2f(32.3, 6.3), vec2f(55.0, 1.0), vec2f(55.0, 7.0), vec2f(71.0, 60.0),
            vec2f(60.0, 9.0), vec2f(60.4, 9.0), vec2f(55.0, -3.0), vec2f(55.0, 0.0))[lane];
          let walkEye = vec3f(sampleXZ.x, 6.0, sampleXZ.y + 5.0);
          let finishWalk = sidewalkLook(vec3f(0.18), walkEye, -normal, 4.0, normal, 1.0, false);
          let minWalk = sidewalkLook(vec3f(0.18), walkEye, -normal, 4.0, normal, 1.0, true);
          result[328u + lane] = vec4f(minWalk.colour, minWalk.face.y);
          result[296u + lane] = vec4f(finishWalk.colour, finishWalk.face.y);
          let wing = sidewalkLook(vec3f(0.18), vec3f(45.0 + 0.4 * f32(lane), 6.0, 14.0), -normal, 4.0, normal, 1.0, false);
          // A 10 cm lip casts 10 cm of shadow on a flat gutter at 45°.
          // Also check the flush toe and the side facing away from the sun.
          g.sun = normalize(vec3f(0.0, 1.0, select(1.0, -1.0, lane == 3u)));
          let gutter = vec3f(select(62.0, 32.0, lane == 2u), 6.0, select(4.5, 3.5, lane == 1u));
          let pan = walkGutter(gutter, -normal, 4.0, normal);
          result[344u + lane] = vec4f(wing.colour, pan.shadow.y);
          let depth = select(12.0, 62.0, lane >= 4u);
          let curb = sidewalkLook(vec3f(0.18), vec3f(55.0, 4.0, 1.8), vec3f(0.0, -0.6, 0.8),
            4.0, vec3f(0.0, 0.0, -1.0), -8.0 * (1.0 + depth) - depth / (64.0 * 0.6), false);
          result[320u + lane] = vec4f(curb.colour, curb.face.z);
          let minCurb = sidewalkLook(vec3f(0.18), vec3f(55.0, 4.0, 1.8), vec3f(0.0, -0.6, 0.8),
            4.0, vec3f(0.0, 0.0, -1.0), -8.0 * (1.0 + depth) - depth / (64.0 * 0.6), true);
          result[336u + lane] = vec4f(minCurb.colour, minCurb.face.z);
          result[304u + lane] = vec4f(walk.xy, surfaceNormal(packVis0W(0x0607u, 0u, 3u, true, false, 0u), walk.y).x, 0.0);
          // The film must still be there on a fine cap and across the
          // change of LOD, independent of the grade correction channel.
          let mat = packVis0W(select(0x0607u, 0x0647u, lane % 2u == 1u), lane / 2u, 3u, true, false, 0u);
          result[312u + lane] = vec4f(asphWetStreet(mat, 7u, 1.0, 0.0), asphWetAlbedo(mat, 1.0, 0.0),
            asphWetStreet(mat, 7u, 0.0, 0.0), asphWetStreet(0x0807u, 7u, 1.0, 0.0));
          let n = surfaceNormal(flags, h.y);
          let p = g.eye - vec3f(0.0, h.x, 0.0);
          let ray = roadRayPoint(p, flags, h.y, ROAD_UNIT);
          let sun = roadSunPoint(p, flags, h.y, n, ROAD_UNIT) + n * 0.6;
          let finish = roadFinish(vec2f(640.0), 20.0);
          result[272u + lane] = vec4f(sun.y - p.y, h.z, finish.xy);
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
          let visibility = f32(lane % 2u);
          let facing = select(0.1, 0.8, lane >= 4u);
          // An empty coarse GI probe by a kerb must not replace its
          // outdoor light. A wall at the same distance still uses GI.
          let ambient = mix(kerbVisibility(visibility, facing), 0.0, indirectWeight(85.0, true));
          result[280u + lane] = vec4f(sh.x / unit, sh.y, lens.a, ambient * indirectWeight(85.0, false));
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
      const field = new Float32Array(ROAD_BUFFER_WORDS)
      field[ROAD_WORDS] = FINISH_SIDE
      // Depth and retention under a recessed grate, signed in both channels.
      field.fill((-110 & 255) | ((-400 & 1023) << 8), ROAD_WORDS + 1)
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
      // A single bin, one curb along +x and a landing just inside it.
      const walk = new Float32Array([100000, -200000, 1, 80, 20, 22, 0, 5, 1, 0, 80, 0, 46, 32, 5, 1, 0, 0, 0, 0, 6, 13])
      const lines = device.createBuffer({ size: marks.byteLength + walk.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST })
      device.queue.writeBuffer(lines, 0, marks)
      device.queue.writeBuffer(lines, marks.byteLength, walk)
      const size = 352 * 16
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
      if (!hits.every(Number.isFinite)) errors.push('non-finite road depth, slope or finish sample')
      if (!(hits[4 * 324] < 0.6 * hits[4 * 320] && hits[4 * 320 + 3] < -0.9)) errors.push('curb loses contact shadow or exposes voxel normals')
      if (!(hits[4 * 340] < 0.6 * hits[4 * 336] && hits[4 * 336 + 3] < -0.9)) errors.push('Min loses curb contact shadow or exposes voxel normals')
      for (let i = 312; i < 320; i++) {
        const [film, diffuse, dry, other] = hits.subarray(4 * i, 4 * i + 4)
        if (!(film > 0.5 && film < 1 && film === hits[4 * 312] && diffuse < 0.6 && dry === 0 && other === 0))
          errors.push('soaked paving loses its film with distance or wets another material')
      }
      const minWalk = hits.subarray(328 * 4)
      if (!(minWalk[0] > 0.55 && minWalk[1] > 0.22 && minWalk[2] < 0.06)) errors.push('Min loses the amber landing')
      if (!(minWalk[4] > minWalk[5] * 4 && minWalk[8] < minWalk[9] * 1.4)) errors.push('Min loses red curb paint or spreads it onto the walking lane')
      const w = hits.subarray(296 * 4)
      if (!(w[0] > 0.55 && w[1] > 0.22 && w[2] < 0.06)) errors.push('missing amber landing')
      if (!(w[4] > w[5] * 4 && w[8] < w[9] * 1.4)) errors.push('curb paint absent or spread onto the walking lane')
      if (!(w[16] < w[20] * 0.75)) errors.push('slab joint vanished')
      if (!(hits[344 * 4] > hits[345 * 4] * 0.8)) errors.push('slab grid crosses the landing wing')
      if (![1, 0, 0, 0].every((v, i) => Math.abs(hits[4 * (344 + i) + 3] - v) < 0.001))
        errors.push('curb shadow lost its reach, crossed a landing or faced away from the sun')
      if (![12, 24].every(i => Math.abs(w[i] - 0.18) < 0.001)) errors.push('paving on the road or beyond the curb strip')
      if (!(w[4 * 15 + 1] < 0)) errors.push('sidewalk applied a new top over a cut')
      for (let i = 0; i < 7; i++) {
        const t = 5.75 - (8.75 + i * 0.25) * 0.1
        if (!(Math.abs(hits[4 * i] - t) < 0.001 && Math.abs(hits[4 * i + 2] + 0.1) < 0.001))
          errors.push(`wrong depth or slope at sample ${i}`)
        const pavement = 4 * (304 + i)
        // The filtered ramp is 75 mm below the unrounded ground.
        // The walking overshoot limiter recovers 5/6 mm of that drop.
        if (!(Math.abs(hits[pavement] - (t - 1 - 1 / 120)) < 0.001 && hits[pavement + 1] > 0 && hits[pavement + 2] < -0.09))
          errors.push('walk did not keep its rise and normal above the graded road')
        const k = 4 * (272 + i), bias = hits[k]
        if (Math.abs(hits[k + 1] + 0.24 / 1.36) > 0.001) errors.push('wrong runoff on a 10% slope')
        if (Math.abs(hits[k + 2] + 0.11) > 0.001 || Math.abs(hits[k + 3] + 0.4) > 0.001)
          errors.push('grate depth or drainage changed crossing the GPU boundary')
        // The lip now casts its own shadow above. The map tests other
        // blockers from the same clearance on both sides of a voxel edge.
        if (!(bias > t - 4 && Math.abs(bias - 1.025) < 0.001)) errors.push('sun receiver lost continuous clearance over the voxel top')
        if (!(hits[4 * i + 3] > 0)) errors.push(`rain or reflection starts inside the original road at sample ${i}`)
      }
      if (hits[28] !== 5 || hits[29] !== -1 || hits[31] !== 0) errors.push('a cut was resurfaced or painted')
      for (let i = 0; i < 8; i++) {
        const a = (280 + i) * 4, b = (288 + i) * 4
        if (Math.abs(hits[a + 3] - (i < 4 ? 0.5 : i % 2)) > 0.001)
          errors.push('alternating visibility in the gutter blacks out an edge-on kerb or changes a front-facing one')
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
      const street = await streetReadback(device)
      const minStreet = await streetReadback(device, true)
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
      return [...reports, { label: 'Min road paint and rails', ...minStreet }, { label: 'Road depth, slope, grain, reflectors and crater readback', errors }, { label: 'Street coatings, stencils, lane wear, repairs and iron readback', ...street }]
    } finally {
      device.destroy()
    }
  })

  const stencil = new URL('../../../engine/core/src/road-stencils.bin', import.meta.url)
  const { ink, errors: inkErrors } = results.find(r => r.ink)
  if (process.argv.includes('--bake-road-stencils') && !inkErrors.length && ink.length === 7 * 48 * 48)
    writeFileSync(stencil, Uint8Array.from(ink))
  const baked = readFileSync(stencil)
  check(baked.length === ink.length && ink.every((value, i) => Math.abs(baked[i] - value) <= 2),
    'tyres use the same ink as the shader (regenerate with --bake-road-stencils)')
  for (const { label, errors, validationError } of results) {
    const diagnostics = errors.length ? errors : validationError ? [validationError] : []
    check(diagnostics.length === 0, `${label} — ${errors.length} compilation errors${diagnostics.length ? `\n    ${diagnostics.join('\n    ')}` : ''}`)
  }

  // Load a fresh module graph for street & storefront shaders.
  await page.goto(harnessUrl)
  const street = await page.evaluate(async () => {
    const { openGpu } = await import('/probe/gpu.ts')
    const { createStorefrontSigns } = await import('/page/storefront-signs.ts')
    const { warmStreetTreePipelines } = await import('/page/street-tree-view.ts')
    const { warmFittingPipelines } = await import('/page/fittings-view.ts')
    const { createNeighborhood } = await import('/games/voxels-world/src/neighborhood.ts')
    const { createSkyShFallback, GLOBALS_BYTES, GLOBALS_LIGHT_SUN_F32, MAX_LEVELS, SHADOWS, SHADE_EXTRA_SKY_EXPOSURES_F32, VELOCITY_FORMAT } = await import('/page/march.ts')
    const { SunMaps, setSunSide } = await import('/page/sun.ts')
    const { LIGHTS_BYTES } = await import('/page/lights.ts')
    const { device } = await openGpu()
    try {
      device.pushErrorScope('validation')
      const uniform = size => device.createBuffer({ size, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
      const sky = device.createTexture({ size: [1, 1, 1], dimension: '3d', format: 'rgba16float', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST })
      // Neutral atmosphere transmits all channels and adds no scatter.
      device.queue.writeTexture({ texture: sky }, new Uint16Array([0, 0, 0, 0x3c00]), {}, [1, 1, 1])
      // Boot can choose the small map after the renderer modules are imported.
      setSunSide(512)
      const sun = new SunMaps(device, 1, [0, 0, -1])
      // A comparison texture with zero depth shadows both cascades.
      const casters = device.createTexture({ size: [16,16,2], format: 'depth32float',
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT })
      const dyn = { uniform: uniform(176), view: casters.createView({ dimension: '2d-array' }),
        sampler: device.createSampler({ compare: 'less-equal' }) }
      const march = { dynShadowSource: () => dyn, globals: uniform(GLOBALS_BYTES), shadeExtra: uniform(1024), skySh: createSkyShFallback(device), localLights: { buffer: uniform(LIGHTS_BYTES) }, aerialView: sky.createView(), direct: 0, fineScale: 1, sun }
      const signs = await createStorefrontSigns(device, 'rgba8unorm', { rows: 1, slotW: 32, slotH: 16, painter: {}, march })
      // Validate all four PBR street-tree render pipelines (opaque trunks/wells + alpha-clipped foliage, colour + TAA velocity) under Style C & SUN_SIDE=512 (#2647).
      await warmStreetTreePipelines(device, 'rgba8unorm')
      const streetTreesWarmed = true
      // Validate both architectural-fittings render pipelines (colour + TAA velocity) under Style C & SUN_SIDE=512 (#2647).
      await warmFittingPipelines(device, 'rgba8unorm')
      const fittingsWarmed = true
      const size = [1, 1]
      const target = format => device.createTexture({ size, format, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC })
      const colour = target('rgba8unorm'), velocity = target(VELOCITY_FORMAT), depth = target('depth32float')
      const copy = device.createBuffer({ size: 512, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST })
      // The second cell of a diagonal sash touches the previous one along
      // an edge. Two parallel sheets have an intervening cell of air.
      const { SASH_GAP_WGSL, glassClassWgsl } = await import('/page/march-trace.ts')
      const { DISPLAY_CUT_WGSL } = await import('/page/march-shade.ts')
      const gaps = await device.createComputePipelineAsync({ layout: 'auto', compute: {
        module: device.createShaderModule({ code: SASH_GAP_WGSL + glassClassWgsl(true) + DISPLAY_CUT_WGSL + `
          @group(0) @binding(0) var<storage,read_write> values: array<vec4f, 4>;
          @compute @workgroup_size(1) fn gaps() {
            let pane = (248u << 8u) | 11u;
            values[0] = vec4f(sashGap(pane,pane,vec3i(0,0,2)), sashGap(pane,pane,vec3i(-1,0,1)),
                          sashGap(pane,pane+256u,vec3i(1,0,1)), sashGap(pane,pane,vec3i(1,0,2)));
            let bottle = (109u << 8u) | 128u | 11u;
            let classified = vec4<bool>(windowGlass(bottle), windowGlass(bottle | (3u << 20u)),
                                        windowGlass(pane) && !displayPane(pane),
                                        windowGlass(pane | 128u) && displayPane(pane | 128u) && windowGlass(pane | 128u | 64u) && displayPane(pane | 128u | 64u));
            values[1] = select(vec4f(0), vec4f(1), classified);
            let res = vec2i(400,300);
            values[2] = select(vec4f(0), vec4f(1), vec4<bool>(onScreenPane(vec2i(-1,0), res),
              onScreenPane(vec2i(400,0), res), onScreenPane(vec2i(0,300), res), onScreenPane(res - vec2i(1), res)));
            values[3] = vec4f(cutGlint(vec3f(0),1).g, cutGlint(vec3f(0.1),1).g,
                              cutGlint(vec3f(0.2),1).g, cutGlint(vec3f(0.2),0).g);
          }` }), entryPoint: 'gaps',
      } })
      const gapBuffer = device.createBuffer({ size: 64, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC })
      const cmd = device.createCommandEncoder(), probe = cmd.beginComputePass()
      probe.setPipeline(gaps)
      probe.setBindGroup(0, device.createBindGroup({ layout: gaps.getBindGroupLayout(0), entries: [{ binding: 0, resource: { buffer: gapBuffer } }] }))
      probe.dispatchWorkgroups(1)
      probe.end()
      cmd.copyBufferToBuffer(gapBuffer, 0, copy, 0, 64)
      device.queue.submit([cmd.finish()])
      await copy.mapAsync(GPUMapMode.READ)
      const paneProbe = new Float32Array(copy.getMappedRange(), 0, 16)
      const paneGaps = [...paneProbe.slice(0, 4)], windowGlass = [...paneProbe.slice(4,8)]
      const viewport = [...paneProbe.slice(8,12)], glint = [...paneProbe.slice(12)]
      copy.unmap()
      const globals = new Float32Array(GLOBALS_BYTES / 4)
      globals[26] = 0.5
      globals.set([0.20,0.22,0.26,0.85], GLOBALS_LIGHT_SUN_F32 + 4)
      const eye = [664000.03, 0, 520000]
      // Aim above the bottles (local y = 23). Straddle the room corner by
      // a quarter cell to clear the vertex depth bias without crossing a shelf.
      async function sample(material, sunZ = -1, slope = 0, wall = 0, x = 0, day = 0.5, pane = 0, translate = false) {
        const k = 1 / Math.hypot(slope, 1)
        const view = { eye, forward: [k*slope, 0, k], right: [k, 0, -k*slope], up: [0, 1, 0], tanHalf: 0.5 }
        const finish = material === 26 ? [40, 0.4, 0.4, 0.4] : [40, 0, 36, pane]
        signs.sync([], { originX: 664000, originZ: 520000, data: new Float32Array([
          0.03 + x + 100*slope, material === 1 ? -9 : 0, 100, -material, 20, 0, 0, 1, 0, 18, 0, 0, 0, 0, -1, 830, ...finish,
        ]) })
        device.queue.writeBuffer(march.globals, 0, globals)
        // A lateral step of 100/256 at depth 100 is exactly 1/256 UV.
        const prevView = translate ? { ...view, eye: [eye[0] - 100 / 256, 0, eye[2]] } : view
        signs.prepare({ size }, view, [0, 0, sunZ], day, 0, null, { writeVelocity: true, ndcJitter: [0, 0], prevView, prevAspect: 1 })
        const encoder = device.createCommandEncoder()
        const pass = encoder.beginRenderPass({
          colorAttachments: [colour, velocity].map(t => ({ view: t.createView(), loadOp: 'clear', storeOp: 'store' })),
          depthStencilAttachment: { view: depth.createView(), depthClearValue: wall ? 1 / (wall * march.fineScale) : 0, depthLoadOp: 'clear', depthStoreOp: 'discard' },
        })
        signs.record(pass)
        pass.end()
        encoder.copyTextureToBuffer({ texture: colour }, { buffer: copy }, size)
        encoder.copyTextureToBuffer({ texture: velocity }, { buffer: copy, offset: 256 }, size)
        device.queue.submit([encoder.finish()])
        await copy.mapAsync(GPUMapMode.READ)
        const data = copy.getMappedRange()
        const pixel = { rgb: [...new Uint8Array(data, 0, 3)], motion: [...new Float16Array(data, 256, 2)] }
        copy.unmap()
        return pixel
      }
      const trim = await sample(15), back = await sample(15, 1), fascia = await sample(3)
      const sashes = []
      for (const translate of [false, true]) {
        for (const mat of [10, 11]) {
          const sash = (x, day = 0.5, pane = 0) => sample(mat, -1, 0, 0, x, day, pane, translate)
          sashes.push({ translate, glass: await sash(7), lit: await sash(7, 0, 250), rail: await sash(0), casing: await sash(19.5) })
        }
      }
      const movingTrim = await sample(15, -1, 0, 0, 0, 0.5, 0, true)
      const movingRoom = await sample(1, -1, 20.1 / 27.25, 0, 0, 0.5, 0, true)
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
      const extra = new Float32Array(256)
      extra[28] = extra[37] = extra[39] = extra[SHADE_EXTRA_SKY_EXPOSURES_F32 + 3] = 1
      device.queue.writeBuffer(march.shadeExtra, 0, extra)
      const beforeAerial = await sample(15)
      march.aerialView = red.createView()
      const aerial = await sample(15)
      march.fineScale = 2
      const aerial2 = await sample(15)
      march.fineScale = 4
      const aerial4 = await sample(15)
      march.fineScale = 1
      device.queue.writeBuffer(march.shadeExtra, 0, extra.fill(0))
      // Directional sky shading must reach trim and bay paint through
      // the same irradiance buffer and exposure used on the voxel wall.
      extra[28] = 1
      const diffuse = []
      march.skySh = uniform(144)
      device.queue.writeBuffer(march.skySh, 0, new Float32Array([9, 9, 9, 0]))
      for (const exposure of [0, 2]) {
        extra[SHADE_EXTRA_SKY_EXPOSURES_F32 + 2] = exposure
        device.queue.writeBuffer(march.shadeExtra, 0, extra)
        diffuse.push([await sample(15), await sample(26), await sample(9)])
      }
      device.queue.writeBuffer(march.shadeExtra, 0, extra.fill(0))
      march.direct = 1
      const ambientPaint = await sample(26)
      globals.set([0.8,0.74,0.64], GLOBALS_LIGHT_SUN_F32)
      const lit = await sample(15), sunPaint = await sample(26), sunNeon = await sample(9)
      globals.set([0.16,0.148,0.128], GLOBALS_LIGHT_SUN_F32)
      const cloudPaint = await sample(26), cloudNeon = await sample(9)
      globals.set([0.8,0.74,0.64], GLOBALS_LIGHT_SUN_F32)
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
      bits[35] = 0
      const noShadows = await sample(15)
      bits[19] = SHADOWS
      const traced = await sample(15)
      bits[35] = 1
      blocker(160)
      const clear = await sample(15), clearFascia = await sample(3), clearNeon = await sample(9)
      // The narrow dynamic projection contains only the unbiased receiver,
      // after adding the rebased world origin to the march coordinates.
      const params = new Float32Array(44)
      params.set([1,16,1/16,0, 0,1,0,0])
      for (const slot of [12,28]) params.set([72.5,130.5,111,4, 0,0,1,1, 0,1,0,0.005, 1,0,0,100], slot)
      device.queue.writeBuffer(dyn.uniform, 0, params)
      extra.set(anchor, 40)
      extra[30] = 1
      device.queue.writeBuffer(march.shadeExtra, 0, extra)
      const moving = await sample(15), movingFascia = await sample(3)
      device.queue.writeBuffer(march.shadeExtra, 0, extra.fill(0))
      const staticOnly = await sample(15)
      // At fine=1 the receiver is now at z=211 in march cells.
      march.fineScale = 2
      const fineShade = await sample(15)
      march.fineScale = 1
      globals.fill(0)
      globals[26] = 0.5
      globals.set([0.20,0.22,0.26,0.85], GLOBALS_LIGHT_SUN_F32 + 4)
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
      let signX, cameraX, signInstance
      const separation = x => {
        retained.prepareSigns({ size }, { eye: [x,0,520000], forward: [0,0,1], right: [1,0,0], up: [0,1,0], tanHalf: 0.5 }, [0,0,-1], 1, 0)
        return signX - cameraX
      }
      // Draw the retained fascia from 4 m in front of it and count the pixels it covers (#1656).
      const onScreen = async () => {
        const [lx, ly, lz] = signInstance, n = [signInstance[12], signInstance[13], signInstance[14]]
        const at = [664000 + lx + n[0] * 40, ly + n[1] * 40, 520000 + lz + n[2] * 40]
        const side = [64, 64], tex = f => device.createTexture({ size: side, format: f, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC })
        const col = tex('rgba8unorm'), dep = tex('depth32float')
        if (!retained.prepareSigns({ size: side }, { eye: at, forward: [-n[0], -n[1], -n[2]], right: [1,0,0], up: [0,1,0], tanHalf: 0.5 }, [0,0,-1], 1, 0)) return 0
        const enc = device.createCommandEncoder()
        const pass = enc.beginRenderPass({ colorAttachments: [{ view: col.createView(), loadOp: 'clear', storeOp: 'store' }],
          depthStencilAttachment: { view: dep.createView(), depthClearValue: 0, depthLoadOp: 'clear', depthStoreOp: 'discard' } })
        retained.recordSigns(pass)
        pass.end()
        const out = device.createBuffer({ size: 64 * 64 * 4, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST })
        enc.copyTextureToBuffer({ texture: col }, { buffer: out, bytesPerRow: 256 }, side)
        device.queue.submit([enc.finish()])
        await out.mapAsync(GPUMapMode.READ)
        const px = new Uint8Array(out.getMappedRange())
        let covered = 0
        for (let i = 0; i < px.length; i += 4) if (px[i] + px[i + 1] + px[i + 2] > 0) covered++
        out.destroy(); col.destroy(); dep.destroy()
        return covered
      }
      let fallbackMotion, fallbackOffset, phoneSigns, signReady = false, signPixels = []
      try {
        painter.paint = async ({ w, h }) => {
          const canvas = new OffscreenCanvas(w, h), pen = canvas.getContext('2d')
          pen.fillStyle = '#fff'
          pen.fillRect(0, 0, w, h)
          return canvas.transferToImageBitmap()
        }
        device.queue.writeBuffer = function (buffer, offset, data, ...args) {
          if (buffer.usage & GPUBufferUsage.VERTEX) { signX = data[0]; signInstance = [...data.slice(0, 20)] }
          if (buffer.usage & GPUBufferUsage.UNIFORM) cameraX = data[0]
          write.call(this, buffer, offset, data, ...args)
        }
        // The neighbourhood defers its first sync by a frame when building a shop takes 2 ms or more (#1599), and the
        // sign's picture comes back from the painter a task later: frame until the fascia is drawn, as the page does.
        for (let i = 0; i < 20 && !signReady; i++) {
          retained.frame({ eye })
          await new Promise(r => setTimeout(r, 0))
          // Each frame prepares, as the page does: a painted picture is laid out at the next prepare.
          const prepared = retained.prepareSigns({ size }, { eye, forward: [0,0,1], right: [1,0,0], up: [0,1,0], tanHalf: 0.5 }, [0,0,-1], 1, 0)
          signReady = prepared && retained.built && retained.stats.activeSigns === 1
        }
        // Let the new picture's 0.25 s dissolve finish; the fallback must not start it again.
        await new Promise(r => setTimeout(r, 300))
        signPixels.push(await onScreen())
        // Only the floats the fallback itself uploads count: a stale value from before it reads as NaN.
        signX = undefined
        world.coreReverted = true
        retained.frame({ eye })
        signPixels.push(await onScreen())
        fallbackOffset = separation(664000.03)
        fallbackMotion = fallbackOffset - separation(664000.04)
        world.coreReverted = false
        retained.frame({ eye })
        signPixels.push(await onScreen())
        const { setBudgetTier } = await import('/page/bay.ts')
        setBudgetTier('phone')
        const row = Array.from({ length: 36 }, (_, i) => ({ ...shop, n: 'Shop ' + i, x: shop.x + 3 * i }))
        const phone = await createNeighborhood({ device, format: 'rgba8unorm', world, shocks: [], hour: () => 12,
          land: { memory: land.memory, ground_at: () => 1, top_at: () => 7, world_kind: () => 9 },
          loadPayload: async () => ({ shops: row, plazas: [] }) })
        for (let i = 0; i < 12; i++) {
          phone.frame({ eye: [eye[0],0,eye[2] + 90 * (i % 2)] })
          await Promise.resolve()
        }
        phoneSigns = phone.visibleSigns().map(s => s.title)
      } finally {
        device.queue.writeBuffer = write
        painter.paint = paint
      }
      return { streetTreesWarmed, fittingsWarmed, sashes, movingTrim, movingRoom, beforeAerial, diffuse, paneGaps, windowGlass, viewport, glint, phoneSigns, traced, noShadows, ambientPaint, sunPaint, cloudPaint, sunNeon, cloudNeon, trim, back, room, side, occlusion, aerial, aerial2, aerial4, lit, fog, redInFog, before, swapped, reads,
        moving, movingFascia, staticOnly, shade, fineShade, fascia, shadedFascia, clearFascia, clear, disabled, missing, neon, clearNeon,
        fitted, reverted, waiting, restored, signReady, signPixels, fallbackMotion, fallbackOffset, error: (await device.popErrorScope())?.message }
    } finally {
      device.destroy()
    }
  })
  const { trim, back, room, side, lit, fog } = street
  check(!street.error, street.error ?? 'Style C storefront colour and velocity passes validate')
  check(street.streetTreesWarmed === true, 'Style C PBR street-tree opaque and foliage colour/velocity pipelines validate at SUN_SIDE=512')
  check(street.fittingsWarmed === true, 'Style C architectural fittings colour and velocity pipelines validate at SUN_SIDE=512')
  check(street.before === 1 && street.swapped === 2, 'A core replacement at equal revision refreshes stationary trim once')
  check(street.fitted && !street.reverted && !street.waiting && street.restored && street.reads === 3, 'Worker fallback removes fitted trim until matching sectors are visible')
  check(street.signReady, 'The retained fascia is synced, painted and prepared before the fallback is measured')
  check(Number.isFinite(street.fallbackOffset) && Number.isFinite(street.fallbackMotion) &&
    Math.abs(street.fallbackOffset - 9.97) < 1e-6 && Math.abs(street.fallbackMotion - 0.01) < 1e-6,
    `A retained sign sits 9.97 cells away and moves by 0.01 cells during fallback (got ${street.fallbackOffset}, ${street.fallbackMotion})`)
  check(street.signPixels.length === 3 && street.signPixels.every(n => n > 100 && n === street.signPixels[0]),
    `The fascia covers the same pixels before, during and after the fallback (got ${street.signPixels.join(', ')})`)
  // Allow one half-float step at 1/256 for the rasterized sash depth.
  const follows = ({ motion: [x, y] }, translate) => y === 0 && (translate ? Math.abs(x - 1 / 256) <= 2 ** -18 : x === 0)
  const rejects = p => p.motion.every(v => v === 2)
  check(follows(trim, false) && follows(room, false), 'Stationary trim and the display both keep history')
  check(follows(street.movingTrim, true) && rejects(street.movingRoom), 'In translation the display rejects history and trim follows its wall')
  check(street.sashes.every(({ translate, glass, lit, rail, casing }) =>
    (translate ? rejects(glass) : follows(glass, false)) &&
    [lit, rail, casing].every(p => p.rgb.some(v => v > 0) && follows(p, translate))),
    'Reflective sash glass rejects translation only, while fixed frames, rails and fully lit rooms keep pane motion')
  check(room.rgb.some(v => v > 0) && side.rgb.some(v => v > 0), 'Both sides of the display corner have visible colour')
  check(trim.rgb.every((v, i) => v > 0 && v === back.rgb[i] && v < lit.rgb[i]), 'Trim loses directional light at zero direct sun')
  const same = (a,b) => a.rgb.every((v,i) => Math.abs(v - b.rgb[i]) <= 1)
  check(street.viewport.join() === '0,0,0,1', 'Cut edges exclude neighbours outside the active image after a resize')
  const [darkCut, dimCut, brightCut, matteCut] = street.glint
  check(darkCut === 0 && dimCut > 0 && brightCut === dimCut * 2 && matteCut === 0, 'Cut facets follow pane lighting and emit no light of their own')
  check(street.windowGlass.join() === '0,0,1,1', 'Stock ignores window glow and only polished unlit panes get the display treatment')
  check(street.paneGaps.every((v,i) => i === 1 ? v === 1.5 : v < 0.011), 'Only diagonal steps of one sash bridge the air gap between hits')
  check(street.phoneSigns.length === 32 && street.phoneSigns.at(-1) === 'Shop 31', 'Phone fascias only use the first 32 signs in priority order')
  check(street.traced.rgb.every(v => v === 0) && same(street.noShadows, lit), 'Traced shadows expose the voxel wall while disabled shadows keep fitted panels')
  const [dim, bright] = street.diffuse
  check([0,1].every(m => bright[m].rgb.every((v,i) => v > dim[m].rgb[i])) && same(dim[2], bright[2]),
    'Sky exposure changes painted trim and bays together while the neon stays lit')
  const directPaint = pixel => pixel.rgb.map((v,i) => v - street.ambientPaint.rgb[i])
  const sunny = directPaint(street.sunPaint)
  check(sunny[0] > sunny[1] && sunny[1] > sunny[2] && sunny[2] > 10 &&
    directPaint(street.cloudPaint).every((v,i) => Math.abs(v - sunny[i] * 0.2) <= 1.5) && same(street.sunNeon,street.cloudNeon),
    'Paint takes the colour of the sun and one fifth of its light under cloud, neon stays lit')
  check(street.occlusion.every(([near, far]) => near.rgb.every(c => c === 0) && same(far, trim)),
    'A 9 m wall hides a 10 m rail while an 11 m wall leaves it visible at all three scales')
  check(same(street.shade, trim) && same(street.fineShade, trim), 'A building shades fitted trim in world and fine cells')
  check(same(street.fascia, street.shadedFascia) && !same(street.fascia, street.clearFascia), 'A shaded shop fascia keeps only its ambient light')
  check(street.missing.rgb.every(v => v === 0), 'Missing sun tiles expose the marched wall')
  check([street.disabled, street.clear, street.staticOnly].every(p => same(p, lit)), 'Disabled shadows and unobstructed static tiles leave the facade lit')
  check(same(street.moving, street.shade) && same(street.movingFascia, street.shadedFascia), 'Dynamic casters shade trim and fascia at the physical receiver')
  check(same(street.neon, street.clearNeon), 'World shadows leave neon emission intact')
  check(room.rgb.every((v, i) => Math.abs(v - side.rgb[i]) <= 8), 'Display pattern continues around the back corner')
  // (A town's haze is greyer than the volume it is read from (`townAir`, #2591): a pure red one lifts green and blue too, alike and by less.)
  const hazed = street.aerial.rgb.map((v, i) => v - street.beforeAerial.rgb[i])
  check(hazed[0] > 20 && hazed[0] > 1.5 * hazed[1] && Math.abs(hazed[1] - hazed[2]) <= 2, `Trim picks up the replacement aerial volume (${hazed})`)
  check(fog.rgb.join() === '0,255,0', 'Ground fog covers fitted trim')
  check(street.aerial4.rgb[0] > street.aerial2.rgb[0] && street.aerial2.rgb[0] > street.aerial.rgb[0], 'Aerial perspective uses march distance in fine modes')
  check(street.redInFog.every((r,i) => Math.abs(r - trim.rgb[0] * Math.exp(-0.2 * (1 << i))) < 2), 'Fog attenuation uses march distance in all three modes')
} catch (error) {
  check(false, error.stack ?? String(error))
}

await finish('wgsl-dawn-check')
