// Rival pack (page/racing/rivals.ts) and police pursuit director (page/racing/pursuit.ts) on a synthetic city grid.
// Proves, with no staged SF release:
//   1. Pacing stays inside the car: every frame each rival's target is at or under its physical cap (top speed,
//      corners at braking distance, real slipstream, nitrous only from a real tank), the bias moves no faster than
//      BIAS_SLEW, and the controller never writes a pose. It keeps a race close against a slightly faster or slower
//      player, and a player faster than the pack's cars still pulls away. Behind, rivals burn nitrous; ahead, they save it.
//   2. Archetypes: the shortcut hunter takes more alley and shortcut; the draft closer tucks in and pulls out to pass;
//      the brawler leans on the player.
//   3. A crater or a collapsed breaker anywhere on a rival's route replans it on the same call, past race-ai's
//      four-edge lookahead and its cooldown; one on its own road ahead swerves it away and brakes it short.
//   4. Heat: seen speeding starts a chase, speeding and crashes raise the level; unseen it evades, cools down and
//      escapes a level lower; pinned under 5 km/h by a working cop for 4 s it is busted, not a moment sooner, and a
//      frame hitch counts as at most MAX_DT.
//   5. A breaker wrecks the cops inside it and disables those at its edge, once each however often it is reported,
//      for heat, bounty and nitrous; the pincer gives front, flank and chase roles; light bars and the mix follow.
//   6. Rivals, pursuit and light bars allocate nothing a frame: a child counts the young-generation bytes of whole
//      races (legs, chases lost and found), early and warm, and finds under two a frame; with one small array a frame
//      it counts them.
//
//   node engine/test/racing-ai.mjs
import { spawnSync } from 'node:child_process'
import { COUNTING_FLAGS, control, youngUsed } from './young-bytes.mjs'
import { J_ALLEY, J_SHORTCUT, JunctionRouter, readJunctionGraph } from '../page/junction-graph.ts'
import { ROLE_CHASE, ROLE_FLANK, ROLE_FRONT, ROLE_NONE } from '../page/race-ai.ts'
import {
  BIAS_SLEW, DEFAULT_RIVAL_CAR, DRAFT_GAIN, LANE_CELLS, P_CHECKPOINT, P_EDGE, P_LANE, P_SPEED, P_T, P_X, P_Z,
  RIVAL_ARCHETYPES, RIVAL_STYLES, RivalPack, STOP_SHORT,
} from '../page/racing/rivals.ts'
import {
  AUDIO_INTENSITY, AUDIO_SIREN, BUST_SECONDS, COOLDOWN_SECONDS, CRASH_COP, CRASH_TRAFFIC, DISABLE_MS, EVADE_SECONDS,
  HEAT_BREAKER, HEAT_DISABLE, HEAT_TAKEDOWN, LIGHT_B, LIGHT_FIELDS, LIGHT_R, NITRO_DISABLE, NITRO_TAKEDOWN,
  PURSUIT_BUSTED, PURSUIT_CHASE, PURSUIT_COOLDOWN, PURSUIT_EVADE, PURSUIT_IDLE, PursuitDirector, ROLE_SEARCH,
  SUSPECT_EDGE, SUSPECT_SPEED, SUSPECT_T, SUSPECT_X, SUSPECT_Z, UNIT_DISABLED, UNIT_PURSUE, UNIT_SEARCH,
  UNIT_WRECKED, applyPursuitAudio,
} from '../page/racing/pursuit.ts'
import { mixer } from '../page/sound/mixer.ts'

