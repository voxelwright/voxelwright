// The Marconi showroom and its heist in the world (#2359) as a page feature. The showroom (showroom.ts) is cut into its
// building as the player comes near and its three cars are brought out; a car driven at the glass goes through it. The
// job (heist.ts) is told what the player does and rings, routes, pays and writes through here.
//
// The gold car is followed by hand: a garage's respray makes it again as another Thing (`swapped`), and at Mack's the
// garage leaves it alone (`mine`) so it is handed over instead of being repaired.
import { BOSS, DROP, GOLD, heist, type Ended, type Goal, type Heist, type Seen } from '../heist.ts'
import { bossMessages, type BossMessages } from '../heist-ui.ts'
import { SHOWROOM, alarmAt, fitShowroom, mendEdit, panesMet, shardsOf, shatterEdit, showroomEdit, showroomLights, standingAt, type Showroom, type Spot } from '../showroom.ts'
import { bayRefusal, inBay, onFloor, type Bay } from '../garages.ts'
import { hasStoreInterior, rawShopToMeta } from '../../../../../engine/page/storefront-layout.ts'
import type { PlacesPayload } from '../../../src/neighborhood.ts'
import { ALARM_ROUND_S } from '../../../../../engine/page/sound/environment.ts'
import type { Edit } from '../../../../../engine/page/edits.ts'
import type { Feature } from '../../../../../engine/page/feature-registry.ts'
import type { InteriorLand } from '../../../../../engine/page/interior-blueprint.ts'
import { GROUND_TAKEN, stillRefused, type GuardedLand, type Refusal } from '../../../../../engine/page/room-guard.ts'
import type { LocalLightSink } from '../../../../../engine/page/lights.ts'
import type { Living, Thing } from '../../../../../engine/page/living.ts'
import { coatOf, type Respray } from '../../../../../engine/page/paint.ts'
import type { PhoneOS } from '../../../../../engine/page/phone.ts'
import type { CarKind } from '../../../../../engine/page/save.ts'
import type { CarSummon, Remade } from '../../../../../engine/page/summon.ts'
import { fleetModels } from '../../../../../engine/page/valet-models.ts'

const M = 10
/** The room is cut this near (metres: before its front can be made out down Van Ness), its cars come out this near and go away past this. */
const CUT_NEAR = 320, DRESS_NEAR = 140, UNDRESS_FAR = 240
/** The nearest the player is when a car is brought out (metres): just clear of it the first time (they may have started on the doorstep), and out of sight round the block when one is put back. */
const DRESS_CLEAR = 12, RESTOCK_CLEAR = 60
/** A car that could not be brought out is asked for again after this long (seconds). */
const RETRY_S = 5
/** A building or a tile that keeps the room out is asked about this often (seconds). */
const ASK_S = 0.25
/** A car taken out of the showroom and left is taken away once the player is this far from it (metres): one from the side, the gold one once it has changed hands, and the gold one of a job that ended without pay. */
const STRAY_FAR = 250, HANDED_FAR = 40, LOOSE_FAR = RESTOCK_CLEAR
/** How long the player is held in Mack's bay before they get out (seconds): a car coming in at 6 m/s has stopped by then. */
const HANDOVER_S = 1.2
/** How long the showroom's alarm sounds and its red light turns once a car is taken or a pane goes (seconds): thirteen rounds of the clip, which a chase down Van Ness leaves behind in ten. */
const ALARM_S = 13 * ALARM_ROUND_S
/** How far in past Mack's door the car counts as brought (cells: the whole of it is off the pavement). */
const BROUGHT = 18
/** Half a Marconi 3's length and width (cells), for any car that meets the glass: the others are within two cells of it. */
const HALF: readonly [number, number] = [24, 10]

