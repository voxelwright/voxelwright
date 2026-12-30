#!/usr/bin/env node
// Offline Google AI (Lyria 3 via Gemini Interactions API) audio generator & Flow Music export importer.
//
// Usage:
//   node engine/sound/generate-ai-audio.ts --dry-run
//   node engine/sound/generate-ai-audio.ts [--only music,radio,beds,sfx] [--id music/town,radio/baydrive]
//                                           [--model lyria-3-clip-preview] [--key-file /path/to/key]
//                                           [--out engine/page/sound/ai] [--force]
//   node engine/sound/generate-ai-audio.ts --import /path/to/flow-music-exports [--out engine/page/sound/ai]
//
// Auth lookup (never prints or writes keys):
//   1. --key-file <path>
//   2. GEMINI_API_KEY or GOOGLE_API_KEY env var
//   3. OS keyring service `village-gemini` (macOS Keychain, or Linux Secret Service via `secret-tool`)

import { pruneAudioVariations, publishAudioImports, readAudioManifest, replaceAudioManifest, withAudioBankWrite } from './bank-write.ts'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, extname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  ALL_CATALOG_ITEMS,
  ALL_FAL_ITEMS,
  BED_ITEMS,
  FAL_SFX_ITEMS,
  MODELS,
  MUSIC_ITEMS,
  RADIO_ITEMS,
  SFX_SOURCES,
  estimateCostUsd,
} from './ai-catalog.ts'
import type { SoundManifest } from './packs/extract.ts'

/** A cue sliced out of one generated clip. */
export interface CatalogSlice { cue: string; dur: number; variations?: number }
interface ItemSettings {
  id: string; prompt: string; model: string; provider?: string; lufs?: number; bitrate?: string; trimSec?: number
  crossfadeSec?: number; bpm?: number; loop?: boolean; durationSec?: number; variations?: number; promptInfluence?: number
}
/** An item of ai-catalog.ts: a cue of its own kind, or a clip that several SFX cues are sliced from. */
export type CatalogItem = ItemSettings & ({ kind: string; cue: string; slices?: undefined } | { kind?: undefined; cue?: undefined; slices: CatalogSlice[] })
type LoopItem = CatalogItem & { kind: 'music' | 'radio' | 'bed'; cue: string; lufs: number; bitrate: string }
export type ImportMatch =
  | { type: LoopItem['kind']; item: LoopItem }
  | { type: 'sfx'; cue: string; slice: CatalogSlice; variationIndex: number }

/** An audio part of an answer of the Interactions API, in either spelling. */
interface AudioBlock { type?: string; mime_type?: string; mimeType?: string; data?: string; content?: AudioBlock[] }
interface InlineData { data?: string; mimeType?: string; mime_type?: string }
/** The parts of an answer that are read here. Each use checks that the part is there. */
export interface Interaction {
  output_audio?: AudioBlock
  outputs?: (AudioBlock | null)[]
  steps?: ({ content?: AudioBlock[] } | null)[]
  candidates?: ({ content?: { parts?: ({ inlineData?: InlineData; inline_data?: InlineData } | null)[] } } | null)[]
}

export interface FalSfxRequest { falKey: string | null; model?: string; prompt: string; durationSec?: number; loop?: boolean; promptInfluence?: number; fetchImpl?: typeof fetch; maxAttempts?: number }
export interface LyriaRequest { apiKey: string | null; model: string; prompt: string; fetchImpl?: typeof fetch; maxAttempts?: number }
export interface GenerateOptions {
  items?: CatalogItem[]; outDir?: string; rawDir?: string; apiKey?: string | null; falKey?: string | null
  modelOverride?: string | null; force?: boolean; dryRun?: boolean; concurrency?: number; fetchImpl?: typeof fetch
}
export interface KeySource { keyFile?: string | null; env?: NodeJS.ProcessEnv }

const here = dirname(fileURLToPath(import.meta.url))
const engineRoot = dirname(here)
const DEFAULT_OUT = join(engineRoot, 'page', 'sound', 'ai')
const DEFAULT_RAW = join(homedir(), '.village', 'engine', 'sound', 'ai-raw')
const INTERACTIONS_URL = 'https://generativelanguage.googleapis.com/v1beta/interactions'
const FAL_RUN_BASE = 'https://fal.run'
const AUDIO_EXTS = new Set(['.mp3', '.wav', '.m4a', '.ogg', '.flac', '.aac', '.webm'])

const sha256 = (buf: NonSharedBuffer | string) => createHash('sha256').update(buf).digest('hex')

/**
 * Reads a secret from the OS keyring: macOS login Keychain (`security`) or, on Linux, the
 * Secret Service / GNOME Keyring (`secret-tool lookup service <name>`). Returns null if absent.
 */
export function readKeyringSecret(service: string) {
  const cmd: [string, string[]] | null = process.platform === 'darwin'
    ? ['security', ['find-generic-password', '-s', service, '-w']]
    : process.platform === 'linux'
      ? ['secret-tool', ['lookup', 'service', service]]
      : null
  if (!cmd) return null
  try {
    const value = execFileSync(cmd[0], cmd[1], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 }).trim()
    return value || null
  } catch {
    // No keyring entry, or no keyring tool on this machine.
    return null
  }
}