const failures = []
const check = (ok, what) => {
  if (!probe) console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`)
  if (!ok) failures.push(what)
}
const probe = process.argv.includes('--alloc-probe')

// ── A synthetic city: W x H junctions 100 m apart, two-way streets, avenues every fourth row and column, diagonal
// plaza shortcuts and a few alleys. Written as a VJG1 file and read by the page's own reader. ──
function gridGraph(W, H, step = 1000) {
  const nodes = []
  for (let z = 0; z < H; z++) for (let x = 0; x < W; x++) nodes.push({ x: x * step, z: z * step })
  const id = (x, z) => z * W + x
  const edges = []
  let way = 1
  const street = (a, b, cls, flags) => { const w = way++; edges.push({ a, b, way: w, cls, flags }, { a: b, b: a, way: w, cls, flags }) }
  for (let z = 0; z < H; z++) for (let x = 0; x + 1 < W; x++) street(id(x, z), id(x + 1, z), z % 4 === 0 ? 6 : 3, 0)
  for (let x = 0; x < W; x++) for (let z = 0; z + 1 < H; z++) street(id(x, z), id(x, z + 1), x % 4 === 0 ? 6 : 3, 0)
  for (let k = 1; k + 1 < Math.min(W, H); k += 2) street(id(k, k), id(k + 1, k + 1), 5, J_SHORTCUT)
  for (let k = 2; k + 1 < W; k += 3) street(id(k, 1), id(k + 1, 2), 1, J_ALLEY)
  const n = nodes.length, e = edges.length
  const out = Array.from({ length: n }, () => [])
  edges.forEach((ed, i) => out[ed.a].push(i))
  const turns = [], turnStart = new Uint32Array(e + 1)
  for (let i = 0; i < e; i++) {
    turnStart[i] = turns.length
    const on = out[edges[i].b].filter((f) => !(edges[f].b === edges[i].a && edges[f].way === edges[i].way))
    turns.push(...(on.length ? on : out[edges[i].b]))
  }
  turnStart[e] = turns.length
  const t = turns.length, p = e * 2
  const pad = (v) => v + ((8 - (v & 7)) & 7)
  const sizes = [n * 8, e * 8, e * 8, n * 4, n * 4, e * 4, e * 4, e * 4, e * 4, e * 4, (e + 1) * 4, t * 4, (e + 1) * 4, p * 4, p * 4, e * 2, e, e, n]
  const total = 32 + sizes.reduce((s, v) => s + pad(v), 0)
  const buf = new ArrayBuffer(total), dv = new DataView(buf)
  dv.setUint32(0, 0x31474a56, true); dv.setUint32(4, 1, true); dv.setUint32(8, 1, true)
  dv.setUint32(12, n, true); dv.setUint32(16, e, true); dv.setUint32(20, t, true); dv.setUint32(24, p, true); dv.setUint32(28, e, true)
  let at = 32
  const put = (Ctor, values) => { new Ctor(buf, at, values.length).set(values); at = pad(at + values.length * Ctor.BYTES_PER_ELEMENT) }
  const nodeId = nodes.map((_, i) => 1000 + i)
  put(Float64Array, nodeId)
  put(Float64Array, edges.map((ed) => nodeId[ed.b]))
  put(Float64Array, edges.map((ed) => nodeId[ed.a]))
  put(Int32Array, nodes.map((v) => v.x)); put(Int32Array, nodes.map((v) => v.z))
  put(Uint32Array, edges.map((ed) => ed.a)); put(Uint32Array, edges.map((ed) => ed.b))
  put(Uint32Array, edges.map((ed) => Math.round(Math.hypot(nodes[ed.b].x - nodes[ed.a].x, nodes[ed.b].z - nodes[ed.a].z))))
  put(Uint32Array, edges.map((ed) => ed.way)); put(Uint32Array, edges.map((ed) => ed.way))
  put(Uint32Array, turnStart); put(Uint32Array, turns)
  put(Uint32Array, Array.from({ length: e + 1 }, (_, i) => i * 2))
  put(Int32Array, edges.flatMap((ed) => [nodes[ed.a].x, nodes[ed.b].x])); put(Int32Array, edges.flatMap((ed) => [nodes[ed.a].z, nodes[ed.b].z]))
  put(Uint16Array, edges.map((ed) => ed.flags)); put(Uint8Array, edges.map(() => 2)); put(Uint8Array, edges.map((ed) => ed.cls)); put(Int8Array, nodes.map(() => 0))
  if (at !== total) throw new Error(`grid graph: ${total - at} bytes short`)
  return readJunctionGraph(buf)
}

const W = 10
const g = gridGraph(W, W)
const router = new JunctionRouter(g, { landmarks: 4 })
const node = (x, z) => z * W + x
const CHECKPOINTS = [node(9, 9), node(9, 0), node(0, 9), node(0, 0)]
const edgeBetween = (a, b) => { for (let k = g.outStart[a]; k < g.outStart[a + 1]; k++) if (g.edgeTo[g.outEdge[k]] === b) return g.outEdge[k]; return -1 }

// ── The test's "physics": follows a pack's outputs within acceleration and braking limits. It is the game's part, not
// the controller's: the checks below read the controller's outputs, never this integrator's clamping. ──
const ACCEL = 6, NITRO_ACCEL = 3, LANE_RATE = 60
function drive(pack, i, dt) {
  const car = pack.cars[i], rival = pack.rivals[i]
  const want = pack.targetSpeed[i]
  let v = pack.speed[i]
  const up = (ACCEL + (pack.nitro[i] ? NITRO_ACCEL : 0)) * dt, down = car.brake * dt
  v += want - v > up ? up : want - v < -down ? -down : want - v
  if (v < 0) v = 0
  const ds = pack.steer[i] - pack.lane[i], most = LANE_RATE * dt
  pack.lane[i] += ds > most ? most : ds < -most ? -most : ds
  let e = pack.edge[i], t = pack.t[i] + (v * dt * 10) / g.edgeLen[e]
  while (t >= 1) {
    if (rival.index >= rival.length) { t = 1; v = 0; break }
    const next = rival.route[rival.index]
    if (router.blocked[next] > 0 || g.edgeFrom[next] !== g.edgeTo[e]) { t = 1; v = 0; break }
    t = ((t - 1) * g.edgeLen[e]) / g.edgeLen[next]
    e = next
    rival.index++ // the game's handoff moves the cursor as it turns onto the route's next edge
  }
  pack.edge[i] = e; pack.t[i] = t; pack.speed[i] = v
}

/** Places every car of `pack` on the first edge of its route, staggered `gapM` metres back from the front. */
function grid(pack, gapM, firstT = 0.4) {
  for (let i = 0; i < pack.count; i++) {
    const e = pack.rivals[i].route[0]
    pack.edge[i] = e
    pack.t[i] = Math.max(0, firstT - (i * gapM * 10) / g.edgeLen[e])
    pack.lane[i] = (i & 1 ? 1 : -1) * 15
    pack.speed[i] = 0
  }
}

/** One race: the player is a one-car pack driven unpaced with `playerCar`; returns what was measured. */
function race(specs, playerCar, { pacing = true, seconds = 400, watch = null } = {}) {
  const pack = new RivalPack(router, specs)
  pack.pacing = pacing
  const me = new RivalPack(router, [{ archetype: 'apexRunner', seed: 3, car: playerCar }])
  me.pacing = false
  if (!pack.start(CHECKPOINTS, node(0, 0)) || !me.start(CHECKPOINTS, node(0, 0))) throw new Error('race: no route')
  grid(pack, 8, 0.3); grid(me, 0, 0.4)
  const m = { frames: 0, overCap: 0, overPhysics: 0, slew: 0, outOfRange: 0, posesWritten: 0, tankBad: 0, absGap: 0, near: 0, samples: 0, finalGap: 0, minBias: 0, maxBias: 0, nitroBehind: 0, nitroAhead: 0, playerDone: -1 }
  const before = new Float64Array(pack.count * 4), prevBias = new Float64Array(pack.count)
  let now = 0, prevNow = 0
  const dt = 1 / 60
  for (let f = 0; f < seconds * 60; f++) {
    prevNow = now
    now = Math.round(f * 1000 / 60)
    const p = pack.player
    p[P_EDGE] = me.edge[0]; p[P_T] = me.t[0]; p[P_SPEED] = me.speed[0]; p[P_LANE] = me.lane[0]; p[P_CHECKPOINT] = me.checkpoint[0]
    for (let i = 0; i < pack.count; i++) { before[i * 4] = pack.edge[i]; before[i * 4 + 1] = pack.t[i]; before[i * 4 + 2] = pack.speed[i]; before[i * 4 + 3] = pack.lane[i]; prevBias[i] = pack.bias[i] }
    me.step(now); pack.step(now)
    for (let i = 0; i < pack.count; i++) {
      if (before[i * 4] !== pack.edge[i] || before[i * 4 + 1] !== pack.t[i] || before[i * 4 + 2] !== pack.speed[i] || before[i * 4 + 3] !== pack.lane[i]) m.posesWritten++
      const car = pack.cars[i], style = pack.styles[i]
      if (pack.targetSpeed[i] > pack.cap[i] + 1e-9) m.overCap++
      if (pack.cap[i] > car.top * (1 + car.nitroTop) * (1 + DRAFT_GAIN) + 1e-9) m.overPhysics++
      if (!pack.nitro[i] && pack.cap[i] > car.top * (1 + DRAFT_GAIN) + 1e-9) m.overPhysics++
      if (f > 0 && Math.abs(pack.bias[i] - prevBias[i]) > BIAS_SLEW * (now - prevNow) / 1000 + 1e-12) m.slew++
      if (pack.bias[i] < -style.ease - 1e-12 || pack.bias[i] > style.push + 1e-12) m.outOfRange++
      if (pack.tank[i] < 0 || pack.tank[i] > 1) m.tankBad++
      m.minBias = Math.min(m.minBias, pack.bias[i]); m.maxBias = Math.max(m.maxBias, pack.bias[i])
      if (pack.checkpoint[i] < CHECKPOINTS.length && me.checkpoint[0] < CHECKPOINTS.length && f > 600) {
        m.absGap += Math.abs(pack.gap[i]); m.samples++
        if (Math.abs(pack.gap[i]) < 60) m.near++
      }
    }
    if (watch) watch(pack, me, f)
    drive(me, 0, dt)
    for (let i = 0; i < pack.count; i++) drive(pack, i, dt)
    m.frames++
    if (me.checkpoint[0] >= CHECKPOINTS.length && m.playerDone < 0) { m.playerDone = f; m.finalGap = Math.min(...pack.gap) }
    if (me.checkpoint[0] >= CHECKPOINTS.length && pack.checkpoint.every((c) => c >= CHECKPOINTS.length)) break
  }
  for (let i = 0; i < pack.count; i++) { m.nitroBehind += pack.nitroBehindSeconds[i]; m.nitroAhead += pack.nitroAheadSeconds[i] }
  m.finished = pack.checkpoint.filter((c) => c >= CHECKPOINTS.length).length
  m.meanGap = m.absGap / Math.max(1, m.samples)
  m.nearShare = m.near / Math.max(1, m.samples)
  m.pack = pack; m.me = me
  return m
}

const SIX = [
  { archetype: 'apexRunner', seed: 11 }, { archetype: 'shortcutHunter', seed: 22 }, { archetype: 'draftCloser', seed: 33 },
  { archetype: 'brawler', seed: 44 }, { archetype: 'apexRunner', seed: 55 }, { archetype: 'draftCloser', seed: 66 },
]
const car = (top) => ({ ...DEFAULT_RIVAL_CAR, top })

// ── Allocation probe (run by section 6 in a child with a nursery too big to collect) ──
// Plays races of RACE_FRAMES frames back to back: a rival pack of six, the player's car and a pursuit of four units
// whose sight comes and goes, so the chase runs through evade, cooldown and back. Counts the young-generation bytes
// allocated over race 3 (early: V8 has not optimised everything yet) and race 7 (warm). One boxed number a frame
// would be 16 x RACE_FRAMES bytes.
if (probe) {
  const RACE_FRAMES = 9000
  const leak = process.argv.includes('--leak')
  // With --no-plan the director never learns the player's road, so it never runs race-ai's pincer planner but still
  // runs the chase, the timers, the light bars and the sound state.
  const noPlan = process.argv.includes('--no-plan')
  const kept = []
  const pack = new RivalPack(router, SIX)
  const me = new RivalPack(router, [{ archetype: 'apexRunner', seed: 3, car: car(64) }])
  me.pacing = false
  const cops = new PursuitDirector(router)
  for (let u = 0; u < 4; u++) cops.addUnit()
  const sink = { quality: 'high', dark: 1, eyeX: 0, eyeY: 0, eyeZ: 0, fwdX: 0, fwdY: 0, fwdZ: 1, lamps: 0, addPoint() { this.lamps++ }, addSpot() {}, addVehicle() {}, addStreetLamps() {} }
  // What reading the counter costs, to take off the measurement (young-bytes.mjs is the one reader).
  const c0 = youngUsed(), c1 = youngUsed(), readCost = c1 - c0
  // Warm the router as the street's traffic does in the page (junction-graph.mjs's probe does the same).
  const out = new Int32Array(1024), starts = new Int32Array(5)
  for (let k = 0; k < 4000; k++) {
    const a = (k * 37) % g.nodeCount, b = (k * 53 + 11) % g.nodeCount
    router.route(a, b, k & 1 ? 'racer' : 'interceptor', out)
    if ((k & 7) === 0) { router.alternates(a, b, 'racer', 3, out, starts); router.routeCost(out, starts[0], starts[1], 'racer') }
  }
  // One frame of play, a function called per frame like a game's tick: it takes the same branches while warming and
  // while measured, so the window never meets code V8 has not seen. Counts go into `stat`: 0 leg changes of rival 0,
  // 1 chases picked up (CHASE entered), 2 frames rival 0 has finished.
  const stat = new Int32Array(3)
  const tick = (frame) => {
    if (frame % RACE_FRAMES === 0) {
      pack.start(CHECKPOINTS, node(0, 0)); me.start(CHECKPOINTS, node(0, 0))
      grid(pack, 8, 0.3); grid(me, 0, 0.4)
      cops.reset()
    }
    const now = frame * 16 + (frame % 3 === 0 ? 1 : 0)
    const p = pack.player, s = cops.suspect, e = me.edge[0], t = me.t[0]
    p[P_EDGE] = e; p[P_T] = t; p[P_SPEED] = me.speed[0]; p[P_LANE] = me.lane[0]; p[P_CHECKPOINT] = me.checkpoint[0]
    const x = g.nodeX[g.edgeFrom[e]] + (g.nodeX[g.edgeTo[e]] - g.nodeX[g.edgeFrom[e]]) * t
    const z = g.nodeZ[g.edgeFrom[e]] + (g.nodeZ[g.edgeTo[e]] - g.nodeZ[g.edgeFrom[e]]) * t
    p[P_X] = x; p[P_Z] = z
    s[SUSPECT_X] = x; s[SUSPECT_Z] = z; s[SUSPECT_SPEED] = me.speed[0]; s[SUSPECT_EDGE] = noPlan ? -1 : e; s[SUSPECT_T] = t
    // Cops ride on rivals 1..4; sight comes and goes every 512 frames.
    for (let u = 0; u < 4; u++) {
      const re = pack.edge[u + 1], rt = pack.t[u + 1]
      cops.ux[u] = g.nodeX[g.edgeFrom[re]] + (g.nodeX[g.edgeTo[re]] - g.nodeX[g.edgeFrom[re]]) * rt
      cops.uz[u] = g.nodeZ[g.edgeFrom[re]] + (g.nodeZ[g.edgeTo[re]] - g.nodeZ[g.edgeFrom[re]]) * rt
      cops.ufx[u] = g.startDirX[re]; cops.ufz[u] = g.startDirZ[re]; cops.uedge[u] = re
      cops.sees[u] = (frame >> 9) & 1 ? 0 : 1
    }
    const leg = pack.checkpoint[0], was = cops.state
    me.step(now); pack.step(now); cops.step(now); cops.emitLights(sink)
    if (frame % 97 === 0) pack.roadsChanged(now)
    drive(me, 0, 1 / 60)
    for (let i = 0; i < pack.count; i++) drive(pack, i, 1 / 60)
    if (pack.checkpoint[0] !== leg) stat[0]++
    if (cops.state === PURSUIT_CHASE && was !== PURSUIT_CHASE) stat[1]++
    if (pack.checkpoint[0] >= CHECKPOINTS.length) stat[2]++
    if (leak) kept.push([frame, frame, frame])
  }
  // Marks at the starts of races 3, 4, 7 and 8 (frames 2, 3, 6 and 7 x RACE_FRAMES), into arrays made beforehand.
  const young = new Float64Array(4), legs = new Int32Array(4), chases = new Int32Array(4)
  let mark = 0
  for (let frame = 0; frame < 7 * RACE_FRAMES + 1; frame++) {
    // Integers only here: this loop is module code, which V8 leaves unoptimised, so a fraction would be boxed.
    if (frame === 2 * RACE_FRAMES || frame === 3 * RACE_FRAMES || frame === 6 * RACE_FRAMES || frame === 7 * RACE_FRAMES) { legs[mark] = stat[0]; chases[mark] = stat[1]; young[mark++] = youngUsed() }
    if (frame < 7 * RACE_FRAMES) tick(frame)
  }
  // The positive control, in this process after the windows: the counter must see a known allocation.
  const ctl = control()
  console.log(JSON.stringify({
    frames: RACE_FRAMES,
    early: young[1] - young[0] - readCost,
    bytes: young[3] - young[2] - readCost,
    legs: legs[3] - legs[2], chases: chases[3] - chases[2], lamps: sink.lamps, kept: kept.length,
    control: ctl.bytes, controlLeast: ctl.least,
  }))
  process.exit(0)
}

// ── 1. Pacing ──
console.log(`1. Pacing inside the car (${g.nodeCount} junctions, ${g.edgeCount} edges; race of ${CHECKPOINTS.length} checkpoints)`)
{
  let threw = false
  try { new RivalPack(router, [...SIX, SIX[0]]) } catch { threw = true }
  check(threw, 'a pack holds at most six rivals')
  for (const a of RIVAL_ARCHETYPES) check(RIVAL_STYLES[a].pace + RIVAL_STYLES[a].push <= 1, `${a}: pace + push <= 1 (${RIVAL_STYLES[a].pace} + ${RIVAL_STYLES[a].push})`)

  const runs = [
    ['slightly faster player', car(65)],
    ['slightly slower player', car(58)],
  ]
  for (const [what, pc] of runs) {
    const on = race(SIX, pc), off = race(SIX, pc, { pacing: false })
    const bad = on.overCap + on.overPhysics + on.slew + on.outOfRange + on.tankBad
    check(bad === 0, `${what}: ${on.frames * 6} rival-frames, target <= cap <= the car's limits, bias slewed and in range, tank in 0..1 (${on.overCap}/${on.overPhysics}/${on.slew}/${on.outOfRange}/${on.tankBad} violations)`)
    check(on.posesWritten === 0, `${what}: the controller never wrote an edge, t, speed or lane (${on.posesWritten})`)
    check(on.finished === 6 && on.playerDone > 0, `${what}: all ${on.finished} rivals and the player finish the ${CHECKPOINTS.length} checkpoints`)
    check(on.meanGap < off.meanGap * 0.75, `${what}: pacing keeps the race closer: mean |gap| ${on.meanGap.toFixed(0)} m paced against ${off.meanGap.toFixed(0)} m unpaced; within 60 m ${(on.nearShare * 100).toFixed(0)}% against ${(off.nearShare * 100).toFixed(0)}%`)
    console.log(`       bias ${on.minBias.toFixed(3)} .. ${on.maxBias.toFixed(3)}, nitrous ${on.nitroBehind.toFixed(1)} s burnt behind, ${on.nitroAhead.toFixed(1)} s ahead`)
    if (what.includes('faster')) check(on.nitroBehind > on.nitroAhead * 3 && on.nitroBehind > 5, `${what}: rivals behind burn nitrous (${on.nitroBehind.toFixed(1)} s), rivals ahead save it (${on.nitroAhead.toFixed(1)} s)`)
    else check(on.minBias < -0.02, `${what}: rivals ahead ease off (bias down to ${on.minBias.toFixed(3)})`)
  }
  const rocket = race(SIX, { ...DEFAULT_RIVAL_CAR, top: 95, brake: 14 }, { seconds: 300 })
  const bad = rocket.overCap + rocket.overPhysics + rocket.slew + rocket.outOfRange
  check(bad === 0 && rocket.playerDone > 0 && rocket.finalGap < -300, `a player faster than the pack's cars wins by ${(-rocket.finalGap).toFixed(0)} m: no rubber band past the limit (${bad} violations, bias up to ${rocket.maxBias.toFixed(3)})`)
}

