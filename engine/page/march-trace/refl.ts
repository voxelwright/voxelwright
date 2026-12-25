// Split reflections: classify, trace and denoise compute passes and the env probe (#1603: split from march-trace.ts).
import type { World } from '../world.ts'
import { fineCellWgsl, treeCommonWgsl, VIS_PACK_WGSL, VIS_SURF_TAG_WGSL } from './common.ts'
import { LOCAL_LIGHTS_STRUCT, localLightsEval } from '../lights.ts'
import { NEON_LIGHT } from '../march/materials.ts'
import { WET_LAMP_WGSL } from '../lamp-reflections.ts'
import { SKY_LUT_WGSL, skyLutBindings, STYLE_C_WATER_NORMAL_WGSL, wgslF32, STYLE_C_WATER_REFL } from '../march-shade-wgsl.ts'
import { ASPHALT_WET_WGSL } from '../asphalt-look.ts'
import { RAIN_PUDDLE_WGSL } from './sky.ts'
import { STYLE_C, warmWindowWgsl, nightGlowAtWgsl } from '../style.ts'
import { UPPER_WINDOW_CI_MIN } from '../upper-window.ts'
import { CUBE_FACE_DIR_WGSL, ENV_PROBE_SIZE } from '../env-probe.ts'
import { GI_ALBEDO_LIFT_WGSL, GI_BOUNCE_FEEDBACK, GI_SKY_GAIN, GI_SUN_GAIN, giSpecularBindings, RADIANCE_AT_WGSL } from '../gi/sample.ts'
import { ROUGH_REFL_FROM, ROUGH_REFL_FULL, ROUGH_REFL_POOL } from '../rough-refl.ts'
import { SHADE_CLASS_WGSL } from '../march-shade/shade-class.ts'
import { SHADE_TILE_BUCKET_WGSL } from '../march-shade/tile-lists.ts'

export interface ReflCodeDeps {
  GLOBALS: string
  LIGHT: string
  GLASS: string
  AIR: string
  NOISE: string
  LANDMARK_LIGHT: string
  sunlitText: (marks: boolean) => string
  PANE_LIGHT: number
  LIT_LETTERS: number
  EDITS: number
  TRIES: number
}
// Stage 3 of the module below, the whole of `cs_refl_denoise`. Shared with the entry point that also carries the lamps.
const REFL_DENOISE_BODY = /* wgsl */ `  let hpx = gid.xy;
  if (hpx.x >= rp.dims.z || hpx.y >= rp.dims.w) { return; }
  let rawC = textureLoad(reflRawIn, vec2i(hpx), 0);
  if (rawC.a < 0.0) {
    textureStore(reflHistOut, vec2i(hpx), vec4f(0.0, 0.0, 0.0, -1.0));
    textureStore(reflMetaOut, vec2i(hpx), vec4f(0.0));
    return;
  }

  let bayerStart = rp.state.x & 3u;
  let maxFull = vec2u(rp.dims.x - 1u, rp.dims.y - 1u);
  var fpx = min(hpx * 2u + bayerSubOffset(bayerStart), maxFull);
  var v0C = textureLoad(vis0Tex, vec2i(fpx), 0);
  var v1C = textureLoad(vis1Tex, vec2i(fpx), 0);
  var clsC = classifyPixel(fpx, v0C, v1C, false);
  if (!clsC.hitRefl) {
    for (var s = 1u; s < 4u; s++) {
      let sub = (bayerStart + s) & 3u;
      let candPx = min(hpx * 2u + bayerSubOffset(sub), maxFull);
      let cv0 = textureLoad(vis0Tex, vec2i(candPx), 0);
      let cv1 = textureLoad(vis1Tex, vec2i(candPx), 0);
      let ccls = classifyPixel(candPx, cv0, cv1, false);
      if (ccls.hitRefl) {
        fpx = candPx; v0C = cv0; v1C = cv1; clsC = ccls;
        break;
      }
    }
  }
  let rdC = reflRayAt(fpx);
  let hitT = max(v1C.x, 0.0);
  let linZ = max(hitT * dot(rdC, g.forward), 1.0);
  let curTag = f32(visSurfTag(v0C, true));
  let effRough = clamp(clsC.effRough, 0.045, 1.0);
  let isSharp = effRough < 0.08;

  // 3x3 visSurfTag plane-ID + depth spatial filter & variance moments.
  let maxH = vec2i(i32(rp.dims.z) - 1, i32(rp.dims.w) - 1);
  let invZSig = 1.0 / max(linZ * 0.08, 1.5);
  let neighborGain = select(1.0, 0.14, isSharp);
  var sumCol = rawC.rgb;
  var sumW = 1.0;
  var m1 = rawC.rgb;
  var m2 = rawC.rgb * rawC.rgb;
  var mW = 1.0;

  for (var oy = -1; oy <= 1; oy++) {
    for (var ox = -1; ox <= 1; ox++) {
      if (ox == 0 && oy == 0) { continue; }
      let nCoord = clamp(vec2i(hpx) + vec2i(ox, oy), vec2i(0), maxH);
      let nRaw = textureLoad(reflRawIn, nCoord, 0);
      if (nRaw.a < 0.0) { continue; }
      let nfpx = min(vec2u(nCoord) * 2u + bayerSubOffset(bayerStart), maxFull);
      let v0N = textureLoad(vis0Tex, vec2i(nfpx), 0);
      let planeW = sameVoxelPlane(v0C, v0N);
      if (planeW <= 0.1) { continue; }
      let v1N = textureLoad(vis1Tex, vec2i(nfpx), 0);
      if (v1N.x < 0.0) { continue; }
      let nLinZ = max(v1N.x * dot(reflRayAt(nfpx), g.forward), 1.0);
      let dzW = exp(-abs(nLinZ - linZ) * invZSig);
      let kern = select(0.55, 0.80, ox == 0 || oy == 0);
      let w = kern * planeW * dzW * neighborGain;
      sumCol += nRaw.rgb * w;
      sumW += w;
      let mw = planeW * dzW;
      m1 += nRaw.rgb * mw;
      m2 += (nRaw.rgb * nRaw.rgb) * mw;
      mW += mw;
    }
  }
  let spatCol = sumCol / max(sumW, 1e-4);
  let meanCol = m1 / max(mW, 1e-4);
  let variance = max(m2 / max(mW, 1e-4) - meanCol * meanCol, vec3f(0.0));
  let sigma = sqrt(variance);

  // Temporal reprojection using virtual reflection path (hit.t + reflT) with surface-point fallback and plane-ID validation.
  var outCol = spatCol;
  var outReflT = rawC.a;
  var outLen = 1.0;
  if (rp.state.y != 0u && shadeExtra.info.x >= 0.5 && rp.prevDims.x >= 1.0 && rp.prevDims.y >= 1.0) {
    let prevMax = max(vec2i(rp.prevDims.xy) - vec2i(1), vec2i(0));
    var histValid = false;
    var prevHist = vec4f(0.0);
    var prevMeta = vec4f(0.0);

    // 1. Virtual reflection path (hit.t + reflT) tracks reflected parallax across smooth & moderately glossy planes.
    let useVirt = rawC.a >= 0.0 && effRough < 0.30;
    if (useVirt) {
      let virtDist = select(hitT + 20000.0, hitT + min(rawC.a, 20000.0), rawC.a < 59000.0);
      let vClip = shadeExtra.prevViewProj * vec4f(g.eye + rdC * virtDist, 1.0);
      if (vClip.w > 1e-4) {
        let vNdc = vClip.xy / vClip.w;
        let vUV = vec2f(vNdc.x * 0.5 + 0.5, 0.5 - vNdc.y * 0.5);
        if (all(vUV >= vec2f(0.0)) && all(vUV < vec2f(1.0))) {
          let pCoord = clamp(vec2i(floor(vUV * rp.prevDims.xy)), vec2i(0), prevMax);
          let hTap = textureLoad(reflHistIn, pCoord, 0);
          let mTap = textureLoad(reflMetaIn, pCoord, 0);
          if (hTap.a >= 0.0 && mTap.b > 0.5 && abs(mTap.r - curTag) < 0.5 && abs(mTap.g - linZ) < max(linZ * 0.14, 2.5)) {
            histValid = true;
            prevHist = hTap;
            prevMeta = mTap;
          }
        }
      }
    }
    // 2. Fallback to surface-point reprojection for rough GGX lobes or window-edge parallax clips.
    if (!histValid) {
      let sClip = shadeExtra.prevViewProj * vec4f(g.eye + rdC * hitT, 1.0);
      if (sClip.w > 1e-4) {
        let sNdc = sClip.xy / sClip.w;
        let sUV = vec2f(sNdc.x * 0.5 + 0.5, 0.5 - sNdc.y * 0.5);
        if (all(sUV >= vec2f(0.0)) && all(sUV < vec2f(1.0))) {
          let pCoord = clamp(vec2i(floor(sUV * rp.prevDims.xy)), vec2i(0), prevMax);
          let hTap = textureLoad(reflHistIn, pCoord, 0);
          let mTap = textureLoad(reflMetaIn, pCoord, 0);
          if (hTap.a >= 0.0 && mTap.b > 0.5 && abs(mTap.r - curTag) < 0.5 && abs(mTap.g - linZ) < max(linZ * 0.14, 2.5)) {
            histValid = true;
            prevHist = hTap;
            prevMeta = mTap;
          }
        }
      }
    }

    if (histValid) {
      let gamma = mix(1.35, 2.4, smoothstep(0.06, 0.35, effRough));
      let pad = vec3f(0.025) + meanCol * 0.04;
      let clamped = clamp(prevHist.rgb, max(meanCol - sigma * gamma - pad, vec3f(0.0)), meanCol + sigma * gamma + pad);
      let maxLen = mix(4.0, 12.0, smoothstep(0.05, 0.35, effRough));
      outLen = min(prevMeta.b + 1.0, maxLen);
      let alpha = 1.0 / outLen;
      outCol = mix(clamped, spatCol, alpha);
      if (prevHist.a >= 0.0 && prevHist.a < 59000.0 && rawC.a < 59000.0) {
        outReflT = mix(prevHist.a, rawC.a, 0.25);
      }
    }
  }

  textureStore(reflHistOut, vec2i(hpx), vec4f(min(max(outCol, vec3f(0.0)), vec3f(60000.0)), outReflT));
  textureStore(reflMetaOut, vec2i(hpx), vec4f(curTag, min(linZ, 65000.0), outLen, effRough));`

