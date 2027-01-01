// Multi-tier wet-road, puddle, water, and storefront-glass reflections for player and traffic cars, and for the people
// beside them.
//
// People (#3140): the tiers that march the screen also take the nearest skinned people as upright boxes. The prep pass
// marks the pixels that show somebody. A ray counts such a pixel only while it is inside a person's box, so a ray on its
// way to a car passes behind them instead of smearing their clothes along the car's direction. `low` has no picture to
// read, so it draws no people, and on dry ground people alone do not wake the pass.
//
// Scales cleanly across graphics presets (`off | low | med | high | ultra`) so integrated GPUs and phones keep
// frame pacing while high-end desktops render full-resolution temporally stabilized reflections of every car:
//   - `off`:   0 B VRAM, 0 pipelines compiled, 0 ms.
//   - `low`:   Half-res 8x8 XZ grid-accelerated analytical ray-OBB + tapered cabin + live HDR lamp proxy trace
//              (no scene color copy, no SSR raymarch).
//   - `med`:   Half-res color/depth/overlay prep + 3-mip roughness pyramid + car-bounded 16-step SSR (2 binary
//              refine steps) + OBB proxy underside/off-screen fallback on wet roads & puddles.
//   - `high`:  Half-res 3-mip prep + car-bounded 32-step SSR (4 binary refine steps) + 3x3 visSurfTag plane-ID
//              anisotropic wet-streak bilateral filter + OBB proxy fallback on wet roads, puddles, sidewalks & water.
//   - `ultra`: Full-res (1:1) 4-mip prep + car-bounded 48-step SSR (5 binary refine steps) + temporal virtual-path
//              accumulation + exact background-reflection replacement (`staticRefl`) + OBB proxy fallback on wet roads,
//              puddles, sidewalks, Bay water, and storefront/building glass.
//
// Strictly erasable TypeScript (Node stripTypeScriptTypes): no enums, namespaces, or parameter properties.
import { NEAR, shader } from '../probe/gpu.ts'
import { ASPHALT_WET_WGSL } from './asphalt-look.ts'
import { WATER_FACE_WGSL } from './march-shade-wgsl.ts'
import { VIS_PACK_WGSL, VIS_SURF_TAG_WGSL } from './march-trace/common.ts'
import { WET_POOL_WGSL } from './march-trace/sky.ts'
import { NOISE } from './march/wgsl-lib.ts'
import { SELF_LIT_FLOATS, SELF_LIT_LIMBS, type CharacterRenderer } from './character-renderer.ts'
import type { View } from './march.ts'
import type { CarReflectionQuality } from './perf-mode.ts'
import { createComputePipelineAsync, createRenderPipelineAsync } from './pipeline-registry.ts'
import { REACTIVE_FORMAT } from './taa.ts'
import { fittedAllocationSize } from './target-fit.ts'

export const MAX_CAR_REFL_BODIES = 64
export const CAR_REFL_ITEM_FLOATS = 24 // 6 x vec4f = 96 bytes
export const CAR_REFL_ITEM_BYTES = CAR_REFL_ITEM_FLOATS * 4
export const CAR_REFL_GRID_DIM = 8
export const CAR_REFL_GRID_CELLS = CAR_REFL_GRID_DIM * CAR_REFL_GRID_DIM // 64
/** How many people are reflected, nearest first. */
export const CAR_REFL_PEOPLE = 8
const CAR_REFL_PEOPLE_AT = 228
/** Uniform struct size in bytes: 25 vec4s/mat4 rows (400 B) + 32 vec4u packed grid masks (512 B) + two vec4f a person, and two for all. */
export const CAR_REFL_UNIFORM_BYTES = CAR_REFL_PEOPLE_AT * 4 + (CAR_REFL_PEOPLE + 1) * 32
export const CAR_REFL_UNIFORM_FLOATS = CAR_REFL_UNIFORM_BYTES / 4

/**
 * The `engine.off` name that puts back the work slice R6 (#2646) skips, for a paired A/B in one build. It is a uniform
 * bit, so both arms run the same pipelines, and both draw the same picture: only work whose result is known is skipped.
 */
export const CAR_REFL_CULL = 'carReflCull'
/** `srcDims.w` bit that carries it. */
export const CAR_REFL_CULL_FLAG = 64
/** Mips a dry frame can sample: only glass (0.045) and water (0.06) reflect then, which stay below mip 0.35. */
export const CAR_REFL_DRY_MIPS = 2

/** How many levels of the colour pyramid this frame's rays can sample. The wetness test is the shader's own (`wetOn`). */
export function carReflMipLevels(levels: number, wetness: number, cull: boolean): number {
  return cull && !(wetness > 0.01) ? Math.min(levels, CAR_REFL_DRY_MIPS) : levels
}

/** Per-tier reflection budget & trace configuration (pure, CPU-testable). */
export interface CarReflTierConfig {
  readonly quality: CarReflectionQuality
  readonly modeIndex: 0 | 1 | 2 | 3 | 4
  readonly maxCars: number
  readonly maxDistCells: number
  readonly traceScale: 0 | 0.5 | 1
  readonly srcScale: 0 | 0.5 | 1
  readonly mipCount: 0 | 3 | 4
  readonly ssrSteps: number
  readonly binarySteps: number
  readonly useSsr: boolean
  readonly useFilter: boolean
  readonly useTemporal: boolean
  readonly exactReplace: boolean
  readonly allowWater: boolean
  readonly allowGlass: boolean
}

const TIER_CONFIGS: Readonly<Record<CarReflectionQuality, CarReflTierConfig>> = Object.freeze({
  off: {
    quality: 'off', modeIndex: 0, maxCars: 0, maxDistCells: 0,
    traceScale: 0, srcScale: 0, mipCount: 0, ssrSteps: 0, binarySteps: 0,
    useSsr: false, useFilter: false, useTemporal: false, exactReplace: false,
    allowWater: false, allowGlass: false,
  },
  low: {
    quality: 'low', modeIndex: 1, maxCars: 20, maxDistCells: 550,
    traceScale: 0.5, srcScale: 0, mipCount: 0, ssrSteps: 0, binarySteps: 0,
    useSsr: false, useFilter: false, useTemporal: false, exactReplace: false,
    allowWater: false, allowGlass: false,
  },
  med: {
    quality: 'med', modeIndex: 2, maxCars: 28, maxDistCells: 780,
    traceScale: 0.5, srcScale: 0.5, mipCount: 3, ssrSteps: 16, binarySteps: 2,
    useSsr: true, useFilter: false, useTemporal: false, exactReplace: false,
    allowWater: false, allowGlass: false,
  },
  high: {
    quality: 'high', modeIndex: 3, maxCars: 44, maxDistCells: 1150,
    traceScale: 0.5, srcScale: 0.5, mipCount: 3, ssrSteps: 32, binarySteps: 4,
    useSsr: true, useFilter: true, useTemporal: false, exactReplace: false,
    allowWater: true, allowGlass: false,
  },
  ultra: {
    quality: 'ultra', modeIndex: 4, maxCars: 64, maxDistCells: 1600,
    traceScale: 1, srcScale: 1, mipCount: 4, ssrSteps: 48, binarySteps: 5,
    useSsr: true, useFilter: true, useTemporal: true, exactReplace: true,
    allowWater: true, allowGlass: true,
  },
})

export function carReflTierConfig(quality: CarReflectionQuality): CarReflTierConfig {
  return TIER_CONFIGS[quality] ?? TIER_CONFIGS.off
}

/** One active player or traffic vehicle submitted for reflections (world cells, f64-safe). */
export interface CarReflBody {
  /** World-cell position of the physics/body reference point (`pos`). */
  readonly pos: readonly [number, number, number]
  /** World rotation quaternion `(x, y, z, w)`. */
  readonly rot: readonly [number, number, number, number]
  /** Local body reference offset inside `[0, size]` (`off`; defaults to box bottom-center if omitted). */
  readonly off: readonly [number, number, number]
  /** Full body box extents `[lengthX, heightY, widthZ]` in 10 cm world cells. */
  readonly size: readonly [number, number, number]
  /** Linear base paint RGB `[0..1]`. */
  readonly paint: readonly [number, number, number]
  /** Cabin height fraction (`0.38` sports/sedan, `0.52` SUV/van, `0.62` bus/transit). */
  readonly cabinFrac: number
  /** Headlight intensity `0..2`. */
  readonly headLamp: number
  /** Brake / tail lamp intensity `0..1.5`. */
  readonly brakeLamp: number
  /** Reverse lamp (`> 0`) or hazard amber (`< 0`). */
  readonly revLamp: number
  /** Police/emergency red strobe `0..1`. */
  readonly strobeRed: number
  /** Police/emergency blue strobe `0..1`. */
  readonly strobeBlue: number
  /** True for the player's own vehicle (prioritized when trimming to `maxCars`). */
  readonly isPlayer?: boolean
}

export interface PackedCarGrid {
  readonly count: number
  readonly gridOriginX: number
  readonly gridOriginZ: number
  readonly invCellSize: number
}

/** Mod-2048 f64 lattice phase wrap into `[-1024, 1024)`, matching `engine/page/march/draw.ts` bit-for-bit. */
export function wrapPatternPhase(v: number): number {
  return ((v % 2048) + 3072) % 2048 - 1024
}

/**
 * Packs up to `maxCars` nearest vehicles into anchor-relative `outItems` (`Float32Array`, 24 floats/car) and
 * fills the 8x8 XZ 64-bit bitmask grid (`outGridMasks`, 128 `u32` words = 64 `vec2u` masks).
 * Computes anchor subtraction in f64 so San Francisco coordinates (`516k, 664k`) stay sub-millimetre accurate.
 */
export function packCarReflBodies(
  bodies: readonly CarReflBody[],
  eyeWorld: readonly [number, number, number],
  anchor: readonly [number, number, number],
  maxCars: number,
  maxDistCells: number,
  outItems: Float32Array,
  outGridMasks: Uint32Array,
  sortIdxScratch?: Int32Array,
  sortDistScratch?: Float32Array,
): PackedCarGrid {
  outGridMasks.fill(0)
  const cap = Math.min(MAX_CAR_REFL_BODIES, Math.max(0, maxCars | 0))
  const total = bodies.length
  if (cap === 0 || total === 0 || maxDistCells <= 0) {
    return { count: 0, gridOriginX: 0, gridOriginZ: 0, invCellSize: 1 }
  }

  const maxD2 = (maxDistCells + 60) * (maxDistCells + 60)
  const ex = eyeWorld[0], ey = eyeWorld[1], ez = eyeWorld[2]
  const idxs = sortIdxScratch && sortIdxScratch.length >= total ? sortIdxScratch : new Int32Array(total)
  const dists = sortDistScratch && sortDistScratch.length >= total ? sortDistScratch : new Float32Array(total)

  let kept = 0
  for (let i = 0; i < total; i++) {
    const b = bodies[i]
    const dx = b.pos[0] - ex, dy = b.pos[1] - ey, dz = b.pos[2] - ez
    const d2 = dx * dx + dy * dy + dz * dz
    if (!Number.isFinite(d2) || d2 > maxD2) continue
    // Prioritize player vehicle first by biasing its sort key negative.
    idxs[kept] = i
    dists[kept] = b.isPlayer ? d2 - 1e12 : d2
    kept++
  }
  if (kept === 0) {
    return { count: 0, gridOriginX: 0, gridOriginZ: 0, invCellSize: 1 }
  }

  // Insertion sort on small kept set (typically 4..48 cars): zero allocations and fast on nearly-sorted inputs.
  for (let i = 1; i < kept; i++) {
    const kIdx = idxs[i]
    const kDist = dists[i]
    let j = i - 1
    while (j >= 0 && dists[j] > kDist) {
      idxs[j + 1] = idxs[j]
      dists[j + 1] = dists[j]
      j--
    }
    idxs[j + 1] = kIdx
    dists[j + 1] = kDist
  }

  const count = Math.min(kept, cap)
  const ax = anchor[0], ay = anchor[1], az = anchor[2]
  let minX = Infinity, minZ = Infinity, maxX = -Infinity, maxZ = -Infinity

  for (let i = 0; i < count; i++) {
    const b = bodies[idxs[i]]
    const [qx, qy, qz, qw] = b.rot
    const qLen = Math.hypot(qx, qy, qz, qw) || 1
    const x = qx / qLen, y = qy / qLen, z = qz / qLen, w = qw / qLen
    const xx = x * x, yy = y * y, zz = z * z
    const xy = x * y, xz = x * z, yz = y * z
    const wx = w * x, wy = w * y, wz = w * z

    // Local body frame columns: X forward, Y up, Z right.
    const r00 = 1 - 2 * (yy + zz), r10 = 2 * (xy + wz), r20 = 2 * (xz - wy)
    const r01 = 2 * (xy - wz), r11 = 1 - 2 * (xx + zz), r21 = 2 * (yz + wx)
    const r02 = 2 * (xz + wy), r12 = 2 * (yz - wx), r22 = 1 - 2 * (xx + yy)

    const hx = Math.max(4, b.size[0] * 0.5)
    const hy = Math.max(3, b.size[1] * 0.5)
    const hz = Math.max(3, b.size[2] * 0.5)
    // Center of the [0..size] box relative to `off` (pos is where `off` stands).
    const lx = hx - b.off[0], ly = hy - b.off[1], lz = hz - b.off[2]
    const cx = (b.pos[0] - ax) + r00 * lx + r01 * ly + r02 * lz
    const cy = (b.pos[1] - ay) + r10 * lx + r11 * ly + r12 * lz
    const cz = (b.pos[2] - az) + r20 * lx + r21 * ly + r22 * lz
    const rad = Math.hypot(hx, hy, hz)

    const o = i * CAR_REFL_ITEM_FLOATS
    outItems[o] = cx; outItems[o + 1] = cy; outItems[o + 2] = cz; outItems[o + 3] = rad
    outItems[o + 4] = r00; outItems[o + 5] = r10; outItems[o + 6] = r20; outItems[o + 7] = hx
    outItems[o + 8] = r01; outItems[o + 9] = r11; outItems[o + 10] = r21; outItems[o + 11] = hy
    outItems[o + 12] = r02; outItems[o + 13] = r12; outItems[o + 14] = r22; outItems[o + 15] = hz
    outItems[o + 16] = Math.max(0.01, Math.min(1.5, b.paint[0]))
    outItems[o + 17] = Math.max(0.01, Math.min(1.5, b.paint[1]))
    outItems[o + 18] = Math.max(0.01, Math.min(1.5, b.paint[2]))
    outItems[o + 19] = Math.max(0.25, Math.min(0.75, b.cabinFrac))
    outItems[o + 20] = Math.max(0, Math.min(2.5, b.headLamp))
    outItems[o + 21] = Math.max(0, Math.min(2.0, b.brakeLamp))
    outItems[o + 22] = Math.max(-2.0, Math.min(2.0, b.revLamp))
    const sr = Math.round(Math.max(0, Math.min(1, b.strobeRed)) * 15)
    const sb = Math.round(Math.max(0, Math.min(1, b.strobeBlue)) * 15)
    outItems[o + 23] = sr + sb * 16

    const pad = rad + 10 // extra 1.0 m margin for reflection search box
    if (cx - pad < minX) minX = cx - pad
    if (cx + pad > maxX) maxX = cx + pad
    if (cz - pad < minZ) minZ = cz - pad
    if (cz + pad > maxZ) maxZ = cz + pad
  }

  // Build square 8x8 XZ bitmask grid spanning all packed cars (tight around active traffic!).
  const span = Math.max(64, maxX - minX, maxZ - minZ)
  const cellSize = span / CAR_REFL_GRID_DIM
  const invCellSize = 1 / cellSize
  const gridOriginX = (minX + maxX) * 0.5 - span * 0.5
  const gridOriginZ = (minZ + maxZ) * 0.5 - span * 0.5

  for (let i = 0; i < count; i++) {
    const o = i * CAR_REFL_ITEM_FLOATS
    const cx = outItems[o], cz = outItems[o + 2], pad = outItems[o + 3] + 8
    const x0 = Math.max(0, Math.min(CAR_REFL_GRID_DIM - 1, Math.floor((cx - pad - gridOriginX) * invCellSize)))
    const x1 = Math.max(0, Math.min(CAR_REFL_GRID_DIM - 1, Math.floor((cx + pad - gridOriginX) * invCellSize)))
    const z0 = Math.max(0, Math.min(CAR_REFL_GRID_DIM - 1, Math.floor((cz - pad - gridOriginZ) * invCellSize)))
    const z1 = Math.max(0, Math.min(CAR_REFL_GRID_DIM - 1, Math.floor((cz + pad - gridOriginZ) * invCellSize)))
    const wordOff = i >= 32 ? 1 : 0
    const bit = (1 << (i & 31)) >>> 0
    for (let gz = z0; gz <= z1; gz++) {
      for (let gx = x0; gx <= x1; gx++) {
        const cell = gz * CAR_REFL_GRID_DIM + gx
        outGridMasks[cell * 2 + wordOff] = (outGridMasks[cell * 2 + wordOff] | bit) >>> 0
      }
    }
  }

  return { count, gridOriginX, gridOriginZ, invCellSize }
}

/** What a person wears outside the rods they are measured by, cells. */
const PERSON_PAD = 0.8

/**
 * Writes the box around all of up to `CAR_REFL_PEOPLE` people at `at`, then the box around each, `shift` added: two vec4f
 * a box, low corner then high. `rods` is what `CharacterRenderer.reflected` wrote. Somebody whose rods are not all numbers
 * is left out, or the box around all would be none. The first `w` says how many there are, which is also returned.
 */
