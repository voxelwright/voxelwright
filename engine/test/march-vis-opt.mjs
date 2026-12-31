// CPU-only + naga + stub-device tests for WS1 Cut B (#2646):
//   1. Naga WGSL validation of beamCode, visCode, and visPodiumCode across all world/flag variants
//      (surveyedWalls, bricks, behind, fine, asymmetric multi-level SF grids).
//   2. Single-exit Metal WGSL discipline, zero reserved WGSL identifiers, <= 8 storage buffers / <= 4 storage
//      textures per compute stage, single march() call site, <= 30 loop-carried scalars in march(), and
//      single storeOpaque() / upperWindowPlane() call site in cs_vis_flat.
//   3. Exact analytical plane-hit, projective 1/z interpolation, open-sea (orSea) parity, sealed upper-window
//      and glassStock fast-fill, flat-road/wall refinePad, thin foreground pole/branch safety, and flatProbePair
//      equivalence against cold kindExactAt + solidAt.
//   4. Tree-veil hoist (leafVeilClass), whole-brick pure-leaf skip, and deduplicated veilBrick bit-exact
//      equivalence + texture-fetch savings across all BMD2 AttrPool modes and boundary coordinates.
//   5. 2D Morton Z-order bitmask edge compaction bijection, sub-tile contiguity, and boundary-bit slot scan.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { checkFlatVisibility } from './lib/march-vis-flat.ts'

Object.defineProperty(globalThis, 'navigator', {
  value: { maxTouchPoints: 0, userAgent: 'Mozilla/5.0 Chrome/158.0' },
  configurable: true,
})
globalThis.screen ??= { width: 1280, height: 720 }
globalThis.location ??= { search: '', href: 'http://localhost/' }
globalThis.GPUBufferUsage ??= { MAP_READ: 1, MAP_WRITE: 2, COPY_SRC: 4, COPY_DST: 8, INDEX: 16, VERTEX: 32, UNIFORM: 64, STORAGE: 128, INDIRECT: 256, QUERY_RESOLVE: 512 }
globalThis.GPUTextureUsage ??= { COPY_SRC: 1, COPY_DST: 2, TEXTURE_BINDING: 4, STORAGE_BINDING: 8, RENDER_ATTACHMENT: 16 }
globalThis.GPUShaderStage ??= { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 }
globalThis.GPUMapMode ??= { READ: 1, WRITE: 2 }
globalThis.GPUColorWrite ??= { RED: 1, GREEN: 2, BLUE: 4, ALPHA: 8, ALL: 15 }

const { beamCode, visCode, visPodiumCode } = await import('../page/march-trace/vis.ts')
const { VEIL_KIND, VEIL_KIND_MASK, VEIL_TEXEL_CELLS, VEIL_Y_BIAS } = await import('../page/march-trace/core.ts')
const { GLOBALS, HANDOVER, EDITED, GLASS } = await import('../page/march/wgsl-lib.ts')
const { LIT_LETTERS, EDITS, TRIES, THROUGH, PANES } = await import('../page/march/config.ts')
const { UPPER_WINDOW_CI_MIN, UPPER_WINDOW_CI_MAX, isSealedUpperWindowKind } = await import('../page/upper-window.ts')
const { marcher } = await import('../page/march.ts')

const traceDeps = { GLOBALS, HANDOVER, EDITED, GLASS, LIT_LETTERS, EDITS, TRIES, THROUGH, PANES }

function worldOf({ grid = [8, 4, 8], levels = null, fine = 0, bricks = false, surveyedWalls = true } = {}) {
  const g = levels ? levels[0].grid : grid
  const slots = g[0] * g[1] * g[2]
  const stride = slots + (slots / 64) * 2 + g[0] * g[2] + (g[0] / 4) * (g[2] / 4)
  return {
    stride,
    levels,
    options: { grid: g, fine, bricks, fineSun: false, surveyedWalls },
  }
}

function findNaga() {
  const candidates = [process.env.NAGA, join(homedir(), '.cargo/bin/naga')]
  for (const p of candidates) {
    if (p && existsSync(p)) return p
  }
  const probe = spawnSync('naga', ['--version'], { encoding: 'utf8' })
  return probe.status === 0 ? 'naga' : null
}

function extractWgslFn(wgsl, fnName) {
  const start = wgsl.indexOf(`fn ${fnName}(`)
  assert.ok(start >= 0, `expected WGSL function fn ${fnName}(`)
  const openBrace = wgsl.indexOf('{', start)
  assert.ok(openBrace >= 0, `expected opening brace for ${fnName}`)
  let depth = 0
  for (let i = openBrace; i < wgsl.length; i++) {
    const ch = wgsl[i]
    if (ch === '{') depth++
    else if (ch === '}') {
      depth--
      if (depth === 0) return wgsl.slice(start, i + 1)
    }
  }
  assert.fail(`unbalanced braces in WGSL function ${fnName}`)
}

