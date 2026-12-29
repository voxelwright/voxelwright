#!/usr/bin/env node
// Automated checks for core-baked far ground, streets, pavements, lawns, piers, and bridges
// (#2838, sf/far/ground-tile.mjs & page/far.ts).
//
//   node engine/test/far-ground-own.mjs
//
// Checks:
//   1. `farWhole(GROUND_LAYER) === 6` and `page/far.ts` shades `ground-own` with Style C asphalt,
//      Style C grass, terrain-riser normal softening, and inland water Fresnel without window/lamp leaks.
//   2. On the old unbaked release fixture, the ground audit FAILS (old lidar ground, olive hedge over
//      the freeway, 30 m grey pole over ground, wrong tones for lawn/street/pavement, missing deck).
//   3. After baking, zero old lidar ground faces and zero stray old lidar faces above ground remain
//      in L0-covered tiles/quadrants.
//   4. Sampled height and tone of the baked far ground match core.wasm's own cells at:
//      - the deck of an elevated freeway (with parapets),
//      - a park lawn,
//      - a pavement,
//      - a street.
//   5. Open Bay sea (`g <= 10`) is omitted while inland ponds (`g > 10`) emit `GROUND_STYLE_WATER`.
//   6. Uncovered tiles (across the water), uncovered quadrants of partial L0 tiles, and `hero` landmarks
//      remain intact.
//   7. Honest `measure()` headers and 1-worker vs 2-worker byte-identical determinism.
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { farWhole } from '../page/far.ts'
import { BANDS, SIZE, extent, measure, packFaces, readFaces, sizeOf, wayOf } from '../sf/far/codec.mjs'
import { NUMBER } from '../sf/far/codec.mjs'
import {
  BRIDGE_CELL,
  GROUND_LAYER,
  GROUND_STYLE_ASPHALT,
  GROUND_STYLE_CONCRETE,
  GROUND_STYLE_GRASS,
  GROUND_STYLE_WATER,
  GROUND_YQ,
  loadGroundSurveys,
  loadTileL0Ring,
  dropTileL0Ring,
  normalizeGroundKind,
  walkSectorTree,
} from '../sf/far/ground-tile.mjs'
import { bakeHouseFar } from '../sf/far/houses.mjs'
import { kindRgb } from '../sf/far/houses-tile.mjs'
import { encodeHouses, give, openCore } from '../sf/houses.mjs'
import { placeRulesBin } from '../sf/place-rules.mjs'

const failures = []
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex')
const wasmPath = new URL('../page/core.wasm', import.meta.url).pathname

const STYLES = [
  { name: 'none', storey: 0, bay: 0, wide: 0, tall: 0, glass: [0, 0, 0] },
  { name: 'house', storey: 3, bay: 1.4, wide: 0.42, tall: 0.5, glass: [58, 66, 78] },
  { name: 'flats', storey: 3.1, bay: 1.6, wide: 0.5, tall: 0.52, glass: [54, 62, 74] },
  { name: 'offices', storey: 3.9, bay: 1.7, wide: 0.62, tall: 0.5, glass: [46, 56, 70] },
  { name: 'tower', storey: 4, bay: 1.5, wide: 0.7, tall: 0.55, glass: [44, 54, 68] },
]

// 1. Shader & layer contract
{
  const farSrc = readFileSync(new URL('../page/far.ts', import.meta.url), 'utf8')
  check(
    farWhole(GROUND_LAYER) === 6,
    `ground layer ${JSON.stringify(GROUND_LAYER)} maps to farWhole === 6`,
  )
  check(
    farSrc.includes("layer === 'ground-own' ? 6")
      && farSrc.includes('let isGroundOwn = b.whole == 6u;')
      && farSrc.includes('let asphScale = mix(1.0, 0.66, shadeExtra.skyReflect.z)')
      && farSrc.includes('var cleanGrass = mix(coolHill, warmOlive,')
      && farSrc.includes('if (isGroundOwn && style == ${FAR_GROUND_WATER}u)'),
    'page/far.ts shades ground-own (b.whole == 6u) with Style C asphalt, grass, risers, and inland water',
  )
}