/** What stands where, and what each is made and remembered as. */
const CARS: Readonly<Record<Spot, { ask: Remade; kind: CarKind }>> = {
  gold: {
    ask: { model: GOLD.model, color: 'Silver', rims: 'bronze', respray: coatOf(GOLD.paint) } as Remade,
    kind: { from: 'summon', model: GOLD.model, color: 'Silver', rims: 'bronze', respray: GOLD.paint },
  },
  left: { ask: { model: 'polygon' }, kind: { from: 'street', model: 'polygon', paint: -1, name: fleetModels.polygon } },
  right: { ask: { model: 'saloon' }, kind: { from: 'street', model: 'saloon', paint: -1, name: fleetModels.saloon } },
}
const SPOTS = ['gold', 'left', 'right'] as const

export interface HeistInit {
  land: InteriorLand & GuardedLand & { feet_at?(x: number, z: number): number }
  /** The places data, null while it cannot be had: the room keeps out of the walk-in shops' rooms beside it. */
  places(): Promise<PlacesPayload | null>
  /** Whether the tiles round a place (metres) are in; and the physics' ground round one (cells). */
  ready(xM: number, zM: number): boolean
  reach(x: number, z: number): Promise<void>
  lay(edit: Edit): number
  retained(index: number): boolean
  cars: Pick<CarSummon, 'remake'>
  alive: Pick<Living, 'riding' | 'where' | 'damage' | 'mount' | 'vanish'>
  /** Says what a car is, for the save and a garage. And that the save never remembers this one. */
  kind(car: Thing, kind: CarKind): void
  loan(car: Thing): void
  phone: PhoneOS
  /** Where the player is (cells), or null while there is no one. */
  player(): readonly number[] | null
  /** Why no job can start now, in words, or ''. */
  busy(): string
  /** A delivery or a courier shift is on. */
  shift(): boolean
  /** Whether cars may be brought out now (not in the opening). */
  open(): boolean
  police(): { stars: number; busted: boolean; report(at: readonly [number, number, number]): void }
  dead(): boolean
  raced(): boolean
  /** Whether a garage has the car now (it goes and comes back as another Thing meanwhile), and Mack's bay once it is cut. */
  inWork(): boolean
  bay(id: string): Bay | null
  /** Whether a garage is closed for good (features/garages.ts `shut`). */
  shut?(id: string): boolean
  goal(g: Goal | null): void
  /** Holds the driven car still. */
  hold(on: boolean): void
  route(to: { x: number; z: number; name: string; garage?: boolean } | null): void
  credit(dollars: number): void
  notice(text: string, ms?: number): void
  /** A sheet of glass goes: its shards from these places (cells), thrown `toward`, and its sound. */
  smash(from: readonly (readonly [number, number, number])[], toward: readonly [number, number]): void
  /** The phone rings; false if its clip is not in, and the notice makes its own sound. And one round of the showroom's alarm, at a place in cells. */
  ring(): boolean
  alarm(at: readonly [number, number, number]): void
  told?(what: Ended | 'ring' | 'taken'): void
}

export interface HeistFeature extends Feature<'heist', HeistInit> {
  readonly job: Heist | null
  readonly room: Showroom | null
  /** Whether a column (cells) is in it. */
  inRoom(cx: number, cz: number): boolean
  /** The cars standing in the showroom now. */
  readonly shown: Readonly<Record<Spot, Thing | null>>
  readonly gold: Thing | null
  /** Whether the gold car is out and the job is on: nothing else is started meanwhile. */
  readonly on: boolean
  /** Whether this car is on its way to being handed over at Mack's, so the garage does not start work on it. */
  mine(car: Thing | null): boolean
  /** A garage made a car again, in this paint. */
  swapped(was: Thing, now: Thing, paint: Respray | null): void
  /** A garage's work on a car is done, before the police forget it. */
  worked(car: Thing): void
  reset(): void
}

