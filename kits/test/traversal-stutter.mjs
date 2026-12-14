// Regression checks for traversal stutter root causes:
// 1. CPU-backed 2D OffscreenCanvas (`willReadFrequently: true`) + GPU mipmaps in screens.ts (no cross-API Skia flush).
// 2. Shared per-frame budget of storefront signs asked of the sign worker across sync() + prepare(), and people label cache-miss cap.
// 3. Board frustum culling, moving-camera sharpening debounce, and neon PoT height hysteresis (boards.ts).
// 4. Hero-mesh vertexOcclusion, markBaselineSupported, and surfaceMaskLevels byte-exact parity + slice pacing + async pipeline prewarm.
// 5. Cable-car phase coordination early-out exactness + retained cableBases warmup (street.ts).
// 6. Per-frame HUD DOM query throttling (play-hud.ts, drive-touch.ts) and subtree-scoped kit retint (kit/src/core/stage.js).
// 7. Warm release Wasm bay_load timing bound on real SF L0 tile when staged release is present.
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { fileURLToPath } from 'node:url'
import { readSource } from '../../engine/test/lib/page-source.mjs'

const engineDir = fileURLToPath(new URL('../../engine', import.meta.url))
const read = (rel) => readSource(join(engineDir, rel), 'utf8')

const toHalf = (value) => {
  const f32 = new Float32Array(1)
  const u32 = new Uint32Array(f32.buffer)
  f32[0] = value
  const x = u32[0]
  const sign = (x >>> 16) & 0x8000
  let exp = ((x >>> 23) & 0xff) - 127 + 15
  let mant = x & 0x7fffff
  if (exp <= 0) return sign
  if (exp >= 31) return sign | 0x7c00
  return sign | (exp << 10) | (mant >>> 13)
}

const fromHalf = (h) => {
  const s = h & 0x8000 ? -1 : 1
  const e = (h >> 10) & 31
  const m = h & 1023
  if (e === 0) return s * m * 2 ** -24
  if (e === 31) return m ? NaN : s * Infinity
  return s * (1 + m / 1024) * 2 ** (e - 15)
}

const encodeOct = (nx, ny, nz) => {
  const l = Math.hypot(nx, ny, nz) || 1
  let x = nx / l, y = ny / l, z = nz / l
  const s = Math.abs(x) + Math.abs(y) + Math.abs(z)
  x /= s; y /= s; z /= s
  if (z < 0) {
    const ox = x, oy = y
    x = (1 - Math.abs(oy)) * Math.sign(ox || 1)
    y = (1 - Math.abs(ox)) * Math.sign(oy || 1)
  }
  return [Math.max(-32767, Math.min(32767, Math.round(x * 32767))), Math.max(-32767, Math.min(32767, Math.round(y * 32767)))]
}

const decodeOct = (ix, iy) => {
  let x = ix / 32767, y = iy / 32767
  const z = 1 - Math.abs(x) - Math.abs(y)
  if (z < 0) [x, y] = [(1 - Math.abs(y)) * Math.sign(x || 1), (1 - Math.abs(x)) * Math.sign(y || 1)]
  const l = Math.hypot(x, y, z)
  return [x / l, y / l, z / l]
}

test('offscreen 2D canvases feeding WebGPU uploads use willReadFrequently and screens.ts builds mips on GPU', () => {
  const screensSrc = read('page/screens.ts')
  // (Kept on the GPU only while a video plays: canvas-readback.mjs holds every `lay` call to that.)
  assert.match(screensSrc, /paper\.getContext\('2d',\s*\{\s*willReadFrequently:\s*!onGpu\s*\}\)/)
  assert.doesNotMatch(screensSrc, /\bmipCanvases\b/, 'CPU mipCanvases loop should stay removed')
  assert.match(screensSrc, /screens-mip/, 'screens.ts should generate mip levels on the GPU')
  assert.match(screensSrc, /\bmipsDirty\b/, 'screens.ts should generate mips lazily inside draw()')

  for (const [rel, pattern] of [
    ['page/sign-words.ts', /paper\.getContext\('2d',\s*\{\s*willReadFrequently:\s*true\s*\}\)/],
    ['page/pieces.ts', /canvas\.getContext\('2d',\s*\{\s*willReadFrequently:\s*true\s*\}\)/],
    ['page/neon.ts', /c\.getContext\('2d',\s*\{\s*willReadFrequently:\s*true\s*\}\)/],
    ['page/logos.ts', /small\.getContext\('2d',\s*\{\s*willReadFrequently:\s*true\s*\}\)/],
  ]) {
    assert.match(read(rel), pattern, `${rel} must use willReadFrequently: true`)
  }
})

test('createStorefrontSigns shares a single per-frame budget of signs asked for across sync() and prepare()', async () => {
  const { createStorefrontSigns } = await import('../../engine/page/storefront-signs.ts')
  const prevOffscreen = globalThis.OffscreenCanvas
  const prevShaderStage = globalThis.GPUShaderStage
  const prevTexUsage = globalThis.GPUTextureUsage
  const prevBufUsage = globalThis.GPUBufferUsage
  const ctxOptions = []
  const noopPen = new Proxy({
    fillStyle: '', strokeStyle: '', font: '', textAlign: '', textBaseline: '', lineWidth: 1, globalAlpha: 1,
    measureText: (t) => ({ width: String(t).length * 8 }),
    createLinearGradient: () => ({ addColorStop() {} }),
  }, {
    get(target, prop) { return prop in target ? target[prop] : () => {} },
  })
  globalThis.OffscreenCanvas = class {
    constructor(w, h) { this.width = w; this.height = h }
    getContext(kind, opts) { ctxOptions.push({ kind, opts }); return noopPen }
  }
  globalThis.GPUShaderStage = { VERTEX: 1, FRAGMENT: 2 }
  globalThis.GPUTextureUsage = { TEXTURE_BINDING: 4, COPY_DST: 2, RENDER_ATTACHMENT: 16 }
  globalThis.GPUBufferUsage = { UNIFORM: 64, VERTEX: 32, COPY_DST: 8 }
  let copyCalls = 0
  const mockView = {}
  const mockTexture = () => ({ createView: () => mockView, destroy() {} })
  const mockDevice = {
    createShaderModule: () => ({ getCompilationInfo: async () => ({ messages: [] }) }),
    createBindGroupLayout: () => ({}),
    createPipelineLayout: () => ({}),
    createRenderPipelineAsync: async () => ({}),
    createSampler: () => ({}),
    createTexture: mockTexture,
    createBuffer: () => ({ destroy() {} }),
    createBindGroup: () => ({}),
    createCommandEncoder: () => ({
      beginRenderPass: () => ({ end() {} }),
      finish: () => ({}),
    }),
    queue: {
      submit() {},
      writeBuffer() {},
      copyExternalImageToTexture() { copyCalls++ },
    },
  }
  // The sign worker's stand-in: it counts what it is asked for and never answers (sign-words.mjs runs the real one).
  let asks = 0
  const painter = { paint: () => { asks++; return new Promise(() => {}) } }
  try {
    const signs = await createStorefrontSigns(mockDevice, 'rgba16float', { painter })
    assert.equal(ctxOptions.length, 0, 'storefront-signs paints no canvas on the page\'s thread (sign-words.ts does)')
    const specs = Array.from({ length: 12 }, (_, i) => ({
      id: `s-${i}`,
      title: `Shop ${i}`,
      category: 'cafe',
      kind: 'fascia',
      at: [i * 40, 30, 100],
      hu: [15, 0, 0],
      hv: [0, 3.5, 0],
      normal: [0, 0, -1],
      both: false,
      style: { bg: '#222222', ink: '#ffffff', accent: '#ffcc00', trim: '#888888', font: 'bold', glow: false },
    }))
    const view = { eye: [0, 2, 0], forward: [0, 0, 1], right: [1, 0, 0], up: [0, 1, 0], tanHalf: 0.6 }
    const target = { size: [1280, 720] }

    signs.sync(specs)
    signs.prepare(target, view, [0, 1, 0], 1, 0)
    assert.equal(asks, 4, `expected sync()+prepare() in one frame to ask for 4 signs, got ${asks}`)

    signs.prepare(target, view, [0, 1, 0], 1, 0)
    assert.equal(asks, 8, 'second frame should ask for the next 4 signs')

    signs.prepare(target, view, [0, 1, 0], 1, 0)
    assert.equal(asks, 12, 'third frame should ask for all 12 signs')

    signs.prepare(target, view, [0, 1, 0], 1, 0)
    assert.equal(asks, 12, 'steady state asks for none again')
    assert.equal(copyCalls, 0, 'nothing is uploaded before a picture comes')
    signs.destroy()
  } finally {
    if (prevOffscreen === undefined) delete globalThis.OffscreenCanvas
    else globalThis.OffscreenCanvas = prevOffscreen
    if (prevShaderStage === undefined) delete globalThis.GPUShaderStage
    else globalThis.GPUShaderStage = prevShaderStage
    if (prevTexUsage === undefined) delete globalThis.GPUTextureUsage
    else globalThis.GPUTextureUsage = prevTexUsage
    if (prevBufUsage === undefined) delete globalThis.GPUBufferUsage
    else globalThis.GPUBufferUsage = prevBufUsage
  }
})

