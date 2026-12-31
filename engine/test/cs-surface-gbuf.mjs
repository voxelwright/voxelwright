// CPU + stub-device tests for WS1 Slice R1 (#2646): cs_refl_classify, the plan's cs_surface, writes the half-res G-buffer.
// Verifies:
//   1. Naga WGSL validation of every reflCode variant (f32/f16, bricks, surveyed walls) and halfGbufCode with zero errors.
//   2. Core WebGPU storage-texture compliance: every compute entry point statically uses, and its layout binds, <= 4 storage textures.
//   3. Single-exit WGSL helper hygiene, subpixel-0 reuse, and exact encoding parity with fs_half_gbuf, reversed-Z depth included.
//   4. Stub-device marcher lifecycle: no march-half-gbuf pipeline or pass by default, all four targets written with reflections
//      on or off, the A/B switch in one build, the Phase 6 fallback, 0 allocations on min/phone, 0 steady-state allocations.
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

const { reflCode } = await import('../page/march-trace/refl.ts')
const { halfGbufCode } = await import('../page/march-trace/gbuffer.ts')
const { GLOBALS, HANDOVER, EDITED, GLASS, lightWgsl, AIR, NOISE, sunlitText } = await import('../page/march/wgsl-lib.ts')
const { LANDMARK_LIGHT } = await import('../page/march/materials.ts')
const { PANE_LIGHT, LIT_LETTERS, EDITS, TRIES, THROUGH, PANES, VELOCITY_FORMAT, HALF_VEL_FORMAT, VIS_NORMAL_FORMAT, HALF_DEPTH_FLOAT_FORMAT, csSurfaceGbufAsked, SHADOWS, MIRRORS } = await import('../page/march/config.ts')
const { UPPER_WINDOW_CI_MIN } = await import('../page/upper-window.ts')
const { marcher } = await import('../page/march.ts')

const CORE_STORAGE_FORMATS = new Set([
  'rgba8unorm', 'rgba8snorm', 'rgba8uint', 'rgba8sint',
  'rgba16uint', 'rgba16sint', 'rgba16float',
  'r32uint', 'r32sint', 'r32float',
  'rg32uint', 'rg32sint', 'rg32float',
  'rgba32uint', 'rgba32sint', 'rgba32float',
])

const mockWorldOptions = (bricks = false, surveyedWalls = true) => ({
  stride: 332,
  options: { grid: [8, 4, 8], fine: 0, bricks, fineSun: false, surveyedWalls },
})

const reflDepsFor = (useF16) => ({
  GLOBALS,
  LIGHT: lightWgsl(useF16),
  GLASS,
  AIR,
  NOISE,
  LANDMARK_LIGHT,
  sunlitText,
  PANE_LIGHT,
  LIT_LETTERS,
  EDITS,
  TRIES,
})

const traceDeps = { GLOBALS, HANDOVER, EDITED, GLASS, LIT_LETTERS, EDITS, TRIES, THROUGH, PANES }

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

function findNaga() {
  const candidates = [process.env.NAGA, join(homedir(), '.cargo/bin/naga')]
  for (const p of candidates) {
    if (p && existsSync(p)) return p
  }
  const probe = spawnSync('naga', ['--version'], { encoding: 'utf8' })
  return probe.status === 0 ? 'naga' : null
}