// ── 2. Archetypes ──
console.log('2. Archetypes')
{
  const pack = new RivalPack(router, [{ archetype: 'apexRunner', seed: 1 }, { archetype: 'shortcutHunter', seed: 1 }, { archetype: 'draftCloser', seed: 1 }, { archetype: 'brawler', seed: 1 }])
  const shortM = (route, a, b) => { let m = 0; for (let k = a; k < b; k++) if (g.edgeFlags[route[k]] & (J_ALLEY | J_SHORTCUT)) m += g.edgeLen[route[k]] / 10; return m }
  const same = (r, out, a, b) => r.length === b - a && r.route.subarray(0, r.length).every((e, k) => e === out[a + k])
  // Every leg of the grid with a line no slower than the fastest once shortcuts are free, and more shortcut than it.
  const out = new Int32Array(4096), starts = new Int32Array(5)
  let legs = 0, hunted = 0, apexFastest = 0, hunterWrong = 0, more = 0
  for (let a = 0; a < g.nodeCount; a += 3) for (let b = a + 11; b < g.nodeCount; b += 7) {
    const found = router.alternates(a, b, 'racer', 3, out, starts)
    if (!found) continue
    legs++
    const best = router.routeCost(out, starts[0], starts[1], 'racer'), base = shortM(out, starts[0], starts[1])
    let want = 0, wantShort = -1
    for (let l = 0; l < found; l++) {
      if (router.routeCost(out, starts[l], starts[l + 1], 'racer') > best * RIVAL_STYLES.shortcutHunter.lineTolerance) continue
      const m = shortM(out, starts[l], starts[l + 1])
      if (m > wantShort) { want = l; wantShort = m }
    }
    pack.start([b], a)
    if (same(pack.rivals[0], out, starts[0], starts[1])) apexFastest++
    if (!same(pack.rivals[1], out, starts[want], starts[want + 1])) hunterWrong++
    if (wantShort > base) { hunted++; if (shortM(pack.rivals[1].route, 0, pack.rivals[1].length) > shortM(pack.rivals[0].route, 0, pack.rivals[0].length)) more++ }
  }
  check(apexFastest === legs && hunterWrong === 0, `over ${legs} legs the apex runner takes the fastest line (${apexFastest}) and the shortcut hunter the line with most alley and shortcut within x${RIVAL_STYLES.shortcutHunter.lineTolerance} of it (${hunterWrong} wrong)`)
  check(hunted >= 3 && more === hunted, `on the ${hunted} legs where such a line is not the fastest, the hunter drives more shortcut than the apex runner (${more})`)

  // Draft closer and brawler, placed by hand on one long avenue (row 0, eastbound).
  const avenue = edgeBetween(node(0, 0), node(1, 0))
  pack.start([node(9, 0)], node(0, 0))
  // Off their lines now, as macroHandoff would find them: it asks for a replan.
  for (let i = 0; i < 4; i++) { pack.edge[i] = avenue; pack.t[i] = 0.1; pack.speed[i] = 40; pack.lane[i] = -15; pack.rivals[i].replan = true }
  const p = pack.player
  p[P_EDGE] = avenue; p[P_SPEED] = 40; p[P_LANE] = 15; p[P_CHECKPOINT] = 0
  // Spread them so only the player is ahead of the draft closer: put the others behind it.
  pack.t[0] = pack.t[1] = pack.t[3] = 0.02
  p[P_T] = 0.1 + 200 / g.edgeLen[avenue]
  pack.step(1000); pack.step(1016)
  check(Math.abs(pack.steer[2] - 15) < 1e-9, `draft closer 20 m behind the player moves into its line (steer ${pack.steer[2].toFixed(1)} cells toward lane 15)`)
  p[P_T] = 0.1 + 60 / g.edgeLen[avenue]
  pack.lane[2] = 15
  pack.step(1032)
  check(pack.draft[2] > 0 && Math.abs(pack.steer[2] - (15 - LANE_CELLS)) < 1e-9, `at 6 m in the slipstream it pulls out a lane to pass (steer ${pack.steer[2].toFixed(1)})`)
  // Brawler side by side with the player.
  pack.t[3] = 0.1; pack.lane[3] = -15; p[P_T] = 0.1 + 20 / g.edgeLen[avenue]
  for (let k = 0; k < 3; k++) pack.step(1048 + k * 16)
  const toward = pack.steer[3] - pack.lane[3]
  check(toward > 0 && toward <= RIVAL_STYLES.brawler.lean / 60 + 1e-6, `the brawler side by side leans toward the player's lane (${toward.toFixed(2)} cells this frame), the apex runner holds its line (${(pack.steer[0] - pack.lane[0]).toFixed(2)})`)
}

