// Layer 1 CPU & Naga checks of the tree veil (#2647, Slice A5): page/tree-veil.ts, the looks that read it, the march's
// binding of it, and the order street-tree-view.ts keeps between it and the instances.
// Strictly zero imports from games/ or kits/, no core and no GPU.
//
//   node --test engine/test/tree-veil.mjs
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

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

const { createTreeVeil, isVeiledCell, treeVeilColumns, VEIL_SIDE } = await import('../page/tree-veil.ts')
const { VEIL_Y_BIAS, marchTraceCoreWgsl } = await import('../page/march-trace/core.ts')
const { TRACE_PARAMS_BYTES, TRACE_PARAMS_VEIL_AT } = await import('../page/march-trace/common.ts')
const { visCode, visPodiumCode } = await import('../page/march-trace/vis.ts')
const { sunCode } = await import('../page/march-trace/sun.ts')
const { beamCode } = await import('../page/march-trace/vis.ts')
const { reflCode } = await import('../page/march-trace/refl.ts')
const { GLOBALS, HANDOVER, EDITED, GLASS, lightWgsl, AIR, NOISE, sunlitText } = await import('../page/march/wgsl-lib.ts')
const { LANDMARK_LIGHT } = await import('../page/march/materials.ts')
const { PANE_LIGHT, LIT_LETTERS, EDITS, TRIES, THROUGH, PANES, SHADOWS, MIRRORS } = await import('../page/march/config.ts')
const { marcher } = await import('../page/march.ts')
const { createStreetTreeView } = await import('../page/street-tree-view.ts')
const { FallenTrees, FELL_TREE } = await import('../page/fallen-trees.ts')
const { StreetTrees, TREE_BUDGETS, TREE_FADE, TREE_STRIDE } = await import('../page/street-trees.ts')
const { initPipelineRegistry } = await import('../page/pipeline-registry.ts')

/** A device that keeps what is written to its textures (four bytes a texel) and buffers, in order. */
function makeStubDevice() {
  const log = [], textures = [], layouts = [], passes = []
  const device = {
    features: new Set(['shader-f16', 'rg11b10ufloat-renderable']),
    limits: {
      minUniformBufferOffsetAlignment: 256, maxStorageBufferBindingSize: 1 << 28, maxBufferSize: 1 << 28,
      maxTextureDimension2D: 8192, maxTextureDimension3D: 2048, maxStorageTexturesPerShaderStage: 4,
    },
    lost: new Promise(() => {}),
    pushErrorScope() {},
    popErrorScope: async () => null,
    createShaderModule: ({ label }) => ({ label, async getCompilationInfo() { return { messages: [] } } }),
    createBuffer: (desc = {}) => ({
      label: desc.label ?? '', size: desc.size ?? 64, destroy() {},
      getMappedRange: () => new ArrayBuffer(desc.size ?? 64), unmap() {}, mapAsync: async () => {},
    }),
    createTexture(desc = {}) {
      const [width, height = 1] = Array.isArray(desc.size) ? desc.size : [desc.size?.width ?? 1, desc.size?.height ?? 1]
      const texture = {
        label: desc.label ?? '', format: desc.format, usage: desc.usage, width, height, destroyed: false,
        texels: desc.format === 'rg16uint' ? new Uint32Array(width * height) : null,
        createView: () => ({ texture }),
        destroy() { this.destroyed = true },
      }
      textures.push(texture)
      return texture
    },
    createSampler: () => ({}),
    createBindGroupLayout(desc) { layouts.push(desc); return desc },
    createPipelineLayout: (desc) => desc,
    createBindGroup: (desc) => desc,
    createRenderPipelineAsync: async (desc) => ({ ...desc }),
    createRenderPipeline: (desc) => ({ ...desc }),
    createComputePipelineAsync: async (desc) => ({ ...desc }),
    createComputePipeline: (desc) => ({ ...desc }),
    createCommandEncoder: () => ({
      beginRenderPass: () => ({ setViewport() {}, setScissorRect() {}, setPipeline() {}, setBindGroup() {}, draw() {}, end() {} }),
      beginComputePass(desc) {
        const run = { label: desc?.label ?? '', groups: [] }
        passes.push(run)
        return { setPipeline() {}, setBindGroup(i, group) { run.groups[i] = group }, dispatchWorkgroups() {}, dispatchWorkgroupsIndirect() {}, end() {} }
      },
      copyBufferToBuffer() {}, copyTextureToTexture() {}, finish: () => ({}),
    }),
    queue: {
      writeBuffer(buffer, offset, data) {
        const words = data instanceof ArrayBuffer ? new Int32Array(data.slice(0)) : new Int32Array(data.buffer.slice(data.byteOffset, data.byteOffset + (data.byteLength & ~3)))
        device.onWrite?.(buffer)
        log.push({ at: 'buffer', label: buffer.label, offset, words })
      },
      writeTexture({ texture, origin = [0, 0] }, data, { offset = 0, bytesPerRow }, size) {
        const [w, h = 1] = size
        if (texture.texels) {
          const from = new Uint32Array(data.buffer, data.byteOffset, data.byteLength / 4)
          assert.ok(origin[0] + w <= texture.width && origin[1] + h <= texture.height, 'a write stays inside the texture')
          for (let y = 0; y < h; y++) {
            for (let x = 0; x < w; x++) texture.texels[(origin[1] + y) * texture.width + origin[0] + x] = from[offset / 4 + y * bytesPerRow / 4 + x]
          }
        }
        log.push({ at: 'texture', label: texture.label, texels: w * h })
      },
      submit() {},
      onSubmittedWorkDone: async () => {},
    },
  }
  return { device, log, textures, layouts, passes, veil: () => textures.find((t) => t.label === 'tree-veil') }
}

