// Layer 1 CPU & Naga verification for engine/page/street-tree-view.ts (#2647, #2646).
// Validates GPU frustum + current-frame Reversed-Z Hi-Z occlusion culling (`cs_cull_trees` -> `drawIndirect`),
// zero-discard Early-Z opaque vs fading split, near/mid vs far L2 foliage pipelines, procedural PBR texture atlas
// bindings, species bark/foliage shading, FLAG_PLANTED tree-well gating, single-exit WGSL helpers, budgets, warmup,
// and teardown. Strictly zero imports from games/ or kits/.
//
//   node --test engine/test/street-tree-view.mjs
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { NEAR, viewProjection } from '../probe/gpu.ts'
import {
  buildStreetTreeTemplates,
  computeTreeInstanceBoundsCpu,
  createStreetTreeView,
  evalTreePackedLocalIrrCpu,
  packTreeLocalIrrCpu,
  STEM_FADE_SAFE_MARGIN,
  STREET_TREE_FINISH,
  STREET_TREE_UNIFORM_BYTES,
  streetTreeCullWgsl,
  streetTreeWgsl,
  testTreeInstanceVisibilityCpu,
  TREE_LOD_DISTANCES,
  TREE_VIEW_BUDGETS,
  warmStreetTreePipelines,
  writeTreeEyeRelativeVP,
} from '../page/street-tree-view.ts'
import { LOCAL_DIFFUSE_KNEE, LOCAL_DIFFUSE_SLOPE } from '../page/march-shade-wgsl.ts'
import { lobeMesh, palmMesh, stemMesh, TREE_SUB_KIND, VERTEX_WORDS, wellLeafMesh } from '../page/street-tree-mesh.ts'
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

/** Extracts the brace-delimited body of a named WGSL function. */
function extractWgslFnBody(wgsl, fnName) {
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
  return wgsl.slice(braceStart, end + 1)
}

