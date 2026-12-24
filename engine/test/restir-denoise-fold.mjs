// CPU checks for ReSTIR's light in the GI's and the reflections' denoisers (#2646, slice R3a), off by default.
//   1. Naga validates the fold's three shaders, each within the baseline's four storage textures a stage, and the
//      shipped ones beside them carry no lamp code.
//   2. The lamps stay their own signal: neither filter adds them to the GI or to the reflections' raw light.
//   3. The real marcher, GI and ReSTIR draw frames on a stub device that applies WebGPU's bind group rules. It checks the
//      pass order, what each pass reads and writes, both histories, the GI shed and back, and the switch both ways.
// What the light looks like, and what the fold costs, only a GPU can say.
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

const { reflCode } = await import('../page/march-trace/refl.ts')
const { TEMPORAL_WGSL, ATROUS_WGSL, buildLampTemporalWgsl, buildLampAtrousWgsl } = await import('../page/gi/filters.ts')
const { GLOBALS, GLASS, lightWgsl, AIR, NOISE, sunlitText } = await import('../page/march/wgsl-lib.ts')
const { LANDMARK_LIGHT } = await import('../page/march/materials.ts')
const { PANE_LIGHT, LIT_LETTERS, EDITS, TRIES, SHADOWS, MIRRORS } = await import('../page/march/config.ts')
const { createVoxelGI } = await import('../page/gi.ts')
const { createRestirDI } = await import('../page/restir.ts')
const { restirFoldAsked, RESTIR_OWN_DENOISE, DENOISE_ALPHA_60HZ } = await import('../page/lamp-fold.ts')
const { marcher } = await import('../page/march.ts')

const worldOptions = (bricks) => ({ stride: 332, options: { grid: [8, 4, 8], fine: 0, bricks, fineSun: false, surveyedWalls: true } })
const refl = (f16, lamps, bricks = false) => reflCode(worldOptions(bricks), {
  GLOBALS, LIGHT: lightWgsl(f16), GLASS, AIR, NOISE, LANDMARK_LIGHT, sunlitText, PANE_LIGHT, LIT_LETTERS, EDITS, TRIES,
}, f16, lamps)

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

