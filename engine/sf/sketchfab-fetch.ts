#!/usr/bin/env node
// Autonomous Sketchfab Download API v3 weapon importer & normalizer (#1084).
//
// Fetches CC0 / CC-BY 3D weapon assets from Sketchfab, verifies license compliance,
// downloads `.glb` (or packs `.gltf` zip -> single `.glb` via local Blender 4.2),
// normalizes orientation/scale/grip/muzzle into canonical glTF 2.0 weapon space
// (+X right, +Y up, -Z forward, meters, origin at right-hand grip), updates
// `engine/sf/weapons/manifest.json`, and auto-records attribution in `CREDITS.md`
// and `DATA-LICENSES.md`.
//
// Usage:
//   node engine/sf/sketchfab-fetch.ts <url-or-uid> --weapon <id> [options]
//   node engine/sf/sketchfab-fetch.ts --info <url-or-uid>
//   node engine/sf/sketchfab-fetch.ts --search "<query>" [--limit 8] [--max-faces 25000]
//   node engine/sf/sketchfab-fetch.ts --list

import { execFileSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Vec3 } from './shapes.ts'

const __dirname = dirname(fileURLToPath(import.meta.url))
export const REPO_ROOT = resolve(__dirname, '..', '..')
export const DEFAULT_WEAPONS_DIR = join(__dirname, 'weapons')
export const LOCAL_WEAPONS_DIR = join(homedir(), '.village', 'weapons')
export const DEFAULT_TOKEN_FILE = join(homedir(), '.village', 'sketchfab-token')
export const NORMALIZE_SCRIPT = join(__dirname, 'weapons', 'normalize_weapon.py')
export const CREDITS_PATH = join(REPO_ROOT, 'CREDITS.md')
export const DATA_LICENSES_PATH = join(REPO_ROOT, 'DATA-LICENSES.md')

const API_BASE = 'https://api.sketchfab.com/v3'

/** A weapon of the game, and how long its model is made. */
export interface WeaponSlot { id: string; label: string; category: string; targetLengthM: number; aliases?: string[] }

/** A model's licence as Sketchfab sends it. Nothing here is sure to be text: `validateLicense` makes it so. */
export interface SketchfabLicense { slug?: unknown; label?: unknown; fullName?: unknown; url?: unknown }
/** What a model may be used for. `reason` says why not. */
export type LicenseCheck =
  | { ok: true; slug: string; tier: 'cc0' | 'cc-by' | 'cc-by-sa'; label: string; url: string; attributionRequired: boolean; warning: string | null }
  | { ok: false; slug: string; label: string; url?: string; reason: string }

/** What this file reads of a model in Sketchfab's answers (`/models/<uid>`, `/search`). Taken as their API describes it; only the licence is checked. */
interface SketchfabModel {
  uid: string
  name: string
  viewerUrl?: string
  user?: { username?: string; displayName?: string; profileUrl?: string }
  license?: SketchfabLicense | null
  isDownloadable: boolean
  vertexCount: number
  faceCount: number
  animationCount: number
}
/** Sketchfab's answer to `/models/<uid>/download`: a link for each format (`glb`, `gltf`, `usdz`). Taken as their API describes it. */
type SketchfabDownloads = Partial<Record<string, { url?: string; size?: number } | null>>

/** How to sign in. `fallbackBearer` is tried when a token is refused. */
export interface SketchfabAuth { scheme: 'Bearer' | 'Token'; token: string; fallbackBearer: string | null }

interface Bounds { min: number[]; max: number[] }
/** What weapons/normalize_weapon.py measured on the model it wrote. Metres are glTF's, cells are `handR`'s. */
interface NormalizeReport {
  bakedStatic: boolean
  vertices: number
  triangles: number
  outputBytes: number
  lengthMeters: number
  scaleFactor: number
  boundsMeters: Bounds
  boundsCells: Bounds
  gripMeters: number[]
  muzzleMeters: number[]
  muzzleCells: number[]
  /** Loose pieces it took out. */
  prunedIslands: { object: string; bone: string | null; vertices: number; gapRatio: number }[]
  provenanceWarnings: string[]
  keptAnimations: string[]
  droppedAnimations: string[]
  /** Pixels each way, before and after. */
  resizedTextures: { name: string; from: [number, number]; to: [number, number] }[]
}
/** An entry of weapons/manifest.json. */
export interface WeaponRecord extends Omit<NormalizeReport, 'provenanceWarnings'> {
  /** Not there on a model that was fetched before it was kept. */
  provenanceWarnings?: string[]
  weapon: string
  file: string
  uid: string
  title: string
  author: string
  authorUsername: string | null
  authorUrl: string
  sourceUrl: string
  license: string
  licenseSlug: string
  licenseUrl: string
  downloadFormat: string
  fetchedAt: string
}
/** By weapon id. */
export type WeaponRecords = Record<string, WeaponRecord>
export interface WeaponsManifest { convention: string; handRConversion: string; weapons: WeaponRecords }

type CliOptions = ReturnType<typeof parseCliArgs>