/** Counts `return` statements inside a named WGSL function. */
function countReturnsInWgslFn(wgsl, fnName) {
  const body = extractWgslFnBody(wgsl, fnName)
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
    async createComputePipelineAsync(desc) {
      compiled.push({ label: desc?.label ?? '', cullMode: 'compute' })
      return { label: desc?.label ?? '', getBindGroupLayout: () => ({}) }
    },
    queue: {
      writeBuffer(buffer, offset, data, dataOffset, size) {
        if (failInstWrite && buffer.label === 'street-trees-inst') {
          throw new Error('simulated GPU instance upload failure')
        }
        const byteLength = typeof size === 'number'
          ? size * (data?.BYTES_PER_ELEMENT ?? 1)
          : (data?.byteLength ?? 0)
        const copy = (buffer.label === 'street-trees-reset-args' || buffer.label === 'street-trees-cull-u')
          ? new Uint32Array(
              data.buffer.slice(
                data.byteOffset + (dataOffset ?? 0) * (data.BYTES_PER_ELEMENT ?? 1),
                data.byteOffset + (dataOffset ?? 0) * (data.BYTES_PER_ELEMENT ?? 1) + byteLength,
              ),
            )
          : null
        writes.push({
          label: buffer.label,
          offset,
          byteLength,
          u32: copy,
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
  setVertexBuffer(slot, buf, offset = 0, size = undefined) {
    this.vertexBuffers.set(slot, { buf, offset, size })
  }
  draw(vertexCount, instanceCount = 1, firstVertex = 0, firstInstance = 0) {
    this.draws.push({
      indirect: false,
      pipeline: this.pipelines.at(-1)?.label ?? '',
      vertexCount,
      instanceCount,
      firstVertex,
      firstInstance,
    })
  }
  drawIndirect(buffer, indirectOffset = 0) {
    const vb1 = this.vertexBuffers.get(1)
    const vb2 = this.vertexBuffers.get(2)
    this.draws.push({
      indirect: true,
      pipeline: this.pipelines.at(-1)?.label ?? '',
      buffer,
      indirectOffset,
      visOffset: vb1?.offset ?? 0,
      visSize: vb1?.size ?? 0,
      irrOffset: vb2?.offset ?? 0,
      irrSize: vb2?.size ?? 0,
      irrBuf: vb2?.buf ?? null,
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

function populateAllFamiliesAcrossLods(tier, fallen, extraDistances = []) {
  const trees = new StreetTrees(tier, fallen)
  trees.update(250, 250)
  const baseDistances = tier === 'desktop' ? [120, 720, 1850] : [120, 720]
  const distances = [...baseDistances, ...extraDistances]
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

test('streetTreeWgsl & streetTreeCullWgsl validate cleanly with naga, enforce Early-Z zero-discard, and keep helpers single-exit', () => {
  const wgsl = streetTreeWgsl()
  const cullWgsl = streetTreeCullWgsl()
  assert.match(wgsl, /@vertex\s+fn\s+vs\b/)
  assert.match(wgsl, /@fragment\s+fn\s+fs_opaque\b/)
  assert.match(wgsl, /@fragment\s+fn\s+fs_opaque_vel\b/)
  assert.match(wgsl, /@fragment\s+fn\s+fs_opaque_fade\b/)
  assert.match(wgsl, /@fragment\s+fn\s+fs_opaque_fade_vel\b/)
  assert.match(wgsl, /@fragment\s+fn\s+fs_foliage\b/)
  assert.match(wgsl, /@fragment\s+fn\s+fs_foliage_vel\b/)
  assert.match(wgsl, /@fragment\s+fn\s+fs_foliage_far\b/)
  assert.match(wgsl, /@fragment\s+fn\s+fs_foliage_far_vel\b/)
  assert.match(cullWgsl, /@compute\s+@workgroup_size\(64,\s*1,\s*1\)\s+fn\s+cs_cull_trees\b/)
  assert.match(cullWgsl, /hizTestFrustum6\(/)
  assert.match(cullWgsl, /hizTestAabbVisible\(/)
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

  // Early-Z guarantee (#2646): DITHER=0 opaque entry points and evalOpaqueTreeColor MUST contain ZERO `discard`.
  for (const fn of ['evalOpaqueTreeColor', 'fs_opaque', 'fs_opaque_vel']) {
    const body = extractWgslFnBody(wgsl, fn).replace(/\/\/[^\n]*/g, '')
    assert.doesNotMatch(body, /\bdiscard\b/, `Early-Z opaque function ${fn} must contain ZERO discard statements`)
  }
  // Fading opaque entry points (DITHER=1) perform Bayer fade discard in outer dissolve band.
  for (const fn of ['fs_opaque_fade', 'fs_opaque_fade_vel']) {
    const body = extractWgslFnBody(wgsl, fn)
    assert.match(body, /treeShouldFadeDiscard\(/)
    assert.match(body, /\bdiscard\b/)
  }
  // Near/mid foliage discards transparent pixels BEFORE sampling treeNormRoughTex.
  {
    const body = extractWgslFnBody(wgsl, 'evalFoliageTreeColor')
    const discardIdx = body.indexOf('discard;')
    const normIdx = body.indexOf('treeNormRoughTex')
    assert.ok(discardIdx > 0 && normIdx > discardIdx, 'evalFoliageTreeColor must discard alpha-clipped fragments BEFORE sampling treeNormRoughTex')
  }
  // Far L2 foliage hoists sunlit() & surfaceSkySH() into @vertex and skips normRough + cotangent frame.
  {
    const body = extractWgslFnBody(wgsl, 'evalFarFoliageTreeColor').replace(/\/\/[^\n]*/g, '')
    assert.doesNotMatch(body, /\btreeNormRoughTex\b/, 'far L2 foliage must skip treeNormRoughTex fetch')
    assert.doesNotMatch(body, /\btreeCotangentFrame\b/, 'far L2 foliage must skip tangent frame build')
    assert.doesNotMatch(body, /\bsunlit\(/, 'far L2 foliage must use vertex-hoisted sunVis instead of per-fragment sunlit()')
    assert.doesNotMatch(body, /\bsurfaceSkySH\(/, 'far L2 foliage must use vertex-hoisted farSkySh instead of per-fragment surfaceSkySH()')
    assert.match(body, /treeShouldFadeDiscard\(/)
  }

  // Hoisted per-instance local irradiance (#2646): culled indirect path unpacks visIrr without looping localLights in @vertex;
  // direct fallback keeps localIrradiance() intact; cs_cull_trees packs visibleIrradiance only for surviving instances.
  {
    const vsBody = extractWgslFnBody(wgsl, 'vs').replace(/\/\/[^\n]*/g, '')
    assert.match(vsBody, /if\s*\(useInd\)\s*\{[\s\S]*?treeEvalPackedLocalIrr\(in\.visIrr,/)
    assert.match(vsBody, /\}\s*else\s+if\s*\(localLights\.info\.x\s*>\s*0u\s*&&\s*g\.day\s*<\s*0\.85\)\s*\{\s*lampIrr\s*=\s*localIrradiance\(/)
    const cullBody = extractWgslFnBody(cullWgsl, 'cs_cull_trees')
    assert.match(cullBody, /visibleIrradiance\[outIdx\]\s*=\s*treeCullLocalIrr\(/)
    const irrBody = extractWgslFnBody(cullWgsl, 'treeCullLocalIrr')
    assert.match(irrBody, /if\s*\(localLights\.info\.x\s*>\s*0u\s*&&\s*g\.day\s*<\s*0\.85\)/)
  }
  // Night & facing-away sunlit() gating (#2646): skip shadow-map taps at dusk/night and on back-facing opaque surfaces,
  // while keeping daytime foliage backlit translucency intact.
  {
    const opBody = extractWgslFnBody(wgsl, 'evalOpaqueTreeColor')
    assert.match(opBody, /g\.day\s*>\s*TREE_SUN_DAY_MIN\s*&&\s*sunPeak\s*>\s*TREE_SUN_PEAK_MIN\s*&&\s*ndl\s*>\s*0\.0/)
    const folBody = extractWgslFnBody(wgsl, 'evalFoliageTreeColor')
    assert.match(folBody, /let\s+needSun\s*=\s*select\(ndl\s*>\s*0\.0,\s*wrapNdl\s*>\s*0\.0\s*\|\|\s*g\.day\s*>\s*0\.02,\s*!isWellLeaf\)/)
    assert.match(folBody, /g\.day\s*>\s*TREE_SUN_DAY_MIN\s*&&\s*sunPeak\s*>\s*TREE_SUN_PEAK_MIN\s*&&\s*needSun/)
    const vsBody = extractWgslFnBody(wgsl, 'vs')
    assert.match(vsBody, /g\.day\s*>\s*TREE_SUN_DAY_MIN\s*&&\s*sunPeak\s*>\s*TREE_SUN_PEAK_MIN/)
  }

  for (const fn of [
    'treeTurned',
    'treeHash',
    'treeSrgbToLinear',
    'treeBayer4x4',
    'treeShouldFadeDiscard',
    'treeDecodeBaseColor',
    'treeCotangentFrame',
    'treeWindSway',
    'treeEvalPackedLocalIrr',
    'vs',
    'evalOpaqueTreeColor',
    'evalFoliageTreeColor',
    'evalFarFoliageTreeColor',
    'evalTreeVelocity',
    'fs_opaque',
    'fs_opaque_vel',
    'fs_opaque_fade',
    'fs_opaque_fade_vel',
    'fs_foliage',
    'fs_foliage_vel',
    'fs_foliage_far',
    'fs_foliage_far_vel',
  ]) {
    assert.equal(countReturnsInWgslFn(wgsl, fn), 1, `WGSL helper ${fn} must remain strictly single-exit`)
  }
  for (const fn of ['treeTurned', 'findTreeBucket', 'treeInstanceBounds', 'treeCullLocalIrr']) {
    assert.equal(countReturnsInWgslFn(cullWgsl, fn), 1, `Cull WGSL helper ${fn} must remain strictly single-exit`)
  }

  const naga = findNaga()
  assert.ok(naga, 'naga binary must be installed to validate street-tree WGSL')
  for (const [name, src] of [['street-trees.wgsl', wgsl], ['street-trees-cull.wgsl', cullWgsl]]) {
    const res = spawnSync(naga, ['--stdin-file-path', name], {
      input: src,
      encoding: 'utf8',
    })
    assert.equal(res.status, 0, `naga validation failed for ${name}:\n${res.stderr}\n${res.stdout}`)
  }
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
    const totalGpu = view.stats.totalBufferBytes + view.stats.veilBytes + view.stats.atlasBytes
    const totalCap = tier === 'phone' ? 1_600_000 : 5_500_000
    assert.ok(
      totalGpu <= totalCap,
      `${tier} total tree GPU bytes ${totalGpu} exceeds ${totalCap} cap (buf=${view.stats.totalBufferBytes}, veil=${view.stats.veilBytes}, atlas=${view.stats.atlasBytes})`,
    )

    const snap = getPipelineRegistrySnapshot(device)
    assert.equal(snap.byPhase.first5m, 9)
    assert.equal(snap.byPhase.lazy, 0)

    // Include outer fade-ring distance (2350 cells) on desktop so both settled (DITHER=0) and fading (DITHER=1) opaque draws run.
    const trees = populateAllFamiliesAcrossLods(tier, undefined, tier === 'desktop' ? [2350] : [])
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
      ['street-trees-opaque-vel', 'street-trees-opaque-fade-vel', 'street-trees-foliage-vel', 'street-trees-foliage-far-vel'],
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

    // Color-only path selects non-velocity specialized pipelines in front-to-back order.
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
      ['street-trees-opaque', 'street-trees-opaque-fade', 'street-trees-foliage', 'street-trees-foliage-far'],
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

test('warmStreetTreePipelines + warmDraw prewarm all nine pipelines with zero late compiles or cold draws', async (t) => {
  const prevPass = globalThis.GPURenderPassEncoder
  const prevCompute = globalThis.GPUComputePassEncoder
  const seenPipelines = []
  const seenCompute = []
  class WarmPass {
    setPipeline(p) { seenPipelines.push(p) }
    setBindGroup() {}
    setVertexBuffer() {}
    draw() {}
    end() {}
  }
  class WarmComputePass {
    setPipeline(p) { seenCompute.push(p) }
    setBindGroup() {}
    dispatchWorkgroups() {}
    end() {}
  }
  globalThis.GPURenderPassEncoder = WarmPass
  globalThis.GPUComputePassEncoder = WarmComputePass
  t.after(() => {
    globalThis.GPURenderPassEncoder = prevPass
    globalThis.GPUComputePassEncoder = prevCompute
  })

  const device = createStubDevice()
  await warmStreetTreePipelines(device, 'rg11b10ufloat')
  assert.equal(device.buffers.length, 0, 'pipeline-only warmup allocates zero GPU buffers')
  assert.equal(device.compiled.length, 9)
  assert.deepEqual(
    device.compiled.map((c) => [c.label, c.cullMode]),
    [
      ['street-trees-opaque', 'back'],
      ['street-trees-opaque-vel', 'back'],
      ['street-trees-opaque-fade', 'back'],
      ['street-trees-opaque-fade-vel', 'back'],
      ['street-trees-foliage', 'none'],
      ['street-trees-foliage-vel', 'none'],
      ['street-trees-foliage-far', 'none'],
      ['street-trees-foliage-far-vel', 'none'],
      ['street-trees-cull', 'compute'],
    ],
  )

  const view = await createStreetTreeView(device, 'rg11b10ufloat', { tier: 'phone' })
  assert.equal(device.compiled.length, 9, 'view reuses memoized pipelines')

  const encoder = {
    beginRenderPass: () => new WarmPass(),
    beginComputePass: () => new WarmComputePass(),
  }
  const ctx = { colorView: {}, velocityView: {}, depthView: {} }
  assert.equal(view.warmDraw(encoder, ctx, createStubWorld()), true)
  assert.equal(view.stats.instanceUploads, 0, 'warmDraw does not mutate live instance upload state')
  assert.equal(view.stats.drawn, 0)
  assert.deepEqual(
    new Set(seenPipelines.map((p) => p.label)),
    new Set([
      'street-trees-opaque',
      'street-trees-opaque-vel',
      'street-trees-opaque-fade',
      'street-trees-opaque-fade-vel',
      'street-trees-foliage',
      'street-trees-foliage-vel',
      'street-trees-foliage-far',
      'street-trees-foliage-far-vel',
    ]),
  )
  assert.deepEqual(seenCompute.map((p) => p.label), ['street-trees-cull'])

  markLoaderDismissed(device)
  // Recreating a view after loader dismiss compiles zero late pipelines.
  const view2 = await createStreetTreeView(device, 'rg11b10ufloat', { tier: 'phone' })
  assert.equal(device.compiled.length, 9)
  const postPass = new WarmPass()
  for (const p of seenPipelines.slice()) postPass.setPipeline(p)
  const postCompute = new WarmComputePass()
  for (const p of seenCompute.slice()) postCompute.setPipeline(p)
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

test('PBR surface finish, shared rain wetness, and compact 6+7+9 bind-group layouts hold', async () => {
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

  // Verify compact bind-group layouts: bgl0 = 6 (u, looks, albedoTex, normRoughTex, atlasSampler, instances),
  // bgl1 = 7 (world lighting), cullBgl = 9 (cullU, treeU, instances, hizTex, drawArgs, visIdx, visIrr, globals, localLights).
  const layouts = []
  const device = createStubDevice()
  device.createBindGroupLayout = (desc) => {
    layouts.push({ label: desc?.label ?? '', count: desc?.entries?.length ?? 0 })
    return { label: desc?.label ?? '' }
  }
  await warmStreetTreePipelines(device, 'rg11b10ufloat')
  assert.deepEqual(layouts, [
    { label: 'street-trees-own', count: 6 },
    { label: 'street-trees-world', count: 7 },
    { label: 'street-trees-cull', count: 9 },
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

/** Helper building a conservative Reversed-Z min-depth CPU Hi-Z pyramid from a mip-0 depth image. */
function buildCpuHiZPyramid(width, height, mip0) {
  const mips = [mip0]
  let w = width, h = height, prev = mip0
  while (w > 1 || h > 1) {
    const nw = Math.max(1, w >> 1), nh = Math.max(1, h >> 1)
    const next = new Float32Array(nw * nh)
    for (let y = 0; y < nh; y++) {
      for (let x = 0; x < nw; x++) {
        const x0 = Math.min(w - 1, x * 2), x1 = Math.min(w - 1, x * 2 + 1)
        const y0 = Math.min(h - 1, y * 2), y1 = Math.min(h - 1, y * 2 + 1)
        next[y * nw + x] = Math.min(
          prev[y0 * w + x0],
          prev[y0 * w + x1],
          prev[y1 * w + x0],
          prev[y1 * w + x1],
        )
      }
    }
    mips.push(next)
    w = nw; h = nh; prev = next
  }
  return { width, height, maxMip: mips.length - 1, mips }
}

test('frustum + current-frame Reversed-Z Hi-Z culling math matches VP, culls occluded/behind trees, and preserves partial canopies & fallback (#2646)', () => {
  // 1. Eye-relative VP matches probe/gpu viewProjection at origin across rotated views.
  const yaw = 0.73, pitch = -0.18
  const cp = Math.cos(pitch), sp = Math.sin(pitch)
  const sy = Math.sin(yaw), cy = Math.cos(yaw)
  const forward = [sy * cp, sp, -cy * cp]
  const right = [cy, 0, sy]
  const up = [-sy * sp, cp, cy * sp]
  const rotCam = { eye: [0, 0, 0], forward, right, up, tanHalf: 0.62 }
  const expectedVp = viewProjection(rotCam, 16 / 9, NEAR, 5000)
  const actualVp = new Float32Array(16)
  writeTreeEyeRelativeVP(actualVp, 0, rotCam, 16 / 9, NEAR)
  for (let i = 0; i < 16; i++) {
    assert.ok(Math.abs(actualVp[i] - expectedVp[i]) < 1e-6, `VP[${i}] mismatch: ${actualVp[i]} vs ${expectedVp[i]}`)
  }

  const cam = { eye: [250, 120, 250], forward: [0, 0, -1], right: [1, 0, 0], up: [0, 1, 0], tanHalf: 0.58 }
  const anchor = [250, 250]
  const aspect = 16 / 9
  const reach = 2600

  const makeLobe = (x, y, z, r = 24, clumpMask = 0xffffffff) => ({
    x, y, z, ex: r, ey: r, ez: r, clumpMask, meta: 2,
  })

  // 2. Behind camera -> frustum culled; side/far frustum -> culled; torn clumpMask == 0 -> torn culled.
  assert.equal(testTreeInstanceVisibilityCpu(makeLobe(0, 120, 400), 6, cam, anchor, aspect, reach).reason, 'frustum')
  assert.equal(testTreeInstanceVisibilityCpu(makeLobe(900, 120, -300), 6, cam, anchor, aspect, reach).reason, 'frustum')
  assert.equal(testTreeInstanceVisibilityCpu(makeLobe(0, 120, -3000), 19, cam, anchor, aspect, reach).reason, 'frustum')
  assert.equal(testTreeInstanceVisibilityCpu(makeLobe(0, 120, -400, 24, 0), 6, cam, anchor, aspect, reach).reason, 'torn')

  // 3. Visible tree in front of camera (no Hi-Z) -> kept.
  const ahead = makeLobe(0, 120, -800, 24)
  assert.equal(testTreeInstanceVisibilityCpu(ahead, 13, cam, anchor, aspect, reach, null).visible, true)

  // 4. Solid SF building wall at depth 350 across the entire screen (Reversed-Z z = NEAR / 350) occludes tree at depth 800.
  const fullWall = new Float32Array(64 * 32).fill(NEAR / 350)
  const hizWall = buildCpuHiZPyramid(64, 32, fullWall)
  const occluded = testTreeInstanceVisibilityCpu(ahead, 13, cam, anchor, aspect, reach, hizWall)
  assert.equal(occluded.visible, false, 'tree strictly behind solid city block is Hi-Z culled')
  assert.equal(occluded.reason, 'hiz')

  // 5. Fallback without Hi-Z keeps the frustum-visible tree, while still frustum-culling behind-camera trees.
  assert.equal(testTreeInstanceVisibilityCpu(ahead, 13, cam, anchor, aspect, reach, null).visible, true)
  assert.equal(testTreeInstanceVisibilityCpu(makeLobe(0, 120, 400), 6, cam, anchor, aspect, reach, null).reason, 'frustum')
  // Non-1 fineScale skips Hi-Z conservatively.
  assert.equal(testTreeInstanceVisibilityCpu(ahead, 13, cam, anchor, aspect, reach, hizWall, 0.5).visible, true)

  // 6. Tree in front of the wall (depth 200 < 350) stays visible.
  assert.equal(testTreeInstanceVisibilityCpu(makeLobe(0, 120, -200, 24), 6, cam, anchor, aspect, reach, hizWall).visible, true)

  // 7. Partially visible canopy peeking above a roofline (top half sky z=0, bottom half building z=NEAR/350) stays visible!
  const roofline = new Float32Array(64 * 32)
  for (let y = 0; y < 32; y++) roofline.fill(y < 16 ? 0 : NEAR / 350, y * 64, (y + 1) * 64)
  const hizRoof = buildCpuHiZPyramid(64, 32, roofline)
  assert.equal(
    testTreeInstanceVisibilityCpu(makeLobe(0, 118, -800, 28), 13, cam, anchor, aspect, reach, hizRoof).visible,
    true,
    'canopy peeking above roofline must NEVER be falsely occluded',
  )

  // 8. Near-plane straddling canopy is conservatively kept even against a close occluder.
  assert.equal(
    testTreeInstanceVisibilityCpu(makeLobe(0, 120, -15, 24), 6, cam, anchor, aspect, reach, hizWall).visible,
    true,
    'near-plane straddling tree must never be Hi-Z culled',
  )
})

test('computeTreeInstanceBoundsCpu strictly encloses all template vertices across species, LODs, slopes, and max wind sway (#2646)', () => {
  // Check broadleaf lobes (part 2, forms 0..4, LOD 0..2).
  const lobeForms = ['broadleaf', 'plane', 'ficus', 'gum', 'cypress']
  for (let form = 0; form < lobeForms.length; form++) {
    for (const lod of [0, 1, 2]) {
      const verts = lobeMesh(lobeForms[form], lod)
      const inst = { x: 40, y: 120, z: -200, ex: 34, ey: 28, ez: 32, clumpMask: 0xffffffff, meta: 2 | (form << 8) }
      const b = computeTreeInstanceBoundsCpu(inst, 6, [0, 0, 0])
      const maxSwayXZ = 2.8
      for (let i = 0; i < verts.length; i += VERTEX_WORDS) {
        const lx = verts[i], ly = verts[i + 1], lz = verts[i + 2]
        const rx = Math.hypot(lx * inst.ex, lz * inst.ez) + maxSwayXZ
        const py = inst.y + ly * inst.ey
        assert.ok(inst.x - rx >= b.min[0] && inst.x + rx <= b.max[0], `lobe form=${form} lod=${lod} XZ exceeds bounds`)
        assert.ok(py >= b.min[1] && py <= b.max[1], `lobe form=${form} lod=${lod} Y=${py} exceeds [${b.min[1]}, ${b.max[1]}]`)
      }
    }
  }
  // Check palm crowns (part 3, forms 5..6, LOD 0..2).
  const palmForms = [[5, 'fan'], [6, 'feather']]
  for (const [form, name] of palmForms) {
    for (const lod of [0, 1, 2]) {
      const verts = palmMesh(name, lod)
      const inst = { x: -20, y: 180, z: -300, ex: 22, ey: 16, ez: 22, clumpMask: 0xffffffff, meta: 3 | (form << 8) }
      const b = computeTreeInstanceBoundsCpu(inst, 11, [0, 0, 0])
      const palmMinY = Math.max(14.5, Math.max(inst.ex, inst.ez) * 0.66)
      const ex = Math.max(inst.ex, 18.5), ey = Math.max(inst.ey, palmMinY), ez = Math.max(inst.ez, 18.5)
      for (let i = 0; i < verts.length; i += VERTEX_WORDS) {
        const lx = verts[i], ly = verts[i + 1], lz = verts[i + 2]
        const r = Math.hypot(lx * ex, lz * ez) + 4.5
        const py = inst.y + ly * ey
        assert.ok(inst.x - r >= b.min[0] && inst.x + r <= b.max[0], `palm form=${form} lod=${lod} XZ exceeds bounds`)
        assert.ok(py - 2.0 >= b.min[1] && py + 1.5 <= b.max[1], `palm form=${form} lod=${lod} Y exceeds bounds`)
      }
    }
  }
  // Check stems + branches + steep 30% sloped concrete wells + scattered well leaves (part 1, LOD 0..2).
  const packWellSlope = (sx, sz, lift) => {
    const qx = Math.round(sx * 1024) & 0x3ff
    const qz = Math.round(sz * 1024) & 0x3ff
    const ql = Math.round(lift * 32) & 0x1ff
    return (qx | (qz << 10) | (ql << 20) | (1 << 29) | (1 << 30)) >>> 0
  }
  for (const [formName, form, bucketKind] of [['plane', 1, 0], ['cypress', 4, 2], ['broadleaf', 0, 4], ['feather', 6, 1]]) {
    const lod = bucketKind <= 1 ? 0 : bucketKind <= 3 ? 1 : 2
    const isPalm = form >= 5
    const meshes = [stemMesh(formName, lod), ...(lod === 0 ? [wellLeafMesh()] : [])]
    const wellSlopeX = 0.32, wellSlopeZ = -0.28, wellLift = 1.8
    const inst = {
      x: 10, y: 100, z: -150, ex: 2.2, ey: 58, ez: isPalm ? 4.5 : 1.5,
      clumpMask: packWellSlope(wellSlopeX, wellSlopeZ, wellLift),
      meta: 1 | (form << 8) | FLAG_PLANTED,
    }
    const b = computeTreeInstanceBoundsCpu(inst, bucketKind, [0, 0, 0])
    const palmGirth = form === 5 ? 0.88 : form === 6 ? 1.24 : 1.0
    const minTrunkR = form < 5 ? Math.min(2.75, Math.max(1.40, inst.ey * 0.021)) : Math.min(2.55, Math.max(1.35, inst.ey * 0.020))
    const effR = Math.max(inst.ex, minTrunkR) * palmGirth
    const wellHalf = Math.min(8.2, Math.max(6.2, Math.max(minTrunkR * 2.5, minTrunkR + 3.0)))
    for (const verts of meshes) {
      for (let i = 0; i < verts.length; i += VERTEX_WORDS) {
        let lx = verts[i], ly = verts[i + 1], lz = verts[i + 2]
        const subKind = Math.round(verts[i + 10])
        const aux = verts[i + 11]
        const isWell = subKind >= TREE_SUB_KIND.wellSoil
        if (isWell) {
          const sx = lx * wellHalf, sz = lz * wellHalf
          const rad = Math.hypot(sx, sz)
          const maxSlopeLift = rad * Math.hypot(wellSlopeX, wellSlopeZ) + wellLift
          const minSlopeLift = -rad * Math.hypot(wellSlopeX, wellSlopeZ) + wellLift
          assert.ok(inst.x - rad >= b.min[0] && inst.x + rad <= b.max[0], `well XZ exceeds bounds (bucket=${bucketKind})`)
          assert.ok(inst.y + ly + minSlopeLift >= b.min[1] && inst.y + ly + maxSlopeLift <= b.max[1], `well Y exceeds bounds (bucket=${bucketKind})`)
        } else {
          if (aux > 0.5) {
            const spread = form === 4 ? 1.32 : form === 1 ? 1.28 : 1.14
            const rise = form === 4 ? 0.66 : form === 1 ? 0.92 : 1.16
            lx = lx * spread + (form === 4 ? 0.95 : 0)
            ly = 0.44 + (ly - 0.44) * rise
            lz = lz * spread
          }
          const rad = Math.hypot(lx * effR, lz * effR) + Math.abs(inst.ez) + 1.0
          const py = inst.y + ly * inst.ey
          assert.ok(inst.x - rad >= b.min[0] && inst.x + rad <= b.max[0], `stem form=${form} bucket=${bucketKind} XZ exceeds bounds`)
          assert.ok(py >= b.min[1] && py <= b.max[1], `stem form=${form} bucket=${bucketKind} Y=${py} exceeds [${b.min[1]}, ${b.max[1]}]`)
        }
      }
    }
  }
})

test('dispatchCull encodes GPU compute culling into drawIndirect with firstInstance=0 and clean Hi-Z / frustum / direct fallbacks (#2646)', async () => {
  const device = createStubDevice()
  const view = await createStreetTreeView(device, 'rg11b10ufloat', { tier: 'desktop' })
  const trees = populateAllFamiliesAcrossLods('desktop', undefined, [2350])
  const world = createStubWorld(), target = createStubTarget(), cam = createStubView()

  assert.equal(view.prepare(target, cam, trees, world, 1.0, { prevView: cam, prevAspect: 16 / 9, ndcJitter: [0, 0], writeVelocity: true }), true)
  assert.equal(view.stats.cullActive, false)
  assert.equal(view.stats.hizActive, false)

  // Verify every draw arg template written to resetArgsBuffer strictly keeps firstInstance === 0 (baseline WebGPU).
  const resetWrite = device.writes.filter((w) => w.label === 'street-trees-reset-args').at(-1)
  assert.ok(resetWrite?.u32 && resetWrite.u32.length === view.stats.draws * 4)
  for (let i = 0; i < view.stats.draws; i++) {
    assert.ok(resetWrite.u32[i * 4 + 0] > 0, `draw ${i} vertexCount > 0`)
    assert.equal(resetWrite.u32[i * 4 + 1], 0, `draw ${i} reset instanceCount === 0`)
    assert.equal(resetWrite.u32[i * 4 + 3], 0, `draw ${i} firstInstance === 0 (no indirect-first-instance required)`)
  }

  // Run dispatchCull with a Hi-Z snapshot -> compute pass + copyBufferToBuffer + indirect record.
  const copies = []
  const dispatches = []
  const mockEncoder = {
    copyBufferToBuffer(src, srcOff, dst, dstOff, size) { copies.push({ src: src.label, dst: dst.label, size }) },
    beginComputePass(desc) {
      let pipe = '', bg = null
      return {
        setPipeline(p) { pipe = p.label },
        setBindGroup(_slot, g) { bg = g },
        dispatchWorkgroups(x, y = 1, z = 1) { dispatches.push({ label: desc.label, pipe, bg, x, y, z }) },
        end() {},
      }
    },
  }
  const hizSnap = { view: { label: 'hiz-live' }, width: 512, height: 256, mipCount: 10, maxMip: 9 }
  assert.equal(view.dispatchCull(mockEncoder, hizSnap), true)
  assert.equal(view.stats.cullActive, true)
  assert.equal(view.stats.hizActive, true)
  assert.equal(copies.length, 1)
  assert.equal(copies[0].src, 'street-trees-reset-args')
  assert.equal(copies[0].dst, 'street-trees-draw-args')
  assert.equal(copies[0].size, view.stats.draws * 16)
  assert.equal(dispatches.length, 1)
  assert.equal(dispatches[0].pipe, 'street-trees-cull')
  assert.equal(dispatches[0].x, Math.ceil(view.stats.drawn / 64))
  assert.equal(dispatches[0].bg.entries[3].resource.label, 'hiz-live')
  assert.equal(dispatches[0].bg.entries[6].resource.buffer.label, 'street-trees-vis-irr')
  assert.equal(dispatches[0].bg.entries[7].resource.buffer.label, 'globals')
  assert.equal(dispatches[0].bg.entries[8].resource.buffer.label, 'localLights')

  const indPass = new RecordingPass()
  view.record(indPass)
  assert.equal(indPass.draws.length, view.stats.draws)
  assert.ok(
    indPass.draws.every(
      (d) =>
        d.indirect &&
        d.buffer.label === 'street-trees-draw-args' &&
        d.visSize > 0 &&
        d.irrBuf?.label === 'street-trees-vis-irr' &&
        d.irrOffset === d.visOffset * 4 &&
        d.irrSize === d.visSize * 4,
    ),
    'indirect draws bind per-bucket visibleIndices (slot 1) and visibleIrradiance (slot 2) in lockstep',
  )
  assert.deepEqual(
    indPass.pipelines.map((p) => p.label),
    ['street-trees-opaque-vel', 'street-trees-opaque-fade-vel', 'street-trees-foliage-vel', 'street-trees-foliage-far-vel'],
  )

  // Fallback without Hi-Z (null) keeps GPU frustum culling active and binds dummy 1x1 zero Hi-Z view.
  assert.equal(view.dispatchCull(mockEncoder, null), true)
  assert.equal(view.stats.cullActive, true)
  assert.equal(view.stats.hizActive, false)
  assert.equal(dispatches.at(-1).bg.entries[3].resource.label, 'street-trees-dummy-hiz')

  // Next prepare without dispatchCull reverts cleanly to direct pass.draw().
  assert.equal(view.prepare(target, cam, trees, world, 1.032), true)
  assert.equal(view.stats.cullActive, false)
  const dirPass = new RecordingPass()
  view.record(dirPass)
  assert.ok(dirPass.draws.every((d) => !d.indirect))

  view.destroy()
})

test('tightened LOD cutoffs, hedge fast-stepdown, and Early-Z settled vs fading stem split hold (#2646)', async () => {
  assert.deepEqual(TREE_LOD_DISTANCES.desktop, [450, 1000])
  assert.deepEqual(TREE_LOD_DISTANCES.phone, [400, 400])
  assert.equal(STEM_FADE_SAFE_MARGIN, 260)

  const device = createStubDevice()
  const view = await createStreetTreeView(device, 'rg11b10ufloat', { tier: 'desktop' })
  const world = createStubWorld(), target = createStubTarget(), cam = createStubView()

  // Compare a regular broadleaf (form 0) vs a small sidewalk hedge (form 7) at 320 cells (32 m):
  // regular tree stays L0 (<= 450), while hedge steps down to L1 (> 220) with fewer vertices and 0 extra draws.
  const makeSingleTree = (form, dist) => {
    const trees = new StreetTrees('desktop')
    trees.update(250, 250)
    const x = 250 + dist, z = 250
    const key = `${Math.floor(x / 500) * 500}_${Math.floor(z / 500) * 500}`
    let ask
    while ((ask = trees.nextRequest())) {
      const recs = `${ask.x}_${ask.z}` === key ? [makeRecord(1, x, z, 2, form)] : []
      trees.hear({ kind: 'trees', id: ask.id, words: Int32Array.from(recs.flat()) })
    }
    return trees
  }
  const tree32m = makeSingleTree(0, 320)
  const hedge32m = makeSingleTree(7, 320)
  assert.equal(view.prepare(target, cam, tree32m, world, 0.1), true)
  const treeVerts = view.stats.vertices
  const treeDraws = view.stats.draws
  assert.equal(view.prepare(target, cam, hedge32m, world, 0.2), true)
  const hedgeVerts = view.stats.vertices
  const hedgeDraws = view.stats.draws
  assert.ok(hedgeVerts < treeVerts, `hedge at 32 m (${hedgeVerts} verts) must step down below full broadleaf L0 (${treeVerts} verts)`)
  assert.equal(hedgeDraws, treeDraws, 'hedge fast-stepdown must add zero extra draw calls')

  // Settled stem at 1850 uses DITHER=0 street-trees-opaque; fading stem at 2350 uses DITHER=1 street-trees-opaque-fade.
  const makeStem = (dist) => {
    const trees = new StreetTrees('desktop')
    trees.update(250, 250)
    const x = 250 + dist, z = 250
    const key = `${Math.floor(x / 500) * 500}_${Math.floor(z / 500) * 500}`
    let ask
    while ((ask = trees.nextRequest())) {
      const recs = `${ask.x}_${ask.z}` === key ? [makeRecord(1, x, z, 1, 0)] : []
      trees.hear({ kind: 'trees', id: ask.id, words: Int32Array.from(recs.flat()) })
    }
    return trees
  }
  assert.equal(view.prepare(target, cam, makeStem(1850), world, 0.3), true)
  const settledPass = new RecordingPass()
  view.record(settledPass)
  assert.deepEqual(settledPass.pipelines.map((p) => p.label), ['street-trees-opaque'])

  assert.equal(view.prepare(target, cam, makeStem(2350), world, 0.4), true)
  const fadePass = new RecordingPass()
  view.record(fadePass)
  assert.deepEqual(fadePass.pipelines.map((p) => p.label), ['street-trees-opaque-fade'])

  view.destroy()
})

test('hoisted per-instance local irradiance preserves directional parity, 2-point vertical falloff, symmetry, and daytime skip (#2646)', () => {
  const bMin = [-20, 0, -20]
  const bMax = [20, 60, 20]
  const eye = [0, 0, 0]

  // 1. Single omni streetlamp at (+80, 30, 0): matches direct Lambertian localIrradiance across normals.
  const lampEast = {
    pos: [80, 30, 0],
    range: 250,
    dir: [0, -1, 0],
    cosOuter: -2.0,
    color: [0.6, 0.42, 0.2],
    invConeSpan: 1,
    invDHalf2: 1 / (90 * 90),
    beamFocus: 0,
  }
  const packedEast = packTreeLocalIrrCpu(bMin, bMax, false, eye, 1, 0.003, [lampEast])
  const d2 = 80 * 80
  const norm2 = d2 / (lampEast.range * lampEast.range)
  const win = 1 - norm2 * norm2
  const att = (win * win) / (1 + d2 * lampEast.invDHalf2)
  const directRgb = lampEast.color.map((c) => c * att)
  const peak = 0.95 * Math.max(...directRgb)
  const directKnee = directRgb.map((c) => c / (1 + Math.max(peak - LOCAL_DIFFUSE_KNEE, 0) * LOCAL_DIFFUSE_SLOPE))

  // Facing +X sees full lamp irradiance; facing -X sees 0; facing 60 deg away sees cos(60)=0.5.
  const litFace = evalTreePackedLocalIrrCpu(packedEast, [1, 0, 0], 0.5)
  const backFace = evalTreePackedLocalIrrCpu(packedEast, [-1, 0, 0], 0.5)
  const angleFace = evalTreePackedLocalIrrCpu(packedEast, [0.5, Math.sqrt(0.75), 0], 0.5)
  for (let c = 0; c < 3; c++) {
    assert.ok(Math.abs(litFace[c] - directKnee[c]) < 0.015, `channel ${c} facing lamp parity: ${litFace[c]} vs ${directKnee[c]}`)
    assert.ok(backFace[c] < 1e-4, `channel ${c} facing away from single lamp stays shaded (${backFace[c]})`)
    assert.ok(Math.abs(angleFace[c] - directKnee[c] * 0.5) < 0.015, `channel ${c} 60-deg angle parity`)
  }

  // 2. Vertical 2-point falloff: low headlight brightens tree-well/base (h=0) far more than top crown (h=1);
  //    high overhead streetlamp brightens upper crown (h=1) more than base (h=0).
  const lowHeadlight = { ...lampEast, pos: [25, 6, 0], range: 120, invDHalf2: 1 / (30 * 30) }
  const packedLow = packTreeLocalIrrCpu(bMin, bMax, true, eye, 1, 0.003, [lowHeadlight])
  const baseFromLow = evalTreePackedLocalIrrCpu(packedLow, [1, 0, 0], 0.0)
  const topFromLow = evalTreePackedLocalIrrCpu(packedLow, [1, 0, 0], 1.0)
  assert.ok(baseFromLow[0] > topFromLow[0] * 1.5, `low headlight must light trunk base (${baseFromLow[0]}) brighter than top (${topFromLow[0]})`)

  const highLamp = { ...lampEast, pos: [25, 62, 0], range: 120, invDHalf2: 1 / (30 * 30) }
  const packedHigh = packTreeLocalIrrCpu(bMin, bMax, true, eye, 1, 0.003, [highLamp])
  const baseFromHigh = evalTreePackedLocalIrrCpu(packedHigh, [1, 0, 0], 0.0)
  const topFromHigh = evalTreePackedLocalIrrCpu(packedHigh, [1, 0, 0], 1.0)
  assert.ok(topFromHigh[0] > baseFromHigh[0] * 1.5, `high streetlamp must light upper trunk (${topFromHigh[0]}) brighter than base (${baseFromHigh[0]})`)

  // 3. Opposite symmetric streetlamps (+X and -X) collapse to isotropic wrap=0.5 (both sides equally lit).
  const lampWest = { ...lampEast, pos: [-80, 30, 0] }
  const packedSym = packTreeLocalIrrCpu(bMin, bMax, false, eye, 1, 0.003, [lampEast, lampWest])
  const symEast = evalTreePackedLocalIrrCpu(packedSym, [1, 0, 0], 0.5)
  const symWest = evalTreePackedLocalIrrCpu(packedSym, [-1, 0, 0], 0.5)
  assert.ok(symEast[0] > 0.05 && Math.abs(symEast[0] - symWest[0]) < 1e-6, 'symmetric lamps light both sides equally')

  // 4. Daytime (day >= 0.85) skips local irradiance completely (exact 0).
  const packedDay = packTreeLocalIrrCpu(bMin, bMax, false, eye, 1, 0.9, [lampEast])
  assert.deepEqual(packedDay.irr, [0, 0, 0])
  assert.deepEqual(evalTreePackedLocalIrrCpu(packedDay, [1, 0, 0], 0.5), [0, 0, 0])
})
