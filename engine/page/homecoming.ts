// The arrival (#711): what the game does once the realm is ready, for someone who has been here before and for
// someone who has not. The map opens over a scenic spot downtown and comes down onto the player in a few swift,
// eased drops, until they stand (or sit) where they last were, with the last car they drove parked beside them.
//
// This file decides, and touches nothing: where the arrival ends (`goal`), the map camera's drops (`drops`), and what
// the player is found doing there (`pick`: on a bench or at a café table if one is within reach, else at a shop's
// front, else standing). entry.ts flies the camera, main.ts sets the body and the car down; test/homecoming.mjs
// checks the rules here without a page.
import type { Arrival } from './entry.ts'
import type { CarKind, CarRecord, PlaceRecord } from './save.ts'
import type { Patch } from './sound/patch.ts'

/** Map metres per cell. */
const M = 10

/** A map camera (minimap.ts `MapCameraSnapshot` without its extrusion): metres, radians; `span` is the metres seen across. */
export interface Cam { cx: number; cz: number; yaw: number; tilt: number; span: number }

/**
 * Where the map opens: over downtown from the north-west, the Transamerica Pyramid, 555 California and the
 * Salesforce Tower standing up out of the Financial District with the Bay Bridge beyond (heroes.json, places.mjs
 * `latLonToWorldM`). Chosen by looking at frames from three candidates (Union Square, the Ferry Building, this).
 */
export const SCENIC: Cam & { name: string } = { cx: 52790, cz: 66980, yaw: 2.2, tilt: 0.9, span: 2600, name: 'Downtown' }

/** Where someone with no place of their own lands: Columbus Ave in North Beach, facing the Transamerica Pyramid (entry.ts's default). */
export const FIRST_PLACE = { x: 52125, z: 66340, yaw: 2.35, name: 'North Beach' } as const

/** The last car is put back where it was left when that is this close to where the player lands (cells), else at a kerb beside them. */
export const LEFT_NEAR = 250
/** A car left further than this from the place (cells) is not the player's to find there: it is brought beside them all the same. */
export const CAR_FAR = 40_000
/** How long a body just set down is left to settle before moving means getting up (ms). */
export const SETTLE_MS = 1200
/** How far from where the player lands a seat or a shop is looked for (cells): a square's benches line its paths, 40-50 m from its middle. */
export const SEAT_REACH = 500, SHOP_REACH = 300

/** Where the arrival ends, and with what. Metres, as the map has them; `from` says why it is there. */
export interface Goal {
  x: number
  z: number
  yaw: number
  name: string
  from: 'saved' | 'car' | 'first'
  /** The last car, to be made again, and where it was left (cells), or null. */
  car: { kind: Exclude<CarKind, { from: 'other' }>; left: { x: number; y: number; z: number; yaw: number } } | null
}

const finite = (...ns: number[]) => ns.every(Number.isFinite)

/**
 * Where a player arrives. Their place on foot if it belongs to this realm (any release: a newer one is the same
 * city), else where they left their last car, else North Beach. The car comes along when it can be made again (the
 * garage's car or a street model, not a made thing) and was left in this realm.
 */
export function goal(place: PlaceRecord | null, car: CarRecord | null, realm: string | null, inside: (xCells: number, zCells: number) => boolean = () => true): Goal {
  const ours = (r: { realm: string | null }) => r.realm === realm
  const p = place && ours(place) && finite(place.x, place.z, place.yaw) && inside(place.x, place.z) ? place : null
  const c = car && ours(car) && car.car.from !== 'other' && finite(car.pose.x, car.pose.y, car.pose.z, car.pose.yaw) && inside(car.pose.x, car.pose.z) ? car : null
  const at = p ? { x: p.x / M, z: p.z / M, yaw: p.yaw, from: 'saved' as const } : c ? { x: c.pose.x / M, z: c.pose.z / M, yaw: c.pose.yaw, from: 'car' as const } : { ...FIRST_PLACE, from: 'first' as const }
  const kept = c && Math.hypot(c.pose.x - at.x * M, c.pose.z - at.z * M) <= CAR_FAR ? { kind: c.car as Exclude<CarKind, { from: 'other' }>, left: { ...c.pose } } : null
  return { x: at.x, z: at.z, yaw: at.yaw, name: at.from === 'first' ? FIRST_PLACE.name : 'Welcome back', from: at.from, car: kept }
}

/** One drop of the map camera: where it ends, how long it takes (s), and how long it rests before the next (s). */
export interface Drop { to: Cam; s: number; hold: number }

/** How far down each drop takes the camera, from the opening span: the last is low enough that the map has turned into the street. */
const SPANS = [1050, 400, 150]
const turnTo = (from: number, to: number) => Math.atan2(Math.sin(to - from), Math.cos(to - from))

/** Where the map is still all map (span, metres), and where it has given way to the street: only the last drop crosses between. */
export const DISSOLVE = { hi: 300, lo: 175 } as const

