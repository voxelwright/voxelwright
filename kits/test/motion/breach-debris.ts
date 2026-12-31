// Offline controls for #2964. Change only the bodies in the direct blast
// answer, never the player or the world cells. No city or projectile flight.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { parseArgs } from 'node:util'
import { coreBuildOf } from '../../../engine/page/core-meta.ts'
import { traceWorldRay, type V3 } from '../../../engine/page/ray-hit.ts'
import { read } from '../../../engine/page/told.ts'
import { MATERIALS } from '../../../engine/rules/blows.ts'
import { ROCKET_PRESSURE, ROCKET_RADIUS } from '../../combat/combat-tools.ts'
import { file } from './cast.mjs'
import { course, FLOOR, START } from './course.mjs'

const walls = ['brick', 'plaster', 'wood', 'glass', 'steel', 'concrete'] as const
const rates = [30, 60, 120] as const
const modes = ['normal', 'dust-at-rest', 'remove-at-birth'] as const
type Placement = 'rounded' | 'struck'
type Crossing = { ms: number; speedMps: number; displayMps: number; lateralM: number }
type Slowdown = Crossing & {
  depthM: number; heightM: number; groundedFeet: number; speedBeforeMps: number | null
  contacts: { other: number; material: string; at: V3; cells: number | null; pushMps: number }[]
}

export function compareDebris(material: typeof walls[number], fps: typeof rates[number], direction: -1 | 1, offset: number, placement: Placement) {
  const [x, z] = START
  const near = z + direction * 120, far = near + direction * 3
  const kind = MATERIALS.indexOf(material)
  function attempt(mode: typeof modes[number]) {
    const { core, pose, me, put, step } = course({ fps })
    const player = core.living_last()
    const answer = (words: number) => read(new Uint32Array(core.memory.buffer, core.bodies_words(), words))
    const held = ['KeyW', 'ShiftLeft']
    pose.yaw = direction < 0 ? 0 : Math.PI
    put([[-80, -130, -210, 80, 0, 210]], MATERIALS.indexOf('rock'))
    put([[-66, 0, direction < 0 ? 120 : -123, 66, 35, direction < 0 ? 123 : -120]], kind)

    // Fixed central strip, 30 cm on either side of the wall. This measures
    // reoccupation of the original path, even if the runner veers sideways.
    function strip() {
      const stops: boolean[] = []
      for (let y = FLOOR + 3; y < FLOOR + 17; y++) for (let i = x - 2; i < x + 2; i++)
        for (let k = Math.min(near, far) - 3; k < Math.max(near, far) + 3; k++) stops.push(Boolean(core.world_stops(i, y, k)))
      return stops
    }
    assert.equal(strip().filter(Boolean).length, 4 * 14 * 3, 'start with a solid panel')
    for (let i = 0; i < fps; i++) step(held)
    assert.ok(me.feet)
    const start = me.feet.at
    const hit = traceWorldRay([x + offset, FLOOR + 10 + offset, start[2]], [0, 0, direction], 90, {
      worldKind: (x, y, z) => core.world_kind(x, y, z),
    })
    assert.ok(hit && hit.material === kind && hit.normal[2] === -direction)
    const cell = (i: number) => placement === 'struck' ? Math.floor(hit.pos[i] - hit.normal[i] / 2) : Math.round(hit.pos[i])
    const at: V3 = [cell(0), cell(1), cell(2)]
    const inside = Boolean(core.world_stops(...at))
    if (placement === 'struck') assert.ok(inside)
    core.shockwave_blast(...hit.pos, ROCKET_RADIUS, ROCKET_PRESSURE, 24)
    const { born } = answer(core.bodies_blast(...at, Math.min(16, Math.round(ROCKET_RADIUS * 0.3)), -1, 1))
    const opening = strip()
    const setup = { start: [...start], hit: hit.pos, at, inside, opening, pieces: born.map(b => [b.id, b.cells, ...b.low]) }
    let removedCells = 0
    for (const b of born) {
      assert.notEqual(b.id, player)
      if (mode === 'dust-at-rest') assert.equal(core.bodies_passing(b.id), 1)
      if (mode !== 'remove-at-birth') continue
      const center = b.low.map((p, i) => p + b.com[i])
      const cut = answer(core.bodies_carve_sphere(b.id, center[0], center[1], center[2], Math.hypot(...b.size) + 1))
      assert.deepEqual(cut.gone.map(m => m.id), [b.id])
      assert.equal(cut.edits.length + cut.born.length + cut.broke.length, 0)
      const cells = cut.dust.reduce((sum, d) => sum + d.amount, 0)
      assert.equal(cells, b.cells)
      removedCells += cells
    }
    assert.deepEqual(strip(), opening, 'intervention must leave the opening unchanged')

    let crossing: Crossing | null = null, clearedMs: number | null = null, refilled = 0
    const fragments = new Map(born.map(b => [b.id, b.cells]))
    let minHeightM = Infinity, maxHeightM = -Infinity, maxDriftM = 0
    let slowest: Slowdown | null = null, firstLoss: Slowdown | null = null, stalledSteps = 0
    let speedBeforeMps: number | null = null, recoveredMs: number | null = null
    for (let i = fps + 1; i <= fps * 5; i++) {
      step(held)
      if (i === 2 * fps) refilled = strip().filter((solid, j) => solid && !opening[j]).length
      const feet = me.feet
      assert.ok(feet)
      const depth = direction * (feet.at[2] - far), ms = Math.round(i * 1000 / fps)
      const height = (feet.at[1] - FLOOR) / 10, lateralM = (feet.at[0] - x) / 10
      minHeightM = Math.min(minHeightM, height)
      maxHeightM = Math.max(maxHeightM, height)
      maxDriftM = Math.max(maxDriftM, Math.abs(lateralM))
      // A fast sample at the far face can hide a complete stop just before it.
      // Look for the first loss from 3 m out. Score the metre on each side
      // separately to avoid averaging away a short snag on the sill.
      if ((depth >= -33 && depth <= 10) || (!crossing && depth >= 0) || (firstLoss && recoveredMs === null)) {
        const told = answer(core.bodies_said())
        const runner = told.live.find(l => l.id === player)
        assert.ok(runner)
        const sample = { ms, speedMps: runner.speed / 10, displayMps: feet.speed / 10, lateralM }
        if (!crossing && depth >= 0) crossing = sample
        const inWindow = depth >= -13 && depth <= 10
        const loss = !firstLoss && sample.speedMps < 4
        const worst = inWindow && (!slowest || sample.speedMps < slowest.speedMps)
        if (inWindow && sample.speedMps < 1) stalledSteps++
        if (loss || worst) {
          // STRUCK lists the largest impulses. A simultaneous contact is a
          // lead for investigation, not proof of what caused the slowdown.
          const contacts = told.struck.flatMap(h => {
            if (h.a !== player && h.b !== player) return []
            const a = h.a === player, other = a ? h.b : h.a
            const push = h.took[a ? 0 : 1] * h.way[2] * (a ? -direction : direction)
            if (push <= 0) return []
            return [{ other, material: MATERIALS[(a ? h.kindB : h.kindA) & 15], at: h.at,
              cells: fragments.get(other) ?? null, pushMps: push / 10 }]
          })
          const event: Slowdown = { ...sample, depthM: depth / 10, heightM: height, groundedFeet: runner.feet, speedBeforeMps, contacts }
          if (loss) firstLoss = event
          if (worst) slowest = event
        }
        if (firstLoss && sample.speedMps >= 4) recoveredMs ??= ms - firstLoss.ms
        speedBeforeMps = sample.speedMps
      }
      if (depth >= 20) clearedMs ??= ms
      if (clearedMs !== null && i >= 2 * fps) break
    }
    // Start only after a verified entry. Backing away from an intact wall
    // cannot earn a successful return. Keep the outward measurements frozen.
    let returnMs: number | null = null, returnDriftM = 0
    if (clearedMs !== null) for (let i = 1; i <= 2 * fps; i++) {
      step(['KeyS', 'ShiftLeft'])
      assert.ok(me.feet)
      const at = me.feet.at
      returnDriftM = Math.max(returnDriftM, Math.abs(at[0] - x) / 10)
      if (direction * (at[2] - near) <= -10) {
        returnMs = Math.round(i * 1000 / fps)
        break
      }
    }
    return { setup, result: {
      mode, crossing, clearedMs, refilled, removedCells, maxDriftM, minHeightM, maxHeightM,
      firstLoss, slowest, recoveredMs, stalledMs: Math.round(stalledSteps * 1000 / fps),
      returnMs, returnDriftM: clearedMs === null ? null : returnDriftM,
    } }
  }
  const trials = modes.map(attempt)
  const setup = trials[0].setup
  for (const t of trials.slice(1)) assert.deepEqual(t.setup, setup, 'identical approach, blast and initial pieces')
  const { hit, at, inside, opening, pieces } = setup
  const strike = { hit, at, inside, bodies: pieces.length, cells: pieces.reduce((n, b) => n + b[1], 0), solid: opening.filter(Boolean).length }
  return { material, fps, direction, offset, placement, strike, runs: trials.map(t => t.result) }
}

