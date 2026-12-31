// The soft shade under a car (engine/page/under.ts), with no GPU: where its hill-conforming 5×4 grid is laid,
// parked-car ground height caching & invalidation, smooth distance fade, real per-car tire contact lobes,
// zero-doubling parked↔living transitions, and parked-only draw-gate checks.
//
//   node engine/test/under-shade.mjs
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import {
  computeShadeWheels,
  shadeSlopeFromQuat,
  under,
  UNDER_FADE_END,
  UNDER_FADE_START,
  UNDER_GRID_U,
  UNDER_GRID_V,
  UNDER_GRID_VERTS,
  UNDER_LIFT_CAR,
  UNDER_VERT_WORDS,
} from '../page/under.ts'

let failed = 0
const check = (ok, what) => { if (!ok) failed++; console.log(`  ${ok ? 'ok' : 'FAIL'}  ${what}`) }

Object.assign(globalThis, {
  GPUShaderStage: { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 },
  GPUBufferUsage: { UNIFORM: 1, VERTEX: 2, COPY_DST: 4, STORAGE: 8, INDEX: 16 },
  GPUTextureUsage: { TEXTURE_BINDING: 4 },
  GPUColorWrite: { ALL: 15 },
})
/** A device that draws nothing and keeps the last vertices & shadeInfo uploaded. */
let corners = null, infoBuf = null, wgsl = ''
const device = {
  createBindGroupLayout: () => ({}), createPipelineLayout: () => ({}), createBindGroup: () => ({}), pushErrorScope() {}, popErrorScope: async () => null,
  createShaderModule: ({ code }) => { wgsl = code; return { getCompilationInfo: async () => ({ messages: [] }) } },
  createRenderPipeline: () => ({}), createRenderPipelineAsync: async () => ({}),
  createTexture: () => ({ createView: () => ({}), destroy() {} }),
  createBuffer: ({ usage }) => ({ usage, destroy() {} }),
  queue: {
    writeBuffer(buffer, _at, data, from = 0, n = data.length) {
      if (buffer.usage & GPUBufferUsage.VERTEX) corners = data.slice(from, from + n)
      if (buffer.usage & GPUBufferUsage.STORAGE) infoBuf = data.slice(from, from + n)
    },
  },
}
const pass = await under(device, 'rgba16float')
const view = { eye: [0, 0, 0], right: [1, 0, 0], up: [0, 1, 0], forward: [0, 0, 1], tanHalf: 0.5 }, to = { size: [1920, 1080] }
/** Where the shade's middle is laid under a car at (500, 300), read off its uploaded 5×4 grid vertices. */
function laid(sun, { drawn = false, ...more } = {}) {
  corners = null; infoBuf = null
  pass.prepare(to, view, [{ at: [500, 6, 300], yaw: 0.6, half: [24, 10], high: 12, lift: 0, ...more }], () => 0, 0.8, sun, undefined, 1, 1, drawn)
  const at = []
  for (let i = 0; i < UNDER_GRID_VERTS; i++) at.push([corners[i * UNDER_VERT_WORDS] - 500, corners[i * UNDER_VERT_WORDS + 2] - 300])
  const mean = (k) => (Math.min(...at.map((p) => p[k])) + Math.max(...at.map((p) => p[k]))) / 2
  return [mean(0), mean(1)]
}
const far = ([x, z]) => Math.hypot(x, z), near = (p) => far(p) < 0.01, say = (p) => `${(far(p) / 10).toFixed(2)} m`
const dawn = [0.8, 0.15, 0.58], noon = [0.1, 0.99, 0.1], night = [0.8, -0.2, 0.58]

