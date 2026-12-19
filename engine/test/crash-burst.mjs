// The work a car crash lays on the page's thread, moved off the crash's own frames (#958). In a traced night chase on a
// ROG Ally a crash was eleven frames of 55 to 92 ms. Each check here counts the work done on the frames it was moved
// from (cells written, fields built), never times.
//
// A crashed car's live occupancy is filled ahead of the blow: the blow's frame packed and sent the whole car
// (`packVolumeBytes` 8.7 ms of a 92 ms frame). With the intact kinds filled a slab a frame while the car is near
// (`HeroRenderer.warmLive`), the blow's frame sends only the box the glass left, and the texture the car then draws from
// holds exactly the cells a whole write would have.
//
// A car's crash field is built on its first blow's frame, and the blows after it are gathered into one build every few
// frames: a chase's crash lands a blow a frame, and each build (2.3 to 7.5 ms on the Ally) ran in seven of the eleven.
//
// Dent rebuilds and hero-filtered voxel faces sort in slices and share a frame's face writes with refits.
// Keep drawing a complete mesh while its replacement is pending, and only advance it in the main view.
//
// A blow's scorch on a burning car (`HeroHeat.owe`) is laid a third of its rows a drawn frame, oldest blow first and
// before any burn that reaches the same rows, where laying it whole on the car's exterior, sub-meshes and far skin
// held the blow's frame 11 ms on the Ally; the char it leaves is main's to the byte.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'
import { VehicleDeformation } from '../page/crash-field.ts'
import { crashGridShown } from '../page/crash-field.ts'
import * as heroMesh from '../page/hero-mesh.ts'
import { HeroHeat, settleHeroHeat } from '../page/hero-mesh.ts'
import { updateHeroOccupancy } from '../page/hero-vehicle.ts'
import { GT_COUPE, outsideAir, sculptCoupeScript } from '../page/car-sculpt.ts'
import { faces as fineFaces } from '../page/fine.ts'
import { createHeroFaceCoverer } from '../page/hero-vehicle.ts'
import { pieces as createPieces, sortFaces } from '../page/pieces.ts'
import { packHeroMesh } from '../sf/hero-mesh.mjs'

const { createHeroRenderer, heroOccupancyWrites } = heroMesh
const SIZE = [40, 24, 30], [W, H, D] = SIZE, CELLS = W * H * D
// What a frame ahead may fill: the brief's 1.5 ms a frame on the Ally, where packing a 905,000-cell patrol car took 8.7 ms.
const AHEAD_CELLS = 131_072
// How often one car's crash field may be built after its first blow: once in four frames, 67 ms at 60 Hz.
const FIELD_EVERY = 4
// What a frame may ask a hero's coverer: 25,000 cells, about half a millisecond on an M1 Pro and 1.2 on the Ally.
const COVERED_A_FRAME = 25_000
const FACE_BYTES_A_FRAME = 192 * 1024
const FACE_STRIDE_BYTES = 24
const FACE_BUFFER_LABELS = new Set(['piece faces', 'piece mega face slab', 'torn body mesh'])
const copyFaceBytes = (buffer, offset, data, from = 0, words = data.length - from) => {
  const bytes = new Uint8Array(data.buffer, data.byteOffset + from * 4, words * 4)
  buffer.bytes.set(bytes, offset)
  buffer.written.fill(1, offset, offset + bytes.length)
  buffer.uploaded = (buffer.uploaded ?? 0) + bytes.length
  return bytes.length
}
const assertDrawnFaceRangeComplete = (buf, first, count, label = 'drawn face slice') => {
  assert.ok(buf && count > 0, `${label}: non-empty face buffer bound`)
  const start = first * FACE_STRIDE_BYTES
  const end = (first + count) * FACE_STRIDE_BYTES
  assert.ok(start >= 0 && end <= buf.size, `${label}: drawn span [${start}, ${end}) within buffer size ${buf.size}`)
  for (let b = start; b < end; b++) {
    if (buf.written[b] !== 1) {
      assert.fail(`${label}: unwritten byte at offset ${b} inside drawn span [${start}, ${end}) of ${buf.label}`)
    }
  }
  return new Uint32Array(buf.bytes.buffer, buf.bytes.byteOffset + start, count * (FACE_STRIDE_BYTES / 4))
}
const at = (x, y, z) => (y * D + z) * W + x

