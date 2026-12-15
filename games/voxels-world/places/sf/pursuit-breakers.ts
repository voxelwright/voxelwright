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
    atM: [53120.0, 66405.0],
    bearingDeg: 325,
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
    atM: [52865.0, 66040.0],
    bearingDeg: 324,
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
    atM: [53902.0, 67855.0],
    bearingDeg: 3,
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
    atM: [52720.0, 67410.0],
    bearingDeg: 226,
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
    atM: [51185.0, 68948.0],
    bearingDeg: 46,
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
    atM: [52298.0, 66435.0],
    bearingDeg: 261,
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
    atM: [52010.0, 66090.0],
    bearingDeg: 318,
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
    atM: [50920.0, 68310.0],
    bearingDeg: 352,
    lanes: 3,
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
    atM: [51272.0, 68450.0],
    bearingDeg: 28,
    lanes: 2,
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
    atM: [52410.0, 68260.0],
    bearingDeg: 225,
    lanes: 2,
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
    atM: [53420.0, 68980.0],
    bearingDeg: 180,
    lanes: 2,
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
    atM: [49220.0, 65530.0],
    bearingDeg: 78,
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

export type TrapLifecycleState = 'unarmed' | 'arming' | 'armed' | 'falling' | 'settled'

export interface ActiveTrapRecord {
  readonly placement: SfPursuitBreakerPlacement
  state: TrapLifecycleState
  stamp: TrapStamp | null
  staticEditSeq: number
  regionHandle: number
  supportIds: number[]
  detachedBodyId: number
  triggeredAt: number
  settledAt: number
  rearmAt: number
  /** World-space bounds `[minX, minY, minZ, maxX, maxY, maxZ]` of the last observed falling payload. */
  fallBox: [number, number, number, number, number, number]
  /** Cruiser IDs already struck/crushed during this fall so each cruiser scores once. */
  readonly struckCruisers: Set<number>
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
  /** Optional street cruiser query for physical falling-structure impact & wake-up. */
  nearbyCruisers?(x: number, z: number, radiusCells: number): readonly { id: number; x: number; y: number; z: number; heading: number; speed: number }[]
  /** Applies heavy physical crush/deflection impulse to a street vehicle hit by a falling SBV. */
  impactVehicle?(carId: number, at: readonly [number, number, number], dir: readonly [number, number, number], crush: boolean): void
  /** Notifies the Police AI of a cruiser hit by a pursuit breaker. */
  onPoliceImpact?(carId: number, at: readonly [number, number, number], kind: 'crushed' | 'deflected'): void
  /** Notifies Street + Police AI when a pursuit breaker settles into a static BMD2 rubble roadblock. */
  onRubbleRoadblock?(at: readonly [number, number, number], radiusCells: number, trapId: string): void
  /** Feedback hook when a trap triggers (smash audio, nitro refill, stunts, debris). */
  onTrapTriggered?(placement: SfPursuitBreakerPlacement, at: readonly [number, number, number]): void
}

/** Distance (metres) within which nearby SF corridor traps stream in and arm. */
export const TRAP_ARM_RADIUS_M = 220
/** Distance (metres) player must move away before a settled trap can re-arm after cooldown. */
export const TRAP_REARM_DISTANCE_M = 260
/** Simulation seconds before a settled trap becomes eligible to re-arm once out of view. */
export const TRAP_REARM_COOLDOWN_S = 90

/**
 * Coordinates streaming/arming of authored SF pursuit breakers, observing Phase 4 Dynamic SBV
 * detachment and fall trajectories, delivering physical crush/deflection to pursuing cruisers,
 * and registering settled `BMD2` rubble roadblocks for Police AI rerouting.
 */
