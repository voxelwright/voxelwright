// How deep a point is inside something drawn, for things that must not go through each other: a skinned body, or a mesh
// held or worn. A solid is a grid of 5 mm over the mesh at rest, filled from outside (so a sleeve, a lining or an open
// jacket is no hole in it), with the distance to its surface in every cell. A posed body is asked by taking the point
// back through the joints to the body at rest, weights and all. `honesty` in weapon-clearance.mjs says how well that does.
//   node kits/test/motion/solid.mjs        runs its own tests, at the foot (`runners` does, through tooling-guards.test.mjs)
import { followerRig, poseFollowers } from '../../../engine/page/character-followers.ts'
import { CHR_STATIC_FLOATS } from '../../../engine/page/character-format.ts'

const FAR = 1e9
/** The most cells a grid may have, and the most samples its triangles may take: the largest body of the roster has 9.6 million cells and takes 1.3 million samples. */
const MOST = 64_000_000

/** The longest side of a triangle. */
const longest = (a, b, c) => Math.max(Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]), Math.hypot(c[0] - a[0], c[1] - a[1], c[2] - a[2]), Math.hypot(c[0] - b[0], c[1] - b[1], c[2] - b[2]))
/** Whether a triangle has any area to speak of, and is not a point or a line. */
const spreads = (a, b, c, long) => {
  const x = b[0] - a[0], y = b[1] - a[1], z = b[2] - a[2], u = c[0] - a[0], v = c[1] - a[1], w = c[2] - a[2]
  return Math.hypot(y * w - z * v, z * u - x * w, x * v - y * u) > 1e-7 * long * long
}
/** How many pieces a side is cut in, so that no cell a triangle goes through is missed. */
const cutsOf = (long, step) => Math.max(1, Math.ceil(long / (step * 0.7)))

/** Exact squared distance (in grid steps) to the nearest cell where `on` holds, by lines along each axis in turn. */
function distances(on, [nx, ny, nz]) {
  const d = new Float32Array(on.length)
  for (let i = 0; i < d.length; i++) d[i] = on[i] ? 0 : FAR
  const most = Math.max(nx, ny, nz), f = new Float64Array(most), v = new Int32Array(most), z = new Float64Array(most + 1)
  const line = (o, step, n) => {
    let any = false
    for (let i = 0; i < n; i++) { f[i] = d[o + i * step]; any ||= f[i] < FAR }
    if (!any) return
    let k = 0
    v[0] = 0; z[0] = -Infinity; z[1] = Infinity
    for (let q = 1; q < n; q++) {
      let s = (f[q] + q * q - f[v[k]] - v[k] * v[k]) / (2 * (q - v[k]))
      while (s <= z[k]) { k--; s = (f[q] + q * q - f[v[k]] - v[k] * v[k]) / (2 * (q - v[k])) }
      v[++k] = q; z[k] = s; z[k + 1] = Infinity
    }
    k = 0
    for (let q = 0; q < n; q++) { while (z[k + 1] < q) k++; d[o + q * step] = (q - v[k]) ** 2 + f[v[k]] }
  }
  for (let y = 0; y < ny; y++) for (let x = 0; x < nx; x++) line(y * nx + x, nx * ny, nz)
  for (let k = 0; k < nz; k++) for (let x = 0; x < nx; x++) line(k * nx * ny + x, nx, ny)
  for (let k = 0; k < nz; k++) for (let y = 0; y < ny; y++) line((k * ny + y) * nx, 1, nx)
  return d
}

/**
 * A solid from triangles: `at(i)` is a corner, `corners` how many (three to a triangle), `step` the grid in the mesh's own units.
 * `shut`: gaps up to twice this wide are closed (an open cuff). `mark(i)` is kept for the cells nearest to that corner.
 * A triangle that is a point or a line is no surface and is passed over. What would take over `MOST` cells or samples is refused before any of it is made.
 */
