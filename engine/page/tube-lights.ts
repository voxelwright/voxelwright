// Analytical linear LED tube lights and visible 3D HDR light-bar rig (#630).
//
// Provides:
// - Uniform buffer layout (`TubeLights`, 1184 bytes, up to 24 tubes) in anchor-relative world cells
//   matching `march-shade.ts`, `pieces.ts`, `wheels.ts`, and `lights.ts`.
// - WGSL Karis (UE4) representative-point closest-point-on-segment reflection evaluator (`evalTubeLights`)
//   for razor-sharp continuous clearcoat/glass/epoxy reflection ribbons + 3-tap area diffuse fill.
// - Instanced 3D cylindrical LED bar renderer with anodized aluminum end-caps and TSR/TAA motion vectors,
//   drawn inside the shared `overlay-tbdr` pass before glass so bars behind the car refract cleanly through
//   tinted windows while bars in front occlude via depth. Zero GPU work when `count === 0`.

import { DEPTH, viewProjection } from '../probe/gpu.ts'
import { createRenderPipeline } from './pipeline-registry.ts'

export const MAX_TUBE_LIGHTS = 24
/** 32-byte header+stage + 24 * 48-byte TubeLight records = 1184 bytes (296 float32s). */
export const TUBE_LIGHTS_BYTES = 32 + MAX_TUBE_LIGHTS * 48

const NEAR = 1.0
const FAR = 100000.0
const VELOCITY_FORMAT: GPUTextureFormat = 'rg16float'
const SEGMENTS = 12
const VERTS_PER_TUBE = (SEGMENTS + 1) * 2
/** Camera uniform: eye/tanHalf + right/aspect + up/pad + forward/pad + jitter/hasPrev + prevViewProj (144 bytes). */
const CAM_BYTES = 144

export interface TubeLightSpec {
  id: string
  label: string
  group?: string
  /** World-cell endpoints (10 cm cells). */
  a: [number, number, number]
  b: [number, number, number]
  /** Physical tube radius in world cells (e.g. 0.42 = 4.2 cm). */
  radius: number
  /** Linear RGB color (0..1 per channel, scaled by `intensity` into HDR). */
  color: [number, number, number]
  /** HDR intensity multiplier (typical 1.5..6.5). */
  intensity: number
  enabled: boolean
}

export interface TubeLightsConfig {
  tubes: readonly TubeLightSpec[]
  /** The room already models these fixtures. Light the overlays without drawing duplicate bars or switching the world to podium shading. */
  fixturesInScene?: boolean
  /** 0..1: darkroom studio void blend (blacks out sky + fades distant floor into pitch black). */
  darkBackdrop: number
  /** 0..1: polished epoxy podium floor gloss + micro-roughness mottling. */
  floorGloss: number
  /** 0..1: dims outdoor sky/street environment reflections on pieces/glass/wheels. */
  envDim: number
  /** World-cell anchor of the studio stage center (e.g. [0, 256, 0] on podium). */
  stageCenter: readonly [number, number, number]
  /** Floor vignette fade outer radius in world cells (default 240 = 24 m). */
  fadeRadius?: number
}

export interface TubeView {
  readonly eye: readonly [number, number, number]
  readonly forward: readonly [number, number, number]
  readonly right: readonly [number, number, number]
  readonly up: readonly [number, number, number]
  readonly tanHalf: number
}

export interface TubeTemporal {
  readonly ndcJitter: readonly [number, number]
  readonly prevView: TubeView | null
  readonly prevAspect: number
  readonly writeVelocity: boolean
}

export interface TubeLights {
  readonly buffer: GPUBuffer
  /** Returns the ring slot uniform buffer (0 = main view, 1 = reflected podium view) so both encode in one submit (#1495). */
  bufferFor(slot: 0 | 1): GPUBuffer
  readonly count: number
  readonly darkBackdrop: number
  readonly floorGloss: number
  readonly envDim: number
  readonly stageCenter: readonly [number, number, number]
  readonly fadeRadius: number
  readonly active: boolean
  setConfig(cfg: TubeLightsConfig): void
  setKnobOverrides(tubeIntensity: number, floorGloss: number): void
  clear(): void
  upload(anchorX: number, anchorY: number, anchorZ: number, slot?: 0 | 1): void
  prepare(size: readonly [number, number], view: TubeView, temporal?: TubeTemporal): boolean
  record(pass: GPURenderPassEncoder): void
  destroy(): void
}

export const TUBE_LIGHTS_STRUCT = /* wgsl */ `
struct TubeLight {
  // Anchor-relative endpoint A (xyz in world cells) + tube radius in cells (w)
  a: vec4f,
  // Anchor-relative endpoint B (xyz in world cells) + HDR intensity multiplier (w)
  b: vec4f,
  // Linear RGB color (xyz) + enabled/reflection weight (w > 0 active)
  col: vec4f,
}
struct TubeLights {
  // x: active tube count (0..24), y: darkBackdrop (0..1), z: floorGloss (0..1), w: envDim (0..1)
  header: vec4f,
  // xyz: anchor-relative studio stage center (cells), w: floor fade radius (cells)
  stage: vec4f,
  tubes: array<TubeLight, ${MAX_TUBE_LIGHTS}>,
}
`

