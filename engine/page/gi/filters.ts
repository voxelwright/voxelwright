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

@compute @workgroup_size(4, 4, 4)
fn cs_mip_radiance(@builtin(global_invocation_id) gid: vec3u) {
  let dst = params.dstDims.xyz;
  if (any(gid >= dst)) {
    return;
  }

  let base = vec3i(gid * 2u);
  let srcMax = vec3i(params.srcDims.xyz) - vec3i(1);

  var c = array<vec4f, 8>();
  var sumRgb = vec3f(0.0);
  var sumA = 0.0;

  var idx = 0u;
  for (var dz = 0; dz <= 1; dz++) {
    for (var dy = 0; dy <= 1; dy++) {
      for (var dx = 0; dx <= 1; dx++) {
        let p = min(base + vec3i(dx, dy, dz), srcMax);
        let v = textureLoad(srcMip, p, 0);
        let a = clamp(v.a, 0.0, 1.0);
        let rgb = select(vec3f(0.0), v.rgb, v.rgb >= vec3f(0.0));
        c[idx] = vec4f(min(rgb, vec3f(65000.0)), a);
        sumRgb += c[idx].rgb;
        sumA += a;
        idx += 1u;
      }
    }
  }

  if (sumA <= 1e-5) {
    textureStore(dstMip, vec3i(gid), vec4f(0.0));
    return;
  }

  // Directional-average volumetric opacity (preserves thin-wall blocking without darkening color).
  let aX = 0.25 * (
    (c[0].a + c[1].a - c[0].a * c[1].a) +
    (c[2].a + c[3].a - c[2].a * c[3].a) +
    (c[4].a + c[5].a - c[4].a * c[5].a) +
    (c[6].a + c[7].a - c[6].a * c[7].a)
  );
  let aY = 0.25 * (
    (c[0].a + c[2].a - c[0].a * c[2].a) +
    (c[1].a + c[3].a - c[1].a * c[3].a) +
    (c[4].a + c[6].a - c[4].a * c[6].a) +
    (c[5].a + c[7].a - c[5].a * c[7].a)
  );
  let aZ = 0.25 * (
    (c[0].a + c[4].a - c[0].a * c[4].a) +
    (c[1].a + c[5].a - c[1].a * c[5].a) +
    (c[2].a + c[6].a - c[2].a * c[6].a) +
    (c[3].a + c[7].a - c[3].a * c[7].a)
  );
  let mipA = clamp((aX + aY + aZ) * (1.0 / 3.0), 0.0, 1.0);
  let avgSurfaceL = sumRgb / sumA;
  textureStore(dstMip, vec3i(gid), vec4f(min(avgSurfaceL * mipA, vec3f(65000.0)), mipA));
}
`
// ── The lamps' part of pass 4a ───────────────────────────────────────────────

const LAMP_TEMPORAL_WGSL = /* wgsl */ `
// ReSTIR's raw pair (restir-spatial-wgsl.ts): diffuse irradiance with no albedo, and the specular, read for its alpha
// alone, which is 0 where this pixel's visibility just changed and its history must go.
@group(0) @binding(14) var rawLampTex: texture_2d<f32>;
@group(0) @binding(15) var rawLampSpecTex: texture_2d<f32>;
// Layer 1 of last frame's history. This frame's is layer 1 of histGiOut, which keeps the pass at four storage textures.
@group(0) @binding(16) var histLampIn: texture_2d<f32>;

struct LampNow { light: vec4f, keep: bool }

