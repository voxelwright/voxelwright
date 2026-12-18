// Advertising placements without a browser (#1867): what a list may ask of the page, what its frames lay, what a build
// publishes of it, and that a city without placements gets main's screen pipeline.
//
//   node --test test/placements-data.test.mjs
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import * as P from '../page/placements.ts'
import * as out from '../sf/build-output.mjs'
import { readSnapshotEdit } from '../page/edits.ts'
import { signs } from '../page/signs.ts'

/** A stand-in GPU that keeps what the screens make of it: shaders, pipeline labels and uniform writes. */
function standIn() {
  const seen = { shaders: {}, pipelines: [], buffers: [], writes: [] }
  const device = {
    createShaderModule: ({ label, code }) => { seen.shaders[label] = code; return { getCompilationInfo: async () => ({ messages: [] }) } },
    createBindGroupLayout: () => ({}), createPipelineLayout: () => ({}),
    createRenderPipelineAsync: async ({ label }) => { seen.pipelines.push(label); return { label, getBindGroupLayout: () => ({}) } },
    createSampler: () => ({}), createTexture: () => ({ createView: () => ({}), destroy() {} }),
    createBuffer: ({ size, label }) => { if (!label) seen.buffers.push(size); return { destroy() {} } },
    createBindGroup: () => ({}), createCommandEncoder: () => ({ beginRenderPass: () => ({ end() {} }), finish: () => ({}) }),
    queue: { submit() {}, writeBuffer: (_, __, data) => seen.writes.push(Buffer.from(data.slice(0)).toString('hex')), copyExternalImageToTexture() {} },
  }
  return { device, seen }
}
Object.assign(globalThis, {
  GPUShaderStage: { VERTEX: 1, FRAGMENT: 2 },
  GPUTextureUsage: { TEXTURE_BINDING: 4, COPY_DST: 2, RENDER_ATTACHMENT: 16 },
  GPUBufferUsage: { UNIFORM: 64, VERTEX: 32, COPY_DST: 8 },
  OffscreenCanvas: class { getContext() { return new Proxy({}, { get: (t, k) => t[k] ?? (() => ({ addColorStop() {}, width: 0 })), set: (t, k, v) => { t[k] = v; return true } }) } },
})

const AD = {
  id: 'ad-1', kind: 'wall', mount: 'facade', host: 'way/1', face: { centre: [50960, 48, 70820], turn: 85, tilt: 0, size: [2, 1] },
  frame: { border: 0.1, deep: 0.2, posts: [] }, light: 'none', source: 'seen', evidence: [], error_cm: 2, state: 'standing',
}
const ad = (over, face = {}, frame = {}) => ({ ...AD, ...over, face: { ...AD.face, ...face }, frame: { ...AD.frame, ...frame } })
const file = (...placements) => ({ version: 1, placements })

/** The cells a list of edits leaves, each written over what came before it. */
function laid(edits) {
  const cells = new Map()
  for (const { words } of edits) {
    for (let i = 2; i < words.length; i += 5) for (let x = words[i]; x < words[i + 1]; x++) cells.set(`${x},${words[i + 2]},${words[i + 3]}`, words[i + 4])
  }
  return cells
}
const row = (cells, from, to) => Array.from({ length: to - from }, (_, i) => cells.get(`${from + i},0,0`))

// ── A city without placements pays nothing for them ──