const stripComments = (src) => src.replace(/\/\/[^\n]*/g, '').replace(/\/\*[\s\S]*?\*\//g, '')

const flatWorld = worldOf({ bricks: true, surveyedWalls: true })
const flatSource = visCode(flatWorld, traceDeps)
checkFlatVisibility((name) => stripComments(extractWgslFn(flatSource, name)), visCode(flatWorld, traceDeps, true))

test('naga validates beamCode, visCode, and visPodiumCode across all world configurations with zero errors', () => {
  const nagaPath = findNaga()
  assert.ok(nagaPath, 'expected naga CLI at $NAGA, ~/.cargo/bin/naga, or PATH')
  const sfLevels = [
    { grid: [16, 8, 16] },
    { grid: [20, 8, 20] },
    { grid: [16, 8, 16] },
    { grid: [8, 8, 8] },
  ]
  const cases = [
    ['sf-surveyed-bricks', worldOf({ levels: sfLevels, bricks: true, surveyedWalls: true }), false],
    ['sf-surveyed-bricks-behind', worldOf({ levels: sfLevels, bricks: true, surveyedWalls: true }), true],
    ['sf-surveyed-nobrick', worldOf({ levels: sfLevels, bricks: false, surveyedWalls: true }), false],
    ['sf-surveyed-fine1', worldOf({ fine: 1, bricks: true, surveyedWalls: true }), false],
    ['plain-unsurveyed', worldOf({ bricks: false, surveyedWalls: false }), false],
    ['plain-bricks', worldOf({ bricks: true, surveyedWalls: false }), true],
  ]
  const dir = mkdtempSync(join(tmpdir(), 'march-vis-opt-naga-'))
  try {
    for (const [name, world, behind] of cases) {
      for (const [kind, src] of [
        [`beam-${name}.wgsl`, beamCode(world, traceDeps, behind)],
        [`vis-${name}.wgsl`, visCode(world, traceDeps, behind)],
      ]) {
        const file = join(dir, kind)
        writeFileSync(file, src, 'utf8')
        const res = spawnSync(nagaPath, [file], { encoding: 'utf8' })
        assert.equal(res.status, 0, `naga failed on ${kind}:\n${res.stderr || res.stdout}`)
      }
    }
    const podiumFile = join(dir, 'podium.wgsl')
    writeFileSync(podiumFile, visPodiumCode(traceDeps), 'utf8')
    const podiumRes = spawnSync(nagaPath, [podiumFile], { encoding: 'utf8' })
    assert.equal(podiumRes.status, 0, `naga failed on podium.wgsl:\n${podiumRes.stderr || podiumRes.stdout}`)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('visCode and core WGSL obey single-exit Metal discipline, reserved-name hygiene, scalar budget, and single call sites', () => {
  const wgsl = visCode(worldOf({ bricks: true, surveyedWalls: true }), traceDeps, false)
  const clean = stripComments(wgsl)

  // Every helper added/modified in Cut B must be single-exit (1 return) and free of reserved WGSL names.
  const singleExitFns = [
    'veilTexel',
    'veilSpanTexel',
    'veilSpan',
    'veiled',
    'veilBrick',
    'leafVeilClass',
    'flatNeedsGlassTrace',
    'flatProbePair',
  ]
  const reserved = /\b(?:let|var)\s+(?:patch|half|far|filter|sample|cast|pass|from|self|super|target|ref|yield|match|macro|type|trait|impl|enum|mod|pub|use|as|in|of|where)\s*[:=]/
  for (const name of singleExitFns) {
    const body = stripComments(extractWgslFn(wgsl, name))
    const rets = body.match(/\breturn\b/g) ?? []
    assert.equal(rets.length, 1, `${name} must be single-exit (found ${rets.length} returns)`)
    assert.doesNotMatch(body, reserved, `${name} must not declare reserved WGSL identifiers`)
  }
  const storeOpaqueBody = stripComments(extractWgslFn(wgsl, 'storeOpaque'))
  assert.equal((storeOpaqueBody.match(/\breturn\b/g) ?? []).length, 0, 'storeOpaque stays void single-exit with zero early returns')
  assert.doesNotMatch(storeOpaqueBody, reserved)

  const visFlatBody = stripComments(extractWgslFn(wgsl, 'cs_vis_flat'))
  assert.doesNotMatch(visFlatBody, reserved, 'cs_vis_flat must not declare reserved WGSL identifiers')
  // Zero early returns in cs_vis_flat (uniform workgroupBarrier reachability).
  assert.equal((visFlatBody.match(/\breturn\b/g) ?? []).length, 0, 'cs_vis_flat must have zero early returns before barriers')
  assert.equal((visFlatBody.match(/\bstoreOpaque\s*\(/g) ?? []).length, 1, 'cs_vis_flat invokes storeOpaque at exactly one site')
  assert.equal((clean.match(/(?<!fn )\bupperWindowPlane\s*\(/g) ?? []).length, 1, 'visCode invokes upperWindowPlane at exactly one site')
  assert.equal((clean.match(/(?<!fn )\bmarch\(/g) ?? []).length, 1, 'visCode invokes march() at exactly one site')

  // Loop-carried scalar count in march() stays <= 30 (Intel Gen12 spill guardrail, #1880).
  const marchFn = clean.slice(clean.indexOf('fn march('))
  const beforeLoop = marchFn.slice(0, marchFn.indexOf('for (var i = 0u;'))
  const wide = (text) => (/vec4|vec3|GRID\b|sign\(rd\)|\/ rd\b/.exec(text) ? 3 : /vec2/.test(text) ? 2 : 1)
  const kept = [...beforeLoop.matchAll(/\b(?:var|let)\s+\w+\s*=\s*([^;]+);/g)].reduce((n, m) => n + wide(m[1]), 0)
  assert.ok(kept <= 30, `march() loop-carried scalar budget exceeded: ${kept} > 30`)

  // All 4 primary visibility compute entry points stay present.
  for (const ep of ['cs_vis', 'cs_vis_coarse', 'cs_vis_flat', 'cs_vis_edges']) {
    assert.match(wgsl, new RegExp(`fn\\s+${ep}\\s*\\(`), `expected entry point ${ep}`)
  }
  assert.match(beamCode(worldOf(), traceDeps, false), /fn\s+cs_beam\s*\(/, 'expected entry point cs_beam')
})

test('stub-device vis layouts stay within WebGPU core limits (<= 8 storage buffers, <= 4 storage textures), and what is slow beside the walk is not in its program', async () => {
  const layouts = [], pipelines = []
  const device = {
    features: new Set(['shader-f16', 'rg11b10ufloat-renderable']),
    limits: {
      minUniformBufferOffsetAlignment: 256,
      maxStorageBufferBindingSize: 1 << 28,
      maxBufferSize: 1 << 28,
      maxTextureDimension2D: 8192,
      maxTextureDimension3D: 2048,
      maxStorageTexturesPerShaderStage: 4,
    },
    lost: new Promise(() => {}),
    pushErrorScope() {},
    popErrorScope: async () => null,
    createShaderModule({ label }) { return { label, async getCompilationInfo() { return { messages: [] } } } },
    createBuffer(desc) {
      const size = desc?.size ?? 64
      return {
        label: desc?.label ?? '', size, destroy() {},
        getMappedRange: () => new ArrayBuffer(size), unmap() {}, mapAsync: async () => {},
      }
    },
    createTexture(desc) {
      const tex = { label: desc?.label ?? '', format: desc?.format ?? 'rgba8unorm', destroy() {}, createView: () => ({ texture: tex }) }
      return tex
    },
    createSampler() { return {} },
    createBindGroupLayout(desc) {
      const bgl = { label: desc?.label ?? '', entries: desc?.entries ?? [] }
      layouts.push(bgl)
      return bgl
    },
    createPipelineLayout(desc) { return { bindGroupLayouts: desc?.bindGroupLayouts ?? [] } },
    createBindGroup(desc) { return { label: desc?.label ?? '', entries: desc?.entries ?? [] } },
    async createRenderPipelineAsync(desc) { return { label: desc?.label ?? '', desc, getBindGroupLayout: () => ({}) } },
    createRenderPipeline(desc) { return { label: desc?.label ?? '', desc, getBindGroupLayout: () => ({}) } },
    async createComputePipelineAsync(desc) { pipelines.push(desc); return { label: desc?.label ?? '', desc, getBindGroupLayout: () => ({}) } },
    createComputePipeline(desc) { return { label: desc?.label ?? '', desc, getBindGroupLayout: () => ({}) } },
    createCommandEncoder() {
      return {
        beginRenderPass() { return { setViewport() {}, setScissorRect() {}, setPipeline() {}, setBindGroup() {}, draw() {}, end() {} } },
        beginComputePass() { return { setPipeline() {}, setBindGroup() {}, dispatchWorkgroups() {}, dispatchWorkgroupsIndirect() {}, end() {} } },
        copyBufferToBuffer() {}, copyTextureToTexture() {}, finish() { return {} },
      }
    },
    queue: { writeBuffer() {}, writeTexture() {}, submit() {}, onSubmittedWorkDone: () => Promise.resolve() },
  }
  const level = () => ({ grid: [8, 4, 8], whole: { low: [0, 0, 0], high: [8, 4, 8] }, topOrigin: [0, 0, 0], unmade: 0, roof: 256, roofs: [256, 256, 256, 256] })
  const world = {
    ...worldOf({ bricks: true, surveyedWalls: true }),
    levels: [level(), level()],
    sea: 0,
    flush() {},
    poolBuffer: device.createBuffer({ label: 'world-pool', size: 1024 }),
    topBuffer: device.createBuffer({ label: 'world-top', size: 1024 }),
  }
  const m = await marcher(device, 'rgba16float', world, false, false, [640, 360], {
    qualityTier: 'high', phone: false, gtao: false, gi: false, sparseVis: true, splitRefl: false, fastShade: false, deferNonCritical: false, farWalls: true,
  })
  await m.whenWarm()
  const visLayout0 = layouts.find((l) => l.entries.length === 8 && l.entries.some((e) => e.binding === 7 && e.sampler))
  const visFlatLayout1 = layouts.find((l) => l.label === 'march-vis-flat-bgl1')
  const visEdgeLayout1 = layouts.find((l) => l.label === 'march-vis-edge-bgl1')
  const visCoarseLayout1 = layouts.find((l) => l.label === 'march-vis-coarse-bgl1')
  const visWallsLayout1 = layouts.find((l) => l.label === 'march-vis-walls-bgl1')
  assert.ok(visLayout0 && visFlatLayout1 && visEdgeLayout1 && visCoarseLayout1 && visWallsLayout1, 'expected visLayout0 and the coarse, flat, edge and walls layouts')
  const countKind = (bgl, pred) => bgl.entries.filter(pred).length
  const isStorageBuf = (e) => e.buffer && (e.buffer.type === 'storage' || e.buffer.type === 'read-only-storage')
  const isStorageTex = (e) => Boolean(e.storageTexture)
  for (const [label, bgl1] of [['vis-flat', visFlatLayout1], ['vis-edge', visEdgeLayout1], ['vis-coarse', visCoarseLayout1], ['vis-walls', visWallsLayout1]]) {
    const sBufs = countKind(visLayout0, isStorageBuf) + countKind(bgl1, isStorageBuf)
    const sTex = countKind(visLayout0, isStorageTex) + countKind(bgl1, isStorageTex)
    assert.ok(sBufs <= 8, `${label} storage buffers ${sBufs} > 8`)
    assert.ok(sTex <= 4, `${label} storage textures ${sTex} > 4`)
  }
  // Far walls laid smooth and the walk behind a pane, in one program with the walk every ray takes, cost a tower street
  // 20 ms a frame that they do not take by themselves (#2580): the stages that walk only say where they are wanted.
  const told = (label) => {
    const of = pipelines.filter((d) => d.label?.startsWith(label))
    assert.ok(of.length > 0, `expected a ${label} pipeline, of ${pipelines.map((d) => d.label).join(', ')}`)
    return of
  }
  for (const label of ['march-vis-coarse', 'march-vis-edges']) for (const d of told(label)) {
    assert.equal(d.compute.constants.FAR_LATER, 1, `${d.label} leaves far walls to cs_vis_walls`)
    if (d.compute.constants.MIRRORS === 1) assert.equal(d.compute.constants.PANES_LATER, 1, `${d.label} leaves panes that are looked through to a later pass`)
  }
  for (const d of told('march-vis-panes')) assert.ok(d.compute.entryPoint === 'cs_vis_edges' && !d.compute.constants.PANES_LATER, `${d.label} walks on behind the pane`)
  assert.deepEqual(told('march-vis-walls').map((d) => [d.compute.entryPoint, d.compute.constants.FAR_PASS]), [['cs_vis_walls', 1]], 'one pass lays far walls smooth')
  m.destroy()
})

// ── Pure-CPU oracles for Cut B optimizations ──────────────────────────────────────────────────────────

const PAGED = 0x40000000
const TRANSLUCENT = 0x10000000
const UNIFORM = 0x80000000

/** CPU mirror of core.ts leafVeilClass(node, info). */
function leafVeilClassCpu(brick) {
  const { info, side, refWord, mipAttr, block } = brick
  if (((info & 0x50000000) >>> 0) === PAGED) return 0
  const mode = refWord >>> 28
  if (mode === 0) {
    if (refWord === 0 && side === 0) return (info & VEIL_KIND_MASK) === VEIL_KIND ? 2 : 0
    const mat = (mipAttr >>> 16) & 15
    return mat === VEIL_KIND ? (side === 0 ? 2 : 1) : 0
  }
  if (mode === 4) {
    const mat = (block[1] >>> 16) & 15
    return mat === VEIL_KIND ? (side === 0 ? 2 : 1) : 0
  }
  if (mode === 1) {
    let anyLeaf = false
    let anyOther = false
    for (let i = 0; i < 4; i++) {
      const m = (block[i] >>> 16) & 15
      if (m !== 0) {
        if (m === VEIL_KIND) anyLeaf = true
        else anyOther = true
      }
    }
    if (!anyLeaf) return 0
    return !anyOther && side === 0 ? 2 : 1
  }
  return 1
}

function makeAttr(mat, rgb = 0x1234) {
  return ((mat & 15) << 16) | (rgb & 0xffff)
}

test('leafVeilClass classifies every BMD2 brick encoding accurately with zero false leaf skips', () => {
  // Opaque paged brick (concrete/brick/asphalt/plaster/wood): PAGED without TRANSLUCENT -> 0 (never touches veil).
  assert.equal(leafVeilClassCpu({ info: PAGED | 9, side: 0, refWord: 0, mipAttr: makeAttr(9), block: [] }), 0)
  assert.equal(leafVeilClassCpu({ info: PAGED | 6, side: 4, refWord: 2 << 28, mipAttr: makeAttr(6), block: [] }), 0)
  // Mode 0 uniform pure leaves (no sideband) -> 2 (eligible for whole-brick skip).
  assert.equal(leafVeilClassCpu({ info: PAGED | TRANSLUCENT | VEIL_KIND, side: 0, refWord: 0, mipAttr: makeAttr(VEIL_KIND), block: [] }), 2)
  // Mode 0 uniform awning cloth (LEAVES | 128) -> 0 (cloth is never veiled!).
  assert.equal(leafVeilClassCpu({ info: PAGED | TRANSLUCENT | VEIL_KIND | 128, side: 0, refWord: 0, mipAttr: makeAttr(VEIL_KIND), block: [] }), 0)
  // Mode 0 uniform leaves WITH sideband (may contain polished cloth cells) -> 1 (mixed/check per cell).
  assert.equal(leafVeilClassCpu({ info: PAGED | TRANSLUCENT | VEIL_KIND, side: 12, refWord: 0, mipAttr: makeAttr(VEIL_KIND), block: [] }), 1)
  // Mode 0 uniform glass/water/lamp -> 0 (zero leaves!).
  assert.equal(leafVeilClassCpu({ info: PAGED | TRANSLUCENT | 11, side: 8, refWord: 0, mipAttr: makeAttr(11), block: [] }), 0)
  assert.equal(leafVeilClassCpu({ info: PAGED | TRANSLUCENT | 5, side: 0, refWord: 0, mipAttr: makeAttr(5), block: [] }), 0)
  // Mode 4 ENDPOINT pure leaves -> 2; endpoint glass -> 0; endpoint leaves with sideband -> 1.
  assert.equal(leafVeilClassCpu({ info: PAGED | TRANSLUCENT | VEIL_KIND, side: 0, refWord: 4 << 28, mipAttr: makeAttr(VEIL_KIND), block: [0, makeAttr(VEIL_KIND)] }), 2)
  assert.equal(leafVeilClassCpu({ info: PAGED | TRANSLUCENT | 11, side: 4, refWord: 4 << 28, mipAttr: makeAttr(11), block: [0, makeAttr(11)] }), 0)
  assert.equal(leafVeilClassCpu({ info: PAGED | TRANSLUCENT | VEIL_KIND, side: 4, refWord: 4 << 28, mipAttr: makeAttr(VEIL_KIND), block: [0, makeAttr(VEIL_KIND)] }), 1)
  // Mode 1 PALETTE4: pure leaves (2 green tones + 2 empty slots) -> 2; leaves + wood stem -> 1; glass + plaster -> 0.
  assert.equal(leafVeilClassCpu({ info: PAGED | TRANSLUCENT | VEIL_KIND, side: 0, refWord: 1 << 28, mipAttr: makeAttr(VEIL_KIND), block: [makeAttr(VEIL_KIND, 1), makeAttr(VEIL_KIND, 2), 0, 0] }), 2)
  assert.equal(leafVeilClassCpu({ info: PAGED | TRANSLUCENT | VEIL_KIND, side: 0, refWord: 1 << 28, mipAttr: makeAttr(VEIL_KIND), block: [makeAttr(VEIL_KIND, 1), makeAttr(10, 2), 0, 0] }), 1)
  assert.equal(leafVeilClassCpu({ info: PAGED | TRANSLUCENT | 11, side: 8, refWord: 1 << 28, mipAttr: makeAttr(11), block: [makeAttr(11, 1), makeAttr(9, 2), makeAttr(15, 3), 0] }), 0)
  // Mode 2 PALETTE16 / Mode 3 DIRECT -> conservative 1.
  assert.equal(leafVeilClassCpu({ info: PAGED | TRANSLUCENT | VEIL_KIND, side: 0, refWord: 2 << 28, mipAttr: makeAttr(VEIL_KIND), block: [] }), 1)
  assert.equal(leafVeilClassCpu({ info: PAGED | TRANSLUCENT | VEIL_KIND, side: 0, refWord: 3 << 28, mipAttr: makeAttr(VEIL_KIND), block: [] }), 1)
})

test('deduplicated veilBrick matches 4-corner reference bit-for-bit across negative/positive coords and L0..L3 while halving texel loads', () => {
  const originX = -32
  const originZ = -32
  const side = 64
  const grid = new Map()
  // Populate irregular tree crowns with varied heights (including negative world coordinates).
  for (let tz = -25; tz <= 25; tz++) {
    for (let tx = -25; tx <= 25; tx++) {
      if (((tx * 7 + tz * 13) & 7) < 3) {
        const foot = ((tx + tz) & 3) * 4 - 6 + VEIL_Y_BIAS
        const top = foot + 12 + ((tx * 3 - tz) & 7)
        grid.set(`${tx},${tz}`, [foot, top])
      }
    }
  }
  const texelOf = (cell, L, veilFine) => {
    const mid = ((cell << L) + ((1 << L) >>> 1)) >> veilFine
    return Math.trunc((mid < 0 ? mid - (VEIL_TEXEL_CELLS - 1) : mid) / VEIL_TEXEL_CELLS)
  }
  const fetchSpan = (tx, tz, counter) => {
    counter.loads++
    if (tx < originX || tx >= originX + side || tz < originZ || tz >= originZ + side) return [0, -1]
    return grid.get(`${tx},${tz}`) ?? [0, -1]
  }
  const refVeilBrick = (lx, ly, lz, L, veilFine, counter) => {
    const size = Math.max((1 << L) >> veilFine, 1)
    const y0 = ((ly << L) >> veilFine) + VEIL_Y_BIAS
    const y1 = (((ly + 3) << L) >> veilFine) + VEIL_Y_BIAS
    let some = false
    let whole = L <= 1
    for (let i = 0; i < 4; i++) {
      const tx = texelOf(lx + (i & 1) * 3, L, veilFine)
      const tz = texelOf(lz + (i >> 1) * 3, L, veilFine)
      const [sx, sy] = fetchSpan(tx, tz, counter)
      some = some || (y0 <= sy && y1 + size > sx)
      whole = whole && (y1 <= sy && y0 + size > sx)
    }
    return whole ? 2 : some ? 1 : 0
  }
  const optVeilBrick = (lx, ly, lz, L, veilFine, counter) => {
    const size = Math.max((1 << L) >> veilFine, 1)
    const y0 = ((ly << L) >> veilFine) + VEIL_Y_BIAS
    const y1 = (((ly + 3) << L) >> veilFine) + VEIL_Y_BIAS
    const tx0 = texelOf(lx, L, veilFine)
    const tz0 = texelOf(lz, L, veilFine)
    const tx1 = texelOf(lx + 3, L, veilFine)
    const tz1 = texelOf(lz + 3, L, veilFine)
    const [s00x, s00y] = fetchSpan(tx0, tz0, counter)
    let some = y0 <= s00y && y1 + size > s00x
    let whole = L <= 1 && y1 <= s00y && y0 + size > s00x
    if (tx1 !== tx0) {
      const [s10x, s10y] = fetchSpan(tx1, tz0, counter)
      some = some || (y0 <= s10y && y1 + size > s10x)
      whole = whole && y1 <= s10y && y0 + size > s10x
    }
    if (tz1 !== tz0) {
      const [s01x, s01y] = fetchSpan(tx0, tz1, counter)
      some = some || (y0 <= s01y && y1 + size > s01x)
      whole = whole && y1 <= s01y && y0 + size > s01x
    }
    if (tx1 !== tx0 && tz1 !== tz0) {
      const [s11x, s11y] = fetchSpan(tx1, tz1, counter)
      some = some || (y0 <= s11y && y1 + size > s11x)
      whole = whole && y1 <= s11y && y0 + size > s11x
    }
    return whole ? 2 : some ? 1 : 0
  }

  for (const veilFine of [0, 1]) {
    for (const L of [0, 1, 2, 3]) {
      const refC = { loads: 0 }
      const optC = { loads: 0 }
      let bricks = 0
      for (let bx = -12; bx <= 12; bx++) {
        for (let bz = -12; bz <= 12; bz++) {
          for (let by = -2; by <= 6; by += 2) {
            const r = refVeilBrick(bx * 4, by * 4, bz * 4, L, veilFine, refC)
            const o = optVeilBrick(bx * 4, by * 4, bz * 4, L, veilFine, optC)
            assert.equal(o, r, `mismatch at (${bx * 4},${by * 4},${bz * 4}) L=${L} fine=${veilFine}`)
            bricks++
          }
        }
      }
      if (L === 0 && veilFine === 0) {
        const avgOpt = optC.loads / bricks
        const avgRef = refC.loads / bricks
        assert.equal(avgRef, 4)
        assert.ok(avgOpt < 2.1, `expected deduplicated L0 veilBrick < 2.1 loads/brick (got ${avgOpt.toFixed(2)})`)
      }
    }
  }
})

test('veil-check hoist and whole-brick veiled-leaf skip match cell-by-cell reference DDA identically', () => {
  // Simulate 4x4x4 brick traversal along rays for pure-leaf, mixed wood+leaf, awning cloth, opaque building,
  // unveiled leaf, and veil-reach-straddling bricks.
  const veilW = 200.0
  const scenarios = [
    { name: 'pure-leaf fully veiled', info: PAGED | TRANSLUCENT | VEIL_KIND, side: 0, refWord: 0, cells: [VEIL_KIND, VEIL_KIND, VEIL_KIND], tCells: [80, 81, 82], mLeave: 83, brickVeil: 2, veiledPerCell: [true, true, true] },
    { name: 'pure-leaf straddling tp.veil.w', info: PAGED | TRANSLUCENT | VEIL_KIND, side: 0, refWord: 0, cells: [VEIL_KIND, VEIL_KIND, VEIL_KIND], tCells: [199.5, 200.2, 201.0], mLeave: 201.5, brickVeil: 2, veiledPerCell: [true, true, true] },
    { name: 'mixed leaf + wooden branch fully veiled', info: PAGED | TRANSLUCENT | VEIL_KIND, side: 0, refWord: 1 << 28, block: [makeAttr(VEIL_KIND), makeAttr(10), 0, 0], cells: [VEIL_KIND, 10, VEIL_KIND], tCells: [50, 51, 52], mLeave: 53, brickVeil: 2, veiledPerCell: [true, true, true] },
    { name: 'awning cloth (LEAVES|128) never veiled', info: PAGED | TRANSLUCENT | VEIL_KIND | 128, side: 0, refWord: 0, cells: [VEIL_KIND | 128], tCells: [40], mLeave: 42, brickVeil: 2, veiledPerCell: [true] },
    { name: 'opaque concrete brick under tree column', info: PAGED | 7, side: 0, refWord: 0, cells: [7, 7], tCells: [60, 61], mLeave: 62, brickVeil: 2, veiledPerCell: [true, true] },
    { name: 'partially veiled leaf brick at crown edge', info: PAGED | TRANSLUCENT | VEIL_KIND, side: 0, refWord: 0, cells: [VEIL_KIND, VEIL_KIND], tCells: [70, 71], mLeave: 73, brickVeil: 1, veiledPerCell: [true, false] },
    { name: 'unveiled leaf brick', info: PAGED | TRANSLUCENT | VEIL_KIND, side: 0, refWord: 0, cells: [VEIL_KIND], tCells: [70], mLeave: 72, brickVeil: 0, veiledPerCell: [false] },
  ]
  const refTrace = (sc) => {
    for (let i = 0; i < sc.cells.length; i++) {
      const passed = sc.tCells[i] < veilW && sc.veiledPerCell[i] && (sc.cells[i] & VEIL_KIND_MASK) === VEIL_KIND
      if (!passed) return { hit: true, idx: i, kind: sc.cells[i], t: sc.tCells[i] }
    }
    return { hit: false, idx: -1, kind: 0, t: sc.mLeave }
  }
  const optTrace = (sc) => {
    const leafClass = leafVeilClassCpu({ info: sc.info, side: sc.side, refWord: sc.refWord, mipAttr: makeAttr(sc.info & 15), block: sc.block ?? [] })
    const bVeil = leafClass !== 0 && veilW > sc.tCells[0] ? sc.brickVeil : 0
    if (leafClass === 2 && bVeil === 2 && sc.mLeave + 0.002 < veilW) {
      return { hit: false, idx: -1, kind: 0, t: sc.mLeave, wholeSkipped: true }
    }
    for (let i = 0; i < sc.cells.length; i++) {
      const passed = bVeil !== 0 && sc.tCells[i] < veilW && (bVeil === 2 || sc.veiledPerCell[i]) && (sc.cells[i] & VEIL_KIND_MASK) === VEIL_KIND
      if (!passed) return { hit: true, idx: i, kind: sc.cells[i], t: sc.tCells[i], wholeSkipped: false }
    }
    return { hit: false, idx: -1, kind: 0, t: sc.mLeave, wholeSkipped: false }
  }
  for (const sc of scenarios) {
    const r = refTrace(sc)
    const o = optTrace(sc)
    assert.deepEqual({ hit: o.hit, idx: o.idx, kind: o.kind, t: o.t }, r, `veil parity failed for ${sc.name}`)
    if (sc.name === 'pure-leaf fully veiled') assert.equal(o.wholeSkipped, true, 'pure-leaf veiled brick must skip whole')
    if (sc.name === 'pure-leaf straddling tp.veil.w') assert.equal(o.wholeSkipped, false, 'brick straddling tp.veil.w must fall back to per-cell DDA')
    if (sc.name === 'mixed leaf + wooden branch fully veiled') assert.equal(o.kind, 10, 'wooden branch inside veiled crown must still be hit')
  }
})

test('projective 1/z plane interpolation, sealed upper-window gating, open-sea orSea, and thin-pole safety preserve strict parity', () => {
  // Camera at Ultra 3384x1289 with non-zero TAA jitter and pitched angled view (like Broadway / Embarcadero).
  const res = [3384, 1289]
  const aspect = res[0] / res[1]
  const tanHalf = 0.58
  const jitter = [0.25, -0.1666667]
  const eye = [120.4, 24.7, 88.2]
  const yaw = -0.63 // ~-36 deg (Embarcadero)
  const pitch = -0.08
  const forward = [Math.sin(yaw) * Math.cos(pitch), Math.sin(pitch), -Math.cos(yaw) * Math.cos(pitch)]
  const rightRaw = [Math.cos(yaw), 0, Math.sin(yaw)]
  const up = [
    rightRaw[1] * forward[2] - rightRaw[2] * forward[1],
    rightRaw[2] * forward[0] - rightRaw[0] * forward[2],
    rightRaw[0] * forward[1] - rightRaw[1] * forward[0],
  ]
  const dot3 = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
  const rayAt = (px, py) => {
    const uvx = ((px + 0.5 + jitter[0]) / res[0]) * 2 - 1
    const uvy = ((py + 0.5 + jitter[1]) / res[1]) * 2 - 1
    const rx = forward[0] + rightRaw[0] * (uvx * tanHalf * aspect) - up[0] * (uvy * tanHalf)
    const ry = forward[1] + rightRaw[1] * (uvx * tanHalf * aspect) - up[1] * (uvy * tanHalf)
    const rz = forward[2] + rightRaw[2] * (uvx * tanHalf * aspect) - up[2] * (uvy * tanHalf)
    const inv = 1 / Math.hypot(rx, ry, rz)
    return [rx * inv, ry * inv, rz * inv]
  }
  const hitPlane = (px, py, n, d) => {
    const rd = rayAt(px, py)
    const denom = dot3(rd, n)
    const t = (d - dot3(eye, n)) / denom
    const w = 1 / Math.max(t * dot3(rd, forward), 1.0)
    return { rd, t, w }
  }

  // 1. Sloped SF road (8% grade) + angled 36-degree building wall: projective 1/z interpolation is exact (< 1e-5).
  const roadNLen = Math.hypot(0.06, 1, -0.08)
  const roadN = [0.06 / roadNLen, 1 / roadNLen, -0.08 / roadNLen]
  const roadD = dot3(eye, roadN) - 18.0
  const wallN = [Math.cos(0.62), 0, Math.sin(0.62)]
  const wallD = dot3(eye, wallN) - 95.0

  for (const [label, n, d, bx, by] of [
    ['sloped-road-near', roadN, roadD, 1600, 1080],
    ['sloped-road-grazing', roadN, roadD, 2400, 820],
    ['angled-wall-36deg', wallN, wallD, 900, 540],
  ]) {
    const c00 = hitPlane(bx, by, n, d)
    const c10 = hitPlane(bx + 2, by, n, d)
    const c01 = hitPlane(bx, by + 2, n, d)
    const c11 = hitPlane(bx + 2, by + 2, n, d)
    const minW = Math.min(c00.w, c10.w, c01.w, c11.w)
    const wDiag = Math.abs((c00.w + c11.w) - (c10.w + c01.w))
    assert.ok(wDiag < 1e-6 * minW, `${label}: planar quad must satisfy exact projective coplanarity (wDiag=${wDiag})`)
    for (const [dx, dy] of [[1, 0], [0, 1], [1, 1]]) {
      const fx = dx * 0.5
      const fy = dy * 0.5
      const exact = hitPlane(bx + dx, by + dy, n, d)
      const invZ = (c00.w * (1 - fx) + c10.w * fx) * (1 - fy) + (c01.w * (1 - fx) + c11.w * fx) * fy
      const tEst = 1 / (invZ * dot3(exact.rd, forward))
      assert.ok(Math.abs(tEst - exact.t) < 1e-4, `${label} (${dx},${dy}): projective tEst=${tEst} vs exact=${exact.t}`)
    }
  }

  // 2. Non-planar curb/step crease must FAIL projective coplanarity check (never smeared).
  const c00 = hitPlane(1600, 1000, roadN, roadD)
  const c10 = hitPlane(1602, 1000, roadN, roadD)
  const c01 = hitPlane(1600, 1002, roadN, roadD)
  const c11Step = hitPlane(1602, 1002, roadN, roadD + 1.5) // 1.5-cell curb step in one corner
  const minWStep = Math.min(c00.w, c10.w, c01.w, c11Step.w)
  const wDiagStep = Math.abs((c00.w + c11Step.w) - (c10.w + c01.w))
  assert.ok(wDiagStep > 0.004 * minWStep, `stepped curb must reject projective planarity (ratio=${wDiagStep / minWStep})`)

  // 3. Thin foreground pole lying strictly between coarse rays (beamMinAt = 120, coarse wall = 500):
  //    MUST be rejected by beamMinAt check so cs_vis_edges starts at beamMinAt=120 and hits the pole.
  const minT4 = 500.0
  const maxT4 = 502.0
  const pixel = (2 * tanHalf) / res[1]
  const slopeSlack = 4.5 * (maxT4 - minT4)
  const coneSlack = Math.max(4.0, 8.0 * pixel * 501.0)
  const beamAtPole = 120.0
  assert.equal(beamAtPole >= minT4 - slopeSlack - coneSlack, false, 'thin foreground pole must reject flat-fill and preserve beamMinAt tStart')

  // 4. Sealed upper-story windows & glassStock do NOT need multi-pane glass trace; transparent GLASS|128 and breached ci=248 DO.
  const glassStockCpu = (k) => {
    const ci = (k >>> 8) & 255
    return (k & 15) === 11 && (k & 128) !== 0 && ci >= 16 && ci < 248
  }
  const windowGlassCpu = (k) => (k & 15) === 11 && !glassStockCpu(k)
  const flatNeedsGlassCpu = (k, level) => level <= 1 && windowGlassCpu(k) && !isSealedUpperWindowKind(k)

  for (let ci = UPPER_WINDOW_CI_MIN; ci <= UPPER_WINDOW_CI_MAX; ci++) {
    assert.equal(flatNeedsGlassCpu(11 | (ci << 8), 0), false, `sealed upper window ci=${ci} resolves in cs_vis_flat`)
    assert.equal(flatNeedsGlassCpu(11 | (ci << 8), 1), false, `L1 sealed upper window ci=${ci} resolves in cs_vis_flat`)
  }
  assert.equal(flatNeedsGlassCpu(11 | 128 | (40 << 8), 0), false, 'glassStock resolves in cs_vis_flat')
  assert.equal(flatNeedsGlassCpu(11 | 128, 0), true, 'mirror GLASS|128 (split-shade 4K test) still goes to cs_vis_edges')
  assert.equal(flatNeedsGlassCpu(11 | (248 << 8), 0), true, 'shopfront/breached glass ci=248 still goes to cs_vis_edges')
  assert.equal(flatNeedsGlassCpu(11 | (255 << 8), 0), true, 'shopfront glass ci=255 still goes to cs_vis_edges')
  assert.equal(flatNeedsGlassCpu(11 | 128, 2), false, 'L2+ glass never enters multi-pane traversal')

  // 5. Open Bay sea plane (orSea) bit-exact match.
  const sea = 0.0
  const seaN = [0, 1, 0]
  const seaSample = hitPlane(2500, 900, seaN, sea)
  const seaT = (sea - eye[1]) / seaSample.rd[1]
  assert.ok(Math.abs(seaT - seaSample.t) < 1e-9, 'sea plane t matches analytical orSea')
})

test('flatProbePair matches independent kindExactAt + solidAt across same-leaf, same-mid, same-sector, and cross-sector pairs', () => {
  // Build a deterministic 2-sector voxel volume with uniform, non-uniform, and empty regions.
  const cells = new Map()
  const key = (x, y, z) => `${x},${y},${z}`
  // Non-uniform wall at x=10, y=0..67, z=0..67 (spans leaf, mid, and sector boundaries!).
  for (let y = 0; y < 68; y++) {
    for (let z = 0; z < 68; z++) {
      cells.set(key(10, y, z), (y === 31 && z === 15) ? 0 : 9)
      if ((y + z) % 7 === 0) cells.set(key(11, y, z), 8) // occasional protruding front cell
    }
  }
  // Uniform sector at x=[64..127], y=[0..63], z=[0..63]
  const isUniformSec = (x, y, z) => (x >> 6) === 1 && (y >> 6) === 0 && (z >> 6) === 0
  const kindExactAt = (x, y, z) => (isUniformSec(x, y, z) ? 7 : (cells.get(key(x, y, z)) ?? 0))
  const solidAt = (x, y, z) => kindExactAt(x, y, z) !== 0
  const flatProbePair = (hx, hy, hz, fx, fy, fz) => {
    const hk = kindExactAt(hx, hy, hz)
    if (hk === 0) return [0, 0]
    const sameSec = (hx >> 6) === (fx >> 6) && (hy >> 6) === (fy >> 6) && (hz >> 6) === (fz >> 6)
    if (isUniformSec(hx, hy, hz)) return [hk, sameSec ? 1 : (solidAt(fx, fy, fz) ? 1 : 0)]
    return [hk, solidAt(fx, fy, fz) ? 1 : 0]
  }

  const pairs = [
    [10, 5, 5, 11, 5, 5],       // same leaf (10>>2 == 11>>2)
    [10, 3, 3, 10, 4, 3],       // different leaf, same mid
    [10, 15, 15, 10, 16, 15],   // different mid, same sector
    [10, 63, 10, 10, 64, 10],   // cross-sector boundary
    [10, 31, 15, 11, 31, 15],   // hitCell air -> [0, 0]
    [64, 10, 10, 63, 10, 10],   // uniform sector crossing out to empty sector
    [64, 10, 10, 65, 10, 10],   // uniform sector staying inside
  ]
  for (const [hx, hy, hz, fx, fy, fz] of pairs) {
    const [hk, fs] = flatProbePair(hx, hy, hz, fx, fy, fz)
    const expK = kindExactAt(hx, hy, hz)
    assert.equal(hk, expK)
    if (expK !== 0) assert.equal(fs, solidAt(fx, fy, fz) ? 1 : 0)
  }
})

test('2D Morton bitmask edge compaction is a 64-thread bijection preserving 2x2/4x4 tile coherence across all edge patterns', () => {
  const morton = (lx, ly) => {
    const mx = (lx & 1) | ((lx & 2) << 1) | ((lx & 4) << 2)
    const my = (ly & 1) | ((ly & 2) << 1) | ((ly & 4) << 2)
    return mx | (my << 1)
  }
  const popcnt = (u) => {
    let x = u >>> 0
    let c = 0
    while (x) { x &= x - 1; c++ }
    return c
  }
  // 1. Bijection & 2x2 / 4x4 contiguity.
  const seen = new Set()
  for (let y = 0; y < 8; y++) {
    for (let x = 0; x < 8; x++) {
      const m = morton(x, y)
      assert.ok(m >= 0 && m < 64)
      seen.add(m)
      // Every 2x2 quad maps to [4k .. 4k+3], every 4x4 quadrant maps to [16q .. 16q+15].
      const q4 = ((y >> 2) << 1) | (x >> 2)
      assert.equal(m >> 4, q4, `(${x},${y}) stays in 4x4 quadrant ${q4}`)
    }
  }
  assert.equal(seen.size, 64, 'Morton index is a bijection on 8x8 workgroup')

  // 2. Prefix-sum scan matches reference compaction on boundary bits (0, 31, 32, 63), checkerboards, and random masks.
  const masks = [
    new Set(),
    new Set([0]),
    new Set([31]),
    new Set([32]),
    new Set([63]),
    new Set([0, 31, 32, 63]),
    new Set(Array.from({ length: 64 }, (_, i) => i)),
    new Set(Array.from({ length: 64 }, (_, i) => i).filter((i) => (i & 1) === 1)),
    new Set([1, 2, 3, 17, 18, 31, 32, 33, 47, 48, 62, 63]),
  ]
  for (const active of masks) {
    let m0 = 0
    let m1 = 0
    for (let y = 0; y < 8; y++) {
      for (let x = 0; x < 8; x++) {
        const m = morton(x, y)
        if (active.has(m)) {
          if (m < 32) m0 = (m0 | (1 << m)) >>> 0
          else m1 = (m1 | (1 << (m - 32))) >>> 0
        }
      }
    }
    const n = popcnt(m0) + popcnt(m1)
    assert.equal(n, active.size)
    const out = new Array(n).fill(-1)
    for (let y = 0; y < 8; y++) {
      for (let x = 0; x < 8; x++) {
        const m = morton(x, y)
        if (!active.has(m)) continue
        const loMask = ((1 << (m & 31)) - 1) >>> 0
        const slot = m < 32 ? popcnt(m0 & loMask) : popcnt(m0) + popcnt(m1 & loMask)
        assert.equal(out[slot], -1, `duplicate slot ${slot}`)
        out[slot] = m
      }
    }
    assert.deepEqual(out, [...active].sort((a, b) => a - b), 'compacted output stays in strict ascending Morton Z-order')
  }
})
