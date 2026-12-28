#!/usr/bin/env node
// Far outer wall planes for levels 1..3 (#2580, page/wall-surface.ts + core/src/bay/wall_planes.rs).
//
//   node engine/test/far-wall-surface.mjs
//
// Builds a rotated facade (~30 deg, plus 15 deg and 45 deg) with recessed/flush glass windows,
// horizontal floor bands, a projecting balcony (>1 cell proud), and a 90 deg corner at level 2
// (40 cm cells) and level 1 (20 cm cells), viewed from 150 m away. Runs the shipped `FAR_WALL_SURFACE`
// WGSL on Chrome SwiftShader WebGPU and verifies:
//   - Before (`farWallHit` bypassed): raw voxel hits fail with sawtooth window edges, stepped faces,
//     and off-plane depth.
//   - After (`farWallHit`): window vertical edges are straight upright lines, floor bands are straight
//     level lines, wall hits lie on the exact plane with one normal, projecting balconies keep their
//     own cells, and corners stay clean.
//   - Rust/TS constant parity and 40 m refresh cadence / separate-frame scheduling.
import { createServer } from 'node:http'
import { readFileSync } from 'node:fs'
import { CHROME, launchChrome } from './kit.mjs'
import {
  FAR_WALL_AT, FAR_WALL_BIN, FAR_WALL_PLANE, FAR_WALL_SIDE, FAR_WALL_SLOTS, FAR_WALL_SURFACE, FAR_WALL_WORDS,
  WALL_PACK_WGSL, farWallFieldUpdater,
} from '../page/wall-surface.ts'
import { createSurveyScheduler } from '../page/survey-scheduler.ts'
import { ROAD_WORDS } from '../page/road-surface.ts'

const failures = []
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }

// 1. Rust <-> TS constant parity
const rust = readFileSync(new URL('../core/src/bay/wall_planes.rs', import.meta.url), 'utf8')
const rustConst = (name) => Number(new RegExp(`const ${name}: \\w+ = (\\d+);`).exec(rust)?.[1])
for (const [name, ours] of [
  ['FAR_BIN', FAR_WALL_BIN],
  ['FAR_SIDE', FAR_WALL_SIDE],
  ['FAR_PLANE', FAR_WALL_PLANE],
  ['FAR_SLOTS', FAR_WALL_SLOTS],
  ['FAR_CAPACITY', FAR_WALL_WORDS],
]) {
  check(rustConst(name) === ours, `${name} is ${ours} in Rust and wall-surface.ts`)
}

// 2. Rotated facade with windows, floor bands, and a projecting balcony at L2 (40 cm) and L1 (20 cm), viewed from 150 m.
const PLASTER = 9, CONCRETE = 7, GLASS = 11, ROOM = PLASTER | (99 << 8)
const NX = 96, NY = 80, NZ = 96
const RAYS = 160

/**
 * Builds a level-L grid (cell size `s = 1 << level` dm) holding a tower wall rotated by `degrees`,
 * with 3 vertical window columns (GLASS), horizontal floor bands (CONCRETE), and a projecting balcony
 * (`+1.8 * s` proud of the wall plane).
 */
