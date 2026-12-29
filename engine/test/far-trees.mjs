#!/usr/bin/env node
// Automated checks for core-baked far trees in the far model (#2836, sf/far/trees-tile.mjs & page/far.ts).
//
//   node engine/test/far-trees.mjs
//
// Checks:
//   1. `farWhole(TREE_LAYER) === 2` and `page/far.ts` keeps core crowns in near-cell colour at handover (day & night)
//      while blending to distant-hill olive from 900 m to 2 km and keeping bark and distant hills intact.
//   2. On the old unbaked release fixture, the crown audit FAILS (proving the check catches oversized/unreplaced lidar canopy).
//   3. After baking, every far crown stands over its near trunk, is no wider than the near voxel crown + 1 cell,
//      and is at least 80% as wide.
//   4. No tree is written twice (zero duplicate faces, cross-quadrant & cross-tile boundary trees emitted exactly once).
//   5. Band 0 holds only the cheaper inscribed proxy (fewer faces than Band 1, no unsplit detailed 1 m quads).
//   6. Old lidar canopy (`far-crown0`, `tree:bark`, `tree:leafy`) is dropped in 16 m squares around core trees,
//      kept in trunkless squares and tiles without L0 trees, and `treesTooHigh` still drops crane spikes.
//   7. A crown is no stack of slabs (#2580): seen from the side its outline goes in and out, and the air between two lobes
//      one over the other stays open.
//   8. 1-worker and 2-worker whole-city bakes produce byte-identical `far.json` and `.far` files with honest `measure()` headers.
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { farWhole } from '../page/far.ts'
import { BANDS, SIZE, extent, measure, packFaces, readFaces, sizeOf, wayOf } from '../sf/far/codec.mjs'
import { NUMBER } from '../sf/far/codec.mjs'
import { bakeHouseFar } from '../sf/far/houses.mjs'
import { isSurveyedTreeFace, kindRgb } from '../sf/far/houses-tile.mjs'
import {
  TREE_CELL,
  TREE_LAYER,
  TREE_REPLACE_SQUARE,
  bakeTileTrees,
  dropTileL0Packs,
  loadTileL0Packs,
  queryTileTrees,
} from '../sf/far/trees-tile.mjs'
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

// 7. The shape of a crown: two lobes 14 m across, one over the other with 8 m of air between them.
{
  const lobe = (y) => ({ x: 1500, z: 1500, y, rx: 90, ry: 60, rz: 90, foot: y - 60, top: y + 60 })
  const { sectionsByBand } = bakeTileTrees('0_0', [{ stem: null, palm: null, lobes: [lobe(120), lobe(320)], leafKind: 10 | (2 << 8), barkKind: 8 }], 0, 0)
  const rows = new Map()
  for (const { frame, words, count } of sectionsByBand.flat()) {
    if (frame.cell !== TREE_CELL) continue
    for (let f = 0; f < count; f++) {
      const o = f * 5
      if (((words[o + 2] >>> 10) & 3) !== 2) continue
      const x = words[o] & 0x7ff, across = words[o] >>> 22
      for (let y = (words[o + 1] & 0xffff) / TREE_CELL; y < (words[o + 1] >>> 16) / TREE_CELL; y++) {
        const row = rows.get(y) ?? rows.set(y, new Set()).get(y)
        for (let k = 0; k < across; k++) row.add(x + k)
      }
    }
  }
  const wide = Array.from({ length: 40 }, (_, y) => rows.get(y)?.size ?? 0)
  const lowest = wide.findIndex((w) => w > 0), highest = wide.findLastIndex((w) => w > 0)
  const open = wide.slice(lowest, highest + 1).filter((w) => w === 0).length
  // A smooth lobe grows to its middle and shrinks again: its width turns once. The two together turn twice.
  const turns = [wide.slice(0, 22), wide.slice(22)].map((half) => {
    const steps = half.slice(1).map((w, i) => Math.sign(w - half[i])).filter(Boolean)
    return steps.filter((v, i) => i && v !== steps[i - 1]).length
  })
  check(open >= 2, `the air between two lobes stays open (${open} rows of 1 m; widths ${wide.slice(lowest, highest + 1).join(' ')})`)
  check(turns.some((n) => n >= 3), `a crown's outline goes in and out with its clumps (its width turns ${turns.join(' and ')} times, 1 on a smooth one)`)
}

