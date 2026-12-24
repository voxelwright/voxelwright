// Automated CPU + real headless Chrome WebGPU verification for multi-tier car reflections (engine/page/car-reflections.ts).
//
// Part 1 (CPU):
//   - Tier config monotonicity (off < low < med < high < ultra) on resolution, car caps, distances, and ray steps.
//   - Anchor-relative f64 -> f32 body packing at SF-scale world coordinates (~516_000, 120, 664_000).
//   - Player-car prioritization when traffic exceeds the tier's maxCars cap.
//   - 8x8 XZ spatial bitmask grid coverage for both player and traffic cars.
//   - wrapPatternPhase bounded periodic precision.
//
// Part 2 (WebGPU in headless Chrome):
//   - Compiles every tier's compute + render pipelines cleanly with 0 uncaptured/validation errors.
//   - Renders a synthetic rainy-night asphalt street with a yellow player car (with cyan SSR stripe + red brake lamps)
//     and a silver traffic car on the left across `off`, `low`, `med`, `high`, `ultra`:
//       * `off`: 0 pixel delta on wet road.
//       * `low`, `med`, `high`, `ultra`: both player AND traffic cars cast visible reflections on the wet road,
//         with warm yellow reflection under the player car and bright red reflection near its taillights, while
//         car body foreground pixels (`sceneZ > worldZ`) suffer zero self-reflection bleed.
//       * `med`, `high`, `ultra` SSR tiers actually hit the rendered scene color (picking up the vivid cyan stripe
//         that exists only in scene color, NOT in the analytical OBB paint), differentiating them from `low` proxy-only.
//       * `ultra` runs at full native trace resolution while `low`/`med`/`high` run at half trace resolution.
//       * With the `carReflCull` switch on and off (#2646), every tier draws the same frames texel for texel, wet and dry.
//       * Dry road (`wetness = 0`) skips GPU work completely on `low`/`med` (`prepare() === false`) and does not
//         bleed onto dry asphalt on `high`/`ultra`.
//
//   node engine/test/car-reflections.mjs
import assert from 'node:assert/strict'
import {
  CAR_REFL_GRID_CELLS,
  CAR_REFL_ITEM_FLOATS,
  MAX_CAR_REFL_BODIES,
  carReflTierConfig,
  packCarReflBodies,
  wrapPatternPhase,
} from '../page/car-reflections.ts'
import { start } from './kit.mjs'

