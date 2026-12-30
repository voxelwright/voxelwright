#!/usr/bin/env node
// Repeatable combat, impact & vocal foley extractor from local Sonniss/Nox sound packs (#648, #860).
//
// Reads raw WAV entries directly from zip archives in `~/Downloads/` via a short-lived
// temp directory (never commits or retains raw WAVs inside the repository), trims leading silence to
// <5 ms onset transient, loudness-matches within strict -1 dBFS headroom (<= 0.891 linear), encodes
// compact 44.1 kHz stereo MP3s under `engine/page/sound/ai/sfx/`, and updates `manifest.json` while
// preserving all existing music, radio, stations, beds, engines, and fal.ai SFX entries.
//
// Usage:
//   node engine/sound/packs/extract.ts [--downloads ~/Downloads] [--out engine/page/sound/ai]
//   node engine/sound/packs/extract.ts --cue npc_hit_male
//   node engine/sound/packs/extract.ts --verify-only
//   node engine/sound/packs/extract.ts --dry-run

import { installAudioFiles, replaceAudioManifest, withAudioBankWrite } from '../bank-write.ts'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { PACK_SFX_CUES } from '../ai-catalog.ts'
import { DEFAULT_DOWNLOADS_DIR } from './inventory.ts'

/** A file of a zip, by name, or by what stays the same when its name may not be written down. */
export type ZipLocator = string | { crc: string; bytes: number }
/** What a bank's manifest holds for one cue, bed or track. */
export interface BankClips { files?: string[]; file?: string; duration?: number; source?: string; loop?: boolean | number[]; packTakes?: string[]; bpm?: number; sha256?: string }
/** `manifest.json` of a sound bank. A build keeps the keys it does not know. */
export interface SoundManifest { version: number; generatedAt: string; music: Record<string, BankClips>; radio: Record<string, BankClips>; beds: Record<string, BankClips>; sfx: Record<string, BankClips> }
/** A cue cut out of the recorded packs, as ai-catalog.ts lists it. */
export interface PackCue {
  cue: string; pack: string; source: string; targetRmsDb?: number; bitrate?: string
  slices: { archive: string; entry: string; startSec?: number; minDurSec?: number; maxDurSec?: number; filter?: string }[]
}
export interface ExtractOptions { cues?: PackCue[]; downloadsDir?: string; outDir?: string; onlyCue?: string | null; dryRun?: boolean; verifyOnly?: boolean }
export type AudioMetrics = ReturnType<typeof inspectDecodedAudio>

const here = dirname(fileURLToPath(import.meta.url))
const engineRoot = dirname(dirname(here))
export const DEFAULT_AI_OUT_DIR = join(engineRoot, 'page', 'sound', 'ai')

export const SAMPLE_RATE = 44100
/** Strictly -1 dBFS linear ceiling (10^(-1/20) ≈ 0.89125). */
export const MAX_PEAK_LINEAR = 0.891
/** Pre-encode peak cap leaving margin for MP3 quantization overshoot. */
const PRE_ENCODE_PEAK_CAP = 0.794
/** Target maximum onset latency in milliseconds after MP3 decode. */
export const MAX_ONSET_MS = 5.0

const EXTRACT_PY = `
import json, shutil, sys, zipfile
archive_path, locator, out_path = sys.argv[1:]
locator = json.loads(locator)
with zipfile.ZipFile(archive_path) as zf:
    if isinstance(locator, str):
        member = zf.getinfo(locator)
    else:
        matches = [m for m in zf.infolist() if f"{m.CRC:08x}" == locator["crc"] and m.file_size == locator["bytes"]]
        if len(matches) != 1:
            raise ValueError(f"expected one WAV for CRC {locator['crc']}, got {len(matches)}")
        member = matches[0]
    with zf.open(member) as src, open(out_path, "wb") as dst:
        shutil.copyfileobj(src, dst)
`

/** Extracts a single zip entry to a temporary path using Python zipfile (supports Zip64). */
export function extractZipEntry(archivePath: string, locator: ZipLocator, destPath: string) {
  execFileSync('python3', ['-c', EXTRACT_PY, archivePath, JSON.stringify(locator), destPath], { stdio: 'pipe' })
}

