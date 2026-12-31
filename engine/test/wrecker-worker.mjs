// Wrecking-ball rig Wasm FFI & worker bridge check (#2541 Slice 3), driven in Node against the real
// compiled `core.wasm` and `page/mover.ts` worker:
//
//   1. Non-boardable attachment spawns (`spawnAttachment`) emit `BORN` words and `attachment: { handle, id }`
//      without setting `Answer.spawned`, keeping boom and ball out of the normal living spawn/seat reply queue.
//   2. `wreckerAssemble` rejects bad/duplicate/negative/wrong-archetype IDs, invalid handles, and non-finite specs
//      with zero leaked joints.
//   3. Valid `wreckerAssemble` maps a page handle to `(hinge, rope)`, streams moving world-space rope anchors
//      through `wreckerSlew` + `tick`, and cleanly stops via `wreckerStop`.
//   4. `wreckerRemove` dismantles joints (and optionally vanishes bodies with flushed `BROKE` records) and turns
//      the page handle stale.
//   5. World reset (`forget`) clears the handle map, rejects stale handles cleanly, and allows fresh reuse.
//
//   node engine/test/wrecker-worker.mjs
import { readFile } from 'node:fs/promises'
import { read as readTold } from '../page/told.ts'

const failures = []
const check = (ok, what) => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`)
  if (!ok) failures.push(what)
}
const unhandled = []
process.on('unhandledRejection', (reason) => { unhandled.push(String(reason?.message ?? reason)) })

const here = new URL('..', import.meta.url).pathname
const STEEL = 12
const ASPHALT = 6
const GLASS = 9
const LAMP = 13

const dist3 = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2])
const distXZ = (a, b) => Math.hypot(a[0] - b[0], a[2] - b[2])

/** Flat solid asphalt pad under the test rig (`y = 2398..2400`). */
function floorEdit() {
  const rows = []
  for (let y = 2398; y <= 2400; y++) {
    for (let z = 4010; z <= 4120; z++) {
      rows.push(730, 860, y, z, ASPHALT)
    }
  }
  return new Int32Array([1, rows.length / 5, ...rows])
}

/** Four-wheel steel chassis (`42 x 10 x 18`), matching `bodies/living/tests.rs::car`. */
function chassisFixture() {
  const size = [42, 10, 18]
  const cells = new Int32Array(size[0] * size[1] * size[2])
  const set = (x, y, z, k) => { cells[x + size[0] * (z + size[2] * y)] = k }
  for (let y = 2; y < 10; y++) {
    for (let z = 1; z < 17; z++) {
      for (let x = 0; x < 42; x++) {
        const cabin = y >= 6
        if (cabin && (x < 10 || x >= 31)) continue
        const [x0, x1, y0, y1] = cabin ? [10, 30, 6, 9] : [0, 41, 2, 5]
        if (x === x0 || x === x1 || z === 1 || z === 16 || y === y0 || y === y1) {
          set(x, y, z, cabin && y > 6 && y < 9 ? GLASS : STEEL)
        }
      }
    }
  }
  for (const z of [3, 4, 13, 14]) for (const y of [3, 4]) set(41, y, z, LAMP)
  for (const x0 of [4, 32]) {
    for (const z of [0, 17]) {
      for (let x = x0; x < x0 + 6; x++) {
        for (let y = 0; y < 6; y++) {
          if (!((x === x0 || x === x0 + 5) && (y === 0 || y === 5))) set(x, y, z, STEEL)
        }
      }
    }
  }
  const motor = new Float32Array([
    0, 1.3, 60, 200, 0.55, 0, 0, 0, 0, 0, 120,
    7, 3, 1, 6, 0, 1,
    7, 3, 17, 6, 0, 1,
    35, 3, 1, 6, 1, 0,
    35, 3, 17, 6, 1, 0,
    0, 1,
  ])
  const mass = { mass: 30_000, com: [21, 3, 9] }
  return { cells, size, low: [760, 2403, 4055], motor, mass }
}

/** L-shaped steel crane jib clear above the chassis roof (`40 x 32 x 2`). */
function boomFixture() {
  const size = [40, 32, 2]
  const cells = new Int32Array(size[0] * size[1] * size[2])
  const set = (x, y, z) => { cells[x + size[0] * (z + size[2] * y)] = STEEL }
  for (let y = 0; y < 30; y++) for (let z = 0; z < 2; z++) for (let x = 1; x < 3; x++) set(x, y, z)
  for (let y = 30; y < 32; y++) for (let z = 0; z < 2; z++) for (let x = 0; x < 40; x++) set(x, y, z)
  return { cells, size, low: [779, 2415, 4063] }
}

/** Solid voxel steel sphere of radius 4 cells (`9 x 9 x 9`, 257 solid cells). */
function ballFixture() {
  const r = 4, side = r * 2 + 1
  const size = [side, side, side]
  const cells = new Int32Array(side * side * side)
  for (let y = 0; y < side; y++) {
    const dy = y - r
    for (let z = 0; z < side; z++) {
      const dz = z - r
      for (let x = 0; x < side; x++) {
        const dx = x - r
        if (dx * dx + dy * dy + dz * dz <= r * r) cells[x + side * (z + side * y)] = STEEL
      }
    }
  }
  return { cells, size, low: [812, 2406, 4059] }
}

const RIG_ANCHORS = {
  hingePivot: [781.0, 2415.0, 4063.5],
  boomTip: [816.5, 2445.0, 4063.5],
  ballAnchor: [816.5, 2415.0, 4063.5],
  ropeLen: 30.0,
}

const realFetch = globalThis.fetch
const realInstantiate = WebAssembly.instantiateStreaming

try {
  const wasmBytes = await readFile(here + 'page/core.wasm')
  const module = await WebAssembly.compile(wasmBytes)
  const { exports: core } = new WebAssembly.Instance(module, {})

  const posted = []
  const fakeSelf = {
    onmessage: null,
    addEventListener() {},
    postMessage(msg) { posted.push(msg) },
    close() {},
  }
  globalThis.fetch = () => Promise.resolve(new Response(new Uint8Array(0)))
  WebAssembly.instantiateStreaming = async () => ({ instance: { exports: core } })
  globalThis.self = fakeSelf
  await import('../page/mover.ts')

  const sendOnly = async (data) => {
    fakeSelf.onmessage({ data })
    // Drain worker FIFO queue with a short flush barrier when needed by caller.
    await new Promise((r) => setTimeout(r, 15))
  }
  const ask = async (data) => {
    const from = posted.length
    fakeSelf.onmessage({ data })
    for (let i = 0; i < 400; i++) {
      const answer = posted.slice(from).find((m) => m && 'words' in m)
      if (answer) return answer
      await new Promise((r) => setTimeout(r, 5))
    }
    throw new Error(`mover never answered ${Object.keys(data).join(', ')}`)
  }

  const spawnRigBodies = async (boomHandle, ballHandle) => {
    await ask({ edit: floorEdit(), after: -1, tick: 0 })
    const c = chassisFixture()
    const chassisAns = await ask({ spawn: { cells: c.cells, size: c.size, low: c.low, motor: c.motor, mass: c.mass } })
    const b = boomFixture()
    const boomAns = await ask({ spawnAttachment: { handle: boomHandle, cells: b.cells, size: b.size, low: b.low } })
    const s = ballFixture()
    const ballAns = await ask({ spawnAttachment: { handle: ballHandle, cells: s.cells, size: s.size, low: s.low } })
    return { chassisAns, boomAns, ballAns }
  }

  // ── 1. Non-boardable attachment spawn queue isolation ──
  console.log('1. spawnAttachment stays out of the normal living spawn/seat reply queue')
  const { chassisAns, boomAns, ballAns } = await spawnRigBodies(101, 102)
  const chassisId = chassisAns.spawned
  const boomId = boomAns.attachment?.id ?? 0
  const ballId = ballAns.attachment?.id ?? 0

  check(chassisId > 0 && chassisAns.attachment === undefined, `chassis spawned via normal queue (id=${chassisId})`)
  check(
    boomAns.attachment?.handle === 101 && boomId > 0 && boomAns.spawned === undefined && boomAns.figure === undefined && boomAns.ragdoll === undefined,
    `boom spawned via attachment channel without setting spawned/figure/ragdoll (id=${boomId})`,
  )
  check(
    ballAns.attachment?.handle === 102 && ballId > 0 && ballAns.spawned === undefined && ballAns.figure === undefined && ballAns.ragdoll === undefined,
    `ball spawned via attachment channel without setting spawned/figure/ragdoll (id=${ballId})`,
  )
  check(
    new Set([chassisId, boomId, ballId]).size === 3,
    `all three body IDs are distinct (${chassisId}, ${boomId}, ${ballId})`,
  )
  const boomBorn = readTold(boomAns.words).born.some((b) => b.id === boomId)
  const ballBorn = readTold(ballAns.words).born.some((b) => b.id === ballId)
  check(boomBorn && ballBorn, `attachment spawn replies carry BORN mesh records for boom=${boomBorn} and ball=${ballBorn}`)

  // Mirror `kits/vehicles/living/heard.ts` spawn-reply consumer: only `answer.spawned !== undefined && !told.figures.length` shifts a seat slot.
  const waitingSeats = [{ kind: 'chassis-seat' }]
  const assignedSeats = []
  for (const ans of [chassisAns, boomAns, ballAns]) {
    const told = readTold(ans.words)
    if (ans.spawned !== undefined && !told.figures.length) {
      const slot = waitingSeats.shift()
      if (slot) assignedSeats.push({ slot: slot.kind, id: ans.spawned })
    }
  }
  check(
    assignedSeats.length === 1 && assignedSeats[0].id === chassisId && waitingSeats.length === 0,
    `exactly one seat assigned (chassis=${chassisId}), never boom or ball (${JSON.stringify(assignedSeats)})`,
  )

  // Failed attachment spawn (all air cells) answers id=0 without touching `spawned`.
  const emptyAttach = await ask({ spawnAttachment: { handle: 103, cells: new Int32Array(8), size: [2, 2, 2], low: [760, 2410, 4055] } })
  check(
    emptyAttach.attachment?.handle === 103 && emptyAttach.attachment?.id === 0 && emptyAttach.spawned === undefined,
    `failed attachment spawn returns attachment.id=0 with spawned=undefined (${JSON.stringify(emptyAttach.attachment)})`,
  )

  // ── 2. Bad IDs, invalid handles & malformed specs rejected cleanly ──
  console.log('2. wreckerAssemble rejects bad IDs, wrong archetypes, invalid handles, and non-finite specs')
  const badCases = [
    ['zero chassis', { handle: 1, chassis: 0, boom: boomId, ball: ballId, ...RIG_ANCHORS }],
    ['unknown ball', { handle: 1, chassis: chassisId, boom: boomId, ball: 999_999, ...RIG_ANCHORS }],
    ['negative chassis', { handle: 1, chassis: -1, boom: boomId, ball: ballId, ...RIG_ANCHORS }],
    ['fractional boom', { handle: 1, chassis: chassisId, boom: boomId + 0.5, ball: ballId, ...RIG_ANCHORS }],
    ['duplicate chassis/boom', { handle: 1, chassis: chassisId, boom: chassisId, ball: ballId, ...RIG_ANCHORS }],
    ['duplicate boom/ball', { handle: 1, chassis: chassisId, boom: boomId, ball: boomId, ...RIG_ANCHORS }],
    ['non-vehicle chassis', { handle: 1, chassis: boomId, boom: chassisId, ball: ballId, ...RIG_ANCHORS }],
    ['vehicle as boom', { handle: 1, chassis: chassisId, boom: chassisId, ball: ballId, ...RIG_ANCHORS }],
    ['zero handle', { handle: 0, chassis: chassisId, boom: boomId, ball: ballId, ...RIG_ANCHORS }],
    ['negative handle', { handle: -3, chassis: chassisId, boom: boomId, ball: ballId, ...RIG_ANCHORS }],
    ['zero ropeLen', { handle: 1, chassis: chassisId, boom: boomId, ball: ballId, ...RIG_ANCHORS, ropeLen: 0 }],
    ['NaN ropeLen', { handle: 1, chassis: chassisId, boom: boomId, ball: ballId, ...RIG_ANCHORS, ropeLen: NaN }],
    ['Inf hingePivot', { handle: 1, chassis: chassisId, boom: boomId, ball: ballId, ...RIG_ANCHORS, hingePivot: [Infinity, 2415, 4063.5] }],
  ]
  for (const [label, spec] of badCases) {
    const res = await ask({ wreckerAssemble: spec })
    const r = res.wreckerAssembled
    check(
      r?.handle === spec.handle && r?.ok === false && r?.hinge === 0 && r?.rope === 0 && core.joints_count() === 0,
      `rejected ${label} with 0 leaked joints`,
    )
  }
  const missingAnchors = await ask({ wreckerAnchors: 1 })
  check(
    missingAnchors.wreckerAnchors?.length === 1 && missingAnchors.wreckerAnchors[0].handle === 1 && missingAnchors.wreckerAnchors[0].anchors === null,
    'anchor query on unassembled handle returns null',
  )

  // ── 3. Valid assembly, slew, rope anchor readback & stop ──
  console.log('3. valid assembly, slew, moving rope anchor readback, and stop')
  const asm = await ask({
    wreckerAssemble: { handle: 1, chassis: chassisId, boom: boomId, ball: ballId, ...RIG_ANCHORS },
  })
  const assembled = asm.wreckerAssembled
  check(
    assembled?.handle === 1 && assembled?.ok === true && assembled?.hinge > 0 && assembled?.rope > 0 && core.joints_count() === 2,
    `assembled rig handle=1 (hinge=${assembled?.hinge}, rope=${assembled?.rope}, joints=${core.joints_count()})`,
  )

  // Duplicate live handle must be rejected without creating extra joints.
  const dup = await ask({
    wreckerAssemble: { handle: 1, chassis: chassisId, boom: boomId, ball: ballId, ...RIG_ANCHORS },
  })
  check(
    dup.wreckerAssembled?.ok === false && core.joints_count() === 2,
    `duplicate live handle=1 rejected without mutating joints (joints=${core.joints_count()})`,
  )

  // Immediate anchor readback matches initial world anchors.
  const initAnchorsRes = await ask({ wreckerAnchors: 1 })
  const initPair = initAnchorsRes.wreckerAnchors?.find((e) => e.handle === 1)?.anchors
  check(
    Boolean(initPair) && dist3(initPair[0], RIG_ANCHORS.boomTip) < 0.5 && dist3(initPair[1], RIG_ANCHORS.ballAnchor) < 0.5,
    `initial rope anchors match assembly world anchors (dist=${initPair ? dist3(initPair[0], initPair[1]).toFixed(2) : 'null'})`,
  )

  // Settle neutrally for 0.5 s and confirm automatic anchor streaming on `tick`.
  let tipAfterSettle = null
  for (let i = 0; i < 30; i++) {
    const stepAns = await ask({
      drive: { id: chassisId, go: 0, turn: 0, rise: 0 },
      wreckerSlew: { handle: 1, command: 0 },
      tick: 1 / 60,
    })
    const pair = stepAns.wreckerAnchors?.find((e) => e.handle === 1)?.anchors
    if (i === 29) tipAfterSettle = pair?.[0] ?? null
  }
  check(Boolean(tipAfterSettle), 'tick automatically streams wreckerAnchors while rig is active')

  // Command powered slew and measure tip sweep, pendulum lag, and cable length bound.
  let maxTipSweep = 0
  let maxHorizLag = 0
  let maxRopeLen = 0
  let validAnchorSteps = 0
  for (let i = 0; i < 90; i++) {
    const stepAns = await ask({
      drive: { id: chassisId, go: 0, turn: 0, rise: 0 },
      wreckerSlew: { handle: 1, command: -1.0 },
      tick: 1 / 60,
    })
    const pair = stepAns.wreckerAnchors?.find((e) => e.handle === 1)?.anchors
    if (pair) {
      validAnchorSteps++
      maxTipSweep = Math.max(maxTipSweep, distXZ(pair[0], tipAfterSettle))
      maxHorizLag = Math.max(maxHorizLag, distXZ(pair[0], pair[1]))
      maxRopeLen = Math.max(maxRopeLen, dist3(pair[0], pair[1]))
    }
  }
  check(
    validAnchorSteps === 90 && maxTipSweep > 10 && maxHorizLag > 3 && maxRopeLen <= 32.5 && core.joints_count() === 2,
    `slew swept tip=${maxTipSweep.toFixed(2)} cells, pendulum lag=${maxHorizLag.toFixed(2)} cells, max rope=${maxRopeLen.toFixed(2)} cells, joints=${core.joints_count()}`,
  )

  // Test wreckerStop: drive + slew briefly, then issue wreckerStop and verify boom tip speed drops sharply.
  let prevTip = null
  let speedBeforeStop = 0
  for (let i = 0; i < 15; i++) {
    const stepAns = await ask({
      drive: { id: chassisId, go: 1, turn: 0, rise: 0 },
      wreckerSlew: { handle: 1, command: 1.0 },
      tick: 1 / 60,
    })
    const pair = stepAns.wreckerAnchors?.find((e) => e.handle === 1)?.anchors
    if (pair && prevTip) speedBeforeStop = distXZ(pair[0], prevTip) * 60
    prevTip = pair?.[0] ?? prevTip
  }
  await ask({ wreckerStop: 1, tick: 1 / 60 })
  let speedAfterStop = Infinity
  for (let i = 0; i < 90; i++) {
    const stepAns = await ask({ tick: 1 / 60 })
    const pair = stepAns.wreckerAnchors?.find((e) => e.handle === 1)?.anchors
    if (pair && prevTip && i === 89) speedAfterStop = distXZ(pair[0], prevTip) * 60
    prevTip = pair?.[0] ?? prevTip
  }
  check(
    speedBeforeStop > 10 && speedAfterStop < speedBeforeStop * 0.5,
    `wreckerStop released motor & drive (tip speed ${speedBeforeStop.toFixed(1)} -> ${speedAfterStop.toFixed(1)} cells/s)`,
  )

  // ── 4. Removal & stale handles ──
  console.log('4. wreckerRemove dismantles joints, flushes BROKE on removeBodies, and rejects stale handles')
  await ask({ wreckerRemove: { handle: 1, removeBodies: false }, tick: 0 })
  check(core.joints_count() === 0, `wreckerRemove(removeBodies=false) left 0 joints (got ${core.joints_count()})`)

  const staleAnchorAfterRemove = await ask({ wreckerAnchors: 1 })
  check(
    staleAnchorAfterRemove.wreckerAnchors?.[0]?.anchors === null,
    'stale handle anchor query after wreckerRemove returns null',
  )
  // Stale slew/stop/remove must be clean no-ops and tick must omit wreckerAnchors.
  await sendOnly({ wreckerSlew: { handle: 1, command: 1.0 } })
  await sendOnly({ wreckerStop: 1 })
  await sendOnly({ wreckerRemove: { handle: 1, removeBodies: true } })
  const afterStaleTick = await ask({ tick: 1 / 60 })
  check(
    afterStaleTick.wreckerAnchors === undefined && core.joints_count() === 0,
    'stale slew/stop/remove are no-ops and tick omits wreckerAnchors when no rigs are registered',
  )

  // Re-assemble with handle=2 on surviving bodies, then full remove with removeBodies=true.
  const asm2 = await ask({
    wreckerAssemble: { handle: 2, chassis: chassisId, boom: boomId, ball: ballId, ...RIG_ANCHORS },
  })
  check(asm2.wreckerAssembled?.ok === true && core.joints_count() === 2, 'surviving bodies can be re-assembled under fresh handle=2')
  const fullRemoveAns = await ask({ wreckerRemove: { handle: 2, removeBodies: true }, tick: 0 })
  const brokeIds = new Set(readTold(fullRemoveAns.words).broke)
  check(
    core.joints_count() === 0 && brokeIds.has(chassisId) && brokeIds.has(boomId) && brokeIds.has(ballId),
    `wreckerRemove(removeBodies=true) cleared joints and flushed BROKE for all 3 bodies (${JSON.stringify([...brokeIds])})`,
  )
  const staleAfterFullRemove = await ask({ wreckerAnchors: 2 })
  check(staleAfterFullRemove.wreckerAnchors?.[0]?.anchors === null, 'handle=2 is stale after full removal')

  // ── 5. World reset (`forget`) & stale handles across reset ──
  console.log('5. world reset (forget) clears handle map and rejects stale handles cleanly')
  const rig2 = await spawnRigBodies(201, 202)
  const c2 = rig2.chassisAns.spawned
  const b2 = rig2.boomAns.attachment?.id ?? 0
  const s2 = rig2.ballAns.attachment?.id ?? 0
  const asm7 = await ask({
    wreckerAssemble: { handle: 7, chassis: c2, boom: b2, ball: s2, ...RIG_ANCHORS },
  })
  check(asm7.wreckerAssembled?.ok === true && core.joints_count() === 2, 'assembled handle=7 before world reset')

  await sendOnly({ forget: true })
  check(core.joints_count() === 0, 'forget cleared core joints')

  const staleAfterForget = await ask({ wreckerAnchors: 7 })
  check(
    staleAfterForget.wreckerAnchors?.[0]?.anchors === null,
    'handle=7 returns null anchors after world forget',
  )
  await sendOnly({ wreckerSlew: { handle: 7, command: -1.0 } })
  await sendOnly({ wreckerStop: 7 })
  await sendOnly({ wreckerRemove: { handle: 7, removeBodies: true } })
  const postForgetTick = await ask({ tick: 1 / 60 })
  check(
    postForgetTick.wreckerAnchors === undefined && core.joints_count() === 0,
    'stale handle=7 orders after forget are clean no-ops',
  )

  // Verify handle=7 can be reused cleanly after reset in a new world.
  const rig3 = await spawnRigBodies(301, 302)
  const asm7Again = await ask({
    wreckerAssemble: {
      handle: 7,
      chassis: rig3.chassisAns.spawned,
      boom: rig3.boomAns.attachment?.id ?? 0,
      ball: rig3.ballAns.attachment?.id ?? 0,
      ...RIG_ANCHORS,
    },
  })
  check(
    asm7Again.wreckerAssembled?.ok === true && core.joints_count() === 2,
    'handle=7 can be re-registered cleanly after world forget',
  )

  // ── 6. Direct FFI guard checks after world_forget() (no Bodies instance yet) ──
  console.log('6. direct FFI guards with no bodies instance and invalid args')
  core.world_forget()
  check(
    core.assemble_wrecker(1, 2, 3, 0, 0, 0, 1, 0, 0, 1, -1, 0, 10) === 0
      && core.wrecker_last_hinge() === 0
      && core.wrecker_last_rope() === 0
      && core.wrecker_slew(0, 1.0) === 0
      && core.wrecker_slew(1, NaN) === 0
      && core.wrecker_stop(1, 2, 3, 4, 5) === 0
      && core.wrecker_remove(1, 2, 3, 4, 5, 1) === 0
      && core.wrecker_rope_anchors_world(0) === 0
      && core.wrecker_rope_anchors_world(1) === 0,
    'direct FFI exports safely return 0 when no Bodies exist or inputs are invalid',
  )

  check(unhandled.length === 0, `no unhandled promise rejections (${unhandled.join(' | ') || 'none'})`)
} catch (e) {
  check(false, `wrecker-worker threw: ${e?.stack ?? e}`)
} finally {
  globalThis.fetch = realFetch
  WebAssembly.instantiateStreaming = realInstantiate
}

if (failures.length) {
  console.log(`\nwrecker-worker: ${failures.length} failed`)
  process.exit(1)
}
console.log('\nwrecker-worker: all passed')
process.exit(0)
