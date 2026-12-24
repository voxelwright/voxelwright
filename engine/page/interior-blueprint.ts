// Deterministic shop layouts shared by the building baker and street-level walk-ins.
import type { StreetFront } from './storefront-layout.ts'
import { isCoffeeVenueCategory, isRetailVenueCategory } from './sf-resident-roster.ts'
import { hash01, hashStr } from './sign-slots.ts'
import type { SignStyle } from './storefront-signs.ts'
import {
  getInteriorModuleKit,
  grey,
  hue,
  k,
  type FloorStyle,
  type InteriorBlueprint,
  type InteriorModulePlacement,
  type InteriorNpcPlacement,
  type InteriorSignPlacement,
  type ModuleKind,
  type ShoppingAisleZone,
} from './interior-modules.ts'

const CONCRETE = 7, BRICK = 8, PLASTER = 9, WOOD = 10, STEEL = 12

export interface StorePlaceMeta {
  id: string
  name: string
  category: string
  brandId?: string | null
  x: number
  z: number
  /** Outward facade normal pointing onto the front sidewalk/street (world XZ unit vector). */
  nx?: number
  nz?: number
  widthM?: number
  heightM?: number
  /** Survey from the generated house rule, in cells vertically and metres horizontally. */
  lot?: { floorYCells: number; depthM: number }
  address?: string
  style?: SignStyle
  /** A shop with no name in the directory: only its front is made (shop-front.ts), and nobody goes in, delivers or calls there. */
  front?: StreetFront
}

export interface InteriorLand {
  ground_at(x: number, z: number): number
  top_at?(x: number, z: number): number
  world_kind?(x: number, y: number, z: number): number
}

export interface ActiveShoppingTask {
  orderId: string
  items: {
    id: string
    name: string
    price?: number
    aisleNumber: number
    aisleName: string
    category: ShoppingAisleZone['category']
    collected: boolean
  }[]
  onCollect: (itemId: string) => void
}

export interface IndoorMapState {
  widthM: number
  depthM: number
  playerX: number
  playerZ: number
  playerYaw: number
  storeName: string
  fixtures: { x: number; z: number; hw: number; hd: number; kind: 'aisle' | 'cooler' | 'checkout' | 'produce' | 'counter' }[]
  targets: { id: string; x: number; z: number; label: string; color: string; isCheckout?: boolean }[]
  exitX: number
  exitZ: number
}

export interface PickupOrder {
  orderId: string
  label: string
  ready: boolean
  delayReason?: string
  delayRemainingS?: number
  onPickup: () => void
  onNudge?: () => void
}

const DEFAULT_STYLE: SignStyle = {
  bg: '#1c2432', ink: '#f8f5ec', accent: '#f59e0b', trim: '#0f141d', font: 'bold', glow: true,
}

const SUPERMARKET_AISLES: readonly {
  num: number
  name: string
  category: ShoppingAisleZone['category']
  module: ModuleKind
  items: string[]
  signStyle: SignStyle
}[] = [
  {
    num: 1,
    name: 'PRODUCE',
    category: 'produce',
    module: 'aisle_produce',
    items: ['Organic Avocados', 'Honeycrisp Apples', 'Baby Spinach Box', 'Heirloom Tomatoes'],
    signStyle: { bg: '#14452f', ink: '#f2fff5', accent: '#6ee7b7', trim: '#0b2b1d', font: 'bold', glow: true },
  },
  {
    num: 2,
    name: 'BAKERY',
    category: 'bakery',
    module: 'aisle_bakery',
    items: ['SF Sourdough Loaf', 'Almond Croissants', 'Everything Bagels', 'Blueberry Muffins'],
    signStyle: { bg: '#5a3114', ink: '#fff7e8', accent: '#fbbf24', trim: '#381c09', font: 'serif', glow: true },
  },
  {
    num: 3,
    name: 'CEREAL & PANTRY',
    category: 'pantry',
    module: 'aisle_pantry',
    items: ['Colonel Crunch Cereal', 'Spicy Ramen 4-Pack', 'Olive Oil Bottle', 'Espresso Roast Beans'],
    signStyle: { bg: '#7f1d1d', ink: '#fff5f5', accent: '#fde047', trim: '#450a0a', font: 'bold', glow: true },
  },
  {
    num: 4,
    name: 'SNACKS & DRINKS',
    category: 'snacks',
    module: 'aisle_snacks',
    items: ['Kettle Chips Bag', 'Sparkling Water 12-Pack', 'Dark Chocolate Bar', 'Crispy Tortilla Chips'],
    signStyle: { bg: '#3b1c6e', ink: '#f8f5ff', accent: '#f472b6', trim: '#220f42', font: 'bold', glow: true },
  },
  {
    num: 5,
    name: 'DAIRY & COLD',
    category: 'dairy',
    module: 'aisle_dairy',
    items: ['Pasture Eggs (Fragile)', 'Oat Milk Half-Gal', 'Greek Yogurt Cup', 'Aged Cheddar Block'],
    signStyle: { bg: '#0c3b5e', ink: '#e8f9ff', accent: '#38bdf8', trim: '#07243b', font: 'bold', glow: true },
  },
]

