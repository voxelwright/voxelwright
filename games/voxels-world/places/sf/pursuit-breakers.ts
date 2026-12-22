// Layer 3 San Francisco Pursuit Breakers (#1774):
// Authored destructible environment traps along high-speed SF chase corridors built on
// Phase 4 engine primitives: 4^3 Sparse Brick Volume (SBV) upper payloads pre-registered
// via `RegionHandle` for O(1) detach over tagged 20-40 cm (`2-4 cell`) swept breakaway
// support legs (`5-12%` tactile speed dip at 120-150 mph, 0.5-1.5 s drop onto cruisers).
//
// Units: 10 cm world cells (10 cells = 1 m) on SF frame `10n4250` (x east, y up, z south),
// except placement coordinates `atM` / `widthM` / `clearanceM` which are explicitly in metres.
// Zero DOM or WebGPU dependencies so headless Node + Wasm tests run this module directly.
import { boxes, type Edit } from '../../../../engine/page/edits.ts'
import type { StrikeCar } from '../../../../engine/page/street-api.ts'

/** World cells per metre (10 cm voxel grid). */
export const CELLS_PER_M = 10
/** Sparse Brick Volume brick edge length in cells (4^3 bricks = 40 cm). */
export const BRICK_CELLS = 4
/** Maximum cells per axis accepted by `bodies_region_register` (`engine/core/src/ffi/bodies.rs`). */
export const MAX_REGION_AXIS = 64
/** Maximum total cells per `RegionHandle` (`64^3` cap is `65_536` in `ffi/bodies.rs`). */
export const MAX_REGION_VOLUME = 65_536
/** World gravity in cells/s^2 (`engine/core/src/bodies/mod.rs`). */
export const GRAVITY_CELLS_S2 = 98.0
/** Initial downward velocity (cells/s) applied by Phase 4C `domino.rs` on breakaway detach. */
export const DETACH_VY_CELLS_S = -4.0
/** Typical police cruiser roof height above road surface in cells (1.5 m). */
export const CRUISER_ROOF_CELLS = 15
/** The tallest car on the street in cells (a bus is 33): a deck higher than this over the road touches none. */
const TALLEST_CAR_CELLS = 34
/** How far inside a car's ends and sides its roof is tested (cells). A cruiser's points are 16 along and 8 aside. */
const ROOF_INSET_LONG = 8.5
const ROOF_INSET_WIDE = 2
/** Legal minimum overhead carriageway clearance in metres (15 ft). */
export const MIN_OVERHEAD_CLEARANCE_M = 4.6
/** Minimum spacing between authored SF corridor traps in metres. */
export const MIN_TRAP_SPACING_M = 80
/** Allowed swept breakaway support leg thickness range in cells (20-40 cm). */
export const MIN_LEG_CELLS = 2
export const MAX_LEG_CELLS = 4
/** Allowed tactile speed dip fraction range (5-12%) matching `domino.rs`. */
export const MIN_SHEAR_DIP = 0.05
export const MAX_SHEAR_DIP = 0.12
/** Target drop timing window (seconds) behind the player's bumper onto pursuing cruisers. */
export const DROP_WINDOW_MIN_S = 0.5
export const DROP_WINDOW_MAX_S = 1.5
/** High-speed chase test envelope: 120-150 mph in cells/s (`1 mph = 4.4704 cells/s`). */
export const CHASE_SPEED_120_MPH_CELLS_S = 120 * 4.4704
export const CHASE_SPEED_150_MPH_CELLS_S = 150 * 4.4704

// Core material IDs (`engine/core/src/kinds.rs`).
const CONCRETE = 7
const BRICK = 8
const PLASTER = 9
const WOOD = 10
const STEEL = 12
const ROOFING = 14
const LAMP = 15

const grey = (step: number) => 1 + Math.max(0, Math.min(14, step))
const hue = (h: number, tone: number) => 16 + (((h % 24) + 24) % 24) * 10 + (tone % 10)
const kindOf = (material: number, colour: number) => material | (colour << 8)

export type PursuitBreakerKind =
  | 'scaffolding_arch'
  | 'giant_sign'
  | 'water_tower'
  | 'construction_gantry'

export const PURSUIT_BREAKER_KINDS: readonly PursuitBreakerKind[] = [
  'scaffolding_arch',
  'giant_sign',
  'water_tower',
  'construction_gantry',
]

export type SfChaseCorridor =
  | 'embarcadero'
  | 'market'
  | 'broadway'
  | 'van-ness'
  | 'soma'
  | 'marina'

export interface SfPursuitBreakerPlacement {
  readonly id: string
  readonly kind: PursuitBreakerKind
  readonly corridor: SfChaseCorridor
  readonly title: string
  readonly roadName: string
  /** Road centre point `[xM, zM]` in metres on SF frame `10n4250`. */
  readonly atM: readonly [number, number]
  /** Direction of pursuit travel, degrees clockwise from north (`0 = -Z, 90 = +X`). */
  readonly bearingDeg: number
  readonly lanes: number
  readonly widthM: number
  /** Clear height under the upper payload in metres (controls the 0.5-1.5 s drop window). */
  readonly clearanceM: number
  /** Tuned tactile speed dip fraction (`0.05..0.12`) when a car shears a breakaway support leg. */
  readonly shearDip: number
  /** Nominal settled rubble roadblock radius in cells for traffic/police rerouting. */
  readonly rubbleRadiusCells: number
  readonly tags: readonly string[]
}

/**
 * Curated high-speed San Francisco pursuit-breaker placements across six chase corridors.
 * Coordinates lie on surveyed SF arterials in frame `10n4250` (metres), matching
 * `free-roam-spots.ts` and `engine/sf/races/breakers.json`.
 */
export const SF_PURSUIT_BREAKERS: readonly SfPursuitBreakerPlacement[] = [
  {
    id: 'embarcadero-ferry-scaffolding',
    kind: 'scaffolding_arch',
    corridor: 'embarcadero',
    title: 'Pier 3 Renovation Scaffolding Arch',
    roadName: 'The Embarcadero',
    atM: [53117.2, 66398.0],
    bearingDeg: 325.1,
    lanes: 2,
    widthM: 10.5,
    clearanceM: 5.2,
    shearDip: 0.06,
    rubbleRadiusCells: 34,
    tags: ['high-speed', 'chase-corridor', 'waterfront', 'overhead'],
  },
  {
    id: 'embarcadero-piers-water-tower',
    kind: 'water_tower',
    corridor: 'embarcadero',
    title: 'Pier 27 Timber Water Tower',
    roadName: 'The Embarcadero',
    atM: [52878.4, 66059.1],
    bearingDeg: 324.2,
    lanes: 2,
    widthM: 11.2,
    clearanceM: 5.4,
    shearDip: 0.09,
    rubbleRadiusCells: 32,
    tags: ['high-speed', 'chase-corridor', 'waterfront', 'heavy'],
  },
  {
    id: 'embarcadero-brannan-gantry',
    kind: 'construction_gantry',
    corridor: 'embarcadero',
    title: 'South Piers Port Construction Gantry',
    roadName: 'The Embarcadero',
    atM: [53900.8, 67842.0],
    bearingDeg: 3.3,
    lanes: 2,
    widthM: 9.2,
    clearanceM: 4.8,
    shearDip: 0.11,
    rubbleRadiusCells: 38,
    tags: ['high-speed', 'chase-corridor', 'industrial', 'overhead'],
  },
  {
    id: 'market-ferry-gantry',
    kind: 'construction_gantry',
    corridor: 'market',
    title: 'Lower Market Transit Construction Gantry',
    roadName: 'Market Street',
    atM: [53160.3, 66935.6],
    bearingDeg: 44.6,
    lanes: 2,
    widthM: 10.4,
    clearanceM: 4.8,
    shearDip: 0.11,
    rubbleRadiusCells: 38,
    tags: ['high-speed', 'chase-corridor', 'downtown', 'overhead'],
  },
  {
    id: 'market-van-ness-sign',
    kind: 'giant_sign',
    corridor: 'market',
    title: 'Market & Van Ness Neon Marquee Sign',
    roadName: 'Market Street',
    atM: [51171.4, 68950.9],
    bearingDeg: 45.5,
    lanes: 2,
    widthM: 9.8,
    clearanceM: 6.0,
    shearDip: 0.07,
    rubbleRadiusCells: 30,
    tags: ['high-speed', 'chase-corridor', 'neon', 'sign'],
  },
  {
    id: 'broadway-kearny-sign',
    kind: 'giant_sign',
    corridor: 'broadway',
    title: 'Broadway Strip Giant Neon Sign',
    roadName: 'Broadway',
    atM: [52286.7, 66437.0],
    bearingDeg: 80.5,
    lanes: 2,
    widthM: 14.0,
    clearanceM: 6.0,
    shearDip: 0.07,
    rubbleRadiusCells: 32,
    tags: ['high-speed', 'chase-corridor', 'neon', 'sign'],
  },
  {
    id: 'columbus-north-beach-scaffolding',
    kind: 'scaffolding_arch',
    corridor: 'broadway',
    title: 'Columbus Avenue Facade Scaffolding Arch',
    roadName: 'Columbus Avenue',
    atM: [51902.3, 66153.5],
    bearingDeg: 310.7,
    lanes: 2,
    widthM: 9.6,
    clearanceM: 5.2,
    shearDip: 0.06,
    rubbleRadiusCells: 34,
    tags: ['high-speed', 'chase-corridor', 'north-beach', 'overhead'],
  },
  {
    id: 'van-ness-civic-gantry',
    kind: 'construction_gantry',
    corridor: 'van-ness',
    title: 'Van Ness Corridor Overhead Steel Gantry',
    roadName: 'Van Ness Avenue',
    atM: [51015.7, 68270.3],
    bearingDeg: 170.7,
    lanes: 2,
    widthM: 12.6,
    clearanceM: 4.8,
    shearDip: 0.11,
    rubbleRadiusCells: 38,
    tags: ['high-speed', 'chase-corridor', 'arterial', 'overhead'],
  },
  {
    id: 'civic-plaza-scaffolding',
    kind: 'scaffolding_arch',
    corridor: 'van-ness',
    title: 'Civic Center Timber & Steel Scaffolding Arch',
    roadName: 'Polk Street',
    atM: [51188.7, 68364.2],
    bearingDeg: 350.5,
    lanes: 1,
    widthM: 9.4,
    clearanceM: 5.2,
    shearDip: 0.06,
    rubbleRadiusCells: 34,
    tags: ['high-speed', 'chase-corridor', 'civic', 'overhead'],
  },
  {
    id: 'soma-folsom-water-tower',
    kind: 'water_tower',
    corridor: 'soma',
    title: 'Folsom Street Rooftop-Edge Water Tower',
    roadName: 'Folsom Street',
    atM: [52513.8, 68414.4],
    bearingDeg: 44.7,
    lanes: 3,
    widthM: 9.8,
    clearanceM: 5.4,
    shearDip: 0.09,
    rubbleRadiusCells: 32,
    tags: ['high-speed', 'chase-corridor', 'soma', 'heavy'],
  },
  {
    id: 'soma-third-water-tower',
    kind: 'water_tower',
    corridor: 'soma',
    title: 'Third Street Industrial Water Tower',
    roadName: '3rd Street',
    atM: [53726.7, 68998.4],
    bearingDeg: 192.0,
    lanes: 3,
    widthM: 10.6,
    clearanceM: 5.4,
    shearDip: 0.09,
    rubbleRadiusCells: 32,
    tags: ['high-speed', 'chase-corridor', 'industrial', 'heavy'],
  },
  {
    id: 'marina-boulevard-sign',
    kind: 'giant_sign',
    corridor: 'marina',
    title: 'Marina Boulevard Waterfront Giant Sign',
    roadName: 'Marina Boulevard',
    atM: [49203.9, 65566.3],
    bearingDeg: 260.5,
    lanes: 2,
    widthM: 10.2,
    clearanceM: 6.0,
    shearDip: 0.07,
    rubbleRadiusCells: 30,
    tags: ['high-speed', 'chase-corridor', 'marina', 'sign'],
  },
]

