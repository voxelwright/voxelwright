// Offline CPU unit tests for engine/perf/frame-debug.ts (#2883, Wave A2).
// Run via: node engine/perf/frame-debug.test.ts --unit  OR  node --test engine/perf/frame-debug.test.ts
import { strict as assert } from 'node:assert'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { crc32, inflateSync } from 'node:zlib'
import {
  BUCKET_PALETTE,
  computeOverdrawGrid,
  computeRgbDiffGrid,
  decodePaneMeta,
  decodeTexelColor,
  decodeVisPixel,
  decodeWallMeta,
  encodeRgbaPng,
  FACE_NAMES,
  findWorstDiffPixel,
  formatHeatmapSummary,
  formatPixelReport,
  isHeatmapKind,
  KIND_CHARGED_BIT,
  KIND_FINE_BIT,
  KIND_POLISHED_BIT,
  KIND_RUBBLE_BIT,
  MATERIAL_NAMES,
  packVis0W,
  parsePixelCoord,
  refinedRoad,
  refinedWall,
  renderHeatmapRgba,
  summarizePassDiffs,
  summarizeWorklistStats,
  unpackFace,
  unpackTriptychRgba,
  upscaleTileGrid,
  VIS_COATED_BIT,
  VIS_GROUND_BIT,
  VIS_GUTTER_BIT,
  VIS_HAS_PANE_BIT,
  VIS_HIT_VALID_BIT,
  VIS_UNKNOWN,
  VIS_WALL_BIT,
  visCoated,
} from './frame-debug.ts'
import { comparePixels } from './frame-lab-lib.mjs'
import { SHADE_CLASS_NAMES, SHADE_CLASS_OF_STUFF, shadeClassOf } from '../page/march-shade/shade-class.ts'
import { SHADE_TILE_BUCKET_NAMES, SHADE_TILE_BUCKETS, SHADE_TILE_SIZE } from '../page/march-shade/tile-lists.ts'
import { MATERIALS } from '../rules/blows.ts'

const COMMON_TS = fileURLToPath(new URL('../page/march-trace/common.ts', import.meta.url))
const WALL_SURFACE_TS = fileURLToPath(new URL('../page/wall-surface.ts', import.meta.url))
const VIS_TS = fileURLToPath(new URL('../page/march-trace/vis.ts', import.meta.url))

test('bit layout constants and material names stay in lockstep with common.ts, wall-surface.ts, vis.ts, and blows.ts', () => {
  const commonSrc = readFileSync(COMMON_TS, 'utf8')
  const wallSrc = readFileSync(WALL_SURFACE_TS, 'utf8')
  const visSrc = readFileSync(VIS_TS, 'utf8')

  assert.match(commonSrc, /const GROUND_BIT = 0x04000000u;/)
  assert.equal(VIS_GROUND_BIT, 0x04000000)

  assert.match(commonSrc, /const COATED = 0x02000000u;/)
  assert.equal(VIS_COATED_BIT, 0x02000000)

  assert.match(commonSrc, /fn packVis0W\(kind: u32, level: u32, faceIdx: u32, hitValid: bool, hasPane: bool, paneLevel: u32\) -> u32/)
  assert.match(commonSrc, /\(\(level & 15u\) << 16u\)/)
  assert.match(commonSrc, /\(\(faceIdx & 7u\) << 20u\)/)
  assert.match(commonSrc, /\(u32\(hitValid\) << 23u\)/)
  assert.match(commonSrc, /\(u32\(hasPane\) << 24u\)/)
  assert.match(commonSrc, /\(\(paneLevel & 15u\) << 25u\)/)
  assert.equal(VIS_HIT_VALID_BIT, 1 << 23)
  assert.equal(VIS_HAS_PANE_BIT, 1 << 24)

  assert.match(wallSrc, /return metaValue != 0\.0 && \(packed & 0x20000000u\) != 0u;/)
  assert.equal(VIS_WALL_BIT, 0x20000000)

  assert.match(visSrc, /const VIS_UNKNOWN: u32 = 1u;/)
  assert.equal(VIS_UNKNOWN, 1)
  assert.match(visSrc, /if \(nearGutter && \(ofKind & 31u\) == 6u && hit\.y > 0\.0\) \{ bits = 0x10000000u; \}/)
  assert.equal(VIS_GUTTER_BIT, 0x10000000)

  // Material names 1..15 match engine/rules/blows.ts (0 is 'none' vs 'air').
  assert.equal(MATERIAL_NAMES.length, 16)
  assert.equal(MATERIAL_NAMES[0], 'none')
  for (let i = 1; i < 16; i++) {
    assert.equal(MATERIAL_NAMES[i], MATERIALS[i])
  }
})

