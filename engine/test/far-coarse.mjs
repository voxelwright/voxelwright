#!/usr/bin/env node
// Automated checks for generated buildings in coarse BAY1 tiles (`tiles/1` at 2 m, `tiles/2` at 16 m, #2580,
// `sf/far/coarse.mjs`).
//
//   node engine/test/far-coarse.mjs
//
// Checks:
//   1. Fails on untouched coarse tiles (old survey colours/heights/blocks do not match generated buildings).
//   2. On baked tiles, every generated building's coarse wall kind, roof tint, and roof height equal its dominant ones
//      in both the `BAY1` grids and `core.wasm`'s `What::Mass` queries.
//   3. A glass curtain-wall tower's coarse cell carries its glass's colour (both in `BAY1` and as an opaque painted
//      cell in `What::Mass`, with its real roof tint instead of a forced cyan glass roof).
//   4. Where two generated houses share a coarse cell, the one covering more of the cell wins.
//   5. Authored landmark, tree canopy, and ground cells stay untouched; unreplaced surveyed built cells become open
//      ground; untouched tiles stay byte-identical and unwritten.
//   6. A baked tile says that its samples were made from the generated buildings (#2844).
//   7. A hall longer than its key can tell (204.7 m) stands to its end, in the next tile too (#2844).
//   8. A second run (including 1-worker vs 2-worker) produces byte-identical `coarse.json` and `.bay` files.
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { BUILT, CANOPY, GENERATED, MAGIC_BAY1, NONE, readBay1Coarse, writeBay1Coarse } from '../sf/far/coarse-tile.mjs'
import { bakeCoarseTiles } from '../sf/far/coarse.mjs'
import { extractHouseCoarse, parseHousePack } from '../sf/far/houses-tile.mjs'
import { HOUSE_BYTES, encodeHouses, give, openCore } from '../sf/houses.mjs'
import { placeRulesBin } from '../sf/place-rules.mjs'

const failures = []
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex')
const wasmPath = new URL('../page/core.wasm', import.meta.url).pathname

const CONCRETE = 7
const BRICK = 8
const PLASTER = 9
const GLASS = 11
const ROOFING = 14
const PAVEMENT = 1
const GRASS_HERE = 2
const YARD = 6

/** Encodes a minimal synthetic coarse BAY1 tile (`level 1` at 2 m or `level 2` at 16 m). */
function makeSyntheticCoarseTile({ x0, z0, size, gstep, tstep, margin, groundY = 20 }) {
  const gw = size / gstep + 1
  const tw = (size + 2 * margin) / tstep
  const tx0 = x0 - margin, tz0 = z0 - margin
  return {
    magic: MAGIC_BAY1,
    x0, z0, size, gstep, gw, gx0: x0, gz0: z0, tstep, tw, tx0, tz0,
    nb: 0, nv: 0, nt: 0, flags: 1,
    ground: new Int16Array(gw * gw).fill(groundY),
    top: new Int16Array(tw * tw).fill(NONE),
    cls: new Uint8Array(tw * tw).fill(PAVEMENT),
    tint: new Uint8Array(tw * tw).fill(0),
    walls: new Uint16Array(tw * tw).fill(0),
    tail: Buffer.alloc(0),
  }
}

function paintRect(tile, wx0, wz0, wx1, wz1, { top, cls, tint, wall }) {
  const { tw, tstep, tx0, tz0 } = tile
  for (let j = 0; j < tw; j++) {
    const cz = tz0 + j * tstep + tstep * 0.5
    if (cz < wz0 || cz >= wz1) continue
    for (let i = 0; i < tw; i++) {
      const cx = tx0 + i * tstep + tstep * 0.5
      if (cx < wx0 || cx >= wx1) continue
      const k = j * tw + i
      if (top !== undefined) tile.top[k] = top
      if (cls !== undefined) tile.cls[k] = cls
      if (tint !== undefined) tile.tint[k] = tint
      if (wall !== undefined) tile.walls[k] = wall
    }
  }
}

function cellAt(tile, wx, wz) {
  const i = Math.floor((wx - tile.tx0) / tile.tstep)
  const j = Math.floor((wz - tile.tz0) / tile.tstep)
  const k = j * tile.tw + i
  return { k, top: tile.top[k], cls: tile.cls[k], tint: tile.tint[k], wall: tile.walls[k] }
}

