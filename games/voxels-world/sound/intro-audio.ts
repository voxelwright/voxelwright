// Builds the opening mission's clips (#1972). Raw takes are kept in ~/.village/engine/sound/ai-raw/intro, keyed by what
// was asked for, so a second run costs nothing and only a changed entry is asked for again.
//
//   node games/voxels-world/sound/intro-audio.ts score [--id bridge,hide] [--force] [--dry-run]
//   node games/voxels-world/sound/intro-audio.ts voices [--id call-0,mack-core] [--force]     what it would ask for, and the cost
//   node games/voxels-world/sound/intro-audio.ts voices --spend [--max-calls 100]             asks the speech model (paid)
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { extractAudioFromInteraction, generateLyriaClip, probeDuration, resolveApiKey } from '../../../engine/sound/generate-ai-audio.ts'
import type { Interaction } from '../../../engine/sound/generate-ai-audio.ts'
import type { IntroClip } from '../places/sf/intro/clips.ts'
import { INTRO_BPM, INTRO_CAST, INTRO_SCORE, MACK_LINES } from './intro-catalog.ts'

/** Who speaks in the mission. */
export type Speaker = keyof typeof INTRO_CAST
/** A spoken line: its name, who says it, and what it is heard through ('radio', 'phone' or 'room'). */
export interface IntroLine { id: string; who: Speaker; words: string; over: string }
/** The table the game reads (`TABLE`), clips by name. */
type ClipTable = { score: Record<string, IntroClip>; voice: Record<string, IntroClip> }

const root = new URL('../../..', import.meta.url).pathname
const PACK = join(root, 'engine/page/sound/ai')
const RAW = join(homedir(), '.village/engine/sound/ai-raw/intro')
const TABLE = join(root, 'games/voxels-world/places/sf/intro/clips.ts')
/** No clip may be louder than this at any sample. Built a little under it: an MP3 decodes slightly over what went in. */
export const PEAK_DB = -12
const AIM_DB = -13
const LYRIA = 'lyria-3-clip-preview'
const SPEECH = 'gemini-3.8-flash-tts'
/** Dollars a second of speech: $9 a million audio tokens, 25 a second (Google's pricing page, December 18, 2026; twice that from January 1, 2027). */
const SPEECH_USD = 9 / 1e6 * 25
const MOST_CALLS = 100

const hash = (data: Buffer | string, n = 12) => createHash('sha256').update(data).digest('hex').slice(0, n)
const ffmpeg = (args: string[]) => execFileSync('ffmpeg', ['-y', '-v', 'error', ...args], { stdio: 'pipe' })
/** Evens a clip out to `lufs` and holds its peaks, so that the one gain after it (`publish`) need not bury it. */
const level = (lufs: number, range: number) => `loudnorm=I=${lufs}:TP=-2:LRA=${range},alimiter=limit=0.21:attack=3:release=80:level=disabled,aresample=44100`

/** A clip's loudest true peak (dBFS) and its loudness (LUFS), read back from the file as it decodes. */
export function measure(file: string) {
  const r = spawnSync('ffmpeg', ['-hide_banner', '-nostats', '-i', file, '-af', 'ebur128=peak=true', '-f', 'null', '-'], { encoding: 'utf8' })
  if (r.status !== 0) throw new Error(`cannot measure ${file}: ${r.stderr.slice(-200)}`)
  const tail = r.stderr.slice(r.stderr.lastIndexOf('Summary:'))
  const of = (re: RegExp) => { const v = Number(tail.match(re)?.[1]); return Number.isFinite(v) ? v : -Infinity }
  return { peak: of(/Peak:\s+(-?[\d.]+) dBFS/), lufs: of(/I:\s+(-?[\d.]+) LUFS/) }
}

/** Sets a clip's loudest sample to AIM_DB by one gain and puts it in the pack. One over the ceiling never gets there. */
function publish(from: string, name: string, kbps: string, channels: number) {
  const gain = AIM_DB - measure(from).peak, made = join(RAW, `${name}.out.mp3`), file = `intro/${name}.mp3`
  ffmpeg(['-i', from, '-af', `volume=${gain.toFixed(2)}dB`, '-ac', String(channels), '-ar', '44100', '-c:a', 'libmp3lame', '-b:a', kbps, made])
  const got = measure(made)
  if (!(got.peak <= PEAK_DB)) throw new Error(`${name} peaks at ${got.peak} dBFS, over ${PEAK_DB}`)
  const bytes = readFileSync(made)
  writeFileSync(join(PACK, file), bytes)
  return { file, version: hash(bytes, 8), seconds: Number(probeDuration(made).toFixed(3)), peak: got.peak, lufs: got.lufs }
}

