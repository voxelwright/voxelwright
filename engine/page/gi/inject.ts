// Light injection into the voxel clipmap (compute WGSL) (#1603: split from gi.ts).
import { COMMON_GI_WGSL } from './sample.ts'
import { CLIPMAP_TRACE_WGSL } from './clipmap.ts'

// ── Pass 1: cs_inject_radiance ───────────────────────────────────────────────

export const INJECT_WGSL = /* wgsl */ `
override GI_DEMAND_CAP: u32 = 8192u;
${COMMON_GI_WGSL}

struct InjectParams {
  // x: cascadeIdx, yzw: cascadeDim
  cascadeDims: vec4u,
  // xyz: curOrigin, w: frameIndex
  curOriginFrame: vec4i,
  // xyz: prevOrigin, w: flags (bit0=prevValid, bit1=forceFull, bits8..15=amortizeStride)
  prevOriginFlags: vec4i,
  // xyz: srcOriginCells, w: srcVoxelCells
  srcOriginVoxel: vec4f,
  // xyz: srcSize, w: cascadeVoxelCells
  srcSizeCasVoxel: vec4f,
  // xyz: sunDir, w: bounceFeedback
  sunDirFeedback: vec4f,
  // xyz: sunIrradiance, w: maxRadiance
  sunIrrMaxRad: vec4f,
  // xyz: skyZenith, w: maxAlbedo
  skyZenithMaxAlb: vec4f,
  // xyz: skyHorizon, w: gatherTemporalAlpha
  skyHorizonAlpha: vec4f,
  // xyz: skyGround, w: gatherRays
  skyGroundRays: vec4f,
  // xyz: prevOrigin[c], w: prevValid[c]
  prevCascadeOrigins: array<vec4i, 3>,
  // x: vox0, y: vox1, z: vox2, w: sunGlow
  cascadeVoxelsGlow: vec4f,
  // World Z modulo 64, one bit per slice voxelized since our last turn.
  deferredZ: vec2u,
}

@group(0) @binding(0) var srcAlbedoTex: texture_3d<f32>;
@group(0) @binding(1) var srcEmissiveTex: texture_3d<f32>;
@group(0) @binding(2) var prevCas0: texture_3d<f32>;
@group(0) @binding(3) var prevCas1: texture_3d<f32>;
@group(0) @binding(4) var prevCas2: texture_3d<f32>;
@group(0) @binding(5) var<storage, read> facesIn: array<u32>;
@group(0) @binding(6) var cascadeOut: texture_storage_3d<rgba16float, write>;
@group(0) @binding(7) var<storage, read_write> facesOut: array<u32>;
@group(0) @binding(8) var repeatSamp: sampler;
@group(0) @binding(9) var<uniform> params: InjectParams;
// Demand worklist: GI_DEMAND_CAP packed toroidal cells per cascade, then one cell count per cascade.
@group(0) @binding(10) var<storage, read> demandList: array<u32>;

${CLIPMAP_TRACE_WGSL}

fn writeFacePair(base: u32, pair: u32, rawA: vec3f, rawB: vec3f) {
  let a = cleanRgb(rawA);
  let b = cleanRgb(rawB);
  facesOut[base + pair * 3u]      = pack2x16float(vec2f(a.r, a.g));
  facesOut[base + pair * 3u + 1u] = pack2x16float(vec2f(a.b, b.r));
  facesOut[base + pair * 3u + 2u] = pack2x16float(vec2f(b.g, b.b));
}

fn writeSixFaces(
  cascadeIdx: u32,
  tc: vec3u,
  dimU: vec3u,
  f0: vec3f,
  f1: vec3f,
  f2: vec3f,
  f3: vec3f,
  f4: vec3f,
  f5: vec3f,
) {
  let base = voxelLinearIndex(cascadeIdx, tc, dimU) * GI_FACE_WORDS;
  writeFacePair(base, 0u, f0, f1);
  writeFacePair(base, 1u, f2, f3);
  writeFacePair(base, 2u, f4, f5);
}

fn copySixFaces(cascadeIdx: u32, tc: vec3u, dimU: vec3u) {
  let base = voxelLinearIndex(cascadeIdx, tc, dimU) * GI_FACE_WORDS;
  for (var w = 0u; w < GI_FACE_WORDS; w++) {
    facesOut[base + w] = facesIn[base + w];
  }
}

struct SrcSample {
  albedo: vec3f,
  opacity: f32,
  emissive: vec3f,
  sunHint: f32,
}

fn sampleSourceVoxel(worldCenter: vec3f, casVoxel: f32) -> SrcSample {
  let srcOrigin = params.srcOriginVoxel.xyz;
  let srcVoxel = max(params.srcOriginVoxel.w, 1e-4);
  let srcSizeF = params.srcSizeCasVoxel.xyz;
  let srcSizeI = vec3i(srcSizeF);
  let ratio = casVoxel / srcVoxel;

  let scF = (worldCenter - srcOrigin) / srcVoxel;
  if (ratio <= 1.25) {
    let sc = vec3i(floor(scF));
    if (any(sc < vec3i(0)) || any(sc >= srcSizeI)) {
      return SrcSample(vec3f(0.0), 0.0, vec3f(0.0), -1.0);
    }
    let ao = textureLoad(srcAlbedoTex, sc, 0);
    let es = textureLoad(srcEmissiveTex, sc, 0);
    return SrcSample(cleanRgb(ao.rgb), clamp(ao.a, 0.0, 1.0), cleanRgb(es.rgb), es.a);
  }

  // Coarser cascade: fast AABB reject before 2x2x2 stratified footprint across source space.
  let halfSpan = 0.25 * ratio;
  if (any(scF + vec3f(halfSpan) < vec3f(0.0)) || any(scF - vec3f(halfSpan) >= srcSizeF)) {
    return SrcSample(vec3f(0.0), 0.0, vec3f(0.0), -1.0);
  }
  var sumAlb = vec3f(0.0);
  var sumEmi = vec3f(0.0);
  var sumA = 0.0;
  var maxA = 0.0;
  var hintSum = 0.0;
  var hintCount = 0.0;

  for (var dz = -1; dz <= 1; dz += 2) {
    for (var dy = -1; dy <= 1; dy += 2) {
      for (var dx = -1; dx <= 1; dx += 2) {
        let p = scF + vec3f(f32(dx), f32(dy), f32(dz)) * halfSpan;
        let sc = vec3i(floor(p));
        if (any(sc < vec3i(0)) || any(sc >= srcSizeI)) { continue; }
        let ao = textureLoad(srcAlbedoTex, sc, 0);
        let a = clamp(ao.a, 0.0, 1.0);
        if (a > 0.01) {
          let es = textureLoad(srcEmissiveTex, sc, 0);
          sumAlb += cleanRgb(ao.rgb) * a;
          sumEmi += cleanRgb(es.rgb) * a;
          sumA += a;
          maxA = max(maxA, a);
          if (es.a >= 0.0) {
            hintSum += es.a;
            hintCount += 1.0;
          }
        }
      }
    }
  }
  if (sumA <= 1e-4) {
    return SrcSample(vec3f(0.0), 0.0, vec3f(0.0), -1.0);
  }
  let invSumA = 1.0 / sumA;
  let avgHint = select(-1.0, hintSum / hintCount, hintCount > 0.0);
  return SrcSample(sumAlb * invSumA, maxA, sumEmi * invSumA, avgHint);
}

fn sourceOpacityAt(worldPos: vec3f) -> f32 {
  let srcOrigin = params.srcOriginVoxel.xyz;
  let srcVoxel = max(params.srcOriginVoxel.w, 1e-4);
  let srcSizeI = vec3i(params.srcSizeCasVoxel.xyz);
  let sc = vec3i(floor((worldPos - srcOrigin) / srcVoxel));
  if (any(sc < vec3i(0)) || any(sc >= srcSizeI)) {
    return 0.0;
  }
  return clamp(textureLoad(srcAlbedoTex, sc, 0).a, 0.0, 1.0);
}

// Exact 3D DDA direct sun shadow trace through the source voxel occupancy grid.
fn traceSourceSunVis(startWorld: vec3f, sunDir: vec3f) -> f32 {
  let srcOrigin = params.srcOriginVoxel.xyz;
  let srcVoxel = max(params.srcOriginVoxel.w, 1e-4);
  let srcSizeI = vec3i(params.srcSizeCasVoxel.xyz);

  let ro = (startWorld - srcOrigin) / srcVoxel;
  var cell = vec3i(floor(ro));
  if (any(cell < vec3i(0)) || any(cell >= srcSizeI)) {
    return 1.0;
  }

  let invRd = safeInvDir(sunDir);
  let stepDir = select(vec3i(-1), vec3i(1), sunDir >= vec3f(0.0));
  let ahead = select(vec3f(0.0), vec3f(1.0), sunDir >= vec3f(0.0));
  let axisActive = abs(sunDir) >= vec3f(1e-6);
  var sideDist = select(vec3f(1e20), (vec3f(cell) + ahead - ro) * invRd, axisActive);
  let deltaDist = select(vec3f(1e20), abs(invRd), axisActive);

  for (var s = 0u; s < 96u; s++) {
    if (any(cell < vec3i(0)) || any(cell >= srcSizeI)) {
      return 1.0;
    }
    if (textureLoad(srcAlbedoTex, cell, 0).a >= 0.5) {
      return 0.0;
    }
    if (sideDist.x <= sideDist.y && sideDist.x <= sideDist.z) {
      sideDist.x += deltaDist.x;
      cell.x += stepDir.x;
    } else if (sideDist.y <= sideDist.z) {
      sideDist.y += deltaDist.y;
      cell.y += stepDir.y;
    } else {
      sideDist.z += deltaDist.z;
      cell.z += stepDir.z;
    }
  }
  return 1.0;
}

// Writes one cascade voxel: occupancy, direct sun, emissive and multi-bounce indirect.
// doGather = true traces the hemisphere gather rays; false carries last frame's indirect forward
// with no rays (the demand grid pass: the worklist pass re-runs the cells that earned rays).
fn injectCell(w: vec3i, tc: vec3u, isNewSlab: bool, doGather: bool) {
  let cascadeIdx = params.cascadeDims.x;
  let dimU = params.cascadeDims.yzw;
  let frameIdx = u32(max(params.curOriginFrame.w, 0));
  let prevValid = (u32(params.prevOriginFlags.w) & 1u) != 0u;

  let casVoxel = params.srcSizeCasVoxel.w;
  let worldCenter = (vec3f(w) + 0.5) * casVoxel;
  let src = sampleSourceVoxel(worldCenter, casVoxel);

  if (src.opacity <= 0.001) {
    // Empty air voxels have m0.a == 0 so facesOut is never read; skip 36-byte DRAM write.
    textureStore(cascadeOut, vec3i(tc), vec4f(0.0));
    return;
  }

  var f0 = vec3f(0.0);
  var f1 = vec3f(0.0);
  var f2 = vec3f(0.0);
  var f3 = vec3f(0.0);
  var f4 = vec3f(0.0);
  var f5 = vec3f(0.0);

  let maxAlb = params.skyZenithMaxAlb.w;
  let albedo = clamp(src.albedo, vec3f(0.0), vec3f(maxAlb));
  let emissive = src.emissive;
  let sunDir = params.sunDirFeedback.xyz;
  let feedback = params.sunDirFeedback.w;
  let sunIrr = params.sunIrrMaxRad.xyz;
  let maxRad = params.sunIrrMaxRad.w;
  let skyZenith = params.skyZenithMaxAlb.xyz;
  let skyHorizon = params.skyHorizonAlpha.xyz;
  let tempAlpha = params.skyHorizonAlpha.w;
  let skyGround = params.skyGroundRays.xyz;
  let gatherCount = clamp(u32(params.skyGroundRays.w), 4u, 16u);
  let sunGlow = params.cascadeVoxelsGlow.w;
  let hasSun = max(sunIrr.r, max(sunIrr.g, sunIrr.b)) > 1e-5;

  var exposedSum = vec3f(0.0);
  var exposedCount = 0.0;
  let baseSeed = hash31(bitcast<vec3u>(w) ^ vec3u(frameIdx * 1664525u + 1013904223u));
  let temporalRot = fract(f32(frameIdx) * 0.61803398875 + baseSeed) * 2.0 * GI_PI;

  for (var f = 0u; f < 6u; f++) {
    let fNorm = faceNormalF(f);
    let neighborWorld = worldCenter + fNorm * casVoxel;
    let neighOpp = sourceOpacityAt(neighborWorld);
    if (neighOpp >= 0.5) {
      // Buried internal face between two solid voxels: zero outgoing radiance.
      continue;
    }

    // 1. Direct sunlit surface radiance.
    var directRad = vec3f(0.0);
    if (hasSun) {
      let ndotl = max(dot(fNorm, sunDir), 0.0);
      if (ndotl > 1e-4) {
        var sunVis = 1.0;
        if (src.sunHint >= 0.0) {
          sunVis = clamp(src.sunHint, 0.0, 1.0);
        } else {
          sunVis = traceSourceSunVis(neighborWorld, sunDir);
        }
        directRad = albedo * sunIrr * (ndotl * sunVis);
      }
    }

    let directPlusEmissive = directRad + emissive;

    // 2. Multi-bounce indirect radiance gathered from previous frame's 3D clipmap.
    var indirectRad = vec3f(0.0);
    if (!doGather) {
      // Carry only where last frame's voxel was solid, so its stored faces are this voxel's own.
      if (prevValid && !isNewSlab && feedback > 1e-4 && loadCascadeMip(cascadeIdx, vec3i(tc), 0).a > 0.001) {
        indirectRad = max(readFaceRad(cascadeIdx, tc, f, dimU) - directPlusEmissive, vec3f(0.0));
      }
    } else if (prevValid && !isNewSlab && feedback > 1e-4) {
      let basis = makeBasis(fNorm);
      // Start gather rays just outside the voxel's own exposed face (0.55 * casVoxel, strictly inside
      // the verified-air neighbor voxel) instead of its center (1.0 * casVoxel), so room ceilings and
      // floors do not lose 36 cm of window aperture when gathering bounce light from outdoors.
      let gatherOrigin = worldCenter + fNorm * (casVoxel * 0.55);
      var skyGather = vec3f(0.0);
      var bounceGather = vec3f(0.0);
      let invCount = 1.0 / f32(gatherCount);
      for (var r = 0u; r < 16u; r++) {
        if (r >= gatherCount) { break; }
        // Fibonacci / stratified cosine-weighted hemisphere directions rotated per voxel & frame.
        let u1 = (f32(r) + 0.5) * invCount;
        let phi = temporalRot + f32(r) * 2.39996323 + f32(f) * 1.04719755;
        let rad = sqrt(clamp(u1, 0.0, 0.999));
        let localDir = vec3f(rad * cos(phi), rad * sin(phi), sqrt(max(0.0, 1.0 - u1)));
        let rayDir = normalize(basis * localDir);
        let hit = traceClipmapDDA(
          gatherOrigin,
          rayDir,
          20u,
          dimU,
          params.prevCascadeOrigins,
          params.cascadeVoxelsGlow,
          sunDir,
          skyZenith,
          skyHorizon,
          skyGround,
          sunGlow,
        );
        if (hit.a < 0.0) {
          skyGather += hit.rgb;
        } else {
          bounceGather += hit.rgb;
        }
      }
      // Keep direct-sunlit faces and outdoor sky-bounce physically conservative (raw albedo) so
      // bright outdoor facades and street-facing recesses do not glow; apply smooth hue-preserving
      // multi-bounce compensation only to shadowed surface-to-surface bounce so 2nd/3rd indoor sun
      // bounce survives AgX's shadow toe (strictly <= maxAlb; sealed rooms stay exact 0.00000).
      let isShadowed = max(directRad.r, max(directRad.g, directRad.b)) < 1e-4;
      var bounceAlb = albedo;
      if (isShadowed) {
        let peak = max(albedo.r, max(albedo.g, albedo.b));
        if (peak > 1e-4) {
          let liftedPeak = min(min(mix(peak, pow(peak, 0.35), 0.72), peak * 1.8), maxAlb);
          bounceAlb = albedo * (liftedPeak / peak);
        }
      }
      let newIndirect = (albedo * skyGather + bounceAlb * bounceGather) * (feedback * invCount);
      let prevTotal = readFaceRad(cascadeIdx, tc, f, dimU);
      let prevIndirect = max(prevTotal - directPlusEmissive, vec3f(0.0));
      indirectRad = mix(prevIndirect, newIndirect, tempAlpha);
    }

    let finalRad = min(cleanRgb(directPlusEmissive + indirectRad), vec3f(maxRad));
    switch (f) {
      case 0u: { f0 = finalRad; }
      case 1u: { f1 = finalRad; }
      case 2u: { f2 = finalRad; }
      case 3u: { f3 = finalRad; }
      case 4u: { f4 = finalRad; }
      default: { f5 = finalRad; }
    }
    exposedSum += finalRad;
    exposedCount += 1.0;
  }

  let avgRad = select(vec3f(0.0), exposedSum / exposedCount, exposedCount > 0.0);
  // Store premultiplied radiance (.rgb = L * opacity) and opacity (.a) in mip 0.
  textureStore(cascadeOut, vec3i(tc), vec4f(min(avgRad, vec3f(maxRad)) * src.opacity, src.opacity));
  writeSixFaces(cascadeIdx, tc, dimU, f0, f1, f2, f3, f4, f5);
}

// Like voxelization, a whole group should gather or carry a Z slice together.
@compute @workgroup_size(8, 8, 1)
fn cs_inject_radiance(@builtin(global_invocation_id) gid: vec3u) {
  let cascadeIdx = params.cascadeDims.x;
  let dimU = params.cascadeDims.yzw;
  if (any(gid >= dimU)) {
    return;
  }

  let curOrigin = params.curOriginFrame.xyz;
  let frameIdx = u32(max(params.curOriginFrame.w, 0));
  let prevOrigin = params.prevOriginFlags.xyz;
  let flags = u32(params.prevOriginFlags.w);
  let prevValid = (flags & 1u) != 0u;
  let forceFull = (flags & 2u) != 0u;
  let demandOn = (flags & 4u) != 0u;
  let amortizeStride = max((flags >> 8u) & 0xffu, 1u);

  let w = curOrigin + vec3i(gid);
  let tc = toroidalCoord(w, dimU);
  let dimI = vec3i(dimU);

  // Detect whether this world voxel just entered the toroidal clipmap window on camera movement.
  let isNewSlab = !prevValid || any(w < prevOrigin) || any(w >= prevOrigin + dimI);

  // Incremental amortization: existing slabs not selected this frame preserve previous radiance.
  if (!forceFull && !isNewSlab && amortizeStride > 1u) {
    let sliceIdx = u32(bitcast<u32>(w.z) + frameIdx) % amortizeStride;
    let z = bitcast<u32>(w.z) & 63u;
    let deferred = (params.deferredZ[z >> 5u] & (1u << (z & 31u))) != 0u;
    if (sliceIdx != 0u && !deferred) {
      let prevIso = loadCascadeMip(cascadeIdx, vec3i(tc), 0);
      textureStore(cascadeOut, vec3i(tc), prevIso);
      // Air has no face data to carry, just as in injectCell.
      if (prevIso.a > 0.0) { copySixFaces(cascadeIdx, tc, dimU); }
      return;
    }
  }

  injectCell(w, tc, isNewSlab, !demandOn);
}

// Demand worklist pass: a fixed GI_DEMAND_CAP / 64 workgroups per cascade (no indirect dispatch);
// lanes past this frame's cell count return at once.
@compute @workgroup_size(64)
fn cs_inject_worklist(@builtin(global_invocation_id) gid: vec3u) {
  let cascadeIdx = params.cascadeDims.x;
  let dimU = params.cascadeDims.yzw;
  if (gid.x >= demandList[3u * GI_DEMAND_CAP + cascadeIdx]) {
    return;
  }
  let cellBits = demandList[cascadeIdx * GI_DEMAND_CAP + gid.x];
  let tc = vec3u(cellBits & 1023u, (cellBits >> 10u) & 1023u, (cellBits >> 20u) & 1023u);
  let curOrigin = params.curOriginFrame.xyz;
  let wrapMask = dimU - vec3u(1u);
  let w = curOrigin + vec3i((tc - toroidalCoord(curOrigin, dimU)) & wrapMask);
  injectCell(w, tc, false, true);
}
`