export function stereoPcmArgs(inputPath: string, { startSec = 0, readDurSec = 0, filter = '' }: { startSec?: number; readDurSec?: number; filter?: string } | undefined = {}) {
  const args = ['-v', 'error']
  if (startSec > 0) args.push('-ss', startSec.toFixed(3))
  args.push('-i', inputPath)
  if (readDurSec > 0) args.push('-t', readDurSec.toFixed(3))
  const af = filter ? `highpass=f=24,${filter}` : 'highpass=f=24'
  args.push('-af', af, '-ac', '2', '-ar', String(SAMPLE_RATE), '-f', 'f32le', 'pipe:1')
  return args
}

/** Decodes a bounded slice into interleaved 44.1 kHz stereo float32 PCM. */
export function decodeStereoPcm(inputPath: string, options: { startSec?: number | undefined; readDurSec?: number | undefined; filter?: string | undefined } | undefined) {
  const raw = execFileSync('ffmpeg', stereoPcmArgs(inputPath, options), { maxBuffer: 64 * 1024 * 1024 })
  return new Float32Array(raw.buffer, raw.byteOffset, raw.byteLength >> 2)
}

/** Measures decoded MP3 peak, active RMS (dBFS), onset latency (ms), duration (s), and finite check. */
export function inspectDecodedAudio(mp3Path: string) {
  const raw = execFileSync(
    'ffmpeg',
    ['-v', 'error', '-i', mp3Path, '-ac', '2', '-ar', String(SAMPLE_RATE), '-f', 'f32le', 'pipe:1'],
    { maxBuffer: 32 * 1024 * 1024 },
  )
  const pcm = new Float32Array(raw.buffer, raw.byteOffset, raw.byteLength >> 2)
  const frames = pcm.length >> 1
  let peak = 0
  let sumSq = 0
  let nonFinite = 0
  for (let i = 0; i < pcm.length; i++) {
    const v = pcm[i]
    if (!Number.isFinite(v)) { nonFinite++; continue }
    const a = Math.abs(v)
    if (a > peak) peak = a
    sumSq += v * v
  }
  const thresh = Math.max(0.01, peak * 0.08)
  let onsetFrame = frames
  for (let f = 0; f < frames; f++) {
    if (Math.max(Math.abs(pcm[f * 2]), Math.abs(pcm[f * 2 + 1])) >= thresh) {
      onsetFrame = f
      break
    }
  }
  const rms = frames > 0 ? Math.sqrt(sumSq / (frames * 2)) : 0
  return {
    durationSec: frames / SAMPLE_RATE,
    peak,
    peakDb: peak > 0 ? 20 * Math.log10(peak) : -120,
    rmsDb: rms > 0 ? 20 * Math.log10(rms) : -120,
    onsetMs: (onsetFrame / SAMPLE_RATE) * 1000,
    nonFinite,
  }
}

/**
 * Strips leading silence (<2 ms pre-roll so decoded MP3 onset stays <5 ms), trims trailing tail,
 * matches active RMS loudness with strict peak headroom, and applies click-free fade-in/out.
 */
