// The pieces' pass draws only the face groups that can face the eye, and never leaves out a face it would have shown
// (#957, page/face-cones.ts). Without a page and without a GPU:
//
//   - exact: for random looks (rows of every length and way, smooth corners moved every way, thin and folded faces),
//     random poses and random eyes (far, near, inside the look), every triangle the GPU would draw front-facing
//     (projected as pieces.ts `vs` projects it, its winding read on screen) lies in a run `facingRuns` hands back;
//   - the saving: a closed blob's surface seen from outside, from 26 ways round it at chase distances, has at least
//     35 in 100 of its faces left out on average, and from inside it none that can be seen;
//   - the wiring: pieces.ts draws a piece's solid faces by its runs when it has groups and no dents, and sort-faces.ts
//     groups what it sorts (the worker's sort too);
//   - the cost: grouping a car's 250 000 faces and asking for one eye's runs stay inside a budget.
//
//   node test/face-cones.mjs
import { readFileSync } from 'node:fs'
import { coneFaces, facingRuns, faceGeometry, MIN_FACES, STRIDE } from '../page/face-cones.ts'

const failures = []
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }

let seed = 957
const rand = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296)
const ri = (n) => Math.floor(rand() * n)

/** A smooth word for normal n (pieces.ts `unfold`'s inverse: octahedral fold, ten bits each way), offset 0..63, openness. */
function fold([x, y, z], offset) {
  const l = Math.abs(x) + Math.abs(y) + Math.abs(z)
  let u = x / l, v = y / l
  if (z / l < 0) { const ou = u; u = (1 - Math.abs(v)) * (ou >= 0 ? 1 : -1); v = (1 - Math.abs(ou)) * (v >= 0 ? 1 : -1) }
  const q = (t) => Math.max(0, Math.min(1022, Math.round((t + 1) / 2 * 1022)))
  return ((1 << 31) | (31 << 26) | ((offset & 63) << 20) | (q(v) << 10) | q(u)) >>> 0
}
const randomUnit = () => { for (;;) { const v = [rand() * 2 - 1, rand() * 2 - 1, rand() * 2 - 1], l = Math.hypot(...v); if (l > 0.1 && l <= 1) return v.map((c) => c / l) } }

/** Random faces: rows of every length and way, most with smooth corners leaning up to all the way round. */
function randomLook(count) {
  const w = new Uint32Array(count * 6)
  for (let f = 0; f < count; f++) {
    const axis = ri(3), side = ri(2), long = 1 + ri(12)
    w[f * 6] = (10 + ri(60)) | ((10 + ri(30)) << 10) | ((10 + ri(80)) << 20)
    w[f * 6 + 1] = long | (axis << 8) | (side << 10) | (ri(16) << 16)
    const smooth = rand() < 0.85
    const sq = [0, 0, 0]; sq[axis === 0 ? 0 : axis] = side * 2 - 1
    for (let k = 0; k < 4; k++) {
      if (!smooth || rand() < 0.05) { w[f * 6 + 2 + k] = 0; continue }
      const lean = rand() < 0.15 ? randomUnit() : (() => { const r = randomUnit(); const m = sq.map((c, i) => c + r[i] * rand() * 1.2); return m })()
      w[f * 6 + 2 + k] = fold(lean, ri(64))
    }
  }
  return w
}

/** A closed blob's surface as faces, one cell a face (a voxel ball with bumps), smooth corners along its outward way. */
function blobLook() {
  const N = 48, solid = (x, y, z) => {
    if (x < 0 || y < 0 || z < 0 || x >= N || y >= N || z >= N) return false
    const dx = x - 24, dy = (y - 24) * 1.8, dz = (z - 24) * 0.7
    return Math.hypot(dx, dy, dz) < 20 + 2 * Math.sin(x * 0.7) * Math.cos(z * 0.5)
  }
  const faces = []
  for (let y = 0; y < N; y++) for (let z = 0; z < N; z++) for (let x = 0; x < N; x++) {
    if (!solid(x, y, z)) continue
    const out = [x - 24, (y - 24) * 1.8, (z - 24) * 0.7]
    for (const [axis, side, nx, ny, nz] of [[0, 0, -1, 0, 0], [0, 1, 1, 0, 0], [1, 0, 0, -1, 0], [1, 1, 0, 1, 0], [2, 0, 0, 0, -1], [2, 1, 0, 0, 1]]) {
      if (solid(x + nx, y + ny, z + nz)) continue
      const word = fold(out, 32 + ri(8) - 4)
      faces.push((x + 10) | ((y + 10) << 10) | ((z + 10) << 20), 1 | (axis << 8) | (side << 10), word, word, word, word)
    }
  }
  return new Uint32Array(faces)
}

