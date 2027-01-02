// Riding together (#2447): which seat of a car this page's person takes, how they are asked for it, and what a passenger's
// keys do. The seats and their names are engine/rules/car-seats.ts's, and who has which is the world's to say
// (engine/rules/things.ts): here a seat is asked for first and sat in once the world says yes.
import { actions } from "../../../engine/page/actions.ts"
import { TOO_FAST } from "../../../engine/page/hud-enter.ts"
import type { Rode, Seat } from "../../../engine/page/link.ts"
import type { Thing } from "../../../engine/page/living/types.ts"
import { seatsOf, sideOf } from "../../../engine/rules/car-seats.ts"
import type { LivingShared } from "./state.ts"

/** A place in a car: its name, its place in the record's list, and where the feet go (cells from the low corner). */
export interface NamedSeat { seat: Seat; n: number; at: [number, number, number] }

/** The key held this long takes the seat beside the wheel, not the wheel (seconds). */
const HOLD = 0.32
/** Faster than this nobody steps out without being asked twice (cells a second), and how long the first asking counts (seconds). */
const STEP_OUT = 30, TWICE = 3
/** The wheel asked for while its driver is still climbing out is theirs once it is free, if that is this soon (seconds). */
const MEANT = 3
/** The world has this long to answer who may sit where (ms). */
const ANSWER = 4000
/** Said when the world has this page's person somewhere else yet: after two jumps by the map within ten seconds (rules/honest-place.ts). */
export const LAGS = 'The city is still catching up with where you are. Try again in a few seconds.'
/** The words for a seat asked for and not had. */
const REFUSED: Record<Exclude<Rode, 'ok'>, string> = {
  full: 'Someone has that seat.',
  far: LAGS,
  fast: TOO_FAST,
  gone: 'It is not there any more.',
  down: 'The world has stopped for a moment. Try again soon.',
  unheard: 'No answer from the world. Try again.',
}