test('boards.ts culls off-screen boards, debounces moving logo sharpens, and uses PoT neon hysteresis', async () => {
  const prevLocation = globalThis.location
  if (!prevLocation) globalThis.location = { href: 'http://127.0.0.1/sf/index.html', origin: 'http://127.0.0.1', search: '' }
  try {
  const { boardInFrustum, shouldResharpen, neonTargetHeight } = await import('../../engine/page/boards.ts')
  const view = { eye: [0, 10, 0], forward: [0, 0, 1], right: [1, 0, 0], up: [0, 1, 0], tanHalf: 0.5 }
  const aspect = 16 / 9

  // Visible in front, behind camera, far left/right, far above/below, and edge-straddling.
  assert.equal(boardInFrustum(0, 10, 50, 1, 0, 6, 4, view, aspect), true)
  assert.equal(boardInFrustum(0, 10, -50, 1, 0, 6, 4, view, aspect), false, 'behind-camera board must be culled')
  assert.equal(boardInFrustum(0, 10, -4, 1, 0, 6, 4, view, aspect), false, 'just-behind board must be culled')
  assert.equal(boardInFrustum(120, 10, 50, 1, 0, 6, 4, view, aspect), false, 'far right off-screen board must be culled')
  assert.equal(boardInFrustum(-120, 10, 50, 1, 0, 6, 4, view, aspect), false, 'far left off-screen board must be culled')
  assert.equal(boardInFrustum(0, 90, 50, 1, 0, 6, 4, view, aspect), false, 'far above off-screen board must be culled')
  assert.equal(boardInFrustum(0, 10, 2, 0, 1, 10, 4, view, aspect), true, 'board straddling near plane stays visible')

  // Moving logo boards ignore 1 px churn; stationary boards repaint exact 1 px sizes.
  assert.equal(shouldResharpen(-1, -1, false, 40, 40, false, true), true, 'first paint always runs')
  assert.equal(shouldResharpen(40, 40, false, 41, 40, false, true), false, '1 px moving jitter must not repaint')
  assert.equal(shouldResharpen(40, 40, false, 41, 40, false, false), true, 'stationary camera keeps 1 px hinting')
  assert.equal(shouldResharpen(40, 40, false, 50, 40, false, true), true, '>= 20% size delta repaints while moving')
  assert.equal(shouldResharpen(62, 62, false, 65, 65, false, true, 64), true, 'ART pixel-art boundary repaints while moving')
  assert.equal(shouldResharpen(100, 100, false, 100, 100, true, true), true, 'whole regime flip repaints')
  assert.equal(shouldResharpen(100, 100, true, 100, 100, true, false), false, 'steady whole skips repaint')

  // Neon blade height ladder is power-of-two with hysteresis band [0.42*cur, cur].
  assert.equal(neonTargetHeight(40, 0), 64)
  assert.equal(neonTargetHeight(100, 0), 128)
  assert.equal(neonTargetHeight(200, 0), 256)
  assert.equal(neonTargetHeight(500, 0), 1024)
  assert.equal(neonTargetHeight(250, 256), 256, 'inside hysteresis stays at 256')
  assert.equal(neonTargetHeight(120, 256), 256, 'above 0.42x stays at 256')
  assert.equal(neonTargetHeight(95, 256), 128, 'below 0.42x steps down cleanly to 128')
  assert.equal(neonTargetHeight(260, 256), 512, 'above current steps up to 512')
  } finally {
    if (prevLocation === undefined) delete globalThis.location
    else globalThis.location = prevLocation
  }
})

