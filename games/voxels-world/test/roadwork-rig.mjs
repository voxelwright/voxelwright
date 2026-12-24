// CPU-only check for SF wrecking-ball demolition rig preset & multi-body spawn orchestration (#2541 Slice 4).
// Run with: node games/voxels-world/test/roadwork-rig.mjs
import assert from 'node:assert/strict'
import test from 'node:test'
import { actionOf } from '../../../engine/page/worker-messages.ts'
import { clearEye, fitCabin } from '../../../engine/page/living/cabin.ts'
import { controlsOf, numbers } from '../../../engine/page/living/types.ts'
import {
  ROADWORK_RIG_MODEL_ID,
  ROADWORK_RIG_NAME,
  WRECKER_BALL_OFFSET,
  WRECKER_BALL_RADIUS,
  WRECKER_BALL_SIZE,
  WRECKER_BOOM_OFFSET,
  WRECKER_BOOM_SIZE,
  WRECKER_CHASSIS_COM,
  WRECKER_CHASSIS_MASS_KG,
  WRECKER_CHASSIS_SIZE,
  WRECKER_ROPE_LENGTH,
  createRoadworkRigController,
  wreckerAnchors,
  wreckerBall,
  wreckerBoom,
  wreckerChassis,
  wreckerRigPreset,
} from '../places/sf/roadwork/rig.ts'

const STEEL = 12
const GLASS = 11
const LAMP = 15

function isFaceConnected(cells, [w, h, d]) {
  const copy = cells.slice()
  const idx = (x, y, z) => x + w * (z + d * y)
  let start = null
  for (let y = 0; y < h && !start; y++) {
    for (let z = 0; z < d && !start; z++) {
      for (let x = 0; x < w && !start; x++) {
        if (copy[idx(x, y, z)]) start = [x, y, z]
      }
    }
  }
  if (!start) return false
  const stack = [start]
  while (stack.length) {
    const [x, y, z] = stack.pop()
    if (x < 0 || x >= w || y < 0 || y >= h || z < 0 || z >= d) continue
    const i = idx(x, y, z)
    if (!copy[i]) continue
    copy[i] = 0
    stack.push([x + 1, y, z], [x - 1, y, z], [x, y + 1, z], [x, y - 1, z], [x, y, z + 1], [x, y, z - 1])
  }
  return !copy.some(Boolean)
}

function solidCount(cells) {
  let n = 0
  for (let i = 0; i < cells.length; i++) if (cells[i] !== 0) n++
  return n
}

const dist3 = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2])

/**
 * Deterministic in-process mock of the worker bridge (`mover.ts`) + living seat queue (`kits/vehicles/living`).
 *
 * Strictly enforces the Slice 3 & Living invariants:
 * - `alive.spawn(making)` posts `{ spawn }` and pushes onto `waitingSeats`; only `Answer.spawned` shifts
 *   a seat slot and registers the vehicle in `alive.things` (which drives `near` / F seat offers).
 * - `send({ spawnAttachment })` replies via `Answer.attachment` and NEVER sets `Answer.spawned`,
 *   so attachments NEVER enter `alive.things` or receive seat offers.
 * - Tracks live worker bodies and assembled rig joints so tests can assert zero leaks.
 */
