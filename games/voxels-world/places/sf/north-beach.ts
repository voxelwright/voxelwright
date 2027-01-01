// A quick job in free roam, independent of the intro and ordinary shifts.
// DoorSmash owns the cargo, customer and money. The stunt scorer owns every bank.
import type { DeliveryEngineOptions, DeliveryOrder, DeliveryReceipt } from './delivery.ts'
import type { Edit } from '../../../../engine/page/edits.ts'
import type { Thing } from '../../../../engine/page/living.ts'
import type { StorePlaceMeta } from '../../../../engine/page/interior-blueprint.ts'
import type { StuntEngine } from '../../../../engine/page/stunts.ts'
import { createStreetRecords, streetNameAt, type StreetRecords } from '../../../../engine/page/street-records.ts'
import { save, type PrefStorage } from '../../../../engine/page/save.ts'
import { localSpeech } from './intro/radio.ts'
import { DRIFT, FINISH, JUMP, START, TURN, inSquare, landmark, createSquare, pickupSettled } from './north-beach-course.ts'
import { runBanner, squareMap } from './north-beach-ui.ts'

const KEY = 'vw.north-beach.v1'
export const FARE = 65
const LIMIT = 600
export const FINISH_RADIUS = 10

type EndTransfer = (landed: boolean) => void

export interface NorthBeachWorld {
  engine: StuntEngine
  /** Acceptance can move the driver's car. Keep that move reversible until its wheels settle. */
  prepare(live: () => boolean, signal: AbortSignal): Promise<{
    car: Thing; shop: StorePlaceMeta; pickupAt?: readonly number[]; accept?(): EndTransfer | void
  } | null>
  busy(continuing?: boolean): string
  ready(x: number, z: number): boolean
  lay(edit: Edit): number
  retained(seq: number): boolean
  roamBusy?(): boolean
  radioVolume(): number
  bulletin(headline: string, street: string): string
}

interface Orders {
  available(): boolean
  signedUp(): boolean
  arrived(): void
  pickup(shop: StorePlaceMeta, greeting: string): DeliveryOrder | null
  deliver(id: string): DeliveryReceipt | null
  cancel(id: string): void
  changed(): void
}

type Dinner = 'soup' | 'pizza' | 'late' | 'perfect' | 'missing'
export interface LocalHistory {
  deliveries: number
  clean: number
  rep: number
  opened: boolean
  gap: number
  last: Dinner | null
  jump: boolean
  drift: boolean
  bronze: boolean
  reset: number // Delivery reset generation. Street feats and fence gaps survive.
}

export function localHistory(prefs: Pick<PrefStorage, 'getItem'> = save.prefs): LocalHistory {
  return readHistory(prefs.getItem(KEY))
}

function readHistory(raw: string | null): LocalHistory {
  let p: Partial<LocalHistory> = {}
  try {
    const value = JSON.parse(raw ?? 'null')
    if (value && typeof value === 'object') p = value
  } catch { /* A broken local record cannot grant a reward. */ }
  const count = (n?: number) => Number.isSafeInteger(n) && n! > 0 ? Math.min(1_000_000, n!) : 0
  const deliveries = count(p.deliveries)
  const last = deliveries && p.last && ['soup','pizza','late','perfect','missing'].includes(p.last) ? p.last : null
  const gap = count(p.gap) <= 511 ? count(p.gap) : 0
  return { deliveries, last, reset: count(p.reset), rep: count(p.rep), clean: Math.min(deliveries, count(p.clean)),
    opened: gap > 0, gap, jump: p.jump === true, drift: p.drift === true, bronze: p.jump === true || p.drift === true }
}

const featRep = (h: LocalHistory) => 2 * (Number(h.jump) + Number(h.drift))

