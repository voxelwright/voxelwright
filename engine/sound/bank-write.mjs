// Shared manifest publication for the sample-bank builders. The lock covers the
// last read through rename, so slow renders or provider calls stay outside it.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export function withAudioBankWrite(root, publish) {
  mkdirSync(root, { recursive: true })
  const lock = join(root, '.manifest-write-lock')
  try {
    mkdirSync(lock)
  } catch (error) {
    if (error.code !== 'EEXIST') throw error
    throw new Error(`Audio bank is being published at ${root}. Retry after the other writer finishes.`, { cause: error })
  }
  try { return publish() }
  finally { rmSync(lock, { recursive: true, force: true }) }
}

/** Caller holds the bank lock. The temp file lives on the same filesystem. */
export function replaceAudioManifest(root, manifest) {
  const stage = mkdtempSync(join(root, '.manifest-stage-'))
  try {
    const temp = join(stage, 'manifest.json')
    writeFileSync(temp, JSON.stringify(manifest, null, 2) + '\n')
    renameSync(temp, join(root, 'manifest.json'))
  } finally { rmSync(stage, { recursive: true, force: true }) }
}

export function saveAudioManifest(root, manifest, { keepWorldRecordings = false } = {}) {
  withAudioBankWrite(root, () => {
    const path = join(root, 'manifest.json')
    if (keepWorldRecordings && existsSync(path)) {
      const live = JSON.parse(readFileSync(path, 'utf8'))
      for (const kind of ['beds', 'sfx']) {
        for (const [cue, entry] of Object.entries(live[kind] ?? {})) {
          if (entry.packTakes?.length) manifest[kind][cue] = entry
        }
      }
    }
    manifest.generatedAt = new Date().toISOString()
    replaceAudioManifest(root, manifest)
  })
}