function createBridgeHarness(opts = {}) {
  let nextBodyId = 1
  let nextJointId = 100

  const asks = []
  const liveBodies = new Map() // bodyId -> { kind: 'chassis' | 'attachment', vanished: boolean }
  const liveRigs = new Map() // rigHandle -> { chassis, boom, ball, hinge, rope, anchors }
  const livingThings = [] // mirrors `alive.things` (every boardable vehicle that can offer a seat)
  const waitingLivingSpawns = [] // mirrors `kits/vehicles/living/heard.ts` waiting queue
  const pendingWorkerReplies = [] // manual or auto-drained replies
  const seatOffers = [] // records every body ever admitted into the boardable/seat-offer set

  const alive = {
    get things() {
      return livingThings
    },
    spawn(making) {
      if (opts.throwOnChassisSpawn) throw new Error('chassis spawn threw')
      return new Promise((resolve, reject) => {
        if (opts.rejectChassisSpawn) {
          queueMicrotask(() => reject(new Error('chassis spawn rejected')))
          return
        }
        waitingLivingSpawns.push({ making, resolve })
        const ask = {
          spawn: {
            cells: making.cells,
            size: making.size,
            low: making.low,
            take: making.take,
            motor: numbers(making.motor),
            ...(making.motor.mass ? { mass: making.motor.mass } : {}),
          },
        }
        send(ask)
      })
    },
    vanish(thing) {
      const idx = livingThings.indexOf(thing)
      if (idx === -1) return
      thing.alive = false
      livingThings.splice(idx, 1)
      send({ vanish: thing.id })
    },
    forget() {
      for (const t of livingThings) t.alive = false
      livingThings.length = 0
      for (const w of waitingLivingSpawns.splice(0)) {
        w.resolve({ ...w.making, id: 0, alive: false })
      }
    },
  }

  let controller = null
  const deliverAnswer = (answer, broke) => {
    // Mirror `kits/vehicles/living/heard.ts`: ONLY `answer.spawned !== undefined` consumes `waitingLivingSpawns`
    // and adds a boardable `Thing` to `alive.things`. `answer.attachment` NEVER touches it.
    if (answer.spawned !== undefined) {
      const next = waitingLivingSpawns.shift()
      if (next) {
        const thing = { ...next.making, id: answer.spawned, alive: answer.spawned > 0 }
        if (thing.alive) {
          livingThings.push(thing)
          seatOffers.push({
            id: thing.id,
            name: thing.name,
            controls: thing.controls ?? 'drive',
            seatCount: thing.seats?.length ?? 1,
          })
        }
        next.resolve(thing)
      }
    }
    controller?.heard(answer, broke)
  }

  const enqueueReply = (tag, fn) => {
    const item = { tag, run: fn }
    pendingWorkerReplies.push(item)
    if (!opts.manualDelivery) {
      queueMicrotask(() => {
        const i = pendingWorkerReplies.indexOf(item)
        if (i !== -1) {
          pendingWorkerReplies.splice(i, 1)
          item.run()
        }
      })
    }
  }

  let attachmentOrdinal = 0

  const send = (ask) => {
    // Every outbound Ask must satisfy the Slice 3 worker-messages discriminant contract.
    const action = actionOf(ask)
    asks.push({ ask, kind: action.kind })

    if (opts.throwOnSend && opts.throwOnSend(ask)) {
      throw new Error('send failed')
    }

    if (ask.forget) {
      liveBodies.clear()
      liveRigs.clear()
      return
    }

    if (ask.vanish !== undefined) {
      liveBodies.delete(ask.vanish)
    }

    if (ask.wreckerRemove) {
      const rec = liveRigs.get(ask.wreckerRemove.handle)
      if (rec) {
        liveRigs.delete(ask.wreckerRemove.handle)
        if (ask.wreckerRemove.removeBodies) {
          liveBodies.delete(rec.ball)
          liveBodies.delete(rec.boom)
          liveBodies.delete(rec.chassis)
        }
      }
    }

    if (ask.wreckerAssemble) {
      const w = ask.wreckerAssemble
      const failAsm = Boolean(opts.failAssemble)
      enqueueReply(`assemble:${w.handle}`, () => {
        const valid =
          !failAsm &&
          liveBodies.has(w.chassis) &&
          liveBodies.has(w.boom) &&
          liveBodies.has(w.ball) &&
          liveBodies.get(w.chassis).kind === 'chassis' &&
          liveBodies.get(w.boom).kind === 'attachment' &&
          liveBodies.get(w.ball).kind === 'attachment' &&
          !liveRigs.has(w.handle)
        if (!valid) {
          deliverAnswer({
            words: new Uint32Array(0),
            ms: 0,
            bodies: liveBodies.size,
            tried: 0,
            released: false,
            burning: 0,
            flowing: false,
            wreckerAssembled: { handle: w.handle, ok: false, hinge: 0, rope: 0 },
          })
          return
        }
        const hinge = nextJointId++
        const rope = nextJointId++
        liveRigs.set(w.handle, {
          chassis: w.chassis,
          boom: w.boom,
          ball: w.ball,
          hinge,
          rope,
          anchors: [
            [...w.boomTip],
            [...w.ballAnchor],
          ],
        })
        deliverAnswer({
          words: new Uint32Array(0),
          ms: 0,
          bodies: liveBodies.size,
          tried: 0,
          released: false,
          burning: 0,
          flowing: false,
          wreckerAssembled: { handle: w.handle, ok: true, hinge, rope },
        })
      })
    }

    if (ask.wreckerAnchors !== undefined) {
      const h = ask.wreckerAnchors
      enqueueReply(`anchors:${h}`, () => {
        const rec = liveRigs.get(h)
        deliverAnswer({
          words: new Uint32Array(0),
          ms: 0,
          bodies: liveBodies.size,
          tried: 0,
          released: false,
          burning: 0,
          flowing: false,
          wreckerAnchors: [{ handle: h, anchors: rec ? rec.anchors : null }],
        })
      })
    }

    if (action.kind === 'spawn') {
      enqueueReply('spawn:chassis', () => {
        const id = opts.failChassisSpawn ? 0 : nextBodyId++
        if (id > 0) liveBodies.set(id, { kind: 'chassis' })
        deliverAnswer({
          words: new Uint32Array(0),
          ms: 0,
          bodies: liveBodies.size,
          tried: 0,
          released: false,
          burning: 0,
          flowing: false,
          spawned: id,
        })
      })
    }

    if (action.kind === 'spawnAttachment') {
      const ord = ++attachmentOrdinal
      const { handle } = action.value
      const tag = ord % 2 === 1 ? 'boom' : 'ball'
      enqueueReply(`attachment:${tag}:${handle}`, () => {
        const shouldFail =
          (tag === 'boom' && opts.failBoomSpawn) ||
          (tag === 'ball' && opts.failBallSpawn) ||
          (opts.failAttachmentHandles && opts.failAttachmentHandles.has(handle))
        const id = shouldFail ? 0 : nextBodyId++
        if (id > 0) liveBodies.set(id, { kind: 'attachment' })
        deliverAnswer({
          words: new Uint32Array(0),
          ms: 0,
          bodies: liveBodies.size,
          tried: 0,
          released: false,
          burning: 0,
          flowing: false,
          // NEVER sets `spawned` — mirrors `mover.ts` Slice 3 contract.
          attachment: { handle, id },
        })
      })
    }
  }

  let wakeCount = 0
  controller = createRoadworkRigController({
    alive,
    send,
    wake: () => { wakeCount++ },
  })

  const flushByTag = (prefix) => {
    const idx = pendingWorkerReplies.findIndex((r) => r.tag.startsWith(prefix))
    assert.notEqual(idx, -1, `expected pending reply matching ${prefix}, have [${pendingWorkerReplies.map((r) => r.tag).join(', ')}]`)
    const [item] = pendingWorkerReplies.splice(idx, 1)
    item.run()
  }

  const flushAll = async () => {
    for (let guard = 0; guard < 50; guard++) {
      if (pendingWorkerReplies.length > 0) {
        const item = pendingWorkerReplies.shift()
        item.run()
      }
      await new Promise((r) => setTimeout(r, 0))
      if (pendingWorkerReplies.length === 0) break
    }
  }

  return {
    alive,
    controller,
    asks,
    liveBodies,
    liveRigs,
    seatOffers,
    pendingWorkerReplies,
    deliverAnswer,
    flushByTag,
    flushAll,
    get wakeCount() { return wakeCount },
    send,
  }
}