/**
 * The drops from the opening camera down to the goal (metres): three, or four when the goal is far from the opening
 * (one more, high, to cross the city); each is swift (under a second) with a short rest between. None turns (to
 * `to.yaw`, which entry.ts keeps to the opening's, so the map never spins): a drop only comes down, and the last, a
 * little slower, is where the map gives way to the street (DISSOLVE); the swing into the body turns to their facing. With reduced motion there are two, which entry.ts shows
 * as still pictures that fade one into the next. The swing into the body after the last is entry.ts's.
 */
export function drops(from: Cam, to: { x: number; z: number; yaw: number }, reduced = false): Drop[] {
  const far = Math.hypot(to.x - from.cx, to.z - from.cz)
  const yaw = from.yaw + turnTo(from.yaw, to.yaw)
  if (reduced) return [
    { to: { cx: to.x, cz: to.z, yaw, tilt: 0.88, span: 420 }, s: 0, hold: 0.9 },
    { to: { cx: to.x, cz: to.z, yaw, tilt: 0.94, span: 150 }, s: 0, hold: 0.5 },
  ]
  const spans = far > 3000 ? [Math.min(from.span, 1800), ...SPANS] : SPANS
  return spans.map((span, i, all) => {
    const share = (i + 1) / all.length, last = i === all.length - 1
    // The first drop also crosses the city (a little longer the further it goes); the last melts the map into the street.
    const s = i === 0 ? 0.62 + Math.min(0.38, far / 12000) : last ? 0.85 : 0.55
    return { to: { cx: to.x, cz: to.z, yaw, tilt: 0.84 + 0.1 * share, span }, s, hold: last ? 0 : 0.16 }
  })
}

/** Something the player can be found doing near where they land (cells; yaw 0 north, a quarter turn east). */
export interface Spot {
  x: number
  y: number
  z: number
  yaw: number
  /** On a bench; at a café's table; at a shop's front, looking in. */
  kind: 'bench' | 'patio' | 'shop'
  /** The shop's or the square's name, where it has one. */
  name?: string
}

/**
 * What the player is found doing at `at` (cells): sitting on the nearest bench or café table within SEAT_REACH, else
 * standing at the nearest shop front within SHOP_REACH, else nothing (they stand where they were). `free` says a spot
 * is clear for a body (arrival.ts `footing`), and gives the feet's height there.
 */
export function pick(at: { x: number; z: number }, spots: readonly Spot[], free: (x: number, z: number) => number | null): Spot | null {
  const by = (kinds: Spot['kind'][], reach: number) => spots
    .filter((s) => kinds.includes(s.kind) && finite(s.x, s.y, s.z, s.yaw))
    .map((s) => ({ s, d: Math.hypot(s.x - at.x, s.z - at.z) }))
    .filter(({ d }) => d <= reach)
    .sort((a, b) => a.d - b.d)
  for (const [kinds, reach] of [[['bench', 'patio'], SEAT_REACH], [['shop'], SHOP_REACH]] as const) {
    for (const { s } of by([...kinds], reach)) {
      const f = free(Math.round(s.x), Math.round(s.z))
      if (f !== null) return { ...s, y: f }
    }
  }
  return null
}

/** The car's heading as summon.ts has it (front at cos, sin) from a facing (0 north, a quarter turn east). */
export const headingOf = (yaw: number) => Math.atan2(-Math.cos(yaw), Math.sin(yaw))

// ── Wiring: what main.ts gives the arrival, and the arrival as entry.ts runs it ──

/** The air the camera makes on each drop: a soft sweep down, quieter than a near miss (main.ts `nearMissWhoosh`). */
export const DROP_SOUND: Patch = { how: 'struck', hard: 0.05, rough: 1, shape: 'lump', pitch: 80, ring: 0.03, damp: 0.97, air: { from: 2400, to: 240, for: 0.42, gain: 0.8, q: 0.9 }, gain: 0.32 }

export interface Needs {
  place: PlaceRecord | null
  car: CarRecord | null
  realm: string | null
  /** Whether the release lists the finest tile at a column (cells). */
  inside(x: number, z: number): boolean
  /** Where a body could stand at a column (cells; arrival.ts `footing`), or null. */
  footing(x: number, z: number): number | null
  /** Seats and shop fronts round a place (neighborhood.ts `spots`), and keeping the neighbour off the one taken. */
  spots?(xM: number, zM: number, radiusM: number): Spot[]
  claim?(at: { x: number; z: number } | null): void
  /** Squares and shops built round this place (metres) rather than round the camera while it comes down, until null; and whether all are built. */
  hold?(atM: { x: number; z: number } | null): void
  settled?(): boolean
  /** Makes the last car again and parks it by `by` (cells); main.ts keeps what kind it is. */
  restore?(car: NonNullable<Goal['car']>, by: { x: number; z: number; ahead?: number }): Promise<unknown>
  /** The body sits (a bench, a café's table), and reads its phone (there or at a shop's front); off again as it moves. */
  sit(on: boolean): void
  phone(on: boolean): void
  /** Whether the player has set off (walking, flying, driving): they stand up. Not asked in the first `SETTLE_MS` after they are set down. */
  moving(): boolean
  now?(): number
  /** Each frame, until the way to stop is called. */
  watch(each: () => void): () => void
  /** Each drop of the camera (`DROP_SOUND`). */
  drop?(i: number): void
  /** The map is over the world: the cover (`veil`) may go. */
  shown?(): void
  /** The player is down and their last car parked: say it is theirs (once). */
  pointOut?(): void
}

