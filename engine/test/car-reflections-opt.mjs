// CPU only. WS1 slice R6 (#2646): what engine/page/car-reflections.ts skips because its result is already known, and the
// `carReflCull` switch in `engine.off` that puts it back for a paired A/B. Checks, on the shaders as built and a stub device:
//   1. naga accepts every module as shipped and with the switch fixed on and off.
//   2. The trace's packed-word test names exactly the pixels the surface test could accept (both run here, from their WGSL).
//   3. The filter's and the composite's early exits look at the texels the work behind them would read.
//   4. A dry frame's rays cannot reach past the two mips it builds.
//   5. The switch is a uniform bit: both arms use the same pipelines, passes, bind groups and targets, and nothing is made
//      in a steady frame.
// It cannot see the picture. test/car-reflections.mjs draws both arms on a GPU and compares them texel for texel.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

globalThis.GPUBufferUsage ??= { COPY_DST: 8, UNIFORM: 64, STORAGE: 128 }
globalThis.GPUTextureUsage ??= { COPY_DST: 2, TEXTURE_BINDING: 4, STORAGE_BINDING: 8 }
globalThis.GPUShaderStage ??= { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 }

const {
  CAR_REFL_CULL, CAR_REFL_CULL_FLAG, CAR_REFL_DRY_MIPS, CAR_REFL_SHADERS, carReflMipLevels, createCarReflections,
} = await import('../page/car-reflections.ts')

const plain = (wgsl) => wgsl.replace(/\/\/[^\n]*/g, '').replace(/\s+/g, ' ')
const { trace, filter, composite } = Object.fromEntries(Object.entries(CAR_REFL_SHADERS).map(([k, v]) => [k, plain(v)]))
/** A WGSL function's body, braces left off. */
const body = (wgsl, name) => {
  const from = wgsl.indexOf(`fn ${name}(`)
  assert.ok(from >= 0, name)
  const open = wgsl.indexOf('{', from)
  let depth = 0, i = open
  do { depth += wgsl[i] === '{' ? 1 : wgsl[i] === '}' ? -1 : 0; i++ } while (depth)
  return wgsl.slice(open + 1, i - 1)
}
const js = (wgsl) => wgsl.replace(/\b(\d+)u\b/g, '$1').replace(/\blet\b/g, 'const')
/** The right-hand side of a function's one `let name = ...;`. */
const rhs = (source, name) => {
  const got = [...source.matchAll(new RegExp(`let ${name} = ([^;]+);`, 'g'))]
  assert.equal(got.length, 1, `one let ${name}`)
  return js(got[0][1])
}
const before = (source, first, then) => {
  const a = source.indexOf(first), b = source.indexOf(then)
  assert.ok(a >= 0 && b >= 0, `${first} | ${then}`)
  assert.ok(a < b, `${first} comes before ${then}`)
}
const CULL = 'fn crCull() -> bool { return (u.srcDims.w & 64u) != 0u; }'

