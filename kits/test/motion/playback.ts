// Draw two saved runs into one HTML file that plays them side by side (scripts/motion-lab.ts `motion_play`).
// Every picture is the saved mesh under a saved palette. No pose is made up between two samples.
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { stripTypeScriptTypes } from 'node:module'
import { Worker } from 'node:worker_threads'
import type { CharacterAsset } from '../../../engine/page/character-format.ts'
import { comparable } from './compare.mjs'
import { diagnose } from './doctor.mjs'
import type { Share } from './playback-worker.ts'

/** What playback reads of a recorded frame (replay.mjs `replay`). `at` is the root and `model` the placement, in world cells. */
export interface Frame {
  frame: number
  time: number
  at: number[]
  model: number[]
  clip: number
  clipTime: number
  blend: number
  shoes: { lowX: number; lowZ: number; heightCm: number }[]
}
export interface Trace {
  rig: string
  donor: string | null
  scenario: string
  seed: number
  fps: number
  clips: Record<string, { slot: string; pack: string; take: string }>
  frames: Frame[]
  commit?: string
  dirty?: boolean
}
export interface Run { trace: Trace; mesh: CharacterAsset; palettes: Uint8Array }

interface Finding { stage: string; symptom: string; joint: string; frame: number; time: number; value: number; limit: number; unit: string }

/** A sample as the page shows it. */
export interface Shot {
  frame: number
  take: string
  clipTime: number
  blend: number
  /** Sole heights over the road, left then right. */
  cm: number[]
  /** By view, each shoe's lowest point in the tile's pixels. */
  dots: { x: number; y: number }[][]
  /** The views side by side. */
  jpeg: string
}
/** What the page is given. Tick `i` is `i / fps` seconds into the runs, at the faster clock of the two. */
export interface Playback {
  scenario: string
  seed: number
  fps: number
  /** First tick drawn and one past the last. `length` is how many the runs have. */
  from: number
  to: number
  length: number
  /** Where the page opens. */
  open: number
  /** What the reopening command keeps besides the time. */
  request: { baseline: string; candidate: string; focus: string; seconds?: number }
  tile: { w: number; h: number; ox: number; oy: number; scale: number }
  views: { name: string; yaw: number }[]
  /** By tick from `from`: the world x and z that both cameras follow. */
  roots: [number, number][]
  sides: {
    name: string
    rig: string
    fps: number
    commit: string
    /** How to record the run again, on its commit. */
    record: string
    /** Ticks the run lasts. */
    length: number
    findings: (Finding & { tick: number })[]
    /** By tick from `from`, null where the run has no sample. */
    shots: (Shot | null)[]
  }[]
}
export interface PlayArgs { time?: number; focus?: string; seconds?: number }

const views = [{ name: 'Front', yaw: 0 }, { name: 'Three-quarter', yaw: 45 }, { name: 'Side', yaw: 90 }]
const cameras: Record<string, { scale: number; oy: number }> = {
  body: { scale: 13.5, oy: 272 }, feet: { scale: 26, oy: 272 }, arms: { scale: 30, oy: 460 },
}
const w = 240, h = 300
/** Poses drawn unless `seconds` asks for more: about ten seconds of work. */
const POSES = 360
/** And the most it may ask for, inside the minute that the bridge gives a job (engine/studio/motion.ts `callMotion`). */
const MOST = 1000

const finite = (values: unknown, length: number) => Array.isArray(values) && values.length === length && values.every(Number.isFinite)

/** Refuse a run whose digests agree but that cannot be placed on a clock or drawn. */
export function checkRun({ trace, mesh, palettes }: Run) {
  const { fps, frames, clips } = trace
  assert.ok([30, 60, 120].includes(fps), 'Malformed run: ' + fps + ' Hz')
  assert.ok(Array.isArray(frames) && frames.length, 'Malformed run: no frames')
  assert.equal(palettes.length, frames.length * mesh.jointNodes.length * 64, 'Malformed run: the palettes do not match the frames and the mesh')
  for (const [i, f] of frames.entries()) {
    assert.ok(f?.frame === i && f.time === i / fps, 'Malformed run: frame ' + i + ' is not at its time')
    assert.ok(finite(f.at, 3) && finite(f.model, 16) && clips?.[f.clip] && Array.isArray(f.shoes) && f.shoes.length === 2
      && f.shoes.every(s => finite([s?.lowX, s?.lowZ, s?.heightCm], 3)), 'Malformed run: frame ' + i + ' has no valid placement, take or shoes')
  }
  const joints = new Float32Array(palettes.buffer, palettes.byteOffset, palettes.length / 4)
  const bad = joints.findIndex(v => !Number.isFinite(v))
  assert.ok(bad < 0, 'Malformed run: invalid palette at frame ' + Math.floor(bad / (mesh.jointNodes.length * 16)))
}

/** The baseline's root at a tick, the same for both sides. Between two samples the camera moves straight from one to the other. */
function rootAt({ fps, frames }: Trace, time: number): number[] {
  const last = frames.length - 1
  const at = Math.min(time * fps, last), i = Math.floor(at + 1e-6), next = frames[Math.min(i + 1, last)].at
  const part = Math.max(0, at - i)
  return frames[i].at.map((v, k) => v + (next[k] - v) * (part < 1e-6 ? 0 : part))
}

