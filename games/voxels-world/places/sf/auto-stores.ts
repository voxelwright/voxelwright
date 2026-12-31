// Auto Stores (#1088, release/v1-vision.md Pillar 10): showrooms where real dealerships stand. Drive or walk up to
// one and its car stands at the kerb under the Car Podium's Palm Split lights, with a card to pick a model, a colour and
// a finish, buy it with the money the wallet holds (money.ts), or test drive it for nothing.
//
// This file decides, and touches nothing: where the stores are, what they sell and for how much, buying (`buyCar`), the
// order of a visit (`autoStore`) and the eye that watches the car (`storeEye`). features/auto-stores.ts puts them in the
// world, auto-store-ui.ts draws the card, showroom-light.ts hangs the lights; test/auto-stores.mjs checks the rules here
// without a page.
//
// Units: metres where a site is named (as the places data has it) and for the player, cells (10 cm) for the car and eye.
// Strictly erasable TypeScript.
import { coatOf, type Respray } from '../../../../engine/page/paint.ts'
import type { Wallet } from '../../../../engine/page/money.ts'
import type { CarKind, OwnedCarRecord, Save } from '../../../../engine/page/save.ts'
import type { Remade } from '../../../../engine/page/summon.ts'
import { fleetModels } from '../../../../engine/page/valet-models.ts'

/** A store: the front of a real dealership in the places data (metres, its front facing `nx, nz`), under a name of our own. */
export interface AutoStoreSite {
  id: string
  name: string
  street: string
  /** The address in the places data; sf/brands.json renames the sign there to `name`. */
  address: string
  x: number
  z: number
  nx: number
  nz: number
  /** What it sells (`STORE_CARS` models); every car where this is not said. */
  sells?: readonly string[]
}

/** The front of the Marconi store that its cars stand behind (showroom.ts), on Van Ness itself: the store's card opens at its other front, so walking in to look at a car does not bring the card up. */
export const SHOWROOM_FRONT = { x: 50960.1, z: 67987.9, nx: 0.986, nz: -0.169, widthM: 14 } as const

/** Each has open street before its door and no garage within 40 m (checked against the built city, 2026-12-10). */
export const AUTO_STORES: readonly AutoStoreSite[] = [
  { id: 'van-ness', name: 'Marconi Van Ness', street: 'Van Ness Avenue', address: '901 Van Ness Ave', x: 50931.6, z: 68009, nx: 0.16, nz: 0.987, sells: ['saloon', 'polygon'] },
  { id: 'valencia', name: 'Valencia Auto Store', street: 'Valencia Street', address: '412 Valencia Street', x: 50892.7, z: 69959.2, nx: 0.996, nz: -0.085 },
  { id: 'mission', name: 'Mission Auto Store', street: 'Mission Street', address: '3146 Mission Street', x: 51170.1, z: 72099.3, nx: 0.892, nz: 0.453 },
  { id: 'bayview', name: 'Bayview Auto Store', street: '3rd Street', address: '5501 3rd St', x: 53510.9, z: 74264.1, nx: 0.573, nz: -0.82 },
]

/** The Buy button's note, word for word as the owner gave it (release/v1-vision.md; the test compares the two). */
export const BUY_NOTE = "More ways to earn money coming soon — feel free to drive it off the lot, this one's on us."

/**
 * What the stores sell and for how much, in dollars. A fresh save holds $75 (money.ts) and a delivery pays about $10–30
 * (delivery.ts `basePay` and tip), so the cheapest car is a few dozen deliveries and the fastest is a long goal. Not
 * sold: the Delivery Scooter (free in the Valet), the PayMo robotaxi and the police Interceptor.
 */
export const STORE_CARS = [
  { model: 'kart', name: 'Racing kart', price: 600 },
  { model: 'pious', name: fleetModels.pious, price: 900 },
  { model: 'saloon', name: fleetModels.saloon, price: 1200 },
  { model: 'rove', name: fleetModels.rove, price: 1600 },
  { model: 'coupe', name: 'Sports coupe', price: 1800 },
  { model: 'polygon', name: fleetModels.polygon, price: 2200 },
  { model: 'suv', name: fleetModels.suv, price: 2600 },
  { model: 'caliber_hawk', name: fleetModels.caliber_hawk, price: 3200 },
  { model: 'jager_t_pose', name: fleetModels.jager_t_pose, price: 3800 },
  { model: 'hoshi_wrt', name: fleetModels.hoshi_wrt, price: 4800 },
  { model: 'valor_duelist', name: fleetModels.valor_duelist, price: 5600 },
  { model: 'adler', name: fleetModels.adler, price: 6500 },
  { model: 'steiner', name: fleetModels.steiner, price: 8000 },
  { model: 'furia', name: fleetModels.furia, price: 12000 },
  { model: 'toro_furia_60', name: fleetModels.toro_furia_60, price: 15000 },
] as const
export type StoreModel = (typeof STORE_CARS)[number]['model']
export const storeCar = (model: string) => STORE_CARS.find((c) => c.model === model) ?? null
/** Whether a store sells a model. */
export const sells = (site: Pick<AutoStoreSite, 'sells'>, model: string): boolean => !!storeCar(model) && (site.sells?.includes(model) ?? true)

