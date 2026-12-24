import type { NorthBeach, NorthBeachWorld } from '../north-beach.ts'
import type { CargoBay, FoodItemKind } from '../../../../../engine/page/delivery-cargo.ts'
import type { PRACTICAL_UPGRADES, LightingId, VehicleUpgrades } from '../../../../../engine/page/delivery-vehicles.ts'
import type { Wallet } from '../../../../../engine/page/money.ts'
import type { GpsStop } from '../../../../../engine/page/gps.ts'
import type { Hud } from '../../../../../engine/page/hud.ts'
import type { Input } from '../../../../../engine/page/input.ts'
import type { StorePlaceMeta } from '../../../../../engine/page/interior-blueprint.ts'
import type { WalkInManager } from '../../../../../engine/page/walkin-interiors.ts'
import type { Living, Thing } from '../../../../../engine/page/living.ts'
import type { LocalLightSink } from '../../../../../engine/page/lights.ts'
import type { View } from '../../../../../engine/page/march.ts'
import type { MapSystem } from '../../../../../engine/page/minimap.ts'
import type { PlacesPayload } from '../../../src/neighborhood.ts'
import type { Person } from '../../../../../engine/page/people.ts'
import type { PhoneOS } from '../../../../../engine/page/phone.ts'
import type { Pieces } from '../../../../../engine/page/pieces.ts'
import type { Sound } from '../../../../../engine/page/sound/sound.ts'
import type { Street } from '../../../../../engine/page/street-api.ts'
import type { SimClock } from '../../../../../engine/runtime/sim-clock.ts'

export type CustomerPersonality = 'chill' | 'generous' | 'obnoxious' | 'picky' | 'hangry' | 'techbro'
export type RestaurantPersonality = 'fast' | 'busy' | 'obnoxious'
export type OrderStatus = 'offered' | 'accepted' | 'shopping' | 'waiting_delay' | 'in_transit' | 'delivered' | 'cancelled'
export type ShiftFocus = 'citywide' | 'restaurants' | 'supermarkets'

export interface ShiftState {
  active: boolean
  focus: ShiftFocus
  startedAt: number
  endedAt: number
  completed: number
  earnings: number
  likes: number
}

export interface ShiftSummary {
  focus: ShiftFocus
  durationS: number
  completed: number
  earnings: number
  likes: number
  endedAt: number
}

export interface ChatMessage {
  id: string
  from: 'customer' | 'driver' | 'system'
  text: string
  atMs: number
}

export interface ShoppingItem {
  id: string
  name: string
  price: number
  aisleNumber: number
  aisleName: string
  category: 'produce' | 'bakery' | 'dairy' | 'pantry' | 'snacks'
  collected: boolean
  heavy?: boolean
  fragile?: boolean
}

export interface DeliveryOrder {
  id: string
  code: string
  status: OrderStatus
  isSupermarket: boolean
  store: StorePlaceMeta
  restaurantTrait: RestaurantPersonality
  /** Delay seconds triggered at obnoxious/busy restaurants upon arrival. */
  delaySeconds: number
  delayRemaining: number
  delayExtensions: number
  delayReason: string
  customerName: string
  customerTrait: CustomerPersonality
  dropoff: {
    x: number
    z: number
    address: string
    seed: number
    roadNx?: number
    roadNz?: number
    curbVerified?: boolean
  }
  /** Template cargo items generated for this order. */
  itemSpecs: {
    name: string
    emoji: string
    kind: FoodItemKind
    baseW: number
    baseH: number
    weight: number
    fragile: boolean
    isLiquid: boolean
    hot: boolean
    cold: boolean
  }[]
  /** Supermarket shopping checklist (populated for supermarket/grocery orders). */
  shoppingList: ShoppingItem[]
  distanceM: number
  basePay: number
  upfrontTip: number
  tipMode: 'upfront' | 'after' | 'both'
  etaSeconds: number
  acceptedAt: number
  pickedUpAt: number
  deadlineAt: number
  offerExpiresAt: number
  /** Customer chat log. */
  chat: ChatMessage[]
  unreadChat: number
  followUpSent: boolean
  followUpText: string
  followUpAskedAt: number
  repliedCount: number
  ignoredFollowUp: boolean
  middleFingerSent: boolean
  ateCustomerFood: boolean
  doubleParkedPickup: boolean
  doubleParkedDropoff: boolean
  stylePoints: number
  styleNotes: string[]
}

