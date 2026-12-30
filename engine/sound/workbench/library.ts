// Core Audio Library & Workbench Service for Voxelwright.
// Single source of truth used by:
//   1. The Audio Workbench dev web app (`engine/sound/workbench/server.mjs`)
//   2. The `voxelwright-audio` MCP server (`engine/sound/workbench/mcp.mjs`)
//   3. Direct Node scripts and automated tests (`engine/test/audio-workbench.mjs`)
//
// Manages:
//   - All SFX (101 cues), Ambient/Vehicle Beds (16 loops), Place Music (7 moods), and FM Radio Stations + Playlists
//   - Persistent generation configs & prompts (`engine/sound/catalog.json` layered on top of `ai-catalog.ts`)
//   - Staged preview drafts (`~/.village/engine/sound/workbench-staging/`) for auditioning before saving
//   - AI regeneration via fal.ai ElevenLabs SFX v3 and Google AI Gemini Lyria 3
//   - Local audio file upload and HTTP(S) URL audio import (with optional yt-dlp fallback when installed)
//   - Radio station CRUD and station track playlist add/remove/reorder, synced into `engine/page/sound/ai/manifest.json`

import { execFileSync, spawnSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import type { LookupAddress, LookupOptions } from 'node:dns'
import { lookup as dnsLookup } from 'node:dns/promises'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { isIP, type LookupFunction } from 'node:net'
import { homedir } from 'node:os'
import { basename, dirname, extname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  BED_ITEMS,
  FAL_SFX_COST_PER_SEC,
  FAL_SFX_ITEMS,
  MODEL_COST_USD,
  MODELS,
  MUSIC_ITEMS,
  RADIO_ITEMS,
} from '../ai-catalog.ts'
import {
  generateFalSfx,
  generateLyriaClip,
  loadManifest,
  probeDuration,
  processFalSfx,
  processLoopTrack,
  resolveApiKey,
  resolveFalKey,
} from '../generate-ai-audio.ts'
import {
  pruneAudioVariations,
  replaceAudioManifest,
  withAudioBankWrite,
  type AudioManifest,
  type BankRadioStation,
  type BankRadioTrack,
  type BankTrack,
} from '../bank-write.ts'

const here = dirname(fileURLToPath(import.meta.url))
const soundDir = dirname(here)
const engineRoot = dirname(soundDir)

export const DEFAULT_OUT_DIR = join(engineRoot, 'page', 'sound', 'ai')
export const DEFAULT_CATALOG_PATH = join(soundDir, 'catalog.json')
export const DEFAULT_STAGING_DIR = join(homedir(), '.village', 'engine', 'sound', 'workbench-staging')
export const DEFAULT_RUNTIME_PATH = join(homedir(), '.village', 'engine', 'sound', 'workbench-runtime.json')

export const AUDIO_EXTS = new Set(['.mp3', '.wav', '.m4a', '.ogg', '.flac', '.aac', '.webm', '.opus'])
export const MAX_UPLOAD_BYTES = 64 * 1024 * 1024 // 64 MiB

export type SoundKind = 'sfx' | 'bed' | 'music' | 'radio'

/** How a sound is made and finished. catalog.json keeps one for each item that somebody changed, and a draft has the one it was made with. */
export interface SoundConfig {
  title?: string
  artist?: string
  prompt?: string
  /** `fal` or `gemini`; `upload` or `url` for a sound that came as a file. */
  provider?: string
  model?: string
  durationSec?: number
  promptInfluence?: number | null
  variations?: number
  loop?: boolean
  lufs?: number
  bitrate?: string
  crossfadeSec?: number
  bpm?: number | null
  normalize?: boolean
  sourceUrl?: string
  originalFilename?: string
  updatedAt?: string
}

/** What somebody asks to change. It comes from a request, and `updateConfig` turns each value into what it has to be. */
export type SoundPatch = { [K in keyof SoundConfig]?: unknown }

/** An item as the catalogue has it before anybody changed it. */
export interface CatalogSound extends SoundConfig {
  id: string
  cue: string
  kind: SoundKind
  title: string
  category: string
  provider: string
  model: string
  prompt: string
  durationSec: number
  variations: number
  loop: boolean
  lufs: number
  bitrate: string
  crossfadeSec: number
  builtin: boolean
  /** A radio track only. */
  stationId?: string
  trackId?: string
}

/** A take that waits to be heard, and then saved or thrown away. */
export interface SoundDraft {
  draftId: string
  targetId: string
  action: 'regenerate' | 'upload' | 'url' | 'add-track'
  createdAt: string
  /** The one variation it replaces; null for all of them. */
  variationIndex: number | null
  /** The file that variation had when the draft was made. */
  previousVariation?: string | null
  stationId: string | null
  trackId: string | null
  trackTitle: string | null
  trackArtist: string | null
  config: SoundConfig
  /** Under the staging folder. */
  files: string[]
  duration: number
  estimatedCostUsd: number
}

/** A sound as it is listed: its catalogue entry, what the game has for it now, and its drafts. */
export interface SoundItem {
  id: string
  cue: string
  kind: SoundKind
  title: string
  category: string
  provider: string
  model: string
  prompt: string
  defaultPrompt: string
  durationSec: number
  promptInfluence: number | null
  variations: number
  loop: boolean
  lufs: number
  bitrate: string
  crossfadeSec: number
  bpm: number | null
  sourceUrl: string | null
  originalFilename: string | null
  updatedAt: string | null
  /** The model, the pack or the way the present files came. */
  source: string
  /** Seconds; 0 when there is no file. */
  duration: number
  sha256: string | null
  /** The files that exist, under the bank's folder. */
  files: string[]
  exists: boolean
  estimatedCostUsd: number
  draftCount: number
  drafts: SoundDraft[]
  /** The rest is for a radio track only. */
  artist?: string
  trackId?: string
  stationId?: string
  stationName?: string
  stationFreq?: string
  stationAccent?: string
}

/** What a file sounds like, for the waveform. */
export interface AudioAnalysis {
  duration: number
  sizeBytes: number
  peakDb: number
  rmsDb: number
  /** 0 to 1, one for each bar. */
  peaks: number[]
}

/** One file of a sound. It has the analysis when it was asked for and ffmpeg is there. */
export interface AudioFileDetail extends Partial<AudioAnalysis> {
  index: number
  file: string
  url: string
  /** Left out of what a public listener gets. */
  absPath?: string
}

export interface DraftDetail extends SoundDraft {
  fileDetails: AudioFileDetail[]
}

/** One sound with every file it and its drafts have. */
export interface SoundDetail extends SoundItem {
  fileDetails: AudioFileDetail[]
  drafts: DraftDetail[]
}

/** A sound as a public listener gets it: no drafts and no paths on the server. */
export interface PublicSound extends SoundItem {
  hasDraft: boolean
  fileDetails?: AudioFileDetail[]
}

/** A track as catalog.json or the manifest has it. One written by hand may say how it was made. */
interface StoredTrack extends BankRadioTrack, Pick<SoundConfig, 'provider' | 'model' | 'prompt' | 'lufs' | 'bitrate' | 'crossfadeSec'> {}

interface StoredStation extends Partial<Omit<BankRadioStation, 'id' | 'tracks'>> {
  id: string
  tracks?: StoredTrack[]
}

/** `engine/sound/catalog.json` */
interface CatalogStore {
  version: 1
  updatedAt: string
  /** By item id. */
  items: Record<string, SoundConfig>
  /** Null until somebody changes a station: until then the manifest's stations count. */
  stations: StoredStation[] | null
}

/** A song on a station, with what is known about its file. */
export interface RadioTrack extends StoredTrack {
  /** `radio/<station>/<track>` */
  itemId: string
  stationId: string
  title: string
  artist: string
  exists: boolean
  bpm: number
  source: string
  sha256: string | null
  config: CatalogSound
}

export interface RadioStation {
  id: string
  name: string
  freq: string
  accent: string
  subtitle: string
  bpm: number
  builtin: boolean
  tracks: RadioTrack[]
}

/** What the library needs to know of a track and a station to write them down. */
interface TrackToWrite extends Omit<BankRadioTrack, 'bpm'> {
  bpm?: number | null
}

interface StationToWrite extends Omit<RadioStation, 'tracks'> {
  tracks: TrackToWrite[]
}

/** A station's song as it is listed: where to hear it, and its drafts. */
export interface ListedTrack extends RadioTrack {
  /** Null when there is no file. */
  url: string | null
  drafts: SoundDraft[]
}

export interface ListedStation extends Omit<RadioStation, 'tracks'> {
  tracks: ListedTrack[]
  totalDuration: number
  /** Drafts of songs that the station does not have yet. */
  pendingNewTracks: SoundDraft[]
}

/** What somebody asks a station to be. It comes from a request, and the library turns each value into what it has to be. */
export type StationPatch = { [K in 'name' | 'freq' | 'accent' | 'subtitle' | 'bpm']?: unknown }

/** Who is asking, as the workshop's server found it. */
export interface AudioAuth {
  mode: 'local' | 'access'
  authenticated: boolean
  canEdit: boolean
  email: string | null
  loginUrl: string | null
  logoutUrl: string | null
}

export interface LibraryStatus {
  counts: { total: number; sfx: number; beds: number; music: number; radioTracks: number; radioStations: number; drafts: number }
  providers: { falKeyPresent: boolean; geminiKeyPresent: boolean }
  tools: { ffmpeg: boolean; ffprobe: boolean; ytDlp: boolean }
  /** Left out of what a public listener or a hosted page gets. */
  paths?: { outDir: string; catalogPath: string; stagingDir: string }
  serverUrl?: string
  /** The server adds this. */
  auth?: AudioAuth
}

/** The whole library as a page without a server reads it. */
export interface PublicSnapshot {
  version: 1
  generatedAt: string
  status: LibraryStatus
  items: PublicSound[]
  stations: ListedStation[]
  drafts: SoundDraft[]
  /** By item id. */
  details: Record<string, PublicSound>
}

/** Tells a listener what changed. */
export interface LibraryEvent {
  type: 'config-updated' | 'draft-created' | 'draft-saved' | 'draft-discarded' | 'radio-updated'
  at: string
  /** The item's. */
  id?: string
  draftId?: string
  stationId?: string
  trackId?: string
  action?: string
}

/** How to finish a raw file. What is left out is as the item has it. */
export interface FinishOptions {
  loop?: boolean
  lufs?: number
  bitrate?: string
  crossfadeSec?: number
  normalize?: boolean
  durationSec?: number
  trimSec?: number
}

/** What a caller may say about a new take. A request's body comes here as it was sent, so the code still turns each number into one. */
export interface TakeOptions extends FinishOptions {
  prompt?: string
  provider?: string
  model?: string
  promptInfluence?: number
  variations?: number
  bpm?: number
  variationIndex?: number | null
  falKey?: string
  apiKey?: string
  /** Save the draft at once. */
  save?: boolean
}

export interface AddTrackOptions extends TakeOptions {
  sourceType?: 'generate' | 'upload' | 'url' | 'existing'
  title?: string
  artist?: string
  trackId?: string
  url?: string
  /** The item to copy, for `existing`. */
  sourceId?: string
  filename?: string
  bytes?: unknown
  filePath?: string
}

/** What making a take answers. The draft is gone again when it was saved. */
export interface TakeResult {
  saved: boolean
  draft: SoundDraft & { fileDetails?: AudioFileDetail[] }
  item: SoundDetail | null
}

export interface AddTrackResult {
  saved: boolean
  station: ListedStation | undefined
  trackId: string
  /** When it was saved. */
  item?: SoundDetail | null
  /** When it was not. */
  draft?: SoundDraft
}

export interface AudioLibraryOptions {
  outDir?: string
  catalogPath?: string
  stagingDir?: string
  fetchImpl?: typeof fetch
  keyFile?: string | null
  falKeyFile?: string | null
  onChange?: ((event: LibraryEvent) => void) | null
  /** Refuse addresses on this network, and files on this machine: for a server that others can reach. */
  blockPrivateUrls?: boolean
}

/** What `fetchWithPinnedDns` answers: as much of a `Response` as the download reads, with the bytes already here. */
interface PinnedResponse extends Pick<Response, 'status' | 'statusText' | 'ok' | 'headers'>, Partial<Pick<Response, 'body' | 'arrayBuffer'>> {
  buffer: Buffer
}

type LookupDone = Parameters<LookupFunction>[2]

export const BUILTIN_STATIONS: Omit<RadioStation, 'tracks'>[] = [
  {
    id: 'baydrive',
    name: 'Bay Drive FM',
    freq: '104.7',
    accent: '#ff4fa0',
    subtitle: 'SF Night Synth · Outrun',
    bpm: 116,
    builtin: true,
  },
  {
    id: 'twinpeaks',
    name: 'Twin Peaks Chill',
    freq: '91.3',
    accent: '#ffae34',
    subtitle: 'Sunset Coast Lo-Fi · Warm Rhodes',
    bpm: 86,
    builtin: true,
  },
  {
    id: 'fillmore',
    name: 'Fillmore Funk',
    freq: '98.5',
    accent: '#35d0ba',
    subtitle: 'Classic SF Funk & Soul',
    bpm: 108,
    builtin: true,
  },
]

const MUSIC_LABELS: Record<string, string> = {
  town: 'Town Streets',
  coast: 'Pacific Coast',
  sea: 'Under the Sea',
  snow: 'Winter Snow',
  night: 'SF Night Noir',
  danger: 'Danger & Action',
  making: 'Workshop Making',
}

const SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/

const sha256 = (buf: NonSharedBuffer) => createHash('sha256').update(buf).digest('hex')

export function slugify(raw: unknown, fallback = 'item') {
  const s = String(raw ?? '')
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 44)
  return s || fallback
}