test('decodeVisPixel accurately decodes sky, VIS_UNKNOWN, all 16 materials, faces, flags, and negative cells', () => {
  // Sky / miss pixel
  const sky = decodeVisPixel([0, 0, 0, 0], [-1, -1, 0, 0], { x: 35, y: 17 })
  assert.equal(sky.hitValid, false)
  assert.equal(sky.hitValidBit, false)
  assert.equal(sky.unknown, false)
  assert.equal(sky.shadeClassName, 'sky')
  assert.equal(sky.pixelTileBucketName, 'sky')
  assert.deepEqual(sky.normal, [0, 0, 0])
  assert.deepEqual(sky.pixel, { x: 35, y: 17 })
  assert.deepEqual(sky.tile, { tx: 2, ty: 1, bucket: null, bucketName: null })

  // VIS_UNKNOWN sentinel from sparse coarse stage
  const unk = decodeVisPixel([0, 0, 0, VIS_UNKNOWN], [-1, -1, 0, 0])
  assert.equal(unk.unknown, true)
  assert.equal(unk.hitValid, false)
  assert.equal(unk.shadeClassName, 'sky')

  // All 16 materials match shadeClassOf parity
  for (let stuff = 0; stuff < 16; stuff++) {
    const packed = packVis0W(stuff | (42 << 8), 2, 3, true, false, 0)
    const decoded = decodeVisPixel([10, 20, 30, packed], [12.5, -1, 0, 0.08])
    assert.equal(decoded.stuff, stuff)
    assert.equal(decoded.material, MATERIAL_NAMES[stuff])
    assert.equal(decoded.colour, 42)
    assert.equal(decoded.level, 2)
    assert.equal(decoded.faceIdx, 3)
    assert.equal(decoded.face, '+Y')
    assert.deepEqual(decoded.normal, [0, 1, 0])
    assert.equal(decoded.normalSource, 'face')
    assert.equal(decoded.shadeClass, SHADE_CLASS_OF_STUFF[stuff])
    assert.equal(decoded.shadeClassName, SHADE_CLASS_NAMES[shadeClassOf(packed, 12.5, false)])
  }

  // All cardinal faces 0..6
  const expectedNormals: readonly (readonly [number, number, number])[] = [
    [0, 0, 0], [1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1],
  ]
  for (let f = 0; f <= 6; f++) {
    assert.deepEqual(unpackFace(f), expectedNormals[f])
    const d = decodeVisPixel([0, 0, 0, packVis0W(8, 0, f, true, false, 0)], [5, -1, 0, 0.2])
    assert.equal(d.face, FACE_NAMES[f])
    assert.deepEqual(d.normal, expectedNormals[f])
  }

  // Signed negative i32 cell coords + kind flags + nearGutter + tileBucket
  const negX = (-123) >>> 0
  const negY = (-45) >>> 0
  const negZ = (-999) >>> 0
  const kind = 6 | KIND_RUBBLE_BIT | KIND_CHARGED_BIT | KIND_FINE_BIT | KIND_POLISHED_BIT | (0xab << 8)
  const packed = (packVis0W(kind, 1, 1, true, false, 0) | VIS_GUTTER_BIT) >>> 0
  const d = decodeVisPixel([negX, negY, negZ, packed], [8.25, -1, 0, 0.12], { x: 16, y: 48, tileBucket: 2 })
  assert.deepEqual(d.cell, [-123, -45, -999])
  assert.equal(d.flags.rubble, true)
  assert.equal(d.flags.charged, true)
  assert.equal(d.flags.fine, true)
  assert.equal(d.flags.polished, true)
  assert.equal(d.flags.nearGutter, true)
  assert.equal(d.tile?.tx, 1)
  assert.equal(d.tile?.ty, 3)
  assert.equal(d.tile?.bucket, 2)
  assert.equal(d.tile?.bucketName, 'ground')
})