export interface DeliveryReceipt {
  orderId: string
  storeName: string
  customerName: string
  basePay: number
  timeBonus: number
  conditionBonus: number
  responsivenessBonus: number
  styleBonus: number
  tip: number
  totalPay: number
  starsEarned: number
  likesEarned: number
  score: number // 0..100
  review: string
  flags: string[]
  atMs: number
}

export interface HangoutSpot {
  id: string
  name: string
  neighborhood: string
  x: number
  z: number
  hotTip: string
  surgeCategory: string
  driverCount: number
  seed: number
}

export interface DriverProfile {
  /** Live mirror of the player's unified in-game money balance (`save.ts` `money` record via `money.ts`). */
  cash: number
  stars: number
  ratingCount: number
  likes: number
  completed: number
  /** Has started a shift at least once. Without it the game offers no DoorSmash job (#2504). */
  signedUp: boolean
  doubleParks: number
  eatenCount: number
  middleFingersSent: number
  /** Active vehicle ID for deliveries (`'scooter'` or any core-fleet/Valet vehicle ID). */
  activeVehicle: string
  /** Delivery-specific upgrades purchased per vehicle ID. */
  upgrades: Record<string, VehicleUpgrades>
  recentReceipts: DeliveryReceipt[]
}

export interface DeliveryLand {
  ground_at(x: number, z: number): number
  feet_at(x: number, z: number): number
  top_at(x: number, z: number): number
  world_kind(x: number, y: number, z: number): number
}

export interface DeliveryEngineOptions {
  land: DeliveryLand
  northBeach?: NorthBeachWorld
  townFront?: (x: number, z: number, shop: number) => Pick<StorePlaceMeta, 'x' | 'z' | 'nx' | 'nz' | 'widthM' | 'lot'> | null
  alive: Living
  hud: Hud
  pieces: Pieces
  phone: PhoneOS
  walkIn?: WalkInManager
  map: () => MapSystem | null
  street: () => Street | null
  places: () => PlacesPayload | null
  /** The keys: while a cue outside is up, E is a mode over the tools', so pressing it never also opens the wheel. */
  input?: Input
  player: () => { x: number; y: number; z: number; yaw: number; driving: boolean; onFoot: boolean }
  engaged: () => boolean
  /** Why no courier shift can start now, in words, or '' (another job has the player). */
  closedBecause?: () => string
  sound: () => Sound | null
  hour: () => number
  /** Optional hook to bake vehicle smooth faces off-thread. */
  onVehiclePrebake?: (kinds: Uint16Array, size: [number, number, number]) => void
  /** Resolves a mounted `Thing` to its canonical fleet/Valet vehicle ID (e.g. `'scooter'`, `'pious'`, `'suv'`). */
  vehicleModelOf?: (thing: Thing) => string | null
  /** Summons the free Delivery Scooter through Valet (`carSummon`) when integrated into the main game. */
  summonScooter?: () => Promise<Thing | null>
  /** Injectable money wallet for tests (defaults to the page's shared `wallet` over `save.ts`). */
  wallet?: Wallet
  /** Injectable simulation clock (defaults to the page's active `SimClock`, #1493). */
  clock?: Pick<SimClock, 'nowMs'>
}