export interface BreakawaySupportSpec {
  /** Inclusive low corner `[x0, y0, z0]` in 10 cm world cells. */
  readonly lo: readonly [number, number, number]
  /** Exclusive high corner `[x1, y1, z1]` in 10 cm world cells. */
  readonly hi: readonly [number, number, number]
  /** Material kind stamped into static `Ground` for this breakaway column. */
  readonly kind: number
  /** Band material kind (steel collar / safety stripe) every ~1.6 m vertically. */
  readonly bandKind: number
  /** Tuned tactile speed dip fraction (`0.05..0.12`). */
  readonly shearDip: number
}

export interface TrapRegionSpec {
  /** Multi-material voxel payload laid out `x + sx * (z + sz * y)` matching `Body::new`. */
  readonly cells: Int32Array
  /** Brick-aligned `[sx, sy, sz]` dimensions (each a multiple of 4, `<= 64`, volume `<= 65536`). */
  readonly size: readonly [number, number, number]
  /** World-cell low corner `[ox, oy, oz]`. */
  readonly low: readonly [number, number, number]
  /** Brickmap pool root (`0` for runtime-stamped Layer 3 set pieces; non-zero if pre-baked). */
  readonly poolRoot: number
  /** Brickmap LOD (`0` = L0 10 cm). */
  readonly lod: number
  /** Local Y inside the payload where the solid overhead deck/sign/tank begins (above the open carriageway portal). */
  readonly deckLocalY: number
  /** Count of filled (non-air) cells in the payload. */
  readonly filledCells: number
}

export interface TrapStamp {
  readonly placement: SfPursuitBreakerPlacement
  readonly groundY: number
  /** World travel direction unit vector `[ax, az]` derived from `bearingDeg`. */
  readonly forward: readonly [number, number]
  /** Combined static `Edit` (`boxes`) stamping both breakaway legs and upper `4^3` SBV payload. */
  readonly staticEdit: Edit
  /** Raw `Edit::Boxes` payload `[x0, x1, y0, y1, z0, z1, kind, ...]` (for direct Wasm/Node stamping). */
  readonly rawBoxes: Int32Array
  /** Upper `4^3` SBV payload spec for `bodies_region_register` / `moverBridge.registerRegion`. */
  readonly region: TrapRegionSpec
  /** Tagged `20-40 cm` (`2-4 cell`) breakaway support legs under the upper payload. */
  readonly supports: readonly BreakawaySupportSpec[]
  /** Predicted drop timing from leg shear under `GRAVITY_CELLS_S2` and `DETACH_VY_CELLS_S`. */
  readonly dropTiming: DropTiming
}

export interface DropTiming {
  /** Seconds from leg shear until payload underside reaches cruiser roof (`CRUISER_ROOF_CELLS`). */
  readonly roofHitSec: number
  /** Seconds from leg shear until payload underside strikes the road surface (`y = groundY`). */
  readonly roadHitSec: number
}

/**
 * Computes exact vertical drop time (seconds) from leg shear until the descending payload
 * reaches cruiser roof height and road level under `G = 98 cells/s^2`, `vy0 = -4 cells/s`.
 */
export function predictDropTiming(clearanceCells: number): DropTiming {
  const solveFall = (dropDist: number): number => {
    if (dropDist <= 0) return 0
    // 0.5 * g * t^2 + v0 * t - d = 0  (v0 = -DETACH_VY_CELLS_S > 0 downward)
    const v0 = -DETACH_VY_CELLS_S
    const a = 0.5 * GRAVITY_CELLS_S2
    return (-v0 + Math.sqrt(v0 * v0 + 4 * a * dropDist)) / (2 * a)
  }
  return {
    roofHitSec: solveFall(Math.max(0, clearanceCells - CRUISER_ROOF_CELLS)),
    roadHitSec: solveFall(Math.max(0, clearanceCells)),
  }
}

/** Aligns an integer dimension up to the nearest `4`-cell brick multiple, clamped to `[4, 64]`. */
const alignBrickUp = (n: number): number =>
  Math.max(BRICK_CELLS, Math.min(MAX_REGION_AXIS, Math.ceil(n / BRICK_CELLS) * BRICK_CELLS))

/** Aligns a world cell coordinate down to a `4`-cell brick boundary. */
const alignBrickFloor = (v: number): number => Math.floor(v / BRICK_CELLS) * BRICK_CELLS

/** Height of the lower tagged breakaway support base legs in cells (2.0 m, bumper-to-roof shear zone). */
export const BREAKAWAY_LEG_HEIGHT_CELLS = 20

interface LocalVoxelRecipe {
  /** Unrotated local `4^3` SBV payload size `[along, up, across]` in 10 cm cells (multiples of 4, `<= 64`). */
  readonly size: readonly [number, number, number]
  /** Local Y inside the payload where the overhead carriageway deck/sign/tank begins (`>= clearance - BREAKAWAY_LEG_HEIGHT_CELLS`). */
  readonly deckLocalY: number
  /** Local breakaway base leg offsets `[alongOffset, acrossOffset, thicknessCells]` relative to payload centre. */
  readonly legs: readonly { readonly along: number; readonly across: number; readonly thick: number }[]
  readonly legKind: number
  readonly bandKind: number
  /** Populates local `(lx, ly, lz)` in `[0..along) x [0..up) x [0..across)`. */
  sample(lx: number, ly: number, lz: number, dims: readonly [number, number, number]): number
}

const STEEL_DARK = kindOf(STEEL, grey(11))
const STEEL_MID = kindOf(STEEL, grey(6))
const STEEL_GALV = kindOf(STEEL, grey(4))
const WOOD_TIMBER = kindOf(WOOD, hue(2, 8))
const WOOD_PLANK = kindOf(WOOD, hue(3, 7))
const WOOD_CEDAR = kindOf(WOOD, hue(1, 8))
const WOOD_CRATE = kindOf(WOOD, hue(4, 7))
const CONCRETE_BLOCK = kindOf(CONCRETE, grey(5))
const BRICK_PALLET = kindOf(BRICK, hue(0, 8))
const PLASTER_MARQUEE = kindOf(PLASTER, hue(22, 2))
const PLASTER_YELLOW = kindOf(PLASTER, hue(4, 4))
const PLASTER_BLACK = kindOf(PLASTER, grey(13))
const ROOF_SLATE = kindOf(ROOFING, grey(10))
const LAMP_AMBER = kindOf(LAMP, hue(4, 4))
const LAMP_CYAN = kindOf(LAMP, hue(12, 4))
const LAMP_RED = kindOf(LAMP, hue(0, 4))

