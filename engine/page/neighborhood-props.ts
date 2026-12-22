// Procedural 3D voxel kits for San Francisco neighborhood character (#93):
//   - Civic plazas & town squares: pergola/stage pavilion, plaza archway portal, festoon string lights,
//     slatted cedar park benches, corten planter boxes, Little Free Library, farmers-market stalls,
//     picnic tables, stone fountains, drinking fountains, bollards, and warm flagstone courtyard pads.
//   - Storefront sidewalks: café bistro tables with vibrant patio umbrellas, wooden A-frame menu boards,
//     florist plant stands, bookstore display racks, grocery produce crates, and blade sign brackets.
//
// Every mesh is generated lazily once and shared across all nearby instances via `pieces.add(born, true)`.
import { faces as facesOf } from './fine.ts'
import type { Born } from './told.ts'

// Material indices matching engine/core/src/kinds.rs
const GRASS = 3, WATER = 5, CONCRETE = 7, BRICK = 8, PLASTER = 9, WOOD = 10, GLASS = 11, STEEL = 12, LEAVES = 13, ROOFING = 14, LAMP = 15
const k = (material: number, colour = 0) => material | (colour << 8)
const hue = (h: number, tone: number) => 16 + (h % 24) * 10 + (tone % 10)
const grey = (step: number) => 1 + Math.max(0, Math.min(14, step))

// Shared architectural & neighborhood palette
const CEDAR = k(WOOD, hue(2, 5))
const CEDAR_DARK = k(WOOD, hue(2, 7))
const OAK = k(WOOD, hue(3, 4))
const REDWOOD = k(WOOD, hue(1, 6))
const IRON = k(STEEL, grey(13))
const STEEL_MED = k(STEEL, grey(8))
const CORTEN = k(BRICK, hue(1, 6))
const TERRACOTTA = k(BRICK, hue(1, 4))
const STONE_LIGHT = k(CONCRETE, hue(3, 1))
const STONE_WARM = k(CONCRETE, hue(3, 2))
const STONE_BORDER = k(CONCRETE, hue(3, 5))
const STONE_COOL = k(CONCRETE, grey(5))
const CHALKBOARD = k(ROOFING, grey(13))
const CREAM = k(PLASTER, hue(3, 1))
const WHITE = k(PLASTER, grey(1))
const GLASS_CLEAR = k(GLASS, grey(10))
const WATER_BLUE = k(WATER, hue(14, 3))
const SOIL = k(WOOD, hue(2, 8))
const LEAF_DEEP = k(LEAVES, hue(9, 6))
const LEAF_BRIGHT = k(LEAVES, hue(8, 4))
const LEAF_SAGE = k(LEAVES, hue(10, 5))
const WARM_BULB = k(LAMP, hue(3, 1))
const GOLD_BULB = k(LAMP, hue(3, 3))
const FLOWER_CORAL = k(PLASTER, hue(0, 3))
const FLOWER_SUN = k(PLASTER, hue(4, 2))
const FLOWER_PINK = k(PLASTER, hue(22, 3))
const FLOWER_VIOLET = k(PLASTER, hue(18, 4))
const ORANGE_FRUIT = k(PLASTER, hue(2, 3))
const APPLE_RED = k(PLASTER, hue(0, 4))
const LEMON = k(PLASTER, hue(4, 1))
const TURF = k(GRASS, hue(9, 4))

interface Grid {
  W: number
  H: number
  D: number
  s: number
  per: number
  cells: Uint16Array
  c(m: number): number
  set(x: number, y: number, z: number, v: number): void
  box(x0: number, x1: number, y0: number, y1: number, z0: number, z1: number, v: number): void
  cylY(xm: number, zm: number, y0: number, y1: number, r: number, v: number): void
}

function makeGrid(lengthM: number, heightM: number, widthM: number, per: number): Grid {
  const s = per * 10
  const W = Math.max(1, Math.ceil(lengthM * s))
  const H = Math.max(1, Math.ceil(heightM * s))
  const D = Math.max(1, Math.ceil(widthM * s))
  const cells = new Uint16Array(W * H * D)
  const c = (m: number) => Math.round(m * s)
  const set = (x: number, y: number, z: number, v: number) => {
    if (x >= 0 && x < W && y >= 0 && y < H && z >= 0 && z < D) cells[x + W * (z + D * y)] = v
  }
  const box = (x0: number, x1: number, y0: number, y1: number, z0: number, z1: number, v: number) => {
    const X0 = Math.max(0, c(x0)), X1 = Math.min(W, c(x1))
    const Y0 = Math.max(0, c(y0)), Y1 = Math.min(H, c(y1))
    const Z0 = Math.max(0, c(z0)), Z1 = Math.min(D, c(z1))
    for (let y = Y0; y < Y1; y++)
      for (let z = Z0; z < Z1; z++)
        for (let x = X0; x < X1; x++) cells[x + W * (z + D * y)] = v
  }
  const cylY = (xm: number, zm: number, y0: number, y1: number, r: number, v: number) => {
    const cx = xm * s, cz = zm * s, R = r * s
    const Y0 = Math.max(0, c(y0)), Y1 = Math.min(H, c(y1))
    for (let y = Y0; y < Y1; y++)
      for (let z = Math.floor(cz - R); z <= Math.ceil(cz + R); z++)
        for (let x = Math.floor(cx - R); x <= Math.ceil(cx + R); x++)
          if ((x + 0.5 - cx) ** 2 + (z + 0.5 - cz) ** 2 <= R * R) set(x, y, z, v)
  }
  return { W, H, D, s, per, cells, c, set, box, cylY }
}

