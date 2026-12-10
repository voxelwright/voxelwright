// Delivery scooter builder, fleet-wide delivery vehicle profiles, and delivery-specific upgrades (#1087).
// Other bespoke delivery-only vehicles (moped, bespoke voxel hatchbacks) are retired: players deliver on
// the free Valet Delivery Scooter or in any car from the core fleet, and can purchase delivery-specific
// cargo/mount and lighting upgrades for any of their vehicles in the DoorSmash app.
import { coarser } from './car-sculpt.ts'
import type { Foot, Making, Motor, Thing } from './living.ts'
import { LIGHT_CAR, type LocalLightSink } from './lights.ts'
import { POLISHED } from './spells.ts'
import { fleetModels } from './valet-models.ts'

const STEEL = 12, ROOFING = 14, LAMP = 15, PLASTER = 9
const k = (material: number, colour = 0) => material | (colour << 8)
const hue = (h: number, tone: number) => 16 + (h % 24) * 10 + (tone % 10)
const grey = (step: number) => 1 + Math.max(0, Math.min(14, step))

const K = {
  dark: k(STEEL, grey(13)),
  rubber: k(ROOFING, grey(14)),
  chrome: k(STEEL, grey(3)),
  alloy: k(STEEL, grey(6)),
  head: k(LAMP, grey(0)),
  amber: k(LAMP, hue(3, 4)),
  tail: k(LAMP, hue(0, 4)),
  boxRed: k(PLASTER, hue(0, 4)) | POLISHED,
  boxWhite: k(PLASTER, grey(1)),
  cyanLed: k(LAMP, hue(13, 3)),
  pinkLed: k(LAMP, hue(22, 3)),
} as const

/** Default clearcoat paint kind for the Delivery Scooter (tagged `'paint'` in Valet so finishes recolor it). */
export const DELIVERY_SCOOTER_PAINT = k(STEEL, hue(0, 4)) | POLISHED
export const DELIVERY_SCOOTER_ID = 'scooter' as const

export type DeliveryVehicleId = typeof DELIVERY_SCOOTER_ID
export type LightingId = 'stock' | 'topper' | 'underglow' | 'cyber'

export interface LightingDef {
  id: LightingId
  name: string
  desc: string
  cost: number
  underglowRgb?: [number, number, number]
  topper?: boolean
  ledKind?: number
}

export interface VehicleUpgrades {
  lighting: LightingId
  /** 0..2: expands cargo grid slots and mounts larger racks/top boxes. */
  cargoRack: number
  /** 0..1: insulated flat pizza warmer deck (cuts cooling 65%, locks flat boxes). */
  pizzaWarmer: number
  /** 0..1: gimballed spill-proof soup/drink mount (cuts spill shock 75%). */
  liquidMount: number
  /** 0..2: shock-absorbing foam & dampers (cuts impact force 40% / 70%). */
  fragileShock: number
}

export interface DeliveryVehicleDef {
  id: string
  name: string
  tagline: string
  category: 'e-scooter' | 'car'
  baseGrid: readonly [number, number] // [cols, rows]
  /** Cargo zone position on vehicle for impact localization: 'front' | 'rear' | 'trunk'. */
  cargoZone: 'front' | 'rear' | 'trunk'
  /** Natural crash damping before shock upgrades. */
  chassisProtection: number
  /** True when the vehicle is always free in the player's Valet. */
  freeInValet?: boolean
}

export const DELIVERY_LIGHTING: readonly LightingDef[] = [
  { id: 'stock', name: 'Factory Lamps', desc: 'Standard DOT headlights & tail lamps', cost: 0 },
  { id: 'topper', name: 'Roof Beacon Sign', desc: 'Illuminated DoorSmash courier beacon', cost: 90, topper: true, ledKind: K.amber },
  { id: 'underglow', name: 'Neon Underglow', desc: 'Cyan street-glow light bars underneath', cost: 140, underglowRgb: [0.15, 0.95, 1.0], ledKind: K.cyanLed },
  { id: 'cyber', name: 'Cyber Courier LED', desc: 'Hot-pink underglow + lit roof beacon', cost: 240, underglowRgb: [1.0, 0.22, 0.68], topper: true, ledKind: K.pinkLed },
]

