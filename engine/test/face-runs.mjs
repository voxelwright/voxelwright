// Faces turned away are not sent to the vertex shader (#957). sort-faces.ts puts a large undamaged look's solid
// faces in runs by the way they face, and pieces.ts draws only the runs `runsToDraw` keeps for the eye. The GPU's
// back-face cull dropped the faces turned away before; now most of them are not drawn at all. No face that faces the
// eye may be left out, or a pixel changes. Checked here, without a page, against every face's own two triangles as
// pieces.ts `vs` makes them (corners moved along their smooth normals or not), for a ring of eyes round each look:
//   - no face with a triangle that faces the eye is in a run left out, corners moved or not;
//   - a run of flat faces (no smooth words) is left out exactly when none of its faces faces the eye;
//   - the faces kept are the same faces, each once, as `sortFaces` gives without runs, glass untouched;
//   - a dented look, a torn one, and a small one have no runs (drawn whole, as before);
//   - `eyeInCells` is the inverse of the vertex shader's placing of a piece's cells in the world.
// It prints the share of faces left out, against the share turned away, at the chase camera's distance.
//
//   node test/face-runs.mjs
import { facesWithSmooth, faces as squareFaces } from '../page/fine.ts'
import { fineCar } from '../page/living.ts'
import { eyeInCells, faceCorners, GROUP_WORDS, GROUP_FLAT, MAX_RUNS, RUN_GAP, runsToDraw, sortFaces } from '../page/sort-faces.ts'

const failures = []
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }

const pts = new Float64Array(12), flat = new Float64Array(12)
/** Whether face `f` (six words a face) has a triangle whose front, as the GPU winds it, looks at the eye (by more than `slack` cells). */
const faces = (words, f, eye, moved, slack = 0) => {
  faceCorners(words, f, moved, pts)
  faceCorners(words, f, false, flat)
  const b = words[f * 6 + 1], axis = (b >>> 8) & 3, out = ((b >>> 10) & 1) ? 1 : -1
  for (const [i, j, k] of [[0, 3, 6], [6, 3, 9]]) {
    const fu = [flat[j] - flat[i], flat[j + 1] - flat[i + 1], flat[j + 2] - flat[i + 2]], fv = [flat[k] - flat[i], flat[k + 1] - flat[i + 1], flat[k + 2] - flat[i + 2]]
    const fn = [fu[1] * fv[2] - fu[2] * fv[1], fu[2] * fv[0] - fu[0] * fv[2], fu[0] * fv[1] - fu[1] * fv[0]]
    const sign = fn[axis] * out > 0 ? 1 : -1
    const u = [pts[j] - pts[i], pts[j + 1] - pts[i + 1], pts[j + 2] - pts[i + 2]], v = [pts[k] - pts[i], pts[k + 1] - pts[i + 1], pts[k + 2] - pts[i + 2]]
    const n = [(u[1] * v[2] - u[2] * v[1]) * sign, (u[2] * v[0] - u[0] * v[2]) * sign, (u[0] * v[1] - u[1] * v[0]) * sign]
    const l = Math.hypot(...n)
    if (l === 0) continue
    const d = (n[0] * (eye[0] - pts[i]) + n[1] * (eye[1] - pts[i + 1]) + n[2] * (eye[2] - pts[i + 2])) / l
    if (d > slack) return true
  }
  return false
}

