// Water that flows (#140, #165), as the core tells it (water.rs): how high its top stands over each
// column of a window of the world. Drawn in two passes using a persistent front-most water depth
// buffer (`waterDepth`) while reading opaque scene depth (`to.depth`) for smoothed Beer-Lambert
// depth absorption, clean shoreline/obstacle/plunge foam, dual-layer normal ripples, Schlick
// Fresnel (F0 = 0.02), crisp GGX sun specular glints, and sky/horizon reflection in linear HDR.
import { DEPTH, FAR, NEAR, shader, type Target } from '../probe/gpu.ts'
import { AIR, GLOBALS, GLOBALS_BYTES, SUNLIT, VELOCITY_FORMAT, type Marcher, type View } from './march.ts'
import { LIGHTS_BYTES, LOCAL_LIGHTS_STRUCT, localLightsEval } from './lights.ts'
import { REACTIVE_FORMAT } from './taa.ts'
import { createComputePipelineAsync, createRenderPipelineAsync } from './pipeline-registry.ts'

/** The march's motion vectors' target (march.ts VELOCITY_FORMAT), blended by the alpha `told` writes: the sentinel or what was there. */
const VELOCITY_TARGET: GPUColorTargetState = {
  format: VELOCITY_FORMAT,
  blend: { color: { srcFactor: 'src-alpha', dstFactor: 'one-minus-src-alpha', operation: 'add' }, alpha: { srcFactor: 'zero', dstFactor: 'one', operation: 'add' } },
}
const CODE = /* wgsl */ `
struct U {
  eye: vec3f, tanHalf: f32,
  right: vec3f, aspect: f32,
  up: vec3f, time: f32,
  forward: vec3f, day: f32,
  sun: vec3f, col: f32,
  // Where the window's low corner is from the anchor the eye is measured from (its height is the base the tops are over).
  origin: vec3f, resX: f32,
  // The box round the wet columns: its low corner, how many across.
  box: vec4u,
  sky: vec3f, resY: f32,
  hasWorld: u32, pad0: u32, pad1: u32, pad2: u32,
}
@group(0) @binding(0) var<uniform> u: U;
@group(0) @binding(1) var heights: texture_2d<u32>;
@group(0) @binding(2) var depthTex: texture_depth_2d;
${GLOBALS}
${LOCAL_LIGHTS_STRUCT}
@group(1) @binding(0) var<uniform> g: Globals;
@group(1) @binding(1) var sunMap: texture_2d_array<f32>;
@group(1) @binding(2) var<uniform> localLights: LocalLights;
${SUNLIT}
${AIR}
${localLightsEval()}

struct Out {
  @invariant @builtin(position) pos: vec4f,
  @location(0) seen: vec3f,
  @location(1) plan: vec2f,
  // x: smooth heightfield column depth h (cells), y: flow speed, z: boundary edge (0 outer, 1 interior), w: radial wet coverage (0..1).
  @location(2) more: vec4f,
  // x: surface height over base, y: plunge-pool proximity (0..1), z: height above nearby pool floor (cells).
  @location(3) fallInfo: vec3f,
}
const NEAR = ${NEAR.toFixed(1)};
const FAR = ${FAR.toFixed(1)};
fn word(c: vec2i) -> u32 {
  let size = vec2i(textureDimensions(heights));
  if (any(c < vec2i(0)) || any(c >= size)) { return 0u; }
  return textureLoad(heights, c, 0).r;
}
fn linearDepth(d: f32) -> f32 {
  return select(FAR, min(NEAR / max(d, 1e-7), FAR), d > 0.0);
}
@vertex fn vs(@builtin(vertex_index) v: u32, @builtin(instance_index) i: u32) -> Out {
  let column = vec2i(i32(u.box.x + i % u.box.z), i32(u.box.y + i / u.box.z));
  let corner = vec2i(i32(v & 1u), i32((v >> 1u) & 1u));
  var out: Out;
  if ((word(column) >> 18u) == 0u) {
    // A dry column: nothing of it is drawn.
    out.pos = vec4f(2.0, 2.0, 2.0, 1.0);
    return out;
  }
  // The corner's height, depth and speed: the mean of the wet columns round it that are of this column's storey.
  // Water told as lying over other water (the word's top bit, #226) has a deck under it: its top is not joined
  // to the tops of the water below, or a sheet of falling water would hang from every flooded bridge.
  let vtx = column + corner;
  let storey = word(column) >> 31u;
  var top = 0.0; var deep = 0.0; var fast = 0.0; var n = 0.0; var dry = 0.0;
  for (var k = 0; k < 4; k++) {
    let w = word(vtx - vec2i(k & 1, k >> 1u));
    if ((w >> 18u) == 0u) { dry += 1.0; continue; }
    if ((w >> 31u) != storey) { continue; }
    top += f32(w & 0x3ffffu) / 8.0;
    deep += f32((w >> 18u) & 255u) / 16.0;
    fast += f32((w >> 26u) & 31u) * 2.0;
    n += 1.0;
  }
  top /= n;
  // At outer boundary vertices (dry >= 2) both edge and column depth h reach 0 cleanly.
  let edge = clamp((2.0 - dry) * 0.5, 0.0, 1.0);
  deep = (deep / n) * edge;

  // Radial column neighborhood around the corner vertex:
  // - wetCov blurs out grid-aligned shoreline stair-steps into smooth organic contours;
  // - minFallDist / minLocalTop detect where falling waterfall sheets plunge into the pool.
  var wetSum = 0.0;
  var wtSum = 0.0;
  var minFallDist = 6.5;
  var minLocalTop = top;
  for (var oz = -6; oz <= 5; oz++) {
    for (var ox = -6; ox <= 5; ox++) {
      let dist = length(vec2f(f32(ox) + 0.5, f32(oz) + 0.5));
      if (dist > 6.2) { continue; }
      let nw = word(vtx + vec2i(ox, oz));
      let isWet = (nw >> 18u) != 0u;
      if (dist <= 3.5) {
        let wt = 1.0 - dist / 3.5;
        wtSum += wt;
        // Under a storey of water over it this water goes on; a storey's own water ends where its deck does.
        if (isWet && (nw >> 31u) >= storey) { wetSum += wt; }
      }
      if (isWet && (nw >> 31u) == storey) {
        let nt = f32(nw & 0x3ffffu) / 8.0;
        if (nt > top + 14.0) {
          minFallDist = min(minFallDist, dist);
        }
        if (dist <= 2.8) {
          minLocalTop = min(minLocalTop, nt);
        }
      }
    }
  }
  let wetCov = wetSum / max(wtSum, 1e-4);
  let plunge = smoothstep(6.0, 0.9, minFallDist);
  let heightAbovePool = max(top - minLocalTop, 0.0);

  let at = vec2f(vtx) * u.col;
  // Drawn a little over where it is: thin water an inch over a road would fight the road for each pixel.
  let world = u.origin + vec3f(at.x, top + 0.25, at.y) - u.eye;
  let d = dot(world, u.forward);
  out.pos = vec4f(dot(world, u.right) / (u.tanHalf * u.aspect), dot(world, u.up) / u.tanHalf, NEAR, d);
  out.seen = world;
  out.plan = at;
  out.more = vec4f(deep, fast / n, edge, wetCov);
  out.fallInfo = vec3f(top, plunge, heightAbovePool);
  return out;
}
fn lump(c: vec2i) -> f32 {
  var h = (u32(c.x) * 73856093u) ^ (u32(c.y) * 83492791u);
  h = (h ^ (h >> 13u)) * 0x5bd1e995u;
  return f32((h ^ (h >> 15u)) >> 8u) / 16777216.0;
}
fn noise1(p: vec2f) -> f32 {
  let c = vec2i(floor(p));
  let f = fract(p);
  let e = f * f * (3.0 - 2.0 * f);
  return mix(mix(lump(c), lump(c + vec2i(1, 0)), e.x), mix(lump(c + vec2i(0, 1)), lump(c + vec2i(1, 1)), e.x), e.y);
}
// Smooth, coherent, Nyquist-filtered liquid wave heightfield (broad directional swells + cross waves + gentle wavelets).
fn waveHeight(p: vec2f, run: f32, midFade: f32, detailFade: f32) -> f32 {
  let a = noise1(p * 0.34 + vec2f(run * 0.72, run * 0.44));
  let rot = vec2f(p.x * 0.80 - p.y * 0.60, p.x * 0.60 + p.y * 0.80);
  let b = noise1(rot * 0.62 + vec2f(-run * 0.92, run * 0.70) + vec2f(a * 0.36, -a * 0.28));
  let rot2 = vec2f(p.x * 0.42 + p.y * 0.91, -p.x * 0.91 + p.y * 0.42);
  let c = noise1(rot2 * 0.92 - vec2f(run * 1.10, -run * 0.84));
  return a * 0.68 + b * 0.42 * midFade + c * 0.22 * detailFade;
}
// Multi-scale cellular/FBM lacy foam field animated with surface flow and footprint-filtered fine detail.
fn foamField(p: vec2f, run: f32, detailFade: f32) -> f32 {
  let n1 = noise1(p * 0.78 - vec2f(run * 1.35, run * 0.92));
  let warp = vec2f(n1 - 0.5, noise1(p.yx * 0.88 + vec2f(run * 1.05, -run * 0.78)) - 0.5);
  let n2 = noise1(p * 1.75 + warp * 1.15 + vec2f(run * 1.15, -run * 0.68));
  let n3 = mix(0.5, noise1(p * 3.10 - warp * 0.95 + vec2f(-run * 1.65, run * 1.20)), detailFade);
  return n1 * 0.44 + n2 * 0.38 + n3 * 0.18;
}
fn ggxLobe(NdotH: f32, NdotV: f32, NdotL: f32, VdotH: f32, rough: f32) -> f32 {
  let a = rough * rough;
  let a2 = a * a;
  let denom = NdotH * NdotH * (a2 - 1.0) + 1.0;
  let D = a2 / max(3.14159265 * denom * denom, 1e-6);
  let k = (rough + 1.0) * (rough + 1.0) * 0.125;
  let G = (NdotV / (NdotV * (1.0 - k) + k)) * (NdotL / (NdotL * (1.0 - k) + k));
  let F = 0.02 + 0.98 * pow(1.0 - VdotH, 5.0);
  return (D * G * F) / max(4.0 * NdotV * NdotL, 1e-4) * NdotL;
}

// Pass 1 (depth-only pre-pass): discards water fragments occluded by opaque world geometry (to.depth)
// via direct raw-Z comparison and writes the front-most visible water surface depth into waterDepth
// so water-vs-water self-overlap (waterfall sheets vs pool surface) is resolved cleanly before shading.
@fragment fn fsDepth(in: Out) {
  let maxCoord = vec2i(max(i32(u.resX) - 1, 0), max(i32(u.resY) - 1, 0));
  let px = clamp(vec2i(in.pos.xy), vec2i(0), maxCoord);
  let sceneD = textureLoad(depthTex, px, 0);
  if (in.pos.z <= sceneD) { discard; }
}

// Pass 2 (front-most water shade pass): @invariant position + depthCompare == 'less-equal' against
// waterDepth guarantees each pixel shades only the single front-most water surface with zero zipper
// holes while reading to.depth for smoothed Beer-Lambert depth absorption.
fn shadeWater(in: Out) -> vec4f {
  let maxCoord = vec2i(max(i32(u.resX) - 1, 0), max(i32(u.resY) - 1, 0));
  let px = clamp(vec2i(in.pos.xy), vec2i(0), maxCoord);
  let sceneD = textureLoad(depthTex, px, 0);
  if (in.pos.z <= sceneD) { discard; }
  let sceneLinearZ = linearDepth(sceneD);
  let waterLinearZ = dot(in.seen, u.forward);

  let h = in.more.x;
  let fast = in.more.y;
  let edge = in.more.z;
  let wetCov = in.more.w;
  let surfHigh = in.fallInfo.x;
  let plunge = in.fallInfo.y;
  let heightAbovePool = in.fallInfo.z;

  let dist = length(in.seen);
  let rd = in.seen / max(dist, 1e-4);
  let look = -rd;
  let cosEye = max(dot(rd, u.forward), 0.12);
  let absRdY = abs(rd.y);

  // 5-tap cross filter on scene depth (rejecting discontinuities > 2 cells) plus vertical-obstacle
  // contact detection (tower legs, walls, floating debris piercing or rising sharply at the waterline).
  var zSum = sceneLinearZ;
  var zWeight = 1.0;
  var obsHit = 0.0;
  let cross1 = array<vec2i, 4>(vec2i(3, 0), vec2i(-3, 0), vec2i(0, 3), vec2i(0, -3));
  for (var k = 0; k < 4; k++) {
    let np = clamp(px + cross1[k], vec2i(0), maxCoord);
    let nz = linearDepth(textureLoad(depthTex, np, 0));
    if (nz > waterLinearZ && abs(nz - sceneLinearZ) <= 2.0) {
      zSum += nz;
      zWeight += 1.0;
    }
    // Obstacle piercing the water surface nearby (depth-bounded so foreground silhouettes never halo distant water).
    if (nz <= waterLinearZ + 0.08 && (waterLinearZ - nz) < 4.0) {
      obsHit += 0.36;
    } else if ((sceneLinearZ - nz) * absRdY > 1.8 && (nz - waterLinearZ) * absRdY < 0.65) {
      obsHit += 0.22;
    }
  }
  let cross2 = array<vec2i, 4>(vec2i(6, 0), vec2i(-6, 0), vec2i(0, 6), vec2i(0, -6));
  for (var k = 0; k < 4; k++) {
    let np = clamp(px + cross2[k], vec2i(0), maxCoord);
    let nz = linearDepth(textureLoad(depthTex, np, 0));
    if (nz <= waterLinearZ + 0.08 && (waterLinearZ - nz) < 4.0) {
      obsHit += 0.16;
    }
  }
  let filteredLinearZ = zSum / zWeight;
  // Combine filtered scene vertical depth (minus the 0.25-cell mesh lift) with the heightfield's
  // smooth interpolated column depth h so 10 cm sloping street steps never cause interior depth bands.
  let sceneRayDepth = max(filteredLinearZ - waterLinearZ, 0.0) / cosEye;
  let sceneVert = max(sceneRayDepth * absRdY - 0.25, 0.0);
  let smoothVert = mix(h, clamp(sceneVert, max(h - 0.4, 0.0), h + 3.5), 0.16);
  let waterDepth = smoothVert / max(absRdY, 0.36);

  // Geometric surface normal from screen derivatives, perturbed by smooth Nyquist-filtered liquid waves.
  var geomN = normalize(cross(dpdx(in.seen), dpdy(in.seen)));
  if (geomN.y < 0.0) { geomN = -geomN; }
  let steep = 1.0 - geomN.y;
  let fall = clamp(steep * 2.4 - 0.3, 0.0, 1.0);
  let run = u.time * (1.1 + fast * 0.16);
  let fw = max(length(fwidth(in.plan)), 1e-4);
  let detailFade = 1.0 - smoothstep(0.18, 0.75, fw);
  let midFade = 1.0 - smoothstep(0.35, 1.15, fw);
  let swellFade = 1.0 - smoothstep(0.75, 2.40, fw);
  let eps = clamp(0.28 + fw * 0.32, 0.28, 0.85);
  let h0 = waveHeight(in.plan, run, midFade, detailFade);
  let hx = waveHeight(in.plan + vec2f(eps, 0.0), run, midFade, detailFade);
  let hz = waveHeight(in.plan + vec2f(0.0, eps), run, midFade, detailFade);
  let rippleAmp = mix(0.36, 0.46, clamp(fast * 0.08 + plunge * 0.40, 0.0, 1.0)) * (0.40 + 0.60 * swellFade);
  let waveGrad = vec3f((h0 - hx) / eps, 0.0, (h0 - hz) / eps);
  let n = normalize(geomN + waveGrad * rippleAmp);

  let NdotV = max(dot(n, look), 0.001);
  // Schlick Fresnel with physical water F0 = 0.02.
  let fresnel = 0.02 + 0.98 * pow(1.0 - NdotV, 5.0);

  // World lighting: sun radiance, sky fill, sky/horizon reflection, directional shadow reception, and local lights.
  let worldP = in.seen + u.eye;
  var worldSun = 1.0;
  var sunCol = vec3f(1.0, 0.94, 0.82) * mix(0.05, 1.45, u.day);
  var skyFill = u.sky * mix(0.05, 1.0, u.day);
  let reflDir = reflect(rd, n);
  var envRefl = mix(u.sky * 0.72, u.sky * 1.15, pow(clamp(reflDir.y, 0.0, 1.0), 0.55)) * mix(0.05, 1.0, u.day);
  if (u.hasWorld != 0u && g.levels > 0u) {
    let sunny = sunlit(worldP, geomN, 0u);
    if (sunny >= 0.0) { worldSun = sunny; }
    sunCol = g.lightSun.rgb * 2.6;
    skyFill = g.lightFill.rgb * 1.45;
    let skyDir = vec3f(reflDir.x, max(reflDir.y, 0.015), reflDir.z);
    let skySample = skyBase(skyDir);
    let horizonBand = g.skyHorizon.rgb * 0.65;
    // Open sky still reflects brightly on shaded water; sunlight adds a subtle boost.
    envRefl = mix(horizonBand * 0.48, skySample * 1.18, smoothstep(-0.10, 0.18, reflDir.y)) * mix(0.95, 1.10, worldSun);
  }

  // Beer-Lambert exponential depth absorption: shallow rims stay crystal clear, deeper pools shift to rich teal-blue.
  let absorb = exp(-waterDepth * vec3f(0.28, 0.11, 0.060));
  let bgKeep = dot(absorb, vec3f(0.299, 0.587, 0.114));
  let bodyAlpha = clamp(1.0 - bgKeep, 0.0, 0.92);
  let NdotL = max(dot(n, u.sun), 0.001);
  let waterLight = skyFill * 1.45 + vec3f(0.16, 0.20, 0.23) * mix(0.04, 1.0, u.day) + sunCol * (NdotL * worldSun * 0.42 + 0.08 * worldSun);
  let shallowCol = vec3f(0.036, 0.30, 0.36);
  let deepCol = vec3f(0.008, 0.105, 0.195);
  let bodyTint = mix(deepCol, shallowCol, absorb);
  let waterBody = bodyTint * waterLight;

  // Smooth, footprint-filtered dual-lobe GGX sun specular highlights on coherent liquid waves.
  let H = normalize(u.sun + look);
  let NdotH = max(dot(n, H), 0.0);
  let VdotH = max(dot(look, H), 0.0);
  let roughTightBase = mix(0.11, 0.15, clamp(fast * 0.06, 0.0, 1.0));
  let roughSheenBase = mix(0.22, 0.30, clamp(fast * 0.08, 0.0, 1.0));
  let roughTight = min(sqrt(roughTightBase * roughTightBase + fw * 0.12), 0.50);
  let roughSheen = min(sqrt(roughSheenBase * roughSheenBase + fw * 0.12), 0.62);
  let ggxTight = min(ggxLobe(NdotH, NdotV, NdotL, VdotH, roughTight), 6.0);
  let ggxSheen = min(ggxLobe(NdotH, NdotV, NdotL, VdotH, roughSheen), 2.5);
  var specCol = sunCol * ((ggxTight * 1.75 + ggxSheen * 1.25) * worldSun);

  if (u.hasWorld != 0u && localLights.info.x > 0u) {
    specCol += evalLocalLights(worldP, n, rd, bodyTint * 0.8, 0.14, 0.0, 0.0);
  }

  // Premultiplied liquid layer: energy-conserving refracted body + Fresnel sky reflection + GGX sun highlight.
  var premulRgb = waterBody * (bodyAlpha * (1.0 - fresnel)) + envRefl * fresnel + specCol;
  var outAlpha = clamp(1.0 - bgKeep * (1.0 - fresnel), 0.0, 0.96);

  // Clean shoreline fade, vertical obstacle collars, and turbulent plunge-pool splash foam.
  let foamTex = foamField(in.plan, run, detailFade);
  let shoreMask = wetCov + (foamTex - 0.5) * 0.24;
  // Outer rim ramps smoothly to 0.0 at h -> 0 and outer wet boundary BEFORE the shoreline foam ring peaks.
  let shoreAlpha = smoothstep(0.40, 0.80, shoreMask) * smoothstep(0.0, 0.24, edge) * smoothstep(0.0, 0.14, h);
  let shoreInner = smoothstep(0.58, 0.75, shoreMask);
  let shoreOuter = 1.0 - smoothstep(0.76, 0.90, shoreMask);
  let shoreBand = shoreInner * shoreOuter * smoothstep(0.90, 0.16, h) * smoothstep(0.10, 0.30, h) * (1.0 - fall);
  let shoreFoam = shoreBand * smoothstep(0.56, 0.84, foamTex) * 0.38;

  // Vertical obstacle contact foam (tower legs, walls, floating debris) only in real standing pool water.
  let obsBand = clamp(obsHit, 0.0, 1.0) * smoothstep(0.60, 0.86, wetCov) * smoothstep(0.28, 0.65, h) * (1.0 - fall);
  let obsFoam = obsBand * smoothstep(0.40, 0.76, foamTex + obsBand * 0.28) * 0.82;

  // Irregular frothy plunge-pool splash breakup where vertical falling waterfall sheets meet the horizontal pool.
  let splashLobe = noise1(in.plan * 0.36 - vec2f(run * 0.72, run * 0.52)) * 0.62 + noise1(in.plan * 0.80 + vec2f(run * 1.10, -run * 0.82)) * 0.38;
  let plungeTex = foamField(in.plan * 1.28, run * 1.50, detailFade);
  let plungeWarp = clamp(plunge * 1.15 + (splashLobe - 0.45) * 0.88 * smoothstep(0.02, 0.38, plunge), 0.0, 1.0);
  let plungePoolFoam = (1.0 - fall) * smoothstep(0.16, 0.68, plungeWarp) * smoothstep(0.16, 0.64, plungeTex + plungeWarp * 0.56);
  let churn = clamp((fast - 4.4) / 7.5, 0.0, 1.0) * (1.0 - fall);
  let churnFoam = churn * smoothstep(0.62 - 0.26 * churn, 0.86, foamTex) * 0.52;

  let foam = clamp(max(max(shoreFoam, obsFoam), max(plungePoolFoam, churnFoam)), 0.0, 1.0);
  let foamLight = skyFill * 1.15 + vec3f(0.18, 0.20, 0.22) * mix(0.04, 1.0, u.day) + sunCol * (0.14 + 0.52 * NdotL) * worldSun;
  let foamCol = vec3f(0.90, 0.96, 1.02) * foamLight;
  let foamAlpha = clamp(foam * 0.82 + plungePoolFoam * 0.14, 0.0, 0.95);
  premulRgb = foamCol * foamAlpha + premulRgb * (1.0 - foamAlpha);
  outAlpha = foamAlpha + outAlpha * (1.0 - foamAlpha);

  // Waterfall sheet: steep drops break into aerated whitewater streaks with irregular frothy plunge-base breakup.
  if (fall > 0.001) {
    let streak = noise1(vec2f((in.plan.x + in.plan.y) * 1.1, surfHigh * 0.16 + u.time * 9.0)) * 0.6 + noise1(vec2f((in.plan.x - in.plan.y) * 2.4, surfHigh * 0.42 + u.time * 14.0)) * 0.4;
    let splashReach = 6.0 + splashLobe * 22.0;
    let baseSplash = smoothstep(splashReach, 0.0, heightAbovePool) * smoothstep(0.18, 0.66, plungeTex + smoothstep(7.0, 0.0, heightAbovePool) * 0.52);
    let white = clamp(smoothstep(0.28, 0.68, streak) + baseSplash * 0.78, 0.0, 1.0);
    let fallCol = mix(vec3f(0.12, 0.42, 0.52), vec3f(0.92, 0.98, 1.04), white) * foamLight;
    let fallAlpha = clamp(0.32 + 0.62 * white + baseSplash * 0.16, 0.0, 0.96);
    premulRgb = mix(premulRgb, fallCol * fallAlpha, fall);
    outAlpha = mix(outAlpha, fallAlpha, fall);
  }

  let finalMask = mix(shoreAlpha, 1.0, fall);
  premulRgb *= finalMask;
  outAlpha *= finalMask;
  return vec4f(max(premulRgb, vec3f(0.0)), clamp(outAlpha, 0.0, 1.0));
}
@fragment fn fs(in: Out) -> @location(0) vec4f { return shadeWater(in); }
// TAA reads a velocity of (2, 2) as "nothing to reproject here" (taa.ts). Water writes no depth of the march's and no
// vector of its own, so where it is drawn the march's vector was that of whatever lies behind it, and a waterfall or a
// pool was reprojected with the wall or the floor and ghosted when the eye moved (#407). The second target's blend
// takes the sentinel where the water covers more than a twentieth of the pixel (alpha 1) and keeps the march's
// vector where it does not (alpha 0).
struct Told { @location(0) col: vec4f, @location(1) vel: vec4f }
fn told(c: vec4f) -> Told { return Told(c, vec4f(2.0, 2.0, 0.0, select(0.0, 1.0, c.a > 0.05))); }
@fragment fn fsVel(in: Out) -> Told { return told(shadeWater(in)); }
`

