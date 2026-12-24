// CPU verification of direct sun-visibility gating in screen-space contact shadows (#2648, #2612).
//
// Proves without a GPU that `createContactShadowPass` + `CONTACT_SHADOW_WGSL` in `engine/page/gtao.ts`:
//   1. Binds `Globals` (@binding 3) and `sunMap` (@binding 4) with clean dummy fallbacks when omitted,
//      zero steady-state bind-group churn, and full resource cleanup on `destroy()`.
//   2. Uses runtime `textureDimensions(sunMap)` (never baked module-load `SUN_SIDE`) and early-outs
//      before the 6-step screen-space raymarch when a pixel receives no direct sunlight.
//   3. Evaluates the exact WGSL `csSunVisibility` + view-to-anchor reconstruction math across:
//      - indoor walk-in grocer wall-to-ceiling corners under a multi-story roof (`sunVis === 0` -> `factor === 1`)
//      - indoor corners under a thin 1-cell (10 cm) roof slab (`sunVis === 0` -> `factor === 1`)
//      - outdoor streets inside a building's cast shadow (`sunVis === 0` -> `factor === 1`)
//      - sunlit outdoor road under car tires / character shoes / curbs (`sunVis === 1` -> crisp darkening)
//      - direct sunbeam entering an indoor floor through a glass storefront window (`sunVis === 1`)
//      - shadow penumbra edges (smooth bilinear transition in `(0, 1)`)
//      - multi-level cascade fallback (`L0` undrawn or past `512`-map `aroundLimit` -> `L1`)
//      - both `512` and `1024` runtime `sunMap` sizes, plus disabled/unbound sun-map fallback (`1.0`).
//
//   node engine/test/contact-shadow-sun.mjs
import assert from 'node:assert/strict'
import { CONTACT_SHADOW_WGSL, createContactShadowPass } from '../page/gtao.ts'
import { GLOBALS_BYTES, MAX_LEVELS } from '../page/march/config.ts'

let failed = 0
const check = (ok, what) => {
  if (!ok) failed++
  console.log(`  ${ok ? 'ok' : 'FAIL'}  ${what}`)
}

// ── 1. Mock WebGPU device contract test for createContactShadowPass ──
Object.assign(globalThis, {
  GPUShaderStage: { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 },
  GPUBufferUsage: { UNIFORM: 1, VERTEX: 2, COPY_DST: 4, STORAGE: 8 },
  GPUTextureUsage: { TEXTURE_BINDING: 1, COPY_DST: 2, RENDER_ATTACHMENT: 4 },
})

const createdBgls = []
const createdBgs = []
const destroyedResources = []
let compiledWgsl = ''

const mockDevice = {
  createBindGroupLayout(desc) {
    createdBgls.push(desc)
    return { label: desc.label, entries: desc.entries }
  },
  createPipelineLayout(desc) {
    return { label: desc.label }
  },
  createBuffer(desc) {
    const buf = { label: desc.label, size: desc.size, usage: desc.usage, destroyed: false, destroy() { this.destroyed = true; destroyedResources.push(desc.label) } }
    return buf
  },
  createTexture(desc) {
    const tex = {
      label: desc.label,
      size: desc.size,
      format: desc.format,
      destroyed: false,
      createView(viewDesc = {}) { return { tex, viewDesc } },
      destroy() { this.destroyed = true; destroyedResources.push(desc.label) },
    }
    return tex
  },
  createBindGroup(desc) {
    createdBgs.push(desc)
    return { label: desc.label, entries: desc.entries }
  },
  createShaderModule(desc) {
    compiledWgsl = desc.code
    return { getCompilationInfo: async () => ({ messages: [] }) }
  },
  createRenderPipelineAsync: async (desc) => ({ label: desc.label }),
  queue: {
    writeBuffer() {},
    writeTexture() {},
  },
}

const pass = createContactShadowPass(mockDevice, 'rgba16float')
await pass.warm()

check(pass.ready === true, 'contact shadow pass warms cleanly')
check(createdBgls.length === 1 && createdBgls[0].entries.length === 5, 'bind group layout declares 5 bindings (ContactU, depth, vis1, Globals, sunMap)')
const bglEntries = createdBgls[0].entries
check(
  bglEntries[3]?.binding === 3 && bglEntries[3]?.buffer?.type === 'uniform' && bglEntries[3]?.buffer?.minBindingSize === GLOBALS_BYTES,
  `binding 3 expects uniform Globals (${GLOBALS_BYTES} bytes)`,
)
check(
  bglEntries[4]?.binding === 4 && bglEntries[4]?.texture?.sampleType === 'unfilterable-float' && bglEntries[4]?.texture?.viewDimension === '2d-array',
  'binding 4 expects unfilterable-float 2d-array sunMap',
)