test('preset geometry: heavy 4-foot chassis, clear-of-hull steel boom, >60-cell steel ball, and 30-cell rope anchors', () => {
  const low = [760, 2403, 4055]
  const preset = wreckerRigPreset(low)

  // 1. Heavy four-foot wheeled chassis
  const c = preset.chassis
  assert.equal(c.name, ROADWORK_RIG_NAME)
  assert.equal(c.modelId, ROADWORK_RIG_MODEL_ID)
  assert.equal(c.controls, 'drive')
  assert.deepEqual(c.size, [...WRECKER_CHASSIS_SIZE])
  assert.deepEqual(c.low, low)
  assert.equal(c.cells.length, c.size[0] * c.size[1] * c.size[2])
  assert.ok(isFaceConnected(c.cells, c.size), 'chassis must be one face-connected voxel body')

  // Four feet: 2 rear driving, 2 front steering; heavy ballasted 30-tonne carrier.
  assert.equal(c.motor.front, 0)
  assert.equal(c.motor.feet.length, 4)
  assert.equal(c.motor.feet.filter((f) => f.drives && !f.steers).length, 2)
  assert.equal(c.motor.feet.filter((f) => f.steers && !f.drives).length, 2)
  assert.equal(c.motor.heavy, 1)
  assert.equal(c.motor.sport, 0)
  assert.equal(c.motor.mass?.mass, WRECKER_CHASSIS_MASS_KG)
  assert.deepEqual(c.motor.mass?.com, [...WRECKER_CHASSIS_COM])
  assert.ok(
    controlsOf({ scheme: 'drive', motor: c.motor, seats: c.seats, size: c.size, eye: c.eye }),
    'chassis motor & seat metadata must pass living controlsOf validation',
  )

  // Exactly one driver seat inside the enclosed cab with unobstructed eye sightline.
  assert.equal(c.seats?.length, 1, 'chassis must define exactly one driver seat')
  const idx = (p) => Math.floor(p[0]) + c.size[0] * (Math.floor(p[2]) + c.size[2] * Math.floor(p[1]))
  assert.equal(c.cells[idx(c.seats[0])], 0, 'driver seat cell must be open air')
  assert.equal(c.cells[idx(c.eye)], 0, 'driver eye cell must be open air')
  const part = [{ kinds: c.cells, size: c.size, per: 1, low: [0, 0, 0] }]
  assert.equal(clearEye(c.eye, c.motor.front, part), null, 'driver eye must have a clear sightline through cab glass')
  const cabin = fitCabin(c.size, c.motor.front, c.seats, c.eye, part)
  assert.equal(cabin.enclosed, true, 'operator cab must be enclosed overhead')
  for (let i = 0; i < c.cells.length; i++) {
    const mat = c.cells[i] & 15
    assert.ok(mat === 0 || mat === STEEL || mat === GLASS || mat === LAMP, `unexpected chassis material ${mat}`)
  }

  // 2. Clear-of-hull steel boom
  const b = preset.boom
  assert.deepEqual(b.size, [...WRECKER_BOOM_SIZE])
  assert.deepEqual(b.low, [low[0] + WRECKER_BOOM_OFFSET[0], low[1] + WRECKER_BOOM_OFFSET[1], low[2] + WRECKER_BOOM_OFFSET[2]])
  assert.ok(b.low[1] >= c.low[1] + c.size[1] + 2, 'boom must start at least 2 cells above the chassis roof')
  assert.ok(isFaceConnected(b.cells, b.size), 'boom must be one face-connected steel body')
  assert.equal(b.solidCells, solidCount(b.cells))
  for (let i = 0; i < b.cells.length; i++) {
    if (b.cells[i] !== 0) assert.equal(b.cells[i] & 15, STEEL, 'boom must be solid steel')
  }

  // 3. Heavy voxel steel ball (radius 4 cells, > 60 solid cells), clear of chassis hull
  const s = preset.ball
  assert.equal(WRECKER_BALL_RADIUS, 4)
  assert.deepEqual(s.size, [...WRECKER_BALL_SIZE])
  assert.deepEqual(s.low, [low[0] + WRECKER_BALL_OFFSET[0], low[1] + WRECKER_BALL_OFFSET[1], low[2] + WRECKER_BALL_OFFSET[2]])
  assert.ok(s.low[0] > c.low[0] + c.size[0], 'wrecking ball must spawn clear ahead of the chassis hull')
  assert.ok(isFaceConnected(s.cells, s.size), 'wrecking ball must be one face-connected steel sphere')
  assert.equal(s.solidCells, 257, 'radius-4 discrete voxel sphere must have 257 solid cells')
  assert.ok(s.solidCells > 60, 'wrecking ball must have > 60 solid cells')
  assert.equal(s.solidCells, solidCount(s.cells))
  for (let i = 0; i < s.cells.length; i++) {
    if (s.cells[i] !== 0) assert.equal(s.cells[i] & 15, STEEL, 'wrecking ball must be solid steel')
  }

  // 4. World anchors and 30-cell rope length match `wrecker.rs`
  const a = preset.anchors
  assert.equal(a.ropeLen, WRECKER_ROPE_LENGTH)
  assert.equal(a.ropeLen, 30)
  assert.equal(dist3(a.boomTip, a.ballAnchor), 30, 'initial boomTip-to-ballAnchor separation must equal 30-cell rope length')
  assert.equal(a.ballAnchor[0], s.low[0] + WRECKER_BALL_RADIUS + 0.5)
  assert.equal(a.ballAnchor[1], s.low[1] + s.size[1])
  assert.equal(a.ballAnchor[2], s.low[2] + WRECKER_BALL_RADIUS + 0.5)
  assert.deepEqual(wreckerAnchors(low), a)
  assert.deepEqual(wreckerChassis(low).size, c.size)
  assert.equal(wreckerBoom(low).solidCells, b.solidCells)
  assert.equal(wreckerBall(low).solidCells, s.solidCells)
})