/** Helper: returns true if `(a, c)` lies inside one of the recipe's upper leg columns above the 2 m shear joint. */
function inUpperLeg(
  a: number,
  c: number,
  sx: number,
  sz: number,
  legs: readonly { readonly along: number; readonly across: number; readonly thick: number }[],
): boolean {
  const midA = Math.floor(sx / 2)
  const midC = Math.floor(sz / 2)
  for (let i = 0; i < legs.length; i++) {
    const leg = legs[i]
    const halfLo = Math.floor(leg.thick / 2)
    const a0 = midA + leg.along - halfLo
    const c0 = midC + leg.across - halfLo
    if (a >= a0 && a < a0 + leg.thick && c >= c0 && c < c0 + leg.thick) return true
  }
  return false
}

const RECIPES: Readonly<Record<PursuitBreakerKind, LocalVoxelRecipe>> = {
  scaffolding_arch: {
    size: [20, 48, 44],
    deckLocalY: 28,
    legs: [
      { along: 0, across: -19, thick: 3 },
      { along: 0, across: 19, thick: 3 },
    ],
    legKind: WOOD_TIMBER,
    bandKind: STEEL_MID,
    sample(x, y, z, [sx, sy, sz]) {
      const deckY = 28
      // Upper leg posts integrated into the detached 4^3 SBV (`y = 0..deckY-1`, world 2.0..4.8 m)
      if (y < deckY) {
        if (inUpperLeg(x, z, sx, sz, RECIPES.scaffolding_arch.legs)) {
          return y % 12 >= 10 ? STEEL_MID : WOOD_TIMBER
        }
        return 0
      }
      const ly = y - deckY // 0..19
      const edgeX = x <= 1 || x >= sx - 2
      const edgeZ = z <= 1 || z >= sz - 2
      if (ly <= 1) {
        return edgeX || edgeZ || z % 6 < 2 ? STEEL_MID : 0
      }
      if (ly < 8) {
        if (edgeX) {
          if (z % 8 < 2) return STEEL_MID
          const diag = (z % 8) - (ly - 1)
          if (Math.abs(diag) <= 1) return STEEL_GALV
        }
        return 0
      }
      // Plank catwalk deck (ly 8..10)
      if (ly <= 10) {
        if (x === 0 && (z === 4 || z === sz - 5)) return LAMP_AMBER
        return x % 3 === 0 ? WOOD_TIMBER : WOOD_PLANK
      }
      // Guardrails + stacked brick pallets & timber crates on the deck (ly 11..19)
      if (edgeX && (ly === 14 || ly === 15 || z % 10 < 2) && ly <= 15) return STEEL_GALV
      if (x >= 4 && x <= sx - 5) {
        if (ly <= 18 && ((z >= 8 && z <= 18) || (z >= sz - 19 && z <= sz - 9))) {
          return ly <= 14 ? BRICK_PALLET : WOOD_CRATE
        }
        if (ly <= 16 && z >= 20 && z <= sz - 21) return WOOD_CRATE
      }
      return 0
    },
  },

  giant_sign: {
    size: [16, 52, 44],
    deckLocalY: 28,
    legs: [
      { along: 0, across: -16, thick: 3 },
      { along: 0, across: 16, thick: 3 },
    ],
    legKind: WOOD_TIMBER,
    bandKind: STEEL_DARK,
    sample(x, y, z, [sx, sy, sz]) {
      const deckY = 28
      if (y < deckY) {
        if (inUpperLeg(x, z, sx, sz, RECIPES.giant_sign.legs)) {
          return y % 14 >= 12 ? STEEL_DARK : WOOD_TIMBER
        }
        return 0
      }
      const ly = y - deckY // 0..23
      const lsy = sy - deckY
      // Heavy steel mounting cradle along the base (ly 0..3)
      if (ly <= 3) {
        if (x >= 3 && x <= sx - 4 && (ly <= 1 || z % 8 < 2)) return STEEL_DARK
        return 0
      }
      // Sign cabinet body (x 3..sx-4, ly 4..lsy-1)
      if (x < 3 || x > sx - 4) return 0
      const frame = ly === 4 || ly === lsy - 1 || z <= 1 || z >= sz - 2
      if (frame) {
        if ((x === 3 || x === sx - 4) && (ly === 4 || ly === lsy - 1 || z === 0 || z === sz - 1)) {
          return (z + ly) % 4 < 2 ? LAMP_AMBER : STEEL_DARK
        }
        return STEEL_DARK
      }
      if (x === 3 || x === sx - 4) {
        const innerBand = ly === 6 || ly === lsy - 3 || z === 3 || z === sz - 4
        if (innerBand) return LAMP_CYAN
        const inText = ly >= 9 && ly <= lsy - 6 && z >= 7 && z <= sz - 8
        if (inText) {
          const cell = (z - 7) % 6
          const stroke = cell <= 1 || ly === 9 || ly === Math.floor((lsy + 3) / 2) || (cell === 3 && ly >= 13)
          if (stroke) return ((z - 7) / 6) % 2 < 1 ? LAMP_RED : LAMP_AMBER
        }
        return PLASTER_MARQUEE
      }
      if (x === Math.floor(sx / 2) || ly % 6 === 0 || z % 10 === 0) return STEEL_MID
      return PLASTER_MARQUEE
    },
  },

  water_tower: {
    size: [28, 60, 28],
    deckLocalY: 28,
    legs: [
      { along: 0, across: -10, thick: 3 },
      { along: 0, across: 10, thick: 3 },
    ],
    legKind: WOOD_TIMBER,
    bandKind: STEEL_DARK,
    sample(x, y, z, [sx, sy, sz]) {
      const deckY = 28
      if (y < deckY) {
        // Symmetric roadside portal trestle columns above the 2 m shear joint (`y = 0..deckY-1`),
        // plus high timber knee-braces (`y >= 22`) flaring into the tank platform so the heavy
        // cedar barrel tips cleanly onto the carriageway in 0.5-1.5 s from either chase direction.
        if (inUpperLeg(x, z, sx, sz, RECIPES.water_tower.legs)) {
          return y % 12 >= 10 ? STEEL_DARK : WOOD_TIMBER
        }
        if (y >= 22 && Math.abs(x - (sx - 1) * 0.5) <= 9.5 && Math.abs(z - (sz - 1) * 0.5) >= 8.5 && Math.abs(z - (sz - 1) * 0.5) <= 11.5) {
          return y >= 26 ? STEEL_DARK : WOOD_TIMBER
        }
        return 0
      }
      const ly = y - deckY // 0..31
      const lsy = sy - deckY
      const cx = (sx - 1) * 0.5
      const cz = (sz - 1) * 0.5
      const dx = x - cx
      const dz = z - cz
      const r = Math.hypot(dx, dz)
      if (ly <= 3) {
        if (Math.abs(dx) <= 12.5 && Math.abs(dz) <= 12.5) {
          if (ly <= 1) return (Math.abs(dx) > 9.5 || Math.abs(dz) > 9.5 || x % 6 === 0 || z % 6 === 0) ? STEEL_DARK : WOOD_TIMBER
          return WOOD_PLANK
        }
        return 0
      }
      if (ly <= 23) {
        const tankR = 11.5
        if (r > tankR) return 0
        if (ly >= 6 && ly <= 21 && r < tankR - 2.6) return 0
        if (r >= tankR - 1.2 && (ly === 6 || ly === 11 || ly === 16 || ly === 21)) return STEEL_DARK
        return (Math.floor(Math.atan2(dz, dx) * 8) & 1) === 0 ? WOOD_CEDAR : WOOD_TIMBER
      }
      const frac = (ly - 24) / Math.max(1, lsy - 25)
      const capR = 12.2 * (1 - frac * 0.88)
      if (r <= capR && (r >= capR - 2.2 || ly >= lsy - 2)) return ROOF_SLATE
      return 0
    },
  },

  construction_gantry: {
    size: [20, 48, 48],
    deckLocalY: 28,
    legs: [
      { along: 0, across: -21, thick: 3 },
      { along: 0, across: 21, thick: 3 },
    ],
    legKind: STEEL_DARK,
    bandKind: PLASTER_YELLOW,
    sample(x, y, z, [sx, sy, sz]) {
      const deckY = 28
      if (y < deckY) {
        if (inUpperLeg(x, z, sx, sz, RECIPES.construction_gantry.legs)) {
          return y % 12 >= 10 ? PLASTER_YELLOW : STEEL_DARK
        }
        return 0
      }
      const ly = y - deckY // 0..19
      const edgeX = x <= 1 || x >= sx - 2
      if (ly <= 2) {
        return edgeX || z % 6 < 2 ? STEEL_DARK : CONCRETE_BLOCK
      }
      if (ly <= 9) {
        if (edgeX) {
          if (ly >= 3 && ly <= 6) {
            return ((z + ly) % 8) < 4 ? PLASTER_YELLOW : PLASTER_BLACK
          }
          return STEEL_MID
        }
        if (ly === 9) return STEEL_MID
        if (z % 8 < 2) return STEEL_DARK
        return 0
      }
      if (ly <= 17 && x >= 3 && x <= sx - 4 && z >= 4 && z <= sz - 5) {
        if (z % 12 < 10) return CONCRETE_BLOCK
        return 0
      }
      if (ly >= 18 && edgeX && (z === 4 || z === Math.floor(sz / 2) || z === sz - 5)) {
        return LAMP_AMBER
      }
      return 0
    },
  },
}

/**
 * Compresses a 3D cell grid `[sx, sy, sz]` at `low` into minimal X-run `Edit::Boxes` tuples
 * `[x0, x1, y0, y1, z0, z1, kind]` so static `Ground` matches `RegionHandle` bit-for-bit.
 */
