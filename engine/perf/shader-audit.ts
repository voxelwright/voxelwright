// Offline census of the engine's shader permutations and what they cost to compile (#2883). No browser, no GPU.
//
// The pipelines come from shader-isa.mjs, which runs the page's own pipeline code on a recording device. So the
// constants, the warm phase and the fixed state are those the page registers, not a list kept here. A readiness report
// (readiness.mjs) and a Chrome trace add what a real run compiled or drew cold.
//
//   node engine/perf/shader-audit.ts [--pass all|core|<name>] [--bench-compile] [--strict] ...   (--help lists the rest)
//
// Reading the numbers:
//   - Two pipelines are redundant when WGSL, entry point, effective constants and fixed state are all the same. An
//     omitted constant equals its default, and 1 equals true. If only the fixed state differs (a target's format, say),
//     WebGPU needs both, and they are listed as state variants.
//   - Offline compile time is the front end alone, WGSL to SPIR-V, with the start of its process. The driver's part, by
//     far the longer one, is only in the live timings.
//   - Live timings of a readiness report run from the request to the callback, so they include waiting for the page.
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { WARM_PHASES, type WarmPhase } from '../page/pipeline-registry.ts'
import {
  compilerVersionOf, compileWgslWithNaga, compileWgslWithTint, CORE_ENGINE_PASSES, ENGINE_PASSES, enginePassName, enginePassOfLabel,
  entryStages, extractEnginePassShaders, findNaga, parseCompilerChoice, parseOverrideDecls, resolveCompiler, validateOutPath,
  writeOutPayload,
} from './shader-isa.mjs'

type Row = Record<string, unknown>
function isRow(value: unknown): value is Row {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

/** A mistake in the command or its input files: exit code 2. */
class UsageError extends Error {
  readonly exitCode = 2
}

function row(value: unknown, what: string): Row {
  if (!isRow(value)) throw new UsageError(`expected an object for ${what}`)
  return value
}
function text(value: unknown, what: string): string {
  if (typeof value !== 'string') throw new UsageError(`expected text for ${what}`)
  return value
}
function count(value: unknown, what: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw new UsageError(`expected a count for ${what}`)
  return value
}
/** Names in a list that a report leaves out when it is empty. */
function names(value: unknown, what: string): string[] {
  if (value === undefined) return []
  if (!Array.isArray(value)) throw new UsageError(`expected a list for ${what}`)
  return value.map((v) => text(v, what))
}

const round = (n: number, digits = 1) => Number(n.toFixed(digits))
const sum = (list: readonly number[]) => list.reduce((a, b) => a + b, 0)
const byText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)

// ── Pipelines ────────────────────────────────────────────────────────────────

export type Constants = Readonly<Record<string, number | boolean>>

export interface PipelineSpec {
  readonly pass: string
  readonly label: string
  readonly stage: string
  readonly entryPoint: string
  readonly overrides: Constants
  readonly wgsl: string
  /** The shader module's own label. */
  readonly shader?: string
  /** What the pipeline fixes besides its shader. Absent for a pass whose pipelines are not recorded. */
  readonly state?: string
  /** The phase the page registers it with. Absent when the registry did not see it. */
  readonly warmPhase?: WarmPhase
  /** Made with `layout: 'auto'`. The registry's warm sweep cannot draw such a pipeline. */
  readonly autoLayout?: boolean
}

function constantsOf(value: unknown, what: string): Constants {
  const kept: Record<string, number | boolean> = {}
  for (const [name, v] of Object.entries(row(value ?? {}, what))) {
    if (typeof v !== 'number' && typeof v !== 'boolean') throw new Error(`${what}: constant ${name} is not a number or boolean`)
    kept[name] = v
  }
  return kept
}

/** Every pipeline of these engine passes, in the order the page makes them. */
export async function extractSpecs(passes: readonly string[]): Promise<PipelineSpec[]> {
  const specs: PipelineSpec[] = []
  for (const pass of passes) {
    // Without `all`, puffs gives its two main shaders only.
    const found: readonly unknown[] = await extractEnginePassShaders(pass, pass === 'puffs' ? { pipeline: 'all' } : {})
    for (const item of found) {
      const raw = row(item, `a pipeline of ${pass}`), label = text(raw.label, `a label of ${pass}`)
      specs.push({
        pass, label, stage: text(raw.stage, label), entryPoint: text(raw.entryPoint, label), wgsl: text(raw.wgsl, label),
        overrides: constantsOf(raw.overrides, label), autoLayout: raw.autoLayout === true,
        shader: typeof raw.shader === 'string' ? raw.shader : undefined,
        state: typeof raw.state === 'string' ? raw.state : undefined,
        warmPhase: WARM_PHASES.find((phase) => phase === raw.warmPhase),
      })
    }
  }
  return specs
}

// ── Overrides ────────────────────────────────────────────────────────────────

export interface OverrideDecl {
  readonly name: string
  /** The number of its `@id`, which `constants` may use instead of the name. */
  readonly id: number | null
  readonly type: string
  readonly default: string | null
}

/** The `override` declarations of a module, with the type WGSL infers where none is written. */
export function overrideDecls(wgsl: string): OverrideDecl[] {
  return parseOverrideDecls(wgsl).map(({ name, id, type, default: value }) => ({
    name, id, default: value,
    type: type ?? (value === 'true' || value === 'false' ? 'bool' : /^-?(0x[\da-f]+|\d+)u$/i.test(value ?? '') ? 'u32' : /^-?\d+i?$/.test(value ?? '') ? 'i32' : 'f32'),
  }))
}

