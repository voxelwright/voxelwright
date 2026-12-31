// Mip building and the temporal and a-trous filters of the GI result (compute WGSL) (#1603: split from gi.ts).
import { COMMON_GI_WGSL } from './sample.ts'

// ── Pass 2: cs_mip_radiance ──────────────────────────────────────────────────

export const MIP_WGSL = /* wgsl */ `
struct MipParams {
  dstDims: vec4u,
  srcDims: vec4u,
}

@group(0) @binding(0) var srcMip: texture_3d<f32>;
@group(0) @binding(1) var dstMip: texture_storage_3d<rgba16float, write>;
@group(0) @binding(2) var<uniform> params: MipParams;

fn loadMipTap(p: vec3i) -> vec4f {
  let v = textureLoad(srcMip, p, 0);
  let a = clamp(v.a, 0.0, 1.0);
  let rgb = select(vec3f(0.0), v.rgb, v.rgb >= vec3f(0.0));
  return vec4f(min(rgb, vec3f(65000.0)), a);
}

@compute @workgroup_size(4, 4, 4)
fn cs_mip_radiance(@builtin(global_invocation_id) gid: vec3u) {
  let dst = params.dstDims.xyz;
  if (any(gid >= dst)) {
    return;
  }

  let base = vec3i(gid * 2u);
  let srcMax = vec3i(params.srcDims.xyz) - vec3i(1);

  let t0 = loadMipTap(min(base + vec3i(0, 0, 0), srcMax));
  let a0 = t0.a; var sumRgb = t0.rgb; var sumA = a0;
  let t1 = loadMipTap(min(base + vec3i(1, 0, 0), srcMax));
  let a1 = t1.a; sumRgb += t1.rgb; sumA += a1;
  let t2 = loadMipTap(min(base + vec3i(0, 1, 0), srcMax));
  let a2 = t2.a; sumRgb += t2.rgb; sumA += a2;
  let t3 = loadMipTap(min(base + vec3i(1, 1, 0), srcMax));
  let a3 = t3.a; sumRgb += t3.rgb; sumA += a3;
  let t4 = loadMipTap(min(base + vec3i(0, 0, 1), srcMax));
  let a4 = t4.a; sumRgb += t4.rgb; sumA += a4;
  let t5 = loadMipTap(min(base + vec3i(1, 0, 1), srcMax));
  let a5 = t5.a; sumRgb += t5.rgb; sumA += a5;
  let t6 = loadMipTap(min(base + vec3i(0, 1, 1), srcMax));
  let a6 = t6.a; sumRgb += t6.rgb; sumA += a6;
  let t7 = loadMipTap(min(base + vec3i(1, 1, 1), srcMax));
  let a7 = t7.a; sumRgb += t7.rgb; sumA += a7;

  if (sumA <= 1e-5) {
    textureStore(dstMip, vec3i(gid), vec4f(0.0));
    return;
  }

  // Directional-average volumetric opacity (preserves thin-wall blocking without darkening color).
  let aX = 0.25 * (
    (a0 + a1 - a0 * a1) +
    (a2 + a3 - a2 * a3) +
    (a4 + a5 - a4 * a5) +
    (a6 + a7 - a6 * a7)
  );
  let aY = 0.25 * (
    (a0 + a2 - a0 * a2) +
    (a1 + a3 - a1 * a3) +
    (a4 + a6 - a4 * a6) +
    (a5 + a7 - a5 * a7)
  );
  let aZ = 0.25 * (
    (a0 + a4 - a0 * a4) +
    (a1 + a5 - a1 * a5) +
    (a2 + a6 - a2 * a6) +
    (a3 + a7 - a3 * a7)
  );
  let mipA = clamp((aX + aY + aZ) * (1.0 / 3.0), 0.0, 1.0);
  let avgSurfaceL = sumRgb / sumA;
  textureStore(dstMip, vec3i(gid), vec4f(min(avgSurfaceL * mipA, vec3f(65000.0)), mipA));
}
`
// ── One surface or two ───────────────────────────────────────────────────────

/**
 * How far a neighbour (or last frame's sample) lies off the plane of this pixel's surface, in cells, against how far
 * it may (#2837). Depth alone cannot tell on ground seen at a slant: 60 m down a street one pixel of the half-size
 * picture is 10 % of the depth, so every neighbour looked like another surface and the noise of one ray was never
 * averaged. Nor can the voxel's own plane: the ground of level 1 climbs in steps of 20 cm, each its own plane.
 * A ledge lower than half a percent of its distance (30 cm at 60 m) is one surface to the bounced light.
 */
