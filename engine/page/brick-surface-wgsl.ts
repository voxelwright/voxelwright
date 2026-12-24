// Shared WGSL + CPU-mirror constants and helpers for Brickmap Smooth/Bent Normals,
// Incremental Crevice AO, Micro-Beveled Edges, Sub-cm Triplanar PBR Detail, and
// On-Stream Procedural Block Weathering (#1560).
//
// Pure TypeScript (zero WebGPU/DOM dependency) so march-shade.ts, brick-surface.ts,
// and automated tests share one source of truth without pulling GPU pass code into boot.

import { RING_WGSL } from './march-shade/common.ts'

/** 4x4x4 voxel bricks (matching brickmap-v1 #1498 BRICK_SIDE = 4, 64 voxels/brick). */
export const BRICK_SURF_SIDE = 4
export const BRICK_SURF_VOXELS = 64

/** Header words at the start of `brickSurf` storage buffer. */
export const BRICK_SURF_HEADER_WORDS = 16

/** Wrap mask (2048 cells = 204.8 m, matching asphalt-look.ts ASPHALT.wrap = 2047) for f32-safe SF coordinates. */
export const ARCH_DETAIL_WRAP = 2047

/**
 * Packs `(enabled, shiftX, shiftY, shiftZ, poolCap, winMinSecY)` into `brickSurf[0]` so fragment lookup
 * reads enable, grid geometry, pool capacity (in 256-brick units), and vertical window origin in ONE cached u32 load.
 */
export function packBrickSurfConfig(
  enabled: boolean,
  shiftX: number,
  shiftY: number,
  shiftZ: number,
  poolCap: number,
  winMinSecY = 0,
): number {
  return (
    (enabled ? 1 : 0) |
    ((shiftX & 7) << 1) |
    ((shiftY & 7) << 4) |
    ((shiftZ & 7) << 7) |
    (((poolCap >> 8) & 0x3ff) << 10) |
    ((winMinSecY & 0xfff) << 20)
  ) >>> 0
}

/** Packs signed 16-bit `(winMinSecX, winMinSecZ)` (±209 km) into one u32 (`brickSurf[11]`). */
export function packBrickWinXZ(winMinSecX: number, winMinSecZ: number): number {
  return ((winMinSecX & 0xffff) | ((winMinSecZ & 0xffff) << 16)) >>> 0
}
export const BRICK_WORK_STREAM = 0
export const BRICK_WORK_DIRTY_EDIT = 1

/** Quality presets for the sparse toroidal 4x4x4 brick surface cache. */
export const BRICK_SURF_PRESETS = {
  /** Desktop / High: 128 x 64 x 128 bricks (51.2 m x 25.6 m x 51.2 m) + 49,152 surface bricks (28.2 MiB, fits full 256-sector dense SF window). */
  high: {
    gridX: 128,
    gridY: 64,
    gridZ: 128,
    shiftX: 7,
    shiftY: 6,
    shiftZ: 7,
    poolCap: 49152,
    maxStreamSectorsPerFrame: 4,
    maxDirtyBricksPerFrame: 512,
  },
  /** Phone / Low: 64 x 64 x 64 bricks (25.6 m x 25.6 m x 25.6 m) + 16,384 surface bricks (9.1 MiB, fits full 64-sector dense SF window). */
  low: {
    gridX: 64,
    gridY: 64,
    gridZ: 64,
    shiftX: 6,
    shiftY: 6,
    shiftZ: 6,
    poolCap: 16384,
    maxStreamSectorsPerFrame: 2,
    maxDirtyBricksPerFrame: 256,
  },
} as const

export type BrickSurfPresetName = keyof typeof BRICK_SURF_PRESETS

/**
 * Tuning constants (single owner for WGSL and CPU parity tests).
 * All weathering and micro-detail strengths are calibrated to preserve #1407's vibrant SF daylight palette
 * (mean facade luminance within ~2%, zero hue washout).
 */
export const BRICK_SURF_TUNE = {
  /** Maximum normal blend toward 3x3x3 smooth occupancy normal on non-onWall architectural voxels. */
  smoothNormalBlend: 0.36,
  /** Stronger normal blend on rock/stone (stuff 2) for sculpted outcrops/fracture rims. */
  rockNormalBlend: 0.50,
  /** Weight of bent normal steering sky/ambient fill orientation. */
  bentAmbientBlend: 0.62,
  /** Multiplicative coupling when composing crevice AO with GTAO (`mix(min(gtao, c), gtao * c, couple)`). */
  creviceGtaoCouple: 0.14,
  /** Maximum rain-streak albedo darkening right beneath a window sill/cornice. */
  rainStreakDark: 0.16,
  /** Maximum base damp/moss albedo darkening right at sidewalk/ground contact. */
  baseDampDark: 0.16,
  /** Maximum directional sun-fade desaturation (south-west upper exposed walls). */
  sunFadeDesat: 0.10,
  /** Maximum directional sun-fade slight luminance lift. */
  sunFadeLift: 0.025,
} as const

