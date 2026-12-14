// A cold first drive at 60 mph with a fast 180 through the far planner's detail policy (#1663): the same visibility,
// wants, ordering, pack aim and drive pace far.ts uses (far.ts, far-stream.ts), over a modelled link. Simulated: no
// GPU, uploads or eviction; one FIFO link of fixed bandwidth with 40 ms latency; at most two detail objects in
// flight (far.ts `finerComing`). It times when a visible first-detail tile beyond the handover is held: on the first
// drive, and again after the turn. It also replays the drive without the reversal grant (`DriveDetail.turned`) and
// checks that the scenario holds the coarse skyline there, so the bound tests the fix.
//
//   node test/far-turn.mjs                        a synthetic city (CI)
//   node test/far-turn.mjs --release <dir> [--json out.json]   (the JSON holds every 5 s of each drive)
//     a staged SF release (its manifest.json); wire bytes are each object's quality-11 Brotli copy from
//     ~/.village/engine/sf/br when built, else its own q11 compression; a pack is the sum of its members' copies.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { brotliCompressSync, constants } from 'node:zlib'
import { DriveDetail, drivePackDistance, wantsFarDetail, DRIVE_REVERSE_GAP } from '../page/far-stream.ts'
import { boxAway, farVisibility, prefetchAway, sortFarWants } from '../page/far.ts'
import { lookaheadOf } from '../page/bay.ts'
import { lookahead, qualitySpecFor } from '../page/perf-mode.ts'
import { streamGroups, streamPackName } from '../page/stream-packs.ts'

const flag = name => { const i = process.argv.indexOf(name); return i === -1 ? null : process.argv[i + 1] }
const releaseDir = flag('--release'), jsonOut = flag('--json')

// What a player must get, not what a run measured: after turning round at speed the view ahead is where the car
// drives for the next pack's width (1 km at 60 mph is 37 s). Detail later than 10 s leaves over a quarter of that
// stretch coarse; the old 90 s pace left all of it coarse.
const TURN_DETAIL_S = 10
const MPH60 = 26.8224, STEP = 0.1, EYE_Y = 500, REACH = 5000
const TIERS = { desktop: { mbit: 25 }, phone: { mbit: 12 } }

// ── The city: a staged release, or a flat synthetic grid with the release's band layout. ──
let manifest, raw
if (releaseDir) {
  manifest = JSON.parse(readFileSync(join(releaseDir, 'manifest.json')))
  raw = path => readFileSync(join(releaseDir, path))
} else {
  const tiles = {}
  for (let i = 80; i < 120; i++) for (let j = 120; j < 160; j++) {
    const rec = (band, bytes) => ({ path: `far/${band}/${i}_${j}.far`, bytes, sha256: '' })
    // Mean raw sizes of pin 97b6418b9d4b's bands; band 2 on a sparse few, as there.
    tiles[`${i}_${j}`] = [rec(0, 73_000), rec(1, 2_290_000), (i + j) % 7 ? null : rec(2, 2_900_000)]
  }
  manifest = { far: { size: 5000, bands: [4, 1, 0], tiles } }
}
const size = manifest.far.size
const wireCache = new Map()
const q11 = b => brotliCompressSync(b, { params: {
  [constants.BROTLI_PARAM_QUALITY]: 11, [constants.BROTLI_PARAM_LGWIN]: 24, [constants.BROTLI_PARAM_SIZE_HINT]: b.length,
} }).length
function wire(rec) {
  // The pin's quality-11 copies are about a fifth of their raw bytes on every band.
  if (!releaseDir) return Math.round(rec.bytes * 0.205)
  let w = wireCache.get(rec.path)
  if (w === undefined) {
    const body = raw(rec.path)
    const cached = join(homedir(), '.village', 'engine', 'sf', 'br', createHash('sha256').update(body).update('q11').digest('hex') + '.br')
    w = existsSync(cached) ? readFileSync(cached).length : q11(body)
    wireCache.set(rec.path, w)
  }
  return w
}
const tiles = Object.entries(manifest.far.tiles).map(([key, recs]) => {
  const [i, j] = key.split('_').map(Number)
  return { i, j, key, recs, lo: [i * size, -2000, j * size], hi: [(i + 1) * size, 6000, (j + 1) * size] }
})
const packOf = (band, t) => band === 1 ? streamPackName('far1', t.i, t.j, streamGroups.far1) : band === 0 ? streamPackName('far0', t.i, t.j, streamGroups.far0) : t.key + '/' + band
const members = new Map()
for (const t of tiles) for (const band of [0, 1, 2]) {
  if (!t.recs[band]) continue
  const p = packOf(band, t)
  if (!members.has(p)) members.set(p, [])
  members.get(p).push(t.recs[band])
}
const packWire = new Map()
const packBytes = p => { let w = packWire.get(p); if (w === undefined) packWire.set(p, w = members.get(p).reduce((s, r) => s + wire(r), 0)); return w }

