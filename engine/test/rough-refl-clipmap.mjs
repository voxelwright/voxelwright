// CPU checks for rough reflection rays that take their hit's light from the GI clipmap (#2646, slice R5), off by default.
//   1. Naga validates the reflection module with and without it, by day and night, f32 and f16, and beside the lamp fold.
//   2. `radianceAt` is the one lookup, the shipped module is the text it was, and glass, water, pools and lights keep the
//      shaded hit.
//   3. The gains the lookup undoes are the ones the clipmap was filled with.
//   4. The real marcher draws frames on a stub device: which trace runs, with what bound, with the GI off, shed or absent,
//      and the switch both ways.
// What it looks like on a wet street, and what it saves, only a GPU can say.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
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

const { reflCode } = await import('../page/march-trace/refl.ts')
const { GI_SPECULAR_WGSL, RADIANCE_AT_WGSL, GI_ALBEDO_LIFT_WGSL, giSpecularBindings } = await import('../page/gi/sample.ts')
const { GLOBALS, GLASS, lightWgsl, AIR, NOISE, sunlitText } = await import('../page/march/wgsl-lib.ts')
const { LANDMARK_LIGHT } = await import('../page/march/materials.ts')
const { PANE_LIGHT, LIT_LETTERS, EDITS, TRIES, SHADOWS, MIRRORS } = await import('../page/march/config.ts')
const { createVoxelGI } = await import('../page/gi.ts')
const { roughReflAsked, ROUGH_REFL_CLIPMAP, ROUGH_REFL_FROM, ROUGH_REFL_FULL, ROUGH_REFL_POOL } = await import('../page/rough-refl.ts')
const { marcher } = await import('../page/march.ts')

const worldOptions = (bricks) => ({ stride: 332, options: { grid: [8, 4, 8], fine: 0, bricks, fineSun: false, surveyedWalls: true } })
const refl = ({ f16 = false, lamps = false, clipmap = false, bricks = false } = {}) => reflCode(worldOptions(bricks), {
  GLOBALS, LIGHT: lightWgsl(f16), GLASS, AIR, NOISE, LANDMARK_LIGHT, sunlitText, PANE_LIGHT, LIT_LETTERS, EDITS, TRIES,
}, f16, lamps, clipmap)
const page = (file) => readFileSync(new URL(`../page/${file}`, import.meta.url), 'utf8')

function wgslFn(wgsl, name) {
  const start = wgsl.indexOf(`fn ${name}(`)
  assert.ok(start >= 0, `fn ${name}( is in the shader`)
  let depth = 0
  for (let i = wgsl.indexOf('{', start); i < wgsl.length; i++) {
    if (wgsl[i] === '{') depth++
    else if (wgsl[i] === '}' && --depth === 0) return wgsl.slice(start, i + 1)
  }
  assert.fail(`unbalanced braces in ${name}`)
}

function findNaga() {
  for (const p of [process.env.NAGA, join(homedir(), '.cargo/bin/naga')]) if (p && existsSync(p)) return p
  return spawnSync('naga', ['--version']).status === 0 ? 'naga' : null
}

