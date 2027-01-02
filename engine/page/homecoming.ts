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
 * Salesforce Tower standing up out of the Financial District with the Bay Bridge beyond (heroes.json, places.ts
 * `latLonToWorldM`). Chosen by looking at frames from three candidates (Union Square, the Ferry Building, this).
 */
export const SCENIC: Cam & { name: string } = { cx: 52790, cz: 66980, yaw: 2.2, tilt: 0.9, span: 2600, name: 'Downtown' }

/**
 * Where someone with no place of their own lands: Columbus Ave in North Beach. entry.ts's default too, and `yaw` is how
 * a start from its map of places faces there; the arrival of a first visit faces by `firstYaw`.
 */
export const FIRST_PLACE = { x: 52125, z: 66340, yaw: 2.35, name: 'North Beach' } as const

/**
 * What a first visit looks at (#3310): the Transamerica Pyramid (metres, heroes.json's point) at the end of Columbus Ave.
 * They face 3 degrees to the left of it (`past`, radians, to the right), down the street, and a little up (`up`), so that
 * the whole of it stands under the place's name in the middle of the picture, whatever the picture's shape. Turned far
 * enough to have it beside the name instead, the shop's awning (to the right) or its wall and the corner's tree (to the
 * left) filled the picture; and straight at it, a phone's eye, which is higher, is under the awning.
 */
export const FIRST_SIGHT = { x: 52580, z: 66743, past: -0.05, up: 0.14 } as const
/** The way a first visit faces from where they really stand (cells). */
export const firstYaw = (x: number, z: number): number => Math.atan2(FIRST_SIGHT.x - x / M, z / M - FIRST_SIGHT.z) + FIRST_SIGHT.past

/**
 * A start that is asked for by name (`?start=clay`, #2504): free roam from a place chosen for its street, with a car
 * at the kerb and the weather it was chosen in. It wins over what is saved for that visit only: nothing of the save
 * is read for it or written during it, so whoever tries one comes back to their own place and car. A first visit is
 * not sent here on its own.
 */
export interface Start {
  x: number
  z: number
  yaw: number
  name: string
  /** The car waiting there, and where (cells, facing 0 north). `y` is not read: the road's top is found there. */
  car: NonNullable<Goal['car']>
  /** The hour, rain, haze and clouds it opens in, by their names in the address, where any of them wins over it. */
  sky: { hour: number; rain: number; haze: number; clouds: number }
}
/** By Powell on Clay St, looking down the hill past Stockton and Grant to the Pyramid. */
export const STARTS: Readonly<Record<string, Start>> = {
  clay: {
    x: 51997.1, z: 66890.9, yaw: 1.36, name: 'Chinatown',
    car: { kind: { from: 'summon', model: 'toro_furia_60', color: 'Red' }, left: { x: 520_024, y: 0, z: 668_919, yaw: 1.407 } },
    sky: { hour: 18.4, rain: 0.7, haze: 0.12, clouds: 0.5 },
  },
}
/** Ways in that say themselves where the visit begins: a start asked for beside one of them is not used. */
const OWN_WAY = ['at', 'll', 'scenario'] as const
/** The start the address asks for, or null: an unknown name, or another way in beside it, is none. */
export function startAsked(query: URLSearchParams): Start | null {
  const name = query.get('start')
  if (!name || !Object.hasOwn(STARTS, name)) return null
  if (OWN_WAY.some((k) => query.has(k)) || query.get('intro') === '1' || query.get('delivery') === '1' || query.get('arrival') === '0' || query.get('first') !== null) return null
  return STARTS[name]
}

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
  from: 'saved' | 'car' | 'first' | 'start'
  /** The last car, to be made again, and where it was left (cells), or null. */
  car: { kind: Exclude<CarKind, { from: 'other' }>; left: { x: number; y: number; z: number; yaw: number } } | null
}

const finite = (...ns: number[]) => ns.every(Number.isFinite)

/**
 * Where a player arrives. Their place on foot if it belongs to this realm (any release: a newer one is the same
 * city), else where they left their last car, else North Beach. The car comes along when it can be made again (the
 * garage's car or a street model, not a made thing) and was left in this realm. A `start` asked for by name comes
 * before them all, with its own car.
 */
