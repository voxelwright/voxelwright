import { lstatSync, mkdirSync, rmSync } from 'node:fs'
import { dirname } from 'node:path'

/** Reserve an unused output directory. Remove only this build's directory on failure. */
export function createFreshSfOutput(out: string) {
  mkdirSync(dirname(out), { recursive: true })
  try {
    mkdirSync(out)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false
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