const own = laid(dawn, { drawn: true })
check(near(own), `with the sun's own shadow of the car drawn, the shade lies under the car at dawn (${say(own)} to the side)`)
const thrown = laid(dawn)
check(far(thrown) > 5 && far(thrown) <= 8.01 && thrown[0] * dawn[0] + thrown[1] * dawn[2] < 0, `where no such shadow is drawn it stands in for it, away from the sun (${say(thrown)})`)
check(far(laid(noon)) < 2, `and hardly moves with the sun overhead (${say(laid(noon))})`)
check(near(laid(night)) && near(laid(dawn, { scorch: 0.9 })), 'at night it lies under the car, and a burn on the road is never moved')

// ── Hill-conforming 5×4 grid conformance across steep crest (up-slope & cross-slope) ──
{
  const crest = (x, _y, z) => 100 - 0.015 * (x - 500) ** 2 - 0.012 * (z - 300) ** 2
  for (const [label, yaw] of [['up-slope', 0], ['cross-slope', Math.PI / 2]]) {
    corners = null
    const okPrep = pass.prepare(to, view, [{ at: [500, 106, 300], yaw, half: [23, 10], high: 14, lift: 0 }], crest, 1, noon, undefined, 1, 1, true)
    check(okPrep && corners.length === UNDER_GRID_VERTS * UNDER_VERT_WORDS, `5x4 hill grid uploads ${UNDER_GRID_VERTS} verts (${label})`)
    let maxErr = 0, minY = Infinity, maxY = -Infinity
    for (let i = 0; i < UNDER_GRID_VERTS; i++) {
      const vx = corners[i * UNDER_VERT_WORDS + 0]
      const vy = corners[i * UNDER_VERT_WORDS + 1]
      const vz = corners[i * UNDER_VERT_WORDS + 2]
      const expY = crest(vx, 106, vz) + UNDER_LIFT_CAR
      maxErr = Math.max(maxErr, Math.abs(vy - expY))
      minY = Math.min(minY, vy); maxY = Math.max(maxY, vy)
    }
    const midIdx = Math.floor(UNDER_GRID_V / 2) * UNDER_GRID_U + Math.floor(UNDER_GRID_U / 2)
    const midY = corners[midIdx * UNDER_VERT_WORDS + 1]
    const cornerAvgY = (corners[1] + corners[(UNDER_GRID_U - 1) * UNDER_VERT_WORDS + 1] + corners[(UNDER_GRID_VERTS - UNDER_GRID_U) * UNDER_VERT_WORDS + 1] + corners[(UNDER_GRID_VERTS - 1) * UNDER_VERT_WORDS + 1]) / 4
    check(maxErr < 1e-3 && midY > cornerAvgY + 4.0, `${label} crest conforms at interior grid verts (err=${maxErr.toFixed(4)}, crown lift ${(midY - cornerAvgY).toFixed(2)} cells over corners)`)
  }
}

