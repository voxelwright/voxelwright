// Fast static check of a rule's JavaScript source before starting a trial world (#2877).
//
// Uses TypeScript 7 (`@typescript/native`) in-memory against `rule-world.d.ts` so made-up `world`
// functions, misspelled fields, unknown names, missing required arguments and syntax errors are all
// reported together in milliseconds instead of spending minutes on model retries.
//
// A wrong refusal wastes minutes of model time on a rule that worked, so only clear mistakes refuse;
// possible nulls and other type mismatches never refuse on their own (they are added as short hints
// only when the rule is already refused). Neither does a name or a `world` member that the rule makes
// itself (`count = 0`, `world.far = ...`): the sandbox runs both. If the checker is not installed (as in
// the packaged dedicated server), will not start or fails, it logs one line and the trial alone decides.
import type { RequestFileEntries, CreateFileSystemWithLibOptions, CreateFileSystemOptions } from '@typescript/native/fs'
import type { RequestFileSystem } from '@typescript/native/proto'
import type { API } from '@typescript/native/sync'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

export const RULE_WORLD_DTS_PATH = fileURLToPath(new URL('./rule-world.d.ts', import.meta.url))

const WORLD_FILE = '/world.d.ts'
const RULE_FILE = '/rule.js'

const COMPILER_OPTIONS = Object.freeze({
  strict: true,
  noImplicitAny: false,
  allowJs: true,
  checkJs: true,
  noEmit: true,
  lib: ['lib.es2023.d.ts'],
  types: [],
})

/** A diagnostic of the checker's, as far as it is read here. */
interface Diag { code: number; text?: string; startPosition?: { line?: number } }
/** What checking one rule gave: `why` is what the model is told when it is refused. */
export interface Checked { ok: boolean; skipped: boolean; errors: string[]; hints: string[]; why: string }
/** A checker held open over many rules. */
export interface RuleChecker { available: boolean; check(source: string): Checked; close(): void; [Symbol.dispose](): void }
/** How a checker is opened: how the native package is loaded, where its one line goes, and the types rules are held to. */
export interface CheckerOptions { load?: typeof defaultLoadNative; log?: (msg: string) => void; dts?: string }

/** Diagnostic codes for undeclared identifiers / unavailable globals (e.g. `setTimeout`, `console`, `foo`). */
const UNKNOWN_NAME_CODES = new Set([
  2304, 2307, 2552, 2580, 2581, 2582, 2583, 2584, 2591, 2592, 2593, 2662, 2663,
])

/** Diagnostic codes for unknown or misspelled fields in object literals passed to typed options. */
const EXCESS_PROPERTY_CODES = new Set([2353, 2561])

/** Maximum hints appended when a rule is already refused. */
const HINTS_MOST = 4

let cachedDts: string | null = null
let cachedKnownTypes: Set<string> | null = null
let warnedMissing = false

/** Reads `rule-world.d.ts` once and caches its text. */
export function ruleWorldDts() {
  if (cachedDts === null) cachedDts = readFileSync(RULE_WORLD_DTS_PATH, 'utf8')
  return cachedDts
}

/** Named interfaces declared in `rule-world.d.ts`, used to recognise typos on known world/event types. */
function knownTypesOf(dts: string) {
  if (dts === cachedDts && cachedKnownTypes) return cachedKnownTypes
  const names = new Set<string>()
  for (const m of dts.matchAll(/^(?:export\s+)?interface\s+([A-Za-z_][A-Za-z0-9_]*)\b/gm)) names.add(m[1])
  if (dts === cachedDts) cachedKnownTypes = names
  return names
}

/** Default loader for the optional `@typescript/native` devDependency. */
async function defaultLoadNative() {
  const [{ API }, { createFileSystemWithLib, createFileSystemLayer }] = await Promise.all([
    import('@typescript/native/sync'),
    import('@typescript/native/fs'),
  ])
  return { API, createFileSystemWithLib, createFileSystemLayer }
}

const escaped = (name: string) => name.replace(/[$]/g, '\\$&')

/**
 * Whether the rule gives `name` a value itself, as a global or on an object: `count = 0`,
 * `globalThis.count = 0`, `world.far = ...`, `[a, b] = ...`, `for (k of ...)`. A `const` or `let` does not
 * count: one the checker cannot find is out of its scope. Read from the text, so it can say yes too often
 * (a comment, a string); that only leaves the rule to the trial.
 */
function assigns(source: string, name: string) {
  const n = `(?<![\\w$])${escaped(name)}(?![\\w$])`
  return new RegExp(`(?<!\\b(?:const|let|var)\\s+)${n}(?:['"]\\])?\\s*(?:=(?![=>])|(?:\\?\\?|\\|\\||&&)=)`).test(source) ||
    new RegExp(`\\bfor\\s*\\(\\s*${n}\\s+(?:of|in)\\b`).test(source) ||
    new RegExp(`(?:^|[;{}\\n(])\\s*[[{][^;=\\n]*${n}[^;=\\n]*[\\]}]\\s*=(?![=>])`).test(source)
}

