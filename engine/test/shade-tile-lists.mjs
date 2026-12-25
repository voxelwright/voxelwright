// CPU + stub-device tests for WS1 Slice S5 (#2646): 16x16 disjoint shade-class tile lists & drawIndirect args in cs_surface.
// Verifies:
//   1. Naga WGSL validation of reflCode across day/night, f32/f16, EMIT_TILE_LISTS true/false, bricks, lampFold & roughClipmap.
//   2. Exact 5-bucket disjoint partitioning (pure sky/ground/wall/soft -> 1..4; pure clear or any mixed tile -> 0 fallback),
//      out-of-bounds edge handling, mirrors toggle, pack/unpack round-trip, and early-out equivalence over 500 seeded tiles.
//   3. Core WebGPU limits (<= 8 storage buffers, <= 4 storage textures, core formats only), zero new march-shade bindings,
//      single-exit WGSL helpers, and no reserved identifiers.
//   4. Stub-device marcher lifecycle: handles (tileListsBuf/tileArgsBuf/tileMaxTiles/tileGrid/tileListsRan/readShadeTileStats),
//      80-byte GPU reset copy before dispatch, tileListsOff / march.tileLists paired toggle with 0 churn, canvas resize
//      (including 3384x1289 Ultra budget), releaseScreenTargets & destroy cleanup, and 0 allocations on min/phone.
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
globalThis.GPUColorWrite ??= { RED: 1, GREEN: 2, BLUE: 4, ALPHA: 8, ALL: 15 }

const { reflCode } = await import('../page/march-trace/refl.ts')
const { GLOBALS, GLASS, lightWgsl, AIR, NOISE, sunlitText } = await import('../page/march/wgsl-lib.ts')
const { LANDMARK_LIGHT } = await import('../page/march/materials.ts')
const { PANE_LIGHT, LIT_LETTERS, EDITS, TRIES, REFL_PARAMS_BYTES, SHADOWS, MIRRORS, TILE_LISTS_OFF } = await import('../page/march/config.ts')
const { CLASS_ALL, CLASS_CLEAR, CLASS_GROUND, CLASS_SKY, CLASS_SOFT, CLASS_WALL, SHADE_CLASS_OF_STUFF, shadeClassOf } = await import('../page/march-shade/shade-class.ts')
const {
  SHADE_TILE_ARGS_BYTES, SHADE_TILE_ARGS_RESET, SHADE_TILE_ARGS_STRIDE_U32, SHADE_TILE_BUCKETS,
  SHADE_TILE_BUCKET_WGSL, SHADE_TILE_DRAW_VERTICES, SHADE_TILE_LISTS_OFF, SHADE_TILE_SIZE,
  classifyShadeTiles16, packShadeTileCoord, shadeTileBucketOfMask, shadeTileGrid, tileListsAsked, unpackShadeTileCoord,
} = await import('../page/march-shade/tile-lists.ts')
const { marcher } = await import('../page/march.ts')

const worldOptions = (bricks = false, surveyedWalls = true) => ({
  stride: 332,
  options: { grid: [8, 4, 8], fine: 0, bricks, fineSun: false, surveyedWalls },
})
const refl = ({ f16 = false, lamps = false, clipmap = false, bricks = false, surveyedWalls = true } = {}) =>
  reflCode(worldOptions(bricks, surveyedWalls), {
    GLOBALS, LIGHT: lightWgsl(f16), GLASS, AIR, NOISE, LANDMARK_LIGHT, sunlitText,
    PANE_LIGHT, LIT_LETTERS, EDITS, TRIES,
  }, f16, lamps, clipmap)

function extractWgslFn(wgsl, fnName) {
  const start = wgsl.indexOf(`fn ${fnName}(`)
  assert.ok(start >= 0, `expected WGSL function fn ${fnName}(`)
  const openBrace = wgsl.indexOf('{', start)
  assert.ok(openBrace >= 0, `expected opening brace for ${fnName}`)
  let depth = 0
  for (let i = openBrace; i < wgsl.length; i++) {
    if (wgsl[i] === '{') depth++
    else if (wgsl[i] === '}' && --depth === 0) return wgsl.slice(start, i + 1)
  }
  assert.fail(`unbalanced braces in WGSL function ${fnName}`)
}

function findNaga() {
  for (const p of [process.env.NAGA, join(homedir(), '.cargo/bin/naga')]) if (p && existsSync(p)) return p
  return spawnSync('naga', ['--version']).status === 0 ? 'naga' : null
}

const HIT = 1 << 23
const PANE = 1 << 24
const packSurf = (stuff, { hit = true, pane = false, face = 3, ci = 0, level = 0 } = {}) =>
  ((stuff & 15) | ((ci & 255) << 8) | ((level & 15) << 16) | ((face & 7) << 20) | (hit ? HIT : 0) | (pane ? PANE : 0)) >>> 0