export class PursuitBreakerController {
  private readonly world: PursuitBreakerWorldAdapter
  readonly traps: ActiveTrapRecord[]
  private readonly byRegion = new Map<number, ActiveTrapRecord>()
  private readonly byBody = new Map<number, ActiveTrapRecord>()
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
      settledAt: -1,
      rearmAt: 0,
      fallBox: [0, 0, 0, 0, 0, 0],
      struckCruisers: new Set<number>(),
    }))
  }

  /** Resets all trap state (on world Reset, realm swap, or mover worker loss). */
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
      t.settledAt = -1
      t.rearmAt = 0
      t.struckCruisers.clear()
    }
  }

  /**
   * Advances simulation clock (`dt` in world seconds) and streams/arms nearby SF traps when
   * their terrain tiles are resident. Re-arms settled traps once the player leaves the block
   * and the re-arm cooldown has elapsed.
   */
  step(dt: number, playerXM: number, playerZM: number): void {
    if (dt > 0 && dt <= 0.1) this.simTime += dt
    for (const t of this.traps) {
      const distM = Math.hypot(t.placement.atM[0] - playerXM, t.placement.atM[1] - playerZM)
      if (t.state === 'settled') {
        if (distM > TRAP_REARM_DISTANCE_M && this.simTime >= t.rearmAt) {
          this.clearTrapHandles(t)
          t.state = 'unarmed'
        }
        continue
      }
      if (t.state === 'armed' && t.staticEditSeq > 0 && !this.world.retained(t.staticEditSeq)) {
        // Static edit was evicted (e.g. phone transient pruning): allow re-arming when near.
        this.clearTrapHandles(t)
        t.state = 'unarmed'
      }
      if (t.state === 'unarmed' && distM <= TRAP_ARM_RADIUS_M && this.world.ready(t.placement.atM[0], t.placement.atM[1])) {
        void this.armTrap(t)
      }
    }
  }

  /**
   * Observes active Phase 4 Dynamic SBVs (`sbvDescs` + optional `posF64`) after each physics step.
   * Detects O(1) `RegionHandle` detachment on leg shear, checks falling payload envelopes against
   * pursuing police cruisers for physical crush/deflection, and transitions settled payloads.
   */
  observeSbvs(
    active: readonly {
      readonly bodyId: number
      readonly regionHandle: number
      readonly posCells: readonly [number, number, number]
      readonly extentsCells: readonly [number, number, number]
    }[],
  ): void {
    const activeBodyIds = new Set<number>()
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
      if (!trap || trap.state !== 'falling') continue
      const hx = sbv.extentsCells[0] * 0.5
      const hy = sbv.extentsCells[1] * 0.5
      const hz = sbv.extentsCells[2] * 0.5
      const [px, py, pz] = sbv.posCells
      trap.fallBox[0] = px - hx
      trap.fallBox[1] = py - hy
      trap.fallBox[2] = pz - hz
      trap.fallBox[3] = px + hx
      trap.fallBox[4] = py + hy
      trap.fallBox[5] = pz + hz
      this.checkCruiserImpacts(trap)
    }

    // Any previously falling trap whose SBV is no longer active has settled into static rubble.
    for (const t of this.traps) {
      if (t.state === 'falling' && t.detachedBodyId > 0 && !activeBodyIds.has(t.detachedBodyId)) {
        this.markTrapSettled(t)
      }
    }
  }

  /**
   * Fallback observation path for non-paged mode where `mover.ts` emits `BORN` / `MOVES` / `GONE`
   * pieces instead of `sbvDescs`. Matches detached `RegionHandle` payloads by exact `low` + `size`
   * on birth, tracks their descending bounds against pursuing cruisers, and settles them on `gone`.
   */
  observePieces(
    born: readonly { readonly id: number; readonly low: readonly [number, number, number]; readonly size: readonly [number, number, number] }[],
    moving: ReadonlyMap<number, { readonly pos: readonly [number, number, number]; readonly born: { readonly size: readonly [number, number, number]; readonly cell?: number } }>,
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
      if (t.state !== 'falling' || t.detachedBodyId <= 0) continue
      const p = moving.get(t.detachedBodyId)
      if (!p) continue
      const hx = p.born.size[0] * 0.5
      const hy = p.born.size[1] * 0.5
      const hz = p.born.size[2] * 0.5
      t.fallBox[0] = p.pos[0] - hx
      t.fallBox[1] = p.pos[1] - hy
      t.fallBox[2] = p.pos[2] - hz
      t.fallBox[3] = p.pos[0] + hx
      t.fallBox[4] = p.pos[1] + hy
      t.fallBox[5] = p.pos[2] + hz
      this.checkCruiserImpacts(t)
    }
    for (let i = 0; i < goneIds.length; i++) {
      const trap = this.byBody.get(goneIds[i])
      if (trap && trap.state === 'falling') {
        this.markTrapSettled(trap)
      }
    }
  }

  /**
   * Notifies the controller that a batched `BMD2` rubble box just settled into static `Ground`.
   * Matches any falling trap near that footprint so Police AI and street routing learn immediately.
   */
  onRubbleSettled(box: readonly [number, number, number, number, number, number]): void {
    const cx = 0.5 * (box[0] + box[3])
    const cy = box[1]
    const cz = 0.5 * (box[2] + box[5])
    const radius = Math.max(16, Math.round(0.5 * Math.hypot(box[3] - box[0], box[5] - box[2])))
    let matched = false
    for (const t of this.traps) {
      if (t.state !== 'falling' && t.state !== 'settled') continue
      const tx = t.placement.atM[0] * CELLS_PER_M
      const tz = t.placement.atM[1] * CELLS_PER_M
      if (Math.hypot(cx - tx, cz - tz) <= Math.max(120, t.placement.rubbleRadiusCells * 3)) {
        if (t.state === 'falling') {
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

  /** Returns a read-only summary for Studio / QA inspection. */
  snapshot(): {
    armed: number
    falling: number
    settled: number
    traps: readonly { id: string; kind: PursuitBreakerKind; corridor: SfChaseCorridor; state: TrapLifecycleState; regionHandle: number }[]
  } {
    let armed = 0, falling = 0, settled = 0
    for (const t of this.traps) {
      if (t.state === 'armed') armed++
      else if (t.state === 'falling') falling++
      else if (t.state === 'settled') settled++
    }
    return {
      armed,
      falling,
      settled,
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
    t.struckCruisers.clear()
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
    const seq = this.world.lay(stamp.staticEdit)
    if (!seq || this.epoch !== myEpoch) {
      t.state = 'unarmed'
      return
    }
    const handle = await this.world.registerRegion({
      cells: stamp.region.cells,
      size: [stamp.region.size[0], stamp.region.size[1], stamp.region.size[2]],
      low: [stamp.region.low[0], stamp.region.low[1], stamp.region.low[2]],
      poolRoot: stamp.region.poolRoot,
      lod: stamp.region.lod,
    })
    if (!handle || this.epoch !== myEpoch) {
      t.state = 'unarmed'
      return
    }
    const supportIds: number[] = []
    for (const sup of stamp.supports) {
      const sid = await this.world.registerBreakaway({
        lo: [sup.lo[0], sup.lo[1], sup.lo[2]],
        hi: [sup.hi[0], sup.hi[1], sup.hi[2]],
        shearDip: sup.shearDip,
        triggerRegion: handle,
      })
      if (this.epoch !== myEpoch) return
      if (sid > 0) supportIds.push(sid)
    }
    if (!supportIds.length) {
      t.state = 'unarmed'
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
    t.struckCruisers.clear()
    this.byBody.set(bodyId, t)
    this.world.onTrapTriggered?.(t.placement, posCells)
  }

  private checkCruiserImpacts(t: ActiveTrapRecord): void {
    if (!this.world.nearbyCruisers || !t.stamp) return
    const [minX, minY, minZ, maxX, maxY, maxZ] = t.fallBox
    // Only lethal/deflecting once the descending underside drops to cruiser roof level (+4 cell margin).
    const roadY = t.stamp.groundY
    if (minY > roadY + CRUISER_ROOF_CELLS + 8) return
    const cx = 0.5 * (minX + maxX)
    const cz = 0.5 * (minZ + maxZ)
    const halfX = 0.5 * (maxX - minX)
    const halfZ = 0.5 * (maxZ - minZ)
    const queryR = Math.hypot(halfX, halfZ) + 45
    const cruisers = this.world.nearbyCruisers(cx, cz, queryR)
    for (let i = 0; i < cruisers.length; i++) {
      const c = cruisers[i]
      if (t.struckCruisers.has(c.id)) continue
      if (c.y > maxY + 4 || c.y + CRUISER_ROOF_CELLS < minY - 4) continue
      const dx = c.x - cx
      const dz = c.z - cz
      // Direct footprint overlap => crushed; close glancing rim => deflected.
      const directHit = Math.abs(dx) <= halfX + 12 && Math.abs(dz) <= halfZ + 12
      const rimHit = !directHit && Math.abs(dx) <= halfX + 28 && Math.abs(dz) <= halfZ + 28
      if (!directHit && !rimHit) continue
      t.struckCruisers.add(c.id)
      const dl = Math.hypot(dx, dz) || 1
      const pushDir: [number, number, number] = directHit
        ? [(dx / dl) * 0.45, -0.85, (dz / dl) * 0.45]
        : [(dx / dl) * 0.92, -0.2, (dz / dl) * 0.92]
      const hitAt: [number, number, number] = [c.x, c.y + 10, c.z]
      this.world.impactVehicle?.(c.id, hitAt, pushDir, directHit)
      this.world.onPoliceImpact?.(c.id, hitAt, directHit ? 'crushed' : 'deflected')
    }
  }

  private markTrapSettled(
    t: ActiveTrapRecord,
    atOverride?: readonly [number, number, number],
    radiusOverride?: number,
  ): void {
    if (t.state === 'settled') return
    t.state = 'settled'
    t.settledAt = this.simTime
    t.rearmAt = this.simTime + TRAP_REARM_COOLDOWN_S
    if (t.detachedBodyId > 0) this.byBody.delete(t.detachedBodyId)
    const cx = atOverride ? atOverride[0] : (t.fallBox[0] + t.fallBox[3]) * 0.5 || t.placement.atM[0] * CELLS_PER_M
    const cy = atOverride ? atOverride[1] : t.stamp?.groundY ?? 0
    const cz = atOverride ? atOverride[2] : (t.fallBox[2] + t.fallBox[5]) * 0.5 || t.placement.atM[1] * CELLS_PER_M
    const radius = radiusOverride ?? t.placement.rubbleRadiusCells
    this.world.onRubbleRoadblock?.([cx, cy, cz], radius, t.placement.id)
  }
}