/** Whether the rule asks if `name` is there before it uses it: `typeof name`, `world.name?.()`, `if (world.name)`. */
function probes(source: string, name: string) {
  const n = `(?:[\\w$]+\\.)?(?<![\\w$])${escaped(name)}(?![\\w$])`
  return new RegExp(`\\btypeof\\s+${n}|${n}\\s*(?:\\?|&&|\\|\\|)|\\bif\\s*\\(\\s*!?\\s*${n}\\s*\\)|!\\s*${n}(?!\\s*[(.[])`).test(source)
}

/** The unknown name, or the unknown member and the type it was looked for on, that a diagnostic is about. */
function unknownIn(diag: Diag): { name?: string | undefined; on?: string } {
  const text = String(diag.text ?? '')
  if (UNKNOWN_NAME_CODES.has(diag.code)) return { name: /^Cannot find name '([^']+)'/.exec(text)?.[1] }
  if (diag.code !== 2339 && diag.code !== 2551) return {}
  const m = /^Property '([^']+)' does not exist on type '([A-Za-z_][A-Za-z0-9_]*)'\./.exec(text)
  return m ? { name: m[1], on: m[2] } : {}
}

/** Whether what the checker cannot find is the rule's own doing (it makes it, or asks first if it is there), so it is no problem at all. */
function ownDoing(diag: Diag, source: string) {
  const { name, on } = unknownIn(diag)
  if (!name) return false
  if (assigns(source, name)) return true
  // Reading a name that is nowhere stops a rule even inside `if (name)`; only `typeof` asks safely.
  if (!on) return new RegExp(`\\btypeof\\s+${escaped(name)}(?![\\w$])`).test(source)
  // A near miss of a real member (2551 "Did you mean ...?") is a misspelling, asked about or not.
  return diag.code === 2339 && probes(source, name)
}

/** Whether a diagnostic is a clear mistake that should refuse the rule before starting a trial. */
function isRefusal(diag: Diag, knownTypes: Set<string>) {
  const code = diag.code
  if (UNKNOWN_NAME_CODES.has(code)) return true
  if (EXCESS_PROPERTY_CODES.has(code)) return true
  if (code === 2555) return true
  if (code === 2554) {
    // Refuse missing required arguments (`got < min`), not extra arguments (which JS ignores).
    const m = /^Expected (\d+)(?:-\d+)? arguments?, but got (\d+)\./.exec(String(diag.text ?? ''))
    return !!(m && Number(m[2]) < Number(m[1]))
  }
  // Any unknown member of `World` refuses; on the other known rule types only a near miss does (2551).
  const { on } = unknownIn(diag)
  return on === 'World' || (code === 2551 && knownTypes.has(on as string)) // 2551 names its type
}