/** Builds a synthetic FAR1 box of faces at `cell = 10` (1 m). */
function boxFaces(x, z, w, d, y0, y1, bid, style = 0, rgb = 0x7a7a7a) {
  const faces = []
  const push = (fx, fz, lu, lw, fy0, fy1, axis, side) => {
    faces.push(
      (fx | (fz << 11) | (lu << 22)) >>> 0,
      (fy0 | (fy1 << 16)) >>> 0,
      (lw | (axis << 10) | (side << 12)) >>> 0,
      ((rgb & 0xffffff) | ((axis === 0 ? 0 : style) << 24)) >>> 0,
      bid >>> 0,
    )
  }
  push(x, z, w, d, y1, y1, 0, 1)
  push(x, z, w, 1, y0, y1, 2, 0)
  push(x, z + d - 1, w, 1, y0, y1, 2, 1)
  push(x, z, 1, d, y0, y1, 1, 0)
  push(x + w - 1, z, 1, d, y0, y1, 1, 1)
  return faces
}

/** Packs synthetic sections into a 3-band FAR1 tile. */
function writeSyntheticFarTile(dir, key, sectionSpecs) {
  const recs = []
  for (let band = 0; band < 3; band++) {
    const sections = [], chunks = []
    let start = 0
    for (const spec of sectionSpecs) {
      const list = []
      const w = spec.words
      for (let f = 0; f * 5 < w.length; f++) {
        const o = f * 5
        const e = extent(w[o], w[o + 1], w[o + 2])
        const sz = sizeOf(e, spec.cell)
        if (BANDS.findIndex((least) => sz >= least) !== band) continue
        list.push([f, sz, wayOf(w[o + 2])])
      }
      if (!list.length) continue
      list.sort((a, b) => a[2] - b[2] || b[1] - a[1] || a[0] - b[0])
      const sorted = new Uint32Array(list.length * 5)
      for (let k = 0; k < list.length; k++) sorted.set(w.subarray(list[k][0] * 5, list[k][0] * 5 + 5), k * 5)
      const frame = { layer: spec.layer, pos: spec.pos, cell: spec.cell, c0: [1, 0, 0], c2: [0, 0, 1], uw: [0, 0] }
      const m = measure(sorted, frame, start)
      sections.push({ ...frame, start, count: list.length, runs: m.runs, lo: m.lo, hi: m.hi })
      chunks.push(sorted)
      start += list.length
    }
    if (!start) { recs.push(null); continue }
    const flat = new Uint32Array(start * 5)
    let at = 0
    for (const c of chunks) { flat.set(c, at); at += c.length }
    const body = packFaces({ version: 1, sections, styles: STYLES, sun: null, grouped: true }, new Uint8Array(flat.buffer), false)
    const rel = `far/${band}/${key}.far`
    mkdirSync(dirname(join(dir, rel)), { recursive: true })
    writeFileSync(join(dir, rel), body)
    recs.push({ path: rel, bytes: body.length, sha256: sha(body) })
  }
  return recs
}

/**
 * Builds a minimal level-0 `BAY1` tile covering `[lx*2500, (lx+1)*2500) × [lz*2500, (lz+1)*2500)`.
 * Surface callback `surfaceFn(wx, wz)` returns `{ g, cls, tint }`.
 */
function buildSyntheticL0Bay1(lx, lz, surfaceFn) {
  const x0 = lx * 2500, z0 = lz * 2500
  const gstep = 10, gw = 251
  const tstep = 10, tw = 266, tx0 = x0 - 80, tz0 = z0 - 80
  const hdr = new Int32Array([
    0x31594142, 0, 0, 2500,
    gstep, gw, x0, z0,
    tstep, tw, tx0, tz0,
    0, 0, 0, 0,
  ])
  const ground = new Int16Array(gw * gw)
  for (let j = 0; j < gw; j++) {
    const wz = z0 + j * gstep
    for (let i = 0; i < gw; i++) {
      const wx = x0 + i * gstep
      ground[j * gw + i] = surfaceFn(wx, wz).g
    }
  }
  const top = new Int16Array(tw * tw).fill(-32768)
  const cls = new Uint8Array(tw * tw)
  const tint = new Uint8Array(tw * tw)
  for (let j = 0; j < tw; j++) {
    const wz = tz0 + j * tstep + (tstep >> 1)
    for (let i = 0; i < tw; i++) {
      const wx = tx0 + i * tstep + (tstep >> 1)
      const s = surfaceFn(wx, wz)
      cls[j * tw + i] = s.cls
      tint[j * tw + i] = s.tint
    }
  }
  return Buffer.concat([
    Buffer.from(hdr.buffer),
    Buffer.from(ground.buffer),
    Buffer.from(top.buffer),
    Buffer.from(cls.buffer),
    Buffer.from(tint.buffer),
  ])
}