export const dollars = (n: number): string => `$${n.toLocaleString('en-US', { maximumFractionDigits: n % 1 ? 2 : 0, minimumFractionDigits: n % 1 ? 2 : 0 })}`

/** How to make a store's car in a paint (summon.ts `Remade`). The kart and coupe are asked for by colour, as older saves name them. */
export function storeRemade(model: StoreModel, paint: Respray | null): Remade {
  const respray = paint ? { respray: coatOf(paint) } : {}
  return model === 'coupe' || model === 'kart' ? { model, color: 'Red', ...respray } : { model, ...respray }
}
/** What the save calls that car once it is driven (save.ts `CarKind`), so it is made again the same. */
export function storeKind(model: StoreModel, paint: Respray | null): CarKind {
  const respray = paint ? { respray: paint } : {}
  if (model === 'coupe' || model === 'kart') return { from: 'summon', model, color: 'Red', ...respray }
  return { from: 'street', model, paint: -1, name: fleetModels[model], ...respray }
}

/* ── The cars the player owns ─────────────────────────────────────────────────────────────────────────────────────── */

export interface OwnedCars {
  list(): readonly OwnedCarRecord[]
  get(model: string): OwnedCarRecord | null
  add(model: string, paint: Respray | null): void
  remove(model: string): void
  /** Takes in what another tab has saved, which its storage event may not have told this one yet. */
  sync(): void
}

/** Check the full collection but only write the store's purchases. */
export function ownedCars(store: Save, now: () => number = Date.now): OwnedCars {
  const purchases = () => store.get('owned')?.cars ?? []
  const self: OwnedCars = {
    list: () => store.collection(),
    get: (model) => store.collection().find((c) => c.model === model) ?? null,
    add(model, paint) {
      store.set('owned', { cars: [...purchases().filter((c) => c.model !== model), { model, bought: now(), ...(paint ? { respray: paint } : {}) }] })
    },
    remove(model) {
      store.set('owned', { cars: purchases().filter((c) => c.model !== model) })
    },
    sync() { store.flush() },
  }
  return self
}

export type BuyResult = { ok: true; price: number } | { ok: false; why: 'unknown' | 'owned' } | { ok: false; why: 'funds'; short: number }

/**
 * Buys a car in a paint: the money goes and the car is the player's, or neither. The ownership is written first so the
 * wallet's flush (money.ts writes at once) puts both in storage together.
 */
export function buyCar(wallet: Pick<Wallet, 'balance' | 'canAfford' | 'debit'>, owned: OwnedCars, model: string, paint: Respray | null): BuyResult {
  const car = storeCar(model)
  if (!car) return { ok: false, why: 'unknown' }
  // The money and the list are one save: bring both up to date before reading either.
  owned.sync()
  if (owned.get(model)) return { ok: false, why: 'owned' }
  const short = () => ({ ok: false as const, why: 'funds' as const, short: Math.round((car.price - wallet.balance) * 100) / 100 })
  if (!wallet.canAfford(car.price)) return short()
  owned.add(model, paint)
  if (!wallet.debit(car.price)) { owned.remove(model); return short() }
  return { ok: true, price: car.price }
}

/* ── Where a store is ─────────────────────────────────────────────────────────────────────────────────────────────── */

/**
 * The ground before a door that opens the store, metres: `out` from the front into the street, `along` to either side.
 * A car pulls up at the kerb or in the lane beside it; a person walks right up to the door, so someone going by on the
 * pavement is not pulled in.
 */
export const ZONE = { drive: { in: 1, out: 9, along: 6 }, foot: { in: 1, out: 2.6, along: 2.8 } } as const