/** Reads the Gemini API key without ever printing or persisting it. */
export function resolveApiKey({ keyFile = null, env = process.env }: KeySource = {}) {
  if (keyFile) {
    const raw = readFileSync(keyFile, 'utf8').trim()
    if (raw) return raw
  }
  if (env.GEMINI_API_KEY?.trim()) return env.GEMINI_API_KEY.trim()
  if (env.GOOGLE_API_KEY?.trim()) return env.GOOGLE_API_KEY.trim()
  return readKeyringSecret('village-gemini')
}

/** Reads the fal.ai API key (`FAL_KEY` or OS keyring `village-fal`: macOS Keychain or Linux `secret-tool`), never printing or persisting it. */
export function resolveFalKey({ keyFile = null, env = process.env }: KeySource = {}) {
  if (keyFile) {
    const raw = readFileSync(keyFile, 'utf8').trim()
    if (raw) return raw
  }
  if (env.FAL_KEY?.trim()) return env.FAL_KEY.trim()
  return readKeyringSecret('village-fal')
}

/**
 * Calls fal.ai ElevenLabs Sound Effects (`fal-ai/elevenlabs/sound-effects/v3` or `v2`) via sync `fal.run`
 * and downloads the returned MP3 bytes. Sends `X-Fal-Store-IO: 0` per `.agents/skills/fal-model-api`.
 */
export async function generateFalSfx({
  falKey,
  model = MODELS.falSfx,
  prompt,
  durationSec = 1.0,
  loop = false,
  promptInfluence = 0.6,
  fetchImpl = fetch,
  maxAttempts = 4,
}: FalSfxRequest) {
  if (!falKey) throw new Error('missing fal.ai API key (set FAL_KEY or add Keychain item village-fal)')
  const url = `${FAL_RUN_BASE}/${model}`
  let lastError: Error | null = null

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const body = {
      text: prompt,
      duration_seconds: Math.min(30, Math.max(0.5, Number(durationSec) || 1.0)),
      prompt_influence: Math.min(1, Math.max(0, Number(promptInfluence) || 0.5)),
      loop: !!loop,
      output_format: 'mp3_44100_128',
    }
    const res = await fetchImpl(url, {
      method: 'POST',
      headers: {
        Authorization: `Key ${falKey}`,
        'Content-Type': 'application/json',
        'X-Fal-Store-IO': '0',
      },
      body: JSON.stringify(body),
    })

    if (res.ok) {
      // fal.ai's answer: the address is looked for below.
      const json = await res.json() as { audio?: { url?: string }; audio_file?: { url?: string } } | null
      const audioUrl = json?.audio?.url || json?.audio_file?.url
      if (!audioUrl) {
        throw new Error(`fal.ai SFX response missing audio.url (keys: ${Object.keys(json || {}).join(', ')})`)
      }
      if (audioUrl.startsWith('data:')) {
        const b64 = audioUrl.slice(audioUrl.indexOf(',') + 1)
        return { bytes: Buffer.from(b64, 'base64'), mimeType: 'audio/mpeg' }
      }
      const dl = await fetchImpl(audioUrl)
      if (!dl.ok) throw new Error(`fal.ai audio download failed (HTTP ${dl.status})`)
      const bytes = Buffer.from(await dl.arrayBuffer())
      if (bytes.length < 256) throw new Error(`fal.ai audio file unexpectedly small (${bytes.length} bytes)`)
      return { bytes, mimeType: dl.headers.get('content-type') || 'audio/mpeg' }
    }

    const errText = await res.text().catch(() => '')
    const concise = errText.replace(/\s+/g, ' ').slice(0, 280)
    if ((res.status === 429 || res.status >= 500 || res.headers.get('x-fal-needs-retry') === '1') && attempt < maxAttempts) {
      const delayMs = 1200 * 2 ** (attempt - 1)
      await new Promise((r) => setTimeout(r, delayMs))
      lastError = new Error(`HTTP ${res.status}: ${concise}`)
      continue
    }
    throw new Error(`fal.ai SFX API failed (HTTP ${res.status}): ${concise}`)
  }

  throw lastError ?? new Error('fal.ai SFX API failed after retries')
}

/**
 * Post-processes a dedicated one-shot SFX clip from fal.ai: strips leading silence for instant <5ms impact
 * latency, applies a click-free fade-in/out and peak limiter, and encodes to compact 44.1 kHz stereo MP3.
 */
export function processFalSfx(inputPath: string, outputPath: string, { maxDurSec = 2.5, loop = false, bitrate = '80k' }: { maxDurSec?: number; loop?: boolean; bitrate?: string } = {}) {
  mkdirSync(dirname(outputPath), { recursive: true })
  if (loop) {
    return processLoopTrack(inputPath, outputPath, { lufs: -20, bitrate, crossfadeSec: 0.3 })
  }
  // Step 1: trim leading silence into a temp WAV so we can measure exact post-trim duration for clean fade-out.
  const tmpWav = `${outputPath}.trim.wav`
  try {
    execFileSync(
      'ffmpeg',
      [
        '-y', '-v', 'error', '-i', inputPath,
        '-af', `highpass=f=24,silenceremove=start_periods=1:start_threshold=-38dB:start_silence=0.004`,
        '-t', Math.max(0.25, maxDurSec + 0.25).toFixed(3),
        '-ac', '2', '-ar', '44100', tmpWav,
      ],
      { stdio: 'pipe' },
    )
    let dur = 0
    try { dur = probeDuration(tmpWav) } catch { dur = 0 }
    const src = dur >= 0.08 ? tmpWav : inputPath
    const actualDur = Math.min(Math.max(0.1, dur >= 0.08 ? dur : probeDuration(inputPath)), Math.max(0.3, maxDurSec + 0.15))
    const fadeIn = Math.min(0.003, actualDur * 0.05)
    const fadeOut = Math.min(0.08, Math.max(0.015, actualDur * 0.16))
    const fadeOutStart = Math.max(0, actualDur - fadeOut)
    execFileSync(
      'ffmpeg',
      [
        '-y', '-v', 'error', '-i', src,
        '-t', actualDur.toFixed(3),
        '-af', `afade=t=in:st=0:d=${fadeIn.toFixed(4)},afade=t=out:st=${fadeOutStart.toFixed(4)}:d=${fadeOut.toFixed(4)},loudnorm=I=-16:TP=-1.5:LRA=11,alimiter=limit=0.85:attack=1:release=30`,
        '-ac', '2', '-ar', '44100', '-c:a', 'libmp3lame', '-b:a', bitrate,
        outputPath,
      ],
      { stdio: 'pipe' },
    )
    return probeDuration(outputPath)
  } finally {
    rmSync(tmpWav, { force: true })
  }
}