test('decodeVisPixel decodes GROUND_BIT refined roads, curbs, surveyed walls, coated glass, and transparent panes', () => {
  // 1. L0 hard ground with GROUND_BIT + road slope meta
  const gxCode = 1024 + 180 // grade.x = 0.1
  const gzCode = 1024 - 90  // grade.z = -0.05
  const roadMeta = 1 + (gxCode | (gzCode << 11))
  const roadPacked = (packVis0W(6, 0, 3, true, false, 0) | VIS_GROUND_BIT) >>> 0
  assert.equal(refinedRoad(roadPacked, roadMeta), true)
  const road = decodeVisPixel([1, 2, 3, roadPacked], [20, -1, roadMeta, 0.05])
  assert.equal(road.flags.groundBit, true)
  assert.equal(road.flags.refinedRoad, true)
  assert.equal(road.normalSource, 'road')
  const expectedRoadLen = Math.hypot(-0.1, 1, 0.05)
  assert.ok(Math.abs(road.normal[0] - (-0.1 / expectedRoadLen)) < 1e-6)
  assert.ok(Math.abs(road.normal[1] - (1 / expectedRoadLen)) < 1e-6)
  assert.ok(Math.abs(road.normal[2] - (0.05 / expectedRoadLen)) < 1e-6)

  // 2. Continuous curb face (meta <= -1024 && (packed & 0xff1f) === 0x0607)
  const curbPacked = packVis0W(0x0607, 0, 1, true, false, 0)
  const curbBits = 2047 // x = +1, z = 0
  const curbMeta = -(1024 + curbBits)
  const curb = decodeVisPixel([0, 0, 0, curbPacked], [4, -1, curbMeta, 0.25])
  assert.equal(curb.normalSource, 'curb')
  assert.ok(Math.abs(curb.normal[0] - 1) < 1e-6)
  assert.ok(Math.abs(curb.normal[1]) < 1e-6)
  assert.ok(Math.abs(curb.normal[2]) < 1e-6)

  // 3. Surveyed vertical wall (bit 29 + octant bits 30..31 + indoor + shade)
  const turn = 1024 // 90 deg -> sin=1, cos=0 => +X
  const ambBits = 16
  const sunBits = 42
  const wallMeta = 1 + turn + (ambBits << 12) + (sunBits << 17) + (1 << 23)
  const wallPacked = (packVis0W(9, 0, 1, true, false, 0) | VIS_WALL_BIT | (2 << 30)) >>> 0
  assert.equal(refinedWall(wallPacked, wallMeta), true)
  const wall = decodeVisPixel([5, 6, 7, wallPacked], [14, -1, wallMeta, 0.07])
  assert.equal(wall.flags.surveyedWall, true)
  assert.equal(wall.flags.refinedWall, true)
  assert.equal(wall.wallOctant, 2)
  assert.equal(wall.normalSource, 'wall')
  assert.ok(Math.abs(wall.normal[0] - 1) < 1e-5)
  assert.ok(Math.abs(wall.normal[2]) < 1e-5)
  assert.equal(wall.wallInfo?.indoor, true)
  assert.equal(wall.wallInfo?.plain, false)
  assert.equal(wall.wallInfo?.down, false)
  assert.ok(Math.abs((wall.wallInfo?.ambientShade ?? 0) - 16 / 31) < 1e-6)
  assert.ok(Math.abs((wall.wallInfo?.sunShade ?? 0) - 42 / 63) < 1e-6)
  assert.equal(wall.pixelTileBucket, 5)
  assert.equal(wall.pixelTileBucketName, 'surveyed')

  // Surveyed brick wall (stuff=8, VIS_WALL_BIT, face=+X, !hasPane) decodes to bucket 5 ('surveyed'),
  // while non-surveyed brick decodes to bucket 3 ('wall').
  const surveyedBrickPacked = (packVis0W(8, 0, 1, true, false, 0) | VIS_WALL_BIT) >>> 0
  const surveyedBrick = decodeVisPixel([5, 6, 7, surveyedBrickPacked], [14, -1, wallMeta, 0.07])
  assert.equal(surveyedBrick.material, 'brick')
  assert.equal(surveyedBrick.shadeClassName, 'wall')
  assert.equal(surveyedBrick.pixelTileBucket, 5)
  assert.equal(surveyedBrick.pixelTileBucketName, 'surveyed')
  const plainBrick = decodeVisPixel([5, 6, 7, packVis0W(8, 0, 1, true, false, 0)], [14, -1, 0, 0.07])
  assert.equal(plainBrick.pixelTileBucket, 3)
  assert.equal(plainBrick.pixelTileBucketName, 'wall')

  // 4. Downward-facing soffit / roof slope (negative wall meta, bit 22 = down)
  const roofMeta = -(1 + 0 + (512 << 12) + 0x400000)
  const roofInfo = decodeWallMeta(roofMeta)
  assert.equal(roofInfo.down, true)
  assert.equal(roofInfo.ambientShade, 1)
  const roof = decodeVisPixel([0, 0, 0, wallPacked], [30, -1, roofMeta, 0.03])
  assert.equal(roof.normalSource, 'wall')
  assert.ok(roof.normal[1] < -0.49 && roof.normal[1] > -0.51)

  // 5. Coated glass (no pane in front) vs pane in front (bits 25..28 = paneLevel)
  const coatedPacked = (packVis0W(11, 0, 5, true, false, 0) | VIS_COATED_BIT) >>> 0
  assert.equal(visCoated(coatedPacked), true)
  const coated = decodeVisPixel([0, 0, 0, coatedPacked], [10, -1, 0, 0.1])
  assert.equal(coated.flags.coated, true)
  assert.equal(coated.flags.hasPane, false)
  assert.equal(coated.paneLevel, null)
  assert.equal(coated.shadeClassName, 'clear')
  assert.equal(coated.pixelTileBucketName, 'wall')

  // 6. Transparent pane in front of brick wall (with paneMeta)
  // ci=77, kf=4, mainFace=5 (+Z), th=2 (r=2 -> 4*0.125=0.5 cells), outAgain=true, turn=16 (off=0 -> stored as 16^16 = 0)
  const paneMeta = 77 | (4 << 8) | (5 << 12) | (2 << 15) | (1 << 18) | (0 << 19)
  const panePacked = packVis0W(8, 1, 5, true, true, 3)
  assert.equal(visCoated(panePacked), false) // hasPane=true means bit 25 is paneLevel, NOT coated!
  const pane = decodeVisPixel([2, 3, 4, panePacked], [25, 11.5, paneMeta, 0.04], { mirrors: true })
  assert.equal(pane.flags.hasPaneBit, true)
  assert.equal(pane.flags.hasPane, true)
  assert.equal(pane.flags.coated, false)
  assert.equal(pane.paneLevel, 3)
  assert.equal(pane.shadeClassName, 'clear')
  assert.equal(pane.pixelTileBucketName, 'fallback')
  assert.equal(pane.paneInfo?.colour, 77)
  assert.equal(pane.paneInfo?.kindFlags, 4)
  assert.equal(pane.paneInfo?.face, '+Z')
  assert.equal(pane.paneInfo?.thicknessCells, 0.5)
  assert.equal(pane.paneInfo?.outAgain, true)
  assert.deepEqual(pane.paneInfo?.normal, [0, 0, 1])

  // Mirrors off suppresses hasPane, falling back to behind-the-pane brick wall
  const noMirrors = decodeVisPixel([2, 3, 4, panePacked], [25, 11.5, paneMeta, 0.04], { mirrors: false })
  assert.equal(noMirrors.flags.hasPane, false)
  assert.equal(noMirrors.paneInfo, null)
  assert.equal(noMirrors.shadeClassName, 'wall')

  // decodePaneMeta with rotated wall normal (turn = 24 -> off = +8 * (pi/2)/32 = pi/8)
  const rotMeta = 1 | (5 << 12) | ((24 ^ 16) << 19)
  const rotPane = decodePaneMeta(rotMeta)
  assert.ok(Math.abs(rotPane.normal[0] - Math.sin(Math.PI / 8)) < 1e-6)
  assert.ok(Math.abs(rotPane.normal[2] - Math.cos(Math.PI / 8)) < 1e-6)

  // Markdown report smoke check
  const md = formatPixelReport({ view: 'clay-calm', width: 1920, height: 1080, decoded: pane, shadeDrawn: { key: 'k0', tiled: true } })
  assert.match(md, /Pixel Inspection/)
  assert.match(md, /`brick`/)
  assert.match(md, /`clear`/)
  assert.match(md, /\| Pane \|/)
})

