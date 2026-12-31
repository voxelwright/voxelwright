// The edit: `film.json` of a production, what is wrong with it, and the picture cut from it. Pure but for `load` and `cut`.
//
//   { "title": "…", "frames": 3576, "song": { "file": "song.wav", "gain": -4.6 },
//     "shots": [{ "take": "bridge", "at": 0, "from": 0 }, { "take": "cafe", "at": 250, "from": 1.35 }, …],
//     "overlays": [{ "id": "order", "from": 250, "to": 499, "show": 263, "title": "New Order", "body": "…" }],
//     "jumps": [3127] }
//
// `at` is the film frame a shot starts on; it runs to the next one. `from` is where in the take (seconds) it starts.
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { spawnSync, type SpawnSyncReturns } from 'node:child_process'
import { join } from 'node:path'

export const FPS = 60
export const CODEC = ['-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-color_range', 'tv']

/** One shot of the edit: its take, the film frame it starts on, and where in the take (seconds) it starts. */
export interface Shot { take: string; at: number; from: number }

/** One overlay, on the film frames `[from, to)`. What the rest of it says: overlay.ts. */
export interface Overlay {
  id: string
  from: number
  to: number
  /** The film frame the notification comes in on, and the one the pull-back starts on. */
  show?: number
  back?: number
  scale?: number
  title?: string
  body?: string
  button?: string
  tab?: string
  address?: string
  note?: string
}

/** `film.json`. `song` is for the production's own sound.py. */
export interface Plan {
  title?: string
  frames: number
  song?: { file: string; gain?: number }
  shots: Shot[]
  overlays?: Overlay[]
  /** Film frames where the picture may leap inside a shot, such as an explosion. */
  jumps?: number[]
}

/** A shot as the edit uses it: how many frames, and which frame of the take is its first. */
export interface Span { take: string; at: number; frames: number; first: number }

/** What is seen of a shot's motion: the frames that stand still, those that leap, and how much it moves at its median. */
export interface ShotMotion { take: string; at: number; frames: number; move: number; still: number[]; leap: number[] }

/** The fields of ffprobe's stream record that `inspect` reads. */
interface ProbedStream { codec_type: string; width?: number; height?: number; pix_fmt?: string; color_space?: string; color_range?: string; r_frame_rate?: string }

/** Each shot with its length and the frames of its take that it uses: `{ take, at, frames, first }`. */
export const spans = (plan: Plan): Span[] => plan.shots.map((s, i) => ({ take: s.take, at: s.at, frames: (plan.shots[i + 1]?.at ?? plan.frames) - s.at, first: Math.round(s.from * FPS) }))

/** What is wrong with a plan, as sentences. `length(take)` is how many frames a take has, or null when there is none. */
export function problems(plan: Plan, length: (id: string) => number | null): string[] {
  const out: string[] = []
  if (!Number.isInteger(plan.frames) || plan.frames <= 0) return ['frames: the film needs its length, in frames']
  if (!plan.shots?.length) return ['shots: there are none']
  if (plan.shots[0].at !== 0) out.push(`${plan.shots[0].take}: the first shot starts on frame ${plan.shots[0].at}, not 0`)
  for (const s of spans(plan)) {
    if (!Number.isInteger(s.at) || !Number.isFinite(s.first) || s.first < 0) { out.push(`${s.take}: "at" is a whole frame and "from" is seconds into the take`); continue }
    if (s.frames <= 0) { out.push(`${s.take}: starts on ${s.at}, at or after the next shot`); continue }
    const n = length(s.take)
    if (n === null) out.push(`${s.take}: no such take in takes/keep`)
    else if (s.first + s.frames > n) out.push(`${s.take}: needs frames ${s.first} to ${s.first + s.frames}, and the take has ${n}`)
  }
  let last = 0
  for (const o of plan.overlays ?? []) {
    if (!(o.from >= last && o.to > o.from && o.to <= plan.frames)) out.push(`overlay ${o.id}: ${o.from} to ${o.to} is out of order or outside the film`)
    last = o.to
  }
  return out
}

