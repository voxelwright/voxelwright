// What the conversion tools share: the repository's tracked files, and the compilers kept in engine/node_modules.
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { dirname, join, posix } from 'node:path'
import { fileURLToPath } from 'node:url'

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..')

const fromEngine = createRequire(new URL('../../engine/package.json', import.meta.url))
/** The TypeScript 6.0 API: `tsc` is 7, whose package has no language service for Node yet. */
export const ts = fromEngine('typescript') as typeof import('typescript')
export const esbuild = fromEngine('esbuild') as typeof import('esbuild')

/** A mistake in how a tool was called or in what it was given: printed without a stack. */
export class Refusal extends Error {}

export function git(root: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 256e6, stdio: ['ignore', 'pipe', 'pipe'] })
}

/** The files of a tree: `ref`'s, or the index's when no ref is given. Repository-relative, with forward slashes. */
export function trackedFiles(root: string, ref?: string): Set<string> {
  const out = ref ? git(root, 'ls-tree', '-r', '-z', '--name-only', ref) : git(root, 'ls-files', '-z')
  return new Set(out.split('\0').filter(Boolean))
}

/** Test code may leave out parameter types (owner, 2026-12-30): tsconfig.tests.json has every other strict rule. */
export const isTestFile = (path: string): boolean =>
  /(?:^|\/)(?:tests?|fixtures)\/|\.test\.[^/]+$|^engine\/plugins\/[^/]+\/check\.[^/]+$/.test(path)

/** The folder of the nearest package.json above `file`; '' is the repository root. */
export function packageRoot(files: ReadonlySet<string>, file: string): string {
  for (let dir = posix.dirname(file); dir !== '.'; dir = posix.dirname(dir)) if (files.has(`${dir}/package.json`)) return dir
  return ''
}

/** The commit a branch is compared with: `asked`, else where it left origin/main. */
export function baseCommit(root: string, asked?: string): string {
  try {
    return asked ? git(root, 'rev-parse', '--verify', `${asked}^{commit}`).trim() : git(root, 'merge-base', 'origin/main', 'HEAD').trim()
  } catch {
    throw new Refusal(asked
      ? `no commit "${asked}" in this checkout (a shallow clone needs fetch-depth: 2 for HEAD^1)`
      : 'cannot find where this branch left origin/main: run `git fetch origin`, or name a commit with --base')
  }
}

/** Runs a command-line tool: its exit code is `main`'s, and a Refusal is one line and exit code 2. */
export async function run(main: () => number | Promise<number>): Promise<void> {
  try {
    process.exitCode = await main()
  } catch (error) {
    if (!(error instanceof Refusal) && !(error instanceof TypeError && 'code' in error && String(error.code).startsWith('ERR_PARSE_ARGS'))) throw error
    console.error(error.message)
    process.exitCode = 2
  }
}
