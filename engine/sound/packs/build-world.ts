#!/usr/bin/env node
import { execFileSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DEFAULT_AI_OUT_DIR, MAX_PEAK_LINEAR, decodeStereoPcm, extractZipEntry, readFullManifest, SAMPLE_RATE, stereoPcmArgs, type BankClips, type SoundManifest } from './extract.ts'
import { replaceAudioManifest, withAudioBankWrite } from '../bank-write.ts'
import { DEFAULT_CATALOG_PATH, DEFAULT_DOWNLOADS_DIR, type PackEntry } from './inventory.ts'
import { overlayClip, overlayDir, readRecordedOverlay, withRecordedOverlay } from './overlay.ts'
import { WORLD_PACK_BEDS, WORLD_PACK_SFX } from './world-cues.ts'

/** Which transients or swells of a take to cut. */
export interface HitOptions { count?: number; duration: number; lead?: number; gap?: number; swell?: boolean }
export interface Sustain { from: number; to: number; seconds: number; fade?: number }
/** How one cue or bed of world-cues.ts is made: which take, and how it is cut. */
export interface WorldRecipe extends HitOptions {
  take: { pack: string; crc: string; name?: undefined } | { pack: string; name: RegExp; crc?: undefined }
  level?: number; filter?: string | undefined; sustain?: Sustain | undefined; hits?: boolean; start?: number
}
export interface WorldRow { cue: string; recipe: WorldRecipe; kind: 'sfx' | 'beds'; key: string }
interface WorldClip { path: string; rel: string; duration: number; crc: string }
/** What publishWorldBank() puts in a bank for one row. */
export interface WorldBuilt { cue: string; kind: 'sfx' | 'beds'; clips: { path: string; rel: string }[]; entry: BankClips }

// inventory.ts writes the catalogue, so its entries are taken to be what it builds.
const entries: PackEntry[] = JSON.parse(readFileSync(DEFAULT_CATALOG_PATH, 'utf8')).entries
const levelsPath = fileURLToPath(new URL('./world-levels.json', import.meta.url))
const recipes: WorldRow[] = [
  ...Object.entries(WORLD_PACK_SFX).map(([cue, recipe]) => ({ cue, recipe, kind: 'sfx' as const, key: cue })),
  ...Object.entries(WORLD_PACK_BEDS).map(([cue, recipe]) => ({ cue, recipe, kind: 'beds' as const, key: `bed:${cue}` })),
]
// A committed table of target levels by cue.
const levels: Record<string, number> = JSON.parse(readFileSync(levelsPath, 'utf8'))
const db = (x: number) => 20 * Math.log10(Math.max(x, 1e-9))
const amp = (x: number) => 10 ** (x / 20)

function envelope(pcm: Float32Array, ms: number) {
  const hop = Math.round(ms * SAMPLE_RATE / 1000) * 2
  const blocks: number[] = []
  for (let from = 0; from < pcm.length; from += hop) {
    const to = Math.min(from + hop, pcm.length)
    let power = 0
    for (let i = from; i < to; i++) power += pcm[i] ** 2
    blocks.push(Math.sqrt(power / (to - from)))
  }
  return blocks
}

function peak(pcm: Float32Array<ArrayBuffer>) {
  let max = 0
  for (const x of pcm) max = Math.max(max, Math.abs(x))
  return max
}

function level(pcm: Float32Array<ArrayBuffer>, kind: string) {
  const ms = kind === 'sfx' ? 50 : pcm.length / (2 * SAMPLE_RATE) * 1000
  return db(Math.max(...envelope(pcm, ms)))
}

function readEncoded(path: string) {
  const raw = execFileSync('ffmpeg', ['-v', 'error', '-i', path, '-ac', '2', '-ar', String(SAMPLE_RATE), '-f', 'f32le', 'pipe:1'], { maxBuffer: 16 * 1024 * 1024 })
  return new Float32Array(raw.buffer, raw.byteOffset, raw.byteLength / 4)
}

const HIT_HOP_SECONDS = 0.02

function pickWorldHits(rms: number[], seconds: number, { count, duration, lead = 0, gap = duration, swell = false }: HitOptions) {
  const candidates = rms.map((v, i) => {
    const rise = Math.max(0, v - (rms[i - 1] ?? 0))
    const at = i * HIT_HOP_SECONDS
    const start = Math.max(0, at - lead - HIT_HOP_SECONDS)
    return { at, start, score: swell ? v : rise * 2.2 + v * 0.2 }
  }).filter(({ start, score }) => score > 0.001 && start + duration <= seconds)
  candidates.sort((a, b) => b.score - a.score)
  const hits: { at: number; start: number; score: number }[] = []
  for (const hit of candidates) {
    if (hits.every((prior) => Math.abs(prior.at - hit.at) >= gap)) hits.push(hit)
    if (hits.length === count) break
  }
  return hits.map(({ start }) => start)
}