export function solidOf(at, corners, step, shut = 0) {
  if (!(Number.isSafeInteger(corners) && corners >= 3 && corners % 3 === 0)) throw new Error(`solidOf: corners must be a whole number of triangles, three to each (${corners})`)
  if (!(Number.isFinite(step) && step > 0)) throw new Error(`solidOf: step must be a finite number above 0 (${step})`)
  if (!(Number.isFinite(shut) && shut >= 0)) throw new Error(`solidOf: shut must be a finite number, 0 or more (${shut})`)
  const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity]
  const corner = (i) => {
    const p = at(i)
    if (!(p?.length >= 3)) throw new Error(`solidOf: corner ${i} of ${corners} is missing`)
    if (!(Number.isFinite(p[0]) && Number.isFinite(p[1]) && Number.isFinite(p[2]))) throw new Error(`solidOf: corner ${i} is not at a finite place (${p[0]}, ${p[1]}, ${p[2]})`)
    for (let k = 0; k < 3; k++) { lo[k] = Math.min(lo[k], p[k]); hi[k] = Math.max(hi[k], p[k]) }
    return [p[0], p[1], p[2]]
  }
  let samples = 0, surface = false
  for (let t = 0; t < corners; t += 3) {
    const a = corner(t), b = corner(t + 1), c = corner(t + 2), long = longest(a, b, c), cuts = cutsOf(long, step)
    samples += (cuts + 1) * (cuts + 2) / 2
    if (!(samples <= MOST)) throw new Error(`solidOf: a step of ${step} is too fine for these triangles (over ${MOST} samples)`)
    surface ||= spreads(a, b, c, long)
  }
  if (!surface) throw new Error('solidOf: no triangle has any area')
  const pad = 4 * step + 2 * shut
  for (let k = 0; k < 3; k++) { lo[k] -= pad; hi[k] += pad }
  const n = [0, 1, 2].map((k) => Math.ceil((hi[k] - lo[k]) / step) + 1), [nx, ny] = n, all = n[0] * n[1] * n[2]
  if (!(n.every(Number.isSafeInteger) && all <= MOST)) throw new Error(`solidOf: a grid of ${n.join(' by ')} cells is too big (over ${MOST}): step ${step}, shut ${shut}`)
  const skin = new Uint8Array(all), near = new Int32Array(all).fill(-1)
  const cell = (p) => Math.round((p[0] - lo[0]) / step) + nx * (Math.round((p[1] - lo[1]) / step) + ny * Math.round((p[2] - lo[2]) / step))
  for (let t = 0; t + 2 < corners; t += 3) {
    const a = [...at(t)], b = [...at(t + 1)], c = [...at(t + 2)]
    const long = longest(a, b, c), cuts = cutsOf(long, step)
    if (!spreads(a, b, c, long)) continue
    for (let i = 0; i <= cuts; i++) for (let j = 0; j <= cuts - i; j++) {
      const u = i / cuts, v = j / cuts, w = 1 - u - v
      const o = cell([a[0] * w + b[0] * u + c[0] * v, a[1] * w + b[1] * u + c[1] * v, a[2] * w + b[2] * u + c[2] * v])
      skin[o] = 1
      if (near[o] < 0) near[o] = w >= u && w >= v ? t : u >= v ? t + 1 : t + 2
    }
  }
  // Shut the gaps, fill from a corner of the box, and give back what the shutting put on.
  let wall = skin
  if (shut) { const d = distances(skin, n), r = (shut / step) ** 2; wall = d.map((x) => +(x <= r)) }
  const out = new Uint8Array(all), queue = new Int32Array(all)
  let head = 0, tail = 0
  queue[tail++] = 0; out[0] = 1
  const steps = [1, -1, nx, -nx, nx * ny, -nx * ny]
  while (head < tail) {
    const o = queue[head++], x = o % nx, y = Math.floor(o / nx) % ny, z = Math.floor(o / (nx * ny))
    for (let s = 0; s < 6; s++) {
      if (s === 0 && x === nx - 1 || s === 1 && x === 0 || s === 2 && y === ny - 1 || s === 3 && y === 0 || s === 4 && z === n[2] - 1 || s === 5 && z === 0) continue
      const q = o + steps[s]
      if (!out[q] && !wall[q]) { out[q] = 1; queue[tail++] = q }
    }
  }
  if (shut) { const d = distances(out, n), r = (shut / step) ** 2; for (let i = 0; i < all; i++) out[i] = +(d[i] <= r && !skin[i]) }
  // Which corner each cell is nearest to: spread from the skin, a step at a time.
  head = tail = 0
  for (let i = 0; i < all; i++) if (near[i] >= 0) queue[tail++] = i
  while (head < tail) {
    const o = queue[head++], x = o % nx, y = Math.floor(o / nx) % ny, z = Math.floor(o / (nx * ny))
    for (let s = 0; s < 6; s++) {
      if (s === 0 && x === nx - 1 || s === 1 && x === 0 || s === 2 && y === ny - 1 || s === 3 && y === 0 || s === 4 && z === n[2] - 1 || s === 5 && z === 0) continue
      const q = o + steps[s]
      if (near[q] < 0) { near[q] = near[o]; queue[tail++] = q }
    }
  }
  const outside = distances(out, n), inside = distances(out.map((x) => 1 - x), n), depth = new Float32Array(all)
  // (A cell the skin runs through is half in and half out.)
  for (let i = 0; i < all; i++) depth[i] = step * (out[i] ? -Math.sqrt(inside[i]) + 0.5 : Math.sqrt(outside[i]) - 0.5)
  const f = [0, 0, 0], g = [0, 0, 0]
  /** How deep (`> 0`) or how far off (`< 0`) a point of the mesh's own space is, or -Infinity outside the grid. */
  const deep = (x, y, z) => {
    f[0] = (x - lo[0]) / step; f[1] = (y - lo[1]) / step; f[2] = (z - lo[2]) / step
    for (let k = 0; k < 3; k++) { if (!(f[k] >= 0 && f[k] < n[k] - 1)) return -Infinity; g[k] = Math.floor(f[k]); f[k] -= g[k] }
    const o = g[0] + nx * (g[1] + ny * g[2]), row = (q) => depth[q] + (depth[q + 1] - depth[q]) * f[0]
    const a = row(o), b = row(o + nx), c = row(o + nx * ny), d = row(o + nx * ny + nx), lower = a + (b - a) * f[1], upper = c + (d - c) * f[1]
    return lower + (upper - lower) * f[2]
  }
  const nearest = (x, y, z) => {
    const p = [x, y, z]
    for (let k = 0; k < 3; k++) if (!(p[k] >= lo[k] && p[k] <= hi[k] - step)) return -1
    return near[cell(p)]
  }
  return { deep, nearest, litres: depth.reduce((s, d) => s + (d > 0 ? step ** 3 : 0), 0) }
}