function readTable(): ClipTable {
  if (!existsSync(TABLE)) return { score: {}, voice: {} }
  const text = readFileSync(TABLE, 'utf8')
  return JSON.parse(text.slice(text.indexOf('/*json*/') + 8, text.lastIndexOf('/*end*/')))
}

function writeTable(table: ClipTable) {
  const sorted = Object.fromEntries(Object.entries(table).map(([k, v]) => [k, Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1)))]))
  writeFileSync(TABLE, `// Made by games/voxels-world/sound/intro-audio.ts: do not edit. Each clip under engine/page/sound/ai/, its length, its loudest
// peak (dBFS) and its loudness (LUFS). \`loop\` is how much of it goes round; \`words\` is what a voice says.
export interface IntroClip { file: string; version: string; seconds: number; peak: number; lufs: number; source: string; loop?: number; words?: string }
export const INTRO_CLIPS: { score: Record<string, IntroClip>; voice: Record<string, IntroClip> } = /*json*/${JSON.stringify(sorted, null, 2)}/*end*/
`)
}

async function score(ids: Set<string> | null, force: boolean, dry: boolean) {
  /** The kept take of each entry that has a prompt. An entry without one names, in `take`, one that has. */
  const raws = new Map<string, string>()
  for (const s of INTRO_SCORE) if (s.prompt) raws.set(s.id, join(RAW, `score-${s.id}-${hash(LYRIA + s.prompt)}.mp3`))
  const want = INTRO_SCORE.filter((s) => !ids || ids.has(s.id))
  const missing = [...new Set(want.map((s) => s.take ?? s.id))].filter((id) => force || !existsSync(raws.get(id)!))
  console.log(`score: ${want.length} clips, ${missing.length} Lyria calls${missing.length ? ` (${missing.join(', ')})` : ''}`)
  if (dry) return
  const apiKey = missing.length ? resolveApiKey() : null
  await Promise.all(missing.map(async (id) => {
    const { prompt } = INTRO_SCORE.find((s) => s.id === id) as { prompt: string } // (`missing` holds only entries with a prompt.)
    writeFileSync(raws.get(id)!, (await generateLyriaClip({ apiKey, model: LYRIA, prompt })).bytes)
  }))
  const table = readTable()
  for (const s of want) {
    const cut = join(RAW, `${s.id}.cut.wav`), to = s.bars ? s.from + s.bars * 4 * 60 / INTRO_BPM : s.to!, // (An entry is `bars` long, or ends at `to`.)
      long = Number((to - s.from).toFixed(3))
    // A loop ends on a beat and starts on one; a short fade at each end keeps the seam from clicking.
    ffmpeg(['-i', raws.get(s.take ?? s.id)!, '-af', [
      `atrim=${s.from}:${to}`, 'asetpts=PTS-STARTPTS', ...(s.backwards ? ['areverse'] : []),
      ...(s.bars ? [level(-22, 7), 'apad', `atrim=0:${long}`] : []),
      'afade=t=in:d=0.004', `afade=t=out:st=${(long - 0.02).toFixed(3)}:d=0.02`].join(','), cut])
    const clip = table.score[s.id] = { ...publish(cut, s.id, '112k', 2), ...(s.bars ? { loop: long } : {}), source: LYRIA }
    console.log(`score/${s.id}: ${clip.seconds} s, peak ${clip.peak} dBFS, ${clip.lufs} LUFS`)
  }
  writeTable(table)
}

/** Every line of the mission that is spoken: its name, who says it, what it is heard through. */
export async function introLines(): Promise<IntroLine[]> {
  const { LINES, lineId } = await import('../places/sf/intro/radio.ts')
  const act = Object.entries(LINES).flatMap(([cue, lines]) => lines.map(([who, words], i) => ({ id: lineId(cue, i), who, words, over: INTRO_CAST[who].over })))
  return [...act, ...Object.entries(MACK_LINES).map(([id, words]) => ({ id: 'mack-' + id, who: 'Mack' as const, words, over: 'room' }))]
}

