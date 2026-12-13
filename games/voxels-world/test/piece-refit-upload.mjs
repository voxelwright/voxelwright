// A piece's new faces reach the GPU a slab a frame (page/pieces.ts `refit`, #958). A car's smooth faces are 2 MB;
// written in one `queue.writeBuffer` they held the page's thread 40 to 48 ms on a busy GPU, once or more in a chase.
// This stands a GPU queue in that counts the bytes written a call and a frame, with one piece refitted among many,
// and holds the bytes to a budget, the old faces to drawing until the new are whole, and the new to be the same bytes.
// Then the sort (#958): a car's faces sorted on the page's thread took 128 ms in one frame on an Ally. The worker that
// makes them (streetfaces.ts, asked by main/smoother.ts) sorts them; `refit` writes those words as they are, one copy
// for every piece wearing the look. When no words came, the page sorts a slice at a time.
//
//   node test/piece-refit-upload.mjs
import { createSmoother } from '../places/sf/main/smoother.ts'
import { pieces as createPieces, sortFaces } from '../../../engine/page/pieces.ts'

const failures = []
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }

globalThis.GPUShaderStage = { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 }
globalThis.GPUBufferUsage = { MAP_READ: 1, MAP_WRITE: 2, COPY_SRC: 4, COPY_DST: 8, INDEX: 16, VERTEX: 32, UNIFORM: 64, STORAGE: 128, INDIRECT: 256, QUERY_RESOLVE: 512 }
globalThis.GPUTextureUsage = { COPY_SRC: 1, COPY_DST: 2, TEXTURE_BINDING: 4, STORAGE_BINDING: 8, RENDER_ATTACHMENT: 16 }

// The queue's bytes, by buffer: what each call wrote, and what each buffer holds now.
const buffers = []
const calls = []
const queue = {
  writeBuffer(buf, offset, data, dataOffset = 0, size) {
    const n = (size ?? data.length - dataOffset) * (data.BYTES_PER_ELEMENT ?? 1)
    if (buf.label === 'pieces uniforms') return
    calls.push({ label: buf.label, bytes: n })
    const from = new Uint8Array(data.buffer, data.byteOffset + dataOffset * (data.BYTES_PER_ELEMENT ?? 1), n)
    buf.bytes.set(from, offset)
  },
  writeTexture() {},
  onSubmittedWorkDone: () => Promise.resolve(),
}
const device = {
  limits: { minUniformBufferOffsetAlignment: 256 },
  createShaderModule: () => ({ getCompilationInfo: async () => ({ messages: [] }) }),
  createBindGroupLayout: () => ({}), createPipelineLayout: () => ({}), createSampler: () => ({}), createBindGroup: () => ({}),
  createTexture: () => ({ createView: () => ({}), destroy() {} }),
  createBuffer: (desc) => { const b = { label: desc.label, size: desc.size, bytes: new Uint8Array(desc.size), destroyed: false, destroy() { this.destroyed = true } }; buffers.push(b); return b },
  createRenderPipeline: () => ({}), createRenderPipelineAsync: async () => ({}),
  queue,
}
const march = { looks: {}, globals: {}, sun: { all: {} }, localLights: { buffer: {} }, tubeLights: { buffer: {} }, knobs: { buffer: {} }, panes: () => ({}) }
const ps = await createPieces(device, 'rgba16float', march)

// A look of rows `rows` long, each its own face: 2 words, and 4 smooth words each (a car's is ~90 000 faces).
const look = (rows, tag) => {
  const faces = new Uint32Array(rows * 2), smooth = new Uint32Array(rows * 4)
  for (let i = 0; i < rows; i++) {
    faces[i * 2] = (i % 200) | (((i >> 8) % 100) << 10) | ((i >> 15) << 20); faces[i * 2 + 1] = 1 | (12 << 16)
    for (let k = 0; k < 4; k++) smooth[i * 4 + k] = (tag * 7919 + i * 4 + k) >>> 0
  }
  return { faces, smooth }
}
const size = [200, 100, 40]
const bornOf = (l) => ({ faces: l.faces, smooth: l.smooth, low: [0, 0, 0], size, com: [0, 0, 0] })