/** A box of body (kind 12) with a pane of glass (kind 11) along one side, as a car's look holds them. */
function intactKinds() {
  const kinds = new Uint16Array(CELLS)
  for (let y = 4; y < 20; y++) for (let z = 3; z < 27; z++) for (let x = 2; x < 38; x++) {
    const shell = x === 2 || x === 37 || y === 4 || y === 19 || z === 3 || z === 26
    if (shell) kinds[at(x, y, z)] = z === 3 && y >= 12 && y < 18 && x >= 10 && x < 30 ? 11 : 12
  }
  return kinds
}
/** The intact kinds with the pane taken, and the box it was in (what `stripWindowGlass` returns). */
function struck(kinds) {
  const after = kinds.slice()
  for (let y = 12; y < 18; y++) for (let x = 10; x < 30; x++) after[at(x, y, 3)] = 0
  return { after, dirty: { low: [10, 12, 3], size: [20, 6, 1] } }
}
const binary = (kinds) => Uint8Array.from(kinds, (k) => (k ? 1 : 0))

/** A device that keeps what each 3D texture was given, cell by cell, and counts the cells sent to each. */
function recordingDevice() {
  const made = [], written = new Map(), writes = new Map()
  const syncPipelines = [], warmed = []
  let cellsSent = 0
  const device = {
    limits: { maxTextureDimension3D: 2048, minUniformBufferOffsetAlignment: 256 },
    lost: new Promise(() => {}),
    pushErrorScope() {}, popErrorScope: async () => null,
    createShaderModule: () => ({ getCompilationInfo: async () => ({ messages: [] }) }),
    createBindGroupLayout: () => ({}), createPipelineLayout: () => ({}), createSampler: () => ({}), createBindGroup: () => ({}),
    createBuffer: ({ size, label }) => ({ size, label, destroy() {} }),
    createTexture: (desc) => {
      const texture = { ...desc, createView: () => ({}), destroy() { texture.destroyed = true } }
      if (desc.dimension === '3d' && desc.format === 'r8uint') { texture.cells = new Uint8Array(desc.size[0] * desc.size[1] * desc.size[2]); made.push(texture) }
      return texture
    },
    createRenderPipeline: ({ label }) => { syncPipelines.push(label); return { label } },
    createRenderPipelineAsync: async ({ label }) => { warmed.push(label); return { label } },
    queue: {
      writeBuffer(buffer, offset, data) { written.set(buffer, new Uint32Array((data.buffer ?? data).slice(data.byteOffset ?? 0, (data.byteOffset ?? 0) + (data.byteLength ?? data.length)))) },
      writeTexture({ texture, origin = [0, 0, 0] }, data, { bytesPerRow, rowsPerImage }, size) {
        writes.set(texture.label, (writes.get(texture.label) ?? 0) + 1)
        if (!texture.cells) return
        const [w, h, d] = size, [tw, th] = texture.size
        cellsSent += w * h * d
        for (let z = 0; z < d; z++) for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
          texture.cells[((z + origin[2]) * th + y + origin[1]) * tw + x + origin[0]] = data[z * rowsPerImage * bytesPerRow + y * bytesPerRow + x]
        }
      },
      onSubmittedWorkDone: () => new Promise(() => {}),
    },
  }
  return { device, made, written, syncPipelines, warmed, sent: () => cellsSent, writes: (label) => writes.get(label) ?? 0 }
}
/** A texture's cells in the kinds' own order (x fastest, then z, then y), to set beside `binary(kinds)`. */
function asKinds(texture) {
  const out = new Uint8Array(CELLS), [tw, th] = texture.size
  for (let y = 0; y < H; y++) for (let z = 0; z < D; z++) for (let x = 0; x < W; x++) out[at(x, y, z)] = texture.cells[(z * th + y) * tw + x]
  return out
}