// A slow or background tab can still be holding a different unflushed
// unlock. A delivery reset starts a new set of dinner records only.
export function mergeHistory(older: string, newer: string) {
  const a = readHistory(older), b = readHistory(newer)
  const h = a.reset > b.reset || (a.reset === b.reset && a.deliveries > b.deliveries) ? a : b
  let rep = h.rep - featRep(h)
  if (a.reset === b.reset) {
    h.clean = Math.max(a.clean, b.clean)
    rep = Math.max(a.rep - featRep(a), b.rep - featRep(b))
  }
  h.gap = a.gap | b.gap
  h.opened = !!h.gap
  h.jump = a.jump || b.jump
  h.drift = a.drift || b.drift
  h.bronze = h.jump || h.drift
  h.rep = Math.max(0, rep) + featRep(h)
  return JSON.stringify(h)
}

export function greeting(last: Dinner | null) {
  switch (last) {
    case 'soup': return 'I’ve dried the table. Could you snap the lid on this time?'
    case 'pizza': return 'My pizza took that jump too. Keep the box flat this time.'
    case 'late': return 'Got a hot oven waiting, just in case.'
    case 'missing': return 'I’m counting the slices this time.'
    case 'perfect': return 'Same table, same order. You nailed it last time.'
    default: return 'I’m on Columbus. I’ll meet you at the curb!'
  }
}

export interface RunResult {
  seconds: number
  best: boolean
  combo: number
  rep: number
  cut: boolean
  review: string
  reward: string
  paid: number
}

export function dinner(p: LocalHistory, outcome: Dinner, combo: number, cut: boolean) {
  const previous = p.last
  p.last = outcome
  p.deliveries++
  const good = outcome === 'perfect'
  if (good) p.clean++
  const rep = outcome === 'missing' ? 0 : (good ? 3 : 1) + (combo > 0 ? 1 : 0)
  p.rep += rep
  const review = outcome === 'missing' ? 'Next time I’m ordering a slice just for you.'
    : outcome === 'soup' ? 'I ordered the soup on the side. It’s on the pizza.'
    : outcome === 'pizza' ? 'Every olive slid to one side of the box!'
    : outcome === 'late' ? 'It’s a good thing I kept the oven warm.'
    : previous === 'soup' ? 'Dry box, full cup. You remembered!'
    : cut ? 'I saw you fly past the square. How is this soup still full?'
    : previous === 'perfect' ? 'Perfect again. You’re my regular now.'
    : 'Still hot and not a drop on the box.'
  return { rep, review, reward: good && p.clean === 1 ? 'Sea Glass pearl unlocked in Valet' : '' }
}

/** A regular sees the results too. The mechanic only recommends an
 * upgrade while it can still change the outcome on this car. */
export function mechanicLine(h: LocalHistory, shocks: number) {
  if (!h.deliveries) return ''
  switch (h.last) {
    case 'soup': return !shocks ? 'Soup in the trunk again? Fit shocks in DoorSmash.' : 'Shocks help. Snap that lid on, too.'
    case 'pizza': return 'Easy over the crest. June likes her olives spread out.'
    case 'late': return 'Cold pizza? Take the shortcut across the square.'
    case 'missing': return 'Buy a slice at Grant. Leave June’s box alone.'
    case 'perfect': return h.clean > 1 ? 'June wants you on every run now.' : 'Heard about that delivery. Try Sea Glass in Valet.'
    default: return ''
  }
}

export function atCustomer(x: number, z: number, kmh: number) {
  return Math.hypot(x - FINISH.x, z - FINISH.z) <= FINISH_RADIUS && Math.abs(kmh) < 7
}

