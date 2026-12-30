// Fast static check of a rule's JavaScript source before starting a trial world (#2877).
//
// Uses TypeScript 7 (`@typescript/native`) in-memory against `rule-world.d.ts` so made-up `world`
// functions, misspelled fields, unknown names, missing required arguments and syntax errors are all
// reported together in milliseconds instead of spending minutes on model retries.
//
// A wrong refusal wastes minutes of model time on a rule that worked, so only clear mistakes refuse;
// possible nulls and other type mismatches never refuse on their own (they are added as short hints
// only when the rule is already refused). If `@typescript/native` is not installed (as in the
// packaged dedicated server), the check logs one line and skips straight to the trial.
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

/** Diagnostic codes for undeclared identifiers / unavailable globals (e.g. `setTimeout`, `console`, `foo`). */
const UNKNOWN_NAME_CODES = new Set([
  2304, 2307, 2552, 2580, 2581, 2582, 2583, 2584, 2591, 2592, 2593, 2662, 2663,
])

/** Diagnostic codes for unknown or misspelled fields in object literals passed to typed options. */
const EXCESS_PROPERTY_CODES = new Set([2353, 2561])

/** Maximum hints appended when a rule is already refused. */
const HINTS_MOST = 4

let cachedDts = null
let cachedKnownTypes = null
let warnedMissing = false

/** Reads `rule-world.d.ts` once and caches its text. */
export function ruleWorldDts() {
  if (cachedDts === null) cachedDts = readFileSync(RULE_WORLD_DTS_PATH, 'utf8')
  return cachedDts
}