export function assertSlug(value: string, label = 'id') {
  if (typeof value !== 'string' || !SLUG_RE.test(value)) {
    throw new Error(`Invalid ${label} "${value}": use 1–48 lowercase letters, digits, hyphens, or underscores`)
  }
  return value
}

export function categorizeCue(kind: string, cue: string) {
  if (kind === 'music') return 'Place Music'
  if (kind === 'radio') return 'Radio'
  if (kind === 'bed') {
    if (['engine', 'engine_high', 'turbo', 'tire', 'road'].includes(cue)) return 'Combustion Cars'
    if (cue.startsWith('ev_') || cue.startsWith('waymo_')) return 'EV & Waymo'
    if (cue.startsWith('scooter_')) return 'E-Scooter'
    if (cue.startsWith('police_')) return 'Police & Emergency'
    return 'Ambient'
  }
  if (cue.startsWith('police_')) return 'Police & Emergency'
  if (cue.startsWith('hit_')) return 'Material Hits'
  if (cue.startsWith('break_')) return 'Material Breaks'
  if (cue.startsWith('world_car_') || cue === 'world_body_bump') return 'Cars'
  if (cue.startsWith('world_ev_')) return 'Electric Vehicles'
  if (cue.startsWith('world_waymo_')) return 'Waymo / Robotaxi'
  if (cue.startsWith('world_scooter_')) return 'E-Scooter'
  if (cue.startsWith('radio_')) return 'Radio & Doppler'
  if (cue.startsWith('world_cleave_') || cue === 'world_rewind') return 'Spells'
  if (cue.startsWith('world_')) return 'World & Footsteps'
  if (cue.startsWith('combat_tennis_')) return 'Tennis'
  if (cue.startsWith('combat_')) return 'Combat'
  if (cue.startsWith('delivery_') || cue.startsWith('stunt_')) return 'UI, Delivery & Stunts'
  return 'Other SFX'
}

export function humanizeCue(cue: string) {
  return String(cue)
    .replace(/^(world|combat|delivery|stunt|radio)_/, '')
    .replace(/_/g, ' ')
    .replace(/\b\w/g, (c) => c.toUpperCase())
}

export function estimateItemCostUsd({ provider, model, durationSec = 1, variations = 1 }: Pick<SoundConfig, 'provider' | 'model' | 'durationSec' | 'variations'>): number {
  const m = model || (provider === 'fal' ? MODELS.falSfx : MODELS.clip)
  if (provider === 'fal' || m === MODELS.falSfx || String(m).startsWith('fal-ai/')) {
    const secs = Math.min(30, Math.max(0.5, Number(durationSec) || 1)) * Math.max(1, Number(variations) || 1)
    return Math.round(secs * FAL_SFX_COST_PER_SEC * 10000) / 10000
  }
  return MODEL_COST_USD[m] ?? 0.04
}

function hasBinary(cmd: string) {
  try {
    const res = spawnSync('which', [cmd], { encoding: 'utf8', stdio: 'pipe' })
    return res.status === 0 && Boolean(res.stdout?.trim())
  } catch {
    return false
  }
}

/**
 * Transcodes and optionally loudness-normalizes an audio file into a clean 44.1 kHz stereo MP3
 * without trimming/crossfading (ideal for full songs on radio stations or custom uploads).
 */
export function processCleanTrack(inputPath: string, outputPath: string, { lufs = -16, bitrate = '128k', normalize = true, trimSec = 0 }: { normalize?: boolean; bitrate?: string; trimSec?: number; lufs?: number } = {}) {
  mkdirSync(dirname(outputPath), { recursive: true })
  const args = ['-y', '-v', 'error', '-i', inputPath]
  if (trimSec > 0) args.push('-t', Number(trimSec).toFixed(3))
  if (normalize) {
    args.push('-af', `loudnorm=I=${lufs}:TP=-1.5:LRA=11,aresample=44100,alimiter=limit=0.88:attack=2:release=50`)
  } else {
    args.push('-af', 'aresample=44100,alimiter=limit=0.92:attack=1:release=30')
  }
  args.push('-vn', '-map', '0:a:0', '-map_metadata', '-1', '-ac', '2', '-ar', '44100', '-c:a', 'libmp3lame', '-b:a', bitrate, outputPath)
  execFileSync('ffmpeg', args, { stdio: 'pipe' })
  return probeDuration(outputPath)
}

/**
 * Analyzes an audio file via ffmpeg/ffprobe into compact waveform peaks + peak/RMS dB + duration.
 * Cached by path + mtimeMs + size for instant repeat reads.
 */
const analysisCache = new Map<string, AudioAnalysis>()
export function analyzeAudioFile(filePath: string, bars = 80): AudioAnalysis | null {
  if (!existsSync(filePath)) return null
  const st = statSync(filePath)
  const key = `${filePath}|${st.mtimeMs}|${st.size}|${bars}`
  if (analysisCache.has(key)) return analysisCache.get(key)!

  const duration = probeDuration(filePath)
  const sr = 8000
  const pcm = execFileSync(
    'ffmpeg',
    ['-v', 'error', '-i', filePath, '-ac', '1', '-ar', String(sr), '-f', 's16le', 'pipe:1'],
    { maxBuffer: 64 * 1024 * 1024 },
  )
  const samples = new Int16Array(pcm.buffer, pcm.byteOffset, pcm.byteLength >> 1)
  let maxAbs = 0
  let sumSq = 0
  for (let i = 0; i < samples.length; i++) {
    const v = Math.abs(samples[i]) / 32768
    if (v > maxAbs) maxAbs = v
    sumSq += v * v
  }
  const rms = samples.length ? Math.sqrt(sumSq / samples.length) : 0
  const peakDb = maxAbs > 1e-6 ? Number((20 * Math.log10(maxAbs)).toFixed(1)) : -96
  const rmsDb = rms > 1e-6 ? Number((20 * Math.log10(rms)).toFixed(1)) : -96

  const peaks: number[] = []
  const chunk = Math.max(1, Math.floor(samples.length / bars))
  for (let b = 0; b < bars; b++) {
    const start = b * chunk
    const end = b === bars - 1 ? samples.length : Math.min(samples.length, start + chunk)
    let p = 0
    for (let i = start; i < end; i++) {
      const a = Math.abs(samples[i]) / 32768
      if (a > p) p = a
    }
    peaks.push(Number(p.toFixed(3)))
  }

  const result = {
    duration: Number(duration.toFixed(3)),
    sizeBytes: st.size,
    peakDb,
    rmsDb,
    peaks,
  }
  if (analysisCache.size > 512) analysisCache.clear()
  analysisCache.set(key, result)
  return result
}

function isPrivateOrReservedIpv4(ip: string) {
  const parts = ip.split('.').map((n) => Number.parseInt(n, 10))
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true
  const [a, b, c] = parts
  if (a === 0 || a === 10 || a === 127) return true
  if (a === 100 && b >= 64 && b <= 127) return true // CGNAT / Tailscale
  if (a === 169 && b === 254) return true // Link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true // RFC1918
  if (a === 192 && b === 168) return true // RFC1918
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true
  if (a === 198 && (b === 18 || b === 19)) return true
  if (a >= 224) return true // Multicast + reserved
  return false
}

function parseIpv6Groups(raw: string) {
  let addr = raw
  const lastColon = addr.lastIndexOf(':')
  if (lastColon >= 0 && addr.slice(lastColon + 1).includes('.')) {
    const v4 = addr.slice(lastColon + 1)
    if (isIP(v4) !== 4) return null
    const octets = v4.split('.').map((n) => Number.parseInt(n, 10))
    const hi = ((octets[0] << 8) | octets[1]).toString(16)
    const lo = ((octets[2] << 8) | octets[3]).toString(16)
    addr = `${addr.slice(0, lastColon + 1)}${hi}:${lo}`
  }
  const halves = addr.split('::')
  if (halves.length > 2) return null
  const left = halves[0] ? halves[0].split(':') : []
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : []
  const missing = 8 - (left.length + right.length)
  if ((halves.length === 1 && missing !== 0) || (halves.length === 2 && missing < 1)) return null
  const parts = halves.length === 2 ? [...left, ...Array(missing).fill('0'), ...right] : left
  if (parts.length !== 8) return null
  const groups = parts.map((p) => (/^[0-9a-f]{1,4}$/i.test(p) ? Number.parseInt(p, 16) : -1))
  return groups.some((g) => g < 0 || g > 0xffff) ? null : groups
}

export function isPrivateOrReservedIp(rawIp: string) {
  const ip = String(rawIp || '').trim().toLowerCase().replace(/^\[|\]$/g, '').split('%')[0]
  const ver = isIP(ip)
  if (ver === 4) return isPrivateOrReservedIpv4(ip)
  if (ver !== 6) return true
  const g = parseIpv6Groups(ip)
  if (!g) return true
  const [g0, g1, g2, g3, g4, g5, g6, g7] = g
  const hiZeros = g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0
  // ::/96 (unspecified ::, loopback ::1, deprecated IPv4-compatible ::w.x.y.z)
  if (hiZeros && g5 === 0) return true
  // ::ffff:0:0/96 (IPv4-mapped IPv6)
  if (hiZeros && g5 === 0xffff) {
    return isPrivateOrReservedIpv4(`${(g6 >> 8) & 255}.${g6 & 255}.${(g7 >> 8) & 255}.${g7 & 255}`)
  }
  // ::ffff:0:0:0/96 (IPv4-translated)
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0xffff && g5 === 0) return true
  // 64:ff9b::/96 and 64:ff9b:1::/48 (NAT64)
  if (g0 === 0x0064 && g1 === 0xff9b && ((g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) || g2 === 0x0001)) return true
  // 100::/64 (discard prefix)
  if (g0 === 0x0100 && g1 === 0 && g2 === 0 && g3 === 0) return true
  // 2001::/32 (Teredo), 2001:db8::/32 (documentation), 2002::/16 (6to4)
  if (g0 === 0x2001 && (g1 === 0 || g1 === 0x0db8)) return true
  if (g0 === 0x2002) return true
  // fc00::/7 (ULA, includes Tailscale fd7a:115c:a1e0::/48)
  if ((g0 & 0xfe00) === 0xfc00) return true
  // fe80::/10 (link-local), fec0::/10 (site-local), ff00::/8 (multicast)
  if ((g0 & 0xffc0) === 0xfe80) return true
  if ((g0 & 0xffc0) === 0xfec0) return true
  if ((g0 & 0xff00) === 0xff00) return true
  return false
}

function isBlockedUrl(urlObj: URL, { blockPrivate = false }: { blockPrivate?: boolean } = {}) {
  if (urlObj.protocol !== 'http:' && urlObj.protocol !== 'https:') return 'Only http:// and https:// URLs are supported'
  if (urlObj.username || urlObj.password) return 'URLs with embedded credentials are not supported'
  const host = urlObj.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '')
  if (!host) return 'Invalid hostname'
  if (host === '169.254.169.254' || host === 'metadata.google.internal' || host.startsWith('169.254.')) {
    return 'Blocked link-local metadata address'
  }
  if (blockPrivate) {
    if (
      host === 'localhost' ||
      host.endsWith('.localhost') ||
      host.endsWith('.local') ||
      host.endsWith('.internal') ||
      host.endsWith('.ts.net')
    ) {
      return 'Blocked private or local hostname'
    }
    if (isIP(host) && isPrivateOrReservedIp(host)) {
      return 'Blocked private or reserved IP address'
    }
  }
  return null
}

