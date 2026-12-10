// Shared manifest publication for the sample-bank builders. The lock covers the
// last read through rename, so slow renders or provider calls stay outside it.
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'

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

export function copyAudioBank(source, destination) {
  if (!existsSync(join(source, 'manifest.json'))) return false
  withAudioBankWrite(source, () => {
    cpSync(source, destination, { recursive: true, filter: (path) => !basename(path).startsWith('.') })
  })
  return true
}

/** Caller holds the bank lock and has already published this manifest. */
export function pruneAudioVariations(root, manifest, candidates) {
  if (!candidates.length) return
  const used = new Set(Object.values(manifest.sfx).flatMap((entry) => entry.files ?? []))
  for (const file of candidates) {
    if (/^sfx\/[a-z0-9_-]+\.mp3$/.test(file) && !used.has(file)) rmSync(join(root, file), { force: true })
  }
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

export function readAudioManifest(root) {
  try {
    const manifest = JSON.parse(readFileSync(join(root, 'manifest.json'), 'utf8'))
    return manifest?.version === 1 ? manifest : null
  } catch (error) {
    if (error instanceof SyntaxError || error.code === 'ENOENT') return null
    throw error
  }
}

function mergeAudioImports(live, imported) {
  const sfx = { ...live.sfx }
  for (const [cue, entry] of Object.entries(imported.sfx)) {
    const previous = sfx[cue]
    sfx[cue] = { ...previous, ...entry, files: [...new Set([...(previous?.files ?? []), ...entry.files])].sort() }
  }
  return {
    ...live,
    version: 1,
    music: { ...live.music, ...imported.music },
    radio: { ...live.radio, ...imported.radio },
    beds: { ...live.beds, ...imported.beds },
    sfx,
  }
}

export function saveAudioManifest(root, manifest, { keepWorldRecordings = false, mergeImports = false, pruneSfx = [] } = {}) {
  return withAudioBankWrite(root, () => {
    const live = (keepWorldRecordings || mergeImports) && readAudioManifest(root)
    if (mergeImports) manifest = mergeAudioImports(live || {}, manifest)
    if (keepWorldRecordings && live) {
      for (const kind of ['beds', 'sfx']) {
        for (const [cue, entry] of Object.entries(live[kind] ?? {})) {
          if (entry.packTakes?.length) manifest[kind][cue] = entry
        }
      }
    }
    manifest.generatedAt = new Date().toISOString()
    replaceAudioManifest(root, manifest)
    pruneAudioVariations(root, manifest, pruneSfx)
    return manifest
  })
}
