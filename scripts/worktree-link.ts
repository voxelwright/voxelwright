#!/usr/bin/env node
// Link the main checkout's shared engine/dist-sf and read-only engine/home packages.
// Build SF changes into a private --out folder. Writing through dist-sf changes every checkout.
// Never run npm ci in a linked worktree. Update the manifest and lockfile, then rerun this script.
// New lockfile hashes install once in VW_NODE_MODULES_STORE (default ~/.cache/vw-node-modules).
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  appendFileSync, chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync,
  readFileSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync, type Stats,
} from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { findCachedCore, placeCoreFile } from '../engine/core/build.ts'

const USAGE = `Usage: node scripts/worktree-link.ts [options]

Symlinks the main checkout's engine/dist-sf (the built SF release) and read-only engine/home packages by lockfile hash.
Copies a matching cached core.wasm and helpers from VW_CORE_CACHE (default ~/.village/engine/core-cache).
Beside an existing core.wasm, which is never replaced, copies only the helpers that are missing.
VW_NODE_MODULES_STORE defaults to ~/.cache/vw-node-modules. Old main-checkout package links migrate automatically.
Never run npm ci in a linked worktree. Change the manifest and lockfile, then rerun this script.

Options:
  -h, --help        Show this help and exit
  --worktree <dir>  The worktree to link into (default: the one holding the current directory)
  --from <dir>      The build to link (default: the main checkout's engine/dist-sf); it must hold sf/index.html
  --check           Report what is there and exit 1 unless the link is in place and good; change nothing
  --unlink          Remove the link (a real directory is never removed)
  --force           Replace a symlink that points somewhere else
  --no-modules      Skip all packages (a real folder is never replaced)
  --no-core         Skip cached Wasm copies
  --json            Print one line of JSON instead of text`

const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()

/** What a build is, or why it cannot be used. */
export type Build = { ok: true; release: string; builtMs: number; builtAt: string } | { ok: false; why: string }
/** What there is to link, and how. */
export interface LinkOptions {
  /** A directory inside the worktree. */ dir?: string
  /** The build to link; null: the main checkout's. */ from?: string | null
  /** Changes nothing. */ check?: boolean
  unlink?: boolean
  /** Replaces a link that points somewhere else. */ force?: boolean
}
/** What came of linking the build. `state` is one of those `linkDistSf` lists. */
export interface LinkedBuild { state: string; ok: boolean; message: string; worktree: string; target: string; source: string | null; release?: string; builtAt?: string; warning?: string }
/** What came of linking one package folder (`what`). `warning`: none is given today. */
export interface LinkedModules { what: string; state: string; ok: boolean; message: string; target: string; source: string | null; warning?: string }
/** What is read of a package-lock.json, which npm writes. */
interface Lock { packages: Record<string, { optional?: boolean }> }

/** The checkout where `dist-sf` is built, and the worktree root, for any directory inside a worktree. */
export function locate(dir: string) {
  const worktree = realpathSync(git(dir, 'rev-parse', '--show-toplevel'))
  const common = git(dir, 'rev-parse', '--path-format=absolute', '--git-common-dir')
  // The common dir is `<main>/.git` for an ordinary repository; a bare or unusual layout has no main checkout to link to.
  const main = basename(common) === '.git' ? realpathSync(dirname(common)) : null
  return { worktree, main, excludeFile: resolve(dir, git(dir, 'rev-parse', '--git-path', 'info/exclude')) }
}

/** What a build is, from its own files, or why it is not usable. */
export function describeBuild(dir: string): Build {
  if (!existsSync(join(dir, 'sf', 'index.html'))) return { ok: false, why: `no sf/index.html in ${dir} (build one: node sf/build.ts, in engine/)` }
  let pointer: { release?: unknown } | null = null
  try { pointer = JSON.parse(readFileSync(join(dir, 'sf', 'current.json'), 'utf8')) } catch { return { ok: false, why: `${dir}/sf/current.json is missing or not JSON: the build is incomplete` } }
  // (A build writes an object there.)
  const builtMs = statSync(join(dir, 'sf', 'current.json')).mtimeMs
  return { ok: true, release: String(pointer!.release ?? '').slice(0, 12), builtMs, builtAt: new Date(builtMs).toISOString().slice(0, 10) }
}

/** A warning when the branch changed the SF build's inputs after the build was made, else null. */
function staleness(worktree: string, builtMs: number) {
  try {
    const last = Number(git(worktree, 'log', '-1', '--format=%ct', '--', 'engine/sf', 'engine/page', 'engine/core', 'engine/kit')) * 1000
    if (last > builtMs) return `the build is from ${new Date(builtMs).toISOString().slice(0, 10)}, before this branch's last change to engine/sf, page, core or kit (${new Date(last).toISOString().slice(0, 10)}): checks that read it can see old assets. network-opt only checks that the build agrees with itself, not that it is current.`
  } catch { /* no history to compare */ }
  return null
}

