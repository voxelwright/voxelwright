// The intro chase's road, end to end (#712): the Bay Bridge's west span, I-80 West and US-101 South to the county line
// (page/intro/chase-route.ts), looked at and driven in the San Francisco realm from static files, in Chrome with WebGPU.
// The owner fixed the route, so what is wrong on it is fixed in the city: this lists what is wrong.
//
//   node test/sf-intro-route.mjs --dist <an sf/build.mjs folder> [--out DIR] [--survey] [--drive] [--shots [--shots-every 2]]
//                                [--kmh 160] [--from 0] [--to <metres>] [--lane-offset 0] [--hold] [--scale 0.5] [--size 1280x720] [--settle-ms 20000] [--traffic] [--guard]
//
// Two passes, both by default:
//   survey  the eye is flown down the road station by station (every STATION_M); once the world round it is whole, the
//           road's cells are read across the carriageway every SAMPLE_M: where the surface is, and what stands on it.
//           `surveyFaults` turns that into HOLE (no surface under a lane), STEP (a lip a wheel hits), OBSTRUCTION
//           (something standing in a lane), NARROW (less road than its lanes) and NO_BARRIER (a raised deck's edge
//           that is a drop). `--shots` keeps a frame at each station from chase-camera height, and contact sheets.
//   drive   a real car (the page's own, real physics) is driven down the middle at `--kmh` by a pad's analog axes
//           (the page reads `navigator.getGamepads`, which the run stands in for), following the line by pure pursuit,
//           or a line `--lane-offset` metres to its right (negative: left), no farther out than the outer lane's middle.
//           `--hold` steers that line without the pad's dead zone (see `HOLD` below). A car that breaks is logged `GONE`.
//           `driveFaults` reads its log: OFF_LINE, IMPACT (speed lost at once), AIRBORNE, FELL, STALL. A car that
//           stops, falls or leaves the road is set down again RESPAWN_AHEAD_M on, so one run lists every fault.
//           Traffic is off unless `--traffic` (street cars are their own fault class: the drive names what it hit).
//           Speed and time are the world's own (the solver's speed for the car, and seconds of the world's clock): a
//           slow GPU runs the world in slow motion, and the drive says how slow. `--size 640x360` keeps it near real time.
//
// It writes route-survey.json, route-drive.json and faults.json into --out (default .check/intro-route, untracked) and
// prints the faults as stretches of road. `--guard` fails when there are any. The detectors are pure functions over
// plain data (exported; test/intro-route.mjs plants a defect for each).
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { arg, has, here } from '../../../engine/test/kit.mjs'
import { CHASE_ROUTE } from '../places/sf/intro/chase-route.ts'

// ── Thresholds, each with where it comes from ──

/** Metres between stations: far enough apart to finish, near enough that the world round each is whole (sectors are made a few hundred metres out). */
export const STATION_M = 100
/** Metres between cross-sections: under a car's wheelbase (2.7 m), so no lip fits between two. */
export const SAMPLE_M = 2
/** How far each side of the line a cross-section reads (m): five lanes of 3.6 m, a shoulder and the barrier. */
export const HALF_SPAN_M = 14
/** A lane (m): the US interstate standard, 12 ft. */
export const LANE_M = 3.6
/** STEP: a rise or fall between two sections SAMPLE_M apart, in cells (10 cm). 3 cells in 2 m is a 15% grade: twice the steepest freeway ramp (8%), and a lip a tyre of 33 cm radius takes as a blow. */
export const STEP_CELLS = 3
/** What stands this far above the road (cells) is in a car's way: from above a kerb's height to a roof (1.5 m). */
export const OBSTRUCTION_FROM = 3, OBSTRUCTION_TO = 15
/** NARROW: a lane counts at 3.0 m (the narrowest urban freeway lane); less road than that for each lane is a fault. */
export const NARROW_LANE_M = 3.0
/** The road runs on sideways while the next metre is within this of the last (cells): 2 in a metre is a 20% bank, past any road's crossfall. */
export const ACROSS_CELLS = 2
/** A deck's bank from one metre across to the next, in cells, that is a lip and not a merge's cross slope: where a ramp surveyed above its mainline overlaps it, the core blends the two over the overlap (bridges.rs), and the steepest that leaves on this road is 3 in a metre (I-80 at 5,301 m: 0.7 m over 3 m). */
export const BANK_CELLS = 4
/** NO_BARRIER: a raised deck's side must hold something at least this tall over the road (cells): a Jersey barrier is 81 cm. Its sides are read every RAIL_EVERY sections, a cell at a time (a barrier is 0.4 m thick: a column a metre misses it). */
export const BARRIER_CELLS = 5, RAIL_EVERY = 4
/** OFF_LINE: the car's middle this far (m) outside the lanes: half a car's width past the edge line. */
export const OFF_LINE_M = 1
/** IMPACT: speed lost in IMPACT_WINDOW_S (m/s): 6 m/s in a quarter second is 2.4 g, more than tyres brake at (about 1 g). */
export const IMPACT_DROP = 6, IMPACT_WINDOW_S = 0.25
/**
 * AIRBORNE: the car's height above where it rode a moment before, beyond what the road's own grade explains (m). The
 * grade is read off two rows before it at least AIR_BASE_M apart: the page logs on its frames, so two rows can land
 * 0.1 m apart, and their slope is noise (a centimetre between them is 10%).
 */
export const AIR_M = 0.6, AIR_BASE_M = 4
/** FELL: this far (m) under the surveyed road. STALL: under STALL_MS (m/s) for STALL_S after having been at speed. */
export const FELL_M = 3, STALL_MS = 5, STALL_S = 1.5
/** The drive's car is the page's own with the fleet's coupe's motor (sf/fleet.mjs `coupe`: top 590 cells a second, 212 km/h), so that 160 km/h is under its top. The Richter K3 is an SUV there (top 420, 151 km/h; 187 on boost). */
export const DRIVE_MOTOR = { power: 142, top: 590, grip: 1.24, steer: 0.62 }
/** Where a car that stopped, fell or left the road is set down again (m on). */
export const RESPAWN_AHEAD_M = 40