let init: HeistInit | null = null
let job: Heist | null = null
let messages: BossMessages | null = null
let room: Showroom | null | undefined
/** Why there is no room for now (#2580), as the garages keep it, and when it may be asked about again (seconds). */
let refusal: Refusal | null = null
let askAgain = -Infinity
let shops: PlacesPayload | null = null
let placesAsked = -Infinity
let cut: number | null = null
let broken = new Set<number>()
/** A place in the showroom: its car, whether one is on its way, when one may be asked for again (seconds), and whether it has held one since the player came. */
interface Stand { car: Thing | null; making: boolean; again: number; had: boolean }
const stand = (): Stand => ({ car: null, making: false, again: 0, had: false })
let stands: Record<Spot, Stand> = { gold: stand(), left: stand(), right: stand() }
/** The gold car was paid for: its place stays empty until the boss calls again. */
let sold = false
/** Counts resets, so a car that was on its way through one is let go. */
let visit = 0
let loot: Thing | null = null
/** What was done to it: painted over, and a garage's work that lost the police. And whether it was out already when it was taken. */
let resprayed = false, hidden = false, again = false
/** The gold car of a job that ended without pay: the same car, so no other is brought out until it is gone, and getting back in resumes the job. */
let loose: Thing | null = null
/** What the player rode on the last tick. */
let rode: Thing | null = null
/** The gold car after it changed hands, and how long ago (seconds) while the player is still being let out of it. */
let handed: Thing | null = null
let handing: number | null = null
let strays: Thing[] = []
let was: { car: Thing; at: readonly number[] } | null = null
let routed: string | null = null
/** Seconds of alarm left; a round of it sounds each time this passes a multiple of `ALARM_ROUND_S`. */
let alarm = 0
let goal: Goal | null = null

const flat = (a: readonly number[], b: readonly number[]) => Math.hypot(a[0] - b[0], a[2] - b[2]) / M
const place = [SHOWROOM.x * M, 0, SHOWROOM.z * M]

/** A building with rooms of its own stands where the showroom goes: the room is gone, and the cars on show with it. */
function close(o: HeistInit, why: Refusal) {
  refusal = why
  room = undefined
  cut = null
  broken = new Set()
  visit++
  for (const spot of SPOTS) {
    const { car } = stands[spot]
    stands[spot] = stand()
    // (One the player has just got into is theirs to take: `taking` finds it here.)
    if (car && car === o.alive.riding) stands[spot].car = car
    else if (car?.alive) o.alive.vanish(car)
  }
}
/** Whether cells may go into the room now. A missing tile only puts it off. */
function mayLay(o: HeistInit, r: Showroom): boolean {
  const why = bayRefusal(r, o.land)
  if (why?.state === GROUND_TAKEN) close(o, why)
  return !why
}
const closed = () => refusal?.state === GROUND_TAKEN

/** Measures the room once the places data and its tiles are in, and lays it. */
function cutRoom(o: HeistInit, away: number, seconds: number) {
  if (away > CUT_NEAR || room === null || seconds < askAgain) return
  if (room === undefined) {
    if (refusal && stillRefused(o.land, refusal)) { askAgain = seconds + ASK_S; return }
    if (!shops) {
      if (seconds - placesAsked > 4) { placesAsked = seconds; void o.places().then((p) => { shops = p }) }
      return
    }
    if (!o.ready(SHOWROOM.x, SHOWROOM.z)) return
    const payload = shops
    const near = payload.shops.filter((s) => hasStoreInterior(s.c) && Math.hypot(s.x - SHOWROOM.x, s.z - SHOWROOM.z) < 52).map((s) => rawShopToMeta(s, payload))
    let why = null as Refusal | null
    const fitted = fitShowroom(o.land, near, (r) => { why = r })
    refusal = fitted ? null : why
    if (refusal) return
    room = fitted
    if (!room) { console.warn('the Marconi showroom: its building holds no room'); return }
  }
  // (Again once the page has let its cells go. New glass is put in once no one is near to see it.)
  if (cut === null || !o.retained(cut)) {
    cut = null
    if (!mayLay(o, room)) { askAgain = seconds + ASK_S; return }
    cut = o.lay(showroomEdit(room))
    broken = new Set()
  } else if (broken.size && away > UNDRESS_FAR) {
    if (!mayLay(o, room)) { askAgain = seconds + ASK_S; return }
    o.lay(mendEdit(room, [...broken]))
    broken = new Set()
  }
}

