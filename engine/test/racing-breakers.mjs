// Pursuit breakers and destructible shortcuts (page/racing/pursuit-breakers.ts, sf/races/breakers.json).
// Proves, in Node with no GPU:
//   1. Each of the four blueprints is a non-empty grid in support.rs Region's layout with real kinds, under 50K voxels,
//      whose pillars are distinct (disjoint, each standing on the ground, each touching the held mass) and are its only
//      load paths: a flood from the ground over solid voxels reaches all of the mass with every pillar standing and none
//      of it with the mass's pillars removed.
//   2. States: a hit below a pillar's breaking speed does nothing; one that clips enough pillars brings the mass down
//      (intact, collapsing, collapsed), smashes once (the racing mix's pursuitBreakerSmash flag held for the mixer's own
//      hold, a nitro refill to the hitter), lands rubble on the road as a router crater, and clears it later. A Roar
//      clips whatever it reaches. A barricade holds its alley shut on the router until smashed, stays open on later
//      laps, and closes again only for a new race.
//   3. Hazard math: the circle/box overlap at any angle; a falling mass's zone moves out along the fall and turns
//      lethal only below a car's roof; pursuers under it are taken down once each, never the car that smashed it; a
//      gantry clipped at speed lands behind the car that clipped it, on the pursuer following.
//   4. The manifest: 8 placements on the six corridors pass the check (coordinates by anchor, orientation, clearance,
//      spacing), and the check refuses swapped axes, cells for metres, a breaker on the carriageway and crowding.
//      Where the street graph's squares are here (the pinned release under ~/.village, VW_SF_GRAPHS, or the six pilot
//      squares in the repository), each placement sits on its named road, at its bearing, and stands clear of every
//      carriageway; placements whose squares are missing are named.
//   5. step, hazardAt and takedowns (what a frame calls) allocate nothing once warm: a child with a 1 MB nursery sees no
//      scavenge over 4.5M calls. A smash's cost is printed, not held to zero: it runs once a breaker.
//
//   node engine/test/racing-breakers.mjs
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { PerformanceObserver } from 'node:perf_hooks'
import { BREAKER_SMASH, paceDump, paceProbe } from '../page/pace-probe.ts'
import {
  BREAKER_KINDS, Breaker, BreakerField, CAR_ROOF, CELLS_PER_M, CORRIDORS, HAZARD_LETHAL, HAZARD_NONE, HAZARD_WARN, PART_EMPTY,
  PART_HEAD, Q_LOW, Q_X, Q_Z, SMASH_FLAG, SMASH_HOLD_MS, STEP, blueprintFor, containerGate, donutSign, neonGantry, overlaps,
  timberBarricade, validateBreakers, stampBoxes,
} from '../page/racing/pursuit-breakers.ts'
import { MATRIX, mixer } from '../page/sound/mixer.ts'
import { latLonToWorldM } from '../sf/places.mjs'

const ROOT = new URL('../../', import.meta.url).pathname
const manifest = JSON.parse(readFileSync(join(ROOT, 'engine/sf/races/breakers.json'), 'utf8'))
const byKind = (k) => manifest.placements.find((p) => p.kind === k)

/** A router that records what it is told (the junction router's crater and block calls, nothing else). */
function recorder(near = [7, 9]) {
  const calls = { craters: [], removed: [], blocks: [], collected: 0 }
  let slot = 0
  return {
    calls,
    addCrater(x, z, block, reach, seconds, layer = 0) { calls.craters.push({ x, z, block, reach, seconds, layer, slot }); return slot++ },
    removeCrater(s) { calls.removed.push(s) },
    block(e, closed) { calls.blocks.push([e, closed]) },
    collectNear(x, z, r, layer, out) { calls.collected++; for (let i = 0; i < near.length; i++) out[i] = near[i]; return near.length },
  }
}