test('naga validates every variant of the reflection module', () => {
  const naga = findNaga()
  assert.ok(naga, 'expected naga CLI at $NAGA, ~/.cargo/bin/naga, or PATH')
  const dir = mkdtempSync(join(tmpdir(), 'rough-refl-clipmap-'))
  try {
    for (const clipmap of [false, true]) for (const lamps of [false, true]) for (const f16 of [false, true]) for (const bricks of [false, true]) {
      const code = refl({ f16, lamps, clipmap, bricks })
      assert.ok(code.includes('override NIGHT: bool = false;'), 'day and night are one text')
      for (const night of [false, true]) {
        const name = `refl${clipmap ? '-clipmap' : ''}${lamps ? '-lamps' : ''}${f16 ? '-f16' : ''}${bricks ? '-bricks' : ''}${night ? '-night' : ''}`
        const file = join(dir, `${name}.wgsl`)
        writeFileSync(file, code.replace('override NIGHT: bool = false;', `const NIGHT: bool = ${night};`), 'utf8')
        const res = spawnSync(naga, [file], { encoding: 'utf8' })
        assert.equal(res.status, 0, `naga failed on ${name}:\n${res.stderr || res.stdout}`)
      }
    }
    // The cone, which now shares the lookup's tap, and the lookup with nothing else.
    for (const [name, body] of [['cone', GI_SPECULAR_WGSL], ['radiance-at', RADIANCE_AT_WGSL]]) {
      const file = join(dir, `${name}.wgsl`)
      writeFileSync(file, giSpecularBindings(3, 0) + body, 'utf8')
      const res = spawnSync(naga, [file], { encoding: 'utf8' })
      assert.equal(res.status, 0, `naga failed on ${name}:\n${res.stderr || res.stdout}`)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('radianceAt is the one place the reflections ask the clipmap', () => {
  assert.match(RADIANCE_AT_WGSL, /fn radianceAt\(p: vec3f, n: vec3f\) -> vec4f \{/)
  assert.equal(wgslFn(RADIANCE_AT_WGSL, 'radianceAt').match(/\breturn\b/g).length, 1, 'one exit')
  const wgsl = refl({ clipmap: true })
  const outside = wgsl.replace(wgslFn(wgsl, 'radianceAt'), '').replace(wgslFn(wgsl, 'giSpecTap'), '').replace(giSpecularBindings(3, 0), '')
  assert.doesNotMatch(outside, /giSpec/, 'nothing else reads the cascades or their parameters')
  assert.equal(outside.match(/radianceAt\(/g)?.length, 1, 'one caller')
  // The clipmap is addressed in world cells, and the ray is in the march anchor's.
  assert.match(wgslFn(wgsl, 'roughHitLight'), /radianceAt\(p \+ shadeExtra\.anchorInfo\.xyz, n\)/)
})

test('without it the module is the shipped text', () => {
  const plain = refl(), wgsl = refl({ clipmap: true })
  assert.doesNotMatch(plain, /radianceAt|giSpec|roughHit|\bwetPool\b|\bcached\b|@group\(3\)/)
  assert.match(plain, /\n {4}var hitCol = reflLitHit\(startR, safe, hitR, rp\.state\.z \* 2u, spillFade\);\n/)
  for (const fn of ['reflMarch', 'reflTrace', 'reflLitHit', 'classifyPixel', 'cs_refl_classify', 'cs_refl_denoise', 'cs_env_probe']) {
    assert.equal(wgslFn(wgsl, fn), wgslFn(plain, fn), `${fn} is untouched by it`)
  }
})

test('glass, water, pools and lights always shade the hit', () => {
  const wgsl = refl({ clipmap: true }), trace = wgslFn(wgsl, 'cs_refl_trace'), hit = wgslFn(wgsl, 'roughHitLight')
  assert.match(trace, /if \(!isGlass && !isWater && roughHitShare\(effRough, wetPool, hpx, rp\.state\.x\)\) \{ cached = roughHitLight\(startR, safe, hitR\); \}/)
  assert.match(trace, /if \(cached\.a <= 0\.0\) \{ hitCol = reflLitHit\(startR, safe, hitR, rp\.state\.z \* 2u, spillFade\); \}/)
  assert.match(trace, /if \(cached\.a <= 0\.0 && NIGHT && g\.weather\.z > 0\.0 && hitR\.t < 320\.0\)/, 'and the local lights\' loop goes with the shaded hit')
  assert.match(trace, /wetPool = wp\.puddle;/)
  assert.ok(trace.indexOf('reflTrace(startR') < trace.indexOf('roughHitLight('), 'the ray still finds its first hit, so what is near still blocks the sky')
  assert.match(hit, /stuff != 15u && !\(NIGHT && g\.weather\.z > 0\.0 && windowGlass\(hit\.kind\)\)/)
  assert.doesNotMatch(hit, /sunlit\(|neonLight\(|evalLocalLights\(/, 'what it is there to save')
  for (const fn of ['roughHitLight', 'roughHitShare']) assert.equal(wgslFn(wgsl, fn).match(/\breturn\b/g).length, 1, `${fn}: one exit`)

  // The share itself, run from the shader's own line.
  const line = wgslFn(wgsl, 'roughHitShare').match(/let share = (.+);/)[1]
  const smoothstep = (a, b, x) => { const t = Math.min(1, Math.max(0, (x - a) / (b - a))); return t * t * (3 - 2 * t) }
  const share = new Function('smoothstep', 'effRough', 'wetPool', `return ${line}`).bind(null, smoothstep)
  assert.equal(ROUGH_REFL_FROM, 0.14)
  for (const rough of [0.045, 0.06, 0.139, 0.14]) assert.equal(share(rough, 0), 0, `roughness ${rough} is shaded`)
  for (const rough of [ROUGH_REFL_FULL, 0.2, 0.22, 0.5]) assert.equal(share(rough, 0), 1, `roughness ${rough} reads the clipmap`)
  const mid = share((ROUGH_REFL_FROM + ROUGH_REFL_FULL) / 2, 0)
  assert.ok(mid > 0.4 && mid < 0.6, `no step between: ${mid}`)
  for (const pool of [ROUGH_REFL_POOL, 0.3, 1]) assert.equal(share(0.5, pool), 0, `a pool of ${pool} is shaded`)
})

test('the gains it undoes are the ones the clipmap is filled with', () => {
  const fill = page('march/draw-lighting.ts')
  assert.match(fill, /const sunScale = GI_SUN_GAIN\.base \+ GI_SUN_GAIN\.day \* hDay/)
  assert.match(fill, /const skyZenDay = GI_SKY_GAIN\.base \+ GI_SKY_GAIN\.day \* hDay/)
  assert.match(fill, /bounceFeedback: GI_BOUNCE_FEEDBACK,/)
  const vox = page('gi-world.ts')
  assert.match(vox, /\$\{GI_ALBEDO_LIFT_WGSL\}/)
  assert.match(vox, /outAlb = giLiftAlbedo\(outAlb\);/)
  assert.ok(refl({ clipmap: true }).includes(GI_ALBEDO_LIFT_WGSL))
  // The shade's own sun gain, in both precisions of its text.
  assert.match(page('march-trace/refl.ts'), /const SHADE_SUN_GAIN = 3\.6\n/)
  assert.match(lightWgsl(true), /directLit = sunCol \* f16\(direct \* 3\.6\)/)
  assert.match(lightWgsl(false), /directLit = SUN_LIGHT \* direct \* 3\.6 \*/)
})

test('the address turns it on, and only by its own name', () => {
  assert.equal(roughReflAsked(''), false)
  assert.equal(roughReflAsked('?rough_refl_clipmap=0'), false)
  assert.equal(roughReflAsked('?rough_refl_clipmap=1'), true)
})

/** A device that checks a bind group against its layout and notes each pass with its pipeline and groups. */
function stubDevice() {
  const pipelines = [], modules = [], passes = [], groups = []
  const createTexture = (desc) => {
    const size = Array.isArray(desc.size) ? desc.size : [desc.size.width, desc.size.height ?? 1, desc.size.depthOrArrayLayers ?? 1]
    const tex = {
      label: desc.label ?? '', format: desc.format, usage: desc.usage, dimension: desc.dimension ?? '2d', width: size[0], height: size[1] ?? 1,
      createView: (v = {}) => ({ texture: tex, dimension: v.dimension ?? (tex.dimension === '3d' ? '3d' : (size[2] ?? 1) > 1 ? '2d-array' : '2d') }),
      destroy() {},
    }
    return tex
  }
  const pipeline = (desc) => { pipelines.push(desc); return desc }
  const run = (kind) => (desc = {}) => {
    const pass = { kind, label: desc.label ?? '', pipeline: null, groups: [] }
    passes.push(pass)
    return {
      setPipeline(p) { pass.pipeline = p }, setBindGroup(i, g) { pass.groups[i] = g },
      dispatchWorkgroups() {}, dispatchWorkgroupsIndirect() {},
      setViewport() {}, setScissorRect() {}, setVertexBuffer() {}, setIndexBuffer() {}, draw() {}, drawIndexed() {}, drawIndirect() {}, end() {},
    }
  }
  const device = {
    features: new Set(['shader-f16', 'rg11b10ufloat-renderable']),
    limits: { minUniformBufferOffsetAlignment: 256, maxStorageBufferBindingSize: 1 << 28, maxBufferSize: 1 << 28, maxTextureDimension2D: 8192, maxTextureDimension3D: 2048, maxStorageTexturesPerShaderStage: 4 },
    lost: new Promise(() => {}),
    pushErrorScope() {}, popErrorScope: async () => null,
    createShaderModule(desc) { modules.push(desc); return { ...desc, getCompilationInfo: async () => ({ messages: [] }) } },
    createBuffer: (desc) => ({ label: desc.label ?? '', size: desc.size, destroy() {}, mapAsync: async () => {}, getMappedRange: () => new ArrayBuffer(desc.size), unmap() {} }),
    createTexture, createSampler: () => ({}),
    createBindGroupLayout: (desc) => desc, createPipelineLayout: (desc) => desc,
    createBindGroup(desc) {
      assert.deepEqual(desc.entries.map((e) => e.binding).sort((a, b) => a - b), desc.layout.entries.map((e) => e.binding).sort((a, b) => a - b), `${desc.label}: the bindings of ${desc.layout.label}`)
      for (const { binding, resource } of desc.entries) {
        const want = desc.layout.entries.find((e) => e.binding === binding).texture
        if (want) assert.equal(resource.dimension, want.viewDimension ?? '2d', `${desc.label} binding ${binding}`)
      }
      groups.push(desc)
      return desc
    },
    createComputePipeline: pipeline, createRenderPipeline: pipeline,
    createComputePipelineAsync: async (desc) => pipeline(desc), createRenderPipelineAsync: async (desc) => pipeline(desc),
    createCommandEncoder: () => ({
      beginComputePass: run('compute'), beginRenderPass: run('render'),
      copyBufferToBuffer() {}, copyTextureToTexture() {}, clearBuffer() {}, finish: () => ({}),
    }),
    queue: { writeBuffer() {}, writeTexture() {}, submit() {}, onSubmittedWorkDone: async () => {} },
  }
  return { device, pipelines, modules, passes, groups }
}

function stubWorld(device) {
  const level = { grid: [8, 4, 8], whole: { low: [0, 0, 0], high: [8, 4, 8] }, topOrigin: [0, 0, 0], unmade: 0, roof: 256, roofs: [256, 256, 256, 256] }
  return {
    stride: 332,
    options: { grid: [8, 4, 8], fine: 0, bricks: false, fineSun: false, surveyedWalls: false },
    levels: [level, { ...level }],
    poolBuffer: device.createBuffer({ label: 'world-pool', size: 1024 }), topBuffer: device.createBuffer({ label: 'world-top', size: 1024 }),
    sea: 0, flush() {},
  }
}

const RENDER = GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING

/** The real marcher and voxel GI, past the frames that wait for the shading pipelines. `draw` returns the trace's pass. */
async function scene({ gi: withGi = true, ...options } = {}) {
  const stub = stubDevice(), { device } = stub
  const m = await marcher(device, 'rgba16float', stubWorld(device), false, false, [64, 64], {
    qualityTier: 'high', phone: false, gtao: false, gi: withGi, sparseVis: false, splitRefl: true, fastShade: false, deferNonCritical: false, ...options,
  })
  m.setExternalPasses({ gi: withGi ? await createVoxelGI(device, { maxSize: [32, 32], skipPrivateScratch: true, demand: false }) : null })
  await m.whenWarm()
  const target = {
    color: device.createTexture({ label: 'to-color', size: [64, 64], format: 'rgba16float', usage: RENDER }).createView(),
    depth: device.createTexture({ label: 'to-depth', size: [64, 64], format: 'depth32float', usage: RENDER }).createView(),
    size: [64, 64], allocSize: [64, 64], format: 'rgba16float',
  }
  const view = { eye: [32, 24, 32], forward: [0, 0, -1], right: [1, 0, 0], up: [0, 1, 0], tanHalf: 0.7 }
  let time = 0
  const draw = (extra = {}) => {
    stub.passes.length = 0
    m.draw(device.createCommandEncoder(), target, view, SHADOWS | MIRRORS, ++time, undefined, undefined, undefined, { giActive: withGi, ...extra })
    const pass = stub.passes.find((p) => p.label === 'march-refl-trace')
    assert.ok(pass, 'the reflections are traced')
    return pass
  }
  const settle = async (extra) => { for (let i = 0; i < 4; i++) { draw(extra); await m.whenWarm() } }
  await settle()
  return { stub, m, draw, settle }
}
const isShipped = (s, pass) => {
  assert.match(pass.pipeline.label, /^march-refl-trace(?: night)?$/)
  assert.equal(pass.groups[3], undefined)
  assert.equal(s.m.roughReflRan, false)
}
const isClipmap = (s, pass) => {
  assert.match(pass.pipeline.label, /^march-refl-trace-clipmap(?: night)?$/)
  assert.deepEqual(pass.pipeline.layout.bindGroupLayouts[3], pass.groups[3].layout)
  assert.deepEqual(pass.groups[3].entries.slice(0, 3).map((e) => e.resource.dimension), ['3d', '3d', '3d'])
  assert.equal(s.m.roughReflRan, true)
}
const made = (s) => [...s.stub.pipelines, ...s.stub.modules].filter((d) => /clipmap/.test(d.label ?? ''))

test('by default nothing of it is compiled, and the trace is the shipped one', async () => {
  const s = await scene()
  assert.equal(s.m.roughReflClipmap, false)
  isShipped(s, s.draw())
  assert.deepEqual(made(s), [])
})

test('asked for, the trace binds the cascades of the last injection, and a steady frame makes no bind group', async () => {
  const s = await scene({ roughReflClipmap: true })
  assert.equal(s.stub.pipelines.filter((p) => /clipmap/.test(p.label ?? '')).length, 1, 'one pipeline, for the light there is')
  const sets = new Set()
  for (let i = 0; i < 4; i++) { const pass = s.draw(); isClipmap(s, pass); sets.add(pass.groups[3]) }
  assert.equal(sets.size, 2, 'one group for each cascade set')
  const before = s.stub.groups.filter((g) => g.label === 'march-refl-clipmap-bg3').length
  for (let i = 0; i < 4; i++) s.draw()
  assert.equal(s.stub.groups.filter((g) => g.label === 'march-refl-clipmap-bg3').length, before)

  // Within the baseline's limits for a compute stage.
  const entries = s.draw().pipeline.layout.bindGroupLayouts.flatMap((l) => l.entries)
  const count = (is) => entries.filter(is).length
  assert.ok(s.draw().pipeline.layout.bindGroupLayouts.length <= 4)
  assert.ok(count((e) => e.texture) <= 16, 'sampled textures')
  assert.ok(count((e) => /storage/.test(e.buffer?.type ?? '')) <= 8, 'storage buffers')
  assert.ok(count((e) => e.buffer && !/storage/.test(e.buffer.type ?? '')) <= 12, 'uniform buffers')
  assert.ok(count((e) => e.storageTexture) <= 4, 'storage textures')
})

test('without a live clipmap every hit is shaded', async () => {
  const s = await scene({ roughReflClipmap: true })
  isClipmap(s, s.draw())
  isShipped(s, s.draw({ giActive: false }))
  isShipped(s, s.draw({ giActive: false }))
  isClipmap(s, s.draw())
  // A tier with no GI at all.
  const none = await scene({ gi: false, roughReflClipmap: true })
  isShipped(none, none.draw())
  assert.deepEqual(made(none), [], 'and compiles nothing for it')
})

test('the switch and engine.off turn it over in one build', async () => {
  const s = await scene()
  s.m.roughReflClipmap = true
  isShipped(s, s.draw()) // While its pipeline compiles.
  await s.m.whenWarm()
  isClipmap(s, s.draw())
  assert.equal(ROUGH_REFL_CLIPMAP, 'roughReflClipmap')
  s.m.ablate = new Set([ROUGH_REFL_CLIPMAP])
  isShipped(s, s.draw())
  s.m.ablate = null
  isClipmap(s, s.draw())
  s.m.roughReflClipmap = false
  isShipped(s, s.draw())
})