/** CPU mirror of Y-up 7+7-bit octahedral normal encode (0..126 even grid -> cardinal normals are bit-exact). */
export function packBrickOctNormal(nx: number, ny: number, nz: number): number {
  const l1 = Math.abs(nx) + Math.abs(ny) + Math.abs(nz)
  let px = l1 > 1e-6 ? nx / l1 : 0
  let pz = l1 > 1e-6 ? nz / l1 : 0
  if (ny < 0) {
    const sx = px >= 0 ? 1 : -1
    const sz = pz >= 0 ? 1 : -1
    const ox = (1 - Math.abs(pz)) * sx
    const oz = (1 - Math.abs(px)) * sz
    px = ox
    pz = oz
  }
  const qx = Math.max(0, Math.min(126, Math.round((px * 0.5 + 0.5) * 126)))
  const qz = Math.max(0, Math.min(126, Math.round((pz * 0.5 + 0.5) * 126)))
  return (qx & 127) | ((qz & 127) << 7)
}

/** CPU mirror of Y-up 7+7-bit octahedral normal decode. */
export function unpackBrickOctNormal(bits: number): [number, number, number] {
  const px = ((bits & 127) / 126) * 2 - 1
  const pz = (((bits >> 7) & 127) / 126) * 2 - 1
  let nx = px
  let ny = 1 - Math.abs(px) - Math.abs(pz)
  let nz = pz
  if (ny < 0) {
    const sx = nx >= 0 ? 1 : -1
    const sz = nz >= 0 ? 1 : -1
    const ox = (1 - Math.abs(nz)) * sx
    const oz = (1 - Math.abs(nx)) * sz
    nx = ox
    nz = oz
  }
  const len = Math.hypot(nx, ny, nz) || 1
  return [nx / len, ny / len, nz / len]
}

/** CPU mirror of per-voxel 32-bit packed record (14b oct normal, 6b crevice AO, 4b rain, 4b damp, 4b sunFade). */
export function packBrickVoxel(
  nx: number,
  ny: number,
  nz: number,
  creviceAo: number,
  rainStreak: number,
  baseDamp: number,
  sunFade: number,
): number {
  const oct = packBrickOctNormal(nx, ny, nz)
  const ao6 = Math.max(0, Math.min(63, Math.round(creviceAo * 63)))
  const r4 = Math.max(0, Math.min(15, Math.round(rainStreak * 15)))
  const d4 = Math.max(0, Math.min(15, Math.round(baseDamp * 15)))
  const s4 = Math.max(0, Math.min(15, Math.round(sunFade * 15)))
  return (oct | (ao6 << 14) | (r4 << 20) | (d4 << 24) | (s4 << 28)) >>> 0
}

/** CPU mirror of per-voxel 32-bit unpack. */
export function unpackBrickVoxel(word: number): {
  normal: [number, number, number]
  creviceAo: number
  rainStreak: number
  baseDamp: number
  sunFade: number
} {
  return {
    normal: unpackBrickOctNormal(word & 0x3fff),
    creviceAo: ((word >>> 14) & 63) / 63,
    rainStreak: ((word >>> 20) & 15) / 15,
    baseDamp: ((word >>> 24) & 15) / 15,
    sunFade: ((word >>> 28) & 15) / 15,
  }
}

/** CPU mirror of the wrapped f32-safe integer hash used by sub-cm triplanar PBR detail. */
export function archHash3i(cx: number, cy: number, cz: number, seed: number): number {
  let h = (
    Math.imul((cx & ARCH_DETAIL_WRAP) >>> 0, 0x8da6b343) ^
    Math.imul((cy & ARCH_DETAIL_WRAP) >>> 0, 0xd8163841) ^
    Math.imul((cz & ARCH_DETAIL_WRAP) >>> 0, 0x9e3779b1) ^
    Math.imul(seed >>> 0, 0xcb1ab31f)
  ) >>> 0
  h = Math.imul((h ^ (h >>> 15)) >>> 0, 0x2c1b3c6d) >>> 0
  h = Math.imul((h ^ (h >>> 12)) >>> 0, 0x297a2d39) >>> 0
  h = (h ^ (h >>> 15)) >>> 0
  return (h >>> 8) * (1 / 16777215)
}

