// @ts-nocheck
// Shared manifest publication for the sample-bank builders. The lock covers the
// last read through rename, so slow renders or provider calls stay outside it.
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync, type PathLike } from 'node:fs'
import { basename, dirname, join } from 'node:path'

export function withAudioBankWrite(root: PathLike, publish) {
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

export function copyAudioBank(source: string, destination: string, readSnapshot = () => true) {
  if (!existsSync(join(source, 'manifest.json'))) return false
  return withAudioBankWrite(source, () => {
    cpSync(source, destination, { recursive: true, filter: (path) => !basename(path).startsWith('.') })
    return readSnapshot()
  })
}

/** Installs known relative paths from a staging directory on the same volume. Caller holds the bank lock. */
export function installAudioFiles(root: string, staged: string, files) {
  for (const file of files) {
    const target = join(root, file)
    mkdirSync(dirname(target), { recursive: true })
    renameSync(join(staged, file), target)
  }
}

/** Caller holds the bank lock and has already published this manifest. */
export function pruneAudioVariations(root: string, manifest: { sfx: { [s: string]: unknown } | ArrayLike<unknown> }, candidates) {
  if (!candidates.length) return
  const used = new Set(Object.values(manifest.sfx).flatMap((entry) => entry.files ?? []))
  for (const file of candidates) {
    if (/^sfx\/[a-z0-9_-]+\.mp3$/.test(file) && !used.has(file)) rmSync(join(root, file), { force: true })
  }
}

/** Caller holds the bank lock. The temp file lives on the same filesystem. */
export function replaceAudioManifest(root: string, manifest) {
  const stage = mkdtempSync(join(root, '.manifest-stage-'))
  try {
    const temp = join(stage, 'manifest.json')
    writeFileSync(temp, JSON.stringify(manifest, null, 2) + '\n')
    renameSync(temp, join(root, 'manifest.json'))
  } finally { rmSync(stage, { recursive: true, force: true }) }
}

export function readAudioManifest(root: string) {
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

export function publishAudioImports(root: string, changes: { music: {}; radio: {}; beds: {}; sfx: {} }, { stage, files = [] }: { stage?: string; files?: Set<string> } = {}) {
  return withAudioBankWrite(root, () => {
    const manifest = mergeAudioImports(readAudioManifest(root) ?? {}, changes)
    if (stage) installAudioFiles(root, stage, files)
    manifest.generatedAt = new Date().toISOString()
    replaceAudioManifest(root, manifest)
    return manifest
  })
}