export function trimAndNormalizePcm(
  pcm: Float32Array<ArrayBuffer>,
  {
    targetRmsDb = -17,
    minDurSec = 0.14,
    maxDurSec = 1.0,
    sr = SAMPLE_RATE,
  }: { targetRmsDb?: number; minDurSec?: number; maxDurSec?: number; sr?: number } = {},
) {
  const totalFrames = pcm.length >> 1
  if (totalFrames === 0) throw new Error('empty PCM buffer')

  let rawPeak = 0
  for (let i = 0; i < pcm.length; i++) {
    const a = Math.abs(pcm[i])
    if (Number.isFinite(a) && a > rawPeak) rawPeak = a
  }
  if (rawPeak < 1e-4) throw new Error('source slice is silent')

  // Locate first transient crossing above -22 dB of slice peak (or 0.012 floor), back up 2 ms.
  const onsetThresh = Math.max(0.012, rawPeak * 0.08)
  let onsetFrame = 0
  for (let f = 0; f < totalFrames; f++) {
    if (Math.max(Math.abs(pcm[f * 2]), Math.abs(pcm[f * 2 + 1])) >= onsetThresh) {
      onsetFrame = f
      break
    }
  }
  const preRollFrames = Math.round(0.002 * sr)
  const startFrame = Math.max(0, onsetFrame - preRollFrames)

  // Find peak frame inside the slice so tail scan does not stop before the main body.
  let peakFrame = onsetFrame
  let slicePeak = 0
  const maxFrames = Math.min(totalFrames - startFrame, Math.round(maxDurSec * sr))
  const minFrames = Math.min(maxFrames, Math.max(Math.round(0.08 * sr), Math.round(minDurSec * sr)))
  for (let f = startFrame; f < startFrame + maxFrames; f++) {
    const m = Math.max(Math.abs(pcm[f * 2]), Math.abs(pcm[f * 2 + 1]))
    if (m > slicePeak) {
      slicePeak = m
      peakFrame = f
    }
  }

  // Scan forward from peakFrame using 15 ms windows to trim dead trailing silence cleanly.
  const win = Math.round(0.015 * sr)
  const tailThresh = Math.max(0.0025, slicePeak * 0.02)
  let endFrame = startFrame + maxFrames
  for (let f = Math.max(peakFrame + win, startFrame + minFrames); f + win <= startFrame + maxFrames; f += win) {
    let wPeak = 0
    for (let k = f; k < f + win; k++) {
      const m = Math.max(Math.abs(pcm[k * 2]), Math.abs(pcm[k * 2 + 1]))
      if (m > wPeak) wPeak = m
    }
    if (wPeak < tailThresh) {
      endFrame = Math.min(startFrame + maxFrames, f + Math.round(0.02 * sr))
      break
    }
  }

  const outFrames = Math.max(minFrames, endFrame - startFrame)
  const out = new Float32Array(outFrames * 2)

  // Compute active RMS across frames above 5% of slicePeak for consistent perceived loudness.
  let activeSq = 0
  let activeCount = 0
  let allSq = 0
  const activeGate = slicePeak * 0.05
  for (let f = 0; f < outFrames; f++) {
    const l = pcm[(startFrame + f) * 2]
    const r = pcm[(startFrame + f) * 2 + 1]
    const e = 0.5 * (l * l + r * r)
    allSq += e
    if (Math.max(Math.abs(l), Math.abs(r)) >= activeGate) {
      activeSq += e
      activeCount++
    }
  }
  const activeRms = activeCount > 0 ? Math.sqrt(activeSq / activeCount) : Math.sqrt(allSq / Math.max(1, outFrames))
  const targetRmsLin = Math.pow(10, targetRmsDb / 20)
  const desiredGain = targetRmsLin / Math.max(1e-5, activeRms)
  const peakCapGain = PRE_ENCODE_PEAK_CAP / Math.max(1e-5, slicePeak)
  const gain = Math.min(desiredGain, peakCapGain, 12.0)

  const fadeInFrames = Math.min(Math.round(0.0015 * sr), Math.floor(outFrames * 0.05))
  const fadeOutFrames = Math.min(Math.round(0.08 * sr), Math.max(Math.round(0.018 * sr), Math.floor(outFrames * 0.16)))
  const fadeOutStart = outFrames - fadeOutFrames

  for (let f = 0; f < outFrames; f++) {
    let env = gain
    if (f < fadeInFrames) env *= f / fadeInFrames
    if (f >= fadeOutStart) env *= (outFrames - f) / fadeOutFrames
    out[f * 2] = Math.max(-PRE_ENCODE_PEAK_CAP, Math.min(PRE_ENCODE_PEAK_CAP, pcm[(startFrame + f) * 2] * env))
    out[f * 2 + 1] = Math.max(-PRE_ENCODE_PEAK_CAP, Math.min(PRE_ENCODE_PEAK_CAP, pcm[(startFrame + f) * 2 + 1] * env))
  }

  return out
}