/** Active 8-weapon roster (`engine/page/sound/combat.ts` & `engine/page/radial.ts`). */
export const WEAPON_ROSTER: WeaponSlot[] = [
  { id: 'sixSeven', label: '6.7 Pistol', category: 'firearm', targetLengthM: 0.28 },
  { id: 'deagle', label: 'Deagle .50', category: 'firearm', targetLengthM: 0.35 },
  { id: 'mac10', label: 'Mac-10', category: 'firearm', targetLengthM: 0.54 },
  { id: 'ak47', label: 'AK47', category: 'firearm', targetLengthM: 0.96, aliases: ['rifle'] },
  { id: 'awp', label: 'AWP', category: 'firearm', targetLengthM: 1.24 },
  { id: 'rocket', label: 'Rocket', category: 'heavy', targetLengthM: 1.12 },
  { id: 'laser', label: 'Laser', category: 'scifi', targetLengthM: 0.48 },
  { id: 'saber', label: 'Lightsaber (hilt only)', category: 'melee', targetLengthM: 0.29 },
]

export const WEAPON_IDS = new Set(WEAPON_ROSTER.map((w) => w.id))

/** Canonicalize weapon ID (resolving legacy `rifle` alias -> `ak47`). */
export function normalizeWeaponId(raw: unknown) {
  if (!raw || typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (trimmed === 'rifle') return 'ak47'
  if (WEAPON_IDS.has(trimmed)) return trimmed
  const lower = trimmed.toLowerCase()
  for (const w of WEAPON_ROSTER) {
    if (w.id.toLowerCase() === lower) return w.id
    if (w.aliases?.includes(lower)) return w.id
  }
  return null
}

/** Extracts the 32-hex Sketchfab model UID from a full URL, embed URL, API URL, or raw UID. */
export function parseSketchfabUid(input: unknown) {
  if (!input || typeof input !== 'string') return null
  const s = input.trim()
  if (/^[0-9a-f]{32}$/i.test(s)) return s.toLowerCase()
  let pathname = s
  try {
    const u = new URL(s)
    if (!/(^|\.)sketchfab\.com$/i.test(u.hostname)) return null
    pathname = u.pathname
  } catch {
    return null
  }
  // Matches: /3d-models/<slug>-<32hex>, /models/<32hex>, /v3/models/<32hex>, /models/<32hex>/embed
  const m = pathname.match(/(?:\/(?:3d-models\/(?:[^/]+-)?|models\/|v3\/models\/))([0-9a-f]{32})(?:\/|$)/i)
  return m ? m[1].toLowerCase() : null
}

/**
 * Validates a Sketchfab license object against Voxelwright's commercial/redistribution policy.
 * Allows CC0 (`cc0`) and CC-BY (`by`) by default. Rejects CC-BY-NC, CC-BY-ND, Standard, Editorial.
 * Allows CC-BY-SA (`by-sa`) only when `allowSa` is explicitly true.
 */
export function validateLicense(license: SketchfabLicense | null | undefined, { allowSa = false }: { allowSa?: boolean } = {}): LicenseCheck {
  if (!license || typeof license !== 'object') {
    return { ok: false, slug: 'unknown', label: 'Unknown', reason: 'Model has no license metadata.' }
  }
  const slug = String(license.slug || '').toLowerCase()
  const label = String(license.label || license.fullName || slug || 'Unknown')
  const url = license.url ? String(license.url).replace(/^http:\/\//i, 'https://') : ''

  if (slug === 'cc0') {
    return {
      ok: true,
      slug,
      tier: 'cc0',
      label: 'CC0 1.0',
      url: url || 'https://creativecommons.org/publicdomain/zero/1.0/',
      attributionRequired: false,
      warning: null,
    }
  }
  if (slug === 'by') {
    return {
      ok: true,
      slug,
      tier: 'cc-by',
      label: 'CC BY 4.0',
      url: url || 'https://creativecommons.org/licenses/by/4.0/',
      attributionRequired: true,
      warning: null,
    }
  }
  if (slug === 'by-sa') {
    if (allowSa) {
      return {
        ok: true,
        slug,
        tier: 'cc-by-sa',
        label: 'CC BY-SA 4.0',
        url: url || 'https://creativecommons.org/licenses/by-sa/4.0/',
        attributionRequired: true,
        warning: 'CC BY-SA requires derivative adaptations of this mesh to carry ShareAlike.',
      }
    }
    return {
      ok: false,
      slug,
      label: 'CC BY-SA 4.0',
      url: url || 'https://creativecommons.org/licenses/by-sa/4.0/',
      reason: `License "${label}" (${slug}) is ShareAlike. Pass --allow-sa only if ShareAlike terms are acceptable for this asset.`,
    }
  }
  if (slug.includes('nc')) {
    return {
      ok: false,
      slug,
      label,
      url,
      reason: `License "${label}" (${slug}) is Non-Commercial (NC) and cannot be shipped.`,
    }
  }
  if (slug.includes('nd')) {
    return {
      ok: false,
      slug,
      label,
      url,
      reason: `License "${label}" (${slug}) forbids derivatives (ND), so normalizing/repacking is not permitted.`,
    }
  }
  return {
    ok: false,
    slug: slug || 'unknown',
    label,
    url,
    reason: `License "${label}" (${slug || 'unknown'}) is not CC0 or CC-BY.`,
  }
}

/** Converts normalized glTF 2.0 weapon meters (+X right, +Y up, -Z fwd) to Voxelwright `handR` 10 cm cells (+X right, -Y fwd, -Z up). */
export function gltfMetersToHandRCells([x, y, z]: Vec3): Vec3 {
  return [
    Math.round(x * 100000) / 10000,
    Math.round(z * 100000) / 10000,
    Math.round(-y * 100000) / 10000,
  ]
}

/** Loads the Sketchfab token from env or `~/.village/sketchfab-token`. Never logs or echoes its value. */
export function loadAuth({ tokenFile = DEFAULT_TOKEN_FILE, authMode = 'auto' }: { tokenFile?: string; authMode?: string } = {}): SketchfabAuth {
  const oauthEnv = process.env.SKETCHFAB_OAUTH_TOKEN?.trim()
  const apiEnv = process.env.SKETCHFAB_API_TOKEN?.trim()
  let fileTok = ''
  if (!apiEnv && existsSync(tokenFile)) {
    fileTok = readFileSync(tokenFile, 'utf8').trim()
  }

  const token = apiEnv || fileTok
  if (authMode === 'bearer') {
    const b = oauthEnv || token
    if (!b) throw new Error(`Missing Sketchfab OAuth token. Set SKETCHFAB_OAUTH_TOKEN or save token to ${tokenFile}.`)
    return { scheme: 'Bearer', token: b, fallbackBearer: null }
  }
  if (authMode === 'token') {
    if (!token) throw new Error(`Missing Sketchfab API token. Set SKETCHFAB_API_TOKEN or save token to ${tokenFile}.`)
    return { scheme: 'Token', token, fallbackBearer: null }
  }
  // auto: prefer API Token (works for both /v3/models and /v3/models/{uid}/download), fall back to OAuth Bearer if present
  if (token) return { scheme: 'Token', token, fallbackBearer: oauthEnv || null }
  if (oauthEnv) return { scheme: 'Bearer', token: oauthEnv, fallbackBearer: null }
  throw new Error(
    `Missing Sketchfab API token. Save your token from https://sketchfab.com/settings/password to ${tokenFile} (chmod 600) or set SKETCHFAB_API_TOKEN.`,
  )
}

/** Sketchfab's answer, unread: the caller says what it takes it for. */
async function apiJson(path: string, auth: SketchfabAuth): Promise<unknown> {
  const url = `${API_BASE}${path}`
  const attempt = async (scheme: string, tok: string) => {
    const res = await fetch(url, {
      headers: {
        Authorization: `${scheme} ${tok}`,
        Accept: 'application/json',
      },
    })
    return res
  }

  let res = await attempt(auth.scheme, auth.token)
  if (res.status === 401 && auth.scheme === 'Token' && auth.fallbackBearer) {
    res = await attempt('Bearer', auth.fallbackBearer)
  }
  if (!res.ok) {
    let detail = ''
    try {
      const body = await res.json() as { detail?: unknown } | null
      detail = body?.detail ? ` (${body.detail})` : ''
    } catch { /* ignore */ }
    if (res.status === 401 || res.status === 403) {
      throw new Error(`Sketchfab API ${res.status} on ${path}${detail}. Check your API token in ~/.village/sketchfab-token or OAuth permissions.`)
    }
    throw new Error(`Sketchfab API ${res.status} on ${path}${detail}`)
  }
  return res.json()
}

/** Safely extracts a zip archive after checking every entry against Zip Slip path traversal. */
function safeUnzip(zipPath: string, destDir: string) {
  const listOut = execFileSync('unzip', ['-Z1', zipPath], { encoding: 'utf8' })
  const entries = listOut.split(/\r?\n/).filter(Boolean)
  for (const entry of entries) {
    if (entry.startsWith('/') || entry.includes('..') || /^[a-zA-Z]:/.test(entry)) {
      throw new Error(`Refusing unsafe zip entry path: ${entry}`)
    }
  }
  execFileSync('unzip', ['-q', '-o', zipPath, '-d', destDir], { stdio: 'inherit' })
}

function findFirstGltf(dir: string) {
  const stack = [dir]
  while (stack.length > 0) {
    const cur = stack.pop()!
    for (const name of readdirSync(cur)) {
      const full = join(cur, name)
      const st = statSync(full)
      if (st.isDirectory()) stack.push(full)
      else if (/\.(gltf|glb)$/i.test(name)) return full
    }
  }
  return null
}

/** Downloads the model (`glb` preferred, else `gltf` zip extracted into `workDir`) and returns `{ inputPath, format, downloadBytes }`. */
async function downloadModel(uid: string, auth: SketchfabAuth, workDir: string, { preferGltf = false }: { preferGltf?: boolean } = {}) {
  const dl = await apiJson(`/models/${uid}/download`, auth) as SketchfabDownloads | null
  const useGltfZip = preferGltf || !dl?.glb?.url
  const chosen = useGltfZip ? dl?.gltf : dl?.glb
  const format = useGltfZip ? 'gltf' : 'glb'
  if (!chosen?.url) {
    const avail = Object.keys(dl || {}).join(', ') || 'none'
    throw new Error(`No downloadable ${format} archive returned for ${uid} (available: ${avail})`)
  }
  const res = await fetch(chosen.url)
  if (!res.ok) throw new Error(`Download failed (${res.status}) for ${uid} (${format})`)
  const buf = Buffer.from(await res.arrayBuffer())

  if (format === 'glb') {
    const rawGlb = join(workDir, `${uid}.raw.glb`)
    writeFileSync(rawGlb, buf)
    return { inputPath: rawGlb, format: 'glb', downloadBytes: buf.length }
  }

  const zipPath = join(workDir, `${uid}.gltf.zip`)
  const extractDir = join(workDir, 'gltf-extract')
  mkdirSync(extractDir, { recursive: true })
  writeFileSync(zipPath, buf)
  safeUnzip(zipPath, extractDir)
  const gltfFile = findFirstGltf(extractDir)
  if (!gltfFile) throw new Error(`Downloaded gltf zip for ${uid} contained no .gltf/.glb file`)
  return { inputPath: gltfFile, format: 'gltf-zip', downloadBytes: buf.length }
}

/** Invokes local headless Blender to normalize orientation/scale/grip/muzzle and pack a clean `.glb`. */
function runBlenderNormalize(inputPath: string, outPath: string, weaponId: string, meta: SketchfabModel, opts: CliOptions & { licenseCheck: LicenseCheck }): NormalizeReport {
  const rosterEntry = WEAPON_ROSTER.find((w) => w.id === weaponId)
  const targetLength = opts.length ?? rosterEntry?.targetLengthM
  const args = [
    '--background',
    '--python', NORMALIZE_SCRIPT,
    '--',
    '--in', inputPath,
    '--out', outPath,
    '--weapon', weaponId,
    '--max-tex', String(opts.maxTex),
    '--max-tris', String(opts.maxTris),
    '--meta-title', meta.name || weaponId,
    '--meta-author', `${meta.user?.displayName || meta.user?.username || 'Unknown'} (${meta.user?.profileUrl || ''})`,
    '--meta-license', `${opts.licenseCheck.label} (${opts.licenseCheck.url})`,
    '--meta-source', meta.viewerUrl || `https://sketchfab.com/3d-models/${meta.uid}`,
  ]
  if (targetLength != null) args.push('--length', String(targetLength))
  if (opts.forward) args.push('--forward', opts.forward)
  if (opts.up) args.push('--up', opts.up)
  if (opts.flipForward) args.push('--flip-forward')
  if (opts.flipUp) args.push('--flip-up')
  if (opts.grip) args.push('--grip', opts.grip)
  if (opts.muzzle) args.push('--muzzle', opts.muzzle)
  if (opts.static) args.push('--static')
  if (opts.keepFloating) args.push('--keep-floating')
  if (opts.excludeMesh) args.push('--exclude-mesh', opts.excludeMesh)
  if (opts.excludeMaterial) args.push('--exclude-material', opts.excludeMaterial)
  for (const tm of opts.transformMesh || []) args.push('--transform-mesh', tm)
  if (opts.preview) args.push('--preview', opts.preview)

  const stdout = execFileSync('blender', args, { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 })
  const line = stdout.split(/\r?\n/).find((l) => l.startsWith('NORMALIZE_JSON:'))
  if (!line) {
    throw new Error(`Blender normalization did not emit NORMALIZE_JSON.\nLast output:\n${stdout.slice(-1500)}`)
  }
  return JSON.parse(line.slice('NORMALIZE_JSON:'.length))
}

export function readWeaponsManifest(weaponsDir = DEFAULT_WEAPONS_DIR): WeaponsManifest {
  const path = join(weaponsDir, 'manifest.json')
  if (!existsSync(path)) {
    return {
      convention: 'gltf-yup-negz-fwd-meters-grip-origin',
      handRConversion: 'handR_cells = [gltf.x * 10, gltf.z * 10, -gltf.y * 10]',
      weapons: {},
    }
  }
  return JSON.parse(readFileSync(path, 'utf8')) // `writeWeaponsManifest` writes it
}

export function writeWeaponsManifest(manifest: Pick<WeaponsManifest, 'weapons'>, weaponsDir = DEFAULT_WEAPONS_DIR) {
  mkdirSync(weaponsDir, { recursive: true })
  const ordered: WeaponRecords = {}
  for (const w of WEAPON_ROSTER) {
    if (manifest.weapons[w.id]) ordered[w.id] = manifest.weapons[w.id]
  }
  for (const [k, v] of Object.entries(manifest.weapons)) {
    if (!ordered[k]) ordered[k] = v
  }
  const out: WeaponsManifest = {
    convention: 'gltf-yup-negz-fwd-meters-grip-origin',
    handRConversion: 'handR_cells = [gltf.x * 10, gltf.z * 10, -gltf.y * 10]',
    weapons: ordered,
  }
  const path = join(weaponsDir, 'manifest.json')
  writeFileSync(path, JSON.stringify(out, null, 2) + '\n', 'utf8')
  return path
}

const MARK_START = '<!-- sketchfab-weapons:start -->'
const MARK_END = '<!-- sketchfab-weapons:end -->'

/** Builds the idempotent Markdown credits block for `CREDITS.md`. */
export function renderCreditsBlock(weaponsMap: WeaponRecords) {
  const entries = WEAPON_ROSTER.map((w) => weaponsMap[w.id]).filter(Boolean)
  const lines = [
    MARK_START,
    '## 3D weapon models (Sketchfab)',
    '',
    'Third-party 3D weapon meshes imported via `engine/sf/sketchfab-fetch.ts` into `engine/sf/weapons/`. Each mesh is normalized to canonical glTF 2.0 weapon space (meters, `+Y` up, `-Z` forward, grip origin), pruned of floating detached animation props when present, stripped of baked locomotion bob clips, and capped to 1024 px textures.',
    '',
    '| Weapon | Asset | Author | Licence | File |',
    '| --- | --- | --- | --- | --- |',
  ]
  for (const e of entries) {
    const title = String(e.title || e.weapon).replace(/\|/g, '\\|')
    const authorName = String(e.author || 'Unknown').replace(/\|/g, '\\|')
    const authorCell = e.authorUrl ? `[${authorName}](${e.authorUrl})` : authorName
    const assetCell = e.sourceUrl ? `[${title}](${e.sourceUrl})` : title
    const licCell = e.licenseUrl ? `[${e.license}](${e.licenseUrl})` : e.license
    lines.push(`| \`${e.weapon}\` | ${assetCell} | ${authorCell} | ${licCell} | \`engine/sf/weapons/${e.file}\` |`)
  }
  lines.push(MARK_END)
  return lines.join('\n')
}

/** Builds the idempotent managed notice block for `DATA-LICENSES.md`. */
export function renderDataLicensesBlock(weaponsMap: WeaponRecords) {
  const entries = WEAPON_ROSTER.map((w) => weaponsMap[w.id]).filter(Boolean)
  const list = entries.map((e) => `\`${e.weapon}\` (${e.license} — ${e.author})`).join(', ')
  return [
    MARK_START,
    `Third-party 3D weapon models in \`engine/sf/weapons/\` (${entries.length} asset${entries.length === 1 ? '' : 's'}: ${list}) are imported under CC0 or CC BY terms via \`engine/sf/sketchfab-fetch.ts\`. Full per-model links, authors, and modification notes live in [CREDITS.md](CREDITS.md#3d-weapon-models-sketchfab) and \`engine/sf/weapons/manifest.json\`.`,
    MARK_END,
  ].join('\n')
}

/** Updates a marked block inside a markdown file idempotently, appending if not yet present. */
export function upsertMarkedBlock(markdown: string, block: string) {
  const startIdx = markdown.indexOf(MARK_START)
  const endIdx = markdown.indexOf(MARK_END)
  if (startIdx >= 0 && endIdx > startIdx) {
    return markdown.slice(0, startIdx) + block + markdown.slice(endIdx + MARK_END.length)
  }
  const trimmed = markdown.replace(/\s+$/, '')
  return `${trimmed}\n\n${block}\n`
}

export function updateAttributionFiles(weaponsMap: WeaponRecords, { creditsPath = CREDITS_PATH, dataLicensesPath = DATA_LICENSES_PATH } = {}) {
  const updated: string[] = []
  if (existsSync(creditsPath)) {
    const cur = readFileSync(creditsPath, 'utf8')
    const next = upsertMarkedBlock(cur, renderCreditsBlock(weaponsMap))
    if (next !== cur) {
      writeFileSync(creditsPath, next, 'utf8')
      updated.push(creditsPath)
    }
  }
  if (existsSync(dataLicensesPath)) {
    const cur = readFileSync(dataLicensesPath, 'utf8')
    const next = upsertMarkedBlock(cur, renderDataLicensesBlock(weaponsMap))
    if (next !== cur) {
      writeFileSync(dataLicensesPath, next, 'utf8')
      updated.push(dataLicensesPath)
    }
  }
  return updated
}

function parseCliArgs(argv: string[]) {
  const opts = {
    positional: [] as string[],
    weapon: null as string | null,
    outDir: DEFAULT_WEAPONS_DIR,
    tokenFile: DEFAULT_TOKEN_FILE,
    authMode: 'auto',
    length: null as number | null,
    forward: null as string | null,
    up: null as string | null,
    flipForward: false,
    flipUp: false,
    grip: null as string | null,
    muzzle: null as string | null,
    maxTex: 1024,
    maxTris: 16000,
    static: false,
    keepFloating: false,
    preferGltf: false,
    allowSa: false,
    noCredits: false,
    dryRun: false,
    preview: null as string | null,
    excludeMesh: null as string | null,
    excludeMaterial: null as string | null,
    transformMesh: [] as string[],
    info: null as string | null,
    search: null as string | null,
    limit: 8,
    maxFaces: 25000,
    list: false,
    help: false,
  }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`Missing value for ${a}`)
      return argv[++i]
    }
    if (a === '-h' || a === '--help') opts.help = true
    else if (a === '--list') opts.list = true
    else if (a === '--info') opts.info = next()
    else if (a === '--search') opts.search = next()
    else if (a === '--limit') opts.limit = Number(next())
    else if (a === '--max-faces') opts.maxFaces = Number(next())
    else if (a === '-w' || a === '--weapon') opts.weapon = next()
    else if (a === '--out') opts.outDir = resolve(next())
    else if (a === '--local') opts.outDir = LOCAL_WEAPONS_DIR
    else if (a === '--token-file') opts.tokenFile = resolve(next())
    else if (a === '--auth') opts.authMode = next()
    else if (a === '--length') opts.length = Number(next())
    else if (a === '--forward') opts.forward = next()
    else if (a === '--up') opts.up = next()
    else if (a === '--flip-forward') opts.flipForward = true
    else if (a === '--flip-up') opts.flipUp = true
    else if (a === '--grip') opts.grip = next()
    else if (a === '--muzzle') opts.muzzle = next()
    else if (a === '--max-tex') opts.maxTex = Number(next())
    else if (a === '--max-tris') opts.maxTris = Number(next())
    else if (a === '--static') opts.static = true
    else if (a === '--keep-floating') opts.keepFloating = true
    else if (a === '--prefer-gltf') opts.preferGltf = true
    else if (a === '--allow-sa') opts.allowSa = true
    else if (a === '--no-credits') opts.noCredits = true
    else if (a === '--dry-run') opts.dryRun = true
    else if (a === '--preview') opts.preview = next()
    else if (a === '--exclude-mesh') opts.excludeMesh = next()
    else if (a === '--exclude-material') opts.excludeMaterial = next()
    else if (a === '--transform-mesh') opts.transformMesh.push(next())
    else if (a.startsWith('-')) throw new Error(`Unknown option: ${a}`)
    else opts.positional.push(a)
  }
  return opts
}