// ── 5 (child). Allocation probe ──
if (process.argv.includes('--alloc-probe')) {
  // A router that keeps counts, not lists (the recorder's lists would be the only allocation).
  let blocked = 0, craters = 0
  const router = { addCrater() { return craters++ }, removeCrater() { craters-- }, block(e, closed) { blocked += closed ? 1 : -1 }, collectNear(x, z, r, layer, out) { out[0] = 7; out[1] = 9; return 2 } }
  const field = new BreakerField(manifest.placements, { router, mixer: mixer(), nitro() {}, takedown() {} })
  field.seal()
  const donut = field.breakers.find((b) => b.placement.kind === 'donut')
  // Whole cells, as the junction router's own probe passes: a double read off an array and handed to a call V8 does not
  // inline is boxed by the caller, which would be the probe's allocation, not the field's.
  const xs = new Int32Array(16), zs = new Int32Array(16), ids = new Int32Array(16), out = new Int32Array(16)
  for (let i = 0; i < 16; i++) { ids[i] = 100 + i; xs[i] = Math.round(donut.ox + donut.fx * (20 + 8 * i)); zs[i] = Math.round(donut.oz + donut.fz * (20 + 8 * i)) }
  const stilt = (b) => { const p = b.blueprint.pillars[0], [ox, , oz] = b.blueprint.grid.origin, lx = ((p.weak[0] + p.weak[3]) / 2 - ox) * STEP, lz = ((p.weak[2] + p.weak[5]) / 2 - oz) * STEP; return [b.ox + lx * b.ax + lz * b.fx, b.oz + lx * b.az + lz * b.fz] }
  const [sx, sz] = stilt(donut).map(Math.round)
  // Frames: steps, takedown sweeps and hazard asks while a donut falls and lies (one smash, then its frames over again).
  let ops = 0
  field.hit(sx, sz, 12, 70, 1, 0, 0, 1)
  const frames = (rounds) => {
    for (let r = 0; r < rounds; r++) {
      for (let t = 0; t < 3000; t += 20) {
        field.step(t)
        field.takedowns(t, xs, zs, ids, 16, 12, out)
        field.hazardAt(xs[r & 15], zs[r & 15], 12, t)
        ops += 3
      }
    }
  }
  // Smashes: a hit that brings the donut down and a new race that stands it back up.
  let smashes = 0
  const smash = (rounds) => { for (let r = 0; r < rounds; r++) { field.resetRace(); field.hit(sx, sz, 12, 70, 1, 0, r, 1); smashes++ } }
  const measure = async (fn, rounds) => {
    fn(rounds / 5)
    const gcs = []
    const observer = new PerformanceObserver((list) => { for (const e of list.getEntries()) gcs.push(e.startTime) })
    observer.observe({ entryTypes: ['gc'] })
    await new Promise((r) => setTimeout(r, 20))
    const t0 = performance.now()
    fn(rounds)
    const t1 = performance.now()
    await new Promise((r) => setTimeout(r, 50))
    observer.disconnect()
    return { gcs: gcs.filter((t) => t >= t0 && t <= t1).length, ms: Math.round(t1 - t0) }
  }
  const f = await measure(frames, 10000)
  ops = 0; frames(1)
  const fOps = ops * 10000
  smashes = 0
  const s = await measure(smash, 5000)
  console.log(JSON.stringify({ ops: fOps, gcs: f.gcs, ms: f.ms, smashes: 5000, smashGcs: s.gcs, smashMs: s.ms }))
  process.exit(0)
}

let n = 0
const ok = (name, fn) => { fn(); n++; console.log(`ok ${n} ${name}`) }

// ── 1. Blueprints ──

/** Voxels reached from the ground over solid voxels (6-neighbours), leaving out the parts `gone` says. */
function reached(grid, gone) {
  const [w, h, d] = grid.size, seen = new Uint8Array(w * h * d), stack = new Int32Array(w * h * d)
  let top = 0
  const solid = (i) => grid.parts[i] !== PART_EMPTY && !gone(grid.parts[i])
  for (let z = 0; z < d; z++) for (let x = 0; x < w; x++) { const i = x + w * z; if (solid(i)) { seen[i] = 1; stack[top++] = i } }
  while (top) {
    const i = stack[--top], x = i % w, z = Math.floor(i / w) % d, y = Math.floor(i / (w * d))
    for (const [dx, dy, dz] of [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]]) {
      const X = x + dx, Y = y + dy, Z = z + dz
      if (X < 0 || Y < 0 || Z < 0 || X >= w || Y >= h || Z >= d) continue
      const j = X + w * (Z + d * Y)
      if (!seen[j] && solid(j)) { seen[j] = 1; stack[top++] = j }
    }
  }
  return seen
}
const headReached = (grid, seen) => { let k = 0; for (let i = 0; i < seen.length; i++) if (seen[i] && grid.parts[i] === PART_HEAD) k++; return k }

