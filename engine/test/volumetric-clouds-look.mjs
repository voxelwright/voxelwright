// Headless static WGSL + CPU raymarch regression checks for engine/page/volumetric-clouds.ts (#1096).
//
// Runs with zero browser / zero GPU:
//   1. Captures all 8 WGSL shader modules from createVolumetricClouds() on a stub GPUDevice and validates
//      balanced delimiters, reserved words, template completeness, uniform struct sizes, bind-group layout
//      parity, exact 120 km LCM tile wrapping, and raymarch step/tap budget (cost <= main).
//   2. Executes the real WGSL bodies of heightGradient() and evalSunEnergy() in JS to guard the grounded
//      cumulus dome profile, Beer-Lambert lobe self-shadow contrast, sunlit rim response, and HG silver lining.
//   3. Evaluates CPU copies of the LUTs (shipped sizes, 8-bit texels), density, occupancy and raymarcher across
//      pier-day and golden-hour (default & Style C; the density copy is pinned to its WGSL) to assert:
//        - Defect 1: 0% interior detail-erosion blue pinholes (while legacy main erosion fails > 50%).
//        - Defect 2: golden-hour inner billow structure & warm-rim vs cool-shadow separation.
//        - Defect 3: sculpted midday & golden-hour shaded lobe dynamic range (p90/p15).
//        - Defect 4: grounded base envelope with < 2% detached sub-puff columns (legacy main fails > 5%).
//        - Defect 5: golden-hour 4-/8-px lattice sensitivity — parity-balanced Latin-square 4x4 schedule,
//          per-block aperiodic bijection & spatial age decorrelation, bounded low-tau sunlit rim slope,
//          half-step dense-wall entry refinement, and jitter-tolerant golden-hour rim reprojection.
//        - MACRO_WGSL conservative occupancy: 0 false-negative skipped cloud samples across all regimes.
//
//   node --test engine/test/volumetric-clouds-look.mjs
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'
import {
  CLOUD_LUT_DIMS,
  createVolumetricClouds,
  DEFAULT_CLOUD_SHELL,
  VOLUMETRIC_CLOUDS_WGSL,
  volumetricCloudsBindings,
} from '../page/volumetric-clouds.ts'

// WGSL keywords & reserved words (W3C WGSL 15.1-15.2 + raw-webgpu skill traps).
const RESERVED = new Set(`alias break case const const_assert continue continuing default diagnostic discard else enable
false fn for if let loop override requires return struct switch true var while NULL Self abstract active alignas alignof
as asm asm_fragment async attribute auto await become binding_array cast catch class co_await co_return co_yield
coherent column_major common compile compile_fragment concept const_cast consteval constexpr constinit crate debugger
decltype delete demote demote_to_helper do dynamic_cast enum explicit export extends extern external fallthrough filter
final finally friend from fxgroup get goto groupshared highp impl implements import inline instanceof interface layout
lowp macro macro_rules match mediump meta mod module move mut mutable namespace new nil noexcept noinline
nointerpolation non_coherent noncoherent noperspective null nullptr of operator package packoffset partition pass patch
pixelfragment precise precision premerge priv protected pub public readonly ref regardless register reinterpret_cast
require resource restrict self set shared sizeof smooth snorm static static_assert static_cast std subroutine super
target template this thread_local throw trait try type typedef typeid typename typeof union unless unorm unsafe unsized
use using varying virtual volatile wgsl where with writeonly yield half far sample`.split(/\s+/))

// Polyfill minimal WebGPU enum bitflags for headless stub capture.
globalThis.GPUShaderStage ??= { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 }
globalThis.GPUTextureUsage ??= { COPY_SRC: 1, COPY_DST: 2, TEXTURE_BINDING: 4, STORAGE_BINDING: 8, RENDER_ATTACHMENT: 16 }
globalThis.GPUBufferUsage ??= { MAP_READ: 1, MAP_WRITE: 2, COPY_SRC: 4, COPY_DST: 8, INDEX: 16, VERTEX: 32, UNIFORM: 64, STORAGE: 128, INDIRECT: 256, QUERY_RESOLVE: 512 }

const capturedShaders = new Map()
const capturedBgls = new Map()
const capturedBuffers = new Map()
{
  const stubTex = () => ({ createView: () => ({}), destroy: () => {} })
  const stubPass = () => ({
    setPipeline: () => {}, setBindGroup: () => {}, dispatchWorkgroups: () => {},
    dispatchWorkgroupsIndirect: () => {}, setViewport: () => {}, setScissorRect: () => {},
    draw: () => {}, end: () => {},
  })
  const stubDevice = {
    createShaderModule: ({ label, code }) => {
      capturedShaders.set(label, code)
      return { label, code, getCompilationInfo: async () => ({ messages: [] }) }
    },
    createBindGroupLayout: (desc) => {
      if (desc.label) capturedBgls.set(desc.label, desc.entries)
      return desc
    },
    createPipelineLayout: (d) => d,
    createComputePipelineAsync: async (d) => ({ getBindGroupLayout: () => ({}), ...d }),
    createRenderPipelineAsync: async (d) => ({ getBindGroupLayout: () => ({}), ...d }),
    createBindGroup: (d) => d,
    createTexture: stubTex,
    createSampler: (d) => d,
    createBuffer: (d) => {
      if (d.label) capturedBuffers.set(d.label, d.size)
      return { size: d.size, destroy: () => {} }
    },
    createCommandEncoder: () => ({
      beginComputePass: stubPass, beginRenderPass: stubPass, clearBuffer: () => {}, finish: () => ({}),
    }),
    queue: { submit: () => {}, writeBuffer: () => {}, writeTexture: () => {} },
  }
  const clouds = await createVolumetricClouds(stubDevice, [1280, 720])
  clouds.destroy()
}

const stripComments = (w) => w.replace(/\/\/[^\n]*/g, '')

function extractFn(wgsl, name) {
  const clean = stripComments(wgsl)
  const re = new RegExp(`\\bfn\\s+${name}\\s*\\(`)
  const m = re.exec(clean)
  assert.ok(m, `function ${name} not found in WGSL`)
  let pDepth = 1, pStart = m.index + m[0].length, i = pStart
  for (; pDepth > 0 && i < clean.length; i++) {
    if (clean[i] === '(') pDepth++
    else if (clean[i] === ')') pDepth--
  }
  assert.equal(pDepth, 0, `unbalanced parameter parens in ${name}`)
  const params = clean.slice(pStart, i - 1)
  const brace = clean.indexOf('{', i)
  assert.ok(brace >= 0, `opening brace not found for ${name}`)
  let depth = 1, j = brace + 1
  for (; depth > 0 && j < clean.length; j++) {
    if (clean[j] === '{') depth++
    else if (clean[j] === '}') depth--
  }
  assert.equal(depth, 0, `unbalanced braces in ${name}`)
  return { params, body: clean.slice(brace + 1, j - 1) }
}

function wgslStructBytes(wgsl, structName) {
  const clean = stripComments(wgsl)
  const m = new RegExp(`struct\\s+${structName}\\s*\\{([^}]*)\\}`).exec(clean)
  assert.ok(m, `struct ${structName} not found`)
  const types = [...m[1].matchAll(/:\s*([\w<>]+)/g)].map((x) => x[1])
  let bytes = 0
  for (const t of types) {
    if (t === 'vec4f' || t === 'vec4u' || t === 'vec4i') bytes += 16
    else if (t === 'mat4x4f') bytes += 64
    else assert.fail(`unexpected uniform field type ${t} in ${structName}`)
  }
  return bytes
}

// ── 1. Static WGSL structure, bindings, alignment, tile LCM, and cost budget ─