/** Named interfaces declared in `rule-world.d.ts`, used to recognise typos on known world/event types. */
function knownTypesOf(dts) {
  if (dts === cachedDts && cachedKnownTypes) return cachedKnownTypes
  const names = new Set()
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

/** Whether a diagnostic is a clear mistake that should refuse the rule before starting a trial. */
function isRefusal(diag, syntactic, knownTypes) {
  if (syntactic) return true
  const code = diag.code
  const text = String(diag.text ?? '')
  if (UNKNOWN_NAME_CODES.has(code)) return true
  if (EXCESS_PROPERTY_CODES.has(code)) return true
  if (code === 2555) return true
  if (code === 2554) {
    // Refuse missing required arguments (`got < min`), not extra arguments (which JS ignores).
    const m = /^Expected (\d+)(?:-\d+)? arguments?, but got (\d+)\./.exec(text)
    return !!(m && Number(m[2]) < Number(m[1]))
  }
  if (code === 2339 || code === 2551) {
    const m = /does not exist on type '([A-Za-z_][A-Za-z0-9_]*)'\./.exec(text)
    if (!m) return false
    // Any unknown member on `World` is always a mistake; on other known rule types, refuse only
    // close-match misspellings (2551 "Did you mean ...?").
    if (m[1] === 'World') return true
    if (code === 2551 && knownTypes.has(m[1])) return true
  }
  return false
}

/** Turns a TypeScript diagnostic into one short, model-actionable line with a 1-based line number. */
function formatDiag(diag) {
  const line = (diag.startPosition?.line ?? 0) + 1
  let text = String(diag.text ?? '').trim()
  // Strip compiler-config advice that makes no sense inside the QuickJS rule sandbox.
  if (diag.code === 2580 || diag.code === 2584 || diag.code === 2591 || diag.code === 2593) {
    const cut = text.indexOf(' Do you need ')
    if (cut > 0) text = `${text.slice(0, cut).replace(/\.$/, '')} (not available in rules).`
  }
  const excess = /^Object literal may only specify known properties, (?:and|but) ('[^']+') does not exist in type ('[^']+')\.(?:\s*Did you mean to write ('[^']+')\?)?/.exec(text)
  if (excess) {
    text = excess[3]
      ? `unknown field ${excess[1]} in ${excess[2]} (did you mean ${excess[3]}?)`
      : `unknown field ${excess[1]} in ${excess[2]}`
  }
  return `line ${line}: ${text}`
}

/** Formats refusal errors (and optional hints) into the single string sent back to the model. */
function formatWhy(errors, hints) {
  const head = errors.length === 1
    ? `the rule has a problem before running: ${errors[0]}`
    : `the rule has ${errors.length} problems before running:\n${errors.map((e) => `- ${e}`).join('\n')}`
  if (!hints.length) return head
  return `${head}\nAlso check:\n${hints.slice(0, HINTS_MOST).map((h) => `- ${h}`).join('\n')}`
}

function isMissingPackageError(err) {
  const code = err?.code
  return code === 'ERR_MODULE_NOT_FOUND' || code === 'MODULE_NOT_FOUND'
}

/**
 * Opens a reusable static rule checker backed by one `@typescript/native` API instance and base snapshot.
 * Call `close()` (or use `Symbol.dispose`) when done so the native worker process is terminated.
 *
 * If `@typescript/native` is not installed, logs one line and returns a no-op checker (`skipped: true`).
 *
 * @param {{ load?: () => Promise<any>, log?: (msg: string) => void, dts?: string }} [opts]
 * @returns {Promise<{ available: boolean, check(source: string): { ok: boolean, skipped: boolean, errors: string[], hints: string[], why: string }, close(): void, [Symbol.dispose](): void }>}
 */
export async function openRuleChecker({ load = defaultLoadNative, log, dts } = {}) {
  let native
  try {
    native = await load()
  } catch (err) {
    const emit = log ?? (!warnedMissing ? ((msg) => console.warn(msg)) : null)
    if (!log) warnedMissing = true
    if (emit) {
      emit(
        isMissingPackageError(err)
          ? 'rule-check: @typescript/native is not installed; skipping rule type check'
          : `rule-check: @typescript/native could not be loaded (${String(err?.message ?? err).slice(0, 120)}); skipping rule type check`,
      )
    }
    const noop = {
      available: false,
      check() { return { ok: true, skipped: true, errors: [], hints: [], why: '' } },
      close() {},
      [Symbol.dispose]() {},
    }
    return noop
  }

  const dtsText = dts ?? ruleWorldDts()
  const knownTypes = knownTypesOf(dtsText)
  const { API, createFileSystemWithLib, createFileSystemLayer } = native
  const api = new API()
  let baseSnapshot = null
  let baseProgram = null
  let closed = false

  try {
    baseSnapshot = api.createSnapshot({
      fileSystem: createFileSystemWithLib([
        [WORLD_FILE, dtsText],
        [RULE_FILE, ''],
      ]),
      createPrograms: [{ rootFiles: [WORLD_FILE, RULE_FILE], compilerOptions: COMPILER_OPTIONS }],
    })
    baseProgram = baseSnapshot.operation.createdPrograms[0]
  } catch (err) {
    try { baseProgram?.dispose() } catch { /* closing after failed init */ }
    try { baseSnapshot?.dispose() } catch { /* closing after failed init */ }
    try { api.close() } catch { /* closing after failed init */ }
    throw err
  }

  const programId = baseProgram.id

  function check(source) {
    if (closed) throw new Error('rule checker is closed')
    const snap = baseSnapshot.update({
      fileSystem: createFileSystemLayer([[RULE_FILE, String(source)]]),
      ensurePrograms: true,
    })
    let program = null
    try {
      program = snap.getProgram(programId)
      const syntactic = program.getSyntacticDiagnostics(RULE_FILE)
      const semantic = program.getSemanticDiagnostics(RULE_FILE)
      const errors = []
      const hints = []
      const seenErrors = new Set()
      const seenHints = new Set()

      for (const diag of syntactic) {
        const msg = formatDiag(diag)
        if (!seenErrors.has(msg)) { seenErrors.add(msg); errors.push(msg) }
      }
      for (const diag of semantic) {
        const msg = formatDiag(diag)
        if (isRefusal(diag, false, knownTypes)) {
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

  function close() {
    if (closed) return
    closed = true
    try { baseProgram?.dispose() } catch { /* best-effort disposal */ }
    try { baseSnapshot?.dispose() } catch { /* best-effort disposal */ }
    try { api.close() } catch { /* best-effort disposal */ }
  }

  return {
    available: true,
    check,
    close,
    [Symbol.dispose]: close,
  }
}

/** One-shot helper: opens a checker, checks one rule's source, and closes the API immediately. */
export async function checkRule(source, opts) {
  const checker = await openRuleChecker(opts)
  try {
    return checker.check(source)
  } finally {
    checker.close()
  }
}