/**
 * Shared WGSL packing, unpacking, and toroidal key helpers used by both the compute bake
 * pass (`brick-surface.ts`) and fragment shading (`march-shade.ts`).
 */
export const BRICK_SURF_CODEC_WGSL = /* wgsl */ `
fn brickOctEncode(nIn: vec3f) -> u32 {
  let l1 = abs(nIn.x) + abs(nIn.y) + abs(nIn.z);
  var p = select(vec2f(0.0), nIn.xz / l1, l1 > 1e-6);
  if (nIn.y < 0.0) {
    let sx = select(-1.0, 1.0, p.x >= 0.0);
    let sz = select(-1.0, 1.0, p.y >= 0.0);
    p = (vec2f(1.0) - abs(p.yx)) * vec2f(sx, sz);
  }
  let q = vec2u(clamp(round((p * 0.5 + 0.5) * 126.0), vec2f(0.0), vec2f(126.0)));
  return (q.x & 127u) | ((q.y & 127u) << 7u);
}

fn brickOctDecode(bits: u32) -> vec3f {
  let p = vec2f(f32(bits & 127u), f32((bits >> 7u) & 127u)) * (2.0 / 126.0) - vec2f(1.0);
  var n = vec3f(p.x, 1.0 - abs(p.x) - abs(p.y), p.y);
  let t = max(-n.y, 0.0);
  n.x += select(t, -t, n.x >= 0.0);
  n.z += select(t, -t, n.z >= 0.0);
  return normalize(n);
}

fn brickTag16(b: vec3i, shiftX: u32, shiftY: u32, shiftZ: u32) -> u32 {
  let qx = bitcast<u32>(b.x >> shiftX) & 0x3fu;
  let qy = bitcast<u32>(b.y >> shiftY) & 0x1fu;
  let qz = bitcast<u32>(b.z >> shiftZ) & 0x1fu;
  return qx | (qy << 6u) | (qz << 11u);
}

fn brickDirIndex(b: vec3i, gridX: u32, gridY: u32, gridZ: u32, shiftX: u32, shiftZ: u32) -> u32 {
  let tx = bitcast<u32>(b.x) & (gridX - 1u);
  let ty = bitcast<u32>(b.y) & (gridY - 1u);
  let tz = bitcast<u32>(b.z) & (gridZ - 1u);
  return tx + (tz << shiftX) + (ty << (shiftX + shiftZ));
}

fn isArchStuff(stuff: u32) -> bool {
  return stuff == 2u || stuff == 7u || stuff == 8u || stuff == 9u || stuff == 10u || stuff == 12u || stuff == 14u;
}
// Excludes surveyed sidewalk paving ((kind & 0xff1f) == 0x0607) so sloped SF hill-terrace steps
// never stamp 10 cm voxel crevice seams onto smooth sidewalkLook pavement (#1560).
fn isArchKind(kind: u32) -> bool {
  return kind != 0u && isArchStuff(kind & 15u) && (kind & 0xff1fu) != 0x0607u;
}
`

/**
 * A cell's second word (S4, #2646): what the shade would otherwise ask the tree for round it. The fit pool lies after the
 * voxel pool, in its order. Its fields, from bit 0:
 *   7+7 bits  the wall's way out in plan (x, z) from the ring of sixteen cells, less 63 and with the larger at 63.
 *             63, 63 is a ring that fits no wall; 127 in the first is a ring not baked.
 *   6 bits    the cells beside its faces that are empty: +x, -x, +y, -y, +z, -z.
 *   12 bits   the cells beside its edges that are empty (brickFitDiag).
 * A word of 0 is a cell not baked: the shade asks the tree.
 */
