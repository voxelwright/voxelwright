// Layer 1 CPU & Naga verification for engine/page/street-tree-view.ts (#2647, Slice A4).
// Strictly zero imports from games/ or kits/.
//
//   node --test engine/test/street-tree-view.mjs
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  buildStreetTreeTemplates,
  createStreetTreeView,
  STREET_TREE_FINISH,
  STREET_TREE_UNIFORM_BYTES,
  streetTreeWgsl,
  TREE_VIEW_BUDGETS,
  warmStreetTreePipelines,
} from '../page/street-tree-view.ts'
import { VERTEX_WORDS } from '../page/street-tree-mesh.ts'
import { FallenTrees, FELL_TREE, MAX_DOWN } from '../page/fallen-trees.ts'
import { INSTANCE_WORDS, POSE_FLOATS, StreetTrees, TREE_STRIDE } from '../page/street-trees.ts'
import {
  getPipelineRegistrySnapshot,
  initPipelineRegistry,
  markLoaderDismissed,
} from '../page/pipeline-registry.ts'

globalThis.GPUShaderStage ??= { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 }
globalThis.GPUBufferUsage ??= {
  MAP_READ: 1, MAP_WRITE: 2, COPY_SRC: 4, COPY_DST: 8,
  INDEX: 16, VERTEX: 32, UNIFORM: 64, STORAGE: 128, INDIRECT: 256, QUERY_RESOLVE: 512,
}
globalThis.GPUTextureUsage ??= {
  COPY_SRC: 1, COPY_DST: 2, TEXTURE_BINDING: 4, STORAGE_BINDING: 8, RENDER_ATTACHMENT: 16,
}

function findNaga() {
  const candidates = [process.env.NAGA, join(homedir(), '.cargo/bin/naga')].filter(Boolean)
  for (const p of candidates) {
    if (existsSync(p)) return p
  }
  const probe = spawnSync('naga', ['--version'], { encoding: 'utf8' })
  return probe.status === 0 ? 'naga' : null
}

/** Extracts the body of a named WGSL function and counts its `return` statements. */
function countReturnsInWgslFn(wgsl, fnName) {
  const re = new RegExp(`\\bfn\\s+${fnName}\\s*\\(`)
  const m = re.exec(wgsl)
  assert.ok(m, `missing WGSL function ${fnName}`)
  const braceStart = wgsl.indexOf('{', m.index)
  assert.ok(braceStart > m.index, `missing body for ${fnName}`)
  let depth = 0
  let end = -1
  for (let i = braceStart; i < wgsl.length; i++) {
    const ch = wgsl[i]
    if (ch === '{') depth++
    else if (ch === '}') {
      depth--
      if (depth === 0) { end = i; break }
    }
  }
  assert.ok(end > braceStart, `unterminated body for ${fnName}`)
  const body = wgsl.slice(braceStart, end + 1)
  return (body.match(/\breturn\b/g) ?? []).length
}

function createStubDevice() {
  const buffers = []
  const writes = []
  const compiled = []
  let failInstWrite = false

  const device = {
    features: new Set(),
    limits: { maxTextureDimension2D: 8192 },
    buffers,
    writes,
    compiled,
    setFailInstWrite(flag) { failInstWrite = flag },
    createShaderModule(desc) {
      return { label: desc?.label ?? '', async getCompilationInfo() { return { messages: [] } } }
    },
    createBindGroupLayout(desc) { return { label: desc?.label ?? '' } },
    createPipelineLayout(desc) { return { label: desc?.label ?? '' } },
    createBindGroup(desc) { return { label: desc?.label ?? '', entries: desc?.entries ?? [] } },
    createSampler(desc) { return { label: desc?.label ?? '' } },
    createBuffer(desc) {
      const buf = {
        label: desc?.label ?? '',
        size: desc?.size ?? 0,
        usage: desc?.usage ?? 0,
        destroyed: false,
        destroy() { this.destroyed = true },
      }
      buffers.push(buf)
      return buf
    },
    createTexture(desc) {
      return { label: desc?.label ?? '', createView: () => ({ label: desc?.label ?? '' }), destroy() {} }
    },
    async createRenderPipelineAsync(desc) {
      compiled.push({ label: desc?.label ?? '' })
      return { label: desc?.label ?? '', getBindGroupLayout: () => ({}) }
    },
    queue: {
      writeBuffer(buffer, offset, data, dataOffset, size) {
        if (failInstWrite && buffer.label === 'street-trees-inst') {
          throw new Error('simulated GPU instance upload failure')
        }
        writes.push({
          label: buffer.label,
          offset,
          byteLength: typeof size === 'number'
            ? size * (data?.BYTES_PER_ELEMENT ?? 1)
            : (data?.byteLength ?? 0),
        })
      },
      writeTexture() {},
      submit() {},
      async onSubmittedWorkDone() {},
    },
  }
  initPipelineRegistry(device)
  return device
}

