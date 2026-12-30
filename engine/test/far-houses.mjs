#!/usr/bin/env node
// Automated checks for generated buildings in the far model (#2580, sf/far/houses.ts).
//
//   node engine/test/far-houses.mjs
//   node engine/test/far-houses.mjs --houses <file.hse> --release <dir>
//
// Checks:
//   1. Every building of the selection has baked faces in every band where the old building had them.
//   2. No old building face is left on any selected building's lot (while ground, heroes, and neighbours stay intact).
//   3. Baked height and outline agree with the building's own cells near the eye within one far cell (`step / 10` m).
//   4. Any tile with no selected building is untouched and byte-identical to the release listing.
//   5. Every modified band decodes cleanly with honest `measure()` headers, runs, and LOD prefixes.
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { stripTypeScriptTypes } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { BANDS, SIZE, extent, measure, packFaces, readFaces, sizeOf, wayOf } from '../sf/far/codec.ts'
import { NUMBER } from '../sf/far/codec.ts'
import { HOUSE_FACE_ID, HOUSES_SORT, bakeHouseFar, resolveRelease } from '../sf/far/houses.ts'
import { LOW_CELL, auditWholeCityBid0 } from '../sf/far/houses-tile.ts'
import { farWhole } from '../page/far.ts'
import { HOUSE_BYTES, encodeHouses, give, openCore, readHouseSection } from '../sf/houses.ts'
import { placeRulesBin } from '../sf/place-rules.ts'

const failures = []
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex')
const arg = (name, fallback = null) => {
  const i = process.argv.indexOf(`--${name}`)
  return i >= 0 && process.argv[i + 1] && !process.argv[i + 1].startsWith('--') ? process.argv[i + 1] : fallback
}
// The far painted a generated roof of light gravel a third as light as the same roof's cells, and its panes a mid blue-grey:
// the corrections the photographed city's faces take. A city's roofs all went dark along one line, 500 m out.
{
  const page = readFileSync(new URL('../page/far.ts', import.meta.url), 'utf8')
  const layers = [...new Set([...stripTypeScriptTypes(readFileSync(new URL('../sf/far/houses-tile.ts', import.meta.url), 'utf8')).matchAll(/'(house[a-z-]*)'/g)].map((m) => m[1]))]
  const paints = [...page.matchAll(/select\(farPaint\([^;]*;/g)].map((m) => m[0])
  check(layers.includes('house') && layers.includes('house-far') && layers.every((l) => farWhole(l) >= 3) && ['far', 'near', 'solid'].every((l) => farWhole(l) === 0)
    && paints.length === 2 && /generated\);/.test(paints[0]) && /b\.whole >= 3u\);/.test(paints[1]) && page.includes('let generated = b.whole >= 3u;'),
    `every layer of generated buildings (${layers.join(', ')}) is painted from afar as its cells are`)
}

const wasmPath = new URL('../page/core.wasm', import.meta.url).pathname

const STYLES = [
  { name: 'none', storey: 0, bay: 0, wide: 0, tall: 0, glass: [0, 0, 0] },
  { name: 'house', storey: 3, bay: 1.4, wide: 0.42, tall: 0.5, glass: [58, 66, 78] },
  { name: 'flats', storey: 3.1, bay: 1.6, wide: 0.5, tall: 0.52, glass: [54, 62, 74] },
  { name: 'offices', storey: 3.9, bay: 1.7, wide: 0.62, tall: 0.5, glass: [46, 56, 70] },
  { name: 'tower', storey: 4, bay: 1.5, wide: 0.7, tall: 0.55, glass: [44, 54, 68] },
]

/** Builds a synthetic FAR1 box of faces in all three bands so a synthetic release exercises band 0, 1, and 2. */
function boxFaces(x, z, w, d, y0, y1, bid, style = 2, rgb = 0xc8c0b4) {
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
  // Band 0: roof and big walls (size >= 4 m at cell=10 = 1 m)
  push(x, z, w, d, y1, y1, 0, 1)
  push(x, z, w, 1, y0, y1, 2, 0)
  push(x, z + d - 1, w, 1, y0, y1, 2, 1)
  push(x, z, 1, d, y0, y1, 1, 0)
  push(x + w - 1, z, 1, d, y0, y1, 1, 1)
  // Band 1: parapet trim (size ~ 1.5 m)
  push(x + 1, z + 1, 2, 1, y1, y1 + 10, 2, 0)
  // Band 2: small rooftop vent (size = 0.8 m < 1 m)
  push(x + 2, z + 2, 1, 1, y1, y1 + 6, 2, 0)
  return faces
}

/** Packs synthetic sections into a 3-band release tile. */
function writeSyntheticTile(dir, key, sectionSpecs, { deltaBand1 = true } = {}) {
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
    const body = packFaces({ version: 1, sections, styles: STYLES, sun: null, grouped: true }, new Uint8Array(flat.buffer), deltaBand1 && band === 1)
    const rel = `far/${band}/${key}.far`
    mkdirSync(dirname(join(dir, rel)), { recursive: true })
    writeFileSync(join(dir, rel), body)
    recs.push({ path: rel, bytes: body.length, sha256: sha(body) })
  }
  return recs
}