/**
 * Defensively extracts base64-encoded audio bytes from any Gemini Interactions API response shape
 * (`output_audio`, `outputs[]`, `steps[].content[]`, or fallback `candidates[].content.parts[]`).
 */
export function extractAudioFromInteraction(payload: Interaction | null | undefined) {
  if (!payload || typeof payload !== 'object') return null

  const asResult = (data: unknown, mime: unknown) => {
    if (typeof data !== 'string' || !data.length) return null
    return {
      bytes: Buffer.from(data, 'base64'),
      mimeType: typeof mime === 'string' && mime ? mime : 'audio/mp3',
    }
  }

  // 1. Direct `output_audio` object (SDK / flat REST form)
  if (payload.output_audio?.data) {
    return asResult(payload.output_audio.data, payload.output_audio.mime_type || payload.output_audio.mimeType)
  }

  // 2. `outputs` array (Interactions API v1beta)
  if (Array.isArray(payload.outputs)) {
    for (const out of payload.outputs) {
      if (!out || typeof out !== 'object') continue
      if ((out.type === 'audio' || String(out.mime_type || out.mimeType || '').startsWith('audio/')) && out.data) {
        return asResult(out.data, out.mime_type || out.mimeType)
      }
      if (Array.isArray(out.content)) {
        for (const c of out.content) {
          if ((c?.type === 'audio' || String(c?.mime_type || c?.mimeType || '').startsWith('audio/')) && c.data) {
            return asResult(c.data, c.mime_type || c.mimeType)
          }
        }
      }
    }
  }

  // 3. `steps[].content[]` array (multi-step Interactions response)
  if (Array.isArray(payload.steps)) {
    for (const step of payload.steps) {
      if (!Array.isArray(step?.content)) continue
      for (const block of step.content) {
        if ((block?.type === 'audio' || String(block?.mime_type || block?.mimeType || '').startsWith('audio/')) && block.data) {
          return asResult(block.data, block.mime_type || block.mimeType)
        }
      }
    }
  }

  // 4. Fallback `candidates[].content.parts[].inlineData`
  if (Array.isArray(payload.candidates)) {
    for (const cand of payload.candidates) {
      for (const part of cand?.content?.parts ?? []) {
        const inline = part?.inlineData || part?.inline_data
        if (inline?.data && String(inline.mimeType || inline.mime_type || '').startsWith('audio/')) {
          return asResult(inline.data, inline.mimeType || inline.mime_type)
        }
      }
    }
  }

  return null
}

/** Calls the official Gemini Interactions API (`lyria-3-clip-preview` / `lyria-3-pro-preview` / `lyria-3.5`). */
export async function generateLyriaClip({ apiKey, model, prompt, fetchImpl = fetch, maxAttempts = 4 }: LyriaRequest) {
  if (!apiKey) throw new Error('missing Gemini API key (pass --key-file, set GEMINI_API_KEY, or add Keychain item village-gemini)')
  let useRevisionHeader = true
  let lastError: Error | null = null

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'x-goog-api-key': apiKey,
    }
    if (useRevisionHeader) headers['Api-Revision'] = '2026-05-20'

    const res = await fetchImpl(INTERACTIONS_URL, {
      method: 'POST',
      headers,
      body: JSON.stringify({ model, input: prompt }),
    })

    if (res.ok) {
      // The service's answer, taken to be an interaction: the audio is looked for in it.
      const json = await res.json() as Interaction | null
      const extracted = extractAudioFromInteraction(json)
      if (!extracted || extracted.bytes.length < 256) {
        throw new Error(`Lyria response contained no audio payload (keys: ${Object.keys(json || {}).join(', ')})`)
      }
      return extracted
    }

    const errText = await res.text().catch(() => '')
    const concise = errText.replace(/\s+/g, ' ').slice(0, 280)

    // Retry immediately once without Api-Revision if that header was rejected.
    if (res.status === 400 && useRevisionHeader && /api-revision|revision/i.test(concise)) {
      useRevisionHeader = false
      continue
    }

    // Fail fast on zero-quota Free Tier errors instead of retrying fruitlessly.
    if (res.status === 429 && /limit:\s*0|free tier/i.test(concise)) {
      throw new Error(`Gemini Interactions API failed (HTTP 429 — Lyria 3 requires Paid Tier billing on your AI Studio project): ${concise}`)
    }

    // Retry transient rate limits and 5xx errors with exponential backoff.
    if ((res.status === 429 || res.status >= 500) && attempt < maxAttempts) {
      const delayMs = 1500 * 2 ** (attempt - 1)
      await new Promise((r) => setTimeout(r, delayMs))
      lastError = new Error(`HTTP ${res.status}: ${concise}`)
      continue
    }

    throw new Error(`Gemini Interactions API failed (HTTP ${res.status}): ${concise}`)
  }

  throw lastError ?? new Error('Gemini Interactions API failed after retries')
}