// ReSTIR's lamp specular in the reflections' denoiser (#2646, slice R3a). It is not added to `reflRaw`. That one is the
// light arriving along the mirror ray, scaled by the shade's Fresnel mask later and marked -1 where nothing was traced;
// the lamps' is already weighted by the BRDF and is there on matte surfaces, where that mask is 0 and nothing could
// divide it out. The two also sample different pixels of the half-res tile. So it has its own inputs and outputs.
const LAMP_SPEC_DENOISE_WGSL = /* wgsl */ `
struct LampFoldParams {
  // x: last frame's history is valid (0 or 1), y: the new frame's share of the blend, zw: unused
  cfg: vec4f,
}
@group(1) @binding(21) var<uniform> lampFold: LampFoldParams;
// ReSTIR's raw specular: rgb radiance, a 0 where this pixel's history must go.
@group(1) @binding(22) var lampRawIn: texture_2d<f32>;
@group(1) @binding(23) var halfGeomIn: texture_2d<f32>;
@group(1) @binding(24) var halfMatIn: texture_2d<f32>;
// rgb: denoised specular, a: the linear depth it was seen at (0: sky).
@group(1) @binding(25) var lampHistIn: texture_2d<f32>;
@group(1) @binding(26) var lampHistOut: texture_storage_2d<rgba16float, write>;
// The layer the shade reads.
@group(1) @binding(27) var lampSpecOut: texture_storage_2d<rgba16float, write>;

fn lampTag(c: vec2i) -> u32 {
  return u32(floor(clamp(textureLoad(halfMatIn, c, 0).a, 0.0, 1.0) * 255.0 + 0.5));
}

// How far a neighbour may lend its light: 0 on another plane, else ReSTIR's own normal and depth falloff.
fn lampEdge(q: vec2i, curN: vec3f, curZ: f32, curTag: u32) -> f32 {
  let geom = textureLoad(halfGeomIn, q, 0);
  let tag = lampTag(q);
  let nd = dot(curN, geom.xyz);
  var w = 0.0;
  if (geom.w > 0.0 && nd >= 0.85 && (curTag == 0u || tag == 0u || curTag == tag)) {
    let nd2 = nd * nd;
    let nd4 = nd2 * nd2;
    let nd8 = nd4 * nd4;
    w = nd8 * nd8 * nd8 * nd8 * exp(-abs(geom.w - curZ) / max(curZ * 0.025, 1.2));
  }
  return w;
}

// One 5x5 edge-stopping filter of this frame's specular, then a blend with last frame's at the same surface point.
fn denoiseLampSpec(hpx: vec2u) {
  let px = vec2i(hpx);
  let geom = textureLoad(halfGeomIn, px, 0);
  var outSpec = vec3f(0.0);
  if (geom.w > 0.0) {
    let curTag = lampTag(px);
    let maxH = vec2i(rp.dims.zw) - vec2i(1);

    // Single bright spikes are held to five times the mean of the pixels around them, the brightest left out.
    var ringSum = 0.0;
    var ringMax = 0.0;
    var ringN = 0.0;
    for (var ry = -1; ry <= 1; ry++) {
      for (var rx = -1; rx <= 1; rx++) {
        let q = px + vec2i(rx, ry);
        if (any(q < vec2i(0)) || any(q > maxH) || lampEdge(q, geom.xyz, geom.w, curTag) <= 0.0) { continue; }
        let lum = dot(max(textureLoad(lampRawIn, q, 0).rgb, vec3f(0.0)), vec3f(0.2126, 0.7152, 0.0722));
        ringSum += lum;
        ringMax = max(ringMax, lum);
        ringN += 1.0;
      }
    }
    let most = select(65000.0, (ringSum - ringMax) / max(ringN - 1.0, 1.0) * 5.0 + 1.0, ringN >= 3.0);

    let kern = array<f32, 3>(1.0, 0.85, 0.55);
    var sum = vec3f(0.0);
    var sum2 = vec3f(0.0);
    var sumW = 0.0;
    for (var dy = -2; dy <= 2; dy++) {
      for (var dx = -2; dx <= 2; dx++) {
        let q = px + vec2i(dx, dy);
        if (any(q < vec2i(0)) || any(q > maxH)) { continue; }
        let w = kern[abs(dx)] * kern[abs(dy)] * lampEdge(q, geom.xyz, geom.w, curTag);
        if (w <= 1e-5) { continue; }
        let raw = max(textureLoad(lampRawIn, q, 0).rgb, vec3f(0.0));
        let lum = dot(raw, vec3f(0.2126, 0.7152, 0.0722));
        let c = raw * min(1.0, most / max(lum, 1e-4));
        sum += c * w;
        sum2 += c * c * w;
        sumW += w;
      }
    }
    let mean = sum / max(sumW, 1e-4);
    outSpec = mean;

    let keep = lampFold.cfg.x > 0.5 && textureLoad(lampRawIn, px, 0).a >= 0.5;
    if (keep && shadeExtra.info.x >= 0.5 && rp.prevDims.x >= 1.0 && rp.prevDims.y >= 1.0) {
      // The half-res tile's first pixel is the one the half G-buffer and ReSTIR shaded. Last frame's clip w is the
      // linear depth this point had then, so a camera closing on a still wall keeps its history.
      let fpx = hpx * 2u;
      let rd = reflRayAt(fpx);
      let clip = shadeExtra.prevViewProj * vec4f(g.eye + rd * (geom.w / max(dot(rd, g.forward), 1e-3)), 1.0);
      if (clip.w > 1e-4) {
        let ndc = clip.xy / clip.w;
        let jitUV = (vec2f(fpx) + vec2f(0.5) + shadeExtra.jitter.xy) / g.res;
        let moved = vec2f(ndc.x * 0.5 + 0.5, 0.5 - ndc.y * 0.5) - jitUV;
        let prevUV = (vec2f(px) + vec2f(0.5)) / vec2f(rp.dims.zw) + moved;
        let prevPos = prevUV * rp.prevDims.xy - vec2f(0.5);
        let base = vec2i(floor(prevPos));
        let f = prevPos - vec2f(base);
        let prevMax = vec2i(rp.prevDims.xy) - vec2i(1);
        var histSum = vec3f(0.0);
        var histW = 0.0;
        for (var i = 0; i < 4; i++) {
          let o = vec2i(i & 1, i >> 1u);
          let tc = base + o;
          if (any(tc < vec2i(0)) || any(tc > prevMax)) { continue; }
          let h = textureLoad(lampHistIn, tc, 0);
          if (h.a <= 0.0 || abs(h.a - clip.w) > clip.w * 0.05) { continue; }
          let w = select(1.0 - f.x, f.x, o.x == 1) * select(1.0 - f.y, f.y, o.y == 1);
          histSum += max(h.rgb, vec3f(0.0)) * w;
          histW += w;
        }
        if (histW > 0.01) {
          // Depth alone validates the history, so it is also held to the range of this frame's neighbourhood.
          let sigma = sqrt(max(sum2 / max(sumW, 1e-4) - mean * mean, vec3f(0.0)));
          let pad = sigma * 2.4 + mean * 0.04 + vec3f(0.025);
          let hist = clamp(histSum / histW, max(mean - pad, vec3f(0.0)), mean + pad);
          outSpec = mix(hist, mean, lampFold.cfg.y);
        }
      }
    }
  }
  outSpec = min(outSpec, vec3f(65000.0));
  textureStore(lampHistOut, px, vec4f(outSpec, min(geom.w, 65000.0)));
  textureStore(lampSpecOut, px, vec4f(outSpec, 1.0));
}

// Stage 3 with the lamps: every half-res pixel has lamp light, so theirs runs before the reflections' early exit.
@compute @workgroup_size(8, 8, 1)
fn cs_refl_denoise_lamps(@builtin(global_invocation_id) gid: vec3u) {
  if (gid.x < rp.dims.z && gid.y < rp.dims.w) { denoiseLampSpec(gid.xy); }
${REFL_DENOISE_BODY}
}
`

/** The shade's gain on the sun (`shadePbrAo` in march/wgsl-lib.ts). */
const SHADE_SUN_GAIN = 3.6

/**
 * A rough ray's hit lit by the GI clipmap (#2646, slice R5). The hit is shaded as `reflLitHit` shades it but in the shade
 * of everything, which looks nothing up. What the clipmap holds over the open sky's share is added: the sun where it
 * falls, and the light of lamps and signs. That stands in for the sun map, the neon and the local lights' loop.
 */
const roughHitWgsl = (world: World) => /* wgsl */ `
${giSpecularBindings(3, 0)}
${GI_ALBEDO_LIFT_WGSL}${RADIANCE_AT_WGSL}
// Whether this pixel's ray takes the clipmap's light this frame: more of them do from one roughness to the other, and the
// denoiser blends the two, so no edge shows where the roughness crosses the band and no ray pays for both. A pool fades
// it out the same way.
fn roughHitShare(effRough: f32, wetPool: f32, hpx: vec2u, frame: u32) -> bool {
  let share = smoothstep(${wgslF32(ROUGH_REFL_FROM)}, ${wgslF32(ROUGH_REFL_FULL)}, effRough) * (1.0 - smoothstep(0.0, ${wgslF32(ROUGH_REFL_POOL)}, wetPool));
  return share > reflHash3i(vec3i(vec2i(hpx), i32(frame & 63u)), 97u);
}
// .a = 0: shade this hit in full. The clipmap holds nothing there, or the hit is itself a light, which it holds dimmed.
fn roughHitLight(ro: vec3f, rd: vec3f, hit: Hit) -> vec4f {
  let stuff = hit.kind & 15u;
  let p = ro + rd * hit.t;
  var n = hit.n;
  if (dot(n, n) < 0.5) { n = -rd; }
  var res = vec4f(0.0);
  if (stuff != 15u && !(NIGHT && g.weather.z > 0.0 && windowGlass(hit.kind))) { res = radianceAt(p + shadeExtra.anchorInfo.xyz, n); }
  if (res.a > 0.0) {
    let m = looks.material[stuff];
    let ci = (hit.kind >> 8u) & 255u;
    var albedo = m.colour;
    if (ci != 0u && !(stuff == 11u && ci >= ${UPPER_WINDOW_CI_MIN}u)) { albedo = looks.palette[ci].rgb; }
    let surfRough = select(m.rough, min(m.rough, 0.22), (hit.kind & 128u) != 0u);
    let surfMet = select(m.metallic, max(m.metallic, 0.65), stuff == 12u && (((hit.kind & 128u) != 0u) || ci == 0u));
    ${STYLE_C ? `nightGlowW = ${nightGlowAtWgsl('p', 10 * (1 << (world.options.fine ?? 0)), '0.14')};
    ` : ''}var col = shadePbr(albedo, n, rd, g.sun, 0.0, 1.0, surfRough, m.glow, surfMet);${STYLE_C ? ' nightGlowW = vec2f(0.0);' : ''}
    // From the voxel's lifted paint to this cell's own, less what an open sky alone would have put there: \`col\` has that.
    let paint = clamp(albedo, vec3f(0.0), vec3f(1.0));
    let unlift = min(paint / max(giLiftAlbedo(paint), vec3f(1e-3)), vec3f(1.0));
    let sky = g.lightFill.rgb * ((${wgslF32(GI_SKY_GAIN.base)} + ${wgslF32(GI_SKY_GAIN.day)} * g.day) * ${wgslF32(GI_BOUNCE_FEEDBACK)} * (0.75 + 0.25 * n.y));
    let over = max(res.rgb * unlift - paint * sky, vec3f(0.0));
    // By day that is the sun, brighter in the clipmap than in the shade. By night it is lamps and signs, as they are.
    let sunGain = ${wgslF32(SHADE_SUN_GAIN)} / (${wgslF32(GI_SUN_GAIN.base)} + ${wgslF32(GI_SUN_GAIN.day)} * g.day);
    col += over * mix(1.0, sunGain, smoothstep(0.0, 0.25, g.day));
    if (NIGHT && g.weather.z > 0.0) {
      // Landmarks and bridges light themselves, and the clipmap does not know them.
      let dark = g.weather.z;
      col += (landmarkLight(p, max(hit.t, 1.0) * g.pixel * 0.1) + landmarkLamp(p)) * clamp(dark * 3.0, 0.0, 1.0) + spanLight(p, n, albedo, 0.0) * clamp(dark * 1.25, 0.0, 1.0);
    }
    res = vec4f(col, 1.0);
  }
  return res;
}
`

