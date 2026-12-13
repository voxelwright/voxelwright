// End-to-end verification of Voxelwright's tennis court controller, core.wasm sports bridge,
// modal tennis foley hook, and 100 ms RTT deterministic rollback synchronization (#166).
// Runs directly against REAL `engine/page/core.wasm` (zero physics mocks).
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

import {
  BALL_RADIUS_CELLS,
  CourtFrame,
  DeterministicRollbackClient,
  ITF_COURT,
  ROLLBACK_INVALID_SNAPSHOT,
  SNAPSHOT_BYTES,
  SportsWasm,
  TICK_DT,
  TennisCourtController,
  cellsPerSecToKmh,
  decodeBallSnapshot,
  encodeBallSnapshot,
  kmhToCellsPerSec,
  racketPoseFromNormal,
} from '../../engine/page/sports-court.ts'
import { COMBAT_PATCHES, combatSound } from '../../engine/page/sound/combat.ts'
import { PRIM_FLOATS, RALLY_DEPTH, createCombatTools } from '../combat/combat-tools.ts'

const here = dirname(fileURLToPath(import.meta.url))
const wasmPath = join(here, '../../engine', 'page', 'core.wasm')
const wasmBytes = readFileSync(wasmPath)

async function instantiateSports() {
  const { instance } = await WebAssembly.instantiate(wasmBytes, {})
  return SportsWasm.fromInstance(instance)
}

function dist3(a, b) {
  return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2])
}

function allFinite3(v) {
  return Number.isFinite(v[0]) && Number.isFinite(v[1]) && Number.isFinite(v[2])
}

// ── Test 0: 40-Byte Wire Snapshot Codec Parity with core.wasm ───────────────

async function testWireSnapshotParity() {
  const wasm = await instantiateSports()
  wasm.reset()
  wasm.setCourt('hard', 0, 0, true)
  const id = wasm.spawn([12.345, 18.75, -64.125], [42.5, -18.25, 555.56], [285.5, -19.25, 44.75])
  wasm.step(5, false)

  const wasmSnapBytes = wasm.writeSnapshot(id)
  assert.ok(wasmSnapBytes instanceof Uint8Array && wasmSnapBytes.byteLength === SNAPSHOT_BYTES)

  const state = wasm.readBall(id)
  assert.ok(state)
  const tsSnapBytes = encodeBallSnapshot({
    tick: wasm.tick,
    pos: state.pos,
    vel: state.vel,
    spin: state.spin,
  })
  assert.equal(tsSnapBytes.byteLength, SNAPSHOT_BYTES)
  assert.equal(SNAPSHOT_BYTES, 40)
  assert.deepEqual(tsSnapBytes, wasmSnapBytes, 'TS 40-byte encoder must match core.wasm byte-for-byte')

  const decoded = decodeBallSnapshot(wasmSnapBytes)
  assert.equal(decoded.tick, wasm.tick)
  assert.deepEqual(decoded.pos, state.pos, 'position must round-trip losslessly as f32')
  assert.deepEqual(decoded.vel, state.vel, 'velocity must round-trip losslessly as f32')
  assert.deepEqual(decoded.spin, state.spin, 'spin must round-trip losslessly as f32')
  console.log('[pass] Test 0: 40-byte lossless wire codec matches core.wasm byte-for-byte')
}

// ── Test 1: 200 km/h Serve + Surface Bounces + Topspin Dip + Scoring ────────

async function testServeRallyAndScoring() {
  const surfaceResults = {}

  for (const surface of ['hard', 'clay', 'grass']) {
    const wasm = await instantiateSports()
    const court = new TennisCourtController(wasm, { surface })
    court.serve({ server: 'near', speedKmh: 200, spinRpm: 1500, targetX: 0, targetDepth: 48 })

    const launch = court.readBall()
    assert.ok(launch)
    const launchKmh = cellsPerSecToKmh(Math.hypot(...launch.vel))
    assert.ok(launchKmh >= 199 && launchKmh <= 201, `expected ~200 km/h serve, got ${launchKmh.toFixed(1)} km/h`)

    let firstBounce = null
    let postBounceState = null
    let maxPostBounceY = 0
    for (let t = 0; t < 180; t++) {
      const events = court.step(1)
      const ball = court.readBall()
      assert.ok(ball && allFinite3(ball.pos) && allFinite3(ball.vel) && allFinite3(ball.spin))
      for (const ev of events) {
        if (ev.type === 'bounce' && !firstBounce) {
          firstBounce = ev
          postBounceState = { pos: [...ball.pos], vel: [...ball.vel], spin: [...ball.spin] }
        }
      }
      if (firstBounce && ball.pos[1] > maxPostBounceY) {
        maxPostBounceY = ball.pos[1]
      }
    }

    assert.ok(firstBounce, `expected a court bounce on ${surface}`)
    assert.equal(firstBounce.surface, surface)
    assert.equal(firstBounce.side, 'far', `200 km/h serve must cross net to far court on ${surface}`)
    assert.equal(firstBounce.inBounds, true, `serve should land in service box on ${surface}, pos=${firstBounce.pos}`)
    assert.ok(firstBounce.pos[2] > 0 && firstBounce.pos[2] <= ITF_COURT.serviceLineDist + BALL_RADIUS_CELLS)
    surfaceResults[surface] = { bounce: firstBounce, postBounceState, maxPostBounceY }
  }

  // Verify surface bounce physics order: clay bounces higher than grass (e_n 0.80 vs 0.68),
  // and grass keeps higher forward speed than clay (lower friction mu 0.45 vs 0.85).
  assert.ok(
    surfaceResults.clay.maxPostBounceY > surfaceResults.grass.maxPostBounceY + 1.0,
    `clay apex (${surfaceResults.clay.maxPostBounceY.toFixed(2)}) should exceed grass apex (${surfaceResults.grass.maxPostBounceY.toFixed(2)})`,
  )
  assert.ok(
    surfaceResults.grass.postBounceState.vel[2] > surfaceResults.clay.postBounceState.vel[2] + 5.0,
    `grass post-bounce vz (${surfaceResults.grass.postBounceState.vel[2].toFixed(1)}) should exceed clay (${surfaceResults.clay.postBounceState.vel[2].toFixed(1)})`,
  )

  // Brushing upward racket swing imparts heavy topspin, causing a measurable Magnus topspin dip.
  const wasmRally = await instantiateSports()
  const rallyCourt = new TennisCourtController(wasmRally, { surface: 'hard' })
  // Incoming flat ball heading toward near player along -Z at 18 m/s (-180 cells/s).
  rallyCourt.spawnBall([0, 10.0, -78.5], [0, 0, -180], [0, 0, 0], 'far', 'rally')
  // Near player brushes forward (+Z at 220 cells/s) and upward (+Y at 220 cells/s).
  const prevPose = racketPoseFromNormal([0, 9.2, -80.0], [0, 0, 1], [0, 1, 0])
  const currPose = racketPoseFromNormal(
    [0, 9.2 + 220 * TICK_DT, -80.0 + 220 * TICK_DT],
    [0, 0, 1],
    [0, 1, 0],
  )
  rallyCourt.swingRacket('near', prevPose, currPose)
  const hitEvents = rallyCourt.step(1)
  const racketHit = hitEvents.find((e) => e.type === 'racket')
  assert.ok(racketHit, 'expected brushed racket impact event')
  assert.equal(racketHit.side, 'near')

  const afterHit = rallyCourt.readBall()
  assert.ok(afterHit)
  assert.ok(afterHit.vel[2] > 200, `returned ball should travel along +Z, got vz=${afterHit.vel[2].toFixed(1)}`)
  // Traveling along +Z, topspin is positive X angular velocity so (w x v).y = -wx * vz < 0 (downward Magnus dip).
  assert.ok(afterHit.spin[0] > 180, `expected >180 rad/s topspin from upward brush, got ${afterHit.spin[0].toFixed(1)} rad/s`)

  // Measure topspin landing distance vs an identical flat shot (zero spin) to confirm Magnus dip.
  const measureLandingZ = async (pos, vel, spin) => {
    const w = await instantiateSports()
    const c = new TennisCourtController(w, { surface: 'hard' })
    c.spawnBall(pos, vel, spin, 'near', 'rally')
    for (let t = 0; t < 400; t++) {
      const evs = c.step(1)
      const b = evs.find((e) => e.type === 'bounce')
      if (b) return b.pos[2]
    }
    throw new Error('ball never bounced')
  }
  const topspinLandingZ = await measureLandingZ(afterHit.pos, afterHit.vel, afterHit.spin)
  const flatLandingZ = await measureLandingZ(afterHit.pos, afterHit.vel, [0, 0, 0])
  const magnusDipCells = flatLandingZ - topspinLandingZ
  assert.ok(
    magnusDipCells > 10.0,
    `topspin (${topspinLandingZ.toFixed(1)}) should dip significantly shorter than flat (${flatLandingZ.toFixed(1)})`,
  )

  // Verify full tennis scoring transitions: 0 -> 15 -> 30 -> 40 -> Deuce -> Ad Near -> Deuce -> Ad Far -> Game.
  const scoreCourt = new TennisCourtController(await instantiateSports(), { surface: 'hard' })
  assert.equal(scoreCourt.getScore().call, '0-0')
  scoreCourt.awardPoint('near')
  assert.equal(scoreCourt.getScore().call, '15-0')
  scoreCourt.awardPoint('near')
  assert.equal(scoreCourt.getScore().call, '30-0')
  scoreCourt.awardPoint('near')
  assert.equal(scoreCourt.getScore().call, '40-0')
  scoreCourt.awardPoint('far')
  assert.equal(scoreCourt.getScore().call, '40-15')
  scoreCourt.awardPoint('far')
  assert.equal(scoreCourt.getScore().call, '40-30')
  scoreCourt.awardPoint('far')
  assert.equal(scoreCourt.getScore().call, 'Deuce')
  assert.equal(scoreCourt.getScore().isDeuce, true)
  scoreCourt.awardPoint('near')
  assert.equal(scoreCourt.getScore().call, 'Ad Near')
  assert.equal(scoreCourt.getScore().advantage, 'near')
  scoreCourt.awardPoint('far')
  assert.equal(scoreCourt.getScore().call, 'Deuce')
  scoreCourt.awardPoint('far')
  assert.equal(scoreCourt.getScore().call, 'Ad Far')
  const gameEv = scoreCourt.awardPoint('far')
  assert.equal(gameEv.gameWon, true)
  assert.equal(gameEv.score.farGames, 1)
  assert.equal(gameEv.score.nearGames, 0)
  assert.equal(gameEv.score.server, 'far', 'server must alternate after a game')
  assert.equal(gameEv.score.call, '0-0')

  // Verify live double-bounce point award from a real serve left unreturned.
  const doubleBounceCourt = new TennisCourtController(await instantiateSports(), { surface: 'clay' })
  doubleBounceCourt.serve({ server: 'near', speedKmh: 165, spinRpm: 1200, targetDepth: 44 })
  let pointEvent = null
  for (let t = 0; t < 480 && !pointEvent; t++) {
    const evs = doubleBounceCourt.step(1)
    pointEvent = evs.find((e) => e.type === 'point') ?? null
  }
  assert.ok(pointEvent, 'unreturned serve should end in a point event')
  assert.equal(pointEvent.winner, 'near')
  assert.equal(pointEvent.reason, 'double-bounce')
  assert.equal(doubleBounceCourt.getScore().nearDisplay, '15')

  console.log(
    `[pass] Test 1: 200 km/h serve across hard/clay/grass, topspin=${afterHit.spin[0].toFixed(1)} rad/s, Magnus dip=${magnusDipCells.toFixed(1)} cells, full scoring verified`,
  )
  return { topspinRadS: afterHit.spin[0], magnusDipCells }
}