function gridToBoxes(
  cells: Int32Array,
  size: readonly [number, number, number],
  low: readonly [number, number, number],
  out: number[],
): void {
  const [sx, sy, sz] = size
  const [ox, oy, oz] = low
  const layer = sx * sz
  for (let y = 0; y < sy; y++) {
    const yOff = y * layer
    for (let z = 0; z < sz; z++) {
      const row = yOff + z * sx
      let x = 0
      while (x < sx) {
        const k = cells[row + x]
        if (k === 0) { x++; continue }
        let x1 = x + 1
        while (x1 < sx && cells[row + x1] === k) x1++
        out.push(ox + x, ox + x1, oy + y, oy + y + 1, oz + z, oz + z + 1, k)
        x = x1
      }
    }
  }
}

/**
 * Stamps a breakaway support column `[lo, hi)` into `Edit::Boxes` tuples with alternating
 * visibility/collar bands every 16 cells (1.6 m) so legs read clearly at high speed.
 */
function supportToBoxes(sup: BreakawaySupportSpec, out: number[]): void {
  const [x0, y0, z0] = sup.lo
  const [x1, y1, z1] = sup.hi
  for (let base = y0; base < y1; base += 16) {
    const bandStart = Math.min(y1, base + 12)
    if (bandStart > base) out.push(x0, x1, base, bandStart, z0, z1, sup.kind)
    const bandEnd = Math.min(y1, base + 14)
    if (bandEnd > bandStart) out.push(x0, x1, bandStart, bandEnd, z0, z1, sup.bandKind)
    const topEnd = Math.min(y1, base + 16)
    if (topEnd > bandEnd) out.push(x0, x1, bandEnd, topEnd, z0, z1, sup.kind)
  }
}

/**
 * Builds the world-space `4^3` SBV payload, `20-40 cm` breakaway support legs, and matching
 * static `Edit` for a San Francisco pursuit-breaker placement at surveyed `groundY` (cells).
 *
 * Orientation rotates each set piece into a `4`-brick-aligned world box (`<= 64` cells/axis,
 * `<= 65,536` total volume) snapped to the road's dominant axis (0/90/180/270 deg) so every
 * leg and payload voxel aligns cleanly to `4^3` brick boundaries with zero diagonal gaps.
 */
export function buildTrapStamp(
  placement: SfPursuitBreakerPlacement,
  groundY: number,
  poolRoot = 0,
): TrapStamp {
  const recipe = RECIPES[placement.kind]
  const rad = (placement.bearingDeg * Math.PI) / 180
  // Bearing clockwise from north (-Z): forward = (sin, -cos), right = (cos, sin).
  const fx = Math.sin(rad)
  const fz = -Math.cos(rad)

  // Snap to road's dominant world axis (`alongX` vs `alongZ`) so brick-aligned 4^3 payload
  // and 2-4 cell breakaway support legs stay crisp, gap-free, and within the 64-cell axis cap.
  const alongX = Math.abs(fx) >= Math.abs(fz)
  const [lAlong, lUp, lAcross] = recipe.size
  const sx = alignBrickUp(alongX ? lAlong : lAcross)
  const sy = alignBrickUp(lUp)
  const sz = alignBrickUp(alongX ? lAcross : lAlong)

  const cx = Math.round(placement.atM[0] * CELLS_PER_M)
  const cz = Math.round(placement.atM[1] * CELLS_PER_M)
  const gY = Math.round(groundY)
  const clearanceCells = Math.max(
    Math.round(MIN_OVERHEAD_CLEARANCE_M * CELLS_PER_M),
    Math.round(placement.clearanceM * CELLS_PER_M),
  )
  // Lower breakaway base columns span `gY .. gY + legTopY` (`>= 2.0 m`, full car-bumper shear height)
  // while the upper leg haunches + heavy overhead deck (`deckLocalY..sy`) form one `4^3` SBV `RegionHandle`
  // so shearing a single base leg drops the entire overhead structure cleanly onto the road in 0.5-1.5 s!
  const legTopY = Math.max(BREAKAWAY_LEG_HEIGHT_CELLS, clearanceCells - recipe.deckLocalY)

  const ox = alignBrickFloor(cx - Math.floor(sx / 2))
  const oy = gY + legTopY
  const oz = alignBrickFloor(cz - Math.floor(sz / 2))

  const cells = new Int32Array(sx * sy * sz)
  const layer = sx * sz
  let filledCells = 0

  for (let y = 0; y < lUp; y++) {
    const yOff = y * layer
    for (let a = 0; a < lAlong; a++) {
      for (let c = 0; c < lAcross; c++) {
        const k = recipe.sample(a, y, c, recipe.size)
        if (k === 0) continue
        const wx = alongX ? a : c
        const wz = alongX ? c : a
        if (wx < 0 || wx >= sx || wz < 0 || wz >= sz) continue
        cells[yOff + wz * sx + wx] = k
        filledCells++
      }
    }
  }

  // Center of the brick-aligned payload box in world cells
  const midX = ox + Math.floor(sx / 2)
  const midZ = oz + Math.floor(sz / 2)

  // Construct tagged 20-40 cm (`2-4 cell`) breakaway support legs reaching from `gY` right up to `oy`.
  const supports: BreakawaySupportSpec[] = recipe.legs.map((leg) => {
    const thick = Math.max(MIN_LEG_CELLS, Math.min(MAX_LEG_CELLS, leg.thick))
    const halfLo = Math.floor(thick / 2)
    const lx = midX + (alongX ? leg.along : leg.across) - halfLo
    const lz = midZ + (alongX ? leg.across : leg.along) - halfLo
    return {
      lo: [lx, gY, lz] as const,
      hi: [lx + thick, oy, lz + thick] as const,
      kind: recipe.legKind,
      bandKind: recipe.bandKind,
      shearDip: Math.max(MIN_SHEAR_DIP, Math.min(MAX_SHEAR_DIP, placement.shearDip)),
    }
  })

  // Emit static boxes for BOTH breakaway legs AND upper payload so pre-impact static Ground
  // matches the registered RegionHandle cells 1-to-1.
  const boxList: number[] = []
  for (const sup of supports) supportToBoxes(sup, boxList)
  gridToBoxes(cells, [sx, sy, sz], [ox, oy, oz], boxList)

  const rawBoxes = Int32Array.from(boxList)
  let minX = ox, minY = gY, minZ = oz
  let maxX = ox + sx, maxY = oy + sy, maxZ = oz + sz
  for (const sup of supports) {
    if (sup.lo[0] < minX) minX = sup.lo[0]
    if (sup.lo[1] < minY) minY = sup.lo[1]
    if (sup.lo[2] < minZ) minZ = sup.lo[2]
    if (sup.hi[0] > maxX) maxX = sup.hi[0]
    if (sup.hi[1] > maxY) maxY = sup.hi[1]
    if (sup.hi[2] > maxZ) maxZ = sup.hi[2]
  }
  const worldBox: [number, number, number, number, number, number] = [minX, minY, minZ, maxX, maxY, maxZ]
  const staticEdit = boxes(rawBoxes, worldBox)

  return {
    placement,
    groundY: gY,
    forward: [fx, fz],
    staticEdit,
    rawBoxes,
    region: {
      cells,
      size: [sx, sy, sz],
      low: [ox, oy, oz],
      poolRoot,
      lod: 0,
      deckLocalY: recipe.deckLocalY,
      filledCells,
    },
    supports,
    dropTiming: predictDropTiming(clearanceCells),
  }
}

export interface ValidationResult {
  readonly ok: boolean
  readonly problems: readonly string[]
}

/**
 * Validates the authored SF pursuit-breaker catalog:
 * - all 4 archetypes present (`scaffolding_arch`, `giant_sign`, `water_tower`, `construction_gantry`)
 * - unique IDs, valid SF `10n4250` bounds, minimum 80 m spacing
 * - valid `4^3` brick-aligned payload bounds (`<= 64`/axis, `<= 65536` volume, non-empty)
 * - breakaway support leg thickness strictly `2-4 cells` (`20-40 cm`) and `shearDip` in `5-12%`
 * - predicted drop timing strictly inside `0.5-1.5 s` behind the bumper
 */
