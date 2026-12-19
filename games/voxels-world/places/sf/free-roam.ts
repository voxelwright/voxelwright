// Solo SF street dares. No mission clock or order. A passing driver can
// cross the start at speed, turn away, or line up the very same vehicle.
import type { Thing, Living } from '../../../../engine/page/living.ts'
import type { Person } from '../../../../engine/page/people.ts'
import { BUST_IMPACT_SPEED, type StuntEngine, type StuntSpotter } from '../../../../engine/page/stunts.ts'
import { STRUCK_FIGURE_MASK, STRUCK_POST, STRUCK_ROAD_LOAD, type Told } from '../../../../engine/page/told.ts'
import { crashOn } from '../../../../engine/page/living/blows.ts'
import { along, BOARD_WIDTH, pickupSettled, type StreetSite } from './street-course.ts'
import { discontinuousDrive, streetTrace, type Ghost, type StreetRecords } from '../../../../engine/page/street-records.ts'
import { ATTEMPT_LIMIT, spotRecords } from './free-roam-records.ts'
import { DRIFT_ZONE, SPOTS, entry, project, streetFurniture, type SmashHit, type Spot } from './free-roam-spots.ts'

export { clearStart } from './free-roam-spots.ts'

type Phase = 'offer' | 'loading' | 'settling' | 'ready' | 'running' | 'bank' | 'result'
export interface Dare {
  spot: Spot
  phase: Phase
  message: string
  score: number
  pb: boolean
  distance: number
}

export interface StreetWorld extends StreetSite {
  alive: Pick<Living, 'riding' | 'where' | 'tune' | 'asleep'>
  stunts: StuntEngine
  available(ejected?: boolean): boolean
  wanted(): boolean
  warm(x: number, z: number): Promise<(() => void) | null>
  lineUp(spot: Spot, car: Thing): readonly [number, number, number] | null
  refill(id: number, share: number): void
  collapse(x: number, y: number, z: number, ax: number, az: number): number
  people(): readonly Person[]
  canSpeak(p: Person): boolean
  street(): string
  radio(words: string, place: string): boolean
}

export interface RoamHud {
  show(dare: Dare, best: number, wanted: boolean): void
  wipeout(spot: Spot): void
  hide(): void
  map(ctx: CanvasRenderingContext2D, map: Parameters<StreetRecords['mapLayer']>[1], spot: Spot, open: boolean, active: boolean): void
}

const START = 12 // metres, leave room for the car to settle before the timing line
const calls = {
  air: ['Did you see that landing?', 'All four wheels off the ground'],
  drift: ['That was sideways!', 'A long slide and a clean exit'],
  wreck: ['Ouch! Everyone okay?', 'Big crunch'],
  chain: ['Do that again!', 'Someone just linked a whole string of stunts'],
}

