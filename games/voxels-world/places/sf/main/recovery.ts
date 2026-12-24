import { actions } from '../../../../../engine/page/actions.ts'
import { ON as BAY_ON, STREAM, ground as bayGround, holds, unpin } from '../../../../../engine/page/bay.ts'
import type { Hud } from '../../../../../engine/page/hud.ts'
import type { Input } from '../../../../../engine/page/input.ts'
import type { Living, Thing } from '../../../../../engine/page/living.ts'
import type { LandingGroundAsk } from '../../../../../engine/page/mover.ts'
import { snapToRoad } from '../../../../../engine/page/gps.ts'
import type { MapData } from '../../../../../engine/page/nav-data.ts'
import type { Me } from '../../../../../engine/page/person.ts'
import type { PlayerDeath } from '../../../../../engine/page/damage-events.ts'
import {
  BEDROCK_Y, facilityNear, FAR_OUT, footingAt, headingSearch, inBay, landingGround, landingSearch, LEVEL_BAND, nearestLandingSearch, ON_FOOT_LANDING, openLandingSearch, shoreNear, stuckDetector, tipped, topOf, waterEntry, WATERLINE,
  type Column, type Footprint, type Landing, type OpenLanding, type RecoveryGround, type Search, type WaterPlace,
} from '../../../../../engine/page/player-recovery.ts'
import type { Pose } from '../../../../../engine/page/realms.ts'
import { wasmView } from '../../../../../engine/page/wasm.ts'
import { headingQuat, M, type Core } from '../../../../../engine/page/main/types.ts'

type RecoveryReason = 'unstuck' | 'shore' | 'busted' | 'wasted'
/**
 * One move recovery made, for the flight recorder (`recovery_move`, #1924): why, where the player was as they were moved
 * and where they landed (metres, to 0.1 m), and how far across the ground that was, as the mover's `bayJumpCells` counts
 * a jump. A trace then never has to guess what a jump was.
 */
export interface RecoveryMove {
  kind: RecoveryReason
  from: [number, number, number]
  to: [number, number, number]
  distM: number
  /** The player was moved in their car, not on foot. */
  car: boolean
}
const tenth = (cells: number) => Math.round(cells / M * 10) / 10
/** A move as `RecoveryMove` tells it, from two points in cells. */
export function recoveryMove(kind: RecoveryReason, from: readonly number[], to: readonly number[], car: boolean): RecoveryMove {
  const distM = tenth(Math.hypot(to[0] - from[0], to[2] - from[2]))
  return { kind, from: [tenth(from[0]), tenth(from[1]), tenth(from[2])], to: [tenth(to[0]), tenth(to[1]), tenth(to[2])], distM, car }
}
type FacilityOutcome = 'busted' | 'wasted'

/**
 * What recovery is doing right now. Exactly one holds at a time.
 *
 * - `idle`: nothing is happening. Frames watch for water and jams.
 * - `waitingForMap`: an arrest or death is owed and the map that names its destination has not loaded. Play stays free.
 * - `fading`, `searching`, `staging`, `placing`: one move that holds the player: black out, find a landing,
 *   load its ground, put the player there. Together they are the busy states.
 * - `cooldown`: a move could not finish. Wait two seconds before the next automatic try.
 */
export type RecoveryState = 'idle' | 'waitingForMap' | 'fading' | 'searching' | 'staging' | 'placing' | 'cooldown'

/** A busy state ends in one of these. */
const LEAVE: readonly RecoveryState[] = ['idle', 'waitingForMap', 'cooldown']
/** Every move between states. `go` rejects anything else. */
export const RECOVERY_EDGES: Readonly<Record<RecoveryState, readonly RecoveryState[]>> = {
  idle: ['waitingForMap', 'fading'],
  waitingForMap: ['idle', 'fading'],
  fading: ['searching', ...LEAVE],
  searching: ['staging', ...LEAVE],
  // A landing that became occupied while its ground loaded goes back to searching once.
  staging: ['placing', 'searching', ...LEAVE],
  placing: LEAVE,
  cooldown: ['idle', 'fading'],
}
const BUSY: ReadonlySet<RecoveryState> = new Set(['fading', 'searching', 'staging', 'placing'])

/** An arrest or death asks this many times for the ground that shows its landing has a way out, then takes the best one it can see. */
const GROUND_TRIES = 3
/** The pause between automatic tries, in wall time. */
const COOLDOWN_MS = 2000
/** The shared map loader retries on its own. Asking again sooner only queues requests. */
const MAP_ASK_MS = 2500
/** After this long without the map, an arrest or death goes to clear ground instead of waiting for a destination. */
const MAP_GIVE_UP_MS = 12_000
/** How long the screen stays black before a landing search starts. */
const FADE_MS = 160
/**
 * The Bay is somewhere to swim (#2372), so the shore move only fetches who cannot get out by themselves: a driver still
 * seated this long (seconds) after the whole car went under, or a swimmer this long past `FAR_OUT`. Going in at speed,
 * a car is under for a second or so and comes up again.
 */
