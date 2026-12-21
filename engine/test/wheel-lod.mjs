// Automated regression gate for wheel rendering performance (#1180, refs #957, #1094):
// - 3-tier indexed LOD geometry (48 -> 16 -> 8 segments) with >=3.5x vertex sharing on procedural LOD 0 and steep
//   triangle reduction on LOD 1/2 (dropping sidewall lettering, lug nuts, caliper, dust-shield rings, and high-poly
//   baked rimMesh at mid/far distances).
// - Closed-surface outward CCW triangle winding across every look and LOD tier (zero inward or degenerate triangles).
// - Hardware back-face culling (`cullMode: 'back'`, `frontFace: 'ccw'`) on all wheel render pipelines, with right-handed
//   (`det > 0`) per-wheel transforms on both left and right sides so left-side wheels never turn inside-out.
// - Screen-radius LOD selection with sub-1 px radial sagitta error and hysteresis, preserving per-(look, lod) instanced
//   `drawIndexed` runs (zero non-indexed `draw` calls).
//
//   node --test engine/test/wheel-lod.mjs
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { here } from './kit.mjs'

globalThis.matchMedia ??= () => ({ matches: false, addEventListener() {}, removeEventListener() {} })
globalThis.GPUShaderStage ??= { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 }
globalThis.GPUBufferUsage ??= { VERTEX: 0x0020, INDEX: 0x0010, COPY_DST: 0x0008, UNIFORM: 0x0040 }
globalThis.GPUTextureUsage ??= { TEXTURE_BINDING: 0x0004 }

const {
  WHEEL_LOD_SEGS,
  WHEEL_LOD_THRESHOLDS,
  buildWheelMeshIndexed,
  selectWheelLod,
  wheels,
} = await import('../page/wheels.ts')

const VERT_FLOATS = 15
const INST_FLOATS = 32
const TREAD = 1
const SIDEWALL = 2
const ROTOR = 4
const PLAIN_RUBBER = 6

const FEET = [
  { at: [37.87, 3.55, 3.56], reach: 5.5, steers: true, drives: false },
  { at: [37.87, 3.55, 18.86], reach: 5.5, steers: true, drives: false },
  { at: [10.02, 3.55, 3.56], reach: 5.5, steers: false, drives: true },
  { at: [10.02, 3.55, 18.86], reach: 5.5, steers: false, drives: true },
]

function makeVehicle(id, pos, look = undefined) {
  return {
    id,
    pos,
    rot: [0, 0, 0, 1],
    size: [47, 18, 23],
    low: [0, 0, 0],
    bornLow: [0, 0, 0],
    bornCom: [23.5, 9, 11.5],
    front: 0,
    steerLimit: 0.54,
    topSpeed: 420,
    feet: FEET,
    look,
    hasFine: true,
    fwdSpeed: 120,
  }
}

function makeMockDevice() {
  const pipelines = []
  const buffers = []
  let lastInstUpload = null
  const device = {
    createShaderModule: () => ({ getCompilationInfo: async () => ({ messages: [] }) }),
    createBindGroupLayout: () => ({}),
    createPipelineLayout: () => ({}),
    createBindGroup: () => ({}),
    createTexture: () => ({ createView: () => ({}) }),
    createBuffer(desc) {
      const b = { label: desc.label ?? '', size: desc.size, usage: desc.usage }
      buffers.push(b)
      return b
    },
    createRenderPipeline(desc) {
      pipelines.push(desc)
      return { label: desc.label ?? '' }
    },
    createRenderPipelineAsync: async (desc) => {
      pipelines.push(desc)
      return { label: desc.label ?? '' }
    },
    queue: {
      writeBuffer(buf, _offset, data, dataOffset = 0, size) {
        if (buf.label === 'wheels-instances') {
          const len = size ?? (data.length - dataOffset)
          lastInstUpload = Float32Array.from(data.subarray(dataOffset, dataOffset + len))
        }
      },
    },
  }
  return { device, pipelines, buffers, getLastInst: () => lastInstUpload }
}