export function createLivingSeats(ls: LivingShared) {
  // (One request at a time: until the world has answered it, nothing else is got into, or the answer would sit them down
  // in the middle of that.)
  let asking = false, asked = 0, latest: Thing | null = null, pressed: { thing: Thing; held: number } | null = null, wheel = false, jump = -Infinity, meant = -Infinity, clock = 0

  const seats = (thing: Thing): NamedSeat[] => {
    // (A shared world names the seats its record has. One with none has a driver and nobody else.)
    const all = seatsOf({ scheme: thing.controls ?? 'drive', seats: thing.seats, size: thing.size, motor: thing.motor }) as NamedSeat[]
    return thing.ref && !thing.seats?.length ? all.slice(0, 1) : all
  }
  const company = (thing: Thing) => (thing.ref ? ls.o.world?.aboard?.(thing.ref) ?? [] : [])
  const driver = (thing: Thing) => company(thing).find((p) => p.seat === 'driver')
  /** The free passenger seat whose door is nearest to where someone stands. */
  const nearest = (thing: Thing): Seat | null => {
    const had = company(thing), body = ls.o.body?.() ?? [ls.o.pose.x * ls.M, ls.o.pose.y * ls.M, ls.o.pose.z * ls.M], long = thing.motor.front < 2
    let best: Seat | null = null, least = Infinity
    for (const s of seats(thing)) {
      if (s.seat === 'driver' || had.some((p) => p.seat === s.seat)) continue
      const wide = thing.size[long ? 2 : 0], at: [number, number, number] = [s.at[0], s.at[1], s.at[2]]
      at[long ? 2 : 0] = at[long ? 2 : 0] < wide / 2 ? 0 : wide
      const door = ls.placeOf(thing, at)
      const far = door ? Math.hypot(door[0] - body[0], door[2] - body[2]) : 0
      if (far < least) { least = far; best = s.seat }
    }
    return best
  }
  const shared = (thing: Thing) => !!ls.o.world && !!thing.ref

  /** What the prompt says of a thing beside the player, where it is not simply theirs to drive. */
  const words = (thing: Thing): string | null => {
    const at = shared(thing) ? driver(thing) : undefined
    if (!at) return null
    const name = at.name.trim().slice(0, 24) || 'the driver', seat = nearest(thing)
    return !seat ? `No seat free with ${name}` : seat === 'front' ? `Get in beside ${name}` : `Get in behind ${name}`
  }

  const refuse = (said: Rode) => { if (said !== 'ok') ls.o.hud.notice(REFUSED[said], 3500) }
  const board = async (thing: Thing, seat: Seat): Promise<boolean> => {
    if (asking || !thing.alive) return false
    const world = shared(thing) ? ls.o.world! : null, aboard = ls.riding === thing
    if (aboard && ls.seatName === seat) return true
    if (ls.riding && !aboard) return false
    const giveBack = () => { if (world) void world.ride(thing.ref!, false); return false }
    if (!aboard && seat === 'driver') { ls.enterThing(thing); return true }
    if (world) {
      asking = true
      latest = thing
      const n = ++asked, answer = world.ride(thing.ref!, true, seat)
      let timer: ReturnType<typeof setTimeout> | undefined
      const said = await Promise.race([answer, new Promise<Rode>((done) => { timer = setTimeout(() => done('unheard'), ANSWER) })]).finally(() => { clearTimeout(timer); asking = false })
      // An answer nobody waits for any more is no seat: it is given back, unless they have asked for one in that car since.
      if (said === 'unheard') void answer.then((late) => { if (late === 'ok' && ls.riding !== thing && (n === asked || latest !== thing)) giveBack() })
      if (said !== 'ok') { if (said === 'unheard' && !aboard) giveBack(); refuse(said); return false }
      // They got into something else, or the car went, while the world was asked.
      if (aboard ? ls.riding !== thing : !!ls.riding || !thing.alive) return giveBack()
    }
    if (aboard) { ls.moveOver(seat); return true }
    const way = ls.o.onEnterSeat?.(thing, seat, sideOf(seat))
    if (way === 'busy') return giveBack()
    if (way) return true
    ls.mount(thing, { byPlayer: true, seat, granted: true })
    return true
  }
  /** The seat beside the wheel, or behind it: what a held key, or a key at a driven car, asks for. */
  const asPassenger = (thing: Thing) => {
    const seat = nearest(thing)
    if (seat) void board(thing, seat)
    else refuse('full')
  }
  /** The wheel of a thing, unless the world is being asked for a seat. */
  const toWheel = (thing: Thing) => { if (!asking) ls.enterThing(thing) }
  /** The enter key goes down beside a thing. Tapped, it is the wheel if that is free; held, or with a driver there, the seat of the nearest door. */
  const press = (thing: Thing) => {
    if (asking) return
    if (!shared(thing)) toWheel(thing)
    else if (driver(thing)) asPassenger(thing)
    else if (nearest(thing)) pressed = { thing, held: 0 }
    else toWheel(thing)
  }

  /** On foot, each frame: a key that went down is let go or held long enough. */
  const onFoot = (dt: number) => {
    if (!pressed) return
    const { thing } = pressed
    pressed.held += dt
    if (ls.near !== thing || !thing.alive) pressed = null
    else if (!actions.held(ls.o.input, 'vehicle')) { pressed = null; toWheel(thing) }
    else if (pressed.held >= HOLD) { pressed = null; asPassenger(thing) }
  }

  /** The world gave their seat in a thing to somebody else while this page was silent: they are put out of it, or stop on their way to it. */
  const lost = (ref: string) => {
    if (ls.riding?.ref === ref) ls.mount(null)
    else if (!ls.o.onLostSeat?.(ref)) return
    ls.o.hud.notice('Someone took your seat while you were away.', 4000)
  }

  const wheelFree = (thing: Thing) => !driver(thing)
  /** In a passenger's seat, each frame: whether the wheel has come free, said once. */
  const riding = (thing: Thing, dt: number) => {
    clock += dt
    const free = wheelFree(thing)
    if (free === wheel) return
    wheel = free
    ls.showButtons(ls.schemeNow)
    ls.refreshCard?.()
    if (free && clock - meant < MEANT) { meant = -Infinity; void board(thing, 'driver') }
    else if (free && !ls.coarse.matches) ls.o.hud.notice(`The wheel is free. Press ${actions.glyph('vehicleAction')} to drive.`, 5000)
  }
  /** The one radio of a shared car (engine/page/sound/car-radio.ts). */
  const listen = (thing: Thing, dt: number) => { if (shared(thing)) ls.o.audio?.sharedRadio?.({ id: thing.ref!, driving: ls.seatName === 'driver', others: () => company(thing) }, dt) }
  /** They sat down in a seat. */
  const sat = (thing: Thing) => { pressed = null; wheel = wheelFree(thing); jump = meant = -Infinity }
  /** A passenger asks to get out. A car at speed is asked about once more. True when they are out, or on their way. */
  const leave = (thing: Thing): boolean => {
    if (Math.abs(thing.state?.speed ?? 0) > STEP_OUT && clock - jump > TWICE) {
      jump = clock
      ls.o.hud.notice(ls.coarse.matches ? 'Too fast. Tap again to jump out.' : `Too fast. Press ${actions.glyph('vehicle')} again to jump out.`, TWICE * 1000)
      return false
    }
    if (!ls.o.onLeaveSeat?.(thing, ls.seatName)) ls.mount(null)
    return true
  }
  /** What a passenger's key does. Undefined: the same as the driver's. */
  const key = (code: string, repeat: boolean): true | undefined => {
    if (actions.matches('vehicleAction', code)) {
      if (!repeat && ls.riding) { if (wheelFree(ls.riding)) void board(ls.riding, 'driver'); else meant = clock }
      return true
    }
    return actions.matches('headlights', code) || actions.matches('horn', code) || actions.matches('jump', code) || actions.matches('sprint', code) ? true : undefined
  }
  /** How far a seat is from the driver's, in the thing's own cells. */
  const from = (thing: Thing, seat: Seat): readonly [number, number, number] => {
    const all = seats(thing), a = all[0], b = all.find((s) => s.seat === seat) ?? a
    return [b.at[0] - a.at[0], b.at[1] - a.at[1], b.at[2] - a.at[2]]
  }
  return { get asking() { return asking }, seats, company, words, wheel: toWheel, lost, press, asPassenger, board, onFoot, riding, listen, sat, leave, key, from, wheelFree, side: sideOf as (seat: string) => -1 | 1 }
}
