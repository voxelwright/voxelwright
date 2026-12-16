// ReSTIR-DI spatial reuse/shade WGSL and scene-mode temporal + edge-stopping a-trous denoise WGSL (#165, #1883).
import {
  COMMON_COMPUTE_WGSL,
  DEFAULT_OCCLUSION_WGSL,
  FLAG_ENABLE_SPATIAL,
  FLAG_HAS_HISTORY,
  FLAG_LOD_DISOCC_AWARE,
  FLAG_SCENE_EVAL,
} from './restir-wgsl.ts'

export function buildSpatialShadeWgsl(occlusionWgsl: string): string {
  return /* wgsl */ `
${COMMON_COMPUTE_WGSL}
${occlusionWgsl}

@group(0) @binding(0) var<uniform> params: RestirParams;
@group(0) @binding(1) var<storage, read> lights: array<ClusterLight>;
@group(0) @binding(2) var<storage, read> reservoirIn: array<Reservoir>;
@group(0) @binding(3) var geomCurrTex: texture_2d<f32>;
@group(0) @binding(4) var albedoTex: texture_2d<f32>;
@group(0) @binding(5) var materialTex: texture_2d<f32>;
@group(0) @binding(6) var outputTex: texture_storage_2d<rgba16float, write>;
@group(0) @binding(7) var specOutputTex: texture_storage_2d<rgba16float, write>;

const MAX_SPATIAL_K: u32 = 8u;

@compute @workgroup_size(8, 8, 1)
fn cs_spatial_reuse_and_shade(@builtin(global_invocation_id) gid: vec3u) {
  let renderW = params.sizeU.z;
  let renderH = params.sizeU.w;
  if (gid.x >= renderW || gid.y >= renderH) { return; }

  let px = vec2i(i32(gid.x), i32(gid.y));
  let idx = gid.y * params.sizeU.x + gid.x;
  let rCenter = reservoirIn[idx];

  let geomC = textureLoad(geomCurrTex, px, 0);
  let curZ = geomC.w;
  let lightCount = params.frameU.z;
  let flags = params.configU.w;
  let isScene = (flags & ${FLAG_SCENE_EVAL}u) != 0u;
  if (curZ <= 0.0 || lightCount == 0u) {
    textureStore(outputTex, px, vec4f(0.0, 0.0, 0.0, select(1.0, 0.0, isScene)));
    if (isScene) {
      textureStore(specOutputTex, px, vec4f(0.0, 0.0, 0.0, 0.0));
    }
    return;
  }

  let curN = geomC.xyz;
  let curUV = (vec2f(f32(gid.x) + 0.5, f32(gid.y) + 0.5) + params.jitterInfo.xy) * params.renderInfo.zw;
  let curWorldPos = reconstructWorldPos(
    curUV,
    curZ,
    params.eyeTanHalf.xyz,
    params.fwdAspect.xyz,
    params.rightNear.xyz,
    params.upFar.xyz,
    params.eyeTanHalf.w,
    params.fwdAspect.w,
  );
  let curV = normalize(params.eyeTanHalf.xyz - curWorldPos);
  let wetness = params.clusterFloat.y;
  let albLim = max(vec2i(textureDimensions(albedoTex, 0)) - vec2i(1), vec2i(0));
  let matLim = max(vec2i(textureDimensions(materialTex, 0)) - vec2i(1), vec2i(0));
  let curAlbRaw = textureLoad(albedoTex, min(px, albLim), 0);
  let curAlbedo = select(max(curAlbRaw.rgb, vec3f(0.0)), max(curAlbRaw.rgb, vec3f(0.04)), isScene);
  let curLod = decodeLodLevelNorm(curAlbRaw.a);
  let curMat = textureLoad(materialTex, min(px, matLim), 0);
  let curTag = decodeSurfTagNorm(curMat.a);
  let curRough = clamp(curMat.r, 0.045, 1.0);
  let curMetal = clamp(curMat.g, 0.0, 1.0);
  let curWet = clamp(curMat.b, 0.0, 1.0);

  let enableSpatial = (flags & ${FLAG_ENABLE_SPATIAL}u) != 0u;
  let lodAware = (flags & ${FLAG_LOD_DISOCC_AWARE}u) != 0u;
  let curVisInvalidated = (rCenter.M & 0x80000000u) != 0u;
  let curDisoccluded = (rCenter.M & 0x40000000u) != 0u;
  let baseSpatialK = select(0u, min(params.configU.z, MAX_SPATIAL_K), enableSpatial);
  let spatialK = select(baseSpatialK, min(baseSpatialK + 2u, MAX_SPATIAL_K), enableSpatial && baseSpatialK > 0u && lodAware && curDisoccluded);
  let baseSpatialRadius = max(params.tuning.y, 1.0);
  let spatialRadius = select(baseSpatialRadius, min(baseSpatialRadius * 1.5, 48.0), baseSpatialK > 0u && lodAware && curDisoccluded);
  let frameIdx = params.frameU.w;
  var rng = pcgInit(gid.xy, frameIdx, 3u);

  let curY = rCenter.y;
  let curW = restirCleanWeight(bitcast<f32>(rCenter.wSum));
  let curM = max(rCenter.M & 0x3fffffffu, 1u);
  let c0 = f32(curM);
  let curVis = restirUnpackVisible(rCenter.ageFlags);
  let curSampleId = restirUnpackFrameTag(rCenter.ageFlags);

  var outY: u32 = RESTIR_INVALID_LIGHT;
  var outW: f32 = 0.0;
  var outVis: bool = curVis;
  var outSampleId: u32 = curSampleId;
  var fromNeighbor: bool = false;

  if (spatialK == 0u) {
    outY = curY;
    outW = curW;
  } else {
    // Single-pass streaming Pairwise MIS (zero per-thread neighbor array -> zero register spill):
    //   For each slot s in 0..K-1 (K = spatialK):
    //     valid neighbor s:   m_s(y) = (c_s * p_s(y)) / (c_0 * p_0(y) + K * c_s * p_s(y))
    //                         m_0 slot contribution = (1 / K) * (c_0 * p_0(y)) / (c_0 * p_0(y) + K * c_s * p_s(y))
    //     rejected neighbor:  c_s = 0 -> m_s = 0, m_0 slot contribution = 1 / K
    //   Exact partition of unity: m_0(y) + sum_s m_s(y) == 1 identically, with p_0 / p_s bounded.
    let fK = f32(spatialK);
    let invK = 1.0 / fK;
    let baseAngle = ignBlueNoise(vec2f(f32(gid.x), f32(gid.y)), frameIdx) * 6.28318530718;
    let maxPlaneDist = max(1.5, curZ * 0.025);
    let maxRelDepth = 0.05 / max(abs(dot(curN, curV)), 0.2);

    let hasCur = curY != RESTIR_INVALID_LIGHT && curY < lightCount && curW > 0.0;
    var l0: ClusterLight;
    var p0At0: f32 = 0.0;
    if (hasCur) {
      l0 = lights[curY];
      p0At0 = restirTargetPdfMode(l0, curWorldPos, curN, curV, curAlbedo, curRough, curMetal, curWet, wetness, isScene);
    }
    let curEvalOk = hasCur && p0At0 > RESTIR_PHAT_EPS;

    var wSum: f32 = 0.0;
    var winPHat: f32 = 0.0;
    var mis0Accum: f32 = 0.0;

    for (var s = 0u; s < spatialK; s++) {
      let theta = baseAngle + (f32(s) + randF32(&rng)) * (6.28318530718 * invK);
      let rFrac = sqrt((f32(s) + randF32(&rng)) * invK);
      let distPx = max(1.0, rFrac * spatialRadius);
      let off = vec2i(i32(round(cos(theta) * distPx)), i32(round(sin(theta) * distPx)));

      var slotValid = !(off.x == 0 && off.y == 0);
      let nPx = px + off;
      if (slotValid) {
        slotValid = nPx.x >= 0 && nPx.x < i32(renderW) && nPx.y >= 0 && nPx.y < i32(renderH);
      }

      var nbZ: f32 = 0.0;
      var nbN = vec3f(0.0);
      if (slotValid) {
        let geomN = textureLoad(geomCurrTex, nPx, 0);
        nbZ = geomN.w;
        nbN = geomN.xyz;
        slotValid = nbZ > 0.0
          && dot(curN, nbN) > 0.90
          && (abs(nbZ - curZ) / max(curZ, 1e-4) < maxRelDepth);
      }

      var nbWorldPos = vec3f(0.0);
      var nbMat = vec4f(0.0);
      var nbAlbRaw = vec4f(0.0);
      var nbRough: f32 = 0.5;
      if (slotValid) {
        let nbUV = (vec2f(f32(nPx.x) + 0.5, f32(nPx.y) + 0.5) + params.jitterInfo.xy) * params.renderInfo.zw;
        nbWorldPos = reconstructWorldPos(
          nbUV,
          nbZ,
          params.eyeTanHalf.xyz,
          params.fwdAspect.xyz,
          params.rightNear.xyz,
          params.upFar.xyz,
          params.eyeTanHalf.w,
          params.fwdAspect.w,
        );
        if (abs(dot(nbWorldPos - curWorldPos, curN)) > maxPlaneDist) {
          slotValid = false;
        } else {
          nbMat = textureLoad(materialTex, min(nPx, matLim), 0);
          nbAlbRaw = textureLoad(albedoTex, min(nPx, albLim), 0);
          let nbTag = decodeSurfTagNorm(nbMat.a);
          let nbLod = decodeLodLevelNorm(nbAlbRaw.a);
          let spLodTagged = curLod < 16u && nbLod < 16u;
          let spLodDiff = select(0u, u32(abs(i32(curLod) - i32(nbLod))), spLodTagged);
          let spAdjLod = lodAware && spLodTagged && spLodDiff == 1u;
          nbRough = clamp(nbMat.r, 0.045, 1.0);
          if (
            (lodAware && spLodTagged && spLodDiff >= 2u)
            || (!spAdjLod && curTag > 0u && nbTag > 0u && curTag != nbTag)
            || (spAdjLod && dot(curN, nbN) < 0.96)
            || abs(nbRough - curRough) > 0.35
          ) {
            slotValid = false;
          }
        }
      }

      var rNb: Reservoir;
      var nbM: u32 = 0u;
      if (slotValid) {
        let nbIdx = u32(nPx.y) * params.sizeU.x + u32(nPx.x);
        rNb = reservoirIn[nbIdx];
        nbM = rNb.M & 0x3fffffffu;
        if (nbM == 0u) {
          slotValid = false;
        }
      }

      if (!slotValid) {
        mis0Accum += 1.0;
        continue;
      }

      let ci = f32(nbM);
      let nbV = normalize(params.eyeTanHalf.xyz - nbWorldPos);
      let nbAlbedo = select(max(nbAlbRaw.rgb, vec3f(0.0)), max(nbAlbRaw.rgb, vec3f(0.04)), isScene);
      let nbMetal = clamp(nbMat.g, 0.0, 1.0);
      let nbWet = clamp(nbMat.b, 0.0, 1.0);

      // Canonical center MIS contribution paired against this neighbor.
      var p0AtI: f32 = 0.0;
      if (curEvalOk) {
        p0AtI = restirTargetPdfMode(l0, nbWorldPos, nbN, nbV, nbAlbedo, nbRough, nbMetal, nbWet, wetness, isScene);
        let denom0 = c0 * p0At0 + fK * ci * p0AtI;
        mis0Accum += select(1.0, (c0 * p0At0) / denom0, denom0 > 1e-12);
      } else {
        mis0Accum += 1.0;
      }

      // Spatial neighbor contribution.
      let nbY = rNb.y;
      let nbW = restirCleanWeight(bitcast<f32>(rNb.wSum));
      if (nbY == RESTIR_INVALID_LIGHT || nbY >= lightCount || nbW <= 0.0) { continue; }

      var pAt0: f32 = 0.0;
      var pAtI: f32 = 0.0;
      if (curEvalOk && nbY == curY) {
        pAt0 = p0At0;
        pAtI = p0AtI;
      } else {
        let lNb = lights[nbY];
        pAt0 = restirTargetPdfMode(lNb, curWorldPos, curN, curV, curAlbedo, curRough, curMetal, curWet, wetness, isScene);
        if (pAt0 > RESTIR_PHAT_EPS) {
          pAtI = restirTargetPdfMode(lNb, nbWorldPos, nbN, nbV, nbAlbedo, nbRough, nbMetal, nbWet, wetness, isScene);
        }
      }
      if (pAt0 <= RESTIR_PHAT_EPS || pAtI <= RESTIR_PHAT_EPS) { continue; }

      let denomI = c0 * pAt0 + fK * ci * pAtI;
      if (denomI <= 1e-12) { continue; }

      let misI = (ci * pAtI) / denomI;
      let wI = misI * pAt0 * nbW;
      if (wI > 0.0) {
        wSum += wI;
        if (randF32(&rng) * wSum < wI) {
          outY = nbY;
          winPHat = pAt0;
          outVis = restirUnpackVisible(rNb.ageFlags);
          outSampleId = restirUnpackFrameTag(rNb.ageFlags);
          fromNeighbor = true;
        }
      }
    }

    // Stream canonical center sample once its exact Pairwise MIS weight is accumulated.
    if (curEvalOk) {
      let mis0 = mis0Accum * invK;
      let w0 = mis0 * p0At0 * curW;
      if (w0 > 0.0) {
        wSum += w0;
        if (randF32(&rng) * wSum < w0) {
          outY = curY;
          winPHat = p0At0;
          outVis = curVis;
          outSampleId = curSampleId;
          fromNeighbor = false;
        }
      }
    }

    if (outY != RESTIR_INVALID_LIGHT && winPHat > RESTIR_PHAT_EPS && wSum > 0.0) {
      outW = restirCleanWeight(wSum / winPHat);
    }
  }

  // Final visibility validation ray whenever adopting a spatial neighbor's light (eliminates
  // shadow smearing and light bleed across corners and walls while preserving soft penumbras).
  if (outY != RESTIR_INVALID_LIGHT && outY < lightCount && outW > 0.0) {
    let winLight = lights[outY];
    let hasArea = restirSourceRadius(winLight, isScene) > 1e-4;
    let sameVerifiedPoint = !fromNeighbor
      || (curVis && outY == curY && (!hasArea || outSampleId == curSampleId));
    if (!sameVerifiedPoint || !outVis) {
      let vis = traceLightVisibility(curWorldPos, curN, winLight, params.tuning.x, outSampleId, isScene);
      if (vis <= 0.001) {
        outW = 0.0;
        outVis = false;
      } else {
        outW = restirCleanWeight(outW * vis);
        outVis = true;
      }
    }
  }

  if (isScene) {
    var diffIrr = vec3f(0.0);
    var specRgb = vec3f(0.0);
    if (outY != RESTIR_INVALID_LIGHT && outY < lightCount && outW > 0.0) {
      let effW = min(outW, 64.0);
      let ev = evalRestirLightScene(lights[outY], curWorldPos, curN, curV, curAlbedo, curRough, curMetal, curWet, wetness);
      diffIrr = restirCleanRgb(ev.diffuse * effW);
      specRgb = restirCleanRgb(ev.specular * effW);
    }
    let specLum = min(max(restirLuma(specRgb), 0.0), 65000.0);
    textureStore(outputTex, px, vec4f(diffIrr, specLum));
    // Encode confirmed temporal visibility transition OR active edit-region disocclusion in specOutputTex.a (0 = reject denoiser history).
    let rejectDenoiseHist = curVisInvalidated || (lodAware && restirPointInEdit(curWorldPos));
    textureStore(specOutputTex, px, vec4f(specRgb, select(1.0, 0.0, rejectDenoiseHist)));
    return;
  }

  var directRgb = vec3f(0.0);
  if (outY != RESTIR_INVALID_LIGHT && outY < lightCount && outW > 0.0) {
    let shaded = evalRestirLightGGX(lights[outY], curWorldPos, curN, curV, curAlbedo, curRough, curMetal);
    directRgb = restirCleanRgb(shaded * outW);
  }
  textureStore(outputTex, px, vec4f(directRgb, 1.0));
}
`
}