test('hero-mesh vertexOcclusion, markBaselineSupported, and surfaceMaskLevels match reference byte-for-byte', async () => {
  const {
    vertexOcclusion,
    markBaselineSupported,
    surfaceMaskLevels,
    HERO_BACKING_OFFSETS,
    HERO_GPU_FLAG_BASELINE_SUPPORTED,
  } = await import('../../engine/page/hero-mesh.ts')

  const size = [16, 12, 16]
  const [sx, sy, sz] = size
  const backing = new Uint8Array(sx * sy * sz)
  let seed = 0x12345678
  const rand = () => {
    seed ^= seed << 13
    seed ^= seed >>> 17
    seed ^= seed << 5
    return (seed >>> 0) / 0x100000000
  }
  for (let i = 0; i < backing.length; i++) backing[i] = rand() < 0.22 ? 1 : 0

  const VERTEX_BYTES = 20
  const triCount = 16
  const vCount = triCount * 3
  const verts = new Uint8Array(vCount * VERTEX_BYTES)
  const dv = new DataView(verts.buffer)
  const indices = new Uint8Array(triCount * 6)
  const idv = new DataView(indices.buffer)
  for (let i = 0; i < vCount; i++) {
    const off = i * VERTEX_BYTES
    // Include outer boundary halo positions (-0.5, sx + 0.5) as well as interior cells.
    const px = i < 6 ? (i % 2 === 0 ? -0.4 : sx + 0.2) : rand() * (sx - 1)
    const py = i < 6 ? (i % 3 === 0 ? -0.3 : sy - 0.5) : rand() * (sy - 1)
    const pz = rand() * (sz - 1)
    dv.setUint16(off, toHalf(px), true)
    dv.setUint16(off + 2, toHalf(py), true)
    dv.setUint16(off + 4, toHalf(pz), true)
    dv.setUint16(off + 6, 0x3c00, true)
    const [ox, oy] = encodeOct(rand() * 2 - 1, rand() * 2 - 1, rand() * 2 - 1)
    dv.setInt16(off + 8, ox, true)
    dv.setInt16(off + 10, oy, true)
    verts[off + 16] = i % 6 // varied layers including paint, glass, trim, chrome, lamp
    verts[off + 17] = 0
    idv.setUint16(i * 2, i, true)
  }

  // Reference vertexOcclusion.
  const refOcc = verts.slice()
  const rdv = new DataView(refOcc.buffer)
  const tilt = 38 * Math.PI / 180
  const cosT = Math.cos(tilt), sinT = Math.sin(tilt)
  const rim = Array.from({ length: 6 }, (_, k) => [sinT * Math.cos(k * Math.PI / 3), sinT * Math.sin(k * Math.PI / 3)])
  for (let i = 0; i < refOcc.length; i += VERTEX_BYTES) {
    const p = [fromHalf(rdv.getUint16(i, true)), fromHalf(rdv.getUint16(i + 2, true)), fromHalf(rdv.getUint16(i + 4, true))]
    const n = decodeOct(rdv.getInt16(i + 8, true), rdv.getInt16(i + 10, true))
    const up = Math.abs(n[1]) < 0.9 ? [0, 1, 0] : [1, 0, 0]
    const t0 = [up[1] * n[2] - up[2] * n[1], up[2] * n[0] - up[0] * n[2], up[0] * n[1] - up[1] * n[0]]
    const tl = Math.hypot(t0[0], t0[1], t0[2])
    const t = [t0[0] / tl, t0[1] / tl, t0[2] / tl]
    const b = [n[1] * t[2] - n[2] * t[1], n[2] * t[0] - n[0] * t[2], n[0] * t[1] - n[1] * t[0]]
    const orig = [p[0] + n[0] * 1.5, p[1] + n[1] * 1.5, p[2] + n[2] * 1.5]
    const rays = [n, ...rim.map(([rx, ry]) => [n[0] * cosT + t[0] * rx + b[0] * ry, n[1] * cosT + t[1] * rx + b[1] * ry, n[2] * cosT + t[2] * rx + b[2] * ry])]
    let blocked = 0
    for (const dir of rays) {
      for (const rad of [2, 4, 7]) {
        const x = Math.floor(orig[0] + dir[0] * rad)
        const y = Math.floor(orig[1] + dir[1] * rad)
        const z = Math.floor(orig[2] + dir[2] * rad)
        if (x >= 0 && x < sx && y >= 0 && y < sy && z >= 0 && z < sz && backing[(y * sz + z) * sx + x]) {
          blocked++
          break
        }
      }
    }
    const ao = 1 - 0.35 * blocked / rays.length
    rdv.setUint16(i + 6, 0x3800 + Math.round((ao - 0.5) * 2048), true)
  }
  const gotOcc = vertexOcclusion(verts, backing, size)
  assert.deepEqual(gotOcc, refOcc, 'vertexOcclusion must match reference byte-for-byte')

  // Reference markBaselineSupported (3x3x3 naive scan).
  const hasCell = (px, py, pz) => {
    const ox = Math.floor(px), oy = Math.floor(py), oz = Math.floor(pz)
    for (let dy = -1; dy <= 1; dy++) {
      const y = oy + dy
      if (y < 0 || y >= sy) continue
      for (let dz = -1; dz <= 1; dz++) {
        const z = oz + dz
        if (z < 0 || z >= sz) continue
        for (let dx = -1; dx <= 1; dx++) {
          const x = ox + dx
          if (x >= 0 && x < sx && backing[(y * sz + z) * sx + x]) return true
        }
      }
    }
    return false
  }
  const hasSupport = (px, py, pz, nx, ny, nz, layer) => {
    if (hasCell(px, py, pz)) return true
    // BODY_PAINT=0, TRIM_MATTE=2, CHROME_METAL=3, LAMP=4, CABIN_SHELL=5 (GLASS=1 excluded)
    if (layer === 0 || layer === 2 || layer === 3 || layer === 4 || layer === 5) {
      for (const o of HERO_BACKING_OFFSETS) if (hasCell(px + nx * o, py + ny * o, pz + nz * o)) return true
    }
    return false
  }
  const refSup = verts.slice()
  for (let t = 0; t < triCount; t++) {
    const ia = t * 3, ib = ia + 1, ic = ia + 2
    const pts = [ia, ib, ic].map((vi) => {
      const o = vi * VERTEX_BYTES
      return {
        p: [fromHalf(dv.getUint16(o, true)), fromHalf(dv.getUint16(o + 2, true)), fromHalf(dv.getUint16(o + 4, true))],
        n: decodeOct(dv.getInt16(o + 8, true), dv.getInt16(o + 10, true)),
        layer: verts[o + 16],
      }
    })
    const allVerts = pts.every((q) => hasSupport(q.p[0], q.p[1], q.p[2], q.n[0], q.n[1], q.n[2], q.layer))
    if (!allVerts) continue
    const cx = (pts[0].p[0] + pts[1].p[0] + pts[2].p[0]) / 3
    const cy = (pts[0].p[1] + pts[1].p[1] + pts[2].p[1]) / 3
    const cz = (pts[0].p[2] + pts[1].p[2] + pts[2].p[2]) / 3
    const nx = pts[0].n[0] + pts[1].n[0] + pts[2].n[0]
    const ny = pts[0].n[1] + pts[1].n[1] + pts[2].n[1]
    const nz = pts[0].n[2] + pts[1].n[2] + pts[2].n[2]
    const nl = Math.hypot(nx, ny, nz)
    const cOk = nl > 1e-4 ? hasSupport(cx, cy, cz, nx / nl, ny / nl, nz / nl, pts[0].layer) : hasCell(cx, cy, cz)
    if (cOk) {
      for (const vi of [ia, ib, ic]) refSup[vi * VERTEX_BYTES + 17] |= HERO_GPU_FLAG_BASELINE_SUPPORTED
    }
  }
  const gotSup = markBaselineSupported(verts, indices, backing, size)
  assert.deepEqual(gotSup, refSup, 'markBaselineSupported must match reference byte-for-byte')

  // Reference surfaceMaskLevels.
  const maskSide = 16
  const mask = new Uint8Array(maskSide * maskSide * 4)
  for (let i = 0; i < mask.length; i += 4) {
    mask[i] = Math.floor(rand() * 256)
    mask[i + 1] = Math.floor(rand() * 256)
    mask[i + 2] = Math.floor(rand() * 256)
    mask[i + 3] = rand() < 0.25 ? 0 : 255
  }
  const gotMips = surfaceMaskLevels(mask, maskSide, maskSide)
  let cur = mask, s = maskSide
  for (let lvl = 0; lvl < gotMips.levels.length; lvl++) {
    assert.deepEqual(gotMips.levels[lvl], cur, `surfaceMaskLevels mip ${lvl} must match reference byte-for-byte`)
    if (s > 1) {
      const next = s >> 1
      const out = new Uint8Array(next * next * 4)
      for (let y = 0; y < next; y++) {
        for (let x = 0; x < next; x++) {
          const at = (dx, dy) => ((y * 2 + dy) * s + x * 2 + dx) * 4
          const o = (y * next + x) * 4
          for (let c = 0; c < 4; c++) {
            out[o + c] = (cur[at(0, 0) + c] + cur[at(1, 0) + c] + cur[at(0, 1) + c] + cur[at(1, 1) + c] + 2) >> 2
          }
        }
      }
      cur = out
      s = next
    }
  }

  // Structural checks for paced CPU prep, synchronous error scopes, and async pipeline prewarm.
  const heroSrc = read('page/hero-mesh/occupancy.ts') + read('page/hero-mesh/renderer.ts')
  assert.match(heroSrc, /function scheduleHeroSlice/)
  assert.match(heroSrc, /async function prepareAssetPaced/)
  assert.match(heroSrc, /createRenderPipelineAsync\(device,\s*desc\b/)
  const scopeBlock = heroSrc.match(/device\.pushErrorScope\('out-of-memory'\)[\s\S]*?device\.popErrorScope\(\)/)
  assert.ok(scopeBlock, 'pushErrorScope block present')
  const scopeCodeOnly = scopeBlock[0].replace(/\/\/[^\n]*/g, '')
  assert.doesNotMatch(scopeCodeOnly, /\bawait\b/, 'must not await between pushErrorScope and popErrorScope')
  assert.match(read('../games/voxels-world/places/sf/main/pipelines.ts'), /createHeroRenderer\(device,\s*(?:fetch|fetchStored|fetchCarAsset),\s*gpu\.sceneFormat(?:\s*,|\))/)
})

test('street.ts keeps prior cableBases across light updates and prunes minGap identically', async () => {
  const { coordinateCablePhases } = await import('../open-world/street/index.ts')
  const makeLine = (pts, seed) => {
    const p = new Float64Array(pts.flat())
    const n = pts.length
    const cum = new Float64Array(n)
    for (let i = 1; i < n; i++) {
      cum[i] = cum[i - 1] + Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1])
    }
    return { p, cum, len: cum[n - 1], seed }
  }
  const lines = [
    makeLine([[0, 0], [1200, 0], [2400, 0]], 1),
    makeLine([[0, 0], [1200, 0], [1200, 1200]], 2),
    makeLine([[600, -800], [600, 0], [600, 800]], 3),
  ]
  const timetableAt = (l) => {
    const out = new Float64Array(481)
    for (let i = 0; i < out.length; i++) out[i] = Math.min(l.len, i * 0.25 * 40)
    return out
  }
  const res = coordinateCablePhases(lines, timetableAt, { every: 60, cycle: 120 })
  assert.equal(res.size, 3)
  for (const l of lines) {
    const base = res.get(l)
    assert.ok(typeof base === 'number' && Number.isFinite(base) && base >= 0)
  }

  const streetSrc = read('../kits/open-world/street/traffic-transit.ts')
  const freshBlock = streetSrc.match(/const freshLights = [\s\S]*?\n  \}/)
  assert.ok(freshBlock, 'freshLights helper present')
  assert.doesNotMatch(freshBlock[0], /cableBases\.clear\(\)/, 'freshLights should retain prior cableBases while warming incrementally')
  assert.match(streetSrc, /\bcableDirty\b/)
  assert.match(streetSrc, /\bcableWarmIdx\b/)
})