async function withRenderer(run) {
  const prev = { GPUShaderStage: globalThis.GPUShaderStage, GPUBufferUsage: globalThis.GPUBufferUsage, GPUTextureUsage: globalThis.GPUTextureUsage, GPUColorWrite: globalThis.GPUColorWrite }
  globalThis.GPUShaderStage = { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 }
  globalThis.GPUBufferUsage = { MAP_READ: 1, MAP_WRITE: 2, COPY_SRC: 4, COPY_DST: 8, INDEX: 16, VERTEX: 32, UNIFORM: 64, STORAGE: 128 }
  globalThis.GPUTextureUsage = { COPY_SRC: 1, COPY_DST: 2, TEXTURE_BINDING: 4, STORAGE_BINDING: 8, RENDER_ATTACHMENT: 16 }
  globalThis.GPUColorWrite = { RED: 1, GREEN: 2, BLUE: 4, ALPHA: 8, ALL: 15 }
  try {
    const rec = recordingDevice()
    const vertices = [0, 0, 0, 0, 0, -1, 0, 0, 1, 0, 0, 0, 0, -1, .1, 0, 0, 1, 0, 0, 0, -1, 0, .1]
    // One solid range, one mixing body and double-sided liner, and a pane.
    const tags = new Uint8Array(12 * 4)
    for (let i = 6; i < 9; i++) tags[i * 4 + 1] = 4
    for (let i = 9; i < 12; i++) tags[i * 4] = 1
    const mesh = packHeroMesh({ vertices: Float32Array.from([...vertices, ...vertices, ...vertices, ...vertices]), tags,
      ranges: Uint32Array.of(0, 3, 0, 0, 3, 6, 0, 0, 9, 3, 1, 0), indices: Uint16Array.from({ length: 12 }, (_, i) => i), atlas: new Uint8Array(128 * 128 * 4) })
    const sha = createHash('sha256').update(mesh).digest('hex')
    const payload = mesh.buffer.slice(mesh.byteOffset, mesh.byteOffset + mesh.byteLength)
    const renderer = await createHeroRenderer(rec.device, async () => ({ ok: true, status: 200, arrayBuffer: async () => payload }), 'rgba16float')
    const kinds = intactKinds()
    const root = await renderer.loadSkin('model', 1, { descriptor: { version: 1, url: '/car.hms', sha256: sha, byteLength: mesh.byteLength }, baseline: { size: SIZE, kinds }, charts: [[0, 0, 0, 0, 1, 1]] })
    const loaded = rec.made.length
    const skin = renderer.forkSkin(root, 'car:1', 2)
    const view = { vp: new Float32Array(16), eye: [0, 0, 0], sun: [0, 1, 0, 1], sunColour: [1, 1, 1, 1],
      ambient: [.2, .2, .2, 1], tubeAnchor: [0, 0, 0], tubeLights: {}, knobs: {}, lighting: { globals: {}, sunMap: {}, localLights: {} } }
    const prepare = (live, more, writeVelocity = true) => {
      const instance = { skin, worldMat: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 5, 0, 5, 1], ...(live ? { live } : {}), ...more }
      return renderer.prepare(view, { width: 64, height: 64, format: 'rgba16float' }, { ndcJitter: [0, 0], writeVelocity, main: true }, [instance])
    }
    // `inFlight`: the frame is submitted and the GPU never says it is done, as in a page where the next frame is
    // prepared before the last has finished; otherwise it is let go at once.
    const frame = (live, more, inFlight = false) => {
      const before = rec.sent()
      const made = prepare(live, more)
      if (inFlight) made.submitted(); else made.discard()
      return rec.sent() - before
    }
    try { await run({ renderer, skin, kinds, frame, prepare, rec, liveTextures: () => rec.made.slice(loaded) }) }
    finally { renderer.destroy() }
  } finally {
    Object.assign(globalThis, prev)
  }
}

test('the first car, broken pane and cut surface draw without synchronous compilation in either velocity mode (#1457)', async (t) => {
  // The browser releases the skin after the essential pipelines. Without rAF, Node would wait for every variant.
  const raf = globalThis.requestAnimationFrame
  globalThis.requestAnimationFrame = (cb) => setImmediate(cb)
  t.after(() => { if (raf) globalThis.requestAnimationFrame = raf; else delete globalThis.requestAnimationFrame })
  await withRenderer(({ kinds, prepare, rec }) => {
    const { after, dirty } = struck(kinds)
    const damage = { kinds: after, size: SIZE, origin: [0, 0, 0], revision: 1, dirty, base: kinds }
    // TAA can start or stop between the skin loading and the first frame. Draw both before another warm-up turn.
    for (const live of [undefined, damage]) {
      for (const writeVelocity of [false, true]) {
        const draws = []
        let pipeline
        const pass = {
          setPipeline(p) { pipeline = p }, setBindGroup() {}, setVertexBuffer() {}, setIndexBuffer() {},
          drawIndexed() { draws.push(pipeline.label) },
        }
        const frame = prepare(live, undefined, writeVelocity)
        frame.recordOpaque(pass)
        frame.recordGlass(pass, undefined, 1)
        frame.recordGlass(pass, undefined, 2)
        assert.equal(draws.length, 6, 'two body ranges and the multiply/add pair for both sides of the glass')
        assert.equal(draws.filter(label => !label.includes('/solid/')).length, live ? 6 : 1, 'only the mixed range needs clipping until the pane breaks')
        frame.recordAux(pass)
        assert.equal(draws.length, 9, 'the auxiliary pass draws each range once')
        frame.discard()
      }
    }
    for (const writeVelocity of [false, true]) {
      const cut = prepare(damage, { planes: [[1, 0, 0, -0.5]] }, writeVelocity)
      let caps = 0
      const pass = { setPipeline() {}, setBindGroup() {}, setVertexBuffer() {}, setIndexBuffer() {}, drawIndexed() {}, draw() { caps++ } }
      cut.recordOpaque(pass)
      cut.recordAux(pass)
      assert.equal(caps, 2, 'the cut draws a cap in both colour and auxiliary passes')
      cut.discard()
    }
    assert.deepEqual(rec.syncPipelines, [], 'the first visible car must not stall the GPU process compiling pipelines')
    assert.ok(!rec.warmed.some(label => label.includes('/merged')), 'the first skin can use range draws before optional pipelines finish')
  })
})