export function buildSceneDenoiseTempWgsl(): string {
  return /* wgsl */ `
${COMMON_COMPUTE_WGSL}
${DEFAULT_OCCLUSION_WGSL}

@group(0) @binding(0) var<uniform> params: RestirParams;
@group(0) @binding(1) var rawTex: texture_2d<f32>;
@group(0) @binding(2) var histIn: texture_2d<f32>;
@group(0) @binding(3) var geomCurr: texture_2d<f32>;
@group(0) @binding(4) var geomPrev: texture_2d<f32>;
@group(0) @binding(5) var velTex: texture_2d<f32>;
@group(0) @binding(6) var histOut: texture_storage_2d<rgba16float, write>;
@group(0) @binding(7) var tagCurrTex: texture_2d<f32>;
@group(0) @binding(8) var tagPrevTex: texture_2d<f32>;
@group(0) @binding(9) var rawSpecTex: texture_2d<f32>;
@group(0) @binding(10) var histSpecIn: texture_2d<f32>;
@group(0) @binding(11) var histSpecOut: texture_storage_2d<rgba16float, write>;

@compute @workgroup_size(8, 8, 1)
fn cs_restir_denoise_temp(@builtin(global_invocation_id) gid: vec3u) {
  let renderW = i32(params.sizeU.z);
  let renderH = i32(params.sizeU.w);
  let px = vec2i(i32(gid.x), i32(gid.y));
  if (px.x >= renderW || px.y >= renderH) { return; }

  let gC = textureLoad(geomCurr, px, 0);
  let curZ = gC.w;
  if (curZ <= 0.0) {
    textureStore(histOut, px, vec4f(0.0));
    textureStore(histSpecOut, px, vec4f(0.0));
    return;
  }
  let curN = gC.xyz;
  let tagCurRaw = textureLoad(tagCurrTex, px, 0);
  let curTag = decodeSurfTagNorm(tagCurRaw.r);
  let curLod = decodeLodLevelNorm(tagCurRaw.g);
  let lodAware = (params.configU.w & ${FLAG_LOD_DISOCC_AWARE}u) != 0u;
  let rawC = max(textureLoad(rawTex, px, 0), vec4f(0.0));
  let rawSpecFull = textureLoad(rawSpecTex, px, 0);
  let visInvalidated = rawSpecFull.a < 0.5;
  let rawS = max(rawSpecFull.rgb, vec3f(0.0));

  // Center-excluding 3x3 same-plane neighborhood firefly clamp (kills isolated high-weight spikes
  // without letting the spike contaminate its own threshold or shifting colored specular chromaticity).
  var meanV = vec4f(0.0);
  var meanS = vec3f(0.0);
  var wMean = 0.0;
  for (var dy = -1; dy <= 1; dy++) {
    for (var dx = -1; dx <= 1; dx++) {
      if (dx == 0 && dy == 0) { continue; }
      let q = px + vec2i(dx, dy);
      if (q.x < 0 || q.y < 0 || q.x >= renderW || q.y >= renderH) { continue; }
      let gQ = textureLoad(geomCurr, q, 0);
      if (gQ.w <= 0.0 || dot(curN, gQ.xyz) < 0.88) { continue; }
      let qTag = decodeSurfTagNorm(textureLoad(tagCurrTex, q, 0).r);
      if (curTag > 0u && qTag > 0u && curTag != qTag) { continue; }
      if (abs(gQ.w - curZ) / max(curZ, 1.0) > 0.045) { continue; }
      meanV += max(textureLoad(rawTex, q, 0), vec4f(0.0));
      meanS += max(textureLoad(rawSpecTex, q, 0).rgb, vec3f(0.0));
      wMean += 1.0;
    }
  }
  var curV = rawC;
  var curSpec = rawS;
  if (wMean >= 2.0) {
    let avgV = meanV / wMean;
    let avgS = meanS / wMean;
    let avgL = restirLuma(avgV.rgb);
    let curL = restirLuma(rawC.rgb);
    let maxL = avgL * 5.0 + 0.5;
    let avgSL = restirLuma(avgS);
    let curSL = restirLuma(rawS);
    let maxSL = avgSL * 5.0 + 1.0;
    if (curL > maxL && curL > 1e-4) {
      curV = vec4f(rawC.rgb * (maxL / curL), rawC.a);
    }
    if (curSL > maxSL && curSL > 1e-4) {
      curSpec = rawS * (maxSL / curSL);
    }
    curV.a = min(curV.a, maxSL);
  }

  let hasHistory = (params.configU.w & ${FLAG_HAS_HISTORY}u) != 0u;
  if (!hasHistory || visInvalidated || params.prevRenderInfo.x < 0.5 || params.prevRenderInfo.y < 0.5) {
    textureStore(histOut, px, curV);
    textureStore(histSpecOut, px, vec4f(curSpec, 1.0));
    return;
  }

  let curUV = (vec2f(px) + 0.5) * params.renderInfo.zw;
  let velRaw = textureLoad(velTex, px, 0).xy;
  let velOk = all(velRaw >= vec2f(-100.0)) && all(velRaw <= vec2f(100.0));
  let prevUV = curUV + select(vec2f(0.0), velRaw, velOk);
  if (any(prevUV < vec2f(0.0)) || any(prevUV >= vec2f(1.0))) {
    textureStore(histOut, px, curV);
    textureStore(histSpecOut, px, vec4f(curSpec, 1.0));
    return;
  }

  // Each tap is compared with the depth this surface had last frame, as the reservoirs' temporal reuse does (#1681):
  // against this frame's depth a still wall the camera closes on by over 5 % a frame lost every tap.
  let curJitterUV = (vec2f(px) + 0.5 + params.jitterInfo.xy) * params.renderInfo.zw;
  let curWorldPos = reconstructWorldPos(curJitterUV, curZ, params.eyeTanHalf.xyz, params.fwdAspect.xyz,
    params.rightNear.xyz, params.upFar.xyz, params.eyeTanHalf.w, params.fwdAspect.w);
  let expectedPrevZ = restirExpectedPrevZ(curWorldPos, curZ, curJitterUV + select(vec2f(0.0), velRaw, velOk));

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
  let offs = array<vec2i, 4>(vec2i(0, 0), vec2i(1, 0), vec2i(0, 1), vec2i(1, 1));
  var sumH = vec4f(0.0);
  var sumHS = vec3f(0.0);
  var sumW = 0.0;
  for (var i = 0u; i < 4u; i++) {
    let tc = baseI + offs[i];
    if (tc.x < 0 || tc.y < 0 || tc.x >= prevSizeI.x || tc.y >= prevSizeI.y) { continue; }
    let gP = textureLoad(geomPrev, tc, 0);
    if (gP.w <= 0.0) { continue; }
    let tagPrevRaw = textureLoad(tagPrevTex, tc, 0);
    let pTag = decodeSurfTagNorm(tagPrevRaw.r);
    let pLod = decodeLodLevelNorm(tagPrevRaw.g);
    let lodTagged = curLod < 16u && pLod < 16u;
    let lodDiff = select(0u, u32(abs(i32(curLod) - i32(pLod))), lodTagged);
    let isAdjLod = lodAware && lodTagged && lodDiff == 1u;
    if (lodAware && lodTagged && lodDiff >= 2u) { continue; }
    if (!isAdjLod && curTag > 0u && pTag > 0u && curTag != pTag) { continue; }
    if (dot(curN, gP.xyz) < select(0.88, 0.95, isAdjLod)) { continue; }
    if (!restirSameDepthLod(gP.w, expectedPrevZ, max(curLod, pLod), isAdjLod)) { continue; }
    let w = bW[i] * select(1.0, 0.65, isAdjLod);
    sumH += max(textureLoad(histIn, tc, 0), vec4f(0.0)) * w;
    sumHS += max(textureLoad(histSpecIn, tc, 0).rgb, vec3f(0.0)) * w;
    sumW += w;
  }
  if (sumW > 0.01) {
    let prevV = sumH / sumW;
    let prevS = sumHS / sumW;
    // Fast EMA (0.24 a frame at 60 Hz for diffuse, 1.25x faster for specular) smooths 1-spp chromatic
    // variance while keeping moving headlights, taillights, and wet-asphalt streaks crisp and ghost-free.
    let diffAlpha = params.clusterFloat.z;
    let specAlpha = min(1.0, diffAlpha * 1.25);
    textureStore(histOut, px, mix(prevV, curV, diffAlpha));
    textureStore(histSpecOut, px, vec4f(mix(prevS, curSpec, specAlpha), 1.0));
  } else {
    textureStore(histOut, px, curV);
    textureStore(histSpecOut, px, vec4f(curSpec, 1.0));
  }
}
`
}

