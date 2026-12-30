// No new JavaScript (#2877): the number of JavaScript files in each folder may only fall.
//
//   node scripts/typescript/js-count.ts [--base <ref>] [--write]
//
// scripts/typescript/js-files.json holds the counts, and the files that stay JavaScript with the reason for each.
// After converting or deleting files, run it with --write: it records lower counts and refuses higher ones, except into
// an empty "counts", which starts a new record. With
// --base it also refuses a js-files.json whose counts were raised by hand, or that gained an exemption unseen.
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join, posix } from 'node:path'
import { parseArgs } from 'node:util'
import { baseCommit, git, Refusal, ROOT, run, trackedFiles } from './repo.ts'

export const RECORD = 'scripts/typescript/js-files.json'
const JAVASCRIPT = /\.(?:js|mjs|cjs|jsx)$/

export interface JsFiles {
  /** Files, or folders ending in '/', that stay JavaScript, and why. */
  stays: Record<string, string>
  counts: Record<string, number>
}

export function parseJsFiles(text: string, name = RECORD): JsFiles {
  const value: unknown = JSON.parse(text)
  const bad = (what: string): never => { throw new Refusal(`${name}: ${what}`) }
  const table = (key: string): [string, unknown][] => {
    const part: unknown = typeof value === 'object' && value !== null ? Reflect.get(value, key) : undefined
    return typeof part === 'object' && part !== null && !Array.isArray(part) ? Object.entries(part) : bad(`"${key}" must be an object`)
  }
  const stays: Record<string, string> = {}, counts: Record<string, number> = {}
  for (const [path, why] of table('stays')) stays[path] = typeof why === 'string' && why.trim() ? why : bad(`${path} stays JavaScript without a reason`)
  for (const [folder, n] of table('counts')) counts[folder] = typeof n === 'number' && Number.isInteger(n) && n > 0 ? n : bad(`the count of ${folder} must be a whole number above 0`)
  return { stays, counts }
}

export function readJsFiles(root: string): JsFiles {
  const path = join(root, RECORD)
  if (!existsSync(path)) throw new Refusal(`${RECORD} is missing`)
  return parseJsFiles(readFileSync(path, 'utf8'))
}

/** Why `path` stays JavaScript; undefined when it is to be converted. */
export function staysBecause({ stays }: Pick<JsFiles, 'stays'>, path: string): string | undefined {
  return Object.entries(stays).find(([entry]) => entry === path || (entry.endsWith('/') && path.startsWith(entry)))?.[1]
}

export const isJavaScript = (path: string): boolean => JAVASCRIPT.test(path)

export function countJavaScript(files: Iterable<string>, record: Pick<JsFiles, 'stays'>): Record<string, number> {
  const counts = new Map<string, number>()
  for (const path of files) {
    if (!isJavaScript(path) || staysBecause(record, path)) continue
    const folder = posix.dirname(path)
    counts.set(folder, (counts.get(folder) ?? 0) + 1)
  }
  return Object.fromEntries([...counts].sort(([a], [b]) => (a < b ? -1 : 1)))
}

const higher = (now: Record<string, number>, before: Record<string, number>) => Object.entries(now).filter(([folder, n]) => n > (before[folder] ?? 0))

function main(): number {
  const { values } = parseArgs({ options: { root: { type: 'string', default: ROOT }, base: { type: 'string' }, write: { type: 'boolean', default: false } } })
  const root = values.root, files = trackedFiles(root), record = readJsFiles(root)
  const problems: string[] = []
  for (const entry of Object.keys(record.stays)) {
    if (![...files].some((f) => isJavaScript(f) && staysBecause({ stays: { [entry]: 'x' } }, f))) problems.push(`${entry} is listed as staying JavaScript, and no tracked JavaScript is there: delete its line`)
  }
  const now = countJavaScript(files, record)
  // An empty record is one being started.
  const before = values.write && !Object.keys(record.counts).length ? now : record.counts
  if (values.base) {
    const base = baseCommit(root, values.base)
    if (trackedFiles(root, base).has(RECORD)) {
      const old = parseJsFiles(git(root, 'show', `${base}:${RECORD}`), `${RECORD} at ${values.base}`)
      for (const [folder, n] of higher(record.counts, old.counts)) problems.push(`${RECORD} raises ${folder} from ${old.counts[folder] ?? 0} to ${n}: a count may only fall`)
      for (const [path, why] of Object.entries(record.stays)) if (!staysBecause(old, path)) console.log(`newly allowed to stay JavaScript: ${path} (${why})`)
    }
  }
  const added = higher(now, before)
  if (added.length) {
    const base = values.base ? trackedFiles(root, baseCommit(root, values.base)) : trackedFiles(root, 'HEAD')
    for (const [folder, n] of added) {
      const fresh = [...files].filter((f) => isJavaScript(f) && posix.dirname(f) === folder && !base.has(f) && !staysBecause(record, f))
      problems.push(`${folder} has ${n} JavaScript files, ${n - (before[folder] ?? 0)} more than recorded${fresh.length ? `: ${fresh.join(', ')}` : ''}. Write new files in TypeScript (.ts)`)
    }
  }
  const lower = Object.entries(before).filter(([folder, n]) => (now[folder] ?? 0) < n)
  if (values.write) {
    if (added.length) { console.error(problems.join('\n')); return 1 }
    writeFileSync(join(root, RECORD), `${JSON.stringify({ stays: record.stays, counts: now }, null, 2)}\n`)
  } else if (lower.length) {
    // Left alone, the old count would be room for a new file.
    problems.push(...lower.map(([folder, n]) => `${folder} is down from ${n} JavaScript files to ${now[folder] ?? 0}`), 'Record the lower counts: node scripts/typescript/js-count.ts --write')
  }
  if (problems.length) { console.error(problems.join('\n')); return 1 }
  const total = Object.values(now).reduce((sum, n) => sum + n, 0)
  console.log(`JavaScript left to convert: ${total} files in ${Object.keys(now).length} folders; ${[...files].filter((f) => isJavaScript(f)).length - total} stay.`)
  return 0
}

if (import.meta.main) await run(main)
