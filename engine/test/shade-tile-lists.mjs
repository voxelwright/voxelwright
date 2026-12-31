// CPU + stub-device tests for WS1 Slice S5 (#2646): 16x16 disjoint shade-class tile lists & drawIndirect args in cs_surface.
// Verifies:
//   1. Naga WGSL validation of reflCode across day/night, f32/f16, EMIT_TILE_LISTS true/false & bricks.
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
  SHADE_TILE_BUCKET_SURVEYED, SHADE_TILE_BUCKET_WGSL, SHADE_TILE_DRAW_VERTICES, SHADE_TILE_LISTS_OFF,
  SHADE_TILE_MAX_COLS, SHADE_TILE_SIZE, SHADE_TILE_SPAN_MAX_ROWS, TILE_CLASS_SURVEYED,
  classifyShadeTiles16, coalesceShadeTileSpans, packShadeTileSpan, shadeTileBucketOfMask,
  shadeTileClassOf, shadeTileGrid, tileListsAsked, unpackShadeTileSpan,
} = await import('../page/march-shade/tile-lists.ts')
const { marcher } = await import('../page/march.ts')

const worldOptions = (bricks = false, surveyedWalls = true) => ({
  stride: 332,
  options: { grid: [8, 4, 8], fine: 0, bricks, fineSun: false, surveyedWalls },
})
const refl = ({ f16 = false, bricks = false, surveyedWalls = true } = {}) =>
  reflCode(worldOptions(bricks, surveyedWalls), {
    GLOBALS, LIGHT: lightWgsl(f16), GLASS, AIR, NOISE, LANDMARK_LIGHT, sunlitText,
    PANE_LIGHT, LIT_LETTERS, EDITS, TRIES,
  }, f16)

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