/** Verifies every Scope #5 invariant on a `bakeHouseFar` run against `releaseDir`. */
async function verifyBake(label, housesInput, releaseDir, outDir, step = 8) {
  const { releaseDir: baseReleaseDir, far: oldFar, tiles0 } = resolveRelease(releaseDir)
  const { listing, files, report } = await bakeHouseFar({ houses: housesInput, release: releaseDir, out: outDir, step, wasmPath, quiet: true })

  // Load the same houses into core.wasm to query ground-truth near rule bounds & lot polygons.
  const wrl = placeRulesBin(tiles0)
  const hseBytes = typeof housesInput === 'string'
    ? readHouseSection(housesInput, wasmPath, wrl)
    : readHouseSection(housesInput, wasmPath, wrl)
  const count = hseBytes.readUInt32LE(4)
  const core = openCore(wasmPath)
  give(core, Buffer.concat([wrl, hseBytes]), core.world_rules_load, label)

  const houses = []
  for (let i = 0; i < count; i++) {
    const key = hseBytes.readBigUInt64LE(8 + i * HOUSE_BYTES).toString(16).padStart(16, '0')
    const [sort, x, y, z, turn] = [0, 1, 2, 3, 4].map((w) => core.whole_house(i, w))
    const reach = [0, 1, 2, 3, 4, 5].map((w) => core.hero_reach(sort, w))
    houses.push({ index: i, key, sort, faceId: HOUSE_FACE_ID + i, x, y, z, cos: Math.cos(turn), sin: Math.sin(turn), reach })
  }

  // Check 1: Every building has faces in every band where the old building had them.
  let missingBands = 0
  for (const b of report.buildings) {
    for (let band = 0; band < 3; band++) {
      if (b.oldFaces[band] > 0 && b.newFaces[band] === 0) missingBands++
    }
  }
  check(missingBands === 0, `${label}: every building has faces in every band where the old one had them (${count} buildings)`)

  // Check 2, 3, 5: Decode every changed band; verify honest headers, zero old faces left on any lot, and height/outline agreement within 1 far cell.
  const inLot = (h, mx, mz) => {
    const dx = mx - h.x, dz = mz - h.z
    const u = (dx * h.cos + dz * h.sin) * 0.1
    const w = (dz * h.cos - dx * h.sin) * 0.1
    if (u < h.reach[0] - 1 || u > h.reach[3] + 1 || w < h.reach[2] - 1 || w > h.reach[5] + 1) return false
    return core.hero_owns_tree(h.sort, u, w) !== 0
  }
  const bakedBounds = new Map() // houseIndex -> { u0, u1, y0, y1, w0, w1, glass }
  let strayOldFaces = 0, badHeaders = 0
  for (const tk of report.changedTiles) {
    for (let band = 0; band < 3; band++) {
      const rec = listing.tiles[tk]?.[band]
      if (!rec) continue
      const bytes = files.get(rec.path) ?? readFileSync(join(baseReleaseDir, rec.path))
      if (sha(bytes) !== rec.sha256 || bytes.length !== rec.bytes) badHeaders++
      const decoded = readFaces(bytes)
      for (const s of decoded.head.sections) {
        const w = decoded.words.subarray(s.start * 5, (s.start + s.count) * 5)
        if (s.layer !== 'hero' && !s.layer.startsWith('ground')) {
          const expected = measure(w, s, s.start)
          if (!expected || !isDeepStrictEqual(expected, { runs: s.runs, lo: s.lo, hi: s.hi })) badHeaders++
        }
        if (s.layer === 'house' || s.layer === 'house-far') {
          for (let f = 0; f < s.count; f++) {
            const o = f * 5
            const hi = w[o + 4] - HOUSE_FACE_ID
            const h = houses[hi]
            if (!h) continue
            const e = extent(w[o], w[o + 1], w[o + 2])
            let b = bakedBounds.get(hi)
            if (!b) bakedBounds.set(hi, (b = { u0: Infinity, u1: -Infinity, y0: Infinity, y1: -Infinity, w0: Infinity, w1: -Infinity, glass: 0 }))
            if (s.cell === step) {
              const style = w[o + 3] >>> 24
              if (style === 15 || style === 12 || style === 13) b.glass++
              const wy0 = (s.pos[1] + e.y0 - h.y) * 0.1
              const wy1 = (s.pos[1] + e.y1 - h.y) * 0.1
              b.y0 = Math.min(b.y0, wy0); b.y1 = Math.max(b.y1, wy1)
              for (const px of [e.x0, e.x1]) for (const pz of [e.z0, e.z1]) {
                const wx = s.pos[0] + (s.c0[0] * px + s.c2[0] * pz) * s.cell
                const wz = s.pos[2] + (s.c0[2] * px + s.c2[2] * pz) * s.cell
                const dx = wx - h.x, dz = wz - h.z
                const u = (dx * h.cos + dz * h.sin) * 0.1
                const v = (dz * h.cos - dx * h.sin) * 0.1
                b.u0 = Math.min(b.u0, u); b.u1 = Math.max(b.u1, u)
                b.w0 = Math.min(b.w0, v); b.w1 = Math.max(b.w1, v)
              }
            }
          }
        } else if (!s.layer.startsWith('ground') && s.layer !== 'hero') {
          for (let f = 0; f < s.count; f++) {
            const o = f * 5
            const e = extent(w[o], w[o + 1], w[o + 2])
            const mx = s.pos[0] + (s.c0[0] * (e.x0 + e.x1) + s.c2[0] * (e.z0 + e.z1)) * s.cell * 0.5
            const mz = s.pos[2] + (s.c0[2] * (e.x0 + e.x1) + s.c2[2] * (e.z0 + e.z1)) * s.cell * 0.5
            if (houses.some((h) => inLot(h, mx, mz))) strayOldFaces++
          }
        }
      }
    }
  }
  check(badHeaders === 0, `${label}: every modified band has valid digest and honest measure() headers`)
  check(strayOldFaces === 0, `${label}: zero old building faces remain on any selected lot`)

  // Check 3: baked height and outline agree with the building's own cells near the eye.
  const tolM = step / 10 + 0.05
  let worstErrM = 0
  let noGlass = 0
  // What its cells really fill near the eye, in cells of 40 cm. (`hero_reach` is told before a building is built, and is
  // wider: it is what its cells may fill.)
  const filled = (h) => {
    const low = [0, 1, 2].map((a) => Math.floor(h.reach[a] / 0.4)), n = [0, 1, 2].map((a) => Math.min(1023, Math.ceil(h.reach[a + 3] / 0.4) - low[a]))
    const words = core.hero_faces(h.sort, 4, ...low, ...n)
    const two = new Uint32Array(core.memory.buffer, core.hero_faces_at(), words)
    const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity]
    for (let i = 0; i < words; i += 2) {
      const axis = (two[i + 1] >>> 8) & 3, long = two[i + 1] & 255
      const at = [two[i] & 1023, (two[i] >>> 10) & 1023, (two[i] >>> 20) & 1023]
      for (let a = 0; a < 3; a++) { lo[a] = Math.min(lo[a], at[a]); hi[a] = Math.max(hi[a], at[a] + (a === (axis === 0 ? 2 : 0) ? long : 1)) }
    }
    return [...lo, ...hi].map((v, i) => (v + low[i % 3]) * 0.4)
  }
  for (const h of houses) {
    const b = bakedBounds.get(h.index)
    if (!b) { worstErrM = Infinity; continue }
    if (b.glass === 0) noGlass++
    const near = filled(h)
    worstErrM = Math.max(worstErrM, Math.abs(b.y1 - near[4]), ...[[b.u0, 0], [b.w0, 2], [b.u1, 3], [b.w1, 5]].map(([v, i]) => Math.abs(v - near[i])))
  }
  check(worstErrM <= tolM, `${label}: height and outline agree with near rule within 1 far cell (worst=${worstErrM.toFixed(2)} m <= ${tolM.toFixed(2)} m)`)
  check(noGlass === 0, `${label}: every baked building carries window glass faces (${count - noGlass}/${count})`)

  // Check 4: Untouched tiles are byte-identical to the release (same listing records and not rewritten in `out`).
  const changedSet = new Set(report.changedTiles)
  let untouchedMismatch = 0
  for (const [tk, oldRecs] of Object.entries(oldFar.tiles)) {
    if (changedSet.has(tk)) continue
    if (!isDeepStrictEqual(listing.tiles[tk], oldRecs)) untouchedMismatch++
    for (const rec of oldRecs) {
      if (rec && (files.has(rec.path) || (outDir && existsSync(join(outDir, rec.path))))) untouchedMismatch++
    }
  }
  check(untouchedMismatch === 0, `${label}: all ${Object.keys(oldFar.tiles).length - changedSet.size} untouched tiles are byte-identical to the release`)

  return { listing, files, report }
}