test('full 3-body assembly waits for all 3 IDs (even out of order) and offers ONE seat only (chassis only)', async () => {
  const h = createBridgeHarness({ manualDelivery: true })
  const low = [760, 2403, 4055]
  const rigPromise = h.controller.spawn(low)

  // All 3 spawn requests posted; wreckerAssemble must NOT be sent before all 3 IDs arrive.
  assert.equal(h.asks.filter((a) => a.kind === 'spawn').length, 1)
  assert.equal(h.asks.filter((a) => a.kind === 'spawnAttachment').length, 2)
  assert.equal(h.asks.filter((a) => a.ask.wreckerAssemble).length, 0)
  assert.equal(h.controller.pendingCount, 1)

  // Deliver replies out of order: ball first, then chassis, then boom.
  h.flushByTag('attachment:ball:')
  assert.equal(h.asks.filter((a) => a.ask.wreckerAssemble).length, 0, 'must wait for chassis and boom before assembling')
  assert.equal(h.alive.things.length, 0, 'ball attachment must never enter alive.things')

  h.flushByTag('spawn:chassis')
  await Promise.resolve()
  assert.equal(h.asks.filter((a) => a.ask.wreckerAssemble).length, 0, 'must wait for boom before assembling')
  assert.equal(h.alive.things.length, 1, 'chassis enters alive.things')

  h.flushByTag('attachment:boom:')
  await Promise.resolve()
  const asmAsks = h.asks.filter((a) => a.ask.wreckerAssemble)
  assert.equal(asmAsks.length, 1, 'wreckerAssemble sent exactly once after all 3 IDs arrived')
  const asm = asmAsks[0].ask.wreckerAssemble
  assert.deepEqual(asm.hingePivot, [781.0, 2415.0, 4063.5])
  assert.deepEqual(asm.boomTip, [816.5, 2445.0, 4063.5])
  assert.deepEqual(asm.ballAnchor, [816.5, 2415.0, 4063.5])
  assert.equal(asm.ropeLen, 30)
  assert.equal(new Set([asm.chassis, asm.boom, asm.ball]).size, 3)

  h.flushByTag('assemble:')
  const rig = await rigPromise
  assert.ok(rig, 'rig spawn must resolve to an assembled WreckerRigInstance')
  assert.equal(rig.alive, true)
  assert.equal(rig.jointsIntact, true)
  assert.equal(rig.chassis.id, asm.chassis)
  assert.equal(rig.boomId, asm.boom)
  assert.equal(rig.ballId, asm.ball)
  assert.ok(rig.hingeId > 0 && rig.ropeId > 0)
  assert.equal(h.controller.pendingCount, 0)
  assert.equal(h.controller.active.length, 1)
  assert.equal(h.controller.byChassis(rig.chassis), rig)
  assert.equal(h.controller.byChassis(rig.chassis.id), rig)
  assert.equal(h.controller.byChassis(rig.boomId), null, 'boom must not resolve as a chassis rig')
  assert.equal(h.controller.byChassis(rig.ballId), null, 'ball must not resolve as a chassis rig')
  assert.equal(h.controller.byChassis({ id: 9999 }), null, 'ordinary car must not resolve as a rig')

  // ONE seat offer only: chassis only, NEVER boom or ball.
  assert.equal(h.alive.things.length, 1, 'only chassis is in alive.things')
  assert.equal(h.alive.things[0].id, rig.chassis.id)
  assert.deepEqual(h.seatOffers, [
    { id: rig.chassis.id, name: ROADWORK_RIG_NAME, controls: 'drive', seatCount: 1 },
  ])

  // Streaming anchors, slew, stop, joint-loss handling, and clean removal.
  assert.equal(h.controller.slew(rig, -2.5), true)
  const slewAsk = h.asks.at(-1).ask.wreckerSlew
  assert.deepEqual(slewAsk, { handle: rig.handle, command: -1 }, 'slew clamps to [-1, 1]')
  assert.equal(h.controller.slew(rig, Number.NaN), false, 'non-finite slew rejected')
  assert.equal(h.controller.stop(rig), true)
  assert.equal(h.asks.at(-1).ask.wreckerStop, rig.handle)

  // Moving anchors update from worker answer.
  h.deliverAnswer({
    words: new Uint32Array(0),
    ms: 0,
    bodies: 3,
    tried: 0,
    released: false,
    burning: 0,
    flowing: false,
    wreckerAnchors: [{ handle: rig.handle, anchors: [[810, 2445, 4070], [802, 2417, 4065]] }],
  })
  assert.deepEqual(rig.anchors, [[810, 2445, 4070], [802, 2417, 4065]])

  // Joint loss blocks slew.
  h.deliverAnswer({
    words: new Uint32Array(0),
    ms: 0,
    bodies: 3,
    tried: 0,
    released: false,
    burning: 0,
    flowing: false,
    wreckerAnchors: [{ handle: rig.handle, anchors: null }],
  })
  assert.equal(rig.jointsIntact, false)
  assert.equal(rig.anchors, null)
  assert.equal(h.controller.slew(rig, 1), false, 'slew rejected once joints are lost')

  // Removal dismantles joints + vanishes all 3 bodies + removes chassis from alive.things.
  assert.equal(h.controller.remove(rig), true)
  assert.equal(h.controller.remove(rig), false, 'repeat remove is an idempotent no-op')
  assert.equal(rig.alive, false)
  assert.equal(h.liveRigs.size, 0)
  assert.equal(h.liveBodies.size, 0, 'all 3 bodies vanished on remove')
  assert.equal(h.alive.things.length, 0, 'chassis removed from alive.things on remove')
  assert.equal(h.controller.trackedHandleCount, 0, 'zero leaked handles after remove')
})