export const DELIVERY_SCOOTER: DeliveryVehicleDef = {
  id: DELIVERY_SCOOTER_ID,
  name: 'Delivery Scooter',
  tagline: 'Free Valet e-scooter · nimble sidewalk & alley courier',
  category: 'e-scooter',
  baseGrid: [2, 2],
  cargoZone: 'front',
  chassisProtection: 0.75,
  freeInValet: true,
}

/** Delivery-only bespoke fleet: only the unified Delivery Scooter remains (#1087). */
export const DELIVERY_VEHICLES: readonly DeliveryVehicleDef[] = [DELIVERY_SCOOTER]

/** Cargo bay profile overrides for core fleet vehicles when used for deliveries. */
const FLEET_DELIVERY_PROFILES: Readonly<Record<string, Omit<DeliveryVehicleDef, 'id' | 'name'>>> = {
  scooter: { tagline: DELIVERY_SCOOTER.tagline, category: 'e-scooter', baseGrid: [2, 2], cargoZone: 'front', chassisProtection: 0.75, freeInValet: true },
  suv: { tagline: 'Full-size SUV · spacious cargo trunk & hill grip', category: 'car', baseGrid: [5, 3], cargoZone: 'trunk', chassisProtection: 1.45 },
  polygon: { tagline: 'Electric utility truck · huge flatbed cargo bay', category: 'car', baseGrid: [5, 3], cargoZone: 'trunk', chassisProtection: 1.50 },
  pious: { tagline: 'SF courier favorite · generous hatchback trunk', category: 'car', baseGrid: [4, 3], cargoZone: 'trunk', chassisProtection: 1.25 },
  saloon: { tagline: 'Electric commuter sedan · balanced trunk space', category: 'car', baseGrid: [4, 3], cargoZone: 'trunk', chassisProtection: 1.25 },
  paymo: { tagline: 'City cruiser · roomy rear hatch', category: 'car', baseGrid: [4, 3], cargoZone: 'trunk', chassisProtection: 1.25 },
  patrol: { tagline: 'Pursuit coupe · fast highway runs, compact trunk', category: 'car', baseGrid: [3, 3], cargoZone: 'trunk', chassisProtection: 1.30 },
  hoshi_wrt: { tagline: 'AWD rally sedan · steep SF hill climber', category: 'car', baseGrid: [4, 3], cargoZone: 'trunk', chassisProtection: 1.30 },
  marconi_3: { tagline: 'Sleek electric sedan · quiet city deliveries', category: 'car', baseGrid: [4, 3], cargoZone: 'trunk', chassisProtection: 1.25 },
  valor_duelist: { tagline: 'Muscle coupe · blistering straight-line pace', category: 'car', baseGrid: [3, 2], cargoZone: 'trunk', chassisProtection: 1.25 },
  steiner: { tagline: 'Turbo coupe · rapid express drops', category: 'car', baseGrid: [3, 2], cargoZone: 'trunk', chassisProtection: 1.18 },
  adler: { tagline: 'V8 GT · rapid express drops', category: 'car', baseGrid: [3, 2], cargoZone: 'trunk', chassisProtection: 1.18 },
  furia: { tagline: 'Mid-engine supercar · ultra-fast, tiny frunk', category: 'car', baseGrid: [3, 2], cargoZone: 'front', chassisProtection: 1.12 },
  toro_furia_60: { tagline: 'Mid-engine supercar · ultra-fast, tiny frunk', category: 'car', baseGrid: [3, 2], cargoZone: 'front', chassisProtection: 1.12 },
  coupe: { tagline: 'Sports coupe · nimble express runs', category: 'car', baseGrid: [3, 2], cargoZone: 'trunk', chassisProtection: 1.15 },
  kart: { tagline: 'Open racing kart · tiny rear rack', category: 'car', baseGrid: [2, 2], cargoZone: 'rear', chassisProtection: 0.85 },
  van: { tagline: 'Commercial delivery van · maximum bay capacity', category: 'car', baseGrid: [5, 3], cargoZone: 'trunk', chassisProtection: 1.50 },
  truck: { tagline: 'Freight box truck · heavy cargo capacity', category: 'car', baseGrid: [5, 3], cargoZone: 'trunk', chassisProtection: 1.55 },
}