// ── Test 2: 100 ms RTT (12-tick) & 133 ms (16-tick) Client-Server Rollback ──

async function testRollbackConvergence() {
  // Helper running two independent core.wasm instances (authoritative server + rollback client)
  // across an arbitrary RTT delay in ticks (e.g. 4, 12, 16 ticks = 33, 100, 133 ms).
  async function runScenario(rttTicks, expectNativeWasm) {
    const serverWasm = await instantiateSports()
    const clientWasm = await instantiateSports()

    const initialPos = [0.0, 12.0, -25.0]
    const initialVel = [15.0, 35.0, 320.0]
    const initialSpin = [-220.0, 0.0, 0.0]

    serverWasm.reset()
    serverWasm.setCourt('clay', 0, 0, true)
    const serverBallId = serverWasm.spawn(initialPos, initialVel, initialSpin)

    const client = new DeterministicRollbackClient(clientWasm, {
      surface: 'clay',
      groundY: 0,
      netZ: 0,
      courtEnabled: true,
    })
    client.spawnBall(initialPos, initialVel, initialSpin, 0)

    // Mid-rally opponent perturbation on the server at tick 2 (unknown to client until RTT elapses).
    const opponentSwing = {
      prev: racketPoseFromNormal([0.0, 12.5, -19.0], [0.0, 0.1, -1.0], [0.0, 1.0, 0.0]),
      curr: racketPoseFromNormal([0.0, 13.0, -20.5], [0.0, 0.15, -1.0], [0.0, 1.0, 0.0]),
    }

    // Local client swing at tick 5 (buffered locally and sent to server with tick stamp).
    const localSwingTick = 5
    const localSwing = {
      prev: racketPoseFromNormal([0.4, 11.5, -34.0], [0.0, 0.05, 1.0], [0.0, 1.0, 0.0]),
      curr: racketPoseFromNormal([0.4, 12.4, -32.2], [0.0, 0.05, 1.0], [0.0, 1.0, 0.0]),
    }

    const totalTicks = 2 + rttTicks
    let serverSnapAtTick2 = null

    for (let tick = 1; tick <= totalTicks; tick++) {
      // Client predicts locally and stamps outgoing local swing.
      const pred = client.predictTick(tick === localSwingTick ? localSwing : null)
      assert.equal(pred.tick, tick)
      if (tick === localSwingTick) {
        assert.ok(pred.outgoingInput && pred.outgoingInput.tick === localSwingTick)
      }

      // Authoritative server applies opponent swing at tick 2 and client's stamped swing at tick 5.
      if (tick === 2) {
        serverWasm.racketSwing(opponentSwing.prev, opponentSwing.curr)
      } else if (tick === localSwingTick && pred.outgoingInput) {
        serverWasm.racketSwing(pred.outgoingInput.swing.prev, pred.outgoingInput.swing.curr)
      }
      const sTick = serverWasm.step(1, false)
      assert.equal(sTick, tick)

      if (tick === 2) {
        serverSnapAtTick2 = serverWasm.writeSnapshot(serverBallId)
        assert.ok(serverSnapAtTick2 && serverSnapAtTick2.byteLength === SNAPSHOT_BYTES)
      }
    }

    const serverNow = serverWasm.readBall(serverBallId)
    const clientBefore = client.readBall()
    assert.ok(serverNow && clientBefore)

    const prePosErr = dist3(clientBefore.pos, serverNow.pos)
    assert.ok(prePosErr > 20.0, `expected large pre-rollback divergence for RTT=${rttTicks}, got ${prePosErr.toFixed(2)}`)

    // Late 40-byte server snapshot from tick 2 arrives after `rttTicks` delay!
    const res = client.reconcile(serverSnapAtTick2)
    assert.equal(res.status, 'replayed')
    assert.equal(res.serverTick, 2)
    assert.equal(res.clientTick, totalTicks)
    assert.equal(res.replayedTicks, rttTicks)
    assert.equal(res.usedWasmRollback, expectNativeWasm)
    assert.ok(res.state)

    const clientAfter = res.state
    assert.ok(allFinite3(clientAfter.pos) && allFinite3(clientAfter.vel) && allFinite3(clientAfter.spin), 'zero NaN allowed')

    const posErr = dist3(clientAfter.pos, serverNow.pos)
    const velErr = dist3(clientAfter.vel, serverNow.vel)
    const spinErr = dist3(clientAfter.spin, serverNow.spin)

    assert.ok(posErr < 1e-2, `RTT=${rttTicks} posErr ${posErr} >= 1e-2 cells`)
    assert.ok(velErr < 1e-2, `RTT=${rttTicks} velErr ${velErr} >= 1e-2 cells/s`)
    assert.ok(spinErr < 1e-2, `RTT=${rttTicks} spinErr ${spinErr} >= 1e-2 rad/s`)

    // Confirm a subsequent matching snapshot does not trigger redundant replay.
    const latestSnap = serverWasm.writeSnapshot(serverBallId)
    assert.ok(latestSnap)
    const matchRes = client.reconcile(latestSnap)
    assert.equal(matchRes.status, 'matched')
    assert.equal(matchRes.replayedTicks, 0)

    return { rttTicks, prePosErr, posErr, velErr, spinErr }
  }

  const r4 = await runScenario(4, true)   // 33 ms RTT (native WASM rollback)
  const r12 = await runScenario(12, true) // 100 ms RTT (native WASM rollback)
  const r16 = await runScenario(16, false) // 133 ms RTT (extended deterministic history replay)

  console.log(
    `[pass] Test 2: Rollback convergence — 33ms(4t): pos=${r4.posErr.toExponential(2)} | 100ms(12t): pre=${r12.prePosErr.toFixed(1)} -> pos=${r12.posErr.toExponential(2)} vel=${r12.velErr.toExponential(2)} spin=${r12.spinErr.toExponential(2)} | 133ms(16t): pos=${r16.posErr.toExponential(2)}`,
  )
  return { r4, r12, r16 }
}

// ── Test 3: Modal Tennis Audio Foley Hook ───────────────────────────────────

async function testAudioFoleyHook() {
  // 3a. Verify direct callback parameters on sweet-spot hit, rim hit, bounces, and net impact.
  const recorded = { pops: [], bounces: [], nets: [] }
  const synthCalls = []
  const fakeVoice = {
    play(patch, opts) {
      synthCalls.push({ patch, opts })
      return true
    },
    hold() { return 1 },
    release() {},
    glide() {},
    place() {},
  }
  const realCombat = combatSound(fakeVoice, { jitter: false })
  const audioSink = {
    tennisPop(opts) {
      recorded.pops.push(opts)
      return realCombat.tennisPop(opts)
    },
    tennisBounce(opts) {
      recorded.bounces.push(opts)
      return realCombat.tennisBounce(opts)
    },
    tennisNet(opts) {
      recorded.nets.push(opts)
      return realCombat.tennisNet(opts)
    },
  }

  // Sweet-spot racket hit vs off-center rim hit.
  const wasmA = await instantiateSports()
  const court = new TennisCourtController(wasmA, { surface: 'hard', sound: audioSink })
  const events = []
  court.setEventListener((ev) => events.push(ev))

  // Sweet-spot strike (ball centered at [0, 10, -79.2], racket centered at [0, 10, -80]).
  court.spawnBall([0, 10.0, -79.2], [0, 0, -200], [0, 0, 0], 'far', 'rally')
  court.swingRacket(
    'near',
    racketPoseFromNormal([0, 10.0, -80.0], [0, 0, 1]),
    racketPoseFromNormal([0, 10.0, -79.4], [0, 0, 1]),
  )
  court.step(1)

  // Rim strike (ball shifted 1.15 cells off racket center along local Y -> semi_b = 1.25 -> offset ~0.92).
  court.spawnBall([0, 11.15, -79.2], [0, 0, -200], [0, 0, 0], 'far', 'rally')
  court.swingRacket(
    'near',
    racketPoseFromNormal([0, 10.0, -80.0], [0, 0, 1]),
    racketPoseFromNormal([0, 10.0, -79.4], [0, 0, 1]),
  )
  court.step(1)

  const racketEvents = events.filter((e) => e.type === 'racket')
  assert.equal(racketEvents.length, 2, 'expected both sweet-spot and rim racket events')
  const [centerEv, rimEv] = racketEvents
  assert.ok(centerEv.sweetSpotOffset < 0.25, `center hit offset should be small, got ${centerEv.sweetSpotOffset}`)
  assert.ok(rimEv.sweetSpotOffset > 0.7, `rim hit offset should be near 1, got ${rimEv.sweetSpotOffset}`)
  assert.ok(centerEv.sweetSpot > rimEv.sweetSpot + 0.5, 'sweetSpot quality must decrease toward the rim')

  assert.equal(recorded.pops.length, 2)
  for (const p of recorded.pops) {
    assert.ok(p.velocity >= 0.08 && p.velocity <= 1, `invalid tennisPop velocity: ${p.velocity}`)
    assert.ok(p.sweetSpot >= 0 && p.sweetSpot <= 1, `invalid sweetSpot: ${p.sweetSpot}`)
    assert.ok(Array.isArray(p.at) && allFinite3(p.at))
  }
  // Confirm combatSound actually fired tennisPop for center and tennisFrame for rim!
  assert.ok(synthCalls.some((c) => c.patch === COMBAT_PATCHES.tennisPop))
  assert.ok(synthCalls.some((c) => c.patch === COMBAT_PATCHES.tennisFrame))

  // Court bounces across hard, clay, and grass.
  for (const surface of ['hard', 'clay', 'grass']) {
    court.setSurface(surface)
    court.spawnBall([0, 3.0, 20.0], [0, -90, 50], [0, 0, 0], 'near', 'rally')
    for (let t = 0; t < 20; t++) {
      const evs = court.step(1)
      if (evs.some((e) => e.type === 'bounce')) break
    }
  }
  assert.equal(recorded.bounces.length, 3, 'expected 1 bounce per surface preset')
  assert.deepEqual(
    recorded.bounces.map((b) => b.surface),
    ['hard', 'clay', 'grass'],
  )
  for (const b of recorded.bounces) {
    assert.ok(b.velocity >= 0.08 && b.velocity <= 1, `invalid bounce velocity: ${b.velocity}`)
    assert.ok(Array.isArray(b.at) && allFinite3(b.at))
  }
  assert.ok(synthCalls.some((c) => c.patch === COMBAT_PATCHES.tennisBounce))

  // Net mesh impact triggers tennisNet foley.
  court.setSurface('hard')
  court.spawnBall([0, 4.0, -4.0], [0, 0, kmhToCellsPerSec(150)], [0, 0, 0], 'near', 'rally')
  for (let t = 0; t < 12; t++) {
    const evs = court.step(1)
    if (evs.some((e) => e.type === 'net')) break
  }
  assert.ok(recorded.nets.length >= 1, 'expected net impact foley callback')
  assert.ok(recorded.nets[0].velocity >= 0.08 && recorded.nets[0].velocity <= 1)
  assert.ok(synthCalls.some((c) => c.patch === COMBAT_PATCHES.tennisNet))

  console.log(
    `[pass] Test 3: Audio foley verified — pops=${recorded.pops.length} (centerOffset=${centerEv.sweetSpotOffset.toFixed(2)}, rimOffset=${rimEv.sweetSpotOffset.toFixed(2)}), bounces=${recorded.bounces.length} (hard/clay/grass), nets=${recorded.nets.length}`,
  )
}