/** Encodes float32 stereo PCM to MP3 and verifies -1 dBFS ceiling + <5 ms onset on decoded MP3. */
export function encodeAndVerifyMp3(pcm: Float32Array<ArrayBuffer>, outPath: string, { bitrate = '80k', sr = SAMPLE_RATE }: { bitrate?: string; sr?: number } = {}) {
  mkdirSync(dirname(outPath), { recursive: true })
  const encodeOnce = (buf: Float32Array<ArrayBuffer>) => {
    const rawBytes = Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength)
    execFileSync(
      'ffmpeg',
      [
        '-y', '-v', 'error',
        '-f', 'f32le', '-ar', String(sr), '-ac', '2', '-i', 'pipe:0',
        '-c:a', 'libmp3lame', '-b:a', bitrate,
        outPath,
      ],
      { input: rawBytes, stdio: ['pipe', 'pipe', 'pipe'] },
    )
  }

  encodeOnce(pcm)
  let metrics = inspectDecodedAudio(outPath)

  // If LAME quantization overshoot pushed decoded MP3 peak above -1.1 dBFS, scale back cleanly.
  if (metrics.peak > 0.875) {
    const scale = 0.83 / metrics.peak
    const scaled = new Float32Array(pcm.length)
    for (let i = 0; i < pcm.length; i++) scaled[i] = pcm[i] * scale
    encodeOnce(scaled)
    metrics = inspectDecodedAudio(outPath)
  }

  if (metrics.nonFinite > 0) throw new Error(`${outPath} contains ${metrics.nonFinite} non-finite samples`)
  if (metrics.peak > MAX_PEAK_LINEAR) {
    throw new Error(`${outPath} exceeds -1 dBFS headroom (peak=${metrics.peak.toFixed(4)} > ${MAX_PEAK_LINEAR})`)
  }
  if (metrics.onsetMs >= MAX_ONSET_MS) {
    throw new Error(`${outPath} onset latency ${metrics.onsetMs.toFixed(2)} ms >= ${MAX_ONSET_MS} ms`)
  }
  return metrics
}

/** Reads `manifest.json` preserving every existing top-level key (music, radio, stations, beds, engines, sfx). */
export function readFullManifest(outDir: string): SoundManifest {
  const path = join(outDir, 'manifest.json')
  if (!existsSync(path)) {
    return { version: 1, generatedAt: new Date().toISOString(), music: {}, radio: {}, beds: {}, sfx: {} }
  }
  // The builders here write this file: it is taken to be a manifest, and each group may be missing.
  const parsed: Partial<SoundManifest> & { generatedAt: string } = JSON.parse(readFileSync(path, 'utf8'))
  return {
    ...parsed,
    version: 1,
    music: { ...(parsed.music ?? {}) },
    radio: { ...(parsed.radio ?? {}) },
    beds: { ...(parsed.beds ?? {}) },
    sfx: { ...(parsed.sfx ?? {}) },
  }
}