// This frame's lamp light with single bright spikes held to five times their neighbours' mean, as ReSTIR's own filter does.
fn lampNow(px: vec2i, sizeI: vec2i, tagLim: vec2i, curN: vec3f, curZ: f32, curTag: u32, nearDist: f32, farDist: f32, normEnc: f32) -> LampNow {
  var res = LampNow(max(textureLoad(rawLampTex, px, 0), vec4f(0.0)), textureLoad(rawLampSpecTex, px, 0).a >= 0.5);
  var sum = vec3f(0.0);
  var count = 0.0;
  for (var dy = -1; dy <= 1; dy++) {
    for (var dx = -1; dx <= 1; dx++) {
      let q = px + vec2i(dx, dy);
      if ((dx == 0 && dy == 0) || q.x < 0 || q.y < 0 || q.x >= sizeI.x || q.y >= sizeI.y) { continue; }
      let qDepth = textureLoad(depthTex, q, 0).x;
      if (qDepth <= 1e-7) { continue; }
      let qTag = decodeSurfTagNorm(textureLoad(surfTagIn, min(q, tagLim), 0).a);
      if (curTag > 0u && qTag > 0u && curTag != qTag) { continue; }
      if (dot(curN, decodeNorm(textureLoad(normalTex, q, 0).xyz, normEnc)) < 0.88) { continue; }
      if (abs(linearDepth(qDepth, nearDist, farDist) - curZ) / max(curZ, 1.0) > 0.045) { continue; }
      sum += max(textureLoad(rawLampTex, q, 0).rgb, vec3f(0.0));
      count += 1.0;
    }
  }
  if (count >= 2.0) {
    let most = giLuma(sum / count) * 5.0 + 0.5;
    let lum = giLuma(res.light.rgb);
    if (lum > most) { res.light = vec4f(res.light.rgb * (most / lum), res.light.a); }
  }
  return res;
}
`

// ── Pass 4a: cs_svgf_temporal ────────────────────────────────────────────────

// The lamp variants (#2646, slice R3a) carry ReSTIR's raw diffuse light through these same two filters, next to the GI
// and never added to it: the shade gives the two different gains, and only the lamps go through its highlight knee.
// Without `lamps` the text is the shipped pass.
const temporalWgsl = (lamps: boolean): string => {
  const giLayer = lamps ? '0, ' : ''
  return /* wgsl */ `
${COMMON_GI_WGSL}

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
@group(0) @binding(7) var histGiOut: ${lamps ? 'texture_storage_2d_array' : 'texture_storage_2d'}<rgba16float, write>;
@group(0) @binding(8) var histMomOut: texture_storage_2d<rgba16float, write>;
@group(0) @binding(9) var prevGeomOut: texture_storage_2d<rgba16float, write>;
@group(0) @binding(10) var<uniform> params: TemporalParams;
@group(0) @binding(11) var surfTagIn: texture_2d<f32>;
@group(0) @binding(12) var prevSurfTagIn: texture_2d<f32>;
@group(0) @binding(13) var surfTagOut: texture_storage_2d<rgba8unorm, write>;
${lamps ? LAMP_TEMPORAL_WGSL : ''}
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
    textureStore(histGiOut, px, ${giLayer}vec4f(0.0));
    textureStore(histMomOut, px, vec4f(0.0));
    textureStore(surfTagOut, px, vec4f(0.0));${lamps ? '\n    textureStore(histGiOut, px, 1, vec4f(0.0));' : ''}
    return;
  }
  textureStore(surfTagOut, px, vec4f(f32(curTag) / 255.0, 0.0, 0.0, 1.0));

  let curGi = cleanRgb(textureLoad(rawGiTex, px, 0).rgb);
  let curLum = giLuma(curGi);

  let maxHistory = params.svgfCfg.x;
  let minAlpha = params.svgfCfg.y;
  let depthRelThresh = params.svgfCfg.z;
  let normalDotThresh = params.svgfCfg.w;

  var outGi = curGi;
  var m1 = curLum;
  var m2 = curLum * curLum;
  var histLen = 1.0;