// ── 3. Hazards ──
console.log('3. Craters and collapsed breakers')
{
  const pack = new RivalPack(router, SIX.slice(0, 4))
  pack.start([node(9, 9)], node(0, 0))
  grid(pack, 8, 0.3)
  let now = 0
  for (let f = 0; f < 120; f++) { pack.step(now = f * 16); for (let i = 0; i < 4; i++) drive(pack, i, 1 / 60) }
  // A crater on rival 0's route, beyond race-ai's four-edge lookahead.
  const r0 = pack.rivals[0]
  const k = r0.index + 6
  check(k < r0.length, `rival 0 has ${r0.length - r0.index} edges ahead`)
  const target = r0.route[k]
  router.pointAt(target, 0.5)
  const cx = router.nearX, cz = router.nearZ
  const slot = router.addCrater(cx, cz, 30, 120, 8)
  const replansBefore = r0.replans
  const onRoute = () => { for (let j = r0.index; j < r0.length; j++) if (router.blocked[r0.route[j]] > 0) return true; return false }
  check(router.blocked[target] > 0 && onRoute(), `the crater closes edge ${target}, ${k - r0.index + 1} edges ahead on rival 0's route`)
  pack.step(now += 16)
  check(onRoute(), 'a plain step does not see it (race-ai looks four edges ahead)')
  const n = pack.hazard(cx, cz, 30, now)
  check(n >= 1 && r0.replans === replansBefore + 1 && !onRoute(), `hazard() replans on the same call: ${n} rivals replanned, rival 0's new route of ${r0.length - r0.index} edges crosses no blocked edge`)
  check(r0.route[r0.length - 1] >= 0 && g.edgeTo[r0.route[r0.length - 1]] === node(9, 9), 'the new route still reaches the checkpoint')
  router.removeCrater(slot)

  // A breaker that comes down closes a road by block(): roadsChanged() replans whoever it cuts off, inside the cooldown.
  const r1 = pack.rivals[1]
  const cut = r1.route[r1.index + 1]
  router.block(cut, true)
  const before1 = r1.replans
  r1.readyAt = now + 10000
  const m = pack.roadsChanged(now)
  let still = false
  for (let j = r1.index; j < r1.length; j++) if (r1.route[j] === cut) still = true
  check(m >= 1 && r1.replans === before1 + 1 && !still, `a road closed by a fallen breaker replans rival 1 at once despite its cooldown (${m} replanned)`)
  router.block(cut, false)

  // A crater on rival 2's own road, 30 m ahead and right of its line: it swerves left and brakes short.
  const i = 2, e = pack.edge[i]
  const ahead = Math.min(0.95, pack.t[i] + 300 / g.edgeLen[e])
  router.pointAt(e, ahead)
  const rx = -g.startDirZ[e], rz = g.startDirX[e]
  const hx = router.nearX + rx * 12, hz = router.nearZ + rz * 12
  const s2 = router.addCrater(hx, hz, 25, 80, 5)
  pack.speed[i] = 40
  pack.hazard(hx, hz, 25, now)
  pack.step(now += 16)
  const stopM = (ahead - pack.t[i]) * g.edgeLen[e] / 10
  const allowed = Math.sqrt(2 * pack.cars[i].brake * Math.max(0, stopM - STOP_SHORT))
  check(pack.evade[i] > 0 && pack.steer[i] < 0, `rival 2 swerves left of a crater on its right (steer ${pack.steer[i].toFixed(1)} cells)`)
  check(router.blocked[e] > 0 && pack.cap[i] <= allowed + 1e-9 && pack.targetSpeed[i] < 40, `and brakes to stop ${STOP_SHORT} m short of it ${stopM.toFixed(0)} m ahead (target ${pack.targetSpeed[i].toFixed(1)} m/s, cap ${pack.cap[i].toFixed(1)} <= ${allowed.toFixed(1)})`)
  router.removeCrater(s2)

  // A crater behind rival 3 on its own road closes that edge too; it drives on and leaves it.
  const j = 3, ej = pack.edge[j]
  pack.t[j] = Math.max(pack.t[j], 0.5)
  router.pointAt(ej, pack.t[j] - 0.3)
  const s3 = router.addCrater(router.nearX, router.nearZ, 20, 60, 5)
  pack.hazard(router.nearX, router.nearZ, 20, now)
  let left = false
  for (let f = 0; f < 20 * 60 && !left; f++) {
    pack.step(now += 16)
    drive(pack, j, 1 / 60)
    left = pack.edge[j] !== ej
  }
  check(router.blocked[ej] > 0 && left, `a crater behind rival 3 on its own road does not stop it: it leaves the edge (${left})`)
  router.removeCrater(s3)
}