const corners = new Float64Array(24), normals = new Float64Array(12)

/** A pose and a camera as prepare() writes them: the eye looks at the look's middle, from `eye` (world units, piece at origin). */
function camera(eyeWorld, target) {
  const fw = target.map((t, i) => t - eyeWorld[i]); const fl = Math.hypot(...fw); const forward = fw.map((c) => c / fl)
  const upHint = Math.abs(forward[1]) > 0.95 ? [1, 0, 0] : [0, 1, 0]
  const r = [forward[1] * upHint[2] - forward[2] * upHint[1], forward[2] * upHint[0] - forward[0] * upHint[2], forward[0] * upHint[1] - forward[1] * upHint[0]]
  const rl = Math.hypot(...r); const right = r.map((c) => c / rl)
  const up = [right[1] * forward[2] - right[2] * forward[1], right[2] * forward[0] - right[0] * forward[2], right[0] * forward[1] - right[1] * forward[0]]
  return { eye: eyeWorld, right, up, forward }
}
function randomTurn() {
  const [x, y, z] = randomUnit(), a = rand() * Math.PI, s = Math.sin(a)
  return [x * s, y * s, z * s, Math.cos(a)]
}
function matrix([x, y, z, w]) {
  return [1 - 2 * (y * y + z * z), 2 * (x * y + z * w), 2 * (x * z - y * w), 2 * (x * y - z * w), 1 - 2 * (x * x + z * z), 2 * (y * z + x * w), 2 * (x * z + y * w), 2 * (y * z - x * w), 1 - 2 * (x * x + y * y)]
}

/**
 * For one look, pose and eye: how many triangles the GPU would draw front-facing (screen winding as `vs` projects
 * them, frontness sign `front`), how many of those the runs left out, and how many faces the runs kept.
 */
function judge(words, count, cones, pose, cam, front, variant) {
  const { pos, rot, com, cell } = pose, m = matrix(rot)
  // The eye in the look's own cells: com + Rᵀ (eye - pos) / cell.
  const d = cam.eye.map((e, i) => (e - pos[i]) / cell)
  const ex = com[0] + m[0] * d[0] + m[1] * d[1] + m[2] * d[2], ey = com[1] + m[3] * d[0] + m[4] * d[1] + m[5] * d[2], ez = com[2] + m[6] * d[0] + m[7] * d[1] + m[8] * d[2]
  const out = new Uint32Array(cones.groups.length / STRIDE * 2 + 2)
  const end = facingRuns(cones, ex, ey, ez, out)
  const kept = new Uint8Array(count)
  let keptFaces = 0
  for (let i = 0; i < end; i += 2) { for (let f = out[i]; f < out[i] + out[i + 1]; f++) kept[f] = 1; keptFaces += out[i + 1] }
  for (let f = cones.faces; f < count; f++) kept[f] = 1
  let seen = 0, missed = 0, worst = null
  const project = (c, o) => {
    const p = [c[o] - com[0], c[o + 1] - com[1], c[o + 2] - com[2]]
    const wx = pos[0] + (m[0] * p[0] + m[3] * p[1] + m[6] * p[2]) * cell - cam.eye[0]
    const wy = pos[1] + (m[1] * p[0] + m[4] * p[1] + m[7] * p[2]) * cell - cam.eye[1]
    const wz = pos[2] + (m[2] * p[0] + m[5] * p[1] + m[8] * p[2]) * cell - cam.eye[2]
    const w = wx * cam.forward[0] + wy * cam.forward[1] + wz * cam.forward[2]
    return [(wx * cam.right[0] + wy * cam.right[1] + wz * cam.right[2]) / w, (wx * cam.up[0] + wy * cam.up[1] + wz * cam.up[2]) / w, w]
  }
  for (let f = 0; f < count; f++) {
    faceGeometry(words, f, corners, normals)
    const base = variant * 12
    const v = [0, 1, 2, 3].map((k) => project(corners, base + k * 3))
    for (const [i0, i1, i2] of [[0, 1, 2], [2, 1, 3]]) {
      const a = v[i0], b = v[i1], c = v[i2]
      if (a[2] <= 0.05 || b[2] <= 0.05 || c[2] <= 0.05) continue // clipped by the near plane: judged where whole
      const area = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0])
      if (area * front <= 1e-12) continue
      seen++
      if (!kept[f]) { missed++; worst ??= { f, area } }
    }
  }
  return { seen, missed, keptFaces, worst }
}