/** Appends rectangular glass curtain-wall towers (`HSV1`) to a binary `HSE1` pack, each for a house by its index. */
function withGlassForms(hseBuf, forms) {
  const hse = Buffer.from(hseBuf)
  const hdr = Buffer.alloc(8)
  hdr.write('HSV1', 0, 'latin1')
  hdr.writeUInt32LE(forms.length, 4)
  const parts = [hdr]
  for (const { houseIdx, widthDm, depthDm, topDm, glassCi, frameCi, storeys } of forms) {
    // Set `style = GlassCurtain (9)` and `floors = 0` on the target house record so HSV1 drives the glass tower.
    const recAt = 8 + houseIdx * HOUSE_BYTES
    hse[recAt + 28] = 9
    hse[recAt + 29] = 0
    const wQ = widthDm * 4
    const dQ = depthDm * 4
    // Clockwise / positive-signed-area outer loop in (a, o) quarter cells: (0,0) -> (wQ,0) -> (wQ,dQ) -> (0,dQ).
    const corners = [
      [0, 0],
      [wQ, 0],
      [wQ, dQ],
      [0, dQ],
    ]
    const fHead = Buffer.alloc(18)
    fHead.writeUInt32LE(houseIdx, 0)
    fHead.writeUInt16LE(storeys, 4)
    fHead.writeUInt16LE(380, 6) // storey cm
    fHead.writeUInt16LE(500, 8) // street storey cm
    fHead.writeUInt16LE(300, 10) // bay cm
    fHead.writeUInt8(glassCi, 12)
    fHead.writeUInt8(frameCi, 13)
    fHead.writeUInt8(frameCi, 14)
    fHead.writeUInt8(0, 15) // variant
    fHead.writeUInt8(1, 16) // rings
    fHead.writeUInt8(1, 17) // volumes
    parts.push(fHead)

    const ringBuf = Buffer.alloc(2 + corners.length * 8)
    ringBuf.writeUInt8(1, 0) // 1 loop
    ringBuf.writeUInt8(corners.length, 1)
    for (let i = 0; i < corners.length; i++) {
      const off = 2 + i * 8
      ringBuf.writeInt16LE(corners[i][0], off)
      ringBuf.writeInt16LE(corners[i][1], off + 2)
      ringBuf.writeInt16LE(0, off + 4) // ground cm over foot
      ringBuf.writeUInt16LE(0x8000, off + 6) // street edge, blind=0
    }
    parts.push(ringBuf)

    const volBuf = Buffer.alloc(4)
    volBuf.writeUInt8(0, 0) // ring 0
    volBuf.writeUInt8(0, 1) // usage 0 (rooms)
    volBuf.writeInt16LE(topDm, 2)
    parts.push(volBuf)
  }
  return Buffer.concat([hse, ...parts])
}

/** Loads one coarse BAY1 buffer into a fresh `core.wasm` (no houses, no fine tiles) to query `What::Mass` directly. */
function queryCoarseInCore(bayBytes, queries) {
  const core = openCore(wasmPath)
  give(core, placeRulesBin(undefined), core.world_rules_load, 'rules')
  give(core, bayBytes, core.bay_load, 'coarse-bay')
  return queries.map(([x, y, z]) => core.world_kind(x, y, z))
}