const DESKTOP_REACH = TREE_BUDGETS.desktop.reach - TREE_FADE
const span = (foot, top) => ((foot + VEIL_Y_BIAS) | ((top + VEIL_Y_BIAS) << 16)) >>> 0
/** A tile's columns: every texel of a rectangle, with one span. */
const block = (x, z, w, h, foot = 40, top = 90) => ({ x, z, w, h, spans: new Uint32Array(w * h).fill(span(foot, top)) })
/** What the GPU holds is what the CPU answers, over the whole window; and how many texels veil something. */
function assertUploaded(stub, veil) {
  const [ox, oz, side] = veil.uniformWords(1)
  const { texels } = stub.veil()
  let set = 0
  for (let tz = oz; tz < oz + side; tz++) {
    for (let tx = ox; tx < ox + side; tx++) {
      const held = texels[(((tz % side) + side) % side) * side + (((tx % side) + side) % side)]
      if (held !== veil.spanAt(tx, tz)) assert.fail(`texel ${tx}, ${tz}: GPU ${held}, CPU ${veil.spanAt(tx, tz)}`)
      if (held) set++
    }
  }
  return set
}

test('memory: 1.08 MB on a desktop, 0.23 MB on a phone, one rg16uint texture and nothing else', () => {
  for (const [tier, cap] of [['desktop', 1_081_600], ['phone', 230_400]]) {
    const stub = makeStubDevice()
    const veil = createTreeVeil(stub.device, { tier, reach: TREE_BUDGETS[tier].reach - TREE_FADE })
    assert.equal(veil.bytes, cap)
    assert.equal(stub.textures.length, 1)
    const { width, height, format, usage } = stub.veil()
    assert.deepEqual([width, height, format, usage], [VEIL_SIDE[tier], VEIL_SIDE[tier], 'rg16uint', GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST])
    // The window must hold every column a look may pass, whichever way the eye lies off its middle.
    veil.setOrigin(0, 0)
    const [ox, , side, reach] = veil.uniformWords(1)
    assert.equal(reach, TREE_BUDGETS[tier].reach - TREE_FADE, 'no nearer than the meshes are drawn whole')
    for (const eye of [-39, 39]) assert.ok(eye - reach >= ox * 10 && eye + reach < (ox + side) * 10, `${tier}: eye at ${eye}`)
    veil.destroy()
    assert.ok(stub.veil().destroyed)
    assert.equal(veil.uniformWords(1)[3], 0, 'a destroyed veil passes nothing')
  }
})

test('the ring scrolls: newly exposed columns hold nothing stale, tiles come back, and a still eye uploads nothing', () => {
  const stub = makeStubDevice(), { device } = stub
  const veil = createTreeVeil(device, { tier: 'phone', reach: 900 })
  assert.equal(veil.spanAt(0, 0), 0)
  assert.equal(veil.uniformWords(1)[3], 0, 'off before it has a place')
  veil.setOrigin(0, 0)
  assert.equal(veil.upload(device.queue), false, 'an empty veil is the texture as made')
  veil.stampTile('a', block(-118, -118, 6, 6))
  veil.stampTile('b', block(20, -3, 5, 7))
  assert.equal(veil.upload(device.queue), true)
  assert.equal(assertUploaded(stub, veil), 36 + 35)

  const writes = stub.log.length
  for (let i = 0; i < 20; i++) {
    veil.setOrigin(i % 30, -(i % 30))
    assert.equal(veil.upload(device.queue), false)
  }
  assert.equal(stub.log.length, writes, 'within a step nothing is written')
  assert.equal(veil.uniformWords(1), veil.uniformWords(1), 'one array, kept')

  // One step east and south: tile a's columns leave by the low side, and theirs in the ring are the new high ones.
  veil.setOrigin(80, 80)
  veil.upload(device.queue)
  const [ox, oz, side] = veil.uniformWords(1)
  assert.deepEqual([ox, oz], [8 - 120, 8 - 120])
  assert.equal(assertUploaded(stub, veil), 35, 'no stale crown where the ring wraps')
  assert.equal(veil.spanAt(-118 + side, -118 + side), 0)
  const scrolled = stub.log.slice(writes).reduce((sum, w) => sum + w.texels, 0)
  assert.ok(scrolled <= 2 * 8 * side, `a step writes the strips it exposed at most (${scrolled} texels)`)

  // Back again, by steps, by a jump of a whole window, and across zero.
  for (const [x, z, want] of [[0, 0, 71], [40_000, -52_000, 0], [-3, 2, 71], [160, 0, 35], [-160, -160, 71]]) {
    veil.setOrigin(x, z)
    veil.upload(device.queue)
    assert.equal(assertUploaded(stub, veil), want, `eye at ${x}, ${z}`)
  }
})

