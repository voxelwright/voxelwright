#!/usr/bin/env node
// Fast live San Francisco dev server (#2580): skips `sf/build.ts` completely by overlaying live TypeScript,
// `engine/page/core.wasm`, and dynamically packed `WRL1 + HSE1 + ARC1` place rules onto any built SF dist.
//
// - Editing `--houses` or `--traits` (including atomic renames from Python bakers): hot-reloads buildings in-place
//   in < 0.5 s with ZERO page reload!
// - Editing Rust (`--watch-rust`, or running `node engine/core/build.mjs --dev` manually) or TS (`--watch-ts`):
//   warm-reloads the tab right back to the exact saved camera pose and weather!
//
// Usage:
//   node engine/sf/live-dev.ts \
//     [--dist engine/dist-sf] \
//     [--houses ~/.village/ws4/houses/clay_powell_v5.json] \
//     [--traits ~/.village/ws4/traits/sf_city_calibrated_v1.arc1] \
//     [--port 5745] \
//     [--watch-rust] \
//     [--no-watch-ts] \
//     [--watch-baker --bake-cmd "python3 ..."]
import { spawn } from 'node:child_process'
import { existsSync, statSync, watch, type FSWatcher, type WatchListener } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { overlay } from '../test/sf-overlay.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const ENGINE_DIR = resolve(HERE, '..')
const REPO_DIR = resolve(ENGINE_DIR, '..')

const argv = process.argv.slice(2)
const has = (flag: string) => argv.includes(flag)
const arg = <Fallback extends string | null = null>(name: string, fallback = null as Fallback): string | Fallback => {
  const i = argv.indexOf(`--${name}`)
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : fallback
}
const expandHome = (p: string | null) => (p ? resolve(p.replace(/^~(?=\/|$)/, homedir())) : null)

if (has('--help') || has('-h')) {
  console.log(`Usage: node engine/sf/live-dev.ts [options]
  --dist <dir>         Built SF dist directory (default: ENGINE_SF_DIST or engine/dist-sf)
  --houses <file>      Live houses JSON or .hse1 file (optional HSX2 + HSU1 shop order)
  --traits <file>      Live ARC1 traits JSON or .arc1 file (hot-reloaded in-place < 0.5 s)
  --port <n>           HTTP port (default: 5745, pass 0 for ephemeral)
  --watch-rust         Auto-run \`node engine/core/build.mjs --dev\` when engine/core/src changes
  --no-watch-ts        Disable automatic reload on TS/JS edits
  --watch-baker        Watch engine/bay/*.py and run --bake-cmd on save
  --bake-cmd <cmd>     Shell command run when --watch-baker sees a Python change
`)
  process.exit(0)
}

const distDir = expandHome(arg('dist', process.env.ENGINE_SF_DIST ?? join(ENGINE_DIR, 'dist-sf')))! // (It is given a path, so it gives one.)
const housesPath = expandHome(arg('houses', null))
const traitsPath = expandHome(arg('traits', null))
const port = Number(arg('port', '5745'))
const watchRust = has('--watch-rust')
const watchTs = !has('--no-watch-ts')
const watchBaker = has('--watch-baker')
const bakeCmd = arg('bake-cmd', null)

if (!existsSync(join(distDir, 'sf', 'index.html'))) {
  console.error(`live-dev: ${distDir} is missing sf/index.html. Pass --dist <built-sf-dir> or run sf/build.ts once.`)
  process.exit(1)
}
const wasmPath = join(ENGINE_DIR, 'page', 'core.wasm')
if (!existsSync(wasmPath)) {
  console.error(`live-dev: ${wasmPath} is missing. Build once first: node engine/core/build.mjs --dev`)
  process.exit(1)
}

for (const [flag, file] of [['--houses', housesPath], ['--traits', traitsPath]]) {
  if (file && !existsSync(file)) {
    console.error(`live-dev: ${flag} file missing: ${file}. Bake it once before starting the watcher.`)
    process.exit(1)
  }
}

const site = await overlay(distDir, ENGINE_DIR, {
  port,
  houses: housesPath,
  traits: traitsPath,
  liveReload: true,
})

const initial = site.rebuildRules()
console.log(`live-dev: listening at ${site.url}/sf/index.html`)
console.log(`  dist:   ${site.dist}`)
console.log(`  code:   ${site.code}`)
if (housesPath) console.log(`  houses: ${housesPath} (${initial.houses} houses)`)
if (traitsPath) console.log(`  traits: ${traitsPath}`)
console.log(`  rules:  ${(initial.bytes.length / 1024).toFixed(1)} KB packed in ${initial.ms} ms`)
console.log(`  watch:  rules+wasm=on, ts=${watchTs ? 'on' : 'off'}, rust=${watchRust ? 'on (--dev)' : 'off'}, baker=${watchBaker && bakeCmd ? 'on' : 'off'}`)

const watchers: FSWatcher[] = []
const safeWatch = (target: string, opts: { recursive?: boolean }, handler: WatchListener<string>) => {
  if (!target || !existsSync(target)) return
  try {
    const w = watch(target, opts, handler)
    w.on('error', (err) => console.warn(`live-dev: watch error on ${target}: ${err.message}`))
    watchers.push(w)
  } catch (err) {
    console.warn(`live-dev: could not watch ${target}: ${(err as Error).message}`)
  }
}