export const TUBE_LIGHTS_EVAL_WGSL = /* wgsl */ `
fn evalTubeLights(
  p: vec3f,
  n: vec3f,
  rd: vec3f,
  albedo: vec3f,
  rough: f32,
  metallic: f32,
  clearcoat: f32,
  nSpread: f32,
) -> vec3f {
  let nTubes = u32(tubeLights.header.x + 0.5);
  if (nTubes == 0u) { return vec3f(0.0); }
  let ndv = clamp(dot(-rd, n), 0.001, 1.0);
  let rVec = reflect(rd, n);
  let baseF0 = mix(vec3f(0.04), albedo, metallic);
  let omV = 1.0 - ndv;
  let omV2 = omV * omV;
  let omV5 = omV2 * omV2 * omV;
  let baseFres = baseF0 + (vec3f(1.0) - baseF0) * omV5;
  // Wet-lacquer automotive clearcoat Fresnel: realistic dielectric F0 ~0.055 so obsidian black stays pitch-deep
  // while angled surfaces reflect razor-sharp, high-contrast mirror LED tube ribbons (matching garage refs A & C).
  let coatFres = 0.055 + 0.945 * pow(omV, 4.2);
  let alphaBase = clamp(rough * rough + nSpread * 0.20, 0.014, 0.96);
  let alphaCoat = clamp(0.011 + nSpread * 0.048, 0.010, 0.044);
  let alphaCoatHalo = clamp(0.036 + nSpread * 0.10, 0.032, 0.11);
  let aBase2 = alphaBase * alphaBase;
  let aCoat2 = alphaCoat * alphaCoat;
  let aHalo2 = alphaCoatHalo * alphaCoatHalo;
  let diffTint = albedo * (1.0 - metallic * 0.85);
  var sum = vec3f(0.0);
  var bounceCol = vec3f(0.0);
  var bounceW = 0.0;
  for (var i = 0u; i < nTubes; i++) {
    let tl = tubeLights.tubes[i];
    if (tl.col.w <= 0.0 || tl.b.w <= 0.0) { continue; }
    let a = tl.a.xyz;
    let b = tl.b.xyz;
    let radius = max(tl.a.w, 0.18);
    let col = tl.col.xyz * tl.b.w;
    bounceCol += tl.col.xyz * min(tl.b.w, 4.0);
    bounceW += min(tl.b.w, 4.0);
    let ld = b - a;
    let ld2 = max(dot(ld, ld), 1e-4);
    let segLen = sqrt(ld2);

    // 3-tap crisp directional diffuse integration along the tube segment (preserves dramatic studio shadow valleys!).
    var diffSum = 0.0;
    for (var k = 0u; k < 3u; k++) {
      let u = 0.16 + f32(k) * 0.34;
      let lv = (a + ld * u) - p;
      let d2 = dot(lv, lv) + radius * radius;
      let invD = inverseSqrt(d2);
      let ndl = max(dot(n, lv * invD), 0.0);
      diffSum += ndl / (1.0 + d2 * 0.00058);
    }
    let lenFactor = min(segLen * 0.048, 2.4);
    sum += diffTint * col * (diffSum * 0.068 * lenFactor);

    // Karis (UE4) representative point on segment AB closest to reflected ray rVec, then snapped by tube radius.
    let l0 = a - p;
    let roLd = dot(rVec, ld);
    let roL0 = dot(rVec, l0);
    let l0oLd = dot(l0, ld);
    let s = clamp((roL0 * roLd - l0oLd) / max(ld2 - roLd * roLd, 1e-4), 0.0, 1.0);
    let closest = l0 + ld * s;
    let tRay = max(dot(closest, rVec), 0.0);
    let toRay = tRay * rVec - closest;
    let cLen = length(toRay);
    let rep = closest + toRay * clamp(radius / max(cLen, 1e-4), 0.0, 1.0);
    let repDist = max(length(rep), radius);
    let lv = rep / repDist;
    let horizon = smoothstep(-0.04, 0.08, dot(n, lv)) * smoothstep(-0.02, 0.14, dot(rVec, lv));
    if (horizon <= 0.0) { continue; }
    let hv = normalize(lv - rd);
    let ndh = max(dot(n, hv), 0.0);
    let sin2 = max(1.0 - ndh * ndh, 0.0);
    let angR = clamp(radius / repDist, 0.004, 0.42);
    let distFade = 1.0 / (1.0 + repDist * repDist * 0.000040);

    // Base material reflection (floor wet concrete, metallic rims, satin panels, rough trim).
    let dBase = aBase2 * ndh * ndh + sin2;
    let lobeBase = (aBase2 * aBase2) / max(dBase * dBase, 1e-8);
    let fillBase = clamp(angR / (angR + alphaBase * 0.55), 0.035, 1.0);
    let baseSpecMask = mix(1.0, 0.16, clearcoat);
    sum += col * baseFres * (lobeBase * fillBase * horizon * distFade * 1.15 * baseSpecMask * tl.col.w);

    // Dedicated razor-sharp wet-lacquer clearcoat ribbon layer (tight mirror highlight, minimal milky bloom).
    if (clearcoat > 0.01) {
      let albedoLum = dot(albedo, vec3f(0.3, 0.6, 0.1));
      let whiteTame = 1.0 - smoothstep(0.45, 0.90, albedoLum) * 0.36;
      let dCoat = aCoat2 * ndh * ndh + sin2;
      let lobeCoat = (aCoat2 * aCoat2) / max(dCoat * dCoat, 1e-8);
      let fillCoat = clamp(angR / (angR + alphaCoat * 0.28), 0.16, 1.0);
      let dHalo = aHalo2 * ndh * ndh + sin2;
      let lobeHalo = (aHalo2 * aHalo2) / max(dHalo * dHalo, 1e-8);
      let fillHalo = clamp(angR / (angR + alphaCoatHalo * 0.50), 0.05, 1.0);
      let coatEnergy = (lobeCoat * fillCoat * 3.8 + lobeHalo * fillHalo * 0.10) * whiteTame;
      sum += col * (coatFres * clearcoat * coatEnergy * horizon * distFade * tl.col.w);
    }
  }
  // Balanced studio softbox bounce: lifts white/light paint to luminous showroom exposure while keeping obsidian black
  // deep and sculptural with subtle body-contour Fresnel highlights (never flat grey primer OR RGB(0,0,0) void!).
  if (bounceW > 0.01 && tubeLights.header.y > 0.2) {
    let avgTint = bounceCol / bounceW;
    let hemi = 0.26 + 0.74 * clamp(n.y * 0.5 + 0.5, 0.0, 1.0);
    let albedoLum = dot(diffTint, vec3f(0.3, 0.6, 0.1));
    let softboxDiff = mix(0.032, 0.105, smoothstep(0.04, 0.55, albedoLum));
    let rimEdge = (0.012 + 0.075 * pow(1.0 - ndv, 3.2)) * clearcoat;
    sum += (diffTint * softboxDiff * hemi + avgTint * rimEdge) * avgTint * tubeLights.header.y;
  }
  return sum;
}

fn evalTubeGlass(p: vec3f, n: vec3f, rd: vec3f, mirror: f32) -> vec3f {
  return evalTubeReflection(p, n, rd, mirror, 0.013);
}

fn evalTubeReflection(p: vec3f, n: vec3f, rd: vec3f, mirror: f32, alpha: f32) -> vec3f {
  let nTubes = u32(tubeLights.header.x + 0.5);
  if (nTubes == 0u || mirror <= 0.001) { return vec3f(0.0); }
  let rVec = reflect(rd, n);
  let a2 = alpha * alpha;
  let alphaSoft = 0.042;
  let as2 = alphaSoft * alphaSoft;
  var sum = vec3f(0.0);
  var avgTint = vec3f(0.0);
  var avgW = 0.0;
  for (var i = 0u; i < nTubes; i++) {
    let tl = tubeLights.tubes[i];
    if (tl.col.w <= 0.0 || tl.b.w <= 0.0) { continue; }
    let a = tl.a.xyz;
    let b = tl.b.xyz;
    let radius = max(tl.a.w, 0.20);
    avgTint += tl.col.xyz * min(tl.b.w, 4.0);
    avgW += min(tl.b.w, 4.0);
    let ld = b - a;
    let ld2 = max(dot(ld, ld), 1e-4);
    let l0 = a - p;
    let roLd = dot(rVec, ld);
    let roL0 = dot(rVec, l0);
    let l0oLd = dot(l0, ld);
    let s = clamp((roL0 * roLd - l0oLd) / max(ld2 - roLd * roLd, 1e-4), 0.0, 1.0);
    let closest = l0 + ld * s;
    let tRay = max(dot(closest, rVec), 0.0);
    let toRay = tRay * rVec - closest;
    let cLen = length(toRay);
    let rep = closest + toRay * clamp(radius / max(cLen, 1e-4), 0.0, 1.0);
    let repDist = max(length(rep), radius);
    let lv = rep / repDist;
    let horizon = smoothstep(-0.02, 0.08, dot(n, lv)) * smoothstep(0.0, 0.14, dot(rVec, lv));
    if (horizon <= 0.0) { continue; }
    let hv = normalize(lv - rd);
    let ndh = max(dot(n, hv), 0.0);
    let sin2 = max(1.0 - ndh * ndh, 0.0);
    let dGlass = a2 * ndh * ndh + sin2;
    let lobe = (a2 * a2) / max(dGlass * dGlass, 1e-8);
    let dSoft = as2 * ndh * ndh + sin2;
    let lobeSoft = (as2 * as2) / max(dSoft * dSoft, 1e-8);
    let angR = clamp(radius / repDist, 0.004, 0.42);
    let fill = clamp(angR / (angR + alpha * 0.34), 0.14, 1.0);
    let distFade = 1.0 / (1.0 + repDist * repDist * 0.000038);
    sum += tl.col.xyz * (tl.b.w * mirror * (lobe * fill * 1.65 + lobeSoft * 0.06) * horizon * distFade * tl.col.w);
  }
  if (avgW > 0.01 && tubeLights.header.y > 0.2) {
    let skySheen = (avgTint / avgW) * (0.014 + 0.036 * clamp(rVec.y * 0.5 + 0.5, 0.0, 1.0)) * mirror * tubeLights.header.y;
    sum += skySheen;
  }
  return sum;
}

// Analytical Class-A automotive Zebra surfacing dome (active when tubeLights.header.w > 1.2 in zebra-tunnel preset).
fn evalZebraDome(rVec: vec3f, nSpread: f32) -> vec3f {
  let phi = atan2(rVec.y, rVec.z);
  let phase = phi * 14.0 + rVec.x * 1.6;
  let edge = clamp(0.08 + nSpread * 1.8, 0.06, 0.48);
  let band = smoothstep(-edge, edge, sin(phase));
  return mix(vec3f(0.014, 0.016, 0.020), vec3f(1.38, 1.42, 1.48), band);
}

// Smooth feathered rectangular softbox panel evaluator on a 2D plane.
fn softboxRect(uv: vec2f, halfSize: vec2f, feather: f32) -> f32 {
  let d = abs(uv) - halfSize;
  let edge = max(d.x, d.y);
  return 1.0 - smoothstep(-feather * 0.35, feather, edge);
}

// Analytic broad rectangular studio softbox IBL (overhead scrim, left/right flank walls with floor rolloff,
// and front/rear fill panels tinted by the active studio rig). Active when darkBackdrop > 0.15 and not zebra-tunnel.
fn evalStudioSoftboxes(p: vec3f, rVec: vec3f, rough: f32) -> vec3f {
  let dark = tubeLights.header.y;
  if (dark <= 0.15 || tubeLights.header.w > 1.2) { return vec3f(0.0); }
  let nTubes = u32(tubeLights.header.x + 0.5);
  let stage = tubeLights.stage.xyz;

  // Derive directional rig tints directly from the active studio tubes so nfs-white, nfs-neon, and nfs-cyber
  // automatically tint the overhead scrim, left/right flank walls, and front/rear fill panels cleanly.
  var avgCol = vec3f(0.0);
  var avgW = 0.0;
  var leftCol = vec3f(0.0);
  var leftW = 0.0;
  var rightCol = vec3f(0.0);
  var rightW = 0.0;
  var topCol = vec3f(0.0);
  var topW = 0.0;
  for (var i = 0u; i < nTubes; i++) {
    let tl = tubeLights.tubes[i];
    if (tl.col.w <= 0.0 || tl.b.w <= 0.0) { continue; }
    let w = min(tl.b.w, 4.0);
    let mid = (tl.a.xyz + tl.b.xyz) * 0.5 - stage;
    avgCol += tl.col.xyz * w;
    avgW += w;
    if (mid.z < -6.0) { leftCol += tl.col.xyz * w; leftW += w; }
    else if (mid.z > 6.0) { rightCol += tl.col.xyz * w; rightW += w; }
    if (mid.y > 20.0) { topCol += tl.col.xyz * w; topW += w; }
  }
  let baseTint = select(vec3f(0.94, 0.97, 1.0), avgCol / max(avgW, 1e-4), avgW > 0.01);
  let leftTint = select(baseTint, leftCol / max(leftW, 1e-4), leftW > 0.01);
  let rightTint = select(baseTint, rightCol / max(rightW, 1e-4), rightW > 0.01);
  let topTint = select(baseTint, topCol / max(topW, 1e-4), topW > 0.01);

  let lp = p - stage;
  let r = clamp(rough, 0.02, 0.95);
  let feather = mix(3.2, 26.0, r);
  let roughGain = mix(1.0, 0.72, r);
  var col = baseTint * (0.014 + 0.022 * clamp(rVec.y * 0.5 + 0.5, 0.0, 1.0));

  // 1. Large Overhead Studio Softbox Scrim (y = 42.0 = 4.2 m above studio floor)
  if (rVec.y > 0.04) {
    let tTop = (42.0 - lp.y) / rVec.y;
    if (tTop > 0.0 && tTop < 260.0) {
      let hit = lp + rVec * tTop;
      let rect = softboxRect(hit.xz, vec2f(44.0, 30.0), feather);
      let scrimGrad = 0.76 + 0.24 * (1.0 - smoothstep(0.0, 32.0, abs(hit.z)));
      let distAtten = 1.0 / (1.0 + tTop * tTop * 0.000018);
      col += topTint * (rect * scrimGrad * distAtten * 0.48 * roughGain);
    }
  }

  // 2. Left (-Z) & Right (+Z) Broad Studio Flank Light Walls (smooth vertical luminance rolloff toward floor)
  if (abs(rVec.z) > 0.04) {
    let sideSign = select(-1.0, 1.0, rVec.z > 0.0);
    let wallZ = sideSign * 54.0;
    let tSide = (wallZ - lp.z) / rVec.z;
    if (tSide > 0.0 && tSide < 280.0) {
      let hit = lp + rVec * tSide;
      let rect = softboxRect(vec2f(hit.x, hit.y - 21.5), vec2f(52.0, 16.5), feather);
      let floorRolloff = smoothstep(3.5, 16.5, hit.y) * (1.0 - smoothstep(32.0, 44.0, hit.y) * 0.30);
      let offset = (hit.y - 19.0) * 0.095;
      let horizonRibbon = 0.72 + 0.28 * exp(-offset * offset);
      let distAtten = 1.0 / (1.0 + tSide * tSide * 0.000016);
      let wallTint = select(leftTint, rightTint, sideSign > 0.0);
      col += wallTint * (rect * floorRolloff * horizonRibbon * distAtten * 0.44 * roughGain);
    }
  }

  // 3. Front (+X) & Rear (-X) Studio Fill Softboxes (catches rear glass, windshield, tailgate & bumper contours)
  if (abs(rVec.x) > 0.04) {
    let endSign = select(-1.0, 1.0, rVec.x > 0.0);
    let wallX = endSign * 58.0;
    let tEnd = (wallX - lp.x) / rVec.x;
    if (tEnd > 0.0 && tEnd < 280.0) {
      let hit = lp + rVec * tEnd;
      let rect = softboxRect(vec2f(hit.z, hit.y - 20.5), vec2f(38.0, 15.5), feather);
      let floorRolloff = smoothstep(3.5, 16.0, hit.y) * (1.0 - smoothstep(31.0, 42.0, hit.y) * 0.30);
      let distAtten = 1.0 / (1.0 + tEnd * tEnd * 0.000016);
      col += baseTint * (rect * floorRolloff * distAtten * 0.38 * roughGain);
    }
  }

  // Smooth blend with darkBackdrop strength so transitions into/out of darkroom studio stay continuous.
  let mask = smoothstep(0.15, 0.55, dark);
  return col * mask;
}
`