const DEFAULT_CAR_PROFILE: Omit<DeliveryVehicleDef, 'id' | 'name'> = {
  tagline: 'Player vehicle · standard trunk cargo bay',
  category: 'car',
  baseGrid: [4, 3],
  cargoZone: 'trunk',
  chassisProtection: 1.20,
}

export const PRACTICAL_UPGRADES = {
  cargoRack: {
    name: 'Cargo Rack Expansion',
    desc: '+1 cargo grid column per tier for stacking more orders',
    max: 2,
    costs: [110, 260] as const,
  },
  pizzaWarmer: {
    name: 'Thermal Pizza Deck',
    desc: 'Heated flat rack — cuts heat loss 65% & stabilizes flat boxes',
    max: 1,
    costs: [150] as const,
  },
  liquidMount: {
    name: 'Gimbal Liquid Mount',
    desc: 'Spill-proof soup & drink caddy — cuts slosh shock 75%',
    max: 1,
    costs: [175] as const,
  },
  fragileShock: {
    name: 'Fragile Shock Mounts',
    desc: 'Foam cradle & tuned dampers — cuts crash food damage 40% / 70%',
    max: 2,
    costs: [140, 320] as const,
  },
} as const

export function defaultUpgrades(): VehicleUpgrades {
  return { lighting: 'stock', cargoRack: 0, pizzaWarmer: 0, liquidMount: 0, fragileShock: 0 }
}

export function sanitizeUpgrades(raw?: Partial<VehicleUpgrades> | null): VehicleUpgrades {
  const base = defaultUpgrades()
  if (!raw || typeof raw !== 'object') return base
  const clampInt = (v: unknown, max: number) => (typeof v === 'number' && Number.isFinite(v) ? Math.max(0, Math.min(max, Math.floor(v))) : 0)
  const lighting = DELIVERY_LIGHTING.some((l) => l.id === raw.lighting) ? (raw.lighting as LightingId) : base.lighting
  return {
    lighting,
    cargoRack: clampInt(raw.cargoRack, PRACTICAL_UPGRADES.cargoRack.max),
    pizzaWarmer: clampInt(raw.pizzaWarmer, PRACTICAL_UPGRADES.pizzaWarmer.max),
    liquidMount: clampInt(raw.liquidMount, PRACTICAL_UPGRADES.liquidMount.max),
    fragileShock: clampInt(raw.fragileShock, PRACTICAL_UPGRADES.fragileShock.max),
  }
}

/** Resolves the delivery cargo & crash-damping profile for the Delivery Scooter or any core-fleet/street vehicle. */
export function getVehicleDef(id: string, displayName?: string): DeliveryVehicleDef {
  if (id === DELIVERY_SCOOTER_ID) return DELIVERY_SCOOTER
  const spec = Object.hasOwn(FLEET_DELIVERY_PROFILES, id) ? FLEET_DELIVERY_PROFILES[id] : undefined
  const fleetName = Object.hasOwn(fleetModels, id)
    ? fleetModels[id as keyof typeof fleetModels]
    : id === 'coupe' ? 'Sports coupe'
    : id === 'kart' ? 'Racing kart'
    : displayName || id
  if (spec) return { id, name: displayName || fleetName, ...spec }
  return { id, name: displayName || fleetName, ...DEFAULT_CAR_PROFILE }
}

/** Lists the player-upgradable vehicles shown in the DoorSmash Upgrades tab (Delivery Scooter first, then core fleet). */
export function listUpgradableVehicles(extraIds?: readonly (string | null | undefined)[] | string | null, extraName?: string): DeliveryVehicleDef[] {
  const seen = new Set<string>()
  const list: DeliveryVehicleDef[] = []
  const add = (id: string, name?: string) => {
    if (!id || seen.has(id)) return
    seen.add(id)
    list.push(getVehicleDef(id, name))
  }
  add(DELIVERY_SCOOTER_ID)
  for (const id of Object.keys(fleetModels)) add(id)
  add('coupe', 'Sports coupe')
  add('kart', 'Racing kart')
  if (typeof extraIds === 'string') add(extraIds, extraName)
  else if (Array.isArray(extraIds)) for (const id of extraIds) if (id) add(id)
  return list
}

