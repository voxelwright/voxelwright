// Inspect the streets *around* every test point, including ramps, median
// noses, short returns and unmeasured edges. Never select on the resulting
// width, grade, or on whether a point is still paved after a change.
// node engine/sf/sidewalk-network.ts --reference BEFORE --dist AFTER --set SWEEP.json --out FILE
import { readFileSync, writeFileSync } from 'node:fs'
import { parseArgs } from 'node:util'
import { read, stats, type Stats } from './sidewalk-audit.ts'
import type { Sweep } from './sidewalk-sweep.ts'
import { sites, streetCore, streetRecords, type StreetCamera, type StreetCore, type StreetIdentity, type StreetRecord } from './street-core.ts'

/** A place to measure the streets around: the first two numbers of its bank. */
export interface Neighbourhood { name: string; bank: [x: number, z: number, ...rest: number[]] }
/** The worst of one kind: where it was, on which stretch of curb, how far along (`s`) and across (`d`) it. */
interface Worst { value: number; name: string; x: number; z: number; segment: StreetRecord; s: number; d: number; pad: boolean }

/** What one build gave. */
interface Measured { identity: StreetIdentity; counts: Record<string, number>; distributions: Record<string, Stats>; failures: Record<string, number>; worst: Record<string, Worst> }

export function neighbourhoods(set: string): Neighbourhood[] {
  const extra: StreetCamera[] = JSON.parse(readFileSync(new URL('./sidewalk-extra.json', import.meta.url)) as Buffer & string)
  const held: Partial<Sweep> = JSON.parse(readFileSync(set) as Buffer & string)
  if (!held.selected?.length) throw Error('Expected a frozen sidewalk sweep')
  return (sites as Neighbourhood[]).concat(extra.map(({ name, at }) => ({ name, bank: [at[0] * 10, at[2] * 10] })), held.selected)
}

// Sample both builds on identical world-space axes, including where a
// flared return has moved the curb. Count failed probes separately, never
// fill their heights with zero. The dense route audit follows the *built*
// curb and measures clear passage, which these fixed stations cannot do.
function measurements(core: StreetCore) {
  const series: Record<string, number[]> = {}, worst: Record<string, Worst> = {}, failures: Record<string, number> = {}
  const counts = { missingAt90: 0, occupiedAt90: 0, asphaltAt90: 0, grassAt90: 0, breaks: 0, breaksDm: 0, pads: 0, continuous120: 0, continuous90: 0, over25OnStairs: 0 }
  function station(name: string, segment: StreetRecord, s: number, x: number, z: number, pad: boolean) {
    const [, , u, v, , , width] = segment
    const at = (d: number, along = 0) => read(core.api, x - v * d + u * along, z + u * d + v * along)
    const sample = (key: string, value: number, d: number, limit?: number) => {
      if (!Number.isFinite(value)) throw Error('Non-finite ' + key)
      ;(series[key] ??= []).push(value)
      if (value > limit!) failures[key] = (failures[key] ?? 0) + 1 // (with no limit this is never true)
      if (!worst[key] || worst[key].value < value) worst[key] = { value, name, x, z, segment, s, d, pad }
    }
    const first = at(9), lip = at(2), lane = at(-2)
    if (!first.walk) counts.missingAt90++
    if (first.blocked || first.occupied) counts.occupiedAt90++
    if (first.road) counts.asphaltAt90++
    if (first.grass) counts.grassAt90++
    if (pad) counts.pads++
    if (lane.road && lip.walk && lane.h !== undefined && lip.h !== undefined) {
      const mm = 100 * (lip.h - lane.h)
      sample('allRiseMm', mm, 2)
      if (!pad) sample('revealErrorMm', Math.abs(mm - 100), 2, 25)
    }
    if (first.walk && first.h !== undefined) {
      const a = at(9, -10), b = at(9, 10), next = at(9, 1)
      if ([a, b, next].every(q => q.walk && q.h !== undefined)) {
        sample('gradeResidualMm', Math.abs(next.h! - first.h - (b.h! - a.h!) / 20) * 100, 9, 10) // all three have a height: the line above
      }
    }
    // Keep the broad search, including rear paths, stairs and the other
    // side of a planting strip. Also score the first 1.5 m of each route.
    // Do not jump past a void to claim usable width. A centre can lie on
    // the asphalt side of a rasterised curb at the first 10 cm sample.
    let previous = 0, connected = true
    const trail: number[] = []
    // The survey's width, or 4.8 m of search if absent. Include both
    // edges of any gap, even if it turns out to be a planted median.
    for (let d = 1; d <= (width || 48); d++) {
      const q = d === 9 ? first : d === 2 ? lip : at(d)
      if (q.blocked) break
      if (d > 1 && (!q.walk || q.occupied)) connected = false
      if (connected && d === 9) counts.continuous90++
      if (connected && d === 12) counts.continuous120++
      if (q.walk) {
        if (previous && d > previous + 1) {
          counts.breaks++
          counts.breaksDm += d - previous - 1
        }
        previous = d
      }
      if (!q.walk || q.h === undefined) {
        trail.length = 0
        continue
      }
      const inner = connected && d <= 15
      if (trail.length) {
        const step = Math.abs(q.h - trail.at(-1)!) * 100
        sample('lateralStepMm', step, d, 25)
        if (inner) sample('innerStepMm', step, d, 25)
        if (step > 25) {
          const ptr = core.api.bay_street_probe(Math.floor(x - v * d), Math.floor(z + u * d))
          if ((new Int32Array(core.api.memory.buffer, ptr, 1)[0] & 71) === 65) counts.over25OnStairs++
        }
      }
      if (trail.length >= 10) {
        const fall = Math.abs(q.h - trail.at(-10)!) * 10
        sample('crossfallPct', fall, d, 8)
        if (inner && !pad) sample('innerCrossfallPct', fall, d, 4)
      }
      trail.push(q.h)
    }
  }
  function finish(): Measured {
    const distributions = Object.fromEntries(Object.entries(series).map(([k, v]) => [k, stats(v)]))
    return { identity: core.identity, counts, distributions, failures, worst }
  }
  return { core, station, finish }
}

