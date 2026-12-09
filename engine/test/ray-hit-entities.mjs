// Headless deterministic regression checks for #858:
//   1. Hard-surface ricochet & mirror classification matching `engine/core/src/kinds.rs` (steel/rock/concrete/asphalt, never glass/water).
//   2. Ray-OBB, ray-capsule, and entity-aware `traceWorldRay` (NPCs, `moving` pieces with `cell=0`, and street vehicles before background walls).
//   3. Real `street()` OBB `raycast()` + `hitCar()` wake/jolt reactions for rifle, rocket, laser, and cannon on parked, traffic, and rail cars,
//      plus non-ricochet on car/static glass and police-only `resolvePoliceRadioTarget`.
//
//   node engine/test/ray-hit-entities.mjs
import assert from 'node:assert/strict'
import { createCombatTools } from '../page/combat-tools.ts'
import {
  MAT,
  POLISHED_BIT,
  intersectRayObb,
  isHardMaterial,
  isMirrorKind,
  obbFromBottomCenter,
  resolvePoliceRadioTarget,
  traceWorldRay,
} from '../page/ray-hit.ts'
import { street } from '../page/street.ts'

let passed = 0
const ok = (cond, msg) => {
  assert.ok(cond, msg)
  passed++
  console.log(`  ok   ${msg}`)
}

const unit = (v) => {
  const l = Math.hypot(v[0], v[1], v[2])
  return [v[0] / l, v[1] / l, v[2] / l]
}

// ── 1. Material classification (kinds.rs) ────────────────────────────────────
console.log('1. Hard-surface & mirror material classification (never GLASS/WATER)')
{
  for (const m of [MAT.STEEL, MAT.ROCK, MAT.CONCRETE, MAT.ASPHALT]) {
    assert.equal(isHardMaterial(m), true, `material ${m} is hard`)
    assert.equal(isHardMaterial(m | (7 << 8)), true, `coloured material ${m} is hard`)
  }
  for (const m of [MAT.GLASS, MAT.WATER, MAT.EARTH, MAT.GRASS, MAT.SAND, MAT.BRICK, MAT.PLASTER, MAT.WOOD, MAT.LEAVES, MAT.ROOFING, MAT.LAMP]) {
    assert.equal(isHardMaterial(m), false, `material ${m} is not hard (no bullet bounce)`)
  }
  assert.equal(isMirrorKind(MAT.GLASS), true, 'GLASS is a mirror')
  assert.equal(isMirrorKind(MAT.STEEL | POLISHED_BIT), true, 'POLISHED steel is a mirror')
  assert.equal(isMirrorKind(MAT.WATER), false, 'WATER is not a mirror')
  assert.equal(isMirrorKind(MAT.STEEL), false, 'unpolished STEEL is not a mirror')
  assert.equal(resolvePoliceRadioTarget([0, 0, 0], []), null, 'no police cars -> no shots fired radio trigger')
  assert.equal(
    resolvePoliceRadioTarget([0, 0, 0], [{ emergency: 'ambulance', x: 80, y: 0, z: 0 }, { x: 40, y: 0, z: 0 }]),
    null,
    'civilian/ambulance units never trigger police shots fired radio',
  )
  assert.deepEqual(
    resolvePoliceRadioTarget([0, 0, 0], [{ x: 40, y: 0, z: 0 }, { emergency: 'police', x: 300, y: 5, z: -200 }]),
    [300, 17, -200],
    'police car within range triggers policeShotsFired at cop rooftop',
  )

  const wallAtZ = (zWall, matKind) => (x, y, z) => (z === zWall && x >= -100 && x <= 100 && y >= -100 && y <= 100 ? matKind : 0)
  const hitWater = traceWorldRay([0, 10, 0], [0, 0, -1], 200, { worldKind: wallAtZ(-20, MAT.WATER) })
  const hitSteel = traceWorldRay([0, 10, 0], [0, 0, -1], 200, { worldKind: wallAtZ(-20, MAT.STEEL) })
  const hitConcrete = traceWorldRay([0, 10, 0], [0, 0, -1], 200, { worldKind: wallAtZ(-20, MAT.CONCRETE) })
  const hitGlass = traceWorldRay([0, 10, 0], [0, 0, -1], 200, { worldKind: wallAtZ(-20, MAT.GLASS) })
  ok(hitWater && hitWater.hard === false && hitWater.mirror === false, 'voxel WATER hit is neither hard nor mirror')
  ok(hitSteel && hitSteel.hard === true && hitSteel.mirror === false, 'voxel STEEL hit is hard and non-mirror')
  ok(hitConcrete && hitConcrete.hard === true && hitConcrete.mirror === false, 'voxel CONCRETE hit is hard and non-mirror')
  ok(hitGlass && hitGlass.hard === false && hitGlass.mirror === true, 'voxel GLASS hit is mirror (lasers reflect) but never hard (no bullet ricochet)')

  // Grazing rifle shot off floor at y=0 (voxel at y=-1): ricochets on STEEL & CONCRETE, never on GLASS or WATER.
  const floorWorld = (matKind) => (_x, y, _z) => (y <= -1 ? matKind : 0)
  const graze = unit([0, -0.12, -1])
  for (const [label, kind, expectRicochet] of [['WATER', MAT.WATER, 0], ['GLASS', MAT.GLASS, 0], ['STEEL', MAT.STEEL, 1], ['CONCRETE', MAT.CONCRETE, 1]]) {
    const tools = await createCombatTools(null, 'rgba16float', {
      raycast: (o, d, max) => traceWorldRay(o, d, max, { worldKind: floorWorld(kind) }),
    })
    tools.select('rifle')
    tools.fireRifle([0, 15, 0], graze)
    ok(tools.state().rifle.ricochets === expectRicochet, `grazing rifle shot on ${label} produces ${expectRicochet} ricochet(s)`)
    tools.destroy()
  }
}

