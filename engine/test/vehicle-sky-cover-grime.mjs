// Behavioral CPU + Dawn WebGPU verification suite for vehicle sky/horizon-cover IBL,
// body-locked road grime, and shutline/AO workbench knobs:
// 1) Voxel sky-reach cover (`world_los`) across open streets, residential streets, 25-30 m downtown
//    tower canyons (100-200 m tall), narrow 6 m alleys (across 4 street angles), and tunnels.
// 2) Temporal EMA smoothing across driving, global `editSeq` / `roadEpoch` changes (never snapping
//    on world changes), parked caching, refresh-budget amortization, and envProbe anchor smoothing.
// 3) Relative probe-cover correction (`huskEnv.sky.w`) so a car AT an alley envProbe (with dark walls
//    and bright overhead strip in the cubemap) matches Step 2 with zero double-darkening, while distant
//    alley cars and no-probe cars still receive full horizon attenuation; L0..L4 LOD invariance; strict
//    isolation from direct sun, local streetlamps, and emissive headlamps.
// 4) Body-locked road grime (height + behind-wheel spray, subtle default, excluded from glass/lamps/
//    mirrors/plates/cabin, layered cleanly over custom paint and liveries).
// 5) Workbench `shutlineDarken` (`knobs.paint1.z`) & `aoStrength` (`knobs.paint1.w`) knobs: neutral
//    identity vs active scaling, preserving flat light & flat dark-red paint.
//
//   node engine/test/vehicle-sky-cover-grime.mjs --gpu
import assert from 'node:assert/strict'
import {
  sampleVehicleSkyCover,
  skyCoverReflVisCpu,
  skyCoverRelativeVisCpu,
  vehicleBaselineGrime,
  VehicleSkyCoverTracker,
  VEHICLE_SKY_COVER_RAYS,
  SKY_COVER_MAX_RAYS_PER_FRAME,
} from '../page/vehicle-sky-cover.ts'
import { SCULPTED_POSE_LAYOUT, SCULPTED_POSE_WORDS, sculptedWheelKey, writeSculptedLodDither } from '../page/sculpted-car-rig.ts'
import { createPoseStaging } from '../page/sculpted-car-runtime/poses.ts'
import { defaultSculptedCarManifest } from '../page/sculpted-car-manifest.ts'
import { SCULPTED_CRASH_META_WORDS } from '../page/vehicle-damage-bridge.ts'

const ok = (msg) => console.log(`  ok   ${msg}`)
const RUN_GPU = process.argv.includes('--gpu') || process.env.GPU === '1'