// ── Steep SF slopes (25% and 31.5%) with a `y`-respecting `world_under` ground function (`bay/query.rs` semantics) ──
// When `world_under` starts inside solid terrain (`y <= top`), it returns `floor(y) + 1`, NOT the road surface.
// Up-slope and cross-slope grids (with or without explicit `slope` quaternion) must NEVER sink into the uphill road,
// and must stay below a low overhead garage ceiling (+22 cells) or bridge deck (+45 cells).
{
  const yAwareGround = (surface, ceilingDelta = Infinity) => (x, y, z) => {
    const top = surface(x, z)
    if (Number.isFinite(ceilingDelta) && y >= top + ceilingDelta) return top + ceilingDelta
    if (y <= top) return Math.floor(y) + 1
    return top
  }
  const quatMul = (a, b) => [
    a[3] * b[0] + a[0] * b[3] + a[1] * b[2] - a[2] * b[1],
    a[3] * b[1] - a[0] * b[2] + a[1] * b[3] + a[2] * b[0],
    a[3] * b[2] + a[0] * b[1] - a[1] * b[0] + a[2] * b[3],
    a[3] * b[3] - a[0] * b[0] - a[1] * b[1] - a[2] * b[2],
  ]
  const quatFromEuler = (yaw, pitch, roll) => {
    // Intrinsic Y (yaw) -> local Z (pitch, uphill +X) -> local X (roll, uphill +Z).
    const qy = [0, Math.sin(yaw * 0.5), 0, Math.cos(yaw * 0.5)]
    const qp = [0, 0, Math.sin(pitch * 0.5), Math.cos(pitch * 0.5)]
    const qr = [Math.sin(roll * 0.5), 0, 0, Math.cos(roll * 0.5)]
    return quatMul(quatMul(qy, qp), qr)
  }

  for (const grade of [0.25, 0.315]) {
    const pitch = Math.atan(grade)
    for (const [mode, surfFn, yaw, q] of [
      [`${(grade * 100).toFixed(1)}% up-slope (+X)`, (x, _z) => 100 + grade * (x - 500), 0, quatFromEuler(0, pitch, 0)],
      [`${(grade * 100).toFixed(1)}% cross-slope (+Z)`, (_x, z) => 100 + grade * (z - 300), 0, quatFromEuler(0, 0, -pitch)],
      [`${(grade * 100).toFixed(1)}% yawed 60deg up-slope`, (x, z) => 100 + grade * ((x - 500) * Math.cos(Math.PI / 3) - (z - 300) * Math.sin(Math.PI / 3)), Math.PI / 3, quatFromEuler(Math.PI / 3, pitch, 0)],
    ]) {
      for (const withSlope of [true, false]) {
        corners = null
        const slope = withSlope ? shadeSlopeFromQuat(q) : undefined
        const g = yAwareGround(surfFn, 22) // 2.2 m garage ceiling overhead!
        const okPrep = pass.prepare(to, view, [{ at: [500, 107, 300], yaw, half: [23, 10], high: 14, lift: 0, ...(slope ? { slope } : {}) }], g, 1, noon, undefined, 1, 1, true)
        let minClear = Infinity, maxClear = -Infinity
        for (let i = 0; i < UNDER_GRID_VERTS; i++) {
          const vx = corners[i * UNDER_VERT_WORDS + 0]
          const vy = corners[i * UNDER_VERT_WORDS + 1]
          const vz = corners[i * UNDER_VERT_WORDS + 2]
          const clearance = vy - surfFn(vx, vz)
          minClear = Math.min(minClear, clearance)
          maxClear = Math.max(maxClear, clearance)
        }
        check(
          okPrep && Math.abs(minClear - UNDER_LIFT_CAR) < 1e-3 && Math.abs(maxClear - UNDER_LIFT_CAR) < 1e-3,
          `${mode} (${withSlope ? 'with slope' : 'no slope'}) hugs uphill road & avoids +2.2m ceiling (clear=${minClear.toFixed(3)}..${maxClear.toFixed(3)})`,
        )
      }
    }
  }
  const s315 = shadeSlopeFromQuat(quatFromEuler(Math.PI / 4, Math.atan(0.315), 0))
  check(Math.abs(s315[0] - 0.315) < 0.005 && Math.abs(s315[1]) < 0.005, `shadeSlopeFromQuat extracts exact 31.5% slope across arbitrary yaw (${s315[0].toFixed(4)}, ${s315[1].toFixed(4)})`)
  const sFlipped = shadeSlopeFromQuat([1, 0, 0, 0])
  check(sFlipped[0] === 0 && sFlipped[1] === 0, `shadeSlopeFromQuat returns [0,0] for upside-down car`)

  // Solid facades & poles beside a car must NOT climb walls (`world_under` returns `floor(y)+1` when starting inside solid),
  // while a normal 1.5-cell kerb is still followed accurately.
  {
    const car = { at: [500, 7, 300], yaw: 0, half: [23, 10], high: 14, lift: 0 }
    // 1) Facade 1.5 m (15 cells) from car side (car edge at z=310, facade starts at z=325, 12 m tall)
    corners = null
    pass.prepare(to, view, [car], yAwareGround((_x, z) => (z >= 325 ? 120 : 0)), 1, noon, undefined, 1, 1, true)
    let maxWallY15 = -Infinity
    for (let i = 0; i < UNDER_GRID_VERTS; i++) maxWallY15 = Math.max(maxWallY15, corners[i * UNDER_VERT_WORDS + 1])
    check(Math.abs(maxWallY15 - UNDER_LIFT_CAR) < 1e-3, `facade 1.5 m from car side stays on road plane (maxY=${maxWallY15.toFixed(3)})`)

    // 2) Facade touching car side (z >= 310, 12 m tall)
    corners = null
    pass.prepare(to, view, [car], yAwareGround((_x, z) => (z >= 310 ? 120 : 0)), 1, noon, undefined, 1, 1, true)
    let maxWallTouch = -Infinity
    for (let i = 0; i < UNDER_GRID_VERTS; i++) maxWallTouch = Math.max(maxWallTouch, corners[i * UNDER_VERT_WORDS + 1])
    check(Math.abs(maxWallTouch - UNDER_LIFT_CAR) < 1e-3, `facade touching car side stays on road plane (maxY=${maxWallTouch.toFixed(3)})`)

    // 3) Utility pole landing directly on a grid vertex (x=519.5, z=326, 6 m tall)
    corners = null
    pass.prepare(to, view, [car], yAwareGround((x, z) => (Math.abs(x - 519.5) < 2 && Math.abs(z - 326) < 2 ? 60 : 0)), 1, noon, undefined, 1, 1, true)
    let maxPoleY = -Infinity
    for (let i = 0; i < UNDER_GRID_VERTS; i++) maxPoleY = Math.max(maxPoleY, corners[i * UNDER_VERT_WORDS + 1])
    check(Math.abs(maxPoleY - UNDER_LIFT_CAR) < 1e-3, `pole on grid vertex stays on road plane (maxY=${maxPoleY.toFixed(3)})`)

    // 4) Normal 1.5-cell kerb beside car (z >= 312) is followed cleanly
    corners = null
    pass.prepare(to, view, [car], yAwareGround((_x, z) => (z >= 312 ? 1.5 : 0)), 1, noon, undefined, 1, 1, true)
    let minKerbRoadY = Infinity, maxKerbY = -Infinity
    for (let i = 0; i < UNDER_GRID_VERTS; i++) {
      const vy = corners[i * UNDER_VERT_WORDS + 1]
      minKerbRoadY = Math.min(minKerbRoadY, vy)
      maxKerbY = Math.max(maxKerbY, vy)
    }
    check(Math.abs(minKerbRoadY - UNDER_LIFT_CAR) < 1e-3 && Math.abs(maxKerbY - (1.5 + UNDER_LIFT_CAR)) < 1e-3, `normal 1.5-cell kerb is still followed (road=${minKerbRoadY.toFixed(3)}, kerb=${maxKerbY.toFixed(3)})`)
  }
}