test('parsePixelCoord validates non-negative integer coordinates against frame bounds', () => {
  assert.deepEqual(parsePixelCoord('0,0', 1920, 1080), { x: 0, y: 0 })
  assert.deepEqual(parsePixelCoord(' 1919 , 1079 ', 1920, 1080), { x: 1919, y: 1079 })
  assert.throws(() => parsePixelCoord('-1,0', 1920, 1080), /Invalid --at-px/)
  assert.throws(() => parsePixelCoord('1.5,2', 1920, 1080), /Invalid --at-px/)
  assert.throws(() => parsePixelCoord('10,', 1920, 1080), /Invalid --at-px/)
  assert.throws(() => parsePixelCoord('10,20,30', 1920, 1080), /Invalid --at-px/)
  assert.throws(() => parsePixelCoord('1920,0', 1920, 1080), /out of bounds/)
  assert.throws(() => parsePixelCoord('0,1080', 1920, 1080), /out of bounds/)
  assert.throws(() => parsePixelCoord('0,0', 0, 1080), /positive integer/)
})

test('findWorstDiffPixel finds exact max-delta pixel, top-K distinct hotspots, non-finite diffs, and unpacks triptychs', () => {
  const w = 64, h = 48
  const base = new Uint8Array(w * h * 4).fill(100)
  const cand = new Uint8Array(base)

  // Bit-exact baseline
  const exact = findWorstDiffPixel(base, cand, w, h)
  assert.equal(exact.bitExact, true)
  assert.equal(exact.differingPixels, 0)
  assert.equal(exact.worst, null)
  assert.equal(exact.hotspots.length, 0)
  assert.equal(exact.maxLinf, 0)

  // Inject three distinct hotspot regions + a nearby duplicate inside region #1
  const setPx = (buf: Uint8Array, x: number, y: number, r: number, g: number, b: number) => {
    const i = (y * w + x) * 4
    buf[i] = r; buf[i + 1] = g; buf[i + 2] = b; buf[i + 3] = 255
  }
  setPx(cand, 50, 40, 240, 100, 100) // Linf = 140, L1 = 140 (Hotspot #1)
  setPx(cand, 51, 40, 220, 100, 100) // Linf = 120, same 16x16 region (should NOT take hotspot #2!)
  setPx(cand, 5, 6, 100, 190, 110)   // Linf = 90, L1 = 100 (Hotspot #2)
  setPx(cand, 32, 20, 140, 140, 140) // Linf = 40, L1 = 120 (Hotspot #3)

  const diff = findWorstDiffPixel(base, cand, w, h, { topK: 3, regionRadius: 16 })
  assert.equal(diff.bitExact, false)
  assert.equal(diff.differingPixels, 4)
  assert.equal(diff.nonFinitePixels, 0)
  assert.equal(diff.worst?.x, 50)
  assert.equal(diff.worst?.y, 40)
  assert.equal(diff.worst?.tx, Math.floor(50 / SHADE_TILE_SIZE))
  assert.equal(diff.worst?.ty, Math.floor(40 / SHADE_TILE_SIZE))
  assert.deepEqual(diff.worst?.delta, [140, 0, 0, 155])
  assert.equal(diff.worst?.linf, 140)
  assert.equal(diff.worst?.l1, 140)
  assert.equal(diff.hotspots.length, 3)
  assert.deepEqual(diff.hotspots.map((e) => [e.x, e.y]), [[50, 40], [5, 6], [32, 20]])
  assert.equal(diff.hotspots[0]?.regionDiffPixels, 2)

  // Float32 non-finite pixel wins as worst diff and serializes cleanly as "Infinity" (never null) in JSON
  const fb = new Float32Array(16).fill(1)
  const fc = new Float32Array(fb)
  fc[0] = 2 // pixel (0,0): Linf = 1
  fc[12] = Number.NaN // pixel (1,1): non-finite
  const nf = findWorstDiffPixel(fb, fc, 2, 2)
  assert.equal(nf.nonFinitePixels, 1)
  assert.equal(nf.worst?.x, 1)
  assert.equal(nf.worst?.y, 1)
  assert.equal(nf.worst?.nonFinite, true)
  assert.equal(nf.worst?.linf, 'Infinity')
  assert.equal(nf.worst?.l1, 'Infinity')
  assert.equal(nf.maxLinf, 'Infinity')
  const nfJson = JSON.parse(JSON.stringify(nf))
  assert.equal(nfJson.maxLinf, 'Infinity')
  assert.equal(nfJson.worst.linf, 'Infinity')
  assert.equal(nfJson.worst.cand[0], 'NaN')
  assert.equal(nfJson.worst.delta[0], 'NaN')

  // nonFinitePixels stays a pixel count and never takes Math.max against oracle.nonFiniteDiffs (a channel count)
  const nfWithOracle = findWorstDiffPixel(fb, fc, 2, 2, {
    oracle: {
      bitExact: false,
      allOutputsBitExact: false,
      differingPixels: 1,
      totalPixels: 4,
      nonFiniteDiffs: 12,
      maxChannelDiff: null,
      maxDeltaE: null,
      targetCount: 1,
    },
  })
  assert.equal(nfWithOracle.nonFinitePixels, 1)
  assert.equal(nfWithOracle.oracle?.nonFiniteDiffs, 12)

  // Triptych round-trip against frame-lab-lib comparePixels
  const a8 = new Uint8Array(4 * 3 * 4).fill(20)
  const b8 = new Uint8Array(a8)
  b8[(2 * 4 + 3) * 4] = 250 // pixel (3, 2) red spike
  const { rgb } = comparePixels('rgba8unorm', a8, b8, 4, true)
  assert.ok(rgb instanceof Uint8ClampedArray, 'expected preview triptych RGB buffer')
  const unpacked = unpackTriptychRgba(rgb, 4, 3)
  const fromTrip = findWorstDiffPixel(unpacked.baseRgba, unpacked.candRgba, 4, 3, { diffMask: unpacked.diffMask })
  assert.equal(fromTrip.worst?.x, 3)
  assert.equal(fromTrip.worst?.y, 2)
  assert.ok(typeof fromTrip.worst?.linf === 'number' && fromTrip.worst.linf > 150)

  const diffGrid = computeRgbDiffGrid(unpacked.baseRgba, unpacked.candRgba, 4, 3, unpacked.diffMask)
  assert.equal(diffGrid.length, 12)
  assert.equal(diffGrid[0], 0)
  assert.ok(diffGrid[2 * 4 + 3] > 150)
})