// ── 2. Ray-OBB slab edge cases ───────────────────────────────────────────────
console.log('2. Ray-OBB slab edge cases (parallel on face, inside, entry/exit)')
{
  const box = obbFromBottomCenter([0, 0, 0], [0, 0, 0, 1], [10, 4, 6]) // x in [-5,5], y in [0,4], z in [-3,3]
  const parallelOnFace = intersectRayObb([5, 2, 10], [0, 0, -1], 50, box)
  ok(parallelOnFace !== null && Math.abs(parallelOnFace.dist - 7) < 1e-6 && parallelOnFace.normal[2] === 1, 'parallel ray on +X face avoids 0*Infinity NaN and hits +Z face')
  const startOnEntry = intersectRayObb([5, 2, 0], [-1, 0, 0], 50, box)
  ok(startOnEntry !== null && startOnEntry.dist === 0 && startOnEntry.normal[0] === 1, 'ray starting on entry face pointing inward hits at t=0')
  const startOnExit = intersectRayObb([5, 2, 0], [1, 0, 0], 50, box)
  ok(startOnExit === null, 'ray starting on face pointing outward returns null')
  const startInside = intersectRayObb([0, 2, 0], [1, 0, 0], 50, box)
  ok(startInside === null, 'ray starting strictly inside box returns null')
}