export async function assertSafeRemoteUrl(rawUrl: unknown, { blockPrivate = true, lookupImpl = dnsLookup } = {}) {
  let urlObj: URL
  try {
    urlObj = new URL(String(rawUrl).trim())
  } catch {
    throw new Error(`Invalid URL: ${rawUrl}`)
  }
  const blocked = isBlockedUrl(urlObj, { blockPrivate })
  if (blocked) throw new Error(blocked)
  const host = urlObj.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '')
  if (blockPrivate && !isIP(host)) {
    let records: LookupAddress[]
    try {
      records = await lookupImpl(host, { all: true, verbatim: true })
    } catch {
      throw new Error(`Could not resolve hostname: ${host}`)
    }
    if (!Array.isArray(records) || records.length === 0) {
      throw new Error(`Could not resolve hostname: ${host}`)
    }
    for (const rec of records) {
      if (isPrivateOrReservedIp(rec?.address)) {
        throw new Error('Blocked private or reserved IP address')
      }
    }
  }
  return urlObj
}

/** Performs a single HTTP(S) GET with socket-level DNS IP validation (no TOCTOU rebinding) and timeout. */
function fetchWithPinnedDns(urlObj: URL, { lookupImpl = dnsLookup, timeoutMs = 30_000, maxBytes = MAX_UPLOAD_BYTES } = {}) {
  const requester = urlObj.protocol === 'https:' ? httpsRequest : httpRequest
  const safeLookup = (hostname: string, opts: LookupOptions | LookupDone, cb: LookupDone) => {
    const callback = typeof opts === 'function' ? opts : cb
    const wantAll = typeof opts === 'object' && opts !== null && Boolean(opts.all)
    Promise.resolve(lookupImpl(hostname, { all: true, verbatim: true }))
      .then((records) => {
        if (!Array.isArray(records) || records.length === 0) {
          throw new Error(`Could not resolve hostname: ${hostname}`)
        }
        for (const rec of records) {
          if (isPrivateOrReservedIp(rec?.address)) {
            throw new Error('Blocked private or reserved IP address')
          }
        }
        if (wantAll) callback(null, records)
        else callback(null, records[0].address, records[0].family || (isIP(records[0].address) || 4))
      })
      .catch((err) => (callback as (err: unknown) => void)(err)) // With an error Node reads nothing else, though its type asks for an address.
  }

  return new Promise<PinnedResponse>((resolveReq, rejectReq) => {
    let settled = false
    const done = <T>(fn: (val: T) => void, val: T) => {
      if (settled) return
      settled = true
      fn(val)
    }
    const req = requester(
      urlObj,
      {
        method: 'GET',
        headers: { 'User-Agent': 'Voxelwright-Audio-Workbench/1.0' },
        lookup: safeLookup,
        timeout: timeoutMs,
      },
      (res) => {
        const status = res.statusCode || 0
        const statusText = res.statusMessage || ''
        const headers = new Headers()
        for (const [k, v] of Object.entries(res.headers)) {
          if (v === undefined) continue
          headers.set(k, Array.isArray(v) ? v.join(', ') : String(v))
        }
        if (status >= 300 && status < 400) {
          res.resume()
          return done(resolveReq, { status, statusText, ok: false, headers, buffer: Buffer.alloc(0) })
        }
        const chunks: Buffer[] = []
        let total = 0
        res.on('data', (chunk: Buffer) => {
          total += chunk.length
          if (total > maxBytes) {
            req.destroy()
            done(rejectReq, new Error(`Remote audio exceeds ${Math.round(maxBytes / 1024 / 1024)} MiB limit`))
            return
          }
          chunks.push(chunk)
        })
        res.on('end', () => {
          done(resolveReq, { status, statusText, ok: status >= 200 && status < 300, headers, buffer: Buffer.concat(chunks) })
        })
        res.on('error', (err) => done(rejectReq, err))
      },
    )
    req.on('timeout', () => {
      req.destroy()
      done(rejectReq, new Error('Timed out fetching remote audio URL'))
    })
    req.on('error', (err) => done(rejectReq, err))
    req.end()
  })
}

/**
 * Downloads an audio file from an HTTP(S) URL into `destPath`.
 * Handles direct audio links natively via fetch(), and falls back to `yt-dlp` in local mode when installed.
 */
export async function downloadAudioFromUrl(rawUrl: unknown, destDir: string, { fetchImpl = fetch, blockPrivate = false, lookupImpl = dnsLookup } = {}) {
  let urlObj = await assertSafeRemoteUrl(rawUrl, { blockPrivate, lookupImpl })

  mkdirSync(destDir, { recursive: true })
  // The loop below runs at least once, so both ways set it.
  let res!: Response | PinnedResponse
  let preloadedBuf: Buffer | null = null
  if (blockPrivate) {
    const maxRedirects = 5
    for (let hop = 0; hop <= maxRedirects; hop++) {
      if (fetchImpl === fetch) {
        res = await fetchWithPinnedDns(urlObj, { lookupImpl, timeoutMs: 30_000, maxBytes: MAX_UPLOAD_BYTES })
        preloadedBuf = res.buffer
      } else {
        res = await fetchImpl(urlObj.href, {
          redirect: 'manual',
          signal: AbortSignal.timeout(30_000),
          headers: { 'User-Agent': 'Voxelwright-Audio-Workbench/1.0' },
        })
      }
      if (res.status >= 300 && res.status < 400) {
        const loc = res.headers.get('location')
        if (!loc) throw new Error(`Redirect without Location header (HTTP ${res.status})`)
        if (hop === maxRedirects) throw new Error('Too many redirects')
        urlObj = await assertSafeRemoteUrl(new URL(loc, urlObj.href).href, { blockPrivate: true, lookupImpl })
        preloadedBuf = null
        continue
      }
      break
    }
  } else {
    res = await fetchImpl(urlObj.href, {
      redirect: 'follow',
      signal: AbortSignal.timeout(30_000),
      headers: { 'User-Agent': 'Voxelwright-Audio-Workbench/1.0' },
    })
  }
  if (!res.ok) {
    throw new Error(`Failed to fetch URL (HTTP ${res.status} ${res.statusText || ''})`.trim())
  }

  const contentType = String(res.headers.get('content-type') || '').toLowerCase()
  const isHtml = contentType.includes('text/html') || contentType.includes('application/xhtml')

  if (isHtml) {
    if (!blockPrivate && hasBinary('yt-dlp')) {
      const outTpl = join(destDir, 'ytdlp-import.%(ext)s')
      const run = spawnSync(
        'yt-dlp',
        ['--no-playlist', '--proto', '=http,https', '--max-filesize', String(MAX_UPLOAD_BYTES), '-x', '--audio-format', 'mp3', '--audio-quality', '0', '-o', outTpl, '--', urlObj.href],
        { encoding: 'utf8', timeout: 120_000 },
      )
      if (run.status === 0) {
        const candidate = join(destDir, 'ytdlp-import.mp3')
        if (existsSync(candidate)) {
          return { filePath: candidate, filename: basename(urlObj.pathname) || 'imported-link.mp3', contentType: 'audio/mpeg' }
        }
      }
      throw new Error(`yt-dlp failed to extract audio from URL: ${(run.stderr || run.stdout || '').trim().slice(0, 240)}`)
    }
    throw new Error(
      blockPrivate
        ? 'This URL returned an HTML webpage rather than a direct audio file. Paste a direct audio link (.mp3, .wav, .ogg, .m4a, .flac).'
        : 'This URL returned an HTML webpage rather than a direct audio file. Paste a direct audio link (.mp3, .wav, .ogg, .m4a, .flac) or install yt-dlp (`brew install yt-dlp`) to import webpage audio links.',
    )
  }

  let bytes = preloadedBuf
  if (!bytes) {
    const chunks: Buffer[] = []
    let total = 0
    if (res.body && typeof res.body.getReader === 'function') {
      const reader = res.body.getReader()
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        total += value.byteLength
        if (total > MAX_UPLOAD_BYTES) throw new Error(`Remote audio exceeds ${Math.round(MAX_UPLOAD_BYTES / 1024 / 1024)} MiB limit`)
        chunks.push(Buffer.from(value))
      }
      bytes = Buffer.concat(chunks)
    } else {
      const buf = Buffer.from(await res.arrayBuffer!()) // Without bytes yet, it is what fetch answered.
      if (buf.length > MAX_UPLOAD_BYTES) throw new Error(`Remote audio exceeds ${Math.round(MAX_UPLOAD_BYTES / 1024 / 1024)} MiB limit`)
      bytes = buf
    }
  }
  if (bytes.length < 128) throw new Error(`Downloaded file is too small to be valid audio (${bytes.length} bytes)`)

  const urlExt = extname(urlObj.pathname).toLowerCase()
  const extFromMime = contentType.includes('wav')
    ? '.wav'
    : contentType.includes('ogg')
      ? '.ogg'
      : contentType.includes('flac')
        ? '.flac'
        : contentType.includes('mp4') || contentType.includes('m4a')
          ? '.m4a'
          : contentType.includes('webm')
            ? '.webm'
            : '.mp3'
  const ext = AUDIO_EXTS.has(urlExt) ? urlExt : extFromMime
  const filename = basename(urlObj.pathname) || `link-audio${ext}`
  const filePath = join(destDir, `download${ext}`)
  writeFileSync(filePath, bytes)

  // Verify ffprobe can decode it as audio.
  try {
    probeDuration(filePath)
  } catch {
    throw new Error(`Downloaded content from URL is not a valid decodable audio file (Content-Type: ${contentType || 'unknown'})`)
  }
  return { filePath, filename, contentType }
}

/** Builds default catalog records from `ai-catalog.ts`. */
function buildDefaultCatalogMap() {
  const map = new Map<string, CatalogSound>()

  for (const item of MUSIC_ITEMS) {
    map.set(item.id, {
      id: item.id,
      cue: item.cue,
      kind: 'music',
      title: MUSIC_LABELS[item.cue] ?? humanizeCue(item.cue),
      category: 'Place Music',
      provider: item.provider ?? 'gemini',
      model: item.model ?? MODELS.clip,
      prompt: item.prompt,
      bpm: item.bpm ?? 116,
      lufs: item.lufs ?? -18,
      bitrate: item.bitrate ?? '96k',
      loop: item.loop !== false,
      crossfadeSec: item.crossfadeSec ?? 2.5,
      durationSec: 30,
      variations: 1,
      builtin: true,
    })
  }

  for (const item of BED_ITEMS) {
    map.set(item.id, {
      id: item.id,
      cue: item.cue,
      kind: 'bed',
      title: humanizeCue(item.cue),
      category: categorizeCue('bed', item.cue),
      provider: item.provider ?? 'fal',
      model: item.model ?? MODELS.falSfx,
      prompt: item.prompt,
      durationSec: item.durationSec ?? 8,
      promptInfluence: item.promptInfluence ?? 0.6,
      lufs: item.lufs ?? -22,
      bitrate: item.bitrate ?? '64k',
      loop: true,
      crossfadeSec: item.crossfadeSec ?? 0.5,
      variations: 1,
      builtin: true,
    })
  }

  for (const item of FAL_SFX_ITEMS) {
    map.set(item.id, {
      id: item.id,
      cue: item.cue,
      kind: 'sfx',
      title: humanizeCue(item.cue),
      category: categorizeCue('sfx', item.cue),
      provider: 'fal',
      model: item.model ?? MODELS.falSfx,
      prompt: item.prompt,
      durationSec: item.durationSec ?? 0.6,
      promptInfluence: item.promptInfluence ?? 0.65,
      variations: item.variations ?? 1,
      loop: !!item.loop,
      lufs: -16,
      bitrate: '80k',
      crossfadeSec: item.loop ? 0.3 : 0,
      builtin: true,
    })
  }

  for (const item of RADIO_ITEMS) {
    const id = `radio/${item.cue}/${item.cue}`
    map.set(id, {
      id,
      cue: item.cue,
      stationId: item.cue,
      trackId: item.cue,
      kind: 'radio',
      title: `${BUILTIN_STATIONS.find((s) => s.id === item.cue)?.name ?? humanizeCue(item.cue)} Theme`,
      artist: 'Google AI (Lyria 3)',
      category: 'Radio',
      provider: item.provider ?? 'gemini',
      model: item.model ?? MODELS.pro,
      prompt: item.prompt,
      bpm: item.bpm ?? 110,
      lufs: item.lufs ?? -16,
      bitrate: item.bitrate ?? '112k',
      loop: true,
      crossfadeSec: item.crossfadeSec ?? 3.0,
      durationSec: 160,
      variations: 1,
      builtin: true,
    })
  }

  return map
}

export class AudioLibraryService {
  declare outDir: string
  declare catalogPath: string
  declare stagingDir: string
  declare fetchImpl: typeof fetch
  declare keyFile: string | null
  declare falKeyFile: string | null
  declare onChange: ((event: LibraryEvent) => void) | null
  declare blockPrivateUrls: boolean
  declare defaults: Map<string, CatalogSound>
  declare _hasFfmpeg: boolean
  declare _hasFfprobe: boolean
  declare _hasYtDlp: boolean

