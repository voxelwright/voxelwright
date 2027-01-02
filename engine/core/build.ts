// Builds the core as wasm into page/core.wasm (#465). The release build is one crate with LTO and one codegen unit,
// 27 to 54 s on this machine under the load of parallel agents, and every new worktree paid it before its first check.
// The wasm depends only on what git holds under core/ and on the compiler (the same tree built in two worktrees gave
// the same bytes), so a build is kept by that pair in ~/.village/engine/core-cache and copied (cloned on APFS, never
// linked) into a checkout whose core/ is committed and clean. A core/ with changes is always built and never kept.
//
// Three profiles (Cargo.toml): `--dev` (`dev-wasm`: opt-level 1, no LTO, no strip, 16 codegen units, incremental,
// skips rebuilding unchanged brotli/engine-sound helper crates) for fastest save-to-pixels loops; `--fast` (`fast-wasm`:
// opt-level 2, no LTO, 16 codegen units, incremental) is the default for local work; `--release` (LTO, one codegen unit)
// is what a production deploy ships. With no profile flag, CI (`CI`) builds release and everything else builds fast.
// `--browser` builds the slim browser wasm (`--no-default-features`, omitting offline-tools and test-ffi, #1489).
// `--out <path>` writes `core.wasm` to an explicit path instead of `page/core.wasm`.
// `--symbols` (VW_CORE_SYMBOLS=1) keeps names through linking and optimisation. Named builds (including --dev)
// write a verified core.symbols.json beside core.wasm (foo.symbols.json for --out foo.wasm). The final Wasm
// keeps its build stamp but never carries those names or DWARF sections.
//
// A release build is then optimised by binaryen's `wasm-opt` when it is on PATH (`VW_REQUIRE_WASM_OPT=1`, set by the
// deploy, fails without it). Every build is stamped with its profile, compiler and optimiser (page/core-meta.ts), which a flight
// recorder report carries as `meta.coreBuild` with the file's size and hash (#1924).
//
//   npm run core                     (node core/build.ts [--dev | --fast | --release] [--browser] [--symbols] [--out <path>] [--no-cache] [--help])
//   npm --prefix engine run core -- --release
//   npm --prefix engine run core:browser
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { constants, copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { extractSymbols, leb128, loadSymbols, verifySymbols, withVerified } from '../perf/wasm-symbols.mjs'
import { largestFunction, stampCore } from '../page/core-meta.ts'

const engine = new URL('..', import.meta.url).pathname, core = join(engine, 'core')
const args = import.meta.main ? process.argv.slice(2) : []
const USAGE = `usage: node engine/core/build.ts [--dev | --fast | --release] [--browser] [--symbols] [--out <path>] [--no-cache]

Builds the Rust core as Wasm into engine/page/core.wasm, or copies the kept build of the same committed engine/core/.
brotli.wasm and engine-sound.wasm are always placed in engine/page/ too.

  --dev          opt-level 1, incremental, with names: the quickest rebuild
  --fast         opt-level 2, incremental: the default, except in CI
  --release      LTO, one codegen unit, then wasm-opt where it is on PATH: what a deploy ships, the default in CI
  --browser      the slim browser core, without offline tools and test exports
  --symbols      also write the function names beside the Wasm (core.symbols.json)
  --out <path>   write the core here instead of engine/page/core.wasm
  --no-cache     build even when this core is kept, and keep nothing
  --help, -h     print this and build nothing

Environment:
  CI                        set: --release is the default profile
  VW_CORE_SYMBOLS=1         the same as --symbols
  VW_CORE_CACHE=<dir>       where builds are kept (default ~/.village/engine/core-cache)
  VW_REQUIRE_WASM_OPT=1     a release build fails when wasm-opt is not on PATH`
const FLAGS = ['--dev', '--fast', '--release', '--browser', '--symbols', '--no-cache']
/** What is wrong with the command line, or null. */
const argProblem = (given: string[]): string | null => {
  let outs = 0
  for (let i = 0; i < given.length; i++) {
    const a = given[i]
    if (FLAGS.includes(a)) continue
    if (a !== '--out') return a.startsWith('-') ? `unknown option "${a}"` : `unexpected argument "${a}"`
    const value = given[++i]
    if (!value || value.startsWith('-')) return `--out requires a file path${value ? `, not "${value}"` : ''}`
    if (++outs > 1) return '--out is given twice'
  }
  return null
}
// Before anything is read, built or written: an unknown flag used to start the build it was asked about (#3004).
if (args.includes('--help') || args.includes('-h')) { console.log(USAGE); process.exit(0) }
const problem = argProblem(args)
if (problem) { console.error(`core: ${problem} (see node engine/core/build.ts --help)`); process.exit(2) }
const profileFlags = ['--dev', '--fast', '--release'].filter((flag) => args.includes(flag))
if (profileFlags.length > 1) { console.error(`core: pass at most one of --dev, --fast, --release (got ${profileFlags.join(', ')})`); process.exit(2) }
const profile = args.includes('--release') ? 'release' : args.includes('--dev') ? 'dev-wasm' : args.includes('--fast') ? 'fast-wasm' : process.env.CI ? 'release' : 'fast-wasm'
const symbols = args.includes('--symbols') || process.env.VW_CORE_SYMBOLS === '1' || profile === 'dev-wasm'
const stripArgs = symbols && profile !== 'dev-wasm' ? ['--config', `profile.${profile}.strip="none"`] : []
const browser = args.includes('--browser')
const outIdx = args.indexOf('--out')
const out = outIdx !== -1 ? resolve(process.cwd(), args[outIdx + 1]) : join(engine, 'page', 'core.wasm')
const sidecar = (file: string) => file.replace(/(\.wasm)?$/, '.symbols.json')
const featureTag = browser ? 'browser' : 'full'
const cargoFeatureArgs = browser ? ['--no-default-features'] : []
const targetDir = browser ? join(core, 'target', 'browser') : join(core, 'target')
// Named every time: with CARGO_TARGET_DIR set, cargo built somewhere else and the old core from here was copied as the new one.
const cargoTargetDirArgs = ['--target-dir', targetDir]
const built = join(targetDir, 'wasm32-unknown-unknown', profile, 'village_core.wasm')
export function coreCacheDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.VW_CORE_CACHE || join(homedir(), '.village', 'engine', 'core-cache')
}
const cache = coreCacheDir()
const run = (cmd: string, args: string[]) => execFileSync(cmd, args, { cwd: core, encoding: 'utf8' }).trim()