export interface FlowingPoolBounds {
  readonly active: boolean
  readonly minX: number
  readonly minZ: number
  readonly maxX: number
  readonly maxZ: number
  readonly waterY: number
}

export interface Flowing {
  /** What the core told of the water (the words of a FLOW record). */
  set(words: Uint32Array<ArrayBuffer>): void
  draw(encoder: GPUCommandEncoder, to: Target, view: View, time: number): void
  /** Where the light comes from, how much of the day it is, and the colour of the sky it mirrors (as the screen shows it). */
  light(sun: readonly number[], day: number): void
  /** How many columns the last word of it covered: for the checks. */
  readonly columns: number
  /** Active world-space bounds & mean surface elevation of the flowing water window (for `WaterCausticsInput.pool`). */
  readonly poolBounds: FlowingPoolBounds
  /** Places where it lands after a fall (the world's finest cells), a few of them: mist rises there. */
  readonly landings: readonly [number, number, number][]
  /** The water the heights cannot show (#226), once `forest()` has been asked for: null until then. */
  readonly bricks: BrickForest | null
  /** Makes the forest of bricks this water draws with while it holds any. Nothing is made until this is asked. */
  forest(): Promise<BrickForest>
  warm?(): Promise<void>
  /** Releases the viewport-sized water depth texture before orientation refit or background trim (#2641). */
  releaseScreenTargets?(): void
  destroy?(): void
}