// Thirty small pieces, and one big one: the car.
const small = []
for (let i = 0; i < 30; i++) small.push(ps.add(bornOf(look(40, i + 1))))
const squareLook = look(60_000, 100)
const car = ps.add(bornOf(squareLook))
const to = { size: [640, 360], format: 'rgba16float' }
const cam = { eye: [0, 5, 0], forward: [1, 0, 0], right: [0, 0, 1], up: [0, 1, 0], tanHalf: 0.7 }
const frame = () => { const before = calls.length; ps.prepare(to, cam, [0, 1, 0]); return calls.slice(before) }

frame()
const oldBuffer = car.faces, oldCount = car.count
check(oldCount === 60_000, `the square look is whole on the GPU (${oldCount} faces)`)

// The smoothed look comes: 90 000 faces, 2.16 MB. Its answer is the faces the old way would have uploaded.
const smoothLook = look(90_000, 200)
calls.length = 0
car.born.smooth = undefined
ps.refit(car, smoothLook.faces, smoothLook.smooth)
const bytes = smoothLook.faces.length / 2 * 24
const perFrame = []
const during = []
for (let i = 0; i < 400; i++) {
  const made = frame()
  perFrame.push(made.reduce((s, c) => s + c.bytes, 0))
  during.push({ faces: car.faces, count: car.count })
  if (car.count !== oldCount) break
}
const worstCall = Math.max(0, ...calls.map((c) => c.bytes))
const worstFrame = Math.max(0, ...perFrame)
const total = calls.reduce((s, c) => s + c.bytes, 0)
console.log(`  (${bytes} bytes in ${perFrame.length} frames: worst call ${worstCall}, worst frame ${worstFrame})`)
check(car.count === 90_000 && car.faces !== oldBuffer, 'the piece is drawing the smooth faces in the end')
check(total === bytes, `every byte of them is written once (${total} of ${bytes})`)
check(worstCall <= 256 * 1024, `no call writes over 256 KB (the worst wrote ${worstCall})`)
check(worstFrame <= 256 * 1024, `no frame writes over 256 KB (the worst wrote ${worstFrame})`)
check(perFrame[0] === 0, 'when the worker supplied no sorted words, a large sort yields before the first upload')
check(perFrame.length > 1, 'and it takes more than one frame')
check(during.slice(0, -1).every((d) => d.faces === oldBuffer && d.count === oldCount), 'the old faces draw, untouched, until the new are whole')
const written = buffers.find((b) => b.label === 'piece faces' && b.size === bytes)
check(written !== undefined && written.bytes.length === bytes && car.faces === written, 'the piece draws the buffer that was filled')
let wrong = 0
if (written) {
  const words = new Uint32Array(written.bytes.buffer)
  for (let f = 0; f < 90_000; f++) {
    if (words[f * 6] !== smoothLook.faces[f * 2] || words[f * 6 + 1] !== smoothLook.faces[f * 2 + 1]) wrong++
    for (let k = 0; k < 4; k++) if (words[f * 6 + 2 + k] !== smoothLook.smooth[f * 4 + k]) wrong++
  }
}
check(wrong === 0, `the bytes are the faces and their smooth words (${wrong} wrong)`)

// One piece changed among many: the others are not written at all.
const others = calls.filter((c) => c.bytes < 24 * 40 + 1)
check(others.length === 0, 'none of the thirty small pieces were written again')

// Several pieces owed at once share the frame's bytes, not each its own.
const a = look(70_000, 300), b = look(70_000, 400)
const carA = ps.add(bornOf(look(100, 5))), carB = ps.add(bornOf(look(100, 6)))
frame()
calls.length = 0
ps.refit(carA, a.faces, a.smooth); ps.refit(carB, b.faces, b.smooth)
const shared = []
for (let i = 0; i < 400; i++) { shared.push(frame().reduce((s, c) => s + c.bytes, 0)); if (carA.count === 70_000 && carB.count === 70_000) break }
check(carA.count === 70_000 && carB.count === 70_000, 'two refits owed at once both arrive')
check(Math.max(...shared) <= 256 * 1024, `and share a frame's bytes (the worst frame wrote ${Math.max(...shared)})`)