const depthView = { id: 'scene-depth' }
const globalsBufA = { id: 'march-globals-A' }
const globalsBufB = { id: 'march-globals-B' }
const sunMapViewA = { id: 'march-sun-A' }
const sunMapViewB = { id: 'march-sun-B' }
const baseOpts = {
  depth: depthView,
  renderSize: [1280, 720],
  projParams: { tanHalfFovY: 0.7, aspect: 16 / 9, right: [1, 0, 0], up: [0, 1, 0], forward: [0, 0, -1] },
  sunDir: [0.4, 0.8, 0.4472],
  strength: 1.0,
}

// Standalone prepare without globals/sunMap binds dummy fallbacks cleanly.
check(pass.prepare(baseOpts) === true, 'standalone prepare() without globals/sunMap succeeds')
check(createdBgs.length === 1, 'first prepare creates one bind group')
check(
  createdBgs[0].entries[3].resource.buffer.label === 'contact-shadow-dummy-globals'
    && createdBgs[0].entries[4].resource.tex.label === 'contact-shadow-dummy-sun',
  'omitting globals/sunMap binds dummy fallback resources',
)

// Half-bound (only globals without sunMap) still uses dummy fallbacks together.
check(pass.prepare({ ...baseOpts, globals: globalsBufA, sunMap: null }) === true, 'half-bound globals-only prepare falls back safely')
check(createdBgs.length === 1, 'half-bound call reuses fallback bind group (no extra bind group)')

// Bound march.globals + march.sun.all binds caller resources and caches cleanly.
check(pass.prepare({ ...baseOpts, globals: globalsBufA, sunMap: sunMapViewA }) === true, 'prepare() with globals + sunMap succeeds')
check(createdBgs.length === 2, 'binding march.globals + sunMap creates cached bind group')
check(
  createdBgs[1].entries[3].resource.buffer === globalsBufA && createdBgs[1].entries[4].resource === sunMapViewA,
  'bind group binds exact caller globals buffer and sunMap view',
)
check(pass.prepare({ ...baseOpts, globals: globalsBufA, sunMap: sunMapViewA }) === true, 'steady-state repeat prepare() succeeds')
check(createdBgs.length === 2, 'zero steady-state bind-group churn across frames')

// Swapping sunMap or globals invalidates cache cleanly.
check(pass.prepare({ ...baseOpts, globals: globalsBufA, sunMap: sunMapViewB }) === true, 'prepare() with swapped sunMap succeeds')
check(createdBgs.length === 3, 'swapping sunMap allocates distinct bind group')
check(pass.prepare({ ...baseOpts, globals: globalsBufB, sunMap: sunMapViewB }) === true, 'prepare() with swapped globals succeeds')
check(createdBgs.length === 4, 'swapping globals allocates distinct bind group')

pass.destroy()
check(
  destroyedResources.includes('contact-shadow-u')
    && destroyedResources.includes('contact-shadow-dummy-vis')
    && destroyedResources.includes('contact-shadow-dummy-globals')
    && destroyedResources.includes('contact-shadow-dummy-sun'),
  'destroy() releases ubo, dummyVisTex, dummyGlobals, and dummySunTex',
)

// ── 2. WGSL structural and determinism checks ──
check(compiledWgsl === CONTACT_SHADOW_WGSL, 'compiled shader matches exported CONTACT_SHADOW_WGSL')
check(/@group\(0\)\s+@binding\(3\)\s+var<uniform>\s+g:\s*Globals;/.test(CONTACT_SHADOW_WGSL), 'WGSL binds Globals at @binding(3)')
check(/@group\(0\)\s+@binding\(4\)\s+var\s+sunMap:\s*texture_2d_array<f32>;/.test(CONTACT_SHADOW_WGSL), 'WGSL binds sunMap at @binding(4)')
check(/fn\s+csSunVisibility\(p:\s*vec3f,\s*n:\s*vec3f\)\s*->\s*f32/.test(CONTACT_SHADOW_WGSL), 'WGSL defines csSunVisibility(p, n)')
check(/textureDimensions\(sunMap\)/.test(CONTACT_SHADOW_WGSL), 'WGSL reads sunMap dimensions dynamically at runtime')
check(/textureNumLayers\(sunMap\)/.test(CONTACT_SHADOW_WGSL), 'WGSL clamps level loop by textureNumLayers(sunMap)')
check(/let\s+sunVis\s*=\s*csSunVisibility\(g\.eye\s*\+\s*pOffsetW,\s*nW\);/.test(CONTACT_SHADOW_WGSL), 'fs_contact_shadow evaluates csSunVisibility in anchor-relative world space')
check(/if\s*\(sunVis\s*>\s*0\.001\)/.test(CONTACT_SHADOW_WGSL), 'fs_contact_shadow early-outs before the 6-step raymarch when sunVis <= 0.001')
check(/occ\s*\*\s*strength\s*\*\s*sunVis\s*\*\s*distFade/.test(CONTACT_SHADOW_WGSL), 'fs_contact_shadow scales contact occlusion smoothly by sunVis')
check(!/\b(?:NaN|undefined)\b/.test(CONTACT_SHADOW_WGSL), 'WGSL contains no NaN or undefined tokens')