test('intact cars allocate zero pre-warmed occupancy textures; carved cars upload coarse occupancy on demand and update dirty boxes in place (#1141)', async () => {
  await withRenderer(async ({ renderer, skin, kinds, frame, liveTextures }) => {
    renderer.warmLive?.(skin, kinds)
    const ahead = []
    for (let i = 0; i < 6; i++) ahead.push(frame(undefined))
    assert.ok(ahead.every((n) => n === 0), `intact cars never pre-warm 3D occupancy textures (${ahead.join(', ')})`)
    assert.equal(liveTextures().length, 0, 'zero live 3D textures allocated before carve')
    const { after, dirty } = struck(kinds)
    const writes = heroOccupancyWrites?.()
    frame({ kinds: after, size: SIZE, origin: [0, 0, 0], revision: 1, dirty, base: kinds })
    if (writes) assert.equal(heroOccupancyWrites().whole - writes.whole, 1, 'first carve allocates and writes occupancy once on demand')
    const live = liveTextures().filter((t) => !t.destroyed)
    assert.equal(live.length, 1, 'the car draws from one live texture')
    // Non-zero values are 1 (intact live) or 2 (carved crater rim); binary mask matches `after`.
    assert.deepEqual(binary(asKinds(live[0])), binary(after), 'it holds exactly the struck live cells (with rim tags on carved edges)')
    // The next blows write only their expanded dirty box (cell + 1-cell rim neighborhood) into the same texture.
    frame({ kinds: after, size: SIZE, origin: [0, 0, 0], revision: 1, dirty, base: kinds }, undefined, true)
    const again = after.slice(); again[at(20, 19, 15)] = 0
    const next = frame({ kinds: again, size: SIZE, origin: [0, 0, 0], revision: 2, dirty: { low: [20, 19, 15], size: [1, 1, 1] } }, undefined, true)
    assert.ok(next <= 27, `a second blow, its last frame still on the GPU, sends only its dirty cell + 1-cell rim box (sent ${next})`)
    assert.deepEqual(binary(asKinds(liveTextures().filter((t) => !t.destroyed)[0])), binary(again))
  })
})

test('an intact car draws as intact with zero occupancy texture reads', async () => {
  await withRenderer(async ({ renderer, skin, kinds, frame, rec }) => {
    renderer.warmLive?.(skin, kinds)
    for (let i = 0; i < 4; i++) frame(undefined)
    // The instance's mode word (171): its first bit says the car reads live occupancy. Unset until a revision exists.
    const words = [...rec.written.entries()].filter(([b]) => b.label === 'hero-instance-uniforms').map(([, w]) => w)
    assert.ok(words.length > 0)
    for (const w of words) assert.equal(w[171] & 1, 0, 'no live occupancy is read before the blow')
  })
})

test('a blow allocates one live texture on demand and keeps exact live coverage', async () => {
  for (const [why, warmFrames, base] of [['the blow came first', 1, 'intact'], ['the kinds were not the ones filled', 4, 'other']]) {
    await withRenderer(async ({ renderer, skin, kinds, frame, liveTextures }) => {
      renderer.warmLive?.(skin, kinds)
      for (let i = 0; i < warmFrames; i++) frame(undefined)
      const { after, dirty } = struck(kinds)
      frame({ kinds: after, size: SIZE, origin: [0, 0, 0], revision: 1, dirty, base: base === 'intact' ? kinds : kinds.slice() })
      const live = liveTextures().filter((t) => !t.destroyed)
      assert.equal(live.length, 1, `${why}: one live texture on demand`)
      assert.deepEqual(binary(asKinds(live[0])), binary(after), `${why}: it holds the struck kinds`)
    })
  }
})

test('updateHeroOccupancy carries the blow box from the intact kinds, and only from them', () => {
  const kinds = intactKinds(), { after, dirty } = struck(kinds)
  const piece = () => ({ hero: { original: { kinds, size: SIZE } } })
  const first = piece()
  updateHeroOccupancy(first, after, SIZE, dirty, kinds)
  assert.equal(first.hero.live.revision, 1)
  assert.deepEqual(first.hero.live.dirty, dirty)
  assert.equal(first.hero.live.base, kinds, 'the box is measured from the intact kinds')
  const cropped = { ...piece(), texOffset: [1, 0, 0] }
  updateHeroOccupancy(cropped, after, SIZE, dirty, kinds)
  assert.equal(cropped.hero.live.base, undefined, 'a cropped look has no intact base')
  const other = piece()
  updateHeroOccupancy(other, after, SIZE, dirty, kinds.slice())
  assert.equal(other.hero.live.base, undefined, 'a box measured from other kinds is not passed as from the intact ones')
})