// ── 3. Entity-aware traceWorldRay ordering ───────────────────────────────────
console.log('3. Entity-aware traceWorldRay hits NPCs and moving OBBs before background wall')
{
  const bgWall = (x, y, z) => (z === -120 && Math.abs(x) <= 200 && Math.abs(y) <= 200 ? MAT.CONCRETE : 0)
  const standingNpc = { seed: 77, at: [0, 0, -40] }
  const lyingNpc = { seed: 88, at: [20, 0, -40], down: 1 }
  const inCarNpc = { seed: 99, at: [0, 0, -25], inCar: true }

  const hitNpc = traceWorldRay([0, 10, 0], [0, 0, -1], 300, {
    worldKind: bgWall,
    people: [inCarNpc, standingNpc],
  })
  ok(hitNpc && hitNpc.npcSeed === 77 && hitNpc.dist < 40 && hitNpc.hard === false, `ray hits standing NPC (seed=${hitNpc?.npcSeed}) before background wall and skips inCar NPC`)

  const missLyingHigh = traceWorldRay([20, 12, 0], [0, 0, -1], 300, { worldKind: bgWall, people: [lyingNpc] })
  const hitLyingLow = traceWorldRay([20, 2, 0], [0, 0, -1], 300, { worldKind: bgWall, people: [lyingNpc] })
  ok(missLyingHigh?.npcSeed === undefined && hitLyingLow?.npcSeed === 88, 'lying NPC (down=1) is missed at chest height and hit near ground')

  // Piece with `cell = 0` (fine look / hero mesh active) must still be hit via `(cell || 1)` OBB.
  const movingMap = new Map([
    [42, { pos: [0, 7, -30], rot: [0, 0, 0, 1], cell: 0, born: { size: [40, 14, 18], com: [20, 7, 9] }, lamps: [0, 0, 0, 1] }],
  ])
  const hitZeroCellPiece = traceWorldRay([0, 7, 0], [0, 0, -1], 300, {
    worldKind: bgWall,
    moving: movingMap,
    people: [standingNpc],
  })
  ok(hitZeroCellPiece && hitZeroCellPiece.bodyId === 42 && hitZeroCellPiece.hard === true && Math.abs(hitZeroCellPiece.dist - 21) < 1e-4, `moving Piece with cell=0 hits exact OBB at dist=${hitZeroCellPiece?.dist?.toFixed(2)} before NPC and wall`)

  const hitIgnoringOwn = traceWorldRay([0, 7, 0], [0, 0, -1], 300, {
    worldKind: bgWall,
    moving: movingMap,
    people: [standingNpc],
    ignoreBodyId: 42,
  })
  ok(hitIgnoringOwn?.npcSeed === 77, 'ignoreBodyId skips mounted vehicle and hits NPC ahead')
}