export function goal(place: PlaceRecord | null, car: CarRecord | null, realm: string | null, inside: (xCells: number, zCells: number) => boolean = () => true, start: Start | null = null): Goal {
  if (start && inside(start.x * M, start.z * M)) return { x: start.x, z: start.z, yaw: start.yaw, name: start.name, from: 'start', car: start.car }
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
  /** On a bench; at a café's table; at a shop's front, looking in (a first visit looks down the street instead). */
  kind: 'bench' | 'patio' | 'shop'
  /** The shop's or the square's name, where it has one. */
  name?: string
}

/** From one who sits at a café's table to the middle of it (cells; neighborhood-props.ts `SITTER_OUT.cafe`). */
export const TO_TABLE = 7.5
/** A parasol's radius with room for the lens beside it, and how far back and to the right of a sitter the eye goes at most (person.ts `BEHIND`, `SEATED`), cells. */
const PARASOL = 12.5, EYE = { back: 84, aside: 6 }
/** The tables (cells) that the seats at them are turned to, one for each pair. */
function tablesOf(spots: readonly Spot[]): { x: number; z: number }[] {
  const tables: { x: number; z: number }[] = []
  for (const s of spots) {
    if (s.kind !== 'patio' || !finite(s.x, s.z, s.yaw)) continue
    const x = s.x + Math.sin(s.yaw) * TO_TABLE, z = s.z - Math.cos(s.yaw) * TO_TABLE
    if (!tables.some((t) => Math.hypot(t.x - x, t.z - z) < 3)) tables.push({ x, z })
  }
  return tables
}
/** Whether a parasol stands between somebody here and the eye behind them. Their own is over the table before them. */
function hidden(s: Spot, tables: readonly { x: number; z: number }[]): boolean {
  const sin = Math.sin(s.yaw), cos = Math.cos(s.yaw)
  const ex = -sin * EYE.back + cos * EYE.aside, ez = cos * EYE.back + sin * EYE.aside, long = ex * ex + ez * ez
  return tables.some((t) => {
    const dx = t.x - s.x, dz = t.z - s.z
    if (dx * sin - dz * cos > 0) return false
    const u = Math.min(1, Math.max(0, (dx * ex + dz * ez) / long))
    return Math.hypot(dx - ex * u, dz - ez * u) < PARASOL
  })
}

/**
 * What the player is found doing at `at` (cells): sitting on the nearest bench or café table within SEAT_REACH, else
 * standing at the nearest shop front within SHOP_REACH, else nothing (they stand where they were). `free` says a spot
 * is clear for a body (arrival.ts `footing`), and gives the feet's height there. A spot with another café table's
 * parasol between them and the eye behind them is passed over: it hid the player from their first sight of the game (#2504).
 */
export function pick(at: { x: number; z: number }, spots: readonly Spot[], free: (x: number, z: number) => number | null): Spot | null {
  const tables = tablesOf(spots)
  const by = (kinds: Spot['kind'][], reach: number) => spots
    .filter((s) => kinds.includes(s.kind) && finite(s.x, s.y, s.z, s.yaw) && !hidden(s, tables))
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
  /** The start the address asked for (`startAsked`), if any. */
  start?: Start | null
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
  /** Whether what the game needs to be played has loaded (main/behind-loader.ts): the loader stays up until it has. */
  playable?(): boolean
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
  /** Ends what they were found doing, as setting off does: up from the seat, the phone put away. Nothing once they have. */
  rise(): void
}

