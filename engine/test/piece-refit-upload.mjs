// A piece's new faces reach the GPU a slab a frame (page/pieces.ts `refit`, #958). A car's smooth faces are 2 MB;
// written in one `queue.writeBuffer` they held the page's thread 40 to 48 ms on a busy GPU, once or more in a chase.
// This stands a GPU queue in that counts the bytes written a call and a frame, with one piece refitted among many,
// and holds the bytes to a budget, the old faces to drawing until the new are whole, and the new to be the same bytes.
//
//   node test/piece-refit-upload.mjs
import { pieces as createPieces } from '../page/pieces.ts'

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

if (failures.length) { console.error(`\nFAILED\n  ${failures.join('\n  ')}`); process.exit(1) }
console.log('\npiece-refit-upload: ok')