test('HUD DOM queries, people sign writes, and Voxelmorphism kit retint stay throttled/scoped', () => {
  assert.match(read('page/people.ts'), /MAX_PLATE_ASKS_PER_FRAME/)
  const hudSrc = read('page/play-hud/hud.ts')
  assert.match(hudSrc, /lastKitScan/, 'play-hud.ts must throttle o.ui.kit adoption scan')
  assert.match(hudSrc, /const anyCue = cueChute \|\| cueFly \|\| cueLand/)
  assert.match(read('page/drive-touch.ts'), /lastDomPoll/, 'drive-touch.ts must throttle DOM polling in read()')
  const stageSrc = read('kit/src/core/stage.js')
  assert.match(stageSrc, /needsRetint/, 'kit stage.js must defer retint for hidden live widgets')
  assert.match(stageSrc, /c\.contains\(l\.el\)/, 'kit stage.js must scope class mutations to affected subtrees')
})

test('warm release Wasm bay_load stays fast on raw BAY1 and sub-2ms on cooked BAYC with exact parity when staged', async (t) => {
  const wasmPath = join(engineDir, 'page/core.wasm')
  const relDir = join(
    homedir(),
    '.village/engine/bay/450-city-paint/sf/releases/02c622eb00f288111b929b1b2b7e1e211fefdd5e8f354d233bafda7f09eaca74/tiles',
  )
  const l0Path = join(relDir, '0/210_267.bay')
  const l1Path = join(relDir, '1/50_67.bay')
  const l2Path = join(relDir, '2/12_16.bay')
  if (!existsSync(wasmPath) || !existsSync(l0Path)) {
    t.skip('requires built engine/page/core.wasm and staged SF release 02c622eb')
    return
  }
  const wasmBytes = readFileSync(wasmPath)
  const { instance } = await WebAssembly.instantiate(wasmBytes, {})
  const core = instance.exports
  assert.equal(typeof core.bay_cook, 'function', 'core.wasm must export bay_cook')
  assert.equal(typeof core.bay_cooked, 'function', 'core.wasm must export bay_cooked')

  const loadTimed = (bytes, gx0, gz0, gstep) => {
    core.bay_begin()
    const at = core.bay_room(bytes.length)
    new Uint8Array(core.memory.buffer, at, bytes.length).set(bytes)
    const t0 = performance.now()
    const rc = core.bay_load()
    const dt = performance.now() - t0
    assert.ok(rc >= 0, `bay_load failed (${rc})`)
    core.bay_drop(gx0, gz0, gstep)
    return dt
  }
  const medianOf = (fn) => {
    fn() // cold warmup
    const samples = []
    for (let i = 0; i < 5; i++) samples.push(fn())
    samples.sort((a, b) => a - b)
    return samples[2]
  }
  const cookBytes = (raw) => {
    const at = core.bay_room(raw.length)
    new Uint8Array(core.memory.buffer, at, raw.length).set(raw)
    const n = core.bay_cook(0)
    assert.ok(n > 128, `bay_cook failed (${n})`)
    const cooked = new Uint8Array(core.memory.buffer, core.bay_cooked(), n).slice()
    assert.equal(new DataView(cooked.buffer).getUint32(0, true), 0x43594142, 'cooked bytes must start with BAYC magic')
    return cooked
  }

  const cases = [
    { name: '0/210_267.bay', path: l0Path, rawBudgetMs: 19.0, cookedBudgetMs: 2.0 },
    ...(existsSync(l1Path) ? [{ name: '1/50_67.bay', path: l1Path, rawBudgetMs: 18.0, cookedBudgetMs: 2.0 }] : []),
    ...(existsSync(l2Path) ? [{ name: '2/12_16.bay', path: l2Path, rawBudgetMs: 6.0, cookedBudgetMs: 2.0, maxGrow: 1024 }] : []),
  ]
  const { instance: instRaw } = await WebAssembly.instantiate(wasmBytes, {})
  const { instance: instCook } = await WebAssembly.instantiate(wasmBytes, {})
  const cRaw = instRaw.exports
  const cCook = instCook.exports

  for (const c of cases) {
    const raw = readFileSync(c.path)
    const dv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength)
    const gstep = dv.getInt32(16, true), gw = dv.getInt32(20, true)
    const gx0 = dv.getInt32(24, true), gz0 = dv.getInt32(28, true)

    const rawMed = medianOf(() => loadTimed(raw, gx0, gz0, gstep))
    assert.ok(rawMed < c.rawBudgetMs, `expected raw bay_load median < ${c.rawBudgetMs} ms on ${c.name}, got ${rawMed.toFixed(2)} ms`)

    const cooked = cookBytes(raw)
    if (c.maxGrow !== undefined) {
      assert.ok(cooked.length <= raw.length + c.maxGrow, `expected compact cooked ${c.name} <= ${raw.length + c.maxGrow} B, got ${cooked.length} B`)
    }
    const cookedMed = medianOf(() => loadTimed(cooked, gx0, gz0, gstep))
    assert.ok(cookedMed < c.cookedBudgetMs, `expected cooked BAYC bay_load median < ${c.cookedBudgetMs} ms on ${c.name}, got ${cookedMed.toFixed(2)} ms`)

    // Bit-exact query parity across ground_at, feet_at, world_kind, world_solid, and sector_span.
    cRaw.bay_begin(); cCook.bay_begin()
    {
      const p1 = cRaw.bay_room(raw.length); new Uint8Array(cRaw.memory.buffer, p1, raw.length).set(raw); assert.ok(cRaw.bay_load() > 0)
      const p2 = cCook.bay_room(cooked.length); new Uint8Array(cCook.memory.buffer, p2, cooked.length).set(cooked); assert.ok(cCook.bay_load() > 0)
    }
    const wide = (gw - 1) * gstep
    for (let sz = 0; sz < 8; sz++) {
      for (let sx = 0; sx < 8; sx++) {
        const x = gx0 + Math.floor(((sx + 0.5) * wide) / 8)
        const z = gz0 + Math.floor(((sz + 0.5) * wide) / 8)
        const g1 = cRaw.ground_at(x, z), g2 = cCook.ground_at(x, z)
        const f1 = cRaw.feet_at(x, z), f2 = cCook.feet_at(x, z)
        assert.equal(g2, g1, `${c.name} ground_at mismatch at (${x},${z})`)
        assert.equal(f2, f1, `${c.name} feet_at mismatch at (${x},${z})`)
        assert.equal(cCook.world_kind(x, g2 + 20, z), cRaw.world_kind(x, g1 + 20, z), `${c.name} world_kind mismatch at (${x},${z})`)
        assert.equal(cCook.world_solid(x, f2 - 1, z), cRaw.world_solid(x, f1 - 1, z), `${c.name} world_solid mismatch at (${x},${z})`)
      }
    }
    const lod = gstep <= 10 ? 0 : gstep <= 20 ? 4 : 7
    const sectorW = 64 << lod
    const sxs = Math.floor((gx0 + wide / 2) / sectorW)
    const szs = Math.floor((gz0 + wide / 2) / sectorW)
    const sp1 = new Int32Array(cRaw.memory.buffer, cRaw.sector_span(sxs, szs, lod), 2).slice()
    const sp2 = new Int32Array(cCook.memory.buffer, cCook.sector_span(sxs, szs, lod), 2).slice()
    assert.deepEqual([...sp2], [...sp1], `${c.name} sector_span mismatch`)
    cRaw.bay_drop(gx0, gz0, gstep)
    cCook.bay_drop(gx0, gz0, gstep)
  }
})