const blueprints = [donutSign(), neonGantry(7.2), neonGantry(17.6), containerGate(), timberBarricade(4.5)]
ok('all four kinds have a generator, and each placement gets its own', () => {
  assert.deepEqual([...new Set(blueprints.map((b) => b.kind))].sort(), [...BREAKER_KINDS].sort())
  for (const p of manifest.placements) assert.equal(blueprintFor(p).kind, p.kind)
})
for (const bp of blueprints) {
  const g = bp.grid, [w, h, d] = g.size, label = `${bp.kind} (${w}x${h}x${d})`
  ok(`${label}: a non-empty Region-layout grid of real kinds, under 50K voxels`, () => {
    assert.equal(g.step, STEP)
    assert.equal(g.cells.length, w * h * d)
    assert.ok(w * h * d < 50000, `${w * h * d} voxels`)
    let set = 0
    for (let i = 0; i < g.cells.length; i++) {
      assert.equal(g.cells[i] !== 0, g.parts[i] !== PART_EMPTY, `voxel ${i}: kind and label agree`)
      if (!g.cells[i]) continue
      set++
      const material = g.cells[i] & 15, flags = g.cells[i] & 0xf0
      assert.ok(material >= 1 && material <= 15 && flags === 0, `kind ${g.cells[i]} is a plain material`)
    }
    assert.ok(set > 50, `${set} voxels set`)
    assert.equal(bp.head.cells + bp.pillars.reduce((s, p) => s + p.cells, 0), set)
  })
  ok(`${label}: ${bp.pillars.length} distinct pillars on the ground, each touching the mass; the mass is off the ground`, () => {
    assert.ok(bp.pillars.length >= 2)
    for (let i = 0; i < bp.pillars.length; i++) {
      const p = bp.pillars[i], b = p.box
      assert.equal(b[1], 0, `${p.name} stands on the ground`)
      for (let y = 0; y < h; y++) for (let z = 0; z < d; z++) for (let x = 0; x < w; x++) {
        if (g.parts[x + w * (z + d * y)] !== i + 1) continue
        assert.ok(x >= b[0] && x < b[3] && y >= b[1] && y < b[4] && z >= b[2] && z < b[5], `${p.name}'s voxels are in its box`)
      }
      const wk = p.weak
      assert.ok(wk[0] >= b[0] && wk[3] <= b[3] && wk[2] >= b[2] && wk[5] <= b[5] && wk[1] === 0 && wk[4] > 0 && wk[4] <= b[4], `${p.name}'s weak band is its foot`)
      // Only this pillar standing: the flood still reaches the mass through it.
      assert.ok(headReached(g, reached(g, (part) => part !== PART_HEAD && part !== i + 1)) > 0, `${p.name} is a load path`)
      for (let j = i + 1; j < bp.pillars.length; j++) {
        const q = bp.pillars[j].box
        assert.ok(b[3] <= q[0] || q[3] <= b[0] || b[5] <= q[2] || q[5] <= b[2], `${p.name} and ${bp.pillars[j].name} are apart`)
      }
    }
    for (let i = 0; i < w * d; i++) assert.notEqual(g.parts[i], PART_HEAD, 'no held voxel on the ground')
  })
  ok(`${label}: the pillars are the only load paths (all of the mass held with them, none without)`, () => {
    assert.equal(headReached(g, reached(g, () => false)), bp.head.cells)
    const held = new Set(bp.head.heldBy.map((i) => i + 1))
    assert.equal(headReached(g, reached(g, (part) => held.has(part))), 0)
    assert.ok(bp.head.minHeld >= 1 && bp.head.minHeld <= bp.head.heldBy.length)
  })
}
ok('the donut is top-heavy and leans to the road; the gantry clears 4.6 m; the barricade is low', () => {
  const dn = donutSign()
  assert.ok(dn.head.com[1] > 60 && dn.head.com[2] > 0, `donut centre ${dn.head.com}`)
  assert.ok(dn.head.cells > 5 * dn.pillars[0].cells)
  for (const gt of [neonGantry(7.2), neonGantry(17.6)]) assert.ok(gt.head.box[1] * STEP >= 46, 'gantry underside')
  assert.ok(timberBarricade(4.5).max[1] <= CAR_ROOF, 'barricade under a car roof')
})

// ── 2. States and events ──

/** The middle of a pillar's weak band, in world cells. */
function weakAt(b, i) {
  const p = b.blueprint.pillars[i], [ox, , oz] = b.blueprint.grid.origin
  const lx = ((p.weak[0] + p.weak[3]) / 2 - ox) * STEP, lz = ((p.weak[2] + p.weak[5]) / 2 - oz) * STEP
  return [b.ox + lx * b.ax + lz * b.fx, b.oz + lx * b.az + lz * b.fz]
}

function play() {
  const router = recorder(), pulses = [], nitro = [], taken = []
  const field = new BreakerField(manifest.placements, {
    router, mixer: { pulse: (flag) => pulses.push(flag) }, nitro: (by, amount, b) => nitro.push([by, amount, b.placement.id]), takedown: (u, b) => taken.push([u, b.placement.id]),
  })
  return { field, router, pulses, nitro, taken }
}