const PLANE_GAP_WGSL = /* wgsl */ `
const PLANE_GAP = 0.005;
fn planeGap(n: vec3f, rayP: vec3f, zP: f32, rayQ: vec3f, zQ: f32) -> f32 {
  return abs(dot(n, rayQ) * zQ - dot(n, rayP) * zP);
}
`

// ── Pass 4a: cs_svgf_temporal ────────────────────────────────────────────────

export const TEMPORAL_WGSL = /* wgsl */ `
${COMMON_GI_WGSL}
${PLANE_GAP_WGSL}

struct TemporalParams {
  // xy: active renderSize, zw: 1 / renderSize
  renderInfo: vec4f,
  // xy: previous frame active renderSize, zw: 1 / prevRenderSize
  prevRenderInfo: vec4f,
  // x: nearDist, y: farDist, z: normalEncoding, w: resetFlag (1 = reset)
  camProj: vec4f,
  // x: maxHistory, y: minAlpha, z: depthRelThresh (0.05), w: normalDotThresh (0.85)
  svgfCfg: vec4f,
  // The camera now and last frame's motion, for the depth a surface point is expected to have had (#407):
  // xyz: forward, w: tanHalf
  curFwdTan: vec4f,
  // xyz: right, w: aspect
  curRightAspect: vec4f,
  // xyz: up, w: pad
  curUp: vec4f,
  // xyz: last frame's forward, w: pad
  prevFwd: vec4f,
  // xyz: this frame's eye minus last frame's (cells, worked out in f64), w: pad
  eyeDelta: vec4f,
}

@group(0) @binding(0) var rawGiTex: texture_2d<f32>;
@group(0) @binding(1) var depthTex: texture_2d<f32>;
@group(0) @binding(2) var normalTex: texture_2d<f32>;
@group(0) @binding(3) var velTex: texture_2d<f32>;
@group(0) @binding(4) var histGiIn: texture_2d<f32>;
@group(0) @binding(5) var histMomIn: texture_2d<f32>;
@group(0) @binding(6) var prevGeomIn: texture_2d<f32>;
@group(0) @binding(7) var histGiOut: texture_storage_2d<rgba16float, write>;
@group(0) @binding(8) var histMomOut: texture_storage_2d<rgba16float, write>;
@group(0) @binding(9) var prevGeomOut: texture_storage_2d<rgba16float, write>;
@group(0) @binding(10) var<uniform> params: TemporalParams;
@group(0) @binding(11) var surfTagIn: texture_2d<f32>;
@group(0) @binding(12) var prevSurfTagIn: texture_2d<f32>;
@group(0) @binding(13) var surfTagOut: texture_storage_2d<rgba8unorm, write>;

fn decodeSurfTagNorm(val: f32) -> u32 {
  return u32(floor(clamp(val, 0.0, 1.0) * 255.0 + 0.5));
}

fn decodeNorm(raw: vec3f, encoding: f32) -> vec3f {
  let n = select(raw, raw * 2.0 - 1.0, encoding > 0.5);
  let l2 = dot(n, n);
  if (l2 < 1e-4) {
    return vec3f(0.0);
  }
  return n * inverseSqrt(l2);
}

// The ray of a picture position (in pixels of this pass), one unit long along the camera's forward.
fn rayOf(at: vec2f) -> vec3f {
  let uv = at * params.renderInfo.zw;
  return params.curFwdTan.xyz
    + params.curRightAspect.xyz * ((uv.x * 2.0 - 1.0) * params.curFwdTan.w * params.curRightAspect.w)
    + params.curUp.xyz * ((1.0 - uv.y * 2.0) * params.curFwdTan.w);
}

@compute @workgroup_size(8, 8)
fn cs_svgf_temporal(@builtin(global_invocation_id) gid: vec3u) {
  let renderSizeF = params.renderInfo.xy;
  let renderSizeI = vec2i(renderSizeF);
  let px = vec2i(gid.xy);
  if (px.x >= renderSizeI.x || px.y >= renderSizeI.y) {
    return;
  }

  let nearDist = params.camProj.x;
  let farDist = params.camProj.y;
  let normEnc = params.camProj.z;
  let resetFlag = params.camProj.w > 0.5;

  let curDepth = textureLoad(depthTex, px, 0).x;
  let curN = decodeNorm(textureLoad(normalTex, px, 0).xyz, normEnc);
  let curZ = linearDepth(curDepth, nearDist, farDist);
  let curZClamped = min(curZ, GI_F16_MAX);
  let surfTagLim = max(vec2i(textureDimensions(surfTagIn, 0)) - vec2i(1), vec2i(0));
  let curTag = decodeSurfTagNorm(textureLoad(surfTagIn, min(px, surfTagLim), 0).a);

  // Store current frame geometry and voxel plane tag for next frame's disocclusion test.
  textureStore(prevGeomOut, px, vec4f(curN, curZClamped));

  if (curDepth <= 1e-7 || dot(curN, curN) < 0.25) {
    textureStore(histGiOut, px, vec4f(0.0));
    textureStore(histMomOut, px, vec4f(0.0));
    textureStore(surfTagOut, px, vec4f(0.0));
    return;
  }
  textureStore(surfTagOut, px, vec4f(f32(curTag) / 255.0, 0.0, 0.0, 1.0));

  let curGi = cleanRgb(textureLoad(rawGiTex, px, 0).rgb);
  let curLum = giLuma(curGi);

  let maxHistory = params.svgfCfg.x;
  let minAlpha = params.svgfCfg.y;
  let depthRelThresh = params.svgfCfg.z;
  let normalDotThresh = params.svgfCfg.w;

  let rayP = rayOf(vec2f(px) + 0.5);
  let gapMax = PLANE_GAP * curZClamped + 1e-4;

  var outGi = curGi;
  var m1 = curLum;
  var m2 = curLum * curLum;
  var histLen = 1.0;

  // Bilateral 2x2 temporal reprojection matching taa.ts velocity convention (prevUV = curUV + vel).
  if (!resetFlag && params.prevRenderInfo.x > 0.5 && params.prevRenderInfo.y > 0.5) {
    let curUV = (vec2f(px) + 0.5) * params.renderInfo.zw;
    let velRaw = textureLoad(velTex, px, 0).xy;
    let velFinite = all(velRaw >= vec2f(-100.0)) && all(velRaw <= vec2f(100.0));
    let vel = select(vec2f(0.0), velRaw, velFinite);
    let prevUV = curUV + vel;
    let prevPoint = rayP * curZ + params.eyeDelta.xyz;
    let expectedPrevZ = min(dot(prevPoint, params.prevFwd.xyz), GI_F16_MAX);
    let prevRay = prevPoint / max(expectedPrevZ, 1e-3);

    if (all(prevUV >= vec2f(0.0)) && all(prevUV < vec2f(1.0))) {
      let prevSizeF = params.prevRenderInfo.xy;
      let prevSizeI = vec2i(prevSizeF);
      let prevPos = prevUV * prevSizeF - 0.5;
      let baseI = vec2i(floor(prevPos));
      let frac = clamp(prevPos - vec2f(baseI), vec2f(0.0), vec2f(1.0));

      var sumGi = vec3f(0.0);
      var sumMom = vec3f(0.0);
      var sumW = 0.0;

      for (var i = 0u; i < 4u; i++) {
        let tc = baseI + vec2i(i32(i & 1u), i32((i >> 1u) & 1u));
        if (tc.x < 0 || tc.y < 0 || tc.x >= prevSizeI.x || tc.y >= prevSizeI.y) {
          continue;
        }
        let prevGeom = textureLoad(prevGeomIn, tc, 0);
        let prevN = prevGeom.xyz;
        let prevZ = prevGeom.w;
        if (dot(prevN, prevN) < 0.25) {
          continue;
        }
        // The tap's own ray last frame: as far from the point's as the two are apart in the picture.
        let tapRay = prevRay + rayOf(vec2f(tc) + 0.5) - rayOf(prevPos + 0.5);
        let gap = planeGap(curN, prevRay, expectedPrevZ, tapRay, prevZ);
        let prevTag = decodeSurfTagNorm(textureLoad(prevSurfTagIn, tc, 0).r);
        if (curTag > 0u && prevTag > 0u && curTag != prevTag && gap > gapMax) {
          continue;
        }
        let nDot = dot(curN, prevN);
        // Compare with the depth this point had along last frame's forward, not with its depth now: moving towards
        // a wall changes every depth, and is not a disocclusion (#407).
        let relDz = abs(expectedPrevZ - prevZ) / max(expectedPrevZ, 1e-3);
        if (nDot > normalDotThresh && (relDz < depthRelThresh || gap < gapMax)) {
          let w = select(1.0 - frac.x, frac.x, (i & 1u) != 0u) * select(1.0 - frac.y, frac.y, (i & 2u) != 0u);
          sumGi += cleanRgb(textureLoad(histGiIn, tc, 0).rgb) * w;
          sumMom += textureLoad(histMomIn, tc, 0).xyz * w;
          sumW += w;
        }
      }

      // When sub-pixel TAA jitter hops across a 1-px building corner or window mullion, the 2x2 tap
      // at prevPos can land exclusively on the adjacent plane, resetting histLen=1 every phase and
      // emitting raw 1-spp GI noise on every silhouette. Recover the matching plane from the 3x3
      // neighborhood using the exact same normal/depth/tag gates (#2883).
      if (sumW <= 0.01) {
        let centerPrev = vec2i(round(prevPos));
        for (var dy = -1; dy <= 1; dy++) {
          for (var dx = -1; dx <= 1; dx++) {
            let tc = centerPrev + vec2i(dx, dy);
            if (tc.x < 0 || tc.y < 0 || tc.x >= prevSizeI.x || tc.y >= prevSizeI.y) {
              continue;
            }
            let prevGeom = textureLoad(prevGeomIn, tc, 0);
            let prevN = prevGeom.xyz;
            let prevZ = prevGeom.w;
            if (dot(prevN, prevN) < 0.25) {
              continue;
            }
            let tapRay = prevRay + rayOf(vec2f(tc) + 0.5) - rayOf(prevPos + 0.5);
            let gap = planeGap(curN, prevRay, expectedPrevZ, tapRay, prevZ);
            let prevTag = decodeSurfTagNorm(textureLoad(prevSurfTagIn, tc, 0).r);
            if (curTag > 0u && prevTag > 0u && curTag != prevTag && gap > gapMax) {
              continue;
            }
            let nDot = dot(curN, prevN);
            let relDz = abs(expectedPrevZ - prevZ) / max(expectedPrevZ, 1e-3);
            if (nDot > normalDotThresh && (relDz < depthRelThresh || gap < gapMax)) {
              let w = 1.0 / f32(1 + dx * dx + dy * dy);
              sumGi += cleanRgb(textureLoad(histGiIn, tc, 0).rgb) * w;
              sumMom += textureLoad(histMomIn, tc, 0).xyz * w;
              sumW += w;
            }
          }
        }
      }

      if (sumW > 0.01) {
        let invW = 1.0 / sumW;
        let prevGi = sumGi * invW;
        let prevMom = sumMom * invW;
        // Only apply extended stationary history (> 32 frames) on pixels with near-zero screen motion
        // (purely geometric gate so the 1-spp Monte Carlo EMA stays strictly unbiased; edits, blasts,
        // lighting steps, flames, and emitters drop maxHistory/minAlpha to 32/0.05 on the CPU, #2883).
        let steadyPx = length(vel * params.renderInfo.xy) < 0.15;
        let effMaxHist = select(min(maxHistory, 32.0), maxHistory, steadyPx);
        let effMinAlpha = select(max(minAlpha, 0.05), minAlpha, steadyPx);
        histLen = min(max(prevMom.z, 0.0) + 1.0, effMaxHist);
        let alpha = max(1.0 / histLen, effMinAlpha);

        outGi = mix(prevGi, curGi, alpha);
        m1 = mix(max(prevMom.x, 0.0), curLum, alpha);
        m2 = mix(max(prevMom.y, 0.0), curLum * curLum, alpha);
      }
    }
  }

  var variance = max(0.0, m2 - m1 * m1);

  // Spatial 3x3 bilateral variance fallback when N < 4 (frame 0 or right after disocclusion).
  if (histLen < 4.0) {
    var sM1 = curLum;
    var sM2 = curLum * curLum;
    var sW = 1.0;

    for (var dy = -1; dy <= 1; dy++) {
      for (var dx = -1; dx <= 1; dx++) {
        if (dx == 0 && dy == 0) { continue; }
        let q = px + vec2i(dx, dy);
        if (q.x < 0 || q.y < 0 || q.x >= renderSizeI.x || q.y >= renderSizeI.y) {
          continue;
        }
        let qDepth = textureLoad(depthTex, q, 0).x;
        if (qDepth <= 1e-7) { continue; }
        let qN = decodeNorm(textureLoad(normalTex, q, 0).xyz, normEnc);
        if (dot(qN, qN) < 0.25) { continue; }
        let qTag = decodeSurfTagNorm(textureLoad(surfTagIn, min(q, surfTagLim), 0).a);
        let qZ = min(linearDepth(qDepth, nearDist, farDist), GI_F16_MAX);
        let gap = planeGap(curN, rayP, curZClamped, rayOf(vec2f(q) + 0.5), qZ);
        if (curTag > 0u && qTag > 0u && curTag != qTag && gap > gapMax) { continue; }

        let wN = pow(max(0.0, dot(curN, qN)), 64.0);
        let wZ = exp(-gap / max(gapMax, 0.25));
        let w = wN * wZ;
        if (w > 1e-4) {
          let qLum = giLuma(cleanRgb(textureLoad(rawGiTex, q, 0).rgb));
          sM1 += qLum * w;
          sM2 += qLum * qLum * w;
          sW += w;
        }
      }
    }
    let mean1 = sM1 / sW;
    let mean2 = sM2 / sW;
    let spatialVar = max(0.0, mean2 - mean1 * mean1);
    let boost = 4.0 / max(histLen, 1.0);
    variance = max(variance, spatialVar * boost);
  }

  textureStore(histGiOut, px, vec4f(cleanRgb(outGi), clamp(variance, 0.0, 1000.0)));
  textureStore(histMomOut, px, vec4f(clamp(m1, 0.0, GI_F16_MAX), clamp(m2, 0.0, GI_F16_MAX), histLen, 0.0));
}
`