// Keep a link out of `git status`: the .gitignore files ignore dist-sf* and node_modules with a trailing slash, which matches directories only, and a symlink is not one.
function exclude(excludeFile: string, line = '/engine/dist-sf') {
  let text = ''
  try { text = readFileSync(excludeFile, 'utf8') } catch { mkdirSync(dirname(excludeFile), { recursive: true }) }
  if (text.split('\n').includes(line)) return false
  appendFileSync(excludeFile, `${text && !text.endsWith('\n') ? '\n' : ''}${line}\n`)
  return true
}

/**
 * Link (or check, or unlink) one worktree. Returns { state, ok, message, ... }; never throws for an expected situation.
 * states: linked, already, own-build, main, missing, unlinked, wrong, blocked, no-source
 */
export function linkDistSf({ dir = process.cwd(), from = null, check = false, unlink = false, force = false }: LinkOptions = {}): LinkedBuild {
  const { worktree, main, excludeFile } = locate(dir)
  const target = join(worktree, 'engine', 'dist-sf')
  const source = from ? resolve(from) : main ? join(main, 'engine', 'dist-sf') : null
  const done = (state: string, ok: boolean, message: string, extra: Pick<LinkedBuild, 'release' | 'warning' | 'builtAt'> = {}): LinkedBuild => ({ state, ok, message, worktree, target, source, ...extra })

  let entry: Stats | null = null
  try { entry = lstatSync(target) } catch { /* nothing there */ }
  const isLink = entry?.isSymbolicLink()

  if (unlink) {
    if (!entry) return done('missing', true, 'nothing to unlink')
    if (!isLink) return done('blocked', false, `${target} is a real directory, not a link: not removing it`)
    if (!check) rmSync(target)
    return done('unlinked', true, `removed the link ${target}`)
  }

  if (main && worktree === main && !from) return done('main', true, 'this is the main checkout: dist-sf is built here, nothing to link')
  if (!source) return done('no-source', false, 'no main checkout found for this repository: pass --from <a build>')

  if (entry && !isLink) {
    const own = describeBuild(target)
    return own.ok
      ? done('own-build', true, `this worktree has its own build (${own.release}, ${own.builtAt}): left as it is`, { release: own.release })
      : done('blocked', false, `${target} is a directory without a usable build (${own.why}): remove it, then run this again`)
  }

  const build = describeBuild(source)
  if (!build.ok) return done('no-source', false, build.why)
  const warning = staleness(worktree, build.builtMs)
  const info = { release: build.release, builtAt: build.builtAt, ...(warning ? { warning } : {}) }

  if (isLink) {
    const points = resolve(dirname(target), readlinkSync(target))
    const working = existsSync(target)
    if (points === source && working) return done('already', true, `already linked to ${source} (release ${build.release}, built ${build.builtAt})`, info)
    if (working && !force) return done('wrong', false, `${target} points at ${points}, not ${source}: use --force to repoint it`, info)
  }
  if (check) return done(isLink ? 'wrong' : 'missing', false, isLink ? `${target} is a broken link` : `no ${target}: run node scripts/worktree-link.ts`, info)

  if (isLink) rmSync(target)
  mkdirSync(dirname(target), { recursive: true })
  symlinkSync(source, target, 'dir')
  const added = exclude(excludeFile)
  return done('linked', true, `linked ${target} -> ${source} (release ${build.release}, built ${build.builtAt})${added ? '; hid it from git status' : ''}`, info)
}

// Never follow .bin or package symlinks when sealing a tree or discarding a race loser.
function permissions(path: string, seal: boolean) {
  const stat = lstatSync(path)
  if (stat.isSymbolicLink()) return
  if (!seal && stat.isDirectory()) chmodSync(path, 0o700)
  if (stat.isDirectory()) for (const name of readdirSync(path)) permissions(join(path, name), seal)
  if (seal) chmodSync(path, stat.mode & 0o555)
}

function problem(path: string, lock: Lock) {
  if (!statSync(path, { throwIfNoEntry: false })?.isDirectory()) return `missing directory ${path}`
  if (!readdirSync(path).length) return `${path} is empty`
  // Include hoisted dependencies, but not platform-specific optional binaries.
  for (const [key, pkg] of Object.entries(lock.packages)) {
    if (!key.startsWith('node_modules/') || key.includes('/node_modules/') || pkg.optional) continue
    const name = key.slice('node_modules/'.length)
    if (!existsSync(join(path, name, 'package.json'))) return `${path} lacks package ${name}`
  }
  return null
}

