// Regression checks for traversal stutter root causes:
// 1. CPU-backed 2D OffscreenCanvas (`willReadFrequently: true`) + GPU mipmaps in screens.ts (no cross-API Skia flush).
// 2. Shared per-frame storefront sign paint budget across sync() + prepare() and people label cache-miss cap.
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

const engineDir = fileURLToPath(new URL('..', import.meta.url))
const read = (rel) => readFileSync(join(engineDir, rel), 'utf8')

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
  assert.match(screensSrc, /paper\.getContext\('2d',\s*\{\s*willReadFrequently:\s*true\s*\}\)/)
  assert.doesNotMatch(screensSrc, /\bmipCanvases\b/, 'CPU mipCanvases loop should stay removed')
  assert.match(screensSrc, /screens-mip/, 'screens.ts should generate mip levels on the GPU')
  assert.match(screensSrc, /\bmipsDirty\b/, 'screens.ts should generate mips lazily inside draw()')

  for (const [rel, pattern] of [
    ['page/storefront-signs.ts', /paper\.getContext\('2d',\s*\{\s*willReadFrequently:\s*true\s*\}\)/],
    ['page/people.ts', /paper\.getContext\('2d',\s*\{\s*willReadFrequently:\s*true\s*\}\)/],
    ['page/pieces.ts', /canvas\.getContext\('2d',\s*\{\s*willReadFrequently:\s*true\s*\}\)/],
    ['page/neon.ts', /c\.getContext\('2d',\s*\{\s*willReadFrequently:\s*true\s*\}\)/],
    ['page/logos.ts', /small\.getContext\('2d',\s*\{\s*willReadFrequently:\s*true\s*\}\)/],
  ]) {
    assert.match(read(rel), pattern, `${rel} must use willReadFrequently: true`)
  }
})

test('createStorefrontSigns shares a single per-frame paint budget across sync() and prepare()', async () => {
  const { createStorefrontSigns } = await import('../page/storefront-signs.ts')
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
  try {
    const signs = await createStorefrontSigns(mockDevice, 'rgba16float')
    assert.equal(ctxOptions.length, 1)
    assert.equal(ctxOptions[0].opts?.willReadFrequently, true, 'storefront-signs atlas canvas must request CPU backing')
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
    assert.ok(copyCalls <= 4, `expected sync()+prepare() in one frame to upload <= 4 signs, got ${copyCalls}`)
    assert.equal(copyCalls, 4)

    signs.prepare(target, view, [0, 1, 0], 1, 0)
    assert.equal(copyCalls, 8, 'second frame should drain next 4 pending signs')

    signs.prepare(target, view, [0, 1, 0], 1, 0)
    assert.equal(copyCalls, 12, 'third frame should finish all 12 signs')

    signs.prepare(target, view, [0, 1, 0], 1, 0)
    assert.equal(copyCalls, 12, 'steady state should upload 0 signs')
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
  const { boardInFrustum, shouldResharpen, neonTargetHeight } = await import('../page/boards.ts')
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
  } = await import('../page/hero-mesh.ts')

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
  const heroSrc = read('page/hero-mesh.ts')
  assert.match(heroSrc, /function scheduleHeroSlice/)
  assert.match(heroSrc, /async function prepareAssetPaced/)
  assert.match(heroSrc, /device\.createRenderPipelineAsync\(desc\)/)
  const scopeBlock = heroSrc.match(/device\.pushErrorScope\('out-of-memory'\)[\s\S]*?device\.popErrorScope\(\)/)
  assert.ok(scopeBlock, 'pushErrorScope block present')
  const scopeCodeOnly = scopeBlock[0].replace(/\/\/[^\n]*/g, '')
  assert.doesNotMatch(scopeCodeOnly, /\bawait\b/, 'must not await between pushErrorScope and popErrorScope')
  assert.match(read('page/main.ts'), /createHeroRenderer\(device,\s*fetch,\s*gpu\.sceneFormat\)/)
})

test('street.ts keeps prior cableBases across light updates and prunes minGap identically', async () => {
  const { coordinateCablePhases } = await import('../page/street.ts')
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

  const streetSrc = read('page/street.ts')
  const freshBlock = streetSrc.match(/const freshLights = [\s\S]*?\n  \}/)
  assert.ok(freshBlock, 'freshLights helper present')
  assert.doesNotMatch(freshBlock[0], /cableBases\.clear\(\)/, 'freshLights should retain prior cableBases while warming incrementally')
  assert.match(streetSrc, /\bcableDirty\b/)
  assert.match(streetSrc, /\bcableWarmIdx\b/)
})

test('HUD DOM queries, people sign writes, and Voxelmorphism kit retint stay throttled/scoped', () => {
  assert.match(read('page/people.ts'), /MAX_SIGN_WRITES_PER_FRAME/)
  const hudSrc = read('page/play-hud.ts')
  assert.match(hudSrc, /lastKitScan/, 'play-hud.ts must throttle o.ui.kit adoption scan')
  assert.match(hudSrc, /const anyCue = cueChute \|\| cueFly \|\| cueLand/)
  assert.match(read('page/drive-touch.ts'), /lastDomPoll/, 'drive-touch.ts must throttle DOM polling in read()')
  const stageSrc = read('kit/src/core/stage.js')
  assert.match(stageSrc, /needsRetint/, 'kit stage.js must defer retint for hidden live widgets')
  assert.match(stageSrc, /c\.contains\(l\.el\)/, 'kit stage.js must scope class mutations to affected subtrees')
})

test('warm release Wasm bay_load stays under 22 ms on dense SF L0 tile when staged', async (t) => {
  const wasmPath = join(engineDir, 'page/core.wasm')
  const tilePath = join(
    homedir(),
    '.village/engine/bay/450-city-paint/sf/releases/02c622eb00f288111b929b1b2b7e1e211fefdd5e8f354d233bafda7f09eaca74/tiles/0/210_267.bay',
  )
  if (!existsSync(wasmPath) || !existsSync(tilePath)) {
    t.skip('requires built engine/page/core.wasm and staged SF release 02c622eb')
    return
  }
  const { instance } = await WebAssembly.instantiate(readFileSync(wasmPath), {})
  const core = instance.exports
  const tile = readFileSync(tilePath)
  const loadOnce = () => {
    core.bay_begin()
    const at = core.bay_room(tile.length)
    new Uint8Array(core.memory.buffer, at, tile.length).set(tile)
    const t0 = performance.now()
    const rc = core.bay_load()
    const dt = performance.now() - t0
    assert.ok(rc >= 0, `bay_load failed (${rc})`)
    return dt
  }
  loadOnce() // cold warmup
  const samples = []
  for (let i = 0; i < 5; i++) samples.push(loadOnce())
  samples.sort((a, b) => a - b)
  const median = samples[2]
  // With #868 roof-integrity passes (B2 closing, B3a/B3b, all-edge C, D), unoptimized 210_267.bay takes ~40-46 ms;
  // padded median9/b2_pad + sparse perimeter rings + thread-local scratch bring it to ~15 ms.
  assert.ok(median < 22.0, `expected warm bay_load median < 22.0 ms on 210_267.bay, got ${median.toFixed(2)} ms`)
})