export function wasmOptVersionIn(coreDir: string, env: NodeJS.ProcessEnv = process.env): string | null {
  try { return execFileSync('wasm-opt', ['--version'], { cwd: coreDir, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() }
  catch { return null }
}
// -O3 alone inlines every function with one caller, which made `bodies_advance` one 360 KB function: V8 compiles it
// whole on the mover's first step. The limit (binaryen's instruction count) keeps the large callees apart, and the file
// comes out smaller (measured, #1924).
const OPT_FLAGS = ['-O3', '--one-caller-inline-max-function-size=2000']
// The most one optimised function may weigh. On the mover's first step V8 compiles it whole: 360 KB added 13 ms of a
// 33 ms step on a desktop, so 200 KB keeps one function's compile near a third of the step.
const MAX_FUNCTION = 200 * 1024
const WASM_FEATURES = ['--enable-simd', '--enable-bulk-memory', '--enable-sign-ext', '--enable-nontrapping-float-to-int', '--enable-mutable-globals', '--enable-multivalue']
const short = (data: NonSharedBuffer | string) => createHash('sha256').update(data).digest('hex').slice(0, 12)
const told = (path: string) => { const bytes = readFileSync(path); return `${(bytes.length / 1024).toFixed(1)} KB, sha256 ${short(bytes)}` }

/** A clone where the disk can (APFS), a copy elsewhere, written beside and renamed so a reader never sees half. */
export function placeCoreFile(from: string, to: string): void {
  mkdirSync(dirname(to), { recursive: true })
  const part = `${to}.${process.pid}.part`
  copyFileSync(from, part, constants.COPYFILE_FICLONE)
  renameSync(part, to)
}

/** Panic messages name source files. They are written as /rustc, /cargo and /core, never this machine's home, so the
 * served wasm carries no user name and another machine builds the same bytes. Given to cargo as configuration, which
 * adds to the target's own flags in .cargo/config.toml (an environment variable would replace them, SIMD included). */
const REMAPPED = 'remap1'
const remap = () => {
  const from = { [process.env.CARGO_HOME ?? join(homedir(), '.cargo')]: '/cargo', [run('rustc', ['--print', 'sysroot'])]: '/rustc', [core.replace(/\/$/, '')]: '/core' }
  const flags = Object.entries(from).map(([path, name]) => `--remap-path-prefix=${path}=${name}`)
  return ['--config', `target.wasm32-unknown-unknown.rustflags=${JSON.stringify(flags)}`]
}

type CacheProfile = 'release' | 'fast-wasm'
interface CoreKeyOptions {
  engineDir: string
  profile: CacheProfile | 'dev-wasm'
  browser: boolean
  symbols: boolean
  optVersion: string | null
  env?: NodeJS.ProcessEnv
}

/** Only committed sources with the default compiler settings can share builds. */
export function coreCacheKeyFor({ engineDir, profile, browser, symbols, optVersion, env = process.env }: CoreKeyOptions): string | null {
  const overridden = Object.keys(env).some((name) => /^(RUSTFLAGS|RUSTC|CARGO_ENCODED_RUSTFLAGS|CARGO_BUILD_(RUSTFLAGS|RUSTC)|CARGO_PROFILE_\w+|CARGO_TARGET_WASM32_UNKNOWN_UNKNOWN_RUSTFLAGS)$/.test(name))
  if (overridden) return null
  const cwd = join(engineDir, 'core')
  const run = (cmd: string, args: string[]) => execFileSync(cmd, args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
  try {
    const featureTag = browser ? 'browser' : 'full'
    if (run('git', ['status', '--porcelain', '--', '.']) !== '') return null
    const tree = run('git', ['rev-parse', 'HEAD:./'])
    const rustc = run('rustc', ['-V']).replace(/[^\w.-]+/g, '_')
    const optTag = profile === 'release' ? (optVersion ? `-${optVersion.replace(/[^\w.-]+/g, '_')}-${short(OPT_FLAGS.join(' '))}` : '-noopt') : ''
    // The stamp is written by a file outside core/.
    const stamp = short(readFileSync(join(engineDir, 'page', 'core-meta.ts')))
    const symbolTag = symbols ? '-symbols-' + short(readFileSync(join(engineDir, 'perf', 'wasm-symbols.mjs'))) : ''
    return `${tree}-${rustc}-${REMAPPED}-${profile}-${featureTag}${optTag}-${stamp}${symbolTag}`
  } catch { return null }
}

interface CachedCore { profile: CacheProfile; key: string; core: string; brotli: string; sound: string }

/** Prefer a full release, and only publish a matching set of all three modules. */
export function findCachedCore(engineDir: string, { cacheDir, env = process.env }: { cacheDir?: string; env?: NodeJS.ProcessEnv } = {}): CachedCore | null {
  const profiles: CacheProfile[] = ['release', 'fast-wasm']
  for (const profile of profiles) {
    const optVersion = profile === 'release' ? wasmOptVersionIn(join(engineDir, 'core'), env) : null
    const key = coreCacheKeyFor({ engineDir, profile, browser: false, symbols: false, optVersion, env })
    if (!key) return null
    const base = join(cacheDir ?? coreCacheDir(env), key)
    const core = base + '.wasm', brotli = base + '.brotli.wasm', sound = base + '.engine-sound.wasm'
    if ([core, brotli, sound].every(file => statSync(file, { throwIfNoEntry: false })?.isFile())) return { profile, key, core, brotli, sound }
  }
  return null
}

/** The names of a build's functions, as its sidecar keeps them (perf/wasm-symbols.mjs): what is read of them here. */
export interface SymbolTable {
  total: number
  /** The module the names were found true of; nothing until they were compared with one. */
  verified: { file: string; sha256: string; matched: number; total: number } | null
}
type VerifiedTable = SymbolTable & { verified: NonNullable<SymbolTable['verified']> }

// Copy complete sections, including their original length encodings. A custom section before code can
// shift the offsets V8 reports, so verify against the stamped, stripped bytes and record those offsets.
export function splitSymbols(bytes: Uint8Array<ArrayBuffer>, file: string, required = false): { wasm: Uint8Array<ArrayBuffer>; table: VerifiedTable | null } {
  const header = bytes.subarray(0, 8)
  if (!Buffer.from([0, 97, 115, 109, 1, 0, 0, 0]).equals(header)) throw Error(`core: invalid Wasm header in ${file} (expected version 1)`)
  const parts = [header], decoder = new TextDecoder()
  let named = false, stripped = false
  for (let start = 8; start < bytes.length;) {
    const [size, body] = leb128(bytes, start + 1), end = body + size
    if (end > bytes.length) throw new Error('core: truncated Wasm section')
    let omit = false
    if (bytes[start] === 0) {
      const [length, at] = leb128(bytes, body)
      if (at + length > end) throw new Error('core: truncated Wasm custom section name')
      const name = decoder.decode(bytes.subarray(at, at + length))
      named ||= name === 'name'
      omit = name === 'name' || name.startsWith('.debug_') || name === 'external_debug_info'
    }
    if (omit) stripped = true
    else parts.push(bytes.subarray(start, end))
    start = end
  }
  const wasm = stripped ? Buffer.concat(parts) : bytes
  if (!named && !required) return { wasm, table: null }
  const table = extractSymbols(bytes, { source: file })
  return { wasm, table: withVerified(table, verifySymbols(table, wasm), file) }
}

// Never leave a previous build's table for autopsy to discover. The Wasm goes last so a newly
// cached symbols build already has both files when another worktree first sees it.
function publish(source: string, target: string, table: VerifiedTable | null) {
  const json = sidecar(target)
  if (table) {
    mkdirSync(dirname(target), { recursive: true })
    const part = `${json}.${process.pid}.part`
    writeFileSync(part, JSON.stringify(table))
    renameSync(part, json)
  } else rmSync(json, { force: true })
  placeCoreFile(source, target)
}

if (import.meta.main) {
  const optVersion = profile === 'release' ? wasmOptVersionIn(core) : null
  if (profile === 'release' && !optVersion && process.env.VW_REQUIRE_WASM_OPT) { console.error('core: VW_REQUIRE_WASM_OPT is set and wasm-opt is not on PATH'); process.exit(1) }
  const k = args.includes('--no-cache') ? null : coreCacheKeyFor({ engineDir: engine, profile, browser, symbols, optVersion })
  // Named and ordinary builds share only the helper crates.
  const helperKey = k?.replace(/-symbols-[a-f0-9]{12}$/, '')
  const kept = k && join(cache, `${k}.wasm`)
  if (kept && existsSync(kept) && (!symbols || existsSync(sidecar(kept)))) {
    let table: VerifiedTable | null = null
    if (existsSync(sidecar(kept))) {
      const saved = loadSymbols(sidecar(kept))
      table = withVerified({ ...saved, source: basename(out) }, verifySymbols(saved, readFileSync(kept)), out)
    }
    publish(kept, out, table)
    console.log(`core: kept ${profile} (${featureTag}) build ${k.slice(0, 12)}: ${told(out)}`)
  } else {
    execFileSync('cargo', ['build', '--profile', profile, '--target', 'wasm32-unknown-unknown', ...cargoTargetDirArgs, ...cargoFeatureArgs, ...stripArgs, ...remap()], { cwd: core, stdio: 'inherit' })
    let source = built
    const temps: string[] = []
    const temp = (tag: string) => { const path = `${built}.${process.pid}.${tag}.wasm`; temps.push(path); return path }
    try {
      if (profile === 'release') {
        if (optVersion) {
          const beforeBytes = statSync(built).size
          source = temp('opt')
          execFileSync('wasm-opt', [...OPT_FLAGS, ...WASM_FEATURES, ...(symbols ? ['--debuginfo'] : []), built, '-o', source], { cwd: core, stdio: 'inherit' })
          const afterBytes = statSync(source).size
          const pct = (((afterBytes - beforeBytes) / beforeBytes) * 100).toFixed(1)
          const largest = largestFunction(readFileSync(source))
          if (largest > MAX_FUNCTION) throw new Error(`core: wasm-opt made a ${(largest / 1024).toFixed(0)} KB function (at most ${MAX_FUNCTION / 1024} KB): check OPT_FLAGS and the wasm-opt version`)
          console.log(`core: wasm-opt ${OPT_FLAGS.join(' ')} (${optVersion}): ${(beforeBytes / 1024).toFixed(1)} KB -> ${(afterBytes / 1024).toFixed(1)} KB (${pct}%)`)
        } else {
          console.log('core: wasm-opt not found in PATH; skipping post-link release optimization (install binaryen for smaller core.wasm)')
        }
      }
      const stamp = { rustc: run('rustc', ['-V']), wasmOpt: optVersion, optFlags: optVersion && OPT_FLAGS.join(' '), profile }
      const stamped = temp('stamped')
      const { wasm, table } = splitSymbols(stampCore(readFileSync(source), stamp), out, symbols)
      writeFileSync(stamped, wasm)
      publish(stamped, out, table)
      if (kept) publish(stamped, kept, table)
      if (table) console.log(`core: verified ${table.verified.matched} / ${table.total} function bodies -> ${sidecar(out)}`)
      console.log(`core: ${profile} (${featureTag}), ${stamp.rustc}, ${stamp.wasmOpt ?? 'no wasm-opt'}: ${told(out)}`)
    } finally {
      for (const path of temps) rmSync(path, { force: true })
    }
  }

  // The page's small modules, each its own crate under core/, so the core stays its size and a page that needs none
  // downloads none: the Brotli decoder (#1113) with the FAR1 delta codec (#1626), and the driven car's engine sound
  // (#2503). The same key keeps them, and CI's core.wasm cache (keyed by engine/core/**) covers them. A few seconds to
  // build; always the release profile.
  for (const [folder, lib, name] of [['brotli', 'village_brotli', 'brotli'], ['engine-sound', 'village_engine_sound', 'engine-sound']]) {
    const crate = join(core, folder), wasm = join(engine, 'page', `${name}.wasm`)
    if (profile === 'dev-wasm' && existsSync(wasm)) continue
    const keptSmall = helperKey && join(cache, `${helperKey}.${name}.wasm`)
    if (keptSmall && existsSync(keptSmall)) {
      placeCoreFile(keptSmall, wasm)
      console.log(`core: kept ${name} build ${helperKey.slice(0, 12)}`)
    } else {
      execFileSync('cargo', ['build', '--release', '--locked', '--target', 'wasm32-unknown-unknown', '--target-dir', join(crate, 'target'), ...remap()], { cwd: crate, stdio: 'inherit' })
      const source = join(crate, 'target', 'wasm32-unknown-unknown', 'release', `${lib}.wasm`)
      placeCoreFile(source, wasm)
      if (keptSmall) { mkdirSync(cache, { recursive: true }); placeCoreFile(source, keptSmall) }
      console.log(`core: ${name}.wasm ${(statSync(wasm).size / 1024).toFixed(1)} KB`)
    }
  }
}
