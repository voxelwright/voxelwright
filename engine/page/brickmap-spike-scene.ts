// #1498 R&D Spike: 1-block cross-sector SF showcase scene generator, decoupled Brickmap packer,
// faithful Legacy 64-Tree (core/src/tree.rs) baseline packer, and delta-brick codec.
// Pure TypeScript (zero DOM/WebGPU dependency) so both browser (?brickmap=1) and Node tests can use it.
import { palette } from './palette.ts'

export const SECTOR_SIDE = 64
export const BRICK_SIDE = 4
export const MID_SIDE = 16
export const MIDS_PER_SECTOR = 64 // 4 x 4 x 4
export const BRICKS_PER_MID = 64 // 4 x 4 x 4
export const BRICKS_PER_SECTOR = 4096 // 16 x 16 x 16
export const VOXELS_PER_BRICK = 64 // 4 x 4 x 4

/** 1-block cross-sector SF showcase dimensions: 4 x 2 x 4 = 32 sectors = 256 x 128 x 256 10cm cells (25.6m x 12.8m x 25.6m). */
export const BLOCK_SECTORS_X = 4
export const BLOCK_SECTORS_Y = 2
export const BLOCK_SECTORS_Z = 4
export const BLOCK_SECTORS = BLOCK_SECTORS_X * BLOCK_SECTORS_Y * BLOCK_SECTORS_Z
export const BLOCK_DIM_X = BLOCK_SECTORS_X * SECTOR_SIDE // 256
export const BLOCK_DIM_Y = BLOCK_SECTORS_Y * SECTOR_SIDE // 128
export const BLOCK_DIM_Z = BLOCK_SECTORS_Z * SECTOR_SIDE // 256

/** Brick attribute encoding modes in BrickTopo.attrRef[31:30]. */
export const ATTR_MODE_UNIFORM = 0
export const ATTR_MODE_PALETTE4 = 1
export const ATTR_MODE_PALETTE16 = 2
export const ATTR_MODE_DIRECT = 3

/** Material classes in SurfaceAttr[19:16], aligned with core/src/kinds.rs materials. */
export const MAT_EARTH = 1
export const MAT_ROCK = 2
export const MAT_GRASS = 3
export const MAT_SAND = 4
export const MAT_WATER = 5
export const MAT_ASPHALT = 6
export const MAT_CONCRETE = 7
export const MAT_BRICK = 8
export const MAT_PLASTER = 9
export const MAT_WOOD = 10
export const MAT_GLASS = 11
export const MAT_STEEL = 12
export const MAT_LEAVES = 13
export const MAT_ROOFING = 14
export const MAT_LAMP = 15

export const INVALID_OFFSET = 0xffffffff

/** Blast radius scaling in sixteenths of nominal radius, matching engine/core/src/kinds.rs `gives`. */
export const MAT_GIVES: readonly number[] = [
  16, 16, 7, 16, 16, 24, 13, 11, 16, 18, 18, 44, 4, 28, 16, 18,
]

/** Blast edge crumble in sixteenths of nominal radius, matching engine/core/src/kinds.rs `crumbles`. */
export const MAT_CRUMBLES: readonly number[] = [
  4, 4, 4, 4, 4, 0, 4, 4, 4, 4, 2, 0, 0, 4, 4, 2,
]

/**
 * Packs a 32-bit SurfaceAttr escaping the exhausted 16-bit Kind & 256-color palette:
 * - [15:0]  RGB565 sRGB albedo (65,536 colors)
 * - [19:16] Material class (0..15)
 * - [23:20] Roughness (0..15 -> 0.045..1.0)
 * - [26:24] Metallic (0..7 -> 0.0..1.0)
 * - [29:27] Emissive (0..7 -> 0.0..4.0 HDR)
 * - [30]    Rubble/scorch flag
 * - [31]    Translucent/glass flag
 */
export function packSurfaceAttr(
  rSrgb: number,
  gSrgb: number,
  bSrgb: number,
  mat: number,
  roughness: number,
  metallic = 0,
  emissive = 0,
  rubble = false,
  translucent = false,
): number {
  const r5 = Math.max(0, Math.min(31, Math.round(rSrgb * 31)))
  const g6 = Math.max(0, Math.min(63, Math.round(gSrgb * 63)))
  const b5 = Math.max(0, Math.min(31, Math.round(bSrgb * 31)))
  const rgb565 = (r5 << 11) | (g6 << 5) | b5
  const m4 = mat & 15
  const r4 = Math.max(0, Math.min(15, Math.round(((roughness - 0.045) / 0.955) * 15)))
  const met3 = Math.max(0, Math.min(7, Math.round(metallic * 7)))
  const emi3 = Math.max(0, Math.min(7, Math.round((emissive / 4.0) * 7)))
  return (
    rgb565
    | (m4 << 16)
    | (r4 << 20)
    | (met3 << 24)
    | (emi3 << 27)
    | (rubble ? 1 << 30 : 0)
    | (translucent ? 1 << 31 : 0)
  ) >>> 0
}

export interface UnpackedSurfaceAttr {
  rLin: number
  gLin: number
  bLin: number
  rSrgb: number
  gSrgb: number
  bSrgb: number
  mat: number
  roughness: number
  metallic: number
  emissive: number
  rubble: boolean
  translucent: boolean
}

export function unpackSurfaceAttr(attr: number): UnpackedSurfaceAttr {
  const rSrgb = ((attr >>> 11) & 31) / 31
  const gSrgb = ((attr >>> 5) & 63) / 63
  const bSrgb = (attr & 31) / 31
  const mat = (attr >>> 16) & 15
  const roughness = 0.045 + (((attr >>> 20) & 15) / 15) * 0.955
  const metallic = ((attr >>> 24) & 7) / 7
  const emissive = (((attr >>> 27) & 7) / 7) * 4.0
  return {
    rLin: rSrgb ** 2.2,
    gLin: gSrgb ** 2.2,
    bLin: bSrgb ** 2.2,
    rSrgb,
    gSrgb,
    bSrgb,
    mat,
    roughness,
    metallic,
    emissive,
    rubble: ((attr >>> 30) & 1) !== 0,
    translucent: ((attr >>> 31) & 1) !== 0,
  }
}

export function packRgba8(rLin: number, gLin: number, bLin: number, alpha: number): number {
  const r = Math.max(0, Math.min(255, Math.round(Math.max(0, rLin) ** (1 / 2.2) * 255)))
  const g = Math.max(0, Math.min(255, Math.round(Math.max(0, gLin) ** (1 / 2.2) * 255)))
  const b = Math.max(0, Math.min(255, Math.round(Math.max(0, bLin) ** (1 / 2.2) * 255)))
  const a = Math.max(0, Math.min(255, Math.round(Math.max(0, Math.min(1, alpha)) * 255)))
  return (r | (g << 8) | (b << 16) | (a << 24)) >>> 0
}

export function packMipMat(roughness: number, metallic: number, emissive: number, mat: number): number {
  const r = Math.max(0, Math.min(255, Math.round(roughness * 255)))
  const m = Math.max(0, Math.min(255, Math.round(metallic * 255)))
  const e = Math.max(0, Math.min(255, Math.round((emissive / 4.0) * 255)))
  return (r | (m << 8) | (e << 16) | ((mat & 15) << 24)) >>> 0
}

function hash3(x: number, y: number, z: number): number {
  let h = (Math.imul(x, 374761393) + Math.imul(y, 668265263) + Math.imul(z, 2147483647)) | 0
  h = Math.imul(h ^ (h >>> 13), 1274126177)
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296
}

/** Smooth 2D value noise for subtle continuous stucco/brick/asphalt weathering gradients. */
function noise2(x: number, z: number): number {
  const xi = Math.floor(x)
  const zi = Math.floor(z)
  const fx = x - xi
  const fz = z - zi
  const ux = fx * fx * (3 - 2 * fx)
  const uz = fz * fz * (3 - 2 * fz)
  const a = hash3(xi, 17, zi)
  const b = hash3(xi + 1, 17, zi)
  const c = hash3(xi, 17, zi + 1)
  const d = hash3(xi + 1, 17, zi + 1)
  return (a + (b - a) * ux) + ((c + (d - c) * ux) - (a + (b - a) * ux)) * uz
}

/** Deterministic integer hash matching WGSL crumble hash in `BRICKMAP_EDIT_WGSL`. */
export function crumbleHash(x: number, y: number, z: number, seed: number): number {
  let h = (Math.imul(x | 0, 73856093) ^ Math.imul(y | 0, 19349663) ^ Math.imul(z | 0, 83492791) ^ (seed | 0)) >>> 0
  h = Math.imul(h ^ (h >>> 15), 0x2c1b3c6d) >>> 0
  h = Math.imul(h ^ (h >>> 12), 0x297a2d39) >>> 0
  return ((h ^ (h >>> 15)) >>> 0) & 255
}

export interface ShowcaseBlock {
  /** Dense 256 x 128 x 256 SurfaceAttr grid (0 = air). */
  readonly attrs: Uint32Array<ArrayBuffer>
  /** True linear RGB authored before RGB565 or 256-palette quantization (sampled on solid surface voxels for fidelity metric). */
  readonly colorSamples: readonly { readonly rSrgb: number; readonly gSrgb: number; readonly bSrgb: number; readonly attr: number }[]
  readonly solidVoxels: number
}