const quote = (args: object) => "'" + JSON.stringify(args).replaceAll("'", "'\\''") + "'"
export const command = (name: string, args: object) => 'node scripts/motion-lab.ts ' + name + ' ' + quote(args)

/** Pictures of the poses, in their order. Two threads: one takes 17 s for a whole reversal at 30 and 60 Hz, and the reviewer waits. */
async function drawAll({ poses, ...share }: Share): Promise<string[]> {
  const parts = await Promise.all([0, 1].map(k => new Promise<string[]>((resolve, reject) => {
    const worker = new Worker(new URL('playback-worker.ts', import.meta.url), { workerData: { ...share, poses: poses.filter((_, i) => i % 2 === k) } })
    worker.once('message', resolve).once('error', reject).once('exit', () => reject(new Error('The drawing thread ended early')))
  })))
  return poses.map((_, i) => parts[i % 2][i >> 1])
}

export async function playback(a: Run, b: Run, ids: { baseline: string; candidate: string }, { time, focus = 'body', seconds }: PlayArgs = {}): Promise<Playback> {
  comparable(a.trace, b.trace)
  assert.ok(Object.hasOwn(cameras, focus), 'Invalid camera')
  const fps = Math.max(a.trace.fps, b.trace.fps)
  const sides = [a, b].map(run => {
    const every = fps / run.trace.fps
    const findings: Finding[] = diagnose(run.trace).findings
    return { run, every, length: run.trace.frames.length * every,
      findings: findings.map(({ stage, symptom, joint, frame, time, value, limit, unit }) =>
        ({ stage, symptom, joint, frame, time, value, limit, unit, tick: frame * every })).sort((l, r) => l.tick - r.tick) }
  })
  const length = Math.max(...sides.map(s => s.length))
  assert.ok(time === undefined || Number.isFinite(time) && time >= 0 && Math.round(time * fps) < length, 'Time outside replay')
  assert.ok(seconds === undefined || Number.isFinite(seconds) && seconds > 0, 'Expected a number of seconds over 0')
  const open = time === undefined ? (sides[1].findings[0] ?? sides[0].findings[0])?.tick ?? 0 : Math.round(time * fps)
  const each = 1 / sides[0].every + 1 / sides[1].every
  const span = Math.min(length, seconds === undefined ? Math.floor(POSES / each) : Math.max(1, Math.round(seconds * fps)))
  assert.ok(span * each <= MOST, 'Too much to draw. Ask for at most ' + Math.floor(MOST / each / fps * 10) / 10 + ' seconds')
  const from = Math.max(0, Math.min(length - span, open - Math.floor(span / 2))), to = from + span

  const { scale, oy } = cameras[focus], camera = { ox: w / 2, oy, scale }
  const anchors = Array.from({ length: span }, (_, i) => rootAt(a.trace, (from + i) / fps))
  const tile = { w, h, ...camera }
  const poses: Share['poses'] = []
  const drawn = sides.map(({ run: { trace }, every }, row) => anchors.map((anchor, i) => {
    const f = (from + i) % every ? undefined : trace.frames[(from + i) / every]
    if (!f) return null
    poses.push({ row, f, anchor })
    const { slot, pack, take } = trace.clips[f.clip]
    return { frame: f.frame, take: slot + ' · ' + take + ' (' + pack + ')', clipTime: f.clipTime, blend: f.blend, cm: f.shoes.map(s => s.heightCm),
      dots: views.map(({ yaw }) => f.shoes.map(s => {
        const turn = yaw * Math.PI / 180
        return { x: camera.ox - scale * ((s.lowX - anchor[0]) * Math.cos(turn) + (s.lowZ - anchor[2]) * Math.sin(turn)), y: oy - scale * s.heightCm / 10 }
      })) }
  }))
  const jpegs = await drawAll({ runs: [a, b].map(({ mesh, palettes }) => ({ mesh, palettes })), tile, views, poses })
  return {
    scenario: a.trace.scenario, seed: a.trace.seed, fps, from, to, length, open,
    request: { ...ids, focus, ...seconds !== undefined && { seconds } },
    tile, views, roots: anchors.map(([x, , z]) => [x, z]),
    sides: sides.map(({ run: { trace }, length, findings }, row) => {
      const { rig, donor, scenario, seed } = trace
      return { name: row ? 'Candidate' : 'Baseline', rig, fps: trace.fps, length, findings,
        commit: (trace.commit?.slice(0, 9) ?? 'unknown commit') + (trace.dirty ? ' with local changes' : ''),
        record: command('motion_replay', { rig, ...donor && { donor }, scenario, fps: trace.fps, seed }),
        // `poses` has the baseline's before the candidate's.
        shots: drawn[row].map(shot => shot && { ...shot, jpeg: jpegs.shift()! }) }
    }),
  }
}

/** One file with nothing outside it, for a browser with no server. */
export function writePage(path: string, data: Playback) {
  const read = (name: string) => readFileSync(new URL(name, import.meta.url), 'utf8')
  const parts: Record<string, string> = {
    DATA: JSON.stringify(data).replaceAll('<', '\\u003c'),
    SCRIPT: stripTypeScriptTypes(read('playback-page.ts')),
  }
  writeFileSync(path, read('playback.html').replace(/\/\*(DATA|SCRIPT)\*\//g, (_, name: string) => parts[name]), { mode: 0o600 })
}