function printHelp() {
  console.log(`Sketchfab Download API v3 weapon importer

Usage:
  node engine/sf/sketchfab-fetch.ts <url-or-uid> --weapon <id> [options]
  node engine/sf/sketchfab-fetch.ts --info <url-or-uid>
  node engine/sf/sketchfab-fetch.ts --search "<query>" [--limit 8] [--max-faces 25000]
  node engine/sf/sketchfab-fetch.ts --list

Weapon IDs (${WEAPON_ROSTER.length}):
  ${WEAPON_ROSTER.map((w) => `${w.id} (${w.label}, ${w.targetLengthM}m)`).join('\n  ')}

Options:
  --weapon <id>             Target weapon slot (required for import; 'rifle' aliases 'ak47')
  --out <dir>               Output directory (default: engine/sf/weapons)
  --local                   Output to ~/.village/weapons instead of the repo
  --length <meters>         Override target normalized length in meters
  --forward <+x|-x|+y|...>  Override barrel/emitter forward axis in raw Blender Z-up space
  --up <+x|-x|+y|...>       Override sights/top up axis in raw Blender Z-up space
  --flip-forward            Flip auto-detected forward axis 180 degrees
  --flip-up                 Flip auto-detected up axis 180 degrees
  --grip <x,y,z>            Grip offset tweak in normalized glTF meters
  --muzzle <x,y,z>          Explicit muzzle coordinates in final glTF meters
  --max-tex <px>            Max embedded texture dimension (default: 1024)
  --max-tris <n>            Max triangle budget before decimation (default: 16000)
  --static                  Bake static rest-pose mesh without armature/animations
  --keep-floating           Keep detached floating islands (spare mags/cartridges)
  --exclude-mesh <regex>    Exclude mesh objects matching regex (e.g. baked saber blade)
  --exclude-material <re>   Exclude faces using materials matching regex
  --prefer-gltf             Download .gltf zip and pack to .glb via Blender
  --allow-sa                Allow CC BY-SA models (default: CC0 and CC-BY only)
  --preview <path.png>      Render a 2x2 verification sheet (Grip=green, Muzzle=red)
  --no-credits              Skip updating CREDITS.md and DATA-LICENSES.md
  --dry-run                 Validate metadata and license without downloading
  --auth <auto|token|bearer> Auth header mode (default: auto)
  --token-file <path>       Token file (default: ~/.village/sketchfab-token)`)
}