test('3-tier indexed LOD geometry shares vertices, reduces triangles steeply, and drops mid/far detail', () => {
  assert.deepEqual(WHEEL_LOD_SEGS, [48, 16, 8])
  const suv = JSON.parse(readFileSync(join(here, 'page/valet/suv.json'), 'utf8'))
  const cases = [
    ['stock', {}],
    ['paired', { spokes: 5, paired: true, dish: 0.6 }],
    ['mesh', { spokes: 10, paired: true, shape: 'mesh' }],
    ['swept', { spokes: 5, swept: 0.4 }],
    ['steelie', { shape: 'steelie' }],
    ['suv-rimMesh', suv.motor.wheels],
  ]

  for (const [name, look] of cases) {
    const l0 = buildWheelMeshIndexed(look, 0)
    const l1 = buildWheelMeshIndexed(look, 1)
    const l2 = buildWheelMeshIndexed(look, 2)

    for (const mesh of [l0, l1, l2]) {
      assert.equal(mesh.indexCount % 3, 0, `${name} LOD${mesh.lod}: triangle-list indices`)
      assert.equal(mesh.indices.length, mesh.indexCount, `${name} LOD${mesh.lod}: index array length matches count`)
      assert.equal(mesh.vertices.length, mesh.vertexCount * VERT_FLOATS, `${name} LOD${mesh.lod}: vertex array stride`)
      assert.equal(mesh.indexFormat, mesh.vertexCount <= 65535 ? 'uint16' : 'uint32')
      for (let i = 0; i < mesh.indexCount; i++) {
        assert.ok(mesh.indices[i] < mesh.vertexCount, `${name} LOD${mesh.lod}: index ${i} in bounds`)
      }
    }

    // Vertex reuse: indexed lathe/spokes cut vertex count >= 3.5x vs non-indexed soup on procedural wheels.
    if (name !== 'suv-rimMesh') {
      assert.ok(l0.indexCount / l0.vertexCount >= 3.5, `${name} LOD0 vertex reuse >= 3.5x (got ${(l0.indexCount / l0.vertexCount).toFixed(2)}x)`)
    }
    assert.ok(l1.indexCount / l1.vertexCount >= 3.0, `${name} LOD1 vertex reuse >= 3.0x`)
    assert.ok(l2.indexCount / l2.vertexCount >= 3.5, `${name} LOD2 vertex reuse >= 3.5x`)

    // Steep triangle reduction across LOD 0 -> LOD 1 -> LOD 2.
    const t0 = l0.indexCount / 3
    const t1 = l1.indexCount / 3
    const t2 = l2.indexCount / 3
    assert.ok(t1 < t0 * 0.2, `${name}: LOD1 tris (${t1}) < 20% of LOD0 (${t0})`)
    assert.ok(t2 <= 120 && t2 < t1 * 0.3, `${name}: LOD2 tris (${t2}) <= 120 and < 30% of LOD1 (${t1})`)
    assert.ok(l1.vertexCount < l0.vertexCount * 0.2, `${name}: LOD1 verts (${l1.vertexCount}) < 20% of LOD0 (${l0.vertexCount})`)
    assert.ok(l2.vertexCount <= 80, `${name}: LOD2 verts (${l2.vertexCount}) <= 80`)

    // Mid and far LODs drop sidewall lettering (SIDEWALL kind); LOD 1 keeps ROTOR glow; LOD 2 drops ROTOR & non-spinning caliper/dust.
    const countKind = (mesh, kind) => {
      let c = 0
      for (let o = 0; o < mesh.vertices.length; o += VERT_FLOATS) if (Math.round(mesh.vertices[o + 13]) === kind) c++
      return c
    }
    const countStatic = (mesh) => {
      let c = 0
      for (let o = 0; o < mesh.vertices.length; o += VERT_FLOATS) if (mesh.vertices[o + 9] < 0.5) c++
      return c
    }
    assert.ok(countKind(l0, SIDEWALL) > 0, `${name}: LOD0 keeps sidewall lettering surface`)
    assert.equal(countKind(l1, SIDEWALL), 0, `${name}: LOD1 drops sidewall lettering`)
    assert.equal(countKind(l2, SIDEWALL), 0, `${name}: LOD2 drops sidewall lettering`)
    assert.ok(countKind(l1, ROTOR) > 0, `${name}: LOD1 keeps brake rotor ring for thermal glow`)
    assert.equal(countKind(l2, ROTOR), 0, `${name}: LOD2 drops brake rotor`)
    assert.ok(countStatic(l0) > 100, `${name}: LOD0 has static caliper + dust shield`)
    assert.ok(countStatic(l1) < countStatic(l0) * 0.35, `${name}: LOD1 drops caliper and multi-ring dust shield`)
    assert.equal(countStatic(l2), 0, `${name}: LOD2 drops all non-spinning caliper/dust-shield parts`)
  }
})