const inverse = (J, o, out) => {
  const a = J[o], b = J[o + 4], c = J[o + 8], d = J[o + 1], e = J[o + 5], f = J[o + 9], g = J[o + 2], h = J[o + 6], i = J[o + 10], x = J[o + 12], y = J[o + 13], z = J[o + 14]
  const A = e * i - f * h, B = f * g - d * i, C = d * h - e * g, k = 1 / (a * A + b * B + c * C)
  const m = [A, B, C, c * h - b * i, a * i - c * g, b * g - a * h, b * f - c * e, c * d - a * f, a * e - b * d]
  for (let q = 0; q < 9; q++) out[q] = m[q] * k
  out[9] = -(out[0] * x + out[3] * y + out[6] * z); out[10] = -(out[1] * x + out[4] * y + out[7] * z); out[11] = -(out[2] * x + out[5] * y + out[8] * z)
}

const PARTS = [
  ['head', /Head|Neck/], ['left hand', /LeftHand/], ['right hand', /RightHand/], ['left forearm', /LeftForeArm/], ['right forearm', /RightForeArm/],
  ['left upper arm', /LeftArm/], ['right upper arm', /RightArm/], ['torso', /Hips|Spine|Shoulder/], ['left leg', /Left(UpLeg|Leg|Foot|Toe)/], ['right leg', /Right(UpLeg|Leg|Foot|Toe)/],
]
export const partOf = (name) => PARTS.find(([, is]) => is.test(name))?.[0] ?? null

