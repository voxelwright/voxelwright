// Checks every TypeScript file in the repository with the config it belongs to, one `tsc` at a time (#2877).
//
//   node scripts/typescript/check.ts [config...]     such as: tsconfig.node.json. All of them when none is named
//
// Run with no names, it also fails when a tracked TypeScript file belongs to no config (nothing would check it) or to
// two (it would be checked with globals it does not have), or when a file that is not a test is in tsconfig.tests.json.
// JavaScript is read for its types and not checked. A config answers for its own files only: a page module that a server
// imports is judged with the page's globals, by the page's config, and not again without them. Files of a folder whose
// own packages are not installed have no types to be checked with: they are left out and counted here, and fail in CI.
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join, posix, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { isTestFile, Refusal, ROOT, run, trackedFiles } from './repo.ts'

export const CONFIGS = ['engine/tsconfig.json', 'tsconfig.node.json', 'tsconfig.page-scripts.json', 'tsconfig.browser.json', 'tsconfig.tests.json']
const TESTS = 'tsconfig.tests.json'
/** Declares the page's globals to both kinds of script that enter a page. */
const PAGE_GLOBALS = 'scripts/typescript/page-globals.ts'

/** Tracked TypeScript no config here can check, and why. */
const UNCHECKED: Record<string, string> = Object.fromEntries([
  'services/deploy/cloudflare.config.ts', 'services/deploy/wrangler.config.ts',
  'services/site/cloudflare.config.ts', 'services/site/wrangler.config.ts', 'services/site/writing/worker/cloudflare.config.ts',
].map((path) => [path, "imports the deploy tools `cf` or `wrangler`, which are not among the engine's packages"]))

/** Folders whose files import packages of their own, which worktree-link.mjs does not link. */
const OWN_PACKAGES = ['services/site']

const TSC = join(ROOT, 'engine', 'node_modules', '@typescript', 'native', 'bin', 'tsc')

function tsc(root: string, args: string[]): { status: number | null; output: string } {
  const done = spawnSync(process.execPath, [TSC, ...args], { cwd: root, encoding: 'utf8', maxBuffer: 256e6 })
  if (done.error) throw done.error
  return { status: done.status, output: done.stdout + done.stderr }
}

/** The files a config names itself (not those they import), relative to the repository. */
export function ownFiles(root: string, config: string): string[] {
  const { status, output } = tsc(root, ['-p', config, '--showConfig'])
  if (output.includes('TS18003')) return [] // no inputs yet: nothing in its folders is converted
  if (status !== 0) throw new Refusal(`${config}: ${output.trim()}`)
  const shown: unknown = JSON.parse(output), files: unknown = typeof shown === 'object' && shown !== null ? Reflect.get(shown, 'files') : undefined
  if (!Array.isArray(files)) throw new Refusal(`${config}: tsc --showConfig listed no files`)
  return files.map((file) => posix.join(posix.dirname(config), String(file)))
}

/** What is wrong with who owns which file: a line for each tracked TypeScript file with no config, or with two. */
export function ownershipProblems(tracked: Iterable<string>, owned: ReadonlyMap<string, readonly string[]>, unchecked: Readonly<Record<string, string>>): string[] {
  const owners = new Map<string, string[]>()
  for (const [config, files] of owned) for (const file of files) owners.set(file, [...(owners.get(file) ?? []), config])
  const problems: string[] = []
  for (const file of tracked) {
    if (!/\.(?:ts|mts|cts|tsx)$/.test(file) || /\.d\.[mc]?ts$/.test(file)) continue
    const mine = owners.get(file) ?? []
    if (Object.hasOwn(unchecked, file)) { if (mine.length) problems.push(`${file} is listed as unchecked and is in ${mine.join(', ')}`) }
    else if (!mine.length) problems.push(`${file} is in no config, so nothing checks it: add its folder to "include" in one of ${CONFIGS.join(', ')}`)
    else if (file === PAGE_GLOBALS) continue
    else if (mine.length > 1) problems.push(`${file} is in ${mine.join(' and ')}: exclude it from one`)
    else if (isTestFile(file) !== (mine[0] === TESTS)) problems.push(isTestFile(file) ? `${file} is a test, and belongs in ${TESTS}` : `${file} is not a test: ${TESTS} would leave its missing types unseen`)
  }
  return problems
}