/** Probes media duration (seconds) via ffprobe. */
export function probeDuration(filePath: string) {
  const out = execFileSync(
    'ffprobe',
    ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=noprint_wrappers=1:nokey=1', filePath],
    { encoding: 'utf8' },
  ).trim()
  const sec = Number.parseFloat(out)
  if (!Number.isFinite(sec) || sec <= 0) throw new Error(`ffprobe returned invalid duration for ${filePath}: "${out}"`)
  return sec
}

/**
 * Processes a raw music, radio, or ambient bed file into a loudness-normalized, seamlessly crossfade-looped MP3.
 */
export function processLoopTrack(inputPath: string, outputPath: string, { lufs = -18, bitrate = '96k', trimSec = 0, crossfadeSec = 2.0 }: { lufs?: number; bitrate?: string; crossfadeSec?: number; trimSec?: number } = {}) {
  mkdirSync(dirname(outputPath), { recursive: true })
  const rawDur = probeDuration(inputPath)
  const cf = Math.min(crossfadeSec, Math.max(0.15, rawDur * 0.22))
  const startOffset = rawDur > (trimSec || 12) + cf + 2.0 ? 0.6 : 0
  const usable = rawDur - startOffset
  const targetLen = trimSec > 0 ? Math.min(trimSec + cf, usable) : usable
  const bodyLen = Math.max(0.5, targetLen - cf)

  // Seamless loop construction:
  //   A = [startOffset + cf .. startOffset + bodyLen + cf]  (length = bodyLen)
  //   B = [startOffset .. startOffset + cf]                 (length = cf)
  // Wait — even simpler and phase-continuous:
  //   head = [startOffset .. startOffset + cf]
  //   mid  = [startOffset + cf .. startOffset + bodyLen]
  //   tail = [startOffset + bodyLen .. startOffset + bodyLen + cf]
  //   loop = concat(crossfade(tail -> head over cf), mid)
  // Because `tail` was originally right after `mid`, wrapping from the end of `mid` into `tail` is sample-exact,
  // and `tail` crossfades smoothly into `head`, which leads sample-exact into `mid`!
  const filters: string[] = []
  if (bodyLen > cf + 0.4) {
    const t0 = startOffset.toFixed(3)
    const t1 = (startOffset + cf).toFixed(3)
    const t2 = (startOffset + bodyLen).toFixed(3)
    const t3 = (startOffset + bodyLen + cf).toFixed(3)
    const cfStr = cf.toFixed(3)
    filters.push(
      `[0:a]loudnorm=I=${lufs}:TP=-1.5:LRA=11,aresample=44100,asplit=3[s_head][s_mid][s_tail]`,
      `[s_head]atrim=start=${t0}:end=${t1},asetpts=PTS-STARTPTS[head]`,
      `[s_mid]atrim=start=${t1}:end=${t2},asetpts=PTS-STARTPTS[mid]`,
      `[s_tail]atrim=start=${t2}:end=${t3},asetpts=PTS-STARTPTS[tail]`,
      `[tail][head]acrossfade=d=${cfStr}:c1=tri:c2=tri[seam]`,
      `[seam][mid]concat=n=2:v=0:a=1,alimiter=limit=0.88:attack=2:release=50[out]`,
    )
    execFileSync(
      'ffmpeg',
      [
        '-y', '-v', 'error', '-i', inputPath,
        '-filter_complex', filters.join(';'),
        '-map', '[out]',
        '-ac', '2', '-ar', '44100', '-c:a', 'libmp3lame', '-b:a', bitrate,
        outputPath,
      ],
      { stdio: 'pipe' },
    )
  } else {
    execFileSync(
      'ffmpeg',
      [
        '-y', '-v', 'error', '-i', inputPath,
        '-af', `loudnorm=I=${lufs}:TP=-1.5:LRA=11,aresample=44100,alimiter=limit=0.88:attack=2:release=50`,
        '-ac', '2', '-ar', '44100', '-c:a', 'libmp3lame', '-b:a', bitrate,
        outputPath,
      ],
      { stdio: 'pipe' },
    )
  }

  return probeDuration(outputPath)
}

/**
 * Finds `count` non-overlapping high-energy onset start times (seconds) in an audio file for SFX slicing.
 * Decodes mono 16 kHz PCM in memory, computes 20 ms RMS frames, and picks top onset peaks with minimum spacing.
 */