// Start, heading and turn: 24th Street eastbound in the release frame, the middle of the synthetic grid.
const [sx, sz] = releaseDir ? [50060, 71585] : [100 * 500, 140 * 500]

/**
 * One drive: `turns` lists the seconds at which a fast (1 s) 180 starts. `grant` false replays the pace before #1663.
 * Returns the timeline and the times a visible first-detail tile beyond the handover was first held.
 */
function drive(tier, turns, seconds, grant, warmCoarse = false) {
  const phone = tier === 'phone'
  const detail = qualitySpecFor(phone ? 'med' : 'high', phone).farDetail
  const focal = (phone ? 1680 : 1080) / (2 * Math.tan(35 * Math.PI / 180))
  const aspect = phone ? 9 / 19.5 : 16 / 9
  const { setPlanes, inView, coverage } = farVisibility()
  const pace = new DriveDetail()
  const rate = TIERS[tier].mbit * 1e6 / 8
  /** Tile path -> 'coming' | 'held'; pack -> arrival time (s). */
  const state = new Map(), arrives = new Map()
  let linkFree = 0, bytes = [0, 0, 0], finer = 0, starts = 0
  const request = (p, band, now) => {
    if (arrives.has(p)) return arrives.get(p)
    const w = packBytes(p)
    // One FIFO link; within a frame the wants are sorted coarse first, as far.ts admits them.
    const at = Math.max(now + 0.04, linkFree) + w / rate
    linkFree = at
    bytes[band] += w
    arrives.set(p, at)
  }
  let x = sx, z = sz
  // The coarse band already held everywhere: nothing fills the in-flight cap, so a start mid-turn would show.
  if (warmCoarse) for (const t of tiles) if (t.recs[0]) state.set(t.recs[0].path, 'held')
  /** Cosine between each detail start after the first turn and the heading the drive settles on. */
  const aims = []
  const timeline = [], firstDetail = [], turnEnds = turns.map(t => t + 1)
  const pending = []
  for (let step = 0; step * STEP <= seconds; step++) {
    const now = step * STEP, ms = now * 1000
    // Heading: east (0), turning through 180 over a second at each listed time.
    let yaw = 0
    for (const t0 of turns) yaw += now <= t0 ? 0 : now >= t0 + 1 ? Math.PI : Math.PI * (now - t0)
    const fx = Math.cos(yaw), fz = Math.sin(yaw)
    x += fx * MPH60 * STEP; z += fz * MPH60 * STEP
    // Arrivals.
    for (let k = pending.length - 1; k >= 0; k--) {
      const r = pending[k]
      if (arrives.get(r.p) > now) continue
      state.set(r.path, 'held')
      if (r.band > 0) finer--
      pending.splice(k, 1)
    }
    const eye = [x * 10, EYE_Y, z * 10]
    const view = { eye, forward: [fx, 0, fz], right: [-fz, 0, fx], up: [0, 1, 0], tanHalf: Math.tan(35 * Math.PI / 180) }
    setPlanes(view, aspect)
    if (grant) pace.turned(fx, fz, ms)
    const lead = lookahead(fx * MPH60 * 10, fz * MPH60 * 10, lookaheadOf(phone ? 'phone' : 'desktop'))
    const wants = []
    let visible = 0, visibleHeld = 0
    for (const t of tiles) {
      const d = boxAway(...eye, t.lo, t.hi)
      if (d >= (phone ? 80000 : 160000)) continue
      const seen = inView(...eye, t.lo, t.hi) ? coverage(view, aspect, t.lo, t.hi) : 0
      if ((seen || prefetchAway(d, ...eye, lead.dx, lead.dz, t.lo, t.hi) <= (phone ? 7500 : 30000)) && t.recs[0] && !state.has(t.recs[0].path)) {
        wants.push({ t, band: 0, d, seen, packUrl: packOf(0, t), packHot: 0 })
      }
      const maxD2 = Math.max(Math.abs(t.lo[0] - eye[0]), Math.abs(t.hi[0] - eye[0])) ** 2
        + Math.max(Math.abs(t.lo[2] - eye[2]), Math.abs(t.hi[2] - eye[2])) ** 2
      for (const band of [1, 2]) {
        const rec = t.recs[band]
        if (!rec || !wantsFarDetail(band, phone, !phone, seen > 0, d, maxD2, REACH, detail, manifest.far.bands[band - 1] * focal)) continue
        // The skyline: visible tiles wholly beyond the handover, weighted by how much of the screen they cover.
        if (band === 1 && d >= REACH) { visible += seen; if (state.get(rec.path) === 'held') visibleHeld += seen }
        if (state.has(rec.path)) continue
        const driveDistance = band === 1 ? drivePackDistance(t.i, t.j, streamGroups.far1, size, eye[0], eye[2], fx, fz, REACH) : undefined
        wants.push({ t, band, d, seen, driveDistance, packUrl: band === 1 ? packOf(1, t) : null, packHot: 0 })
      }
    }
    // far.ts admits in this order while fewer than `maxComing` objects are on their way.
    let coming = pending.length
    for (const w of sortFarWants(wants)) {
      if (coming >= (phone ? 6 : 12)) break
      const rec = w.t.recs[w.band]
      if (w.band > 0) {
        const key = w.band === 1 ? w.packUrl : w.t.key
        if (finer >= 2 || !pace.allowed(w.band, key, ms, true)) continue
        if (!arrives.has(packOf(w.band, w.t))) {
          starts++
          if (turns.length && now > turns[0]) aims.push(Math.cos(yaw - Math.PI * turns.length))
        }
        pace.start(w.band, key, ms, fx, fz)
        finer++
      }
      const p = packOf(w.band, w.t)
      request(p, w.band, now)
      state.set(rec.path, 'coming')
      pending.push({ p, path: rec.path, band: w.band })
      coming++
    }
    // First held detail on the first drive, and after each turn ends.
    const marks = [0, ...turnEnds]
    for (let m = 0; m < marks.length; m++) {
      if (firstDetail[m] === undefined && now >= marks[m] && (m + 1 >= marks.length || now < turns[m]) && visibleHeld > 0) firstDetail[m] = now - marks[m]
    }
    if (step % 50 === 0) timeline.push({ t: Math.round(now), bytes: bytes.reduce((a, b) => a + b, 0), far1: bytes[1], far2: bytes[2], skyline: visible ? +(visibleHeld / visible).toFixed(3) : null })
  }
  return { timeline, firstDetail, bytes, starts, aims }
}