export function isSupermarketCategory(cat: string): boolean {
  const c = (cat || '').trim().toLowerCase()
  return c === 'supermarket' || c === 'grocery' || c === 'corner_store' || c === 'market'
    || c === 'bodega' || c === 'convenience' || c === 'convenience_store' || c === 'mini_mart'
}

export function interiorSeed(place: StorePlaceMeta): number {
  return hashStr(`${place.id}|${place.name}|${place.x.toFixed(1)},${place.z.toFixed(1)}`)
}

/** A distant frontage needs materials, never a furniture, sign or staff layout. */
export function interiorPlan(place: StorePlaceMeta) {
  const seed = interiorSeed(place)
  const cat = (place.category || 'restaurant').trim().toLowerCase()
  const isCoffee = isCoffeeVenueCategory(cat)
  const isRetail = isRetailVenueCategory(cat)
  const style = place.style ?? DEFAULT_STYLE
  const mirror = hash01(seed, 1) > 0.5
  const variant = Math.floor(hash01(seed, 2) * 3)
  const rawW = place.widthM && place.widthM > 4 ? place.widthM : (isSupermarketCategory(cat) ? 13.5 : 8.5)
  const isMarket = isSupermarketCategory(cat)

  // Determine unique architectural archetype, room size, and material palette
  let archetype = 'sf_bistro'
  let widthM = Math.max(7.2, Math.min(12.2, rawW * 0.9 + (hash01(seed, 3) - 0.5) * 1.4))
  let depthM = Math.max(8.5, Math.min(13.5, 9.5 + hash01(seed, 4) * 3.2))
  let heightM = Math.max(3.5, Math.min(4.6, (place.heightM ? Math.min(4.5, place.heightM * 0.42) : 3.8)))

  let floor: FloorStyle = 'wood'
  let wallKind = k(PLASTER, hue(3, 1))
  let wainscotKind = k(WOOD, hue(2, 6))
  let floorKindA = k(WOOD, hue(3, 5))
  let floorKindB = k(WOOD, hue(2, 7))
  let ceilingKind = k(PLASTER, grey(2))
  let accentKind = k(BRICK, hue(1, 5))
  let trimKind = k(STEEL, grey(12))
  let lightColor: [number, number, number] = [1.0, 0.86, 0.66]
  let lightIntensity = 1.4

  const brand = (place.brandId ?? '').toLowerCase()
  if (cat === 'supermarket' || brand === 'whole-foods' || brand === 'target' || brand === 'safeway' || brand === 'trader-joes' || brand === 'costco') {
    archetype = brand === 'whole-foods' ? 'organic_market' : brand === 'trader-joes' ? 'neighborhood_grocer' : brand === 'target' ? 'bright_megamart' : 'city_supermarket'
    widthM = Math.max(12.5, Math.min(16.0, rawW + 2.5))
    depthM = Math.max(13.5, Math.min(16.5, 14.5 + hash01(seed, 5) * 1.8))
    heightM = 4.4
    floor = brand === 'whole-foods' ? 'concrete' : brand === 'trader-joes' ? 'wood' : 'tile'
    wallKind = brand === 'whole-foods' ? k(PLASTER, hue(10, 0)) : brand === 'target' ? k(PLASTER, grey(0)) : k(PLASTER, hue(3, 0))
    wainscotKind = brand === 'whole-foods' ? k(WOOD, hue(2, 5)) : brand === 'target' ? k(PLASTER, hue(0, 5)) : brand === 'trader-joes' ? k(WOOD, hue(1, 6)) : k(CONCRETE, grey(5))
    floorKindA = floor === 'concrete' ? k(CONCRETE, grey(4)) : floor === 'wood' ? k(WOOD, hue(3, 4)) : k(PLASTER, grey(1))
    floorKindB = floor === 'concrete' ? k(CONCRETE, grey(5)) : floor === 'wood' ? k(WOOD, hue(2, 6)) : k(CONCRETE, grey(3))
    accentKind = brand === 'target' || brand === 'safeway' ? k(PLASTER, hue(0, 5)) : k(WOOD, hue(9, 6))
    lightColor = brand === 'whole-foods' || brand === 'trader-joes' ? [1.0, 0.93, 0.80] : [0.94, 0.97, 1.0]
    lightIntensity = 1.75
  } else if (cat === 'grocery' || cat === 'corner_store' || cat === 'market' || cat === 'bodega' || cat === 'convenience' || cat === 'convenience_store' || cat === 'mini_mart') {
    archetype = 'sf_corner_bodega'
    widthM = Math.max(9.2, Math.min(12.0, rawW))
    depthM = Math.max(10.5, Math.min(13.0, 11.2 + hash01(seed, 5) * 1.5))
    heightM = 3.6
    floor = 'checker'
    wallKind = k(PLASTER, hue(4, 0))
    wainscotKind = k(BRICK, hue(14, 5))
    floorKindA = k(PLASTER, grey(1))
    floorKindB = k(CONCRETE, grey(6))
    accentKind = k(PLASTER, hue(9, 5))
    lightColor = [0.96, 0.96, 0.92]
    lightIntensity = 1.55
  } else if (cat === 'pizza') {
    archetype = variant === 0 ? 'north_beach_pizzeria' : variant === 1 ? 'brick_oven_trattoria' : 'late_night_slice_shop'
    floor = variant === 2 ? 'checker' : 'terrazzo'
    wallKind = k(BRICK, hue(1, 5))
    wainscotKind = k(WOOD, hue(2, 7))
    floorKindA = floor === 'checker' ? k(PLASTER, grey(1)) : k(CONCRETE, hue(3, 2))
    floorKindB = floor === 'checker' ? k(CONCRETE, grey(12)) : k(BRICK, hue(1, 6))
    accentKind = k(PLASTER, hue(0, 5))
    lightColor = [1.0, 0.80, 0.56]
    lightIntensity = 1.55
  } else if (cat === 'burger') {
    archetype = variant === 0 ? 'retro_california_diner' : 'smashburger_counter'
    floor = 'checker'
    wallKind = k(PLASTER, hue(3, 0))
    wainscotKind = k(PLASTER, hue(0, 5))
    floorKindA = k(PLASTER, grey(0))
    floorKindB = k(STEEL, grey(13))
    accentKind = k(PLASTER, hue(4, 3))
    lightColor = [1.0, 0.92, 0.78]
    lightIntensity = 1.65
  } else if (isCoffee || cat === 'bakery') {
    archetype = cat === 'bakery' ? 'sf_sourdough_bakery' : (variant === 0 ? 'third_wave_roastery' : 'cozy_espresso_lounge')
    floor = variant === 1 ? 'terrazzo' : 'wood'
    wallKind = variant === 0 ? k(PLASTER, hue(3, 0)) : k(PLASTER, hue(10, 1))
    wainscotKind = k(WOOD, hue(2, 5))
    floorKindA = k(WOOD, hue(3, 4))
    floorKindB = k(WOOD, hue(2, 6))
    accentKind = brand === 'starbucks' ? k(PLASTER, hue(10, 6)) : k(WOOD, hue(3, 3))
    lightColor = [1.0, 0.87, 0.68]
    lightIntensity = 1.48
  } else if (isRetail) {
    archetype = 'sf_retail_shop'
    floor = 'wood'
    wallKind = k(PLASTER, grey(1))
    wainscotKind = k(WOOD, hue(2, 5))
    floorKindA = k(WOOD, hue(3, 4))
    floorKindB = k(WOOD, hue(2, 6))
    accentKind = k(WOOD, hue(9, 6))
    lightColor = [1.0, 0.94, 0.86]
    lightIntensity = 1.55
  } else if (cat === 'ice_cream') {
    archetype = 'artisan_gelateria'
    floor = 'tile'
    wallKind = k(PLASTER, hue(22, 0))
    wainscotKind = k(PLASTER, hue(13, 1))
    floorKindA = k(PLASTER, grey(0))
    floorKindB = k(PLASTER, hue(22, 1))
    accentKind = k(PLASTER, hue(22, 4))
    lightColor = [1.0, 0.94, 0.92]
    lightIntensity = 1.65
  } else if (cat === 'bar') {
    archetype = 'sf_neighborhood_tavern'
    floor = 'wood'
    wallKind = k(BRICK, hue(1, 6))
    wainscotKind = k(WOOD, hue(2, 8))
    floorKindA = k(WOOD, hue(2, 8))
    floorKindB = k(WOOD, hue(1, 9))
    accentKind = k(STEEL, hue(3, 5))
    lightColor = [1.0, 0.74, 0.45]
    lightIntensity = 1.35
  } else {
    // Varied SF restaurants: Mission taqueria, Japantown ramen bar, modern California bistro
    const restKinds = ['noodle_ramen_house', 'mission_taqueria', 'modern_sf_bistro'] as const
    archetype = restKinds[variant % restKinds.length]
    floor = archetype === 'modern_sf_bistro' ? 'wood' : archetype === 'mission_taqueria' ? 'tile' : 'concrete'
    wallKind = archetype === 'noodle_ramen_house' ? k(WOOD, hue(2, 7)) : archetype === 'mission_taqueria' ? k(PLASTER, hue(3, 1)) : k(PLASTER, grey(1))
    wainscotKind = archetype === 'mission_taqueria' ? k(BRICK, hue(1, 4)) : k(WOOD, hue(2, 6))
    floorKindA = floor === 'wood' ? k(WOOD, hue(3, 5)) : floor === 'tile' ? k(BRICK, hue(2, 3)) : k(CONCRETE, grey(5))
    floorKindB = floor === 'wood' ? k(WOOD, hue(2, 7)) : floor === 'tile' ? k(PLASTER, hue(3, 1)) : k(CONCRETE, grey(7))
    accentKind = archetype === 'noodle_ramen_house' ? k(PLASTER, hue(0, 5)) : archetype === 'mission_taqueria' ? k(PLASTER, hue(12, 5)) : k(WOOD, hue(9, 6))
    lightColor = archetype === 'noodle_ramen_house' ? [1.0, 0.76, 0.48] : [1.0, 0.88, 0.70]
    lightIntensity = 1.48
  }

  const theme: InteriorBlueprint['theme'] = { floor, wallKind, wainscotKind, floorKindA, floorKindB, ceilingKind, accentKind, trimKind, lightColor, lightIntensity }
  return { seed, cat, isCoffee, isRetail, style, mirror, variant, isMarket, archetype, widthM, depthM, heightM, theme }
}