/** ffmpeg's inputs and filter for the picture: the takes trimmed to the frame and joined. */
export function graph(plan: Plan, file: (id: string) => string): { inputs: string[]; filter: string } {
  const list = spans(plan)
  const parts = list.map((s, i) => `[${i}:v]trim=start_frame=${s.first}:end_frame=${s.first + s.frames},setpts=PTS-STARTPTS,format=yuv420p,setsar=1[v${i}]`)
  return { inputs: list.flatMap((s) => ['-i', file(s.take)]), filter: `${parts.join(';')};${list.map((_, i) => `[v${i}]`).join('')}concat=n=${list.length}:v=1:a=0[v]` }
}

/** The film with its composited frames put in: `[from, to)` of the picture, or of an overlay's own frames. */
export function pieces(plan: Plan): { from: number; to: number; overlay?: string }[] {
  const out: ReturnType<typeof pieces> = []; let at = 0
  for (const o of plan.overlays ?? []) { if (o.from > at) out.push({ from: at, to: o.from }); out.push({ from: o.from, to: o.to, overlay: o.id }); at = o.to }
  if (at < plan.frames) out.push({ from: at, to: plan.frames })
  return out
}

/** What a command printed, by the encoding asked for. */
interface Printed { utf8: string; buffer: NonSharedBuffer }
/** Runs a command to its end and throws on a failure, with its last words. What it printed is text, or bytes if asked for. */
export const run = <E extends keyof Printed = 'utf8'>(cmd: string, args: readonly string[], opts: { encoding?: E; maxBuffer?: number } = {}) => {
  const r = spawnSync(cmd, args, { encoding: 'utf8', maxBuffer: 1 << 28, ...opts })
  if (r.error) throw r.error
  if (r.status) throw new Error(`${cmd} ${r.status}: ${String(r.stderr).slice(-1500)}`)
  return r as SpawnSyncReturns<Printed[E]>
}
export const take = (dir: string, id: string) => join(dir, 'takes', 'keep', `${id}.mp4`)
export const count = (file: string) => (existsSync(file) ? Number(run('ffprobe', ['-v', 'error', '-select_streams', 'v', '-count_packets', '-show_entries', 'stream=nb_read_packets', '-of', 'csv=p=0', file]).stdout.trim().replace(',', '')) : null)

/** Reads a production's plan and refuses one that does not add up. */
export function load(dir: string): Plan {
  const plan: Plan = JSON.parse(readFileSync(join(dir, 'film.json'), 'utf8')), wrong = problems(plan, (id) => count(take(dir, id)))
  if (wrong.length) throw new Error(`film.json:\n  ${wrong.join('\n  ')}`)
  mkdirSync(join(dir, 'cut'), { recursive: true })
  return plan
}

/** cut/picture.mp4: the shots joined, no overlays, no sound. */
export function cut(dir: string) {
  const plan = load(dir), g = graph(plan, (id) => take(dir, id)), out = join(dir, 'cut', 'picture.mp4')
  run('ffmpeg', ['-v', 'error', '-y', ...g.inputs, '-filter_complex', g.filter, '-map', '[v]', '-c:v', 'libx264', '-crf', '10', '-preset', 'veryfast', ...CODEC, out])
  return out
}

/** The finished film: the picture with its overlays in, and cut/master.wav. */
export function finish(dir: string, out: string) {
  const plan = load(dir), cutDir = join(dir, 'cut'), master = join(cutDir, 'master.wav'), inputs: string[] = [], parts: string[] = [], names: string[] = []
  if (!existsSync(master)) throw new Error('no cut/master.wav: run the production\'s sound.py first')
  pieces(plan).forEach((p, i) => {
    if (p.overlay) inputs.push('-framerate', String(FPS), '-i', join(cutDir, `over-${p.overlay}`, '%05d.png')); else inputs.push('-i', join(cutDir, 'picture.mp4'))
    parts.push(p.overlay
      ? `[${i}:v]trim=end_frame=${p.to - p.from},setpts=PTS-STARTPTS,scale=out_color_matrix=bt709:out_range=tv:flags=lanczos+accurate_rnd,format=yuv420p,setsar=1[v${i}]`
      : `[${i}:v]trim=start_frame=${p.from}:end_frame=${p.to},setpts=PTS-STARTPTS,format=yuv420p,setsar=1[v${i}]`)
    names.push(`[v${i}]`)
  })
  const filter = `${parts.join(';')};${names.join('')}concat=n=${names.length}:v=1:a=0[v]`
  run('ffmpeg', ['-v', 'error', '-y', ...inputs, '-i', master, '-filter_complex', filter, '-map', '[v]', '-map', `${names.length}:a`, '-r', String(FPS), '-c:v', 'libx264', '-profile:v', 'high', '-preset', 'slow', '-crf', '16', '-maxrate', '24M', '-bufsize', '36M', '-g', '60', ...CODEC, '-c:a', 'aac', '-b:a', '320k', '-ar', '48000', '-movflags', '+faststart', '-map_metadata', '-1', out])
  return out
}