/** The solid of a character pack: `pose(J, model)` sets it as drawn, then `into(point, parts)` is how deep a world point is in it. */
export function bodySolid(asset) {
  const V = asset.staticVertices, F = CHR_STATIC_FLOATS, I = asset.indices, W = asset.skinWeights, K = asset.skinJoints, joints = asset.jointNodes.length
  const corners = asset.levels?.[0]?.indexCount ?? I.length, p = [0, 0, 0]
  const at = (i) => { const o = I[i] * F; p[0] = V[o]; p[1] = V[o + 1]; p[2] = V[o + 2]; return p }
  const cells = asset.bounds?.heightCells
  if (!(cells > 0 && Number.isFinite(cells))) throw new Error(`bodySolid: ${asset.name ?? 'a pack'} has no usable bounds.heightCells (${cells})`)
  // A body is longest head to foot, whichever way up its mesh lies at rest: one pack is Z-up, and its Y is front to back.
  const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity]
  for (let v = 0; v < asset.vertexCount; v++) for (let k = 0; k < 3; k++) {
    const x = V[v * F + k]
    if (!Number.isFinite(x)) throw new Error(`bodySolid: ${asset.name ?? 'a pack'} has a vertex that is not at a finite place (${v}, ${'xyz'[k]} ${x})`)
    lo[k] = Math.min(lo[k], x); hi[k] = Math.max(hi[k], x)
  }
  const span = Math.max(hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2])
  if (!(span > 0 && Number.isFinite(span))) throw new Error(`bodySolid: ${asset.name ?? 'a pack'} has no size at rest (longest side ${span})`)
  const unit = span / cells // (the mesh's own units to a cell)
  const solid = solidOf(at, corners, 0.05 * unit, 0.12 * unit)
  const part = Array.from(asset.jointNodes, (n) => partOf(asset.nodes[n].name))
  /** The part of the body a vertex mostly goes with. */
  const lies = new Array(asset.vertexCount)
  for (let v = 0; v < asset.vertexCount; v++) {
    let best = v * 4
    for (let k = v * 4 + 1; k < v * 4 + 4; k++) if (W[k] > W[best]) best = k
    lies[v] = part[K[best]]
  }
  const M = new Float64Array(joints * 16), back = new Float64Array(joints * 12), B = new Float64Array(16), Bi = new Float64Array(12), q = new Float64Array(3)
  const through = (m, o, x, y, z) => { q[0] = m[o] * x + m[o + 3] * y + m[o + 6] * z + m[o + 9]; q[1] = m[o + 1] * x + m[o + 4] * y + m[o + 7] * z + m[o + 10]; q[2] = m[o + 2] * x + m[o + 5] * y + m[o + 8] * z + m[o + 11] }
  const follow = followerRig(asset), J = new Float32Array(joints * 16)
  let scale = 1
  return {
    solid, lies, unit,
    /** Where a joint is at rest, in the mesh's own space. */
    rest(j) { inverse(asset.inverseBindMatrices, j * 16, BACK); return [BACK[9], BACK[10], BACK[11]] },
    pose(posed, model, anchor = [0, 0, 0]) {
      // (The fingers no clip has go with the first one, as the page draws them.)
      J.set(posed.subarray(0, J.length))
      if (follow) poseFollowers(follow, J, 0)
      for (let j = 0; j < joints; j++) {
        for (let c = 0; c < 4; c++) for (let r = 0; r < 3; r++) M[j * 16 + c * 4 + r] = model[r] * J[j * 16 + c * 4] + model[4 + r] * J[j * 16 + c * 4 + 1] + model[8 + r] * J[j * 16 + c * 4 + 2] + (c === 3 ? model[12 + r] + anchor[r] : 0)
        inverse(M, j * 16, BACK)
        back.set(BACK, j * 12)
      }
      scale = Math.hypot(M[0], M[1], M[2])
    },
    /** Where a vertex is drawn (cells). */
    drawn(v, out = [0, 0, 0]) {
      const o = v * F, x = V[o], y = V[o + 1], z = V[o + 2]
      let s = 0
      out[0] = out[1] = out[2] = 0
      for (let k = v * 4; k < v * 4 + 4; k++) {
        const w = W[k], j = K[k] * 16
        if (!w) continue
        s += w
        for (let r = 0; r < 3; r++) out[r] += w * (M[j + r] * x + M[j + 4 + r] * y + M[j + 8 + r] * z + M[j + 12 + r])
      }
      for (let r = 0; r < 3; r++) out[r] /= s
      return out
    },
    /** How deep a world point is in the body, cells: `into(point, wants)` says of which parts, and answers `{ deep, part }`. */
    into(point, wants) {
      let deepest = -Infinity, where = null
      for (let j = 0; j < joints; j++) {
        if (!part[j] || !wants(part[j])) continue
        through(back, j * 12, point[0], point[1], point[2])
        let d = solid.deep(q[0], q[1], q[2])
        if (d < -0.35 * unit) continue
        // The joint alone says roughly where; its neighbours pull at the skin there, so go again with that skin's own weights.
        let x = q[0], y = q[1], z = q[2], v = -1, moved = 0
        for (let n = 0; n < 6; n++) {
          const c = solid.nearest(x, y, z)
          if (c < 0) { v = -1; break }
          v = I[c]
          B.fill(0)
          let s = 0
          for (let k = v * 4; k < v * 4 + 4; k++) { const w = W[k], o = K[k] * 16; if (!w) continue; s += w; for (let e = 0; e < 16; e++) B[e] += w * M[o + e] }
          for (let e = 0; e < 16; e++) B[e] /= s
          inverse(B, 0, Bi)
          through(Bi, 0, point[0], point[1], point[2])
          moved = Math.hypot(q[0] - x, q[1] - y, q[2] - z)
          x = q[0]; y = q[1]; z = q[2]
          if (moved < 0.01 * unit) break
        }
        if (v < 0 || moved > 0.1 * unit || !wants(lies[v])) continue
        d = solid.deep(x, y, z)
        if (d > deepest) { deepest = d; where = lies[v] }
      }
      return { deep: deepest * scale, part: where }
    },
  }
}
const BACK = new Float64Array(12)