export function packReflPeople(
  rods: Float32Array | undefined, count: number, shift: readonly [number, number, number], out: Float32Array, at = 0,
): number {
  out.fill(0, at, at + (CAR_REFL_PEOPLE + 1) * 8)
  const given = rods ? Math.max(0, Math.min(CAR_REFL_PEOPLE, count | 0, Math.floor(rods.length / SELF_LIT_FLOATS))) : 0
  let n = 0
  for (let i = 0; i < given; i++) {
    let sum = 0
    for (let o = i * SELF_LIT_FLOATS + 4; o < (i + 1) * SELF_LIT_FLOATS; o++) sum += rods![o]
    if (!Number.isFinite(sum)) continue
    for (let k = 0; k < 3; k++) {
      let lo = Infinity, hi = -Infinity
      for (let limb = 0; limb < SELF_LIT_LIMBS; limb++) {
        const o = i * SELF_LIT_FLOATS + 4 + limb * 8, r = rods![o + 3]
        lo = Math.min(lo, rods![o + k] - r, rods![o + 4 + k] - r)
        hi = Math.max(hi, rods![o + k] + r, rods![o + 4 + k] + r)
      }
      const a = at + k, b = a + 4, own = (n + 1) * 8
      out[a + own] = lo + shift[k] - PERSON_PAD
      out[b + own] = hi + shift[k] + PERSON_PAD
      out[a] = n ? Math.min(out[a], out[a + own]) : out[a + own]
      out[b] = n ? Math.max(out[b], out[b + own]) : out[b + own]
    }
    n++
  }
  out[at + 3] = n
  return n
}

/** Whether a frame has a use for people: `cars` is whether any car is near. On dry ground they only keep out of the cars' rays. */
export function carReflTakesPeople(quality: CarReflectionQuality, wetness: number, cars: boolean): boolean {
  const cfg = carReflTierConfig(quality)
  return cfg.useSsr && (wetness > 0.01 || cars && (cfg.allowWater || cfg.allowGlass))
}

/** The people a frame reflects, written into `out` as rods; asks for none where the tier or the weather has no use for them. */
export function carReflPeopleOf(
  characters: Pick<CharacterRenderer, 'reflected'> | null | undefined, quality: CarReflectionQuality, wetness: number, cars: boolean,
  eye: readonly number[], out: Float32Array,
): number {
  return carReflTakesPeople(quality, wetness, cars) ? characters?.reflected?.(eye, out) ?? 0 : 0
}

/** Shared WGSL structs and surface / OBB-proxy helpers for both compute and composite modules. */
const CAR_REFL_SHARED_WGSL = /* wgsl */ `
const CR_NEAR: f32 = ${NEAR.toFixed(1)};
const CR_GRID_DIM: i32 = ${CAR_REFL_GRID_DIM};

struct CarReflParams {
  // 0: eye anchor-rel xyz, w = tanHalf
  eyeTanHalf: vec4f,
  // 1: right xyz, w = aspect
  rightAspect: vec4f,
  // 2: up xyz, w = near
  upNear: vec4f,
  // 3: forward xyz, w = frameIdx
  forwardFrame: vec4f,
  // 4..7: anchor-relative current view-projection (infinite reversed-Z, unjittered)
  viewProj: mat4x4f,
  // 8..11: anchor-relative previous-frame view-projection (for temporal reprojection)
  prevViewProj: mat4x4f,
  // 12: x = fullW, y = fullH, z = traceW, w = traceH
  dims: vec4u,
  // 13: x = srcW, y = srcH, z = carCount, w = flags
  // flags: bit0=night, bit1=hasSplitRefl, bit2=allowWater, bit3=allowGlass, bit4=temporalValid, bit5=wetModeLocal,
  //        bit6=cull (skip work whose result is known; engine.off 'carReflCull' clears it)
  srcDims: vec4u,
  // 14: x = rain, y = wetness, z = nightDark, w = day
  weatherDay: vec4f,
  // 15: xy = ndcJitter, zw = srcUvScale (active / alloc of srcColor & trace)
  jitterUvScale: vec4f,
  // 16: xy = gridOriginXZ, z = invCellSize, w = maxDistCells
  gridInfo: vec4f,
  // 17: xyz = sunDir, w = shownDirect
  sunDirDirect: vec4f,
  // 18: rgb = sunColor, w = time
  sunColorTime: vec4f,
  // 19: rgb = ambientColor, w = traceUvScaleX_packed_unused (w = rainMode >= 0 means wet active)
  ambientSky: vec4f,
  // 20..22: exact f64-wrapped puddle/wet/ripple phases matching march-shade.ts
  patPuddle: vec4f,
  patWet: vec4f,
  patRipple: vec4f,
  // 23: xy = prevTraceDims, zw = staticReflDims
  prevTraceDims: vec4f,
  // 24: x = ssrSteps, y = binSteps, z = maxMip, w = traceUvScaleY
  tuning: vec4f,
  // 25..56: 64 cells x vec2u packed two cells per vec4u (16-byte uniform array stride!)
  gridMasks: array<vec4u, 32>,
  // 57..74: the box around all people, then each person's, low corner then high (anchor-relative); the first w is how many
  people: array<vec4f, ${(CAR_REFL_PEOPLE + 1) * 2}>,
}

struct CarReflItem {
  centerRad: vec4f,
  axisXHalfX: vec4f,
  axisYHalfY: vec4f,
  axisZHalfZ: vec4f,
  paintMeta: vec4f,
  lamps: vec4f,
}

${NOISE}
${VIS_PACK_WGSL}
${VIS_SURF_TAG_WGSL}
${ASPHALT_WET_WGSL}
${WET_POOL_WGSL}
${WATER_FACE_WGSL}

@group(0) @binding(0) var<uniform> u: CarReflParams;

fn crRayAt(fpx: vec2u) -> vec3f {
  // Match march-shade jitUV = (px + 0.5 + jitter) / res -> ndc = ((px + 0.5)/res)*2 - 1 + ndcJitter!
  let uv01 = (vec2f(fpx) + vec2f(0.5)) / vec2f(f32(u.dims.x), f32(u.dims.y));
  let ndcX = uv01.x * 2.0 - 1.0 + u.jitterUvScale.x;
  let ndcY = 1.0 - uv01.y * 2.0 + u.jitterUvScale.y;
  let rd = normalize(
    u.forwardFrame.xyz
    + u.rightAspect.xyz * (ndcX * u.eyeTanHalf.w * u.rightAspect.w)
    + u.upNear.xyz * (ndcY * u.eyeTanHalf.w)
  );
  return select(rd, vec3f(0.00001), abs(rd) < vec3f(0.00001));
}

fn crProject(wp: vec3f) -> vec3f {
  // Returns (uv.x, uv.y, forwardDist) matching raster to.depth / to.color jittered coords.
  let rel = wp - u.eyeTanHalf.xyz;
  let d = dot(rel, u.forwardFrame.xyz);
  if (d <= 0.1) { return vec3f(-10.0, -10.0, d); }
  let invD = 1.0 / d;
  let ndcX = dot(rel, u.rightAspect.xyz) * invD / (u.eyeTanHalf.w * u.rightAspect.w) - u.jitterUvScale.x;
  let ndcY = dot(rel, u.upNear.xyz) * invD / u.eyeTanHalf.w - u.jitterUvScale.y;
  return vec3f(ndcX * 0.5 + 0.5, 0.5 - ndcY * 0.5, d);
}

fn crWindowGlass(packed: u32) -> bool {
  return (packed & 15u) == 11u && ((packed & 128u) == 0u || ((packed >> 8u) & 255u) == 0u);
}

fn crSurfTag(v0: vec4u, v1: vec4f, isGlass: bool) -> f32 {
  if (((v0.w >> 24u) & 1u) != 0u && isGlass) {
    return f32(192u + ((u32(v1.z) >> 12u) & 7u));
  }
  return f32(max(visSurfTag(v0, true), 1u));
}

// The materials that turn wet. The surface test below and the cull ahead of it share this list.
fn crCanWet(rawStuff: u32) -> bool {
  return rawStuff == 6u || rawStuff == 7u || rawStuff == 2u || rawStuff == 8u || rawStuff == 9u || rawStuff == 10u || rawStuff == 12u || rawStuff == 14u;
}

fn crCull() -> bool { return (u.srcDims.w & 64u) != 0u; }

// Whether crEvalSurface could call this pixel valid, told from its packed word alone. False is certain, true is not.
fn crMayReflect(packed: u32) -> bool {
  let glassOn = (u.srcDims.w & 8u) != 0u;
  let waterOn = (u.srcDims.w & 4u) != 0u;
  let hit = ((packed >> 23u) & 1u) != 0u;
  let top = ((packed >> 20u) & 7u) == 3u;
  let pane = glassOn && ((packed >> 24u) & 1u) != 0u;
  let glass = glassOn && crWindowGlass(packed);
  let water = waterOn && (packed & 15u) == 5u;
  let wet = u.weatherDay.y > 0.01 && crCanWet(packed & 15u);
  return pane || (hit && (glass || (top && (water || wet))));
}

struct CrSurface {
  valid: bool,
  isWater: bool,
  isGlass: bool,
  isWetTop: bool,
  mirror: f32,
  effRough: f32,
  wetNight: f32,
  puddle: f32,
  normal: vec3f,
  pos: vec3f,
  hitT: f32,
}

fn crNoSurface() -> CrSurface {
  return CrSurface(false, false, false, false, 0.0, 0.9, 0.0, 0.0, vec3f(0.0, 1.0, 0.0), vec3f(0.0), -1.0);
}

// Single-exit reflective-surface evaluator matching march-shade/finish.ts wetness, puddles, ripples, front panes, and Fresnel.
fn crEvalSurface(fpx: vec2u, v0: vec4u, v1: vec4f, sceneZ: f32, rd: vec3f) -> CrSurface {
  var res = crNoSurface();
  let packed = v0.w;
  // Transparent front storefront glass pane (bit 24 of v0.w, v1.y = paneT, v1.z = packed pane meta; march-shade/finish.ts).
  let hasPane = ((packed >> 24u) & 1u) != 0u && (u.srcDims.w & 8u) != 0u && v1.y > 0.0 && v1.y < u.gridInfo.w + 400.0;
  if (hasPane) {
    let paneT = v1.y;
    let linZ = max(paneT * dot(rd, u.forwardFrame.xyz), CR_NEAR);
    let worldZ = CR_NEAR / linZ;
    let isOverlay = sceneZ > worldZ * 1.0015 + 1e-6;
    if (!isOverlay) {
      let pMeta = u32(v1.z);
      var n = paneNormal(pMeta);
      if (dot(n, n) < 0.5) { n = -rd; }
      let om = 1.0 - max(dot(-rd, n), 0.0);
      let om2 = om * om;
      let mirror = clamp(0.10 + 0.72 * (om2 * om2 * om), 0.0, 0.85);
      res = CrSurface(true, false, true, false, mirror, 0.045, 0.0, 0.0, n, u.eyeTanHalf.xyz + rd * paneT, paneT);
      return res;
    }
  }
  let hitValid = ((packed >> 23u) & 1u) != 0u;
  if (hitValid && v1.x >= 0.0) {
    let hitT = v1.x;
    let linZ = max(hitT * dot(rd, u.forwardFrame.xyz), CR_NEAR);
    let worldZ = CR_NEAR / linZ;
    // Skip pixels covered by foreground overlays (cars, wheels, people, furniture, poles) so cars never self-reflect onto themselves.
    let isOverlay = sceneZ > worldZ * 1.0015 + 1e-6;
    if (!isOverlay && hitT < u.gridInfo.w + 400.0) {
      let faceIdx = (packed >> 20u) & 7u;
      let rawStuff = packed & 15u;
      let p = u.eyeTanHalf.xyz + rd * hitT;
      let isGlass = crWindowGlass(packed) && (u.srcDims.w & 8u) != 0u;
      // Dry concrete seawall caps carry the kind too (waterFace, as in march-shade/finish.ts).
      let isWater = !isGlass && rawStuff == 5u && waterFace(packed, p.y - u.tuning.w) && faceIdx == 3u && (u.srcDims.w & 4u) != 0u;
      let wetOn = u.weatherDay.y > 0.01 && faceIdx == 3u && crCanWet(rawStuff);
      if (isGlass || isWater || wetOn) {
        var n = surfaceNormal(packed, v1.z);
        if (dot(n, n) < 0.5) { n = -rd; }
        var mirror = 0.0;
        var effRough = 0.24;
        var wetNight = 0.0;
        var puddle = 0.0;
        if (isGlass) {
          let om = 1.0 - max(dot(-rd, n), 0.0);
          let om2 = om * om;
          mirror = clamp(0.08 + 0.72 * (om2 * om2 * om), 0.0, 0.85);
          effRough = 0.045;
        } else if (isWater) {
          let om = 1.0 - max(dot(-rd, n), 0.0);
          let om2 = om * om;
          let fres = 0.04 + 0.96 * (om2 * om2 * om);
          mirror = clamp(0.28 + 0.58 * fres, 0.22, 0.82);
          effRough = 0.06;
        } else if (u.ambientSky.w < 0.0) {
          // Simple/fastShade wetness mode (Min preset): unified Lagarde damp/film roughness & F0 without puddle noise or ripples.
          let localWet = u.weatherDay.y;
          let sDamp = fn_wet_damp(localWet);
          let sFilm = fn_wet_film(localWet);
          wetNight = asphWetStreet(packed, rawStuff, localWet, u.weatherDay.w);
          effRough = asphWetRough(fn_wet_roughness(0.84, sDamp, sFilm, 0.0, 0.0), wetNight);
          let om = 1.0 - max(dot(-rd, n), 0.0);
          let om2 = om * om;
          let f0Wet = fn_wet_f0(0.04, sFilm, select(0.0, 1.0, rawStuff == 12u));
          let fres = f0Wet + (1.0 - f0Wet) * (om2 * om2 * om);
          mirror = clamp(sDamp * mix(0.28, 0.42, wetNight) * (0.26 + 0.74 * fres), 0.0, 0.75);
        } else {
          let localWet = u.weatherDay.y;
          let ret = select(0.0, 1.0 + v1.y, refinedRoad(packed, v1.z));
          let level = (packed >> 16u) & 15u;
          let scale = 1.0 / f32(1u << min(level, 10u));
          let pixel = (2.0 * u.eyeTanHalf.w) / max(f32(u.dims.y), 1.0);
          let wide = 1.0 / (scale * max(hitT, 1.0) * pixel);
          let pe = wetPoolEval(p, rawStuff, ret, localWet, wide, u.patPuddle, u.patRipple.zw, (u.srcDims.w & 32u) != 0u);
          puddle = pe.pool;
          // Micro-wet + gentle raindrop ripple normal matching sky.ts surfaceWet.
          let microWet = (vec2f(noise2(p.xz * 0.23 + u.patWet.xy), noise2(p.zx * 0.29 + u.patWet.zw)) - vec2f(0.5))
            * (0.018 * pe.damp * (1.0 - puddle * 0.85));
          let outN = vec3f(n.x + microWet.x, n.y, n.z + microWet.y);
          var ripVec = vec3f(0.0);
          if (u.weatherDay.x > 0.01 && puddle > 0.04 && hitT < 500.0) {
            let ripFade = (1.0 - smoothstep(250.0, 500.0, hitT)) * min(u.weatherDay.x, localWet);
            let r0 = p.xz * 0.25 + u.patRipple.xy;
            let ci0 = vec2i(floor(r0)) & vec2i(2047);
            let cf0 = fract(r0);
            let h0a = hash2i(ci0);
            let h0b = hash2i((ci0 + vec2i(137, 293)) & vec2i(2047));
            let h0c = hash2i((ci0 + vec2i(521, 71)) & vec2i(2047));
            let age0 = fract(u.sunColorTime.w * 1.15 + h0a);
            let off0 = cf0 - vec2f(0.32 + 0.36 * h0b, 0.32 + 0.36 * h0c);
            let dist0 = length(off0);
            let wave0 = sin((dist0 - age0 * 0.42) * 38.0) * exp(-abs(dist0 - age0 * 0.42) * 14.0)
              * (1.0 - age0) * smoothstep(0.0, 0.08, age0) * (1.0 - smoothstep(0.14, 0.32, dist0));
            let ripGrad = (off0 / max(dist0, 1e-4)) * wave0;
            ripVec = vec3f(ripGrad.x * 0.048 * ripFade, 0.0, ripGrad.y * 0.048 * ripFade);
          }
          n = fn_wet_normal(outN, puddle, ripVec);
          wetNight = asphWetStreet(packed, rawStuff, localWet, u.weatherDay.w);
          effRough = asphWetRough(fn_wet_roughness(0.84, pe.damp, pe.film, pe.dampMargin, puddle), wetNight);
          let wetMirror = localWet * (0.24 + 0.72 * puddle) + asphWetMirrorLift(localWet, puddle, wetNight);
          let om = 1.0 - max(dot(-rd, n), 0.0);
          let om2 = om * om;
          let f0Wet = fn_wet_f0(0.04, pe.film, select(0.0, 1.0, rawStuff == 12u));
          let fres = f0Wet + (1.0 - f0Wet) * (om2 * om2 * om);
          mirror = clamp(wetMirror * asphWetFace(fres, puddle, wetNight), 0.0, 0.96);
        }
        if (mirror > 0.03) {
          res = CrSurface(true, isWater, isGlass, wetOn && !isWater && !isGlass, mirror, effRough, wetNight, puddle, n, p, hitT);
        }
      }
    }
  }
  return res;
}

fn crGridMaskAt(cell: u32) -> vec2u {
  let pack = u.gridMasks[cell >> 1u];
  return select(pack.xy, pack.zw, (cell & 1u) != 0u);
}

// Walks the 8x8 XZ car bitmask grid along reflection ray (ro.xz, rd.xz) using 2D DDA and ORs candidate masks.
fn crCollectGridCandidates(roXZ: vec2f, rdXZ: vec2f, maxT: f32) -> vec2u {
  let gMin = u.gridInfo.xy;
  let invC = u.gridInfo.z;
  let span = f32(CR_GRID_DIM) / invC;
  let gMax = gMin + vec2f(span);
  // Clip ray segment [0, maxT] against the 8x8 grid AABB in XZ.
  let safeDir = select(rdXZ, vec2f(1e-6), abs(rdXZ) < vec2f(1e-6));
  let invD = vec2f(1.0) / safeDir;
  let t0v = (gMin - roXZ) * invD;
  let t1v = (gMax - roXZ) * invD;
  let tNear = max(0.0, max(min(t0v.x, t1v.x), min(t0v.y, t1v.y)));
  let tFar = min(maxT, min(max(t0v.x, t1v.x), max(t0v.y, t1v.y)));
  if (tFar < tNear) { return vec2u(0u, 0u); }

  let pStart = (roXZ + rdXZ * (tNear + 0.01) - gMin) * invC;
  var cell = clamp(vec2i(floor(pStart)), vec2i(0), vec2i(CR_GRID_DIM - 1));
  let stepDir = vec2i(select(-1, 1, rdXZ.x >= 0.0), select(-1, 1, rdXZ.y >= 0.0));
  let tDelta = abs(vec2f(1.0) / (safeDir * invC));
  let nextB = vec2f(
    select(f32(cell.x), f32(cell.x + 1), rdXZ.x >= 0.0),
    select(f32(cell.y), f32(cell.y + 1), rdXZ.y >= 0.0),
  );
  var tMaxV = vec2f(
    (nextB.x - pStart.x) / (safeDir.x * invC),
    (nextB.y - pStart.y) / (safeDir.y * invC),
  );
  let tSpan = tFar - tNear;
  var mask = vec2u(0u, 0u);
  for (var iter = 0; iter < 16; iter++) {
    let idx = u32(cell.y * CR_GRID_DIM + cell.x);
    mask |= crGridMaskAt(idx);
    if (tMaxV.x < tMaxV.y) {
      if (tMaxV.x > tSpan) { break; }
      tMaxV.x += tDelta.x;
      cell.x += stepDir.x;
      if (cell.x < 0 || cell.x >= CR_GRID_DIM) { break; }
    } else {
      if (tMaxV.y > tSpan) { break; }
      tMaxV.y += tDelta.y;
      cell.y += stepDir.y;
      if (cell.y < 0 || cell.y >= CR_GRID_DIM) { break; }
    }
  }
  return mask;
}
`