// ── the finished file, looked at by numbers ──

const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[xs.length >> 1]
/** Frames that stand still or leap inside a shot. `diffs[f]` is how much frame f differs from the one before (mean grey level). */
export function motion(diffs: number[], plan: Plan): ShotMotion[] {
  const out: ShotMotion[] = []
  for (const s of spans(plan)) {
    const d = diffs.slice(s.at + 1, s.at + s.frames)
    if (!d.length) continue
    const near = d.map((_, i) => median(d.slice(Math.max(0, i - 6), i + 7)))
    const still = d.flatMap((v, i) => (near[i] > 0.05 && v < 0.12 * near[i] ? [s.at + 1 + i] : [])), leap = d.flatMap((v, i) => (v > 4 * near[i] + 2 ? [s.at + 1 + i] : []))
    out.push({ take: s.take, at: s.at, frames: s.frames, move: +median(d).toFixed(2), still, leap: leap.filter((f) => !(plan.jumps ?? []).includes(f)) })
  }
  return out
}

/** Everything the finished file is checked for. `wrong` is empty when it passes. */
export function inspect(dir: string, file: string) {
  const plan = load(dir), wrong: string[] = []
  const { streams }: { streams: ProbedStream[] } = JSON.parse(run('ffprobe', ['-v', 'error', '-show_streams', '-of', 'json', file]).stdout), v = streams.find((s) => s.codec_type === 'video'), a = streams.find((s) => s.codec_type === 'audio')
  const want = { width: 1920, height: 1080, pix_fmt: 'yuv420p', color_space: 'bt709', color_range: 'tv', r_frame_rate: `${FPS}/1` }
  for (const [k, x] of Object.entries(want) as [keyof typeof want, string | number][]) if (v?.[k] !== x) wrong.push(`${k} is ${v?.[k]}, not ${x}`)
  if (!a) wrong.push('there is no sound')
  const W = 320, H = 180, raw = run('ffmpeg', ['-v', 'error', '-i', file, '-vf', `scale=${W}:${H}:flags=area,format=gray`, '-f', 'rawvideo', '-'], { encoding: 'buffer', maxBuffer: 1 << 30 }).stdout
  const n = raw.length / (W * H), diffs = [0]
  for (let f = 1; f < n; f++) { let sum = 0; for (let i = f * W * H, end = i + W * H; i < end; i++) sum += Math.abs(raw[i] - raw[i - W * H]); diffs.push(sum / (W * H)) }
  if (n !== plan.frames) wrong.push(`${n} frames, not ${plan.frames}`)
  const shots = motion(diffs, plan)
  for (const s of shots) {
    if (s.still.length) wrong.push(`${s.take}: the picture stands still on ${s.still.slice(0, 6).join(', ')}`)
    if (s.leap.length) wrong.push(`${s.take}: the picture leaps on ${s.leap.slice(0, 6).join(', ')} (put a wanted one, such as an explosion, in "jumps")`)
  }
  const loud = a ? run('ffmpeg', ['-hide_banner', '-nostats', '-i', file, '-map', '0:a', '-af', 'ebur128=peak=true', '-f', 'null', '-']).stderr : ''
  const lufs = Number(loud.match(/I:\s+(-?[\d.]+) LUFS(?![\s\S]*I:\s)/)?.[1]), peak = Number(loud.match(/Peak:\s+(-?[\d.]+) dBFS/)?.[1])
  if (a && !(lufs > -15.5 && lufs < -12.5)) wrong.push(`loudness is ${lufs} LUFS, not about -14`)
  if (a && !(peak <= -0.9)) wrong.push(`the peak is ${peak} dBTP, over -1`)
  return { frames: n, lufs, peak, shots, wrong }
}