test('naga accepts every module as shipped, and with the cull fixed on and off', () => {
  const naga = [process.env.NAGA, join(homedir(), '.cargo/bin/naga')].find((p) => p && existsSync(p)) ?? 'naga'
  assert.equal(spawnSync(naga, ['--version']).status, 0, 'expected naga at $NAGA, ~/.cargo/bin/naga, or on PATH')
  const dir = mkdtempSync(join(tmpdir(), 'car-refl-opt-naga-'))
  try {
    assert.deepEqual(Object.keys(CAR_REFL_SHADERS).sort(), ['composite', 'filter', 'mip', 'prep', 'trace'])
    for (const [stage, wgsl] of Object.entries(CAR_REFL_SHADERS)) for (const arm of ['shipped', 'true', 'false']) {
      if (arm !== 'shipped' && stage !== 'mip') assert.ok(wgsl.includes(CULL), stage)
      const file = join(dir, `${stage}-${arm}.wgsl`)
      writeFileSync(file, arm === 'shipped' ? wgsl : wgsl.replace(CULL, `fn crCull() -> bool { return ${arm}; }`))
      const got = spawnSync(naga, [file], { encoding: 'utf8' })
      assert.equal(got.status, 0, `${stage} ${arm}:\n${got.stderr || got.stdout}`)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('the helpers this slice added have one way out', () => {
  assert.equal(CAR_REFL_CULL_FLAG, 64, 'the bit crCull reads')
  assert.equal(CAR_REFL_CULL, 'carReflCull', 'the name the ledger is given; overlay-pass checks that the game passes it on')
  for (const [wgsl, names] of [[trace, ['crCanWet', 'crCull', 'crMayReflect', 'crNoSurface']], [filter, ['crNoCarNear']], [composite, ['crUpTexels', 'crConfPeak']]]) {
    for (const name of names) assert.equal(body(wgsl, name).match(/\breturn\b/g).length, 1, name)
  }
})

test('trace: the packed-word test accepts exactly what the surface test could', () => {
  const surface = body(trace, 'crEvalSurface')
  // The surface test's own conditions, with every distance, height and overlay in its favour.
  const oracle = new Function('packed', 'u', 'crWindowGlass', 'crCanWet', `
    const waterFace = () => true, p = { y: 0 }, v1 = { x: 1, y: 1 };
    const faceIdx = ${rhs(surface, 'faceIdx')}, rawStuff = ${rhs(surface, 'rawStuff')};
    const isGlass = ${rhs(surface, 'isGlass')}, isWater = ${rhs(surface, 'isWater')}, wetOn = ${rhs(surface, 'wetOn')};
    return (${rhs(surface, 'hasPane')}) || ((${rhs(surface, 'hitValid')}) && (isGlass || isWater || wetOn));`)
  assert.match(surface, /if \(isGlass \|\| isWater \|\| wetOn\) \{/, 'these three are all a hit can be')
  assert.equal(surface.match(/CrSurface\(true,/g).length, 2, 'a pane, or one of the three')
  const glass = new Function('packed', js(body(trace, 'crWindowGlass')))
  const canWet = new Function('rawStuff', js(body(trace, 'crCanWet')))
  const may = new Function('packed', 'u', 'crWindowGlass', 'crCanWet', js(body(trace, 'crMayReflect')))
  let yes = 0, no = 0
  for (const w of [0, 4, 8, 12]) for (const y of [0, 0.01, 0.011, 1]) {
    const u = { srcDims: { w }, weatherDay: { y }, gridInfo: { w: 1600 }, tuning: { w: 0 } }
    for (let k = 0; k < 16 * 8 * 16; k++) {
      const packed = (k & 15) | ((k >> 4 & 7) << 20) | ((k >> 7 & 1) << 7) | ((k >> 8 & 1) << 8) | ((k >> 9 & 1) << 23) | ((k >> 10 & 1) << 24)
      const want = oracle(packed, u, glass, canWet)
      assert.equal(may(packed, u, glass, canWet), want, `packed 0x${packed.toString(16)}, flags ${w}, wetness ${y}`)
      if (want) yes++; else no++
    }
  }
  assert.ok(yes > 1000 && no > 1000, `${yes} may, ${no} may not`)

  const main = body(trace, 'cs_car_refl_trace')
  before(main, 'if (!crCull() || crMayReflect(v0.w)) {', 'textureLoad(trVis1')
  before(main, 'if (!crCull() || crMayReflect(v0.w)) {', 'textureLoad(trDepth')
  before(main, 'surf = crEvalSurface(', 'if (!surf.valid')
})

test('filter: it skips only where its own nine texels hold no car', () => {
  const main = body(filter, 'cs_car_refl_filter'), near = body(filter, 'crNoCarNear')
  before(main, 'if (!crCull() || curTag >= 0.5) { v1C = textureLoad(fltVis1', 'if (curTag < 0.5)')
  before(main, 'if (crCull() && rawC.a <= 0.0 && crNoCarNear(coord, maxT, stretchY)) { textureStore(fltOut, coord, vec4f(0.0)); return; }', 'for (var oy = -1')
  // The same offsets, clamped the same way.
  assert.match(main, /let stepOff = vec2i\(ox, oy \* stretchY\); let nCoord = clamp\(coord \+ stepOff, vec2i\(0\), maxT\);/)
  assert.match(near, /for \(var i = 0; i < 9 && none; i\+\+\) \{ let stepOff = vec2i\(i % 3 - 1, \(i \/ 3 - 1\) \* stretchY\); none = textureLoad\(fltRawIn, clamp\(coord \+ stepOff, vec2i\(0\), maxT\), 0\)\.a <= 0\.0; \}/)
  // With no confidence gathered the long way ends at zero too: history's is clamped to the same nought, and colour goes with it.
  assert.match(main, /let clampedConf = clamp\(hTap\.a, minConf, maxConf\);/)
  assert.match(main, /let finalCol = select\(vec3f\(0\.0\), outPremul \/ max\(outConf, 1e-4\), outConf > 1e-4\);/)
})

test('composite: asks for a car before it works out the surface', () => {
  const main = body(composite, 'evalComposite'), peak = body(composite, 'crConfPeak'), up = body(composite, 'crUpTexels')
  before(main, 'if (wanted && crCull()) { wanted = crConfPeak(px) > 0.003; } if (!wanted) { return res; }', 'textureLoad(')
  assert.match(main, /if \(conf <= 0\.003\) \{ return res; \}/, 'the same threshold the long way ends on')
  assert.match(main, /let up = crUpTexels\(px, maxT\); let b0 = up\.xy; let b1 = up\.zw;/, 'both read the same texels')
  for (const at of ['px', 'b.xy', 'b.zy', 'b.xw', 'b.zw']) assert.ok(peak.includes(`textureLoad(cmpRefl, ${at}, 0).a`), at)
  // The resolve falls back on the pixel's own texel, so that one has to be among the four.
  assert.match(main, /let ownCoord = clamp\(px >> vec2u\(1u\), vec2i\(0\), maxT\);/)
  assert.match(up, /^ let f = \(vec2f\(px\) - vec2f\(0\.5\)\) \* 0\.5; let b0 = clamp\(vec2i\(floor\(f\)\), vec2i\(0\), maxT\); return vec4i\(b0, min\(b0 \+ vec2i\(1\), maxT\)\); $/)
  for (const full of [1, 2, 3, 8, 1289, 3384]) {
    const maxT = Math.ceil(full / 2) - 1
    for (let px = 0; px < full; px++) {
      const b0 = Math.min(Math.max(Math.floor((px - 0.5) * 0.5), 0), maxT), own = Math.min(px >> 1, maxT)
      assert.ok(own === b0 || own === Math.min(b0 + 1, maxT), `pixel ${px} of ${full}`)
    }
  }
})

test('a dry frame builds only the mips its rays can sample', () => {
  const surface = body(trace, 'crEvalSurface')
  const dry = [...surface.matchAll(/(?<!var )effRough = ([\d.]+);/g), ...surface.matchAll(/CrSurface\(true, false, true, false, mirror, ([\d.]+),/g)].map((m) => Number(m[1]))
  assert.equal(dry.length, 3, 'glass, water and a pane: every other roughness is a wet one')
  const line = trace.match(/let coneSpread = surf\.effRough \* smoothstep\([^)]*\); let mipLevel = clamp\(coneSpread \* ([\d.]+) \+ max\(surf\.effRough - ([\d.]+), 0\.0\) \* ([\d.]+), 0\.0, u\.tuning\.z\);/)
  assert.ok(line, 'the mip is chosen as this test reads it')
  const [cone, from, slope] = line.slice(1).map(Number)
  const highest = Math.max(...dry.map((r) => r * cone + Math.max(r - from, 0) * slope))
  assert.ok(Math.ceil(highest) + 1 <= CAR_REFL_DRY_MIPS, `mip ${highest} is read from ${Math.ceil(highest) + 1} levels`)
  // The shader is wet above f32(0.01): never where the page says dry.
  for (const wetness of [0, 0.005, 0.01]) {
    assert.equal(carReflMipLevels(4, wetness, true), 2)
    assert.ok(!(Math.fround(wetness) > Math.fround(0.01)))
  }
  assert.equal(carReflMipLevels(4, 0.0101, true), 4)
  assert.equal(carReflMipLevels(1, 0, true), 1)
  assert.equal(carReflMipLevels(4, 0, false), 4)
  assert.equal(carReflMipLevels(4, NaN, true), 2, 'NaN is not over 0.01 for the shader either')
})

test('trace: the march to a car asks crCarTexel at every step, and a person\'s march takes people only (#3140)', () => {
  const main = body(trace, 'cs_car_refl_trace'), march = main.slice(main.indexOf('for (var si = 0u'))
  // The step, each halving, and the last look. A halving that takes people leaves the car's own stand-in where its picture was.
  assert.deepEqual(march.match(/crCarTexel\(\w+\.g\)/g), ['crCarTexel(dm.g)', 'crCarTexel(mdm.g)', 'crCarTexel(hdm.g)'])
  assert.deepEqual(march.match(/\w+\.g [<>]=? [\d.]+/g), ['dm.g < 0.5'], 'the only other question is whether nothing covers the pixel')
  assert.equal(body(trace, 'crCarTexel').trim(), 'return kind > 0.5 && kind < 1.5;')
  assert.match(body(trace, 'crMarchPerson'), /on = dm\.g > 1\.5 &&/)
  // Nothing divides by a number of steps that may be none.
  assert.match(main, /let steps = u32\(max\(u\.tuning\.x, 8\.0\)\);/)
})

function stubDevice() {
  const made = { pipelines: [], groups: 0, textures: 0, buffers: 0 }
  const uniform = new Map()
  const pipeline = async (desc) => { made.pipelines.push(desc.label); return { label: desc.label } }
  return {
    made, uniform,
    features: new Set(), limits: {}, lost: new Promise(() => {}),
    pushErrorScope() {}, popErrorScope: async () => null,
    createShaderModule: ({ label }) => ({ label, getCompilationInfo: async () => ({ messages: [] }) }),
    createBuffer: (desc) => { made.buffers++; return { ...desc, destroy() {} } },
    createTexture: (desc) => { made.textures++; return { ...desc, createView: () => ({ of: desc.label }), destroy() {} } },
    createSampler: () => ({}),
    createBindGroupLayout: (desc) => desc, createPipelineLayout: (desc) => desc,
    createBindGroup: (desc) => { made.groups++; return desc },
    createComputePipelineAsync: pipeline, createRenderPipelineAsync: pipeline,
    queue: {
      writeTexture() {},
      writeBuffer: (buffer, _at, data) => { if (buffer.label === 'car-refl-u') uniform.set('flags', new Uint32Array(data.slice(0))[55]) },
    },
  }
}

test('the switch: a uniform bit, the same passes and pipelines, and fewer mips when dry', async () => {
  const device = stubDevice(), pass = createCarReflections(device, 'rgba16float')
  for (const tier of ['low', 'med', 'high', 'ultra']) await pass.warm(tier)
  const pipelines = [...device.made.pipelines]
  assert.equal(pipelines.length, 12, `no pipeline of its own: ${pipelines}`)

  const view = { eye: [516_000, 142, 664_000], forward: [0, 0, 1], right: [1, 0, 0], up: [0, 1, 0], tanHalf: 0.56 }
  const [sceneColorView, sceneDepthView, vis0View, vis1View, staticReflView] = [{}, {}, {}, {}, {}]
  const car = { pos: [516_000, 120, 664_080], rot: [0, 0, 0, 1], off: [22, 0, 10], size: [44, 14, 20], paint: [0.6, 0.6, 0.6], cabinFrac: 0.4, headLamp: 1, brakeLamp: 0, revLamp: 0, strobeRed: 0, strobeBlue: 0 }
  const frame = (quality, wetness, cull) => {
    const passes = []
    const encoder = { beginComputePass: ({ label }) => ({ setPipeline() {}, setBindGroup() {}, end() {}, dispatchWorkgroups: (x, y) => passes.push(`${label} ${x}x${y}`) }) }
    const ran = pass.prepare({
      encoder, quality, view, size: [640, 360], allocSize: [640, 360], sceneColorView, sceneDepthView, vis0View, vis1View,
      staticReflView, staticReflDims: [320, 180], bodies: [car], rain: wetness, wetness, nightDark: 0.5, day: 0.5, rainMode: 1, time: 1,
      sunDir: [0, 1, 0], shownDirect: 1, sunColor: [1, 1, 1], ambientColor: [0.3, 0.3, 0.3], ndcJitter: [0, 0], cameraCut: false,
      writeReactive: true, ...(cull === undefined ? {} : { cull }),
    })
    let drew = 0
    pass.record({ setPipeline() {}, setBindGroup() {}, draw: () => drew++ }, true)
    return { ran, passes, drew, flag: (device.uniform.get('flags') & CAR_REFL_CULL_FLAG) !== 0, culled: pass.stats.culled }
  }
  const mips = (f) => f.passes.filter((p) => p.startsWith('car-refl-mip-')).map((p) => p.split(' ')[0].at(-1)).join()
  const rest = (f) => f.passes.filter((p) => !p.startsWith('car-refl-mip-'))

  for (const [tier, all] of [['low', ''], ['med', '1,2'], ['high', '1,2'], ['ultra', '1,2,3']]) {
    const on = frame(tier, 0.9), off = frame(tier, 0.9, false)
    assert.deepEqual([on.ran, on.flag, on.culled, on.drew], [true, true, true, 1], `${tier}: on unless told otherwise`)
    assert.deepEqual([off.ran, off.flag, off.culled, off.drew], [true, false, false, 1], `${tier}: off`)
    assert.deepEqual(on.passes, off.passes, `${tier}: wet, the arms dispatch the same`)
    assert.equal(mips(on), all, tier)
    if (tier === 'high' || tier === 'ultra') {
      const dry = frame(tier, 0, true), long = frame(tier, 0, false)
      assert.equal(mips(dry), '1', `${tier}: dry`)
      assert.equal(mips(long), all, `${tier}: dry, with the switch off`)
      assert.deepEqual(rest(dry), rest(long), `${tier}: nothing else is left out`)
      assert.equal(mips(frame(tier, 0.9, true)), all, `${tier}: whole again in the frame the rain starts`)
    }
  }
  const { groups, textures, buffers } = device.made
  for (let i = 0; i < 6; i++) for (const cull of [true, false]) frame('ultra', i % 2, cull)
  assert.deepEqual({ ...device.made, pipelines: device.made.pipelines.length }, { pipelines: 12, groups, textures, buffers }, 'a steady frame makes nothing, whichever arm')
  assert.equal(frame('off', 0.9).ran, false)
  assert.equal(pass.stats.culled, false, 'a frame that did not run culled nothing')
  pass.destroy()
})