function inZone(s: Pick<AutoStoreSite, 'x' | 'z' | 'nx' | 'nz'>, x: number, z: number, z0: { in: number; out: number; along: number }, margin = 0): boolean {
  const dx = x - s.x, dz = z - s.z, out = dx * s.nx + dz * s.nz, along = dz * s.nx - dx * s.nz
  return out > -z0.in - margin && out < z0.out + margin && Math.abs(along) < z0.along + margin
}
/** The store whose door the player is at (metres), or null. */
export const storeAt = (x: number, z: number, driving: boolean): AutoStoreSite | null =>
  AUTO_STORES.find((s) => inZone(s, x, z, driving ? ZONE.drive : ZONE.foot)) ?? null
/** Whether the player is still about a store's door: it does not open again until they have left this. */
export const stillAbout = (x: number, z: number): boolean => AUTO_STORES.some((s) => inZone(s, x, z, ZONE.drive, 4))

/** Before the glass of the Marconi showroom (metres), which a car can leave through: no planter and no parked car stands there. */
export const beforeShowroom = (x: number, z: number): boolean => inZone(SHOWROOM_FRONT, x, z, { in: 1, out: 14, along: 8 })
/** The kerb along a store's front (metres), where the car on show is parked, and before the Marconi showroom: street parking leaves both clear (street.ts `noParking`). */
export const onForecourt = (x: number, z: number): boolean => AUTO_STORES.some((s) => inZone(s, x, z, { in: 1, out: 11, along: 13 })) || beforeShowroom(x, z)

/* ── The eye ──────────────────────────────────────────────────────────────────────────────────────────────────────── */

/** How far round from straight across the street the eye can be turned (radians), and where it starts. */
export const SWING_MOST = 1.25, SWING_FIRST = 0.62
/** How far the eye is turned off the car so the card does not cover it: right of a wide picture, down from a tall one. */
const CARD_YAW = 0.25, CARD_PITCH = -0.32

/**
 * The eye that watches the car at `car` (cells): on the street side of it (never in the building), `swing` radians round
 * from straight across. `yaw` and `pitch` are the engine's (forward = sin yaw, sin pitch, -cos yaw).
 */
export function storeEye(site: Pick<AutoStoreSite, 'nx' | 'nz'>, car: readonly number[], swing: number, tall: boolean): { at: [number, number, number]; yaw: number; pitch: number } {
  const a = Math.atan2(site.nz, site.nx) + Math.max(-SWING_MOST, Math.min(SWING_MOST, swing))
  const far = tall ? 98 : 68
  const at: [number, number, number] = [car[0] + Math.cos(a) * far, car[1] + (tall ? 30 : 21), car[2] + Math.sin(a) * far]
  const dx = car[0] - at[0], dy = car[1] + 3 - at[1], dz = car[2] - at[2]
  return { at, yaw: Math.atan2(dx, -dz) + (tall ? 0 : CARD_YAW), pitch: Math.atan2(dy, Math.hypot(dx, dz)) + (tall ? CARD_PITCH : 0) }
}

/* ── A visit ──────────────────────────────────────────────────────────────────────────────────────────────────────── */

/** The player as the door sees them: metres, metres a second, and whether in a car. */
export interface StorePlayer { x: number; z: number; speed: number; driving: boolean }

/** What the card shows. */
export interface StoreView {
  site: AutoStoreSite
  model: StoreModel
  paint: Respray | null
  price: number
  balance: number
  /** The model is already the player's. */
  owned: boolean
  /** The car is being brought out, so it cannot be driven yet; or it could not be. */
  loading: boolean
  failed: boolean
  /** What was last done, in words ('' for nothing). */
  said: string
}

export interface StoreHost<Car> {
  /** Null while there is no one to come in (the first view, a reset). */
  player(): StorePlayer | null
  /** Why a store cannot be used now, in words, or null. */
  closedBecause(): string | null
  /** Takes the screen (keys, eye, lights, the player's car held still); returns the one way to give it all back. */
  enter(site: AutoStoreSite): () => void
  /** Puts a car on show, in `old`'s place when there is one (and takes `old` away). Null if it could not be made. */
  show(site: AutoStoreSite, model: StoreModel, paint: Respray | null, old: Car | null): Promise<Car | null>
  there(car: Car): boolean
  remove(car: Car): void
  /** The player takes the wheel of the car on show, and it is theirs to drive. */
  drive(car: Car, model: StoreModel, paint: Respray | null): void
  notice(text: string): void
  render(view: StoreView | null): void
}

export interface AutoStore {
  readonly site: AutoStoreSite | null
  readonly view: StoreView | null
  tick(dt: number): void
  pick(model: string): void
  paint(paint: Respray | null): void
  buy(): BuyResult | null
  /** Drives the car on show away, free: nothing is paid, nothing is owed and it can be left anywhere. False while there is no car yet. */
  testDrive(): boolean
  leave(): void
  /** The world was reset or the player was moved: the visit ends at once. */
  cancel(): void
}

