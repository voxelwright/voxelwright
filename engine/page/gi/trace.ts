// The per-pixel half-resolution GI trace (compute WGSL) (#1603: split from gi.ts).
import { COMMON_GI_WGSL } from './sample.ts'
import { CLIPMAP_TRACE_WGSL } from './clipmap.ts'

// ── Pass 3: cs_trace_gi ──────────────────────────────────────────────────────

export const TRACE_WGSL = /* wgsl */ `
${COMMON_GI_WGSL}

struct TraceParams {
  // xy: active renderSize, zw: 1 / renderSize
  renderInfo: vec4f,
  // xy: allocated input size, zw: 1 / allocSize
  allocInfo: vec4f,
  // xyz: camera eye (cells), w: nearDist (cells)
  camEyeNear: vec4f,
  // xyz: camera forward, w: farDist (cells)
  camFwdFar: vec4f,
  // xyz: camera right, w: tanHalf
  camRightTan: vec4f,
  // xyz: camera up, w: aspect
  camUpAspect: vec4f,
  // xyz: cascadeDim, w: frameIndex
  cascadeDimFrame: vec4u,
  // x: mode (0=stochastic, 1=5-cone VCT), y: spp (1..2), z: maxSteps, w: normalEncoding
  traceFlags: vec4u,
  // xyz: cascade origin, w: valid
  cascadeOrigins: array<vec4i, 3>,
  // x: vox0, y: vox1, z: vox2, w: maxRayDist
  cascadeVoxels: vec4f,
  // xyz: skyZenith, w: sunGlow
  skyZenithGlow: vec4f,
  // xyz: skyHorizon, w: indirectScale
  skyHorizonScale: vec4f,
  // xyz: skyGround, w: pad
  skyGroundPad: vec4f,
  // xyz: sunDir, w: pad
  sunDirPad: vec4f,
}

@group(0) @binding(0) var depthTex: texture_2d<f32>;
@group(0) @binding(1) var normalTex: texture_2d<f32>;
@group(0) @binding(2) var prevCas0: texture_3d<f32>;
@group(0) @binding(3) var prevCas1: texture_3d<f32>;
@group(0) @binding(4) var prevCas2: texture_3d<f32>;
@group(0) @binding(5) var<storage, read> facesIn: array<u32>;
@group(0) @binding(6) var rawGiOut: texture_storage_2d<rgba16float, write>;
@group(0) @binding(7) var repeatSamp: sampler;
@group(0) @binding(8) var<uniform> params: TraceParams;

${CLIPMAP_TRACE_WGSL}

fn decodeNormal(raw: vec3f, encoding: u32) -> vec3f {
  let n = select(raw, raw * 2.0 - 1.0, encoding != 0u);
  let l2 = dot(n, n);
  if (l2 < 1e-4) {
    return vec3f(0.0);
  }
  return n * inverseSqrt(l2);
}

@compute @workgroup_size(8, 8)
fn cs_trace_gi(@builtin(global_invocation_id) gid: vec3u) {
  let renderSizeI = vec2i(params.renderInfo.xy);
  let px = vec2i(gid.xy);
  if (px.x >= renderSizeI.x || px.y >= renderSizeI.y) {
    return;
  }

  let depth = textureLoad(depthTex, px, 0).x;
  let n = decodeNormal(textureLoad(normalTex, px, 0).xyz, params.traceFlags.w);
  if (depth <= 1e-7 || dot(n, n) < 0.25) {
    textureStore(rawGiOut, px, vec4f(0.0, 0.0, 0.0, 1.0));
    return;
  }

  // Reconstruct world-space position (in cells) matching gpu.ts viewProjection & march.ts.
  let uv = (vec2f(px) + 0.5) * params.renderInfo.zw;
  let sx = (uv.x * 2.0 - 1.0) * params.camRightTan.w * params.camUpAspect.w;
  let sy = (1.0 - uv.y * 2.0) * params.camRightTan.w;
  let rayStep = params.camFwdFar.xyz + params.camRightTan.xyz * sx + params.camUpAspect.xyz * sy;
  let linZ = linearDepth(depth, params.camEyeNear.w, params.camFwdFar.w);
  let worldPos = params.camEyeNear.xyz + rayStep * linZ;

  let dimU = params.cascadeDimFrame.xyz;
  let frameIdx = params.cascadeDimFrame.w;
  let mode = params.traceFlags.x;
  let spp = clamp(params.traceFlags.y, 1u, 2u);
  let maxSteps = clamp(params.traceFlags.z, 8u, 64u);
  let vox0 = params.cascadeVoxels.x;
  let maxRayDist = max(params.cascadeVoxels.w, 1.0);
  let sunDir = params.sunDirPad.xyz;
  let skyZenith = params.skyZenithGlow.xyz;
  let sunGlow = params.skyZenithGlow.w;
  let skyHorizon = params.skyHorizonScale.xyz;
  let indScale = params.skyHorizonScale.w;
  let skyGround = params.skyGroundPad.xyz;

  // Offset cleanly into the adjacent air voxel along the surface normal to avoid self-intersection.
  // Pick the active cascade (0, 1, or 2) whose safe interior holds worldPos + n * 0.52 * s so both
  // near-field (Cascade 0) and mid-field recesses (~35 m, Cascade 1) escape their own coarse voxel:
  //   - If c0 = worldPos + n * 0.52 * activeVox is STILL inside the surface's own voxel
  //     (sameCell == true — e.g. grazing interior walls, far ceiling corners, or recessed alcoves),
  //     try normal-clearing candidates past our own voxel's front face before nearest-face / view escape.
  //   - If c0 already stepped across a narrow gap into a DIFFERENT opposing wall voxel (!sameCell —
  //     e.g. a narrow bay-window reveal facing an adjacent building, or a back-wall corner inside a
  //     perpendicular wall's dilated voxel), never step further along +n; use view-biased escape
  //     first, then nearest-tangent-face escape (<= 0.56 * activeVox, strictly exiting the half-voxel
  //     c0 is already in so it can never punch through a 1-voxel wall).
  // Sealed interior rooms (whose c0 is already interior air) keep 0.00000 light leak.
  let toEye = params.camEyeNear.xyz - worldPos;
  let toEyeLen = length(toEye);
  let V = select(n, toEye / max(toEyeLen, 1e-4), toEyeLen > 1e-4);
  let maxDistV = max(toEyeLen - 0.5, 0.0);
  let voxSizes = array<f32, 3>(params.cascadeVoxels.x, params.cascadeVoxels.y, params.cascadeVoxels.z);
  let dimI = vec3i(dimU);
  // Start 1 fine cell (0.125 * vox0 = 10 cm) off the surface so floor rays in normal-height rooms
  // do not jump 42 cm toward the ceiling when already in Cascade-0 air, while still clearing depth
  // quantization and letting the solid-voxel escape below step out cleanly when inside a solid cell.
  var startPos = worldPos + n * (vox0 * 0.125);
  var startC = 3u;
  for (var ciC = 0u; ciC < 3u; ciC++) {
    let origC = params.cascadeOrigins[ciC];
    if (origC.w == 0) { continue; }
    let sC = voxSizes[ciC];
    let relTest = vec3i(floor(startPos / sC)) - origC.xyz;
    if (all(relTest >= vec3i(1)) && all(relTest < dimI - vec3i(1))) {
      startC = ciC;
      break;
    }
  }
  if (startC < 3u) {
    let activeVox = voxSizes[startC];
    let origA = params.cascadeOrigins[startC];
    let activeOrigin = vec3f(origA.xyz) * activeVox;
    let surfCell = vec3i(floor((worldPos - n * (vox0 * 0.05) - activeOrigin) / activeVox));
    let c0Cell = vec3i(floor((startPos - activeOrigin) / activeVox));
    let v0 = origA.xyz + c0Cell;
    if (loadCascadeMip(startC, vec3i(toroidalCoord(v0, dimU)), 0).a >= 0.5) {
      let sameCell = all(c0Cell == surfCell);
      let blendSum = n + V * 1.2;
      let dBlend = select(V, normalize(blendSum), dot(blendSum, blendSum) > 1e-4);
      let an = abs(n);
      // Exact face-clearing step along +n past our own solid voxel's front face (avoids overshooting
      // 3.3 m in Cascade 1 while clearing grazing 80 cm Cascade-0 walls cleanly).
      let fC0 = (startPos - activeOrigin) / activeVox - vec3f(c0Cell);
      var fN = fC0.z;
      var nDom = n.z;
      if (an.x >= an.y && an.x >= an.z) {
        fN = fC0.x; nDom = n.x;
      } else if (an.y >= an.z) {
        fN = fC0.y; nDom = n.y;
      }
      let distN = select(fN + 0.06, 1.06 - fN, nDom > 0.0) * activeVox;
      let nClearPos = startPos + n * distN;
      let basePos = select(startPos, nClearPos, sameCell);
      let baseCell = vec3i(floor((basePos - activeOrigin) / activeVox));
      let fBase = (basePos - activeOrigin) / activeVox - vec3f(baseCell);
      var axA = vec3f(1.0, 0.0, 0.0);
      var axB = vec3f(0.0, 1.0, 0.0);
      var fA = fBase.x;
      var fB = fBase.y;
      if (an.x >= an.y && an.x >= an.z) {
        axA = vec3f(0.0, 1.0, 0.0); fA = fBase.y;
        axB = vec3f(0.0, 0.0, 1.0); fB = fBase.z;
      } else if (an.y >= an.z) {
        axA = vec3f(1.0, 0.0, 0.0); fA = fBase.x;
        axB = vec3f(0.0, 0.0, 1.0); fB = fBase.z;
      }
      // On axes where the camera strongly sees one side (|dot(V, ax)| > 0.35, e.g. back wall seen from +Z),
      // step strictly toward the camera side (never behind a wall). On grazing axes (<= 0.35, e.g. X at a
      // side-wall corner), step across the nearest voxel face (<= 0.56 * activeVox, never crossing a wall).
      let vA = dot(V, axA);
      let dirA = select(select(1.0, -1.0, fA < 0.5), select(-1.0, 1.0, vA > 0.0), abs(vA) > 0.35);
      let distA = select(fA + 0.06, 1.06 - fA, dirA > 0.0) * activeVox;
      let vB = dot(V, axB);
      let dirB = select(select(1.0, -1.0, fB < 0.5), select(-1.0, 1.0, vB > 0.0), abs(vB) > 0.35);
      let distB = select(fB + 0.06, 1.06 - fB, dirB > 0.0) * activeVox;
      let stepNear = select(axB * (dirB * distB), axA * (dirA * distA), distA <= distB);
      let stepFar = select(axA * (dirA * distA), axB * (dirB * distB), distA <= distB);
      let stepBoth = stepNear + stepFar;
      var escaped = false;
      if (sameCell) {
        let sameCands = array<vec3f, 9>(
          nClearPos,
          nClearPos + V * min(activeVox * 0.30, maxDistV),
          nClearPos + stepNear,
          nClearPos + stepFar,
          nClearPos + stepBoth,
          worldPos + dBlend * min(activeVox * 0.65, maxDistV),
          worldPos + V * min(activeVox * 0.75, maxDistV),
          worldPos + V * min(activeVox * 1.35, maxDistV),
          worldPos + V * min(activeVox * 1.95, maxDistV),
        );
        for (var ci = 0u; ci < 9u; ci++) {
          let candPos = sameCands[ci];
          if (dot(candPos - worldPos, n) <= 0.0) { continue; }
          let relCand = vec3i(floor((candPos - activeOrigin) / activeVox));
          if (any(relCand < vec3i(1)) || any(relCand >= dimI - vec3i(1))) { continue; }
          let vCand = origA.xyz + relCand;
          if (loadCascadeMip(startC, vec3i(toroidalCoord(vCand, dimU)), 0).a < 0.5) {
            startPos = candPos;
            escaped = true;
            break;
          }
        }
        if (!escaped) {
          startPos = sameCands[6];
        }
      } else {
        let diffCands = array<vec3f, 7>(
          worldPos + dBlend * min(activeVox * 0.55, maxDistV),
          worldPos + V * min(activeVox * 0.75, maxDistV),
          startPos + stepNear,
          startPos + stepFar,
          startPos + stepBoth,
          worldPos + V * min(activeVox * 1.35, maxDistV),
          worldPos + V * min(activeVox * 1.95, maxDistV),
        );
        for (var ci = 0u; ci < 7u; ci++) {
          let candPos = diffCands[ci];
          if (dot(candPos - worldPos, n) <= 0.0) { continue; }
          let relCand = vec3i(floor((candPos - activeOrigin) / activeVox));
          if (any(relCand < vec3i(1)) || any(relCand >= dimI - vec3i(1))) { continue; }
          let vCand = origA.xyz + relCand;
          if (loadCascadeMip(startC, vec3i(toroidalCoord(vCand, dimU)), 0).a < 0.5) {
            startPos = candPos;
            escaped = true;
            break;
          }
        }
        if (!escaped) {
          startPos = diffCands[1];
        }
      }
    }
    // On vertical walls, clear two Cascade-0 voxel traps while keeping sealed rooms, overhangs, and tall
    // opposing alley walls intact:
    //   1. Oblique vertical walls slicing diagonally across axis-aligned Cascade voxels suffer periodic
    //      sawtooth self-occlusion bands every activeVox / min(|nx|, |nz|): clear past the staircase
    //      envelope along +n when candFront is open street air strictly in front of the camera plane.
    //   2. At a sloped sidewalk, curb, or recessed garage base, startPos itself can sit in Cascade-0 air
    //      while the voxel directly ahead along +n (candFront) is a protruding 1-voxel solid lip (and +Y
    //      right at the wall may also be a projecting sill), trapping hemisphere rays behind its dark back
    //      face. When candFront is solid and V.y > -0.25, step 1 voxel above that lip (candUpFront) ONLY
    //      if candUpFront is open air — so tall opposing alley walls stay blocked and sealed rooms (where
    //      candFront is air, and +1 voxel in Y cannot skip a 1-voxel roof) keep 0.00000 light leak.
    let anRot = abs(n);
    if (anRot.y < 0.5) {
      let isOblique = min(anRot.x, anRot.z) > 0.04;
      let clearN = select(activeVox * 1.125, activeVox * (anRot.x + anRot.y + anRot.z + 0.08), isOblique);
      if (clearN < dot(toEye, n) - 0.5 && dot(startPos - worldPos, n) < clearN) {
        let baseY = max(worldPos.y, startPos.y);
        let candFront = vec3f(worldPos.x + n.x * clearN, baseY, worldPos.z + n.z * clearN);
        let relFront = vec3i(floor((candFront - activeOrigin) / activeVox));
        if (all(relFront >= vec3i(1)) && all(relFront < dimI - vec3i(1))) {
          let frontSolid = loadCascadeMip(startC, vec3i(toroidalCoord(origA.xyz + relFront, dimU)), 0).a >= 0.5;
          if (!frontSolid) {
            if (isOblique) {
              startPos = candFront;
            }
          } else if (V.y > -0.25) {
            let candUpFront = candFront + vec3f(0.0, activeVox, 0.0);
            let relUpFront = vec3i(floor((candUpFront - activeOrigin) / activeVox));
            if (all(relUpFront >= vec3i(1)) && all(relUpFront < dimI - vec3i(1))) {
              if (loadCascadeMip(startC, vec3i(toroidalCoord(origA.xyz + relUpFront, dimU)), 0).a < 0.5) {
                startPos = candUpFront;
              }
            }
          }
        }
      }
    }
  }
  let basis = makeBasis(n);

  if (mode == 1u) {
    // Mode 1: 5-cone diffuse Voxel Cone Tracing (1 axial cone + 4 cones at 60 deg off normal).
    let baseAngle = ign(vec2f(px)) * (0.5 * GI_PI);
    let tan30 = 0.57735027;
    var accCol = vec3f(0.0);
    var accSky = 0.0;

    let c0 = traceSingleCone(
      startPos, n, tan30, dimU, params.cascadeOrigins, params.cascadeVoxels,
      sunDir, skyZenith, skyHorizon, skyGround, sunGlow,
    );
    accCol += c0.rgb * 0.28;
    accSky += c0.a * 0.28;

    let sin60 = 0.86602540;
    let cos60 = 0.5;
    for (var k = 0u; k < 4u; k++) {
      let phi = baseAngle + f32(k) * (0.5 * GI_PI);
      let cDir = normalize(basis * vec3f(sin60 * cos(phi), sin60 * sin(phi), cos60));
      let ck = traceSingleCone(
        startPos, cDir, tan30, dimU, params.cascadeOrigins, params.cascadeVoxels,
        sunDir, skyZenith, skyHorizon, skyGround, sunGlow,
      );
      accCol += ck.rgb * 0.18;
      accSky += ck.a * 0.18;
    }
    textureStore(rawGiOut, px, vec4f(cleanRgb(accCol * indScale), clamp(accSky, 0.0, 1.0)));
    return;
  }

  // Mode 0: Stochastic 1-spp (or 2-spp) cosine-weighted hemisphere bounce via R2 + IGN blue noise.
  let pxF = vec2f(px);
  let blue = ign(pxF + vec2f(f32(frameIdx & 63u) * 5.588238, f32((frameIdx >> 6u) & 63u) * 3.719283));
  let r2Shift = vec2f(
    fract(f32(frameIdx) * 0.7548776662),
    fract(f32(frameIdx) * 0.5698402910),
  );
  let blue2 = ign(pxF.yx + vec2f(17.13, 31.47));

  var sumCol = vec3f(0.0);
  var sumMetric = 0.0;

  for (var s = 0u; s < 2u; s++) {
    if (s >= spp) { break; }
    let sOff = f32(s) * 0.5;
    let u1 = fract(blue + r2Shift.x + sOff);
    let u2 = fract(blue2 + r2Shift.y + sOff * 0.75487766);

    let phi = 2.0 * GI_PI * u1;
    let rad = sqrt(clamp(u2, 0.0, 0.9995));
    let localDir = vec3f(rad * cos(phi), rad * sin(phi), sqrt(max(0.0, 1.0 - u2)));
    let rd = normalize(basis * localDir);

    let hit = traceClipmapDDA(
      startPos,
      rd,
      maxSteps,
      dimU,
      params.cascadeOrigins,
      params.cascadeVoxels,
      sunDir,
      skyZenith,
      skyHorizon,
      skyGround,
      sunGlow,
    );
    sumCol += hit.rgb;
    let metric = select(clamp(hit.a / maxRayDist, 0.0, 0.99), 1.0, hit.a < 0.0);
    sumMetric += metric;
  }

  let invSpp = 1.0 / f32(spp);
  textureStore(rawGiOut, px, vec4f(cleanRgb(sumCol * (invSpp * indScale)), sumMetric * invSpp));
}
`