  constructor({
    outDir = DEFAULT_OUT_DIR,
    catalogPath = DEFAULT_CATALOG_PATH,
    stagingDir = DEFAULT_STAGING_DIR,
    fetchImpl = fetch,
    keyFile = null,
    falKeyFile = null,
    onChange = null,
    blockPrivateUrls = false,
  }: AudioLibraryOptions = {}) {
    this.outDir = resolve(outDir)
    this.catalogPath = resolve(catalogPath)
    this.stagingDir = resolve(stagingDir)
    this.fetchImpl = fetchImpl
    this.keyFile = keyFile
    this.falKeyFile = falKeyFile
    this.onChange = onChange
    this.blockPrivateUrls = Boolean(blockPrivateUrls)
    this.defaults = buildDefaultCatalogMap()
    this._hasFfmpeg = hasBinary('ffmpeg')
    this._hasFfprobe = hasBinary('ffprobe')
    this._hasYtDlp = hasBinary('yt-dlp')
  }

  emit(type: LibraryEvent['type'], detail: Omit<LibraryEvent, 'type' | 'at'> = {}) {
    try {
      this.onChange?.({ type, at: new Date().toISOString(), ...detail })
    } catch {
      // Never let listeners break mutations.
    }
  }

  // ── Persistent dev catalog (`engine/sound/catalog.json`) ──────────────────

  loadCatalogStore(): CatalogStore {
    if (existsSync(this.catalogPath)) {
      try {
        // Beyond the version, it is taken as `saveCatalogStore` wrote it.
        const parsed: Partial<CatalogStore> | null = JSON.parse(readFileSync(this.catalogPath, 'utf8'))
        if (parsed && parsed.version === 1) {
          return {
            version: 1,
            updatedAt: parsed.updatedAt ?? new Date().toISOString(),
            items: { ...(parsed.items ?? {}) },
            stations: Array.isArray(parsed.stations) ? parsed.stations : null,
          }
        }
      } catch {
        // Recover cleanly below.
      }
    }
    return {
      version: 1,
      updatedAt: new Date().toISOString(),
      items: {},
      stations: null,
    }
  }

  saveCatalogStore(store: CatalogStore) {
    mkdirSync(dirname(this.catalogPath), { recursive: true })
    store.updatedAt = new Date().toISOString()
    writeFileSync(this.catalogPath, JSON.stringify(store, null, 2) + '\n')
  }

  // ── Manifest (`engine/page/sound/ai/manifest.json`) ───────────────────────

  loadFullManifest(): AudioManifest {
    const base = loadManifest(this.outDir)
    const path = join(this.outDir, 'manifest.json')
    let stations: BankRadioStation[] | null = null
    if (existsSync(path)) {
      try {
        const raw: Partial<AudioManifest> = JSON.parse(readFileSync(path, 'utf8'))
        if (Array.isArray(raw.stations)) stations = raw.stations
      } catch {
        // Ignore.
      }
    }
    return { ...base, ...(stations ? { stations } : {}) }
  }

  // ── Staging / Drafts (`~/.village/engine/sound/workbench-staging/`) ───────

  _draftsIndexPath() {
    return join(this.stagingDir, 'drafts.json')
  }

  loadDrafts(): SoundDraft[] {
    const p = this._draftsIndexPath()
    if (!existsSync(p)) return []
    try {
      // Beyond its files, a draft is taken as `_createDraftRecord` wrote it.
      const parsed: SoundDraft[] | null = JSON.parse(readFileSync(p, 'utf8'))
      if (!Array.isArray(parsed)) return []
      // Drop drafts whose files no longer exist on disk.
      return parsed.filter((d) => d && Array.isArray(d.files) && d.files.every((f) => existsSync(join(this.stagingDir, f))))
    } catch {
      return []
    }
  }

  saveDrafts(drafts: SoundDraft[]) {
    mkdirSync(this.stagingDir, { recursive: true })
    writeFileSync(this._draftsIndexPath(), JSON.stringify(drafts, null, 2) + '\n')
  }

  getDraft(draftId: string) {
    return this.loadDrafts().find((d) => d.draftId === draftId) ?? null
  }

  // ── Station Resolution ────────────────────────────────────────────────────

  /**
   * Resolves the unified ordered list of FM radio stations + their playlists by merging:
   *   - BUILTIN_STATIONS defaults
   *   - `catalog.json` station definitions (if present)
   *   - `manifest.json` `stations[]` and `radio{}` audio entries
   */
  resolveStations(): RadioStation[] {
    const manifest = this.loadFullManifest()
    const store = this.loadCatalogStore()

    // Base station definitions: start from store.stations if persisted, else manifest.stations, else BUILTIN_STATIONS.
    const rawStations: StoredStation[] = store.stations ?? manifest.stations ?? BUILTIN_STATIONS.map((s) => ({ ...s, tracks: [] }))
    const stations: RadioStation[] = []
    const seen = new Set<string>()

    for (const s of rawStations) {
      if (!s?.id || seen.has(s.id)) continue
      seen.add(s.id)
      const builtinMeta = BUILTIN_STATIONS.find((b) => b.id === s.id)
      const manifestRadio = manifest.radio?.[s.id]
      const manifestStation = manifest.stations?.find((ms) => ms.id === s.id)

      // Determine tracks list from store -> manifest.stations -> manifest.radio.tracks -> legacy single manifest.radio[id]
      let tracks: StoredTrack[] = []
      if (Array.isArray(s.tracks) && s.tracks.length > 0) {
        tracks = s.tracks
      } else if (Array.isArray(manifestStation?.tracks) && manifestStation.tracks.length > 0) {
        tracks = manifestStation.tracks
      } else if (Array.isArray(manifestRadio?.tracks) && manifestRadio.tracks.length > 0) {
        tracks = manifestRadio.tracks
      } else if (manifestRadio?.file) {
        const def = this.defaults.get(`radio/${s.id}/${s.id}`)
        tracks = [
          {
            id: s.id,
            title: def?.title ?? `${s.name ?? builtinMeta?.name ?? humanizeCue(s.id)} Theme`,
            artist: def?.artist ?? (manifestRadio.source || 'AI Audio'),
            file: manifestRadio.file,
            duration: manifestRadio.duration ?? 0,
            bpm: manifestRadio.bpm ?? s.bpm ?? builtinMeta?.bpm ?? 110,
            loop: manifestRadio.loop !== false,
            source: manifestRadio.source ?? 'lyria-3-pro-preview',
            sha256: manifestRadio.sha256 ?? null,
          },
        ]
      } else if (builtinMeta && !store.stations) {
        const def = this.defaults.get(`radio/${s.id}/${s.id}`)
        tracks = [
          {
            id: s.id,
            title: def?.title ?? `${builtinMeta.name} Theme`,
            artist: def?.artist ?? 'Google AI (Lyria 3)',
            file: `radio/${s.id}.mp3`,
            duration: 0,
            bpm: builtinMeta.bpm,
            loop: true,
            source: MODELS.pro,
            sha256: null,
          },
        ]
      }

      const hydratedTracks = tracks.map((t): RadioTrack => {
        const itemId = `radio/${s.id}/${t.id}`
        const cfg = this._mergedConfig(itemId, {
          id: itemId,
          cue: t.id,
          stationId: s.id,
          trackId: t.id,
          kind: 'radio',
          title: t.title ?? humanizeCue(t.id),
          artist: t.artist ?? '',
          category: 'Radio',
          provider: t.provider ?? 'gemini',
          model: t.model ?? t.source ?? MODELS.pro,
          prompt: t.prompt ?? '',
          bpm: t.bpm ?? s.bpm ?? builtinMeta?.bpm ?? 110,
          lufs: t.lufs ?? -16,
          bitrate: t.bitrate ?? '112k',
          loop: t.loop !== false,
          crossfadeSec: t.crossfadeSec ?? 0,
          durationSec: t.duration || 160,
          variations: 1,
          builtin: Boolean(builtinMeta && t.id === s.id),
        })
        const absFile = t.file ? join(this.outDir, t.file) : null
        const fileExists = Boolean(absFile && existsSync(absFile))
        const mTrack = manifestStation?.tracks?.find((mt) => mt.id === t.id) ??
          manifestRadio?.tracks?.find((mt) => mt.id === t.id) ??
          (manifestRadio?.file === t.file ? manifestRadio : null)
        return {
          ...t,
          itemId,
          stationId: s.id,
          title: cfg.title ?? t.title ?? humanizeCue(t.id),
          artist: cfg.artist ?? t.artist ?? '',
          file: t.file,
          exists: fileExists,
          duration: mTrack?.duration ?? t.duration ?? (fileExists ? Number(probeDuration(absFile!).toFixed(2)) : 0),
          bpm: cfg.bpm ?? t.bpm ?? s.bpm ?? 110,
          source: mTrack?.source ?? t.source ?? cfg.model ?? cfg.provider,
          sha256: mTrack?.sha256 ?? t.sha256 ?? null,
          config: cfg,
        }
      })

      stations.push({
        id: s.id,
        name: s.name ?? builtinMeta?.name ?? humanizeCue(s.id),
        freq: s.freq ?? builtinMeta?.freq ?? '99.9',
        accent: s.accent ?? builtinMeta?.accent ?? '#ff4fa0',
        subtitle: s.subtitle ?? builtinMeta?.subtitle ?? 'Custom FM Station',
        bpm: s.bpm ?? builtinMeta?.bpm ?? 110,
        builtin: Boolean(builtinMeta),
        tracks: hydratedTracks,
      })
    }

    // Ensure built-in stations are always present unless explicitly deleted via store.stations.
    if (!store.stations) {
      for (const b of BUILTIN_STATIONS) {
        if (!seen.has(b.id)) {
          stations.push({ ...b, tracks: [] })
        }
      }
    }

    return stations
  }

  /** Syncs stations list into both `catalog.json` and `manifest.json` cleanly. */
  _persistStations(stations: StationToWrite[]) {
    return withAudioBankWrite(this.outDir, () => this._writeStations(stations))
  }

  _writeStations(stations: StationToWrite[]) {
    const store = this.loadCatalogStore()
    const cleanStationsForStore = stations.map((s) => ({
      id: s.id,
      name: s.name,
      freq: s.freq,
      accent: s.accent,
      subtitle: s.subtitle,
      bpm: s.bpm,
      builtin: Boolean(s.builtin),
      tracks: s.tracks.map((t) => ({
        id: t.id,
        title: t.title,
        artist: t.artist ?? '',
        file: t.file,
        duration: t.duration ?? 0,
        bpm: t.bpm ?? s.bpm ?? 110,
        loop: t.loop !== false,
        source: t.source ?? 'custom',
        sha256: t.sha256 ?? null,
      })),
    }))

    // Keep manifest.stations AND backwards-compatible manifest.radio[stationId] in sync.
    const manifestStations = cleanStationsForStore.map((s) => ({
      id: s.id,
      name: s.name,
      freq: s.freq,
      accent: s.accent,
      subtitle: s.subtitle,
      bpm: s.bpm,
      builtin: s.builtin,
      tracks: s.tracks.filter((t) => t.file && existsSync(join(this.outDir, t.file))),
    }))

    const nextRadio: Record<string, BankTrack> = {}
    for (const s of manifestStations) {
      if (!s.tracks.length) continue
      const first = s.tracks[0]
      nextRadio[s.id] = {
        file: first.file,
        duration: first.duration,
        bpm: first.bpm ?? s.bpm,
        loop: s.tracks.length === 1 ? first.loop !== false : false,
        source: first.source,
        ...(first.sha256 ? { sha256: first.sha256 } : {}),
        tracks: s.tracks,
      }
    }
    const manifest = this.loadFullManifest()
    manifest.stations = manifestStations
    manifest.radio = nextRadio
    replaceAudioManifest(this.outDir, manifest)
    store.stations = cleanStationsForStore
    this.saveCatalogStore(store)
    return { manifest, store }
  }

  // ── Item Resolution ───────────────────────────────────────────────────────

  /** What the catalogue has for an item (or `fallback`, when it has nothing) under what catalog.json changes. */
  _mergedConfig(id: string, fallback: CatalogSound): CatalogSound
  _mergedConfig(id: string): (SoundConfig & { id: string }) | null
  _mergedConfig(id: string, fallback: CatalogSound | null = null): (SoundConfig & { id: string }) | null {
    const store = this.loadCatalogStore()
    const def = this.defaults.get(id) ?? fallback ?? null
    const override = store.items[id] ?? null
    if (!def && !override) return null
    return {
      ...(def ?? {}),
      ...(override ?? {}),
      id,
    }
  }

