// #2969, test 2969-sustained-01. One held strike carries a sprinting runner
// through two intact light walls; a steel column stops them. Real controller,
// solver and clips. The switch only decides whether the core hears living_smash.
import assert from 'node:assert/strict'
import { BODY } from '../../../engine/page/person.ts'
import { read } from '../../../engine/page/told.ts'
import { MATERIALS } from '../../../engine/rules/blows.ts'
import { poweredStrike, SUSTAINED_MASS, type StrikeResult } from '../../combat/powered-strike.ts'
import { breachBand, breachPath } from './breach-path.ts'
import { course, FLOOR, START } from './course.mjs'

type Vec3 = [number, number, number]
export type Material = 'plaster' | 'glass' | 'wood'
export const rates = [30, 60, 120] as const
export type Rate = typeof rates[number]
export const orders = {
  'plaster-glass': ['plaster', 'glass'], 'glass-plaster': ['glass', 'plaster'],
  'plaster-wood': ['plaster', 'wood'], 'wood-plaster': ['wood', 'plaster'],
} as const satisfies Record<string, readonly Material[]>

// Cells and seconds unless named otherwise. Travel is the body centre's.
const THICK = { plaster: 2, glass: 3, wood: 3 }
const FIRST = 120, GAP = 70, HEIGHT = 32, HALF_WIDTH = 36 // the body is 4 wide and 14 tall
const COLUMN = { half: 12, depth: 24 }
const APPROACH = 8 // measure a wall from here before its face
const HALF_BODY = Math.max(BODY[0], BODY[2]) / 2
const PRESS = 0.8, RELEASE = 5.5, END = 6 // one press, Ready at 1.3 s, first face near 1.9 s
const SPRINT = ['KeyW', 'ShiftLeft']
const SKIN = 1 // cells round the body that still count as its own opening

/** Limits of the verdict. Each one is a choice, not a core constant. */
export const LIMITS = {
  speed: 37, // cells/s forward. A jog. Below it the run has become a stop.
  sideways: 1.5, // cells off the straight line
  height: 1, // cells off the floor
  upward: 20, // cells/s. A jump leaves at 38.
  // cells a walker's legs take by themselves (STEP_UP in engine/page/traverse.ts). On
  // the way back rubble lies in the holes. More than this needs a move, refused apart.
  rubble: 4,
  airborne: 0.1, // seconds without footing in a row
}

export interface Options {
  order?: keyof typeof orders
  materials?: readonly Material[] // instead of an order
  fps?: Rate
  /** Tell the core of the sustained run. Everything else stays the same. */
  on?: boolean
  /** one: the single hold. taps: a fresh press for each wall. early: one short press let go at the first wall, as today. */
  press?: 'one' | 'taps' | 'early' | 'between' | 'cancel'
  after?: 'steer' | 'back'
  // Controls. Each is one real change to the scene or the inputs.
  column?: 'missing' | 'broken'
  holes?: 'body' | 'all' // both walls were already open, or not there at all
  tall?: number // height of the walls, such as 9: under the strike's ray at chest height
  opened?: boolean // somebody else opens a doorway in each wall once it was seen intact
  pane?: boolean // and with it stands a pane of glass in front, for the runner to break in the wall's place
  low?: boolean // walls low enough to go over, with Space held at each
  /** The floor is `by` cells higher (or lower, below 0) from there on: behind a wall, or so many cells before the second one's face. */
  floor?: { by: number; from: 'first' | 'second' | number }
  jump?: number // tap Space once this far along
  detour?: boolean // steer round the walls
  pause?: boolean // let go of the keys between the walls
  kick?: Vec3 // cells/s added to the runner between the walls
  blast?: boolean // stop before the first wall and blast it open
}

export interface Frame {
  frame: number; t: number; keys: readonly string[]; pressed: boolean; sustained: boolean
  /** kg the core held while this frame's step ran. */
  mass: number
  at: Vec3; travel: number; lateral: number; rise: number; up: number
  speed: number; grounded: boolean; take: string | null; yaw: number
}
type Cell = { material: number; solid: boolean }

const core0 = () => course({ fps: 60 }).core
/** Null when the built core has the rule, else why a switch-on run can't be made. */
export const missingRule = () => 'living_smash' in core0() ? null : 'core without living_smash'