// ── Parked-car ground height cache: hit when still, invalidate on move & terrain edit ──
{
  let lookups = 0
  let floorH = 12
  const gFn = (x, _y, z) => { lookups++; return floorH + 0.01 * (x - 200) }
  const parked = { at: [200, 18, 200], yaw: 0.2, half: [22, 10], high: 14, lift: 0, cacheKey: -77 }
  const vClose = { eye: [200, 30, 120], right: [1, 0, 0], up: [0, 1, 0], forward: [0, 0, 1], tanHalf: 0.5 }
  pass.prepare(to, vClose, [parked], gFn, 1, noon, undefined, 1, 1, true, 0)
  const firstLookups = lookups
  check(firstLookups === UNDER_GRID_VERTS && pass.stats.cacheMisses === 1 && pass.stats.cacheHits === 0, `parked car populates cache on frame 1 (${firstLookups} lookups)`)

  lookups = 0
  pass.prepare(to, vClose, [parked], gFn, 1, noon, undefined, 1, 1, true, 0)
  check(lookups === 0 && pass.stats.cacheHits === 1 && pass.stats.groundSamples === 0, `stationary parked car hits ground cache with 0 lookups on frame 2`)

  // Moving the car invalidates its cache entry
  lookups = 0
  const moved = { ...parked, at: [201.5, 18, 200] }
  pass.prepare(to, vClose, [moved], gFn, 1, noon, undefined, 1, 1, true, 0)
  check(lookups === UNDER_GRID_VERTS && pass.stats.cacheMisses === 1, `moving car invalidates ground cache (${lookups} lookups)`)

  // Stationary at new spot hits cache again
  lookups = 0
  pass.prepare(to, vClose, [moved], gFn, 1, noon, undefined, 1, 1, true, 0)
  check(lookups === 0 && pass.stats.cacheHits === 1, `car re-caches at new pose (0 lookups)`)

  // Ground edit (editSeq increments) invalidates cache and picks up carved floor height
  lookups = 0
  floorH = 4
  pass.prepare(to, vClose, [moved], gFn, 1, noon, undefined, 1, 1, true, 1, 0)
  const newY = corners[1] + vClose.eye[1]
  check(lookups === UNDER_GRID_VERTS && Math.abs(newY - (4 + UNDER_LIFT_CAR + 0.01 * (corners[0] + vClose.eye[0] - 200))) < 0.02, `world edit invalidates parked ground cache & updates height (lookups=${lookups}, y=${newY.toFixed(2)})`)

  // Bay terrain pack load (`bay_road_epoch` increments) also invalidates cache so parked cars never keep stale pre-pack heights
  lookups = 0
  floorH = 9.5
  pass.prepare(to, vClose, [moved], gFn, 1, noon, undefined, 1, 1, true, 1, 1)
  const packY = corners[1] + vClose.eye[1]
  check(lookups === UNDER_GRID_VERTS && Math.abs(packY - (9.5 + UNDER_LIFT_CAR + 0.01 * (corners[0] + vClose.eye[0] - 200))) < 0.02, `bay_road_epoch change invalidates parked ground cache & updates height (lookups=${lookups}, y=${packY.toFixed(2)})`)
}