  normalizeItemId(rawId: string | null | undefined) {
    const id = String(rawId ?? '').trim()
    if (!id) return ''
    if (this.defaults.has(id)) return id
    // Allow shorthand `radio/baydrive` -> `radio/baydrive/baydrive` or primary track of that station
    if (id.startsWith('radio/') && id.split('/').length === 2) {
      const stationId = id.slice(6)
      const st = this.resolveStations().find((s) => s.id === stationId)
      if (st?.tracks?.[0]) return st.tracks[0].itemId
      const candidate = `radio/${stationId}/${stationId}`
      if (this.defaults.has(candidate)) return candidate
    }
    // Allow bare cue name lookup (e.g. `hit_brick` -> `sfx/hit_brick`, `town` -> `music/town`, `rain` -> `beds/rain`)
    if (!id.includes('/')) {
      for (const prefix of ['sfx/', 'beds/', 'music/']) {
        if (this.defaults.has(`${prefix}${id}`)) return `${prefix}${id}`
      }
      const st = this.resolveStations().find((s) => s.id === id)
      if (st?.tracks?.[0]) return st.tracks[0].itemId
    }
    return id
  }

  /** Lists all audio items (SFX, beds, place music, radio tracks) merged with live manifest + draft status. */
  listItems({ kind = 'all', category = '', provider = '', query = '', hasDraft = null, stationId = '' }: { kind?: string; category?: string; provider?: string; query?: string; stationId?: string; hasDraft?: boolean | null } = {}): SoundItem[] {
    const manifest = this.loadFullManifest()
    const drafts = this.loadDrafts()
    const draftsByTarget = new Map<string, SoundDraft[]>()
    for (const d of drafts) {
      const arr = draftsByTarget.get(d.targetId) ?? []
      arr.push(d)
      draftsByTarget.set(d.targetId, arr)
    }

    const items: SoundItem[] = []

    const pushNonRadio = (def: CatalogSound) => {
      const cfg = this._mergedConfig(def.id, def)
      const bucket = def.kind === 'bed' ? 'beds' : def.kind
      const mEntry = manifest[bucket]?.[def.cue] ?? null
      const files = def.kind === 'sfx'
        ? (mEntry?.files ?? [])
        : (mEntry?.file ? [mEntry.file] : [])
      const existingFiles = files.filter((f) => existsSync(join(this.outDir, f)))
      const itemDrafts = draftsByTarget.get(def.id) ?? []

      items.push({
        id: def.id,
        cue: def.cue,
        kind: def.kind,
        title: cfg.title ?? humanizeCue(def.cue),
        category: cfg.category ?? categorizeCue(def.kind, def.cue),
        provider: cfg.provider,
        model: cfg.model,
        prompt: cfg.prompt ?? '',
        defaultPrompt: def.prompt ?? '',
        durationSec: cfg.durationSec ?? 1,
        promptInfluence: cfg.promptInfluence ?? null,
        variations: cfg.variations ?? 1,
        loop: Boolean(cfg.loop),
        lufs: cfg.lufs ?? -18,
        bitrate: cfg.bitrate ?? '80k',
        crossfadeSec: cfg.crossfadeSec ?? 0,
        bpm: cfg.bpm ?? null,
        sourceUrl: cfg.sourceUrl ?? null,
        originalFilename: cfg.originalFilename ?? null,
        updatedAt: cfg.updatedAt ?? manifest.generatedAt ?? null,
        source: mEntry?.source ?? cfg.model ?? cfg.provider,
        duration: mEntry?.duration ?? 0,
        sha256: mEntry?.sha256 ?? null,
        files: existingFiles,
        exists: existingFiles.length > 0,
        estimatedCostUsd: estimateItemCostUsd(cfg),
        draftCount: itemDrafts.length,
        drafts: itemDrafts,
      })
    }

    for (const def of this.defaults.values()) {
      if (def.kind !== 'radio') pushNonRadio(def)
    }

    // Add all radio tracks across all stations (built-in + custom).
    const stations = this.resolveStations()
    for (const st of stations) {
      for (const tr of st.tracks) {
        const def = this.defaults.get(tr.itemId)
        const cfg = tr.config
        const itemDrafts = draftsByTarget.get(tr.itemId) ?? []
        items.push({
          id: tr.itemId,
          cue: tr.id,
          stationId: st.id,
          stationName: st.name,
          stationFreq: st.freq,
          stationAccent: st.accent,
          trackId: tr.id,
          kind: 'radio',
          title: tr.title,
          artist: tr.artist ?? '',
          category: st.name,
          provider: cfg.provider ?? 'gemini',
          model: cfg.model ?? MODELS.pro,
          prompt: cfg.prompt ?? '',
          defaultPrompt: def?.prompt ?? '',
          durationSec: cfg.durationSec ?? tr.duration ?? 160,
          promptInfluence: cfg.promptInfluence ?? null,
          variations: 1,
          loop: cfg.loop !== false,
          lufs: cfg.lufs ?? -16,
          bitrate: cfg.bitrate ?? '112k',
          crossfadeSec: cfg.crossfadeSec ?? 0,
          bpm: tr.bpm ?? st.bpm ?? 110,
          sourceUrl: cfg.sourceUrl ?? null,
          originalFilename: cfg.originalFilename ?? null,
          updatedAt: cfg.updatedAt ?? manifest.generatedAt ?? null,
          source: tr.source ?? cfg.model ?? cfg.provider,
          duration: tr.duration ?? 0,
          sha256: tr.sha256 ?? null,
          files: tr.exists && tr.file ? [tr.file] : [],
          exists: tr.exists,
          estimatedCostUsd: estimateItemCostUsd(cfg),
          draftCount: itemDrafts.length,
          drafts: itemDrafts,
        })
      }
    }

    // Apply filters.
    const q = String(query ?? '').trim().toLowerCase()
    const cat = String(category ?? '').trim().toLowerCase()
    const prov = String(provider ?? '').trim().toLowerCase()
    const k = String(kind ?? 'all').trim().toLowerCase()

    return items.filter((item) => {
      if (k && k !== 'all' && item.kind !== k) return false
      if (stationId && item.stationId !== stationId) return false
      if (cat && cat !== 'all' && item.category.toLowerCase() !== cat) return false
      if (prov && prov !== 'all') {
        const matchesProv =
          item.provider?.toLowerCase() === prov ||
          String(item.source ?? '').toLowerCase().includes(prov)
        if (!matchesProv) return false
      }
      if (hasDraft === true && item.draftCount === 0) return false
      if (hasDraft === false && item.draftCount > 0) return false
      if (q) {
        const hay = `${item.id} ${item.cue} ${item.title} ${item.category} ${item.prompt} ${item.source} ${item.stationName ?? ''}`.toLowerCase()
        if (!hay.includes(q)) return false
      }
      return true
    })
  }

  /** Gets full detail + waveform analysis for a single item and all its staged drafts. */
  getItem(rawId: string | null | undefined, { includeWaveform = true }: { includeWaveform?: boolean } = {}): SoundDetail | null {
    const id = this.normalizeItemId(rawId)
    const item = this.listItems().find((x) => x.id === id)
    if (!item) return null

    const fileDetails = item.files.map((rel, index) => {
      const abs = join(this.outDir, rel)
      const analysis = includeWaveform && this._hasFfmpeg && this._hasFfprobe ? analyzeAudioFile(abs) : null
      return {
        index,
        file: rel,
        url: `/audio/${rel}`,
        absPath: abs,
        ...(analysis ?? {}),
      }
    })

    const draftDetails = item.drafts.map((d) => ({
      ...d,
      fileDetails: d.files.map((rel, index) => {
        const abs = join(this.stagingDir, rel)
        const analysis = includeWaveform && this._hasFfmpeg && this._hasFfprobe ? analyzeAudioFile(abs) : null
        return {
          index,
          file: rel,
          url: `/staging/${rel}`,
          absPath: abs,
          ...(analysis ?? {}),
        }
      }),
    }))

    return {
      ...item,
      fileDetails,
      drafts: draftDetails,
    }
  }

  /** Returns workbench status (counts, key presence booleans — NEVER raw secrets, tool availability). */
  getStatus({ serverUrl = null }: { serverUrl?: string | null } = {}): LibraryStatus {
    const all = this.listItems()
    const stations = this.resolveStations()
    const drafts = this.loadDrafts()
    const geminiKey = resolveApiKey({ keyFile: this.keyFile })
    const falKey = resolveFalKey({ keyFile: this.falKeyFile })
    return {
      counts: {
        total: all.length,
        sfx: all.filter((i) => i.kind === 'sfx').length,
        beds: all.filter((i) => i.kind === 'bed').length,
        music: all.filter((i) => i.kind === 'music').length,
        radioTracks: all.filter((i) => i.kind === 'radio').length,
        radioStations: stations.length,
        drafts: drafts.length,
      },
      providers: {
        falKeyPresent: Boolean(falKey),
        geminiKeyPresent: Boolean(geminiKey),
      },
      tools: {
        ffmpeg: this._hasFfmpeg,
        ffprobe: this._hasFfprobe,
        ytDlp: this._hasYtDlp,
      },
      paths: {
        outDir: this.outDir,
        catalogPath: this.catalogPath,
        stagingDir: this.stagingDir,
      },
      ...(serverUrl ? { serverUrl } : {}),
    }
  }

  // ── Config Editing ────────────────────────────────────────────────────────

  updateConfig(rawId: string, patch: SoundPatch = {}) {
    const id = this.normalizeItemId(rawId)
    const existing = this.getItem(id, { includeWaveform: false })
    if (!existing) throw new Error(`Unknown audio item: ${rawId}`)

    const store = this.loadCatalogStore()
    const prev = store.items[id] ?? {}
    const next: SoundConfig = { ...prev }

    const copyIf = <K extends keyof SoundConfig>(key: K, transform: (v: unknown) => SoundConfig[K] = (v) => v as SoundConfig[K]) => {
      if (patch[key] !== undefined) next[key] = transform(patch[key])
    }
    copyIf('title', (v) => String(v).trim().slice(0, 120))
    copyIf('artist', (v) => String(v).trim().slice(0, 120))
    copyIf('prompt', (v) => String(v))
    copyIf('provider', (v) => String(v))
    copyIf('model', (v) => String(v))
    copyIf('durationSec', (v) => Math.min(300, Math.max(0.5, Number(v) || 1)))
    copyIf('promptInfluence', (v) => (v === null ? null : Math.min(1, Math.max(0, Number(v)))))
    copyIf('variations', (v) => Math.min(4, Math.max(1, Math.round(Number(v) || 1))))
    copyIf('loop', (v) => Boolean(v))
    copyIf('lufs', (v) => Math.min(-6, Math.max(-36, Number(v) || -18)))
    copyIf('bitrate', (v) => String(v))
    copyIf('crossfadeSec', (v) => Math.min(10, Math.max(0, Number(v) || 0)))
    copyIf('bpm', (v) => (v === null ? null : Math.min(240, Math.max(30, Math.round(Number(v))))))
    next.updatedAt = new Date().toISOString()

    store.items[id] = next
    this.saveCatalogStore(store)

    // If this is a radio track and title/artist/bpm changed, sync station metadata too.
    if (existing.kind === 'radio' && existing.stationId && (patch.title !== undefined || patch.artist !== undefined || patch.bpm !== undefined)) {
      const stations: StationToWrite[] = this.resolveStations()
      const st = stations.find((s) => s.id === existing.stationId)
      const tr = st?.tracks.find((t) => t.id === existing.trackId)
      if (tr) {
        if (patch.title !== undefined) tr.title = next.title
        if (patch.artist !== undefined) tr.artist = next.artist
        if (patch.bpm !== undefined) tr.bpm = next.bpm
        this._persistStations(stations)
      }
    }

    this.emit('config-updated', { id })
    return this.getItem(id)
  }

  // ── Draft Creation Helpers ────────────────────────────────────────────────

  _createDraftRecord({ targetId, action, config, stagedFiles, duration, variationIndex = null, previousVariation, estimatedCostUsd = 0, stationId = null, trackId = null, trackTitle = null, trackArtist = null }: {
    targetId: string
    action: SoundDraft['action']
    config: SoundConfig
    stagedFiles: string[]
    duration: number
    variationIndex?: number | null
    previousVariation?: string | null
    estimatedCostUsd?: number
    stationId?: string | null
    trackId?: string | null
    trackTitle?: string | null
    trackArtist?: string | null
  }): SoundDraft {
    const draftId = `dr_${Date.now().toString(36)}_${randomBytes(4).toString('hex')}`
    const draft = {
      draftId,
      targetId,
      action,
      createdAt: new Date().toISOString(),
      variationIndex,
      previousVariation,
      stationId,
      trackId,
      trackTitle,
      trackArtist,
      config,
      files: stagedFiles,
      duration: Number(duration.toFixed(3)),
      estimatedCostUsd,
    }
    const drafts = this.loadDrafts()
    drafts.unshift(draft)
    this.saveDrafts(drafts)
    return draft
  }