export function sustainedRun(o: Options = {}) {
  const { fps = 60, on = false, press = 'one' } = o
  const materials = o.materials ?? orders[o.order ?? 'plaster-glass']
  const { step, me, core, put, pose } = course({ fps })
  const smash = (core as { living_smash?: (id: number, mass: number) => number }).living_smash
  if (on && !smash) throw new Error('core without living_smash')
  const strike = poweredStrike(core), id = core.living_last(), [sx, sz] = START
  // As in powered-strike.ts, give the one-cell course floor a foundation.
  put([[-80, -130, -10, 80, 0, 350]], MATERIALS.indexOf('rock'))

  const sill = FIRST + THICK[materials[0]], second = sill + GAP, { by, from } = o.floor ?? { by: 0, from: 'first' }
  const stepAt = from === 'first' ? sill : from === 'second' ? second + THICK[materials[1]] : second - from

  function wall(name: string, near: number, depth: number, half: number, height: number) {
    const far = near + depth, base = near >= stepAt ? by : 0
    put([[-half, base, near, half, base + height, far]], MATERIALS.indexOf(name))
    if (o.holes && name !== 'steel') put([o.holes === 'all' ? [-half, base, near, half, base + height, far] : [-6, base, near, 6, base + 20, far]], 0)
    if (o.column === 'broken' && name === 'steel') put([[-6, base, near, 6, base + 20, near + 6]], 0)
    const freeze = () => {
      const cells = new Uint8Array(half * 2 * height * depth)
      let i = 0
      for (let d = 1; d <= depth; d++) for (let y = FLOOR + base; y < FLOOR + base + height; y++) for (let x = sx - half; x < sx + half; x++) {
        cells[i++] = core.world_kind(x, y, sz - near - d) & 15
      }
      return cells
    }
    // Outside the frozen box stands air (the floor is never asked for).
    const look = (cells: Uint8Array) => (x: number, y: number, z: number): Cell => {
      const d = sz - near - z - 1, row = y - FLOOR - base, col = x - sx + half
      const inside = d >= 0 && d < depth && row >= 0 && row < height && col >= 0 && col < half * 2
      const material = inside ? cells[(d * height + row) * half * 2 + col] : 0
      return { material, solid: material > 0 }
    }
    const holes = (cells: Uint8Array) => cells.reduce((n, kind) => n + Number(!kind), 0)
    const before = freeze()
    return { name, near, far, depth, half, height, base, before, freeze, look, holes, arrived: null as number | null, opened: false,
      // As the last frame left it, and how often the runner went through it (see `through`).
      standing: null as Uint8Array | null, broken: 0 }
  }
  let next = FIRST
  if (by > 0) put([[-80, 0, stepAt, 80, by, 349]], MATERIALS.indexOf('rock'))
  if (by < 0) put([[-80, by, stepAt, 80, 0, 349]], 0)
  const walls = materials.map(m => {
    const w = wall(m, next, THICK[m], HALF_WIDTH, o.tall ?? (o.low ? 10 : HEIGHT))
    next = w.far + GAP
    return w
  })
  const column = o.column === 'missing' ? null : wall('steel', next, COLUMN.depth, COLUMN.half, HEIGHT)
  const lastFar = walls.at(-1)?.far ?? FIRST + GAP
  const clear = (w: { far: number }) => w.far + HALF_BODY

  const log: Frame[] = [], events: (StrikeResult & { t: number; travel: number })[] = []
  let travel = 0, lateral = 0, height = FLOOR, mass = 0, turned: number | null = null, kicked = false, blasted = false, jumped = false, thrown = me.thrown
  let home: number | null = null // frame index where the way back starts
  /**
   * The solver says that the runner broke something, and not what. It was this wall only if cells in the runner's way
   * left it in that very step: not if somebody else opened it, between two steps, and they broke a thing beside it.
   */
  const through = (w: typeof walls[number]) => {
    if (!w.standing) return false
    const now = w.freeze(), row = w.half * 2
    return w.standing.some((kind, i) => kind && !now[i] && Math.abs(i % row - w.half + 0.5 - lateral) <= HALF_BODY + SKIN &&
      Math.floor(i / row) % w.height + w.base + 0.5 <= Math.max(0, w.base) + BODY[1] + SKIN)
  }
  const { living_smashed: counted, living_footless: offFeet } = core as { living_smashed?: (id: number) => number; living_footless?: (id: number) => number }
  let count = counted?.(id) ?? 0
  // The last frame of the hold, before letting go can strike anything.
  let atRelease: { travel: number; shortOf: number; speed: number; minSpeed: number; cellsLost: number[] } | null = null
  const between = () => travel > clear(walls[0]) + 20
  // Script. The plain course reads only the clock, so off and on get the same inputs.
  function inputs(t: number): { keys: readonly string[]; pressed: boolean; cancel?: boolean } {
    let pressed = t >= PRESS && t < RELEASE
    if (press === 'taps') pressed = [1.8, 2.8].some(end => t >= end - 0.1 && t < end)
    if (press === 'early') pressed = t >= 1.7 && t < 1.8
    if (press === 'between' && between()) pressed = false
    let keys = SPRINT
    if (o.pause && walls.length && travel > clear(walls[0]) + 8 && log.length && log.filter(f => !f.keys.length).length < fps * 0.8) keys = []
    if (o.low && walls.some(w => travel > w.near - 14 && travel < w.near)) keys = [...SPRINT, 'Space']
    if (o.blast && travel > FIRST - 20) keys = []
    if (o.jump !== undefined && !jumped && travel >= o.jump) { jumped = true; keys = [...SPRINT, 'Space'] }
    return { keys, pressed, cancel: press === 'cancel' && between() }
  }

  let end = Math.round(END * fps)
  for (let frame = 1; frame <= end; frame++) {
    const t = frame / fps
    const back = home !== null && frame > home + fps / 2
    const { keys, pressed, cancel } = home === null ? inputs(t) : { keys: [], pressed: false }
    if (o.detour) pose.yaw = travel < 90 && lateral < 46 ? 0.7 : 0
    // Half a stick is a walk. Aim back at the middle of the way out.
    if (back) pose.yaw = Math.PI + Math.max(-0.3, Math.min(0.3, lateral * 0.05))
    step([...keys], back ? [0, -0.5] : [0, 0])
    const feet = me.feet
    assert.ok(feet)
    const told = read(new Uint32Array(core.memory.buffer, core.bodies_words(), core.bodies_said()))
    const live = told.live.find(l => l.id === id)
    // Flag 4: what it met gave way, and it goes on (told.ts). The core's own count is what the game uses.
    const gave = told.struck.filter(s => s.a === id && (s.flags & 4))
    const now = counted?.(id) ?? count + gave.length, smashed = now - count
    count = now
    // A standing walker can sleep and say nothing. It is not moving then.
    const speed = live?.speed ?? 0, grounded = live ? live.feet > 0 : !me.aloft
    const [x, y, z] = feet.at
    travel = sz - z
    lateral = x - sx
    log.push({
      frame, t, keys, pressed, sustained: strike.sustained(), mass, at: [x, y, z], travel, lateral, rise: y - FLOOR,
      up: (y - height) * fps, speed, grounded, take: me.climbing, yaw: feet.yaw,
    })
    height = y
    if (smashed) for (const w of walls) if (through(w)) w.broken += smashed
    for (const w of [...walls, ...(column ? [column] : [])]) if (w.arrived === null && travel >= w.near - APPROACH) w.arrived = w.holes(w.freeze())
    if (!atRelease && t >= RELEASE - 1 / fps - 1e-9) {
      const seen = log.filter(f => f.travel >= FIRST - APPROACH)
      atRelease = {
        travel, shortOf: FIRST - HALF_BODY - travel, speed, minSpeed: Math.min(...seen.map(f => f.speed)),
        cellsLost: walls.map(w => w.holes(w.freeze()) - w.holes(w.before)),
      }
    }
    // As local-strike.ts has it: a jump, a blow or a move ends the hold, a plain loss of footing is the gesture's to judge.
    if (pressed && !log.at(-2)?.pressed) thrown = me.thrown
    const known = strike.carried() && me.thrown !== thrown || me.climbing || me.isDown || live?.aloft
    const result = strike(1 / fps, pressed, known ? null : { at: feet.at, yaw: feet.yaw, speed, smashed, aloft: !grounded, footless: offFeet && offFeet(id) / 120 }, cancel)
    if (result) events.push({ ...result, t, travel })
    mass = on && strike.sustained() ? SUSTAINED_MASS : 0
    smash?.(id, mass)

    if (o.opened) for (const w of walls) if (w.arrived !== null && !w.opened) {
      w.opened = true
      if (o.pane) put([[-15, 0, w.near - 4, 15, 30, w.near - 3]], MATERIALS.indexOf('glass'))
      put([[-6, 0, w.near, 6, 20, w.far]], 0)
    }
    if (o.kick && !kicked && between()) { kicked = true; core.living_kick(id, ...o.kick) }
    if (o.blast && !blasted && t > 2.5) { blasted = true; core.bodies_blast(sx, FLOOR + 10, sz - FIRST - 1, 12, -1, 0) }
    for (const w of walls) w.standing = travel > w.near - 20 && travel < w.far + 20 ? w.freeze() : null
    const out = travel >= lastFar + HALF_BODY
    if (o.after === 'steer' && turned === null && out) { turned = log.length - 1; pose.yaw += Math.PI / 6; end = Math.min(end, frame + fps) }
    if (o.after === 'back' && home === null && (frame === end || out && speed < 1)) { home = frame; end = frame + 25 * fps }
    if (home !== null && travel <= 2) break
  }

  const outward = home === null ? log : log.slice(0, home)
  const report = walls.map(w => measure(w, outward))
  function measure(w: typeof walls[number], frames: Frame[]) {
    const from = frames.findIndex(f => f.travel >= w.near - APPROACH)
    const to = frames.findIndex(f => f.travel >= clear(w))
    const seen = from < 0 ? [] : frames.slice(from, to < 0 ? undefined : to + 1)
    const after = w.freeze(), now = w.look(after), was = w.look(w.before)
    const layers = Array.from({ length: w.depth }, (_, i) => sz - w.near - i - 1)
    const path = frames.slice(0, to < 0 ? undefined : to + 1).map(f => f.at)
    const at = seen.find(f => f.travel >= w.near) ?? seen.at(-1)
    let own = 0, elsewhere = 0, deepest = 0
    after.forEach((kind, i) => {
      if (kind || !w.before[i]) return
      const layer = Math.floor(i / (w.half * 2 * w.height)), row = Math.floor(i / (w.half * 2)) % w.height, col = i % (w.half * 2)
      deepest = Math.max(deepest, layer + 1)
      const beside = Math.abs(col - w.half + 0.5 - (at?.lateral ?? 0)) <= HALF_BODY + SKIN
      if (at && beside && row + w.base + 0.5 <= at.rise + BODY[1] + SKIN) own++
      else elsewhere++
    })
    const minSpeed = Math.min(...seen.map(f => f.speed)), approachSpeed = seen[0]?.speed ?? null
    return {
      material: w.name, near: w.near, far: w.far, cells: w.before.length,
      holesBefore: w.holes(w.before), holesOnApproach: w.arrived,
      reached: from >= 0, crossing: breachBand(path, '-z', layers, was, now).outcome,
      approachSpeed, minSpeed: seen.length ? minSpeed : null, kept: approachSpeed ? minSpeed / approachSpeed : null,
      // Where the body came to rest in front of it, from the face to the front of the body.
      shortOf: to < 0 && frames.length ? w.near - HALF_BODY - Math.max(...frames.map(f => f.travel)) : null,
      airborneFrames: seen.filter(f => !f.grounded).length,
      sideways: Math.max(0, ...seen.map(f => Math.abs(f.lateral))), height: Math.max(0, ...seen.map(f => Math.abs(f.rise))),
      exit: to < 0 ? null : { t: frames[to].t, speed: frames[to].speed },
      removed: { own, elsewhere, deepest },
      broken: w.broken, // things the runner broke in the steps that took cells of this wall out of their way
    }
  }
  const col = column && {
    near: column.near, far: column.far, holesBefore: column.holes(column.before), removed: column.holes(column.freeze()) - column.holes(column.before),
  }
  return {
    options: o, fps, press, on, straight: !o.after, expected: outward.length, log: outward, events, walls: report, column: col, atRelease,
    steer: turned === null ? null : steering(log, turned, fps),
    back: home === null ? null : wayBack(home),
  }

  function wayBack(from: number) {
    const way = log.slice(from), path = way.map(f => f.at)
    const along = way.filter(f => f.travel < lastFar + 10)
    return {
      home: way.at(-1)!.travel <= 2, seconds: way.length / fps, topSpeed: Math.max(...way.map(f => f.speed)),
      holes: walls.map(w => breachPath(path, '+z', Array.from({ length: w.depth }, (_, i) => sz - w.far + i), w.look(w.freeze())).outcome),
      takes: [...new Set(way.flatMap(f => f.take ?? []))], sideways: Math.max(...along.map(f => Math.abs(f.lateral))),
      height: Math.max(...along.map(f => Math.abs(f.rise))), mass: Math.max(...way.slice(1).map(f => f.mass)),
    }
  }
}
export type Run = ReturnType<typeof sustainedRun>