export function extractPackCues({
  cues = PACK_SFX_CUES,
  downloadsDir = DEFAULT_DOWNLOADS_DIR,
  outDir = DEFAULT_AI_OUT_DIR,
  onlyCue = null,
  dryRun = false,
  verifyOnly = false,
}: ExtractOptions = {}) {
  const selected = onlyCue ? cues.filter((c) => c.cue === onlyCue) : cues
  if (selected.length === 0) throw new Error(`No pack cues matched${onlyCue ? ` "${onlyCue}"` : ''}`)

  const results: ({ cue: string; file: string } & AudioMetrics)[] = []

  if (verifyOnly) {
    const manifest = readFullManifest(outDir)
    for (const c of selected) {
      const entry = manifest.sfx[c.cue]
      if (!entry || !Array.isArray(entry.files) || entry.files.length === 0) {
        throw new Error(`manifest.sfx.${c.cue} is missing`)
      }
      for (const rel of entry.files) {
        const abs = join(outDir, rel)
        if (!existsSync(abs)) throw new Error(`missing MP3 file: ${abs}`)
        const m = inspectDecodedAudio(abs)
        if (m.nonFinite > 0 || m.peak > MAX_PEAK_LINEAR || m.onsetMs >= MAX_ONSET_MS) {
          throw new Error(`verification failed for ${rel}: ${JSON.stringify(m)}`)
        }
        results.push({ cue: c.cue, file: rel, ...m })
      }
    }
    return { extracted: 0, verified: results.length, results }
  }

  if (dryRun) {
    for (const c of selected) {
      console.log(`  [pack:${c.pack}] sfx/${c.cue} (${c.slices.length} variations, target ${c.targetRmsDb} dB RMS)`)
    }
    return { extracted: 0, verified: 0, dryRun: true, results: [] }
  }

  mkdirSync(outDir, { recursive: true })
  const stage = mkdtempSync(join(outDir, '.combat-extract-'))
  let work: string | undefined
  try {
    work = mkdtempSync(join(tmpdir(), 'vw-pack-extract-'))
    const extractedCache = new Map<string, string>()
    const extracted: Record<string, { files: string[]; duration: number; source: string }> = {}
    for (const c of selected) {
      const files: string[] = []
      let durSum = 0
      for (let v = 0; v < c.slices.length; v++) {
        const sl = c.slices[v]
        const archivePath = join(downloadsDir, sl.archive)
        if (!existsSync(archivePath)) {
          throw new Error(`Required pack archive not found: ${archivePath}`)
        }
        const cacheKey = `${sl.archive}::${sl.entry}`
        let tmpWav = extractedCache.get(cacheKey)
        if (!tmpWav) {
          tmpWav = join(work, `src_${extractedCache.size}.wav`)
          extractZipEntry(archivePath, sl.entry, tmpWav)
          extractedCache.set(cacheKey, tmpWav)
        }
        const pcm = decodeStereoPcm(tmpWav, {
          startSec: sl.startSec ?? 0,
          readDurSec: (sl.maxDurSec ?? 1.0) + 0.4,
          filter: sl.filter ?? '',
        })
        const trimmed = trimAndNormalizePcm(pcm, {
          targetRmsDb: c.targetRmsDb ?? -17,
          minDurSec: sl.minDurSec ?? 0.14,
          maxDurSec: sl.maxDurSec ?? 1.0,
        })
        const relOut = `sfx/${c.cue}_${v}.mp3`
        const outPath = join(stage, relOut)
        const m = encodeAndVerifyMp3(trimmed, outPath, { bitrate: c.bitrate ?? '80k' })
        files.push(relOut)
        durSum += m.durationSec
        results.push({ cue: c.cue, file: relOut, ...m })
        console.log(
          `  ${relOut.padEnd(32)} dur=${m.durationSec.toFixed(3)}s onset=${m.onsetMs.toFixed(2)}ms peak=${m.peakDb.toFixed(2)}dB rms=${m.rmsDb.toFixed(1)}dB`,
        )
      }
      extracted[c.cue] = {
        files,
        duration: Number((durSum / files.length).toFixed(3)),
        source: c.source,
      }
    }
    withAudioBankWrite(outDir, () => {
      const manifest = readFullManifest(outDir)
      installAudioFiles(outDir, stage, results.map(({ file }) => file))
      Object.assign(manifest.sfx, extracted)
      manifest.generatedAt = new Date().toISOString()
      replaceAudioManifest(outDir, manifest)
    })
    return { extracted: results.length, verified: results.length, results }
  } finally {
    if (work) rmSync(work, { recursive: true, force: true })
    rmSync(stage, { recursive: true, force: true })
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const args = process.argv.slice(2)
  let downloadsDir = DEFAULT_DOWNLOADS_DIR
  let outDir = DEFAULT_AI_OUT_DIR
  let onlyCue: string | null = null
  let dryRun = false
  let verifyOnly = false
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--downloads' && args[i + 1]) downloadsDir = args[++i]
    else if (args[i] === '--out' && args[i + 1]) outDir = args[++i]
    else if (args[i] === '--cue' && args[i + 1]) onlyCue = args[++i]
    else if (args[i] === '--dry-run') dryRun = true
    else if (args[i] === '--verify-only') verifyOnly = true
  }
  const res = extractPackCues({ downloadsDir, outDir, onlyCue, dryRun, verifyOnly })
  console.log(`pack extract complete: extracted=${res.extracted}, verified=${res.verified}`)
}