// A piece let go mid-way writes nothing more, and a second refit takes the first's place.
const gone = ps.add(bornOf(look(100, 7))), twice = ps.add(bornOf(look(100, 8)))
frame()
const g = look(80_000, 500), t1 = look(80_000, 600), t2 = look(50_000, 700)
ps.refit(gone, g.faces, g.smooth); ps.refit(twice, t1.faces, t1.smooth)
frame()
gone.destroy()
ps.refit(twice, t2.faces, t2.smooth)
calls.length = 0
for (let i = 0; i < 400 && twice.count !== 50_000; i++) frame()
check(twice.count === 50_000, 'a second refit takes the first one\'s place')
const stray = calls.filter((c) => c.bytes > 0).reduce((s, c) => s + c.bytes, 0)
check(stray === 50_000 * 24, `and nothing of the first, or of a piece let go, is written after (${stray} of ${50_000 * 24})`)

// ── The sort (#958) ──────────────────────────────────────────────────────────────────────────────────────────────
// A look whose sort moves faces: every third is glass (drawn after the solid), every seventh a lamp.
const glassyLook = (rows, tag) => {
  const l = look(rows, tag)
  for (let i = 0; i < rows; i++) l.faces[i * 2 + 1] = 1 | ((i % 3 === 0 ? 11 : i % 7 === 0 ? 15 : 12) << 16)
  return l
}
/** The bytes the page's own sort makes of a look (pieces.ts `sortFaces`, as `refit` was before #958). */
const sortedBytes = (l) => { const r = sortFaces({ faces: l.faces, smooth: l.smooth }, undefined, []); return new Uint8Array(r.sorted.buffer, r.sorted.byteOffset, r.sorted.byteLength).slice() }
const holds = (piece, want) => piece.faces?.bytes !== undefined && piece.faces.bytes.length >= want.length && piece.faces.bytes.subarray(0, want.length).every((v, i) => v === want[i])
const pump = (done) => { for (let i = 0; i < 400 && !done(); i++) frame() }

// (c) No sorted words (an older worker, a look refitted from this thread): sorted here, and the right bytes written.
const plain = glassyLook(30_000, 800), plainWant = sortedBytes(plain)
const plainPiece = ps.add(bornOf(look(100, 9)))
frame()
ps.refit(plainPiece, plain.faces, plain.smooth)
pump(() => plainPiece.count === 30_000)
check(plainPiece.count === 30_000 && holds(plainPiece, plainWant), 'without sorted words the faces are sorted on the page\'s thread, as before, to the same bytes')
// Words that are not a sort of these faces (a detached buffer, a short answer) are not used.
const bad = glassyLook(20_000, 900), badWant = sortedBytes(bad)
const badPiece = ps.add(bornOf(look(100, 10)))
frame()
ps.refit(badPiece, bad.faces, bad.smooth, { sorted: new Uint32Array(6), count: 1, glass: 0, hasLamp: false })
pump(() => badPiece.count === 20_000)
check(badPiece.count === 20_000 && holds(badPiece, badWant), 'sorted words that do not fit the faces are put aside and the faces sorted here')