test('screens without placements: main’s shader, uniform size and uniform bytes', async (t) => {
  let main
  try { main = execFileSync('git', ['show', 'origin/main:engine/page/screens.ts'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }) } catch { t.skip('no origin/main here'); return }
  const dir = mkdtempSync(join(tmpdir(), 'vw-screens-'))
  try {
    const page = new URL('../page/', import.meta.url)
    writeFileSync(join(dir, 'screens.ts'), main.replace(/from '(\.{1,2}\/[^']+)'/g, (_, rel) => `from '${new URL(rel, page).href}'`))
    const run = async (module) => {
      const { device, seen } = standIn()
      const all = await module.screens(device, 'bgra8unorm', { paint: async () => null })
      const s = all.add({ pixels: [64, 32], style: { ground: '#000', ink: '#fff', glows: false, least: 0.2 } })
      s.at = [0, 0, -50]; s.push = 3
      const pass = { setPipeline() {}, setBindGroup() {}, draw() {} }
      all.record(pass, { size: [640, 360] }, { eye: [0, 0, 0], right: [1, 0, 0], up: [0, 1, 0], forward: [0, 0, -1], tanHalf: 0.6 }, 1, 0.7, 0.1)
      return { shader: seen.shaders.screens, buffers: seen.buffers, uniforms: seen.writes.at(-1), pipelines: seen.pipelines.sort() }
    }
    const theirs = await run(await import(pathToFileURL(join(dir, 'screens.ts')).href)), ours = await run(await import('../page/screens.ts'))
    assert.ok(theirs.shader && theirs.buffers.length === 1 && theirs.uniforms)
    assert.equal(ours.shader, theirs.shader)
    assert.deepEqual(ours.buffers, theirs.buffers)
    assert.equal(ours.uniforms, theirs.uniforms)
    assert.deepEqual(ours.pipelines, theirs.pipelines)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ── Batches stay where their placements are ──

test('two posters 5 km apart make edits a page can take', () => {
  const shapes = [ad({}), ad({ id: 'ad-2' }, { centre: [55960, 48, 70820] })].map((p) => P.shapePlacement(p))
  const edits = P.chunkPlacementRuns(shapes.map((s) => s.runs))
  for (const e of edits) {
    assert.ok(e.box[3] - e.box[0] <= 1024 && e.box[5] - e.box[2] <= 1024, `an edit spans ${e.box[3] - e.box[0]} by ${e.box[5] - e.box[2]} cells`)
    readSnapshotEdit([...e.box, ...e.words])
  }
  const each = shapes.map(({ runs }) => laid([{ words: Int32Array.of(1, runs.length / 5, ...runs) }]).size)
  assert.equal(laid(edits).size, each[0] + each[1])
})

test('a wide face stays in a handful of edits', () => {
  const shape = P.shapePlacement(ad({}, { turn: 0, size: [60, 4] }, { border: 3 }))
  assert.ok(P.chunkPlacementRuns([shape.runs]).length <= 4)
})

// ── A file is data: a bad one is refused before any loop ──

test('far coordinates, far posts and endless raster work are refused by name', () => {
  const bad = [
    ad({ id: 'far-centre' }, { centre: [1e16, 48, 70820] }),
    ad({ id: 'high-centre' }, { centre: [50960, 1e9, 70820] }),
    ad({ id: 'wild-turn' }, { turn: 1e308 }),
    ad({ id: 'far-post' }, {}, { posts: [[58960, 40, 48, 70820]] }),
    ad({ id: 'tall-post' }, {}, { posts: [[50960, -4000, 48, 70820]] }),
    ad({ id: 'many-posts' }, {}, { posts: Array(2000).fill([50960, 44, 48, 70820]) }),
    ad({ id: 'solid-block' }, { turn: 45, size: [60, 60] }, { border: 3, deep: 5 }),
  ]
  const said = P.wrongPlacements(file(...bad))
  for (const p of bad) assert.ok(said.some((s) => s.includes(p.id)), `${p.id} is not refused`)
  assert.equal(P.parsePlacements(file(...bad)).valid.length, 0)
})

test('a file that asks for too much between its records is refused from where it does', () => {
  const big = Array.from({ length: 40 }, (_, i) => ad({ id: `big-${i}` }, { turn: 0, size: [60, 30] }, { deep: 1 }))
  const { valid, refused } = P.parsePlacements(file(...big))
  assert.ok(valid.length > 0 && valid.length < 40 && refused.length === 40 - valid.length)
  assert.match(refused[0], /cells/)
})

test('a large billboard on its posts is still taken', () => {
  const p = ad({ id: 'large', kind: 'billboard', mount: 'freestanding' }, { turn: 45, size: [30, 10] }, { border: 0.4, deep: 0.8, posts: [[50950, 30, 43, 70810], [50970, 30, 43, 70830]] })
  assert.deepEqual(P.wrongPlacements(file(p)), [])
  assert.ok(P.shapePlacement(p).cellCount > 10_000)
})

test('a record the list may hold can still be shaped at the city’s heights, 1 m under the survey’s', () => {
  for (const y of [-500, 3000]) {
    const p = ad({}, { centre: [50960, y, 70820] })
    assert.deepEqual(P.wrongPlacements(file(p)), [])
    assert.ok(P.shapePlacement(P.onCityDatum(p)).cellCount > 0)
  }
})

// ── Where writes overlap, the later one wins ──

test('one cell written twice does not recolour its neighbour', () => {
  // Past four million cells of box the runs are sorted, not gridded.
  const runs = P.asRowsFlat(Int32Array.of(0, 1, 1), Int32Array.of(0, 0, 0), Int32Array.of(0, 0, 0), Uint16Array.of(7, 7, 9), 3, [0, 0, 0, 5_000_000, 1, 1])
  assert.deepEqual(row(laid([{ words: Int32Array.of(1, runs.length / 5, ...runs) }]), 0, 2), [7, 9])
})

test('a later placement wins where it overlaps, wherever its run starts', () => {
  const edits = P.chunkPlacementRuns([Int32Array.of(5, 10, 0, 0, 7), Int32Array.of(0, 8, 0, 0, 9)])
  assert.deepEqual(row(laid(edits), 0, 10), [9, 9, 9, 9, 9, 9, 9, 9, 7, 7])
  const inside = P.chunkPlacementRuns([Int32Array.of(0, 10, 0, 0, 7), Int32Array.of(3, 5, 0, 0, 9)])
  assert.deepEqual(row(laid(inside), 0, 10), [7, 7, 7, 9, 9, 7, 7, 7, 7, 7])
  for (const e of [...edits, ...inside]) for (let i = 7; i < e.words.length; i += 5) assert.ok(e.words[i] >= e.words[i - 4], 'runs on one line do not overlap')
})

// ── No placement takes a shipped sign's place ──

test('a placement may not take the id of one of the realm’s signs', async () => {
  const shipped = JSON.parse(readFileSync(new URL('../sf/boards.json', import.meta.url), 'utf8'))
  // The planes without an id of their own are numbered as boards.ts numbers them.
  assert.ok(readFileSync(new URL('../page/boards.ts', import.meta.url), 'utf8').includes('raw.id ?? `banner-${i + 2}`'))
  assert.deepEqual(P.shippedSignIds({ ...shipped, banners: [{}, { id: 'own' }] }).slice(0, 3), ['banner', 'banner-2', 'own'])
  const taken = ['banner-2', shipped.boards[0].id]
  const list = file(...taken.map((id) => ad({ id })))
  const said = P.wrongPlacements(list, P.shippedSignIds(shipped))
  for (const id of taken) assert.ok(said.some((s) => s.includes(id)), `${id} passes the build`)

  // At mount, whether the realm's own signs came first or come after.
  const own = signs.add({ id: 'banner-3', kind: 'banner', name: 'A plane', accepts: ['text'], own: { text: 'own' }, show() {} })
  const warn = console.warn
  console.warn = () => {}
  const { device } = standIn()
  const hung = await P.mountPlacements({
    file: file(ad({ id: 'banner-2' }), ad({ id: 'banner-3' }), ad({ id: 'ad-ok' })), shipped, device, format: 'bgra8unorm', passes: { add() {} },
    lay() {}, done: () => 0, kind: () => 1, view: () => ({}), canvas: {}, day: () => 1, dull: () => 0, reach: () => 0, cell: () => 1,
  })
  console.warn = warn
  try {
    assert.deepEqual(signs.list().map((s) => `${s.id}:${s.kind}`).sort(), ['ad-ok:wall', 'banner-3:banner'])
    assert.equal(hung.refused.length, 2)
  } finally {
    hung.destroy()
    own()
  }
})

// ── A build publishes what the page reads, and no more ──

test('the published list leaves out the evidence and every field the page does not read', () => {
  const source = file(
    { ...ad({ name: 'A board', note: 'private' }, { note: 'private' }, { note: 'private' }), evidence: [{ image: 'pic-77', taken: 1, corners: [[0, 0], [1, 0], [1, 1], [0, 1]] }] },
    ad({ id: 'guess', source: 'guessed', error_cm: null }),
  )
  const published = JSON.stringify(out.runtimePlacements(source))
  assert.ok(!published.includes('pic-77') && !published.includes('private') && !published.includes('taken'), published)
  const back = P.parsePlacements(JSON.parse(published))
  assert.deepEqual(back.refused, [])
  const plain = (p) => { const { note, evidence, ...rest } = p, { note: a, ...face } = p.face, { note: b, ...frame } = p.frame; return { ...rest, face, frame, evidence: [] } }
  assert.deepEqual(back.valid, source.placements.map(plain))
  assert.match(readFileSync(new URL('../sf/build.mjs', import.meta.url), 'utf8'), /put\('sf\/placements\.json', JSON\.stringify\(runtimePlacements\(placementsRaw\)\)\)/)
})

// ── The face's corners, by looking at the frame of the world: x east, y up, z south ──

test('corners of faces square to the world', () => {
  const at = (turn, tilt = 0) => P.placementCornersMetres({ centre: [100, 10, 200], turn, tilt, size: [4, 2] }).map((c) => c.map((v) => Math.round(v * 1e4) / 1e4 + 0))
  // Bottom left, bottom right, top right, top left, as one who looks at the face sees them.
  assert.deepEqual(at(0), [[102, 9, 200], [98, 9, 200], [98, 11, 200], [102, 11, 200]]) // looks north, its left is east
  assert.deepEqual(at(90), [[100, 9, 202], [100, 9, 198], [100, 11, 198], [100, 11, 202]]) // looks east, its left is south
  assert.deepEqual(at(180), [[98, 9, 200], [102, 9, 200], [102, 11, 200], [98, 11, 200]])
  // Tilted to the sky, its top leans away from the viewer: south of a face that looks north.
  assert.deepEqual(at(0, 30), [[102, 9.134, 199.5], [98, 9.134, 199.5], [98, 10.866, 200.5], [102, 10.866, 200.5]])
})
