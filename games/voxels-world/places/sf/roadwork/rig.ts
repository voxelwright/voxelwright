// Reusable SF voxel construction crane / wrecking-ball rig preset and multi-body spawn orchestrator (#2541 Slice 4).
//
// Coordinates are 10 cm voxel cells. Layout matches `engine/core/src/bodies/systems/wrecker.rs`:
// - Heavy four-foot wheeled chassis spawned through `alive.spawn` so it receives the single driver seat.
// - Clear-of-hull steel crane boom and heavy voxel steel wrecking ball (radius 4 cells, 257 solid cells)
//   spawned through the Slice 3 `spawnAttachment` worker bridge so NO seat is ever registered or offered for them.
// - Waits for all three body IDs before sending `wreckerAssemble` with matching world anchors and a 30-cell rope.
// - Cleans up cleanly on partial spawn failure, abort, or world reset (`wreckerRemove` + `vanish`).
import type { Foot, Living, Making, Thing } from '../../../../../engine/page/living.ts'
import type { Answer, Ask } from '../../../../../engine/page/mover.ts'

export type Vec3 = [number, number, number]
export type WreckerAnchorPair = readonly [Vec3, Vec3]

export const ROADWORK_RIG_MODEL_ID = 'sf_roadwork_wrecker'
export const ROADWORK_RIG_NAME = 'Wrecking Crane'

export const WRECKER_CHASSIS_SIZE: readonly [number, number, number] = [42, 10, 18]
export const WRECKER_CHASSIS_MASS_KG = 30_000
export const WRECKER_CHASSIS_COM: readonly [number, number, number] = [21, 3, 9]

export const WRECKER_BOOM_SIZE: readonly [number, number, number] = [40, 32, 2]
export const WRECKER_BOOM_OFFSET: readonly [number, number, number] = [19, 12, 8]

export const WRECKER_BALL_RADIUS = 4
export const WRECKER_BALL_SIZE: readonly [number, number, number] = [
  WRECKER_BALL_RADIUS * 2 + 1,
  WRECKER_BALL_RADIUS * 2 + 1,
  WRECKER_BALL_RADIUS * 2 + 1,
]
export const WRECKER_BALL_OFFSET: readonly [number, number, number] = [52, 3, 4]
export const WRECKER_ROPE_LENGTH = 30

export const WRECKER_HINGE_OFFSET: readonly [number, number, number] = [21.0, 12.0, 8.5]
export const WRECKER_BOOM_TIP_OFFSET: readonly [number, number, number] = [56.5, 42.0, 8.5]
export const WRECKER_BALL_ANCHOR_OFFSET: readonly [number, number, number] = [56.5, 12.0, 8.5]

// Solid material IDs from `engine/core/src/kinds.rs`.
const GLASS = 11
const STEEL = 12
const LAMP = 15
const kind = (material: number, colour = 0): number => material | (colour << 8)

const YELLOW = kind(STEEL, 60) // hue 4 (yellow), vivid
const AMBER = kind(STEEL, 50) // hue 3 (warm amber), vivid
const DARK = kind(STEEL, 13) // dark steel / tyres / forged ball
const GUNMETAL = kind(STEEL, 11) // medium-dark steel deck
const CAB_GLASS = kind(GLASS, 0)
const HEADLAMP = kind(LAMP, 0)

export interface WreckerAttachmentPreset {
  readonly cells: Int32Array
  readonly size: Vec3
  readonly low: Vec3
  readonly solidCells: number
}

export interface WreckerRigAnchors {
  readonly hingePivot: Vec3
  readonly boomTip: Vec3
  readonly ballAnchor: Vec3
  readonly ropeLen: number
}

export interface WreckerRigPreset {
  readonly low: Vec3
  readonly chassis: Making
  readonly boom: WreckerAttachmentPreset
  readonly ball: WreckerAttachmentPreset
  readonly anchors: WreckerRigAnchors
}