export const BRICK_FIT_WGSL = /* wgsl */ `
fn brickFitPack(outX: f32, outZ: f32, held: bool, open: u32, diag: u32) -> u32 {
  var qx = 127u;
  var qz = 0u;
  if (held) {
    let fits = sqrt(outX * outX + outZ * outZ) > 3.3;
    let scale = select(0.0, 63.0 / max(max(abs(outX), abs(outZ)), 1.0), fits);
    qx = u32(floor(outX * scale + 63.5));
    qz = u32(floor(outZ * scale + 63.5));
  }
  return qx | (qz << 7u) | (open << 14u) | (diag << 20u);
}
// Whether the ring was baked. Its fit is then brickFitPlan, of no length where the ring fits no wall.
fn brickFitHeld(fit: u32) -> bool {
  return fit != 0u && (fit & 127u) != 127u;
}
fn brickFitPlan(fit: u32) -> vec2f {
  return vec2f(f32(fit & 127u) - 63.0, f32((fit >> 7u) & 127u) - 63.0);
}
// Faces are numbered +x, -x, +y, -y, +z, -z. The two of an edge are of different axes, in either order.
fn brickFitDiag(a: u32, b: u32) -> u32 {
  let lo = min(a, b);
  let hi = max(a, b);
  return 4u * ((lo >> 1u) + (hi >> 1u) - 1u) + (lo & 1u) + 2u * (hi & 1u);
}
// Whether the edge between the face looked at and the one beside it is a worn one: nothing beside it, nor in front of that.
fn brickFitEdge(fit: u32, face: u32, side: u32) -> bool {
  return ((fit >> (14u + side)) & (fit >> (20u + brickFitDiag(face, side))) & 1u) != 0u;
}
`

/** How far the ring reaches from its cell, in cells (RING_OFF, march-shade/common.ts). */
export const BRICK_FIT_REACH = 5

/**
 * The bake's half of the fit. The pass gives it `fitSolid` (a cell of the box) and `tileSolid` (a cell of its 6x6x6 tile).
 * Only cells whose neighbours all lie in their own sector are baked: a sector that arrives or is blasted bakes itself
 * again but not the ones beside it, so a fit read across the seam could go stale.
 */
export const BRICK_FIT_BAKE_WGSL = /* wgsl */ `
${RING_WGSL}
fn fitStep(face: u32, axis: u32) -> i32 {
  return select(0, 1 - 2 * i32(face & 1u), (face >> 1u) == axis);
}
// x, y, z is the cell in the box, tx, ty, tz in the tile and sx, sy, sz in its sector.
fn brickFitBake(x: i32, y: i32, z: i32, tx: i32, ty: i32, tz: i32, sx: i32, sy: i32, sz: i32, wall: bool) -> u32 {
  var fit = 0u;
  if (min(sx, min(sy, sz)) >= 1 && max(sx, max(sy, sz)) <= 62) {
    var open = 0u;
    var diag = 0u;
    for (var a = 0u; a < 6u; a++) {
      let ax = tx + fitStep(a, 0u);
      let ay = ty + fitStep(a, 1u);
      let az = tz + fitStep(a, 2u);
      if (!tileSolid(ax, ay, az)) { open |= 1u << a; }
      for (var b = (a | 1u) + 1u; b < 6u; b++) {
        if (!tileSolid(ax + fitStep(b, 0u), ay + fitStep(b, 1u), az + fitStep(b, 2u))) { diag |= 1u << brickFitDiag(a, b); }
      }
    }
    let held = wall && min(sx, sz) >= ${BRICK_FIT_REACH} && max(sx, sz) <= ${63 - BRICK_FIT_REACH};
    var outX = 0.0;
    var outZ = 0.0;
    if (held) {
      for (var i = 0u; i < 8u; i++) {
        let ox = RING_OFF[i].x;
        let oz = RING_OFF[i].y;
        let delta = select(0.0, 1.0, fitSolid(x - ox, y, z - oz)) - select(0.0, 1.0, fitSolid(x + ox, y, z + oz));
        outX += RING_DIR[i].x * delta;
        outZ += RING_DIR[i].y * delta;
      }
    }
    fit = brickFitPack(outX, outZ, held, open, diag);
  }
  return fit;
}
`

/** Binding declaration for reading `brickSurf` in `march-shade.ts` (group 3, binding 14). */
export function brickSurfaceBindings(group = 3, binding = 14): string {
  return `@group(${group}) @binding(${binding}) var<storage, read> brickSurf: array<u32>;\n`
}

/**
 * Fragment-shader sampling, weathering, and sub-cm triplanar PBR surface detail (#1560).
 * Strictly single-exit struct helpers for Metal AGX compile health; wrapped integer cell
 * coordinates (& 2047) eliminate all f32 precision seams at SF world coordinates (~516k, 664k).
 */