// ── The route as plain numbers ──

/** The route's points in metres with the metres driven at each, and its spans as { from, lanes, layer }. */
export function routeOf(route = CHASE_ROUTE) {
  const x = [], z = [], at = [0]
  for (let i = 0; i < route.points.length; i += 2) { x.push(route.points[i] / 10); z.push(route.points[i + 1] / 10) }
  for (let i = 1; i < x.length; i++) at.push(at[i - 1] + Math.hypot(x[i] - x[i - 1], z[i] - z[i - 1]))
  const spans = []
  for (let i = 0; i < route.spans.length; i += 3) spans.push({ from: at[route.spans[i]], lanes: route.spans[i + 1], layer: route.spans[i + 2] })
  return { x, z, at, spans, metres: at.at(-1) }
}
/** Where the line is `s` metres in: the point, its unit direction, and the span it is in. */
export function along(r, s) {
  let i = 1
  while (i < r.at.length - 1 && r.at[i] < s) i++
  const seg = r.at[i] - r.at[i - 1] || 1, f = Math.max(0, Math.min(1, (s - r.at[i - 1]) / seg))
  const dx = (r.x[i] - r.x[i - 1]) / seg, dz = (r.z[i] - r.z[i - 1]) / seg
  let span = r.spans[0]
  for (const sp of r.spans) if (sp.from <= s + 1e-6) span = sp
  return { x: r.x[i - 1] + (r.x[i] - r.x[i - 1]) * f, z: r.z[i - 1] + (r.z[i] - r.z[i - 1]) * f, dx, dz, lanes: span.lanes, layer: span.layer }
}

// ── Detectors (pure) ──

const NONE = -99999
/** Runs of faults of one kind closer than `gap` metres become one stretch, with the worst value. */
export function stretches(flags, gap = 12) {
  const out = []
  for (const f of [...flags].sort((a, b) => a.kind.localeCompare(b.kind) || a.s - b.s)) {
    const last = out.at(-1)
    if (last && last.kind === f.kind && f.s - last.to <= gap) { last.to = f.s; last.n++; if (Math.abs(f.value) > Math.abs(last.value)) { last.value = f.value; last.lat = f.lat } }
    else out.push({ kind: f.kind, from: f.s, to: f.s, n: 1, value: f.value, lat: f.lat, note: f.note })
  }
  return out.sort((a, b) => a.from - b.from)
}

/**
 * What is wrong with the road's own cells. `sections` are in drive order: { s, lanes, layer, surf, obst, rail }, where
 * `surf[k]` is the road's top (cells) in the column `k - HALF_SPAN_M` metres right of the line (NONE: nothing there),
 * `obst[k]` the height above it (cells) of the lowest thing standing in a car's way (0: clear), and `rail` (on the
 * sections that read it) the tallest thing over the road on its left and its right, out to the span's end (cells).
 */
export function surveyFaults(sections) {
  const flags = [], mid = HALF_SPAN_M
  let prev = null
  for (const c of sections) {
    const half = Math.floor((c.lanes * LANE_M) / 2 - 0.5), centre = c.surf[mid]
    if (centre === NONE) { flags.push({ kind: 'HOLE', s: c.s, lat: 0, value: 0, note: 'no road surface under the line' }); prev = null; continue }
    // The road here: columns out from the middle while each runs on from the one before (a crossfall is road, a kerb
    // or a bank is not) and is clear.
    const on = (k, from) => c.surf[k] !== NONE && Math.abs(c.surf[k] - c.surf[from]) <= ACROSS_CELLS && !c.obst[k]
    let left = 0, right = 0
    while (left < mid && on(mid - left - 1, mid - left)) left++
    while (right < mid && on(mid + right + 1, mid + right)) right++
    for (let k = mid - half; k <= mid + half; k++) {
      if (c.surf[k] === NONE) flags.push({ kind: 'HOLE', s: c.s, lat: k - mid, value: 0, note: 'no road surface under a lane' })
      else if (c.obst[k]) flags.push({ kind: 'OBSTRUCTION', s: c.s, lat: k - mid, value: c.obst[k] / 10, note: 'something stands in a lane (m above the road)' })
      else if (prev && prev.surf[k] !== NONE && !prev.obst[k] && Math.abs(c.surf[k] - prev.surf[k]) >= STEP_CELLS && Math.abs(k - mid) <= half) flags.push({ kind: 'STEP', s: c.s, lat: k - mid, value: (c.surf[k] - prev.surf[k]) / 10, note: `a lip in ${SAMPLE_M} m (m)` })
    }
    const width = left + right + 1
    if (width < c.lanes * NARROW_LANE_M) flags.push({ kind: 'NARROW', s: c.s, lat: right - left, value: width, note: `road ${width} m wide for ${c.lanes} lanes` })
    if (c.layer >= 1 && c.rail) for (const side of [0, 1]) {
      if (c.rail[side] < BARRIER_CELLS) flags.push({ kind: 'NO_BARRIER', s: c.s, lat: side ? right + 1 : -left - 1, value: c.rail[side] / 10, note: `a raised deck with nothing over ${(c.rail[side] / 10).toFixed(1)} m tall on its ${side ? 'right' : 'left'}` })
    }
    prev = c
  }
  return flags
}

/**
 * Lips in the decks the road rides, from the core's own answer and no GPU: `deckAt(x, z, layer)` is the deck's top
 * under a column of cells for a road of that layer (`bay_bridge_y`), or null where there is none. Every metre of the
 * line and every metre across its lanes, a neighbour STEP_CELLS or more away along the road, or BANK_CELLS across it,
 * is a lip: a grade of 8% is 0.8 cells in a metre. Returns { s, lat, value (m), across } for each, and `bare`: the metres of raised road
 * (layer 1 and up) with no deck under the line.
 */