/** Turns a TypeScript diagnostic into one short, model-actionable line with a 1-based line number. */
function formatDiag(diag: Diag) {
  const line = (diag.startPosition?.line ?? 0) + 1
  let text = String(diag.text ?? '').trim().replace(/\bWithId<(\w+)>/g, '$1')
  // Strip compiler-config advice that makes no sense inside the QuickJS rule sandbox.
  const cut = text.indexOf(' Do you need ')
  if (cut > 0) text = UNKNOWN_NAME_CODES.has(diag.code) ? `${text.slice(0, cut).replace(/\.$/, '')} (not available in rules).` : text.slice(0, cut)
  const excess = /^Object literal may only specify known properties, (?:and|but) ('[^']+') does not exist in type ('[^']+')\.(?:\s*Did you mean to write ('[^']+')\?)?/.exec(text)
  if (excess) {
    text = excess[3]
      ? `unknown field ${excess[1]} in ${excess[2]} (did you mean ${excess[3]}?)`
      : `unknown field ${excess[1]} in ${excess[2]}`
  }
  return `line ${line}: ${text}`
}

/** Formats refusal errors (and optional hints) into the single string sent back to the model. */
function formatWhy(errors: string[], hints: string[]) {
  const head = errors.length === 1
    ? `the rule has a problem before running: ${errors[0]}`
    : `the rule has ${errors.length} problems before running:\n${errors.map((e) => `- ${e}`).join('\n')}`
  if (!hints.length) return head
  return `${head}\nAlso check:\n${hints.slice(0, HINTS_MOST).map((h) => `- ${h}`).join('\n')}`
}

function isMissingPackageError(err: unknown) {
  const code = (err as NodeJS.ErrnoException | null | undefined)?.code
  return code === 'ERR_MODULE_NOT_FOUND' || code === 'MODULE_NOT_FOUND'
}

const SKIPPED = (): Checked => ({ ok: true, skipped: true, errors: [], hints: [], why: '' })

/**
 * Opens a reusable static rule checker backed by one `@typescript/native` API instance and base snapshot.
 * Call `close()` (or use `Symbol.dispose`) when done so the native worker process is terminated.
 *
 * If `@typescript/native` is not installed or will not start, logs one line and returns a no-op checker
 * (`skipped: true`); one that fails later logs one line and skips every check from then on.
 */
export async function openRuleChecker({ load = defaultLoadNative, log, dts }: CheckerOptions = {}): Promise<RuleChecker> {
  let api: API<false> | null = null
  let baseSnapshot: ReturnType<API<false>['createSnapshot']> | null = null
  let baseProgram: import('@typescript/native/sync').Program<import('@typescript/native/async').SyntheticProjectId> | null = null
  let layer: ((files: RequestFileEntries, options?: CreateFileSystemOptions) => RequestFileSystem) | null = null
  let knownTypes: Set<string> | null = null
  let closed = false
  let broken = false

  function dispose() {
    for (const end of [() => baseProgram?.dispose(), () => baseSnapshot?.dispose(), () => api?.close()]) {
      try { end() } catch { /* best-effort disposal */ }
    }
  }

  try {
    const { API, createFileSystemWithLib, createFileSystemLayer } = await load()
    const dtsText = dts ?? ruleWorldDts()
    knownTypes = knownTypesOf(dtsText)
    layer = createFileSystemLayer
    api = new API()
    baseSnapshot = api.createSnapshot({
      fileSystem: createFileSystemWithLib([
        [WORLD_FILE, dtsText],
        [RULE_FILE, ''],
      ]),
      createPrograms: [{ rootFiles: [WORLD_FILE, RULE_FILE], compilerOptions: COMPILER_OPTIONS }],
    })
    baseProgram = baseSnapshot.operation.createdPrograms![0]!
  } catch (err) {
    dispose()
    const emit = log ?? (!warnedMissing ? ((msg: string) => console.warn(msg)) : null)
    if (!log) warnedMissing = true
    emit?.(
      isMissingPackageError(err)
        ? 'rule-check: @typescript/native is not installed; skipping rule type check'
        : `rule-check: @typescript/native could not be started (${String((err as Error | null | undefined)?.message ?? err).slice(0, 120)}); skipping rule type check`,
    )
    return { available: false, check: SKIPPED, close() {}, [Symbol.dispose]() {} }
  }

  const programId = baseProgram!.id

  function diagnose(text: string) {
    const snap = baseSnapshot!.update({
      fileSystem: layer!([[RULE_FILE, text]]),
      ensurePrograms: true,
    })
    let program: import('@typescript/native/sync').Program<import('@typescript/native/async').SyntheticProjectId> | null | undefined = null
    try {
      program = snap.getProgram(programId)
      const syntactic = program!.getSyntacticDiagnostics(RULE_FILE)
      const semantic = program!.getSemanticDiagnostics(RULE_FILE)
      const errors: string[] = []
      const hints: string[] = []
      const seenErrors = new Set<string>()
      const seenHints = new Set<string>()

      for (const diag of syntactic) {
        const msg = formatDiag(diag)
        if (!seenErrors.has(msg)) { seenErrors.add(msg); errors.push(msg) }
      }
      for (const diag of semantic) {
        if (ownDoing(diag, text)) continue
        const msg = formatDiag(diag)
        if (isRefusal(diag, knownTypes!)) {
          if (!seenErrors.has(msg)) { seenErrors.add(msg); errors.push(msg) }
        } else if (
          !(diag.code === 2339 && /does not exist on type 'never'\./.test(String(diag.text ?? ''))) &&
          !seenHints.has(msg)
        ) {
          seenHints.add(msg)
          hints.push(msg)
        }
      }

      return {
        ok: errors.length === 0,
        skipped: false,
        errors,
        hints,
        why: errors.length ? formatWhy(errors, hints) : '',
      }
    } finally {
      try { program?.dispose() } catch { /* best-effort disposal */ }
      try { snap.dispose() } catch { /* best-effort disposal */ }
    }
  }

  function check(source: string) {
    if (closed) throw new Error('rule checker is closed')
    if (broken) return SKIPPED()
    try {
      return diagnose(String(source))
    } catch (err) {
      // The checker failing is not the rule failing: say so once, and leave this rule and the rest to their trials.
      broken = true
      ;(log ?? ((msg) => console.warn(msg)))(`rule-check: the type checker failed (${String((err as Error | null | undefined)?.message ?? err).slice(0, 120)}); skipping rule type check`)
      return SKIPPED()
    }
  }

  function close() {
    if (closed) return
    closed = true
    dispose()
  }

  return {
    available: true,
    check,
    close,
    [Symbol.dispose]: close,
  }
}

/** One-shot helper: opens a checker, checks one rule's source, and closes the API immediately. */
export async function checkRule(source: string, opts?: CheckerOptions) {
  const checker = await openRuleChecker(opts)
  try {
    return checker.check(source)
  } finally {
    checker.close()
  }
}