test('partial spawn failure (boom fails, ball fails, chassis fails, or assemble fails) cleans up with zero leaked bodies or handles', async () => {
  // A. Boom attachment fails while chassis already succeeded and ball arrives LATER in the same epoch.
  {
    const h = createBridgeHarness({ manualDelivery: true, failBoomSpawn: true })
    const p = h.controller.spawn([760, 2403, 4055])
    h.flushByTag('spawn:chassis')
    await Promise.resolve()
    assert.equal(h.liveBodies.size, 1)

    // Boom fails (id=0) -> chassis must be vanished immediately; ball reply arrives afterwards and must ALSO be vanished!
    h.flushByTag('attachment:boom:')
    assert.equal(await p, null)
    assert.equal(h.alive.things.length, 0, 'chassis vanished when boom failed')
    assert.equal(h.liveBodies.size, 0, 'no surviving bodies before late ball arrives')
    assert.equal(h.asks.filter((a) => a.ask.wreckerAssemble).length, 0, 'wreckerAssemble must never be sent')

    // Late ball arrival in the same epoch is immediately vanished.
    h.flushByTag('attachment:ball:')
    assert.equal(h.liveBodies.size, 0, 'late-arriving ball vanished immediately')
    assert.equal(h.controller.pendingCount, 0)
    assert.equal(h.controller.trackedHandleCount, 0, 'zero leaked handles after late ball cleanup')
  }

  // B. Ball attachment fails after chassis and boom both succeeded.
  {
    const h = createBridgeHarness({ failBallSpawn: true })
    const rig = await h.controller.spawn([760, 2403, 4055])
    await h.flushAll()
    assert.equal(rig, null)
    assert.equal(h.asks.filter((a) => a.ask.wreckerAssemble).length, 0)
    assert.equal(h.liveBodies.size, 0, 'chassis and boom vanished when ball failed')
    assert.equal(h.alive.things.length, 0)
    assert.equal(h.controller.trackedHandleCount, 0)
  }

  // C. Chassis spawn fails (id=0) while boom and ball both succeed.
  {
    const h = createBridgeHarness({ failChassisSpawn: true })
    const rig = await h.controller.spawn([760, 2403, 4055])
    await h.flushAll()
    assert.equal(rig, null)
    assert.equal(h.asks.filter((a) => a.ask.wreckerAssemble).length, 0)
    assert.equal(h.liveBodies.size, 0, 'boom and ball vanished when chassis spawn failed')
    assert.equal(h.alive.things.length, 0)
    assert.equal(h.seatOffers.length, 0, 'failed chassis leaves zero seat offers')
    assert.equal(h.controller.trackedHandleCount, 0)
  }

  // D. Chassis spawn promise rejects while attachments succeed.
  {
    const h = createBridgeHarness({ rejectChassisSpawn: true })
    const rig = await h.controller.spawn([760, 2403, 4055])
    await h.flushAll()
    assert.equal(rig, null)
    assert.equal(h.liveBodies.size, 0)
    assert.equal(h.controller.trackedHandleCount, 0)
  }

  // E. All 3 bodies spawn, but core rejects `wreckerAssemble` (`ok: false`) -> all 3 bodies vanished.
  {
    const h = createBridgeHarness({ failAssemble: true })
    const rig = await h.controller.spawn([760, 2403, 4055])
    await h.flushAll()
    assert.equal(rig, null)
    assert.equal(h.asks.filter((a) => a.ask.wreckerAssemble).length, 1)
    assert.equal(h.liveRigs.size, 0)
    assert.equal(h.liveBodies.size, 0, 'all 3 bodies vanished when wreckerAssemble returns ok=false')
    assert.equal(h.alive.things.length, 0)
    assert.equal(h.controller.trackedHandleCount, 0)
  }

  // F. Invalid non-finite coordinates fail immediately with zero side effects.
  {
    const h = createBridgeHarness()
    assert.equal(await h.controller.spawn([Number.NaN, 2403, 4055]), null)
    assert.equal(h.asks.length, 0)
    assert.equal(h.controller.trackedHandleCount, 0)
  }
})