/** Brings the cars out as the player comes near, one at a time, and takes them away as they leave. */
function dress(o: HeistInit, me: readonly number[], away: number, seconds: number) {
  if (!room || cut === null) return
  for (const spot of SPOTS) {
    const s = stands[spot]
    if (s.car && !s.car.alive) s.car = null
    if (s.car && (away > UNDRESS_FAR || (away > RESTOCK_CLEAR && s.car.state?.wrecked)) && s.car !== o.alive.riding) { o.alive.vanish(s.car); s.car = null }
    if (away > UNDRESS_FAR) s.had = false
  }
  if (job && job.quiet <= 0) sold = false
  if (away > DRESS_NEAR || !o.open() || SPOTS.some((spot) => stands[spot].making)) return
  for (const spot of SPOTS) {
    const s = stands[spot]
    // (One gold car: not while it is out, or while the boss has nothing for the player.)
    if (s.car || seconds < s.again || (spot === 'gold' && (loot || handed || loose || sold))) continue
    const at = standingAt(room, spot)
    if (flat(me, [at.x, 0, at.z]) < (s.had ? RESTOCK_CLEAR : DRESS_CLEAR)) continue
    const mine = visit
    s.making = true
    void (async () => {
      let car: Thing | null = null
      try {
        await o.reach(at.x, at.z)
        if (mine === visit) car = await o.cars.remake(CARS[spot].ask, at, undefined, undefined, true)
      } catch (e) { console.warn(`the Marconi showroom: a car could not be brought out: ${String(e)}`) }
      s.making = false
      if (mine !== visit) { if (car?.alive) o.alive.vanish(car); return }
      s.car = car
      s.again = seconds + RETRY_S
      if (car) { s.had = true; o.kind(car, CARS[spot].kind); if (spot === 'gold') o.loan(car) }
    })()
    return
  }
}

/** The glass goes as the player's car meets it. */
function glass(o: HeistInit, dt: number) {
  const car = o.alive.riding, w = car?.alive ? o.alive.where(car) : null
  if (!room || !car || !w) { was = null; return }
  const before = was?.car === car ? was.at : null
  was = { car, at: [...w.at] }
  if (!before || dt <= 0) return
  const v = w.at.map((p, a) => (p - before[a]) / dt)
  // (A car put somewhere else in a frame has not driven there.)
  if (Math.hypot(v[0], v[2]) > 1500) return
  const met = panesMet(room, w.at, v, w.front, HALF).filter((p) => !broken.has(p))
  if (!met.length || !mayLay(o, room)) return
  o.lay(shatterEdit(room, met))
  const speed = Math.hypot(v[0], v[2]) || 1
  alarm ||= ALARM_S
  for (const p of met) { broken.add(p); o.smash(shardsOf(room, p), [v[0] / speed, v[2] / speed]) }
}

/** What the player takes out of the showroom is theft, and the world's from then on. */
function taking(o: HeistInit) {
  const r = o.alive.riding, fresh = r !== rode
  rode = r
  if (!r) return
  const w = o.alive.where(r), at = w ? [w.at[0], w.at[1], w.at[2]] as const : null
  for (const spot of SPOTS) {
    if (stands[spot].car !== r) continue
    stands[spot].car = null
    alarm ||= ALARM_S
    if (spot === 'gold') { loot = r; resprayed = hidden = again = false } else strays.push(r)
    if (at) o.police().report(at)
  }
  // Paid for and taken again: no job, and still not the player's.
  if (handed === r && handing === null) { handed = null; loose = r; if (at) o.police().report(at) }
  // Back into the one that got away, with the job still on offer (or taken on again at its wheel).
  if (loose === r && !r.state?.wrecked && (job?.stage === 'steal' || (fresh && job?.stage === 'offered'))) { loot = r; loose = null; hidden = false; again = true }
}

/** Whether a car is gone, taking it away once the player is out of it and this far off (metres). */
function gone(o: HeistInit, car: Thing, me: readonly number[], far: number): boolean {
  const w = car.alive ? o.alive.where(car) : null
  if (!w) return !car.alive
  if (car === o.alive.riding || flat(w.at, me) <= far) return false
  o.alive.vanish(car)
  return true
}

