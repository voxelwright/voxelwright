// Shared WGSL + CPU-mirror constants and helpers for Brickmap Smooth/Bent Normals,
// Incremental Crevice AO, Micro-Beveled Edges, Sub-cm Triplanar PBR Detail, and
// On-Stream Procedural Block Weathering (#1560).
//
// Pure TypeScript (zero WebGPU/DOM dependency) so march-shade.ts, brick-surface.ts,
// and automated tests share one source of truth without pulling GPU pass code into boot.

/** 4x4x4 voxel bricks (matching brickmap-v1 #1498 BRICK_SIDE = 4, 64 voxels/brick). */
export const BRICK_SURF_SIDE = 4
export const BRICK_SURF_VOXELS = 64

/** Header words at the start of `brickSurf` storage buffer. */
export const BRICK_SURF_HEADER_WORDS = 16

/** Wrap mask (2048 cells = 204.8 m, matching asphalt-look.ts ASPHALT.wrap = 2047) for f32-safe SF coordinates. */
export const ARCH_DETAIL_WRAP = 2047

/** Packs `(enabled, shiftX, shiftY, shiftZ, poolCap)` into `brickSurf[0]` so fragment lookup pays 1 cached u32 load. */
export function packBrickSurfConfig(
  enabled: boolean,
  shiftX: number,
  shiftY: number,
  shiftZ: number,
  poolCap: number,
): number {
  return (
    (enabled ? 1 : 0) |
    ((shiftX & 15) << 1) |
    ((shiftY & 15) << 5) |
    ((shiftZ & 15) << 9) |
    ((poolCap & 0xffff) << 13)
  ) >>> 0
}
export const BRICK_WORK_STREAM = 0
export const BRICK_WORK_DIRTY_EDIT = 1