// ── 1. CPU sky/horizon cover geometry, tower canyons, multi-angle & temporal stability ──
{
  // Binary line-of-sight helper matching `core.world_los`: returns 1 when ray (a -> b) clears
  // walls at |dot(p, n)| = halfWidth up to wallHeight and optional ceiling at ceilY, else 0.
  const canyonLos = (halfWidth, wallHeight, ceilY = Infinity, angleDeg = 0) => {
    const rad = (angleDeg * Math.PI) / 180
    const nx = Math.cos(rad)
    const nz = Math.sin(rad)
    return (ax, ay, az, bx, by, bz) => {
      const dx = bx - ax, dy = by - ay, dz = bz - az
      const uDot = dx * nx + dz * nz
      const pDot = ax * nx + az * nz
      if (Math.abs(uDot) > 1e-6) {
        for (const side of [-halfWidth, halfWidth]) {
          const t = (side - pDot) / uDot
          if (t > 0 && t <= 1) {
            const hitY = ay + dy * t
            if (hitY >= 0 && hitY <= wallHeight) return 0
          }
        }
      }
      if (Number.isFinite(ceilY) && dy > 1e-6) {
        const t = (ceilY - ay) / dy
        if (t > 0 && t <= 1) return 0
      }
      return 1
    }
  }

  const carSize = [46, 14, 20]
  const carPos = [0, 0, 0]
  const streetAngles = [0, 22.5, 45, 67.5]

  // Open plain & normal residential SF streets (16-20 m wide, 12 m houses) stay at/near 0 across all angles.
  for (const ang of streetAngles) {
    const open20 = sampleVehicleSkyCover(carPos, carSize, [0, 0, 0], canyonLos(100, 120, Infinity, ang))
    const open16 = sampleVehicleSkyCover(carPos, carSize, [0, 0, 0], canyonLos(80, 120, Infinity, ang))
    const rad = (ang * Math.PI) / 180
    const curbPos = [Math.cos(rad) * 70, 0, Math.sin(rad) * 70]
    const curb20 = sampleVehicleSkyCover(curbPos, carSize, [0, 0, 0], canyonLos(100, 120, Infinity, ang))
    assert.equal(open20, 0, `20 m residential street (12 m houses) @ ${ang}deg has skyCover 0 (got ${open20.toFixed(3)})`)
    assert.equal(open16, 0, `16 m residential street (12 m houses) @ ${ang}deg has skyCover 0 (got ${open16.toFixed(3)})`)
    assert.ok(curb20 <= 0.12, `20 m residential street parked near curb @ ${ang}deg stays near 0 (got ${curb20.toFixed(3)})`)
  }

  // Downtown tower canyons (25 m street with 100 m towers, 30 m street with 200 m towers) register clear sky cover at every angle.
  for (const ang of streetAngles) {
    const tower25 = sampleVehicleSkyCover(carPos, carSize, [0, 0, 0], canyonLos(125, 1000, Infinity, ang))
    const tower30 = sampleVehicleSkyCover(carPos, carSize, [0, 0, 0], canyonLos(150, 2000, Infinity, ang))
    assert.ok(
      tower25 >= 0.30 && tower25 <= 0.65,
      `25 m street between 100 m towers @ ${ang}deg has clear skyCover in [0.30, 0.65] (got ${tower25.toFixed(3)})`,
    )
    assert.ok(
      tower30 >= 0.24 && tower30 <= 0.65,
      `30 m street between 200 m towers @ ${ang}deg has clear skyCover in [0.24, 0.65] (got ${tower30.toFixed(3)})`,
    )
  }

  // Narrow 6 m SF alley with 16 m walls across 4 angles.
  const alleyVals = []
  for (const ang of streetAngles) {
    const v = sampleVehicleSkyCover(carPos, carSize, [0, 0, 0], canyonLos(30, 160, Infinity, ang))
    alleyVals.push(v)
    assert.ok(v >= 0.30 && v <= 0.70, `narrow 6 m alley @ ${ang}deg skyCover in [0.30, 0.70] (got ${v.toFixed(3)})`)
  }
  const narrowAlley = alleyVals[0]

  // Covered tunnel / garage (ceiling 4.5 m above road): high enclosure cover >= 0.90.
  const tunnel = sampleVehicleSkyCover(carPos, carSize, [0, 0, 0], canyonLos(60, 160, 45, 0))
  assert.ok(tunnel >= 0.90 && tunnel <= 0.99, `covered tunnel skyCover >= 0.90 (got ${tunnel.toFixed(3)})`)

  // Hollow-building, glass-fronted building & thin-deck exact-voxel checks (verified against a 0.5-cell exact ray):
  // Any coarse stepper skips thin walls/decks and fails these cases; exact `world_los` DDA matches 1:1.
  const exactVoxelRay = (isOpaque) => (ax, ay, az, bx, by, bz) => {
    const dx = bx - ax, dy = by - ay, dz = bz - az
    const len = Math.hypot(dx, dy, dz)
    const steps = Math.max(1, Math.ceil(len * 2)) // 0.5-cell exact stepping
    for (let i = 1; i <= steps; i++) {
      const t = i / steps
      if (isOpaque(Math.floor(ax + dx * t), Math.floor(ay + dy * t), Math.floor(az + dz * t))) return 0
    }
    return 1
  }
  const hollowOpaque = (halfW, wallH, angleDeg, glassFacade = false) => {
    const rad = (angleDeg * Math.PI) / 180
    const nx = Math.cos(rad), nz = Math.sin(rad)
    return (x, y, z) => {
      const d = Math.abs(x * nx + z * nz)
      if (d < halfW || d > halfW + 150 || y < 0 || y > wallH) return false
      const depth = d - halfW
      // 3-cell outer wall (glass when glassFacade=true, transparent to world_los), 3-cell back wall,
      // 4-cell roof slab, and 3-cell interior floor slabs every 35 cells.
      const onFrontWall = depth < 3
      const onBackWall = depth >= 147
      const onRoof = y >= wallH - 4
      const onFloorSlab = (y % 35) < 3
      if (onFrontWall && !glassFacade) return true
      return onBackWall || onRoof || onFloorSlab
    }
  }
  const hollowCases = [
    ['6 m alley, 16 m walls, hollow', 30, 160, 0.30, false],
    ['8 m alley, 16 m walls, hollow', 40, 160, 0.25, false],
    ['10 m alley, 30 m walls, hollow', 50, 300, 0.30, false],
    ['25 m street, 100 m towers, hollow', 125, 1000, 0.30, false],
    ['25 m street, 100 m glass-fronted hollow towers', 125, 1000, 0.30, true],
    ['8 m alley, 16 m glass-fronted hollow shops', 40, 160, 0.20, true],
  ]
  for (const [label, halfW, wallH, minMean, glassFacade] of hollowCases) {
    let sum = 0, n = 0
    for (const ang of streetAngles) {
      const los = exactVoxelRay(hollowOpaque(halfW, wallH, ang, glassFacade))
      for (const shift of [-12, 0, 12]) {
        const rad = (ang * Math.PI) / 180
        const px = -Math.sin(rad) * shift, pz = Math.cos(rad) * shift
        sum += sampleVehicleSkyCover([px, 0, pz], carSize, [0, 0, 0], los)
        n++
      }
    }
    const mean = sum / n
    assert.ok(mean >= minMean, `${label}: exact ray cover mean=${mean.toFixed(3)} >= ${minMean}`)
  }
  // Thin overhead decks (1.0 m @ 5 m, 0.6 m @ 5.2 m, 0.3 m garage slab @ 3 m): all must read 0.990!
  for (const [label, yLo, yHi] of [
    ['deck 5 m up, 1.0 m thick', 50, 60],
    ['deck 5.2 m up, 0.6 m thick', 52, 58],
    ['garage slab 3 m up, 0.3 m thick', 30, 33],
  ]) {
    const deckLos = exactVoxelRay((_x, y, _z) => y >= yLo && y < yHi)
    const cov = sampleVehicleSkyCover(carPos, carSize, [0, 0, 0], deckLos)
    assert.ok(cov >= 0.95, `${label}: exact ray catches thin overhead slab (got ${cov.toFixed(3)})`)
  }

  // Thin overhead 10 cm wire & 30 cm lamp arm at 6 m height MUST NOT spoof a tunnel in any street class!
  const addBar = (baseFn, thick, angDeg, offset) => {
    const rad = (angDeg * Math.PI) / 180
    const nx = Math.cos(rad), nz = Math.sin(rad)
    return (x, y, z) => {
      if (y >= 60 && y < 60 + thick) {
        const p = x * nx + z * nz
        if (p >= offset && p < offset + thick) return true
      }
      return baseFn(x, y, z)
    }
  }
  const wireCases = [
    ['20 m house street', 100, 120, 0.14, 0.24, 0.30],
    ['8 m alley', 40, 160, 0.22, 0.32, 0.72],
    ['25 m tower street', 125, 1000, 0.22, 0.32, 0.75],
  ]
  for (const [label, halfW, wallH, maxWireDelta, maxArmDelta, maxTotal] of wireCases) {
    const baseOpaque = (x, y, _z) => Math.abs(x) >= halfW && y >= 0 && y <= wallH
    const clean = sampleVehicleSkyCover(carPos, carSize, [0, 0, 0], exactVoxelRay(baseOpaque))
    let worstWire = 0, worstArm = 0
    for (const ang of [0, 45, 90]) {
      for (let off = -12; off <= 12; off += 3) {
        const wCov = sampleVehicleSkyCover(carPos, carSize, [0, 0, 0], exactVoxelRay(addBar(baseOpaque, 1, ang, off)))
        const aCov = sampleVehicleSkyCover(carPos, carSize, [0, 0, 0], exactVoxelRay(addBar(baseOpaque, 3, ang, off)))
        worstWire = Math.max(worstWire, wCov - clean)
        worstArm = Math.max(worstArm, aCov - clean)
      }
    }
    assert.ok(
      worstWire <= maxWireDelta && clean + worstWire <= maxTotal,
      `${label} + 10 cm wire @ 6 m: clean=${clean.toFixed(3)}, maxDelta=+${worstWire.toFixed(3)} <= ${maxWireDelta} (total ${(clean + worstWire).toFixed(3)} <= ${maxTotal})`,
    )
    assert.ok(
      worstArm <= maxArmDelta && clean + worstArm <= maxTotal,
      `${label} + 30 cm lamp arm @ 6 m: clean=${clean.toFixed(3)}, maxDelta=+${worstArm.toFixed(3)} <= ${maxArmDelta} (total ${(clean + worstArm).toFixed(3)} <= ${maxTotal})`,
    )
  }

  // (SF `overlay-wiring.ts` exact `core.world_los` wiring is verified in `games/voxels-world/test/overlay-pass.mjs`
  // so Layer 1 `engine/` never references `games/`.)

  // Directional & relative reflection visibility mirrors:
  assert.equal(skyCoverReflVisCpu(0, 0.1), 1.0, 'open street horizon reflection vis == 1.0')
  assert.equal(skyCoverReflVisCpu(0, 0.9), 1.0, 'open street zenith reflection vis == 1.0')
  assert.ok(
    skyCoverReflVisCpu(narrowAlley, 0.1) < 0.78 && skyCoverReflVisCpu(narrowAlley, 0.85) > 0.85,
    `narrow alley attenuates blocked horizon (${skyCoverReflVisCpu(narrowAlley, 0.1).toFixed(3)}) more than zenith (${skyCoverReflVisCpu(narrowAlley, 0.85).toFixed(3)})`,
  )
  assert.ok(
    skyCoverReflVisCpu(tunnel, 0.1) < 0.32 && skyCoverReflVisCpu(tunnel, 0.85) < 0.35,
    `tunnel attenuates both horizon (${skyCoverReflVisCpu(tunnel, 0.1).toFixed(3)}) and zenith (${skyCoverReflVisCpu(tunnel, 0.85).toFixed(3)})`,
  )
  assert.ok(
    Math.abs(skyCoverRelativeVisCpu(0.615, 0.615, 1.0, 0.1) - 1.0) < 1e-6,
    'car at alley envProbe gets exact relative visibility 1.0 (zero double-darkening)',
  )
  assert.ok(
    Math.abs(skyCoverRelativeVisCpu(0.615, 0.0, 1.0, 0.1) - skyCoverReflVisCpu(0.615, 0.1)) < 1e-6,
    'alley car far from open-street probe gets full attenuation',
  )
  assert.ok(
    Math.abs(skyCoverRelativeVisCpu(0.615, 0.615, 0.0, 0.1) - skyCoverReflVisCpu(0.615, 0.1)) < 1e-6,
    'alley car with no active probe (weight=0) gets full attenuation',
  )
  assert.equal(skyCoverRelativeVisCpu(0.0, 0.615, 1.0, 0.1), 1.0, 'open car with alley probe caps relative visibility at 1.0')

  // Atomic multi-frame publish + strict global per-frame ray budget (`SKY_COVER_MAX_RAYS_PER_FRAME = 5`):
  // 14 rays finish in 3 frames (5 + 5 + 4): frames 1..2 do NOT publish partial-ray noise; frame 3 publishes atomically!
  {
    const tr = new VehicleSkyCoverTracker()
    let rays = 0
    const alleyCounted = (ax, ay, az, bx, by, bz) => { rays++; return canyonLos(30, 160)(ax, ay, az, bx, by, bz) }
    const f1 = tr.evaluate(99, [10, 0, 10], carSize, [0, 0, 0], alleyCounted, 1 / 60, 1, false, 1, 2)
    assert.equal(rays, SKY_COVER_MAX_RAYS_PER_FRAME, `frame 1 casts exact budget (${SKY_COVER_MAX_RAYS_PER_FRAME} rays)`)
    assert.equal(f1, 0, 'frame 1 does not publish partial-ray cover')
    rays = 0
    const f1Lod = tr.evaluate(99, [10, 0, 10], carSize, [0, 0, 0], alleyCounted, 1 / 60, 1, false, 1, 2)
    assert.equal(rays, 0, 'two-tier LOD crossfade reuses frame cover with 0 rays')
    assert.equal(f1Lod, f1)
    const f2 = tr.evaluate(99, [10, 0, 10], carSize, [0, 0, 0], alleyCounted, 1 / 60, 2, false, 1, 2)
    assert.equal(rays, SKY_COVER_MAX_RAYS_PER_FRAME, `frame 2 casts exact budget (${SKY_COVER_MAX_RAYS_PER_FRAME} rays)`)
    assert.equal(f2, 0, 'frame 2 does not publish partial-ray cover')
    rays = 0
    const f3 = tr.evaluate(99, [10, 0, 10], carSize, [0, 0, 0], alleyCounted, 1 / 60, 3, false, 1, 2)
    assert.equal(rays, VEHICLE_SKY_COVER_RAYS.length - 2 * SKY_COVER_MAX_RAYS_PER_FRAME, 'frame 3 finishes remaining 4 rays')
    assert.ok(f3 > 0 && f3 < 0.05, `frame 3 publishes atomically and eases smoothly (${f3.toFixed(4)})`)
    rays = 0
    const f4 = tr.evaluate(99, [10, 0, 10], carSize, [0, 0, 0], alleyCounted, 1 / 60, 4, false, 1, 2)
    assert.equal(rays, 0, 'stationary parked car hits cache with 0 rays')
    assert.ok(f4 > f3, 'stationary car continues smooth EMA toward published target')
  }

  // Anti-starvation fair scheduling test (fails on non-fair scheduling):
  // 8 moving cars at 30 km/h evaluated FIRST + 20 parked cars evaluated AFTER + moving probe at 80 km/h!
  // Every single parked AND moving car must reach >= 90% of true cover within 3.5 s (210 frames at 60 fps),
  // and every single frame must obey `<= SKY_COVER_MAX_RAYS_PER_FRAME` rays!
  {
    const tr = new VehicleSkyCoverTracker()
    const alleyFn = canyonLos(30, 160)
    const trueAlley = sampleVehicleSkyCover([0, 0, 0], carSize, [0, 0, 0], alleyFn)
    let frameRays = 0
    let maxFrameRays = 0
    const counted = (ax, ay, az, bx, by, bz) => { frameRays++; return alleyFn(ax, ay, az, bx, by, bz) }
    const dt = 1 / 60
    const moverStep = (30 / 3.6) * 10 * dt // 30 km/h in cells/frame (~1.39 cells/frame)
    const probeStep = (80 / 3.6) * 10 * dt // 80 km/h in cells/frame (~3.70 cells/frame)
    const moverVals = new Array(8).fill(0)
    const parkedVals = new Array(20).fill(0)
    for (let f = 1; f <= 210; f++) {
      frameRays = 0
      // Moving probe at 80 km/h
      tr.evaluateProbe([0, 7, f * probeStep], counted, dt, f, false, 0, 0, carSize, [0, 7, 0])
      // 8 moving cars evaluated FIRST (adversarial draw order!)
      for (let m = 0; m < 8; m++) {
        moverVals[m] = tr.evaluate(100 + m, [0, 0, m * 60 + f * moverStep], carSize, [0, 0, 0], counted, dt, f, false, 0, 0)
      }
      // 20 parked cars evaluated AFTER all movers
      for (let p = 0; p < 20; p++) {
        parkedVals[p] = tr.evaluate(200 + p, [0, 0, 500 + p * 60], carSize, [0, 0, 0], counted, dt, f, false, 0, 0)
      }
      maxFrameRays = Math.max(maxFrameRays, frameRays)
    }
    assert.ok(maxFrameRays <= SKY_COVER_MAX_RAYS_PER_FRAME, `fair scheduler obeys ray cap (max=${maxFrameRays} <= ${SKY_COVER_MAX_RAYS_PER_FRAME})`)
    const moversReady = moverVals.filter((v) => v >= trueAlley * 0.90).length
    const parkedReady = parkedVals.filter((v) => v >= trueAlley * 0.90).length
    assert.equal(moversReady, 8, `all 8 moving cars reach >=90% true cover within 3.5s (${moversReady}/8, min=${Math.min(...moverVals).toFixed(3)})`)
    assert.equal(parkedReady, 20, `all 20 parked cars reach >=90% true cover within 3.5s despite 8 movers + 80 km/h probe (${parkedReady}/20, min=${Math.min(...parkedVals).toFixed(3)})`)
  }

  // First-sight burst of 50 parked cars + global world edit: EVERY SINGLE FRAME stays <= SKY_COVER_MAX_RAYS_PER_FRAME!
  {
    const tr = new VehicleSkyCoverTracker()
    let frameRays = 0
    const countedAlley = (ax, ay, az, bx, by, bz) => { frameRays++; return canyonLos(30, 160)(ax, ay, az, bx, by, bz) }
    let maxFrameRays = 0
    for (let f = 1; f <= 160; f++) {
      frameRays = 0
      for (let k = 0; k < 50; k++) {
        tr.evaluate(1000 + k, [0, 0, k * 50], carSize, [0, 0, 0], countedAlley, 1 / 60, f, false, 0, 0)
      }
      maxFrameRays = Math.max(maxFrameRays, frameRays)
    }
    assert.equal(maxFrameRays, SKY_COVER_MAX_RAYS_PER_FRAME, `50-car first-sight burst never exceeds ${SKY_COVER_MAX_RAYS_PER_FRAME} rays/frame (max=${maxFrameRays})`)
    // After 160 frames (160*5 = 800 > 700 rays), steady state casts 0 rays/frame!
    frameRays = 0
    for (let k = 0; k < 50; k++) tr.evaluate(1000 + k, [0, 0, k * 50], carSize, [0, 0, 0], countedAlley, 1 / 60, 161, false, 0, 0)
    assert.equal(frameRays, 0, 'all 50 parked cars reach steady 0 rays/frame after initial scan')
    // Global editSeq bump across all 50 cars ALSO stays strictly <= SKY_COVER_MAX_RAYS_PER_FRAME!
    frameRays = 0
    for (let k = 0; k < 50; k++) tr.evaluate(1000 + k, [0, 0, k * 50], carSize, [0, 0, 0], countedAlley, 1 / 60, 162, false, 1, 0)
    assert.equal(frameRays, SKY_COVER_MAX_RAYS_PER_FRAME, `global world edit across 50 cars stays <= ${SKY_COVER_MAX_RAYS_PER_FRAME} rays/frame (${frameRays})`)
  }

  // Temporal smoothing while driving past alternating open/alley stretches under:
  // (a) no edits, (b) one edit mid-pass, (c) edit every frame, (d) roadEpoch change every 10 frames.
  // World changes MUST re-sample target without cancelling smoothing (no jumps!).
  const runPassScenario = (label, editFn, epochFn) => {
    const tr = new VehicleSkyCoverTracker()
    let prev = 0
    let maxDelta = 0
    for (let f = 1; f <= 120; f++) {
      const z = f * 4
      const inOpening = Math.floor(z / 40) % 2 === 1
      const fn = inOpening ? canyonLos(100, 120) : canyonLos(30, 160)
      const cur = tr.evaluate(7, [0, 0, z], carSize, [0, 0, 0], fn, 1 / 60, f, false, editFn(f), epochFn(f))
      if (f > 1) maxDelta = Math.max(maxDelta, Math.abs(cur - prev))
      prev = cur
    }
    assert.ok(maxDelta < 0.045, `${label}: smooth without jumps (maxDelta/frame=${maxDelta.toFixed(4)})`)
  }
  runPassScenario('no edits', () => 0, () => 0)
  runPassScenario('one edit mid-pass', (f) => (f >= 25 ? 1 : 0), () => 0)
  runPassScenario('edit every frame', (f) => f, () => 0)
  runPassScenario('roadEpoch every 10 frames', () => 0, (f) => Math.floor(f / 10))

  // Probe origin exact car sharing (0 duplicate rays & carCover === probeCover) + smooth probe switch vs probeCut snap
  {
    const tr = new VehicleSkyCoverTracker()
    let probeRays = 0, carRays = 0
    const alleyP = (ax, ay, az, bx, by, bz) => { probeRays++; return canyonLos(30, 160)(ax, ay, az, bx, by, bz) }
    const alleyC = (ax, ay, az, bx, by, bz) => { carRays++; return canyonLos(30, 160)(ax, ay, az, bx, by, bz) }
    let pVal = 0, cVal = 0
    for (let f = 1; f <= 6; f++) {
      pVal = tr.evaluateProbe([0, 7, 0], alleyP, 1 / 60, f, f === 1, 0, 0, carSize, [0, 7, 0])
      cVal = tr.evaluate(1, [0, 7, 0], carSize, [0, 7, 0], alleyC, 1 / 60, f, f === 1, 0, 0)
    }
    assert.equal(probeRays, VEHICLE_SKY_COVER_RAYS.length, 'probe casts exact 14 rays across 3 frames')
    assert.equal(carRays, 0, 'car anchored at envProbe shares probe sample with 0 duplicate rays')
    assert.equal(cVal, pVal, `car at envProbe gets exact probeCover (${cVal.toFixed(4)} === ${pVal.toFixed(4)})`)
    assert.ok(pVal >= 0.30, `probe cameraCut snapped cleanly once 11 rays finished (${pVal.toFixed(3)})`)
    // Probe switches to an open street (cameraCut=false): smooths via EMA instead of jumping!
    let prevP = pVal, maxSwitchStep = 0
    for (let f = 7; f <= 30; f++) {
      const nextP = tr.evaluateProbe([0, 7, 400], canyonLos(100, 120), 1 / 60, f, false, 0, 0, carSize, [0, 7, 0])
      maxSwitchStep = Math.max(maxSwitchStep, Math.abs(nextP - prevP))
      prevP = nextP
    }
    assert.ok(maxSwitchStep < 0.045 && prevP < pVal * 0.5, `probe switch from alley to open smooths cleanly (maxStep=${maxSwitchStep.toFixed(4)}, end=${prevP.toFixed(3)})`)
  }

  // Regression: cameraCut on an already-scanned parked car must snap smooth -> target (never freeze snapOnReady=true)
  {
    const cutTracker = new VehicleSkyCoverTracker()
    const openSky = () => 1
    const alley8m = canyonLos(40, 160)
    const alley8mCov = sampleVehicleSkyCover([0, 0, 0], carSize, [0, 0, 0], alley8m)
    let cutVal = 0
    for (let f = 1; f <= 4; f++) {
      cutVal = cutTracker.evaluate(77, [0, 0, 0], carSize, [0, 0, 0], alley8m, 1 / 60, f, false, 0, 0)
    }
    assert.ok(cutVal > 0 && cutVal < alley8mCov * 0.5, `still easing after first publish (${cutVal.toFixed(3)} vs ${alley8mCov.toFixed(3)})`)
    // Now a cameraCut fires while car has NOT moved and world has NOT changed: must snap to target, never freeze!
    const afterCut = cutTracker.evaluate(77, [0, 0, 0], carSize, [0, 0, 0], alley8m, 1 / 60, 5, true, 0, 0)
    assert.ok(Math.abs(afterCut - alley8mCov) < 1e-4, `cameraCut on settled parked car snaps smooth to target (${afterCut.toFixed(4)} vs ${alley8mCov.toFixed(4)})`)
    // Subsequent world edit must still converge through EMA (not frozen)
    let afterEdit = afterCut
    for (let f = 6; f <= 100; f++) {
      afterEdit = cutTracker.evaluate(77, [0, 0, 0], carSize, [0, 0, 0], openSky, 1 / 60, f, false, 1, 0)
    }
    assert.ok(afterEdit < 0.05, `EMA stays live after cameraCut on settled parked car (${afterEdit.toFixed(4)})`)
  }

  // Regression: if envProbe moves to another car before finishing its scan at car A, car A immediately queues its own scan
  {
    const handoffTracker = new VehicleSkyCoverTracker()
    const openSky = () => 1
    const alley8m = canyonLos(40, 160)
    const alley8mCov = sampleVehicleSkyCover([0, 0, 0], carSize, [0, 0, 0], alley8m)
    const posA = [0, 0, 0]
    const posB = [200, 0, 0]
    const posC = [400, 0, 0]
    // Settle car A + probe together at open posA
    for (let f = 1; f <= 6; f++) {
      handoffTracker.evaluateProbe(posA, openSky, 1 / 60, f, true, 0, 0, carSize, [0, 0, 0])
      handoffTracker.evaluate(501, posA, carSize, [0, 0, 0], openSky, 1 / 60, f, true, 0, 0)
    }
    // Frame 7: both car A and probe jump to alley posB; probe starts scanning (not yet finished)
    const alleyAtB = (ax, ay, az, bx, by, bz) => (Math.abs(ax - 200) < 40 ? alley8m(ax - 200, ay, az, bx - 200, by, bz) : 1)
    handoffTracker.evaluateProbe(posB, alleyAtB, 1 / 60, 7, false, 0, 0, carSize, [0, 0, 0])
    handoffTracker.evaluate(501, posB, carSize, [0, 0, 0], alleyAtB, 1 / 60, 7, false, 0, 0)
    // Frame 8..45: probe switches away to posC while car A stays at posB; car A must NOT inherit posB as scanned!
    let aCov = 0
    for (let f = 8; f <= 45; f++) {
      handoffTracker.evaluateProbe(posC, openSky, 1 / 60, f, false, 0, 0, carSize, [0, 0, 0])
      aCov = handoffTracker.evaluate(501, posB, carSize, [0, 0, 0], alleyAtB, 1 / 60, f, false, 0, 0)
    }
    assert.ok(aCov >= alley8mCov * 0.75, `car A immediately rescans after mid-scan probe handoff (${aCov.toFixed(3)} vs ${alley8mCov.toFixed(3)})`)
  }

  // Regression 1: a car jumps > 15 m (110 m from alley to open street), then stands still -> reaches exact 0.000 and goes idle (0 rays/frame)
  {
    const tr = new VehicleSkyCoverTracker()
    const alleyThenOpen = (ax, ay, az, bx, by, bz) => (az < 500 ? canyonLos(40, 160)(ax, ay, az, bx, by, bz) : 1)
    let rays = 0
    const counted = (ax, ay, az, bx, by, bz) => { rays++; return alleyThenOpen(ax, ay, az, bx, by, bz) }
    let cov = 0
    for (let f = 1; f <= 120; f++) cov = tr.evaluate(1, [0, 0, 0], carSize, [0, 0, 0], counted, 1 / 60, f, false, 0, 0)
    assert.ok(cov >= 0.25, `pre-jump alley cover settled (${cov.toFixed(3)})`)
    for (let f = 121; f <= 200; f++) {
      rays = 0
      cov = tr.evaluate(1, [0, 0, 1100], carSize, [0, 0, 0], counted, 1 / 60, f, false, 0, 0)
    }
    assert.equal(cov, 0, `post-jump open street car snaps/converges to exact 0.000 (${cov.toFixed(4)})`)
    assert.equal(rays, 0, `post-jump stationary car finishes scan and stops casting rays (${rays})`)
  }

  // Regression 2: a 30 km/h car leaves view for 2 s (> 15 m displacement) and returns -> recovers exact cover without getting stuck
  {
    const tr = new VehicleSkyCoverTracker()
    const alleyEndZ = 400
    const worldLos = (ax, ay, az, bx, by, bz) => (az < alleyEndZ ? canyonLos(40, 160)(ax, ay, az, bx, by, bz) : 1)
    const dt = 1 / 60
    const step = (30 / 3.6) * 10 * dt // 30 km/h in cells/frame
    let cov = 0
    // Drive in alley for 2 s (frames 1..120, z = 0..167)
    for (let f = 1; f <= 120; f++) {
      cov = tr.evaluate(2, [0, 0, f * step], carSize, [0, 0, 0], worldLos, dt, f, false, 0, 0)
    }
    assert.ok(cov >= 0.25, `driving car settled in alley before leaving view (${cov.toFixed(3)})`)
    // Out of view for 2 s (frames 121..240) while driving out past alleyEndZ (z = 168..333), then another 1 s (z = 334..500+)
    for (let f = 241; f <= 480; f++) {
      cov = tr.evaluate(2, [0, 0, 260 + (f - 120) * step], carSize, [0, 0, 0], worldLos, dt, f, false, 0, 0)
    }
    assert.ok(cov < 0.01, `car recovers exact open-street cover after 2 s out of view (${cov.toFixed(4)})`)
  }

  // Regression 3: a world edit reaches every parked car even while another car has just jumped > 15 m
  {
    const tr = new VehicleSkyCoverTracker()
    let alleyOpen = false
    const worldLos = (ax, ay, az, bx, by, bz) => (alleyOpen ? 1 : canyonLos(40, 160)(ax, ay, az, bx, by, bz))
    const dt = 1 / 60
    for (let f = 1; f <= 180; f++) {
      tr.evaluate(90, [0, 0, 0], carSize, [0, 0, 0], worldLos, dt, f, false, 0, 0)
      for (let p = 0; p < 10; p++) tr.evaluate(100 + p, [0, 0, (p + 1) * 30], carSize, [0, 0, 0], worldLos, dt, f, false, 0, 0)
    }
    // Frame 181: car 90 jumps 40 m AND world edit opens the alley for all 10 parked cars
    alleyOpen = true
    const parkedAfter = new Array(10).fill(1)
    for (let f = 181; f <= 420; f++) {
      tr.evaluate(90, [0, 0, 400], carSize, [0, 0, 0], worldLos, dt, f, false, 1, 0)
      for (let p = 0; p < 10; p++) parkedAfter[p] = tr.evaluate(100 + p, [0, 0, (p + 1) * 30], carSize, [0, 0, 0], worldLos, dt, f, false, 1, 0)
    }
    const maxParked = Math.max(...parkedAfter)
    assert.ok(maxParked < 0.02, `world edit reaches all 10 parked cars despite a 40 m jumper (max=${maxParked.toFixed(4)})`)
  }

  // Regression 4: held multi-frame cameraCut never restarts scanIdx every frame and finishes cleanly
  {
    const tr = new VehicleSkyCoverTracker()
    const alley8m = canyonLos(40, 160)
    const alley8mCov = sampleVehicleSkyCover([0, 0, 0], carSize, [0, 0, 0], alley8m)
    let cov = 0
    for (let f = 1; f <= 6; f++) {
      // cameraCut held true across 6 consecutive frames while car drives gently
      cov = tr.evaluate(777, [0, 0, f * 1.4], carSize, [0, 0, 0], alley8m, 1 / 60, f, true, 0, 0)
    }
    assert.ok(Math.abs(cov - alley8mCov) < 1e-4, `held cameraCut completes 14-ray scan without starving (${cov.toFixed(4)} vs ${alley8mCov.toFixed(4)})`)
  }

  // Regression 5: 8 movers at 30 km/h + 20 parked + 80 km/h probe -> longest gap between finished scans for ANY mover stays <= 2.5 s (steady <= 1.0 s)!
  {
    const tr = new VehicleSkyCoverTracker()
    const dt = 1 / 60
    const moverStep = (30 / 3.6) * 10 * dt
    const probeStep = (80 / 3.6) * 10 * dt
    // Give each mover its own X lane (m * 500; probe at -1000; parked at 5000+) so a single worldLos tracks every mover's exact completed 14-ray scans!
    const moverRayCount = new Array(8).fill(0)
    const lastFinish = new Array(8).fill(0)
    const maxGapFrames = new Array(8).fill(0)
    let curFrame = 0
    const altWorld = (ax, ay, az, bx, by, bz) => {
      const lane = Math.round(ax / 500)
      if (lane >= 0 && lane < 8) {
        moverRayCount[lane]++
        if (moverRayCount[lane] % VEHICLE_SKY_COVER_RAYS.length === 0) {
          if (lastFinish[lane] > 0) maxGapFrames[lane] = Math.max(maxGapFrames[lane], curFrame - lastFinish[lane])
          lastFinish[lane] = curFrame
        }
      }
      const localAx = ax - lane * 500
      const localBx = bx - lane * 500
      return Math.floor(az / 300) % 2 === 0 ? canyonLos(40, 160)(localAx, ay, az, localBx, by, bz) : 1
    }
    for (let f = 1; f <= 600; f++) {
      curFrame = f
      tr.evaluateProbe([-1000, 7, f * probeStep], altWorld, dt, f, false, 0, 0, carSize, [0, 7, 0])
      for (let m = 0; m < 8; m++) {
        tr.evaluate(300 + m, [m * 500, 0, m * 50 + f * moverStep], carSize, [0, 0, 0], altWorld, dt, f, false, 0, 0)
      }
      for (let p = 0; p < 20; p++) {
        tr.evaluate(400 + p, [5000 + p * 500, 0, 500 + p * 60], carSize, [0, 0, 0], altWorld, dt, f, false, 0, 0)
      }
    }
    for (let m = 0; m < 8; m++) {
      assert.ok(lastFinish[m] > 0, `mover ${m} completed scans (lastFinish=${lastFinish[m]})`)
      maxGapFrames[m] = Math.max(maxGapFrames[m], 600 - lastFinish[m])
    }
    const worstGapSec = Math.max(...maxGapFrames) * dt
    assert.ok(
      worstGapSec <= 2.5,
      `all 8 movers keep rescanning continuously with 80 km/h probe + 20 parked (worst gap ${worstGapSec.toFixed(2)} s <= 2.50 s)`,
    )
  }

  // LOD tier packing invariance in lodDither.w
  const poseBuf = new Float32Array(SCULPTED_POSE_WORDS)
  for (let tier = 0; tier <= 4; tier++) {
    writeSculptedLodDither(poseBuf, 0, 0, 0, 0, tier, 0.58)
    const w = poseBuf[SCULPTED_POSE_LAYOUT.LOD_DITHER_OFFSET + 3]
    const frac = w - Math.floor(w)
    assert.ok(Math.abs(frac - 0.58) < 1e-5, `tier ${tier} preserves exact skyCover fraction (${frac.toFixed(6)})`)
  }
  writeSculptedLodDither(poseBuf, 0, 0, 0, 0, 3)
  assert.equal(poseBuf[SCULPTED_POSE_LAYOUT.LOD_DITHER_OFFSET + 3], 3, 'default skyCover=0 keeps exact integer tier')

  // Deterministic per-car grime baseline
  const gA1 = vehicleBaselineGrime(42)
  const gA2 = vehicleBaselineGrime(42)
  const gB = vehicleBaselineGrime(99)
  assert.equal(gA1, gA2, 'vehicleBaselineGrime is deterministic per car seed')
  assert.ok(gA1 >= 0.12 && gA1 <= 0.30 && gB >= 0.12 && gB <= 0.30 && Math.abs(gA1 - gB) > 1e-4, `vehicleBaselineGrime subtle & varied (${gA1.toFixed(3)}, ${gB.toFixed(3)})`)

  // Real `stagePoses` baseline-grime policy:
  // - Player's own car (`cabinSeed === undefined`) starts spotless (0), stays spotless after stepping out and across LOD changes,
  //   and shows driving dirt written via `writeVehicleSurface` (`wheels.get(sculptedWheelKey(car.key)).surface.grime`).
  // - Parked (`key < 0, cabinSeed`) and traffic (`key > 0, cabinSeed`) street cars keep deterministic `vehicleBaselineGrime(cabinSeed)`
  //   and stack higher driving dirt cleanly above the baseline.
  // - Commandeering a street car preserves its `cabinSeed` across sleep->wake->drive->exit with zero pop in dirt.
  {
    const manifest = defaultSculptedCarManifest('marconi_3', 1)
    const maxInst = 4
    const fakeTier = { rig: [], tierKind: 'hero' }
    const slot = {
      id: 'marconi_3',
      manifest,
      tiers: [fakeTier, fakeTier, fakeTier, fakeTier],
      carCount: 0,
      totalCount: 0,
      dynamicCap: maxInst,
      ordered: [],
      cpu: new Float32Array(maxInst * SCULPTED_POSE_WORDS),
      crashMetaCpu: new Float32Array(maxInst * SCULPTED_CRASH_META_WORDS),
      dynamicBuf: {},
      crashMetaBuf: {},
      history: new Map(),
      panelSprings: new Map(),
      glassPaneMasks: new Map(),
      carShreddedTires: new Map(),
      instPartMask: new Uint32Array(maxInst),
      instShatteredGlass: new Uint32Array(maxInst),
      instShatteredPanes: new Uint32Array(maxInst),
      instUnderstructureMask: new Uint32Array(maxInst),
      instCrashViews: new Array(maxInst).fill(null),
      instPrevCrashViews: new Array(maxInst).fill(null),
      detachedWheelRange: { first: 0, count: 0 },
      detachedWheelCorners: new Uint8Array(maxInst),
      detachedWheelShredded: new Uint8Array(maxInst),
      damagedCarsNow: 0,
    }
    const state = {
      device: { queue: { writeBuffer() {} } },
      frame: { number: 1, dtSec: 1 / 60 },
      detachedWheelTracker: { count: 0, update() {}, instancesForModel: () => [] },
    }
    const damage = {
      detachedWheelsMaskForCar: () => 0,
      hiddenMaskForCar: () => ({ partMask: 0xffffffff, shatteredGlass: 0, shatteredPanes: 0 }),
      populateRigDamage: () => null,
      revealUnderstructure() {},
    }
    const effects = { emit() {} }
    const { stagePoses } = createPoseStaging(state, damage, effects)
    const stageOne = (car, { wheels, driver, tierIdx = 0, frameNo = 1 } = {}) => {
      state.frame.number = frameNo
      slot.carCount = 1
      slot.totalCount = 1
      slot.ordered = [{ car, level: tierIdx, px: 400, visible: true, d2: 100 }]
      const meta = [{ tier: fakeTier, tierIdx, cut: 0, mode: 0, crash: null, transform: null }]
      stagePoses(slot, meta, { writeVelocity: false, rain: 0, wheels, dtSec: 1 / 60 }, [0, 0, 0], () => undefined, driver)
      return slot.cpu[SCULPTED_POSE_LAYOUT.SURFACE_OFFSET + 2]
    }
    const basePose = { pos: [0, 0, 0], rot: [0, 0, 0, 1], off: [23, 0, 10], size: [46, 14, 20], hide: [] }
    const makeWheels = (carKey, grime) => new Map([[sculptedWheelKey(carKey), {
      wheels: [],
      surface: { speedKmh: 0, wet: 0, grime, brakeHeat: 0 },
    }]])

    // 1. Player's own car: spotless while driving, after stepping out, and across LOD transitions
    const ownDriving = stageOne({ ...basePose, key: 10 }, { driver: { carKey: 10, rpm: 0.3, kmh: 40, gear: 2, throttle: 0.4 }, tierIdx: 0, frameNo: 1 })
    const ownExited = stageOne({ ...basePose, key: 10 }, { driver: undefined, tierIdx: 0, frameNo: 2 })
    const ownLod3 = stageOne({ ...basePose, key: 10 }, { driver: undefined, tierIdx: 3, frameNo: 3 })
    assert.equal(ownDriving, 0, `player own car has 0 baseline grime while driving (got ${ownDriving})`)
    assert.equal(ownExited, 0, `player own car stays at 0 grime after stepping out (got ${ownExited})`)
    assert.equal(ownLod3, 0, `player own car stays at 0 grime across LOD change (got ${ownLod3})`)

    // 2. Player's own car still shows driving grime written via writeVehicleSurface (while driving & after stepping out)
    const ownDirtyDriving = stageOne({ ...basePose, key: 10 }, { wheels: makeWheels(10, 0.42), driver: { carKey: 10, rpm: 0.4, kmh: 60, gear: 3, throttle: 0.5 }, frameNo: 4 })
    const ownDirtyExited = stageOne({ ...basePose, key: 10 }, { wheels: makeWheels(10, 0.42), driver: undefined, frameNo: 5 })
    assert.ok(Math.abs(ownDirtyDriving - 0.42) < 1e-5, `player own car shows driving grime (${ownDirtyDriving})`)
    assert.ok(Math.abs(ownDirtyExited - 0.42) < 1e-5, `player own car retains driving grime after stepping out (${ownDirtyExited})`)

    // 3. Parked and traffic street cars keep deterministic baseline grime (and stack higher driving dirt cleanly)
    const parkedSeed = 777
    const trafficSeed = 999
    const parkedGrime = stageOne({ ...basePose, key: -42, cabinSeed: parkedSeed }, { frameNo: 6 })
    const trafficGrime = stageOne({ ...basePose, key: 88, cabinSeed: trafficSeed }, { frameNo: 7 })
    const trafficDirty = stageOne({ ...basePose, key: 88, cabinSeed: trafficSeed }, { wheels: makeWheels(88, 0.55), frameNo: 8 })
    assert.ok(Math.abs(parkedGrime - vehicleBaselineGrime(parkedSeed)) < 1e-5, `parked street car keeps baseline grime (${parkedGrime})`)
    assert.ok(Math.abs(trafficGrime - vehicleBaselineGrime(trafficSeed)) < 1e-5, `traffic street car keeps baseline grime (${trafficGrime})`)
    assert.ok(Math.abs(trafficDirty - 0.55) < 1e-5, `traffic street car stacks driving grime above baseline (${trafficDirty})`)

    // 4. Commandeering a street car keeps the same street baseline across sleep->wake->drive->exit (zero pop)
    const takenDriving = stageOne({ ...basePose, key: 105, cabinSeed: parkedSeed }, { driver: { carKey: 105, rpm: 0.3, kmh: 25, gear: 1, throttle: 0.3 }, frameNo: 9 })
    const takenExited = stageOne({ ...basePose, key: 105, cabinSeed: parkedSeed }, { driver: undefined, frameNo: 10 })
    assert.ok(Math.abs(takenDriving - parkedGrime) < 1e-5, `commandeered street car has zero grime pop on entry (${takenDriving} vs ${parkedGrime})`)
    assert.ok(Math.abs(takenExited - parkedGrime) < 1e-5, `commandeered street car has zero grime pop on exit (${takenExited} vs ${parkedGrime})`)
  }

  ok('CPU sky-reach geometry (open/houses/towers/alleys/tunnels across 4 angles), non-snapping world-edit EMA, probe smoothing, budget amortization & grime verified')
}