/** Distinct transients or swells in one take. */
export function findWorldHits(pcm: Float32Array, recipe: HitOptions) {
  return pickWorldHits(envelope(pcm, HIT_HOP_SECONDS * 1000), pcm.length / (2 * SAMPLE_RATE), recipe)
}

/** Keep one 20 ms block of decoded samples and the RMS envelope for the take. */
export async function scanWorldHits(wav: string, recipe: HitOptions) {
  const decoder = spawn('ffmpeg', stereoPcmArgs(wav), { stdio: ['ignore', 'pipe', 'inherit'] })
  const completion = new Promise<Error | null>((done) => {
    decoder.once('error', done)
    decoder.once('close', (code, signal) => done(code === 0 ? null : new Error(`ffmpeg audio scan exited with ${signal ?? code}`)))
  })
  const block = Buffer.allocUnsafe(Math.round(HIT_HOP_SECONDS * SAMPLE_RATE) * 2 * 4)
  const rms: number[] = []
  let filled = 0, decoded = 0
  const measure = () => {
    let power = 0
    for (let at = 0; at < filled; at += 4) power += block.readFloatLE(at) ** 2
    rms.push(Math.sqrt(power / (filled / 4)))
    filled = 0
  }
  for await (const chunk of decoder.stdout) {
    decoded += chunk.length
    for (let at = 0; at < chunk.length;) {
      const length = Math.min(block.length - filled, chunk.length - at)
      chunk.copy(block, filled, at, at + length)
      filled += length
      at += length
      if (filled === block.length) measure()
    }
  }
  const error = await completion
  if (error) throw error
  if (filled) measure()
  return pickWorldHits(rms, decoded / (8 * SAMPLE_RATE), recipe)
}

function cutShot(pcm: Float32Array<ArrayBuffer>, recipe: { lead?: number; duration: number }) {
  const env = envelope(pcm, 1)
  const top = Math.max(...env)
  if (top < 0.001) throw new Error('silent take')
  const onset = env.findIndex((v) => v >= top * amp(-24))
  const first = recipe.lead ? 0 : Math.max(0, Math.round((onset - 2) * SAMPLE_RATE / 1000))
  const frames = Math.min(pcm.length / 2 - first, Math.round(recipe.duration * SAMPLE_RATE))
  const out = pcm.slice(first * 2, (first + frames) * 2)
  const fadeIn = Math.max(1, Math.min(frames / 4, (recipe.lead ? Math.min(0.3, recipe.lead) : 0.002) * SAMPLE_RATE))
  const fadeOut = Math.max(1, Math.min(frames / 3, (recipe.lead ? 0.45 : 0.045) * SAMPLE_RATE))
  for (let i = 0; i < frames; i++) {
    const gain = Math.min(1, i / fadeIn, (frames - 1 - i) / fadeOut)
    out[i * 2] *= gain
    out[i * 2 + 1] *= gain
  }
  return out
}

/**
 * Make a short steady tone holdable. Between `from` and `to` seconds it finds the stretch that best repeats itself (a whole
 * number of the tone's periods), plays the take up to the end of that stretch, repeats it for about `seconds`, then lets
 * the take finish. `loop` is a whole number of repeats with one spare on each side, so a decoder that shifts the clip by
 * a few milliseconds still loops cleanly.
 */