/**
 * Generates Pass 1.6 — Compacted Material-Split Reflection Indirect Worklist + 2x2 Bayer Temporal Rough GGX Denoiser (#601).
 * Three compute entry points sharing one module and explicit bind group layouts (zero extra VRAM when gated off on phones):
 *   1. `cs_refl_classify` (the plan's `cs_surface`, #2646): scans half-res 2x2 tiles in Bayer phase order, skips
 *      matte/sky/dry-overhang tiles, and atomically compacts reflective/mirror/rough-GGX/wet-puddle tiles into
 *      `reflListRW` + `reflArgsRW`. From the same `vis0`/`vis1` read it writes the half-res G-buffer for GI and ReSTIR,
 *      and reduces each 8x8 half-res workgroup (one exact 16x16 full-res tile) into 5 disjoint shade-class tile lists
 *      (`tileListsRW` + `tileArgsRW` `DrawIndirectParameters`, slice S5). `rp.state.w` asks for the half G-buffer or
 *      reflection job, and `rp.tileInfo.w` toggles tile-list emission (`tileListsOff` in `engine.off`). Its four
 *      storage textures and six storage buffers stay within WebGPU's core baseline.
 *   2. `cs_refl_trace`: `dispatchWorkgroupsIndirect(reflArgsBuf, 0)` tracing only compacted reflective tiles with
 *      exact mirror or R2-rotated GGX lobe rays and shading via `litReflect` + Hillaire `skyBasePhys`.
 *   3. `cs_refl_denoise`: 3x3 `visSurfTag` plane-ID bilateral filter + virtual reflection path (`hit.t + reflT`)
 *      temporal reprojection with plane-ID validation and variance clamping into ping-pong `reflHistOut` / `reflMetaOut`.
 *
 * `lampFold` adds `cs_refl_denoise_lamps` (#2646, slice R3a): the third stage with ReSTIR's raw lamp specular filtered
 * beside the reflections. `roughClipmap` (slice R5) lights the hits of rough rays from the GI clipmap (`roughHitWgsl`),
 * which only `cs_refl_trace` binds, as group 3. Without either the text is the shipped module.
 */