// ── 3. Exact reference evaluation of csSunVisibility + view-to-world math ──
const dot3 = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
const norm3 = (v) => {
  const l = Math.hypot(v[0], v[1], v[2]) || 1
  return [v[0] / l, v[1] / l, v[2] / l]
}
const cross3 = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]
const fract = (x) => x - Math.floor(x)
const mix = (a, b, t) => a + (b - a) * t
const step = (edge, x) => (x < edge ? 0 : 1)

function sunProudRef(n, finer) {
  return finer < 0.4 && Math.abs(n[1]) < 0.5 && dot3(n, n) > 0.5
    ? (1 - finer) * (Math.abs(n[0]) + Math.abs(n[2])) + 0.05
    : 0
}

/** Exact CPU mirror of WGSL `csSunVisibility(p, n)`. */
function evalCsSunVisibility(p, n, gState, sunMapTex) {
  const sunSide = sunMapTex.side
  if (gState.levels <= 0 || gState.sunMaps === 0 || sunSide < 128) return 1.0
  const wrap = sunSide - 1
  const tilesSide = sunSide >> 6
  const aroundLimit = (((sunSide >> 6) >> 1) - 1) * 64 - 2
  const levels = Math.min(Math.min(gState.levels, MAX_LEVELS), sunMapTex.layers.length)
  const baseScale = Math.max(gState.levelScales[0], 1e-4)
  const pU = dot3(p, gState.sunU)
  const pV = dot3(p, gState.sunV)
  const pS = dot3(p, gState.sun) + gState.sunFar
  const nU = dot3(n, gState.sunU)
  const nV = dot3(n, gState.sunV)
  const nS = dot3(n, gState.sun)
  const eU = dot3(gState.eye, gState.sunU)
  const eV = dot3(gState.eye, gState.sunV)
  for (let L = 0; L < levels; L++) {
    const scale = gState.levelScales[L]
    if (scale <= 0) continue
    const proud = sunProudRef(n, scale / baseScale)
    const off = proud > 0 ? 0.0 : 0.6
    const uvX = pU * scale + off * nU
    const uvY = pV * scale + off * nV
    const eyeX = eU * scale
    const eyeY = eV * scale
    if (Math.abs(uvX - eyeX) > aroundLimit || Math.abs(uvY - eyeY) > aroundLimit) continue
    const sl = gState.sunLevels[L]
    const atX = (Math.floor(uvX + sl.base[0]) + sunSide) & wrap
    const atY = (Math.floor(uvY + sl.base[1]) + sunSide) & wrap
    const tile = (atX >> 6) + tilesSide * (atY >> 6)
    const word = sl.drawn[tile >> 5] >>> 0
    if (((word >>> (tile & 31)) & 1) === 0) continue
    const d = pS + (proud > 0 ? proud / Math.max(nS, 0.05) : 0.6 * nS + 0.35) / scale
    const slopeX = proud > 0 ? nU / (-Math.max(nS, 0.05) * scale) : 0
    const slopeY = proud > 0 ? nV / (-Math.max(nS, 0.05) * scale) : 0
    const betweenX = uvX + sl.base[0] - 0.5
    const betweenY = uvY + sl.base[1] - 0.5
    const lowX = Math.floor(betweenX) + sunSide
    const lowY = Math.floor(betweenY) + sunSide
    const fx = fract(betweenX)
    const fy = fract(betweenY)
    const d00 = d - (slopeX * fx + slopeY * fy)
    const d10 = d00 + slopeX
    const d01 = d00 + slopeY
    const d11 = d10 + slopeY
    const sampleTex = (tx, ty) => sunMapTex.layers[L](tx & wrap, ty & wrap)
    const s00 = step(sampleTex(lowX, lowY), d00)
    const s10 = step(sampleTex(lowX + 1, lowY), d10)
    const s01 = step(sampleTex(lowX, lowY + 1), d01)
    const s11 = step(sampleTex(lowX + 1, lowY + 1), d11)
    return mix(mix(s00, s10, fx), mix(s01, s11, fx), fy)
  }
  return 1.0
}