test('tiles that share columns: one is cleared without baring or keeping the other', () => {
  const stub = makeStubDevice(), { device } = stub
  const veil = createTreeVeil(device, { tier: 'phone', reach: 900 })
  veil.setOrigin(0, 0)
  veil.stampTile('west', block(-5, 0, 10, 4, 40, 90))
  veil.stampTile('east', block(3, 0, 10, 4, 60, 120))
  assert.equal(veil.spanAt(4, 1), span(40, 120), 'the two joined')
  veil.clearTile('west')
  assert.equal(veil.spanAt(4, 1), span(60, 120), "the other's own span, not the two joined")
  assert.equal(veil.spanAt(-4, 1), 0)
  veil.stampTile('east', block(6, 0, 3, 4, 60, 120))
  assert.equal(veil.spanAt(4, 1), 0, 'a tile stamped again is what it now says')
  veil.clearTile('nobody')
  veil.upload(device.queue)
  assert.equal(assertUploaded(stub, veil), 12)
  veil.clearTile('east')
  veil.upload(device.queue)
  assert.equal(assertUploaded(stub, veil), 0)
})

test('isVeiledCell: both ends of the span, heights under zero, negative columns, and coarser boxes', () => {
  const { device } = makeStubDevice()
  const veil = createTreeVeil(device, { tier: 'phone', reach: 900 })
  veil.setOrigin(0, 0)
  veil.stampTile('a', block(-1, -1, 1, 1, -12, 7))
  for (const [x, y, z, want] of [
    [-1, -12, -1, true], [-10, 7, -10, true], [-1, 8, -1, false], [-1, -13, -1, false],
    [0, 0, -1, false], [-1, 0, 0, false], [-11, 0, -1, false], [5000, 0, 0, false],
  ]) assert.equal(isVeiledCell(veil, x, y, z), want, `${x}, ${y}, ${z}`)
  // Cells of 8: the column over the middle, and any overlap in height.
  assert.equal(isVeiledCell(veil, -1, 0, -1, 3), true)
  assert.equal(isVeiledCell(veil, -1, 1, -1, 3), false)
  assert.equal(isVeiledCell(veil, -1, -2, -1, 3), true)
  assert.equal(isVeiledCell(veil, -1, -3, -1, 3), false)
  // As far up and down as a u16 goes, a crown is held at the end and never becomes no crown.
  veil.stampTile('a', { x: 0, z: 0, w: 1, h: 1, spans: Uint32Array.of(span(-VEIL_Y_BIAS, VEIL_Y_BIAS - 1)) })
  assert.ok(isVeiledCell(veil, 0, 0, 0))
})

const SCALE = 32
/** One TreeWire record; part 1 stem, 2 lobe, 3 palm crown. */
const record = (id, x, z, { part = 2, form = 0, index = 0, rx = 20, rz = 20, foot = 60, top = 95, yaw = 0 } = {}) => [
  id, part | (form << 8) | (index << 16), x * SCALE, 80 * SCALE, z * SCALE, rx * SCALE, 18 * SCALE, rz * SCALE,
  yaw, (id * 2654435761) | 0, (13 | (81 << 8)) | ((10 | (45 << 8)) << 16), (top << 16) | (foot & 0xffff),
]

test('treeVeilColumns: crowns alone, only the kept ones, turned as the mesh is', () => {
  const words = Int32Array.from([
    ...record(1, 100, 100, { part: 1, rx: 3, rz: 3 }), ...record(1, 100, 100, { rx: 40, rz: 10, yaw: 16384 }), ...record(2, 400, 100),
  ])
  assert.equal(treeVeilColumns(words, [1, 0, 0]), null, 'a stem alone veils nothing')
  assert.equal(treeVeilColumns(words, [0, 0, 0]), null)
  const one = treeVeilColumns(words, [1, 1, 0])
  const at = (c, x, z) => (x >= c.x && x < c.x + c.w && z >= c.z && z < c.z + c.h ? c.spans[(z - c.z) * c.w + x - c.x] : 0)
  assert.equal(at(one, 10, 10), span(58, 97))
  assert.ok(at(one, 10, 13) && at(one, 9, 6), 'long side turned a quarter, along z')
  assert.ok(!at(one, 13, 10) && !at(one, 6, 10), 'and not along x')
  assert.equal(at(one, 40, 10), 0)
  assert.ok(at(treeVeilColumns(words, [1, 1, 1]), 40, 10))
})