const LOST_FOR = 5
/** A death keeps its WASTED banner up this long in total, counted from the fatal hit. */
const WASTED_HOLD_MS = 2800
/** The player stays held a moment after the move so the first frame there is already settled. */
const SETTLE_MS = 130

interface RecoveryOptions {
  core: Core
  inner(): object
  controls: Input
  me: Me
  alive: Living
  pose: Pose
  home: Column
  hud: Hud
  map(): MapData | null
  ensureMap(): Promise<boolean>
  available(): boolean
  racing(): boolean
  /** False where something else (a shared world) owns recovery. */
  localRecovery?: boolean
  promptAllowed(): boolean
  outcomePending(): boolean
  occupied(x: number, y: number, z: number, radius: number, ignore: Thing | null): boolean
  prepare(x: number, z: number, radius: number): Promise<(() => void) | null>
  jumpEye(to: Partial<Pose>): void
  onRelocate(): void
  /** Recovery moved the player (telemetry's `recovery_move`). */
  onMoved?(move: RecoveryMove): void
  /** The ridden car went into the Bay: its middle (cells), and how hard, 0 to 1 (#2362). Told in races and shared worlds too. */
  onWaterEntry?(at: readonly [number, number, number], strength: number): void
  /** An arrest or death finished its move. */
  onFacilityRecovered?(): void
  /** A death was owed a recovery. */
  onPlayerDeath?(): void
  /** Called after each move between states, for tests. */
  onTransition?(from: RecoveryState, to: RecoveryState): void
}

interface Choice { land: Landing; destination: string; keepCar: boolean; level?: number; /** The heading to arrive with. */ yaw: number }

/** One move, from the request to the placement. Dropping it from `job` cancels it. */
interface Job {
  reason: RecoveryReason
  from: Column
  /** Asked for from the Bay, where the nearest clear ground is a shore, however far. */
  ashore: boolean
  car: Thing | null
  seated: ReturnType<Living['where']> | null
  at: ReadonlyArray<number> | undefined
  yaw: number
  /** Wheel offsets for a car facing the given heading. */
  wheelsFor(heading: number): Column[] | undefined
  body: Footprint
  ground: RecoveryGround
  footGround: RecoveryGround
  choice: Choice | null
  confirmed: Landing | null
  /** Searches so far. A landing can be lost while its ground loads, and the search then runs once more. */
  attempt: number
  /** The search stopped without an answer for a reason that clears itself: the map, or the destination's tiles. */
  deferred: 'map' | 'tiles' | null
  releaseInput: (() => void) | null
  releaseGround: (() => void) | null
}

/** A search gives the page back after this long, so frames, sound and the network go on behind the black screen. */
const SLICE_MS = 6
/** Lets everything else the page has waiting run. A timer would add 4 ms to every slice. */
const breathe = () => new Promise<void>((resolve) => {
  const { port1, port2 } = new MessageChannel()
  port1.onmessage = () => { port1.close(); resolve() }
  port2.postMessage(null)
})
/** Runs a search a slice at a time. Null once the move it was for is gone. */
export async function inSlices<T>(search: Search<T>, live: () => boolean): Promise<T | null> {
  for (;;) {
    const until = performance.now() + SLICE_MS
    do {
      const step = search.next()
      if (step.done) return step.value
    } while (performance.now() < until)
    await breathe()
    if (!live()) return null
  }
}

/** The page's tiles. `need` adds what it waited on to `pins`, and those stay until `unpin`. */
interface Tiles {
  holds: typeof holds
  need(core: object, x0: number, z0: number, x1: number, z1: number, cell: number, within: number, mode: 'staged', pins: object[]): Promise<unknown>
  unpin?(pins: object[]): void
}
const pageTiles: Tiles = {
  holds, unpin,
  need: (core, x0, z0, x1, z1, cell, within, mode, pins) => bayGround(core, x0, z0, x1, z1, cell, within, pins, mode),
}

const drive = (thing: Thing | null): thing is Thing => !!thing?.alive && (thing.controls ?? 'drive') === 'drive'
const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))
const isOutcome = (reason: RecoveryReason): reason is FacilityOutcome => reason === 'busted' || reason === 'wasted'
let nextLandingId = 0