// ── Smooth distance fade (75 m -> 110 m, no hard cutoff) ──
{
  const vFwd = { eye: [0, 15, 0], right: [1, 0, 0], up: [0, 1, 0], forward: [0, 0, 1], tanHalf: 0.5 }
  const dists = [200, UNDER_FADE_START, 850, 925, 1025, UNDER_FADE_END, 1250]
  const darks = dists.map((z) => {
    infoBuf = null
    const drew = pass.prepare(to, vFwd, [{ at: [0, 6, z], yaw: 0, half: [22, 10], high: 14, lift: 0 }], () => 0, 1, noon, undefined, 1, 1, true)
    return drew ? infoBuf[3] : 0
  })
  check(darks[0] > 0.99 && darks[1] > 0.99, `full strength inside ${UNDER_FADE_START / 10} m (${darks[0].toFixed(3)}, ${darks[1].toFixed(3)})`)
  check(darks[2] < darks[1] && darks[3] < darks[2] && darks[4] < darks[3] && darks[4] > 0.01, `monotone smooth distance fade across ${UNDER_FADE_START / 10}-${UNDER_FADE_END / 10} m (${darks.slice(1, 5).map((d) => d.toFixed(3)).join(' -> ')})`)
  check(darks[5] === 0 && darks[6] === 0, `fades to exact 0 at/beyond ${UNDER_FADE_END / 10} m (${darks[5]}, ${darks[6]})`)
}