/** What a voice is heard through. A police radio opens and closes with a burst of the recorded static. */
export function treat(from: string, over: string, to: string) {
  const trim = 'silenceremove=start_periods=1:start_threshold=-45dB,areverse,silenceremove=start_periods=1:start_threshold=-45dB,areverse'
  const start = `aresample=44100,aformat=channel_layouts=mono,${trim}`
  if (over !== 'radio') {
    const band = over === 'phone' ? 'highpass=f=230,lowpass=f=3700,' : ''
    ffmpeg(['-i', from, '-af', `${start},${band}acompressor=threshold=-24dB:ratio=3:attack=5:release=120:makeup=3,${level(-21, 5)}`, to])
    return
  }
  const squelch = join(PACK, 'sfx/radio_static_0.mp3'), db = (-19 - measure(squelch).peak).toFixed(1)
  const burst = (n: number, long: number) => `[${n}:a]aresample=44100,aformat=channel_layouts=mono,atrim=0:${long},asetpts=PTS-STARTPTS,highpass=f=500,lowpass=f=3400,volume=${db}dB,afade=t=out:st=${long / 2}:d=${long / 2}[s${n}]`
  const voice = `[0:a]${start},highpass=f=340:p=2,lowpass=f=3000:p=2,acompressor=threshold=-28dB:ratio=8:attack=3:release=90:makeup=6,${level(-21, 5)}[v]`
  ffmpeg(['-i', from, '-i', squelch, '-i', squelch, '-filter_complex', `${voice};${burst(1, 0.12)};${burst(2, 0.2)};[s1][v][s2]concat=n=3:v=0:a=1[o]`, '-map', '[o]', to])
}

async function say(key: string | null, who: Speaker, words: string) {
  const { voice, style } = INTRO_CAST[who]
  const res = await fetch('https://generativelanguage.googleapis.com/v1beta/interactions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key! } /* Not checked: with no key found, the API refuses the word "null". */,
    body: JSON.stringify({
      model: SPEECH,
      response_format: { type: 'audio' },
      generation_config: { speech_config: [{ voice }] },
      input: [{ type: 'user_input', content: [{ type: 'text', text: words, annotations: [{ type: 'speech_metadata', style }] }] }],
    }),
  })
  if (!res.ok) throw new Error(`speech HTTP ${res.status}: ${(await res.text()).replace(/\s+/g, ' ').slice(0, 240)}`)
  const got = extractAudioFromInteraction(await res.json() as Interaction)
  if (!got || got.bytes.length < 4096) throw new Error('the speech model sent no audio')
  return got.bytes
}

/** Asks for nothing unless `spend`, never for more than `most`, and never again for a take that is kept. */
async function voices(ids: Set<string> | null, force: boolean, spend: boolean, most: number) {
  const lines = (await introLines()).filter((l) => !ids || ids.has(l.id)).map((l) => {
    const { voice, style } = INTRO_CAST[l.who]
    return { ...l, raw: join(RAW, `voice-${l.id}-${hash(JSON.stringify([SPEECH, voice, style, l.words]))}.wav`) }
  })
  const missing = new Set(lines.filter((l) => force || !existsSync(l.raw)))
  const seconds = [...missing].reduce((n, l) => n + l.words.split(/\s+/).length * 0.36, 0)
  console.log(`voices: ${lines.length} lines, ${missing.size} calls to ${SPEECH}, about ${Math.round(seconds)} s of speech, about $${(seconds * SPEECH_USD).toFixed(3)}`)
  if (missing.size > most) throw new Error(`${missing.size} calls is over the cap of ${most}`)
  if (missing.size && !spend) {
    for (const l of missing) console.log(`  ${l.id} (${l.who}, ${l.over}): ${l.words}`)
    console.log('Nothing was asked for. Add --spend to make them.')
    return
  }
  const key = missing.size ? resolveApiKey() : null, table = readTable()
  for (const l of lines) {
    const heard = join(RAW, `${l.id}.voice.wav`)
    if (missing.has(l)) writeFileSync(l.raw, await say(key, l.who, l.words))
    treat(l.raw, l.over, heard)
    const clip = table.voice[l.id] = { ...publish(heard, l.id, '64k', 1), source: SPEECH, words: l.words }
    writeTable(table)
    console.log(`voice/${l.id}: ${clip.seconds} s, peak ${clip.peak} dBFS, ${clip.lufs} LUFS`)
  }
}

if (process.argv[1] === new URL(import.meta.url).pathname) {
  const args = process.argv.slice(2), after = (name: string) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : null }
  const ids = after('--id') ? new Set(after('--id')!.split(',')) : null, force = args.includes('--force')
  mkdirSync(join(PACK, 'intro'), { recursive: true })
  mkdirSync(RAW, { recursive: true })
  if (args[0] === 'voices') {
    const most = Number(after('--max-calls') ?? MOST_CALLS)
    if (!Number.isInteger(most) || most < 0 || most > MOST_CALLS) throw new Error(`--max-calls is a whole number from 0 to ${MOST_CALLS}`)
    await voices(ids, force, args.includes('--spend'), most)
  } else if (args[0] === 'score') await score(ids, force, args.includes('--dry-run'))
  else console.log('node games/voxels-world/sound/intro-audio.ts score|voices [--id a,b] [--force] [--dry-run | --spend [--max-calls n]]')
}