export function validateSfPursuitBreakers(
  placements: readonly SfPursuitBreakerPlacement[] = SF_PURSUIT_BREAKERS,
): ValidationResult {
  const problems: string[] = []
  const ids = new Set<string>()
  const seenKinds = new Set<PursuitBreakerKind>()

  // SF frame `10n4250` bounding box (metres): covers Ocean Beach to Embarcadero, Presidio to Bayshore.
  const MIN_X_M = 42_000, MAX_X_M = 57_000
  const MIN_Z_M = 64_000, MAX_Z_M = 77_000

  for (const p of placements) {
    if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(p.id)) problems.push(`${p.id}: invalid id format`)
    if (ids.has(p.id)) problems.push(`${p.id}: duplicate id`)
    ids.add(p.id)
    seenKinds.add(p.kind)

    const [xM, zM] = p.atM
    if (!Number.isFinite(xM) || !Number.isFinite(zM) || xM < MIN_X_M || xM > MAX_X_M || zM < MIN_Z_M || zM > MAX_Z_M) {
      problems.push(`${p.id}: coordinates (${xM}, ${zM}) outside SF frame 10n4250 bounds`)
    }
    if (!Number.isFinite(p.bearingDeg) || p.bearingDeg < 0 || p.bearingDeg >= 360) {
      problems.push(`${p.id}: bearingDeg ${p.bearingDeg} must be in [0, 360)`)
    }
    if (p.clearanceM < MIN_OVERHEAD_CLEARANCE_M) {
      problems.push(`${p.id}: clearanceM ${p.clearanceM} < ${MIN_OVERHEAD_CLEARANCE_M} m`)
    }
    if (p.shearDip < MIN_SHEAR_DIP || p.shearDip > MAX_SHEAR_DIP) {
      problems.push(`${p.id}: shearDip ${p.shearDip} outside [${MIN_SHEAR_DIP}, ${MAX_SHEAR_DIP}]`)
    }

    const stamp = buildTrapStamp(p, 100)
    const [sx, sy, sz] = stamp.region.size
    if (sx % BRICK_CELLS !== 0 || sy % BRICK_CELLS !== 0 || sz % BRICK_CELLS !== 0) {
      problems.push(`${p.id}: region size [${sx},${sy},${sz}] not 4^3 brick-aligned`)
    }
    if (sx > MAX_REGION_AXIS || sy > MAX_REGION_AXIS || sz > MAX_REGION_AXIS) {
      problems.push(`${p.id}: region size [${sx},${sy},${sz}] exceeds ${MAX_REGION_AXIS} cell axis limit`)
    }
    if (sx * sy * sz > MAX_REGION_VOLUME) {
      problems.push(`${p.id}: region volume ${sx * sy * sz} exceeds ${MAX_REGION_VOLUME}`)
    }
    if (stamp.region.filledCells < 200) {
      problems.push(`${p.id}: payload has too few filled cells (${stamp.region.filledCells})`)
    }
    if (stamp.supports.length < 2) {
      problems.push(`${p.id}: needs at least 2 tagged breakaway support legs`)
    }
    for (let li = 0; li < stamp.supports.length; li++) {
      const s = stamp.supports[li]
      const tx = s.hi[0] - s.lo[0]
      const tz = s.hi[2] - s.lo[2]
      if (tx < MIN_LEG_CELLS || tx > MAX_LEG_CELLS || tz < MIN_LEG_CELLS || tz > MAX_LEG_CELLS) {
        problems.push(`${p.id}: leg ${li} thickness ${tx}x${tz} outside ${MIN_LEG_CELLS}..${MAX_LEG_CELLS} cells (20-40 cm)`)
      }
      if (s.hi[1] !== stamp.region.low[1]) {
        problems.push(`${p.id}: leg ${li} top ${s.hi[1]} does not meet payload base ${stamp.region.low[1]}`)
      }
    }
    if (stamp.dropTiming.roofHitSec < DROP_WINDOW_MIN_S || stamp.dropTiming.roofHitSec > DROP_WINDOW_MAX_S) {
      problems.push(`${p.id}: roofHitSec ${stamp.dropTiming.roofHitSec.toFixed(2)}s outside ${DROP_WINDOW_MIN_S}-${DROP_WINDOW_MAX_S}s`)
    }
    if (stamp.dropTiming.roadHitSec < DROP_WINDOW_MIN_S || stamp.dropTiming.roadHitSec > DROP_WINDOW_MAX_S) {
      problems.push(`${p.id}: roadHitSec ${stamp.dropTiming.roadHitSec.toFixed(2)}s outside ${DROP_WINDOW_MIN_S}-${DROP_WINDOW_MAX_S}s`)
    }
  }

  for (const kind of PURSUIT_BREAKER_KINDS) {
    if (!seenKinds.has(kind)) problems.push(`missing required pursuit-breaker archetype: ${kind}`)
  }

  for (let i = 0; i < placements.length; i++) {
    for (let j = i + 1; j < placements.length; j++) {
      const d = Math.hypot(
        placements[i].atM[0] - placements[j].atM[0],
        placements[i].atM[1] - placements[j].atM[1],
      )
      if (d < MIN_TRAP_SPACING_M) {
        problems.push(`${placements[i].id} and ${placements[j].id} are ${d.toFixed(1)} m apart (< ${MIN_TRAP_SPACING_M} m)`)
      }
    }
  }

  return { ok: problems.length === 0, problems }
}

// ── Runtime Trap Lifecycle & Cruiser Impact Controller ──────────────────────────────────────────────────────────

export type TrapLifecycleState = 'unarmed' | 'arming' | 'armed' | 'falling' | 'settling' | 'settled' | 'failed'

export interface ActiveTrapRecord {
  readonly placement: SfPursuitBreakerPlacement
  state: TrapLifecycleState
  stamp: TrapStamp | null
  staticEditSeq: number
  regionHandle: number
  supportIds: number[]
  detachedBodyId: number
  triggeredAt: number
  settlingSince: number
  settledAt: number
  /** True once a confirmed rubble roadblock has been emitted for this trap in the current epoch. */
  roadblockEmitted: boolean
  /** World-space broadphase AABB `[minX, minY, minZ, maxX, maxY, maxZ]` of the last observed solid overhead deck. */
  fallBox: [number, number, number, number, number, number]
  /** Exact last observed SBV/Piece world COM position (cells) for local-space OBB cruiser contact checks. */
  fallPos: [number, number, number]
  /** Exact last observed unit quaternion `[qx, qy, qz, qw]` for local-space OBB cruiser contact checks. */
  fallQuat: [number, number, number, number]
  /** Exact last observed local brick-grid origin `[ox, oy, oz]` relative to COM. */
  fallLocalOrigin: [number, number, number]
  /** Exact last observed local brick-grid extents `[ex, ey, ez]`. */
  fallExtents: [number, number, number]
  /** Where the deck was, and when (`simTime`), since it last moved: position, then quaternion. */
  readonly restPose: [number, number, number, number, number, number, number]
  restSince: number
  /** Where it was reported as a roadblock while its body is still awake (cells), null once that body is gone. If it moves off, the roadblock goes with it. */
  restsAt: readonly [number, number, number] | null
  /** Highest impact tier already applied to each car during this fall (`deflected` may upgrade to `crushed`). */
  readonly struckCars: Map<number, 'deflected' | 'crushed'>
}

export interface ObservedSbvPose {
  readonly bodyId: number
  readonly regionHandle: number
  readonly posCells: readonly [number, number, number]
  readonly extentsCells: readonly [number, number, number]
  /** Unit quaternion `[x, y, z, w]` rotating local brick coordinates into world space. */
  readonly quat?: readonly [number, number, number, number]
  /** Local brick-grid origin `[ox, oy, oz]` in cells relative to body COM (`posCells`). */
  readonly localOrigin?: readonly [number, number, number]
}

const IDENTITY_QUAT: readonly [number, number, number, number] = [0, 0, 0, 1]

/**
 * Computes the exact oriented world-space AABB of the solid overhead deck sub-box
 * (`[ox, ox + ex] x [oy + deckLocalY, oy + ey] x [oz, oz + ez]`) in zero allocations,
 * excluding the open air portal beneath the deck so center-lane cruisers are never
 * falsely crushed while the overhead structure is still metres above their roof.
 */
export function writeOrientedDeckAabb(
  posCells: readonly [number, number, number],
  quat: readonly [number, number, number, number],
  localOrigin: readonly [number, number, number],
  extentsCells: readonly [number, number, number],
  deckLocalY: number,
  out: [number, number, number, number, number, number],
): void {
  const [qx, qy, qz, qw] = quat
  const r00 = 1 - 2 * (qy * qy + qz * qz)
  const r01 = 2 * (qx * qy - qw * qz)
  const r02 = 2 * (qx * qz + qw * qy)
  const r10 = 2 * (qx * qy + qw * qz)
  const r11 = 1 - 2 * (qx * qx + qz * qz)
  const r12 = 2 * (qy * qz - qw * qx)
  const r20 = 2 * (qx * qz - qw * qy)
  const r21 = 2 * (qy * qz + qw * qx)
  const r22 = 1 - 2 * (qx * qx + qy * qy)

  const x0 = localOrigin[0]
  const x1 = x0 + extentsCells[0]
  const clampedDeck = Math.max(0, Math.min(extentsCells[1] - 1, deckLocalY))
  const y0 = localOrigin[1] + clampedDeck
  const y1 = localOrigin[1] + extentsCells[1]
  const z0 = localOrigin[2]
  const z1 = z0 + extentsCells[2]

  const px = posCells[0], py = posCells[1], pz = posCells[2]
  let minX = Infinity, minY = Infinity, minZ = Infinity
  let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity
  for (let ix = 0; ix < 2; ix++) {
    const lx = ix === 0 ? x0 : x1
    for (let iy = 0; iy < 2; iy++) {
      const ly = iy === 0 ? y0 : y1
      for (let iz = 0; iz < 2; iz++) {
        const lz = iz === 0 ? z0 : z1
        const wx = px + r00 * lx + r01 * ly + r02 * lz
        const wy = py + r10 * lx + r11 * ly + r12 * lz
        const wz = pz + r20 * lx + r21 * ly + r22 * lz
        if (wx < minX) minX = wx
        if (wy < minY) minY = wy
        if (wz < minZ) minZ = wz
        if (wx > maxX) maxX = wx
        if (wy > maxY) maxY = wy
        if (wz > maxZ) maxZ = wz
      }
    }
  }
  out[0] = minX; out[1] = minY; out[2] = minZ
  out[3] = maxX; out[4] = maxY; out[5] = maxZ
}