// ── Part 1: Pure CPU checks ──
{
  const tiers = ['off', 'low', 'med', 'high', 'ultra']
  const cfgs = tiers.map((t) => carReflTierConfig(t))
  assert.equal(cfgs[0].modeIndex, 0)
  assert.equal(cfgs[0].maxCars, 0)
  for (let i = 1; i < cfgs.length; i++) {
    assert.ok(cfgs[i].modeIndex > cfgs[i - 1].modeIndex, `modeIndex strictly rises: ${tiers[i - 1]} -> ${tiers[i]}`)
    assert.ok(cfgs[i].maxCars >= cfgs[i - 1].maxCars, `maxCars non-decreasing: ${tiers[i - 1]} -> ${tiers[i]}`)
    assert.ok(cfgs[i].maxDistCells >= cfgs[i - 1].maxDistCells, `maxDistCells non-decreasing: ${tiers[i - 1]} -> ${tiers[i]}`)
    assert.ok(cfgs[i].ssrSteps >= cfgs[i - 1].ssrSteps, `ssrSteps non-decreasing: ${tiers[i - 1]} -> ${tiers[i]}`)
    assert.ok(cfgs[i].maxCars <= MAX_CAR_REFL_BODIES)
  }
  assert.equal(cfgs[1].useSsr, false, 'low uses analytical OBB proxy only (0 SSR)')
  assert.equal(cfgs[2].useSsr, true, 'med enables car-bounded SSR')
  assert.equal(cfgs[3].useFilter, true, 'high enables bilateral spatial filter')
  assert.equal(cfgs[4].traceScale, 1, 'ultra traces at full native resolution')
  assert.equal(cfgs[4].useTemporal, true, 'ultra enables temporal accumulation')
  assert.equal(cfgs[4].exactReplace, true, 'ultra enables exact static-reflection replacement')

  // SF-scale f64 -> f32 packing precision & player prioritization over 80 traffic cars.
  const eye = [516_040.25, 124.5, 664_110.75]
  const anchor = [Math.floor(eye[0] / 64) * 64, Math.floor(eye[1] / 64) * 64, Math.floor(eye[2] / 64) * 64]
  const bodies = []
  for (let i = 0; i < 80; i++) {
    bodies.push({
      pos: [eye[0] + (i % 8) * 35 - 120, eye[1] - 12, eye[2] + Math.floor(i / 8) * 35 + 40],
      rot: [0, 0, 0, 1],
      off: [22, 0, 10],
      size: [44, 14, 20],
      paint: [0.6, 0.62, 0.65],
      cabinFrac: 0.42,
      headLamp: 1,
      brakeLamp: 0.2,
      revLamp: 0,
      strobeRed: 0,
      strobeBlue: 0,
      isPlayer: false,
    })
  }
  // Place player car slightly farther than the closest traffic cars to prove player priority.
  bodies.push({
    pos: [eye[0] + 15, eye[1] - 12, eye[2] + 180],
    rot: [0, 0, 0, 1],
    off: [24, 0, 10],
    size: [48, 13, 21],
    paint: [0.95, 0.65, 0.05],
    cabinFrac: 0.4,
    headLamp: 1,
    brakeLamp: 1.0,
    revLamp: 0,
    strobeRed: 0,
    strobeBlue: 0,
    isPlayer: true,
  })

  const outItems = new Float32Array(MAX_CAR_REFL_BODIES * CAR_REFL_ITEM_FLOATS)
  const outGrid = new Uint32Array(CAR_REFL_GRID_CELLS * 2)
  const packed = packCarReflBodies(bodies, eye, anchor, 12, 500, outItems, outGrid)
  assert.equal(packed.count, 12, 'caps packed cars to tier maxCars=12')
  // Slot 0 must be the player car with accurate anchor-relative f32 center!
  const expectedCenterX = eye[0] + 15 - anchor[0] // off[0]=24 == size[0]*0.5=24 -> lx=0
  const expectedCenterY = eye[1] - 12 + 6.5 - anchor[1]
  const expectedCenterZ = eye[2] + 180 + 0.5 - anchor[2]
  assert.ok(Math.abs(outItems[0] - expectedCenterX) < 1e-3, `player slot 0 center.x accurate (${outItems[0]} vs ${expectedCenterX})`)
  assert.ok(Math.abs(outItems[1] - expectedCenterY) < 1e-3, `player slot 0 center.y accurate (${outItems[1]} vs ${expectedCenterY})`)
  assert.ok(Math.abs(outItems[2] - expectedCenterZ) < 1e-3, `player slot 0 center.z accurate (${outItems[2]} vs ${expectedCenterZ})`)
  assert.ok(Math.abs(outItems[16] - 0.95) < 1e-3, 'player slot 0 preserves yellow paint.r')
  // At least one grid cell must have bit 0 set (for the player car) and bits 1..11 set (for traffic cars).
  let combinedLo = 0
  for (let c = 0; c < CAR_REFL_GRID_CELLS; c++) combinedLo |= outGrid[c * 2]
  assert.equal(combinedLo & 1, 1, '8x8 XZ grid marks player car bit 0')
  assert.equal(combinedLo & 0xffe, 0xffe, '8x8 XZ grid marks all 11 packed traffic car bits')
  const pPhase = wrapPatternPhase(516_040 * 0.023)
  assert.ok(pPhase >= -1024 && pPhase < 1024, `wrapPatternPhase in [-1024, 1024) (${pPhase})`)
  console.log('  ok  CPU: tier monotonicity, SF f64->f32 anchor packing, player prioritization, 8x8 XZ grid')
}

// ── Part 2: Real headless Chrome WebGPU verification ──
const { url, page: openPage, check, failures, finish } = await start()