export function findOnsetWindows(inputPath: string, count: number, windowDurSec = 0.5) {
  const sr = 16000
  const pcm = execFileSync(
    'ffmpeg',
    ['-v', 'error', '-i', inputPath, '-ac', '1', '-ar', String(sr), '-f', 's16le', 'pipe:1'],
    { maxBuffer: 32 * 1024 * 1024 },
  )
  const samples = new Int16Array(pcm.buffer, pcm.byteOffset, pcm.byteLength >> 1)
  const totalSec = samples.length / sr
  if (totalSec <= windowDurSec * 1.1 || count <= 0) {
    return Array.from({ length: Math.max(1, count) }, () => 0)
  }

  const hop = Math.round(sr * 0.02) // 20 ms
  const frames = Math.floor(samples.length / hop)
  const rms = new Float32Array(frames)
  for (let f = 0; f < frames; f++) {
    let sum = 0
    const off = f * hop
    for (let i = 0; i < hop; i++) {
      const v = samples[off + i] / 32768
      sum += v * v
    }
    rms[f] = Math.sqrt(sum / hop)
  }

  // Onset score = positive jump in RMS + energy level, avoiding the very end of the file.
  const maxStartFrame = Math.max(1, frames - Math.ceil((windowDurSec * sr) / hop))
  const candidates: { frame: number; score: number }[] = []
  for (let f = 1; f < maxStartFrame; f++) {
    const flux = Math.max(0, rms[f] - rms[f - 1])
    const score = flux * 2.2 + rms[f] * 0.65
    if (score > 0.008) candidates.push({ frame: f, score })
  }
  candidates.sort((a, b) => b.score - a.score)

  const minGapFrames = Math.max(1, Math.round((Math.max(windowDurSec * 0.85, 0.35) * sr) / hop))
  const chosen: number[] = []
  for (const cand of candidates) {
    if (chosen.length >= count) break
    if (chosen.every((f) => Math.abs(f - cand.frame) >= minGapFrames)) {
      // Back up 1 frame (20 ms) so attack transient is preserved cleanly.
      chosen.push(Math.max(0, cand.frame - 1))
    }
  }

  // Fill any remaining requested windows by cycling detected onset peaks (with subtle offset) before falling back to even spacing.
  const maxStartSec = Math.max(0, totalSec - windowDurSec)
  const detected = chosen.map((f) => Math.min(maxStartSec, (f * hop) / sr)).sort((a, b) => a - b)
  const times = [...detected]
  while (times.length < count) {
    const idx = times.length
    if (detected.length > 0) {
      times.push(detected[idx % detected.length])
    } else {
      const frac = count === 1 ? 0.1 : idx / Math.max(1, count - 1)
      times.push(Math.min(maxStartSec, frac * maxStartSec))
    }
  }
  return times
}

/** Slices a single SFX one-shot window from `inputPath`, applies click-free fades and peak normalization. */
export function sliceSfxWindow(inputPath: string, outputPath: string, startSec: number, durSec: number, { bitrate = '80k' } = {}) {
  mkdirSync(dirname(outputPath), { recursive: true })
  const totalDur = probeDuration(inputPath)
  const actualStart = Math.max(0, Math.min(startSec, Math.max(0, totalDur - 0.08)))
  const actualDur = Math.max(0.08, Math.min(durSec, totalDur - actualStart))
  const fadeIn = Math.min(0.004, actualDur * 0.1)
  const fadeOut = Math.min(0.09, Math.max(0.018, actualDur * 0.22))
  const fadeOutStart = Math.max(0, actualDur - fadeOut)

  execFileSync(
    'ffmpeg',
    [
      '-y', '-v', 'error',
      '-ss', actualStart.toFixed(3),
      '-t', actualDur.toFixed(3),
      '-i', inputPath,
      '-af',
      `highpass=f=24,afade=t=in:st=0:d=${fadeIn.toFixed(4)},afade=t=out:st=${fadeOutStart.toFixed(4)}:d=${fadeOut.toFixed(4)},dynaudnorm=f=150:g=7:p=0.72:m=6,alimiter=limit=0.85:attack=1:release=30`,
      '-ac', '2', '-ar', '44100', '-c:a', 'libmp3lame', '-b:a', bitrate,
      outputPath,
    ],
    { stdio: 'pipe' },
  )
  return probeDuration(outputPath)
}

/** Matches an exported Flow Music (or custom) audio file path to a catalog entry. */
export function matchImportFile(relPath: string): ImportMatch | null {
  const norm = relPath.split(sep).join('/').toLowerCase()
  const ext = extname(norm)
  if (!AUDIO_EXTS.has(ext)) return null
  const noExt = norm.slice(0, -ext.length)
  const base = basename(noExt)

  // The three lists of looping tracks in the catalogue.
  for (const item of [...MUSIC_ITEMS, ...RADIO_ITEMS, ...BED_ITEMS] as LoopItem[]) {
    if (noExt === item.id || base === item.cue || base === `${item.kind}_${item.cue}` || base === `${item.kind}-${item.cue}`) {
      return { type: item.kind, item }
    }
  }
  for (const src of SFX_SOURCES) {
    for (const sl of src.slices) {
      const m = new RegExp(`^(?:sfx/)?${sl.cue}(?:[_-](\\d+))?$`).exec(noExt) || new RegExp(`^${sl.cue}(?:[_-](\\d+))?$`).exec(base)
      if (m) {
        return { type: 'sfx', cue: sl.cue, slice: sl, variationIndex: m[1] ? Number(m[1]) : 0 }
      }
    }
  }
  return null
}

/** Loads existing manifest or returns an empty v1 manifest structure. */
export function loadManifest(outDir: string): SoundManifest {
  const parsed = readAudioManifest(outDir)
  return {
    ...parsed,
    version: 1,
    generatedAt: new Date().toISOString(),
    music: { ...parsed?.music },
    radio: { ...parsed?.radio },
    beds: { ...parsed?.beds },
    sfx: { ...parsed?.sfx },
  }
}