// ── Test 4: San Francisco City-Scale Court Frame, Whole-Cell Voxel Origin & ?fine Rejection ──

async function testSfCityScaleCourtFrameAndOrigin() {
  const sfOrigin = [516466.6, 859.8, 664022.6]

  // 4a. Slow & medium motion along Z at SF coordinates (z ≈ 664,023 where world f32 1 ULP = 0.0625 cells)
  // must match the exact same shot at origin [0, 0, 0] to sub-millimetre precision.
  // Previously: < 15 cells/s froze completely, 20 cells/s travelled 30, 100 cells/s drifted by ~10 cells.
  for (const vz of [10, 20, 100]) {
    const runAt = async (origin) => {
      const wasm = await instantiateSports()
      const court = new TennisCourtController(wasm, { origin, surface: 'hard' })
      const startPos = [origin[0], origin[1] + 50, origin[2] - 80]
      court.spawnBall(startPos, [0, 60, vz], [0, 0, 0], 'near', 'rally')
      for (let t = 0; t < 120; t++) court.step(1)
      const end = court.readBall()
      assert.ok(end && allFinite3(end.pos))
      return end.pos[2] - startPos[2]
    }
    const dzOrigin = await runAt([0, 0, 0])
    const dzSf = await runAt(sfOrigin)
    assert.ok(
      Math.abs(dzSf - dzOrigin) < 1e-3,
      `SF z-motion at vz=${vz} (${dzSf.toFixed(4)}) must match [0,0,0] (${dzOrigin.toFixed(4)}) within 1e-3 cells`,
    )
  }

  // 4b. useWorld voxel collision adds whole-cell world_origin back in core.wasm (`lib.rs`).
  {
    const { instance } = await WebAssembly.instantiate(wasmBytes, {})
    const raw = instance.exports
    const ox = 705
    const oz = 4070
    const groundTop = raw.ground_at(ox, oz)
    const wasm = SportsWasm.fromInstance(instance)
    // Analytical court disabled: ball falls solely onto core.wasm's real terrain voxels at (ox, groundTop, oz).
    const frame = new CourtFrame([ox, groundTop + 1, oz])
    wasm.setOrigin(frame.cellOrigin)
    wasm.setCourt('hard', 0, 0, false, 0)
    const id = wasm.spawn([0, 4.0, 0], [0, -80, 0], [0, 0, 0])
    let voxelHit = null
    for (let t = 0; t < 30 && !voxelHit; t++) {
      wasm.step(1, true)
      voxelHit = wasm.readImpacts().find((imp) => imp.ballId === id && imp.kind === 'voxel') ?? null
    }
    assert.ok(voxelHit, 'ball with useWorld=true must collide against world voxels offset by world_origin')
    const worldHitY = frame.toWorldPos(voxelHit.pos)[1]
    assert.ok(
      Math.abs(worldHitY - (groundTop + 1 + BALL_RADIUS_CELLS)) < 1.5,
      `voxel hit y (${worldHitY.toFixed(2)}) should match world ground top (${groundTop + 1})`,
    )
  }

  // 4c. DeterministicRollbackClient shares CourtFrame at SF coordinates.
  {
    const srvWasm = await instantiateSports()
    const cliWasm = await instantiateSports()
    const frame = new CourtFrame(sfOrigin)
    srvWasm.setOrigin(frame.cellOrigin)
    srvWasm.setCourt('clay', frame.localOrigin[1], frame.localOrigin[2], true, frame.localOrigin[0])
    const startWorld = [sfOrigin[0], sfOrigin[1] + 14, sfOrigin[2] - 25]
    const srvId = srvWasm.spawn(frame.toLocalPos(startWorld), [12, 30, 12], [0, 0, 0])

    const client = new DeterministicRollbackClient(cliWasm, { origin: sfOrigin, surface: 'clay' })
    client.spawnBall(startWorld, [12, 30, 12], [0, 0, 0], 0)
    for (let t = 1; t <= 12; t++) {
      srvWasm.step(1, false)
      client.predictTick()
    }
    const srvSnap = srvWasm.writeSnapshot(srvId)
    assert.ok(srvSnap)
    const res = client.reconcile(srvSnap)
    assert.equal(res.status, 'matched', `SF rollback client must match server at tick 12, got ${res.status}`)
    const ballWorld = client.readBall()
    assert.ok(ballWorld && ballWorld.pos[2] > startWorld[2] + 0.8, 'SF rollback ball must advance along +Z')
  }

  // 4d. ?fine=1/2 (`cellScale !== 1`) is rejected loudly.
  {
    const wasm = await instantiateSports()
    assert.throws(() => new TennisCourtController(wasm, { cellScale: 2 }), RangeError)
    assert.throws(() => new DeterministicRollbackClient(wasm, { cellScale: 4 }), RangeError)
  }

  console.log('[pass] Test 4: SF city-scale CourtFrame (z≈664,023), voxel world_origin, rollback frame, and ?fine rejection verified')
}

// ── Test 5: Exact Impact-Driven Line Calls & Contact Classification ─────────

async function testExactImpactsLineCallsAndNoFalseEvents() {
  // 5a. Exact TOI bounce position for line call (old linear interpolation missed by 1-3 cm on hard court).
  {
    const wasm = await instantiateSports()
    const court = new TennisCourtController(wasm, { surface: 'hard' })
    // Drop fast low-angle ball from 0.12 cells above contact plane: bounces early in the 1/120 s tick.
    const z0 = 30.0
    const vz = 480.0
    const vy = -120.0
    const y0 = BALL_RADIUS_CELLS + 0.12
    court.spawnBall([0, y0, z0], [0, vy, vz], [0, 0, 0], 'near', 'rally')
    const events = court.step(1)
    const bounce = events.find((e) => e.type === 'bounce')
    assert.ok(bounce, 'expected exact bounce event')
    // Exact TOI time t_hit ≈ 0.12 / 120 = 0.001 s -> z_hit ≈ 30.0 + 480 * 0.001 = 30.48 (minus tiny drag).
    // Old linear interp used post-bounce slowed horizontal velocity + full tick displacement, erring by >0.15 cells (1.5+ cm).
    assert.ok(
      Math.abs(bounce.pos[2] - 30.48) < 0.04,
      `expected exact TOI bounce z near 30.48, got ${bounce.pos[2].toFixed(4)}`,
    )
  }

  // 5b. Ground bounce right near the net must NEVER fire a false 'net' event.
  {
    const wasm = await instantiateSports()
    const court = new TennisCourtController(wasm, { surface: 'clay' })
    // Heavy backspin bounce at z = -0.35 (just in front of the net, moving toward -Z/checking hard in Z):
    // causes a large Z velocity delta near the net plane without touching the net.
    court.spawnBall([0, BALL_RADIUS_CELLS + 0.15, -0.35], [0, -100, -120], [-420, 0, 0], 'far', 'rally')
    const events = court.step(1)
    assert.ok(events.some((e) => e.type === 'bounce'), 'expected ground bounce near net')
    assert.equal(
      events.some((e) => e.type === 'net'),
      false,
      `ground bounce near net must not fire false net event: ${JSON.stringify(events)}`,
    )
  }

  // 5c. Ground bounce while a whiff swing is queued nearby must fire 'bounce' and NOT false 'racket'.
  {
    const wasm = await instantiateSports()
    const court = new TennisCourtController(wasm, { surface: 'hard' })
    court.spawnBall([0, BALL_RADIUS_CELLS + 0.15, -40.0], [0, -120, 20], [0, 0, 0], 'far', 'rally')
    // Swing passes 2.0 cells away along +Y (misses ball, within old heuristic's broad distance threshold).
    court.swingRacket(
      'near',
      racketPoseFromNormal([0, 2.5, -40.2], [0, 0, 1]),
      racketPoseFromNormal([0, 2.5, -39.6], [0, 0, 1]),
    )
    const events = court.step(1)
    assert.ok(events.some((e) => e.type === 'bounce'), 'expected bounce event despite nearby whiff swing')
    assert.equal(
      events.some((e) => e.type === 'racket'),
      false,
      'nearby whiff swing must not hijack ground bounce as a racket hit',
    )
  }

  // 5d. Same-tick ground bounce + racket hit must report BOTH events in order.
  {
    const wasm = await instantiateSports()
    const court = new TennisCourtController(wasm, { surface: 'hard' })
    court.spawnBall([0, BALL_RADIUS_CELLS + 0.15, -20.0], [0, -120, 0], [0, 0, 0], 'far', 'rally')
    court.swingRacket(
      'near',
      racketPoseFromNormal([0, 0.90, -20.0], [0, -1, 0], [0, 0, 1]),
      racketPoseFromNormal([0, 0.85, -20.0], [0, -1, 0], [0, 0, 1]),
    )
    const events = court.step(1)
    const types = events.map((e) => e.type)
    assert.ok(types.includes('bounce') && types.includes('racket'), `expected both bounce and racket in same tick, got ${types}`)
  }

  console.log('[pass] Test 5: Exact TOI line calls, no false net/racket heuristics, and same-tick multi-impact reporting verified')
}