test('head-on rays through the rim disc hit a front-facing triangle with zero see-through holes across all looks and LODs', () => {
  const suv = JSON.parse(readFileSync(join(here, 'page/valet/suv.json'), 'utf8'))
  const cases = [
    ['stock', {}],
    ['low-profile', { size: 0.72 }],
    ['paired', { spokes: 5, paired: true, dish: 0.6 }],
    ['steelie', { shape: 'steelie' }],
    ['suv-rimMesh', suv.motor.wheels],
  ]
  for (const [name, look] of cases) {
    const R = look.size ?? 0.64
    // Sample strictly inside the inner barrel radius (where spokes/rotor/dust-shield must leave zero holes).
    const maxR = (R - 0.065) * 0.96
    for (const lod of [0, 1, 2]) {
      const m = buildWheelMeshIndexed(look, lod)
      const v = m.vertices
      const idx = m.indices
      // Collect all +z front-facing triangles (nz > 0 in CCW winding).
      const frontTris = []
      for (let i = 0; i < m.indexCount; i += 3) {
        const i0 = idx[i] * VERT_FLOATS
        const i1 = idx[i + 1] * VERT_FLOATS
        const i2 = idx[i + 2] * VERT_FLOATS
        const ax = v[i0], ay = v[i0 + 1]
        const bx = v[i1], by = v[i1 + 1]
        const cx = v[i2], cy = v[i2 + 1]
        const area2 = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax)
        if (area2 > 1e-10) frontTris.push([ax, ay, bx, by, cx, cy, area2])
      }
      let rays = 0
      let missed = 0
      const N = 25
      for (let gy = 0; gy < N; gy++) {
        for (let gx = 0; gx < N; gx++) {
          const px = ((gx + 0.5) / N * 2 - 1) * maxR
          const py = ((gy + 0.5) / N * 2 - 1) * maxR
          if (px * px + py * py > maxR * maxR) continue
          rays++
          let hit = false
          for (let t = 0; t < frontTris.length; t++) {
            const [ax, ay, bx, by, cx, cy] = frontTris[t]
            const e0 = (bx - ax) * (py - ay) - (by - ay) * (px - ax)
            if (e0 < -1e-7) continue
            const e1 = (cx - bx) * (py - by) - (cy - by) * (px - by)
            if (e1 < -1e-7) continue
            const e2 = (ax - cx) * (py - cy) - (ay - cy) * (px - cy)
            if (e2 < -1e-7) continue
            hit = true
            break
          }
          if (!hit) missed++
        }
      }
      assert.ok(rays > 300, `${name} LOD${lod}: tested ${rays} rays`)
      assert.equal(missed, 0, `${name} LOD${lod}: zero see-through holes inside rim under cullMode:'back' (${missed}/${rays} missed)`)
    }
  }
})

test('every triangle across all looks and LODs has outward CCW winding with zero degenerates', () => {
  const suv = JSON.parse(readFileSync(join(here, 'page/valet/suv.json'), 'utf8'))
  const cases = [
    ['stock', {}],
    ['paired', { spokes: 5, paired: true, dish: 0.6 }],
    ['mesh', { spokes: 10, paired: true, shape: 'mesh' }],
    ['swept', { spokes: 5, swept: 0.4 }],
    ['steelie', { shape: 'steelie' }],
    ['suv-rimMesh', suv.motor.wheels],
  ]
  for (const [name, look] of cases) {
    for (const lod of [0, 1, 2]) {
      const m = buildWheelMeshIndexed(look, lod)
      const v = m.vertices
      const idx = m.indices
      let inward = 0
      let degenerate = 0
      let treadChecked = 0
      let treadInward = 0
      for (let i = 0; i < m.indexCount; i += 3) {
        const i0 = idx[i] * VERT_FLOATS
        const i1 = idx[i + 1] * VERT_FLOATS
        const i2 = idx[i + 2] * VERT_FLOATS
        const ex = v[i1] - v[i0], ey = v[i1 + 1] - v[i0 + 1], ez = v[i1 + 2] - v[i0 + 2]
        const fx = v[i2] - v[i0], fy = v[i2 + 1] - v[i0 + 1], fz = v[i2 + 2] - v[i0 + 2]
        const nx = ey * fz - ez * fy, ny = ez * fx - ex * fz, nz = ex * fy - ey * fx
        const len = Math.hypot(nx, ny, nz)
        if (len < 1e-10) {
          degenerate++
          continue
        }
        const vnx = v[i0 + 3] + v[i1 + 3] + v[i2 + 3]
        const vny = v[i0 + 4] + v[i1 + 4] + v[i2 + 4]
        const vnz = v[i0 + 5] + v[i1 + 5] + v[i2 + 5]
        if (nx * vnx + ny * vny + nz * vnz < 0) inward++
        // Explicitly verify outer tyre tread faces away from the z-axis axle (catches inverted lathe profiles).
        const kind = Math.round(v[i0 + 13])
        const cx = (v[i0] + v[i1] + v[i2]) / 3
        const cy = (v[i0 + 1] + v[i1 + 1] + v[i2 + 1]) / 3
        const isOuterCrown = kind === TREAD || (lod === 2 && kind === PLAIN_RUBBER && Math.abs(nz) < len * 0.25)
        if (isOuterCrown) {
          treadChecked++
          if (nx * cx + ny * cy <= 0) treadInward++
        }
      }
      assert.equal(inward, 0, `${name} LOD${lod}: zero inward-wound triangles (found ${inward})`)
      assert.equal(degenerate, 0, `${name} LOD${lod}: zero degenerate triangles (found ${degenerate})`)
      assert.ok(treadChecked > 0, `${name} LOD${lod}: checked ${treadChecked} outer tread triangles`)
      assert.equal(treadInward, 0, `${name} LOD${lod}: all outer tread triangles face radially outward from axle (${treadInward} inward)`)
    }
  }
})