export interface PropAsset {
  born: Born
  /** Piece cell scale (`1 / per`). */
  cell: number
}

export interface PropSolid {
  halfWidth: number
  halfDepth: number
  height: number
}

interface CrateAsset extends PropAsset {
  /** Stand footprint and height in world cells, centred at the prop origin on the sidewalk. */
  solid: PropSolid
}

interface PatioAsset extends PropAsset {
  table: PropSolid
  pole: PropSolid
  chair: PropSolid
  /** Chair centers along local X, in world cells. */
  seats: readonly [number, number]
}

function finish(g: Grid, com: [number, number, number] = [g.W / 2, 0, g.D / 2]): PropAsset {
  let filled = 0
  for (let i = 0; i < g.cells.length; i++) if (g.cells[i]) filled++
  return {
    born: {
      id: 0,
      cells: filled,
      size: [g.W, g.H, g.D],
      com,
      low: [0, 0, 0],
      faces: facesOf(g.cells, [g.W, g.H, g.D]),
    },
    cell: 1 / g.per,
  }
}

export interface PropKit {
  bench: PropAsset
  pavilion: PropAsset
  archway: PropAsset
  festoon: PropAsset
  planter: PropAsset
  littleLibrary: PropAsset
  fountain: PropAsset
  waterFountain: PropAsset
  picnicTable: PropAsset
  bollard: PropAsset
  deckPad: PropAsset
  marketStalls: PropAsset[]
  cafePatios: PatioAsset[]
  aframe: PropAsset
  postBox: PropAsset
  basket: PropAsset
  floristStand: PropAsset
  bookCart: PropAsset
  groceryCrates: CrateAsset
  bladeBracket: PropAsset
}

/** Height of every seat's top (metres). */
const SEAT_TOP = 0.45

/**
 * Where a sitter's root goes, in world cells from the middle of the furniture towards the sitter's back (#2364). The
 * seated clip holds the hips 9 cm in front of the root, and a clothed back reaches up to 9 cm behind it. So the root
 * stands 10 cm before the face of a chair back, and 9 cm behind the middle of a seat that has none.
 */
export const SITTER_OUT = {
  /** Chair back's face 15 cm behind the chair's middle, itself 70 cm from the table's. */
  cafe: 7.5,
  /** The slats' face is 12.5 cm behind the bench's middle. */
  bench: 0.25,
  /** The plank's middle is 57.5 cm from the table's. */
  picnic: 6.6,
} as const

let cachedKit: PropKit | null = null