/** Way the body really moves (not the one it faces) after the eye turned 30 degrees. */
function steering(log: Frame[], from: number, fps: number) {
  const degrees = log.slice(from).map((f, i, all) => i ? Math.atan2(f.lateral - all[i - 1].lateral, f.travel - all[i - 1].travel) * 180 / Math.PI : 0)
  const first = (least: number) => { const i = degrees.findIndex(d => d >= least); return i < 0 ? null : i / fps }
  return { delay: first(3), arrives: first(25), after: degrees[Math.min(degrees.length - 1, Math.round(fps / 2))] }
}

/**
 * Why a run is not one sustained passage. Empty means it is. Reads only what
 * was recorded: real inputs, solver answers and the frozen walls.
 */
export function verdict(run: Run): string[] {
  const why = new Set<string>(), { log, walls, column, fps } = run
  if (log.length !== run.expected || log.some((f, i) => f.frame !== i + 1 || Math.abs(f.t - (i + 1) / fps) > 1e-9)) why.add('missing-frames')
  if (walls.length !== 2 || !walls.some(w => w.material === 'plaster')) why.add('walls')
  const first = walls[0], last = walls.at(-1)
  const from = first ? log.findIndex(f => f.travel >= first.near - APPROACH) : -1
  const out = last?.exit ? log.findIndex(f => f.t === last.exit!.t) : -1
  const seen = from < 0 ? [] : log.slice(from, out < 0 ? undefined : out + 1)
  const until = out < 0 ? Infinity : log[out].t

  const presses = log.filter((f, i) => f.pressed && !log[i - 1]?.pressed).length
  if (presses !== 1 || seen.some(f => !f.pressed)) why.add('presses')
  if (seen.some(f => !SPRINT.every(k => f.keys.includes(k)))) why.add('keys')
  if (!seen.length || seen.some(f => !f.mass)) why.add('switch-off')
  if (run.events.some(e => e.outcome === 'hit' && e.t <= until)) why.add('strike-blast')
  for (const w of walls) {
    if (w.holesBefore || w.holesOnApproach) why.add('not-intact')
    if (!w.exit || w.crossing !== 'cleared') why.add('not-crossed')
    if (!w.broken) why.add('not-by-runner')
  }
  if (!seen.length || seen.some(f => f.speed < LIMITS.speed)) why.add('stopped')
  if (log.some(f => f.take)) why.add('traversal')
  if (seen.some(f => Math.abs(f.lateral) > LIMITS.sideways)) why.add('sideways')
  if (seen.some(f => Math.abs(f.rise) > LIMITS.height || f.up > LIMITS.upward)) why.add('launched')
  let aloft = 0
  for (const f of seen) { aloft = f.grounded ? 0 : aloft + 1 / fps; if (aloft > LIMITS.airborne) why.add('launched') }
  if (!column || column.holesBefore || column.removed) why.add('column')
  // A steered or returning run leaves the line. The straight one must end at the face.
  else if (run.straight) {
    const furthest = Math.max(...log.map(f => f.travel))
    if (furthest >= column.near || furthest < column.near - 4 || Math.abs(log.at(-1)!.speed) >= 1) why.add('column')
  }
  return [...why].sort()
}

if (import.meta.main) {
  const [order, hz = '60', mode = 'off', after] = process.argv.slice(2)
  const fps = rates.find(r => r === Number(hz))
  if (!order || !(order in orders) || !fps || !['off', 'on', 'early'].includes(mode) || (after && !['steer', 'back', 'log'].includes(after))) {
    console.error(`Usage: node kits/test/motion/sustained-run.ts ${Object.keys(orders).join('|')} [30|60|120] [off|on|early] [steer|back|log]`)
    process.exit(1)
  }
  const run = sustainedRun({
    order: order as keyof typeof orders, fps, on: mode === 'on', press: mode === 'early' ? 'early' : 'one',
    after: after === 'steer' || after === 'back' ? after : undefined,
  })
  console.log(JSON.stringify({ verdict: verdict(run), ...run, log: after === 'log' ? run.log : run.log.length }))
}