if (import.meta.main) {
  const { values } = parseArgs({ options: {
    material: { type: 'string' }, fps: { type: 'string' }, struck: { type: 'boolean' }, json: { type: 'boolean' },
  } })
  const selected = walls.filter(m => values.material === undefined || values.material === m)
  const speeds = rates.filter(f => values.fps === undefined || values.fps === String(f))
  if (!selected.length || !speeds.length) throw Error('Use --material ' + walls.join('|') + ' and --fps 30|60|120')
  const placement = values.struck ? 'struck' : 'rounded'
  const git = (...args: string[]) => execFileSync('git', args, { cwd: import.meta.dirname, encoding: 'utf8' }).trim()
  const meta = { build: git('rev-parse', 'HEAD'), dirty: Boolean(git('status', '--porcelain')), coreBuild: await coreBuildOf(new Uint8Array(file('page/core.wasm'))) }
  const cases: ReturnType<typeof compareDebris>[] = []
  for (const m of selected) for (const dir of [-1, 1] as const) for (const fps of speeds) for (const off of [0.2, 0.8])
    cases.push(compareDebris(m, fps, dir, off, placement))
  if (values.json) console.log(JSON.stringify({ meta, cases }))
  else {
    console.log(`Offline debris controls · ${placement} · core ${meta.coreBuild.sha256} · ${meta.build}${meta.dirty ? ' (dirty)' : ''}`)
    for (const m of selected) for (const mode of modes) {
      const rows = cases.filter(c => c.material === m).flatMap(c => c.runs.filter(r => r.mode === mode))
      const cleared = rows.filter(r => r.clearedMs !== null)
      const fast = cleared.filter(r => r.crossing && r.crossing.speedMps >= 4)
      const sustained = fast.filter(r => r.slowest && r.slowest.speedMps >= 4)
      const returned = cleared.filter(r => r.returnMs !== null)
      console.log(`${m} ${mode} · ${cleared.length}/${rows.length} reached 2 m beyond · ${fast.length} crossed at ≥4 m/s · ${sustained.length} sustained ≥4 m/s · ${returned.length} back out`)
    }
  }
}