test('a car struck on frame after frame builds its crash field on the first blow, then at most once in four frames, and ends with every blow', async () => {
  await withRenderer(async ({ frame, rec }) => {
    const tracker = new VehicleDeformation()
    const body = { pos: [5, 0, 5], rot: [0, 0, 0, 1], cell: 1, born: { com: [0, 0, 0], size: SIZE }, front: 0 }
    const cabin = { min: [14, 8, 10], max: [26, 16, 20] }
    const built = () => rec.writes('hero-crash-field')
    const builds = []
    let deform
    for (let i = 0; i < 12; i++) {
      deform = tracker.recordImpact(1, body, [5 + 39 - i * 0.4, 10, 5 + 15], [1, 0, 0], 120 + i, 4000, cabin)
      const before = built()
      frame(undefined, { deform })
      builds.push(built() - before)
    }
    assert.equal(builds[0], 1, 'the first blow builds its field on its own frame')
    // The CPU (wheels, picking, the engine vent) reads the grid the renderer uploaded, a revision behind while a
    // rebuild waits, just as the picture is (#1147).
    const shownGrid = crashGridShown(deform)
    assert.ok(shownGrid, 'the upload shows its grid to the CPU')
    assert.ok(shownGrid.revision <= deform.revision, `the grid shown is from a blow already struck (${shownGrid.revision} of ${deform.revision})`)
    const total = builds.reduce((a, b) => a + b, 0)
    assert.ok(total <= Math.ceil(builds.length / FIELD_EVERY), `twelve blows on twelve frames build at most ${Math.ceil(builds.length / FIELD_EVERY)} fields (built ${total}: ${builds.join('')})`)
    // The blows since the last build are not lost: the field is built again from them within four frames, then rests.
    const after = []
    for (let i = 0; i < FIELD_EVERY + 2; i++) { const before = built(); frame(undefined, { deform }); after.push(built() - before) }
    assert.equal(after.slice(0, FIELD_EVERY).reduce((a, b) => a + b, 0), 1, `the last blows are built within ${FIELD_EVERY} frames (${after.join('')})`)
    assert.equal(after.slice(FIELD_EVERY).reduce((a, b) => a + b, 0), 0, 'and nothing is built once the field holds every blow')
    assert.equal(crashGridShown(deform)?.revision, deform.revision, 'and the CPU reads the grid that holds every blow')
  })
})

