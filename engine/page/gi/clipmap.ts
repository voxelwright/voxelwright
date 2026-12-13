// The clipmap cone and DDA trace WGSL shared by the GI passes (#1603: split from gi.ts).
import { COMMON_GI_WGSL } from './sample.ts'

// Helper WGSL functions for reading from the 3 cascades + 6-face directional radiance storage buffer.
// Expects bindings: `prevCas0`, `prevCas1`, `prevCas2`, `facesIn`, `repeatSamp`.
export const CLIPMAP_TRACE_WGSL = /* wgsl */ `
fn readFaceRad(cascadeIdx: u32, tc: vec3u, faceIdx: u32, dimU: vec3u) -> vec3f {
  let base = voxelLinearIndex(cascadeIdx, tc, dimU) * GI_FACE_WORDS + (faceIdx >> 1u) * 3u;
  if ((faceIdx & 1u) == 0u) {
    let rg = unpack2x16float(facesIn[base]);
    let b0 = unpack2x16float(facesIn[base + 1u]);
    return cleanRgb(vec3f(rg.x, rg.y, b0.x));
  }
  let b1 = unpack2x16float(facesIn[base + 1u]);
  let gb = unpack2x16float(facesIn[base + 2u]);
  return cleanRgb(vec3f(b1.y, gb.x, gb.y));
}

fn readDirectionalBlend(cascadeIdx: u32, tc: vec3u, rayDir: vec3f, dimU: vec3u) -> vec3f {
  let w = rayDir * rayDir;
  let wSum = max(w.x + w.y + w.z, 1e-5);
  let fx = select(0u, 1u, rayDir.x > 0.0);
  let fy = select(2u, 3u, rayDir.y > 0.0);
  let fz = select(4u, 5u, rayDir.z > 0.0);
  let rx = readFaceRad(cascadeIdx, tc, fx, dimU);
  let ry = readFaceRad(cascadeIdx, tc, fy, dimU);
  let rz = readFaceRad(cascadeIdx, tc, fz, dimU);
  return (rx * w.x + ry * w.y + rz * w.z) / wSum;
}

fn loadCascadeMip(cascadeIdx: u32, coord: vec3i, mip: i32) -> vec4f {
  if (cascadeIdx == 0u) {
    return textureLoad(prevCas0, coord, mip);
  }
  if (cascadeIdx == 1u) {
    return textureLoad(prevCas1, coord, mip);
  }
  return textureLoad(prevCas2, coord, mip);
}

fn sampleCascadeLod(cascadeIdx: u32, uvw: vec3f, lod: f32) -> vec4f {
  if (cascadeIdx == 0u) {
    return textureSampleLevel(prevCas0, repeatSamp, uvw, lod);
  }
  if (cascadeIdx == 1u) {
    return textureSampleLevel(prevCas1, repeatSamp, uvw, lod);
  }
  return textureSampleLevel(prevCas2, repeatSamp, uvw, lod);
}

fn cascadeUvw(worldPos: vec3f, origin: vec3i, voxelCells: f32, dimF: vec3f, dimU: vec3u) -> vec3f {
  let rel = worldPos / voxelCells - vec3f(origin);
  let wrapOff = vec3f(bitcast<vec3u>(origin) & (dimU - vec3u(1u)));
  return (rel + wrapOff) / dimF;
}

// Hierarchical 3-cascade DDA ray trace with mip-2 (4x4x4) and mip-1 (2x2x2) empty-space skipping.
// On hit, returns exact 6-face directional radiance (zero thin-wall light leaking) and hit distance in .a.
// On miss (escaped Cascade 2), returns sky radiance and .a = -1.0.
fn traceClipmapDDA(
  ro: vec3f,
  rd: vec3f,
  maxSteps: u32,
  dimU: vec3u,
  origins: array<vec4i, 3>,
  voxels: vec4f,
  sunDir: vec3f,
  skyZenith: vec3f,
  skyHorizon: vec3f,
  skyGround: vec3f,
  sunGlow: f32,
) -> vec4f {
  let invRd = safeInvDir(rd);
  let stepSign = select(vec3i(-1), vec3i(1), rd >= vec3f(0.0));
  let ahead = select(vec3f(0.0), vec3f(1.0), rd >= vec3f(0.0));
  let dimI = vec3i(dimU);
  let voxSizes = array<f32, 3>(voxels.x, voxels.y, voxels.z);

  var t = 0.0;
  var curC = 0u;
  var entryFace = dominantFace(-rd);
  var totalSteps = 0u;

  for (var iter = 0u; iter < 64u; iter++) {
    if (totalSteps >= maxSteps || curC >= 3u) {
      break;
    }
    let orig = origins[curC];
    if (orig.w == 0) {
      curC += 1u;
      continue;
    }
    let s = voxSizes[curC];
    // March relative to the active cascade origin (#397, #407): at San Francisco coordinates
    // (x ~ 516,000, z ~ 664,000 cells) an absolute f32 is 0.0625 cells apart, so the 0.002 * s
    // push past a -x/-z face rounded back onto the face and stalled rays until their step budget
    // ran out. Subtracting orig * s (exact in f32) keeps pC inside [0, dim * s) everywhere.
    let roC = ro - vec3f(orig.xyz) * s;
    let pC = roC + rd * t;
    let rel = vec3i(floor(pC / s));
    // Stay 1 voxel inside the outer toroidal wrap seam before handing off to the coarser cascade.
    if (any(rel < vec3i(1)) || any(rel >= dimI - vec3i(1))) {
      curC += 1u;
      continue;
    }
    let v = orig.xyz + rel;

    let tc = toroidalCoord(v, dimU);
    var skipSize = 1;

    // Hierarchical empty-space skipping: check mip-2 (4x4x4), then mip-1 (2x2x2), then mip-0 (1x1x1).
    let m2 = loadCascadeMip(curC, vec3i(tc >> vec3u(2u)), 2);
    if (m2.a <= 0.001) {
      skipSize = 4;
    } else {
      let m1 = loadCascadeMip(curC, vec3i(tc >> vec3u(1u)), 1);
      if (m1.a <= 0.001) {
        skipSize = 2;
      } else {
        let m0 = loadCascadeMip(curC, vec3i(tc), 0);
        if (m0.a >= 0.5) {
          let rad = readFaceRad(curC, tc, entryFace, dimU);
          return vec4f(rad, t);
        }
      }
    }

    // Advance ray to the exit plane of the skipped 1x1x1, 2x2x2, or 4x4x4 block in cascade-local cells.
    let mask = ~(skipSize - 1);
    let blockMinRel = (v & vec3i(mask)) - orig.xyz;
    let exitBoundaryC = (vec3f(blockMinRel) + ahead * f32(skipSize)) * s;
    let rawExit = (exitBoundaryC - roC) * invRd;
    let tExit = select(vec3f(1e20), rawExit, abs(rd) >= vec3f(1e-6));

    var tNext = tExit.x;
    var nextFace = select(0u, 1u, stepSign.x > 0);
    if (tExit.y < tNext) {
      tNext = tExit.y;
      nextFace = select(2u, 3u, stepSign.y > 0);
    }
    if (tExit.z < tNext) {
      tNext = tExit.z;
      nextFace = select(4u, 5u, stepSign.z > 0);
    }

    t = max(tNext, t) + s * 0.002;
    entryFace = nextFace;
    totalSteps += 1u;
  }

  let sky = evalSky(rd, sunDir, skyZenith, skyHorizon, skyGround, sunGlow);
  return vec4f(sky, -1.0);
}

// 5-cone diffuse Voxel Cone Tracing across all 3 cascades + mip levels (mode = 1).
fn traceSingleCone(
  ro: vec3f,
  dir: vec3f,
  tanHalfAngle: f32,
  dimU: vec3u,
  origins: array<vec4i, 3>,
  voxels: vec4f,
  sunDir: vec3f,
  skyZenith: vec3f,
  skyHorizon: vec3f,
  skyGround: vec3f,
  sunGlow: f32,
) -> vec4f {
  let dimF = vec3f(dimU);
  let dimI = vec3i(dimU);
  let voxSizes = array<f32, 3>(voxels.x, voxels.y, voxels.z);
  let s0 = voxSizes[0];

  var t = s0 * 0.75;
  var accRgb = vec3f(0.0);
  var accA = 0.0;

  for (var stepIdx = 0u; stepIdx < 18u; stepIdx++) {
    if (accA >= 0.96) {
      break;
    }
    let p = ro + dir * t;
    let diam = max(s0, 2.0 * t * tanHalfAngle);

    // Choose finest cascade whose safe interior bounds hold p and whose mip-2 covers diam.
    var chosenC = 3u;
    for (var c = 0u; c < 3u; c++) {
      let orig = origins[c];
      if (orig.w == 0) { continue; }
      let s = voxSizes[c];
      if (diam > s * 5.0 && c < 2u) { continue; }
      let rel = p / s - vec3f(orig.xyz);
      if (all(rel >= vec3f(1.5)) && all(rel <= dimF - vec3f(1.5))) {
        chosenC = c;
        break;
      }
    }
    if (chosenC >= 3u) {
      break;
    }

    let s = voxSizes[chosenC];
    let lod = clamp(log2(max(1.0, diam / s)), 0.0, 2.0);
    let stepLen = max(diam * 0.55, s * 0.75);

    var tapRgb = vec3f(0.0);
    var tapA = 0.0;

    if (lod < 0.65) {
      let v = vec3i(floor(p / s));
      let relI = v - origins[chosenC].xyz;
      if (all(relI >= vec3i(0)) && all(relI < dimI)) {
        let tc = toroidalCoord(v, dimU);
        let m0 = loadCascadeMip(chosenC, vec3i(tc), 0);
        if (m0.a > 0.01) {
          let dirRad = readDirectionalBlend(chosenC, tc, dir, dimU);
          tapA = m0.a;
          tapRgb = dirRad * tapA;
        }
      }
    } else {
      let uvw = cascadeUvw(p, origins[chosenC].xyz, s, dimF, dimU);
      let mipTap = sampleCascadeLod(chosenC, uvw, lod);
      tapRgb = cleanRgb(mipTap.rgb);
      tapA = clamp(mipTap.a, 0.0, 1.0);
    }

    if (tapA > 1e-4) {
      let weight = clamp(stepLen / max(diam, s), 0.35, 1.0);
      let corrA = 1.0 - pow(max(0.0, 1.0 - tapA), weight);
      let corrRgb = tapRgb * (corrA / max(tapA, 1e-4));
      accRgb += (1.0 - accA) * corrRgb;
      accA += (1.0 - accA) * corrA;
    }

    t += stepLen;
  }

  let skyVis = clamp(1.0 - accA, 0.0, 1.0);
  if (skyVis > 1e-4) {
    accRgb += skyVis * evalSky(dir, sunDir, skyZenith, skyHorizon, skyGround, sunGlow);
  }
  return vec4f(cleanRgb(accRgb), skyVis);
}
`
/** Shared clipmap DDA + cone trace WGSL used by both inject and screen-space GI trace passes (exported for GPU tests). */
export const GI_CLIPMAP_DDA_WGSL = `${COMMON_GI_WGSL}\n${CLIPMAP_TRACE_WGSL}`
