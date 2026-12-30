// Verify the full frame set before scoring. The older renderer gave a
// different answer to a ray and a foot at the very same spot on the hill.
import { deepStrictEqual, ok } from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { stats } from './sidewalk-audit.ts'
import type { StreetFrameRecord } from './sidewalk-views.ts'
import { bundleDigest, cameras, digest, sites, streetCore, type StreetCamera } from './street-core.ts'

const { values } = parseArgs({ options: {
  dist: { type: 'string' }, frames: { type: 'string' }, out: { type: 'string' }, guard: { type: 'boolean' },
} })
const { dist, frames, out } = values
if (!dist || !frames || !out) throw Error('Supply --dist, --frames and --out')
const { identity } = streetCore(dist)
identity.bundle = bundleDigest(dist)
const read = (file: URL | string) => JSON.parse(readFileSync(file) as Buffer & string)
type Free = StreetFrameRecord['contact']['freeWorst']
const series: Record<string, number[]> = { all: [], clear: [], main: [], held: [], extra: [], dividers: [] }
const counts: Record<string, number> = {}, views: { name: string; all: number; clear: number; worst: Free }[] = []
const held = new Set(sites.filter((s) => s.held).map((s) => s.name))
let worst: NonNullable<Free> & { name: string } | null = null
for (const group of ['main', 'extra', 'dividers']) {
  const folder = group === 'main' ? frames : frames + '-' + group
  const list: StreetCamera[] = group === 'main' ? cameras : read(new URL('./sidewalk-' + group + '.json', import.meta.url))
  for (const shot of list) {
    const file = join(folder, shot.name), f: StreetFrameRecord = read(file + '.json')
    const { info, contact: c } = f
    deepStrictEqual(f.identity, identity, 'Different page or assets at ' + file)
    deepStrictEqual(f.shot, shot, 'Changed pose at ' + file)
    ok(f.settled && f.quality === 'high' && !f.performance && info.scale === 1 && info.width === 1920 &&
      info.height === 1080 && info.release === identity.release && !info.tilesFailed && !info.farFailed &&
      !info.wanted && !info.stale && !info.undrawn && !info.spoiled && !info.settling, 'Invalid frame at ' + file)
    ok(f.png === digest(readFileSync(file + '.png')), 'Image changed at ' + file)
    ok(c.freeErrors.length + c.counts.blocked === c.errors.length, 'Lost contact samples at ' + file)
    for (const [k, n] of Object.entries(c.counts)) counts[k] = (counts[k] ?? 0) + n
    series.all.push(...c.errors)
    series.clear.push(...c.freeErrors)
    series[group].push(...c.freeErrors)
    if (group === 'main' && held.has(shot.name.split('-')[0])) series.held.push(...c.freeErrors)
    if (c.freeWorst && (!worst || c.freeWorst.mm > worst.mm)) worst = { name: shot.name, ...c.freeWorst }
    views.push({ name: shot.name, all: c.errors.length, clear: c.freeErrors.length, worst: c.freeWorst })
  }
}

const mm = Object.fromEntries(Object.entries(series).map(([k, a]) => [k, stats(a)]))
for (const limit of [12.5, 25, 50, 100]) counts['over' + limit + 'mm'] = series.clear.filter(x => x > limit).length
console.table(mm)
console.log(counts, worst)
writeFileSync(out, JSON.stringify({ identity, mm, counts, worst, views }, null, 2) + '\n')
// One fine subcell (12.5 mm) at the 95th percentile. Count even a
// single full voxel of disagreement separately, including on the cuts.
if (values.guard) {
  ok(mm.clear.n >= 100000 && mm.held.n >= 15000 && mm.dividers.n >= 2000, 'Too little exposed pavement')
  for (const group of ['main', 'held', 'clear']) {
    ok(mm[group].p95 <= 12.5 && mm[group].p99 <= 25, group + ' contact exceeds one and two subcells at p95 and p99')
  }
  ok(counts.over100mm <= 0.001 * mm.clear.n, 'Over one voxel of error on more than one in a thousand clear hits')
}
