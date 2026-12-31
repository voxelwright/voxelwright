import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { RecordedBank } from '../bank-write.ts'
import { WORLD_PACK_BEDS, WORLD_PACK_SFX, type WorldTake } from './world-cues.ts'

/** A cue that a complete overlay has, and how many clips of it. */
export interface RequiredCue {
  kind: keyof RecordedBank
  cue: string
  count: number
  source: WorldTake['pack']
}

/** What `preflightRecordedOverlay` found. */
export interface OverlayPreflight {
  ok: boolean
  status: 'ok' | 'missing-root' | 'missing-manifest' | 'invalid-manifest' | 'partial'
  root: string
  missingCues: string[]
  invalidCues: string[]
  presentCues: string[]
  requiredCount: number
  message: string
}

/** An entry as it may be on disk, with any part of it missing. */
interface FoundEntry {
  file?: string
  files?: string[]
  source?: string
}

const defaultLocalOverlayDir = resolve(fileURLToPath(new URL('../../.recorded-sound', import.meta.url)))
export const overlayClip = /^recorded\/(?:sfx|beds)\/[a-z0-9_]+-[a-f0-9]{16}\.mp3$/

function resolveMainOverlayDir(localDir = defaultLocalOverlayDir) {
  try {
    const common = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
      cwd: dirname(localDir),
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim()
    if (basename(common) === '.git') return join(dirname(common), 'engine', '.recorded-sound')
  } catch {
    // Non-git checkout or missing git binary: fall back to the local checkout path.
  }
  return null
}

/**
 * Resolve the local recorded sound overlay directory.
 * Checks VOXELWRIGHT_RECORDED_SOUND, then this worktree's `engine/.recorded-sound`,
 * then the main checkout's shared `engine/.recorded-sound`.
 */
export function resolveOverlayDir({ env = process.env, localDir = defaultLocalOverlayDir, mainDir }: { env?: NodeJS.ProcessEnv; localDir?: string; mainDir?: string | null } = {}) {
  const configured = env.VOXELWRIGHT_RECORDED_SOUND?.trim()
  if (configured) return resolve(configured)
  const local = resolve(localDir)
  if (existsSync(join(local, 'manifest.json'))) return local
  const shared = mainDir !== undefined ? (mainDir ? resolve(mainDir) : null) : resolveMainOverlayDir(local)
  if (shared && existsSync(join(shared, 'manifest.json'))) return shared
  if (existsSync(local)) return local
  return shared ?? local
}

export const overlayDir = resolveOverlayDir()

/** Required Sonniss cues and beds expected in a complete local recording overlay. */
export function requiredRecordedOverlayCues() {
  const required: RequiredCue[] = []
  for (const [cue, recipe] of Object.entries(WORLD_PACK_SFX)) {
    if (recipe.take.pack === 'sonniss') {
      required.push({ kind: 'sfx', cue, count: recipe.count ?? 1, source: recipe.take.pack })
    }
  }
  for (const [cue, recipe] of Object.entries(WORLD_PACK_BEDS)) {
    if (recipe.take.pack === 'sonniss') {
      required.push({ kind: 'beds', cue, count: 1, source: recipe.take.pack })
    }
  }
  return required
}

/**
 * Validate a local recording overlay root without mutating files.
 * Distinguishes a missing overlay root/manifest from a partial overlay and names missing cues explicitly.
 */
export function preflightRecordedOverlay(root = overlayDir): OverlayPreflight {
  const dir = resolve(root)
  const required = requiredRecordedOverlayCues()
  const hint = 'run "node engine/sound/packs/build-world.ts --local" or set VOXELWRIGHT_RECORDED_SOUND'
  const fail = (status: OverlayPreflight['status'], message: string, extra: Partial<Pick<OverlayPreflight, 'missingCues' | 'invalidCues' | 'presentCues'>> = {}) => ({
    ok: false,
    status,
    root: dir,
    missingCues: required.map((r) => r.cue),
    invalidCues: [],
    presentCues: [],
    requiredCount: required.length,
    message,
    ...extra,
  })
  if (!existsSync(dir)) return fail('missing-root', `missing local recording overlay root at ${dir}; ${hint}`)
  const manifestPath = join(dir, 'manifest.json')
  if (!existsSync(manifestPath)) return fail('missing-manifest', `missing local recording overlay manifest at ${manifestPath}; ${hint}`)

  // Anything may be missing from the file: the loop below checks each entry it needs.
  let bank: Partial<Record<keyof RecordedBank, Record<string, FoundEntry>>> | null
  try {
    bank = JSON.parse(readFileSync(manifestPath, 'utf8'))
  } catch (error) {
    return fail('invalid-manifest', `invalid local recording overlay manifest at ${manifestPath}: ${(error as Error).message}`)
  }
  if (!bank || typeof bank !== 'object') {
    return fail('invalid-manifest', `invalid local recording overlay manifest at ${manifestPath}: expected JSON object`)
  }

  const missingCues: string[] = []
  const invalidCues: string[] = []
  const presentCues: string[] = []
  for (const { kind, cue, count, source } of required) {
    const entry = bank?.[kind]?.[cue]
    const files = kind === 'beds' ? (entry?.file ? [entry.file] : []) : (Array.isArray(entry?.files) ? entry.files : [])
    if (!entry || files.length !== count || files.some((file) => !file)) {
      missingCues.push(cue)
      continue
    }
    if (entry.source !== source) {
      invalidCues.push(`${cue} (source=${entry.source ?? 'none'}, expected=${source})`)
      continue
    }
    const badFiles = files.filter((file: string) => !overlayClip.test(file) || !existsSync(join(dir, file)))
    if (badFiles.length) {
      invalidCues.push(`${cue} (missing clip: ${badFiles.join(', ')})`)
      continue
    }
    presentCues.push(cue)
  }

  if (missingCues.length || invalidCues.length) {
    const details: string[] = []
    if (missingCues.length) details.push(`missing ${missingCues.length}: ${missingCues.join(', ')}`)
    if (invalidCues.length) details.push(`invalid ${invalidCues.length}: ${invalidCues.join(', ')}`)
    return fail(
      'partial',
      `partial local recording overlay at ${dir} (${presentCues.length}/${required.length} ready; ${details.join('; ')}); ${hint}`,
      { missingCues, invalidCues, presentCues },
    )
  }

  return {
    ok: true,
    status: 'ok',
    root: dir,
    missingCues: [],
    invalidCues: [],
    presentCues,
    requiredCount: required.length,
    message: `local recording overlay ready at ${dir} (${presentCues.length}/${required.length} Sonniss cues)`,
  }
}

/** The local recordings, or none when the folder has no manifest. The file is taken as `build-world.ts` wrote it. */
export function readRecordedOverlay(root = overlayDir): RecordedBank {
  try {
    return JSON.parse(readFileSync(join(root, 'manifest.json'), 'utf8'))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    return { sfx: {}, beds: {} }
  }
}

export function withRecordedOverlay<T extends RecordedBank>(manifest: T, root = overlayDir) {
  const overlay = readRecordedOverlay(root)
  return { ...manifest, sfx: { ...manifest.sfx, ...overlay.sfx }, beds: { ...manifest.beds, ...overlay.beds } }
}