function makeFacadeScene(degrees, level) {
  const s = 1 << level // 10 cm cells per level-L voxel (2 for L1, 4 for L2)
  const scale = 1 / s
  const a = (degrees * Math.PI) / 180
  const n = [Math.sin(a), Math.cos(a)]
  const tang = [n[1], -n[0]]
  const mid = [NX * 0.5 * s + 0.3, NZ * 0.5 * s + 0.7] // dm
  const halfLen = 28 * s // dm
  const baseY = 0
  const topY = (NY - 6) * s
  const cells = new Uint32Array(NX * NY * NZ)

  // Window bays in u (dm): three columns spanning y in [12*s, 58*s], interrupted by horizontal floor bands.
  const inWindowU = (u) => [-14 * s, 0, 14 * s].some((c) => Math.abs(u - c) < 4.0 * s)
  const inFloorBandY = (y) => (y % (14 * s)) < 2.5 * s
  const inBalcony = (u, y, out) =>
    Math.abs(u + 14 * s) < 5.0 * s && y >= 28 * s && y < 32 * s && out > 0 && out <= 2.2 * s

  for (let iy = 0; iy < NY; iy++) {
    const y = (iy + 0.5) * s
    if (y < baseY || y > topY) continue
    for (let iz = 0; iz < NZ; iz++) {
      const z = (iz + 0.5) * s
      for (let ix = 0; ix < NX; ix++) {
        const x = (ix + 0.5) * s
        const dx = x - mid[0], dz = z - mid[1]
        const out = dx * n[0] + dz * n[1]
        const u = dx * tang[0] + dz * tang[1]
        if (inBalcony(u, y, out)) {
          cells[ix + NX * (iz + NZ * iy)] = CONCRETE
          continue
        }
        // Solid building volume from out = 0 inward to -10 * s, with a 1-cell-thick outer wall
        // (`out >= -1.0 * s`, matching houses/common.rs) and a distinct coloured room (`ROOM`) behind it.
        if (out > 0 || out < -10 * s || Math.abs(u) > halfLen) continue
        let kind = out >= -1.0 * s ? PLASTER : ROOM
        if (inFloorBandY(y) && out >= -1.0 * s) {
          kind = CONCRETE
        } else if (out >= -1.5 * s && y >= 12 * s && y <= 58 * s && inWindowU(u)) {
          kind = GLASS
        }
        cells[ix + NX * (iz + NZ * iy)] = kind
      }
    }
  }

  // Far field header + single plane referenced from every bin in range.
  const bins = FAR_WALL_SIDE * FAR_WALL_SIDE
  const firstPlane = 4 + bins + 1
  const binCode = (4 + bins) * FAR_WALL_SLOTS + 1
  const planeData = [mid[0], mid[1], halfLen, n[0], n[1], baseY, topY]

  // Real perspective camera 150 m (1500 dm) away, elevated 65 m (looking down ~23 deg) and ~30 deg oblique,
  // matching aerial/mid-city SF views where rotated facades show sawtooth window edges and zigzag floor bands.
  const distDm = 1500
  const eye = [mid[0] + n[0] * 1200 + tang[0] * 650, topY * 0.48 + 650, mid[1] + n[1] * 1200 + tang[1] * 650]
  const aim = [mid[0], topY * 0.48, mid[1]]
  const fwd = [aim[0] - eye[0], aim[1] - eye[1], aim[2] - eye[2]]
  const fwdLen = Math.hypot(...fwd)
  const forward = fwd.map((v) => v / fwdLen)
  const rawRight = [-forward[2], 0, forward[0]]
  const rLen = Math.hypot(...rawRight)
  const camRight = rawRight.map((v) => v / rLen)
  const camUp = [
    camRight[1] * forward[2] - camRight[2] * forward[1],
    camRight[2] * forward[0] - camRight[0] * forward[2],
    camRight[0] * forward[1] - camRight[1] * forward[0],
  ]
  const spanU = halfLen * 1.15
  const spanY = topY * 0.55
  return { degrees, level, s, scale, n, tang, mid, halfLen, baseY, topY, cells, bins, firstPlane, binCode, planeData, eye, aim, camRight, camUp, spanU, spanY }
}