/** How long the player stays at a door before it opens (seconds), and how fast a car may be going (metres a second). */
export const DWELL_S = 0.7, ROLL_IN = 3.5, WALK_IN = 6

export function autoStore<Car>(host: StoreHost<Car>, wallet: Pick<Wallet, 'balance' | 'canAfford' | 'debit'>, owned: OwnedCars): AutoStore {
  let site: AutoStoreSite | null = null
  let release: (() => void) | null = null
  let model: StoreModel = 'saloon'
  let paint: Respray | null = null
  let car: Car | null = null
  let said = ''
  let failed = false
  /** Counts what has been asked for, and which of it is on show; and which visit this is, so a late car is let go. */
  let wanted = 0, shown = -1, visit = 0
  let loading = false
  /** Not armed until the player has been away from every door: no store opens on arrival, or again on leaving. */
  let armed = false
  let dwell = 0

  const view = (): StoreView | null => site
    ? { site, model, paint, price: storeCar(model)!.price, balance: wallet.balance, owned: !!owned.get(model), loading: loading || shown !== wanted, failed, said }
    : null
  const render = () => host.render(view())

  /** Brings out what is asked for, one at a time: a colour picked while a car is on its way is made next, not beside it. */
  const refresh = async () => {
    if (loading) return render()
    const mine = visit
    loading = true
    while (site && mine === visit && shown !== wanted) {
      const asked = wanted
      failed = false
      render()
      let next: Car | null = null
      try { next = await host.show(site, model, paint, car) } catch (e) { console.warn(`auto store: the car could not be brought out: ${String(e)}`) }
      if (mine !== visit) { if (next !== null) host.remove(next); return }
      shown = asked
      if (next !== null) car = next
      else { failed = true; if (car !== null && !host.there(car)) car = null }
    }
    if (mine !== visit) return
    loading = false
    render()
  }
  const ask = () => { wanted++; said = ''; void refresh() }

  const open = (s: AutoStoreSite) => {
    site = s
    armed = false
    visit++
    loading = false
    said = ''
    release = host.enter(s)
    if (!sells(s, model)) model = STORE_CARS.find((c) => sells(s, c.model))!.model
    paint = owned.get(model)?.respray ?? null
    ask()
  }
  /** Every way out comes through here. `keep` leaves the car on show where it is (it is being driven away). */
  const close = (keep = false) => {
    if (!site) return
    visit++
    loading = false
    const was = car
    car = null
    site = null
    armed = false
    dwell = 0
    release?.()
    release = null
    if (!keep && was !== null) host.remove(was)
    render()
  }

  return {
    get site() { return site },
    get view() { return view() },
    tick(dt) {
      if (site) {
        if (host.closedBecause()) close()
        else if (car !== null && !loading && !host.there(car)) { car = null; ask() }
        return
      }
      const p = host.player()
      if (!p) { dwell = 0; return }
      if (!armed) { armed = !stillAbout(p.x, p.z); return }
      const s = storeAt(p.x, p.z, p.driving)
      if (!s || p.speed > (p.driving ? ROLL_IN : WALK_IN)) { dwell = 0; return }
      dwell += dt
      if (dwell < DWELL_S) return
      dwell = 0
      const why = host.closedBecause()
      if (why) { armed = false; host.notice(why); return }
      open(s)
    },
    pick(next) {
      const c = storeCar(next)
      if (!site || !c || !sells(site, next)) return
      // The model picked already is asked for again only if it could not be brought out.
      if (c.model === model) { if (failed) ask(); return }
      model = c.model
      paint = owned.get(model)?.respray ?? null
      ask()
    },
    paint(next) {
      if (!site) return
      paint = next
      ask()
    },
    buy() {
      if (!site) return null
      const name = storeCar(model)!.name
      const result = buyCar(wallet, owned, model, paint)
      if (result.ok) said = `The ${name} is yours. It’s in your Valet.`
      else if (result.why === 'funds') said = `You need ${dollars(result.short)} more to buy the ${name}.`
      else if (result.why === 'owned') said = `The ${name} is already in your Valet.`
      render()
      return result
    },
    testDrive() {
      if (!site || car === null || loading || shown !== wanted || failed || !host.there(car)) return false
      const out = car, m = model, p = paint
      close(true)
      host.drive(out, m, p)
      return true
    },
    leave: () => close(),
    cancel: () => close(),
  }
}
