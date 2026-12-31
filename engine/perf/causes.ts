// The Pareto table of the core's ring of causes (#2883, core/src/bodies/anomalies.rs), for `damage --causes` and
// `sim-lab --causes`: which event, brought about by what, on which material, how often.
import { ANOMALY_CAUSES, ANOMALY_EVENTS, type AnomalyRecord } from '../page/anomalies.ts'
import { MATERIALS } from '../rules/blows.ts'

export interface CauseGroup {
  event: string
  cause: string
  material: string
  count: number
  totalCells: number
  maxCells: number
  firstTick: number
  lastTick: number
  /** The first body named in the group, 0 when none was. */
  sampleBodyId: number
}

export interface CauseBreakdown {
  /** Records in `groups`. Those in `dropped` are not among them. */
  total: number
  dropped: number
  /** By count, then by cells, the largest first. */
  groups: CauseGroup[]
}

const named = (table: Readonly<Record<string, number>>, kind: string) => {
  const names = new Map(Object.entries(table).map(([name, n]) => [n, name]))
  return (n: number): string => names.get(n) ?? `${kind}_${n}`
}
export const eventName = named(ANOMALY_EVENTS, 'EVENT')
export const causeName = named(ANOMALY_CAUSES, 'CAUSE')
export const materialName = (n: number): string => (n === 0 ? 'none' : (MATERIALS[n] ?? `material_${n}`))

export function groupAnomalies(records: readonly AnomalyRecord[], dropped = 0): CauseBreakdown {
  const groups = new Map<string, { ids: readonly number[]; group: CauseGroup }>()
  for (const r of records) {
    const ids = [r.eventKind, r.causeTag, r.materialKind]
    const key = ids.join()
    const had = groups.get(key)
    if (!had) {
      groups.set(key, { ids, group: {
        event: eventName(r.eventKind), cause: causeName(r.causeTag), material: materialName(r.materialKind),
        count: 1, totalCells: r.boxCells, maxCells: r.boxCells, firstTick: r.tick, lastTick: r.tick, sampleBodyId: r.bodyId,
      } })
      continue
    }
    const { group } = had
    group.count++
    group.totalCells += r.boxCells
    group.maxCells = Math.max(group.maxCells, r.boxCells)
    group.firstTick = Math.min(group.firstTick, r.tick)
    group.lastTick = Math.max(group.lastTick, r.tick)
    group.sampleBodyId ||= r.bodyId
  }
  // Groups alike in both go by their numbers, as sim_scenarios.rs has them.
  const byIds = (a: readonly number[], b: readonly number[]) => a.map((n, i) => n - (b[i] ?? 0)).find((d) => d !== 0) ?? 0
  const sorted = [...groups.values()].sort((a, b) =>
    b.group.count - a.group.count || b.group.totalCells - a.group.totalCells || byIds(a.ids, b.ids))
  return { total: records.length, dropped, groups: sorted.map(({ group }) => group) }
}

/** The lines of the table. `where` names the run, such as a scenario. */
export function formatCauses({ total, dropped, groups }: CauseBreakdown, where = ''): string[] {
  const title = `Pareto Cause Attribution${where && ` [${where}]`}`
  const lost = dropped > 0 ? `; ${dropped} more dropped, so counts and shares cover only the ones kept` : ''
  if (!groups.length) return [`${title}: nothing told${lost}`]
  const percent = (n: number) => (Number.isFinite(total) && total > 0 ? `${((n / total) * 100).toFixed(1)}%` : '0.0%')
  let sum = 0
  const rows = groups.map((g) => {
    sum += g.count
    return [g.event, g.cause, g.material, String(g.count), percent(g.count), percent(sum), String(g.totalCells), String(g.maxCells),
      g.firstTick === g.lastTick ? String(g.firstTick) : `${g.firstTick}-${g.lastTick}`, g.sampleBodyId ? String(g.sampleBodyId) : '-']
  })
  const table = [['EVENT', 'CAUSE', 'MATERIAL', 'COUNT', 'SHARE', 'CUM', 'CELLS', 'MAX_CELLS', 'TICKS', 'BODY'], ...rows]
  const widths = table.reduce<number[]>((most, row) => row.map((cell, i) => Math.max(most[i] ?? 0, cell.length)), [])
  return [
    `${title}: ${total} event${total === 1 ? '' : 's'} in ${groups.length} group${groups.length === 1 ? '' : 's'}${lost}`,
    ...table.map((row) => '  ' + row.map((cell, i) => (i < 3 ? cell.padEnd(widths[i] ?? 0) : cell.padStart(widths[i] ?? 0))).join('  ')),
  ]
}