function createStubWorld() {
  return {
    globals: { label: 'globals' },
    shadeExtra: { label: 'shadeExtra' },
    skySh: { label: 'skySh' },
    aerialView: { label: 'aerialView' },
    sun: { all: { label: 'sun-all' } },
    localLights: { buffer: { label: 'localLights' } },
    fineScale: 1,
    setTreeVeil: () => true,
  }
}

function createStubView(eyeX = 250, eyeY = 120, eyeZ = 250) {
  return {
    eye: [eyeX, eyeY, eyeZ],
    forward: [0, 0, -1],
    right: [1, 0, 0],
    up: [0, 1, 0],
    tanHalf: Math.tan((70 * Math.PI) / 360),
  }
}

function createStubTarget() {
  return {
    color: { label: 'color' },
    depth: { label: 'depth' },
    size: [1280, 720],
    format: 'rg11b10ufloat',
  }
}

class RecordingPass {
  constructor() {
    this.pipelines = []
    this.draws = []
    this.vertexBuffers = new Map()
    this.bindGroups = new Map()
  }
  setPipeline(pipe) { this.pipelines.push(pipe) }
  setBindGroup(slot, group) { this.bindGroups.set(slot, group) }
  setVertexBuffer(slot, buf) { this.vertexBuffers.set(slot, buf) }
  draw(vertexCount, instanceCount = 1, firstVertex = 0, firstInstance = 0) {
    this.draws.push({ vertexCount, instanceCount, firstVertex, firstInstance })
  }
  end() {}
}

function makeRecord(id, x, z, part, form, partIndex = 0) {
  return [
    id,
    part | (form << 8) | (partIndex << 16),
    Math.round(x * 32),
    100 * 32,
    Math.round(z * 32),
    part === 1 ? 2 * 32 : 36 * 32,
    part === 1 ? 45 * 32 : 28 * 32,
    part === 1 ? (form >= 5 ? 3 * 32 : 0) : 36 * 32,
    8192,
    (id * 2654435761) >>> 0,
    (13 | (81 << 8)) | ((10 | (45 << 8)) << 16),
    (140 << 16) | 95,
  ]
}

function populateAllFamiliesAcrossLods(tier, fallen) {
  const trees = new StreetTrees(tier, fallen)
  trees.update(250, 250)
  const distances = tier === 'desktop' ? [120, 950, 1850] : [120, 720]
  // All 9 family slots: broadleaf(0), plane(1), ficus(2), gum(3), cypress(4), fan(5), feather(6), stem(0), palmStem(5)
  const specs = [
    [2, 0], [2, 1], [2, 2], [2, 3], [2, 4],
    [3, 5], [3, 6],
    [1, 0], [1, 5],
  ]
  const byTile = new Map()
  let nextId = 1
  for (const dist of distances) {
    for (let i = 0; i < specs.length; i++) {
      const [part, form] = specs[i]
      const x = 250 + dist
      const z = 250 + (i - 4) * 12
      const tx = Math.floor(x / 500) * 500
      const tz = Math.floor(z / 500) * 500
      const key = `${tx}_${tz}`
      let list = byTile.get(key)
      if (!list) { list = []; byTile.set(key, list) }
      list.push(makeRecord(nextId++, x, z, part, form))
    }
  }
  let ask
  while ((ask = trees.nextRequest())) {
    const key = `${ask.x}_${ask.z}`
    const recs = byTile.get(key) ?? []
    const data = Int32Array.from(recs.flat())
    assert.equal(data.length % TREE_STRIDE, 0)
    trees.hear({ kind: 'trees', id: ask.id, words: data })
  }
  return trees
}