/** One value of an override as text, the same for every way to write it. A default that is an expression stays one. */
function effectiveValue(decl: OverrideDecl, given: number | boolean | undefined): string {
  if (given === undefined) {
    if (decl.default === null) return 'unset'
    if (decl.type === 'bool') return decl.default
    const literal = Number(decl.default.replace(/^(-?0x[\da-f]+)[ui]$|^(-?[\d.]+(?:e[-+]?\d+)?)[uifh]$/i, '$1$2'))
    return Number.isFinite(literal) ? String(literal) : `(${decl.default})`
  }
  if (decl.type === 'bool') return String(Boolean(given))
  const value = Number(given)
  return String(decl.type === 'u32' || decl.type === 'i32' ? Math.trunc(value) : value)
}

/** Every override of the module with the value this pipeline gets. Two pipelines with the same text run the same code. */
export function effectiveConstants(decls: readonly OverrideDecl[], given: Constants): string {
  return decls.map((d) => `${d.name}=${effectiveValue(d, given[d.name] ?? (d.id === null ? undefined : given[d.id]))}`).join(',')
}

// ── What a real run compiled or drew cold ────────────────────────────────────

export interface ColdPipeline {
  readonly label: string
  readonly pass: string | null
  coldDraws: number
  playCompiles: number
  lateCompiles: number
  /** Views it happened in, as `phase/camera`. */
  readonly views: string[]
}

export interface LiveCompile {
  readonly label: string
  readonly pass: string | null
  readonly source: 'readiness' | 'chrome-trace'
  count: number
  /** The slowest compile of this label. */
  compileMs: number
  /** Of that, Tint's SPIR-V writer. Traces of Vulkan devices have it. */
  tintMs?: number
}

export interface ReadinessEvidence {
  readonly verdict: string
  readonly pipelines: ColdPipeline[]
  readonly compiles: LiveCompile[]
  /** Counted, but not named: the page keeps a bounded list of labels. */
  readonly unnamed: { coldDraws: number; playCompiles: number; lateCompiles: number }
}

/** The engine pass of a label the live page uses. Its march shade pipelines are called `march` and what they are for. */
function passOfLabel(label: string): string | null {
  return enginePassOfLabel(label) ?? (label === 'march' || label.startsWith('march ') ? 'marchShade' : null)
}

function noteCompile(into: Map<string, LiveCompile>, label: string, source: LiveCompile['source'], compileMs: number, tintMs?: number) {
  const had = into.get(label)
  if (!had) into.set(label, { label, pass: passOfLabel(label), source, count: 1, compileMs, ...(tintMs === undefined ? {} : { tintMs }) })
  else {
    had.count++
    if (compileMs > had.compileMs) {
      had.compileMs = compileMs
      // Tint's part belongs to the slowest compile. One without a Tint span leaves it unknown.
      if (tintMs === undefined) delete had.tintMs
      else had.tintMs = tintMs
    }
  }
}

/** Reads a report of `readiness.mjs run --out` or `judge --json`. */
export function readReadiness(json: unknown): ReadinessEvidence {
  const report = row(json, 'the readiness report')
  if (!Array.isArray(report.transitions)) {
    throw new UsageError(`not a readiness report: it has no transitions${typeof report.error === 'string' ? ` (${report.error})` : ''}`)
  }
  const pipelines = new Map<string, ColdPipeline>(), compiles = new Map<string, LiveCompile>()
  const unnamed = { coldDraws: 0, playCompiles: 0, lateCompiles: 0 }
  const add = (item: unknown, view: string) => {
    const at = row(item, view)
    const late = at.lateCompiles === undefined ? [] : at.lateCompiles
    if (!Array.isArray(late)) throw new UsageError(`expected a list for lateCompiles of ${view}`)
    const lateLabels = late.map((e) => {
      const event = row(e, `a late compile of ${view}`), label = text(event.label, `a late compile of ${view}`)
      if (typeof event.compileMs === 'number' && Number.isFinite(event.compileMs)) noteCompile(compiles, label, 'readiness', event.compileMs)
      return label
    })
    for (const [kind, total, labels] of [
      ['coldDraws', at.coldDraws, names(at.coldDrawLabels, `coldDrawLabels of ${view}`)],
      ['playCompiles', at.playCompilesStarted, names(at.playCompileLabels, `playCompileLabels of ${view}`)],
      ['lateCompiles', at.latePipelineCompiles, lateLabels],
    ] as const) {
      unnamed[kind] += Math.max(0, count(total ?? 0, `${kind} of ${view}`) - labels.length)
      for (const label of labels) {
        const had = pipelines.get(label) ?? { label, pass: passOfLabel(label), coldDraws: 0, playCompiles: 0, lateCompiles: 0, views: [] }
        pipelines.set(label, had)
        had[kind]++
        if (!had.views.includes(view)) had.views.push(view)
      }
    }
  }
  if (report.before !== undefined) add(report.before, 'setup')
  for (const t of report.transitions) add(t, `${row(t, 'a transition').phase}/${row(t, 'a transition').camera}`)
  return {
    verdict: typeof report.verdict === 'string' ? report.verdict : 'unknown', unnamed,
    pipelines: [...pipelines.values()].sort((a, b) => byText(a.label, b.label)),
    compiles: [...compiles.values()],
  }
}