const debounce = <Args extends unknown[]>(ms: number, fn: (...args: Args) => void) => {
  let timer: NodeJS.Timeout | null = null
  return (...args: Args) => {
    clearTimeout(timer as NodeJS.Timeout) // (Null clears nothing.)
    timer = setTimeout(() => { timer = null; fn(...args) }, ms)
  }
}

// Watch exact target file via its parent directory so atomic rename swaps (`write_atomic` / `place`) always fire.
const watchFileAtomic = (filePath: string | null, onChange: (label: string) => void) => {
  if (!filePath) return
  const dir = dirname(filePath), name = basename(filePath)
  // A replacement can keep both the old timestamp and size while changing the shop order.
  const fileKey = () => {
    try {
      const s = statSync(filePath)
      return `${s.ino}:${s.ctimeMs}:${s.mtimeMs}:${s.size}`
    } catch { return null } // momentarily absent during rename
  }
  let lastKey = fileKey()
  const check = debounce(120, () => {
    const key = fileKey()
    if (!key || key === lastKey) return
    lastKey = key
    onChange(name)
  })
  safeWatch(dir, {}, (_ev, changed) => {
    if (!changed || changed === name || String(changed).startsWith(`${name}.`)) check()
  })
}

// 1. Live rules files (`--houses`, `--traits`): < 0.5 s in-place reload!
const triggerRules = (label: string) => {
  let packed
  try { packed = site.rebuildRules() } catch (err) {
    console.warn(`live-dev: rules reload failed for ${label}: ${(err as Error).message}`)
    return
  }
  const v = site.notify('rules', label)
  console.log(`live-dev: [rules #${v}] ${label} -> ${packed.houses} houses (${(packed.bytes.length / 1024).toFixed(1)} KB in ${packed.ms} ms)`)
}
watchFileAtomic(housesPath, triggerRules)
watchFileAtomic(traitsPath, triggerRules)

// 2. Live `core.wasm` (catches both `--watch-rust` and manual `node engine/core/build.mjs --dev` runs!)
watchFileAtomic(wasmPath, () => {
  const v = site.notify('wasm', 'core.wasm')
  console.log(`live-dev: [wasm #${v}] core.wasm updated -> reloading connected tabs (preserving pose)`)
})

// 3. Optional `--watch-rust`: debounced single-flight `node engine/core/build.mjs --dev`
if (watchRust) {
  let building = false, queued = false
  const runRustBuild = () => {
    if (building) { queued = true; return }
    building = true
    const t0 = Date.now()
    console.log('live-dev: rebuilding core.wasm (--dev)...')
    const child = spawn(process.execPath, [join(ENGINE_DIR, 'core', 'build.mjs'), '--dev'], { cwd: REPO_DIR, stdio: 'inherit' })
    child.on('exit', (code) => {
      building = false
      const sec = ((Date.now() - t0) / 1000).toFixed(1)
      if (code === 0) console.log(`live-dev: core.wasm (--dev) built in ${sec} s`)
      else console.error(`live-dev: core.wasm (--dev) FAILED (exit ${code}) after ${sec} s`)
      if (queued) { queued = false; runRustBuild() }
    })
  }
  const triggerRust = debounce(220, runRustBuild)
  safeWatch(join(ENGINE_DIR, 'core', 'src'), { recursive: true }, (_ev, file) => {
    if (file && String(file).endsWith('.rs')) triggerRust()
  })
}

// 4. Optional `--watch-ts` (default on): warm reload preserving exact camera pose
if (watchTs) {
  const triggerTs = debounce(250, (label: string) => {
    const v = site.notify('code', label)
    console.log(`live-dev: [code #${v}] ${label} -> reloading connected tabs (preserving pose)`)
  })
  for (const dir of [
    join(ENGINE_DIR, 'page'),
    join(REPO_DIR, 'games', 'voxels-world', 'places', 'sf'),
    join(REPO_DIR, 'kits'),
  ]) {
    safeWatch(dir, { recursive: true }, (_ev, file) => {
      const name = String(file ?? '')
      if (!name || name.endsWith('.wasm') || name.endsWith('.d.ts') || name.endsWith('.part') || name.includes('core.wasm')) return
      if (/\.(ts|mts|js|mjs|css|html)$/.test(name)) triggerTs(name)
    })
  }
}

// 5. Optional `--watch-baker --bake-cmd "..."`
if (watchBaker && bakeCmd) {
  let baking = false, queued = false
  const runBake = () => {
    if (baking) { queued = true; return }
    baking = true
    const t0 = Date.now()
    console.log(`live-dev: running baker: ${bakeCmd}`)
    const child = spawn('bash', ['-lc', bakeCmd], { cwd: REPO_DIR, stdio: 'inherit' })
    child.on('exit', (code) => {
      baking = false
      const sec = ((Date.now() - t0) / 1000).toFixed(1)
      console.log(`live-dev: baker finished (exit ${code}) in ${sec} s`)
      if (queued) { queued = false; runBake() }
    })
  }
  const triggerBake = debounce(250, runBake)
  safeWatch(join(ENGINE_DIR, 'bay'), { recursive: false }, (_ev, file) => {
    if (file && String(file).endsWith('.py') && !String(file).startsWith('test_')) triggerBake()
  })
}

const shutdown = () => {
  for (const w of watchers) { try { w.close() } catch {} }
  site.stop()
  process.exit(0)
}
process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)