function fill(folder: string, manifest: string, bytes: Buffer, lock: Lock) {
  mkdirSync(dirname(folder), { recursive: true })
  const temp = mkdtempSync(join(dirname(folder), '.install-'))
  try {
    copyFileSync(manifest, join(temp, 'package.json'))
    writeFileSync(join(temp, 'package-lock.json'), bytes)
    execFileSync('npm', ['ci', '--no-audit', '--no-fund', '--loglevel=error'], { cwd: temp, stdio: ['ignore', 'ignore', 'pipe'] })
    const error = problem(join(temp, 'node_modules'), lock)
    if (error) throw new Error(error)
    permissions(temp, true)
    try {
      renameSync(temp, folder)
      return
    } catch (e) {
      if (!['ENOTEMPTY', 'EEXIST'].includes((e as { code: string }).code)) throw e
      // Another process published first. The caller checks the winner.
    }
  } finally {
    if (existsSync(temp)) {
      permissions(temp, false)
      rmSync(temp, { recursive: true })
    }
  }
}

/** Share only installs from the same lockfile. Real installs (including CI) stay in place. */
export function linkNodeModules({ dir = process.cwd(), check = false, unlink = false, force = false }: Omit<LinkOptions, 'from'> = {}): LinkedModules[] {
  const { worktree, main, excludeFile } = locate(dir)
  const root = resolve(process.env.VW_NODE_MODULES_STORE || join(homedir(), '.cache', 'vw-node-modules'))
  // Current branches have no home package. Older branches may still need it.
  const names = ['engine']
  if (existsSync(join(worktree, 'home/package.json')) || (unlink && existsSync(join(worktree, 'home')))) names.push('home')
  return names.map(name => {
    const rel = name + '/node_modules'
    const target = join(worktree, rel)
    const entry = lstatSync(target, { throwIfNoEntry: false })
    const isLink = entry?.isSymbolicLink()
    let source: string | null = null
    const done = (state: string, ok: boolean, message: string) => ({ what: rel, state, ok, message, target, source })
    if (unlink) {
      if (!entry) return done('missing', true, 'nothing to unlink')
      if (!isLink) return done('own', true, `${target} is a real folder: left as it is`)
      if (!check) rmSync(target)
      return done('unlinked', true, `removed the link ${target}`)
    }
    try {
      const bytes = readFileSync(join(dirname(target), 'package-lock.json'))
      const lock: Lock = JSON.parse(bytes as Buffer & string) // (it makes a string of what it is given)
      const hash = createHash('sha256').update(bytes).digest('hex').slice(0, 16)
      const store = join(root, name)
      const folder = join(store, hash)
      source = join(folder, 'node_modules')
      if (entry && !isLink) {
        const error = problem(target, lock)
        return done('own', !error, error || `using local ${target}`)
      }
      const points = isLink && resolve(dirname(target), readlinkSync(target))
      const legacy = main && points === join(main, rel)
      const managed = points && dirname(dirname(points)) === store &&
        /^[a-f0-9]{16}$/.test(basename(dirname(points))) && basename(points) === 'node_modules'
      if (check && !entry) return done('missing', false, `no ${target}: run node scripts/worktree-link.ts`)
      if (isLink && !existsSync(target)) {
        if (check) return done('wrong', false, `${target} is a broken link`)
      } else if (isLink && points !== source && (check || (!legacy && !managed && !force))) {
        return done('wrong', false, `${target} points at ${points}, expected lockfile store ${source}. Run node scripts/worktree-link.ts${legacy || managed ? '' : ' --force'}`)
      }
      if (!check && !existsSync(folder)) fill(folder, join(dirname(target), 'package.json'), bytes, lock)
      const error = problem(source, lock)
      if (error) return done('blocked', false, error)
      if (points === source) return done('already', true, `already linked to ${source}`)
      if (isLink) rmSync(target)
      symlinkSync(source, target, 'dir')
      exclude(excludeFile, '/' + rel)
      return done('linked', true, `${legacy ? 'replaced old shared link' : 'linked'} ${target} -> ${source}`)
    } catch (e) {
      return done('blocked', false, `${rel}: ${(e as Error).message}`)
    }
  })
}

export interface LinkedCore {
  ok: true
  state: 'own' | 'skip' | 'dirty' | 'miss' | 'cached' | 'copied'
  message: string
  profile?: 'release' | 'fast-wasm'
  key?: string
  /** Helpers that are missing and in no cached build. */
  warning?: string
}

/** The small modules built beside core.wasm, by their name in a cached build. */
const HELPERS = { brotli: 'brotli.wasm', sound: 'engine-sound.wasm' } as const