export function deckSteps(r, deckAt, from = 0, to = r.metres) {
  const lips = [], bare = []
  let prev = null
  for (let s = from; s <= to; s += 1) {
    const p = along(r, s), half = Math.floor((p.lanes * LANE_M) / 2), row = []
    for (let k = -half; k <= half; k++) row.push(deckAt(Math.round(p.x * 10 - p.dz * k * 10), Math.round(p.z * 10 + p.dx * k * 10), p.layer))
    if (p.layer >= 1 && row[half] === null) bare.push(s)
    for (let i = 0; i < row.length; i++) {
      if (row[i] === null) continue
      const back = prev && prev.half === half ? prev.row[i] : null
      if (back !== null && Math.abs(row[i] - back) >= STEP_CELLS) lips.push({ s, lat: i - half, value: (row[i] - back) / 10, across: false })
      if (i && row[i - 1] !== null && Math.abs(row[i] - row[i - 1]) >= BANK_CELLS) lips.push({ s, lat: i - half, value: (row[i] - row[i - 1]) / 10, across: true })
    }
    prev = { half, row }
  }
  return { lips, bare }
}

/**
 * HUMP: the deck's grade changing by this much (%) between the HUMP_M metres before a point and the HUMP_M after it.
 * At 200 km/h (55.6 m/s) a car's weight leaves its wheels over a crest that turns 0.32% a metre (g / v²): 5% in 16 m.
 * A dip that sharp presses it down at 2 g and throws it up the far side.
 */
export const HUMP_M = 16, HUMP_GRADE = 5
/**
 * KINK: the same reading over KINK_M metres either side, at KINK_GRADE. A joint where two grades meet within a few
 * metres turns the road faster than HUMP_M shows: 3% in 8 m is 0.375% a metre, 0.75 g off a car's wheels at 160 km/h
 * (v² times the turn). Over one, a car at chase speed rode 0.2 m light for 15 m (#712, 11,052 m).
 */
export const KINK_M = 8, KINK_GRADE = 3

/**
 * Crests and dips in the decks the road rides, from the core's own answer (`deckAt` as deckSteps takes it): down the
 * middle of every lane, at every metre, the least-squares grade of the HUMP_M metres before against that of the HUMP_M
 * after (or `m` either side at `grade`, as KINK_M and KINK_GRADE). Returns { s, lat, value } where they differ by HUMP_GRADE or more: `lat` is the lane's middle (m right of the
 * line), `value` the change in percent, negative over a crest. No single step shows these: the upper deck's approach
 * at 3,166 m fell 1.1 m and rose 1.4 m at no more than 0.8 cells a metre.
 */
export function deckHumps(r, deckAt, from = 0, to = r.metres, { m: M = HUMP_M, grade: GRADE = HUMP_GRADE } = {}) {
  const first = Math.ceil(from), last = Math.floor(to), rows = new Map(), humps = []
  for (let s = first; s <= last; s++) {
    const p = along(r, s)
    for (let lane = 0; lane < p.lanes; lane++) {
      const lat = (lane - (p.lanes - 1) / 2) * LANE_M
      if (!rows.has(lat)) rows.set(lat, new Array(last - first + 1).fill(null))
      rows.get(lat)[s - first] = deckAt(Math.round(p.x * 10 - p.dz * lat * 10), Math.round(p.z * 10 + p.dx * lat * 10), p.layer)
    }
  }
  const n = M + 1, sx = (M * n) / 2, sxx = (M * n * (2 * M + 1)) / 6
  for (const [lat, y] of rows) {
    // (The grade over y[a] to y[a + M] in percent: cells a metre times ten; null where the lane has no deck there.)
    const grade = (a) => {
      let sy = 0, sxy = 0
      for (let k = 0; k <= M; k++) { if (y[a + k] === null) return null; sy += y[a + k]; sxy += k * y[a + k] }
      return ((n * sxy - sx * sy) / (n * sxx - sx * sx)) * 10
    }
    for (let i = M; i + M < y.length; i++) {
      const before = grade(i - M), after = grade(i)
      if (before !== null && after !== null && Math.abs(after - before) >= GRADE) humps.push({ s: first + i, lat: Math.round(lat * 10) / 10, value: Math.round((after - before) * 10) / 10 })
    }
  }
  return humps
}

/** OPEN_STEP: a deck's open side with the deck beside it this far or more above or below (cells); further than OPEN_STEP_PAST is another road passing over or under. */
export const OPEN_STEP_CELLS = 3, OPEN_STEP_PAST = 30

/**
 * Open sides with a step beside them, from the survey's own spans and the core's answer (`deckAt` as deckSteps takes
 * it): every 2 m along each of `spans`, on each side its vertex flags leave open (1 the right as driven, 2 the left;
 * a vertex's say holds halfway to the next), the deck 0.6 m beyond the edge against the span's own height there.
 * Returns { wid, x, z, side, value (m: the deck beside, over the span's) } for each. The survey opens a side wherever
 * another deck of its level lies against it: a merge when the two are level, a ledge with no barrier when not.
 */
export function openSteps(spans, deckAt) {
  const out = []
  for (const sp of spans) for (let i = 1; i < sp.v.length; i++) {
    const a = sp.v[i - 1], b = sp.v[i], dx = b[0] - a[0], dz = b[1] - a[1], l = Math.hypot(dx, dz)
    for (let d = 0; l && d <= l; d += 20) {
      const t = d / l, flags = t < 0.5 ? a[5] : b[5], own = (a[2] + (b[2] - a[2]) * t) / 4
      for (const [side, sign, k] of [[1, 1, 3], [2, -1, 4]]) {
        if (!(flags & side)) continue
        const reach = (a[k] + (b[k] - a[k]) * t + 6) * sign
        const x = Math.round(a[0] + dx * t - (dz / l) * reach), z = Math.round(a[1] + dz * t + (dx / l) * reach), beside = deckAt(x, z, sp.layer)
        if (beside !== null && Math.abs(beside - own) >= OPEN_STEP_CELLS && Math.abs(beside - own) <= OPEN_STEP_PAST) out.push({ wid: String(sp.wid), x, z, side, value: Math.round(beside - own) / 10 })
      }
    }
  }
  return out
}