export interface PursuitBreakerWorldAdapter {
  /** True when the terrain tile around `(xM, zM)` metres is resident. */
  ready(xM: number, zM: number): boolean
  /** Road surface height (cells) at `(xCells, zCells)`. */
  roadYAt(xCells: number, zCells: number): number
  /** Stamps static cells and returns the live edit sequence (0 on failure). */
  lay(edit: Edit): number
  /** True if the edit sequence is still retained in the active world. */
  retained(seq: number): boolean
  /** Pre-registers the `4^3` SBV upper payload with the physics worker (`bodies_region_register`). */
  registerRegion(spec: { cells: Int32Array; size: [number, number, number]; low: [number, number, number]; poolRoot: number; lod?: number }): Promise<number>
  /** Registers a tagged breakaway support leg linked to `triggerRegion` (`bodies_breakaway_register`). */
  registerBreakaway(spec: { lo: [number, number, number]; hi: [number, number, number]; shearDip: number; triggerRegion: number }): Promise<number>
  /** The street's cars a falling structure is tested against (`Street.carsToStrike`): cars in the solver, the player's among them, meet it by contact. */
  nearbyCars?(x: number, z: number, radiusCells: number): readonly StrikeCar[]
  /** Applies the crush or the glancing hit to a street car of any kind. */
  impactVehicle?(carId: number, at: readonly [number, number, number], dir: readonly [number, number, number], crush: boolean, police: boolean): void
  /** Notifies the Police AI of a cruiser hit by a pursuit breaker. Never called for any other car. */
  onPoliceImpact?(carId: number, at: readonly [number, number, number], kind: 'crushed' | 'deflected'): void
  /** Notifies Street + Police AI when a pursuit breaker settles into a static BMD2 rubble roadblock. */
  onRubbleRoadblock?(at: readonly [number, number, number], radiusCells: number, trapId: string): void
  /** The roadblock this trap was reported as is not there any more: the deck lay still and then moved on. */
  onRoadblockLifted?(at: readonly [number, number, number], radiusCells: number, trapId: string): void
  /** Feedback hook when a trap triggers (smash audio, nitro refill, stunts, debris). */
  onTrapTriggered?(placement: SfPursuitBreakerPlacement, at: readonly [number, number, number]): void
}

/** Distance (metres) within which nearby SF corridor traps stream in and arm. */
export const TRAP_ARM_RADIUS_M = 220
/** Maximum seconds a paged trap waits for `BMD2` rubble confirmation after SBV sleep before closing out without a roadblock. */
export const TRAP_SETTLING_TIMEOUT_S = 4.0

/** A fallen deck that has not moved for this long blocks the road, whatever it lies on. On a car's roof its body never goes to sleep. */
export const TRAP_REST_S = 1.0
/** A deck reported as a roadblock has moved off it once it is this far (cells) from where it lay, or turned by 15 degrees. */
export const TRAP_OFF_CELLS = 10
const OFF_TURN = Math.cos((15 * Math.PI) / 360)

/**
 * Coordinates streaming/arming of authored SF pursuit breakers, observing Phase 4 Dynamic SBV
 * detachment and fall trajectories, delivering physical crush/deflection to the street's cars,
 * and registering settled `BMD2` rubble roadblocks for Police AI rerouting.
 */
export class PursuitBreakerController {
  private readonly world: PursuitBreakerWorldAdapter
  readonly traps: ActiveTrapRecord[]
  private readonly byRegion = new Map<number, ActiveTrapRecord>()
  private readonly byBody = new Map<number, ActiveTrapRecord>()
  private readonly activeBodyIdsScratch = new Set<number>()
  private readonly localOriginScratch: [number, number, number] = [0, 0, 0]
  private simTime = 0
  private epoch = 0

  constructor(
    world: PursuitBreakerWorldAdapter,
    placements: readonly SfPursuitBreakerPlacement[] = SF_PURSUIT_BREAKERS,
  ) {
    this.world = world
    this.traps = placements.map((placement) => ({
      placement,
      state: 'unarmed',
      stamp: null,
      staticEditSeq: 0,
      regionHandle: 0,
      supportIds: [],
      detachedBodyId: 0,
      triggeredAt: -1,
      settlingSince: -1,
      settledAt: -1,
      roadblockEmitted: false,
      fallBox: [0, 0, 0, 0, 0, 0],
      fallPos: [0, 0, 0],
      fallQuat: [0, 0, 0, 1],
      fallLocalOrigin: [0, 0, 0],
      fallExtents: [0, 0, 0],
      restPose: [0, 0, 0, 0, 0, 0, 1],
      restSince: -1,
      restsAt: null,
      struckCars: new Map<number, 'deflected' | 'crushed'>(),
    }))
  }

  /** Resets all trap state (on world Reset, realm swap, or mover worker loss with a fresh Wasm core). */
  reset(): void {
    this.epoch++
    this.byRegion.clear()
    this.byBody.clear()
    for (const t of this.traps) {
      t.state = 'unarmed'
      t.stamp = null
      t.staticEditSeq = 0
      t.regionHandle = 0
      t.supportIds = []
      t.detachedBodyId = 0
      t.triggeredAt = -1
      t.settlingSince = -1
      t.settledAt = -1
      t.roadblockEmitted = false
      t.restsAt = null
      t.struckCars.clear()
    }
  }

  /**
   * Advances simulation clock (`dt` in world seconds) and streams/arms nearby SF traps when
   * their terrain tiles are resident. Settled/failed traps stay spent for the current physics
   * epoch (until `reset()`) so untouched breakaway support registrations never duplicate in Wasm.
   */
  step(dt: number, playerXM: number, playerZM: number): void {
    if (dt > 0 && dt <= 0.1) this.simTime += dt
    for (const t of this.traps) {
      if (t.state === 'settling') {
        if (t.settlingSince >= 0 && this.simTime - t.settlingSince >= TRAP_SETTLING_TIMEOUT_S) {
          this.finalizeWithoutRoadblock(t)
        }
        continue
      }
      if (t.state === 'settled' || t.state === 'failed') continue
      if (t.state === 'armed' && t.staticEditSeq > 0 && !this.world.retained(t.staticEditSeq)) {
        // Static edit was evicted in the current epoch: retire without re-registering duplicate breakaway legs.
        this.clearTrapHandles(t)
        t.state = 'settled'
        continue
      }
      const distM = Math.hypot(t.placement.atM[0] - playerXM, t.placement.atM[1] - playerZM)
      if (t.state === 'unarmed' && distM <= TRAP_ARM_RADIUS_M && this.world.ready(t.placement.atM[0], t.placement.atM[1])) {
        void this.armTrap(t)
      }
    }
  }

  /**
   * Observes active Phase 4 Dynamic SBVs (`sbvDescs` + optional `posF64`) after each physics step.
   * Detects O(1) `RegionHandle` detachment on leg shear, projects the oriented solid overhead deck
   * against the street's cars for physical crush/deflection, and transitions disappeared
   * payloads to `'settling'` until `onRubbleSettled` confirms the paged `BMD2` commit.
   */
  observeSbvs(active: readonly ObservedSbvPose[]): void {
    const activeBodyIds = this.activeBodyIdsScratch
    activeBodyIds.clear()
    for (let i = 0; i < active.length; i++) {
      const sbv = active[i]
      activeBodyIds.add(sbv.bodyId)
      let trap = this.byBody.get(sbv.bodyId)
      if (!trap && sbv.regionHandle > 0) {
        trap = this.byRegion.get(sbv.regionHandle)
        if (trap && trap.state === 'armed') {
          this.markTrapFalling(trap, sbv.bodyId, sbv.posCells)
        }
      }
      if (!trap || (trap.state !== 'falling' && !trap.restsAt) || !trap.stamp) continue
      const q = sbv.quat ?? IDENTITY_QUAT
      const lo = sbv.localOrigin ?? (
        this.localOriginScratch[0] = -sbv.extentsCells[0] * 0.5,
        this.localOriginScratch[1] = -sbv.extentsCells[1] * 0.5,
        this.localOriginScratch[2] = -sbv.extentsCells[2] * 0.5,
        this.localOriginScratch
      )
      trap.fallPos[0] = sbv.posCells[0]; trap.fallPos[1] = sbv.posCells[1]; trap.fallPos[2] = sbv.posCells[2]
      trap.fallQuat[0] = q[0]; trap.fallQuat[1] = q[1]; trap.fallQuat[2] = q[2]; trap.fallQuat[3] = q[3]
      trap.fallLocalOrigin[0] = lo[0]; trap.fallLocalOrigin[1] = lo[1]; trap.fallLocalOrigin[2] = lo[2]
      trap.fallExtents[0] = sbv.extentsCells[0]; trap.fallExtents[1] = sbv.extentsCells[1]; trap.fallExtents[2] = sbv.extentsCells[2]
      writeOrientedDeckAabb(
        sbv.posCells,
        q,
        lo,
        sbv.extentsCells,
        trap.stamp.region.deckLocalY,
        trap.fallBox,
      )
      this.follow(trap)
    }

    // In paged mode, SBV disappearance means the body went to sleep and emitted a rubble batch;
    // wait in `'settling'` for `onRubbleSettled` (or `onRubbleRejected`) instead of declaring a
    // roadblock before the paged `BMD2` commit is confirmed.
    for (const t of this.traps) {
      if (t.state === 'falling' && t.detachedBodyId > 0 && !activeBodyIds.has(t.detachedBodyId)) {
        t.state = 'settling'
        t.settlingSince = this.simTime
        this.byBody.delete(t.detachedBodyId)
      } else if (t.restsAt && !activeBodyIds.has(t.detachedBodyId)) {
        this.leaveAtRest(t)
      }
    }
    activeBodyIds.clear()
  }