test('treeVeilColumns: drooping palm fronds and broadleaf texel diagonals are veiled while shrubs stay exact', () => {
  // Feather palm with reach=28, bud_rise=20, foot=140, top=185 (bay/detail.rs draws fronds out to 1.16*28+2 and down to ~135)
  const palmRec = [
    10, 3 | (6 << 8), 200 * SCALE, 160 * SCALE, 200 * SCALE, 28 * SCALE, 20 * SCALE, 28 * SCALE,
    0, 12345, (13 | (81 << 8)) | ((10 | (45 << 8)) << 16), (185 << 16) | (140 & 0xffff),
  ]
  const shrubRec = record(11, 500, 500, { part: 2, form: 7, rx: 10, rz: 10, foot: 12, top: 24 })
  const cols = treeVeilColumns(Int32Array.from([...palmRec, ...shrubRec]), [1, 1])
  const at = (c, x, z) => (x >= c.x && x < c.x + c.w && z >= c.z && z < c.z + c.h ? c.spans[(z - c.z) * c.w + x - c.x] : 0)
  const palmSpan = at(cols, 20, 20)
  assert.equal(palmSpan, span(134, 188), 'palm veil covers drooping frond tips below wire.foot')
  // Outer diagonal texel at (23, 22) has center (235, 225), dist = hypot(35, 25) = 43.0 <= 28*1.20+10 = 43.6
  assert.equal(at(cols, 23, 22), palmSpan, 'palm veil covers diagonal texels holding outer drooping frond voxels')
  assert.equal(at(cols, 50, 50), span(12, 24), 'hedges/shrubs keep exact [foot, top] span')
})

/** The part of a World's edit log the veil reads. */
function editLog() {
  const edits = []
  return {
    edits,
    get editCount() { return edits.length },
    done: () => edits,
    editsSince: (seq) => edits.slice(seq),
    put(...words) { edits.push({ words: Int32Array.from(words) }) },
  }
}
const LEAVES = 13 | (81 << 8), CLOTH = 13 | 128, STONE = 2

test("leaves put there by hand open their column, for good, and only where they meet the crown's span", () => {
  const stub = makeStubDevice(), { device } = stub
  const veil = createTreeVeil(device, { tier: 'phone', reach: 900 })
  veil.setOrigin(0, 0)
  veil.stampTile('a', block(0, 0, 10, 10, 40, 90))
  veil.clearColumn(35, 47)
  assert.equal(veil.spanAt(3, 4), 0)
  assert.ok(veil.spanAt(4, 4) && veil.spanAt(3, 3), 'that column alone')
  veil.clearColumn(55, 55, 120, 130)
  assert.ok(veil.spanAt(5, 5), 'leaves above the crown leave its veil be')
  veil.stampTile('a', block(0, 0, 10, 10, 40, 125))
  assert.equal(veil.spanAt(5, 5), 0, 'until the crown reaches them')
  assert.equal(veil.spanAt(3, 4), 0, 'a tile stamped again does not hide them')
  veil.setOrigin(50_000, 0)
  veil.setOrigin(0, 0)
  assert.equal(veil.spanAt(3, 4), 0, 'nor does coming back')

  // From the world's own log: a ball, boxes of 10 cm, erasing, stone and cloth.
  const world = editLog()
  veil.stampTile('b', block(-20, -20, 10, 10, 40, 90))
  world.put(0, -155, 60, -155, 2, LEAVES)
  veil.followEdits(world)
  assert.equal(veil.spanAt(-16, -16), 0)
  assert.ok(veil.spanAt(-15, -16) && veil.spanAt(-17, -16))
  assert.equal(veil.spanAt(3, 4), span(40, 125), "another world's leaves are not here")
  world.put(0, -125, 60, -125, 2, 0)
  world.put(0, -125, 60, -125, 2, STONE)
  world.put(0, -125, 60, -125, 2, CLOTH)
  veil.followEdits(world)
  assert.ok(veil.spanAt(-13, -13), 'erasing, stone and cloth open nothing')
  world.put(0, -125, 200, -125, 2, LEAVES)
  veil.followEdits(world)
  assert.ok(veil.spanAt(-13, -13), 'leaves far over the crown open nothing')
  world.put(5, 2, -199, -181, 50, 52, -199, -198, LEAVES, -130, -120, 50, 52, -130, -120, STONE)
  veil.followEdits(world)
  assert.deepEqual([veil.spanAt(-20, -20), veil.spanAt(-19, -20)], [0, 0], 'every column a box crosses')
  assert.ok(veil.spanAt(-18, -20) && veil.spanAt(-13, -13))
  veil.upload(device.queue)
  assertUploaded(stub, veil)
  const writes = stub.log.length
  veil.followEdits(world)
  assert.equal(veil.upload(device.queue), false)
  assert.equal(stub.log.length, writes)
  // A log cut short or ended by a broken record is not read past its end.
  world.put(5, 4, 0, 1, 0)
  world.put(0, 1)
  assert.doesNotThrow(() => veil.followEdits(world))
})

// ── The shaders ──
const traceDeps = { GLOBALS, HANDOVER, EDITED, GLASS, LIT_LETTERS, EDITS, TRIES, THROUGH, PANES }
const reflDeps = (f16) => ({ GLOBALS, LIGHT: lightWgsl(f16), GLASS, AIR, NOISE, LANDMARK_LIGHT, sunlitText, PANE_LIGHT, LIT_LETTERS, EDITS, TRIES })
const worldOf = ({ fine = 0, bricks = false, fineSun = false, surveyedWalls = true } = {}) => ({
  stride: 332, options: { grid: [8, 4, 8], fine, bricks, fineSun, surveyedWalls },
})
const WORLDS = [{}, { surveyedWalls: false }, { bricks: true }, { fine: 2, fineSun: true }, { fine: 2, bricks: true }].map((o) => [JSON.stringify(o), worldOf(o)])
const modules = {
  vis: WORLDS.flatMap(([name, w]) => [false, true].map((behind) => [`vis ${name} behind=${behind}`, visCode(w, traceDeps, behind)])),
  podium: [['vis podium', visPodiumCode(traceDeps)]],
  sun: WORLDS.map(([name, w]) => [`sun ${name}`, sunCode(w, traceDeps)]),
  beam: WORLDS.flatMap(([name, w]) => [false, true].map((behind) => [`beam ${name} behind=${behind}`, beamCode(w, traceDeps, behind)])),
  refl: WORLDS.flatMap(([name, w]) => [false, true].map((f16) => [`refl ${name} f16=${f16}`, reflCode(w, reflDeps(f16), f16)])),
}
const every = Object.values(modules).flat()