  _processRawForItem(item: SoundItem, rawPath: string, outPath: string, opts: FinishOptions = {}) {
    const loop = opts.loop !== undefined ? Boolean(opts.loop) : Boolean(item.loop)
    const lufs = opts.lufs !== undefined ? Number(opts.lufs) : Number(item.lufs ?? (item.kind === 'bed' ? -22 : -18))
    const bitrate = opts.bitrate || item.bitrate || (item.kind === 'sfx' ? '80k' : item.kind === 'bed' ? '64k' : '112k')
    const crossfadeSec = opts.crossfadeSec !== undefined ? Number(opts.crossfadeSec) : Number(item.crossfadeSec ?? 0)
    const normalize = opts.normalize !== false

    if (item.kind === 'sfx') {
      const maxDurSec = Number(opts.durationSec ?? item.durationSec ?? 2.0)
      if (!normalize && !loop) {
        return processCleanTrack(rawPath, outPath, { normalize: false, bitrate, trimSec: opts.trimSec ?? 0 })
      }
      return processFalSfx(rawPath, outPath, { maxDurSec: Math.max(0.5, maxDurSec), loop, bitrate })
    }

    if (loop && crossfadeSec > 0) {
      return processLoopTrack(rawPath, outPath, {
        lufs,
        bitrate,
        trimSec: Number(opts.trimSec ?? 0),
        crossfadeSec,
      })
    }
    return processCleanTrack(rawPath, outPath, {
      lufs,
      bitrate,
      normalize,
      trimSec: Number(opts.trimSec ?? 0),
    })
  }

  // ── AI Regeneration ───────────────────────────────────────────────────────

  async regenerate(rawId: string, opts: TakeOptions = {}): Promise<TakeResult> {
    const id = this.normalizeItemId(rawId)
    const item = this.getItem(id, { includeWaveform: false })
    if (!item) throw new Error(`Unknown audio item: ${rawId}`)

    const cfg = {
      prompt: opts.prompt !== undefined ? String(opts.prompt) : item.prompt,
      provider: opts.provider ?? item.provider,
      model: opts.model ?? item.model,
      durationSec: opts.durationSec !== undefined ? Number(opts.durationSec) : item.durationSec,
      promptInfluence: opts.promptInfluence !== undefined ? Number(opts.promptInfluence) : (item.promptInfluence ?? 0.65),
      variations: opts.variations !== undefined ? Math.min(4, Math.max(1, Math.round(Number(opts.variations)))) : item.variations,
      loop: opts.loop !== undefined ? Boolean(opts.loop) : Boolean(item.loop),
      lufs: opts.lufs !== undefined ? Number(opts.lufs) : item.lufs,
      bitrate: opts.bitrate ?? item.bitrate,
      crossfadeSec: opts.crossfadeSec !== undefined ? Number(opts.crossfadeSec) : item.crossfadeSec,
      bpm: opts.bpm !== undefined ? Number(opts.bpm) : item.bpm,
    }
    if (!cfg.prompt?.trim()) throw new Error(`Cannot regenerate ${id}: prompt is empty`)

    const useFal = cfg.provider === 'fal' || cfg.model === MODELS.falSfx || String(cfg.model).startsWith('fal-ai/')
    const falKey = useFal ? (opts.falKey || resolveFalKey({ keyFile: this.falKeyFile })) : null
    const apiKey = !useFal ? (opts.apiKey || resolveApiKey({ keyFile: this.keyFile })) : null

    if (useFal && !falKey) {
      throw new Error('Missing fal.ai API key (set FAL_KEY or add keyring item "village-fal" (macOS Keychain or Linux secret-tool))')
    }
    if (!useFal && !apiKey) {
      throw new Error('Missing Gemini API key (set GEMINI_API_KEY or add keyring item "village-gemini" (macOS Keychain or Linux secret-tool))')
    }

    const variationIndex = opts.variationIndex !== undefined && opts.variationIndex !== null
      ? Math.max(0, Math.round(Number(opts.variationIndex)))
      : null
    const slotCount = item.kind === 'sfx'
      ? (variationIndex !== null ? 1 : Math.max(1, cfg.variations))
      : 1

    const batchId = `gen_${Date.now().toString(36)}_${randomBytes(3).toString('hex')}`
    const batchDir = join(this.stagingDir, batchId)
    mkdirSync(batchDir, { recursive: true })

    const stagedFiles: string[] = []
    let totalDur = 0

    try {
      for (let i = 0; i < slotCount; i++) {
        const rawOut = join(batchDir, `raw_${i}.mp3`)
        const procRel = `${batchId}/out_${i}.mp3`
        const procOut = join(this.stagingDir, procRel)

        const { bytes } = useFal
          ? await generateFalSfx({
              falKey,
              model: cfg.model || MODELS.falSfx,
              prompt: cfg.prompt,
              durationSec: cfg.durationSec ?? 1.0,
              loop: cfg.loop,
              promptInfluence: cfg.promptInfluence ?? 0.65,
              fetchImpl: this.fetchImpl,
            })
          : await generateLyriaClip({
              apiKey,
              model: cfg.model || MODELS.clip,
              prompt: cfg.prompt,
              fetchImpl: this.fetchImpl,
            })

        writeFileSync(rawOut, bytes)
        const dur = this._processRawForItem(item, rawOut, procOut, cfg)
        rmSync(rawOut, { force: true })
        totalDur += dur
        stagedFiles.push(procRel)
      }
    } catch (err) {
      rmSync(batchDir, { recursive: true, force: true })
      throw err
    }

    const draft = this._createDraftRecord({
      targetId: id,
      action: 'regenerate',
      config: cfg,
      stagedFiles,
      duration: totalDur / stagedFiles.length,
      variationIndex,
      previousVariation: variationIndex === null ? undefined : item.files[variationIndex] ?? null,
      estimatedCostUsd: estimateItemCostUsd({ ...cfg, variations: slotCount }),
      stationId: item.stationId ?? null,
      trackId: item.trackId ?? null,
    })

    this.emit('draft-created', { id, draftId: draft.draftId, action: 'regenerate' })

    if (opts.save === true) {
      const saved = this.saveDraft(draft.draftId)
      return { saved: true, draft, item: saved.item }
    }

    return {
      saved: false,
      draft: this.getItem(id)?.drafts.find((d) => d.draftId === draft.draftId) ?? draft,
      item: this.getItem(id),
    }
  }

  // ── File Upload & Local File Import ───────────────────────────────────────

  importBuffer(rawId: string, { bytes, filename = 'upload.mp3', ...opts }: TakeOptions & { bytes: unknown; filename?: string }): TakeResult {
    const id = this.normalizeItemId(rawId)
    const item = this.getItem(id, { includeWaveform: false })
    if (!item) throw new Error(`Unknown audio item: ${rawId}`)
    if (!Buffer.isBuffer(bytes) || bytes.length < 128) {
      throw new Error('Uploaded audio data is empty or invalid')
    }
    if (bytes.length > MAX_UPLOAD_BYTES) {
      throw new Error(`Uploaded file exceeds ${Math.round(MAX_UPLOAD_BYTES / 1024 / 1024)} MiB limit`)
    }

    const batchId = `upl_${Date.now().toString(36)}_${randomBytes(3).toString('hex')}`
    const batchDir = join(this.stagingDir, batchId)
    mkdirSync(batchDir, { recursive: true })

    const ext = AUDIO_EXTS.has(extname(filename).toLowerCase()) ? extname(filename).toLowerCase() : '.mp3'
    const rawIn = join(batchDir, `input${ext}`)
    const procRel = `${batchId}/out_0.mp3`
    const procOut = join(this.stagingDir, procRel)

    try {
      writeFileSync(rawIn, bytes)
      // Validate decodability with ffprobe first.
      probeDuration(rawIn)
      const dur = this._processRawForItem(item, rawIn, procOut, {
        ...opts,
        // For uploads, default to full duration unless caller explicitly passed durationSec/trimSec
        durationSec: opts.durationSec ?? Math.max(item.durationSec ?? 2, probeDuration(rawIn)),
      })
      rmSync(rawIn, { force: true })

      const variationIndex = opts.variationIndex !== undefined && opts.variationIndex !== null
        ? Math.max(0, Math.round(Number(opts.variationIndex)))
        : null

      const cfg = {
        provider: 'upload',
        model: 'upload',
        originalFilename: basename(filename),
        loop: opts.loop !== undefined ? Boolean(opts.loop) : Boolean(item.loop),
        lufs: opts.lufs !== undefined ? Number(opts.lufs) : item.lufs,
        bitrate: opts.bitrate ?? item.bitrate,
        crossfadeSec: opts.crossfadeSec !== undefined ? Number(opts.crossfadeSec) : (item.kind === 'radio' ? 0 : item.crossfadeSec),
        normalize: opts.normalize !== false,
        prompt: item.prompt,
        bpm: opts.bpm !== undefined ? Number(opts.bpm) : item.bpm,
      }

      const draft = this._createDraftRecord({
        targetId: id,
        action: 'upload',
        config: cfg,
        stagedFiles: [procRel],
        duration: dur,
        variationIndex,
        previousVariation: variationIndex === null ? undefined : item.files[variationIndex] ?? null,
        estimatedCostUsd: 0,
        stationId: item.stationId ?? null,
        trackId: item.trackId ?? null,
      })

      this.emit('draft-created', { id, draftId: draft.draftId, action: 'upload' })

      if (opts.save === true) {
        const saved = this.saveDraft(draft.draftId)
        return { saved: true, draft, item: saved.item }
      }
      return {
        saved: false,
        draft: this.getItem(id)?.drafts.find((d) => d.draftId === draft.draftId) ?? draft,
        item: this.getItem(id),
      }
    } catch (err) {
      rmSync(batchDir, { recursive: true, force: true })
      throw err
    }
  }

  importLocalFile(rawId: string, filePath: string, opts: TakeOptions = {}) {
    if (this.blockPrivateUrls) throw new Error('Server filePath import is disabled in hosted mode; upload bytes instead')
    const abs = resolve(String(filePath))
    if (!existsSync(abs)) throw new Error(`Audio file not found: ${abs}`)
    const bytes = readFileSync(abs)
    return this.importBuffer(rawId, { bytes, filename: basename(abs), ...opts })
  }

  async importFromUrl(rawId: string, url: string, opts: TakeOptions = {}): Promise<TakeResult> {
    const id = this.normalizeItemId(rawId)
    const item = this.getItem(id, { includeWaveform: false })
    if (!item) throw new Error(`Unknown audio item: ${rawId}`)

    const batchId = `url_${Date.now().toString(36)}_${randomBytes(3).toString('hex')}`
    const batchDir = join(this.stagingDir, batchId)
    mkdirSync(batchDir, { recursive: true })

    try {
      const dl = await downloadAudioFromUrl(url, batchDir, { fetchImpl: this.fetchImpl, blockPrivate: this.blockPrivateUrls })
      const procRel = `${batchId}/out_0.mp3`
      const procOut = join(this.stagingDir, procRel)
      const rawDur = probeDuration(dl.filePath)
      const dur = this._processRawForItem(item, dl.filePath, procOut, {
        ...opts,
        durationSec: opts.durationSec ?? Math.max(item.durationSec ?? 2, rawDur),
      })
      rmSync(dl.filePath, { force: true })

      const variationIndex = opts.variationIndex !== undefined && opts.variationIndex !== null
        ? Math.max(0, Math.round(Number(opts.variationIndex)))
        : null

      const cfg = {
        provider: 'url',
        model: 'url',
        sourceUrl: String(url).trim(),
        originalFilename: dl.filename,
        loop: opts.loop !== undefined ? Boolean(opts.loop) : Boolean(item.loop),
        lufs: opts.lufs !== undefined ? Number(opts.lufs) : item.lufs,
        bitrate: opts.bitrate ?? item.bitrate,
        crossfadeSec: opts.crossfadeSec !== undefined ? Number(opts.crossfadeSec) : (item.kind === 'radio' ? 0 : item.crossfadeSec),
        normalize: opts.normalize !== false,
        prompt: item.prompt,
        bpm: opts.bpm !== undefined ? Number(opts.bpm) : item.bpm,
      }

      const draft = this._createDraftRecord({
        targetId: id,
        action: 'url',
        config: cfg,
        stagedFiles: [procRel],
        duration: dur,
        variationIndex,
        previousVariation: variationIndex === null ? undefined : item.files[variationIndex] ?? null,
        estimatedCostUsd: 0,
        stationId: item.stationId ?? null,
        trackId: item.trackId ?? null,
      })

      this.emit('draft-created', { id, draftId: draft.draftId, action: 'url' })

      if (opts.save === true) {
        const saved = this.saveDraft(draft.draftId)
        return { saved: true, draft, item: saved.item }
      }
      return {
        saved: false,
        draft: this.getItem(id)?.drafts.find((d) => d.draftId === draft.draftId) ?? draft,
        item: this.getItem(id),
      }
    } catch (err) {
      rmSync(batchDir, { recursive: true, force: true })
      throw err
    }
  }

