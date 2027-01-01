// A heavy landing close before a wall (#2962), on the mover alone: where the body goes and when the move lets it go. The two landings
// are ones the live game made at a wall on a street in Potrero, from where it put the feet and how fast they came down.
import assert from 'node:assert/strict'
import { createTraverse, isEnd, type Asks, type Columns, type Ends, type Posed, type Take, type TakeName, type Takes, type Vec3 } from '../../../engine/page/traverse.ts'

const FLOOR = 56, YAW = 3.457787143782138, WAY = [Math.sin(YAW), -Math.cos(YAW)] as const
/** `wall`: where its face stood (its first cell along z). `stopped`: how far into the recording the landing was when it was let go there. */
const LIVE = [
  { feet: [25.7516717934, FLOOR, 72.3777304639] as Vec3, speed: [-7.5, -125.36590576171875, 26.25] as Vec3, wall: 78, stopped: 0.853 },
  { feet: [25.9622545242, FLOOR, 73.9547265705] as Vec3, speed: [-7.5, -125.19561767578125, 22.5] as Vec3, wall: 80, stopped: 1.137 },
]
interface Scene {
  feet: Vec3; speed: Vec3; wall?: number
  fps?: number
  /** How high the floor is, and what is asked and what pushes, `t` seconds into the landing. */
  floor?: (t: number) => number
  asks?: (t: number) => Partial<Asks>
  push?: (t: number) => Vec3 | null
}
interface Row { t: number; at: Vec3; speed: Vec3; clip: number }

/** One landing, frame by frame, to its end. */
export function land(takes: Takes, name: TakeName, o: Scene, make = createTraverse) {
  const fps = o.fps ?? 60, wall = o.wall ?? Infinity
  let now = 0, at: Vec3 = [...o.feet], speed: Vec3 = [...o.speed]
  const columns: Columns = (x, y0, z, dx, dz, steps, lanes) => {
    const out = new Uint32Array(steps * lanes * 3), floor = o.floor?.(now) ?? FLOOR
    for (let i = 0; i < steps; i++) for (let lane = 0; lane < lanes; lane++) for (let n = 0; n < 96; n++) {
      if (y0 + n < floor || Math.floor(z + dz * i) >= wall) out[(i * lanes + lane) * 3 + (n >> 5)] |= 1 << (n & 31)
    }
    return out
  }
  const t = make({ columns, takes: () => takes, jump: () => 38, push: () => o.push?.(now) ?? null })
  const asked = (): Asks => ({ feet: at, speed, yaw: YAW, wish: null, jump: false, pressed: false, crouch: false, off: false, top: 67.2, ...o.asks?.(now) })
  assert.ok(t.lands(asked(), 128), 'a fall this hard is a landing of its own')
  assert.equal(t.doing, name)
  const rows: Row[] = []
  let end: Ends | null = null
  for (let i = 0; i < fps * 4 && !end; i++) {
    const said: Posed | Ends | null = t.step(i ? 1 / fps : 0, asked())
    assert.ok(said)
    if (isEnd(said)) end = said
    else { rows.push({ t: now, at: [...said.feet], speed: [...said.speed], clip: said.t }); at = [...said.feet]; speed = [...said.speed] }
    if (!end) now += 1 / fps
  }
  assert.ok(end, 'it comes to an end')
  return { rows, end, clip: rows.at(-1)!.clip, t: now, at }
}
const along = (at: Readonly<Vec3>) => at[0] * WAY[0] + at[2] * WAY[1]

