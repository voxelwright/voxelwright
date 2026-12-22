// Static & runtime verification gate for #1505 (Wave 3C-1):
//   1. `engine/core/src/**` contains zero hardcoded SF landmarks, coordinates, or `sf_*.rs` files.
//   2. `engine/page/core.wasm` exposes the place-agnostic `VoxelWorldSource`, local `(0,0,0)` Place origin,
//      and streamed `LND1`/`TUN1`/`WRL1` FFI surface (and no `hero_gg` or `world_brickmap_*`).
//   3. `places/sf/place.json` validates against `PlaceManifest` schema v1 anchored at local `[0, 0, 0]`.
//   4. Live Wasm round-trip tests for `LND1`, `TUN1`, `WRL1`, and `world_set_origin`.
//
//   node engine/test/core-decoupling.mjs
import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parsePlaceManifest } from '../runtime/place-manifest.ts'
import { loadLandmarksInto } from '../sf/landmarks.mjs'
import { loadTunnelsInto } from '../sf/tunnels.mjs'
import { loadPlaceRulesInto } from '../sf/place-rules.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const ENGINE = dirname(HERE)
const REPO = dirname(ENGINE)
const CORE_SRC = join(ENGINE, 'core', 'src')

let passed = 0
const check = (name, fn) => {
  fn()
  passed++
  console.log(`  ok  ${name}`)
}

// ── 1. Static source scan: zero SF landmarks, coordinates, or sf_* modules in engine/core/src ──
function walkRs(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      if (entry.name === 'tests') continue
      walkRs(full, out)
    } else if (entry.name.endsWith('.rs')) {
      out.push(full)
    }
  }
  return out
}