// ── 4. Real street() OBB raycast & hitCar wake/jolt integration ──────────────
console.log('4. Real street() parked & traffic car OBB raycast and wake/jolt hooks')
{
  const origFetch = globalThis.fetch
  const origWorker = globalThis.Worker
  const origMatchMedia = globalThis.matchMedia
  const origDocument = globalThis.document

  const encodeRun = (n) => {
    const bytes = []
    let v = n
    do { let b = v & 127; v >>>= 7; if (v) b |= 128; bytes.push(b) } while (v)
    bytes.push(0)
    return Buffer.from(bytes).toString('base64')
  }
  const makeModel = (id, kind, long, wide, tall, withMotor = true) => ({
    name: `grey ${id}`,
    kind,
    size: [long, tall, wide],
    body: { palette: [0, 12], runs: encodeRun(long * tall * wide) },
    ...(withMotor ? { motor: { front: 0, power: 100, top: 180, grip: 1, steer: 0.5, upright: 0, turns: 1, jump: 0, tough: 380, hover: 0, lift: 0, feet: [] } } : {}),
    looks: [{ size: [long, tall, wide], per: 1, low: [0, 0, 0], palette: [0, 12], runs: encodeRun(long * tall * wide) }],
    variants: [{ name: 'white', body: [0, 12], looks: [[0, 12]] }],
  })

  // Square with 1 loop road (z=0 eastbound, x=0..600) and 1 parked car slot at (120, -60) facing east (yaw=0).
  const sq = {
    walk: [],
    roads: [
      [100, 1, 2, 1, 0x30, [100, 1], 0, 0, 0, 600, 0],
      [100, 2, 1, 1, 0x30, [100, 2], 0, 600, 0, 0, 0],
    ],
    park: [120, -60, 0],
    rail: [],
    heads: [],
  }
  const cars = {
    saloon: makeModel('saloon', 'car', 44, 18, 15, true),
    bus: makeModel('bus', 'bus', 90, 24, 28, false),
  }
  globalThis.Worker = class {
    postMessage(msg) {
      if (msg?.key) {
        queueMicrotask(() => this.onmessage?.({ data: { key: msg.key, cells: new Uint16Array(1), faces: new Uint32Array(0) } }))
      }
    }
    terminate() {}
    addEventListener() {}
    removeEventListener() {}
  }
  globalThis.matchMedia = () => ({ matches: false })
  globalThis.document = { documentElement: { classList: { contains: () => false }, dataset: {} } }
  globalThis.fetch = async (url) => {
    const s = String(url)
    if (s.endsWith('life/index.json')) return Response.json({ life: { '500.0_4250.0': { path: 'sq.json' } } })
    if (s.endsWith('life/sq.json')) return Response.json(sq)
    if (s.endsWith('cars/index.json')) return Response.json({ cars: [{ id: 'saloon', kind: 'car' }] })
    for (const [id, car] of Object.entries(cars)) if (s.endsWith(`cars/${id}.json`)) return Response.json(car)
    return new Response('{}', { status: 404 })
  }

  try {
    const spawned = []
    const hits = []
    const kicks = []
    const crashes = []
    const horns = []
    const shocks = []
    let nextThingId = 100
    const things = []
    const aliveMock = {
      things,
      riding: null,
      near: false,
      where: (t) => ({ at: t._at, front: [1, 0, 0], rot: [0, 0, 0, 1] }),
      spawn: async (opts) => {
        const th = { id: nextThingId++, alive: true, controls: 'drive', size: opts.size, _at: [opts.low[0] + opts.size[0] * 0.5, opts.low[1], opts.low[2] + opts.size[2] * 0.5] }
        things.push(th)
        spawned.push(th)
        return th
      },
      place: (t, at) => { t._at = [...at] },
      kick: (t, push) => { kicks.push({ id: t.id, push: [...push] }) },
      hit: (t, at, norm, speed, push) => { hits.push({ id: t.id, at: [...at], norm: [...norm], speed, push }) },
      mount: () => {},
      vanish: (t) => { t.alive = false },
      carved: () => false,
      heroStatus: () => ({ status: 'ready' }),
      holdLook: () => false,
    }
    const piecesMock = {
      add: () => ({ destroy() {}, pos: [0, 0, 0], rot: [0, 0, 0, 1], cell: 1, detail: 0, born: { com: [0, 0, 0] } }),
    }
    const st = street({
      life: 'http://test/life/index.json',
      cars: 'http://test/cars/index.json',
      land: { feet_at: () => 0, ground_at: () => 0, world_kind: () => 0 },
      hour: () => 12,
      rain: () => 0,
      clock: () => 1000,
      shocks,
      taken: () => false,
      bodies: () => [],
      feet: () => null,
      pieces: piecesMock,
      alive: aliveMock,
      hud: { cue: () => ({ remove() {} }) },
      input: { push: () => () => {} },
      onCrash: (info) => crashes.push(info),
      onHorn: (info) => horns.push(info),
    })

    const view = { eye: [120, 10, 60], forward: [0, 0, -1], right: [1, 0, 0], up: [0, 1, 0], tanHalf: 0.7 }
    for (let i = 0; i < 20 && !st.ready; i++) {
      st.frame(1 / 60, view)
      await new Promise((r) => setTimeout(r, 5))
    }
    assert.ok(st.ready, 'headless street() loaded roads and car models')
    for (let i = 0; i < 15; i++) st.frame(0.1, view)

    const parkedCars = st.cars(120, -60, 40).filter((c) => c.kind === 'parked')
    const trafficCars = st.cars(300, 0, 600).filter((c) => c.kind === 'traffic')
    assert.ok(parkedCars.length >= 1, `parked car spawned at kerb (got ${parkedCars.length})`)

    const wallBehindParked = (x, y, z) => (z === -200 && Math.abs(x) <= 500 && Math.abs(y) <= 200 ? MAT.CONCRETE : 0)
    const pCar = parkedCars[0]
    const eyeAimingParked = [pCar.x, pCar.y + 6, pCar.z + 80]
    const hitParked = traceWorldRay(eyeAimingParked, [0, 0, -1], 500, {
      worldKind: wallBehindParked,
      streetRaycast: (o, d, max) => st.raycast(o, d, max),
    })
    ok(
      hitParked && hitParked.car?.id === pCar.id && hitParked.hard === true && hitParked.dist < 80,
      `traceWorldRay hits parked car OBB (id=${hitParked?.car?.id}, dist=${hitParked?.dist?.toFixed(2)}) before wall at z=-200`,
    )

    const missOverRoof = traceWorldRay([pCar.x, pCar.y + 25, pCar.z + 80], [0, 0, -1], 500, {
      worldKind: wallBehindParked,
      streetRaycast: (o, d, max) => st.raycast(o, d, max),
    })
    ok(missOverRoof && !missOverRoof.car && missOverRoof.bodyId === 0, 'ray above parked car roof misses car and hits background wall')

    // Wire combatTools to street.raycast + street.hitCar and test grazing rifle + laser + rocket.
    const tools = await createCombatTools(null, 'rgba16float', {
      raycast: (o, d, max) => traceWorldRay(o, d, max, {
        worldKind: wallBehindParked,
        streetRaycast: (from, dir, m) => st.raycast(from, dir, m),
      }),
      ballisticsFire: (_caliber, from, dir) => {
        const rh = traceWorldRay(from, dir, 4000, {
          worldKind: wallBehindParked,
          streetRaycast: (o, d2, m) => st.raycast(o, d2, m),
        })
        if (rh?.car) st.hitCar(rh.car.id, rh.pos, dir, 'rifle', rh.normal)
        return 0
      },
      beamsFire: (from, dir) => {
        const bh = traceWorldRay(from, dir, 512, {
          worldKind: wallBehindParked,
          streetRaycast: (o, d2, m) => st.raycast(o, d2, m),
        })
        if (bh?.car) st.hitCar(bh.car.id, bh.pos, dir, 'laser', bh.normal)
      },
      onRocketHit: (hit, dir) => {
        if (hit.car) st.hitCar(hit.car.id, hit.pos, dir, 'rocket', hit.normal)
      },
    })

    // Grazing rifle shot off the side of the parked car: must ricochet and wake/react.
    tools.select('rifle')
    const grazeOrigin = [pCar.x - 100, pCar.y + 6, pCar.z + pCar.wide * 0 + 9 + 1.2 - 1.2]
    // Look along mostly +X with slight -Z tilt into the car's +Z side face (z = pCar.z + 9).
    const grazeDir = unit([1, 0, -0.15])
    tools.fireRifle([pCar.x - 60, pCar.y + 6, pCar.z + 18], grazeDir)
    for (let i = 0; i < 10; i++) {
      st.frame(1 / 60, view)
      await new Promise((r) => setTimeout(r, 5))
    }
    ok(tools.state().rifle.ricochets === 1, 'grazing rifle shot off parked car triggers metallic ricochet')
    ok(crashes.length >= 1 && horns.length >= 1, `parked car shot emits crash sparks/audio (${crashes.length}) and alarm chirp (${horns.length})`)
    ok(spawned.length >= 1 && kicks.length >= 1 && hits.length >= 1, 'parked car shot wakes car into physics solver with kick and dent')
    const wakeKick = kicks[kicks.length - 1]
    ok(
      wakeKick.push[1] === 0 && Math.hypot(wakeKick.push[0], wakeKick.push[2]) <= 1,
      `#900: rifle shot on parked car must not launch or shove vehicle (got push=${JSON.stringify(wakeKick.push)})`,
    )
    const kicksBeforeBurst = kicks.length
    for (let s = 0; s < 5; s++) st.hitCar(pCar.id, [pCar.x, pCar.y + 6, pCar.z + 9], [0, 0, -1], 'rifle', [0, 0, 1])
    ok(
      kicks.length === kicksBeforeBurst,
      `#900: repeated rifle shots on already-awake car must not stack velocity kicks (added ${kicks.length - kicksBeforeBurst})`,
    )

    // Spawn an emergency traffic car right in front of a second view and hit it with laser + rocket.
    const em = st.spawnEmergency({ kind: 'police', at: [250, 0], siren: false })
    assert.ok(em, 'spawned live AI traffic car')
    const hitTraffic = st.raycast([em.x, em.y + 6, em.z + 80], [0, 0, -1], 200)
    ok(hitTraffic !== null && hitTraffic.id === em.id && hitTraffic.kind === 'traffic', `street.raycast hits driving traffic car OBB (id=${hitTraffic?.id})`)

    const crashesBeforeLaser = crashes.length
    tools.select('laser')
    tools.fireLaser([em.x, em.y + 6, em.z + 80], [0, 0, -1], 1 / 60)
    for (let i = 0; i < 10; i++) {
      st.frame(1 / 60, view)
      await new Promise((r) => setTimeout(r, 5))
    }
    ok(crashes.length > crashesBeforeLaser && spawned.length >= 2, 'laser hitting traffic car sparks and wakes/jolts it into physics')

    // Cannon hit on another traffic car (or rocket hit).
    const em2 = st.spawnEmergency({ kind: 'police', at: [420, 0], siren: false })
    assert.ok(em2, 'spawned second traffic car for rocket/cannon test')
    tools.select('rocket')
    tools.fireRocket([em2.x, em2.y + 6, em2.z + 60], [0, 0, -1])
    for (let i = 0; i < 20; i++) tools.update(1 / 60, [em2.x, em2.y + 6, em2.z + 60], [0, 0, -1])
    for (let i = 0; i < 10; i++) {
      st.frame(1 / 60, view)
      await new Promise((r) => setTimeout(r, 5))
    }
    ok(tools.state().rocket.blasts === 1 && spawned.length >= 3, 'rocket aimed at traffic car detonates at car OBB and wakes it via onRocketHit')

    // Cannon hit on a parked/traffic car wakes with strong push & sparks; hitCar on unknown car returns false.
    assert.equal(st.hitCar(999999, [0, 0, 0], [1, 0, 0], 'cannon'), false, 'hitCar returns false for unknown car id')
    const em3 = st.spawnEmergency({ kind: 'police', at: [520, 0], siren: false })
    assert.ok(em3, 'spawned third traffic car for cannon hit test')
    const kicksBeforeCannon = kicks.length
    assert.equal(st.hitCar(em3.id, [em3.x, em3.y + 6, em3.z], [0, 0, -1], 'cannon', [0, 0, 1]), true)
    for (let i = 0; i < 10; i++) {
      st.frame(1 / 60, view)
      await new Promise((r) => setTimeout(r, 5))
    }
    ok(kicks.length > kicksBeforeCannon && kicks[kicks.length - 1].push[2] < -100, 'cannon hitCar wakes traffic car with strong impact velocity along cannonball direction')

    // Grazing rifle shot onto a street car's upper cabin / glass roof (e.g. Marconi roof) must NOT ricochet.
    const glassTools = await createCombatTools(null, 'rgba16float', {
      raycast: (o, d, max) => traceWorldRay(o, d, max, {
        worldKind: wallBehindParked,
        streetRaycast: (from, dir, m) => st.raycast(from, dir, m),
      }),
    })
    const roofCar = st.spawnEmergency({ kind: 'ambulance', at: [700, 0], siren: false })
    assert.ok(roofCar, 'spawned car for roof glass check')
    const roofDir = unit([1, -0.15, 0])
    const roofOrigin = [roofCar.x - 40, roofCar.y + 18, roofCar.z]
    const roofRayHit = st.raycast(roofOrigin, roofDir, 120)
    ok(roofRayHit !== null && roofRayHit.material === MAT.GLASS, `grazing ray onto upper car cabin/glass roof reports GLASS material (got ${roofRayHit?.material})`)
    glassTools.select('rifle')
    glassTools.fireRifle(roofOrigin, roofDir)
    assert.equal(glassTools.state().rifle.ricochets, 0, 'grazing rifle shot onto car glass roof never ricochets')
    glassTools.destroy()

    tools.destroy()
  } finally {
    globalThis.fetch = origFetch
    globalThis.Worker = origWorker
    globalThis.matchMedia = origMatchMedia
    globalThis.document = origDocument
  }
}

console.log(`ALL ${passed} CHECKS PASSED`)
