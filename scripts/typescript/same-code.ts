// Proof that converting a file to TypeScript left its code alone (#2877).
//
//   node scripts/typescript/same-code.ts [--base <ref>]
//
// For every JavaScript file of the base commit that is now a TypeScript file of the same name, both versions go through
// esbuild with the same settings, which drop types, comments and whitespace. What is left must be the same, byte for
// byte. Only the extension in the path of a renamed file may differ, and a path that surely names a renamed file must
// carry the new one. The base is where the branch left origin/main unless --base names another.
//
// `@ts-nocheck` marks a file that was renamed and is not typed yet. Only a file converted in this same change may gain it,
// so with js-count.ts the files nobody checks can only become fewer. A file that loses it goes through the comparison above
// too: typing it must leave its code alone.
//
// It also prints how many type escapes each TypeScript file gained since the base (escapes.ts). A converted file starts
// from none. It fails on a new `@ts-ignore`; when a change leaves more `any` in code that is not a test than it found (moving
// one between files is fine); and when a file typed in this change has an `as unknown as` or `@ts-expect-error` with no reason.
//
// A file whose code had to change goes into same-code-exceptions.json with a reason and the hash this tool prints. The
// hash covers both versions, so a later change to either is a difference again.
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join, posix } from 'node:path'
import { parseArgs } from 'node:util'
import { countEscapes, ESCAPES, type Escape, unexplained } from './escapes.ts'
import { isJavaScript } from './js-count.ts'
import { type PathToken, pathTokens, ReferenceFinder } from './references.ts'
import { baseCommit, esbuild, git, isTestFile, Refusal, ROOT, run, trackedFiles } from './repo.ts'

export const EXCEPTIONS = 'scripts/typescript/same-code-exceptions.json'
const TYPESCRIPT = ['.ts', '.mts', '.cts', '.tsx']

