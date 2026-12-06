// The source gate (engine/sf/source-gate.mjs, #584) on synthetic cars: a symmetric box car with round arches, one
// handle per door and four round wheels passes; a doubled handle, a lobed wheel, a small wheel ahead of its arch, a
// crumpled panel and a dented side each fail the check that owns them. Needs engine/page/core.wasm (`npm --prefix engine run core`).
import assert from 'node:assert/strict'
import { judgeSource, measureWheel, fitCircle } from '../sf/source-gate.mjs'

// A 4.6 m car: body from y .3 to 1.3, 1.8 wide; wheels of radius .33 at x .9 and 3.7 under arches of radius .4.
const CAR = { L: 4.6, y0: 0.3, y1: 1.3, half: 0.9, step: 0.02, wheelR: 0.33, archR: 0.4, axles: [0.9, 3.7] }

function makeMesh() {
  const positions = [], normals = [], uvs = [], indices = []
  const quad = (corners, n) => {
    const base = positions.length / 3
    for (const c of corners) { positions.push(...c); normals.push(...n); uvs.push(0.5, 0.5) }
    indices.push(base, base + 1, base + 2, base, base + 2, base + 3)
  }
  return { positions, normals, uvs, indices, quad }
}

/** The body as flat grid faces (sides with arch cut-outs, top, ends) plus any extra boxes (handles). */
function boxCar({ handles = [], crumple = false, dent = 0 } = {}) {
  const m = makeMesh(), { L, y0, y1, half, step, archR, axles } = CAR
  const inArch = (x, y) => axles.some((ax) => Math.hypot(x - ax, y - CAR.wheelR) < archR)
  for (const side of [1, -1]) {
    for (let x = 0; x < L - 1e-9; x += step) for (let y = y0; y < y1 - 1e-9; y += step) {
      if (inArch(x + step / 2, y + step / 2)) continue
      // `dent` pushes the right side in over its rear half: the car is no longer symmetric.
      const z = side * (half - (side > 0 && x >= L / 2 ? dent : 0)), c = [[x, y, z], [x + step, y, z], [x + step, y + step, z], [x, y + step, z]]
      m.quad(side > 0 ? c : [c[0], c[3], c[2], c[1]], [0, 0, side])
    }
  }
  for (let x = 0; x < L - 1e-9; x += step) for (let z = -half; z < half - 1e-9; z += step) m.quad([[x, y1, z], [x, y1, z + step], [x + step, y1, z + step], [x + step, y1, z]], [0, 1, 0])
  for (const [x, nx] of [[0, -1], [L, 1]]) for (let z = -half; z < half - 1e-9; z += step) for (let y = y0; y < y1 - 1e-9; y += step) m.quad([[x, y, z], [x, y + step, z], [x, y + step, z + step], [x, y, z + step]], [nx, 0, 0])
  // Handles: 25 x 5 cm at the side, 3 cm proud, walls sloping in 1.5 cm to a smaller face (flat-shaded).
  for (const { x, side } of handles) {
    const z0 = side * half, z1 = side * (half + 0.03), i = 0.015
    const outer = [[x - 0.125, 0.775], [x + 0.125, 0.775], [x + 0.125, 0.825], [x - 0.125, 0.825]]
    const inner = [[x - 0.125 + i, 0.775 + i], [x + 0.125 - i, 0.775 + i], [x + 0.125 - i, 0.825 - i], [x - 0.125 + i, 0.825 - i]]
    const face = (q) => (side > 0 ? q : [q[0], q[3], q[2], q[1]])
    m.quad(face(inner.map(([u, v]) => [u, v, z1])), [0, 0, side])
    for (let k = 0; k < 4; k++) {
      const [o0, o1, i1, i0] = [outer[k], outer[(k + 1) % 4], inner[(k + 1) % 4], inner[k]]
      // The wall's outward normal: away from the handle's centre in the side plane, and out of the side.
      const mx = (o0[0] + o1[0]) / 2 - x, my = (o0[1] + o1[1]) / 2 - 0.8, l = Math.hypot(mx, my)
      const n = [(mx / l) * 0.03, (my / l) * 0.03, side * i], nl = Math.hypot(...n)
      m.quad(face([[...o0, z0], [...o1, z0], [...i1, z1], [...i0, z1]]), n.map((v) => v / nl))
    }
  }
  if (crumple) {
    // Every vertex of the right side tilted up to 6 degrees, a different way each (a seeded LCG).
    let seed = 12345
    const rnd = () => ((seed = (seed * 1103515245 + 12345) >>> 0) / 2 ** 32) * 2 - 1
    for (let i = 0; i < m.normals.length; i += 3) {
      if (m.normals[i + 2] !== 1) continue
      const t = 0.1
      const n = [rnd() * t, rnd() * t, 1], l = Math.hypot(...n)
      m.normals[i] = n[0] / l; m.normals[i + 1] = n[1] / l; m.normals[i + 2] = n[2] / l
    }
  }
  return { positions: Float32Array.from(m.positions), normals: Float32Array.from(m.normals), uvs: Float32Array.from(m.uvs), indices: Uint32Array.from(m.indices) }
}