test('a voxel car rebuilds in slices and draws a complete mesh through repeated blows', async () => {
  const prev = { GPUShaderStage: globalThis.GPUShaderStage, GPUBufferUsage: globalThis.GPUBufferUsage, GPUTextureUsage: globalThis.GPUTextureUsage }
  globalThis.GPUShaderStage = { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 }
  globalThis.GPUBufferUsage = { MAP_READ: 1, MAP_WRITE: 2, COPY_SRC: 4, COPY_DST: 8, INDEX: 16, VERTEX: 32, UNIFORM: 64, STORAGE: 128, INDIRECT: 256, QUERY_RESOLVE: 512 }
  globalThis.GPUTextureUsage = { COPY_SRC: 1, COPY_DST: 2, TEXTURE_BINDING: 4, STORAGE_BINDING: 8, RENDER_ATTACHMENT: 16 }
  try {
    const writes = []
    const device = {
      limits: { minUniformBufferOffsetAlignment: 256 },
      createShaderModule: () => ({ getCompilationInfo: async () => ({ messages: [] }) }),
      createBindGroupLayout: () => ({}), createPipelineLayout: () => ({}), createSampler: () => ({}), createBindGroup: () => ({}),
      createTexture: () => ({ createView: () => ({}), destroy() {} }),
      createBuffer: (desc) => ({ label: desc.label, size: desc.size, bytes: new Uint8Array(desc.size), written: new Uint8Array(desc.size), destroy() {} }),
      createCommandEncoder: () => ({
        copyBufferToBuffer(src, srcOff, dst, dstOff, size) {
          dst.bytes.set(src.bytes.subarray(srcOff, srcOff + size), dstOff)
          dst.written.set(src.written.subarray(srcOff, srcOff + size), dstOff)
        },
        finish() { return {} },
      }),
      createRenderPipeline: () => ({}), createRenderPipelineAsync: async () => ({}),
      queue: {
        writeBuffer(buf, offset, data, from, words) {
          if (FACE_BUFFER_LABELS.has(buf.label)) writes.push(copyFaceBytes(buf, offset, data, from, words))
        },
        writeTexture() {}, submit() {}, onSubmittedWorkDone: () => Promise.resolve(),
      },
    }
    // Detector self-check: a half-written range inside a shared mega slab must be rejected.
    const halfSlab = device.createBuffer({ label: 'piece mega face slab', size: 256 * FACE_STRIDE_BYTES })
    copyFaceBytes(halfSlab, 10 * FACE_STRIDE_BYTES, new Uint32Array(6 * 4))
    assert.throws(() => assertDrawnFaceRangeComplete(halfSlab, 10, 5, 'half-written slab'), /unwritten byte/, 'half-written shared slab slice is caught')
    const march = { looks: {}, globals: {}, sun: { all: {} }, localLights: { buffer: {} }, tubeLights: { buffer: {} }, knobs: { buffer: {} }, panes: () => ({}) }
    const ps = await createPieces(device, 'rgba16float', march)
    // A car's side: rows eight cells long along x, solid paint.
    const rows = 4000, faces = new Uint32Array(rows * 2)
    for (let i = 0; i < rows; i++) { faces[i * 2] = ((i % 20) * 8) | ((i / 20 | 0) % 40 << 10) | ((i / 800 | 0) << 20); faces[i * 2 + 1] = 8 | (12 << 16) }
    const born = { faces, low: [0, 0, 0], size: [160, 40, 5], com: [0, 0, 0] }
    const origWant = sortFaces(born, undefined, [])
    // Distinct neighbor car sharing the same #1552 mega face slab so repeated blows on `car` prove zero cross-slice corruption.
    const neighborFaces = faces.slice(0, 64 * 2)
    neighborFaces[1] = 8 | (10 << 16)
    const neighborBorn = { faces: neighborFaces, low: [0, 0, 0], size: [160, 40, 5], com: [0, 0, 0] }
    const neighborWant = sortFaces(neighborBorn, undefined, [])
    const neighborHash = createHash('sha256').update(neighborWant.sorted).digest('hex')
    const car = ps.add(born, true)
    const neighbor = ps.add(neighborBorn, true)
    neighbor.pos = [0, 0, 30]
    const to = { size: [640, 360], format: 'rgba16float' }, cam = { eye: [0, 5, 0], forward: [1, 0, 0], right: [0, 0, 1], up: [0, 1, 0], tanHalf: 0.7 }
    const frame = (main = true) => {
      const before = writes.length
      ps.prepare(to, cam, [0, 1, 0], true, undefined, undefined, undefined, main)
      let boundBuf = null
      const draws = []
      ps.record({
        setPipeline() {}, setBindGroup() {},
        setVertexBuffer(_slot, b) { boundBuf = b },
        draw(_verts, count, _firstVert, first = 0) {
          const words = assertDrawnFaceRangeComplete(boundBuf, first, count, 'car draw')
          draws.push({ buf: boundBuf, first, count, words: words.slice() })
        },
      })
      assert.equal(draws.length, 2, 'both the struck car and its shared-slab neighbor draw cleanly')
      const [drawn, neighborDraw] = draws
      assert.equal(neighborDraw.buf.label, 'piece mega face slab', 'neighbor stays inside shared mega face slab')
      assert.equal(createHash('sha256').update(neighborDraw.words).digest('hex'), neighborHash, 'neighbor slice in shared slab stays byte-identical through repeated blows')
      return { bytes: writes.slice(before).reduce((total, n) => total + n, 0), drawn }
    }
    const original = frame().drawn
    assert.equal(original.buf.label, 'piece mega face slab', 'intact car starts inside #1552 shared mega face slab')
    assert.deepEqual(original.words, origWant.sorted, 'intact shared-slab draw matches whole sort word for word')
    const other = ps.add({ ...born, faces: faces.slice(0, 16) })
    other.cell = 0
    // Keep a long refit in flight while the car's crash mesh also needs the queue.
    const refitFaces = new Uint32Array(90_000 * 2)
    ps.refit(other, refitFaces, undefined, sortFaces({ faces: refitFaces }, undefined, []))
    const tracker = new VehicleDeformation(), body = { pos: [0, 0, 0], rot: [0, 0, 0, 1], cell: 1, born: { com: [0, 0, 0], size: [160, 40, 40] }, front: 0 }
    const blow = (i) => tracker.recordImpact(1, body, [60 + i * 2, 20, 0], [0, 0, 1], 60, 2000)
    const validSorts = new Set([createHash('sha256').update(origWant.sorted).digest('hex')])
    const totals = []
    const publications = []
    let last = original
    let visiblyDented = false
    for (let i = 0; i < 28; i++) {
      if (i < 12) car.deform = blow(i)
      const { bytes, drawn } = frame()
      // Snapshot the exact complete sort for the crash grid active on this frame (pieceCrashFor updates every FIELD_EVERY frames).
      if (car.deform) validSorts.add(createHash('sha256').update(sortFaces(born, car.deform, []).sorted).digest('hex'))
      const drawnHash = createHash('sha256').update(drawn.words).digest('hex')
      assert.ok(validSorts.has(drawnHash), `frame ${i}: drawn mesh is an exact complete sort (never half-written or shape-corrupted)`)
      totals.push(bytes)
      const switched = drawn.buf !== last.buf || drawn.first !== last.first || drawn.count !== last.count
      if (switched) publications.push(i)
      if (visiblyDented) assert.ok(drawn.buf !== original.buf || drawn.first !== original.first, 'keep drawing the last bent mesh through another blow')
      visiblyDented ||= switched
      assert.equal(frame(false).bytes, 0, 'secondary views never pump buffered uploads')
      last = drawn
    }
    assert.ok(Math.max(...totals) <= FACE_BYTES_A_FRAME, `worst crash upload frame ${Math.max(...totals)} B`)
    assert.equal(publications[0] > 0, true, 'the blow frame keeps the original mesh')
    assert.equal(other.count, 90_000, 'the simultaneous refit also finishes')
    assert.ok(publications.length > 1, 'a second mesh is published as the remaining blows are processed')
    assert.ok(publications.slice(1).every((f, i) => f - publications[i] >= FIELD_EVERY), 'successive rebuilds are spaced out')
    const want = sortFaces(born, car.deform, [])
    assert.equal(ps.faces - other.count - neighborWant.count, want.count, 'the final mesh reflects every blow')
    assert.deepEqual(last.words, want.sorted, 'the staged mesh matches a whole sort word for word')
  } finally {
    Object.assign(globalThis, prev)
  }
})