export function getLightingDef(id: LightingId): LightingDef {
  return DELIVERY_LIGHTING.find((l) => l.id === id) ?? DELIVERY_LIGHTING[0]
}

export function cargoGridSizeFor(vehicleId: string, up: VehicleUpgrades): [number, number] {
  const def = getVehicleDef(vehicleId)
  return [def.baseGrid[0] + Math.max(0, Math.min(2, up.cargoRack)), def.baseGrid[1]]
}

/** Maps a mounted Thing's name back to its canonical fleet/Valet vehicle ID when no CarKind map entry exists. */
export function inferVehicleIdFromName(name?: string | null): string {
  const n = (name ?? '').trim().toLowerCase()
  if (!n) return DELIVERY_SCOOTER_ID
  if (/\b(scooter|e-?scooter|voltzip)\b/.test(n)) return DELIVERY_SCOOTER_ID
  for (const [id, label] of Object.entries(fleetModels)) {
    if (n === id.toLowerCase() || n === label.toLowerCase()) return id
  }
  if (n.includes('sports coupe') || n === 'coupe') return 'coupe'
  if (n.includes('kart')) return 'kart'
  if (n.includes('pious')) return 'pious'
  if (n.includes('richter') || n.includes('suv')) return 'suv'
  if (n.includes('furia')) return 'furia'
  if (n.includes('polygon')) return 'polygon'
  if (n.includes('steiner')) return 'steiner'
  if (n.includes('adler')) return 'adler'
  if (n.includes('caliber') || n.includes('patrol') || n.includes('interceptor')) return 'patrol'
  if (n.includes('marconi') || n.includes('saloon')) return 'saloon'
  if (n.includes('paymo')) return 'paymo'
  if (n.includes('van')) return 'van'
  if (n.includes('truck')) return 'truck'
  // Preserve distinct custom/street vehicles under a stable slug so their upgrades persist cleanly.
  const slug = n.replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 40)
  return slug || 'street_car'
}

interface VoxelGrid {
  W: number
  H: number
  D: number
  s: number
  cells: Uint16Array
  c(m: number): number
  set(x: number, y: number, z: number, v: number): void
  box(x0: number, x1: number, y0: number, y1: number, z0: number, z1: number, v: number): void
  wheel(xm: number, ym: number, z0: number, z1: number, r: number, tyre: number, hub: number): void
}

function makeGrid(L: number, H: number, W: number, per: number): VoxelGrid {
  const s = per * 10
  const gx = Math.ceil(L * s), gy = Math.ceil(H * s), gz = Math.ceil(W * s)
  const cells = new Uint16Array(gx * gy * gz)
  const c = (m: number) => Math.round(m * s)
  const set = (x: number, y: number, z: number, v: number) => {
    if (x >= 0 && x < gx && y >= 0 && y < gy && z >= 0 && z < gz) cells[x + gx * (z + gz * y)] = v
  }
  const box = (x0: number, x1: number, y0: number, y1: number, z0: number, z1: number, v: number) => {
    const X0 = Math.max(0, c(x0)), X1 = Math.min(gx, c(x1))
    const Y0 = Math.max(0, c(y0)), Y1 = Math.min(gy, c(y1))
    const Z0 = Math.max(0, c(z0)), Z1 = Math.min(gz, c(z1))
    for (let y = Y0; y < Y1; y++)
      for (let z = Z0; z < Z1; z++)
        for (let x = X0; x < X1; x++) cells[x + gx * (z + gz * y)] = v
  }
  const wheel = (xm: number, ym: number, z0: number, z1: number, r: number, tyre: number, hub: number) => {
    const cx = xm * s, cy = ym * s, R = r * s, rHub = R * 0.56
    const Z0 = Math.max(0, c(z0)), Z1 = Math.min(gz, c(z1))
    for (let y = Math.floor(cy - R); y <= Math.ceil(cy + R); y++)
      for (let x = Math.floor(cx - R); x <= Math.ceil(cx + R); x++) {
        const d2 = (x + 0.5 - cx) ** 2 + (y + 0.5 - cy) ** 2
        if (d2 <= R * R) {
          const v = d2 <= rHub * rHub ? hub : tyre
          for (let z = Z0; z < Z1; z++) set(x, y, z, v)
        }
      }
  }
  return { W: gx, H: gy, D: gz, s, cells, c, set, box, wheel }
}