const root = mkdtempSync(join(tmpdir(), 'vw-far-coarse-test-'))
try {
  const relDir = join(root, 'release')
  const out1 = join(root, 'out-w1')
  const out2 = join(root, 'out-w2')
  mkdirSync(relDir, { recursive: true })

  // Four generated buildings inside L1 0_0 (0..10000) and L2 0_0 (0..40000):
  //   0: Masonry brick commercial building at [1000..1240, 1000..1240]
  //   1: Glass curtain-wall tower (HSV1, GlassCurtain=9, coated teal glass ci=145) at [2000..2360, 2000..2360]
  //   2 & 3: Adjacent pair sharing L1 cell [3140..3160, 1060..1080] where house 2 covers 14/16 and house 3 covers 2/16.
  const flatGround = Array(9).fill(0)
  const ground = { front: flatGround, left: flatGround, right: flatGround, back: flatGround }
  const GLASS_CI = 145
  const baseRecords = [
    {
      id: 'brick-a', replaces: [1000, 1000, 1240, 1240], corner: [1000, 1000], toward: [1240, 1000], depth: 240,
      style: 'BrickCommercial', floors: 4, streets: ['front', 'left', 'right', 'back'], trade: 'cafe', seed: 101, scheme: 0, wallCi: 34, foot: 20, ground,
    },
    {
      id: 'glass-tower', replaces: [2000, 2000, 2360, 2360], corner: [2000, 2000], toward: [2360, 2000], depth: 360,
      style: 'ModernFlat', floors: 5, streets: ['front', 'left', 'right', 'back'], trade: 'lobby', seed: 202, scheme: 0, foot: 20, ground,
    },
    {
      // Covers [3000..3156, 1000..1200]: occupies 16 dm (3 of 4 sub-columns = 12/16) of cell [3140..3160, 1060..1080]
      id: 'overlap-major', replaces: [3000, 1000, 3156, 1200], corner: [3000, 1000], toward: [3156, 1000], depth: 200,
      style: 'ModernFlat', floors: 5, streets: ['front', 'left', 'right', 'back'], trade: 'lobby', seed: 303, scheme: 2, wallCi: 5, foot: 20, ground,
    },
    {
      // Covers [3156..3320, 1000..1200]: occupies 4 dm (1 of 4 sub-columns = 4/16) of cell [3140..3160, 1060..1080]
      id: 'overlap-minor', replaces: [3156, 1000, 3320, 1200], corner: [3156, 1000], toward: [3320, 1000], depth: 200,
      style: 'BrickCommercial', floors: 3, streets: ['front', 'left', 'right', 'back'], trade: 'cafe', seed: 404, scheme: 1, wallCi: 34, foot: 20, ground,
    },
    {
      // Covers [5360..5600, 7400..10400]: 300 m long, its last 40 m in L1 0_1.
      id: 'long-hall', replaces: [5360, 7400, 5600, 10400], corner: [5600, 7400], toward: [5600, 10400], depth: 240,
      style: 'BrickCommercial', floors: 3, streets: ['front', 'left', 'right', 'back'], trade: 'cafe', seed: 505, scheme: 1, wallCi: 34, foot: 20, ground,
    },
  ]
  const rawHse = encodeHouses(baseRecords, wasmPath)
  const hseBuf = withGlassForms(rawHse, [
    { houseIdx: 1, widthDm: 360, depthDm: 360, topDm: 720, glassCi: GLASS_CI, frameCi: 12, storeys: 18 },
    { houseIdx: 4, widthDm: 3000, depthDm: 240, topDm: 160, glassCi: GLASS_CI, frameCi: 12, storeys: 4 },
  ])
  const hsePath = join(root, 'houses.hse')
  writeFileSync(hsePath, hseBuf)

  // Compute ground-truth dominant kinds for every house using the shared `extractHouseCoarse` helper.
  const truthCore = openCore(wasmPath)
  give(truthCore, Buffer.concat([placeRulesBin(undefined), hseBuf]), truthCore.world_rules_load, 'truth')
  const expected = baseRecords.map((r, i) => {
    const sort = truthCore.whole_house(i, 0)
    const x = truthCore.whole_house(i, 1), y = truthCore.whole_house(i, 2), z = truthCore.whole_house(i, 3), turn = truthCore.whole_house(i, 4)
    const reach = [0, 1, 2, 3, 4, 5].map((w) => truthCore.hero_reach(sort, w))
    return extractHouseCoarse(truthCore, { origIndex: i, sort, x, y, z, cos: Math.cos(turn), sin: Math.sin(turn), reach, styleByte: hseBuf[8 + i * HOUSE_BYTES + 28] }, 8)
  })
  check((expected[1].wallKind & 15) === GLASS && (expected[1].wallKind >>> 8) === GLASS_CI,
    `fixture: glass tower dominant wall is GLASS ci=${GLASS_CI} (got mat=${expected[1].wallKind & 15}, ci=${expected[1].wallKind >>> 8}, glassShare=${(expected[1].glassShare * 100).toFixed(0)}%)`)
  check(expected[2].wallKind !== expected[3].wallKind,
    `fixture: overlap pair have distinct dominant walls (${expected[2].wallKind} vs ${expected[3].wallKind})`)

  // Build synthetic coarse release: L1 0_0 (touched), L1 1_0 (untouched), L2 0_0 (touched).
  const OLD_UGLY_WALL = PLASTER | (1 << 8) // blank white survey block
  const OLD_RED_WALL = BRICK // bright red old brick
  const LANDMARK_WALL = CONCRETE | (5 << 8)
  const LANDMARK_TINT = 9
  const LANDMARK_TOP = 650

  const l1Tile0 = makeSyntheticCoarseTile({ x0: 0, z0: 0, size: 10000, gstep: 20, tstep: 20, margin: 80, groundY: 20 })
  // Pre-populate old ugly survey blocks on the generated building lots, a landmark, a tree, and an unreplaced block.
  paintRect(l1Tile0, 1000, 1000, 1240, 1240, { top: 220, cls: YARD | BUILT, tint: 2, wall: OLD_UGLY_WALL })
  paintRect(l1Tile0, 2000, 2000, 2360, 2360, { top: 500, cls: YARD | BUILT, tint: 2, wall: OLD_UGLY_WALL })
  paintRect(l1Tile0, 3000, 1000, 3320, 1200, { top: 190, cls: YARD | BUILT, tint: 3, wall: OLD_UGLY_WALL })
  paintRect(l1Tile0, 4800, 4800, 5200, 5200, { top: LANDMARK_TOP, cls: YARD | BUILT, tint: LANDMARK_TINT, wall: LANDMARK_WALL })
  paintRect(l1Tile0, 6000, 6000, 6400, 6400, { top: 260, cls: YARD | BUILT, tint: 4, wall: OLD_RED_WALL }) // unreplaced -> must clear!
  paintRect(l1Tile0, 7000, 7000, 7200, 7200, { top: 180, cls: GRASS_HERE | CANOPY, tint: 78, wall: 0 }) // tree -> untouched!

  const l1Tile1 = makeSyntheticCoarseTile({ x0: 10000, z0: 0, size: 10000, gstep: 20, tstep: 20, margin: 80, groundY: 20 })
  paintRect(l1Tile1, 11000, 1000, 11400, 1400, { top: 240, cls: YARD | BUILT, tint: 4, wall: OLD_RED_WALL })

  const l1Below = makeSyntheticCoarseTile({ x0: 0, z0: 10000, size: 10000, gstep: 20, tstep: 20, margin: 80, groundY: 20 })

  const l2Tile0 = makeSyntheticCoarseTile({ x0: 0, z0: 0, size: 40000, gstep: 160, tstep: 160, margin: 320, groundY: 20 })
  paintRect(l2Tile0, 960, 960, 1280, 1280, { top: 220, cls: YARD | BUILT, tint: 2, wall: OLD_UGLY_WALL })
  paintRect(l2Tile0, 1920, 1920, 2400, 2400, { top: 500, cls: YARD | BUILT, tint: 2, wall: OLD_UGLY_WALL })
  paintRect(l2Tile0, 4800, 4800, 5280, 5280, { top: LANDMARK_TOP, cls: YARD | BUILT, tint: LANDMARK_TINT, wall: LANDMARK_WALL })
  paintRect(l2Tile0, 5920, 5920, 6400, 6400, { top: 260, cls: YARD | BUILT, tint: 4, wall: OLD_RED_WALL })

  const writeTile = (relPath, tile) => {
    const bytes = writeBay1Coarse(tile)
    const dest = join(relDir, relPath)
    mkdirSync(dirname(dest), { recursive: true })
    writeFileSync(dest, bytes)
    return { path: relPath, bytes: bytes.length, sha256: sha(bytes), raw: bytes }
  }
  const t1_0 = writeTile('tiles/1/0_0.bay', l1Tile0)
  const t1_1 = writeTile('tiles/1/1_0.bay', l1Tile1)
  const t1_2 = writeTile('tiles/1/0_1.bay', l1Below)
  const t2_0 = writeTile('tiles/2/0_0.bay', l2Tile0)

  const manifest = {
    version: 1,
    frame: '10n4250',
    levels: [
      { level: 1, size: 10000, gstep: 20, tiles: { '0_0': { path: t1_0.path, bytes: t1_0.bytes, sha256: t1_0.sha256 }, '1_0': { path: t1_1.path, bytes: t1_1.bytes, sha256: t1_1.sha256 }, '0_1': { path: t1_2.path, bytes: t1_2.bytes, sha256: t1_2.sha256 } }, sea: [] },
      { level: 2, size: 40000, gstep: 160, tiles: { '0_0': { path: t2_0.path, bytes: t2_0.bytes, sha256: t2_0.sha256 } }, sea: [] },
    ],
    names: {},
    credits: [],
  }
  writeFileSync(join(relDir, 'manifest.json'), JSON.stringify(manifest))

  const extraLandmarks = [{
    name: 'Synthetic Landmark',
    sort: 999999,
    at: [5000, 5000],
    cos: 1,
    sin: 0,
    reach: [-20, 0, -20, 20, 70, 20],
    box: [4800, 4800, 5200, 5200],
  }]

  /** Evaluates all coarse-tile assertions against a given L1 0_0 buffer and L2 0_0 buffer. */
  const evaluateTiles = (l1Bytes, l2Bytes) => {
    const l1 = readBay1Coarse(l1Bytes)
    const l2 = readBay1Coarse(l2Bytes)
    const cBrick = cellAt(l1, 1110, 1110)
    const cGlass = cellAt(l1, 2170, 2170)
    const cOverlap = cellAt(l1, 3150, 1070) // cell [3140..3160, 1060..1080]: major covers 12/16, minor 4/16
    const cLandmark = cellAt(l1, 5010, 5010)
    const cUnreplaced = cellAt(l1, 6110, 6110)
    const cTree = cellAt(l1, 7110, 7110)
    const cGround = cellAt(l1, 510, 510)
    const cL2Glass = cellAt(l2, 2160, 2160)
    const cL2Landmark = cellAt(l2, 5040, 5040)
    const cL2Unreplaced = cellAt(l2, 6160, 6160)

    // Query `core.wasm` What::Mass directly (wall mid-height and top roof cell).
    const [coreBrickWall, coreBrickRoof, coreGlassWall, coreGlassRoof] = queryCoarseInCore(l1Bytes, [
      [1110, 80, 1110],
      [1110, cBrick.top, 1110],
      [2170, 200, 2170],
      [2170, cGlass.top, 2170],
    ])
    return {
      brickMatches: cBrick.wall === expected[0].wallKind && cBrick.tint === expected[0].roofTint
        && coreBrickWall === expected[0].wallKind
        && coreBrickRoof === (ROOFING | (expected[0].roofTint << 8)),
      glassMatches: cGlass.wall === (GLASS | (GLASS_CI << 8)) && cGlass.tint === expected[1].roofTint
        && (coreGlassWall & 15) === CONCRETE && (coreGlassWall >>> 8) === GLASS_CI
        && coreGlassRoof === (ROOFING | (expected[1].roofTint << 8)),
      overlapWinner: cOverlap.wall === expected[2].wallKind && cOverlap.tint === expected[2].roofTint,
      landmarkUntouched: cLandmark.wall === LANDMARK_WALL && cLandmark.tint === LANDMARK_TINT
        && cLandmark.top === LANDMARK_TOP && (cLandmark.cls & BUILT) !== 0,
      unreplacedCleared: (cUnreplaced.cls & BUILT) === 0 && cUnreplaced.top === NONE && cUnreplaced.wall === 0,
      treeAndGroundUntouched: (cTree.cls & CANOPY) !== 0 && cTree.top === 180
        && (cGround.cls & BUILT) === 0 && cGround.top === NONE,
      l2Matches: cL2Glass.wall === (GLASS | (GLASS_CI << 8)) && cL2Glass.tint === expected[1].roofTint
        && cL2Landmark.wall === LANDMARK_WALL && (cL2Landmark.cls & BUILT) !== 0
        && (cL2Unreplaced.cls & BUILT) === 0 && cL2Unreplaced.top === NONE,
      debug: { cBrick, cGlass, cOverlap, coreBrickWall, coreBrickRoof, coreGlassWall, coreGlassRoof, cL2Glass },
    }
  }

  // Step 1: Must FAIL on the untouched release tiles!
  const before = evaluateTiles(t1_0.raw, t2_0.raw)
  check(!before.brickMatches && !before.glassMatches && !before.unreplacedCleared && !before.l2Matches,
    'untouched tiles fail masonry wall/roof match, glass colour, unreplaced-block clearing, and L2 match')

  // Step 2: Bake twice (1 worker and 2 workers) and verify every invariant passes + byte determinism!
  const run1 = await bakeCoarseTiles({ houses: hsePath, release: relDir, out: out1, step: 8, wasmPath, quiet: true, workers: 1, extraLandmarks })
  const run2 = await bakeCoarseTiles({ houses: hsePath, release: relDir, out: out2, step: 8, wasmPath, quiet: true, workers: 2, extraLandmarks })

  const l1OutBytes = readFileSync(join(out1, 'tiles/1/0_0.bay'))
  const l2OutBytes = readFileSync(join(out1, 'tiles/2/0_0.bay'))
  const after = evaluateTiles(l1OutBytes, l2OutBytes)

  check(after.brickMatches,
    `baked L1 masonry house wall & roof match dominant kinds in BAY1 and What::Mass (wall=${after.debug.cBrick.wall}, tint=${after.debug.cBrick.tint})`)
  check(after.glassMatches,
    `baked L1 glass tower is glass-coloured (ci=${GLASS_CI}) in BAY1 and opaque glass-coloured with real roof in What::Mass (wall=${after.debug.coreGlassWall}, roof=${after.debug.coreGlassRoof})`)
  check(after.overlapWinner,
    `baked L1 overlap cell takes the building covering more of it (wall=${after.debug.cOverlap.wall} === ${expected[2].wallKind})`)
  check(after.landmarkUntouched,
    'baked L1 authored landmark cell stays untouched')
  check(after.treeAndGroundUntouched,
    'baked L1 tree canopy and open ground cells stay untouched')
  check(after.unreplacedCleared,
    'baked L1 unreplaced surveyed built cell becomes open ground')
  check(after.l2Matches,
    'baked L2 (16 m) coarsens glass tower, preserves landmark, and clears unreplaced built block')

  check([l1OutBytes, l2OutBytes].every((b) => readBay1Coarse(b).flags & GENERATED) && !(readBay1Coarse(t1_1.raw).flags & GENERATED),
    'baked tiles say that their samples were made from the generated buildings')
  const { boxes, spans } = parseHousePack(hseBuf), hall = baseRecords.length - 1
  check([boxes, spans].every((b) => Math.abs(b[hall * 4 + 3] - 10400) <= 1), `a hall 300 m long is told to its end (box to ${boxes[hall * 4 + 3]}, ground to ${spans[hall * 4 + 3]})`)
  const belowOut = join(out1, 'tiles/1/0_1.bay')
  const cHall = existsSync(belowOut) ? cellAt(readBay1Coarse(readFileSync(belowOut)), 5480, 10210) : null
  check(cHall && (cHall.cls & BUILT) !== 0, 'baked L1 of the tile that only the end of the long hall is in has it')

  // Untouched tile L1 1_0 must NOT be written into `out1` and must keep its exact release record.
  const untouchedRec = run1.listing.levels.find((l) => l.level === 1).tiles['1_0']
  check(!existsSync(join(out1, 'tiles/1/1_0.bay')) && isDeepStrictEqual(untouchedRec, manifest.levels[0].tiles['1_0']),
    'untouched tile L1 1_0 is not rewritten and keeps its release digest')

  // Determinism: 1-worker and 2-worker runs produce byte-identical `coarse.json` and `.bay` files.
  const sameJson = readFileSync(join(out1, 'coarse.json')).equals(readFileSync(join(out2, 'coarse.json')))
  const sameL1 = l1OutBytes.equals(readFileSync(join(out2, 'tiles/1/0_0.bay')))
  const sameL2 = l2OutBytes.equals(readFileSync(join(out2, 'tiles/2/0_0.bay')))
  check(sameJson && sameL1 && sameL2,
    `second run (w=1 vs w=2) gives bit-for-bit identical coarse.json and .bay tiles (json=${sameJson}, L1=${sameL1}, L2=${sameL2})`)
} finally {
  rmSync(root, { recursive: true, force: true })
}

console.log(failures.length ? `far-coarse: ${failures.length} FAILED` : 'far-coarse: ok')
process.exit(failures.length ? 1 : 0)