export interface WreckerRigInstance {
  readonly handle: number
  readonly chassis: Thing
  readonly boomId: number
  readonly ballId: number
  readonly hingeId: number
  readonly ropeId: number
  readonly low: Vec3
  alive: boolean
  jointsIntact: boolean
  anchors: WreckerAnchorPair | null
}

export interface RoadworkRigDeps {
  /** Living vehicle controller used ONLY for the drivable chassis (grants the single driver seat). */
  readonly alive: Pick<Living, 'spawn' | 'vanish'>
  /** Sends worker bridge asks (`spawnAttachment`, `wreckerAssemble`, `wreckerSlew`, `wreckerStop`, `wreckerRemove`, `vanish`). */
  readonly send: (ask: Ask) => void
  /** Optional wake hook called after posting non-tick orders so an idle solver steps. */
  readonly wake?: () => void
}

export interface SpawnRigOptions {
  readonly signal?: AbortSignal
}

export interface RoadworkRigController {
  spawn(low: readonly [number, number, number], opts?: SpawnRigOptions): Promise<WreckerRigInstance | null>
  heard(answer: Answer, broke?: readonly number[]): void
  slew(rig: WreckerRigInstance, command: number): boolean
  stop(rig: WreckerRigInstance): boolean
  remove(rig: WreckerRigInstance, opts?: { readonly removeBodies?: boolean }): boolean
  queryAnchors(rig: WreckerRigInstance): boolean
  byChassis(chassis: Thing | number | null | undefined): WreckerRigInstance | null
  reset(): void
  readonly active: readonly WreckerRigInstance[]
  readonly pendingCount: number
  readonly trackedHandleCount: number
}

const isFiniteVec3 = (v: readonly [number, number, number]): boolean =>
  Number.isFinite(v[0]) && Number.isFinite(v[1]) && Number.isFinite(v[2])

const isValidBodyId = (id: number): boolean =>
  Number.isInteger(id) && id > 0 && id <= 0xffff_ffff

const addVec3 = (base: readonly [number, number, number], off: readonly [number, number, number]): Vec3 => [
  base[0] + off[0],
  base[1] + off[1],
  base[2] + off[2],
]