test('all 8 cloud WGSL modules and VOLUMETRIC_CLOUDS_WGSL pass structural, reserved-word, and layout checks', () => {
  const expectedLabels = [
    'vol-clouds-gen-shape',
    'vol-clouds-gen-detail',
    'vol-clouds-gen-weather',
    'vol-clouds-trace',
    'vol-clouds-disocc-args',
    'vol-clouds-reproject',
    'vol-clouds-composite-sky',
    'vol-clouds-occupancy',
  ]
  for (const label of expectedLabels) {
    assert.ok(capturedShaders.has(label), `missing shader module ${label}`)
  }

  const allSources = [...capturedShaders.entries(), ['VOLUMETRIC_CLOUDS_WGSL', `${VOLUMETRIC_CLOUDS_WGSL}\n${volumetricCloudsBindings(0, 0)}`]]
  for (const [label, src] of allSources) {
    const clean = stripComments(src)
    assert.doesNotMatch(clean, /\bundefined\b|\bNaN\b|\$\{/, `${label}: unresolved template interpolation`)
    for (const [open, close] of [['{', '}'], ['(', ')'], ['[', ']']]) {
      assert.equal(clean.split(open).length, clean.split(close).length, `${label}: balanced ${open}${close}`)
    }
    const declNames = [
      ...[...clean.matchAll(/\b(?:let|var|const)\s+(\w+)/g)].map((m) => m[1]),
      ...[...clean.matchAll(/\bfn\s+(\w+)/g)].map((m) => m[1]),
    ]
    const bad = declNames.filter((n) => RESERVED.has(n))
    assert.deepEqual(bad, [], `${label}: WGSL reserved identifiers: ${bad.join(', ')}`)
  }

  // Uniform struct sizes match allocated GPU buffer byte counts.
  const traceWgsl = capturedShaders.get('vol-clouds-trace')
  assert.equal(wgslStructBytes(traceWgsl, 'CloudUniforms'), capturedBuffers.get('vol-clouds-uniforms'), 'CloudUniforms byte size')
  assert.equal(wgslStructBytes(VOLUMETRIC_CLOUDS_WGSL, 'VolumetricCloudsParams'), capturedBuffers.get('vol-clouds-composite-u'), 'VolumetricCloudsParams byte size')
  assert.equal(wgslStructBytes(capturedShaders.get('vol-clouds-composite-sky'), 'CloudSkyCompositeUniforms'), 80, 'CloudSkyCompositeUniforms byte size')

  // Every @group(0) @binding(N) slot matches the explicit BindGroupLayout.
  const layoutPairs = [
    ['vol-clouds-trace', 'vol-clouds-trace-bgl'],
    ['vol-clouds-reproject', 'vol-clouds-reproject-bgl'],
    ['vol-clouds-disocc-args', 'vol-clouds-disocc-args-bgl'],
    ['vol-clouds-composite-sky', 'vol-clouds-comp-sky-bgl'],
  ]
  for (const [shaderLabel, bglLabel] of layoutPairs) {
    const clean = stripComments(capturedShaders.get(shaderLabel))
    const shaderBindings = [...clean.matchAll(/@group\(0\)\s+@binding\((\d+)\)/g)].map((m) => Number(m[1])).sort((a, b) => a - b)
    const layoutBindings = capturedBgls.get(bglLabel).map((e) => e.binding).sort((a, b) => a - b)
    assert.deepEqual(shaderBindings, layoutBindings, `${shaderLabel} bindings match ${bglLabel}`)
  }

  // Exact LCM wrap at 120 km (zero float32 noise wrap seams across weather, shape, and detail layers).
  const wrapSpan = DEFAULT_CLOUD_SHELL.weatherTileKm * 4
  assert.equal(wrapSpan, 120)
  for (const [k, tile] of [['weatherTileKm', DEFAULT_CLOUD_SHELL.weatherTileKm], ['shapeTileKm', DEFAULT_CLOUD_SHELL.shapeTileKm], ['detailTileKm', DEFAULT_CLOUD_SHELL.detailTileKm]]) {
    const ratio = wrapSpan / tile
    assert.ok(Math.abs(ratio - Math.round(ratio)) < 1e-9, `${k}=${tile} must divide wrapSpan=${wrapSpan} evenly (got ${ratio})`)
  }

  // GPU cost budget guard (step count & texture/noise taps <= main).
  const sampleBody = extractFn(traceWgsl, 'sampleCloudDensity').body
  const texSamples = (sampleBody.match(/textureSampleLevel\(/g) ?? []).length
  assert.ok(texSamples <= 3, `sampleCloudDensity texture taps ${texSamples} must be <= 3 (main budget)`)
  const lightBody = extractFn(traceWgsl, 'marchLightCone').body
  assert.match(lightBody, /for\s*\(\s*var\s+i\s*=\s*0\s*;\s*i\s*<\s*6\s*;\s*i\+\+\s*\)/, 'light march stays at 6 steps')
  assert.match(lightBody, /sampleCloudDensity\([^)]*,\s*i\s*<\s*2\)/, 'detail texture only sampled on first 2 light steps')
  const genShapeBody = extractFn(capturedShaders.get('vol-clouds-gen-shape'), 'cs_gen_shape').body
  assert.doesNotMatch(genShapeBody, /\bworleyFbm3\b/, 'cs_gen_shape uses single-octave worley3 (cheaper & sharper than worleyFbm3)')
})

// ── 2. Direct WGSL execution of heightGradient() and evalSunEnergy() ─────────

function compileScalarWgslFn(wgsl, name, prelude = '') {
  const { params, body } = extractFn(wgsl, name)
  const argNames = [...params.matchAll(/(\w+)\s*:/g)].map((m) => m[1])
  const jsBody = body
    .replace(/\blet\s+(\w+)\s*=\s*/g, 'const $1 = ')
    .replace(/\bvar\s+(\w+)\s*=\s*/g, 'let $1 = ')
  const lib = `
    const CLOUD_PI = Math.PI;
    const CLOUD_INV_4PI = 1 / (4 * Math.PI);
    const max = Math.max, min = Math.min, sqrt = Math.sqrt, exp = Math.exp;
    const clamp = (x, a, b) => Math.min(Math.max(x, a), b);
    const mix = (a, b, t) => a + (b - a) * t;
    const smoothstep = (e0, e1, x) => { const t = clamp((x - e0) / (e1 - e0), 0, 1); return t * t * (3 - 2 * t); };
    ${prelude}
  `
  return new Function(...argNames, lib + jsBody)
}

test('WGSL heightGradient() forms a grounded dome base and evalSunEnergy() delivers sculpted lobe contrast', () => {
  const traceWgsl = capturedShaders.get('vol-clouds-trace')
  const heightGrad = compileScalarWgslFn(traceWgsl, 'heightGradient')
  const hgPhaseFn = compileScalarWgslFn(traceWgsl, 'hgPhase')
  const evalSun = compileScalarWgslFn(
    traceWgsl,
    'evalSunEnergy',
    `const u = { sunColG1: { w: 0.72 }, ambSkyG2: { w: -0.30 } };
     const hgPhase = ${hgPhaseFn.toString()};`,
  )

  // Grounded cumulus base envelope: zero near bottom cutoff, peak in lower body, smooth monotonic taper above.
  for (const cType of [0.2, 0.5, 0.78, 0.95]) {
    assert.equal(heightGrad(0.01, cType), 0, `cType=${cType}: zero residue at h=0.01`)
    assert.ok(heightGrad(0.14, cType) > 0.99, `cType=${cType}: full grounded base at h=0.14`)
    assert.equal(heightGrad(0.98, cType), 0, `cType=${cType}: clean top cutoff at h=0.98`)
    let prev = heightGrad(0.15, cType)
    for (let h = 0.16; h <= 0.98; h += 0.02) {
      const cur = heightGrad(h, cType)
      assert.ok(cur <= prev + 1e-6, `cType=${cType}: monotonic dome taper at h=${h.toFixed(2)} (${cur} <= ${prev})`)
      prev = cur
    }
  }

  // Sculpted lobe self-shadow contrast (Defect 3): sunlit lobe (tau=0.25) vs deep shadowed underside (tau=3.5).
  const sunlit = evalSun(0.25, 0.2)
  const midLobe = evalSun(1.2, 0.2)
  const shaded = evalSun(3.5, 0.2)
  const lobeRatio = sunlit / Math.max(shaded, 1e-6)
  assert.ok(lobeRatio >= 7.0, `sunlit/shaded direct ratio ${lobeRatio.toFixed(2)}x must be >= 7.0x for sculpted lobes`)
  assert.ok(sunlit > midLobe && midLobe > shaded, `monotone shadow falloff (${sunlit.toFixed(3)} > ${midLobe.toFixed(3)} > ${shaded.toFixed(3)})`)

  // Forward silver lining & golden-hour rim response (Defect 2 + GPU Test 2).
  const fwdRim = evalSun(0.5, 0.95)
  const antiRim = evalSun(0.5, -0.50)
  assert.ok(fwdRim / antiRim >= 2.2, `HG forward silver-lining ratio ${(fwdRim / antiRim).toFixed(2)}x must be >= 2.2x`)

  // Positive control: legacy main evalSunEnergy had weak ~2.3x lobe contrast because powder crushed tau=0.25.
  const legacyEvalSun = (tau, cosTheta) => {
    let scatter = 0, atten = 1, contrib = 1, phaseAtten = 1
    for (let oct = 0; oct < 3; oct++) {
      const beer = Math.exp(-tau * atten)
      const rawFwd = hgPhaseFn(cosTheta, 0.72 * phaseAtten)
      const fwd = rawFwd / (1 + rawFwd * 0.35)
      const ph = hgPhaseFn(cosTheta, -0.30 * phaseAtten) * 0.28 + fwd * 0.72
      scatter += contrib * beer * ph
      atten *= 0.42; contrib *= 0.55; phaseAtten *= 0.52
    }
    const powder = 1 - Math.exp(-tau * 2.0)
    const t = Math.max(0, Math.min(1, (cosTheta + 0.1) / 0.85))
    const pb = (0.32 + 0.68 * powder) * (1 - t * t * (3 - 2 * t)) + t * t * (3 - 2 * t)
    return scatter * pb * 4 * Math.PI
  }
  assert.ok(legacyEvalSun(0.25, 0.2) / legacyEvalSun(3.5, 0.2) < 3.0, 'positive control: legacy main fails sculpted lobe contrast')
})

// ── 3. CPU LUT + density + occupancy + raymarch regression tests (Defects 1-4) ─

const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v)
const mix = (a, b, t) => a + (b - a) * t
const smoothstep = (e0, e1, x) => { const t = clamp((x - e0) / (e1 - e0), 0, 1); return t * t * (3 - 2 * t) }
const fract = (x) => x - Math.floor(x)
const remapVal = (v, lo, hi, outLo, outHi) => outLo + ((v - lo) / Math.max(hi - lo, 1e-5)) * (outHi - outLo)
const remapClamp = (v, lo, hi) => clamp((v - lo) / Math.max(hi - lo, 1e-5), 0, 1)
const unit3 = (x, y, z) => { const l = Math.hypot(x, y, z) || 1; return [x / l, y / l, z / l] }
const cross3 = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]
const imul = (a, b) => Math.imul(a, b) >>> 0