/**
 * Generates a realistic 1-block cross-sector San Francisco showcase block (4 x 2 x 4 = 32 sectors,
 * 256 x 128 x 256 cells = 25.6 m x 12.8 m x 25.6 m):
 * - Crosses X=64, 128, 192; Y=64; Z=64, 128, 192 sector boundaries.
 * - Includes sloped SF asphalt street, crosswalk stripes, curb, concrete sidewalk,
 *   Victorian/Edwardian bay-window corner building with ground-floor cafe storefront, striped awning,
 *   thin dark-bronze mullions & glass, adjacent variegated terracotta brick apartment facade with iron fire escape,
 *   rooftop cornice/parapet reaching Y=114, cast-iron streetlamp, red hydrant, and variegated street tree canopy.
 */
export function generateSfShowcaseBlock(): ShowcaseBlock {
  const total = BLOCK_DIM_X * BLOCK_DIM_Y * BLOCK_DIM_Z
  const attrs = new Uint32Array(new ArrayBuffer(total * 4))
  const colorSamples: { rSrgb: number; gSrgb: number; bSrgb: number; attr: number }[] = []
  let solidVoxels = 0

  const idx = (x: number, y: number, z: number) => x + BLOCK_DIM_X * (z + BLOCK_DIM_Z * y)
  const setVox = (
    x: number,
    y: number,
    z: number,
    r: number,
    g: number,
    b: number,
    mat: number,
    rough: number,
    metal = 0,
    emissive = 0,
    translucent = false,
    recordSample = false,
  ) => {
    if (x < 0 || x >= BLOCK_DIM_X || y < 0 || y >= BLOCK_DIM_Y || z < 0 || z >= BLOCK_DIM_Z) return
    const rc = Math.max(0, Math.min(1, r))
    const gc = Math.max(0, Math.min(1, g))
    const bc = Math.max(0, Math.min(1, b))
    const a = packSurfaceAttr(rc, gc, bc, mat, rough, metal, emissive, false, translucent)
    const i = idx(x, y, z)
    if (attrs[i] === 0 && a !== 0) solidVoxels++
    attrs[i] = a
    if (recordSample && colorSamples.length < 4096) {
      colorSamples.push({ rSrgb: rc, gSrgb: gc, bSrgb: bc, attr: a })
    }
  }

  // 1. Sloped SF hill street + sidewalk slab (gentle Nob Hill/North Beach grade along +X).
  const roadTopAt = (x: number) => 6 + Math.floor((x * 10) / BLOCK_DIM_X)
  for (let z = 0; z < BLOCK_DIM_Z; z++) {
    for (let x = 0; x < BLOCK_DIM_X; x++) {
      const roadY = roadTopAt(x)
      const isSidewalk = x >= 44 && z >= 44
      const topY = isSidewalk ? roadY + 2 : roadY
      const n = noise2(x * 0.08, z * 0.08)
      const micro = hash3(x, topY, z) * 0.035

      // Sub-base rock/earth fill down to y=0 (uniform interior -> tests uniform brick folding!).
      for (let y = 0; y < topY; y++) {
        setVox(x, y, z, 0.24, 0.23, 0.22, MAT_EARTH, 0.95)
      }

      if (isSidewalk) {
        // Curb bevel & weathered concrete sidewalk slabs with subtle continuous tonal gradient.
        const isCurb = x === 44 || x === 45 || z === 44 || z === 45
        const isJoint = ((x - 44) % 14 === 0) || ((z - 44) % 14 === 0)
        const warm = 0.56 + 0.08 * n + (x / BLOCK_DIM_X) * 0.04 - (isJoint ? 0.14 : 0) + micro
        if (isCurb) {
          // Red no-parking curb near corner, pale concrete elsewhere.
          const redZone = (x < 68 && z <= 45) || (z < 68 && x <= 45)
          if (redZone) setVox(x, topY, z, 0.62 + micro, 0.17, 0.14, MAT_CONCRETE, 0.78)
          else setVox(x, topY, z, warm - 0.04, warm - 0.05, warm - 0.06, MAT_CONCRETE, 0.82)
        } else {
          setVox(x, topY, z, warm, warm * 0.98, warm * 0.94, MAT_CONCRETE, isJoint ? 0.96 : 0.80 + 0.08 * n, 0, 0, false, (x & 7) === 0 && (z & 7) === 0)
        }
      } else {
        // Asphalt road with crosswalk zebra bars & double-yellow centerline.
        const inCrosswalkZ = z >= 14 && z <= 36 && x >= 46 && x <= 74 && ((z - 14) % 6 < 3)
        const inCrosswalkX = x >= 14 && x <= 36 && z >= 46 && z <= 74 && ((x - 14) % 6 < 3)
        const doubleYellowZ = x >= 80 && (z === 21 || z === 23)
        const doubleYellowX = z >= 80 && (x === 21 || x === 23)
        if (inCrosswalkZ || inCrosswalkX) {
          setVox(x, topY, z, 0.80 - n * 0.06, 0.79 - n * 0.06, 0.75 - n * 0.06, MAT_ASPHALT, 0.68)
        } else if (doubleYellowZ || doubleYellowX) {
          setVox(x, topY, z, 0.84, 0.64, 0.14, MAT_ASPHALT, 0.62)
        } else {
          const wear = 0.19 + 0.05 * n + micro
          // Wet tire-track sheen: lower roughness in wheel tracks!
          const inTrack = Math.abs(z - 12) < 3 || Math.abs(z - 32) < 3 || Math.abs(x - 12) < 3 || Math.abs(x - 32) < 3
          setVox(x, topY, z, wear, wear * 1.01, wear * 1.04, MAT_ASPHALT, inTrack ? 0.36 : 0.84)
        }
      }
    }
  }

  // 2. Building A: SF Victorian/Edwardian Corner Building (X=68..154, Z=68..164, base..Y=110)
  // Straddles X=128, Z=128, and Y=64 sector boundaries!
  const bA = { x0: 68, x1: 154, z0: 68, z1: 164, y0: roadTopAt(68) + 2, y1: 112 }
  for (let y = bA.y0; y <= bA.y1; y++) {
    const h = y - bA.y0
    const heightFrac = h / (bA.y1 - bA.y0)
    const isFloorSlab = h === 0 || h === 32 || h === 58 || h === 84 || h === (bA.y1 - bA.y0)
    const isCornice = h === 31 || h === 32 || h === (bA.y1 - bA.y0) || h === (bA.y1 - bA.y0 - 2)
    for (let z = bA.z0; z <= bA.z1; z++) {
      for (let x = bA.x0; x <= bA.x1; x++) {
        const onXWall = x <= bA.x0 + 2 || x >= bA.x1 - 2
        const onZWall = z <= bA.z0 + 2 || z >= bA.z1 - 2
        if (!onXWall && !onZWall && !isFloorSlab) continue

        const isOuter = x === bA.x0 || x === bA.x1 || z === bA.z0 || z === bA.z1

        // Ground floor storefront (h = 1..29) on street-facing walls (z == z0 or x == x0)
        const streetZ = z <= bA.z0 + 2 && x >= bA.x0 + 4 && x <= bA.x1 - 4
        const streetX = x <= bA.x0 + 2 && z >= bA.z0 + 4 && z <= bA.z1 - 4
        if (h >= 2 && h <= 27 && (streetZ || streetX)) {
          const along = streetZ ? x - bA.x0 : z - bA.z0
          const bay = along % 20
          // Corner recessed entrance
          const isDoor = streetZ && x >= bA.x0 + 6 && x <= bA.x0 + 18 && h <= 23
          if (isDoor) {
            if (isOuter || (z === bA.z0 + 1)) continue // recessed opening
            if (x === bA.x0 + 6 || x === bA.x0 + 18 || h === 23) {
              setVox(x, y, z, 0.24, 0.16, 0.11, MAT_WOOD, 0.42) // mahogany frame
            } else {
              setVox(x, y, z, 0.62, 0.74, 0.80, MAT_GLASS, 0.08, 0.0, 0.35, true)
            }
            continue
          }
          // Storefront display window with thin 1-cell dark bronze mullions!
          if (h >= 5 && h <= 24 && bay >= 2 && bay <= 17) {
            const isMullion = bay === 2 || bay === 17 || bay === 10 || h === 5 || h === 24 || h === 19
            if (isMullion) {
              setVox(x, y, z, 0.16, 0.15, 0.13, MAT_STEEL, 0.28, 0.85)
            } else if (isOuter) {
              // Tinted storefront glass
              const warmInterior = h <= 16 ? 0.45 : 0.15
              setVox(x, y, z, 0.42, 0.56, 0.64, MAT_GLASS, 0.06, 0.0, warmInterior, true)
            }
            continue
          }
        }

        // Upper storey bay windows (floors 2-4)
        const floorLocal = (h - 33) % 26
        if (h >= 34 && h <= bA.y1 - 6 && floorLocal >= 4 && floorLocal <= 19 && (streetZ || streetX)) {
          const along = streetZ ? x - bA.x0 : z - bA.z0
          const bay = along % 18
          if (bay >= 3 && bay <= 14) {
            const isFrame = bay === 3 || bay === 14 || bay === 8 || floorLocal === 4 || floorLocal === 19 || floorLocal === 12
            if (isFrame) {
              // Deep SF forest-green painted wood sash (high-frequency 1-cell detail!)
              setVox(x, y, z, 0.14, 0.26, 0.19, MAT_WOOD, 0.45)
            } else if (isOuter) {
              const litRoom = ((Math.floor(along / 18) + Math.floor((h - 33) / 26)) % 3) === 0
              setVox(
                x, y, z,
                litRoom ? 0.94 : 0.26,
                litRoom ? 0.78 : 0.35,
                litRoom ? 0.48 : 0.44,
                MAT_GLASS,
                0.08,
                0.0,
                litRoom ? 1.4 : 0.0,
                true,
              )
            }
            continue
          }
        }

        if (isCornice && isOuter) {
          // Cream carved plaster cornice trim
          setVox(x, y, z, 0.86, 0.82, 0.74, MAT_PLASTER, 0.62)
        } else if (h >= bA.y1 - bA.y0 - 1 && !onXWall && !onZWall) {
          // Gravel tar roof
          const rn = noise2(x * 0.12, z * 0.12)
          setVox(x, y, z, 0.26 + 0.06 * rn, 0.25 + 0.05 * rn, 0.25 + 0.05 * rn, MAT_ROOFING, 0.92)
        } else if (isFloorSlab && !onXWall && !onZWall) {
          // Interior concrete slab (uniform brick!)
          setVox(x, y, z, 0.44, 0.42, 0.39, MAT_CONCRETE, 0.88)
        } else {
          // Continuous warm ochre -> sunlit sandstone stucco gradient (impossible in 256-color palette!)
          const n = noise2(x * 0.07 + z * 0.03, y * 0.09)
          const r = 0.74 + 0.12 * heightFrac + 0.05 * (n - 0.5)
          const g = 0.58 + 0.14 * heightFrac + 0.04 * (n - 0.5)
          const b = 0.40 + 0.11 * heightFrac + 0.03 * (n - 0.5)
          const rough = 0.72 + 0.16 * n - 0.08 * heightFrac
          setVox(x, y, z, r, g, b, MAT_PLASTER, rough, 0, 0, false, isOuter && (x & 3) === 0 && (y & 3) === 0)
        }
      }
    }
  }

  // Protruding Bay Window Box on Z-front of Building A (X=92..116, Z=63..67, Y=bA.y0+34..bA.y1-4)
  for (let y = bA.y0 + 34; y <= bA.y1 - 4; y++) {
    const h = y - bA.y0
    const fl = (h - 33) % 26
    for (let z = 63; z <= 67; z++) {
      for (let x = 92; x <= 116; x++) {
        // Chamfered Victorian bay corners
        const dx = Math.min(x - 92, 116 - x)
        if (z < 66 - dx) continue
        const isEdge = z === 63 || z === 66 - dx || x === 92 || x === 116 || fl === 0 || fl === 25
        if (!isEdge) continue
        const isGlass = z === 63 && fl >= 5 && fl <= 18 && x >= 96 && x <= 112 && x !== 104
        if (isGlass) {
          setVox(x, y, z, 0.32, 0.44, 0.54, MAT_GLASS, 0.06, 0, 0.25, true)
        } else if (fl === 4 || fl === 19 || x === 104) {
          setVox(x, y, z, 0.15, 0.27, 0.20, MAT_WOOD, 0.42)
        } else {
          const t = (y - bA.y0) / 100
          setVox(x, y, z, 0.80 + 0.08 * t, 0.72 + 0.08 * t, 0.56 + 0.06 * t, MAT_PLASTER, 0.68, 0, 0, false, (y & 3) === 0)
        }
      }
    }
  }

  // Striped red/cream canvas cafe awning over Building A Z-front (Z=56..67, X=84..148)
  for (let dz = 0; dz < 12; dz++) {
    const z = 67 - dz
    const y = bA.y0 + 29 - Math.floor(dz * 0.45)
    for (let x = 84; x <= 148; x++) {
      const stripe = ((x - 84) % 6) < 3
      const shade = 1.0 - dz * 0.015
      if (stripe) setVox(x, y, z, 0.72 * shade, 0.16 * shade, 0.14 * shade, MAT_ROOFING, 0.86)
      else setVox(x, y, z, 0.90 * shade, 0.86 * shade, 0.78 * shade, MAT_ROOFING, 0.84)
    }
  }

  // 3. Building B: Adjacent Variegated Terracotta Brick Apartment Building (X=156..244, Z=68..176, Y=base..94)
  // Straddles X=192, Z=128, and Y=64 sector boundaries!
  const bB = { x0: 156, x1: 244, z0: 68, z1: 176, y0: roadTopAt(156) + 2, y1: 94 }
  for (let y = bB.y0; y <= bB.y1; y++) {
    const h = y - bB.y0
    const isSlab = h === 0 || h === 26 || h === 52 || h === (bB.y1 - bB.y0)
    const course = y % 3
    for (let z = bB.z0; z <= bB.z1; z++) {
      for (let x = bB.x0; x <= bB.x1; x++) {
        const onWall = x <= bB.x0 + 2 || x >= bB.x1 - 2 || z <= bB.z0 + 2 || z >= bB.z1 - 2
        if (!onWall && !isSlab) continue
        const isOuter = x === bB.x0 || x === bB.x1 || z === bB.z0 || z === bB.z1
        const frontZ = z <= bB.z0 + 2 && x >= bB.x0 + 6 && x <= bB.x1 - 6
        const fl = h % 26
        if (frontZ && h >= 8 && h <= bB.y1 - bB.y0 - 6 && fl >= 6 && fl <= 20) {
          const bay = (x - bB.x0 - 6) % 16
          if (bay >= 2 && bay <= 11) {
            if (bay === 2 || bay === 11 || fl === 6 || fl === 20) {
              setVox(x, y, z, 0.74, 0.70, 0.63, MAT_CONCRETE, 0.78) // limestone sill/lintel
            } else if (isOuter) {
              const lit = ((Math.floor((x - bB.x0) / 16) + Math.floor(h / 26)) % 4) === 1
              setVox(
                x, y, z,
                lit ? 0.96 : 0.20,
                lit ? 0.80 : 0.27,
                lit ? 0.52 : 0.34,
                MAT_GLASS,
                0.08,
                0,
                lit ? 1.6 : 0,
                true,
              )
            }
            continue
          }
        }
        if (!onWall && isSlab) {
          setVox(x, y, z, 0.34, 0.33, 0.32, MAT_CONCRETE, 0.90)
        } else {
          // Running-bond kiln-fired terracotta brick with continuous hue/roughness variation!
          const brickId = Math.floor((x + z + (Math.floor(y / 3) % 2) * 3) / 6)
          const kiln = hash3(brickId, Math.floor(y / 3), 91)
          const mortar = course === 0 || ((x + z + (Math.floor(y / 3) % 2) * 3) % 6 === 0)
          if (mortar && isOuter) {
            setVox(x, y, z, 0.66, 0.62, 0.56, MAT_PLASTER, 0.94)
          } else {
            const r = 0.54 + 0.18 * kiln
            const g = 0.22 + 0.10 * kiln
            const b = 0.16 + 0.06 * kiln
            const rough = 0.56 + 0.28 * (1 - kiln)
            setVox(x, y, z, r, g, b, MAT_BRICK, rough, 0, 0, false, isOuter && (x & 3) === 0 && (y & 3) === 0)
          }
        }
      }
    }
  }

  // Iron fire escape balconies & thin 1-cell railings on Building B front (Z=61..67)
  for (const fy of [bB.y0 + 26, bB.y0 + 52]) {
    for (let z = 62; z <= 67; z++) {
      for (let x = 184; x <= 216; x++) {
        // Slatted deck
        if ((x & 1) === 0 || z === 62 || z === 67) {
          setVox(x, fy, z, 0.13, 0.14, 0.16, MAT_STEEL, 0.34, 0.90)
        }
        // Thin 1-cell vertical balusters & top rail
        if (z === 62 || x === 184 || x === 216) {
          setVox(x, fy + 8, z, 0.13, 0.14, 0.16, MAT_STEEL, 0.32, 0.92)
          if (((x + z) % 3) === 0) {
            for (let ry = 1; ry < 8; ry++) setVox(x, fy + ry, z, 0.14, 0.15, 0.17, MAT_STEEL, 0.36, 0.88)
          }
        }
      }
    }
  }

  // 4. Street Tree (X=56, Z=56) with variegated sunlit-to-shaded foliage (high-frequency sparse canopy!)
  const treeX = 56
  const treeZ = 56
  const treeBase = roadTopAt(treeX) + 3
  for (let y = treeBase; y < treeBase + 26; y++) {
    for (let dz = -1; dz <= 1; dz++) {
      for (let dx = -1; dx <= 1; dx++) {
        if (dx * dx + dz * dz <= 1 || y < treeBase + 6) {
          setVox(treeX + dx, y, treeZ + dz, 0.28, 0.20, 0.14, MAT_WOOD, 0.90)
        }
      }
    }
  }
  const crownY = treeBase + 30
  for (let dy = -13; dy <= 14; dy++) {
    for (let dz = -14; dz <= 14; dz++) {
      for (let dx = -14; dx <= 14; dx++) {
        const d2 = (dx * dx + dz * dz) / (14 * 14) + (dy * dy) / (13 * 13)
        const n = hash3(treeX + dx, crownY + dy, treeZ + dz)
        if (d2 <= 0.92 + 0.25 * (n - 0.5) && n > 0.26) {
          const sunLit = Math.max(0, Math.min(1, (dy + 13) / 26))
          const r = 0.14 + 0.18 * sunLit + 0.06 * n
          const g = 0.32 + 0.28 * sunLit + 0.08 * n
          const b = 0.12 + 0.09 * sunLit + 0.04 * n
          setVox(treeX + dx, crownY + dy, treeZ + dz, r, g, b, MAT_LEAVES, 0.72, 0, 0, false, (dx & 1) === 0 && (dy & 1) === 0)
        }
      }
    }
  }

  // 5. Classic Cast-Iron Streetlamp (X=154, Z=50) + Red Fire Hydrant (X=76, Z=48)
  const lampBase = roadTopAt(154) + 3
  for (let y = lampBase; y < lampBase + 38; y++) {
    setVox(154, y, 50, 0.14, 0.19, 0.17, MAT_STEEL, 0.30, 0.85)
    if (y < lampBase + 8) {
      setVox(153, y, 50, 0.14, 0.19, 0.17, MAT_STEEL, 0.30, 0.85)
      setVox(155, y, 50, 0.14, 0.19, 0.17, MAT_STEEL, 0.30, 0.85)
    }
  }
  for (let dz = -1; dz <= 1; dz++) {
    for (let dx = -1; dx <= 1; dx++) {
      for (let dy = 0; dy <= 2; dy++) {
        setVox(154 + dx, lampBase + 38 + dy, 50 + dz, 1.0, 0.92, 0.72, MAT_LAMP, 0.15, 0, 3.6)
      }
    }
  }
  const hydBase = roadTopAt(76) + 3
  for (let y = hydBase; y < hydBase + 7; y++) {
    for (let dz = -1; dz <= 1; dz++) {
      for (let dx = -1; dx <= 1; dx++) {
        if (Math.abs(dx) + Math.abs(dz) <= 1 || y === hydBase + 4) {
          setVox(76 + dx, y, 48 + dz, 0.78, 0.14, 0.12, MAT_STEEL, 0.26, 0.65)
        }
      }
    }
  }

  // 6. Roof HVAC & Copper Skylight Trim (crossing Y=64 sector boundary on Building A roof)
  for (let z = 96; z <= 122; z++) {
    for (let x = 96; x <= 124; x++) {
      const border = x === 96 || x === 124 || z === 96 || z === 122
      for (let y = bA.y1 + 1; y <= bA.y1 + 8; y++) {
        if (border || y === bA.y1 + 8) {
          // Patinated copper/bronze rooftop trim (high metallic + subtle teal-copper patina)
          const pat = noise2(x * 0.2, z * 0.2)
          setVox(x, y, z, 0.48 - 0.18 * pat, 0.56 + 0.10 * pat, 0.44 + 0.08 * pat, MAT_STEEL, 0.25 + 0.25 * pat, 0.85)
        }
      }
    }
  }

  return { attrs, colorSamples, solidVoxels }
}