ok('a donut: too slow a hit does nothing; clipping one stilt brings it down, once, with a smash, nitro and rubble', () => {
  const { field, router, pulses, nitro } = play()
  const b = field.breakers.find((x) => x.placement.id === 'embarcadero-broadway-donut')
  const [sx, sz] = weakAt(b, 0)
  assert.equal(field.hit(sx, sz, 12, 20, b.fx, b.fz, 1000, 7), 0)
  assert.equal(b.state, 'intact'); assert.equal(b.cut[0], 0)
  // A clip that misses every stilt (3 m out into the road) does nothing either.
  assert.equal(field.hit(b.ox + b.fx * 30, b.oz + b.fz * 30, 8, 90, b.ax, b.az, 1000, 7), 0)
  assert.equal(field.hit(sx, sz, 12, 70, b.ax, b.az, 2000, 7), 1)
  assert.equal(b.state, 'collapsing'); assert.deepEqual([...b.cut], [1, 0]); assert.equal(b.held(), 1)
  assert.deepEqual(pulses, [SMASH_FLAG]); assert.deepEqual(nitro, [[7, 0.35, b.placement.id]])
  assert.ok(field.smashFlag(2000) && field.smashFlag(2000 + SMASH_HOLD_MS - 1) && !field.smashFlag(2000 + SMASH_HOLD_MS))
  assert.equal(field.hit(...weakAt(b, 1), 12, 90, b.ax, b.az, 2100, 8), 0, 'a fallen breaker cannot be smashed again')
  assert.equal(pulses.length, 1)
  assert.ok(b.landAt > b.releaseAt && b.releaseAt === 2000 + 150 && b.landAt - b.releaseAt > 900 && b.landAt - b.releaseAt < 2500, `falls ${b.landAt - b.releaseAt} ms`)
  field.step(b.landAt - 1)
  assert.equal(b.state, 'collapsing'); assert.equal(router.calls.craters.length, 0)
  field.step(b.landAt)
  assert.equal(b.state, 'collapsed'); assert.equal(router.calls.craters.length, 1)
  const c = router.calls.craters[0]
  // The crater is on the carriageway it fell across (within its half width of the carriageway's middle) and shuts it.
  const r = b.placement.road, rb = (r.bearingDeg * Math.PI) / 180, mx = b.placement.at[0] * CELLS_PER_M + r.centreM * CELLS_PER_M * Math.cos(rb), mz = b.placement.at[1] * CELLS_PER_M + r.centreM * CELLS_PER_M * Math.sin(rb)
  const across = Math.abs((c.x - mx) * Math.cos(rb) + (c.z - mz) * Math.sin(rb))
  assert.ok(across < (r.widthM / 2) * CELLS_PER_M, `crater ${(across / 10).toFixed(1)} m from the carriageway's middle`)
  assert.ok(c.block >= 10 && c.reach > c.block && c.seconds > 0 && c.layer === 0)
  field.step(b.clearAt - 1); assert.equal(router.calls.removed.length, 0)
  field.step(b.clearAt); assert.deepEqual(router.calls.removed, [c.slot]); assert.equal(b.craterSlot, -1); assert.equal(b.state, 'collapsed')
})

ok('the smash flag reaches the real racing mix and drops after its hold', () => {
  const mx = mixer(), field = new BreakerField(manifest.placements, { mixer: mx })
  const b = field.breakers.find((x) => x.placement.kind === 'gantry')
  assert.equal(mx.racing.pursuitBreakerSmash, false)
  field.hit(...weakAt(b, 1), 12, 60, b.ax, b.az, 0, 1)
  assert.equal(mx.racing.pursuitBreakerSmash, true)
  mx.step(0.05); const ducked = mx.gain[2]
  assert.ok(ducked < 0.9, `radio ducked to ${ducked.toFixed(2)}`)
  for (let t = 0; t < MATRIX.pursuitBreakerSmash.hold - 0.1; t += 0.05) mx.step(0.05)
  assert.equal(mx.racing.pursuitBreakerSmash, true)
  mx.step(0.2)
  assert.equal(mx.racing.pursuitBreakerSmash, false)
})

ok('a smash raises the frame-pace probe\'s BREAKER_SMASH in its frame, and a hit too soft to bring it down raises nothing', async () => {
  const { paceProbe, paceDump, BREAKER_SMASH } = await import('../page/pace-probe.ts')
  paceProbe.start({ on: true })
  const frame = (t, fn) => { paceProbe.frameStart(t); fn(); paceProbe.frameEnd({}, { steps: 1, eye: [0, 0, 0] }); return paceDump(1).events[0] }
  const field = new BreakerField(manifest.placements), gt = field.breakers.find((x) => x.placement.kind === 'gantry')
  assert.equal(frame(1, () => field.hit(...weakAt(gt, 0), 10, 35, gt.ax, gt.az, 0, 1)), 0, 'too soft: it stands, nothing raised')
  assert.equal(frame(2, () => field.hit(...weakAt(gt, 0), 10, 45, gt.ax, gt.az, 0, 1)) & BREAKER_SMASH, BREAKER_SMASH)
  assert.equal(gt.state, 'collapsing')
  assert.equal(frame(3, () => field.step(gt.landAt)), 0, 'its landing is not a second smash')
})

ok('a gantry needs a leg clipped hard enough; a container gate falls to a Roar however slow', () => {
  const { field, pulses } = play()
  const gt = field.breakers.find((x) => x.placement.kind === 'gantry'), ct = field.breakers.find((x) => x.placement.kind === 'containers')
  assert.equal(field.hit(...weakAt(gt, 0), 10, 35, gt.ax, gt.az, 0, 1), 0)
  assert.equal(gt.state, 'intact')
  assert.equal(field.hit(...weakAt(gt, 0), 10, 45, gt.ax, gt.az, 0, 1), 1)
  assert.equal(gt.state, 'collapsing')
  assert.equal(field.hit(...weakAt(ct, 1), 10, 5, ct.ax, ct.az, 0, 1), 0)
  assert.equal(field.roar(...weakAt(ct, 1), 30, 0, 2), 1)
  assert.equal(ct.state, 'collapsing'); assert.equal(pulses.length, 2)
})