/** A wheel's rim as vertex rings: radius r(theta) = r (1 + lobe cos(3 theta)), centred at (x, r, z). */
function wheel(tag, x, z, { r = CAR.wheelR, lobe = 0 } = {}) {
  const p = []
  for (let k = 0; k < 32; k++) {
    const t = (k / 32) * 2 * Math.PI, rr = r * (1 + lobe * Math.cos(3 * t))
    for (const dz of [-0.1, 0.1]) p.push(x + rr * Math.cos(t), r + rr * Math.sin(t), z + dz)
  }
  return { tag, positions: Float32Array.from(p) }
}

const wheels = (opts = {}) => [
  wheel('FL', CAR.axles[0], 0.75, opts.FL), wheel('FR', CAR.axles[0], -0.75, opts.FR),
  wheel('RL', CAR.axles[1], 0.75, opts.RL), wheel('RR', CAR.axles[1], -0.75, opts.RR),
]
const texture = { width: 2, height: 2, data: new Uint8Array(16).fill(230) }
const judge = (body, ws = wheels()) => judgeSource({ body, wheels: ws, texture }, { doors: 2 })
const failing = (card) => Object.entries(card.checks).filter(([, c]) => c.status === 'fail').map(([n]) => n)

// Helpers on their own.
{
  const c = fitCircle(Array.from({ length: 20 }, (_, k) => [3 + 2 * Math.cos(k / 3), -1 + 2 * Math.sin(k / 3)]))
  assert.ok(Math.abs(c.cx - 3) < 1e-6 && Math.abs(c.cy + 1) < 1e-6 && Math.abs(c.r - 2) < 1e-6, 'circle fit')
  assert.ok(measureWheel(wheel('FL', 0, 0).positions).outOfRound < 0.01, 'a round wheel is round')
  assert.ok(measureWheel(wheel('FL', 0, 0, { lobe: 0.15 }).positions).outOfRound > 0.2, 'a lobed wheel is not')
}

const handles = [{ x: 2.4, side: 1 }, { x: 2.4, side: -1 }]

const good = await judge(boxCar({ handles }))
assert.equal(good.verdict, 'pass', `the symmetric box car passes: ${JSON.stringify(Object.fromEntries(Object.entries(good.checks).map(([n, c]) => [n, c.faults ?? c.status])))}`)
assert.equal(good.checks.features.handles.right.length, 1, 'one handle found on the right')
assert.equal(good.checks.features.handles.left.length, 1, 'one handle found on the left')
assert.equal(good.checks.paint.status, 'reported', 'the paint check is reported, not gated')

const doubled = await judge(boxCar({ handles: [...handles, { x: 2.95, side: 1 }] }))
assert.deepEqual(failing(doubled), ['features'], 'a doubled handle fails features only')
assert.match(doubled.checks.features.faults.join(' '), /2 handle-sized bumps on the right side/)
assert.match(doubled.checks.features.faults.join(' '), /no mirror/)
assert.match(doubled.checks.features.remedy, /regenerate/)

const lobed = await judge(boxCar({ handles }), wheels({ RL: { lobe: 0.15 } }))
assert.ok(failing(lobed).includes('wheels'), 'a lobed wheel fails wheels')
assert.match(lobed.checks.wheels.faults.join(' '), /RL is \d+% out of round/)

assert.deepEqual(good.checks.arches.warnings, [], 'round arches do not warn')

// The steiner's old split: a small wheel centred on a lobe dragged forward, ahead of its arch.
const ahead = await judge(boxCar({ handles }), [...wheels().slice(0, 2), wheel('RL', CAR.axles[1] - 0.25, 0.75, { r: 0.24 }), wheel('RR', CAR.axles[1] - 0.25, -0.75, { r: 0.24 })])
assert.ok(failing(ahead).includes('wheels'), 'a small rear axle fails wheels')
assert.match(ahead.checks.wheels.faults.join(' '), /radii differ/)
assert.match(ahead.checks.arches.faults.join(' '), /off its arch's centre/, 'a wheel ahead of its arch fails arches')

const crumpled = await judge(boxCar({ handles, crumple: true }))
assert.ok(failing(crumpled).includes('smoothness'), `a crumpled panel fails smoothness (fine ${crumpled.checks.smoothness.fine})`)
assert.match(crumpled.checks.smoothness.remedy, /source-fair/)

const dented = await judge(boxCar({ handles, dent: 0.1 }))
assert.ok(failing(dented).includes('symmetry'), `a side pushed in 10 cm fails symmetry (p95 ${dented.checks.symmetry.sideP95Cells} cells)`)

// No wheel components: the wheel and arch checks are not measured, and the verdict is never a pass.
const bare = await judge(boxCar({ handles }), [])
assert.equal(bare.checks.wheels.status, 'not measured')
assert.equal(bare.verdict, 'incomplete')
// No door count: the handle rule is not measured.
const noDoors = await judgeSource({ body: boxCar({ handles }), wheels: wheels(), texture })
assert.equal(noDoors.checks.features.status, 'not measured')
assert.equal(noDoors.verdict, 'incomplete')

console.log(`source-gate: box car passes; doubled handle, lobed wheel, wheel ahead of its arch, crumpled panel and dented side fail (${good.triangles} triangles, ${good.seconds.paint} s a car)`)