/** Finds the closest 256-color palette index (1..255) to an sRGB color for faithful legacy Kind quantization. */
function makePaletteQuantizer(): {
  readonly paletteLin: Float32Array<ArrayBuffer>
  readonly quantize: (rSrgb: number, gSrgb: number, bSrgb: number) => number
} {
  const paletteLin = palette()
  const palSrgb = new Float32Array(256 * 3)
  for (let i = 1; i < 256; i++) {
    palSrgb[i * 3] = paletteLin[i * 4] ** (1 / 2.2)
    palSrgb[i * 3 + 1] = paletteLin[i * 4 + 1] ** (1 / 2.2)
    palSrgb[i * 3 + 2] = paletteLin[i * 4 + 2] ** (1 / 2.2)
  }
  const cache = new Map<number, number>()
  const quantize = (rSrgb: number, gSrgb: number, bSrgb: number): number => {
    const key = (Math.round(rSrgb * 31) << 11) | (Math.round(gSrgb * 63) << 5) | Math.round(bSrgb * 31)
    const hit = cache.get(key)
    if (hit !== undefined) return hit
    let best = 1
    let bestD = Infinity
    for (let i = 1; i < 256; i++) {
      const dr = rSrgb - palSrgb[i * 3]
      const dg = gSrgb - palSrgb[i * 3 + 1]
      const db = bSrgb - palSrgb[i * 3 + 2]
      const d = dr * dr * 0.299 + dg * dg * 0.587 + db * db * 0.114
      if (d < bestD) {
        bestD = d
        best = i
      }
    }
    cache.set(key, best)
    return best
  }
  return { paletteLin, quantize }
}