test('naga validates the fold shaders and the shipped ones beside them', () => {
  const naga = findNaga()
  assert.ok(naga, 'expected naga CLI at $NAGA, ~/.cargo/bin/naga, or PATH')
  const dir = mkdtempSync(join(tmpdir(), 'restir-denoise-fold-'))
  try {
    for (const [name, code] of [
      ['gi-temporal', TEMPORAL_WGSL], ['gi-atrous', ATROUS_WGSL],
      ['gi-temporal-lamps', buildLampTemporalWgsl()], ['gi-atrous-lamps', buildLampAtrousWgsl()],
      ['refl', refl(false, false)], ['refl-lamps-f32', refl(false, true)], ['refl-lamps-f16', refl(true, true)], ['refl-lamps-bricks', refl(false, true, true)],
    ]) {
      const file = join(dir, `${name}.wgsl`)
      writeFileSync(file, code, 'utf8')
      const res = spawnSync(naga, [file], { encoding: 'utf8' })
      assert.equal(res.status, 0, `naga failed on ${name}:\n${res.stderr || res.stdout}`)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('the shipped shaders carry no lamp code, and the lamps never enter the GI or the reflections', () => {
  for (const [name, code] of [['temporal', TEMPORAL_WGSL], ['atrous', ATROUS_WGSL], ['refl', refl(true, false)]]) {
    assert.doesNotMatch(code, /lampNow|LampTex|sumLamp|lampFold|denoiseLampSpec|cs_refl_denoise_lamps/, `${name} is the shipped pass`)
  }
  // Each sum takes its own texture alone: added up, the two could not be told apart again at full resolution.
  const temporal = wgslFn(buildLampTemporalWgsl(), 'cs_svgf_temporal'), atrous = wgslFn(buildLampAtrousWgsl(), 'cs_svgf_atrous')
  for (const code of [temporal, atrous]) {
    for (const line of code.split('\n').filter((l) => /\b(?:sumGi|sumCol|outGi|curGi|cP)\b.*=/.test(l))) assert.doesNotMatch(line, /lamp/i, line.trim())
  }
  assert.match(temporal, /textureStore\(histGiOut, px, 0, vec4f\(cleanRgb\(outGi\)/)
  assert.match(temporal, /textureStore\(histGiOut, px, 1, min\(outLamp,/)
  assert.match(atrous, /textureStore\(dstLampOut, px, min\(sumLamp \//)

  // The lamps' specular is on matte pixels too, so it is written before the reflections leave where nothing was traced.
  const wgsl = refl(false, true), entry = wgslFn(wgsl, 'cs_refl_denoise_lamps'), spec = wgslFn(wgsl, 'denoiseLampSpec')
  assert.ok(entry.indexOf('denoiseLampSpec(gid.xy)') < entry.indexOf('if (rawC.a < 0.0)'), 'before the early exit')
  assert.doesNotMatch(spec, /\breturn\b/, 'one exit')
  assert.doesNotMatch(spec, /reflRawIn|reflHistIn|reflHistOut/, 'none of the reflections\' light')
  assert.ok(entry.endsWith(wgslFn(refl(false, false), 'cs_refl_denoise').split('gid: vec3u) {\n')[1]), 'the reflections\' own code is the shipped code')
})

test('the address turns the fold on, and only by its own name', () => {
  assert.equal(restirFoldAsked(''), false)
  assert.equal(restirFoldAsked('?restir_fold=0'), false)
  assert.equal(restirFoldAsked('?restir_fold=1'), true)
})

const SAMPLE_TYPES = {
  depth32float: ['depth', 'unfilterable-float'], r32float: ['unfilterable-float'], rgba32float: ['unfilterable-float'],
}
const sampleTypes = (format) => SAMPLE_TYPES[format] ?? (format.endsWith('uint') ? ['uint'] : ['float', 'unfilterable-float'])

/** A device that applies WebGPU's bind group rules and notes each pass with its pipeline, groups and size. */
function stubDevice() {
  const textures = [], pipelines = [], modules = [], passes = [], copies = [], written = new Map()
  const createTexture = (desc) => {
    const size = Array.isArray(desc.size) ? desc.size : [desc.size.width, desc.size.height ?? 1, desc.size.depthOrArrayLayers ?? 1]
    const tex = {
      label: desc.label ?? '', format: desc.format, usage: desc.usage, dimension: desc.dimension ?? '2d',
      width: size[0], height: size[1] ?? 1, layers: size[2] ?? 1, destroyed: false,
      createView(v = {}) {
        const dimension = v.dimension ?? (tex.dimension === '3d' ? '3d' : tex.layers > 1 ? '2d-array' : '2d')
        const base = v.baseArrayLayer ?? 0
        return { texture: tex, dimension, base, count: v.arrayLayerCount ?? (dimension === '2d' ? 1 : tex.layers - base) }
      },
      destroy() { tex.destroyed = true },
    }
    textures.push(tex)
    return tex
  }
  const buffer = (desc) => ({ label: desc.label ?? '', size: desc.size, destroy() {}, mapAsync: async () => {}, getMappedRange: () => new ArrayBuffer(desc.size), unmap() {} })
  const pipeline = (desc) => { pipelines.push(desc); return desc }
  const checkGroup = (desc) => {
    const { layout } = desc
    assert.deepEqual(desc.entries.map((e) => e.binding).sort((a, b) => a - b), layout.entries.map((e) => e.binding).sort((a, b) => a - b), `${desc.label}: the bindings of ${layout.label}`)
    for (const { binding, resource } of desc.entries) {
      const want = layout.entries.find((e) => e.binding === binding), at = `${desc.label} binding ${binding}`
      const type = want.texture ?? want.storageTexture
      if (!type) continue
      assert.equal(resource.dimension, type.viewDimension ?? '2d', `${at}: view dimension of ${resource.texture.label}`)
      const usage = want.texture ? GPUTextureUsage.TEXTURE_BINDING : GPUTextureUsage.STORAGE_BINDING
      assert.ok(resource.texture.usage & usage, `${at}: ${resource.texture.label} lacks the usage`)
      if (want.storageTexture) assert.equal(resource.texture.format, type.format, `${at}: format`)
      else assert.ok(sampleTypes(resource.texture.format).includes(type.sampleType ?? 'float'), `${at}: ${resource.texture.format} as ${type.sampleType}`)
    }
  }
  const run = (kind) => (desc = {}) => {
    const pass = { kind, label: desc.label ?? '', desc, pipeline: null, groups: [], size: null }
    passes.push(pass)
    const go = () => {
      if (kind !== 'compute') return
      const writes = [], reads = []
      for (const group of pass.groups) for (const { binding, resource } of group?.entries ?? []) {
        if (!resource.texture) continue
        assert.ok(!resource.texture.destroyed, `${pass.label}: ${resource.texture.label} was destroyed`)
        ;(group.layout.entries.find((e) => e.binding === binding).storageTexture ? writes : reads).push(resource)
      }
      assert.ok(writes.length <= 4, `${pass.label} binds ${writes.length} storage textures`)
      for (const w of writes) for (const r of reads) {
        assert.ok(w.texture !== r.texture || w.texture.dimension === '3d' || w.base + w.count <= r.base || r.base + r.count <= w.base, `${pass.label} reads and writes ${w.texture.label}`)
      }
    }
    return {
      setPipeline(p) { pass.pipeline = p }, setBindGroup(i, g) { pass.groups[i] = g },
      dispatchWorkgroups(...size) { pass.size = size; go() }, dispatchWorkgroupsIndirect: go,
      setViewport() {}, setScissorRect() {}, setVertexBuffer() {}, setIndexBuffer() {}, draw() {}, drawIndexed() {}, drawIndirect() {}, end() {},
    }
  }
  const device = {
    features: new Set(['shader-f16', 'rg11b10ufloat-renderable']),
    limits: { minUniformBufferOffsetAlignment: 256, maxStorageBufferBindingSize: 1 << 28, maxBufferSize: 1 << 28, maxTextureDimension2D: 8192, maxTextureDimension3D: 2048, maxStorageTexturesPerShaderStage: 4 },
    lost: new Promise(() => {}),
    pushErrorScope() {}, popErrorScope: async () => null,
    createShaderModule(desc) { modules.push(desc); return { ...desc, getCompilationInfo: async () => ({ messages: [] }) } },
    createBuffer: buffer, createTexture, createSampler: () => ({}),
    createBindGroupLayout: (desc) => desc, createPipelineLayout: (desc) => desc,
    createBindGroup(desc) { checkGroup(desc); return desc },
    createComputePipeline: pipeline, createRenderPipeline: pipeline,
    createComputePipelineAsync: async (desc) => pipeline(desc), createRenderPipelineAsync: async (desc) => pipeline(desc),
    createCommandEncoder: () => ({
      beginComputePass: run('compute'), beginRenderPass: run('render'),
      copyBufferToBuffer() {}, copyTextureToTexture(from, to) { copies.push([from.texture.label, to.texture.label]) }, clearBuffer() {}, finish: () => ({}),
    }),
    queue: {
      writeBuffer(buf, _offset, data) {
        const bytes = ArrayBuffer.isView(data) ? data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) : data.slice(0)
        written.set(buf.label, new Float32Array(bytes, 0, bytes.byteLength >> 2))
      },
      writeTexture() {}, submit() {}, onSubmittedWorkDone: async () => {},
    },
  }
  return { device, textures, pipelines, modules, passes, copies, written }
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

const HALF = [32, 32]
const RENDER = GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING

/**
 * The real marcher, GI and ReSTIR by the light of one clustered lamp, past the frames that wait for the shading
 * pipelines. `fold` turns the switch on after those. `draw` returns the frame's passes.
 */
async function scene({ gi: withGi = true, fold = false, ...options } = {}) {
  const stub = stubDevice(), { device } = stub
  const m = await marcher(device, 'rgba16float', stubWorld(device), false, false, [64, 64], {
    qualityTier: 'high', phone: false, gtao: false, gi: true, sparseVis: false, splitRefl: true, fastShade: false, deferNonCritical: false, ...options,
  })
  const clustered = await m.localLights.initClustered(64), stats = clustered.stats
  clustered.stats = () => ({ ...stats(), lightCount: 1 })
  const gi = withGi ? await createVoxelGI(device, { maxSize: HALF, skipPrivateScratch: true, demand: false }) : null
  const restir = await createRestirDI(device, { maxSize: HALF, evalMode: 'scene', skipPrivateScratch: true })
  m.setExternalPasses({ gi, restir })
  await m.whenWarm()
  const target = {
    color: device.createTexture({ label: 'to-color', size: [64, 64], format: 'rgba16float', usage: RENDER }).createView(),
    depth: device.createTexture({ label: 'to-depth', size: [64, 64], format: 'depth32float', usage: RENDER }).createView(),
    size: [64, 64], allocSize: [64, 64], format: 'rgba16float',
  }
  const view = { eye: [32, 24, 32], forward: [0, 0, -1], right: [1, 0, 0], up: [0, 1, 0], tanHalf: 0.7 }
  let time = 0
  const draw = (extra = {}) => {
    stub.passes.length = stub.copies.length = 0
    m.draw(device.createCommandEncoder(), target, view, SHADOWS | MIRRORS, ++time, undefined, undefined, undefined, { giActive: withGi, restirActive: true, clusterActive: true, restirDt: 1 / 60, ...extra })
    const passes = [...stub.passes]
    return { pass: (label) => passes.find((p) => p.label === label), labels: passes.map((p) => p.label), copies: [...stub.copies] }
  }
  /** Draws until the fold's shaders are in: the frames before keep ReSTIR's own denoiser. */
  const foldIn = async () => { const first = draw(); await m.whenWarm(); return first }
  for (const giActive of [withGi, withGi, false, withGi]) { draw({ giActive }); await m.whenWarm() }
  m.restirFoldDenoise = fold
  return { stub, m, gi, draw, foldIn }
}

const at = (pass, binding, group = 0) => pass.groups[group].entries.find((e) => e.binding === binding)?.resource
const OWN = ['restir-denoise-temp', 'restir-denoise-1', 'restir-denoise-2']
const inOrder = (frame, labels) => {
  const found = labels.map((l) => frame.labels.indexOf(l))
  assert.ok(found.every((i, k) => i >= 0 && (k === 0 || i > found[k - 1])), `expected ${labels.join(' -> ')} in ${frame.labels.join(' -> ')}`)
}
const isLayer = (view, label, layer) => {
  assert.equal(view.texture.label, label)
  assert.deepEqual([view.base, view.count], [layer, 1], `${label} layer`)
}

test('by default ReSTIR denoises its own light, and nothing of the fold is compiled or allocated', async () => {
  const s = await scene()
  assert.equal(s.m.restirFoldDenoise, false)
  for (let i = 0; i < 2; i++) {
    const frame = s.draw()
    await s.m.whenWarm()
    inOrder(frame, ['march-refl-classify', 'march-refl-trace', 'march-refl-denoise', 'gi-trace', 'gi-svgf-temporal', 'restir-spatial-shade', ...OWN, 'march-shade'])
    assert.equal(s.m.restirFolded, false)
    isLayer(at(frame.pass('restir-denoise-2'), 3), 'march-restir-packed', 0)
  }
  assert.ok(!s.gi.lampsReady)
  assert.ok(![...s.stub.pipelines, ...s.stub.modules].some((d) => /lamps/.test(d.label ?? '')), 'no fold shader or pipeline')
  assert.ok(!s.stub.textures.some((t) => /lamp-spec-hist/.test(t.label)), 'no fold history')
  assert.deepEqual(s.stub.textures.filter((t) => /^gi-hist-/.test(t.label)).map((t) => t.layers), [1, 1], 'the GI history has one layer')
})

test('folded, ReSTIR hands its raw pair to the two denoisers, which write the layers the shade reads', async () => {
  const s = await scene({ fold: true })
  assert.ok(!s.stub.pipelines.some((p) => /lamps/.test(p.label)), 'nothing of it before a frame asks')
  inOrder(await s.foldIn(), OWN)
  assert.deepEqual(s.stub.pipelines.filter((p) => /lamps/.test(p.label)).map((p) => p.label).sort(), ['gi-svgf-atrous-lamps', 'gi-svgf-temporal-lamps', 'march-refl-denoise-lamps'])

  const frames = []
  for (let i = 0; i < 3; i++) {
    const frame = s.draw()
    assert.equal(s.m.restirFolded, true)
    inOrder(frame, ['march-refl-classify', 'march-refl-raw-clear', 'march-refl-trace', 'restir-ris-initial', 'restir-temporal-reuse', 'restir-spatial-shade', 'gi-trace', 'gi-svgf-temporal', 'gi-svgf-atrous-1', 'gi-svgf-atrous-2', 'march-refl-denoise', 'march-shade'])
    for (const label of OWN) assert.ok(!frame.labels.includes(label), `${label} is left out`)
    assert.ok(!frame.copies.flat().some((l) => /restir/.test(l)), 'no copy of the lamps')

    const shade = frame.pass('restir-spatial-shade'), temporal = frame.pass('gi-svgf-temporal'), den = frame.pass('march-refl-denoise')
    const [a1, a2] = [frame.pass('gi-svgf-atrous-1'), frame.pass('gi-svgf-atrous-2')]
    assert.equal(temporal.pipeline.label, 'gi-svgf-temporal-lamps')
    assert.equal(den.pipeline.compute.entryPoint, 'cs_refl_denoise_lamps')
    // The raw pair, passed on with nothing between.
    assert.equal(at(temporal, 14).texture, at(shade, 6).texture, 'raw diffuse')
    assert.equal(at(temporal, 15).texture, at(shade, 7).texture, 'raw specular, for its reject flag')
    assert.equal(at(den, 22, 1).texture, at(shade, 7).texture, 'raw specular')
    assert.notEqual(at(temporal, 0).texture, at(temporal, 14).texture, 'the GI is another signal')
    assert.notEqual(at(den, 9, 1).texture, at(den, 22, 1).texture, 'the reflections are another signal')
    // Diffuse: history layer 1, two wavelet passes, the shade's layer 0.
    isLayer(at(a1, 5), at(temporal, 7).texture.label, 1)
    assert.equal(at(a1, 6).texture, at(a2, 5).texture)
    isLayer(at(a2, 6), 'march-restir-packed', 0)
    // Specular: its own history, the shade's layer 1.
    isLayer(at(den, 27, 1), 'march-restir-packed', 1)
    assert.deepEqual(den.size, [4, 4, 1], 'every half-res pixel')
    const shaded = at(frame.pass('march-shade'), 5, 1)
    assert.equal(shaded.texture, at(a2, 6).texture, 'the shade reads what the fold wrote')
    if (frame.labels.includes('gi-svgf-atrous-4')) assert.equal(frame.pass('gi-svgf-atrous-4').pipeline.label, 'gi-svgf-atrous', 'step 4 is the GI alone')
    frames.push({ frame, lampKeep: s.stub.written.get('gi-temporal-ubo')[31], lampAlpha: s.stub.written.get('gi-temporal-ubo')[27], spec: [...s.stub.written.get('march-lamp-fold-params')] })
  }

  // Each history is last frame's output.
  for (let i = 1; i < 3; i++) {
    const [was, now] = [frames[i - 1].frame, frames[i].frame]
    isLayer(at(now.pass('gi-svgf-temporal'), 16), at(was.pass('gi-svgf-temporal'), 7).texture.label, 1)
    assert.equal(at(now.pass('march-refl-denoise'), 25, 1).texture, at(was.pass('march-refl-denoise'), 26, 1).texture)
  }
  assert.deepEqual(frames.map((f) => f.lampKeep), [0, 1, 1], 'the diffuse history starts empty')
  assert.deepEqual(frames.map((f) => f.spec[0]), [0, 1, 1], 'and the specular one')
  assert.ok(Math.abs(frames[1].lampAlpha - DENOISE_ALPHA_60HZ) < 1e-4, 'the blend ReSTIR uses at 60 Hz')
  assert.ok(Math.abs(frames[1].spec[1] - DENOISE_ALPHA_60HZ * 1.25) < 1e-4)

  // A cut drops both; steady frames allocate nothing.
  const before = s.stub.textures.length
  s.draw({ restirReset: true })
  assert.equal(s.stub.written.get('gi-temporal-ubo')[31], 0)
  assert.equal(s.stub.written.get('march-lamp-fold-params')[0], 0)
  s.draw(); s.draw()
  assert.equal(s.stub.textures.length, before, 'no texture made by a steady frame')
})

test('with the GI shed the lamps are still denoised, over zero GI, and the shade gets none', async () => {
  const s = await scene({ fold: true })
  await s.foldIn()
  s.draw()
  for (let i = 0; i < 2; i++) {
    const frame = s.draw({ giActive: false })
    assert.equal(s.m.restirFolded, true)
    assert.equal(s.m.giRan, false)
    assert.ok(!frame.labels.some((l) => l === 'gi-trace' || /^gi-(?:vox|inject|mip)/.test(l)), `no trace: ${frame.labels.join(' -> ')}`)
    inOrder(frame, ['restir-spatial-shade', 'gi-svgf-temporal', 'gi-svgf-atrous-1', 'gi-svgf-atrous-2', 'march-refl-denoise', 'march-shade'])
    assert.equal(at(frame.pass('gi-svgf-temporal'), 0).texture.label, 'march-moonshot-fallback', 'zero GI in')
    assert.equal(at(frame.pass('march-shade'), 4, 1).texture.label, 'march-moonshot-fallback', 'zero GI to the shade')
    const ubo = s.stub.written.get('gi-temporal-ubo')
    assert.deepEqual([ubo[11], ubo[31], ubo[35]], [1, 1, 0], 'GI history off, lamp history kept, GI not live')
  }
  // The trace comes back to an empty GI history and the lamps' own.
  s.draw()
  const ubo = s.stub.written.get('gi-temporal-ubo')
  assert.deepEqual([ubo[11], ubo[31], ubo[35]], [1, 1, 1])
  s.draw()
  assert.equal(s.stub.written.get('gi-temporal-ubo')[11], 0)
})

test('the switch works both ways in one build, and engine.off reaches the same frame', async () => {
  const s = await scene()
  s.draw()
  s.m.ablate = new Set([RESTIR_OWN_DENOISE])
  await s.foldIn()
  s.draw()
  assert.equal(s.m.restirFolded, true)
  s.m.ablate = null
  const alphas = [0, 1].map(() => {
    const frame = s.draw()
    inOrder(frame, [...OWN, 'march-shade'])
    assert.equal(s.m.restirFolded, false)
    assert.equal(frame.pass('gi-svgf-temporal').pipeline.label, 'gi-svgf-temporal')
    assert.equal(frame.pass('march-refl-denoise').pipeline.label, 'march-refl-denoise')
    return s.stub.written.get('restir-params')[50]
  })
  assert.equal(alphas[0], 1, 'its history stood still while folded: the first frame back takes the new light whole')
  assert.ok(Math.abs(alphas[1] - DENOISE_ALPHA_60HZ) < 1e-4)
  s.m.restirFoldDenoise = true
  s.draw()
  assert.equal(s.m.restirFolded, true)
  assert.equal(s.stub.written.get('gi-temporal-ubo')[31], 0, 'the lamp histories start anew after a frame without the fold')
  assert.equal(s.stub.written.get('march-lamp-fold-params')[0], 0)
})

test('a frame that cannot fold keeps ReSTIR\'s own denoiser', async () => {
  const noGi = await scene({ gi: false, fold: true })
  await noGi.foldIn()
  inOrder(noGi.draw(), OWN)
  const noRefl = await scene({ splitRefl: false, fold: true })
  await noRefl.foldIn()
  inOrder(noRefl.draw(), OWN)
  for (const s of [noGi, noRefl]) {
    assert.equal(s.m.restirFolded, false)
    assert.ok(!s.stub.pipelines.some((p) => /lamps/.test(p.label)), 'and compiles nothing for it')
  }
})

test('releasing the screen targets drops the fold\'s history, and the next frame starts anew', async () => {
  const s = await scene({ fold: true })
  await s.foldIn()
  s.draw(); s.draw()
  s.m.releaseScreenTargets()
  assert.ok(s.stub.textures.filter((t) => /^march-lamp-spec-hist/.test(t.label)).every((t) => t.destroyed))
  s.draw()
  assert.equal(s.m.restirFolded, true)
  assert.equal(s.stub.written.get('march-lamp-fold-params')[0], 0)
  s.m.destroy()
  assert.ok(s.stub.textures.filter((t) => /^march-lamp-spec-hist/.test(t.label)).every((t) => t.destroyed))
})