/** Heavy ballasted four-foot wheeled crane carrier (`42 x 10 x 18`, `+X` front) with a single forward driver seat. */
export function wreckerChassis(low: readonly [number, number, number]): Making {
  const size: Vec3 = [WRECKER_CHASSIS_SIZE[0], WRECKER_CHASSIS_SIZE[1], WRECKER_CHASSIS_SIZE[2]]
  const [w, h, d] = size
  const cells = new Int32Array(w * h * d)
  const set = (x: number, y: number, z: number, k: number) => {
    cells[x + w * (z + d * y)] = k
  }

  // 1. Heavy lower carrier frame & flat steel deck (y = 2..5, z = 1..16, x = 0..41).
  for (let y = 2; y <= 5; y++) {
    for (let z = 1; z <= 16; z++) {
      for (let x = 0; x <= 41; x++) {
        if (x !== 0 && x !== 41 && z !== 1 && z !== 16 && y !== 2 && y !== 5) continue
        if (y === 2) {
          set(x, y, z, DARK)
        } else if (y === 5) {
          set(x, y, z, x >= 27 ? DARK : GUNMETAL)
        } else if (x === 0) {
          set(x, y, z, (y + z) % 2 === 0 ? YELLOW : DARK)
        } else if (x === 41) {
          set(x, y, z, DARK)
        } else {
          const hazard = x < 8 && x % 2 === 0 ? AMBER : YELLOW
          set(x, y, z, y === 3 ? DARK : hazard)
        }
      }
    }
  }
  // Front headlamps on bumper.
  for (const z of [3, 4, 13, 14]) {
    for (const y of [3, 4]) set(41, y, z, HEADLAMP)
  }

  // 2. Four heavy wheeled assemblies proud of the lower hull (z = 0 and z = 17, y = 0..5).
  for (const x0 of [4, 32]) {
    for (const z of [0, 17]) {
      for (let x = x0; x < x0 + 6; x++) {
        for (let y = 0; y < 6; y++) {
          const chamfer = (x === x0 || x === x0 + 5) && (y === 0 || y === 5)
          if (!chamfer) set(x, y, z, DARK)
        }
      }
    }
  }

  // 3. Rear ballast / counterweight block (x = 0..9, y = 6..8, z = 1..16; stays well below boom at y = 12).
  for (let y = 6; y <= 8; y++) {
    for (let z = 1; z <= 16; z++) {
      for (let x = 0; x <= 9; x++) {
        if (x !== 0 && x !== 9 && z !== 1 && z !== 16 && y !== 8) continue
        const topRim = y === 8 && (x === 0 || x === 9 || z === 1 || z === 16)
        const rearStripe = x === 0 && (y + z) % 2 === 0
        set(x, y, z, rearStripe ? YELLOW : topRim ? AMBER : DARK)
      }
    }
  }

  // 4. Central turntable pedestal beneath the hinge pivot (x = 18..24, y = 6..8, z = 6..11).
  for (let y = 6; y <= 8; y++) {
    for (let z = 6; z <= 11; z++) {
      for (let x = 18; x <= 24; x++) {
        if (x !== 18 && x !== 24 && z !== 6 && z !== 11 && y !== 8) continue
        set(x, y, z, y === 8 ? YELLOW : GUNMETAL)
      }
    }
  }

  // 5. Forward operator cab (x = 27..40, y = 6..9, z = 1..16; top at y = 9 leaves 2 cells clear under boom at y = 12).
  for (let y = 6; y <= 9; y++) {
    for (let z = 1; z <= 16; z++) {
      for (let x = 27; x <= 40; x++) {
        if (x !== 27 && x !== 40 && z !== 1 && z !== 16 && y !== 9) continue
        const frontGlass = x === 40 && y >= 7 && y <= 8 && z >= 2 && z <= 15
        const sideGlass = (z === 1 || z === 16) && y >= 7 && y <= 8 && x >= 29 && x <= 38
        const rearGlass = x === 27 && y >= 7 && y <= 8 && z >= 4 && z <= 13
        set(x, y, z, frontGlass || sideGlass || rearGlass ? CAB_GLASS : YELLOW)
      }
    }
  }
  // Roof work beacon flush with cab roof (y = 9).
  set(27, 9, 8, HEADLAMP)
  set(27, 9, 9, HEADLAMP)

  const foot = (x: number, z: number, steers: boolean): Foot => ({
    at: [x, 3, z],
    reach: 6,
    steers,
    drives: !steers,
  })

  return {
    name: ROADWORK_RIG_NAME,
    modelId: ROADWORK_RIG_MODEL_ID,
    powertrain: 'combustion',
    controls: 'drive',
    size,
    cells,
    low: [low[0], low[1], low[2]],
    // Single driver seat only (no passenger seats; boom and ball never enter `alive`).
    seats: [[33.5, 6.0, 5.5]],
    eye: [33.5, 8.0, 5.5],
    motor: {
      front: 0,
      grip: 1.3,
      power: 60,
      top: 200,
      steer: 0.55,
      hover: 0,
      lift: 0,
      upright: 0,
      turns: 0,
      jump: 0,
      tough: 200,
      sport: 0,
      heavy: 1,
      mass: {
        mass: WRECKER_CHASSIS_MASS_KG,
        com: [WRECKER_CHASSIS_COM[0], WRECKER_CHASSIS_COM[1], WRECKER_CHASSIS_COM[2]],
      },
      feet: [
        foot(7, 1, false),
        foot(7, 17, false),
        foot(35, 1, true),
        foot(35, 17, true),
      ],
    },
  }
}