// 1. Shader & layer contract
{
  const farSrc = readFileSync(new URL('../page/far.ts', import.meta.url), 'utf8')
  check(
    TREE_LAYER.includes('crown') && farWhole(TREE_LAYER) === 2,
    `tree layer ${JSON.stringify(TREE_LAYER)} maps to farWhole === 2`,
  )
  check(
    farSrc.includes('if (b.whole == 2u) { return select(0.0, 1.0, wall.g > wall.r); }')
      && farSrc.includes('if (wall.g <= wall.r) { return wall; }')
      && farSrc.includes('smoothstep(9000.0, 20000.0, dist)')
      && farSrc.includes('if (b.whole == 2u && rgb.g > rgb.r) { col += leafNight(paint, in.n, at, 1.0) * dark * 0.6; }'),
    'page/far.ts keeps core crowns in near-cell colour at handover (day & night), preserves bark, and blends distant hills 900 m..2 km',
  )
}

/** Builds a synthetic FAR1 box of faces spanning Band 0/1 at `cell = 10` (1 m). */
function boxFaces(x, z, w, d, y0, y1, bid, style = 0, rgb = 0x485a2c) {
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

/** Builds a minimal level-0 `BAY1` tile covering `[lx*2500, (lx+1)*2500) × [lz*2500, (lz+1)*2500)`. */
function buildSyntheticL0Bay1(lx, lz, trunks, canopyPatches) {
  const x0 = lx * 2500, z0 = lz * 2500
  const gstep = 10, gw = 251
  const tstep = 5, tw = 532, tx0 = x0 - 80, tz0 = z0 - 80
  const hdr = new Int32Array([
    0x31594142, 0, 0, 2500,
    gstep, gw, x0, z0,
    tstep, tw, tx0, tz0,
    0, 0, trunks.length, 0,
  ])
  const ground = new Int16Array(gw * gw).fill(100)
  const top = new Int16Array(tw * tw).fill(-32768)
  const cls = new Uint8Array(tw * tw).fill(2) // GRASS_HERE
  const tint = new Uint8Array(tw * tw).fill(16 + 7 * 10 + 5) // colour(7, 5)
  for (const patch of canopyPatches) {
    const i0 = Math.max(0, Math.floor((patch.x - patch.r - tx0) / tstep))
    const i1 = Math.min(tw - 1, Math.ceil((patch.x + patch.r - tx0) / tstep))
    const j0 = Math.max(0, Math.floor((patch.z - patch.r - tz0) / tstep))
    const j1 = Math.min(tw - 1, Math.ceil((patch.z + patch.r - tz0) / tstep))
    for (let j = j0; j <= j1; j++) {
      const wz = tz0 + j * tstep + 2
      for (let i = i0; i <= i1; i++) {
        const wx = tx0 + i * tstep + 2
        if ((wx - patch.x) ** 2 + (wz - patch.z) ** 2 <= patch.r * patch.r) {
          const k = j * tw + i
          cls[k] = 2 | 8 // GRASS_HERE | CANOPY
          top[k] = Math.max(top[k], patch.top)
        }
      }
    }
  }
  const trunkBuf = new Int32Array(trunks.length * 4)
  for (let i = 0; i < trunks.length; i++) trunkBuf.set(trunks[i], i * 4)
  return Buffer.concat([
    Buffer.from(hdr.buffer),
    Buffer.from(ground.buffer),
    Buffer.from(top.buffer),
    Buffer.from(cls),
    Buffer.from(tint),
    Buffer.from(trunkBuf.buffer),
  ])
}

/**
 * Audits a tile's far crown faces against the core's ground-truth near trees (`bay_trees` + `world_kind`).
 * Returns `{ ok, issues, perTree, oldCanopyNearTrunks, duplicates }` — designed to FAIL on old lidar canopy bakes
 * and PASS on core-baked far trees.
 */
function auditTileTrees({ releaseDir, outDir, listing, tk, core, tiles0, treeCoords }) {
  const [tx, tz] = tk.split('_').map(Number)
  const tileX0 = tx * SIZE, tileZ0 = tz * SIZE
  const loaded = loadTileL0Packs(core, releaseDir, tiles0, tx, tz)
  const coreTrees = queryTileTrees(core, tileX0, tileZ0, SIZE)

  // Collect all crown/leaf faces from the tile's far files
  const crownLeafFaces = []
  const crownStemFaces = []
  let oldCanopyNearTrunks = 0
  let duplicates = 0
  let band0TreeFaces = 0, band1TreeFaces = 0
  const seenFaceKeys = new Set()

  for (let band = 0; band < 3; band++) {
    const rec = listing.tiles[tk]?.[band]
    if (!rec) continue
    const pOut = outDir ? join(outDir, rec.path) : null
    const bytes = readFileSync(pOut && existsSync(pOut) ? pOut : join(releaseDir, rec.path))
    const dec = readFaces(bytes)
    for (const s of dec.head.sections) {
      const w = dec.words.subarray(s.start * 5, (s.start + s.count) * 5)
      const isNewTree = s.layer === TREE_LAYER
      const isOldCrown = s.layer.includes('crown') && !isNewTree
      for (let f = 0; f < s.count; f++) {
        const o = f * 5
        const w0 = w[o], w1 = w[o + 1], w2 = w[o + 2], w3 = w[o + 3], w4 = w[o + 4]
        const rgb = w3 & 0xffffff, style = w3 >>> 24
        const e = extent(w0, w1, w2)
        const ax0 = s.pos[0] + (s.c0[0] * e.x0 + s.c2[0] * e.z0) * s.cell
        const ax1 = s.pos[0] + (s.c0[0] * e.x1 + s.c2[0] * e.z1) * s.cell
        const az0 = s.pos[2] + (s.c0[2] * e.x0 + s.c2[2] * e.z0) * s.cell
        const az1 = s.pos[2] + (s.c0[2] * e.x1 + s.c2[2] * e.z1) * s.cell
        const x0 = Math.min(ax0, ax1), x1 = Math.max(ax0, ax1)
        const z0 = Math.min(az0, az1), z1 = Math.max(az0, az1)
        const y0 = s.pos[1] + e.y0, y1 = s.pos[1] + e.y1
        const mx = (x0 + x1) * 0.5, mz = (z0 + z1) * 0.5
        if (isNewTree) {
          if (band === 0) band0TreeFaces++
          if (band === 1) band1TreeFaces++
          const fk = `${band}:${s.cell}:${w0}:${w1}:${w2}:${w3}`
          if (seenFaceKeys.has(fk)) duplicates++
          seenFaceKeys.add(fk)
          const r = (rgb >>> 16) & 255, g = (rgb >>> 8) & 255
          if (g > r) crownLeafFaces.push({ x0, x1, z0, z1, y0, y1, mx, mz, rgb, band, cell: s.cell })
          else crownStemFaces.push({ x0, x1, z0, z1, y0, y1, mx, mz, rgb, band, cell: s.cell })
        } else if (isOldCrown || ((s.layer === 'far' || s.layer === 'near') && (w4 & NUMBER) === 0 && isSurveyedTreeFace(rgb, style))) {
          // Include old canopy in crownLeafFaces too when auditing an old bake without `TREE_LAYER`
          if (isOldCrown) crownLeafFaces.push({ x0, x1, z0, z1, y0, y1, mx, mz, rgb, band, cell: s.cell, old: true })
          for (const [txc, tzc] of treeCoords) {
            if (Math.hypot(mx - txc, mz - tzc) < TREE_REPLACE_SQUARE * 0.5) { oldCanopyNearTrunks++; break }
          }
        }
      }
    }
  }

  const issues = []
  const perTree = []
  for (const t of coreTrees) {
    const cx = t.stem ? t.stem.x : (t.palm ? t.palm.x : t.lobes[0].x)
    const cz = t.stem ? t.stem.z : (t.palm ? t.palm.z : t.lobes[0].z)
    const parts = t.palm ? [t.palm] : t.lobes
    if (!parts.length) continue
    // Measure near voxel crown directly from core.world_kind
    let sx0 = Infinity, sx1 = -Infinity, sz0 = Infinity, sz1 = -Infinity, sy0 = Infinity, sy1 = -Infinity
    for (const p of parts) {
      sx0 = Math.min(sx0, p.x - p.rx - 10); sx1 = Math.max(sx1, p.x + p.rx + 10)
      sz0 = Math.min(sz0, p.z - p.rz - 10); sz1 = Math.max(sz1, p.z + p.rz + 10)
      sy0 = Math.min(sy0, p.foot - 5); sy1 = Math.max(sy1, p.top + 5)
    }
    let vx0 = Infinity, vx1 = -Infinity, vz0 = Infinity, vz1 = -Infinity, voxCnt = 0
    for (let x = Math.floor(sx0); x <= Math.ceil(sx1); x += 2) {
      for (let z = Math.floor(sz0); z <= Math.ceil(sz1); z += 2) {
        for (let y = Math.floor(sy0); y <= Math.ceil(sy1); y += 2) {
          if ((core.world_kind(x, y, z) & 15) === 13) {
            voxCnt++
            if (x < vx0) vx0 = x; if (x > vx1) vx1 = x
            if (z < vz0) vz0 = z; if (z > vz1) vz1 = z
          }
        }
      }
    }
    const nearW = voxCnt ? Math.max(vx1 - vx0 + 2, vz1 - vz0 + 2) * 0.1 : 0

    // Measure far crown faces within 10 m of this isolated tree's trunk
    let fx0 = Infinity, fx1 = -Infinity, fz0 = Infinity, fz1 = -Infinity, farCnt = 0
    for (const fc of crownLeafFaces) {
      if (Math.hypot(fc.mx - cx, fc.mz - cz) <= 100) {
        farCnt++
        if (fc.x0 < fx0) fx0 = fc.x0; if (fc.x1 > fx1) fx1 = fc.x1
        if (fc.z0 < fz0) fz0 = fc.z0; if (fc.z1 > fz1) fz1 = fc.z1
      }
    }
    const farW = farCnt ? Math.max(fx1 - fx0, fz1 - fz0) * 0.1 : 0
    const standsOver = farCnt > 0 && cx >= fx0 - TREE_CELL && cx <= fx1 + TREE_CELL && cz >= fz0 - TREE_CELL && cz <= fz1 + TREE_CELL
    const widthOk = nearW > 0 && farW <= nearW + TREE_CELL * 0.1 + 0.05 && farW >= nearW * 0.80
    const hasStem = crownStemFaces.some((st) => Math.hypot(st.mx - cx, st.mz - cz) <= 15)
    perTree.push({ id: t.id, form: t.form, cx, cz, nearW, farW, standsOver, widthOk, hasStem })
    if (!standsOver) issues.push(`tree ${t.id} at (${cx},${cz}) has no far crown over trunk`)
    if (!widthOk) issues.push(`tree ${t.id} width ${farW.toFixed(2)} m outside [80%, +1 cell] of near ${nearW.toFixed(2)} m`)
  }
  if (oldCanopyNearTrunks > 0) issues.push(`${oldCanopyNearTrunks} old canopy faces remain near core trunks`)
  if (duplicates > 0) issues.push(`${duplicates} duplicate tree faces found`)

  dropTileL0Packs(core, loaded)
  return { ok: issues.length === 0, issues, perTree, oldCanopyNearTrunks, duplicates, band0TreeFaces, band1TreeFaces, coreTrees }
}

const root = mkdtempSync(join(tmpdir(), 'vw-far-trees-test-'))
try {
  const relDir = join(root, 'release')
  const out1 = join(root, 'out-w1')
  const out2 = join(root, 'out-w2')
  mkdirSync(join(relDir, 'tiles/0'), { recursive: true })

  // Four well-separated trees in tile 0_0:
  //  - Broadleaf (800, 800), radius 3.4 m, height 16 m
  //  - Large plane (1600, 1200), radius 4.2 m, height 20 m (produces Band-0 inscribed proxy!)
  //  - Fan palm (2000, 800), height 15 m
  //  - Quadrant-border broadleaf (2495, 1600), radius 3.2 m, height 15 m (checks no double-emit across L0 seam)
  //  - Far-tile-border broadleaf (4990, 2000), radius 3.2 m, height 15 m (belongs ONLY to tile 0_0, never 1_0)
  const TRUNK_PALM = 1 << 16
  const TRUNK_PALM_FAN = 1 << 18
  const PLANE_FORM = 1 << 19
  const trunks00 = [
    [800, 800, 260, 2 | (34 << 8)],
    [1600, 1200, 300, 3 | (42 << 8) | PLANE_FORM],
    [2000, 800, 250, 2 | TRUNK_PALM | TRUNK_PALM_FAN],
    [2495, 1600, 250, 2 | (32 << 8)],
  ]
  const trunks10 = [
    [4990, 2000, 250, 2 | (32 << 8)],
  ]
  const patches00 = [
    { x: 800, z: 800, r: 36, top: 270 },
    { x: 1600, z: 1200, r: 44, top: 310 },
    { x: 2000, z: 800, r: 34, top: 260 },
    { x: 2495, z: 1600, r: 34, top: 260 },
  ]
  const patches10 = [
    { x: 2495, z: 1600, r: 34, top: 260 },
    { x: 4990, z: 2000, r: 34, top: 260 },
  ]
  // L0 tile 1_1 (in far tile 0_0) has low scrub (< 2.8 m, no tall tree trunks) while the old far tile has canopy at (3600, 3600).
  const patches11 = [
    { x: 3600, z: 3600, r: 40, top: 118 },
  ]

  const bayFiles = {
    '0_0': buildSyntheticL0Bay1(0, 0, trunks00, patches00),
    '1_0': buildSyntheticL0Bay1(1, 0, trunks10, patches10),
    '0_1': buildSyntheticL0Bay1(0, 1, [], []),
    '1_1': buildSyntheticL0Bay1(1, 1, [], patches11),
  }
  const tiles0 = {}
  for (const [lk, buf] of Object.entries(bayFiles)) {
    const rel = `tiles/0/${lk}.bay`
    writeFileSync(join(relDir, rel), buf)
    tiles0[lk] = { path: rel, bytes: buf.length, sha256: sha(buf) }
  }

  // Old release FAR1 tiles:
  //  - Tile 0_0 has oversized dark-olive far-crown0 slabs (12 m x 12 m!) + old bark + old leafy over our trunks,
  //    PLUS old far-crown0 + leafy at the trunkless square (3600, 3600), PLUS a 160 m crane spike at (3200, 4200)!
  //  - Tile 1_0 has NO L0 tiles (hills across the water), with old far-crown0 + bark + leafy at (6000, 2000)!
  const fTile0 = writeSyntheticFarTile(relDir, '0_0', [
    {
      layer: 'ground', pos: [0, 0, 0], cell: 20,
      words: new Uint32Array([0 | (0 << 11) | (250 << 22), 100 | (100 << 16), 250 | (0 << 10) | (1 << 12), 0x708a40, 0]),
    },
    {
      layer: 'far-crown0', pos: [0, 0, 0], cell: 10,
      words: new Uint32Array([
        ...boxFaces(74, 74, 12, 12, 140, 260, 0, 0, 0x485a2c),   // oversized old slab over (800, 800)
        ...boxFaces(154, 114, 13, 13, 140, 300, 0, 0, 0x364421), // oversized old slab over (1600, 1200)
        ...boxFaces(195, 75, 10, 10, 160, 250, 0, 0, 0x485a2c),  // old slab over palm (2000, 800)
        ...boxFaces(356, 356, 8, 8, 130, 240, 0, 0, 0x485a2c),   // trunkless square (3600, 3600) -> MUST STAY!
      ]),
    },
    {
      layer: 'far', pos: [0, 0, 0], cell: 10,
      words: new Uint32Array([
        ...boxFaces(79, 79, 2, 2, 100, 180, 0, 0, 0x544230),     // old bark at (800, 800) -> MUST GO!
        ...boxFaces(159, 119, 2, 2, 100, 190, 0, 0, 0x3e622e),   // old leafy at (1600, 1200) -> MUST GO!
        ...boxFaces(358, 358, 4, 4, 120, 210, 0, 0, 0x3e622e),   // trunkless square leafy -> MUST STAY!
        ...boxFaces(320, 420, 4, 4, 100, 1700, 0, 0, 0x2e4a24),  // 160 m crane spike -> MUST GO (`treesTooHigh`)!
      ]),
    },
  ])
  const fTile1 = writeSyntheticFarTile(relDir, '1_0', [
    {
      layer: 'ground', pos: [5000, 0, 0], cell: 20,
      words: new Uint32Array([0 | (0 << 11) | (250 << 22), 100 | (100 << 16), 250 | (0 << 10) | (1 << 12), 0x708a40, 0]),
    },
    {
      layer: 'far-crown0', pos: [5000, 0, 0], cell: 10,
      words: new Uint32Array(boxFaces(100, 200, 10, 10, 120, 230, 0, 0, 0x485a2c)), // hill across water -> MUST STAY!
    },
    {
      layer: 'far', pos: [5000, 0, 0], cell: 10,
      words: new Uint32Array([
        ...boxFaces(102, 202, 2, 2, 100, 180, 0, 0, 0x544230),
        ...boxFaces(104, 204, 4, 4, 110, 210, 0, 0, 0x3e622e),
      ]),
    },
  ])

  const manifest = {
    version: 1,
    levels: [{ level: 0, size: 2500, tiles: tiles0 }],
    far: {
      version: 1, size: SIZE, bands: BANDS, lods: [16, 8, 4, 2, 1, 0.5, 0.25],
      ground: ['0_0', '1_0'],
      tiles: { '0_0': fTile0, '1_0': fTile1 },
    },
  }
  writeFileSync(join(relDir, 'manifest.json'), JSON.stringify(manifest))

  // One small house far from all trees at [200..380, 200..380]
  const flatG = Array(9).fill(0)
  const hseBuf = encodeHouses([{
    id: 'far-away-house', replaces: [200, 200, 380, 380], corner: [200, 200], toward: [380, 200], depth: 180,
    style: 'Edwardian', floors: 2, streets: ['front'], trade: 'stoop', seed: 11, scheme: 0, foot: 100,
    ground: { front: flatG, left: flatG, right: flatG, back: flatG },
  }], wasmPath)
  const hsePath = join(root, 'houses.hse')
  writeFileSync(hsePath, hseBuf)

  const checkCore = openCore(wasmPath)
  give(checkCore, placeRulesBin(tiles0), checkCore.world_rules_load, 'trees-check-wrl')
  const allTrunkCoords = [...trunks00, ...trunks10].map(([x, z]) => [x, z])

  // 2. Prove the check FAILS on the old unbaked release!
  const oldAudit = auditTileTrees({
    releaseDir: relDir, outDir: null, listing: manifest.far, tk: '0_0', core: checkCore, tiles0, treeCoords: allTrunkCoords,
  })
  check(
    !oldAudit.ok && oldAudit.oldCanopyNearTrunks > 0 && oldAudit.perTree.some((t) => !t.widthOk),
    `old unbaked release fails tree audit (${oldAudit.issues.length} issues, oldCanopyNearTrunks=${oldAudit.oldCanopyNearTrunks})`,
  )

  // 3. Bake with 1 worker and 2 workers
  const run1 = await bakeHouseFar({ houses: hsePath, release: relDir, out: out1, step: 8, wasmPath, quiet: true, wholeCity: true, workers: 1 })
  const run2 = await bakeHouseFar({ houses: hsePath, release: relDir, out: out2, step: 8, wasmPath, quiet: true, wholeCity: true, workers: 2 })

  // 4. Audit baked tile 0_0 against near core ground truth
  const newAudit = auditTileTrees({
    releaseDir: relDir, outDir: out1, listing: run1.listing, tk: '0_0', core: checkCore, tiles0, treeCoords: allTrunkCoords,
  })
  check(
    newAudit.ok && newAudit.perTree.length === 5,
    `baked tile 0_0 passes all crown position/width/duplicate checks (${newAudit.perTree.length} trees${newAudit.issues.length ? '; ' + newAudit.issues.join('; ') : ''})`,
  )
  check(
    newAudit.perTree.every((t) => t.standsOver && t.hasStem && t.widthOk),
    `every baked crown stands on its trunk with stem and width in [80%, near+1m]: ${newAudit.perTree.map((t) => `${t.farW.toFixed(1)}/${t.nearW.toFixed(1)}m`).join(', ')}`,
  )
  check(
    newAudit.duplicates === 0,
    `no tree or face is written twice across L0 quadrant seams (duplicates=${newAudit.duplicates})`,
  )
  check(
    newAudit.band0TreeFaces > 0 && newAudit.band0TreeFaces < newAudit.band1TreeFaces,
    `Band 0 holds only cheaper tree proxies (band0=${newAudit.band0TreeFaces} < band1=${newAudit.band1TreeFaces})`,
  )

  // 5. Verify old canopy kept where there are no trees, crane spike removed, border tree only in 0_0, colours & measure() honest
  const validTreeRgbs = new Set()
  for (const t of newAudit.coreTrees) {
    const [lr, lg, lb] = kindRgb(t.leafKind)
    const [br, bg, bb] = kindRgb(t.barkKind)
    validTreeRgbs.add(((lr << 16) | (lg << 8) | lb) >>> 0)
    validTreeRgbs.add(((br << 16) | (bg << 8) | bb) >>> 0)
  }

  let keptTrunkless00 = 0, keptCrane00 = 0, badTreeRgb = 0, badHeaders = 0
  let keptHill10 = 0, strayTree10 = 0
  for (const tk of ['0_0', '1_0']) {
    for (let band = 0; band < 3; band++) {
      const rec = run1.listing.tiles[tk]?.[band]
      if (!rec) continue
      const p1 = join(out1, rec.path)
      const bytes = readFileSync(existsSync(p1) ? p1 : join(relDir, rec.path))
      if (sha(bytes) !== rec.sha256 || bytes.length !== rec.bytes) badHeaders++
      const dec = readFaces(bytes)
      for (const s of dec.head.sections) {
        const w = dec.words.subarray(s.start * 5, (s.start + s.count) * 5)
        if (s.layer === TREE_LAYER) {
          const expected = measure(w, s, s.start)
          if (!expected || !isDeepStrictEqual(expected, { runs: s.runs, lo: s.lo, hi: s.hi })) badHeaders++
          if (tk === '1_0') strayTree10 += s.count
          for (let f = 0; f < s.count; f++) {
            const rgb = w[f * 5 + 3] & 0xffffff
            if (!validTreeRgbs.has(rgb)) badTreeRgb++
          }
          continue
        }
        for (let f = 0; f < s.count; f++) {
          const o = f * 5
          const rgb = w[o + 3] & 0xffffff, style = w[o + 3] >>> 24
          const e = extent(w[o], w[o + 1], w[o + 2])
          const mx = s.pos[0] + (s.c0[0] * (e.x0 + e.x1) + s.c2[0] * (e.z0 + e.z1)) * s.cell * 0.5
          const mz = s.pos[2] + (s.c0[2] * (e.x0 + e.x1) + s.c2[2] * (e.z0 + e.z1)) * s.cell * 0.5
          if (tk === '0_0') {
            if ((s.layer === 'far-crown0' || (s.layer === 'far' && isSurveyedTreeFace(rgb, style))) && Math.hypot(mx - 3600, mz - 3600) < 100) {
              keptTrunkless00++
            }
            if (rgb === 0x2e4a24) keptCrane00++
          } else if (tk === '1_0') {
            if (s.layer === 'far-crown0' || (s.layer === 'far' && isSurveyedTreeFace(rgb, style))) keptHill10++
          }
        }
      }
    }
  }
  check(keptTrunkless00 === 10, `old canopy kept in trunkless 16 m square of tile 0_0 (${keptTrunkless00} faces)`)
  check(keptHill10 === 15 && strayTree10 === 0, `hills across water (tile 1_0) keep all old canopy (${keptHill10}) and receive zero duplicate border trees (${strayTree10})`)
  check(keptCrane00 === 0, `treesTooHigh still removes 160 m crane spike (left=${keptCrane00})`)
  check(badTreeRgb === 0 && badHeaders === 0, `all baked tree faces use core kindRgb colours and honest measure() headers (badRgb=${badTreeRgb}, badHeaders=${badHeaders})`)

  // 6. 1-worker vs 2-worker byte-for-byte determinism
  const far1 = readFileSync(join(out1, 'far.json'))
  const far2 = readFileSync(join(out2, 'far.json'))
  let byteDiffs = far1.equals(far2) ? 0 : 1
  for (const tk of ['0_0', '1_0']) {
    for (let band = 0; band < 3; band++) {
      const r1 = run1.listing.tiles[tk]?.[band], r2 = run2.listing.tiles[tk]?.[band]
      if (Boolean(r1) !== Boolean(r2)) { byteDiffs++; continue }
      if (!r1) continue
      const p1 = join(out1, r1.path), p2 = join(out2, r2.path)
      const b1 = readFileSync(existsSync(p1) ? p1 : join(relDir, r1.path))
      const b2 = readFileSync(existsSync(p2) ? p2 : join(relDir, r2.path))
      if (!b1.equals(b2)) byteDiffs++
    }
  }
  check(
    run1.report.workers === 1 && run2.report.workers === 2 && byteDiffs === 0,
    `1-worker and 2-worker runs produce byte-identical far.json and .far files (diffs=${byteDiffs})`,
  )
} finally {
  rmSync(root, { recursive: true, force: true })
}

console.log(failures.length ? `far-trees: ${failures.length} FAILED` : 'far-trees: ok')
process.exit(failures.length ? 1 : 0)