export interface ColorFidelityStats {
  readonly rgb565Rmse: number
  readonly palette256Rmse: number
  readonly improvementRatio: number
  readonly sampleCount: number
}

/** Measures sRGB RMSE against unquantized authored facade colors: RGB565 vs legacy 256-color palette. */
export function measureColorFidelity(block: ShowcaseBlock): ColorFidelityStats {
  const { paletteLin, quantize } = makePaletteQuantizer()
  let err565 = 0
  let err256 = 0
  const n = block.colorSamples.length
  for (let i = 0; i < n; i++) {
    const s = block.colorSamples[i]
    const u = unpackSurfaceAttr(s.attr)
    err565 += (s.rSrgb - u.rSrgb) ** 2 + (s.gSrgb - u.gSrgb) ** 2 + (s.bSrgb - u.bSrgb) ** 2
    const ci = quantize(s.rSrgb, s.gSrgb, s.bSrgb)
    const pr = paletteLin[ci * 4] ** (1 / 2.2)
    const pg = paletteLin[ci * 4 + 1] ** (1 / 2.2)
    const pb = paletteLin[ci * 4 + 2] ** (1 / 2.2)
    err256 += (s.rSrgb - pr) ** 2 + (s.gSrgb - pg) ** 2 + (s.bSrgb - pb) ** 2
  }
  const rgb565Rmse = Math.sqrt(err565 / Math.max(1, n * 3))
  const palette256Rmse = Math.sqrt(err256 / Math.max(1, n * 3))
  return {
    rgb565Rmse,
    palette256Rmse,
    improvementRatio: palette256Rmse / Math.max(1e-9, rgb565Rmse),
    sampleCount: n,
  }
}

export interface BrickmapPackedBlock {
  /** 32 SectorHeaders * 12 u32 (48 B each). */
  readonly sectorHeaders: Uint32Array<ArrayBuffer>
  /** Non-empty MidNodes * 8 u32 (32 B each). */
  readonly midNodes: Uint32Array<ArrayBuffer>
  /** Sparse brick-ID indirection tables: 64 u32 per non-empty MidNode. */
  readonly brickTable: Uint32Array<ArrayBuffer>
  /** Decoupled hot Topology Pool: 4 u32 (16 B) per allocated brick. */
  readonly brickTopo: Uint32Array<ArrayBuffer>
  /** Diagnostic discrete majority-vote `most()` attr per brick (NOT counted in production Brickmap VRAM). */
  readonly brickMost: Uint32Array<ArrayBuffer>
  /** Decoupled Surface Attribute Pool (PALETTE4=8 u32, PALETTE16=24 u32, DIRECT=64 u32). */
  readonly attrPool: Uint32Array<ArrayBuffer>
  /** Spare attribute pool capacity reserved for in-place GPU promotion (UNIFORM -> PALETTE4). */
  readonly attrUsedWords: number
  readonly sectorCount: number
  readonly nonEmptySectors: number
  readonly midCount: number
  readonly brickCount: number
  readonly modeCounts: readonly [number, number, number, number]
  readonly stats: {
    readonly sectorHeaderBytes: number
    readonly midNodeBytes: number
    readonly brickTableBytes: number
    readonly brickTopoBytes: number
    readonly attrPoolBytes: number
    readonly totalProductionBytes: number
    readonly bytesPerSectorAll: number
    readonly bytesPerSectorNonEmpty: number
    readonly packMs: number
  }
}

/** Majority-vote helper matching core/src/tree.rs:256 `most()` (count all first, then pick max in first-occurrence order). */
function majorityAttr(list: readonly number[]): number {
  const counts = new Map<number, number>()
  for (let i = 0; i < list.length; i++) {
    const v = list[i]
    counts.set(v, (counts.get(v) ?? 0) + 1)
  }
  let best = 0
  let bestCount = 0
  for (const [v, c] of counts) {
    if (c > bestCount) {
      bestCount = c
      best = v
    }
  }
  return best
}

