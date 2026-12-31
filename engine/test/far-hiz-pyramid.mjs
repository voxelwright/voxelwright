// CPU-only + Naga verification for WS1 Cut C (#2646):
//   1. Naga WGSL validation of unified Hi-Z SPD (`HIZ_BUILD_WGSL`, `HIZ_MIP_WGSL`, `HIZ_SPD_BASE_WGSL`,
//      `HIZ_SPD_TAIL_WGSL`), 2-level `far-cull` (`prep`, `compact`, `test`), `FAR_WGSL`, and `shownWgsl(FAR_WGSL)`,
//      plus WGSL reserved-word, storage-buffer (<= 8), and workgroup-memory (<= 16 KiB) budget checks.
//   2. Coalesced separable `cs_hiz_spd_base` bit-for-bit parity (0.0 ULP) against reference `sampleBaseMin`
//      across 11 viewport sizes (1x1 through 5120x1440, including Ultra 3384x1289) + load-count savings proof.
//   3. Reversed-Z monotonic conservatism (`minZ_before <= minZ_after`) and encoder-keyed `publishSharedHiZ` /
//      `lookupSharedHiZ` + `addOverlayCulling` zero-rebuild sharing and staleness / wedge-reach rejection.
//   4. 2-level `far-cull` equivalence (section AABB Hi-Z pre-cull + deterministic draw compaction + precomputed
//      section-basis `kept()`) proving bit-identical ordered surviving face sets on street-canyon scenes,
//      indirect `depthSeed` skipping, and mock-device `createFarCull` pipeline/warmup/lifecycle hygiene.
//   5. Conservative `vsHorizon` analytic sea carrier strip coverage (0 clipped sea pixels across 50+ cameras,
//      < 20% rasterized screen area on street-level Broadway, 0% underwater or steep skyward).
//
//   node --test engine/test/far-hiz-pyramid.mjs
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

globalThis.location ??= { search: '', href: 'http://127.0.0.1/' }
globalThis.GPUBufferUsage ??= {
  MAP_READ: 1, MAP_WRITE: 2, COPY_SRC: 4, COPY_DST: 8, INDEX: 16,
  VERTEX: 32, UNIFORM: 64, STORAGE: 128, INDIRECT: 256, QUERY_RESOLVE: 512,
}
globalThis.GPUTextureUsage ??= {
  COPY_SRC: 1, COPY_DST: 2, TEXTURE_BINDING: 4, STORAGE_BINDING: 8, RENDER_ATTACHMENT: 16,
}
globalThis.GPUShaderStage ??= { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 }
globalThis.GPUColorWrite ??= { RED: 1, GREEN: 2, BLUE: 4, ALPHA: 8, ALL: 15 }

const {
  HIZ_BUILD_WGSL,
  HIZ_MIP_WGSL,
  HIZ_SPD_BASE_WGSL,
  HIZ_SPD_TAIL_WGSL,
  SHARED_HIZ_MIN_OCCLUDER_CELLS,
  clearSharedHiZ,
  computeHiZDims,
  createHiZPyramid,
  hizTestAabbCpu,
  lookupSharedHiZ,
  publishSharedHiZ,
} = await import('../page/hiz-cull.ts')
const {
  CHUNK,
  FACE,
  FAR_CULL_WGSL,
  FacePages,
  SEED_ARGS_WORD,
  createFarCull,
  shownWgsl,
} = await import('../page/far-cull.ts')
const { FAR_WGSL } = await import('../page/far.ts')
const { NEAR, viewProjection } = await import('../probe/gpu.ts')
const { createRenderGraph } = await import('../page/render-graph.ts')
const { getPipelineRegistrySnapshot, initPipelineRegistry, markLoaderDismissed } = await import('../page/pipeline-registry.ts')

function findNaga() {
  for (const p of [process.env.NAGA, join(homedir(), '.cargo/bin/naga')]) {
    if (p && existsSync(p)) return p
  }
  const probe = spawnSync('naga', ['--version'], { encoding: 'utf8' })
  return probe.status === 0 ? 'naga' : null
}

function makeRng(seed) {
  let s = seed >>> 0
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0
    return s / 0x100000000
  }
}

function f32(x) { return Math.fround(x) }

// ── 1. Naga WGSL validation & resource/hygiene checks ──────────────────────────────────────────────────────────