export async function flowing(device: GPUDevice, format: GPUTextureFormat, march?: Marcher, options?: { defer?: boolean }): Promise<Flowing> {
  const both = GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT
  const ownLayout = device.createBindGroupLayout({
    entries: [
      { binding: 0, visibility: both, buffer: {} },
      { binding: 1, visibility: GPUShaderStage.VERTEX, texture: { sampleType: 'uint' } },
      { binding: 2, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'depth' } },
    ],
  })
  const worldLayout = device.createBindGroupLayout({
    entries: [
      { binding: 0, visibility: GPUShaderStage.FRAGMENT, buffer: {} },
      { binding: 1, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'unfilterable-float', viewDimension: '2d-array' } },
      { binding: 2, visibility: GPUShaderStage.FRAGMENT, buffer: {} },
    ],
  })
  const depthLayout = device.createPipelineLayout({ bindGroupLayouts: [ownLayout] })
  const shadeLayout = device.createPipelineLayout({ bindGroupLayouts: [ownLayout, worldLayout] })
  const blend: GPUBlendComponent = { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' }
  let depthPipeline: GPURenderPipeline | null = null
  let shadePipeline: GPURenderPipeline | null = null
  let shadeVelPipeline: GPURenderPipeline | null = null
  let warming: Promise<void> | null = null
  const warm = (): Promise<void> => {
    if (depthPipeline && shadePipeline && shadeVelPipeline) return Promise.resolve()
    return (warming ??= shader(device, 'water', CODE).then((module) =>
      Promise.all([
        createRenderPipelineAsync(device, {
          label: 'water-depth-prepass', layout: depthLayout,
          vertex: { module, entryPoint: 'vs' },
          fragment: { module, entryPoint: 'fsDepth', targets: [] },
          depthStencil: { format: DEPTH, depthWriteEnabled: true, depthCompare: 'greater' },
          primitive: { topology: 'triangle-strip', cullMode: 'none' },
        }, { warmPhase: 'first5m' }),
        createRenderPipelineAsync(device, {
          label: 'water-shade', layout: shadeLayout,
          vertex: { module, entryPoint: 'vs' },
          fragment: { module, entryPoint: 'fs', targets: [{ format, blend: { color: blend, alpha: blend } }] },
          depthStencil: { format: DEPTH, depthWriteEnabled: false, depthCompare: 'greater-equal' },
          primitive: { topology: 'triangle-strip', cullMode: 'none' },
        }, { warmPhase: 'first5m' }),
        createRenderPipelineAsync(device, {
          label: 'water-shade-velocity', layout: shadeLayout,
          vertex: { module, entryPoint: 'vs' },
          fragment: { module, entryPoint: 'fsVel', targets: [{ format, blend: { color: blend, alpha: blend } }, VELOCITY_TARGET] },
          depthStencil: { format: DEPTH, depthWriteEnabled: false, depthCompare: 'greater-equal' },
          primitive: { topology: 'triangle-strip', cullMode: 'none' },
        }, { warmPhase: 'first5m' }),
      ]),
    ).then(
      ([d, s, sv]) => { depthPipeline = d; shadePipeline = s; shadeVelPipeline = sv },
      (e) => { warming = null; console.error('water pipeline failed', e) },
    ))
  }
  if (!options?.defer) await warm()
  const uniforms = device.createBuffer({ size: 144, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
  const dummyGlobals = device.createBuffer({ size: GLOBALS_BYTES, usage: GPUBufferUsage.UNIFORM })
  const dummySun = device.createTexture({ size: [1, 1, 1], format: 'r32float', usage: GPUTextureUsage.TEXTURE_BINDING })
  const dummyLights = device.createBuffer({ size: LIGHTS_BYTES, usage: GPUBufferUsage.UNIFORM })
  const fallbackWorldBind = device.createBindGroup({
    layout: worldLayout,
    entries: [
      { binding: 0, resource: { buffer: dummyGlobals } },
      { binding: 1, resource: dummySun.createView({ dimension: '2d-array' }) },
      { binding: 2, resource: { buffer: dummyLights } },
    ],
  })
  let texture: GPUTexture | null = null, heightsView: GPUTextureView | null = null
  let waterDepthTex: GPUTexture | null = null, waterDepthView: GPUTextureView | null = null
  let waterDepthSize: readonly [number, number] = [0, 0]
  const waterDepthFor = (to: Target) => {
    const alloc = to.allocSize ?? to.size
    if (!waterDepthTex || waterDepthSize[0] !== alloc[0] || waterDepthSize[1] !== alloc[1]) {
      waterDepthTex?.destroy()
      waterDepthTex = device.createTexture({
        label: 'water-depth',
        size: [alloc[0], alloc[1]],
        format: DEPTH,
        usage: GPUTextureUsage.RENDER_ATTACHMENT,
      })
      waterDepthView = waterDepthTex.createView()
      waterDepthSize = [alloc[0], alloc[1]]
    }
    return waterDepthView!
  }
  let ownBind: { heights: GPUTextureView; depth: GPUTextureView; group: GPUBindGroup } | null = null
  const ownFor = (depth: GPUTextureView) => {
    if (!heightsView) return null
    if (ownBind?.heights !== heightsView || ownBind?.depth !== depth) {
      ownBind = {
        heights: heightsView,
        depth,
        group: device.createBindGroup({
          layout: ownLayout,
          entries: [
            { binding: 0, resource: { buffer: uniforms } },
            { binding: 1, resource: heightsView },
            { binding: 2, resource: depth },
          ],
        }),
      }
    }
    return ownBind.group
  }
  let worldBind: { march: Marcher; group: GPUBindGroup } | null = null
  const worldFor = () => {
    const active = march ?? (globalThis as { engine?: { march?: Marcher } }).engine?.march
    if (!active) return { group: fallbackWorldBind, hasWorld: 0, march: null }
    if (worldBind?.march !== active) {
      worldBind = {
        march: active,
        group: device.createBindGroup({
          layout: worldLayout,
          entries: [
            { binding: 0, resource: { buffer: active.globals } },
            { binding: 1, resource: active.sun.all },
            { binding: 2, resource: { buffer: active.localLights.buffer } },
          ],
        }),
      }
    }
    return { group: worldBind.group, hasWorld: 1, march: active }
  }
  let cells = new Uint32Array(0), side = 0
  // The window as last told: its low corner in the world, the base its tops are over, a column's width, the box of wet ones.
  let low = [0, 0], base = 0, col = 2, box = [0, 0, 0, 0], wet = 0
  const poolBoundsMut = { active: false, minX: 0, minZ: 0, maxX: 0, maxZ: 0, waterY: 0 }
  let landings: [number, number, number][] = []
  let sun: readonly number[] = [0.52, 0.62, 0.59], day = 1
  const block = new ArrayBuffer(144), f = new Float32Array(block), u = new Uint32Array(block)
  let bricks: BrickForest | null = null, growing: Promise<BrickForest> | null = null
  return {
    get columns() { return wet },
    get poolBounds() { return poolBoundsMut },
    get landings() { return landings },
    get bricks() { return bricks },
    forest() {
      growing ??= brickForest(device, format).then((made) => { made.light(sun, day); return (bricks = made) })
      return growing
    },
    light(from, isDay) { sun = from; day = isDay; bricks?.light(from, isDay) },
    set(words) {
      const i32 = new Int32Array(words.buffer, words.byteOffset, words.length), n = words[3]
      if (n !== side) {
        texture?.destroy()
        side = n
        cells = new Uint32Array(n * n)
        texture = device.createTexture({ size: [n, n], format: 'r32uint', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST })
        heightsView = texture.createView()
        ownBind = null
      }
      // What was wet is dry unless told again.
      for (let z = box[1]; z < box[1] + box[3]; z++) cells.fill(0, box[0] + side * z, box[0] + box[2] + side * z)
      low = [i32[0], i32[1]]; col = words[2]; base = i32[4]
      box = [words[5], words[6], words[7], words[8]]
      wet = 0
      let topSum = 0
      for (let z = 0; z < box[3]; z++) {
        const row = words.subarray(9 + z * box[2], 9 + (z + 1) * box[2])
        cells.set(row, box[0] + side * (box[1] + z))
        for (const w of row) if (w) { wet++; topSum += (w & 0x3ffff) / 8 }
      }
      poolBoundsMut.active = wet > 0
      if (wet > 0) {
        poolBoundsMut.minX = low[0] + box[0] * col
        poolBoundsMut.minZ = low[1] + box[1] * col
        poolBoundsMut.maxX = low[0] + (box[0] + box[2]) * col
        poolBoundsMut.maxZ = low[1] + (box[1] + box[3]) * col
        poolBoundsMut.waterY = base + topSum / wet
      }
      device.queue.writeTexture({ texture: texture! }, cells, { bytesPerRow: side * 4 }, [side, side])
      // Where it lands: a wet column three metres or more under a wet one beside it. Every seventh, two dozen at most.
      landings = []
      for (let z = box[1] + 1, k = 0; z < box[1] + box[3] - 1 && landings.length < 40; z++) for (let x = box[0] + 1; x < box[0] + box[2] - 1; x++) {
        const w = cells[x + side * z]
        if (!w) continue
        // Water of another storey beside it (on a deck over it) is not falling onto it.
        const top = (w & 0x3ffff) / 8, over = Math.max(...[cells[x + 1 + side * z], cells[x - 1 + side * z], cells[x + side * (z + 1)], cells[x + side * (z - 1)]].map((n) => (n && n >>> 31 === w >>> 31 ? (n & 0x3ffff) / 8 : 0)))
        if (over - top > 30 && k++ % 7 === 0 && landings.length < 24) landings.push([low[0] + x * col, base + top, low[1] + z * col])
      }
    },
    warm,
    draw(encoder, to, view, time) {
      // Water under water is drawn first, from its bricks: what lies over it is laid on top. A forest told to
      // cover every layer draws them all, and the heights are left out so that no surface is drawn twice.
      // It is drawn while it only wants bricks too: the rays of that pass are what ask for them. Until the first
      // brick of a forest of all the water has come, the heights still stand in for it.
      const velocity = worldFor().march?.velocityFor(to.allocSize ?? to.size) ?? null
      if (bricks && (bricks.bricks > 0 || bricks.wanted > 0)) bricks.draw(encoder, to, view, time, velocity)
      if (!wet || (bricks && bricks.bricks > 0 && bricks.covers === 'all')) return
      if (!depthPipeline || !shadePipeline || !shadeVelPipeline) { void warm(); return }
      const oGroup = ownFor(to.depth)
      if (!oGroup) return
      const wDepth = waterDepthFor(to)
      const { group: wGroup, hasWorld } = worldFor()
      const ax = Math.floor(view.eye[0] / 64) * 64
      const ay = Math.floor(view.eye[1] / 64) * 64
      const az = Math.floor(view.eye[2] / 64) * 64
      const sunLength = Math.hypot(sun[0], sun[1], sun[2])
      f[0] = view.eye[0] - ax; f[1] = view.eye[1] - ay; f[2] = view.eye[2] - az; f[3] = view.tanHalf
      f[4] = view.right[0]; f[5] = view.right[1]; f[6] = view.right[2]; f[7] = to.size[0] / to.size[1]
      f[8] = view.up[0]; f[9] = view.up[1]; f[10] = view.up[2]; f[11] = time
      f[12] = view.forward[0]; f[13] = view.forward[1]; f[14] = view.forward[2]; f[15] = day
      f[16] = sun[0] / sunLength; f[17] = sun[1] / sunLength; f[18] = sun[2] / sunLength; f[19] = col
      f[20] = low[0] - ax; f[21] = base - ay; f[22] = low[1] - az; f[23] = to.size[0]
      u[24] = box[0]; u[25] = box[1]; u[26] = box[2]; u[27] = box[3]
      // Fallback sky colour (linear HDR by day) when no Marcher is bound.
      f[28] = 0.38; f[29] = 0.56; f[30] = 0.82; f[31] = to.size[1]
      u[32] = hasWorld; u[33] = 0; u[34] = 0; u[35] = 0
      device.queue.writeBuffer(uniforms, 0, block)
      const count = box[2] * box[3]
      // Pass 1: depth-only pre-pass into persistent `waterDepth` while testing against `to.depth`.
      const prepass = encoder.beginRenderPass({
        label: 'water-depth-prepass',
        colorAttachments: [],
        depthStencilAttachment: {
          view: wDepth,
          depthClearValue: 0.0,
          depthLoadOp: 'clear',
          depthStoreOp: 'store',
        },
      })
      prepass.setViewport(0, 0, to.size[0], to.size[1], 0, 1)
      prepass.setScissorRect(0, 0, to.size[0], to.size[1])
      prepass.setPipeline(depthPipeline)
      prepass.setBindGroup(0, oGroup)
      prepass.draw(4, count)
      prepass.end()
      // Pass 2: shade only the single front-most water surface per pixel (depthCompare: 'less-equal'),
      // keeping `to.depth` bound as texture_depth_2d for smoothed Beer-Lambert depth absorption.
      const shadePass = encoder.beginRenderPass({
        label: 'water-shade',
        colorAttachments: velocity
          ? [{ view: to.color, loadOp: 'load', storeOp: 'store' }, { view: velocity, loadOp: 'load', storeOp: 'store' }]
          : [{ view: to.color, loadOp: 'load', storeOp: 'store' }],
        depthStencilAttachment: {
          view: wDepth,
          depthLoadOp: 'load',
          depthStoreOp: 'discard',
        },
      })
      shadePass.setViewport(0, 0, to.size[0], to.size[1], 0, 1)
      shadePass.setScissorRect(0, 0, to.size[0], to.size[1])
      shadePass.setPipeline(velocity ? shadeVelPipeline : shadePipeline)
      shadePass.setBindGroup(0, oGroup)
      shadePass.setBindGroup(1, wGroup)
      shadePass.draw(4, count)
      shadePass.end()
    },
    releaseScreenTargets() {
      waterDepthTex?.destroy(); waterDepthTex = null; waterDepthView = null; waterDepthSize = [0, 0]
    },
    destroy() {
      uniforms.destroy()
      dummyGlobals.destroy()
      dummySun.destroy()
      dummyLights.destroy()
      texture?.destroy(); texture = null; heightsView = null
      waterDepthTex?.destroy(); waterDepthTex = null; waterDepthView = null; waterDepthSize = [0, 0]
      ownBind = null
      worldBind = null
      bricks?.destroy?.()
      bricks = null
      growing = null
    },
  }
}

// ── Water the heights cannot show: a forest of bricks (#226) ─────────────────────────────────────────────────────
//
// The heights above are one top a column. Where water lies under other water (under a flooded deck, on the floor
// below a flooded floor) the core tells it as a signed distance field in bricks (water.rs `sdf_brick`): 8 x 8 x 8
// signed bytes, 6 x 6 x 6 of the brick's own and a voxel of its neighbours all round, so that reading between
// samples has no seam. They are kept in one 3D texture. A dense grid of the window (the root) says, for each
// place a brick could be, which brick is there and how coarse it is, in one read. A ray walks the root's cells and
// steps by the field inside the ones that hold a brick.
//
// Nothing is made that is not looked at: a place the core says holds a surface is marked wanted in the root, the
// rays that pass through it write a request into a small ring on the GPU, and the page reads the ring back without
// waiting for it. Each request carries the forest's version as it was drawn, and one from before the root was laid
// out again is dropped.

/** A brick: voxels a side that are its own, voxels a side with its border, bytes. As water.rs has them. */
export const BRICK = 6, BRICK_SIDE = 8, BRICK_BYTES = BRICK_SIDE ** 3
/** How far the field reaches, in voxels: a byte of 127. */
export const SDF_REACH = 2
/** The root: places for the finest bricks, x and z across the water's window, y from the lowest brick up (46 m). */
const ROOT = [64, 32, 64] as const
/** The texture the bricks are kept in, in bricks: 8,192 of them, 4 MB. */
const ATLAS = [32, 16, 16] as const
/** Requests the ring holds. */
const RING = 1024
/** A root entry: one more than the brick's place in the texture (16 bits), how coarse it is (2 bits), and whether it
 * is wanted: a surface is there and no brick is, or the one there is out of date. */
const WANTED = 1 << 18
/** How far off (cells of the world) a brick may be twice as coarse. */
const LOD_NEAR = 480
/** The forest's two slow swells on what lies level, a cell: along x, z, z and x (FOREST's `swell`). */
const SWELLS = [0.61, 0.83, 0.57, 0.91] as const

const FOREST = /* wgsl */ `
struct F {
  eye: vec3f, tanHalf: f32,
  right: vec3f, aspect: f32,
  up: vec3f, time: f32,
  forward: vec3f, day: f32,
  sun: vec3f, cell: f32,
  origin: vec3f, reach: f32,
  sky: vec3f, version: u32,
  dims: vec3u, frame: u32,
  // The swells' phases at the march's corner, so that they stay with the world as the eye moves (SWELLS, #407).
  swell: vec4f,
}
struct Ring { head: atomic<u32>, version: atomic<u32>, slots: array<atomic<u32>, ${RING}> }
@group(0) @binding(0) var<uniform> f: F;
@group(0) @binding(1) var root: texture_3d<u32>;
@group(0) @binding(2) var atlas: texture_3d<f32>;
@group(0) @binding(3) var smp: sampler;
@group(0) @binding(4) var depthTex: texture_depth_2d;
@group(0) @binding(5) var<storage, read_write> ring: Ring;

const NEAR = ${NEAR.toFixed(1)};
const FAR = ${FAR.toFixed(1)};
const ATLAS = vec3f(${ATLAS.map((n) => n.toFixed(1)).join(', ')});
const WANTED = ${WANTED}u;

struct VOut { @builtin(position) pos: vec4f, @location(0) ndc: vec2f }
@vertex fn vs(@builtin(vertex_index) i: u32) -> VOut {
  let p = vec2f(f32((i << 1u) & 2u), f32(i & 2u)) * 2.0 - 1.0;
  return VOut(vec4f(p, 0.0, 1.0), p);
}
fn linearDepth(d: f32) -> f32 {
  return select(FAR, min(NEAR / max(d, 1e-7), FAR), d > 0.0);
}
// The field at a place in the root (its cells), from the brick an entry names: cells of the world, under zero in water.
fn field(entry: u32, at: vec3i, p: vec3f) -> f32 {
  let slot = (entry & 0xffffu) - 1u;
  let lod = (entry >> 16u) & 3u;
  let span = f32(1u << lod);
  let low = vec3f((at >> vec3u(lod)) << vec3u(lod));
  // Half a voxel into the border and no further: past that the numbers are another brick's.
  let local = clamp((p - low) / span, vec3f(-0.0833), vec3f(1.0833));
  let spot = vec3f(f32(slot % ${ATLAS[0]}u), f32((slot / ${ATLAS[0]}u) % ${ATLAS[1]}u), f32(slot / ${ATLAS[0] * ATLAS[1]}u));
  let texel = spot * ${BRICK_SIDE}.0 + 1.0 + local * ${BRICK}.0;
  return textureSampleLevel(atlas, smp, texel / (ATLAS * ${BRICK_SIDE}.0), 0.0).r * f.reach * span;
}
fn lobe(NdotH: f32, NdotV: f32, NdotL: f32, VdotH: f32, rough: f32) -> f32 {
  let a = rough * rough;
  let a2 = a * a;
  let denom = NdotH * NdotH * (a2 - 1.0) + 1.0;
  let D = a2 / max(3.14159265 * denom * denom, 1e-6);
  let k = (rough + 1.0) * (rough + 1.0) * 0.125;
  let G = (NdotV / (NdotV * (1.0 - k) + k)) * (NdotL / (NdotL * (1.0 - k) + k));
  let F = 0.02 + 0.98 * pow(1.0 - VdotH, 5.0);
  return (D * G * F) / max(4.0 * NdotV * NdotL, 1e-4) * NdotL;
}
// A ray that met a place whose brick is wanted, or too coarse for how near it is, says so.
fn ask(at: vec3i, lod: u32) {
  let i = atomicAdd(&ring.head, 1u) % ${RING}u;
  let index = u32(at.x) + f.dims.x * (u32(at.y) + f.dims.y * u32(at.z));
  atomicStore(&ring.slots[i], (index + 1u) | (lod << 24u) | ((f.version & 63u) << 26u));
  atomicStore(&ring.version, f.version);
}

fn shadeBricks(in: VOut) -> vec4f {
  let px = vec2i(in.pos.xy);
  let rd = normalize(f.forward + f.right * (in.ndc.x * f.tanHalf * f.aspect) + f.up * (in.ndc.y * f.tanHalf));
  // Nothing behind what the world has already drawn there is looked for.
  let tScene = linearDepth(textureLoad(depthTex, px, 0)) / max(dot(rd, f.forward), 1e-4);
  let ro = (f.eye - f.origin) / f.cell;
  var dir = rd / f.cell;
  dir = select(dir, vec3f(1e-9), abs(dir) < vec3f(1e-9));
  let inv = 1.0 / dir;
  let dims = vec3f(f.dims);
  let ta = (vec3f(0.0) - ro) * inv;
  let tb = (dims - ro) * inv;
  let tLo = min(ta, tb);
  let tHi = max(ta, tb);
  let tStart = max(max(max(tLo.x, tLo.y), tLo.z), 0.0);
  let tEnd = min(min(min(tHi.x, tHi.y), tHi.z), tScene);
  if (tStart >= tEnd) { return vec4f(0.0); }

  var at = vec3i(clamp(floor(ro + dir * (tStart + 1e-3)), vec3f(0.0), dims - 1.0));
  let way = vec3i(sign(dir));
  var tNext = (vec3f(at) + max(sign(dir), vec3f(0.0)) - ro) * inv;
  let tEach = abs(inv);
  let asks = ((u32(px.x) + f.frame * 5u) & 7u) == 0u && ((u32(px.y) + f.frame * 3u) & 7u) == 0u;
  var asked = 0;

  var t = tStart;
  // -1 in water, 1 in air, 0 not yet known. The eye may be in the water: then the surface is met from under it.
  var side = 0.0;
  var have = false;
  var tWas = 0.0;
  var dWas = 0.0;
  var tHit = -1.0;
  var tOut = -1.0;
  var below = false;
  var hitEntry = 0u;
  var hitAt = vec3i(0);
  var done = false;
  for (var i = 0; i < 192 && !done; i++) {
    let tExit = min(min(tNext.x, tNext.y), min(tNext.z, tEnd));
    let entry = textureLoad(root, at, 0).r;
    if (entry != 0u && asks && asked < 2) {
      let want = u32(clamp(log2(max(t, 1.0) / ${LOD_NEAR}.0) + 1.0, 0.0, 2.0));
      if ((entry & WANTED) != 0u || ((entry >> 16u) & 3u) > want) { ask(at, want); asked++; }
    }
    if ((entry & 0xffffu) != 0u) {
      let least = 0.25 * f32(1u << ((entry >> 16u) & 3u));
      for (var k = 0; k < 40 && t < tExit; k++) {
        let d = field(entry, at, ro + dir * t);
        let now = select(1.0, -1.0, d < 0.0);
        if (side == 0.0 && tHit < 0.0) {
          // The first of it: in water at the eye is the eye's own water; in water further off is a face of it.
          if (now < 0.0 && t > 0.5) { tHit = t; hitEntry = entry; hitAt = at; }
          side = now;
        } else if (now != side) {
          let tZero = select(t, tWas + (t - tWas) * dWas / (dWas - d), have && dWas != d);
          if (tHit < 0.0) {
            tHit = tZero; hitEntry = entry; hitAt = at;
            below = side < 0.0;
            if (below) { done = true; break; }
          } else { tOut = tZero; done = true; break; }
          side = now;
        }
        tWas = t; dWas = d; have = true;
        t += max(abs(d) * 0.9, least);
      }
    } else {
      // No brick: open air, or deep water. Once in water it is taken as water all the way to what stands behind.
      if (tHit >= 0.0) { tOut = tEnd; done = true; }
      have = false;
    }
    if (done || tExit >= tEnd) { break; }
    t = max(t, tExit);
    if (tNext.x <= tNext.y && tNext.x <= tNext.z) { at.x += way.x; tNext.x += tEach.x; }
    else if (tNext.y <= tNext.z) { at.y += way.y; tNext.y += tEach.y; }
    else { at.z += way.z; tNext.z += tEach.z; }
    if (any(at < vec3i(0)) || any(at >= vec3i(f.dims))) { break; }
  }
  if (tHit < 0.0) { return vec4f(0.0); }
  if (tOut < 0.0) { tOut = tEnd; }
  // How much water the light came through: from the eye up to the surface seen from under, or from the surface in.
  let thick = select(max(tOut - tHit, 0.0), tHit, below);

  // The surface's lean, from the field round where it was met.
  let p = ro + dir * tHit;
  let e = f32(1u << ((hitEntry >> 16u) & 3u)) / ${BRICK * 2}.0;
  var n = vec3f(
    field(hitEntry, hitAt, p + vec3f(e, 0.0, 0.0)) - field(hitEntry, hitAt, p - vec3f(e, 0.0, 0.0)),
    field(hitEntry, hitAt, p + vec3f(0.0, e, 0.0)) - field(hitEntry, hitAt, p - vec3f(0.0, e, 0.0)),
    field(hitEntry, hitAt, p + vec3f(0.0, 0.0, e)) - field(hitEntry, hitAt, p - vec3f(0.0, 0.0, e)));
  n = select(vec3f(0.0, 1.0, 0.0), normalize(n), dot(n, n) > 1e-12);
  if (below) { n = -n; }
  // A little life on what lies level: two slow swells.
  let world = f.eye + rd * tHit;
  let swell = vec3f(sin(world.x * ${SWELLS[0]} + f.swell.x + f.time * 1.3) + sin(world.z * ${SWELLS[1]} + f.swell.y - f.time * 1.7), 0.0, sin(world.z * ${SWELLS[2]} + f.swell.z + f.time * 1.1) + sin(world.x * ${SWELLS[3]} + f.swell.w + f.time * 1.9));
  n = normalize(n + swell * 0.022 * max(n.y, 0.0));

  let look = -rd;
  let NdotV = max(dot(n, look), 0.001);
  // Schlick's Fresnel with water's own F0 = 0.02.
  let fresnel = 0.02 + 0.98 * pow(1.0 - NdotV, 5.0);
  // Beer-Lambert: thin water is clear, deep water keeps the red first and goes teal, then blue.
  let absorb = exp(-thick * vec3f(0.28, 0.11, 0.060));
  let bgKeep = dot(absorb, vec3f(0.299, 0.587, 0.114));
  let bodyAlpha = clamp(1.0 - bgKeep, 0.0, 0.92);
  let dayLight = mix(0.05, 1.0, f.day);
  let sunCol = vec3f(1.0, 0.94, 0.82) * mix(0.05, 1.45, f.day);
  let NdotL = max(dot(n, f.sun), 0.001);
  let light = f.sky * dayLight * 1.45 + vec3f(0.16, 0.20, 0.23) * mix(0.04, 1.0, f.day) + sunCol * (NdotL * 0.42 + 0.08);
  let body = mix(vec3f(0.008, 0.105, 0.195), vec3f(0.036, 0.30, 0.36), absorb) * light;
  let mirrored = reflect(rd, n);
  let env = mix(f.sky * 0.72, f.sky * 1.15, pow(clamp(mirrored.y, 0.0, 1.0), 0.55)) * dayLight;
  // The sun's glint: the heights pass's own two lobes, so that a pool drawn either way glints alike.
  let hRaw = f.sun + look;
  let hLen2 = dot(hRaw, hRaw);
  let h = select(vec3f(0.0), hRaw * inverseSqrt(max(hLen2, 1e-10)), hLen2 > 1e-10);
  let NdotH = max(dot(n, h), 0.0);
  let VdotH = max(dot(look, h), 0.0);
  let glint = sunCol * (min(lobe(NdotH, NdotV, NdotL, VdotH, 0.12), 6.0) * 1.75 + min(lobe(NdotH, NdotV, NdotL, VdotH, 0.24), 2.5) * 1.25);
  // Linear light, colour already times its cover: the body the light came through, the sky it mirrors, the sun's glint.
  let rgb = body * (bodyAlpha * (1.0 - fresnel)) + env * fresnel + glint;
  let alpha = clamp(1.0 - bgKeep * (1.0 - fresnel), 0.0, 0.96);
  return vec4f(max(rgb, vec3f(0.0)), alpha);
}
@fragment fn fs(in: VOut) -> @location(0) vec4f { return shadeBricks(in); }
// TAA reads a velocity of (2, 2) as "nothing to reproject here" (taa.ts). Water writes no depth of the march's and no
// vector of its own, so where it is drawn the march's vector was that of whatever lies behind it, and a waterfall or a
// pool was reprojected with the wall or the floor and ghosted when the eye moved (#407). The second target's blend
// takes the sentinel where the water covers more than a twentieth of the pixel (alpha 1) and keeps the march's
// vector where it does not (alpha 0).
struct Told { @location(0) col: vec4f, @location(1) vel: vec4f }
fn told(c: vec4f) -> Told { return Told(c, vec4f(2.0, 2.0, 0.0, select(0.0, 1.0, c.a > 0.05))); }
@fragment fn fsVel(in: VOut) -> Told { return told(shadeBricks(in)); }
`

/** A brick the rays asked for: which, counted in bricks of its own coarseness as `water_sdf_build_brick_lod` counts them. */
export interface BrickRequest {
  key: readonly [number, number, number]
  lod: number
}

export interface BrickForest {
  /** Where the water's window is: its low corner in the world (x, z) and a column's width (`water_window_ptr`). Laying it out anew drops every brick. */
  place(low: readonly [number, number], col: number): void
  /** The finest bricks that hold a surface now, three whole numbers each (`water_sdf_bricks_ptr`): places no longer among them are let go, new ones are wanted. */
  active(bricks: Int32Array): void
  /** Water changed in a box of the world (a dirty box of the core's): the bricks it reaches are wanted again, and drawn as they are until they come. */
  touch(min: readonly number[], max: readonly number[]): void
  /** A brick as the core made it (`BRICK_BYTES` signed bytes). False if no place wants it any more, or there is no room. */
  set(key: readonly number[], lod: number, sdf: Int8Array<ArrayBuffer>): boolean
  /** What the rays have asked for since last asked, nearest first as they came: at most `most`. */
  requests(most?: number): BrickRequest[]
  /** Reads the requests the last drawn frames wrote, without drawing: for a caller that draws seldom. `draw` does it too. */
  poll(): void
  /** Resolves when the read of the ring now on its way has landed (at once if none is). For the checks. */
  settled(): Promise<void>
  /** Draws the bricks' water; with `velocity` (the march's motion vectors for this target) it tells TAA where it drew. */
  draw(encoder: GPUCommandEncoder, to: Target, view: View, time: number, velocity?: GPUTextureView | null): void
  light(sun: readonly number[], day: number): void
  /** Lets every brick go. */
  clear(): void
  /** Which water the bricks are of: only what lies under other water (the heights draw the rest), or all of it (the heights are then not drawn). As `water_sdf_cover` was told. */
  covers: 'under' | 'all'
  /** How many places hold a brick. */
  readonly bricks: number
  /** How many places want one. */
  readonly wanted: number
  /** Counts up whenever the root is laid out anew. */
  readonly version: number
  stats(): { bricks: number; wanted: number; slots: number; version: number; asked: number; stale: number; reads: number }
  destroy?(): void
}

export async function brickForest(device: GPUDevice, format: GPUTextureFormat): Promise<BrickForest> {
  const module = await shader(device, 'water-bricks', FOREST)
  const layout = device.createBindGroupLayout({
    entries: [
      { binding: 0, visibility: GPUShaderStage.FRAGMENT, buffer: {} },
      { binding: 1, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'uint', viewDimension: '3d' } },
      { binding: 2, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float', viewDimension: '3d' } },
      { binding: 3, visibility: GPUShaderStage.FRAGMENT, sampler: { type: 'filtering' } },
      { binding: 4, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'depth' } },
      { binding: 5, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'storage' } },
    ],
  })
  const blend: GPUBlendComponent = { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' }
  const brickLayout = device.createPipelineLayout({ bindGroupLayouts: [layout] })
  const [pipeline, velPipeline] = await Promise.all([
    createRenderPipelineAsync(device, {
      label: 'water-bricks', layout: brickLayout,
      vertex: { module, entryPoint: 'vs' },
      fragment: { module, entryPoint: 'fs', targets: [{ format, blend: { color: blend, alpha: blend } }] },
      primitive: { topology: 'triangle-list' },
    }, { warmPhase: 'first5m' }),
    createRenderPipelineAsync(device, {
      label: 'water-bricks-velocity', layout: brickLayout,
      vertex: { module, entryPoint: 'vs' },
      fragment: { module, entryPoint: 'fsVel', targets: [{ format, blend: { color: blend, alpha: blend } }, VELOCITY_TARGET] },
      primitive: { topology: 'triangle-list' },
    }, { warmPhase: 'first5m' }),
  ])
  const cellsIn = ROOT[0] * ROOT[1] * ROOT[2], slotsIn = ATLAS[0] * ATLAS[1] * ATLAS[2]
  const rootTex = device.createTexture({ label: 'water-brick-root', dimension: '3d', size: [ROOT[0], ROOT[1], ROOT[2]], format: 'r32uint', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST })
  const atlasTex = device.createTexture({ label: 'water-brick-atlas', dimension: '3d', size: ATLAS.map((n) => n * BRICK_SIDE), format: 'r8snorm', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST })
  const sampler = device.createSampler({ magFilter: 'linear', minFilter: 'linear', addressModeU: 'clamp-to-edge', addressModeV: 'clamp-to-edge', addressModeW: 'clamp-to-edge' })
  const uniforms = device.createBuffer({ size: 144, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
  const ringBytes = (2 + RING) * 4
  const ring = device.createBuffer({ label: 'water-brick-requests', size: ringBytes, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST })
  const landing = device.createBuffer({ size: ringBytes, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
  const rootView = rootTex.createView(), atlasView = atlasTex.createView()
  let bind: { depth: GPUTextureView; group: GPUBindGroup } | null = null
  const bindFor = (depth: GPUTextureView) => {
    if (bind?.depth !== depth) bind = { depth, group: device.createBindGroup({ layout, entries: [
      { binding: 0, resource: { buffer: uniforms } }, { binding: 1, resource: rootView }, { binding: 2, resource: atlasView },
      { binding: 3, resource: sampler }, { binding: 4, resource: depth }, { binding: 5, resource: { buffer: ring } },
    ] }) }
    return bind.group
  }

  // The root as the page has it, and which of its depth slices have changed since it was last sent.
  const cells = new Uint32Array(cellsIn), stamp = new Uint8Array(cellsIn)
  let sendFrom: number = ROOT[2], sendTo = -1
  const put = (i: number, entry: number) => {
    if (cells[i] === entry) return
    cells[i] = entry
    const z = Math.floor(i / (ROOT[0] * ROOT[1]))
    sendFrom = Math.min(sendFrom, z); sendTo = Math.max(sendTo, z)
  }
  // The texture's places: how many of the root's cells name each, and the ones nobody names.
  const named = new Uint16Array(slotsIn)
  let spare: number[] = [], next = 0, held = 0, wanting = 0
  const letGo = (entry: number) => {
    const slot = (entry & 0xffff) - 1
    if (slot >= 0 && --named[slot] === 0) spare.push(slot)
  }
  let low: readonly [number, number] = [0, 0], col = 2, by0 = 0, version = 1, generation = 0, frame = 0
  let listed: number[] = []
  let sun: readonly number[] = [0.52, 0.62, 0.59], day = 1
  let covers: 'under' | 'all' = 'under'
  // What the rays asked for, by root cell: the finest asked.
  const asked = new Map<number, number>()
  let reading: Promise<void> | null = null, askedIn = 0, stale = 0, reads = 0
  const zero = new Uint32Array(2)

  const clear = () => {
    cells.fill(0); named.fill(0); stamp.fill(0)
    spare = []; next = 0; held = 0; wanting = 0; listed = []; generation = 0
    asked.clear()
    sendFrom = 0; sendTo = ROOT[2] - 1
    version++
  }
  const indexOf = (bx: number, by: number, bz: number) => {
    const y = by - by0
    return bx < 0 || bz < 0 || y < 0 || bx >= ROOT[0] || y >= ROOT[1] || bz >= ROOT[2] ? -1 : bx + ROOT[0] * (y + ROOT[1] * bz)
  }
  const block = new ArrayBuffer(144), f = new Float32Array(block), u = new Uint32Array(block)

  const poll = () => {
    if (reading) return
    // What earlier frames wrote is copied out and the ring begun again, in the queue's own order: this frame's rays
    // write into an empty ring, and nothing here waits for the copy to come back.
    const encoder = device.createCommandEncoder()
    encoder.copyBufferToBuffer(ring, 0, landing, 0, ringBytes)
    device.queue.submit([encoder.finish()])
    device.queue.writeBuffer(ring, 0, zero)
    reading = landing.mapAsync(GPUMapMode.READ).then(() => {
      const words = new Uint32Array(landing.getMappedRange())
      const count = Math.min(words[0], RING)
      reads++
      // Written under another layout of the root: its cells are not these cells.
      if (count && words[1] !== version) stale += count
      else for (let k = 0; k < count; k++) {
        const word = words[2 + k]
        if (!word) continue
        if (word >>> 26 !== (version & 63)) { stale++; continue }
        const index = (word & 0xffffff) - 1, lod = (word >>> 24) & 3
        askedIn++
        asked.set(index, Math.min(lod, asked.get(index) ?? 3))
      }
      landing.unmap()
      reading = null
    }, () => { reading = null })
  }

  return {
    get covers() { return covers },
    set covers(which) { covers = which },
    get bricks() { return held },
    get wanted() { return wanting },
    get version() { return version },
    stats: () => ({ bricks: held, wanted: wanting, slots: slotsIn - named.reduce((n, v) => n + (v ? 1 : 0), 0), version, asked: askedIn, stale, reads }),
    light(from, isDay) { sun = from; day = isDay },
    clear,
    place(at, width) {
      if (at[0] === low[0] && at[1] === low[1] && width === col) return
      low = [at[0], at[1]]; col = width
      clear()
    },
    active(list) {
      const n = Math.floor(list.length / 3)
      let least = Infinity, most = -Infinity
      for (let k = 0; k < n; k++) { least = Math.min(least, list[3 * k + 1]); most = Math.max(most, list[3 * k + 1]) }
      // The root's lowest brick: laid out again (on a multiple of four, so that coarser bricks line up) when the water leaves it.
      if (n && (least < by0 || most >= by0 + ROOT[1])) {
        clear()
        by0 = Math.floor((least - 2) / 4) * 4
      }
      generation = generation % 255 + 1
      const now: number[] = []
      for (let k = 0; k < n; k++) {
        const i = indexOf(list[3 * k], list[3 * k + 1], list[3 * k + 2])
        if (i < 0 || stamp[i] === generation) continue
        stamp[i] = generation
        now.push(i)
        if (!cells[i]) { put(i, WANTED); wanting++ }
      }
      for (const i of listed) {
        if (stamp[i] === generation) continue
        const entry = cells[i]
        if (!entry) continue
        if (entry & WANTED) wanting--
        if (entry & 0xffff) { held--; letGo(entry) }
        put(i, 0)
        stamp[i] = 0
      }
      listed = now
    },
    touch(min, max) {
      const side = BRICK * col
      const lo = [Math.floor((min[0] - low[0] - col) / side), Math.floor((min[1] - col) / side), Math.floor((min[2] - low[1] - col) / side)]
      const hi = [Math.floor((max[0] - low[0] + col) / side), Math.floor((max[1] + col) / side), Math.floor((max[2] - low[1] + col) / side)]
      for (let bz = Math.max(lo[2], 0); bz <= Math.min(hi[2], ROOT[2] - 1); bz++) for (let by = Math.max(lo[1], by0); by <= Math.min(hi[1], by0 + ROOT[1] - 1); by++) for (let bx = Math.max(lo[0], 0); bx <= Math.min(hi[0], ROOT[0] - 1); bx++) {
        const i = indexOf(bx, by, bz), entry = cells[i]
        if (entry && !(entry & WANTED)) { put(i, entry | WANTED); wanting++ }
      }
    },
    set(key, lod, sdf) {
      if (sdf.length < BRICK_BYTES || lod < 0 || lod > 2) return false
      // Every place it covers that holds a surface takes it, in the stead of whatever it had.
      const span = 1 << lod, takers: number[] = []
      for (let dz = 0; dz < span; dz++) for (let dy = 0; dy < span; dy++) for (let dx = 0; dx < span; dx++) {
        const i = indexOf(key[0] * span + dx, key[1] * span + dy, key[2] * span + dz)
        if (i >= 0 && cells[i]) takers.push(i)
      }
      if (!takers.length) return false
      const slot = spare.pop() ?? (next < slotsIn ? next++ : -1)
      if (slot < 0) return false
      device.queue.writeTexture(
        { texture: atlasTex, origin: [(slot % ATLAS[0]) * BRICK_SIDE, (Math.floor(slot / ATLAS[0]) % ATLAS[1]) * BRICK_SIDE, Math.floor(slot / (ATLAS[0] * ATLAS[1])) * BRICK_SIDE] },
        sdf, { bytesPerRow: BRICK_SIDE, rowsPerImage: BRICK_SIDE }, [BRICK_SIDE, BRICK_SIDE, BRICK_SIDE])
      for (const i of takers) {
        const entry = cells[i]
        if (entry & WANTED) wanting--
        if (entry & 0xffff) letGo(entry); else held++
        named[slot]++
        put(i, (slot + 1) | lod << 16)
        asked.delete(i)
      }
      return true
    },
    requests(most = 16) {
      const out: BrickRequest[] = [], seen = new Set<string>()
      for (const [i, lod] of asked) {
        asked.delete(i)
        const entry = cells[i]
        // Answered since, or let go: nothing to make.
        if (!entry || (!(entry & WANTED) && ((entry >> 16) & 3) <= lod)) continue
        const span = 1 << lod, x = i % ROOT[0], y = Math.floor(i / ROOT[0]) % ROOT[1] + by0, z = Math.floor(i / (ROOT[0] * ROOT[1]))
        const key = [Math.floor(x / span), Math.floor(y / span), Math.floor(z / span)] as const
        const name = `${lod}:${key}`
        if (seen.has(name)) continue
        seen.add(name)
        out.push({ key, lod })
        if (out.length >= most) break
      }
      return out
    },
    poll,
    settled: () => reading ?? Promise.resolve(),
    draw(encoder, to, view, time, velocity = null) {
      if (!held && !wanting) return
      poll()
      if (sendTo >= sendFrom) {
        const slice = ROOT[0] * ROOT[1]
        device.queue.writeTexture({ texture: rootTex, origin: [0, 0, sendFrom] }, cells, { offset: sendFrom * slice * 4, bytesPerRow: ROOT[0] * 4, rowsPerImage: ROOT[1] }, [ROOT[0], ROOT[1], sendTo - sendFrom + 1])
        sendFrom = ROOT[2]; sendTo = -1
      }
      const ax = Math.floor(view.eye[0] / 64) * 64
      const ay = Math.floor(view.eye[1] / 64) * 64
      const az = Math.floor(view.eye[2] / 64) * 64
      const sunLength = Math.hypot(sun[0], sun[1], sun[2]), side = BRICK * col
      f[0] = view.eye[0] - ax; f[1] = view.eye[1] - ay; f[2] = view.eye[2] - az; f[3] = view.tanHalf
      f[4] = view.right[0]; f[5] = view.right[1]; f[6] = view.right[2]; f[7] = to.size[0] / to.size[1]
      f[8] = view.up[0]; f[9] = view.up[1]; f[10] = view.up[2]; f[11] = time
      f[12] = view.forward[0]; f[13] = view.forward[1]; f[14] = view.forward[2]; f[15] = day
      f[16] = sun[0] / sunLength; f[17] = sun[1] / sunLength; f[18] = sun[2] / sunLength; f[19] = side
      f[20] = low[0] - ax; f[21] = by0 * side - ay; f[22] = low[1] - az; f[23] = SDF_REACH * col
      f[24] = 0.38; f[25] = 0.56; f[26] = 0.82
      u[27] = version
      u[28] = ROOT[0]; u[29] = ROOT[1]; u[30] = ROOT[2]; u[31] = frame++
      // Each swell's phase at the corner, in f64 and wrapped a whole turn, so that sin(from the corner + phase) is
      // sin(from the world's own corner) wherever the eye is.
      const turn = 2 * Math.PI
      f[32] = (((ax * SWELLS[0]) % turn) + turn) % turn
      f[33] = (((az * SWELLS[1]) % turn) + turn) % turn
      f[34] = (((az * SWELLS[2]) % turn) + turn) % turn
      f[35] = (((ax * SWELLS[3]) % turn) + turn) % turn
      device.queue.writeBuffer(uniforms, 0, block)
      // No depth is attached: the world's is read, and a ray stops where the world stands.
      const colour: GPURenderPassColorAttachment = { view: to.color, loadOp: 'load', storeOp: 'store' }
      const pass = encoder.beginRenderPass({ label: 'water-bricks', colorAttachments: velocity ? [colour, { view: velocity, loadOp: 'load', storeOp: 'store' }] : [colour] })
      pass.setViewport(0, 0, to.size[0], to.size[1], 0, 1)
      pass.setScissorRect(0, 0, to.size[0], to.size[1])
      pass.setPipeline(velocity ? velPipeline : pipeline)
      pass.setBindGroup(0, bindFor(to.depth))
      pass.draw(3)
      pass.end()
    },
    destroy() {
      bind = null
      rootTex.destroy()
      atlasTex.destroy()
      uniforms.destroy()
      ring.destroy()
      landing.destroy()
    },
  }
}

// ── Shimmering Water Caustics WGSL & Zero-GC Uniform Feed (#601) ───────────────────────────────────────────────
//
// Projects animated dual-layer Voronoi-cusp optical caustics from shallow water and the San Francisco Bay
// onto both submerged seabed/stone/pilings (Snell-refracted along the sun with subtle chromatic dispersion)
// and adjacent vertical stone seawalls / pier undersides above the waterline (reflected up-bounce shimmer).
//
// Precision: world-space pattern phases are wrapped in JS f64 modulo the integer lattice period (256)
// before upload, so moving across 64-cell anchor hops at San Francisco coordinates (~516k, ~664k cells)
// produces zero jumps, zero seams, and full f32 smoothness.

/** Byte size of `WaterCausticsUniforms` (7 x vec4f = 112 bytes). */
export const WATER_CAUSTICS_BYTES = 112
const CAUSTICS_FLOATS = WATER_CAUSTICS_BYTES / 4
/** Power-of-two lattice period wrapped in f64 on CPU and `& 255` in WGSL. */
const CAUSTIC_LATTICE = 256
const CAUSTIC_LAYER1_RATIO = 1.38
const DEFAULT_CAUSTIC_SCALE = 0.065

export interface WaterCausticsInput {
  /** Current frame march anchor in world cells (`Math.floor(eye / 64) * 64`). */
  readonly anchor: readonly [number, number, number]
  /** Bay / ocean water level in world cells (e.g. `0` in San Francisco). */
  readonly seaLevelCells: number
  /** Elapsed simulation time in seconds. */
  readonly time: number
  /** Unit direction toward the sun (or moon at night), Y-up world space. */
  readonly sunDir: readonly [number, number, number]
  /** Linear HDR caustic light color (e.g. `g.lightSun.rgb` by day, cool moonlight tint at night). */
  readonly sunColor: readonly [number, number, number]
  /** Overall submerged caustic intensity gain (default `0.90`). */
  readonly intensity?: number
  /** Adjacent seawall / pier underside upward-reflection shimmer gain (default `0.45`). */
  readonly wallBounceGain?: number
  /** Max submerged depth (cells) receiving refracted seabed/piling caustics (default `90` = 9 m). */
  readonly submergedReach?: number
  /** Max height above waterline (cells) receiving pier/seawall up-bounce shimmer (default `36` = 3.6 m). */
  readonly wallReach?: number
  /** World-space caustic pattern frequency in lattice cells per world cell (default `0.065`). */
  readonly patternScale?: number
  /** Chromatic RGB dispersion strength in shallow sunlit water `[0..1]` (default `0.18`). */
  readonly dispersion?: number
  /** Animation wave speed multiplier (default `1.0`). */
  readonly waveSpeed?: number
  /** Weather cloud/overcast damping `[0..1]` where `0` = clear sky, `1` = heavy overcast (default `0`). */
  readonly overcast?: number
  /** Max camera distance (cells) before caustics fade out cleanly (default `2200` = 220 m). */
  readonly maxDist?: number
  /** Master enable toggle (default `true`). */
  readonly enabled?: boolean
  /** Optional elevated flowing-water pool bounds (`Flowing.poolBounds`) projecting local caustics. */
  readonly pool?: FlowingPoolBounds | null
}

export interface WaterCausticsFeed {
  /** Persistent 112-byte uniform buffer matching `WaterCausticsUniforms` in `WATER_CAUSTICS_WGSL`. */
  readonly buffer: GPUBuffer
  /** Packs `input` into the internal (or caller-supplied) `Float32Array` using exact f64 phase wrapping. */
  pack(input: WaterCausticsInput, out?: Float32Array): Float32Array
  /** Packs and uploads `input` to `buffer` with zero per-frame allocations. */
  update(input: WaterCausticsInput, queue?: GPUQueue): void
  /** Releases the owned uniform buffer. */
  destroy(): void
}

/**
 * Generates standard WGSL uniform binding for `WATER_CAUSTICS_WGSL`.
 * Consumers (`march-shade.ts`, `pieces.ts`, etc.) may call this or bind `waterCaustics` at a custom slot.
 */
export function waterCausticsBinding(group = 3, binding = 6): string {
  return `@group(${group}) @binding(${binding}) var<uniform> waterCaustics: WaterCausticsUniforms;\n`
}

/**
 * Reusable WGSL animated shallow-water & Bay wave caustics library ready for drop-in inclusion in
 * `march-shade.ts` and `pieces.ts` (#601).
 *
 * Expects `waterCaustics: WaterCausticsUniforms` (see `waterCausticsBinding()`).
 * Single-exit helpers keep Metal AGX shader compile fast and register footprint small.
 *
 * Provides:
 *  - `waterCausticWeb(uv0, uv1, time, sharpness) -> f32`
 *  - `evalWaterCausticsAtLevel(worldPosRel, normal, waterYRel, sunVis, viewDist, pixelWidthCells) -> vec3f`
 *  - `evalWaterCaustics(worldPosRel, normal, sunVis, viewDist, pixelWidthCells) -> vec3f`
 */
export const WATER_CAUSTICS_WGSL = /* wgsl */ `
struct WaterCausticsUniforms {
  // x: anchor-relative Bay seaLevel (cells), y: time (s), z: submergedReach (cells), w: wallReach (cells)
  waterTime: vec4f,
  // xyz: unit sun/moon direction, w: patternScale (cycles per world cell)
  sunDirScale: vec4f,
  // rgb: linear HDR caustic light color, w: intensity
  sunColorGain: vec4f,
  // x: wallBounceGain, y: chromaticDispersion, z: waveSpeed, w: overcastDamp (0..1)
  wallAndDisp: vec4f,
  // xy: f64-wrapped anchor phase for Layer 0 (mod 256), zw: f64-wrapped anchor phase for rotated Layer 1 (mod 256)
  phaseA: vec4f,
  // Optional active flowing-water pool anchor-relative XZ bounds (minX, minZ, maxX, maxZ)
  poolBounds: vec4f,
  // x: anchor-relative poolWaterY (cells), y: poolActive (0/1), z: maxDist (cells), w: enabled (0/1)
  poolInfo: vec4f,
}

fn causticHash22(cell: vec2i) -> vec2f {
  let w = vec2u(cell & vec2i(255));
  var h1 = (w.x * 73856093u) ^ (w.y * 83492791u) ^ 0x9e3779b9u;
  h1 = (h1 ^ (h1 >> 15u)) * 0x2c1b3c6du;
  h1 = h1 ^ (h1 >> 13u);
  var h2 = (w.x * 19349663u) ^ (w.y * 2654435761u) ^ 0x85ebca6bu;
  h2 = (h2 ^ (h2 >> 15u)) * 0x297a2d39u;
  h2 = h2 ^ (h2 >> 13u);
  return vec2f(f32(h1 >> 8u), f32(h2 >> 8u)) * (1.0 / 16777216.0);
}

// Single animated Voronoi-ridge cusp network on a wrapped 256x256 integer lattice.
fn causticVoronoiRidge(p: vec2f, t: f32, sharpness: f32) -> f32 {
  let base = vec2i(floor(p));
  let frac = fract(p);
  var d1 = 8.0;
  var d2 = 8.0;
  for (var oy = -1; oy <= 1; oy++) {
    for (var ox = -1; ox <= 1; ox++) {
      let nOff = vec2i(ox, oy);
      let h = causticHash22(base + nOff);
      let phase = h * 6.2831853;
      let pt = vec2f(f32(ox), f32(oy)) + vec2f(0.5) + vec2f(
        sin(t * 1.28 + phase.x) * 0.36,
        cos(t * 1.12 + phase.y) * 0.36,
      );
      let delta = pt - frac;
      let dist = length(delta);
      if (dist < d1) {
        d2 = d1;
        d1 = dist;
      } else if (dist < d2) {
        d2 = dist;
      }
    }
  }
  let ridge = max(d2 - d1, 0.0);
  return exp(-ridge * sharpness);
}

// Dual-layer counter-drifting optical wave-caustic web (constructive intersections produce bright caustic cusps).
fn waterCausticWeb(uv0: vec2f, uv1: vec2f, time: f32, sharpness: f32) -> f32 {
  let drift0 = vec2f(time * 0.24, time * 0.16);
  let drift1 = vec2f(-time * 0.19, time * 0.27);
  let c0 = causticVoronoiRidge(uv0 + drift0, time, sharpness);
  let c1 = causticVoronoiRidge(uv1 + drift1, time * 1.17 + 1.9, sharpness * 0.92);
  let cusp = c0 * c1 * 0.90 + min(c0, c1) * 0.45 + (c0 + c1) * 0.22;
  return clamp(cusp, 0.0, 2.5);
}

// Evaluates linear HDR water caustic irradiance (multiply by surface albedo) relative to a single water plane.
// Handles both submerged refraction caustics (dy < 0) and adjacent stone/pier wall reflection shimmer (dy >= 0).
fn evalWaterCausticsAtLevel(
  worldPosRel: vec3f,
  normal: vec3f,
  waterYRel: f32,
  sunVis: f32,
  viewDist: f32,
  pixelWidthCells: f32,
) -> vec3f {
  var outIrr = vec3f(0.0);
  let enabled = waterCaustics.poolInfo.w;
  let overcastDamp = waterCaustics.wallAndDisp.w;
  let maxDist = max(waterCaustics.poolInfo.z, 100.0);
  let subReach = max(waterCaustics.waterTime.z, 1.0);
  let wallReach = max(waterCaustics.waterTime.w, 1.0);
  let dy = worldPosRel.y - waterYRel;

  if (enabled > 0.5 && sunVis > 0.01 && overcastDamp > 0.01 && viewDist < maxDist && dy > -subReach && dy < wallReach) {
    let scale0 = max(waterCaustics.sunDirScale.w, 1e-4);
    let scale1 = scale0 * ${CAUSTIC_LAYER1_RATIO};
    // Nyquist footprint anti-aliasing so distant piers/seabeds never sparkle into sub-pixel noise.
    let nyquist = 1.0 - smoothstep(0.18, 0.62, max(pixelWidthCells, 0.0) * scale0);
    let distFade = 1.0 - smoothstep(maxDist * 0.52, maxDist, viewDist);
    let baseFade = nyquist * distFade * sunVis * overcastDamp;

    if (baseFade > 0.002) {
      let sunDir = waterCaustics.sunDirScale.xyz;
      let tAnim = waterCaustics.waterTime.y * waterCaustics.wallAndDisp.z;
      let n = normalize(normal);

      if (dy < 0.0) {
        // Submerged seabed, stone seawall base, or pier pilings: Snell-refracted sunlight projection.
        let subDepth = -dy;
        let refrSun = normalize(vec3f(sunDir.x * 0.75, max(sunDir.y, 0.24), sunDir.z * 0.75));
        let projXZ = worldPosRel.xz + refrSun.xz * (subDepth / max(refrSun.y, 0.24));
        let rotXZ = vec2f(projXZ.x * 0.8 - projXZ.y * 0.6, projXZ.x * 0.6 + projXZ.y * 0.8);
        let uv0 = projXZ * scale0 + waterCaustics.phaseA.xy;
        let uv1 = rotXZ * scale1 + waterCaustics.phaseA.zw;

        let shallowRamp = smoothstep(0.0, 2.2, subDepth);
        let depthFade = exp(-subDepth * (2.6 / subReach)) * (1.0 - smoothstep(subReach * 0.75, subReach, subDepth));
        let facing = clamp(dot(n, refrSun) * 0.85 + 0.15, 0.0, 1.0);
        // Tighter optical focusing in shallow water (0.5-3.0 m) transitioning to softer caustic pools deeper down.
        let depthT = clamp(subDepth / subReach, 0.0, 1.0);
        let sharp = mix(8.2, 4.2, depthT);
        let focusBoost = mix(1.22, 0.88, smoothstep(0.0, 0.42, depthT));

        let disp = waterCaustics.wallAndDisp.y * clamp(subDepth * 0.016, 0.0, 0.36) * nyquist;
        var patRgb = vec3f(0.0);
        if (disp > 0.015) {
          let shift = normalize(vec2f(refrSun.x, refrSun.z) + vec2f(0.001, 0.0)) * disp;
          let rWeb = waterCausticWeb(uv0 + shift, uv1 + shift * 1.2, tAnim, sharp);
          let gWeb = waterCausticWeb(uv0, uv1, tAnim, sharp);
          let bWeb = waterCausticWeb(uv0 - shift, uv1 - shift * 1.2, tAnim, sharp);
          patRgb = vec3f(rWeb, gWeb, bWeb);
        } else {
          patRgb = vec3f(waterCausticWeb(uv0, uv1, tAnim, sharp));
        }

        let waterTint = mix(vec3f(0.88, 0.99, 1.04), vec3f(0.38, 0.85, 0.97), clamp(subDepth / (subReach * 0.65), 0.0, 1.0));
        let weight = shallowRamp * depthFade * facing * focusBoost * waterCaustics.sunColorGain.w * baseFade;
        outIrr = waterCaustics.sunColorGain.rgb * waterTint * patRgb * weight;
      } else {
        // Adjacent vertical stone seawalls, pier pilings, and pier undersides: reflected wave shimmer.
        let wallFacing = 1.0 - smoothstep(0.32, 0.85, n.y);
        let wallGain = waterCaustics.wallAndDisp.x;
        if (wallFacing > 0.01 && wallGain > 0.001) {
          let riseRamp = smoothstep(0.0, 1.6, dy);
          let heightFade = 1.0 - smoothstep(wallReach * 0.15, wallReach, dy);
          let projXZ = worldPosRel.xz - sunDir.xz * (dy / max(sunDir.y, 0.28)) + vec2f(dy * 0.22, -dy * 0.18);
          let rotXZ = vec2f(projXZ.x * 0.8 - projXZ.y * 0.6, projXZ.x * 0.6 + projXZ.y * 0.8);
          let uv0 = projXZ * scale0 + waterCaustics.phaseA.xy;
          let uv1 = rotXZ * scale1 + waterCaustics.phaseA.zw;
          let web = waterCausticWeb(uv0, uv1, tAnim * 1.15, 5.2);
          let bayTint = vec3f(0.76, 0.94, 1.02);
          let weight = riseRamp * heightFade * wallFacing * wallGain * waterCaustics.sunColorGain.w * baseFade;
          outIrr = waterCaustics.sunColorGain.rgb * bayTint * (web * weight);
        }
      }
    }
  }
  return max(outIrr, vec3f(0.0));
}

// Primary entry point evaluating Bay/sea caustics plus any active elevated flowing-water pool.
fn evalWaterCaustics(
  worldPosRel: vec3f,
  normal: vec3f,
  sunVis: f32,
  viewDist: f32,
  pixelWidthCells: f32,
) -> vec3f {
  var irr = evalWaterCausticsAtLevel(
    worldPosRel,
    normal,
    waterCaustics.waterTime.x,
    sunVis,
    viewDist,
    pixelWidthCells,
  );
  if (waterCaustics.poolInfo.y > 0.5) {
    let pad = max(waterCaustics.waterTime.w, 12.0);
    if (
      worldPosRel.x >= waterCaustics.poolBounds.x - pad &&
      worldPosRel.x <= waterCaustics.poolBounds.z + pad &&
      worldPosRel.z >= waterCaustics.poolBounds.y - pad &&
      worldPosRel.z <= waterCaustics.poolBounds.w + pad
    ) {
      let poolIrr = evalWaterCausticsAtLevel(
        worldPosRel,
        normal,
        waterCaustics.poolInfo.x,
        sunVis,
        viewDist,
        pixelWidthCells,
      );
      irr = max(irr, poolIrr);
    }
  }
  return irr;
}
`

function wrapPositiveMod(value: number, period: number): number {
  const m = value % period
  return m < 0 ? m + period : m
}

/**
 * Packs `WaterCausticsInput` into 28 floats (`WATER_CAUSTICS_BYTES` = 112 bytes),
 * subtracting the march anchor and wrapping caustic lattice phases in f64 for SF-scale stability.
 */
export function packWaterCausticsUniforms(
  input: WaterCausticsInput,
  out: Float32Array = new Float32Array(new ArrayBuffer(WATER_CAUSTICS_BYTES)),
): Float32Array {
  const [ax, ay, az] = input.anchor
  const scale0 = Math.max(1e-4, input.patternScale ?? DEFAULT_CAUSTIC_SCALE)
  const scale1 = scale0 * CAUSTIC_LAYER1_RATIO
  const sunLen = Math.hypot(input.sunDir[0], input.sunDir[1], input.sunDir[2]) || 1
  const overcast = Math.max(0, Math.min(1, input.overcast ?? 0))
  const overcastDamp = Math.max(0, 1 - overcast * 0.85)

  // Wrap lattice phases in f64 so moving across 64-cell anchor hops produces zero caustic jump at SF coords.
  const ax0 = wrapPositiveMod(ax * scale0, CAUSTIC_LATTICE)
  const az0 = wrapPositiveMod(az * scale0, CAUSTIC_LATTICE)
  const rx = ax * 0.8 - az * 0.6
  const rz = ax * 0.6 + az * 0.8
  const ax1 = wrapPositiveMod(rx * scale1, CAUSTIC_LATTICE)
  const az1 = wrapPositiveMod(rz * scale1, CAUSTIC_LATTICE)

  out[0] = input.seaLevelCells - ay
  out[1] = input.time
  out[2] = Math.max(1, input.submergedReach ?? 90)
  out[3] = Math.max(1, input.wallReach ?? 36)

  out[4] = input.sunDir[0] / sunLen
  out[5] = input.sunDir[1] / sunLen
  out[6] = input.sunDir[2] / sunLen
  out[7] = scale0

  out[8] = Math.max(0, input.sunColor[0])
  out[9] = Math.max(0, input.sunColor[1])
  out[10] = Math.max(0, input.sunColor[2])
  out[11] = Math.max(0, input.intensity ?? 0.90)

  out[12] = Math.max(0, input.wallBounceGain ?? 0.45)
  out[13] = Math.max(0, Math.min(1, input.dispersion ?? 0.18))
  out[14] = Math.max(0, input.waveSpeed ?? 1.0)
  out[15] = overcastDamp

  out[16] = ax0
  out[17] = az0
  out[18] = ax1
  out[19] = az1

  const pool = input.pool
  const poolOn = Boolean(pool && pool.active)
  if (pool && poolOn) {
    out[20] = pool.minX - ax
    out[21] = pool.minZ - az
    out[22] = pool.maxX - ax
    out[23] = pool.maxZ - az
    out[24] = pool.waterY - ay
    out[25] = 1
  } else {
    out[20] = 0
    out[21] = 0
    out[22] = 0
    out[23] = 0
    out[24] = 0
    out[25] = 0
  }
  out[26] = Math.max(100, input.maxDist ?? 2200)
  out[27] = (input.enabled ?? true) ? 1 : 0
  return out
}

/** Creates a persistent zero-GC GPU uniform buffer controller feeding `WATER_CAUSTICS_WGSL`. */
export function createWaterCausticsUniforms(device: GPUDevice): WaterCausticsFeed {
  const buffer = device.createBuffer({
    label: 'water-caustics-uniforms',
    size: WATER_CAUSTICS_BYTES,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  })
  const stagingRaw = new ArrayBuffer(WATER_CAUSTICS_BYTES)
  const stagingF32 = new Float32Array(stagingRaw)
  let destroyed = false

  return {
    buffer,
    pack(input, out = stagingF32) {
      return packWaterCausticsUniforms(input, out)
    },
    update(input, queue: GPUQueue = device.queue) {
      if (destroyed) return
      packWaterCausticsUniforms(input, stagingF32)
      queue.writeBuffer(buffer, 0, stagingRaw, 0, CAUSTICS_FLOATS * 4)
    },
    destroy() {
      if (destroyed) return
      destroyed = true
      buffer.destroy()
    },
  }
}

// ── 2D Shallow-Water Compute Wakes, Puddle Splashes, Shoreline Foam & Sea-Spray Mist (#1568) ──────────────
//
// Camera-centered 128x128 ping-pong `rgba16float` wave heightfield (0.5 m / cell = 64 m x 64 m window).
//   R = height displacement h (cells), G = vertical velocity dh/dt, B = wake/breaking foam (0..1),
//   A = splash/spray energy (0..1).
//
// Design invariants:
//   - Strict CFL clamp (`waveK <= 0.38 < 0.50`) + NaN/Inf sanitization + absorbing 8-cell sponge border.
//   - Zero-idle self-gating: 0 compute passes & 0 draw calls (0 ms) when no wakes/splashes are active
//     and the camera is not viewing an active Bay shoreline.
//   - Mobile / Low tier skips shallow-water compute (`enabled = false`, 0 ms).
//   - Calm open mid-Bay pixels without wakes or adjacent shoreline steps receive strictly zero blend,
//     preserving `#1407` daylight & `style-c-surface.mjs` Bay calibration.

export const SHALLOW_WATER_GRID = 128
/** World cells per heightfield texel (5 cells = 0.5 m). */
export const SHALLOW_WATER_CELL = 5
/** World span covered by the camera window (640 cells = 64 m). */
export const SHALLOW_WATER_SPAN = SHALLOW_WATER_GRID * SHALLOW_WATER_CELL
export const MAX_WATER_IMPULSES = 32
const SW_STEP_UNIFORM_BYTES = 80
const SW_SURFACE_UNIFORM_BYTES = 192
const SW_IMPULSE_STRIDE = 8 // 2 x vec4f = 32 bytes

export const WATER_IMPULSE_WAKE = 0
export const WATER_IMPULSE_PUDDLE = 1
export const WATER_IMPULSE_BLAST = 2
/** Vertical center offset (cells) that wind-field vehicle slots add to vehicle base Y (`frame-scene.ts`). */
export const WIND_SLOT_BASE_Y_OFFSET = 9

/**
 * Returns true when a wind-field vehicle slot (`slotY = baseY + 9` cells) sits at or in Bay water
 * (`baseY` within `[seaLevel - 20, seaLevel + 4]` cells), while excluding dry land traffic on streets/piers.
 */
export function shouldEmitWaterWake(slotY: number, seaLevel = 0): boolean {
  const baseY = slotY - WIND_SLOT_BASE_Y_OFFSET
  return Number.isFinite(baseY) && baseY <= seaLevel + 4 && baseY >= seaLevel - 20
}

export interface ShallowWaterImpulse {
  readonly x: number
  readonly y: number
  readonly z: number
  /** World velocity XZ in cells/s (used for directional Kelvin V-wake bow/stern shaping). */
  readonly vx?: number
  readonly vz?: number
  /** Impulse radius in world cells (default 10 = 1.0 m). */
  readonly radius?: number
  /** Height/velocity impulse strength (default 1.0). */
  readonly strength?: number
  /** Foam deposit 0..1 (default 0.65). */
  readonly foam?: number
  /** Splash/spray energy 0..1 (default 0.45). */
  readonly splash?: number
  /** 0 = Bay boat/car wake, 1 = tire puddle splash, 2 = blast ring. */
  readonly kind?: number
}

export interface ShallowWaterStepParams {
  readonly eye: readonly [number, number, number]
  /** World-clock frame delta in seconds (0 when paused). */
  readonly dt: number
  readonly time: number
  /** Bay sea level in world cells (default 0). */
  readonly seaLevel?: number
  /** Active rain intensity 0..1 (keeps puddle wake layer responsive). */
  readonly rain?: number
  /** True on teleport / realm reset to clear wave history immediately. */
  readonly reset?: boolean
  readonly timestampWrites?: GPUComputePassTimestampWrites
}

export interface ShallowWaterDrawParams {
  readonly view: View
  readonly size: readonly [number, number]
  readonly depthView: GPUTextureView
  readonly time: number
  readonly sunDir: readonly [number, number, number]
  readonly day: number
  readonly seaLevel?: number
  readonly rain?: number
  /** Approximate ground elevation under puddles (world cells) when raining. */
  readonly puddleY?: number
  /** Horizontal wind vector XZ (m/s) for drifting shoreline sea-spray mist. */
  readonly windXZ?: readonly [number, number]
  /** True when Bay ocean is present in the current realm (enables shoreline surf foam + mist). */
  readonly bayOn?: boolean
  /** True when rendering into `(scene-color, taa-reactive)` merged pass. */
  readonly withReactive?: boolean
}

export interface ShallowWaterStats {
  readonly active: boolean
  readonly enabled: boolean
  readonly wakeEnergyActive: boolean
  readonly shorelineActive: boolean
  readonly pendingImpulses: number
  readonly dispatches: number
  readonly draws: number
  readonly originXZ: readonly [number, number]
}

export interface ShallowWaterWakes {
  /** Queue a generic water wake/splash/blast impulse (zero-GC, clamped to MAX_WATER_IMPULSES/frame). */
  addImpulse(imp: ShallowWaterImpulse): void
  /** Convenience: emit directional Kelvin V-wake from a car/boat hull moving over water. */
  addBoatWake(
    x: number,
    y: number,
    z: number,
    vx: number,
    vz: number,
    hullWidthCells?: number,
    strength?: number,
  ): void
  /** Convenience: emit tight radial tire puddle splash ripple + mist energy. */
  addTirePuddleSplash(
    x: number,
    y: number,
    z: number,
    vx: number,
    vz: number,
    rainWet?: number,
  ): void
  /** Convenience: emit high-energy radial blast/impact wave ring. */
  addBlastRing(x: number, y: number, z: number, radiusCells: number): void
  /** Runs the 128x128 CFL-clamped shallow-water compute pass. Returns true if a compute pass ran (0 ms when idle). */
  step(encoder: GPUCommandEncoder, params: ShallowWaterStepParams): boolean
  /** Records the wake/foam/sea-spray surface pass into an active render pass (auto-merges with post-overlays). */
  record(pass: GPURenderPassEncoder, params: ShallowWaterDrawParams): boolean
  /** True when wave energy or pending impulses require compute/surface work. */
  readonly active: boolean
  /** True when enabled for the active quality tier (false on Mobile/Low). */
  readonly enabled: boolean
  /** Enable/disable dynamically on live quality-tier switch or opt-out (`?wakes=0`). */
  setEnabled(enabled: boolean): void
  /** Clears wave heightfield and impulse queue (called on world/realm reset). */
  reset(): void
  /** Active `rgba16float` 128x128 heightfield view (for inspection/tests). */
  readonly fieldView: GPUTextureView
  /** Active `rgba16float` 128x128 heightfield texture (for GPU readback checks). */
  readonly fieldTexture: GPUTexture
  stats(): ShallowWaterStats
  destroy(): void
}

export const SHALLOW_WATER_COMPUTE_WGSL = /* wgsl */ `
struct SwStepU {
  // x: dtEff (clamped s), y: waveK (CFL-clamped c^2*dt^2/dx^2 <= 0.38), z: velDamp, w: foamDecay
  stepCfg: vec4f,
  // x: splashDecay, y: time, z: cellSize (cells), w: rain
  extraCfg: vec4f,
  // x: originX (f32 local to impulse coords), y: originZ, z: seaLevel, w: resetFlag (1 = clear)
  gridOrigin: vec4f,
  // x: shiftX (integer cell shift), y: shiftZ, z: impulseCount, w: gridSize
  shiftCount: vec4i,
  // x: waveSpeed, y: maxHeight, z: maxVel, w: pad
  limits: vec4f,
}

struct SwImpulse {
  // xy: local grid coords (texel space 0..128), z: radiusTexels, w: strength
  posRadStr: vec4f,
  // xy: unit dir XZ, z: foam, w: packed (splash + floor(kind)*4.0)
  dirFoamKind: vec4f,
}

@group(0) @binding(0) var<uniform> u: SwStepU;
@group(0) @binding(1) var prevField: texture_2d<f32>;
@group(0) @binding(2) var nextField: texture_storage_2d<rgba16float, write>;
@group(0) @binding(3) var<storage, read> impulses: array<SwImpulse>;

fn swFinite(v: f32) -> f32 {
  return select(0.0, v, v == v && abs(v) < 1e6);
}

fn swSanitize(s: vec4f) -> vec4f {
  return vec4f(
    clamp(swFinite(s.x), -u.limits.y, u.limits.y),
    clamp(swFinite(s.y), -u.limits.z, u.limits.z),
    clamp(swFinite(s.z), 0.0, 1.0),
    clamp(swFinite(s.w), 0.0, 1.0),
  );
}

fn swLoad(coord: vec2i, dim: i32) -> vec4f {
  if (coord.x < 0 || coord.y < 0 || coord.x >= dim || coord.y >= dim) {
    return vec4f(0.0);
  }
  return swSanitize(textureLoad(prevField, coord, 0));
}

@compute @workgroup_size(8, 8, 1)
fn cs_shallow_water_step(@builtin(global_invocation_id) gid: vec3u) {
  let dim = u.shiftCount.w;
  if (i32(gid.x) >= dim || i32(gid.y) >= dim) {
    return;
  }
  let p = vec2i(i32(gid.x), i32(gid.y));

  if (u.gridOrigin.w > 0.5) {
    textureStore(nextField, p, vec4f(0.0));
    return;
  }

  // Reproject previous grid cell across integer-snapped camera shift.
  let src = p + u.shiftCount.xy;
  let c = swLoad(src, dim);
  let l = swLoad(src + vec2i(-1, 0), dim);
  let r = swLoad(src + vec2i(1, 0), dim);
  let d = swLoad(src + vec2i(0, -1), dim);
  let up = swLoad(src + vec2i(0, 1), dim);

  // 5-point Laplacian (40% fewer texture loads while remaining isotropic at 128x128).
  let lap = (l.x + r.x + d.x + up.x) - 4.0 * c.x;

  let dt = max(u.stepCfg.x, 1e-4);
  let waveK = clamp(u.stepCfg.y, 0.0, 0.38);
  let accel = (waveK / (dt * dt)) * lap;
  var vel = (c.y + accel * dt) * u.stepCfg.z;
  var h = c.x + vel * dt;

  // Diffuse & advect foam + splash energy gently along neighboring wave crests.
  let avgFoam = (c.z * 4.0 + l.z + r.z + d.z + up.z) * 0.125;
  let avgSplash = (c.w * 4.0 + l.w + r.w + d.w + up.w) * 0.125;
  var foam = avgFoam * u.stepCfg.w;
  var splash = avgSplash * u.extraCfg.x;
  // Steep wave crests generate subtle whitewater foam automatically.
  let slopeSq = (r.x - l.x) * (r.x - l.x) + (up.x - d.x) * (up.x - d.x);
  foam = min(1.0, foam + smoothstep(0.18, 0.72, slopeSq) * dt * 0.55);

  // Inject interactive impulses (boat/car Kelvin wakes, tire puddle splashes, blast rings).
  // Scale continuous per-frame wake/puddle impulses by dt*60 so 144 Hz and 60 Hz produce identical amplitudes;
  // single-frame blast rings (kind == 2) stay frame-rate independent at 1.0.
  let contScale = clamp(dt * 60.0, 0.25, 2.0);
  let pf = vec2f(f32(p.x) + 0.5, f32(p.y) + 0.5);
  let impCount = u.shiftCount.z;
  for (var i = 0; i < impCount; i++) {
    let imp = impulses[i];
    let delta = pf - imp.posRadStr.xy;
    let rad = max(imp.posRadStr.z, 0.65);
    let dist2 = dot(delta, delta);
    let maxR = rad * 2.4;
    if (dist2 < maxR * maxR) {
      let dist = sqrt(dist2);
      let rn = dist / rad;
      let rawStr = imp.posRadStr.w;
      let packed = imp.dirFoamKind.w;
      let kind = i32(floor(packed * 0.25 + 0.001));
      let str = rawStr * select(contScale, 1.0, kind == 2);
      let splAmt = clamp(packed - f32(kind) * 4.0, 0.0, 1.0);
      if (kind == 0) {
        // Kelvin V-wake: bow depression ahead, twin flanking crests + trailing stern foam.
        let fwd = imp.dirFoamKind.xy;
        let lat = vec2f(-fwd.y, fwd.x);
        let along = dot(delta, fwd) / rad;
        let across = dot(delta, lat) / rad;
        let bow = exp(-rn * rn * 1.45);
        let sideCrest = exp(-((abs(across) - 0.92) * (abs(across) - 0.92)) * 2.4) * exp(-along * along * 0.95);
        vel += (-bow * 1.55 + sideCrest * 1.15) * str;
        let stern = exp(-((along + 0.85) * (along + 0.85)) * 1.1 - across * across * 1.9);
        foam = max(foam, clamp((sideCrest * 0.65 + stern) * imp.dirFoamKind.z, 0.0, 1.0));
        splash = max(splash, clamp((bow * 0.7 + sideCrest * 0.55) * splAmt, 0.0, 1.0));
      } else if (kind == 1) {
        // Tire puddle splash: sharp hollow center + outward crest ring + spray mist energy.
        let centerDip = exp(-rn * rn * 3.0);
        let ring = exp(-((rn - 1.05) * (rn - 1.05)) * 4.5);
        vel += (-centerDip * 1.9 + ring * 1.45) * str;
        foam = max(foam, clamp(ring * imp.dirFoamKind.z * 0.35, 0.0, 0.45));
        splash = max(splash, clamp((centerDip * 0.8 + ring * 0.9) * splAmt, 0.0, 1.0));
      } else {
        // Blast / impact ring: deep displacement crater + tall expanding whitewater crest.
        let core = exp(-rn * rn * 1.8);
        let ring = exp(-((rn - 1.18) * (rn - 1.18)) * 3.2);
        vel += (-core * 2.6 + ring * 2.2) * str;
        foam = max(foam, clamp((core * 0.45 + ring) * imp.dirFoamKind.z, 0.0, 1.0));
        splash = max(splash, clamp((core * 0.9 + ring * 0.85) * splAmt, 0.0, 1.0));
      }
    }
  }

  // Absorbing sponge boundary along outer 8 cells so waves exit cleanly without bouncing back.
  let edgeDist = min(min(p.x, p.y), min(dim - 1 - p.x, dim - 1 - p.y));
  let sponge = smoothstep(0.0, 8.0, f32(edgeDist));
  let dampBorder = mix(0.68, 1.0, sponge);
  h = clamp(swFinite(h * dampBorder), -u.limits.y, u.limits.y);
  vel = clamp(swFinite(vel * dampBorder), -u.limits.z, u.limits.z);
  foam = clamp(swFinite(foam * sponge), 0.0, 1.0);
  splash = clamp(swFinite(splash * sponge), 0.0, 1.0);

  textureStore(nextField, p, vec4f(h, vel, foam, splash));
}
`

export const SHALLOW_WATER_SURFACE_WGSL = /* wgsl */ `
struct SwSurfaceU {
  // xyz: eye relative to anchor, w: tanHalf
  eyeTan: vec4f,
  // xyz: camera right, w: aspect
  rightAspect: vec4f,
  // xyz: camera up, w: time
  upTime: vec4f,
  // xyz: camera forward, w: day (0..1)
  fwdDay: vec4f,
  // xyz: unit sunDir, w: seaLevelRel (seaLevel - anchor.y)
  sunSea: vec4f,
  // xy: windowOriginRel XZ (origin - anchor.xz), z: invSpan (1 / 640), w: cellSize (5)
  winInfo: vec4f,
  // xy: viewport size (to.size), z: rain (0..1), w: puddleYRel (puddleY - anchor.y)
  viewRain: vec4f,
  // xy: windXZ (m/s), z: wakeActive (0..1), w: shorelineActive (0..1)
  windFlags: vec4f,
  // xy: f64-wrapped anchor phase for coarse foam (scale 0.36 mod 256), z: nearPlane, w: pad
  phaseNear: vec4f,
  // xy: f64-wrapped anchor phase for fine foam (scale 0.88 mod 256), zw: f64-wrapped surf phase (scale 0.14 mod 256)
  phaseFine: vec4f,
  // rgb: linear sky tint, w: pad
  skyTint: vec4f,
  // rgb: linear sun tint, w: pad
  sunTint: vec4f,
}

@group(0) @binding(0) var<uniform> u: SwSurfaceU;
@group(0) @binding(1) var depthTex: texture_depth_2d;
@group(0) @binding(2) var wakeTex: texture_2d<f32>;
@group(0) @binding(3) var linSamp: sampler;

struct VsOut {
  @builtin(position) pos: vec4f,
  @location(0) uv: vec2f,
}

@vertex
fn vs(@builtin(vertex_index) vid: u32) -> VsOut {
  let xy = vec2f(f32((vid << 1u) & 2u), f32(vid & 2u));
  var out: VsOut;
  out.pos = vec4f(xy * 2.0 - 1.0, 0.0, 1.0);
  out.uv = vec2f(xy.x, 1.0 - xy.y);
  return out;
}

fn swHash21(cell: vec2i) -> f32 {
  let w = vec2u(cell & vec2i(255));
  var h = (w.x * 73856093u) ^ (w.y * 83492791u) ^ 0x9e3779b9u;
  h = (h ^ (h >> 15u)) * 0x2c1b3c6du;
  return f32((h ^ (h >> 13u)) >> 8u) * (1.0 / 16777216.0);
}

fn swNoise2(p: vec2f) -> f32 {
  let i = vec2i(floor(p));
  let f = fract(p);
  let s = f * f * (3.0 - 2.0 * f);
  let a = swHash21(i);
  let b = swHash21(i + vec2i(1, 0));
  let c = swHash21(i + vec2i(0, 1));
  let d = swHash21(i + vec2i(1, 1));
  return mix(mix(a, b, s.x), mix(c, d, s.x), s.y);
}

fn swRayDir(uv: vec2f) -> vec3f {
  let ndc = vec2f(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0);
  return normalize(
    u.fwdDay.xyz +
    u.rightAspect.xyz * (ndc.x * u.rightAspect.w * u.eyeTan.w) +
    u.upTime.xyz * (ndc.y * u.eyeTan.w)
  );
}

fn swLinearDist(px: vec2i, maxPx: vec2i) -> f32 {
  let c = clamp(px, vec2i(0), maxPx);
  let raw = textureLoad(depthTex, c, 0);
  if (raw <= 1e-6) {
    return 1e6;
  }
  return u.phaseNear.z / raw;
}

fn evalShallowWater(in: VsOut) -> vec4f {
  var result = vec4f(0.0);
  let maxPx = vec2i(max(i32(u.viewRain.x) - 1, 0), max(i32(u.viewRain.y) - 1, 0));
  let px = clamp(vec2i(in.pos.xy), vec2i(0), maxPx);
  let fwdDist = swLinearDist(px, maxPx);
  let rd = swRayDir(in.uv);
  let denom = max(dot(rd, u.fwdDay.xyz), 0.15);
  let rayT = min(fwdDist, 2401.0) / denom;
  let worldPos = u.eyeTan.xyz + rd * rayT;
  let surfCross = cross(dpdx(worldPos), dpdy(worldPos));
  let surfLen2 = dot(surfCross, surfCross);
  let surfUp = select(1.0, abs(surfCross.y) * inverseSqrt(max(surfLen2, 1e-10)), surfLen2 > 1e-8);
  if (fwdDist > 2400.0) {
    return result;
  }
  let seaY = u.sunSea.w;
  let dySea = worldPos.y - seaY;

  let winUV = (worldPos.xz - u.winInfo.xy) * u.winInfo.z;
  let inWin = winUV.x > 0.02 && winUV.x < 0.98 && winUV.y > 0.02 && winUV.y < 0.98;
  let edgeFade = smoothstep(0.02, 0.12, min(min(winUV.x, 1.0 - winUV.x), min(winUV.y, 1.0 - winUV.y)));

  let day = u.fwdDay.w;
  let sunDir = u.sunSea.xyz;
  let viewDir = -rd;
  let foamCol = mix(vec3f(0.24, 0.30, 0.38), vec3f(0.92, 0.96, 1.00), day);
  let mistCol = mix(vec3f(0.18, 0.24, 0.32), vec3f(0.84, 0.92, 0.98), day);

  var addRgb = vec3f(0.0);
  var outAlpha = 0.0;

  // 1. Active shallow-water wave heightfield wakes & puddle splashes.
  if (u.windFlags.z > 0.5 && inWin) {
    // Strict water-plane classification: sea sits flush on seaY (<= 0.85 cells) with flat upward normal;
    // puddles require rain and elevated horizontal road/deck surfaces well above seaY, and never draw ocean surf foam.
    let isSea = abs(dySea) < 0.85 && surfUp > 0.85;
    let isPuddle = u.viewRain.z > 0.04 && dySea > 2.5 && abs(worldPos.y - u.viewRain.w) < 3.5 && surfUp > 0.88 && !isSea;
    if (isSea || isPuddle) {
      let texel = 1.0 / f32(${SHALLOW_WATER_GRID});
      let sC = textureSampleLevel(wakeTex, linSamp, winUV, 0.0);
      let sL = textureSampleLevel(wakeTex, linSamp, winUV + vec2f(-texel, 0.0), 0.0).x;
      let sR = textureSampleLevel(wakeTex, linSamp, winUV + vec2f(texel, 0.0), 0.0).x;
      let sD = textureSampleLevel(wakeTex, linSamp, winUV + vec2f(0.0, -texel), 0.0).x;
      let sU = textureSampleLevel(wakeTex, linSamp, winUV + vec2f(0.0, texel), 0.0).x;

      let gradX = (sR - sL) * 1.15;
      let gradZ = (sU - sD) * 1.15;
      let slopeLen = length(vec2f(gradX, gradZ));
      let waveMag = abs(sC.x) * 0.45 + slopeLen * 0.65;
      let wakeEnergy = max(waveMag, max(sC.z, sC.w));

      if (wakeEnergy > 0.015) {
        let n = normalize(vec3f(-gradX, 1.0, -gradZ));
        let halfVec = sunDir + viewDir;
        let hLen = length(halfVec);
        let hDir = select(vec3f(0.0, 1.0, 0.0), halfVec / hLen, hLen > 1e-4);
        let ndh = max(dot(n, hDir), 0.0);
        let ndv = max(dot(n, viewDir), 0.05);
        let fresnel = 0.02 + 0.98 * pow(1.0 - ndv, 5.0);
        let spec = pow(ndh, select(96.0, 128.0, isPuddle)) * (0.45 + 1.05 * day) * clamp(slopeLen * 1.35, 0.0, 0.85);
        let crestTint = mix(u.skyTint.rgb * fresnel * 0.42, u.sunTint.rgb * 0.92, clamp(spec, 0.0, 1.0));
        let rippleAlpha = clamp(slopeLen * select(0.32, 0.22, isPuddle), 0.0, select(0.38, 0.24, isPuddle)) * edgeFade;

        // Multi-octave 256-periodic lacy foam (f64 anchor-wrapped so 64-cell anchor hops never jump).
        let fCoarse = swNoise2((worldPos.xz * 0.36) + u.phaseNear.xy + vec2f(u.upTime.w * 0.28, -u.upTime.w * 0.18));
        let fFine = swNoise2((worldPos.xz * 0.88) + u.phaseFine.xy - vec2f(u.upTime.w * 0.42, u.upTime.w * 0.24));
        let fMicro = swNoise2((worldPos.xz * 1.76) + u.phaseFine.xy * 2.0 + vec2f(-u.upTime.w * 0.55, u.upTime.w * 0.35));
        let lacy = fCoarse * 0.42 + fFine * 0.38 + fMicro * 0.20;
        let seaFoam = smoothstep(0.16, 0.84, sC.z * (0.48 + 0.82 * lacy)) * smoothstep(0.34, 0.72, lacy + sC.z * 0.38) * edgeFade;
        let foamMask = select(0.0, seaFoam, isSea);
        let splashMask = select(
          smoothstep(0.35, 0.90, sC.w * (0.45 + 0.65 * fFine)) * 0.24 * edgeFade,
          smoothstep(0.22, 0.82, sC.w * (0.45 + 0.70 * fFine)) * 0.42 * edgeFade,
          isSea,
        );

        let litFoam = foamCol * (0.48 + 0.58 * max(sunDir.y, 0.15) * day);
        addRgb += crestTint * rippleAlpha + litFoam * foamMask * 0.72 + mistCol * splashMask * 0.34;
        outAlpha = clamp(outAlpha + rippleAlpha * 0.42 + foamMask * 0.64 + splashMask * 0.24, 0.0, 0.78);
      }
    }
  }

  // 2. Shoreline breaking-wave foam & coastal sea-spray mist (strictly zero on calm open Bay and flat decks).
  if (u.windFlags.w > 0.5 && dySea > -1.0 && dySea < 12.0 && rayT < 1200.0) {
    let shoreDistFade = 1.0 - smoothstep(550.0, 1200.0, rayT);
    let isWaterSurf = abs(dySea) < 0.85 && surfUp > 0.85;
    let isVerticalWall = dySea >= 0.85 && dySea < 11.0 && surfUp < 0.55;
    if (isWaterSurf || isVerticalWall) {
      // Probe 4 neighbor pixels to detect an adjacent above-water shore/seawall/pier boundary.
      let stridePx = clamp(i32(round(280.0 / max(rayT, 25.0))), 2, 10);
      var nearShore = 0.0;
      let offs = array<vec2i, 4>(
        vec2i(stridePx, 0),
        vec2i(-stridePx, 0),
        vec2i(0, stridePx),
        vec2i(0, -stridePx),
      );
      for (var k = 0; k < 4; k++) {
        let nPx = clamp(px + offs[k], vec2i(0), maxPx);
        let nUv = (vec2f(nPx) + vec2f(0.5)) / max(u.viewRain.xy, vec2f(1.0));
        let nRd = swRayDir(nUv);
        let nFwd = swLinearDist(nPx, maxPx);
        let nT = nFwd / max(dot(nRd, u.fwdDay.xyz), 0.15);
        let nPos = u.eyeTan.xyz + nRd * nT;
        let horizDist = length(nPos.xz - worldPos.xz);
        let nDy = nPos.y - seaY;
        if (isWaterSurf && nDy > 1.2 && nDy < 95.0 && horizDist < 28.0) {
          nearShore = max(nearShore, 1.0 - smoothstep(3.0, 28.0, horizDist));
        }
        if (isVerticalWall && abs(nDy) < 0.9 && horizDist < 24.0) {
          nearShore = max(nearShore, (1.0 - smoothstep(0.85, 11.0, dySea)) * 0.65);
        }
      }

      if (nearShore > 0.02) {
        let t = u.upTime.w;
        let windOff = u.windFlags.xy * t * 0.35;
        let surfNoise = swNoise2(worldPos.xz * 0.14 + u.phaseFine.zw + vec2f(t * 0.36, -t * 0.24));
        let fineNoise = swNoise2(worldPos.xz * 0.88 + u.phaseFine.xy - windOff * 0.5);
        let wavePhase = 0.5 + 0.5 * sin(t * 2.15 + surfNoise * 5.2);

        if (isWaterSurf) {
          let surfBand = smoothstep(0.22, 0.86, nearShore * (0.55 + 0.45 * wavePhase) * (0.48 + 0.72 * fineNoise));
          let foamA = surfBand * 0.58 * shoreDistFade;
          addRgb += foamCol * (0.48 + 0.62 * day) * foamA;
          outAlpha = clamp(outAlpha + foamA, 0.0, 0.82);
        } else {
          let mistNoise = swNoise2(worldPos.xz * 0.14 + vec2f(worldPos.y * 0.12) + u.phaseFine.zw - windOff);
          let sprayA = nearShore * smoothstep(0.32, 0.84, mistNoise) * 0.22 * shoreDistFade;
          addRgb += mistCol * (0.55 + 0.55 * day) * sprayA;
          outAlpha = clamp(outAlpha + sprayA, 0.0, 0.55);
        }
      }
    }
  }

  result = vec4f(addRgb, outAlpha);
  return result;
}

@fragment
fn fs(in: VsOut) -> @location(0) vec4f {
  return evalShallowWater(in);
}

struct FsReactOut {
  @location(0) color: vec4f,
  @location(1) reactive: f32,
}

@fragment
fn fs_react(in: VsOut) -> FsReactOut {
  let c = evalShallowWater(in);
  var out: FsReactOut;
  out.color = c;
  out.reactive = clamp(c.a * 1.15, 0.0, 0.88);
  return out;
}
`

export interface ShallowWaterOptions {
  readonly colorFormat: GPUTextureFormat
  readonly enabled?: boolean
}

/**
 * Creates the 2D shallow-water GPU compute wake & shoreline sea-spray pass (#1568).
 * Self-idles at 0 ms when no impulses are active and camera is away from Bay shoreline.
 */
export async function createShallowWaterWakes(
  device: GPUDevice,
  options: ShallowWaterOptions,
): Promise<ShallowWaterWakes> {
  const [stepMod, surfMod] = await Promise.all([
    shader(device, 'shallow-water-compute', SHALLOW_WATER_COMPUTE_WGSL),
    shader(device, 'shallow-water-surface', SHALLOW_WATER_SURFACE_WGSL),
  ])

  const stepBgl = device.createBindGroupLayout({
    label: 'shallow-water-step-bgl',
    entries: [
      { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform' } },
      { binding: 1, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'float' } },
      { binding: 2, visibility: GPUShaderStage.COMPUTE, storageTexture: { access: 'write-only', format: 'rgba16float' } },
      { binding: 3, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
    ],
  })

  const surfBgl = device.createBindGroupLayout({
    label: 'shallow-water-surface-bgl',
    entries: [
      { binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
      { binding: 1, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'depth' } },
      { binding: 2, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
      { binding: 3, visibility: GPUShaderStage.FRAGMENT, sampler: { type: 'filtering' } },
    ],
  })

  const premulBlend: GPUBlendState = {
    color: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
    alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
  }
  const maxBlend: GPUBlendComponent = { srcFactor: 'one', dstFactor: 'one', operation: 'max' }

  const [stepPipeline, surfPipeline, surfReactPipeline] = await Promise.all([
    createComputePipelineAsync(device, {
      label: 'shallow-water-step',
      layout: device.createPipelineLayout({ bindGroupLayouts: [stepBgl] }),
      compute: { module: stepMod, entryPoint: 'cs_shallow_water_step' },
    }, { warmPhase: 'first5m' }),
    createRenderPipelineAsync(device, {
      label: 'shallow-water-surface',
      layout: device.createPipelineLayout({ bindGroupLayouts: [surfBgl] }),
      vertex: { module: surfMod, entryPoint: 'vs' },
      fragment: {
        module: surfMod,
        entryPoint: 'fs',
        targets: [{ format: options.colorFormat, blend: premulBlend }],
      },
      primitive: { topology: 'triangle-list' },
    }, { warmPhase: 'first5m' }),
    createRenderPipelineAsync(device, {
      label: 'shallow-water-surface-react',
      layout: device.createPipelineLayout({ bindGroupLayouts: [surfBgl] }),
      vertex: { module: surfMod, entryPoint: 'vs' },
      fragment: {
        module: surfMod,
        entryPoint: 'fs_react',
        targets: [
          { format: options.colorFormat, blend: premulBlend },
          { format: REACTIVE_FORMAT, blend: { color: maxBlend, alpha: maxBlend } },
        ],
      },
      primitive: { topology: 'triangle-list' },
    }, { warmPhase: 'first5m' }),
  ])

  const fieldTexUsage =
    GPUTextureUsage.TEXTURE_BINDING |
    GPUTextureUsage.STORAGE_BINDING |
    GPUTextureUsage.COPY_SRC |
    GPUTextureUsage.COPY_DST
  const fieldTex: [GPUTexture, GPUTexture] = [
    device.createTexture({
      label: 'shallow-water-field-a',
      size: [SHALLOW_WATER_GRID, SHALLOW_WATER_GRID],
      format: 'rgba16float',
      usage: fieldTexUsage,
    }),
    device.createTexture({
      label: 'shallow-water-field-b',
      size: [SHALLOW_WATER_GRID, SHALLOW_WATER_GRID],
      format: 'rgba16float',
      usage: fieldTexUsage,
    }),
  ]
  const fieldViews: [GPUTextureView, GPUTextureView] = [fieldTex[0].createView(), fieldTex[1].createView()]
  const linSamp = device.createSampler({
    label: 'shallow-water-lin',
    magFilter: 'linear',
    minFilter: 'linear',
    addressModeU: 'clamp-to-edge',
    addressModeV: 'clamp-to-edge',
  })

  const stepUniformBuf = device.createBuffer({
    label: 'shallow-water-step-u',
    size: SW_STEP_UNIFORM_BYTES,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  })
  const surfUniformBuf = device.createBuffer({
    label: 'shallow-water-surf-u',
    size: SW_SURFACE_UNIFORM_BYTES,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  })
  const impulseBuf = device.createBuffer({
    label: 'shallow-water-impulses',
    size: MAX_WATER_IMPULSES * SW_IMPULSE_STRIDE * 4,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
  })

  const stepBg: [GPUBindGroup, GPUBindGroup] = [
    device.createBindGroup({
      label: 'shallow-water-step-bg-0',
      layout: stepBgl,
      entries: [
        { binding: 0, resource: { buffer: stepUniformBuf } },
        { binding: 1, resource: fieldViews[0] },
        { binding: 2, resource: fieldViews[1] },
        { binding: 3, resource: { buffer: impulseBuf } },
      ],
    }),
    device.createBindGroup({
      label: 'shallow-water-step-bg-1',
      layout: stepBgl,
      entries: [
        { binding: 0, resource: { buffer: stepUniformBuf } },
        { binding: 1, resource: fieldViews[1] },
        { binding: 2, resource: fieldViews[0] },
        { binding: 3, resource: { buffer: impulseBuf } },
      ],
    }),
  ]

  let enabled = options.enabled ?? true
  let destroyed = false
  let ping = 0
  let initialized = false
  let originX = 0
  let originZ = 0
  let simTime = 0
  let activeUntil = -1
  let pendingReset = false
  let dispatches = 0
  let draws = 0
  let lastShorelineActive = false

  // Zero-GC pre-allocated staging buffers.
  const stepRaw = new ArrayBuffer(SW_STEP_UNIFORM_BYTES)
  const stepF32 = new Float32Array(stepRaw)
  const stepI32 = new Int32Array(stepRaw)
  const surfRaw = new ArrayBuffer(SW_SURFACE_UNIFORM_BYTES)
  const surfF32 = new Float32Array(surfRaw)

  // Raw world-space impulse queue converted to current texel space inside step().
  const impWorldX = new Float64Array(MAX_WATER_IMPULSES)
  const impWorldZ = new Float64Array(MAX_WATER_IMPULSES)
  const impDirX = new Float32Array(MAX_WATER_IMPULSES)
  const impDirZ = new Float32Array(MAX_WATER_IMPULSES)
  const impRad = new Float32Array(MAX_WATER_IMPULSES)
  const impStr = new Float32Array(MAX_WATER_IMPULSES)
  const impFoam = new Float32Array(MAX_WATER_IMPULSES)
  const impSplash = new Float32Array(MAX_WATER_IMPULSES)
  const impKind = new Uint8Array(MAX_WATER_IMPULSES)
  let pendingImpulses = 0
  const impUpload = new Float32Array(new ArrayBuffer(MAX_WATER_IMPULSES * SW_IMPULSE_STRIDE * 4))

  let surfBgCache: { depth: GPUTextureView; groups: [GPUBindGroup, GPUBindGroup] } | null = null
  const surfBgFor = (depthView: GPUTextureView, pingIdx: number) => {
    if (!surfBgCache || surfBgCache.depth !== depthView) {
      surfBgCache = {
        depth: depthView,
        groups: [
          device.createBindGroup({
            label: 'shallow-water-surf-bg-0',
            layout: surfBgl,
            entries: [
              { binding: 0, resource: { buffer: surfUniformBuf } },
              { binding: 1, resource: depthView },
              { binding: 2, resource: fieldViews[0] },
              { binding: 3, resource: linSamp },
            ],
          }),
          device.createBindGroup({
            label: 'shallow-water-surf-bg-1',
            layout: surfBgl,
            entries: [
              { binding: 0, resource: { buffer: surfUniformBuf } },
              { binding: 1, resource: depthView },
              { binding: 2, resource: fieldViews[1] },
              { binding: 3, resource: linSamp },
            ],
          }),
        ],
      }
    }
    return surfBgCache.groups[pingIdx]
  }

  const pushImpulse = (
    x: number,
    z: number,
    vx: number,
    vz: number,
    radius: number,
    strength: number,
    foam: number,
    splash: number,
    kind: number,
  ) => {
    if (!enabled || destroyed || pendingImpulses >= MAX_WATER_IMPULSES) return
    if (!Number.isFinite(x) || !Number.isFinite(z) || !Number.isFinite(strength)) return
    const idx = pendingImpulses++
    impWorldX[idx] = x
    impWorldZ[idx] = z
    const spd = Math.hypot(vx, vz)
    impDirX[idx] = spd > 1e-3 ? vx / spd : 1
    impDirZ[idx] = spd > 1e-3 ? vz / spd : 0
    impRad[idx] = Math.max(SHALLOW_WATER_CELL * 0.7, Math.min(radius, 90))
    impStr[idx] = Math.max(-6, Math.min(strength, 6))
    impFoam[idx] = Math.max(0, Math.min(foam, 1))
    impSplash[idx] = Math.max(0, Math.min(splash, 1))
    impKind[idx] = kind === WATER_IMPULSE_PUDDLE ? 1 : kind === WATER_IMPULSE_BLAST ? 2 : 0
    activeUntil = Math.max(activeUntil, simTime + 6.5)
  }

  const originOut: [number, number] = [0, 0]

  return {
    addImpulse(imp) {
      pushImpulse(
        imp.x,
        imp.z,
        imp.vx ?? 0,
        imp.vz ?? 0,
        imp.radius ?? 10,
        imp.strength ?? 1.0,
        imp.foam ?? 0.65,
        imp.splash ?? 0.45,
        imp.kind ?? WATER_IMPULSE_WAKE,
      )
    },
    addBoatWake(x, _y, z, vx, vz, hullWidthCells = 14, strength = 1.25) {
      const speed = Math.hypot(vx, vz)
      if (speed < 8) return
      const speedNorm = Math.min(speed / 120, 1.5)
      pushImpulse(
        x,
        z,
        vx,
        vz,
        Math.max(8, hullWidthCells * 0.75),
        strength * (0.45 + 0.75 * speedNorm),
        Math.min(1, 0.35 + 0.55 * speedNorm),
        Math.min(1, 0.25 + 0.60 * speedNorm),
        WATER_IMPULSE_WAKE,
      )
    },
    addTirePuddleSplash(x, _y, z, vx, vz, rainWet = 0.6) {
      const speed = Math.hypot(vx, vz)
      if (speed < 18 || rainWet < 0.05) return
      const speedNorm = Math.min(speed / 140, 1.3)
      pushImpulse(
        x,
        z,
        vx,
        vz,
        5.5 + 2.5 * speedNorm,
        (0.55 + 0.85 * speedNorm) * Math.min(1, rainWet * 1.4),
        0.28 * rainWet,
        Math.min(1, (0.35 + 0.65 * speedNorm) * rainWet),
        WATER_IMPULSE_PUDDLE,
      )
    },
    addBlastRing(x, _y, z, radiusCells) {
      const rad = Math.max(10, Math.min(radiusCells * 0.85, 55))
      pushImpulse(x, z, 0, 0, rad, Math.min(4.2, 1.4 + radiusCells * 0.06), 0.95, 0.95, WATER_IMPULSE_BLAST)
    },
    get active() {
      return enabled && !destroyed && (pendingImpulses > 0 || activeUntil > simTime)
    },
    get enabled() {
      return enabled
    },
    setEnabled(next) {
      enabled = Boolean(next)
      if (!enabled) {
        pendingImpulses = 0
        activeUntil = -1
        pendingReset = true
      }
    },
    reset() {
      pendingImpulses = 0
      activeUntil = -1
      pendingReset = true
      initialized = false
    },
    get fieldView() {
      return fieldViews[ping]
    },
    get fieldTexture() {
      return fieldTex[ping]
    },
    step(encoder, params) {
      if (!enabled || destroyed) {
        pendingImpulses = 0
        return false
      }
      if (params.reset) {
        pendingReset = true
        pendingImpulses = 0
        activeUntil = -1
        initialized = false
      }
      const wakeLive = pendingImpulses > 0 || activeUntil > simTime
      if (!wakeLive && !pendingReset) {
        return false
      }

      const rawDt = Number.isFinite(params.dt) ? Math.max(0, params.dt) : 0
      // When paused (dt === 0) and no reset/impulse arrived, skip GPU compute cleanly.
      if (rawDt <= 0 && !pendingReset && pendingImpulses === 0) {
        return false
      }
      const dtEff = Math.max(1 / 240, Math.min(rawDt > 0 ? rawDt : 1 / 60, 0.05))
      simTime += rawDt

      // Integer cell-snapped f64 camera window origin.
      const halfSpan = SHALLOW_WATER_SPAN * 0.5
      const snappedX = Math.floor(params.eye[0] / SHALLOW_WATER_CELL) * SHALLOW_WATER_CELL - halfSpan
      const snappedZ = Math.floor(params.eye[2] / SHALLOW_WATER_CELL) * SHALLOW_WATER_CELL - halfSpan
      let shiftX = 0
      let shiftZ = 0
      if (!initialized || pendingReset) {
        originX = snappedX
        originZ = snappedZ
        initialized = true
      } else {
        shiftX = Math.round((snappedX - originX) / SHALLOW_WATER_CELL)
        shiftZ = Math.round((snappedZ - originZ) / SHALLOW_WATER_CELL)
        if (Math.abs(shiftX) >= SHALLOW_WATER_GRID || Math.abs(shiftZ) >= SHALLOW_WATER_GRID) {
          pendingReset = true
          shiftX = 0
          shiftZ = 0
        }
        originX = snappedX
        originZ = snappedZ
      }

      // Pack impulses into local grid coordinates using f64 subtraction first.
      const impCount = pendingReset ? 0 : pendingImpulses
      for (let i = 0; i < impCount; i++) {
        const baseOff = i * SW_IMPULSE_STRIDE
        impUpload[baseOff + 0] = (impWorldX[i] - originX) / SHALLOW_WATER_CELL
        impUpload[baseOff + 1] = (impWorldZ[i] - originZ) / SHALLOW_WATER_CELL
        impUpload[baseOff + 2] = impRad[i] / SHALLOW_WATER_CELL
        impUpload[baseOff + 3] = impStr[i]
        impUpload[baseOff + 4] = impDirX[i]
        impUpload[baseOff + 5] = impDirZ[i]
        impUpload[baseOff + 6] = impFoam[i]
        impUpload[baseOff + 7] = impKind[i] * 4.0 + impSplash[i] * 0.99
      }
      if (impCount > 0) {
        device.queue.writeBuffer(impulseBuf, 0, impUpload, 0, impCount * SW_IMPULSE_STRIDE)
      }
      pendingImpulses = 0

      // CFL-clamped 2D shallow-water wave constant: c = 6.2 grid cells/s (~3.1 m/s).
      const waveSpeed = 6.2
      const waveK = Math.min(waveSpeed * waveSpeed * dtEff * dtEff, 0.38)
      const velDamp = Math.exp(-1.15 * dtEff)
      const foamDecay = Math.exp(-0.52 * dtEff)
      const splashDecay = Math.exp(-1.65 * dtEff)

      stepF32[0] = dtEff
      stepF32[1] = waveK
      stepF32[2] = velDamp
      stepF32[3] = foamDecay
      stepF32[4] = splashDecay
      stepF32[5] = params.time
      stepF32[6] = SHALLOW_WATER_CELL
      stepF32[7] = params.rain ?? 0
      stepF32[8] = 0
      stepF32[9] = 0
      stepF32[10] = params.seaLevel ?? 0
      stepF32[11] = pendingReset ? 1 : 0
      stepI32[12] = shiftX
      stepI32[13] = shiftZ
      stepI32[14] = impCount
      stepI32[15] = SHALLOW_WATER_GRID
      stepF32[16] = waveSpeed
      stepF32[17] = 3.0 // maxHeight (cells)
      stepF32[18] = 10.0 // maxVel (cells/s)
      stepF32[19] = 0

      device.queue.writeBuffer(stepUniformBuf, 0, stepRaw)
      const cp = encoder.beginComputePass(
        params.timestampWrites
          ? { label: 'shallow-water-step', timestampWrites: params.timestampWrites }
          : { label: 'shallow-water-step' },
      )
      cp.setPipeline(stepPipeline)
      cp.setBindGroup(0, stepBg[ping])
      cp.dispatchWorkgroups(SHALLOW_WATER_GRID / 8, SHALLOW_WATER_GRID / 8, 1)
      cp.end()

      ping = 1 - ping
      pendingReset = false
      dispatches++
      return true
    },
    record(pass, params) {
      if (!enabled || destroyed) return false
      const seaLevel = params.seaLevel ?? 0
      const wakeLive = activeUntil > simTime
      const eyeAboveSea = params.view.eye[1] - seaLevel
      const shorelineActive = Boolean(params.bayOn) && eyeAboveSea > -30 && eyeAboveSea < 420
      lastShorelineActive = shorelineActive
      if (!wakeLive && !shorelineActive) return false

      const ax = Math.floor(params.view.eye[0] / 64) * 64
      const ay = Math.floor(params.view.eye[1] / 64) * 64
      const az = Math.floor(params.view.eye[2] / 64) * 64
      const sl = Math.hypot(params.sunDir[0], params.sunDir[1], params.sunDir[2]) || 1
      const day = Math.max(0, Math.min(1, params.day))
      const windX = params.windXZ?.[0] ?? 4.5
      const windZ = params.windXZ?.[1] ?? 2.8

      surfF32[0] = params.view.eye[0] - ax
      surfF32[1] = params.view.eye[1] - ay
      surfF32[2] = params.view.eye[2] - az
      surfF32[3] = params.view.tanHalf
      surfF32[4] = params.view.right[0]
      surfF32[5] = params.view.right[1]
      surfF32[6] = params.view.right[2]
      surfF32[7] = params.size[0] / Math.max(1, params.size[1])
      surfF32[8] = params.view.up[0]
      surfF32[9] = params.view.up[1]
      surfF32[10] = params.view.up[2]
      surfF32[11] = params.time
      surfF32[12] = params.view.forward[0]
      surfF32[13] = params.view.forward[1]
      surfF32[14] = params.view.forward[2]
      surfF32[15] = day
      surfF32[16] = params.sunDir[0] / sl
      surfF32[17] = params.sunDir[1] / sl
      surfF32[18] = params.sunDir[2] / sl
      surfF32[19] = seaLevel - ay
      surfF32[20] = originX - ax
      surfF32[21] = originZ - az
      surfF32[22] = 1 / SHALLOW_WATER_SPAN
      surfF32[23] = SHALLOW_WATER_CELL
      surfF32[24] = params.size[0]
      surfF32[25] = params.size[1]
      surfF32[26] = params.rain ?? 0
      surfF32[27] = (params.puddleY ?? seaLevel) - ay
      surfF32[28] = windX
      surfF32[29] = windZ
      surfF32[30] = wakeLive ? 1 : 0
      surfF32[31] = shorelineActive ? 1 : 0
      surfF32[32] = wrapPositiveMod(ax * 0.36, 256)
      surfF32[33] = wrapPositiveMod(az * 0.36, 256)
      surfF32[34] = NEAR
      surfF32[35] = 0
      surfF32[36] = wrapPositiveMod(ax * 0.88, 256)
      surfF32[37] = wrapPositiveMod(az * 0.88, 256)
      surfF32[38] = wrapPositiveMod(ax * 0.14, 256)
      surfF32[39] = wrapPositiveMod(az * 0.14, 256)
      // Linear sky & sun tints aligned with `#1407` SF daylight / night palette.
      surfF32[40] = 0.08 + 0.34 * day
      surfF32[41] = 0.12 + 0.46 * day
      surfF32[42] = 0.22 + 0.64 * day
      surfF32[43] = 0
      surfF32[44] = 0.25 + 1.55 * day
      surfF32[45] = 0.28 + 1.42 * day
      surfF32[46] = 0.38 + 1.15 * day
      surfF32[47] = 0

      device.queue.writeBuffer(surfUniformBuf, 0, surfRaw)
      pass.setPipeline(params.withReactive ? surfReactPipeline : surfPipeline)
      pass.setBindGroup(0, surfBgFor(params.depthView, ping))
      pass.draw(3)
      draws++
      return true
    },
    stats() {
      originOut[0] = originX
      originOut[1] = originZ
      return {
        active: enabled && !destroyed && (pendingImpulses > 0 || activeUntil > simTime),
        enabled,
        wakeEnergyActive: enabled && !destroyed && activeUntil > simTime,
        shorelineActive: lastShorelineActive,
        pendingImpulses,
        dispatches,
        draws,
        originXZ: originOut,
      }
    },
    destroy() {
      if (destroyed) return
      destroyed = true
      fieldTex[0].destroy()
      fieldTex[1].destroy()
      stepUniformBuf.destroy()
      surfUniformBuf.destroy()
      impulseBuf.destroy()
      surfBgCache = null
    },
  }
}