export function buildSceneDenoiseAtrousWgsl(): string {
  return /* wgsl */ `
struct DenoiseCfg {
  // x: renderW, y: renderH, z: stepSize (1 or 2), w: pad
  info: vec4i,
}

@group(0) @binding(0) var<uniform> cfg: DenoiseCfg;
@group(0) @binding(1) var srcTex: texture_2d<f32>;
@group(0) @binding(2) var geomCurr: texture_2d<f32>;
@group(0) @binding(3) var dstTex: texture_storage_2d<rgba16float, write>;
@group(0) @binding(4) var tagCurrTex: texture_2d<f32>;
@group(0) @binding(5) var srcSpecTex: texture_2d<f32>;
@group(0) @binding(6) var dstSpecTex: texture_storage_2d<rgba16float, write>;

fn decodeAtrousTagNorm(val: f32) -> u32 {
  return u32(floor(clamp(val, 0.0, 1.0) * 255.0 + 0.5));
}

@compute @workgroup_size(8, 8, 1)
fn cs_restir_denoise_atrous(@builtin(global_invocation_id) gid: vec3u) {
  let renderW = cfg.info.x;
  let renderH = cfg.info.y;
  let stepSz = cfg.info.z;
  let px = vec2i(i32(gid.x), i32(gid.y));
  if (px.x >= renderW || px.y >= renderH) { return; }

  let gC = textureLoad(geomCurr, px, 0);
  let curZ = gC.w;
  if (curZ <= 0.0) {
    textureStore(dstTex, px, vec4f(0.0));
    textureStore(dstSpecTex, px, vec4f(0.0));
    return;
  }
  let curN = gC.xyz;
  let curTag = decodeAtrousTagNorm(textureLoad(tagCurrTex, px, 0).r);
  let invSigZ = 1.0 / max(curZ * 0.025, 1.2);
  let k1d = array<f32, 3>(0.375, 0.25, 0.0625);

  let c0 = max(textureLoad(srcTex, px, 0), vec4f(0.0));
  let s0 = max(textureLoad(srcSpecTex, px, 0).rgb, vec3f(0.0));
  let w0 = k1d[0] * k1d[0];
  var sumV = c0 * w0;
  var sumS = s0 * w0;
  var sumW = w0;

  for (var dy = -2; dy <= 2; dy++) {
    let ky = k1d[abs(dy)];
    for (var dx = -2; dx <= 2; dx++) {
      if (dx == 0 && dy == 0) { continue; }
      let q = px + vec2i(dx * stepSz, dy * stepSz);
      if (q.x < 0 || q.y < 0 || q.x >= renderW || q.y >= renderH) { continue; }
      let gQ = textureLoad(geomCurr, q, 0);
      if (gQ.w <= 0.0) { continue; }
      let qTag = decodeAtrousTagNorm(textureLoad(tagCurrTex, q, 0).r);
      if (curTag > 0u && qTag > 0u && curTag != qTag) { continue; }
      let nd = dot(curN, gQ.xyz);
      if (nd < 0.85) { continue; }
      let nd2 = nd * nd;
      let nd4 = nd2 * nd2;
      let nd8 = nd4 * nd4;
      let wN = nd8 * nd8 * nd8 * nd8;
      let dz = abs(gQ.w - curZ);
      let wZ = exp(-dz * invSigZ);
      let w = k1d[abs(dx)] * ky * wN * wZ;
      if (w > 1e-5) {
        sumV += max(textureLoad(srcTex, q, 0), vec4f(0.0)) * w;
        sumS += max(textureLoad(srcSpecTex, q, 0).rgb, vec3f(0.0)) * w;
        sumW += w;
      }
    }
  }

  let invW = 1.0 / max(sumW, 1e-6);
  let outV = sumV * invW;
  let outS = sumS * invW;
  textureStore(dstTex, px, min(max(outV, vec4f(0.0)), vec4f(65000.0)));
  textureStore(dstSpecTex, px, vec4f(min(max(outS, vec3f(0.0)), vec3f(65000.0)), 1.0));
}
`
}