test('screen-radius LOD thresholds stay under 1 px radial sagitta error and apply hysteresis', () => {
  const sagitta = (rPx, segs) => rPx * (1 - Math.cos(Math.PI / segs))
  assert.ok(sagitta(WHEEL_LOD_THRESHOLDS.lod0OutPx, WHEEL_LOD_SEGS[1]) < 1.0, 'LOD0->1 sagitta error < 1 px')
  assert.ok(sagitta(WHEEL_LOD_THRESHOLDS.lod1OutPx, WHEEL_LOD_SEGS[2]) < 1.0, 'LOD1->2 sagitta error < 1 px')
  assert.ok(WHEEL_LOD_THRESHOLDS.lod0InPx > WHEEL_LOD_THRESHOLDS.lod0OutPx, 'LOD0/1 hysteresis band is positive')
  assert.ok(WHEEL_LOD_THRESHOLDS.lod1InPx > WHEEL_LOD_THRESHOLDS.lod1OutPx, 'LOD1/2 hysteresis band is positive')

  // Stateless selection (no previous LOD)
  assert.equal(selectWheelLod(40), 0)
  assert.equal(selectWheelLod(18), 1)
  assert.equal(selectWheelLod(5), 2)

  // Hysteresis holds current LOD inside transition bands
  assert.equal(selectWheelLod(27, 0), 0)
  assert.equal(selectWheelLod(25, 0), 1)
  assert.equal(selectWheelLod(28, 1), 1)
  assert.equal(selectWheelLod(31, 1), 0)
  assert.equal(selectWheelLod(11, 1), 1)
  assert.equal(selectWheelLod(9, 1), 2)
  assert.equal(selectWheelLod(11, 2), 2)
  assert.equal(selectWheelLod(13, 2), 1)
  // Large jumps skip intermediate LODs cleanly
  assert.equal(selectWheelLod(4, 0), 2)
  assert.equal(selectWheelLod(40, 2), 0)
})

test('profiled centerline pairs sit flush, limit fork travel and roll at the fitted radius', async () => {
  const { device } = makeMockDevice()
  const sys = await wheels(device, 'rg11b10ufloat', {})
  const profile = { centerLat: 3, restHubY: 1.39, minY: 0, radius: 1.39, width: 0.8172, maxBump: 0.1 }
  const pair = {
    ...makeVehicle(1, [0, 0, 0]),
    size: [13, 13, 6], bornCom: [0, 0, 0], fwdSpeed: 13.9,
    feet: [1.65, 11.35].map((x, i) => ({ at: [x, 1.39, 3], reach: 2.32, steers: i === 1, drives: i === 0 })),
    profile: { feet: [profile, profile] },
  }
  // Hold the small radius constant so the four-wheel control exercises the existing 1.5-cell floor.
  const car = { ...pair, id: 2, feet: FEET, profile: { feet: FEET.map((f) => ({ ...profile, centerLat: f.at[2] })) } }
  const near = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-6, `${actual} vs ${expected}`)
  for (const [ground, travel, carTravel] of [[0, 0, 0.04], [-3, -0.1, -0.85], [3, 0.1, 0.1]]) {
    sys.step(0.1, [], () => 0)
    sys.step(0.1, [pair, car], () => ground)
    for (const wheel of sys.state.get(1).wheels) {
      near(wheel.susp, travel)
      near(wheel.roll, 1)
    }
    for (const wheel of sys.state.get(2).wheels) {
      near(wheel.susp, carTravel)
      near(wheel.roll, 1.39 / 1.5)
    }
  }
  sys.step(0.1, [], () => 0)
  sys.step(0.1, [{ ...pair, rims: [13.9, 27.8] }], () => 0)
  near(sys.state.get(1).wheels[0].roll, 1)
  near(sys.state.get(1).wheels[1].roll, 2)
})