// ── Test 6: serve() Division Guards & Render Interpolation ──────────────────

async function testServeDivisionGuardsAndInterpolation() {
  const wasm = await instantiateSports()
  const court = new TennisCourtController(wasm, { surface: 'hard' })

  // Custom opts.pos sitting directly over the serve target (tLand == 0) must remain finite.
  court.serve({ server: 'near', pos: [0, 20, 48], targetX: 0, targetDepth: 48 })
  const overTarget = court.readBall()
  assert.ok(overTarget && allFinite3(overTarget.pos) && allFinite3(overTarget.vel) && allFinite3(overTarget.spin))

  // Custom opts.pos sitting directly on the net plane (tNet == 0) must remain finite.
  court.serve({ server: 'near', pos: [0, 20, 0], targetX: 0, targetDepth: 48 })
  const onNet = court.readBall()
  assert.ok(onNet && allFinite3(onNet.pos) && allFinite3(onNet.vel) && allFinite3(onNet.spin))

  // Render interpolation blends previous and current tick poses smoothly.
  court.spawnBall([0, 15, -20], [0, 0, 240], [0, 0, 0], 'near', 'rally')
  const p0 = court.readBall()
  court.step(1)
  const p1 = court.readBall()
  const pMid = court.readInterpolatedBall(0.5)
  assert.ok(p0 && p1 && pMid)
  assert.ok(Math.abs(pMid.pos[2] - 0.5 * (p0.pos[2] + p1.pos[2])) < 1e-4, 'alpha=0.5 must return exact midpoint')

  console.log('[pass] Test 6: serve() tLand/tNet division guards and render interpolation verified')
}

// ── Test 7: Rollback Edge Cases (Corrected Code, Stale, Hitch Snap, Pending Swing, Shared Wasm) ──

async function testRollbackEdgeCases() {
  // 7a. Corrected at latest_tick returns 'corrected' (not 'matched'), and stale snapshots are ignored.
  {
    const wasm = await instantiateSports()
    const client = new DeterministicRollbackClient(wasm, { surface: 'hard' })
    client.spawnBall([0, 12, -20], [0, 0, 100], [0, 0, 0], 0)
    client.predictTick()
    const snap1 = client.encodeSnapshot()
    client.predictTick()
    client.predictTick()
    const snap3 = client.encodeSnapshot()
    assert.ok(snap1 && snap3)

    const mutated3 = decodeBallSnapshot(snap3)
    mutated3.pos[0] += 0.5
    const corrRes = client.reconcile(encodeBallSnapshot(mutated3))
    assert.equal(corrRes.status, 'corrected', `mismatch at latest_tick must report 'corrected', got ${corrRes.status}`)
    assert.equal(corrRes.replayedTicks, 0)
    assert.ok(Math.abs(client.readBall().pos[0] - mutated3.pos[0]) < 1e-4)

    // Older snapshot (tick 1 < lastServerTick 3) and duplicate (tick 3) must be ignored as 'stale'.
    const old1 = decodeBallSnapshot(snap1)
    old1.pos[0] = -88
    assert.equal(client.reconcile(encodeBallSnapshot(old1)).status, 'stale')
    assert.ok(Math.abs(client.readBall().pos[0] - mutated3.pos[0]) < 1e-4, 'stale snapshot must not overwrite state')
    assert.equal(client.reconcile(encodeBallSnapshot(mutated3)).status, 'stale')
  }

  // 7b. Hard-snap recovers when the server jumps ahead after a client hitch.
  {
    const srvWasm = await instantiateSports()
    const cliWasm = await instantiateSports()
    srvWasm.setCourt('hard', 0, 0, true)
    const srvId = srvWasm.spawn([0, 14, -40], [0, 20, 200], [0, 0, 0])
    const client = new DeterministicRollbackClient(cliWasm, { surface: 'hard' })
    client.spawnBall([0, 14, -40], [0, 20, 200], [0, 0, 0], 0)

    // Client hitches (steps 2 ticks) while server advances 40 ticks.
    client.predictTick()
    client.predictTick()
    srvWasm.step(40, false)
    const aheadSnap = srvWasm.writeSnapshot(srvId)
    assert.ok(aheadSnap)

    const snapRes = client.reconcile(aheadSnap)
    assert.equal(snapRes.status, 'snapped', `server ahead must hard-snap, got ${snapRes.status}`)
    assert.equal(client.tick, 40)

    // Subsequent ticks stay synchronized (no permanent out-of-window).
    srvWasm.step(1, false)
    client.predictTick()
    const nextSnap = srvWasm.writeSnapshot(srvId)
    assert.ok(nextSnap)
    assert.equal(client.reconcile(nextSnap).status, 'matched')
  }

  // 7c. advanceTime retains pendingSwing across zero-tick frames (e.g. 240 Hz display).
  {
    const wasm = await instantiateSports()
    const client = new DeterministicRollbackClient(wasm, { surface: 'hard' })
    client.spawnBall([0, 10, -79.2], [0, 0, -200], [0, 0, 0], 0)
    const swing = {
      prev: racketPoseFromNormal([0, 10, -80.0], [0, 0, 1]),
      curr: racketPoseFromNormal([0, 10, -79.2], [0, 0, 1]),
    }
    const f1 = client.advanceTime(0.003, swing) // < TICK_DT (0.00833s) -> 0 ticks stepped
    assert.equal(f1.ticksStepped, 0)
    assert.equal(f1.outgoingInputs.length, 0)
    assert.ok(f1.alpha > 0.3 && f1.alpha < 0.4)

    const f2 = client.advanceTime(0.006) // accumulator now 0.009s -> 1 tick stepped, deferred swing fires!
    assert.equal(f2.ticksStepped, 1)
    assert.equal(f2.outgoingInputs.length, 1)
    assert.ok(f2.state && f2.state.vel[2] > 0, `deferred swing should hit ball, got vz=${f2.state?.vel[2]}`)
  }

  // 7d. Extended-RTT fallback compares before replaying AND does not reset/step bystander balls in shared SportsWasm.
  {
    const sharedWasm = await instantiateSports()
    const srvWasm = await instantiateSports()
    srvWasm.setCourt('hard', 0, 0, true)
    const srvId = srvWasm.spawn([0, 14, -40], [0, 30, 180], [0, 0, 0])

    const client = new DeterministicRollbackClient(sharedWasm, { surface: 'hard' })
    client.spawnBall([0, 14, -40], [0, 30, 180], [0, 0, 0], 0)
    // Spawn an unrelated bystander ball in the SAME SportsWasm instance.
    const bystanderId = sharedWasm.spawn([20, 18, 10], [5, 0, -40], [0, 0, 0])

    let srvSnap2 = null
    let srvSnap4 = null
    for (let t = 1; t <= 22; t++) {
      srvWasm.step(1, false)
      client.predictTick()
      if (t === 2) srvSnap2 = srvWasm.writeSnapshot(srvId)
      if (t === 4) srvSnap4 = srvWasm.writeSnapshot(srvId)
    }
    const bystanderBefore = sharedWasm.readBall(bystanderId)
    assert.ok(bystanderBefore && srvSnap2 && srvSnap4)

    // Exact matching extended-RTT snapshot (span = 20 > 15): must return 'matched' with 0 replayed ticks!
    const matchExt = client.reconcile(srvSnap2)
    assert.equal(matchExt.status, 'matched', `matching long-lag snapshot must not replay, got ${matchExt.status}`)
    assert.equal(matchExt.replayedTicks, 0)
    assert.equal(matchExt.usedWasmRollback, false)

    // Mismatched extended-RTT snapshot (span = 18 > 15): must replay ONLY client's ball, keeping bystander intact!
    const bad4 = decodeBallSnapshot(srvSnap4)
    bad4.pos[0] += 1.0
    const repExt = client.reconcile(encodeBallSnapshot(bad4))
    assert.equal(repExt.status, 'replayed')
    assert.equal(repExt.replayedTicks, 18)
    assert.equal(repExt.usedWasmRollback, false)

    const bystanderAfter = sharedWasm.readBall(bystanderId)
    assert.ok(bystanderAfter, 'bystander ball in shared SportsWasm must not be wiped by extended-RTT fallback')
    assert.deepEqual(bystanderAfter.pos, bystanderBefore.pos, 'bystander ball must not be stepped by client replay')
    assert.deepEqual(bystanderAfter.vel, bystanderBefore.vel)
  }

  // 7e. Raw NaN snapshot rejected at both WASM FFI and client levels without poisoning ball state.
  {
    const wasm = await instantiateSports()
    const client = new DeterministicRollbackClient(wasm, { surface: 'hard' })
    client.spawnBall([0, 12, -10], [0, 0, 80], [0, 0, 0], 0)
    client.predictTick()
    const before = client.readBall()
    const nanBytes = new Uint8Array(SNAPSHOT_BYTES)
    const dv = new DataView(nanBytes.buffer)
    dv.setUint32(0, 1, true)
    dv.setFloat32(4, Number.NaN, true)
    assert.equal(wasm.rollback(client.ballId, nanBytes, false), ROLLBACK_INVALID_SNAPSHOT)
    assert.equal(client.reconcile(nanBytes).status, 'invalid-snapshot')
    assert.deepEqual(client.readBall().pos, before.pos)
  }

  console.log('[pass] Test 7: Rollback edge cases (corrected code, stale, hitch snap, zero-tick pendingSwing, shared SportsWasm, NaN guard) verified')
}