/** What `node kits/test/motion/solid.mjs` runs. (No `await` out here: this file can be had by `require` too.) */
async function ownTests() {
  const [{ default: assert }, { test }, { spawnSync }, { fileURLToPath }] = await Promise.all([import('node:assert/strict'), import('node:test'), import('node:child_process'), import('node:url')])

  /** A box of a body, 0.1 by 0.2 by 1, its long side along `up`, on one joint: what `bodySolid` reads of a pack and no more. */
  function boxBody(up, { heightCells = 17.6, size = 1 } = {}) {
    const side = [0, 1, 2].map((k) => size * (k === up ? 1 : k === (up + 1) % 3 ? 0.2 : 0.1)), F = 12
    const staticVertices = new Float32Array(8 * F)
    for (let v = 0; v < 8; v++) for (let k = 0; k < 3; k++) staticVertices[v * F + k] = v >> k & 1 ? side[k] : 0
    const same = Float32Array.from({ length: 16 }, (_, i) => +(i % 5 === 0))
    return {
      name: `box ${'XYZ'[up]}-up`, bounds: { heightCells }, staticVertices, vertexCount: 8,
      indices: Uint32Array.of(0, 2, 1, 1, 2, 3, 4, 5, 6, 5, 7, 6, 0, 1, 4, 1, 5, 4, 2, 6, 3, 3, 6, 7, 0, 4, 2, 2, 4, 6, 1, 3, 5, 3, 7, 5),
      skinWeights: Float32Array.from({ length: 32 }, (_, i) => +(i % 4 === 0)), skinJoints: new Uint16Array(32),
      jointNodes: [0], nodes: [{ name: 'mixamorig:Hips', parent: -1 }], inverseBindMatrices: same, same, middle: side.map((s) => s / 2),
    }
  }

  test('a body is measured along its longest side, whichever way up its mesh lies at rest (#3004)', () => {
    for (const up of [0, 1, 2]) {
      const asset = boxBody(up)
      // (From one triangle first: a wrong unit fails here, before it asks for a grid of gigabytes.)
      assert.equal(bodySolid({ ...asset, levels: [{ indexCount: 3 }] }).unit, 1 / 17.6, asset.name)
      const body = bodySolid(asset)
      // (The grid is in step with the body: its volume comes out as the box's, in any pose of it.)
      assert.ok(Math.abs(body.solid.litres - 0.02) < 0.002, `${asset.name} is ${body.solid.litres}, not 0.02`)
      // Drawn 17.6 cells tall and off to one side: 0.05 of the mesh to the nearest face is 0.88 cells.
      const model = asset.same.map((x, i) => i < 15 ? x * 17.6 : x)
      model.set([40, 0, 60], 12)
      body.pose(asset.same, model)
      const at = asset.middle.map((m, k) => m * 17.6 + [40, 0, 60][k]), all = () => true
      const deep = body.into(at, all)
      assert.equal(deep.part, 'torso')
      assert.ok(Math.abs(deep.deep - 0.88) < 0.06, `${asset.name}: the middle is ${deep.deep} cells deep, not 0.88`)
      const off = [...at]
      off[up] += 8.8 + 0.2
      const near = body.into(off, all).deep
      assert.ok(Math.abs(near + 0.2) < 0.06, `${asset.name}: 0.2 cells off its end reads ${near}`)
    }
  })

  test('the one pack that is Z-up at rest is made solid at the size of the others (#3004)', async () => {
    const [{ file, roster }, { createAnimInstance, sampleClipPose, stepCharacterAnim }, { wearMotion }, { parseMotionSet }] = await Promise.all([
      import('./cast.mjs'), import('../../characters/character-anim.ts'), import('../../characters/motion-match.ts'), import('../../characters/motion-set.ts'),
    ])
    // Each pack's unit, from one triangle first here too.
    for (const pack of roster) {
      const { unit } = bodySolid({ ...pack, levels: [{ indexCount: 3 }] })
      assert.ok(Math.abs(unit * 17.6 - 1) < 0.02, `${pack.name}: ${unit} of the mesh to a cell`)
    }
    const asset = wearMotion(roster.find((a) => a.name === 'resident-15-muni-commuter'), parseMotionSet(file('sf/characters/player.mot')), sampleClipPose)
    const began = performance.now(), body = bodySolid(asset), took = performance.now() - began
    assert.ok(Math.abs(body.unit - 1 / 17.6) < 1e-4, `${body.unit}`)
    assert.ok(took < 15_000, `the commuter took ${took.toFixed(0)} ms (about 1,400 when written)`)
    const inst = createAnimInstance(asset), clip = asset.clips.find((c) => c.name === 'motion:walk'), all = () => true
    stepCharacterAnim(inst, { at: [40, 0, 60], yaw: 1.1, seed: 1 }, [0, 0, 0], 0, { clip: clip.name, time: clip.duration / 3 })
    body.pose(inst.currJoints, inst.outModel)
    /** Where a joint is drawn. */
    const drawn = (name) => {
      const j = asset.jointNodes.indexOf(asset.nodes.findIndex((n) => n.name.endsWith(name))), m = inst.outModel, put = (M, o, p) => [0, 1, 2].map((r) => M[o + r] * p[0] + M[o + 4 + r] * p[1] + M[o + 8 + r] * p[2] + M[o + 12 + r])
      return put(m, 0, put(inst.currJoints, j * 16, body.rest(j)))
    }
    const chest = drawn('Spine1'), head = drawn('Head')
    const inChest = body.into(chest, all), inHead = body.into(head, all)
    assert.equal(inChest.part, 'torso')
    assert.ok(inChest.deep > 0.8 && inChest.deep < 1.6, `the chest is ${inChest.deep} cells deep`)
    assert.equal(inHead.part, 'head')
    assert.ok(inHead.deep > 0.2 && inHead.deep < 1, `the head is ${inHead.deep} cells deep`)
    assert.ok(body.into([head[0], head[1] + 6, head[2]], all).deep < 0, 'well over the head is outside')
    assert.ok(body.into([chest[0] + 10, chest[1], chest[2]], all).deep < 0, 'well beside the chest is outside')
    // The skin is drawn at the surface, so a depth in cells there is next to none.
    const skin = []
    for (let v = 0; v < asset.vertexCount; v += 50) { const { deep, part } = body.into(body.drawn(v), all); if (part) skin.push(Math.abs(deep)) }
    assert.ok(skin.length > 50)
    assert.ok(skin.sort((a, b) => a - b)[skin.length >> 1] < 0.08, `the skin is ${skin[skin.length >> 1]} cells from the surface`)
  })

  test('a solid of no size, or of places that are not numbers, is refused and not built (#3004)', () => {
    const flat = [[0, 0, 0], [1, 0, 0], [0, 1, 0]], at = (i) => flat[i]
    assert.ok(solidOf(at, 3, 0.1).deep(0.2, 0.2, 0) > -0.1)
    for (const step of [0, -0.1, NaN, Infinity, undefined]) assert.throws(() => solidOf(at, 3, step), /solidOf: step must be/, `step ${step}`)
    for (const shut of [-0.1, NaN, Infinity]) assert.throws(() => solidOf(at, 3, 0.1, shut), /solidOf: shut must be/, `shut ${shut}`)
    for (const corners of [0, 2, 4, 5, -3, 3.5, 2 ** 54, 3 * 2 ** 53, NaN, Infinity]) assert.throws(() => solidOf(at, corners, 0.1), /solidOf: corners must be/, `corners ${corners}`)
    for (const bad of [NaN, Infinity, -Infinity]) for (const k of [0, 1, 2]) {
      assert.throws(() => solidOf((i) => i === 1 ? flat[1].map((x, c) => c === k ? bad : x) : flat[i], 3, 0.1), /solidOf: corner 1 is not at a finite place/, `${bad} on ${'xyz'[k]}`)
    }
    for (const heightCells of [0, -1, NaN, Infinity, undefined]) assert.throws(() => bodySolid({ ...boxBody(1), bounds: { heightCells } }), /bodySolid: box Y-up has no usable bounds\.heightCells/, `heightCells ${heightCells}`)
    assert.throws(() => bodySolid({ ...boxBody(1), bounds: undefined }), /no usable bounds\.heightCells/)
    assert.throws(() => bodySolid(boxBody(1, { size: 0 })), /bodySolid: box Y-up has no size at rest/)
    // (The ninth vertex is of no triangle.)
    for (const lost of [1, 8]) {
      const torn = boxBody(1)
      torn.staticVertices = Float32Array.from({ length: 9 * 12 }, (_, i) => torn.staticVertices[i] ?? 0)
      torn.vertexCount = 9
      assert.ok(bodySolid(torn).unit > 0)
      torn.staticVertices[lost * 12] = NaN
      assert.throws(() => bodySolid(torn), new RegExp(`bodySolid: box Y-up has a vertex that is not at a finite place \\(${lost}, x NaN\\)`))
    }
    assert.throws(() => solidOf(at, 6, 0.1), /solidOf: corner 3 of 6 is missing/)
    assert.throws(() => solidOf((i) => i < 3 ? flat[i] : [1, 2], 6, 0.1), /solidOf: corner 3 of 6 is missing/)
    assert.throws(() => bodySolid({ ...boxBody(1), levels: [{ indexCount: 39 }] }), /solidOf: corner 36 is not at a finite place/)
  })

  test('a triangle that is a point or a line is no surface (#3004)', () => {
    const flat = [[0, 0, 0], [1, 0, 0], [0, 1, 0]], dot = [0.9, 0.9, 0], line = [[0.5, 0.9, 0], [0.7, 0.9, 0], [0.9, 0.9, 0]]
    for (const none of [[dot, dot, dot], line]) {
      assert.throws(() => solidOf((i) => none[i], 3, 0.1), /solidOf: no triangle has any area/)
      const with_ = [...flat, ...none], alone = solidOf((i) => flat[i], 3, 0.1), both = solidOf((i) => with_[i], 6, 0.1)
      assert.ok(both.deep(0.9, 0.9, 0) < 0, 'nothing is there')
      assert.equal(both.litres, alone.litres)
    }
  })

  test('a grid too big to make is refused before it is made (#3004)', async () => {
    const { roster } = await import('./cast.mjs'), flat = [[0, 0, 0], [1, 0, 0], [0, 1, 0]], at = (i) => flat[i]
    const commuter = roster.find((a) => a.name === 'resident-15-muni-commuter')
    for (const [what, make, says] of [
      ['a fine step', () => solidOf(at, 3, 0.0001), /too fine|too big/],
      ['a finer one', () => solidOf(at, 3, 1e-300), /too fine/],
      ['a wide gap', () => solidOf(at, 3, 0.1, 30), /too big/],
      ['places far apart', () => solidOf((i) => flat[i].map((x) => x * 1e308), 3, 0.1), /too fine/],
      ['triangles without end', () => solidOf((i) => flat[i % 3], 3 * 2 ** 50, 10), /too fine/],
      ['a body too tall', () => bodySolid({ ...commuter, bounds: { ...commuter.bounds, heightCells: 88 } }), /too big/],
    ]) {
      const began = performance.now()
      assert.throws(make, says, what)
      const took = performance.now() - began
      assert.ok(took < 5000, `${what} took ${took.toFixed(0)} ms to refuse`)
    }
  })

  test('this file can be had by `require`, and runs no test then (#3004)', () => {
    const { NODE_TEST_CONTEXT: _, ...env } = process.env
    const ran = spawnSync(process.execPath, ['-e', 'console.log(Object.keys(require(process.argv[1])).sort().join())', fileURLToPath(import.meta.url)], { env, encoding: 'utf8', timeout: 30_000 })
    assert.equal(ran.stdout.trim(), 'bodySolid,partOf,solidOf', ran.stderr)
  })
}
if (import.meta.main) ownTests().catch((e) => { console.error(e); process.exitCode = 1 })