test('abort signal cleans up cleanly before spawn, mid-spawn, and mid-assembly with zero leaks', async () => {
  // 1. Pre-aborted signal sends nothing.
  {
    const h = createBridgeHarness()
    const ac = new AbortController()
    ac.abort()
    assert.equal(await h.controller.spawn([760, 2403, 4055], { signal: ac.signal }), null)
    assert.equal(h.asks.length, 0)
    assert.equal(h.controller.trackedHandleCount, 0)
  }

  // 2. Aborted mid-spawn (chassis arrived, boom and ball still in flight -> all 3 vanished).
  {
    const h = createBridgeHarness({ manualDelivery: true })
    const ac = new AbortController()
    const p = h.controller.spawn([760, 2403, 4055], { signal: ac.signal })
    h.flushByTag('spawn:chassis')
    await Promise.resolve()
    assert.equal(h.liveBodies.size, 1)

    ac.abort()
    assert.equal(await p, null)
    assert.equal(h.liveBodies.size, 0, 'chassis vanished immediately on abort')
    assert.equal(h.alive.things.length, 0)

    // Remaining in-flight boom and ball replies arrive and are immediately vanished.
    h.flushByTag('attachment:boom:')
    h.flushByTag('attachment:ball:')
    assert.equal(h.asks.filter((a) => a.ask.wreckerAssemble).length, 0)
    assert.equal(h.liveBodies.size, 0, 'late boom and ball vanished after mid-spawn abort')
    assert.equal(h.controller.trackedHandleCount, 0)
  }

  // 3. Aborted mid-assembly (wreckerAssemble already in flight -> wreckerRemove + vanish when reply arrives).
  {
    const h = createBridgeHarness({ manualDelivery: true })
    const ac = new AbortController()
    const p = h.controller.spawn([760, 2403, 4055], { signal: ac.signal })
    h.flushByTag('spawn:chassis')
    await Promise.resolve()
    h.flushByTag('attachment:boom:')
    h.flushByTag('attachment:ball:')
    await Promise.resolve()
    assert.equal(h.asks.filter((a) => a.ask.wreckerAssemble).length, 1)

    ac.abort()
    assert.equal(await p, null)
    // Now worker finishes assembly and replies ok=true -> controller immediately sends wreckerRemove + vanish.
    h.flushByTag('assemble:')
    assert.equal(h.liveRigs.size, 0, 'assembled rig dismantled after mid-assembly abort')
    assert.equal(h.liveBodies.size, 0, 'all 3 bodies vanished after mid-assembly abort')
    assert.equal(h.alive.things.length, 0)
    assert.equal(h.controller.trackedHandleCount, 0)
  }
})