/** Synthesizes a distinct, non-cookie-cutter interior blueprint from real SF place metadata + brand theme. */
export function synthesizeInteriorBlueprint(place: StorePlaceMeta, driverQueueCount = 2): InteriorBlueprint {
  const { seed, cat, isCoffee, isRetail, style, mirror, variant, isMarket, archetype, widthM, depthM, heightM, theme } = interiorPlan(place)
  const modules: InteriorModulePlacement[] = []
  const signs: InteriorSignPlacement[] = []
  const npcs: InteriorNpcPlacement[] = []
  const shoppingZones: ShoppingAisleZone[] = []

  const exitPoint: [number, number] = [widthM * 0.5, 1.2]
  let pickupPoint: [number, number] = [widthM * 0.5, depthM - 2.6]

  // Helper to mirror x horizontally so layouts vary organically from shop to shop!
  const mx = (x: number) => (mirror ? widthM - x : x)

  if (isMarket) {
    // ── Functional Multi-Department Supermarket / Grocery Layout ──
    // Every market size ALWAYS includes all 5 recognizable zones:
    //   1. PRODUCE (Front farm-stand island + produce aisle in wide markets)
    //   2. BAKERY (Warm oak bread/pastry display aisle)
    //   3. CEREAL & PANTRY (cereal boxes, jars, olive oil & ramen gondola)
    //   4. SNACKS & DRINKS (Chip bags, canisters & sparkling water 12-pack gondola)
    //   5. DAIRY & COLD (Illuminated glass-door back cooler wall!)
    const wideMarket = widthM >= 12.2
    const centerDefs = wideMarket
      ? [SUPERMARKET_AISLES[0], SUPERMARKET_AISLES[1], SUPERMARKET_AISLES[2], SUPERMARKET_AISLES[3]]
      : [SUPERMARKET_AISLES[1], SUPERMARKET_AISLES[2], SUPERMARKET_AISLES[3]]
    const aisleSpacing = (widthM - 2.6) / centerDefs.length
    const aisleZ = depthM * 0.55

    for (let i = 0; i < centerDefs.length; i++) {
      const def = centerDefs[i]
      // Viewer entering facing +z sees +x on their LEFT, so lay aisles naturally left-to-right!
      const ax = widthM - (1.45 + i * aisleSpacing + aisleSpacing * 0.35)
      modules.push({ id: `aisle-${def.num}`, kind: def.module, x: ax, z: aisleZ, yaw: Math.PI * 0.5 })
      // Department-colored double-sided overhead aisle sign hanging cleanly above the gondola!
      signs.push({
        id: `aisle-sign-${def.num}`,
        title: `AISLE ${def.num} · ${def.name}`,
        subtitle: def.items.slice(0, 2).join(' · '),
        category: cat,
        x: ax,
        y: Math.min(heightM - 0.72, 2.95),
        z: aisleZ - 1.25,
        widthM: 2.35,
        heightM: 0.62,
        yaw: 0,
        both: true,
        style: def.signStyle,
      })
      const standX = Math.max(1.1, Math.min(widthM - 1.1, ax - 1.02))
      const shelfFaceX = ax - 0.52
      shoppingZones.push({
        id: `zone-${def.category}`,
        aisleNumber: def.num,
        aisleName: def.name,
        category: def.category,
        x: standX,
        z: aisleZ,
        shelfAt: [shelfFaceX, 1.52, aisleZ - 0.35 + (i % 2) * 0.7],
        shelfYaw: Math.PI * 0.5,
        items: [...def.items],
      })
    }

    // Produce farm-stand island right inside the entrance (serves as Zone 1 PRODUCE in compact bodegas too!)
    const prodX = mx(widthM * 0.72)
    const prodZ = 3.05
    modules.push({ id: 'produce-front', kind: 'produce_island', x: prodX, z: prodZ, yaw: 0 })
    signs.push({
      id: 'produce-stand-sign',
      title: 'FRESH PRODUCE',
      subtitle: 'AVOCADOS · APPLES · GREENS',
      category: cat,
      x: prodX,
      y: 2.52,
      z: prodZ,
      widthM: 2.15,
      heightM: 0.54,
      yaw: 0,
      both: true,
      style: SUPERMARKET_AISLES[0].signStyle,
    })
    if (!wideMarket) {
      shoppingZones.push({
        id: 'zone-produce',
        aisleNumber: 1,
        aisleName: 'PRODUCE',
        category: 'produce',
        x: prodX,
        z: Math.max(1.3, prodZ - 1.25),
        shelfAt: [prodX - 0.45, 1.24, prodZ - 0.35],
        shelfYaw: 0,
        items: [...SUPERMARKET_AISLES[0].items],
      })
    }

    // Illuminated glass-door cold dairy & beverage cooler wall along the back!
    const coolerHeaders = [
      { title: 'ICE COLD DRINKS', sub: 'SPARKLING · SODA · CRAFT', bg: '#0c4a6e', accent: '#7dd3fc' },
      { title: 'DAIRY & EGGS', sub: 'OAT MILK · PASTURE EGGS · YOGURT', bg: '#164e63', accent: '#67e8f9' },
      { title: 'TAP INTO A COOL ONE', sub: 'COLD BEVERAGES · CHILLED', bg: '#065f46', accent: '#a7f3d0' },
      { title: 'CHILLED & FRESH', sub: 'CHEESE · JUICE · COLD BREW', bg: '#1e3a8a', accent: '#93c5fd' },
    ]
    let coolerIdx = 0
    let dairyX = widthM * 0.5
    for (let fx = 2.2; fx < widthM - 1.4; fx += 3.1) {
      modules.push({ id: `fridge-${fx.toFixed(1)}`, kind: 'fridge_wall', x: fx, z: depthM - 0.72, yaw: 0 })
      const hdr = coolerHeaders[coolerIdx % coolerHeaders.length]
      signs.push({
        id: `cooler-hdr-${coolerIdx}`,
        title: hdr.title,
        subtitle: hdr.sub,
        category: cat,
        x: fx,
        y: 2.66,
        z: depthM - 1.06,
        widthM: 2.75,
        heightM: 0.56,
        yaw: 0,
        style: { bg: hdr.bg, ink: '#ffffff', accent: hdr.accent, trim: '#082032', font: 'bold', glow: true },
      })
      if (coolerIdx === 1 || coolerIdx === 0) dairyX = fx
      coolerIdx++
    }
    // Always register Zone 5 (DAIRY & COLD) right along the illuminated back cooler wall!
    shoppingZones.push({
      id: 'zone-dairy',
      aisleNumber: 5,
      aisleName: 'DAIRY & COLD',
      category: 'dairy',
      x: dairyX,
      z: depthM - 1.95,
      shelfAt: [dairyX, 1.38, depthM - 1.12],
      shelfYaw: 0,
      items: [...SUPERMARKET_AISLES[4].items],
    })

    // Checkout lanes near the front left with crisp green CHECKOUT sign
    const chkX = mx(2.4)
    modules.push({ id: 'checkout-1', kind: 'checkout_lane', x: chkX, z: 3.0, yaw: Math.PI * 0.5 })
    pickupPoint = [chkX + (mirror ? -1.45 : 1.45), 3.0]
    signs.push({
      id: 'checkout-sign',
      title: 'CHECKOUT · LANE 1',
      subtitle: 'AUTO-BUY PICKUP',
      category: cat,
      x: chkX,
      y: 2.55,
      z: 3.0,
      widthM: 1.85,
      heightM: 0.50,
      yaw: 0,
      both: true,
      style: { bg: '#064e3b', ink: '#ecfdf5', accent: '#34d399', trim: '#022c22', font: 'bold', glow: true },
    })
    signs.push({
      id: 'market-banner',
      title: place.name.toUpperCase(),
      subtitle: 'FRESH MARKET · AUTO-BUY CHECKOUT',
      category: cat,
      x: widthM * 0.5,
      y: heightM - 0.62,
      z: depthM - 0.36,
      widthM: Math.min(6.2, widthM * 0.50),
      heightM: 0.92,
      yaw: 0,
      style,
    })
    // Supermarket NPCs: cashier worker, stock clerk, browsing shoppers, and fellow DoorSmash shoppers!
    npcs.push({ id: 'worker-cashier', role: 'worker', x: chkX + (mirror ? 0.95 : -0.95), z: 3.1, yaw: mirror ? -Math.PI * 0.5 : Math.PI * 0.5, seed: seed + 11, label: 'Cashier', apronColor: style.bg })
    npcs.push({ id: 'worker-stock', role: 'worker', x: widthM * 0.52, z: depthM - 1.8, yaw: 0, seed: seed + 22, label: 'Clerk', apronColor: style.bg })
    for (let s = 0; s < 3; s++) {
      // Place browsing shoppers along the open aisle corridors so they never spawn inside gondola shelves.
      const zone = shoppingZones[s % shoppingZones.length]
      const sz = zone
        ? Math.max(4.4, Math.min(depthM - 2.4, zone.z + (hash01(seed, 40 + s) - 0.5) * 2.0))
        : 4.5 + hash01(seed, 40 + s) * (depthM - 6.8)
      npcs.push({
        id: `shopper-${s}`,
        role: 'shopper',
        x: zone ? zone.x : 2.0 + hash01(seed, 30 + s) * (widthM - 4.0),
        z: sz,
        yaw: hash01(seed, 50 + s) * Math.PI * 2,
        seed: seed + 100 + s * 17,
      })
    }
    const driverLeadZ = Math.min(3.8, aisleZ - 1.60 - 0.45)
    for (let d = 0; d < Math.min(2, driverQueueCount); d++) {
      npcs.push({
        id: `driver-mkt-${d}`,
        role: 'delivery_driver',
        x: Math.max(1.4, Math.min(widthM - 1.4, pickupPoint[0] + (mirror ? -0.15 : 0.15) * d)),
        z: Math.max(1.8, driverLeadZ - d * 0.85),
        yaw: mirror ? Math.PI * 0.5 : -Math.PI * 0.5,
        seed: seed + 300 + d * 29,
        label: 'Courier',
        packColor: d % 2 === 0 ? '#e63946' : '#2ec4b6',
      })
    }
  } else {
    // ── Non-Cookie-Cutter Restaurant / Pizzeria / Diner / Cafe / Bakery / Gelato Layout ──
    // Leave a full walkable kitchen aisle behind the counter (deeper for the 1.9 m wood-fired pizza oven).
    const counterZ = cat === 'pizza' ? Math.max(5.8, depthM - 3.20) : Math.max(5.6, depthM - 2.60)
    const counterKind: ModuleKind =
      isCoffee ? 'espresso_bar'
      : cat === 'burger' ? 'counter_steel'
      : cat === 'pizza' ? 'counter_tile'
      : cat === 'bakery' ? 'bakery_case'
      : cat === 'ice_cream' ? 'ice_cream_case'
      : isRetail ? 'counter_wood'
      : variant === 0 ? 'counter_wood' : 'counter_marble'
    const counterHalfX = counterKind === 'bakery_case' || counterKind === 'ice_cream_case' ? 1.10 : counterKind === 'espresso_bar' ? 1.20 : 1.30
    // Dedicated DoorSmash pickup rack beside the main counter (pulled inward so signage stays inside desktop/mobile frame).
    // Keep main-counter clear of pickup-rack (halfX 0.80) in narrow rooms too.
    const shelfXRaw = Math.min(widthM - 2.15, widthM * 0.73)
    const counterXRaw = Math.min(widthM * 0.50, shelfXRaw - counterHalfX - 0.80 - 0.18)
    const shelfX = mx(shelfXRaw)
    modules.push({ id: 'main-counter', kind: counterKind, x: mx(counterXRaw), z: counterZ, yaw: 0 })
    modules.push({ id: 'pickup-rack', kind: 'pickup_shelf', x: shelfX, z: counterZ - 0.1, yaw: 0 })
    pickupPoint = [shelfX, counterZ - 1.25]

    // Signature kitchen centerpiece behind the counter (pulled inward so oven/chef remain framed cleanly)!
    if (cat === 'pizza') {
      modules.push({ id: 'hero-oven', kind: 'pizza_oven', x: mx(Math.max(2.20, widthM * 0.31)), z: depthM - 1.05, yaw: 0 })
      modules.push({ id: 'wine-wall', kind: 'wine_rack', x: mx(widthM - 1.2), z: depthM - 0.55, yaw: 0 })
    } else if (isCoffee || cat === 'bakery') {
      modules.push({ id: 'back-case', kind: isCoffee ? 'bakery_case' : 'espresso_bar', x: mx(widthM * 0.72), z: depthM - 0.90, yaw: 0 })
      modules.push({ id: 'plant-1', kind: 'planter_indoor', x: mx(0.85), z: 1.35, yaw: 0 })
    } else if (isRetail) {
      modules.push({ id: 'plant-1', kind: 'planter_indoor', x: mx(0.85), z: 1.35, yaw: 0 })
    } else {
      modules.push({ id: 'kitchen-pass', kind: 'kitchen_pass', x: mx(widthM * 0.46), z: depthM - 0.80, yaw: 0 })
      modules.push({ id: 'plant-1', kind: 'planter_indoor', x: mx(0.85), z: 1.35, yaw: 0 })
    }

    // Distinct seating arrangement by archetype (booths vs bistro tables vs window bar!)
    const boothKind: ModuleKind = cat === 'burger' ? 'booth_red' : archetype === 'mission_taqueria' ? 'booth_teal' : 'booth_tan'
    const seatWallX = mx(1.35)
    if (cat === 'burger' || cat === 'pizza' || variant === 1) {
      for (let b = 0; b < 2; b++) {
        const bz = 4.1 + b * 2.55
        if (bz < counterZ - 1.8) {
          modules.push({ id: `booth-${b}`, kind: boothKind, x: seatWallX, z: bz, yaw: 0 })
          npcs.push({
            id: `patron-booth-${b}`,
            role: 'patron_sit',
            x: seatWallX,
            z: bz - 0.65,
            yaw: Math.PI,
            seed: seed + 50 + b * 23,
          })
        }
      }
    } else {
      for (let t = 0; t < 2; t++) {
        const tz = 3.6 + t * 2.4
        if (tz < counterZ - 1.8) {
          modules.push({ id: `bistro-${t}`, kind: 'table_bistro', x: mx(1.85), z: tz, yaw: 0 })
          npcs.push({
            id: `patron-bistro-${t}`,
            role: 'patron_sit',
            x: mx(1.25),
            z: tz,
            yaw: mirror ? -Math.PI * 0.5 : Math.PI * 0.5,
            seed: seed + 70 + t * 19,
          })
        }
      }
    }
    // Window stool bar near the front storefront glass
    if (widthM >= 8.2) {
      modules.push({ id: 'window-bar', kind: 'stool_bar', x: mx(widthM - 2.0), z: 1.3, yaw: 0 })
    }

    // Hanging overhead lighting fixtures mounted flush against ceiling underside, wide of center signage
    const lampKind: ModuleKind = archetype === 'noodle_ramen_house' ? 'lantern_cluster' : 'pendant_lamp'
    const lampH = lampKind === 'lantern_cluster' ? 0.68 : 0.62
    const lampZ = Math.max(1.4, counterZ - 1.5)
    for (const lx of [widthM * 0.14, widthM * 0.86]) {
      modules.push({ id: `lamp-${lx.toFixed(1)}`, kind: lampKind, x: lx, y: heightM - 0.1 - lampH, z: lampZ, yaw: 0 })
    }

    // Crisp 3D Menu Board + DoorSmash Pickup Sign cleanly separated vertically
    signs.push({
      id: 'menu-board',
      title: place.name.toUpperCase(),
      subtitle: cat === 'pizza' ? 'WOOD-FIRED PIES · SLICES' : cat === 'burger' ? 'SMASHBURGERS · FRIES · SHAKES' : isCoffee ? 'ESPRESSO · POUR OVER · PASTRIES' : isRetail ? 'LOCAL GOODS · CHECKOUT' : 'FRESH KITCHEN · ORDER HERE',
      category: cat,
      x: mx(widthM * 0.50),
      y: heightM - 0.56,
      z: depthM - 0.34,
      widthM: Math.min(4.0, widthM * 0.46),
      heightM: 0.84,
      yaw: 0,
      style,
    })
    signs.push({
      id: 'pickup-banner',
      title: 'DOORSMASH PICKUP',
      subtitle: 'MOBILE ORDERS',
      category: cat,
      x: shelfX,
      y: 2.04,
      // On the rack's front face (the rack is 0.65 m deep about counterZ - 0.10, up to 2.04 m): in its own plane its shelves cut the lettering (#255).
      z: counterZ - 0.10 - 0.325 - 0.03,
      widthM: 1.48,
      heightM: 0.36,
      yaw: 0,
      style: { bg: '#c81928', ink: '#ffffff', accent: '#ffd166', trim: '#7a0d16', font: 'bold', glow: true },
    })

    // NPC Workers behind the counter (yaw 0 faces -z toward customers at the entrance).
    // Keep second worker clearly separated from worker-main (>= 1.25 m) while staying in the aisle clear of back-wall fixtures (#304, #431).
    const mainWorkerX = mx(counterXRaw)
    const mainWorkerZ = counterZ + 0.80
    const mainLabel = isCoffee ? 'Barista' : isRetail ? 'Clerk' : 'Staff'
    npcs.push({ id: 'worker-main', role: 'worker', x: mainWorkerX, z: mainWorkerZ, yaw: 0, seed: seed + 9, label: mainLabel, apronColor: style.bg })
    if (widthM >= 8.2) {
      let cookXRaw = Math.max(1.35, Math.min(widthM - 1.35, widthM * 0.35))
      if (Math.abs(cookXRaw - counterXRaw) < 1.35) {
        const leftCand = counterXRaw - 1.45
        const rightCand = counterXRaw + 1.45
        if (leftCand >= 1.15 && (rightCand > widthM - 1.15 || counterXRaw >= widthM * 0.5)) cookXRaw = leftCand
        else if (rightCand <= widthM - 1.15) cookXRaw = rightCand
      }
      const cookX = mx(cookXRaw)
      const cookZ = Math.min(depthM - 1.05, counterZ + 0.86)
      if (Math.hypot(cookX - mainWorkerX, cookZ - mainWorkerZ) >= 1.10) {
        const secondId = isCoffee ? 'worker-barista-2' : isRetail ? 'worker-stock' : 'worker-cook'
        const secondLabel = isCoffee ? 'Barista' : isRetail ? 'Clerk' : 'Chef'
        npcs.push({ id: secondId, role: 'worker', x: cookX, z: cookZ, yaw: 0, seed: seed + 17, label: secondLabel, apronColor: '#f3f4f6' })
      }
    }

    // Waiting NPC delivery driver standing beside the rack (never blocking the rack shelves or under the desktop minimap)
    if (driverQueueCount > 0) {
      const sideSign = shelfX >= widthM * 0.5 ? 1 : -1
      const qx = Math.max(0.95, Math.min(widthM - 0.95, shelfX + sideSign * 1.15))
      const qz = Math.min(depthM - 1.2, counterZ + (shelfX < widthM * 0.5 && qx < 2.2 ? 0.25 : 0.15))
      npcs.push({
        id: 'queue-driver-0',
        role: 'delivery_driver',
        x: qx,
        z: qz,
        yaw: sideSign > 0 ? -Math.PI * 0.5 : Math.PI * 0.5,
        seed: seed + 200,
        label: 'Driver',
        packColor: '#e63946',
      })
    }
  }

  // Exit sign over the glass front door (faces inward +z)
  signs.push({
    id: 'exit-sign',
    title: 'EXIT TO STREET',
    subtitle: 'PRESS E AT DOOR',
    category: 'service',
    x: exitPoint[0],
    y: 2.62,
    z: 0.28,
    widthM: 1.5,
    heightM: 0.36,
    yaw: Math.PI,
    style: { bg: '#111827', ink: '#6ee7b7', accent: '#10b981', trim: '#064e3b', font: 'bold', glow: true },
  })

  // Guarantee pairwise NPC separation (>= 0.80 m) and solid-module clearance for standing NPCs (#304, #431).
  const kit = getInteriorModuleKit()
  const npcPad = 0.30
  const solidBoxes = modules.flatMap((m) => {
    const asset = kit[m.kind]
    if (!asset?.solid) return []
    const rot = Math.abs(Math.sin(m.yaw ?? 0)) > 0.5
    const hx = m.collider ? m.collider[0] : (rot ? asset.halfZ : asset.halfX)
    const hz = m.collider ? m.collider[1] : (rot ? asset.halfX : asset.halfZ)
    return [{ x0: m.x - hx, x1: m.x + hx, z0: m.z - hz, z1: m.z + hz }]
  })
  const hitsSolid = (cx: number, cz: number) =>
    solidBoxes.some((b) => cx + npcPad > b.x0 && cx - npcPad < b.x1 && cz + npcPad > b.z0 && cz - npcPad < b.z1)
  const spacedNpcs: InteriorNpcPlacement[] = []
  for (const n of npcs) {
    let nx = n.x, nz = n.z
    const standing = n.role !== 'patron_sit'
    const tooClose = (cx: number, cz: number) => spacedNpcs.some((o) => Math.hypot(cx - o.x, cz - o.z) < 0.80)
    const blocked = (cx: number, cz: number) => tooClose(cx, cz) || (standing && hitsSolid(cx, cz))
    if (blocked(nx, nz)) {
      let placed = false
      for (const [dx, dz] of [[0, -0.24], [0.9, 0], [-0.9, 0], [0, -0.9], [0, 0.9], [1.2, -0.6], [-1.2, -0.6]] as const) {
        const cx = Math.max(0.75, Math.min(widthM - 0.75, nx + dx))
        const cz = Math.max(1.4, Math.min(depthM - 0.75, nz + dz))
        if (!blocked(cx, cz)) { nx = cx; nz = cz; placed = true; break }
      }
      if (!placed) continue
    }
    spacedNpcs.push({ ...n, x: nx, z: nz })
  }

  return {
    id: `proc:${place.id}`,
    version: 1,
    source: 'procedural',
    archetype,
    name: place.name,
    category: cat,
    brandId: place.brandId ?? null,
    room: { widthM: Math.round(widthM * 10) / 10, depthM: Math.round(depthM * 10) / 10, heightM: Math.round(heightM * 10) / 10 },
    theme,
    modules,
    signs,
    npcs: spacedNpcs,
    shoppingZones,
    pickupPoint,
    exitPoint,
  }
}