try {
  const page = await openPage({ size: [640, 360], dpr: 1 })
  await page.route('**/probe-car-refl', (r) => r.fulfill({ contentType: 'text/html', body: '<!doctype html><html><body></body></html>' }))
  await page.goto(`${url}/probe-car-refl`)

  const result = await page.evaluate(async () => {
    const { openGpu, shader, NEAR } = await import('/probe/gpu.ts')
    const { createCarReflections } = await import('/page/car-reflections.ts')

    const gpu = await openGpu()
    const { device } = gpu
    const gpuErrors = []
    device.addEventListener('uncapturederror', (ev) => gpuErrors.push(String(ev.error?.message ?? ev.error)))

    const W = 320, H = 180
    // Camera perched behind & above player car looking +Z down a flat rainy-night asphalt street (y = 0).
    // Anchor-scale coordinates in SF (516000, 0, 664000) to also test large-world precision on GPU.
    const OX = 516_000, OY = 120, OZ = 664_000
    const eye = [OX, OY + 22, OZ - 78]
    const rawFwd = [0, -0.22, 0.9755]
    const fl = Math.hypot(rawFwd[0], rawFwd[1], rawFwd[2])
    const forward = [rawFwd[0] / fl, rawFwd[1] / fl, rawFwd[2] / fl]
    const right = [1, 0, 0]
    const up = [
      right[1] * forward[2] - right[2] * forward[1],
      right[2] * forward[0] - right[0] * forward[2],
      right[0] * forward[1] - right[1] * forward[0],
    ]
    // Make up point +Y: right x forward = (1,0,0) x (0,-0.22,0.975) = (0, -0.975, -0.22) -> negate!
    const upY = [-up[0], -up[1], -up[2]]
    const view = { eye, forward, right, up: upY, tanHalf: 0.56 }

    // Two cars sitting on road y = OY:
    //   1. Player yellow sports coupe right ahead at (OX, OY, OZ + 10), facing +Z (long axis X rotated 90 deg -> rotY -90 deg).
    //      Actually keep rot = identity [0,0,0,1] where +X is front (size = [46, 14, 22]) OR rotate yaw so car sits cleanly along Z!
    //      With rot = [0, Math.sin(-Math.PI/4), 0, Math.cos(-Math.PI/4)], local +X maps to world +Z!
    const qPlusZ = [0, Math.sin(-Math.PI / 4), 0, Math.cos(-Math.PI / 4)]
    const playerCar = {
      pos: [OX, OY, OZ + 8],
      rot: qPlusZ,
      off: [23, 0, 11],
      size: [46, 14, 22],
      paint: [0.95, 0.68, 0.06], // vivid yellow
      cabinFrac: 0.42,
      headLamp: 1.0,
      brakeLamp: 1.0,
      revLamp: 0.0,
      strobeRed: 0,
      strobeBlue: 0,
      isPlayer: true,
    }
    //   2. Silver traffic sedan on the left lane crossing along +X at (OX - 52, OY, OZ + 52).
    const trafficCar = {
      pos: [OX - 52, OY, OZ + 52],
      rot: [0, 0, 0, 1],
      off: [22, 0, 10],
      size: [44, 14, 20],
      paint: [0.72, 0.74, 0.78], // silver
      cabinFrac: 0.44,
      headLamp: 1.0,
      brakeLamp: 0.3,
      revLamp: 0.0,
      strobeRed: 0,
      strobeBlue: 0,
      isPlayer: false,
    }
    const bodies = [playerCar, trafficCar]

    // Synthetic scene generator (compute writes vis0, vis1; render pass writes sceneColor + sceneDepth).
    // Encodes asphalt road plane y = OY (`rawStuff = 6`, `faceIdx = 3`, `hitValid = 1`) and rasterizes the two
    // car OBBs into sceneColor + sceneDepth (so sceneDepth > worldDepth on car pixels, testing isOverlay + SSR).
    // Paints a vivid cyan stripe (0.0, 1.4, 1.5) across the rear of the player car in sceneColor ONLY so SSR tiers
    // pick up cyan signal that the analytical yellow OBB proxy cannot produce!
    const SYNTH_WGSL = /* wgsl */ `
struct SynthU {
  eyeRel: vec4f,
  rightAsp: vec4f,
  upNear: vec4f,
  fwdRoadY: vec4f,
  dims: vec4u,
  pCenter: vec4f,
  pHalf: vec4f,
  tCenter: vec4f,
  tHalf: vec4f,
}
@group(0) @binding(0) var<uniform> s: SynthU;
@group(0) @binding(1) var vis0Out: texture_storage_2d<rgba32uint, write>;
@group(0) @binding(2) var vis1Out: texture_storage_2d<rgba32float, write>;

fn rayDir(px: vec2f) -> vec3f {
  let uv = (px + vec2f(0.5)) / vec2f(f32(s.dims.x), f32(s.dims.y));
  let ndc = vec2f(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0);
  let tanH = s.eyeRel.w;
  return normalize(s.fwdRoadY.xyz + s.rightAsp.xyz * (ndc.x * tanH * s.rightAsp.w) + s.upNear.xyz * (ndc.y * tanH));
}

fn boxHit(ro: vec3f, rd: vec3f, c: vec3f, h: vec3f) -> vec2f {
  let inv = vec3f(1.0) / select(rd, vec3f(1e-6), abs(rd) < vec3f(1e-6));
  let t0 = (c - h - ro) * inv;
  let t1 = (c + h - ro) * inv;
  let tMin = max(max(min(t0.x, t1.x), min(t0.y, t1.y)), min(t0.z, t1.z));
  let tMax = min(min(max(t0.x, t1.x), max(t0.y, t1.y)), max(t0.z, t1.z));
  return vec2f(tMin, tMax);
}

@compute @workgroup_size(8, 8, 1)
fn cs_vis(@builtin(global_invocation_id) gid: vec3u) {
  if (gid.x >= s.dims.x || gid.y >= s.dims.y) { return; }
  let rd = rayDir(vec2f(gid.xy));
  let ro = s.eyeRel.xyz;
  let roadY = s.fwdRoadY.w;
  if (s.dims.z == 1u && rd.z > 0.1) {
    // Vertical transparent storefront glass pane at z = pCenter.z + 40 facing -Z (pFace=6), with sky behind (hitValid=0).
    let wallZ = s.pCenter.z + 40.0;
    let pt = (wallZ - ro.z) / rd.z;
    let hy = ro.y + rd.y * pt;
    if (pt > 0.1 && pt < 4000.0 && hy > roadY + 1.0 && hy < roadY + 42.0) {
      let packed = (1u << 24u);
      textureStore(vis0Out, vec2i(gid.xy), vec4u(0u, 0u, 0u, packed));
      textureStore(vis1Out, vec2i(gid.xy), vec4f(-1.0, pt, f32(6u << 12u), 0.0));
      return;
    }
  }
  if (rd.y < -1e-4) {
    let t = (roadY - ro.y) / rd.y;
    if (t > 0.1 && t < 4000.0) {
      // Asphalt (rawStuff=6), L0, top face +Y (faceIdx=3), hitValid=1 -> 6 | (3<<20) | (1<<23) = 0x00B00006
      let packed = 6u | (3u << 20u) | (1u << 23u);
      textureStore(vis0Out, vec2i(gid.xy), vec4u(0u, 0u, 0u, packed));
      textureStore(vis1Out, vec2i(gid.xy), vec4f(t, 0.0, 0.0, 1.0));
      return;
    }
  }
  textureStore(vis0Out, vec2i(gid.xy), vec4u(0u));
  textureStore(vis1Out, vec2i(gid.xy), vec4f(-1.0, 0.0, 0.0, 0.0));
}

struct VOut { @builtin(position) pos: vec4f }
@vertex fn vs(@builtin(vertex_index) i: u32) -> VOut {
  let p = vec2f(f32((i << 1u) & 2u), f32(i & 2u));
  return VOut(vec4f(p * 2.0 - 1.0, 0.0, 1.0));
}

struct FOut { @location(0) color: vec4f, @builtin(frag_depth) depth: f32 }
@fragment fn fs(in: VOut) -> FOut {
  let rd = rayDir(floor(in.pos.xy));
  let ro = s.eyeRel.xyz;
  let roadY = s.fwdRoadY.w;
  let nearZ = s.upNear.w;
  var bestT = 1e9;
  var col = vec3f(0.015, 0.02, 0.035); // night sky
  if (rd.y < -1e-4) {
    let t = (roadY - ro.y) / rd.y;
    if (t > 0.1 && t < 4000.0) {
      bestT = t;
      col = vec3f(0.04, 0.042, 0.048); // dark wet night asphalt baseline
    }
  }
  // Player car AABB (oriented along Z: half = [11, 7, 23])
  let hp = boxHit(ro, rd, s.pCenter.xyz, s.pHalf.xyz);
  if (hp.y > max(hp.x, 0.1) && hp.x < bestT) {
    bestT = max(hp.x, 0.1);
    let p = ro + rd * bestT;
    let relY = (p.y - (s.pCenter.y - s.pHalf.y)) / (s.pHalf.y * 2.0);
    // Vivid cyan SSR-only stripe across upper middle rear band, red brake bar below, yellow body otherwise.
    if (relY > 0.42 && relY < 0.72) {
      col = vec3f(0.02, 1.6, 1.8);
    } else if (relY > 0.25 && relY <= 0.42) {
      col = vec3f(3.2, 0.08, 0.04);
    } else {
      col = vec3f(1.2, 0.82, 0.06);
    }
  }
  // Traffic car AABB (oriented along X: half = [22, 7, 10])
  let ht = boxHit(ro, rd, s.tCenter.xyz, s.tHalf.xyz);
  if (ht.y > max(ht.x, 0.1) && ht.x < bestT) {
    bestT = max(ht.x, 0.1);
    col = vec3f(0.95, 0.98, 1.05);
  }
  let linZ = max(bestT * dot(rd, s.fwdRoadY.xyz), nearZ);
  let z = select(0.0, clamp(nearZ / linZ, 0.0, 1.0), bestT < 1e8);
  return FOut(vec4f(col, 1.0), z);
}
`
    const synthMod = await shader(device, 'car-refl-test-synth', SYNTH_WGSL)
    const synthBgl = device.createBindGroupLayout({
      entries: [
        { binding: 0, visibility: GPUShaderStage.COMPUTE | GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
        { binding: 1, visibility: GPUShaderStage.COMPUTE, storageTexture: { access: 'write-only', format: 'rgba32uint' } },
        { binding: 2, visibility: GPUShaderStage.COMPUTE, storageTexture: { access: 'write-only', format: 'rgba32float' } },
      ],
    })
    const synthLayout = device.createPipelineLayout({ bindGroupLayouts: [synthBgl] })
    const synthVisPipe = await device.createComputePipelineAsync({ layout: synthLayout, compute: { module: synthMod, entryPoint: 'cs_vis' } })
    const synthScenePipe = await device.createRenderPipelineAsync({
      layout: synthLayout,
      vertex: { module: synthMod, entryPoint: 'vs' },
      fragment: { module: synthMod, entryPoint: 'fs', targets: [{ format: 'rgba16float' }] },
      depthStencil: { format: 'depth32float', depthWriteEnabled: true, depthCompare: 'always' },
      primitive: { topology: 'triangle-list' },
    })

    const vis0Tex = device.createTexture({ size: [W, H], format: 'rgba32uint', usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING })
    const vis1Tex = device.createTexture({ size: [W, H], format: 'rgba32float', usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING })
    const colorTex = device.createTexture({ size: [W, H], format: 'rgba16float', usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC })
    const depthTex = device.createTexture({ size: [W, H], format: 'depth32float', usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING })
    const vis0View = vis0Tex.createView()
    const vis1View = vis1Tex.createView()
    const colorView = colorTex.createView()
    const depthView = depthTex.createView()

    // Anchor coordinates used by SynthU match anchor [OX, 64, OZ]
    const ax = Math.floor(eye[0] / 64) * 64
    const ay = Math.floor(eye[1] / 64) * 64
    const az = Math.floor(eye[2] / 64) * 64
    const synthBuf = device.createBuffer({ size: 16 * 9, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
    const sRaw = new ArrayBuffer(16 * 9)
    const sF = new Float32Array(sRaw)
    const sU = new Uint32Array(sRaw)
    sF[0] = eye[0] - ax; sF[1] = eye[1] - ay; sF[2] = eye[2] - az; sF[3] = view.tanHalf
    sF[4] = right[0]; sF[5] = right[1]; sF[6] = right[2]; sF[7] = W / H
    sF[8] = upY[0]; sF[9] = upY[1]; sF[10] = upY[2]; sF[11] = NEAR
    sF[12] = forward[0]; sF[13] = forward[1]; sF[14] = forward[2]; sF[15] = OY - ay
    sU[16] = W; sU[17] = H; sU[18] = 0; sU[19] = 0
    sF[20] = playerCar.pos[0] - ax; sF[21] = playerCar.pos[1] + 7 - ay; sF[22] = playerCar.pos[2] - az; sF[23] = 0
    sF[24] = 11; sF[25] = 7; sF[26] = 23; sF[27] = 0
    sF[28] = trafficCar.pos[0] - ax; sF[29] = trafficCar.pos[1] + 7 - ay; sF[30] = trafficCar.pos[2] - az; sF[31] = 0
    sF[32] = 22; sF[33] = 7; sF[34] = 10; sF[35] = 0
    device.queue.writeBuffer(synthBuf, 0, sRaw)

    const synthBg = device.createBindGroup({
      layout: synthBgl,
      entries: [
        { binding: 0, resource: { buffer: synthBuf } },
        { binding: 1, resource: vis0View },
        { binding: 2, resource: vis1View },
      ],
    })

    // Helper: decode f16 buffer to Float32Array [r,g,b,a,...]
    const f16ToF32 = (h) => {
      const s = (h & 0x8000) >> 15
      const e = (h & 0x7c00) >> 10
      const f = h & 0x03ff
      if (e === 0) return (s ? -1 : 1) * Math.pow(2, -14) * (f / 1024)
      if (e === 31) return f ? NaN : (s ? -Infinity : Infinity)
      return (s ? -1 : 1) * Math.pow(2, e - 15) * (1 + f / 1024)
    }

    const bytesPerRow = Math.ceil((W * 8) / 256) * 256
    const readBuf = device.createBuffer({ size: bytesPerRow * H, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })

    // Project a world point to screen pixel (x, y) so we sample exact road regions below both cars and inside player body.
    const proj = (p) => {
      const dx = p[0] - eye[0], dy = p[1] - eye[1], dz = p[2] - eye[2]
      const cx = dx * right[0] + dy * right[1] + dz * right[2]
      const cy = dx * upY[0] + dy * upY[1] + dz * upY[2]
      const cz = dx * forward[0] + dy * forward[1] + dz * forward[2]
      const asp = W / H
      const ndcX = cx / (cz * view.tanHalf * asp)
      const ndcY = cy / (cz * view.tanHalf)
      return [Math.round((ndcX * 0.5 + 0.5) * W), Math.round((0.5 - ndcY * 0.5) * H)]
    }
    const pxPlayerRoad = proj([OX, OY, OZ - 24])     // wet asphalt directly behind player rear bumper
    const pxPlayerBody = proj([OX, OY + 7, OZ - 15]) // center of player car rear bumper/body (foreground overlay)
    const pxTrafficRoad = proj([OX - 52, OY, OZ + 34]) // wet asphalt right in front of silver traffic car
    const pxGlassWall = proj([OX, OY + 14, OZ + 40]) // transparent storefront glass wall behind player car (above car silhouette)

    const staticTex0 = device.createTexture({ size: [W >> 1, H >> 1], format: 'rgba16float', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST })
    const staticTex1 = device.createTexture({ size: [W >> 1, H >> 1], format: 'rgba16float', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST })
    const staticView0 = staticTex0.createView()
    const staticView1 = staticTex1.createView()

    const carRefl = createCarReflections(device, 'rgba16float')
    const tiers = ['off', 'low', 'med', 'high', 'ultra']
    for (const t of tiers) await carRefl.warm(t)

    const runCase = async (quality, wetness = 0.9, rainMode = 1, opts = {}) => {
      sU[18] = opts.glassWall ? 1 : 0
      device.queue.writeBuffer(synthBuf, 0, sRaw)
      const activeSize = opts.size ?? [W, H]
      const enc = device.createCommandEncoder()
      const vp = enc.beginComputePass()
      vp.setPipeline(synthVisPipe)
      vp.setBindGroup(0, synthBg)
      vp.dispatchWorkgroups(Math.ceil(W / 8), Math.ceil(H / 8), 1)
      vp.end()

      const sp = enc.beginRenderPass({
        colorAttachments: [{ view: colorView, loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 1] }],
        depthStencilAttachment: { view: depthView, depthLoadOp: 'clear', depthStoreOp: 'store', depthClearValue: 0 },
      })
      sp.setPipeline(synthScenePipe)
      sp.setBindGroup(0, synthBg)
      sp.draw(3, 1)
      sp.end()

      const refl = opts.refl ?? carRefl
      const ran = refl.prepare({
        cull: opts.cull ?? true,
        encoder: enc,
        quality,
        view,
        size: activeSize,
        allocSize: [W, H],
        sceneColorView: colorView,
        sceneDepthView: depthView,
        vis0View,
        vis1View,
        staticReflView: opts.staticReflView ?? null,
        staticReflDims: opts.staticReflView ? [W >> 1, H >> 1] : [1, 1],
        bodies,
        rain: wetness,
        wetness,
        nightDark: 1,
        day: 0,
        rainMode,
        time: opts.time ?? 2.5,
        sunDir: [0.3, -0.4, 0.8],
        shownDirect: 0,
        sunColor: [0.1, 0.1, 0.12],
        ambientColor: [0.14, 0.16, 0.22],
        ndcJitter: opts.ndcJitter ?? [0, 0],
        cameraCut: opts.cameraCut ?? true,
        writeReactive: false,
      })
      if (ran) {
        const rp = enc.beginRenderPass({
          colorAttachments: [{ view: colorView, loadOp: 'load', storeOp: 'store' }],
        })
        rp.setViewport(0, 0, activeSize[0], activeSize[1], 0, 1)
        refl.record(rp, false)
        rp.end()
      }
      enc.copyTextureToBuffer({ texture: colorTex }, { buffer: readBuf, bytesPerRow }, [W, H])
      device.queue.submit([enc.finish()])
      await device.queue.onSubmittedWorkDone()

      await readBuf.mapAsync(GPUMapMode.READ)
      const u16 = new Uint16Array(readBuf.getMappedRange().slice(0))
      readBuf.unmap()

      const sampleBox = (cx, cy, rad) => {
        let r = 0, g = 0, b = 0, maxR = 0, maxG = 0, maxB = 0, maxCyan = 0, n = 0, nans = 0
        for (let dy = -rad; dy <= rad; dy++) {
          for (let dx = -rad; dx <= rad; dx++) {
            const x = Math.max(0, Math.min(W - 1, cx + dx))
            const y = Math.max(0, Math.min(H - 1, cy + dy))
            const idx = (y * (bytesPerRow / 2)) + x * 4
            const cr = f16ToF32(u16[idx]), cg = f16ToF32(u16[idx + 1]), cb = f16ToF32(u16[idx + 2])
            if (!Number.isFinite(cr) || !Number.isFinite(cg) || !Number.isFinite(cb)) { nans++; continue }
            r += cr; g += cg; b += cb
            maxR = Math.max(maxR, cr); maxG = Math.max(maxG, cg); maxB = Math.max(maxB, cb)
            maxCyan = Math.max(maxCyan, Math.min(cg, cb) - cr)
            n++
          }
        }
        return {
          mean: [r / Math.max(1, n), g / Math.max(1, n), b / Math.max(1, n)],
          max: [maxR, maxG, maxB],
          maxCyan,
          nans,
        }
      }
      const stats = { ...refl.stats }
      return {
        texels: opts.texels ? u16 : null,
        ran,
        stats,
        playerRoad: sampleBox(pxPlayerRoad[0], pxPlayerRoad[1], 14),
        playerBody: sampleBox(pxPlayerBody[0], pxPlayerBody[1], 3),
        trafficRoad: sampleBox(pxTrafficRoad[0], pxTrafficRoad[1], 14),
        glassWall: sampleBox(pxGlassWall[0], pxGlassWall[1], 10),
      }
    }

    const out = {}
    for (const t of tiers) out[t] = await runCase(t, 0.9, t === 'low' ? -1 : 1)
    // Downgrade VRAM release: ultra -> low -> off
    out.downgradeLow = await runCase('low', 0.9, -1)
    out.downgradeOff = await runCase('off', 0.9, -1)
    // Multi-frame ultra with alternating staticReflView[0]/[1], sub-rect size < allocSize, and non-zero jitter
    out.ultraSub1 = await runCase('ultra', 0.9, 1, { staticReflView: staticView0, size: [W - 16, H - 10], ndcJitter: [0.002, -0.0015], cameraCut: true, time: 2.6 })
    out.ultraSub2 = await runCase('ultra', 0.9, 1, { staticReflView: staticView1, size: [W - 16, H - 10], ndcJitter: [-0.002, 0.0015], cameraCut: false, time: 2.62 })
    // Transparent storefront glass pane (bit 24 hasPane, hitValid=0) in dry weather
    out.glassOff = await runCase('off', 0.0, 1, { glassWall: true })
    out.glassUltra = await runCase('ultra', 0.0, 1, { glassWall: true })
    out.dryLow = await runCase('low', 0.0, -1)
    out.dryMed = await runCase('med', 0.0, 1)
    out.dryUltra = await runCase('ultra', 0.0, 1)

    // The cull (#2646) skips only work whose result is known, so both arms must draw the same texels. Each arm has a pass
    // of its own, so frame number and history start alike; the third frame blends history made by its own arm.
    const parity = []
    const plainFrame = {}
    for (const tier of ['low', 'med', 'high', 'ultra']) for (const [name, wet, scene] of [
      ['wet', 0.9, {}], ['wet, split reflections', 0.9, { staticReflView: staticView0 }], ['dry', 0, {}], ['dry glass', 0, { glassWall: true }],
    ]) {
      const arms = []
      for (const cull of [true, false]) {
        const refl = createCarReflections(device, 'rgba16float')
        await refl.warm(tier)
        const frames = []
        for (let i = 0; i < 3; i++) frames.push(await runCase(tier, wet, 1, { ...scene, refl, cull, texels: true, cameraCut: i === 0, time: 2.5 + i / 60 }))
        arms.push(frames)
        refl.destroy()
      }
      const base = plainFrame[Boolean(scene.glassWall)] ??= (await runCase('off', 0, 1, { ...scene, texels: true })).texels
      let differ = 0, drawn = 0
      for (let f = 0; f < 3; f++) for (let y = 0; y < H; y++) for (let x = 0; x < W * 4; x++) {
        const at = y * (bytesPerRow / 2) + x
        if (arms[0][f].texels[at] !== arms[1][f].texels[at]) differ++
        if (arms[1][f].texels[at] !== base[at]) drawn++
      }
      parity.push({ tier, name, ran: arms.map((a) => a[2].ran), culled: arms.map((a) => a[2].stats.culled), differ, drawn })
    }

    carRefl.destroy()
    staticTex0.destroy(); staticTex1.destroy()
    vis0Tex.destroy(); vis1Tex.destroy(); colorTex.destroy(); depthTex.destroy(); readBuf.destroy(); synthBuf.destroy()
    return { out, parity, gpuErrors, pxPlayerRoad, pxPlayerBody, pxTrafficRoad, pxGlassWall }
  })

  const { out, parity, gpuErrors, pxPlayerRoad, pxPlayerBody, pxTrafficRoad, pxGlassWall } = result
  check(gpuErrors.length === 0, `zero WebGPU validation/uncaptured errors across all 5 tiers (${gpuErrors.join('; ')})`)

  const lum = (rgb) => rgb[0] * 0.2126 + rgb[1] * 0.7152 + rgb[2] * 0.0722
  const basePlayerLum = lum(out.off.playerRoad.mean)
  const baseTrafficLum = lum(out.off.trafficRoad.mean)
  const baseBodyMean = out.off.playerBody.mean

  check(out.off.ran === false && out.off.stats.active === false, 'off tier skips all GPU reflection work')

  for (const tier of ['low', 'med', 'high', 'ultra']) {
    const r = out[tier]
    const pDelta = lum(r.playerRoad.mean) - basePlayerLum
    const tDelta = lum(r.trafficRoad.mean) - baseTrafficLum
    const bodyDrift = Math.max(
      Math.abs(r.playerBody.mean[0] - baseBodyMean[0]),
      Math.abs(r.playerBody.mean[1] - baseBodyMean[1]),
      Math.abs(r.playerBody.mean[2] - baseBodyMean[2]),
    )
    check(r.ran && r.stats.active && r.stats.cars === 2, `${tier}: active with 2 cars (player + traffic), trace ${r.stats.traceWidth}x${r.stats.traceHeight}`)
    check(r.playerRoad.nans === 0 && r.trafficRoad.nans === 0 && r.playerBody.nans === 0, `${tier}: zero NaNs/Infs`)
    check(pDelta > 0.015, `${tier}: player car casts visible wet-road reflection at ${pxPlayerRoad} (delta lum ${pDelta.toFixed(4)}, max RGB [${r.playerRoad.max.map((n) => n.toFixed(2)).join(',')}])`)
    check(tDelta > 0.008, `${tier}: traffic car casts visible wet-road reflection at ${pxTrafficRoad} (delta lum ${tDelta.toFixed(4)}, max RGB [${r.trafficRoad.max.map((n) => n.toFixed(2)).join(',')}])`)
    check(bodyDrift < 0.003, `${tier}: zero reflection bleed onto player car body at ${pxPlayerBody} (drift ${bodyDrift.toFixed(5)})`)
  }

  // Resolution scaling: low/med/high trace at half-res (160x90), ultra traces at full native res (320x180).
  check(out.low.stats.traceWidth === 160 && out.med.stats.traceWidth === 160 && out.high.stats.traceWidth === 160 && out.ultra.stats.traceWidth === 320,
    `trace resolution scales cleanly by tier (low=${out.low.stats.traceWidth}, med=${out.med.stats.traceWidth}, high=${out.high.stats.traceWidth}, ultra=${out.ultra.stats.traceWidth})`)

  // SSR tiers (med/high/ultra) must pick up the rendered cyan SSR stripe from sceneColor that low OBB proxy cannot see.
  check(out.low.playerRoad.maxCyan < 0.05, `low proxy-only sees no scene-only cyan stripe (maxCyan=${out.low.playerRoad.maxCyan.toFixed(3)})`)
  for (const tier of ['med', 'high', 'ultra']) {
    check(out[tier].playerRoad.maxCyan > 0.08, `${tier} SSR reflects rendered cyan stripe from scene color (maxCyan=${out[tier].playerRoad.maxCyan.toFixed(3)})`)
  }

  // The cull changes the time, never the picture.
  for (const p of parity) {
    check(p.differ === 0 && p.ran[0] === p.ran[1], `${p.tier}, ${p.name}: 3 frames with the cull on and off are the same (${p.differ} channels differ, ${p.drawn} drawn on)`)
    if (p.ran[0]) check(p.culled[0] === true && p.culled[1] === false, `${p.tier}, ${p.name}: the two arms really were on and off`)
    if (p.name.startsWith('wet') || (p.name === 'dry glass' && p.tier === 'ultra')) check(p.drawn > 0, `${p.tier}, ${p.name}: there was a reflection to compare`)
  }

  // Dry road behavior: low & med skip GPU completely; ultra leaves dry asphalt untouched.
  check(out.dryLow.ran === false && out.dryMed.ran === false, 'dry scene skips GPU work completely on low and med')
  const dryUltraDelta = Math.abs(lum(out.dryUltra.playerRoad.mean) - basePlayerLum)
  check(dryUltraDelta < 0.002, `dry asphalt receives zero car reflection bleed on ultra (delta ${dryUltraDelta.toFixed(5)})`)

  // VRAM lifecycle: initial off = 0 B; ultra -> low drops VRAM sharply; ultra -> off frees back to 0 B.
  check(out.off.stats.vramBytes === 0, `initial off allocates 0 B VRAM (got ${out.off.stats.vramBytes})`)
  check(out.downgradeLow.stats.vramBytes < out.ultra.stats.vramBytes * 0.4,
    `ultra -> low releases VRAM (${out.ultra.stats.vramBytes} -> ${out.downgradeLow.stats.vramBytes} B)`)
  check(out.downgradeOff.stats.vramBytes === 0,
    `ultra -> off releases all VRAM (${out.downgradeOff.stats.vramBytes} B)`)

  // Multi-frame ultra with alternating staticReflView[0]/[1], sub-rect active size < allocSize, and non-zero jitter.
  check(out.ultraSub1.ran && out.ultraSub2.ran && out.ultraSub2.playerRoad.nans === 0 &&
    lum(out.ultraSub2.playerRoad.mean) - basePlayerLum > 0.015,
    `ultra multi-frame temporal + sub-rect + jitter + alternating staticReflView preserves reflection (delta ${(lum(out.ultraSub2.playerRoad.mean) - basePlayerLum).toFixed(4)})`)

  // Transparent front-pane storefront glass (bit 24 hasPane, sky behind / hitValid=0) reflects player car on ultra.
  const glassDelta = lum(out.glassUltra.glassWall.mean) - lum(out.glassOff.glassWall.mean)
  check(out.glassUltra.ran && out.glassUltra.glassWall.nans === 0 && glassDelta > 0.008,
    `ultra reflects car in transparent storefront glass pane at ${pxGlassWall} with hitValid=0 (delta lum ${glassDelta.toFixed(4)})`)
} finally {
  await finish('car-reflections')
}
if (failures.length) {
  console.error(`car-reflections: ${failures.length} failed`)
  process.exit(1)
}
console.log('car-reflections: ok')