  // ── Commit / Discard Staged Drafts ────────────────────────────────────────

  saveDraft(draftId: string) {
    const drafts = this.loadDrafts()
    const idx = drafts.findIndex((d) => d.draftId === draftId)
    if (idx < 0) throw new Error(`Draft not found: ${draftId}`)
    const draft = drafts[idx]

    const item = this.getItem(draft.targetId, { includeWaveform: false })
    if (!item && draft.action !== 'add-track') {
      throw new Error(`Target item no longer exists: ${draft.targetId}`)
    }

    if (item && item.kind === 'sfx') withAudioBankWrite(this.outDir, () => {
      const manifest = this.loadFullManifest()
      const prevFiles = manifest.sfx[item.cue]?.files ?? []
      let finalFiles = [...prevFiles]

      if (draft.variationIndex !== null && draft.variationIndex !== undefined) {
        const index = draft.variationIndex
        if (draft.previousVariation !== undefined && draft.previousVariation !== (prevFiles[index] ?? null)) {
          throw new Error('This variation changed after the draft was made. Preview the current cue and make a new draft.')
        }
        const retained = new Set(prevFiles.filter((_, slot) => slot !== index))
        let slot = index
        let relOut = `sfx/${item.cue}_${slot}.mp3`
        while (retained.has(relOut)) relOut = `sfx/${item.cue}_${++slot}.mp3`
        const dst = join(this.outDir, relOut)
        mkdirSync(dirname(dst), { recursive: true })
        copyFileSync(join(this.stagingDir, draft.files[0]), dst)
        finalFiles.splice(index, 1, relOut)
      } else {
        finalFiles = []
        for (let i = 0; i < draft.files.length; i++) {
          const relOut = `sfx/${item.cue}_${i}.mp3`
          const dst = join(this.outDir, relOut)
          mkdirSync(dirname(dst), { recursive: true })
          copyFileSync(join(this.stagingDir, draft.files[i]), dst)
          finalFiles.push(relOut)
        }
      }

      const avgDur = finalFiles.reduce((acc, f) => acc + probeDuration(join(this.outDir, f)), 0) / Math.max(1, finalFiles.length)
      // Hold loop points belong to the first clip: they stay while an edit leaves that slot alone. A draft of every slot has null, which is not above 0.
      const loop = draft.variationIndex! > 0 ? manifest.sfx[item.cue]?.loop : undefined
      manifest.sfx[item.cue] = {
        files: finalFiles,
        duration: Number(avgDur.toFixed(3)),
        ...(loop ? { loop } : {}),
        source: draft.config.model || draft.config.provider || 'custom',
      }
      replaceAudioManifest(this.outDir, manifest)
      pruneAudioVariations(this.outDir, manifest, prevFiles)
    })
    else if (item && (item.kind === 'bed' || item.kind === 'music')) withAudioBankWrite(this.outDir, () => {
      const manifest = this.loadFullManifest()
      const relOut = `${item.id}.mp3`
      const dst = join(this.outDir, relOut)
      mkdirSync(dirname(dst), { recursive: true })
      copyFileSync(join(this.stagingDir, draft.files[0]), dst)
      const dur = probeDuration(dst)
      const bucket = item.kind === 'bed' ? 'beds' : 'music'
      manifest[bucket][item.cue] = {
        file: relOut,
        duration: Number(dur.toFixed(2)),
        ...(draft.config.bpm ? { bpm: draft.config.bpm } : item.bpm ? { bpm: item.bpm } : {}),
        loop: draft.config.loop !== false,
        source: draft.config.model || draft.config.provider || 'custom',
        sha256: sha256(readFileSync(dst)).slice(0, 16),
      }
      replaceAudioManifest(this.outDir, manifest)
    })
    else if (draft.stationId && draft.trackId) withAudioBankWrite(this.outDir, () => {
      const stations: StationToWrite[] = this.resolveStations()
      const st = stations.find((s) => s.id === draft.stationId)
      if (!st) throw new Error(`Radio station not found: ${draft.stationId}`)
      let tr = st.tracks.find((t) => t.id === draft.trackId)
      const relOut = tr?.file || `radio/${st.id}/${draft.trackId}.mp3`
      const dst = join(this.outDir, relOut)
      mkdirSync(dirname(dst), { recursive: true })
      copyFileSync(join(this.stagingDir, draft.files[0]), dst)
      const dur = probeDuration(dst)
      const digest = sha256(readFileSync(dst)).slice(0, 16)
      const srcLabel = draft.config.model || draft.config.provider || 'custom'

      if (tr) {
        tr.file = relOut
        tr.duration = Number(dur.toFixed(2))
        tr.bpm = draft.config.bpm ?? tr.bpm ?? st.bpm
        tr.loop = draft.config.loop !== false
        tr.source = srcLabel
        tr.sha256 = digest
      } else {
        tr = {
          id: draft.trackId!,
          title: draft.trackTitle || draft.config.title || humanizeCue(draft.trackId!),
          artist: draft.trackArtist ?? draft.config.artist ?? srcLabel,
          file: relOut,
          duration: Number(dur.toFixed(2)),
          bpm: draft.config.bpm ?? st.bpm ?? 110,
          loop: draft.config.loop !== false,
          source: srcLabel,
          sha256: digest,
        }
        st.tracks.push(tr)
      }
      this._writeStations(stations)
    })

    // Persist updated config/provenance into catalog.json.
    const latestStore = this.loadCatalogStore()
    const prevCfg = latestStore.items[draft.targetId] ?? {}
    latestStore.items[draft.targetId] = {
      ...prevCfg,
      ...draft.config,
      updatedAt: new Date().toISOString(),
    }
    this.saveCatalogStore(latestStore)

    // Remove the saved draft & its staging folder.
    this._removeDraftFiles(draft)
    drafts.splice(idx, 1)
    this.saveDrafts(drafts)

    this.emit('draft-saved', { id: draft.targetId, draftId })
    return {
      saved: true,
      draftId,
      targetId: draft.targetId,
      item: this.getItem(draft.targetId),
    }
  }

  discardDraft(draftId: string) {
    const drafts = this.loadDrafts()
    const idx = drafts.findIndex((d) => d.draftId === draftId)
    if (idx < 0) throw new Error(`Draft not found: ${draftId}`)
    const [removed] = drafts.splice(idx, 1)
    this._removeDraftFiles(removed)
    this.saveDrafts(drafts)
    this.emit('draft-discarded', { id: removed.targetId, draftId })
    return { discarded: true, draftId, targetId: removed.targetId }
  }

  saveAllDrafts() {
    // Save the newest draft per targetId (discard older takes for the same target).
    const drafts = this.loadDrafts()
    const latestByTarget = new Map<string, SoundDraft>()
    const stale: SoundDraft[] = []
    for (const d of drafts) {
      if (!latestByTarget.has(d.targetId)) latestByTarget.set(d.targetId, d)
      else stale.push(d)
    }
    const saved = []
    for (const d of latestByTarget.values()) {
      saved.push(this.saveDraft(d.draftId))
    }
    for (const d of stale) {
      if (this.getDraft(d.draftId)) this.discardDraft(d.draftId)
    }
    return { savedCount: saved.length, targetIds: saved.map((s) => s.targetId) }
  }

  _removeDraftFiles(draft: SoundDraft) {
    for (const rel of draft.files ?? []) {
      const folder = dirname(join(this.stagingDir, rel))
      if (folder !== this.stagingDir && folder.startsWith(this.stagingDir)) {
        rmSync(folder, { recursive: true, force: true })
      } else {
        rmSync(join(this.stagingDir, rel), { force: true })
      }
    }
  }

  // ── Radio Station & Playlist Management ───────────────────────────────────

  listRadioStations(): ListedStation[] {
    const drafts = this.loadDrafts()
    return this.resolveStations().map((st) => ({
      ...st,
      totalDuration: Number(st.tracks.reduce((a, t) => a + (t.duration || 0), 0).toFixed(2)),
      tracks: st.tracks.map((tr) => ({
        ...tr,
        url: tr.exists && tr.file ? `/audio/${tr.file}` : null,
        drafts: drafts.filter((d) => d.targetId === tr.itemId),
      })),
      pendingNewTracks: drafts.filter((d) => d.stationId === st.id && d.action === 'add-track'),
    }))
  }

  addRadioStation({ id, name, freq = '101.5', accent = '#6c7bff', subtitle = 'Custom FM Station', bpm = 112 }: StationPatch & { id?: unknown } = {}) {
    const cleanName = String(name ?? '').trim()
    if (!cleanName) throw new Error('Station name is required')
    const slug = assertSlug(id ? String(id).trim().toLowerCase() : slugify(cleanName, 'station'), 'station id')
    if (slug === 'off' || slug === 'youtube' || slug === 'spotify' || slug === 'apple') {
      throw new Error(`Reserved station id "${slug}"`)
    }
    const stations = this.resolveStations()
    if (stations.some((s) => s.id === slug)) {
      throw new Error(`Radio station "${slug}" already exists`)
    }

    const station: RadioStation = {
      id: slug,
      name: cleanName.slice(0, 64),
      freq: String(freq ?? '').trim().slice(0, 12) || '101.5',
      accent: /^#[0-9a-fA-F]{6}$/.test(String(accent)) ? String(accent) : '#6c7bff',
      subtitle: String(subtitle ?? '').trim().slice(0, 120) || 'Custom FM Station',
      bpm: Math.min(220, Math.max(40, Math.round(Number(bpm) || 112))),
      builtin: false,
      tracks: [],
    }
    stations.push(station)
    this._persistStations(stations)
    this.emit('radio-updated', { stationId: slug, action: 'station-added' })
    return this.listRadioStations().find((s) => s.id === slug)
  }

