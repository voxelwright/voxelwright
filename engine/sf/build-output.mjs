import { existsSync, lstatSync, mkdirSync, readdirSync, rmSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'

/** Reserve an unused output directory. Remove only this build's directory on failure. */
export function createFreshSfOutput(out) {
  mkdirSync(dirname(out), { recursive: true })
  try {
    mkdirSync(out)
  } catch (error) {
    if (error.code === 'EEXIST') return false
    throw error
  }
  const created = lstatSync(out)
  process.once('exit', (code) => {
    if (code === 0) return
    const remaining = lstatSync(out, { throwIfNoEntry: false })
    if (remaining?.dev === created.dev && remaining.ino === created.ino) rmSync(out, { recursive: true, force: true })
  })
  process.once('SIGINT', () => process.exit(130))
  process.once('SIGTERM', () => process.exit(143))
  return true
}

/** The first file of the engine's source changed after `wasm` was put in place, or null: the page would carry an older engine. */
export function newerSource(core, wasm) {
  const made = statSync(wasm).mtimeMs, src = readdirSync(join(core, 'src'), { recursive: true }).map(file => join('src', file))
  return ['Cargo.toml', 'Cargo.lock', ...src].find(file => /\.(rs|toml|lock)$/.test(file) && existsSync(join(core, file)) && statSync(join(core, file)).mtimeMs > made) ?? null
}
