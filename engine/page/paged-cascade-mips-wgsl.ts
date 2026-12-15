// Deterministic WGSL compute + fragment-lookup shaders for Phase 5 (#1767):
// Plane 3 GPU-downsampled 6-face anisotropic color/opacity (Crassin et al., PG/CGF 2011),
// SGGX / Toksvig normal-variance roughness broadening (Heitz et al., SIGGRAPH 2015),
// and emissive-energy + correlated recess contrast preservation across cascades L1..L5.
//
// Zero runtime-interpolated numbers so WebKit/Dawn cache keys remain 100% deterministic (#1610).
// Baseline WebGPU only: atomic-free coherent compute -> fragment handoff inside `world.poolBuffer`.

import { pagedWgsl } from './paged-bricks-wgsl.ts'

/** Shared hash, tag, pack/unpack, and Pass 2 fragment lookup WGSL for DirectionalBrickMip records. */
export function directionalMipLookupWgsl(pool: string): string {
  return /* wgsl */ `
const DIR_MIP_STRIDE: u32 = 8u;
const DIR_MIP_VALID: u32 = 0x80000000u;

struct DirectionalMipSample {
  valid: bool,
  albedo: vec3f,
  opacity: f32,
  emissive: f32,
  emissiveTint: vec3f,
  sggxRough: f32,
  sggxConc: f32,
  recessContrast: f32,
}

fn dirMipSlot(brickAddr: u32, level: u32, slotMask: u32) -> u32 {
  var h = (brickAddr * 2654435761u) ^ (level * 0x9e3779b9u);
  h = (h ^ (h >> 16u)) * 0x45d9f3bu;
  h = h ^ (h >> 16u);
  return h & slotMask;
}

fn dirMipTag(brickAddr: u32, level: u32) -> u32 {
  return DIR_MIP_VALID | ((level & 7u) << 28u) | (brickAddr & 0x0fffffffu);
}

fn dirMipDecode565(rgb: u32) -> vec3f {
  let srgb = vec3f(
    f32((rgb >> 11u) & 31u) * (1.0 / 31.0),
    f32((rgb >> 5u) & 63u) * (1.0 / 63.0),
    f32(rgb & 31u) * (1.0 / 31.0),
  );
  return pow(srgb, vec3f(2.2));
}

// Samples the 6-face anisotropic directional mip record for a coarse brick (level >= 1).
// Blends smoothly across the 3 dominant faces matching surface normal \`n\` (no roof-to-wall bleed).
fn sampleDirectionalMip(brickAddr: u32, level: u32, n: vec3f, mipBase: u32, slotMask: u32) -> DirectionalMipSample {
  var out: DirectionalMipSample;
  out.valid = false;
  out.albedo = vec3f(0.0);
  out.opacity = 1.0;
  out.emissive = 0.0;
  out.emissiveTint = vec3f(0.0);
  out.sggxRough = 0.85;
  out.sggxConc = 1.0;
  out.recessContrast = 0.0;
  if (slotMask == 0u || brickAddr == 0u || level == 0u || level > 5u) {
    return out;
  }
  let slot = dirMipSlot(brickAddr, level, slotMask);
  let base = mipBase + slot * DIR_MIP_STRIDE;
  let tag = ${pool}[base];
  if (tag != dirMipTag(brickAddr, level)) {
    return out;
  }
  // Face order: 0=+X, 1=-X, 2=+Y, 3=-Y, 4=+Z, 5=-Z.
  let wAbs = abs(n);
  let wSum = max(wAbs.x + wAbs.y + wAbs.z, 1e-4);
  let weights = wAbs / wSum;
  let fx = select(1u, 0u, n.x >= 0.0);
  let fy = select(3u, 2u, n.y >= 0.0);
  let fz = select(5u, 4u, n.z >= 0.0);

  let wx = ${pool}[base + 1u + fx];
  let wy = ${pool}[base + 1u + fy];
  let wz = ${pool}[base + 1u + fz];

  let opX = f32((wx >> 16u) & 255u) * (1.0 / 255.0);
  let opY = f32((wy >> 16u) & 255u) * (1.0 / 255.0);
  let opZ = f32((wz >> 16u) & 255u) * (1.0 / 255.0);

  let cX = dirMipDecode565(wx & 65535u);
  let cY = dirMipDecode565(wy & 65535u);
  let cZ = dirMipDecode565(wz & 65535u);

  let eX = f32((wx >> 24u) & 255u) * (4.0 / 255.0);
  let eY = f32((wy >> 24u) & 255u) * (4.0 / 255.0);
  let eZ = f32((wz >> 24u) & 255u) * (4.0 / 255.0);

  // Premultiplied-alpha-weighted directional blend so low-opacity orthogonal faces never bleed dark edges.
  let aW = weights * vec3f(max(opX, 0.001), max(opY, 0.001), max(opZ, 0.001));
  let aSum = max(aW.x + aW.y + aW.z, 1e-4);
  let w7 = ${pool}[base + 7u];

  out.valid = true;
  out.albedo = (cX * aW.x + cY * aW.y + cZ * aW.z) / aSum;
  out.opacity = clamp(opX * weights.x + opY * weights.y + opZ * weights.z, 0.0, 1.0);
  out.emissive = eX * weights.x + eY * weights.y + eZ * weights.z;
  out.emissiveTint = dirMipDecode565(w7 & 65535u);
  out.sggxRough = clamp(0.045 + f32((w7 >> 16u) & 255u) * (0.955 / 255.0), 0.045, 1.0);
  out.sggxConc = f32((w7 >> 24u) & 15u) * (1.0 / 15.0);
  out.recessContrast = f32((w7 >> 28u) & 15u) * (1.0 / 15.0);
  return out;
}
`
}