// ── 4. Heat ──
console.log('4. Heat, evade, cooldown and busted')
const avenue = edgeBetween(node(0, 4), node(1, 4))
const side = edgeBetween(node(1, 1), node(2, 1))
function director(units = 4) {
  const d = new PursuitDirector(router)
  for (let u = 0; u < units; u++) {
    d.addUnit()
    d.ux[u] = 300 + u * 200; d.uz[u] = 4000 + 100; d.ufx[u] = 1; d.ufz[u] = 0
    d.uedge[u] = edgeBetween(node(u, 3), node(u, 4))
  }
  const s = d.suspect
  s[SUSPECT_X] = 500; s[SUSPECT_Z] = 4000; s[SUSPECT_EDGE] = avenue; s[SUSPECT_T] = 0.5; s[SUSPECT_SPEED] = 10
  return d
}
let clock = 0
const run = (d, seconds) => { const frames = Math.round(seconds * 60); for (let k = 0; k < frames; k++) d.step(clock += 16 + (k % 3 === 0 ? 1 : 0)) }
{
  const d = director()
  run(d, 0.05)
  d.suspect[SUSPECT_EDGE] = side // class 3: 13 m/s, speeding over 19.25
  d.suspect[SUSPECT_SPEED] = 40
  d.sees.fill(0)
  run(d, 5)
  check(d.state === PURSUIT_IDLE && d.heat === 0, 'speeding with no cop in sight starts nothing')
  d.sees.fill(1)
  run(d, 2.3)
  check(d.state === PURSUIT_IDLE, 'seen speeding for 2.3 s: still no chase')
  run(d, 0.4)
  check(d.state === PURSUIT_CHASE && d.level === 1, `seen speeding for 2.7 s: chase at heat ${d.level}`)
  const h0 = d.heat
  d.collision(CRASH_TRAFFIC)
  check(Math.abs(d.heat - h0 - 0.1) < 1e-9, `a crash into traffic in a chase adds 0.1 heat (${(d.heat - h0).toFixed(2)})`)
  d.collision(CRASH_COP)
  run(d, 30)
  check(d.level === 2 && d.wanted === 0, `crashing into a cop and 30 s more of speeding: heat ${d.level} (${d.heat.toFixed(2)}), ${d.wanted} more units wanted for 4`)
  run(d, 0.6)
  check(d.units.some((u) => u.role === ROLE_FRONT || u.role === ROLE_FLANK) && d.units.slice(0, 4).every((u) => u.role !== ROLE_NONE && u.length > 0),
    `the pincer: roles ${d.units.slice(0, 4).map((u) => ['none', 'front', 'flank', 'chase', 'search'][u.role]).join(', ')}, each with a route`)

  // Evade, then seen again, then lost for good.
  const lvl = d.level
  d.sees.fill(0)
  run(d, 0.1)
  check(d.state === PURSUIT_EVADE, 'out of sight: evading')
  run(d, EVADE_SECONDS[lvl] - 0.5)
  check(d.state === PURSUIT_EVADE, `still evading after ${(EVADE_SECONDS[lvl] - 0.4).toFixed(1)} s`)
  d.sees[0] = 1
  run(d, 0.1)
  check(d.state === PURSUIT_CHASE && d.level === lvl && d.timers[0] === 0, 'spotted again: back to the chase, heat kept, evade timer reset')
  d.sees.fill(0)
  d.suspect[SUSPECT_SPEED] = 12 // not speeding while hiding
  run(d, EVADE_SECONDS[lvl] + 0.2)
  check(d.state === PURSUIT_COOLDOWN && d.unitState.slice(0, 4).every((s) => s === UNIT_SEARCH), 'evade timer ran out: cooldown, the units search')
  run(d, 0.6)
  check(d.units.slice(0, 4).some((u) => u.role === ROLE_SEARCH && u.length > 0), 'searchers drive to where the player was going when last seen')
  // A ten-second frame hitch counts as one tenth of a second.
  d.step(clock += 10000)
  check(d.state === PURSUIT_COOLDOWN && d.timers[1] < 1, `a 10 s frame hitch adds ${d.timers[1].toFixed(2)} s to the cooldown timer`)
  run(d, COOLDOWN_SECONDS[lvl])
  check(d.state === PURSUIT_IDLE && d.level === lvl - 1 && d.heat > lvl - 0.05, `cooled down: escaped a level lower, heat ${lvl} -> ${d.level} (${d.heat.toFixed(3)}, draining)`)
  check(d.audio.pursuit === false && d.audio.siren === false && d.lightSpec.every((v, k) => k % LIGHT_FIELDS < LIGHT_R || v === 0), 'no chase: no siren, light bars dark')
  d.sees.fill(1)
  run(d, 0.05)
  check(d.state === PURSUIT_CHASE, 'still wanted: the next cop who sees the player chases at once')
}
{
  const d = director()
  d.collision(CRASH_COP)
  run(d, 0.1)
  check(d.state === PURSUIT_CHASE && d.level === 1, 'ramming a cop starts a chase at heat 1')
  // Pinned: under 5 km/h, a working cop within 15 m. Only cop 0 is anywhere near.
  for (let u = 1; u < 4; u++) d.ux[u] = d.suspect[SUSPECT_X] + 3000 + u * 500
  d.suspect[SUSPECT_SPEED] = 2 // 7.2 km/h
  d.ux[0] = d.suspect[SUSPECT_X] + 80; d.uz[0] = d.suspect[SUSPECT_Z]
  run(d, 10)
  check(d.state === PURSUIT_CHASE, 'crawling at 7.2 km/h beside a cop for 10 s is not busted')
  d.suspect[SUSPECT_SPEED] = 1
  d.ux[0] = d.suspect[SUSPECT_X] + 200
  run(d, 10)
  check(d.state === PURSUIT_CHASE, 'stopped 20 m from the nearest cop for 10 s is not busted')
  d.ux[0] = d.suspect[SUSPECT_X] + 80
  d.step(clock += 100000) // a hitch mid-bust must not bust
  run(d, BUST_SECONDS - 0.3)
  check(d.state === PURSUIT_CHASE, `stopped 8 m from a cop for ${(BUST_SECONDS - 0.2).toFixed(1)} s, a 100 s hitch among them: not yet (${d.timers[2].toFixed(2)} s)`)
  run(d, 0.4)
  check(d.state === PURSUIT_BUSTED && d.audio.busted, `at ${d.timers[2].toFixed(2)} s: busted`)
  d.reset()
  run(d, 0.05)
  check(d.state === PURSUIT_IDLE && d.heat === 0, 'reset: no chase, no heat')
}