test('wheels() enables back-face culling, uses drawIndexed only, keeps det > 0 on left/right sides, and selects LODs per distance', async () => {
  const { device, pipelines, getLastInst } = makeMockDevice()
  const r = await wheels(device, 'rg11b10ufloat', {})
  // Trigger rgba16float alpha pipeline creation as well via prepare on rgba16float target.
  assert.ok(pipelines.length >= 2, 'colour and velocity pipelines compiled')
  for (const desc of pipelines) {
    assert.equal(desc.primitive?.cullMode, 'back', `${desc.label}: cullMode must be back`)
    assert.equal(desc.primitive?.frontFace, 'ccw', `${desc.label}: frontFace must be ccw`)
  }

  // Place 4 vehicles in front of camera at eye=(0, 10, 0), forward=(1, 0, 0):
  // - id 1: 35 cells away (~3.5 m; front wheels ~50 cells, rear ~22 cells) -> all 4 wheels > 30 px -> LOD 0
  // - id 2: 120 cells away (~12 m) -> all 4 wheels ~12..16 px -> LOD 1
  // - id 3 & 4: 450 & 700 cells away (45 m & 70 m) -> all 8 wheels < 5 px -> both LOD 2 (coalesced into 1 instanced run!)
  const vehicles = [
    makeVehicle(1, [35, 10, 0]),
    makeVehicle(2, [120, 10, 0]),
    makeVehicle(3, [450, 10, 0]),
    makeVehicle(4, [700, 10, 0]),
  ]
  r.step(1 / 60, vehicles, () => 0)

  const view = { eye: [0, 10, 0], forward: [1, 0, 0], right: [0, 0, 1], up: [0, 1, 0], tanHalf: 0.7 }
  const ok = r.prepare({ size: [1280, 720], format: 'rg11b10ufloat' }, view)
  assert.equal(ok, true)
  assert.equal(r.count, 16)
  assert.deepEqual([...r.lodCounts], [4, 4, 8], 'close=4 LOD0, mid=4 LOD1, two far cars=8 LOD2')

  // Verify every uploaded wheel instance (both left and right sides) has det([ax, ay, az]) > 0, and left-side wheels
  // carry leftSide=1 in prevAxPad.w so static calipers stay on the upper rear of the brake disc on both sides.
  const inst = getLastInst()
  assert.ok(inst && inst.length === 16 * INST_FLOATS)
  let leftFlags = 0
  let rightFlags = 0
  for (let i = 0; i < 16; i++) {
    const o = i * INST_FLOATS
    const ax0 = inst[o + 4], ax1 = inst[o + 5], ax2 = inst[o + 6]
    const ay0 = inst[o + 8], ay1 = inst[o + 9], ay2 = inst[o + 10]
    const az0 = inst[o + 12], az1 = inst[o + 13], az2 = inst[o + 14]
    const cx = ax1 * ay2 - ax2 * ay1
    const cy = ax2 * ay0 - ax0 * ay2
    const cz = ax0 * ay1 - ax1 * ay0
    const det = cx * az0 + cy * az1 + cz * az2
    assert.ok(det > 0.5, `instance ${i}: right-handed det([ax,ay,az]) > 0 (got ${det.toFixed(4)})`)
    if (inst[o + 23] === 1) leftFlags++
    else if (inst[o + 23] === 0) rightFlags++
    else assert.fail(`instance ${i}: unexpected leftSide flag ${inst[o + 23]}`)
  }
  assert.equal(leftFlags, 8, '8 left-side wheels carry leftSide=1 for upper-rear caliper placement')
  assert.equal(rightFlags, 8, '8 right-side wheels carry leftSide=0')

  // Record pass and assert drawIndexed only (zero non-indexed draw calls), coalesced to 3 runs (LOD0:4, LOD1:4, LOD2:8).
  const indexedDraws = []
  const nonIndexedDraws = []
  const boundIndexBuffers = []
  const pass = {
    setPipeline() {},
    setBindGroup() {},
    setVertexBuffer() {},
    setIndexBuffer(buf, fmt) { boundIndexBuffers.push({ buf, fmt }) },
    draw(...args) { nonIndexedDraws.push(args) },
    drawIndexed(indexCount, instanceCount, firstIndex, baseVertex, firstInstance) {
      indexedDraws.push({ indexCount, instanceCount, firstIndex, baseVertex, firstInstance })
    },
  }
  r.record(pass)
  assert.equal(nonIndexedDraws.length, 0, 'zero non-indexed pass.draw() calls')
  assert.equal(indexedDraws.length, 3, '16 wheels across 3 LODs coalesce into 3 instanced drawIndexed calls')
  assert.equal(boundIndexBuffers.length, 3, 'each draw run binds its LOD index buffer')
  assert.deepEqual(indexedDraws.map((d) => d.instanceCount), [4, 4, 8])
  assert.deepEqual(indexedDraws.map((d) => d.firstInstance), [0, 4, 8])
  assert.ok(indexedDraws[0].indexCount > indexedDraws[1].indexCount && indexedDraws[1].indexCount > indexedDraws[2].indexCount)

  // Non-history pass (e.g. half-res podium reflection with advanceHistory=false) must not clobber main-camera LOD hysteresis.
  r.prepare({ size: [320, 180], format: 'rgba16float' }, view, undefined, false)
  assert.ok(pipelines.some((p) => p.fragment?.targets?.[0]?.format === 'rgba16float' && p.primitive?.cullMode === 'back'), 'rgba16float alpha pipeline also uses cullMode: back')
  r.prepare({ size: [1280, 720], format: 'rg11b10ufloat' }, view, undefined, true)
  assert.deepEqual([...r.lodCounts], [4, 4, 8], 'main-camera LOD selection unaffected by non-history pass')

  // Wide off-axis car at camera depth 115, lateral 115 (Euclidean dist ~163 would pick LOD 2, camera-space depth picks LOD 1).
  r.clear()
  r.step(1 / 60, [makeVehicle(10, [115, 10, 115])], () => 0)
  assert.equal(r.prepare({ size: [1280, 720], format: 'rg11b10ufloat' }, view), true)
  assert.deepEqual([...r.lodCounts], [0, 4, 0], 'off-axis wheel uses camera-space depth and stays in LOD 1')
  // Next frame at same LOD has valid history (hasPrev === 1).
  r.prepare({ size: [1280, 720], format: 'rg11b10ufloat' }, view)
  const steadyInst = getLastInst()
  for (let i = 0; i < 4; i++) assert.equal(steadyInst[i * INST_FLOATS + 19], 1, 'steady LOD keeps temporal history valid')
  // Moving the camera far back triggers LOD 1 -> LOD 2 and must reject TSR history (hasPrev === 0) on the transition frame.
  const farView = { ...view, eye: [-400, 10, 0] }
  r.prepare({ size: [1280, 720], format: 'rg11b10ufloat' }, farView)
  assert.deepEqual([...r.lodCounts], [0, 0, 4], 'far camera transitions wheels to LOD 2')
  const transInst = getLastInst()
  for (let i = 0; i < 4; i++) assert.equal(transInst[i * INST_FLOATS + 19], 0, 'LOD transition frame rejects TSR history (hasPrev === 0)')
  // Following frame at LOD 2 re-enables valid history.
  r.prepare({ size: [1280, 720], format: 'rg11b10ufloat' }, farView)
  const settledInst = getLastInst()
  for (let i = 0; i < 4; i++) assert.equal(settledInst[i * INST_FLOATS + 19], 1, 'frame after LOD transition re-enables history')

  // Empty frame resets lodCounts to [0, 0, 0] on early return.
  r.step(1 / 60, [], () => 0)
  assert.equal(r.prepare({ size: [1280, 720], format: 'rg11b10ufloat' }, view), false)
  assert.deepEqual([...r.lodCounts], [0, 0, 0], 'empty prepare() clears stale lodCounts')
})