const CAR_REFL_MIP_WGSL = /* wgsl */ `
// Pass 2: Mip pyramid downsample (bright-lamp preserving roughness prefilter).
@group(0) @binding(0) var mipSrcTex: texture_2d<f32>;
@group(0) @binding(1) var mipDstTex: texture_storage_2d<rgba16float, write>;

@compute @workgroup_size(8, 8, 1)
fn cs_car_refl_mip(@builtin(global_invocation_id) gid: vec3u) {
  let dstDim = textureDimensions(mipDstTex);
  if (gid.x >= dstDim.x || gid.y >= dstDim.y) { return; }
  let srcDim = vec2i(textureDimensions(mipSrcTex));
  let maxSrc = max(srcDim - vec2i(1), vec2i(0));
  let b = vec2i(gid.xy) * 2;
  let c00 = textureLoad(mipSrcTex, min(b, maxSrc), 0).rgb;
  let c10 = textureLoad(mipSrcTex, min(b + vec2i(1, 0), maxSrc), 0).rgb;
  let c01 = textureLoad(mipSrcTex, min(b + vec2i(0, 1), maxSrc), 0).rgb;
  let c11 = textureLoad(mipSrcTex, min(b + vec2i(1, 1), maxSrc), 0).rgb;
  let avg = (c00 + c10 + c01 + c11) * 0.25;
  let peak = max(max(c00, c10), max(c01, c11));
  // Mild energy-preserving lift on thin bright lamps (taillights/headlights) so roughness mips retain wet streaks.
  let outCol = mix(avg, min(peak, avg * 1.45 + vec3f(0.08)), 0.18);
  textureStore(mipDstTex, vec2i(gid.xy), vec4f(min(max(outCol, vec3f(0.0)), vec3f(60000.0)), 1.0));
}
`

const CAR_REFL_PREP_WGSL = /* wgsl */ `
${CAR_REFL_SHARED_WGSL}

// ── Pass 1: Prep (downsample/copy scene color + overlay depth mask) ──
@group(0) @binding(1) var prepColorIn: texture_2d<f32>;
@group(0) @binding(2) var prepDepthIn: texture_depth_2d;
@group(0) @binding(3) var prepVis1In: texture_2d<f32>;
@group(0) @binding(4) var prepColorOut: texture_storage_2d<rgba16float, write>;
@group(0) @binding(5) var prepDepthMaskOut: texture_storage_2d<rgba16float, write>;

// What the mask says of a pixel an overlay covers: 1, or 2 where it shows somebody.
fn crOverlayKind(rd: vec3f, sceneLin: f32) -> f32 {
  let p = u.eyeTanHalf.xyz + rd * (sceneLin / max(dot(rd, u.forwardFrame.xyz), 1e-4));
  var kind = 1.0;
  if (u.people[0].w > 0.5 && all(p >= u.people[0].xyz) && all(p <= u.people[1].xyz)) {
    for (var i = 1u; i <= u32(u.people[0].w) && kind < 1.5; i++) {
      if (all(p >= u.people[i * 2u].xyz) && all(p <= u.people[i * 2u + 1u].xyz)) { kind = 2.0; }
    }
  }
  return kind;
}

@compute @workgroup_size(8, 8, 1)
fn cs_car_refl_prep(@builtin(global_invocation_id) gid: vec3u) {
  let outDim = textureDimensions(prepColorOut);
  if (gid.x >= outDim.x || gid.y >= outDim.y) { return; }
  let dstW = u.srcDims.x;
  let dstH = u.srcDims.y;
  // Clamp up to 8 guard texels beyond active (dstW, dstH) so grow-only mip downsamples never bleed stale border pixels.
  if (gid.x >= min(outDim.x, dstW + 8u) || gid.y >= min(outDim.y, dstH + 8u)) { return; }
  let clampedGid = min(gid.xy, vec2u(max(dstW, 1u) - 1u, max(dstH, 1u) - 1u));
  let maxFull = vec2i(i32(u.dims.x) - 1, i32(u.dims.y) - 1);

  if (dstW == u.dims.x && dstH == u.dims.y) {
    // Ultra: 1:1 native full-res copy with exact overlay classification.
    let fpx = min(vec2i(clampedGid), maxFull);
    let col = textureLoad(prepColorIn, fpx, 0).rgb;
    let sceneZ = textureLoad(prepDepthIn, fpx, 0);
    let v1 = textureLoad(prepVis1In, fpx, 0);
    let sceneLin = select(60000.0, min(CR_NEAR / max(sceneZ, 1e-7), 60000.0), sceneZ > 1e-7);
    let rd = crRayAt(vec2u(fpx));
    let worldLin = select(60000.0, min(max(v1.x * dot(rd, u.forwardFrame.xyz), CR_NEAR), 60000.0), v1.x >= 0.0);
    let worldZ = select(0.0, CR_NEAR / worldLin, v1.x >= 0.0);
    var isOv = 0.0;
    if (sceneZ > worldZ * 1.0008 + 1e-6 && sceneLin < u.gridInfo.w + 200.0) { isOv = crOverlayKind(rd, sceneLin); }
    textureStore(prepColorOut, vec2i(gid.xy), vec4f(min(max(col, vec3f(0.0)), vec3f(60000.0)), 1.0));
    textureStore(prepDepthMaskOut, vec2i(gid.xy), vec4f(sceneLin, isOv, worldLin, 1.0));
    return;
  }

  // Med / High: 2x2 downsample preserving foreground car/overlay pixels so thin taillights & wheels stay intact.
  let base = vec2i(clampedGid) * 2;
  var ovCol = vec3f(0.0);
  var ovCount = 0.0;
  var ovMinLin = 60000.0;
  var ovWorldLin = 60000.0;
  var ovRd = vec3f(0.0, 0.0, 1.0);
  var allCol = vec3f(0.0);
  var allMinLin = 60000.0;
  var allWorldLin = 60000.0;

  for (var oy = 0; oy < 2; oy++) {
    for (var ox = 0; ox < 2; ox++) {
      let fpx = min(base + vec2i(ox, oy), maxFull);
      let c = min(max(textureLoad(prepColorIn, fpx, 0).rgb, vec3f(0.0)), vec3f(60000.0));
      let sz = textureLoad(prepDepthIn, fpx, 0);
      let v1 = textureLoad(prepVis1In, fpx, 0);
      let sLin = select(60000.0, min(CR_NEAR / max(sz, 1e-7), 60000.0), sz > 1e-7);
      let rd = crRayAt(vec2u(fpx));
      let wLin = select(60000.0, min(max(v1.x * dot(rd, u.forwardFrame.xyz), CR_NEAR), 60000.0), v1.x >= 0.0);
      let wZ = select(0.0, CR_NEAR / wLin, v1.x >= 0.0);
      let isOv = sz > wZ * 1.0008 + 1e-6 && sLin < u.gridInfo.w + 200.0;
      allCol += c;
      allMinLin = min(allMinLin, sLin);
      allWorldLin = min(allWorldLin, wLin);
      if (isOv) {
        let lumW = 1.0 + min(dot(c, vec3f(0.2126, 0.7152, 0.0722)), 6.0) * 0.25;
        ovCol += c * lumW;
        ovCount += lumW;
        if (sLin < ovMinLin) { ovMinLin = sLin; ovWorldLin = wLin; ovRd = rd; }
      }
    }
  }

  let hasOv = ovCount > 0.0;
  let outCol = select(allCol * 0.25, ovCol / max(ovCount, 1e-4), hasOv);
  let outLin = select(allMinLin, ovMinLin, hasOv);
  let outWLin = select(allWorldLin, ovWorldLin, hasOv);
  textureStore(prepColorOut, vec2i(gid.xy), vec4f(min(outCol, vec3f(60000.0)), 1.0));
  var kind = 0.0;
  if (hasOv) { kind = crOverlayKind(ovRd, ovMinLin); }
  textureStore(prepDepthMaskOut, vec2i(gid.xy), vec4f(outLin, kind, outWLin, 1.0));
}
`

