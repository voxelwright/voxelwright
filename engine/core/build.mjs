// Builds the core as wasm into page/core.wasm (#465). The release build is one crate with LTO and one codegen unit,
// 27 to 54 s on this machine under the load of parallel agents, and every new worktree paid it before its first check.
// The wasm depends only on what git holds under core/ and on the compiler (the same tree built in two worktrees gave
// the same bytes), so a build is kept by that pair in ~/.village/engine/core-cache and copied (cloned on APFS, never
// linked) into a checkout whose core/ is committed and clean. A core/ with changes is always built and never kept.
//
// Two profiles (Cargo.toml): `--fast` (`fast-wasm`: opt-level 2, no LTO, 16 codegen units, incremental) is the default
// for local work and rebuilds in a fraction of the time; `--release` (LTO, one codegen unit) is what a production
// deploy ships. With neither flag, CI (the `CI` environment variable) builds release and everything else builds fast.
//
//   npm run core                     (node core/build.mjs [--fast | --release] [--no-cache])
//   npm --prefix engine run core -- --release
import { execFileSync } from 'node:child_process'
import { constants, copyFileSync, existsSync, mkdirSync, renameSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const engine = new URL('..', import.meta.url).pathname, core = join(engine, 'core'), out = join(engine, 'page', 'core.wasm')
const args = process.argv.slice(2)
if (args.includes('--fast') && args.includes('--release')) { console.error('core: pass --fast or --release, not both'); process.exit(2) }
const profile = args.includes('--release') ? 'release' : args.includes('--fast') ? 'fast-wasm' : process.env.CI ? 'release' : 'fast-wasm'
const built = join(core, 'target', 'wasm32-unknown-unknown', profile, 'village_core.wasm')
const cache = join(homedir(), '.village', 'engine', 'core-cache')
const run = (cmd, args) => execFileSync(cmd, args, { cwd: core, encoding: 'utf8' }).trim()

/** A clone where the disk can (APFS), a copy elsewhere, written beside and renamed so a reader never sees half. */
const place = (from, to) => {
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

/** The key of what is committed under core/ and the compiler, or null when core/ has changes or git cannot say. */
const key = () => {
  if (args.includes('--no-cache')) return null
  try {
    if (run('git', ['status', '--porcelain', '--', '.']) !== '') return null
    const tree = run('git', ['rev-parse', 'HEAD:./'])
    const rustc = run('rustc', ['-V']).replace(/[^\w.-]+/g, '_')
    return `${tree}-${rustc}-${REMAPPED}-${profile}`
  } catch { return null }
}

const k = key(), kept = k && join(cache, `${k}.wasm`)
if (kept && existsSync(kept)) {
  place(kept, out)
  console.log(`core: kept ${profile} build ${k.slice(0, 12)}`)
} else {
  execFileSync('cargo', ['build', '--profile', profile, '--target', 'wasm32-unknown-unknown', ...remap()], { cwd: core, stdio: 'inherit' })
  place(built, out)
  if (kept) { mkdirSync(cache, { recursive: true }); place(built, kept) }
}