/** Strips trailing `#[cfg(test)]` modules so unit-test fixtures don't trigger false positives. */
function stripCfgTest(src) {
  const idx = src.search(/#\[cfg\(test\)\]\s*(pub\s+)?mod\s+/)
  return idx >= 0 ? src.slice(0, idx) : src
}

check('no heroes.rs or sf_*.rs files in engine/core/src', () => {
  assert.equal(existsSync(join(CORE_SRC, 'heroes.rs')), false, 'engine/core/src/heroes.rs must be removed')
  const allRs = walkRs(CORE_SRC).map((p) => relative(CORE_SRC, p))
  const sfNamed = allRs.filter((rel) => /(^|\/)sf_[^/]+\.rs$/.test(rel))
  assert.deepEqual(sfNamed, [], `SF-named Rust source files still in engine/core/src: ${sfNamed.join(', ')}`)
})

check('zero hardcoded SF coordinates or landmark builders in non-test engine/core/src', () => {
  const forbidden = [
    { label: 'Broadway Tunnel X coord', re: /\b518_?304\b/ },
    { label: 'Broadway Tunnel Z coord', re: /\b665_?182\b/ },
    { label: 'Vallejo/Prescott X coord', re: /\b525_?578\b/ },
    { label: 'Vallejo/Prescott Z coord', re: /\b662_?858\b/ },
    { label: 'SF landmark lat/lon', re: /\b37\.789\d*|-122\.396\d*|-122\.478\d*/ },
    {
      label: 'SF landmark builder function',
      re: /\bfn\s+(salesforce|golden_gate|transamerica|bay_bridge|ferry_building|sutro_tower|painted_ladies|de_young|conservatory|broadway_tunnel_at|broadway_floor_y)\s*\(/,
    },
  ]
  const hits = []
  for (const file of walkRs(CORE_SRC)) {
    const prod = stripCfgTest(readFileSync(file, 'utf8'))
    const rel = relative(REPO, file)
    for (const rule of forbidden) {
      if (rule.re.test(prod)) hits.push(`${rel}: ${rule.label}`)
    }
  }
  assert.deepEqual(hits, [], `Hardcoded SF rules/coords found in engine/core/src:\n  ${hits.join('\n  ')}`)
})

// ── 2. games/voxels-world/places/sf/place.json PlaceManifest v1 validation ──
check('games/voxels-world/places/sf/place.json validates against PlaceManifest v1 at local [0, 0, 0]', () => {
  const manifestPath = join(REPO, 'games', 'voxels-world', 'places', 'sf', 'place.json')
  assert.equal(existsSync(manifestPath), true, 'games/voxels-world/places/sf/place.json must exist')
  const parsed = parsePlaceManifest(JSON.parse(readFileSync(manifestPath, 'utf8')))
  assert.equal(parsed.id, 'sf')
  assert.deepEqual([...parsed.origin.local], [0, 0, 0])
  assert.equal(parsed.origin.cellSizeM, 0.1)
  assert.ok(parsed.packs.landmarks?.uri, 'packs.landmarks must be declared')
  assert.ok(parsed.packs.extra?.tunnels?.uri, 'packs.extra.tunnels must be declared')
  assert.ok(parsed.packs.extra?.rules?.uri, 'packs.extra.rules must be declared')
})

// ── 3. Wasm binary export surface & size report ──
const fullWasmPath = join(ENGINE, 'page', 'core.wasm')
const fullBytes = readFileSync(fullWasmPath)
const compiledCore = await WebAssembly.compile(fullBytes)
const newCore = () => new WebAssembly.Instance(compiledCore, {}).exports
const core = newCore()

check('core.wasm exports VoxelWorldSource / streamed packs and removes hero_gg and the brickmap-v1 store', () => {
  assert.equal(typeof core.hero_gg, 'undefined', 'SF-specific hero_gg export must be removed from core.wasm')
  const store = Object.keys(core).filter((fn) => fn.startsWith('world_brickmap_'))
  assert.deepEqual(store, [], 'the retired brickmap-v1 (BRK1/BMD1) store must not be exported')
  for (const fn of [
    'world_set_origin',
    'world_origin_axis',
    'world_source_kind',
    'world_source_caps',
    'world_landmark_load',
    'world_landmark_drop',
    'world_landmark_count',
    'world_tunnel_load',
    'world_tunnel_count',
    'world_rules_load',
  ]) {
    assert.equal(typeof core[fn], 'function', `missing export ${fn}`)
  }
  assert.equal(core.world_source_caps(), 0x40, 'ProceduralTown advertises PLACE_LOCAL_ORIGIN capability')
  const browserWasmPath = join(ENGINE, 'core', 'target', 'browser', 'wasm32-unknown-unknown', 'release', 'village_core.wasm')
  const browserNote = existsSync(browserWasmPath)
    ? `, browser-slim=${(statSync(browserWasmPath).size / 1024).toFixed(1)} KiB`
    : ''
  console.log(`       core.wasm=${(fullBytes.length / 1024).toFixed(1)} KiB${browserNote}`)
})

// ── 4. Live Wasm round-trip: streamed LND1, TUN1, WRL1, and local (0,0,0) origin ──
check('streamed SF landmarks (LNDB) load and serve reach, night, and owns', () => {
  assert.equal(core.world_landmark_count(), 0)
  assert.ok(Number.isNaN(core.hero_reach(1, 0)), 'before loading LNDB, hero_reach must return NaN')
  const loaded = loadLandmarksInto(core)
  const heroes = JSON.parse(readFileSync(join(ENGINE, 'sf/heroes.json')))
  assert.equal(loaded, heroes.length, 'expected every registered SF landmark in landmarks.bin.br')
  assert.equal(core.world_landmark_count(), heroes.length)
  for (const h of heroes) assert.ok(Number.isFinite(core.hero_reach(h.sort, 4)), h.name)
  assert.ok(core.hero_reach(1, 4) > 300, 'Salesforce Tower reach height > 300 m')
  assert.ok(core.hero_night(1, 7) > 0, 'Salesforce Tower night glow strength > 0')
  assert.equal(core.hero_owns(2, -1149, -3), 1, 'Golden Gate south anchorage owned')
  assert.equal(core.world_landmark_drop(1), 1)
  assert.equal(core.world_landmark_count(), heroes.length - 1)
  // Reload for subsequent checks
  assert.equal(loadLandmarksInto(core), heroes.length)
})

check('streamed SF tunnels (TUN1) enable bay_tunnel_y only when loaded', () => {
  core.bay_begin()
  assert.equal(core.world_source_caps(), 0x79, 'StreamedPacks advertises every capability but the retired brickmap-v1 bits 1 and 2')
  // Midpoint of SF Broadway Tunnel north bore in SF Bay frame
  const d = 2700.0, off = 47.5
  const mx = 518304 + Math.floor(0.0 + d * -0.9859887 - off * 0.1668122)
  const mz = 665182 + Math.floor(0.6 + d * 0.1668122 - off * 0.9859887)
  assert.ok(core.bay_tunnel_y(mx, mz) < -1_000_000, 'no tunnel geometry before TUN1 pack is loaded')
  assert.equal(loadTunnelsInto(core), 1)
  assert.equal(core.world_tunnel_count(), 1)
  const ty = core.bay_tunnel_y(mx, mz)
  assert.ok(ty > 450 && ty < 470, `expected Broadway Tunnel roadbed ~457 cells, got ${ty}`)
})

check('streamed SF rules (WRL1) load cleanly and reject malformed bytes', () => {
  const ov = loadPlaceRulesInto(core)
  assert.ok(ov >= 1, `expected >= 1 SF wall override in WRL1, got ${ov}`)
  const bad = new Uint8Array([1, 2, 3, 4])
  const ptr = core.bay_room(bad.length)
  new Uint8Array(core.memory.buffer, ptr, bad.length).set(bad)
  assert.equal(core.world_rules_load(), -1, 'malformed WRL1 bytes must return -1 without trapping')
})

check('Place-local (0, 0, 0) origin frame translates sector generation identically', () => {
  const c = newCore()
  // Build a minimal BAY1 pack covering pack cells x=[128..448], z=[256..576]
  const gw = 33, tw = 64
  const header = new Int32Array([0x31594142, 128, 256, 320, 10, gw, 128, 256, 5, tw, 0, 0, 0, 0, 0, 0])
  const ground = new Int16Array(gw * gw)
  for (let j = 0; j < gw; j++) for (let i = 0; i < gw; i++) ground[j * gw + i] = 20 + Math.floor(i / 4) + Math.floor(j / 6)
  const top = new Int16Array(tw * tw).fill(-32768)
  const cls = new Uint8Array(tw * tw).fill(1) // ROAD
  const tint = new Uint8Array(tw * tw).fill(6)
  const packLen = header.byteLength + ground.byteLength + top.byteLength + cls.byteLength + tint.byteLength
  const pack = new Uint8Array(packLen)
  let off = 0
  for (const part of [header, ground, top, cls, tint]) {
    pack.set(new Uint8Array(part.buffer, part.byteOffset, part.byteLength), off)
    off += part.byteLength
  }
  const ptr = c.bay_room(pack.length)
  new Uint8Array(c.memory.buffer, ptr, pack.length).set(pack)
  assert.equal(c.bay_load(), 1)

  c.world_set_origin(0, 0, 0)
  const wPack = c.make_sector(2, 0, 4, 0)
  const treePack = Array.from(new Uint32Array(c.memory.buffer, c.tree_words(), wPack))

  c.world_set_origin(128, 0, 256)
  assert.equal(c.world_origin_axis(0), 128)
  assert.equal(c.world_origin_axis(1), 0)
  assert.equal(c.world_origin_axis(2), 256)
  const wLocal = c.make_sector(0, 0, 0, 0)
  const treeLocal = Array.from(new Uint32Array(c.memory.buffer, c.tree_words(), wLocal))

  assert.equal(wLocal, wPack, 'local (0,0,0) sector word count must equal shifted pack sector')
  assert.deepEqual(treeLocal, treePack, 'local (0,0,0) sector SVO tree must match pack sector bit-for-bit')
  c.world_set_origin(0, 0, 0)
})

console.log(`core-decoupling OK: ${passed}/${passed} checks passed`)