/** The files that can be checked here, and a line for each folder whose files cannot, because its packages are missing. */
export function installed(files: readonly string[], folders: readonly string[], has: (folder: string) => boolean): { files: string[]; missing: string[] } {
  const without = folders.filter((folder) => !has(folder)), missing: string[] = []
  for (const folder of without) {
    const count = files.filter((file) => file.startsWith(`${folder}/`)).length
    if (count) missing.push(`${count} files in ${folder} were not checked: its packages are not installed. Run npm ci --prefix ${folder}`)
  }
  return { files: files.filter((file) => !without.some((folder) => file.startsWith(`${folder}/`))), missing }
}

export interface Checked { own: string[]; elsewhere: number }

/** tsc's output as the errors a config answers for, and how many were in files that another config checks. */
export function ownErrors(output: string, config: string, files: Iterable<string>): Checked {
  const mine = new Set(files), own: string[] = []
  let elsewhere = 0, keep = true
  for (const line of output.split('\n')) {
    const at = /^(\S.*?)\(\d+,\d+\): error TS\d+/.exec(line)
    // An error with no place, such as a bad option, is the config's own. An indented line explains the one above it.
    if (at) keep = mine.has(at[1]!) || at[1] === config || !/\.[mc]?tsx?$/.test(at[1]!)
    else if (/^\s*$/.test(line)) continue
    else if (!/^\s/.test(line)) keep = true
    if (keep) own.push(line); else if (at) elsewhere++
  }
  return { own, elsewhere }
}

function main(): number {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: { root: { type: 'string', default: ROOT } } })
  const root = resolve(values.root), unknown = positionals.filter((name) => !CONFIGS.includes(name))
  if (unknown.length) throw new Refusal(`no config ${unknown.join(', ')}. Name any of ${CONFIGS.join(', ')}`)
  const configs = positionals.length ? CONFIGS.filter((name) => positionals.includes(name)) : CONFIGS
  const owned = new Map<string, string[]>()
  let failed = 0
  for (const config of configs) {
    const files = ownFiles(root, config).filter((file) => /\.[mc]?tsx?$/.test(file))
    owned.set(config, files)
    if (!files.length) { console.log(`${config}: no TypeScript yet`); continue }
    const { status, output } = tsc(root, ['-p', config, '--noEmit', '--checkers', '2', '--pretty', 'false'])
    const judged = installed(files, OWN_PACKAGES, (folder) => existsSync(join(root, folder, 'node_modules')))
    const { own, elsewhere } = ownErrors(output, config, judged.files), errors = own.filter((line) => /error TS\d+/.test(line)).length
    // A crash prints no error of ours, and is not a pass.
    const passed = status === 0 || (elsewhere > 0 && !own.length)
    if (!passed) { failed++; console.error(own.join('\n') || `${config}: tsc ended with ${status}\n${output}`) }
    if (judged.missing.length && process.env.CI) failed++
    for (const line of judged.missing) console.error(`${config}: ${line}`)
    console.log(`${config}: ${judged.files.length} files, ${passed ? 'no errors' : `${errors} errors`}${elsewhere ? ` (${elsewhere} more in imported files, checked by their own config or not here)` : ''}`)
  }
  if (!positionals.length) {
    const problems = ownershipProblems(trackedFiles(root), owned, UNCHECKED)
    if (problems.length) { failed++; console.error(problems.join('\n')) }
  }
  return failed ? 1 : 0
}

if (import.meta.main) await run(main)