test('BAYC pre-cook matches raw BAY1 bit-for-bit, strips wire fixtures identically, and rejects corrupt buffers', async (t) => {
  const wasmPath = join(engineDir, 'page/core.wasm')
  if (!existsSync(wasmPath)) {
    t.skip('requires built engine/page/core.wasm')
    return
  }
  const { stripWireFixtures } = await import('../../engine/page/bay.ts')
  const wasmBytes = readFileSync(wasmPath)
  const { instance: i1 } = await WebAssembly.instantiate(wasmBytes, {})
  const { instance: i2 } = await WebAssembly.instantiate(wasmBytes, {})
  const cRaw = i1.exports, cCook = i2.exports

  // Build synthetic BAY1 tile with ground sinkhole, rooftop spike, building, trunk, pole fixture, and wire fixture.
  const gstep = 10, gw = 16, gx0 = 500000, gz0 = 670000, tstep = 5, tw = 32, tx0 = gx0, tz0 = gz0
  const samples = tw * tw
  const nb = 1, nv = 4, nt = 1, nFix = 2
  const totalBytes = 64 + gw * gw * 2 + samples * 2 + samples + samples + nb * 24 + nv * 12 + nt * 16 + 8 + nFix * 32
  const buf = new ArrayBuffer(totalBytes)
  const dv = new DataView(buf), u8 = new Uint8Array(buf)
  const head = [0x31594142, 0, 0, 0, gstep, gw, gx0, gz0, tstep, tw, tx0, tz0, nb, nv, nt, 0]
  for (let i = 0; i < 16; i++) dv.setInt32(i * 4, head[i], true)
  let off = 64
  for (let i = 0; i < gw * gw; i++, off += 2) dv.setInt16(off, i === 5 * gw + 5 ? 70 : 100, true)
  const topOff = off
  for (let j = 0; j < tw; j++) {
    for (let i = 0; i < tw; i++, off += 2) {
      const inB = i >= 6 && i <= 18 && j >= 6 && j <= 18
      dv.setInt16(off, i === 12 && j === 12 ? 240 : inB ? 180 : -32768, true)
    }
  }
  for (let j = 0; j < tw; j++) {
    for (let i = 0; i < tw; i++, off++) {
      const inB = i >= 6 && i <= 18 && j >= 6 && j <= 18
      u8[off] = inB || i < 4 ? 1 : 0 | 128
    }
  }
  for (let i = 0; i < samples; i++, off++) u8[off] = 7
  const bldgRow = [0, 4, 2 | (20 << 8), 4 | (3 << 8), 32 | (24 << 8) | (1 << 16), 100]
  for (const w of bldgRow) { dv.setInt32(off, w, true); off += 4 }
  const verts = [[tx0 + 30, tz0 + 30, 3], [tx0 + 90, tz0 + 30, 3], [tx0 + 90, tz0 + 90, 1], [tx0 + 30, tz0 + 90, 5]]
  for (const v of verts) for (const w of v) { dv.setInt32(off, w, true); off += 4 }
  for (const w of [tx0 + 120, tz0 + 120, 195, 2 | (20 << 8)]) { dv.setInt32(off, w, true); off += 4 }
  u8.set([0x53, 0x46, 0x53, 0x54], off); off += 4
  dv.setUint32(off, nFix, true); off += 4
  const fixtures = [
    [tx0 + 10, 100, tz0 + 10, tx0 + 10, 180, tz0 + 10, 12, 12 | (5 << 8)],
    [tx0 + 20, 160, tz0 + 20, tx0 + 80, 160, tz0 + 20, 2, 12 | (14 << 8)],
  ]
  for (const f of fixtures) for (const w of f) { dv.setInt32(off, w, true); off += 4 }
  assert.equal(off, totalBytes)
  assert.ok(topOff > 64)

  const strippedRaw = new Uint8Array(stripWireFixtures(buf))
  const rAt = cRaw.bay_room(strippedRaw.length)
  new Uint8Array(cRaw.memory.buffer, rAt, strippedRaw.length).set(strippedRaw)
  cRaw.bay_begin()
  assert.equal(cRaw.bay_load(), 1)

  const cAt = cCook.bay_room(u8.length)
  new Uint8Array(cCook.memory.buffer, cAt, u8.length).set(u8)
  const cookedLen = cCook.bay_cook(1)
  assert.ok(cookedLen > 128, `expected cookedLen > 128, got ${cookedLen}`)
  const cooked = new Uint8Array(cCook.memory.buffer, cCook.bay_cooked(), cookedLen).slice()
  assert.equal(new DataView(cooked.buffer).getUint32(0, true), 0x43594142)

  cCook.bay_begin()
  const lAt = cCook.bay_room(cooked.length)
  new Uint8Array(cCook.memory.buffer, lAt, cooked.length).set(cooked)
  assert.equal(cCook.bay_load(), 1)

  for (let dz = 5; dz < 145; dz += 10) {
    for (let dx = 5; dx < 145; dx += 10) {
      const x = gx0 + dx, z = gz0 + dz
      assert.equal(cCook.ground_at(x, z), cRaw.ground_at(x, z))
      assert.equal(cCook.feet_at(x, z), cRaw.feet_at(x, z))
      assert.equal(cCook.world_kind(x, 160, z), cRaw.world_kind(x, 160, z))
      assert.equal(cCook.world_solid(x, 160, z), cRaw.world_solid(x, 160, z))
    }
  }
  // Truncated BAYC must be rejected cleanly without trapping.
  const bad = cooked.subarray(0, cooked.length - 1)
  const bAt = cCook.bay_room(bad.length)
  new Uint8Array(cCook.memory.buffer, bAt, bad.length).set(bad)
  assert.equal(cCook.bay_load(), -1)
})