test('Blocker 3: vis0.w / HDR changes invisible in 8-bit preview panels never report bit-exact and still target changed pixel', () => {
  // Simulate rgba32uint vis0 where ONLY channel 3 (vis0.w) changes at pixel (2, 1):
  // comparePixels display panels 1 & 2 only show channels 0..2, so panels 1 & 2 are identical,
  // while panel 3 (diffMask) marks pixel (2, 1) red >= 32 and metrics.bitExact is false!
  const w = 4, h = 3
  const baseWords = new Uint32Array(w * h * 4)
  const candWords = new Uint32Array(baseWords)
  candWords[(1 * w + 2) * 4 + 3] = 0x04800006 // changed vis0.w only
  const { metrics, rgb } = comparePixels('rgba32uint', baseWords, candWords, w, true)
  assert.equal(metrics.bitExact, false)
  assert.equal(metrics.differingPixels, 1)
  assert.ok(rgb instanceof Uint8ClampedArray)

  const { baseRgba, candRgba, diffMask } = unpackTriptychRgba(rgb, w, h)
  // Confirm panels 1 & 2 are identical even though the raw vis0 target differed.
  assert.deepEqual(baseRgba, candRgba)
  assert.ok(diffMask[1 * w + 2] >= 32, 'panel 3 must mark changed pixel with red >= 32')

  const oracle = summarizePassDiffs([{ label: 'march-vis0', scratch: false, ...metrics }])
  assert.equal(oracle.bitExact, false)
  assert.equal(oracle.differingPixels, 1)

  const res = findWorstDiffPixel(baseRgba, candRgba, w, h, { diffMask, oracle })
  assert.equal(res.bitExact, false)
  assert.equal(res.differingPixels, 1)
  assert.equal(res.worst?.x, 2)
  assert.equal(res.worst?.y, 1)
  assert.equal(res.worst?.maskOnly, true)
  assert.ok((res.worst?.maskSeverity ?? 0) >= 32)

  // Diff heatmap grid also lights up pixel (2, 1) via diffMask.
  const grid = computeRgbDiffGrid(baseRgba, candRgba, w, h, diffMask)
  assert.equal(grid[0], 0)
  assert.ok(grid[1 * w + 2] >= 32)

  // Reports never claim bit-exact and label preview RGB clearly.
  const decoded = decodeVisPixel([0, 0, 0, 0], [-1, -1, 0, 0], { x: 2, y: 1, visX: 32, visY: 16, tileBucket: 1 })
  assert.deepEqual(decoded.tile, { tx: 2, ty: 1, bucket: 1, bucketName: 'sky' })
  const md = formatPixelReport({
    view: 'clay-calm',
    width: w,
    height: h,
    decoded,
    color: { base: [0, 0, 0, 255], cand: [0, 0, 0, 255], delta: [0, 0, 0, 0], l1: 0, linf: 0, preview: true },
    worstDiff: res,
  })
  assert.equal(md.includes('**bit-exact**'), false)
  assert.match(md, /8-bit display preview/)
})

