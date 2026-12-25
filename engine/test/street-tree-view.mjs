// Layer 1 CPU & Naga verification for engine/page/street-tree-view.ts (#2647).
// Validates dual-pipeline PBR street trees (opaque branched trunks + concrete wells & double-sided
// alpha-clipped botanical leaf-card crowns), procedural PBR texture atlas bindings, species bark/foliage
// shading, FLAG_PLANTED tree-well gating, single-exit WGSL helpers, budgets, warmup, and teardown.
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
import { FLAG_PLANTED, INSTANCE_WORDS, POSE_FLOATS, StreetTrees, TREE_STRIDE } from '../page/street-trees.ts'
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
  const textures = []
  const writes = []
  const compiled = []
  let failInstWrite = false

  const device = {
    features: new Set(),
    limits: { maxTextureDimension2D: 8192 },
    buffers,
    textures,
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
      const tex = {
        label: desc?.label ?? '',
        size: desc?.size ?? [1, 1],
        mipLevelCount: desc?.mipLevelCount ?? 1,
        destroyed: false,
        createView: () => ({ label: desc?.label ?? '' }),
        destroy() { this.destroyed = true },
      }
      textures.push(tex)
      return tex
    },
    async createRenderPipelineAsync(desc) {
      compiled.push({ label: desc?.label ?? '', cullMode: desc?.primitive?.cullMode ?? 'none' })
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
    this.draws.push({
      pipeline: this.pipelines.at(-1)?.label ?? '',
      vertexCount,
      instanceCount,
      firstVertex,
      firstInstance,
    })
  }
  end() {}
}