/** What the arrival found and did, for the Studio and the checks (`engine.homecoming`). */
export interface Arrived {
  goal: Goal
  stand: { at: [number, number, number]; yaw: number } | null
  spot: Spot | null
  car: 'none' | 'asked' | 'parked' | 'failed'
  /** How many drops the camera made, whether the body is down, and whether the car was pointed out. */
  dropped: number
  landed: boolean
  pointed: boolean
}

/** The arrival for main.ts to hand entry.ts (`arrive`), and what it found (`arrived`). */
export function homecoming(n: Needs): { arrival: Arrival; arrived: Arrived } {
  const g = goal(n.place, n.car, n.realm, n.inside)
  const arrived: Arrived = { goal: g, stand: null, spot: null, car: g.car ? 'asked' : 'none', dropped: 0, landed: false, pointed: false }
  // Once they are down and the car is there, whichever comes last.
  let here = false
  const point = () => { if (!here || arrived.car !== 'parked' || arrived.pointed) return; arrived.pointed = true; n.pointOut?.() }
  const arrival: Arrival = {
    // Standing (not seated), facing the way the map looks from the opening (downtown): the swing need not turn round to them.
    goal: { x: g.x, z: g.z, yaw: SCENIC.yaw, name: g.name, sub: g.from === 'first' ? 'San Francisco' : undefined, pin: g.from === 'first' ? g.name : 'You', exact: g.from !== 'first' },
    from: SCENIC,
    ready(stand) {
      arrived.stand = { at: [stand.at[0], stand.at[1], stand.at[2]], yaw: stand.yaw }
      if (!arrived.spot) n.hold?.({ x: stand.at[0] / M, z: stand.at[2] / M })
      if (!g.car || !n.restore) return
      // By the nearest kerb, one in front of them rather than behind: in the view they arrive to.
      void n.restore(g.car, { x: stand.at[0], z: stand.at[2], ahead: headingOf(stand.yaw) }).then((t) => { arrived.car = t ? 'parked' : 'failed'; point() }, () => { arrived.car = 'failed' })
    },
    spot(stand) {
      const s = n.spots ? pick({ x: stand.at[0], z: stand.at[2] }, n.spots(stand.at[0] / M, stand.at[2] / M, Math.max(SEAT_REACH, SHOP_REACH) / M + 5), n.footing) : null
      arrived.spot = s
      if (!s) return null
      n.claim?.(s)
      n.hold?.({ x: s.x / M, z: s.z / M })
      return { at: [s.x, s.y, s.z], yaw: s.yaw, name: s.name }
    },
    landed() {
      arrived.landed = true
      const s = arrived.spot
      // Reading their phone: on a bench or at a café's table, sitting; at a shop's front, standing.
      if (s && s.kind !== 'shop') n.sit(true)
      if (s) n.phone(true)
      // Up again as soon as they set off (not while the body settles); the neighbour who sits there may come back once
      // they have gone, and the squares and shops are built round wherever they go from then on.
      const now = n.now ?? (() => performance.now()), down = now()
      const stop = n.watch(() => {
        if (now() - down < SETTLE_MS || !n.moving()) return
        stop()
        if (s) n.phone(false)
        if (s && s.kind !== 'shop') n.sit(false)
        if (s) n.claim?.(null)
        n.hold?.(null)
      })
    },
    settled: () => n.settled?.() ?? true,
    here: () => { here = true; point() },
    drop: (i) => { arrived.dropped++; n.drop?.(i) },
    shown: () => n.shown?.(),
  }
  return { arrival, arrived }
}

/**
 * A cover the colour of the map's sea, over the world and under the loader and the map, from the page's first moment
 * until the map has drawn (#711): what the loader fades onto is the map, never the first view behind it. Returns the
 * way to take it off (once; again does nothing); it takes itself off after `mostMs` whatever happens.
 */
export function veil(doc: Document = document, mostMs = 25_000): () => void {
  const el = doc.createElement('div')
  el.id = 'arrival-veil'
  el.setAttribute('aria-hidden', 'true')
  el.style.cssText = 'position:fixed;inset:0;z-index:39;background:#0d4b82;pointer-events:none;transition:opacity .25s ease-out'
  doc.body.append(el)
  let on = true
  const off = () => { if (!on) return; on = false; clearTimeout(most); el.style.opacity = '0'; setTimeout(() => el.remove(), 300) }
  // An arrival that never began (no map, no way in) never leaves the page covered.
  const most = setTimeout(off, mostMs)
  return off
}
