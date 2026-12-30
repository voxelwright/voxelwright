// Proof that converting a file to TypeScript left its code alone (#2877).
//
//   node scripts/typescript/same-code.ts [--base <ref>]
//
// For every JavaScript file of the base commit that is now a TypeScript file of the same name, both versions go through
// esbuild with the same settings, which drop types, comments and whitespace. What is left must be the same, byte for
// byte. Only the extension in the path of a renamed file may differ, and a path that surely names a renamed file must
// carry the new one. The base is where the branch left origin/main unless --base names another.
//
// It also prints how many type escapes each TypeScript file gained since the base (escapes.ts), and fails on a new
// `@ts-ignore` or `@ts-nocheck`. A converted file starts from none.
//
// A file whose code had to change goes into same-code-exceptions.json with a reason and the hash this tool prints. The
// hash covers both versions, so a later change to either is a difference again.
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join, posix } from 'node:path'
import { parseArgs } from 'node:util'
import { countEscapes, ESCAPES, FORBIDDEN } from './escapes.ts'
import { isJavaScript } from './js-count.ts'
import { type PathToken, pathTokens, ReferenceFinder } from './references.ts'
import { baseCommit, esbuild, git, Refusal, ROOT, run, trackedFiles } from './repo.ts'

export const EXCEPTIONS = 'scripts/typescript/same-code-exceptions.json'
const TYPESCRIPT = ['.ts', '.mts', '.cts', '.tsx']

/** Files that were JavaScript in `before` and are TypeScript in `now`. */
export function convertedFiles(before: ReadonlySet<string>, now: ReadonlySet<string>): Map<string, string> {
  const renames = new Map<string, string>()
  for (const from of before) {
    if (!isJavaScript(from) || now.has(from)) continue
    const stem = from.slice(0, -posix.extname(from).length)
    const to = TYPESCRIPT.map((ext) => stem + ext).find((path) => now.has(path) && !before.has(path))
    if (to) renames.set(from, to)
  }
  return renames
}

/** The code that runs, on one form: no types, comments or spare whitespace. Names, order and syntax stay as written. */
function runningCode(path: string, source: string): string {
  const typed = TYPESCRIPT.includes(posix.extname(path)), jsx = path.endsWith('x')
  try {
    return esbuild.transformSync(source, {
      loader: typed ? (jsx ? 'tsx' : 'ts') : jsx ? 'jsx' : 'js',
      minifyWhitespace: true, minifyIdentifiers: false, minifySyntax: false, treeShaking: false,
      legalComments: 'none', charset: 'utf8', target: 'esnext', logLevel: 'silent', jsx: 'preserve',
      // As Node's type stripping has it: an import is kept unless it says `type`, and a declared field is a field.
      tsconfigRaw: { compilerOptions: { verbatimModuleSyntax: true, useDefineForClassFields: true } },
    }).code
  } catch (error) {
    throw new Refusal(`${path}: ${error instanceof Error ? error.message : String(error)}`)
  }
}

/** Null when the two are the same code; else what differs first. `finder` knows the renames and the base's files. */
export function difference(from: string, before: string, to: string, now: string, finder: ReferenceFinder): { why: string; hash: string } | null {
  const a = runningCode(from, before), b = runningCode(to, now)
  if (a === b && ![...finder.references(from, a)].some((r) => r.kind === 'sure')) return null
  const hash = createHash('sha256').update(a).update('\0').update(b).digest('hex').slice(0, 16)
  const near = (code: string, at: number) => JSON.stringify(code.slice(Math.max(0, at - 40), at + 60))
  const differs = (i: number, j: number) => ({ why: `was ${near(a, i)}\n    now ${near(b, j)}`, hash })
  const old: PathToken[] = [...pathTokens(a)], fresh: PathToken[] = [...pathTokens(b)]
  let i = 0, j = 0
  for (let n = 0; n < Math.max(old.length, fresh.length) + 1; n++) {
    const x = old[n], y = fresh[n], left = a.slice(i, x?.at), right = b.slice(j, y?.at)
    if (left !== right) {
      let same = 0
      while (same < left.length && left[same] === right[same]) same++
      return differs(i + same, j + same)
    }
    if (!x || !y) return x || y ? differs(x?.at ?? a.length, y?.at ?? b.length) : null
    const reference = finder.classify(from, a, x)
    if (reference?.kind === 'sure' && y.ext !== posix.extname(reference.to).slice(1)) return { why: `${JSON.stringify(y.text)} still names ${reference.to} by an old name`, hash }
    if (x.ext !== y.ext && !(reference && TYPESCRIPT.includes(`.${y.ext}`))) return differs(x.at, y.at)
    i = x.at + x.ext.length; j = y.at + y.ext.length
  }
  return null
}