test('naga validates cs_surface WGSL across day/night, f32/f16, with/without tile lists, bricks, lampFold and roughClipmap', () => {
  const naga = findNaga()
  assert.ok(naga, 'expected naga CLI at $NAGA, ~/.cargo/bin/naga, or PATH')
  const dir = mkdtempSync(join(tmpdir(), 'shade-tile-lists-naga-'))
  try {
    for (const f16 of [false, true]) {
      for (const bricks of [false, true]) {
        for (const lamps of [false, true]) {
          for (const clipmap of [false, true]) {
            const base = refl({ f16, bricks, lamps, clipmap })
            assert.ok(base.includes('override NIGHT: bool = false;'))
            assert.ok(base.includes('override EMIT_TILE_LISTS: bool = true;'))
            for (const night of [false, true]) {
              for (const emitTiles of [true, false]) {
                const name = `refl-${f16 ? 'f16' : 'f32'}-b${+bricks}-l${+lamps}-c${+clipmap}-n${+night}-t${+emitTiles}`
                const code = base
                  .replace('override NIGHT: bool = false;', `const NIGHT: bool = ${night};`)
                  .replace('override EMIT_TILE_LISTS: bool = true;', `const EMIT_TILE_LISTS: bool = ${emitTiles};`)
                const file = join(dir, `${name}.wgsl`)
                writeFileSync(file, code, 'utf8')
                const res = spawnSync(naga, [file], { encoding: 'utf8' })
                assert.equal(res.status, 0, `naga failed on ${name}:\n${res.stderr || res.stdout}`)
              }
            }
          }
        }
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('5-bucket disjoint mask classifier maps every non-empty 5-bit mask uniquely and matches WGSL', () => {
  for (let bits = 1; bits < 32; bits++) {
    const mask = bits << 1 // bits 1..5 for classes 1..5
    const bucket = shadeTileBucketOfMask(mask)
    assert.ok(bucket >= 0 && bucket < SHADE_TILE_BUCKETS, `mask ${mask} -> bucket ${bucket}`)
    if (mask === (1 << CLASS_SKY)) assert.equal(bucket, CLASS_SKY)
    else if (mask === (1 << CLASS_GROUND)) assert.equal(bucket, CLASS_GROUND)
    else if (mask === (1 << CLASS_WALL)) assert.equal(bucket, CLASS_WALL)
    else if (mask === (1 << CLASS_SOFT)) assert.equal(bucket, CLASS_SOFT)
    else assert.equal(bucket, CLASS_ALL, `mask 0b${mask.toString(2)} (clear or mixed) must go to fallback 0`)
  }
  assert.equal(shadeTileBucketOfMask(1 << CLASS_CLEAR), CLASS_ALL, 'pure clear tile goes to fallback 0')
  assert.equal(shadeTileBucketOfMask((1 << CLASS_SKY) | (1 << CLASS_WALL)), CLASS_ALL, 'mixed sky+wall goes to fallback 0')
  assert.equal(shadeTileBucketOfMask((1 << CLASS_GROUND) | (1 << CLASS_SOFT)), CLASS_ALL, 'mixed ground+soft goes to fallback 0')

  // Single-exit WGSL helpers and pack/unpack round-trip.
  assert.equal(extractWgslFn(SHADE_TILE_BUCKET_WGSL, 'shadeTileBucketOfMask').match(/\breturn\b/g)?.length, 1)
  assert.equal(extractWgslFn(SHADE_TILE_BUCKET_WGSL, 'packShadeTileCoord').match(/\breturn\b/g)?.length, 1)
  for (const [tx, ty] of [[0, 0], [1, 0], [0, 1], [211, 80], [65535, 65535]]) {
    assert.deepEqual(unpackShadeTileCoord(packShadeTileCoord(tx, ty)), [tx, ty])
  }
})

test('classifyShadeTiles16 partitions every tile disjointly, handles partial/odd edges, clear/mixed tiles, and Ultra 3384x1289 budget', () => {
  // 3384x1289 Ultra memory budget check.
  const [ultraX, ultraY] = shadeTileGrid(3384, 1289)
  assert.deepEqual([ultraX, ultraY], [212, 81])
  assert.equal(ultraX * ultraY, 17_172)
  assert.equal(ultraX * ultraY * SHADE_TILE_BUCKETS * 4, 343_440) // ~345 KB total across 5 buckets
  assert.equal(SHADE_TILE_ARGS_BYTES, 80)
  assert.equal(SHADE_TILE_ARGS_RESET.length, 20)
  for (let b = 0; b < SHADE_TILE_BUCKETS; b++) {
    assert.deepEqual(
      Array.from(SHADE_TILE_ARGS_RESET.subarray(b * 4, b * 4 + 4)),
      [SHADE_TILE_DRAW_VERTICES, 0, 0, 0],
    )
  }

  // Construct a 6x2 tile grid with odd partial right & bottom edges: 81x17 pixels (6 x 2 = 12 tiles).
  // Row 0 tiles: [pure sky, pure ground, pure wall, pure soft, pure clear(water), mixed(wall + 1 ground px at sub(1,1))]
  // Row 1 tiles (height 1 px): [pure sky, pure clear(glass), pure wall w/ pane, mixed(sky+soft), pure ground, pure soft]
  const W = 81, H = 17
  const vis0W = new Uint32Array(W * H)
  const vis1 = new Float32Array(W * H * 4)
  const setPx = (x, y, packed, hitT = 10, paneT = -1) => {
    const i = y * W + x
    vis0W[i] = packed
    vis1[i * 4] = hitT
    vis1[i * 4 + 1] = paneT
  }
  const fillTile = (tx, ty, packed, hitT = 10, paneT = -1) => {
    for (let y = ty * 16; y < Math.min(H, (ty + 1) * 16); y++) {
      for (let x = tx * 16; x < Math.min(W, (tx + 1) * 16); x++) setPx(x, y, packed, hitT, paneT)
    }
  }
  const SKY = 0
  const GROUND = packSurf(6) // asphalt
  const WALL = packSurf(8) // brick
  const SOFT = packSurf(3) // grass
  const WATER = packSurf(5) // water (clear)
  const GLASS = packSurf(11) // glass (clear)
  const WALL_PANE = packSurf(8, { pane: true }) // brick behind a glass pane

  fillTile(0, 0, SKY, -1)
  fillTile(1, 0, GROUND)
  fillTile(2, 0, WALL)
  fillTile(3, 0, SOFT)
  fillTile(4, 0, WATER)
  fillTile(5, 0, WALL) // partial 1-px wide edge tile at x=80
  setPx(80, 15, GROUND) // single ground pixel in bottom-right of partial edge tile -> mixed!

  fillTile(0, 1, SKY, -1)
  fillTile(1, 1, GLASS)
  fillTile(2, 1, WALL_PANE, 12, 4) // pane hit -> clear when mirrors=true, wall when mirrors=false
  fillTile(3, 1, SKY, -1)
  setPx(3 * 16 + 1, 16, SOFT) // mixed sky + soft on 1-px tall bottom edge tile!
  fillTile(4, 1, GROUND)
  fillTile(5, 1, SOFT) // 1x1 corner tile at (80, 16)!

  const got = classifyShadeTiles16(vis0W, vis1, W, H, true)
  assert.deepEqual(got.grid, [6, 2])
  assert.equal(got.maxTiles, 12)
  // Expected buckets with mirrors=true:
  // fallback(0): (4,0) water, (5,0) mixed wall+ground, (1,1) glass, (2,1) wall+pane, (3,1) mixed sky+soft => 5
  // sky(1):      (0,0), (0,1) => 2
  // ground(2):   (1,0), (4,1) => 2
  // wall(3):     (2,0) => 1
  // soft(4):     (3,0), (5,1) => 2
  assert.deepEqual(got.counts, [5, 2, 2, 1, 2])
  assert.equal(got.counts.reduce((a, b) => a + b, 0), 12, 'sum(counts) == numTiles')

  // Verify DrawIndirectParameters and exact disjoint tile set.
  const seen = new Set()
  for (let b = 0; b < SHADE_TILE_BUCKETS; b++) {
    const off = b * SHADE_TILE_ARGS_STRIDE_U32
    assert.equal(got.args[off + 0], 6, `bucket ${b} vertexCount`)
    assert.equal(got.args[off + 1], got.counts[b], `bucket ${b} instanceCount`)
    assert.equal(got.args[off + 2], 0, `bucket ${b} firstVertex`)
    assert.equal(got.args[off + 3], 0, `bucket ${b} firstInstance`)
    for (let k = 0; k < got.counts[b]; k++) {
      const packed = got.lists[b * got.maxTiles + k]
      const [tx, ty] = unpackShadeTileCoord(packed)
      assert.ok(tx >= 0 && tx < 6 && ty >= 0 && ty < 2)
      const key = `${tx},${ty}`
      assert.ok(!seen.has(key), `tile ${key} emitted twice`)
      seen.add(key)
    }
  }
  assert.equal(seen.size, 12, 'every in-bounds tile lands in exactly one bucket')

  // With mirrors=false, tile (2,1) (brick behind pane) is pure wall instead of clear!
  const noMirrors = classifyShadeTiles16(vis0W, vis1, W, H, false)
  assert.deepEqual(noMirrors.counts, [4, 2, 2, 2, 2])
  assert.equal(noMirrors.counts.reduce((a, b) => a + b, 0), 12)

  // Every odd/edge dimension from 1x1 up to 33x33 preserves sum(counts) == tilesX * tilesY.
  for (const [ew, eh] of [[1, 1], [15, 15], [16, 16], [17, 16], [16, 17], [17, 18], [31, 33]]) {
    const g = new Uint32Array(ew * eh).fill(WALL)
    const r = classifyShadeTiles16(g, null, ew, eh, true)
    assert.equal(r.counts.reduce((a, b) => a + b, 0), r.grid[0] * r.grid[1])
    assert.equal(r.counts[CLASS_WALL], r.grid[0] * r.grid[1])
  }
})

test('cs_refl_classify Bayer-loop reuse + early-out matches full 256-pixel scan across 500 seeded tiles and all edge sizes', () => {
  const bayer = [[0, 0], [1, 1], [1, 0], [0, 1]]
  const popcount = (x) => { let n = 0; for (let v = x >>> 0; v; v &= v - 1) n++; return n }
  let seed = 0x51a7e123
  const nextU32 = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed }
  const palette = [0, packSurf(6), packSurf(7), packSurf(8), packSurf(9), packSurf(12), packSurf(1), packSurf(3), packSurf(13), packSurf(5), packSurf(11), packSurf(8, { pane: true })]

  for (let trial = 0; trial < 500; trial++) {
    const w = trial < 100 ? (1 + (nextU32() % 16)) : 16
    const h = trial < 100 ? (1 + (nextU32() % 16)) : 16
    const bayerStart = trial & 3
    const doRefl = (trial & 4) !== 0
    const doGbuf = (trial & 8) !== 0
    const mirrors = (trial & 16) === 0
    const vis0W = new Uint32Array(w * h)
    // Mix of pure tiles, near-pure tiles (1 differing pixel!), and random tiles.
    const mode = trial % 5
    const base = palette[nextU32() % palette.length]
    vis0W.fill(base)
    if (mode === 1) {
      vis0W[(nextU32() % h) * w + (nextU32() % w)] = palette[nextU32() % palette.length]
    } else if (mode >= 2) {
      const k = mode === 2 ? 3 : w * h
      for (let j = 0; j < k; j++) vis0W[(nextU32() % h) * w + (nextU32() % w)] = palette[nextU32() % palette.length]
    }

    const expected = classifyShadeTiles16(vis0W, null, w, h, mirrors)
    const halfW = (w + 1) >> 1, halfH = (h + 1) >> 1
    let wgTileMask = 0
    for (let hy = 0; hy < 8; hy++) {
      for (let hx = 0; hx < 8; hx++) {
        if (hx >= halfW || hy >= halfH) continue
        let localClassMask = 0
        let loadedSubs = 0
        let haveSub0 = false
        if (doRefl) {
          for (let s = 0; s < 4; s++) {
            const sub = (bayerStart + s) & 3
            const rx = hx * 2 + bayer[sub][0], ry = hy * 2 + bayer[sub][1]
            loadedSubs |= 1 << sub
            if (rx < w && ry < h) {
              const p = vis0W[ry * w + rx]
              const hit = ((p >>> 23) & 1) !== 0
              const pane = mirrors && ((p >>> 24) & 1) !== 0
              localClassMask |= 1 << shadeClassOf(p, hit ? 1 : -1, pane)
            }
            if (sub === 0) haveSub0 = true
            // Simulate arbitrary early reflection break in the Bayer loop.
            if ((nextU32() & 3) === 0) break
          }
        }
        if (doGbuf && !haveSub0) {
          loadedSubs |= 1
          const p = vis0W[(hy * 2) * w + (hx * 2)]
          const hit = ((p >>> 23) & 1) !== 0
          const pane = mirrors && ((p >>> 24) & 1) !== 0
          localClassMask |= 1 << shadeClassOf(p, hit ? 1 : -1, pane)
        }
        if (loadedSubs !== 15 && (localClassMask & (1 << CLASS_CLEAR)) === 0 && popcount(localClassMask) <= 1) {
          for (let sub = 0; sub < 4; sub++) {
            if ((loadedSubs & (1 << sub)) !== 0) continue
            const rx = hx * 2 + bayer[sub][0], ry = hy * 2 + bayer[sub][1]
            if (rx < w && ry < h) {
              const p = vis0W[ry * w + rx]
              const hit = ((p >>> 23) & 1) !== 0
              const pane = mirrors && ((p >>> 24) & 1) !== 0
              localClassMask |= 1 << shadeClassOf(p, hit ? 1 : -1, pane)
              if ((localClassMask & (1 << CLASS_CLEAR)) !== 0 || popcount(localClassMask) > 1) break
            }
          }
        }
        wgTileMask |= localClassMask
      }
    }
    const gotBucket = shadeTileBucketOfMask(wgTileMask)
    const expBucket = expected.counts.findIndex((c) => c === 1)
    assert.equal(gotBucket, expBucket, `trial ${trial} (${w}x${h}, refl=${doRefl}, gbuf=${doGbuf}, mirrors=${mirrors})`)
  }
})

test('WGSL structure keeps barriers uniform, respects storage limits, and leaves march-shade bindings untouched', () => {
  const wgsl = refl()
  const classifyFn = extractWgslFn(wgsl, 'cs_refl_classify')
  assert.equal((classifyFn.match(/workgroupBarrier\(\)/g) ?? []).length, 3, 'no extra workgroup barriers added')
  assert.match(classifyFn, /@builtin\(workgroup_id\)\s+wid:\s*vec3u/)
  assert.match(classifyFn, /shadeClassOf\(/)
  assert.match(classifyFn, /shadeTileBucketOfMask\(/)
  assert.match(classifyFn, /packShadeTileCoord\(wid\.xy\)/)
  assert.match(classifyFn, /atomicOr\(&wgTileMask, localClassMask\)/)
  assert.match(classifyFn, /atomicAdd\(&tileArgsRW\[bucket\]\.instanceCount, 1u\)/)
  assert.doesNotMatch(classifyFn, /\b(?:let|var)\s+(?:patch|half|far|filter|sample|cast|pass|from)\s*[:=]/)
  for (const fn of ['cs_refl_trace', 'cs_refl_denoise', 'cs_env_probe', 'reflLitHit']) {
    assert.doesNotMatch(extractWgslFn(wgsl, fn), /\b(?:tileArgsRW|tileListsRW|wgTileMask)\b/, `${fn} stays isolated from tile lists`)
  }
  assert.equal(TILE_LISTS_OFF, 'tileListsOff')
  assert.equal(SHADE_TILE_LISTS_OFF, 'tileListsOff')
  assert.equal(tileListsAsked(''), true)
  assert.equal(tileListsAsked('?tile_lists=1'), true)
  assert.equal(tileListsAsked('?tile_lists=0'), false)
  assert.equal(REFL_PARAMS_BYTES, 64)

  // Verify zero new fragment bindings were added to march-shade layouts (only the vertex-only tileListsBuf storage binding from S7a).
  const pipelinesSrc = readFileSync(new URL('../page/march/pipelines.ts', import.meta.url), 'utf8')
  const shadeEntries = [0, 1, 2, 3].flatMap((n) => [...pipelinesSrc.split(`st.shadeLayout${n} = st.device.createBindGroupLayout(`)[1].split('\n  })')[0].matchAll(/\{ binding: \d+, visibility: ([^,]+), (.+) \},/g)])
  for (const [line, stages] of shadeEntries) assert.ok(['st.F', 'st.F | C', 'st.F | V', 'V'].includes(stages), line)
  const fragEntries = shadeEntries.filter(([, stages]) => stages.includes('st.F'))
  const vertEntries = shadeEntries.filter(([, stages]) => stages.includes('V'))
  assert.equal(fragEntries.filter(([, , what]) => /storage/.test(what)).length, 8)
  assert.equal(fragEntries.filter(([, , what]) => /^texture:/.test(what)).length, 16)
  assert.equal(vertEntries.filter(([, , what]) => /storage/.test(what)).length, 1)
})

function makeStubDevice() {
  const buffers = []
  const textures = []
  const bindGroupLayouts = []
  const bindGroups = []
  const copies = []
  const computePasses = []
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
    createShaderModule({ label, code }) {
      return { label, code, async getCompilationInfo() { return { messages: [] } } }
    },
    createBuffer(desc = {}) {
      const size = desc.size ?? 64
      const raw = new ArrayBuffer(size)
      const buf = {
        label: desc.label ?? '',
        size,
        usage: desc.usage ?? 0,
        raw,
        destroyCount: 0,
        destroy() { this.destroyCount++ },
        getMappedRange(off = 0, len = size - off) { return raw.slice(off, off + len) === raw ? raw : (off === 0 && len === size ? raw : raw.slice(off, off + len)) },
        unmap() {},
        mapAsync: async () => {},
      }
      // Keep mappedAtCreation writes visible on `buf.raw`.
      buf.getMappedRange = (off = 0, len = size - off) => (off === 0 && len === size ? raw : raw.slice(off, off + len))
      buffers.push(buf)
      return buf
    },
    createTexture(desc = {}) {
      const size = Array.isArray(desc.size) ? desc.size : [desc.size?.width ?? 1, desc.size?.height ?? 1, desc.size?.depthOrArrayLayers ?? 1]
      const tex = {
        label: desc.label ?? '',
        format: desc.format ?? 'rgba8unorm',
        usage: desc.usage ?? 0,
        dimension: desc.dimension ?? '2d',
        width: size[0],
        height: size[1] ?? 1,
        destroyCount: 0,
        createView(v = {}) {
          return { __view: true, label: v.label ?? desc.label ?? '', texture: tex, dimension: v.dimension ?? (tex.dimension === '3d' ? '3d' : (size[2] ?? 1) > 1 ? '2d-array' : '2d') }
        },
        destroy() { this.destroyCount++ },
      }
      textures.push(tex)
      return tex
    },
    createSampler() { return {} },
    createBindGroupLayout(desc = {}) {
      const bgl = { label: desc.label ?? '', entries: desc.entries ?? [] }
      bindGroupLayouts.push(bgl)
      return bgl
    },
    createPipelineLayout(desc = {}) { return { bindGroupLayouts: desc.bindGroupLayouts ?? [] } },
    createBindGroup(desc = {}) {
      assert.deepEqual(
        desc.entries.map((e) => e.binding).sort((a, b) => a - b),
        desc.layout.entries.map((e) => e.binding).sort((a, b) => a - b),
        `${desc.label}: entries match layout ${desc.layout.label}`,
      )
      const bg = { label: desc.label ?? '', layout: desc.layout, entries: desc.entries }
      bindGroups.push(bg)
      return bg
    },
    async createRenderPipelineAsync(desc) { return { label: desc?.label ?? '', desc } },
    createRenderPipeline(desc) { return { label: desc?.label ?? '', desc } },
    async createComputePipelineAsync(desc) { return { label: desc?.label ?? '', desc } },
    createComputePipeline(desc) { return { label: desc?.label ?? '', desc } },
    createCommandEncoder() {
      return {
        beginRenderPass() {
          return { setViewport() {}, setScissorRect() {}, setPipeline() {}, setBindGroup() {}, draw() {}, drawIndirect() {}, end() {} }
        },
        beginComputePass(desc = {}) {
          const run = { label: desc.label ?? '', pipeline: null, groups: [], size: null }
          computePasses.push(run)
          return {
            setPipeline(p) { run.pipeline = p },
            setBindGroup(i, g) { run.groups[i] = g },
            dispatchWorkgroups(...size) { run.size = size },
            dispatchWorkgroupsIndirect() {},
            end() {},
          }
        },
        copyBufferToBuffer(src, srcOff, dst, dstOff, size) {
          copies.push({ src, srcOff, dst, dstOff, size })
          new Uint8Array(dst.raw, dstOff, size).set(new Uint8Array(src.raw, srcOff, size))
        },
        copyTextureToTexture() {},
        clearBuffer() {},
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
  return { device, buffers, textures, bindGroupLayouts, bindGroups, copies, computePasses, writtenBuffers }
}

function makeStubWorld(device) {
  const level = { grid: [8, 4, 8], whole: { low: [0, 0, 0], high: [8, 4, 8] }, topOrigin: [0, 0, 0], unmade: 0, roof: 256, roofs: [256, 256, 256, 256] }
  return {
    stride: 332,
    options: { grid: [8, 4, 8], fine: 0, bricks: false, fineSun: false, surveyedWalls: false },
    levels: [level, { ...level }],
    poolBuffer: device.createBuffer({ label: 'world-pool', size: 1024 }),
    topBuffer: device.createBuffer({ label: 'world-top', size: 1024 }),
    sea: 0,
    flush() {},
  }
}

const sampleView = { eye: [32, 24, 32], forward: [0, 0, -1], right: [1, 0, 0], up: [0, 1, 0], tanHalf: 0.7 }
const makeTarget = (device, size, allocSize = size) => ({
  color: device.createTexture({ label: 'to-color', size: allocSize, format: 'rgba16float' }).createView(),
  depth: device.createTexture({ label: 'to-depth', size: allocSize, format: 'depth32float' }).createView(),
  size,
  allocSize,
  format: 'rgba16float',
})

test('stub-device cs_surface binds <= 8 storage buffers, resets 80-byte tileArgs, supports tileListsOff paired toggle, resizes and destroys cleanly', async () => {
  const stub = makeStubDevice()
  const m = await marcher(stub.device, 'rgba16float', makeStubWorld(stub.device), false, false, [640, 360], {
    qualityTier: 'high', phone: false, gtao: false, gi: false, sparseVis: false, splitRefl: true, fastShade: false, deferNonCritical: false,
  })
  await m.whenWarm()

  // Storage buffer and texture limits across cs_refl_classify's pipeline layout (groups 0 + 1).
  const worldL0 = stub.bindGroupLayouts.find((b) => b.label === 'march-refl-world-bgl0')
  const clsL1 = stub.bindGroupLayouts.find((b) => b.label === 'march-refl-classify-bgl1')
  const allEntries = [...worldL0.entries, ...clsL1.entries]
  const storageBufs = allEntries.filter((e) => /storage/.test(e.buffer?.type ?? ''))
  const storageTexs = allEntries.filter((e) => e.storageTexture)
  const uniformBufs = allEntries.filter((e) => e.buffer && !/storage/.test(e.buffer.type ?? ''))
  const sampledTexs = allEntries.filter((e) => e.texture)
  assert.equal(storageBufs.length, 6, '2 world + 2 refl + 2 tile storage buffers')
  assert.ok(storageBufs.length <= 8, 'within WebGPU core 8-storage-buffer limit')
  assert.equal(storageTexs.length, 4, 'within WebGPU core 4-storage-texture limit')
  assert.ok(uniformBufs.length <= 12, 'within WebGPU core 12-uniform-buffer limit')
  assert.ok(sampledTexs.length <= 16, 'within WebGPU core 16-sampled-texture limit')

  let t = 0
  const drawAt = (size, allocSize = size, flags = SHADOWS | MIRRORS) => {
    stub.copies.length = 0
    stub.computePasses.length = 0
    m.draw(stub.device.createCommandEncoder(), makeTarget(stub.device, size, allocSize), sampleView, flags, ++t)
    return {
      surface: stub.computePasses.find((p) => p.label === 'march-refl-classify'),
      params: stub.writtenBuffers.get('march-refl-params'),
      tileReset: stub.copies.find((c) => c.dst.label === 'march-shade-tile-args'),
    }
  }

  // First draw at 64x64 -> 4x4 tiles (maxTiles=16, 320 bytes).
  const f1 = drawAt([64, 64])
  assert.equal(m.tileLists, true)
  assert.equal(m.tileListsRan, true)
  assert.ok(m.tileListsBuf && m.tileArgsBuf)
  assert.equal(m.tileListsBuf.size, 16 * 5 * 4)
  assert.equal(m.tileArgsBuf.size, 80)
  assert.ok((m.tileArgsBuf.usage & GPUBufferUsage.INDIRECT) !== 0, 'tileArgsBuf has INDIRECT usage for S7a')
  assert.ok((m.tileArgsBuf.usage & GPUBufferUsage.STORAGE) !== 0)
  assert.ok((m.tileListsBuf.usage & GPUBufferUsage.STORAGE) !== 0)
  assert.equal(m.tileMaxTiles, 16)
  assert.deepEqual(m.tileGrid, [4, 4])
  assert.ok(f1.tileReset && f1.tileReset.size === 80 && f1.tileReset.src.label === 'march-shade-tile-args-reset')
  assert.deepEqual(Array.from(new Uint32Array(m.tileArgsBuf.raw)), Array.from(SHADE_TILE_ARGS_RESET))
  assert.deepEqual(Array.from(f1.params.slice(12, 16)), [4, 4, 16, 3], 'tilesX, tilesY, maxTiles, emit|mirrors')
  assert.deepEqual(f1.surface.size, [4, 4, 1], '8x8 half-res workgroups == 16x16 full-res tiles')
  assert.equal(f1.surface.groups[1].entries.find((e) => e.binding === 28).resource.buffer, m.tileArgsBuf)
  assert.equal(f1.surface.groups[1].entries.find((e) => e.binding === 29).resource.buffer, m.tileListsBuf)

  // Readback helper reads 5 buckets + vertexCounts=6 cleanly.
  const stats = await m.readShadeTileStats()
  assert.deepEqual(stats, { counts: [0, 0, 0, 0, 0], vertexCounts: [6, 6, 6, 6, 6], totalTiles: 16, grid: [4, 4], maxTiles: 16 })

  // Steady frame: 0 new buffers or bind groups.
  const bufsBefore = stub.buffers.length, bgsBefore = stub.bindGroups.length
  drawAt([64, 64])
  assert.equal(stub.buffers.length, bufsBefore, 'steady frame allocates no buffer')
  assert.equal(stub.bindGroups.length, bgsBefore, 'steady frame allocates no bind group')

  // Paired A/B toggle via engine.off ('tileListsOff') and march.tileLists: 0 allocations across swaps!
  m.ablate = new Set([TILE_LISTS_OFF])
  const offFrame = drawAt([64, 64])
  assert.equal(m.tileListsRan, false)
  assert.equal(offFrame.tileReset, undefined, 'tileListsOff skips 80-byte tileArgs reset copy')
  assert.deepEqual(Array.from(offFrame.params.slice(12, 16)), [0, 0, 0, 0])
  m.ablate = null
  const backOn = drawAt([64, 64])
  assert.equal(m.tileListsRan, true)
  assert.ok(backOn.tileReset)
  assert.equal(stub.buffers.length, bufsBefore, 'paired A/B swap allocates no buffer')
  assert.equal(stub.bindGroups.length, bgsBefore, 'paired A/B swap allocates no bind group')

  m.tileLists = false
  assert.equal(drawAt([64, 64]).tileReset, undefined)
  assert.equal(m.tileListsRan, false)
  m.tileLists = true
  assert.equal(drawAt([64, 64]).tileReset.size, 80)

  // Resize up to Ultra 3384x1289: old tileListsBuf destroyed, new buffer is exact 343,440 bytes.
  const smallListBuf = m.tileListsBuf
  const ultra = drawAt([3384, 1289])
  assert.equal(smallListBuf.destroyCount, 1, 'old tileListsBuf destroyed on resize')
  assert.notEqual(m.tileListsBuf, smallListBuf)
  assert.equal(m.tileMaxTiles, 212 * 81)
  assert.equal(m.tileListsBuf.size, 212 * 81 * 5 * 4)
  assert.deepEqual(m.tileGrid, [212, 81])
  assert.deepEqual(ultra.surface.size, [212, 81, 1])
  assert.deepEqual(Array.from(ultra.params.slice(12, 16)), [212, 81, 17_172, 3])

  // Dynamic resolution shrink inside the same allocSize: 0 reallocs, tileGrid tracks viewport!
  const ultraBuf = m.tileListsBuf
  const shrunk = drawAt([1692, 645], [3384, 1289], SHADOWS | MIRRORS)
  assert.equal(m.tileListsBuf, ultraBuf, 'steer shrink does not reallocate tileListsBuf')
  assert.equal(ultraBuf.destroyCount, 0)
  assert.deepEqual(m.tileGrid, [106, 41])
  assert.deepEqual(Array.from(shrunk.params.slice(12, 16)), [106, 41, 17_172, 3])

  // releaseScreenTargets destroys tileListsBuf and resets grid/maxTiles; next draw recreates cleanly.
  m.releaseScreenTargets()
  assert.equal(ultraBuf.destroyCount, 1, 'releaseScreenTargets destroys tileListsBuf')
  assert.equal(m.tileListsBuf, null)
  assert.equal(m.tileMaxTiles, 0)
  assert.deepEqual(m.tileGrid, [0, 0])
  assert.equal(m.tileListsRan, false)
  drawAt([128, 80])
  assert.equal(m.tileMaxTiles, 8 * 5)
  assert.deepEqual(m.tileGrid, [8, 5])

  // destroy() destroys every owned tile buffer cleanly.
  const liveTileBufs = stub.buffers.filter((b) => /^march-shade-tile-/.test(b.label) && b.destroyCount === 0)
  assert.ok(liveTileBufs.length >= 4, `expected live tile buffers, got ${liveTileBufs.map((b) => b.label).join(', ')}`)
  m.destroy()
  for (const b of liveTileBufs) assert.equal(b.destroyCount, 1, `${b.label} destroyed once on destroy()`)
})

test('tileLists: false avoids allocating screen-sized tileListsBuf, and min/phone allocates zero tile buffers', async () => {
  // Desktop with tileLists: false starts on the 20-byte stand-in.
  const stub = makeStubDevice()
  const m = await marcher(stub.device, 'rgba16float', makeStubWorld(stub.device), false, false, [640, 360], {
    qualityTier: 'high', phone: false, gtao: false, gi: false, sparseVis: false, splitRefl: true, tileLists: false, fastShade: false, deferNonCritical: false,
  })
  await m.whenWarm()
  m.draw(stub.device.createCommandEncoder(), makeTarget(stub.device, [320, 180]), sampleView, SHADOWS | MIRRORS, 1)
  assert.equal(m.tileListsRan, false)
  assert.equal(m.tileListsBuf, null)
  assert.ok(stub.buffers.some((b) => b.label === 'march-shade-tile-no-list'))
  assert.ok(!stub.buffers.some((b) => b.label === 'march-shade-tile-lists'))
  // Turning it on later allocates the real buffer and rebinds.
  m.tileLists = true
  m.draw(stub.device.createCommandEncoder(), makeTarget(stub.device, [320, 180]), sampleView, SHADOWS | MIRRORS, 2)
  assert.equal(m.tileListsRan, true)
  assert.equal(m.tileMaxTiles, 20 * 12)
  assert.equal(m.tileListsBuf.size, 20 * 12 * 5 * 4)
  m.destroy()

  // Phone / min tier allocates zero tile-list/args buffers (only the 4-byte dummy storage buffer shared by shadeBind0).
  const phoneStub = makeStubDevice()
  const pm = await marcher(phoneStub.device, 'rgba16float', makeStubWorld(phoneStub.device), false, false, [640, 360], {
    qualityTier: 'min', phone: true, gtao: false, gi: false, sparseVis: false, splitRefl: false, fastShade: true, deferNonCritical: true,
  })
  pm.draw(phoneStub.device.createCommandEncoder(), makeTarget(phoneStub.device, [320, 180]), sampleView, SHADOWS | MIRRORS, 1)
  const phoneTileBufs = phoneStub.buffers.filter((b) => /^march-shade-tile-/.test(b.label))
  assert.equal(phoneTileBufs.length, 1)
  assert.equal(phoneTileBufs[0].label, 'march-shade-tile-lists-dummy')
  assert.equal(phoneTileBufs[0].size, 4)
  assert.equal(pm.tileListsRan, false)
  pm.destroy()

  // Half-Gbuf-only march-surface path (splitRefl off, mirrors off) still emits tile lists with mirrors bit 0.
  const gbufStub = makeStubDevice()
  const gm = await marcher(gbufStub.device, 'rgba16float', makeStubWorld(gbufStub.device), false, false, [320, 180], {
    qualityTier: 'high', phone: false, gtao: false, gi: true, sparseVis: false, splitRefl: false, fastShade: false, deferNonCritical: false,
  })
  const giView = gbufStub.device.createTexture({ label: 'mock-gi', size: [160, 90], format: 'rgba16float' }).createView()
  gm.setExternalPasses({ gi: { lit: true, giView, inject() {}, traceAndDenoise: () => giView } })
  await gm.whenWarm()
  const gbufTarget = makeTarget(gbufStub.device, [320, 180])
  gm.draw(gbufStub.device.createCommandEncoder(), gbufTarget, sampleView, SHADOWS, 1, undefined, undefined, undefined, { giActive: true })
  await gm.whenWarm()
  gm.draw(gbufStub.device.createCommandEncoder(), gbufTarget, sampleView, SHADOWS, 2, undefined, undefined, undefined, { giActive: true })
  assert.equal(gm.tileListsRan, true)
  assert.deepEqual(gm.tileGrid, [20, 12])
  assert.deepEqual(Array.from(gbufStub.writtenBuffers.get('march-refl-params').slice(12, 16)), [20, 12, 240, 1], 'mirrors off sets emit bit only')
  gm.destroy()
})
