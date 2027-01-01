// Moving, local person on the Wasm course (#2970). Same approach and
// release frame for every hold. Distances in cells, time since release.
import assert from 'node:assert/strict'
import { BODY, person } from '../../../engine/page/person.ts'
import type { FootSound } from '../../../engine/page/sound/environment.ts'
import { read, type Told } from '../../../engine/page/told.ts'
import { MATERIALS } from '../../../engine/rules/blows.ts'
import { createSimClock, setActiveSimClock } from '../../../engine/runtime/sim-clock.ts'
import { createChargedJump } from '../../characters/charged-jump.ts'
import { course, FLOOR, START } from './course.mjs'

const holds = { normal: 0, tap: 0.1, short: 0.4, full: 0.8, cancel: 0.8 }
type Shot = keyof typeof holds
type Rate = 30 | 60 | 120 | 144 | 165 | 240
const ROOF = 23 // 2.3 m above the pad, less headroom than even a tap needs
const steel = MATERIALS.indexOf('steel')

export function jumpCourse(shot: Shot, fps: Rate, ceiling = false, offsetFrames = 0) {
  const scene = course({ fps })
  const { me, core } = scene
  const heard: FootSound[] = scene.heard
  const action = createChargedJump(me)
  if (ceiling) scene.put([[-20, ROOF, 0, 20, ROOF + 5, 220]], steel)
  let presses = 0
  const advance = (jump = false) => { scene.step(jump ? ['KeyW', 'Space'] : ['KeyW']) }
  const frame = (held: boolean) => {
    if (shot === 'normal') {
      advance(held)
      if (held) presses++
    } else if (action.step(held, 1 / fps, advance) !== undefined) presses++
  }
  const holdSteps = Math.ceil(holds[shot] * fps)
  for (let i = fps + offsetFrames; i > 0; i--) {
    if (shot === 'cancel' && i === Math.round(fps / 5)) action.cancel()
    frame(i <= holdSteps)
    assert.ok(!me.aloft, 'left the ground before release')
  }
  assert.equal(presses, 0)
  const start = me.feet!.at
  let apex = 0, apexMs = 0, maxTop = 0, launch = 0, releaseSteps = 0
  let contact: { ms: number; speed: number; y: number; material: string } | null = null
  let landing: { ms: number; speed: number; forward: number } | null = null
  let beforeEnd = 0
  // Leave time for the real landing take to finish and for a further
  // half-second of forward movement under control.
  for (let step = 1; step <= fps * 4; step++) {
    frame(shot === 'normal' && step === 1)
    const ms = Math.round(step * 1000 / fps)
    const told = read(new Uint32Array(core.memory.buffer, core.bodies_words(), core.bodies_said()))
    assert.equal(told.edits.length, 0, 'no terrain edits during the jump')
    const runner = told.moves.find(m => m.id === me.id)
    assert.ok(runner)
    // Upright walker on a level pad. Bound the collision box at each
    // controller sample, independently of the shoe/landing animation.
    maxTop = Math.max(maxTop, runner.pos[1] + BODY[1] / 2 - FLOOR)
    const rise = me.feet!.at[1] - start[1]
    if (step === 1) {
      releaseSteps = core.bodies_last_steps()
      launch = rise * fps // mean vertical speed over the release frame
    }
    if (rise > apex) { apex = rise; apexMs = ms }
    const hit = told.struck.find(h => h.a === me.id && h.b === 0 && h.way[1] < -0.9 && h.took[0] > 0)
    if (hit && !contact) {
      const [x, y, z] = hit.at
      assert.ok(core.world_stops(Math.floor(x), FLOOR + ROOF, Math.floor(z)), 'solid above contact')
      contact = { ms, speed: hit.speed, y: y - FLOOR, material: MATERIALS[hit.kindB & 15] }
    }
    const event = !landing && heard.find(e => e.kind === 'land')
    if (event) {
      landing = { ms, speed: event.speed, forward: start[2] - event.at[2] }
    }
    if (step === Math.round(fps * 3.5)) beforeEnd = me.feet!.at[2]
  }
  return {
    fps, shot, ceiling, presses, releaseSteps, launch, apex, apexMs, maxTop, contact, landing,
    landings: heard.filter(e => e.kind === 'land').length,
    grounded: !me.aloft && !me.climbing && !me.isDown,
    endY: me.feet!.at[1] - FLOOR, recoveredDistance: beforeEnd - me.feet!.at[2],
    approach: START[1] - start[2],
  }
}

type Page = Parameters<typeof person>[0]

/** The same pad with physics as the page's worker runs it: one step out at a
 * time, answered `late` frames after it was asked. Bodies come and go as the
 * person asks. `physics` alone is an answer that comes before the next frame,
 * of the time since the last one or of so many solver steps.
 * With `poses` the person also hears where it is to be drawn, as in a live page.
 * The play clock goes by the frames, not by how fast the test runs. */