/**
 * Compute shader `cs_build_directional_mips`:
 * Dispatched with workgroups `(sectorCount, 64, 1)` at `@workgroup_size(64, 1, 1)` (one thread per brick).
 * Computes 6-face anisotropic color/opacity, SGGX normal-variance roughness, undiluted emissive
 * chromaticity & energy preservation, and correlated recess contrast for every occupied brick in
 * each dirty coarse sector (L1..L5), using hierarchical 2x2x2 child filtering whenever the L-1
 * child sector is resident and falling back cleanly to 4x4x4 intra-brick integration otherwise.
 */
export const PAGED_CASCADE_MIPS_WGSL = /* wgsl */ `
const UNIFORM: u32 = 0x80000000u;
const UNREADY: u32 = 0x80000000u;
const TABLES_OFF: u32 = 260u;
const DIR_MIP_STRIDE: u32 = 8u;
const DIR_MIP_VALID: u32 = 0x80000000u;

struct CascadeMipParams {
  sectorCount: u32,
  mipBase: u32,
  slotMask: u32,
  workOffset: u32,
}

struct CascadeSectorJob {
  root: u32,
  level: u32,
  pad0: u32,
  pad1: u32,
  childRoots0: vec4u,
  childRoots1: vec4u,
}

@group(0) @binding(0) var<uniform> params: CascadeMipParams;
@group(0) @binding(1) var<storage, read_write> pool: array<u32>;
@group(0) @binding(2) var<storage, read> jobs: array<CascadeSectorJob>;

${pagedWgsl('pool')}

fn mipHasBit(lo: u32, hi: u32, bit: u32) -> bool {
  return ((select(lo, hi, bit >= 32u) >> (bit & 31u)) & 1u) != 0u;
}

fn mipBitRank(lo: u32, hi: u32, bit: u32) -> u32 {
  let mask = (1u << (bit & 31u)) - 1u;
  if (bit >= 32u) {
    return countOneBits(lo) + countOneBits(hi & mask);
  }
  return countOneBits(lo & mask);
}

fn mipXyzOf(i: u32) -> vec3u {
  return vec3u(i & 3u, (i >> 4u) & 3u, (i >> 2u) & 3u);
}

fn mipBitOf(x: u32, y: u32, z: u32) -> u32 {
  return (x & 3u) + 4u * (z & 3u) + 16u * (y & 3u);
}

fn mipSlot(brickAddr: u32, level: u32, slotMask: u32) -> u32 {
  var h = (brickAddr * 2654435761u) ^ (level * 0x9e3779b9u);
  h = (h ^ (h >> 16u)) * 0x45d9f3bu;
  h = h ^ (h >> 16u);
  return h & slotMask;
}

fn mipTag(brickAddr: u32, level: u32) -> u32 {
  return DIR_MIP_VALID | ((level & 7u) << 28u) | (brickAddr & 0x0fffffffu);
}

fn packRgb565Linear(lin: vec3f) -> u32 {
  let s = pow(clamp(lin, vec3f(0.0), vec3f(1.0)), vec3f(1.0 / 2.2));
  let r5 = u32(clamp(round(s.r * 31.0), 0.0, 31.0));
  let g6 = u32(clamp(round(s.g * 63.0), 0.0, 63.0));
  let b5 = u32(clamp(round(s.b * 31.0), 0.0, 31.0));
  return (r5 << 11u) | (g6 << 5u) | b5;
}

fn decodeRgb565LinearMip(rgb: u32) -> vec3f {
  let s = vec3f(
    f32((rgb >> 11u) & 31u) * (1.0 / 31.0),
    f32((rgb >> 5u) & 63u) * (1.0 / 63.0),
    f32(rgb & 31u) * (1.0 / 31.0),
  );
  return pow(s, vec3f(2.2));
}

fn mipPackFace(albedoLin: vec3f, opacity: f32, emissive: f32) -> u32 {
  let rgb = packRgb565Linear(albedoLin);
  let op8 = u32(clamp(round(opacity * 255.0), 0.0, 255.0));
  let em8 = u32(clamp(round((emissive / 4.0) * 255.0), 0.0, 255.0));
  return rgb | (op8 << 16u) | (em8 << 24u);
}

fn sggxBroadenRoughness(baseRough: f32, normalConc: f32) -> f32 {
  let r = clamp(baseRough, 0.045, 1.0);
  let r2 = r * r;
  let r4 = r2 * r2;
  let conc = clamp(normalConc, 0.0, 1.0);
  let variance = max(0.0, 1.0 - conc * conc);
  // SGGX / Toksvig slope-variance broadening in GGX alpha^2 = r^4 space:
  // flat glass (conc = 1) keeps exact r; stepped cornices/foliage broaden smoothly, killing shimmer.
  let eff4 = clamp(r4 + 0.35 * variance, 0.045 * 0.045 * 0.045 * 0.045, 1.0);
  return clamp(pow(eff4, 0.25), 0.045, 1.0);
}

struct BrickMipData {
  valid: bool,
  faceCol: array<vec3f, 6>,
  faceOp: array<f32, 6>,
  faceEmi: array<f32, 6>,
  emissiveTint: vec3f,
  emissiveEnergy: f32,
  sggxRough: f32,
  sggxConc: f32,
  recessContrast: f32,
}

fn emptyBrickMip() -> BrickMipData {
  var d: BrickMipData;
  d.valid = false;
  for (var f = 0u; f < 6u; f++) {
    d.faceCol[f] = vec3f(0.0);
    d.faceOp[f] = 0.0;
    d.faceEmi[f] = 0.0;
  }
  d.emissiveTint = vec3f(0.0);
  d.emissiveEnergy = 0.0;
  d.sggxRough = 0.85;
  d.sggxConc = 1.0;
  d.recessContrast = 0.0;
  return d;
}

fn loadCachedBrickMip(brickAddr: u32, level: u32) -> BrickMipData {
  var d = emptyBrickMip();
  if (params.slotMask == 0u || brickAddr == 0u || level == 0u || level > 5u) {
    return d;
  }
  let slot = mipSlot(brickAddr, level, params.slotMask);
  let base = params.mipBase + slot * DIR_MIP_STRIDE;
  if (pool[base] != mipTag(brickAddr, level)) {
    return d;
  }
  d.valid = true;
  var maxE = 0.0;
  for (var f = 0u; f < 6u; f++) {
    let w = pool[base + 1u + f];
    d.faceCol[f] = decodeRgb565LinearMip(w & 65535u);
    d.faceOp[f] = f32((w >> 16u) & 255u) * (1.0 / 255.0);
    d.faceEmi[f] = f32((w >> 24u) & 255u) * (4.0 / 255.0);
    maxE = max(maxE, d.faceEmi[f]);
  }
  let w7 = pool[base + 7u];
  d.emissiveTint = decodeRgb565LinearMip(w7 & 65535u);
  d.emissiveEnergy = maxE;
  d.sggxRough = clamp(0.045 + f32((w7 >> 16u) & 255u) * (0.955 / 255.0), 0.045, 1.0);
  d.sggxConc = f32((w7 >> 24u) & 15u) * (1.0 / 15.0);
  d.recessContrast = f32((w7 >> 28u) & 15u) * (1.0 / 15.0);
  return d;
}

fn voxelAlpha(attr: u32) -> f32 {
  let trans = ((attr >> 31u) & 1u) != 0u;
  let mat = (attr >> 16u) & 15u;
  if (trans || mat == 11u || mat == 5u) {
    return 0.45;
  }
  if (mat == 13u) {
    return 0.80;
  }
  return 1.0;
}

// Integrates one 4x4x4 brick directly into 6-face anisotropic color/opacity, SGGX roughness,
// emissive chromaticity/energy preservation, and correlated recess contrast.
fn integrateBrick4x4x4(brickAddr: u32) -> BrickMipData {
  var d = emptyBrickMip();
  let occLo = pool[brickAddr + 0u];
  let occHi = pool[brickAddr + 1u];
  if ((occLo | occHi) == 0u) {
    return d;
  }
  d.valid = true;

  // 1. Directional 6-face front-to-back column integration (16 columns per face, Crassin 2011).
  // Face order: 0=+X (march x=3->0), 1=-X (x=0->3), 2=+Y (y=3->0), 3=-Y (y=0->3), 4=+Z (z=3->0), 5=-Z (z=0->3).
  for (var f = 0u; f < 6u; f++) {
    var sumCol = vec3f(0.0);
    var sumOp = 0.0;
    var sumEmi = 0.0;
    var maxEmi = 0.0;
    var emiCols = 0.0;
    for (var v = 0u; v < 4u; v++) {
      for (var u = 0u; u < 4u; u++) {
        var colAcc = vec3f(0.0);
        var opAcc = 0.0;
        var emiAcc = 0.0;
        for (var step = 0u; step < 4u; step++) {
          var vx = 0u;
          var vy = 0u;
          var vz = 0u;
          switch (f) {
            case 0u: { vx = 3u - step; vy = v; vz = u; }
            case 1u: { vx = step;      vy = v; vz = u; }
            case 2u: { vx = u; vy = 3u - step; vz = v; }
            case 3u: { vx = u; vy = step;      vz = v; }
            case 4u: { vx = u; vy = v; vz = 3u - step; }
            default: { vx = u; vy = v; vz = step;      }
          }
          let bit = mipBitOf(vx, vy, vz);
          if (!mipHasBit(occLo, occHi, bit)) {
            continue;
          }
          let attr = pagedAttr(brickAddr, bit);
          let a = voxelAlpha(attr);
          let rem = 1.0 - opAcc;
          let w = rem * a;
          let cLin = decodeRgb565LinearMip(attr & 65535u);
          let eVal = f32((attr >> 27u) & 7u) * (4.0 / 7.0);
          colAcc += cLin * w;
          opAcc += w;
          emiAcc += eVal * rem;
          if (opAcc >= 0.999) {
            break;
          }
        }
        sumCol += colAcc;
        sumOp += opAcc;
        sumEmi += emiAcc;
        if (emiAcc > 0.01) {
          maxEmi = max(maxEmi, emiAcc);
          emiCols += 1.0;
        }
      }
    }
    let avgOp = sumOp * (1.0 / 16.0);
    // Normalize by sumOp (premultiplied-alpha recovery) so air columns never cause dark-edge bleed.
    d.faceCol[f] = select(vec3f(0.0), sumCol / max(sumOp, 1e-5), sumOp > 1e-5);
    d.faceOp[f] = clamp(avgOp, 0.0, 1.0);
    let meanEmi = sumEmi * (1.0 / 16.0);
    let fracEmi = emiCols * (1.0 / 16.0);
    // Sub-pixel emissive energy preservation: keeps distant windows & neon signs vivid without diluting to grey.
    d.faceEmi[f] = select(0.0, clamp(mix(meanEmi, maxEmi * sqrt(fracEmi), 0.72), 0.0, 4.0), emiCols > 0.0);
  }

  // 2. SGGX diagonal microflake covariance (Heitz 2015), base roughness, undiluted emissive chromaticity & recess contrast.
  var axisArea = vec3f(0.0);
  var roughSum = 0.0;
  var solidCount = 0.0;
  var recessCount = 0.0;
  var emiColorSum = vec3f(0.0);
  var emiWeightSum = 0.0;

  for (var half = 0u; half < 2u; half++) {
    var rem = select(occLo, occHi, half == 1u);
    while (rem != 0u) {
      let b32 = countTrailingZeros(rem);
      rem &= rem - 1u;
      let bit = b32 + half * 32u;
      let p = mipXyzOf(bit);
      let attr = pagedAttr(brickAddr, bit);
      solidCount += 1.0;
      roughSum += pagedRoughness(attr);

      let eVal = f32((attr >> 27u) & 7u) * (4.0 / 7.0);
      if (eVal > 0.01) {
        let eCol = decodeRgb565LinearMip(attr & 65535u);
        emiColorSum += eCol * eVal;
        emiWeightSum += eVal;
      }

      // Check 6 intra-brick transitions (zero extra memory reads; clamp at brick edges so continuous walls
      // don't hallucinate border caps, and sum symmetric axis exposure so 1-voxel-thin glass stays planar).
      let openPX = (p.x < 3u) && !mipHasBit(occLo, occHi, mipBitOf(p.x + 1u, p.y, p.z));
      let openNX = (p.x > 0u) && !mipHasBit(occLo, occHi, mipBitOf(p.x - 1u, p.y, p.z));
      let openPY = (p.y < 3u) && !mipHasBit(occLo, occHi, mipBitOf(p.x, p.y + 1u, p.z));
      let openNY = (p.y > 0u) && !mipHasBit(occLo, occHi, mipBitOf(p.x, p.y - 1u, p.z));
      let openPZ = (p.z < 3u) && !mipHasBit(occLo, occHi, mipBitOf(p.x, p.y, p.z + 1u));
      let openNZ = (p.z > 0u) && !mipHasBit(occLo, occHi, mipBitOf(p.x, p.y, p.z - 1u));

      axisArea += vec3f(
        f32(openPX) + f32(openNX),
        f32(openPY) + f32(openNY),
        f32(openPZ) + f32(openNZ),
      );
      let openCount = u32(openPX) + u32(openNX) + u32(openPY) + u32(openNY) + u32(openPZ) + u32(openNZ);
      if (openCount >= 1u && openCount <= 2u && (p.x == 1u || p.x == 2u || p.z == 1u || p.z == 2u)) {
        recessCount += 1.0;
      }
    }
  }

  let baseRough = roughSum / max(solidCount, 1.0);
  let totalAxis = axisArea.x + axisArea.y + axisArea.z;
  let domFrac = max(axisArea.x, max(axisArea.y, axisArea.z)) / max(totalAxis, 1.0);
  // SGGX anisotropy: 1.0 when all exposed faces lie on one axis (planar wall/roof/glass),
  // 0.0 when equally distributed across X/Y/Z (isotropic mullions/checkerboard/foliage).
  let conc = select(1.0, clamp((3.0 * domFrac - 1.0) * 0.5, 0.0, 1.0), totalAxis > 0.0);
  d.sggxConc = conc;
  d.sggxRough = sggxBroadenRoughness(baseRough, conc);
  d.emissiveTint = select(vec3f(0.0), emiColorSum / max(emiWeightSum, 1e-5), emiWeightSum > 1e-5);
  d.emissiveEnergy = emiWeightSum / max(solidCount, 1.0);
  let fillFrac = solidCount * (1.0 / 64.0);
  // Correlated recess contrast peaks on partially hollow architectural facades (window bays/reveals), 0 on solid walls.
  d.recessContrast = clamp((recessCount / max(solidCount, 1.0)) * (1.0 - fillFrac * 0.65) * 1.6, 0.0, 1.0);
  return d;
}

// Crassin et al. (2011) hierarchical 2x2x2 directional mip combiner + monotonic SGGX + emissive preservation.
// Child indexing: cIdx = cx + 2*cz + 4*cy, where cx, cy, cz in {0, 1}.
fn combineOctantMips(children: array<BrickMipData, 8>) -> BrickMipData {
  var out = emptyBrickMip();
  var validCount = 0.0;
  var baseRoughSum = 0.0;
  var concSum = 0.0;
  var recessSum = 0.0;
  var emiTintSum = vec3f(0.0);
  var emiWeightSum = 0.0;

  for (var i = 0u; i < 8u; i++) {
    if (!children[i].valid) { continue; }
    validCount += 1.0;
    baseRoughSum += children[i].sggxRough;
    concSum += children[i].sggxConc;
    recessSum += children[i].recessContrast;
    var cMaxE = 0.0;
    for (var f = 0u; f < 6u; f++) { cMaxE = max(cMaxE, children[i].faceEmi[f]); }
    if (cMaxE > 0.01) {
      emiTintSum += children[i].emissiveTint * cMaxE;
      emiWeightSum += cMaxE;
    }
  }
  if (validCount < 0.5) {
    return out;
  }
  out.valid = true;

  // Front-to-back directional pairing along each of the 6 cardinal axes (4 transverse pairs per face).
  for (var f = 0u; f < 6u; f++) {
    var sumCol = vec3f(0.0);
    var sumOp = 0.0;
    var sumEmi = 0.0;
    var maxEmi = 0.0;
    var emiPairs = 0.0;
    for (var v = 0u; v < 2u; v++) {
      for (var u = 0u; u < 2u; u++) {
        var frontIdx = 0u;
        var backIdx = 0u;
        switch (f) {
          case 0u: { frontIdx = 1u + 2u * u + 4u * v; backIdx = 0u + 2u * u + 4u * v; } // +X: x=1 front, x=0 back
          case 1u: { frontIdx = 0u + 2u * u + 4u * v; backIdx = 1u + 2u * u + 4u * v; } // -X: x=0 front, x=1 back
          case 2u: { frontIdx = u + 2u * v + 4u;      backIdx = u + 2u * v;           } // +Y: y=1 front, y=0 back
          case 3u: { frontIdx = u + 2u * v;           backIdx = u + 2u * v + 4u;      } // -Y: y=0 front, y=1 back
          case 4u: { frontIdx = u + 2u + 4u * v;      backIdx = u + 4u * v;           } // +Z: z=1 front, z=0 back
          default: { frontIdx = u + 4u * v;           backIdx = u + 2u + 4u * v;      } // -Z: z=0 front, z=1 back
        }
        let cf = children[frontIdx];
        let cb = children[backIdx];
        let af = select(0.0, cf.faceOp[f], cf.valid);
        let ab = select(0.0, cb.faceOp[f], cb.valid);
        let pairOp = af + (1.0 - af) * ab;
        let pairCol = select(
          vec3f(0.0),
          (cf.faceCol[f] * af + (1.0 - af) * cb.faceCol[f] * ab) / max(pairOp, 1e-5),
          pairOp > 1e-5,
        );
        let ef = select(0.0, cf.faceEmi[f], cf.valid);
        let eb = select(0.0, cb.faceEmi[f], cb.valid);
        let pairEmi = ef + (1.0 - af) * eb;
        sumCol += pairCol * pairOp;
        sumOp += pairOp;
        sumEmi += pairEmi;
        if (pairEmi > 0.01) {
          maxEmi = max(maxEmi, pairEmi);
          emiPairs += 1.0;
        }
      }
    }
    out.faceCol[f] = select(vec3f(0.0), sumCol / max(sumOp, 1e-5), sumOp > 1e-5);
    out.faceOp[f] = clamp(sumOp * 0.25, 0.0, 1.0);
    let meanE = sumEmi * 0.25;
    let fracE = emiPairs * 0.25;
    out.faceEmi[f] = select(0.0, clamp(mix(meanE, maxEmi * sqrt(fracE), 0.72), 0.0, 4.0), emiPairs > 0.0);
  }

  let avgRough = baseRoughSum / validCount;
  // Geometric occupancy variance across the 8 octants slightly lowers normal concentration at coarser LODs,
  // while completely full flat walls (validCount == 8, avgConc == 1) preserve concentration.
  let fillRatio = validCount * 0.125;
  let concDecay = mix(0.82, 1.0, fillRatio);
  let avgConc = clamp((concSum / validCount) * concDecay, 0.0, 1.0);
  out.sggxConc = avgConc;
  out.sggxRough = max(avgRough, sggxBroadenRoughness(avgRough, avgConc));
  out.emissiveTint = select(vec3f(0.0), emiTintSum / max(emiWeightSum, 1e-5), emiWeightSum > 1e-5);
  out.emissiveEnergy = emiWeightSum / validCount;
  out.recessContrast = clamp((recessSum / validCount) + (1.0 - fillRatio) * 0.25, 0.0, 1.0);
  return out;
}

fn getJobChildRoot(c0: vec4u, c1: vec4u, octant: u32) -> u32 {
  switch (octant) {
    case 0u: { return c0.x; }
    case 1u: { return c0.y; }
    case 2u: { return c0.z; }
    case 3u: { return c0.w; }
    case 4u: { return c1.x; }
    case 5u: { return c1.y; }
    case 6u: { return c1.z; }
    default: { return c1.w; }
  }
}

fn resolveBrickInSector(secRoot: u32, brickCoord: vec3u) -> u32 {
  if (secRoot == 0u || secRoot == UNREADY || (secRoot & UNIFORM) != 0u) {
    return 0u;
  }
  let cm = brickCoord >> vec3u(2u);
  let mBit = mipBitOf(cm.x, cm.y, cm.z);
  let rLo = pool[secRoot + 0u];
  let rHi = pool[secRoot + 1u];
  if (!mipHasBit(rLo, rHi, mBit)) {
    return 0u;
  }
  let midNode = secRoot + (pool[secRoot + 2u] & 0xfffffu) + 4u * mipBitRank(rLo, rHi, mBit);
  let mLo = pool[midNode + 0u];
  let mHi = pool[midNode + 1u];
  let cb = brickCoord & vec3u(3u);
  let bBit = mipBitOf(cb.x, cb.y, cb.z);
  if (!mipHasBit(mLo, mHi, bBit)) {
    return 0u;
  }
  let tbl = pool[secRoot + TABLES_OFF + mBit];
  return pool[tbl + mipBitRank(mLo, mHi, bBit)];
}

fn writeDirectionalMip(brickAddr: u32, level: u32, d: BrickMipData) {
  let slot = mipSlot(brickAddr, level, params.slotMask);
  let base = params.mipBase + slot * DIR_MIP_STRIDE;
  for (var f = 0u; f < 6u; f++) {
    pool[base + 1u + f] = mipPackFace(d.faceCol[f], d.faceOp[f], d.faceEmi[f]);
  }
  let emiRgb = packRgb565Linear(d.emissiveTint);
  let rough8 = u32(clamp(round(((d.sggxRough - 0.045) / 0.955) * 255.0), 0.0, 255.0));
  let conc4 = u32(clamp(round(d.sggxConc * 15.0), 0.0, 15.0));
  let rec4 = u32(clamp(round(d.recessContrast * 15.0), 0.0, 15.0));
  pool[base + 7u] = emiRgb | (rough8 << 16u) | (conc4 << 24u) | (rec4 << 28u);
  pool[base + 0u] = mipTag(brickAddr, level);
}

@compute @workgroup_size(64, 1, 1)
fn cs_build_directional_mips(
  @builtin(workgroup_id) wg: vec3u,
  @builtin(local_invocation_id) lid: vec3u,
) {
  let jobIdx = params.workOffset + wg.x;
  if (jobIdx >= params.workOffset + params.sectorCount || params.slotMask == 0u) {
    return;
  }
  let job = jobs[jobIdx];
  let secRoot = job.root;
  let level = job.level;
  if (secRoot == 0u || secRoot == UNREADY || (secRoot & UNIFORM) != 0u || level == 0u || level > 5u) {
    return;
  }
  let m = wg.y;
  let b = lid.x;
  let rLo = pool[secRoot + 0u];
  let rHi = pool[secRoot + 1u];
  if (!mipHasBit(rLo, rHi, m)) {
    return;
  }
  let midNode = secRoot + (pool[secRoot + 2u] & 0xfffffu) + 4u * mipBitRank(rLo, rHi, m);
  let mLo = pool[midNode + 0u];
  let mHi = pool[midNode + 1u];
  if (!mipHasBit(mLo, mHi, b)) {
    return;
  }
  let tbl = pool[secRoot + TABLES_OFF + m];
  let brickAddr = pool[tbl + mipBitRank(mLo, mHi, b)];
  if (brickAddr == 0u) {
    return;
  }

  let mXyz = mipXyzOf(m);
  let octant = (mXyz.x >> 1u) + 2u * (mXyz.z >> 1u) + 4u * (mXyz.y >> 1u);
  let childRoot = getJobChildRoot(job.childRoots0, job.childRoots1, octant);

  var result: BrickMipData;
  if (childRoot != 0u && childRoot != UNREADY && (childRoot & UNIFORM) == 0u) {
    let bXyz = mipXyzOf(b);
    let pBrick = (mXyz & vec3u(1u)) * 4u + bXyz;
    let cBase = pBrick * 2u;
    var children: array<BrickMipData, 8>;
    var anyChild = false;
    for (var cy = 0u; cy < 2u; cy++) {
      for (var cz = 0u; cz < 2u; cz++) {
        for (var cx = 0u; cx < 2u; cx++) {
          let cIdx = cx + 2u * cz + 4u * cy;
          let cAddr = resolveBrickInSector(childRoot, cBase + vec3u(cx, cy, cz));
          if (cAddr != 0u) {
            var cm = emptyBrickMip();
            if (level >= 2u) {
              cm = loadCachedBrickMip(cAddr, level - 1u);
            }
            if (!cm.valid) {
              cm = integrateBrick4x4x4(cAddr);
            }
            children[cIdx] = cm;
            anyChild = anyChild || cm.valid;
          } else {
            children[cIdx] = emptyBrickMip();
          }
        }
      }
    }
    if (anyChild) {
      result = combineOctantMips(children);
    } else {
      result = integrateBrick4x4x4(brickAddr);
    }
  } else {
    result = integrateBrick4x4x4(brickAddr);
  }

  if (result.valid) {
    writeDirectionalMip(brickAddr, level, result);
  }
}
`