// ── 5. Breakers, roles, lights and the mix ──
console.log('5. Breaker takedowns, light bars and the mix')
{
  const d = director(4)
  d.collision(CRASH_COP)
  run(d, 0.5)
  const lvl = d.level
  const bx = 1000, bz = 4000
  d.ux[0] = bx + 50; d.uz[0] = bz // inside
  d.ux[1] = bx; d.uz[1] = bz + 130 // at the edge (within 1.5 x 100)
  d.ux[2] = bx + 300; d.uz[2] = bz // clear
  d.ux[3] = bx - 600; d.uz[3] = bz
  const h0 = d.heat
  const out = d.breakerCollapse(7, bx, bz, 100, clock)
  check(out === 2 && d.unitState[0] === UNIT_WRECKED && d.unitState[1] === UNIT_DISABLED && d.unitState[2] === UNIT_PURSUE, `a breaker of 10 m wrecks the cop inside it and disables the one at its edge (${out} out; states ${[...d.unitState.slice(0, 4)].join(',')})`)
  const heat = HEAT_BREAKER + HEAT_TAKEDOWN + HEAT_DISABLE
  check(Math.abs(d.heat - h0 - heat) < 1e-9 && d.takedowns === 1 && d.disables === 1 && d.bounty === (1000 + 250) * (lvl + 1), `+${(d.heat - h0).toFixed(2)} heat, ${d.takedowns} takedown, ${d.disables} disabled, bounty ${d.bounty}`)
  const nitro = d.takeNitroBonus()
  check(Math.abs(nitro - (NITRO_TAKEDOWN + NITRO_DISABLE)) < 1e-9 && d.takeNitroBonus() === 0, `+${nitro.toFixed(2)} nitrous, taken once`)
  const again = d.breakerCollapse(7, bx, bz, 100, clock)
  check(again === 0 && d.takedowns === 1 && Math.abs(d.heat - h0 - heat) < 1e-9 && d.takeNitroBonus() === 0, 'the same breaker reported again scores nothing')
  check(d.units[0].edge === -1 && d.units[0].role === ROLE_NONE && d.units[0].length === 0, 'the wreck leaves the pincer')
  const mix = mixer()
  d.step(clock += 16)
  check(d.audio.breakerSmash, 'the frame after: breakerSmash is up')
  applyPursuitAudio(d.audio, mix)
  check(mix.racing.pursuitBreakerSmash === true, "and pulses the racing mix's pursuitBreakerSmash duck")
  d.step(clock += 16)
  check(!d.audio.breakerSmash, 'one frame only')
  check(d.wanted === 4 - 3, `heat ${d.level} wants ${4} units: ${d.wanted} more for the wreck`)

  // Light bars over a strobe cycle: unit 2 flashes red and blue; the wreck and the disabled unit are dark.
  let red = 0, blue = 0, dark = true, sirenMax = 0
  for (let k = 0; k < 60; k++) {
    d.step(clock += 16)
    const o = 2 * 2 * LIGHT_FIELDS
    red = Math.max(red, d.lightSpec[o + LIGHT_R]); blue = Math.max(blue, d.lightSpec[o + LIGHT_FIELDS + LIGHT_B])
    for (let j = 0; j < 2 * 2 * LIGHT_FIELDS; j++) if (j % LIGHT_FIELDS >= LIGHT_R && d.lightSpec[j] !== 0) dark = false
    sirenMax = Math.max(sirenMax, d.audioLevel[AUDIO_SIREN])
  }
  check(red > 3 && blue > 3 && dark, `a working unit's bar strobes red (${red.toFixed(1)}) and blue (${blue.toFixed(1)}); the wrecked and disabled units' are dark`)
  const calls = []
  d.emitLights({ addPoint: (...a) => calls.push(a) })
  check(calls.length >= 2 && calls.every((a) => a.length === 11 && a[6] > 0 && a[10] === 0), `emitLights hands ${calls.length} lit lamps to a lights.ts sink as addPoint(x, y, z, r, g, b, range, half, spec, priority, LIGHT_CAR)`)
  check(d.audio.siren && sirenMax > 0 && d.audioLevel[AUDIO_INTENSITY] > 0, `siren on (nearness ${sirenMax.toFixed(2)}), intensity ${d.audioLevel[AUDIO_INTENSITY].toFixed(2)}`)
  run(d, DISABLE_MS / 1000)
  check(d.unitState[1] === UNIT_PURSUE && d.unitState[0] === UNIT_WRECKED, 'the disabled unit rejoins after DISABLE_MS; the wreck stays out')
  check(d.units.slice(1, 4).every((u) => u.role === ROLE_FRONT || u.role === ROLE_FLANK || u.role === ROLE_CHASE), 'and is given a role again')
}