// ── Test 8: Assisted Return Strike Grid (Baseline to Right at the Net, Both Sides, Full Height) ──

function racketRimCentre(tools, eye, forward = [0, 0, 1]) {
  const { data, count } = tools.drawList(eye, forward)
  let sx = 0, sy = 0, sz = 0, n = 0
  for (let i = 0; i < count; i++) {
    const o = i * PRIM_FLOATS
    if (Math.abs(data[o + 3] - 0.09) < 1e-6 && Math.abs(data[o + 7] - 0.09) < 1e-6) {
      sx += data[o]
      sy += data[o + 1]
      sz += data[o + 2]
      n++
    }
  }
  return n >= 10 ? [sx / n + eye[0], sy / n + eye[1], sz / n + eye[2]] : null
}

async function testAssistedReturnGrid() {
  const origin = [516466.6, 859.8, 664141.45]
  const sfEye = [origin[0], origin[1] + 16, origin[2] - ITF_COURT.halfLength]
  const cellOrigin = origin.map((v) => Math.round(v))
  const targetZRel = ITF_COURT.halfLength * RALLY_DEPTH
  const mod = await WebAssembly.compile(wasmBytes)

  const pzs = [-135, -118.85, -90, -64, -40, -20, -10, -6, -4, -2, -1.5, -1.0, -0.7]
  const pxs = [-52, -45, -25, 0, 25, 45, 52]
  const hs = [0.5, 1, 2, 4, 8, 14, 24]
  const incoming = [
    { name: 'rally', vel: [0, -10, -220], spin: [-150, 0, 0] },
    { name: 'fast', vel: [0, -60, -420], spin: [-300, 0, 0] },
    { name: 'cross', vel: [60, -30, -180], spin: [0, 250, 0] },
    { name: 'away', vel: [0, 15, 120], spin: [150, 0, 0] },
  ]

  let total = 0
  let checkedVisualRacket = false
  let maxRacketToBall = 0
  const maxAllowedContactGap = BALL_RADIUS_CELLS + 0.2 // ball radius (3.35 cm) + 2 cm = 0.535 cells
  const depthErrsNormal = []

  for (const inc of incoming) {
    for (const pz of pzs) {
      for (const px of pxs) {
        for (const h of hs) {
          total++
          const sports = SportsWasm.fromInstance(await WebAssembly.instantiate(mod, {}))
          const events = []
          const tools = await createCombatTools(
            null,
            'rgba16float',
            { sports, groundAt: () => origin[1], onTennisEvent: (e) => events.push(e) },
          )
          tools.select('tennis')
          tools.tennisClick(sfEye, [0, 0, 1])
          const bid = tools.state().tennis.ballId
          const localPos = [
            origin[0] + px - cellOrigin[0],
            origin[1] + h - cellOrigin[1],
            origin[2] + pz - cellOrigin[2],
          ]
          sports.snapBall(bid, sports.tick, localPos, inc.vel, inc.spin)
          events.length = 0
          const from = [origin[0] + px, origin[1] + h + 10, origin[2] + pz - 6]
          const checkVisual = !checkedVisualRacket && pz === -90 && px === 0 && h === 8
          const primsBeforeSwing = checkVisual ? tools.drawList(from, [0, -0.3, 1]).count : 0
          tools.tennisClick(from, [0, 0, 1])

          if (checkVisual) {
            checkedVisualRacket = true
            const primsDuringSwing = tools.drawList(from, [0, -0.3, 1]).count
            assert.ok(
              primsDuringSwing >= primsBeforeSwing + 14,
              `visual racket should draw during swing (before=${primsBeforeSwing}, during=${primsDuringSwing})`,
            )
          }

          let hit = null
          let hitFrame = -1
          let shotDir = null
          let prevProj = 0
          let followChecks = 0
          let farBounce = null
          let sawNet = false
          let sawOut = false
          for (let f = 0; f < 900; f++) {
            tools.update(1 / 120, from, [0, 0, 1])
            for (const e of events) {
              if (!hit && e.type === 'racket' && e.side === 'near') {
                hit = e
                hitFrame = f
                const vLen = Math.hypot(e.vel[0], e.vel[1], e.vel[2])
                shotDir = [e.vel[0] / vLen, e.vel[1] / vLen, e.vel[2] / vLen]
                const rAtHit = racketRimCentre(tools, from, [0, 0, 1])
                assert.ok(rAtHit, `grid (${inc.name}, pz=${pz}, px=${px}, h=${h}): racket must be drawn on hit tick`)
                const gap = dist3(rAtHit, e.pos)
                if (gap > maxRacketToBall) maxRacketToBall = gap
                assert.ok(
                  gap <= maxAllowedContactGap,
                  `F1 grid (${inc.name}, pz=${pz}, px=${px}, h=${h}): racket-to-ball at hit tick ${gap.toFixed(3)} > ${maxAllowedContactGap.toFixed(3)} cells`,
                )
              }
              if (e.type === 'net') sawNet = true
              if (e.type === 'out') sawOut = true
              if (!farBounce && e.type === 'bounce' && e.side === 'far') farBounce = e
            }
            events.length = 0
            if (hit && f > hitFrame && f <= hitFrame + 6) {
              const rNow = racketRimCentre(tools, from, [0, 0, 1])
              assert.ok(rNow, `F1 follow-through frame ${f - hitFrame} must draw racket`)
              const proj =
                (rNow[0] - hit.pos[0]) * shotDir[0] +
                (rNow[1] - hit.pos[1]) * shotDir[1] +
                (rNow[2] - hit.pos[2]) * shotDir[2]
              assert.ok(
                proj > prevProj,
                `F1 follow-through (${inc.name}, pz=${pz}, px=${px}, h=${h}, df=${f - hitFrame}): expected forward progress along shotDir (${proj.toFixed(3)} <= ${prevProj.toFixed(3)})`,
              )
              prevProj = proj
              followChecks++
            }
            if (farBounce || sawOut) break
          }
          tools.destroy()

          assert.ok(hit, `grid (${inc.name}, pz=${pz}, px=${px}, h=${h}): assisted swing must strike ball`)
          assert.ok(followChecks >= 4, `F1 follow-through must verify at least 4 post-hit ticks (got ${followChecks})`)
          assert.equal(sawNet, false, `grid (${inc.name}, pz=${pz}, px=${px}, h=${h}): assisted return must clear net`)
          assert.ok(
            farBounce && farBounce.inBounds && !sawOut,
            `grid (${inc.name}, pz=${pz}, px=${px}, h=${h}): assisted return must land in far court (zRel=${farBounce ? (farBounce.pos[2] - origin[2]).toFixed(1) : 'none'})`,
          )
          if (pz <= -4) {
            depthErrsNormal.push(farBounce.pos[2] - origin[2] - targetZRel)
          }
        }
      }
    }
  }

  assert.equal(checkedVisualRacket, true)
  const absSorted = depthErrsNormal.map((e) => Math.abs(e)).sort((a, b) => a - b)
  const absMean = absSorted.reduce((a, b) => a + b, 0) / absSorted.length
  const p95 = absSorted[Math.floor(absSorted.length * 0.95)]
  assert.ok(absMean < 0.5, `expected mean |depthErr| < 0.5 cells for pz <= -4, got ${absMean.toFixed(3)}`)
  assert.ok(p95 < 0.5, `expected p95 |depthErr| < 0.5 cells for pz <= -4, got ${p95.toFixed(3)}`)

  console.log(
    `[pass] Test 8: Assisted strike grid (${total}/${total} cleared net and landed in bounds; max racket-to-ball at hit=${maxRacketToBall.toFixed(4)} cells; pz<=-4 depth absMean=${absMean.toFixed(2)}, p95=${p95.toFixed(2)} cells)`,
  )
}

// ── Test 9: PR #336 Review Flag Regressions (F1, F2, F3, F4, F5, F7, F8, F9) ──

