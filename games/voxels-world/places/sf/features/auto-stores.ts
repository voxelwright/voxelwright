// The Auto Stores in the world (#1088, auto-stores.ts) as a page feature: a player who drives or walks up to a store's
// door gets its showroom. The car on show stands at the kerb under the Car Podium's Palm Split lights
// (showroom-light.ts), the eye watches it from the street side, and the card (auto-store-ui.ts) buys it or hands over
// the keys. Every store has a pin on the map.
import { AUTO_STORES, SWING_FIRST, SWING_MOST, autoStore, ownedCars, storeEye, storeKind, storeRemade, type AutoStore, type AutoStoreSite, type OwnedCars, type StorePlayer } from '../auto-stores.ts'
import { autoStoreUi, type AutoStoreUi, type AutoStoreUiNeeds } from '../auto-store-ui.ts'
import type { Feature } from '../../../../../engine/page/feature-registry.ts'
import { expectModel } from '../../../../../engine/page/husk-residency.ts'
import type { Input } from '../../../../../engine/page/input.ts'
import type { Thing } from '../../../../../engine/page/living.ts'
import type { MapMarker } from '../../../../../engine/page/minimap.ts'
import { wallet as pageWallet, type Wallet } from '../../../../../engine/page/money.ts'
import { save, type CarKind } from '../../../../../engine/page/save.ts'
import type { ShowroomLight } from '../../../../../engine/page/showroom-light.ts'
import type { CarSummon, Shown } from '../../../../../engine/page/summon.ts'

export { showroomLight } from '../../../../../engine/page/showroom-light.ts'

const M = 10
/** How long the eye takes to come to the car (seconds), and the showroom's lens, wide and tall (degrees up and down). */
const EYE_IN = 0.8, FOV = 46, TALL_FOV = 68

export interface AutoStoresInit {
  input: Pick<Input, 'push'>
  player(): StorePlayer | null
  closedBecause(): string | null
  riding(): Thing | null
  /** Holds the driven car still. */
  hold(on: boolean): void
  cars: Pick<CarSummon, 'showcase' | 'remake' | 'adopt'>
  there(car: Thing): boolean
  remove(car: Thing): void
  /** Puts the player at the wheel of this car, remembered as `kind`. */
  drive(car: Thing, kind: CarKind): void
  notice(text: string): void
  light: ShowroomLight
  shot(by: { after(dt: number): void } | null): void
  /** Where the eye is (cells), and putting it somewhere. */
  eye(): { at: readonly number[]; yaw: number; pitch: number }
  setEye(at: readonly number[], yaw: number, pitch: number): void
  fov(): number
  setFov(degrees: number): void
  /** Whether the picture is taller than wide (the card is a sheet at its foot). */
  tall(): boolean
  wallet?: Pick<Wallet, 'balance' | 'canAfford' | 'debit'>
  owned?: OwnedCars
  ui?: (needs: AutoStoreUiNeeds) => AutoStoreUi
}

export interface AutoStoresFeature extends Feature<'autoStores', AutoStoresInit> {
  /** Whether a showroom is up. */
  readonly open: boolean
  readonly store: AutoStore | null
  /** The pins for the map (minimap.ts `markers`). */
  markers(): readonly MapMarker[]
  /** The world was reset: the visit ends. */
  reset(): void
}

/** A price tag on a store's pin. */
const TAG = 'M3 3h8.2a2 2 0 0 1 1.4.6l8 8a2 2 0 0 1 0 2.8l-6.2 6.2a2 2 0 0 1-2.8 0l-8-8A2 2 0 0 1 3 11.2zm4.5 3a1.5 1.5 0 1 0 0 3 1.5 1.5 0 0 0 0-3z'
const MARKERS: MapMarker[] = AUTO_STORES.map((s) => ({ x: s.x, z: s.z, name: s.name, colour: '#12a5b8', glyph: TAG, kind: 'store' }))

/** The lights' turn with a car heading `heading` (radians, its front at cos, sin): along it, their camera side (+z) to the street. */
export function rigYaw(site: Pick<AutoStoreSite, 'nx' | 'nz'>, heading: number): number {
  const streetward = -Math.sin(heading) * site.nx + Math.cos(heading) * site.nz
  return ((streetward >= 0 ? heading : heading + Math.PI) * 180) / Math.PI
}