test('naga validates reflCode (f32/f16, bricks off/on, surveyed walls off/on) and halfGbufCode with zero errors', () => {
  const nagaPath = findNaga()
  assert.ok(nagaPath, 'expected naga CLI at $NAGA, ~/.cargo/bin/naga, or PATH')
  const dir = mkdtempSync(join(tmpdir(), 'cs-surface-gbuf-naga-'))
  try {
    const modules = [
      ['refl-f32.wgsl', reflCode(mockWorldOptions(false), reflDepsFor(false), false)],
      ['refl-f16.wgsl', reflCode(mockWorldOptions(false), reflDepsFor(true), true)],
      ['refl-bricks-f32.wgsl', reflCode(mockWorldOptions(true), reflDepsFor(false), false)],
      ['refl-no-surveyed-walls-f32.wgsl', reflCode(mockWorldOptions(false, false), reflDepsFor(false), false)],
      ['refl-no-surveyed-walls-f16.wgsl', reflCode(mockWorldOptions(false, false), reflDepsFor(true), true)],
      ['half-gbuf.wgsl', halfGbufCode(traceDeps)],
    ]
    for (const [name, src] of modules) {
      const file = join(dir, name)
      writeFileSync(file, src, 'utf8')
      const res = spawnSync(nagaPath, [file], { encoding: 'utf8' })
      assert.equal(res.status, 0, `naga failed on ${name}:\n${res.stderr || res.stdout}`)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('encodeHalfGbuf WGSL is single-exit, reserved-name-free, reuses subpixel 0, and preserves classifyPixel & envProbe isolation', () => {
  const wgsl = reflCode(mockWorldOptions(false), reflDepsFor(false), false)
  const encodeFn = extractWgslFn(wgsl, 'encodeHalfGbuf')
  const classifyFn = extractWgslFn(wgsl, 'cs_refl_classify')
  const envProbeFn = extractWgslFn(wgsl, 'cs_env_probe')
  const litHitFn = extractWgslFn(wgsl, 'reflLitHit')

  // Single-exit Metal AGX compile rule (#431).
  const returns = encodeFn.match(/\breturn\b/g) ?? []
  assert.equal(returns.length, 1, `encodeHalfGbuf must be single-exit (found ${returns.length} returns)`)

  // Zero reserved WGSL identifiers.
  for (const [name, body] of [['encodeHalfGbuf', encodeFn], ['cs_refl_classify', classifyFn]]) {
    assert.doesNotMatch(body, /\b(?:let|var)\s+(?:patch|half|far|filter|sample|cast|pass|from)\s*[:=]/, `${name}: no reserved WGSL identifiers`)
  }

  // Reuses subpixel 0 (hpx * 2) loaded during the Bayer classification loop and gates writes on rp.state.w bit 0.
  assert.match(classifyFn, /if\s*\(\s*sub\s*==\s*0u\s*\)\s*\{\s*haveSub0\s*=\s*true;/, 'cs_refl_classify caches subpixel 0 from Bayer loop')
  assert.match(wgsl, /const SURFACE_HALF_GBUF = 1u;\s*const SURFACE_REFL = 2u;/, 'bits as march/draw.ts sets them')
  const reflJob = classifyFn.indexOf('if ((rp.state.w & SURFACE_REFL) != 0u)'), gbufJob = classifyFn.indexOf('if ((rp.state.w & SURFACE_HALF_GBUF) != 0u)')
  const picks = [...classifyFn.matchAll(/picked = true;/g)].map((m) => m.index)
  assert.ok(reflJob > 0 && gbufJob > reflJob, 'each job has its own gate')
  assert.ok(picks.length === 1 && picks[0] > reflJob && picks[0] < gbufJob, 'only the reflection job picks a tile, so without it nothing is appended')
  assert.doesNotMatch(classifyFn, /reflRawOut/, 'reflRawOut would be a fifth storage texture')
  assert.match(classifyFn, /textureStore\(\s*halfGeomOut\b/, 'writes halfGeomOut')
  assert.match(classifyFn, /textureStore\(\s*halfVelOut\b/, 'writes halfVelOut')
  assert.match(classifyFn, /textureStore\(\s*halfDepthOut\s*,\s*vec2i\(hpx\)\s*,\s*vec4f\(hg\.depth, 0\.0, 0\.0, 0\.0\)\s*\)/, 'writes halfDepthOut')
  assert.match(classifyFn, /textureStore\(\s*halfMatAlbedoOut\s*,\s*vec2i\(hpx\)\s*,\s*0\s*,\s*hg\.material\s*\)/, 'writes material to layer 0')
  assert.match(classifyFn, /textureStore\(\s*halfMatAlbedoOut\s*,\s*vec2i\(hpx\)\s*,\s*1\s*,\s*hg\.albedo\s*\)/, 'writes albedo to layer 1')

  // Preserve render-pass-perf.mjs classifyBody invariant (matte prefilter before reflRayAt).
  const classifyBody = wgsl.slice(wgsl.indexOf('fn classifyPixel('), wgsl.indexOf('fn cs_refl_classify('))
  const reflRayIdx = classifyBody.indexOf('reflRayAt(fpx)')
  assert.ok(reflRayIdx > 0)
  for (const tok of ['isGlass', 'maybeWater', 'maybeWet', 'maybeSpec']) {
    const idx = classifyBody.indexOf(tok)
    assert.ok(idx >= 0 && idx < reflRayIdx, `classifyPixel prefilter token ${tok} stays before reflRayAt`)
  }

  // envProbeLayout1 isolation: cs_env_probe and reflLitHit must not reference half-Gbuf storage targets.
  for (const [name, body] of [['cs_env_probe', envProbeFn], ['reflLitHit', litHitFn]]) {
    assert.doesNotMatch(body, /\b(?:halfGeomOut|halfVelOut|halfMatAlbedoOut|halfDepthOut)\b/, `${name} must not reference half G-buffer storage textures`)
  }

  // Legacy halfGbufCode matches rgba16float velocity target (vec4f).
  const gbufWgsl = halfGbufCode(traceDeps)
  assert.match(gbufWgsl, /@location\(1\)\s*velocity:\s*vec4f/, 'fs_half_gbuf outputs vec4f velocity matching HALF_VEL_FORMAT')
  assert.equal(VELOCITY_FORMAT, 'rg16float', 'full-res VELOCITY_FORMAT remains rg16float')
  assert.equal(HALF_VEL_FORMAT, 'rgba16float', 'HALF_VEL_FORMAT uses core storage-compatible & filterable rgba16float')
  assert.ok(CORE_STORAGE_FORMATS.has(HALF_VEL_FORMAT))
  assert.ok(CORE_STORAGE_FORMATS.has(VIS_NORMAL_FORMAT))
  assert.equal(HALF_DEPTH_FLOAT_FORMAT, 'r32float')

  // The entry point itself, not only its layout: four storage textures, the baseline of a stage.
  const storage = [...wgsl.matchAll(/var (\w+): texture_storage_\w+</g)].map((m) => m[1])
  for (const entry of ['cs_refl_classify', 'cs_refl_trace', 'cs_refl_denoise', 'cs_env_probe']) {
    const used = storage.filter((name) => new RegExp(`\\b${name}\\b`).test(extractWgslFn(wgsl, entry)))
    assert.ok(used.length <= 4, `${entry} uses ${used.length} storage textures: ${used.join(', ')}`)
  }
})

test('the address asks for the render pass by either name, and cs_surface otherwise', () => {
  assert.equal(csSurfaceGbufAsked(''), true)
  assert.equal(csSurfaceGbufAsked('?cs_surface_gbuf=1'), true)
  assert.equal(csSurfaceGbufAsked('?cs_surface_gbuf=0'), false)
  assert.equal(csSurfaceGbufAsked('?legacy_half_gbuf=1'), false)
})

// Pure-CPU parity check between legacy fs_half_gbuf and compute encodeHalfGbuf formulas.
const FACE_NORMALS = [
  [-1, 0, 0], [1, 0, 0], [0, -1, 0], [0, 1, 0], [0, 0, -1], [0, 0, 1],
]

function faceNormal(packed) {
  const idx = (packed >>> 20) & 7
  return FACE_NORMALS[idx] ?? [0, 0, 0]
}

function visSurfTagCpu(v0) {
  const faceIdx = (v0[3] >>> 20) & 7
  const stuff = v0[3] & 15
  const ci = (v0[3] >>> 8) & 255
  const cellCoord = faceIdx < 2 ? v0[0] : (faceIdx < 4 ? v0[1] : v0[2])
  const h = (Math.imul(faceIdx + 1, 37) ^ Math.imul(stuff + 1, 13) ^ Math.imul(ci, 7) ^ Math.imul(cellCoord & 63, 29)) >>> 0
  return (h % 254) + 1
}

function evalHalfGbufReference(sample, ctx) {
  const { fpx, v0, v1, aboveV0 } = sample
  if (v1[0] < 0) {
    return {
      geom: [0, 0, 0, 0],
      velocity: [0, 0, 0, 0],
      material: [0.9, 0, 0, 0],
      albedo: [1, 1, 1, 0],
      depth: 0,
    }
  }
  const jitUV = [(fpx[0] + 0.5 + ctx.jitter[0]) / ctx.res[0], (fpx[1] + 0.5 + ctx.jitter[1]) / ctx.res[1]]
  const uv = [jitUV[0] * 2 - 1, jitUV[1] * 2 - 1]
  const rx = ctx.forward[0] + ctx.right[0] * (uv[0] * ctx.tanHalf * ctx.aspect) - ctx.up[0] * (uv[1] * ctx.tanHalf)
  const ry = ctx.forward[1] + ctx.right[1] * (uv[0] * ctx.tanHalf * ctx.aspect) - ctx.up[1] * (uv[1] * ctx.tanHalf)
  const rz = ctx.forward[2] + ctx.right[2] * (uv[0] * ctx.tanHalf * ctx.aspect) - ctx.up[2] * (uv[1] * ctx.tanHalf)
  const rl = Math.hypot(rx, ry, rz)
  const rd = [rx / rl, ry / rl, rz / rl]
  const linZ = Math.max(v1[0] * (rd[0] * ctx.forward[0] + rd[1] * ctx.forward[1] + rd[2] * ctx.forward[2]), 1.0)

  const kind = v0[3] & 0xffff
  const stuff = kind & 15
  const ci = (kind >>> 8) & 255
  let n = faceNormal(v0[3])
  if (n[0] * n[0] + n[1] * n[1] + n[2] * n[2] < 0.5) n = [-rd[0], -rd[1], -rd[2]]
  if (Math.abs(n[1]) < 0.5) {
    const kerbLip = stuff === 7 && v1[2] <= -5.0
    if (stuff === 1 || stuff === 3 || stuff === 4 || stuff === 6 || kerbLip) {
      n = [0, 1, 0]
    } else if (stuff === 7 && fpx[1] > 0 && aboveV0) {
      if (((aboveV0[3] >>> 20) & 7) === 3 && aboveV0[1] === v0[1]) {
        n = [0, 1, 0]
      }
    }
  }

  let vel = [0, 0]
  if (ctx.hasPrev) {
    const wp = [ctx.eye[0] + rd[0] * v1[0], ctx.eye[1] + rd[1] * v1[0], ctx.eye[2] + rd[2] * v1[0]]
    const clip = ctx.prevViewProj(wp)
    if (clip[3] <= 1e-4) {
      vel = [2, 2]
    } else {
      const prevUV = [(clip[0] / clip[3]) * 0.5 + 0.5, 0.5 - (clip[1] / clip[3]) * 0.5]
      vel = [prevUV[0] - jitUV[0], prevUV[1] - jitUV[1]]
    }
  }

  const m = ctx.materials[stuff]
  const surfRough = (kind & 128) !== 0 ? Math.min(m.rough, 0.22) : m.rough
  const surfMet = stuff === 12 && ((kind & 128) !== 0 || ci === 0) ? Math.max(m.metallic, 0.65) : m.metallic
  const wetSurf = (stuff === 6 || stuff === 7) && n[1] > 0.5 ? 1.0 : 0.0
  const surfTagNorm = visSurfTagCpu(v0) / 255.0
  const lodLevel = (v0[3] >>> 16) & 15
  const lodCodeNorm = Math.min(lodLevel + 1, 16) / 255.0
  let baseAlb = m.colour
  if (ci !== 0 && !(stuff === 11 && ci >= UPPER_WINDOW_CI_MIN)) baseAlb = ctx.palette[ci]
  baseAlb = baseAlb.map((c) => Math.min(1.0, Math.max(0.04, c)))
  return {
    geom: [n[0], n[1], n[2], Math.min(linZ, 65000.0)],
    velocity: [vel[0], vel[1], 0, 0],
    material: [surfRough, surfMet, wetSurf, surfTagNorm],
    albedo: [baseAlb[0], baseAlb[1], baseAlb[2], lodCodeNorm],
    depth: Math.min(1.0, Math.max(0.0, 1.0 / linZ)),
  }
}

test('encodeHalfGbuf WGSL mirrors fs_half_gbuf across sky, solid wall, road/kerb, water, metal, upper window, and velocity edge cases', () => {
  const reflWgsl = reflCode(mockWorldOptions(false), reflDepsFor(false), false)
  const gbufWgsl = halfGbufCode(traceDeps)
  const encodeFn = extractWgslFn(reflWgsl, 'encodeHalfGbuf')
  const legacyFn = extractWgslFn(gbufWgsl, 'fs_half_gbuf')

  // Verify every canonical encoding statement appears identically in both shaders.
  const sharedFormulas = [
    'let surfRough = select(m.rough, min(m.rough, 0.22), (kind & 128u) != 0u);',
    'let surfMet = select(m.metallic, max(m.metallic, 0.65), stuff == 12u && (((kind & 128u) != 0u) || ci == 0u));',
    'let wetSurf = select(0.0, 1.0, (stuff == 6u || stuff == 7u) && n.y > 0.5);',
    'let surfTagNorm = f32(visSurfTag(v0, true)) / 255.0;',
    'let lodCodeNorm = f32(min(lodLevel + 1u, 16u)) / 255.0;',
    'let kerbLip = stuff == 7u && v1.z <= -5.0;',
    'baseAlb = clamp(baseAlb, vec3f(0.04), vec3f(1.0));',
  ]
  for (const formula of sharedFormulas) {
    assert.ok(encodeFn.includes(formula), `encodeHalfGbuf missing formula: ${formula}`)
    assert.ok(legacyFn.includes(formula), `fs_half_gbuf missing formula: ${formula}`)
  }
  // Depth: one expression over the same near plane in both, and 0 on sky in both.
  const flat = (wgsl) => wgsl.replace(/HALF_GBUF_NEAR/g, 'NEAR').replace(/\s+/g, ' ')
  for (const [name, fn] of [['encodeHalfGbuf', encodeFn], ['fs_half_gbuf', legacyFn]]) {
    assert.ok(flat(fn).includes('let linZ = max(v1.x * dot(rd, g.forward), NEAR);'), `${name}: linZ`)
    assert.ok(flat(fn).includes('clamp(NEAR / linZ, 0.0, 1.0)'), `${name}: reversed-Z depth`)
    assert.match(flat(fn), /vec4f\(1\.0, 1\.0, 1\.0, 0\.0\), 0\.0,? ?\)/, `${name}: depth 0 on sky`)
  }
  assert.match(reflWgsl, /const HALF_GBUF_NEAR = 1\.0;/)
  assert.match(gbufWgsl, /const NEAR = 1\.0;/)

  // Exercise all edge cases against the reference encoder.
  const materials = Array.from({ length: 16 }, (_, i) => ({
    colour: [0.1 + i * 0.04, 0.2, 0.3],
    rough: i === 5 ? 0.06 : 0.75,
    metallic: i === 12 ? 0.4 : 0.0,
  }))
  const palette = Array.from({ length: 256 }, (_, i) => [0.02 + (i % 10) * 0.1, 0.5, 0.8])
  const ctx = {
    res: [640, 360],
    jitter: [0.25, -0.25],
    eye: [0, 10, 0],
    forward: [0, 0, -1],
    right: [1, 0, 0],
    up: [0, 1, 0],
    tanHalf: 0.7,
    aspect: 640 / 360,
    hasPrev: true,
    prevViewProj: ([x, y, z]) => [x, y, 1, -z],
    materials,
    palette,
  }
  const pack = (stuff, ci, lod, face, flags = 0) => (stuff | flags | (ci << 8) | (lod << 16) | (face << 20) | (1 << 23)) >>> 0

  // 1. Sky miss
  const sky = evalHalfGbufReference({ fpx: [0, 0], v0: [0, 0, 0, 0], v1: [-1, 0, 0, 0] }, ctx)
  assert.deepEqual(sky, { geom: [0, 0, 0, 0], velocity: [0, 0, 0, 0], material: [0.9, 0, 0, 0], albedo: [1, 1, 1, 0], depth: 0 })

  // 2. Solid wall (horizontal normal preserved, wetSurf = 0, clamped albedo, lodCode = 2/255)
  const wall = evalHalfGbufReference({ fpx: [100, 80], v0: [12, 20, 5, pack(2, 10, 1, 0)], v1: [40, 0, 0, 0] }, ctx)
  assert.deepEqual(wall.geom.slice(0, 3), [-1, 0, 0])
  assert.equal(wall.material[2], 0.0)
  assert.equal(wall.albedo[0], 0.04, 'albedo clamped to >= 0.04')
  assert.equal(wall.albedo[3], 2 / 255)
  assert.equal(wall.depth, 1 / wall.geom[3], 'reversed-Z of the linear depth beside it')
  const touching = evalHalfGbufReference({ fpx: [320, 180], v0: [12, 20, 5, pack(2, 10, 1, 0)], v1: [0.2, 0, 0, 0] }, ctx)
  assert.equal(touching.depth, 1, 'nearer than the near plane clamps to 1')
  assert.equal(wall.velocity[2], 0)
  assert.equal(wall.velocity[3], 0)

  // 3. Road top & vertical asphalt riser & sidewalk kerb lip -> normal snapped up, wetSurf = 1
  const roadTop = evalHalfGbufReference({ fpx: [200, 200], v0: [1, 0, 1, pack(6, 0, 0, 3)], v1: [25, 0, 0, 0] }, ctx)
  const roadSide = evalHalfGbufReference({ fpx: [200, 200], v0: [1, 0, 1, pack(6, 0, 0, 1)], v1: [25, 0, 0, 0] }, ctx)
  const kerbLip = evalHalfGbufReference({ fpx: [200, 200], v0: [1, 0, 1, pack(7, 0, 0, 1)], v1: [25, 0, -6.0, 0] }, ctx)
  const kerbRiser = evalHalfGbufReference({
    fpx: [200, 200],
    v0: [1, 5, 1, pack(7, 0, 0, 1)],
    v1: [25, 0, 0, 0],
    aboveV0: [1, 5, 1, pack(7, 0, 0, 3)],
  }, ctx)
  for (const r of [roadTop, roadSide, kerbLip, kerbRiser]) {
    assert.deepEqual(r.geom.slice(0, 3), [0, 1, 0])
    assert.equal(r.material[2], 1.0)
  }

  // 4. Water top -> normal up, wetSurf = 0, low roughness
  const water = evalHalfGbufReference({ fpx: [320, 180], v0: [0, 0, 0, pack(5, 0, 0, 3)], v1: [50, 0, 0, 0] }, ctx)
  assert.deepEqual(water.geom.slice(0, 3), [0, 1, 0])
  assert.equal(water.material[0], 0.06)
  assert.equal(water.material[2], 0.0)

  // 5. Polished metal -> rough capped at 0.22, metallic lifted to >= 0.65
  const metal = evalHalfGbufReference({ fpx: [120, 120], v0: [3, 4, 5, pack(12, 5, 0, 4, 128)], v1: [18, 0, 0, 0] }, ctx)
  assert.equal(metal.material[0], 0.22)
  assert.equal(metal.material[1], 0.65)

  // 6. Upper window -> keeps base material colour instead of palette lookup
  const upperWin = evalHalfGbufReference({ fpx: [120, 120], v0: [3, 4, 5, pack(11, UPPER_WINDOW_CI_MIN, 0, 4)], v1: [30, 0, 0, 0] }, ctx)
  assert.deepEqual(upperWin.albedo.slice(0, 3), materials[11].colour)

  // 7. Behind-camera previous clip -> sentinel (2, 2, 0, 0)
  const behind = evalHalfGbufReference(
    { fpx: [320, 180], v0: [0, 0, 0, pack(2, 1, 0, 4)], v1: [10, 0, 0, 0] },
    { ...ctx, prevViewProj: () => [0, 0, 0, -1] },
  )
  assert.deepEqual(behind.velocity, [2, 2, 0, 0])

  // 8. No previous frame -> zero velocity
  const firstFrame = evalHalfGbufReference(
    { fpx: [320, 180], v0: [0, 0, 0, pack(2, 1, 0, 4)], v1: [10, 0, 0, 0] },
    { ...ctx, hasPrev: false },
  )
  assert.deepEqual(firstFrame.velocity, [0, 0, 0, 0])
})

function makeStubDevice() {
  const textures = []
  const bindGroupLayouts = []
  const bindGroups = []
  const computePipelines = []
  const renderPipelines = []
  const passOrder = []
  const renderPasses = []
  const computePasses = []
  const writtenBuffers = new Map()
  const makeBuf = (desc = {}) => {
    const size = desc.size ?? 64
    const buf = {
      label: desc.label ?? '',
      size,
      destroyed: false,
      destroy() { this.destroyed = true },
      getMappedRange: () => new ArrayBuffer(size),
      unmap() {},
      mapAsync: async () => {},
    }
    return buf
  }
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
    createShaderModule({ label }) {
      return { label, async getCompilationInfo() { return { messages: [] } } }
    },
    createBuffer(desc) { return makeBuf(desc) },
    createTexture(desc) {
      const tex = {
        label: desc?.label ?? '',
        size: desc?.size ?? [1, 1],
        format: desc?.format ?? 'rgba8unorm',
        usage: desc?.usage ?? 0,
        width: Array.isArray(desc?.size) ? desc.size[0] : (desc?.size?.width ?? 1),
        height: Array.isArray(desc?.size) ? desc.size[1] : (desc?.size?.height ?? 1),
        destroyCount: 0,
        createView(vdesc) {
          return { __view: true, label: vdesc?.label ?? desc?.label ?? '', texture: tex, desc: vdesc ?? {} }
        },
        destroy() { this.destroyCount++ },
      }
      textures.push(tex)
      return tex
    },
    createSampler() { return {} },
    createBindGroupLayout(desc) {
      const bgl = { label: desc?.label ?? '', entries: desc?.entries ?? [] }
      bindGroupLayouts.push(bgl)
      return bgl
    },
    createPipelineLayout(desc) { return { bindGroupLayouts: desc?.bindGroupLayouts ?? [] } },
    createBindGroup(desc) {
      const bg = { label: desc?.label ?? '', layout: desc?.layout, entries: desc?.entries ?? [] }
      bindGroups.push(bg)
      return bg
    },
    async createRenderPipelineAsync(desc) {
      const p = { label: desc?.label ?? '', desc }
      renderPipelines.push(p)
      return p
    },
    createRenderPipeline(desc) {
      const p = { label: desc?.label ?? '', desc }
      renderPipelines.push(p)
      return p
    },
    async createComputePipelineAsync(desc) {
      const p = { label: desc?.label ?? '', desc }
      computePipelines.push(p)
      return p
    },
    createComputePipeline(desc) {
      const p = { label: desc?.label ?? '', desc }
      computePipelines.push(p)
      return p
    },
    createCommandEncoder() {
      return {
        beginRenderPass(desc) {
          if (desc?.label) passOrder.push(`render:${desc.label}`)
          renderPasses.push(desc)
          return { setViewport() {}, setScissorRect() {}, setPipeline() {}, setBindGroup() {}, draw() {}, end() {} }
        },
        beginComputePass(desc) {
          if (desc?.label) passOrder.push(`compute:${desc.label}`)
          const run = { label: desc?.label ?? '', groups: [], size: null }
          computePasses.push(run)
          return { setPipeline() {}, setBindGroup(i, group) { run.groups[i] = group }, dispatchWorkgroups(...size) { run.size ??= size }, dispatchWorkgroupsIndirect() {}, end() {} }
        },
        copyBufferToBuffer() {},
        copyTextureToTexture() {},
        finish() { return {} },
      }
    },
    queue: {
      writeBuffer(buf, offset, data) {
        if (buf?.label && offset === 0) {
          const ab = data instanceof ArrayBuffer ? data : data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength)
          writtenBuffers.set(buf.label, new Uint32Array(ab.slice(0)))
        }
      },
      writeTexture() {},
      submit() {},
      onSubmittedWorkDone: () => Promise.resolve(),
    },
  }
  return { device, textures, bindGroupLayouts, bindGroups, computePipelines, renderPipelines, passOrder, renderPasses, computePasses, writtenBuffers }
}

function makeStubWorld(device) {
  const levels = [0, 1].map(() => ({
    grid: [8, 4, 8],
    whole: { low: [0, 0, 0], high: [8, 4, 8] },
    topOrigin: [0, 0, 0],
    unmade: 0,
    roof: 256,
    roofs: [256, 256, 256, 256],
  }))
  return {
    stride: 332,
    options: { grid: [8, 4, 8], fine: 0, bricks: false, fineSun: false, surveyedWalls: false },
    levels,
    poolBuffer: device.createBuffer({ label: 'world-pool', size: 1024 }),
    topBuffer: device.createBuffer({ label: 'world-top', size: 1024 }),
    sea: 0,
    flush() {},
  }
}

const sampleView = {
  eye: [32, 24, 32],
  forward: [0, 0, -1],
  right: [1, 0, 0],
  up: [0, 1, 0],
  tanHalf: 0.7,
}

const targetFor = (device) => ({
  color: device.createTexture({ label: 'to-color', size: [64, 64], format: 'rgba16float' }).createView(),
  depth: device.createTexture({ label: 'to-depth', size: [64, 64], format: 'depth32float' }).createView(),
  size: [64, 64],
  allocSize: [64, 64],
  format: 'rgba16float',
})

/** A desktop marcher with a GI (or ReSTIR) pass that notes the half-res views it is handed. */
async function litMarcher({ restirOnly = false, ...options } = {}) {
  const stub = makeStubDevice()
  const m = await marcher(stub.device, 'rgba16float', makeStubWorld(stub.device), false, false, [640, 360], {
    qualityTier: 'high', phone: false, gtao: false, gi: true, sparseVis: false, splitRefl: true, fastShade: false, deferNonCritical: false, ...options,
  })
  const booted = { compute: stub.computePipelines.map((p) => p.label), render: stub.renderPipelines.map((p) => p.label) }
  const giView = stub.device.createTexture({ label: 'mock-gi-out', size: [32, 32], format: 'rgba16float' }).createView()
  const seen = []
  const gi = {
    lit: true,
    giView,
    inject() {},
    traceAndDenoise(_enc, input) {
      stub.passOrder.push('custom:march-gi')
      seen.push(input)
      return giView
    },
  }
  // ReSTIR in place of GI, by the light of one clustered lamp.
  const restir = {
    dispatch(_enc, input) {
      stub.passOrder.push('custom:march-restir')
      seen.push(input)
      return input.outputLayers.diffuse
    },
  }
  if (restirOnly) {
    const lamps = await m.localLights.initClustered(64)
    const stats = lamps.stats
    lamps.stats = () => ({ ...stats(), lightCount: 1 })
  }
  m.setExternalPasses(restirOnly ? { restir } : { gi })
  await m.whenWarm()
  const target = targetFor(stub.device)
  let time = 0
  const draw = () => {
    stub.passOrder.length = stub.renderPasses.length = stub.computePasses.length = seen.length = 0
    m.draw(stub.device.createCommandEncoder(), target, sampleView, SHADOWS | MIRRORS, ++time, undefined, undefined, undefined, restirOnly ? { restirActive: true, clusterActive: true } : { giActive: true })
    return {
      order: [...stub.passOrder],
      lit: seen[0],
      flags: stub.writtenBuffers.get('march-refl-params')?.[7],
      surface: stub.computePasses.find((p) => p.label === 'march-refl-classify'),
    }
  }
  return { stub, m, gi, draw, booted }
}

const bound = (run, binding) => run.groups[1].entries.find((e) => e.binding === binding)?.resource

/** The one surface dispatch of a frame covers the half-res frame and writes the four textures GI then reads. */
function assertWritesWhatGiReads(frame) {
  assert.ok(frame.lit, `GI or ReSTIR ran: ${frame.order.join(' -> ')}`)
  assert.equal(frame.order.filter((p) => p === 'compute:march-refl-classify').length, 1, 'one surface dispatch a frame')
  assert.ok(!frame.order.includes('render:march-half-gbuf'), `no half G-buffer render pass: ${frame.order.join(' -> ')}`)
  assert.ok(frame.order.indexOf('compute:march-refl-classify') < frame.order.findIndex((p) => p.startsWith('custom:')), 'before its reader')
  assert.deepEqual(frame.surface.size, [4, 4, 1], '32x32 half-res texels in 8x8 groups')
  assert.equal(bound(frame.surface, 17), frame.lit.normal)
  assert.equal(bound(frame.surface, 18), frame.lit.velocity)
  assert.equal(bound(frame.surface, 19).texture, (frame.lit.surfTag ?? frame.lit.material).texture)
  assert.equal(bound(frame.surface, 20), frame.lit.depth)
  const usage = frame.lit.depth.texture.usage
  assert.equal(frame.lit.depth.texture.format, 'r32float')
  assert.ok((usage & GPUTextureUsage.STORAGE_BINDING) && (usage & GPUTextureUsage.TEXTURE_BINDING))
}

test('min/phone allocates no half G-buffer or reflection target', async () => {
  const stub = makeStubDevice()
  const m = await marcher(stub.device, 'rgba16float', makeStubWorld(stub.device), false, false, [640, 360], {
    qualityTier: 'min', phone: true, gtao: false, gi: false, sparseVis: false, splitRefl: false, fastShade: true, deferNonCritical: true,
  })
  m.draw(stub.device.createCommandEncoder(), targetFor(stub.device), sampleView, SHADOWS | MIRRORS, 1.0)
  const made = stub.textures.filter((t) => /^march-(?:half-|refl-(?:hist|meta|half-))/.test(t.label)).map((t) => t.label)
  assert.deepEqual(made, [])
  assert.ok(!stub.computePipelines.some((p) => /^march-refl/.test(p.label)) && !stub.renderPipelines.some((p) => p.label === 'march-half-gbuf'))
  m.destroy()
})

test('by default cs_surface writes the half G-buffer in the reflection classify dispatch, and the render pass is never made', async () => {
  const { stub, m, draw, booted } = await litMarcher()
  assert.equal(m.csSurfaceHalfGbuf, true, 'on by default')
  assert.equal(booted.compute.filter((l) => l === 'march-refl-classify').length, 1)
  assert.ok(!booted.render.includes('march-half-gbuf'), 'not compiled at boot')

  // The layout against a device that offers nothing optional: exactly the four targets, all core storage formats.
  const layout = stub.bindGroupLayouts.find((b) => b.label === 'march-refl-classify-bgl1')
  assert.deepEqual(layout.entries.filter((e) => e.storageTexture).map((e) => [e.binding, e.storageTexture.format, e.storageTexture.viewDimension ?? '2d']), [
    [17, 'rgba16float', '2d'], [18, 'rgba16float', '2d'], [19, 'rgba8unorm', '2d-array'], [20, 'r32float', '2d'],
  ])
  for (const b of stub.bindGroupLayouts.filter((b) => /^march-/.test(b.label))) {
    const storage = b.entries.filter((e) => e.storageTexture)
    assert.ok(storage.length <= 4, `${b.label} binds ${storage.length} storage textures`)
    for (const e of storage) assert.ok(CORE_STORAGE_FORMATS.has(e.storageTexture.format), `${b.label}: ${e.storageTexture.format} is a core storage format`)
  }

  const frame = draw()
  assertWritesWhatGiReads(frame)
  assert.equal(m.halfGbufBy, 'surface')
  assert.equal(frame.flags, 3, 'both jobs asked for')
  assert.ok(!stub.textures.some((t) => t.label === 'march-half-depth'), 'no depth32float half depth either')

  // The value the classifier no longer stores is cleared before the trace overwrites the picked tiles.
  const clear = stub.renderPasses.find((p) => p.label === 'march-refl-raw-clear')
  assert.deepEqual(clear.colorAttachments.map((a) => [a.loadOp, a.storeOp, a.clearValue]), [['clear', 'store', [0, 0, 0, -1]]])
  const trace = stub.computePasses.find((p) => p.label === 'march-refl-trace'), denoise = stub.computePasses.find((p) => p.label === 'march-refl-denoise')
  assert.equal(clear.colorAttachments[0].view, bound(trace, 6))
  assert.equal(clear.colorAttachments[0].view, bound(denoise, 9))
  assert.ok(clear.colorAttachments[0].view.texture.usage & GPUTextureUsage.RENDER_ATTACHMENT)
  assert.ok(frame.order.indexOf('render:march-refl-raw-clear') < frame.order.indexOf('compute:march-refl-trace'))

  const textures = stub.textures.length, groups = stub.bindGroups.length
  draw()
  assert.equal(stub.textures.length, textures, 'a steady frame makes no texture')
  assert.equal(stub.bindGroups.length, groups, 'nor a bind group')
  assert.ok(!stub.renderPipelines.some((p) => p.label === 'march-half-gbuf'), 'still never compiled')

  const owned = stub.textures.filter((t) => /^march-half-(?:depth-float|vel|mat-albedo)$/.test(t.label))
  assert.equal(owned.length, 3)
  m.destroy()
  for (const t of owned) assert.equal(t.destroyCount, 1, `${t.label} destroyed once`)
})

test('cs_surface writes all four targets with reflections off, and appends to no worklist', async () => {
  // Left out for a frame: the pass is there, only its reflection job is not asked for.
  const { stub, m, draw } = await litMarcher()
  draw()
  m.ablate = new Set(['refl'])
  const off = draw()
  assertWritesWhatGiReads(off)
  assert.equal(off.flags, 1, 'the half G-buffer alone')
  assert.ok(!off.order.some((p) => /refl-(?:trace|denoise|raw-clear)/.test(p)))
  m.ablate = null
  assert.equal(draw().flags, 3)
  m.destroy()

  // Never on: only the one pipeline of the reflection module is compiled, and no reflection texture or list is made.
  const plain = await litMarcher({ splitRefl: false })
  assert.deepEqual(plain.booted.compute.filter((l) => /^march-(?:refl|env)/.test(l)), ['march-refl-classify'])
  const frame = plain.draw()
  assertWritesWhatGiReads(frame)
  assert.equal(frame.flags, 1)
  assert.equal(bound(frame.surface, 5).buffer.label, 'march-refl-no-list')
  assert.deepEqual(plain.stub.textures.filter((t) => /^march-refl-(?:hist|meta|half)/.test(t.label)).map((t) => t.label), [])

  // A reshade keeps it, though split reflections are off.
  await plain.m.reshade((w) => w)
  plain.draw() // asks for the GI shade variant, which a reshade drops
  await plain.m.whenWarm()
  assertWritesWhatGiReads(plain.draw())
  plain.m.destroy()
})

test('cs_surface writes all four targets for ReSTIR alone, with GI and reflections off', async () => {
  const { stub, m, draw, booted } = await litMarcher({ restirOnly: true, gi: false, splitRefl: false })
  assert.ok(!booted.compute.includes('march-refl-classify'), 'nothing reads it at boot')
  draw() // asks for the ReSTIR shade variant
  await m.whenWarm()
  const frame = draw()
  assert.ok(frame.order.includes('custom:march-restir') && !frame.order.includes('custom:march-gi'))
  assertWritesWhatGiReads(frame)
  assert.equal(bound(frame.surface, 19).texture, frame.lit.albedo.texture, 'material and albedo are its two layers')
  assert.equal(frame.flags, 1)
  assert.ok(!stub.renderPipelines.some((p) => p.label === 'march-half-gbuf'))
  m.destroy()
})

test('a deferred boot compiles cs_surface for GI once, shared with split reflections', async () => {
  const { stub, m, draw, booted } = await litMarcher({ deferNonCritical: true })
  assert.ok(!booted.compute.includes('march-refl-classify') && !booted.render.includes('march-half-gbuf'), 'neither at boot')
  m.warmSecondary()
  await m.whenWarm()
  assertWritesWhatGiReads(draw())
  assert.equal(stub.computePipelines.filter((p) => p.label === 'march-refl-classify').length, 1)
  assert.ok(!stub.renderPipelines.some((p) => p.label === 'march-half-gbuf'))
  m.destroy()
})

test('engine.off and march.csSurfaceHalfGbuf each draw the render pass instead, in the same build', async () => {
  const drawnByRaster = (m, frame) => {
    assert.equal(m.halfGbufBy, 'raster')
    const at = (p) => frame.order.indexOf(p)
    assert.ok(at('render:march-half-gbuf') >= 0 && at('custom:march-gi') > at('render:march-half-gbuf') && at('compute:march-refl-classify') > at('custom:march-gi'),
      `the order before #2646: ${frame.order.join(' -> ')}`)
    assert.equal(frame.flags, 2, 'reflections alone')
    assert.equal(frame.lit.depth.texture.format, 'depth32float')
    assert.equal(bound(frame.surface, 20).texture.label, 'march-refl-half-depth-fallback', 'the live targets are not bound to a pass that leaves them')
  }
  const { stub, m, draw } = await litMarcher()
  draw()

  m.ablate = new Set(['csSurfaceGbuf'])
  const standIn = draw()
  assert.equal(m.halfGbufBy, 'surface', 'said while the render pipeline compiles')
  assertWritesWhatGiReads(standIn)
  await m.whenWarm()
  drawnByRaster(m, draw())
  const pipe = stub.renderPipelines.filter((p) => p.label === 'march-half-gbuf')
  assert.equal(pipe.length, 1)
  assert.equal(pipe[0].desc.fragment.targets[1].format, HALF_VEL_FORMAT)

  // Swapping arms, as a paired run does, makes no new texture.
  m.ablate = new Set()
  assertWritesWhatGiReads(draw())
  const textures = stub.textures.length
  m.csSurfaceHalfGbuf = false
  drawnByRaster(m, draw())
  m.csSurfaceHalfGbuf = true
  assertWritesWhatGiReads(draw())
  assert.equal(stub.textures.length, textures)
  m.destroy()

  const legacy = await litMarcher({ csSurfaceHalfGbuf: false })
  assert.ok(legacy.booted.render.includes('march-half-gbuf'), 'asked for by the address or an option, it is made at boot as before')
  drawnByRaster(legacy.m, legacy.draw())
  legacy.m.destroy()
})

test('an active Phase 6 GI gets the render pass and its depth32float, and leaving it returns to cs_surface', async () => {
  const { stub, m, draw } = await litMarcher()
  draw()
  const inputs = []
  const phase6Gi = { isActive: true, giView: null, activeSpec: { restirLodAware: true }, dispatch(_enc, input) { inputs.push(input); return null } }
  m.setExternalPasses({ phase6Gi })
  draw()
  assert.equal(inputs.length, 0, 'never handed the r32float depth while the render pipeline compiles')
  await m.whenWarm()
  const frame = draw()
  assert.equal(m.halfGbufBy, 'raster')
  assert.ok(frame.order.includes('render:march-half-gbuf'))
  assert.equal(inputs[0].depth.texture.format, 'depth32float')
  m.setExternalPasses({ phase6Gi: null })
  await m.whenWarm()
  assertWritesWhatGiReads(draw())
  assert.equal(m.halfGbufBy, 'surface')
  assert.equal(stub.renderPipelines.filter((p) => p.label === 'march-half-gbuf').length, 1)
  m.destroy()
})