export const BRICK_SURFACE_SHADE_WGSL = /* wgsl */ `
// S4 (#2646): a cached cell's wall normal and worn edges are read from its second word, not asked of the tree. False is
// the probes everywhere (scripts/frame-ledger.mjs --paired wgsl:CACHE_WALL_NORMAL=false).
const CACHE_WALL_NORMAL: bool = true;
${BRICK_SURF_CODEC_WGSL}
${BRICK_FIT_WGSL}

struct BrickSample {
  valid: f32,
  bentN: vec3f,
  creviceAo: f32,
  rainStreak: f32,
  baseDamp: f32,
  sunFade: f32,
}

// Single-word config read gating all #1560 shading features (returns 0u when disabled or unbound).
fn brickSurfaceConfig() -> u32 {
  var cfg = 0u;
  if (arrayLength(&brickSurf) > ${BRICK_SURF_HEADER_WORDS}u) {
    let w = brickSurf[0];
    if ((w & 1u) != 0u) {
      cfg = w;
    }
  }
  return cfg;
}

// Where a cell's word lies in the buffer (0: not cached), and the bits of the window's fade there.
fn brickVoxelAt(worldCell: vec3i, cfg: u32) -> vec2u {
  var res = vec2u(0u, 0u);
  if ((cfg & 1u) != 0u) {
    let shiftX = (cfg >> 1u) & 7u;
    let shiftY = (cfg >> 4u) & 7u;
    let shiftZ = (cfg >> 7u) & 7u;
    let poolCap = ((cfg >> 10u) & 0x3ffu) << 8u;
    let gridX = 1u << shiftX;
    let gridY = 1u << shiftY;
    let gridZ = 1u << shiftZ;
    let b = worldCell >> vec3u(2u);
    // Active window min-sector packed into cfg[20..31] (Y) and brickSurf[11] (X, Z) -> 1 extra cached load.
    let winXZ = brickSurf[11];
    let winMinSecX = (bitcast<i32>(winXZ) << 16) >> 16;
    let winMinSecZ = bitcast<i32>(winXZ) >> 16;
    let winMinSecY = bitcast<i32>(cfg) >> 20;
    let rel = b - vec3i(winMinSecX << 4, winMinSecY << 4, winMinSecZ << 4);
    if (bitcast<u32>(rel.x) < gridX && bitcast<u32>(rel.y) < gridY && bitcast<u32>(rel.z) < gridZ) {
      let dH = min(min(rel.x, i32(gridX) - 1 - rel.x), min(rel.z, i32(gridZ) - 1 - rel.z));
      let fadeH = min(f32(dH) * (1.0 / 14.0), 1.0);
      let fadeY = min(min(f32(rel.y) * 0.25, f32(i32(gridY) - 1 - rel.y) * (1.0 / 12.0)), 1.0);
      let winFade = fadeH * fadeY;
      if (winFade > 0.001) {
        let dirOff = ${BRICK_SURF_HEADER_WORDS}u;
        let poolOff = dirOff + (1u << (shiftX + shiftY + shiftZ)) + poolCap;
        let dIdx = brickDirIndex(b, gridX, gridY, gridZ, shiftX, shiftZ);
        let entry = brickSurf[dirOff + dIdx];
        let slot = entry & 0xffffu;
        if (slot != 0u && slot <= poolCap && (entry >> 16u) == brickTag16(b, shiftX, shiftY, shiftZ)) {
          let lv = vec3u(worldCell & vec3i(3));
          let vIdx = lv.x | (lv.z << 2u) | (lv.y << 4u);
          res = vec2u(poolOff + (slot - 1u) * 64u + vIdx, bitcast<u32>(winFade));
        }
      }
    }
  }
  return res;
}

// The word there and the fade, both 0 for a cell with no surface.
fn brickPackedAt(at: vec2u) -> vec2u {
  var res = vec2u(0u, 0u);
  if (at.x != 0u) {
    let word = brickSurf[at.x];
    if (word != 0u) { res = vec2u(word, at.y); }
  }
  return res;
}

// The cell's second word: the fit pool is the voxel pool's length (poolCap x 64 words) further on.
fn brickFitAt(at: vec2u, cfg: u32) -> u32 {
  var fit = 0u;
  if (at.x != 0u) { fit = brickSurf[at.x + (((cfg >> 10u) & 0x3ffu) << 14u)]; }
  return fit;
}

fn sampleBrickPacked(worldCell: vec3i, cfg: u32) -> vec2u {
  return brickPackedAt(brickVoxelAt(worldCell, cfg));
}

fn unpackBrickSample(packed: vec2u) -> BrickSample {
  var res = BrickSample(0.0, vec3f(0.0, 1.0, 0.0), 1.0, 0.0, 0.0, 0.0);
  let word = packed.x;
  if (word != 0u) {
    let winFade = bitcast<f32>(packed.y);
    res.valid = winFade;
    res.bentN = brickOctDecode(word & 0x3fffu);
    res.creviceAo = mix(1.0, f32((word >> 14u) & 63u) * (1.0 / 63.0), winFade);
    if ((word & 0xfff00000u) != 0u) {
      res.rainStreak = f32((word >> 20u) & 15u) * (1.0 / 15.0) * winFade;
      res.baseDamp = f32((word >> 24u) & 15u) * (1.0 / 15.0) * winFade;
      res.sunFade = f32((word >> 28u) & 15u) * (1.0 / 15.0) * winFade;
    }
  }
  return res;
}

fn sampleBrickSurface(worldCell: vec3i, cfg: u32) -> BrickSample {
  return unpackBrickSample(sampleBrickPacked(worldCell, cfg));
}

// Pure-f32 wrapped 2D lattice value noise returning vec3f(value, dVal/du, dVal/dv).
// Lattice indices are masked to 0..2047 (& 2047) BEFORE float conversion so every coordinate is bit-exact in f32
// at SF world coordinates (~516k, 664k) with zero 32-bit integer multiplies (3-4x faster on iGPUs).
fn archNoise2Grad(c: vec2i, fr: vec2f, scaleCells: vec2f, seedF: f32) -> vec3f {
  let p = (vec2f(c) + fr) * scaleCells;
  let i0 = vec2u(p);
  let f = p - vec2f(i0);
  let u = f * f * (3.0 - 2.0 * f);
  let du = 6.0 * f * (1.0 - f);
  let fx0 = f32(i0.x & ${ARCH_DETAIL_WRAP}u);
  let fx1 = f32((i0.x + 1u) & ${ARCH_DETAIL_WRAP}u);
  let fy0 = f32(i0.y & ${ARCH_DETAIL_WRAP}u);
  let fy1 = f32((i0.y + 1u) & ${ARCH_DETAIL_WRAP}u);
  let vx = vec4f(fx0, fx1, fx0, fx1);
  let vy = vec4f(fy0, fy0, fy1, fy1);
  let q = fract(vx * 0.1031 + vy * 0.11369 + seedF);
  let v = fract(q * (q * 33.33 + 19.19));
  let ab = mix(v.x, v.y, u.x);
  let ed = mix(v.z, v.w, u.x);
  return vec3f(mix(ab, ed, u.y) - 0.5, mix(v.y - v.x, v.w - v.z, u.y) * du.x, mix(v.z - v.x, v.w - v.y, u.x) * du.y);
}

struct ArchDetail {
  albedoMul: vec3f,
  roughDelta: f32,
  normalTilt: vec3f,
}

// Sub-cm triplanar PBR surface detail keyed strictly on wrapped integer 10 cm cell coordinates (#1560).
// Every pattern period divides 2048 (matching asphalt-look.ts ASPHALT.wrap = 2047) or 1400 (clapboard)
// so there are zero f32 precision or wrap seams at SF world coordinates (~516k, 664k).
// Uses one analytic-gradient noise evaluation per pixel for lean GPU ALU (<= 0.35 ms budget).
fn archTriplanarDetail(
  worldCell: vec3i,
  qc: vec3f,
  n: vec3f,
  stuff: u32,
  ci: u32,
  sharp: f32,
  onWall: bool,
) -> ArchDetail {
  var res = ArchDetail(vec3f(1.0), 0.0, vec3f(0.0));
  let detailFade = clamp((sharp - 1.2) * (1.0 / 3.8), 0.0, 1.0);
  if (detailFade > 0.001 && isArchStuff(stuff)) {
    let qi = floor(qc);
    let cellInt = worldCell + vec3i(qi);
    let cw = cellInt & vec3i(${ARCH_DETAIL_WRAP});
    let fr = qc - qi;
    let an = abs(n);
    var tU = vec3f(1.0, 0.0, 0.0);
    var tV = vec3f(0.0, 1.0, 0.0);
    var c2 = cw.xy;
    var f2 = fr.xy;
    if (an.y >= an.x && an.y >= an.z) {
      tU = vec3f(1.0, 0.0, 0.0);
      tV = vec3f(0.0, 0.0, 1.0);
      c2 = cw.xz;
      f2 = fr.xz;
    } else if (an.x > 0.15 && an.z > 0.15) {
      let horiz = normalize(vec2f(n.z, -n.x));
      tU = vec3f(horiz.x, 0.0, horiz.y);
      tV = vec3f(0.0, 1.0, 0.0);
      let useZ = an.x >= an.z;
      c2 = vec2i(select(cw.x, cw.z, useZ), cw.y);
      f2 = vec2f(select(fr.x, fr.z, useZ), fr.y);
    } else if (an.x > an.z) {
      tU = vec3f(0.0, 0.0, 1.0);
      tV = vec3f(0.0, 1.0, 0.0);
      c2 = cw.zy;
      f2 = fr.zy;
    }
    // Single-pass material parameter lookup (no duplicate 6-way branch chain).
    var nScale = vec2f(5.0, 5.0);
    var nSeed = 0.713;
    var albAmp = 0.04;
    var rghAmp = 0.08;
    var tiltAmp = vec2f(0.022, 0.022);
    if (stuff == 8u) {
      nScale = vec2f(4.0, 4.0); nSeed = 0.137;
      albAmp = 0.032; rghAmp = 0.07; tiltAmp = vec2f(0.028, 0.028);
    } else if (stuff == 9u) {
      nScale = vec2f(5.0, 5.0); nSeed = 0.271;
      albAmp = 0.032; rghAmp = 0.065; tiltAmp = vec2f(0.028, 0.028);
    } else if (stuff == 7u || stuff == 2u) {
      let amp = select(1.0, 1.35, stuff == 2u);
      nScale = vec2f(4.0, 4.0); nSeed = 0.419;
      albAmp = 0.045 * amp; rghAmp = 0.08 * amp; tiltAmp = vec2f(0.026 * amp);
    } else if (stuff == 10u) {
      nScale = vec2f(2.0, 8.0); nSeed = 0.563;
      albAmp = 0.055; rghAmp = 0.11; tiltAmp = vec2f(0.018, 0.032);
    } else if (stuff == 12u) {
      nScale = vec2f(2.0, 10.0); nSeed = 0.887;
      albAmp = 0.02; rghAmp = 0.095; tiltAmp = vec2f(0.010, 0.014);
    }
    let ng = archNoise2Grad(c2, f2, nScale, nSeed);
    res.albedoMul = vec3f(1.0 + ng.x * albAmp * detailFade);
    res.roughDelta = ng.x * rghAmp * detailFade;
    res.normalTilt = (tU * (-ng.y * tiltAmp.x) + tV * (-ng.z * tiltAmp.y)) * detailFade;

    // Off-wall (!onWall) masonry & clapboard structural relief (surveyed onWall facades use wall-surface.ts joints).
    if (!onWall) {
      if (stuff == 8u) {
        let foot = 1.0 / max(sharp, 0.5);
        let uPos = (f32(c2.x) + f2.x) * 0.5;
        let vPos = (f32(c2.y) + f2.y) * 1.25;
        let row = floor(vPos);
        let stagger = uPos + 0.5 * (row - 2.0 * floor(row * 0.5));
        let fv = fract(vPos);
        let fu = fract(stagger);
        let dv = min(fv, 1.0 - fv);
        let du = min(fu, 1.0 - fu);
        let fwV = clamp(foot * 0.65, 0.012, 0.25);
        let fwU = clamp(foot * 0.28, 0.010, 0.18);
        let fadeV = clamp((0.90 - foot * 1.25) * (1.0 / 0.60), 0.0, 1.0);
        let fadeU = clamp((0.95 - foot * 0.5) * (1.0 / 0.60), 0.0, 1.0);
        let mH = clamp((0.055 + fwV - dv) / fwV, 0.0, 1.0) * fadeV;
        let mV = clamp((0.025 + fwU - du) / fwU, 0.0, 1.0) * fadeU;
        let mortar = max(mH, mV) * detailFade;
        let lipV = (clamp((dv - 0.02) * 22.0, 0.0, 1.0) - clamp((dv - 0.065) * 13.3, 0.0, 1.0)) * select(-1.0, 1.0, fv < 0.5) * fadeV;
        let lipU = (clamp((du - 0.01) * 40.0, 0.0, 1.0) - clamp((du - 0.035) * 18.2, 0.0, 1.0)) * select(-1.0, 1.0, fu < 0.5) * fadeU;
        res.roughDelta = mix(-0.04 + ng.x * 0.05, 0.16, mortar) * detailFade;
        res.normalTilt = (tV * (lipV * 0.11 - ng.z * 0.025) + tU * (lipU * 0.08 - ng.y * 0.025)) * detailFade;
        let mortarTint = mix(vec3f(1.0), vec3f(0.86, 0.85, 0.82), mortar * 0.52);
        res.albedoMul = mortarTint * (1.0 + ng.x * 0.055 * detailFade);
      } else if (stuff == 9u && an.y < 0.5 && ci >= 16u) {
        let dCi = ci - 16u;
        let mod10 = dCi - ((dCi * 205u) >> 11u) * 10u;
        if (mod10 >= 2u) {
          let foot = 1.0 / max(sharp, 0.5);
          let yF = f32(cellInt.y);
          let yMod = yF - 1400.0 * floor(yF * (1.0 / 1400.0));
          let fRow = fract((yMod + fr.y) * (1.0 / 1.4));
          let lapFade = clamp((1.0 - foot * (1.0 / 1.4)) * (1.0 / 0.65), 0.0, 1.0);
          let lapTilt = (clamp(fRow * 10.0, 0.0, 1.0) - clamp((fRow - 0.10) * 8.33, 0.0, 1.0)) * lapFade * 0.085;
          res.normalTilt += tV * (lapTilt * detailFade);
        }
      }
    }
  }
  return res;
}

// Applies on-stream weathering (rain streaks under sills, base damp/moss, directional SW sun-fade)
// while strictly preserving #1407's vibrant SF colour palette.
fn applyBrickWeatheringPacked(albedoIn: vec3f, roughIn: f32, packed: vec2u, stuff: u32) -> vec4f {
  var albedo = albedoIn;
  var rough = roughIn;
  let word = packed.x;
  if ((word & 0xfff00000u) != 0u && isArchStuff(stuff)) {
    let inv15 = bitcast<f32>(packed.y) * (1.0 / 15.0);
    let rainS = f32((word >> 20u) & 15u) * inv15;
    let dampS = f32((word >> 24u) & 15u) * inv15;
    let sunS = f32((word >> 28u) & 15u) * inv15;
    let rainW = rainS * ${BRICK_SURF_TUNE.rainStreakDark.toFixed(4)};
    let dampW = dampS * ${BRICK_SURF_TUNE.baseDampDark.toFixed(4)};
    albedo *= vec3f(1.0) - vec3f(1.06, 0.98, 0.88) * rainW - vec3f(1.14, 0.86, 1.26) * dampW;
    rough += rainS * 0.055 - dampS * 0.050;
    if (sunS > 0.001) {
      let lum = dot(albedo, vec3f(0.2126, 0.7152, 0.0722));
      let faded = mix(albedo, vec3f(lum), sunS * ${BRICK_SURF_TUNE.sunFadeDesat.toFixed(4)})
                * (1.0 + sunS * ${BRICK_SURF_TUNE.sunFadeLift.toFixed(4)});
      albedo = max(faded, vec3f(0.0));
      rough += sunS * 0.035;
    }
  }
  return vec4f(albedo, clamp(rough, 0.045, 1.0));
}

fn applyBrickWeathering(albedoIn: vec3f, roughIn: f32, bs: BrickSample, stuff: u32) -> vec4f {
  var albedo = albedoIn;
  var rough = roughIn;
  if (bs.valid > 0.001 && (bs.rainStreak + bs.baseDamp + bs.sunFade) > 0.001 && isArchStuff(stuff)) {
    // Rain-streak darkening beneath window sills / ledges / cornices (already scaled by window fade).
    let rainW = bs.rainStreak * ${BRICK_SURF_TUNE.rainStreakDark.toFixed(4)};
    albedo *= vec3f(1.0) - vec3f(1.06, 0.98, 0.88) * rainW;
    rough += bs.rainStreak * 0.06;
    // Subtle sidewalk/ground base damp & moss undertone (lowest ~80 cm only).
    let dampW = bs.baseDamp * ${BRICK_SURF_TUNE.baseDampDark.toFixed(4)};
    albedo *= vec3f(1.0) - vec3f(1.14, 0.86, 1.26) * dampW;
    rough -= bs.baseDamp * 0.055;
    // Gentle directional SW sun-fade on exposed upper masonry/painted walls.
    let lum = dot(albedo, vec3f(0.2126, 0.7152, 0.0722));
    let faded = mix(albedo, vec3f(lum), bs.sunFade * ${BRICK_SURF_TUNE.sunFadeDesat.toFixed(4)})
              * (1.0 + bs.sunFade * ${BRICK_SURF_TUNE.sunFadeLift.toFixed(4)});
    albedo = max(faded, vec3f(0.0));
    rough += bs.sunFade * 0.035;
  }
  return vec4f(albedo, clamp(rough, 0.045, 1.0));
}
`