/** The arrival for main.ts to hand entry.ts (`arrive`), and what it found (`arrived`). */
export function homecoming(n: Needs): { arrival: Arrival; arrived: Arrived } {
  const g = goal(n.place, n.car, n.realm, n.inside, n.start)
  const arrived: Arrived = { goal: g, stand: null, spot: null, car: g.car && n.restore ? 'asked' : 'none', dropped: 0, landed: false, pointed: false, rise: () => {} }
  /** A place of the game's choosing, not one of their own: said by its name. */
  const named = g.from === 'first' || g.from === 'start'
  // Once they are down and the car is there, whichever comes last.
  let here = false
  const point = () => { if (!here || arrived.car !== 'parked' || arrived.pointed) return; arrived.pointed = true; n.pointOut?.() }
  const arrival: Arrival = {
    // Standing (not seated), facing the way the map looks from the opening (downtown): the swing need not turn round to
    // them. A start is chosen for what it looks at, so it is faced its own way. (This yaw also settles which clear place
    // they stand at, and so which shop is nearest; `spot` has the last word on where they look.)
    goal: { x: g.x, z: g.z, yaw: g.from === 'start' ? g.yaw : SCENIC.yaw, name: g.name, sub: named ? 'San Francisco' : undefined, pin: named ? g.name : 'You', exact: g.from !== 'first' },
    from: SCENIC,
    ready(stand) {
      arrived.stand = { at: [stand.at[0], stand.at[1], stand.at[2]], yaw: stand.yaw }
      if (!arrived.spot) n.hold?.({ x: stand.at[0] / M, z: stand.at[2] / M })
      if (!g.car || !n.restore) return
      // By the nearest kerb, one in front of them rather than behind: in the view they arrive to.
      void n.restore(g.car, { x: stand.at[0], z: stand.at[2], ahead: headingOf(stand.yaw) }).then((t) => { arrived.car = t ? 'parked' : 'failed'; point() }, () => { arrived.car = 'failed' })
    },
    around(stand) {
      if (!n.spots || g.from === 'start') return true
      n.hold?.({ x: stand.at[0] / M, z: stand.at[2] / M })
      return n.settled?.() ?? true
    },
    spot(stand) {
      // (At a start they stand where it was chosen, on their feet beside the car: no bench across the square.)
      const near = n.spots && g.from !== 'start' ? pick({ x: stand.at[0], z: stand.at[2] }, n.spots(stand.at[0] / M, stand.at[2] / M, Math.max(SEAT_REACH, SHOP_REACH) / M + 5), n.footing) : null
      // A first visit stands at the same shop's front, but faces the street and the Pyramid, not the shop's wall (#3310).
      // (A seat is sat on its own way.)
      const first = g.from === 'first' && near?.kind === 'shop'
      const s = near && first ? { ...near, yaw: firstYaw(near.x, near.z) } : near
      arrived.spot = s
      if (!s) return null
      n.claim?.(s)
      n.hold?.({ x: s.x / M, z: s.z / M })
      return { at: [s.x, s.y, s.z], yaw: s.yaw, pitch: first ? FIRST_SIGHT.up : undefined, name: s.name }
    },
    // (No seat or shop near, or the shops were too slow to come: a first visit still faces the street and the Pyramid.)
    look: (at) => g.from === 'first' ? { yaw: firstYaw(at[0], at[2]), pitch: FIRST_SIGHT.up } : null,
    abandoned() {
      if (arrived.landed) return
      if (arrived.spot) n.claim?.(null)
      n.hold?.(null)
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
      let risen = false
      const rise = arrived.rise = () => {
        if (risen) return
        risen = true
        stop()
        if (s) n.phone(false)
        if (s && s.kind !== 'shop') n.sit(false)
        if (s) n.claim?.(null)
        n.hold?.(null)
      }
      const stop = n.watch(() => { if (now() - down >= SETTLE_MS && n.moving()) rise() })
    },
    settled: () => n.settled?.() ?? true,
    // (The last car is made again behind the loader too: its cells are cut on this page's thread.)
    playable: () => arrived.car !== 'asked' && (n.playable?.() ?? true),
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
  const off = () => { if (!on) return; on = false; if (most !== undefined) clearTimeout(most); el.style.opacity = '0'; setTimeout(() => el.remove(), 300) }
  // An arrival that never began (no map, no way in) never leaves the page covered; pass `mostMs <= 0` when the caller
  // owns dismissal alongside `#loading` so a slow mobile load never drops the veil onto the first view early.
  const most = mostMs > 0 ? setTimeout(off, mostMs) : undefined
  return off
}

type V3 = [number, number, number]
/** A point along the quadratic curve from `a` bending towards `c` to `b`. */
export const bezier3 = (a: readonly number[], c: readonly number[], b: readonly number[], t: number): V3 => {
  const s = 1 - t
  return [s * s * a[0] + 2 * s * t * c[0] + t * t * b[0], s * s * a[1] + 2 * s * t * c[1] + t * t * b[1], s * s * a[2] + 2 * s * t * c[2] + t * t * b[2]]
}
/** How the swoop may bend (cells): towards a point this far back (from the way they face, radians turned) and this high over the eye it ends at. The first is the one it was built with. */
const BENDS: readonly (readonly [turn: number, back: number, over: number])[] = [
  [0, 140, 220], [0.7, 140, 220], [-0.7, 140, 220], [1.4, 120, 200], [-1.4, 120, 200],
  [0, 70, 300], [0, 200, 120], [0.7, 200, 120], [-0.7, 200, 120], [Math.PI, 120, 200],
]
/** How close (cells) the swoop's eye may pass to something solid: the lens's near side, and a little more. */
export const SWOOP_CLEAR = 4
/** Samples along the swoop that are checked. */
const SWOOP_SAMPLES = 40

/**
 * The swoop's bend (#711): of arcs from `from` down to the eye `to` (cells), bending through a point back from the way
 * the player faces (`yaw`) and over them, the first whose eye stays `SWOOP_CLEAR` from anything `solid` (a trunk, a
 * crown, a wall) and keeps the head (`head`) in sight for the last half of the way. Where every arc meets something,
 * the one that meets least. `blocked` is how many samples met something (0: clear); `seen` how many of the last half
 * lost sight of the head.
 */
export function swoopBend(from: readonly number[], to: readonly number[], head: readonly number[], yaw: number, solid: (x: number, y: number, z: number) => boolean): { ctrl: V3; blocked: number; seen: number } {
  const near = (p: V3) => {
    if (solid(p[0], p[1], p[2])) return true
    for (const [dx, dy, dz] of [[SWOOP_CLEAR, 0, 0], [-SWOOP_CLEAR, 0, 0], [0, SWOOP_CLEAR, 0], [0, -SWOOP_CLEAR, 0], [0, 0, SWOOP_CLEAR], [0, 0, -SWOOP_CLEAR]]) if (solid(p[0] + dx, p[1] + dy, p[2] + dz)) return true
    return false
  }
  const sight = (p: V3) => {
    const dx = head[0] - p[0], dy = head[1] - p[1], dz = head[2] - p[2], d = Math.hypot(dx, dy, dz), n = Math.ceil(d / 3)
    // (The last few cells are the body's own head and what it sits on.)
    for (let i = 1; i < n - 2; i++) { const t = i / n; if (solid(p[0] + dx * t, p[1] + dy * t, p[2] + dz * t)) return false }
    return true
  }
  let best: { ctrl: V3; blocked: number; seen: number } | null = null
  for (const [turn, back, over] of BENDS) {
    const fx = Math.sin(yaw + turn), fz = -Math.cos(yaw + turn)
    const ctrl: V3 = [to[0] - fx * back, Math.max(to[1] + over, from[1] * 0.3 + to[1] * 0.7), to[2] - fz * back]
    let blocked = 0, seen = 0
    // (Eased as the camera moves: the samples are where it is, evenly in time. The end is the eye itself, whoever's it is.)
    for (let i = 1; i < SWOOP_SAMPLES; i++) {
      const u = i / SWOOP_SAMPLES, e = u < 0.5 ? 4 * u * u * u : 1 - (-2 * u + 2) ** 3 / 2, p = bezier3(from, ctrl, to, e)
      if (near(p)) blocked++
      if (u > 0.5 && !sight(p)) seen++
    }
    const cand = { ctrl, blocked, seen }
    if (!blocked && !seen) return cand
    if (!best || blocked * 4 + seen < best.blocked * 4 + best.seen) best = cand
  }
  return best!
}

/**
 * Where the swoop ends (#711): the eye behind the player (`eye`, cells), brought in towards their head along the way
 * the eye looks until it is `clear` of anything `solid` and nothing stands between (as the game's own eye comes in
 * past a wall, eye.ts `clearWay`, with the swoop's wider room: a trunk by a bench is not grazed as it lands).
 */
export function clearEye(head: readonly number[], eye: readonly number[], solid: (x: number, y: number, z: number) => boolean, clear = SWOOP_CLEAR): V3 {
  const off = [eye[0] - head[0], eye[1] - head[1], eye[2] - head[2]], far = Math.hypot(off[0], off[1], off[2])
  const at = (r: number): V3 => [head[0] + off[0] * r, head[1] + off[1] * r, head[2] + off[2] * r]
  if (far < 1) return at(1)
  const near = (p: V3) => solid(p[0], p[1], p[2]) || [[clear, 0, 0], [-clear, 0, 0], [0, clear, 0], [0, -clear, 0], [0, 0, clear], [0, 0, -clear]].some(([dx, dy, dz]) => solid(p[0] + dx, p[1] + dy, p[2] + dz))
  // How far out the way is open: from a little past the head (its own cells) to the first thing in it.
  let open = 1
  for (let s = 3; s <= far; s += 1) { const p = at(s / far); if (solid(p[0], p[1], p[2])) { open = Math.max(0, (s - clear) / far); break } }
  for (let r = open; r > 0; r -= 1 / far) if (!near(at(r))) return at(r)
  return at(Math.min(open, 3 / far))
}