// ── Pass 4b: cs_svgf_atrous ──────────────────────────────────────────────────

export const ATROUS_WGSL = /* wgsl */ `
${COMMON_GI_WGSL}
${PLANE_GAP_WGSL}

struct AtrousParams {
  // xy: active renderSize, zw: 1 / renderSize
  renderInfo: vec4f,
  // x: nearDist, y: farDist, z: normalEncoding, w: pad
  camProj: vec4f,
  // x: stepSize (1, 2, 4), y: pad, z: sigmaL, w: normalPower (64)
  filtCfg: vec4f,
  // xyz: the camera's forward, right and up scaled so that a pixel's ray is top + x * right + y * down
  rayTop: vec4f,
  rayRight: vec4f,
  rayDown: vec4f,
}

@group(0) @binding(0) var srcGiTex: texture_2d<f32>;
// Packed current-frame geometry from cs_svgf_temporal: xyz = unit world normal, w = linearZ (clamped f16).
@group(0) @binding(1) var geomTex: texture_2d<f32>;
@group(0) @binding(2) var dstGiOut: texture_storage_2d<rgba16float, write>;
@group(0) @binding(3) var<uniform> params: AtrousParams;
@group(0) @binding(4) var surfTagTex: texture_2d<f32>;

fn readTag(coord: vec2i) -> u32 {
  return u32(floor(clamp(textureLoad(surfTagTex, coord, 0).r, 0.0, 1.0) * 255.0 + 0.5));
}

fn fastNormalWeight(nDot: f32, normalPow: f32) -> f32 {
  if (nDot <= 0.0) {
    return 0.0;
  }
  if (abs(normalPow - 64.0) < 0.01) {
    let d2 = nDot * nDot;
    let d4 = d2 * d2;
    let d8 = d4 * d4;
    let d16 = d8 * d8;
    let d32 = d16 * d16;
    return d32 * d32;
  }
  return pow(nDot, normalPow);
}

// Separable 5x5 B3-spline wavelet weights: [1/16, 1/4, 3/8, 1/4, 1/16].
fn atrousWeight1d(ad: i32) -> f32 {
  return select(select(0.0625, 0.25, ad == 1), 0.375, ad == 0);
}

fn rayOf(px: vec2i) -> vec3f {
  return params.rayTop.xyz + params.rayRight.xyz * f32(px.x) + params.rayDown.xyz * f32(px.y);
}

@compute @workgroup_size(8, 8)
fn cs_svgf_atrous(@builtin(global_invocation_id) gid: vec3u) {
  let renderSizeI = vec2i(params.renderInfo.xy);
  let px = vec2i(gid.xy);
  if (px.x >= renderSizeI.x || px.y >= renderSizeI.y) {
    return;
  }

  let centerGeom = textureLoad(geomTex, px, 0);
  let nP = centerGeom.xyz;
  let zP = centerGeom.w;
  if (zP >= 64000.0 || dot(nP, nP) < 0.25) {
    textureStore(dstGiOut, px, vec4f(0.0));
    return;
  }

  let centerData = textureLoad(srcGiTex, px, 0);
  let cP = cleanRgb(centerData.rgb);
  let lP = giLuma(cP);

  // 3x3 Gaussian pre-filtered variance estimate (Schied et al. 2017, Sec. 4.3).
  var filtVar = 0.0;
  var filtVarW = 0.0;
  for (var vy = -1; vy <= 1; vy++) {
    for (var vx = -1; vx <= 1; vx++) {
      let q = px + vec2i(vx, vy);
      if (q.x < 0 || q.y < 0 || q.x >= renderSizeI.x || q.y >= renderSizeI.y) {
        continue;
      }
      let gw = select(select(0.25, 0.125, vx != 0 || vy != 0), 0.0625, vx != 0 && vy != 0);
      let v = max(textureLoad(srcGiTex, q, 0).a, 0.0);
      filtVar += v * gw;
      filtVarW += gw;
    }
  }
  let varCenter = filtVar / max(filtVarW, 1e-5);

  let centerTag = readTag(px);

  let rayP = rayOf(px);

  let stepSize = i32(params.filtCfg.x);
  let sigmaL = params.filtCfg.z;
  let normalPow = params.filtCfg.w;
  let gapMax = max(PLANE_GAP * zP + 1e-4, 1e-4);
  let centerVar = max(varCenter, 0.0);
  let invCenterDenomL = 1.0 / (sigmaL * sqrt(centerVar) + 1e-4);

  let k0 = 0.375;
  var sumCol = cP * (k0 * k0);
  var sumVar = max(centerData.a, 0.0) * (k0 * k0) * (k0 * k0);
  var sumW = k0 * k0;

  for (var dy = -2; dy <= 2; dy++) {
    let ky = atrousWeight1d(abs(dy));
    for (var dx = -2; dx <= 2; dx++) {
      if (dx == 0 && dy == 0) { continue; }
      let q = px + vec2i(dx * stepSize, dy * stepSize);
      if (q.x < 0 || q.y < 0 || q.x >= renderSizeI.x || q.y >= renderSizeI.y) {
        continue;
      }

      let qGeom = textureLoad(geomTex, q, 0);
      let zQ = qGeom.w;
      if (zQ >= 64000.0) { continue; }
      let nDot = dot(nP, qGeom.xyz);
      if (nDot <= 0.0) { continue; }

      let wN = fastNormalWeight(nDot, normalPow);
      if (wN < 1e-5) { continue; }

      var termZ = planeGap(nP, rayP, zP, rayOf(q), zQ) / gapMax;
      let qTag = readTag(q);
      if (termZ > 1.0 && centerTag > 0u && qTag > 0u && centerTag != qTag) {
        termZ = termZ * 4.0 + 3.5;
      }

      let qData = textureLoad(srcGiTex, q, 0);
      let cQ = cleanRgb(qData.rgb);
      let lQ = giLuma(cQ);
      // Symmetric pair variance prevents asymmetric firefly energy loss while keeping low-variance shadow edges sharp.
      let qVar = max(qData.a, 0.0);
      var termL = abs(lP - lQ) * invCenterDenomL;
      if (qVar > centerVar) {
        termL = abs(lP - lQ) / (sigmaL * sqrt(qVar) + 1e-4);
      }

      let w = atrousWeight1d(abs(dx)) * ky * wN * exp(-(termZ + termL));
      sumCol += cQ * w;
      sumVar += qVar * (w * w);
      sumW += w;
    }
  }

  let invW = 1.0 / max(sumW, 1e-6);
  let outCol = cleanRgb(sumCol * invW);
  let outVar = clamp(sumVar * (invW * invW), 0.0, 1000.0);
  textureStore(dstGiOut, px, vec4f(outCol, outVar));
}
`