test('naga validates cs_surface WGSL across day/night, f32/f16, with/without tile lists and bricks', () => {
  const naga = findNaga()
  assert.ok(naga, 'expected naga CLI at $NAGA, ~/.cargo/bin/naga, or PATH')
  const dir = mkdtempSync(join(tmpdir(), 'shade-tile-lists-naga-'))
  try {
    for (const f16 of [false, true]) {
      for (const bricks of [false, true]) {
        const base = refl({ f16, bricks })
        assert.ok(base.includes('override NIGHT: bool = false;'))
        assert.ok(base.includes('override EMIT_TILE_LISTS: bool = true;'))
        for (const night of [false, true]) {
          for (const emitTiles of [true, false]) {
            const name = `refl-${f16 ? 'f16' : 'f32'}-b${+bricks}-n${+night}-t${+emitTiles}`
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
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('6-bucket disjoint mask classifier maps every non-empty 6-bit mask uniquely and matches WGSL', () => {
  const WALL_SURV = (1 << CLASS_WALL) | (1 << TILE_CLASS_SURVEYED)
  for (let bits = 1; bits < 64; bits++) {
    const mask = bits << 1 // bits 1..6 for classes 1..6 (sky, ground, wall, soft, clear, surveyed)
    const bucket = shadeTileBucketOfMask(mask)
    assert.ok(bucket >= 0 && bucket < SHADE_TILE_BUCKETS, `mask ${mask} -> bucket ${bucket}`)
    const solid = mask & ~(1 << CLASS_SKY)
    if (mask === (1 << CLASS_SKY)) assert.equal(bucket, CLASS_SKY)
    else if (solid === (1 << CLASS_GROUND)) assert.equal(bucket, CLASS_GROUND)
    else if (solid === (1 << TILE_CLASS_SURVEYED)) assert.equal(bucket, SHADE_TILE_BUCKET_SURVEYED)
    else if (solid !== 0 && (solid & ~WALL_SURV) === 0) assert.equal(bucket, CLASS_WALL)
    else if (solid === (1 << CLASS_SOFT)) assert.equal(bucket, CLASS_SOFT)
    else assert.equal(bucket, CLASS_ALL, `mask 0b${mask.toString(2)} (clear or mixed) must go to fallback 0`)
  }
  assert.equal(shadeTileBucketOfMask(1 << CLASS_CLEAR), CLASS_ALL, 'pure clear tile goes to fallback 0')
  assert.equal(shadeTileBucketOfMask((1 << CLASS_SKY) | (1 << CLASS_WALL)), CLASS_WALL, 'sky+wall tile routes to wall bucket')
  assert.equal(shadeTileBucketOfMask((1 << CLASS_SKY) | (1 << TILE_CLASS_SURVEYED)), SHADE_TILE_BUCKET_SURVEYED, 'sky+surveyed tile routes to surveyed bucket')
  assert.equal(shadeTileBucketOfMask((1 << CLASS_WALL) | (1 << TILE_CLASS_SURVEYED)), CLASS_WALL, 'wall+surveyed tile routes to wall bucket')
  assert.equal(shadeTileBucketOfMask((1 << CLASS_GROUND) | (1 << CLASS_SOFT)), CLASS_ALL, 'mixed ground+soft goes to fallback 0')

  // Single-exit WGSL helpers and horizontal-span pack/unpack round-trip (10-bit tx0, 10-bit spanLen-1, 12-bit ty).
  assert.equal(extractWgslFn(SHADE_TILE_BUCKET_WGSL, 'shadeTileClassOf').match(/\breturn\b/g)?.length, 1)
  assert.equal(extractWgslFn(SHADE_TILE_BUCKET_WGSL, 'shadeTileBucketOfMask').match(/\breturn\b/g)?.length, 1)
  assert.equal(extractWgslFn(SHADE_TILE_BUCKET_WGSL, 'packShadeTileSpan').match(/\breturn\b/g)?.length, 1)
  for (const [tx0, spanLen, ty] of [[0, 1, 0], [1, 1, 0], [0, 212, 80], [211, 1, 80], [0, 1024, 255], [1023, 1, 1023]]) {
    assert.deepEqual(unpackShadeTileSpan(packShadeTileSpan(tx0, spanLen, ty)), [tx0, spanLen, ty])
  }
})

test('classifyShadeTiles16 partitions every tile disjointly, handles partial/odd edges, clear/mixed tiles, and Ultra 3384x1289 budget', () => {
  // 3384x1289 Ultra memory budget check.
  const [ultraX, ultraY] = shadeTileGrid(3384, 1289)
  assert.deepEqual([ultraX, ultraY], [212, 81])
  assert.equal(ultraX * ultraY, 17_172)
  assert.equal(ultraX * ultraY * SHADE_TILE_BUCKETS * 4, 412_128) // ~412 KB total across 6 buckets
  assert.equal(SHADE_TILE_ARGS_BYTES, 96)
  assert.equal(SHADE_TILE_ARGS_RESET.length, 24)
  for (let b = 0; b < SHADE_TILE_BUCKETS; b++) {
    assert.deepEqual(
      Array.from(SHADE_TILE_ARGS_RESET.subarray(b * 4, b * 4 + 4)),
      [SHADE_TILE_DRAW_VERTICES, 0, 0, 0],
    )
  }

  // Construct a 6x2 tile grid with odd partial right & bottom edges: 81x17 pixels (6 x 2 = 12 tiles).
  // Row 0 tiles: [pure sky, pure ground, pure wall, pure soft, single-hit water -> wall, mixed(wall + 1 ground px at sub(1,1)) -> fallback]
  // Row 1 tiles (height 1 px): [pure sky, pure surveyed wall -> surveyed, wall w/ pane -> fallback(mirrors=true)/wall(mirrors=false), sky+soft -> soft, pure ground, pure soft]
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
  const WATER = packSurf(5) // single-hit water -> wall (HAS_WATER)
  const SURVEYED = (packSurf(9, { face: 1 }) | 0x20000000) >>> 0 // upright surveyed plaster -> surveyed (bucket 5)
  const WALL_PANE = packSurf(8, { pane: true }) // brick behind a glass pane

  fillTile(0, 0, SKY, -1)
  fillTile(1, 0, GROUND)
  fillTile(2, 0, WALL)
  fillTile(3, 0, SOFT)
  fillTile(4, 0, WATER)
  fillTile(5, 0, WALL) // partial 1-px wide edge tile at x=80
  setPx(80, 15, GROUND) // single ground pixel in bottom-right of partial edge tile -> mixed!

  fillTile(0, 1, SKY, -1)
  fillTile(1, 1, SURVEYED)
  fillTile(2, 1, WALL_PANE, 12, 4) // pane hit -> clear (fallback 0) when mirrors=true, wall when mirrors=false
  fillTile(3, 1, SKY, -1)
  setPx(3 * 16 + 1, 16, SOFT) // sky + soft on 1-px tall bottom edge tile -> soft bucket (4)!
  fillTile(4, 1, GROUND)
  fillTile(5, 1, SOFT) // 1x1 corner tile at (80, 16)!

  const got = classifyShadeTiles16(vis0W, vis1, W, H, true)
  assert.deepEqual(got.grid, [6, 2])
  assert.equal(got.maxTiles, 12)
  // Expected tile counts with mirrors=true:
  // fallback(0): (5,0), (2,1) => 2 tiles, 2 spans
  // sky(1):      (0,0), (0,1) => 2 tiles, 2 spans
  // ground(2):   (1,0), (4,1) => 2 tiles, 2 spans
  // wall(3):     (2,0), (4,0) => 2 tiles, 2 spans
  // soft(4):     (3,0), (3,1), (5,1) => 3 tiles, 3 spans
  // surveyed(5): (1,1) => 1 tile, 1 span
  assert.deepEqual(got.tileCounts, [2, 2, 2, 2, 3, 1])
  assert.deepEqual(got.counts, [2, 2, 2, 2, 3, 1])
  assert.equal(got.totalSpans, 12)
  assert.equal(got.tileCounts.reduce((a, b) => a + b, 0), 12, 'sum(tileCounts) == numTiles')

  // Verify DrawIndirectParameters, strict scanline order, and exact disjoint tile coverage across coalesced spans.
  const seen = new Set()
  for (let b = 0; b < SHADE_TILE_BUCKETS; b++) {
    const off = b * SHADE_TILE_ARGS_STRIDE_U32
    assert.equal(got.args[off + 0], 6, `bucket ${b} vertexCount`)
    assert.equal(got.args[off + 1], got.counts[b], `bucket ${b} span instanceCount`)
    assert.equal(got.args[off + 2], 0, `bucket ${b} firstVertex`)
    assert.equal(got.args[off + 3], 0, `bucket ${b} firstInstance`)
    let prevTy = -1, prevEnd = -1
    for (let k = 0; k < got.counts[b]; k++) {
      const packed = got.lists[b * got.maxTiles + k]
      const [tx0, spanLen, ty] = unpackShadeTileSpan(packed)
      assert.ok(tx0 >= 0 && spanLen >= 1 && tx0 + spanLen <= 6 && ty >= 0 && ty < 2)
      if (ty === prevTy) assert.ok(tx0 > prevEnd, `bucket ${b}: non-adjacent scanline order on row ${ty}`)
      else assert.ok(ty > prevTy, `bucket ${b}: top-to-bottom row order`)
      prevTy = ty; prevEnd = tx0 + spanLen
      for (let tx = tx0; tx < tx0 + spanLen; tx++) {
        const key = `${tx},${ty}`
        assert.ok(!seen.has(key), `tile ${key} emitted twice`)
        seen.add(key)
      }
    }
  }
  assert.equal(seen.size, 12, 'every in-bounds tile is covered by exactly one span in one bucket')

  // With mirrors=false, tile (2,1) (brick behind pane) is pure wall instead of fallback 0!
  const noMirrors = classifyShadeTiles16(vis0W, vis1, W, H, false)
  assert.deepEqual(noMirrors.tileCounts, [1, 2, 2, 3, 3, 1])
  assert.deepEqual(noMirrors.counts, [1, 2, 2, 3, 3, 1])
  assert.equal(noMirrors.tileCounts.reduce((a, b) => a + b, 0), 12)

  // Every odd/edge dimension from 1x1 up to 33x33 coalesces a uniform wall frame into exactly `tilesY` full-width spans!
  for (const [ew, eh] of [[1, 1], [15, 15], [16, 16], [17, 16], [16, 17], [17, 18], [31, 33]]) {
    const g = new Uint32Array(ew * eh).fill(WALL)
    const r = classifyShadeTiles16(g, null, ew, eh, true)
    assert.equal(r.tileCounts[CLASS_WALL], r.grid[0] * r.grid[1])
    assert.equal(r.counts[CLASS_WALL], r.grid[1], `uniform ${ew}x${eh} coalesces to 1 span per row (${r.grid[1]})`)
    assert.equal(r.totalSpans, r.grid[1])
  }

  // Coalesce oracle handles worst-case checkerboard and out-of-range bucket clamping safely.
  const checker = new Uint32Array(10 * 3)
  for (let y = 0; y < 3; y++) for (let x = 0; x < 10; x++) checker[y * 10 + x] = (x + y) & 1 ? CLASS_SKY : CLASS_WALL
  const chk = coalesceShadeTileSpans(checker, 10, 3)
  assert.equal(chk.totalSpans, 30, 'alternating checkerboard emits 1 span per tile without overflow')
  assert.equal(chk.counts[CLASS_SKY], 15)
  assert.equal(chk.counts[CLASS_WALL], 15)
})

test('cs_refl_classify Bayer-loop reuse + early-out matches full 256-pixel scan across 500 seeded tiles and all edge sizes', () => {
  const bayer = [[0, 0], [1, 1], [1, 0], [0, 1]]
  const popcount = (x) => { let n = 0; for (let v = x >>> 0; v; v &= v - 1) n++; return n }
  let seed = 0x51a7e123
  const nextU32 = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed }
  const WALL_SURV = (1 << CLASS_WALL) | (1 << TILE_CLASS_SURVEYED)
  const palette = [0, packSurf(6), packSurf(7), packSurf(8), packSurf(9), (packSurf(9, { face: 1 }) | 0x20000000) >>> 0, packSurf(12), packSurf(1), packSurf(3), packSurf(13), packSurf(5), packSurf(11), packSurf(8, { pane: true })]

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
              localClassMask |= 1 << shadeTileClassOf(p, hit ? 1 : -1, pane)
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
          localClassMask |= 1 << shadeTileClassOf(p, hit ? 1 : -1, pane)
        }
        const initSolid = localClassMask & ~(1 << CLASS_SKY)
        const canBePure = (localClassMask & (1 << CLASS_CLEAR)) === 0
          && (popcount(initSolid) <= 1 || (initSolid & ~WALL_SURV) === 0)
        if (loadedSubs !== 15 && canBePure) {
          for (let sub = 0; sub < 4; sub++) {
            if ((loadedSubs & (1 << sub)) !== 0) continue
            const rx = hx * 2 + bayer[sub][0], ry = hy * 2 + bayer[sub][1]
            if (rx < w && ry < h) {
              const p = vis0W[ry * w + rx]
              const hit = ((p >>> 23) & 1) !== 0
              const pane = mirrors && ((p >>> 24) & 1) !== 0
              localClassMask |= 1 << shadeTileClassOf(p, hit ? 1 : -1, pane)
              const curSolid = localClassMask & ~(1 << CLASS_SKY)
              if ((localClassMask & (1 << CLASS_CLEAR)) !== 0 || (popcount(curSolid) > 1 && (curSolid & ~WALL_SURV) !== 0)) break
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
  const spansFn = extractWgslFn(wgsl, 'cs_shade_tile_spans')
  assert.equal((classifyFn.match(/workgroupBarrier\(\)/g) ?? []).length, 3, 'no extra workgroup barriers in cs_refl_classify')
  assert.equal((spansFn.match(/workgroupBarrier\(\)/g) ?? []).length, 2, '2 uniform workgroup barriers in cs_shade_tile_spans')
  assert.equal((spansFn.match(/\breturn\b/g) ?? []).length, 0, 'cs_shade_tile_spans has zero early returns before barriers')
  assert.match(classifyFn, /@builtin\(workgroup_id\)\s+wid:\s*vec3u/)
  assert.match(classifyFn, /shadeTileClassOf\(/)
  assert.match(classifyFn, /shadeTileBucketOfMask\(/)
  assert.match(classifyFn, /atomicOr\(&wgTileMask, localClassMask\)/)
  assert.match(classifyFn, /tileGridRW\[gridIdx\]\s*=/)
  assert.doesNotMatch(classifyFn, /atomicAdd\(&tileArgsRW/, 'cs_refl_classify emits zero global tileArgs atomics')
  assert.match(spansFn, /packShadeTileSpan\(tx0, spanLen, lidx\)/)
  assert.doesNotMatch(classifyFn, /\b(?:let|var)\s+(?:patch|half|far|filter|sample|cast|pass|from)\s*[:=]/)
  assert.doesNotMatch(spansFn, /\b(?:let|var)\s+(?:patch|half|far|filter|sample|cast|pass|from)\s*[:=]/)
  for (const fn of ['cs_refl_trace', 'cs_refl_denoise', 'cs_env_probe', 'reflLitHit']) {
    assert.doesNotMatch(extractWgslFn(wgsl, fn), /\b(?:tileArgsRW|tileListsRW|tileGridRW|wgTileMask|wgSpanRows|wgRowSpans)\b/, `${fn} stays isolated from tile lists`)
  }
  assert.doesNotMatch(classifyFn, /\b(?:wgSpanRows|wgRowSpans)\b/, 'cs_refl_classify stays isolated from span workgroup arrays')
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

function extractBraceBlock(src, marker) {
  const start = src.indexOf(marker)
  assert.ok(start >= 0, `expected block marker: ${marker}`)
  const open = src.indexOf('{', start)
  assert.ok(open >= 0, `expected opening brace after: ${marker}`)
  let depth = 0
  for (let i = open; i < src.length; i++) {
    if (src[i] === '{') depth++
    else if (src[i] === '}' && --depth === 0) return src.slice(open, i + 1)
  }
  assert.fail(`unbalanced braces after: ${marker}`)
}

function braceDepthAt(src, pos) {
  let depth = 0
  for (let i = 0; i < pos; i++) {
    if (src[i] === '/' && src[i + 1] === '/') {
      while (i < pos && src[i] !== '\n') i++
      continue
    }
    if (src[i] === '{') depth++
    else if (src[i] === '}') depth--
  }
  return depth
}

function wgslTypeBytes(typeExpr) {
  const t = typeExpr.trim()
  if (/^(?:u32|i32|f32|atomic<u32>|atomic<i32>)$/.test(t)) return 4
  const vec = t.match(/^vec([234])(?:u|i|f)$/)
  if (vec) return Number(vec[1]) * 4
  const arr = t.match(/^array<\s*([^,>]+?)\s*,\s*(\d+)u?\s*>$/)
  if (arr) return wgslTypeBytes(arr[1]) * Number(arr[2])
  assert.fail(`unsupported workgroup type for byte accounting: ${t}`)
}

test('cs_refl_classify defers vis1Tex loads behind v0.w pre-check and cs_shade_tile_spans stays <= 16 KiB shared memory with uniform barriers', () => {
  const wgsl = refl()
  const precheckFn = extractWgslFn(wgsl, 'maybeReflectivePacked')
  const classifyFn = extractWgslFn(wgsl, 'cs_refl_classify')
  const denoiseFn = extractWgslFn(wgsl, 'cs_refl_denoise')
  const spansFn = extractWgslFn(wgsl, 'cs_shade_tile_spans')

  // 1. maybeReflectivePacked is single-exit, reserved-name-free, and uses zero texture/memory loads.
  assert.equal((precheckFn.match(/\breturn\b/g) ?? []).length, 1, 'maybeReflectivePacked must be single-exit')
  assert.doesNotMatch(precheckFn, /\btextureLoad\b/, 'maybeReflectivePacked inspects only packed v0.w bits')
  assert.doesNotMatch(precheckFn, /\b(?:let|var)\s+(?:patch|half|far|filter|sample|cast|pass|from)\s*[:=]/)

  // 2. Inside cs_refl_classify's 4-subpixel Bayer loop, vis1Tex MUST be gated behind the v0.w pre-check (never loaded unconditionally).
  const bayerLoop = extractBraceBlock(classifyFn, 'for (var s = 0u; s < 4u; s++)')
  const vis0Pos = bayerLoop.indexOf('textureLoad(vis0Tex,')
  const precheckPos = bayerLoop.indexOf('maybeReflectivePacked(')
  const vis1Matches = [...bayerLoop.matchAll(/textureLoad\(\s*vis1Tex\b/g)]
  assert.ok(vis0Pos > 0 && precheckPos > vis0Pos, 'v0.w pre-check runs after vis0Tex load')
  assert.equal(vis1Matches.length, 1, 'exactly one gated vis1Tex load inside the 4-subpixel Bayer loop')
  assert.ok(vis1Matches[0].index > precheckPos, 'vis1Tex load occurs strictly after maybeReflectivePacked pre-check')
  assert.ok(
    braceDepthAt(bayerLoop, vis1Matches[0].index) >= 2,
    'vis1Tex load inside 4-subpixel loop must be nested inside a conditional guard (regression: unconditional vis1Tex load)',
  )
  assert.match(bayerLoop, /let\s+needReflV1\s*=\s*hitValid\s*&&\s*maybeReflectivePacked\(/, 'reflection vis1Tex gated on hitValid && maybeReflectivePacked')
  assert.match(bayerLoop, /let\s+needPaneV1\s*=\s*emitTiles\s*&&\s*rawIn\s*&&\s*tileMirrors\s*&&\s*\(\(packed >> 24u\) & 1u\) != 0u;/, 'mirror pane vis1Tex gated on tileMirrors && bit 24')
  assert.match(bayerLoop, /let\s+needGbufV1\s*=\s*doHalfGbuf\s*&&\s*sub == 0u\s*&&\s*hitValid;/, 'half-Gbuf vis1Tex gated on solid subpixel 0 only')
  assert.match(bayerLoop, /if\s*\(\s*!rawIn\s*&&\s*\(testedSubs & \(1u << effSub\)\) != 0u\s*\)/, 'out-of-bounds clamped subpixels skip duplicate vis0/vis1 loads')

  // Half-Gbuf fallback (!haveSub0) also gates vis1Tex on hitValid0 || needPane0 so sky texels do 0 vis1Tex loads.
  const sub0Fallback = extractBraceBlock(classifyFn, 'if (!haveSub0)')
  const sub0Vis1 = [...sub0Fallback.matchAll(/textureLoad\(\s*vis1Tex\b/g)]
  assert.equal(sub0Vis1.length, 1)
  assert.ok(braceDepthAt(sub0Fallback, sub0Vis1[0].index) >= 2, 'half-Gbuf !haveSub0 vis1Tex load must be guarded on solid/pane')

  // cs_refl_denoise also gates secondary Bayer subpixel vis1Tex loads behind maybeReflectivePacked.
  const denoiseLoop = extractBraceBlock(denoiseFn, 'for (var s = 1u; s < 4u; s++)')
  const denoiseVis1 = [...denoiseLoop.matchAll(/textureLoad\(\s*vis1Tex\b/g)]
  assert.equal(denoiseVis1.length, 1)
  assert.ok(denoiseLoop.indexOf('maybeReflectivePacked(') > 0 && denoiseVis1[0].index > denoiseLoop.indexOf('maybeReflectivePacked('))
  assert.ok(braceDepthAt(denoiseLoop, denoiseVis1[0].index) >= 2)

  // 3. Workgroup shared memory budget: cs_shade_tile_spans (and total module) strictly <= 16,384 B (WebGPU baseline cap),
  //    with uniform top-level workgroupBarrier() control flow and zero early returns.
  const wgVars = [...wgsl.matchAll(/var<workgroup>\s+(\w+)\s*:\s*([^;]+);/g)].map((m) => ({
    name: m[1],
    type: m[2].trim(),
    bytes: wgslTypeBytes(m[2]),
  }))
  assert.ok(wgVars.length >= 4, 'expected module workgroup variables')
  const moduleWgBytes = wgVars.reduce((s, v) => s + v.bytes, 0)
  const spansWgBytes = wgVars
    .filter((v) => new RegExp(`\\b${v.name}\\b`).test(spansFn))
    .reduce((s, v) => s + v.bytes, 0)
  const classifyWgBytes = wgVars
    .filter((v) => new RegExp(`\\b${v.name}\\b`).test(classifyFn))
    .reduce((s, v) => s + v.bytes, 0)
  assert.ok(spansWgBytes > 0 && spansWgBytes <= 16_384, `cs_shade_tile_spans shared memory ${spansWgBytes} B exceeds 16,384 B WebGPU limit`)
  assert.ok(classifyWgBytes > 0 && classifyWgBytes <= 16_384, `cs_refl_classify shared memory ${classifyWgBytes} B exceeds 16,384 B WebGPU limit`)
  assert.ok(moduleWgBytes <= 16_384, `module total workgroup memory ${moduleWgBytes} B exceeds 16,384 B WebGPU limit`)
  assert.equal(spansWgBytes, (1536 + 2304) * 4, 'wgSpanRows (6,144 B) + wgRowSpans (9,216 B) == 15,360 B')

  // Verify every workgroupBarrier() in cs_shade_tile_spans and cs_refl_classify executes at top-level depth 1 (uniform control flow).
  for (const [name, fnBody, expectedBarriers] of [
    ['cs_refl_classify', classifyFn, 3],
    ['cs_shade_tile_spans', spansFn, 2],
  ]) {
    const fnBlock = fnBody.slice(fnBody.indexOf('{'))
    const barriers = [...fnBlock.matchAll(/workgroupBarrier\(\)/g)]
    assert.equal(barriers.length, expectedBarriers, `${name}: expected ${expectedBarriers} barriers`)
    for (const b of barriers) {
      assert.equal(braceDepthAt(fnBlock, b.index), 1, `${name}: workgroupBarrier() must sit at uniform top-level scope`)
    }
  }
  assert.equal((spansFn.match(/\breturn\b/g) ?? []).length, 0, 'cs_shade_tile_spans has zero returns')
  assert.match(spansFn, /wgRowSpans\[cacheBase \+ rowTotal\]\s*=/, 'cs_shade_tile_spans caches row runs in workgroup memory')
  assert.match(spansFn, /if\s*\(\s*rowTotal <= rowCap\s*\)/, 'cs_shade_tile_spans reads cached spans when row fits and falls back cleanly on overflow')
})

test('deferred vis1Tex pre-check + OOB alias skip and wgRowSpans fast/overflow paths match reference outputs bit-for-bit', () => {
  const bayer = [[0, 0], [1, 1], [1, 0], [0, 1]]
  const canWetCpu = (stuff, faceIdx) => faceIdx === 3 && (stuff === 6 || stuff === 7 || stuff === 2 || stuff === 8 || stuff === 9 || stuff === 10 || stuff === 12 || stuff === 14)
  const glassStockCpu = (packed) => (packed & 15) === 11 && (packed & 128) !== 0 && (((packed >>> 8) & 255) >= 16) && (((packed >>> 8) & 255) < 248)
  const windowGlassCpu = (packed) => (packed & 15) === 11 && !glassStockCpu(packed)
  const maybeReflCpu = (packed, wetFrame) => {
    const rawStuff = packed & 15
    const faceIdx = (packed >>> 20) & 7
    const isGlass = windowGlassCpu(packed)
    const maybeWater = rawStuff === 5 && faceIdx === 3
    const maybeWet = wetFrame && canWetCpu(rawStuff, faceIdx)
    const maybeSpec = ((packed & 128) !== 0 && !glassStockCpu(packed) && rawStuff !== 13) || rawStuff === 12
    return isGlass || maybeWater || maybeWet || maybeSpec
  }
  // Exact mirror of classifyPixel's hitRefl decision (synthetic distance check for water/wet/spec/glass).
  const hitReflCpu = (packed, v1x, wetFrame) => {
    if ((((packed >>> 23) & 1) === 0) || v1x < 0) return false
    const rawStuff = packed & 15
    const faceIdx = (packed >>> 20) & 7
    const polished = (packed & 128) !== 0 && !glassStockCpu(packed) && rawStuff !== 13
    const isGlass = windowGlassCpu(packed)
    const maybeWater = rawStuff === 5 && faceIdx === 3
    const maybeWet = wetFrame && canWetCpu(rawStuff, faceIdx) && v1x < 3200
    const maybeSpec = polished || (rawStuff === 12 && v1x < 2400)
    if (!(isGlass || maybeWater || maybeWet || maybeSpec)) return false
    if (isGlass) return v1x < 1500
    if (maybeWater) return v1x < 6000
    if (maybeSpec) return v1x < 2400
    return maybeWet && v1x < 3200
  }

  // Exhaustive superset invariant: hitReflCpu => hitValid && maybeReflCpu for every material/face/polished/glassStock/wet state.
  for (const wetFrame of [false, true]) {
    for (let stuff = 0; stuff < 16; stuff++) {
      for (let face = 0; face < 7; face++) {
        for (const pol of [0, 128]) {
          for (const ci of [0, 32, 248]) {
            for (const hit of [false, true]) {
              const packed = packSurf(stuff, { hit, face, ci }) | pol
              for (const v1x of [-1, 10, 2800, 5000]) {
                if (hitReflCpu(packed, v1x, wetFrame)) {
                  assert.ok(hit && maybeReflCpu(packed, wetFrame), `superset violated: stuff=${stuff} face=${face} pol=${pol} ci=${ci} wet=${wetFrame}`)
                }
              }
            }
          }
        }
      }
    }
  }

  // Measure deferred vis1Tex loads on pure sky & pure dry matte 2x2 blocks, plus odd-dimension parity across all bayerStart.
  const SKY = 0
  const BRICK = packSurf(8, { face: 1 })
  const GLASS = packSurf(11, { face: 1 })
  const PANE_WALL = packSurf(8, { face: 1, pane: true })
  const PANE_SKY = packSurf(0, { hit: false, face: 0, pane: true })
  const ASPHALT_TOP = packSurf(6, { face: 3 })
  const STEEL_FAR = packSurf(12, { face: 1 })
  const samples = [
    [SKY, -1, -1],
    [BRICK, 40, -1],
    [GLASS, 40, -1],
    [PANE_WALL, 40, 10],
    [PANE_SKY, -1, 10],
    [ASPHALT_TOP, 40, -1],
    [STEEL_FAR, 3000, -1],
  ]
  const runBlock = (blockPx, dims, { bayerStart, doHalfGbuf, wetFrame, tileMirrors, deferred }) => {
    const [W, H] = dims
    let picked = false, pickedSub = 0, localClassMask = 0, loadedSubs = 0, testedSubs = 0, vis1Loads = 0
    let haveSub0 = false, sub0Hit = false, sub0T = -1
    for (let s = 0; s < 4; s++) {
      const sub = (bayerStart + s) & 3
      const [ox, oy] = bayer[sub]
      const inX = ox < W, inY = oy < H, rawIn = inX && inY
      const effX = inX ? ox : 0, effY = inY ? oy : 0
      const effSub = effX ? (effY ? 1 : 2) : (effY ? 3 : 0)
      if (deferred && !rawIn && (testedSubs & (1 << effSub)) !== 0) {
        loadedSubs |= 1 << sub
        continue
      }
      testedSubs |= 1 << effSub
      const fx = Math.min(ox, W - 1), fy = Math.min(oy, H - 1)
      const [packed, v1x, v1y] = blockPx[fy * W + fx]
      const hitValid = ((packed >>> 23) & 1) !== 0
      const needReflV1 = hitValid && maybeReflCpu(packed, wetFrame)
      const needPaneV1 = rawIn && tileMirrors && ((packed >>> 24) & 1) !== 0
      const needGbufV1 = doHalfGbuf && sub === 0 && hitValid
      const needV1 = !deferred || needReflV1 || needPaneV1 || needGbufV1
      let lv1x = -1, lv1y = 0
      if (needV1) { vis1Loads++; lv1x = v1x; lv1y = v1y }
      loadedSubs |= 1 << sub
      if (rawIn) {
        const paneMet = needPaneV1 && lv1y >= 0
        const hitT = needV1 ? lv1x : (hitValid ? 1 : -1)
        localClassMask |= 1 << shadeClassOf(packed, hitT, paneMet)
      }
      if (sub === 0) { haveSub0 = true; if (doHalfGbuf) { sub0Hit = lv1x >= 0; sub0T = lv1x } }
      if (needReflV1 && hitReflCpu(packed, lv1x, wetFrame)) {
        picked = true
        pickedSub = sub
        break
      }
    }
    if (doHalfGbuf && !haveSub0) {
      const [packed, v1x, v1y] = blockPx[0]
      const hitValid0 = ((packed >>> 23) & 1) !== 0
      const needPane0 = tileMirrors && ((packed >>> 24) & 1) !== 0
      let lv1x = -1, lv1y = 0
      if (!deferred || hitValid0 || needPane0) { vis1Loads++; lv1x = v1x; lv1y = v1y }
      loadedSubs |= 1
      const paneMet0 = needPane0 && lv1y >= 0
      localClassMask |= 1 << shadeClassOf(packed, lv1x, paneMet0)
      sub0Hit = lv1x >= 0
      sub0T = lv1x
    }
    return { picked, pickedSub, localClassMask, sub0Hit, sub0T, vis1Loads }
  }

  // Pure sky block: 0 vis1Tex loads even with half-Gbuf ON (vs 4 before).
  const skyRes = runBlock([[SKY, -1, -1], [SKY, -1, -1], [SKY, -1, -1], [SKY, -1, -1]], [2, 2], { bayerStart: 1, doHalfGbuf: true, wetFrame: false, tileMirrors: true, deferred: true })
  assert.equal(skyRes.vis1Loads, 0, 'sky block does 0 vis1Tex loads')
  assert.equal(skyRes.picked, false)
  assert.equal(skyRes.sub0Hit, false)
  // Pure dry matte block: 1 vis1Tex load with half-Gbuf ON (75% cut), 0 with half-Gbuf OFF (100% cut).
  const matteOn = runBlock([[BRICK, 40, -1], [BRICK, 40, -1], [BRICK, 40, -1], [BRICK, 40, -1]], [2, 2], { bayerStart: 2, doHalfGbuf: true, wetFrame: false, tileMirrors: true, deferred: true })
  const matteOff = runBlock([[BRICK, 40, -1], [BRICK, 40, -1], [BRICK, 40, -1], [BRICK, 40, -1]], [2, 2], { bayerStart: 2, doHalfGbuf: false, wetFrame: false, tileMirrors: true, deferred: true })
  assert.equal(matteOn.vis1Loads, 1, 'dry matte block with half-Gbuf loads only subpixel 0 vis1Tex')
  assert.equal(matteOff.vis1Loads, 0, 'dry matte block without half-Gbuf loads 0 vis1Tex')

  // Seeded parity across odd/even 2x2 blocks (1x1, 2x1, 1x2, 2x2), all bayerStart, wet/dry, gbuf, mirrors.
  let sSeed = 0xc0ffee11
  const next = () => { sSeed = (Math.imul(sSeed, 1664525) + 1013904223) >>> 0; return sSeed }
  for (const dims of [[1, 1], [2, 1], [1, 2], [2, 2]]) {
    for (let trial = 0; trial < 80; trial++) {
      const block = Array.from({ length: dims[0] * dims[1] }, () => samples[next() % samples.length])
      const opts = { bayerStart: trial & 3, doHalfGbuf: (trial & 4) !== 0, wetFrame: (trial & 8) !== 0, tileMirrors: (trial & 16) !== 0 }
      const ref = runBlock(block, dims, { ...opts, deferred: false })
      const opt = runBlock(block, dims, { ...opts, deferred: true })
      assert.equal(opt.picked, ref.picked)
      assert.equal(opt.pickedSub, ref.pickedSub)
      assert.equal(opt.localClassMask, ref.localClassMask)
      if (opts.doHalfGbuf) {
        assert.equal(opt.sub0Hit, ref.sub0Hit)
        assert.equal(opt.sub0T, ref.sub0T)
      }
      assert.ok(opt.vis1Loads <= ref.vis1Loads)
    }
  }

  // 4. CPU parity mirror of cs_shade_tile_spans wgRowSpans cache (fast path + overflow fallback) across row counts.
  const SHADE_TILE_SPAN_CACHE = 2304
  const runSpansKernelCpu = (tileGrid, cols, rows) => {
    const stride = cols * rows
    const wgRowSpans = new Uint32Array(SHADE_TILE_SPAN_CACHE)
    const rowCounts = Array.from({ length: SHADE_TILE_BUCKETS }, () => new Uint32Array(rows))
    const rowTotals = new Uint32Array(rows)
    const rawRowCap = Math.floor(SHADE_TILE_SPAN_CACHE / rows)
    const rowCap = (rawRowCap & 1) === 0 && rawRowCap > 1 ? rawRowCap - 1 : rawRowCap
    assert.ok(rowCap >= 9 && (rowCap & 1) === 1, `rows=${rows}: odd conflict-free rowCap=${rowCap}`)
    assert.ok(rows * rowCap <= SHADE_TILE_SPAN_CACHE, `rows=${rows}: ${rows * rowCap} <= ${SHADE_TILE_SPAN_CACHE}`)
    let cachedRows = 0, overflowRows = 0
    for (let lidx = 0; lidx < rows; lidx++) {
      const cacheBase = lidx * rowCap
      const rowBase = lidx * cols
      let curB = tileGrid[rowBase] < SHADE_TILE_BUCKETS ? tileGrid[rowBase] : 0
      let tx0 = 0, rowTotal = 0
      for (let tx = 1; tx <= cols; tx++) {
        const nextB = tx < cols ? (tileGrid[rowBase + tx] < SHADE_TILE_BUCKETS ? tileGrid[rowBase + tx] : 0) : SHADE_TILE_BUCKETS
        if (nextB !== curB) {
          const spanLen = tx - tx0
          if (rowTotal < rowCap) wgRowSpans[cacheBase + rowTotal] = ((tx0 & 1023) | (((spanLen - 1) & 1023) << 10) | (curB << 20)) >>> 0
          rowTotal++
          rowCounts[curB][lidx]++
          curB = nextB
          tx0 = tx
        }
      }
      rowTotals[lidx] = rowTotal
    }
    const counts = Array.from({ length: SHADE_TILE_BUCKETS }, () => 0)
    for (let b = 0; b < SHADE_TILE_BUCKETS; b++) {
      let sum = 0
      for (let r = 0; r < rows; r++) { const cnt = rowCounts[b][r]; rowCounts[b][r] = sum; sum += cnt }
      counts[b] = sum
    }
    const lists = new Uint32Array(SHADE_TILE_BUCKETS * stride)
    for (let lidx = 0; lidx < rows; lidx++) {
      const off = Array.from({ length: SHADE_TILE_BUCKETS }, (_, b) => rowCounts[b][lidx])
      if (rowTotals[lidx] <= rowCap) {
        cachedRows++
        const cacheBase = lidx * rowCap
        for (let k = 0; k < rowTotals[lidx]; k++) {
          const entry = wgRowSpans[cacheBase + k]
          const b = entry >>> 20
          const tx0 = entry & 1023
          const spanLen = ((entry >>> 10) & 1023) + 1
          lists[b * stride + off[b]++] = packShadeTileSpan(tx0, spanLen, lidx)
        }
      } else {
        overflowRows++
        const rowBase = lidx * cols
        let curB = tileGrid[rowBase] < SHADE_TILE_BUCKETS ? tileGrid[rowBase] : 0
        let tx0 = 0
        for (let tx = 1; tx <= cols; tx++) {
          const nextB = tx < cols ? (tileGrid[rowBase + tx] < SHADE_TILE_BUCKETS ? tileGrid[rowBase + tx] : 0) : SHADE_TILE_BUCKETS
          if (nextB !== curB) {
            lists[curB * stride + off[curB]++] = packShadeTileSpan(tx0, tx - tx0, lidx)
            curB = nextB
            tx0 = tx
          }
        }
      }
    }
    return { counts, lists, cachedRows, overflowRows }
  }

  for (const [cols, rows] of [[1, 1], [17, 2], [120, 68], [160, 64], [212, 81], [215, 90], [64, 256]]) {
    const grid = new Uint32Array(cols * rows)
    for (let r = 0; r < rows; r++) {
      for (let x = 0; x < cols; x++) {
        // Mix sparse sky/wall runs (cached path) and alternating checkerboard rows (overflow fallback!).
        grid[r * cols + x] = (r % 7 === 0) ? ((x & 1) ? CLASS_SKY : CLASS_WALL) : Math.min(SHADE_TILE_BUCKETS - 1, Math.floor((x * SHADE_TILE_BUCKETS) / cols))
      }
    }
    const exp = coalesceShadeTileSpans(grid, cols, rows)
    const got = runSpansKernelCpu(grid, cols, rows)
    assert.deepEqual(got.counts, exp.counts, `${cols}x${rows}: span counts match`)
    assert.deepEqual(got.lists, exp.lists, `${cols}x${rows}: packed span lists bit-identical`)
    assert.ok(got.cachedRows > 0, `${cols}x${rows}: sparse rows take shared-memory fast path`)
    if (cols > 60) assert.ok(got.overflowRows > 0, `${cols}x${rows}: checkerboard rows exercise overflow fallback cleanly`)
  }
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
          const run = { label: desc.label ?? '', pipeline: null, groups: [], size: null, dispatches: [] }
          computePasses.push(run)
          return {
            setPipeline(p) { run.pipeline = p },
            setBindGroup(i, g) { run.groups[i] = g },
            dispatchWorkgroups(...size) {
              run.size ??= size
              run.dispatches.push({ pipeline: run.pipeline?.label ?? '', size })
            },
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
  assert.equal(storageBufs.length, 7, '2 world + 2 refl + 3 tile (args/lists/grid) storage buffers')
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

  // First draw at 64x64 -> 4x4 tiles (maxTiles=16: 384 B lists + 64 B grid).
  const f1 = drawAt([64, 64])
  assert.equal(m.tileLists, true)
  assert.equal(m.tileListsRan, true)
  assert.ok(m.tileListsBuf && m.tileGridBuf && m.tileArgsBuf)
  assert.equal(m.tileListsBuf.size, 16 * SHADE_TILE_BUCKETS * 4)
  assert.equal(m.tileGridBuf.size, 16 * 4)
  assert.equal(m.tileArgsBuf.size, SHADE_TILE_ARGS_BYTES)
  assert.ok((m.tileArgsBuf.usage & GPUBufferUsage.INDIRECT) !== 0, 'tileArgsBuf has INDIRECT usage for S7b')
  assert.ok((m.tileArgsBuf.usage & GPUBufferUsage.STORAGE) !== 0)
  assert.ok((m.tileListsBuf.usage & GPUBufferUsage.STORAGE) !== 0)
  assert.ok((m.tileGridBuf.usage & GPUBufferUsage.STORAGE) !== 0)
  assert.equal(m.tileMaxTiles, 16)
  assert.deepEqual(m.tileGrid, [4, 4])
  assert.ok(f1.tileReset && f1.tileReset.size === SHADE_TILE_ARGS_BYTES && f1.tileReset.src.label === 'march-shade-tile-args-reset')
  assert.deepEqual(Array.from(new Uint32Array(m.tileArgsBuf.raw)), Array.from(SHADE_TILE_ARGS_RESET))
  assert.deepEqual(Array.from(f1.params.slice(12, 16)), [4, 4, 16, 3], 'tilesX, tilesY, maxTiles, emit|mirrors')
  assert.deepEqual(f1.surface.size, [4, 4, 1], '8x8 half-res workgroups == 16x16 full-res tiles')
  assert.deepEqual(f1.surface.dispatches, [
    { pipeline: 'march-refl-classify', size: [4, 4, 1] },
    { pipeline: 'march-shade-tile-spans', size: [1, 1, 1] },
  ], 'cs_shade_tile_spans dispatches (1,1,1) inside the same compute pass right after cs_refl_classify')
  assert.equal(f1.surface.groups[1].entries.find((e) => e.binding === 28).resource.buffer, m.tileArgsBuf)
  assert.equal(f1.surface.groups[1].entries.find((e) => e.binding === 29).resource.buffer, m.tileListsBuf)
  assert.equal(f1.surface.groups[1].entries.find((e) => e.binding === 30).resource.buffer, m.tileGridBuf)

  // Readback helper reads 6 buckets + tileCounts + vertexCounts=6 cleanly.
  const stats = await m.readShadeTileStats()
  assert.deepEqual(stats, {
    counts: [0, 0, 0, 0, 0, 0],
    tileCounts: [16, 0, 0, 0, 0, 0],
    vertexCounts: [6, 6, 6, 6, 6, 6],
    totalSpans: 0,
    totalTiles: 16,
    grid: [4, 4],
    maxTiles: 16,
  })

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
  assert.equal(offFrame.surface.dispatches.length, 1, 'tileListsOff skips cs_shade_tile_spans dispatch')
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
  assert.equal(drawAt([64, 64]).tileReset.size, SHADE_TILE_ARGS_BYTES)

  // Resize up to Ultra 3384x1289: old tileListsBuf & tileGridBuf destroyed, new buffers exact (412,128 B + 68,688 B).
  const smallListBuf = m.tileListsBuf
  const smallGridBuf = m.tileGridBuf
  const ultra = drawAt([3384, 1289])
  assert.equal(smallListBuf.destroyCount, 1, 'old tileListsBuf destroyed on resize')
  assert.equal(smallGridBuf.destroyCount, 1, 'old tileGridBuf destroyed on resize')
  assert.notEqual(m.tileListsBuf, smallListBuf)
  assert.equal(m.tileMaxTiles, 212 * 81)
  assert.equal(m.tileListsBuf.size, 212 * 81 * SHADE_TILE_BUCKETS * 4)
  assert.equal(m.tileGridBuf.size, 212 * 81 * 4)
  assert.deepEqual(m.tileGrid, [212, 81])
  assert.deepEqual(ultra.surface.size, [212, 81, 1])
  assert.deepEqual(Array.from(ultra.params.slice(12, 16)), [212, 81, 17_172, 3])

  // Dynamic resolution shrink inside the same allocSize: 0 reallocs, tileGrid tracks viewport!
  const ultraBuf = m.tileListsBuf
  const ultraGridBuf = m.tileGridBuf
  const shrunk = drawAt([1692, 645], [3384, 1289], SHADOWS | MIRRORS)
  assert.equal(m.tileListsBuf, ultraBuf, 'steer shrink does not reallocate tileListsBuf')
  assert.equal(m.tileGridBuf, ultraGridBuf, 'steer shrink does not reallocate tileGridBuf')
  assert.equal(ultraBuf.destroyCount, 0)
  assert.equal(ultraGridBuf.destroyCount, 0)
  assert.deepEqual(m.tileGrid, [106, 41])
  assert.deepEqual(Array.from(shrunk.params.slice(12, 16)), [106, 41, 17_172, 3])

  // releaseScreenTargets destroys tileListsBuf + tileGridBuf and resets grid/maxTiles; next draw recreates cleanly.
  m.releaseScreenTargets()
  assert.equal(ultraBuf.destroyCount, 1, 'releaseScreenTargets destroys tileListsBuf')
  assert.equal(ultraGridBuf.destroyCount, 1, 'releaseScreenTargets destroys tileGridBuf')
  assert.equal(m.tileListsBuf, null)
  assert.equal(m.tileGridBuf, null)
  assert.equal(m.tileMaxTiles, 0)
  assert.deepEqual(m.tileGrid, [0, 0])
  assert.equal(m.tileListsRan, false)
  drawAt([128, 80])
  assert.equal(m.tileMaxTiles, 8 * 5)
  assert.deepEqual(m.tileGrid, [8, 5])

  // Exotic >4K-tall viewport (tilesY = 257 > SHADE_TILE_SPAN_MAX_ROWS = 256) cleanly skips span emission!
  assert.equal(SHADE_TILE_MAX_COLS, 1024)
  assert.equal(SHADE_TILE_SPAN_MAX_ROWS, 256)
  const tall = drawAt([320, 4112])
  assert.equal(m.tileListsRan, false, 'tilesY > 256 skips single-workgroup span coalescer cleanly')
  assert.equal(tall.surface.dispatches.length, 1)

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
  assert.equal(m.tileListsBuf.size, 20 * 12 * SHADE_TILE_BUCKETS * 4)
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