// ── 2. Dawn WebGPU fragment execution of unmodified SCULPTED_CAR_COLOR_WGSL ──
if (RUN_GPU) {
  const { start } = await import('./kit.mjs')
  const { url, page: open, finish } = await start()
  try {
    const page = await open()
    const at = `${url}/vehicle-sky-cover-grime-gpu.html`
    await page.route(at, (route) => route.fulfill({ contentType: 'text/html; charset=utf-8', body: '<!doctype html><title>sky-cover-grime-gpu</title>' }))
    await page.goto(at)

    const gpu = await page.evaluate(async () => {
      const [
        { openGpu },
        { composeSculptedCarShaders },
        { SCULPTED_POSE_LAYOUT, SCULPTED_POSE_WORDS, writeSculptedLodDither, writeSculptedPaintOverride },
        { LIT_WORDS },
        { GLOBALS_BYTES, GLOBALS_LIGHT_SUN_F32 },
        { defaultWorkbenchKnobs, packWorkbenchKnobs, WORKBENCH_KNOBS_BYTES },
        { TUBE_LIGHTS_BYTES },
        { LIGHTS_BYTES },
        { HUSK_ENV_WORDS },
      ] = await Promise.all([
        import('/probe/gpu.ts'),
        import('/page/vehicle-pbr-compose.ts'),
        import('/page/sculpted-car-rig.ts'),
        import('/page/oracle-glb.ts'),
        import('/page/march.ts'),
        import('/page/workbench-knobs.ts'),
        import('/page/tube-lights.ts'),
        import('/page/lights.ts'),
        import('/page/husk-materials.ts'),
      ])
      const { device } = await openGpu()
      const composed = composeSculptedCarShaders().color

      const CASE_COUNT = 27
      const W = CASE_COUNT * 2
      const H = 2
      const harnessWgsl = /* wgsl */ `
${composed}
struct Step3Case {
  restPos: vec4f,    // xyz authored meters * 40 (fine cells), w = normal-ramp slope
  normal: vec4f,     // xyz normal, w = glassFlag (1 = glass)
  viewPos: vec4f,    // xyz world pos (eye is at u.eye), w = restStep (controls fw for distance-fade check)
  ids: vec4u,        // boneIdx, matIdx, role, partId
  carIdx: u32,
  pad0: u32, pad1: u32, pad2: u32,
}
@group(2) @binding(0) var<storage, read> s3Cases: array<Step3Case>;

struct Step3V {
  @builtin(position) pos: vec4f,
  @location(0) p: vec3f,
  @location(1) n: vec3f,
  @location(2) rest: vec3f,
  @location(3) @interpolate(flat) caseIdx: u32,
}

@vertex fn vs_step3(@builtin(vertex_index) vid: u32, @builtin(instance_index) inst: u32) -> Step3V {
  let c = s3Cases[inst];
  let qx = f32(vid == 1u || vid == 2u || vid == 4u);
  let qy = f32(vid == 2u || vid == 4u || vid == 5u);
  let x0 = (f32(inst) / f32(${CASE_COUNT}u)) * 2.0 - 1.0;
  let x1 = (f32(inst + 1u) / f32(${CASE_COUNT}u)) * 2.0 - 1.0;
  let ndcX = mix(x0, x1, qx);
  let ndcY = mix(-1.0, 1.0, qy);
  let slope = c.restPos.w;
  let upRef = select(vec3f(0.0, 1.0, 0.0), vec3f(1.0, 0.0, 0.0), abs(c.normal.y) > 0.9);
  let tanA = normalize(cross(upRef, c.normal.xyz));
  let nOut = normalize(c.normal.xyz + tanA * (qx - 0.5) * 2.0 * slope);
  let stepR = select(0.08, c.viewPos.w, c.viewPos.w > 0.001);
  let rest = c.restPos.xyz + vec3f(qx * stepR, qy * stepR, 0.0);
  return Step3V(vec4f(ndcX, ndcY, 0.0, 1.0), c.viewPos.xyz, nOut, rest, inst);
}

@fragment fn fs_step3(sv: Step3V) -> @location(0) vec4f {
  let c = s3Cases[sv.caseIdx];
  let inV = SculptedV(
    sv.pos,
    sv.p,
    sv.n,
    vec4f(1.0, 0.0, 0.0, 1.0),
    vec2f(0.5, 0.5),
    vec4f(1.0),
    c.ids,
    vec4f(0.0),
    vec4f(0.0),
    sv.rest,
    c.carIdx,
    0.0,
  );
  let solidCol = sculptedLitCore(inV, true, false).color;
  let glassCol = sculptedLitCore(inV, true, true).color;
  return select(solidCol, glassCol, c.normal.w > 0.5);
}
`
      const mod = device.createShaderModule({ code: harnessWgsl })
      const info = await mod.getCompilationInfo()
      const errs = info.messages.filter((m) => m.type === 'error')
      if (errs.length) return { compileErrors: errs.map((e) => `${e.lineNum}:${e.linePos} ${e.message}`) }

      const pipe = await device.createRenderPipelineAsync({
        layout: 'auto',
        vertex: { module: mod, entryPoint: 'vs_step3' },
        fragment: { module: mod, entryPoint: 'fs_step3', targets: [{ format: 'rgba32float' }] },
      })

      const mkTex = (rgba) => {
        const t = device.createTexture({ size: [1, 1], format: 'rgba8unorm', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST })
        device.queue.writeTexture({ texture: t }, new Uint8Array(rgba), { bytesPerRow: 4 }, [1, 1])
        return t
      }
      const whiteTex = mkTex([255, 255, 255, 255])
      const neutralNormTex = mkTex([128, 128, 255, 255])
      const sceneTex = device.createTexture({ size: [1, 1], format: 'rgba16float', usage: GPUTextureUsage.TEXTURE_BINDING })
      const sunMapTex = device.createTexture({ size: [1, 1, 1], format: 'r32float', usage: GPUTextureUsage.TEXTURE_BINDING })

      // Cubemap A: bright open-street sky cubemap (all faces bright sky blue)
      const openCubeTex = device.createTexture({ size: [1, 1, 6], format: 'rgba16float', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST })
      const halfSky = new Uint16Array([0x3800, 0x3a00, 0x3e00, 0x3c00]) // (0.5, 0.75, 1.5, 1.0)
      for (let face = 0; face < 6; face++) {
        device.queue.writeTexture({ texture: openCubeTex, origin: [0, 0, face] }, halfSky, { bytesPerRow: 8 }, [1, 1, 1])
      }
      // Cubemap B: real alley probe cubemap — dark canyon walls on ±X, ±Z, −Y faces, bright sky strip on +Y (face 2)!
      const alleyCubeTex = device.createTexture({ size: [1, 1, 6], format: 'rgba16float', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST })
      const halfDarkWall = new Uint16Array([0x3000, 0x3000, 0x3100, 0x3c00]) // ~(0.125, 0.125, 0.14, 1.0)
      const halfBrightStrip = new Uint16Array([0x3e00, 0x4000, 0x4200, 0x3c00]) // (1.5, 2.0, 3.0, 1.0)
      for (let face = 0; face < 6; face++) {
        const px = face === 2 ? halfBrightStrip : halfDarkWall // face 2 = +Y zenith sky strip
        device.queue.writeTexture({ texture: alleyCubeTex, origin: [0, 0, face] }, px, { bytesPerRow: 8 }, [1, 1, 1])
      }

      const linSamp = device.createSampler({ magFilter: 'linear', minFilter: 'linear' })
      const nearSamp = device.createSampler({ magFilter: 'nearest', minFilter: 'nearest' })

      const uBuf = device.createBuffer({ size: LIT_WORDS * 4, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
      const writeU = (sunInt, eye = [0, 4, 25, 0]) => {
        const u = new Float32Array(LIT_WORDS)
        u.set(eye, 68)
        u.set([0.3, 0.7, 0.64, sunInt], 72)
        u.set([1.0, 0.96, 0.88, 1.0], 76)
        u.set([0.28, 0.34, 0.44, 1.0], 80)
        device.queue.writeBuffer(uBuf, 0, u)
      }
      writeU(1.0)

      const globalsBuf = device.createBuffer({ size: GLOBALS_BYTES, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
      const gF = new Float32Array(GLOBALS_BYTES / 4)
      gF[26] = 1.0
      gF.set([1.0, 0.96, 0.88, 1.0], GLOBALS_LIGHT_SUN_F32)
      gF.set([0.35, 0.45, 0.65, 1.0], GLOBALS_LIGHT_SUN_F32 + 4)
      device.queue.writeBuffer(globalsBuf, 0, gF)

      const localLightsBuf = device.createBuffer({ size: LIGHTS_BYTES, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
      const ll = new Float32Array(LIGHTS_BYTES / 4)
      const llU = new Uint32Array(ll.buffer)
      ll.set([-200, -200, 1 / 50, 0], 0)
      llU[4] = 1
      llU[5] = 2
      for (let i = 0; i < 64; i++) llU[8 + i * 2] = 1
      ll.set([0, 6, 8, 1 / (200 * 200)], 136)
      ll.set([0, -1, 0, -2.0], 140)
      ll.set([40.0, 32.0, 20.0, 1.0], 144)
      ll.set([0.004, 0.0, 0.0, 1.0], 148)
      device.queue.writeBuffer(localLightsBuf, 0, ll)

      const skyShBuf = device.createBuffer({ size: 9 * 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
      const sh = new Float32Array(9 * 4)
      sh.set([0.4, 0.55, 0.85, 0], 0)
      device.queue.writeBuffer(skyShBuf, 0, sh)

      const huskEnvBuf = device.createBuffer({ size: HUSK_ENV_WORDS * 4, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
      const writeHuskEnv = (probeWeight, probeSkyCover) => {
        const he = new Float32Array(HUSK_ENV_WORDS)
        he.set([probeWeight, 0.0, 1.0, 1.0], 0)
        he.set([1.0, 0.5, 0.0, probeWeight > 0.01 ? probeSkyCover : 0.0], 4)
        he.set([1.0, 1.0, 1.0, 1.0], 8)
        device.queue.writeBuffer(huskEnvBuf, 0, he)
      }
      writeHuskEnv(1.0, 0.0)

      const tubeBuf = device.createBuffer({ size: TUBE_LIGHTS_BYTES, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
      const knobsBuf = device.createBuffer({ size: WORKBENCH_KNOBS_BYTES, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
      device.queue.writeBuffer(knobsBuf, 0, packWorkbenchKnobs(defaultWorkbenchKnobs()))

      const modelBuf = device.createBuffer({ size: 28 * 4, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
      device.queue.writeBuffer(modelBuf, 0, new Float32Array([40, 1 / 40, 25, 0.35, ...new Array(24).fill(0)]))
      const crashMetaBuf = device.createBuffer({ size: 8 * 16 * 4, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST })

      const NUM_CARS = 8
      const poseData = new Float32Array(SCULPTED_POSE_WORDS * NUM_CARS)
      const idRoot = new Float32Array([40, 0, 0, 0, 0, 40, 0, 0, 0, 0, 40, 0, 0, 0, 0, 1])
      const initCar = (ci, tier, skyCover, grime, paintOverride = null) => {
        const o = ci * SCULPTED_POSE_WORDS
        poseData.set(idRoot, o)
        poseData[o + SCULPTED_POSE_LAYOUT.SURFACE_OFFSET + 2] = grime
        poseData[o + SCULPTED_POSE_LAYOUT.BULBS_OFFSET + 0] = 1.0
        writeSculptedLodDither(poseData, o, 0, 0, 0, tier, skyCover)
        if (paintOverride) writeSculptedPaintOverride(poseData, o, paintOverride)
      }
      initCar(0, 0, 0.0, 0.0)
      initCar(1, 0, 0.58, 0.0)
      initCar(2, 4, 0.58, 0.0)
      initCar(3, 0, 0.95, 0.0)
      initCar(4, 0, 0.0, 0.25)
      initCar(5, 0, 0.0, 0.85)
      initCar(6, 0, 0.0, 0.85, { color: [0.65, 0.04, 0.04], weight: 1.0 })
      initCar(7, 0, 0.0, 0.0, { color: [0.65, 0.04, 0.04], weight: 1.0 })
      const poseBuf = device.createBuffer({ size: poseData.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST })
      device.queue.writeBuffer(poseBuf, 0, poseData)

      const matData = new Float32Array(32 * 8)
      const setMat = (mi, { albedo, mr, emission = [0, 0, 0, 0], optics = [0.04, 0, 0, 0], flags = [0, 0, 1, 0] }) => {
        const o = mi * 32
        matData.set(albedo, o + 0)
        matData.set(mr, o + 4)
        matData.set(emission, o + 8)
        matData.set(optics, o + 12)
        matData.set([0, 0, 0, 0], o + 16)
        matData.set(flags, o + 20)
      }
      setMat(0, { albedo: [0.72, 0.74, 0.76, 1], mr: [0.14, 0.15, 1.0, 0.07], flags: [1, 0, 1, 0] })
      setMat(1, { albedo: [0.02, 0.02, 0.02, 1], mr: [0.45, 0.0, 0.0, 0.15], flags: [0, 0, 1, 0] })
      setMat(2, { albedo: [0.2, 0.2, 0.2, 1], mr: [0.2, 0.0, 0.0, 0.1], emission: [2.0, 1.9, 1.6, 0], flags: [0, 0, 1, 2] })
      setMat(3, { albedo: [0.1, 0.14, 0.16, 0.25], mr: [0.05, 0.0, 0.0, 0.05], optics: [0.04, 0.78, 0, 0], flags: [0, 0, 1, 1] })
      setMat(4, { albedo: [0.9, 0.9, 0.92, 1], mr: [0.05, 0.98, 0.0, 0.05], optics: [0.04, 0.5, 0, 0], flags: [0, 0, 1, 6] })
      setMat(5, { albedo: [0.85, 0.85, 0.85, 1], mr: [0.35, 0.0, 0.0, 0.2], flags: [0, 0, 1, 8] })
      setMat(6, { albedo: [0.22, 0.18, 0.16, 1], mr: [0.55, 0.0, 0.0, 0.0], flags: [0, 1, 1, 0] })
      setMat(7, { albedo: [0.75, 0.77, 0.80, 1], mr: [0.16, 0.92, 0.5, 0.08], flags: [0, 0, 1, 0] })
      const matBuf = device.createBuffer({ size: matData.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST })
      device.queue.writeBuffer(matBuf, 0, matData)

      const caseData = new Float32Array(CASE_COUNT * 20)
      const setCase = (ci, { restM, slope = 0, normal, glass = false, pos = [0, 4, 0], restStep = 0.08, ids, carIdx }) => {
        const o = ci * 20
        caseData.set([restM[0] * 40, restM[1] * 40, restM[2] * 40, slope], o + 0)
        caseData.set([normal[0], normal[1], normal[2], glass ? 1 : 0], o + 4)
        caseData.set([pos[0], pos[1], pos[2], restStep], o + 8)
        const u32 = new Uint32Array(caseData.buffer, (o + 12) * 4, 8)
        u32[0] = ids[0]; u32[1] = ids[1]; u32[2] = ids[2]; u32[3] = ids[3]
        u32[4] = carIdx
      }
      const sideN = [0, 0.02, 0.9998]
      const roofN = [0, 0.78, 0.6258]

      // 0..6: Sky-cover directional IBL tests
      setCase(0, { restM: [0, 0.9, 0.9], normal: sideN, ids: [0, 7, 0, 0], carIdx: 0 }) // open street side door
      setCase(1, { restM: [0, 0.9, 0.9], normal: sideN, ids: [0, 7, 0, 0], carIdx: 1 }) // narrow alley side door (tier 0, skyCover=0.58)
      setCase(2, { restM: [0, 0.9, 0.9], normal: sideN, ids: [0, 7, 0, 0], carIdx: 2 }) // narrow alley side door (tier 4)
      setCase(3, { restM: [0, 1.35, 0], normal: roofN, ids: [0, 7, 0, 0], carIdx: 0 }) // open street roof
      setCase(4, { restM: [0, 1.35, 0], normal: roofN, ids: [0, 7, 0, 0], carIdx: 1 }) // narrow alley roof
      setCase(5, { restM: [0, 1.35, 0], normal: roofN, ids: [0, 7, 0, 0], carIdx: 3 }) // tunnel roof
      setCase(6, { restM: [0, 0.9, 0.9], normal: sideN, ids: [0, 7, 0, 0], carIdx: 3 }) // tunnel side door
      // 7..8: Emissive headlamp open vs tunnel
      setCase(7, { restM: [2.0, 0.65, 0.7], normal: sideN, ids: [0, 2, 1, 0], carIdx: 0 })
      setCase(8, { restM: [2.0, 0.65, 0.7], normal: sideN, ids: [0, 2, 1, 0], carIdx: 3 })
      // 9..10: Exterior mirror open vs tunnel, + 26: exterior mirror in alley (carIdx 1, skyCover=0.58)
      setCase(9, { restM: [0.5, 0.95, 1.0], normal: sideN, glass: true, ids: [0, 4, 0, 0], carIdx: 0 })
      setCase(10, { restM: [0.5, 0.95, 1.0], normal: sideN, glass: true, ids: [0, 4, 0, 0], carIdx: 3 })
      // 11..19: Body-locked road grime tests
      setCase(11, { restM: [-1.4, 0.22, 0.88], normal: sideN, ids: [0, 0, 0, 0], carIdx: 0 })
      setCase(12, { restM: [-1.4, 0.22, 0.88], normal: sideN, ids: [0, 0, 0, 0], carIdx: 4 })
      setCase(13, { restM: [-1.4, 0.22, 0.88], normal: sideN, ids: [0, 0, 0, 0], carIdx: 5 })
      setCase(14, { restM: [0.0, 1.35, 0.0], normal: roofN, ids: [0, 0, 0, 0], carIdx: 5 })
      setCase(15, { restM: [0.0, 1.35, 0.0], normal: roofN, ids: [0, 0, 0, 0], carIdx: 0 })
      setCase(16, { restM: [-1.4, 0.22, 0.88], normal: sideN, glass: true, ids: [0, 3, 0, 0], carIdx: 5 })
      setCase(17, { restM: [-1.4, 0.22, 0.88], normal: sideN, glass: true, ids: [0, 3, 0, 0], carIdx: 0 })
      setCase(18, { restM: [-1.4, 0.22, 0.88], normal: sideN, ids: [0, 0, 0, 0], carIdx: 6 })
      setCase(19, { restM: [-1.4, 0.22, 0.88], normal: sideN, ids: [0, 0, 0, 0], carIdx: 7 })
      // 20..21: Shutline & AO knobs
      setCase(20, { restM: [0.2, 0.75, 0.9], slope: 0.35, normal: sideN, ids: [0, 1, 0, 0], carIdx: 0 })
      setCase(21, { restM: [0.0, 0.85, 0.0], normal: sideN, ids: [0, 6, 0, 0], carIdx: 0 })
      // 22..25: Grime exclusions on plate & lamp
      setCase(22, { restM: [-1.4, 0.22, 0.88], normal: sideN, ids: [0, 5, 12, 0], carIdx: 5 })
      setCase(23, { restM: [-1.4, 0.22, 0.88], normal: sideN, ids: [0, 5, 12, 0], carIdx: 0 })
      setCase(24, { restM: [-1.4, 0.22, 0.88], normal: sideN, ids: [0, 2, 1, 0], carIdx: 5 })
      setCase(25, { restM: [-1.4, 0.22, 0.88], normal: sideN, ids: [0, 2, 1, 0], carIdx: 0 })
      // 26: Exterior mirror in alley (carIdx 1, skyCover=0.58)
      setCase(26, { restM: [0.5, 0.95, 1.0], normal: sideN, glass: true, ids: [0, 4, 0, 0], carIdx: 1 })

      const caseBuf = device.createBuffer({ size: caseData.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST })
      device.queue.writeBuffer(caseBuf, 0, caseData)

      const runWith = async ({
        sunInt = 1.0,
        envReflectGain = 1.0,
        shutlineDarken = 1.0,
        aoStrength = 1.0,
        withLamp = false,
        probeWeight = 1.0,
        probeSkyCover = 0.0,
        useAlleyCube = false,
      }) => {
        writeU(sunInt)
        writeHuskEnv(probeWeight, probeSkyCover)
        llU[4] = withLamp ? 1 : 0
        device.queue.writeBuffer(localLightsBuf, 0, ll)
        const kn = { ...defaultWorkbenchKnobs(), envReflectGain, shutlineDarken, aoStrength }
        device.queue.writeBuffer(knobsBuf, 0, packWorkbenchKnobs(kn))
        const bg0 = device.createBindGroup({
          layout: pipe.getBindGroupLayout(0),
          entries: [
            { binding: 0, resource: { buffer: uBuf } },
            { binding: 1, resource: whiteTex.createView() },
            { binding: 2, resource: linSamp },
            { binding: 3, resource: { buffer: tubeBuf } },
            { binding: 4, resource: { buffer: knobsBuf } },
            { binding: 5, resource: neutralNormTex.createView() },
            { binding: 8, resource: whiteTex.createView() },
            { binding: 15, resource: { buffer: poseBuf } },
            { binding: 16, resource: { buffer: matBuf } },
            { binding: 17, resource: whiteTex.createView() },
            { binding: 18, resource: whiteTex.createView() },
            { binding: 19, resource: whiteTex.createView() },
            { binding: 20, resource: nearSamp },
            { binding: 21, resource: { buffer: modelBuf } },
            { binding: 24, resource: { buffer: crashMetaBuf } },
          ],
        })
        const cube = useAlleyCube ? alleyCubeTex : openCubeTex
        const bg1 = device.createBindGroup({
          layout: pipe.getBindGroupLayout(1),
          entries: [
            { binding: 0, resource: { buffer: globalsBuf } },
            { binding: 1, resource: sunMapTex.createView({ dimension: '2d-array' }) },
            { binding: 2, resource: { buffer: localLightsBuf } },
            { binding: 3, resource: cube.createView({ dimension: 'cube' }) },
            { binding: 4, resource: linSamp },
            { binding: 5, resource: { buffer: skyShBuf } },
            { binding: 6, resource: { buffer: huskEnvBuf } },
            { binding: 7, resource: sceneTex.createView() },
            { binding: 8, resource: linSamp },
          ],
        })
        const bg2 = device.createBindGroup({
          layout: pipe.getBindGroupLayout(2),
          entries: [{ binding: 0, resource: { buffer: caseBuf } }],
        })
        const tex = device.createTexture({ size: [W, H], format: 'rgba32float', usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC })
        const rowBytes = Math.ceil((W * 16) / 256) * 256
        const readBuf = device.createBuffer({ size: rowBytes * H, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
        const enc = device.createCommandEncoder()
        const pass = enc.beginRenderPass({
          colorAttachments: [{ view: tex.createView(), loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 0] }],
        })
        pass.setPipeline(pipe)
        pass.setBindGroup(0, bg0)
        pass.setBindGroup(1, bg1)
        pass.setBindGroup(2, bg2)
        pass.draw(6, CASE_COUNT)
        pass.end()
        enc.copyTextureToBuffer({ texture: tex }, { buffer: readBuf, bytesPerRow: rowBytes }, [W, H])
        device.queue.submit([enc.finish()])
        await readBuf.mapAsync(GPUMapMode.READ)
        const arr = new Float32Array(readBuf.getMappedRange().slice(0))
        readBuf.unmap()
        const out = []
        for (let i = 0; i < CASE_COUNT; i++) {
          const off = (i * 2) * 4
          out.push([arr[off], arr[off + 1], arr[off + 2], arr[off + 3]])
        }
        return out
      }

      const shaded = await runWith({ sunInt: 0.0, envReflectGain: 1.0, withLamp: false, probeWeight: 1.0, probeSkyCover: 0.0 })
      const noProbe = await runWith({ sunInt: 0.0, envReflectGain: 1.0, withLamp: false, probeWeight: 0.0, probeSkyCover: 0.0 })
      // Real alley cubemap (dark walls + bright zenith strip):
      // - step2Baseline: carIdx 0 (skyCover=0, probeSkyCover=0) = Step 2 behavior (no double-darkening)
      // - atAlleyProbe:  carIdx 1 (skyCover=0.58) with probeSkyCover=0.58 (car IS at the alley probe!)
      const alleyCubeAtProbe = await runWith({ sunInt: 0.0, envReflectGain: 1.0, withLamp: false, probeWeight: 1.0, probeSkyCover: 0.58, useAlleyCube: true })
      const alleyCubeStep2 = await runWith({ sunInt: 0.0, envReflectGain: 1.0, withLamp: false, probeWeight: 1.0, probeSkyCover: 0.0, useAlleyCube: true })
      const sunOnly = await runWith({ sunInt: 2.0, envReflectGain: 0.0, withLamp: false })
      const lampOnly = await runWith({ sunInt: 0.0, envReflectGain: 0.0, withLamp: true })
      const neutralDay = await runWith({ sunInt: 1.0, envReflectGain: 1.0, shutlineDarken: 1.0, aoStrength: 1.0, withLamp: false })
      const shutHi = await runWith({ sunInt: 1.0, envReflectGain: 1.0, shutlineDarken: 2.5, aoStrength: 1.0, withLamp: false })
      const aoZero = await runWith({ sunInt: 0.0, envReflectGain: 1.0, shutlineDarken: 1.0, aoStrength: 0.0, withLamp: false })
      const aoHi = await runWith({ sunInt: 0.0, envReflectGain: 1.0, shutlineDarken: 1.0, aoStrength: 2.0, withLamp: false })
      return { shaded, noProbe, alleyCubeAtProbe, alleyCubeStep2, sunOnly, lampOnly, neutralDay, shutHi, aoZero, aoHi }
    })

    assert.ok(!gpu.compileErrors, `WGSL compile errors: ${JSON.stringify(gpu.compileErrors)}`)
    const lum = (c) => 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]

    // 1) Sky-cover directional IBL & LOD invariance (distant alley car with open-street probe)
    const lOpenSide = lum(gpu.shaded[0])
    const lAlleySide = lum(gpu.shaded[1])
    const lAlleySideL4 = lum(gpu.shaded[2])
    const lOpenRoof = lum(gpu.shaded[3])
    const lAlleyRoof = lum(gpu.shaded[4])
    const lTunnelRoof = lum(gpu.shaded[5])
    const lTunnelSide = lum(gpu.shaded[6])
    assert.ok(lAlleySide < lOpenSide * 0.72 && lAlleySide > lOpenSide * 0.35, `GPU alley side loses blocked horizon IBL (${lAlleySide.toFixed(4)} vs open ${lOpenSide.toFixed(4)})`)
    assert.ok(Math.abs(lAlleySideL4 - lAlleySide) < 1e-5, `GPU alley IBL invariant across LOD tier 0 vs 4 (${lAlleySideL4.toFixed(5)} vs ${lAlleySide.toFixed(5)})`)
    assert.ok(lAlleyRoof > lOpenRoof * 0.90, `GPU narrow alley roof preserves open overhead sky strip (${lAlleyRoof.toFixed(4)} vs open ${lOpenRoof.toFixed(4)})`)
    assert.ok(lTunnelRoof < lOpenRoof * 0.45 && lTunnelSide < lOpenSide * 0.40, `GPU tunnel attenuates both roof (${lTunnelRoof.toFixed(4)}) and side (${lTunnelSide.toFixed(4)}) IBL`)

    // 1b) Relative probe-cover correction on a real alley cubemap (dark walls + bright zenith strip):
    // Car AT the alley probe (carCover=0.58, probeCover=0.58) MUST match Step 2 baseline (carIdx 0, cover=0) on both body & mirror!
    const lAtProbeSide = lum(gpu.alleyCubeAtProbe[1])
    const lStep2AlleySide = lum(gpu.alleyCubeStep2[0])
    const lAtProbeMirror = lum(gpu.alleyCubeAtProbe[26])
    const lStep2AlleyMirror = lum(gpu.alleyCubeStep2[9])
    const lAtProbeRoof = lum(gpu.alleyCubeAtProbe[4])
    const lStep2AlleyRoof = lum(gpu.alleyCubeStep2[3])
    assert.ok(
      Math.abs(lAtProbeSide - lStep2AlleySide) < 1e-5,
      `GPU car at alley envProbe is NOT double-darkened on side (${lAtProbeSide.toFixed(5)} == Step2 ${lStep2AlleySide.toFixed(5)})`,
    )
    assert.ok(
      Math.abs(lAtProbeMirror - lStep2AlleyMirror) < 1e-5,
      `GPU exterior mirror at alley envProbe is NOT double-darkened (${lAtProbeMirror.toFixed(5)} == Step2 ${lStep2AlleyMirror.toFixed(5)})`,
    )
    assert.ok(
      Math.abs(lAtProbeRoof - lStep2AlleyRoof) < 1e-5 && lAtProbeRoof > lAtProbeSide * 2.0,
      `GPU car at alley envProbe preserves bright overhead strip (${lAtProbeRoof.toFixed(4)} > side ${lAtProbeSide.toFixed(4)})`,
    )
    // Car with NO active envProbe (probeWeight = 0) STILL receives full horizon attenuation
    assert.ok(
      lum(gpu.noProbe[1]) < lum(gpu.noProbe[0]) * 0.72,
      `GPU no-probe alley car still attenuates blocked horizon (${lum(gpu.noProbe[1]).toFixed(4)} vs open ${lum(gpu.noProbe[0]).toFixed(4)})`,
    )

    // 2) Isolation: direct sun, local streetlamp, and emissive headlamp untouched by skyCover
    assert.ok(Math.abs(lum(gpu.sunOnly[0]) - lum(gpu.sunOnly[6])) < 1e-5, `GPU direct sun untouched by tunnel skyCover (${lum(gpu.sunOnly[0]).toFixed(5)} == ${lum(gpu.sunOnly[6]).toFixed(5)})`)
    assert.ok(lum(gpu.lampOnly[0]) > 0.02 && Math.abs(lum(gpu.lampOnly[0]) - lum(gpu.lampOnly[6])) < 1e-5, `GPU local streetlamp untouched by tunnel skyCover (${lum(gpu.lampOnly[0]).toFixed(5)} == ${lum(gpu.lampOnly[6]).toFixed(5)})`)
    assert.ok(Math.abs(lum(gpu.sunOnly[7]) - lum(gpu.sunOnly[8])) < 1e-5, `GPU emissive headlamp untouched by tunnel skyCover (${lum(gpu.sunOnly[7]).toFixed(5)} == ${lum(gpu.sunOnly[8]).toFixed(5)})`)

    // 3) Exterior mirror far from open-street probe in tunnel attenuates IBL consistently
    assert.ok(lum(gpu.shaded[10]) < lum(gpu.shaded[9]) * 0.40, `GPU exterior mirror in tunnel (open probe) attenuates IBL (${lum(gpu.shaded[10]).toFixed(4)} vs open ${lum(gpu.shaded[9]).toFixed(4)})`)

    // 4) Body-locked road grime
    const lCleanSill = lum(gpu.neutralDay[11])
    const lSubtleSill = lum(gpu.neutralDay[12])
    const lHeavySill = lum(gpu.neutralDay[13])
    assert.ok(lSubtleSill < lCleanSill - 0.01 && lHeavySill < lSubtleSill - 0.03, `GPU lower sill grime scales smoothly (clean ${lCleanSill.toFixed(4)} > default ${lSubtleSill.toFixed(4)} > heavy ${lHeavySill.toFixed(4)})`)
    assert.ok(Math.abs(lum(gpu.neutralDay[14]) - lum(gpu.neutralDay[15])) < 1e-5, `GPU roof stays 100% clean even at grime=0.85`)
    assert.ok(Math.abs(lum(gpu.neutralDay[16]) - lum(gpu.neutralDay[17])) < 1e-5, `GPU glass stays 100% grime-free even at low height`)
    assert.ok(Math.abs(lum(gpu.neutralDay[22]) - lum(gpu.neutralDay[23])) < 1e-5, `GPU license plate stays 100% grime-free`)
    assert.ok(Math.abs(lum(gpu.neutralDay[24]) - lum(gpu.neutralDay[25])) < 1e-5, `GPU headlamp stays 100% grime-free`)
    assert.ok(gpu.neutralDay[18][0] < gpu.neutralDay[19][0] - 0.015, `GPU grime layers cleanly over HuskPaintOverride custom red paint`)

    // 5) Workbench shutlineDarken & aoStrength knobs
    const lShutNeutral = lum(gpu.neutralDay[20])
    const lShutHi = lum(gpu.shutHi[20])
    const lFlatNeutral = lum(gpu.neutralDay[15])
    const lFlatShutHi = lum(gpu.shutHi[15])
    const lFlatRedNeutral = lum(gpu.neutralDay[19])
    const lFlatRedShutHi = lum(gpu.shutHi[19])
    assert.ok(lShutHi < lShutNeutral * 0.65, `GPU shutlineDarken=2.5 darkens panel seam/bevel (${lShutHi.toFixed(4)} vs neutral ${lShutNeutral.toFixed(4)})`)
    assert.ok(Math.abs(lFlatShutHi - lFlatNeutral) < 0.005, `GPU shutlineDarken=2.5 leaves flat light mid-panel untouched (${lFlatShutHi.toFixed(4)} vs ${lFlatNeutral.toFixed(4)})`)
    assert.ok(Math.abs(lFlatRedShutHi - lFlatRedNeutral) < 0.002, `GPU shutlineDarken=2.5 leaves flat dark-red painted panel untouched (${lFlatRedShutHi.toFixed(4)} vs ${lFlatRedNeutral.toFixed(4)})`)
    const lCabinNeutral = lum(gpu.shaded[21])
    const lCabinAoZero = lum(gpu.aoZero[21])
    const lCabinAoHi = lum(gpu.aoHi[21])
    assert.ok(lCabinAoZero > lCabinNeutral * 1.10 && lCabinAoHi < lCabinNeutral * 0.90, `GPU aoStrength scales occlusion cleanly (ao=0: ${lCabinAoZero.toFixed(4)} > ao=1: ${lCabinNeutral.toFixed(4)} > ao=2: ${lCabinAoHi.toFixed(4)})`)

    ok('Dawn WebGPU fragment readback executed unmodified SCULPTED_CAR_COLOR_WGSL (27/27 cases, incl. alley envProbe zero double-darkening)')
    await finish('vehicle-sky-cover-grime-gpu')
  } catch (err) {
    console.error('vehicle-sky-cover-grime GPU test error:', err)
    await finish('vehicle-sky-cover-grime-gpu', 1, 'failed')
  }
}

console.log('vehicle-sky-cover-grime ok')