  /**
   * Fallback observation path for non-paged mode where `mover.ts` emits `BORN` / `MOVES` / `GONE`
   * pieces instead of `sbvDescs` and settles synchronously into static `Ground` on `GONE`.
   */
  observePieces(
    born: readonly { readonly id: number; readonly low: readonly [number, number, number]; readonly size: readonly [number, number, number] }[],
    moving: ReadonlyMap<
      number,
      {
        readonly pos: readonly [number, number, number]
        readonly rot?: readonly [number, number, number, number]
        readonly born: {
          readonly size: readonly [number, number, number]
          readonly com?: readonly [number, number, number]
          readonly cell?: number
        }
      }
    >,
    goneIds: readonly number[],
  ): void {
    for (let i = 0; i < born.length; i++) {
      const b = born[i]
      if (this.byBody.has(b.id)) continue
      for (const t of this.traps) {
        if (t.state !== 'armed' || !t.stamp) continue
        const r = t.stamp.region
        if (
          b.low[0] === r.low[0] && b.low[1] === r.low[1] && b.low[2] === r.low[2] &&
          b.size[0] === r.size[0] && b.size[1] === r.size[1] && b.size[2] === r.size[2]
        ) {
          this.markTrapFalling(t, b.id, [
            r.low[0] + r.size[0] * 0.5,
            r.low[1] + r.size[1] * 0.5,
            r.low[2] + r.size[2] * 0.5,
          ])
          break
        }
      }
    }
    for (const t of this.traps) {
      if ((t.state !== 'falling' && !t.restsAt) || t.detachedBodyId <= 0 || !t.stamp) continue
      const p = moving.get(t.detachedBodyId)
      if (!p) continue
      const sz = p.born.size
      const com = p.born.com
      const q = p.rot ?? IDENTITY_QUAT
      this.localOriginScratch[0] = com ? -com[0] : -sz[0] * 0.5
      this.localOriginScratch[1] = com ? -com[1] : -sz[1] * 0.5
      this.localOriginScratch[2] = com ? -com[2] : -sz[2] * 0.5
      t.fallPos[0] = p.pos[0]; t.fallPos[1] = p.pos[1]; t.fallPos[2] = p.pos[2]
      t.fallQuat[0] = q[0]; t.fallQuat[1] = q[1]; t.fallQuat[2] = q[2]; t.fallQuat[3] = q[3]
      t.fallLocalOrigin[0] = this.localOriginScratch[0]
      t.fallLocalOrigin[1] = this.localOriginScratch[1]
      t.fallLocalOrigin[2] = this.localOriginScratch[2]
      t.fallExtents[0] = sz[0]; t.fallExtents[1] = sz[1]; t.fallExtents[2] = sz[2]
      writeOrientedDeckAabb(
        p.pos,
        q,
        this.localOriginScratch,
        sz,
        t.stamp.region.deckLocalY,
        t.fallBox,
      )
      this.follow(t)
    }
    for (let i = 0; i < goneIds.length; i++) {
      const trap = this.byBody.get(goneIds[i])
      if (trap && trap.state === 'falling') this.markTrapSettled(trap)
      else if (trap?.restsAt) this.leaveAtRest(trap)
    }
  }

  /**
   * Notifies the controller that a batched `BMD2` rubble box was confirmed into static `Ground`.
   * Matches any falling or settling trap near that footprint so Police AI and street routing
   * receive the exact confirmed rubble footprint.
   */
  onRubbleSettled(box: readonly [number, number, number, number, number, number]): void {
    const cx = 0.5 * (box[0] + box[3])
    const cy = box[1]
    const cz = 0.5 * (box[2] + box[5])
    const radius = Math.max(16, Math.round(0.5 * Math.hypot(box[3] - box[0], box[5] - box[2])))
    let matched = false
    for (const t of this.traps) {
      if (t.state !== 'falling' && t.state !== 'settling' && t.state !== 'settled') continue
      const tx = t.placement.atM[0] * CELLS_PER_M
      const tz = t.placement.atM[1] * CELLS_PER_M
      if (Math.hypot(cx - tx, cz - tz) <= Math.max(120, t.placement.rubbleRadiusCells * 3)) {
        // Confirm roadblocks for falling/settling traps AND retries arriving after an earlier refusal or timeout.
        if (t.state === 'falling' || t.state === 'settling' || (t.state === 'settled' && !t.roadblockEmitted)) {
          t.fallBox[0] = box[0]; t.fallBox[1] = box[1]; t.fallBox[2] = box[2]
          t.fallBox[3] = box[3]; t.fallBox[4] = box[4]; t.fallBox[5] = box[5]
          this.markTrapSettled(t, [cx, cy, cz], Math.max(radius, t.placement.rubbleRadiusCells))
        }
        matched = true
      }
    }
    // Even for non-trap heavy SBV collapses (e.g. domino crush buildings), register roadblock rubble.
    if (!matched && radius >= 18) {
      this.world.onRubbleRoadblock?.([cx, cy, cz], radius, 'dynamic-sbv-rubble')
    }
  }

  /**
   * Notifies the controller that a paged `BMD2` rubble commit was refused or cancelled.
   * Closes out any `'settling'` trap near that footprint WITHOUT registering a false roadblock.
   */
  onRubbleRejected(box: readonly [number, number, number, number, number, number]): void {
    const cx = 0.5 * (box[0] + box[3])
    const cz = 0.5 * (box[2] + box[5])
    for (const t of this.traps) {
      if (t.state !== 'settling') continue
      const tx = t.placement.atM[0] * CELLS_PER_M
      const tz = t.placement.atM[1] * CELLS_PER_M
      if (Math.hypot(cx - tx, cz - tz) <= Math.max(120, t.placement.rubbleRadiusCells * 3)) {
        this.finalizeWithoutRoadblock(t)
      }
    }
  }

  /** Returns a read-only summary for Studio / QA inspection. */
  snapshot(): {
    armed: number
    falling: number
    settling: number
    settled: number
    failed: number
    traps: readonly { id: string; kind: PursuitBreakerKind; corridor: SfChaseCorridor; state: TrapLifecycleState; regionHandle: number }[]
  } {
    let armed = 0, falling = 0, settling = 0, settled = 0, failed = 0
    for (const t of this.traps) {
      if (t.state === 'armed') armed++
      else if (t.state === 'falling') falling++
      else if (t.state === 'settling') settling++
      else if (t.state === 'settled') settled++
      else if (t.state === 'failed') failed++
    }
    return {
      armed,
      falling,
      settling,
      settled,
      failed,
      traps: this.traps.map((t) => ({
        id: t.placement.id,
        kind: t.placement.kind,
        corridor: t.placement.corridor,
        state: t.state,
        regionHandle: t.regionHandle,
      })),
    }
  }

  private clearTrapHandles(t: ActiveTrapRecord): void {
    if (t.regionHandle > 0) this.byRegion.delete(t.regionHandle)
    if (t.detachedBodyId > 0) this.byBody.delete(t.detachedBodyId)
    t.regionHandle = 0
    t.detachedBodyId = 0
    t.supportIds = []
    t.staticEditSeq = 0
    t.stamp = null
    t.restsAt = null
    t.struckCars.clear()
  }

  private finalizeWithoutRoadblock(t: ActiveTrapRecord): void {
    t.state = 'settled'
    t.settledAt = this.simTime
    t.settlingSince = -1
    if (t.detachedBodyId > 0) this.byBody.delete(t.detachedBodyId)
  }

  private async armTrap(t: ActiveTrapRecord): Promise<void> {
    const myEpoch = this.epoch
    t.state = 'arming'
    const gx = Math.round(t.placement.atM[0] * CELLS_PER_M)
    const gz = Math.round(t.placement.atM[1] * CELLS_PER_M)
    const groundY = this.world.roadYAt(gx, gz)
    if (!Number.isFinite(groundY) || groundY <= -25) {
      t.state = 'unarmed'
      return
    }
    const stamp = buildTrapStamp(t.placement, groundY, 0)
    // Register RegionHandle and ALL breakaway support legs BEFORE stamping static Ground geometry
    // so an async registration failure or worker restart never leaks unbreakable static obstacles.
    let handle = 0
    try {
      handle = await this.world.registerRegion({
        cells: stamp.region.cells,
        size: [stamp.region.size[0], stamp.region.size[1], stamp.region.size[2]],
        low: [stamp.region.low[0], stamp.region.low[1], stamp.region.low[2]],
        poolRoot: stamp.region.poolRoot,
        lod: stamp.region.lod,
      })
    } catch {
      handle = 0
    }
    if (this.epoch !== myEpoch) return
    if (!handle) {
      t.state = 'failed'
      return
    }
    const supportIds: number[] = []
    for (const sup of stamp.supports) {
      let sid = 0
      try {
        sid = await this.world.registerBreakaway({
          lo: [sup.lo[0], sup.lo[1], sup.lo[2]],
          hi: [sup.hi[0], sup.hi[1], sup.hi[2]],
          shearDip: sup.shearDip,
          triggerRegion: handle,
        })
      } catch {
        sid = 0
      }
      if (this.epoch !== myEpoch) return
      if (sid <= 0) {
        t.state = 'failed'
        return
      }
      supportIds.push(sid)
    }
    if (supportIds.length !== stamp.supports.length) {
      t.state = 'failed'
      return
    }
    const seq = this.world.lay(stamp.staticEdit)
    if (this.epoch !== myEpoch) return
    if (!seq) {
      t.state = 'failed'
      return
    }
    t.stamp = stamp
    t.staticEditSeq = seq
    t.regionHandle = handle
    t.supportIds = supportIds
    t.state = 'armed'
    this.byRegion.set(handle, t)
  }