test('decodeTexelColor decodes BGRA swap, RGBA8, rg11b10ufloat, rgba16float, rgba32float, and rgb10a2unorm accurately', () => {
  const bgra = decodeTexelColor([10, 20, 240, 255], 'bgra8unorm')
  assert.deepEqual(bgra.rgba, [240, 20, 10, 255])
  assert.equal(bgra.colorSpace, 'srgb-8bit')

  const rgba = decodeTexelColor([240, 20, 10, 255], 'rgba8unorm')
  assert.deepEqual(rgba.rgba, [240, 20, 10, 255])

  // rg11b10ufloat: exp=15, frac=0 => 1.0 on all 3 channels
  const packed1110 = new Uint8Array(new Uint32Array([(15 << 6) | (15 << 17) | (15 << 27)]).buffer)
  const hdr1110 = decodeTexelColor(packed1110, 'rg11b10ufloat')
  assert.deepEqual(hdr1110.rgba, [1, 1, 1, 1])
  assert.equal(hdr1110.colorSpace, 'linear-hdr')

  // rgba16float: [1.0 (0x3c00), -2.0 (0xc000), 0.5 (0x3800), 0.0 (0x0000)]
  const f16 = new Uint8Array(new Uint16Array([0x3c00, 0xc000, 0x3800, 0x0000]).buffer)
  const hdr16 = decodeTexelColor(f16, 'rgba16float')
  assert.deepEqual(hdr16.rgba, [1, -2, 0.5, 0])
  assert.equal(hdr16.colorSpace, 'linear-hdr')

  const f32 = new Uint8Array(new Float32Array([0.25, 1.5, 3.75, 1]).buffer)
  assert.deepEqual(decodeTexelColor(f32, 'rgba32float').rgba, [0.25, 1.5, 3.75, 1])

  // rgb10a2unorm: r=1023 (1.0), g=511 (511/1023), b=0 (0.0), a=2 (2/3)
  const packed102 = new Uint8Array(new Uint32Array([1023 | (511 << 10) | (0 << 20) | (2 << 30)]).buffer)
  const norm102 = decodeTexelColor(packed102, 'rgb10a2unorm')
  assert.equal(norm102.colorSpace, 'linear-unorm')
  assert.equal(norm102.rgba[0], 1)
  assert.ok(typeof norm102.rgba[1] === 'number' && Math.abs(norm102.rgba[1] - 511 / 1023) < 1e-6)
  assert.equal(norm102.rgba[2], 0)
  assert.ok(typeof norm102.rgba[3] === 'number' && Math.abs(norm102.rgba[3] - 2 / 3) < 1e-6)

  // Non-finite HDR channels serialize safely as strings (never null in JSON)
  const nfF16 = new Uint8Array(new Uint16Array([0x7e00, 0x7c00, 0xfc00, 0x3c00]).buffer)
  const nfDecoded = decodeTexelColor(nfF16, 'rgba16float')
  assert.deepEqual(nfDecoded.rgba, ['NaN', 'Infinity', '-Infinity', 1])
  assert.deepEqual(JSON.parse(JSON.stringify({ color: { base: nfDecoded.rgba } })).color.base, ['NaN', 'Infinity', '-Infinity', 1])

  // formatPixelReport renders Base RGBA (march redraw), diffMask when preview delta is 0, and pre-freeze vis note on worst-diff
  const decoded = decodeVisPixel([0, 0, 0, 0], [-1, -1, 0, 0], { x: 4, y: 5 })
  const redrawMd = formatPixelReport({
    view: 'clay-calm',
    width: 16,
    height: 16,
    mode: 'at-px',
    decoded,
    color: { base: nfDecoded.rgba, format: 'rgba16float', colorSpace: 'linear-hdr', preview: false, marchRedraw: true },
  })
  assert.match(redrawMd, /\| Base RGBA \(march redraw\) \(rgba16float, linear-hdr\) \| `\[NaN, Infinity, -Infinity, 1\]` \|/)

  const maskMd = formatPixelReport({
    view: 'clay-calm',
    width: 16,
    height: 16,
    mode: 'at-px',
    decoded,
    color: { base: [10, 10, 10, 255], cand: [10, 10, 10, 255], delta: [0, 0, 0, 0], l1: 0, linf: 0, preview: true, diffMask: 48 },
  })
  assert.match(maskMd, /diffMask=`48`/)

  const worstMd = formatPixelReport({
    view: 'clay-calm',
    width: 16,
    height: 16,
    mode: 'worst-diff',
    decoded,
    color: { base: [10, 10, 10, 255], cand: [10, 10, 10, 255], delta: [0, 0, 0, 0], l1: 0, linf: 0, preview: true, diffMask: 64 },
  })
  assert.match(worstMd, /sampled pre-freeze from the live base frame/)
  assert.match(worstMd, /diffMask=`64`/)

  assert.throws(() => decodeTexelColor([0, 0], 'bgra8unorm'), /requires 4 bytes/)
  assert.throws(() => decodeTexelColor([0, 0, 0, 0], 'unknown'), /Unsupported texel color format/)
})