export function compare(reference: string, dist: string, set: string) {
  const areas = neighbourhoods(set)
  const before = measurements(streetCore(reference)), after = measurements(streetCore(dist))
  const { release } = before.core.identity
  if (after.core.identity.release !== release || (JSON.parse(readFileSync(set) as Buffer & string) as Sweep).reference.release !== release) {
    throw Error('Different source cities')
  }
  const seen = new Set<string>()
  for (const { name, bank: [bx, bz] } of areas) {
    const x = Math.floor(bx), z = Math.floor(bz)
    const windows = [before, after].map(({ core }) => {
      core.area(x, z, 650)
      return streetRecords(core.windowAt(x, z))
    })
    // The two builds share the same crossing and driveway exclusions.
    // A flush access panel has no grade transition.
    const cuts = windows[1].filter(r => !r[4] && r[6] >= -1)
    for (const edge of windows[0]) {
      const [px, pz, u, v, length] = edge
      const t = (x - px) * u + (z - pz) * v
      // First station 50 cm from the start. Clip segments which extend
      // past the loaded region, then deduplicate overlapping windows.
      const start = Math.max(0, Math.ceil((t - 575) / 10))
      for (let s = start * 10 + 5; s <= Math.min(length, t + 570); s += 10) {
        const a = px + u * s, b = pz + v * s
        if ((a - x) ** 2 + (b - z) ** 2 > 570 ** 2) continue
        const key = Math.round(a * 10) + ',' + Math.round(b * 10)
        if (seen.has(key)) continue
        seen.add(key)
        // A driveway flare and a crossing ramp are intentional drops.
        // Exclude them from the 10 cm reveal rule only, in BOTH builds.
        const pad = cuts.some(([cx, cz, , , , , drive]) => (cx - a) ** 2 + (cz - b) ** 2 < (Math.max(8, drive) + 17) ** 2)
        before.station(name, edge, s, a, b, pad)
        after.station(name, edge, s, a, b, pad)
      }
    }
  }
  if (!seen.size) throw Error('No survey stations')
  return { areas: areas.length, stations: seen.size, before: before.finish(), after: after.finish() }
}

if (import.meta.main) {
  const { values } = parseArgs({ options: {
    dist: { type: 'string' }, reference: { type: 'string' },
    set: { type: 'string' }, out: { type: 'string' },
  } })
  if (!values.reference || !values.dist || !values.set || !values.out) throw Error('Supply --reference, --dist, --set and --out')
  const results = compare(values.reference, values.dist, values.set)
  console.log(results.areas, 'areas,', results.stations, 'survey stations')
  for (const key of ['before', 'after'] as const) {
    console.log(key, results[key].counts, results[key].failures)
    console.table(results[key].distributions)
  }
  writeFileSync(values.out, JSON.stringify(results, null, 2) + '\n')
}
