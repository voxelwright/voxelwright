#!/usr/bin/env node
// Link the main checkout's built SF release and installed packages into a git worktree: node scripts/worktree-link.mjs.
//
// `engine/dist-sf/` (about 6 GB, not in git) exists only where `node sf/build.mjs` ran, so a fresh worktree has none and
// every check that reads it (network-opt, sf-carriageway, the `npm run sf` suite, game_session_spawn realm "sf") skips
// or fails there. This makes `<worktree>/engine/dist-sf` a symlink to one shared build instead of building a copy.
// It does the same for `engine/node_modules` and `home/node_modules` when the worktree has none, so a fresh worktree can
// run `tsc --noEmit` and `npm run check -- --profile=fast` at once, without an `npm ci` per worktree.
//
//   node scripts/worktree-link.mjs [--worktree DIR] [--from DIR] [--check] [--unlink] [--force] [--no-modules] [--json]
//
// Safe by construction: it never writes into the shared build, never replaces a real directory, and only replaces a
// symlink that is broken (or any symlink with --force). The build is shared and so is as read-only as you keep it:
// a check that rebuilds into engine/dist-sf through the link rebuilds it for every worktree. Build into your own
// folder instead (`node sf/build.mjs --fast --out /tmp/sf-qa`) and pass it as distDir / --dist. The same holds for the
// linked node_modules: to change a package in one worktree, remove the link (--unlink) and run `npm ci` there.
import { execFileSync } from 'node:child_process'
import { appendFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, symlinkSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

const USAGE = `Usage: node scripts/worktree-link.mjs [options]

Symlinks the main checkout's engine/dist-sf (the built SF release), engine/node_modules and home/node_modules into this git worktree.

Options:
  -h, --help        Show this help and exit
  --worktree <dir>  The worktree to link into (default: the one holding the current directory)
  --from <dir>      The build to link (default: the main checkout's engine/dist-sf); it must hold sf/index.html
                    (it does not move the node_modules source: that is always the main checkout)
  --check           Report what is there and exit 1 unless the link is in place and good; change nothing
  --unlink          Remove the link (a real directory is never removed)
  --force           Replace a symlink that points somewhere else
  --no-modules      Link only dist-sf, not engine/node_modules and home/node_modules (a real folder is never replaced)
  --json            Print one line of JSON instead of text`

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()

/** The checkout where `dist-sf` is built, and the worktree root, for any directory inside a worktree. */
export function locate(dir) {
  const worktree = realpathSync(git(dir, 'rev-parse', '--show-toplevel'))
  const common = git(dir, 'rev-parse', '--path-format=absolute', '--git-common-dir')
  // The common dir is `<main>/.git` for an ordinary repository; a bare or unusual layout has no main checkout to link to.
  const main = basename(common) === '.git' ? realpathSync(dirname(common)) : null
  return { worktree, main, excludeFile: resolve(dir, git(dir, 'rev-parse', '--git-path', 'info/exclude')) }
}

/** What a build is, from its own files, or why it is not usable. */
export function describeBuild(dir) {
  if (!existsSync(join(dir, 'sf', 'index.html'))) return { ok: false, why: `no sf/index.html in ${dir} (build one: node sf/build.mjs, in engine/)` }
  let pointer = null
  try { pointer = JSON.parse(readFileSync(join(dir, 'sf', 'current.json'), 'utf8')) } catch { return { ok: false, why: `${dir}/sf/current.json is missing or not JSON: the build is incomplete` } }
  const builtMs = statSync(join(dir, 'sf', 'current.json')).mtimeMs
  return { ok: true, release: String(pointer.release ?? '').slice(0, 12), builtMs, builtAt: new Date(builtMs).toISOString().slice(0, 10) }
}

/** A warning when the branch changed the SF build's inputs after the build was made, else null. */
function staleness(worktree, builtMs) {
  try {
    const last = Number(git(worktree, 'log', '-1', '--format=%ct', '--', 'engine/sf', 'engine/page', 'engine/core', 'engine/kit')) * 1000
    if (last > builtMs) return `the build is from ${new Date(builtMs).toISOString().slice(0, 10)}, before this branch's last change to engine/sf, page, core or kit (${new Date(last).toISOString().slice(0, 10)}): checks that read it can see old assets. network-opt only checks that the build agrees with itself, not that it is current.`
  } catch { /* no history to compare */ }
  return null
}

// Keep a link out of `git status`: the .gitignore files ignore dist-sf* and node_modules with a trailing slash, which matches directories only, and a symlink is not one.
function exclude(excludeFile, line = '/engine/dist-sf') {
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
export function linkDistSf({ dir = process.cwd(), from = null, check = false, unlink = false, force = false } = {}) {
  const { worktree, main, excludeFile } = locate(dir)
  const target = join(worktree, 'engine', 'dist-sf')
  const source = from ? resolve(from) : main ? join(main, 'engine', 'dist-sf') : null
  const done = (state, ok, message, extra = {}) => ({ state, ok, message, worktree, target, source, ...extra })

  let entry = null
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
  if (check) return done(isLink ? 'wrong' : 'missing', false, isLink ? `${target} is a broken link` : `no ${target}: run node scripts/worktree-link.mjs`, info)

  if (isLink) rmSync(target)
  mkdirSync(dirname(target), { recursive: true })
  symlinkSync(source, target, 'dir')
  const added = exclude(excludeFile)
  return done('linked', true, `linked ${target} -> ${source} (release ${build.release}, built ${build.builtAt})${added ? '; hid it from git status' : ''}`, info)
}

const MODULE_DIRS = ['engine/node_modules', 'home/node_modules']

const sameFile = (a, b) => { try { return readFileSync(a, 'utf8') === readFileSync(b, 'utf8') } catch { return false } }

/**
 * Link (or check, or unlink) each of engine/node_modules and home/node_modules from the main checkout. Returns one
 * { state, ok, message, ... } per folder. A real folder is never replaced; a folder the main checkout lacks is skipped
 * (state `skipped`, still ok: run `npm ci --prefix <dir>` there). Warns when the worktree's package-lock.json differs from
 * the main checkout's, because the linked packages are the main checkout's.
 * states: linked, already, own, main, missing, unlinked, wrong, blocked, skipped
 */
export function linkNodeModules({ dir = process.cwd(), check = false, unlink = false, force = false } = {}) {
  const { worktree, main, excludeFile } = locate(dir)
  return MODULE_DIRS.map((rel) => {
    const target = join(worktree, rel)
    const source = main ? join(main, rel) : null
    const done = (state, ok, message, extra = {}) => ({ what: rel, state, ok, message, target, source, ...extra })
    let entry = null
    try { entry = lstatSync(target) } catch { /* nothing there */ }
    const isLink = entry?.isSymbolicLink()

    if (unlink) {
      if (!entry) return done('missing', true, 'nothing to unlink')
      if (!isLink) return done('own', true, `${target} is a real folder: left as it is`)
      if (!check) rmSync(target)
      return done('unlinked', true, `removed the link ${target}`)
    }
    if (!source) return done('skipped', true, 'no main checkout found for this repository')
    if (main && worktree === main) return done('main', true, 'this is the main checkout: packages are installed here')
    if (entry && !isLink) return done('own', true, `this worktree has its own ${rel}: left as it is`)
    if (!existsSync(source)) return done('skipped', true, `the main checkout has no ${rel}: run npm ci --prefix ${rel.split('/')[0]} there, then this again`)

    const lockDir = rel.split('/')[0]
    const differs = !sameFile(join(worktree, lockDir, 'package-lock.json'), join(main, lockDir, 'package-lock.json'))
    const warning = differs ? `${lockDir}/package-lock.json differs from the main checkout's: the linked packages are the main checkout's, so they may not match this branch (to change them here, --unlink and run npm ci --prefix ${lockDir})` : null
    const info = warning ? { warning } : {}

    if (isLink) {
      const points = resolve(dirname(target), readlinkSync(target))
      const working = existsSync(target)
      if (points === source && working) return done('already', true, `already linked to ${source}`, info)
      if (working && !force) return done('wrong', false, `${target} points at ${points}, not ${source}: use --force to repoint it`, info)
    }
    if (check) return done(isLink ? 'wrong' : 'missing', false, isLink ? `${target} is a broken link` : `no ${target}: run node scripts/worktree-link.mjs`, info)

    if (isLink) rmSync(target)
    symlinkSync(source, target, 'dir')
    const added = exclude(excludeFile, `/${rel}`)
    return done('linked', true, `linked ${target} -> ${source}${added ? '; hid it from git status' : ''}`, info)
  })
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
      json: { type: 'boolean' },
    },
  })
  if (values.help) { console.log(USAGE); process.exit(0) }
  let result
  let modules = []
  try {
    const opts = { dir: values.worktree ?? process.cwd(), check: values.check, unlink: values.unlink, force: values.force }
    result = linkDistSf({ ...opts, from: values.from ?? null })
    if (!values['no-modules']) modules = linkNodeModules(opts)
  } catch (e) {
    console.error(`worktree-link: ${values.worktree ?? process.cwd()} is not inside a git worktree (${String(e.message).split('\n')[0]})`)
    process.exit(2)
  }
  const everyOk = result.ok && modules.every((m) => m.ok)
  if (values.json) console.log(JSON.stringify({ ...result, ok: everyOk, distOk: result.ok, modules }))
  else {
    console.log(`${result.ok ? 'ok' : 'FAIL'}  ${result.message}`)
    if (result.warning) console.log(`warn  ${result.warning}`)
    for (const m of modules) {
      console.log(`${m.ok ? 'ok' : 'FAIL'}  ${m.message}`)
      if (m.warning) console.log(`warn  ${m.warning}`)
    }
  }
  process.exit(everyOk ? 0 : 1)
}
