/// <reference lib="es2024.object" />
// node engine/sf/sidewalk-crossings.ts --dist engine/dist-sf --reference /path/to/before --out end.json
// Derive the *same* approaches in both runs. A missing crossing cannot make
// the test easier by disappearing from the new window or from its paint.
import { readFileSync, writeFileSync } from 'node:fs'
import { parseArgs } from 'node:util'
import { read, stats, type Contact, type FootCore } from './sidewalk-audit.ts'
import type { FiniteOnly } from './shapes.ts'
import { streetCore, streetRecords, type StreetRecord } from './street-core.ts'

/** One end of a crossing, then its other end. */
type End = [x: number, z: number, a: number, b: number]
/** A dense cluster of crossings: the one square of the survey it is in, a point of it, and every end near. */
interface CrossingWindow { square: string; x: number; z: number; ends: End[] }
/** An end no step from road to walk was found at, and why. */
interface MissedArm { end: End; reason: 'occupied' | 'noRoad' | 'noWalk' | 'noBank' }
interface Arm {
  end: End
  reason?: undefined
  /** Where along the crossing the road meets the walk, from its end. */
  s: number
  /** Whether a wheelchair's width behind it is free. */
  clear: boolean
  /** The ramp there, if any: how it faces the crossing, and how far off it is. */
  hit: { dot: number; along: number; across: number } | undefined
  /** Millimetres. */
  lip: number
  residual: number | undefined
}

function sample(marks: Uint8Array): CrossingWindow[] {
  const words = new Int32Array(Uint8Array.from(marks).buffer), ends: End[] = []
  if (words[0] !== 0x4b52414d || words.length !== 3 + 4 * words[1] + 5 * words[2]) throw Error('Invalid street painter')
  for (let i = 3 + 4 * words[1]; i < words.length; i += 5) {
    if (![4, 5].includes(words[i + 4] & 15)) continue
    const [x, z, u, v] = words.subarray(i, i + 4)
    ends.push([x, z, u, v], [u, v, x, z])
  }
  const { lidar }: { lidar: string[] } = JSON.parse(readFileSync(new URL('../bay/sf-squares.json', import.meta.url)) as Buffer & string)
  const windows: CrossingWindow[] = []
  // One dense crossing cluster per surveyed square, including diagonals,
  // wide intersections, traffic islands and arms with no surveyed kerb.
  for (const square of lidar) {
    const [e, n] = square.split('_').map(Number)
    const i = Math.round((e - 500) * 1e4), j = Math.round((4250 - n) * 1e4)
    const here = ends.filter(([x, z]) => x >= i && x < i + 1e4 && z > j - 1e4 && z <= j)
    if (!here.length) continue
    const bins = Object.groupBy(here, ([x, z]) => Math.floor(x / 500) + '_' + Math.floor(z / 500))
    const [x, z] = (Object.values(bins) as End[][]).sort((a, b) => b.length - a.length)[0][0] // it makes no empty bin
    windows.push({ square, x, z, ends: ends.filter(([a, b]) => Math.abs(x - a) < 520 && Math.abs(z - b) < 520) })
  }
  return windows
}

// Sample the actual road and walk on the crossing axis at 10 cm intervals.
// Stop before the midpoint of the crossing. An arm that traverses only
// concrete cannot certify a transition from asphalt and stays in the ledger.
function probe(api: FootCore, [x, z, a, b]: End, pads: StreetRecord[]): Arm | MissedArm {
  const length = Math.hypot(x - a, z - b)
  if (length < 1) throw Error('Empty crossing')
  const dx = (x - a) / length, dz = (z - b) / length
  const at = (s: number, w = 0, detail = false) => read(api, x + dx * s + dz * w, z + dz * s - dx * w, detail)
  let best: number | undefined, last: Contact | undefined, road = false, walk = false, blocked = false
  for (let s = -Math.floor(Math.min(62, 0.46 * length)); s <= 52; s++) {
    const here = at(s)
    if (here.road) road = true
    if (here.walk) walk = true
    if (last?.road && here.walk && at(s - 4).road && at(s + 5).walk) {
      const group = [last, here, at(s - 3), at(s + 3), at(s + 6)]
      if (group.some(p => p.occupied || p.blocked)) blocked = true
      else if (best === undefined || Math.abs(s) < Math.abs(best)) best = s
    }
    last = here
  }
  const end: End = [x, z, a, b]
  if (best === undefined) return { end, reason: blocked ? 'occupied' : !road ? 'noRoad' : !walk ? 'noWalk' : 'noBank' }
  const s = best - 0.5
  const contact = (d: number) => at(s + d, 0, true).h
  const y = [-1.5, -0.5, 0.5, 1.5].map(contact)
  const lip = Math.abs(y[2]! - y[1]!) * 100 // the cells each side of `best`, both seen to be free
  const residual = y.every(Number.isFinite as FiniteOnly) ? Math.abs((y[2] - y[1]) - ((y[3] - y[2]) + (y[1] - y[0])) / 2) * 100 : undefined
  const clear = [-4, 0, 4].every(w => [4, 8].every(d => {
    const t = at(s + d, w)
    return t.walk && !t.occupied
  }))
  const hit = pads.map(([cx, cz, u, v]) => {
    const i = x + dx * s - cx, j = z + dz * s - cz
    return { dot: u * dz - v * dx, along: Math.abs(i * u + j * v), across: Math.abs(j * u - i * v) }
  }).filter((p) => p.dot > 0.45 && p.along <= 12 && p.across <= 7)
    .sort((a, b) => a.along + a.across - b.along - b.across)[0]
  return { end, s, clear, hit, lip, residual }
}