export function reflCode(world: World, deps: ReflCodeDeps, useF16: boolean, lampFold = false, roughClipmap = false): string {
  const rough = (wgsl: string) => (roughClipmap ? wgsl : '')
  const fine = fineCellWgsl(deps.TRIES)
  const marchedRefl = `var hit = reflMarch(ro, rd, t0, level0, most, wide, spread, rough, eyed);${
    world.options.bricks ? `\n  if ((hit.kind & 64u) != 0u) { hit = refine(ro, rd, hit, most, wide, spread, rough, eyed); }` : ''
  }`
  return /* wgsl */ `${useF16 ? 'enable f16;\n' : ''}${deps.GLOBALS}
struct Material { colour: vec3f, wander: f32, rough: f32, mirror: f32, glow: f32, metallic: f32 }
struct Looks { palette: array<vec4f, 256>, material: array<Material, 16>, far: vec4f, cover: array<vec4u, 32>, wedge: vec4f, bear: vec4f, keep0: vec4f, keep1: vec4f, letters: array<vec4f, ${2 + 2 * deps.LIT_LETTERS}>, edits: array<vec4f, ${2 * deps.EDITS}> }
struct ShadeExtra {
  prevViewProj: mat4x4f,
  info: vec4f,
  jitter: vec4f,
  gtaoInfo: vec4f,
  atmoInfo: vec4f,
  skySunDir: vec4f,
  skyOvercast: vec4f,
  anchorInfo: vec4f,
  moonshotInfo: vec4f,
  patWet: vec4f,
  patWater0: vec4f,
  patWater1: vec4f,
  patGlint: vec4f,
  patPane: vec4f,
  patPaneS: vec4f,
  patDeep0: vec4f,
  patDeep1: vec4f,
  patDeep2: vec4f,
  patDeep3: vec4f,
  patDeep4: vec4f,
  patPuddle: vec4f,
  patRipple: vec4f,
  hover: vec4u,
  skyExposures: vec4f,
  // x: reflected-sky whitening (0 = off), y: Style C Bay water (0 = off), z: Style C foliage clean (0 = off), w: rain mode (-1 simple, 0 global, 1 local film).
  skyReflect: vec4f,
  trailOrigin: vec4f,
  trailParams: vec4f,
}
struct ReflParams {
  // x=fullW, y=fullH, z=reflW, w=reflH
  dims: vec4u,
  // x=frameIdx, y=temporalValid, z=shadowsFlag, w=flags (SURFACE_HALF_GBUF, SURFACE_REFL)
  state: vec4u,
  // xy=prevReflDims, zw=prevFullDims
  prevDims: vec4f,
  // x=tilesX, y=tilesY, z=tileMaxTiles, w=tileFlags (SURFACE_TILE_LISTS, SURFACE_TILE_MIRRORS)
  tileInfo: vec4u,
}
struct ReflArgsRW { wgX: atomic<u32>, wgY: atomic<u32>, wgZ: u32, count: atomic<u32> }
struct ReflArgsRO { wgX: u32, wgY: u32, wgZ: u32, count: u32 }
struct TileDrawArgsRW { vertexCount: u32, instanceCount: u32, firstVertex: u32, firstInstance: u32 }
const REFL_WG_X: u32 = 32768u;
struct EnvProbeParams {
  // xyz: probe origin in march anchor-relative fine cells, w: t0 start distance
  originT0: vec4f,
  // x: faceStart (0..5), y: faceCount (1..6, wraps 5 -> 0), z: shadowsFlag (0 or 1), w: face size (0 = legacy 64)
  faceInfo: vec4u,
  // x: fogStrength (0..1), yzw: linear RGB coastal fog tint
  fogInfo: vec4f,
}

@group(0) @binding(0) var<uniform> g: Globals;
@group(0) @binding(1) var<storage, read> pool: array<u32>;
@group(0) @binding(2) var<storage, read> top: array<u32>;
@group(0) @binding(3) var<uniform> looks: Looks;
@group(0) @binding(4) var sunMap: texture_2d_array<f32>;

@group(1) @binding(0) var<uniform> rp: ReflParams;
@group(1) @binding(1) var<uniform> shadeExtra: ShadeExtra;
@group(1) @binding(2) var vis0Tex: texture_2d<u32>;
@group(1) @binding(3) var vis1Tex: texture_2d<f32>;
@group(1) @binding(4) var<storage, read_write> reflArgsRW: ReflArgsRW;
@group(1) @binding(5) var<storage, read_write> reflListRW: array<u32>;
@group(1) @binding(6) var reflRawOut: texture_storage_2d<rgba16float, write>;
@group(1) @binding(7) var<storage, read> reflArgsRO: ReflArgsRO;
@group(1) @binding(8) var<storage, read> reflListRO: array<u32>;
@group(1) @binding(9) var reflRawIn: texture_2d<f32>;
@group(1) @binding(10) var reflHistIn: texture_2d<f32>;
@group(1) @binding(11) var reflMetaIn: texture_2d<f32>;
@group(1) @binding(12) var reflHistOut: texture_storage_2d<rgba16float, write>;
@group(1) @binding(13) var reflMetaOut: texture_storage_2d<rgba16float, write>;
@group(1) @binding(14) var<uniform> envProbeParams: EnvProbeParams;
@group(1) @binding(15) var envProbeOut: texture_storage_2d_array<rgba16float, write>;
${LOCAL_LIGHTS_STRUCT}
@group(1) @binding(16) var<uniform> localLights: LocalLights;
@group(1) @binding(17) var halfGeomOut: texture_storage_2d<rgba16float, write>;
@group(1) @binding(18) var halfVelOut: texture_storage_2d<rgba16float, write>;
@group(1) @binding(19) var halfMatAlbedoOut: texture_storage_2d_array<rgba8unorm, write>;
@group(1) @binding(20) var halfDepthOut: texture_storage_2d<r32float, write>;
@group(1) @binding(28) var<storage, read_write> tileArgsRW: array<TileDrawArgsRW, 5>;
@group(1) @binding(29) var<storage, read_write> tileListsRW: array<u32>;
@group(1) @binding(30) var<storage, read_write> tileGridRW: array<u32>;
${WET_LAMP_WGSL}
${localLightsEval({ withOcclusion: false, withWet: false })}

${SKY_LUT_WGSL}
${skyLutBindings(2, 0)}
${STYLE_C_WATER_NORMAL_WGSL}
${ASPHALT_WET_WGSL}

override NIGHT: bool = false;
override EMIT_TILE_LISTS: bool = true;

var<workgroup> wgReflCount: atomic<u32>;
var<workgroup> wgReflBase: u32;
var<workgroup> wgTileMask: atomic<u32>;
var<workgroup> wgSpanRows: array<u32, 1280>;

${SHADE_CLASS_WGSL}
${SHADE_TILE_BUCKET_WGSL}

${treeCommonWgsl(world)}
${VIS_PACK_WGSL}
${VIS_SURF_TAG_WGSL}
${deps.NOISE}
${RAIN_PUDDLE_WGSL}
${deps.GLASS}
${deps.AIR}
${deps.LIGHT}
${deps.LANDMARK_LIGHT}
${NEON_LIGHT}
${deps.sunlitText(!!world.options.fineSun)}

fn reflHash3i(c: vec3i, seed: u32) -> f32 {
  var h = (u32(c.x) * 73856093u) ^ (u32(c.y) * 19349663u) ^ (u32(c.z) * 83492791u) ^ (seed * 2654435761u);
  h = (h ^ (h >> 15u)) * 0x2c1b3c6du;
  h = (h ^ (h >> 12u)) * 0x297a2d39u;
  return f32((h ^ (h >> 15u)) >> 8u) / 16777216.0;
}
fn reflSoft(p: vec2f, seed: u32) -> f32 {
  let i0 = vec2i(floor(p)) & vec2i(2047);
  let i1 = (i0 + vec2i(1)) & vec2i(2047);
  let f = fract(p);
  let u = f * f * (3.0 - 2.0 * f);
  return mix(
    mix(reflHash3i(vec3i(i0.x, i0.y, 0), seed), reflHash3i(vec3i(i1.x, i0.y, 0), seed), u.x),
    mix(reflHash3i(vec3i(i0.x, i1.y, 0), seed), reflHash3i(vec3i(i1.x, i1.y, 0), seed), u.x),
    u.y,
  );
}
fn reflCloud(p: vec2f) -> f32 {
  var q = p;
  var sum = 0.0;
  var weight = 0.5;
  for (var o = 0; o < 4; o++) {
    sum += noise2(q) * weight;
    q = q * 2.03 + vec2f(17.3, 9.1);
    weight *= 0.5;
  }
  return sum;
}
fn reflSkyBasePhys(rd: vec3f) -> vec3f {
  let analytic = skyBaseRaw(rd) * g.skyGain.y;
  let lutBlend = shadeExtra.atmoInfo.x;
  if (lutBlend <= 0.001) { return analytic; }
  let physSun = shadeExtra.skySunDir.xyz;
  let expo = shadeExtra.skyExposures.y;
  var phys = sampleSkyView(rd, physSun) * expo;
  if (rd.y < 0.0) {
    let horiz = sampleSkyView(normalize(vec3f(rd.x, 0.015, rd.z)), physSun) * expo;
    phys = mix(phys, horiz * 0.72, clamp(-rd.y * 6.0, 0.0, 1.0));
  }
  phys = phys / (vec3f(1.0) + max(phys - vec3f(2.2), vec3f(0.0)) * 0.38);
  // Style C (#1051): the sky's cobalt hue is for the eye; reflections keep a pale sky by lifting each channel toward the brightest.
  let whiten = shadeExtra.skyReflect.x;
  if (whiten > 0.0) { phys = mix(phys, vec3f(max(phys.r, max(phys.g, phys.b))), whiten); }
  let dayFade = shadeExtra.skyOvercast.w;
  let ov = shadeExtra.skyOvercast.x;
  if (ov > 0.001) {
    let lum = dot(phys, vec3f(0.2126, 0.7152, 0.0722));
    let grey = mix(vec3f(0.022, 0.028, 0.044), vec3f(0.50, 0.57, 0.67), dayFade);
    phys = mix(phys, mix(vec3f(lum), grey, 0.78), ov * 0.90);
  }
  let up = clamp(rd.y, 0.0, 1.0);
  let nightFloor = mix(vec3f(0.020, 0.030, 0.054), vec3f(0.004, 0.007, 0.020), pow(up, 0.55));
  phys = max(phys, nightFloor * (1.0 - dayFade * 0.92));
  return mix(analytic, phys, lutBlend);
}
// Style C Bay water sky reflection (#1159): shared math with march-shade's skyWaterBasePhys so open Bay water has
// zero seam at the reflection trace cutoff and never inherits car-paint whitening.
fn reflSkyWaterBasePhys(rd: vec3f) -> vec3f {
  let liftRd = normalize(vec3f(rd.x, max(rd.y, 0.14), rd.z));
  let analytic = skyBaseRaw(liftRd) * g.skyGain.y * 0.90;
  let lutBlend = shadeExtra.atmoInfo.x;
  if (lutBlend <= 0.001) { return analytic; }
  let physSun = shadeExtra.skySunDir.xyz;
  let expo = shadeExtra.skyExposures.y * 0.90;
  var phys = sampleSkyView(liftRd, physSun) * expo;
  phys = phys / (vec3f(1.0) + max(phys - vec3f(2.2), vec3f(0.0)) * 0.38);
  // Gently calm cobalt extremes toward coastal azure so open Bay reflections never turn electric blue (#1159).
  let dayFade = shadeExtra.skyOvercast.w;
  let lum = dot(phys, vec3f(0.2126, 0.7152, 0.0722));
  phys = mix(phys, vec3f(lum * 0.80, lum * 1.02, lum * 1.14), 0.24 * dayFade);
  let ov = shadeExtra.skyOvercast.x;
  if (ov > 0.001) {
    let grey = mix(vec3f(0.022, 0.028, 0.044), vec3f(0.50, 0.57, 0.67), dayFade);
    phys = mix(phys, mix(vec3f(lum), grey, 0.78), ov * 0.90);
  }
  let up = clamp(liftRd.y, 0.0, 1.0);
  let nightFloor = mix(vec3f(0.020, 0.030, 0.054), vec3f(0.004, 0.007, 0.020), pow(up, 0.55));
  phys = max(phys, nightFloor * (1.0 - dayFade * 0.92));
  return mix(analytic, phys, lutBlend);
}
fn reflSky(rd: vec3f, cloudWeight: f32) -> vec3f {
  var col = max(reflSkyBasePhys(rd), vec3f(0.0));
  let toward = max(dot(rd, g.sun), 0.0);
  if (g.day > 0.0) {
    let haloScale = mix(1.0, mix(0.26, 0.08, g.low), shadeExtra.atmoInfo.x);
    let discScale = mix(1.0, mix(0.55, 0.18, g.low), shadeExtra.atmoInfo.x);
    col += min(g.lightSun.rgb * (pow(toward, 900.0) * g.cloudTintSun.a * discScale + pow(toward, 60.0) * 0.35 * haloScale) * g.day, vec3f(60000.0));
  }
  let moonVis = shadeExtra.gtaoInfo.w;
  if (g.day < 1.0 && g.moon.w >= 0.0 && moonVis > 0.0) {
    let r = (1.0 + g.air.w) * (1.0 + g.air.w);
    var disc = smoothstep(1.0 - 0.00025 * r, 1.0 - 0.0002 * r, toward);
    var halo = pow(toward, 400.0 / r) * 0.06;
    if (g.moon.w > 0.0) {
      let across = (rd - g.sun * toward) / (0.02 * (1.0 + g.air.w));
      let n = across - g.sun * sqrt(max(0.0, 1.0 - dot(across, across)));
      disc *= mix(0.05, 1.0, smoothstep(-0.04, 0.04, dot(n, g.moon.xyz)));
      halo *= 0.5 - 0.5 * dot(g.sun, g.moon.xyz);
    }
    col += vec3f(0.8, 0.86, 1.0) * (disc * 0.9 + halo) * (1.0 - g.day) * moonVis;
  }
  if (cloudWeight > 0.001 && rd.y > 0.015) {
    let eye = shadeExtra.anchorInfo.xyz + g.eye;
    let distSky = (15000.0 - eye.y) / rd.y;
    let at = (eye.xz + rd.xz * distSky) / 9000.0 + vec2f(g.time * 0.004, g.time * 0.0015);
    let thick = reflCloud(at);
    let softReflect = shadeExtra.atmoInfo.y > 0.5;
    let cover = smoothstep(select(0.45, 0.40, softReflect), select(0.64, 0.74, softReflect), thick) * smoothstep(0.015, 0.16, rd.y) * g.air.y;
    if (cover > 0.0) {
      var body = mix(vec3f(1.0, 0.98, 0.94), vec3f(0.6, 0.65, 0.76), smoothstep(0.54, 0.78, thick));
      if (g.low > 0.0 || g.day < 1.0) { body *= mix(g.cloudTint.rgb, g.cloudTintSun.rgb, toward); }
      let cloudCol = min(body * mix(1.25, 1.85, g.day), vec3f(60000.0));
      col = mix(col, cloudCol, cover * 0.92 * cloudWeight);
    }
  }
  return col;
}

const PANE_LIGHT = ${deps.PANE_LIGHT};
struct ReflWinGlow { power: f32, tint: vec3f }
fn reflLitWindow(fine: vec3i) -> f32 {
  let w = reflHash3i(vec3i(fine.x >> 4u, fine.y / 30, fine.z >> 4u), 23u);
  return smoothstep(0.7, 0.72, w) * (0.35 + 0.65 * fract(w * 17.0));
}
${STYLE_C ? warmWindowWgsl('reflWindowGlow', 'ReflWinGlow') : 'fn reflWindowGlow'}(ci: u32, fine: vec3i) -> ReflWinGlow {
  var res = ReflWinGlow(0.0, vec3f(0.0));
  let wci = select(ci, ci + 6u, ci >= ${UPPER_WINDOW_CI_MIN}u && ci < 248u);
  if (wci >= 248u) {
    if (wci == 249u) { res = ReflWinGlow(0.45, vec3f(1.0, 0.64, 0.30)); }
    else if (wci == 250u) { res = ReflWinGlow(0.68, vec3f(1.0, 0.68, 0.36)); }
    else if (wci == 251u) { res = ReflWinGlow(0.90, vec3f(1.0, 0.74, 0.42)); }
    else if (wci == 252u) { res = ReflWinGlow(0.78, vec3f(1.0, 0.82, 0.56)); }
    else if (wci == 253u) { res = ReflWinGlow(0.72, vec3f(0.64, 0.80, 1.0)); }
    else if (wci == 254u) { res = ReflWinGlow(0.84, vec3f(1.0, 0.76, 0.46)); }
    else if (wci == 255u) { res = ReflWinGlow(1.00, vec3f(1.0, 0.84, 0.58)); }
  } else {
    let w = max(reflLitWindow(fine), select(0.0, 0.8, ci == 146u));
    let warm = mix(vec3f(1.0, 0.66, 0.34), vec3f(0.62, 0.78, 1.0), step(0.93, fract(w * 91.0)));
    res = ReflWinGlow(w, warm);
  }
  return res;
}
fn reflInBlock(fine: vec3i) -> vec2f {
  return vec2f(f32(fine.x - i32(floor(f32(fine.x) / 1280.0)) * 1280), f32(fine.z - i32(floor(f32(fine.z) / 800.0)) * 800));
}
fn reflNightPanePattern(p: vec3f, n: vec3f, fine: vec3i, dist: f32, ci: u32) -> f32 {
  let sideways = abs(n.x) > abs(n.z);
  let u = select(p.x, p.z, sideways) * 0.1;
  let v = p.y * 0.1;
  if (ci >= ${UPPER_WINDOW_CI_MIN}u) {
    return 0.86 + 0.14 * reflSoft(vec2f(u * 0.65 + select(shadeExtra.patPaneS.x, shadeExtra.patPaneS.z, sideways), v * 0.65 + shadeExtra.patPaneS.y), 31u);
  }
  let pxM = max(dist, 1.0) * g.pixel * 0.1;
  let bayPx = 0.75 / max(pxM, 1e-4);
  let detail = smoothstep(4.0, 12.0, bayPx);
  let bx = fract(u / 0.75 + select(shadeExtra.patPane.x, shadeExtra.patPane.z, sideways));
  let by = fract(v / 1.40 + shadeExtra.patPane.y);
  let ex = clamp(1.2 * pxM / 0.75, 0.015, 0.12);
  let ey = clamp(1.2 * pxM / 1.40, 0.010, 0.08);
  let frameX = smoothstep(0.08 - ex, 0.08 + ex, bx) * (1.0 - smoothstep(0.92 - ex, 0.92 + ex, bx));
  let frameY = smoothstep(0.07 - ey, 0.07 + ey, by) * (1.0 - smoothstep(0.93 - ey, 0.93 + ey, by));
  let transom = smoothstep(0.025, 0.055 + ey, abs(by - 0.56));
  let mullions = mix(0.10, 1.0, frameX * frameY * transom);
  let grad = 0.42 + 0.58 * smoothstep(0.06, 0.94, by);
  let shadeV = mix(1.0, mix(0.52, 1.0, step(0.58, reflHash3i(fine >> vec3u(4u), 19u))), step(0.54, by));
  return mix(0.78, mullions * grad * shadeV, detail);
}

// Lean 64-tree octree march for compacted reflection worklist rays (strips 20-VGPR Level copy & leaf persistent regs, #1597).
fn reflMarch(ro: vec3f, rd: vec3f, t0: f32, level0: u32, most: u32, wide: f32, spread: f32, rough: bool, eyed: bool) -> Hit {
  var hit: Hit;
  hit.t = -1.0;
  let inv = 1.0 / rd;
  let negSign = -sign(rd);
  let ahead = max(sign(rd), vec3f(0.0));
  let toward = vec3i(sign(rd));
  var t = t0;
  var n = vec3f(0.0);
  var L = level0;
  var have = 0u;
  var held = vec3i(0);
  var supAt = 0xffffffffu;
  var supLo = 0u; var supHi = 0u;
  var entry = 0u; var rootLo = 0u; var rootHi = 0u; var rootChild = 0u;
  var midLo = 0u; var midHi = 0u; var midChild = 0u;
  var lvScale = 1.0;
  var lvCellY = 0;
  var lvWrap = vec3u(0u);
  var lvGrid = GRID;
  var lvBase = 0u;
  var lvSlots = SLOTS;
  var lvRoofs = ROOFS;
  var lvBlockRoofs = BLOCK_ROOFS;
  var q0 = vec3f(0.0);
  var rdS = vec3f(0.0);
  var k = vec3f(0.0);
  var eps = 0.0;
  var leaveAt = 0.0;
  var last = vec3i(0);
  var fresh = true;
  for (var i = 0u; i < most; i++) {
    if (fresh) {
      if (L >= g.levels) { break; }
      let lv = g.level[L];
      lvScale = lv.scale;
      lvCellY = lv.cells.y;
      lvWrap = lv.wrap;
      lvGrid = levelGrid(L);
      lvBase = levelBase(L);
      lvSlots = levelSlots(L);
      lvRoofs = levelRoofs(L);
      lvBlockRoofs = levelBlockRoofs(L);
      q0 = (ro - lv.boxMin) * lvScale;
      rdS = rd * lvScale;
      k = inv / lvScale;
      eps = 0.002 / lvScale;
      last = vec3i(lv.boxSize) - 1;
      let a = -q0 * k;
      let b = (lv.boxSize - q0) * k;
      let nearT = min(a, b);
      let farT = max(a, b);
      let comeAt = max(nearT.x, max(nearT.y, nearT.z));
      leaveAt = min(farT.x, min(farT.y, farT.z));
      var roof = lv.roof;
      if (eyed) { roof = lv.roofs[u32(rd.x > 0.0) + 2u * u32(rd.z > 0.0)]; }
      if (rd.y > 0.0) { leaveAt = min(leaveAt, (roof - ro.y) * inv.y); }
      if (rd.y < 0.0 && ro.y > g.sea) { leaveAt = min(leaveAt, (g.sea - ro.y) * inv.y); }
      have = 0u;
      supAt = 0xffffffffu;
      fresh = false;
      if (comeAt > t || leaveAt <= t) { L += select(1u, 2u, rough && L > level0); fresh = true; continue; }
      if (rd.y < 0.0 && ro.y + rd.y * t > roof) {
        let roofT = (roof - ro.y) * inv.y;
        if (roofT < leaveAt) { n = vec3f(0.0, 1.0, 0.0); }
        t = min(roofT, leaveAt) + eps;
      }
    }
    if (t >= leaveAt) { L += select(1u, 2u, rough && L > level0); fresh = true; continue; }
    let q = q0 + rdS * t;
    let c = clamp(vec3i(floor(q)), vec3i(0), last);
    let moved = c ^ held;
    let apart = u32(moved.x | moved.y | moved.z);
    if (apart >= 64u) { have = 0u; } else if (apart >= 16u) { have = min(have, 1u); } else if (apart >= 4u) { have = min(have, 2u); }
    held = c;
    let width = (wide + spread * t) * lvScale;
    var size = 0;
    var low = c;
    var kind = 0u;
    var opaqueNode = 0u; var opaqueBit = 0u;
    if (have == 0u) {
      let kSec = c >> vec3u(6u);
      let w = wrapSec(vec3u(kSec), lvWrap, lvGrid);
      let base = lvBase;
      let sup = w >> vec3u(2u);
      var roofTop = f32(bitcast<i32>(top[base + lvBlockRoofs + sup.x + (lvGrid.x >> 2u) * sup.z]) - lvCellY);
      var across = 256.0;
      var corner = vec2f((kSec.xz - vec2i(w.xz & vec2u(3u))) * 64);
      if (q.y <= roofTop) {
        roofTop = f32(bitcast<i32>(top[base + lvRoofs + w.x + lvGrid.x * w.z]) - lvCellY);
        across = 64.0;
        corner = vec2f(kSec.xz * 64);
      }
      if (q.y > roofTop) {
        let o = ((corner + ahead.xz * across) - q0.xz) * k.xz;
        let leave = min(o.x, o.y);
        if (q0.y + rdS.y * leave > roofTop) {
          n = negSign * vec3f(f32(o.x <= leave), 0.0, f32(o.y <= leave));
          t = min(max(leave, t), leaveAt) + eps;
          continue;
        }
        let down = (roofTop - q0.y) * k.y;
        if (down > t) {
          n = vec3f(0.0, 1.0, 0.0);
          t = down + eps;
          continue;
        }
      }
      let at = base + lvSlots + 2u * (sup.x + (lvGrid.x >> 2u) * (sup.z + (lvGrid.z >> 2u) * sup.y));
      if (at != supAt) { supAt = at; supLo = top[at]; supHi = top[at + 1u]; }
      if ((supLo | supHi) == 0u) {
        size = 256;
        low = (kSec - vec3i(w & vec3u(3u))) * 64;
      } else if (!has(supLo, supHi, (w.x & 3u) + 4u * (w.z & 3u) + 16u * (w.y & 3u))) {
        size = 64;
        low = kSec * 64;
      } else {
        entry = top[base + w.x + lvGrid.x * (w.z + lvGrid.z * w.y)];
        if ((entry & UNIFORM) != 0u) {
          kind = (entry & 0xffffu) | 0x10000u;
          size = 64;
          low = kSec * 64;
        } else {
          let info = pool[entry + 3u];
          let child = pool[entry + 2u];
          let m = meet(vec3f(kSec * 64 + vec3i((vec3u(info) >> vec3u(16u, 20u, 24u)) & vec3u(15u)) * 4), vec3f(kSec * 64 + vec3i(((vec3u(child) >> vec3u(20u, 24u, 28u)) & vec3u(15u)) + 1u) * 4), q0, k);
          let enter = max(m.near.x, max(m.near.y, m.near.z));
          if (m.leave <= max(enter, t)) {
            size = 64;
            low = kSec * 64;
          } else if (width > 64.0) {
            kind = (info & 0xffffu) | 0x10000u;
            size = 64;
            low = kSec * 64;
          } else {
            rootLo = pool[entry]; rootHi = pool[entry + 1u]; rootChild = entry + (child & 0xfffffu);
            have = 1u;
            if (enter > t) {
              n = negSign * vec3f(m.near >= vec3f(enter));
              t = enter + eps;
              continue;
            }
          }
        }
      }
    }
    if (have == 1u) {
      let kMid = c >> vec3u(4u);
      let cc = vec3u(kMid) & vec3u(3u);
      let bit = cc.x + 4u * cc.z + 16u * cc.y;
      if (!has(rootLo, rootHi, bit)) {
        size = 16;
        low = kMid * 16;
      } else {
        let node = rootChild + 4u * before(rootLo, rootHi, bit);
        let info = pool[node + 3u];
        let child = pool[node + 2u];
        let m = meet(vec3f(kMid * 16 + vec3i((vec3u(info) >> vec3u(16u, 20u, 24u)) & vec3u(15u))), vec3f(kMid * 16 + vec3i(((vec3u(child) >> vec3u(20u, 24u, 28u)) & vec3u(15u)) + 1u)), q0, k);
        let enter = max(m.near.x, max(m.near.y, m.near.z));
        if (m.leave <= max(enter, t)) {
          size = 16;
          low = kMid * 16;
        } else if ((info & UNIFORM) != 0u || width > 16.0) {
          kind = (info & 0xffffu) | 0x10000u;
          size = 16;
          low = kMid * 16;
        } else {
          midLo = pool[node]; midHi = pool[node + 1u]; midChild = entry + (child & 0xfffffu);
          have = 2u;
          if (enter > t) {
            n = negSign * vec3f(m.near >= vec3f(enter));
            t = enter + eps;
            continue;
          }
        }
      }
    }
    var cell = c;
    if (have == 2u && size == 0 && kind == 0u) {
      let kLeaf = c >> vec3u(2u);
      let cc = vec3u(kLeaf) & vec3u(3u);
      let bit = cc.x + 4u * cc.z + 16u * cc.y;
      if (!has(midLo, midHi, bit)) {
        size = 4;
        low = kLeaf * 4;
      } else {
        let node = leafNode(midChild, before(midLo, midHi, bit));
        let info = pool[node + 3u];
        let m = meet(vec3f(kLeaf * 4 + vec3i((vec3u(info) >> vec3u(16u, 18u, 20u)) & vec3u(3u))), vec3f(kLeaf * 4 + vec3i(((vec3u(info) >> vec3u(22u, 24u, 26u)) & vec3u(3u)) + 1u)), q0, k);
        let enter = max(m.near.x, max(m.near.y, m.near.z));
        if (m.leave <= max(enter, t)) {
          size = 4;
          low = kLeaf * 4;
        } else if ((info & UNIFORM) != 0u || width > 4.0) {
          kind = (info & 0xffffu) | 0x10000u;
          size = 4;
          low = kLeaf * 4;
        } else {
          if (enter > t) {
            n = negSign * vec3f(m.near >= vec3f(enter));
            t = enter + eps;
            if (t >= leaveAt) { continue; }
            cell = clamp(vec3i(floor(q0 + rdS * t)), kLeaf * 4, kLeaf * 4 + 3);
          }
          let leafLo = pool[node];
          let leafHi = pool[node + 1u];
          var side = ((vec3f(cell) + ahead) - q0) * k;
          let each = abs(k);
          loop {
            let lcc = vec3u(cell) & vec3u(3u);
            let lbit = lcc.x + 4u * lcc.z + 16u * lcc.y;
            if (has(leafLo, leafHi, lbit)) {
              if (leafOpaque(info)) { opaqueNode = node; opaqueBit = lbit; kind = 0x10000u; break; }
              kind = pagedKind(node, lbit) | 0x10000u;
              break;
            }
            if (side.x <= side.y && side.x <= side.z) {
              t = side.x; side.x += each.x; cell.x += toward.x; n = vec3f(-f32(toward.x), 0.0, 0.0);
            } else if (side.y <= side.z) {
              t = side.y; side.y += each.y; cell.y += toward.y; n = vec3f(0.0, -f32(toward.y), 0.0);
            } else {
              t = side.z; side.z += each.z; cell.z += toward.z; n = vec3f(0.0, 0.0, -f32(toward.z));
            }
            if (any((cell >> vec3u(2u)) != kLeaf)) { break; }
          }
          if (kind == 0u) { t += eps; continue; }
        }
      }
    }
    if (kind != 0u) {
      hit.t = t;
      hit.kind = kind & 0xffffu;
      if (opaqueNode != 0u) { hit.kind = pagedKind(opaqueNode, opaqueBit); }
      hit.n = n;
      hit.level = L;
      hit.cell = cell + g.level[L].cells;
      break;
    }
    let out = ((vec3f(low) + ahead * f32(size)) - q0) * k;
    let next = min(out.x, min(out.y, out.z));
    n = negSign * vec3f(out <= vec3f(next));
    t = min(max(next, t), leaveAt) + eps;
  }
  if (hit.t < 0.0) {
    hit.level = min(L, g.levels - 1u);
    hit.left = L >= g.levels;
  }
  return hit;
}
${world.options.bricks ? fine.FINER + fine.refineVia('reflMarch') : ''}
fn reflTrace(ro: vec3f, rd: vec3f, t0: f32, level0: u32, most: u32, wide: f32, spread: f32, rough: bool, eyed: bool) -> Hit {
  ${marchedRefl}
  if (rd.y >= 0.0 || ro.y <= g.sea) { return hit; }
  let t = (g.sea - ro.y) / rd.y;
  if (hit.t >= 0.0 && hit.t <= t) { return hit; }
  let p = ro + rd * t;
  var L = g.levels;
  for (var k = level0; k < g.levels; k++) {
    let q = (p.xz - g.level[k].boxMin.xz) * g.level[k].scale;
    if (all(q >= vec2f(0.0)) && all(q < g.level[k].boxSize.xz)) { L = k; break; }
  }
  if (L == g.levels || (hit.t < 0.0 && !hit.left)) { return hit; }
  let lv = g.level[L];
  hit.t = t;
  hit.kind = 5u;
  hit.n = vec3f(0.0, 1.0, 0.0);
  hit.level = L;
  hit.cell = vec3i(floor((p - lv.boxMin) * lv.scale - vec3f(0.0, 0.5, 0.0))) + lv.cells;
  return hit;
}

// given: how much of the local lights its caller adds (span-light.ts).
fn reflLitHit(ro: vec3f, rd: vec3f, hit: Hit, shadows: u32, given: f32) -> vec3f {
  let stuff = hit.kind & 15u;
  let m = looks.material[stuff];
  let p = ro + rd * hit.t;
  var n = hit.n;
  if (dot(n, n) < 0.5) { n = -rd; }
  let ci = (hit.kind >> 8u) & 255u;
  var albedo = m.colour;
  if (ci != 0u && !(stuff == 11u && ci >= ${UPPER_WINDOW_CI_MIN}u)) { albedo = looks.palette[ci].rgb; }
  var direct = max(dot(n, g.sun), 0.0);
  if (shadows > 0u && direct > 0.0 && g.sunMaps != 0u) {
    let sunny = sunlit(p, n, hit.level);
    if (sunny >= 0.0) { direct *= sunny; }
  }
  let isSign = stuff == 15u && ci != 46u;
  let surfRough = select(m.rough, min(m.rough, 0.22), (hit.kind & 128u) != 0u);
  let surfMet = select(m.metallic, max(m.metallic, 0.65), stuff == 12u && (((hit.kind & 128u) != 0u) || ci == 0u));
  ${STYLE_C ? `// Style C street glow (#1117 round 4), as the march's own cells take it, so a wall and its reflection agree; the rain
  // night's lit-room spill (round 5) at its mean over the rooms (about 0.29 of them lit, at 0.68 on average, over 0.7 of the storey).
  nightGlowW = ${nightGlowAtWgsl('p', 10 * (1 << (world.options.fine ?? 0)), '0.14')};
  ` : ''}var col = shadePbr(albedo, n, rd, g.sun, direct, 1.0, surfRough, select(m.glow, 0.0, isSign), surfMet);${STYLE_C ? ' nightGlowW = vec2f(0.0);' : ''}
  if (NIGHT && g.weather.z > 0.0) {
    let dark = g.weather.z;
    // Distance-capped near-field proximity (0 beyond 320 cells = 32 m) for night HDR reflection headroom & local spill (#2095).
    let nearField = select(0.0, 1.0 - smoothstep(140.0, 320.0, hit.t), hit.t < 320.0);
    // Lift night neon signs & streetlamp HDR headroom so car clearcoat reflections via envProbeTex retain crisp ribbons after mip prefiltering.
    if (isSign) {
      let satSign = max(albedo + (albedo - vec3f(dot(albedo, vec3f(0.333)))) * 5.0, vec3f(0.0));
      col += satSign * (4.8 + 2.8 * nearField) * dark;
    }
    if (stuff == 15u && !isSign) { col += vec3f(1.0, 0.85, 0.60) * (14.5 + 7.5 * nearField) * dark; }
    let fine = hit.cell * i32(1u << hit.level);
    let blk = reflInBlock(fine);
    let lot = (blk.x >= 140.0 && blk.y >= 140.0) || ${world.options.surveyedWalls ? 'true' : 'false'};
    if (windowGlass(hit.kind) && lot) {
      let wg = reflWindowGlow(ci, fine);
      let paneMod = reflNightPanePattern(p, n, fine, hit.t, ci);
      col += wg.tint * wg.power * dark * PANE_LIGHT * paneMod * (1.0 + 0.40 * nearField);
    }
    let own = landmarkLight(p, max(hit.t, 1.0) * g.pixel * 0.1);
    col += (own + landmarkLamp(p)) * clamp(dark * 3.0, 0.0, 1.0) + spanLight(p, n, albedo, given) * clamp(dark * 1.25, 0.0, 1.0);
    // Distance-capped (< 32 m) near-field night neon blade wash + wet-street streetlamp spill using Globals-bound data
    // (localLights @group(1) @binding(16) is intentionally omitted from envProbeLayout1; cs_refl_trace adds evalLocalLights separately).
    if (hit.t < 320.0) {
      col += neonLight(p, n, rd, albedo, surfRough) * (dark * nearField * 1.45);
      let isStreet = n.y > 0.65 && (stuff == 6u || stuff == 7u || stuff == 14u);
      if (isStreet) {
        let wetAmt = clamp(g.weather.y, 0.0, 1.0);
        // Exact power-of-2 world wrap matching reflSoft's 2048-cell lattice (12.8 m & 6.4 m scales, zero anchor-hop seams).
        let streetP = vec2f(fine.xz & vec2i(262143)) * 0.0078125;
        let fineP = vec2f(fine.xz & vec2i(131071)) * 0.015625;
        let poolNoise = reflSoft(streetP, 41u);
        let lampPool = smoothstep(0.32, 0.82, poolNoise);
        let streetSpill = vec3f(1.0, 0.72, 0.36) * (0.28 + 0.85 * lampPool) * (0.32 + 0.95 * wetAmt);
        // Wet night streets catch subtle urban neon / taillight specular glint reflected into car lower flanks via envProbeTex.
        let urbanMix = smoothstep(0.35, 0.75, reflSoft(fineP + vec2f(7.3, 4.1), 53u));
        let wetSpecGlint = mix(vec3f(0.20, 0.58, 0.95), vec3f(0.95, 0.12, 0.18), urbanMix) * (wetAmt * smoothstep(0.55, 0.90, poolNoise) * 0.55);
        col += (albedo * streetSpill + wetSpecGlint) * (dark * nearField);
      }
    }
  }
  return col;
}
${rough(roughHitWgsl(world))}
fn reflRayAt(fpx: vec2u) -> vec3f {
  let at = vec2f(fpx) + vec2f(0.5) + shadeExtra.jitter.xy;
  let uv = (at / g.res) * 2.0 - 1.0;
  let rd = normalize(g.forward + g.right * (uv.x * g.tanHalf * g.aspect) - g.up * (uv.y * g.tanHalf));
  return select(rd, vec3f(0.00001), abs(rd) < vec3f(0.00001));
}

fn bayerSubOffset(idx: u32) -> vec2u {
  let k = idx & 3u;
  if (k == 0u) { return vec2u(0u, 0u); }
  if (k == 1u) { return vec2u(1u, 1u); }
  if (k == 2u) { return vec2u(1u, 0u); }
  return vec2u(0u, 1u);
}

const HALF_GBUF_NEAR = 1.0;
// rp.state.w bits: which of its two jobs cs_refl_classify does this frame.
const SURFACE_HALF_GBUF = 1u;
const SURFACE_REFL = 2u;
// rp.tileInfo.w bits: 16x16 disjoint shade-class tile lists (#2646, slice S5).
const SURFACE_TILE_LISTS = 1u;
const SURFACE_TILE_MIRRORS = 2u;

struct HalfGbufEncoded {
  geom: vec4f,
  velocity: vec4f,
  material: vec4f,
  albedo: vec4f,
  // Reversed-Z: 0 on sky.
  depth: f32,
}

// Single-exit half-res G-buffer encoder matching fs_half_gbuf in march-trace/gbuffer.ts (#2646).
fn encodeHalfGbuf(fpx: vec2u, v0: vec4u, v1: vec4f) -> HalfGbufEncoded {
  var res = HalfGbufEncoded(
    vec4f(0.0),
    vec4f(0.0),
    vec4f(0.9, 0.0, 0.0, 0.0),
    vec4f(1.0, 1.0, 1.0, 0.0),
    0.0,
  );
  if (v1.x >= 0.0) {
    let jitUV = (vec2f(fpx) + vec2f(0.5) + shadeExtra.jitter.xy) / g.res;
    let uv = jitUV * 2.0 - 1.0;
    let rd = normalize(g.forward + g.right * (uv.x * g.tanHalf * g.aspect) - g.up * (uv.y * g.tanHalf));
    let linZ = max(v1.x * dot(rd, g.forward), HALF_GBUF_NEAR);

    let kind = v0.w & 0xffffu;
    let stuff = kind & 15u;
    let ci = (kind >> 8u) & 255u;
    var n = surfaceNormal(v0.w, v1.z);
    if (dot(n, n) < 0.5) { n = -rd; }
    if (abs(n.y) < 0.5) {
      let kerbLip = stuff == 7u && v1.z <= -5.0;
      if (stuff == 1u || stuff == 3u || stuff == 4u || stuff == 6u || kerbLip) {
        n = vec3f(0.0, 1.0, 0.0);
      } else if (stuff == 7u && fpx.y > 0u) {
        let above = textureLoad(vis0Tex, vec2i(i32(fpx.x), i32(fpx.y) - 1), 0);
        if (((above.w >> 20u) & 7u) == 3u && above.y == v0.y) {
          n = vec3f(0.0, 1.0, 0.0);
        }
      }
    }

    var vel = vec2f(0.0);
    if (shadeExtra.info.x >= 0.5) {
      let prevClip = shadeExtra.prevViewProj * vec4f(g.eye + rd * v1.x, 1.0);
      if (prevClip.w <= 1e-4) {
        vel = vec2f(2.0, 2.0);
      } else {
        let prevNdc = prevClip.xy / prevClip.w;
        let prevUV = vec2f(prevNdc.x * 0.5 + 0.5, 0.5 - prevNdc.y * 0.5);
        vel = prevUV - jitUV;
      }
    }

    let m = looks.material[stuff];
    let surfRough = select(m.rough, min(m.rough, 0.22), (kind & 128u) != 0u);
    let surfMet = select(m.metallic, max(m.metallic, 0.65), stuff == 12u && (((kind & 128u) != 0u) || ci == 0u));
    let wetSurf = select(0.0, 1.0, (stuff == 6u || stuff == 7u) && n.y > 0.5);
    let surfTagNorm = f32(visSurfTag(v0, true)) / 255.0;
    let lodLevel = (v0.w >> 16u) & 15u;
    let lodCodeNorm = f32(min(lodLevel + 1u, 16u)) / 255.0;
    var baseAlb = m.colour;
    if (ci != 0u && !(stuff == 11u && ci >= ${UPPER_WINDOW_CI_MIN}u)) { baseAlb = looks.palette[ci].rgb; }
    baseAlb = clamp(baseAlb, vec3f(0.04), vec3f(1.0));
    res = HalfGbufEncoded(
      vec4f(n, min(linZ, 65000.0)),
      vec4f(vel, 0.0, 0.0),
      vec4f(surfRough, surfMet, wetSurf, surfTagNorm),
      vec4f(baseAlb, lodCodeNorm),
      clamp(HALF_GBUF_NEAR / linZ, 0.0, 1.0),
    );
  }
  return res;
}

struct ReflClass { hitRefl: bool, isWater: bool, isGlass: bool, isWetTop: bool, isRoughSpec: bool, effRough: f32 }

// Single-exit classifier shared by cs_refl_classify, cs_refl_trace, and cs_refl_denoise.
fn classifyPixel(fpx: vec2u, v0: vec4u, v1: vec4f, checkRainSky: bool) -> ReflClass {
  var res = ReflClass(false, false, false, false, false, 0.9);
  let packed = v0.w;
  let hitValid = ((packed >> 23u) & 1u) != 0u;
  if (hitValid && v1.x >= 0.0) {
    let faceIdx = (packed >> 20u) & 7u;
    let rawStuff = packed & 15u;
    let polished = (packed & 128u) != 0u && !glassStock(packed) && (packed & 15u) != 13u;
    let isGlass = windowGlass(packed);
    let maybeWater = rawStuff == 5u && faceIdx == 3u;
    // A raw water top already enters through maybeWater. A seawall becomes paving below.
    let maybeWet = shadeExtra.skyReflect.w >= 0.0 && g.weather.y > 0.01 && canWet(rawStuff, faceIdx) && v1.x < 3200.0;
    let maybeSpec = polished || (rawStuff == 12u && v1.x < 2400.0);
    // Reject matte non-reflective pixels before computing reflRayAt (avoids normalize/rsqrt on ~85% of dry SF pixels, #1597).
    if (isGlass || maybeWater || maybeWet || maybeSpec) {
      let level = (packed >> 16u) & 15u;
      let scale = g.level[level].scale;
      let across = 1.0 / (scale * max(v1.x, 1.0) * g.pixel);
      if (isGlass) {
        if (across >= 2.0) { res = ReflClass(true, false, true, false, false, 0.045); }
      } else {
        let rd = reflRayAt(fpx);
        let p = g.eye + rd * v1.x;
        let seawallWater = rawStuff == 5u && (faceIdx != 3u || !waterFace(packed, p.y - g.sea));
        let stuff = select(rawStuff, 7u, seawallWater);
        let isWater = stuff == 5u && faceIdx == 3u && waterFace(packed, p.y - g.sea);
        let isWetTop = shadeExtra.skyReflect.w >= 0.0 && !isWater && g.weather.y > 0.01 && canWet(stuff, faceIdx) && across >= 1.2 && v1.x < 3200.0;
        let isRoughSpec = !isWater && (polished || (stuff == 12u && v1.x < 2400.0)) && across >= 2.0;
        if (isWater && v1.x < select(6000.0, ${wgslF32(STYLE_C_WATER_REFL.askEnd)}, shadeExtra.skyReflect.y > 0.001)) {
          res = ReflClass(true, true, false, false, false, 0.06);
        } else if (isWetTop || isRoughSpec) {
          let m = looks.material[stuff];
          let baseR = select(m.rough, min(m.rough, 0.22), polished);
          if (isRoughSpec) { res = ReflClass(true, false, false, false, true, baseR); }
          if (isWetTop) {
            let mode = select(WET_DENOISE, WET_CLASSIFY, checkRainSky);
            let wp = surfaceWet(p, vec3f(0.0, 1.0, 0.0), packed, stuff, v1.yz, across, baseR, mode, 0.0);
            if (wp.localWet > 0.01) { res = ReflClass(true, false, false, true, isRoughSpec, wp.rough); }
          }
        }
      }
    }
  }
  return res;
}

// Stage 1: Half-res 2x2 Bayer reflection classifier + workgroup atomic compaction into indirect worklist,
// half-res G-buffer from subpixel 0, and 16x16 disjoint shade-class tile lists (#2646, slice S5).
// Each 8x8 workgroup of half-res threads spans one exact 16x16 full-res tile (workgroup_id.xy).
// With SURFACE_REFL off nothing is picked, so the reflection worklist is left alone.
@compute @workgroup_size(8, 8, 1)
fn cs_refl_classify(
  @builtin(global_invocation_id) gid: vec3u,
  @builtin(workgroup_id) wid: vec3u,
  @builtin(local_invocation_index) lidx: u32,
) {
  let hpx = gid.xy;
  let inBounds = hpx.x < rp.dims.z && hpx.y < rp.dims.w;
  let emitTiles = EMIT_TILE_LISTS && (rp.tileInfo.w & SURFACE_TILE_LISTS) != 0u;
  let tileMirrors = (rp.tileInfo.w & SURFACE_TILE_MIRRORS) != 0u;
  if (lidx == 0u) {
    atomicStore(&wgReflCount, 0u);
    if (emitTiles) {
      atomicStore(&wgTileMask, 0u);
    }
  }
  workgroupBarrier();

  var picked = false;
  var pickedSub = 0u;
  var localClassMask = 0u;
  if (inBounds) {
    let bayerStart = rp.state.x & 3u;
    let maxFull = vec2u(rp.dims.x - 1u, rp.dims.y - 1u);
    var haveSub0 = false;
    var sub0V0 = vec4u(0u);
    var sub0V1 = vec4f(-1.0, 0.0, 0.0, 0.0);
    var loadedSubs = 0u;
    if ((rp.state.w & SURFACE_REFL) != 0u) {
      for (var s = 0u; s < 4u; s++) {
        let sub = (bayerStart + s) & 3u;
        let rawPx = hpx * 2u + bayerSubOffset(sub);
        let fpx = min(rawPx, maxFull);
        let v0 = textureLoad(vis0Tex, vec2i(fpx), 0);
        let v1 = textureLoad(vis1Tex, vec2i(fpx), 0);
        if (emitTiles) {
          loadedSubs |= 1u << sub;
          if (rawPx.x < rp.dims.x && rawPx.y < rp.dims.y) {
            let paneMet = tileMirrors && ((v0.w >> 24u) & 1u) != 0u && v1.y >= 0.0;
            localClassMask |= 1u << shadeClassOf(v0.w, v1.x, paneMet);
          }
        }
        if (sub == 0u) {
          haveSub0 = true;
          sub0V0 = v0;
          sub0V1 = v1;
        }
        let cls = classifyPixel(fpx, v0, v1, true);
        if (cls.hitRefl) {
          picked = true;
          pickedSub = sub;
          break;
        }
      }
    }
    if ((rp.state.w & SURFACE_HALF_GBUF) != 0u) {
      let fpx0 = min(hpx * 2u, maxFull);
      if (!haveSub0) {
        sub0V0 = textureLoad(vis0Tex, vec2i(fpx0), 0);
        sub0V1 = textureLoad(vis1Tex, vec2i(fpx0), 0);
        if (emitTiles) {
          loadedSubs |= 1u;
          let paneMet = tileMirrors && ((sub0V0.w >> 24u) & 1u) != 0u && sub0V1.y >= 0.0;
          localClassMask |= 1u << shadeClassOf(sub0V0.w, sub0V1.x, paneMet);
        }
      }
      let hg = encodeHalfGbuf(fpx0, sub0V0, sub0V1);
      textureStore(halfGeomOut, vec2i(hpx), hg.geom);
      textureStore(halfVelOut, vec2i(hpx), hg.velocity);
      textureStore(halfMatAlbedoOut, vec2i(hpx), 0, hg.material);
      textureStore(halfMatAlbedoOut, vec2i(hpx), 1, hg.albedo);
      textureStore(halfDepthOut, vec2i(hpx), vec4f(hg.depth, 0.0, 0.0, 0.0));
    }
    if (emitTiles && loadedSubs != 15u) {
      // Early out when this 2x2 block already forces bucket 0 (any CLASS_CLEAR pixel or 2+ distinct classes).
      if ((localClassMask & (1u << CLASS_CLEAR)) == 0u && countOneBits(localClassMask) <= 1u) {
        for (var sub = 0u; sub < 4u; sub++) {
          if ((loadedSubs & (1u << sub)) != 0u) { continue; }
          let rawPx = hpx * 2u + bayerSubOffset(sub);
          if (rawPx.x < rp.dims.x && rawPx.y < rp.dims.y) {
            let v0 = textureLoad(vis0Tex, vec2i(rawPx), 0);
            let hitValid = ((v0.w >> 23u) & 1u) != 0u;
            let paneMet = tileMirrors && ((v0.w >> 24u) & 1u) != 0u;
            localClassMask |= 1u << shadeClassOf(v0.w, select(-1.0, 1.0, hitValid), paneMet);
            if ((localClassMask & (1u << CLASS_CLEAR)) != 0u || countOneBits(localClassMask) > 1u) {
              break;
            }
          }
        }
      }
    }
  }

  var localSlot = 0u;
  if (picked) {
    localSlot = atomicAdd(&wgReflCount, 1u);
  }
  if (emitTiles && localClassMask != 0u) {
    atomicOr(&wgTileMask, localClassMask);
  }
  workgroupBarrier();

  if (lidx == 0u) {
    let n = atomicLoad(&wgReflCount);
    if (n > 0u) {
      let base = atomicAdd(&reflArgsRW.count, n);
      wgReflBase = base;
      let totalWg = (base + n + 63u) >> 6u;
      if (totalWg <= REFL_WG_X) {
        atomicMax(&reflArgsRW.wgX, totalWg);
      } else {
        atomicMax(&reflArgsRW.wgX, REFL_WG_X);
        atomicMax(&reflArgsRW.wgY, (totalWg + REFL_WG_X - 1u) >> 15u);
      }
    } else {
      wgReflBase = 0u;
    }
    if (emitTiles && wid.x < rp.tileInfo.x && wid.y < rp.tileInfo.y) {
      let tileMask = atomicLoad(&wgTileMask);
      let gridIdx = wid.y * rp.tileInfo.x + wid.x;
      if (gridIdx < arrayLength(&tileGridRW)) {
        tileGridRW[gridIdx] = select(CLASS_ALL, shadeTileBucketOfMask(tileMask), tileMask != 0u);
      }
    }
  }
  workgroupBarrier();

  if (picked) {
    let outIdx = wgReflBase + localSlot;
    if (outIdx < arrayLength(&reflListRW)) {
      reflListRW[outIdx] = (hpx.x & 0xfffu) | ((hpx.y & 0xfffu) << 12u) | ((pickedSub & 3u) << 24u);
    }
  }
}

// Stage 1b (#2646, slice S7b): single-workgroup scanline horizontal row-span coalescer.
// Runs right after cs_refl_classify in the same compute pass (1 workgroup of 256 row threads = up to 4096 px tall).
// Reads linear tileGridRW[ty * cols + tx] and emits maximal contiguous same-bucket horizontal spans in strict
// top-to-bottom, left-to-right scanline order into tileListsRW + DrawIndirectParameters in tileArgsRW[0..4].
@compute @workgroup_size(256, 1, 1)
fn cs_shade_tile_spans(@builtin(local_invocation_index) lidx: u32) {
  let cols = rp.tileInfo.x;
  let rows = rp.tileInfo.y;
  let stride = rp.tileInfo.z;
  let gridLen = arrayLength(&tileGridRW);
  let listLen = arrayLength(&tileListsRW);
  let valid = cols > 0u && cols <= SHADE_TILE_MAX_COLS && rows > 0u && rows <= SHADE_TILE_SPAN_MAX_ROWS && stride > 0u;

  var c0 = 0u;
  var c1 = 0u;
  var c2 = 0u;
  var c3 = 0u;
  var c4 = 0u;
  if (valid && lidx < rows) {
    let rowBase = lidx * cols;
    var tx = 0u;
    loop {
      if (tx >= cols) { break; }
      let idx0 = rowBase + tx;
      let rawB = select(0u, tileGridRW[idx0], idx0 < gridLen);
      let b = select(rawB, 0u, rawB >= SHADE_TILE_BUCKETS);
      tx += 1u;
      loop {
        if (tx >= cols) { break; }
        let idxN = rowBase + tx;
        let rawN = select(0u, tileGridRW[idxN], idxN < gridLen);
        let bN = select(rawN, 0u, rawN >= SHADE_TILE_BUCKETS);
        if (bN != b) { break; }
        tx += 1u;
      }
      if (b == 0u) { c0 += 1u; }
      else if (b == 1u) { c1 += 1u; }
      else if (b == 2u) { c2 += 1u; }
      else if (b == 3u) { c3 += 1u; }
      else { c4 += 1u; }
    }
  }
  wgSpanRows[lidx] = c0;
  wgSpanRows[256u + lidx] = c1;
  wgSpanRows[512u + lidx] = c2;
  wgSpanRows[768u + lidx] = c3;
  wgSpanRows[1024u + lidx] = c4;
  workgroupBarrier();

  if (lidx < SHADE_TILE_BUCKETS) {
    let bBase = lidx * 256u;
    var sum = 0u;
    if (valid) {
      for (var r = 0u; r < rows; r++) {
        let cnt = wgSpanRows[bBase + r];
        wgSpanRows[bBase + r] = sum;
        sum += cnt;
      }
    }
    tileArgsRW[lidx].vertexCount = SHADE_TILE_DRAW_VERTICES;
    tileArgsRW[lidx].instanceCount = min(sum, stride);
    tileArgsRW[lidx].firstVertex = 0u;
    tileArgsRW[lidx].firstInstance = 0u;
  }
  workgroupBarrier();

  if (valid && lidx < rows) {
    var o0 = wgSpanRows[lidx];
    var o1 = wgSpanRows[256u + lidx];
    var o2 = wgSpanRows[512u + lidx];
    var o3 = wgSpanRows[768u + lidx];
    var o4 = wgSpanRows[1024u + lidx];
    let rowBase = lidx * cols;
    var tx = 0u;
    loop {
      if (tx >= cols) { break; }
      let tx0 = tx;
      let idx0 = rowBase + tx;
      let rawB = select(0u, tileGridRW[idx0], idx0 < gridLen);
      let b = select(rawB, 0u, rawB >= SHADE_TILE_BUCKETS);
      tx += 1u;
      loop {
        if (tx >= cols) { break; }
        let idxN = rowBase + tx;
        let rawN = select(0u, tileGridRW[idxN], idxN < gridLen);
        let bN = select(rawN, 0u, rawN >= SHADE_TILE_BUCKETS);
        if (bN != b) { break; }
        tx += 1u;
      }
      let spanLen = tx - tx0;
      var slot = 0u;
      if (b == 0u) { slot = o0; o0 += 1u; }
      else if (b == 1u) { slot = o1; o1 += 1u; }
      else if (b == 2u) { slot = o2; o2 += 1u; }
      else if (b == 3u) { slot = o3; o3 += 1u; }
      else { slot = o4; o4 += 1u; }
      let outIdx = b * stride + slot;
      if (slot < stride && outIdx < listLen) {
        tileListsRW[outIdx] = packShadeTileSpan(tx0, spanLen, lidx);
      }
    }
  }
}

// Stage 2: Indirect compacted reflection trace — only full warps of reflective/wet/rough-GGX tiles trace secondary rays.
@compute @workgroup_size(64, 1, 1)
fn cs_refl_trace(@builtin(global_invocation_id) gid: vec3u) {
  let idx = gid.y * (REFL_WG_X * 64u) + gid.x;
  if (idx >= reflArgsRO.count) { return; }
  let packedItem = reflListRO[idx];
  let hpx = vec2u(packedItem & 0xfffu, (packedItem >> 12u) & 0xfffu);
  let sub = (packedItem >> 24u) & 3u;
  let maxFull = vec2u(rp.dims.x - 1u, rp.dims.y - 1u);
  let fpx = min(hpx * 2u + bayerSubOffset(sub), maxFull);
  let v0 = textureLoad(vis0Tex, vec2i(fpx), 0);
  let v1 = textureLoad(vis1Tex, vec2i(fpx), 0);
  let packed = v0.w;
  if (((packed >> 23u) & 1u) == 0u || v1.x < 0.0) {
    textureStore(reflRawOut, vec2i(hpx), vec4f(0.0, 0.0, 0.0, -1.0));
    return;
  }
  let rd = reflRayAt(fpx);
  let p = g.eye + rd * v1.x;
  let level = (packed >> 16u) & 15u;
  let faceIdx = (packed >> 20u) & 7u;
  let rawStuff = packed & 15u;
  let seawallWater = rawStuff == 5u && (faceIdx != 3u || !waterFace(packed, p.y - g.sea));
  let stuff = select(rawStuff, 7u, seawallWater);
  let scale = g.level[level].scale;
  let wide = 1.0 / (scale * max(v1.x, 1.0) * g.pixel);
  var n = surfaceNormal(packed, v1.z);
  if (dot(n, n) < 0.5) { n = -rd; }
  let polished = (packed & 128u) != 0u && !glassStock(packed) && (packed & 15u) != 13u;
  let isWater = stuff == 5u && faceIdx == 3u && waterFace(packed, p.y - g.sea);
  let isGlass = windowGlass(packed);

  var wetNight = 0.0;${rough('\n  var wetPool = 0.0;')}
  var effRough = looks.material[stuff].rough;
  if (polished) { effRough = min(effRough, 0.22); }
  if (isGlass) { effRough = 0.045; }
  else if (isWater) {
    effRough = 0.06;
    if (shadeExtra.skyReflect.y > 0.001) {
      n = stillWater(packed, evalStyleCWater(p, n, v1.x).normal);
    } else {
      let ripple = vec2f(noise2(p.xz * 0.11 + shadeExtra.patWater0.xy), noise2(p.zx * 0.13 + shadeExtra.patWater0.zw)) - vec2f(0.5)
        + (vec2f(noise2(p.xz * 0.37 + shadeExtra.patWater1.xy), noise2(p.zx * 0.41 + shadeExtra.patWater1.zw)) - vec2f(0.5)) * 0.5;
      n = stillWater(packed, normalize(n + vec3f(ripple.x, 0.0, ripple.y) * 0.16 * clamp(600.0 / max(v1.x, 1.0), 0.0, 1.0)));
    }
  } else if (g.weather.y > 0.01 && canWet(stuff, faceIdx)) {
    let wp = surfaceWet(p, n, packed, stuff, v1.yz, wide, effRough, WET_TRACE, 0.0);
    n = wp.rippleN;
    wetNight = wp.night;${rough('\n    wetPool = wp.puddle;')}
    effRough = wp.rough;
  }

  var back = ggxSampleDir(rd, n, effRough, hpx, rp.state.x);
  if (isWater && back.y < 0.02) { back = normalize(vec3f(back.x, 0.02, back.z)); }
  var safe = select(back, vec3f(0.00001), abs(back) < vec3f(0.00001));
  if (isWater) {
    safe = vec3f(abs(safe.x) * select(-1.0, 1.0, rd.x > 0.0), safe.y, abs(safe.z) * select(-1.0, 1.0, rd.z > 0.0));
  }

  let reflectCloud = select(1.0, 0.38, shadeExtra.atmoInfo.y > 0.5);
  let waterDayR = select(0.0, shadeExtra.skyReflect.y * clamp(g.day * 1.4, 0.0, 1.0), isWater);
  var skySeen = vec3f(0.0);
  if (waterDayR >= 0.999) {
    skySeen = max(reflSkyWaterBasePhys(safe), vec3f(0.0));
  } else {
    skySeen = reflSky(safe, reflectCloud);
    if (waterDayR > 0.001) {
      skySeen = mix(skySeen, max(reflSkyWaterBasePhys(safe), vec3f(0.0)), waterDayR);
    }
  }
  let roughTrace = isWater || effRough >= 0.14;
  let coarse = select(select(2.0, 3.0 + effRough * 22.0, effRough >= 0.08), 6.0, isWater);
  let styleWater = shadeExtra.skyReflect.y > 0.001;
  let stepCap = select(select(64u, 48u, effRough >= 0.14 && !isWater), ${STYLE_C_WATER_REFL.stepCap}u, isWater && styleWater);
  let startR = roadRayPoint(p, packed, v1.z, ROAD_UNIT) + n * (0.06 / scale);
  let hitR = reflTrace(startR, safe, 0.0, level, stepCap, v1.x * g.pixel * coarse, g.pixel * coarse, roughTrace, isWater);
  var seen = skySeen;
  var outReflT = 60000.0;
  if (hitR.t >= 0.0) {
    outReflT = min(hitR.t, 59000.0);
    let spillFade = 1.0 - smoothstep(200.0, 320.0, hitR.t);
    ${roughClipmap ? `// Glass, water and pools show a picture of what they reflect: they always shade the hit.
    var cached = vec4f(0.0);
    if (!isGlass && !isWater && roughHitShare(effRough, wetPool, hpx, rp.state.x)) { cached = roughHitLight(startR, safe, hitR); }
    var hitCol = cached.rgb;
    if (cached.a <= 0.0) { hitCol = reflLitHit(startR, safe, hitR, rp.state.z * 2u, spillFade); }` : 'var hitCol = reflLitHit(startR, safe, hitR, rp.state.z * 2u, spillFade);'}
    // Distance-capped (< 32 m) dynamic local-light spill in split reflections (localLights is bound in reflTraceLayout1, #2095).
    if (${rough('cached.a <= 0.0 && ')}NIGHT && g.weather.z > 0.0 && hitR.t < 320.0) {
      let hStuff = hitR.kind & 15u;
      let hCi = (hitR.kind >> 8u) & 255u;
      let hMat = looks.material[hStuff];
      var hAlb = hMat.colour;
      if (hCi != 0u && !(hStuff == 11u && hCi >= ${UPPER_WINDOW_CI_MIN}u)) { hAlb = looks.palette[hCi].rgb; }
      let hN = select(-safe, hitR.n, dot(hitR.n, hitR.n) >= 0.5);
      let hRough = select(hMat.rough, min(hMat.rough, 0.22), (hitR.kind & 128u) != 0u);
      hitCol += evalLocalLights(startR + safe * hitR.t, hN, safe, hAlb, hRough, 0.0, 0.0) * (g.weather.z * spillFade);
    }
    let reflCol = air(hitCol, safe, hitR.t);
    if (isWater) {
      let distEnd = select(5600.0, ${wgslF32(STYLE_C_WATER_REFL.distEnd)}, styleWater);
      let hitEnd = select(7200.0, ${wgslF32(STYLE_C_WATER_REFL.hitEnd)}, styleWater);
      let waterFade = (1.0 - smoothstep(select(1800.0, ${wgslF32(STYLE_C_WATER_REFL.distFrom)}, styleWater), distEnd, v1.x)) * (1.0 - smoothstep(select(2400.0, ${wgslF32(STYLE_C_WATER_REFL.hitFrom)}, styleWater), hitEnd, hitR.t));
      seen = mix(skySeen, reflCol, waterFade);
    } else {
      seen = reflCol;
    }
  }
  if (NIGHT && wetNight > 0.0 && shadeExtra.anchorInfo.w < 0.5) {
    let lamp = wetLampHeads(startR, safe, hitR.t, effRough, g.pixel, v1.x);
    let signs = wetLitSigns(startR, safe, hitR.t, effRough, g.pixel);
    seen += lamp.rgb + signs.rgb;
    if (lamp.w >= 0.0) { outReflT = min(outReflT, lamp.w); }
    if (signs.w >= 0.0) { outReflT = min(outReflT, signs.w); }
  }
  textureStore(reflRawOut, vec2i(hpx), vec4f(min(max(seen, vec3f(0.0)), vec3f(60000.0)), outReflT));
}

// Stage 3: 3x3 visSurfTag plane-ID bilateral spatial filter + virtual-path (hit.t + reflT) temporal accumulation.
@compute @workgroup_size(8, 8, 1)
fn cs_refl_denoise(@builtin(global_invocation_id) gid: vec3u) {
${REFL_DENOISE_BODY}
}
${lampFold ? LAMP_SPEC_DENOISE_WGSL : ''}
${CUBE_FACE_DIR_WGSL}

// Stage 4: tiered (64/128/256) HDR City Environment Reflection Cubemap raytracer (#584).
// Traces mip 0 directly through the static 64-tree world around the active hero vehicle (lifted +1.2 m).
// Rolling faces wrap modulo 6 so a 2-face slice starting at face 5 covers faces 5 and 0.
@compute @workgroup_size(8, 8, 1)
fn cs_env_probe(@builtin(global_invocation_id) gid: vec3u) {
  let faceCount = envProbeParams.faceInfo.y;
  let probeSize = select(${ENV_PROBE_SIZE}u, envProbeParams.faceInfo.w, envProbeParams.faceInfo.w != 0u);
  let face = (envProbeParams.faceInfo.x + gid.z) % 6u;
  if (gid.x >= probeSize || gid.y >= probeSize || gid.z >= faceCount) { return; }
  let uv = (vec2f(gid.xy) + vec2f(0.5)) / f32(probeSize);
  let rd = cubeFaceDir(face, uv);
  let safe = select(rd, vec3f(0.00001), abs(rd) < vec3f(0.00001));
  let ro = envProbeParams.originT0.xyz;
  let t0 = envProbeParams.originT0.w;

  // Cone footprint per texel: 0.016 rad/cell-distance was tuned for a 64 px face; scale it with the face size.
  let coneSpread = 0.016 * ${ENV_PROBE_SIZE}.0 / f32(probeSize);
  let hitR = reflTrace(ro, safe, t0, 0u, 52u, 0.25, coneSpread, true, false);
  let reflectCloud = select(0.55, 0.35, shadeExtra.atmoInfo.y > 0.5);
  var seen = reflSky(safe, reflectCloud);
  let fogLvl = envProbeParams.fogInfo.x;
  let fogCol = envProbeParams.fogInfo.yzw;
  if (hitR.t >= 0.0) {
    seen = air(reflLitHit(ro, safe, hitR, envProbeParams.faceInfo.z * 2u, 0.0), safe, hitR.t);
    if (fogLvl > 0.01) {
      let fogAmt = 1.0 - exp(-max(hitR.t - 80.0, 0.0) * (0.0006 + 0.0022 * fogLvl) * fogLvl);
      seen = mix(seen, fogCol, clamp(fogAmt, 0.0, 0.92));
    }
  } else {
    if (safe.y < -0.02) {
      let groundBounce = g.lightFill.rgb * 0.14;
      seen = mix(seen, groundBounce, smoothstep(-0.02, -0.28, safe.y));
    } else if (fogLvl > 0.01) {
      let horizFog = (1.0 - smoothstep(0.0, 0.42, safe.y)) * clamp(fogLvl * 0.85, 0.0, 0.85);
      seen = mix(seen, fogCol, horizFog);
    }
  }
  textureStore(envProbeOut, vec2i(gid.xy), i32(face), vec4f(min(max(seen, vec3f(0.0)), vec3f(48.0)), 1.0));
}
`
}