const CAR_REFL_TRACE_WGSL = /* wgsl */ `
${CAR_REFL_SHARED_WGSL}

override QUALITY_MODE: u32 = 2u; // 1=low(proxy), 2=med, 3=high, 4=ultra

// ── Pass 3: Car-bounded Hybrid SSR + Analytic OBB Proxy Trace ──
@group(0) @binding(1) var<storage, read> cars: array<CarReflItem>;
@group(0) @binding(2) var trVis0: texture_2d<u32>;
@group(0) @binding(3) var trVis1: texture_2d<f32>;
@group(0) @binding(4) var trDepth: texture_depth_2d;
@group(0) @binding(5) var trStaticRefl: texture_2d<f32>;
@group(0) @binding(6) var trSrcColor: texture_2d<f32>;
@group(0) @binding(7) var trSrcDepthMask: texture_2d<f32>;
@group(0) @binding(8) var trSamp: sampler;
@group(0) @binding(9) var trOut: texture_storage_2d<rgba16float, write>;
@group(0) @binding(10) var trMetaOut: texture_storage_2d<rgba16float, write>;

struct ProxyHit {
  hit: bool,
  t: f32,
  col: vec3f,
  alpha: f32,
}

// Ray-OBB slab intersection returning (tEnter, tExit); miss if tExit < max(tEnter, 0.0).
fn crRayObb(ro: vec3f, rd: vec3f, car: CarReflItem, pad: vec3f) -> vec2f {
  let rel = ro - car.centerRad.xyz;
  let lo = vec3f(dot(rel, car.axisXHalfX.xyz), dot(rel, car.axisYHalfY.xyz), dot(rel, car.axisZHalfZ.xyz));
  let ld = vec3f(dot(rd, car.axisXHalfX.xyz), dot(rd, car.axisYHalfY.xyz), dot(rd, car.axisZHalfZ.xyz));
  let halfExt = vec3f(car.axisXHalfX.w, car.axisYHalfY.w, car.axisZHalfZ.w) + pad;
  let safeLd = select(ld, vec3f(1e-6), abs(ld) < vec3f(1e-6));
  let invD = vec3f(1.0) / safeLd;
  let t0 = (-halfExt - lo) * invD;
  let t1 = (halfExt - lo) * invD;
  let tMinV = min(t0, t1);
  let tMaxV = max(t0, t1);
  return vec2f(max(max(tMinV.x, tMinV.y), tMinV.z), min(min(tMaxV.x, tMaxV.y), tMaxV.z));
}

// Analytical tapered-car-body + wheel-arch + live HDR taillight/headlight/strobe proxy shading.
fn crEvalCarProxy(ro: vec3f, rd: vec3f, car: CarReflItem, tMax: f32) -> ProxyHit {
  var res = ProxyHit(false, tMax, vec3f(0.0), 0.0);
  let rel = ro - car.centerRad.xyz;
  let lo = vec3f(dot(rel, car.axisXHalfX.xyz), dot(rel, car.axisYHalfY.xyz), dot(rel, car.axisZHalfZ.xyz));
  let ld = vec3f(dot(rd, car.axisXHalfX.xyz), dot(rd, car.axisYHalfY.xyz), dot(rd, car.axisZHalfZ.xyz));
  let halfExt = vec3f(car.axisXHalfX.w, car.axisYHalfY.w, car.axisZHalfZ.w);
  let safeLd = select(ld, vec3f(1e-6), abs(ld) < vec3f(1e-6));
  let invD = vec3f(1.0) / safeLd;
  let t0 = (-halfExt - lo) * invD;
  let t1 = (halfExt - lo) * invD;
  let tMinV = min(t0, t1);
  let tMaxV = max(t0, t1);
  let tEnter = max(max(tMinV.x, tMinV.y), tMinV.z);
  let tExit = min(min(tMaxV.x, tMaxV.y), tMaxV.z);

  if (tExit > max(tEnter, 0.08) && tEnter < tMax) {
    let tHit = max(tEnter, 0.08);
    let lp = (lo + ld * tHit) / max(halfExt, vec3f(0.5)); // normalized in [-1, 1]^3
    let beltY = 1.0 - 2.0 * car.paintMeta.w;
    var inside = true;
    var isGlass = false;
    if (lp.y > beltY) {
      let hFrac = clamp((lp.y - beltY) / max(1.0 - beltY, 0.15), 0.0, 1.0);
      let cabX = mix(0.88, 0.56, hFrac);
      let cabZ = mix(0.96, 0.78, hFrac);
      if (abs(lp.x + 0.06) > cabX || abs(lp.z) > cabZ) {
        let tMid = mix(tHit, tExit, 0.42);
        let lpMid = (lo + ld * tMid) / max(halfExt, vec3f(0.5));
        let hMid = clamp((lpMid.y - beltY) / max(1.0 - beltY, 0.15), 0.0, 1.0);
        if (lpMid.y <= beltY || (abs(lpMid.x + 0.06) <= mix(0.88, 0.56, hMid) && abs(lpMid.z) <= mix(0.96, 0.78, hMid))) {
          isGlass = lpMid.y > beltY + 0.08 && lpMid.y < 0.86;
        } else {
          inside = false;
        }
      } else {
        isGlass = lp.y < 0.84;
      }
    }

    if (inside) {
      var ln = vec3f(0.0, 1.0, 0.0);
      if (tMinV.x >= tMinV.y && tMinV.x >= tMinV.z) { ln = vec3f(select(1.0, -1.0, ld.x > 0.0), 0.0, 0.0); }
      else if (tMinV.y >= tMinV.z) { ln = vec3f(0.0, select(1.0, -1.0, ld.y > 0.0), 0.0); }
      else { ln = vec3f(0.0, 0.0, select(1.0, -1.0, ld.z > 0.0)); }
      let wn = normalize(car.axisXHalfX.xyz * ln.x + car.axisYHalfY.xyz * ln.y + car.axisZHalfZ.xyz * ln.z);

      let paint = car.paintMeta.rgb;
      let isUnderside = ln.y < -0.5 || lp.y < -0.86;
      let wheelArch = abs(lp.z) > 0.72 && lp.y < -0.34 && (abs(lp.x - 0.56) < 0.22 || abs(lp.x + 0.56) < 0.22);
      var baseCol = paint;
      if (isUnderside || wheelArch) { baseCol = vec3f(0.03, 0.032, 0.038); }
      else if (isGlass) { baseCol = mix(vec3f(0.04, 0.05, 0.075), u.ambientSky.rgb * 0.85, 0.40); }
      else if (lp.y < -0.64) { baseCol = mix(vec3f(0.05, 0.055, 0.06), paint, 0.68); }

      let ndl = max(dot(wn, u.sunDirDirect.xyz), 0.0) * u.sunDirDirect.w;
      let nightLift = mix(0.24, 0.65, 1.0 - u.weatherDay.w);
      let hemi = mix(0.45, 1.0, wn.y * 0.5 + 0.5);
      let cityNightLight = vec3f(0.46, 0.41, 0.34) * (u.weatherDay.z * mix(0.60, 1.0, hemi));
      var col = baseCol * (u.sunColorTime.rgb * ndl * 1.15 + u.ambientSky.rgb * hemi * (0.95 + nightLift) + cityNightLight);
      if (!isUnderside && !wheelArch && !isGlass) {
        let rim = pow(1.0 - clamp(dot(wn, -rd), 0.0, 1.0), 2.5);
        col += (u.ambientSky.rgb * 0.55 + vec3f(0.28, 0.23, 0.16) * u.weatherDay.z) * rim * 0.55;
      }

      let head = car.lamps.x;
      let brake = car.lamps.y;
      let rev = max(car.lamps.z, 0.0);
      let hazard = max(-car.lamps.z, 0.0);
      let tailActive = max(min(head, 1.0) * 0.55, brake);
      let lampDy = (lp.y + 0.06) / 0.14;
      let tailDz = (abs(lp.z) - 0.62) / 0.16;
      let tailOval = exp(-(lampDy * lampDy + tailDz * tailDz));
      if (lp.x < -0.78 && tailActive > 0.02) {
        let tailMask = tailOval * smoothstep(-0.78, -0.94, lp.x);
        let crimson = vec3f(2.4, 0.06, 0.02) * (0.55 + 1.55 * brake + 0.35 * min(head, 1.0));
        col += crimson * tailMask;
        if (rev > 0.05) {
          let revDz = (abs(lp.z) - 0.42) / 0.11;
          let revMask = exp(-(lampDy * lampDy + revDz * revDz)) * smoothstep(-0.78, -0.94, lp.x);
          col += vec3f(2.2, 2.4, 2.6) * (rev * revMask);
        }
        if (hazard > 0.05) {
          let hazDz = (abs(lp.z) - 0.72) / 0.12;
          let hazMask = exp(-(lampDy * lampDy + hazDz * hazDz)) * smoothstep(-0.78, -0.94, lp.x);
          col += vec3f(2.6, 0.85, 0.04) * (hazard * hazMask);
        }
      }
      if (lp.x > 0.78 && head > 0.02) {
        let headDz = (abs(lp.z) - 0.64) / 0.15;
        let headMask = exp(-(lampDy * lampDy + headDz * headDz)) * smoothstep(0.78, 0.94, lp.x);
        col += vec3f(2.8, 2.55, 2.1) * (min(head, 2.0) * headMask);
      }
      let strobePacked = u32(car.lamps.w + 0.5);
      if (strobePacked > 0u && lp.y > 0.62 && abs(lp.x) < 0.30) {
        let sRed = f32(strobePacked & 15u) / 15.0;
        let sBlue = f32((strobePacked >> 4u) & 15u) / 15.0;
        let roofMask = smoothstep(0.60, 0.80, lp.y) * (1.0 - smoothstep(0.15, 0.30, abs(lp.x)));
        col += select(vec3f(0.12, 0.55, 5.2) * sBlue, vec3f(5.2, 0.14, 0.08) * sRed, lp.z < 0.0) * roofMask;
      }

      let thickness = (tExit - tEnter) / max(car.centerRad.w * 0.45, 2.0);
      let edgeAlpha = smoothstep(0.0, 0.28, thickness);
      res = ProxyHit(true, tHit, col, edgeAlpha);
    }
  }
  return res;
}

// Verifies whether a 3D world point lies inside (padded) any candidate car OBB so SSR only reflects vehicles.
fn crPointNearCandidates(wp: vec3f, candMask: vec2u) -> bool {
  for (var word = 0u; word < 2u; word++) {
    var m = select(candMask.x, candMask.y, word == 1u);
    let baseIdx = word * 32u;
    while (m != 0u) {
      let bit = countTrailingZeros(m);
      m &= m - 1u;
      let idx = baseIdx + bit;
      if (idx >= u.srcDims.z) { continue; }
      let car = cars[idx];
      let rel = wp - car.centerRad.xyz;
      let rad = car.centerRad.w + 10.0;
      if (dot(rel, rel) > rad * rad) { continue; }
      let lx = abs(dot(rel, car.axisXHalfX.xyz));
      let ly = abs(dot(rel, car.axisYHalfY.xyz));
      let lz = abs(dot(rel, car.axisZHalfZ.xyz));
      if (lx <= car.axisXHalfX.w + 7.0 && ly <= car.axisYHalfY.w + 5.0 && lz <= car.axisZHalfZ.w + 6.0) {
        return true;
      }
    }
  }
  return false;
}

// A mask texel the march to a car may take for one: an overlay that is not a person.
fn crCarTexel(kind: f32) -> bool { return kind > 0.5 && kind < 1.5; }

// Where a ray is inside box i of u.people: (enter, exit), with exit <= enter where it misses it.
fn crPersonSpan(ro: vec3f, inv: vec3f, i: u32) -> vec2f {
  let a = (u.people[i * 2u].xyz - ro) * inv;
  let b = (u.people[i * 2u + 1u].xyz - ro) * inv;
  let lo = min(a, b);
  let hi = max(a, b);
  return vec2f(max(max(max(lo.x, lo.y), lo.z), 0.05), min(min(hi.x, hi.y), hi.z));
}

// How far behind what the screen shows of a person they still are, cells: a leg's thickness. With more, a ray that passes
// between the legs and then behind the coat would count as meeting the coat.
const PERSON_THICK: f32 = 1.8;

// Marches one person's box and returns (uv, t) where the ray meets what the screen shows of somebody, t < 0 where it does not.
fn crMarchPerson(ro: vec3f, rd: vec3f, span: vec2f, ign: f32) -> vec3f {
  let dim = vec2f(f32(u.srcDims.x), f32(u.srcDims.y));
  let last = vec2i(u.srcDims.xy) - vec2i(1);
  let dt = (span.y - span.x) / 12.0;
  var hit = vec3f(0.0, 0.0, -1.0);
  var lo = span.x;
  var hi = span.y;
  var halvings = 0;
  // Twelve steps to find them, then four halvings of the step that did.
  for (var i = 0; i < 16; i++) {
    let found = hit.z >= 0.0;
    if (select(i >= 12, halvings >= 4, found)) { break; }
    if (found) { halvings++; }
    let t = select(span.x + (f32(i) + ign) * dt, 0.5 * (lo + hi), found);
    let at = crProject(ro + rd * t);
    var on = false;
    if (at.z > CR_NEAR && all(at.xy >= vec2f(0.0)) && all(at.xy < vec2f(1.0))) {
      let dm = textureLoad(trSrcDepthMask, clamp(vec2i(floor(at.xy * dim)), vec2i(0), last), 0);
      let behind = at.z - dm.r;
      on = dm.g > 1.5 && behind >= -0.5 && behind <= PERSON_THICK;
    }
    if (on) { hit = vec3f(at.xy, t); hi = t; } else { lo = t; }
  }
  return hit;
}

// Whether something of the world stands in a ray's way before t: a low wall with somebody behind it. As in the march to the
// cars, the ray is behind what the screen shows there. The slack grows as the ground one pixel covers does.
fn crWorldBefore(ro: vec3f, rd: vec3f, t: f32, ign: f32) -> bool {
  let dim = vec2f(f32(u.srcDims.x), f32(u.srcDims.y));
  let last = vec2i(u.srcDims.xy) - vec2i(1);
  for (var i = 1; i < 24; i++) {
    let s = t * (f32(i) + ign) / 24.0;
    let at = crProject(ro + rd * s);
    if (s > 1.0 && at.z > CR_NEAR && all(at.xy >= vec2f(0.0)) && all(at.xy < vec2f(1.0))) {
      let dm = textureLoad(trSrcDepthMask, clamp(vec2i(floor(at.xy * dim)), vec2i(0), last), 0);
      let behind = at.z - dm.r;
      if (dm.g < 0.5 && behind > 0.25 + 1e-4 * at.z * at.z && behind < 55.0) { return true; }
    }
  }
  return false;
}

// The first of the people the ray meets before maxT, as crMarchPerson says it. Most rays miss the box around all of them;
// one that passes through somebody's box without meeting them goes on to whoever is behind. Only a ray that met somebody
// asks what stands before them.
fn crMarchPeople(ro: vec3f, rd: vec3f, maxT: f32, ign: f32) -> vec3f {
  let inv = vec3f(1.0) / select(rd, vec3f(1e-6), abs(rd) < vec3f(1e-6));
  var best = vec3f(0.0, 0.0, -1.0);
  let around = crPersonSpan(ro, inv, 0u);
  if (around.y > around.x && around.x < maxT) {
    var most = maxT;
    for (var i = 1u; i <= u32(u.people[0].w); i++) {
      let span = crPersonSpan(ro, inv, i);
      if (span.y > span.x && span.x < most) {
        let hit = crMarchPerson(ro, rd, span, ign);
        if (hit.z >= 0.0 && hit.z < most) { best = hit; most = hit.z; }
      }
    }
    if (best.z >= 0.0 && crWorldBefore(ro, rd, best.z, ign)) { best.z = -1.0; }
  }
  return best;
}

fn crIgn(px: vec2u, frame: f32) -> f32 {
  let p = vec2f(px) + vec2f(frame * 5.588238, frame * 5.588238);
  return fract(52.9829189 * fract(dot(p, vec2f(0.06711056, 0.00583715))));
}

@compute @workgroup_size(8, 8, 1)
fn cs_car_refl_trace(@builtin(global_invocation_id) gid: vec3u) {
  let tW = u.dims.z;
  let tH = u.dims.w;
  if (gid.x >= tW || gid.y >= tH) { return; }

  let fullW = u.dims.x;
  let fullH = u.dims.y;
  let maxFull = vec2u(fullW - 1u, fullH - 1u);
  let scale2 = (tW < fullW);
  let fpx = select(gid.xy, min(gid.xy * 2u, maxFull), scale2);

  let v0 = textureLoad(trVis0, vec2i(fpx), 0);
  var v1 = vec4f(-1.0, 0.0, 0.0, 0.0);
  var rd = vec3f(0.0, 0.0, 1.0);
  var surf = crNoSurface();
  // Dry road, walls and sky are known not to reflect: no more loads, no ray, no wetness.
  if (!crCull() || crMayReflect(v0.w)) {
    v1 = textureLoad(trVis1, vec2i(fpx), 0);
    let sceneZ = textureLoad(trDepth, vec2i(fpx), 0);
    rd = crRayAt(fpx);
    surf = crEvalSurface(fpx, v0, v1, sceneZ, rd);
  }
  if (!surf.valid || (u.srcDims.z == 0u && u.people[0].w < 0.5)) {
    textureStore(trOut, vec2i(gid.xy), vec4f(0.0));
    textureStore(trMetaOut, vec2i(gid.xy), vec4f(-1.0, 0.0, 0.9, 0.0));
    return;
  }

  var staticHitT = 60000.0;
  let hasSplit = (u.srcDims.w & 2u) != 0u;
  if (hasSplit && surf.isWetTop) {
    let rDim = max(vec2i(u.prevTraceDims.zw), vec2i(1));
    let rCoord = clamp(vec2i(fpx >> vec2u(1u)), vec2i(0), rDim - vec2i(1));
    let sr = textureLoad(trStaticRefl, rCoord, 0);
    if (sr.a < -0.5) {
      textureStore(trOut, vec2i(gid.xy), vec4f(0.0));
      textureStore(trMetaOut, vec2i(gid.xy), vec4f(-1.0, 0.0, surf.effRough, 0.0));
      return;
    }
    staticHitT = sr.a;
  }

  var reflDir = reflect(rd, surf.normal);
  if (!surf.isGlass && reflDir.y < 0.012) {
    reflDir = normalize(vec3f(reflDir.x, 0.012, reflDir.z));
  }
  let ro = surf.pos + surf.normal * 0.25;
  let maxDist = u.gridInfo.w;

  let ign = crIgn(gid.xy, u.forwardFrame.w);
  var person = vec3f(0.0, 0.0, -1.0);
  if (QUALITY_MODE > 1u && u.people[0].w > 0.5) {
    // What the static reflection already found in front of them hides them (a leg's width of slack: it reads one pixel in four).
    person = crMarchPeople(ro, reflDir, select(maxDist, min(maxDist, staticHitT + 3.0), staticHitT > 0.0), ign);
  }

  var candMask = vec2u(0u);
  if (u.srcDims.z > 0u) { candMask = crCollectGridCandidates(ro.xz, reflDir.xz, maxDist); }
  if (person.z < 0.0 && (candMask.x | candMask.y) == 0u) {
    textureStore(trOut, vec2i(gid.xy), vec4f(0.0));
    textureStore(trMetaOut, vec2i(gid.xy), vec4f(-1.0, surf.mirror, surf.effRough, crSurfTag(v0, v1, surf.isGlass)));
    return;
  }

  var tSearchMin = maxDist;
  var tSearchMax = 0.0;
  var bestCarRad = 22.0;
  var anyBox = false;
  var proxy = ProxyHit(false, maxDist, vec3f(0.0), 0.0);
  let padSearch = vec3f(6.5, 4.5, 5.5);

  for (var word = 0u; word < 2u; word++) {
    var m = select(candMask.x, candMask.y, word == 1u);
    let baseIdx = word * 32u;
    while (m != 0u) {
      let bit = countTrailingZeros(m);
      m &= m - 1u;
      let idx = baseIdx + bit;
      if (idx >= u.srcDims.z) { continue; }
      let car = cars[idx];
      let span = crRayObb(ro, reflDir, car, padSearch);
      if (span.y > max(span.x, 0.1) && span.x < maxDist) {
        anyBox = true;
        let tA = max(span.x, 0.15);
        let tB = min(span.y, maxDist);
        if (tA < tSearchMin) {
          tSearchMin = tA;
          bestCarRad = car.centerRad.w;
        }
        tSearchMax = max(tSearchMax, tB);
        let ph = crEvalCarProxy(ro, reflDir, car, proxy.t);
        if (ph.hit && ph.t < proxy.t) {
          proxy = ph;
        }
      }
    }
  }

  // A person in front of every car box is the answer: the march to the cars behind them is not needed.
  let personFirst = person.z >= 0.0 && person.z <= tSearchMin;
  if (!personFirst && (!anyBox || (staticHitT > 25.0 && tSearchMin > staticHitT + 35.0))) {
    textureStore(trOut, vec2i(gid.xy), vec4f(0.0));
    textureStore(trMetaOut, vec2i(gid.xy), vec4f(-1.0, surf.mirror, surf.effRough, crSurfTag(v0, v1, surf.isGlass)));
    return;
  }

  var outCol = vec3f(0.0);
  var outConf = 0.0;
  var outReflT = -1.0;

  if (QUALITY_MODE <= 1u) {
    if (proxy.hit) {
      let distFade = 1.0 - smoothstep(maxDist * 0.72, maxDist, proxy.t);
      outCol = proxy.col;
      outConf = proxy.alpha * distFade;
      outReflT = proxy.t;
    }
    textureStore(trOut, vec2i(gid.xy), vec4f(min(max(outCol, vec3f(0.0)), vec3f(60000.0)), outConf));
    textureStore(trMetaOut, vec2i(gid.xy), vec4f(outReflT, surf.mirror, surf.effRough, f32(visSurfTag(v0, true))));
    return;
  }

  let srcDimF = vec2f(f32(u.srcDims.x), f32(u.srcDims.y));
  let srcMaxI = vec2i(i32(u.srcDims.x) - 1, i32(u.srcDims.y) - 1);
  let srcUvScale = u.jitterUvScale.zw;

  var occludedByWall = false;
  if (!personFirst && tSearchMin > 30.0) {
    for (var oi = 1; oi <= 4; oi++) {
      let ot = tSearchMin * (f32(oi) - 0.5 + (ign - 0.5) * 0.3) * 0.25;
      let oProj = crProject(ro + reflDir * ot);
      if (oProj.z > CR_NEAR && all(oProj.xy > vec2f(0.002)) && all(oProj.xy < vec2f(0.998))) {
        let oCoord = clamp(vec2i(floor(oProj.xy * srcDimF)), vec2i(0), srcMaxI);
        let dm = textureLoad(trSrcDepthMask, oCoord, 0);
        if (dm.g < 0.5 && oProj.z > dm.r + 3.0 && oProj.z < dm.r + 70.0) {
          occludedByWall = true;
          break;
        }
      }
    }
  }

  if (occludedByWall) {
    textureStore(trOut, vec2i(gid.xy), vec4f(0.0));
    textureStore(trMetaOut, vec2i(gid.xy), vec4f(-1.0, surf.mirror, surf.effRough, f32(visSurfTag(v0, true))));
    return;
  }

  let tLo = max(0.35, tSearchMin - 2.0);
  let tHi = min(tSearchMax + 2.5, maxDist);
  let steps = u32(max(u.tuning.x, 8.0));
  let binSteps = u32(max(u.tuning.y, 2.0));
  let dt = (tHi - tLo) / f32(steps);
  let carThick = clamp(bestCarRad * 1.45, 14.0, 42.0);

  var ssrHit = false;
  var ssrT = tHi;
  var ssrUv = vec2f(0.0);
  var prevT = tLo;

  for (var si = 0u; si < 64u && !personFirst; si++) {
    if (si >= steps) { break; }
    let t = tLo + (f32(si) + ign) * dt;
    let wp = ro + reflDir * t;
    let proj = crProject(wp);
    if (proj.z <= CR_NEAR || any(proj.xy < vec2f(0.0)) || any(proj.xy > vec2f(1.0))) {
      prevT = t;
      continue;
    }
    let sCoord = clamp(vec2i(floor(proj.xy * srcDimF)), vec2i(0), srcMaxI);
    let dm = textureLoad(trSrcDepthMask, sCoord, 0);
    let surfLin = dm.r;
    let isOv = crCarTexel(dm.g);
    let diff = proj.z - surfLin;

    if (dm.g < 0.5 && diff > 2.2 && diff < 55.0) {
      break;
    }
    if (isOv && diff >= -1.2 && diff <= carThick) {
      var bLo = prevT;
      var bHi = t;
      var bUv = proj.xy;
      var bBestT = t;
      for (var bi = 0u; bi < 6u; bi++) {
        if (bi >= binSteps) { break; }
        let midT = 0.5 * (bLo + bHi);
        let mProj = crProject(ro + reflDir * midT);
        if (mProj.z > CR_NEAR && all(mProj.xy >= vec2f(0.0)) && all(mProj.xy <= vec2f(1.0))) {
          let mCoord = clamp(vec2i(floor(mProj.xy * srcDimF)), vec2i(0), srcMaxI);
          let mdm = textureLoad(trSrcDepthMask, mCoord, 0);
          let mDiff = mProj.z - mdm.r;
          if (crCarTexel(mdm.g) && mDiff >= -1.2 && mDiff <= carThick) {
            bHi = midT;
            bUv = mProj.xy;
            bBestT = midT;
          } else {
            bLo = midT;
          }
        } else {
          bLo = midT;
        }
      }
      let hitCoord = clamp(vec2i(floor(bUv * srcDimF)), vec2i(0), srcMaxI);
      let hdm = textureLoad(trSrcDepthMask, hitCoord, 0);
      let hitPos = ro + reflDir * bBestT;
      if (crCarTexel(hdm.g) && crPointNearCandidates(hitPos, candMask)) {
        ssrHit = true;
        ssrT = bBestT;
        ssrUv = bUv;
        break;
      }
    }
    prevT = t;
  }

  // Whichever the ray meets first. Without a seen car its proxy says how far that is.
  let carT = select(select(maxDist, proxy.t, proxy.hit), ssrT, ssrHit);
  let isPerson = person.z >= 0.0 && person.z <= carT;
  if (isPerson) { ssrHit = true; ssrT = person.z; ssrUv = person.xy; }

  if (ssrHit) {
    let coneSpread = surf.effRough * smoothstep(2.0, 55.0, ssrT);
    let mipLevel = clamp(coneSpread * 5.2 + max(surf.effRough - 0.055, 0.0) * 6.5, 0.0, u.tuning.z);
    let sampleUv = clamp(ssrUv, vec2f(0.001), vec2f(0.999)) * srcUvScale;
    let ssrCol = textureSampleLevel(trSrcColor, trSamp, sampleUv, mipLevel).rgb;
    let edgeDist = min(min(ssrUv.x, 1.0 - ssrUv.x), min(ssrUv.y, 1.0 - ssrUv.y));
    let edgeFade = smoothstep(0.0, 0.045, edgeDist);
    let distFade = 1.0 - smoothstep(maxDist * 0.78, maxDist, ssrT);
    if (proxy.hit && !isPerson && edgeFade < 0.99) {
      outCol = mix(proxy.col, ssrCol, edgeFade);
      outConf = max(edgeFade, proxy.alpha * 0.85) * distFade;
    } else {
      outCol = ssrCol;
      outConf = edgeFade * distFade;
    }
    outReflT = ssrT;
  } else if (proxy.hit) {
    let distFade = 1.0 - smoothstep(maxDist * 0.72, maxDist, proxy.t);
    outCol = proxy.col * 0.82;
    outConf = proxy.alpha * 0.76 * distFade;
    outReflT = proxy.t;
  }

  textureStore(trOut, vec2i(gid.xy), vec4f(min(max(outCol, vec3f(0.0)), vec3f(60000.0)), clamp(outConf, 0.0, 1.0)));
  textureStore(trMetaOut, vec2i(gid.xy), vec4f(outReflT, surf.mirror, surf.effRough, crSurfTag(v0, v1, surf.isGlass)));
}
`