function walkFiles(dir: string): string[] {
  const out: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.')) continue
    const full = join(dir, entry.name)
    if (entry.isDirectory()) out.push(...walkFiles(full))
    else out.push(full)
  }
  return out
}

/** Imports local Flow Music exports (or any user-supplied audio folder) into the Voxelwright AI audio pack. */
export function importLocalAudio(importDir: string, outDir = DEFAULT_OUT, { sourceLabel = 'flow-music' } = {}) {
  const changes: Pick<SoundManifest, 'music' | 'radio' | 'beds' | 'sfx'> = { music: {}, radio: {}, beds: {}, sfx: {} }
  const files = walkFiles(importDir)
  let imported = 0
  const skipped: string[] = []

  mkdirSync(outDir, { recursive: true })
  const stage = mkdtempSync(join(outDir, '.import-'))
  const stagedFiles = new Set<string>()
  try {
    for (const abs of files) {
      const rel = relative(importDir, abs)
      const match = matchImportFile(rel)
      if (!match) {
        if (AUDIO_EXTS.has(extname(abs).toLowerCase())) skipped.push(rel)
        continue
      }

      if (match.type === 'music' || match.type === 'radio' || match.type === 'bed') {
        const item = match.item
        const relOut = `${item.id}.mp3`
        const outPath = join(stage, relOut)
        stagedFiles.add(relOut)
        const duration = processLoopTrack(abs, outPath, {
          lufs: item.lufs,
          bitrate: item.bitrate,
          trimSec: item.trimSec ?? 0,
          crossfadeSec: item.crossfadeSec ?? 2.0,
        })
        const bucket = match.type === 'bed' ? 'beds' : match.type
        changes[bucket][item.cue] = {
          file: relOut,
          duration: Number(duration.toFixed(2)),
          ...(item.bpm ? { bpm: item.bpm } : {}),
          loop: true,
          source: sourceLabel,
          sha256: sha256(readFileSync(outPath)).slice(0, 16),
        }
        imported++
        console.log(`  imported ${bucket}/${item.cue} -> ${relOut} (${duration.toFixed(1)}s)`)
      } else if (match.type === 'sfx') {
        const relOut = `sfx/${match.cue}_${match.variationIndex}.mp3`
        const outPath = join(stage, relOut)
        stagedFiles.add(relOut)
        const duration = sliceSfxWindow(abs, outPath, 0, match.slice.dur)
        const prev = changes.sfx[match.cue]?.files ?? []
        const filesSet = new Set(prev)
        filesSet.add(relOut)
        changes.sfx[match.cue] = {
          files: [...filesSet].sort(),
          duration: Number(duration.toFixed(3)),
          source: sourceLabel,
        }
        imported++
        console.log(`  imported sfx/${match.cue}[${match.variationIndex}] -> ${relOut} (${duration.toFixed(2)}s)`)
      }
    }

    const manifest = publishAudioImports(outDir, changes, { stage, files: stagedFiles })
    return { imported, skipped, manifest }
  } finally { rmSync(stage, { recursive: true, force: true }) }
}