console.log('the GPU\'s own front side, from square faces')
{
  // Square faces (no smooth words) looking at an eye straight in front of them: their screen winding names the front.
  const words = new Uint32Array(6 * 6)
  const dirs = [[0, 0], [0, 1], [1, 0], [1, 1], [2, 0], [2, 1]]
  dirs.forEach(([axis, side], f) => { words[f * 6] = 100 | (100 << 10) | (100 << 20); words[f * 6 + 1] = 1 | (axis << 8) | (side << 10) })
  const signs = new Set()
  dirs.forEach(([axis, side], f) => {
    faceGeometry(words, f, corners, normals)
    const n = [0, 0, 0]; n[axis] = side * 2 - 1
    const ok = [0, 1, 2].every((i) => Math.abs(normals[i] - n[i]) < 1e-9) && [0, 1, 2].every((i) => Math.abs(normals[3 + i] - n[i]) < 1e-9)
    if (!ok) signs.add('mismatch')
    const centre = [100.5, 100.5, 100.5]
    const eye = centre.map((c, i) => c + n[i] * 30 + (i === 1 && axis !== 1 ? 3 : 0) + (i === 0 && axis === 1 ? 2 : 0))
    const cam = camera(eye, centre)
    const pose = { pos: [0, 0, 0], rot: [0, 0, 0, 1], com: [0, 0, 0], cell: 1 }
    const proj = (o) => { const p = corners.slice(o, o + 3).map((c, i) => c - cam.eye[i]); const w = p[0] * cam.forward[0] + p[1] * cam.forward[1] + p[2] * cam.forward[2]; return [(p[0] * cam.right[0] + p[1] * cam.right[1] + p[2] * cam.right[2]) / w, (p[0] * cam.up[0] + p[1] * cam.up[1] + p[2] * cam.up[2]) / w] }
    const a = proj(0), b = proj(3), c = proj(6)
    signs.add(Math.sign((b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0])))
    void pose
  })
  check(!signs.has('mismatch'), 'each square face\'s two triangles are wound with its own outward normal as their front')
  check(signs.size === 1, `the six ways agree on which screen winding is the front (${[...signs].join(', ')})`)
  var FRONT = [...signs][0]
}

console.log('exact: no triangle the GPU would show is left out')
{
  let looks = 0, cases = 0, seen = 0, missed = 0, kept = 0, total = 0
  const firstMiss = []
  for (let l = 0; l < 6; l++) {
    const count = 3000
    const words = randomLook(count)
    const cones = coneFaces(words, count)
    if (!cones) { check(false, 'a look of 3000 faces is grouped'); continue }
    looks++
    for (let p = 0; p < 30; p++) {
      const cell = rand() < 0.5 ? 0.25 : 1
      const com = [40 + rand() * 20, 25 + rand() * 10, 50 + rand() * 20]
      const pose = { pos: [rand() * 100 - 50, rand() * 20, rand() * 100 - 50], rot: randomTurn(), com, cell }
      const r = p % 3 === 0 ? 2 + rand() * 8 : p % 3 === 1 ? 15 + rand() * 30 : 60 + rand() * 300
      const dir = randomUnit()
      const centre = pose.pos
      const eye = centre.map((c, i) => c + dir[i] * r * cell)
      const cam = camera(eye, centre.map((c) => c + (rand() - 0.5) * 4 * cell))
      for (const variant of [0, 1]) {
        const res = judge(words, count, cones, pose, cam, FRONT, variant)
        cases++; seen += res.seen; missed += res.missed; kept += res.keptFaces; total += count
        if (res.missed && firstMiss.length < 3) firstMiss.push({ l, p, variant, ...res })
      }
    }
  }
  check(missed === 0, `${cases} looks x poses x eyes (square and shaped corners): ${seen} triangles front-facing on screen, ${missed} of them left out${firstMiss.length ? ` (${JSON.stringify(firstMiss)})` : ''}`)
  console.log(`    (random faces lean every way: ${Math.round(100 - 100 * kept / total)} in 100 left out)`)
}