/** Area-averaged linear RGB + roughness/metallic/emissive mip for a set of solid SurfaceAttrs. */
function areaAverageBrick(list: readonly number[]): number {
  if (list.length === 0) return 0
  let rSum = 0
  let gSum = 0
  let bSum = 0
  let roughSum = 0
  let metalSum = 0
  let emiSum = 0
  let transCount = 0
  const matCounts = new Uint8Array(16)
  for (let i = 0; i < list.length; i++) {
    const u = unpackSurfaceAttr(list[i])
    rSum += u.rLin
    gSum += u.gLin
    bSum += u.bLin
    roughSum += u.roughness
    metalSum += u.metallic
    emiSum += u.emissive
    if (u.translucent) transCount++
    matCounts[u.mat]++
  }
  const inv = 1 / list.length
  let domMat = 1
  let domCount = 0
  for (let m = 1; m < 16; m++) {
    if (matCounts[m] > domCount) {
      domCount = matCounts[m]
      domMat = m
    }
  }
  return packSurfaceAttr(
    (rSum * inv) ** (1 / 2.2),
    (gSum * inv) ** (1 / 2.2),
    (bSum * inv) ** (1 / 2.2),
    domMat,
    roughSum * inv,
    metalSum * inv,
    emiSum * inv,
    false,
    transCount * 2 >= list.length,
  )
}

/** Packs the dense 32-sector showcase block into the decoupled Brickmap GPU buffer layout. */
export function packBrickmapBlock(attrs: Uint32Array): BrickmapPackedBlock {
  const t0 = performance.now()
  const sectorHeaders = new Uint32Array(new ArrayBuffer(BLOCK_SECTORS * 12 * 4))
  const midNodesArr: number[] = []
  const brickTableArr: number[] = []
  const brickTopoArr: number[] = []
  const brickMostArr: number[] = []
  const attrPoolArr: number[] = []
  const modeCounts: [number, number, number, number] = [0, 0, 0, 0]

  let nonEmptySectors = 0
  let midCount = 0
  let brickCount = 0

  const brickVals: number[] = []
  const brickUniq: number[] = []
  const brickVoxelIdx = new Uint8Array(64)
  const attrDedup = new Map<string, number>()
  const dedupAttrBlock = (words: readonly number[]): number => {
    const key = words.join(',')
    const hit = attrDedup.get(key)
    if (hit !== undefined) return hit
    const off = attrPoolArr.length
    attrDedup.set(key, off)
    for (let i = 0; i < words.length; i++) attrPoolArr.push(words[i])
    return off
  }

  for (let sy = 0; sy < BLOCK_SECTORS_Y; sy++) {
    for (let sz = 0; sz < BLOCK_SECTORS_Z; sz++) {
      for (let sx = 0; sx < BLOCK_SECTORS_X; sx++) {
        const sectorId = sx + BLOCK_SECTORS_X * (sz + BLOCK_SECTORS_Z * sy)
        const shBase = sectorId * 12
        const ox = sx * SECTOR_SIDE
        const oy = sy * SECTOR_SIDE
        const oz = sz * SECTOR_SIDE

        let rootLo = 0
        let rootHi = 0
        let sectorSolid = 0
        let secRLin = 0
        let secGLin = 0
        let secBLin = 0
        let secRough = 0
        let secMetal = 0
        let secEmi = 0
        const secMatCounts = new Uint32Array(16)
        const secMostCandidates: number[] = []

        const sectorMidStart = midCount
        // Pre-reserve 64 mid slots if the sector turns out non-empty; scan mids first.
        let sectorHasAny = false
        const localMids: {
          maskLo: number
          maskHi: number
          brickTableOff: number
          solidCount: number
          mipRgba: number
          mipMat: number
          mostAttr: number
        }[] = new Array(MIDS_PER_SECTOR)

        for (let my = 0; my < 4; my++) {
          for (let mz = 0; mz < 4; mz++) {
            for (let mx = 0; mx < 4; mx++) {
              const midBit = mx + 4 * mz + 16 * my
              const mox = ox + mx * MID_SIDE
              const moy = oy + my * MID_SIDE
              const moz = oz + mz * MID_SIDE

              let midMaskLo = 0
              let midMaskHi = 0
              let midSolid = 0
              let midRLin = 0
              let midGLin = 0
              let midBLin = 0
              let midRough = 0
              let midMetal = 0
              let midEmi = 0
              const midMatCounts = new Uint32Array(16)
              const midMostList: number[] = []
              let tableBase = INVALID_OFFSET

              for (let by = 0; by < 4; by++) {
                for (let bz = 0; bz < 4; bz++) {
                  for (let bx = 0; bx < 4; bx++) {
                    const brickBit = bx + 4 * bz + 16 * by
                    const box = mox + bx * BRICK_SIDE
                    const boy = moy + by * BRICK_SIDE
                    const boz = moz + bz * BRICK_SIDE

                    let occLo = 0
                    let occHi = 0
                    brickVals.length = 0
                    brickUniq.length = 0

                    for (let ly = 0; ly < 4; ly++) {
                      const wy = boy + ly
                      const yOff = wy * BLOCK_DIM_Z * BLOCK_DIM_X
                      for (let lz = 0; lz < 4; lz++) {
                        const wz = boz + lz
                        const rowOff = yOff + wz * BLOCK_DIM_X + box
                        for (let lx = 0; lx < 4; lx++) {
                          const v = attrs[rowOff + lx]
                          if (v !== 0) {
                            const bit = lx + 4 * lz + 16 * ly
                            if (bit < 32) occLo |= 1 << bit
                            else occHi |= 1 << (bit - 32)
                            brickVals.push(v)
                            let pIdx = brickUniq.indexOf(v)
                            if (pIdx < 0 && brickUniq.length <= 16) {
                              pIdx = brickUniq.length
                              brickUniq.push(v)
                            }
                            brickVoxelIdx[bit] = pIdx >= 0 ? pIdx : 0
                          } else {
                            brickVoxelIdx[lx + 4 * lz + 16 * ly] = 0
                          }
                        }
                      }
                    }

                    if (brickVals.length === 0) continue

                    if (tableBase === INVALID_OFFSET) {
                      tableBase = brickTableArr.length
                      for (let k = 0; k < BRICKS_PER_MID; k++) brickTableArr.push(INVALID_OFFSET)
                    }

                    const bId = brickCount++
                    brickTableArr[tableBase + brickBit] = bId
                    if (brickBit < 32) midMaskLo |= 1 << brickBit
                    else midMaskHi |= 1 << (brickBit - 32)

                    const mipAttr = brickUniq.length === 1 ? brickUniq[0] : areaAverageBrick(brickVals)
                    const mostVal = brickUniq.length === 1 ? brickUniq[0] : majorityAttr(brickVals)
                    brickMostArr.push(mostVal)

                    let attrRef = 0
                    if (brickUniq.length === 1) {
                      modeCounts[ATTR_MODE_UNIFORM]++
                      attrRef = (ATTR_MODE_UNIFORM << 30) >>> 0
                    } else if (brickUniq.length <= 4) {
                      modeCounts[ATTR_MODE_PALETTE4]++
                      const blk: number[] = []
                      for (let k = 0; k < 4; k++) blk.push(brickUniq[k] ?? brickUniq[0])
                      for (let w = 0; w < 4; w++) {
                        let word = 0
                        for (let k = 0; k < 16; k++) {
                          word |= (brickVoxelIdx[w * 16 + k] & 3) << (k * 2)
                        }
                        blk.push(word >>> 0)
                      }
                      const off = dedupAttrBlock(blk)
                      attrRef = ((ATTR_MODE_PALETTE4 << 30) | off) >>> 0
                    } else if (brickUniq.length <= 16) {
                      modeCounts[ATTR_MODE_PALETTE16]++
                      const blk: number[] = []
                      for (let k = 0; k < 16; k++) blk.push(brickUniq[k] ?? brickUniq[0])
                      for (let w = 0; w < 8; w++) {
                        let word = 0
                        for (let k = 0; k < 8; k++) {
                          word |= (brickVoxelIdx[w * 8 + k] & 15) << (k * 4)
                        }
                        blk.push(word >>> 0)
                      }
                      const off = dedupAttrBlock(blk)
                      attrRef = ((ATTR_MODE_PALETTE16 << 30) | off) >>> 0
                    } else {
                      modeCounts[ATTR_MODE_DIRECT]++
                      const blk: number[] = []
                      for (let ly = 0; ly < 4; ly++) {
                        const yOff = (boy + ly) * BLOCK_DIM_Z * BLOCK_DIM_X
                        for (let lz = 0; lz < 4; lz++) {
                          const rowOff = yOff + (boz + lz) * BLOCK_DIM_X + box
                          for (let lx = 0; lx < 4; lx++) {
                            blk.push(attrs[rowOff + lx])
                          }
                        }
                      }
                      const off = dedupAttrBlock(blk)
                      attrRef = ((ATTR_MODE_DIRECT << 30) | off) >>> 0
                    }

                    brickTopoArr.push(occLo >>> 0, occHi >>> 0, attrRef >>> 0, mipAttr >>> 0)

                    const uMip = unpackSurfaceAttr(mipAttr)
                    const cnt = brickVals.length
                    midSolid += cnt
                    midRLin += uMip.rLin * cnt
                    midGLin += uMip.gLin * cnt
                    midBLin += uMip.bLin * cnt
                    midRough += uMip.roughness * cnt
                    midMetal += uMip.metallic * cnt
                    midEmi += uMip.emissive * cnt
                    midMatCounts[uMip.mat] += cnt
                    midMostList.push(mostVal)
                  }
                }
              }

              if (midSolid > 0) {
                sectorHasAny = true
                if (midBit < 32) rootLo |= 1 << midBit
                else rootHi |= 1 << (midBit - 32)
                const invM = 1 / midSolid
                let domMat = 1
                let domCnt = 0
                for (let m = 1; m < 16; m++) {
                  if (midMatCounts[m] > domCnt) {
                    domCnt = midMatCounts[m]
                    domMat = m
                  }
                }
                const midMost = majorityAttr(midMostList)
                localMids[midBit] = {
                  maskLo: midMaskLo >>> 0,
                  maskHi: midMaskHi >>> 0,
                  brickTableOff: tableBase,
                  solidCount: midSolid,
                  mipRgba: packRgba8(midRLin * invM, midGLin * invM, midBLin * invM, midSolid / 4096),
                  mipMat: packMipMat(midRough * invM, midMetal * invM, midEmi * invM, domMat),
                  mostAttr: midMost,
                }
                sectorSolid += midSolid
                secRLin += midRLin
                secGLin += midGLin
                secBLin += midBLin
                secRough += midRough
                secMetal += midMetal
                secEmi += midEmi
                secMatCounts[domMat] += midSolid
                secMostCandidates.push(midMost)
              } else {
                localMids[midBit] = {
                  maskLo: 0,
                  maskHi: 0,
                  brickTableOff: INVALID_OFFSET,
                  solidCount: 0,
                  mipRgba: 0,
                  mipMat: 0,
                  mostAttr: 0,
                }
              }
            }
          }
        }

        if (sectorHasAny) {
          nonEmptySectors++
          for (let m = 0; m < MIDS_PER_SECTOR; m++) {
            const mn = localMids[m]
            const ownerFlags = ((sectorId & 0xffff) | ((m & 63) << 16)) >>> 0
            midNodesArr.push(
              mn.maskLo,
              mn.maskHi,
              mn.brickTableOff,
              mn.solidCount,
              mn.mipRgba,
              mn.mipMat,
              mn.mostAttr,
              ownerFlags,
            )
          }
          midCount += MIDS_PER_SECTOR
          const invS = 1 / sectorSolid
          let domMat = 1
          let domCnt = 0
          for (let m = 1; m < 16; m++) {
            if (secMatCounts[m] > domCnt) {
              domCnt = secMatCounts[m]
              domMat = m
            }
          }
          sectorHeaders[shBase] = rootLo >>> 0
          sectorHeaders[shBase + 1] = rootHi >>> 0
          sectorHeaders[shBase + 2] = sectorMidStart >>> 0
          sectorHeaders[shBase + 3] = 1
          sectorHeaders[shBase + 4] = packRgba8(secRLin * invS, secGLin * invS, secBLin * invS, sectorSolid / 262144)
          sectorHeaders[shBase + 5] = packMipMat(secRough * invS, secMetal * invS, secEmi * invS, domMat)
          sectorHeaders[shBase + 6] = majorityAttr(secMostCandidates)
          sectorHeaders[shBase + 7] = sectorSolid >>> 0
          sectorHeaders[shBase + 8] = INVALID_OFFSET
        } else {
          sectorHeaders[shBase + 2] = INVALID_OFFSET
          sectorHeaders[shBase + 8] = INVALID_OFFSET
        }
      }
    }
  }

  const attrUsedWords = attrPoolArr.length
  // Reserve small headroom (2048 words = 8 KiB) for in-place GPU attribute promotion during blast scorching.
  const attrAllocWords = Math.max(256, attrUsedWords + 2048)
  const attrPool = new Uint32Array(new ArrayBuffer(attrAllocWords * 4))
  attrPool.set(attrPoolArr)

  const midNodes = new Uint32Array(new ArrayBuffer(Math.max(8, midNodesArr.length) * 4))
  midNodes.set(midNodesArr)

  const brickTable = new Uint32Array(new ArrayBuffer(Math.max(4, brickTableArr.length) * 4))
  brickTable.set(brickTableArr)

  const brickTopo = new Uint32Array(new ArrayBuffer(Math.max(4, brickTopoArr.length) * 4))
  brickTopo.set(brickTopoArr)

  const brickMost = new Uint32Array(new ArrayBuffer(Math.max(4, brickMostArr.length) * 4))
  brickMost.set(brickMostArr)

  const sectorHeaderBytes = sectorHeaders.byteLength
  const midNodeBytes = midNodesArr.length * 4
  const brickTableBytes = brickTableArr.length * 4
  const brickTopoBytes = brickTopoArr.length * 4
  const attrPoolBytes = attrUsedWords * 4
  const totalProductionBytes = sectorHeaderBytes + midNodeBytes + brickTableBytes + brickTopoBytes + attrPoolBytes

  return {
    sectorHeaders,
    midNodes,
    brickTable,
    brickTopo,
    brickMost,
    attrPool,
    attrUsedWords,
    sectorCount: BLOCK_SECTORS,
    nonEmptySectors,
    midCount,
    brickCount,
    modeCounts,
    stats: {
      sectorHeaderBytes,
      midNodeBytes,
      brickTableBytes,
      brickTopoBytes,
      attrPoolBytes,
      totalProductionBytes,
      bytesPerSectorAll: totalProductionBytes / BLOCK_SECTORS,
      bytesPerSectorNonEmpty: totalProductionBytes / Math.max(1, nonEmptySectors),
      packMs: performance.now() - t0,
    },
  }
}

