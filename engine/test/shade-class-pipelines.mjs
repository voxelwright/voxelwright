// CPU only. WS1 slice S7a (#2646): tiled shade vertex stage (`vsTile`), 5 disjoint upgrade-warmed class pipelines
// (`CLASS = 0..4` with `CLASS_EXACT = true` and `CLASS_CHECK_DISCARD = false` on pure buckets), strict `<= 2` live
// variant cap (`<= 10` pipelines), `+0` boot / `+0` loader pipeline budget, per-class compile telemetry, and governor
// shed-step (`giOff`/`restirOff`) shade pipeline key stability.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { EDITS, LIT_LETTERS, MIRRORS, PANE_LIGHT, SHADOWS, THROUGH, TRIES } from '../page/march/config.ts'
import { AUTOTILE, LANDMARK_LIGHT, LEAF_NIGHT, NIGHT_WALL, PAINT } from '../page/march/materials.ts'
import { AIR, FOG, GLASS, GLOBALS, NOISE, SCREEN, lightWgsl, sunlitText } from '../page/march/wgsl-lib.ts'
import { shadeCode } from '../page/march-shade.ts'
import {
  CLASS_ALL, CLASS_GROUND, CLASS_SKY, CLASS_SOFT, CLASS_WALL, shadeTiledClassConstants,
} from '../page/march-shade/shade-class.ts'
import {
  SHADE_CLASS_OFF, SHADE_TILE_ARGS_STRIDE_BYTES, SHADE_TILE_BUCKET_NAMES, SHADE_TILE_BUCKETS, SHADE_TILE_DRAW_VERTICES, SHADE_TILE_SIZE,
  classifyShadeTiles16, packShadeTileSpan, shadeTileGrid, shadeTileNdcQuad, shadeTileSpanNdcQuad, shadeTileVertexNdc,
} from '../page/march-shade/tile-lists.ts'
import { marcher } from '../page/march.ts'
import {
  MAX_LIVE_CLASS_VARIANTS, dayNightNeighbour, shadeKeyOf, shadeVariant, warmClassPipelines,
} from '../page/march/pipelines.ts'
import {
  getPipelineRegistrySnapshot, initPipelineRegistry, markLoaderDismissed,
} from '../page/pipeline-registry.ts'
import { SUN_AROUND, SUN_SIDE, SUN_TILE } from '../page/sun.ts'
import { WATER_CAUSTICS_WGSL, waterCausticsBinding } from '../page/water.ts'

// Minimal WebGPU stage / buffer / texture flag polyfills for headless Node stub execution.
globalThis.GPUShaderStage ??= { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 }
globalThis.GPUBufferUsage ??= {
  MAP_READ: 1, MAP_WRITE: 2, COPY_SRC: 4, COPY_DST: 8, INDEX: 16, VERTEX: 32, UNIFORM: 64, STORAGE: 128, INDIRECT: 256, QUERY_RESOLVE: 512,
}
globalThis.GPUTextureUsage ??= {
  COPY_SRC: 1, COPY_DST: 2, TEXTURE_BINDING: 4, STORAGE_BINDING: 8, RENDER_ATTACHMENT: 16,
}
globalThis.GPUMapMode ??= { READ: 1, WRITE: 2 }

const shade = ({ surveyedWalls = true, bricks = false, f16 = false, probe = false } = {}) => shadeCode(
  { stride: 512, options: { grid: [8, 4, 8], fine: 0, bricks, fineSun: false, surveyedWalls } },
  {
    GLOBALS, SCREEN, LIGHT: lightWgsl(f16), GLASS, PAINT: PAINT + AUTOTILE, AIR, NOISE, NIGHT_WALL, LANDMARK_LIGHT, LEAF_NIGHT, FOG,
    sunlitText, PANE_LIGHT, LIT_LETTERS, EDITS, TRIES, THROUGH, SUN_AROUND, SUN_SIDE, SUN_TILE,
    WATER_CAUSTICS_WGSL, WATER_CAUSTICS_BINDING: waterCausticsBinding(3, 8),
  }, f16, probe, true)

function extractWgslFn(wgsl, name) {
  const start = wgsl.indexOf(`fn ${name}(`)
  assert.ok(start >= 0, `expected WGSL function ${name}`)
  let depth = 0, i = wgsl.indexOf('{', start)
  do { depth += wgsl[i] === '{' ? 1 : wgsl[i] === '}' ? -1 : 0; i++ } while (depth > 0)
  return wgsl.slice(start, i)
}

function makeStubDevice({ holdTiledPipelines = false, compileDelayMs = 0 } = {}) {
  const computeDispatches = []
  const buffers = []
  const bindGroupLayouts = []
  const bindGroups = []
  const renderCreates = []
  const heldTiled = []
  const renderDraws = []
  const writtenBuffers = new Map()

  const device = {
    features: new Set(['shader-f16', 'rg11b10ufloat-renderable']),
    limits: {
      minUniformBufferOffsetAlignment: 256,
      maxStorageBufferBindingSize: 1 << 28,
      maxBufferSize: 1 << 28,
      maxTextureDimension2D: 8192,
      maxTextureDimension3D: 2048,
      maxStorageTexturesPerShaderStage: 4,
      maxStorageBuffersPerShaderStage: 8,
    },
    lost: new Promise(() => {}),
    pushErrorScope() {},
    popErrorScope: async () => null,
    createShaderModule(desc) {
      return { label: desc?.label ?? '', code: desc?.code ?? '', getCompilationInfo: async () => ({ messages: [] }) }
    },
    createBindGroupLayout(desc) {
      const bgl = { label: desc?.label ?? '', entries: desc?.entries ?? [] }
      bindGroupLayouts.push(bgl)
      return bgl
    },
    createPipelineLayout(desc) {
      return { bindGroupLayouts: desc?.bindGroupLayouts ?? [] }
    },
    createBindGroup(desc) {
      const bg = { label: desc?.label ?? '', layout: desc?.layout, entries: desc?.entries ?? [] }
      bindGroups.push(bg)
      return bg
    },
    createBuffer(desc) {
      const raw = new ArrayBuffer(desc.size)
      const buf = {
        label: desc?.label ?? '',
        size: desc.size,
        usage: desc.usage,
        destroyed: false,
        getMappedRange: () => raw,
        unmap() {},
        mapAsync: async () => {},
        destroy() { this.destroyed = true },
      }
      buffers.push(buf)
      writtenBuffers.set(buf, new Uint8Array(raw))
      return buf
    },
    createTexture(desc) {
      const size = Array.isArray(desc.size) ? desc.size : [desc.size.width ?? 1, desc.size.height ?? 1]
      const tex = {
        label: desc?.label ?? '',
        width: size[0],
        height: size[1] ?? 1,
        format: desc.format,
        usage: desc.usage,
        destroyed: false,
        createView(v) { return { texture: tex, label: v?.label ?? desc?.label ?? '' } },
        destroy() { this.destroyed = true },
      }
      return tex
    },
    createSampler(desc) { return { label: desc?.label ?? '' } },
    createComputePipeline(desc) { return { label: desc?.label ?? '', desc, getBindGroupLayout: (i) => desc?.layout?.bindGroupLayouts?.[i] } },
    createComputePipelineAsync: async (desc) => ({ label: desc?.label ?? '', desc, getBindGroupLayout: (i) => desc?.layout?.bindGroupLayouts?.[i] }),
    createRenderPipeline(desc) {
      const pipe = { label: desc?.label ?? '', desc, sync: true, getBindGroupLayout: (i) => desc?.layout?.bindGroupLayouts?.[i] }
      renderCreates.push(pipe)
      return pipe
    },
    createRenderPipelineAsync(desc) {
      const pipe = { label: desc?.label ?? '', desc, sync: false, getBindGroupLayout: (i) => desc?.layout?.bindGroupLayouts?.[i] }
      renderCreates.push(pipe)
      const isTiled = desc?.vertex?.entryPoint === 'vsTile'
      if (holdTiledPipelines && isTiled) {
        return new Promise((resolve) => {
          heldTiled.push({
            label: pipe.label,
            bucket: desc.vertex.constants?.TILE_BUCKET,
            desc,
            resolve: () => resolve(pipe),
          })
        })
      }
      if (compileDelayMs > 0 && isTiled) {
        return new Promise((resolve) => setTimeout(() => resolve(pipe), compileDelayMs))
      }
      return Promise.resolve(pipe)
    },
    createCommandEncoder(desc) {
      return {
        label: desc?.label ?? '',
        beginComputePass(cdesc) {
          let computePipe = null
          return {
            setPipeline(p) { computePipe = p },
            setBindGroup() {},
            dispatchWorkgroups(x, y = 1, z = 1) { computeDispatches.push({ pass: cdesc?.label ?? '', pipeline: computePipe?.label ?? '', size: [x, y, z] }) },
            dispatchWorkgroupsIndirect() {},
            end() {},
          }
        },
        beginRenderPass(rdesc) {
          let activePipe = null
          return {
            setPipeline(p) { activePipe = p },
            setBindGroup() {},
            setViewport() {},
            setScissorRect() {},
            setVertexBuffer() {},
            draw(vertexCount, instanceCount = 1) {
              renderDraws.push({ label: rdesc?.label ?? '', pipeline: activePipe?.label ?? '', entryPoint: activePipe?.desc?.vertex?.entryPoint ?? '', kind: 'draw', vertexCount, instanceCount })
            },
            drawIndirect(buf, offset) {
              renderDraws.push({ label: rdesc?.label ?? '', pipeline: activePipe?.label ?? '', entryPoint: activePipe?.desc?.vertex?.entryPoint ?? '', kind: 'drawIndirect', buf, offset })
            },
            end() {},
          }
        },
        copyBufferToBuffer() {},
        copyTextureToTexture() {},
        clearBuffer() {},
        finish() { return {} },
      }
    },
    queue: {
      writeBuffer(buf, offset, data, dataOffset = 0, size) {
        const dst = writtenBuffers.get(buf)
        if (!dst) return
        const src = ArrayBuffer.isView(data)
          ? new Uint8Array(data.buffer, data.byteOffset + dataOffset, size ?? (data.byteLength - dataOffset))
          : new Uint8Array(data, dataOffset, size ?? (data.byteLength - dataOffset))
        dst.set(src.subarray(0, Math.min(src.byteLength, dst.byteLength - offset)), offset)
      },
      writeTexture() {},
      submit() {},
      onSubmittedWorkDone: async () => {},
    },
  }
  return { device, buffers, bindGroupLayouts, bindGroups, renderCreates, heldTiled, renderDraws, writtenBuffers, computeDispatches }
}