ok('a barricade holds its alley shut until smashed, stays open across laps, and shuts again for a new race', () => {
  const { field, router } = play()
  const b = field.breakers.find((x) => x.placement.id === 'leidesdorff-california-barricade')
  const others = field.breakers.filter((x) => x.blueprint.opens).length
  field.seal()
  assert.deepEqual(router.calls.blocks, Array.from({ length: others }, () => [[7, true], [9, true]]).flat())
  field.seal()
  assert.equal(router.calls.blocks.length, 2 * others, 'sealing twice closes nothing twice')
  router.calls.blocks.length = 0
  assert.equal(field.hit(b.ox, b.oz, 10, 25, b.ax, b.az, 500, 3), 1)
  assert.deepEqual(router.calls.blocks, [[7, false], [9, false]])
  field.step(b.landAt)
  assert.equal(b.state, 'collapsed'); assert.equal(router.calls.craters.length, 0, 'splinters shut nothing')
  for (let lap = 0; lap < 3; lap++) {
    assert.equal(field.newLap(), 1)
    field.seal()
    assert.equal(b.state, 'collapsed')
  }
  assert.equal(router.calls.blocks.length, 2, 'later laps leave it open')
  field.resetRace()
  assert.equal(b.state, 'intact'); assert.equal(field.newLap(), 0)
  assert.deepEqual(router.calls.blocks.slice(2), [[7, true], [9, true]], 'only the smashed one is shut again; the other never opened')
})

ok('a new race stands everything up and takes the rubble off the router', () => {
  const { field, router } = play()
  for (const b of field.breakers) field.roar(...weakAt(b, 0), 40, 0, 1)
  assert.ok(field.breakers.every((b) => b.state === 'collapsing'))
  field.step(10000)
  const craters = router.calls.craters.length
  assert.equal(craters, field.breakers.filter((b) => b.blueprint.rubbleSec > 0).length)
  field.resetRace()
  assert.equal(router.calls.removed.length, craters)
  assert.ok(field.breakers.every((b) => b.state === 'intact' && b.held() === b.blueprint.head.heldBy.length && b.craterSlot === -1))
  assert.equal(field.smashFlag(0), false)
})

// ── 3. Hazard math ──

ok('circle against a turned box: inside, on the edge, just off, and off the corner', () => {
  for (const deg of [0, 37, 90, 211]) {
    const a = (deg * Math.PI) / 180, ux = Math.cos(a), uz = Math.sin(a), at = (u, v) => [100 + u * ux - v * uz, -50 + u * uz + v * ux]
    assert.ok(overlaps(...at(0, 0), 1, 100, -50, ux, uz, 30, 10))
    assert.ok(overlaps(...at(35, 0), 5.01, 100, -50, ux, uz, 30, 10))
    assert.ok(!overlaps(...at(35, 0), 4.99, 100, -50, ux, uz, 30, 10))
    assert.ok(overlaps(...at(0, -14), 4.01, 100, -50, ux, uz, 30, 10))
    assert.ok(!overlaps(...at(0, -14), 3.99, 100, -50, ux, uz, 30, 10))
    assert.ok(!overlaps(...at(34, 14), 5.6, 100, -50, ux, uz, 30, 10), 'off the corner by more than the radius')
    assert.ok(overlaps(...at(34, 14), 5.7, 100, -50, ux, uz, 30, 10))
  }
})

