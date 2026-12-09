// The face a wrecked car's engine smokes from (#958): puffs.ts engineVent looked over every face of the car's look,
// making an array for each forward face, at every dent and every new look (2.6 to 7.6 ms of a frame on a ROG Ally).
// `ventFace` lists a look's nose faces once and looks over those at each dent. For random looks, noses, dents and
// cell sizes it must give the same face, to the last bit, as the old look over every face (kept below as it was); and
// it counts, not times, the faces it looks at: all of them once for a look and nose, then only the nose's, a tenth or
// fewer, for every later dent on the same look.
//
//   node engine/test/vent-face.mjs
import { ventFace } from '../page/vent-face.ts'

const failures = []
const check = (ok, what) => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`)
  if (!ok) failures.push(what)
}

let seed = 958
const rand = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 2 ** 32 }
const int = (n) => Math.floor(rand() * n)

/** What engineVent did before #958, for its face. */
function oldFace(faces, size, front, sign, beside, hood1, cell, face) {
  const across = 2 - front, nose = sign > 0 ? size[front] : 0
  let best = Infinity
  for (let i = 0; i < faces.length; i += 2) {
    const start = faces[i], packed = faces[i + 1]
    const axis = (packed >>> 8) & 3, side = (packed >>> 10) & 1, kind = packed >>> 16
    if (axis !== front || side * 2 - 1 !== sign || (kind & 15) === 11) continue
    const point = [(start & 1023) + 0.5, ((start >>> 10) & 1023) + 0.5, ((start >>> 20) & 1023) + 0.5]
    point[front] += side - 0.5
    if (Math.abs(point[front] - nose) > size[front] * 0.24) continue
    point[across] += Math.max(0, Math.min((packed & 255) - 1, beside - point[across]))
    const paintPenalty = (kind & 128) ? 7 / cell : 0
    const distance = (point[across] - beside) ** 2 + 0.3 * (point[1] - hood1) ** 2 + (point[front] - nose) ** 2 + paintPenalty ** 2
    if (distance < best) { best = distance; face = point }
  }
  return face
}

/** A look of `n` faces over a car of `size` cells: packed as the mesher packs them (start cell; run, axis, side, kind). */
function look(n, size) {
  const faces = new Uint32Array(n * 2)
  for (let i = 0; i < n; i++) {
    const x = int(size[0]), y = int(size[1]), z = int(size[2])
    const axis = int(3), side = int(2), run = 1 + int(12), kind = (rand() < 0.1 ? 11 : int(16)) | (rand() < 0.5 ? 128 : 0)
    faces[2 * i] = x | (y << 10) | (z << 20)
    faces[2 * i + 1] = (run | (axis << 8) | (side << 10) | (kind << 16)) >>> 0
  }
  return faces
}

let asks = 0, same = 0, firstLooked = 0, laterLooked = 0, laterAsks = 0, facesSeen = 0
for (let c = 0; c < 30; c++) {
  const size = [40 + int(400), 20 + int(150), 20 + int(400)]
  const faces = look(500 + int(40000), size)
  const cell = [0.5, 1, 1.25, 2][int(4)]
  for (const front of [0, 2]) for (const sign of [1, -1]) {
    for (let d = 0; d < 6; d++) {
      const across = 2 - front, beside = rand() * size[across] * 1.2 - size[across] * 0.1, hood1 = rand() * size[1]
      const edge = [size[0] / 2, size[1], size[2] / 2]
      edge[front] = sign > 0 ? size[front] : 0
      edge[across] = Math.max(0, Math.min(size[across], beside))
      const count = { looked: 0 }
      const got = ventFace(faces, size, front, sign, beside, hood1, cell, [...edge], count)
      const want = oldFace(faces, size, front, sign, beside, hood1, cell, [...edge])
      asks++
      if (got.every((v, i) => Object.is(v, want[i]))) same++
      else if (asks - same <= 3) console.log(`    look ${c} front ${front} sign ${sign}: old ${want} new ${got}`)
      if (d === 0) { firstLooked += count.looked; facesSeen += faces.length / 2 }
      else { laterLooked += count.looked; laterAsks++ }
    }
  }
}
check(same === asks, `the same face as the look over every face in ${same} of ${asks} asks (30 random looks, every nose, 6 dents each)`)
const laterShare = laterLooked / laterAsks / (facesSeen / 120)
check(firstLooked >= facesSeen, `a look's first ask for a nose looks over all its faces once (${firstLooked} of ${facesSeen})`)
check(laterShare <= 0.1, `each later dent on the same look looks at ${(laterShare * 100).toFixed(1)}% of its faces (at most 10%)`)

console.log(failures.length ? `FAIL vent-face: ${failures.length}` : 'ok vent-face')
process.exit(failures.length ? 1 : 0)