const ease = (u: number) => (u < 0.5 ? 4 * u * u * u : 1 - (-2 * u + 2) ** 3 / 2)
const turned = (a: number, b: number) => Math.atan2(Math.sin(b - a), Math.cos(b - a))

let init: AutoStoresInit | null = null
let store: AutoStore | null = null
let ui: AutoStoreUi | null = null
/** Where the car on show stands (cells, `yaw` 0 north). */
let stage: Shown['at'] | null = null
let swing = SWING_FIRST
/** Which visit this is: two visits to one store share its site, so a late car is told apart by this. */
let visits = 0
/** Releases the HSK1 residency pin for the model currently on the showroom floor (#2061). */
let unexpect: (() => void) | null = null
const dropExpected = () => { unexpect?.(); unexpect = null }

/** Takes the screen for a visit, and returns the one way to give all of it back. */
function enter(o: AutoStoresInit, site: AutoStoreSite): () => void {
  visits++
  stage = null
  swing = SWING_FIRST
  const leaveInput = o.input.push({ name: 'auto-store', solid: true, text: true, still: true, neutralMovement: true })
  const held = !!o.riding()
  if (held) o.hold(true)
  const e = o.eye(), from = { at: [...e.at], yaw: e.yaw, pitch: e.pitch }, fovWas = o.fov()
  let t = 0
  o.shot({
    after(dt) {
      // (The eye stays where it was until there is a car to look at.)
      if (!stage) { o.setEye(from.at, from.yaw, from.pitch); return }
      t += dt
      const tall = o.tall(), to = storeEye(site, [stage.x, stage.y + 8, stage.z], swing, tall)
      const u = ease(Math.min(1, t / EYE_IN))
      o.setEye(from.at.map((v, i) => v + (to.at[i] - v) * u), from.yaw + turned(from.yaw, to.yaw) * u, from.pitch + (to.pitch - from.pitch) * u)
      o.setFov(fovWas + ((tall ? TALL_FOV : FOV) - fovWas) * u)
    },
  })
  return () => {
    dropExpected()
    leaveInput()
    if (held) o.hold(false)
    o.shot(null)
    o.setEye(from.at, from.yaw, from.pitch)
    o.setFov(fovWas)
    o.light.off()
    stage = null
  }
}

export const autoStoresFeature: AutoStoresFeature = {
  id: 'autoStores',
  get open() { return !!store?.site },
  get store() { return store },
  init(o: AutoStoresInit) {
    init = o
    const made = autoStore<Thing>({
      player: () => o.player(),
      closedBecause: () => o.closedBecause(),
      enter: (site) => enter(o, site),
      async show(site, model, paint, old) {
        dropExpected()
        unexpect = expectModel(model)
        const ask = storeRemade(model, paint)
        if (old && stage) return o.cars.remake(ask, stage, old, () => o.remove(old), true)
        const visit = visits
        const shown = await o.cars.showcase(ask, { x: site.x * M, z: site.z * M, nx: site.nx, nz: site.nz })
        // (A visit that ended while it was on its way: the caller takes the car away, and no light is hung.)
        if (!shown || visit !== visits || !store?.site) return shown?.thing ?? null
        stage = shown.at
        o.light.on([stage.x, stage.y + 1, stage.z], rigYaw(site, stage.yaw - Math.PI / 2))
        return shown.thing
      },
      there: (car) => o.there(car),
      remove: (car) => o.remove(car),
      // (In it first: then the car kept before is no one's seat, and `adopt` can take it away, as a summon does.)
      drive: (car, model, paint) => { o.drive(car, storeKind(model, paint)); o.cars.adopt(car) },
      notice: (text) => o.notice(text),
      render: (view) => ui?.show(view),
    }, o.wallet ?? pageWallet, o.owned ?? ownedCars(save))
    store = made
    ui = (o.ui ?? autoStoreUi)({
      pick: (m) => made.pick(m),
      paint: (p) => made.paint(p),
      buy: () => { made.buy() },
      testDrive: () => { made.testDrive() },
      leave: () => made.leave(),
      turn: (by) => { swing = Math.max(-SWING_MOST, Math.min(SWING_MOST, swing + by)) },
    })
  },
  markers: () => (init ? MARKERS : []),
  reset: () => store?.cancel(),
  onTick(dt) {
    store?.tick(dt)
    if (store?.site) init?.light.keep()
  },
  destroy() {
    store?.cancel()
    dropExpected()
    ui?.destroy()
    ui = null; store = null; init = null; stage = null
  },
}