interface Exception { code: string; reason: string }

function readExceptions(root: string): Map<string, Exception> {
  const path = join(root, EXCEPTIONS)
  if (!existsSync(path)) return new Map()
  const value: unknown = JSON.parse(readFileSync(path, 'utf8'))
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Refusal(`${EXCEPTIONS} must be an object of files`)
  return new Map(Object.entries(value).map(([file, entry]: [string, unknown]) => {
    const code: unknown = typeof entry === 'object' && entry !== null ? Reflect.get(entry, 'code') : undefined
    const reason: unknown = typeof entry === 'object' && entry !== null ? Reflect.get(entry, 'reason') : undefined
    if (typeof code !== 'string' || typeof reason !== 'string' || !reason.trim()) throw new Refusal(`${EXCEPTIONS}: ${file} needs "code" and a "reason"`)
    return [file, { code, reason }]
  }))
}

/** What each changed TypeScript file gained, as lines to print, and how many of those files may not. */
function escapesAdded(root: string, base: string, before: ReadonlySet<string>, now: ReadonlySet<string>): { lines: string[]; forbidden: number } {
  const lines: string[] = []
  let forbidden = 0
  const changed = git(root, 'diff', '--name-only', '--no-renames', '-z', base).split('\0')
  for (const path of changed.filter((file) => now.has(file) && TYPESCRIPT.includes(posix.extname(file)))) {
    const has = countEscapes(path, readFileSync(join(root, path), 'utf8')), had = before.has(path) ? countEscapes(path, git(root, 'show', `${base}:${path}`)) : null
    const added = ESCAPES.map((name) => ({ name, n: has[name] - (had?.[name] ?? 0) })).filter(({ n }) => n > 0)
    if (!added.length) continue
    const refused = added.filter(({ name }) => FORBIDDEN.includes(name))
    if (refused.length) forbidden++
    lines.push(`${refused.length ? 'FAIL ' : ''}${path}: ${added.map(({ name, n }) => `${name} ${n}`).join(', ')}${refused.length ? ` (${refused.map(({ name }) => name).join(' and ')} not allowed: fix the type, or use @ts-expect-error with a reason)` : ''}`)
  }
  return { lines, forbidden }
}

function main(): number {
  const { values } = parseArgs({ options: { root: { type: 'string', default: ROOT }, base: { type: 'string' } } })
  const root = values.root, base = baseCommit(root, values.base)
  const before = trackedFiles(root, base), now = new Set([...trackedFiles(root)].filter((f) => existsSync(join(root, f)))), renames = convertedFiles(before, now)
  const finder = new ReferenceFinder(before, renames), exceptions = readExceptions(root)
  let failed = 0, excused = 0
  for (const [from, to] of renames) {
    const found = difference(from, git(root, 'show', `${base}:${from}`), to, readFileSync(join(root, to), 'utf8'), finder)
    if (!found) continue
    const exception = exceptions.get(to)
    if (exception?.code === found.hash) { excused++; console.log(`excepted ${to}: ${exception.reason}`); continue }
    failed++
    console.error(`FAIL ${to} does not run the same code as ${from} at ${base.slice(0, 9)}\n    ${found.why}\n    code ${found.hash}${exception ? ` (${EXCEPTIONS} covers ${exception.code})` : ''}`)
  }
  console.log(`${renames.size} converted files: ${renames.size - failed - excused} run the same code, ${excused} excepted, ${failed} differ`)
  const escapes = escapesAdded(root, base, before, now)
  console.log(`type escapes added: ${escapes.lines.length ? '' : 'none'}`)
  for (const line of escapes.lines) (line.startsWith('FAIL') ? console.error : console.log)(`  ${line}`)
  return failed || escapes.forbidden ? 1 : 0
}

if (import.meta.main) await run(main)