const CAR_REFL_FILTER_WGSL = /* wgsl */ `
${CAR_REFL_SHARED_WGSL}

override USE_TEMPORAL: bool = false;

// ── Pass 4: Plane-ID Anisotropic Wet-Streak Bilateral Spatial Filter + Ultra Temporal Accumulation ──
@group(0) @binding(1) var fltVis0: texture_2d<u32>;
@group(0) @binding(2) var fltVis1: texture_2d<f32>;
@group(0) @binding(3) var fltRawIn: texture_2d<f32>;
@group(0) @binding(4) var fltMetaIn: texture_2d<f32>;
@group(0) @binding(5) var fltHistIn: texture_2d<f32>;
@group(0) @binding(6) var fltOut: texture_storage_2d<rgba16float, write>;

// Whether none of the nine texels the filter gathers (its own among them) holds a car.
fn crNoCarNear(coord: vec2i, maxT: vec2i, stretchY: i32) -> bool {
  var none = true;
  for (var i = 0; i < 9 && none; i++) {
    let stepOff = vec2i(i % 3 - 1, (i / 3 - 1) * stretchY);
    none = textureLoad(fltRawIn, clamp(coord + stepOff, vec2i(0), maxT), 0).a <= 0.0;
  }
  return none;
}

@compute @workgroup_size(8, 8, 1)
fn cs_car_refl_filter(@builtin(global_invocation_id) gid: vec3u) {
  let tW = u.dims.z;
  let tH = u.dims.w;
  if (gid.x >= tW || gid.y >= tH) { return; }

  let coord = vec2i(gid.xy);
  let maxT = vec2i(i32(tW) - 1, i32(tH) - 1);
  let fullW = u.dims.x;
  let fullH = u.dims.y;
  let maxFull = vec2u(fullW - 1u, fullH - 1u);
  let scale2 = (tW < fullW);
  let fpx = select(gid.xy, min(gid.xy * 2u, maxFull), scale2);

  let rawC = textureLoad(fltRawIn, coord, 0);
  let metaC = textureLoad(fltMetaIn, coord, 0);
  let curTag = metaC.a;
  var v1C = vec4f(-1.0, 0.0, 0.0, 0.0);
  if (!crCull() || curTag >= 0.5) { v1C = textureLoad(fltVis1, vec2i(fpx), 0); }
  let isPane = curTag >= 191.5 && curTag <= 199.5;
  let effRough = clamp(metaC.b, 0.045, 1.0);
  let hitT = max(select(v1C.x, v1C.y, isPane), 0.0);

  if (curTag < 0.5) {
    textureStore(fltOut, coord, vec4f(0.0));
    return;
  }

  let reflT = select(25.0, metaC.r, metaC.r >= 0.0);
  let contactScale = smoothstep(3.0, 40.0, reflT);
  let roughScale = smoothstep(0.045, 0.22, effRough);
  let stretchY = 1 + i32(round((0.5 + 1.5 * roughScale) * (0.4 + 0.6 * contactScale)));
  // No car here or beside: the gather sums to no confidence, and history is clamped to the same, so the answer is zero.
  if (crCull() && rawC.a <= 0.0 && crNoCarNear(coord, maxT, stretchY)) {
    textureStore(fltOut, coord, vec4f(0.0));
    return;
  }
  let invZSig = 1.0 / max(hitT * 0.09, 2.0);
  let neighborGain = mix(0.28, 1.0, roughScale);

  var sumPremul = rawC.rgb * rawC.a;
  var sumConf = rawC.a;
  var minConf = rawC.a;
  var maxConf = rawC.a;
  var sumW = 1.0;
  var m1 = rawC.rgb * rawC.a;
  var m2 = m1 * m1;
  var mW = 1.0;

  for (var oy = -1; oy <= 1; oy++) {
    for (var ox = -1; ox <= 1; ox++) {
      if (ox == 0 && oy == 0) { continue; }
      let stepOff = vec2i(ox, oy * stretchY);
      let nCoord = clamp(coord + stepOff, vec2i(0), maxT);
      let nMeta = textureLoad(fltMetaIn, nCoord, 0);
      if (abs(nMeta.a - curTag) > 0.5) { continue; }
      let nfpx = select(vec2u(nCoord), min(vec2u(nCoord) * 2u, maxFull), scale2);
      let nV1 = textureLoad(fltVis1, vec2i(nfpx), 0);
      let nHitT = select(nV1.x, nV1.y, isPane);
      if (nHitT < 0.0) { continue; }
      let dzW = exp(-abs(nHitT - hitT) * invZSig);
      let nRaw = textureLoad(fltRawIn, nCoord, 0);
      let kern = select(0.55, 0.85, ox == 0);
      let w = kern * dzW * neighborGain;
      let premul = nRaw.rgb * nRaw.a;
      sumPremul += premul * w;
      sumConf += nRaw.a * w;
      minConf = min(minConf, nRaw.a);
      maxConf = max(maxConf, nRaw.a);
      sumW += w;
      m1 += premul * dzW;
      m2 += (premul * premul) * dzW;
      mW += dzW;
    }
  }

  let filtConf = clamp(sumConf / max(sumW, 1e-4), 0.0, 1.0);
  let filtCol = select(vec3f(0.0), sumPremul / max(sumConf, 1e-4), sumConf > 1e-4);
  var outPremul = filtCol * filtConf;
  var outConf = filtConf;

  if (USE_TEMPORAL && (u.srcDims.w & 16u) != 0u && u.prevTraceDims.x >= 1.0 && u.prevTraceDims.y >= 1.0) {
    let rdC = crRayAt(fpx);
    let virtDist = select(hitT, hitT + min(metaC.r, 1600.0), metaC.r >= 0.0 && effRough < 0.25);
    let pClip = u.prevViewProj * vec4f(u.eyeTanHalf.xyz + rdC * virtDist, 1.0);
    if (pClip.w > 1e-4) {
      let pNdc = pClip.xy / pClip.w;
      let pUv = vec2f(pNdc.x * 0.5 + 0.5, 0.5 - pNdc.y * 0.5);
      if (all(pUv >= vec2f(0.0)) && all(pUv < vec2f(1.0))) {
        let pMax = max(vec2i(u.prevTraceDims.xy) - vec2i(1), vec2i(0));
        let pCoord = clamp(vec2i(floor(pUv * u.prevTraceDims.xy)), vec2i(0), pMax);
        let hTap = textureLoad(fltHistIn, pCoord, 0);
        let hPremul = hTap.rgb * hTap.a;
        let meanP = m1 / max(mW, 1e-4);
        let sigmaP = sqrt(max(m2 / max(mW, 1e-4) - meanP * meanP, vec3f(0.0)));
        let clampedP = clamp(hPremul, max(meanP - sigmaP * 1.25 - vec3f(0.015), vec3f(0.0)), meanP + sigmaP * 1.25 + vec3f(0.015));
        let clampedConf = clamp(hTap.a, minConf, maxConf);
        let alpha = select(0.55, 0.34, abs(hTap.a - filtConf) < 0.22);
        outPremul = mix(clampedP, outPremul, alpha);
        outConf = clamp(mix(clampedConf, filtConf, alpha), 0.0, 1.0);
      }
    }
  }

  let finalCol = select(vec3f(0.0), outPremul / max(outConf, 1e-4), outConf > 1e-4);
  textureStore(fltOut, coord, vec4f(min(max(finalCol, vec3f(0.0)), vec3f(60000.0)), outConf));
}
`

const CAR_REFL_COMPOSITE_WGSL = /* wgsl */ `
${CAR_REFL_SHARED_WGSL}

override USE_REACTIVE: bool = false;
override USE_EXACT_REPLACE: bool = false;

@group(0) @binding(1) var cmpVis0: texture_2d<u32>;
@group(0) @binding(2) var cmpVis1: texture_2d<f32>;
@group(0) @binding(3) var cmpDepth: texture_depth_2d;
@group(0) @binding(4) var cmpRefl: texture_2d<f32>;
@group(0) @binding(5) var cmpMeta: texture_2d<f32>;
@group(0) @binding(6) var cmpStaticRefl: texture_2d<f32>;
@group(0) @binding(7) var cmpSrcColor: texture_2d<f32>;
@group(0) @binding(8) var cmpSamp: sampler;

@vertex fn vs(@builtin(vertex_index) vid: u32) -> @builtin(position) vec4f {
  let p = vec2f(f32((vid << 1u) & 2u), f32(vid & 2u));
  return vec4f(p * 2.0 - 1.0, 0.5, 1.0);
}

struct CompResult {
  color: vec4f,
  reactive: vec4f,
  hit: bool,
}

// The half-size texels a full-size pixel is upsampled from: (b0, b1). Its own texel (px >> 1) is always one of the four.
fn crUpTexels(px: vec2i, maxT: vec2i) -> vec4i {
  let f = (vec2f(px) - vec2f(0.5)) * 0.5;
  let b0 = clamp(vec2i(floor(f)), vec2i(0), maxT);
  return vec4i(b0, min(b0 + vec2i(1), maxT));
}

// The most confidence the resolve below can give this pixel: its own texel at full size, the best of its four at half.
fn crConfPeak(px: vec2i) -> f32 {
  let maxT = max(vec2i(u.dims.zw) - vec2i(1), vec2i(0));
  var peak = 0.0;
  if (all(u.dims.zw == u.dims.xy)) {
    peak = textureLoad(cmpRefl, px, 0).a;
  } else {
    let b = crUpTexels(px, maxT);
    peak = max(
      max(textureLoad(cmpRefl, b.xy, 0).a, textureLoad(cmpRefl, b.zy, 0).a),
      max(textureLoad(cmpRefl, b.xw, 0).a, textureLoad(cmpRefl, b.zw, 0).a),
    );
  }
  return peak;
}

fn evalComposite(fragXY: vec2f) -> CompResult {
  var res = CompResult(vec4f(0.0), vec4f(0.0), false);
  let px = vec2i(fragXY);
  let fullW = i32(u.dims.x);
  let fullH = i32(u.dims.y);
  var wanted = px.x >= 0 && px.y >= 0 && px.x < fullW && px.y < fullH;
  // Most of the screen reflects no car. Ask that first: the surface costs three wide loads, and wet ground its noise too.
  if (wanted && crCull()) { wanted = crConfPeak(px) > 0.003; }
  if (!wanted) { return res; }

  let v0 = textureLoad(cmpVis0, px, 0);
  let v1 = textureLoad(cmpVis1, px, 0);
  let sceneZ = textureLoad(cmpDepth, px, 0);
  let rd = crRayAt(vec2u(px));
  let surf = crEvalSurface(vec2u(px), v0, v1, sceneZ, rd);
  if (!surf.valid) { return res; }

  let tW = i32(u.dims.z);
  let tH = i32(u.dims.w);
  let maxT = max(vec2i(tW - 1, tH - 1), vec2i(0));
  var reflCol = vec3f(0.0);
  var conf = 0.0;
  var reflT = -1.0;

  if (tW == fullW && tH == fullH) {
    let s = textureLoad(cmpRefl, px, 0);
    let m = textureLoad(cmpMeta, px, 0);
    reflCol = s.rgb;
    conf = s.a;
    reflT = m.r;
  } else {
    let f = (vec2f(px) - vec2f(0.5)) * 0.5;
    let up = crUpTexels(px, maxT);
    let b0 = up.xy;
    let b1 = up.zw;
    let fr = clamp(f - vec2f(b0), vec2f(0.0), vec2f(1.0));
    let maxFull = vec2i(fullW - 1, fullH - 1);
    let invSig = 1.0 / max(surf.hitT * 0.08, 2.0);

    var sumPremul = vec3f(0.0);
    var sumConf = 0.0;
    var sumT = 0.0;
    var sumTW = 0.0;
    var sumW = 0.0;

    let coords = array<vec2i, 4>(b0, vec2i(b1.x, b0.y), vec2i(b0.x, b1.y), b1);
    let bws = array<f32, 4>((1.0 - fr.x) * (1.0 - fr.y), fr.x * (1.0 - fr.y), (1.0 - fr.x) * fr.y, fr.x * fr.y);
    for (var i = 0u; i < 4u; i++) {
      let tc = coords[i];
      let fc = min(tc * 2, maxFull);
      let pW = sameVoxelPlane(v0, textureLoad(cmpVis0, fc, 0));
      let nT = textureLoad(cmpVis1, fc, 0).x;
      if (pW > 0.1 && nT >= 0.0) {
        let s = textureLoad(cmpRefl, tc, 0);
        let m = textureLoad(cmpMeta, tc, 0);
        let w = bws[i] * pW * exp(-abs(nT - surf.hitT) * invSig);
        sumPremul += (s.rgb * s.a) * w;
        sumConf += s.a * w;
        if (m.r >= 0.0) {
          sumT += m.r * (s.a * w);
          sumTW += s.a * w;
        }
        sumW += w;
      }
    }
    if (sumW > 1e-5) {
      conf = clamp(sumConf / sumW, 0.0, 1.0);
      reflCol = select(vec3f(0.0), sumPremul / max(sumConf, 1e-4), sumConf > 1e-4);
      reflT = select(-1.0, sumT / max(sumTW, 1e-4), sumTW > 1e-4);
    } else {
      let ownCoord = clamp(px >> vec2u(1u), vec2i(0), maxT);
      let own = textureLoad(cmpRefl, ownCoord, 0);
      reflCol = own.rgb;
      conf = own.a;
      reflT = textureLoad(cmpMeta, ownCoord, 0).r;
    }
  }

  if (conf <= 0.003) { return res; }

  var seen = reflCol;
  let lumW = vec3f(0.2126, 0.7152, 0.0722);
  let nightSkyLum = max(dot(u.ambientSky.rgb, lumW) * 0.45, 0.025);
  if (surf.wetNight > 0.0) {
    // Cars are solid physical bodies lit by streetlights & lamps, not overcast night sky:
    // keep paint colour legible on wet night asphalt and give emissive lamps a vivid wet gleam.
    let l = dot(seen, lumW);
    let vivid = max(mix(vec3f(l), seen, 1.18), vec3f(0.0));
    let lampBoost = 1.0 + 0.35 * smoothstep(0.35, 1.5, l);
    seen = mix(seen, vivid * lampBoost, surf.wetNight);
  }
  let contactBoost = select(0.0, 1.0 - smoothstep(4.0, 55.0, reflT), reflT >= 0.0);
  let filmLift = select(0.0, (1.0 - surf.puddle) * u.weatherDay.y * (0.14 + 0.24 * contactBoost), surf.isWetTop);
  let carMirror = clamp(surf.mirror + filmLift, 0.0, 0.96);
  let reflContrib = min(seen * carMirror, vec3f(24.0));
  let reactVal = clamp(conf * carMirror * 1.15, 0.0, 0.90);

  if (USE_EXACT_REPLACE && (u.srcDims.w & 2u) != 0u) {
    let dstCol = textureLoad(cmpSrcColor, px, 0).rgb;
    let rDim = max(vec2i(u.prevTraceDims.zw), vec2i(1));
    let rCoord = clamp(px >> vec2u(1u), vec2i(0), rDim - vec2i(1));
    let sr = textureLoad(cmpStaticRefl, rCoord, 0);
    var staticSeen = select(vec3f(0.0), sr.rgb, sr.a >= 0.0);
    if (surf.wetNight > 0.0 && sr.a >= 0.0) {
      staticSeen = asphWetSeen(staticSeen, nightSkyLum, surf.wetNight, surf.puddle);
    }
    let estStatic = min(dstCol, max(staticSeen * surf.mirror, vec3f(0.0)));
    let ownApprox = max(dstCol - estStatic, vec3f(0.0));
    let replaced = ownApprox + mix(estStatic, reflContrib, conf);
    res = CompResult(vec4f(min(replaced, vec3f(60000.0)), 1.0), vec4f(reactVal, 0.0, 0.0, 1.0), true);
  } else {
    let occScale = select(0.76, mix(0.68, 0.88, surf.puddle), surf.isWetTop);
    let alpha = clamp(conf * carMirror * occScale, 0.0, 0.88);
    res = CompResult(vec4f(reflContrib * conf, alpha), vec4f(reactVal, 0.0, 0.0, 1.0), true);
  }
  return res;
}

@fragment fn fs_color(@builtin(position) at: vec4f) -> @location(0) vec4f {
  let r = evalComposite(at.xy);
  if (!r.hit) { discard; }
  return r.color;
}

struct CompReactOut {
  @location(0) color: vec4f,
  @location(1) reactive: vec4f,
}

@fragment fn fs_color_react(@builtin(position) at: vec4f) -> CompReactOut {
  let r = evalComposite(at.xy);
  if (!r.hit) { discard; }
  return CompReactOut(r.color, r.reactive);
}
`