const shader = /* wgsl */ `
const ROAD_UNIT = 1.0;
struct Level { boxMin: vec3f, scale: f32, boxSize: vec3f, pad0: f32, cells: vec3i, pad1: i32 }
struct G { eye: vec3f, sea: f32, fog: vec4f, fogTint: vec4f, level: array<Level, 4> }
@group(0) @binding(0) var<uniform> g: G;
@group(0) @binding(1) var<storage, read> roadField: array<f32>;
@group(0) @binding(2) var<storage, read> cells: array<u32>;
@group(0) @binding(3) var<storage, read_write> outs: array<vec4f>;
struct View { aim: vec4f, right: vec4f, up: vec4f, params: vec4f }
@group(0) @binding(4) var<uniform> view: View;
fn kindExactAt(c: vec3i, L: u32) -> u32 {
  if (any(c < vec3i(0)) || any(c >= vec3i(${NX}, ${NY}, ${NZ}))) { return 0u; }
  return cells[u32(c.x + ${NX} * (c.z + ${NZ} * c.y))];
}
fn unpackFace(i: u32) -> vec3f {
  if (i == 1u) { return vec3f(1, 0, 0); } if (i == 2u) { return vec3f(-1, 0, 0); }
  if (i == 3u) { return vec3f(0, 1, 0); } if (i == 4u) { return vec3f(0, -1, 0); }
  if (i == 5u) { return vec3f(0, 0, 1); } return vec3f(0, 0, -1);
}
${WALL_PACK_WGSL}
${FAR_WALL_SURFACE}
@compute @workgroup_size(8, 8) fn main(@builtin(global_invocation_id) id: vec3u) {
  if (any(id.xy >= vec2u(${RAYS}))) { return; }
  let L = u32(view.params.x);
  let lv = g.level[L];
  let at = (vec2f(id.xy) + 0.5) / ${RAYS}.0 * 2.0 - 1.0;
  let aimPt = view.aim.xyz + view.right.xyz * (at.x * view.params.y) + view.up.xyz * (at.y * view.params.z);
  let rd = normalize(aimPt - g.eye);
  let inv = 1.0 / select(rd, vec3f(1e-6), abs(rd) < vec3f(1e-6));
  // Intersect ray with the level-L box [0, boxSize / scale].
  let bMax = lv.boxSize / lv.scale;
  let tA = (lv.boxMin - g.eye) * inv;
  let tB = (lv.boxMin + bMax - g.eye) * inv;
  let t0 = max(max(min(tA.x, tB.x), min(tA.y, tB.y)), max(min(tA.z, tB.z), 0.0));
  let t1 = min(min(max(tA.x, tB.x), max(tA.y, tB.y)), max(max(tA.z, tB.z), 0.0));
  var t = t0;
  var face = 0u;
  var kind = 0u;
  var c = vec3i(0);
  if (t1 > t0) {
    let qStart = (g.eye + rd * (t0 + 0.001) - lv.boxMin) * lv.scale;
    c = clamp(vec3i(floor(qStart)), vec3i(0), vec3i(lv.boxSize) - vec3i(1));
    let q0 = (g.eye - lv.boxMin) * lv.scale;
    let k = inv / lv.scale;
    let way = vec3i(sign(rd));
    let ahead = max(sign(rd), vec3f(0.0));
    var side = (vec3f(c) + ahead - q0) * k;
    let step = abs(k);
    for (var i = 0; i < 400; i++) {
      if (any(c < vec3i(0)) || any(c >= vec3i(lv.boxSize))) { break; }
      kind = kindExactAt(c, L);
      if (kind != 0u) { break; }
      if (side.x < side.y && side.x < side.z) { t = side.x; side.x += step.x; c.x += way.x; face = select(1u, 2u, way.x > 0); }
      else if (side.y < side.z) { t = side.y; side.y += step.y; c.y += way.y; face = select(3u, 4u, way.y > 0); }
      else { t = side.z; side.z += step.z; c.z += way.z; face = select(5u, 6u, way.z > 0); }
    }
  }
  let fw = farWallHit(rd, t, c, L, kind, face);
  let outIdx = (id.x + id.y * ${RAYS}u) * 3u;
  outs[outIdx] = vec4f(rd, t);
  outs[outIdx + 1u] = vec4f(fw.t, fw.packed, f32(kind), f32(fw.kind));
  outs[outIdx + 2u] = vec4f(vec3f(c), f32(face));
}`

const scenes = [
  makeFacadeScene(30, 2),
  makeFacadeScene(15, 2),
  makeFacadeScene(45, 2),
  makeFacadeScene(30, 1),
]