/** Clear-of-hull L-shaped steel crane boom (`40 x 32 x 2`, starts 2 cells above the chassis roof). */
export function wreckerBoom(chassisLow: readonly [number, number, number]): WreckerAttachmentPreset {
  const size: Vec3 = [WRECKER_BOOM_SIZE[0], WRECKER_BOOM_SIZE[1], WRECKER_BOOM_SIZE[2]]
  const [w, h, d] = size
  const cells = new Int32Array(w * h * d)
  let solidCells = 0
  const set = (x: number, y: number, z: number, k: number) => {
    const idx = x + w * (z + d * y)
    if (cells[idx] === 0 && k !== 0) solidCells++
    cells[idx] = k
  }

  // Vertical turntable mast column above chassis center.
  for (let y = 0; y < 30; y++) {
    for (let z = 0; z < 2; z++) {
      for (let x = 1; x < 3; x++) {
        set(x, y, z, y < 3 || y >= 28 ? DARK : YELLOW)
      }
    }
  }
  // Horizontal outboard jib arm clear above walls and chassis cab.
  for (let y = 30; y < 32; y++) {
    for (let z = 0; z < 2; z++) {
      for (let x = 0; x < 40; x++) {
        const k = x >= 36 ? DARK : y === 31 && x % 4 < 2 ? AMBER : YELLOW
        set(x, y, z, k)
      }
    }
  }

  return {
    cells,
    size,
    low: addVec3(chassisLow, WRECKER_BOOM_OFFSET),
    solidCells,
  }
}

/** Solid forged voxel steel wrecking ball (radius 4 cells, 257 > 60 solid steel cells). */
export function wreckerBall(chassisLow: readonly [number, number, number]): WreckerAttachmentPreset {
  const r = WRECKER_BALL_RADIUS
  const side = r * 2 + 1
  const size: Vec3 = [side, side, side]
  const cells = new Int32Array(side * side * side)
  const r2 = r * r
  let solidCells = 0
  for (let y = 0; y < side; y++) {
    const dy = y - r
    for (let z = 0; z < side; z++) {
      const dz = z - r
      for (let x = 0; x < side; x++) {
        const dx = x - r
        if (dx * dx + dy * dy + dz * dz <= r2) {
          cells[x + side * (z + side * y)] = DARK
          solidCells++
        }
      }
    }
  }

  return {
    cells,
    size,
    low: addVec3(chassisLow, WRECKER_BALL_OFFSET),
    solidCells,
  }
}

/** Matching world-space hinge pivot, outboard jib tip, ball top pole, and 30-cell cable length. */
export function wreckerAnchors(chassisLow: readonly [number, number, number]): WreckerRigAnchors {
  return {
    hingePivot: addVec3(chassisLow, WRECKER_HINGE_OFFSET),
    boomTip: addVec3(chassisLow, WRECKER_BOOM_TIP_OFFSET),
    ballAnchor: addVec3(chassisLow, WRECKER_BALL_ANCHOR_OFFSET),
    ropeLen: WRECKER_ROPE_LENGTH,
  }
}

/** Builds the complete reusable 3-body construction crane / wrecking-ball rig preset at `chassisLow`. */
export function wreckerRigPreset(chassisLow: readonly [number, number, number]): WreckerRigPreset {
  const low: Vec3 = [Math.round(chassisLow[0]), Math.round(chassisLow[1]), Math.round(chassisLow[2])]
  return {
    low,
    chassis: wreckerChassis(low),
    boom: wreckerBoom(low),
    ball: wreckerBall(low),
    anchors: wreckerAnchors(low),
  }
}

interface PendingRigAttempt {
  readonly epoch: number
  readonly rigHandle: number
  readonly boomHandle: number
  readonly ballHandle: number
  readonly low: Vec3
  readonly anchors: WreckerRigAnchors
  chassis: Thing | null
  chassisSettled: boolean
  boomId: number | null
  ballId: number | null
  assembleSent: boolean
  done: boolean
  cleanupSignal: (() => void) | null
  resolve: (rig: WreckerRigInstance | null) => void
}