ok('a toppling donut\'s zone moves out over the road, is lethal only below a car roof, and takes each pursuer once', () => {
  const { field, taken } = play()
  const b = field.breakers.find((x) => x.placement.id === 'market-van-ness-donut')
  field.hit(...weakAt(b, 1), 12, 60, b.ax, b.az, 0, 1)
  const q = new Float64Array(9)
  let lastA = -Infinity, lethalAt = -1
  for (let t = b.releaseAt; t <= b.landAt; t += 20) {
    const lethal = b.mass(t, q)
    const a = (q[Q_X] - b.hingeX) * b.dirX + (q[Q_Z] - b.hingeZ) * b.dirZ
    assert.ok(a >= lastA - 1e-6, 'moves out along the fall'); lastA = a
    assert.equal(lethal, q[Q_LOW] <= CAR_ROOF)
    if (lethal && lethalAt < 0) lethalAt = t
  }
  assert.ok(lethalAt > b.releaseAt && lethalAt <= b.landAt, `lethal from ${lethalAt - b.releaseAt} ms of ${b.landAt - b.releaseAt}`)
  b.mass(b.landAt, q)
  const [lx, lz] = [q[Q_X], q[Q_Z]], far = [b.ox + b.fx * 400, b.oz + b.fz * 400]
  assert.equal(field.hazardAt(lx, lz, 10, b.releaseAt - 50), HAZARD_WARN, 'keep clear before it moves')
  assert.equal(field.hazardAt(lx, lz, 10, b.landAt), HAZARD_LETHAL)
  assert.equal(field.hazardAt(...far, 10, b.landAt), HAZARD_NONE)
  const xs = [lx, far[0], lx], zs = [lz, far[1], lz], ids = [21, 22, 1], out = new Int32Array(8)
  assert.equal(field.takedowns(b.releaseAt, xs, zs, ids, 3, 12, out), 0, 'nothing yet: it is still up')
  assert.equal(field.takedowns(b.landAt, xs, zs, ids, 3, 12, out), 1); assert.equal(out[0], 21)
  assert.equal(field.takedowns(b.landAt + 100, xs, zs, ids, 3, 12, out), 0, 'once each, and never the car that smashed it')
  assert.deepEqual(taken, [[21, b.placement.id]])
  field.step(b.landAt + 1000)
  assert.equal(field.hazardAt(lx, lz, 10, b.landAt + 1000), HAZARD_WARN, 'rubble keeps the road shut')
  assert.equal(field.hazardAt(lx, lz, 10, b.clearAt), HAZARD_NONE, 'until it is cleared')
})

ok('a gantry clipped at 108 km/h lands behind the car that clipped it, on the pursuer a second behind', () => {
  const { field } = play()
  const b = field.breakers.find((x) => x.placement.id === 'broadway-kearny-gantry')
  const v = 30 * CELLS_PER_M, [lx, lz] = weakAt(b, 0)
  field.hit(lx, lz, 12, 108, b.ax, b.az, 0, 1)
  const q = new Float64Array(9)
  let first = -1
  for (let t = 0; t <= b.landAt + 200; t += 10) if (b.mass(t, q)) { first = t; break }
  assert.ok(first > 0, 'it turns lethal')
  // The player drives on down the road's middle; a pursuer follows 1.2 s behind.
  const mid = (s) => [b.ox + b.ax * s, b.oz + b.az * s]
  assert.equal(field.hazardAt(...mid((first / 1000) * v), 12, first), HAZARD_NONE, 'the player is clear')
  const out = new Int32Array(4)
  let got = 0
  for (let t = first; t <= b.landAt + 200 && !got; t += 10) got = field.takedowns(t, [mid((t / 1000 - 1.2) * v)[0]], [mid((t / 1000 - 1.2) * v)[1]], [9], 1, 12, out)
  assert.equal(got, 1, 'the pursuer is caught')
})

// ── 4. The manifest ──