function checkPad(api: FootCore, [x, z, u, v]: StreetRecord) {
  const at = (s: number, d: number) => read(api, x + s * u - d * v, z + s * v + d * u)
  const a = at(0, -1.5), b = at(0, 1.5)
  const blocked = a.occupied || b.occupied || a.blocked || b.blocked
  const valid = Boolean(a.road && b.walk && !blocked)
  const panel = [-5, 0, 5].every(s => [3, 6, 8].every(d => {
    const p = at(s, d)
    return p.walk && !p.occupied
  }))
  return { x, z, u, v, valid, panel, blocked: !!blocked, lip: valid ? Math.abs(a.h! - b.h!) * 100 : undefined } // (valid: neither is occupied)
}

export function crossingAudit(dist: string, reference: string | undefined = dist) {
  const core = streetCore(dist), original = dist === reference ? core : streetCore(reference)
  if (original.identity.release !== core.identity.release) throw Error('Different source cities')
  const results = sample(original.marks).map(({ square, x, z, ends }) => {
    core.area(x, z, 730)
    const window = core.windowAt(x, z), records = streetRecords(window)
    const inside = ([a, b]: StreetRecord) => Math.abs(a - x) < 580 && Math.abs(b - z) < 580
    const pads = records.filter(r => !r[4] && !r[6] && inside(r))
    const drives = records.filter(r => !r[4] && r[6] > 0 && inside(r))
    return { square, x, z, words: window.length, edges: records.filter(r => r[4] > 0).length,
      arms: ends.map(end => probe(core.api, end, pads)), pads: pads.map(p => checkPad(core.api, p)),
      drives: drives.map(p => checkPad(core.api, p)) }
  })
  const arms = results.flatMap(r => r.arms), pads = results.flatMap(r => r.pads), drives = results.flatMap(r => r.drives)
  const usable = arms.filter(a => !a.reason), clear = usable.filter(a => a.clear)
  const count = {
    windows: results.length, withPads: results.filter(r => r.pads.length).length, emptyPackets: results.filter(r => !r.words).length,
    arms: arms.length, ...Object.fromEntries(['noRoad', 'noWalk', 'noBank', 'occupied'].map(k => [k, arms.filter(a => a.reason === k).length])),
    usable: usable.length, matched: usable.filter(a => a.hit).length, clear: clear.length,
    clearMatched: clear.filter(a => a.hit).length, over25Mm: usable.filter(a => a.lip > 25).length,
    pads: pads.length, backed: pads.filter(p => p.valid).length, clearPanels: pads.filter(p => p.panel).length,
    drives: drives.length, backedDrives: drives.filter(p => p.valid).length,
  }
  const metrics = {
    packetWords: stats(results.map(r => r.words)), bankLipMm: stats(usable.map(a => a.lip)),
    residualMm: stats(usable.map(a => a.residual).filter(Number.isFinite as FiniteOnly)), clearLipMm: stats(clear.map(a => a.lip)),
    padLipMm: stats(pads.filter(p => p.valid).map(p => p.lip!)), // (a valid one has its lip)
  }
  return { reference: original.identity, identity: core.identity, count, metrics, results }
}

if (import.meta.main) {
  const { values } = parseArgs({ options: { dist: { type: 'string' }, reference: { type: 'string' }, out: { type: 'string' } } })
  if (!values.dist || !values.out) throw Error('Supply --dist and --out')
  const data = crossingAudit(values.dist, values.reference)
  console.log(data.count)
  console.table(data.metrics)
  writeFileSync(values.out, JSON.stringify(data) + '\n')
}