${lamps ? `
  // curUp.w: the lamps' new-frame weight, prevFwd.w: their history is valid, eyeDelta.w: the GI was traced this frame.
  let giLive = params.eyeDelta.w > 0.5;
  let lamp = lampNow(px, renderSizeI, surfTagLim, curN, curZ, curTag, nearDist, farDist, normEnc);
  let lampKeep = lamp.keep && params.prevFwd.w > 0.5;
  var outLamp = lamp.light;
` : ''}
  // Bilateral 2x2 temporal reprojection matching taa.ts velocity convention (prevUV = curUV + vel).
  if (${lamps ? '(!resetFlag || lampKeep)' : '!resetFlag'} && params.prevRenderInfo.x > 0.5 && params.prevRenderInfo.y > 0.5) {
    let curUV = (vec2f(px) + 0.5) * params.renderInfo.zw;
    let velRaw = textureLoad(velTex, px, 0).xy;
    let velFinite = all(velRaw >= vec2f(-100.0)) && all(velRaw <= vec2f(100.0));
    let vel = select(vec2f(0.0), velRaw, velFinite);
    let prevUV = curUV + vel;
    let rayStep = params.curFwdTan.xyz
      + params.curRightAspect.xyz * ((curUV.x * 2.0 - 1.0) * params.curFwdTan.w * params.curRightAspect.w)
      + params.curUp.xyz * ((1.0 - curUV.y * 2.0) * params.curFwdTan.w);
    let expectedPrevZ = min(dot(rayStep * curZ + params.eyeDelta.xyz, params.prevFwd.xyz), GI_F16_MAX);

    if (all(prevUV >= vec2f(0.0)) && all(prevUV < vec2f(1.0))) {
      let prevSizeF = params.prevRenderInfo.xy;
      let prevSizeI = vec2i(prevSizeF);
      let prevPos = prevUV * prevSizeF - 0.5;
      let baseI = vec2i(floor(prevPos));
      let frac = clamp(prevPos - vec2f(baseI), vec2f(0.0), vec2f(1.0));

      let bW = array<f32, 4>(
        (1.0 - frac.x) * (1.0 - frac.y),
        frac.x * (1.0 - frac.y),
        (1.0 - frac.x) * frac.y,
        frac.x * frac.y,
      );
      let offs = array<vec2i, 4>(
        vec2i(0, 0), vec2i(1, 0), vec2i(0, 1), vec2i(1, 1),
      );

      var sumGi = vec3f(0.0);
      var sumMom = vec3f(0.0);
      var sumW = 0.0;${lamps ? '\n      var sumLamp = vec4f(0.0);' : ''}

      for (var i = 0u; i < 4u; i++) {
        let tc = baseI + offs[i];
        if (tc.x < 0 || tc.y < 0 || tc.x >= prevSizeI.x || tc.y >= prevSizeI.y) {
          continue;
        }
        let prevGeom = textureLoad(prevGeomIn, tc, 0);
        let prevN = prevGeom.xyz;
        let prevZ = prevGeom.w;
        if (dot(prevN, prevN) < 0.25) {
          continue;
        }
        let prevTag = decodeSurfTagNorm(textureLoad(prevSurfTagIn, tc, 0).r);
        if (curTag > 0u && prevTag > 0u && curTag != prevTag) {
          continue;
        }
        let nDot = dot(curN, prevN);
        // Compare with the depth this point had along last frame's forward, not with its depth now: moving towards
        // a wall changes every depth, and is not a disocclusion (#407).
        let relDz = abs(expectedPrevZ - prevZ) / max(expectedPrevZ, 1e-3);
        if (nDot > normalDotThresh && relDz < depthRelThresh) {
          let w = bW[i];
          sumGi += cleanRgb(textureLoad(histGiIn, tc, 0).rgb) * w;
          sumMom += textureLoad(histMomIn, tc, 0).xyz * w;
          sumW += w;${lamps ? '\n          sumLamp += max(textureLoad(histLampIn, tc, 0), vec4f(0.0)) * w;' : ''}
        }
      }

${lamps ? `      if (sumW > 0.01 && lampKeep) {
        outLamp = mix(sumLamp / sumW, lamp.light, params.curUp.w);
      }
` : ''}      if (sumW > 0.01${lamps ? ' && !resetFlag' : ''}) {
        let invW = 1.0 / sumW;
        let prevGi = sumGi * invW;
        let prevMom = sumMom * invW;
        histLen = min(max(prevMom.z, 0.0) + 1.0, maxHistory);
        let alpha = max(1.0 / histLen, minAlpha);

        outGi = mix(prevGi, curGi, alpha);
        m1 = mix(max(prevMom.x, 0.0), curLum, alpha);
        m2 = mix(max(prevMom.y, 0.0), curLum * curLum, alpha);
      }
    }
  }

  var variance = max(0.0, m2 - m1 * m1);

  // Spatial 3x3 bilateral variance fallback when N < 4 (frame 0 or right after disocclusion).
  if (histLen < 4.0${lamps ? ' && giLive' : ''}) {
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
        if (curTag > 0u && qTag > 0u && curTag != qTag) { continue; }
        let qZ = min(linearDepth(qDepth, nearDist, farDist), GI_F16_MAX);

        let wN = pow(max(0.0, dot(curN, qN)), 64.0);
        let wZ = exp(-abs(curZClamped - qZ) / max(0.02 * curZClamped, 0.25));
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

  textureStore(histGiOut, px, ${giLayer}vec4f(cleanRgb(outGi), clamp(variance, 0.0, 1000.0)));
  textureStore(histMomOut, px, vec4f(clamp(m1, 0.0, GI_F16_MAX), clamp(m2, 0.0, GI_F16_MAX), histLen, 0.0));${lamps ? '\n  textureStore(histGiOut, px, 1, min(outLamp, vec4f(65000.0)));' : ''}
}
`
}

export const TEMPORAL_WGSL = temporalWgsl(false)
export const buildLampTemporalWgsl = (): string => temporalWgsl(true)

// ── Pass 4b: cs_svgf_atrous ──────────────────────────────────────────────────

const atrousWgsl = (lamps: boolean): string => /* wgsl */ `
${COMMON_GI_WGSL}

