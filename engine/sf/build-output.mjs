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

/**
 * What a build publishes of a placements list (page/placements.ts): the fields the page reads, and nothing else. The
 * evidence (what was photographed, and where in it) stays with the list; the page takes an empty one.
 */
export function runtimePlacements({ version, placements }) {
  return {
    version,
    placements: placements.map(({ id, kind, mount, host, face, frame, light, source, error_cm, state, name }) => ({
      id, kind, mount, host,
      face: { centre: [...face.centre], turn: face.turn, tilt: face.tilt, size: [...face.size] },
      frame: { border: frame.border, deep: frame.deep, posts: frame.posts.map((post) => [...post]) },
      light, source, evidence: [], error_cm, state,
      ...(name === undefined ? {} : { name }),
    })),
  }
}

/** The first file of the engine's source changed after `wasm` was put in place, or null: the page would carry an older engine. */
export function newerSource(core, wasm) {
  const made = statSync(wasm).mtimeMs, src = readdirSync(join(core, 'src'), { recursive: true }).map(file => join('src', file))
  return ['Cargo.toml', 'Cargo.lock', ...src].find(file => /\.(rs|toml|lock)$/.test(file) && existsSync(join(core, file)) && statSync(join(core, file)).mtimeMs > made) ?? null
}