/** Builds a minimal `BRDG` binary (`bay/bridges.bin`) containing one elevated motorway viaduct with piers. */
function buildSyntheticBridgesBin() {
  // Single elevated motorway span running along z = 1200 from x = 400 to x = 4200 at y = 180 (y4 = 720),
  // half-widths hl = 80, hr = 80 (16 m wide), slab thick = 14 (1.4 m), barriers on both sides, 3 piers.
  const flags = 1 | 2 | 4 | (4 << 6) // FLAG_MOTORWAY | FLAG_BARRIER_L | FLAG_BARRIER_R | 4 lanes
  const thick = 14
  const verts = [
    [400, 1200, 180 * 4, 80, 80, 0],
    [2200, 1200, 180 * 4, 80, 80, 0],
    [4200, 1200, 180 * 4, 80, 80, 0],
  ]
  const piers = [
    [1000, 1200, 166, 95, 10, 0, 1, 35, 35],
    [2200, 1200, 166, 95, 10, 0, 1, 35, 35],
    [3400, 1200, 166, 95, 10, 0, 1, 35, 35],
  ]
  const parts = []
  const hdr = Buffer.alloc(20)
  hdr.write('BRDG', 0, 'latin1')
  hdr.writeInt32LE(1, 4)
  hdr.writeInt32LE(1, 8)
  hdr.writeInt32LE(verts.length, 12)
  hdr.writeInt32LE(piers.length, 16)
  parts.push(hdr)

  const sh = Buffer.alloc(8)
  sh.writeUInt16LE(flags, 0)
  sh[2] = thick
  sh.writeUInt16LE(verts.length, 4)
  parts.push(sh)

  const v0 = Buffer.alloc(16)
  v0.writeInt32LE(verts[0][0], 0)
  v0.writeInt32LE(verts[0][1], 4)
  v0.writeInt32LE(verts[0][2], 8)
  v0[12] = verts[0][3]; v0[13] = verts[0][4]; v0[14] = verts[0][5]
  parts.push(v0)
  for (let i = 1; i < verts.length; i++) {
    const dv = Buffer.alloc(10)
    dv.writeInt16LE(verts[i][0] - verts[i - 1][0], 0)
    dv.writeInt16LE(verts[i][1] - verts[i - 1][1], 2)
    dv.writeInt16LE(verts[i][2] - verts[i - 1][2], 4)
    dv[6] = verts[i][3]; dv[7] = verts[i][4]; dv[8] = verts[i][5]
    parts.push(dv)
  }
  for (const p of piers) {
    const pb = Buffer.alloc(20)
    pb.writeInt32LE(p[0], 0)
    pb.writeInt32LE(p[1], 4)
    pb.writeInt16LE(p[2], 8)
    pb.writeInt16LE(p[3], 10)
    pb[12] = p[4]; pb.writeInt8(p[5], 13); pb.writeInt8(p[6], 14)
    pb[16] = p[7]; pb[17] = p[8]
    parts.push(pb)
  }
  return Buffer.concat(parts)
}

/** Reads every upward-facing top face of tile `tk` across all 3 bands from `listing` + `files`/`dir`. */
function collectTileFaces(listing, files, fallbackDir, tk) {
  const faces = []
  const recs = listing.tiles[tk] ?? []
  for (let band = 0; band < 3; band++) {
    const rec = recs[band]
    if (!rec) continue
    const raw = files?.get(rec.path) ?? readFileSync(join(fallbackDir, rec.path))
    const dec = readFaces(raw)
    for (const s of dec.head.sections) {
      const w = dec.words.subarray(s.start * 5, (s.start + s.count) * 5)
      for (let f = 0; f < s.count; f++) {
        const o = f * 5
        const e = extent(w[o], w[o + 1], w[o + 2])
        const x0 = s.pos[0] + e.x0 * s.cell, x1 = s.pos[0] + e.x1 * s.cell
        const z0 = s.pos[2] + e.z0 * s.cell, z1 = s.pos[2] + e.z1 * s.cell
        faces.push({
          band,
          layer: s.layer,
          axis: e.axis,
          x0, x1, z0, z1,
          y0: s.pos[1] + e.y0,
          y1: s.pos[1] + e.y1,
          rgb: w[o + 3] & 0xffffff,
          style: w[o + 3] >>> 24,
          bid: w[o + 4] & NUMBER,
        })
      }
    }
  }
  return faces
}