const TUBE_MESH_WGSL = /* wgsl */ `
const NEAR = ${NEAR.toFixed(1)};
const FAR = ${FAR.toFixed(1)};
const SEGMENTS = ${SEGMENTS}u;
const TWO_PI = 6.28318530718;

struct Cam {
  eye: vec3f, tanHalf: f32,
  right: vec3f, aspect: f32,
  up: vec3f, pad0: f32,
  forward: vec3f, pad1: f32,
  jitter: vec2f, hasPrevCam: f32, pad2: f32,
  prevViewProj: mat4x4f,
}
${TUBE_LIGHTS_STRUCT}
@group(0) @binding(0) var<uniform> cam: Cam;
@group(0) @binding(1) var<uniform> tubeLights: TubeLights;

struct Out {
  @builtin(position) pos: vec4f,
  @location(0) col: vec3f,
  @location(1) surfN: vec3f,
  @location(2) seen: vec3f,
  @location(3) along: vec2f, // x: v in 0..1, y: capFrac
  @location(4) curClip: vec4f,
  @location(5) prevClip: vec4f,
}

@vertex fn vs(@builtin(vertex_index) vid: u32, @builtin(instance_index) iid: u32) -> Out {
  var out: Out;
  let tl = tubeLights.tubes[iid];
  if (tl.col.w <= 0.0 || tl.b.w <= 0.0) {
    out.pos = vec4f(2.0, 2.0, 2.0, 1.0);
    return out;
  }
  let a = tl.a.xyz;
  let b = tl.b.xyz;
  let radius = max(tl.a.w, 0.16);
  let axis = b - a;
  let segLen = max(length(axis), 1e-4);
  let dir = axis / segLen;
  let refUp = select(vec3f(0.0, 1.0, 0.0), vec3f(1.0, 0.0, 0.0), abs(dir.y) > 0.92);
  let uBasis = normalize(cross(refUp, dir));
  let vBasis = cross(dir, uBasis);

  let ring = vid >> 1u;
  let endBit = vid & 1u;
  let theta = (f32(ring) / f32(SEGMENTS)) * TWO_PI;
  let radial = uBasis * cos(theta) + vBasis * sin(theta);
  let vCoord = f32(endBit);
  // Close open tube mouths at both ends by tapering extreme end vertices cleanly into dark anodized end-caps!
  let extA = a - dir * (radius * 0.72);
  let extB = b + dir * (radius * 0.72);
  let endShrink = select(1.0, 0.58, vCoord < 0.01 || vCoord > 0.99);
  let worldPos = mix(extA, extB, vCoord) + radial * (radius * endShrink);
  let rel = worldPos - cam.eye;
  let d = dot(rel, cam.forward);
  let clip = vec4f(
    dot(rel, cam.right) / (cam.tanHalf * cam.aspect),
    dot(rel, cam.up) / cam.tanHalf,
    NEAR,
    d,
  );
  out.curClip = clip;
  out.pos = vec4f(clip.x - cam.jitter.x * clip.w, clip.y - cam.jitter.y * clip.w, clip.z, clip.w);
  out.prevClip = select(clip, cam.prevViewProj * vec4f(worldPos, 1.0), cam.hasPrevCam > 0.5);
  out.col = tl.col.xyz * tl.b.w;
  out.surfN = radial;
  out.seen = rel;
  out.along = vec2f(vCoord, min(0.95 / segLen, 0.036));
  return out;
}

fn shadeTube(in: Out) -> vec4f {
  let v = in.along.x;
  let cap = in.along.y;
  let litMask = smoothstep(cap * 0.85, cap * 1.06, v) * smoothstep(cap * 0.85, cap * 1.06, 1.0 - v);
  let collarBand = smoothstep(cap * 0.55, cap * 0.82, min(v, 1.0 - v)) * (1.0 - litMask);
  let viewDir = normalize(-in.seen);
  let rim = clamp(abs(dot(normalize(in.surfN), viewDir)), 0.0, 1.0);
  // Bright white-hot cylindrical diffuser core with saturated colored outer edge (matching real studio LED tubes).
  let core = 0.65 + 0.65 * pow(rim, 0.65);
  let peak = max(in.col.r, max(in.col.g, in.col.b));
  let hue = in.col / max(peak, 1e-4);
  let tubeCol = mix(hue, vec3f(1.0), 0.34 * rim * rim) * (peak * core);
  // Sleek dark anodized black aluminum joint collars (never pale floating grey caps).
  let capCol = vec3f(0.008, 0.009, 0.011) + vec3f(0.038, 0.042, 0.048) * (pow(1.0 - rim, 2.8) + collarBand * 0.45) + in.col * (0.008 + 0.028 * collarBand);
  return vec4f(mix(capCol, tubeCol, litMask), 1.0);
}

struct VelOut { @location(0) colour: vec4f, @location(1) velocity: vec2f }

@fragment fn fs(in: Out) -> @location(0) vec4f {
  return shadeTube(in);
}

@fragment fn fs_vel(in: Out) -> VelOut {
  let col = shadeTube(in);
  if (cam.hasPrevCam < 0.5 || in.curClip.w <= 1e-4 || in.prevClip.w <= 1e-4) {
    return VelOut(col, vec2f(0.0));
  }
  let curNdc = in.curClip.xy / in.curClip.w;
  let prevNdc = in.prevClip.xy / in.prevClip.w;
  let curUV = vec2f(curNdc.x * 0.5 + 0.5, 0.5 - curNdc.y * 0.5);
  let prevUV = vec2f(prevNdc.x * 0.5 + 0.5, 0.5 - prevNdc.y * 0.5);
  return VelOut(col, prevUV - curUV);
}
`

