// Which way round does a body turn, and does anything real decide it (#2962)?
// An exact half turn is as short either way, and both ways can look right. So
// the way itself is never a fault here. Each run is recorded again with the
// same stick direction written a full circle round (180 for -180 degrees).
// Check the controller's pivot decision separately from the observed facing.
import assert from 'node:assert/strict'
import type { CharacterAnimInstance } from '../../characters/character-anim.ts'
import { limbRigFor } from '../../characters/character-ik.ts'
import { replay, segmentsOf } from './replay.mjs'
import { save, type Trace } from '../../../scripts/motion-lab.ts'

type Segment = readonly [seconds: number, strength: number, yaw?: number]
export interface TurnOptions { rig?: string; donor?: string; fps?: number; seed?: number; segments?: readonly Segment[] }
type Draw = { inst: CharacterAnimInstance; t: number; p: { yaw: number } }
type Hooks = { draw?(state: Draw): void }
type Recorded = { trace: Trace; palettes: Uint8Array }
// replay.mjs has no types, and its defaults do not show the options without one.
const record = replay as unknown as (options: TurnOptions & { scenario: string }, hooks: Hooks) => Recorded
type Sample = { frame: number; time: number; facing: number; speed: number; clip: number; clipTime: number
  input: { strength: number; yaw: number }; held: number[]; shoes: { heightCm: number }[] }

/** What the free turn of kits/characters/character-anim.ts (`MAX_FREE_TURN`) never passes (radians a second). */
const FASTEST = 14
const DEGREES = 180 / Math.PI
const wrap = (a: number) => a - 2 * Math.PI * Math.round(a / (2 * Math.PI))
const round = (a: number, places = 3) => Number(a.toFixed(places))

/** The first change of heading on the move: what was asked, what the body stood on, and how it went round. */
function firstTurn(options: TurnOptions, segments: readonly Segment[], hooks: Hooks) {
  // By frame: how far each toe is ahead of the body (cm), as the choice reads it from the last pose, and the way it then holds.
  const ahead: number[][] = [], ways: number[] = []
  const run = record({ ...options, scenario: 'reverse', segments }, { draw(state) {
    hooks.draw?.(state)
    const { inst } = state, rig = limbRigFor(inst.asset)
    ahead.push([rig.toeL, rig.toeR].map((toe) => -10 * inst.variety.heightScale * inst.worldMats[toe * 16 + 14]))
    ways.push(inst.pivotWay)
  } })
  const { trace } = run, frames = trace.frames as unknown as Sample[]
  const at = frames.findIndex((f, i) => i > 0 && f.input.strength > 0 && frames[i - 1].input.strength > 0 && f.input.yaw !== frames[i - 1].input.yaw)
  assert.ok(at > 0, 'Expected a change of heading on the move')
  const now = frames[at], last = frames[at - 1]
  const end = frames.findIndex((f, i) => i > at && (f.input.yaw !== now.input.yaw || !f.input.strength))
  const steps = frames.slice(at, end < 0 ? undefined : end).map((f, i) => ({ frame: at + i, by: wrap(f.facing - frames[at + i - 1].facing) }))
  const first = steps.find(({ by }) => Math.abs(by) > 1e-4)
  assert.ok(first, 'The body never turned')
  const fastest = steps.reduce((a, b) => Math.abs(b.by) > Math.abs(a.by) ? b : a)
  const asked = wrap(now.input.yaw - last.facing), way = Math.sign(first.by), lower = last.shoes[0].heightCm <= last.shoes[1].heightCm ? 0 : 1
  const take = trace.clips[last.clip]
  return { run, reading: {
    frame: at, time: now.time, askedDegrees: round(Math.abs(asked) * DEGREES), way: way > 0 ? 'clockwise' : 'anticlockwise',
    // How much further than the other way round it goes: nothing at an exact half turn, and less than nothing the shorter way.
    furtherDegrees: round((Math.sign(asked) === way ? 2 : -2) * (Math.abs(asked) - Math.PI) * DEGREES),
    pivotWay: ways[at], speed: round(last.speed), take: `${take.pack} / ${take.take}`, takeTime: round(last.clipTime, 4),
    lowerShoe: lower ? 'rightFoot' : 'leftFoot', soleCm: last.shoes.map((s) => round(s.heightCm, 2)), toeAheadCm: ahead[at - 1].map((cm) => round(cm, 1)),
    held: now.held, fastest: { frame: fastest.frame, radiansASecond: round(Math.abs(fastest.by) * trace.fps) },
  } }
}

export type TurnFinding = {
  stage: 'controller'; symptom: 'rounding chose the way' | 'opposite facing' | 'facing jumped'
  run: 'pair' | 'baseline' | 'candidate'; state: 'pivotWay' | 'facing'
  frame: number; time: number; value: number; limit: number; unit: string
}

export function diagnoseTurn({ segments = segmentsOf.reverse as unknown as readonly Segment[], ...options }: TurnOptions = {}, hooks: Hooks = {}) {
  const circle = (yaw = 0) => yaw - 2 * Math.PI * Math.sign(yaw)
  const a = firstTurn(options, segments, hooks)
  const b = firstTurn(options, segments.map(([seconds, strength, yaw]) => [seconds, strength, circle(yaw)]), hooks)
  assert.equal(b.reading.frame, a.reading.frame)
  const findings: TurnFinding[] = [], { frame, time } = a.reading, { fps } = a.run.trace
  if (a.reading.way !== b.reading.way) {
    const oppositePivots = a.reading.pivotWay * b.reading.pivotWay < 0
    findings.push({ stage: 'controller', run: 'pair', frame, time,
      symptom: oppositePivots ? 'rounding chose the way' : 'opposite facing', state: oppositePivots ? 'pivotWay' : 'facing',
      value: 2, limit: 1, unit: 'ways round for one stick direction' })
  }
  // Going the other way is one thing. Getting there without the frames between is another, either way round.
  for (const [run, { fastest }] of [['baseline', a.reading], ['candidate', b.reading]] as const) {
    if (fastest.radiansASecond <= FASTEST + 0.01) continue
    findings.push({ stage: 'controller', run, symptom: 'facing jumped', state: 'facing', frame: fastest.frame, time: fastest.frame / fps,
      value: fastest.radiansASecond, limit: FASTEST, unit: 'rad/s' })
  }
  findings.sort((x, y) => x.frame - y.frame)
  return { rig: a.run.trace.rig, fps, seed: a.run.trace.seed, turn: a.reading, sameStick: b.reading, findings, runs: [a.run, b.run] as const }
}

if (import.meta.main) {
  try {
    const options = JSON.parse(process.argv[2] ?? '{}') as TurnOptions
    for (const key of Object.keys(options)) assert.ok(['rig', 'donor', 'fps', 'seed', 'segments'].includes(key), 'Unknown option ' + key)
    for (const fps of options.fps ? [options.fps] : [30, 60, 120]) {
      const { runs, ...found } = diagnoseTurn({ ...options, fps })
      const [baseline, candidate] = runs.map((run) => save(run).run)
      // Both saved runs, to be watched beside each other: only a person can say whether either way looks wrong.
      const play = `node scripts/motion-lab.ts motion_play '${JSON.stringify({ baseline, candidate, time: Math.max(0, found.turn.time - 0.2), seconds: 1 })}'`
      console.log(JSON.stringify({ ...found, baseline, candidate, play,
        rerun: `node kits/test/motion/turn-diagnosis.ts '${JSON.stringify({ ...options, fps })}'` }, null, 2))
    }
  } catch (err) {
    console.error((err as Error).message)
    process.exitCode = 1
  }
}