function hash3to3(px, py, pz, period, seed) {
  const qx = (((px % period) + period) % period) >>> 0
  const qy = (((py % period) + period) % period) >>> 0
  const qz = (((pz % period) + period) % period) >>> 0
  let h = (imul(qx, 374761393) + imul(qy, 668265263) + imul(qz, 2147483647) + imul(seed, 1274126177)) >>> 0
  h = imul((h ^ (h >>> 13)) >>> 0, 1274126177)
  const h1 = (h ^ (h >>> 16)) >>> 0
  const h2 = imul((imul(h1, 2246822519) ^ (h1 >>> 13)) >>> 0, 3266489917)
  const h3 = imul((imul(h2, 668265263) ^ (h2 >>> 15)) >>> 0, 374761393)
  return [(h1 & 0x00ffffff) / 16777216, (h2 & 0x00ffffff) / 16777216, (h3 & 0x00ffffff) / 16777216]
}
function worley3(u, v, w, freq, seed) {
  const period = freq | 0, px = u * freq, py = v * freq, pz = w * freq
  const cx = Math.floor(px), cy = Math.floor(py), cz = Math.floor(pz)
  const fx = px - cx, fy = py - cy, fz = pz - cz
  let minD2 = 4.0
  for (let dz = -1; dz <= 1; dz++) for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
    const r = hash3to3(cx + dx, cy + dy, cz + dz, period, seed)
    const d2 = (dx + r[0] - fx) ** 2 + (dy + r[1] - fy) ** 2 + (dz + r[2] - fz) ** 2
    if (d2 < minD2) minD2 = d2
  }
  return clamp(1.0 - Math.sqrt(minD2), 0.0, 1.0)
}
function perlin3(u, v, w, freq, seed) {
  const period = freq | 0, px = u * freq, py = v * freq, pz = w * freq
  const cx = Math.floor(px), cy = Math.floor(py), cz = Math.floor(pz)
  const fx = px - cx, fy = py - cy, fz = pz - cz
  const tx = fx * fx * fx * (fx * (fx * 6 - 15) + 10)
  const ty = fy * fy * fy * (fy * (fy * 6 - 15) + 10)
  const tz = fz * fz * fz * (fz * (fz * 6 - 15) + 10)
  const gd = (dx, dy, dz) => {
    const r = hash3to3(cx + dx, cy + dy, cz + dz, period, seed)
    const gx = r[0] * 2 - 1 + 1e-5, gy = r[1] * 2 - 1 - 1e-5, gz = r[2] * 2 - 1 + 1e-5
    return (gx * (fx - dx) + gy * (fy - dy) + gz * (fz - dz)) / Math.hypot(gx, gy, gz)
  }
  return clamp(mix(mix(mix(gd(0,0,0), gd(1,0,0), tx), mix(gd(0,1,0), gd(1,1,0), tx), ty), mix(mix(gd(0,0,1), gd(1,0,1), tx), mix(gd(0,1,1), gd(1,1,1), tx), ty), tz) * 0.68 + 0.5, 0, 1)
}
function perlinFbm3(u, v, w, baseFreq, seed) {
  return perlin3(u, v, w, baseFreq, seed) * 0.5333 + perlin3(u, v, w, baseFreq * 2, seed + 13) * 0.2667 + perlin3(u, v, w, baseFreq * 4, seed + 29) * 0.1333 + perlin3(u, v, w, baseFreq * 8, seed + 53) * 0.0667
}
function hash2to2(px, py, period, seed) {
  const qx = (((px % period) + period) % period) >>> 0, qy = (((py % period) + period) % period) >>> 0
  let h = (imul(qx, 374761393) + imul(qy, 668265263) + imul(seed, 1274126177)) >>> 0
  h = imul((h ^ (h >>> 13)) >>> 0, 1274126177)
  const h1 = (h ^ (h >>> 16)) >>> 0
  const h2 = imul((imul(h1, 2246822519) ^ (h1 >>> 13)) >>> 0, 3266489917)
  return [(h1 & 0x00ffffff) / 16777216, (h2 & 0x00ffffff) / 16777216]
}
function perlin2(u, v, freq, seed) {
  const period = freq | 0, px = u * freq, py = v * freq
  const cx = Math.floor(px), cy = Math.floor(py), fx = px - cx, fy = py - cy
  const tx = fx * fx * fx * (fx * (fx * 6 - 15) + 10), ty = fy * fy * fy * (fy * (fy * 6 - 15) + 10)
  const gd = (dx, dy) => { const r = hash2to2(cx + dx, cy + dy, period, seed); const gx = r[0] * 2 - 1 + 1e-5, gy = r[1] * 2 - 1 + 1e-5; return (gx * (fx - dx) + gy * (fy - dy)) / Math.hypot(gx, gy) }
  return clamp(mix(mix(gd(0,0), gd(1,0), tx), mix(gd(0,1), gd(1,1), tx), ty) * 0.72 + 0.5, 0, 1)
}
function worley2(u, v, freq, seed) {
  const period = freq | 0, px = u * freq, py = v * freq
  const cx = Math.floor(px), cy = Math.floor(py), fx = px - cx, fy = py - cy
  let minD2 = 4.0
  for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
    const r = hash2to2(cx + dx, cy + dy, period, seed)
    const d2 = (dx + r[0] - fx) ** 2 + (dy + r[1] - fy) ** 2
    if (d2 < minD2) minD2 = d2
  }
  return clamp(1.0 - Math.sqrt(minD2), 0, 1)
}

/** What an `rgba8unorm` texel holds of a written value. */
const unorm8 = (v) => Math.round(clamp(v, 0, 1) * 255) / 255

function buildHeadlessLuts() {
  const { shapeSize: shapeN, detailSize: detailN, weatherSize: weatherN } = CLOUD_LUT_DIMS
  const shape = new Float32Array(shapeN * shapeN * shapeN * 4)
  for (let z = 0; z < shapeN; z++) {
    const w = (z + 0.5) / shapeN
    for (let y = 0; y < shapeN; y++) {
      const v = (y + 0.5) / shapeN
      for (let x = 0; x < shapeN; x++) {
        const u = (x + 0.5) / shapeN
        const idx = ((z * shapeN + y) * shapeN + x) * 4
        const perlin = perlinFbm3(u, v, w, 4.0, 11)
        const w0 = worley3(u, v, w, 4.0, 23)
        const w1 = worley3(u, v, w, 8.0, 41)
        const w2 = worley3(u, v, w, 16.0, 67)
        const wFbm = w0 * 0.50 + w1 * 0.34 + w2 * 0.16
        const perlinBoost = clamp((perlin - 0.08) * 1.24, 0.0, 1.0)
        shape[idx] = clamp(remapVal(perlinBoost, 0.0, 1.0, wFbm * 0.42, 1.0) * (0.74 + 0.36 * wFbm), 0.0, 1.0)
        shape[idx + 1] = w0; shape[idx + 2] = w1; shape[idx + 3] = w2
      }
    }
  }
  const detail = new Float32Array(detailN * detailN * detailN * 4)
  for (let z = 0; z < detailN; z++) {
    const w = (z + 0.5) / detailN
    for (let y = 0; y < detailN; y++) {
      const v = (y + 0.5) / detailN
      for (let x = 0; x < detailN; x++) {
        const u = (x + 0.5) / detailN
        const idx = ((z * detailN + y) * detailN + x) * 4
        const w0 = worley3(u, v, w, 4.0, 101), w1 = worley3(u, v, w, 8.0, 131), w2 = worley3(u, v, w, 16.0, 163)
        detail[idx] = w0; detail[idx + 1] = w1; detail[idx + 2] = w2; detail[idx + 3] = w0 * 0.55 + w1 * 0.30 + w2 * 0.15
      }
    }
  }
  const weather = new Float32Array(weatherN * weatherN * 4)
  for (let y = 0; y < weatherN; y++) {
    const v = (y + 0.5) / weatherN
    for (let x = 0; x < weatherN; x++) {
      const u = (x + 0.5) / weatherN
      const idx = (y * weatherN + x) * 4
      const pCov = perlin2(u, v, 3.0, 211) * 0.55 + perlin2(u, v, 6.0, 227) * 0.30 + perlin2(u, v, 12.0, 241) * 0.15
      const wCov = worley2(u, v, 4.0, 257) * 0.65 + worley2(u, v, 8.0, 271) * 0.35
      weather[idx] = clamp((mix(pCov, wCov, 0.42) - 0.12) * 1.36, 0.08, 0.98)
      weather[idx + 1] = clamp(0.55 + 0.45 * (perlin2(u, v, 4.0, 307) * 0.65 + perlin2(u, v, 8.0, 317) * 0.35), 0.45, 1.0)
      weather[idx + 2] = clamp(perlin2(u, v, 2.0, 353) * 0.70 + perlin2(u, v, 4.0, 367) * 0.30, 0.15, 0.95)
      weather[idx + 3] = clamp(perlin2(u, v, 3.0, 401), 0.0, 1.0)
    }
  }
  for (const tex of [shape, detail, weather]) for (let i = 0; i < tex.length; i++) tex[i] = unorm8(tex[i])
  return { shape, shapeN, detail, detailN, weather, weatherN }
}

function sample3D(tex, N, u, v, w, out) {
  const x = fract(u) * N - 0.5, y = fract(v) * N - 0.5, z = fract(w) * N - 0.5
  const x0 = ((Math.floor(x) % N) + N) % N, x1 = (x0 + 1) % N
  const y0 = ((Math.floor(y) % N) + N) % N, y1 = (y0 + 1) % N
  const z0 = ((Math.floor(z) % N) + N) % N, z1 = (z0 + 1) % N
  const fx = x - Math.floor(x), fy = y - Math.floor(y), fz = z - Math.floor(z)
  const i000 = ((z0 * N + y0) * N + x0) * 4, i100 = ((z0 * N + y0) * N + x1) * 4
  const i010 = ((z0 * N + y1) * N + x0) * 4, i110 = ((z0 * N + y1) * N + x1) * 4
  const i001 = ((z1 * N + y0) * N + x0) * 4, i101 = ((z1 * N + y0) * N + x1) * 4
  const i011 = ((z1 * N + y1) * N + x0) * 4, i111 = ((z1 * N + y1) * N + x1) * 4
  for (let c = 0; c < 4; c++) {
    out[c] = mix(
      mix(mix(tex[i000 + c], tex[i100 + c], fx), mix(tex[i010 + c], tex[i110 + c], fx), fy),
      mix(mix(tex[i001 + c], tex[i101 + c], fx), mix(tex[i011 + c], tex[i111 + c], fx), fy),
      fz,
    )
  }
}
function sample2D(tex, N, u, v, out) {
  const x = fract(u) * N - 0.5, y = fract(v) * N - 0.5
  const x0 = ((Math.floor(x) % N) + N) % N, x1 = (x0 + 1) % N
  const y0 = ((Math.floor(y) % N) + N) % N, y1 = (y0 + 1) % N
  const fx = x - Math.floor(x), fy = y - Math.floor(y)
  const i00 = (y0 * N + x0) * 4, i10 = (y0 * N + x1) * 4
  const i01 = (y1 * N + x0) * 4, i11 = (y1 * N + x1) * 4
  for (let c = 0; c < 4; c++) out[c] = mix(mix(tex[i00 + c], tex[i10 + c], fx), mix(tex[i01 + c], tex[i11 + c], fx), fy)
}