function makeSunBasis(sunRaw) {
  const s = norm3(sunRaw)
  const across = Math.max(1e-4, Math.hypot(s[2], s[0]))
  const u = [s[2] / across, 0, -s[0] / across]
  const v = cross3(s, u)
  return { s, u, v }
}

const allDrawn = () => new Uint32Array(8).fill(0xffffffff)
const noneDrawn = () => new Uint32Array(8)

function makeSceneGlobals(sunRaw, { sunFar = 412345.5, eye = [12.3, 18.0, 27.6], levels = 2, drawn0 = allDrawn(), drawn1 = allDrawn() } = {}) {
  const { s, u, v } = makeSunBasis(sunRaw)
  return {
    eye,
    sun: s,
    sunU: u,
    sunV: v,
    sunFar,
    levels,
    sunMaps: 1,
    levelScales: [1.0, 0.5],
    sunLevels: [
      { base: [32.0, -18.0], drawn: drawn0 },
      { base: [16.0, -9.0], drawn: drawn1 },
    ],
  }
}

// Reconstruct anchor-relative world position from view-space pC, matching fs_contact_shadow.
function viewToAnchor(gEye, right, up, forward, pC) {
  return [
    gEye[0] + right[0] * pC[0] + up[0] * pC[1] - forward[0] * pC[2],
    gEye[1] + right[1] * pC[0] + up[1] * pC[1] - forward[1] * pC[2],
    gEye[2] + right[2] * pC[0] + up[2] * pC[1] - forward[2] * pC[2],
  ]
}

const sunMidday = [0.42, 0.78, 0.463]
const gBase = makeSceneGlobals(sunMidday)
const camRight = [1, 0, 0], camUp = [0, 1, 0], camFwd = [0, 0, -1]
// Wall pixel 30 cells ahead, 12 cells up in view space (e.g. Clay & Powell grocer wall-to-ceiling corner).
const pCorner = viewToAnchor(gBase.eye, camRight, camUp, camFwd, [0, 12, -30])
const wallNormal = [0, 0, 1] // facing toward camera AND toward sun (dot(n, s) = 0.463 > 0.08)
const pCornerS = dot3(pCorner, gBase.sun) + gBase.sunFar

// Case A: Walk-in grocer interior wall-to-ceiling corner under multi-story roof (roof +60 cells along +sun).
const visGrocerCorner = evalCsSunVisibility(pCorner, wallNormal, gBase, {
  side: 1024,
  layers: [() => pCornerS + 60, () => pCornerS + 60],
})
check(visGrocerCorner === 0.0, 'grocer interior wall-to-ceiling corner under roof gets sunVis === 0 (no dark band)')

// Case B: Indoor wall-to-ceiling corner under a thin 1-cell (10 cm) roof slab directly overhead.
// 1.2 cells vertical / sun.y (0.78) = 1.54 cells along sun ray > bias (0.6 * 0.463 + 0.35 = 0.628).
const visThinRoof = evalCsSunVisibility(pCorner, wallNormal, gBase, {
  side: 1024,
  layers: [() => pCornerS + 1.54, () => pCornerS + 1.54],
})
check(visThinRoof === 0.0, 'indoor corner even beneath a 1-cell-thick roof slab gets sunVis === 0')

// Case C: Outdoor sidewalk / curb sitting inside a building's cast shadow (+120 cells along +sun).
const pSidewalk = viewToAnchor(gBase.eye, camRight, camUp, camFwd, [4, -14, -40])
const upNormal = [0, 1, 0]
const pSidewalkS = dot3(pSidewalk, gBase.sun) + gBase.sunFar
const visBuildingShadow = evalCsSunVisibility(pSidewalk, upNormal, gBase, {
  side: 1024,
  layers: [() => pSidewalkS + 120, () => pSidewalkS + 120],
})
check(visBuildingShadow === 0.0, 'outdoor curb/tire inside cast building shadow gets sunVis === 0')

