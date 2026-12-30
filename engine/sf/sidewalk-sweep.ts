// Select additional ordinary blocks independently of the design cameras.
// Choose the sample once on a pinned reference city. Keep the resulting
// locations, including any failures, for every subsequent measurement.
import { readFileSync, writeFileSync } from 'node:fs'
import { parseArgs } from 'node:util'
import { sites, streetCore, streetRecords, type Bank, type Landing, type Section, type StreetIdentity } from './street-core.ts'
import { audit, read } from './sidewalk-audit.ts'

/** A stretch this tool chose: the survey square it is in, and which kind of walk it stands for (`narrow`, `wide`, `unmeasured`, `diagonal`). */
export interface SweepSection extends Section { square: string; type: string }
/** What --select writes and --set reads: the stretches, and the city they were chosen in. */
export interface Sweep { reference: StreetIdentity; selected: SweepSection[] }

function locations(dist: string): Sweep {
  const core = streetCore(dist), selected: SweepSection[] = []
  const { lidar }: { lidar: string[] } = JSON.parse(readFileSync(new URL('../bay/sf-squares.json', import.meta.url)) as Buffer & string)
  for (const square of lidar) {
    const [e, n] = square.split('_').map(Number)
    const x = Math.round((e - 500) * 1e4) + 5000, z = Math.round((4250 - n) * 1e4) - 5000
    if (sites.some(({ bank: [a, b] }) => Math.hypot(x - a, z - b) < 3200)) continue
    core.area(x, z, 940)
    const records = streetRecords(core.windowAt(x, z))
    const banks = records.flatMap(([a, b, u, v, length, , width]): { d: number; bank: Bank }[] => {
      // Fit the longest available centred transect up to 24 m long.
      if (length < 120) return []
      const half = Math.min(120, length / 2)
      const t = Math.max(half, Math.min(length - half, (x - a) * u + (z - b) * v))
      const cx = a + t * u, cz = b + t * v
      const d = Math.hypot(cx - x, cz - z)
      if (d > 500) return []
      return [{ d, bank: [cx, cz, u, v, -half, half, width] }]
    }).sort((a, b) => a.d - b.d)
    const taken: Bank[] = []
    for (const [type, choose] of [
      ['narrow', ([, , , , , , w]) => w > 0 && w <= 30],
      ['wide', ([, , , , , , w]) => w > 30],
      ['unmeasured', ([, , , , , , w]) => w === 0],
      ['diagonal', ([, , u, v]) => Math.min(Math.abs(u), Math.abs(v)) > 0.33],
    ] as [type: string, choose: (bank: Bank) => boolean][]) {
      for (const { bank } of banks) {
        const [a, b, u, v] = bank
        if (!choose(bank) || taken.some(([c, d]) => Math.hypot(a - c, b - d) < 110)) continue
        // Eligibility uses one reference cross-section only. Do not
        // pre-test the grade, free width or continuity along the block.
        const at = (d: number) => read(core.api, a - v * d, b + u * d, false)
        if (!at(-5).road || !at(9).walk) continue
        taken.push(bank)
        const landings = records.filter(r => !r[4] && !r[6] && Math.hypot(r[0] - a, r[1] - b) < 165)
          .map(p => p.slice(0, 4) as Landing)
        selected.push({ name: square + '-' + type, square, type, bank, landings })
        break
      }
    }
  }
  return { reference: core.identity, selected }
}

if (import.meta.main) {
  const { values } = parseArgs({ options: {
    dist: { type: 'string' }, select: { type: 'string' }, layout: { type: 'string' },
    set: { type: 'string' }, out: { type: 'string' },
  } })
  if (!values.dist || !values.out || !!values.set === !!values.select) {
    throw Error('Supply --dist, --out and either --select reference-dist or --set existing.json')
  }
  const set: Partial<Sweep> = values.set ? JSON.parse(readFileSync(values.set) as Buffer & string) : locations(values.select!) // one of the two is given
  const { reference, selected } = set
  if (!selected?.length || !reference) throw Error('No comparison streets')
  console.log(new Set(selected.map((s) => s.square)).size, 'squares,', selected.length, 'new sections')
  if (!values.set) writeFileSync(values.out, JSON.stringify({ reference, selected }) + '\n')
  const result = audit(values.dist, selected, values.layout)
  if (result.identity.release !== reference.release) throw Error('Different source cities')
  console.log(result.count)
  console.table(result.stats)
  writeFileSync(values.out, JSON.stringify({ reference, selected, ...result }) + '\n')
}