const luts = buildHeadlessLuts()
const wScratch = [0, 0, 0, 0], sScratch = [0, 0, 0, 0], dScratch = [0, 0, 0, 0]

// sampleDensityShipped() is a hand copy of the WGSL. This pin makes any change to the shader's code (not its comments
// or spacing) fail until the copy has been brought level with it.
const DENSITY_WGSL_SHA = 'ded55850b71cb8c7'
test('the CPU density model is level with the shipped sampleCloudDensity() WGSL', () => {
  const body = extractFn(capturedShaders.get('vol-clouds-trace'), 'sampleCloudDensity').body.replace(/\s+/g, ' ').trim()
  const sha = createHash('sha256').update(body).digest('hex').slice(0, 16)
  assert.equal(sha, DENSITY_WGSL_SHA, `sampleCloudDensity() changed: update sampleDensityShipped() to match, then set DENSITY_WGSL_SHA to '${sha}'`)
})

function sampleDensityShipped(px, py, pz, h, useDetail, p) {
  if (h <= 0.001 || h >= 0.999 || p.coverage <= 0.0001) return 0
  const wx = p.wind[0] * p.time, wy = p.wind[1] * p.time, wz = p.wind[2] * p.time
  sample2D(luts.weather, luts.weatherN, (px + wx) / DEFAULT_CLOUD_SHELL.weatherTileKm, (pz + wz) / DEFAULT_CLOUD_SHELL.weatherTileKm, wScratch)
  const cov = clamp(p.coverage, 0, 1)
  const localCov = clamp(mix(wScratch[0] * cov * 1.56, 1.0, cov * cov * 0.38), 0, 1)
  const cType = clamp(mix(wScratch[2], p.cloudType, 0.55), 0, 1)
  const hGrad = smoothstep(0.02, 0.13, h) * (1.0 - smoothstep(mix(0.20, 0.48, cType), mix(0.44, 0.96, cType), h))
  if (localCov * hGrad <= 0.01) return 0
  const shearX = p.wind[0] * (h * 18.0), shearZ = p.wind[2] * (h * 18.0)
  sample3D(
    luts.shape, luts.shapeN,
    (px + wx + shearX) / DEFAULT_CLOUD_SHELL.shapeTileKm,
    0.06 + h * 0.17 + wy / DEFAULT_CLOUD_SHELL.shapeTileKm,
    (pz + wz + shearZ) / DEFAULT_CLOUD_SHELL.shapeTileKm,
    sScratch,
  )
  const lowFreqFbm = sScratch[1] * 0.52 + sScratch[2] * 0.33 + sScratch[3] * 0.15
  const baseCloud = remapClamp(sScratch[0], (1.0 - lowFreqFbm) * 0.52, 1.0) * hGrad
  const baseNorm = remapClamp(baseCloud, 1.0 - localCov, 1.0)
  if (baseNorm <= 0.003) return 0
  let dens = baseNorm
  if (useDetail && p.detailErosion > 0.001) {
    sample3D(luts.detail, luts.detailN, (px + wx) / DEFAULT_CLOUD_SHELL.detailTileKm, (py + wy) / DEFAULT_CLOUD_SHELL.detailTileKm, (pz + wz) / DEFAULT_CLOUD_SHELL.detailTileKm, dScratch)
    const detailFbm = dScratch[0] * 0.55 + dScratch[1] * 0.30 + dScratch[2] * 0.15
    const invDetail = clamp((0.88 - detailFbm) * 1.45, 0.0, 1.0)
    const edgeMargin = 1.0 - baseNorm
    const edgeCut = invDetail * p.detailErosion * 0.44 * (edgeMargin * edgeMargin)
    const billowMod = mix(1.0, 1.0 - invDetail * p.detailErosion * 0.68, smoothstep(0.14, 0.48, baseNorm))
    dens = Math.max(0.0, baseNorm - edgeCut) * billowMod
  }
  dens *= localCov * mix(0.84, 1.18, smoothstep(0.08, 0.55, h))
  dens = smoothstep(0.015, 0.26, dens) * (0.48 + 0.52 * dens)
  return dens * p.densityScale * wScratch[1]
}

