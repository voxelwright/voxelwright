// Personal SF records (#1455). The live scorer owns the chain, the delivery owns start/finish.
// The ghost is a drawing on the driver's map only. No actors, network, wall clock or player IDs.
import { snapToRoad } from './gps.ts'
import type { MapSystemOptions } from './minimap.ts'
import type { MapData } from './nav-data.ts'
import { save, type PrefStorage } from './save.ts'
import type { StreetStunts, StuntEngine } from './stunts.ts'

export interface StreetRecord {
  readonly street: string
  readonly bestCombo: number
  readonly longestDrift: number
  readonly biggestJump: number
}

export interface StreetRecords {
  /** Once, before the first update. Pass null to disconnect. */
  attach(engine: StuntEngine | null): void
  start(): void
  /** Before stuntHud.frame on every driving frame, including free roam. Units are seconds, cells and clockwise radians from north. */
  update(dt: number, x: number, y: number, z: number, heading: number, street: string): void
  finish(): void
  dismount(): void
  cancel(): void
  forgetRun(): void
  readonly running: boolean
  readonly bestSeconds: number
  readonly seconds: number
  readonly bestCombo: number
  readonly records: readonly StreetRecord[]
  mapLayer: NonNullable<MapSystemOptions['layer']>
}

const KEY = 'vw.street-records.v1'
const MAX_STREETS = 128 // Most recently banked streets, including a long chain before it banks.
const CELLS = 10 // per metre
const HZ = 5 // One point every 200 ms. At most one new point per play frame (dt <= 100 ms).
const LIMIT = 600 // seconds, up to 3,001 map poses including both ends
const MAX_CELLS = 2_000_000 // beyond the entire Bay map
const MAX_SPEED = 2500 // cells/s, same discontinuity threshold as the stunt scorer
const SLACK = 40 // cells, allow for a car length of solver/interpolation jitter
export type Ghost = { seconds: number; path: number[] } // triplets of x, z in cells and heading in degrees

/** A named road under the car, never a nearby address, destination or neighbourhood. */
export function streetNameAt(data: MapData | null | undefined, x: number, z: number): string {
  return data ? snapToRoad(data, x / CELLS, z / CELLS, 18)?.street ?? '' : ''
}

