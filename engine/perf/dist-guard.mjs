// What a measuring tool must know of the built SF folder it is given (#2872): whether its core is the release build,
// and whether the folder is a link to a build older than this checkout's own code. Read from the files themselves, so
// a folder built elsewhere, or before the stamp named its profile, is judged the same way.
import { spawnSync } from 'node:child_process'
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { readStamp } from '../page/core-meta.ts'

export const RELEASE_BUILD = 'node engine/core/build.mjs --release && node engine/sf/build.mjs --fast --out <dir>'

/**
 * One core.wasm: `profile` is what its stamp says. A stamp from before #2872 names no profile: only a release build
 * ran wasm-opt, so one that did is `release` and one that did not is `non-release`. No stamp at all is `unstamped`,
 * and no file `missing`; neither can be called a release build.
 */
export function inspectCore(file) {
  if (!file || !existsSync(file)) return { file: file ?? null, profile: 'missing', release: false }
  const stamp = readStamp(readFileSync(file))
  const profile = !stamp ? 'unstamped' : stamp.profile ?? (stamp.wasmOpt !== null ? 'release' : 'non-release')
  return { file, profile, release: profile === 'release' }
}

/** The core a built SF folder serves: the bundled `assets/core-<hash>.wasm`, or `page/core.wasm` where nothing was bundled. */
export function inspectDistCore(distDir) {
  const assets = join(distDir, 'assets')
  const bundled = existsSync(assets) ? readdirSync(assets).filter((name) => /^core[\w.-]*\.wasm$/.test(name)).sort().map((name) => join(assets, name)) : []
  const found = [...bundled, join(distDir, 'page', 'core.wasm'), join(distDir, 'core.wasm')].filter((file) => existsSync(file)).map(inspectCore)
  // (A folder holds one. Should it hold several, one that is not a release build is the one to name.)
  return found.find((core) => !core.release) ?? found[0] ?? inspectCore(null)
}

/** Why the folder's core must not be measured, with the fix, or null for a release build. */
export function devCoreProblem(distDir, core = inspectDistCore(distDir)) {
  return core.release ? null : `${distDir} has a core.wasm of profile "${core.profile}", not "release" (${core.file ?? 'no core*.wasm in assets/ or page/'}): its timings are not the game's. Build one: ${RELEASE_BUILD}`
}

/** What sf/build.mjs bundles a city from. The kits' and the game's own tests are not in it. */
const BUILT_FROM = ['engine/page', 'engine/core', 'engine/sf', 'engine/kit', 'engine/runtime', 'kits', 'games/voxels-world', ':(exclude)kits/test', ':(exclude)games/voxels-world/test']

/**
 * Why a linked `dist` cannot show this checkout's code, or null: the folder is a symlink (scripts/worktree-link.mjs
 * makes one) and what a city is built from has edits not committed, or a commit newer than the build.
 */
export function staleLinkedDist(dist, repo) {
  const folder = resolve(dist), index = join(folder, 'sf', 'index.html')
  if (!lstatSync(folder, { throwIfNoEntry: false })?.isSymbolicLink() || !existsSync(index)) return null
  const git = (...args) => spawnSync('git', args, { cwd: repo, encoding: 'utf8' })
  const paths = ['--', ...BUILT_FROM]
  const status = git('status', '--porcelain', '-uall', ...paths), log = git('log', '-1', '--format=%ct %h', ...paths)
  const built = statSync(index).mtime
  const edited = status.stdout?.split('\n').filter(Boolean) ?? []
  const [at, commit] = (log.stdout ?? '').trim().split(' ')
  let why
  if (status.status !== 0 || log.status !== 0) why = 'git could not say whether the city\'s sources changed since'
  else if (edited.length) why = `this checkout has ${edited.length} uncommitted change${edited.length === 1 ? '' : 's'} to the city's sources (${edited[0].slice(3)})`
  else if (Number(at) * 1000 > built.getTime()) why = `commit ${commit} changed the city's sources after it was built`
  else return null
  return `${folder} is a link to ${realpathSync(folder)}, built ${built.toISOString()}, and ${why}: this run may not measure this checkout. Build a fresh folder and pass it: ${RELEASE_BUILD}, then --dist <dir>`
}
