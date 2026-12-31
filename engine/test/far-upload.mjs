// A far tile's faces reach the GPU a slice at a time (page/far-upload.ts, #958). A dense tile is 3.4 MB and was one
// `queue.writeBuffer` (34 to 39 ms on the page's thread, twice in a chase, each a 60 ms frame). This holds the upload
// to a few hundred kilobytes a call, to a tile that is handed over only once every byte is in, and to a buffer that is
// not left behind when a slice fails. Nothing here is timed: bytes a call, for a tile of a fixed size.
//
//   node test/far-upload.mjs
import { readFileSync } from 'node:fs'
import { FAR_CHUNK_BYTES, uploadFaces } from '../page/far-upload.ts'

// Object.assign, not `globalThis.X = …`: an assignment in a checked script would retype the page's WebGPU globals.
Object.assign(globalThis, { GPUBufferUsage: { VERTEX: 0x20, COPY_DST: 0x8 } })

const failures = []
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }

/** A device that keeps what each call wrote, and the buffer as it stood when `done` was called. */
const fakeDevice = () => {
  const log = { calls: [], created: [], destroyed: 0 }
  const device = {
    createBuffer: (d) => { const b = { label: d.label, bytes: new Uint8Array(d.size), destroy: () => { log.destroyed++ } }; log.created.push(b); return b },
    queue: {
      writeBuffer: (buffer, at, data, from, size) => {
        log.calls.push(size)
        buffer.bytes.set(data.subarray(from, from + size), at)
      },
    },
  }
  return { device, log }
}
const now = async (_bytes, work) => work()

// A dense tile: 3.4 MB of faces, 20 bytes each, no two alike.
const faces = new Uint8Array(170_000 * 20)
for (let i = 0; i < faces.length; i++) faces[i] = (i * 2654435761 >>> 24) & 255

{
  const { device, log } = fakeDevice()
  let handed = null, writtenAtHandOver = -1
  await uploadFaces(device, 'far 3_4/0', faces, now, (buffer) => {
    handed = buffer
    writtenAtHandOver = buffer.bytes.every((b, i) => b === faces[i]) ? faces.length : -1
  })
  check(faces.byteLength === 3_400_000, `the tile is 3.4 MB (${faces.byteLength} bytes)`)
  check(Math.max(...log.calls) <= FAR_CHUNK_BYTES && FAR_CHUNK_BYTES <= 300_000, `no call writes over ${FAR_CHUNK_BYTES} bytes (the longest wrote ${Math.max(...log.calls)}; it was 3,400,000 in one call)`)
  check(log.calls.length === Math.ceil(faces.length / FAR_CHUNK_BYTES), `the tile takes ${log.calls.length} calls`)
  check(log.calls.every((n) => n % 4 === 0) && FAR_CHUNK_BYTES % 20 === 0, 'every call is a whole number of faces and of 4 bytes, as writeBuffer needs')
  check(handed === log.created[0] && writtenAtHandOver === faces.length, 'the tile is handed over with every byte in place, once')
  check(log.created.length === 1 && log.destroyed === 0, 'one buffer, kept')
}

// Handed over only after the last slice: nothing holds the buffer before then, so no frame draws half of it.
{
  const { device } = fakeDevice()
  let handedAt = 0, slices = 0
  await uploadFaces(device, 'far x', faces, async (_bytes, work) => { const r = work(); slices++; return r }, () => { handedAt = slices + 1 })
  check(handedAt === slices, `it is handed over inside the last slice (${handedAt} of ${slices})`)
}

// A slice that fails leaves no buffer behind and hands nothing over.
{
  const { device, log } = fakeDevice()
  let handed = false, n = 0
  const failing = async (bytes, work) => { if (bytes > 0 && ++n === 5) throw new Error('lost'); return work() }
  const outcome = await uploadFaces(device, 'far y', faces, failing, () => { handed = true }).then(() => 'ok', (e) => String(e.message))
  check(outcome === 'lost' && !handed && log.destroyed === 1, 'a failed slice throws, hands nothing over and destroys the buffer')
}

// A tile with no faces is still handed over.
{
  const { device } = fakeDevice()
  let handed = 0
  await uploadFaces(device, 'far z', new Uint8Array(0), now, () => { handed++ })
  check(handed === 1, 'an empty tile is handed over')
}

// And far.ts uses it: the faces are not written whole any more.
const far = readFileSync(new URL('../page/far.ts', import.meta.url), 'utf8')
check(/uploadFaces\(/.test(far) && !/writeBuffer\(\s*buffer\s*,\s*0\s*,\s*faces\s*\)/.test(far), 'far.ts uploads a tile through uploadFaces, not as one writeBuffer of its faces')

if (failures.length) { console.log(`\n${failures.length} failed`); process.exit(1) }
{
  // The far model let go between two slices (#2590): nothing more is written, the run is given back and nothing is held.
  const faces = new Uint8Array(FAR_CHUNK_BYTES * 3), wrote = []
  let gone = false, gave = 0, held = 0
  await uploadFaces({ createBuffer() { throw new Error('no buffer of its own') }, queue: { writeBuffer: (_b, at) => { if (gone) throw new Error('written after it was let go'); wrote.push(at) } } }, 'cut off', faces,
    async (_bytes, work) => { const r = work(); if (wrote.length === 1) gone = true; return r }, () => held++, { buffer: {}, first: 10, give: () => gave++ }, () => gone)
  if (wrote.join() !== '200' || gave !== 1 || held) throw new Error(`cut off: wrote at ${wrote}, given back ${gave} times, held ${held}`)
  console.log('  ok   an upload stops where the far model is let go')
}
console.log('\nfar-upload: all ok')