test('streetTreeWgsl validates cleanly with naga and keeps all custom helpers strictly single-exit', () => {
  const wgsl = streetTreeWgsl()
  assert.match(wgsl, /@vertex\s+fn\s+vs\b/)
  assert.match(wgsl, /@fragment\s+fn\s+fs\b/)
  assert.match(wgsl, /@fragment\s+fn\s+fs_vel\b/)
  assert.match(wgsl, /clumpMask\s*&\s*\(1u\s*<<\s*clumpId\)/)
  assert.match(wgsl, /shadeExtra\.windInfo/)
  assert.match(wgsl, /shadeExtra\.windState/)
  assert.match(wgsl, /surfaceSkySH\(n\)/)
  assert.match(wgsl, /sunlit\(receiver/)
  assert.match(wgsl, /surfaceAir\(/)
  assert.match(wgsl, /inFog\(/)
  assert.match(wgsl, /localIrradiance\(/)
  assert.match(wgsl, /leafNight\(/)

  for (const fn of [
    'treeHash',
    'treeBayer4x4',
    'treeDecodeBaseColor',
    'treeWindSway',
    'vs',
    'evalTreeColor',
    'evalTreeVelocity',
    'fs',
    'fs_vel',
  ]) {
    assert.equal(countReturnsInWgslFn(wgsl, fn), 1, `WGSL helper ${fn} must remain strictly single-exit`)
  }

  const naga = findNaga()
  assert.ok(naga, 'naga binary must be installed to validate street-tree WGSL')
  const res = spawnSync(naga, ['--stdin-file-path', 'street-trees.wgsl'], {
    input: wgsl,
    encoding: 'utf8',
  })
  assert.equal(res.status, 0, `naga validation failed:\n${res.stderr}\n${res.stdout}`)
})

test('static templates cover all 20 LOD buckets and desktop/phone buffer & draw budgets hold', async () => {
  const templates = buildStreetTreeTemplates()
  assert.equal(templates.ranges.length, 20)
  assert.equal(templates.words.length % VERTEX_WORDS, 0)
  for (const r of templates.ranges) {
    assert.ok(r.vertexCount > 0 && r.vertexCount % 3 === 0, 'each template bucket holds whole triangles')
  }

  for (const tier of ['desktop', 'phone']) {
    const device = createStubDevice()
    const view = await createStreetTreeView(device, 'rg11b10ufloat', { tier })
    const budget = TREE_VIEW_BUDGETS[tier]

    const allocatedBytes = device.buffers.reduce((sum, b) => sum + b.size, 0)
    assert.equal(view.stats.totalBufferBytes, allocatedBytes)
    assert.ok(
      view.stats.totalBufferBytes <= budget.maxBufferBytes,
      `${tier} buffer bytes ${view.stats.totalBufferBytes} exceeds cap ${budget.maxBufferBytes}`,
    )

    const snap = getPipelineRegistrySnapshot(device)
    assert.equal(snap.byPhase.first5m, 2)
    assert.equal(snap.byPhase.lazy, 0)

    const trees = populateAllFamiliesAcrossLods(tier)
    const world = createStubWorld()
    const target = createStubTarget()
    const cam = createStubView()

    const ready = view.prepare(target, cam, trees, world, 1.0, {
      prevView: cam,
      prevAspect: 1280 / 720,
      ndcJitter: [0, 0],
      writeVelocity: true,
    })
    assert.equal(ready, true)

    const pass = new RecordingPass()
    view.record(pass)
    assert.equal(pass.pipelines.length, 1)
    assert.equal(pass.pipelines[0].label, 'street-trees-vel')
    assert.equal(pass.draws.length, view.stats.draws)
    assert.ok(pass.draws.length > 0 && pass.draws.length <= budget.maxDraws,
      `${tier} draw count ${pass.draws.length} exceeds cap ${budget.maxDraws}`)

    const drawnInstances = pass.draws.reduce((sum, d) => sum + d.instanceCount, 0)
    assert.equal(drawnInstances, trees.count)

    // Color-only path selects non-velocity pipeline.
    view.prepare(target, cam, trees, world, 1.016, {
      prevView: cam,
      prevAspect: 1280 / 720,
      ndcJitter: [0, 0],
      writeVelocity: false,
    })
    const colorPass = new RecordingPass()
    view.record(colorPass)
    assert.equal(colorPass.pipelines[0].label, 'street-trees')

    view.destroy()
    assert.ok(device.buffers.every((b) => b.destroyed), `${tier}: destroy() releases every GPU buffer`)
  }
})

test('zero instance uploads when revision unchanged and markUploaded fires strictly after writeBuffer', async () => {
  const device = createStubDevice()
  const view = await createStreetTreeView(device, 'rg11b10ufloat', { tier: 'desktop' })
  const trees = populateAllFamiliesAcrossLods('desktop')
  const world = createStubWorld()
  const target = createStubTarget()
  const cam = createStubView()

  const order = []
  const origWrite = device.queue.writeBuffer
  device.queue.writeBuffer = (buffer, offset, data, dataOffset, size) => {
    origWrite(buffer, offset, data, dataOffset, size)
    if (buffer.label === 'street-trees-inst') order.push('writeBuffer')
  }
  const origMark = trees.markUploaded.bind(trees)
  trees.markUploaded = (rev) => {
    order.push(`markUploaded:${rev}`)
    origMark(rev)
  }

  // First prepare: writes instance buffer, THEN marks uploaded.
  assert.equal(trees.uploaded('0_0'), false)
  assert.equal(view.prepare(target, cam, trees, world, 0.5), true)
  assert.equal(view.stats.instanceUploads, 1)
  assert.equal(trees.uploaded('0_0'), true)
  assert.equal(order.length, 2)
  assert.equal(order[0], 'writeBuffer')
  assert.match(order[1], /^markUploaded:/)

  // Five more frames with unchanged revision: ZERO instance uploads, ZERO markUploaded calls.
  const instWritesBefore = device.writes.filter((w) => w.label === 'street-trees-inst').length
  for (let i = 1; i <= 5; i++) {
    assert.equal(view.prepare(target, cam, trees, world, 0.5 + i * 0.016), true)
  }
  const instWritesAfter = device.writes.filter((w) => w.label === 'street-trees-inst').length
  assert.equal(instWritesAfter, instWritesBefore, 'unchanged revision must perform zero instance uploads')
  assert.equal(view.stats.instanceUploads, 1)
  assert.equal(order.length, 2)

  // Mutating tree state bumps revision -> exactly 1 new instance upload + markUploaded after write.
  trees.hideTree(1)
  assert.equal(trees.uploaded('0_0'), false)
  assert.equal(view.prepare(target, cam, trees, world, 1.0), true)
  assert.equal(view.stats.instanceUploads, 2)
  assert.equal(trees.uploaded('0_0'), true)
  assert.equal(order[2], 'writeBuffer')
  assert.match(order[3], /^markUploaded:/)

  // If queue.writeBuffer throws, markUploaded MUST NOT be called.
  trees.restoreTree(1)
  assert.equal(trees.uploaded('0_0'), false)
  device.setFailInstWrite(true)
  assert.throws(() => view.prepare(target, cam, trees, world, 1.1), /simulated GPU instance upload failure/)
  assert.equal(trees.uploaded('0_0'), false, 'failed upload must never mark tile uploaded')
  assert.equal(order.length, 4)

  // Recovery after transient failure succeeds cleanly.
  device.setFailInstWrite(false)
  assert.equal(view.prepare(target, cam, trees, world, 1.2), true)
  assert.equal(trees.uploaded('0_0'), true)
  assert.equal(view.stats.instanceUploads, 3)

  view.destroy()
})

test('warmStreetTreePipelines + warmDraw prewarm both pipelines with zero late compiles or cold draws', async (t) => {
  const prevPass = globalThis.GPURenderPassEncoder
  const seenPipelines = []
  class WarmPass {
    setPipeline(p) { seenPipelines.push(p) }
    setBindGroup() {}
    setVertexBuffer() {}
    draw() {}
    end() {}
  }
  globalThis.GPURenderPassEncoder = WarmPass
  t.after(() => { globalThis.GPURenderPassEncoder = prevPass })

  const device = createStubDevice()
  await warmStreetTreePipelines(device, 'rg11b10ufloat')
  assert.equal(device.buffers.length, 0, 'pipeline-only warmup allocates zero GPU buffers')
  assert.equal(device.compiled.length, 2)

  const view = await createStreetTreeView(device, 'rg11b10ufloat', { tier: 'phone' })
  assert.equal(device.compiled.length, 2, 'view reuses memoized pipelines')

  const encoder = { beginRenderPass: () => new WarmPass() }
  const ctx = { colorView: {}, velocityView: {}, depthView: {} }
  assert.equal(view.warmDraw(encoder, ctx, createStubWorld()), true)
  assert.equal(view.stats.instanceUploads, 0, 'warmDraw does not mutate live instance upload state')
  assert.equal(view.stats.drawn, 0)
  assert.deepEqual(
    new Set(seenPipelines.map((p) => p.label)),
    new Set(['street-trees', 'street-trees-vel']),
  )

  markLoaderDismissed(device)
  // Recreating a view after loader dismiss compiles zero late pipelines.
  const view2 = await createStreetTreeView(device, 'rg11b10ufloat', { tier: 'phone' })
  assert.equal(device.compiled.length, 2)
  const postPass = new WarmPass()
  for (const p of seenPipelines.slice()) postPass.setPipeline(p)
  const snap = getPipelineRegistrySnapshot(device)
  assert.equal(snap.latePipelineCompiles, 0)
  assert.equal(snap.coldDrawCount, 0)

  // Clean destroy is idempotent and disables further prepare/record/warmDraw.
  view.destroy()
  view.destroy()
  assert.equal(view.prepare(createStubTarget(), createStubView(), new StreetTrees('phone'), createStubWorld(), 2.0), false)
  assert.equal(view.warmDraw(encoder, ctx, createStubWorld()), false)
  view2.destroy()
})

test('instance stride matches StreetTrees 48-byte layout', () => {
  assert.equal(INSTANCE_WORDS * 4, 48)
  assert.equal(VERTEX_WORDS * 4, 32)
})

test('a felled tree costs one upload as it falls and one uniform row a frame as it rolls, and no pipeline', async () => {
  const device = createStubDevice()
  const view = await createStreetTreeView(device, 'rg11b10ufloat', { tier: 'desktop' })
  const fallen = new FallenTrees()
  const trees = populateAllFamiliesAcrossLods('desktop', fallen)
  const world = createStubWorld(), target = createStubTarget(), cam = createStubView()
  const uniforms = []
  const { writeBuffer } = device.queue
  device.queue.writeBuffer = (buffer, offset, data, dataOffset, size) => {
    writeBuffer(buffer, offset, data, dataOffset, size)
    if (buffer.label === 'street-trees-u') uniforms.push(data.slice(dataOffset ?? 0, (dataOffset ?? 0) + (size ?? data.length)))
  }
  const frame = (seconds) => {
    assert.equal(view.prepare(target, cam, trees, world, seconds, { prevView: cam, prevAspect: 16 / 9, ndcJitter: [0, 0], writeVelocity: true }), true)
    return uniforms.at(-1)
  }
  assert.equal(frame(0).length, 40, 'nothing lies, nothing more is written')
  const { draws, vertices, drawn } = view.stats
  const compiled = device.compiled.length, buffers = device.buffers.length

  // Tree 1 is a broadleaf lobe 120 cells off. It falls, and its body rolls away past the first change of LOD.
  const piece = { born: { low: [350, 80, 200], com: [20, 20, 20] }, pos: [370, 100, 220], rot: [0, 0, 0, 1] }
  fallen.felled({ id: 5, what: 1, at: [370, 100, 202], toward: [4, 0], how: FELL_TREE | 4 }, piece)
  let u = frame(0.1)
  assert.equal(view.stats.instanceUploads, 2)
  assert.deepEqual([view.stats.drawn, view.stats.draws, view.stats.vertices], [drawn, draws, vertices], 'the same instance, elsewhere')
  assert.deepEqual([...u.slice(40)], [120, -20, -30, 0, 0, 0, 0, 1, 120, -20, -30, 0, 0, 0, 0, 1])
  for (let i = 1; i <= 20; i++) {
    piece.pos = [370 + 50 * i, 100, 220]
    piece.rot = [0, 0, Math.fround(Math.sin(i / 40)), Math.fround(Math.cos(i / 40))]
    u = frame(0.1 + i / 60)
  }
  assert.equal(u.length, 40 + POSE_FLOATS)
  assert.deepEqual([u[40], u[48], u[46], u[54]], [1120, 1070, ...[20, 19].map(i => Math.fround(Math.sin(i / 40)))], 'where it is, and where it was')
  assert.equal(view.stats.instanceUploads, 2)
  assert.deepEqual([device.compiled.length, device.buffers.length], [compiled, buffers])
  // As the eye moves on and the trees are packed again, how near it is counts, not its place in its own axes.
  trees.update(300, 250)
  frame(1)
  assert.ok(view.stats.vertices < vertices, 'a tree that has rolled 100 m off is drawn as one there')
  fallen.gone(5)
  assert.equal(frame(1.1).length, 40)
  assert.equal(view.stats.drawn, drawn - 1)
  const { own } = STREET_TREE_UNIFORM_BYTES
  assert.equal(own, 160 + MAX_DOWN * 64)
  view.destroy()
})

test('Plaster & Chrome vegetation finish & shared rain wetness use existing g.weather.x with zero new bindings', async () => {
  assert.equal(STREET_TREE_FINISH.dryRough.broadleaf, 0.65)
  assert.equal(STREET_TREE_FINISH.dryRough.palm, 0.55)
  assert.equal(STREET_TREE_FINISH.dryRough.bark, 0.88)
  assert.equal(STREET_TREE_FINISH.wetRough.broadleaf, 0.42)
  assert.equal(STREET_TREE_FINISH.wetRough.palm, 0.36)
  assert.equal(STREET_TREE_FINISH.wetRough.bark, 0.52)
  assert.equal(STREET_TREE_FINISH.wetDarken.leaf, 0.88)
  assert.equal(STREET_TREE_FINISH.wetDarken.bark, 0.65)
  assert.equal(STREET_TREE_FINISH.wetWindDamp, 0.85)

  const wgsl = streetTreeWgsl()
  assert.match(wgsl, /g\.weather\.x/)
  assert.match(wgsl, /let\s+wet\s*=\s*smoothstep\(0\.02,\s*0\.85,\s*rain\)/)
  assert.match(wgsl, /let\s+isPalm\s*=\s*in\.partKind\s*==\s*3u/)
  assert.match(wgsl, /0\.65/)
  assert.match(wgsl, /0\.55/)
  assert.match(wgsl, /0\.88/)
  assert.match(wgsl, /0\.42/)
  assert.match(wgsl, /0\.36/)
  assert.match(wgsl, /0\.52/)
  assert.match(wgsl, /skyGlint/)
  assert.match(wgsl, /warmBounce/)
  assert.match(wgsl, /rainDamp/)

  // Verify zero extra bind-group entries were added (still bgl0: 2 entries, bgl1: 7 entries).
  const layouts = []
  const device = createStubDevice()
  device.createBindGroupLayout = (desc) => {
    layouts.push({ label: desc?.label ?? '', count: desc?.entries?.length ?? 0 })
    return { label: desc?.label ?? '' }
  }
  await warmStreetTreePipelines(device, 'rg11b10ufloat')
  assert.deepEqual(layouts, [
    { label: 'street-trees-own', count: 2 },
    { label: 'street-trees-world', count: 7 },
  ])
})

test('inViewTriangles frustum-culls uploaded instances accurately', async () => {
  const device = createStubDevice()
  const view = await createStreetTreeView(device, 'rg11b10ufloat', { tier: 'phone' })
  const trees = populateAllFamiliesAcrossLods('phone')
  const world = createStubWorld(), target = createStubTarget()
  // All populated trees lie along +X (x = 250 + dist, z ~= 250).
  const lookEast = { eye: [250, 100, 250], forward: [1, 0, 0], right: [0, 0, 1], up: [0, 1, 0], tanHalf: 0.55 }
  const lookWest = { eye: [250, 100, 250], forward: [-1, 0, 0], right: [0, 0, -1], up: [0, 1, 0], tanHalf: 0.55 }
  assert.equal(view.prepare(target, lookEast, trees, world, 0), true)
  const totalTris = Math.round(view.stats.vertices / 3)
  const eastTris = view.inViewTriangles(lookEast, trees, 16 / 9)
  const westTris = view.inViewTriangles(lookWest, trees, 16 / 9)
  assert.ok(eastTris > 0 && eastTris <= totalTris, `looking east sees trees (${eastTris}/${totalTris})`)
  assert.equal(westTris, 0, `looking west culls all +X trees (got ${westTris})`)
  view.destroy()
})

test('broadleaf wind sway depends only on continuous localPos + seed (never clumpId) to prevent seam cracks', () => {
  const wgsl = streetTreeWgsl()
  const start = wgsl.indexOf('fn treeWindSway(')
  assert.ok(start >= 0, 'missing treeWindSway')
  const braceStart = wgsl.indexOf('{', start)
  let depth = 0, end = -1
  for (let i = braceStart; i < wgsl.length; i++) {
    if (wgsl[i] === '{') depth++
    else if (wgsl[i] === '}') { depth--; if (depth === 0) { end = i; break } }
  }
  assert.ok(end > braceStart)
  const body = wgsl.slice(braceStart, end + 1)
  // Continuous localPos wave used for broadleaf lobes & stems; clumpId phase gated strictly to disconnected palm fronds (part == 3u).
  assert.match(body, /let\s+posWave\s*=\s*seedPhase\s*\+\s*dot\(localPos,/)
  assert.match(body, /let\s+phase\s*=\s*select\(posWave,\s*frondPhase,\s*part\s*==\s*3u\)/)
  // Strip comments and ensure clumpId is referenced ONLY inside frondPhase (never directly in gust/flutter/part==2u).
  const codeOnly = body.replace(/\/\/[^\n]*/g, '')
  const clumpRefs = codeOnly.match(/\bclumpId\b/g) ?? []
  assert.equal(clumpRefs.length, 1, `clumpId must appear only once in treeWindSway (inside palm-only frondPhase), found ${clumpRefs.length}`)
  assert.doesNotMatch(codeOnly, /\bclumpPhase\b/)
  // Vertex dappled sunlit tuft variety present for non-stems.
  assert.match(wgsl, /outerTuft/)
  assert.match(wgsl, /oliveSun/)
  assert.match(wgsl, /tuftLum/)
})