// Case D: Sunlit outdoor road directly beneath a car tire / character shoe / curb (sunMap records the road itself).
const visSunlitRoad = evalCsSunVisibility(pSidewalk, upNormal, gBase, {
  side: 1024,
  layers: [() => pSidewalkS, () => pSidewalkS],
})
check(visSunlitRoad === 1.0, 'sunlit outdoor road beneath tire/shoe/curb keeps sunVis === 1 (crisp contact shadow)')
const litFactor = mix(1.0, 0.58, 0.9 * 1.0 * visSunlitRoad)
const shadowedFactor = mix(1.0, 0.58, 0.9 * 1.0 * visGrocerCorner)
check(litFactor < 0.65 && shadowedFactor === 1.0, `factor darkens sunlit contact (${litFactor.toFixed(3)}) and leaves indoor corner untouched (${shadowedFactor.toFixed(3)})`)

// Case E: Direct sunbeam streaming through a glass storefront window onto indoor floor (sunMap traces through glass).
const visSunbeam = evalCsSunVisibility(pCorner, upNormal, gBase, {
  side: 1024,
  layers: [() => pCornerS, () => pCornerS],
})
check(visSunbeam === 1.0, 'sunbeam through glass shopfront onto indoor floor keeps sunVis === 1')

// Case F: Shadow penumbra edge (2 of 4 bilinear taps shadowed) smoothly fades in (0, 1).
const pU0 = dot3(pSidewalk, gBase.sunU) + 0.6 * dot3(upNormal, gBase.sunU)
const pV0 = dot3(pSidewalk, gBase.sunV) + 0.6 * dot3(upNormal, gBase.sunV)
const lowEdgeX = (Math.floor(pU0 + gBase.sunLevels[0].base[0] - 0.5) + 1024) & 1023
const visPenumbra = evalCsSunVisibility(pSidewalk, upNormal, gBase, {
  side: 1024,
  layers: [(tx) => (tx === lowEdgeX ? pSidewalkS + 40 : pSidewalkS), () => pSidewalkS],
})
check(visPenumbra > 0.0 && visPenumbra < 1.0, `shadow penumbra edge fades smoothly (sunVis = ${visPenumbra.toFixed(3)})`)

// Case G: Multi-level fallback when L0 is undrawn (or past 512-map aroundLimit = 190 cells at 25 m).
const gL0Missing = makeSceneGlobals(sunMidday, { drawn0: noneDrawn(), drawn1: allDrawn() })
const visFallbackUndrawn = evalCsSunVisibility(pCorner, wallNormal, gL0Missing, {
  side: 1024,
  layers: [() => -1e30, () => pCornerS + 50],
})
check(visFallbackUndrawn === 0.0, 'undrawn L0 tile falls back to L1 shadow map cleanly')

const pFar35m = viewToAnchor(gBase.eye, camRight, camUp, camFwd, [0, 0, -350])
const pFar35mS = dot3(pFar35m, gBase.sun) + gBase.sunFar
// At 35 m along -Z, |uv - eye| ≈ 235 cells: past 512-map L0 limit (190) -> L1 (0.0), inside 1024-map L0 limit (446) -> L0 (1.0).
const vis512Fallback = evalCsSunVisibility(pFar35m, upNormal, gBase, {
  side: 512,
  layers: [() => pFar35mS, () => pFar35mS + 80],
})
const vis1024StaysL0 = evalCsSunVisibility(pFar35m, upNormal, gBase, {
  side: 1024,
  layers: [() => pFar35mS, () => pFar35mS + 80],
})
check(vis512Fallback === 0.0 && vis1024StaysL0 === 1.0, 'runtime textureDimensions switches L0->L1 cleanly between 512 (190-cell limit) and 1024 (446-cell limit)')

// Case H: Unbound / disabled sunMap defaults safely to 1.0.
const visDisabled = evalCsSunVisibility(pCorner, wallNormal, { ...gBase, sunMaps: 0 }, {
  side: 1024,
  layers: [() => pCornerS + 60],
})
const visDummyTex = evalCsSunVisibility(pCorner, wallNormal, gBase, {
  side: 1,
  layers: [() => pCornerS + 60],
})
check(visDisabled === 1.0 && visDummyTex === 1.0, 'disabled sunMaps or 1x1 dummy texture safely returns sunVis === 1')

assert.equal(failed, 0, `contact-shadow-sun: ${failed} check(s) failed`)
console.log('contact-shadow-sun: passed')