/** The mover holds these tiles until the placement and its release have reached its queue. */
export function stageRecoveryGround(worker: Worker, x: number, z: number, radius: number): Promise<(() => void) | null> {
  const id = ++nextLandingId
  const channel = new MessageChannel()
  const release = () => { worker.postMessage({ finishLanding: id }) }
  return new Promise((resolve) => {
    const finish = (loaded: boolean) => {
      clearTimeout(timeout)
      channel.port1.close()
      if (!loaded) release()
      resolve(loaded ? release : null)
    }
    const timeout = setTimeout(() => finish(false), 2500)
    channel.port1.onmessage = (event: MessageEvent<boolean>) => finish(event.data === true)
    const prepareLanding: LandingGroundAsk = { id, x, z, radius, reply: channel.port2 }
    try {
      worker.postMessage({ prepareLanding }, [channel.port2])
    } catch {
      clearTimeout(timeout)
      channel.port1.close()
      channel.port2.close()
      resolve(null)
    }
  })
}

/** Solo recovery owns the move from request through placement. Reset invalidates any outstanding tile/map work. */
export function createRecovery(o: RecoveryOptions, tiles: Tiles = pageTiles) {
  const { core, controls, me, alive, pose } = o
  const scrim = document.createElement('div')
  scrim.id = 'recovery-fade'
  scrim.setAttribute('aria-hidden', 'true')
  const wastedBanner = document.createElement('div')
  wastedBanner.id = 'recovery-wasted'
  wastedBanner.setAttribute('role', 'status')
  wastedBanner.hidden = true
  document.body.append(scrim, wastedBanner)
  const prompt = document.createElement('div')
  prompt.id = 'recovery-prompt'
  prompt.hidden = true
  const label = document.createElement('span')
  label.setAttribute('role', 'status')
  const touch = document.createElement('button')
  touch.type = 'button'
  touch.className = 'vx-button'
  touch.textContent = 'Unstuck'
  prompt.append(label, touch)
  document.body.append(prompt)

  let state: RecoveryState = 'idle'
  let job: Job | null = null
  /** An arrest or death that is owed a destination. It survives Unstuck, cooldowns and waits for the map. */
  let pending: { kind: FacilityOutcome; from: Column } | null = null
  let cooldownUntil = 0
  /** The earliest an owed arrest or death may start again after a failed move. Unstuck moves leave it alone. */
  let retryAt = 0
  /** When what is owed first had a map request in flight. Only a new `release` clears it, not a move or a cooldown. */
  let waitingSince: number | null = null
  let mapGaveUp = false
  /** Tries of what is owed that ended with its ground still loading. A new `release` clears it. */
  let groundTries = 0
  /**
   * The tiles the last search asked for. They stay through the pause before a retry too: a phone keeps few, and would
   * otherwise let go of the destination's between tries, to show the place the player is leaving.
   */
  let pins: object[] = []
  const dropPins = () => {
    const old = pins
    pins = []
    if (old.length) tiles.unpin?.(old)
  }
  let wastedAt = 0
  const mapAsk = { loading: false, nextAt: 0 }
  /** What each frame learns about the player. One reset clears it all; `lastDry` outlives a move and only a reset forgets it. */
  const sense = { lost: 0, sampled: 0, embedded: false, stuck: false, lastDry: null as Column | null }
  /** No shore comes within `FAR_OUT` nor falls behind it before a swimmer has gone `holds` cells from here: the map is read again only then. */
  let offShore: { x: number; z: number; far: boolean; holds: number } | null = null
  const jam = stuckDetector()
  const entry = waterEntry()
  const clearSense = () => {
    sense.lost = sense.sampled = 0
    sense.stuck = sense.embedded = false
    jam.reset()
  }

  const loaded = (x: number, z: number, radius: number) => tiles.holds(o.inner(), x - radius, z - radius, x + radius, z + radius, 1)
  const solid = (x: number, y: number, z: number) => core.world_solid ? Boolean(core.world_solid(x, y, z)) : Boolean(core.world_kind(x, y, z))
  /** Whether a cell holds someone in it: a wall does, a bush they wade through does not (#1447). */
  const stops = (x: number, y: number, z: number) => core.world_stops ? Boolean(core.world_stops(x, y, z)) : solid(x, y, z)
  const waterAt = (x: number, y: number, z: number, line: number): WaterPlace => {
    if (!BAY_ON || y >= line) return 'above'
    const tunnel = core.bay_tunnel_y?.(x, z) ?? -Infinity
    if ((y >= tunnel && y < tunnel + 55) || !loaded(x, z, 0)) return 'covered'
    return inBay(core, x, y, z) ? 'bay' : 'shallow'
  }
  /** Asks for the map now and then until it comes. */
  const askMap = (now: number) => {
    if (mapAsk.loading || now < mapAsk.nextAt) return
    mapAsk.loading = true
    void o.ensureMap().catch(() => false).finally(() => {
      mapAsk.loading = false
      mapAsk.nextAt = performance.now() + MAP_ASK_MS
    })
  }
  /** Whether a swimmer is further out than anyone should have to swim back. Without the map nobody knows. */
  const farOut = (x: number, z: number) => {
    if (offShore && Math.hypot(x - offShore.x, z - offShore.z) < offShore.holds) return offShore.far
    const map = o.map()
    if (!map) { askMap(performance.now()); return false }
    const shore = shoreNear(map, { x, z }), off = shore ? Math.hypot(shore.x - x, shore.z - z) : 0
    offShore = { x, z, far: off > FAR_OUT, holds: Math.max(10, Math.abs(off - FAR_OUT)) }
    return offShore.far
  }
  const available = () => o.available() && !o.racing()
  /** Where the Bay is on, the map names every destination, so an arrest or death waits for it. Elsewhere it goes on without one. */
  const mapMissing = () => BAY_ON && !mapGaveUp && !o.map()
  const ready = () => available() && !o.outcomePending() && !BUSY.has(state) && (!me.on || !!me.feet)
  const canRecover = () => o.localRecovery !== false && ready() && (!pending || mapMissing() || performance.now() < retryAt)
  /** The job is still the live one and the world still allows it. */
  const current = (move: Job) => job === move && available()

  const releaseHold = (to: RecoveryState) => {
    if (BUSY.has(to) || !job) return
    job.releaseInput?.()
    scrim.classList.remove('covered')
    clearSense()
    if (job.deferred !== 'tiles') dropPins()
    job = null
  }
  const releaseGround = (move: Job) => {
    move.releaseGround?.()
    move.releaseGround = null
  }
  const noticeMap = () => o.hud.notice(pending?.kind === 'busted' ? 'Finding the nearest police station…' : 'Finding the nearest hospital…', 3000)

  /** Entry and exit actions for each state. A busy state that hands over to another busy state keeps the hold. */
  const behaviour: Record<RecoveryState, { enter?(): void; exit?(to: RecoveryState): void }> = {
    idle: {},
    waitingForMap: {},
    cooldown: {
      enter() { cooldownUntil = performance.now() + COOLDOWN_MS },
    },
    fading: {
      enter() {
        const move = job!
        prompt.hidden = true
        move.releaseInput = controls.push({ name: 'recovery', solid: true, every: true, neutralMovement: true, key: () => true, use: () => true, move: () => true })
        scrim.classList.add('covered')
        step(move, async () => {
          await wait(FADE_MS)
          if (proceed(move)) go('searching')
        })
      },
      exit: releaseHold,
    },
    searching: {
      enter() {
        const move = job!
        move.attempt++
        step(move, async () => {
          const choice = await search(move)
          if (!proceed(move)) return
          if (move.deferred === 'map') { pending = { kind: move.reason as FacilityOutcome, from: move.from }; settle(); return }
          if (move.deferred === 'tiles') { retry(move); return }
          if (!choice) {
            retry(move, move.reason === 'unstuck' ? 'No clear ground nearby.' : 'No clear ground found. Try Unstuck again.')
            return
          }
          move.choice = choice
          go('staging')
        })
      },
      exit: releaseHold,
    },
    staging: {
      enter() {
        const move = job!
        step(move, async () => {
          const choice = move.choice!
          const footprint = choice.keepCar ? move.body : ON_FOOT_LANDING
          const { x, z } = choice.land
          const release = await o.prepare(x, z, footprint.radius)
          // A reset or a new move already ran this move's exit, so nothing else will release these tiles.
          if (job !== move) { release?.(); return }
          move.releaseGround = release
          if (!proceed(move)) return
          if (!release) { retry(move, 'Ground is still loading. Try Unstuck again.'); return }
          // Traffic or a world edit can enter the footprint while the mover stages its terrain.
          const moving = choice.keepCar && move.car?.alive && alive.riding === move.car
          const confirmed = await inSlices(landingSearch(moving ? move.ground : move.footGround, x, z, footprint, BAY_ON, choice.level), () => current(move))
          if (!proceed(move)) return
          if (confirmed) { move.confirmed = confirmed; go('placing'); return }
          if (move.attempt < 2) go('searching')
          else retry(move, 'The landing became blocked. Try Unstuck again.')
        })
      },
      exit(to) {
        if (to !== 'placing' && job) releaseGround(job)
        releaseHold(to)
      },
    },
    placing: {
      enter() {
        const move = job!
        step(move, async () => {
          place(move)
          await wait(move.reason === 'wasted' ? Math.max(SETTLE_MS, WASTED_HOLD_MS - (performance.now() - wastedAt)) : SETTLE_MS)
          if (job !== move) return
          settle()
          if (move.reason === 'wasted') hideBanner()
          if (isOutcome(move.reason)) o.onFacilityRecovered?.()
        })
      },
      exit(to) {
        if (job) releaseGround(job)
        releaseHold(to)
      },
    },
  }

  const go = (to: RecoveryState) => {
    const from = state
    if (to === from) return
    if (!RECOVERY_EDGES[from].includes(to)) throw new Error(`Recovery cannot go from ${from} to ${to}.`)
    behaviour[from].exit?.(to)
    state = to
    o.onTransition?.(from, to)
    behaviour[to].enter?.()
  }
  /** Where a finished move rests: still waiting for a map, or idle. */
  const settle = () => go(pending && mapMissing() ? 'waitingForMap' : 'idle')
  const hideBanner = () => {
    wastedBanner.hidden = true
    wastedBanner.textContent = ''
  }
  /** The move could not finish. An arrest or death keeps its place in line; Unstuck and shore say so. */
  const retry = (move: Job, message?: string) => {
    if (isOutcome(move.reason)) {
      pending ??= { kind: move.reason, from: move.from }
      retryAt = performance.now() + COOLDOWN_MS
    } else if (message) o.hud.notice(message, 3000)
    go('cooldown')
  }
  /** After an await: false once a reset took the move, or the world stopped allowing it (an arrest is then queued again). */
  const proceed = (move: Job) => {
    if (job !== move) return false
    if (available()) return true
    if (isOutcome(move.reason) && !pending) {
      pending = { kind: move.reason, from: move.from }
      retryAt = performance.now() + COOLDOWN_MS
      go('cooldown')
    } else settle()
    return false
  }
  const step = (move: Job, work: () => Promise<void>) => {
    work().catch((error) => {
      if (job !== move) return
      if (!proceed(move)) return
      console.warn('Player recovery could not finish:', error)
      retry(move, 'Recovery could not finish. Try Unstuck again.')
    })
  }

  const begin = (reason: RecoveryReason, origin?: Column) => {
    if (!ready()) return
    const initialRide = alive.riding, seated = initialRide ? alive.where(initialRide) : null
    const feet = me.feet
    const at = seated?.at ?? feet?.at
    const from = origin ?? { x: at?.[0] ?? pose.x * M, z: at?.[2] ?? pose.z * M }
    const ashore = reason === 'shore' || (reason === 'unstuck' && !!at &&
      waterAt(Math.round(at[0]), Math.round(at[1]), Math.round(at[2]), seated ? WATERLINE.car : WATERLINE.foot) === 'bay')
    const car = (reason === 'unstuck' || reason === 'shore') && drive(initialRide) && seated ? initialRide : null
    const yaw = seated ? Math.atan2(seated.front[0], -seated.front[2]) : feet?.yaw ?? pose.yaw
    const comX = seated?.com?.[0] ?? (car?.size[0] ?? 0) / 2
    const comZ = seated?.com?.[2] ?? (car?.size[2] ?? 0) / 2
    /** Where each wheel sits relative to the car's center when it faces `heading`. */
    const wheelsFor = (heading: number) => {
      if (!car) return undefined
      const rotation = headingQuat(car.motor.front, heading - Math.PI / 2)
      const sin = 2 * rotation[1] * rotation[3], cos = 1 - 2 * rotation[1] ** 2
      return car.motor.feet.map(({ at }) => {
        const x = at[0] - comX, z = at[2] - comZ
        return { x: x * cos + z * sin, z: z * cos - x * sin }
      })
    }
    const wheels = wheelsFor(yaw)
    const body: Footprint = car ? {
      // A damaged car's center of mass can shift away from the center of its hull.
      radius: Math.ceil(Math.max(Math.hypot(car.size[0], car.size[2]) * 0.6,
        Math.hypot(Math.max(comX, car.size[0] - comX), Math.max(comZ, car.size[2] - comZ))) + 2),
      height: Math.ceil(car.size[1] + 10),
      rise: 5,
      wheels,
    } : ON_FOOT_LANDING
    const groundFor = (moving: Thing | null): RecoveryGround => ({
      loaded, ground: core.ground_at, feet: core.feet_at, under: core.world_under, kind: core.world_kind,
      // Read when asked: the map can arrive while a search is under way. A map without roads knows no streets.
      street: (x, z, reach) => {
        const map = o.map()
        const road = map?.roadGrid ? snapToRoad(map, x / M, z / M, reach / M, true) : null
        return road && { x: road.x * M, z: road.z * M }
      },
      tunnel: core.bay_tunnel_y,
      taken: (x, y, z, radius) => o.occupied(x, y, z, radius, moving),
      occupied(x, y, z, radius, height) {
        const width = radius * 2 + 1
        // Stay within the solver's byte limit even for long vehicles.
        const slab = Math.max(1, Math.floor(262144 / (width * width)))
        for (let dy = 1; dy <= height; dy += slab) {
          const rows = Math.min(slab, height - dy + 1)
          const ptr = core.world_solid_box?.(x - radius, y + dy, z - radius, 1, width, rows, width)
          if (ptr) {
            if (wasmView(Uint8Array, core.memory, ptr, width * rows * width).includes(1)) return true
          } else {
            for (let dz = -radius; dz <= radius; dz++) for (let dx = -radius; dx <= radius; dx++) {
              for (let h = dy, end = dy + rows; h < end; h++) if (solid(x + dx, y + h, z + dz)) return true
            }
          }
        }
        return false
      },
    })
    const ground = groundFor(car)
    job = {
      reason, from, ashore, car, seated, at, yaw, wheelsFor, body, ground, footGround: car ? groundFor(null) : ground,
      choice: null, confirmed: null, attempt: 0, deferred: null, releaseInput: null, releaseGround: null,
    }
    go('fading')
  }

  /** Looks for a landing once the ground it would judge is in, or has been waited for long enough. */
  const searchThere = async (move: Job, center: Column, { nearest = center, min = 0, onFoot = false } = {}): Promise<OpenLanding | null> => {
    const body = onFoot ? ON_FOOT_LANDING : move.body
    const x = Math.round(center.x), z = Math.round(center.z), r = landingGround(body)
    const fresh: object[] = []
    // Asked for even when it is in, so that it stays while the search takes its turns. Loading the full view while black would delay the move for nothing.
    try { await tiles.need(o.inner(), x - r, z - r, x + r + 1, z + r + 1, 1, 2500, 'staged', fresh) } finally {
      // A reset or a new move may hold tiles of its own by now.
      if (job === move) { dropPins(); pins = fresh } else tiles.unpin?.(fresh)
    }
    return current(move) ? inSlices(openLandingSearch(onFoot ? move.footGround : move.ground, center, nearest, body, BAY_ON, min), () => current(move)) : null
  }
  /**
   * The arrest or death goes to the nearest map place of its kind. Its tiles may still be loading. With no landing at
   * all the move waits for them. With one whose way out cannot be seen yet it waits a few tries, so that a tile that
   * never comes cannot hold the player.
   */
  const landingAtFacility = async (move: Job, center: Column) => {
    const landing = await searchThere(move, center)
    if (landing?.way === 'open' || !current(move)) return landing
    if (loaded(Math.round(center.x), Math.round(center.z), landingGround(move.body))) return landing
    if (landing && ++groundTries >= GROUND_TRIES) return landing
    move.deferred = 'tiles'
    return null
  }
  const search = async (move: Job): Promise<Choice | null> => {
    const { reason, from, ashore, car, seated, at, body, ground } = move
    let destination = '', land: Landing | null = null, keepCar = !!car, level: number | undefined
    if (isOutcome(reason)) {
      const map = o.map()
      if (!map && mapMissing()) {
        move.deferred = 'map'
        return null
      }
      const facility = map && facilityNear(map.places, reason === 'busted' ? 'police' : 'hospital', from)
      if (facility) {
        land = await landingAtFacility(move, { x: facility.x * M, z: facility.z * M })
        if (land) destination = facility.name
      }
    } else {
      const min = reason === 'unstuck' ? Math.max(10, body.radius) : 0
      if (reason === 'unstuck' && at && !ashore) {
        const floor = Math.round(at[1] - (seated?.com?.[1] ?? 0))
        const gx = Math.round(from.x), gz = Math.round(from.z)
        const tunnel = core.bay_tunnel_y?.(gx, gz) ?? -Infinity
        if (floor > core.ground_at(gx, gz) + LEVEL_BAND || Math.abs(tunnel - floor) <= LEVEL_BAND) {
          land = await inSlices(nearestLandingSearch(ground, from, from, body, BAY_ON, min, floor), () => current(move))
          if (land) level = floor
        }
      }
      land ??= await searchThere(move, from, { min })
      // A narrow bank may fit a person even when the car cannot land there.
      if (current(move) && !land && ashore && car) {
        land = await searchThere(move, from, { onFoot: true })
        if (land) keepCar = false
      }
      if (current(move) && !land && ashore) {
        if (!o.map()) await Promise.race([o.ensureMap(), wait(1800)])
        const map = o.map(), shore = map ? shoreNear(map, from) : null
        if (current(move) && shore) {
          land = await searchThere(move, shore, { nearest: from })
          // A seawall or pier may have room to stand but no room to park the vehicle.
          if (!land && car && current(move)) {
            land = await searchThere(move, shore, { nearest: from, onFoot: true })
            if (land) keepCar = false
          }
        }
      }
    }
    if (move.deferred) return null
    if (reason !== 'unstuck' || ashore) {
      if (current(move) && !land && sense.lastDry) land = await searchThere(move, sense.lastDry)
      if (current(move) && !land) land = await searchThere(move, o.home)
    }
    if (!land || !current(move)) return null
    // Arrive facing open ground. The heading the player had can point at a wall, or at the water they just left.
    // A landing on a deck or in a tunnel keeps its heading: the street-level ground query cannot judge it.
    const yaw = level !== undefined ? move.yaw
      : await inSlices(headingSearch(keepCar ? ground : move.footGround, land, move.yaw, keepCar ? body : ON_FOOT_LANDING, BAY_ON), () => current(move))
    return yaw === null ? null : { land, destination, keepCar, level, yaw }
  }

  /** Put the player on the confirmed landing. */
  const place = (move: Job) => {
    const { x, y, z } = move.confirmed!
    const { destination, keepCar } = move.choice!
    const { car, seated, reason } = move
    const moving = keepCar && car?.alive && alive.riding === car && seated
    // The landing was confirmed with the wheels at the old heading. Turned, they must still stand on level ground, or the car keeps the old heading.
    const open = move.choice!.yaw
    const turns = !moving || footingAt(move.ground, x, z, { ...move.body, wheels: move.wheelsFor(open) }, BAY_ON, move.choice!.level) !== null
    const yaw = turns ? open : move.yaw
    // Where the player is now, not where the move was asked from: an owed arrest or death leaves play free meanwhile.
    // A rider has no feet, whether or not what they ride comes along.
    const at = (alive.riding ? alive.where(alive.riding)?.at : me.feet?.at) ?? [pose.x * M, pose.y * M, pose.z * M]
    if (moving) {
      // The solver's place command clears velocity, spin and water stall while retaining damage and the rider.
      alive.place(car, [x, y + (seated.com?.[1] ?? car.size[1] / 2) + 5, z], headingQuat(car.motor.front, yaw - Math.PI / 2))
    } else {
      me.walk(false)
      me.down(0)
      me.standOff = 0
      o.jumpEye({ x: x / M, y: (y + 18.5) / M, z: z / M, yaw, pitch: 0 })
      me.walk(true, STREAM)
      // Take the normal exit path, preserving the prepared foot spawn and stopping the car radio.
      if (alive.riding) alive.mount(null, { keepEyePosition: true })
    }
    // The player is already there. A hook that throws must not send this move round again.
    try { o.onRelocate() } catch (error) { console.warn('Player recovery hook failed:', error) }
    try { o.onMoved?.(recoveryMove(reason, at, [x, y, z], Boolean(moving))) } catch (error) { console.warn('Player recovery telemetry failed:', error) }
    sense.lastDry = { x, z }
    o.hud.notice(destination ? (reason === 'busted' ? `Released at ${destination}.` : `Recovered at ${destination}.`)
      : move.ashore ? 'Back on dry ground.'
      : isOutcome(reason) && mapGaveUp ? 'The city map did not load. Moved to clear ground.' : 'Moved to clear ground.', 3200)
  }

  const unstuck = () => {
    if (!canRecover()) return false
    begin('unstuck')
    return true
  }
  const release = (kind: FacilityOutcome, from: Column) => {
    // A move already under way, or one already owed, takes this one's place.
    if (BUSY.has(state) || pending) return
    pending = { kind, from }
    retryAt = 0
    waitingSince = null
    mapGaveUp = false
    groundTries = 0
    if (kind === 'wasted') {
      wastedAt = performance.now()
      wastedBanner.hidden = false
      wastedBanner.textContent = 'WASTED'
      o.onPlayerDeath?.()
    }
    // An arrest does not wait out a failed shore move.
    if (state === 'cooldown') go('idle')
    if (state === 'idle' && mapMissing()) {
      go('waitingForMap')
      noticeMap()
    }
  }
  const reset = () => {
    pending = null
    retryAt = 0
    mapGaveUp = false
    groundTries = 0
    sense.lastDry = null
    dropPins()
    mapAsk.nextAt = 0
    go('idle')
    clearSense()
    hideBanner()
    scrim.classList.remove('covered')
    prompt.hidden = true
  }

  touch.addEventListener('click', unstuck)
  let key = actions.codeOf('unstuck')
  const keydown = (e: KeyboardEvent) => {
    if (!sense.stuck || !o.promptAllowed() || e.repeat || e.altKey || e.ctrlKey || e.metaKey) return false
    return unstuck()
  }
  let unbind = key ? controls.always(key, keydown) : undefined
  const unsubscribe = actions.onChange(() => {
    const next = actions.codeOf('unstuck')
    if (key === next) return
    unbind?.()
    key = next
    unbind = key ? controls.always(key, keydown) : undefined
  })

  return {
    get state() { return state },
    get busy() { return BUSY.has(state) },
    get facilityPending() { return pending !== null },
    canRecover,
    release,
    onDeath({ from }: PlayerDeath) {
      release('wasted', from)
    },
    unstuck,
    reset,
    /** Stops all recovery and removes what it added to the page. */
    dispose() {
      reset()
      unsubscribe()
      unbind?.()
      unbind = undefined
      touch.removeEventListener('click', unstuck)
      scrim.remove()
      wastedBanner.remove()
      prompt.remove()
    },
    frame(dt: number) {
      const now = performance.now()
      if (state === 'cooldown' && now >= cooldownUntil) go('idle')
      // What is owed keeps its own time, so it can start from a cooldown that a failed Unstuck or shore move began.
      if (dt > 0 && pending && ready() && now >= retryAt) {
        // The map is the only thing that can name a destination, but it must not hold an arrest or death forever.
        if (mapMissing() && waitingSince !== null && now - waitingSince >= MAP_GIVE_UP_MS) mapGaveUp = true
        if (!mapMissing()) {
          const { kind, from } = pending
          pending = null
          begin(kind, from)
          return
        }
        // Keep play available while the shared map loader retries. Fade only once it knows the destination.
        if (state === 'idle') go('waitingForMap')
        askMap(now)
        // The limit starts once a request is in flight, an earlier one included, so a pause or the loader's rest before it costs nothing.
        if (mapAsk.loading) waitingSince ??= now
      }
      const car = dt > 0 && drive(alive.riding) ? alive.riding : null
      const here = car ? alive.where(car) : null
      if (car && here) {
        const [x, y, z] = here.at
        const splashed = entry.tick(dt, car.id, x, y, z, waterAt(Math.round(x), Math.round(y), Math.round(z), WATERLINE.car))
        if (splashed) o.onWaterEntry?.(here.at, splashed)
      }
      if (dt <= 0 || !canRecover()) {
        prompt.hidden = true
        clearSense()
        return
      }
      const feet = me.feet
      const at = here?.at ?? feet?.at
      if (!at) { prompt.hidden = true; sense.stuck = false; jam.reset(); return }
      const x = Math.round(at[0]), y = Math.round(at[1]), z = Math.round(at[2])
      const overturned = !!here && tipped(here.rot) && (car?.state?.touches ?? 0) > 0
      const wet = waterAt(x, y, z, car ? WATERLINE.car : WATERLINE.foot) === 'bay'
      // Swimming is play, and so is a car afloat, whose door still opens (car-entry-runtime.ts). One out of breath dies of it (`onDrown`).
      const lost = wet && inBay(core, x, y, z, core.world_bedrock_y?.() ?? BEDROCK_Y) &&
        (car && here ? topOf(here.at, here.rot, car.size, here.com) < 0 : farOut(x, z))
      sense.lost = lost ? sense.lost + dt : 0
      if (sense.lost > LOST_FOR && state !== 'cooldown') { begin('shore'); return }
      if (!o.promptAllowed()) {
        prompt.hidden = true
        sense.stuck = sense.embedded = false
        sense.sampled = 0
        jam.reset()
        return
      }
      // Only sample embedded geometry and viable dry fallback columns at 5 Hz.
      sense.sampled -= dt
      if (sense.sampled <= 0) {
        sense.sampled = 0.2
        if (loaded(x, z, 0)) {
          sense.embedded = car ? stops(x, y, z) : !!feet && stops(x, y + 7, z) && stops(x, y + 12, z)
          if (BAY_ON && !wet && !sense.embedded && !overturned && !me.aloft && Math.abs(y - core.ground_at(x, z)) < 20) sense.lastDry = { x, z }
        } else sense.embedded = false
      }
      const motor = alive.wheelDrive
      const wantsMove = car ? (Math.abs(motor?.throttle ?? 0) > 0.2 && !motor?.handbrake) ||
        (overturned && Math.abs(motor?.steer ?? 0) > 0.2) :
        !me.aloft && (Math.hypot(...controls.stick) > 0.2 || actions.held(controls, 'moveForward') ||
          actions.held(controls, 'moveBack') || actions.held(controls, 'moveLeft') || actions.held(controls, 'moveRight'))
      sense.stuck = jam.tick(dt, car?.id ?? -me.id, x, y, z, wantsMove, sense.embedded)
      const device = controls.device
      const keyboard = device !== 'pad' && device !== 'touch'
      const text = sense.stuck ? (keyboard && key ? `Stuck? Press ${actions.glyph('unstuck', 'keyboard')} to recover` : device !== 'touch' ? 'Stuck? Open Menu and choose Unstuck' : '') :
        overturned ? (keyboard ? `Hold ${actions.glyph('moveLeft', 'keyboard')} or ${actions.glyph('moveRight', 'keyboard')} to flip` :
          device === 'pad' ? 'Hold the left stick sideways to flip' : 'Steer left or right to flip') : ''
      if (label.textContent !== text) label.textContent = text
      touch.hidden = !sense.stuck || device !== 'touch'
      prompt.hidden = !text && touch.hidden
    },
  }
}