/**
 * What went wrong on a drive. `log` rows are { t (s), s (m in), lat (m right of the line), v (m/s), y (m), half (m:
 * half the lanes' width), road (m: the surveyed road under the line, or null) }; `events` are what the driver itself
 * saw ({ kind: 'RESPAWN', s, why, near }).
 */
export function driveFaults(log, events = []) {
  const flags = []
  let fast = false, slowSince = null
  for (let i = 0; i < log.length; i++) {
    const r = log[i]
    if (Math.abs(r.lat) > r.half + OFF_LINE_M) flags.push({ kind: 'OFF_LINE', s: r.s, lat: r.lat, value: r.lat, note: 'the car left the lanes (m right of the line)' })
    if (r.road !== null && r.road !== undefined && r.y < r.road - FELL_M) flags.push({ kind: 'FELL', s: r.s, lat: r.lat, value: r.y - r.road, note: 'the car is under the road (m)' })
    let j = i
    while (j > 0 && r.t - log[j - 1].t <= IMPACT_WINDOW_S && log[j - 1].s <= r.s) j--
    if (j < i && log[j].v - r.v >= IMPACT_DROP) flags.push({ kind: 'IMPACT', s: r.s, lat: r.lat, value: log[j].v - r.v, note: `speed lost in ${IMPACT_WINDOW_S} s (m/s)` })
    // Height against a line through two rows before: a road's grade changes slowly, a launch does not.
    let k = i - 2
    while (k >= 0 && log[i - 1].s - log[k].s < AIR_BASE_M) k--
    if (k >= 0 && log[i - 1].s < r.s && r.s - log[k].s < 30 + AIR_BASE_M) {
      const a = log[k], b = log[i - 1], expect = b.y + ((b.y - a.y) / (b.s - a.s)) * (r.s - b.s)
      if (Math.abs(r.y - expect) >= AIR_M) flags.push({ kind: 'AIRBORNE', s: r.s, lat: r.lat, value: r.y - expect, note: 'height off the grade it was riding (m)' })
    }
    if (r.v > 20) { fast = true; slowSince = null }
    else if (fast && r.v < STALL_MS) { slowSince ??= r.t; if (r.t - slowSince >= STALL_S) { flags.push({ kind: 'STALL', s: r.s, lat: r.lat, value: r.v, note: 'stopped after being at speed (m/s)' }); fast = false; slowSince = null } }
  }
  for (const e of events) if (e.kind === 'RESPAWN') flags.push({ kind: 'RESPAWN', s: e.s, lat: e.lat ?? 0, value: 1, note: `set down again: ${e.why}${e.near ? ` (street car ${e.near} m away)` : ''}` })
  return flags
}

// ── Contact sheets ──

/**
 * The station frames in a folder (`station-<metres>.png`) as sheets of twelve, each frame at 480 x 270 with its metres
 * and how many fault stretches begin within its STATION_M (red where there are any): `sheet-<n>.png`. Returns the files.
 */
export async function contactSheets(dir, found = []) {
  const { COLOURS, blit, canvas, decodePng, encodePng, shrink, text } = await import('../../../engine/sf/corridor-shots.mjs')
  const files = readdirSync(dir).filter((f) => /^station-\d+\.png$/.test(f)).sort(), W = 480, H = 270, COLS = 4, ROWS = 3, PAD = 6, LABEL = 18
  const out = []
  for (let page = 0; page * COLS * ROWS < files.length; page++) {
    const sheet = canvas(COLS * (W + PAD) + PAD, ROWS * (H + LABEL + PAD) + PAD, COLOURS.back)
    files.slice(page * COLS * ROWS, (page + 1) * COLS * ROWS).forEach((f, i) => {
      const s0 = Number(f.match(/\d+/)[0]), n = found.filter((x) => x.from >= s0 && x.from < s0 + STATION_M).length
      const x = PAD + (i % COLS) * (W + PAD), y = PAD + Math.floor(i / COLS) * (H + LABEL + PAD)
      blit(sheet, shrink(decodePng(readFileSync(join(dir, f))), W, H), x, y + LABEL)
      text(sheet, x + 2, y + 3, `${s0} m${n ? `  ${n} fault${n > 1 ? 's' : ''}` : ''}`, n ? COLOURS.changed : COLOURS.text, 2)
    })
    const file = join(dir, `sheet-${String(page + 1).padStart(2, '0')}.png`)
    writeFileSync(file, encodePng(sheet))
    out.push(file)
  }
  return out
}

// ── The run ──