const bare = (wgsl) => wgsl.replace(/\/\/[^\n]*/g, '').replace(/\/\*[\s\S]*?\*\//g, '')
/** Each function's text by name, attributes of the entry points included. */
function functionsOf(wgsl) {
  const text = bare(wgsl), fns = new Map()
  for (const m of text.matchAll(/((?:@\w+(?:\([^)]*\))?\s*)*)\bfn\s+(\w+)\s*\(/g)) {
    let depth = 0, end = text.indexOf('{', m.index)
    do {
      if (text[end] === '{') depth++
      else if (text[end] === '}') depth--
      end++
    } while (depth > 0)
    fns.set(m[2], { entry: /@(compute|vertex|fragment)/.test(m[1]), body: text.slice(text.indexOf('{', m.index), end) })
  }
  return fns
}
/** For every entry point, the sampled and storage textures it can reach. */
function texturesOf(wgsl) {
  const fns = functionsOf(wgsl)
  const sampled = [], stored = []
  for (const m of bare(wgsl).matchAll(/\bvar\s+(\w+)\s*:\s*(texture_\w+)/g)) (m[2].startsWith('texture_storage') ? stored : sampled).push(m[1])
  const out = []
  for (const [name, fn] of fns) {
    if (!fn.entry) continue
    const seen = new Set([name]), words = new Set()
    for (const at of seen) {
      for (const [word] of fns.get(at).body.matchAll(/\b[A-Za-z_]\w*\b/g)) {
        words.add(word)
        if (fns.has(word)) seen.add(word)
      }
    }
    out.push({ name, sampled: sampled.filter((t) => words.has(t)), stored: stored.filter((t) => words.has(t)) })
  }
  return out
}

test('only the look from the eye reads the veil: sun, beam, podium and reflections do not know it', () => {
  for (const [name, wgsl] of modules.vis) {
    assert.match(wgsl, /@group\(1\) @binding\(10\) var treeVeilTex: texture_2d<u32>;/, name)
    const fns = functionsOf(wgsl)
    const march = fns.get('march').body
    // Leaves and not cloth: 143 keeps bit 128, which an awning has. Each use asks how far the look has gone first.
    assert.equal([...march.matchAll(/& 143u\) == 13u/g)].length, 2, `${name}: a brick's cells and a whole node`)
    assert.equal([...march.matchAll(/t < f32\(tp\.veil\.w\)/g)].length, 4, `${name}: and a crown the wind moves`)
    assert.match(march, /foliageUnveiled = [^;]*!\(t < f32\(tp\.veil\.w\) && veilBrick\(/)
    assert.match(fns.get('cs_vis_flat').body, /passed = tPlane < f32\(tp\.veil\.w\) && \(hitKind & 143u\) == 13u && veiled\(/)
    for (const helper of ['veilSpan', 'veiled', 'veilBrick']) {
      assert.equal(fns.get(helper).body.match(/\breturn\b/g).length, 1, `${name}: ${helper} has one way out`)
    }
  }
  // The veil's text is the same for every world: the size of a cell comes from the constant the march already has.
  const veilText = (wgsl) => ['veilSpan', 'veiled', 'veilBrick'].map((f) => functionsOf(wgsl).get(f).body).join()
  assert.equal(new Set(modules.vis.map(([, wgsl]) => veilText(wgsl))).size, 1)
  for (const [i, [name, w]] of WORLDS.entries()) {
    assert.ok(modules.vis[2 * i][1].includes(`const ROAD_UNIT = ${1 << w.options.fine}.0;`), name)
    assert.match(modules.vis[2 * i][1], /const VEIL_FINE = countTrailingZeros\(u32\(ROAD_UNIT\)\);/, name)
  }
  assert.equal(13 & 143, 13)
  assert.notEqual(CLOTH & 143, 13, 'an awning is never veiled')
  for (const [name, wgsl] of [...modules.podium, ...modules.sun, ...modules.beam, ...modules.refl]) {
    assert.doesNotMatch(bare(wgsl), /treeVeilTex|\bveiled\b|veilBrick|veilSpan|tp\.veil/, name)
  }
  assert.throws(() => marchTraceCoreWgsl(worldOf(), traceDeps, false, true, false, true), /only a look from the eye/)
})

test('a veiled node is stepped over like an empty one: smaller than the brick it is in, and always forward', () => {
  const march = functionsOf(modules.vis[0][1]).get('march').body
  const skip = march.slice(march.indexOf('let at = c + reachOf(L).cells;'))
  assert.match(skip, /^let at[^}]*kind = 0u;\s*size = select\(1, 4, whole\);\s*low = select\(c, c & vec3i\(-4\), whole\);\s*\}\s*\}/)
  // What follows for a kind of 0 is the common step: it either leaves the box or steps strictly past [low, low + size) along the exit axis.
  const step = skip.slice(skip.indexOf('let out = ('))
  assert.match(
    step,
    /let nextT = max\(next, t\);\s*if \(leaveAt <= nextT\) \{[\s\S]*?t = leaveAt;\s*\} else \{[\s\S]*?faces = [^;]*;[\s\S]*?if \(stepX\) \{ cNext\.x = low\.x \+ select\(-1, size, rd\.x > 0\.0\); \}\s*else if \(stepY\) \{ cNext\.y = low\.y \+ select\(-1, size, rd\.y > 0\.0\); \}\s*else \{ cNext\.z = low\.z \+ select\(-1, size, rd\.z > 0\.0\); \}[\s\S]*?t = nextT;\s*nextC = packCell\(cNext\);/,
  )
  // In a brick a veiled cell falls to the same DDA step as an empty one, before the walk is left.
  const cells = march.slice(march.indexOf('let full = has(leafLo'), march.indexOf('!= kLeaf)) { break; }'))
  assert.match(cells, /if \(full && !through && !\(.*veiled\(.*\)\) \{ leaf = node; [^}]*break; \}\s*if \(side\.x <= side\.y/)
  assert.doesNotMatch(cells, /continue/)
})

test('no stage samples more than 16 textures or stores to more than 4', () => {
  let most = 0
  for (const [name, wgsl] of every) {
    const entries = texturesOf(wgsl)
    assert.ok(entries.length > 0, `${name} has an entry point`)
    for (const e of entries) {
      most = Math.max(most, e.sampled.length)
      assert.ok(e.sampled.length <= 16, `${name} ${e.name} samples ${e.sampled.length}: ${e.sampled.join(', ')}`)
      assert.ok(e.stored.length <= 4, `${name} ${e.name} stores to ${e.stored.length}: ${e.stored.join(', ')}`)
    }
  }
  assert.ok(most >= 2, 'the count finds textures')
  const trace = texturesOf(modules.vis[0][1]).find((e) => e.name === 'cs_vis')
  assert.ok(trace.sampled.includes('treeVeilTex'), 'cs_vis reaches the veil')
})

test('naga passes every variant of the five shaders', () => {
  const naga = [process.env.NAGA, join(homedir(), '.cargo/bin/naga')].find((p) => p && existsSync(p)) ??
    (spawnSync('naga', ['--version']).status === 0 ? 'naga' : null)
  assert.ok(naga, 'expected naga CLI at $NAGA, ~/.cargo/bin/naga, or PATH')
  const dir = mkdtempSync(join(tmpdir(), 'tree-veil-naga-'))
  try {
    for (const [i, [name, wgsl]] of every.entries()) {
      const file = join(dir, `${i}.wgsl`)
      writeFileSync(file, wgsl, 'utf8')
      const res = spawnSync(naga, [file], { encoding: 'utf8' })
      assert.equal(res.status, 0, `naga failed on ${name}:\n${res.stderr || res.stdout}`)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ── The march ──
function marchWorld(device) {
  const level = () => ({ grid: [8, 4, 8], whole: { low: [0, 0, 0], high: [8, 4, 8] }, topOrigin: [0, 0, 0], unmade: 0, roof: 256, roofs: [256, 256, 256, 256] })
  const log = editLog()
  return Object.assign(log, {
    ...worldOf({ surveyedWalls: false }), levels: [level(), level()], sea: 0, flush() {},
    poolBuffer: device.createBuffer({ label: 'world-pool', size: 1024 }),
    topBuffer: device.createBuffer({ label: 'world-top', size: 1024 }),
  })
}
const eye = { eye: [32, 24, 32], forward: [0, 0, -1], right: [1, 0, 0], up: [0, 1, 0], tanHalf: 0.7 }

test('the march has a 1x1 of nothing bound until a veil is set, and each view starts with no veil', async () => {
  const stub = makeStubDevice(), { device } = stub
  const world = marchWorld(device)
  const m = await marcher(device, 'rgba16float', world, false, false, [640, 360], {
    qualityTier: 'min', phone: true, gtao: false, gi: false, sparseVis: false, splitRefl: false, fastShade: true, deferNonCritical: true,
  })
  const target = {
    color: device.createTexture({ size: [64, 64], format: 'rgba16float' }).createView(),
    depth: device.createTexture({ size: [64, 64], format: 'depth32float' }).createView(),
    size: [64, 64], allocSize: [64, 64], format: 'rgba16float',
  }
  let time = 0
  const draw = () => {
    stub.log.length = stub.passes.length = 0
    m.draw(device.createCommandEncoder(), target, eye, SHADOWS | MIRRORS, ++time)
    const looks = stub.passes.map((p) => p.groups[1]?.entries?.find((e) => e.binding === 10)?.resource.texture).filter((t) => t?.format === 'rg16uint')
    assert.ok(looks.length > 0, `a visibility pass ran: ${stub.passes.map((p) => p.label)}`)
    const params = stub.log.filter((w) => w.label === 'march-trace-params')
    assert.deepEqual([params.length, params[0].offset, params[0].words.length * 4], [1, 0, TRACE_PARAMS_BYTES])
    assert.deepEqual([...params[0].words.slice(TRACE_PARAMS_VEIL_AT / 4)], [0, 0, 0, 0], 'no look passes anything')
    return looks[0]
  }
  const nothing = draw()
  assert.deepEqual([nothing.label, nothing.width, nothing.height, nothing.format], ['march-tree-veil-fallback', 1, 1, 'rg16uint'])

  const veil = createTreeVeil(device, { tier: 'phone', reach: 900 })
  veil.setOrigin(0, 0)
  veil.stampTile('a', block(0, 0, 4, 4))
  assert.equal(m.setTreeVeil(veil), false, 'too late for the view just recorded')
  assert.equal(stub.log.filter((w) => w.label === 'march-trace-params').length, 1, 'which is told nothing')

  assert.equal(draw(), stub.veil(), 'bound from the next one on')
  assert.equal(m.setTreeVeil(veil), true)
  const told = stub.log.filter((w) => w.label === 'march-trace-params')
  assert.deepEqual([told.length, told[1].offset, [...told[1].words]], [2, TRACE_PARAMS_VEIL_AT, [-120, -120, 240, 900]])
  world.put(0, 15, 60, 15, 2, LEAVES)
  draw()
  m.setTreeVeil(veil)
  assert.equal(veil.spanAt(1, 1), 0, "a player's leaves are followed from the march's own world")
  assertUploaded(stub, veil)

  assert.equal(m.setTreeVeil(null), false)
  assert.equal(draw(), nothing, 'and nothing again')
  veil.destroy()
  m.destroy()
  assert.ok(nothing.destroyed, 'the march destroys its own')
  assert.equal(m.setTreeVeil(null), false)

  const visLayouts = stub.layouts.filter((l) => l.entries.some((e) => e.binding === 10 && e.texture?.sampleType === 'uint'))
  assert.deepEqual(visLayouts.map((l) => l.label ?? 'march-vis'), ['march-vis', 'march-vis-coarse-bgl1', 'march-vis-flat-bgl1', 'march-vis-edge-bgl1'],
    'every kind of visibility pass that walks sees the veil (the far walls\' own pass walks nothing)')
})

// ── The meshes ──
test('no tree is ever bare or doubled: the veil lifts before an upload leaves a crown out, and falls after it is in', async () => {
  const stub = makeStubDevice(), { device } = stub
  initPipelineRegistry(device)
  const view = await createStreetTreeView(device, 'rg11b10ufloat', { tier: 'desktop' })
  assert.equal(view.stats.veilBytes, 1_081_600)
  const trees = new StreetTrees('desktop')
  // Tree 1 and 2 lie in one tile, 3 in the next with a crown over the line.
  const at = { 1: [250, 250], 2: [400, 250], 3: [510, 400] }
  const reply = (ids) => Int32Array.from(ids.flatMap((id) => [...record(id, ...at[id], { part: 1, rx: 3, rz: 3 }), ...record(id, ...at[id], { index: 1 })]))
  const load = () => {
    for (let ask; (ask = trees.nextRequest());) {
      const ids = Object.keys(at).map(Number).filter((id) => Math.floor(at[id][0] / 500) * 500 === ask.x && Math.floor(at[id][1] / 500) * 500 === ask.z)
      trees.hear({ kind: 'trees', id: ask.id, words: reply(ids) })
    }
  }
  const side = VEIL_SIDE.desktop
  const veiledOnGpu = (id) => stub.veil().texels[Math.floor(at[id][1] / 10) * side + Math.floor(at[id][0] / 10)] !== 0
  const veiled = () => Object.keys(at).filter(veiledOnGpu).map(Number)
  const drawn = () => Object.keys(at).map(Number).filter((id) => {
    for (let slot = 0; slot < trees.count; slot++) if (trees.uints[slot * 12 + 8] === id) return true
    return false
  })
  // What the GPU's veil holds as the instances are written: never a crown that they leave out.
  let atUpload = null
  device.onWrite = (buffer) => {
    if (buffer.label === 'street-trees-inst') atUpload = { veiled: veiled(), ready: trees.readyTiles.size }
  }
  const calls = []
  let bound = false
  const world = {
    globals: {}, shadeExtra: {}, skySh: {}, aerialView: {}, sun: { all: {} }, localLights: { buffer: {} }, fineScale: 1,
    setTreeVeil(v) {
      const was = bound
      calls.push(v ? 'set' : 'null')
      bound = v !== null
      return v !== null && was && v.upload(device.queue) !== undefined
    },
  }
  const target = { color: {}, depth: {}, size: [64, 64], format: 'rg11b10ufloat' }
  const frame = (on = world) => view.prepare(target, { ...eye, eye: [250, 120, 250] }, trees, on, 1)

  trees.update(250, 250)
  assert.equal(frame(), false)
  assert.deepEqual(calls, [], 'no trees, no veil')
  load()
  assert.equal(frame(), false, 'the view already recorded still has the voxel crowns, so the meshes wait')
  assert.equal(frame(), true)
  assert.deepEqual(atUpload, { veiled: [], ready: 0 }, 'nothing is veiled before its mesh is uploaded')
  assert.deepEqual(veiled(), [1, 2, 3])
  const still = stub.log.filter((w) => w.at === 'texture').length
  for (let i = 0; i < 5; i++) assert.equal(frame(), true)
  assert.equal(stub.log.filter((w) => w.at === 'texture').length, still, 'a frame like the last writes no texel')

  trees.hideTree(1)
  assert.equal(frame(), true)
  assert.deepEqual(atUpload.veiled, [2, 3], 'lifted from the one left out before the upload; the rest stay')
  assert.deepEqual([veiled(), drawn()], [[2, 3], [2, 3]])
  trees.restoreTree(1)
  assert.equal(frame(), true)
  assert.deepEqual(atUpload.veiled, [2, 3], 'not veiled again until it is in')
  assert.deepEqual(veiled(), [1, 2, 3])

  // An upload that fails veils nothing new.
  trees.hideTree(2)
  frame()
  trees.restoreTree(2)
  const { onWrite } = device
  device.onWrite = (buffer) => { if (buffer.label === 'street-trees-inst') throw new Error('lost') }
  assert.throws(() => frame(), /lost/)
  assert.deepEqual(veiled(), [1, 3])
  device.onWrite = onWrite
  assert.equal(frame(), true)
  assert.deepEqual(veiled(), [1, 2, 3])

  // Walking away evicts the tiles, and coming back loads them anew.
  trees.update(250 + 20_000, 250)
  frame()
  assert.deepEqual([veiled(), drawn()], [[], []])
  trees.update(250, 250)
  frame()
  assert.deepEqual(veiled(), [], 'asked for and not here yet')
  load()
  assert.equal(frame(), true)
  assert.deepEqual([atUpload.veiled, veiled()], [[], [1, 2, 3]])

  // Another march gets the veil and the old one loses it; so does the last when the view goes.
  calls.length = 0
  const others = []
  const next = { ...world, setTreeVeil(v) { others.push(v ? 'set' : 'null'); return v !== null } }
  assert.equal(frame(next), true)
  assert.deepEqual([calls, others], [['null'], ['set']])
  view.destroy()
  assert.deepEqual(others, ['set', 'null'])
  assert.ok(stub.veil().destroyed)
  assert.equal(TREE_STRIDE, 12)
  assert.equal(DESKTOP_REACH, 2380)
})

test('a tree that is felled leaves no ghost: its columns stay veiled while its leaves are on their way out, and open with it', async () => {
  const stub = makeStubDevice(), { device } = stub
  initPipelineRegistry(device)
  const view = await createStreetTreeView(device, 'rg11b10ufloat', { tier: 'desktop' })
  const fallen = new FallenTrees(), trees = new StreetTrees('desktop', fallen)
  const at = { 1: [250, 250], 2: [400, 250] }
  const reply = Int32Array.from([1, 2].flatMap((id) => [...record(id, ...at[id], { part: 1, rx: 3, rz: 3 }), ...record(id, ...at[id], { index: 1 })]))
  trees.update(250, 250)
  for (let ask; (ask = trees.nextRequest());) trees.hear({ kind: 'trees', id: ask.id, words: ask.x === 0 && ask.z === 0 ? reply : new Int32Array(0) })
  const veiled = () => [1, 2].filter((id) => stub.veil().texels[Math.floor(at[id][1] / 10) * VEIL_SIDE.desktop + Math.floor(at[id][0] / 10)] !== 0)
  const seen = []
  device.onWrite = (buffer) => { if (buffer.label === 'street-trees-inst') seen.push(veiled()) }
  const world = {
    globals: {}, shadeExtra: {}, skySh: {}, aerialView: {}, sun: { all: {} }, localLights: { buffer: {} }, fineScale: 1,
    setTreeVeil: (v) => { v?.upload(device.queue); return true },
  }
  const frame = () => view.prepare({ color: {}, depth: {}, size: [64, 64], format: 'rg11b10ufloat' }, { ...eye, eye: [250, 120, 250] }, trees, world, 1)
  frame()
  assert.deepEqual(veiled(), [1, 2])
  const piece = { born: { low: [230, 50, 230], com: [20, 20, 20] }, pos: [250, 70, 250], rot: [0, 0, 0, 1] }
  fallen.felled({ id: 5, what: 1, at: [250, 40, 250], toward: [4, 0], how: FELL_TREE | 4 }, piece)
  frame()
  fallen.gone(5)
  frame()
  assert.deepEqual([seen, veiled()], [[[], [1, 2], [1, 2]], [1, 2]], 'at no upload, and not after')
  // It stands again: the same columns, the same veil, and one mesh over them.
  fallen.changed()
  fallen.step(2, () => 10, () => true)
  frame()
  assert.deepEqual([fallen.trees.size, veiled(), trees.count], [0, [1, 2], 4])
  // Hidden for any other reason its cells are the tree, and are seen.
  trees.hideTree(1)
  frame()
  assert.deepEqual(veiled(), [2])
  view.destroy()
})