async function testReviewFlagRegressions() {
  // F1: Pre-spawn snapshot from previous rally must be rejected as 'stale' without overwriting new serve.
  {
    const cw = await instantiateSports()
    const cl = new DeterministicRollbackClient(cw, { origin: [0, 0, 0] })
    cl.spawnBall([0, 20, -100], [0, 40, 250], [0, 0, 0], 0)
    for (let i = 0; i < 500; i++) cl.predictTick()
    const oldSnap = encodeBallSnapshot({ tick: 495, pos: [3, 1, 90], vel: [0, -5, -30], spin: [0, 0, 0] })

    cl.spawnBall([0, 26.5, -117], [0, -20, 480], [0, 0, 0], 500)
    for (let i = 0; i < 5; i++) cl.predictTick()
    const before = cl.readBall()
    const r = cl.reconcile(oldSnap)
    assert.equal(r.status, 'stale', `F1: pre-spawn snapshot must be 'stale', got ${r.status}`)
    assert.equal(r.replayedTicks, 0)
    assert.equal(r.posCorrection, 0)
    assert.deepEqual(cl.readBall().pos, before.pos, 'F1: pre-spawn snapshot must leave new ball untouched')
  }

  // F2: Pre-spawn snapshot on young wasm must never corrupt native ring into the future, and
  // direct snapBall / replayBallStep reject ticks ahead of wasm.tick.
  {
    const cw = await instantiateSports()
    const cl = new DeterministicRollbackClient(cw, { origin: [0, 0, 0] })
    cl.spawnBall([0, 20, -100], [0, 40, 250], [0, 0, 0], 1000)
    for (let i = 0; i < 5; i++) cl.predictTick()
    assert.equal(cw.snapBall(cl.ballId, cw.tick + 1, [0, 20, -100], [0, 40, 250], [0, 0, 0]), false)
    assert.equal(cw.replayBallStep(cl.ballId, cw.tick + 1, false), false)

    const r1 = cl.reconcile(encodeBallSnapshot({ tick: 990, pos: [0, 20, -102.1], vel: [0, 41, 250], spin: [0, 0, 0] }))
    assert.equal(r1.status, 'stale')
    cl.predictTick()
    const now = cl.readBall()
    const r2 = cl.reconcile(
      encodeBallSnapshot({
        tick: cl.tick,
        pos: [now.pos[0] + 0.05, now.pos[1], now.pos[2]],
        vel: now.vel,
        spin: now.spin,
      }),
    )
    assert.equal(r2.status, 'corrected', `F2: current-tick correction must return 'corrected', got ${r2.status}`)
    assert.equal(r2.replayedTicks, 0)
    assert.ok(Math.abs(r2.posCorrection - 0.05) < 1e-3, `F2: expected posCorrection ~0.05, got ${r2.posCorrection}`)
  }

  // F3: Hard snap during a hitch followed by advanceTime must not double-count the hitch or push client ahead.
  {
    const sv = await instantiateSports()
    const cw = await instantiateSports()
    const cl = new DeterministicRollbackClient(cw, { origin: [0, 0, 0] })
    sv.reset()
    sv.setCourt('hard', 0, 0, true, 0)
    const p = [0, 20, -100]
    const v = [0, 40, 150]
    const sid = sv.spawn(p, v, [0, 0, 0])
    cl.spawnBall(p, v, [0, 0, 0], 0)
    const LAT = 6
    const q = []
    let seed = 7
    const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648)
    let postHitchNative = 0
    let postHitchExt = 0
    for (let t = 1; t <= 600; t++) {
      sv.step(1)
      q.push({ at: t + LAT + (rnd() < 0.5 ? 1 : 0), b: sv.writeSnapshot(sid) })
      const hitchStart = [100, 200, 300].find((s) => t >= s && t <= s + 36)
      if (hitchStart !== undefined) {
        if (t === hitchStart + 36) cl.advanceTime(37 / 120)
      } else {
        cl.advanceTime(1 / 120)
      }
      q.sort((a, b) => a.at - b.at)
      while (q.length && q[0].at <= t) {
        const r = cl.reconcile(q.shift().b)
        if (t > 400) {
          assert.equal(r.status, 'matched', `F3: post-hitch snapshot at t=${t} must match, got ${r.status}`)
          if (r.usedWasmRollback) postHitchNative++
          else postHitchExt++
        }
      }
      if (t % 100 === 50) {
        assert.ok(
          Math.abs(cl.tick - sv.tick) <= 1,
          `F3: client lead at t=${t} must stay near 0 (client=${cl.tick}, server=${sv.tick})`,
        )
      }
    }
    assert.ok(postHitchNative > 150 && postHitchExt === 0, `F3: post-hitch reconciles must stay in native WASM ring (native=${postHitchNative}, ext=${postHitchExt})`)
  }

  // F4: After an authoritative velocity correction, lossless 40-byte wire snapshots produce 0 repeat replays.
  {
    let repeatCorrections = 0
    for (let trial = 0; trial < 20; trial++) {
      const sv = await instantiateSports()
      const cw = await instantiateSports()
      sv.reset()
      const cl = new DeterministicRollbackClient(cw, { origin: [516466.6, 859.6, 664141.4] })
      const pos = [516466.6 + trial, 859.6 + 20, 664141.4 - 110]
      const vel = [3 + trial * 0.7, 60, 250 + trial * 3]
      const spin = [200, 0, trial * 5]
      cl.spawnBall(pos, vel, spin, 0)
      const lo = cl.frame.localOrigin
      sv.setOrigin(cl.frame.cellOrigin)
      sv.setCourt('hard', lo[1], lo[2], true, lo[0])
      const sid = sv.spawn(cl.frame.toLocalPos(pos), vel, spin)
      const queue = []
      let sawFirst = false
      for (let t = 1; t <= 150; t++) {
        if (t === 10) {
          const b = sv.readBall(sid)
          sv.snapBall(sid, sv.tick, b.pos, [b.vel[0] + 2, b.vel[1], b.vel[2]], b.spin)
        }
        sv.step(1, false)
        cl.predictTick()
        queue.push({ at: t + 4, bytes: sv.writeSnapshot(sid) })
        while (queue.length && queue[0].at <= t) {
          const r = cl.reconcile(queue.shift().bytes)
          if (r.status === 'replayed' || r.status === 'corrected') {
            if (!sawFirst) sawFirst = true
            else repeatCorrections++
          }
        }
      }
      assert.equal(sawFirst, true, `F4: trial ${trial} must observe initial perturbation correction`)
    }
    assert.equal(repeatCorrections, 0, `F4: expected 0 repeat corrections after lossless wire sync, got ${repeatCorrections}`)
  }

  // F5: Resting/rolling micro-contacts do not flood the impact buffer, and genuine overflow is reported.
  {
    const w = await instantiateSports()
    w.reset()
    w.setCourt('hard', 0, 0, true)
    w.spawn([0, BALL_RADIUS_CELLS + 1e-4, -50], [0, 0, 30], [0, 0, 0])
    w.step(1)
    assert.equal(w.readImpacts().length, 0, 'F5: rolling ball must emit 0 resting court impacts')

    w.reset()
    w.setCourt('hard', 0, 0, true)
    w.spawn([0, BALL_RADIUS_CELLS + 1e-4, -100], [0, 0, 20], [0, 0, 0])
    const flying = w.spawn([0, 10, -50], [0, 0, 100], [0, 0, 0])
    w.step(120)
    assert.equal(w.impactsDropped(), 0, 'F5: no real impacts should be dropped')
    const flyingTicks = w.readImpacts().filter((i) => i.ballId === flying).map((i) => i.tick)

    w.reset()
    w.setCourt('hard', 0, 0, true)
    w.spawn([0, BALL_RADIUS_CELLS + 1e-4, -100], [0, 0, 20], [0, 0, 0])
    const flyingRef = w.spawn([0, 10, -50], [0, 0, 100], [0, 0, 0])
    const refTicks = []
    for (let k = 0; k < 120; k++) {
      w.step(1)
      for (const imp of w.readImpacts()) if (imp.ballId === flyingRef) refTicks.push(imp.tick)
    }
    assert.ok(refTicks.length >= 3, `F5: expected >=3 flying impacts, got ${refTicks}`)
    assert.deepEqual(flyingTicks, refTicks, `F5: step(120) flying impacts (${flyingTicks}) must match step(1)x120 (${refTicks})`)

    w.reset()
    w.setCourt('hard', 0, 0, true)
    for (let k = 0; k < 150; k++) w.spawn([k, BALL_RADIUS_CELLS + 0.5, -50], [0, -15, 0], [0, 0, 0])
    w.step(120)
    assert.equal(w.readImpacts().length, 256)
    assert.ok(w.impactsDropped() > 0, `F5: genuine overflow must report impactsDropped() > 0, got ${w.impactsDropped()}`)
  }

  // F7: configureCourt moving cellOrigin shifts the live ball, native ring, stateHistory, and inputHistory.
  {
    const cw = await instantiateSports()
    const cl = new DeterministicRollbackClient(cw, { origin: [100, 0, 200] })
    cl.spawnBall([102, 14, 175], [5, 20, 140], [0, 0, 0], 0)
    for (let t = 1; t <= 4; t++) cl.predictTick()
    const worldBefore = cl.readBall()
    assert.ok(worldBefore)

    // Move court origin by whole cells (+15, +2, -30) -> cellOrigin changes.
    cl.configureCourt('hard', 2, 170, true, [115, 2, 170])
    const worldAfter = cl.readBall()
    assert.ok(worldAfter)
    assert.ok(
      dist3(worldAfter.pos, worldBefore.pos) < 1e-4,
      `F7: configureCourt must preserve world ball position (before=${worldBefore.pos}, after=${worldAfter.pos})`,
    )

    // Snapshot for pre-shift tick 2 in the NEW court-local frame must match the shifted ring without replaying!
    const shiftedTick2 = cw.readBallAtTick(cl.ballId, 2)
    assert.ok(shiftedTick2)
    const snap2NewFrame = encodeBallSnapshot({ tick: 2, pos: shiftedTick2.pos, vel: shiftedTick2.vel, spin: shiftedTick2.spin })
    const res = cl.reconcile(snap2NewFrame)
    assert.equal(res.status, 'matched', `F7: shifted ring snapshot at tick 2 must match, got ${res.status}`)
  }

  // F8: After a native replay, prevLocalState reflects the replayed tick (no stale interpolation lurch)
  // AND intermediate stateHistory entries are refreshed (not deleted) for later extended-RTT compares.
  {
    const sv = await instantiateSports()
    const cw = await instantiateSports()
    sv.setCourt('hard', 0, 0, true)
    const p0 = [0, 14, -40]
    const v0 = [0, 20, 180]
    const sid = sv.spawn(p0, v0, [0, 0, 0])
    const cl = new DeterministicRollbackClient(cw, { origin: [0, 0, 0] })
    cl.spawnBall(p0, v0, [0, 0, 0], 0)

    const svSnaps = new Map()
    for (let t = 1; t <= 6; t++) {
      if (t === 2) {
        const b = sv.readBall(sid)
        sv.snapBall(sid, sv.tick, [b.pos[0] + 6, b.pos[1], b.pos[2]], b.vel, b.spin)
      }
      sv.step(1, false)
      cl.predictTick()
      svSnaps.set(t, sv.writeSnapshot(sid))
    }
    const svTick5 = decodeBallSnapshot(svSnaps.get(5))
    const svTick6 = decodeBallSnapshot(svSnaps.get(6))

    // Trigger native rollback from tick 2 -> replays ticks 3..6.
    const rep = cl.reconcile(svSnaps.get(2))
    assert.equal(rep.status, 'replayed')
    assert.equal(rep.usedWasmRollback, true)
    assert.equal(rep.replayedTicks, 4)

    // F8.1: Interpolation at alpha=0.5 must be midpoint of replayed tick 5 and tick 6 (x ≈ +6), NOT stale x ≈ 0..3.
    const mid = cl.readInterpolatedBall(0.5)
    const expectedMidX = 0.5 * (svTick5.pos[0] + svTick6.pos[0])
    assert.ok(
      Math.abs(mid.pos[0] - expectedMidX) < 1e-3,
      `F8: interpolated midpoint x (${mid.pos[0].toFixed(3)}) must match replayed ticks 5..6 (${expectedMidX.toFixed(3)})`,
    )

    // F8.2: Step forward so tick 4 falls into extended-RTT window (span >= 16), then reconcile matching tick-4 snapshot.
    for (let t = 7; t <= 22; t++) {
      sv.step(1, false)
      cl.predictTick()
    }
    const extMatch = cl.reconcile(svSnaps.get(4))
    assert.equal(extMatch.status, 'matched', `F8: replayed intermediate tick 4 must match in extended path, got ${extMatch.status}`)
    assert.equal(extMatch.replayedTicks, 0)
    assert.equal(extMatch.usedWasmRollback, false)
  }

  // F9: TennisCourtController.spawnBall clears core's pending_rackets so a 0-tick queued swing cannot hit a new ball.
  {
    const w = await instantiateSports()
    const court = new TennisCourtController(w, { surface: 'hard' })
    court.spawnBall([0, 10, -79.2], [0, 0, -200], [0, 0, 0], 'far', 'rally')
    // Queue a swing on a zero-tick frame (no step yet), then spawn a fresh ball at the same spot.
    court.swingRacket(
      'near',
      racketPoseFromNormal([0, 10, -80.0], [0, 0, 1]),
      racketPoseFromNormal([0, 10, -79.2], [0, 0, 1]),
    )
    court.spawnBall([0, 10, -79.2], [0, 0, -200], [0, 0, 0], 'far', 'rally')
    const evs = court.step(1)
    assert.equal(
      evs.some((e) => e.type === 'racket'),
      false,
      `F9: stale swing queued before spawnBall must not hit new ball: ${JSON.stringify(evs)}`,
    )
    const after = court.readBall()
    assert.ok(after && after.vel[2] < -150, `F9: new ball must continue along -Z, got vz=${after?.vel[2]}`)
  }

  console.log('[pass] Test 9: PR #336 review regressions (F1, F2, F3, F4, F5, F7, F8, F9) verified')
}