const out = new Uint32Array(MAX_RUNS * 2)
/** Every look checked from a ring of eyes: `perM` its cells a metre, `size` in cells, `seat` an eye inside it. */
const look = (name, made, size, perM, seat) => {
  const sorted = sortFaces(made, undefined, [])
  const solid = sorted.count - sorted.glass, groups = sorted.groups
  check(groups !== undefined && groups.length >= GROUP_WORDS * 6, `${name}: ${solid} solid faces in ${groups ? groups.length / GROUP_WORDS : 0} runs`)
  if (!groups) return
  // The same faces, each once: the multiset of six-word faces is unchanged, and the glass run is byte for byte.
  const key = (w, f) => `${w[f * 6]},${w[f * 6 + 1]},${w[f * 6 + 2]},${w[f * 6 + 3]},${w[f * 6 + 4]},${w[f * 6 + 5]}`
  const seen = new Map()
  for (let f = 0; f < solid; f++) { const k = key(sorted.sorted, f); seen.set(k, (seen.get(k) ?? 0) + 1) }
  const bare = sortFacesNoRuns(made)
  let same = bare.count === sorted.count && bare.glass === sorted.glass
  for (let f = 0; f < solid && same; f++) { const k = key(bare.sorted, f), c = seen.get(k); if (!c) same = false; else seen.set(k, c - 1) }
  for (let w = solid * 6; w < sorted.count * 6 && same; w++) if (bare.sorted[w] !== sorted.sorted[w]) same = false
  check(same, `${name}: the runs hold the same faces, each once, and the glass is as it was`)
  let last = 0, cover = true
  for (let g = 0; g < groups.length / GROUP_WORDS; g++) { if (groups[g * GROUP_WORDS] !== last) cover = false; last += groups[g * GROUP_WORDS + 1] }
  check(cover && last === solid, `${name}: the runs cover the solid faces end to end`)

  const mid = [size[0] / 2, size[1] / 2, size[2] / 2]
  const eyes = []
  for (const metres of [1.2, 2.5, 6.5, 20, 80]) for (const up of [-0.3, 0.5, 1.6, 2.6]) for (let a = 0; a < 16; a++) {
    const t = (a / 16) * Math.PI * 2 + 0.13
    eyes.push({ metres, at: [mid[0] + Math.cos(t) * metres * perM, up * perM, mid[2] + Math.sin(t) * metres * perM] })
  }
  if (seat) eyes.push({ metres: 0, at: seat })
  for (const moved of [true, false]) {
    let dropped = 0, flatWrong = 0, left = 0, away = 0, total = 0, leftChase = 0, awayChase = 0, chaseN = 0, draws = 0
    for (const { metres, at } of eyes) {
      const n = runsToDraw(groups, at[0], at[1], at[2], moved, RUN_GAP, out)
      draws += n
      const kept = new Uint8Array(solid)
      for (let r = 0; r < n; r++) kept.fill(1, out[r * 2], out[r * 2] + out[r * 2 + 1])
      for (let f = 0; f < solid; f++) {
        const front = faces(sorted.sorted, f, at, moved)
        if (front && !kept[f]) dropped++
        if (!kept[f]) left++
        if (!front) away++
        total++
        if (metres === 6.5) { chaseN++; if (!kept[f]) leftChase++; if (!front) awayChase++ }
      }
      // A flat run is left out exactly when no face of it faces the eye by more than the margin.
      for (let g = 0; g < groups.length / GROUP_WORDS; g++) {
        const o = g * GROUP_WORDS
        if (groups[o + 12] !== GROUP_FLAT) continue
        let any = false
        for (let f = groups[o]; f < groups[o] + groups[o + 1] && !any; f++) any = faces(sorted.sorted, f, at, moved, 0.05)
        // (A run smaller than the page's gap is never left out.)
        if (groups[o + 1] >= RUN_GAP && any === !kept[groups[o]]) flatWrong++
      }
    }
    const pc = (a, b) => `${((100 * a) / b).toFixed(1)}%`
    check(dropped === 0, `${name}, corners ${moved ? 'moved' : 'square'}: no face that faces the eye is left out, over ${eyes.length} eyes (${dropped} were)`)
    check(flatWrong === 0, `${name}, corners ${moved ? 'moved' : 'square'}: each flat run is left out exactly when none of its faces faces the eye (${flatWrong} runs not)`)
    console.log(`       left out ${pc(left, total)} of solid faces where ${pc(away, total)} are turned away; at 6.5 m ${pc(leftChase, chaseN)} of ${pc(awayChase, chaseN)}; ${(draws / eyes.length).toFixed(1)} draws a look`)
  }
}
/** `sortFaces` as it orders a look with no runs: a torn opening with nothing torn turns runs off and changes no face. */
const sortFacesNoRuns = (made) => sortFaces(made, undefined, [{ removed: new Set(), walls: new Uint32Array(0) }])

// The default fine car (2.5 cm cells, 40 a metre): smooth outside, square seats and dash, glass.
const car = fineCar([0, 0, 0])
const fine = car.fine[0]
const made = facesWithSmooth(fine.cells, fine.size)
look('the fine car', made, fine.size, 40, car.eye ? [car.eye[0] * fine.per, car.eye[1] * fine.per, car.eye[2] * fine.per] : undefined)
// The same car with no smooth words: every run flat.
look('the fine car, square', { faces: squareFaces(fine.cells, fine.size), smooth: undefined }, fine.size, 40)

// Drawn whole as before: a dented look, a torn one, a small one.
const dent = { dentCount: 1, dents: [{ center: [80, 20, 30], radius: 10, depth: 2 }] }
check(sortFaces(made, dent, []).groups === undefined, 'a dented look has no runs: drawn whole')
check(sortFacesNoRuns(made).groups === undefined, 'a torn look has no runs: drawn whole')
const small = new Uint16Array(20 * 20 * 20).fill(1)
check(sortFaces(facesWithSmooth(small, [20, 20, 20]), undefined, []).groups === undefined, 'a small look (a few hundred faces) has no runs: one draw')

// eyeInCells undoes pieces.ts `vs`: world = pos + turn * ((p - com) * cell).
let worst = 0
for (let i = 0; i < 200; i++) {
  const q = [Math.sin(i), Math.cos(i * 1.7), Math.sin(i * 0.3), Math.cos(i * 2.1)], l = Math.hypot(...q), rot = q.map((v) => v / l)
  const [x, y, z, w] = rot
  const m = [[1 - 2 * (y * y + z * z), 2 * (x * y - z * w), 2 * (x * z + y * w)], [2 * (x * y + z * w), 1 - 2 * (x * x + z * z), 2 * (y * z - x * w)], [2 * (x * z - y * w), 2 * (y * z + x * w), 1 - 2 * (x * x + y * y)]]
  const pos = [i * 3.1, -i, 400 + i], cell = 0.25, com = [84, 26, 36], p = [i % 168, (i * 7) % 52, (i * 13) % 72]
  const world = [0, 1, 2].map((r) => pos[r] + m[r][0] * (p[0] - com[0]) * cell + m[r][1] * (p[1] - com[1]) * cell + m[r][2] * (p[2] - com[2]) * cell)
  const back = []
  eyeInCells(rot, pos, cell, com, world, back)
  worst = Math.max(worst, Math.hypot(back[0] - p[0], back[1] - p[1], back[2] - p[2]))
}
check(worst < 1e-6, `eyeInCells undoes the vertex shader's placing (worst ${worst.toExponential(1)} cells)`)

if (failures.length) { console.log(`\nFAILED: ${failures.length}`); process.exit(1) }
console.log('\nface-runs: all checks passed')