test('SunMaps.plan() top-K bitmask buffers match reference full sort including tie breaks', async () => {
  const prevUsage = globalThis.GPUTextureUsage
  globalThis.GPUTextureUsage = { RENDER_ATTACHMENT: 1, STORAGE_BINDING: 2, TEXTURE_BINDING: 4, COPY_SRC: 8, COPY_DST: 16 }
  try {
    const { SunMaps, SUN_TILE } = await import('../../engine/page/sun.ts')
    const mockDevice = {
      createTexture: () => ({ createView: () => ({}), destroy() {} }),
    }
    const mod = (a, n) => ((a % n) + n) % n
    for (const side of [512, 1024]) {
      const levels = 3
      const sunDir = [0.52, 0.62, 0.59]
      const sm = new SunMaps(mockDevice, levels, sunDir, side)
      const tiles = sm.tiles, around = sm.around
      const refHeld = Array.from({ length: levels }, () => new Int32Array(tiles * tiles * 2).fill(0x7fffffff))
      const refDrawn = Array.from({ length: levels }, () => new Uint32Array(8))
      const refWrong = Array.from({ length: levels }, () => new Uint32Array(8))
      const refWhen = Array.from({ length: levels }, () => new Float64Array(tiles * tiles))
      let refClock = 0
      const refPlan = (eye, most, ready) => {
        refClock++
        const cap = most > 0 ? Math.floor(most) : 0
        const want = [], wrong = [], aged = []
        let oldest = null
        let undrawn = 0, spoiled = 0
        const from = ready === true ? 0 : ready === false ? Infinity : ready
        const eyeU = eye[0] * sm.u[0] + eye[1] * sm.u[1] + eye[2] * sm.u[2]
        const eyeV = eye[0] * sm.v[0] + eye[1] * sm.v[1] + eye[2] * sm.v[2]
        for (let level = 0; level < levels; level++) {
          const step = (1 << level) * SUN_TILE
          const cx = Math.floor(eyeU / step), cy = Math.floor(eyeV / step)
          const consider = level >= from && cap > 0
          for (let ty = cy - around; ty <= cy + around; ty++) {
            for (let tx = cx - around; tx <= cx + around; tx++) {
              const slotX = mod(tx, tiles), slotY = mod(ty, tiles), slot = slotX + tiles * slotY
              const w = slot >> 5, bit = 1 << (slot & 31)
              if (refHeld[level][slot * 2] !== tx || refHeld[level][slot * 2 + 1] !== ty) {
                refHeld[level][slot * 2] = tx; refHeld[level][slot * 2 + 1] = ty
                refDrawn[level][w] &= ~bit; refWrong[level][w] &= ~bit
              }
              const isDrawn = (refDrawn[level][w] & bit) !== 0
              const isWrong = isDrawn && (refWrong[level][w] & bit) !== 0
              if (!isDrawn) undrawn++
              else if (isWrong) spoiled++
              if (!consider) continue
              const rank = (tx - cx) ** 2 + (ty - cy) ** 2 + level * 6
              const tile = { level, slotX, slotY, tx, ty }
              if (!isDrawn) want.push({ ...tile, rank })
              else if (isWrong) wrong.push({ ...tile, rank })
              else if (refWhen[level][slot] === 0) aged.push({ ...tile, rank })
              else if (!oldest || refWhen[level][slot] < oldest.rank) oldest = { ...tile, rank: refWhen[level][slot] }
            }
          }
        }
        want.sort((a, b) => a.rank - b.rank)
        wrong.sort((a, b) => a.rank - b.rank)
        aged.sort((a, b) => a.rank - b.rank)
        const list = [...want, ...wrong, ...aged].slice(0, Math.min(cap, want.length + 2))
        if (list.length < cap && oldest && refClock - oldest.rank > 600) list.push(oldest)
        for (const t of list) {
          const slot = t.slotX + tiles * t.slotY
          refDrawn[t.level][slot >> 5] |= 1 << (slot & 31)
          refWrong[t.level][slot >> 5] &= ~(1 << (slot & 31))
          refWhen[t.level][slot] = refClock
        }
        return { list: list.map(({ level, slotX, slotY, tx, ty }) => ({ level, slotX, slotY, tx, ty })), undrawn, spoiled }
      }
      // Exercise negative wrapped coords, partial ready levels, want > cap (including cap > 16 overflow), aged, wrong, and oldest.
      const probes = [
        { eye: [-1234, 42, -5678], most: 8, ready: true },
        { eye: [-1234, 42, -5678], most: 20, ready: 1 },
        { eye: [320, 10, -90], most: 12, ready: 0 },
      ]
      for (const p of probes) {
        const got = sm.plan(p.eye, p.most, p.ready)
        const exp = refPlan(p.eye, p.most, p.ready)
        assert.deepEqual(got, exp.list, `SunMaps.plan(${side}, most=${p.most}) mismatch`)
        assert.equal(sm.undrawn, exp.undrawn)
        assert.equal(sm.spoiled, exp.spoiled)
      }
      // Fill all tiles on level 2, then test spoil (wrong), age (when === 0), and oldest (> 600 ticks).
      const eye = [320, 10, -90]
      for (let step = 0; step < 30; step++) {
        const g = sm.plan(eye, 32, 2)
        const e = refPlan(eye, 32, 2)
        assert.deepEqual(g, e.list, `SunMaps.plan(${side}) fill step ${step} mismatch`)
        if (g.length === 0) break
      }
      sm.age(2)
      refWhen[2].fill(0)
      const gAged = sm.plan(eye, 8, 2)
      const eAged = refPlan(eye, 8, 2)
      assert.deepEqual(gAged, eAged.list, `SunMaps.plan(${side}) aged tie-break mismatch`)
      // Advance clock past 600 ticks and verify oldest refresh selection parity.
      for (let k = 0; k < 605; k++) { sm.plan(eye, 0, 2); refPlan(eye, 0, 2) }
      const gOld = sm.plan(eye, 8, 2)
      const eOld = refPlan(eye, 8, 2)
      assert.deepEqual(gOld, eOld.list, `SunMaps.plan(${side}) oldest selection mismatch`)
    }
  } finally {
    if (prevUsage === undefined) delete globalThis.GPUTextureUsage
    else globalThis.GPUTextureUsage = prevUsage
  }
})