// MAP1 includes both 'COLUMBUS AVE' and 'Columbus Avenue'. Keep one short name as on the HUD.
const suffixes: Record<string, string> = {
  street: 'St', avenue: 'Ave', boulevard: 'Blvd', drive: 'Dr', road: 'Rd', lane: 'Ln',
  court: 'Ct', place: 'Pl', terrace: 'Ter', highway: 'Hwy', tunnel: 'Tunl', way: 'Way',
}
function nameOf(raw: string): string {
  if (typeof raw !== 'string' || raw.length > 64) return ''
  let name = raw.trim().replace(/ +/g, ' ')
  if (!/^[\p{L}\p{N} .’'\-]+$/u.test(name) || !/\p{L}/u.test(name) || /^\d+\b/.test(name)
    || /^(?:unknown|unnamed|unnamed road|unnamed street|san francisco|off road)$/i.test(name)) return ''
  if (name === name.toUpperCase()) {
    name = name.toLowerCase().replace(/\b[a-z]/g, c => c.toUpperCase())
  }
  return name.replace(/ ([a-z]+)$/i, (word, suffix: string) => {
    const key = suffix.toLowerCase()
    return Object.hasOwn(suffixes, key) ? ' ' + suffixes[key] : word
  })
}

const withinMap = (v: number) => Number.isFinite(v) && Math.abs(v) <= MAX_CELLS
const metres = (n: number) => Math.round(n * 10) / 10
const turn = (angle: number) => Math.atan2(Math.sin(angle), Math.cos(angle))

export function discontinuousDrive(dx: number, dy: number, dz: number, dt: number) {
  return Math.hypot(dx, dy, dz) > MAX_SPEED * dt + SLACK
}

export function validGhost(g: Ghost | null | undefined): g is Ghost {
  if (!g || !Number.isFinite(g.seconds) || g.seconds < 1 || g.seconds > LIMIT || !Array.isArray(g.path)) return false
  const p = g.path
  if (p.length !== (Math.ceil(g.seconds * HZ) + 1) * 3) return false
  for (let i = 0; i < p.length; i += 3) {
    if (!Number.isInteger(p[i]) || !withinMap(p[i]) || !Number.isInteger(p[i + 1]) || !withinMap(p[i + 1])
      || !Number.isInteger(p[i + 2]) || Math.abs(p[i + 2]) > 180) return false
    const interval = Math.min(1 / HZ, g.seconds - (i / 3 - 1) / HZ)
    if (i && discontinuousDrive(p[i] - p[i - 3], 0, p[i + 1] - p[i - 2], interval)) return false
  }
  // A stationary or empty start/finish pair is never a record.
  return Math.hypot(p.at(-3)! - p[0], p.at(-2)! - p[1]) >= 10 * CELLS
}

/** One simulation clock for deliveries and street dares. Only record accepted
 * driving frames. A teleport, stale time step or impossible pose invalidates the run. */
export function streetTrace() {
  let seconds = 0
  let path: number[] = []
  let px = NaN, py = 0, pz = 0, yaw = 0

  function sample(x: number, z: number, heading: number, into = path) {
    into.push(Math.round(x), Math.round(z), Math.round(turn(heading) * 180 / Math.PI))
  }
  const finishTime = () => Math.round(seconds * 1000) / 1000
  function complete(points: number[], end: number): Ghost | null {
    if (end <= LIMIT && points.length < (Math.ceil(end * HZ) + 1) * 3) sample(px, pz, yaw, points)
    const candidate = { seconds: end, path: points }
    return validGhost(candidate) ? candidate : null
  }

  return {
    get seconds() { return seconds },
    reset() { seconds = 0; path = []; px = NaN },
    // A rolling start has a known position at time zero, between reports.
    begin(x: number, y: number, z: number, heading: number) {
      seconds = 0; path = []
      px = x; py = y; pz = z; yaw = heading
      sample(x, z, heading)
    },
    dismount() { px = NaN },
    update(dt: number, x: number, y: number, z: number, heading: number, running = true) {
      if (!(dt > 0 && dt <= 0.1) || !withinMap(x) || !withinMap(y) || !withinMap(z) || !Number.isFinite(heading)
        || (Number.isFinite(px) && discontinuousDrive(x - px, y - py, z - pz, dt))) {
        return false
      }
      if (running) {
        const before = seconds
        seconds += dt
        if (seconds <= LIMIT) {
          if (!path.length) sample(x, z, heading)
          const tick = path.length / (3 * HZ)
          if (tick <= seconds) {
            const t = (tick - before) / dt
            sample(px + (x - px) * t, pz + (z - pz) * t, yaw + turn(heading - yaw) * t)
          }
        }
      }
      px = x; py = y; pz = z; yaw = heading
      return true
    },
    // Another slide can beat the first one before the combo banks. Keep
    // the exact endpoint without adding it to the running 5 Hz samples.
    snapshot() { return complete(path.slice(), finishTime()) },
    finish() {
      seconds = finishTime()
      const candidate = complete(path, seconds)
      path = []
      return candidate
    },
    paint(ctx: CanvasRenderingContext2D, map: Parameters<StreetRecords['mapLayer']>[1], ghost: Ghost, dare = false) {
      // Accumulated frame fractions can undershoot the recorded millisecond by a few ulps.
      if (seconds === 0 || seconds + 1e-9 >= ghost.seconds) return
      const k = Math.floor(seconds * HZ), i = 3 * k, p = ghost.path
      const t = (seconds - k / HZ) / (Math.min(ghost.seconds, (k + 1) / HZ) - k / HZ)
      const x = (p[i] + (p[i + 3] - p[i]) * t) / CELLS
      const z = (p[i + 1] + (p[i + 4] - p[i + 1]) * t) / CELLS
      const heading = (p[i + 2] + ((p[i + 5] - p[i + 2] + 540) % 360 - 180) * t) * Math.PI / 180
      drawGhost(ctx, map, x, z, heading, px / CELLS, pz / CELLS, dare)
    },
  }
}

function readBook(raw: string | null) {
  const streets = new Map<string, StreetRecord>()
  let ghost: Ghost | null = null, reset = 0
  if (raw && raw.length <= 100_000) {
    try {
      const data = JSON.parse(raw)
      if (Number.isSafeInteger(data?.reset) && data.reset > 0) reset = data.reset
      if (validGhost(data?.ghost)) ghost = { seconds: data.ghost.seconds, path: data.ghost.path }
      if (Array.isArray(data?.records)) for (const r of data.records.slice(-MAX_STREETS)) {
        const street = nameOf(r?.street)
        if (!street || !Number.isSafeInteger(r.bestCombo) || r.bestCombo < 0
          || !Number.isFinite(r.longestDrift) || r.longestDrift < 0 || r.longestDrift > MAX_CELLS
          || !Number.isFinite(r.biggestJump) || r.biggestJump < 0 || r.biggestJump > MAX_CELLS) continue
        streets.set(street, { street, bestCombo: r.bestCombo, longestDrift: r.longestDrift, biggestJump: r.biggestJump })
      }
    } catch { /* Damaged JSON is an empty local history. */ }
  }
  return { streets, ghost, reset }
}

function remember(to: Map<string, StreetRecord>, record: StreetRecord) {
  to.delete(record.street)
  if (to.size >= MAX_STREETS) to.delete(to.keys().next().value!)
  to.set(record.street, record)
}

function addBest(streets: Map<string, StreetRecord>, r: StreetRecord, old = streets.get(r.street)) {
  remember(streets, {
    street: r.street, bestCombo: Math.max(old?.bestCombo ?? 0, r.bestCombo),
    longestDrift: Math.max(old?.longestDrift ?? 0, r.longestDrift),
    biggestJump: Math.max(old?.biggestJump ?? 0, r.biggestJump),
  })
}

const encodeBook = (streets: Map<string, StreetRecord>, ghost: Ghost | null, reset: number) =>
  JSON.stringify({ records: [...streets.values()], ghost, reset })

function mergeBooks(older: string, newer: string) {
  const a = readBook(older), b = readBook(newer)
  // Keep the old table until all comparisons finish. Inserting a new
  // street into a full book can evict one that is about to be compared.
  const combined = new Map(a.streets)
  for (const r of b.streets.values()) addBest(combined, r, a.streets.get(r.street))
  // Only a deliberate reset can discard an otherwise faster trace.
  const useA = a.reset > b.reset || (a.reset === b.reset && a.ghost && (!b.ghost || a.ghost.seconds < b.ghost.seconds))
  return encodeBook(combined, useA ? a.ghost : b.ghost, Math.max(a.reset, b.reset))
}

export function createStreetRecords(
  onBank?: (record: StreetRecord | null, score: number, bank: readonly StreetRecord[]) => void,
  prefs: Pick<PrefStorage, 'getItem' | 'setItem' | 'reconcile'> = save.prefs,
): StreetRecords {
  prefs.reconcile?.(KEY, mergeBooks)
  let { streets, ghost, reset } = readBook(null)
  const pending = new Map<string, StreetRecord>()
  let engine: StuntEngine | null = null
  let nextStreet: string | null = null
  let lastAward = ''
  let running = false, bestCombo = 0
  const trace = streetTrace()

  // Read only the bounded, validated values we created. Neither a load nor a retry replays a reward.
  // Save can adopt a different tab's record after this controller opens.
  // Reload before merging a bank or comparing times. Pending stunts and
  // the run in flight stay local, and an explicit reset stays reset.
  let loaded: string | null = null
  function refresh() {
    const raw = prefs.getItem(KEY)
    if (raw === loaded) return
    loaded = raw
    const book = readBook(raw)
    streets = book.streets
    ghost = book.ghost
    reset = book.reset
  }
  refresh()
  function persist() {
    const raw = encodeBook(streets, ghost, reset)
    prefs.setItem(KEY, raw)
    loaded = raw
  }

  const sink: StreetStunts = {
    sample() {
      const street = nextStreet
      nextStreet = null
      return street
    },
    award(raw, kind, distance) {
      lastAward = nameOf(raw)
      if (!lastAward || (kind !== 'drift' && kind !== 'air')) return
      const prev = pending.get(lastAward)
      remember(pending, {
        street: lastAward, bestCombo: 0,
        longestDrift: Math.max(prev?.longestDrift ?? 0, kind === 'drift' ? metres(distance) : 0),
        biggestJump: Math.max(prev?.biggestJump ?? 0, kind === 'air' ? metres(distance) : 0),
      })
    },
    settle(score) {
      // Distances stay where the slide ended or the wheels landed. Attribute the combo once,
      // where the last stunt scored, even if the car turns a corner during the grace period.
      const street = lastAward
      lastAward = ''
      if (score > 0) {
        refresh()
        if (street) remember(pending, {
          street, bestCombo: score, longestDrift: pending.get(street)?.longestDrift ?? 0,
          biggestJump: pending.get(street)?.biggestJump ?? 0,
        })
        for (const r of pending.values()) addBest(streets, r)
        if (pending.size) persist()
      }
      const bank = score > 0 && onBank ? [...pending.values()] : []
      pending.clear()
      if (score > 0 && street && running) bestCombo = Math.max(bestCombo, score)
      if (bank.length) onBank?.(street ? streets.get(street)! : null, score, bank)
    },
  }

  function cancel() {
    running = false
    bestCombo = 0
    trace.reset()
    nextStreet = null
    engine?.resetSession()
  }

  return {
    attach(core) {
      if (engine === core) return
      if (engine) { cancel(); engine.setStreetStunts(null) }
      engine = core
      core?.setStreetStunts(sink)
    },
    start() { cancel(); refresh(); running = true },
    dismount() {
      // The global stunt HUD still has to bank a clean ordinary dismount.
      // Only the location-specific prizes require a timed bank.
      if (running) return cancel()
      pending.clear()
      lastAward = ''
      nextStreet = null
      trace.dismount()
    },
    update(dt, x, y, z, heading, street) {
      if (dt === 0) return // paused
      if (!trace.update(dt, x, y, z, heading, running)) cancel()
      else nextStreet = street
    },
    finish() {
      if (!running) return
      running = false
      refresh()
      const candidate = trace.finish()
      if (candidate && (!ghost || candidate.seconds < ghost.seconds)) { ghost = candidate; persist() }
      engine?.resetSession()
    },
    cancel,
    forgetRun() { cancel(); refresh(); reset++; ghost = null; persist() },
    get running() { return running },
    get seconds() { return trace.seconds },
    get bestSeconds() { refresh(); return ghost?.seconds ?? 0 },
    get bestCombo() { return bestCombo },
    get records() { refresh(); return [...streets.values()].reverse() },
    mapLayer(ctx, map) {
      if (running) refresh()
      if (running && ghost) trace.paint(ctx, map, ghost)
    },
  }
}

// Dashed gold ring stays visible around the player's solid 7.6 px disc when neck and neck.
// Beyond the map, the arrow points towards the rival instead of showing its own heading.
function drawGhost(ctx: CanvasRenderingContext2D, map: Parameters<StreetRecords['mapLayer']>[1],
  x: number, z: number, heading: number, playerX: number, playerZ: number, dare: boolean) {
  const p = map.project(x, z)
  const player = dare && map.project(playerX, playerZ)
  const compact = dare && map.width < 150
  // The driving map looks ahead. Its own pointer sits below the centre.
  const tied = p && player && Math.hypot(p[0] - player[0], p[1] - player[1]) < 12
  const w = map.width / 2, h = map.height / 2, pad = 15
  if (w < 40 || h <= pad) return
  let dx = p ? p[0] - w : 0, dy = p ? p[1] - h : 0
  let angle = heading - map.yaw
  if (!p || Math.abs(dx) > w - pad || Math.abs(dy) > h - pad) {
    angle = Math.atan2(x - playerX, playerZ - z) - map.yaw
    dx = Math.sin(angle)
    dy = -Math.cos(angle)
    const scale = Math.min((w - pad) / Math.abs(dx), (h - pad) / Math.abs(dy))
    dx *= scale
    dy *= scale
  }
  let cx = w + dx, cy = h + dy
  // Keep the two discs apart even when both point due north at the top edge.
  const nx = cx - map.northX, ny = cy - map.northY
  if (Math.hypot(nx, ny) < 21) {
    if (map.northY < pad || map.northY > map.height - pad) cy = map.northY + Math.sign(ny) * Math.sqrt(441 - nx * nx)
    else cx = map.northX + Math.sign(nx) * Math.sqrt(441 - ny * ny)
  }
  ctx.save()
  ctx.beginPath()
  // A tie on the small driving map needs just a gold halo. Let the
  // player's own arrow show through instead of stacking both pointers.
  if (tied) [cx, cy] = player
  ctx.arc(cx, cy, tied ? (compact ? 11 : 12) : compact ? 9 : 10.5, 0, 2 * Math.PI)
  if (!tied) {
    ctx.fillStyle = 'rgba(16,21,25,0.72)'
    ctx.fill()
  }
  ctx.strokeStyle = '#101519'
  ctx.lineWidth = 3.5
  ctx.stroke()
  ctx.setLineDash([5, 3.25])
  ctx.strokeStyle = '#ffd25a'
  ctx.lineWidth = 2
  ctx.stroke()
  ctx.setLineDash([])
  if (tied && compact) { ctx.restore(); return }
  if (!tied) {
    ctx.save()
    ctx.translate(cx, cy)
    ctx.rotate(angle)
    ctx.beginPath()
    ctx.moveTo(0, -7)
    ctx.lineTo(5.5, 5)
    ctx.lineTo(0, 2)
    ctx.lineTo(-5.5, 5)
    ctx.closePath()
    ctx.fillStyle = '#ffd25a'
    ctx.fill()
    ctx.restore()
  }
  // Prefer the side away from the player's centre marker, flipping inwards at the rim.
  const right = cx < 38 || (cx + 38 <= map.width && dx > -8 && Math.hypot(nx + 24, ny) >= 18)
  const tx = cx + (right ? 24 : -24)
  ctx.beginPath()
  ctx.roundRect(tx - 10, cy - 7, 20, 14, 4)
  ctx.fillStyle = '#101519'
  ctx.fill()
  map.label('PB', tx, cy + 0.5)
  ctx.restore()
}
