// @ts-nocheck
// node engine/sf/sidewalk-crossings.ts --dist engine/dist-sf --reference /path/to/before --out end.json
// Derive the *same* approaches in both runs. A missing crossing cannot make
// the test easier by disappearing from the new window or from its paint.
import { readFileSync, writeFileSync } from 'node:fs'
import { parseArgs } from 'node:util'
import { read, stats } from './sidewalk-audit.ts'
import { streetCore, streetRecords } from './street-core.ts'

function sample(marks: NonSharedBuffer) {
  const words = new Int32Array(Uint8Array.from(marks).buffer), ends: number[][] = []
  if (words[0] !== 0x4b52414d || words.length !== 3 + 4 * words[1] + 5 * words[2]) throw Error('Invalid street painter')
  for (let i = 3 + 4 * words[1]; i < words.length; i += 5) {
    if (![4, 5].includes(words[i + 4] & 15)) continue
    const [x, z, u, v] = words.subarray(i, i + 4)
    ends.push([x, z, u, v], [u, v, x, z])
  }
  const { lidar } = JSON.parse(readFileSync(new URL('../bay/sf-squares.json', import.meta.url)))
  const windows = []
  // One dense crossing cluster per surveyed square, including diagonals,
  // wide intersections, traffic islands and arms with no surveyed kerb.
  for (const square of lidar) {
    const [e, n] = square.split('_').map(Number)
    const i = Math.round((e - 500) * 1e4), j = Math.round((4250 - n) * 1e4)
    const here = ends.filter(([x, z]) => x >= i && x < i + 1e4 && z > j - 1e4 && z <= j)
    if (!here.length) continue
    const bins = Object.groupBy(here, ([x, z]) => Math.floor(x / 500) + '_' + Math.floor(z / 500))
    const [x, z] = Object.values(bins).sort((a, b) => b.length - a.length)[0][0]
    windows.push({ square, x, z, ends: ends.filter(([a, b]) => Math.abs(x - a) < 520 && Math.abs(z - b) < 520) })
  }
  return windows
}

// Sample the actual road and walk on the crossing axis at 10 cm intervals.
// Stop before the midpoint of the crossing. An arm that traverses only
// concrete cannot certify a transition from asphalt and stays in the ledger.
function probe(api: WebAssembly.Exports, [x, z, a, b]: number[], pads) {
  const length = Math.hypot(x - a, z - b)
  if (length < 1) throw Error('Empty crossing')
  const dx = (x - a) / length, dz = (z - b) / length
  const at = (s: number, w = 0, detail = false) => read(api, x + dx * s + dz * w, z + dz * s - dx * w, detail)
  let best: number, last, road = false, walk = false, blocked = false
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
  const end = [x, z, a, b]
  if (best === undefined) return { end, reason: blocked ? 'occupied' : !road ? 'noRoad' : !walk ? 'noWalk' : 'noBank' }
  const s = best - 0.5
  const contact = (d: number) => at(s + d, 0, true).h
  const y = [-1.5, -0.5, 0.5, 1.5].map(contact)
  const lip = Math.abs(y[2] - y[1]) * 100
  const residual = y.every(Number.isFinite) ? Math.abs((y[2] - y[1]) - ((y[3] - y[2]) + (y[1] - y[0])) / 2) * 100 : undefined
  const clear = [-4, 0, 4].every(w => [4, 8].every(d => {
    const t = at(s + d, w)
    return t.walk && !t.occupied
  }))
  const hit = pads.map(([cx, cz, u, v]) => {
    const i = x + dx * s - cx, j = z + dz * s - cz
    return { dot: u * dz - v * dx, along: Math.abs(i * u + j * v), across: Math.abs(j * u - i * v) }
  }).filter((p: { dot: number; along: number; across: number }) => p.dot > 0.45 && p.along <= 12 && p.across <= 7)
    .sort((a, b: { along: number; across: number }) => a.along + a.across - b.along - b.across)[0]
  return { end, s, clear, hit, lip, residual }
}

function checkPad(api: WebAssembly.Exports, [x, z, u, v]) {
  const at = (s: number,d: number) => read(api, x + s * u - d * v, z + s * v + d * u)
  const a = at(0, -1.5), b = at(0, 1.5)
  const blocked = a.occupied || b.occupied || a.blocked || b.blocked
  const valid = Boolean(a.road && b.walk && !blocked)
  const panel = [-5, 0, 5].every(s => [3, 6, 8].every(d => {
    const p = at(s, d)
    return p.walk && !p.occupied
  }))
  return { x, z, u, v, valid, panel, blocked: !!blocked, lip: valid ? Math.abs(a.h - b.h) * 100 : undefined }
}

export function crossingAudit(dist: string, reference: string | undefined = dist) {
  const core = streetCore(dist), original = dist === reference ? core : streetCore(reference)
  if (original.identity.release !== core.identity.release) throw Error('Different source cities')
  const results = sample(original.marks).map(({ square, x, z, ends }) => {
    core.area(x, z, 730)
    const window = core.windowAt(x, z), records = streetRecords(window)
    const inside = ([a, b]) => Math.abs(a - x) < 580 && Math.abs(b - z) < 580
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
    residualMm: stats(usable.map(a => a.residual).filter(Number.isFinite)), clearLipMm: stats(clear.map(a => a.lip)),
    padLipMm: stats(pads.filter(p => p.valid).map(p => p.lip)),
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