export function neighborhoodPropKit(): PropKit {
  if (cachedKit) return cachedKit

  // 1. Slatted Cedar & Cast-Iron Park Bench (length x = 1.8 m, height y = 0.85 m, depth z = 0.65 m; faces +z)
  const bench = (() => {
    const g = makeGrid(1.8, 0.85, 0.65, 2)
    // Iron leg frames + armrests at x = 0.2 and x = 1.6
    for (const x of [0.18, 1.54]) {
      g.box(x, x + 0.08, 0.0, 0.44, 0.12, 0.56, IRON)
      g.box(x, x + 0.08, 0.44, 0.64, 0.10, 0.18, IRON)
      g.box(x, x + 0.08, 0.44, 0.64, 0.48, 0.56, IRON)
      g.box(x, x + 0.08, 0.58, 0.64, 0.12, 0.56, IRON)
      // Backrest iron uprights
      g.box(x, x + 0.08, 0.44, 0.82, 0.08, 0.14, IRON)
    }
    // Cedar seat slats, 45 cm up as every seat here is: the one height the seated clip fits.
    for (const z of [0.18, 0.30, 0.42, 0.52]) {
      g.box(0.06, 1.74, 0.35, SEAT_TOP, z, z + 0.08, CEDAR)
    }
    // Cedar backrest slats
    for (const y of [0.56, 0.68, 0.78]) {
      g.box(0.06, 1.74, y, y + 0.08, 0.12, 0.18, CEDAR_DARK)
    }
    return finish(g)
  })()

  // 2. Town Square Timber Stage & Pergola Pavilion (5.4 m x 3.4 m x 3.6 m, faces +z)
  const pavilion = (() => {
    const L = 5.4, H = 3.4, D = 3.6
    const g = makeGrid(L, H, D, 1)
    // Raised cedar deck platform + front step
    g.box(0.1, L - 0.1, 0.0, 0.36, 0.1, D - 0.3, CEDAR_DARK)
    g.box(0.2, L - 0.2, 0.30, 0.42, 0.2, D - 0.35, OAK)
    g.box(0.8, L - 0.8, 0.0, 0.20, D - 0.35, D - 0.05, CEDAR)
    // 4 redwood timber corner columns + steel bases
    for (const px of [0.3, L - 0.5]) {
      for (const pz of [0.3, D - 0.7]) {
        g.box(px - 0.06, px + 0.28, 0.35, 0.60, pz - 0.06, pz + 0.28, IRON)
        g.box(px, px + 0.22, 0.40, 3.05, pz, pz + 0.22, REDWOOD)
      }
    }
    // Low acoustic back timber slat screen + built-in greenery box along rear
    g.box(0.4, L - 0.4, 0.42, 1.05, 0.25, 0.55, CORTEN)
    g.box(0.5, L - 0.5, 1.00, 1.38, 0.28, 0.52, LEAF_DEEP)
    for (let x = 0.7; x < L - 0.6; x += 0.5) {
      g.box(x, x + 0.12, 1.05, 2.95, 0.22, 0.34, CEDAR)
    }
    // Overhead perimeter beams & slatted pergola rafters
    g.box(0.15, L - 0.15, 2.95, 3.22, 0.20, 0.48, REDWOOD)
    g.box(0.15, L - 0.15, 2.95, 3.22, D - 0.78, D - 0.50, REDWOOD)
    g.box(0.15, 0.45, 2.95, 3.22, 0.20, D - 0.50, REDWOOD)
    g.box(L - 0.45, L - 0.15, 2.95, 3.22, 0.20, D - 0.50, REDWOOD)
    for (let x = 0.6; x < L - 0.4; x += 0.48) {
      g.box(x, x + 0.14, 3.14, 3.34, 0.10, D - 0.35, CEDAR)
    }
    // Warm bistro string-light bulbs along front & inner pergola rafters (glows warmly at dusk/night!)
    for (let x = 0.75; x < L - 0.65; x += 0.65) {
      g.box(x, x + 0.12, 2.82, 2.94, D - 0.68, D - 0.56, WARM_BULB)
      g.box(x, x + 0.12, 2.84, 2.96, 1.55, 1.67, GOLD_BULB)
    }
    return finish(g)
  })()

  // 3. Plaza Entrance Archway Portal (3.8 m wide x 3.4 m tall x 0.6 m deep; paired with crisp dual-sided title plaques!)
  const archway = (() => {
    const L = 3.8, H = 3.4, D = 0.6
    const g = makeGrid(L, H, D, 1)
    // Flanking corten & terracotta planter bases + warm redwood/iron portal columns
    for (const px of [0.1, L - 0.75]) {
      g.box(px, px + 0.65, 0.0, 0.58, 0.05, D - 0.05, CORTEN)
      g.box(px - 0.02, px + 0.67, 0.56, 0.66, 0.03, D - 0.03, TERRACOTTA)
      g.box(px + 0.06, px + 0.58, 0.64, 0.94, 0.10, D - 0.10, LEAF_BRIGHT)
      g.box(px + 0.20, px + 0.44, 0.58, 3.15, 0.18, D - 0.18, IRON)
      g.box(px + 0.23, px + 0.41, 0.94, 2.90, 0.19, D - 0.19, REDWOOD)
    }
    // Slim header backing core (z = 0.18..0.42 m -> ±0.12 m from center) so plaques mounted at ±0.20 m sit cleanly proud on BOTH sides!
    g.box(0.15, L - 0.15, 2.60, 3.34, 0.18, D - 0.18, IRON)
    g.box(0.10, L - 0.10, 3.30, 3.40, 0.10, D - 0.10, REDWOOD)
    // Warm architectural downlights under header
    for (const lx of [1.0, 1.9, 2.8]) {
      g.box(lx - 0.08, lx + 0.08, 2.52, 2.62, 0.24, 0.36, WARM_BULB)
    }
    return finish(g)
  })()

  // 4. Overhead Festoon String-Light Span (5.6 m wide x 3.5 m tall x 0.3 m deep, per=2 -> 5 cm crisp unbroken cable & Edison bulbs)
  const festoon = (() => {
    const L = 5.6, H = 3.5, D = 0.3
    const g = makeGrid(L, H, D, 2)
    for (const px of [0.05, L - 0.17]) {
      g.box(px - 0.04, px + 0.16, 0.0, 0.35, 0.05, 0.25, STONE_COOL)
      g.box(px, px + 0.12, 0.30, 3.42, 0.09, 0.21, IRON)
    }
    // Continuous draped catenary cable (guaranteed >= 1 voxel thick at every step) with neat glowing Edison bulbs
    const steps = 64
    let prevY = 3.32
    for (let i = 0; i <= steps; i++) {
      const t = i / steps
      const xm = 0.11 + t * (L - 0.22)
      const sag = 4 * t * (1 - t) * 0.48
      const ym = 3.32 - sag
      const yLo = Math.min(prevY, ym)
      const yHi = Math.max(prevY, ym) + 0.06
      g.box(xm - 0.05, xm + 0.05, yLo, yHi, 0.12, 0.18, IRON)
      prevY = ym
      if (i > 4 && i < steps - 4 && i % 8 === 0) {
        g.box(xm - 0.03, xm + 0.03, ym - 0.06, ym, 0.12, 0.18, IRON)
        g.box(xm - 0.05, xm + 0.05, ym - 0.16, ym - 0.05, 0.10, 0.20, WARM_BULB)
      }
    }
    return finish(g)
  })()

  // 5. Corten-Steel Planter Box with Lush Foliage & Flowers (1.4 m x 1.1 m x 0.7 m, per=2 -> 5 cm crisp foliage!)
  const planter = (() => {
    const g = makeGrid(1.4, 1.1, 0.7, 2)
    g.box(0.05, 1.35, 0.0, 0.56, 0.05, 0.65, CORTEN)
    g.box(0.02, 1.38, 0.52, 0.58, 0.02, 0.68, IRON)
    g.box(0.10, 1.30, 0.50, 0.58, 0.10, 0.60, SOIL)
    // Layered shrubs
    g.box(0.14, 1.26, 0.56, 0.86, 0.12, 0.58, LEAF_DEEP)
    g.box(0.22, 1.18, 0.78, 1.00, 0.16, 0.54, LEAF_BRIGHT)
    g.box(0.38, 1.02, 0.90, 1.06, 0.22, 0.48, LEAF_SAGE)
    // Bright seasonal blooms
    const blooms = [
      [0.28, 0.92, 0.24, FLOWER_CORAL], [0.56, 1.00, 0.36, FLOWER_SUN],
      [0.86, 0.98, 0.26, FLOWER_PINK], [1.10, 0.90, 0.42, FLOWER_CORAL],
      [0.44, 0.96, 0.48, FLOWER_VIOLET], [0.74, 1.02, 0.44, FLOWER_SUN],
    ] as const
    for (const [bx, by, bz, col] of blooms) g.box(bx - 0.06, bx + 0.06, by - 0.04, by + 0.06, bz - 0.06, bz + 0.06, col)
    return finish(g)
  })()

  // 6. Little Free Library (0.65 m x 1.45 m x 0.55 m, per=2)
  const littleLibrary = (() => {
    const g = makeGrid(0.65, 1.45, 0.55, 2)
    // Wooden post & base
    g.box(0.24, 0.40, 0.0, 0.86, 0.20, 0.36, CEDAR_DARK)
    // Little house cabinet
    g.box(0.08, 0.56, 0.84, 1.24, 0.10, 0.46, TERRACOTTA)
    g.box(0.13, 0.51, 0.89, 1.19, 0.15, 0.42, CREAM)
    // Tiny colorful book spines inside
    const books = [FLOWER_CORAL, FLOWER_SUN, LEAF_BRIGHT, FLOWER_VIOLET, ORANGE_FRUIT, APPLE_RED]
    books.forEach((col, i) => {
      const bx = 0.15 + i * 0.058
      g.box(bx, bx + 0.045, 0.90, 1.12 + (i % 2) * 0.04, 0.18, 0.38, col)
    })
    // Glass door front
    g.box(0.12, 0.52, 0.89, 1.19, 0.42, 0.47, GLASS_CLEAR)
    // Pitched shingle roof
    for (let step = 0; step < 5; step++) {
      const inset = step * 0.055
      g.box(0.02 + inset, 0.63 - inset, 1.24 + step * 0.045, 1.29 + step * 0.045, 0.05, 0.50, IRON)
    }
    return finish(g)
  })()

  // 7. Civic Stone Fountain (2.0 m x 1.35 m x 2.0 m, per=1)
  const fountain = (() => {
    const g = makeGrid(2.0, 1.35, 2.0, 1)
    g.cylY(1.0, 1.0, 0.0, 0.48, 0.95, STONE_COOL)
    g.cylY(1.0, 1.0, 0.22, 0.46, 0.78, WATER_BLUE)
    g.cylY(1.0, 1.0, 0.22, 0.98, 0.24, STONE_WARM)
    g.cylY(1.0, 1.0, 0.92, 1.10, 0.48, STONE_COOL)
    g.cylY(1.0, 1.0, 1.06, 1.32, 0.14, WATER_BLUE)
    return finish(g)
  })()

  // 8. Civic Drinking Fountain (0.45 m x 1.0 m x 0.45 m, per=2)
  const waterFountain = (() => {
    const g = makeGrid(0.45, 1.0, 0.45, 2)
    g.cylY(0.22, 0.22, 0.0, 0.82, 0.11, IRON)
    g.cylY(0.22, 0.22, 0.82, 0.96, 0.19, STEEL_MED)
    g.cylY(0.22, 0.22, 0.90, 0.97, 0.13, WATER_BLUE)
    return finish(g)
  })()

  // 9. Redwood Picnic Table with Attached Benches (1.8 m x 0.8 m x 1.5 m, per=2)
  const picnicTable = (() => {
    const g = makeGrid(1.8, 0.8, 1.5, 2)
    // Tabletop slats
    g.box(0.05, 1.75, 0.72, 0.78, 0.40, 1.10, CEDAR)
    // Two attached side benches
    g.box(0.08, 1.72, 0.35, SEAT_TOP, 0.04, 0.30, CEDAR_DARK)
    g.box(0.08, 1.72, 0.35, SEAT_TOP, 1.20, 1.46, CEDAR_DARK)
    // Steel cross legs & frame
    for (const lx of [0.28, 1.44]) {
      g.box(lx, lx + 0.08, 0.0, 0.72, 0.46, 0.54, IRON)
      g.box(lx, lx + 0.08, 0.0, 0.72, 0.96, 1.04, IRON)
      g.box(lx, lx + 0.08, 0.36, 0.43, 0.12, 1.38, IRON)
    }
    return finish(g)
  })()

  // 10. Plaza Perimeter Bollard (0.25 m x 0.85 m x 0.25 m, per=2)
  const bollard = (() => {
    const g = makeGrid(0.25, 0.85, 0.25, 2)
    g.cylY(0.125, 0.125, 0.0, 0.72, 0.085, IRON)
    g.cylY(0.125, 0.125, 0.72, 0.80, 0.08, WARM_BULB)
    g.cylY(0.125, 0.125, 0.80, 0.85, 0.08, IRON)
    return finish(g)
  })()

  // 11. Warm Pale Granite Courtyard Paver Slab (3.8 m x 0.12 m x 3.8 m, per=1; gentle tonal border, no harsh dark grid!)
  const deckPad = (() => {
    const g = makeGrid(3.8, 0.12, 3.8, 1)
    g.box(0.0, 3.8, 0.0, 0.12, 0.0, 3.8, STONE_WARM)
    g.box(0.2, 3.6, 0.0, 0.12, 0.2, 3.6, STONE_LIGHT)
    return finish(g)
  })()

  // 12. Farmers Market Striped Canopy Stalls (3 variants: terracotta, forest, saffron; 3.0 m x 2.75 m x 2.2 m, per=1)
  const makeMarketStall = (stripeKind: number): PropAsset => {
    const L = 3.0, H = 2.75, D = 2.2
    const g = makeGrid(L, H, D, 1)
    // 4 steel canopy legs
    for (const px of [0.1, L - 0.2]) {
      for (const pz of [0.1, D - 0.2]) {
        g.box(px, px + 0.12, 0.0, 2.25, pz, pz + 0.12, IRON)
      }
    }
    // Striped canvas tent canopy roof
    for (let x = 0; x < g.W; x++) {
      const stripe = Math.floor(x / 3) % 2 === 0 ? stripeKind : CREAM
      for (let z = 0; z < g.D; z++) {
        const edge = Math.min(x, g.W - 1 - x, z, g.D - 1 - z)
        const yRoof = Math.min(g.H - 1, 21 + Math.min(5, Math.floor(edge / 2)))
        g.set(x, yRoof, z, stripe)
        if (edge === 0) {
          g.set(x, 20, z, stripe)
          g.set(x, 19, z, stripe)
        }
      }
    }
    // Wooden trestle display table + colorful produce crates
    g.box(0.3, L - 0.3, 0.0, 0.85, 0.45, 1.35, CEDAR_DARK)
    g.box(0.25, L - 0.25, 0.82, 0.92, 0.40, 1.40, OAK)
    const goods = [ORANGE_FRUIT, LEAF_BRIGHT, APPLE_RED, LEMON, FLOWER_PINK]
    goods.forEach((col, i) => {
      const cx = 0.4 + i * 0.46
      g.box(cx, cx + 0.38, 0.90, 1.12, 0.55, 1.25, CEDAR)
      g.box(cx + 0.04, cx + 0.34, 1.06, 1.22, 0.60, 1.20, col)
    })
    return finish(g)
  }
  const marketStalls = [
    makeMarketStall(TERRACOTTA),
    makeMarketStall(k(PLASTER, hue(10, 6))),
    makeMarketStall(k(PLASTER, hue(4, 3))),
  ]

  // Bistro furniture for a standing adult: 74 cm table, 45 cm seat, 88 cm chair back and 2.1 m canopy clearance.
  const makeCafePatio = (umbrellaColor: number, stripeColor: number): PatioAsset => {
    const g = makeGrid(1.9, 2.50, 1.75, 2)
    const centerX = g.W / g.s / 2, centerZ = g.D / g.s / 2
    const seatOffset = 0.70, seatHalfWidth = 0.23, seatHalfDepth = 0.22
    const tableRadius = 0.34, tableTop = 0.74, backTop = 0.88
    g.cylY(centerX, centerZ, 0.0, 0.08, 0.24, IRON)
    g.cylY(centerX, centerZ, 0.08, tableTop - 0.05, 0.04, IRON)
    g.cylY(centerX, centerZ, tableTop - 0.05, tableTop, tableRadius, CREAM)
    for (const dx of [-0.15, 0.15]) {
      g.box(centerX + dx - 0.03, centerX + dx + 0.03, tableTop, 0.82, centerZ - 0.04, centerZ + 0.04, WHITE)
    }
    for (const side of [-1, 1]) {
      const cx = centerX + side * seatOffset
      const backX = cx + side * (seatHalfWidth - 0.04)
      g.box(cx - seatHalfWidth, cx + seatHalfWidth, 0.40, SEAT_TOP, centerZ - seatHalfDepth, centerZ + seatHalfDepth, CEDAR)
      for (const dx of [-0.17, 0.17]) {
        for (const dz of [-0.16, 0.16]) {
          g.box(cx + dx - 0.03, cx + dx + 0.03, 0, 0.42, centerZ + dz - 0.03, centerZ + dz + 0.03, IRON)
        }
      }
      g.box(backX - 0.03, backX + 0.03, SEAT_TOP, backTop, centerZ - 0.19, centerZ + 0.19, IRON)
    }
    const poleRadius = 0.045, poleTop = 2.45
    g.cylY(centerX, centerZ, tableTop, poleTop, poleRadius, CEDAR_DARK)
    const maxR = 0.83 * g.s
    for (let z = 0; z < g.D; z++) {
      for (let x = 0; x < g.W; x++) {
        const dx = x + 0.5 - g.W / 2, dz = z + 0.5 - g.D / 2
        const d = Math.hypot(dx, dz)
        if (d > maxR) continue
        const y = Math.round((2.45 - (d / maxR) * 0.29) * g.s)
        const sector = Math.floor(((Math.atan2(dz, dx) + Math.PI) / (Math.PI * 2)) * 8)
        g.set(x, y, z, sector % 2 === 0 ? umbrellaColor : stripeColor)
      }
    }
    const asset = finish(g)
    return {
      ...asset,
      table: { halfWidth: tableRadius * 10, halfDepth: tableRadius * 10, height: tableTop * 10 },
      pole: { halfWidth: poleRadius * 10, halfDepth: poleRadius * 10, height: poleTop * 10 },
      chair: { halfWidth: seatHalfWidth * 10, halfDepth: seatHalfDepth * 10, height: backTop * 10 },
      seats: [-seatOffset * 10, seatOffset * 10],
    }
  }
  const cafePatios = [
    // Sunny yellow (Martha & Bros Coffee!), crimson, sage green, warm terracotta
    makeCafePatio(k(PLASTER, hue(4, 2)), k(PLASTER, hue(4, 3))),
    makeCafePatio(k(PLASTER, hue(0, 5)), CREAM),
    makeCafePatio(k(PLASTER, hue(10, 5)), CREAM),
    makeCafePatio(TERRACOTTA, CREAM),
  ]

  // Chalk on both outer faces, with a little cup above the day's specials.
  const aframe = (() => {
    // Two samples per chalk pixel let the inclined frame run on the
    // same 1.25 cm grid as a fine curb. The feet keep their footprint.
    const g = makeGrid(0.60, 1.0, 0.55, 8)
    for (let row = 0; row < g.H; row++) {
      const y = row >> 1
      const z = 2 + Math.round(row * 18 / (g.H - 1))
      for (const sign of [-1, 1]) {
        const face = sign < 0 ? z : g.D - 1 - z
        for (let x = 0; x < g.W; x++) {
          const inset = x >= 4 && x < g.W - 4
          if (y < 6 && inset) continue
          const board = inset && y >= 8 && y < 37
          g.set(x, row, face - 2 * sign, REDWOOD)
          g.set(x, row, face - sign, board ? CHALKBOARD : CEDAR)
          g.set(x, row, face, board ? CHALKBOARD : CEDAR)
        }
        const chalk = (x: number, ink: number) => {
          const col = sign > 0 ? 2 * x : g.W - 2 - 2 * x
          g.set(col, row, face, ink)
          g.set(col + 1, row, face, ink)
        }
        if (y === 11 || y === 15 || y === 19) {
          for (let x = 5; x < (y === 15 ? 12 : 15); x++) chalk(x, CREAM)
          chalk(18, FLOWER_SUN)
        }
        if (y === 22) for (let x = 4; x < 20; x++) chalk(x, FLOWER_SUN)
        if (y === 24) for (let x = 6; x <= 17; x++) chalk(x, WHITE)
        if (y >= 26 && y <= 30) {
          for (let x = y === 26 ? 8 : 7; x <= 14; x++) chalk(x, WHITE)
          if (y > 26) chalk(y === 28 || y === 29 ? 17 : 16, WHITE)
        }
        if (y >= 32 && y <= 35) for (const x of [9, 12]) chalk(x + (y % 3 === 0 ? 1 : 0), CREAM)
      }
    }
    return finish(g)
  })()

  // A blue collection box with a roll top, drop slot, pull and enamel notice.
  const postBox = (() => {
    const g = makeGrid(0.65, 1.25, 0.60, 4)
    const blue = k(STEEL, hue(15, 5)), trim = k(STEEL, hue(15, 6))
    for (const x of [0.09, 0.56]) for (const z of [0.10, 0.45]) {
      g.box(x - 0.045, x + 0.045, 0, 0.34, z - 0.045, z + 0.045, trim)
      g.box(x - 0.06, x + 0.06, 0, 0.045, z - 0.06, z + 0.06, IRON)
    }
    g.box(0, 0.65, 0.26, 0.99, 0, 0.55, blue)
    g.box(0, 0.65, 0.26, 0.30, 0, 0.55, trim)
    for (let z = 0; z < 22; z++) {
      const top = 39 + Math.round(Math.sqrt(121 - (z - 10.5) ** 2))
      for (let y = 39; y < top; y++) for (let x = 0; x < g.W; x++) g.set(x, y, z, x === 0 || x === 25 ? trim : blue)
    }
    // The ends face people walking along the block. A stamped bead,
    // stainless rivets and a little envelope catch the light on each.
    for (const x of [0, 25]) {
      for (let y = 14; y < 39; y++) for (const z of [2, 19]) g.set(x, y, z, trim)
      for (let z = 2; z <= 19; z++) for (const y of [14, 38]) g.set(x, y, z, trim)
      for (const y of [16, 36]) for (const z of [4, 17]) g.set(x, y, z, STEEL_MED)
      for (let z = 5; z < 17; z++) {
        for (let y = 23; y <= 30; y++) g.set(x, y, z, CREAM)
        g.set(x, 30 - Math.min(z - 5, 16 - z), z, blue)
      }
    }
    g.box(0.06, 0.59, 0.83, 0.95, 0.54, 0.575, IRON)
    g.box(0.05, 0.60, 0.94, 0.99, 0.54, 0.60, trim)
    g.box(0.19, 0.46, 0.84, 0.875, 0.55, 0.60, STEEL_MED)
    g.box(0.15, 0.50, 0.48, 0.73, 0.54, 0.575, WHITE)
    for (let i = 0; i < 12; i++) g.set(7 + i, 26 - Math.min(i, 11 - i), 22, blue)
    return finish(g)
  })()

  // Fluted green street basket. Open mouth and a rolled rim above the ribs.
  const basket = (() => {
    const g = makeGrid(0.60, 1.0, 0.60, 4)
    const enamel = k(STEEL, hue(10, 6))
    g.cylY(0.30, 0.30, 0, 0.93, 0.255, IRON)
    for (let i = 0; i < 20; i++) {
      const a = Math.PI * i / 10
      const x = 0.30 + Math.cos(a) * 0.26, z = 0.30 + Math.sin(a) * 0.26
      g.box(x - 0.025, x + 0.025, 0.08, 0.90, z - 0.025, z + 0.025, enamel)
    }
    for (const y of [0.04, 0.73, 0.89]) g.cylY(0.30, 0.30, y, y + 0.07, 0.30, enamel)
    g.cylY(0.30, 0.30, 0.90, 0.95, 0.19, IRON)
    g.cylY(0.30, 0.30, 0.95, 1, 0.19, 0)
    return finish(g)
  })()

  // 15. Florist & Plant Store Stepped Sidewalk Greenery Stand (1.5 m x 1.3 m x 0.7 m, per=2)
  const floristStand = (() => {
    const g = makeGrid(1.5, 1.3, 0.7, 2)
    // Two-tier wooden bench shelf
    g.box(0.05, 1.45, 0.0, 0.42, 0.06, 0.64, CEDAR_DARK)
    g.box(0.05, 1.45, 0.42, 0.82, 0.06, 0.36, CEDAR)
    // Potted ferns & vibrant flowers on lower and upper tiers
    const pots: [number, number, number, number][] = [
      [0.24, 0.42, 0.50, FLOWER_CORAL], [0.58, 0.42, 0.50, FLOWER_SUN],
      [0.92, 0.42, 0.50, FLOWER_PINK], [1.26, 0.42, 0.50, FLOWER_VIOLET],
      [0.32, 0.82, 0.22, FLOWER_PINK], [0.75, 0.82, 0.22, FLOWER_CORAL],
      [1.18, 0.82, 0.22, FLOWER_SUN],
    ]
    for (const [px, py, pz, bloom] of pots) {
      g.cylY(px, pz, py, py + 0.18, 0.11, TERRACOTTA)
      g.cylY(px, pz, py + 0.16, py + 0.34, 0.14, LEAF_BRIGHT)
      g.cylY(px, pz, py + 0.30, py + 0.44, 0.10, bloom)
    }
    return finish(g)
  })()

  // 16. Bookstore Outdoor Book Cart / Display Rack (1.3 m x 1.15 m x 0.6 m, per=2)
  const bookCart = (() => {
    const g = makeGrid(1.3, 1.15, 0.6, 2)
    g.box(0.06, 1.24, 0.12, 1.08, 0.06, 0.54, CEDAR_DARK)
    g.box(0.10, 1.20, 0.18, 1.02, 0.14, 0.52, OAK)
    // Legs
    for (const lx of [0.08, 1.14]) {
      g.box(lx, lx + 0.08, 0.0, 0.16, 0.08, 0.16, IRON)
      g.box(lx, lx + 0.08, 0.0, 0.16, 0.44, 0.52, IRON)
    }
    // Two shelves packed with colorful books
    const colors = [APPLE_RED, k(PLASTER, hue(14, 5)), FLOWER_SUN, LEAF_DEEP, FLOWER_VIOLET, TERRACOTTA, CREAM, k(PLASTER, hue(12, 4))]
    for (const sy of [0.24, 0.66]) {
      g.box(0.08, 1.22, sy - 0.05, sy, 0.10, 0.54, CEDAR)
      for (let i = 0; i < 12; i++) {
        const bx = 0.12 + i * 0.088
        const bh = 0.24 + (i % 3) * 0.04
        g.box(bx, bx + 0.068, sy, sy + bh, 0.16, 0.50, colors[i % colors.length])
      }
    }
    return finish(g)
  })()

  // 17. Grocery / Corner Store Produce Crate Stand (1.55 m x 1.05 m x 0.7 m, per=2)
  const groceryCrates = (() => {
    const g = makeGrid(1.55, 1.05, 0.7, 2)
    const x0 = 0.06, x1 = 1.49, z0 = 0.06, z1 = 0.64, top = 0.94
    g.box(x0, x1, 0.0, 0.56, z0, z1, CEDAR_DARK)
    const crates: [number, number][] = [
      [0.10, ORANGE_FRUIT], [0.46, APPLE_RED], [0.82, TURF], [1.18, LEMON],
    ]
    for (const [cx, fruit] of crates) {
      g.box(cx, cx + 0.32, 0.56, 0.78, 0.10, 0.60, OAK)
      g.box(cx + 0.04, cx + 0.28, 0.70, top, 0.14, 0.54, fruit)
    }
    const asset = finish(g)
    return {
      ...asset,
      solid: {
        halfWidth: (g.c(x1) - g.c(x0)) * asset.cell / 2,
        halfDepth: (g.c(z1) - g.c(z0)) * asset.cell / 2,
        height: g.c(top) * asset.cell,
      },
    }
  })()

  // 18. Wrought-Iron Projecting Blade Sign Bracket (0.95 m along x, 0.25 m tall, 0.14 m deep, per=2)
  const bladeBracket = (() => {
    const g = makeGrid(0.95, 0.25, 0.14, 2)
    g.box(0.0, 0.08, 0.0, 0.24, 0.02, 0.12, IRON)
    g.box(0.06, 0.94, 0.16, 0.22, 0.04, 0.10, IRON)
    g.box(0.06, 0.34, 0.06, 0.12, 0.04, 0.10, IRON)
    return finish(g, [0, g.H / 2, g.D / 2])
  })()

  cachedKit = {
    bench,
    pavilion,
    archway,
    festoon,
    planter,
    littleLibrary,
    fountain,
    waterFountain,
    picnicTable,
    bollard,
    deckPad,
    marketStalls,
    cafePatios,
    aframe,
    postBox,
    basket,
    floristStand,
    bookCart,
    groceryCrates,
    bladeBracket,
  }
  return cachedKit
}