export interface Legacy64TreePackedBlock {
  /** Root word offset per sector in `pool` (0 = empty, or entry index >= 4; UNIFORM bit if whole sector uniform). */
  readonly sectorRoots: Uint32Array<ArrayBuffer>
  /** Exact core/src/tree.rs 4-word node + packed u16 Kind pool (starts at word 4 so 0 means empty). */
  readonly pool: Uint32Array<ArrayBuffer>
  readonly paletteLin: Float32Array<ArrayBuffer>
  readonly stats: {
    readonly poolWords: number
    readonly totalBytes: number
    readonly bytesPerSectorAll: number
    readonly bytesPerSectorNonEmpty: number
    readonly packMs: number
  }
}

const UNIFORM_BIT = 0x80000000

/**
 * Packs the exact same 32-sector block using Voxelwright's current `engine/core/src/tree.rs`
 * 4-word 64-tree layout (64-bit masks, uniform folding, 16-bit Kind quantization to 256-color palette,
 * `most()` majority-vote coarse kinds, and leaf kind deduplication) for apples-to-apples VRAM & raymarch comparison.
 */
export function packLegacy64TreeBlock(attrs: Uint32Array): Legacy64TreePackedBlock {
  const t0 = performance.now()
  const { paletteLin, quantize } = makePaletteQuantizer()
  const sectorRoots = new Uint32Array(new ArrayBuffer(BLOCK_SECTORS * 4))
  // Word 0..3 reserved as empty sentinel (matching world.ts pool layout).
  const poolArr: number[] = [0, 0, 0, 0]
  let nonEmptySectors = 0

  for (let sy = 0; sy < BLOCK_SECTORS_Y; sy++) {
    for (let sz = 0; sz < BLOCK_SECTORS_Z; sz++) {
      for (let sx = 0; sx < BLOCK_SECTORS_X; sx++) {
        const sectorId = sx + BLOCK_SECTORS_X * (sz + BLOCK_SECTORS_Z * sy)
        const ox = sx * SECTOR_SIDE
        const oy = sy * SECTOR_SIDE
        const oz = sz * SECTOR_SIDE

        const sectorWords = packSingleLegacySector(attrs, ox, oy, oz, quantize)
        if (sectorWords.length === 0) {
          sectorRoots[sectorId] = 0
        } else {
          nonEmptySectors++
          sectorRoots[sectorId] = poolArr.length >>> 0
          for (let i = 0; i < sectorWords.length; i++) poolArr.push(sectorWords[i])
        }
      }
    }
  }

  const pool = new Uint32Array(new ArrayBuffer(poolArr.length * 4))
  pool.set(poolArr)
  const totalBytes = pool.byteLength + sectorRoots.byteLength
  return {
    sectorRoots,
    pool,
    paletteLin,
    stats: {
      poolWords: poolArr.length,
      totalBytes,
      bytesPerSectorAll: totalBytes / BLOCK_SECTORS,
      bytesPerSectorNonEmpty: totalBytes / Math.max(1, nonEmptySectors),
      packMs: performance.now() - t0,
    },
  }
}

