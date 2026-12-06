// The scorecard (#584): runs every output gate in `index.mjs` on one car and writes `scorecard.json` and a short text
// table beside it.
//
//   node engine/sf/gates/run.mjs <id> --bake <dir> --capture <dir> [--oracle <dir>] [--out <dir>] [--only a,b] [--json]
//
// Exit 0 when every gate passes (or does not apply), 1 on any fail, 2 when none fails but one is unmeasured. A gate
// returns `{ status, measure, limit, where, note }`:
//   - `pass` / `fail`: it read the output and compared `measure` with `limit`; `where` is a crop or overlay on a fail.
//   - `unmeasured`: it could not read what it needs (no directory, no file, an error). Never a pass.
//   - `n/a`: the check does not apply to this car (its lamps are meant to be amber), with a `note` saying why.
// The runner itself marks a gate unmeasured when its `reads` directory was not given, when it throws, or when it returns
// a status outside these four.
import { spawnSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const STATUSES = Object.freeze(['pass', 'fail', 'unmeasured', 'n/a'])
const DIR_OF = { bake: 'bakeDir', capture: 'captureDir', oracle: 'oracleDir' }

/** One gate's result, never throwing: a missing input, an exception or a malformed result is `unmeasured`. */
export async function runGate(gate, ctx) {
  const t0 = performance.now()
  const base = { id: gate.id, defects: gate.defects ?? [], reads: gate.reads }
  const dirKey = DIR_OF[gate.reads]
  let result
  if (!dirKey) result = { status: 'unmeasured', note: `unknown reads "${gate.reads}"` }
  else if (!ctx[dirKey]) result = { status: 'unmeasured', note: `no --${gate.reads} directory given` }
  else {
    try {
      result = await gate.run(ctx)
      if (!result || !STATUSES.includes(result.status)) result = { status: 'unmeasured', note: `gate returned status ${JSON.stringify(result?.status)}` }
      else if (result.status === 'n/a' && !result.note) result = { status: 'unmeasured', note: 'n/a without a reason' }
    } catch (err) {
      result = { status: 'unmeasured', note: `threw: ${err?.message ?? err}` }
    }
  }
  return { ...base, measure: null, limit: null, where: null, note: '', ...result, ms: Math.round(performance.now() - t0) }
}

/** The exit code a scorecard's results give: 1 on any fail, else 2 on any unmeasured, else 0. */
export function scorecardExit(results) {
  if (results.some((r) => r.status === 'fail')) return 1
  if (results.some((r) => r.status === 'unmeasured')) return 2
  return 0
}

/** Runs `gates` (default: every one in index.mjs) in order on car `id`. */
export async function runGates({ id, bakeDir = null, captureDir = null, oracleDir = null, gates = null, only = null }) {
  const list = (gates ?? (await import('./index.mjs')).GATES).filter((g) => !only || only.includes(g.id))
  const ctx = { id, bakeDir: bakeDir && resolve(bakeDir), captureDir: captureDir && resolve(captureDir), oracleDir: oracleDir && resolve(oracleDir) }
  const results = []
  for (const gate of list) results.push(await runGate(gate, ctx))
  const counts = Object.fromEntries(STATUSES.map((s) => [s, results.filter((r) => r.status === s).length]))
  return { id, at: new Date().toISOString(), git: gitStamp(), inputs: ctx, counts, exit: scorecardExit(results), gates: results }
}

function gitStamp() {
  const cwd = dirname(fileURLToPath(import.meta.url))
  const git = (...args) => spawnSync('git', args, { cwd, encoding: 'utf8' })
  const head = git('rev-parse', 'HEAD')
  if (head.status !== 0) return { sha: null, dirty: null }
  const status = git('status', '--porcelain')
  return { sha: head.stdout.trim(), dirty: status.status === 0 ? status.stdout.trim().length > 0 : null }
}

const fmt = (v) => (v === null || v === undefined ? '-' : typeof v === 'number' ? String(+v.toPrecision(4)) : String(v))

/** The short text table: one line per gate, then the counts. */
export function scorecardText(card) {
  const rows = card.gates.map((g) => [g.status.toUpperCase(), g.id, g.defects.join(','), fmt(g.measure), fmt(g.limit), g.note || '', g.status === 'fail' && g.where ? `-> ${g.where}` : ''])
  const widths = [0, 1, 2, 3, 4].map((i) => Math.max(...rows.map((r) => r[i].length), ['status', 'gate', 'defects', 'measure', 'limit'][i].length))
  const line = (r) => [0, 1, 2, 3, 4].map((i) => r[i].padEnd(widths[i])).join('  ') + `  ${r[5]}${r[6] ? ` ${r[6]}` : ''}`.trimEnd()
  const { pass, fail, unmeasured } = card.counts
  return [`scorecard ${card.id} (${card.git?.sha?.slice(0, 8) ?? 'no git'}${card.git?.dirty ? ' dirty' : ''})`,
    line(['status', 'gate', 'defects', 'measure', 'limit', 'note', '']), ...rows.map(line),
    `${pass} pass, ${fail} fail, ${unmeasured} unmeasured, ${card.counts['n/a']} n/a; exit ${card.exit}`, ''].join('\n')
}

/** Writes `scorecard.json` and `scorecard.txt` into `outDir`; returns their paths. */
export function writeScorecard(outDir, card) {
  mkdirSync(outDir, { recursive: true })
  const json = join(outDir, 'scorecard.json'), text = join(outDir, 'scorecard.txt')
  writeFileSync(json, JSON.stringify(card, null, 2))
  writeFileSync(text, scorecardText(card))
  return { json, text }
}

async function main(argv) {
  const args = argv.slice(2)
  const flag = (name) => { const i = args.indexOf(`--${name}`); return i >= 0 && args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : null }
  const BOOLEAN = new Set(['--json', '--help'])
  const id = args.find((a, i) => !a.startsWith('--') && (i === 0 || !args[i - 1].startsWith('--') || BOOLEAN.has(args[i - 1])))
  if (!id || args.includes('--help')) {
    console.error('usage: node engine/sf/gates/run.mjs <id> --bake <dir> --capture <dir> [--oracle <dir>] [--out <dir>] [--only a,b] [--json]')
    return 64
  }
  const card = await runGates({ id, bakeDir: flag('bake'), captureDir: flag('capture'), oracleDir: flag('oracle'), only: flag('only')?.split(',') })
  const outDir = resolve(flag('out') ?? card.inputs.captureDir ?? card.inputs.oracleDir ?? card.inputs.bakeDir ?? '.')
  card.paths = writeScorecard(outDir, card)
  if (args.includes('--json')) console.log(JSON.stringify(card, null, 2))
  else process.stdout.write(scorecardText(card))
  return card.exit
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main(process.argv)
}