/** Files that were JavaScript in `before` and are TypeScript in `now`, also where a file under the old name stays to run the new one. */
export function convertedFiles(before: ReadonlySet<string>, now: ReadonlySet<string>): Map<string, string> {
  const renames = new Map<string, string>()
  for (const from of before) {
    if (!isJavaScript(from)) continue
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

const isTypeScript = (path: string) => TYPESCRIPT.includes(posix.extname(path))

interface Change { from: string; path: string; before: string | null; now: string | null; had: Record<Escape, number>; has: Record<Escape, number> }

/** Every TypeScript file that differs from the base, with the base's text of the same file, also when git sees that it moved. */
function changedFiles(root: string, base: string): Change[] {
  const fields = git(root, 'diff', '--name-status', '--find-renames', '-z', base).split('\0'), changes: Change[] = []
  const none = countEscapes('none.ts', '')
  for (let i = 0; i < fields.length - 1;) {
    const status = fields[i++], from = fields[i++], path = /^[RC]/.test(status) ? fields[i++] : from
    if (!isTypeScript(path) && !isTypeScript(from)) continue
    const before = status !== 'A' && !status.startsWith('C') && isTypeScript(from) ? git(root, 'show', `${base}:${from}`) : null
    const now = status !== 'D' && isTypeScript(path) && existsSync(join(root, path)) ? readFileSync(join(root, path), 'utf8') : null
    changes.push({ from, path, before, now, had: before === null ? none : countEscapes(from, before), has: now === null ? none : countEscapes(path, now) })
  }
  return changes
}

/** How many tracked files the compiler skips. The words alone, as in this comment, do not count: "@ts-nocheck". */
function uncheckedFiles(root: string): number {
  let named: string[] = []
  try { named = git(root, 'grep', '-l', '-z', '--fixed-strings', '@ts-nocheck', '--', ...TYPESCRIPT.map((ext) => `*${ext}`)).split('\0').filter(Boolean) } catch { /* git grep exits with 1 when nothing matches */ }
  return named.filter((path) => existsSync(join(root, path)) && countEscapes(path, readFileSync(join(root, path), 'utf8'))['@ts-nocheck']).length
}

/** What each changed file gained, as lines to print, and what may not be there. `converted` were JavaScript at the base. */
function escapesAdded(changes: readonly Change[], converted: ReadonlySet<string>): { lines: string[]; refused: string[] } {
  const lines: string[] = [], refused: string[] = []
  for (const { path, now, had, has } of changes) {
    if (now === null) continue
    const added = ESCAPES.map((name) => ({ name, n: has[name] - had[name] })).filter(({ n }) => n > 0)
    if (added.length) lines.push(`${path}: ${added.map(({ name, n }) => `${name} ${n}`).join(', ')}`)
    if (has['@ts-ignore'] > had['@ts-ignore']) refused.push(`${path}: @ts-ignore is not allowed: fix the type, or use @ts-expect-error with a reason`)
    if (has['@ts-nocheck'] > had['@ts-nocheck'] && !converted.has(path)) refused.push(`${path}: @ts-nocheck is not allowed: only a file renamed from JavaScript in the same change may wait for its types`)
    if (!isTestFile(path) && !has['@ts-nocheck'] && (converted.has(path) || had['@ts-nocheck'])) {
      for (const { line, what } of unexplained(path, now)) refused.push(`${path}:${line}: this ${what} needs a comment that says why it is right`)
    }
  }
  const shipped = changes.filter(({ path }) => !isTestFile(path)), more = shipped.reduce((sum, { had, has }) => sum + has.any - had.any, 0)
  if (more > 0) {
    const where = shipped.filter(({ had, has }) => has.any > had.any).map(({ path, had, has }) => `${path} (${has.any - had.any})`)
    refused.push(`${more} more \`any\` than before outside tests: use the type, or \`unknown\` with a check. In ${where.join(', ')}`)
  }
  return { lines, refused }
}

function main(): number {
  const { values } = parseArgs({ options: { root: { type: 'string', default: ROOT }, base: { type: 'string' } } })
  const root = values.root, base = baseCommit(root, values.base)
  const before = trackedFiles(root, base), now = new Set([...trackedFiles(root)].filter((f) => existsSync(join(root, f)))), renames = convertedFiles(before, now)
  const finder = new ReferenceFinder(before, renames), exceptions = readExceptions(root)
  const changes = changedFiles(root, base), typed = changes.filter(({ now, had, has }) => now !== null && had['@ts-nocheck'] && !has['@ts-nocheck'])
  /** Whether two versions run the same code, or an exception covers exactly this difference. */
  const compare = (from: string, was: string, to: string, is: string): 'same' | 'excepted' | 'differs' => {
    const found = difference(from, was, to, is, finder)
    if (!found) return 'same'
    const exception = exceptions.get(to)
    if (exception?.code === found.hash) { console.log(`excepted ${to}: ${exception.reason}`); return 'excepted' }
    console.error(`FAIL ${to} does not run the same code as ${from} at ${base.slice(0, 9)}\n    ${found.why}\n    code ${found.hash}${exception ? ` (${EXCEPTIONS} covers ${exception.code})` : ''}`)
    return 'differs'
  }
  const report = (what: string, results: ReturnType<typeof compare>[]) => {
    const n = (result: (typeof results)[number]) => results.filter((r) => r === result).length
    console.log(`${results.length} ${what}: ${n('same')} run the same code, ${n('excepted')} excepted, ${n('differs')} differ`)
    return n('differs')
  }
  let failed = report('converted files', [...renames].map(([from, to]) => compare(from, git(root, 'show', `${base}:${from}`), to, readFileSync(join(root, to), 'utf8'))))
  if (typed.length) failed += report('files that lost @ts-nocheck', typed.map(({ from, before: was, path, now: is }) => compare(from, was!, path, is!)))

  const { lines, refused } = escapesAdded(changes, new Set(renames.values()))
  console.log(`type escapes added: ${lines.length ? '' : 'none'}`)
  for (const line of lines) console.log(`  ${line}`)
  for (const line of refused) console.error(`FAIL ${line}`)
  const waiting = uncheckedFiles(root)
  if (waiting) console.log(`${waiting} TypeScript files wait for their types (@ts-nocheck)`)
  return failed || refused.length ? 1 : 0
}

if (import.meta.main) await run(main)