/** Compiled WGSL sources exported for offline Naga validation without creating GPU pipelines. */
export const CAR_REFL_SHADERS = Object.freeze({
  prep: CAR_REFL_PREP_WGSL,
  mip: CAR_REFL_MIP_WGSL,
  trace: CAR_REFL_TRACE_WGSL,
  filter: CAR_REFL_FILTER_WGSL,
  composite: CAR_REFL_COMPOSITE_WGSL,
})

export interface CarReflectionsInput {
  readonly encoder: GPUCommandEncoder
  readonly quality: CarReflectionQuality
  readonly view: View
  readonly size: readonly [number, number]
  readonly allocSize: readonly [number, number]
  readonly sceneColorView: GPUTextureView
  readonly sceneDepthView: GPUTextureView
  readonly vis0View: GPUTextureView
  readonly vis1View: GPUTextureView
  readonly staticReflView: GPUTextureView | null
  readonly staticReflDims: readonly [number, number]
  readonly bodies: readonly CarReflBody[]
  /** The people near by, nearest first, as `CharacterRenderer.reflected` wrote them, and how many (`carReflPeopleOf`). */
  readonly people?: Float32Array
  readonly peopleCount?: number
  readonly rain: number
  readonly wetness: number
  readonly nightDark: number
  readonly day: number
  readonly rainMode: number
  readonly time: number
  readonly sunDir: readonly [number, number, number]
  readonly shownDirect: number
  readonly sunColor: readonly [number, number, number] | readonly [number, number, number, number]
  readonly ambientColor: readonly [number, number, number] | readonly [number, number, number, number]
  readonly ndcJitter: readonly [number, number]
  readonly cameraCut: boolean
  readonly writeReactive: boolean
  /** False runs the work the cull skips (`engine.off` `carReflCull`), to time it. The picture is the same. Default true. */
  readonly cull?: boolean
}

export interface CarReflectionsStats {
  readonly active: boolean
  readonly quality: CarReflectionQuality
  readonly cars: number
  readonly traceWidth: number
  readonly traceHeight: number
  readonly vramBytes: number
  /** Whether the last frame that ran skipped what it could (`CAR_REFL_CULL`). */
  readonly culled: boolean
}

export interface CarReflectionsPass {
  /** Ensures pipelines required for `quality` are compiled asynchronously (per-tier lazy compile). */
  warm(quality?: CarReflectionQuality): Promise<void>
  /** Runs compute prep/trace/filter passes and prepares the composite bind group; returns true when composite should draw. */
  prepare(input: CarReflectionsInput): boolean
  /** Records the fullscreen composite draw into the active `(scene-color[, taa-reactive])` render pass. */
  record(pass: GPURenderPassEncoder, withReactive?: boolean): void
  /** Resets temporal reflection history (e.g. on camera cut or weather jump). */
  /** Marks the pass inactive for telemetry when skipped by an external gate (mirrors off, indoors, debug off). */
  markInactive(quality: CarReflectionQuality): void
  resetHistory(): void
  /** Releases full/half-res working reflection textures before orientation refit or background trim while keeping pipelines warm (#2641). */
  releaseTargets(): void
  readonly ready: boolean
  readonly stats: CarReflectionsStats
  destroy(): void
}

function writeAnchoredViewProj(out: Float32Array, offset: number, c: View, eyeLocal: readonly [number, number, number], aspect: number): void {
  const f = 1 / c.tanHalf
  const bx = -c.forward[0], by = -c.forward[1], bz = -c.forward[2]
  const rx = c.right[0], ry = c.right[1], rz = c.right[2]
  const ux = c.up[0], uy = c.up[1], uz = c.up[2]
  const ex = eyeLocal[0], ey = eyeLocal[1], ez = eyeLocal[2]
  const tx = -(rx * ex + ry * ey + rz * ez)
  const ty = -(ux * ex + uy * ey + uz * ez)
  const tz = -(bx * ex + by * ey + bz * ez)
  const fx = f / aspect
  // Column-major infinite reversed-Z VP = P * V (the same layout the retired hero renderer used).
  out[offset + 0] = fx * rx; out[offset + 1] = f * ux; out[offset + 2] = 0; out[offset + 3] = -bx
  out[offset + 4] = fx * ry; out[offset + 5] = f * uy; out[offset + 6] = 0; out[offset + 7] = -by
  out[offset + 8] = fx * rz; out[offset + 9] = f * uz; out[offset + 10] = 0; out[offset + 11] = -bz
  out[offset + 12] = fx * tx; out[offset + 13] = f * ty; out[offset + 14] = NEAR; out[offset + 15] = -tz
}