/** A missing build is normal. Only the explicit core build may invoke Cargo. */
export function linkCoreWasm({ dir = process.cwd(), check = false, unlink = false, cacheDir }: {
  dir?: string; check?: boolean; unlink?: boolean; cacheDir?: string
} = {}): LinkedCore {
  const skip = (message: string): LinkedCore => ({ ok: true, state: 'skip', message })
  try {
    const { worktree } = locate(dir)
    const engine = join(worktree, 'engine'), page = join(engine, 'page'), target = join(page, 'core.wasm')
    if (lstatSync(target, { throwIfNoEntry: false })) {
      const own: LinkedCore = { ok: true, state: 'own', message: 'left existing core.wasm untouched' }
      const missing = unlink ? [] : (['brotli', 'sound'] as const).filter(name => !lstatSync(join(page, HELPERS[name]), { throwIfNoEntry: false }))
      if (!missing.length) return own
      const names = missing.map(name => HELPERS[name]).join(', ')
      // Null too when engine/core has local changes: no kept build is of those sources.
      const hit = findCachedCore(engine, { cacheDir })
      if (!hit) return { ...own, warning: `missing ${names} beside core.wasm, and no cached build matches engine/core: npm --prefix engine run core builds them (and core.wasm again)` }
      const key = hit.key.slice(0, 12), profile = hit.profile
      if (!check) for (const name of missing) placeCoreFile(hit[name], join(page, HELPERS[name]))
      return { ...own, profile, key, message: `${own.message}; ${check ? `missing ${names}, cached` : `copied missing ${names}`} (${profile} ${key})` }
    }
    if (unlink) return skip('nothing to unlink for core.wasm')
    if (!existsSync(join(engine, 'core')) || !existsSync(join(page, 'core-meta.ts'))) return skip('missing sources for core.wasm')
    if (git(worktree, 'status', '--porcelain', '--', 'engine/core')) {
      return { ok: true, state: 'dirty', message: 'engine/core has local changes, skipping cached core.wasm' }
    }
    const hit = findCachedCore(engine, { cacheDir })
    if (!hit) {
      const tree = git(worktree, 'rev-parse', 'HEAD:engine/core').slice(0, 12)
      return { ok: true, state: 'miss', message: `no cached core.wasm for ${tree} (run npm --prefix engine run core when needed)` }
    }
    const key = hit.key.slice(0, 12), profile = hit.profile
    if (!check) {
      // Publish core last so an interrupted copy can be retried.
      placeCoreFile(hit.brotli, join(page, HELPERS.brotli))
      placeCoreFile(hit.sound, join(page, HELPERS.sound))
      rmSync(join(page, 'core.symbols.json'), { force: true })
      placeCoreFile(hit.core, target)
    }
    const state = check ? 'cached' : 'copied'
    return { ok: true, state, profile, key, message: `${state} core.wasm and helpers (${profile} ${key})` }
  } catch (error) {
    return skip(`skipping core.wasm: ${String(error).split('\n')[0]}`)
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({
    options: {
      help: { type: 'boolean', short: 'h' },
      worktree: { type: 'string' },
      from: { type: 'string' },
      check: { type: 'boolean' },
      unlink: { type: 'boolean' },
      force: { type: 'boolean' },
      'no-modules': { type: 'boolean' },
      'no-core': { type: 'boolean' },
      json: { type: 'boolean' },
    },
  })
  if (values.help) { console.log(USAGE); process.exit(0) }
  let result: LinkedBuild
  let core: LinkedCore | null = null
  let modules: LinkedModules[] = []
  try {
    const opts = { dir: values.worktree ?? process.cwd(), check: values.check, unlink: values.unlink, force: values.force }
    result = linkDistSf({ ...opts, from: values.from ?? null })
    if (!values['no-modules']) modules = linkNodeModules(opts)
    if (!values['no-core']) core = linkCoreWasm(opts)
  } catch (e) {
    console.error(`worktree-link: ${values.worktree ?? process.cwd()} is not inside a git worktree (${String((e as Error).message).split('\n')[0]})`)
    process.exit(2)
  }
  const everyOk = result.ok && modules.every((m) => m.ok)
  if (values.json) console.log(JSON.stringify({ ...result, ok: everyOk, distOk: result.ok, modules, core }))
  else {
    console.log(`${result.ok ? 'ok' : 'FAIL'}  ${result.message}`)
    if (result.warning) console.log(`warn  ${result.warning}`)
    for (const m of modules) {
      console.log(`${m.ok ? 'ok' : 'FAIL'}  ${m.message}`)
      if (m.warning) console.log(`warn  ${m.warning}`)
    }
    if (core) console.log(`${['copied', 'own', 'cached'].includes(core.state) ? 'ok' : 'skip'}  ${core.message}`)
    if (core?.warning) console.log(`warn  ${core.warning}`)
  }
  process.exit(everyOk ? 0 : 1)
}
