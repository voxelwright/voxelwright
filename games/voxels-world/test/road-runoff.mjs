// #1563. Exercise the actual survey, tree, sun map, parked canopy,
// compute dispatch and shader readback at a distant SF anchor.
import { roadWgsl } from '../../../engine/shader/road/build.mjs'
import { ASPHALT_MATERIAL } from '../../../engine/page/asphalt-material.ts'
import { wetAlbedo, wetRoughness } from '../../../engine/page/material/wetness.ts'
import { start } from '../../../engine/test/kit.mjs'

const { url, page: open, check, failures, finish } = await start()
try {
  check(ASPHALT_MATERIAL.trim() === roadWgsl.trim(), 'published asphalt matches the linked .vxshader')
  const page = await open({ size: [640, 360] })
  await page.route('**/probe-runoff', route => route.fulfill({ contentType: 'text/html', body: '<!doctype html>' }))
  await page.goto(url + '/probe-runoff')
  const r = await page.evaluate(async () => {
    const { createLocalLights } = await import('/games/voxels-world/places/sf/main/local-lights.ts')
    const pose = { x: 0, y: 8, z: 0 }
    const lights = createLocalLights({
      core: { world_kind: (x, y) => x < 10 && y === 138 ? 7 : 0 },
      getPlayHooks: () => null, pose,
    })
    const openSides = lights.roomedBy(1, 0) === 0 && lights.rainSheltered()
    pose.x = 3
    lights.roomedBy(1, 0)
    const clear = !lights.rainSheltered()
    const { openGpu } = await import('/probe/gpu.ts')
    const { GLOBALS, GLOBALS_BYTES, GLOBALS_LIGHT_SUN_F32: light, MAX_LEVELS, NOISE, SUNLIT } = await import('/page/march.ts')
    const { ROAD_BASIS, ROAD_SIDE, ROAD_WORDS } = await import('/page/road-surface.ts')
    const { SKY_COLUMN, RAIN_PUDDLE_WGSL, VIS_PACK_WGSL, treeCommonWgsl } = await import('/page/march-trace.ts')
    const { createRoadRunoff, FLOW_STEP } = await import('/page/road-runoff.ts')
    const { asphaltLookWgsl, ASPHALT_WET_WGSL, ASPHALT_FINISH } = await import('/page/asphalt-look.ts')
    const { MARKS } = await import('/page/marks.ts')
    const { device, faults, canTime } = await openGpu()
    const { STORAGE, UNIFORM, COPY_DST, COPY_SRC, MAP_READ } = GPUBufferUsage
    const buffer = (size, usage) => device.createBuffer({ size, usage })
    const upload = (view, usage = STORAGE) => {
      const b = buffer(view.byteLength, usage | COPY_DST)
      device.queue.writeBuffer(b, 0, view)
      return b
    }
    const X = 516096, Z = 663552
    const fields = new Float32Array(GLOBALS_BYTES / 4)
    const bits = new Uint32Array(fields.buffer)
    fields.set([256, 80, 256])
    bits[15] = 1
    fields[24] = 1 / 32
    fields[26] = 1 // by day; the night is drawn once, below
    fields[17] = fields[28] = fields[34] = fields[39] = 1
    fields.set([512,256,512], 40)
    bits.set([X,0,Z], 48)
    bits.fill(0xffffffff, 36 + MAX_LEVELS * 20 + 4, 36 + MAX_LEVELS * 20 + 12)
    fields[light + 3] = fields[light + 28] = fields[light + 29] = 1
    fields[light + 43] = X
    fields[light + 47] = Z
    const globals = upload(fields, UNIFORM)
    // Uniform asphalt sectors, with a roof over x < 128 at y=128.
    const top = new Uint32Array(332)
    for (let z = 0; z < 8; z++) for (let x = 0; x < 8; x++) {
      const k = x + z * 8
      top[k] = 0x80000006
      if (x < 2) top[128 + k] = 0x80000007
      top[264 + k] = x < 2 ? 192 : 64
    }
    top.fill(0xffffffff, 256, 264)
    const world = { options: { grid: [8,4,8] }, stride: top.length, topBuffer: upload(top), poolBuffer: buffer(16, STORAGE) }
    const survey = new Float32Array(ROAD_WORDS).fill(64)
    survey.set([X - 380, Z - 380])
    survey[ROAD_WORDS - 1] = 0 // a single road grade
    // A crown two metres wide. Runoff should leave it for the flat beside it.
    for (let j = 0; j < ROAD_SIDE; j++) survey[2 + ROAD_SIDE ** 2 + j * ROAD_SIDE + 60] = 65
    const sun = device.createTexture({ size: [512,512,1], format: 'r32float', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST })
    const shadow = new Float32Array(512 * 512).fill(200, 512 * 256)
    device.queue.writeTexture({ texture: sun }, shadow, { bytesPerRow: 2048 }, [512,512])
    const flow = await createRoadRunoff(device, world, globals, upload(survey), sun.createView({ dimension: '2d-array' }),
      GLOBALS + treeCommonWgsl(world) + SKY_COLUMN + SUNLIT + ROAD_BASIS)
    flow.parked = new Map([[1, { lifecycle: { kind: 'parked' }, x: X + 300, z: Z + 250, y: 64, heading: 0.5, model: { long: 44, wide: 18 } }]])
    const code = GLOBALS + treeCommonWgsl(world) + VIS_PACK_WGSL + NOISE + ASPHALT_WET_WGSL + RAIN_PUDDLE_WGSL +
      FLOW_STEP + asphaltLookWgsl(true) + MARKS + ASPHALT_FINISH + `
      @group(0) @binding(2) var<storage,read> top: array<u32>;
      @group(0) @binding(3) var<storage,read> pool: array<u32>;
      struct Extra { skyReflect: vec4f, patWet: vec4f, patPuddle: vec4f, patRipple: vec4f }
      var<private> shadeExtra: Extra;
      const FAST_SHADE = false;
      const SHADE_CUT = 0u;
      var<private> tally: u32;
      struct MarkLooks { palette: array<vec4f,64> }
      var<private> looks: MarkLooks;
      @group(0) @binding(0) var<uniform> g: Globals;
      @group(0) @binding(1) var<storage,read_write> dst: array<vec4f>;
      @compute @workgroup_size(8,8)
      fn inspectRoad(@builtin(global_invocation_id) id: vec3u) {
        let k = id.x + 64u * id.y;
        let p = vec3f(100.0 + 5.0 * f32(id.x),64.0,100.0 + 5.0 * f32(id.y));
        let fr = (vec2f(id.xy) + 0.5) / 64.0;
        let at = vec2i(516096,663552);
        let stone = asphStone(at & vec2i(2047), fr);
        dst[k] = vec4f(roadWaterAt(p), stone.z * stone.w, markWear(at, fr, 0.02));
        let test = asphalt_eval(AsphaltIn(vec3f(1),0.85,1.0,select(0.0,0.01,id.x>0),1.0,0.5,0.0,0.0,0.0,0.0,vec3f(1),0.0),AsphaltParams());
        let side = vec3f(0.0);
        let stream = vec3f(0.8,0.25,0);
        dst[4096u+k] = vec4f(test.albedo.x, test.roughness,
          flowStep(side,stream,side,side,side,0.0,0.0), flowStep(side,side,stream,side,side,0.0,0.0));
        if (k == 0u) {
          let pavement = surfaceWater(vec3f(180,65,200),0u,0x0607u,true);
          let roof = surfaceWater(vec3f(120,65,200),0u,6u,true);
          dst[8196] = vec4f(pavement,roof);
        }
        if (k < 4u) {
          let up = vec3f(0,1,0);
          let q = vec3f(fr.x,0.0,fr.y);
          var hit = Hit(1.0,6u,up,0u,g.level[0].cells,false,0.0);
          let cut = k >= 2u;
          if (cut) { hit.out = -1.0; }
          if (k == 0u) { markProtected = 0.0; }
          if (k == 1u) { markFinish = MarkFinish(1.0,1.0,0.41,1.0,0.0,0.0); }
          let full = finishRoad(vec3f(0.135),0.9,up,q,-up,hit,-4.0,vec2f(0),1.0);
          shadeExtra.skyReflect.w = -1.0;
          let low = finishRoad(vec3f(0.135),0.9,up,q,-up,hit,-4.0,vec2f(0),1.0);
          let wet = finishRoad(vec3f(0.135),0.9,up,q,-up,hit,-4.0,vec2f(1,0),1.0);
          let err = length(full.albedo-low.albedo) + length(full.n-low.n) + abs(full.rough-low.rough);
          // Wet relief also flattens the grain. Compare absorption against
          // the same relief before the film, so the paint test isolates colour.
          let relief = asphaltLook(hit.cell, q, up, 32.0, 1.0, vec3f(0.135), 0.9);
          dst[8192u+k] = vec4f(err,low.rough,wet.rough,wet.albedo.x/select(relief.albedo.x,low.albedo.x,cut));
          if (k == 0u) {
            dst[8197] = vec4f(relief.albedo.x, relief.rough,
              asphWetStreet(6u,6u,1.0,g.day), asphWetStreet(0x0607u,7u,1.0,g.day));
          }
          if (k == 2u) { dst[8198] = vec4f(low.albedo,low.rough); }
          if (k == 3u) { dst[8195] = vec4f(vec3f(roadCorner(vec3i(-1,-4,-5),4)), low.albedo.x); }
        }
      }`
    const pipe = await device.createComputePipelineAsync({ layout: 'auto', compute: { module: device.createShaderModule({ code }), entryPoint: 'inspectRoad' } })
    const bytes = 8199 * 16 + 16
    const result = buffer(bytes, STORAGE | COPY_SRC), read = buffer(bytes, MAP_READ | COPY_DST)
    const bind = device.createBindGroup({ layout: pipe.getBindGroupLayout(0), entries: [
      { binding: 0, resource: { buffer: globals } }, { binding: 1, resource: { buffer: result } },
      { binding: 2, resource: { buffer: world.topBuffer } }, { binding: 3, resource: { buffer: world.poolBuffer } },
      { binding: 10, resource: { buffer: flow.map } },
    ] })
    const queries = canTime && device.createQuerySet({ type: 'timestamp', count: 2 })
    const times = [], resolve = buffer(16, GPUBufferUsage.QUERY_RESOLVE | COPY_SRC)
    const eye = [X + 256, 80, Z + 256]
    let time = 0
    async function draw(rain, enabled = true) {
      const enc = device.createCommandEncoder()
      fields[light + 28] = rain
      device.queue.writeBuffer(globals, 0, fields)
      const wet = flow.advance(enc, eye, time += 0.11, rain, enabled, queries && enabled ? { querySet: queries, beginningOfPassWriteIndex: 0, endOfPassWriteIndex: 1 } : undefined)
      const pass = enc.beginComputePass()
      pass.setPipeline(pipe)
      pass.setBindGroup(0, bind)
      pass.dispatchWorkgroups(8,8)
      pass.end()
      enc.copyBufferToBuffer(result,0,read,0,bytes)
      if (queries && enabled) {
        enc.resolveQuerySet(queries,0,2,resolve,0)
        enc.copyBufferToBuffer(resolve,0,read,bytes - 16,16)
      }
      device.queue.submit([enc.finish()])
      await read.mapAsync(GPUMapMode.READ)
      const raw = read.getMappedRange()
      const values = new Float32Array(raw.slice(0,bytes - 16))
      if (queries && enabled) {
        const [a,b] = new BigUint64Array(raw, bytes - 16)
        times.push(Number(b-a)/1e6)
      }
      read.unmap()
      return { values, wet, at: (x,z) => values[((x - 100) / 5 + 64 * (z - 100) / 5) * 4] }
    }
    await draw(1)
    const stationary = await draw(1)
    await draw(0, false)
    const first = await draw(1)
    eye[0] += 10
    const moved = await draw(1)
    // Compare a moving window to a second identical simulation without scrolling.
    // The crown is actively shedding water, so losing its history cannot pass.
    let seam = 0
    for (let x = 180; x < 255; x += 5) seam = Math.max(seam, Math.abs(stationary.at(x,200) - moved.at(x,200)))
    let high = 0, low = 0, peaks = 0, base = 0
    for (let i = 0; i < 4096 * 4; i += 4) {
      const h = first.values[i+2], paint = first.values[i+3]
      if (h > 0.8) { high += paint; peaks++ }
      if (h < 0.15) { low += paint; base++ }
    }
    fields[26] = 0
    const night = await draw(1)
    fields[26] = 1
    for (let i = 0; i < 8; i++) await draw(1)
    const dry = await draw(0)
    const later = await draw(0)
    const off = await draw(0, false)
    flow.destroy()
    return {
      skins: Array.from(first.values.slice(8192*4,8196*4)),
      relief: Array.from(first.values.slice(8197*4,8199*4)),
      nightMirror: Array.from(night.values.slice(8197*4+2,8198*4)),
      nightSkins: [0, 1, 2].map((k) => night.values[(8192 + k) * 4 + 3] / first.values[(8192 + k) * 4 + 3]),
      pavement: dry.values[8196*4], underRoof: first.values[8196*4+2],
      faults, peaks, openSides, clear, high: high / peaks, low: low / base, parity: Array.from(first.values.slice(16384,16392)),
      finite: [first,moved,dry,later].every(f => f.values.every(Number.isFinite)),
      open: first.at(180,200), shelter: moved.at(120,200), car: moved.at(300,250),
      seam, changed: moved.at(220,200) !== first.at(220,200), crown: dry.at(220,200), bottom: dry.at(235,200),
      sun: later.at(180,200), shade: later.at(180,300), off: off.wet,
      ms: times.sort((a,b)=>a-b)[times.length >> 1],
    }
  })
  console.log(r)
  check(!r.faults.length && r.finite, 'no GPU faults or nonfinite results')
  check(r.high < r.low - 0.35 && r.peaks > 20, 'paint breaks first at resolved stone peaks')
  const [base, rough, downhill, uphill, paint, paintRough] = r.parity
  // The porosity model absorbs a different fraction of dark binder and pale
  // stone. Compare the actual input of each pass to the CPU wetness model.
  const soaked = (v, rut = 0) => wetAlbedo([v,v,v], 0.70, 1, rut, 1)[0]
  const polish = v => wetRoughness(v, 1, 1, 0, 0)
  check(Math.abs(base-soaked(1,0.5))<1e-6 && Math.abs(rough-polish(0.85))<1e-6 && paint===1 && Math.abs(paintRough-0.85)<1e-6,
    'wet binder and protected paint match the analytic shader response')
  const [dryErr, dryRough, wetRough, absorption, paintErr, gloss, wetGloss, value, cutErr, gravel, wetGravel, cutRatio, ...corner] = r.skins
  const [binder, binderRough, roadDay, walkDay, stone] = r.relief
  check(dryErr + paintErr + cutErr < 1e-6 && dryRough < 0.9 && Math.abs(wetRough-polish(binderRough))<1e-5 &&
    absorption < 0.7 && Math.abs(absorption-soaked(binder)/binder)<1e-5,
    'Low preserves dry grain, normal and polish and wets bare asphalt')
  check(Math.abs(gloss-0.41)<1e-5 && gloss === wetGloss && Math.abs(value-1)<1e-5, 'Low protects beaded paint colour and gloss')
  // Darkness changes the reflection in the finish pass. The skin itself
  // must not absorb the same water a second time when the sun sets.
  check(r.nightSkins.every(v => Math.abs(v-1)<1e-3) && roadDay===0 && walkDay===0 &&
    r.nightMirror[0]===1 && Math.abs(r.nightMirror[1]-0.82)<1e-5,
    'night brings out the wet mirror on the road and a smaller one on the sidewalk without darkening the skin twice')
  check(Math.abs(gravel-0.94)<1e-5 && Math.abs(wetGravel-polish(gravel))<1e-5 && Math.abs(cutRatio-soaked(stone)/stone)<1e-5,
    'crater gravel absorbs water exactly once despite skipping marks')
  check(corner[0] === -1 && corner[1] === -1 && corner[2] === -2, 'negative fine cells floor across the origin')
  check(r.pavement === 1 && r.underRoof === 0, 'exposed sidewalk retains its film after rain while covered asphalt stays dry')
  check(r.open > 0.6 && r.shelter === 0 && r.car === 0, 'dry underneath the overpass and parked car')
  check(r.openSides && r.clear, 'overpass suppresses foreground streaks until the viewer leaves cover')
  check(r.seam === 0 && r.changed, 'flowing surface stays continuous across window shift')
  check(downhill > 0.18 && uphill === 0 && r.crown < r.bottom, 'water moves downhill from the surveyed crown')
  check(r.sun < r.shade && r.shade < r.open, 'sun speeds drying')
  check(r.off === 0, 'Low drops residual water')
  if (r.ms !== undefined) check(r.ms > 0 && r.ms <= 0.45, 'active runoff dispatch fits inside the road budget')
} catch (err) {
  console.error(err)
  failures.push(String(err))
} finally { await finish('road-runoff') }