export function createTubeLights(device: GPUDevice, sceneFormat: GPUTextureFormat): TubeLights {
  const buffer = device.createBuffer({
    label: 'tube-lights',
    size: TUBE_LIGHTS_BYTES,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  })
  const camBuffer = device.createBuffer({
    label: 'tube-lights-cam',
    size: CAM_BYTES,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  })
  const data = new Float32Array(TUBE_LIGHTS_BYTES / 4)
  const camData = new Float32Array(CAM_BYTES / 4)
  device.queue.writeBuffer(buffer, 0, data)

  let tubes: TubeLightSpec[] = []
  let activeCount = 0
  let fixturesInScene = false
  let darkBackdrop = 0
  let floorGloss = 0
  let envDim = 0
  let intensityScale = 1.0
  let floorGlossOverride = -1.0
  let stageCenter: [number, number, number] = [0, 256, 0]
  let fadeRadius = 240
  let reflBuffer: GPUBuffer | null = null
  const ensureReflBuffer = (): GPUBuffer => {
    if (!reflBuffer) {
      reflBuffer = device.createBuffer({
        label: 'tube-lights-refl',
        size: TUBE_LIGHTS_BYTES,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
      })
    }
    return reflBuffer
  }
  let dirty0 = false
  let dirty1 = false
  let lastAx0 = NaN
  let lastAy0 = NaN
  let lastAz0 = NaN
  let lastAx1 = NaN
  let lastAy1 = NaN
  let lastAz1 = NaN
  let preparedVel = false

  // Lazy-compiled pipelines so non-workbench sessions pay zero shader compile time!
  let module: GPUShaderModule | null = null
  let bindLayout: GPUBindGroupLayout | null = null
  let bindGroup: GPUBindGroup | null = null
  let pipeColor: GPURenderPipeline | null = null
  let pipeVel: GPURenderPipeline | null = null
  let pipelinesFailed = false

  const ensurePipelines = () => {
    if (pipeColor || pipelinesFailed) return
    try {
      module = device.createShaderModule({ label: 'tube-lights-mesh', code: TUBE_MESH_WGSL })
      bindLayout = device.createBindGroupLayout({
        label: 'tube-lights-bgl',
        entries: [
          { binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: {} },
          { binding: 1, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: {} },
        ],
      })
      const layout = device.createPipelineLayout({ bindGroupLayouts: [bindLayout] })
      bindGroup = device.createBindGroup({
        layout: bindLayout,
        entries: [
          { binding: 0, resource: { buffer: camBuffer } },
          { binding: 1, resource: { buffer } },
        ],
      })
      const makePipe = (vel: boolean) => createRenderPipeline(device, {
        label: vel ? 'tube-lights-vel' : 'tube-lights-color',
        layout,
        vertex: { module: module!, entryPoint: 'vs' },
        fragment: {
          module: module!,
          entryPoint: vel ? 'fs_vel' : 'fs',
          targets: vel ? [{ format: sceneFormat }, { format: VELOCITY_FORMAT }] : [{ format: sceneFormat }],
        },
        primitive: { topology: 'triangle-strip', cullMode: 'none' },
        depthStencil: { format: DEPTH, depthWriteEnabled: true, depthCompare: 'greater' },
      }, { warmPhase: 'first5m', allowSync: true })
      pipeColor = makePipe(false)
      pipeVel = makePipe(true)
    } catch (err) {
      pipelinesFailed = true
      console.warn('tube-lights pipeline init failed:', err)
    }
  }

  const prevEyeRel: [number, number, number] = [0, 0, 0]
  const prevCamWrap = {
    eye: prevEyeRel as readonly [number, number, number],
    forward: [0, 0, 1] as readonly [number, number, number],
    right: [1, 0, 0] as readonly [number, number, number],
    up: [0, 1, 0] as readonly [number, number, number],
    tanHalf: 0.6,
  }

  const upload = (anchorX: number, anchorY: number, anchorZ: number, slot: 0 | 1 = 0) => {
    const effFloorGloss = floorGlossOverride >= 0 ? floorGlossOverride : floorGloss
    const active = activeCount > 0 || darkBackdrop > 0.001 || effFloorGloss > 0.001 || envDim > 0.001
    if (slot === 0) {
      if (!dirty0 && (!active || (anchorX === lastAx0 && anchorY === lastAy0 && anchorZ === lastAz0))) return
      dirty0 = false
      lastAx0 = anchorX
      lastAy0 = anchorY
      lastAz0 = anchorZ
    } else {
      if (!dirty1 && (!active || (anchorX === lastAx1 && anchorY === lastAy1 && anchorZ === lastAz1))) return
      dirty1 = false
      lastAx1 = anchorX
      lastAy1 = anchorY
      lastAz1 = anchorZ
    }
    data.fill(0)
    data[0] = activeCount
    data[1] = darkBackdrop
    data[2] = effFloorGloss
    data[3] = envDim
    data[4] = stageCenter[0] - anchorX
    data[5] = stageCenter[1] - anchorY
    data[6] = stageCenter[2] - anchorZ
    data[7] = fadeRadius
    let dst = 8
    let written = 0
    for (let i = 0; i < tubes.length && written < MAX_TUBE_LIGHTS; i++) {
      const t = tubes[i]
      if (!t.enabled || t.intensity <= 0) continue
      data[dst] = t.a[0] - anchorX
      data[dst + 1] = t.a[1] - anchorY
      data[dst + 2] = t.a[2] - anchorZ
      data[dst + 3] = Math.max(0.15, t.radius)
      data[dst + 4] = t.b[0] - anchorX
      data[dst + 5] = t.b[1] - anchorY
      data[dst + 6] = t.b[2] - anchorZ
      data[dst + 7] = intensityScale === 1.0 ? t.intensity : t.intensity * intensityScale
      data[dst + 8] = t.color[0]
      data[dst + 9] = t.color[1]
      data[dst + 10] = t.color[2]
      data[dst + 11] = 1.0
      dst += 12
      written++
    }
    data[0] = written
    device.queue.writeBuffer(slot === 0 ? buffer : ensureReflBuffer(), 0, data)
  }

  return {
    get buffer() { return buffer },
    bufferFor(slot: 0 | 1) { return slot === 0 ? buffer : ensureReflBuffer() },
    get count() { return activeCount },
    get darkBackdrop() { return darkBackdrop },
    get floorGloss() { return floorGlossOverride >= 0 ? floorGlossOverride : floorGloss },
    get envDim() { return envDim },
    get stageCenter() { return stageCenter },
    get fadeRadius() { return fadeRadius },
    get active() { return !fixturesInScene && (activeCount > 0 || darkBackdrop > 0.001 || (floorGlossOverride >= 0 ? floorGlossOverride : floorGloss) > 0.001 || envDim > 0.001) },
    setKnobOverrides(tubeIntensity: number, glossOverride: number) {
      const nextInt = Number.isFinite(tubeIntensity) ? Math.max(0, tubeIntensity) : 1.0
      const nextGloss = Number.isFinite(glossOverride) ? (glossOverride >= 0 ? Math.max(0, Math.min(1, glossOverride)) : -1.0) : -1.0
      if (nextInt !== intensityScale || nextGloss !== floorGlossOverride) {
        intensityScale = nextInt
        floorGlossOverride = nextGloss
        dirty0 = true
        dirty1 = true
      }
    },
    setConfig(cfg: TubeLightsConfig) {
      fixturesInScene = !!cfg.fixturesInScene
      tubes = cfg.tubes.slice(0, MAX_TUBE_LIGHTS).map((t) => ({
        id: t.id,
        label: t.label,
        ...(t.group ? { group: t.group } : {}),
        a: [t.a[0], t.a[1], t.a[2]],
        b: [t.b[0], t.b[1], t.b[2]],
        radius: t.radius,
        color: [t.color[0], t.color[1], t.color[2]],
        intensity: t.intensity,
        enabled: t.enabled,
      }))
      activeCount = tubes.reduce((n, t) => n + (t.enabled && t.intensity > 0 ? 1 : 0), 0)
      darkBackdrop = Math.max(0, Math.min(1, cfg.darkBackdrop))
      floorGloss = Math.max(0, Math.min(1, cfg.floorGloss))
      envDim = Math.max(0, Math.min(2, cfg.envDim))
      stageCenter = [cfg.stageCenter[0], cfg.stageCenter[1], cfg.stageCenter[2]]
      fadeRadius = Math.max(40, cfg.fadeRadius ?? 240)
      dirty0 = true
      dirty1 = true
    },
    clear() {
      const wasActive = activeCount > 0 || darkBackdrop > 0 || floorGloss > 0 || envDim > 0
      fixturesInScene = false
      tubes = []
      activeCount = 0
      darkBackdrop = 0
      floorGloss = 0
      envDim = 0
      if (wasActive) {
        dirty0 = true
        dirty1 = true
        data.fill(0)
        device.queue.writeBuffer(buffer, 0, data)
        if (reflBuffer) device.queue.writeBuffer(reflBuffer, 0, data)
      }
    },
    upload,
    prepare(size, view, temporal) {
      if (fixturesInScene || activeCount <= 0) return false
      ensurePipelines()
      if (!pipeColor || !bindGroup) return false
      const ex = view.eye[0], ey = view.eye[1], ez = view.eye[2]
      const anchorX = Math.floor(ex / 64) * 64
      const anchorY = Math.floor(ey / 64) * 64
      const anchorZ = Math.floor(ez / 64) * 64
      upload(anchorX, anchorY, anchorZ)
      const aspect = size[0] / Math.max(1, size[1])
      camData[0] = ex - anchorX
      camData[1] = ey - anchorY
      camData[2] = ez - anchorZ
      camData[3] = view.tanHalf
      camData[4] = view.right[0]
      camData[5] = view.right[1]
      camData[6] = view.right[2]
      camData[7] = aspect
      camData[8] = view.up[0]
      camData[9] = view.up[1]
      camData[10] = view.up[2]
      camData[11] = 0
      camData[12] = view.forward[0]
      camData[13] = view.forward[1]
      camData[14] = view.forward[2]
      camData[15] = 0
      camData[16] = temporal?.ndcJitter[0] ?? 0
      camData[17] = temporal?.ndcJitter[1] ?? 0
      const prevView = temporal?.prevView ?? null
      camData[18] = prevView ? 1 : 0
      camData[19] = 0
      if (prevView) {
        prevEyeRel[0] = prevView.eye[0] - anchorX
        prevEyeRel[1] = prevView.eye[1] - anchorY
        prevEyeRel[2] = prevView.eye[2] - anchorZ
        prevCamWrap.forward = prevView.forward
        prevCamWrap.right = prevView.right
        prevCamWrap.up = prevView.up
        prevCamWrap.tanHalf = prevView.tanHalf
        const vp = viewProjection(prevCamWrap, temporal!.prevAspect, NEAR, FAR)
        camData.set(vp, 20)
      } else {
        camData.fill(0, 20, 36)
      }
      device.queue.writeBuffer(camBuffer, 0, camData)
      preparedVel = !!temporal?.writeVelocity
      return true
    },
    record(pass) {
      if (activeCount <= 0 || !bindGroup) return
      const pipe = preparedVel ? pipeVel : pipeColor
      if (!pipe) return
      pass.setPipeline(pipe)
      pass.setBindGroup(0, bindGroup)
      pass.draw(VERTS_PER_TUBE, activeCount)
    },
    destroy() {
      buffer.destroy()
      reflBuffer?.destroy()
      reflBuffer = null
      camBuffer.destroy()
    },
  }
}