export function sustainWorldTone(pcm: Float32Array<ArrayBuffer>, { from, to, seconds, fade: fadeSeconds = 0.004 }: Sustain): { pcm: Float32Array<ArrayBuffer>; loop: [number, number] } {
  const start = Math.round(from * SAMPLE_RATE)
  const window = Math.round(0.02 * SAMPLE_RATE)
  const shortest = Math.round(0.06 * SAMPLE_RATE)
  const longest = Math.round(to * SAMPLE_RATE) - start - window
  if (longest <= shortest || pcm.length / 2 < start + longest + window) throw new Error('take is too short to sustain')
  let period = 0, best = -Infinity
  for (let lag = shortest; lag <= longest; lag++) {
    let cross = 0, a = 0, b = 0
    for (let i = 0; i < window; i++) {
      const x = pcm[(start + i) * 2], y = pcm[(start + lag + i) * 2]
      cross += x * y; a += x * x; b += y * y
    }
    const score = cross / Math.sqrt(a * b || 1)
    if (score > best) { best = score; period = lag }
  }
  if (best < 0.9) throw new Error(`no steady stretch to sustain (best match ${best.toFixed(2)})`)
  const cycle = pcm.slice(start * 2, (start + period) * 2)
  const fade = Math.min(period, Math.round(fadeSeconds * SAMPLE_RATE), pcm.length / 2 - start - period)
  for (let i = 0; i < fade; i++) {
    const t = i / fade
    for (let ch = 0; ch < 2; ch++) cycle[i * 2 + ch] = pcm[(start + period + i) * 2 + ch] * (1 - t) + pcm[(start + i) * 2 + ch] * t
  }
  const repeats = Math.max(4, Math.ceil(seconds * SAMPLE_RATE / period))
  const head = (start + period) * 2
  const out = new Float32Array(pcm.length + repeats * cycle.length)
  out.set(pcm.subarray(0, head))
  for (let i = 0; i < repeats; i++) out.set(cycle, head + i * cycle.length)
  out.set(pcm.subarray(head), head + repeats * cycle.length)
  const at = (n: number) => Number(((start + period * (1 + n)) / SAMPLE_RATE).toFixed(6))
  return { pcm: out, loop: [at(1), at(repeats - 1)] }
}

/** A held tone must meet itself where it wraps: the 20 ms after `loop[1]` matches the 20 ms after `loop[0]`. */
export function checkWorldLoop(pcm: Float32Array<ArrayBuffer>, [from, to]: number[], path = 'clip') {
  const a = Math.round(from * SAMPLE_RATE), b = Math.round(to * SAMPLE_RATE), n = Math.round(0.02 * SAMPLE_RATE)
  if (!(to - from >= 0.1) || (b + n) * 2 > pcm.length) throw new Error(`${path}: hold loop ${from}–${to} s does not fit the clip`)
  let cross = 0, left = 0, right = 0
  for (let i = 0; i < n; i++) {
    const x = pcm[(a + i) * 2], y = pcm[(b + i) * 2]
    cross += x * y; left += x * x; right += y * y
  }
  const match = cross / Math.sqrt(left * right || 1)
  if (!(match > 0.9)) throw new Error(`${path}: hold loop jumps at its wrap (match ${match.toFixed(2)})`)
}

/** Fold the continuation of the cut onto its head. At wrap the source advances one sample. */
export function crossfadeWorldBed(pcm: Float32Array<ArrayBuffer>, seconds: number) {
  const frames = Math.round(seconds * SAMPLE_RATE)
  const fade = Math.round(1.25 * SAMPLE_RATE)
  if (pcm.length < (frames + fade) * 2 || frames <= fade) throw new Error('take is too short for the requested loop')
  const out = pcm.slice(0, frames * 2)
  for (let i = 0; i < fade; i++) {
    const t = i / (fade - 1)
    const head = Math.sin(t * Math.PI / 2), tail = Math.cos(t * Math.PI / 2)
    for (let ch = 0; ch < 2; ch++) {
      out[i * 2 + ch] = pcm[(frames + i) * 2 + ch] * tail + pcm[i * 2 + ch] * head
    }
  }
  return out
}

function verify(path: string, kind: string, recipe: WorldRecipe, target: number, loop: unknown) {
  const pcm = readEncoded(path)
  const max = peak(pcm)
  const rms = level(pcm, kind)
  if (!Number.isFinite(max) || max > MAX_PEAK_LINEAR || rms < -45) throw new Error(`${path}: bad peak ${db(max)} dBFS or level ${rms} dBFS`)
  if (rms > target + 2 || rms < target - 6) throw new Error(`${path}: level ${rms.toFixed(1)} dBFS misses target ${target} (outside -6/+2 dB)`)
  if (kind === 'beds') {
    if (Math.abs(pcm.length / (2 * SAMPLE_RATE) - recipe.duration) > 0.01) throw new Error(`${path}: wrong loop duration`)
    // Compare the join with natural adjacent-sample changes in its first and last 30 ms.
    let changes = 0
    const n = Math.round(SAMPLE_RATE * 0.03) * 2
    for (let i = 2; i < n; i++) {
      changes += (pcm[i] - pcm[i - 2]) ** 2
      changes += (pcm[pcm.length - i] - pcm[pcm.length - i - 2]) ** 2
    }
    const seam = Math.max(Math.abs(pcm[0] - pcm.at(-2)!), Math.abs(pcm[1] - pcm.at(-1)!))
    if (seam > Math.max(0.005, 6 * Math.sqrt(changes / (2 * (n - 2))))) throw new Error(`${path}: loop clicks at wrap`)
  } else if (!recipe.lead) {
    const env = envelope(pcm, 1)
    const onset = env.findIndex((v) => v >= Math.max(...env) * amp(-24))
    if (onset < 0 || onset > 10) throw new Error(`${path}: starts ${onset} ms late`)
  }
  if (recipe.sustain) {
    if (!Array.isArray(loop)) throw new Error(`${path}: a held cue needs loop points`)
    checkWorldLoop(pcm, loop, path)
  }
  return Number((pcm.length / (2 * SAMPLE_RATE)).toFixed(3))
}