test('summarizeWorklistStats computes exact bucket shares, worklist fill ratios, and handles missing helpers', () => {
  const full = summarizeWorklistStats({
    width: 1920,
    height: 1080,
    shadeDrawn: { key: 'day:tiled', tiled: true, wanted: true, mirrors: true },
    tiles: {
      grid: [120, 68],
      totalTiles: 8160,
      maxTiles: 8160,
      totalSpans: 1020,
      counts: [400, 120, 180, 160, 100, 60],
      tileCounts: [1632, 2448, 1632, 1224, 816, 408],
      vertexCounts: [6, 6, 6, 6, 6, 6],
    },
    edges: { wgX: 4000, wgY: 1, count: 256000 },
    refl: { wgX: 120, wgY: 1, count: 1200, totalTiles: 8160 },
    panes: { wgX: 100, wgY: 1, count: 6400, capacity: 1920 * 1080 },
    near: { wgX: 500, wgY: 1, count: 32000, capacity: 1920 * 1080 },
    walls: { wgX: 200, wgY: 1, count: 12800, capacity: 1920 * 1080 },
  })
  assert.equal(full.totalPixels, 1920 * 1080)
  assert.equal(full.tiles.available, true)
  assert.equal(full.tiles.totalTiles, 8160)
  assert.equal(full.tiles.totalSpans, 1020)
  assert.ok(Math.abs(full.tiles.fallbackTilePct - 20) < 1e-6)
  assert.ok(Math.abs(full.tiles.pureTilePct - 80) < 1e-6)
  assert.equal(full.tiles.buckets.length, SHADE_TILE_BUCKETS)
  assert.equal(full.tiles.buckets[1]?.name, 'sky')
  assert.equal(full.tiles.buckets[5]?.name, 'surveyed')
  assert.ok(Math.abs((full.tiles.buckets[1]?.tilePct ?? 0) - 30) < 1e-6)
  assert.equal(full.worklists.length, 5)
  const edges = full.worklists.find((w) => w.name === 'edges')
  const refl = full.worklists.find((w) => w.name === 'refl')
  assert.equal(edges?.available, true)
  assert.ok(Math.abs((edges?.fillPct ?? 0) - (256000 / (1920 * 1080)) * 100) < 1e-6)
  assert.equal(refl?.available, true)
  assert.ok(Math.abs((refl?.fillPct ?? 0) - (1200 / 8160) * 100) < 1e-6)
  assert.match(full.markdown, /16x16 Shade Tile Buckets/)
  assert.match(full.markdown, /\| 1: sky \| 2448 \| 30\.00% \|/)
  assert.match(full.markdown, /\| edges \| 256000 px \|/)
  assert.match(full.markdown, /\| refl \| 1200 tiles \|/)

  // Missing helpers on older dists degrade cleanly without throwing
  const partial = summarizeWorklistStats({ tiles: null, edges: null, refl: null, width: 640, height: 360 })
  assert.equal(partial.tiles.available, false)
  assert.equal(partial.worklists.every((w) => !w.available), true)
  assert.match(partial.markdown, /Unavailable/)

  // Disabled flags or totalTiles === 0 report unavailable rather than misleading "0x0 = 0 tiles, 304 spans"
  const disabled = summarizeWorklistStats({
    width: 1920,
    height: 1080,
    tileListsRan: false,
    reflRan: false,
    sparseVis: false,
    tiles: { grid: [0, 0], totalTiles: 0, totalSpans: 304, counts: [304, 0, 0, 0, 0], tileCounts: [0, 0, 0, 0, 0] },
    edges: { wgX: 10, wgY: 1, count: 640 },
    refl: { wgX: 5, wgY: 1, count: 50, totalTiles: 8160 },
  })
  assert.equal(disabled.tiles.available, false)
  assert.equal(disabled.tiles.totalSpans, 0)
  assert.equal(disabled.worklists.every((w) => !w.available), true)
  assert.equal(disabled.markdown.includes('304 spans'), false)
  assert.match(disabled.markdown, /Unavailable/)
})