function clear(o: HeistInit, me: readonly number[]) {
  // (A garage takes the car it works on apart, and `swapped` tells what it became.)
  if (loose && (loose.alive || !o.inWork()) && gone(o, loose, me, LOOSE_FAR)) loose = null
  strays = strays.filter((car) => {
    if (!car.alive) return o.inWork()
    const w = o.alive.where(car)
    if (car === o.alive.riding || !w || flat(w.at, me) < STRAY_FAR) return true
    o.alive.vanish(car)
    return false
  })
  if (handed && handing === null && gone(o, handed, me, HANDED_FAR)) handed = null
}

/** Why the job cannot be finished, in words, or ''. Once the car is out the showroom has done its part. */
const shutWhy = (o: HeistInit) => o.shut?.(DROP.id) ? `${DROP.name} is closed.` : closed() && !loot && !loose ? `${SHOWROOM.name} is closed.` : ''

function look(o: HeistInit, me: readonly number[] | null): Seen {
  const police = o.police(), working = !!loot && o.inWork()
  const car = loot?.alive ? loot : null, w = car ? o.alive.where(car) : null, bay = o.bay(DROP.id)
  const riding = o.alive.riding, why = shutWhy(o)
  // (At speed the car is drawn ahead of its body, through a wall its body is about to hit: Mack takes the body.)
  const body = car && bay ? o.alive.where(car, 'solver') : null
  return {
    player: me ? { x: me[0] / M, z: me[2] / M } : null,
    busy: o.busy() || why,
    shift: o.shift(),
    onShow: !!stands.gold.car?.alive && !stands.gold.car.state?.wrecked,
    // (A garage takes the car apart and makes it again: it is still the job's car, with the player in it.)
    driving: working || (!!car && riding === car),
    again,
    whole: working || (!!car && !car.state?.wrecked),
    away: w && me ? flat(w.at, me) : 0,
    damage: car ? 1 - (o.alive.damage(car)?.health ?? 1) : 0,
    resprayed,
    hidden,
    delivered: !!bay && !!body && !working && inBay(bay, body.at, BROUGHT),
    stars: police.stars,
    caught: police.busted ? 'busted' : o.dead() ? 'dead' : null,
    raced: o.raced(),
    shut: !!why,
  }
}

/** The goal line, only as it changes: the garage's own deliveries use the same one. */
function show(o: HeistInit, g: Goal | null) {
  if (g?.title === goal?.title && g?.sub === goal?.sub) return
  goal = g
  o.goal(g)
}