/** Dawn's spans around a pipeline build: the call from the page, and the build on a worker thread of an async one. */
const CALL_SPAN = /^DeviceBase::APICreate(?:Compute|Render)Pipeline(Async)?$/
const WORKER_SPAN = /^Create(?:Compute|Render)?PipelineAsync\w*::\w+$/
const TINT_SPAN = /^tint::\w+::writer::Generate/

/**
 * Pipeline builds in a Chrome trace that recorded Dawn's category (`disabled-by-default-gpu.dawn`), by label. One
 * async build has a span for the call and one for the worker, both with its label. A worker span goes with the first call
 * of that label and process before it that has none yet. The pair is one build, and the longer span is its time.
 */
export function readChromeTrace(json: unknown): LiveCompile[] {
  const events: unknown = isRow(json) ? json.traceEvents : json
  if (!Array.isArray(events)) throw new UsageError('not a Chrome trace: expected traceEvents or an array of events')
  type Span = { name: string; process: string; thread: string; from: number; to: number; label?: string }
  const spans: Span[] = [], open = new Map<string, Span[]>()
  for (const event of events) {
    if (!isRow(event) || typeof event.ts !== 'number') continue
    const thread = `${event.pid}/${event.tid}`
    if (event.ph === 'E') {
      const begun = open.get(thread)?.pop()
      if (begun) spans.push({ ...begun, to: event.ts })
      continue
    }
    if ((event.ph !== 'X' && event.ph !== 'B') || typeof event.name !== 'string') continue
    const label = isRow(event.args) && typeof event.args.label === 'string' ? event.args.label : undefined
    const span = { name: event.name, process: `${event.pid}`, thread, from: event.ts, to: event.ts, label }
    if (event.ph === 'B') open.set(thread, [...(open.get(thread) ?? []), span])
    else if (typeof event.dur === 'number') spans.push({ ...span, to: event.ts + event.dur })
  }
  const tint = spans.filter((s) => TINT_SPAN.test(s.name))
  const builds: Span[][] = [], waiting = new Map<string, Span[][]>()
  // Outer spans first: a worker span may start with the call that it is in.
  for (const s of spans.sort((a, b) => a.from - b.from || b.to - a.to)) {
    const call = CALL_SPAN.exec(s.name)
    if (!call && !WORKER_SPAN.test(s.name)) continue
    const key = JSON.stringify([s.process, s.label ?? ''])
    const called = call ? undefined : waiting.get(key)?.shift()
    if (called) called.push(s)
    else {
      const build = [s]
      builds.push(build)
      if (call?.[1]) waiting.set(key, [...(waiting.get(key) ?? []), build])
    }
  }
  const found = new Map<string, LiveCompile>()
  for (const build of builds) {
    const s = build.reduce((a, b) => (b.to - b.from > a.to - a.from ? b : a))
    const inside = tint.filter((t) => t.thread === s.thread && t.from >= s.from && t.to <= s.to)
    noteCompile(found, s.label || '(unlabelled)', 'chrome-trace', round((s.to - s.from) / 1000, 3), inside.length ? round(sum(inside.map((t) => t.to - t.from)) / 1000, 3) : undefined)
  }
  return [...found.values()]
}

// ── Offline compile times ────────────────────────────────────────────────────

export interface Compiler {
  readonly name: 'naga' | 'tint'
  readonly bin: string
  readonly version: string | null
}

export interface CompileRow {
  readonly pass: string
  readonly label: string
  readonly compiler: Compiler['name']
  readonly ms: number
  readonly spirvBytes: number
  readonly error?: string
}

/**
 * Compiles every pipeline with every compiler, one after another. A pipeline over `maxMs` is timed twice more and keeps
 * its best time, so that a busy machine does not fail the budget. naga leaves out what the entry point does not reach,
 * as Tint does, so the sizes compare.
 */