export function freeRoam(world: StreetWorld, hud: RoamHud, book = spotRecords()) {
  const { alive, stunts } = world
  const props = SPOTS.map(s => streetFurniture(world, s))
  const trace = streetTrace()
  let pending: Ghost | null = null
  let now = 0, since = 0, smashAt = 0, talkAt = 0, fmAt = 0
  let ride: Thing | null = null, near: Spot | null = null, ignored: Spot | null = null
  type Placement = { release?: (() => void) | null }
  let placement: Placement | null = null
  let dare: Dare | null = null, settled: ReturnType<typeof pickupSettled> | null = null
  let last: readonly number[] | null = null, prevS = NaN, prevT = 0
  let prevSpeed = 0, prevY = 0, prevYaw = 0, prevFeet = 0
  let speaker: { seed: number; text: string; until: number } | null = null

  function react(kind: keyof typeof calls, at: readonly number[]) {
    const [line, headline] = calls[kind]
    if (now >= talkAt) {
      let closest: Person | undefined, range = 270 // 27 m
      for (const p of world.people()) {
        if (p.inCar || p.ragdollPose || p.says || Math.abs(p.at[1] - at[1]) > 50 || !world.canSpeak(p)) continue
        const d = Math.hypot(p.at[0] - at[0], p.at[2] - at[2])
        if (d < range) { closest = p; range = d }
      }
      if (closest) {
        speaker = { seed: closest.seed, text: line, until: now + 2.6 }
        talkAt = now + 7
      }
    }
    if (now >= fmAt) {
      const place = near?.name || world.street() || 'San Francisco'
      if (world.radio(headline + ' near ' + place + '.', place)) fmAt = now + 18
    }
  }

  function releaseStart() {
    placement?.release?.()
    placement = null
    settled = null
  }
  function hide(dismiss = false) {
    if (dismiss && dare) ignored = dare.spot
    if (dare) hud.hide()
    dare = null
    pending = null
    releaseStart()
    prevS = NaN
    trace.reset()
  }
  function interrupt() {
    hide()
    near = ride = last = null
    stunts.spotter = null
  }
  function phase(next: Phase) {
    if (next === 'ready' || next === 'result') releaseStart()
    dare!.phase = next
    since = now
  }
  function finish(message: string) {
    if (!dare) return
    const ghost = pending ?? (message ? null : trace.finish())
    pending = null
    phase('result')
    dare.message = message
    if (message) { dare.score = 0; return }
    const pb = ghost && book.finish(dare.spot, dare.score, ghost)
    if (pb === null) { dare.message = 'Try a full run'; dare.score = 0; return }
    dare.pb = pb
  }

  function crash(big: boolean) {
    if (big && last) react('wreck', last)
    if (dare?.phase === 'running' || dare?.phase === 'bank') {
      // The driving panel and its retry action disappear on ejection.
      if (!ride?.alive || ride.state?.wrecked || alive.riding !== ride) hud.wipeout(dare.spot)
      finish('Wipeout')
    }
  }

  const spotter: StuntSpotter = {
    get awaitingBank() { return pending !== null },
    award(kind, metres, start) {
      if (!last || !ride || alive.riding !== ride) return
      if (metres >= (kind === 'air' ? 9 : 15)) react(kind, last)
      if (!dare || (dare.phase !== 'running' && dare.phase !== 'bank') || dare.spot.kind !== kind ||
        metres <= dare.score || trace.seconds > ATTEMPT_LIMIT) return
      const { spot } = dare, from = project(spot, start[0] / 10, start[2] / 10)
      const to = project(spot, last[0] / 10, last[2] / 10)
      const offset = from.s - entry(spot)
      if (kind === 'air' ? offset < -6 || offset > 9 || Math.abs(from.t) > 4.5 || to.s <= spot.mark || Math.abs(to.t) > 18
        : offset < 0 || offset > DRIFT_ZONE || Math.abs(from.t) > 14 || Math.abs(to.s - spot.mark) > 58 || Math.abs(to.t) > 30) return
      const candidate = trace.snapshot()
      if (!candidate) return
      pending = candidate
      dare.score = metres
      phase('bank')
    },
    crash(speed) {
      if (ride && alive.riding === ride && world.available() && !settled && dare?.phase !== 'loading') crash(speed >= 100)
    },
    settle(score) {
      if (score >= 1800 && last && ride && alive.riding === ride) react('chain', last)
      if (dare?.phase === 'bank') finish(score > 0 ? '' : 'Chain lost')
    },
  }

  function reward(label: string, points: number, fuel: number) {
    if (!ride || now < smashAt || !ride.alive || ride.state?.wrecked || stunts.phase === 'busted') return
    smashAt = now + 0.65
    world.refill(ride.id, fuel)
    stunts.smash(label, points)
  }
  const smash: SmashHit = (kind, x, y, z, spot, bits) => {
    if (kind === 'fence') {
      if (book.open(spot, bits)) reward('Shortcut open', 180, 0.15)
    } else if (kind === 'scaffold') {
      const front = ride && alive.where(ride)?.front
      const dir = front && front[0] * spot.ax + front[2] * spot.az < 0 ? -1 : 1
      const delayed = world.collapse(x, y, z, spot.ax * dir, spot.az * dir)
      reward(delayed ? 'Pursuit broken' : 'Scaffold smash', 320, 0.3)
    } else reward('Board smash', 110, 0.12)
  }

  // A phone or job can interrupt scoring while the car is still rolling.
  // Complete the physical break and remember only driver-made openings.
  const cutOnly: SmashHit = (kind, _x, _y, _z, spot, bits) => {
    if (kind === 'fence') book.open(spot, bits)
  }

  function contact(car: Thing, told: Pick<Told, 'ploughed' | 'struck' | 'broke'>, physicalOnly = false) {
    // A step the player submitted still cuts boards after they dismount.
    // Ejection by this very report can also trigger the wreck reaction.
    const broke = told.broke.includes(car.id)
    const active = !physicalOnly && car === ride && (alive.riding === car || (broke && !alive.riding)) &&
      last && !settled && dare?.phase !== 'loading' && world.available(broke)
    if (told.ploughed.length) for (const prop of props) prop.contact(car.id, told.ploughed, now, active ? smash : cutOnly)
    if (!active) return
    let impact = 0
    for (const hit of told.struck) {
      if (hit.a !== car.id && hit.b !== car.id || hit.flags & (STRUCK_ROAD_LOAD | STRUCK_FIGURE_MASK)) continue
      if (hit.flags & STRUCK_POST) reward('Post smash', 140, 0.15)
      else impact = Math.max(impact, crashOn(hit, car.id, alive.tune))
    }
    if (broke || car.state?.wrecked) crash(true)
    else if (impact > BUST_IMPACT_SPEED) crash(impact >= 100)
  }

  async function retry() {
    if (!dare || !ride || ride !== alive.riding || !world.available() || world.wanted() ||
      dare.phase === 'loading' || dare.phase === 'settling') return
    const spot = dare.spot
    phase('loading')
    dare.message = ''
    dare.score = 0
    dare.pb = false
    pending = null
    trace.reset()
    prevS = NaN
    // Tile loading has no authority to move a car. The next live frame owns
    // placement and checks custody, interruptions and the wanted level again.
    const request: Placement = {}
    placement = request
    const release = await world.warm(spot.x, spot.z).catch(() => null)
    if (placement === request) request.release = release
    else release?.()
  }

  function drive(dt: number, car: Thing, at: readonly number[], front: readonly number[], jumped: boolean) {
    if (!dare) return
    const { spot } = dare, age = now - since
    if (dare.phase === 'loading') {
      if (world.wanted() || age > 5 || placement?.release === null) return finish('Line unavailable')
      if (!placement?.release || !world.ready(spot.x, spot.z)) return
      const before = car.state, pos = world.lineUp(spot, car)
      if (!pos) return finish('Start blocked')
      settled = pickupSettled(before, ...pos)
      phase('settling')
      stunts.resetSession()
      return
    }
    if (dare.phase === 'settling') {
      if (settled?.(car.state, alive.where(car, 'solver')?.at, alive.asleep(car))) phase('ready')
      else if (age > 3) finish('Try lining up again')
      return
    }
    if (jumped) return hide(true)
    if (dare.phase === 'result') {
      if (age > 10) hide(true)
      return
    }
    // The camera draws ahead of the last physics step. A car may still
    // stop short even when the rendered bumper has passed the trap.
    if (spot.kind === 'speed') {
      const report = alive.where(car, 'solver')
      if (!report) {
        prevS = NaN
        if (dare.phase === 'running') finish('Try a full run')
        return
      }
      at = report.at
      front = report.front
    }
    const { s, t } = project(spot, at[0] / 10, at[2] / 10)
    const yaw = Math.atan2(front[0], -front[2])
    dare.distance = Math.ceil(Math.round((entry(spot) - s) * 10) / 10)
    if (dare.phase === 'offer' || dare.phase === 'ready') {
      if (Math.hypot(s, t) > 58 || (dare.phase === 'offer' && age > 14)) return hide(true)
      const crossed = prevS < START && s >= START && Math.abs(prevT) <= 7 && Math.abs(t) <= 6
      if (!crossed || front[0] * spot.ax + front[2] * spot.az < 0.55 || !car.state || car.state.feet < 2) {
        prevS = s; prevT = t; prevY = at[1]; prevYaw = yaw
        return
      }
      // Start the ghost on the line and charge only the part of this
      // frame that the driver spent beyond it.
      const f = (START - prevS) / (s - prevS)
      const { x, z } = along(spot, START, prevT + (t - prevT) * f)
      const heading = prevYaw + Math.atan2(Math.sin(yaw - prevYaw), Math.cos(yaw - prevYaw)) * f
      trace.begin(x * 10, prevY + (at[1] - prevY) * f, z * 10, heading)
      dt *= 1 - f
      phase('running')
    }
    if (spot.kind === 'speed') {
      const speed = car.state ? car.state.horizontalSpeed ?? Math.abs(car.state.speed) : 0
      if (s >= spot.mark && prevS < spot.mark) {
        // Clip the last sample to the gate. At speed one frame can carry
        // the car past a board, or past the deadline, after a clean crossing.
        const f = (spot.mark - prevS) / (s - prevS)
        const lateral = prevT + (t - prevT) * f
        const { x, z } = along(spot, spot.mark, lateral)
        const y = prevY + (at[1] - prevY) * f
        const heading = prevYaw + Math.atan2(Math.sin(yaw - prevYaw), Math.cos(yaw - prevYaw)) * f
        if (!trace.update(dt * f, x * 10, y, z * 10, heading)) return hide(true)
        if (trace.seconds > ATTEMPT_LIMIT + 1e-9) return finish('Time up')
        const feet = world.land.feet_at(Math.round(x * 10), Math.round(z * 10))
        // Wheel contacts are discrete. Use the nearer report, requiring
        // both to be grounded for a crossing exactly between reports.
        const after = car.state?.feet ?? 0
        const wheels = Math.abs(f - 0.5) < 1e-6 ? Math.min(prevFeet, after) : f < 0.5 ? prevFeet : after
        if (lateral < spot.boards[0] + BOARD_WIDTH / 2 || lateral > spot.boards[1] - BOARD_WIDTH / 2 ||
          !car.state || wheels < 2 || Math.abs(y - feet) > 20 ||
          Math.sin(heading) * spot.ax - Math.cos(heading) * spot.az < 0.6) return finish('Missed the trap')
        dare.score = (prevSpeed + (speed - prevSpeed) * f) * 0.36
        return finish('')
      }
      prevS = s; prevT = t; prevSpeed = speed; prevY = at[1]; prevYaw = yaw; prevFeet = car.state?.feet ?? 0
    }
    // The clock limits finding a stunt. After earning one the driver can
    // keep the chain alive anywhere, or improve the slide within the window.
    if (dt > 0 && trace.seconds <= ATTEMPT_LIMIT &&
      !trace.update(dt, at[0], at[1], at[2], yaw)) return hide(true)
    if (dare.phase === 'bank') return
    if (trace.seconds > ATTEMPT_LIMIT) return finish('Time up')
    if (s < -3 || Math.abs(t) > (spot.kind === 'drift' ? 30 : 18)) return finish('Off line')
    if (s > spot.mark + (spot.kind === 'air' ? 95 : 60)) finish(spot.kind === 'air' ? 'Missed the jump' : 'Slide between the boards')
  }

  function frame(dt: number, interrupted: boolean) {
    if (dt > 0 && dt <= 0.1) now += dt
    if (speaker && (interrupted || now >= speaker.until)) speaker = null
    const car = alive.riding
    if (interrupted || !car?.alive || car.state?.wrecked || (car.controls ?? 'drive') !== 'drive' || !world.available()) {
      if (ride) interrupt()
      return
    }
    if (dt === 0) return
    const pose = alive.where(car)
    if (!pose || !(dt > 0 && dt <= 0.1) || !pose.at.every(Number.isFinite)) return interrupt()
    if (car !== ride) { interrupt(); ride = car; stunts.spotter = spotter }
    const { at, front } = pose, x = at[0] / 10, z = at[2] / 10
    const jumped = !!last && discontinuousDrive(at[0] - last[0], at[1] - last[1], at[2] - last[2], dt)
    last = at
    if (ignored && Math.hypot(x - ignored.x, z - ignored.z) > 70) ignored = null
    near = null
    let range = 340
    for (let i = 0; i < SPOTS.length; i++) {
      const spot = SPOTS[i]
      const d = Math.hypot(spot.x - x, spot.z - z)
      if (d < range) { near = spot; range = d }
      props[i].prepare(x, z, now, d < 350 && spot.cut ? book.get(spot).gap : 0)
    }
    if (!dare && near && range <= 42 && near !== ignored && !world.wanted() && car.state && !jumped &&
      world.ready(near.x, near.z) && Math.abs(at[1] - world.land.feet_at(Math.round(x * 10), Math.round(z * 10))) < 25) {
      dare = { spot: near, phase: 'offer', message: '', score: 0, pb: false, distance: entry(near) }
      since = now
    }
    if (dare) {
      drive(dt, car, at, front, jumped)
      if (dare) hud.show(dare, book.get(dare.spot).best?.score ?? 0, world.wanted())
    }
  }

  return {
    frame, contact, retry,
    cancel() { hide(true) },
    get visible() { return !!dare },
    get current() { return dare },
    reset() { speaker = ignored = null; interrupt(); for (const p of props) p.reset() },
    speak(person: Person) {
      if (speaker?.seed === person.seed && !person.says && !person.inCar && world.canSpeak(person)) person.says = speaker.text
    },
    mapLayer(ctx: CanvasRenderingContext2D, map: Parameters<StreetRecords['mapLayer']>[1]) {
      const spot = dare?.spot ?? near
      if (!spot) return
      const { gap, best } = book.get(spot)
      hud.map(ctx, map, spot, !!gap, !!dare)
      if (best && (dare?.phase === 'running' || dare?.phase === 'bank')) trace.paint(ctx, map, best.ghost, true)
    },
  }
}

export type FreeRoam = ReturnType<typeof freeRoam>