test('residents() reuses single paving_at per block and clearWay() pulls back cleanly from walls', async () => {
  const { residents } = await import('../../engine/page/residents.ts')
  const { clearWay } = await import('../../engine/page/eye.ts')
  let pavingCalls = 0
  let feetCalls = 0
  const land = {
    paving_at() { pavingCalls++; return 3 }, // Homes (no paved square spots, isolates walker counts)
    feet_at() { feetCalls++; return 10 },
    world_kind() { return 0 },
  }
  const into = []
  const count = residents(land, [640, 400], 500, 123.4, 13, into)
  assert.ok(count > 0, 'expected active midday residents')
  // Eye at (640, 400) with reach 500 covers bx=0, bz in [-1, 1] -> 3 blocks, 1 paving_at call per block (not 2).
  assert.equal(pavingCalls, 3, `expected exactly 1 paving_at call per visited block, got ${pavingCalls}`)
  const feetNoBodies = feetCalls
  assert.equal(feetNoBodies, count * 3, `expected 3 kerb-smoothing feet_at calls per walker, got ${feetNoBodies} for ${count}`)
  // With a distant body (here === 0), centerFeet must be reused instead of adding a 4th feet_at call per walker.
  feetCalls = 0
  const countWithBody = residents(land, [640, 400], 500, 123.4, 13, into, [], undefined, [[99999, 10, 99999]])
  assert.equal(countWithBody, count)
  assert.equal(feetCalls, count * 3, `expected reused centerFeet (3 feet_at/walker) when here===0, got ${feetCalls} for ${count}`)
  for (let i = 0; i < count; i++) {
    const r = into[i]
    assert.ok(Number.isFinite(r.at[0]) && Number.isFinite(r.at[1]) && Number.isFinite(r.at[2]))
    assert.ok(Number.isFinite(r.yaw))
  }
  // clearWay(): unobstructed ray returns 1, zero ray returns 1, wall at x=12 pulls back by CLEAR=3 + side clearance 2.
  assert.equal(clearWay(() => false, [0, 10, 0], [0, 0, 0]), 1)
  assert.equal(clearWay(() => false, [0, 10, 0], [20, 0, 0]), 1)
  const hitWall = clearWay((x) => x >= 12, [0, 10, 0], [20, 0, 0])
  assert.ok(hitWall > 0 && hitWall < 0.55, `expected clearWay pullback before x=12 wall, got ${hitWall}`)
  assert.equal(clearWay((x) => x >= 1, [0, 10, 0], [20, 0, 0]), 0)
})

test('World budgeted pendingTakes queues bursts, drains incrementally, and releases buffers on drop', async () => {
  const prevWorker = globalThis.Worker
  const prevUsage = globalThis.GPUBufferUsage
  const prevPerf = globalThis.performance
  const prevSetInterval = globalThis.setInterval
  const workers = []
  const intervals = []
  globalThis.setInterval = (...args) => {
    const id = prevSetInterval(...args)
    id?.unref?.()
    intervals.push(id)
    return id
  }
  class FakeWorker {
    onmessage = null
    onerror = null
    posted = []
    constructor() { workers.push(this) }
    postMessage(msg, transfer) {
      this.posted.push(msg)
      if (Array.isArray(transfer)) for (const x of transfer) x?.close?.()
    }
    terminate() {}
  }
  globalThis.Worker = FakeWorker
  globalThis.GPUBufferUsage = { STORAGE: 1, COPY_DST: 2, COPY_SRC: 4 }
  const { end } = await import('../../engine/page/bay.ts')
  try {
    const { World } = await import('../../engine/page/world.ts')
    const mockDevice = {
      createBuffer: (d) => ({ label: d.label, size: d.size, destroy() {} }),
      queue: { writeBuffer() {} },
    }
    const world = new World(mockDevice, { grid: [4, 4, 4], levels: 1, poolWords: 4096, workers: 1, merge: () => new Int32Array(0) })
    world.takeBudgetMs = 0.0001
    world.update([0, 0, 0])
    const w = workers[0]
    const makeAns = (id) => ({
      id, level: 0, sx: id, sz: 0, y0: 0,
      words: new Uint32Array(16),
      sizes: new Uint32Array([0, 0, 0, 0]),
      ms: 1, refused: 0, lacking: false,
    })
    for (let i = 1; i <= 5; i++) w.onmessage({ data: makeAns(i) })
    assert.equal(world.pendingTakeCount, 5, 'answers must queue instead of running synchronously when takeBudgetMs > 0')
    // Always drains at least 1 answer per call so streaming cannot stall even under tight budget.
    const first = world.drainPendingTakes(0.00001)
    assert.ok(first >= 1 && first <= 5, `expected incremental drain >= 1, got ${first}`)
    // Dropping pending answers empties the queue immediately (called on recore/setPodium/trade).
    const qAns = makeAns(99)
    const buf = qAns.words.buffer
    w.onmessage({ data: qAns })
    assert.ok(world.pendingTakeCount >= 1)
    world.setPodium(true)
    assert.equal(world.pendingTakeCount, 0, 'setPodium() must clear queued pendingTakes')
    // On engines supporting ArrayBuffer.prototype.transfer/releaseBuffer, detached byteLength becomes 0.
    assert.equal(buf.byteLength, 0, 'dropPendingTakes() must release queued ArrayBuffers')
  } finally {
    await new Promise((r) => setTimeout(r, 0))
    for (const w of workers) end(w)
    for (const id of intervals) clearInterval(id)
    globalThis.setInterval = prevSetInterval
    globalThis.Worker = prevWorker
    globalThis.GPUBufferUsage = prevUsage
    globalThis.performance = prevPerf
  }
})