export function benchCompile(specs: readonly PipelineSpec[], compilers: readonly Compiler[], maxMs = Infinity): CompileRow[] {
  const dir = mkdtempSync(join(tmpdir(), 'vw-shader-audit-'))
  try {
    return specs.flatMap((spec) => compilers.map(({ name, bin }): CompileRow => {
      const base = { pass: spec.pass, label: spec.label, compiler: name }
      const options = { dir, entryPoint: spec.entryPoint, stage: spec.stage, overrides: spec.overrides, sourceLabel: `${spec.pass}/${spec.label}`, compact: true, nagaBin: bin, tintBin: bin }
      const once = () => (name === 'tint' ? compileWgslWithTint(spec.wgsl, options) : compileWgslWithNaga(spec.wgsl, options))
      try {
        const { spirv, compileMs } = once()
        const ms = compileMs > maxMs ? Math.min(compileMs, once().compileMs, once().compileMs) : compileMs
        return { ...base, ms, spirvBytes: spirv.length }
      } catch (e) {
        return { ...base, ms: 0, spirvBytes: 0, error: e instanceof Error ? e.message : String(e) }
      }
    }))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

// ── The audit ────────────────────────────────────────────────────────────────

export interface Budgets {
  /** Most `override` declarations in one module. Each boolean one doubles what could be asked for. */
  readonly maxOverrides: number
  readonly maxPsosPerPass: number
  /** Longest offline compile of one pipeline. */
  readonly maxCompileMs: number
}

/** Room above today's largest: 43 overrides (march-shade), 25 pipelines (far), about 0.1 s with naga (march-shade). */
export const DEFAULT_BUDGETS: Budgets = { maxOverrides: 48, maxPsosPerPass: 32, maxCompileMs: 500 }

export interface ModuleRow {
  readonly shader: string
  readonly passes: string[]
  readonly hash: string
  readonly bytes: number
  readonly lines: number
  readonly entryPoints: number
  readonly usedEntryPoints: number
  readonly overrides: OverrideDecl[]
  readonly boolOverrides: number
  readonly psos: number
  /** Different sets of effective constants among those pipelines. */
  readonly combos: number
  /** 2 to the power of `boolOverrides`: what the booleans alone could ask for. */
  readonly possibleVariants: number
  /** `possibleVariants` for each pipeline that is made. */
  readonly explosionFactor: number
}

export interface DuplicateGroup {
  readonly kind: 'redundant' | 'state-variant'
  readonly passes: string[]
  readonly labels: string[]
  readonly shader: string
  readonly entryPoint: string
  readonly constants: string
}

export interface Violation {
  readonly kind: 'max-overrides' | 'max-psos-per-pass' | 'max-compile-ms' | 'compile-error' | 'redundant-pso' | 'unwarmed' | 'cold-draw'
  /** Null for what a run reports of a pipeline that no audited pass makes. */
  readonly passes: string[] | null
  readonly message: string
}

export interface CompileTotals {
  readonly sumMs: number
  readonly maxMs: number
  readonly spirvBytes: number
}

export interface PassRow {
  readonly pass: string
  readonly modules: number
  readonly entryPoints: number
  readonly psos: number
  readonly combos: number
  readonly maxOverrides: number
  /** By compiler. Empty without `--bench-compile`. */
  readonly compile: Partial<Record<Compiler['name'], CompileTotals>>
  readonly redundant: number
  readonly stateVariants: number
  readonly violations: number
}

export interface AuditOptions {
  readonly passes?: readonly string[]
  readonly budgets?: Partial<Budgets>
  readonly compile?: readonly CompileRow[]
  readonly readiness?: ReadinessEvidence
}

const hashOf = (wgsl: string) => createHash('sha256').update(wgsl).digest('hex').slice(0, 12)
const compileTotals = (rows: readonly CompileRow[]): CompileTotals => ({
  sumMs: round(sum(rows.map((r) => r.ms))), maxMs: round(Math.max(0, ...rows.map((r) => r.ms))), spirvBytes: sum(rows.map((r) => r.spirvBytes)),
})

function moduleRows(specs: readonly PipelineSpec[]): ModuleRow[] {
  const rows = [...Map.groupBy(specs, (s) => s.wgsl)].map(([wgsl, users]): ModuleRow => {
    const overrides = overrideDecls(wgsl), boolOverrides = overrides.filter((d) => d.type === 'bool').length
    return {
      shader: users.find((s) => s.shader)?.shader ?? users[0].label, passes: [...new Set(users.map((s) => s.pass))], hash: hashOf(wgsl),
      bytes: Buffer.byteLength(wgsl), lines: wgsl.split('\n').length,
      entryPoints: entryStages(wgsl).size, usedEntryPoints: new Set(users.map((s) => s.entryPoint)).size,
      overrides, boolOverrides, psos: users.length, combos: new Set(users.map((s) => effectiveConstants(overrides, s.overrides))).size,
      possibleVariants: 2 ** boolOverrides, explosionFactor: round(2 ** boolOverrides / users.length, 2),
    }
  })
  return rows.sort((a, b) => b.bytes - a.bytes || byText(a.hash, b.hash))
}

function duplicateGroups(specs: readonly PipelineSpec[]): DuplicateGroup[] {
  const groups: DuplicateGroup[] = []
  const decls = new Map([...new Set(specs.map((s) => s.wgsl))].map((wgsl) => [wgsl, overrideDecls(wgsl)]))
  const constants = (s: PipelineSpec) => effectiveConstants(decls.get(s.wgsl) ?? [], s.overrides)
  for (const alike of Map.groupBy(specs, (s) => JSON.stringify([hashOf(s.wgsl), s.stage, s.entryPoint, constants(s)])).values()) {
    if (alike.length < 2) continue
    const group = (kind: DuplicateGroup['kind'], list: readonly PipelineSpec[]): DuplicateGroup => ({
      kind, passes: [...new Set(list.map((s) => s.pass))], labels: list.map((s) => s.label), shader: list[0].shader ?? list[0].label,
      entryPoint: list[0].entryPoint, constants: constants(list[0]),
    })
    // Without recorded state nothing says that they differ.
    const byState = [...Map.groupBy(alike, (s) => s.state ?? '').values()]
    for (const same of byState) if (same.length > 1) groups.push(group('redundant', same))
    if (byState.length > 1) groups.push(group('state-variant', byState.map(([first]) => first)))
  }
  return groups
}

/** Counts modules, constants and pipelines, and holds them against the budgets, the registry and a readiness report. */
export function auditPermutations(specs: readonly PipelineSpec[], options: AuditOptions = {}) {
  const passes = options.passes ?? [...new Set(specs.map((s) => s.pass))]
  const budgets: Budgets = { ...DEFAULT_BUDGETS, ...options.budgets }
  const compile = options.compile ?? []
  const modules = moduleRows(specs), duplicates = duplicateGroups(specs)
  const violations: Violation[] = []

  for (const m of modules) {
    if (m.overrides.length > budgets.maxOverrides) {
      violations.push({ kind: 'max-overrides', passes: m.passes, message: `${m.shader} declares ${m.overrides.length} overrides, over ${budgets.maxOverrides}` })
    }
  }
  for (const pass of passes) {
    const made = specs.filter((s) => s.pass === pass).length
    if (made > budgets.maxPsosPerPass) violations.push({ kind: 'max-psos-per-pass', passes: [pass], message: `${pass} makes ${made} pipelines, over ${budgets.maxPsosPerPass}` })
  }
  for (const d of duplicates) {
    if (d.kind === 'redundant') violations.push({ kind: 'redundant-pso', passes: d.passes, message: `the same pipeline ${d.labels.length} times: ${d.labels.join(', ')}` })
  }
  for (const c of compile) {
    if (c.error !== undefined) violations.push({ kind: 'compile-error', passes: [c.pass], message: c.error.slice(0, 600) })
    else if (c.ms > budgets.maxCompileMs) violations.push({ kind: 'max-compile-ms', passes: [c.pass], message: `${c.label} takes ${c.compiler} ${round(c.ms)} ms, over ${budgets.maxCompileMs}` })
  }
  for (const s of specs) {
    if (s.warmPhase === 'lazy') violations.push({ kind: 'unwarmed', passes: [s.pass], message: `${s.label} is registered as lazy, so it compiles when first asked for` })
  }
  // Not a violation: a frame behind the loader may draw it. A readiness report says whether one did.
  const unsweepable = specs.filter((s) => s.autoLayout && s.warmPhase !== 'studio').map((s) => ({ pass: s.pass, label: s.label }))

  // With some passes left out, what the others did cold is not this audit's to report.
  const everyPass = ENGINE_PASSES.every((name) => passes.includes(name))
  const extracted = new Map(specs.map((s) => [s.label, s]))
  const cold = (options.readiness?.pipelines ?? [])
    .map((p) => ({ ...p, pass: extracted.get(p.label)?.pass ?? p.pass, warmPhase: extracted.get(p.label)?.warmPhase ?? null, extracted: extracted.has(p.label) }))
    .filter((p) => everyPass || (p.pass !== null && passes.includes(p.pass)))
  for (const p of cold) {
    const did = [p.coldDraws && `${p.coldDraws} cold draws`, p.playCompiles && `${p.playCompiles} compiles in play`, p.lateCompiles && `${p.lateCompiles} late compiles`].filter(Boolean)
    violations.push({ kind: 'cold-draw', passes: p.pass === null ? null : [p.pass], message: `${p.label}: ${did.join(', ')} in ${p.views.slice(0, 4).join(', ')}${p.views.length > 4 ? ` and ${p.views.length - 4} more views` : ''}` })
  }
  const unnamed = options.readiness?.unnamed
  if (everyPass && unnamed && unnamed.coldDraws + unnamed.playCompiles + unnamed.lateCompiles > 0) {
    violations.push({ kind: 'cold-draw', passes: null, message: `not named in the report: ${unnamed.coldDraws} cold draws, ${unnamed.playCompiles} compiles in play, ${unnamed.lateCompiles} late compiles` })
  }

  const compilers = [...new Set(compile.map((c) => c.compiler))]
  const passRows = passes.map((pass): PassRow => {
    const own = specs.filter((s) => s.pass === pass), ownModules = moduleRows(own)
    const labels = (kind: DuplicateGroup['kind']) => sum(duplicates.filter((d) => d.kind === kind && d.passes.includes(pass)).map((d) => d.labels.length - 1))
    const timed: Partial<Record<Compiler['name'], CompileTotals>> = {}
    for (const name of compilers) timed[name] = compileTotals(compile.filter((c) => c.pass === pass && c.compiler === name))
    return {
      pass, modules: ownModules.length, entryPoints: sum(ownModules.map((m) => m.entryPoints)), psos: own.length,
      combos: sum(ownModules.map((m) => m.combos)), maxOverrides: Math.max(0, ...ownModules.map((m) => m.overrides.length)),
      compile: timed, redundant: labels('redundant'), stateVariants: labels('state-variant'),
      violations: violations.filter((v) => v.passes?.includes(pass)).length,
    }
  })
  const warmPhases: Record<string, number> = {}
  for (const s of specs) warmPhases[s.warmPhase ?? 'unrecorded'] = (warmPhases[s.warmPhase ?? 'unrecorded'] ?? 0) + 1
  const totalCompile: Partial<Record<Compiler['name'], CompileTotals>> = {}
  for (const name of compilers) totalCompile[name] = compileTotals(compile.filter((c) => c.compiler === name))
  return {
    budgets, passes: passRows, modules, duplicates, warmPhases, unsweepable, cold, violations,
    totals: {
      modules: modules.length, entryPoints: sum(modules.map((m) => m.entryPoints)), psos: specs.length,
      combos: sum(modules.map((m) => m.combos)), compile: totalCompile,
    },
  }
}

export interface CompileRank extends CompileRow {
  /** Of all the time (or bytes) of its compiler. */
  readonly sharePct: number
  /** Together with those above it. */
  readonly cumulativePct: number
  /** What the same label took in the readiness report or the trace. */
  readonly liveMs?: number
}

/** The first `top` rows of each compiler by time or by size, with the share they make up together. */
export function rankCompile(rows: readonly CompileRow[], by: 'ms' | 'spirvBytes', top: number, live: readonly LiveCompile[] = []): CompileRank[] {
  return [...Map.groupBy(rows, (r) => r.compiler).values()].flatMap((list) => {
    const total = sum(list.map((r) => r[by])) || 1
    let reached = 0
    return [...list].sort((a, b) => b[by] - a[by] || byText(`${a.pass}/${a.label}`, `${b.pass}/${b.label}`)).slice(0, top).map((r) => {
      reached += r[by]
      const seen = live.filter((l) => l.label === r.label).map((l) => l.compileMs)
      return { ...r, sharePct: round((r[by] / total) * 100), cumulativePct: round((reached / total) * 100), ...(seen.length ? { liveMs: Math.max(...seen) } : {}) }
    })
  })
}

// ── Report ───────────────────────────────────────────────────────────────────

export interface AuditInputs {
  readonly passes: readonly string[]
  readonly budgets?: Partial<Budgets>
  readonly compilers?: readonly Compiler[]
  readonly readiness?: ReadinessEvidence
  readonly trace?: readonly LiveCompile[]
  readonly top?: number
}

/** The whole report on these pipelines. It compiles them if there are `compilers`. */
export function auditShaders(specs: readonly PipelineSpec[], { passes, budgets, compilers = [], readiness, trace, top = 10 }: AuditInputs) {
  const compile = benchCompile(specs, compilers, budgets?.maxCompileMs ?? DEFAULT_BUDGETS.maxCompileMs)
  const audit = auditPermutations(specs, { passes, budgets, compile, readiness })
  const live = [...(readiness?.compiles ?? []), ...(trace ?? [])].sort((a, b) => b.compileMs - a.compileMs || byText(a.label, b.label))
  const notes: string[] = []
  const unrecorded = [...new Set(specs.filter((s) => !s.warmPhase).map((s) => s.pass))]
  if (unrecorded.length) notes.push(`${unrecorded.join(' and ')}: built from the page's descriptors, not its registrations, so there is no warm phase to check.`)
  if (audit.unsweepable.length) notes.push(`${audit.unsweepable.map((s) => s.label).join(', ')}: layout 'auto', which the warm sweep cannot draw. Cold in play unless a frame behind the loader draws it.`)
  if (readiness && readiness.verdict !== 'PASS' && readiness.verdict !== 'FAIL') notes.push(`The readiness run is ${readiness.verdict}: a pipeline it does not name may still be cold.`)
  if (trace && !trace.length) notes.push("The Chrome trace has no pipeline builds. Record it with Dawn's category (disabled-by-default-gpu.dawn).")
  if (compile.length) notes.push('Compile times are WGSL to SPIR-V with the start of the compiler process, without the driver.')
  return {
    mode: 'shader-audit' as const, ok: audit.violations.length === 0, compilers: compilers.map(({ name, version }) => ({ name, version })), ...audit,
    ...(compile.length ? { compile, slowest: rankCompile(compile, 'ms', top, live), largestSpirv: rankCompile(compile, 'spirvBytes', top, live) } : {}),
    ...(readiness ? { readinessVerdict: readiness.verdict } : {}),
    ...(readiness || trace ? { live } : {}),
    notes,
  }
}
export type ShaderAudit = ReturnType<typeof auditShaders>

type Table = { head: readonly string[]; rows: readonly (readonly (string | number)[])[] }

function renderTable({ head, rows }: Table, markdown: boolean): string {
  const cells = [head, ...rows].map((r) => r.map((c) => String(c).replaceAll('\n', ' ')))
  if (markdown) {
    const line = (r: readonly string[]) => `| ${r.map((c) => c.replaceAll('|', '\\|')).join(' | ')} |`
    return [line(cells[0]), `|${head.map(() => ' --- |').join('')}`, ...cells.slice(1).map(line)].join('\n')
  }
  const widths = head.map((_, col) => Math.max(...cells.map((r) => r[col].length)))
  return cells.map((r) => `  ${r.map((c, col) => c.padEnd(widths[col])).join('  ')}`.trimEnd()).join('\n')
}

const violationCount = (n: number) => (n ? `${n} violation${n === 1 ? '' : 's'}` : 'ok')
const KiB = (bytes: number) => (bytes / 1024).toFixed(1)
/** One figure of each compiler: just the figure if one ran, `naga 1 · tint 2` if both did. */
function perCompiler(totals: PassRow['compile'], show: (t: CompileTotals) => string): string {
  const parts = Object.entries(totals)
  return parts.length ? parts.map(([name, t]) => (parts.length > 1 ? `${name} ${show(t)}` : show(t))).join(' · ') : '-'
}

/** The report as text for a terminal, or as Markdown. `top` limits the lists. */
export function formatAudit(report: ShaderAudit, { markdown = false, top = 10 }: { markdown?: boolean; top?: number } = {}): string {
  const { totals, budgets } = report
  const out: string[] = []
  const section = (title: string, table: Table) => out.push('', markdown ? `### ${title}\n` : title, renderTable(table, markdown))
  const bullets = (title: string, lines: readonly string[]) => out.push('', markdown ? `### ${title}\n` : title, ...lines.map((l) => (markdown ? `- ${l}` : `  ${l}`)))
  const using = report.compilers.map((c) => `${c.name} ${c.version ?? ''}`.trim()).join(' and ')
  out.push(`${markdown ? '## Shader audit\n\n' : 'Shader audit: '}${totals.psos} pipelines from ${totals.modules} WGSL modules, ${totals.combos} sets of constants, ` +
    `${totals.entryPoints} entry points${using ? `, compiled with ${using}` : ''}. ${report.ok ? 'No violations.' : `${violationCount(report.violations.length)}.`}`, '')
  const cost = (r: Pick<PassRow, 'compile'>) => [perCompiler(r.compile, (t) => `${t.sumMs} / ${t.maxMs}`), perCompiler(r.compile, (t) => KiB(t.spirvBytes))]
  const duplicates = (redundant: number, state: number) => `${redundant}${state ? ` (+${state} by state)` : ''}`
  out.push(renderTable({
    head: ['Pass', 'Modules', 'PSOs', 'Unique Combos', 'Max Overrides', 'Compile ms (sum/max)', 'SPIR-V KiB', 'Duplicates', 'Status'],
    rows: [
      ...report.passes.map((p) => [p.pass, p.modules, p.psos, p.combos, p.maxOverrides, ...cost(p), duplicates(p.redundant, p.stateVariants), violationCount(p.violations)]),
      ['total', totals.modules, totals.psos, totals.combos, Math.max(0, ...report.passes.map((p) => p.maxOverrides)), ...cost(totals),
        duplicates(sum(report.passes.map((p) => p.redundant)), sum(report.passes.map((p) => p.stateVariants))), violationCount(report.violations.length)],
    ],
  }, markdown))
  if (report.violations.length) {
    const shown = report.violations.slice(0, Math.max(top, 10))
    bullets('Violations', [...shown.map((v) => `${v.kind}: ${v.message}`), ...(report.violations.length > shown.length ? [`and ${report.violations.length - shown.length} more (--json has all)`] : [])])
  }
  section(`Largest WGSL modules (cap ${budgets.maxOverrides} overrides)`, {
    head: ['Module', 'KiB', 'Lines', 'Entry points', 'Overrides', 'Booleans allow', 'PSOs', 'Combos'],
    rows: report.modules.slice(0, top).map((m) => [m.shader, KiB(m.bytes), m.lines, `${m.usedEntryPoints} of ${m.entryPoints}`, m.overrides.length, m.boolOverrides ? `2^${m.boolOverrides}` : 1, m.psos, m.combos]),
  })
  for (const [title, ranks] of [['Slowest to compile', report.slowest], ['Largest SPIR-V', report.largestSpirv]] as const) {
    if (!ranks) continue
    const live = ranks.some((r) => r.liveMs !== undefined)
    section(title, {
      head: ['Pipeline', 'Compiler', 'ms', 'SPIR-V KiB', 'Share', 'Cumulative', ...(live ? ['Live ms'] : [])],
      rows: ranks.map((r) => [r.label, r.compiler, round(r.ms), KiB(r.spirvBytes), `${r.sharePct}%`, `${r.cumulativePct}%`, ...(live ? [r.liveMs ?? '-'] : [])]),
    })
  }
  if (report.live?.length) {
    section('Live WebGPU compiles', {
      head: ['Pipeline', 'Pass', 'Source', 'Compiles', 'Slowest ms', 'Of that Tint'],
      rows: report.live.slice(0, top).map((l) => [l.label, l.pass ?? '-', l.source, l.count, l.compileMs, l.tintMs ?? '-']),
    })
  }
  const variants = report.duplicates.filter((d) => d.kind === 'state-variant')
  if (variants.length) bullets('Same shader and constants, different fixed state', variants.slice(0, top).map((d) => d.labels.join(', ')))
  bullets('Notes', [`Warm phases: ${Object.entries(report.warmPhases).map(([phase, n]) => `${phase} ${n}`).join(', ')}.`, ...report.notes])
  return out.join('\n')
}

// ── CLI ──────────────────────────────────────────────────────────────────────

const usage = `node engine/perf/shader-audit.ts [options]
Counts the engine's shader modules, override constants and pipelines, finds redundant, unwarmed and cold ones, and times
the WGSL compiler on them. No browser and no GPU.
  --pass all|core|NAME     all (default): ${ENGINE_PASSES.join(', ')}
                           core: ${CORE_ENGINE_PASSES.join(', ')} (what shader-isa.mjs calls all)
  --bench-compile          compile every pipeline to SPIR-V on the CPU and rank time and size
  --compiler naga|tint|auto  naga (default); tint: Dawn's as well, and it must be there; auto: Tint as well if it is there
  --readiness FILE         report.json of readiness.mjs: its cold draws and compiles in play are violations
  --chrome-trace FILE      Chrome trace with Dawn's category: live compile times
  --max-overrides N        override declarations in one module (default ${DEFAULT_BUDGETS.maxOverrides})
  --max-psos-per-pass N    pipelines of one pass (default ${DEFAULT_BUDGETS.maxPsosPerPass})
  --max-compile-ms N       offline compile of one pipeline, with --bench-compile (default ${DEFAULT_BUDGETS.maxCompileMs})
  --top N                  length of the ranked lists (default 10)
  --json | --md            print JSON or Markdown instead of text
  --out FILE               after printing, save the JSON (with --md the Markdown)
  --strict                 exit 1 on any violation
  --help, -h               this help
Exit codes: 0 done, 1 violations with --strict, 2 bad flags or files, or a missing compiler.`

function parseOptions(argv: readonly string[]) {
  const value = { type: 'string' } as const, flag = { type: 'boolean' } as const
  const { values } = parseArgs({ args: [...argv], options: {
    help: { type: 'boolean', short: 'h' }, json: flag, md: flag, strict: flag, 'bench-compile': flag, pass: value, compiler: value, readiness: value,
    'chrome-trace': value, 'max-overrides': value, 'max-psos-per-pass': value, 'max-compile-ms': value, top: value, out: value,
  } })
  for (const [name, given] of Object.entries(values)) if (typeof given === 'string' && !given.trim()) throw new UsageError(`missing value for --${name}`)
  const limit = (name: 'max-overrides' | 'max-psos-per-pass' | 'max-compile-ms' | 'top', fallback: number, whole = true) => {
    const given = values[name]
    const n = given === undefined ? fallback : Number(given)
    if (!Number.isFinite(n) || n < (name === 'top' ? 1 : 0) || (whole && !Number.isSafeInteger(n))) throw new UsageError(`--${name} cannot be ${given}`)
    return n
  }
  const asked = values.pass ?? 'all', pass = enginePassName(asked)
  const passes = asked === 'all' ? ENGINE_PASSES : asked === 'core' ? CORE_ENGINE_PASSES : ENGINE_PASSES.filter((name) => name === pass)
  if (!passes.length) throw new UsageError(`unknown --pass '${asked}'. Expected all, core or one of: ${ENGINE_PASSES.join(', ')}`)
  if (values.json && values.md) throw new UsageError('use --json or --md, not both')
  if (values['max-compile-ms'] !== undefined && !values['bench-compile']) throw new UsageError('--max-compile-ms needs --bench-compile')
  if (values.compiler !== undefined) parseCompilerChoice(values.compiler)
  return {
    ...values, passes, top: limit('top', 10),
    budgets: {
      maxOverrides: limit('max-overrides', DEFAULT_BUDGETS.maxOverrides), maxPsosPerPass: limit('max-psos-per-pass', DEFAULT_BUDGETS.maxPsosPerPass),
      maxCompileMs: limit('max-compile-ms', DEFAULT_BUDGETS.maxCompileMs, false),
    },
  }
}

/** The compilers to time. One that is asked for by name must be there, also when nothing is timed. */
function chooseCompilers(choice: string | undefined, bench: boolean): Compiler[] {
  if (!bench && (choice === undefined || choice === 'auto')) return []
  const { compiler, compilerBin, compilerVersion } = resolveCompiler(choice ?? 'naga')
  if (!bench) return []
  if (compiler !== 'tint') return [{ name: 'naga', bin: compilerBin, version: compilerVersion }]
  const tint: Compiler = { name: 'tint', bin: compilerBin, version: compilerVersion }
  let naga: string
  try { naga = findNaga() } catch { return [tint] }
  return [{ name: 'naga', bin: naga, version: compilerVersionOf('naga', naga) }, tint]
}

function readJson(path: string): unknown {
  let source: string
  try {
    const input = statSync(path)
    if (!input.isFile()) throw new UsageError('it is not a regular file')
    if (input.size > 256 * 1024 * 1024) throw new UsageError('it is over 256 MiB')
    source = readFileSync(path, 'utf8')
  } catch (e) {
    throw new UsageError(`cannot read ${path}: ${e instanceof Error ? e.message : e}`)
  }
  try { return JSON.parse(source) } catch (e) { throw new UsageError(`${path} is not JSON: ${e instanceof Error ? e.message : e}`) }
}

function print(message: string): Promise<void> {
  return new Promise((done, failed) => { process.stdout.write(message, (e) => (e ? failed(e) : done())) })
}

/** Runs the command and gives its exit code: 1 for violations with `--strict`, else 0. It throws where the command exits with 2. */
export async function runShaderAudit(argv: readonly string[], output: (message: string) => Promise<void> = print): Promise<number> {
  const opts = parseOptions(argv)
  if (opts.help) {
    await output(`${usage}\n`)
    return 0
  }
  // All that can be wrong with the command is found before the work starts.
  const inputs = [opts.readiness, opts['chrome-trace']]
  if (opts.out !== undefined) validateOutPath(opts.out, inputs)
  const readiness = opts.readiness === undefined ? undefined : readReadiness(readJson(opts.readiness))
  const trace = opts['chrome-trace'] === undefined ? undefined : readChromeTrace(readJson(opts['chrome-trace']))
  const compilers = chooseCompilers(opts.compiler, !!opts['bench-compile'])
  const report = auditShaders(await extractSpecs(opts.passes), { passes: opts.passes, budgets: opts.budgets, compilers, readiness, trace, top: opts.top })
  const json = `${JSON.stringify(report, null, 2)}\n`
  const shown = opts.json ? json : `${formatAudit(report, { markdown: opts.md, top: opts.top })}\n`
  await output(shown)
  if (opts.out !== undefined) writeOutPayload(opts.out, opts.md ? shown : json, inputs)
  return opts.strict && !report.ok ? 1 : 0
}

if (import.meta.main) {
  try { process.exitCode = await runShaderAudit(process.argv.slice(2)) }
  catch (e) {
    console.error(`shader-audit: ${e instanceof Error ? e.message : e}`)
    process.exitCode = 2
  }
}