export function createNorthBeach(o: DeliveryEngineOptions, world: NorthBeachWorld, orders: Orders) {
  save.prefs.reconcile?.(KEY, mergeHistory)
  const history = localHistory()
  let loaded = save.prefs.getItem(KEY)
  // Retain the live object shared with Valet. Rebase each edit on the last
  // value adopted by Save, including a reset in another tab.
  function refresh() {
    const raw = save.prefs.getItem(KEY)
    if (raw !== loaded) {
      Object.assign(history, localHistory())
      loaded = raw
    }
    return history
  }
  function write() {
    loaded = JSON.stringify(history)
    save.prefs.setItem(KEY, loaded)
  }
  const radio = localSpeech(world.radioVolume)
  let result: RunResult | null = null, atCurb = 0
  type Arrival = { settled: ReturnType<typeof pickupSettled>; age: number; end?: EndTransfer }
  let trip: { car: Thing; order: DeliveryOrder; cut: boolean; arrival?: Arrival } | null = null
  let pickup: AbortController | null = null
  let pending = false, generation = 0, waiting = 0, near = false, wasDriving = false
  let radioWait = 0, previousStreet = '', invited = false, drove = 0, cooldown = 0
  let welcomeTip = false
  type Destination = 'orders' | 'cargo' | 'upgrades'
  let requestedTab: Destination | null = null
  const show = (tab: Destination) => {
    // Only the button that opened the phone chooses a tab.
    requestedTab = tab
    try { o.phone.openPhone('doorsmash') } finally { requestedTab = null }
  }
  const banner = runBanner(o.hud, () => show('orders'), () => { void start() }, () => stop(),
    () => show('upgrades'), () => show('cargo'))
  function report(words: string, place = 'North Beach') {
    if (radioWait > 0 || world.radioVolume() <= 0) return false
    radioWait = 12
    const station = world.bulletin(words, place)
    radio.say(o.sound(), station, words)
    if (!world.roamBusy?.()) banner.line(station, words)
    return true
  }
  const square = createSquare({ land: o.land, ready: world.ready, lay: world.lay, retained: world.retained }, () => history.gap, gap => {
    const first = !refresh().opened
    history.gap |= gap
    history.opened = true
    write()
    if (!first) return
    banner.line('Shortcut open', 'Washington Square · Try the jump')
    report('There’s a new way through Washington Square. Mind the landing!')
    orders.changed()
  })
  const records = createStreetRecords((record, score, bank) => {
    refresh()
    const air = bank.some(r => r.street === JUMP && r.biggestJump >= 6)
    const slide = bank.some(r => r.street === DRIFT && r.longestDrift >= 8)
    const jump = air && !history.jump, drift = slide && !history.drift
    const earned = 2 * (Number(jump) + Number(drift))
    if (earned) {
      history.jump ||= jump
      history.drift ||= drift
      history.rep += earned
      history.bronze = true
      write()
      banner.line(jump && drift ? 'Square flyer + Union slide' : jump ? 'Square flyer' : 'Union slide', '+' + earned + ' rep  ·  Bronze wheels in Valet')
    } else if (!world.roamBusy?.() && record && record.bestCombo === score) banner.line(record.street, score.toLocaleString('en-US') + ' pts  ·  Street best')
    // Elsewhere the free-roam spotter reports big feats and crashes. A
    // single board or routine near miss must not take the station first.
    if (record && (trip || air || slide) && !world.roamBusy?.() && record.street !== previousStreet) {
      report(air ? 'Someone just caught air over Washington Square and drove away clean.'
        : 'Heard that run on ' + record.street + '? ' + Math.round(score) + ' points, all in one go.', air ? 'North Beach' : record.street)
      previousStreet = record.street
    }
    orders.changed()
  })
  records.attach(world.engine)

  const blocked = () => world.busy() || (orders.available() ? '' : 'Finish your orders and sign off before the North Beach run.')

  async function start() {
    if (pending || trip) return false
    const reason = blocked()
    if (reason) {
      o.hud.notice(reason, 3200)
      return false
    }
    pending = true
    result = null
    atCurb = 0
    const attempt = pickup = new AbortController()
    const token = ++generation, live = () => token === generation && pending && orders.available() && !world.busy()
    orders.changed()
    o.phone.closePhone()
    banner.loading()
    try {
      const ready = await world.prepare(live, attempt.signal)
      if (!ready || !live() || ready.car !== o.alive.riding) return false
      const at = ready.pickupAt ?? o.alive.where(ready.car)?.at
      if (!at || !(at[1] > 0) || Math.hypot(at[0] / 10 - START.x, at[2] / 10 - START.z) > 7) return false
      square.prepare()
      const order = orders.pickup(ready.shop, greeting(refresh().last))
      if (!order) return false
      // The spare car confirmed the road. The driver's own car can still
      // have a report from the previous street in the mover's queue.
      const settled = ready.pickupAt && pickupSettled(ready.car.state, at[0], at[1], at[2])
      const end = ready.accept?.()
      const arrival = settled && { settled, age: 0, end: end || undefined }
      pickup = null
      trip = { car: ready.car, order, cut: false, arrival }
      welcomeTip = false
      waiting = 0
      records.start()
      return true
    } catch (error) {
      console.warn('North Beach pickup failed', error)
      return false
    } finally {
      if (pickup === attempt) { pickup = null; attempt.abort() }
      if (generation === token) {
        pending = false
        if (!trip) { banner.clear(); o.hud.notice('Couldn’t reach North Beach. Try the run again.', 3500) }
        orders.changed()
      }
    }
  }

  function stop(cancelOrder = true) {
    generation++
    pending = false
    pickup?.abort()
    pickup = null
    const id = trip?.order.id, arrival = trip?.arrival
    trip = null
    arrival?.end?.(false)
    records.cancel()
    banner.clear()
    radio.stop()
    if (id && cancelOrder) orders.cancel(id)
    orders.changed()
  }

  function atDoor() {
    if (!trip || !records.running || trip.car !== o.alive.riding || !trip.car.alive || trip.car.state?.wrecked) return false
    const p = o.player()
    const kmh = (trip.car.state?.horizontalSpeed ?? Infinity) * 0.36 // cells/s to km/h, including a sideways slide
    return atCustomer(p.x, p.z, kmh) && records.seconds > 4 && records.seconds <= LIMIT
  }

  function finish(outcome: Dinner, receipt: DeliveryReceipt) {
    if (!trip || trip.order.id !== receipt.orderId || !atDoor()) return
    const { cut } = trip, old = records.bestSeconds
    records.finish()
    const combo = records.bestCombo
    const feedback = dinner(refresh(), outcome, combo, cut)
    result = { seconds: records.seconds, best: records.bestSeconds > 0 && (!old || records.bestSeconds < old), combo, cut, paid: receipt.totalPay, ...feedback }
    receipt.review = feedback.review
    receipt.flags.push('North Beach · +' + feedback.rep + ' rep')
    trip = null
    write()
    atCurb = 22
    banner.finished(result)
    if (result.best && old) report('That driver just beat their own time on the North Beach run.')
    else if (cut && outcome === 'perfect') report('Flying pizza over the square, and the soup made it without a spill.')
    orders.changed()
  }

  function beforeStunts(dt: number, interrupted: boolean) {
    const car = o.alive.riding
    const driving = !interrupted && !!car && car.alive && !car.state?.wrecked && (car.controls ?? 'drive') === 'drive'
    if (pending) { if (interrupted) stop(); return }
    if (trip && (!driving || trip.car !== car || world.busy(true))) { stop(); return }
    if (!driving) {
      if (wasDriving) {
        if (!interrupted && !car) records.dismount()
        else records.cancel()
      }
      wasDriving = false
      return
    }
    const w = o.alive.where(car)
    if (!w) { if (trip) stop(); return }
    if (trip?.arrival) {
      if (!trip.arrival.settled(car.state, o.alive.where(car, 'solver')?.at, o.alive.asleep(car))) {
        trip.arrival.age += dt
        if (trip.arrival.age > 3) stop()
        return
      }
      // This report belongs to placement. Advance the cargo cursor before
      // opening both impact paths to the driver's first real collision.
      orders.arrived()
      trip.arrival.end?.(true)
      trip.arrival = undefined
    }
    wasDriving = true
    const [x,y,z] = w.at
    records.update(dt, x, y, z, Math.atan2(w.front[0], -w.front[2]), landmark(x / 10, z / 10) || streetNameAt(o.map()?.data, x, z))
    if (trip && (!records.running || records.seconds > LIMIT)) stop()
  }

  function frame(dt: number) {
    refresh()
    atCurb -= dt
    radioWait -= dt
    cooldown -= dt
    if (radio.speaking) {
      radio.check(o.sound())
    }
    banner.tick(dt)
    if (pending || trip?.arrival) return
    if (!trip && world.roamBusy?.()) { banner.clear(); return }
    const p = o.player()
    const local = Math.hypot(p.x - TURN.x, p.z - TURN.z) < 260
    if (local) square.check(p.x, p.z)
    if (!trip) {
      // Give free-roam drivers a chance to find the square without a phone
      // or a job. Sign-off continues to silence random order notifications.
      if (!p.driving || world.busy() || !orders.available() || o.phone.open) return
      drove += dt
      if (local && (!near || welcomeTip) && cooldown <= 0 && atCurb <= 0) {
        const tip = !history.jump ? 'From Stockton & Union, clear 6 m and land clean for bronze wheels'
          : !history.drift ? 'Try an 8 m slide on Union St and bank the combo'
          : 'I saw that landing. Can you beat your best?'
        if (banner.line('Nico · Courier', tip)) {
          welcomeTip = false
          cooldown = 90
        }
      }
      // A job is offered only to someone who has signed up for DoorSmash (owner, #2504).
      if (!invited && drove > 9 && !history.deliveries && orders.signedUp()) invited = banner.invite()
      near = local
      return
    }
    const pos = inSquare(p.x, p.z)
    if (pos.along > 44 && pos.along < 125 && Math.abs(pos.right) < 17) trip.cut = true
    const distance = Math.hypot(p.x - FINISH.x, p.z - FINISH.z)
    waiting = atDoor() ? waiting + dt : 0
    if (waiting >= 0.4) { orders.deliver(trip.order.id); return }
    banner.driving(records, distance, p.x, trip.cut)
  }

  return {
    get history() { return refresh() },
    // Leave the first few seconds on Union Street to Mack's completion banner.
    // The player can still choose a delivery or earn a stunt reward immediately.
    welcome() { cooldown = 6; drove = 0; welcomeTip = true },
    records, start, stop, finish, beforeStunts, frame, atDoor, blocked, contact: square.contact, report,
    get pending() { return pending },
    get arriving() { return !!trip?.arrival },
    get requestedTab() { return requestedTab },
    mechanic: (shocks: number) => mechanicLine(refresh(), shocks),
    get atCurb() { return atCurb > 0 && !!result },
    get bySquare() { return near && !trip && !pending && !world.busy() },
    impact: banner.impact,
    get result() { return result },
    get orderId() { return trip?.order.id },
    get active() { return pending || !!trip },
    get tip() { return trip ? Math.min(720, records.bestCombo) : 0 },
    reset(progress = false) {
      result = null
      near = false
      welcomeTip = false
      atCurb = 0
      stop()
      square.reset()
      if (progress) {
        // Delivery reset leaves independent road feats and world edits alone.
        refresh()
        history.reset++
        history.deliveries = history.clean = 0
        history.last = null
        history.rep = featRep(history)
        records.forgetRun()
        write()
        orders.changed()
      }
    },
    destroy() { stop(); records.attach(null); banner.destroy() },
    mapLayer: ((ctx, map) => {
      if (trip || near) squareMap(ctx, map, !!trip, history.opened)
      records.mapLayer(ctx, map)
    }) as StreetRecords['mapLayer'],
  }
}

export type NorthBeach = ReturnType<typeof createNorthBeach>