// ── 6. Allocation ──
console.log('6. No allocation a frame')
{
  const runProbe = (...flags) => {
    // --single-threaded: V8 optimises on the main thread, so what is optimised when is the same every run and the
    // early count repeats to the byte.
    const args = [...COUNTING_FLAGS, new URL(import.meta.url).pathname, '--alloc-probe', ...flags]
    const child = spawnSync(process.execPath, args, { encoding: 'utf8', env: process.env, timeout: 300000 })
    try { return JSON.parse(child.stdout.trim().split('\n').at(-1) ?? '') } catch { console.error(child.stdout, child.stderr); return null }
  }
  const clean = runProbe(), unplanned = runProbe('--no-plan'), leaky = runProbe('--leak')
  // The counter reads a deliberate allocation in each child (young-bytes.mjs `control`): a reader that returned 0 fails here.
  for (const [name, p] of [['clean', clean], ['no plan', unplanned], ['leak', leaky]]) {
    check(!!p && p.control >= p.controlLeast, p ? `${name} child: the counter sees a known allocation (${p.control} bytes counted for at least ${p.controlLeast})` : `${name} probe ran`)
  }
  // A collection inside a window would make its count negative. One boxed number a frame is 16 bytes a frame; the
  // bound is two. What is left (about 1.4 bytes a frame early, 0.3 to 1 warm) is route costing at leg changes and
  // code V8 has not optimised yet. The early race is what catches a boxing fault: a helper returning a double into
  // rivals' player progress, which rivals.ts once had, measured 132,592 bytes there against 12,400 without it, and
  // nothing extra warm.
  const fine = (bytes, frames) => bytes >= 0 && bytes < frames * 2
  check(!!clean && fine(clean.bytes, clean.frames) && clean.legs >= 3 && clean.chases >= 3 && clean.lamps > 0, clean
    ? `a warm race of ${clean.frames} frames (six rivals, the player's car, four cops with light bars; rival 0 through ${clean.legs} checkpoints, ${clean.chases} chases picked up again): ${clean.bytes} bytes, ${(clean.bytes / clean.frames).toFixed(2)} a frame (one boxed number a frame would be ${clean.frames * 16})`
    : 'allocation probe ran')
  check(!!unplanned && fine(unplanned.early, unplanned.frames) && fine(unplanned.bytes, unplanned.frames), unplanned
    ? `early too (race 3, before V8 has optimised everything), with the pincer planner left out: ${unplanned.early} bytes, ${(unplanned.early / unplanned.frames).toFixed(2)} a frame`
    : 'early probe ran')
  check(!!leaky && leaky.bytes >= leaky.frames * 16, leaky ? `the probe counts a deliberate small array a frame: ${leaky.bytes} bytes (${(leaky.bytes / leaky.frames).toFixed(0)} a frame)` : 'leak probe ran')
  // What the pincer planner costs before V8's top tier has it (about 1,100 plans). Its own scalars no longer box
  // (race-ai.ts `InterceptPlanner.f`, #704: 627,368 bytes in race 3 before, 199,280 after); what is left is the
  // router's search and reach in V8's middle tier. Held under 256 KB so it cannot come back unseen.
  const PLANNER_EARLY_MOST = 256 * 1024
  if (clean && unplanned) check(clean.early - unplanned.early < PLANNER_EARLY_MOST, `race 3 with the planner: ${clean.early - unplanned.early} bytes more (under ${PLANNER_EARLY_MOST}), from the router before V8 optimises it fully`)
}

if (failures.length) {
  console.error(`\nracing-ai: ${failures.length} failed`)
  process.exit(1)
}
console.log('\nracing-ai: ok')
