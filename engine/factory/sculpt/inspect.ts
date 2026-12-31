// One private output directory per run. A partial run never has a report.json.
import { spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { closeSync, createReadStream, mkdirSync, mkdtempSync, openSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { dirname, extname, join, resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

/** What a person asks of one check. The Python worker reads and checks the rest of it. */
type CheckOptions = Record<string, unknown>
/** The checks to run, by name. What is named here is read by this file. */
type Checks = {
  geometry?: CheckOptions
  fit?: CheckOptions
  studio?: CheckOptions & { mode?: string; backgrounds?: Record<string, string> }
  alignment?: CheckOptions & { reference: string }
  /** `glb` is the file to deliver. */
  delivery?: CheckOptions & { glb: string }
  fairness?: CheckOptions
  contract?: CheckOptions
}
/** An inspection plan as a person writes it. `plan` checks its keys, its checks and every path. */
interface PlanFile { source?: string; checks: Checks; inputs?: string[] }
/** A checked plan, with every path made absolute. */
interface InspectionJob {
  path: string
  /** Null when the reference scene is prepared: that needs no model. */
  source: string | null
  checks: Checks
  /** Everything the result depends on. */
  files: string[]
}
/** What a finished run says. `issues` are the first 20; the report has them all. */
export interface InspectionResult { report: string; status: 'findings' | 'complete'; issueCount: number; issues: string[] }
/** What a watcher says of a run that did not finish. */
export interface InspectionFailure { status: 'error'; message: string }

function writeJsonAtomic(path: string, value: unknown, mode: number) {
  const tmp = `${path}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
  writeFileSync(tmp, JSON.stringify(value, null, 1) + '\n', mode ? { mode } : undefined)
  renameSync(tmp, path)
}

const worker = fileURLToPath(new URL('worker.py', import.meta.url))
const extraWorker = fileURLToPath(new URL('contract.py', import.meta.url))
const modules = ['geometry', 'fit', 'studio', 'alignment', 'delivery']
const available = [...modules, 'fairness', 'contract']
const object = (v: unknown) => v && typeof v === 'object' && !Array.isArray(v)
const read = (p: string) => JSON.parse(readFileSync(p, 'utf8'))
const model = (p: string) => ['.glb', '.blend'].includes(extname(p).toLowerCase())

function plan(file: string): InspectionJob {
  if (typeof file !== 'string' || !file.trim()) throw Error('Expected a scene or inspection plan path')
  const path = resolve(file)
  if (!model(path) && extname(path) !== '.json') throw Error('Expected a Blender file, GLB or inspection JSON')
  const job: PlanFile = model(path) ? { source: path, checks: { geometry: {} } } : read(path)
  if (!object(job) || !object(job.checks) || !Object.keys(job.checks).length ||
      Object.keys(job).some(k => !['source', 'checks', 'inputs'].includes(k))) throw Error('Expected source, checks and optional inputs')
  const files = new Set([path])
  function input(name: string | undefined) {
    if (typeof name !== 'string' || !name.trim()) throw Error('Expected a file path')
    const value = resolve(dirname(path), name)
    files.add(value)
    return value
  }
  const { checks, inputs = [] } = job
  if (!Array.isArray(inputs)) throw Error('Expected an array of extra input files')
  inputs.forEach(input)
  for (const [name, config] of Object.entries(checks)) {
    if (!available.includes(name) || !object(config)) throw Error('Expected options for one of ' + available.join(', '))
  }
  const prepare = checks.studio?.mode === 'prepare'
  if (prepare && (job.source !== undefined || Object.keys(checks).length !== 1)) throw Error('Prepare the reference scene separately, without a source')
  const source = prepare ? null : input(job.source)
  if (source && !model(source)) throw Error('Source must be a .blend or .glb file')
  if (checks.delivery) {
    // (Only the studio's `prepare` has no source, and then it is the only check.)
    if (extname(source!).toLowerCase() !== '.blend') throw Error('Delivery requires an editable .blend source')
    checks.delivery.glb = input(checks.delivery.glb)
    if (extname(checks.delivery.glb).toLowerCase() !== '.glb') throw Error('Delivery requires a GLB')
  }
  if (checks.alignment) checks.alignment.reference = input(checks.alignment.reference)
  const backgrounds = checks.studio?.backgrounds
  if (backgrounds) {
    for (const key of Object.keys(backgrounds)) backgrounds[key] = input(backgrounds[key])
  }
  return { path, source, checks, files: [...files] }
}

// Detect replacements and in-place edits, even if the artist saves again while Blender loads.
function revision(files: string[]) {
  return files.map(p => {
    const st = statSync(p, { bigint: true, throwIfNoEntry: false })
    return st ? [st.dev, st.ino, st.size, st.ctimeNs].join(':') : 'missing'
  }).join('/')
}

async function digest(path: string) {
  if (!statSync(path).isFile()) throw Error('Expected an input file')
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path)) hash.update(chunk)
  return hash.digest('hex')
}

function blender(dir: string, cwd: string, signal: AbortSignal | undefined, extra: string[]) {
  const log = join(dir, 'blender.log')
  const fd = openSync(log, 'wx', 0o600)
  return new Promise<void>((accept, reject) => {
    try {
      const child = spawn(process.env.VW_BLENDER || 'blender', ['-b', '-t', '4', '--factory-startup', '--disable-autoexec',
        '--python-exit-code', '2', '-P', worker, ...extra, '--', dir], { cwd, signal, stdio: ['ignore', fd, fd] })
      child.once('error', reject)
      child.once('close', code => code === 0 ? accept() : reject(Error('Blender inspection failed. See ' + log)))
    } finally { closeSync(fd) }
  })
}

export async function inspectSculpt(file: string, { out, signal }: { out?: string; signal?: AbortSignal } = {}): Promise<InspectionResult> {
  const job = plan(file)
  const before = revision(job.files)
  const inputs: { path: string; sha256: string }[] = []
  for (const path of job.files) inputs.push({ path, sha256: await digest(path) })
  const root = out ? resolve(out) : join(dirname(job.path), '.sculpt-checks')
  mkdirSync(root, { recursive: true, mode: 0o700 })
  const dir = mkdtempSync(join(root, 'run-'))
  // The original worker accepts a closed list of checks. Append the extra
  // checks in the same Blender process, reopening the source for each.
  const request: Omit<InspectionJob, 'checks'> & Record<'checks' | 'additional', CheckOptions> = { ...job, checks: {}, additional: {} }
  for (const [name, config] of Object.entries(job.checks)) {
    const group = modules.includes(name) ? request.checks : request.additional
    group[name] = config
  }
  writeJsonAtomic(join(dir, 'request.json'), request, 0o600)
  await blender(dir, dirname(job.path), signal, Object.keys(request.additional).length ? ['-P', extraWorker] : [])
  /** The worker's own file. The loop below refuses it when a check has no list of issues. */
  const results: Record<string, { issues: string[] }> = read(join(dir, 'results.json'))
  const issues: string[] = []
  for (const name of Object.keys(job.checks)) {
    if (!Array.isArray(results[name]?.issues)) throw Error('Missing result for ' + name)
    for (const text of results[name].issues) issues.push(name + ': ' + text)
  }
  signal?.throwIfAborted()
  if (revision(job.files) !== before || JSON.stringify(plan(file)) !== JSON.stringify(job)) {
    throw Error('Inputs changed during inspection. Discarded results in ' + dir)
  }
  const report = join(dir, 'report.json')
  const status = issues.length ? 'findings' : 'complete'
  writeJsonAtomic(report, { status, inputs, results }, 0o600)
  return { report, status, issueCount: issues.length, issues: issues.slice(0, 20) }
}

// Wait for two equal samples after a save. Never overlap runs or rerun a failed
// check until an input changes. A file can vanish briefly during an atomic save.
export async function watchSculpt(file: string, onResult: (result: InspectionResult | InspectionFailure) => void, signal: AbortSignal) {
  let last: string | undefined, sample: string | undefined
  while (!signal.aborted) {
    let key: string
    try {
      const { files } = plan(file)
      key = revision(files)
    } catch { key = 'invalid:' + revision([file]) }
    if (key !== last && key === sample) {
      last = key
      try { onResult(await inspectSculpt(file, { signal })) }
      catch (error) { if (!signal.aborted) onResult({ status: 'error', message: (error as Error).message }) }
    }
    sample = key
    await sleep(500)
  }
}

async function main() {
  const { positionals: [file, ...extra], values } = parseArgs({ allowPositionals: true, options: {
    watch: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
  } })
  if (!file || extra.length || values.help) {
    console.log('node engine/factory/sculpt/inspect.ts [--watch] <scene.blend | car.glb | checks.json>\nChecks: ' + available.join(', '))
    if (!values.help) process.exitCode = 2
    return
  }
  const controller = new AbortController()
  for (const sig of ['SIGINT', 'SIGTERM']) process.once(sig, () => controller.abort())
  const show = (result: InspectionResult | InspectionFailure) => console.log(JSON.stringify(result))
  if (values.watch) return watchSculpt(file, show, controller.signal)
  const result = await inspectSculpt(file, { signal: controller.signal })
  show(result)
  if (result.issues.length) process.exitCode = 1
}

if (import.meta.main) main().catch(e => { console.error(e.message); process.exitCode = 2 })