function sculptScooter(paint: number, up: VehicleUpgrades): { cells: Uint16Array; size: [number, number, number]; wheels: [number, number]; eye: [number, number, number]; seat: [number, number, number] } {
  const per = 4, L = 1.4, H = 1.24, W = 0.70
  const g = makeGrid(L, H, W, per)
  const cz = W / 2
  const lit = getLightingDef(up.lighting)

  // Front & rear scooter wheels (solid central track, slightly recessed mudguards)
  g.wheel(0.28, 0.14, cz - 0.06, cz + 0.06, 0.14, K.rubber, K.alloy)
  g.wheel(1.12, 0.14, cz - 0.06, cz + 0.06, 0.14, K.rubber, K.alloy)
  // Standing deck + battery housing
  g.box(0.26, 1.04, 0.12, 0.22, cz - 0.14, cz + 0.14, K.dark)
  g.box(0.28, 1.02, 0.20, 0.23, cz - 0.13, cz + 0.13, paint)
  // Rear fender + taillight
  g.box(0.14, 0.36, 0.25, 0.31, cz - 0.07, cz + 0.07, paint)
  g.box(0.12, 0.17, 0.25, 0.31, cz - 0.04, cz + 0.04, K.tail)
  // Slanted steering stem rising from front fork up to handlebars
  for (let i = 0; i <= 26; i++) {
    const t = i / 26
    const xm = 1.12 - t * 0.18
    const ym = 0.20 + t * 0.88
    g.box(xm - 0.035, xm + 0.035, ym - 0.025, ym + 0.035, cz - 0.035, cz + 0.035, t > 0.3 ? paint : K.dark)
  }
  // Wide handlebars, rubber grips, display & front LED headlight
  g.box(0.90, 0.97, 1.06, 1.12, cz - 0.28, cz + 0.28, K.dark)
  g.box(0.90, 0.97, 1.05, 1.13, cz - 0.29, cz - 0.18, K.rubber)
  g.box(0.90, 0.97, 1.05, 1.13, cz + 0.18, cz + 0.29, K.rubber)
  g.box(0.96, 1.03, 0.96, 1.05, cz - 0.06, cz + 0.06, K.head)
  // Handlebar cargo basket / front thermal bag
  g.box(1.00, 1.28, 0.68, 0.96, cz - 0.18, cz + 0.18, K.boxRed)
  g.box(1.03, 1.25, 0.74, 0.97, cz - 0.15, cz + 0.15, 0)
  // Rear cargo rack upgrade adds insulated thermal pack behind the deck!
  if (up.cargoRack > 0) {
    const hBox = up.cargoRack >= 2 ? 0.68 : 0.54
    g.box(0.06, 0.42, 0.28, hBox, cz - 0.20, cz + 0.20, K.boxRed)
    // Hollow thermal box interior so cargo racks behave like insulated bags rather than solid dead-weight behind the rear axle.
    g.box(0.10, 0.38, 0.32, hBox - 0.06, cz - 0.16, cz + 0.16, 0)
    g.box(0.05, 0.43, hBox - 0.06, hBox + 0.02, cz - 0.21, cz + 0.21, K.boxWhite)
  }
  if (up.liquidMount > 0) {
    // Centered gimbal cupholder on the steering stem so lateral COM stays on `z = bd * 0.5`.
    g.box(0.84, 0.96, 0.82, 0.96, cz - 0.06, cz + 0.06, K.chrome)
    g.box(0.86, 0.94, 0.86, 0.97, cz - 0.04, cz + 0.04, 0)
  }
  if (lit.underglowRgb && lit.ledKind) {
    g.box(0.32, 0.98, 0.10, 0.13, cz - 0.14, cz - 0.11, lit.ledKind)
    g.box(0.32, 0.98, 0.10, 0.13, cz + 0.11, cz + 0.14, lit.ledKind)
  }
  if (lit.topper) {
    g.box(0.91, 0.97, 1.12, 1.22, cz - 0.10, cz + 0.10, lit.ledKind ?? K.amber)
  }
  return {
    cells: g.cells,
    size: [g.W, g.H, g.D],
    wheels: [0.28, 1.12],
    eye: [0.68, 1.56, cz],
    seat: [0.62, 0.24, cz],
  }
}