  private markTrapFalling(t: ActiveTrapRecord, bodyId: number, posCells: readonly [number, number, number]): void {
    t.state = 'falling'
    t.detachedBodyId = bodyId
    t.triggeredAt = this.simTime
    t.settlingSince = -1
    t.restSince = -1
    t.struckCars.clear()
    this.byBody.set(bodyId, t)
    this.world.onTrapTriggered?.(t.placement, posCells)
  }

  private checkCarImpacts(t: ActiveTrapRecord): void {
    if (!this.world.nearbyCars || !t.stamp) return
    const [minX, minY, minZ, maxX, maxY, maxZ] = t.fallBox
    // Fast broadphase AABB gate before testing exact oriented local-space deck OBB against each car.
    const roadY = t.stamp.groundY
    if (minY > roadY + TALLEST_CAR_CELLS + 2) return
    const cx = 0.5 * (minX + maxX)
    const cz = 0.5 * (minZ + maxZ)
    const halfX = 0.5 * (maxX - minX)
    const halfZ = 0.5 * (maxZ - minZ)
    const queryR = Math.hypot(halfX, halfZ) + 45
    const cars = this.world.nearbyCars(cx, cz, queryR)
    if (!cars.length) return

    // Precompute transpose of R(fallQuat) = R(q^-1) to map car body points into exact deck-local space.
    const [qx, qy, qz, qw] = t.fallQuat
    const r00 = 1 - 2 * (qy * qy + qz * qz)
    const r01 = 2 * (qx * qy - qw * qz)
    const r02 = 2 * (qx * qz + qw * qy)
    const r10 = 2 * (qx * qy + qw * qz)
    const r11 = 1 - 2 * (qx * qx + qz * qz)
    const r12 = 2 * (qy * qz - qw * qx)
    const r20 = 2 * (qx * qz - qw * qy)
    const r21 = 2 * (qy * qz + qw * qx)
    const r22 = 1 - 2 * (qx * qx + qy * qy)

    const [px, py, pz] = t.fallPos
    const x0 = t.fallLocalOrigin[0]
    const x1 = x0 + t.fallExtents[0]
    const deckY = Math.max(0, Math.min(t.fallExtents[1] - 1, t.stamp.region.deckLocalY))
    const y0 = t.fallLocalOrigin[1] + deckY
    const y1 = t.fallLocalOrigin[1] + t.fallExtents[1]
    const z0 = t.fallLocalOrigin[2]
    const z1 = z0 + t.fallExtents[2]

    for (let i = 0; i < cars.length; i++) {
      const c = cars[i]
      const prevHit = t.struckCars.get(c.id)
      if (prevHit === 'crushed') continue
      if (c.y > maxY + 2 || c.y + c.high + 2 < minY) continue

      // Sample the roof (center + both sides at its ends, and between them on a car longer than a cruiser) and 1 mid-body center.
      const alongHalf = Math.max(2, c.long * 0.5 - ROOF_INSET_LONG)
      const sideHalf = Math.max(2, c.wide * 0.5 - ROOF_INSET_WIDE)
      const spans = Math.ceil(alongHalf / 16)
      const samples = 2 + 2 * (spans + 1)
      const ch = Math.cos(c.heading)
      const sh = Math.sin(c.heading)
      const roofY = c.y + c.high
      const midY = c.y + 7
      let directHit = false
      let rimHit = false

      for (let s = 0; s < samples; s++) {
        let wx: number, wy: number, wz: number
        if (s === 0) {
          wx = c.x; wy = roofY; wz = c.z
        } else if (s === 1) {
          wx = c.x; wy = midY; wz = c.z
        } else {
          const alongS = alongHalf * (1 - (2 * ((s - 2) >> 1)) / spans)
          const sideS = s % 2 === 0 ? sideHalf : -sideHalf
          wx = c.x + ch * alongS - sh * sideS
          wy = roofY
          wz = c.z + sh * alongS + ch * sideS
        }
        const rx = wx - px, ry = wy - py, rz = wz - pz
        // Inverse rotation R^T * (w - pos)
        const lx = r00 * rx + r10 * ry + r20 * rz
        const ly = r01 * rx + r11 * ry + r21 * rz
        const lz = r02 * rx + r12 * ry + r22 * rz

        const dxL = lx < x0 ? x0 - lx : lx > x1 ? lx - x1 : 0
        const dyL = ly < y0 ? y0 - ly : ly > y1 ? ly - y1 : 0
        const dzL = lz < z0 ? z0 - lz : lz > z1 ? lz - z1 : 0
        if (Math.hypot(dxL, dyL, dzL) <= 2.5) {
          directHit = true
          break
        }
        if (dyL <= 2.5 && Math.hypot(dxL, dzL) <= 20) {
          rimHit = true
        }
      }

      if (!directHit && (!rimHit || prevHit === 'deflected')) continue
      t.struckCars.set(c.id, directHit ? 'crushed' : 'deflected')
      const police = c.police
      const dx = c.x - cx
      const dz = c.z - cz
      const dl = Math.hypot(dx, dz) || 1
      const pushDir: [number, number, number] = directHit
        ? [(dx / dl) * 0.45, -0.85, (dz / dl) * 0.45]
        : [(dx / dl) * 0.92, -0.2, (dz / dl) * 0.92]
      const hitAt: [number, number, number] = [c.x, c.y + 10, c.z]
      this.world.impactVehicle?.(c.id, hitAt, pushDir, directHit, police)
      if (police) this.world.onPoliceImpact?.(c.id, hitAt, directHit ? 'crushed' : 'deflected')
    }
  }

  /** What a deck does where it was just seen: lie on as the roadblock it is, or fall, hit what is under it and come to rest. */
  private follow(t: ActiveTrapRecord): void {
    if (t.restsAt && !this.movedOff(t, t.restsAt)) return
    this.checkCarImpacts(t)
    this.settleAtRest(t)
  }

  /** True once a deck that lay still is somewhere else: its roadblock is lifted and it is falling again. */
  private movedOff(t: ActiveTrapRecord, from: readonly [number, number, number]): boolean {
    const [x, y, z] = t.fallPos, [qx, qy, qz, qw] = t.fallQuat, r = t.restPose
    if (Math.hypot(x - r[0], y - r[1], z - r[2]) <= TRAP_OFF_CELLS && Math.abs(qx * r[3] + qy * r[4] + qz * r[5] + qw * r[6]) >= OFF_TURN) return false
    t.state = 'falling'
    t.restsAt = null
    t.roadblockEmitted = false
    t.restSince = t.settledAt = -1
    this.world.onRoadblockLifted?.(from, t.placement.rubbleRadiusCells, t.placement.id)
    return true
  }

  /** Its body is gone from where it lay, to sleep or to rubble: the roadblock stays, and there is nothing left to follow. */
  private leaveAtRest(t: ActiveTrapRecord): void {
    t.restsAt = null
    this.byBody.delete(t.detachedBodyId)
  }

  /** A deck that lies still low over the road is a roadblock already, though its body is still awake. The car under it stays there. */
  private settleAtRest(t: ActiveTrapRecord): void {
    const [x, y, z] = t.fallPos, [qx, qy, qz, qw] = t.fallQuat, r = t.restPose
    const turned = Math.abs(qx * r[3] + qy * r[4] + qz * r[5] + qw * r[6]) < 0.9999
    if (t.restSince < 0 || turned || Math.hypot(x - r[0], y - r[1], z - r[2]) > 1) {
      r[0] = x; r[1] = y; r[2] = z; r[3] = qx; r[4] = qy; r[5] = qz; r[6] = qw
      t.restSince = this.simTime
      return
    }
    // Twice a car's height: it may lie on a van. Higher up it still hangs, and the road under it is open.
    const low = t.fallBox[1] <= (t.stamp?.groundY ?? 0) + CRUISER_ROOF_CELLS * 2
    if (!low || this.simTime - t.restSince < TRAP_REST_S) return
    t.restsAt = this.markTrapSettled(t)
    this.byBody.set(t.detachedBodyId, t)
  }

  private markTrapSettled(
    t: ActiveTrapRecord,
    atOverride?: readonly [number, number, number],
    radiusOverride?: number,
  ): readonly [number, number, number] | null {
    if (t.roadblockEmitted) return null
    t.state = 'settled'
    t.settledAt = this.simTime
    t.settlingSince = -1
    t.roadblockEmitted = true
    if (t.detachedBodyId > 0) this.byBody.delete(t.detachedBodyId)
    const cx = atOverride ? atOverride[0] : (t.fallBox[0] + t.fallBox[3]) * 0.5 || t.placement.atM[0] * CELLS_PER_M
    const cy = atOverride ? atOverride[1] : t.stamp?.groundY ?? 0
    const cz = atOverride ? atOverride[2] : (t.fallBox[2] + t.fallBox[5]) * 0.5 || t.placement.atM[1] * CELLS_PER_M
    const radius = radiusOverride ?? t.placement.rubbleRadiusCells
    this.world.onRubbleRoadblock?.([cx, cy, cz], radius, t.placement.id)
    return [cx, cy, cz]
  }
}