const report = {}
for (const tier of ['desktop', 'phone']) {
  const straight = drive(tier, [], 100, true)
  const fixed = drive(tier, [40], 100, true)
  const old = drive(tier, [40], 100, false)
  const zigzag = drive(tier, [20, 30, 40, 50, 60, 70], 100, true)
  const warm = drive(tier, [40], 100, true, true)
  const mb = n => (n / 1e6).toFixed(2)
  console.log(`${tier}: first detail ${fixed.firstDetail[0]?.toFixed(1)} s; after the 180 ${fixed.firstDetail[1]?.toFixed(1) ?? 'never'} s`
    + ` (before #1663: ${old.firstDetail[1]?.toFixed(1) ?? 'never within 60 s'}); bytes straight ${mb(straight.bytes.reduce((a, b) => a + b))} MB,`
    + ` with the 180 ${mb(fixed.bytes.reduce((a, b) => a + b))} MB (before ${mb(old.bytes.reduce((a, b) => a + b))} MB); detail starts ${fixed.starts} (before ${old.starts}), six turns ${zigzag.starts};`
    + ` coarse already held: after the 180 ${warm.firstDetail[1]?.toFixed(1) ?? 'never'} s`)
  report[tier] = { mbit: TIERS[tier].mbit, straight, fixed, old, zigzag, warm }
  assert.ok(fixed.firstDetail[0] !== undefined, `${tier}: no visible detail on the first drive`)
  assert.ok(fixed.firstDetail[1] !== undefined && fixed.firstDetail[1] <= TURN_DETAIL_S, `${tier}: detail ${fixed.firstDetail[1]} s after the 180, bound ${TURN_DETAIL_S} s`)
  // The scenario must show the fault the grant fixes, or the bound above proves nothing.
  assert.ok(old.firstDetail[1] === undefined || old.firstDetail[1] > TURN_DETAIL_S, `${tier}: the old pace already met the bound; the replay no longer tests the turn`)
  // Coarse band held, so detail can start the moment the pace opens: still within the bound, and every start after
  // the turn aimed along the heading the turn settled on (within 10 degrees), never along one mid-turn.
  assert.ok(warm.firstDetail[1] !== undefined && warm.firstDetail[1] <= TURN_DETAIL_S, `${tier}: coarse held, detail ${warm.firstDetail[1]} s after the 180`)
  for (const r of [fixed, warm]) assert.ok(r.aims.length && r.aims.every(c => c >= Math.cos(10 * Math.PI / 180)), `${tier}: a detail pack aimed mid-turn (cosines ${r.aims.map(c => c.toFixed(2))})`)
  // Bounded bytes: one turn buys at most one extra detail start; six turns in 60 s at most one per DRIVE_REVERSE_GAP.
  assert.ok(fixed.starts <= old.starts + 1, `${tier}: a 180 started ${fixed.starts - old.starts} extra detail objects`)
  assert.ok(zigzag.starts <= straight.starts + Math.ceil(60_000 / DRIVE_REVERSE_GAP) + 1, `${tier}: repeated turns started ${zigzag.starts} detail objects`)
}
if (jsonOut) writeFileSync(jsonOut, JSON.stringify(report, null, 1))
console.log('ok far turn: detail within', TURN_DETAIL_S, 's of a fast 180 on desktop and phone')
