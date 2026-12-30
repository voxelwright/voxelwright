// Shared manifest publication for the sample-bank builders. The lock covers the
// last read through rename, so slow renders or provider calls stay outside it.
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import type { AiManifest, AiRadioStation, AiRadioTrack, AiSfxEntry, AiTrackEntry } from '../page/sound/ai.ts'

// The bank is the game's manifest (engine/page/sound/ai.ts) with what the builders note beside it.

/** One song on a radio station. */
export interface BankRadioTrack extends Omit<AiRadioTrack, 'sha256'> {
  /** The workshop writes null when nobody has hashed the file. */
  sha256?: string | null
}

export interface BankRadioStation extends Omit<AiRadioStation, 'tracks'> {
  tracks: BankRadioTrack[]
}

/** A loop, a piece of place music or a station's first song. */
export interface BankTrack extends Omit<AiTrackEntry, 'tracks'> {
  tracks?: BankRadioTrack[]
  /** The recorded takes it was cut from, by checksum. A made sound has none. */
  packTakes?: string[]
  files?: undefined
}

/** A sound effect and its variations. */
export interface BankSfx extends AiSfxEntry {
  packTakes?: string[]
  file?: undefined
  sha256?: undefined
}

/** `manifest.json` in a sample bank. */
export interface AudioManifest extends Omit<AiManifest, 'music' | 'radio' | 'stations' | 'beds' | 'sfx'> {
  music: Record<string, BankTrack>
  radio: Record<string, BankTrack>
  stations?: BankRadioStation[]
  beds: Record<string, BankTrack>
  sfx: Record<string, BankSfx>
}

/** What a folder of recordings has: no music and no radio. */
export type RecordedBank = Pick<AudioManifest, 'beds' | 'sfx'>

/** Entries to add to a bank. */
export type AudioImports = Pick<AudioManifest, 'music' | 'radio' | 'beds' | 'sfx'>

export function withAudioBankWrite<T>(root: string, publish: () => T): T {
  mkdirSync(root, { recursive: true })
  const lock = join(root, '.manifest-write-lock')
  try {
    mkdirSync(lock)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    throw new Error(`Audio bank is being published at ${root}. Retry after the other writer finishes.`, { cause: error })
  }
  try { return publish() }
  finally { rmSync(lock, { recursive: true, force: true }) }
}

/** Copies the bank while nobody can write to it. Answers what `readSnapshot` read from the copy, or false when there is no bank. */
export function copyAudioBank(source: string, destination: string): boolean
export function copyAudioBank<T>(source: string, destination: string, readSnapshot: () => T): T | false
export function copyAudioBank(source: string, destination: string, readSnapshot: () => unknown = () => true) {
  if (!existsSync(join(source, 'manifest.json'))) return false
  return withAudioBankWrite(source, () => {
    cpSync(source, destination, { recursive: true, filter: (path) => !basename(path).startsWith('.') })
    return readSnapshot()
  })
}

/** Installs known relative paths from a staging directory on the same volume. Caller holds the bank lock. */
export function installAudioFiles(root: string, staged: string, files: Iterable<string>) {
  for (const file of files) {
    const target = join(root, file)
    mkdirSync(dirname(target), { recursive: true })
    renameSync(join(staged, file), target)
  }
}

/** Caller holds the bank lock and has already published this manifest. */
export function pruneAudioVariations(root: string, manifest: Pick<AudioManifest, 'sfx'>, candidates: readonly string[]) {
  if (!candidates.length) return
  const used = new Set(Object.values(manifest.sfx).flatMap((entry) => entry.files ?? []))
  for (const file of candidates) {
    if (/^sfx\/[a-z0-9_-]+\.mp3$/.test(file) && !used.has(file)) rmSync(join(root, file), { force: true })
  }
}

/** Caller holds the bank lock. The temp file lives on the same filesystem. */
export function replaceAudioManifest(root: string, manifest: AudioManifest | RecordedBank) {
  const stage = mkdtempSync(join(root, '.manifest-stage-'))
  try {
    const temp = join(stage, 'manifest.json')
    writeFileSync(temp, JSON.stringify(manifest, null, 2) + '\n')
    renameSync(temp, join(root, 'manifest.json'))
  } finally { rmSync(stage, { recursive: true, force: true }) }
}

export function readAudioManifest(root: string): AudioManifest | null {
  try {
    // Only the version is checked: a file of version 1 is taken for a whole manifest, as `publishAudioImports` writes it.
    const manifest: AudioManifest | null = JSON.parse(readFileSync(join(root, 'manifest.json'), 'utf8'))
    return manifest?.version === 1 ? manifest : null
  } catch (error) {
    if (error instanceof SyntaxError || (error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}

function mergeAudioImports(live: Partial<AudioManifest>, imported: AudioImports): AudioManifest {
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

export function publishAudioImports(root: string, changes: AudioImports, { stage, files = [] }: { stage?: string; files?: Iterable<string> } = {}) {
  return withAudioBankWrite(root, () => {
    const manifest = mergeAudioImports(readAudioManifest(root) ?? {}, changes)
    if (stage) installAudioFiles(root, stage, files)
    manifest.generatedAt = new Date().toISOString()
    replaceAudioManifest(root, manifest)
    return manifest
  })
}
