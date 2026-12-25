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
//
// A release build is then optimised by binaryen's `wasm-opt` when it is on PATH (`VW_REQUIRE_WASM_OPT=1`, set by the
// deploy, fails without it). Every build is stamped with its compiler and optimiser (page/core-meta.ts), which a flight
// recorder report carries as `meta.coreBuild` with the file's size and hash (#1924).
//
//   npm run core                     (node core/build.mjs [--dev | --fast | --release] [--browser] [--out <path>] [--no-cache])
//   npm --prefix engine run core -- --release
//   npm --prefix engine run core:browser
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { constants, copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { largestFunction, stampCore } from '../page/core-meta.ts'

const engine = new URL('..', import.meta.url).pathname, core = join(engine, 'core')
const args = process.argv.slice(2)
const profileFlags = ['--dev', '--fast', '--release'].filter((flag) => args.includes(flag))
if (profileFlags.length > 1) { console.error(`core: pass at most one of --dev, --fast, --release (got ${profileFlags.join(', ')})`); process.exit(2) }
const profile = args.includes('--release') ? 'release' : args.includes('--dev') ? 'dev-wasm' : args.includes('--fast') ? 'fast-wasm' : process.env.CI ? 'release' : 'fast-wasm'
const browser = args.includes('--browser')
const outIdx = args.indexOf('--out')
if (outIdx !== -1 && !args[outIdx + 1]) { console.error('core: --out requires a file path'); process.exit(2) }
const out = outIdx !== -1 ? resolve(process.cwd(), args[outIdx + 1]) : join(engine, 'page', 'core.wasm')
const featureTag = browser ? 'browser' : 'full'
const cargoFeatureArgs = browser ? ['--no-default-features'] : []
const targetDir = browser ? join(core, 'target', 'browser') : join(core, 'target')
// Named every time: with CARGO_TARGET_DIR set, cargo built somewhere else and the old core from here was copied as the new one.
const cargoTargetDirArgs = ['--target-dir', targetDir]
const built = join(targetDir, 'wasm32-unknown-unknown', profile, 'village_core.wasm')
const cache = join(homedir(), '.village', 'engine', 'core-cache')
const run = (cmd, args) => execFileSync(cmd, args, { cwd: core, encoding: 'utf8' }).trim()

const wasmOptVersion = () => {
  try { return execFileSync('wasm-opt', ['--version'], { cwd: core, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() }
  catch { return null }
}
const optVersion = profile === 'release' ? wasmOptVersion() : null
if (profile === 'release' && !optVersion && process.env.VW_REQUIRE_WASM_OPT) { console.error('core: VW_REQUIRE_WASM_OPT is set and wasm-opt is not on PATH'); process.exit(1) }
// -O3 alone inlines every function with one caller, which made `bodies_advance` one 360 KB function: V8 compiles it
// whole on the mover's first step. The limit (binaryen's instruction count) keeps the large callees apart, and the file
// comes out smaller (measured, #1924).
const OPT_FLAGS = ['-O3', '--one-caller-inline-max-function-size=2000']
// The most one optimised function may weigh. On the mover's first step V8 compiles it whole: 360 KB added 13 ms of a
// 33 ms step on a desktop, so 200 KB keeps one function's compile near a third of the step.
const MAX_FUNCTION = 200 * 1024
const WASM_FEATURES = ['--enable-simd', '--enable-bulk-memory', '--enable-sign-ext', '--enable-nontrapping-float-to-int', '--enable-mutable-globals', '--enable-multivalue']
const short = (data) => createHash('sha256').update(data).digest('hex').slice(0, 12)
const told = (path) => { const bytes = readFileSync(path); return `${(bytes.length / 1024).toFixed(1)} KB, sha256 ${short(bytes)}` }

/** A clone where the disk can (APFS), a copy elsewhere, written beside and renamed so a reader never sees half. */
const place = (from, to) => {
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

// Settings that make cargo build something else from the same sources: with one set, nothing is kept or reused.
const overridden = Object.keys(process.env).some((name) => /^(RUSTFLAGS|RUSTC|CARGO_ENCODED_RUSTFLAGS|CARGO_BUILD_(RUSTFLAGS|RUSTC)|CARGO_PROFILE_\w+|CARGO_TARGET_WASM32_UNKNOWN_UNKNOWN_RUSTFLAGS)$/.test(name))

/** The key of what is committed under core/ and the compiler, or null when core/ has changes or git cannot say. */
const key = () => {
  if (args.includes('--no-cache') || overridden) return null
  try {
    if (run('git', ['status', '--porcelain', '--', '.']) !== '') return null
    const tree = run('git', ['rev-parse', 'HEAD:./'])
    const rustc = run('rustc', ['-V']).replace(/[^\w.-]+/g, '_')
    const optTag = profile === 'release' ? (optVersion ? `-${optVersion.replace(/[^\w.-]+/g, '_')}-${short(OPT_FLAGS.join(' '))}` : '-noopt') : ''
    // The stamp is written by a file outside core/.
    const stamp = short(readFileSync(join(engine, 'page', 'core-meta.ts')))
    return `${tree}-${rustc}-${REMAPPED}-${profile}-${featureTag}${optTag}-${stamp}`
  } catch { return null }
}

const k = key(), kept = k && join(cache, `${k}.wasm`)
if (kept && existsSync(kept)) {
  place(kept, out)
  console.log(`core: kept ${profile} (${featureTag}) build ${k.slice(0, 12)}: ${told(out)}`)
} else {
  execFileSync('cargo', ['build', '--profile', profile, '--target', 'wasm32-unknown-unknown', ...cargoTargetDirArgs, ...cargoFeatureArgs, ...remap()], { cwd: core, stdio: 'inherit' })
  let source = built
  const temps = []
  const temp = (tag) => { const path = `${built}.${process.pid}.${tag}.wasm`; temps.push(path); return path }
  try {
    if (profile === 'release') {
      if (optVersion) {
        const beforeBytes = statSync(built).size
        source = temp('opt')
        execFileSync('wasm-opt', [...OPT_FLAGS, ...WASM_FEATURES, built, '-o', source], { cwd: core, stdio: 'inherit' })
        const afterBytes = statSync(source).size
        const pct = (((afterBytes - beforeBytes) / beforeBytes) * 100).toFixed(1)
        const largest = largestFunction(readFileSync(source))
        if (largest > MAX_FUNCTION) throw new Error(`core: wasm-opt made a ${(largest / 1024).toFixed(0)} KB function (at most ${MAX_FUNCTION / 1024} KB): check OPT_FLAGS and the wasm-opt version`)
        console.log(`core: wasm-opt ${OPT_FLAGS.join(' ')} (${optVersion}): ${(beforeBytes / 1024).toFixed(1)} KB -> ${(afterBytes / 1024).toFixed(1)} KB (${pct}%)`)
      } else {
        console.log('core: wasm-opt not found in PATH; skipping post-link release optimization (install binaryen for smaller core.wasm)')
      }
    }
    const stamp = { rustc: run('rustc', ['-V']), wasmOpt: optVersion, optFlags: optVersion && OPT_FLAGS.join(' ') }
    const stamped = temp('stamped')
    writeFileSync(stamped, stampCore(readFileSync(source), stamp))
    place(stamped, out)
    if (kept) { mkdirSync(cache, { recursive: true }); place(stamped, kept) }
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
  const keptSmall = k && join(cache, `${k}.${name}.wasm`)
  if (keptSmall && existsSync(keptSmall)) {
    place(keptSmall, wasm)
    console.log(`core: kept ${name} build ${k.slice(0, 12)}`)
  } else {
    execFileSync('cargo', ['build', '--release', '--locked', '--target', 'wasm32-unknown-unknown', '--target-dir', join(crate, 'target'), ...remap()], { cwd: crate, stdio: 'inherit' })
    const source = join(crate, 'target', 'wasm32-unknown-unknown', 'release', `${lib}.wasm`)
    place(source, wasm)
    if (keptSmall) { mkdirSync(cache, { recursive: true }); place(source, keptSmall) }
    console.log(`core: ${name}.wasm ${(statSync(wasm).size / 1024).toFixed(1)} KB`)
  }
}