  updateRadioStation(stationId: string, patch: StationPatch = {}) {
    const stations = this.resolveStations()
    const st = stations.find((s) => s.id === stationId)
    if (!st) throw new Error(`Radio station not found: ${stationId}`)

    if (patch.name !== undefined && String(patch.name).trim()) st.name = String(patch.name).trim().slice(0, 64)
    if (patch.freq !== undefined) st.freq = String(patch.freq).trim().slice(0, 12)
    if (patch.accent !== undefined && /^#[0-9a-fA-F]{6}$/.test(String(patch.accent))) st.accent = String(patch.accent)
    if (patch.subtitle !== undefined) st.subtitle = String(patch.subtitle).trim().slice(0, 120)
    if (patch.bpm !== undefined) st.bpm = Math.min(220, Math.max(40, Math.round(Number(patch.bpm) || st.bpm)))

    this._persistStations(stations)
    this.emit('radio-updated', { stationId, action: 'station-updated' })
    return this.listRadioStations().find((s) => s.id === stationId)
  }

  _pruneRadioFiles(stations: StationToWrite[], candidates: readonly string[]) {
    const used = new Set(stations.flatMap((station) => station.tracks.map((track) => track.file)))
    for (const file of candidates) {
      if (file?.startsWith('radio/') && !used.has(file)) rmSync(join(this.outDir, file), { force: true })
    }
  }

  deleteRadioStation(stationId: string, { force = false, deleteFiles = false }: { force?: boolean; deleteFiles?: boolean } = {}) {
    return withAudioBankWrite(this.outDir, () => {
      const stations = this.resolveStations()
      const idx = stations.findIndex((s) => s.id === stationId)
      if (idx < 0) throw new Error(`Radio station not found: ${stationId}`)
      const st = stations[idx]
      if (st.builtin && !force) {
        throw new Error(`"${st.name}" is a built-in station. Pass force: true to delete it, or remove/replace its tracks instead.`)
      }
      stations.splice(idx, 1)
      this._writeStations(stations)
      const prefix = `radio/${stationId}`
      const directory = join(this.outDir, prefix)
      if (deleteFiles && existsSync(directory)) {
        const files = readdirSync(directory, { withFileTypes: true })
          .filter((entry) => entry.isFile() && entry.name.endsWith('.mp3'))
          .map((entry) => `${prefix}/${entry.name}`)
        this._pruneRadioFiles(stations, files)
      }
      this.emit('radio-updated', { stationId, action: 'station-deleted' })
      return { deleted: true, stationId }
    })
  }

  /**
   * Adds a new track to an FM radio station from one of four sources:
   *   - `sourceType: 'generate'` (Lyria 3 Pro / Clip or fal.ai via `prompt`)
   *   - `sourceType: 'upload'` (`bytes` + `filename`, or `filePath`)
   *   - `sourceType: 'url'` (`url`)
   *   - `sourceType: 'existing'` (`sourceId`, e.g. `music/town` or another radio track)
   */
  async addRadioTrack(stationId: string, opts: AddTrackOptions = {}): Promise<AddTrackResult> {
    const stations = this.resolveStations()
    const st = stations.find((s) => s.id === stationId)
    if (!st) throw new Error(`Radio station not found: ${stationId}`)

    const sourceType = opts.sourceType || (opts.prompt ? 'generate' : opts.url ? 'url' : opts.sourceId ? 'existing' : 'upload')
    const rawTitle = String(opts.title ?? '').trim() || (opts.filename ? basename(opts.filename, extname(opts.filename)) : `Track ${st.tracks.length + 1}`)
    let trackId = opts.trackId ? assertSlug(String(opts.trackId).trim().toLowerCase(), 'track id') : slugify(rawTitle, 'track')
    // Ensure uniqueness within this station.
    if (st.tracks.some((t) => t.id === trackId)) {
      trackId = `${trackId}_${randomBytes(2).toString('hex')}`
    }

    const itemId = `radio/${st.id}/${trackId}`
    const bpm = opts.bpm !== undefined ? Math.round(Number(opts.bpm)) : st.bpm
    const lufs = opts.lufs !== undefined ? Number(opts.lufs) : -16
    const bitrate = opts.bitrate || '112k'
    const loop = opts.loop !== undefined ? Boolean(opts.loop) : false
    const crossfadeSec = opts.crossfadeSec !== undefined ? Number(opts.crossfadeSec) : (loop ? 2.5 : 0)
    const normalize = opts.normalize !== false

    const batchId = `trk_${Date.now().toString(36)}_${randomBytes(3).toString('hex')}`
    const batchDir = join(this.stagingDir, batchId)
    mkdirSync(batchDir, { recursive: true })
    const procRel = `${batchId}/out_0.mp3`
    const procOut = join(this.stagingDir, procRel)

    let dur = 0
    let cfg: SoundConfig = {}
    let cost = 0

    try {
      if (sourceType === 'generate') {
        const prompt = String(opts.prompt ?? '').trim()
        if (!prompt) throw new Error('Prompt is required to generate a new radio track')
        const model = opts.model || MODELS.pro
        const useFal = opts.provider === 'fal' || model === MODELS.falSfx || String(model).startsWith('fal-ai/')
        const falKey = useFal ? (opts.falKey || resolveFalKey({ keyFile: this.falKeyFile })) : null
        const apiKey = !useFal ? (opts.apiKey || resolveApiKey({ keyFile: this.keyFile })) : null
        if (useFal && !falKey) throw new Error('Missing fal.ai API key')
        if (!useFal && !apiKey) throw new Error('Missing Gemini API key')

        const rawPath = join(batchDir, 'raw.mp3')
        const { bytes } = useFal
          ? await generateFalSfx({
              falKey,
              model,
              prompt,
              durationSec: Number(opts.durationSec ?? 20),
              loop,
              promptInfluence: Number(opts.promptInfluence ?? 0.6),
              fetchImpl: this.fetchImpl,
            })
          : await generateLyriaClip({ apiKey, model, prompt, fetchImpl: this.fetchImpl })

        writeFileSync(rawPath, bytes)
        dur = loop && crossfadeSec > 0
          ? processLoopTrack(rawPath, procOut, { lufs, bitrate, crossfadeSec })
          : processCleanTrack(rawPath, procOut, { lufs, bitrate, normalize })
        rmSync(rawPath, { force: true })
        cfg = {
          title: rawTitle,
          artist: opts.artist ?? (useFal ? 'fal.ai Audio' : 'Google AI (Lyria 3)'),
          provider: useFal ? 'fal' : 'gemini',
          model,
          prompt,
          bpm,
          lufs,
          bitrate,
          loop,
          crossfadeSec,
          durationSec: Number(dur.toFixed(2)),
        }
        cost = estimateItemCostUsd({ provider: cfg.provider, model, durationSec: opts.durationSec ?? 20, variations: 1 })
      } else if (sourceType === 'url') {
        const dl = await downloadAudioFromUrl(opts.url, batchDir, { fetchImpl: this.fetchImpl, blockPrivate: this.blockPrivateUrls })
        dur = loop && crossfadeSec > 0
          ? processLoopTrack(dl.filePath, procOut, { lufs, bitrate, crossfadeSec })
          : processCleanTrack(dl.filePath, procOut, { lufs, bitrate, normalize })
        rmSync(dl.filePath, { force: true })
        cfg = {
          title: rawTitle,
          artist: opts.artist ?? 'Imported URL',
          provider: 'url',
          model: 'url',
          sourceUrl: String(opts.url).trim(),
          originalFilename: dl.filename,
          prompt: '',
          bpm,
          lufs,
          bitrate,
          loop,
          crossfadeSec,
          durationSec: Number(dur.toFixed(2)),
        }
      } else if (sourceType === 'existing') {
        const srcItem = this.getItem(opts.sourceId, { includeWaveform: false })
        if (!srcItem || !srcItem.files.length) throw new Error(`Source audio item not found or has no file: ${opts.sourceId}`)
        const srcAbs = join(this.outDir, srcItem.files[0])
        copyFileSync(srcAbs, procOut)
        dur = probeDuration(procOut)
        cfg = {
          title: opts.title?.trim() || srcItem.title,
          artist: opts.artist ?? srcItem.artist ?? srcItem.source,
          provider: srcItem.provider,
          model: srcItem.model,
          prompt: srcItem.prompt,
          bpm: opts.bpm ?? srcItem.bpm ?? bpm,
          lufs: srcItem.lufs ?? lufs,
          bitrate: srcItem.bitrate ?? bitrate,
          loop: srcItem.loop,
          crossfadeSec: srcItem.crossfadeSec ?? 0,
          durationSec: Number(dur.toFixed(2)),
        }
      } else {
        // upload (filePath or Buffer bytes)
        let bytes = opts.bytes
        let filename = opts.filename || 'track.mp3'
        if (!bytes && opts.filePath) {
          if (this.blockPrivateUrls) throw new Error('Server filePath import is disabled in hosted mode; upload bytes instead')
          const abs = resolve(String(opts.filePath))
          if (!existsSync(abs)) throw new Error(`Audio file not found: ${abs}`)
          bytes = readFileSync(abs)
          filename = basename(abs)
        }
        if (!Buffer.isBuffer(bytes) || bytes.length < 128) throw new Error('Uploaded audio file is empty or missing')
        const ext = AUDIO_EXTS.has(extname(filename).toLowerCase()) ? extname(filename).toLowerCase() : '.mp3'
        const rawIn = join(batchDir, `upload${ext}`)
        writeFileSync(rawIn, bytes)
        probeDuration(rawIn)
        dur = loop && crossfadeSec > 0
          ? processLoopTrack(rawIn, procOut, { lufs, bitrate, crossfadeSec })
          : processCleanTrack(rawIn, procOut, { lufs, bitrate, normalize })
        rmSync(rawIn, { force: true })
        cfg = {
          title: rawTitle,
          artist: opts.artist ?? 'Uploaded Track',
          provider: 'upload',
          model: 'upload',
          originalFilename: basename(filename),
          prompt: '',
          bpm,
          lufs,
          bitrate,
          loop,
          crossfadeSec,
          durationSec: Number(dur.toFixed(2)),
        }
      }
    } catch (err) {
      rmSync(batchDir, { recursive: true, force: true })
      throw err
    }

    const draft = this._createDraftRecord({
      targetId: itemId,
      action: 'add-track',
      config: cfg,
      stagedFiles: [procRel],
      duration: dur,
      estimatedCostUsd: cost,
      stationId: st.id,
      trackId,
      trackTitle: cfg.title,
      trackArtist: cfg.artist,
    })

    this.emit('draft-created', { id: itemId, draftId: draft.draftId, stationId: st.id, action: 'add-track' })

    // Default for addRadioTrack: save immediately unless opts.save === false
    if (opts.save !== false) {
      const saved = this.saveDraft(draft.draftId)
      return {
        saved: true,
        station: this.listRadioStations().find((s) => s.id === st.id),
        trackId,
        item: saved.item,
      }
    }

    return {
      saved: false,
      draft,
      station: this.listRadioStations().find((s) => s.id === st.id),
      trackId,
    }
  }

  removeRadioTrack(stationId: string, trackId: string, { deleteFile = false }: { deleteFile?: boolean } = {}) {
    return withAudioBankWrite(this.outDir, () => {
      const stations = this.resolveStations()
      const st = stations.find((s) => s.id === stationId)
      if (!st) throw new Error(`Radio station not found: ${stationId}`)
      const idx = st.tracks.findIndex((t) => t.id === trackId || t.itemId === trackId)
      if (idx < 0) throw new Error(`Track "${trackId}" not found on station "${stationId}"`)
      const [removed] = st.tracks.splice(idx, 1)

      this._writeStations(stations)
      if (deleteFile) this._pruneRadioFiles(stations, [removed.file])
      this.emit('radio-updated', { stationId, trackId: removed.id, action: 'track-removed' })
      return {
        removed: true,
        stationId,
        trackId: removed.id,
        station: this.listRadioStations().find((s) => s.id === stationId),
      }
    })
  }

  /** Puts the tracks in the order of `trackIds`. An id that the station does not have is passed over. */
  reorderRadioTracks(stationId: string, trackIds: string[]) {
    if (!Array.isArray(trackIds)) throw new Error('trackIds must be an array')
    const stations = this.resolveStations()
    const st = stations.find((s) => s.id === stationId)
    if (!st) throw new Error(`Radio station not found: ${stationId}`)

    const byId = new Map(st.tracks.map((t) => [t.id, t]))
    const next: RadioTrack[] = []
    for (const tid of trackIds) {
      const found = byId.get(tid)
      if (found) {
        next.push(found)
        byId.delete(tid)
      }
    }
    // Preserve any tracks not explicitly listed at the end so nothing is accidentally lost.
    for (const leftover of byId.values()) next.push(leftover)
    st.tracks = next
    this._persistStations(stations)
    this.emit('radio-updated', { stationId, action: 'tracks-reordered' })
    return this.listRadioStations().find((s) => s.id === stationId)
  }

  /** Produces a sanitized read-only snapshot (no drafts, no local paths, no key flags) for static edge fallback. */
  exportPublicSnapshot({ includeWaveforms = true }: { includeWaveforms?: boolean } = {}): PublicSnapshot {
    const items = this.listItems().map((it) => sanitizeItemForPublic(it))
    const stations = this.listRadioStations().map((st) => sanitizeStationForPublic(st))
    const status = sanitizeStatusForPublic(this.getStatus())
    const details: Record<string, PublicSound> = {}
    for (const item of items) {
      const full = this.getItem(item.id, { includeWaveform: includeWaveforms })
      if (full) details[item.id] = sanitizeItemForPublic(full)
    }
    return {
      version: 1,
      generatedAt: new Date().toISOString(),
      status,
      items,
      stations,
      drafts: [],
      details,
    }
  }
}

/** Strips internal filesystem paths, key availability, and draft counts for unauthenticated public listeners. */
export function sanitizeStatusForPublic(status: LibraryStatus | null | undefined, auth: AudioAuth | null = null): LibraryStatus {
  return {
    counts: {
      total: status?.counts?.total ?? 0,
      sfx: status?.counts?.sfx ?? 0,
      beds: status?.counts?.beds ?? 0,
      music: status?.counts?.music ?? 0,
      radioTracks: status?.counts?.radioTracks ?? 0,
      radioStations: status?.counts?.radioStations ?? 0,
      drafts: 0,
    },
    providers: {
      falKeyPresent: false,
      geminiKeyPresent: false,
    },
    tools: {
      ffmpeg: false,
      ffprobe: false,
      ytDlp: false,
    },
    ...(auth ? { auth } : {}),
  }
}

/** Strips unpublished drafts and local filesystem paths from an item before sending to public listeners. */
export function sanitizeItemForPublic(item: SoundItem | SoundDetail): PublicSound
export function sanitizeItemForPublic(item: SoundItem | SoundDetail | null | undefined): PublicSound | null
export function sanitizeItemForPublic(item: (SoundItem & { fileDetails?: AudioFileDetail[] }) | null | undefined): PublicSound | null {
  if (!item) return null
  const out: PublicSound = {
    ...item,
    hasDraft: false,
    draftCount: 0,
  }
  if (Array.isArray(item.drafts)) out.drafts = []
  if (Array.isArray(item.fileDetails)) {
    out.fileDetails = item.fileDetails.map(({ absPath: _omit, ...rest }) => rest)
  }
  return out
}

/** Strips unpublished drafts and staged pending tracks from a radio station for public listeners. */
export function sanitizeStationForPublic(station: ListedStation): ListedStation
export function sanitizeStationForPublic(station: ListedStation | null | undefined): ListedStation | null
export function sanitizeStationForPublic(station: ListedStation | null | undefined): ListedStation | null {
  if (!station) return null
  return {
    ...station,
    pendingNewTracks: [],
    tracks: Array.isArray(station.tracks)
      ? station.tracks.map((tr) => ({
          ...tr,
          drafts: [],
        }))
      : [],
  }
}