test('readMappedTimestampBuffer() writes directly into reusable into buffer without slicing', async () => {
  const { readMappedTimestampBuffer } = await import('../../engine/probe/gpu.ts')
  const raw = new BigUint64Array([100n, 250n, 500n, 900n])
  let unmapped = 0, done = 0, seen = null
  const mockBuf = {
    mapAsync: async () => {},
    getMappedRange: () => raw.buffer,
    unmap: () => { unmapped++ },
  }
  const into = new BigUint64Array(4)
  await readMappedTimestampBuffer({
    buffer: mockBuf,
    device: {},
    isLost: () => false,
    faults: [],
    into,
    onWords: (w) => { seen = w },
    onDone: () => { done++ },
  })
  assert.equal(seen, into, 'expected callback to receive caller-supplied BigUint64Array')
  assert.deepEqual([...into], [100n, 250n, 500n, 900n])
  assert.equal(unmapped, 1)
  assert.equal(done, 1)
})

test('gameplay stutter & latency guards stay wired across rendering, audio, streaming, HUD, and input', () => {
  // Async pipeline pre-warming for sceneFormat (rg11b10ufloat) and reflection/alpha (rgba16float) variants.
  assert.match(read('page/froxel-fog.ts'), /rg11b10ufloat-renderable/, 'froxel-fog.ts must pre-warm rg11b10ufloat composite pipeline')
  assert.match(read('page/decals.ts'), /rg11b10ufloat-renderable/, 'decals.ts must pre-warm rg11b10ufloat world-decals pipeline')
  assert.match(read('page/pieces.ts'), /rgba16float/, 'pieces.ts must pre-warm rgba16float alpha pipeline')
  assert.match(read('page/wheels.ts'), /rgba16float/, 'wheels.ts must pre-warm rgba16float alpha pipeline')
  const frameLoopSrc = read('../games/voxels-world/places/sf/main/frame-loop.ts')
  const frameBudgetSrc = read('../games/voxels-world/places/sf/main/frame-budget.ts')
  const frameSceneSrc = read('../games/voxels-world/places/sf/main/frame-scene.ts')
  const frameOverlaysSrc = read('../games/voxels-world/places/sf/main/frame-overlays.ts')
  const warmupSrc = read('../games/voxels-world/places/sf/main/pipeline-warmup.ts')
  assert.match(warmupSrc, /blit\.warmLook\(\)/, 'pipeline-warmup.ts must pre-warm glow look pipelines in secondary warmup')
  assert.match(frameLoopSrc, /world\.takeBudgetMs\s*=.*:\s*2(?:\.0)?\b/, 'frame-loop.ts must enable budgeted World column take() after seen.near once the loader dismisses')
  assert.match(frameLoopSrc, /if\s*\(seen\.near > 0\)\s*world\.takeBudgetMs\s*=.*worldTakeBudgetMs\(/, 'frame-loop.ts must apply worldTakeBudgetMs() after seen.near during live play')
  assert.match(frameBudgetSrc, /export function worldTakeBudgetMs[\s\S]*return 2\.0[\s\S]*return 2\.0 \+ 1\.25/, 'frame-budget.ts must keep post-boot column take budget bounded at 2.0..3.25 ms')
  assert.match(frameLoopSrc, /gpuInFlight\s*=\s*clock\.busy/, 'frame-loop.ts must piggyback GPU backpressure on clock.busy instead of per-frame onSubmittedWorkDone')
  assert.match(frameSceneSrc, /giForceFullFrames,\s*2\)/, 'frame-scene.ts must keep post-edit giForceFullFrames <= 2')
  assert.match(frameOverlaysSrc, /600 \* 600/, 'frame-overlays.ts must gate envProbe cameraCut on large probe origin jump (> 60 m)')
  // Post-frame Bay tile take scheduling, off-thread BAYC pre-cooking, and unbuffered raw pointer input.
  const baySrc = read('page/bay.ts')
  assert.match(baySrc, /setTimeout\(.*0\)/, 'bay.ts scheduleMainTake must yield to a post-rAF macrotask')
  assert.match(baySrc, /bay-cook\.ts/, 'bay.ts must pre-cook fetched tiles off the main thread via bay-cook.ts')
  assert.match(read('sf/bundle.mjs'), /'bay-cook':\s*'page\/bay-cook\.ts'/, 'sf/bundle.mjs must bundle bay-cook.ts worker entry')
  assert.match(read('page/input.ts'), /pointerrawupdate/, 'input.ts must listen to pointerrawupdate under pointer lock')
  // Audio dirty tracking & coalescing + throttled vehicleProbe.
  assert.match(read('page/sound/sound.ts'), /workletSent/, 'sound.ts must skip unchanged AudioWorklet SET posts')
  assert.match(read('page/sound/ai.ts'), /scheduleRefreshBeds/, 'sound/ai.ts must coalesce refreshBeds() via microtask')
  assert.match(read('page/sound/world.ts'), /sinceVeh >= 0\.06/, 'sound/world.ts must throttle vehicleProbe refreshes while keeping seal live')
  // Minimap GPU/marker decoupling & layout caching + HUD cache + recorder periodic staggering.
  const mmSrc = read('page/minimap/system.ts')
  assert.match(mmSrc, /readMmLayout/, 'minimap.ts must cache layout/visibility reads')
  assert.match(mmSrc, /gpuUnchanged/, 'minimap.ts must decouple 4x MSAA terrain renders from 2D markers')
  assert.match(read('page/hud.ts'), /noticeClearTop/, 'hud.ts must keep obstacle rect caching for notice layout')
  assert.match(read('page/recorder.ts'), /stagger|ranPeriodic|periodic/, 'recorder.ts must stagger low-frequency periodic checks')
  // People frustum cull must NOT push behind-eye (ahead < -30) pedestrians into shadowPeople.
  assert.match(read('page/people.ts'), /if \(ahead < -30 \|\| offSq > 4000 \* 4000\) continue/)
  // Non-Bay Ground::kind_no_alloc checks warm sectors in O(1) for air cells before allocating Kept::Cells.
  const qSrc = read('core/src/bodies/queries.rs')
  assert.match(qSrc, /Sector::Air => return 0/)
})