interface AbortedAssembly {
  readonly epoch: number
  readonly chassis: Thing
  readonly boomId: number
  readonly ballId: number
}

/**
 * Multi-body wrecking-ball rig orchestrator (#2541 Slice 4).
 *
 * Spawns the drivable chassis through `alive.spawn` (giving it the normal driver seat),
 * spawns the boom and wrecking ball through `spawnAttachment` (never entering the living seat queue),
 * waits until all three body IDs arrive before sending `wreckerAssemble`, and cleans up cleanly
 * on partial spawn failure, `AbortSignal` cancellation, or world reset (`reset()`).
 */
export function createRoadworkRigController(deps: RoadworkRigDeps): RoadworkRigController {
  let worldEpoch = 0
  let nextAttachmentHandle = 1
  let nextRigHandle = 1

  const activeRigs = new Map<number, WreckerRigInstance>()
  const pendingAttempts = new Set<PendingRigAttempt>()
  const pendingAttachments = new Map<number, { readonly attempt: PendingRigAttempt; readonly role: 'boom' | 'ball' }>()
  const pendingAssemblies = new Map<number, PendingRigAttempt>()
  const abortedAttachments = new Map<number, number>() // attachmentHandle -> worldEpoch
  const abortedAssemblies = new Map<number, AbortedAssembly>()

  const safeVanishBody = (id: number): void => {
    if (!isValidBodyId(id)) return
    deps.send({ vanish: id })
  }

  const safeVanishChassis = (thing: Thing | null): void => {
    if (!thing || !thing.alive || !isValidBodyId(thing.id)) return
    deps.alive.vanish(thing)
  }

  const finishAttempt = (attempt: PendingRigAttempt, result: WreckerRigInstance | null): void => {
    if (attempt.done) return
    attempt.done = true
    pendingAttempts.delete(attempt)
    attempt.cleanupSignal?.()
    attempt.cleanupSignal = null
    attempt.resolve(result)
  }

  const failOrAbortAttempt = (attempt: PendingRigAttempt, preserveLateCleanup: boolean): void => {
    if (attempt.done) return

    const wasAssembling = attempt.assembleSent && pendingAssemblies.delete(attempt.rigHandle)
    const boomStillPending = pendingAttachments.delete(attempt.boomHandle)
    const ballStillPending = pendingAttachments.delete(attempt.ballHandle)

    if (wasAssembling && preserveLateCleanup && attempt.chassis && attempt.boomId && attempt.ballId) {
      // Wait for `wreckerAssembled` in the same world epoch to dismantle joints + vanish bodies cleanly.
      abortedAssemblies.set(attempt.rigHandle, {
        epoch: attempt.epoch,
        chassis: attempt.chassis,
        boomId: attempt.boomId,
        ballId: attempt.ballId,
      })
      finishAttempt(attempt, null)
      return
    }

    if (wasAssembling && !preserveLateCleanup) {
      // World reset while assembly was in flight: queue `wreckerRemove` + direct vanishes synchronously
      // so both successful and rejected assembly paths leave zero surviving joints or bodies.
      deps.send({ wreckerRemove: { handle: attempt.rigHandle, removeBodies: true } })
    }

    // Track still-in-flight sibling attachment replies in the same world epoch so late arrivals are vanished.
    if (preserveLateCleanup) {
      if (boomStillPending) abortedAttachments.set(attempt.boomHandle, attempt.epoch)
      if (ballStillPending) abortedAttachments.set(attempt.ballHandle, attempt.epoch)
    }

    // Immediately vanish any bodies already received (distinct IDs only).
    const vanished = new Set<number>()
    if (attempt.ballId && isValidBodyId(attempt.ballId)) {
      vanished.add(attempt.ballId)
      safeVanishBody(attempt.ballId)
    }
    if (attempt.boomId && isValidBodyId(attempt.boomId) && !vanished.has(attempt.boomId)) {
      vanished.add(attempt.boomId)
      safeVanishBody(attempt.boomId)
    }
    if (attempt.chassis && attempt.chassis.alive && isValidBodyId(attempt.chassis.id)) {
      vanished.add(attempt.chassis.id)
      safeVanishChassis(attempt.chassis)
    }

    if (vanished.size > 0 || wasAssembling) deps.wake?.()
    finishAttempt(attempt, null)
  }

  const maybeAssemble = (attempt: PendingRigAttempt): void => {
    if (attempt.done || attempt.assembleSent) return
    if (!attempt.chassisSettled || attempt.boomId === null || attempt.ballId === null) return

    const chassis = attempt.chassis
    const boomId = attempt.boomId
    const ballId = attempt.ballId
    const chassisOk = Boolean(chassis && chassis.alive && isValidBodyId(chassis.id))
    const idsDistinct =
      chassisOk &&
      isValidBodyId(boomId) &&
      isValidBodyId(ballId) &&
      chassis!.id !== boomId &&
      chassis!.id !== ballId &&
      boomId !== ballId

    if (!idsDistinct) {
      failOrAbortAttempt(attempt, true)
      return
    }

    attempt.assembleSent = true
    pendingAssemblies.set(attempt.rigHandle, attempt)
    const msg: Ask = {
      wreckerAssemble: {
        handle: attempt.rigHandle,
        chassis: chassis!.id,
        boom: boomId,
        ball: ballId,
        hingePivot: [...attempt.anchors.hingePivot],
        boomTip: [...attempt.anchors.boomTip],
        ballAnchor: [...attempt.anchors.ballAnchor],
        ropeLen: attempt.anchors.ropeLen,
      },
    }
    try {
      deps.send(msg)
      deps.wake?.()
    } catch {
      pendingAssemblies.delete(attempt.rigHandle)
      attempt.assembleSent = false
      failOrAbortAttempt(attempt, true)
    }
  }

  const dismantleActiveRig = (rig: WreckerRigInstance, removeBodies: boolean): boolean => {
    if (!rig.alive || activeRigs.get(rig.handle) !== rig) return false
    activeRigs.delete(rig.handle)
    rig.alive = false
    rig.jointsIntact = false
    rig.anchors = null
    deps.send({ wreckerRemove: { handle: rig.handle, removeBodies } })
    if (removeBodies) safeVanishChassis(rig.chassis)
    deps.wake?.()
    return true
  }

  return {
    spawn(low, opts) {
      if (!isFiniteVec3(low) || opts?.signal?.aborted) return Promise.resolve(null)

      const preset = wreckerRigPreset(low)
      const epoch = worldEpoch
      const rigHandle = nextRigHandle++
      const boomHandle = nextAttachmentHandle++
      const ballHandle = nextAttachmentHandle++

      return new Promise<WreckerRigInstance | null>((resolve) => {
        const attempt: PendingRigAttempt = {
          epoch,
          rigHandle,
          boomHandle,
          ballHandle,
          low: preset.low,
          anchors: preset.anchors,
          chassis: null,
          chassisSettled: false,
          boomId: null,
          ballId: null,
          assembleSent: false,
          done: false,
          cleanupSignal: null,
          resolve,
        }
        pendingAttempts.add(attempt)
        pendingAttachments.set(boomHandle, { attempt, role: 'boom' })
        pendingAttachments.set(ballHandle, { attempt, role: 'ball' })

        const signal = opts?.signal
        if (signal) {
          const onAbort = () => {
            if (attempt.epoch !== worldEpoch) return
            failOrAbortAttempt(attempt, true)
          }
          signal.addEventListener('abort', onAbort, { once: true })
          attempt.cleanupSignal = () => signal.removeEventListener('abort', onAbort)
        }

        // 1. Spawn drivable chassis via `alive.spawn` so it enters the living seat queue.
        let chassisPromise: Promise<Thing>
        try {
          chassisPromise = deps.alive.spawn(preset.chassis)
        } catch {
          failOrAbortAttempt(attempt, true)
          return
        }

        void chassisPromise.then(
          (thing) => {
            if (attempt.epoch !== worldEpoch) return
            attempt.chassisSettled = true
            attempt.chassis = thing
            if (attempt.done) {
              // Attempt already failed or aborted earlier in this world epoch — vanish late-arriving chassis.
              safeVanishChassis(thing)
              return
            }
            if (!thing || !thing.alive || !isValidBodyId(thing.id)) {
              failOrAbortAttempt(attempt, true)
              return
            }
            maybeAssemble(attempt)
          },
          () => {
            if (attempt.epoch !== worldEpoch) return
            attempt.chassisSettled = true
            failOrAbortAttempt(attempt, true)
          },
        )

        // 2 & 3. Spawn non-boardable boom and ball via Slice 3 `spawnAttachment` worker bridge.
        try {
          deps.send({
            spawnAttachment: {
              handle: boomHandle,
              cells: preset.boom.cells,
              size: [...preset.boom.size],
              low: [...preset.boom.low],
            },
          })
          deps.send({
            spawnAttachment: {
              handle: ballHandle,
              cells: preset.ball.cells,
              size: [...preset.ball.size],
              low: [...preset.ball.low],
            },
          })
          deps.wake?.()
        } catch {
          failOrAbortAttempt(attempt, true)
        }
      })
    },

    heard(answer, broke) {
      // 1. Attachment spawn replies (`Answer.attachment` — never `Answer.spawned`).
      if (answer.attachment !== undefined) {
        const { handle, id } = answer.attachment
        const abortedEpoch = abortedAttachments.get(handle)
        if (abortedEpoch !== undefined) {
          abortedAttachments.delete(handle)
          if (abortedEpoch === worldEpoch && isValidBodyId(id)) {
            safeVanishBody(id)
            deps.wake?.()
          }
        } else {
          const entry = pendingAttachments.get(handle)
          if (entry) {
            pendingAttachments.delete(handle)
            const { attempt, role } = entry
            if (attempt.epoch === worldEpoch && !attempt.done) {
              if (role === 'boom') attempt.boomId = id
              else attempt.ballId = id
              if (!isValidBodyId(id)) {
                failOrAbortAttempt(attempt, true)
              } else {
                maybeAssemble(attempt)
              }
            }
          }
        }
      }

      // 2. Rig assembly replies (`Answer.wreckerAssembled`).
      if (answer.wreckerAssembled !== undefined) {
        const { handle, ok, hinge, rope } = answer.wreckerAssembled
        const aborted = abortedAssemblies.get(handle)
        if (aborted) {
          abortedAssemblies.delete(handle)
          if (aborted.epoch === worldEpoch) {
            if (ok) {
              deps.send({ wreckerRemove: { handle, removeBodies: true } })
              safeVanishChassis(aborted.chassis)
            } else {
              safeVanishBody(aborted.ballId)
              safeVanishBody(aborted.boomId)
              safeVanishChassis(aborted.chassis)
            }
            deps.wake?.()
          }
        } else {
          const attempt = pendingAssemblies.get(handle)
          if (attempt) {
            pendingAssemblies.delete(handle)
            if (attempt.epoch === worldEpoch && !attempt.done) {
              const validRig =
                ok &&
                isValidBodyId(hinge) &&
                isValidBodyId(rope) &&
                attempt.chassis !== null &&
                attempt.chassis.alive &&
                isValidBodyId(attempt.chassis.id) &&
                attempt.boomId !== null &&
                attempt.ballId !== null
              if (!validRig) {
                if (ok) {
                  deps.send({ wreckerRemove: { handle, removeBodies: true } })
                }
                failOrAbortAttempt(attempt, true)
              } else {
                const rig: WreckerRigInstance = {
                  handle,
                  chassis: attempt.chassis!,
                  boomId: attempt.boomId!,
                  ballId: attempt.ballId!,
                  hingeId: hinge,
                  ropeId: rope,
                  low: [...attempt.low],
                  alive: true,
                  jointsIntact: true,
                  anchors: [
                    [...attempt.anchors.boomTip],
                    [...attempt.anchors.ballAnchor],
                  ],
                }
                activeRigs.set(handle, rig)
                finishAttempt(attempt, rig)
              }
            }
          }
        }
      }

      // 3. Streamed moving world-space cable anchors (`Answer.wreckerAnchors`).
      if (answer.wreckerAnchors) {
        for (const item of answer.wreckerAnchors) {
          const rig = activeRigs.get(item.handle)
          if (!rig || !rig.alive) continue
          if (item.anchors === null) {
            rig.anchors = null
            rig.jointsIntact = false
          } else {
            rig.anchors = [
              [item.anchors[0][0], item.anchors[0][1], item.anchors[0][2]],
              [item.anchors[1][0], item.anchors[1][1], item.anchors[1][2]],
            ]
          }
        }
      }

      // 4. Body loss notifications (`told.broke`): mark joint chain lost if any rig body broke or vanished.
      if (broke && broke.length > 0 && activeRigs.size > 0) {
        for (const rig of activeRigs.values()) {
          if (!rig.alive) continue
          for (let i = 0; i < broke.length; i++) {
            const id = broke[i]
            if (id === rig.chassis.id || id === rig.boomId || id === rig.ballId) {
              rig.jointsIntact = false
              rig.anchors = null
              if (id === rig.chassis.id) rig.alive = false
              break
            }
          }
        }
      }
    },

    slew(rig, command) {
      if (!rig.alive || !rig.jointsIntact || activeRigs.get(rig.handle) !== rig) return false
      if (!Number.isFinite(command)) return false
      const clamped = Math.max(-1, Math.min(1, command))
      deps.send({ wreckerSlew: { handle: rig.handle, command: clamped } })
      deps.wake?.()
      return true
    },

    stop(rig) {
      if (!rig.alive || activeRigs.get(rig.handle) !== rig) return false
      deps.send({ wreckerStop: rig.handle })
      deps.wake?.()
      return true
    },

    remove(rig, opts) {
      return dismantleActiveRig(rig, opts?.removeBodies !== false)
    },

    queryAnchors(rig) {
      if (!rig.alive || activeRigs.get(rig.handle) !== rig) return false
      deps.send({ wreckerAnchors: rig.handle })
      return true
    },

    byChassis(chassis) {
      if (chassis === null || chassis === undefined) return null
      const id = typeof chassis === 'number' ? chassis : chassis.id
      if (!isValidBodyId(id)) return null
      for (const rig of activeRigs.values()) {
        if (rig.alive && rig.chassis.id === id) return rig
      }
      return null
    },

    reset() {
      worldEpoch++
      for (const rig of [...activeRigs.values()]) {
        dismantleActiveRig(rig, true)
      }
      activeRigs.clear()
      for (const attempt of [...pendingAttempts]) {
        failOrAbortAttempt(attempt, false)
      }
      pendingAttempts.clear()
      pendingAttachments.clear()
      pendingAssemblies.clear()
      abortedAttachments.clear()
      abortedAssemblies.clear()
    },

    get active() {
      return [...activeRigs.values()]
    },

    get pendingCount() {
      return pendingAttempts.size
    },

    get trackedHandleCount() {
      return (
        activeRigs.size +
        pendingAttachments.size +
        pendingAssemblies.size +
        abortedAttachments.size +
        abortedAssemblies.size
      )
    },
  }
}