const isMain = Boolean(process.argv[1]) && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  const dist = resolve(here, arg('dist', 'dist-sf')), out = resolve(arg('out', join(here, '..', '.check', 'intro-route')))
  const both = !has('survey') && !has('drive'), doSurvey = both || has('survey'), doDrive = both || has('drive')
  const kmh = Number(arg('kmh', '160')), scale = arg('scale', '0.5'), route = routeOf(), shotsEvery = Math.max(1, Number(arg('shots-every', '1'))), settleMs = Number(arg('settle-ms', '20000'))
  const [width, height] = arg('size', '1280x720').split('x').map(Number)
  const from = Number(arg('from', '0')), to = Math.min(route.metres, Number(arg('to', String(route.metres)))), laneOffset = Number(arg('lane-offset', '0')), hold = process.argv.includes('--hold')
  if (!existsSync(join(dist, 'sf', 'index.html'))) { console.error(`missing ${join(dist, 'sf', 'index.html')}: build SF (node sf/build.mjs --fast --out <dir>) and pass --dist`); process.exit(1) }
  mkdirSync(out, { recursive: true })
  const { launchChrome, turn, realmShot } = await import('../../../engine/test/kit.mjs')
  const { plain } = await import('../../../engine/player/serve.mjs')
  const site = await plain(dist, '127.0.0.1', 0)
  const back = await turn()
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(signal, () => { back(); process.exit(1) })
  const browser = await launchChrome()
  const failures = [], errors = []
  try {
    const context = await browser.newContext({ viewport: { width, height } })
    // The pad the driver holds: the page asks `navigator.getGamepads` once one has connected.
    await context.addInitScript(() => {
      const button = () => ({ pressed: false, touched: false, value: 0 })
      const pad = { id: 'intro-route driver', index: 0, connected: true, mapping: 'standard', timestamp: 0, axes: [0, 0, 0, 0], buttons: Array.from({ length: 17 }, button), vibrationActuator: null }
      globalThis.__pad = pad
      navigator.getGamepads = () => [pad]
    })
    const page = await context.newPage()
    page.on('pageerror', (e) => errors.push(e.message))
    const start = along(route, from)
    const q = [`first=0`, `sound=0`, `scale=${scale}`, `hour=16`, `at=${start.x.toFixed(1)},90,${start.z.toFixed(1)}`, `look=-140,-10`, ...(has('traffic') ? [] : ['street=0'])]
    const began = Date.now()
    await page.goto(`${site.url}/sf/index.html?${q.join('&')}`)
    await page.waitForFunction(() => document.documentElement?.dataset?.failed === '1' || (globalThis.engine?.seen?.whole > 0 && globalThis.engine.alive), null, { timeout: 300_000 })
    if (await page.evaluate(() => document.documentElement?.dataset?.failed === '1')) throw new Error('the realm did not start')
    console.log(`the realm is up (${((Date.now() - began) / 1000).toFixed(0)} s); route ${Math.round(route.metres)} m, ${from} to ${Math.round(to)} m`)
    await page.evaluate(() => { globalThis.dispatchEvent(new Event('gamepadconnected')); globalThis.engine.realmControls?.fold?.(true) })

    // Flies the eye to a place over the road and waits for the world round it to be whole.
    const settle = (p, y, ms = settleMs, pitch = -0.1) => page.evaluate(async ({ x, z, y, yaw, ms, pitch }) => {
      const e = globalThis.engine
      e.me.walk(false)
      Object.assign(e.pose, { x, z, y, yaw, pitch })
      e.street?.warmAt?.(x * 10, z * 10)
      // Whole: nothing wanted, or (with the street's own asks never quite done) nothing new made for two seconds.
      const t0 = performance.now()
      let made = -1, since = t0
      for (;;) {
        await new Promise((r) => setTimeout(r, 150))
        const st = e.world?.stats, now = performance.now(), waited = now - t0
        if (st && st.made !== made) { made = st.made; since = now }
        if (waited >= ms) return false
        if (waited >= 500 && st && ((st.wanted === 0 && st.stale === 0) || now - since >= 2000)) return true
      }
    }, { x: p.x, z: p.z, y, yaw: Math.atan2(p.dx, -p.dz), ms, pitch })

    let sections = []
    if (doSurvey) {
      console.log('survey:')
      let lastY = 60, lastTail = null, unsettled = 0
      for (let s0 = Math.floor(from / STATION_M) * STATION_M; s0 < to; s0 += STATION_M) {
        const mid = along(route, Math.min(to, s0 + STATION_M / 2))
        if (!(await settle(mid, lastY + 14))) unsettled++
        const cols = []
        for (let s = Math.max(from, s0); s < Math.min(to, s0 + STATION_M); s += SAMPLE_M) cols.push({ s, ...along(route, s) })
        const read = await page.evaluate(({ cols, half, NONE, lo, hi, railEvery, sample }) => {
          const e = globalThis.engine, solid = (x, y, z) => { const k = e.kind(x, y, z) & 15; return k !== 0 && k !== 5 }
          // The road's top near `guess` (cells): the highest solid cell from a car's roof height down, with air over it.
          // (Solid at the window's top is a wall or a bank: its top is the surface, up to a storey higher.)
          const top = (x, z, guess) => {
            if (solid(x, guess + 25, z)) { for (let y = guess + 26; y <= guess + 160; y++) if (!solid(x, y, z)) return y; return NONE }
            for (let y = guess + 24; y >= guess - 40; y--) if (solid(x, y, z)) return y + 1
            return NONE
          }
          const out = []
          let carried = null
          for (const c of cols) {
            const cx = Math.round(c.x * 10), cz = Math.round(c.z * 10)
            const deck = c.layer >= 1 ? e.bridgeY(cx, cz, c.layer) : -1e9
            const ground = Math.round(e.ground(c.x, c.z) * 10) + 1
            let centre = NONE
            // The deck the core says the road rides, where it says one; else on from the last section; else the ground.
            for (const guess of [deck > -1e8 ? deck : null, carried, ground]) { if (guess === null) continue; centre = top(cx, cz, guess); if (centre !== NONE) break }
            carried = centre === NONE ? null : centre
            const surf = [], obst = []
            for (let k = -half; k <= half; k++) {
              const x = Math.round(c.x * 10 - c.dz * k * 10), z = Math.round(c.z * 10 + c.dx * k * 10)
              const y = centre === NONE ? NONE : k === 0 ? centre : top(x, z, centre)
              let o = 0
              if (y !== NONE) for (let h = lo; h <= hi; h++) if (solid(x, y + h - 1, z)) { o = h; break }
              // (A column whose top is a wall's is the wall: its road is where the wall stands.)
              surf.push(y); obst.push(o)
            }
            // The deck's sides, a cell at a time from the lanes' edge outward: the tallest thing over the road.
            let rail = null
            if (c.layer >= 1 && centre !== NONE && Math.round(c.s / sample) % railEvery === 0) {
              rail = [0, 0]
              for (const side of [0, 1]) for (let d = Math.floor(c.lanes * 18) - 20; d <= half * 10; d++) {
                const x = Math.round(c.x * 10 - c.dz * d * (side ? 1 : -1)), z = Math.round(c.z * 10 + c.dx * d * (side ? 1 : -1))
                for (let h = 12; h > rail[side]; h--) if (solid(x, centre + h - 1, z)) { rail[side] = h; break }
                // (Road still there at the span's end is a merge or the other carriageway: no edge to guard.)
                if (d === half * 10 && rail[side] < 5 && Math.abs(top(x, z, centre) - centre) <= 6) rail[side] = 99
              }
            }
            out.push({ s: c.s, lanes: c.lanes, layer: c.layer, deck: deck > -1e8 ? deck : null, ground, surf, obst, ...(rail ? { rail } : {}) })
          }
          return out
        }, { cols, half: HALF_SPAN_M, NONE, lo: OBSTRUCTION_FROM, hi: OBSTRUCTION_TO, railEvery: RAIL_EVERY, sample: SAMPLE_M })
        sections.push(...read)
        const known = read.map((c) => c.surf[HALF_SPAN_M]).filter((y) => y !== NONE)
        // (The frame's eye stands 7 m before the station: over the road as it is there, not as it is 50 m on. On the
        // upper deck's 3.5% fall the station's middle is 2 m lower, which put the eye under the road.)
        const roadHere = known.length ? Math.max(known[0] / 10, lastTail ?? -Infinity) : lastY
        if (known.length) { lastY = known[known.length >> 1] / 10; lastTail = known.at(-1) / 10 }
        if (has('shots') && (s0 / STATION_M) % shotsEvery === 0) {
          const eye = along(route, Math.max(0, s0 - 7)), look = along(route, s0)
          // (The world's finest cells follow the eye: the frame waits for them where it stands, as the reading did
          // over the station's middle. Shot 1.5 s after the move, the road under the eye was still its coarse cells:
          // square tiles, no paint.)
          await settle({ x: eye.x, z: eye.z, dx: look.dx, dz: look.dz }, roadHere + 2.4, settleMs, -0.07)
          await page.waitForTimeout(800)
          await realmShot(page, join(out, `station-${String(s0).padStart(5, '0')}.png`))
        }
        if (s0 % 1000 === 0) console.log(`  ${s0} m: road at ${lastY.toFixed(1)} m`)
      }
      if (unsettled) console.log(`  ${unsettled} stations were read before the world round them was whole (their faults may be the wait's)`)
      writeFileSync(join(out, 'route-survey.json'), JSON.stringify({ schema: 'voxelwright.intro-route-survey/1', release: CHASE_ROUTE.release, from, to, sampleM: SAMPLE_M, halfSpanM: HALF_SPAN_M, sections }))
    } else if (existsSync(join(out, 'route-survey.json'))) sections = JSON.parse(readFileSync(join(out, 'route-survey.json'), 'utf8')).sections

    let drive = null
    if (doDrive) {
      console.log(`drive at ${kmh} km/h:`)
      const roadAt = new Map(sections.map((c) => [Math.round(c.s / SAMPLE_M), c.surf[HALF_SPAN_M] === NONE ? null : c.surf[HALF_SPAN_M] / 10]))
      const first = along(route, from)
      await settle(first, (roadAt.get(Math.round(from / SAMPLE_M)) ?? 60) + 14)
      await page.evaluate(({ r, from, to, target, LANE, AHEAD, STALL_MS, STALL_S, OFF, MOTOR, OFFSET, HOLD }) => {
        const e = globalThis.engine, pad = globalThis.__pad
        const state = globalThis.__introDrive = { done: false, error: null, s: from, log: [], events: [], respawns: 0, maxV: 0, wall: 0, clock: 0 }
        const spot = (s) => {
          let i = 1
          while (i < r.at.length - 1 && r.at[i] < s) i++
          const seg = r.at[i] - r.at[i - 1] || 1, f = Math.max(0, Math.min(1, (s - r.at[i - 1]) / seg))
          let span = r.spans[0]
          for (const sp of r.spans) if (sp.from <= s + 1e-6) span = sp
          return { i, x: r.x[i - 1] + (r.x[i] - r.x[i - 1]) * f, z: r.z[i - 1] + (r.z[i] - r.z[i - 1]) * f, dx: (r.x[i] - r.x[i - 1]) / seg, dz: (r.z[i] - r.z[i - 1]) / seg, lanes: span.lanes, layer: span.layer }
        }
        // Where a point is on the line near segment `i`: metres in, and metres right of it.
        const project = (x, z, near) => {
          let best = null
          for (let i = Math.max(1, near - 3); i <= Math.min(r.at.length - 1, near + 6); i++) {
            const ax = r.x[i - 1], az = r.z[i - 1], bx = r.x[i], bz = r.z[i], seg = Math.hypot(bx - ax, bz - az) || 1
            const dx = (bx - ax) / seg, dz = (bz - az) / seg, t = Math.max(0, Math.min(seg, (x - ax) * dx + (z - az) * dz))
            const px = ax + dx * t, pz = az + dz * t, d = Math.hypot(x - px, z - pz)
            if (!best || d < best.d) best = { d, i, s: r.at[i - 1] + t, lat: (x - px) * -dz + (z - pz) * dx }
          }
          return best
        }
        const solid = (x, y, z) => { const k = e.kind(x, y, z) & 15; return k !== 0 && k !== 5 }
        const roadTop = (p) => {
          const cx = Math.round(p.x * 10), cz = Math.round(p.z * 10), deck = p.layer >= 1 ? e.bridgeY(cx, cz, p.layer) : -1e9
          const guess = deck > -1e8 ? deck : Math.round(e.ground(p.x, p.z) * 10) + 1
          for (let y = guess + 25; y >= guess - 40; y--) if (solid(cx, y, cz)) return y + 1
          return guess
        }
        let car = null, seg = 1, slowSince = null, offSince = null, lastLog = -1, wasFast = false
        // (The point OFFSET metres right of the line, no farther out than the middle of the outer lane: 1.2 m inside the
        // lanes put the car's side 0.1 m from the barrier, and it scraped along it on any build.)
        const lane = (p) => { const most = Math.max(0, ((p.lanes - 1) * LANE) / 2), o = Math.max(-most, Math.min(most, OFFSET)); return o ? { ...p, x: p.x - p.dz * o, z: p.z + p.dx * o } : p }
        const setDown = async (s, why) => {
          const p = lane(spot(Math.min(to, s))), heading = Math.atan2(p.dz, p.dx)
          // (The page's own car tops out at 72 km/h: it is given the fleet's coupe's motor, sf/fleet.mjs, which reaches 212.)
          if (!car || !car.alive) { const making = e.fineCar([Math.round(p.x * 10), roadTop(p), Math.round(p.z * 10)]); making.motor = { ...making.motor, ...MOTOR }; car = await e.alive.spawn(making) }
          const own = [0, Math.PI, -Math.PI / 2, Math.PI / 2][car.motor.front] ?? 0
          e.alive.place(car, [Math.round(p.x * 10), roadTop(p) + 4, Math.round(p.z * 10)], [0, Math.sin((own - heading) / 2), 0, Math.cos((own - heading) / 2)])
          await new Promise((res) => setTimeout(res, 250))
          if (e.alive.riding !== car) e.alive.mount(car)
          e.alive.kick(car, [p.dx * target * 10, 0, p.dz * target * 10])
          seg = p.i; slowSince = null; offSince = null; wasFast = false
          if (why) { state.respawns++; state.events.push({ kind: 'RESPAWN', s: Math.round(s - AHEAD), why }) }
        }
        // `v` is the solver's own speed for the car (m/s of the world's time); `now` the world's clock, which runs
        // behind the wall's on a slow GPU: wall seconds times how fast the car is seen to move against how fast the
        // solver says it goes.
        let busy = true, prevAt = null, prevT = 0, v = target, rate = 1, now = 0
        const step = () => {
          if (state.done) return
          requestAnimationFrame(step)
          if (busy || !car) return
          const w = e.alive.where(car), wall = performance.now() / 1000
          if (!w) { state.events.push({ kind: 'GONE', s: Math.round(state.s), broken: !car.alive }); busy = true; void setDown(state.s + AHEAD, 'the car is gone').then(() => { busy = false; prevAt = null }).catch((err) => { state.error = String(err); state.done = true }); return }
          const x = w.at[0] / 10, y = w.at[1] / 10, z = w.at[2] / 10
          const told = Number.isFinite(car.state?.speed) ? Math.abs(car.state.speed) / 10 : null
          if (prevAt && wall > prevT) {
            const dt = Math.min(0.5, wall - prevT), seen = Math.hypot(x - prevAt[0], z - prevAt[2]) / dt
            if (told !== null && told > 5) rate += (Math.max(0.02, Math.min(1.5, seen / told)) - rate) * 0.1
            now += dt * rate; state.wall += dt; state.clock = now
            v = told ?? v + (seen - v) * 0.5
          }
          prevAt = [x, y, z]; prevT = wall
          const at = project(x, z, seg)
          seg = at.i; state.s = at.s; state.maxV = Math.max(state.maxV, v)
          const here = spot(at.s), half = (here.lanes * LANE) / 2
          // Pure pursuit on a point ahead, by the pad's left stick; throttle and brake on its triggers.
          const aim = lane(spot(at.s + Math.max(14, v * 0.7))), fx = w.front[0], fz = w.front[2]
          const want = Math.atan2(aim.z - z, aim.x - x), facing = Math.hypot(fx, fz) > 0.2 ? Math.atan2(fz, fx) : Math.atan2(here.dz, here.dx)
          let turn = want - facing
          while (turn > Math.PI) turn -= 2 * Math.PI
          while (turn < -Math.PI) turn += 2 * Math.PI
          // `turn * 2.4` through the pad settles 1-2 m wide of the line on a bend: a bend wants a raw stick of about
          // 0.16 (the pad's 0.12 dead zone, then its cubic, gamepad.ts `steerCurve`), which this asks only with metres
          // of error; in an outer lane that is the barrier (#712: 4,565, 4,665 and 5,390 m). `--hold` steers pure
          // pursuit's own wheel angle, atan(2 wheelbase sin(bearing) / lookahead), through the car's fade with speed
          // (living.rs `curve`) and the inverse of the pad's curve: it holds the outer lanes there within 0.1 m, but cuts
          // the R 300 m bend at 5,100-5,260 m by about 2 m. (A Stanley steer on the lane's line rang at ~0.1 s a frame.)
          if (HOLD) {
            const look = Math.hypot(aim.x - x, aim.z - z), wheel = Math.atan2(2 * 2.6 * Math.sin(turn), Math.max(look, 1))
            const r = Math.min(1.5, (v * 10) / MOTOR.top), fade = 1 / (1 + r * 1.15 + r * r * 0.55)
            const u = Math.max(-1, Math.min(1, wheel / (MOTOR.steer * fade)))
            let n = Math.abs(u)
            for (let k = 0; k < 6; k++) n -= (0.3 * n + 0.7 * n * n * n - Math.abs(u)) / (0.3 + 2.1 * n * n)
            pad.axes[0] = u === 0 ? 0 : Math.sign(u) * (0.12 + 0.88 * Math.max(0, Math.min(1, n)))
          } else pad.axes[0] = Math.max(-1, Math.min(1, turn * 2.4))
          const gas = v < target ? Math.min(1, (target - v) / 4 + 0.35) : 0, brake = v > target + 4 ? 0.5 : 0
          pad.buttons[7].value = gas; pad.buttons[7].pressed = gas > 0.5
          pad.buttons[6].value = brake; pad.buttons[6].pressed = brake > 0.5
          pad.timestamp = now
          if (now - lastLog >= 0.05) { lastLog = now; state.log.push([+now.toFixed(3), +at.s.toFixed(1), +at.lat.toFixed(2), +v.toFixed(1), +y.toFixed(2), +half.toFixed(1)]) }
          if (at.s >= to - 5) { state.done = true; pad.axes[0] = 0; pad.buttons[7].value = 0; return }
          if (v > 20) wasFast = true
          slowSince = wasFast && v < STALL_MS ? slowSince ?? now : null
          offSince = Math.abs(at.lat) > half + OFF + 6 || at.d > 60 ? offSince ?? now : null
          const why = slowSince !== null && now - slowSince >= STALL_S ? 'it stopped' : offSince !== null && now - offSince >= 0.6 ? 'it left the road' : null
          if (why) {
            const near = e.street?.cars?.(w.at[0], w.at[2], 150)?.reduce((m, c) => Math.min(m, Math.hypot(c.x - w.at[0], c.z - w.at[2]) / 10), Infinity)
            state.events.push({ kind: 'STOPPED', s: Math.round(at.s), lat: +at.lat.toFixed(1), why, y: +y.toFixed(1), near: Number.isFinite(near) ? Math.round(near) : null })
            if (state.respawns >= 80) { state.error = 'eighty set-downs: the road is not drivable'; state.done = true; return }
            busy = true
            void setDown(at.s + AHEAD, why).then(() => { busy = false; prevAt = null; v = target }).catch((err) => { state.error = String(err); state.done = true })
          }
        }
        void setDown(from, null).then(() => { busy = false; requestAnimationFrame(step) }).catch((err) => { state.error = String(err); state.done = true })
      }, { r: route, from, to, target: kmh / 3.6, LANE: LANE_M, AHEAD: RESPAWN_AHEAD_M, STALL_MS, STALL_S, OFF: OFF_LINE_M, MOTOR: DRIVE_MOTOR, OFFSET: laneOffset, HOLD: hold })
      // (Twelve times the drive's own time: this host's integrated GPU runs the world at about an eighth of real time at 1280x720.)
      const t0 = Date.now(), budget = ((to - from) / (kmh / 3.6)) * 12 * 1000 + 240_000
      let said = -1
      for (;;) {
        await page.waitForTimeout(2000)
        const st = await page.evaluate(() => { const d = globalThis.__introDrive; return { done: d.done, error: d.error, s: d.s, respawns: d.respawns, rows: d.log.length } })
        if (Math.floor(st.s / 1000) !== said) { said = Math.floor(st.s / 1000); console.log(`  ${Math.round(st.s)} m, ${st.respawns} set-downs, ${((Date.now() - t0) / 1000).toFixed(0)} s`) }
        if (st.error) { failures.push(`the drive stopped: ${st.error}`); break }
        if (st.done) break
        if (Date.now() - t0 > budget) { failures.push(`the drive did not finish in ${Math.round(budget / 1000)} s (at ${Math.round(st.s)} m)`); break }
      }
      const got = await page.evaluate(() => { const d = globalThis.__introDrive; d.done = true; return { log: d.log, events: d.events, maxV: d.maxV, respawns: d.respawns, wall: d.wall, clock: d.clock } })
      const log = got.log.map(([t, s, lat, v, y, half]) => ({ t, s, lat, v, y, half, road: roadAt.get(Math.round(s / SAMPLE_M)) ?? null }))
      const seconds = log.length ? log.at(-1).t - log[0].t : 0, moving = log.filter((r) => r.v > 20)
      const pace = got.wall > 0 ? +(got.clock / got.wall).toFixed(2) : 1
      drive = { schema: 'voxelwright.intro-route-drive/1', release: CHASE_ROUTE.release, kmh, from, to, laneOffset, seconds: +seconds.toFixed(1), pace, meanKmh: moving.length ? +(moving.reduce((a, r) => a + r.v, 0) / moving.length * 3.6).toFixed(0) : 0, maxKmh: +(got.maxV * 3.6).toFixed(0), respawns: got.respawns, events: got.events, log }
      writeFileSync(join(out, 'route-drive.json'), JSON.stringify(drive))
      console.log(`  drove ${Math.round((log.at(-1)?.s ?? from) - from)} m in ${seconds.toFixed(0)} s of the world's clock (it ran at ${pace} of real time): mean ${drive.meanKmh} km/h moving, max ${drive.maxKmh} km/h, ${got.respawns} set-downs`)
      // A drive that did not hold the speed asked says nothing of the road at that speed (the first full run held 72 km/h: its car's top).
      if (drive.meanKmh < kmh * 0.8) failures.push(`the drive held ${drive.meanKmh} km/h, not the ${kmh} km/h asked: its faults are not chase speed's`)
    }

    const flags = [...(sections.length ? surveyFaults(sections) : []), ...(drive ? driveFaults(drive.log, drive.events) : [])]
    const found = stretches(flags)
    writeFileSync(join(out, 'faults.json'), JSON.stringify({ schema: 'voxelwright.intro-route-faults/1', release: CHASE_ROUTE.release, from, to, kmh: drive ? kmh : null, stretches: found, flags }, null, 1))
    console.log(`faults: ${found.length} stretches (${flags.length} flags) -> ${join(out, 'faults.json')}`)
    for (const f of found) { const p = along(route, f.from); console.log(`  ${f.kind.padEnd(11)} ${String(Math.round(f.from)).padStart(5)}${f.to > f.from ? `-${Math.round(f.to)}` : ''} m  x ${Math.round(p.x * 10)} z ${Math.round(p.z * 10)}  lat ${f.lat}  ${f.value}  ${f.note}`) }
    if (has('shots')) console.log(`contact sheets: ${(await contactSheets(out, found)).join(' ')}`)
    if (errors.length) failures.push(`page errors: ${[...new Set(errors)].slice(0, 5).join(' | ')}`)
    if (has('guard') && found.length) failures.push(`${found.length} stretches of the chase's road are at fault`)
  } catch (err) { failures.push(String(err?.stack ?? err)) } finally {
    await browser.close().catch(() => {})
    back()
    site.stop()
  }
  for (const f of failures) console.error(`FAIL ${f}`)
  console.log(failures.length ? `sf-intro-route: ${failures.length} failed` : 'sf-intro-route: ok')
  process.exit(failures.length ? 1 : 0)
}