test('world reset cleans up active and pending rigs, ignores stale pre-reset replies, and allows clean respawn', async () => {
  const h = createBridgeHarness({ manualDelivery: true })

  // Spawn and fully assemble rig #1.
  const p1 = h.controller.spawn([760, 2403, 4055])
  await h.flushAll()
  const rig1 = await p1
  assert.ok(rig1 && rig1.alive)
  assert.equal(h.liveRigs.size, 1)
  assert.equal(h.liveBodies.size, 3)

  // Start rig #2 (leaves chassis + boom + ball in flight when world resets).
  const p2 = h.controller.spawn([860, 2403, 4055])
  h.flushByTag('spawn:chassis')
  await Promise.resolve()
  assert.equal(h.controller.pendingCount, 1)

  // World reset: controller.reset() + alive.forget() + worker forget.
  const staleReplies = h.pendingWorkerReplies.splice(0)
  h.controller.reset()
  assert.equal(await p2, null, 'pending spawn resolves to null on world reset')
  assert.equal(rig1.alive, false)
  assert.equal(h.controller.active.length, 0)
  assert.equal(h.controller.pendingCount, 0)
  assert.equal(h.controller.trackedHandleCount, 0, 'zero leaked handles after world reset')
  assert.equal(h.liveRigs.size, 0, 'active rig removed via wreckerRemove on reset')
  assert.equal(h.liveBodies.size, 0, 'active + partial bodies vanished on reset')
  assert.equal(h.controller.slew(rig1, 1), false, 'stale rig handle rejected after reset')
  assert.equal(h.controller.stop(rig1), false, 'stale rig stop rejected after reset')

  // Simulate worker & living forget, then spawn a fresh rig #3 in the new world.
  h.alive.forget()
  h.send({ forget: true })

  const p3 = h.controller.spawn([900, 2403, 4055])
  h.flushByTag('spawn:chassis')
  await Promise.resolve()
  h.flushByTag('attachment:boom:')
  h.flushByTag('attachment:ball:')
  await Promise.resolve()
  h.flushByTag('assemble:')
  const rig3 = await p3
  assert.ok(rig3 && rig3.alive && rig3.jointsIntact, 'fresh rig spawns cleanly after world reset')
  assert.notEqual(rig3.handle, rig1.handle, 'fresh rig gets a fresh monotonic handle')

  // Deliver stale pre-reset attachment replies late: must be completely ignored without harming rig #3!
  const bodiesBeforeStale = h.liveBodies.size
  for (const stale of staleReplies) {
    h.deliverAnswer({
      words: new Uint32Array(0),
      ms: 0,
      bodies: h.liveBodies.size,
      tried: 0,
      released: false,
      burning: 0,
      flowing: false,
      attachment: { handle: Number(stale.tag.split(':').at(-1)), id: rig3.chassis.id },
    })
  }
  assert.equal(h.liveBodies.size, bodiesBeforeStale, 'stale pre-reset attachment reply must never vanish new-world bodies')
  assert.equal(rig3.alive, true)
  assert.equal(h.alive.things.length, 1, 'exactly one seat offer (rig #3 chassis) in the new world')
  assert.equal(h.alive.things[0].id, rig3.chassis.id)
})