/** Quality presets for the sparse toroidal 4x4x4 brick surface cache. */
export const BRICK_SURF_PRESETS = {
  /** Desktop / High: 128 x 64 x 128 bricks (51.2 m x 25.6 m x 51.2 m) + 24,576 surface bricks (~10.1 MiB). */
  high: {
    gridX: 128,
    gridY: 64,
    gridZ: 128,
    shiftX: 7,
    shiftY: 6,
    shiftZ: 7,
    poolCap: 24576,
    maxStreamSectorsPerFrame: 4,
    maxDirtyBricksPerFrame: 512,
  },
  /** Phone / Low: 64 x 64 x 64 bricks (25.6 m x 25.6 m x 25.6 m) + 8,192 surface bricks (~3.0 MiB). */
  low: {
    gridX: 64,
    gridY: 64,
    gridZ: 64,
    shiftX: 6,
    shiftY: 6,
    shiftZ: 6,
    poolCap: 8192,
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
  rainStreakDark: 0.14,
  /** Maximum base damp/moss albedo darkening right at sidewalk/ground contact. */
  baseDampDark: 0.11,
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
  let p = (vec2f(f32(bits & 127u), f32((bits >> 7u) & 127u)) / 126.0) * 2.0 - 1.0;
  var n = vec3f(p.x, 1.0 - abs(p.x) - abs(p.y), p.y);
  if (n.y < 0.0) {
    let sx = select(-1.0, 1.0, n.x >= 0.0);
    let sz = select(-1.0, 1.0, n.z >= 0.0);
    let ox = (1.0 - abs(n.z)) * sx;
    let oz = (1.0 - abs(n.x)) * sz;
    n.x = ox;
    n.z = oz;
  }
  return normalize(n);
}

fn brickOwnerKey(b: vec3i, shiftX: u32, shiftY: u32, shiftZ: u32) -> u32 {
  let qx = bitcast<u32>(b.x >> shiftX) & 0x7ffu;
  let qy = bitcast<u32>(b.y >> shiftY) & 0x3ffu;
  let qz = bitcast<u32>(b.z >> shiftZ) & 0x7ffu;
  return qx | (qy << 11u) | (qz << 21u);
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
${BRICK_SURF_CODEC_WGSL}

struct BrickSample {
  valid: f32,
  bentN: vec3f,
  creviceAo: f32,
  rainStreak: f32,
  baseDamp: f32,
  sunFade: f32,
}

fn sampleBrickSurface(worldCell: vec3i) -> BrickSample {
  var res = BrickSample(0.0, vec3f(0.0, 1.0, 0.0), 1.0, 0.0, 0.0, 0.0);
  if (arrayLength(&brickSurf) > ${BRICK_SURF_HEADER_WORDS}u) {
    let cfg = brickSurf[0];
    if ((cfg & 1u) != 0u) {
      let shiftX = (cfg >> 1u) & 15u;
      let shiftY = (cfg >> 5u) & 15u;
      let shiftZ = (cfg >> 9u) & 15u;
      let poolCap = (cfg >> 13u) & 0xffffu;
      let gridX = 1u << shiftX;
      let gridY = 1u << shiftY;
      let gridZ = 1u << shiftZ;
      let dirOff = ${BRICK_SURF_HEADER_WORDS}u;
      let ownerOff = dirOff + (1u << (shiftX + shiftY + shiftZ));
      let poolOff = ownerOff + poolCap;
      let b = worldCell >> vec3u(2u);
      let dIdx = brickDirIndex(b, gridX, gridY, gridZ, shiftX, shiftZ);
      let entry = brickSurf[dirOff + dIdx];
      let slot = entry & 0xffffu;
      if (slot != 0u && slot <= poolCap) {
        let expectedKey = brickOwnerKey(b, shiftX, shiftY, shiftZ);
        if (brickSurf[ownerOff + (slot - 1u)] == expectedKey) {
          let lv = vec3u(worldCell & vec3i(3));
          let vIdx = lv.x | (lv.z << 2u) | (lv.y << 4u);
          let word = brickSurf[poolOff + (slot - 1u) * 64u + vIdx];
          if (word != 0u) {
            res.valid = 1.0;
            res.bentN = brickOctDecode(word & 0x3fffu);
            res.creviceAo = f32((word >> 14u) & 63u) * (1.0 / 63.0);
            res.rainStreak = f32((word >> 20u) & 15u) * (1.0 / 15.0);
            res.baseDamp = f32((word >> 24u) & 15u) * (1.0 / 15.0);
            res.sunFade = f32((word >> 28u) & 15u) * (1.0 / 15.0);
          }
        }
      }
    }
  }
  return res;
}

// Fast wrapped integer 2D lattice hash (0..1), matching asphalt-look.ts f32-safe wrapping (& 2047).
fn archHash2(c: vec2i, seed: u32) -> f32 {
  var h = (bitcast<u32>(c.x & ${ARCH_DETAIL_WRAP}) * 374761393u)
        ^ (bitcast<u32>(c.y & ${ARCH_DETAIL_WRAP}) * 668265263u)
        ^ seed;
  h = (h ^ (h >> 13u)) * 1274126177u;
  return f32((h ^ (h >> 16u)) >> 8u) * (1.0 / 16777215.0);
}

// Single-lookup 2D value noise returning vec3f(value, dVal/du, dVal/dv) for true analytic micro-bump gradients.
fn archNoise2Grad(c: vec2i, fr: vec2f, scaleCells: vec2f, seed: u32) -> vec3f {
  let p = (vec2f(c & vec2i(${ARCH_DETAIL_WRAP})) + fr) * scaleCells;
  let i0 = vec2i(floor(p));
  let f = fract(p);
  let u = f * f * (3.0 - 2.0 * f);
  let du = 6.0 * f * (1.0 - f);
  let a = archHash2(i0, seed);
  let b = archHash2(i0 + vec2i(1, 0), seed);
  let e = archHash2(i0 + vec2i(0, 1), seed);
  let d = archHash2(i0 + vec2i(1, 1), seed);
  let ab = mix(a, b, u.x);
  let ed = mix(e, d, u.x);
  let val = mix(ab, ed, u.y);
  let gx = mix(b - a, d - e, u.y) * du.x;
  let gy = mix(e - a, d - b, u.x) * du.y;
  return vec3f(val - 0.5, gx, gy);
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
  let detailFade = smoothstep(1.2, 5.0, sharp);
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
    } else if (onWall || (an.x > 0.15 && an.z > 0.15)) {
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
    let foot = 1.0 / max(sharp, 0.5);

    // Choose per-material wrapped integer lattice scale & seed, then run ONE single noise+gradient eval.
    var nScale = vec2f(4.0, 4.0);
    var nSeed = 0x517cc1b7u;
    if (stuff == 8u) { nScale = vec2f(4.0, 4.0); nSeed = 0x9e3779b1u; }
    else if (stuff == 9u) { nScale = vec2f(5.0, 5.0); nSeed = 0x85ebca6bu; }
    else if (stuff == 7u || stuff == 2u) { nScale = vec2f(4.0, 4.0); nSeed = 0xc2b2ae35u; }
    else if (stuff == 10u) { nScale = vec2f(2.0, 8.0); nSeed = 0x27d4eb2fu; }
    else if (stuff == 12u) { nScale = vec2f(2.0, 10.0); nSeed = 0x165667b1u; }
    else { nScale = vec2f(5.0, 5.0); nSeed = 0x7feb352du; }
    let ng = archNoise2Grad(c2, f2, nScale, nSeed);

    if (stuff == 8u) {
      // Brick: symmetric running-bond mortar relief centered on 0/1 (20 cm x 8.0 cm; 2048 * 1.25 = 2560 even -> zero seam).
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
      let mH = (1.0 - smoothstep(0.055, 0.055 + fwV, dv)) * (1.0 - smoothstep(0.30, 0.90, foot * 1.25));
      let mV = (1.0 - smoothstep(0.025, 0.025 + fwU, du)) * (1.0 - smoothstep(0.35, 0.95, foot * 0.5));
      let mortar = max(mH, mV) * detailFade;
      let lipV = (smoothstep(0.02, 0.065, dv) - smoothstep(0.065, 0.14, dv)) * select(-1.0, 1.0, fv < 0.5) * (1.0 - smoothstep(0.4, 1.2, foot * 1.25));
      let lipU = (smoothstep(0.01, 0.035, du) - smoothstep(0.035, 0.09, du)) * select(-1.0, 1.0, fu < 0.5) * (1.0 - smoothstep(0.4, 1.2, foot * 0.5));
      res.roughDelta = mix(-0.04 + ng.x * 0.05, 0.16, mortar) * detailFade;
      res.normalTilt = (tV * (lipV * 0.11 - ng.z * 0.025) + tU * (lipU * 0.08 - ng.y * 0.025)) * detailFade;
      if (!onWall) {
        let mortarTint = mix(vec3f(1.0), vec3f(0.86, 0.85, 0.82), mortar * 0.52);
        res.albedoMul = mortarTint * (1.0 + ng.x * 0.055 * detailFade);
      } else {
        res.albedoMul = vec3f(1.0 + ng.x * 0.032 * detailFade);
      }
    } else if (stuff == 9u) {
      // Plaster / stucco / painted clapboard siding (division-free mod 10 & mod 1400 for fast GPU ALU).
      let dCi = select(0u, ci - 16u, ci >= 16u);
      let mod10 = dCi - ((dCi * 205u) >> 11u) * 10u;
      let isClapboard = ci >= 16u && mod10 >= 2u && an.y < 0.5;
      var lapTilt = 0.0;
      if (isClapboard) {
        let yF = f32(cellInt.y);
        let yMod = yF - 1400.0 * floor(yF * (1.0 / 1400.0));
        let fRow = fract((yMod + fr.y) * (1.0 / 1.4));
        lapTilt = (smoothstep(0.0, 0.10, fRow) - smoothstep(0.10, 0.22, fRow)) * (1.0 - smoothstep(0.35, 1.0, foot * (1.0 / 1.4))) * 0.085;
      }
      res.albedoMul = vec3f(1.0 + ng.x * 0.032 * detailFade);
      res.roughDelta = ng.x * 0.065 * detailFade;
      res.normalTilt = (tU * (-ng.y * 0.028) + tV * (-ng.z * 0.028 + lapTilt)) * detailFade;
    } else if (stuff == 7u || stuff == 2u) {
      // Concrete & stone: fine aggregate pores + cast formwork sheen variation.
      let amp = select(1.0, 1.35, stuff == 2u);
      res.albedoMul = vec3f(1.0 + ng.x * 0.045 * amp * detailFade);
      res.roughDelta = ng.x * 0.08 * amp * detailFade;
      res.normalTilt = (tU * (-ng.y * 0.026) + tV * (-ng.z * 0.026)) * amp * detailFade;
    } else if (stuff == 10u) {
      // Wood: anisotropic grain fibers along plank run axis + earlywood/latewood roughness contrast.
      res.albedoMul = vec3f(1.0 + ng.x * 0.055 * detailFade);
      res.roughDelta = ng.x * 0.11 * detailFade;
      res.normalTilt = (tU * (-ng.y * 0.018) + tV * (-ng.z * 0.032)) * detailFade;
    } else if (stuff == 12u) {
      // Metal / steel: fine directional brushed/rolled roughness variation & micro-sheen.
      res.albedoMul = vec3f(1.0 + ng.x * 0.02 * detailFade);
      res.roughDelta = ng.x * 0.095 * detailFade;
      res.normalTilt = (tU * (-ng.y * 0.010) + tV * (-ng.z * 0.014)) * detailFade;
    } else {
      // Roofing / slate shingles.
      res.albedoMul = vec3f(1.0 + ng.x * 0.04 * detailFade);
      res.roughDelta = ng.x * 0.08 * detailFade;
      res.normalTilt = (tU * (-ng.y * 0.022) + tV * (-ng.z * 0.022)) * detailFade;
    }
  }
  return res;
}

// Applies on-stream weathering (rain streaks under sills, base damp/moss, directional SW sun-fade)
// while strictly preserving #1407's vibrant SF colour palette.
fn applyBrickWeathering(albedoIn: vec3f, roughIn: f32, bs: BrickSample, stuff: u32) -> vec4f {
  var albedo = albedoIn;
  var rough = roughIn;
  if (bs.valid > 0.5 && isArchStuff(stuff)) {
    // Rain-streak darkening beneath window sills / ledges / cornices.
    let rainW = bs.rainStreak * ${BRICK_SURF_TUNE.rainStreakDark.toFixed(4)};
    albedo *= vec3f(1.0) - vec3f(1.06, 0.98, 0.88) * rainW;
    rough += bs.rainStreak * 0.05;
    // Subtle sidewalk/ground base damp & moss undertone (lowest ~80 cm only).
    let dampW = bs.baseDamp * ${BRICK_SURF_TUNE.baseDampDark.toFixed(4)};
    albedo *= vec3f(1.0) - vec3f(1.12, 0.88, 1.24) * dampW;
    rough -= bs.baseDamp * 0.045;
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