// Signature shops share a layout and palette across branches. Keep distant windows
// on the same palette without constructing the furniture or the staff.
const signatureShops: Record<string, StorePlaceMeta> = {
  'whole-foods': {
    id: 'sig:whole-foods', name: 'Whole Moods Market', category: 'supermarket', brandId: 'whole-foods', x: 0, z: 0, widthM: 15, heightM: 12,
    style: { bg: '#154734', ink: '#f5f7ef', accent: '#7bc143', trim: '#0c2b1f', font: 'serif', glow: true },
  },
  dominos: {
    id: 'sig:dominos', name: 'Dominoes Pizza', category: 'pizza', brandId: 'dominos', x: 0, z: 0, widthM: 9.5, heightM: 9,
    style: { bg: '#006491', ink: '#ffffff', accent: '#e31837', trim: '#003f5c', font: 'bold', glow: true },
  },
}

function signatureShop(place: StorePlaceMeta) {
  const brand = place.brandId?.toLowerCase()
  return brand && Object.hasOwn(signatureShops, brand) ? signatureShops[brand] : undefined
}

export function storefrontTheme(place: StorePlaceMeta) {
  return interiorPlan(signatureShop(place) ?? place).theme
}

export function storefrontBlueprint(place: StorePlaceMeta, driverQueueCount = 2): InteriorBlueprint {
  const shop = signatureShop(place)
  if (!shop) return synthesizeInteriorBlueprint(place, driverQueueCount)
  const bp = synthesizeInteriorBlueprint(shop, shop.brandId === 'dominos' ? 3 : 2)
  const title = place.name.toUpperCase()
  return {
    ...bp,
    name: place.name,
    signs: bp.signs.map(s => s.id === 'menu-board' || s.id === 'market-banner' ? { ...s, title } : s),
  }
}