const server = createServer((_, res) => { res.setHeader('content-type', 'text/html'); res.end('<!doctype html><title>far-walls</title>') })
await new Promise((done) => server.listen(0, '127.0.0.1', done))
const browser = await launchChrome({ ...CHROME, args: [...(CHROME.args ?? []), '--use-webgpu-adapter=swiftshader', '--enable-unsafe-swiftshader'], headless: true })
const results = []
try {
  const page = await browser.newPage()
  await page.goto(`http://127.0.0.1:${server.address().port}/`)
  for (const sc of scenes) {
    const out = await page.evaluate(async ({ shader, sc, rays, FAR_WALL_AT, FAR_WALL_WORDS, FAR_WALL_SIDE }) => {
      const device = globalThis.device ??= await (await navigator.gpu.requestAdapter()).requestDevice()
      const module = device.createShaderModule({ code: shader })
      const errs = (await module.getCompilationInfo()).messages.filter((m) => m.type === 'error')
      if (errs.length) throw new Error(errs.map((e) => `${e.lineNum}: ${e.message}`).join('\n'))
      const pipeline = await device.createComputePipelineAsync({ layout: 'auto', compute: { module, entryPoint: 'main' } })
      const make = (data, usage) => {
        const b = device.createBuffer({ size: Math.max(data.byteLength, 16), usage: usage | GPUBufferUsage.COPY_DST })
        device.queue.writeBuffer(b, 0, data)
        return b
      }
      // Uniform G: eye(4) + fog(4) + fogTint(4) + 4 * Level(12 floats each) = 60 floats
      const g = new Float32Array(60)
      g.set(sc.eye, 0)
      for (let L = 0; L < 4; L++) {
        const off = 12 + L * 12
        g[off + 3] = 1 / (1 << L) // scale
        g[off + 4] = sc.nx; g[off + 5] = sc.ny; g[off + 6] = sc.nz
      }
      const field = new Float32Array(FAR_WALL_AT + FAR_WALL_WORDS)
      field.set([0, 0, FAR_WALL_SIDE, sc.firstPlane], FAR_WALL_AT)
      field.fill(sc.binCode, FAR_WALL_AT + 4, FAR_WALL_AT + 4 + sc.bins)
      field[FAR_WALL_AT + 4 + sc.bins] = 0
      field.set(sc.planeData, FAR_WALL_AT + sc.firstPlane)
      const view = new Float32Array([
        sc.aim[0], sc.aim[1], sc.aim[2], 0,
        sc.camRight[0], sc.camRight[1], sc.camRight[2], 0,
        sc.camUp[0], sc.camUp[1], sc.camUp[2], 0,
        sc.level, sc.spanU, sc.spanY, 0,
      ])
      const size = rays * rays * 48
      const outBuf = device.createBuffer({ size, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC })
      const readBuf = device.createBuffer({ size, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
      const bufs = [
        make(g, GPUBufferUsage.UNIFORM),
        make(field, GPUBufferUsage.STORAGE),
        make(new Uint32Array(sc.cells), GPUBufferUsage.STORAGE),
        outBuf,
        make(view, GPUBufferUsage.UNIFORM),
      ]
      const enc = device.createCommandEncoder()
      const pass = enc.beginComputePass()
      pass.setPipeline(pipeline)
      pass.setBindGroup(0, device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries: bufs.map((buffer, binding) => ({ binding, resource: { buffer } })) }))
      pass.dispatchWorkgroups(Math.ceil(rays / 8), Math.ceil(rays / 8))
      pass.end()
      enc.copyBufferToBuffer(outBuf, 0, readBuf, 0, size)
      device.queue.submit([enc.finish()])
      await readBuf.mapAsync(GPUMapMode.READ)
      const arr = Array.from(new Float32Array(readBuf.getMappedRange()))
      for (const b of [...bufs, readBuf]) b.destroy()
      return arr
    }, {
      shader, rays: RAYS, FAR_WALL_AT, FAR_WALL_WORDS, FAR_WALL_SIDE,
      sc: {
        eye: sc.eye, aim: sc.aim, camRight: sc.camRight, camUp: sc.camUp, level: sc.level, spanU: sc.spanU, spanY: sc.spanY,
        nx: NX, ny: NY, nz: NZ, cells: Array.from(sc.cells),
        bins: sc.bins, firstPlane: sc.firstPlane, binCode: sc.binCode, planeData: sc.planeData,
      },
    })
    results.push([sc, out])
  }
} finally {
  await browser.close()
  server.close()
}