/** Finds the highest upward-facing (`axis === 0`) face covering world `(wx, wz)` in a tile. */
function highestTopAt(faces, wx, wz, layerFilter = null) {
  let best = null
  for (let i = 0; i < faces.length; i++) {
    const f = faces[i]
    if (f.axis !== 0) continue
    if (layerFilter && !layerFilter(f.layer)) continue
    if (wx >= f.x0 && wx <= f.x1 && wz >= f.z0 && wz <= f.z1) {
      if (!best || f.y1 > best.y1) best = f
    }
  }
  return best
}

const rgbDist = (a, b) => {
  const ar = (a >>> 16) & 255, ag = (a >>> 8) & 255, ab = a & 255
  const br = (b >>> 16) & 255, bg = (b >>> 8) & 255, bb = b & 255
  return Math.max(Math.abs(ar - br), Math.abs(ag - bg), Math.abs(ab - bb))
}
const packRgb = ([r, g, b]) => ((r << 16) | (g << 8) | b) >>> 0

/**
 * Audits a tile covered by L0 packs:
 *  - counts old lidar faces standing > 2.5 m above ground (excluding hero landmarks & baked core layers),
 *  - counts old lidar `ground`/`land` faces still present,
 *  - compares height and tone of sampled points (freeway deck, lawn, pavement, street) against core cells.
 */
function auditCoveredGround(faces, coreSamples, groundBaseY = 100) {
  let oldGroundCount = 0
  let strayAboveGroundCount = 0
  for (const f of faces) {
    if (f.layer === 'ground' || f.layer === 'ground-far' || f.layer === 'ground-near' || f.layer === 'ground-inland' || f.layer === 'land') {
      oldGroundCount++
    }
    if ((f.layer === 'far' || f.layer === 'near' || f.layer === 'far-crown0' || f.layer === 'solid') && f.y1 > groundBaseY + 25) {
      strayAboveGroundCount++
    }
  }
  const sampleResults = []
  for (const s of coreSamples) {
    const hit = highestTopAt(faces, s.wx, s.wz)
    const dh = hit ? Math.abs(hit.y1 - s.expectedY) : Infinity
    const drgb = hit ? rgbDist(hit.rgb, s.expectedRgb) : Infinity
    const styleOk = hit ? (hit.layer === GROUND_LAYER && hit.style === s.expectedStyle) : false
    const ok = Boolean(hit) && dh <= GROUND_YQ && drgb <= 2 && styleOk
    sampleResults.push({ ...s, hit, dh, drgb, styleOk, ok })
  }
  const passed = oldGroundCount === 0 && strayAboveGroundCount === 0 && sampleResults.every((r) => r.ok)
  return { passed, oldGroundCount, strayAboveGroundCount, sampleResults }
}