const cliHouses = arg('houses')
const cliRelease = arg('release')
if (cliHouses && cliRelease) {
  const outDir = mkdtempSync(join(tmpdir(), 'vw-far-houses-check-'))
  try {
    await verifyBake('selection', cliHouses, cliRelease, outDir, Number(arg('step', '8')))
  } finally {
    rmSync(outDir, { recursive: true, force: true })
  }
} else {
  // Synthetic end-to-end fixture tests (run everywhere without private files).
  const root = mkdtempSync(join(tmpdir(), 'vw-far-houses-test-'))
  try {
    const relDir = join(root, 'release')
    const outDir = join(root, 'out')
    mkdirSync(relDir, { recursive: true })

    // Two selected houses in tile 0_0 (one axis-aligned, one rotated), plus a neighbour (bid=200), ground, and hero.
    // Plus untouched tile 1_0 (bid=300).
    const flatGround = Array(9).fill(40)
    const ground = { front: flatGround, left: flatGround, right: flatGround, back: flatGround }
    const records = [
      {
        id: 'synth-a', replaces: [1000, 1000, 1180, 1200], corner: [1000, 1000], toward: [1180, 1000], depth: 200,
        style: 'ModernFlat', floors: 6, streets: ['front', 'left'], trade: 'lobby', seed: 101, scheme: 0, foot: 10, ground,
      },
      {
        id: 'synth-b', replaces: [2000, 1500, 2240, 1740], corner: [2000, 1540], toward: [2160, 1460], depth: 180,
        style: 'Edwardian', floors: 4, streets: ['front'], trade: 'cafe', seed: 202, scheme: 1, foot: 12, ground,
      },
    ]
    const hseBuf = encodeHouses(records, wasmPath)
    const hsePath = join(root, 'synth.hse')
    writeFileSync(hsePath, hseBuf)

    const tile0 = writeSyntheticTile(relDir, '0_0', [
      {
        layer: 'ground', pos: [0, 0, 0], cell: 20,
        words: new Uint32Array([0 | (0 << 11) | (200 << 22), 10 | (10 << 16), 200 | (0 << 10) | (1 << 12), 0x808080, 0]),
      },
      {
        layer: 'hero', pos: [3500, 10, 3500], cell: 10,
        words: new Uint32Array(boxFaces(0, 0, 10, 10, 0, 200, 900101, 0, 0xd0d0d0)),
      },
      {
        layer: 'far', pos: [0, 0, 0], cell: 10,
        words: new Uint32Array([
          ...boxFaces(100, 100, 18, 20, 10, 210, 101, 3), // replaced by synth-a
          ...boxFaces(202, 150, 18, 20, 12, 160, 102, 2), // replaced by synth-b
          ...boxFaces(300, 100, 16, 16, 10, 180, 200, 2), // untouched neighbour in same tile!
        ]),
      },
    ])
    const tile1 = writeSyntheticTile(relDir, '1_0', [
      {
        layer: 'far', pos: [5000, 0, 0], cell: 10,
        words: new Uint32Array(boxFaces(50, 50, 20, 20, 10, 220, 300, 4)),
      },
    ])
    const farListing = {
      version: 1, size: SIZE, bands: BANDS, lods: [16, 8, 4, 2, 1, 0.5, 0.25],
      ground: ['0_0', '1_0'],
      tiles: { '0_0': tile0, '1_0': tile1 },
      landing: { tiles: { '0_0': { path: 'landing/0_0.far', bytes: 10, sha256: '0'.repeat(64) }, '1_0': { path: 'landing/1_0.far', bytes: 10, sha256: '1'.repeat(64) } } },
    }
    writeFileSync(join(relDir, 'far.json'), JSON.stringify(farListing))

    const { listing, files } = await verifyBake('synthetic', hsePath, relDir, outDir, 8)

    // Verify ground, hero, and neighbour bid=200 survived in tile 0_0, and landing cut dropped 0_0 but kept 1_0.
    const band0 = readFaces(files.get('far/0/0_0.far'))
    const hasGround = band0.head.sections.some((s) => s.layer === 'ground' && s.count === 1)
    const hasHero = band0.head.sections.some((s) => s.layer === 'hero' && s.count > 0)
    const farSec = band0.head.sections.find((s) => s.layer === 'far')
    let neighbourFaces = 0, replacedLeft = 0
    if (farSec) {
      const w = band0.words.subarray(farSec.start * 5, (farSec.start + farSec.count) * 5)
      for (let f = 0; f < farSec.count; f++) {
        const bid = w[f * 5 + 4] & NUMBER
        if (bid === 200) neighbourFaces++
        if (bid === 101 || bid === 102) replacedLeft++
      }
    }
    check(hasGround && hasHero, 'synthetic: ground and hero sections stay untouched in modified tile')
    check(neighbourFaces === 5 && replacedLeft === 0, `synthetic: neighbour preserved (${neighbourFaces} band-0 faces) and replaced buildings purged (${replacedLeft} left)`)
    check(!listing.landing.tiles['0_0'] && Boolean(listing.landing.tiles['1_0']), 'synthetic: touched tile dropped from landing cut while untouched tile stays')

    // ── Whole-city synthetic 3-tile test: surveyed-building purge + 1-worker vs 2-worker byte determinism ──
    const cityRelDir = join(root, 'city-release')
    const cityOut1 = join(root, 'city-out-w1')
    const cityOut2 = join(root, 'city-out-w2')
    mkdirSync(cityRelDir, { recursive: true })

    // Tag surveySkin bit (1 << 29) on Pyramid landmark faces (bid=4243)
    const pyramidFaces = boxFaces(320, 320, 30, 30, 10, 400, 4243, 6, 0xe2ded4)
    for (let i = 0; i < pyramidFaces.length; i += 5) pyramidFaces[i + 2] = (pyramidFaces[i + 2] | (1 << 29)) >>> 0
    // Coit-like special=1 landmark in tile 1_0 (bid=374756) at world [7000..7200, 1500..1700]
    const coitFaces = boxFaces(200, 150, 20, 20, 10, 350, 374756, 0, 0xd4d0c8)
    // Non-building bid=0 faces in tile 0_0: tree bark, leafy tree, and distant pier/freeway (>2m from houses)
    const barkFaces = boxFaces(380, 50, 4, 4, 10, 80, 0, 0, 0x544230)
    const leafyFaces = boxFaces(400, 50, 6, 6, 10, 90, 0, 0, 0x3e622e)
    // A crane's return in the leaves' colour, 169 m over the ground of tile 0_0 -> MUST GO.
    const craneFaces = boxFaces(300, 60, 6, 6, 10, 1700, 0, 0, 0x2e4a24)
    const pierFaces = boxFaces(420, 420, 20, 12, 10, 50, 0, 0, 0xbebab2)

    const cityRecords = [
      // Tile 0_0: one low house (<24m) and one tall building (>=24m, 9 floors)
      {
        id: 'city-low-0', replaces: [1000, 1000, 1180, 1200], corner: [1000, 1000], toward: [1180, 1000], depth: 200,
        style: 'Edwardian', floors: 2, streets: ['front'], trade: 'stoop', seed: 301, scheme: 0, foot: 10, ground,
      },
      {
        id: 'city-tall-0', replaces: [2000, 1500, 2240, 1740], corner: [2000, 1500], toward: [2240, 1500], depth: 240,
        style: 'ModernFlat', floors: 8, streets: ['front', 'left'], trade: 'lobby', seed: 302, scheme: 1, foot: 10, ground,
      },
      // Tile 1_0: rotated low house
      {
        id: 'city-low-1', replaces: [5800, 1000, 6000, 1200], corner: [5800, 1040], toward: [5960, 960], depth: 180,
        style: 'StuccoApartment', floors: 3, streets: ['front'], trade: 'garages', seed: 303, scheme: 2, foot: 10, ground,
      },
      // Tile 2_0: one low house, leaving ordinary surveyed bid=777 unreplaced on another lot in tile 2_0!
      {
        id: 'city-low-2', replaces: [11000, 1000, 11180, 1200], corner: [11000, 1000], toward: [11180, 1000], depth: 200,
        style: 'VictorianFlat', floors: 2, streets: ['front'], trade: 'stoop', seed: 304, scheme: 3, foot: 10, ground,
      },
    ]
    const cityHsePath = join(root, 'city.hse')
    writeFileSync(cityHsePath, encodeHouses(cityRecords, wasmPath))

    const cTile0 = writeSyntheticTile(cityRelDir, '0_0', [
      {
        layer: 'ground', pos: [0, 0, 0], cell: 20,
        words: new Uint32Array([0 | (0 << 11) | (200 << 22), 10 | (10 << 16), 200 | (0 << 10) | (1 << 12), 0x808080, 0]),
      },
      {
        layer: 'far-crown0', pos: [0, 0, 0], cell: 10,
        words: new Uint32Array(boxFaces(380, 50, 8, 8, 80, 130, 0, 0, 0x3e622e)),
      },
      {
        layer: 'hero', pos: [4500, 10, 4500], cell: 10,
        words: new Uint32Array(boxFaces(0, 0, 10, 10, 0, 200, 900101, 0, 0xd0d0d0)),
      },
      {
        layer: 'solid', pos: [1000, 0, 1000], cell: 1,
        words: new Uint32Array(boxFaces(0, 0, 20, 20, 10, 150, 1376, 0, 0xf0f0ec)),
      },
      {
        layer: 'far', pos: [0, 0, 0], cell: 10,
        words: new Uint32Array([
          ...boxFaces(100, 100, 18, 20, 10, 140, 101, 1), // replaced by city-low-0
          ...boxFaces(200, 150, 24, 24, 10, 320, 102, 4), // replaced by city-tall-0
          ...boxFaces(50, 350, 16, 16, 10, 160, 200, 2),  // unreplaced ordinary surveyed building -> MUST GO in whole-city!
          ...pyramidFaces,                                 // surveySkin=1 -> MUST STAY!
          ...barkFaces, ...leafyFaces, ...pierFaces,       // non-buildings -> MUST STAY!
          ...craneFaces,
        ]),
      },
    ], { deltaBand1: false })
    const cTile1 = writeSyntheticTile(cityRelDir, '1_0', [
      {
        layer: 'ground', pos: [5000, 0, 0], cell: 20,
        words: new Uint32Array([0 | (0 << 11) | (200 << 22), 10 | (10 << 16), 200 | (0 << 10) | (1 << 12), 0x808080, 0]),
      },
      {
        layer: 'far', pos: [5000, 0, 0], cell: 10,
        words: new Uint32Array([
          ...boxFaces(80, 100, 20, 20, 10, 160, 301, 2),  // replaced by city-low-1
          ...boxFaces(350, 350, 20, 20, 10, 200, 302, 2), // unreplaced ordinary surveyed building -> MUST GO!
          ...coitFaces,                                    // special=1 Coit landmark -> MUST STAY!
        ]),
      },
    ], { deltaBand1: false })
    const cTile2 = writeSyntheticTile(cityRelDir, '2_0', [
      {
        layer: 'ground', pos: [10000, 0, 0], cell: 20,
        words: new Uint32Array([0 | (0 << 11) | (200 << 22), 10 | (10 << 16), 200 | (0 << 10) | (1 << 12), 0x808080, 0]),
      },
      {
        layer: 'far', pos: [10000, 0, 0], cell: 10,
        words: new Uint32Array([
          ...boxFaces(100, 100, 18, 20, 10, 140, 401, 1), // replaced by city-low-2
          ...boxFaces(300, 300, 20, 20, 10, 180, 777, 2), // unreplaced ordinary surveyed building -> MUST GO!
        ]),
      },
    ], { deltaBand1: false })
    const cityFarListing = {
      version: 1, size: SIZE, bands: BANDS, lods: [16, 8, 4, 2, 1, 0.5, 0.25],
      ground: ['0_0', '1_0', '2_0'],
      tiles: { '0_0': cTile0, '1_0': cTile1, '2_0': cTile2 },
    }
    writeFileSync(join(cityRelDir, 'far.json'), JSON.stringify(cityFarListing))

    const extraSpecials = [{ special: 1, box: [7000, 1500, 7200, 1700], tile: '1_0' }]
    const run1 = await bakeHouseFar({
      houses: cityHsePath, release: cityRelDir, out: cityOut1, step: 8, wasmPath, quiet: true,
      wholeCity: true, workers: 1, extraSpecials,
    })
    const run2 = await bakeHouseFar({
      houses: cityHsePath, release: cityRelDir, out: cityOut2, step: 8, wasmPath, quiet: true,
      wholeCity: true, workers: 2, extraSpecials,
    })

    // Check A: Zero ordinary surveyed building faces left across all 3 tiles; landmarks & non-buildings preserved!
    // Also count baseline tree faces per tile/band before baking, and tall-building near glass share for night checks.
    const isTreeFace = (layer, rgb, style) => layer.includes('crown') || rgb === 0x544230 || (style === 0 && rgb === 0x3e622e)
    const oldTreesByTileBand = new Map()
    for (const tk of ['0_0', '1_0', '2_0']) {
      for (let band = 0; band < 3; band++) {
        const rec = cityFarListing.tiles[tk]?.[band]
        if (!rec) continue
        const dec = readFaces(readFileSync(join(cityRelDir, rec.path)))
        let tc = 0
        for (const s of dec.head.sections) {
          const w = dec.words.subarray(s.start * 5, (s.start + s.count) * 5)
          for (let f = 0; f < s.count; f++) {
            const w3 = w[f * 5 + 3]
            if (isTreeFace(s.layer, w3 & 0xffffff, w3 >>> 24)) tc++
          }
        }
        oldTreesByTileBand.set(`${tk}/${band}`, tc)
      }
    }
    const cityCore = openCore(wasmPath)
    give(cityCore, Buffer.concat([placeRulesBin(undefined), readFileSync(cityHsePath)]), cityCore.world_rules_load, 'city-near')
    const tallSort = cityCore.whole_house(1, 0)
    const tallReach = [0, 1, 2, 3, 4, 5].map((w) => cityCore.hero_reach(tallSort, w))
    const tallLow = [0, 1, 2].map((a) => Math.floor(tallReach[a] / 0.2))
    const tallN = [0, 1, 2].map((a) => Math.min(1023, Math.ceil(tallReach[a + 3] / 0.2) - tallLow[a]))
    const tallWords = cityCore.hero_faces(tallSort, 2, ...tallLow, ...tallN)
    const tallTwo = new Uint32Array(cityCore.memory.buffer, cityCore.hero_faces_at(), tallWords)
    let nearTallWall = 0, nearTallLitGlass = 0
    for (let i = 0; i < tallWords; i += 2) {
      const b = tallTwo[i + 1], len = b & 255, axis = (b >>> 8) & 3, kind = b >>> 16
      if (axis === 1) continue
      nearTallWall += len
      if ((kind & 15) === 11 && (kind & 128) === 0) nearTallLitGlass += len
    }
    const nearTallGlassShare = nearTallWall > 0 ? nearTallLitGlass / nearTallWall : 0

    const keptBids = new Set()
    let straySurveyedFaces = 0, keptSolid = 0, keptGround = 0, keptHero = 0, keptCrown = 0
    let keptBark = 0, keptLeafy = 0, keptPier = 0, badCityHeaders = 0
    let lowHouseWallWindows = 0, lowHouseRoofs = 0, lowHouseBand2 = 0, lowHouseFullNightLayer = 0
    let forcedDeltaCount = 0, lostTreeBands = 0, craneLeft = 0
    let tallB0WallArea = 0, tallB0LitArea = 0, tallB0OccludingDark = 0, tallB0FullNight = 0
    let tallB1WallArea = 0, tallB1LitArea = 0
    const tallFaceId = HOUSE_FACE_ID + 1
    for (const tk of ['0_0', '1_0', '2_0']) {
      for (let band = 0; band < 3; band++) {
        const rec = run1.listing.tiles[tk]?.[band]
        if (!rec) continue
        const p1 = join(cityOut1, rec.path)
        const bytes = readFileSync(existsSync(p1) ? p1 : join(cityRelDir, rec.path))
        if (sha(bytes) !== rec.sha256 || bytes.length !== rec.bytes) badCityHeaders++
        const dec = readFaces(bytes)
        if (dec.head.delta) forcedDeltaCount++
        let bandTrees = 0
        for (const s of dec.head.sections) {
          const w = dec.words.subarray(s.start * 5, (s.start + s.count) * 5)
          if (s.layer !== 'hero' && !s.layer.startsWith('ground') && !s.layer.includes('crown')) {
            const expected = measure(w, s, s.start)
            if (!expected || !isDeepStrictEqual(expected, { runs: s.runs, lo: s.lo, hi: s.hi })) badCityHeaders++
          }
          if (s.layer === 'ground') { keptGround += s.count; continue }
          if (s.layer === 'hero') { keptHero += s.count; continue }
          if (s.layer === 'far-crown0') { keptCrown += s.count; bandTrees += s.count; continue }
          if (s.layer === 'solid') { keptSolid += s.count; continue }
          if (s.layer === 'house' || s.layer === 'house-far') {
            if (s.cell === LOW_CELL) {
              if (band === 2) lowHouseBand2 += s.count
              for (let f = 0; f < s.count; f++) {
                const axis = (w[f * 5 + 2] >>> 10) & 3
                const style = w[f * 5 + 3] >>> 24
                if (axis === 0 && style === 0) lowHouseRoofs++
                if (axis !== 0 && style >= 1 && style <= 3) {
                  lowHouseWallWindows++
                  if (s.layer === 'house-far') lowHouseFullNightLayer++
                }
              }
            } else {
              for (let f = 0; f < s.count; f++) {
                const o = f * 5
                if (w[o + 4] !== tallFaceId) continue
                const w0 = w[o], w1 = w[o + 1], w2 = w[o + 2], w3 = w[o + 3]
                const axis = (w2 >>> 10) & 3
                if (axis === 0) continue
                const lu = w0 >>> 22, lw = w2 & 0x3ff, y0 = w1 & 0xffff, y1 = w1 >>> 16
                const area = (axis === 1 ? lw : lu) * s.cell * 0.1 * (y1 - y0) * 0.1
                const st = w3 >>> 24
                const isLit = (st > 0 && st < 12) || st === 15 || (s.layer === 'house' && st === 12)
                if (band === 0) {
                  tallB0WallArea += area
                  if (isLit) tallB0LitArea += area
                  if (s.cell === 8 && st === 0) tallB0OccludingDark += area
                  if (isLit && s.layer === 'house-far') tallB0FullNight += area
                } else if (band === 1) {
                  tallB1WallArea += area
                  if (isLit) tallB1LitArea += area
                }
              }
            }
            continue
          }
          for (let f = 0; f < s.count; f++) {
            const o = f * 5
            const bid = w[o + 4] & NUMBER
            const rgb = w[o + 3] & 0xffffff
            const style = w[o + 3] >>> 24
            if (isTreeFace(s.layer, rgb, style)) bandTrees++
            if (bid > 0) {
              keptBids.add(bid)
              if (bid !== 4243 && bid !== 374756) straySurveyedFaces++
            } else if (rgb === 0x544230) keptBark++
            else if (rgb === 0x3e622e) keptLeafy++
            else if (rgb === 0x2e4a24) craneLeft++
            else if (rgb === 0xbebab2) keptPier++
          }
        }
        if (bandTrees < (oldTreesByTileBand.get(`${tk}/${band}`) ?? 0)) lostTreeBands++
      }
    }
    const tallB0LitShare = tallB0WallArea > 0 ? tallB0LitArea / tallB0WallArea : 0
    const tallB1LitShare = tallB1WallArea > 0 ? tallB1LitArea / tallB1WallArea : 0
    check(badCityHeaders === 0, 'whole-city 3-tile: every modified band has valid digest and honest measure() headers')
    check(straySurveyedFaces === 0 && keptSolid === 0, `whole-city 3-tile: zero ordinary surveyed building or solid faces remain (stray=${straySurveyedFaces}, solid=${keptSolid})`)
    check(keptBids.has(4243) && keptBids.has(374756) && keptBids.size === 2, `whole-city 3-tile: only surveySkin (4243) and special (374756) landmarks kept (keptBids=${JSON.stringify([...keptBids])})`)
    check(keptGround > 0 && keptHero > 0 && keptCrown > 0 && keptBark > 0 && keptLeafy > 0 && keptPier > 0, 'whole-city 3-tile: ground, hero, crown, bark, leafy, and pier faces preserved')
    check(craneLeft === 0, `whole-city 3-tile: leaves 169 m over the ground are no tree (left=${craneLeft})`)
    check(lostTreeBands === 0 && forcedDeltaCount === 0, `whole-city 3-tile: tree face counts preserved per tile band (lost=${lostTreeBands}) and non-delta release layout preserved (forcedDelta=${forcedDeltaCount})`)
    check(lowHouseRoofs > 0 && lowHouseWallWindows > 0 && lowHouseFullNightLayer === lowHouseWallWindows && lowHouseBand2 === 0, `whole-city 3-tile: low houses have coloured roofs (${lowHouseRoofs}), full-night procedural windows (${lowHouseFullNightLayer}/${lowHouseWallWindows}), and zero band-2 flicker faces (${lowHouseBand2})`)
    check(
      nearTallGlassShare > 0.02 && tallB0WallArea > 0 && tallB0OccludingDark === 0 && tallB0LitShare >= 0.9 && tallB0FullNight >= tallB0LitArea * 0.9 && tallB1WallArea > 0 && tallB1LitShare >= nearTallGlassShare * 0.75,
      `whole-city 3-tile: tall building night windows lit in band 0 (${(tallB0LitShare * 100).toFixed(1)}%, occludingDark=${tallB0OccludingDark.toFixed(0)} m2) and band 1 (${(tallB1LitShare * 100).toFixed(1)}% vs near ${(nearTallGlassShare * 100).toFixed(1)}%)`,
    )

    // Check B: 1-worker vs 2-worker byte-for-byte determinism across far.json and all .far files!
    const far1 = readFileSync(join(cityOut1, 'far.json'))
    const far2 = readFileSync(join(cityOut2, 'far.json'))
    let byteDiffs = far1.equals(far2) ? 0 : 1
    for (const tk of ['0_0', '1_0', '2_0']) {
      for (let band = 0; band < 3; band++) {
        const r1 = run1.listing.tiles[tk]?.[band], r2 = run2.listing.tiles[tk]?.[band]
        if (Boolean(r1) !== Boolean(r2)) { byteDiffs++; continue }
        if (!r1) continue
        const p1 = join(cityOut1, r1.path), p2 = join(cityOut2, r2.path)
        const b1 = readFileSync(existsSync(p1) ? p1 : join(cityRelDir, r1.path))
        const b2 = readFileSync(existsSync(p2) ? p2 : join(cityRelDir, r2.path))
        if (!b1.equals(b2)) byteDiffs++
      }
    }
    check(
      run1.report.mode === 'whole-city' && run1.report.workers === 1 && run2.report.workers === 2 && byteDiffs === 0,
      `whole-city 3-tile: 1-worker and 2-worker runs produce byte-identical far.json and .far files (mode=${run1.report.mode}, w=${run1.report.workers}/${run2.report.workers}, diffs=${byteDiffs})`,
    )

    // Check C: Whole-city bid=0 guard catches tall unreplaced non-tree masses off water/bridges/landmarks,
    // and passes (0 left) once replaced (including strips outside the lot in both `far` and `near` layers).
    const guardRelDir = join(root, 'guard-release')
    const guardOutBefore = join(root, 'guard-out-before')
    const guardOutAfter = join(root, 'guard-out-after')
    mkdirSync(guardRelDir, { recursive: true })
    const gTile = writeSyntheticTile(guardRelDir, '0_0', [
      {
        layer: 'ground', pos: [0, 0, 0], cell: 20,
        words: new Uint32Array([0 | (0 << 11) | (200 << 22), 10 | (10 << 16), 200 | (0 << 10) | (1 << 12), 0x808080, 0]),
      },
      {
        layer: 'far', pos: [0, 0, 0], cell: 10,
        words: new Uint32Array([
          ...boxFaces(100, 100, 20, 20, 10, 320, 0, 0, 0xc8c0b4), // tall bid=0 mass at [1000..1200, 1000..1200]
          ...boxFaces(123, 105, 4, 10, 10, 310, 0, 0, 0xc8c0b4),  // outer strip 3..7 m past the new lot (far)
          ...boxFaces(300, 300, 15, 15, 10, 250, 0, 0, 0xc8c0b4), // over water -> ignored by guard
          ...boxFaces(360, 100, 15, 15, 10, 250, 0, 0, 0xc8c0b4), // on bridge -> ignored by guard
          ...boxFaces(420, 420, 20, 12, 10, 50, 0, 0, 0xbebab2),  // low (<12 m) pier -> ignored by guard
          ...boxFaces(380, 50, 6, 6, 10, 200, 0, 0, 0x3e622e),    // tree -> ignored by guard
        ]),
      },
      {
        layer: 'near', pos: [0, 0, 0], cell: 10,
        words: new Uint32Array([
          ...boxFaces(95, 105, 4, 10, 10, 300, 0, 0, 0xc8c0b4),   // outer strip in `near` layer!
        ]),
      },
    ], { deltaBand1: false })
    writeFileSync(join(guardRelDir, 'far.json'), JSON.stringify({
      version: 1, size: SIZE, bands: BANDS, lods: [16, 8, 4, 2, 1, 0.5, 0.25],
      ground: ['0_0'], tiles: { '0_0': gTile },
    }))
    // Minimal BRDG file with one horizontal span covering [3550..3800, 950..1200]
    const brdg = Buffer.alloc(20 + 8 + 16 + 10)
    brdg.write('BRDG', 0); brdg.writeInt32LE(1, 4); brdg.writeInt32LE(1, 8); brdg.writeInt32LE(2, 12); brdg.writeInt32LE(0, 16)
    brdg.writeUInt16LE(2, 24) // m=2 verts
    brdg.writeInt32LE(3550, 28); brdg.writeInt32LE(1075, 32); brdg.writeInt32LE(800, 36); brdg[40] = 90; brdg[41] = 90
    brdg.writeInt16LE(250, 44); brdg.writeInt16LE(0, 46); brdg.writeInt16LE(0, 48); brdg[50] = 90; brdg[51] = 90
    const brdgPath = join(root, 'bridges.bin')
    writeFileSync(brdgPath, brdg)
    const guardSurf = (mx, mz) => ({ groundY: 10, water: mx >= 2950 && mx <= 3200 && mz >= 2950 && mz <= 3200, canopy: false })

    // Before: house stands far away at [400..580, 400..580], so the tall bid=0 mass at [1000..1200] is LEFT OVER!
    const farHouseBefore = join(root, 'guard-before.hse')
    writeFileSync(farHouseBefore, encodeHouses([{
      id: 'elsewhere', replaces: [400, 400, 580, 580], corner: [400, 400], toward: [580, 400], depth: 180,
      style: 'ModernFlat', floors: 2, streets: ['front'], trade: 'stoop', seed: 1, scheme: 0, foot: 10, ground,
    }], wasmPath))
    const gBefore = await bakeHouseFar({ houses: farHouseBefore, release: guardRelDir, out: guardOutBefore, step: 8, wasmPath, quiet: true, wholeCity: true, workers: 1 })
    const auditBefore = auditWholeCityBid0({
      releaseDir: guardRelDir, listing: gBefore.listing, outDir: guardOutBefore, bridgesPath: brdgPath, surfaceAt: guardSurf,
    })
    check(
      auditBefore.count === 21 && auditBefore.clusters.length > 0 && auditBefore.clusters.every((c) => Math.abs(c.xM - 110) <= 30 && Math.abs(c.zM - 110) <= 30),
      `bid0 guard catches unreplaced tall mass (${auditBefore.count} faces at ${JSON.stringify(auditBefore.clusters)}) while ignoring water, bridge, pier, and trees`,
    )

    // After: tall house stands at [1000..1200, 1000..1200], purging the mass + outer strips in both `far` and `near`!
    const farHouseAfter = join(root, 'guard-after.hse')
    writeFileSync(farHouseAfter, encodeHouses([{
      id: 'replaced-mass', replaces: [1000, 1000, 1200, 1200], corner: [1000, 1000], toward: [1200, 1000], depth: 200,
      style: 'ModernFlat', floors: 9, streets: ['front'], trade: 'lobby', seed: 2, scheme: 0, foot: 10, ground,
    }], wasmPath))
    const gAfter = await bakeHouseFar({ houses: farHouseAfter, release: guardRelDir, out: guardOutAfter, step: 8, wasmPath, quiet: true, wholeCity: true, workers: 1 })
    const auditAfter = auditWholeCityBid0({
      releaseDir: guardRelDir, listing: gAfter.listing, outDir: guardOutAfter, bridgesPath: brdgPath, surfaceAt: guardSurf,
    })
    check(auditAfter.count === 0, `bid0 guard passes after replacing tall mass and its far/near outer strips (leftover=${auditAfter.count})`)

    // Check D: Core draws a generated house on a lot with NO surveyed building, paves its lot, suppresses surveyed trees, and opens a walkable door.
    const emptyCore = openCore(wasmPath)
    const gw = 26, tw = 52
    const bHdr = new Int32Array([0x31594142, 0, 0, 2500, 100, gw, -50, -50, 50, tw, -50, -50, 0, 0, 2, 0])
    const bG = new Int16Array(gw * gw).fill(100)
    const bTop = new Int16Array(tw * tw).fill(-32768)
    const bCl = new Uint8Array(tw * tw).fill(2) // GRASS_HERE
    const bTint = new Uint8Array(tw * tw).fill(0)
    for (let j = 0; j < tw; j++) for (let i = 0; i < tw; i++) {
      const wx = -50 + i * 50, wz = -50 + j * 50
      if (wx >= 850 && wx <= 1350 && wz >= 850 && wz <= 1350) { bCl[j * tw + i] = 2 | 8; bTop[j * tw + i] = 220 }
    }
    const bTrunks = new Int32Array([1000, 1000, 220, (40 << 8) | 4, 1100, 1100, 240, (1 << 18) | (35 << 8) | 3])
    const emptyTile = Buffer.concat([
      Buffer.from(bHdr.buffer), Buffer.from(bG.buffer), Buffer.from(bTop.buffer),
      Buffer.from(bCl), Buffer.from(bTint), Buffer.from(bTrunks.buffer),
    ])
    const zeroG = { front: Array(9).fill(0), left: Array(9).fill(0), right: Array(9).fill(0), back: Array(9).fill(0) }
    const towerHse = encodeHouses([{
      id: 'empty-lot-tower', replaces: [900, 900, 1300, 1300], corner: [900, 900], toward: [1300, 900], depth: 400,
      style: 'ModernFlat', floors: 10, streets: ['front'], trade: 'lobby', seed: 42, scheme: 0, foot: 100, ground: zeroG,
    }], wasmPath)
    towerHse[8 + 28] = 9 // Curtain
    const fPts = [[0, 0, 0, 0x8000], [1600, 0, 0, 0], [1600, 1600, 0, 0], [0, 1600, 0, 0]]
    const fBuf = Buffer.alloc(8 + 18 + 2 + fPts.length * 8 + 4)
    let fo = 0
    fBuf.write('HSV1', fo); fo += 4; fBuf.writeUInt32LE(1, fo); fo += 4; fBuf.writeUInt32LE(0, fo); fo += 4
    fBuf.writeUInt16LE(10, fo); fo += 2; fo += 6; fo += 4; fBuf[fo++] = 1; fBuf[fo++] = 1; fBuf[fo++] = 1; fBuf[fo++] = 4
    for (const [a, b, gr, fl] of fPts) {
      fBuf.writeInt16LE(a, fo); fo += 2; fBuf.writeInt16LE(b, fo); fo += 2
      fBuf.writeInt16LE(gr, fo); fo += 2; fBuf.writeUInt16LE(fl, fo); fo += 2
    }
    fBuf[fo++] = 0; fBuf[fo++] = 0; fBuf.writeInt16LE(400, fo)
    give(emptyCore, Buffer.concat([placeRulesBin(), towerHse, fBuf]), emptyCore.world_rules_load, 'empty-lot-rules')
    emptyCore.bay_begin(1, 0, 0)
    give(emptyCore, emptyTile, emptyCore.bay_load, 'empty-lot-tile')
    const apronMat = emptyCore.world_kind(1100, 100, 895) & 15
    const lobbyFloorMat = emptyCore.world_kind(1100, 99, 920) & 15
    const treesLeft = emptyCore.bay_trees(0, 0, 2500, 2500)
    let treeVoxels = 0
    for (let y = 102; y <= 240; y += 2) {
      for (const [tx, tz] of [[1000, 1000], [1100, 1100]]) {
        const m = emptyCore.world_kind(tx, y, tz) & 15
        if (m === 10 || m === 12 || m === 13) treeVoxels++
      }
    }
    let walkCols = 0
    for (let x = 900; x <= 1300; x += 4) {
      let open = true
      for (let z = 895; z <= 930 && open; z += 2) {
        for (let y = 103; y <= 118; y += 5) if (emptyCore.world_kind(x, y, z) !== 0) { open = false; break }
      }
      if (open) walkCols++
    }
    check(
      apronMat === 7 && lobbyFloorMat === 7 && treesLeft === 0 && treeVoxels === 0 && walkCols > 0,
      `empty-lot house in core: paved apron (${apronMat}) & lobby (${lobbyFloorMat}), zero trees (${treesLeft} instanced, ${treeVoxels} voxels), walkable door (${walkCols} open cols)`,
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

console.log(failures.length ? `far-houses: ${failures.length} FAILED` : 'far-houses: ok')
process.exit(failures.length ? 1 : 0)