function makeRecord(id, x, z, part, form, partIndex = 0, flags = FLAG_PLANTED) {
  return [
    id,
    part | (form << 8) | (partIndex << 16) | flags,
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

test('streetTreeWgsl validates cleanly with naga, keeps all helpers single-exit, and encodes species PBR + tree wells', () => {
  const wgsl = streetTreeWgsl()
  assert.match(wgsl, /@vertex\s+fn\s+vs\b/)
  assert.match(wgsl, /@fragment\s+fn\s+fs_opaque\b/)
  assert.match(wgsl, /@fragment\s+fn\s+fs_opaque_vel\b/)
  assert.match(wgsl, /@fragment\s+fn\s+fs_foliage\b/)
  assert.match(wgsl, /@fragment\s+fn\s+fs_foliage_vel\b/)
  assert.match(wgsl, /treeAlbedoTex/)
  assert.match(wgsl, /treeNormRoughTex/)
  assert.match(wgsl, /treeAtlasSampler/)
  assert.match(wgsl, /textureSampleGrad\(/)
  assert.match(wgsl, /dpdx\(/)
  assert.match(wgsl, /dpdy\(/)
  assert.match(wgsl, /clumpMask\s*&\s*\(1u\s*<<\s*clumpId\)/)
  assert.match(wgsl, /shadeExtra\.windInfo/)
  assert.match(wgsl, /shadeExtra\.windState/)
  assert.match(wgsl, /surfaceSkySH\(n\)/)
  assert.match(wgsl, /sunlit\(receiver/)
  assert.match(wgsl, /surfaceAir\(/)
  assert.match(wgsl, /inFog\(/)
  assert.match(wgsl, /localIrradiance\(/)
  assert.match(wgsl, /leafNight\(/)
  assert.match(wgsl, /shadePbrAo\(/)
  // Species-authentic bark, slope-aligned tree-well gating, zero painted twigs, satin wet reflection & min trunk girth
  assert.match(wgsl, /let\s+planted\s*=.*67108864u/)
  assert.match(wgsl, /let\s+hasWell\s*=/)
  assert.match(wgsl, /wellSlope/)
  assert.match(wgsl, /slopeLift/)
  assert.match(wgsl, /minTrunkR/)
  assert.doesNotMatch(wgsl, /clamp\(height \* 0\.036, 1\.6, 4\.2\)/, 'tall urban broadleaf trunks must stay realistically slender (<=0.275 m radius)')
  assert.match(wgsl, /palmMinY/)
  assert.match(wgsl, /leafLuma/)
  assert.match(wgsl, /wrapNdl/)
  assert.match(wgsl, /scatterWrap/)
  assert.match(wgsl, /nCrown/)
  assert.match(wgsl, /min\(rawSkyGlint,\s*vec3f\(0\.04\)\)/)
  assert.doesNotMatch(wgsl, /\btwigCol\b/, 'outer foliage cards must not stamp reddish-brown painted twigs')
  assert.doesNotMatch(wgsl, /height\s*<=\s*75/, 'FLAG_PLANTED sidewalk tree wells must never be disabled by a height cap')
  assert.match(wgsl, /mottle/)
  assert.match(wgsl, /strip/)
  assert.match(wgsl, /diam/)
  assert.match(wgsl, /backlit/)

  for (const fn of [
    'treeTurned',
    'treeHash',
    'treeSrgbToLinear',
    'treeBayer4x4',
    'treeDecodeBaseColor',
    'treeCotangentFrame',
    'treeWindSway',
    'vs',
    'evalTreeColor',
    'evalTreeVelocity',
    'fs_opaque',
    'fs_opaque_vel',
    'fs_foliage',
    'fs_foliage_vel',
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

test('static templates cover all 22 ranges and desktop/phone buffer, atlas & draw budgets hold', async () => {
  const templates = buildStreetTreeTemplates()
  assert.equal(templates.ranges.length, 22)
  assert.equal(templates.words.length % VERTEX_WORDS, 0)
  for (let i = 0; i < templates.ranges.length; i++) {
    const r = templates.ranges[i]
    assert.ok(r.vertexCount > 0 && r.vertexCount % 3 === 0, 'each template range holds whole triangles')
    assert.equal(r.opaque, i < 5, `range ${i} opaque flag matches opaque/foliage split`)
  }
  const wellLeafFirstVertex = templates.ranges[21].firstVertex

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
    assert.ok(view.stats.atlasBytes > 0, `${tier} reports procedural PBR atlas GPU bytes`)
    if (tier === 'phone') {
      const phoneTotalGpu = view.stats.totalBufferBytes + view.stats.veilBytes + view.stats.atlasBytes
      assert.ok(
        phoneTotalGpu <= 1_600_000,
        `phone total tree GPU bytes ${phoneTotalGpu} exceeds 1.6 MB cap (buf=${view.stats.totalBufferBytes}, veil=${view.stats.veilBytes}, atlas=${view.stats.atlasBytes})`,
      )
    }

    const snap = getPipelineRegistrySnapshot(device)
    assert.equal(snap.byPhase.first5m, 4)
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
    assert.deepEqual(
      pass.pipelines.map((p) => p.label),
      ['street-trees-opaque-vel', 'street-trees-foliage-vel'],
    )
    assert.equal(pass.draws.length, view.stats.draws)
    assert.ok(
      pass.draws.length > 0 && pass.draws.length <= budget.maxDraws,
      `${tier} draw count ${pass.draws.length} exceeds cap ${budget.maxDraws}`,
    )

    // Primary draws cover every packed instance once; companion wellLeaf draws reuse L0 stem instances.
    const primaryInstances = pass.draws
      .filter((d) => d.firstVertex !== wellLeafFirstVertex)
      .reduce((sum, d) => sum + d.instanceCount, 0)
    const wellLeafDraws = pass.draws.filter((d) => d.firstVertex === wellLeafFirstVertex)
    assert.equal(primaryInstances, trees.count)
    assert.ok(wellLeafDraws.length >= 1, `${tier}: companion scattered fallen well-leaf draw emitted for L0 stems`)

    // Color-only path selects non-velocity opaque + foliage pipelines.
    view.prepare(target, cam, trees, world, 1.016, {
      prevView: cam,
      prevAspect: 1280 / 720,
      ndcJitter: [0, 0],
      writeVelocity: false,
    })
    const colorPass = new RecordingPass()
    view.record(colorPass)
    assert.deepEqual(
      colorPass.pipelines.map((p) => p.label),
      ['street-trees-opaque', 'street-trees-foliage'],
    )

    view.destroy()
    assert.ok(device.buffers.every((b) => b.destroyed), `${tier}: destroy() releases every GPU buffer`)
    assert.ok(device.textures.every((t) => t.destroyed), `${tier}: destroy() releases atlas & veil textures`)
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

test('warmStreetTreePipelines + warmDraw prewarm all four pipelines with zero late compiles or cold draws', async (t) => {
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
  assert.equal(device.compiled.length, 4)
  assert.deepEqual(
    device.compiled.map((c) => [c.label, c.cullMode]),
    [
      ['street-trees-opaque', 'back'],
      ['street-trees-opaque-vel', 'back'],
      ['street-trees-foliage', 'none'],
      ['street-trees-foliage-vel', 'none'],
    ],
  )

  const view = await createStreetTreeView(device, 'rg11b10ufloat', { tier: 'phone' })
  assert.equal(device.compiled.length, 4, 'view reuses memoized pipelines')

  const encoder = { beginRenderPass: () => new WarmPass() }
  const ctx = { colorView: {}, velocityView: {}, depthView: {} }
  assert.equal(view.warmDraw(encoder, ctx, createStubWorld()), true)
  assert.equal(view.stats.instanceUploads, 0, 'warmDraw does not mutate live instance upload state')
  assert.equal(view.stats.drawn, 0)
  assert.deepEqual(
    new Set(seenPipelines.map((p) => p.label)),
    new Set(['street-trees-opaque', 'street-trees-opaque-vel', 'street-trees-foliage', 'street-trees-foliage-vel']),
  )

  markLoaderDismissed(device)
  // Recreating a view after loader dismiss compiles zero late pipelines.
  const view2 = await createStreetTreeView(device, 'rg11b10ufloat', { tier: 'phone' })
  assert.equal(device.compiled.length, 4)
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

test('vertex and instance strides match 48-byte PBR layout', () => {
  assert.equal(INSTANCE_WORDS * 4, 48)
  assert.equal(VERTEX_WORDS * 4, 48)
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
  assert.deepEqual([u[40], u[48], u[46], u[54]], [1120, 1070, ...[20, 19].map((i) => Math.fround(Math.sin(i / 40)))], 'where it is, and where it was')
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

test('PBR surface finish, shared rain wetness, and compact 5+7 bind-group layouts hold', async () => {
  assert.equal(STREET_TREE_FINISH.dryRough.broadleaf, 0.62)
  assert.equal(STREET_TREE_FINISH.dryRough.ficus, 0.50)
  assert.equal(STREET_TREE_FINISH.dryRough.gum, 0.64)
  assert.equal(STREET_TREE_FINISH.dryRough.cypress, 0.76)
  assert.equal(STREET_TREE_FINISH.dryRough.palm, 0.54)
  assert.equal(STREET_TREE_FINISH.dryRough.bark, 0.88)
  assert.equal(STREET_TREE_FINISH.dryRough.soil, 0.90)
  assert.equal(STREET_TREE_FINISH.dryRough.concrete, 0.80)
  assert.equal(STREET_TREE_FINISH.wetRough.broadleaf, 0.46)
  assert.equal(STREET_TREE_FINISH.wetRough.ficus, 0.42)
  assert.equal(STREET_TREE_FINISH.wetRough.gum, 0.48)
  assert.equal(STREET_TREE_FINISH.wetRough.cypress, 0.54)
  assert.equal(STREET_TREE_FINISH.wetRough.palm, 0.44)
  assert.equal(STREET_TREE_FINISH.wetRough.bark, 0.46)
  assert.equal(STREET_TREE_FINISH.wetRough.soil, 0.48)
  assert.equal(STREET_TREE_FINISH.wetRough.concrete, 0.42)
  assert.equal(STREET_TREE_FINISH.wetDarken.leaf, 0.84)
  assert.equal(STREET_TREE_FINISH.wetDarken.bark, 0.62)
  assert.equal(STREET_TREE_FINISH.wetDarken.soil, 0.55)
  assert.equal(STREET_TREE_FINISH.wetDarken.concrete, 0.68)
  assert.equal(STREET_TREE_FINISH.wetWindDamp, 0.85)
  assert.equal(STREET_TREE_FINISH.alphaCutoff, 0.45)

  const wgsl = streetTreeWgsl()
  assert.match(wgsl, /g\.weather\.x/)
  assert.match(wgsl, /let\s+wet\s*=\s*smoothstep\(0\.02,\s*0\.85,\s*rain\)/)
  assert.match(wgsl, /skyGlint/)
  assert.match(wgsl, /lampGlint/)
  assert.match(wgsl, /rainDamp/)
  assert.match(wgsl, /0\.45/)

  // Verify compact bind-group layouts: bgl0 = 5 (u, looks, albedoTex, normRoughTex, atlasSampler), bgl1 = 7 (unchanged).
  const layouts = []
  const device = createStubDevice()
  device.createBindGroupLayout = (desc) => {
    layouts.push({ label: desc?.label ?? '', count: desc?.entries?.length ?? 0 })
    return { label: desc?.label ?? '' }
  }
  await warmStreetTreePipelines(device, 'rg11b10ufloat')
  assert.deepEqual(layouts, [
    { label: 'street-trees-own', count: 5 },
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

test('broadleaf wind sway is continuous on localPos + seed, adds leaf-tip flutter, and keeps concrete wells static', () => {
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
  // Continuous localPos wave used for broadleaf lobes & stems; clumpId phase gated strictly to palm fronds (part == 3u).
  assert.match(body, /let\s+posWave\s*=\s*seedPhase\s*\+\s*dot\(localPos,/)
  assert.match(body, /let\s+phase\s*=\s*select\(posWave,\s*frondPhase,\s*part\s*==\s*3u\)/)
  const codeOnly = body.replace(/\/\/[^\n]*/g, '')
  const clumpRefs = codeOnly.match(/\bclumpId\b/g) ?? []
  assert.equal(clumpRefs.length, 1, `clumpId must appear only once in treeWindSway (inside palm-only frondPhase), found ${clumpRefs.length}`)
  assert.doesNotMatch(codeOnly, /\bclumpPhase\b/)
  // Leaf-tip flutter weighted by UV distance from twig stem.
  assert.match(codeOnly, /tipWeight/)
  // Concrete tree wells & soil remain 100% static (zero wind sway).
  assert.match(codeOnly, /if\s*\(subKind\s*>=\s*6u\)\s*\{\s*weight\s*=\s*0\.0;\s*flutterAmt\s*=\s*0\.0;/)
})