test('Defect 1: detail erosion preserves bright cloud streak interiors with 0% blue pinholes (while legacy main fails)', () => {
  // Verify the actual WGSL uses inverted Worley + quadratic edgeMargin (never positive-Worley pit-punching).
  const sampleWgsl = extractFn(capturedShaders.get('vol-clouds-trace'), 'sampleCloudDensity').body
  assert.match(sampleWgsl, /invDetail\s*=\s*clamp\(\(0\.88\s*-\s*detailFbm\)/, 'inverted Worley detail erosion')
  assert.match(sampleWgsl, /edgeMargin\s*\*\s*edgeMargin/, 'quadratic edge-weighted erosion protects interiors')
  assert.doesNotMatch(sampleWgsl, /mix\(detailContrast,\s*1\.0\s*-\s*detailContrast/, 'no low-altitude positive-Worley pit inversion')

  const presets = [
    { name: 'pier-day-default', coverage: 0.51, densityScale: 7.4, cloudType: 0.78, detailErosion: 0.36, wind: [0.018, 0, 0.006], time: 30 },
    { name: 'pier-day-style-c', coverage: 0.56, densityScale: 7.4, cloudType: 0.78, detailErosion: 0.36, wind: [0.018, 0, 0.006], time: 30 },
    { name: 'golden-hour-default', coverage: 0.51, densityScale: 7.4, cloudType: 0.78, detailErosion: 0.36, wind: [0.018, 0, 0.006], time: 30 },
    { name: 'golden-hour-style-c', coverage: 0.56, densityScale: 10.6, cloudType: 0.78, detailErosion: 0.45, wind: [0.018, 0, 0.006], time: 30 },
  ]
  for (const p of presets) {
    let interior = 0, pinholes = 0, outerSamples = 0, outerCarved = 0
    for (let hi = 0; hi < 5; hi++) {
      const h = 0.14 + hi * 0.12, altKm = 1.2 + h * 2.6
      for (let iz = 0; iz < 36; iz++) for (let ix = 0; ix < 36; ix++) {
        const px = 53.39 + ix * 0.45, pz = 66.565 + iz * 0.45
        const dBase = sampleDensityShipped(px, altKm, pz, h, false, p)
        const dDet = sampleDensityShipped(px, altKm, pz, h, true, p)
        if (dBase > 0.20 * p.densityScale) {
          interior++
          if (dDet < 0.02) pinholes++
        } else if (dBase > 0.01 && dBase < 0.06 * p.densityScale) {
          outerSamples++
          if (dDet < dBase * 0.65) outerCarved++
        }
      }
    }
    assert.ok(interior > 30, `${p.name}: enough interior cloud samples (${interior})`)
    assert.equal(pinholes, 0, `${p.name}: zero interior blue pinholes (got ${pinholes}/${interior})`)
    assert.ok(outerSamples > 10 && outerCarved > 0, `${p.name}: outer fringes still erode cleanly (${outerCarved}/${outerSamples})`)
  }

  // Positive control: legacy main subtraction (remapClamp(baseWithCov, detailMod * 0.36, 1.0)) zeroes bright interiors.
  let legacyZero = 0, legacyTotal = 0
  for (const baseWithCov of [0.22, 0.26, 0.30, 0.34]) {
    for (let dm = 0.6; dm <= 1.0; dm += 0.1) {
      legacyTotal++
      if (remapClamp(baseWithCov, dm * 0.36, 1.0) <= 0.03) legacyZero++
    }
  }
  assert.ok(legacyZero / legacyTotal > 0.5, 'positive control: legacy main erosion punches > 50% interior pinholes')
})

test('Defect 4: vertical base envelope prevents detached soft ovals under cumulus puffs (while legacy vertical sampling fails)', () => {
  const p = { coverage: 0.51, densityScale: 7.4, cloudType: 0.78, detailErosion: 0.36, wind: [0.018, 0, 0.006], time: 30 }
  let colsWithPuff = 0, detachedCols = 0
  for (let iz = 0; iz < 50; iz++) for (let ix = 0; ix < 50; ix++) {
    const px = 53.39 + ix * 0.6, pz = 66.565 + iz * 0.6
    let hasUpper = false, seenGap = false, hasLowerAfterGap = false
    for (let k = 24; k >= 1; k--) {
      const h = k / 25
      const d = sampleDensityShipped(px, 1.2 + h * 2.6, pz, h, false, p)
      if (h >= 0.36 && d > 0.20) hasUpper = true
      else if (hasUpper && d < 0.01) seenGap = true
      else if (seenGap && h <= 0.32 && d > 0.03) { hasLowerAfterGap = true; break }
    }
    if (hasUpper) { colsWithPuff++; if (hasLowerAfterGap) detachedCols++ }
  }
  const rate = detachedCols / Math.max(1, colsWithPuff)
  assert.ok(colsWithPuff > 100, `enough puff columns (${colsWithPuff})`)
  assert.ok(rate < 0.02, `detached sub-puff column rate ${(rate * 100).toFixed(2)}% must be < 2% (got ${detachedCols}/${colsWithPuff})`)

  // Positive control: legacy uncompressed vertical sampling (altKm + h * 0.65) / 8.0 produces > 5% detached sub-puff ovals.
  let legPuffs = 0, legDetached = 0
  for (let iz = 0; iz < 50; iz++) for (let ix = 0; ix < 50; ix++) {
    const px = 53.39 + ix * 0.6, pz = 66.565 + iz * 0.6
    let hasUpper = false, seenGap = false, hasLowerAfterGap = false
    for (let k = 24; k >= 1; k--) {
      const h = k / 25, altKm = 1.2 + h * 2.6
      sample2D(luts.weather, luts.weatherN, (px + p.wind[0] * p.time) / 30, (pz + p.wind[2] * p.time) / 30, wScratch)
      const localCov = clamp(mix(wScratch[0] * p.coverage * 1.56, 1.0, p.coverage * p.coverage * 0.38), 0, 1)
      const cType = clamp(mix(wScratch[2], p.cloudType, 0.55), 0, 1)
      const hGrad = smoothstep(0, 0.10, h) * (1 - smoothstep(mix(0.22, 0.72, cType), mix(0.44, 0.98, cType), h))
      sample3D(luts.shape, luts.shapeN, (px + p.wind[0] * p.time) / 8, (altKm + h * 0.65) / 8, (pz + p.wind[2] * p.time) / 8, sScratch)
      const lf = sScratch[1] * 0.625 + sScratch[2] * 0.25 + sScratch[3] * 0.125
      const bc = remapClamp(sScratch[0], (1 - lf) * 0.70, 1) * hGrad
      const bwc = remapClamp(bc, 1 - localCov, 1) * localCov
      const d = smoothstep(0.03, 0.42, bwc) * (0.6 + 0.4 * bwc) * p.densityScale * wScratch[1]
      if (h >= 0.36 && d > 0.20) hasUpper = true
      else if (hasUpper && d < 0.01) seenGap = true
      else if (seenGap && h <= 0.32 && d > 0.03) { hasLowerAfterGap = true; break }
    }
    if (hasUpper) { legPuffs++; if (hasLowerAfterGap) legDetached++ }
  }
  const legRate = legDetached / Math.max(1, legPuffs)
  assert.ok(legRate > rate * 2.0 && legRate > 0.02, `positive control: legacy vertical sampling has ${(legRate * 100).toFixed(1)}% detached columns vs shipped ${(rate * 100).toFixed(2)}%`)
})

test('MACRO_WGSL occupancy bitmask is strictly conservative (zero false-negative skipped clouds)', () => {
  const MACRO_DIM = CLOUD_LUT_DIMS.weatherSize / 8
  for (const [cov, cType] of [[0.26, 0.35], [0.51, 0.78], [0.56, 0.78], [0.65, 0.68], [0.90, 0.22]]) {
    const occ = new Uint32Array(MACRO_DIM * MACRO_DIM)
    for (let gy = 0; gy < MACRO_DIM; gy++) {
      for (let gx = 0; gx < MACRO_DIM; gx++) {
        let maxR = 0, maxB = 0
        for (let dy = -1; dy <= 8; dy++) for (let dx = -1; dx <= 8; dx++) {
          const tx = (gx * 8 + dx) & (CLOUD_LUT_DIMS.weatherSize - 1)
          const ty = (gy * 8 + dy) & (CLOUD_LUT_DIMS.weatherSize - 1)
          const idx = (ty * CLOUD_LUT_DIMS.weatherSize + tx) * 4
          if (luts.weather[idx] > maxR) maxR = luts.weather[idx]
          if (luts.weather[idx + 2] > maxB) maxB = luts.weather[idx + 2]
        }
        const localCov = clamp(mix(maxR * cov * 1.56, 1.0, cov * cov * 0.38), 0, 1)
        const kind = mix(maxB, cType, 0.55)
        let bits = 0
        for (let i = 0; i < 32; i++) {
          const lo = i / 32, hi = (i + 1) / 32
          const grad = smoothstep(0.02, 0.13, hi) * (1.0 - smoothstep(mix(0.20, 0.48, kind), mix(0.44, 0.96, kind), lo))
          if (localCov * grad > 0.0099 && (grad + localCov - 1.0) * 1.18 >= 0.0149) bits |= (1 << i)
        }
        occ[gx + gy * MACRO_DIM] = bits >>> 0
      }
    }

    let falseNeg = 0, nonZero = 0
    const p = { coverage: cov, densityScale: 7.4, cloudType: cType, detailErosion: 0.36, wind: [0, 0, 0], time: 0 }
    for (let iz = 0; iz < 48; iz++) for (let ix = 0; ix < 48; ix++) {
      const px = (ix + 0.37) * (DEFAULT_CLOUD_SHELL.weatherTileKm / 48)
      const pz = (iz + 0.71) * (DEFAULT_CLOUD_SHELL.weatherTileKm / 48)
      const cx = Math.floor((px / DEFAULT_CLOUD_SHELL.weatherTileKm) * MACRO_DIM) & (MACRO_DIM - 1)
      const cz = Math.floor((pz / DEFAULT_CLOUD_SHELL.weatherTileKm) * MACRO_DIM) & (MACRO_DIM - 1)
      const word = occ[cx + cz * MACRO_DIM]
      for (let ih = 0; ih < 32; ih++) {
        const h = (ih + 0.5) / 32
        if (sampleDensityShipped(px, 1.2 + h * 2.6, pz, h, false, p) > 0.0005) {
          nonZero++
          if (((word >>> ih) & 1) === 0) falseNeg++
        }
      }
    }
    assert.equal(falseNeg, 0, `cov=${cov}, cType=${cType}: zero occupancy false negatives (checked ${nonZero} occupied samples)`)
  }
})

test('Defects 2 & 3: pier-day and golden-hour raymarches show sculpted shaded lobes and golden rim contrast', () => {
  const LIGHT_STEP_FRACS = [0.06, 0.15, 0.31, 0.54, 0.90, 1.55]
  const LIGHT_CONE_XY = [[0, 0], [0.32, 0.14], [-0.22, 0.38], [0.10, -0.48], [-0.52, -0.18], [0.28, 0.44]]
  const traceWgsl = capturedShaders.get('vol-clouds-trace')
  const hgPhaseFn = compileScalarWgslFn(traceWgsl, 'hgPhase')
  const evalSunFor = (g1) => compileScalarWgslFn(
    traceWgsl,
    'evalSunEnergy',
    `const u = { sunColG1: { w: ${g1} }, ambSkyG2: { w: -0.30 } };
     const hgPhase = ${hgPhaseFn.toString()};`,
  )
  const computeSunTrans = (sunY) => {
    const elevDeg = Math.asin(clamp(sunY, -1, 1)) * (180 / Math.PI)
    const m = Math.min(1.0 / (Math.max(sunY, 0.002) + 0.15 * Math.pow(Math.max(elevDeg + 3.885, 0.2), -1.253)), 26.0)
    const hf = clamp((sunY + 0.06) / 0.075, 0, 1), sf = hf * hf * (3 - 2 * hf)
    return [Math.exp(-0.074 * m) * sf, Math.exp(-0.156 * m) * sf, Math.exp(-0.293 * m) * sf]
  }
  const intersect = (r0, rdY, radius) => {
    const b = r0 * rdY, c = (r0 - radius) * (r0 + radius), disc = b * b - c
    if (disc < 0) return [-1, -1]
    const s = Math.sqrt(disc)
    if (b >= 0) { const t0 = -b - s; return [t0, Math.abs(t0) > 1e-5 ? c / t0 : -b + s] }
    const t1 = -b + s; return [Math.abs(t1) > 1e-5 ? c / t1 : -b - s, t1]
  }
  const cam = (yawDeg, pitchDeg) => {
    const y = yawDeg * Math.PI / 180, p = pitchDeg * Math.PI / 180
    const fwd = unit3(Math.sin(y) * Math.cos(p), Math.sin(p), -Math.cos(y) * Math.cos(p))
    const right = unit3(...cross3(fwd, [0, 1, 0])), up = cross3(right, fwd)
    return { fwd, right, up }
  }
  const sunFromHour = (h) => {
    const a = ((((h % 24) + 24) % 24 - 6) / 12) * Math.PI
    return unit3(Math.cos(a) * 0.8 - Math.sin(a) * 0.27, Math.sin(a) * 0.9, Math.cos(a) * 0.6 + Math.sin(a) * 0.36)
  }

  const probeLobes = (cfg) => {
    const W = 96, H = 36, rEarth = 6360, minAlt = 1.2, maxAlt = 3.8, invThick = 1 / 2.6
    const st = computeSunTrans(cfg.sunDir[1])
    const sunCol = [cfg.sunColor[0] * st[0], cfg.sunColor[1] * st[1], cfg.sunColor[2] * st[2]]
    const refAxis = Math.abs(cfg.sunDir[1]) > 0.92 ? [1, 0, 0] : [0, 1, 0]
    const t1 = unit3(...cross3(refAxis, cfg.sunDir)), t2 = cross3(cfg.sunDir, t1)
    const stepScale = 2.6 * 0.48
    const evalSun = evalSunFor(cfg.silverLiningG)
    const lumas = [], rbs = []
    for (let y = 0; y < H; y++) {
      const ndcY = 1 - ((y + 0.5) / H) * 2
      for (let x = 0; x < W; x++) {
        const ndcX = ((x + 0.5) / W) * 2 - 1
        const rd = unit3(
          cfg.fwd[0] + cfg.right[0] * ndcX * cfg.tanHalf * cfg.aspect + cfg.up[0] * ndcY * cfg.tanHalf,
          cfg.fwd[1] + cfg.right[1] * ndcX * cfg.tanHalf * cfg.aspect + cfg.up[1] * ndcY * cfg.tanHalf,
          cfg.fwd[2] + cfg.right[2] * ndcX * cfg.tanHalf * cfg.aspect + cfg.up[2] * ndcY * cfg.tanHalf,
        )
        if (rd[1] < 0.03) continue
        const r0 = rEarth + cfg.camPos[1]
        const tStart = Math.max(intersect(r0, rd[1], rEarth + minAlt)[1], 0)
        const tEnd = Math.min(intersect(r0, rd[1], rEarth + maxAlt)[1], tStart + 110)
        if (tEnd <= tStart + 0.001) continue
        const baseDt = (tEnd - tStart) / 48
        const cosTheta = rd[0] * cfg.sunDir[0] + rd[1] * cfg.sunDir[1] + rd[2] * cfg.sunDir[2]
        let t = tStart + 0.5 * baseDt, trans = 1, rr = 0, rg = 0, rb = 0, zeroStreak = 0
        for (let step = 0; step < 48 && t < tEnd && trans >= 0.01; step++) {
          const stride = zeroStreak >= 3 ? 2 : 1
          const dt = Math.min(baseDt * stride, tEnd - t)
          const pxP = rd[0] * t, pyP = r0 + rd[1] * t, pzP = rd[2] * t
          const altKm = Math.hypot(pxP, pyP, pzP) - rEarth, h = (altKm - minAlt) * invThick
          const wx = cfg.camPos[0] + rd[0] * t, wz = cfg.camPos[2] + rd[2] * t
          const sigmaT = sampleDensityShipped(wx, altKm, wz, h, zeroStreak < 3, cfg)
          if (sigmaT > 0.0005) {
            if (zeroStreak >= 3) { t = Math.max(tStart, t - baseDt); zeroStreak = 0; continue }
            zeroStreak = 0
            const effSigma = sigmaT * (1 - smoothstep(66, 110, t - tStart))
            if (effSigma > 0.0002) {
              let lightTau = 0, prevFrac = 0
              for (let i = 0; i < 6; i++) {
                const frac = LIGHT_STEP_FRACS[i], dist = frac * stepScale, ds = (frac - prevFrac) * stepScale
                prevFrac = frac
                const cs = dist * 0.28
                const cx = (t1[0] * LIGHT_CONE_XY[i][0] + t2[0] * LIGHT_CONE_XY[i][1]) * cs
                const cy = (t1[1] * LIGHT_CONE_XY[i][0] + t2[1] * LIGHT_CONE_XY[i][1]) * cs
                const cz = (t1[2] * LIGHT_CONE_XY[i][0] + t2[2] * LIGHT_CONE_XY[i][1]) * cs
                const lAlt = Math.hypot(pxP + cfg.sunDir[0] * dist + cx, pyP + cfg.sunDir[1] * dist + cy, pzP + cfg.sunDir[2] * dist + cz) - rEarth
                const lh = (lAlt - minAlt) * invThick
                if (lh > 0.001 && lh < 0.999) lightTau += sampleDensityShipped(wx + cfg.sunDir[0] * dist + cx, lAlt, wz + cfg.sunDir[2] * dist + cz, lh, i < 2, cfg) * ds
              }
              const energy = evalSun(lightTau, cosTheta)
              const normDens = clamp(sigmaT / Math.max(cfg.densityScale, 0.1), 0, 1)
              const at = smoothstep(0.04, 0.68, h)
              const occ = mix(0.68, 1.24, smoothstep(0.03, 0.62, h)) * mix(0.66, 1.0, Math.exp(-lightTau * 0.32)) * mix(1.0, 0.72, normDens * (1 - smoothstep(0.45, 0.85, h)))
              const stT = Math.exp(-effSigma * dt), wgt = trans * (1 - stT)
              rr += wgt * (sunCol[0] * energy + mix(cfg.ambGround[0] * 0.90, cfg.ambSky[0] * 1.15, at) * occ)
              rg += wgt * (sunCol[1] * energy + mix(cfg.ambGround[1] * 0.90, cfg.ambSky[1] * 1.15, at) * occ)
              rb += wgt * (sunCol[2] * energy + mix(cfg.ambGround[2] * 0.90, cfg.ambSky[2] * 1.15, at) * occ)
              trans *= stT
            }
          } else zeroStreak++
          t += dt
        }
        const a = 1 - (trans < 0.01 ? 0 : trans)
        if (a > 0.35) {
          lumas.push((0.2126 * rr + 0.7152 * rg + 0.0722 * rb) / a)
          if (rb > 1e-4) rbs.push(rr / rb)
        }
      }
    }
    lumas.sort((a, b) => a - b); rbs.sort((a, b) => a - b)
    const p15 = lumas[Math.floor(lumas.length * 0.15)] || 0
    const p90 = lumas[Math.floor(lumas.length * 0.90)] || 0
    const rb15 = rbs[Math.floor(rbs.length * 0.15)] || 0
    const rb90 = rbs[Math.floor(rbs.length * 0.90)] || 0
    return { count: lumas.length, p15, p90, ratio: p90 / Math.max(p15, 1e-4), rb15, rb90 }
  }

  const pierC = probeLobes({
    camPos: [53.39, 0.0105, 66.565], ...cam(112, 8), tanHalf: Math.tan(25 * Math.PI / 180), aspect: 2.6,
    sunDir: sunFromHour(12.5), sunColor: [3.55, 3.40, 3.22], ambSky: [0.30, 0.44, 0.68], ambGround: [0.15, 0.17, 0.22],
    coverage: 0.56, densityScale: 7.4, cloudType: 0.78, detailErosion: 0.36, silverLiningG: 0.72, wind: [0.018, 0, 0.006], time: 30,
  })
  assert.ok(pierC.count > 100 && pierC.ratio >= 2.5, `pier-day shaded lobe contrast ${pierC.ratio.toFixed(2)}x must be >= 2.5x (p15=${pierC.p15.toFixed(2)}, p90=${pierC.p90.toFixed(2)})`)

  const goldDef = probeLobes({
    camPos: [51.9216, 0.0284, 66.1757], ...cam(138, 12), tanHalf: Math.tan(24 * Math.PI / 180), aspect: 2.6,
    sunDir: sunFromHour(17.55), sunColor: [3.55 * 0.66, 3.40 * 0.66, 3.22 * 0.66], ambSky: [0.38, 0.32, 0.42], ambGround: [0.23, 0.15, 0.16],
    coverage: 0.51, densityScale: 7.4, cloudType: 0.78, detailErosion: 0.36, silverLiningG: 0.54, wind: [0.018, 0, 0.006], time: 30,
  })
  assert.ok(goldDef.count > 80 && goldDef.ratio >= 2.0, `golden-hour default lobe contrast ${goldDef.ratio.toFixed(2)}x must be >= 2.0x`)
  assert.ok(goldDef.rb90 / Math.max(goldDef.rb15, 1e-4) >= 1.4, `golden-hour default warm-rim/cool-shadow R/B span ${goldDef.rb15.toFixed(2)}..${goldDef.rb90.toFixed(2)}`)

  const goldC = probeLobes({
    camPos: [51.9216, 0.0284, 66.1757], ...cam(138, 12), tanHalf: Math.tan(24 * Math.PI / 180), aspect: 2.6,
    sunDir: sunFromHour(17.55), sunColor: [3.55 * 0.66 * 2.05, 3.40 * 0.66 * 1.65, 3.22 * 0.66 * 1.04], ambSky: [0.52, 0.23, 0.51], ambGround: [0.31, 0.12, 0.27],
    coverage: 0.56, densityScale: 10.6, cloudType: 0.78, detailErosion: 0.45, silverLiningG: 0.54, wind: [0.018, 0, 0.006], time: 30,
  })
  assert.ok(goldC.count > 100 && goldC.ratio >= 3.2, `golden-hour Style C lobe contrast ${goldC.ratio.toFixed(2)}x must be >= 3.2x (p15=${goldC.p15.toFixed(2)}, p90=${goldC.p90.toFixed(2)})`)
  assert.ok(goldC.rb90 / Math.max(goldC.rb15, 1e-4) >= 1.8, `golden-hour Style C gold-rim/lavender-shadow R/B span ${goldC.rb15.toFixed(2)}..${goldC.rb90.toFixed(2)}`)
})

test('Defect 5: golden-hour 4-/8-px lattice guard — parity-balanced aperiodic 4x4 schedule, rim derivative, and jitter-tolerant reprojection', () => {
  const traceWgsl = capturedShaders.get('vol-clouds-trace')
  const reprojWgsl = capturedShaders.get('vol-clouds-reproject')

  // 1. Parse CLOUD_BAYER_OFFSETS directly from shipped WGSL and verify Latin-square + checkerboard parity balance.
  const tblMatch = /const\s+CLOUD_BAYER_OFFSETS\s*=\s*array<vec2u,\s*16>\s*\(([^;]+)\);/.exec(stripComments(traceWgsl))
  assert.ok(tblMatch, 'CLOUD_BAYER_OFFSETS constant array must exist in vol-clouds-trace WGSL')
  const schedule = [...tblMatch[1].matchAll(/vec2u\(\s*(\d+)u\s*,\s*(\d+)u\s*\)/g)].map((m) => [Number(m[1]), Number(m[2])])
  assert.equal(schedule.length, 16, 'CLOUD_BAYER_OFFSETS must contain 16 offsets')

  const analyzeSchedule = (sched) => {
    const seen = new Set()
    const age = Array.from({ length: 4 }, () => new Array(4).fill(-1))
    for (let i = 0; i < 16; i++) {
      const [x, y] = sched[i]
      assert.ok(x >= 0 && x < 4 && y >= 0 && y < 4, `offset [${x},${y}] in [0..3]^2`)
      seen.add(y * 4 + x)
      age[y][x] = i
    }
    assert.equal(seen.size, 16, 'all 16 sub-pixels visited once per 16 frames')
    for (let q = 0; q < 4; q++) {
      const xs = new Set(sched.slice(q * 4, q * 4 + 4).map((p) => p[0]))
      const ys = new Set(sched.slice(q * 4, q * 4 + 4).map((p) => p[1]))
      assert.equal(xs.size, 4, `quarter ${q} hits all 4 X columns`)
      assert.equal(ys.size, 4, `quarter ${q} hits all 4 Y rows`)
    }
    let evenSum = 0, oddSum = 0, checkerDft = 0
    for (let y = 0; y < 4; y++) for (let x = 0; x < 4; x++) {
      const parity = (x + y) & 1
      if (parity === 0) evenSum += age[y][x]
      else oddSum += age[y][x]
      checkerDft += ((x + y) & 1 ? -1 : 1) * age[y][x]
    }
    return { parityBias: Math.abs(evenSum / 8 - oddSum / 8), checkerDft: Math.abs(checkerDft) }
  }

  const shippedStats = analyzeSchedule(schedule)
  assert.ok(shippedStats.parityBias <= 1.0, `checkerboard age bias ${shippedStats.parityBias.toFixed(2)} must be <= 1.0`)
  assert.ok(shippedStats.checkerDft <= 8.0, `checkerboard DFT |F(2,2)| ${shippedStats.checkerDft.toFixed(2)} must be <= 8.0`)

  // Positive control: legacy schedule put all even-parity cells in frames 0..7 and all odd-parity cells in frames 8..15.
  const legacySchedule = [
    [0, 0], [2, 2], [1, 3], [3, 1],
    [2, 0], [0, 2], [3, 3], [1, 1],
    [1, 0], [3, 2], [0, 3], [2, 1],
    [3, 0], [1, 2], [2, 3], [0, 1],
  ]
  const legacyStats = analyzeSchedule(legacySchedule)
  assert.equal(legacyStats.parityBias, 8.0, 'positive control: legacy schedule has maximum 8-frame checkerboard bias')
  assert.equal(legacyStats.checkerDft, 64, 'positive control: legacy schedule has maximum checkerboard DFT=64')

  // 2. Verify per-block aperiodic bijection and 4-/8-px spatial lattice decorrelation from shipped WGSL.
  const hashWgsl = extractFn(traceWgsl, 'cloudBlockHash').body
  assert.match(hashWgsl, /1664525u/, 'cloudBlockHash uses LCG/murmur spatial mix')
  const offsetWgsl = extractFn(traceWgsl, 'blockBayerOffset').body
  assert.match(offsetWgsl, /\(frameIdx\s*\+\s*\(h\s*&\s*15u\)\)\s*&\s*15u/, 'per-block phase shift modulo 16')
  assert.match(offsetWgsl, /off\.x\s*\^\s*\(\(h\s*>>\s*4u\)\s*&\s*3u\)/, 'per-block 2-bit X coordinate XOR')
  assert.match(offsetWgsl, /off\.y\s*\^\s*\(\(h\s*>>\s*6u\)\s*&\s*3u\)/, 'per-block 2-bit Y coordinate XOR')

  const cloudBlockHash = (bx, by) => {
    let h = (imul(bx, 1664525) + imul(by, 1013904223) + 279470273) >>> 0
    h = imul((h ^ (h >>> 15)) >>> 0, 2246822519)
    return (h ^ (h >>> 13)) >>> 0
  }
  const blockBayerOffset = (bx, by, frameIdx) => {
    const h = cloudBlockHash(bx, by)
    const off = schedule[(frameIdx + (h & 15)) & 15]
    return [off[0] ^ ((h >>> 4) & 3), off[1] ^ ((h >>> 6) & 3)]
  }

  // Strict 16-frame bijection on every block in a 16x16 block grid (64x64 half-res pixels).
  const blocksN = 16
  for (let by = 0; by < blocksN; by++) for (let bx = 0; bx < blocksN; bx++) {
    const visited = new Set()
    for (let f = 0; f < 16; f++) {
      const [ox, oy] = blockBayerOffset(bx, by, f)
      visited.add(oy * 4 + ox)
    }
    assert.equal(visited.size, 16, `block (${bx},${by}) visits all 16 sub-pixels once per 16 frames`)
  }

  // Measure coherent 4-px & 8-px full-res (= 2-px & 4-px half-res: k=16, k=8 on 32-texel rows/cols)
  // periodic spatial age energy across the 64x64 half-res map (exact frequencies probed by latticeP95).
  const measureAgeLatticeEnergy = (usePerBlock) => {
    const W = 64, H = 64
    const age = new Float32Array(W * H)
    for (let f = 0; f < 16; f++) {
      const curAge = 15 - f
      for (let by = 0; by < H / 4; by++) for (let bx = 0; bx < W / 4; bx++) {
        const [ox, oy] = usePerBlock ? blockBayerOffset(bx, by, f) : legacySchedule[f]
        age[(by * 4 + oy) * W + (bx * 4 + ox)] = curAge
      }
    }
    let sumMag = 0, n = 0
    for (const k of [8, 16]) {
      for (let y = 0; y < H; y++) {
        let re = 0, im = 0
        for (let x = 0; x < 32; x++) {
          const ang = (2 * Math.PI * k * x) / 32
          re += age[y * W + x] * Math.cos(ang)
          im -= age[y * W + x] * Math.sin(ang)
        }
        sumMag += Math.hypot(re, im) / 32
        n++
      }
      for (let x = 0; x < W; x++) {
        let re = 0, im = 0
        for (let y = 0; y < 32; y++) {
          const ang = (2 * Math.PI * k * y) / 32
          re += age[y * W + x] * Math.cos(ang)
          im -= age[y * W + x] * Math.sin(ang)
        }
        sumMag += Math.hypot(re, im) / 32
        n++
      }
    }
    return sumMag / n
  }
  const shippedLattice = measureAgeLatticeEnergy(true)
  const legacyLattice = measureAgeLatticeEnergy(false)
  assert.ok(
    shippedLattice < legacyLattice * 0.45,
    `per-block aperiodic schedule 4-/8-px full-res age DFT mean (${shippedLattice.toFixed(3)}) must be < 45% of synchronized global schedule (${legacyLattice.toFixed(3)})`,
  )

  // 3. Golden-hour rim derivative, half-step wall-entry refinement, and jitter-tolerant reprojection.
  const marchWgsl = extractFn(traceWgsl, 'marchCloudRay').body
  assert.match(marchWgsl, /!firstHitDone\s*&&\s*transmittance\s*>\s*0\.99\s*&&\s*sigmaT\s*\*\s*baseDt\s*>\s*0\.6/, 'half-step dense cloud-wall entry refinement present in marchCloudRay')

  const hgPhaseFn = compileScalarWgslFn(traceWgsl, 'hgPhase')
  const evalSun = compileScalarWgslFn(
    traceWgsl,
    'evalSunEnergy',
    `const u = { sunColG1: { w: 0.54 }, ambSkyG2: { w: -0.30 } };
     const hgPhase = ${hgPhaseFn.toString()};`,
  )
  const rimSlope = Math.abs(evalSun(0.0, 0.6) - evalSun(0.15, 0.6)) / 0.15
  assert.ok(rimSlope <= 3.15, `golden-hour low-tau rim slope ${rimSlope.toFixed(3)} must stay <= 3.15 to prevent single-step speckle`)
  const rimContrast = evalSun(0.05, 0.6) / Math.max(evalSun(1.5, 0.6), 1e-6)
  assert.ok(rimContrast >= 2.8, `golden-hour rim-to-body ratio ${rimContrast.toFixed(2)}x must remain >= 2.8x`)

  // Parse cs_reproject_clouds temporal diff weighting & smoothstep thresholds directly from WGSL.
  const reprojBody = extractFn(reprojWgsl, 'cs_reproject_clouds').body
  const diffMatch = /let\s+diff\s*=\s*max\(diffA,\s*diffRgb\s*\*\s*([0-9.]+)\);/.exec(reprojBody)
  assert.ok(diffMatch, 'cs_reproject_clouds must weight diffRgb in temporal diff guard')
  const diffRgbWeight = Number(diffMatch[1])
  const smoothMatch = /let\s+freshW\s*=\s*mix\(baseW,\s*([0-9.]+),\s*smoothstep\(([0-9.]+),\s*([0-9.]+),\s*diff\)\);/.exec(reprojBody)
  assert.ok(smoothMatch, 'cs_reproject_clouds must compute freshW via smoothstep(lo, hi, diff)')
  const [, freshHiStr, diffLoStr, diffHiStr] = smoothMatch
  const freshHi = Number(freshHiStr), diffLo = Number(diffLoStr), diffHi = Number(diffHiStr)

  // Multi-phase golden-hour Style C raymarch jitter check (shipped half-step entry vs legacy unrefined).
  const LIGHT_STEP_FRACS = [0.06, 0.15, 0.31, 0.54, 0.90, 1.55]
  const LIGHT_CONE_XY = [[0, 0], [0.32, 0.14], [-0.22, 0.38], [0.10, -0.48], [-0.52, -0.18], [0.28, 0.44]]
  const sunAngle = ((((17.55 % 24) + 24) % 24 - 6) / 12) * Math.PI
  const sunDir = unit3(Math.cos(sunAngle) * 0.8 - Math.sin(sunAngle) * 0.27, Math.sin(sunAngle) * 0.9, Math.cos(sunAngle) * 0.6 + Math.sin(sunAngle) * 0.36)
  const elevDeg = Math.asin(clamp(sunDir[1], -1, 1)) * (180 / Math.PI)
  const airMass = Math.min(1 / (Math.max(sunDir[1], 0.002) + 0.15 * Math.pow(Math.max(elevDeg + 3.885, 0.2), -1.253)), 26)
  const hf = clamp((sunDir[1] + 0.06) / 0.075, 0, 1), sf = hf * hf * (3 - 2 * hf)
  const sunCol = [
    3.55 * 0.66 * 2.05 * Math.exp(-0.074 * airMass) * sf,
    3.40 * 0.66 * 1.65 * Math.exp(-0.156 * airMass) * sf,
    3.22 * 0.66 * 1.04 * Math.exp(-0.293 * airMass) * sf,
  ]
  const cfg = {
    camPos: [51.9216, 0.0284, 66.1757], ambSky: [0.52, 0.23, 0.51], ambGround: [0.31, 0.12, 0.27],
    coverage: 0.56, densityScale: 10.6, cloudType: 0.78, detailErosion: 0.45, wind: [0.018, 0, 0.006], time: 30,
  }
  const yaw = 138 * Math.PI / 180, pitch = 12 * Math.PI / 180
  const fwd = unit3(Math.sin(yaw) * Math.cos(pitch), Math.sin(pitch), -Math.cos(yaw) * Math.cos(pitch))
  const right = unit3(...cross3(fwd, [0, 1, 0])), up = cross3(right, fwd)
  const tanHalf = Math.tan(24 * Math.PI / 180), aspect = 2.6
  const refAxis = Math.abs(sunDir[1]) > 0.92 ? [1, 0, 0] : [0, 1, 0]
  const t1 = unit3(...cross3(refAxis, sunDir)), t2 = cross3(sunDir, t1)
  const intersect = (r0, rdY, radius) => {
    const b = r0 * rdY, c = (r0 - radius) * (r0 + radius), disc = b * b - c
    if (disc < 0) return [-1, -1]
    const s = Math.sqrt(disc)
    if (b >= 0) { const t0 = -b - s; return [t0, Math.abs(t0) > 1e-5 ? c / t0 : -b + s] }
    const t1v = -b + s; return [Math.abs(t1v) > 1e-5 ? c / t1v : -b - s, t1v]
  }
  const legacyEvalSun = (tau, cosTheta) => {
    const tauEff = tau * 2.30
    let scatter = 0, atten = 1, contrib = 1, phaseAtten = 1
    for (let oct = 0; oct < 3; oct++) {
      const beer = Math.exp(-tauEff * atten)
      const rawFwd = hgPhaseFn(cosTheta, 0.54 * phaseAtten)
      const fwdP = rawFwd / (1 + rawFwd * 0.24)
      const ph = mix(hgPhaseFn(cosTheta, -0.30 * phaseAtten), fwdP, 0.72)
      scatter += contrib * beer * ph
      atten *= 0.44; contrib *= 0.48; phaseAtten *= 0.54
    }
    const rim = Math.exp(-tauEff * 1.2) * 0.32
    const powder = 1 - Math.exp(-tau * 2.4)
    const pb = mix(0.70 + 0.30 * powder, 1, smoothstep(-0.40, 0.20, cosTheta))
    return (scatter + rim / (4 * Math.PI)) * pb * (4 * Math.PI)
  }
  const marchRay = (rd, jitter, shippedMode) => {
    const rEarth = 6360, minAlt = 1.2, maxAlt = 3.8, invThick = 1 / 2.6, stepScale = 2.6 * 0.48
    const r0 = rEarth + cfg.camPos[1]
    const tStart = Math.max(intersect(r0, rd[1], rEarth + minAlt)[1], 0)
    const tEnd = Math.min(intersect(r0, rd[1], rEarth + maxAlt)[1], tStart + 110)
    if (tEnd <= tStart + 0.001) return [0, 0, 0, 1]
    const baseDt = (tEnd - tStart) / 48
    const cosTheta = rd[0] * sunDir[0] + rd[1] * sunDir[1] + rd[2] * sunDir[2]
    let t = tStart + jitter * baseDt, trans = 1, rr = 0, rg = 0, rb = 0, zeroStreak = 0, firstHitDone = false
    for (let step = 0; step < 48 && t < tEnd && trans >= 0.01; step++) {
      const stride = zeroStreak >= 3 ? 2 : 1
      const dt = Math.min(baseDt * stride, tEnd - t)
      const pxP = rd[0] * t, pyP = r0 + rd[1] * t, pzP = rd[2] * t
      const altKm = Math.hypot(pxP, pyP, pzP) - rEarth, h = (altKm - minAlt) * invThick
      const wx = cfg.camPos[0] + rd[0] * t, wz = cfg.camPos[2] + rd[2] * t
      const sigmaT = sampleDensityShipped(wx, altKm, wz, h, zeroStreak < 3, cfg)
      if (sigmaT > 0.0005) {
        if (zeroStreak >= 3) { t = Math.max(tStart, t - baseDt); zeroStreak = 0; continue }
        if (shippedMode && !firstHitDone && trans > 0.99 && sigmaT * baseDt > 0.6) {
          t = Math.max(tStart, t - baseDt * 0.5); firstHitDone = true; continue
        }
        zeroStreak = 0; firstHitDone = true
        const effSigma = sigmaT * (1 - smoothstep(66, 110, t - tStart))
        if (effSigma > 0.0002) {
          let lightTau = 0, prevFrac = 0
          for (let i = 0; i < 6; i++) {
            const frac = LIGHT_STEP_FRACS[i], dist = frac * stepScale, ds = (frac - prevFrac) * stepScale
            prevFrac = frac
            const cs = dist * 0.28
            const cx = (t1[0] * LIGHT_CONE_XY[i][0] + t2[0] * LIGHT_CONE_XY[i][1]) * cs
            const cy = (t1[1] * LIGHT_CONE_XY[i][0] + t2[1] * LIGHT_CONE_XY[i][1]) * cs
            const cz = (t1[2] * LIGHT_CONE_XY[i][0] + t2[2] * LIGHT_CONE_XY[i][1]) * cs
            const lAlt = Math.hypot(pxP + sunDir[0] * dist + cx, pyP + sunDir[1] * dist + cy, pzP + sunDir[2] * dist + cz) - rEarth
            const lh = (lAlt - minAlt) * invThick
            if (lh > 0.001 && lh < 0.999) lightTau += sampleDensityShipped(wx + sunDir[0] * dist + cx, lAlt, wz + sunDir[2] * dist + cz, lh, i < 2, cfg) * ds
          }
          const energy = shippedMode ? evalSun(lightTau, cosTheta) : legacyEvalSun(lightTau, cosTheta)
          const normDens = clamp(sigmaT / cfg.densityScale, 0, 1)
          const at = smoothstep(0.04, 0.68, h)
          const occ = mix(0.68, 1.24, smoothstep(0.03, 0.62, h)) * mix(0.66, 1.0, Math.exp(-lightTau * 0.32)) * mix(1.0, 0.72, normDens * (1 - smoothstep(0.45, 0.85, h)))
          const stT = Math.exp(-effSigma * dt), wgt = trans * (1 - stT)
          rr += wgt * (sunCol[0] * energy + mix(cfg.ambGround[0] * 0.90, cfg.ambSky[0] * 1.15, at) * occ)
          rg += wgt * (sunCol[1] * energy + mix(cfg.ambGround[1] * 0.90, cfg.ambSky[1] * 1.15, at) * occ)
          rb += wgt * (sunCol[2] * energy + mix(cfg.ambGround[2] * 0.90, cfg.ambSky[2] * 1.15, at) * occ)
          trans *= stT
        }
      } else zeroStreak++
      t += dt
    }
    return [rr, rg, rb, trans < 0.01 ? 0 : trans]
  }

  const W = 64, H = 24, phases = [0.125, 0.375, 0.625, 0.875]
  const diffRgbs = [], legacyDiffRgbs = []
  let cloudSamples = 0, shippedHighReset = 0, legacyHighReset = 0
  const baseW60 = 0.42
  for (let y = 0; y < H; y++) {
    const ndcY = 1 - ((y + 0.5) / H) * 2
    for (let x = 0; x < W; x++) {
      const ndcX = ((x + 0.5) / W) * 2 - 1
      const rd = unit3(
        fwd[0] + right[0] * ndcX * tanHalf * aspect + up[0] * ndcY * tanHalf,
        fwd[1] + right[1] * ndcX * tanHalf * aspect + up[1] * ndcY * tanHalf,
        fwd[2] + right[2] * ndcX * tanHalf * aspect + up[2] * ndcY * tanHalf,
      )
      if (rd[1] < 0.03) continue
      const samples = phases.map((j) => marchRay(rd, j, true))
      const legSamples = phases.map((j) => marchRay(rd, j, false))
      const mean = [0, 0, 0, 0], legMean = [0, 0, 0, 0]
      for (let i = 0; i < 4; i++) for (let c = 0; c < 4; c++) { mean[c] += samples[i][c] * 0.25; legMean[c] += legSamples[i][c] * 0.25 }
      if (1 - mean[3] < 0.15) continue
      for (let i = 0; i < 4; i++) {
        cloudSamples++
        const s = samples[i], ls = legSamples[i]
        const pk = Math.max(s[0], s[1], s[2], mean[0], mean[1], mean[2])
        const dr = Math.max(Math.abs(s[0] - mean[0]), Math.abs(s[1] - mean[1]), Math.abs(s[2] - mean[2])) / (1 + pk)
        const da = Math.abs(s[3] - mean[3])
        diffRgbs.push(dr)
        const shippedDiff = Math.max(da, dr * diffRgbWeight)
        if (mix(baseW60, freshHi, smoothstep(diffLo, diffHi, shippedDiff)) > 0.75) shippedHighReset++

        const lpk = Math.max(ls[0], ls[1], ls[2], legMean[0], legMean[1], legMean[2])
        const ldr = Math.max(Math.abs(ls[0] - legMean[0]), Math.abs(ls[1] - legMean[1]), Math.abs(ls[2] - legMean[2])) / (1 + lpk)
        const lda = Math.abs(ls[3] - legMean[3])
        legacyDiffRgbs.push(ldr)
        const legacyDiff = Math.max(lda, ldr)
        if (mix(baseW60, 0.96, smoothstep(0.10, 0.35, legacyDiff)) > 0.75) legacyHighReset++
      }
    }
  }
  diffRgbs.sort((a, b) => a - b)
  legacyDiffRgbs.sort((a, b) => a - b)
  const p95 = diffRgbs[Math.floor(diffRgbs.length * 0.95)] || 0
  const legP95 = legacyDiffRgbs[Math.floor(legacyDiffRgbs.length * 0.95)] || 0
  const shippedResetFrac = shippedHighReset / Math.max(1, cloudSamples)
  const legacyResetFrac = legacyHighReset / Math.max(1, cloudSamples)
  assert.ok(cloudSamples > 400, `enough golden-hour Style C cloud samples (${cloudSamples})`)
  assert.ok(p95 < 0.25 && p95 < legP95, `shipped golden-hour diffRgb p95 (${p95.toFixed(3)}) must be < 0.25 and below legacy (${legP95.toFixed(3)})`)
  assert.ok(
    shippedResetFrac < 0.04,
    `stationary golden-hour Style C temporal reset rate (${(shippedResetFrac * 100).toFixed(1)}%) must be < 4%`,
  )
  assert.ok(
    legacyResetFrac > 0.06 && legacyResetFrac > shippedResetFrac * 2.5,
    `positive control: legacy rim + unweighted diffRgb triggers ${(legacyResetFrac * 100).toFixed(1)}% high resets vs shipped ${(shippedResetFrac * 100).toFixed(1)}%`,
  )
})