test('a hero piece\'s voxel faces are sorted a slice a frame, the same words in the end, and a second car of its model shares them', async () => {
  const prev = { GPUShaderStage: globalThis.GPUShaderStage, GPUBufferUsage: globalThis.GPUBufferUsage, GPUTextureUsage: globalThis.GPUTextureUsage }
  globalThis.GPUShaderStage = { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 }
  globalThis.GPUBufferUsage = { MAP_READ: 1, MAP_WRITE: 2, COPY_SRC: 4, COPY_DST: 8, INDEX: 16, VERTEX: 32, UNIFORM: 64, STORAGE: 128, INDIRECT: 256, QUERY_RESOLVE: 512 }
  globalThis.GPUTextureUsage = { COPY_SRC: 1, COPY_DST: 2, TEXTURE_BINDING: 4, STORAGE_BINDING: 8, RENDER_ATTACHMENT: 16 }
  try {
    const written = []
    const device = {
      limits: { minUniformBufferOffsetAlignment: 256 },
      createShaderModule: () => ({ getCompilationInfo: async () => ({ messages: [] }) }),
      createBindGroupLayout: () => ({}), createPipelineLayout: () => ({}), createSampler: () => ({}), createBindGroup: () => ({}),
      createTexture: () => ({ createView: () => ({}), destroy() {} }),
      createBuffer: (desc) => ({ label: desc.label, size: desc.size, bytes: new Uint8Array(desc.size), written: new Uint8Array(desc.size), destroy() {} }),
      createRenderPipeline: () => ({}), createRenderPipelineAsync: async () => ({}),
      queue: {
        writeBuffer(buf, offset, data, from, words) {
          if (FACE_BUFFER_LABELS.has(buf.label)) written.push({ buf, bytes: copyFaceBytes(buf, offset, data, from, words) })
        },
        writeTexture() {}, onSubmittedWorkDone: () => Promise.resolve(),
      },
    }
    const march = { looks: {}, globals: {}, sun: { all: {} }, localLights: { buffer: {} }, tubeLights: { buffer: {} }, knobs: { buffer: {} }, panes: () => ({}) }
    const ps = await createPieces(device, 'rgba16float', march)
    // The coupe at 2.5 cm, worn as a hero: its coverer asks `mechanical` once a cell, which counts the cells asked.
    const car = sculptCoupeScript({ ...GT_COUPE, per: 4 }), kinds = car.cells, size = car.size
    let asked = 0
    const original = { kinds, size, exteriorAir: outsideAir(kinds, size), cabinSill: 20, mechanical: () => { asked++; return false } }
    const heroOf = () => ({ skin: {}, front: 0, planes: [], original })
    const born = { faces: fineFaces(kinds, size), low: [0, 0, 0], size, com: [0, 0, 0] }
    const want = sortFaces(born, undefined, [], undefined, createHeroFaceCoverer({ born, hero: heroOf() }))
    const total = asked
    asked = 0
    const to = { size: [640, 360], format: 'rgba16float' }, cam = { eye: [0, 5, 0], forward: [1, 0, 0], right: [0, 0, 1], up: [0, 1, 0], tanHalf: 0.7 }
    let worstBytes = 0
    const frame = () => {
      asked = 0
      const before = written.length
      ps.prepare(to, cam, [0, 1, 0])
      const bytes = written.slice(before).reduce((total, w) => total + w.bytes, 0)
      worstBytes = Math.max(worstBytes, bytes)
      return asked
    }
    const piece = ps.add(born)
    piece.hero = heroOf()
    const perFrame = []
    for (let i = 0; i < 60 && ps.faces === 0; i++) perFrame.push(frame())
    assert.equal(ps.faces, want.count, `the piece draws its sorted faces in the end (${ps.faces} of ${want.count})`)
    assert.ok(Math.max(...perFrame) <= COVERED_A_FRAME, `no frame asks the coverer of more than ${COVERED_A_FRAME} cells (asked ${perFrame.join(', ')} of ${total})`)
    assert.ok(worstBytes <= FACE_BYTES_A_FRAME, `worst hero upload frame ${worstBytes} B`)
    const got = new Uint32Array(written.at(-1).buf.bytes.buffer, 0, want.count * 6)
    assert.deepEqual([...got], [...want.sorted], 'word for word what one sort makes')
    // A second car of the model, worn the same way: it takes the first's faces, sorting nothing.
    const twin = ps.add({ ...born })
    twin.hero = heroOf()
    const writes = written.length
    const twinAsked = frame() + frame()
    assert.equal(twinAsked, 0, 'the second car asks the coverer nothing')
    assert.equal(written.length, writes, 'and writes no voxel faces of its own')
    assert.equal(ps.faces, 2 * want.count, 'both draw them')
    // Three pieces of other faces wait their turn, one sort at a time: the last draws once all their slices are done,
    // a frame for each sort and upload slice, plus one to begin each.
    const units = (f) => { let n = 0; for (let i = 0; i < f.length / 2; i++) n += 1 + ((f[i * 2 + 1] & 255) || 1); return n }
    const queued = [0, 1, 2].map(() => { const p = ps.add({ ...born, faces: born.faces.slice() }); p.hero = heroOf(); return p })
    const bound = queued.reduce((sum, p) => sum + Math.ceil(units(p.born.faces) / (COVERED_A_FRAME - 1000)) + Math.ceil(want.sorted.byteLength / FACE_BYTES_A_FRAME) + 1, 0)
    let frames = 0
    while (frames < 200 && ps.faces < 5 * want.count) { frame(); frames++ }
    assert.equal(ps.faces, 5 * want.count, 'all five draw their faces in the end')
    assert.ok(frames <= bound, `three queued pieces all draw within ${bound} frames (took ${frames})`)
    console.log(`  three queued hero pieces of ${units(born.faces)} units each: all drawn in ${frames} frames`)
  } finally {
    Object.assign(globalThis, prev)
  }
})