struct AtrousParams {
  // xy: active renderSize, zw: 1 / renderSize
  renderInfo: vec4f,
  // x: nearDist, y: farDist, z: normalEncoding, w: pad
  camProj: vec4f,
  // x: stepSize (1, 2, 4), y: sigmaZ, z: sigmaL, w: normalPower (64)
  filtCfg: vec4f,
}

@group(0) @binding(0) var srcGiTex: texture_2d<f32>;
// Packed current-frame geometry from cs_svgf_temporal: xyz = unit world normal, w = linearZ (clamped f16).
@group(0) @binding(1) var geomTex: texture_2d<f32>;
@group(0) @binding(2) var dstGiOut: texture_storage_2d<rgba16float, write>;
@group(0) @binding(3) var<uniform> params: AtrousParams;
@group(0) @binding(4) var surfTagTex: texture_2d<f32>;
${lamps ? `// ReSTIR's diffuse irradiance after cs_svgf_temporal, or the pass before.
@group(0) @binding(5) var srcLampTex: texture_2d<f32>;
@group(0) @binding(6) var dstLampOut: texture_storage_2d<rgba16float, write>;
` : ''}
fn readTag(coord: vec2i) -> u32 {
  return u32(floor(clamp(textureLoad(surfTagTex, coord, 0).r, 0.0, 1.0) * 255.0 + 0.5));
}