function encode(pcm: Float32Array<ArrayBuffer>, path: string, kind: string, recipe: WorldRecipe, target: number, loop: number[] | undefined) {
  const gain = amp(target - level(pcm, kind))
  for (let i = 0; i < pcm.length; i++) pcm[i] *= gain
  execFileSync('ffmpeg', [
    '-y', '-v', 'error', '-f', 'f32le', '-ar', String(SAMPLE_RATE), '-ac', '2', '-i', 'pipe:0',
    '-af', 'alimiter=limit=0.73:attack=1:release=5:level=0:latency=1',
    '-c:a', 'libmp3lame', '-b:a', kind === 'beds' ? '80k' : '72k', path,
  ], { input: Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength) })
  return verify(path, kind, recipe, target, loop)
}

function targetFor(cue: string, recipe: WorldRecipe) {
  const target = levels[cue] ?? recipe.level
  if (!Number.isFinite(target)) throw new Error(`${cue}: missing mix target`)
  return target
}

async function render(row: WorldRow, work: string, downloads: string) {
  const { cue, kind, recipe } = row
  const matches = entries.filter((e) => e.pack === recipe.take.pack && (recipe.take.crc
    ? e.crc === recipe.take.crc
    : recipe.take.name!.test(e.entry.split('/').at(-1)!)))
  if (!matches.length || (recipe.take.crc && matches.length !== 1)) throw new Error(`${cue}: missing or ambiguous source take`)
  const takes = matches.filter((e, i) => matches.findIndex((m) => m.crc === e.crc) === i).slice(0, recipe.hits ? 1 : recipe.count ?? 1)
  const dir = join(work, kind)
  mkdirSync(dir, { recursive: true })
  const clips: WorldClip[] = []
  let loop: [number, number] | undefined
  for (const source of takes) {
    const wav = join(work, 'source.wav')
    const locator = source.pack === 'sonniss' ? { crc: source.crc, bytes: source.bytes } : source.entry
    extractZipEntry(join(downloads, source.archive), locator, wav)
    const windows = recipe.hits
      ? await scanWorldHits(wav, { ...recipe, swell: recipe.swell ?? cue.startsWith('world_pass') })
      : [recipe.start ?? 0]
    for (const startSec of windows) {
      const pcm = decodeStereoPcm(wav, { startSec, readDurSec: recipe.duration + (kind === 'beds' ? 1.25 : 0.1), filter: recipe.filter })
      let cut = kind === 'beds' ? crossfadeWorldBed(pcm, recipe.duration) : cutShot(pcm, recipe)
      if (recipe.sustain) ({ pcm: cut, loop } = sustainWorldTone(cut, recipe.sustain))
      const filename = kind === 'beds' ? `${cue}.mp3` : `${cue}_${clips.length}.mp3`
      const path = join(dir, filename)
      const duration = encode(cut, path, kind, recipe, targetFor(cue, recipe), loop)
      const publicName = `${filename.slice(0, -4)}-${createHash('sha256').update(readFileSync(path)).digest('hex').slice(0, 16)}.mp3`
      const rel = `${recipe.take.pack === 'nox' ? '' : 'recorded/'}${kind}/${publicName}`
      clips.push({ path, rel, duration, crc: source.crc })
    }
  }
  if (clips.length !== (recipe.count ?? 1)) throw new Error(`${cue}: found ${clips.length} of ${recipe.count ?? 1} distinct clips`)
  const provenance = { source: recipe.take.pack, packTakes: clips.map(({ crc }) => crc) }
  const entry: BankClips = kind === 'beds'
    ? { file: clips[0].rel, duration: clips[0].duration, loop: true, ...provenance }
    : { files: clips.map(({ rel }) => rel), duration: Math.max(...clips.map(({ duration }) => duration)), ...(loop ? { loop } : {}), ...provenance }
  return { ...row, entry, clips }
}