async function cmdList(outDir: string) {
  const manifest = readWeaponsManifest(outDir)
  console.log(`Weapon roster (${outDir}):\n`)
  let count = 0
  for (const w of WEAPON_ROSTER) {
    const entry = manifest.weapons[w.id]
    if (entry) {
      count++
      const kb = entry.outputBytes ? `${(entry.outputBytes / 1024).toFixed(0)} KB` : '?'
      console.log(`  [x] ${w.id.padEnd(10)} ${w.label.padEnd(22)} ${entry.license.padEnd(10)} ${String(entry.triangles).padStart(5)} tris  ${kb.padStart(7)}  "${entry.title}" by ${entry.author}`)
    } else {
      console.log(`  [ ] ${w.id.padEnd(10)} ${w.label.padEnd(22)} (not yet imported; target ${w.targetLengthM} m)`)
    }
  }
  console.log(`\nPopulated: ${count}/${WEAPON_ROSTER.length}`)
}

async function cmdInfo(target: string, auth: SketchfabAuth, opts: CliOptions) {
  const uid = parseSketchfabUid(target)
  if (!uid) throw new Error(`Could not parse Sketchfab model UID from: ${target}`)
  const meta = await apiJson(`/models/${uid}`, auth) as SketchfabModel
  const lic = validateLicense(meta.license, { allowSa: opts.allowSa })
  let formats: Record<string, unknown> | null = null
  if (meta.isDownloadable) {
    try {
      const dl = await apiJson(`/models/${uid}/download`, auth) as SketchfabDownloads
      formats = Object.fromEntries(Object.entries(dl).map(([k, v]) => [k, v?.size ?? null]))
    } catch (err) {
      formats = { error: (err as Error).message }
    }
  }
  console.log(JSON.stringify({
    uid: meta.uid,
    name: meta.name,
    url: meta.viewerUrl,
    author: meta.user?.displayName || meta.user?.username,
    authorUrl: meta.user?.profileUrl,
    isDownloadable: meta.isDownloadable,
    license: lic,
    vertexCount: meta.vertexCount,
    faceCount: meta.faceCount,
    animationCount: meta.animationCount,
    downloadFormatsBytes: formats,
  }, null, 2))
}