/** Runs generation for selected catalog items via Gemini API and/or fal.ai (with resumable raw cache) and writes processed MP3s + manifest. */
export async function generateCatalog({
  items = ALL_CATALOG_ITEMS,
  outDir = DEFAULT_OUT,
  rawDir = DEFAULT_RAW,
  apiKey = null,
  falKey = null,
  modelOverride = null,
  force = false,
  dryRun = false,
  concurrency = 3,
  fetchImpl = fetch,
}: GenerateOptions = {}) {
  const isFalItem = (item: CatalogItem, model: string) => item.provider === 'fal' || model === MODELS.falSfx || String(model).startsWith('fal-ai/')

  const baseline = loadManifest(outDir)
  let manifest = baseline
  // Ordinary generator runs preserve recorded cues, including cues inside shared Lyria sources.
  const pending = items.flatMap((item) => {
    if (item.kind === 'bed' && baseline.beds[item.cue]?.packTakes?.length) return []
    if (item.kind === 'sfx-fal' && baseline.sfx[item.cue]?.packTakes?.length) return []
    if (item.slices?.every((slice) => baseline.sfx[slice.cue]?.packTakes?.length)) return []
    return [item]
  })
  const plan = pending.map((item) => {
    const model = modelOverride || item.model
    const useFal = isFalItem(item, model)
    const safeId = item.id.replace(/\//g, '__')
    const variations = item.kind === 'sfx-fal' ? (item.variations ?? 1) : 1
    const promptHash = sha256(`${model}\n${item.durationSec ?? ''}\n${item.loop ? 'loop' : ''}\n${item.prompt}`).slice(0, 16)
    const slots = Array.from({ length: variations }, (_, v) => {
      const suffix = variations > 1 ? `__v${v}` : ''
      const rawPath = join(rawDir, `${safeId}${suffix}.mp3`)
      const metaPath = join(rawDir, `${safeId}${suffix}.meta.json`)
      let cached = false
      if (!force && existsSync(rawPath) && existsSync(metaPath)) {
        try {
          const meta = JSON.parse(readFileSync(metaPath, 'utf8'))
          cached = meta.promptHash === promptHash && statSync(rawPath).size > 256
        } catch {
          cached = false
        }
      }
      return { v, rawPath, metaPath, cached }
    })
    return { item, model, useFal, promptHash, slots, cached: slots.every((s) => s.cached) }
  })

  const toFetchSlots = plan.flatMap((p) => p.slots.filter((s) => !s.cached).map((s) => ({ ...p, slot: s })))
  const needsGemini = toFetchSlots.some((x) => !x.useFal)
  const needsFal = toFetchSlots.some((x) => x.useFal)
  // ai-catalog.ts is not typed yet (#2877): its own types take no model to override.
  const estUsd = (estimateCostUsd as (items: CatalogItem[], model: string | null) => number)(
    plan.filter((p) => !p.cached).map((p) => ({
      ...p.item,
      variations: p.slots.filter((s) => !s.cached).length,
    })),
    modelOverride,
  )
  console.log(`AI audio plan: ${plan.length} catalog items (${toFetchSlots.length} API calls needed, est. $${estUsd.toFixed(2)})`)

  if (dryRun) {
    for (const p of plan) {
      const pending = p.slots.filter((s) => !s.cached).length
      const tag = pending === 0 ? '[cached]' : `[fetch:${pending}]`
      console.log(`  ${tag.padEnd(10)} ${p.item.id.padEnd(28)} ${p.model}`)
    }
    return { fetched: 0, processed: 0, estimatedUsd: estUsd, dryRun: true }
  }

  if (needsGemini && !apiKey) {
    throw new Error('No Gemini API key available. Provide --key-file <path>, set GEMINI_API_KEY, or add keyring item "village-gemini" (macOS Keychain or Linux secret-tool).')
  }
  if (needsFal && !falKey) {
    throw new Error('No fal.ai API key available. Provide --fal-key-file <path>, set FAL_KEY, or add keyring item "village-fal" (macOS Keychain or Linux secret-tool).')
  }

  mkdirSync(rawDir, { recursive: true })
  let fetched = 0
  let processed = 0
  const workers = Math.max(1, Math.min(concurrency, plan.length))
  let nextIdx = 0
  const errors: string[] = []

  const runOne = async (entry: (typeof plan)[number]) => {
    const { item, model, useFal, promptHash, slots } = entry
    const pruneSfx: string[] = []

    for (const slot of slots) {
      if (!slot.cached) {
        console.log(`  generating ${item.id}${slots.length > 1 ? `[${slot.v}]` : ''} via ${model}...`)
        const { bytes, mimeType } = useFal
          ? await generateFalSfx({
              falKey,
              model,
              prompt: item.prompt,
              durationSec: item.durationSec ?? 1.0,
              loop: !!item.loop,
              promptInfluence: item.promptInfluence ?? (item.kind === 'bed' ? 0.55 : 0.65),
              fetchImpl,
            })
          : await generateLyriaClip({ apiKey, model, prompt: item.prompt, fetchImpl })
        writeFileSync(slot.rawPath, bytes)
        writeFileSync(slot.metaPath, JSON.stringify({ id: item.id, variation: slot.v, model, mimeType, promptHash, createdAt: new Date().toISOString() }, null, 2) + '\n')
        fetched++
      }
    }

    // Reconcile after provider waits and keep the bank locked through the local writes.
    withAudioBankWrite(outDir, () => {
      manifest = loadManifest(outDir)
      const canPublish = (kind: 'music' | 'radio' | 'beds' | 'sfx', cue: string) => {
        const current = manifest[kind][cue]
        if (!current?.packTakes?.length && isDeepStrictEqual(current, baseline[kind][cue])) return true
        console.log(`  kept current ${kind}/${cue}`)
        return false
      }

      if (item.kind === 'sfx-fal') {
        if (!canPublish('sfx', item.cue)) return
        const prevFiles = manifest.sfx[item.cue]?.files ?? []
        const files: string[] = []
        let avgDur = 0
        for (const slot of slots) {
          const relOut = `sfx/${item.cue}_${slot.v}.mp3`
          const outPath = join(outDir, relOut)
          avgDur += processFalSfx(slot.rawPath, outPath, { maxDurSec: item.durationSec ?? 1.5, loop: !!item.loop })
          files.push(relOut)
        }
        pruneSfx.push(...prevFiles)
        manifest.sfx[item.cue] = {
          files,
          duration: Number((avgDur / slots.length).toFixed(3)),
          source: model,
        }
        processed++
        console.log(`  processed sfx/${item.cue} (${files.length} var${files.length === 1 ? '' : 's'}, ${(avgDur / slots.length).toFixed(2)}s)`)
      } else if (item.slices) {
        const rawPath = slots[0].rawPath
        const totalNeeded = item.slices.reduce((acc, s) => acc + (s.variations ?? 1), 0)
        const maxDur = Math.max(...item.slices.map((s) => s.dur))
        const windows = findOnsetWindows(rawPath, totalNeeded, Math.min(maxDur, 1.0))
        let cursor = 0
        for (const sl of item.slices) {
          const count = sl.variations ?? 1
          if (!canPublish('sfx', sl.cue)) {
            cursor += count
            continue
          }
          const files: string[] = []
          let avgDur = 0
          for (let v = 0; v < count; v++) {
            const start = windows[cursor++ % windows.length]
            const relOut = `sfx/${sl.cue}_${v}.mp3`
            const outPath = join(outDir, relOut)
            avgDur += sliceSfxWindow(rawPath, outPath, start, sl.dur)
            files.push(relOut)
          }
          manifest.sfx[sl.cue] = {
            files,
            duration: Number((avgDur / count).toFixed(3)),
            source: model,
          }
          processed++
        }
        console.log(`  sliced ${item.id} -> ${item.slices.length} SFX cues (${totalNeeded} variations)`)
      } else {
        // The other kinds were handled above: what is left is a looping track.
        const bucket = item.kind === 'bed' ? 'beds' : item.kind as 'music' | 'radio'
        if (!canPublish(bucket, item.cue)) return
        const rawPath = slots[0].rawPath
        const relOut = `${item.id}.mp3`
        const outPath = join(outDir, relOut)
        const duration = processLoopTrack(rawPath, outPath, {
          lufs: item.lufs,
          bitrate: item.bitrate,
          trimSec: item.trimSec ?? 0,
          crossfadeSec: item.crossfadeSec ?? 2.0,
        })
        manifest[bucket][item.cue] = {
          file: relOut,
          duration: Number(duration.toFixed(2)),
          ...(item.bpm ? { bpm: item.bpm } : {}),
          loop: true,
          source: model,
          sha256: sha256(readFileSync(outPath)).slice(0, 16),
        }
        processed++
        console.log(`  processed ${bucket}/${item.cue} -> ${relOut} (${duration.toFixed(1)}s)`)
      }
      replaceAudioManifest(outDir, manifest)
      pruneAudioVariations(outDir, manifest, pruneSfx)
    })
  }

  await Promise.all(
    Array.from({ length: workers }, async () => {
      while (nextIdx < plan.length) {
        const entry = plan[nextIdx++]
        try {
          await runOne(entry)
        } catch (err) {
          console.error(`  FAILED ${entry.item.id}: ${(err as Error).message}`)
          errors.push(`${entry.item.id}: ${(err as Error).message}`)
        }
      }
    }),
  )

  if (errors.length) {
    throw new Error(`${errors.length} catalog item(s) failed:\n  ${errors.join('\n  ')}`)
  }

  return { fetched, processed, estimatedUsd: estUsd, manifest }
}

function parseArgs(argv: string[]) {
  const arg = <Fallback extends string | null>(name: string, fallback: Fallback = null as Fallback) => {
    const i = argv.indexOf(`--${name}`)
    return i >= 0 && i + 1 < argv.length ? argv[i + 1] : fallback
  }
  const has = (name: string) => argv.includes(`--${name}`)
  return {
    help: has('help') || argv.includes('-h'),
    dryRun: has('dry-run'),
    force: has('force'),
    provider: arg('provider', 'auto'),
    only: arg('only', ''),
    ids: arg('id', ''),
    model: arg('model', null),
    outDir: resolve(process.cwd(), arg('out', DEFAULT_OUT)),
    rawDir: resolve(process.cwd(), arg('raw-dir', DEFAULT_RAW)),
    keyFile: arg('key-file', null),
    falKeyFile: arg('fal-key-file', null),
    importDir: arg('import', null),
    concurrency: Number(arg('concurrency', '3')) || 3,
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2))
  if (opts.help) {
    console.log([
      'Generate or import AI audio assets for Voxelwright (Google AI Lyria 3 music + fal.ai ElevenLabs SFX v3).',
      '',
      '  node engine/sound/generate-ai-audio.ts --dry-run',
      '  node engine/sound/generate-ai-audio.ts --provider fal [--only beds,sfx] [--id beds/engine,sfx/world_car_door] [--force]',
      '  node engine/sound/generate-ai-audio.ts --provider gemini [--only music,radio] [--key-file path]',
      '  node engine/sound/generate-ai-audio.ts --import <dir-of-flow-music-exports>',
    ].join('\n'))
    return
  }

  if (opts.importDir) {
    const res = importLocalAudio(resolve(process.cwd(), opts.importDir), opts.outDir)
    console.log(`done: imported ${res.imported} files into ${opts.outDir}${res.skipped.length ? ` (${res.skipped.length} unmatched audio files skipped: ${res.skipped.slice(0, 5).join(', ')})` : ''}`)
    return
  }

  const useFalSfx = opts.provider === 'fal' || opts.provider === 'auto'
  let items: CatalogItem[] = opts.provider === 'fal'
    ? ALL_FAL_ITEMS
    : opts.provider === 'gemini'
      ? ALL_CATALOG_ITEMS
      : [...MUSIC_ITEMS, ...RADIO_ITEMS, ...BED_ITEMS, ...FAL_SFX_ITEMS]

  if (opts.only) {
    const groups = new Set(opts.only.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean))
    items = []
    if (groups.has('music')) items.push(...MUSIC_ITEMS)
    if (groups.has('radio')) items.push(...RADIO_ITEMS)
    if (groups.has('beds')) items.push(...BED_ITEMS)
    if (groups.has('sfx')) items.push(...(useFalSfx ? FAL_SFX_ITEMS : SFX_SOURCES))
  }
  if (opts.ids) {
    const wanted = new Set(opts.ids.split(',').map((s) => s.trim()).filter(Boolean))
    items = items.filter((item) => wanted.has(item.id) || (item.cue && wanted.has(item.cue)))
  }
  if (!items.length) throw new Error('no catalog items matched --provider / --only / --id filter')

  const apiKey = opts.dryRun ? null : resolveApiKey({ keyFile: opts.keyFile })
  const falKey = opts.dryRun ? null : resolveFalKey({ keyFile: opts.falKeyFile })
  await generateCatalog({
    items,
    outDir: opts.outDir,
    rawDir: opts.rawDir,
    apiKey,
    falKey,
    modelOverride: opts.model,
    force: opts.force,
    dryRun: opts.dryRun,
    concurrency: opts.concurrency,
  })
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(`generate-ai-audio: ${err.message}`)
    process.exit(1)
  })
}