/** Builds a ready-to-spawn `Making` (minus world `low`) for the Delivery Scooter (fallback until unified-pipeline mesh lands). */
export function buildDeliveryScooter(up: VehicleUpgrades = defaultUpgrades(), paintKind = DELIVERY_SCOOTER_PAINT): Omit<Making, 'low'> {
  const cleanUp = sanitizeUpgrades(up)
  const shockBoost = cleanUp.fragileShock * 45
  const sculpted = sculptScooter(paintKind, cleanUp)
  const per = 4
  const body = coarser(sculpted.cells, sculpted.size, per)
  const [, , bd] = body.size
  const [xr, xf] = sculpted.wheels.map((x) => x * 10)
  const foot = (x: number, z: number, front: boolean): Foot => ({
    at: [x, 2.2, z],
    reach: 4.5,
    steers: front,
    drives: !front,
  })
  const motor: Motor = {
    front: 0,
    grip: 0.88,
    power: 72,
    top: 165,
    steer: 0.68,
    hover: 0,
    lift: 0,
    upright: 16,
    turns: 0,
    jump: 0,
    tough: 320 + shockBoost,
    sport: 0,
    heavy: 0,
    feet: [foot(xr, bd * 0.5, false), foot(xf, bd * 0.5, true)],
  }
  const [ex, ey, ez] = sculpted.eye
  const [sx, sy, sz] = sculpted.seat
  return {
    name: DELIVERY_SCOOTER.name,
    powertrain: 'scooter',
    cells: Int32Array.from(body.kinds),
    size: body.size,
    controls: 'drive',
    motor,
    seats: [[sx * 10, sy * 10, sz * 10]],
    eye: [ex * 10, ey * 10, ez * 10],
    fine: [{ size: sculpted.size, per, low: [0, 0, 0], cells: sculpted.cells }],
  }
}

/** Builds the Delivery Scooter (only remaining delivery-specific vehicle). */
export function buildDeliveryVehicle(_vehicleId: DeliveryVehicleId, up: VehicleUpgrades = defaultUpgrades()): Omit<Making, 'low'> {
  return buildDeliveryScooter(up)
}

/** Emits dynamic underglow neon pools, roof beacon glow, and double-park hazard flashers into the shared WebGPU local light sink. */
export function emitDeliveryVehicleLights(
  sink: LocalLightSink,
  thing: Thing | null,
  where: { at: [number, number, number]; rot: [number, number, number, number]; front: [number, number, number] } | null,
  up: VehicleUpgrades,
  doubleParked: boolean,
  seconds: number,
): void {
  if (!thing || !thing.alive || !where) return
  const lit = getLightingDef(up.lighting)
  const [ax, ay, az] = where.at
  if (lit.underglowRgb) {
    const [r, g, b] = lit.underglowRgb
    const boost = 0.75 + sink.dark * 0.95
    sink.addPoint(ax, ay - thing.size[1] * 0.32, az, r * 2.4 * boost, g * 2.4 * boost, b * 2.4 * boost, 58, 22, 1.35, 94, LIGHT_CAR)
  }
  if (lit.topper) {
    const boost = 0.55 + sink.dark * 1.0
    const col: [number, number, number] = lit.id === 'cyber' ? [1.0, 0.25, 0.72] : [1.0, 0.62, 0.18]
    sink.addPoint(ax, ay + thing.size[1] * 0.62, az, col[0] * 1.9 * boost, col[1] * 1.9 * boost, col[2] * 1.9 * boost, 42, 16, 0.85, 88, LIGHT_CAR)
  }
  if (doubleParked) {
    // Classic SF double-park 4-way amber hazard blinkers!
    const blink = Math.sin(seconds * 7.8) > 0 ? 1 : 0
    if (blink > 0) {
      const fx = where.front[0], fz = where.front[2]
      const hl = thing.size[0] * 0.52
      sink.addPoint(ax + fx * hl, ay, az + fz * hl, 2.2, 0.92, 0.08, 44, 18, 0.7, 92, LIGHT_CAR)
      sink.addPoint(ax - fx * hl, ay, az - fz * hl, 2.2, 0.92, 0.08, 44, 18, 0.7, 92, LIGHT_CAR)
    }
  }
}