/** Packs one 64x64x64 sector into `core/src/tree.rs`'s 4-word node layout with leaf deduplication. */
export function packSingleLegacySector(
  attrs: Uint32Array,
  ox: number,
  oy: number,
  oz: number,
  quantize: (r: number, g: number, b: number) => number,
): number[] {
  interface LeafNode {
    maskLo: number
    maskHi: number
    uniform: boolean
    kind: number
    kinds: number[]
  }
  interface MidNodeLegacy {
    maskLo: number
    maskHi: number
    uniform: boolean
    kind: number
    leaves: LeafNode[]
  }

  let rootLo = 0
  let rootHi = 0
  const mids: MidNodeLegacy[] = []
  const rootKinds: number[] = []
  let rootAllUniform = true
  let rootUniformKind = -1

  for (let my = 0; my < 4; my++) {
    for (let mz = 0; mz < 4; mz++) {
      for (let mx = 0; mx < 4; mx++) {
        const midBit = mx + 4 * mz + 16 * my
        const mox = ox + mx * 16
        const moy = oy + my * 16
        const moz = oz + mz * 16

        let midLo = 0
        let midHi = 0
        const leaves: LeafNode[] = []
        const midKinds: number[] = []
        let midAllUniform = true
        let midUniformKind = -1

        for (let by = 0; by < 4; by++) {
          for (let bz = 0; bz < 4; bz++) {
            for (let bx = 0; bx < 4; bx++) {
              const leafBit = bx + 4 * bz + 16 * by
              const box = mox + bx * 4
              const boy = moy + by * 4
              const boz = moz + bz * 4

              let occLo = 0
              let occHi = 0
              const kinds: number[] = []
              let firstKind = -1
              let same = true

              for (let ly = 0; ly < 4; ly++) {
                const yOff = (boy + ly) * BLOCK_DIM_Z * BLOCK_DIM_X
                for (let lz = 0; lz < 4; lz++) {
                  const rowOff = yOff + (boz + lz) * BLOCK_DIM_X + box
                  for (let lx = 0; lx < 4; lx++) {
                    const a = attrs[rowOff + lx]
                    if (a !== 0) {
                      const u = unpackSurfaceAttr(a)
                      const ci = quantize(u.rSrgb, u.gSrgb, u.bSrgb)
                      const k = (u.mat & 15) | ((ci & 255) << 8)
                      const bit = lx + 4 * lz + 16 * ly
                      if (bit < 32) occLo |= 1 << bit
                      else occHi |= 1 << (bit - 32)
                      kinds.push(k)
                      if (firstKind < 0) firstKind = k
                      else if (k !== firstKind) same = false
                    }
                  }
                }
              }

              if (kinds.length === 0) {
                midAllUniform = false
                continue
              }
              if (leafBit < 32) midLo |= 1 << leafBit
              else midHi |= 1 << (leafBit - 32)

              const isUniformLeaf = kinds.length === 64 && same
              const leafKind = same ? firstKind : majorityAttr(kinds)
              if (!isUniformLeaf) midAllUniform = false
              else if (midUniformKind < 0) midUniformKind = leafKind
              else if (midUniformKind !== leafKind) midAllUniform = false

              midKinds.push(leafKind)
              leaves.push({ maskLo: occLo >>> 0, maskHi: occHi >>> 0, uniform: isUniformLeaf, kind: leafKind, kinds })
            }
          }
        }

        if (leaves.length === 0) {
          rootAllUniform = false
          continue
        }
        if (midBit < 32) rootLo |= 1 << midBit
        else rootHi |= 1 << (midBit - 32)
        const isUniformMid = leaves.length === 64 && midAllUniform
        const midKind = isUniformMid ? midUniformKind : majorityAttr(midKinds)
        if (!isUniformMid) rootAllUniform = false
        else if (rootUniformKind < 0) rootUniformKind = midKind
        else if (rootUniformKind !== midKind) rootAllUniform = false
        rootKinds.push(midKind)
        mids.push({ maskLo: midLo >>> 0, maskHi: midHi >>> 0, uniform: isUniformMid, kind: midKind, leaves })
      }
    }
  }

  if (mids.length === 0) return []
  const rootUniform = mids.length === 64 && rootAllUniform
  const rootKind = rootUniform ? rootUniformKind : majorityAttr(rootKinds)
  if (rootUniform) {
    return [0xffffffff, 0xffffffff, 0, (rootKind | UNIFORM_BIT) >>> 0]
  }

  // Emit root (4 words), then mids (4 words each), then deduplicated leaf-node sequences (matching tree.rs:788-794),
  // then deduplicated packed u16 kind slices.
  const out: number[] = [rootLo >>> 0, rootHi >>> 0, 4, rootKind & 0xffff]
  const midStart = out.length
  for (let i = 0; i < mids.length; i++) out.push(0, 0, 0, 0)

  // First, pre-intern each leaf's packed u16 kind slice so identical leaf-node sequences share both kinds and leaf headers.
  const kindDedup = new Map<string, number>()
  const kindsPool: number[] = []
  const leafKindRel = new Map<LeafNode, number>()
  for (let i = 0; i < mids.length; i++) {
    const m = mids[i]
    if (m.uniform) continue
    for (let j = 0; j < m.leaves.length; j++) {
      const lf = m.leaves[j]
      if (lf.uniform) continue
      const packed: number[] = []
      for (let k = 0; k < lf.kinds.length; k += 2) {
        const a = lf.kinds[k] & 0xffff
        const b = k + 1 < lf.kinds.length ? (lf.kinds[k + 1] & 0xffff) : 0
        packed.push((a | (b << 16)) >>> 0)
      }
      const key = packed.join(',')
      let off = kindDedup.get(key)
      if (off === undefined) {
        off = kindsPool.length
        kindDedup.set(key, off)
        for (let w = 0; w < packed.length; w++) kindsPool.push(packed[w])
      }
      leafKindRel.set(lf, off)
    }
  }

  const leafSeqDedup = new Map<string, number>()
  const leafNodesNeedingKindBase: number[] = []
  for (let i = 0; i < mids.length; i++) {
    const m = mids[i]
    const mp = midStart + i * 4
    if (m.uniform) {
      out[mp] = 0xffffffff
      out[mp + 1] = 0xffffffff
      out[mp + 2] = 0
      out[mp + 3] = (m.kind | UNIFORM_BIT) >>> 0
    } else {
      const seqWords: number[] = []
      const nonUniformLocalIdx: number[] = []
      for (let j = 0; j < m.leaves.length; j++) {
        const lf = m.leaves[j]
        if (lf.uniform) {
          seqWords.push(0xffffffff, 0xffffffff, 0, (lf.kind | UNIFORM_BIT) >>> 0)
        } else {
          nonUniformLocalIdx.push(seqWords.length)
          seqWords.push(lf.maskLo, lf.maskHi, leafKindRel.get(lf) ?? 0, lf.kind & 0xffff)
        }
      }
      const seqKey = seqWords.join(',')
      let lStart = leafSeqDedup.get(seqKey)
      if (lStart === undefined) {
        lStart = out.length
        leafSeqDedup.set(seqKey, lStart)
        for (let k = 0; k < nonUniformLocalIdx.length; k++) {
          leafNodesNeedingKindBase.push(lStart + nonUniformLocalIdx[k] + 2)
        }
        for (let w = 0; w < seqWords.length; w++) out.push(seqWords[w])
      }
      out[mp] = m.maskLo
      out[mp + 1] = m.maskHi
      out[mp + 2] = lStart >>> 0
      out[mp + 3] = m.kind & 0xffff
    }
  }

  const kindsBaseOffset = out.length
  for (let i = 0; i < leafNodesNeedingKindBase.length; i++) {
    const pos = leafNodesNeedingKindBase[i]
    out[pos] = (kindsBaseOffset + out[pos]) >>> 0
  }
  for (let i = 0; i < kindsPool.length; i++) out.push(kindsPool[i])

  return out
}

export interface CpuBlastReference {
  readonly touchedSectors: number[]
  readonly touchedBricks: number
  readonly carvedVoxels: number
  /** Time to rebuild all touched sectors into legacy 64-trees on CPU (what production workers do today). */
  readonly cpuFullSectorRebuildMs: number
  /** Bytes that full-sector rebuild must upload to GPU. */
  readonly fullSectorUploadBytes: number
  /** Compact delta-brick upload payload bytes (brickId + 8B occMask + 4B mipAttr = 16 B/dirty brick). */
  readonly deltaBrickSyncBytes: number
}

/**
 * Applies the exact same cross-sector material-weighted blast on a CPU copy of `attrs`
 * to (a) verify GPU compute blast bit-for-bit parity, and (b) measure genuine CPU full-sector rebuild time + upload bytes.
 */