async function cmdSearch(query: string, auth: SketchfabAuth, opts: CliOptions) {
  const params = new URLSearchParams({
    type: 'models',
    downloadable: 'true',
    q: query,
    count: String(Math.min(24, Math.max(opts.limit * 2, 12))),
    sort_by: '-likeCount',
  })
  const res = await apiJson(`/search?${params.toString()}`, auth) as { results?: SketchfabModel[] }
  const candidates = []
  for (const item of res.results || []) {
    if (candidates.length >= opts.limit) break
    if (opts.maxFaces > 0 && item.faceCount > opts.maxFaces) continue
    try {
      const full = await apiJson(`/models/${item.uid}`, auth) as SketchfabModel
      const lic = validateLicense(full.license, { allowSa: opts.allowSa })
      if (!lic.ok) continue
      candidates.push({
        uid: full.uid,
        name: full.name,
        license: lic.label,
        author: full.user?.displayName || full.user?.username,
        faces: full.faceCount,
        anims: full.animationCount,
        url: full.viewerUrl,
      })
    } catch { /* skip transient */ }
  }
  if (candidates.length === 0) {
    console.log(`No CC0/CC-BY downloadable models found for "${query}" (maxFaces=${opts.maxFaces}).`)
    return
  }
  console.log(`CC0 / CC-BY candidates for "${query}":\n`)
  for (const c of candidates) {
    console.log(`  - ${c.name} (${c.license}, ${c.faces} faces, ${c.anims} anims) by ${c.author}`)
    console.log(`    ${c.url}`)
  }
}