// ── Real per-car wheel data: wheelbase/track vary, lift fades, detach removes ──
{
  const compact = computeShadeWheels({
    size: [36, 12, 16], front: 0,
    feet: [{ at: [6, 3, 1], reach: 6 }, { at: [6, 3, 15], reach: 6 }, { at: [30, 3, 1], reach: 6 }, { at: [30, 3, 15], reach: 6 }],
    pos: [0, 6, 0], rot: [0, 0, 0, 1], groundUnder: () => 0,
  })
  const sedan = computeShadeWheels({
    size: [48, 12, 20], front: 0,
    feet: [{ at: [8, 3, 1.2], reach: 6 }, { at: [8, 3, 18.8], reach: 6 }, { at: [40, 3, 1.2], reach: 6 }, { at: [40, 3, 18.8], reach: 6 }],
    profile: { feet: [
      { radius: 3.4, width: 2.5, centerLat: 1.5, restHubY: 3.4 },
      { radius: 3.4, width: 2.5, centerLat: 18.5, restHubY: 3.4 },
      { radius: 3.4, width: 2.5, centerLat: 1.5, restHubY: 3.4 },
      { radius: 3.4, width: 2.5, centerLat: 18.5, restHubY: 3.4 },
    ] },
    pos: [0, 6, 0], rot: [0, 0, 0, 1], groundUnder: () => 0,
  })
  check(compact.length === 4 && sedan.length === 4, `both compact & sedan emit 4 real wheel lobes`)
  check(Math.abs(sedan[2].lx - sedan[0].lx) > Math.abs(compact[2].lx - compact[0].lx) + 6 && Math.abs(sedan[1].lz - sedan[0].lz) > Math.abs(compact[1].lz - compact[0].lz) + 2, `tire lobes reflect real wheelbase & track (compact ${(compact[2].lx - compact[0].lx).toFixed(1)}x${(compact[1].lz - compact[0].lz).toFixed(1)} vs sedan ${(sedan[2].lx - sedan[0].lx).toFixed(1)}x${(sedan[1].lz - sedan[0].lz).toFixed(1)})`)

  // Detach wheel 1 -> vanishes completely
  const detached = computeShadeWheels({
    size: [48, 12, 20], front: 0, detachedMask: 1 << 1,
    feet: [{ at: [8, 3, 1.2], reach: 6 }, { at: [8, 3, 18.8], reach: 6 }, { at: [40, 3, 1.2], reach: 6 }, { at: [40, 3, 18.8], reach: 6 }],
    pos: [0, 6, 0], rot: [0, 0, 0, 1], groundUnder: () => 0,
  })
  check(detached.length === 3 && detached.every((w) => !(w.lx < 0 && w.lz > 0)), `detached wheel lobe disappears cleanly (count=${detached.length})`)

  // Lift wheel by 2.75 cells -> ~50% weight; lift by 6 cells -> disappears
  const liftedMid = computeShadeWheels({
    size: [48, 12, 20], front: 0,
    feet: [{ at: [8, 3.3, 1.2], reach: 6 }, { at: [8, 3.3, 18.8], reach: 6 }, { at: [40, 3.3, 1.2], reach: 6 }, { at: [40, 3.3, 18.8], reach: 6 }],
    pos: [0, 6 + 2.75, 0], rot: [0, 0, 0, 1], groundUnder: () => 0,
  })
  const liftedHigh = computeShadeWheels({
    size: [48, 12, 20], front: 0,
    feet: [{ at: [8, 3.3, 1.2], reach: 6 }, { at: [8, 3.3, 18.8], reach: 6 }, { at: [40, 3.3, 1.2], reach: 6 }, { at: [40, 3.3, 18.8], reach: 6 }],
    pos: [0, 6 + 7.0, 0], rot: [0, 0, 0, 1], groundUnder: () => 0,
  })
  check(liftedMid.length === 4 && liftedMid[0].weight > 0.35 && liftedMid[0].weight < 0.65 && liftedHigh.length === 0, `wheel lift fades lobes smoothly (mid w=${liftedMid[0]?.weight.toFixed(2)}, high count=${liftedHigh.length})`)
}

// ── Frame wiring, parked-only draw gate, and zero-doubling parked↔living transition ──
// (Full `kits/open-world/street` `meshShades()` handover + `frame-overlays.ts` wiring live in
// `games/voxels-world/test/overlay-pass.mjs` so Layer 1 `engine/` never imports `kits/` or `games/`.)