export function createCarReflections(device: GPUDevice, sceneFormat: GPUTextureFormat): CarReflectionsPass {
  let destroyed = false
  let ready = false
  const warmingTier = new Map<CarReflectionQuality, Promise<void>>()

  // Layouts & shader modules (created lazily on first non-off warm).
  let prepBgl: GPUBindGroupLayout | null = null
  let mipBgl: GPUBindGroupLayout | null = null
  let traceBgl: GPUBindGroupLayout | null = null
  let filterBgl: GPUBindGroupLayout | null = null
  let compBgl: GPUBindGroupLayout | null = null
  let prepLayout: GPUPipelineLayout | null = null
  let mipLayout: GPUPipelineLayout | null = null
  let traceLayout: GPUPipelineLayout | null = null
  let filterLayout: GPUPipelineLayout | null = null
  let compLayout: GPUPipelineLayout | null = null
  let prepModP: Promise<GPUShaderModule> | null = null
  let mipModP: Promise<GPUShaderModule> | null = null
  let traceModP: Promise<GPUShaderModule> | null = null
  let filterModP: Promise<GPUShaderModule> | null = null
  let compModP: Promise<GPUShaderModule> | null = null

  let prepPipe: GPUComputePipeline | null = null
  let mipPipe: GPUComputePipeline | null = null
  const tracePipes: Partial<Record<CarReflectionQuality, GPUComputePipeline>> = {}
  let filterSpatialPipe: GPUComputePipeline | null = null
  let filterTemporalPipe: GPUComputePipeline | null = null
  let compColorPipe: GPURenderPipeline | null = null
  let compReactPipe: GPURenderPipeline | null = null
  let compExactColorPipe: GPURenderPipeline | null = null
  let compExactReactPipe: GPURenderPipeline | null = null

  // Lazily allocated base buffers & 1x1 fallback texture (0 B VRAM when tier stays 'off').
  let uBuf: GPUBuffer | null = null
  let carsBuf: GPUBuffer | null = null
  let linearSampler: GPUSampler | null = null
  let fallbackTex: GPUTexture | null = null
  let fallbackView: GPUTextureView | null = null
  const uRaw = new ArrayBuffer(CAR_REFL_UNIFORM_BYTES)
  const uF32 = new Float32Array(uRaw)
  const uU32 = new Uint32Array(uRaw)
  const carItemsF32 = new Float32Array(MAX_CAR_REFL_BODIES * CAR_REFL_ITEM_FLOATS)
  const gridMasksU32 = new Uint32Array(CAR_REFL_GRID_CELLS * 2)
  const sortIdxScratch = new Int32Array(256)
  const sortDistScratch = new Float32Array(256)
  const failedTiers = new Set<CarReflectionQuality>()

  const ensureBaseResources = () => {
    if (uBuf && carsBuf && linearSampler && fallbackView) return
    uBuf = device.createBuffer({ label: 'car-refl-u', size: CAR_REFL_UNIFORM_BYTES, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
    carsBuf = device.createBuffer({ label: 'car-refl-cars', size: MAX_CAR_REFL_BODIES * CAR_REFL_ITEM_BYTES, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST })
    linearSampler = device.createSampler({ magFilter: 'linear', minFilter: 'linear', mipmapFilter: 'linear', addressModeU: 'clamp-to-edge', addressModeV: 'clamp-to-edge' })
    fallbackTex = device.createTexture({ label: 'car-refl-fallback', size: [1, 1], format: 'rgba16float', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST })
    device.queue.writeTexture({ texture: fallbackTex }, new Uint16Array([0, 0, 0, 0]), { bytesPerRow: 8 }, [1, 1])
    fallbackView = fallbackTex.createView()
  }

  // GPU textures (allocated lazily for the active tier, re-fitted with fittedAllocationSize, and released on downgrade/off).
  let srcAllocW = 0, srcAllocH = 0, srcAllocMips = 0
  let srcColorTex: GPUTexture | null = null
  let srcColorFullView: GPUTextureView | null = null
  let srcColorMipStorage: GPUTextureView[] = []
  let srcColorMipSample: GPUTextureView[] = []
  let srcDepthMaskTex: GPUTexture | null = null
  let srcDepthMaskView: GPUTextureView | null = null
  let mipBindGroups: GPUBindGroup[] = []

  let traceAllocW = 0, traceAllocH = 0, traceHasFilter = false, traceHasTemporal = false
  let traceRawTex: GPUTexture | null = null
  let traceRawView: GPUTextureView | null = null
  let traceMetaTex: GPUTexture | null = null
  let traceMetaView: GPUTextureView | null = null
  let histTex: [GPUTexture, GPUTexture] | null = null
  let histView: [GPUTextureView, GPUTextureView] | null = null
  let filteredTex: GPUTexture | null = null
  let filteredView: GPUTextureView | null = null

  // Cached bind groups keyed by external view identity (supporting ping-pong staticReflView[0]/[1] with 0 churn).
  let prepBg: GPUBindGroup | null = null
  let prepKeyColor: GPUTextureView | null = null
  let prepKeyDepth: GPUTextureView | null = null
  let prepKeyVis1: GPUTextureView | null = null

  const traceBgCache = new Map<GPUTextureView, GPUBindGroup>()
  let traceKeyVis0: GPUTextureView | null = null
  let traceKeyVis1: GPUTextureView | null = null
  let traceKeyDepth: GPUTextureView | null = null
  let traceKeySrc: GPUTextureView | null = null

  let filterBg: [GPUBindGroup | null, GPUBindGroup | null] = [null, null]
  let filterKeyVis0: GPUTextureView | null = null
  let filterKeyVis1: GPUTextureView | null = null
  let filterKeyMode = 0

  const compBgCache = new Map<GPUTextureView, [GPUBindGroup, GPUBindGroup]>()
  let compKeyVis0: GPUTextureView | null = null
  let compKeyVis1: GPUTextureView | null = null
  let compKeyDepth: GPUTextureView | null = null
  let compKeyResult0: GPUTextureView | null = null
  let compKeyResult1: GPUTextureView | null = null
  let compKeySrc: GPUTextureView | null = null

  // Temporal state
  let frameIdx = 0
  let histPing = 0
  let histValid = false
  let lastQuality: CarReflectionQuality = 'off'
  let prevView: View | null = null
  const prevEye: [number, number, number] = [0, 0, 0]
  const prevFwd: [number, number, number] = [0, 0, 1]
  const prevRight: [number, number, number] = [1, 0, 0]
  const prevUp: [number, number, number] = [0, 1, 0]
  const prevViewScratch = { eye: prevEye, forward: prevFwd, right: prevRight, up: prevUp, tanHalf: 0.6 }
  const anchorScratch: [number, number, number] = [0, 0, 0]
  const eyeRelScratch: [number, number, number] = [0, 0, 0]
  const prevEyeLocalScratch: [number, number, number] = [0, 0, 0]
  let prevTanHalf = 0.6
  let prevAspect = 1
  let prevTraceW = 0, prevTraceH = 0
  let lastRain = NaN, lastDay = NaN

  // Active draw state set by prepare() for record()
  let drawReady = false
  let activeCompBg: GPUBindGroup | null = null
  let activeExactReplace = false
  let activeWriteReactive = false
  let culling = true

  const curStats: { -readonly [K in keyof CarReflectionsStats]: CarReflectionsStats[K] } = {
    active: false, quality: 'off', cars: 0, traceWidth: 0, traceHeight: 0, vramBytes: 0, culled: false,
  }
  const setStats = (active: boolean, quality: CarReflectionQuality, cars: number, traceWidth: number, traceHeight: number) => {
    curStats.active = active
    curStats.quality = quality
    curStats.cars = cars
    curStats.traceWidth = traceWidth
    curStats.traceHeight = traceHeight
    curStats.vramBytes = estimateVram()
    curStats.culled = active && culling
  }

  const estimateVram = () => {
    let bytes = uBuf ? (CAR_REFL_UNIFORM_BYTES + MAX_CAR_REFL_BODIES * CAR_REFL_ITEM_BYTES) : 0
    if (srcColorTex) {
      let w = srcAllocW, h = srcAllocH
      for (let m = 0; m < srcAllocMips; m++) { bytes += w * h * 8; w = Math.max(1, w >> 1); h = Math.max(1, h >> 1) }
      bytes += srcAllocW * srcAllocH * 8 // srcDepthMask
    }
    if (traceRawTex) bytes += traceAllocW * traceAllocH * 16 // raw + meta
    if (filteredTex) bytes += traceAllocW * traceAllocH * 8
    if (histTex) bytes += traceAllocW * traceAllocH * 16
    return bytes
  }

  const invalidateBindGroups = () => {
    prepBg = null
    traceBgCache.clear()
    filterBg[0] = null; filterBg[1] = null
    compBgCache.clear()
  }

  const releaseSrcTargets = () => {
    if (!srcColorTex && !srcDepthMaskTex) return
    try { srcColorTex?.destroy() } catch { /* ignore */ }
    try { srcDepthMaskTex?.destroy() } catch { /* ignore */ }
    srcColorTex = null; srcColorFullView = null; srcColorMipStorage = []; srcColorMipSample = []
    srcDepthMaskTex = null; srcDepthMaskView = null; mipBindGroups = []
    srcAllocW = 0; srcAllocH = 0; srcAllocMips = 0
    invalidateBindGroups()
  }

  const releaseWorkingTargets = (releaseBase = false) => {
    releaseSrcTargets()
    if (traceRawTex || traceMetaTex || filteredTex || histTex) {
      try { traceRawTex?.destroy() } catch { /* ignore */ }
      try { traceMetaTex?.destroy() } catch { /* ignore */ }
      try { filteredTex?.destroy() } catch { /* ignore */ }
      if (histTex) {
        try { histTex[0].destroy() } catch { /* ignore */ }
        try { histTex[1].destroy() } catch { /* ignore */ }
      }
      traceRawTex = null; traceRawView = null
      traceMetaTex = null; traceMetaView = null
      filteredTex = null; filteredView = null
      histTex = null; histView = null
      traceAllocW = 0; traceAllocH = 0
      traceHasFilter = false; traceHasTemporal = false
      invalidateBindGroups()
    }
    if (releaseBase && (uBuf || carsBuf || fallbackTex)) {
      try { uBuf?.destroy() } catch { /* ignore */ }
      try { carsBuf?.destroy() } catch { /* ignore */ }
      try { fallbackTex?.destroy() } catch { /* ignore */ }
      uBuf = null; carsBuf = null; fallbackTex = null; fallbackView = null; linearSampler = null
      invalidateBindGroups()
    }
    histValid = false
    prevView = null
  }

  const ensureSrcTargets = (needW: number, needH: number, reqMips: number) => {
    const maxLegalMips = 1 + Math.floor(Math.log2(Math.max(1, Math.min(needW, needH))))
    const needMips = Math.max(1, Math.min(reqMips, maxLegalMips))
    const shrunkTier = srcAllocW > 0 && (needW * needH * 1.5 < srcAllocW * srcAllocH || needMips < srcAllocMips)
    if (!shrunkTier && needW <= srcAllocW && needH <= srcAllocH && needMips <= srcAllocMips && srcColorTex && srcDepthMaskTex) return
    srcColorTex?.destroy()
    srcDepthMaskTex?.destroy()
    if (shrunkTier || srcAllocW === 0) {
      srcAllocW = needW
      srcAllocH = needH
      srcAllocMips = needMips
    } else {
      const fitted = fittedAllocationSize([srcAllocW, srcAllocH], [needW, needH])
      srcAllocW = fitted.size[0]
      srcAllocH = fitted.size[1]
      const fittedMaxMips = 1 + Math.floor(Math.log2(Math.max(1, Math.min(srcAllocW, srcAllocH))))
      srcAllocMips = Math.max(1, Math.min(Math.max(srcAllocMips, needMips), fittedMaxMips))
    }
    srcColorTex = device.createTexture({
      label: 'car-refl-src-color',
      size: [srcAllocW, srcAllocH],
      mipLevelCount: srcAllocMips,
      format: 'rgba16float',
      usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING,
    })
    srcColorFullView = srcColorTex.createView({ baseMipLevel: 0, mipLevelCount: srcAllocMips })
    srcColorMipStorage = []
    srcColorMipSample = []
    for (let m = 0; m < srcAllocMips; m++) {
      srcColorMipStorage.push(srcColorTex.createView({ baseMipLevel: m, mipLevelCount: 1 }))
      srcColorMipSample.push(srcColorTex.createView({ baseMipLevel: m, mipLevelCount: 1 }))
    }
    srcDepthMaskTex = device.createTexture({
      label: 'car-refl-src-depthmask',
      size: [srcAllocW, srcAllocH],
      format: 'rgba16float',
      usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING,
    })
    srcDepthMaskView = srcDepthMaskTex.createView()
    mipBindGroups = []
    if (mipBgl) {
      for (let m = 1; m < srcAllocMips; m++) {
        mipBindGroups.push(device.createBindGroup({
          label: `car-refl-mip-bg-${m}`,
          layout: mipBgl,
          entries: [
            { binding: 0, resource: srcColorMipSample[m - 1] },
            { binding: 1, resource: srcColorMipStorage[m] },
          ],
        }))
      }
    }
    invalidateBindGroups()
  }

  const ensureTraceTargets = (needW: number, needH: number, wantFilter: boolean, wantTemporal: boolean) => {
    const shrunkTier = traceAllocW > 0 && needW * needH * 1.5 < traceAllocW * traceAllocH
    const needResize = shrunkTier || needW > traceAllocW || needH > traceAllocH || !traceRawTex || !traceMetaTex
    if (needResize) {
      traceRawTex?.destroy(); traceMetaTex?.destroy()
      filteredTex?.destroy(); filteredTex = null; filteredView = null
      if (histTex) { histTex[0].destroy(); histTex[1].destroy(); histTex = null; histView = null }
      if (shrunkTier || traceAllocW === 0) {
        traceAllocW = needW
        traceAllocH = needH
      } else {
        const fitted = fittedAllocationSize([traceAllocW, traceAllocH], [needW, needH])
        traceAllocW = fitted.size[0]
        traceAllocH = fitted.size[1]
      }
      traceRawTex = device.createTexture({
        label: 'car-refl-raw',
        size: [traceAllocW, traceAllocH],
        format: 'rgba16float',
        usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING,
      })
      traceRawView = traceRawTex.createView()
      traceMetaTex = device.createTexture({
        label: 'car-refl-meta',
        size: [traceAllocW, traceAllocH],
        format: 'rgba16float',
        usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING,
      })
      traceMetaView = traceMetaTex.createView()
      traceHasFilter = false
      traceHasTemporal = false
      histValid = false
      invalidateBindGroups()
    }
    // Release temporal/filter targets when downgraded so Ultra -> High/Med/Low frees VRAM immediately.
    if (!wantTemporal && histTex) {
      histTex[0].destroy(); histTex[1].destroy()
      histTex = null; histView = null
      traceHasTemporal = false
      if (!filteredTex) { filteredView = null; traceHasFilter = false }
      histValid = false
      invalidateBindGroups()
    }
    if (!wantFilter && filteredTex) {
      filteredTex.destroy()
      filteredTex = null; filteredView = null
      traceHasFilter = false
      invalidateBindGroups()
    }
    if (wantTemporal && !traceHasTemporal) {
      if (filteredTex) { filteredTex.destroy(); filteredTex = null; filteredView = null; traceHasFilter = false }
      const h0 = device.createTexture({ label: 'car-refl-hist-0', size: [traceAllocW, traceAllocH], format: 'rgba16float', usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING })
      const h1 = device.createTexture({ label: 'car-refl-hist-1', size: [traceAllocW, traceAllocH], format: 'rgba16float', usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING })
      histTex = [h0, h1]
      histView = [h0.createView(), h1.createView()]
      traceHasTemporal = true
      histValid = false
      invalidateBindGroups()
    } else if (wantFilter && !wantTemporal && !traceHasFilter) {
      filteredTex = device.createTexture({ label: 'car-refl-filtered', size: [traceAllocW, traceAllocH], format: 'rgba16float', usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING })
      filteredView = filteredTex.createView()
      traceHasFilter = true
      invalidateBindGroups()
    }
  }

  const ensureLayouts = () => {
    if (traceBgl) return
    prepBgl = device.createBindGroupLayout({
      label: 'car-refl-prep-bgl',
      entries: [
        { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform' } },
        { binding: 1, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'float' } },
        { binding: 2, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'depth' } },
        { binding: 3, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'unfilterable-float' } },
        { binding: 4, visibility: GPUShaderStage.COMPUTE, storageTexture: { access: 'write-only', format: 'rgba16float' } },
        { binding: 5, visibility: GPUShaderStage.COMPUTE, storageTexture: { access: 'write-only', format: 'rgba16float' } },
      ],
    })
    mipBgl = device.createBindGroupLayout({
      label: 'car-refl-mip-bgl',
      entries: [
        { binding: 0, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'float' } },
        { binding: 1, visibility: GPUShaderStage.COMPUTE, storageTexture: { access: 'write-only', format: 'rgba16float' } },
      ],
    })
    traceBgl = device.createBindGroupLayout({
      label: 'car-refl-trace-bgl',
      entries: [
        { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform' } },
        { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
        { binding: 2, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'uint' } },
        { binding: 3, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'unfilterable-float' } },
        { binding: 4, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'depth' } },
        { binding: 5, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'float' } },
        { binding: 6, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'float' } },
        { binding: 7, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'float' } },
        { binding: 8, visibility: GPUShaderStage.COMPUTE, sampler: { type: 'filtering' } },
        { binding: 9, visibility: GPUShaderStage.COMPUTE, storageTexture: { access: 'write-only', format: 'rgba16float' } },
        { binding: 10, visibility: GPUShaderStage.COMPUTE, storageTexture: { access: 'write-only', format: 'rgba16float' } },
      ],
    })
    filterBgl = device.createBindGroupLayout({
      label: 'car-refl-filter-bgl',
      entries: [
        { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform' } },
        { binding: 1, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'uint' } },
        { binding: 2, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'unfilterable-float' } },
        { binding: 3, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'float' } },
        { binding: 4, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'float' } },
        { binding: 5, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'float' } },
        { binding: 6, visibility: GPUShaderStage.COMPUTE, storageTexture: { access: 'write-only', format: 'rgba16float' } },
      ],
    })
    compBgl = device.createBindGroupLayout({
      label: 'car-refl-comp-bgl',
      entries: [
        { binding: 0, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
        { binding: 1, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'uint' } },
        { binding: 2, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'unfilterable-float' } },
        { binding: 3, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'depth' } },
        { binding: 4, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
        { binding: 5, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
        { binding: 6, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
        { binding: 7, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
        { binding: 8, visibility: GPUShaderStage.FRAGMENT, sampler: { type: 'filtering' } },
      ],
    })
    prepLayout = device.createPipelineLayout({ bindGroupLayouts: [prepBgl] })
    mipLayout = device.createPipelineLayout({ bindGroupLayouts: [mipBgl] })
    traceLayout = device.createPipelineLayout({ bindGroupLayouts: [traceBgl] })
    filterLayout = device.createPipelineLayout({ bindGroupLayouts: [filterBgl] })
    compLayout = device.createPipelineLayout({ bindGroupLayouts: [compBgl] })
  }

  const tierReady = (cfg: CarReflTierConfig): boolean => {
    if (cfg.modeIndex === 0) return true
    if (!tracePipes[cfg.quality] || !compColorPipe || !compReactPipe) return false
    if (cfg.useSsr && (!prepPipe || !mipPipe)) return false
    if (cfg.useFilter && !cfg.useTemporal && !filterSpatialPipe) return false
    if (cfg.useTemporal && !filterTemporalPipe) return false
    if (cfg.exactReplace && (!compExactColorPipe || !compExactReactPipe)) return false
    return true
  }

  const premulBlend: GPUBlendState = {
    color: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
    alpha: { srcFactor: 'zero', dstFactor: 'one', operation: 'add' },
  }
  const replaceBlend: GPUBlendState = {
    color: { srcFactor: 'one', dstFactor: 'zero', operation: 'add' },
    alpha: { srcFactor: 'zero', dstFactor: 'one', operation: 'add' },
  }
  const reactiveBlend: GPUBlendState = {
    color: { srcFactor: 'one', dstFactor: 'one', operation: 'max' },
    alpha: { srcFactor: 'one', dstFactor: 'one', operation: 'max' },
  }

  const warm = (quality: CarReflectionQuality = 'high'): Promise<void> => {
    const cfg = carReflTierConfig(quality)
    if (destroyed || cfg.modeIndex === 0 || tierReady(cfg)) return Promise.resolve()
    const existing = warmingTier.get(cfg.quality)
    if (existing) return existing
    const p = (async () => {
      try {
        ensureLayouts()
        const minTier = cfg.quality === 'low' ? 'min' : cfg.quality === 'med' ? 'med' : cfg.quality === 'high' ? 'high' : 'ultra'
        const tasks: Promise<void>[] = []

        if (cfg.useSsr && !prepPipe) {
          prepModP ??= shader(device, 'car-refl-prep', CAR_REFL_PREP_WGSL)
          tasks.push(prepModP.then((mod) =>
            createComputePipelineAsync(device, { label: 'car-refl-prep', layout: prepLayout!, compute: { module: mod, entryPoint: 'cs_car_refl_prep' } }, { warmPhase: 'first5m', minTier: 'med' }),
          ).then((pipe) => { if (!destroyed) prepPipe = pipe }))
        }
        if (cfg.useSsr && !mipPipe) {
          mipModP ??= shader(device, 'car-refl-mip', CAR_REFL_MIP_WGSL)
          tasks.push(mipModP.then((mod) =>
            createComputePipelineAsync(device, { label: 'car-refl-mip', layout: mipLayout!, compute: { module: mod, entryPoint: 'cs_car_refl_mip' } }, { warmPhase: 'first5m', minTier: 'med' }),
          ).then((pipe) => { if (!destroyed) mipPipe = pipe }))
        }
        if (!tracePipes[cfg.quality]) {
          traceModP ??= shader(device, 'car-refl-trace', CAR_REFL_TRACE_WGSL)
          tasks.push(traceModP.then((mod) =>
            createComputePipelineAsync(device, {
              label: `car-refl-trace-${cfg.quality}`,
              layout: traceLayout!,
              compute: { module: mod, entryPoint: 'cs_car_refl_trace', constants: { QUALITY_MODE: cfg.modeIndex } },
            }, { warmPhase: 'first5m', minTier }),
          ).then((pipe) => { if (!destroyed) tracePipes[cfg.quality] = pipe }))
        }
        if (cfg.useFilter && !cfg.useTemporal && !filterSpatialPipe) {
          filterModP ??= shader(device, 'car-refl-filter', CAR_REFL_FILTER_WGSL)
          tasks.push(filterModP.then((mod) =>
            createComputePipelineAsync(device, { label: 'car-refl-filter-spatial', layout: filterLayout!, compute: { module: mod, entryPoint: 'cs_car_refl_filter', constants: { USE_TEMPORAL: 0 } } }, { warmPhase: 'first5m', minTier: 'high' }),
          ).then((pipe) => { if (!destroyed) filterSpatialPipe = pipe }))
        }
        if (cfg.useTemporal && !filterTemporalPipe) {
          filterModP ??= shader(device, 'car-refl-filter', CAR_REFL_FILTER_WGSL)
          tasks.push(filterModP.then((mod) =>
            createComputePipelineAsync(device, { label: 'car-refl-filter-temporal', layout: filterLayout!, compute: { module: mod, entryPoint: 'cs_car_refl_filter', constants: { USE_TEMPORAL: 1 } } }, { warmPhase: 'first5m', minTier: 'ultra' }),
          ).then((pipe) => { if (!destroyed) filterTemporalPipe = pipe }))
        }
        if (!compColorPipe || !compReactPipe) {
          compModP ??= shader(device, 'car-refl-composite', CAR_REFL_COMPOSITE_WGSL)
          if (!compColorPipe) {
            tasks.push(compModP.then((mod) =>
              createRenderPipelineAsync(device, {
                label: 'car-refl-comp-color', layout: compLayout!,
                vertex: { module: mod, entryPoint: 'vs' },
                fragment: { module: mod, entryPoint: 'fs_color', constants: { USE_REACTIVE: 0, USE_EXACT_REPLACE: 0 }, targets: [{ format: sceneFormat, blend: premulBlend }] },
                primitive: { topology: 'triangle-list' },
              }, { warmPhase: 'first5m', minTier: 'min' }),
            ).then((pipe) => { if (!destroyed) compColorPipe = pipe }))
          }
          if (!compReactPipe) {
            tasks.push(compModP.then((mod) =>
              createRenderPipelineAsync(device, {
                label: 'car-refl-comp-react', layout: compLayout!,
                vertex: { module: mod, entryPoint: 'vs' },
                fragment: { module: mod, entryPoint: 'fs_color_react', constants: { USE_REACTIVE: 1, USE_EXACT_REPLACE: 0 }, targets: [{ format: sceneFormat, blend: premulBlend }, { format: REACTIVE_FORMAT, blend: reactiveBlend }] },
                primitive: { topology: 'triangle-list' },
              }, { warmPhase: 'first5m', minTier: 'min' }),
            ).then((pipe) => { if (!destroyed) compReactPipe = pipe }))
          }
        }
        if (cfg.exactReplace && (!compExactColorPipe || !compExactReactPipe)) {
          compModP ??= shader(device, 'car-refl-composite', CAR_REFL_COMPOSITE_WGSL)
          if (!compExactColorPipe) {
            tasks.push(compModP.then((mod) =>
              createRenderPipelineAsync(device, {
                label: 'car-refl-comp-exact-color', layout: compLayout!,
                vertex: { module: mod, entryPoint: 'vs' },
                fragment: { module: mod, entryPoint: 'fs_color', constants: { USE_REACTIVE: 0, USE_EXACT_REPLACE: 1 }, targets: [{ format: sceneFormat, blend: replaceBlend }] },
                primitive: { topology: 'triangle-list' },
              }, { warmPhase: 'first5m', minTier: 'ultra' }),
            ).then((pipe) => { if (!destroyed) compExactColorPipe = pipe }))
          }
          if (!compExactReactPipe) {
            tasks.push(compModP.then((mod) =>
              createRenderPipelineAsync(device, {
                label: 'car-refl-comp-exact-react', layout: compLayout!,
                vertex: { module: mod, entryPoint: 'vs' },
                fragment: { module: mod, entryPoint: 'fs_color_react', constants: { USE_REACTIVE: 1, USE_EXACT_REPLACE: 1 }, targets: [{ format: sceneFormat, blend: replaceBlend }, { format: REACTIVE_FORMAT, blend: reactiveBlend }] },
                primitive: { topology: 'triangle-list' },
              }, { warmPhase: 'first5m', minTier: 'ultra' }),
            ).then((pipe) => { if (!destroyed) compExactReactPipe = pipe }))
          }
        }
        await Promise.all(tasks)
        if (!destroyed && tierReady(cfg)) ready = true
      } catch (err) {
        failedTiers.add(cfg.quality)
        console.warn('car-reflections pipeline init failed:', err)
      } finally {
        warmingTier.delete(cfg.quality)
      }
    })()
    warmingTier.set(cfg.quality, p)
    return p
  }

  return {
    get ready() { return ready },
    get stats() { return curStats },
    warm,
    markInactive(quality) {
      drawReady = false
      histValid = false
      prevView = null
      if (quality === 'off') releaseWorkingTargets(true)
      lastQuality = quality
      setStats(false, quality, 0, 0, 0)
    },
    resetHistory() {
      histValid = false
      prevView = null
    },
    prepare(input) {
      drawReady = false
      const cfg = carReflTierConfig(input.quality)
      if (destroyed || cfg.modeIndex === 0) {
        releaseWorkingTargets(true)
        lastQuality = input.quality
        setStats(false, input.quality, 0, 0, 0)
        return false
      }
      // People alone are worth a frame only on wet ground.
      const hasWet = input.wetness > 0.01
      const people = input.people && carReflTakesPeople(input.quality, input.wetness, input.bodies.length > 0) ? Math.max(0, (input.peopleCount ?? 0) | 0) : 0
      const alone = people > 0 && hasWet
      if (input.bodies.length === 0 && !alone) {
        histValid = false
        prevView = null
        setStats(false, input.quality, 0, 0, 0)
        return false
      }
      // Skip completely on dry scenes when the tier only reflects on wet roads & puddles (0 ms dry overhead!).
      if (!hasWet && !cfg.allowWater && !cfg.allowGlass) {
        histValid = false
        prevView = null
        setStats(false, input.quality, 0, 0, 0)
        return false
      }
      if (!tierReady(cfg)) {
        histValid = false
        prevView = null
        if (!failedTiers.has(cfg.quality)) void warm(cfg.quality)
        setStats(false, input.quality, 0, 0, 0)
        return false
      }

      const tracePipe = tracePipes[cfg.quality]
      if (!tracePipe || !prepBgl || !mipBgl || !traceBgl || !filterBgl || !compBgl) {
        histValid = false
        return false
      }

      const fullW = Math.max(1, input.size[0] | 0)
      const fullH = Math.max(1, input.size[1] | 0)
      const traceW = cfg.traceScale === 1 ? fullW : Math.max(1, Math.ceil(fullW * 0.5))
      const traceH = cfg.traceScale === 1 ? fullH : Math.max(1, Math.ceil(fullH * 0.5))
      const srcW = cfg.srcScale === 0 ? 1 : cfg.srcScale === 1 ? fullW : Math.max(1, Math.ceil(fullW * 0.5))
      const srcH = cfg.srcScale === 0 ? 1 : cfg.srcScale === 1 ? fullH : Math.max(1, Math.ceil(fullH * 0.5))

      const ex = input.view.eye[0], ey = input.view.eye[1], ez = input.view.eye[2]
      const ax = Math.floor(ex / 64) * 64, ay = Math.floor(ey / 64) * 64, az = Math.floor(ez / 64) * 64
      anchorScratch[0] = ax; anchorScratch[1] = ay; anchorScratch[2] = az
      const packed = packCarReflBodies(
        input.bodies, input.view.eye, anchorScratch, cfg.maxCars, cfg.maxDistCells,
        carItemsF32, gridMasksU32, sortIdxScratch, sortDistScratch,
      )
      if (packed.count === 0 && !alone) {
        histValid = false
        prevView = null
        setStats(false, input.quality, 0, traceW, traceH)
        return false
      }

      ensureBaseResources()
      if (cfg.useSsr) ensureSrcTargets(srcW, srcH, cfg.mipCount)
      else releaseSrcTargets()
      ensureTraceTargets(traceW, traceH, cfg.useFilter, cfg.useTemporal)

      const weatherJump = Number.isFinite(lastRain) && (Math.abs(input.rain - lastRain) > 0.15 || Math.abs(input.day - lastDay) > 0.15)
      if (input.cameraCut || weatherJump || input.quality !== lastQuality || traceW !== prevTraceW || traceH !== prevTraceH) {
        histValid = false
      }
      lastQuality = input.quality
      lastRain = input.rain
      lastDay = input.day

      const aspect = fullW / Math.max(1, fullH)
      eyeRelScratch[0] = ex - ax; eyeRelScratch[1] = ey - ay; eyeRelScratch[2] = ez - az
      uF32[0] = eyeRelScratch[0]; uF32[1] = eyeRelScratch[1]; uF32[2] = eyeRelScratch[2]; uF32[3] = input.view.tanHalf
      uF32[4] = input.view.right[0]; uF32[5] = input.view.right[1]; uF32[6] = input.view.right[2]; uF32[7] = aspect
      uF32[8] = input.view.up[0]; uF32[9] = input.view.up[1]; uF32[10] = input.view.up[2]; uF32[11] = NEAR
      uF32[12] = input.view.forward[0]; uF32[13] = input.view.forward[1]; uF32[14] = input.view.forward[2]; uF32[15] = frameIdx & 63

      writeAnchoredViewProj(uF32, 16, input.view, eyeRelScratch, aspect)
      const temporalOk = cfg.useTemporal && histValid && prevView !== null
      if (temporalOk && prevView) {
        prevEyeLocalScratch[0] = prevEye[0] - ax; prevEyeLocalScratch[1] = prevEye[1] - ay; prevEyeLocalScratch[2] = prevEye[2] - az
        writeAnchoredViewProj(uF32, 32, prevView, prevEyeLocalScratch, prevAspect)
      } else {
        uF32.copyWithin(32, 16, 32)
      }

      culling = input.cull !== false
      const hasSplit = input.staticReflView !== null && input.staticReflDims[0] > 1
      const flags =
        (input.nightDark > 0.01 ? 1 : 0)
        | (hasSplit ? 2 : 0)
        | (cfg.allowWater ? 4 : 0)
        | (cfg.allowGlass ? 8 : 0)
        | (temporalOk ? 16 : 0)
        | (input.rainMode > 0 ? 32 : 0)
        | (culling ? CAR_REFL_CULL_FLAG : 0)

      uU32[48] = fullW; uU32[49] = fullH; uU32[50] = traceW; uU32[51] = traceH
      uU32[52] = srcW; uU32[53] = srcH; uU32[54] = packed.count; uU32[55] = flags
      uF32[56] = input.rain; uF32[57] = input.wetness; uF32[58] = input.nightDark; uF32[59] = input.day
      const srcUvX = cfg.useSsr && srcAllocW > 0 ? srcW / srcAllocW : 1
      const srcUvY = cfg.useSsr && srcAllocH > 0 ? srcH / srcAllocH : 1
      uF32[60] = input.ndcJitter[0]; uF32[61] = input.ndcJitter[1]; uF32[62] = srcUvX; uF32[63] = srcUvY
      uF32[64] = packed.gridOriginX; uF32[65] = packed.gridOriginZ; uF32[66] = packed.invCellSize; uF32[67] = cfg.maxDistCells
      uF32[68] = input.sunDir[0]; uF32[69] = input.sunDir[1]; uF32[70] = input.sunDir[2]; uF32[71] = input.shownDirect
      uF32[72] = input.sunColor[0]; uF32[73] = input.sunColor[1]; uF32[74] = input.sunColor[2]; uF32[75] = input.time
      uF32[76] = input.ambientColor[0]; uF32[77] = input.ambientColor[1]; uF32[78] = input.ambientColor[2]; uF32[79] = input.rainMode
      uF32[80] = wrapPatternPhase(ax * 0.023); uF32[81] = wrapPatternPhase(az * 0.023)
      uF32[82] = wrapPatternPhase(ax * 0.071); uF32[83] = wrapPatternPhase(az * 0.071)
      uF32[84] = wrapPatternPhase(ax * 0.23); uF32[85] = wrapPatternPhase(az * 0.23)
      uF32[86] = wrapPatternPhase(az * 0.29); uF32[87] = wrapPatternPhase(ax * 0.29)
      uF32[88] = wrapPatternPhase(ax * 0.25); uF32[89] = wrapPatternPhase(az * 0.25)
      uF32[90] = wrapPatternPhase(ax * 0.37); uF32[91] = wrapPatternPhase(az * 0.37)
      uF32[92] = prevTraceW; uF32[93] = prevTraceH
      uF32[94] = hasSplit ? input.staticReflDims[0] : 1; uF32[95] = hasSplit ? input.staticReflDims[1] : 1
      // tuning.w carries anchor-relative sea level (-ay, since SF sea = 0) for seawall cap exclusion.
      uF32[96] = cfg.ssrSteps; uF32[97] = cfg.binarySteps; uF32[98] = Math.max(0, srcAllocMips - 1); uF32[99] = -ay
      uU32.set(gridMasksU32, 100)
      packReflPeople(input.people, people, eyeRelScratch, uF32, CAR_REFL_PEOPLE_AT)

      device.queue.writeBuffer(uBuf!, 0, uRaw)
      if (packed.count > 0) device.queue.writeBuffer(carsBuf!, 0, carItemsF32.buffer, 0, packed.count * CAR_REFL_ITEM_BYTES)

      const enc = input.encoder
      const staticView = input.staticReflView ?? fallbackView!
      const srcColorBind = cfg.useSsr && srcColorFullView ? srcColorFullView : fallbackView!
      const srcDepthBind = cfg.useSsr && srcDepthMaskView ? srcDepthMaskView : fallbackView!

      // 1 & 2. Prep scene color + overlay depth mask & build roughness mip chain (med/high/ultra).
      if (cfg.useSsr && prepPipe && mipPipe && srcColorMipStorage.length > 0 && srcDepthMaskView) {
        if (!prepBg || prepKeyColor !== input.sceneColorView || prepKeyDepth !== input.sceneDepthView || prepKeyVis1 !== input.vis1View) {
          prepKeyColor = input.sceneColorView; prepKeyDepth = input.sceneDepthView; prepKeyVis1 = input.vis1View
          prepBg = device.createBindGroup({
            label: 'car-refl-prep-bg',
            layout: prepBgl,
            entries: [
              { binding: 0, resource: { buffer: uBuf! } },
              { binding: 1, resource: input.sceneColorView },
              { binding: 2, resource: input.sceneDepthView },
              { binding: 3, resource: input.vis1View },
              { binding: 4, resource: srcColorMipStorage[0] },
              { binding: 5, resource: srcDepthMaskView },
            ],
          })
        }
        const pPass = enc.beginComputePass({ label: 'car-refl-prep' })
        pPass.setPipeline(prepPipe)
        pPass.setBindGroup(0, prepBg)
        const prepDispW = Math.min(srcAllocW, srcW + 8)
        const prepDispH = Math.min(srcAllocH, srcH + 8)
        pPass.dispatchWorkgroups(Math.ceil(prepDispW / 8), Math.ceil(prepDispH / 8), 1)
        pPass.end()

        let mw = prepDispW, mh = prepDispH
        const activeMips = carReflMipLevels(Math.min(cfg.mipCount, srcAllocMips), input.wetness, culling)
        for (let m = 1; m < activeMips; m++) {
          mw = Math.max(1, mw >> 1)
          mh = Math.max(1, mh >> 1)
          const mBg = mipBindGroups[m - 1]
          if (!mBg) continue
          const mPass = enc.beginComputePass({ label: `car-refl-mip-${m}` })
          mPass.setPipeline(mipPipe)
          mPass.setBindGroup(0, mBg)
          mPass.dispatchWorkgroups(Math.ceil(mw / 8), Math.ceil(mh / 8), 1)
          mPass.end()
        }
      }

      // 3. Car-bounded trace pass (proxy on low, hybrid SSR + proxy on med/high/ultra).
      if (traceKeyVis0 !== input.vis0View || traceKeyVis1 !== input.vis1View || traceKeyDepth !== input.sceneDepthView || traceKeySrc !== srcColorBind) {
        traceKeyVis0 = input.vis0View; traceKeyVis1 = input.vis1View; traceKeyDepth = input.sceneDepthView; traceKeySrc = srcColorBind
        traceBgCache.clear()
      }
      let traceBg = traceBgCache.get(staticView)
      if (!traceBg) {
        if (traceBgCache.size >= 4) traceBgCache.clear()
        traceBg = device.createBindGroup({
          label: 'car-refl-trace-bg',
          layout: traceBgl,
          entries: [
            { binding: 0, resource: { buffer: uBuf! } },
            { binding: 1, resource: { buffer: carsBuf! } },
            { binding: 2, resource: input.vis0View },
            { binding: 3, resource: input.vis1View },
            { binding: 4, resource: input.sceneDepthView },
            { binding: 5, resource: staticView },
            { binding: 6, resource: srcColorBind },
            { binding: 7, resource: srcDepthBind },
            { binding: 8, resource: linearSampler! },
            { binding: 9, resource: traceRawView! },
            { binding: 10, resource: traceMetaView! },
          ],
        })
        traceBgCache.set(staticView, traceBg)
      }
      const tPass = enc.beginComputePass({ label: `car-refl-trace-${cfg.quality}` })
      tPass.setPipeline(tracePipe)
      tPass.setBindGroup(0, traceBg)
      tPass.dispatchWorkgroups(Math.ceil(traceW / 8), Math.ceil(traceH / 8), 1)
      tPass.end()

      // 4. Optional plane-ID bilateral spatial filter (high) + temporal accumulation (ultra).
      let resultSlot = 0
      let resultView0 = traceRawView!
      let resultView1 = traceRawView!
      if (cfg.useFilter) {
        const fltMode = cfg.useTemporal ? 2 : 1
        const writeIdx = cfg.useTemporal ? (histPing ^ 1) : 0
        if (filterKeyVis0 !== input.vis0View || filterKeyVis1 !== input.vis1View || filterKeyMode !== fltMode || !filterBg[writeIdx]) {
          filterKeyVis0 = input.vis0View; filterKeyVis1 = input.vis1View; filterKeyMode = fltMode
          if (cfg.useTemporal && histView) {
            for (let p = 0; p < 2; p++) {
              filterBg[p] = device.createBindGroup({
                label: `car-refl-filter-bg-${p}`,
                layout: filterBgl,
                entries: [
                  { binding: 0, resource: { buffer: uBuf! } },
                  { binding: 1, resource: input.vis0View },
                  { binding: 2, resource: input.vis1View },
                  { binding: 3, resource: traceRawView! },
                  { binding: 4, resource: traceMetaView! },
                  { binding: 5, resource: histView[p ^ 1] },
                  { binding: 6, resource: histView[p] },
                ],
              })
            }
          } else if (filteredView) {
            filterBg[0] = device.createBindGroup({
              label: 'car-refl-filter-bg-spatial',
              layout: filterBgl,
              entries: [
                { binding: 0, resource: { buffer: uBuf! } },
                { binding: 1, resource: input.vis0View },
                { binding: 2, resource: input.vis1View },
                { binding: 3, resource: traceRawView! },
                { binding: 4, resource: traceMetaView! },
                { binding: 5, resource: fallbackView! },
                { binding: 6, resource: filteredView },
              ],
            })
            filterBg[1] = filterBg[0]
          }
        }
        const fPipe = cfg.useTemporal ? filterTemporalPipe : filterSpatialPipe
        const fBg = filterBg[writeIdx]
        if (fPipe && fBg) {
          const fPass = enc.beginComputePass({ label: cfg.useTemporal ? 'car-refl-filter-temporal' : 'car-refl-filter-spatial' })
          fPass.setPipeline(fPipe)
          fPass.setBindGroup(0, fBg)
          fPass.dispatchWorkgroups(Math.ceil(traceW / 8), Math.ceil(traceH / 8), 1)
          fPass.end()
        }
        if (cfg.useTemporal && histView) {
          histPing = writeIdx
          histValid = true
          resultSlot = writeIdx
          resultView0 = histView[0]
          resultView1 = histView[1]
        } else if (filteredView) {
          resultSlot = 0
          resultView0 = filteredView
          resultView1 = filteredView
        }
      }

      // 5. Prepare composite bind group for the merged overlayGraph render pass (cached per ping-pong staticView).
      if (
        compKeyVis0 !== input.vis0View || compKeyVis1 !== input.vis1View || compKeyDepth !== input.sceneDepthView
        || compKeyResult0 !== resultView0 || compKeyResult1 !== resultView1 || compKeySrc !== srcColorBind
      ) {
        compKeyVis0 = input.vis0View; compKeyVis1 = input.vis1View; compKeyDepth = input.sceneDepthView
        compKeyResult0 = resultView0; compKeyResult1 = resultView1; compKeySrc = srcColorBind
        compBgCache.clear()
      }
      let compPair = compBgCache.get(staticView)
      if (!compPair) {
        if (compBgCache.size >= 4) compBgCache.clear()
        const makeCompBg = (rView: GPUTextureView, tag: string) => device.createBindGroup({
          label: `car-refl-comp-bg-${tag}`,
          layout: compBgl!,
          entries: [
            { binding: 0, resource: { buffer: uBuf! } },
            { binding: 1, resource: input.vis0View },
            { binding: 2, resource: input.vis1View },
            { binding: 3, resource: input.sceneDepthView },
            { binding: 4, resource: rView },
            { binding: 5, resource: traceMetaView! },
            { binding: 6, resource: staticView },
            { binding: 7, resource: srcColorBind },
            { binding: 8, resource: linearSampler! },
          ],
        })
        const bg0 = makeCompBg(resultView0, '0')
        const bg1 = resultView1 === resultView0 ? bg0 : makeCompBg(resultView1, '1')
        compPair = [bg0, bg1]
        compBgCache.set(staticView, compPair)
      }

      // Store previous view state for next frame's temporal reprojection (zero allocations).
      prevEye[0] = ex; prevEye[1] = ey; prevEye[2] = ez
      prevFwd[0] = input.view.forward[0]; prevFwd[1] = input.view.forward[1]; prevFwd[2] = input.view.forward[2]
      prevRight[0] = input.view.right[0]; prevRight[1] = input.view.right[1]; prevRight[2] = input.view.right[2]
      prevUp[0] = input.view.up[0]; prevUp[1] = input.view.up[1]; prevUp[2] = input.view.up[2]
      prevTanHalf = input.view.tanHalf
      prevAspect = aspect
      prevViewScratch.tanHalf = prevTanHalf
      prevView = prevViewScratch
      prevTraceW = traceW; prevTraceH = traceH
      frameIdx++

      activeCompBg = compPair[resultSlot]
      activeExactReplace = cfg.exactReplace && hasSplit && srcW === fullW && srcH === fullH
      activeWriteReactive = input.writeReactive
      drawReady = activeCompBg !== null
      setStats(drawReady, cfg.quality, packed.count, traceW, traceH)
      return drawReady
    },
    record(pass, withReactive = activeWriteReactive) {
      if (!drawReady || !activeCompBg) return
      const pipe = activeExactReplace
        ? (withReactive ? compExactReactPipe : compExactColorPipe)
        : (withReactive ? compReactPipe : compColorPipe)
      if (!pipe) return
      pass.setPipeline(pipe)
      pass.setBindGroup(0, activeCompBg)
      pass.draw(3, 1)
    },
    releaseTargets() {
      if (destroyed) return
      drawReady = false
      activeCompBg = null
      releaseWorkingTargets(false)
      setStats(false, curStats.quality, 0, 0, 0)
    },
    destroy() {
      destroyed = true
      ready = false
      drawReady = false
      releaseWorkingTargets()
      try { uBuf?.destroy() } catch { /* ignore */ }
      try { carsBuf?.destroy() } catch { /* ignore */ }
      try { fallbackTex?.destroy() } catch { /* ignore */ }
      uBuf = null; carsBuf = null; fallbackTex = null; fallbackView = null; linearSampler = null
    },
  }
}