// ── Test 10: Net Contact Episodes & Distinct Tape Bounces (F4) ──

async function testNetContactEpisodes() {
  const origin = [516466.6, 859.8, 664141.45]
  const tapeTopY = ITF_COURT.netCenterHeight + ITF_COURT.netTapeRadius + BALL_RADIUS_CELLS

  // Single-contact mesh hits and resting/rolling on the tape must not spam events.
  const quietCases = [
    { name: 'rest on tape dead centre', pos: [0, tapeTopY + 0.002, 0], vel: [0, 0, 0], ticks: 1200, min: 0, max: 1 },
    { name: 'roll gently over tape centre', pos: [0, tapeTopY + 0.002, -0.05], vel: [0, 0, 0.3], ticks: 600, min: 0, max: 1 },
    { name: 'hit mesh low slow', pos: [0, 3, -3], vel: [0, 0, 20], ticks: 120, min: 1, max: 1 },
    { name: 'hit mesh high fast', pos: [0, 7, -10], vel: [0, 5, 200], ticks: 120, min: 1, max: 1 },
  ]

  for (const c of quietCases) {
    const wasm = await instantiateSports()
    let netSounds = 0
    const sound = {
      tennisPop() { return true },
      tennisBounce() { return true },
      tennisNet() { netSounds++; return true },
    }
    const events = []
    const court = new TennisCourtController(wasm, { origin, sound, onEvent: (e) => events.push(e) })
    court.resetMatch('near')
    court.spawnBall(
      [origin[0] + c.pos[0], origin[1] + c.pos[1], origin[2] + c.pos[2]],
      c.vel,
      [0, 0, 0],
      'near',
      'rally',
    )
    for (let t = 0; t < c.ticks; t++) {
      court.step(1)
      if (events.some((e) => e.type === 'point')) break
    }
    const netEvents = events.filter((e) => e.type === 'net')
    assert.ok(
      netEvents.length >= c.min && netEvents.length <= c.max,
      `${c.name}: expected ${c.min}..${c.max} net events, got ${netEvents.length}`,
    )
    assert.equal(netSounds, netEvents.length, `${c.name}: sound count must match net event count`)
    assert.equal(wasm.impactsDropped(), 0, `${c.name}: expected 0 dropped impacts`)
  }

  // F4: Distinct airborne bounces on the net tape each report their own net event (no 2.5-cell deadzone),
  // while same-tick chatter and settled resting emit no extra events.
  {
    const wasm = await instantiateSports()
    let netSounds = 0
    const sound = {
      tennisPop() { return true },
      tennisBounce() { return true },
      tennisNet() { netSounds++; return true },
    }
    const events = []
    const court = new TennisCourtController(wasm, { origin, sound, onEvent: (e) => events.push(e) })
    court.resetMatch('near')
    court.spawnBall([origin[0], origin[1] + 11.5, origin[2]], [0, 0, 0], [0, 0, 0], 'near', 'rally')
    for (let t = 0; t < 120; t++) court.step(1)
    const bounceEvents = events.filter((e) => e.type === 'net')
    assert.equal(bounceEvents.length, 3, `F4: drop onto tape from 11.5 must emit 3 distinct bounce events, got ${bounceEvents.length}`)
    assert.equal(netSounds, 3)
    // Once settled on the tape, 10 more seconds emit 0 additional net events.
    for (let t = 0; t < 1200; t++) court.step(1)
    assert.equal(events.filter((e) => e.type === 'net').length, 3, 'F4: resting ball after bounces must emit 0 extra net events')
    assert.equal(wasm.impactsDropped(), 0)
  }

  // A second distinct net contact after separating (via a hit) fires a second net event.
  {
    const wasm = await instantiateSports()
    let netSounds = 0
    const sound = {
      tennisPop() { return true },
      tennisBounce() { return true },
      tennisNet() { netSounds++; return true },
    }
    const events = []
    const court = new TennisCourtController(wasm, { origin, sound, onEvent: (e) => events.push(e) })
    court.resetMatch('near')
    court.spawnBall([origin[0], origin[1] + 5, origin[2] - 4], [0, 0, 120], [0, 0, 0], 'near', 'rally')
    for (let t = 0; t < 30; t++) court.step(1)
    assert.equal(events.filter((e) => e.type === 'net').length, 1, 'first net hit must fire 1 net event')
    // Player strikes the rebounding ball straight into the net again.
    court.hitBall('near', [0, 0, 150], [0, 0, 0], 0.05)
    for (let t = 0; t < 30; t++) court.step(1)
    assert.equal(events.filter((e) => e.type === 'net').length, 2, 'second separate net contact must fire a 2nd net event')
    assert.equal(netSounds, 2, 'second separate net contact must fire a 2nd tennisNet sound')
  }

  console.log('[pass] Test 10: Net contact episodes & F4 tape bounces verified (3 bounces on drop, 0 resting spam, 1 mesh, 2 separate)')
}

// ── Test 11: Assisted Hit Determinism Through Rollback Path ──────────────────

async function testAssistedHitRollbackDeterminism() {
  const sfOrigin = [516466.6, 859.8, 664141.45]

  async function runAssistedRollback(rttTicks, expectNativeWasm) {
    const srvWasm = await instantiateSports()
    const cliWasm = await instantiateSports()
    const client = new DeterministicRollbackClient(cliWasm, { origin: sfOrigin, surface: 'hard' })

    const initWorldPos = [sfOrigin[0], sfOrigin[1] + 10, sfOrigin[2] - 80]
    const initVel = [0, -10, -220]
    const initSpin = [-150, 0, 0]

    const lo = client.frame.localOrigin
    srvWasm.setOrigin(client.frame.cellOrigin)
    srvWasm.setCourt('hard', lo[1], lo[2], true, lo[0])
    const srvBallId = srvWasm.spawn(client.frame.toLocalPos(initWorldPos), initVel, initSpin)
    client.spawnBall(initWorldPos, initVel, initSpin, 0)

    const assistedHit = { vel: [16.5, 58.2, 279.5], spin: [219.6, 0, -12.9], sweetSpotOffset: 0.05 }
    const hitTick = 5
    const totalTicks = 2 + rttTicks
    let srvSnap2 = null

    for (let t = 1; t <= totalTicks; t++) {
      if (t === 2) {
        // Server-side perturbation at tick 2 (unknown to client until RTT elapses).
        const b = srvWasm.readBall(srvBallId)
        srvWasm.snapBall(srvBallId, srvWasm.tick, [b.pos[0] + 1.25, b.pos[1] + 0.4, b.pos[2]], b.vel, b.spin)
      }
      const pred = client.predictTick(null, t === hitTick ? assistedHit : null)
      if (t === hitTick) {
        assert.ok(pred.outgoingHit && pred.outgoingHit.tick === hitTick)
        assert.ok(
          srvWasm.ballHit(
            srvBallId,
            pred.outgoingHit.hit.vel,
            pred.outgoingHit.hit.spin,
            pred.outgoingHit.hit.sweetSpotOffset,
          ),
        )
      }
      srvWasm.step(1, false)
      if (t === 2) srvSnap2 = srvWasm.writeSnapshot(srvBallId)
    }

    const srvNow = srvWasm.readBall(srvBallId)
    const srvNowWorld = client.frame.toWorldPos(srvNow.pos)
    const before = client.readBall()
    assert.ok(dist3(before.pos, srvNowWorld) > 1.0, 'expected pre-rollback divergence')

    const res = client.reconcile(srvSnap2)
    assert.equal(res.status, 'replayed')
    assert.equal(res.replayedTicks, rttTicks)
    assert.equal(res.usedWasmRollback, expectNativeWasm)
    assert.deepEqual(res.state.pos, srvNowWorld, `RTT=${rttTicks}: assisted hit pos must reproduce bit-for-bit`)
    assert.deepEqual(res.state.vel, srvNow.vel, `RTT=${rttTicks}: assisted hit vel must reproduce bit-for-bit`)
    assert.deepEqual(res.state.spin, srvNow.spin, `RTT=${rttTicks}: assisted hit spin must reproduce bit-for-bit`)
  }

  await runAssistedRollback(10, true)  // 83 ms RTT: native WASM rollback ring
  await runAssistedRollback(18, false) // 150 ms RTT: extended single-ball replay

  // Zero-tick advanceTime retains pendingHit until the next tick steps.
  {
    const wasm = await instantiateSports()
    const client = new DeterministicRollbackClient(wasm, { origin: sfOrigin, surface: 'hard' })
    client.spawnBall([sfOrigin[0], sfOrigin[1] + 10, sfOrigin[2] - 60], [0, 0, -200], [0, 0, 0], 0)
    const hit = { vel: [0, 60, 280], spin: [220, 0, 0], sweetSpotOffset: 0.05 }
    const f1 = client.advanceTime(0.003, null, hit)
    assert.equal(f1.ticksStepped, 0)
    assert.equal(f1.outgoingHits.length, 0)
    const f2 = client.advanceTime(0.006)
    assert.equal(f2.ticksStepped, 1)
    assert.equal(f2.outgoingHits.length, 1)
    assert.ok(f2.state && f2.state.vel[2] > 270, `deferred assisted hit must apply on next tick, got vz=${f2.state?.vel[2]}`)
  }

  console.log('[pass] Test 11: Assisted hit determinism verified bit-for-bit across native (10t) & extended (18t) rollback + zero-tick advanceTime')
}

