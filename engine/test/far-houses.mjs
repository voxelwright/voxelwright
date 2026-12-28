#!/usr/bin/env node
// Automated checks for generated buildings in the far model (#2580, sf/far/houses.mjs).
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
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { BANDS, SIZE, extent, measure, packFaces, readFaces, sizeOf, wayOf } from '../sf/far/codec.mjs'
import { NUMBER } from '../sf/far/delta.mjs'
import { HOUSE_FACE_ID, HOUSES_SORT, bakeHouseFar, resolveRelease } from '../sf/far/houses.mjs'
import { HOUSE_BYTES, encodeHouses, give, openCore, readHouseSection } from '../sf/houses.mjs'
import { placeRulesBin } from '../sf/place-rules.mjs'

const failures = []
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex')
const arg = (name, fallback = null) => {
  const i = process.argv.indexOf(`--${name}`)
  return i >= 0 && process.argv[i + 1] && !process.argv[i + 1].startsWith('--') ? process.argv[i + 1] : fallback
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
function writeSyntheticTile(dir, key, sectionSpecs) {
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
    const body = packFaces({ version: 1, sections, styles: STYLES, sun: null, grouped: true }, new Uint8Array(flat.buffer), band === 1)
    const rel = `far/${band}/${key}.far`
    mkdirSync(dirname(join(dir, rel)), { recursive: true })
    writeFileSync(join(dir, rel), body)
    recs.push({ path: rel, bytes: body.length, sha256: sha(body) })
  }
  return recs
}

/** Verifies every Scope #5 invariant on a `bakeHouseFar` run against `releaseDir`. */
function verifyBake(label, housesInput, releaseDir, outDir, step = 8) {
  const { releaseDir: baseReleaseDir, far: oldFar, tiles0 } = resolveRelease(releaseDir)
  const { listing, files, report } = bakeHouseFar({ houses: housesInput, release: releaseDir, out: outDir, step, wasmPath, quiet: true })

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
        if (s.layer === 'house') {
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
    verifyBake('selection', cliHouses, cliRelease, outDir, Number(arg('step', '8')))
  } finally {
    rmSync(outDir, { recursive: true, force: true })
  }
} else {
  // Synthetic end-to-end fixture test (runs everywhere without private files).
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

    const { listing, files } = verifyBake('synthetic', hsePath, relDir, outDir, 8)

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
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

console.log(failures.length ? `far-houses: ${failures.length} FAILED` : 'far-houses: ok')
process.exit(failures.length ? 1 : 0)