export const heistFeature: HeistFeature = {
  id: 'heist',
  get job() { return job },
  get room() { return room ?? null },
  inRoom: (cx, cz) => !!room && onFloor(room, cx, cz),
  get shown() { return { gold: stands.gold.car, left: stands.left.car, right: stands.right.car } },
  get gold() { return loot ?? stands.gold.car },
  get on() { return job?.stage === 'deliver' || handing !== null },
  mine: (car) => !!car && ((car === loot && job?.stage === 'deliver' && !init?.police().stars) || (car === handed && handing !== null)),
  swapped(old, now, paint) {
    if (old === loot || old === loose) {
      if (old === loot) loot = now; else loose = now
      resprayed = paint?.colour !== GOLD.paint.colour || paint.finish !== GOLD.paint.finish
      init?.loan(now)
    }
    const i = strays.indexOf(old)
    if (i >= 0) strays[i] = now
  },
  worked(car) { if (car === loot && init?.police().stars) hidden = true },
  init(o) {
    init = o
    const write = (title: string, body: string, sound: 'order' | 'chat' | undefined, ms: number) => {
      // (Mack's own thread is still there after the opening, answered: the boss does not call before it is over.)
      const thread = o.phone.apps.find((a) => a.id === 'messages')
      if (thread !== messages!.app) { if (thread) o.phone.unregisterApp('messages'); o.phone.registerApp(messages!.app) }
      messages!.sync()
      if (o.phone.open && o.phone.activeAppId === 'messages') return
      o.phone.notify({ appId: 'messages', title, body, accent: '#e0b040', sound, durationMs: ms })
    }
    const made = heist({
      ring: () => { write(`${BOSS.name} is calling`, `The CEO of ${BOSS.firm}, about a car. Open to answer.`, o.ring() ? undefined : 'order', 12_000); o.told?.('ring') },
      taken: () => o.told?.('taken'),
      says: (text) => write(BOSS.name, text, 'chat', 8000),
      route(to) {
        routed = to
        o.route(to === 'drop' ? { x: DROP.x, z: DROP.z, name: `Mack at ${DROP.name}`, garage: true } : to === 'showroom' ? { x: SHOWROOM.x, z: SHOWROOM.z, name: SHOWROOM.name } : null)
      },
      pay(dollars) {
        o.credit(dollars)
        o.notice(`Paid $${dollars.toLocaleString('en-US')}`, 4000)
        handed = loot
        loot = null
        handing = 0
        sold = true
        o.hold(true)
      },
      ended(how) {
        o.told?.(how)
        // The car is only a car now, wherever it is; one that was handed over is `handed`.
        if (loot) { loose = loot; loot = null }
      },
    })
    job = made
    messages = bossMessages(made, (a) => {
      if (a === 'accept') return made.accept()
      if (a === 'decline') made.decline()
      else made.quit()
      return ''
    })
  },
  onTick(dt, frame) {
    const o = init
    if (!o || !job) return
    const me = o.player()
    if (me) {
      const away = flat(me, place)
      cutRoom(o, away, frame.seconds)
      dress(o, me, away, frame.seconds)
      glass(o, dt)
      taking(o)
      clear(o, me)
    }
    if (alarm > 0 && room) {
      const left = Math.max(0, alarm - dt)
      if (alarm === ALARM_S || (left > 0 && Math.ceil(left / ALARM_ROUND_S) !== Math.ceil(alarm / ALARM_ROUND_S))) o.alarm(alarmAt(room))
      alarm = left
    }
    const before = job.lines.length, why = me && (job.stage === 'steal' || job.stage === 'deliver') ? shutWhy(o) : ''
    if (why) o.notice(why)
    job.tick(dt, look(o, me))
    // (Taken while something else had the player, and left before the job could start.)
    if (loot && job.stage !== 'deliver' && o.alive.riding !== loot && !o.inWork()) { loose = loot; loot = null }
    if (job.lines.length !== before) messages?.sync()
    if (handing !== null) {
      handing += dt
      if (handing >= HANDOVER_S || o.alive.riding !== handed) {
        if (handed && o.alive.riding === handed) o.alive.mount(null)
        handing = null
        o.hold(false)
      }
    }
    show(o, handing !== null ? null : job.goal)
  },
  onLights(lights: LocalLightSink) {
    if (!room || cut === null || Math.hypot(place[0] - lights.eyeX, place[2] - lights.eyeZ) > 1400) return
    for (const [x, y, z] of showroomLights(room)) lights.addPoint(x, y, z, 1.7, 1.68, 1.6, 70, 32, 0.8, 70)
    // (On and off once a round: far under three flashes a second.)
    if (alarm > 0 && alarm % ALARM_ROUND_S > ALARM_ROUND_S / 2) lights.addPoint(...alarmAt(room), 4, 0.25, 0.15, 90, 40, 0.8, 90)
  },
  reset() {
    const o = init
    visit++
    job?.reset()
    if (handing !== null) o?.hold(false)
    for (const spot of SPOTS) { const car = stands[spot].car; if (car?.alive && car !== o?.alive.riding) o?.alive.vanish(car) }
    stands = { gold: stand(), left: stand(), right: stand() }
    sold = false
    for (const car of [...strays, handed, loot, loose]) if (car?.alive && car !== o?.alive.riding) o?.alive.vanish(car)
    strays = []
    loot = handed = loose = rode = null
    resprayed = hidden = again = false
    handing = null
    was = null
    alarm = 0
    // The world's cells went with it: the room is laid again.
    cut = null
    askAgain = -Infinity
    broken = new Set()
    if (o) show(o, null)
    messages?.sync()
  },
  destroy() {
    if (init) this.reset()
    if (routed) init?.route(null)
    init = null; job = null; messages = null; room = undefined; refusal = null; shops = null; placesAsked = -Infinity; routed = null
  },
}