// The shader is one a browser takes.
const naga = [process.env.NAGA, join(homedir(), '.cargo/bin/naga')].find((p) => p && existsSync(p)) ?? 'naga'
const read = spawnSync(naga, ['--stdin-file-path', 'under.wgsl'], { input: wgsl, encoding: 'utf8' })
if (read.error?.code === 'ENOENT') console.log('  skip  naga is not installed: the shader was not validated')
else check(read.status === 0, `naga accepts the shader${read.status === 0 ? '' : `: ${read.error ?? read.stderr + read.stdout}`}`)

/** The shader's look at the sun as a function here: `sunOnGround` as written, or, without one, the single look skyShare made. */
function groundSun(sunlit) {
  const body = wgsl.match(/fn sunOnGround\(p: vec3f\) -> f32 \{\n([\s\S]*?)\n\}/)?.[1]
  if (!body) return (p) => Math.max(sunlit(p), 0)
  const looks = [...wgsl.match(/const SUN_LOOKS = array<vec2f, \d+>\((.*)\);/)[1].matchAll(/vec2f\(([-\d.]+), ([-\d.]+)\)/g)].map((m) => ({ x: +m[1], y: +m[2] }))
  const js = body.replace(/\b(\d+)u\b/g, '$1').replace(/\bvar\b/g, 'let')
  return new Function('SUN_LOOKS', 'sunlit', 'vec3f', 'max', `return (p) => { ${js} }`)(looks, sunlit, (x, y, z) => ({ x, y, z }), Math.max)
}
check(/let sun = sunOnGround\(/.test(wgsl), 'the shade asks for the sun over a patch of ground, not at one place')
// A house's shade over flat ground, its edge at `turn` to the map, a cell a texel. sunlit() blends the four texels round a place
// (march/wgsl-lib.ts); each is all sun or all shade.
let steepest = 0, back = 0, off = 0, spill = 0
for (let turn = 0; turn < 360; turn += 15) {
  const nx = Math.cos(turn * Math.PI / 180), nz = Math.sin(turn * Math.PI / 180)
  const texel = (i, j) => ((i + 0.5) * nx + (j + 0.5) * nz > 0 ? 1 : 0)
  const seen = groundSun(({ x, z }) => {
    const i = Math.floor(x - 0.5), j = Math.floor(z - 0.5), u = x - 0.5 - i, v = z - 0.5 - j
    return (texel(i, j) * (1 - u) + texel(i + 1, j) * u) * (1 - v) + (texel(i, j + 1) * (1 - u) + texel(i + 1, j + 1) * u) * v
  })
  // Across the edge at places along it, so that the stair of texels is met at every phase.
  for (let along = 0; along < 12; along += 0.37) {
    const at = (d) => seen({ x: d * nx - along * nz, y: 0, z: d * nz + along * nx })
    for (let d = -5; d <= 5; d += 0.1) {
      steepest = Math.max(steepest, at(d + 1) - at(d)); back = Math.max(back, at(d) - at(d + 0.1))
      if (d <= -3) spill = Math.max(spill, at(d)); else if (d >= 3) spill = Math.max(spill, 1 - at(d))
    }
    off = Math.max(off, Math.abs(at(0) - 0.5))
  }
}
const pc = (n) => `${(n * 100).toFixed(0)}%`
check(steepest <= 0.6, `where a house's shade crosses the road no cell takes more than 60% of the change (${pc(steepest)})`)
check(off <= 0.3 && back <= 0.02 && spill <= 0.001, `the change is where the edge is (${pc(off)} off the middle at most), one way only (${pc(back)} back) and over within 3 cells (${pc(spill)} left)`)

console.log(failed ? `under-shade: ${failed} failed` : 'under-shade: passed')
process.exitCode = failed ? 1 : 0