console.log('the saving on a closed surface')
{
  const words = blobLook(), count = words.length / 6
  const cones = coneFaces(words, count)
  check(cones !== undefined && count >= MIN_FACES, `a blob of ${count} faces is grouped`)
  if (cones) {
    let kept = 0, n = 0, missed = 0
    const pose = { pos: [0, 0, 0], rot: [0, 0, 0, 1], com: [34, 34, 34], cell: 0.25 }
    for (let i = -1; i <= 1; i++) for (let j = -1; j <= 1; j++) for (let k = -1; k <= 1; k++) {
      if (!i && !j && !k) continue
      const l = Math.hypot(i, j, k)
      for (const r of [12, 25]) {
        const cam = camera([i / l * r, j / l * r, k / l * r], [0, 0, 0])
        const res = judge(words, count, cones, pose, cam, FRONT, 1)
        kept += res.keptFaces; n++; missed += res.missed
      }
    }
    const left = 1 - kept / (n * count)
    check(missed === 0, `from 26 ways at 12 and 25 m: no face the GPU would show is left out (${missed})`)
    check(left >= 0.35, `from outside, ${Math.round(left * 100)} in 100 faces are left out on average (at least 35)`)
    const inside = judge(words, count, cones, pose, camera([0.5, 0.2, -0.3], [3, 0, 1]), FRONT, 1)
    check(inside.missed === 0, `from inside it, nothing that faces the eye is left out (${inside.missed} of ${inside.seen})`)
  }
}

console.log('small looks are drawn whole')
{
  const words = randomLook(MIN_FACES - 1), before = words.slice()
  check(coneFaces(words, MIN_FACES - 1) === undefined && words.every((w, i) => w === before[i]), `a look of ${MIN_FACES - 1} faces is not grouped and its faces stay as they were`)
  const big = randomLook(4000), copy = big.slice(), cones = coneFaces(big, 3500)
  const key = (w, f) => Array.from(w.subarray(f * 6, f * 6 + 6)).join(',')
  const a = new Map(), b = new Map()
  for (let f = 0; f < 3500; f++) { a.set(key(copy, f), (a.get(key(copy, f)) ?? 0) + 1); b.set(key(big, f), (b.get(key(big, f)) ?? 0) + 1) }
  check(cones && [...a].every(([k, n]) => b.get(k) === n) && big.subarray(3500 * 6).every((w, i) => w === copy[3500 * 6 + i]), 'grouping reorders the solid faces only: the same faces, and those after them (the glass) untouched')
}

console.log('the wiring')
{
  const pieces = readFileSync(new URL('../page/pieces.ts', import.meta.url), 'utf8')
  const sort = readFileSync(new URL('../page/sort-faces.ts', import.meta.url), 'utf8')
  const record = pieces.slice(pieces.indexOf('    record(pass) {'), pieces.indexOf('    recordGlass(pass) {'))
  const asks = pieces.indexOf('facingRuns(cones')
  check(asks > 0 && /runs\[r \+ 1\]/.test(record) && /dentCount \? faces\.cones|!piece\.deform\?\.dentCount/.test(pieces.slice(asks - 1000, asks)), 'pieces.ts draws a piece\'s solid faces by its facing runs, and not for a dented piece')
  check(/coneFaces\(/.test(sort) && /cones/.test(sort), 'sort-faces.ts groups the faces it sorts, the worker\'s sort and the hero\'s sliced sort among them')
}

console.log('the cost')
{
  const count = 250_000, words = randomLook(count)
  let t = performance.now()
  const cones = coneFaces(words, count)
  const groupMs = performance.now() - t
  const out = new Uint32Array(cones.groups.length / STRIDE * 2 + 2)
  t = performance.now()
  for (let i = 0; i < 200; i++) facingRuns(cones, 50 + Math.sin(i) * 300, 30, 60 + Math.cos(i) * 300, out)
  const runMs = (performance.now() - t) / 200
  console.log(`    grouping 250 000 faces: ${groupMs.toFixed(1)} ms; one eye's runs: ${runMs.toFixed(3)} ms (${cones.groups.length / STRIDE} groups)`)
  check(groupMs < 150, `grouping a car's 250 000 faces takes ${groupMs.toFixed(0)} ms (under 150; street cars are grouped on the worker that sorts them)`)
  check(runMs < 0.1, `one eye's runs take ${runMs.toFixed(3)} ms (under 0.1)`)
}

if (failures.length) { console.log(`\nface-cones: ${failures.length} failed`); process.exit(1) }
console.log('\nface-cones: ok')