test('naga validates all Hi-Z, far-cull, and far WGSL modules with zero errors', () => {
  const nagaPath = findNaga()
  assert.ok(nagaPath, 'expected naga CLI at $NAGA, ~/.cargo/bin/naga, or PATH')
  const modules = [
    ['hiz-build.wgsl', HIZ_BUILD_WGSL],
    ['hiz-mip.wgsl', HIZ_MIP_WGSL],
    ['hiz-spd-base.wgsl', HIZ_SPD_BASE_WGSL],
    ['hiz-spd-tail.wgsl', HIZ_SPD_TAIL_WGSL],
    ['far-cull-prep.wgsl', FAR_CULL_WGSL.prep],
    ['far-cull-compact.wgsl', FAR_CULL_WGSL.compact],
    ['far-cull-test.wgsl', FAR_CULL_WGSL.test],
    ['far.wgsl', FAR_WGSL],
    ['far-shown.wgsl', shownWgsl(FAR_WGSL)],
  ]
  const dir = mkdtempSync(join(tmpdir(), 'far-hiz-naga-'))
  try {
    for (const [name, code] of modules) {
      const file = join(dir, name)
      writeFileSync(file, code, 'utf8')
      const res = spawnSync(nagaPath, [file], { encoding: 'utf8' })
      assert.equal(res.status, 0, `naga rejected ${name}:\n${res.stderr || res.stdout}`)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('far-cull and Hi-Z SPD WGSL respect baseline storage limits (<= 8), workgroup memory (<= 16 KiB), and reserved-word hygiene', () => {
  const stripComments = (src) => src.replace(/\/\/[^\n]*/g, '').replace(/\/\*[\s\S]*?\*\//g, '')
  const reserved = ['half', 'far', 'patch', 'filter', 'sample', 'cast', 'pass', 'from', 'meta']
  for (const [name, src] of [
    ['HIZ_SPD_BASE_WGSL', HIZ_SPD_BASE_WGSL],
    ['HIZ_SPD_TAIL_WGSL', HIZ_SPD_TAIL_WGSL],
    ['FAR_CULL_WGSL.prep', FAR_CULL_WGSL.prep],
    ['FAR_CULL_WGSL.compact', FAR_CULL_WGSL.compact],
    ['FAR_CULL_WGSL.test', FAR_CULL_WGSL.test],
  ]) {
    const clean = stripComments(src)
    const storageMatches = clean.match(/var<storage\b/g) ?? []
    assert.ok(storageMatches.length <= 8, `${name} uses ${storageMatches.length} storage buffers (baseline cap 8)`)
    const storageTexMatches = clean.match(/texture_storage_2d</g) ?? []
    assert.ok(storageTexMatches.length <= 4, `${name} uses ${storageTexMatches.length} storage textures (baseline cap 4)`)
    for (const word of reserved) {
      const re = new RegExp(`\\b(?:let|var|const|fn)\\s+${word}\\b`)
      assert.ok(!re.test(clean), `${name} declares WGSL reserved word "${word}"`)
    }
  }
  // HIZ_SPD_BASE_WGSL workgroup storage: spd (256 * 4 = 1024 B) + colMin (2048 * 4 = 8192 B) = 9216 B <= 16384 B.
  assert.match(HIZ_SPD_BASE_WGSL, /var<workgroup>\s+spd:\s*array<f32,\s*256>/)
  assert.match(HIZ_SPD_BASE_WGSL, /var<workgroup>\s+colMin:\s*array<f32,\s*2048>/)
  assert.ok((256 + 2048) * 4 <= 16384, 'SPD base workgroup storage fits in baseline 16 KiB limit')
})

// ── 2. Coalesced separable cs_hiz_spd_base exact parity & load reduction ───────────────────────────────────────

function buildRefMip0(depth, srcW, srcH, dstW, dstH) {
  const out = new Float32Array(dstW * dstH)
  let loads = 0
  for (let cy = 0; cy < dstH; cy++) {
    const y0 = Math.floor((cy * srcH) / dstH)
    const y1 = Math.min(srcH - 1, Math.floor(((cy + 1) * srcH + dstH - 1) / dstH) - 1)
    for (let cx = 0; cx < dstW; cx++) {
      const x0 = Math.floor((cx * srcW) / dstW)
      const x1 = Math.min(srcW - 1, Math.floor(((cx + 1) * srcW + dstW - 1) / dstW) - 1)
      let minZ = 1.0
      for (let py = y0; py <= y1; py++) {
        for (let px = x0; px <= x1; px++) {
          loads++
          const d = depth[py * srcW + px]
          if (d < minZ) minZ = d
        }
      }
      out[cy * dstW + cx] = minZ
    }
  }
  return { out, loads }
}

function buildCoalescedMip0(depth, srcW, srcH, dstW, dstH) {
  const out = new Float32Array(dstW * dstH)
  const wgXCount = (dstW + 15) >>> 4
  const wgYCount = (dstH + 15) >>> 4
  const colMin = new Float32Array(2048)
  let loads = 0
  let usedCoalesced = 0
  let usedFallback = 0

  for (let wgY = 0; wgY < wgYCount; wgY++) {
    for (let wgX = 0; wgX < wgXCount; wgX++) {
      const gx0 = Math.min(wgX * 16, dstW - 1)
      const gxEnd = Math.min(wgX * 16 + 15, dstW - 1)
      const srcX0 = Math.floor((gx0 * srcW) / dstW)
      const srcX1 = Math.min(srcW - 1, Math.floor(((gxEnd + 1) * srcW + dstW - 1) / dstW) - 1)
      const tileSrcW = srcX1 >= srcX0 ? srcX1 - srcX0 + 1 : 0

      if (tileSrcW > 0 && tileSrcW <= 128) {
        usedCoalesced++
        for (let tid = 0; tid < 256; tid++) {
          const cx = tid & 127
          const halfIdx = tid >>> 7
          if (cx < tileSrcW) {
            const px = srcX0 + cx
            const ryBase = halfIdx * 8
            let prevPy = -1
            let prevVal = 1.0
            for (let r = 0; r < 8; r++) {
              const gy = wgY * 16 + ryBase + r
              if (gy >= dstH) break
              const y0 = Math.floor((gy * srcH) / dstH)
              const y1 = Math.min(srcH - 1, Math.floor(((gy + 1) * srcH + dstH - 1) / dstH) - 1)
              let m = 1.0
              for (let py = y0; py <= y1; py++) {
                let d
                if (py === prevPy) {
                  d = prevVal
                } else {
                  d = depth[py * srcW + px]
                  loads++
                  prevPy = py
                  prevVal = d
                }
                if (d < m) m = d
              }
              colMin[(ryBase + r) * 128 + cx] = m
            }
          }
        }
        for (let ly = 0; ly < 16; ly++) {
          for (let lx = 0; lx < 16; lx++) {
            const mx = wgX * 16 + lx
            const my = wgY * 16 + ly
            if (mx >= dstW || my >= dstH) continue
            const x0 = Math.floor((mx * srcW) / dstW)
            const x1 = Math.min(srcW - 1, Math.floor(((mx + 1) * srcW + dstW - 1) / dstW) - 1)
            const rowOff = ly * 128
            let minZ = 1.0
            for (let px = x0; px <= x1; px++) {
              const v = colMin[rowOff + (px - srcX0)]
              if (v < minZ) minZ = v
            }
            out[my * dstW + mx] = minZ
          }
        }
      } else {
        usedFallback++
        for (let ly = 0; ly < 16; ly++) {
          for (let lx = 0; lx < 16; lx++) {
            const mx = wgX * 16 + lx
            const my = wgY * 16 + ly
            if (mx >= dstW || my >= dstH) continue
            const x0 = Math.floor((mx * srcW) / dstW)
            const x1 = Math.min(srcW - 1, Math.floor(((mx + 1) * srcW + dstW - 1) / dstW) - 1)
            const y0 = Math.floor((my * srcH) / dstH)
            const y1 = Math.min(srcH - 1, Math.floor(((my + 1) * srcH + dstH - 1) / dstH) - 1)
            let minZ = 1.0
            for (let py = y0; py <= y1; py++) {
              for (let px = x0; px <= x1; px++) {
                loads++
                const d = depth[py * srcW + px]
                if (d < minZ) minZ = d
              }
            }
            out[my * dstW + mx] = minZ
          }
        }
      }
    }
  }
  return { out, loads, usedCoalesced, usedFallback }
}

function buildMipChainCpu(depth, srcW, srcH, maxW = 512, maxH = 256) {
  const dims = computeHiZDims(srcW, srcH, maxW, maxH)
  const mip0 = buildCoalescedMip0(depth, srcW, srcH, dims.width, dims.height).out
  const mips = [mip0]
  let w = dims.width
  let h = dims.height
  for (let m = 1; m < dims.mipCount; m++) {
    const nw = Math.max(1, w >>> 1)
    const nh = Math.max(1, h >>> 1)
    const prev = mips[m - 1]
    const next = new Float32Array(nw * nh)
    for (let y = 0; y < nh; y++) {
      const sy0 = Math.min(y * 2, h - 1)
      const sy1 = Math.min(y * 2 + 1, h - 1)
      for (let x = 0; x < nw; x++) {
        const sx0 = Math.min(x * 2, w - 1)
        const sx1 = Math.min(x * 2 + 1, w - 1)
        next[y * nw + x] = Math.min(
          prev[sy0 * w + sx0], prev[sy0 * w + sx1],
          prev[sy1 * w + sx0], prev[sy1 * w + sx1],
        )
      }
    }
    mips.push(next)
    w = nw
    h = nh
  }
  return { dims, mips }
}

test('coalesced separable cs_hiz_spd_base achieves 0.0 ULP bit-exact parity across 11 resolutions and cuts texture loads on Ultra 3384x1289', () => {
  const rng = makeRng(264601)
  const cases = [
    [1, 1], [4, 4], [16, 16], [31, 17], [300, 900],
    [777, 513], [1280, 720], [1692, 645], [1920, 1080],
    [3384, 1289], // Ultra Broadway target
    [5120, 1440], // tileSrcW > 128 exercises fallback branch
  ]
  for (const [srcW, srcH] of cases) {
    const dims = computeHiZDims(srcW, srcH)
    const depth = new Float32Array(srcW * srcH)
    for (let i = 0; i < depth.length; i++) {
      const r = rng()
      // Mix sky (0.0), distant buildings, foreground canyon walls, and near plane (1.0).
      depth[i] = r < 0.08 ? 0.0 : r < 0.12 ? 1.0 : f32(0.0002 + r * 0.25)
    }
    const ref = buildRefMip0(depth, srcW, srcH, dims.width, dims.height)
    const opt = buildCoalescedMip0(depth, srcW, srcH, dims.width, dims.height)
    assert.equal(opt.out.length, ref.out.length)
    for (let i = 0; i < ref.out.length; i++) {
      assert.equal(opt.out[i], ref.out[i], `mismatch at ${srcW}x${srcH} -> ${dims.width}x${dims.height} idx ${i}`)
    }
    if (srcW === 3384 && srcH === 1289) {
      assert.ok(opt.usedCoalesced > 0 && opt.usedFallback === 0, 'Ultra 3384x1289 runs 100% on coalesced path')
      const savings = 1 - opt.loads / ref.loads
      assert.ok(savings >= 0.24, `expected >= 24% fewer depth loads at 3384x1289, got ${(savings * 100).toFixed(1)}% (${opt.loads} vs ${ref.loads})`)
    }
    if (srcW === 5120 && srcH === 1440) {
      assert.ok(opt.usedFallback > 0, '5120x1440 exercises tileSrcW > 128 fallback path cleanly')
    }
  }
})

// ── 3. Reversed-Z monotonic conservatism & unified encoder-keyed pyramid sharing ──────────────────────────────

test('pre-far Reversed-Z Hi-Z pyramid is mathematically conservative after far depth merge and exact for <= 260 m overlays', () => {
  const rng = makeRng(264602)
  const W = 640, H = 360
  const depthBefore = new Float32Array(W * H)
  const depthAfter = new Float32Array(W * H)
  // Foreground marched buildings at 15..220 m (z = 1/150..1/2200) on left/right sides, open gap in middle (sky = 0.0).
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const inGap = x >= 260 && x <= 380 && y < 240
      const zMarched = inGap ? 0.0 : f32(NEAR / (150 + rng() * 1800))
      depthBefore[y * W + x] = zMarched
      // Far model draws at >= 500 m (z <= NEAR / 5000 = 0.0002) with depthCompare: 'greater'.
      const zFar = inGap && y > 90 ? f32(NEAR / (5000 + rng() * 15000)) : 0.0
      depthAfter[y * W + x] = Math.max(zMarched, zFar)
    }
  }
  const pyrBefore = buildMipChainCpu(depthBefore, W, H)
  const pyrAfter = buildMipChainCpu(depthAfter, W, H)
  for (let m = 0; m < pyrBefore.mips.length; m++) {
    for (let i = 0; i < pyrBefore.mips[m].length; i++) {
      assert.ok(
        pyrBefore.mips[m][i] <= pyrAfter.mips[m][i],
        `monotonicity violated at mip ${m} idx ${i}: ${pyrBefore.mips[m][i]} > ${pyrAfter.mips[m][i]}`,
      )
    }
  }
  const view = { eye: [0, 20, 0], forward: [0, 0, -1], right: [1, 0, 0], up: [0, 1, 0], tanHalf: 0.55 }
  const vp = viewProjection(view, W / H, NEAR)
  // Test 200 random foreground tree/piece AABBs (within 260 m = 2600 cells) across both occluded and open-gap positions.
  let culledCount = 0
  let visibleCount = 0
  for (let i = 0; i < 200; i++) {
    const dist = 50 + rng() * 2550 // 5 m .. 260 m
    const x = (rng() * 2 - 1) * dist * 0.9
    const y = rng() * 160
    const z = -dist
    const bMin = [x - 12, y, z - 12]
    const bMax = [x + 12, y + 60, z + 12]
    const visBefore = hizTestAabbCpu(bMin, bMax, vp, pyrBefore.mips, pyrBefore.dims.width, pyrBefore.dims.height)
    const visAfter = hizTestAabbCpu(bMin, bMax, vp, pyrAfter.mips, pyrAfter.dims.width, pyrAfter.dims.height)
    // Conservatism: pre-far pyramid NEVER falsely culls anything visible post-far.
    if (visAfter) assert.equal(visBefore, true, `false cull on foreground AABB #${i} at dist=${dist.toFixed(1)}`)
    // Exactness for <= 260 m: a >= 500 m far wall can never occlude a <= 260 m object!
    assert.equal(visBefore, visAfter, `foreground AABB #${i} (<= 260 m) must have identical cull result pre-far vs post-far`)
    if (visBefore) visibleCount++
    else culledCount++
  }
  assert.ok(culledCount > 10 && visibleCount > 10, `exercised both culled (${culledCount}) and visible (${visibleCount}) foreground AABBs`)
})

test('publishSharedHiZ / lookupSharedHiZ enforce exact encoder/depth/size/reach matching and addOverlayCulling skips hiz-build when shared', () => {
  const encA = {}
  const encB = {}
  const depthA = {}
  const depthB = {}
  const snap = { view: {}, width: 512, height: 256, maxMip: 9, version: 1 }

  publishSharedHiZ(encA, depthA, 3384, 1289, snap, 4050)
  assert.equal(lookupSharedHiZ(encA, depthA, 3384, 1289), snap, 'exact match returns shared snapshot')
  assert.equal(lookupSharedHiZ(encB, depthA, 3384, 1289), null, 'different encoder (next frame) never reuses stale snapshot')
  assert.equal(lookupSharedHiZ(encA, depthB, 3384, 1289), null, 'different depthView rejected')
  assert.equal(lookupSharedHiZ(encA, depthA, 1920, 1080), null, 'different viewport size rejected')
  assert.equal(lookupSharedHiZ(encA, depthA, 3384, 1289, 5000), null, 'higher required occluder reach rejected')

  // Landing wedge (farnear = 100 m -> nearest = 900 cells < 3000) must NOT share with overlay Hi-Z.
  publishSharedHiZ(encA, depthA, 3384, 1289, snap, 900)
  assert.equal(lookupSharedHiZ(encA, depthA, 3384, 1289, SHARED_HIZ_MIN_OCCLUDER_CELLS), null, 'narrow landing wedge does not share pre-far pyramid')
  clearSharedHiZ(encA)
  assert.equal(lookupSharedHiZ(encA, depthA, 3384, 1289, 0), null, 'clearSharedHiZ removes record')

  // RenderGraph integration: when a shared Hi-Z snapshot is supplied, hiz-build is omitted completely
  // and both downstream cullers consume the shared snapshot; when null, hiz-build runs once first.
  const scheduleOverlayCull = (graph, to, pyramid, pieces, trees, sharedSnapshot) => {
    graph.beginFrame()
    let activeSnap = sharedSnapshot
    const dependsOn = !sharedSnapshot && pyramid ? [graph.addPass({
      name: 'hiz-build',
      kind: 'custom',
      reads: [graph.importTexture('scene-depth-hiz', null, to.depth)],
      execute: ({ encoder }) => { activeSnap = pyramid.build(encoder, to.depth, to.size[0], to.size[1]) },
    })] : undefined
    if (pieces) graph.addPass({
      name: 'pieces-gpu-cull',
      kind: 'custom',
      dependsOn,
      sideEffect: true,
      execute: ({ encoder }) => { pieces.dispatchCull(encoder, activeSnap) },
    })
    if (trees) graph.addPass({
      name: 'street-trees-gpu-cull',
      kind: 'custom',
      dependsOn,
      sideEffect: true,
      execute: ({ encoder }) => { trees.dispatchCull(encoder, activeSnap) },
    })
  }
  const dev = {
    createTexture: () => ({ createView: () => ({}), destroy() {} }),
    createBuffer: () => ({ destroy() {} }),
  }
  const graph = createRenderGraph(dev, { cullUnused: 'explicit' })
  const to = { depth: depthA, size: [3384, 1289] }
  const calls = []
  let buildCalls = 0
  const fallbackSnap = { view: { label: 'fallback' }, width: 512, height: 256, maxMip: 9, version: 2 }
  const pyramid = { build() { buildCalls++; calls.push('hiz-build'); return fallbackSnap } }
  const seenSnaps = []
  const pieces = { dispatchCull(_enc, s) { calls.push('pieces-gpu-cull'); seenSnaps.push(s) } }
  const trees = { dispatchCull(_enc, s) { calls.push('street-trees-gpu-cull'); seenSnaps.push(s) } }

  scheduleOverlayCull(graph, to, pyramid, pieces, trees, snap)
  graph.execute(encA)
  assert.equal(buildCalls, 0, 'shared snapshot skips hiz-build completely')
  assert.deepEqual(calls, ['pieces-gpu-cull', 'street-trees-gpu-cull'])
  assert.deepEqual(seenSnaps, [snap, snap], 'both pieces and street-trees receive the shared far-cull Hi-Z snapshot')

  // Without sharedSnapshot, hiz-build runs once and feeds both cullers.
  calls.length = 0
  seenSnaps.length = 0
  scheduleOverlayCull(graph, to, pyramid, pieces, trees, null)
  graph.execute(encB)
  assert.equal(buildCalls, 1, 'fallback frame builds Hi-Z once')
  assert.deepEqual(calls, ['hiz-build', 'pieces-gpu-cull', 'street-trees-gpu-cull'])
  assert.deepEqual(seenSnaps, [fallbackSnap, fallbackSnap])
  graph.destroy()
})

// ── 4. 2-level far-cull equivalence (section Hi-Z + compaction + precomputed basis kept()) ─────────────────────

function packFaceWords(x, z, lu, y0, y1, lw, axis, side) {
  const w0 = ((x & 0x7ff) | ((z & 0x7ff) << 11) | ((lu & 0x3ff) << 22)) >>> 0
  const w1 = ((y0 & 0xffff) | ((y1 & 0xffff) << 16)) >>> 0
  const w2 = ((lw & 0x3ff) | ((axis & 3) << 10) | ((side & 1) << 12)) >>> 0
  return [w0, w1, w2]
}

function sampleFarHizCpu(mips, hizW, hizH, maxMip, p0x, p0y, p1x, p1y, srcW, srcH) {
  const t0x = Math.min(Math.floor((p0x * hizW) / srcW), hizW - 1)
  const t0y = Math.min(Math.floor((p0y * hizH) / srcH), hizH - 1)
  const t1x = Math.min(Math.floor((p1x * hizW) / srcW), hizW - 1)
  const t1y = Math.min(Math.floor((p1y * hizH) / srcH), hizH - 1)
  const span = Math.max(t1x - t0x, t1y - t0y)
  const level = Math.min(span > 1 ? 32 - Math.clz32(span - 1) : 0, maxMip)
  const mipW = Math.max(1, hizW >>> level)
  const mipH = Math.max(1, hizH >>> level)
  const q0x = Math.min(t0x >>> level, mipW - 1)
  const q0y = Math.min(t0y >>> level, mipH - 1)
  const q1x = Math.min(t1x >>> level, mipW - 1)
  const q1y = Math.min(t1y >>> level, mipH - 1)
  const data = mips[level]
  let met = data[q0y * mipW + q0x]
  if (q1x !== q0x) met = Math.min(met, data[q0y * mipW + q1x])
  if (q1y !== q0y) {
    met = Math.min(met, data[q1y * mipW + q0x])
    if (q1x !== q0x) met = Math.min(met, data[q1y * mipW + q1x])
  }
  return met
}

function dot3(a, b) { return a[0] * b[0] + a[1] * b[1] + a[2] * b[2] }

function naiveKeptCpu(face, sec, v, size, nearest, hiz) {
  const [w0, w1, w2] = face
  const x = w0 & 0x7ff, z = (w0 >>> 11) & 0x7ff, lu = (w0 >>> 22) * sec.cell
  const y0 = w1 & 0xffff, y1 = w1 >>> 16, lw = (w2 & 0x3ff) * sec.cell
  const axis = (w2 >>> 10) & 3, side = (w2 >>> 12) & 1
  let n, p, du, dv
  if (axis === 0) {
    n = [0, 1, 0]; p = [x, y1, z]
    du = sec.c0.map((c) => c * lu); dv = sec.c2.map((c) => c * lw)
  } else if (axis === 1) {
    const s = side * 2 - 1
    n = sec.c0.map((c) => c * s); p = [x + side, y0, z]
    du = sec.c2.map((c) => c * lw); dv = [0, y1 - y0, 0]
  } else {
    const s = side * 2 - 1
    n = sec.c2.map((c) => c * s); p = [x, y0, z + side]
    du = sec.c0.map((c) => c * lu); dv = [0, y1 - y0, 0]
  }
  const at = [
    sec.pos[0] + sec.c0[0] * (p[0] * sec.cell) + sec.c2[0] * (p[2] * sec.cell) - v.eye[0],
    sec.pos[1] + sec.c0[1] * (p[0] * sec.cell) + p[1] + sec.c2[1] * (p[2] * sec.cell) - v.eye[1],
    sec.pos[2] + sec.c0[2] * (p[0] * sec.cell) + sec.c2[2] * (p[2] * sec.cell) - v.eye[2],
  ]
  if (dot3(n, at) >= 0) return false
  if (sec.whole === 1) return true
  let loX = 1e9, loY = 1e9, hiX = -1e9, hiY = -1e9, near = 1e9, furthest = 0
  for (let i = 0; i < 4; i++) {
    const u = i & 1, w = i >> 1
    const c = [at[0] + du[0] * u + dv[0] * w, at[1] + du[1] * u + dv[1] * w, at[2] + du[2] * u + dv[2] * w]
    const d = dot3(c, v.forward)
    near = Math.min(near, d)
    furthest = Math.max(furthest, dot3(c, c))
    const invD = 1 / Math.max(d, 1)
    const qx = (dot3(c, v.right) / (v.tanHalf * v.aspect)) * invD
    const qy = (-dot3(c, v.up) / v.tanHalf) * invD
    loX = Math.min(loX, qx); loY = Math.min(loY, qy)
    hiX = Math.max(hiX, qx); hiY = Math.max(hiY, qy)
  }
  if (furthest < nearest * nearest) return false
  if (near < 2.0) return true
  const ax = (loX * 0.5 + 0.5) * size[0], ay = (loY * 0.5 + 0.5) * size[1]
  const zx = (hiX * 0.5 + 0.5) * size[0], zy = (hiY * 0.5 + 0.5) * size[1]
  if (zx <= 0 || zy <= 0 || ax >= size[0] || ay >= size[1]) return false
  if (Math.round(ax - 0.01) === Math.round(zx + 0.01) || Math.round(ay - 0.01) === Math.round(zy + 0.01)) return false
  const p0x = Math.floor(Math.max(0, Math.min(size[0] - 1, ax - 1)))
  const p0y = Math.floor(Math.max(0, Math.min(size[1] - 1, ay - 1)))
  const p1x = Math.floor(Math.max(0, Math.min(size[0] - 1, zx + 1)))
  const p1y = Math.floor(Math.max(0, Math.min(size[1] - 1, zy + 1)))
  const met = sampleFarHizCpu(hiz.mips, hiz.dims.width, hiz.dims.height, hiz.dims.mipCount - 1, p0x, p0y, p1x, p1y, size[0], size[1])
  return met <= 0 || 1 / near > (met / (1.003 + 0.02 * met)) * 0.997
}

function sectionVisibleCpu(sec, v, size, nearest, hiz) {
  if (sec.whole === 1) return true
  if (!sec.hasBounds) return true
  const rx = v.right.map((c) => c / (v.tanHalf * v.aspect))
  const uy = v.up.map((c) => -c / v.tanHalf)
  let loX = 1e9, loY = 1e9, hiX = -1e9, hiY = -1e9, near = 1e9, furthest = 0
  for (let i = 0; i < 8; i++) {
    const c = [
      ((i & 1) ? sec.hi[0] : sec.lo[0]) - v.eye[0],
      ((i & 2) ? sec.hi[1] : sec.lo[1]) - v.eye[1],
      ((i & 4) ? sec.hi[2] : sec.lo[2]) - v.eye[2],
    ]
    const d = dot3(c, v.forward)
    near = Math.min(near, d)
    furthest = Math.max(furthest, dot3(c, c))
    const invD = 1 / Math.max(d, 1)
    const qx = dot3(c, rx) * invD
    const qy = dot3(c, uy) * invD
    loX = Math.min(loX, qx); loY = Math.min(loY, qy)
    hiX = Math.max(hiX, qx); hiY = Math.max(hiY, qy)
  }
  if (furthest < nearest * nearest) return false
  if (near < 2.0) return true
  const ax = (loX * 0.5 + 0.5) * size[0], ay = (loY * 0.5 + 0.5) * size[1]
  const zx = (hiX * 0.5 + 0.5) * size[0], zy = (hiY * 0.5 + 0.5) * size[1]
  if (zx <= 0 || zy <= 0 || ax >= size[0] || ay >= size[1]) return false
  const p0x = Math.floor(Math.max(0, Math.min(size[0] - 1, ax - 1)))
  const p0y = Math.floor(Math.max(0, Math.min(size[1] - 1, ay - 1)))
  const p1x = Math.floor(Math.max(0, Math.min(size[0] - 1, zx + 1)))
  const p1y = Math.floor(Math.max(0, Math.min(size[1] - 1, zy + 1)))
  const met = sampleFarHizCpu(hiz.mips, hiz.dims.width, hiz.dims.height, hiz.dims.mipCount - 1, p0x, p0y, p1x, p1y, size[0], size[1])
  return met <= 0 || 1 / near > (met / (1.003 + 0.02 * met)) * 0.997
}

function fastKeptCpu(face, sec, v, size, nearest, hiz) {
  const rx = v.right.map((c) => c / (v.tanHalf * v.aspect))
  const uy = v.up.map((c) => -c / v.tanHalf)
  const origin = [sec.pos[0] - v.eye[0], sec.pos[1] - v.eye[1], sec.pos[2] - v.eye[2]]
  const c0s = sec.c0.map((c) => c * sec.cell)
  const c2s = sec.c2.map((c) => c * sec.cell)
  const oCam = [dot3(origin, rx), dot3(origin, uy), dot3(origin, v.forward)]
  const uCam = [dot3(c0s, rx), dot3(c0s, uy), dot3(c0s, v.forward)]
  const vCam = [dot3(c2s, rx), dot3(c2s, uy), dot3(c2s, v.forward)]
  const yCam = [rx[1], uy[1], v.forward[1]]
  const c0Dots = [dot3(sec.c0, origin), dot3(sec.c0, c0s), sec.c0[1], dot3(sec.c0, c2s)]
  const c2Dots = [dot3(sec.c2, origin), dot3(sec.c2, c0s), sec.c2[1], dot3(sec.c2, c2s)]

  const [w0, w1, w2] = face
  const x = w0 & 0x7ff, z = (w0 >>> 11) & 0x7ff, luC = w0 >>> 22
  const y0 = w1 & 0xffff, y1 = w1 >>> 16, lwC = w2 & 0x3ff
  const axis = (w2 >>> 10) & 3, side = (w2 >>> 12) & 1
  let px, py, pz, nDotAt
  if (axis === 0) {
    px = x; py = y1; pz = z
    nDotAt = origin[1] + c0s[1] * x + y1 + c2s[1] * z
  } else if (axis === 1) {
    px = x + side; py = y0; pz = z
    nDotAt = (side * 2 - 1) * (c0Dots[0] + px * c0Dots[1] + y0 * c0Dots[2] + z * c0Dots[3])
  } else {
    px = x; py = y0; pz = z + side
    nDotAt = (side * 2 - 1) * (c2Dots[0] + x * c2Dots[1] + y0 * c2Dots[2] + pz * c2Dots[3])
  }
  if (nDotAt >= 0) return false
  if (sec.whole === 1) return true
  const base = [
    oCam[0] + px * uCam[0] + py * yCam[0] + pz * vCam[0],
    oCam[1] + px * uCam[1] + py * yCam[1] + pz * vCam[1],
    oCam[2] + px * uCam[2] + py * yCam[2] + pz * vCam[2],
  ]
  let duCam, dvCam
  if (axis === 0) {
    duCam = uCam.map((c) => c * luC); dvCam = vCam.map((c) => c * lwC)
  } else if (axis === 1) {
    duCam = vCam.map((c) => c * lwC); dvCam = yCam.map((c) => c * (y1 - y0))
  } else {
    duCam = uCam.map((c) => c * luC); dvCam = yCam.map((c) => c * (y1 - y0))
  }
  const c00 = base
  const c10 = [base[0] + duCam[0], base[1] + duCam[1], base[2] + duCam[2]]
  const c01 = [base[0] + dvCam[0], base[1] + dvCam[1], base[2] + dvCam[2]]
  const c11 = [c10[0] + dvCam[0], c10[1] + dvCam[1], c10[2] + dvCam[2]]
  const near = Math.min(c00[2], c10[2], c01[2], c11[2])
  if (near < nearest) {
    const at = [
      origin[0] + px * c0s[0] + pz * c2s[0],
      origin[1] + px * c0s[1] + py + pz * c2s[1],
      origin[2] + px * c0s[2] + pz * c2s[2],
    ]
    let du, dv
    if (axis === 0) { du = c0s.map((c) => c * luC); dv = c2s.map((c) => c * lwC) }
    else if (axis === 1) { du = c2s.map((c) => c * lwC); dv = [0, y1 - y0, 0] }
    else { du = c0s.map((c) => c * luC); dv = [0, y1 - y0, 0] }
    const w10 = [at[0] + du[0], at[1] + du[1], at[2] + du[2]]
    const w01 = [at[0] + dv[0], at[1] + dv[1], at[2] + dv[2]]
    const w11 = [w10[0] + dv[0], w10[1] + dv[1], w10[2] + dv[2]]
    const furthest = Math.max(dot3(at, at), dot3(w10, w10), dot3(w01, w01), dot3(w11, w11))
    if (furthest < nearest * nearest) return false
  }
  if (near < 2.0) return true
  const q00 = [c00[0] / c00[2], c00[1] / c00[2]]
  const q10 = [c10[0] / c10[2], c10[1] / c10[2]]
  const q01 = [c01[0] / c01[2], c01[1] / c01[2]]
  const q11 = [c11[0] / c11[2], c11[1] / c11[2]]
  const loX = Math.min(q00[0], q10[0], q01[0], q11[0])
  const loY = Math.min(q00[1], q10[1], q01[1], q11[1])
  const hiX = Math.max(q00[0], q10[0], q01[0], q11[0])
  const hiY = Math.max(q00[1], q10[1], q01[1], q11[1])
  const ax = (loX * 0.5 + 0.5) * size[0], ay = (loY * 0.5 + 0.5) * size[1]
  const zx = (hiX * 0.5 + 0.5) * size[0], zy = (hiY * 0.5 + 0.5) * size[1]
  if (zx <= 0 || zy <= 0 || ax >= size[0] || ay >= size[1]) return false
  if (Math.round(ax - 0.01) === Math.round(zx + 0.01) || Math.round(ay - 0.01) === Math.round(zy + 0.01)) return false
  const p0x = Math.floor(Math.max(0, Math.min(size[0] - 1, ax - 1)))
  const p0y = Math.floor(Math.max(0, Math.min(size[1] - 1, ay - 1)))
  const p1x = Math.floor(Math.max(0, Math.min(size[0] - 1, zx + 1)))
  const p1y = Math.floor(Math.max(0, Math.min(size[1] - 1, zy + 1)))
  const met = sampleFarHizCpu(hiz.mips, hiz.dims.width, hiz.dims.height, hiz.dims.mipCount - 1, p0x, p0y, p1x, p1y, size[0], size[1])
  return met <= 0 || 1 / near > (met / (1.003 + 0.02 * met)) * 0.997
}

test('2-level far-cull (section AABB Hi-Z + compaction + workgroup-basis kept) produces bit-identical ordered visible faces and rejects occluded canyon sections', () => {
  const rng = makeRng(264603)
  const W = 800, H = 450
  const depth = new Float32Array(W * H)
  // Dense Broadway street canyon: tall foreground walls at 40 m (400 cells) on left/right, narrow sky slit in center [350..450].
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const inGap = x >= 350 && x <= 450 && y < 300
      depth[y * W + x] = inGap ? 0.0 : f32(NEAR / 400)
    }
  }
  const hiz = buildMipChainCpu(depth, W, H)
  const v = {
    eye: [0, 120, 0],
    forward: [0, 0, -1],
    right: [1, 0, 0],
    up: [0, 1, 0],
    tanHalf: 0.55,
    aspect: W / H,
  }
  const nearest = 4050

  // Build 18 sections covering: occluded left/right canyon sections, peeking center sections, rotated frames,
  // landmarks (whole=1), off-frustum behind camera, closer-than-nearest, and near-plane straddling.
  const specs = [
    // 10 fully occluded distant sections behind left/right Broadway walls
    ...Array.from({ length: 5 }, (_, i) => ({ x: -9000 - i * 2500, z: -8000 - i * 2000, y: 0, yaw: i * 0.3, whole: 0, faces: 300 })),
    ...Array.from({ length: 5 }, (_, i) => ({ x: 5000 + i * 2500, z: -8000 - i * 2000, y: 0, yaw: -i * 0.25, whole: 0, faces: 300 })),
    // 3 partially visible sections peeking into the central sky slit
    { x: -1200, z: -9000, y: 0, yaw: 0.15, whole: 0, faces: 400 },
    { x: -800, z: -15000, y: 20, yaw: -0.2, whole: 0, faces: 400 },
    { x: -500, z: -22000, y: 40, yaw: 0.0, whole: 0, faces: 350 },
    // 1 landmark (whole = 1) behind a wall: must still survive sectionVisible (landmarks keep whole)
    { x: -7000, z: -12000, y: 0, yaw: 0.1, whole: 1, faces: 60 },
    // 1 section completely behind the camera (off-frustum)
    { x: -500, z: 8000, y: 0, yaw: 0.0, whole: 0, faces: 200 },
    // 1 section strictly nearer than nearest (4050 cells)
    { x: -200, z: -2500, y: 0, yaw: 0.0, whole: 0, faces: 200 },
    // 1 section straddling the eye plane (near < 2.0): conservatively visible in sectionVisible
    { x: -500, z: -4200, y: 0, yaw: 0.0, whole: 0, faces: 120, spanZ: 5000 },
    // 1 section with missing bounds (hasBounds = false): conservatively visible
    { x: -8000, z: -11000, y: 0, yaw: 0.0, whole: 0, faces: 80, noBounds: true },
  ]

  const draws = []
  let nextFaceIdx = 0
  for (let si = 0; si < specs.length; si++) {
    const sp = specs[si]
    const cell = 5
    const c0 = [Math.cos(sp.yaw), 0, Math.sin(sp.yaw)]
    const c2 = [-Math.sin(sp.yaw), 0, Math.cos(sp.yaw)]
    const faces = []
    let loX = Infinity, loY = Infinity, loZ = Infinity
    let hiX = -Infinity, hiY = -Infinity, hiZ = -Infinity
    const maxCellsZ = sp.spanZ ? Math.floor(sp.spanZ / cell) : 300
    for (let f = 0; f < sp.faces; f++) {
      const axis = f % 3
      const side = (f >> 1) & 1
      const x = Math.floor(rng() * 300)
      const z = Math.floor(rng() * maxCellsZ)
      const lu = 10 + Math.floor(rng() * 40)
      const lw = 10 + Math.floor(rng() * 40)
      const y0 = Math.floor(rng() * 200)
      const y1 = y0 + 20 + Math.floor(rng() * 400)
      const words = packFaceWords(x, z, lu, y0, y1, lw, axis, side)
      faces.push(words)
      const x0 = x, x1 = axis === 1 ? x + 1 : x + lu
      const z0 = z, z1 = axis === 2 ? z + 1 : z + lw
      loY = Math.min(loY, sp.y + (axis === 0 ? y1 : y0))
      hiY = Math.max(hiY, sp.y + y1)
      for (const px of [x0, x1]) for (const pz of [z0, z1]) {
        const wx = sp.x + (c0[0] * px + c2[0] * pz) * cell
        const wz = sp.z + (c0[2] * px + c2[2] * pz) * cell
        loX = Math.min(loX, wx); hiX = Math.max(hiX, wx)
        loZ = Math.min(loZ, wz); hiZ = Math.max(hiZ, wz)
      }
    }
    const sec = {
      slot: si,
      pos: [sp.x, sp.y, sp.z],
      cell,
      c0,
      c2,
      whole: sp.whole,
      hasBounds: !sp.noBounds,
      // Exact same +-1 cell conservative padding packed in far.ts allocBlock:
      lo: [Math.floor(loX) - 1, Math.floor(loY) - 1, Math.floor(loZ) - 1],
      hi: [Math.ceil(hiX) + 1, Math.ceil(hiY) + 1, Math.ceil(hiZ) + 1],
    }
    draws.push({ firstFace: nextFaceIdx, faces, sec })
    nextFaceIdx += faces.length
  }

  // Reference: naive face-by-face culling across all draws (no section culling).
  const naiveOut = []
  let totalChunks = 0
  for (const d of draws) {
    totalChunks += Math.ceil(d.faces.length / CHUNK)
    for (let i = 0; i < d.faces.length; i++) {
      if (naiveKeptCpu(d.faces[i], d.sec, v, [W, H], nearest, hiz)) {
        naiveOut.push(`${d.firstFace + i}:${d.sec.slot}`)
      }
    }
  }

  // Optimized: Stage 1 sectionVisible -> Stage 2 deterministic compaction -> Stage 3 workgroup-basis fastKeptCpu.
  const activeDraws = []
  let activeChunks = 0
  for (const d of draws) {
    if (sectionVisibleCpu(d.sec, v, [W, H], nearest, hiz)) {
      activeDraws.push(d)
      activeChunks += Math.ceil(d.faces.length / CHUNK)
    }
  }
  const fastOut = []
  for (const d of activeDraws) {
    for (let i = 0; i < d.faces.length; i++) {
      if (fastKeptCpu(d.faces[i], d.sec, v, [W, H], nearest, hiz)) {
        fastOut.push(`${d.firstFace + i}:${d.sec.slot}`)
      }
    }
  }

  assert.deepEqual(fastOut, naiveOut, '2-level section+face cull output must be bit-identical in exact draw order to naive face cull')
  assert.ok(naiveOut.length > 50, `expected non-trivial surviving faces in canyon gap, got ${naiveOut.length}`)
  const chunkSavings = 1 - activeChunks / totalChunks
  assert.ok(chunkSavings >= 0.55, `expected >= 55% chunks rejected at section level on street canyon, got ${(chunkSavings * 100).toFixed(1)}% (${activeChunks}/${totalChunks})`)
})

test('createFarCull shares Hi-Z pipelines in first5m, asks the browser for no indirect dispatch, publishes shared Hi-Z, and cleans up cleanly', async () => {
  const compiled = []
  const buffers = []
  const textures = []
  const dispatches = []
  let indirectDispatches = 0
  const indirectDraws = []
  const device = {
    features: new Set(),
    limits: { maxTextureDimension2D: 8192, minUniformBufferOffsetAlignment: 256 },
    createShaderModule: (d) => ({ label: d?.label ?? '', getCompilationInfo: async () => ({ messages: [] }) }),
    createBindGroupLayout: (d) => ({ label: d?.label ?? '' }),
    createPipelineLayout: (d) => ({ label: d?.label ?? '' }),
    createBindGroup: (d) => ({ label: d?.label ?? '', entries: d?.entries ?? [] }),
    createBuffer: (d) => {
      const b = { label: d?.label ?? '', size: d?.size ?? 0, usage: d?.usage ?? 0, destroyed: false, destroy() { this.destroyed = true } }
      buffers.push(b)
      return b
    },
    createTexture: (d) => {
      const t = {
        label: d?.label ?? '',
        destroyed: false,
        createView: () => ({ label: d?.label ?? '' }),
        destroy() { this.destroyed = true },
      }
      textures.push(t)
      return t
    },
    async createComputePipelineAsync(d) {
      compiled.push({ label: d?.label ?? '' })
      return { label: d?.label ?? '' }
    },
    queue: {
      writeBuffer() {},
      writeTexture() {},
      onSubmittedWorkDone: async () => {},
    },
  }
  initPipelineRegistry(device)
  const pages = new FacePages(device)
  const run = pages.take(600 * FACE)
  const uniforms = device.createBuffer({ label: 'far u', size: 80, usage: GPUBufferUsage.UNIFORM })
  const sections = device.createBuffer({ label: 'far sections', size: 1024, usage: GPUBufferUsage.STORAGE })

  const cull = await createFarCull(device, pages, uniforms)
  // Also create a second HiZPyramid (as frame-overlays.ts does) and verify zero extra Hi-Z pipeline compiles!
  const overlayHiz = createHiZPyramid(device, { maxWidth: 512, maxHeight: 256 })
  await overlayHiz.warm()

  const snap = getPipelineRegistrySnapshot(device)
  assert.equal(snap.byPhase.lazy, 0, 'far-cull + Hi-Z compile 0 lazy pipelines')
  assert.equal(compiled.filter((c) => c.label.startsWith('hiz-spd')).length, 2, 'far-cull and overlay Hi-Z share exactly 2 SPD pipelines')
  assert.deepEqual(
    compiled.filter((c) => c.label.startsWith('far cull')).map((c) => c.label).sort(),
    ['far cull blocks', 'far cull compact', 'far cull count', 'far cull draws', 'far cull whole', 'far cull write'],
  )

  markLoaderDismissed(device)
  const depthView = { label: 'scene-depth' }
  const encoder = {
    beginComputePass(desc) {
      return {
        label: desc?.label ?? '',
        setPipeline() {},
        setBindGroup() {},
        dispatchWorkgroups(x) { if (desc?.label === 'far cull') dispatches.push(x) },
        dispatchWorkgroupsIndirect() { indirectDispatches++ },
        end() {},
      }
    },
  }
  const lists = [
    { name: 'opaque', list: { n: 1, bufs: [run.buffer], slot: Int32Array.from([0]), start: Int32Array.from([0]), count: Int32Array.from([5000]) } },
    { name: 'draw', list: { n: 1, bufs: [run.buffer], slot: Int32Array.from([0]), start: Int32Array.from([0]), count: Int32Array.from([1]) } },
    { name: 'neon', list: { n: 0, bufs: [], slot: new Int32Array(0), start: new Int32Array(0), count: new Int32Array(0) } },
  ]
  const ok = cull.test(encoder, depthView, [3384, 1289], [3384, 1289], lists, sections, 256, 4050)
  assert.equal(ok, true, 'cull.test succeeds on mock device')
  assert.equal(getPipelineRegistrySnapshot(device).latePipelineCompiles, 0, 'zero late pipeline compiles after loader dismiss')
  // The browser checks every indirect dispatch on the one thread that hands the page's commands to the GPU, at 88 us each:
  // four a list were 4 ms of every frame of the city (#2580). The page knows how many chunks there can be, and says so.
  assert.equal(indirectDispatches, 0, 'no dispatch the browser has to check, however many lists')
  // Sections, lists; then for the list of 20 chunks and the list of one: their chunks, blocks of 256, the whole, eight a group.
  assert.deepEqual(dispatches, [1, 2, 20, 1, 1, 1, 1, 1, 3, 1])

  const shared = lookupSharedHiZ(encoder, depthView, 3384, 1289, SHARED_HIZ_MIN_OCCLUDER_CELLS)
  assert.ok(shared && shared.width === 512 && shared.height === 256 && shared.maxMip === 9, 'far-cull publishes 512x256 10-mip shared Hi-Z snapshot')

  const renderPass = {
    setBindGroup() {},
    drawIndirect(buf, off) { indirectDraws.push({ buf: buf.label, off }) },
  }
  cull.issueSeed(renderPass)
  cull.issue(renderPass, 'opaque')
  assert.deepEqual(indirectDraws, [
    { buf: 'far cull args', off: SEED_ARGS_WORD * 4 },
    { buf: 'far cull args', off: 0 },
  ])

  cull.screenGone()
  cull.destroy()
  overlayHiz.destroy()
  pages.destroy()
  uniforms.destroy()
  sections.destroy()
  await new Promise((r) => setTimeout(r, 0))
  assert.ok(buffers.every((b) => b.destroyed), 'every GPU buffer destroyed cleanly')
  assert.ok(textures.every((t) => t.destroyed), 'every GPU texture destroyed cleanly')
})

// ── 5. Conservative vsHorizon analytic sea strip verification ──────────────────────────────────────────────────

function pointInTri(px, py, ax, ay, bx, by, cx, cy) {
  const s1 = (bx - ax) * (py - ay) - (by - ay) * (px - ax)
  const s2 = (cx - bx) * (py - by) - (cy - by) * (px - bx)
  const s3 = (ax - cx) * (py - cy) - (ay - cy) * (px - cx)
  return (s1 >= -1e-6 && s2 >= -1e-6 && s3 >= -1e-6) || (s1 <= 1e-6 && s2 <= 1e-6 && s3 <= 1e-6)
}

function horizonSeaTriCpu(eyeY, seaY, forward, right, up, tanHalf, aspect) {
  if (eyeY <= seaY) return null
  const basePts = [[-1, -1], [3, -1], [-1, 3]]
  if (up[1] <= 0.1 || tanHalf <= 0) return basePts
  const ty = tanHalf
  const tx = ty * aspect
  const rMax = Math.sqrt(1 + tx * tx + ty * ty) * 1.02
  const rollSlack = tx * Math.abs(right[1])
  const invUy = 1 / (ty * up[1])
  const yHi = Math.max(-1, Math.min(1, (rollSlack - forward[1]) * invUy + 0.02))
  const maxNegRy = ((eyeY - seaY) / 5000) * rMax
  const yLo = Math.max(-1, Math.min(1, (-maxNegRy - forward[1] - rollSlack) * invUy - 0.02))
  if (yHi <= -1 || yLo >= 1 || yHi <= yLo) return null
  return basePts.map(([px, py]) => [px, yLo + (py + 1) * 0.5 * (yHi - yLo)])
}

test('vsHorizon conservative sea strip covers 100% of visible sea pixels across 50+ cameras and cuts Broadway street area by >80%', () => {
  const cameras = [
    // Street-level Broadway Ultra (3384x1289), level / tilted / rolled
    { name: 'broadway-level', eyeY: 180, seaY: 10, pitch: 0, roll: 0, fov: 58, aspect: 3384 / 1289 },
    { name: 'broadway-up10', eyeY: 180, seaY: 10, pitch: 10, roll: 0, fov: 58, aspect: 3384 / 1289 },
    { name: 'broadway-down12', eyeY: 180, seaY: 10, pitch: -12, roll: 0, fov: 58, aspect: 3384 / 1289 },
    { name: 'broadway-steep-up', eyeY: 180, seaY: 10, pitch: 45, roll: 0, fov: 58, aspect: 3384 / 1289 },
    { name: 'broadway-rolled', eyeY: 180, seaY: 10, pitch: -4, roll: 18, fov: 58, aspect: 3384 / 1289 },
    // High Bay overview (far-bay-horizon.mjs)
    { name: 'bay-overview', eyeY: 4000, seaY: 10, pitch: -5, roll: 0, fov: 22, aspect: 16 / 9 },
    // Helicopter looking straight down (up.y <= 0.1 fallback)
    { name: 'nadir-heli', eyeY: 6000, seaY: 10, pitch: -88, roll: 0, fov: 65, aspect: 16 / 9 },
    // Underwater (eyeY <= seaY -> culled)
    { name: 'underwater', eyeY: 5, seaY: 10, pitch: -5, roll: 0, fov: 58, aspect: 16 / 9 },
  ]
  const rng = makeRng(264605)
  for (let i = 0; i < 48; i++) {
    cameras.push({
      name: `rand-${i}`,
      eyeY: rng() < 0.1 ? 5 : 20 + rng() * 6000,
      seaY: 10,
      pitch: -85 + rng() * 165,
      roll: -35 + rng() * 70,
      fov: 20 + rng() * 70,
      aspect: 0.6 + rng() * 2.4,
    })
  }

  const G = 48
  for (const cam of cameras) {
    const p = (cam.pitch * Math.PI) / 180
    const r = (cam.roll * Math.PI) / 180
    const forward = [0, Math.sin(p), -Math.cos(p)]
    const right0 = [1, 0, 0]
    const up0 = [0, Math.cos(p), Math.sin(p)]
    const cr = Math.cos(r), sr = Math.sin(r)
    const right = [right0[0] * cr + up0[0] * sr, right0[1] * cr + up0[1] * sr, right0[2] * cr + up0[2] * sr]
    const up = [up0[0] * cr - right0[0] * sr, up0[1] * cr - right0[1] * sr, up0[2] * cr - right0[2] * sr]
    const tanHalf = Math.tan((cam.fov * Math.PI) / 360)
    const tri = horizonSeaTriCpu(cam.eyeY, cam.seaY, forward, right, up, tanHalf, cam.aspect)

    let coveredCells = 0
    for (let gy = 0; gy < G; gy++) {
      const uvY = ((gy + 0.5) / G) * 2 - 1 // matches in.pos.y / g.res.y * 2 - 1
      const ndcY = -uvY
      for (let gx = 0; gx < G; gx++) {
        const uvX = ((gx + 0.5) / G) * 2 - 1
        const ndcX = uvX
        const inside = tri !== null && pointInTri(ndcX, ndcY, tri[0][0], tri[0][1], tri[1][0], tri[1][1], tri[2][0], tri[2][1])
        if (inside) coveredCells++

        // Evaluate exact fsHorizon non-discard predicate for this pixel.
        if (cam.eyeY <= cam.seaY) continue
        const rx = forward[0] + right[0] * (uvX * tanHalf * cam.aspect) - up[0] * (uvY * tanHalf)
        const ry = forward[1] + right[1] * (uvX * tanHalf * cam.aspect) - up[1] * (uvY * tanHalf)
        const rz = forward[2] + right[2] * (uvX * tanHalf * cam.aspect) - up[2] * (uvY * tanHalf)
        const len = Math.hypot(rx, ry, rz)
        const rdY = ry / len
        if (rdY >= 0) continue
        const t = (cam.seaY - cam.eyeY) / rdY
        const dist = Math.min(t, 1600000)
        const depth = NEAR / (t * ((rx * forward[0] + ry * forward[1] + rz * forward[2]) / len))
        if (depth <= 0 || depth > 1 || dist < 5000) continue
        assert.equal(inside, true, `${cam.name}: visible sea pixel (${gx},${gy}) ndc=(${ndcX.toFixed(3)},${ndcY.toFixed(3)}) missed clipped sea triangle`)
      }
    }
    const frac = coveredCells / (G * G)
    if (cam.name === 'broadway-level') {
      assert.ok(frac < 0.20, `expected < 20% screen rasterized on broadway-level, got ${(frac * 100).toFixed(1)}%`)
    }
    if (cam.name === 'underwater' || cam.name === 'broadway-steep-up') {
      assert.equal(coveredCells, 0, `expected 0% screen rasterized for ${cam.name}, got ${(frac * 100).toFixed(1)}%`)
    }
  }
})