export interface DeliveryController {
  readonly northBeach?: NorthBeach | null
  readonly profile: DriverProfile
  readonly rank: string
  readonly onShift: boolean
  readonly shift: Readonly<ShiftState>
  readonly lastShiftSummary: ShiftSummary | null
  readonly offers: readonly DeliveryOrder[]
  readonly activeOrders: readonly DeliveryOrder[]
  readonly routeStops: readonly GpsStop[]
  readonly cargo: CargoBay
  readonly hangouts: readonly HangoutSpot[]
  readonly phone: PhoneOS
  readonly activeVehicleThing: Thing | null
  readonly doubleParked: boolean
  readonly lastReceipt: DeliveryReceipt | null
  /** Monotonic play-time clock (ms) accumulated from `frame(dt)`; pauses when the game is paused, in the map, or hidden. */
  readonly playNowMs: number
  /** Remaining play-time seconds before an active order's deadline (0 if unknown or expired). */
  orderRemainingSeconds(orderId: string): number
  subscribe(listener: () => void): () => void
  /** Signs up / clocks into a DoorSmash delivery shift so incoming offers & phone notifications turn on. */
  startShift(opts?: { focus?: ShiftFocus }): boolean
  /** Signs off the active shift, clearing pending offers and silencing DoorSmash notifications. */
  endShift(): ShiftSummary | null
  /** Generates a fresh offer near the player (useful for surge boost & tests). */
  generateOffer(opts?: { supermarket?: boolean; obnoxious?: boolean; pizza?: boolean; soup?: boolean }): DeliveryOrder
  acceptOffer(orderId: string): boolean
  declineOffer(orderId: string): void
  cancelOrder(orderId: string): void
  reorderStop(fromIndex: number, toIndex: number): boolean
  /** Picks up a ready restaurant order (or finishes supermarket checkout) and loads items into CargoBay. */
  collectOrder(orderId: string): boolean
  /** Auto-buys a supermarket checklist item (called when pressing E at the aisle shelf). */
  collectShoppingItem(orderId: string, itemId: string): boolean
  /** Completes delivery at the customer drop-off and computes full payout, tip, stars & Likes! */
  deliverOrder(orderId: string): DeliveryReceipt | null
  replyToOrder(orderId: string, text: string): boolean
  sendMiddleFinger(orderId: string): boolean
  eatCargoItem(itemId: string): boolean
  sealCargoItem(itemId: string): boolean
  rotateCargoItem(itemId: string): boolean
  moveCargoItem(itemId: string, x: number, y: number): boolean
  /** Active vehicle ID being used for deliveries (tracks the mounted vehicle automatically, defaulting to `'scooter'`). */
  readonly activeVehicleId: string
  /** Mounted vehicle ID if currently driving a vehicle, else null. */
  readonly mountedVehicleId: string | null
  /** Delivery-specific upgrades currently installed on `vehicleId`. */
  upgradesFor(vehicleId: string): VehicleUpgrades
  /** Selects a vehicle in the DoorSmash Upgrades tab (and updates cargo bay when on foot). */
  selectVehicle(id: string): { ok: boolean; message: string }
  buyLighting(lighting: LightingId, vehicleId?: string): { ok: boolean; message: string }
  buyUpgrade(kind: keyof typeof PRACTICAL_UPGRADES, vehicleId?: string): { ok: boolean; message: string }
  /** Summons the free Delivery Scooter cleanly to the nearest street curb (delegating to Valet when wired). */
  spawnActiveVehicle(): Promise<Thing | null>
  /** Evaluates parking style near a stop (awards double-park bonus + activates hazard lights!). */
  checkParkingStyle(forceDoublePark?: boolean): { doubleParked: boolean; bonus: number }
  /** Interacts with a nearby delivery driver hangout spot (Likes + surge tip). */
  interactHangout(spotId?: string): { likes: number; tip: string } | null
  frame(dt: number, seconds: number): void
  lights(sink: LocalLightSink, seconds: number): void
  folk(view: View, seconds: number): readonly Person[]
  resetProgress(): void
  destroy(): void
}