const tmp = mkdtempSync(join(tmpdir(), 'vw-far-ground-own-'))
try {
  const bayDir = join(tmp, 'bay')
  const relDir = join(tmp, 'sf', 'releases', 'test')
  mkdirSync(bayDir, { recursive: true })
  mkdirSync(join(relDir, 'bay'), { recursive: true })

  // Write bridges.bin in sibling bay/ dir so loadGroundSurveys finds it automatically
  writeFileSync(join(bayDir, 'bridges.bin'), buildSyntheticBridgesBin())

  // Surface layout for tile 0_0 ([0..5000) × [0..5000)):
  //   z in [0, 400)        : open Bay sea (WATER_HERE, g = 0) -> omitted from FAR1!
  //   z in [400, 1600)     : asphalt street (ROAD, g = 100) + elevated freeway deck at z = 1200, y = 180
  //   z in [1600, 2200)    : concrete pavement (PAVEMENT, g = 100)
  //   z in [2200, 3800)    : park lawn (GRASS_HERE, g = 100), with inland pond in [3000..3600, 2600..3200]
  //   z in [3800, 5000)    : yard / residential lot (YARD, g = 100)
  const surfaceFn = (wx, wz) => {
    if (wz < 400) return { g: 0, cls: 5, tint: 0 } // WATER_HERE open bay
    if (wz < 1600) return { g: 100, cls: 0, tint: 10 } // ROAD
    if (wz < 2200) return { g: 100, cls: 1, tint: 6 } // PAVEMENT
    if (wz < 3800) {
      if (wx >= 3000 && wx <= 3600 && wz >= 2600 && wz <= 3200) return { g: 100, cls: 5, tint: 151 } // inland pond
      return { g: 100, cls: 2, tint: 81 } // GRASS_HERE
    }
    return { g: 100, cls: 4, tint: 7 } // YARD
  }

  // Write all 4 L0 packs for tile 0_0 and 1 L0 pack (quadrant 0_2) for partial tile 0_1; 0 L0 packs for tile 1_0.
  const tiles0 = {}
  for (const [lx, lz] of [[0, 0], [1, 0], [0, 1], [1, 1], [0, 2]]) {
    const lk = `${lx}_${lz}`
    const rel = `bay/${lk}.bay`
    writeFileSync(join(relDir, rel), buildSyntheticL0Bay1(lx, lz, surfaceFn))
    tiles0[lk] = { path: rel }
  }

  // Old unbaked release tiles:
  //   0_0: old flat grey lidar `ground` at y=90 (wrong height & flat grey tone), olive lidar hedge over freeway
  //        (`far-crown0` at y=190), 30 m grey lidar pole (`far`, bid=0, y=400), and a protected `hero` monument.
  //   1_0: uncovered across-the-water tile with old `ground` + `far-crown0` (must stay untouched).
  //   0_1: partial L0 tile with old `ground` in covered quadrant (0_2) and uncovered quadrant (1_2).
  const oldGroundTile0 = new Uint32Array([
    ...boxFaces(0, 0, 480, 480, 0, 90, 0, 0, 0x777777),
  ])
  const oldHedgeOverFreeway = new Uint32Array([
    ...boxFaces(100, 112, 200, 16, 100, 190, 0, 0, 0x3e622e), // olive hedge over freeway z=1120..1280
  ])
  const oldGreyPole = new Uint32Array([
    ...boxFaces(180, 280, 4, 4, 100, 400, 0, 0, 0x808080), // 30 m grey pole over lawn
  ])
  const heroMonument = new Uint32Array([
    ...boxFaces(420, 420, 16, 16, 100, 340, 900100, 0, 0xd8d2c6),
  ])
  const tile0Recs = writeSyntheticFarTile(relDir, '0_0', [
    { layer: 'ground', pos: [0, 0, 0], cell: 10, words: oldGroundTile0 },
    { layer: 'far-crown0', pos: [0, 0, 0], cell: 10, words: oldHedgeOverFreeway },
    { layer: 'far', pos: [0, 0, 0], cell: 10, words: oldGreyPole },
    { layer: 'hero', pos: [0, 0, 0], cell: 10, words: heroMonument },
  ])
  const tile1Recs = writeSyntheticFarTile(relDir, '1_0', [
    { layer: 'ground', pos: [5000, 0, 0], cell: 10, words: new Uint32Array(boxFaces(10, 10, 200, 200, 0, 100, 0, 0, 0x6a6a6a)) },
    { layer: 'far-crown0', pos: [5000, 0, 0], cell: 10, words: new Uint32Array(boxFaces(40, 40, 20, 20, 100, 220, 0, 0, 0x3e622e)) },
  ])
  const tilePartialRecs = writeSyntheticFarTile(relDir, '0_1', [
    {
      layer: 'ground',
      pos: [0, 0, 5000],
      cell: 10,
      words: new Uint32Array([
        ...boxFaces(40, 40, 80, 80, 0, 100, 0, 0, 0x777777),   // in covered quad (0, 2) -> replaced
        ...boxFaces(300, 40, 80, 80, 0, 100, 0, 0, 0x777777),  // in uncovered quad (1, 2) -> preserved!
      ]),
    },
  ])

  const manifest = {
    version: 1,
    levels: [{ level: 0, tiles: tiles0 }],
    far: {
      size: SIZE,
      bands: BANDS,
      lods: [64, 32, 16, 8, 4, 2, 1],
      tiles: { '0_0': tile0Recs, '1_0': tile1Recs, '0_1': tilePartialRecs },
      ground: ['0_0', '1_0', '0_1'],
    },
  }
  writeFileSync(join(relDir, 'manifest.json'), JSON.stringify(manifest))

  // Minimal 1-house pack far from sampled spots so whole-city mode runs cleanly
  const flatG = Array(9).fill(0)
  const hse = encodeHouses([{
    id: 'far-away-house', replaces: [4400, 4400, 4580, 4580], corner: [4400, 4400], toward: [4580, 4400], depth: 180,
    style: 'Edwardian', floors: 2, streets: ['front'], trade: 'stoop', seed: 11, scheme: 0, foot: 100,
    ground: { front: flatG, left: flatG, right: flatG, back: flatG },
  }], wasmPath)
  const hsePath = join(tmp, 'houses.hse')
  writeFileSync(hsePath, hse)

  // Query core.wasm directly at the 4 reference places to establish exact ground truth (height & tone)
  const core = openCore(wasmPath)
  loadGroundSurveys(core, relDir)
  give(core, placeRulesBin(tiles0), core.world_rules_load, 'rules')
  const ring = loadTileL0Ring(core, relDir, tiles0, 0, 0)
  const sampleCoreGround = (wx, wz) => {
    const g = core.ground_at(wx, wz)
    const k = core.world_kind(wx, g - 1, wz)
    const nk = normalizeGroundKind(k)
    const mat = nk & 15
    const expectedStyle = mat === 6 ? GROUND_STYLE_ASPHALT : mat === 3 ? GROUND_STYLE_GRASS : mat === 5 ? GROUND_STYLE_WATER : GROUND_STYLE_CONCRETE
    return { expectedY: Math.floor((g + 4) / GROUND_YQ) * GROUND_YQ, expectedRgb: packRgb(kindRgb(nk)), expectedStyle }
  }
  // Query core's LOD-3 sector at freeway deck (2000, 1200) for exact deck height & tone
  const deckWx = 2000, deckWz = 1200
  const dsx = Math.floor(deckWx / 512), dsz = Math.floor(deckWz / 512)
  let deckTopY = -1, deckKind = 0
  const wc = core.make_sector(dsx, 0, dsz, 3)
  const sWords = new Uint32Array(core.memory.buffer, core.tree_words(), wc)
  walkSectorTree(sWords, (lx, ly, lz, k) => {
    const wx = dsx * 512 + lx * BRIDGE_CELL + 4
    const wz = dsz * 512 + lz * BRIDGE_CELL + 4
    if (Math.abs(wx - deckWx) <= 4 && Math.abs(wz - deckWz) <= 4) {
      const top = (ly + 1) * BRIDGE_CELL
      if (top > deckTopY) { deckTopY = top; deckKind = k & 0xff0f }
    }
  })
  const coreSamples = [
    { name: 'freeway deck', wx: deckWx, wz: deckWz, expectedY: deckTopY, expectedRgb: packRgb(kindRgb(deckKind)), expectedStyle: GROUND_STYLE_CONCRETE },
    { name: 'park lawn', wx: 1500, wz: 2800, ...sampleCoreGround(1500, 2800) },
    { name: 'pavement', wx: 1500, wz: 1900, ...sampleCoreGround(1500, 1900) },
    { name: 'street', wx: 1500, wz: 700, ...sampleCoreGround(1500, 700) },
  ]
  dropTileL0Ring(core, ring)

  // 2. Old unbaked tiles MUST FAIL the audit!
  const beforeFaces = collectTileFaces(manifest.far, null, relDir, '0_0')
  const beforeAudit = auditCoveredGround(beforeFaces, coreSamples, 100)
  check(
    !beforeAudit.passed
      && beforeAudit.oldGroundCount > 0
      && beforeAudit.strayAboveGroundCount > 0
      && beforeAudit.sampleResults.every((r) => !r.ok),
    `old unbaked tile 0_0 fails ground audit (oldGround=${beforeAudit.oldGroundCount}, strayAbove=${beforeAudit.strayAboveGroundCount}, failedSamples=${beforeAudit.sampleResults.filter((r) => !r.ok).length}/4)`,
  )

  // 3. Bake with 1 worker and 2 workers
  const w1 = await bakeHouseFar({ houses: hsePath, release: relDir, wholeCity: true, workers: 1, wasmPath, quiet: true })
  const w2 = await bakeHouseFar({ houses: hsePath, release: relDir, wholeCity: true, workers: 2, wasmPath, quiet: true })

  // 4. Baked tile 0_0 MUST PASS the audit!
  const afterFaces = collectTileFaces(w1.listing, w1.files, relDir, '0_0')
  const afterAudit = auditCoveredGround(afterFaces, coreSamples, 100)
  check(
    afterAudit.oldGroundCount === 0 && afterAudit.strayAboveGroundCount === 0,
    `baked tile 0_0 has zero old lidar ground (${afterAudit.oldGroundCount}) and zero stray lidar faces above ground (${afterAudit.strayAboveGroundCount})`,
  )
  for (const r of afterAudit.sampleResults) {
    check(
      r.ok,
      `sampled ${r.name} matches core cells (far y=${r.hit?.y1} vs core ${r.expectedY}, dh=${r.dh}, rgb=${r.hit ? r.hit.rgb.toString(16).padStart(6, '0') : 'none'} vs ${r.expectedRgb.toString(16).padStart(6, '0')}, style=${r.hit?.style} vs ${r.expectedStyle})`,
    )
  }

  // 5. Open Bay water omitted; inland pond baked as GROUND_STYLE_WATER; hero preserved
  const seaHit = highestTopAt(afterFaces, 1500, 150, (l) => l === GROUND_LAYER)
  const pondHit = highestTopAt(afterFaces, 3300, 2900, (l) => l === GROUND_LAYER)
  const heroFaces = afterFaces.filter((f) => f.layer === 'hero')
  check(seaHit === null, `open Bay sea (g=0) produces zero ground faces (hit=${seaHit ? 'present' : 'null'})`)
  check(
    pondHit !== null && pondHit.style === GROUND_STYLE_WATER && Math.abs(pondHit.y1 - 100) <= GROUND_YQ,
    `inland pond (g=100) baked as GROUND_STYLE_WATER (style=${pondHit?.style}, y=${pondHit?.y1})`,
  )
  check(heroFaces.length === 5, `hero landmark preserved intact (${heroFaces.length} faces)`)

  // 6. Uncovered tile 1_0 and uncovered quadrant of partial tile 0_1 preserved
  const uncoveredFaces = collectTileFaces(w1.listing, w1.files, relDir, '1_0')
  const partialFaces = collectTileFaces(w1.listing, w1.files, relDir, '0_1')
  check(
    uncoveredFaces.some((f) => f.layer === 'ground')
      && uncoveredFaces.some((f) => f.layer === 'far-crown0')
      && !uncoveredFaces.some((f) => f.layer === GROUND_LAYER),
    `uncovered tile 1_0 keeps all old lidar faces and adds zero ground-own faces`,
  )
  const partialOldCovered = partialFaces.filter((f) => f.layer === 'ground' && f.x0 < 2500)
  const partialOldUncovered = partialFaces.filter((f) => f.layer === 'ground' && f.x0 >= 2500)
  const partialNewOwn = partialFaces.filter((f) => f.layer === GROUND_LAYER)
  check(
    partialOldCovered.length === 0 && partialOldUncovered.length > 0 && partialNewOwn.length > 0,
    `partial L0 tile 0_1 drops covered-quadrant old ground (${partialOldCovered.length}), keeps uncovered quadrant (${partialOldUncovered.length}), and bakes ground-own (${partialNewOwn.length})`,
  )

  // 7. Honest measure() headers and 1-worker vs 2-worker byte-identical determinism
  let badHeaders = 0
  for (const [, buf] of w1.files) {
    const dec = readFaces(buf)
    for (const s of dec.head.sections) {
      const w = dec.words.subarray(s.start * 5, (s.start + s.count) * 5)
      const m = measure(w, s, s.start)
      if (!m || !isDeepStrictEqual(m.runs, s.runs) || !isDeepStrictEqual(m.lo, s.lo) || !isDeepStrictEqual(m.hi, s.hi)) badHeaders++
    }
  }
  let workerDiffs = JSON.stringify(w1.listing) === JSON.stringify(w2.listing) ? 0 : 1
  if (w1.files.size !== w2.files.size) workerDiffs++
  for (const [k, b1] of w1.files) {
    const b2 = w2.files.get(k)
    if (!b2 || Buffer.compare(b1, b2) !== 0) workerDiffs++
  }
  check(badHeaders === 0, `all baked tile sections have honest measure() headers (badHeaders=${badHeaders})`)
  check(workerDiffs === 0, `1-worker and 2-worker whole-city bakes are byte-identical (diffs=${workerDiffs})`)
} finally {
  rmSync(tmp, { recursive: true, force: true })
}

if (failures.length) {
  console.error(`\nfar-ground-own: ${failures.length} failure(s):\n  - ${failures.join('\n  - ')}`)
  process.exit(1)
}
console.log('far-ground-own: ok')