function makeFakeWorld(device) {
  const level = { grid: [8, 4, 8], whole: { low: [0, 0, 0], high: [8, 4, 8] }, topOrigin: [0, 0, 0], unmade: 0, roof: 256, roofs: [256, 256, 256, 256] }
  const poolBuffer = device.createBuffer({ label: 'world-pool', size: 1024, usage: GPUBufferUsage.STORAGE })
  const topBuffer = device.createBuffer({ label: 'world-top', size: 1024, usage: GPUBufferUsage.STORAGE })
  return {
    stride: 512,
    levels: [level, { ...level }],
    options: { grid: [8, 4, 8], fine: 0, bricks: false, fineSun: false, surveyedWalls: false },
    poolBuffer,
    topBuffer,
    sea: 0,
    flush() {},
  }
}

const sampleView = {
  eye: [120, 40, 120],
  forward: [0, 0, -1],
  right: [1, 0, 0],
  up: [0, 1, 0],
  tanHalf: 0.6,
}

function makeTarget(device, size = [320, 180], format = 'rg11b10ufloat') {
  const colorTex = device.createTexture({ label: 'scene-color', size, format, usage: GPUTextureUsage.RENDER_ATTACHMENT })
  const depthTex = device.createTexture({ label: 'scene-depth', size, format: 'depth32float', usage: GPUTextureUsage.RENDER_ATTACHMENT })
  return { color: colorTex.createView(), depth: depthTex.createView(), size, allocSize: size, format }
}