const filesOf = (entry: BankClips | undefined) => entry?.files ?? (entry?.file ? [entry.file] : [])
const bundledClip = /^(?:sfx|beds)\/[a-z0-9_]+(?:-[a-f0-9]{16})?\.mp3$/

/** Publish a verified batch to the bank it belongs to, then remove superseded clips. */
export function publishWorldBank(root: string, batch: WorldBuilt[], { local = false }: { local?: boolean } = {}) {
  if (!batch.length) return
  const valid = local ? overlayClip : bundledClip
  withAudioBankWrite(root, () => {
    const stage = mkdtempSync(join(root, '.world-clips-'))
    try {
      // The overlay's manifest is one that this function wrote.
      const bank: Pick<SoundManifest, 'sfx' | 'beds'> = local ? readRecordedOverlay(root) : readFullManifest(root)
      const replaced = new Set<string>()
      for (const { cue, kind, clips, entry } of batch) {
        for (const rel of filesOf(bank[kind][cue])) replaced.add(rel)
        for (const clip of clips) {
          if (!valid.test(clip.rel)) throw new Error(`invalid world audio output: ${clip.rel}`)
          const path = join(root, clip.rel)
          mkdirSync(dirname(path), { recursive: true })
          const tmp = join(stage, 'clip.mp3')
          copyFileSync(clip.path, tmp)
          renameSync(tmp, path)
        }
        bank[kind][cue] = entry
      }
      replaceAudioManifest(root, bank)
      const live = new Set([...Object.values(bank.sfx), ...Object.values(bank.beds)].flatMap(filesOf))
      for (const rel of replaced) {
        if (valid.test(rel) && !live.has(rel)) rmSync(join(root, rel), { force: true })
      }
    } finally { rmSync(stage, { recursive: true, force: true }) }
  })
}

async function main() {
  const args = process.argv.slice(2)
  const local = args.includes('--local')
  const check = args.includes('--verify')
  const downloadsAt = args.indexOf('--downloads')
  if (downloadsAt >= 0 && (!args[downloadsAt + 1] || args[downloadsAt + 1].startsWith('--'))) throw new Error('--downloads needs a folder')
  const downloads = downloadsAt < 0 ? DEFAULT_DOWNLOADS_DIR : resolve(args.splice(downloadsAt, 2)[1])
  const keys = args.filter((arg) => arg !== '--local' && arg !== '--verify')
  for (const key of keys) if (!recipes.some((row) => row.key === key)) throw new Error(`unknown cue: ${key}`)
  const selected = recipes.filter((row) => (row.recipe.take.pack === 'nox' || local) && (!keys.length || keys.includes(row.key)))
  if (keys.some((key) => !selected.some((row) => row.key === key))) throw new Error('Sonniss cues require --local')
  if (check) {
    const manifest = readFullManifest(DEFAULT_AI_OUT_DIR)
    const bank: SoundManifest = local ? withRecordedOverlay(manifest) : manifest
    let clips = 0
    for (const { cue, kind, recipe } of selected) {
      const entry = bank[kind][cue]
      const files = kind === 'beds' ? [entry?.file] : entry?.files
      if (!files || files.length !== (recipe.count ?? 1) || files.some((file) => !file) || entry.source !== recipe.take.pack) throw new Error(`missing recorded ${cue}`)
      const root = recipe.take.pack === 'nox' ? DEFAULT_AI_OUT_DIR : overlayDir
      for (const file of files) {
        verify(join(root, file!), kind, recipe, targetFor(cue, recipe), entry.loop)
        clips++
      }
    }
    console.log(`ok: ${clips} recorded clips across ${selected.length} cues and beds checked`)
    return
  }

  const work = mkdtempSync(join(tmpdir(), 'vw-world-audio-'))
  try {
    // All selected cuts must decode and pass verification before publishing anything.
    const made: Awaited<ReturnType<typeof render>>[] = []
    for (const row of selected) {
      try { made.push(await render(row, work, downloads)) }
      catch (error) { throw new Error(`${row.key}: ${(error as Error).message}`, { cause: error }) }
    }
    const nox = made.filter(({ recipe }) => recipe.take.pack === 'nox')
    publishWorldBank(DEFAULT_AI_OUT_DIR, nox)
    publishWorldBank(overlayDir, made.filter(({ recipe }) => recipe.take.pack === 'sonniss'), { local: true })
    console.log(`built ${made.reduce((n, row) => n + row.clips.length, 0)} recorded clips for ${made.length} cues and beds`)
  } finally { rmSync(work, { recursive: true, force: true }) }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main()