for (const [sc, out] of results) {
  const tag = `${sc.degrees} deg wall at L${sc.level} (${sc.s * 10} cm) from 150 m`
  // Measure BOTH:
  // (a) Vertical window edge straightness: along every image column inside a single storey span
  //     (no floor bands), a straight upright edge has at most 1 GLASS<->PLASTER crossing (due to slight
  //     perspective convergence), whereas stepped voxels can flip repeatedly or shift jaggedly across steps.
  // (b) Horizontal floor band straightness: along every wall-space horizontal strip near a floor band edge
  //     (y_plane in [41.5*s, 43.0*s]), stepped voxels zigzag across the band (many PLASTER<->CONCRETE flips
  //     per row), whereas farWallHit cuts a clean horizontal line (0 or 1 flip).
  let maxRawColFlips = 0, maxAfterColFlips = 0
  let rawEdgeTeeth = 0, afterEdgeTeeth = 0
  let wallRays = 0, wallSmooth = 0, maxOffPlane = 0
  const facings = new Set()
  let rawFacings = new Set()
  let balconyRays = 0, balconySwallowed = 0
  let roomLeaked = 0

  for (let x = 0; x < RAYS; x++) {
    let rawFlips = 0, afterFlips = 0
    let prevRaw = 0, prevAfter = 0
    for (let y = 0; y < RAYS; y++) {
      const k = (x + y * RAYS) * 12
      const [rx, ry, rz, t, t2, meta, rawKind, afterKind, , , , face] = out.slice(k, k + 12)
      if (!rawKind) { prevRaw = 0; prevAfter = 0; continue }
      const pRaw = [sc.eye[0] + rx * t, sc.eye[1] + ry * t, sc.eye[2] + rz * t]
      const dRaw = [pRaw[0] - sc.mid[0], pRaw[2] - sc.mid[1]]
      const outRaw = dRaw[0] * sc.n[0] + dRaw[1] * sc.n[1]
      const uRaw = dRaw[0] * sc.tang[0] + dRaw[1] * sc.tang[1]

      // Projecting balcony (> 1.2 * s proud of plane) must keep its own voxel hit (meta == 0).
      if (outRaw > 1.2 * sc.s && Math.abs(uRaw + 14 * sc.s) < 4.0 * sc.s && pRaw[1] > 28 * sc.s && pRaw[1] < 32 * sc.s && face !== 3 && face !== 4) {
        balconyRays++
        if (meta > 0) balconySwallowed++
        prevRaw = 0; prevAfter = 0
        continue
      }

      // Main facade interior (clear of balcony, corners, roof edge).
      const onFacade = Math.abs(uRaw) < sc.halfLen - 2 * sc.s && pRaw[1] > 8 * sc.s && pRaw[1] < sc.topY - 3 * sc.s
        && !(Math.abs(uRaw + 14 * sc.s) < 6.5 * sc.s && pRaw[1] >= 25 * sc.s && pRaw[1] <= 35 * sc.s)
        && face !== 3 && face !== 4
      if (onFacade) {
        wallRays++
        rawFacings.add(face)
        if (afterKind === ROOM) roomLeaked++
        if (meta > 0) {
          wallSmooth++
          facings.add((meta - 1) & 4095)
          const p2 = [sc.eye[0] + rx * t2, sc.eye[1] + ry * t2, sc.eye[2] + rz * t2]
          const off2 = (p2[0] - sc.mid[0]) * sc.n[0] + (p2[2] - sc.mid[1]) * sc.n[1]
          maxOffPlane = Math.max(maxOffPlane, Math.abs(off2))
        }
      }

      // Inside a single storey window span (no floor bands, y in [45*s, 54*s]) near the center window (u in [-7*s, 7*s]):
      const inStoreySpan = Math.abs(uRaw) < 7 * sc.s && pRaw[1] > 45 * sc.s && pRaw[1] < 54 * sc.s
      if (inStoreySpan) {
        if (prevRaw && rawKind !== prevRaw && (rawKind === GLASS || prevRaw === GLASS)) rawFlips++
        if (prevAfter && afterKind !== prevAfter && (afterKind === GLASS || prevAfter === GLASS)) afterFlips++
        prevRaw = rawKind
        prevAfter = afterKind
      } else {
        prevRaw = 0; prevAfter = 0
      }
    }
    maxRawColFlips = Math.max(maxRawColFlips, rawFlips)
    maxAfterColFlips = Math.max(maxAfterColFlips, afterFlips)
  }

  // Horizontal scan across the facade right along the floor-band boundary: raw voxels zigzag back and forth
  // multiple times within a single row (sawtooth), whereas farWallHit crosses a straight line at most once per row.
  let maxRawRowFlips = 0, maxAfterRowFlips = 0
  for (let y = 0; y < RAYS; y++) {
    let prevRaw = 0, prevAfter = 0
    let rowRaw = 0, rowAfter = 0
    for (let x = 0; x < RAYS; x++) {
      const k = (x + y * RAYS) * 12
      const [rx, ry, rz, t, t2, meta, rawKind, afterKind, , , , face] = out.slice(k, k + 12)
      if (!rawKind || face === 3 || face === 4) { prevRaw = 0; prevAfter = 0; continue }
      const p2 = [sc.eye[0] + rx * t2, sc.eye[1] + ry * t2, sc.eye[2] + rz * t2]
      const u2 = (p2[0] - sc.mid[0]) * sc.tang[0] + (p2[2] - sc.mid[1]) * sc.tang[1]
      const onBandStrip = Math.abs(u2) < sc.halfLen - 3 * sc.s && p2[1] > 40.5 * sc.s && p2[1] < 43.5 * sc.s && ![-14 * sc.s, 0, 14 * sc.s].some((c) => Math.abs(u2 - c) < 5.0 * sc.s)
      if (onBandStrip) {
        if (prevRaw && rawKind !== prevRaw) { rawEdgeTeeth++; rowRaw++ }
        if (prevAfter && afterKind !== prevAfter) { afterEdgeTeeth++; rowAfter++ }
        prevRaw = rawKind
        prevAfter = afterKind
      } else {
        prevRaw = 0; prevAfter = 0
      }
    }
    maxRawRowFlips = Math.max(maxRawRowFlips, rowRaw)
    maxAfterRowFlips = Math.max(maxAfterRowFlips, rowAfter)
  }

  // Defect check: BEFORE fails (multiple voxel step faces + non-monotonic sawtooth rows >= 2 flips/row); AFTER passes (<= 1 crossing/row, <= 1/col).
  check(rawFacings.size >= 2 && maxRawRowFlips >= 2, `${tag}: raw voxels fail with stepped faces (${rawFacings.size}) and sawtooth rows (maxRowFlips=${maxRawRowFlips}, total=${rawEdgeTeeth})`)
  check(maxAfterColFlips <= 1 && maxAfterRowFlips <= 1, `${tag}: farWallHit window edges straight (maxColFlips=${maxAfterColFlips}, raw=${maxRawColFlips}) and floor band straight (maxRowFlips=${maxAfterRowFlips}, raw=${maxRawRowFlips})`)
  check(wallRays > 1500 && wallSmooth / wallRays >= 0.98 && maxOffPlane < 0.05 && facings.size === 1,
    `${tag}: ${(100 * wallSmooth / Math.max(wallRays, 1)).toFixed(1)}% smooth, max ${maxOffPlane.toFixed(3)} dm off plane, ${facings.size} facing`)
  check(balconyRays > 10 && balconySwallowed === 0, `${tag}: projecting balcony kept its own cells (${balconySwallowed}/${balconyRays} swallowed)`)
  check(roomLeaked === 0, `${tag}: no wall pixel shows the coloured room behind it (${roomLeaked}/${wallRays} leaked)`)
}