const { problems, rows } = validateBreakers(manifest, latLonToWorldM)
ok(`the manifest's ${manifest.placements.length} placements pass the check`, () => {
  assert.deepEqual(problems, [])
  assert.equal(rows.length, 8)
  assert.deepEqual([...new Set(manifest.placements.map((p) => p.corridor))].sort(), [...CORRIDORS].sort())
  for (const r of rows) console.log(`     ${r.id.padEnd(34)} ${String(r.awayM).padStart(3)} m from its anchor, ${r.gapM} m clear${r.blocksM === null ? '' : `, lands across ${r.blocksM} m`}`)
})
ok('the check refuses swapped axes, cells for metres, a breaker on the road, a gantry leg on the road and crowding', () => {
  const edit = (i, f) => { const doc = structuredClone(manifest); f(doc.placements[i]); return validateBreakers(doc, latLonToWorldM).problems }
  const swapped = edit(0, (p) => { p.at = [p.at[1], p.at[0]] })
  assert.ok(swapped.some((s) => /outside San Francisco's box/.test(s)), swapped.join('; '))
  assert.ok(edit(0, (p) => { p.at = p.at.map((v) => v * 10) }).some((s) => /metres, not cells/.test(s)))
  assert.ok(edit(1, (p) => { p.at = [p.at[0] + 200, p.at[1]] }).some((s) => /from its anchor/.test(s)))
  assert.ok(edit(0, (p) => { p.offsetM = 6 }).some((s) => /off the carriageway/.test(s)))
  assert.ok(edit(1, (p) => { p.offsetM = 20 }).some((s) => /lands it across/.test(s)))
  assert.ok(edit(3, (p) => { p.offsetM = 4 }).some((s) => /middle/.test(s)))
  assert.ok(edit(3, (p) => { p.road.centreM = 3; p.offsetM = 3.5 }).some((s) => /outside the kerb/.test(s)), 'a gantry off the middle puts a leg on the road')
  assert.ok(edit(4, (p) => { p.road.bearingDeg = 400 }).some((s) => /bearing/.test(s)))
  assert.ok(edit(5, (p) => { p.road.widthM = 10; p.road.lanes = 1 }).some((s) => /not an alley/.test(s)))
  assert.ok(edit(6, (p) => { p.kind = 'tower' }).some((s) => /kind must be/.test(s)))
  assert.ok(edit(2, (p) => { p.at = [manifest.placements[1].at[0] + 30, manifest.placements[1].at[1]] }).some((s) => /apart/.test(s)))
})

// Where the street graph is here, each placement is checked against the roads themselves.
const pin = JSON.parse(readFileSync(join(ROOT, 'engine/sf/pilot/current.json'), 'utf8')).release
const staged = join(homedir(), '.village/engine/bay/450-city-paint/sf/releases', pin, 'graph')
const graphs = process.env.VW_SF_GRAPHS ?? (existsSync(staged) ? staged : join(ROOT, 'engine/sf/pilot-graph'))
const squareOf = (xm, zm, dx = 0, dz = 0) => `${(Math.floor((500000 + xm) / 1000 - 0.7) + 0.7 + dx).toFixed(1)}_${(Math.floor((4250000 - zm) / 1000 - 0.5) + 0.5 + dz).toFixed(1)}`
const loaded = new Map()
const roadsNear = (xm, zm) => {
  const out = []
  for (const dx of [-1, 0, 1]) for (const dz of [-1, 0, 1]) {
    const name = squareOf(xm, zm, dx, dz), file = join(graphs, `${name}.json`)
    if (!loaded.has(name)) loaded.set(name, existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')).roads : null)
    if (loaded.get(name)) out.push(...loaded.get(name))
  }
  return out
}
/** Nearest point of a road's line to (x, z) metres: distance, the line's bearing there. */
const nearest = (road, x, z) => {
  let best = { d: Infinity, bearing: 0 }
  for (let i = 0; i + 1 < road.line.length; i++) {
    const [ax, az] = road.line[i].map((v) => v / CELLS_PER_M), [bx, bz] = road.line[i + 1].map((v) => v / CELLS_PER_M), ux = bx - ax, uz = bz - az, L2 = ux * ux + uz * uz
    const t = L2 ? Math.max(0, Math.min(1, ((x - ax) * ux + (z - az) * uz) / L2)) : 0, d = Math.hypot(x - ax - ux * t, z - az - uz * t)
    if (d < best.d) best = { d, bearing: ((Math.atan2(ux, -uz) * 180) / Math.PI + 360) % 360 }
  }
  return best
}
const field = new BreakerField(manifest.placements)
const missing = []
for (const b of field.breakers) {
  const p = b.placement
  if (!existsSync(join(graphs, `${squareOf(p.at[0], p.at[1])}.json`))) { missing.push(p.id); continue }
  ok(`${p.id}: on ${p.road.name} at its bearing, and clear of every carriageway (street graph)`, () => {
    const roads = roadsNear(p.at[0], p.at[1])
    const named = roads.filter((r) => r.name === p.road.name).map((r) => nearest(r, p.at[0], p.at[1])).sort((a, c) => a.d - c.d)[0]
    assert.ok(named && named.d < 1.5, `${p.road.name} is ${named?.d.toFixed(1)} m away`)
    const turn = Math.abs(((named.bearing - p.road.bearingDeg + 540) % 180 + 180) % 180)
    assert.ok(Math.min(turn, 180 - turn) < 12, `the line runs at ${named.bearing.toFixed(1)} deg`)
    // The points a structure stands on: a roadside one's road face, a gantry's legs. None may be on a carriageway.
    const bp = b.blueprint, feet = []
    if (bp.mount === 'roadside') for (const s of [-1, 0, 1]) feet.push([b.ox + (b.fx * bp.max[2] + b.ax * s * bp.max[0]), b.oz + (b.fz * bp.max[2] + b.az * s * bp.max[0])])
    if (bp.mount === 'over') for (const q of bp.pillars) { const lz = ((q.box[2] + q.box[5]) / 2 - bp.grid.origin[2]) * STEP; feet.push([b.ox + b.fx * lz, b.oz + b.fz * lz]) }
    for (const [fx, fz] of feet) for (const r of roads) {
      const d = nearest(r, fx / CELLS_PER_M, fz / CELLS_PER_M).d, half = (r.lanes ?? 1) * 1.65
      assert.ok(d > half, `stands ${d.toFixed(1)} m from ${r.name ?? r.highway} (${r.lanes} lanes: ${half} m half-width)`)
    }
    if (bp.mount === 'across') assert.ok(['service', 'residential', 'living_street', 'unclassified'].includes(roads.find((r) => r.name === p.road.name && nearest(r, p.at[0], p.at[1]).d < 1.5)?.highway), 'a barricade closes a small street')
  })
}
console.log(`     street graph: ${graphs}${missing.length ? `; not here for ${missing.join(', ')}` : ''}`)

// ── Stamping into the world (#704) ──
ok('a stamp is one box of 10 cm cells per 20 cm voxel (2 x 2 x 2 on a quarter turn), turned to the road, with no hole', () => {
  let most = 0
  for (const p of manifest.placements) {
    const b = new Breaker(p), g = b.blueprint.grid
    let filled = 0
    for (const k of g.cells) if (k) filled++
    most = Math.max(most, g.size[0] * g.size[1] * g.size[2])
    const { data, box } = stampBoxes(b, 100)
    assert.equal(data.length, filled * 7, `${p.id}: one box a voxel`)
    for (let i = 0; i < data.length; i += 7) {
      const wx = data[i + 1] - data[i], wz = data[i + 5] - data[i + 4]
      assert.ok((wx === STEP || wx === STEP + 1) && (wz === STEP || wz === STEP + 1) && data[i + 3] - data[i + 2] === STEP && data[i + 6] !== 0)
      assert.ok(Math.hypot(data[i] + 1 - b.ox, data[i + 4] + 1 - b.oz) <= b.reach + STEP, `${p.id}: a box beyond the breaker's reach`)
    }
    assert.ok(box[1] === 100 && box[3] > box[0] && box[5] > box[2])
    const out = stampBoxes(b, 100, 0)
    assert.ok(out.data.length === data.length && out.data.every((v, i) => (i % 7 === 6 ? v === 0 : v === data[i])), 'kind 0 takes back out exactly what went in')
  }
  // AGENTS.md's 50K line: the walk is over the 20 cm grid, never the 10 cm one.
  assert.ok(most < 50000, `largest 20 cm grid ${most} voxels`)
  // A quarter turn lays exactly eight cells a voxel; an oblique one at least as many, overlapping, and a solid run of
  // voxels stays solid: every cell between two neighbouring voxels' centres is in a box.
  const donut = manifest.placements.find((p) => p.kind === 'donut')
  for (const bearing of [0, 90, 33, 45, 324.4]) {
    const b = new Breaker({ ...donut, road: { ...donut.road, bearingDeg: bearing } }), g = b.blueprint.grid
    const [w, h, d] = g.size
    const { data } = stampBoxes(b, 0)
    const cells = new Set()
    for (let i = 0; i < data.length; i += 7) for (let x = data[i]; x < data[i + 1]; x++) for (let y = data[i + 2]; y < data[i + 3]; y++) for (let z = data[i + 4]; z < data[i + 5]; z++) cells.add(`${x},${y},${z}`)
    const filled = data.length / 7
    if (bearing % 90 === 0) assert.equal(cells.size, filled * 8, `bearing ${bearing}: eight cells a voxel`)
    else assert.ok(cells.size >= filled * 4, `bearing ${bearing}: ${cells.size} cells for ${filled} voxels`)
    const [ox, , oz] = g.origin
    const at = (x, z) => [b.ox + b.ax * (x + 0.5 - ox) * STEP + b.fx * (z + 0.5 - oz) * STEP, b.oz + b.az * (x + 0.5 - ox) * STEP + b.fz * (z + 0.5 - oz) * STEP]
    let holes = 0, pairs = 0
    for (let y = 0; y < h; y++) for (let z = 0; z < d; z++) for (let x = 0; x + 1 < w; x++) {
      if (!g.cells[x + w * (z + d * y)] || !g.cells[x + 1 + w * (z + d * y)]) continue
      pairs++
      const [ax, az] = at(x, z), [bx, bz] = at(x + 1, z)
      for (let t = 0; t <= 1; t += 0.125) if (!cells.has(`${Math.floor(ax + (bx - ax) * t)},${y * STEP},${Math.floor(az + (bz - az) * t)}`)) holes++
    }
    assert.ok(pairs > 0 && holes === 0, `bearing ${bearing}: ${holes} cells missing between ${pairs} neighbouring voxels`)
  }
  // The cut that brings it down: only a pillar's weak band.
  const b = new Breaker(donut), weak = b.blueprint.pillars[0].weak
  const cut = stampBoxes(b, 0, 0, weak)
  assert.ok(cut.data.length > 0 && cut.data.length < stampBoxes(b, 0).data.length)
  console.log(`     largest 20 cm grid ${most} voxels; a donut's first stilt cut is ${cut.data.length / 7} boxes`)
})

// ── 5. Allocation ──
ok('step, hazardAt and takedowns allocate nothing once warm', () => {
  const child = spawnSync(process.execPath, ['--max-semi-space-size=1', new URL(import.meta.url).pathname, '--alloc-probe'], { encoding: 'utf8', timeout: 120000 })
  const line = child.stdout.trim().split('\n').at(-1) ?? ''
  let probe = null
  try { probe = JSON.parse(line) } catch { console.error(child.stdout, child.stderr) }
  assert.ok(probe, 'the probe ran')
  console.log(`     ${probe.ops} steps, takedown sweeps and hazard asks in ${probe.ms} ms: ${probe.gcs} collections of a 1 MB nursery`)
  console.log(`     ${probe.smashes} smashes and race resets in ${probe.smashMs} ms: ${probe.smashGcs} collections (a smash may allocate; it is not a frame)`)
  assert.equal(probe.gcs, 0)
})

console.log(`\nracing-breakers: ${n} ok`)