// What main made of three blows' scorch (frames 1, 2 and 5) on a car's volume, cold and with its engine burning a slab
// a frame (main at 285cf648, `HeroHeat.deposit` on the blow then `burn` each frame, as living.ts and puffs.ts called
// them), so no code of this change makes what it is held to.
const SCORCH = { cold: '94f930af1b679315', burning: '2a4b864e2c299692' }
test('a blow\'s scorch is laid a third of its rows a frame, whole on the third, and chars every cell as main did, burning or not', () => {
  const size = [96, 40, 220], fire = [48, 24, 176], sigma = 220 * 0.18
  const blows = { 1: [[30, 20, 40], 12, 0.3], 2: [[60, 12, 190], 12, 0.4], 5: [[50, 30, 100], 12, 0.25] }
  const hash = (b) => createHash('sha256').update(b).digest('hex').slice(0, 16)
  for (const burning of [false, true]) {
    const heat = new HeroHeat(size)
    for (let f = 0; f < 30; f++) {
      const blow = blows[f]
      if (blow) heat.owe(blow[0], blow[1], 0.06, blow[2])
      settleHeroHeat()
      if (burning) heat.burn(fire, sigma, 1 / 60, 0.9)
    }
    assert.equal(hash(heat.values), SCORCH[burning ? 'burning' : 'cold'], `${burning ? 'burning' : 'cold'}: the char main's whole deposits leave`)
  }
  // One blow: its frame lays at most a third of the rows it reaches, the third frame leaves what a whole deposit does.
  const owed = new HeroHeat(size), whole = new HeroHeat(size)
  whole.deposit([30, 20, 40], 12, 0.06, 0.3)
  owed.owe([30, 20, 40], 12, 0.06, 0.3)
  assert.ok(owed.revision > 0, 'a field owed a blow counts as changed from the blow (a repair forks it again)')
  const rows = []
  for (let f = 0; f < 3; f++) { owed.takeDirty(); settleHeroHeat(); const d = owed.takeDirty(); rows.push(d ? d.size[1] : 0) }
  const reach = Math.min(size[1], Math.ceil(20 + 12 * 3.5)) - Math.max(0, Math.floor(20 - 12 * 3.5))
  assert.ok(Math.max(...rows) <= Math.ceil(reach / 3), `no frame lays more than a third of the ${reach} rows it reaches (laid ${rows.join(', ')})`)
  assert.equal(Buffer.compare(Buffer.from(owed.values), Buffer.from(whole.values)), 0, 'whole on the third frame drawn after the blow')
})