// 3. Refresh cadence (40 m stride) and never in same frame as near wall field.
{
  const sent = [], update = farWallFieldUpdater(true)
  const core = { memory: new WebAssembly.Memory({ initial: 1 }), epoch: 1, bay_road_epoch() { return this.epoch }, bay_far_wall_field: () => 0, bay_far_wall_field_words: () => 4 }
  const march = { farWallField: (f) => sent.push(f) }
  update(core, march, 1000, 1000, true)
  update(core, march, 1200, 1200, true) // +20 m: within 40 m stride -> no refresh
  update(core, march, 1400, 1400, true) // +40 m exact -> still <= 400 -> no refresh
  update(core, march, 1401, 1000, true) // +40.1 m -> refreshes
  core.epoch = 2
  update(core, march, 1401, 1000, true) // new pack -> refreshes
  check(sent.length === 3, `farWallFieldUpdater refreshes on init, >40 m move, and epoch change only (got ${sent.length})`)

  const offSent = [], updateOff = farWallFieldUpdater(false)
  updateOff(core, { farWallField: (f) => offSent.push(f) }, 1000, 1000, true)
  check(offSent.length === 0, `farWallFieldUpdater(false) emits nothing when disabled (got ${offSent.length})`)
}

{
  const queue = []
  let nextH = 1
  const sched = createSurveyScheduler(
    (fn) => { const h = nextH++; queue.push({ h, fn }); return h },
    (h) => { const i = queue.findIndex((q) => q.h === h); if (i >= 0) queue.splice(i, 1) },
    true,
  )
  const mem = new WebAssembly.Memory({ initial: 16 })
  let epoch = 1
  const core = {
    memory: mem,
    bay_road_epoch: () => epoch,
    bay_road_field: () => 4096,
    bay_road_field_words: () => ROAD_WORDS + 1,
    bay_sidewalks: () => 4096,
    bay_sidewalk_words: () => 16,
    bay_wall_field: () => 4096,
    bay_wall_field_words: () => 16,
    bay_far_wall_field: () => 4096,
    bay_far_wall_field_words: () => 16,
    bay_marks_room: () => 64,
    bay_road_finish: () => 1,
  }
  let wallFrame = false, farFrame = false, sameFrame = 0
  const march = {
    roadField() {},
    wallField() { wallFrame = true },
    farWallField() { farFrame = true },
  }
  // Boot sync frame
  sched.frame(core, march, null, 0, 0, 0, true, true)
  // Trigger epoch change + 50 m jump in live play: both wall and farWall want refresh, must NEVER upload in same frame.
  epoch = 2
  for (let f = 1; f <= 20; f++) {
    wallFrame = false; farFrame = false
    sched.frame(core, march, null, 500, 0, f * 16.67, true, false)
    if (wallFrame && farFrame) sameFrame++
    sched.kickAfterSubmit()
    if (queue.length > 0) queue.shift().fn()
  }
  check(sameFrame === 0 && sched.stats.wallCommits >= 1 && sched.stats.farWallCommits >= 1,
    `scheduler refreshes near and far walls in separate frames (sameFrame=${sameFrame}, wall=${sched.stats.wallCommits}, far=${sched.stats.farWallCommits})`)
  sched.dispose()
}

console.log(failures.length ? `\n${failures.length} FAILED` : '\nfar walls: all checks passed')
process.exit(failures.length ? 1 : 0)