test('renderHeatmapRgba + encodeRgbaPng produce deterministic palettes, scalar ramps, overdraw grids, and valid RGBA PNGs', () => {
  assert.equal(isHeatmapKind('bucket'), true)
  assert.equal(isHeatmapKind('steps'), true)
  assert.equal(isHeatmapKind('overdraw'), true)
  assert.equal(isHeatmapKind('diff'), true)
  assert.equal(isHeatmapKind('unknown'), false)

  // 1. Categorical bucket heatmap + upscaleTileGrid
  const tileGrid = Uint32Array.of(0, 1, 2, 3, 4, 0)
  const upscaled = upscaleTileGrid(tileGrid, 3, 2, 6, 4, 2)
  assert.equal(upscaled.length, 24)
  assert.equal(upscaled[0], 0)
  assert.equal(upscaled[2], 1)
  assert.equal(upscaled[4], 2)
  assert.equal(upscaled[2 * 6 + 0], 3)
  assert.equal(upscaled[2 * 6 + 2], 4)

  const bucketRes = renderHeatmapRgba(upscaled, 6, 4, { kind: 'bucket' })
  assert.equal(bucketRes.rgba.length, 6 * 4 * 4)
  assert.deepEqual([...bucketRes.rgba.subarray(0, 4)], [...BUCKET_PALETTE[0], 255])
  assert.deepEqual([...bucketRes.rgba.subarray(2 * 4, 2 * 4 + 4)], [...BUCKET_PALETTE[1], 255])
  assert.deepEqual([...bucketRes.rgba.subarray(4 * 4, 4 * 4 + 4)], [...BUCKET_PALETTE[2], 255])
  assert.equal(bucketRes.stats.histogram?.[SHADE_TILE_BUCKET_NAMES[0]], 8)
  assert.equal(bucketRes.stats.histogram?.[SHADE_TILE_BUCKET_NAMES[1]], 4)

  // 2. Scalar steps / overdraw heatmap (inferno ramp monotonic luminance)
  const stepsGrid = Float32Array.of(0, 16, 64, 128)
  const stepsRes = renderHeatmapRgba(stepsGrid, 4, 1, { kind: 'steps', maxVal: 128 })
  const lum = (px: number) => 0.2126 * stepsRes.rgba[px * 4] + 0.7152 * stepsRes.rgba[px * 4 + 1] + 0.0722 * stepsRes.rgba[px * 4 + 2]
  assert.ok(lum(0) < lum(1) && lum(1) < lum(2) && lum(2) < lum(3))
  assert.equal(stepsRes.rgba[3], 255)

  // 3. Diff heatmap: exact black for 0, visible hot-magenta for non-zero
  const diffRes = renderHeatmapRgba(Float32Array.of(0, 1, 50, 255), 4, 1, { kind: 'diff', maxVal: 255 })
  assert.deepEqual([...diffRes.rgba.subarray(0, 4)], [0, 0, 0, 255])
  assert.ok(diffRes.rgba[4] > 40 && diffRes.rgba[6] > 60, '1-LSB diff must be visibly amplified above black')
  assert.ok(diffRes.rgba[12] >= 250 && diffRes.rgba[14] >= 250, 'max diff reaches hot white-magenta')

  // 4. computeOverdrawGrid layer accounting
  const vis0 = new Uint32Array(4 * 4)
  const vis1 = new Float32Array(4 * 4)
  // px 0: sky -> 0
  vis1.set([-1, -1, 0, 0], 0)
  // px 1: opaque brick in pure wall tile -> 1
  vis0.set([0, 0, 0, packVis0W(8, 0, 1, true, false, 0)], 4)
  vis1.set([10, -1, 0, 0.1], 4)
  // px 2: opaque brick + fine bit + surveyed wall in fallback tile -> 1 + 1(fallback) + 1(fine) + 1(wall) = 4
  vis0.set([0, 0, 0, (packVis0W(8 | KIND_FINE_BIT, 0, 1, true, false, 0) | VIS_WALL_BIT) >>> 0], 8)
  vis1.set([10, -1, 100, 0.1], 8)
  // px 3: transparent pane in pure wall tile -> 1 + 1(pane) = 2
  vis0.set([0, 0, 0, packVis0W(8, 0, 1, true, true, 0)], 12)
  vis1.set([10, 5, 10, 0.1], 12)
  const ovGrid = computeOverdrawGrid(vis0, vis1, Uint32Array.of(3, 0), 4, 1, 2, 1)
  // Wait: x=0..3 all map to tx=0 with SHADE_TILE_SIZE=16, so tileBucket is tileGrid[0] = 3 (pure wall).
  assert.deepEqual([...ovGrid], [0, 1, 3, 2])
  // When tileGrid[0] = 0 (fallback), non-sky pixels gain +1 layer.
  const ovFallback = computeOverdrawGrid(vis0, vis1, Uint32Array.of(0), 4, 1, 1, 1)
  assert.deepEqual([...ovFallback], [0, 2, 4, 3])

  // 5. encodeRgbaPng full PNG structural + CRC32 + zlib IDAT round-trip verification
  const png = encodeRgbaPng(bucketRes.rgba, bucketRes.width, bucketRes.height)
  assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a')
  const chunks: Record<string, Buffer> = {}
  const order: string[] = []
  for (let i = 8; i < png.length;) {
    const len = png.readUInt32BE(i)
    const type = png.toString('ascii', i + 4, i + 8)
    const dataEnd = i + 8 + len
    const expectedCrc = crc32(png.subarray(i + 4, dataEnd)) >>> 0
    assert.equal(png.readUInt32BE(dataEnd), expectedCrc, `CRC mismatch in ${type}`)
    chunks[type] = png.subarray(i + 8, dataEnd)
    order.push(type)
    i = dataEnd + 4
  }
  assert.deepEqual(order, ['IHDR', 'IDAT', 'IEND'])
  assert.equal(chunks.IHDR.readUInt32BE(0), 6)
  assert.equal(chunks.IHDR.readUInt32BE(4), 4)
  assert.equal(chunks.IHDR[8], 8) // 8-bit depth
  assert.equal(chunks.IHDR[9], 6) // RGBA color type
  assert.equal(chunks.IEND.length, 0)

  const inflated = inflateSync(chunks.IDAT)
  const stride = bucketRes.width * 4
  assert.equal(inflated.length, (stride + 1) * bucketRes.height)
  for (let y = 0; y < bucketRes.height; y++) {
    assert.equal(inflated[y * (stride + 1)], 0, `row ${y} filter byte must be 0`)
    const rowSlice = inflated.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1))
    assert.deepEqual([...rowSlice], [...bucketRes.rgba.subarray(y * stride, (y + 1) * stride)])
  }

  // Markdown summary smoke check (including explicit complexity-score label for overdraw)
  const summaryMd = formatHeatmapSummary(bucketRes, '/tmp/buckets.png', { view: 'clay-calm', source: 'tileGridBuf' })
  assert.match(summaryMd, /Spatial Heatmap \(bucket\)/)
  assert.match(summaryMd, /\| 0: fallback \|/)
  const ovHeat = renderHeatmapRgba(ovFallback, 4, 1, { kind: 'overdraw' })
  const ovMd = formatHeatmapSummary(ovHeat, '/tmp/overdraw.png', { view: 'clay-calm', source: 'vis+tileGrid' })
  assert.match(ovMd, /estimated complexity score \(not hardware fragment overdraw\)/)
})