export function runCpuBlastReference(
  sourceAttrs: Uint32Array,
  cx: number,
  cy: number,
  cz: number,
  radius: number,
  seed: number,
): { readonly mutatedAttrs: Uint32Array<ArrayBuffer>; readonly ref: CpuBlastReference } {
  const mutatedAttrs = new Uint32Array(new ArrayBuffer(sourceAttrs.byteLength))
  mutatedAttrs.set(sourceAttrs)

  const maxR = Math.ceil((radius * 44) / 16) + 4
  const x0 = Math.max(0, Math.floor(cx - maxR))
  const x1 = Math.min(BLOCK_DIM_X - 1, Math.ceil(cx + maxR))
  const y0 = Math.max(0, Math.floor(cy - maxR))
  const y1 = Math.min(BLOCK_DIM_Y - 1, Math.ceil(cy + maxR))
  const z0 = Math.max(0, Math.floor(cz - maxR))
  const z1 = Math.min(BLOCK_DIM_Z - 1, Math.ceil(cz + maxR))

  const touchedSectorSet = new Set<number>()
  const touchedBrickSet = new Set<number>()
  let carvedVoxels = 0

  for (let y = y0; y <= y1; y++) {
    const dy = y + 0.5 - cy
    const yOff = y * BLOCK_DIM_Z * BLOCK_DIM_X
    for (let z = z0; z <= z1; z++) {
      const dz = z + 0.5 - cz
      const rowOff = yOff + z * BLOCK_DIM_X
      for (let x = x0; x <= x1; x++) {
        const a = mutatedAttrs[rowOff + x]
        if (a === 0) continue
        const mat = (a >>> 16) & 15
        const gives = MAT_GIVES[mat] ?? 16
        const crumb = MAT_CRUMBLES[mat] ?? 4
        const h = crumbleHash(x, y, z, seed) / 255
        const effR = radius * (gives / 16) + radius * (crumb / 16) * (h - 0.5)
        const dx = x + 0.5 - cx
        const dist2 = dx * dx + dy * dy + dz * dz
        if (dist2 <= effR * effR) {
          mutatedAttrs[rowOff + x] = 0
          carvedVoxels++
          const sx = x >> 6
          const sy = y >> 6
          const sz = z >> 6
          touchedSectorSet.add(sx + BLOCK_SECTORS_X * (sz + BLOCK_SECTORS_Z * sy))
          touchedBrickSet.add((x >> 2) + 64 * ((z >> 2) + 64 * (y >> 2)))
        }
      }
    }
  }

  // Time a genuine full-sector CPU rebuild of every touched sector (matching current worker pipeline).
  const { quantize } = makePaletteQuantizer()
  const touchedSectors = [...touchedSectorSet].sort((a, b) => a - b)
  const tRebuild0 = performance.now()
  let fullSectorWords = 0
  for (let i = 0; i < touchedSectors.length; i++) {
    const sid = touchedSectors[i]
    const sx = sid % BLOCK_SECTORS_X
    const sz = Math.floor(sid / BLOCK_SECTORS_X) % BLOCK_SECTORS_Z
    const sy = Math.floor(sid / (BLOCK_SECTORS_X * BLOCK_SECTORS_Z))
    const words = packSingleLegacySector(mutatedAttrs, sx * SECTOR_SIDE, sy * SECTOR_SIDE, sz * SECTOR_SIDE, quantize)
    fullSectorWords += words.length
  }
  const cpuFullSectorRebuildMs = performance.now() - tRebuild0

  return {
    mutatedAttrs,
    ref: {
      touchedSectors,
      touchedBricks: touchedBrickSet.size,
      carvedVoxels,
      cpuFullSectorRebuildMs,
      fullSectorUploadBytes: fullSectorWords * 4,
      // 16 bytes per dirty brick: brickId (4B) + new occLo/occHi (8B) + new mipAttr (4B)
      deltaBrickSyncBytes: touchedBrickSet.size * 16,
    },
  }
}

/**
 * Serializes a compact GPU->CPU / network delta brick packet (header + 16 B per dirty brick).
 * Demonstrates the delta-sync wire format proposed for #1505 `VoxelWorldSource`.
 */
export function encodeDirtyBrickDelta(
  dirtyBrickIds: Uint32Array,
  dirtyCount: number,
  brickTopo: Uint32Array,
): Uint32Array<ArrayBuffer> {
  const n = Math.min(dirtyCount, dirtyBrickIds.length)
  // Header: magic ('BMD1' = 0x31444d42), version=1, count, reserved
  const out = new Uint32Array(new ArrayBuffer((4 + n * 4) * 4))
  out[0] = 0x31444d42
  out[1] = 1
  out[2] = n >>> 0
  out[3] = 0
  for (let i = 0; i < n; i++) {
    const bId = dirtyBrickIds[i]
    const src = bId * 4
    const dst = 4 + i * 4
    out[dst] = bId >>> 0
    out[dst + 1] = brickTopo[src]
    out[dst + 2] = brickTopo[src + 1]
    out[dst + 3] = brickTopo[src + 3]
  }
  return out
}

/**
 * Applies a `BMD1` delta brick packet onto a receiver's `BrickTopo` array and returns how many bricks were updated.
 */
export function applyDirtyBrickDelta(
  receiverTopo: Uint32Array,
  deltaPacket: Uint32Array,
): number {
  if (deltaPacket.length < 4 || deltaPacket[0] !== 0x31444d42 || deltaPacket[1] !== 1) {
    throw new Error('invalid BMD1 delta packet header')
  }
  const n = deltaPacket[2]
  if (deltaPacket.length < 4 + n * 4) {
    throw new Error('truncated BMD1 delta packet')
  }
  for (let i = 0; i < n; i++) {
    const src = 4 + i * 4
    const bId = deltaPacket[src]
    const dst = bId * 4
    receiverTopo[dst] = deltaPacket[src + 1]
    receiverTopo[dst + 1] = deltaPacket[src + 2]
    receiverTopo[dst + 3] = deltaPacket[src + 3]
  }
  return n
}

export interface GpuBrickParityCheck {
  readonly occupancyExact: boolean
  readonly dirtySetExact: boolean
  readonly mismatchedBricks: number
  readonly expectedDirtyCount: number
  readonly actualDirtyCount: number
}

/**
 * Verifies TRUE bit-for-bit occupancy parity across EVERY brick in `packed` by comparing
 * all 64-bit `(occLo, occHi)` words in `gpuTopo` against `expectedAttrs`, AND verifies the exact
 * dirty brick ID set matches the bricks whose occupancy changed since `prevTopo`.
 */
export function verifyGpuBrickParity(
  packed: BrickmapPackedBlock,
  prevTopo: Uint32Array,
  expectedAttrs: Uint32Array,
  gpuTopo: Uint32Array,
  dirtyIds: Uint32Array,
  dirtyCount: number,
): GpuBrickParityCheck {
  let mismatchedBricks = 0
  const expectedDirty = new Set<number>()

  for (let sy = 0; sy < BLOCK_SECTORS_Y; sy++) {
    for (let sz = 0; sz < BLOCK_SECTORS_Z; sz++) {
      for (let sx = 0; sx < BLOCK_SECTORS_X; sx++) {
        const sid = sx + BLOCK_SECTORS_X * (sz + BLOCK_SECTORS_Z * sy)
        const midBase = packed.sectorHeaders[sid * 12 + 2]
        if (midBase === INVALID_OFFSET) continue
        const ox = sx * SECTOR_SIDE
        const oy = sy * SECTOR_SIDE
        const oz = sz * SECTOR_SIDE

        for (let my = 0; my < 4; my++) {
          for (let mz = 0; mz < 4; mz++) {
            for (let mx = 0; mx < 4; mx++) {
              const midBit = mx + 4 * mz + 16 * my
              const tableOff = packed.midNodes[(midBase + midBit) * 8 + 2]
              if (tableOff === INVALID_OFFSET) continue
              const mox = ox + mx * MID_SIDE
              const moy = oy + my * MID_SIDE
              const moz = oz + mz * MID_SIDE

              for (let by = 0; by < 4; by++) {
                for (let bz = 0; bz < 4; bz++) {
                  for (let bx = 0; bx < 4; bx++) {
                    const bBit = bx + 4 * bz + 16 * by
                    const bId = packed.brickTable[tableOff + bBit]
                    if (bId === INVALID_OFFSET) continue
                    const box = mox + bx * BRICK_SIDE
                    const boy = moy + by * BRICK_SIDE
                    const boz = moz + bz * BRICK_SIDE

                    let expLo = 0
                    let expHi = 0
                    for (let ly = 0; ly < 4; ly++) {
                      const yOff = (boy + ly) * BLOCK_DIM_Z * BLOCK_DIM_X
                      for (let lz = 0; lz < 4; lz++) {
                        const rowOff = yOff + (boz + lz) * BLOCK_DIM_X + box
                        for (let lx = 0; lx < 4; lx++) {
                          if (expectedAttrs[rowOff + lx] !== 0) {
                            const bit = lx + 4 * lz + 16 * ly
                            if (bit < 32) expLo |= 1 << bit
                            else expHi |= 1 << (bit - 32)
                          }
                        }
                      }
                    }
                    const uLo = expLo >>> 0
                    const uHi = expHi >>> 0
                    const off = bId * 4
                    if (gpuTopo[off] !== uLo || gpuTopo[off + 1] !== uHi) {
                      mismatchedBricks++
                    }
                    if (prevTopo[off] !== uLo || prevTopo[off + 1] !== uHi) {
                      expectedDirty.add(bId)
                    }
                  }
                }
              }
            }
          }
        }
      }
    }
  }

  const actualDirty = new Set<number>()
  const n = Math.min(dirtyCount, dirtyIds.length)
  for (let i = 0; i < n; i++) actualDirty.add(dirtyIds[i])

  let dirtySetExact = dirtyCount === expectedDirty.size && actualDirty.size === expectedDirty.size
  if (dirtySetExact) {
    for (const id of expectedDirty) {
      if (!actualDirty.has(id)) {
        dirtySetExact = false
        break
      }
    }
  }

  return {
    occupancyExact: mismatchedBricks === 0,
    dirtySetExact,
    mismatchedBricks,
    expectedDirtyCount: expectedDirty.size,
    actualDirtyCount: dirtyCount,
  }
}