// ── 1. Naga validation of vsTile + all 5 tiled buckets (day/night, f16/f32, exact/no-discard) ──
test('naga validates vsTile and all 5 tiled bucket entry points across day/night and f16/f32', () => {
  const naga = [process.env.NAGA, join(homedir(), '.cargo/bin/naga')].find((p) => p && existsSync(p)) ?? 'naga'
  assert.equal(spawnSync(naga, ['--version']).status, 0, 'expected naga at $NAGA, ~/.cargo/bin/naga, or on PATH')

  const src = shade()
  const vsTileFn = extractWgslFn(src, 'vsTile')
  assert.equal((vsTileFn.match(/\breturn\b/g) ?? []).length, 1, 'vsTile stays single-exit')
  assert.match(vsTileFn, new RegExp(`arrayLength\\(&shadeTileLists\\)\\s*\\/\\s*${SHADE_TILE_BUCKETS}u`))
  assert.match(vsTileFn, /g\.res\.x\s*>\s*0\.0\s*&&\s*g\.res\.y\s*>\s*0\.0/)
  assert.match(vsTileFn, /select\(ndcX0,\s*ndcX1,\s*isRight\)/)
  assert.match(vsTileFn, /select\(ndcY0,\s*ndcY1,\s*isBottom\)/)
  assert.doesNotMatch(vsTileFn, /\b(?:let|var)\s+(?:patch|half|far|filter|sample|cast|pass|from)\s*[:=]/)
  assert.ok(src.includes('@vertex fn vs('), 'full-screen monolith vs stays intact alongside vsTile')
  assert.ok(src.includes('@group(0) @binding(11) var<storage, read> shadeTileLists: array<u32>;'))

  const dayOn = ['USE_GTAO', 'USE_GI', 'SPLIT_REFL', 'USE_VOL_CLOUDS', 'USE_BRICK_SURFACE', 'USE_GROUND_TRAILS', 'USE_FOLIAGE_SHADE']
  const times = { day: dayOn, night: [...dayOn, 'NIGHT', 'USE_CLUSTER_LIGHTS', 'USE_CLUSTER_GOBO', 'USE_RESTIR', 'LOCAL_OCCLUDE'] }
  const dir = mkdtempSync(join(tmpdir(), 'shade-class-pipelines-naga-'))
  const accept = (name, wgsl, ...out) => {
    const file = join(dir, `${name}.wgsl`)
    writeFileSync(file, wgsl)
    const got = spawnSync(naga, [file, ...out.map((o) => join(dir, o))], { encoding: 'utf8' })
    assert.equal(got.status, 0, `${name}:\n${got.stderr || got.stdout}`)
  }
  try {
    for (const f16 of [false, true]) {
      const mod = shade({ f16 })
      accept(`raw-${f16 ? 'f16' : 'f32'}`, mod)
      for (const [time, on] of Object.entries(times)) {
        for (let bucket = 0; bucket < SHADE_TILE_BUCKETS; bucket++) {
          const tiledConsts = shadeTiledClassConstants(bucket)
          const set = {
            ...Object.fromEntries(Object.entries(tiledConsts).map(([k, v]) => [k, k === 'CLASS' || k === 'TILE_BUCKET' ? `${v}u` : (v ? 'true' : 'false')])),
            TILE_BUCKET: `${bucket}u`,
            ...Object.fromEntries(on.map((name) => [name, 'true'])),
          }
          const wgsl = mod.replace(/override (\w+): (\w+) = ([^;]+);/g, (_, name, type, value) => `const ${name}: ${type} = ${set[name] ?? value};`)
          accept(`tiled-${f16 ? 'f16' : 'f32'}-${time}-b${bucket}`, wgsl, 'out.spv')
        }
      }
    }
    accept('plain-walls', shade({ surveyedWalls: false }))
    accept('probe', shade({ probe: true }))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ── 2. Exact NDC / UV / pixel coverage parity of vsTile vs full-screen vs ──
test('vsTile covers every pixel exactly once (including partial edge tiles like 3384x1289) with bit-identical shared edges', () => {
  // Helper: evaluate WebGPU top-left rasterization for one triangle in framebuffer space.
  const edgeFn = (ax, ay, bx, by, px, py) => (bx - ax) * (py - ay) - (by - ay) * (px - ax)
  const isTopLeft = (ax, ay, bx, by) => (ay === by && bx < ax) || by < ay
  const triCovers = (a, b, c, px, py) => {
    const e0 = edgeFn(a[0], a[1], b[0], b[1], px, py)
    const e1 = edgeFn(b[0], b[1], c[0], c[1], px, py)
    const e2 = edgeFn(c[0], c[1], a[0], a[1], px, py)
    const ok0 = e0 > 0 || (e0 === 0 && isTopLeft(a[0], a[1], b[0], b[1]))
    const ok1 = e1 > 0 || (e1 === 0 && isTopLeft(b[0], b[1], c[0], c[1]))
    const ok2 = e2 > 0 || (e2 === 0 && isTopLeft(c[0], c[1], a[0], a[1]))
    return ok0 && ok1 && ok2
  }
  const ndcToFb = ([nx, ny], w, h) => [(nx + 1) * 0.5 * w, (1 - ny) * 0.5 * h]

  // Verify exact full-rasterization coverage across tricky small + partial-edge dimensions.
  for (const [w, h] of [[1, 1], [15, 17], [16, 16], [17, 33], [81, 17], [65, 49]]) {
    const [tilesX, tilesY] = shadeTileGrid(w, h)
    const hits = new Uint8Array(w * h)
    for (let ty = 0; ty < tilesY; ty++) {
      for (let tx = 0; tx < tilesX; tx++) {
        const quad = shadeTileNdcQuad(tx, ty, w, h)
        assert.ok(quad, `tile (${tx},${ty}) in ${w}x${h}`)
        const fb = quad.vertices.map((v) => ndcToFb(v, w, h))
        // Check vertices stay inside clip bounds [-1, 1] and z = 0.5, w = 1.
        for (const [nx, ny, nz, nw] of quad.vertices) {
          assert.ok(nx >= -1 && nx <= 1, `ndcX=${nx}`)
          assert.ok(ny >= -1 && ny <= 1, `ndcY=${ny}`)
          assert.equal(nz, 0.5)
          assert.equal(nw, 1.0)
        }
        // Check shared border bit-identity with right and bottom neighbours.
        if (tx + 1 < tilesX) {
          const right = shadeTileNdcQuad(tx + 1, ty, w, h)
          assert.equal(quad.ndc[2], right.ndc[0], `bit-identical vertical edge between (${tx},${ty}) and (${tx + 1},${ty})`)
        }
        if (ty + 1 < tilesY) {
          const below = shadeTileNdcQuad(tx, ty + 1, w, h)
          assert.equal(quad.ndc[3], below.ndc[1], `bit-identical horizontal edge between (${tx},${ty}) and (${tx},${ty + 1})`)
        }
        const [x0, y0, x1, y1] = quad.px
        for (let py = Math.max(0, y0 - 1); py < Math.min(h, y1 + 1); py++) {
          for (let px = Math.max(0, x0 - 1); px < Math.min(w, x1 + 1); px++) {
            const cx = px + 0.5, cy = py + 0.5
            const in0 = triCovers(fb[0], fb[1], fb[2], cx, cy)
            const in1 = triCovers(fb[3], fb[4], fb[5], cx, cy)
            assert.ok(!(in0 && in1), `shared quad diagonal must not double-cover pixel (${px},${py})`)
            const insideTile = px >= x0 && px < x1 && py >= y0 && py < y1
            assert.equal(in0 || in1, insideTile, `tile (${tx},${ty}) coverage mismatch at (${px},${py}) in ${w}x${h}`)
            if (in0 || in1) hits[py * w + px]++
          }
        }
      }
    }
    for (let i = 0; i < hits.length; i++) {
      assert.equal(hits[i], 1, `pixel ${i} in ${w}x${h} covered ${hits[i]} times (expected 1)`)
    }
  }

  // Exact partial-edge check at ultrawide 3384 x 1289 (3384 % 16 = 8, 1289 % 16 = 9).
  const [uw, uh] = [3384, 1289]
  const [uTx, uTy] = shadeTileGrid(uw, uh)
  assert.deepEqual([uTx, uTy], [212, 81])
  const corner = shadeTileNdcQuad(uTx - 1, uTy - 1, uw, uh)
  assert.deepEqual(corner.px, [3376, 1280, 3384, 1289])
  assert.equal(corner.ndc[2], 1.0, 'rightmost partial tile reaches NDC x = +1.0')
  assert.equal(corner.ndc[3], -1.0, 'bottommost partial tile reaches NDC y = -1.0')
  assert.equal(shadeTileNdcQuad(0, 0, uw, uh).ndc[0], -1.0, 'top-left tile starts at NDC x = -1.0')
  assert.equal(shadeTileNdcQuad(0, 0, uw, uh).ndc[1], 1.0, 'top-left tile starts at NDC y = +1.0')

  // Dynamic-resolution shrink inside a larger grow-only tileListsBuf (`maxTiles` from 3384x1289, drawn at 1692x645).
  const growMaxTiles = uTx * uTy
  const shrunkLists = new Uint32Array(SHADE_TILE_BUCKETS * growMaxTiles)
  const [sw, sh] = [1692, 645]
  const [sTx, sTy] = shadeTileGrid(sw, sh)
  const testTile = [sTx - 3, sTy - 1]
  shrunkLists[CLASS_WALL * growMaxTiles + 3] = packShadeTileSpan(testTile[0], 3, testTile[1])
  const expectedQuad = shadeTileSpanNdcQuad(testTile[0], 3, testTile[1], sw, sh)
  for (let vid = 0; vid < SHADE_TILE_DRAW_VERTICES; vid++) {
    assert.deepEqual(
      shadeTileVertexNdc(vid, 3, shrunkLists, CLASS_WALL, sw, sh),
      expectedQuad.vertices[vid],
      `dynamic-res shrunk span lookup matches bucketStride = arrayLength/5 at vid=${vid}`,
    )
  }

  // Inactive 4-byte dummy buffer safely clips offscreen.
  assert.deepEqual(shadeTileVertexNdc(0, 0, new Uint32Array(1), CLASS_SKY, sw, sh), [2, 2, 0.5, 1])

  // Verify end-to-end classification + vsTile lookup covers every pixel in a mixed-class 37 x 25 viewport.
  const mw = 37, mh = 25, HIT = 1 << 23
  const vis0W = new Uint32Array(mw * mh)
  for (let y = 0; y < mh; y++) for (let x = 0; x < mw; x++) {
    // Tile (0,0) pure sky, (1,0) pure ground (asphalt=6), (2,0) pure wall (brick=8), (0,1) pure soft (grass=3), (1,1) mixed -> fallback 0.
    const tx = x >> 4, ty = y >> 4
    vis0W[y * mw + x] = ty === 0 && tx === 0 ? 0
      : ty === 0 && tx === 1 ? (HIT | 6)
      : ty === 0 && tx === 2 ? (HIT | 8)
      : ty === 1 && tx === 0 ? (HIT | 3)
      : (x & 1) ? (HIT | 6) : (HIT | 8)
  }
  const cls = classifyShadeTiles16(vis0W, null, mw, mh, true)
  const covered = new Uint8Array(mw * mh)
  for (let bucket = 0; bucket < SHADE_TILE_BUCKETS; bucket++) {
    const count = cls.counts[bucket]
    for (let iid = 0; iid < count; iid++) {
      const verts = Array.from({ length: 6 }, (_, vid) => shadeTileVertexNdc(vid, iid, cls.lists, bucket, mw, mh))
      const fb = verts.map((v) => ndcToFb(v, mw, mh))
      for (let py = 0; py < mh; py++) for (let px = 0; px < mw; px++) {
        if (triCovers(fb[0], fb[1], fb[2], px + 0.5, py + 0.5) || triCovers(fb[3], fb[4], fb[5], px + 0.5, py + 0.5)) {
          covered[py * mw + px]++
        }
      }
    }
  }
  assert.ok(covered.every((c) => c === 1), 'union of all 5 disjoint buckets covers every pixel in 37x25 exactly once')
})

// ── 3. Boot +0, loader +0, takesUpgrades gate, warmPhase: 'upgrade', atomic readiness, <= 2 variant cap, telemetry ──
test('tiled class pipelines add +0 boot/+0 loader compiles, respect takesUpgrades, warm atomically as upgrade, and cap at <= 2 variants', async () => {
  // 3a. With takesUpgrades = false (upgrades: false), 0 tiled class pipelines are ever created.
  let baselineBootPhaseCount = 0
  let baselineFirst5mPhaseCount = 0
  {
    const stub = makeStubDevice()
    initPipelineRegistry(stub.device, { activeTier: 'high', mode: 'play', upgrades: false })
    const m = await marcher(stub.device, 'rg11b10ufloat', makeFakeWorld(stub.device), false, true, [320, 180], {
      deferNonCritical: true, bootMirrors: true, clusterExpected: true, gtao: true, gi: false,
      sparseVis: true, splitRefl: true, tileLists: true, fastShade: false, phone: false,
    })
    m.warmSecondary()
    await m.whenWarm()
    markLoaderDismissed(stub.device)
    const snap = getPipelineRegistrySnapshot(stub.device)
    baselineBootPhaseCount = snap.byPhase.boot
    baselineFirst5mPhaseCount = snap.byPhase.first5m
    m.draw(stub.device.createCommandEncoder(), makeTarget(stub.device), sampleView, SHADOWS | MIRRORS, 1)
    assert.equal(stub.renderCreates.filter((p) => p.desc?.vertex?.entryPoint === 'vsTile').length, 0, 'takesUpgrades=false compiles 0 tiled pipelines')
    assert.equal(m.classPipelinesReady(), null)
    assert.equal(m.liveClassVariants.length, 0)
    assert.equal(m.classCompileMs, null)
    m.destroy()
  }

  // 3b. With takesUpgrades = true, boot = +0, loader = +0, upgrade-only warming, atomic 5-pipeline readiness, telemetry, zero draw change.
  {
    const stub = makeStubDevice({ holdTiledPipelines: true })
    initPipelineRegistry(stub.device, { activeTier: 'high', mode: 'play', upgrades: true, maxConcurrentCompiles: 4, maxHeavyCompiles: 4 })
    const m = await marcher(stub.device, 'rg11b10ufloat', makeFakeWorld(stub.device), false, true, [320, 180], {
      deferNonCritical: true, bootMirrors: true, clusterExpected: true, restirExpected: false, gtao: true, gi: false,
      sparseVis: true, splitRefl: true, tileLists: true, fastShade: false, phone: false,
    })
    const bootTiled = stub.renderCreates.filter((p) => p.desc?.vertex?.entryPoint === 'vsTile')
    assert.equal(bootTiled.length, 0, '+0 tiled class pipelines during bootPipelines()')
    assert.equal(getPipelineRegistrySnapshot(stub.device).byPhase.upgrade, 0, '+0 upgrade pipelines at boot')
    assert.equal(m.classPipelinesReady(), null)

    // Verify 4-byte dummy buffer is bound at @group(0) @binding(11) when tileListsBuf is not yet allocated.
    const dummyBuf = stub.buffers.find((b) => b.label === 'march-shade-tile-lists-dummy')
    assert.ok(dummyBuf && dummyBuf.size === 4, '4-byte dummy tileLists buffer allocated for shared shadeBind0')
    const initialShadeBg0 = stub.bindGroups.find((bg) => bg.entries.some((e) => e.binding === 11))
    assert.ok(initialShadeBg0, 'shadeBind0 binds @group(0) @binding(11)')
    assert.equal(initialShadeBg0.entries.find((e) => e.binding === 11).resource.buffer, dummyBuf)

    // Warm secondary behind the loader: whenWarm() MUST NOT wait for upgrade tiled class pipelines!
    m.warmSecondary()
    await m.whenWarm()
    assert.ok(m.liveClassVariants.length >= 1 && m.liveClassVariants.length <= MAX_LIVE_CLASS_VARIANTS, `live variants capped at <= 2 (got ${m.liveClassVariants.length})`)
    assert.ok(stub.heldTiled.length > 0 && stub.heldTiled.length <= MAX_LIVE_CLASS_VARIANTS * SHADE_TILE_BUCKETS, `queued tiled pipelines <= 10 (got ${stub.heldTiled.length})`)

    // Dismiss loader BEFORE resolving the held upgrade pipelines: inFlightAtDismiss excludes upgrades!
    markLoaderDismissed(stub.device)
    const snapAtDismiss = getPipelineRegistrySnapshot(stub.device)
    assert.equal(snapAtDismiss.inFlightAtDismiss, 0, '+0 loader in-flight compiles from tiled class pipelines')
    assert.ok(snapAtDismiss.byPhase.boot <= baselineBootPhaseCount, `+0 boot pipelines added (got ${snapAtDismiss.byPhase.boot} vs baseline ${baselineBootPhaseCount})`)
    assert.equal(snapAtDismiss.byPhase.first5m, baselineFirst5mPhaseCount, `+0 first5m/loader pipelines added (got ${snapAtDismiss.byPhase.first5m} vs baseline ${baselineFirst5mPhaseCount})`)
    assert.equal(stub.renderCreates.filter((p) => p.desc?.vertex?.entryPoint === 'vsTile').length, stub.heldTiled.length, 'all tiled pipelines are strictly upgrade-held, never boot/first5m')

    // Draw a frame before tiled pipelines finish: MUST draw via full-screen monolith (vs, draw(3)), never drawIndirect.
    const target = makeTarget(stub.device)
    m.draw(stub.device.createCommandEncoder(), target, sampleView, SHADOWS | MIRRORS, 1)
    const activeKey = m.shadeDrawn.requestedKey
    assert.ok(m.liveClassVariants.includes(activeKey), `active shade key ${activeKey} is in liveClassVariants ${JSON.stringify(m.liveClassVariants)}`)
    const shadeDraws = stub.renderDraws.filter((d) => d.pipeline.startsWith('march'))
    assert.ok(shadeDraws.length >= 1 && shadeDraws.every((d) => d.kind === 'draw' && d.vertexCount === 3 && d.entryPoint === 'vs'), 'draws full-screen monolith vs while class pipelines are warming')
    assert.equal(m.shadeDrawn.tiled, false, 'shadeDrawn.tiled is false before all 5 class pipelines are ready')

    // Verify atomic readiness and descriptor layout/constants across all 6 buckets for the active day variant.
    // With maxConcurrentCompiles = 4, buckets 0..3 start first while buckets 4..5 wait in pipeline-registry's bounded queue!
    const monolithPipe = stub.renderCreates.find((p) => p.desc?.vertex?.entryPoint === 'vs')
    const seenActive = new Map()
    const collectActive = () => {
      for (const h of stub.heldTiled) {
        if (h.desc.fragment.constants.NIGHT === 0) seenActive.set(h.bucket, h)
      }
    }
    collectActive()
    assert.equal(seenActive.size, 4, 'first 4 day buckets occupy the 4 concurrent slots while buckets 4..5 queue')
    // Resolve buckets 0..3 -> buckets 4..5 start in flight, and classPipelinesReady MUST STILL return null (4/6)!
    for (let b = 0; b < 4; b++) seenActive.get(b).resolve()
    await new Promise((r) => setTimeout(r, 15))
    collectActive()
    assert.equal(seenActive.size, SHADE_TILE_BUCKETS, 'all 6 buckets for active day variant entered compilation')
    assert.equal(m.classPipelinesReady(activeKey), null, 'classPipelinesReady returns null when only 4/6 buckets are compiled')
    for (let b = 0; b < SHADE_TILE_BUCKETS; b++) {
      const h = seenActive.get(b)
      const exp = shadeTiledClassConstants(b)
      assert.ok(h, `bucket ${b} (${SHADE_TILE_BUCKET_NAMES[b]}) present`)
      assert.equal(h.desc.layout, monolithPipe.desc.layout, `bucket ${b} shares exact PipelineLayout with monolith`)
      assert.equal(h.desc.vertex.entryPoint, 'vsTile')
      assert.equal(h.desc.vertex.constants.TILE_BUCKET, b)
      for (const [k, v] of Object.entries(exp)) assert.equal(h.desc.fragment.constants[k], v, `bucket ${b} fragment constant ${k}`)
    }

    // Resolve remaining buckets and drain any queued neighbour buckets cleanly.
    for (let pass = 0; pass < 8 && getPipelineRegistrySnapshot(stub.device).upgradesPending > 0; pass++) {
      for (const h of stub.heldTiled) h.resolve()
      await new Promise((r) => setTimeout(r, 15))
    }

    const readySet = m.classPipelinesReady(activeKey)
    assert.ok(readySet && readySet.length === SHADE_TILE_BUCKETS, 'classPipelinesReady returns all 6 pipelines once all 6 complete')
    assert.equal(m.classPipelinesReady(), readySet, 'defaulting variantKey returns the active variant set')

    // Verify telemetry recorded 6 bucket timings + total + wall.
    const stats = m.classCompileMs
    assert.ok(stats && stats.buckets.length === SHADE_TILE_BUCKETS, 'classCompileMs records 6 bucket timings')
    assert.ok(stats.buckets.every((ms) => typeof ms === 'number' && Number.isFinite(ms) && ms >= 0))
    assert.ok(typeof stats.total === 'number' && Number.isFinite(stats.total) && stats.total >= 0)
    assert.ok(typeof stats.wall === 'number' && Number.isFinite(stats.wall) && stats.wall >= 0)
    assert.ok(stats.byVariant[activeKey], 'classCompileMs.byVariant includes activeKey')

    // Verify zero late compiles and zero play compiles from upgrade-warmed tiled class pipelines.
    const snapDone = getPipelineRegistrySnapshot(stub.device)
    assert.equal(snapDone.latePipelineCompiles, 0, '0 latePipelineCompiles from tiled class upgrades')
    assert.equal(snapDone.playCompilesStarted, 0, '0 playCompilesStarted from tiled class upgrades')
    assert.equal(snapDone.upgradesPending, 0, 'upgradesPending drained to 0')
    assert.ok(snapDone.byPhase.upgrade >= 5, `tiled class pipelines recorded under upgrade phase (got ${snapDone.byPhase.upgrade})`)

    // Drawing after all 5 are ready switches seamlessly to 5x drawIndirect(tileArgsBuf, b * 16) in S7b!
    const beforeDraws = stub.renderDraws.length
    m.draw(stub.device.createCommandEncoder(), target, sampleView, SHADOWS | MIRRORS, 2)
    const afterDraws = stub.renderDraws.slice(beforeDraws).filter((d) => d.pipeline.startsWith('march'))
    assert.equal(afterDraws.length, SHADE_TILE_BUCKETS, 'S7b emits 5 tiled indirect draws once all 5 class pipelines are ready')
    for (let b = 0; b < SHADE_TILE_BUCKETS; b++) {
      assert.equal(afterDraws[b].kind, 'drawIndirect', `bucket ${b} uses drawIndirect`)
      assert.equal(afterDraws[b].entryPoint, 'vsTile', `bucket ${b} uses vsTile`)
      assert.equal(afterDraws[b].buf, m.tileArgsBuf, `bucket ${b} reads m.tileArgsBuf`)
      assert.equal(afterDraws[b].offset, b * SHADE_TILE_ARGS_STRIDE_BYTES, `bucket ${b} offset is ${b * 16}`)
    }
    assert.equal(m.shadeDrawn.tiled, true, 'shadeDrawn.tiled is true when 5-bucket tiled indirect draw ran')

    // Setting classShade ablation falls back cleanly to monolith draw(3) without recompiling.
    const beforeFallback = stub.renderDraws.length
    m.ablate = new Set([SHADE_CLASS_OFF])
    m.draw(stub.device.createCommandEncoder(), target, sampleView, SHADOWS | MIRRORS, 3)
    const fallbackDraws = stub.renderDraws.slice(beforeFallback).filter((d) => d.pipeline.startsWith('march'))
    assert.equal(fallbackDraws.length, 1)
    assert.equal(fallbackDraws[0].kind, 'draw')
    assert.equal(fallbackDraws[0].vertexCount, 3)
    assert.equal(fallbackDraws[0].entryPoint, 'vs')
    assert.equal(m.shadeDrawn.tiled, false, 'shadeDrawn.tiled is false when classShade is ablated')
    m.ablate = null

    // Reshade clears live class variants and compile telemetry.
    await m.reshade((wgsl) => wgsl)
    assert.equal(m.liveClassVariants.length, 0, 'reshade clears cached tiled class variants')
    assert.equal(m.classCompileMs, null, 'reshade clears classCompileMs telemetry')
    assert.equal(m.shadeDrawn.tiled, false, 'reshade resets shadeDrawn.tiled')
    m.destroy()
  }

  // 3c. Strict <= 2 live variant cap (<= 10 pipelines) even across many distinct variant switches behind the loader.
  {
    const stub = makeStubDevice()
    initPipelineRegistry(stub.device, { activeTier: 'high', mode: 'play', upgrades: true, maxConcurrentCompiles: 8, maxHeavyCompiles: 8 })
    const m = await marcher(stub.device, 'rg11b10ufloat', makeFakeWorld(stub.device), false, true, [320, 180], {
      deferNonCritical: true, bootMirrors: true, clusterExpected: true, gtao: true, gi: false,
      sparseVis: true, splitRefl: true, tileLists: true, fastShade: false, phone: false,
    })
    m.warmSecondary()
    await m.whenWarm()
    const target = makeTarget(stub.device)
    // Exercise 4 distinct variant configurations (clear day, foggy day, caustics day, night foggy) while takesUpgrades is true.
    m.draw(stub.device.createCommandEncoder(), target, sampleView, SHADOWS | MIRRORS, 1)
    assert.ok(m.liveClassVariants.length <= MAX_LIVE_CLASS_VARIANTS)
    m.fog = 0.5
    m.draw(stub.device.createCommandEncoder(), target, sampleView, SHADOWS | MIRRORS, 2)
    assert.ok(m.liveClassVariants.length <= MAX_LIVE_CLASS_VARIANTS, `after foggy day: <= 2 live variants (got ${m.liveClassVariants.length})`)
    m.setWaterCaustics(true)
    m.draw(stub.device.createCommandEncoder(), target, sampleView, SHADOWS | MIRRORS, 3)
    assert.ok(m.liveClassVariants.length <= MAX_LIVE_CLASS_VARIANTS, `after caustics day: <= 2 live variants (got ${m.liveClassVariants.length})`)
    m.light([0, -0.3, 0.95], 0, 1)
    m.draw(stub.device.createCommandEncoder(), target, sampleView, SHADOWS | MIRRORS, 4)
    assert.ok(m.liveClassVariants.length <= MAX_LIVE_CLASS_VARIANTS, `after foggy night: <= 2 live variants (got ${m.liveClassVariants.length})`)
    await new Promise((r) => setTimeout(r, 25))
    assert.ok(m.liveClassVariants.length <= MAX_LIVE_CLASS_VARIANTS, `settled liveClassVariants <= 2 (got ${m.liveClassVariants.length})`)
    const totalReadyPipes = m.liveClassVariants.reduce((n, k) => n + (m.classPipelinesReady(k)?.length ?? 0), 0)
    assert.ok(totalReadyPipes <= MAX_LIVE_CLASS_VARIANTS * SHADE_TILE_BUCKETS, `at most 10 tiled pipelines live (got ${totalReadyPipes})`)
    m.destroy()
  }
})

// ── 4. Governor shed-step audit: giOff and restirOff NEVER switch the shade key or trigger mid-play compiles ──
test('governor shed steps giOff and restirOff keep the active shade pipeline key constant and trigger 0 mid-play compiles', async () => {
  const stub = makeStubDevice()
  initPipelineRegistry(stub.device, { activeTier: 'high', mode: 'play', upgrades: false })
  const m = await marcher(stub.device, 'rg11b10ufloat', makeFakeWorld(stub.device), false, true, [320, 180], {
    deferNonCritical: true, bootMirrors: true, clusterExpected: true, restirExpected: true,
    gtao: true, gi: true, sparseVis: true, splitRefl: true, tileLists: true, fastShade: false, phone: false,
  })
  await m.localLights.initClustered()
  const dummyView = stub.device.createTexture({ label: 'gi-out', size: [160, 90], format: 'rgba16float', usage: GPUTextureUsage.TEXTURE_BINDING }).createView()
  const dummyRestirTex = stub.device.createTexture({ label: 'restir-out', size: [160, 90], format: 'rgba16float', usage: GPUTextureUsage.TEXTURE_BINDING })
  let giDispatches = 0
  let restirDispatches = 0
  m.setExternalPasses({
    gi: {
      lit: true,
      giView: dummyView,
      inject() {},
      traceAndDenoise() { giDispatches++; return dummyView },
      reset() {},
      destroy() {},
    },
    restir: {
      outputTexture: dummyRestirTex,
      specOutputTexture: dummyRestirTex,
      dispatch() { restirDispatches++; return dummyRestirTex.createView() },
      reset() {},
      destroy() {},
    },
  })
  m.warmSecondary()
  await m.whenWarm()
  await m.warmClusterShade()

  const target = makeTarget(stub.device)
  const readShadeExtra = () => new Float32Array(stub.writtenBuffers.get(m.shadeExtra).buffer.slice(0))

  // Seed one active clustered night street lamp so ReSTIR is live at night.
  const seedNightLights = () => {
    m.light([0, -0.3, 0.95], 0, 1)
    m.localLights.clear()
    m.localLights.beginFrame(sampleView, 0, 0, 0, 'high', 1.0, 0.0)
    m.localLights.addStreetLamps(new Float32Array([120, 42, 100]), undefined, 1, false)
    m.localLights.finishFrame()
    m.localLights.dispatchCluster(stub.device.createCommandEncoder(), sampleView, 320 / 180)
  }

  // Warm both day (GI) and night (GI + ReSTIR) before dismissing the loader.
  m.light([0.3, 0.9, 0.3], 1, 0)
  m.draw(stub.device.createCommandEncoder(), target, sampleView, SHADOWS | MIRRORS, 1, undefined, undefined, undefined, { giActive: true })
  await m.whenWarm()
  m.draw(stub.device.createCommandEncoder(), target, sampleView, SHADOWS | MIRRORS, 2, undefined, undefined, undefined, { giActive: true })
  const dayKey = m.shadeDrawn.key
  assert.equal(m.shadeDrawn.wanted, true, 'daytime GI variant ready before dismiss')
  assert.equal(m.giRan, true, 'GI ran on un-shed daytime frame')

  seedNightLights()
  m.draw(stub.device.createCommandEncoder(), target, sampleView, SHADOWS | MIRRORS, 3, undefined, undefined, undefined, {
    clusterActive: true, giActive: true, restirActive: true,
  })
  await m.whenWarm()
  m.draw(stub.device.createCommandEncoder(), target, sampleView, SHADOWS | MIRRORS, 4, undefined, undefined, undefined, {
    clusterActive: true, giActive: true, restirActive: true,
  })
  const nightKey = m.shadeDrawn.key
  assert.equal(m.shadeDrawn.wanted, true, 'night GI+ReSTIR variant ready before dismiss')
  assert.equal(m.giRan, true, 'GI ran on un-shed night frame')
  assert.equal(m.restirRan, true, 'ReSTIR ran on un-shed night frame')
  assert.ok(readShadeExtra()[46] > 0 && readShadeExtra()[47] === 1, 'un-shed night sets moonshotInfo.zw > 0')

  markLoaderDismissed(stub.device)
  const snapBefore = getPipelineRegistrySnapshot(stub.device)
  const giBefore = giDispatches
  const restirBefore = restirDispatches

  // Step 1: Shed `restirOff` at night (restirActive=false, skipRestir=true).
  seedNightLights()
  m.draw(stub.device.createCommandEncoder(), target, sampleView, SHADOWS | MIRRORS, 5, undefined, undefined, undefined, {
    clusterActive: true, giActive: true, restirActive: false, skipRestir: true,
  })
  assert.equal(m.shadeDrawn.key, nightKey, 'restirOff does NOT change the active night shade pipeline key')
  assert.equal(m.shadeDrawn.wanted, true, 'restirOff draws the exact requested shade key')
  assert.equal(m.restirRan, false, 'restirOff skips ReSTIR dispatch')
  assert.equal(restirDispatches, restirBefore, 'ReSTIR compute dispatch count unchanged')
  assert.equal(m.giRan, true, 'GI still runs when only restirOff is shed')
  assert.equal(readShadeExtra()[47], 0, 'restirOff zeroes moonshotInfo.w so litPrimary falls through to clustered local lights')

  // Step 2: Shed BOTH `restirOff` and `giOff` at night (giActive=false, skipGi=true, restirActive=false, skipRestir=true).
  const giBeforeBoth = giDispatches
  seedNightLights()
  m.draw(stub.device.createCommandEncoder(), target, sampleView, SHADOWS | MIRRORS, 6, undefined, undefined, undefined, {
    clusterActive: true, giActive: false, skipGi: true, restirActive: false, skipRestir: true,
  })
  assert.equal(m.shadeDrawn.key, nightKey, 'giOff+restirOff does NOT change the active night shade pipeline key')
  assert.equal(m.shadeDrawn.wanted, true)
  assert.equal(m.giRan, false, 'giOff skips GI dispatch')
  assert.equal(m.restirRan, false, 'restirOff skips ReSTIR dispatch')
  assert.equal(giDispatches, giBeforeBoth, 'GI compute dispatch count unchanged under giOff')
  assert.equal(readShadeExtra()[46], 0, 'giOff zeroes moonshotInfo.z')
  assert.equal(readShadeExtra()[47], 0, 'restirOff zeroes moonshotInfo.w')

  // Step 3: Restore both at night.
  seedNightLights()
  m.draw(stub.device.createCommandEncoder(), target, sampleView, SHADOWS | MIRRORS, 7, undefined, undefined, undefined, {
    clusterActive: true, giActive: true, restirActive: true, skipGi: false, skipRestir: false,
  })
  assert.equal(m.shadeDrawn.key, nightKey, 'restoring GI+ReSTIR keeps the exact same night shade key')
  assert.equal(m.giRan, true)
  assert.equal(m.restirRan, true)

  // Step 4: Shed `giOff` by day (giActive=false, skipGi=true).
  m.light([0.3, 0.9, 0.3], 1, 0)
  m.localLights.clear()
  m.localLights.beginFrame(sampleView, 0, 0, 0, 'high', 1.0, 0.0)
  m.localLights.finishFrame()
  m.draw(stub.device.createCommandEncoder(), target, sampleView, SHADOWS | MIRRORS, 8, undefined, undefined, undefined, {
    giActive: false, skipGi: true,
  })
  assert.equal(m.shadeDrawn.key, dayKey, 'giOff does NOT change the active daytime shade pipeline key')
  assert.equal(m.shadeDrawn.wanted, true)
  assert.equal(m.giRan, false)
  assert.equal(readShadeExtra()[46], 0)

  // Assert ZERO mid-play compiles across all shed/restore transitions!
  await m.whenWarm()
  const snapAfter = getPipelineRegistrySnapshot(stub.device)
  assert.equal(snapAfter.latePipelineCompiles, snapBefore.latePipelineCompiles, '0 latePipelineCompiles across giOff/restirOff transitions')
  assert.equal(snapAfter.playCompilesStarted, snapBefore.playCompilesStarted, '0 playCompilesStarted across giOff/restirOff transitions')

  // Also verify WGSL ReSTIR fallback to clustered local lights when restirOff zeroes moonshotInfo.w.
  const litPrimarySrc = readFileSync(new URL('../page/march-shade/lit-primary.ts', import.meta.url), 'utf8')
  assert.match(litPrimarySrc, /if\s*\(USE_RESTIR\s*&&\s*shadeExtra\.moonshotInfo\.w\s*>\s*0\.5\s*&&\s*!bwSmooth\)/, 'litPrimary falls through to evalClusteredLocalLights when restirOff zeroes moonshotInfo.w')

  m.destroy()
})

// ── 4b. By day a shop's lamps put only the tiles they reach on the night set (#2855) ──
test('daytime lamps: the day set draws the unlit tiles, the night set the lit ones, and every other frame is as it was', async () => {
  const stub = makeStubDevice()
  initPipelineRegistry(stub.device, { activeTier: 'high', mode: 'play', upgrades: true, maxConcurrentCompiles: 16, maxHeavyCompiles: 16 })
  const m = await marcher(stub.device, 'rg11b10ufloat', makeFakeWorld(stub.device), false, true, [320, 180], {
    deferNonCritical: true, bootMirrors: true, clusterExpected: true, restirExpected: false,
    gtao: true, gi: false, sparseVis: true, splitRefl: true, tileLists: true, fastShade: false, phone: false,
  })
  await m.localLights.initClustered()
  m.warmSecondary()
  await m.whenWarm()
  await m.warmClusterShade()
  const target = makeTarget(stub.device)
  let t = 0
  const frame = (day, dark, lamps, ablate = null, screenUp = 0) => {
    m.light(day > 0.5 ? [0.3, 0.9, 0.3] : [0, -0.3, 0.95], day, dark)
    m.ablate = ablate && new Set([ablate])
    m.screen.up = screenUp
    m.localLights.clear()
    m.localLights.beginFrame(sampleView, 0, 0, 0, 'high', 1.0, 0.0)
    if (lamps) m.localLights.addStreetLamps(new Float32Array([120, 42, 100]), undefined, 1, false)
    m.localLights.finishFrame()
    m.localLights.dispatchCluster(stub.device.createCommandEncoder(), sampleView, 320 / 180)
    stub.renderDraws.length = 0
    stub.computeDispatches.length = 0
    m.draw(stub.device.createCommandEncoder(), target, sampleView, SHADOWS | MIRRORS, ++t, undefined, undefined, undefined, { clusterActive: true })
    return {
      surface: stub.computeDispatches.filter((d) => d.pass === 'march-refl-classify').map((d) => `${d.pipeline} ${d.size.join('x')}`).slice(1),
      draws: stub.renderDraws.filter((d) => d.label === 'march-shade').map((d) => [/ night/.test(d.pipeline) ? 'night' : 'day', d.kind === 'draw' ? 'all' : d.offset / SHADE_TILE_ARGS_STRIDE_BYTES]),
    }
  }
  const settle = async (...args) => {
    for (let i = 0; i < 4; i++) { frame(...args); await m.whenWarm(); await new Promise((r) => setTimeout(r, 5)) }
    return frame(...args)
  }
  const every = [0, 1, 2, 3, 4, 5]
  const whole = (set) => every.map((b) => [set, b])

  const lit = await settle(1, 0, true)
  assert.equal(m.shadeDrawn.localLights, true, 'the lamps still ask for the night variant')
  assert.deepEqual(lit.surface, ['march-lamp-tiles 20x12x1', 'march-lamp-spans 1x1x1'], 'one workgroup a tile, then its rows, in place of cs_shade_tile_spans')
  assert.deepEqual(lit.draws, [...whole('day'), ...every.filter((b) => b !== CLASS_SKY).map((b) => ['night', b])])
  assert.equal(m.shadeDrawn.tiled && m.shadeDrawn.lampSplit, true)

  const asItWas = { surface: ['march-shade-tile-spans 1x1x1'] }
  assert.deepEqual(frame(1, 0, true, 'lampTiles'), { ...asItWas, draws: whole('night') }, "engine.off 'lampTiles' is the old frame")
  assert.equal(m.shadeDrawn.lampSplit, false)
  assert.deepEqual(frame(1, 0, true, null, 1), { ...asItWas, draws: whole('night') }, 'a picture on the windows lights any tile')
  assert.deepEqual(await settle(1, 0, false), { ...asItWas, draws: whole('day') }, 'no lamp: the day set alone')
  assert.deepEqual(await settle(0, 0, true), { ...asItWas, draws: whole('night') }, "at night the city's own lamps light any tile")
  m.destroy()
})

// ── 5. Regression: boot frames while GI/ReSTIR ramp up NEVER thrash or evict Wave 1's steady-state tiled pair ──
test('boot frames with transient useGi=false/useRestir=false (even after extGi/extRestir attach) do not evict Wave 1 or exceed 10 tiled compiles', async () => {
  const stub = makeStubDevice({ holdTiledPipelines: true })
  // Allow all 10 Wave-1 tiled compiles to enter createRenderPipelineAsync immediately behind the loader so any
  // spurious Wave-2/Wave-3 eviction & recompile is immediately visible in renderCreates.
  initPipelineRegistry(stub.device, {
    activeTier: 'ultra', mode: 'play', upgrades: true, maxConcurrentCompiles: 16, maxHeavyCompiles: 16,
  })
  const m = await marcher(stub.device, 'rg11b10ufloat', makeFakeWorld(stub.device), false, true, [320, 180], {
    deferNonCritical: true, bootMirrors: true, clusterExpected: true, restirExpected: true,
    gtao: true, gi: true, sparseVis: true, splitRefl: true, tileLists: true, fastShade: false, phone: false,
  })
  const tiledCreates = () => stub.renderCreates.filter((p) => p.desc?.vertex?.entryPoint === 'vsTile')
  assert.equal(tiledCreates().length, 0, '+0 tiled compiles at boot')

  // Wave 1: warmActiveShadeVariants (via warmSecondary) queues the exact steady-state Day+GI and Night+GI+ReSTIR pair.
  m.warmSecondary()
  await m.whenWarm()
  const wave1Keys = [...m.liveClassVariants]
  const wave1Expected = MAX_LIVE_CLASS_VARIANTS * SHADE_TILE_BUCKETS
  assert.equal(wave1Keys.length, MAX_LIVE_CLASS_VARIANTS, `Wave 1 queues 2 steady-state variants (got ${JSON.stringify(wave1Keys)})`)
  assert.equal(tiledCreates().length, wave1Expected, `Wave 1 queues exactly ${wave1Expected} tiled compiles (got ${tiledCreates().length})`)
  assert.ok(tiledCreates().every((p) => p.desc.fragment.constants.USE_GI === 1), `all ${wave1Expected} Wave 1 tiled compiles target USE_GI=1`)
  assert.equal(tiledCreates().filter((p) => p.desc.fragment.constants.NIGHT === 1 && p.desc.fragment.constants.USE_RESTIR === 1).length, SHADE_TILE_BUCKETS, 'Wave 1 night set targets USE_RESTIR=1')

  // Attach extGi + extRestir (exact verify-2733-live trigger where st.extGi is non-null before voxelizer/halfMaker/giActive are ready).
  const dummyGiView = stub.device.createTexture({ label: 'gi-out', size: [160, 90], format: 'rgba16float', usage: GPUTextureUsage.TEXTURE_BINDING }).createView()
  const dummyRestirTex = stub.device.createTexture({ label: 'restir-out', size: [160, 90], format: 'rgba16float', usage: GPUTextureUsage.TEXTURE_BINDING })
  m.setExternalPasses({
    gi: { lit: true, giView: dummyGiView, inject() {}, traceAndDenoise: () => dummyGiView, reset() {}, destroy() {} },
    restir: { outputTexture: dummyRestirTex, specOutputTexture: dummyRestirTex, dispatch: () => dummyRestirTex.createView(), reset() {}, destroy() {} },
  })
  await m.localLights.initClustered()
  await m.whenWarm()

  const target = makeTarget(stub.device, [320, 180], 'rg11b10ufloat')
  const seedNightLamp = () => {
    m.light([0, -0.3, 0.95], 0, 1)
    m.localLights.clear()
    m.localLights.beginFrame(sampleView, 0, 0, 0, 'high', 1.0, 0.0)
    m.localLights.addStreetLamps(new Float32Array([120, 42, 100]), undefined, 1, false)
    m.localLights.finishFrame()
    m.localLights.dispatchCluster(stub.device.createCommandEncoder(), sampleView, 320 / 180)
  }

  // Transient boot frames (Wave 2 trigger): st.giOn=true, st.extGi!=null, st.restirExpected=true, st.extRestir!=null,
  // while request.useGi / request.useRestir are still false!
  m.light([0.3, 0.9, 0.3], 1, 0)
  m.draw(stub.device.createCommandEncoder(), target, sampleView, SHADOWS | MIRRORS, 1, undefined, undefined, undefined, {
    giActive: false, restirActive: false,
  })
  assert.deepEqual(m.liveClassVariants, wave1Keys, 'day transient useGi=false frame must NOT evict Wave 1')
  assert.equal(tiledCreates().length, wave1Expected, 'day transient useGi=false frame triggers +0 tiled compiles')

  seedNightLamp()
  m.draw(stub.device.createCommandEncoder(), target, sampleView, SHADOWS | MIRRORS, 2, undefined, undefined, undefined, {
    clusterActive: true, giActive: false, restirActive: false,
  })
  assert.deepEqual(m.liveClassVariants, wave1Keys, 'night transient useGi=false/useRestir=false frame must NOT evict Wave 1')
  assert.equal(tiledCreates().length, wave1Expected, 'night transient useGi=false/useRestir=false frame triggers +0 tiled compiles')

  seedNightLamp()
  m.draw(stub.device.createCommandEncoder(), target, sampleView, SHADOWS | MIRRORS, 3, undefined, undefined, undefined, {
    clusterActive: true, giActive: true, restirActive: false,
  })
  assert.deepEqual(m.liveClassVariants, wave1Keys, 'night transient useRestir=false frame must NOT evict Wave 1')
  assert.equal(tiledCreates().length, wave1Expected, 'night transient useRestir=false frame triggers +0 tiled compiles')

  // Lighting finishes ramping up: request.useGi and request.useRestir flip to true (old Wave 3 trigger).
  m.light([0.3, 0.9, 0.3], 1, 0)
  m.localLights.clear()
  m.localLights.beginFrame(sampleView, 0, 0, 0, 'high', 1.0, 0.0)
  m.localLights.finishFrame()
  m.draw(stub.device.createCommandEncoder(), target, sampleView, SHADOWS | MIRRORS, 4, undefined, undefined, undefined, {
    giActive: true,
  })
  const steadyDayKey = m.shadeDrawn.requestedKey
  assert.ok(wave1Keys.includes(steadyDayKey), `steady-state day key ${steadyDayKey} matches Wave 1 (${JSON.stringify(wave1Keys)})`)

  seedNightLamp()
  m.draw(stub.device.createCommandEncoder(), target, sampleView, SHADOWS | MIRRORS, 5, undefined, undefined, undefined, {
    clusterActive: true, giActive: true, restirActive: true,
  })
  const steadyNightKey = m.shadeDrawn.requestedKey
  assert.ok(wave1Keys.includes(steadyNightKey), `steady-state night key ${steadyNightKey} matches Wave 1 (${JSON.stringify(wave1Keys)})`)

  // Resolve all Wave 1 promises: total tiled compiles across the entire boot sequence MUST stay <= 12 with 0 discards!
  assert.equal(tiledCreates().length, wave1Expected, `total tiled compiles across entire boot ramp-up sequence stays at ${wave1Expected} (0 evictions)`)
  for (const h of stub.heldTiled) h.resolve()
  await new Promise((r) => setTimeout(r, 25))
  assert.deepEqual(m.liveClassVariants, wave1Keys, 'Wave 1 pair remains intact after settlement')
  assert.equal(m.classPipelinesReady(steadyDayKey)?.length, SHADE_TILE_BUCKETS, 'Wave 1 steady-state day tiled set resolves 6/6')
  assert.equal(m.classPipelinesReady(steadyNightKey)?.length, SHADE_TILE_BUCKETS, 'Wave 1 steady-state night tiled set resolves 6/6')
  assert.equal(tiledCreates().length, wave1Expected, 'zero extra tiled compiles after settlement')

  // Genuine mode change 1: disabling GI/ReSTIR via applyQualityFlags (even with extGi/extRestir still attached) updates liveClassVariants cleanly (<= 2).
  m.applyQualityFlags({ gi: false, restir: false })
  assert.equal(m.liveClassVariants.length, MAX_LIVE_CLASS_VARIANTS, 'GI/ReSTIR toggle off keeps liveClassVariants capped at 2')
  assert.ok(m.liveClassVariants.every((k) => !wave1Keys.includes(k)), 'GI/ReSTIR toggle off replaces the old GI+ReSTIR keys cleanly')
  for (let pass = 0; pass < 4 && stub.heldTiled.length > 0; pass++) {
    for (const h of stub.heldTiled) h.resolve()
    await new Promise((r) => setTimeout(r, 15))
  }
  assert.equal(m.liveClassVariants.length, MAX_LIVE_CLASS_VARIANTS, 'liveClassVariants stays <= 2 after non-GI settlement')

  // Genuine mode change 2: switching target render format (rg11b10ufloat -> rgba16float) updates liveClassVariants cleanly (<= 2).
  const hdrTarget = makeTarget(stub.device, [320, 180], 'rgba16float')
  m.light([0.3, 0.9, 0.3], 1, 0)
  m.localLights.clear()
  m.localLights.beginFrame(sampleView, 0, 0, 0, 'high', 1.0, 0.0)
  m.localLights.finishFrame()
  m.draw(stub.device.createCommandEncoder(), hdrTarget, sampleView, SHADOWS | MIRRORS, 6)
  assert.equal(m.liveClassVariants.length, MAX_LIVE_CLASS_VARIANTS, 'format change keeps liveClassVariants capped at 2')
  assert.ok(m.liveClassVariants.every((k) => k.startsWith('rgba16float:')), `format change moves liveClassVariants to rgba16float (got ${JSON.stringify(m.liveClassVariants)})`)
  for (let pass = 0; pass < 4; pass++) {
    for (const h of stub.heldTiled) h.resolve()
    await new Promise((r) => setTimeout(r, 15))
  }
  assert.equal(m.classPipelinesReady(m.shadeDrawn.requestedKey)?.length, SHADE_TILE_BUCKETS, 'new rgba16float tiled set resolves 5/5')

  m.destroy()
})