fn fastNormalWeight(nDot: f32, normalPow: f32) -> f32 {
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

fn samePlaneGradZ(px: vec2i, nP: vec3f, zP: f32, centerTag: u32, delta: vec2i, maxI: vec2i) -> f32 {
  let qA = clamp(px + delta, vec2i(0), maxI);
  let qB = clamp(px - delta, vec2i(0), maxI);
  let gA = textureLoad(geomTex, qA, 0);
  let gB = textureLoad(geomTex, qB, 0);
  let tA = readTag(qA);
  let tB = readTag(qB);
  let okA = gA.w < 64000.0 && dot(nP, gA.xyz) > 0.85 && (centerTag == 0u || tA == 0u || centerTag == tA);
  let okB = gB.w < 64000.0 && dot(nP, gB.xyz) > 0.85 && (centerTag == 0u || tB == 0u || centerTag == tB);
  let dA = abs(gA.w - zP);
  let dB = abs(zP - gB.w);
  if (okA && okB) { return min(dA, dB); }
  if (okA) { return dA; }
  if (okB) { return dB; }
  return 0.0;
}

@compute @workgroup_size(8, 8)
fn cs_svgf_atrous(@builtin(global_invocation_id) gid: vec3u) {
  let renderSizeI = vec2i(params.renderInfo.xy);
  let px = vec2i(gid.xy);
  if (px.x >= renderSizeI.x || px.y >= renderSizeI.y) {
    return;
  }
  let maxI = renderSizeI - vec2i(1);

  let centerGeom = textureLoad(geomTex, px, 0);
  let nP = centerGeom.xyz;
  let zP = centerGeom.w;
  if (zP >= 64000.0 || dot(nP, nP) < 0.25) {
    textureStore(dstGiOut, px, vec4f(0.0));${lamps ? '\n    textureStore(dstLampOut, px, vec4f(0.0));' : ''}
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

  // Same-plane depth gradient prevents 90-deg corner neighbors from corrupting floor/wall depth slope.
  let gradZ = vec2f(
    samePlaneGradZ(px, nP, zP, centerTag, vec2i(1, 0), maxI),
    samePlaneGradZ(px, nP, zP, centerTag, vec2i(0, 1), maxI),
  );

  let stepSize = i32(params.filtCfg.x);
  let sigmaZ = params.filtCfg.y;
  let sigmaL = params.filtCfg.z;
  let normalPow = params.filtCfg.w;
  let baseZ = 0.005 * zP + 1e-4;
  let centerVar = max(varCenter, 0.0);
  let invCenterDenomL = 1.0 / (sigmaL * sqrt(centerVar) + 1e-4);

  // Separable 5x5 B3-spline wavelet weights: [1/16, 1/4, 3/8, 1/4, 1/16].
  let k1d = array<f32, 3>(0.375, 0.25, 0.0625);

  var sumCol = cP * (k1d[0] * k1d[0]);
  var sumVar = max(centerData.a, 0.0) * (k1d[0] * k1d[0]) * (k1d[0] * k1d[0]);
  var sumW = k1d[0] * k1d[0];
${lamps ? `
  // The lamps keep the edges ReSTIR's own filter had: another plane is out, and depth falls off by a fixed share of it.
  // camProj.w: the GI was traced this frame. Without it only the lamps are filtered.
  let giLive = params.camProj.w > 0.5;
  let invLampZ = 1.0 / max(zP * 0.025, 1.2);
  var sumLamp = max(textureLoad(srcLampTex, px, 0), vec4f(0.0)) * (k1d[0] * k1d[0]);
  var sumLampW = k1d[0] * k1d[0];
` : ''}
  for (var dy = -2; dy <= 2; dy++) {
    let ky = k1d[abs(dy)];
    let absDyStep = abs(f32(dy * stepSize)) * gradZ.y;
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
${lamps ? `
      let qTag = readTag(q);
      if (nDot >= 0.85 && (centerTag == 0u || qTag == 0u || centerTag == qTag)) {
        let lampW = k1d[abs(dx)] * ky * fastNormalWeight(sqrt(nDot), 64.0) * exp(-abs(zP - zQ) * invLampZ);
        sumLamp += max(textureLoad(srcLampTex, q, 0), vec4f(0.0)) * lampW;
        sumLampW += lampW;
      }
      if (!giLive) { continue; }
` : ''}
      let wN = fastNormalWeight(nDot, normalPow);
      if (wN < 1e-5) { continue; }

      let expectedDz = abs(f32(dx * stepSize)) * gradZ.x + absDyStep;
      var termZ = abs(zP - zQ) / (sigmaZ * expectedDz + baseZ);
${lamps ? '' : '      let qTag = readTag(q);\n'}      if (centerTag > 0u && qTag > 0u && centerTag != qTag) {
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

      let w = k1d[abs(dx)] * ky * wN * exp(-(termZ + termL));
      sumCol += cQ * w;
      sumVar += qVar * (w * w);
      sumW += w;
    }
  }

  let invW = 1.0 / max(sumW, 1e-6);
  let outCol = cleanRgb(sumCol * invW);
  let outVar = clamp(sumVar * (invW * invW), 0.0, 1000.0);
  textureStore(dstGiOut, px, vec4f(outCol, outVar));${lamps ? '\n  textureStore(dstLampOut, px, min(sumLamp / max(sumLampW, 1e-6), vec4f(65000.0)));' : ''}
}
`

export const ATROUS_WGSL = atrousWgsl(false)
export const buildLampAtrousWgsl = (): string => atrousWgsl(true)
