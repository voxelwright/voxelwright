// The scorecard (#584): runs every output gate in `index.ts` on one car and writes `scorecard.json` and a short text
// table beside it.
//
//   node engine/sf/gates/run.ts <id> --bake <dir> --capture <dir> [--oracle <dir>] [--out <dir>] [--only a,b] [--strict] [--json]
//
// Exit 1 when a BLOCKING gate fails, else 0; `--strict` makes every fail count. The scorecard prints every gate either
// way. Unmeasured and n/a never fail a run (the counts line says how many were not measured), and a report-only gate
// never does either, so the scorecard is safe to wire into every capture. A gate says which it is with `blocking`
// (default false): true only when it fails on real old output AND every fail it gives on the current cars was looked
// at and is a real fault; otherwise report-only, with the reason beside
// the field in its module. A gate returns `{ status, measure, limit, where, note }`:
//   - `pass` / `fail`: it read the output and compared `measure` with `limit`; `where` is a crop or overlay on a fail.
//   - `unmeasured`: it could not read what it needs (no directory, no file, an error). Never a pass.
//   - `n/a`: the check does not apply to this car (its lamps are meant to be amber), with a `note` saying why.
// The runner itself marks a gate unmeasured when its `reads` directory was not given, when it throws, or when it returns
// a status outside these four.
import { spawnSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const STATUSES = Object.freeze(['pass', 'fail', 'unmeasured', 'n/a'] as const)
export type GateStatus = typeof STATUSES[number]
const DIR_OF = { bake: 'bakeDir', capture: 'captureDir', oracle: 'oracleDir' } as const

/** The kind of output a gate reads. */
export type GateReads = keyof typeof DIR_OF
/** What a gate is given: the car, and the directory that its `reads` names. */
export type GateInput<Reads extends GateReads = GateReads> = { id: string } & Record<typeof DIR_OF[Reads], string>
/** What a gate says. The runner fills in what it leaves out. `limit` is a number or a table of them, for a person to read. */
export interface GateResult<Measure = unknown> {
  status: GateStatus
  measure?: Measure | null
  limit?: unknown
  /** The picture that shows a fault. */
  where?: string | null
  note?: string
}
/** An output gate. `Measure` is what its result holds when it could read the output. */
export interface Gate<Reads extends GateReads = GateReads, Measure = unknown> {
  id: string
  /** The defects of #584 (or the issues) it looks for. */
  defects: readonly string[]
  reads: Reads
  /** Left out: report-only. */
  blocking?: boolean
  run(input: GateInput<Reads>): Promise<GateResult<Measure>>
}

/** The car and the directories of a run. Null: not given. */
export type GateContext = { id: string } & Record<typeof DIR_OF[GateReads], string | null>
/** One gate's line in a scorecard. */
export interface ScorecardRow extends Required<GateResult>, Required<Pick<Gate, 'id' | 'defects' | 'reads' | 'blocking'>> { ms: number }
/** What scorecard.json holds. */
export interface Scorecard {
  id: string
  at: string
  strict: boolean
  /** Null outside a git checkout. */
  git: { sha: string | null; dirty: boolean | null }
  inputs: GateContext
  counts: Record<GateStatus, number>
  exit: number
  gates: ScorecardRow[]
  /** Where it was written: not in the file itself. */
  paths?: ScorecardPaths
}
export interface ScorecardPaths { json: string; text: string }

/** One gate's result, never throwing: a missing input, an exception or a malformed result is `unmeasured`. */
export async function runGate(gate: Gate, ctx: GateContext): Promise<ScorecardRow> {
  const t0 = performance.now()
  const base = { id: gate.id, defects: gate.defects ?? [], reads: gate.reads, blocking: gate.blocking === true }
  const dirKey = DIR_OF[gate.reads]
  let result: GateResult
  if (!dirKey) result = { status: 'unmeasured', note: `unknown reads "${gate.reads}"` }
  else if (!ctx[dirKey]) result = { status: 'unmeasured', note: `no --${gate.reads} directory given` }
  else {
    try {
      // The one directory that the gate's `reads` names is there, and a gate can read no other.
      result = await gate.run(ctx as GateInput)
      if (!result || !STATUSES.includes(result.status)) result = { status: 'unmeasured', note: `gate returned status ${JSON.stringify(result?.status)}` }
      else if (result.status === 'n/a' && !result.note) result = { status: 'unmeasured', note: 'n/a without a reason' }
    } catch (err) {
      result = { status: 'unmeasured', note: `threw: ${(err as Partial<Error> | null)?.message ?? err}` }
    }
  }
  return { ...base, measure: null, limit: null, where: null, note: '', ...result, ms: Math.round(performance.now() - t0) }
}

/** The exit code a scorecard's results give: 1 when a blocking gate fails (any gate with `strict`), else 0. */
export function scorecardExit(results: readonly Pick<ScorecardRow, 'status' | 'blocking'>[], { strict = false }: { strict?: boolean } = {}): 0 | 1 {
  return results.some((r) => r.status === 'fail' && (strict || r.blocking)) ? 1 : 0
}

export interface RunGatesOptions extends Partial<GateContext> {
  id: string
  /** Null: every gate of index.ts. */
  gates?: readonly Gate[] | null
  /** The ids to run. Null: all of them. */
  only?: readonly string[] | null
  /** Every fail counts, not only a blocking gate's. */
  strict?: boolean
}

/** Runs `gates` (default: every one in index.ts) in order on car `id`. */
export async function runGates({ id, bakeDir = null, captureDir = null, oracleDir = null, gates = null, only = null, strict = false }: RunGatesOptions): Promise<Scorecard> {
  const list = (gates ?? (await import('./index.ts')).GATES).filter((g) => !only || only.includes(g.id))
  const ctx = { id, bakeDir: bakeDir && resolve(bakeDir), captureDir: captureDir && resolve(captureDir), oracleDir: oracleDir && resolve(oracleDir) }
  const results: ScorecardRow[] = []
  for (const gate of list) results.push(await runGate(gate, ctx))
  // One entry for each status.
  const counts = Object.fromEntries(STATUSES.map((s) => [s, results.filter((r) => r.status === s).length])) as Record<GateStatus, number>
  return { id, at: new Date().toISOString(), strict, git: gitStamp(), inputs: ctx, counts, exit: scorecardExit(results, { strict }), gates: results }
}

function gitStamp(): Scorecard['git'] {
  const cwd = dirname(fileURLToPath(import.meta.url))
  const git = (...args: string[]) => spawnSync('git', args, { cwd, encoding: 'utf8' })
  const head = git('rev-parse', 'HEAD')
  if (head.status !== 0) return { sha: null, dirty: null }
  const status = git('status', '--porcelain')
  return { sha: head.stdout.trim(), dirty: status.status === 0 ? status.stdout.trim().length > 0 : null }
}

const fmt = (v: unknown) => (v === null || v === undefined ? '-' : typeof v === 'number' ? String(+v.toPrecision(4)) : String(v))

/** The short text table: one line per gate, then the counts. */
export function scorecardText(card: Scorecard): string {
  const rows = card.gates.map((g) => [g.status === 'fail' && !g.blocking && !card.strict ? 'fail (report)' : g.status.toUpperCase(), g.id, g.defects.join(','), fmt(g.measure), fmt(g.limit), g.note || '', g.status === 'fail' && g.where ? `-> ${g.where}` : ''])
  const widths = [0, 1, 2, 3, 4].map((i) => Math.max(...rows.map((r) => r[i].length), ['status', 'gate', 'defects', 'measure', 'limit'][i].length))
  const line = (r: string[]) => [0, 1, 2, 3, 4].map((i) => r[i].padEnd(widths[i])).join('  ') + `  ${r[5]}${r[6] ? ` ${r[6]}` : ''}`.trimEnd()
  const { pass, fail, unmeasured } = card.counts
  return [`scorecard ${card.id} (${card.git?.sha?.slice(0, 8) ?? 'no git'}${card.git?.dirty ? ' dirty' : ''})`,
    line(['status', 'gate', 'defects', 'measure', 'limit', 'note', '']), ...rows.map(line),
    `${pass} pass, ${fail} fail (${card.gates.filter((g) => g.status === 'fail' && g.blocking).length} blocking), ${unmeasured} unmeasured, ${card.counts['n/a']} n/a; exit ${card.exit}${card.strict ? ' (strict)' : ''}`, ''].join('\n')
}

/** Writes `scorecard.json` and `scorecard.txt` into `outDir`; returns their paths. */
export function writeScorecard(outDir: string, card: Scorecard): ScorecardPaths {
  mkdirSync(outDir, { recursive: true })
  const json = join(outDir, 'scorecard.json'), text = join(outDir, 'scorecard.txt')
  writeFileSync(json, JSON.stringify(card, null, 2))
  writeFileSync(text, scorecardText(card))
  return { json, text }
}

async function main(argv: string[]) {
  const args = argv.slice(2)
  const flag = (name: string) => { const i = args.indexOf(`--${name}`); return i >= 0 && args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : null }
  const BOOLEAN = new Set(['--json', '--help', '--strict'])
  const id = args.find((a, i) => !a.startsWith('--') && (i === 0 || !args[i - 1].startsWith('--') || BOOLEAN.has(args[i - 1])))
  if (!id || args.includes('--help')) {
    console.error('usage: node engine/sf/gates/run.ts <id> --bake <dir> --capture <dir> [--oracle <dir>] [--out <dir>] [--only a,b] [--strict] [--json]')
    return 64
  }
  const card = await runGates({ id, bakeDir: flag('bake'), captureDir: flag('capture'), oracleDir: flag('oracle'), only: flag('only')?.split(','), strict: args.includes('--strict') })
  const outDir = resolve(flag('out') ?? card.inputs.captureDir ?? card.inputs.oracleDir ?? card.inputs.bakeDir ?? '.')
  card.paths = writeScorecard(outDir, card)
  if (args.includes('--json')) console.log(JSON.stringify(card, null, 2))
  else process.stdout.write(scorecardText(card))
  return card.exit
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main(process.argv)
}