/** `heavy`: the heavy landing as the player's own figure has it. */
export function checkLandingByWall(heavy: Take) {
  const takes: Takes = { landHeavy: heavy }
  // (One the wall stopped later than the recording now has it up again is over before that.)
  const stops = LIVE.filter((l) => l.stopped < heavy.land - 0.05)
  assert.ok(stops.length, 'a wall stops one of them')
  for (const { stopped, wall, ...live } of stops) for (const fps of [30, 60, 120]) {
    const what = `the landing let go at ${stopped} s, at ${fps} Hz`
    const open = land(takes, 'landHeavy', { ...live, fps }), shut = land(takes, 'landHeavy', { ...live, wall, fps })
    assert.equal(shut.clip, open.clip, `${what}: gets up to the end`)
    // Up to where the wall stops it, it is the landing it would be in the open.
    const stop = shut.rows.findIndex((r, i) => along(r.at) !== along(open.rows[i].at))
    assert.ok(stop > 0, `${what}: the wall stops it`)
    assert.ok(Math.abs(shut.rows[stop].clip - stopped) < 1.5 / fps + 0.002, `${what}: stopped at ${shut.rows[stop].clip.toFixed(3)} s`)
    assert.deepEqual(shut.rows.slice(0, stop), open.rows.slice(0, stop))
    // And from there it gets up like that one, in as long, and never a hair nearer to the wall.
    assert.deepEqual(shut.rows.map((r) => r.clip), open.rows.map((r) => r.clip), `${what}: gets up to the end`)
    assert.equal(shut.t, open.t)
    assert.ok(Math.abs(shut.t - (heavy.land - heavy.down!)) < 1.01 / fps)
    const nearest = along(shut.rows[stop - 1].at)
    assert.ok(shut.rows.slice(stop).every((r) => along(r.at) <= nearest + 1e-6), `${what}: no nearer to the wall`)
    assert.deepEqual(shut.rows[stop].speed.map(Math.abs), [0, 0, 0], `${what}: and stands still there`)
    assert.ok(shut.rows.every((r) => r.at[1] === FLOOR))
    assert.deepEqual([shut.end.speed.map(Math.abs), shut.end.grounded], [[0, 0, 0], true], `${what}: let go without a push at the wall`)
    // Nothing that is asked for ends it sooner or later than in the open, or takes it into the wall.
    for (const asks of [{ wish: WAY }, { wish: [-WAY[0], -WAY[1]] as const }, { wish: WAY, jump: true, pressed: true }, { crouch: true }]) {
      const held = land(takes, 'landHeavy', { ...live, wall, fps, asks: (t) => t > 0 ? asks : {} }), free = land(takes, 'landHeavy', { ...live, fps, asks: (t) => t > 0 ? asks : {} })
      assert.deepEqual(held.rows, shut.rows, `${what}: ${JSON.stringify(asks)}`)
      assert.equal(held.t, free.t)
      assert.deepEqual(held.end.speed.map(Math.abs), [0, 0, 0])
    }
    // A floor that goes from under it lets it fall, straight down.
    const gone = shut.rows[stop].t + 0.04, fell = land(takes, 'landHeavy', { ...live, wall, fps, floor: (t) => t > gone ? 20 : FLOOR })
    assert.ok(!fell.end.grounded && fell.t - gone < 1.01 / fps, `${what}: falls when its floor goes`)
    assert.deepEqual(fell.end.speed.map(Math.abs), [0, 0, 0])
    // What pushes it back ends it at its next step ahead, as in the open. (The later one has none left: its end is the usual one.)
    const push = (t: number): Vec3 | null => t > gone ? [-WAY[0], 0, -WAY[1]] : null
    const pushed = land(takes, 'landHeavy', { ...live, wall, fps, push }), free = land(takes, 'landHeavy', { ...live, fps, push })
    assert.equal(pushed.t, free.t, `${what}: a push ends it when it would in the open`)
    assert.deepEqual([pushed.end.speed.map(Math.abs), pushed.end.grounded], [[0, 0, 0], true])
    if (stopped < 1) assert.ok(pushed.t < shut.t, `${what}: a push ends it early`)
  }
  // A roll is still over at a wall.
  const roll: Take = { ...heavy, way: Float32Array.from(heavy.way, (_, i) => i % 3 ? 0 : i), down: 0.42, land: 1.6 }
  const rolls = land({ dropRoll: roll }, 'dropRoll', { ...LIVE[0], wall: 88, asks: () => ({ wish: WAY }) })
  assert.ok(rolls.clip < 1 && rolls.end.grounded)
  assert.deepEqual(rolls.end.speed, [0, 0, 0])
  console.log('  a heavy landing at a wall: gets up where the wall stops it')
}