// ── Test 12: Round 3 Review Fixes (F1 60Hz/serve, M1 <2ms swing latency, F3 single hit/tick, F2 net geometry) ──

async function testRound3ReviewFixes() {
  const mod = await WebAssembly.compile(wasmBytes)

  // F1: Racket meets ball at 60 Hz (2 ticks/frame) and on serve, then follows through along shotDir.
  {
    const sports = SportsWasm.fromInstance(await WebAssembly.instantiate(mod, {}))
    const ev = []
    const tools = await createCombatTools(null, 'rgba16float', { sports, groundAt: () => 0, onTennisEvent: (e) => ev.push(e) })
    tools.select('tennis')
    const serveEye = [0, 16, -ITF_COURT.halfLength]
    tools.tennisClick(serveEye, [0, 0, 1])
    const served = sports.readBall(tools.state().tennis.ballId)
    const rServe = racketRimCentre(tools, serveEye, [0, 0, 1])
    assert.ok(rServe && dist3(rServe, served.pos) <= BALL_RADIUS_CELLS + 0.2, `F1 serve: racket must meet ball at spawn (gap=${rServe ? dist3(rServe, served.pos).toFixed(3) : 'none'})`)

    // 60 Hz rally return: dt = 1/60 steps 2 ticks on the hit frame.
    const id = tools.state().tennis.ballId
    sports.snapBall(id, sports.tick, [0, 7, -80], [0, -10, -220], [-150, 0, 0])
    ev.length = 0
    const eye = [0, 16, -86]
    tools.tennisClick(eye, [0, 0, 1])
    tools.update(1 / 60, eye, [0, 0, 1])
    const hit = ev.find((e) => e.type === 'racket')
    assert.ok(hit, 'F1 60Hz: hit event must fire on frame 1')
    const rHit = racketRimCentre(tools, eye, [0, 0, 1])
    assert.ok(rHit && dist3(rHit, hit.pos) <= BALL_RADIUS_CELLS + 0.2, `F1 60Hz: racket gap at hit tick ${rHit ? dist3(rHit, hit.pos).toFixed(3) : 'none'} > 0.535`)
    const vLen = Math.hypot(hit.vel[0], hit.vel[1], hit.vel[2])
    const dir = [hit.vel[0] / vLen, hit.vel[1] / vLen, hit.vel[2] / vLen]
    let prevProj = 0
    for (let f = 1; f <= 4; f++) {
      tools.update(1 / 60, eye, [0, 0, 1])
      const rF = racketRimCentre(tools, eye, [0, 0, 1])
      assert.ok(rF)
      const proj = (rF[0] - hit.pos[0]) * dir[0] + (rF[1] - hit.pos[1]) * dir[1] + (rF[2] - hit.pos[2]) * dir[2]
      assert.ok(proj > prevProj, `F1 60Hz follow-through frame ${f}: expected forward progress (${proj.toFixed(3)} <= ${prevProj.toFixed(3)})`)
      prevProj = proj
    }
    tools.destroy()
  }

  // M1: Swing solver stays well under 2.0 ms worst-case across the entire near-net grid (including Fallback 3).
  let worstMedianMs = 0
  let worstCaseLabel = ''
  {
    const sports = SportsWasm.fromInstance(await WebAssembly.instantiate(mod, {}))
    const tools = await createCombatTools(null, 'rgba16float', { sports, groundAt: () => 0 })
    tools.select('tennis')
    tools.tennisClick([0, 16, -ITF_COURT.halfLength], [0, 0, 1])
    const id = tools.state().tennis.ballId
    // JIT warmup
    for (let i = 0; i < 15; i++) {
      sports.snapBall(id, sports.tick, [35, 5, -0.8], [0, -10, -220], [0, 0, 0])
      tools.tennisClick([35, 16, -6.8], [0, 0, 1])
    }
    for (const pz of [-5, -3, -2, -1.5, -1.2, -1.0, -0.8, -0.7, -0.5]) {
      for (const px of [-35, 0, 35]) {
        for (const h of [0.5, 2, 5, 8]) {
          const samples = []
          for (let k = 0; k < 5; k++) {
            sports.snapBall(id, sports.tick, [px, h, pz], [0, -10, -220], [0, 0, 0])
            const t0 = performance.now()
            tools.tennisClick([px, 16, pz - 6], [0, 0, 1])
            samples.push(performance.now() - t0)
          }
          samples.sort((a, b) => a - b)
          const med = samples[2]
          if (med > worstMedianMs) {
            worstMedianMs = med
            worstCaseLabel = `z=${pz},x=${px},h=${h}`
          }
        }
      }
    }
    tools.destroy()
    assert.ok(
      worstMedianMs < 2.0,
      `M1: worst near-net swing median ${worstMedianMs.toFixed(2)} ms (${worstCaseLabel}) exceeded 2.0 ms bound`,
    )
  }

  // F3: At most one hit applies to a ball per tick (direct + swept racket, two direct hits, double click in one tick).
  {
    const s = SportsWasm.fromInstance(await WebAssembly.instantiate(mod, {}))
    s.setCourt('hard', 0, 0, true)
    const id = s.spawn([0, 30, -80], [0, 0, -100], [0, 0, 0])
    assert.equal(s.ballHit(id, [0, 40, 280], [0, 0, 0], 0.05), true)
    const n = [0, 0, -1]
    const c0 = [0, 30, -80 + BALL_RADIUS_CELLS + 0.08 + 0.3]
    assert.equal(s.racketSwing(racketPoseFromNormal(c0, n), racketPoseFromNormal([c0[0], c0[1], c0[2] - 0.8], n)), true)
    s.step(1)
    const imps = s.readImpacts().filter((i) => i.ballId === id)
    assert.equal(imps.length, 1, `F3 direct+swept: expected 1 impact, got ${imps.length}`)
    assert.equal(imps[0].racketIdx, -2)
    assert.ok(s.readBall(id).vel[2] > 270, `F3 direct+swept: swept racket must not apply after direct hit (vz=${s.readBall(id).vel[2]})`)

    const id2 = s.spawn([0, 30, -60], [0, 0, -100], [0, 0, 0])
    assert.equal(s.ballHit(id2, [0, 40, 280], [0, 0, 0], 0.05), true)
    assert.equal(s.ballHit(id2, [50, 40, 280], [0, 0, 0], 0.25), true)
    s.step(1)
    const imps2 = s.readImpacts().filter((i) => i.ballId === id2)
    assert.equal(imps2.length, 1, `F3 two direct hits: expected 1 impact, got ${imps2.length}`)
    assert.equal(imps2[0].racketIdx, -2)
    assert.ok(Math.abs(s.readBall(id2).vel[0]) < 1, `F3 two direct hits: first hit must win deterministically (vx=${s.readBall(id2).vel[0]})`)

    // Double tennisClick in the same tick on createCombatTools yields 1 hit event and +1 tennisHits.
    const sports = SportsWasm.fromInstance(await WebAssembly.instantiate(mod, {}))
    const ev = []
    const tools = await createCombatTools(null, 'rgba16float', { sports, groundAt: () => 0, onTennisEvent: (e) => ev.push(e) })
    tools.select('tennis')
    tools.tennisClick([0, 16, -ITF_COURT.halfLength], [0, 0, 1])
    const bid = tools.state().tennis.ballId
    sports.snapBall(bid, sports.tick, [0, 8, -70], [0, -10, -220], [0, 0, 0])
    const hitsBefore = tools.state().tennis.hits
    ev.length = 0
    tools.tennisClick([0, 16, -76], [0, 0, 1])
    tools.tennisClick([0, 16, -76], [0, 0, 1])
    tools.update(1 / 120, [0, 16, -76], [0, 0, 1])
    assert.equal(ev.filter((e) => e.type === 'racket').length, 1, 'F3 double click same tick must emit 1 racket event')
    assert.equal(tools.state().tennis.hits - hitsBefore, 1, 'F3 double click same tick must increment tennis.hits by 1')
    tools.destroy()
  }

  // F2: Near-net fallback never fires a high-speed horizontal smash into the net mesh.
  {
    const sports = SportsWasm.fromInstance(await WebAssembly.instantiate(mod, {}))
    const ev = []
    const tools = await createCombatTools(null, 'rgba16float', { sports, groundAt: () => 0, onTennisEvent: (e) => ev.push(e) })
    tools.select('tennis')
    tools.tennisClick([0, 16, -ITF_COURT.halfLength], [0, 0, 1])
    const bid = tools.state().tennis.ballId
    sports.snapBall(bid, sports.tick, [-50, 3, -0.4], [0, -10, -320], [-200, 0, 0])
    ev.length = 0
    tools.tennisClick([-50, 16, -6.4], [0, 0, 1])
    tools.update(1 / 120, [-50, 16, -6.4], [0, 0, 1])
    const hit = ev.find((e) => e.type === 'racket')
    assert.ok(hit)
    const vh = Math.hypot(hit.vel[0], hit.vel[2])
    assert.ok(vh <= 30, `F2: under-tape fallback must not smash horizontally into mesh (vh=${vh.toFixed(1)})`)
    tools.destroy()
  }

  console.log(
    `[pass] Test 12: Round 3 fixes verified (F1 60Hz+serve, M1 worst near-net=${worstMedianMs.toFixed(2)}ms < 2.0ms [${worstCaseLabel}], F3 single hit/tick, F2 net geometry)`,
  )
}

// ── Run All Checks ──────────────────────────────────────────────────────────

await testWireSnapshotParity()
await testServeRallyAndScoring()
await testRollbackConvergence()
await testAudioFoleyHook()
await testSfCityScaleCourtFrameAndOrigin()
await testExactImpactsLineCallsAndNoFalseEvents()
await testServeDivisionGuardsAndInterpolation()
await testRollbackEdgeCases()
await testAssistedReturnGrid()
await testReviewFlagRegressions()
await testNetContactEpisodes()
await testAssistedHitRollbackDeterminism()
await testRound3ReviewFixes()
console.log('ALL SPORTS ROLLBACK & TENNIS CHECKS PASSED')