// (a), (b) With the worker's words: three pieces wearing one look. The faces given are zeroed, so a sort on the page's
// thread would write zeros; the words written are the worker's, and they are `sortFaces`'s own bytes for the look.
const one = glassyLook(40_000, 1000), sharedWant = sortedBytes(one)
const given = sortFaces({ faces: one.faces, smooth: one.smooth }, undefined, [])
const blankFaces = new Uint32Array(one.faces.length), blankSmooth = new Uint32Array(one.smooth.length)
const wearers = [0, 1, 2].map((i) => ps.add(bornOf(look(100, 11 + i))))
frame()
for (const w of wearers) ps.refit(w, blankFaces, blankSmooth, given)
frame()
wearers[0].destroy()
// One asked again mid-way, with no words: the look's words, still held for the third, are used, not sorted again.
ps.refit(wearers[1], blankFaces, blankSmooth)
pump(() => wearers[2].count === 40_000)
check(wearers[2].count === 40_000 && holds(wearers[2], sharedWant), 'with sorted words, the bytes written are sortFaces\'s own for the look, and nothing is sorted on the page\'s thread')
check(given.sorted.buffer.byteLength > 0, 'the words are kept while another piece still owes them')
pump(() => wearers[1].count === 40_000)
check(wearers[1].count === 40_000 && holds(wearers[1], sharedWant), 'a piece asked again mid-way gets the same words, not a sort of its own')
check(given.sorted.buffer.byteLength === 0, 'and the words are let go once the last piece has them')

// The worker and the smoother: `smoothen` asks for the sort, the worker answers with it, and every piece wearing the
// look is refitted with that one answer.
const answers = []
globalThis.self = globalThis
globalThis.postMessage = (m) => answers.push(m)
await import('../../../engine/page/streetfaces.ts')
const asks = []
const fakeWorker = { postMessage: (m) => asks.push(m) }
const refits = []
const fakeLent = () => ({ get: () => fakeWorker, rest() {}, end() {}, fail() {}, quiet: () => 0, live: true })
const smoother = createSmoother({ lent: fakeLent, sharedLent: fakeLent, refit: (...args) => { refits.push(args); ps.refit(...args) }, fineCarSpec: {}, adoptFineCarLook() {} })
const kSize = [40, 30, 48]
const kinds = new Uint16Array(kSize[0] * kSize[1] * kSize[2])
for (let z = 4; z < 44; z++) for (let y = 3; y < 26; y++) for (let x = 4; x < 36; x++) {
  const d = Math.hypot(x - 20, (y - 3) * 1.4, z - 24)
  if (d < 20) kinds[x + kSize[0] * (y + kSize[1] * z)] = y > 16 && Math.abs(z - 24) < 12 ? 11 : 12
}
const born = { faces: new Uint32Array(2), low: [0, 0, 0], size: kSize, com: [0, 0, 0] }
const riders = [ps.add(bornOf(look(100, 20))), ps.add(bornOf(look(100, 21)))]
frame()
smoother.smoothen(kinds, kSize, born)
smoother.smoothing.get(born).push(...riders)
check(asks.length === 1 && asks[0].sort === true, 'the smoother asks the worker to sort the faces it makes')
self.onmessage({ data: asks[0] })
for (let i = 0; i < 100 && !answers.length; i++) await new Promise((r) => setTimeout(r, 10))
const ans = answers[0]
check(ans?.sortedFaces !== undefined && ans.sortedFaces.count * 2 === ans.faces.length, `the worker answers with the faces sorted (${ans?.sortedFaces?.count ?? 0} faces, ${ans?.sortedFaces?.glass ?? 0} glass)`)
const workerWant = ans ? sortedBytes(ans) : new Uint8Array(0)
const ansWords = ans?.sortedFaces ? new Uint8Array(ans.sortedFaces.sorted.buffer, ans.sortedFaces.sorted.byteOffset, ans.sortedFaces.sorted.byteLength) : new Uint8Array(0)
check(ans?.sortedFaces !== undefined && ansWords.length === workerWant.length && ansWords.every((v, i) => v === workerWant[i]), 'its words are sortFaces\'s own bytes for its faces')
if (ans) smoother.heardSmoothNow({ data: ans })
check(refits.length === 2 && ans?.sortedFaces !== undefined && refits.every((r) => r[3] === ans.sortedFaces), 'each piece wearing the look is refitted with that one sorted answer')
const count = ans?.sortedFaces?.count ?? -1
pump(() => riders.every((r) => r.count === count))
check(riders.every((r) => r.count === count && holds(r, workerWant)), 'and draws those bytes')

if (failures.length) { console.error(`\nFAILED\n  ${failures.join('\n  ')}`); process.exit(1) }
console.log('\npiece-refit-upload: ok')