async function cmdFetch(target: string, auth: SketchfabAuth, opts: CliOptions) {
  const weaponId = normalizeWeaponId(opts.weapon)
  if (!weaponId) {
    throw new Error(`Invalid or missing --weapon "${opts.weapon || ''}". Expected one of: ${WEAPON_ROSTER.map((w) => w.id).join(', ')}`)
  }
  const uid = parseSketchfabUid(target)
  if (!uid) throw new Error(`Could not parse Sketchfab model UID from: ${target}`)

  console.log(`Fetching metadata for ${uid} -> weapon "${weaponId}"...`)
  const meta = await apiJson(`/models/${uid}`, auth) as SketchfabModel
  if (!meta.isDownloadable) {
    throw new Error(`Model "${meta.name}" (${uid}) is not downloadable on Sketchfab.`)
  }

  const licenseCheck = validateLicense(meta.license, { allowSa: opts.allowSa })
  if (!licenseCheck.ok) {
    throw new Error(`License rejected for "${meta.name}" (${uid}): ${licenseCheck.reason}`)
  }
  if (licenseCheck.warning) {
    console.warn(`WARN: ${licenseCheck.warning}`)
  }

  const authorName = meta.user?.displayName || meta.user?.username || 'Unknown'
  const authorUrl = meta.user?.profileUrl || ''
  const sourceUrl = meta.viewerUrl || `https://sketchfab.com/3d-models/${uid}`

  console.log(`  Title:   ${meta.name}`)
  console.log(`  Author:  ${authorName} (${authorUrl})`)
  console.log(`  License: ${licenseCheck.label} (${licenseCheck.url})`)
  console.log(`  Source:  ${meta.faceCount} faces, ${meta.vertexCount} verts, ${meta.animationCount} animations`)

  if (opts.dryRun) {
    console.log('Dry run complete (license valid; skipped download and normalization).')
    return
  }

  const workDir = mkdtempSync(join(tmpdir(), `vw-sketchfab-${weaponId}-`))
  try {
    console.log(`Downloading ${opts.preferGltf ? '.gltf zip' : '.glb (fallback .gltf zip)'}...`)
    const dl = await downloadModel(uid, auth, workDir, { preferGltf: opts.preferGltf })
    console.log(`  Downloaded ${dl.format} (${(dl.downloadBytes / 1024).toFixed(1)} KB)`)

    mkdirSync(opts.outDir, { recursive: true })
    const outFile = `${weaponId}.glb`
    const outPath = join(opts.outDir, outFile)
    const stagedGlb = join(workDir, `${weaponId}.normalized.glb`)

    console.log('Normalizing orientation, scale, grip & muzzle via Blender...')
    const report = runBlenderNormalize(dl.inputPath, stagedGlb, weaponId, meta, {
      ...opts,
      licenseCheck,
    })
    copyFileSync(stagedGlb, outPath)

    const manifest = readWeaponsManifest(opts.outDir)
    manifest.weapons[weaponId] = {
      weapon: weaponId,
      file: outFile,
      uid,
      title: meta.name || weaponId,
      author: authorName,
      authorUsername: meta.user?.username || null,
      authorUrl,
      sourceUrl,
      license: licenseCheck.label,
      licenseSlug: licenseCheck.slug,
      licenseUrl: licenseCheck.url,
      downloadFormat: dl.format,
      bakedStatic: report.bakedStatic,
      vertices: report.vertices,
      triangles: report.triangles,
      outputBytes: report.outputBytes,
      lengthMeters: report.lengthMeters,
      scaleFactor: report.scaleFactor,
      boundsMeters: report.boundsMeters,
      boundsCells: report.boundsCells,
      gripMeters: report.gripMeters,
      muzzleMeters: report.muzzleMeters,
      muzzleCells: report.muzzleCells,
      prunedIslands: report.prunedIslands,
      provenanceWarnings: report.provenanceWarnings || [],
      keptAnimations: report.keptAnimations,
      droppedAnimations: report.droppedAnimations,
      resizedTextures: report.resizedTextures,
      fetchedAt: new Date().toISOString(),
    }
    const manifestPath = writeWeaponsManifest(manifest, opts.outDir)

    let creditFiles: string[] = []
    if (!opts.noCredits && opts.outDir === DEFAULT_WEAPONS_DIR) {
      creditFiles = updateAttributionFiles(manifest.weapons)
    }

    console.log(`\nSaved normalized GLB: ${outPath} (${(report.outputBytes / 1024).toFixed(1)} KB)`)
    console.log(`  Geometry: ${report.triangles} tris, ${report.vertices} verts (${report.bakedStatic ? 'static' : 'rigged'})`)
    console.log(`  Length:   ${report.lengthMeters.toFixed(3)} m (${(report.lengthMeters * 10).toFixed(2)} cells)`)
    console.log(`  Muzzle:   glTF [${report.muzzleMeters.join(', ')}] m  |  handR [${report.muzzleCells.join(', ')}] cells`)
    if (report.prunedIslands.length > 0) {
      console.log(`  Pruned:   ${report.prunedIslands.length} detached floating island(s): ${report.prunedIslands.map((p) => `${p.bone || p.object} (${p.vertices}v)`).join(', ')}`)
    }
    if (report.provenanceWarnings?.length > 0) {
      console.warn(`  PROVENANCE WARN: ${report.provenanceWarnings.join('; ')} — verify original creator rights before shipping!`)
    }
    if (report.keptAnimations.length > 0 || report.droppedAnimations.length > 0) {
      console.log(`  Clips:    kept [${report.keptAnimations.join(', ') || 'none'}], dropped ${report.droppedAnimations.length} locomotion/unused`)
    }
    console.log(`  Manifest: ${manifestPath}`)
    if (creditFiles.length > 0) {
      console.log(`  Credits:  updated ${creditFiles.map((f) => f.replace(REPO_ROOT + '/', '')).join(', ')}`)
    }
    if (opts.preview) {
      console.log(`  Preview:  ${opts.preview}`)
    }
  } finally {
    rmSync(workDir, { recursive: true, force: true })
  }
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2))
  if (opts.help || (opts.positional.length === 0 && !opts.list && !opts.info && !opts.search)) {
    printHelp()
    return
  }
  if (opts.list) {
    await cmdList(opts.outDir)
    return
  }
  const auth = loadAuth({ tokenFile: opts.tokenFile, authMode: opts.authMode })
  if (opts.info) {
    await cmdInfo(opts.info, auth, opts)
    return
  }
  if (opts.search) {
    await cmdSearch(opts.search, auth, opts)
    return
  }
  await cmdFetch(opts.positional[0], auth, opts)
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(`Error: ${err.message}`)
    process.exit(1)
  })
}