export function workerPad({ fps, blocks = [], poses = false, ...page }: { fps: number; blocks?: number[][]; poses?: boolean } & Pick<Partial<Page>, 'own' | 'dead'>) {
  const { core, put, me: { id: first } } = course({ fps, blocks: blocks as never[] })
  core.living_vanish(first)
  const keys = new Set<string>()
  let sent: Parameters<Page['send']>[0][] = [], press: ((code: string) => boolean) | undefined
  let reply: (() => void) | null = null, due = 0, frames = 0, owed = 0
  setActiveSimClock(createSimClock({ nowWallMs: () => 1000 + frames * 1000 / fps }))
  const me = person({
    send(ask) { sent.push(ask) }, wake() {}, own: false, seed: 1, hud: {} as Page['hud'], folk: { from: [] } as unknown as Page['folk'],
    kind: (x, y, z) => core.world_kind(Math.floor(x), Math.floor(y), Math.floor(z)),
    pose: { x: START[0] / 10, y: FLOOR / 10 + 1.7, z: START[1] / 10, yaw: 0, pitch: 0 },
    input: { push(layer: { key?: typeof press }) { press = layer.key; return () => {} }, turn: () => [0, 0], held: (code: string) => keys.has(code), stick: [0, 0], thumb: null } as unknown as Page['input'],
    ...page,
  })
  const motor = (id: number, numbers: ArrayLike<number>) => {
    new Float32Array(core.memory.buffer, core.edits_room(numbers.length), numbers.length).set(numbers)
    core.living_motor(id, numbers.length)
  }
  const pad = {
    me, put, late: 0,
    press(code: string) { press?.(code) },
    /** The answer to the step that is out, before another is asked. */
    answer() { reply?.(); reply = null },
    /** Returns the solver steps run now. */
    physics(change: (told: Told) => Told = told => told, count = Math.min(owed, 0.1) * 120): number {
      if (reply && frames >= due) { reply(); reply = null }
      if (reply) return 0
      me.asked(0)
      let figure = 0
      for (const { vanish, figure: body, motor: to, place, kick, walk } of sent) {
        if (vanish) core.living_vanish(vanish)
        if (body) { core.living_figure(...body.low, ...body.size); figure = core.living_last(); motor(figure, body.motor) }
        if (to?.numbers) motor(to.id, to.numbers)
        if (place) core.living_place(place.id, ...place.at, ...place.rot)
        if (kick) core.living_kick(kick.id, ...kick.speed)
        if (walk) core.living_walk(walk.id, walk.heading, walk.go, walk.side, walk.rise, walk.jump ? 1 : 0)
      }
      sent = []
      const words = core.bodies_advance(count / 120), steps: number = core.bodies_last_steps()
      owed = 0
      const told = change(structuredClone(read(new Uint32Array(core.memory.buffer, core.bodies_words(), words))))
      const ptr = core.bodies_draw_moves(), drawn = new Uint32Array(core.memory.buffer, ptr, 2 + new Uint32Array(core.memory.buffer, ptr, 2)[1]).slice()
      const simDt: number = core.bodies_last_pose_dt(), horizon: number = core.bodies_pose_horizon()
      reply = () => {
        me.heard({ step: true, steps, bodies: 1, ...(poses ? { drawMoves: drawn, simDt, poseHorizon: horizon } : {}), ...(figure ? { figure, spawned: figure } : {}) } as Parameters<typeof me.heard>[0], told)
        if (poses) for (const m of read(drawn).moves) if (m.id === me.id) me.drawn(m.pos, simDt, horizon)
      }
      due = frames + pad.late
      if (!pad.late) { reply(); reply = null }
      return steps
    },
    frame(held: string[] = [], change?: Parameters<typeof pad.physics>[0]): number {
      for (const code of held) if (!keys.has(code)) { keys.add(code); press?.(code) }
      for (const code of [...keys]) if (!held.includes(code)) keys.delete(code)
      me.frame(1 / fps)
      frames++
      owed += 1 / fps
      return pad.physics(change)
    },
  }
  me.walk(true)
  return pad
}

if (import.meta.main) {
  const fps = Number(process.argv[2] ?? 60)
  if ((fps !== 30 && fps !== 60 && fps !== 120) || process.argv.length > 3) {
    console.error('Usage: node kits/test/motion/charged-jump.ts [30|60|120]')
    process.exit(1)
  }
  const rows: ReturnType<typeof jumpCourse>[] = []
  for (const shot of ['normal', 'tap', 'short', 'full', 'cancel'] as const) rows.push(jumpCourse(shot, fps))
  for (const shot of ['tap', 'short', 'full'] as const) rows.push(jumpCourse(shot, fps, true))
  console.log(`${fps} Hz • cells, cells/s and ms since release • recovery is distance in the final 0.5 s`)
  console.table(rows.map(r => ({
    shot: r.shot, roof: r.ceiling ? 'steel' : 'open', jumps: r.presses,
    launch: r.presses ? +r.launch.toFixed(2) : '-', apex: +r.apex.toFixed(3), apexMs: r.apexMs || '-',
    hitMs: r.contact?.ms ?? '-', hitSpeed: r.contact?.speed.toFixed(2) ?? '-',
    landMs: r.landing?.ms ?? '-', landSpeed: r.landing?.speed.toFixed(2) ?? '-',
    recovery: r.grounded ? +r.recoveredDistance.toFixed(2) : 'unsettled',
  })))
}
