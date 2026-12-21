// The shared GPU side of the street's mesh cars (#961, #1141, #2239): the lit and glass WGSL, the per-car record layout,
// bind group layouts, pipelines by target, depth-only shadow casters and the door helpers. The sculpted VLOD1 runtime
// (sculpted-car-runtime.ts, sculpted-view.ts), the street pass (husk-street.ts), the PBR compose and the workbench
// material preview build on it. The HSK1 pack loader, its decode worker and the podium's HSK1 view were retired in
// #2239: sculpted cars are the only street mesh cars.
import { CAR_REC_STRUCT_WGSL, CAR_REC_WORDS, LIT_INSTANCED_SHADER_WGSL, LIT_WORDS } from './oracle-glb.ts'
import { CRASH_SHADING_WGSL } from './crash-field.ts'
import { createHuskMaterialDefaults, HUSK_ENV_STRUCT_WGSL, VEHICLE_NEAR_FADE_END, VEHICLE_NEAR_FADE_START, type HuskEnvProbe, type HuskSkySh } from './husk-materials.ts'
import { GLOBALS, LIGHT, SUNLIT, VELOCITY_FORMAT, VIS_NORMAL_FORMAT } from './march.ts'
import { DYN_SHADOW_STRUCTS_WGSL, NIGHT_SURFACE_WGSL, SKY_IRRADIANCE_WGSL } from './march-shade-wgsl.ts'
import { LOCAL_LIGHTS_STRUCT, localLightsEval } from './lights.ts'
import type { DriverDoor } from './car-entry.ts'
import { HUSK_ANIM_DOOR_FL, HUSK_ANIM_DOOR_FR, huskDoorModelMatrix, huskOpenDoors, huskVisibleRanges, type HuskDoorPose, type HuskPartRange } from './husk-car.ts'
import { ENV_PROBE_LOBE_WGSL } from './vehicle-pbr-interior.ts'
import { DEPTH } from '../probe/gpu.ts'
import { createNormalOctGpu, type NormalOctMeta } from './normal-oct.ts'
import { createRenderPipeline, createRenderPipelineAsync } from './pipeline-registry.ts'

export const VERTEX_FLOATS = 9

interface PartMeta {
  name: string
  kind: 'paint' | 'badge' | 'cabin' | 'glass'
  vertexCount: number
  indexCount: number
  triangles: number
  colour: string | null
  /** Its normal map's section: `<part>.normalOct` with `normalMap` (#976), or a legacy pack's 8-bit RGB PNG `<part>.normal`. */
  normal: string | null
  normalMap?: NormalOctMeta | null
  /** Its mask map (the retired HSK1 packer, #961): R glass, G head lamp, B tail lamp, A reflector stored inverted. */
  mask?: string | null
  /** Optional PBR material map (#961): linear RGBA8 (R paintMask, G rough, B metal, A coat). */
  material?: string | null
  /** Set when the mask and the material's paint channel are distances to part outlines (#2004); absent: hard texels. */
  edges?: 'distance'
  frame: boolean
  tint: number[] | null
  ranges?: readonly [number, number, number, number][]
  /** Optional animation sub-ranges `[part, pane, anim, firstIndex, indexCount]` (`anim`: 0 body, 1 doorFL, 2 doorFR). */
  animRanges?: readonly [number, number, number, number, number][]
}
interface WheelMeta { name: string; axle: 'front' | 'rear'; centre: [number, number, number]; radius: number; width: number }
/** Each side's head and tail lamp centre (fine cells, left then right), from the mask map; null without one. */
export interface HuskLamps { head: ([number, number, number] | null)[] | null; tail: ([number, number, number] | null)[] | null }
/** HSK1 v3 panel/pane bindings (#1150): lists panes and their numeric window zones (`0..3`) plus the record's body grid. */
export interface HuskBindingsMeta { body?: readonly number[]; panes?: readonly { id: number; zone: number | string; zoneName?: string }[] }
/** Driver/hinged door metadata emitted when the cabin GLB node carries `extras.entry` (#1409). */
export interface HuskDoorMeta { hinge: readonly [number, number, number]; aperture?: readonly [number, number, number, number, number, number] }
export interface HuskDoorsMeta { fl?: HuskDoorMeta; fr?: HuskDoorMeta }
/** One level of the pack (the retired HSK1 packer's `HUSK_LEVELS`): its parts' counts; sections `<part>.L<n>.*` (level 0: `<part>.*`). A version 1 pack has none. */
export interface HuskLevelMeta { level: number; triangles: number; parts: { name: string; kind: PartMeta['kind']; vertexCount: number; indexCount: number; triangles: number; frame: boolean; ranges?: readonly [number, number, number, number][]; animRanges?: readonly [number, number, number, number, number][] }[] }
export interface HuskHeader { parts: PartMeta[]; wheels: WheelMeta[]; lengthMm: number; wheelId?: string | null; lamps?: HuskLamps; exhaustTips?: readonly (readonly [number, number, number])[]; levels?: HuskLevelMeta[]; bindings?: HuskBindingsMeta; doors?: HuskDoorsMeta }

/**
 * The world's light on the mesh car (#948), group 1: the march's globals and sun maps for the world's shadow on each
 * pixel, and the local lights (street lamps, shop fronts, other cars' lamps) the road and the voxel pieces take. The
 * rules are the engine's own (march.ts \`sunlit\`, lights.ts \`evalLocalLights\`), read with the same arguments
 * pieces.ts gives them. Both take the point in the march's frame, cells from its anchor (\`Math.floor(eye / 64) * 64\`,
 * march.ts): the frame \`in.world\` is already in, because the pass measures from the same anchor. Never the absolute
 * point: off the sun maps \`sunlit\` says -1 (read as lit) and off the light grid no lamp reaches it (#948).
 */
export const HUSK_WORLD_WGSL = /* wgsl */ `
${GLOBALS}
${LOCAL_LIGHTS_STRUCT}
${HUSK_ENV_STRUCT_WGSL}
@group(1) @binding(0) var<uniform> g: Globals;
@group(1) @binding(1) var sunMap: texture_2d_array<f32>;
@group(1) @binding(2) var<uniform> localLights: LocalLights;
@group(1) @binding(3) var envProbeTex: texture_cube<f32>;
@group(1) @binding(4) var envProbeSampler: sampler;
@group(1) @binding(5) var<uniform> skySh: array<vec4f, 9>;
@group(1) @binding(6) var<uniform> huskEnv: HuskEnv;
@group(1) @binding(7) var sceneColorTex: texture_2d<f32>;
@group(1) @binding(8) var sceneColorSampler: sampler;
${SUNLIT}
${LIGHT}
${SKY_IRRADIANCE_WGSL}
${NIGHT_SURFACE_WGSL}
${localLightsEval()}
${ENV_PROBE_LOBE_WGSL}
// In the world's shadow where the sun's maps say so; where they cannot say, in the sun (as pieces.ts reads them).
fn litSunSeen(p: vec3f, n: vec3f) -> f32 {
  let sunny = sunlit(p, n, 0u);
  return select(1.0, sunny, sunny >= 0.0);
}
// The light from all about the point besides the sun, as every voxel surface takes it (march.ts \`ambientLight\`): the
// sky by how far the face looks up, the street's bounce, the shaded face's room light and the night's fill. Not the
// overlay's flat \`u.ambient\` (the sky's fill alone): a door took a fifth of the voxel car's light at night (#948).
fn litAmbient(n: vec3f, v: vec3f, direct: f32, l: vec3f, fallback: vec3f) -> vec3f {
  return ambientLight(n, max(dot(n, v), 0.001), l, direct).irrad;
}
fn litLocal(p: vec3f, n: vec3f, rd: vec3f, albedo: vec3f, rough: f32, coat: f32) -> vec3f {
  if (localLights.info.x == 0u) { return vec3f(0.0); }
  return evalLocalLights(p, n, rd, albedo, rough, coat, 0.0);
}
// The part's mask map (#961, the retired HSK1 packer), alpha stored inverted; a part without one binds a texel of nothing.
// R carries a smooth anti-aliased glass edge ramp centred at 0.5 (lampmask.py): sharpen by screen-space derivative so
// close-up glass/paint seams stay crisp and sub-texel smooth without a blurry dark fringe or texel stair-stepping.
// Clamping fw <= 0.49 keeps [0.5 - fw, 0.5 + fw] inside [0.01, 0.99], so legacy hard 0/255 masks never widen past
// their raw bilinear transition (close up they sharpen; at distance they pass through unchanged).
@group(0) @binding(6) var maskTex: texture_2d<f32>;
// x is 1 when this part's mask and material maps are distances to part outlines (#2004, the pack's \`edges\`): every
// channel of the mask and the paint border are then smoothed by the pixel's own footprint. A pack with hard texels
// draws as it always did: only glass is sharpened and paint is cut at .5.
@group(0) @binding(14) var<uniform> partEdges: vec4f;
fn litEdge(m: vec4f) -> vec4f {
  let fw = clamp(fwidth(m) * 0.65, vec4f(0.015), vec4f(0.49));
  return smoothstep(vec4f(0.5) - fw, vec4f(0.5) + fw, m);
}
fn litMask(uv: vec2f) -> vec4f {
  let m = textureSample(maskTex, albedoSampler, uv);
  let e = litEdge(m);
  let v = select(vec4f(e.r, m.gba), e, partEdges.x > 0.5);
  return vec4f(v.rgb, 1.0 - v.a);
}
// Per-part PBR material map (#961, bound per draw in group 0 next to mask): R paintMask, G roughness, B metallic, A coat.
@group(0) @binding(8) var materialTex: texture_2d<f32>;
fn litMaterial(uv: vec2f) -> vec4f {
  let m = textureSample(materialTex, albedoSampler, uv);
  let e = litEdge(m);
  return vec4f(select(m.r, e.r, partEdges.x > 0.5), m.gba);
}
// Paint ends where a part begins. Two distance maps agree on that edge, so the smaller coverage is the paint's.
fn litPaintMask(paint: f32, parts: f32) -> f32 { return select(paint * (1.0 - parts), min(paint, 1.0 - parts), partEdges.x > 0.5); }
fn litPaintCoverage(paintMask: f32) -> f32 { return select(smoothstep(0.5, 0.65, paintMask), paintMask, partEdges.x > 0.5); }
// Street environment probe + L2 sky SH + chassis/specular AO (mirrors hero-mesh.ts:2934-2990).
// At night (g.day < 0.35), tighten diffuse ambient wash and keep low-mip Fresnel clearcoat sharp for dark-core lacquer drama (#2096).
fn litNightWeight() -> f32 {
  let t = clamp(1.0 - g.day / 0.35, 0.0, 1.0);
  return t * t;
}
fn litEnv(n: vec3f, v: vec3f, r: vec3f, l: vec3f, solar: vec3f, amb: vec3f, rough: f32, coatR: f32, localY: f32) -> LitEnvResult {
  let nv = clamp(dot(n, v), 0.001, 1.0);
  let nightW = litNightWeight();
  let graz = pow(1.0 - nv, 2.4);
  let hasProbe = huskEnv.probe.x > 0.01;
  let skyBlend = clamp(huskEnv.sky.y, 0.0, 1.0);
  let skyExposure = huskEnv.sky.x * 0.45;
  let up = vec3f(0.0, 1.0, 0.0);
  let hemi = n.y * 0.5 + 0.5;
  var skyUp = amb;
  var skyDiffuse = amb * hemi;
  if (skyBlend > 0.0) {
    skyUp = mix(amb, evalSkyIrradianceSH(up) * (skyExposure / PI), skyBlend);
    skyDiffuse = mix(skyDiffuse, evalSkyIrradianceSH(n) * (skyExposure / PI), skyBlend);
  }
  let chassisVisibility = huskChassisVisibility(localY, hasProbe);
  let rawSpecAO = huskSpecularOcclusion(nv, chassisVisibility, rough);
  let rawCoatAO = huskSpecularOcclusion(nv, chassisVisibility, coatR);
  let specAO = select(rawSpecAO, mix(0.50, 1.0, rawSpecAO), hasProbe);
  let coatAO = select(rawCoatAO, mix(0.68, 1.0, rawCoatAO), hasProbe);
  let ground = 0.058 * (skyUp + solar * max(l.y, 0.0) / PI);
  let building = 0.18 * (skyUp * 0.50 + solar * (0.35 + 0.20 * length(l.xz)) / PI);
  let hemiFill = skyDiffuse + ground * (1.0 - hemi) + building * (1.0 - abs(n.y)) * 0.40;
  var fill = mix(amb, hemiFill, skyBlend);
  var reflectedSky = ground;
  var reflectedCoat = ground;
  if (r.y >= 0.0) {
    let horizonBounce = mix(ground, building, smoothstep(0.0, 0.12, r.y));
    let skyVisibility = smoothstep(0.18, 0.85, r.y) * chassisVisibility;
    let hemispherical = mix(horizonBounce, skyUp, chassisVisibility);
    let skyTop = skyUp * 1.4;
    reflectedSky = mix(horizonBounce, mix(skyTop, hemispherical, envProbeBlur(rough)), skyVisibility);
    reflectedCoat = mix(horizonBounce, mix(skyTop, hemispherical, envProbeBlur(coatR)), skyVisibility);
  }
  if (hasProbe) {
    let probeWeight = clamp(huskEnv.probe.x, 0.0, 1.0);
    let maxMip = huskEnv.probe.y;
    let probeExpo = huskEnv.probe.z;
    let baseMip = envProbeMip(rough, maxMip);
    // At night the coat is read as if it were smoother, not some mips up: the same streak on every probe size.
    let coatMip = envProbeMip(coatR * mix(1.0, 0.55, nightW), maxMip);
    let probeBase = textureSampleLevel(envProbeTex, envProbeSampler, r, baseMip).rgb * probeExpo;
    let probeCoat = textureSampleLevel(envProbeTex, envProbeSampler, r, coatMip).rgb * probeExpo;
    let probeDiff = textureSampleLevel(envProbeTex, envProbeSampler, n, maxMip).rgb * probeExpo;
    reflectedSky = mix(reflectedSky, probeBase, probeWeight);
    reflectedCoat = mix(reflectedCoat, probeCoat, probeWeight);
    fill = mix(fill, probeDiff * 0.65 + fill * 0.35, probeWeight * 0.45);
  }
  let nightFillScale = mix(1.0, 0.54 + 0.14 * max(n.y, 0.0), nightW);
  let nightCoatBoost = mix(1.0, 1.40 + 0.55 * graz, nightW);
  fill *= mix(0.72, 1.0, chassisVisibility) * nightFillScale;
  reflectedSky *= mix(1.0, 1.12 + 0.22 * graz, nightW);
  reflectedCoat *= nightCoatBoost;
  let coatAOOut = mix(coatAO, max(coatAO, 0.82), nightW * 0.55);
  return LitEnvResult(fill, reflectedSky, reflectedCoat, specAO, coatAOOut);
}
// Retro-reflection on mask.a reflectors under nearby headlights / view-aligned lights (shared retroReturn).
fn litRetro(p: vec3f, n: vec3f, rd: vec3f, baseCol: vec3f, reflMask: f32) -> vec3f {
  if (reflMask <= 0.01) { return vec3f(0.0); }
  let tint = max(baseCol, vec3f(0.45, 0.04, 0.02));
  var sum = vec3f(0.0);
  if (localLights.info.x > 0u) {
    let masks = localLightMask(p);
    if ((masks.x | masks.y) != 0u) {
      for (var word = 0u; word < 2u; word++) {
        var mask = select(masks.x, masks.y, word == 1u);
        let baseIdx = word * 32u;
        while (mask != 0u) {
          let bit = countTrailingZeros(mask);
          mask &= mask - 1u;
          let l = localLights.items[baseIdx + bit];
          let toL = l.posRange.xyz - p;
          let d2 = dot(toL, toL);
          let norm2 = d2 * l.posRange.w;
          if (norm2 >= 1.0) { continue; }
          let L = toL * inverseSqrt(max(d2, 4.0));
          let ret = retroReturn(L, rd, n);
          if (ret <= 0.0005) { continue; }
          var spot = 1.0;
          if (l.dirCone.w > -1.5) {
            let cosA = dot(-L, l.dirCone.xyz);
            if (cosA <= l.dirCone.w) { continue; }
            let uSpot = clamp((cosA - l.dirCone.w) * l.colSpot.w, 0.0, 1.0);
            let cone = uSpot * uSpot * (3.0 - 2.0 * uSpot);
            spot = mix(cone, cone * (0.38 + 0.62 * cone * cone), l.shape.y);
          }
          let win = 1.0 - norm2 * norm2;
          let att = (win * win) / (1.0 + d2 * l.shape.x);
          sum += l.colSpot.rgb * (att * spot * ret);
        }
      }
    }
  }
  let sunRet = retroReturn(u.sun.xyz, rd, n) * u.sun.w * litSunSeen(p, n);
  sum += u.sunColour.rgb * (sunRet * 0.35);
  return tint * sum * (reflMask * 4.5);
}
// Coarse 10 cm carved occupancy texture (y-z-x stored as [w, d, h]; 1x1x1 dummy on intact/crumpled cars, never read by solid entry points, #1141, #1146).
@group(0) @binding(9) var occTex: texture_3d<u32>;
fn litSampleOcc(cell: vec3i, dim: vec3i) -> u32 {
  if (any(cell < vec3i(0)) || any(cell >= dim)) { return 0u; }
  return textureLoad(occTex, cell.xzy, 0).r;
}
fn litFaceRimMask(v: u32) -> u32 {
  return select(0u, v >> 2u, (v & 3u) == 2u);
}
fn litOccRimAt(q: vec3f, cell: vec3i, occVal: u32, dim: vec3i) -> vec4f {
  let f = clamp(q - vec3f(cell), vec3f(0.0), vec3f(1.0));
  let mask = litFaceRimMask(occVal);
  if (mask != 0u) {
    let dNX = select(2.0, f.x, (mask & 1u) != 0u);
    let dPX = select(2.0, 1.0 - f.x, (mask & 2u) != 0u);
    let dNY = select(2.0, f.y, (mask & 4u) != 0u);
    let dPY = select(2.0, 1.0 - f.y, (mask & 8u) != 0u);
    let dNZ = select(2.0, f.z, (mask & 16u) != 0u);
    let dPZ = select(2.0, 1.0 - f.z, (mask & 32u) != 0u);
    let dX = min(dNX, dPX);
    let dY = min(dNY, dPY);
    let dZ = min(dNZ, dPZ);
    var d = min(min(dX, dY), dZ);
    let cVec = max(vec3f(0.5) - vec3f(dX, dY, dZ), vec3f(0.0));
    let cLen = length(cVec);
    if (cLen > 0.0001) { d = 0.5 - cLen; }
    var hDir = vec3f(0.0);
    if ((mask & 1u) != 0u) { hDir.x -= 1.0 / (dNX + 0.08); }
    if ((mask & 2u) != 0u) { hDir.x += 1.0 / (dPX + 0.08); }
    if ((mask & 4u) != 0u) { hDir.y -= 1.0 / (dNY + 0.08); }
    if ((mask & 8u) != 0u) { hDir.y += 1.0 / (dPY + 0.08); }
    if ((mask & 16u) != 0u) { hDir.z -= 1.0 / (dNZ + 0.08); }
    if ((mask & 32u) != 0u) { hDir.z += 1.0 / (dPZ + 0.08); }
    let hLen = length(hDir);
    return vec4f(select(vec3f(0.0, 1.0, 0.0), hDir / max(hLen, 1e-5), hLen > 1e-5), d);
  }
  let fx0 = f.x; let fx1 = 1.0 - f.x;
  let fy0 = f.y; let fy1 = 1.0 - f.y;
  let fz0 = f.z; let fz1 = 1.0 - f.z;
  let mNX = litFaceRimMask(litSampleOcc(cell + vec3i(-1, 0, 0), dim));
  let mPX = litFaceRimMask(litSampleOcc(cell + vec3i( 1, 0, 0), dim));
  let mNY = litFaceRimMask(litSampleOcc(cell + vec3i( 0,-1, 0), dim));
  let mPY = litFaceRimMask(litSampleOcc(cell + vec3i( 0, 1, 0), dim));
  let mNZ = litFaceRimMask(litSampleOcc(cell + vec3i( 0, 0,-1), dim));
  let mPZ = litFaceRimMask(litSampleOcc(cell + vec3i( 0, 0, 1), dim));
  var dBest = 2.0;
  var hDir = vec3f(0.0);
  if (((mNX & 4u) | (mNY & 1u)) != 0u) { let d = length(vec2f(fx0, fy0)); if (d < dBest) { dBest = d; hDir = vec3f(-fx0, -fy0, 0.0); } }
  if (((mPX & 4u) | (mNY & 2u)) != 0u) { let d = length(vec2f(fx1, fy0)); if (d < dBest) { dBest = d; hDir = vec3f( fx1, -fy0, 0.0); } }
  if (((mNX & 8u) | (mPY & 1u)) != 0u) { let d = length(vec2f(fx0, fy1)); if (d < dBest) { dBest = d; hDir = vec3f(-fx0,  fy1, 0.0); } }
  if (((mPX & 8u) | (mPY & 2u)) != 0u) { let d = length(vec2f(fx1, fy1)); if (d < dBest) { dBest = d; hDir = vec3f( fx1,  fy1, 0.0); } }
  if (((mNX & 16u) | (mNZ & 1u)) != 0u) { let d = length(vec2f(fx0, fz0)); if (d < dBest) { dBest = d; hDir = vec3f(-fx0, 0.0, -fz0); } }
  if (((mPX & 16u) | (mNZ & 2u)) != 0u) { let d = length(vec2f(fx1, fz0)); if (d < dBest) { dBest = d; hDir = vec3f( fx1, 0.0, -fz0); } }
  if (((mNX & 32u) | (mPZ & 1u)) != 0u) { let d = length(vec2f(fx0, fz1)); if (d < dBest) { dBest = d; hDir = vec3f(-fx0, 0.0,  fz1); } }
  if (((mPX & 32u) | (mPZ & 2u)) != 0u) { let d = length(vec2f(fx1, fz1)); if (d < dBest) { dBest = d; hDir = vec3f( fx1, 0.0,  fz1); } }
  if (((mNY & 16u) | (mNZ & 4u)) != 0u) { let d = length(vec2f(fy0, fz0)); if (d < dBest) { dBest = d; hDir = vec3f(0.0, -fy0, -fz0); } }
  if (((mPY & 16u) | (mNZ & 8u)) != 0u) { let d = length(vec2f(fy1, fz0)); if (d < dBest) { dBest = d; hDir = vec3f(0.0,  fy1, -fz0); } }
  if (((mNY & 32u) | (mPZ & 4u)) != 0u) { let d = length(vec2f(fy0, fz1)); if (d < dBest) { dBest = d; hDir = vec3f(0.0, -fy0,  fz1); } }
  if (((mPY & 32u) | (mPZ & 8u)) != 0u) { let d = length(vec2f(fy1, fz1)); if (d < dBest) { dBest = d; hDir = vec3f(0.0,  fy1,  fz1); } }
  if (dBest > 1.5 && (occVal & 3u) == 3u) {
    let diagMask = occVal >> 2u;
    if (diagMask != 0u) {
      let hasX = (diagMask & 3u) != 0u;
      let hasY = (diagMask & 12u) != 0u;
      let hasZ = (diagMask & 48u) != 0u;
      let dNX = select(2.0, fx0, (diagMask & 1u) != 0u);
      let dPX = select(2.0, fx1, (diagMask & 2u) != 0u);
      let dNY = select(2.0, fy0, (diagMask & 4u) != 0u);
      let dPY = select(2.0, fy1, (diagMask & 8u) != 0u);
      let dNZ = select(2.0, fz0, (diagMask & 16u) != 0u);
      let dPZ = select(2.0, fz1, (diagMask & 32u) != 0u);
      let vx = select(0.0, select(dPX, -dNX, dNX <= dPX), hasX);
      let vy = select(0.0, select(dPY, -dNY, dNY <= dPY), hasY);
      let vz = select(0.0, select(dPZ, -dNZ, dNZ <= dPZ), hasZ);
      let dv = vec3f(vx, vy, vz);
      let dl = length(dv);
      if (dl < dBest) { dBest = dl; hDir = dv; }
    }
  }
  let hLen = length(hDir);
  return vec4f(select(vec3f(0.0, 1.0, 0.0), hDir / max(hLen, 1e-5), hLen > 1e-5), dBest);
}
fn litOccRimDist(restPos: vec3f, n: vec3f, inst: u32, status: u32) -> vec4f {
  let dim = vec3i(textureDimensions(occTex)).xzy;
  let oo = carOccOrigin(inst);
  var q = restPos * oo.w - oo.xyz;
  var c = vec3i(floor(q));
  if (litSampleOcc(c, dim) == 0u) {
    q = q - n * 0.25;
    c = vec3i(floor(q));
  }
  return litOccRimAt(q, c, status, dim);
}
fn litOccStatus(restPos: vec3f, n: vec3f, inst: u32) -> u32 {
  if (carHasOcc(inst) < 0.5) { return 1u; }
  // Texture dimensions are [w, d, h] (x, z, y) matching y-z-x upload layout.
  let dim = vec3i(textureDimensions(occTex)).xzy;
  let oo = carOccOrigin(inst);
  let q = restPos * oo.w - oo.xyz;
  let c0 = vec3i(floor(q));
  var hitV = litSampleOcc(c0, dim);
  var hitQ = q;
  var hitC = c0;
  if (hitV == 0u) {
    let q1 = q - n * 0.25;
    let c1 = vec3i(floor(q1));
    if (any(c1 != c0)) {
      hitV = litSampleOcc(c1, dim);
      hitQ = q1;
      hitC = c1;
    }
  }
  if (hitV == 0u) { return 0u; }
  if ((hitV & 3u) == 2u && (hitV >> 2u) != 0u) {
    let rim = litOccRimAt(hitQ, hitC, hitV, dim);
    let rip = (deformNoise(restPos * 1.15) - 0.5) * 0.06 + (deformNoise(restPos * 2.8) - 0.5) * 0.03;
    if (rim.w + rip < 0.0) { return 0u; }
  }
  return hitV;
}
`

/** What group 1 binds: march globals, sun maps, local lights, optional envProbe cubemap, sky SH, and read-only scene-color snapshot (#2181). */
export interface HuskWorld {
  globals: GPUBuffer
  sunMap: GPUTextureView
  localLights: GPUBuffer
  envProbe?: HuskEnvProbe | null
  skySh?: HuskSkySh | null
  /** Read-only opaque scene-color snapshot for vehicle glass screen-space refraction (#2181; 1×1 fallback when disabled). */
  sceneColorTex?: GPUTextureView | null
  /** Linear clamp-to-edge sampler for `sceneColorTex` (#2181). */
  sceneColorSampler?: GPUSampler | null
  /** True when `sceneColorTex` holds the current frame's copied opaque scene color (tier >= `med`, #2181). */
  sceneColorEnabled?: boolean
  /** Active viewport UV scale `[size / allocSize]` into grow-only `sceneColorTex` (default `[1, 1]`, #2181). */
  sceneColorUvScale?: readonly [number, number] | null
  /** Half-texel-inset max UV `[(size - 0.5) / allocSize]` preventing linear bleed past the active viewport (#2181). */
  sceneColorUvClamp?: readonly [number, number] | null
}

export const GLASS_WGSL = /* wgsl */ `
// Glass (#961, #1141): a dark tint (the pane's 1x1 colour texture, alpha its cover) over Fresnel reflections of the same
// studio the paint's coat reflects. Premultiplied: what shows through is the cabin, at (1 - alpha).
fn shadeGlass(in: LitV, front: bool) -> vec4f {
  if (ROLE_DEBUG) { return vec4f(0.08, 0.65, 0.76, 1.0); }
  var n = normalize(in.worldNormal) * select(-1.0, 1.0, front);
  let dmg = carDamage(in.instIdx);
  let motion = carSurface(in.instIdx);
  let fw = max(length(dpdx(in.restPos)),length(dpdy(in.restPos)));
  let v = normalize(u.eye.xyz - in.world);
  var bead = 0.0;
  var crackAmt = 0.0;
  if (dmg.z > .01 || (motion.w > .001 && fw < .5)) {
    let model = carWorld(in.instIdx);
    let panelN = (vec4f(n,0) * model).xyz;
    let panel = panelUV(in.restPos,panelN);
    var slope = vec2f(0);
    if (dmg.z > .01) {
      crackAmt = deformGlass(dmg.z,max(in.wheelScuff.y,dmg.z),in.restPos * .25);
      slope = fractureSlope(panel,crackAmt);
    }
    if (motion.w > .001 && fw < .5) {
      let drop = rainSlope(panel,fw,motion.y,motion.w);
      slope += wetPaneSlope(drop,dot(n,v));
      bead = beadRim(drop);
    }
    n = panelTilt(n,panelN,model,slope);
  }
  let nv = max(dot(n, v), 0.001);
  let fres = schlickF(nv, vec3f(0.04)).r;
  let r = reflect(-v, n);
  let gloss = clamp(0.05 + crackAmt * 0.48, 0.05, 0.85);
  let studio = 1.0 - min(tubeLights.header.w, 1.0) * 0.90;
  let l = u.sun.xyz;
  let nl = max(dot(n, l), 0.0) * litSunSeen(in.world, n);
  let amb = litAmbient(n, v, nl, l, u.ambient.rgb) * knobs.lighting0.z * studio;
  let solar = u.sunColour.rgb * u.sun.w * knobs.lighting0.y * PI * studio;
  var sky = amb * knobs.lamps0.w * studio;
  if (tubeLights.header.w > 1.2) {
    sky = evalZebraDome(r, gloss * gloss) * knobs.lamps0.w;
  } else if (tubeLights.header.y > 0.15) {
    sky += evalStudioSoftboxes(in.world, r, gloss) * knobs.lamps0.w * knobs.lighting0.w;
  } else if (studio > 0.11) {
    let envHit = litEnv(n, v, r, l, solar, amb, gloss, gloss, in.localPos.y);
    sky = envHit.skyCoat * envHit.coatAO * knobs.lamps0.w * studio;
  }
  let h0 = v + l;
  let h = h0 * inverseSqrt(max(dot(h0, h0), 1e-12));
  let sunSpec = schlickF(max(dot(v, h), 0.0), vec3f(0.04)) * ggxSpec(gloss, nv, nl, clamp(dot(n, h), 0.0, 1.0)) * nl * solar;
  let tubes = evalTubeGlass(in.world, n, -v, fres) * knobs.lighting0.w;
  let exposure = u.ambient.w * knobs.lighting0.x;
  var tint = resolveGlassTint(in.instIdx, textureSample(albedoTex, albedoSampler, vec2f(0.5)));
  tint = vec4f(mix(tint.rgb, vec3f(0.84, 0.88, 0.92), crackAmt * 0.88), clamp(tint.a + crackAmt * 0.55, 0.0, 1.0));
  let a = clamp(tint.a + (1.0 - tint.a) * fres, 0.0, 1.0);
  let body = (tint.rgb * (amb + solar * nl / PI) + litLocal(in.world, n, -v, tint.rgb, gloss, 1.0)) * exposure;
  let refl = (sky * fres + amb * bead + tubes + sunSpec) * knobs.paint1.y * exposure;
  return vec4f(body * a + refl, a);
}
@fragment fn fs_glass_solid(in: LitV, @builtin(front_facing) front: bool) -> @location(0) vec4f {
  return shadeGlass(in, front);
}
@fragment fn fs_glass(in: LitV, @builtin(front_facing) front: bool) -> @location(0) vec4f {
  if (litCarveStatus(in) == 0u || cameraNearDitherDiscard(in.position.xy, length(in.world - u.eye.xyz), ${VEHICLE_NEAR_FADE_END.toFixed(1)}, ${VEHICLE_NEAR_FADE_START.toFixed(1)})) { discard; }
  return shadeGlass(in, front);
}`

/**
 * Depth-only instanced HSK1 LOD2/L3 directional shadow caster shader (#1141).
 * Intact, crumpled, and panel-detached cars run on vertex-only `vs_shadow_solid` (zero fragment stage);
 * only actively cleaved or non-planar carved cars bind `vs_shadow_carved` + `fs_shadow_carved`.
 */
export const HUSK_SHADOW_WGSL = /* wgsl */ `
${DYN_SHADOW_STRUCTS_WGSL}
${CRASH_SHADING_WGSL}
${CAR_REC_STRUCT_WGSL}

struct HuskShadowCascade {
  offset: vec3f,
  index: u32,
}

@group(0) @binding(0) var<uniform> dynShadow: DynShadowUniforms;
@group(0) @binding(1) var<uniform> cascadeSel: HuskShadowCascade;

@group(1) @binding(0) var<storage, read> cars: array<CarRec>;
@group(1) @binding(1) var occTex: texture_3d<u32>;
@group(1) @binding(2) var crashGrid: texture_3d<f32>;
@group(1) @binding(3) var crashSampler: sampler;

fn huskCrashActive(inst: u32) -> bool {
  return cars[inst].crashInfo.y > 0.5 && textureDimensions(crashGrid).x > 1u;
}
fn huskCrashAt(q: vec3f, texel: f32) -> vec4f {
  let dim = vec3f(textureDimensions(crashGrid));
  return textureSampleLevel(crashGrid, crashSampler, q / (dim * texel), 0.0);
}
fn huskShadowMovePos(pos: vec3f, inst: u32) -> vec3f {
  if (huskCrashActive(inst)) {
    let boxOff = cars[inst].boxOffset;
    return pos + huskCrashAt(pos + boxOff.xyz, cars[inst].crashInfo.x).xyz;
  }
  return pos;
}

fn huskShadowProject(localWorldPos: vec3f) -> vec4f {
  let c = dynShadow.cascades[cascadeSel.index];
  let rel = localWorldPos + cascadeSel.offset;
  let ndcX = dot(rel, c.axisUTexel.xyz) * c.originInvR.w;
  let ndcY = dot(rel, c.axisVInvDepth.xyz) * c.originInvR.w;
  let depth = max((c.axisSDepthHalf.w - dot(rel, c.axisSDepthHalf.xyz)) * c.axisVInvDepth.w, 0.0);
  return vec4f(ndcX, ndcY, depth, 1.0);
}

@vertex fn vs_shadow_solid(
  @location(0) pos: vec3f,
  @builtin(instance_index) inst: u32,
) -> @builtin(position) vec4f {
  let p = huskShadowMovePos(pos, inst);
  let worldPos = (cars[inst].world * vec4f(p, 1.0)).xyz;
  return huskShadowProject(worldPos);
}

struct HuskShadowCarvedV {
  @builtin(position) position: vec4f,
  @location(0) restPos: vec3f,
  @location(1) restNormal: vec3f,
  @location(2) @interpolate(flat) instIdx: u32,
}

@vertex fn vs_shadow_carved(
  @location(0) pos: vec3f,
  @location(1) normal: vec3f,
  @builtin(instance_index) inst: u32,
) -> HuskShadowCarvedV {
  let boxOff = cars[inst].boxOffset;
  let restPos = pos + boxOff.xyz;
  let p = huskShadowMovePos(pos, inst);
  let worldPos = (cars[inst].world * vec4f(p, 1.0)).xyz;
  return HuskShadowCarvedV(huskShadowProject(worldPos), restPos, normal, inst);
}

fn huskShadowRimD(q: vec3f, cell: vec3i, mask: u32) -> f32 {
  let f = clamp(q - vec3f(cell), vec3f(0.0), vec3f(1.0));
  let dNX = select(2.0, f.x, (mask & 1u) != 0u);
  let dPX = select(2.0, 1.0 - f.x, (mask & 2u) != 0u);
  let dNY = select(2.0, f.y, (mask & 4u) != 0u);
  let dPY = select(2.0, 1.0 - f.y, (mask & 8u) != 0u);
  let dNZ = select(2.0, f.z, (mask & 16u) != 0u);
  let dPZ = select(2.0, 1.0 - f.z, (mask & 32u) != 0u);
  let dX = min(dNX, dPX);
  let dY = min(dNY, dPY);
  let dZ = min(dNZ, dPZ);
  var d = min(min(dX, dY), dZ);
  let cVec = max(vec3f(0.5) - vec3f(dX, dY, dZ), vec3f(0.0));
  let cLen = length(cVec);
  if (cLen > 0.0001) { d = 0.5 - cLen; }
  return d;
}

@fragment fn fs_shadow_carved(in: HuskShadowCarvedV) {
  let planeCount = u32(cars[in.instIdx].damage.w + 0.5);
  for (var k = 0u; k < planeCount; k++) {
    if (dot(cars[in.instIdx].planes[k], vec4f(in.restPos, 1.0)) < -0.0001) { discard; }
  }
  if (cars[in.instIdx].lamps.w > 0.5) {
    let dim = vec3i(textureDimensions(occTex)).xzy;
    let oo = cars[in.instIdx].occOrigin;
    let q = in.restPos * oo.w - oo.xyz;
    let c0 = vec3i(floor(q));
    var hitV = 0u;
    var hitQ = q;
    var hitC = c0;
    if (all(c0 >= vec3i(0)) && all(c0 < dim)) {
      hitV = textureLoad(occTex, c0.xzy, 0).r;
    }
    if (hitV == 0u) {
      let n = normalize(in.restNormal);
      let q1 = q - n * 0.25;
      let c1 = vec3i(floor(q1));
      if (any(c1 != c0) && all(c1 >= vec3i(0)) && all(c1 < dim)) {
        hitV = textureLoad(occTex, c1.xzy, 0).r;
        hitQ = q1;
        hitC = c1;
      }
    }
    if (hitV == 0u) { discard; }
    if ((hitV & 3u) == 2u && (hitV >> 2u) != 0u) {
      let dRim = huskShadowRimD(hitQ, hitC, hitV >> 2u);
      let rip = (deformNoise(in.restPos * 1.15) - 0.5) * 0.06 + (deformNoise(in.restPos * 2.8) - 0.5) * 0.03;
      if (dRim + rip < 0.0) { discard; }
    }
  }
}
`

/** A drawn pack's GPU side: its buffers, textures and one draw per texture set, with a bind group per slot. */
export interface HuskTextureSet { colour: GPUTextureView; normal: GPUTextureView; mask: GPUTextureView; material: GPUTextureView; /** The part's maps are distances to outlines (#2004). */ edges?: boolean; /** Bumped when a view is replaced by a fuller one, so a bind group over it is made again. */ version: number }
/** `set` is shared by every level that draws the part the same way, so a bind group is made once for it. */
export interface HuskDraw { glass: boolean; firstIndex: number; indexCount: number; set: HuskTextureSet; tint?: readonly number[] | null; ranges?: readonly HuskPartRange[]; doorMask?: number; groups: [GPUBindGroup | null, GPUBindGroup | null]; groupVersion: [number, number] }
export interface HuskLevelRange { readonly level: number; readonly baseVertex: number; readonly vertexCount: number; readonly firstIndex: number; readonly indexCount: number }
export interface HuskLevelGpu { level: number; triangles: number; draws: HuskDraw[]; doorMask?: number }
/** `draws` are level 0's (the workbench view draws only it); `levels` hold every level's; `paintRefLum` is the outside albedo's mean linear luminance for recolouring. */
export interface HuskLoaded {
  driverDoor?: DriverDoor
  passengerDoor?: DriverDoor
  vertex: GPUBuffer; frame: GPUBuffer; index: GPUBuffer; textures: GPUTexture[]; draws: HuskDraw[]; levels: HuskLevelGpu[]; levelRanges: readonly HuskLevelRange[]; header: HuskHeader; paintRefLum: number
  /** Stops uploads still under way (frees their staging textures); `destroy` calls it. */
  cancel?: () => void
}
/** What the sculpted car views share: the lit shader, its layouts, its pipelines by target, and shadow casters. */
export function createHuskGpu(device: GPUDevice) {
  const sampler = device.createSampler({ magFilter: 'linear', minFilter: 'linear', mipmapFilter: 'linear', maxAnisotropy: 16, addressModeU: 'repeat', addressModeV: 'repeat' })
  const bindLayout = device.createBindGroupLayout({
    label: 'husk-bgl',
    entries: [
      { binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
      { binding: 1, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
      { binding: 2, visibility: GPUShaderStage.FRAGMENT, sampler: { type: 'filtering' } },
      { binding: 3, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
      { binding: 4, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
      { binding: 5, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
      { binding: 6, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
      // One record per car (world, last frame's world, lamps, paint, finish, damage, planes, deform): read by `instance_index`.
      { binding: 7, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: 'read-only-storage' } },
      // Per-part PBR material map (R paintMask, G roughness, B metallic, A clearcoatWeight); 1x1 fallback when absent.
      { binding: 8, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
      // Coarse 10 cm carved occupancy texture (1x1x1 dummy for intact/crumpled Early-Z draws; per-car crop only when carved, #1141).
      { binding: 9, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'uint', viewDimension: '3d' } },
      // 10 cm Rust/Wasm crash displacement grid (1x1x1 dummy for intact draws; per-car grid when crumpled, #1147).
      { binding: 10, visibility: GPUShaderStage.VERTEX, texture: { sampleType: 'float', viewDimension: '3d' } },
      { binding: 11, visibility: GPUShaderStage.VERTEX, sampler: { type: 'filtering' } },
      // GPU-driven culling visible car/material indirection (`vec2u(carIdx, matIdx)`) and storage material table (#1495).
      { binding: 12, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: 'read-only-storage', hasDynamicOffset: true } },
      { binding: 13, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'read-only-storage' } },
      // How the drawn part's maps carry their edges (#2004): `partEdges[0]` or `[1]`, chosen by its texture set.
      { binding: 14, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
    ],
  })
  const worldLayout = device.createBindGroupLayout({
    label: 'husk-world-bgl',
    entries: [
      { binding: 0, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
      { binding: 1, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'unfilterable-float', viewDimension: '2d-array' } },
      { binding: 2, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
      { binding: 3, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float', viewDimension: 'cube' } },
      { binding: 4, visibility: GPUShaderStage.FRAGMENT, sampler: { type: 'filtering' } },
      { binding: 5, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
      { binding: 6, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
      { binding: 7, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float', viewDimension: '2d' } },
      { binding: 8, visibility: GPUShaderStage.FRAGMENT, sampler: { type: 'filtering' } },
    ],
  })
  const layout = device.createPipelineLayout({ label: 'husk-layout', bindGroupLayouts: [bindLayout, worldLayout] })
  const module = device.createShaderModule({ label: 'husk-lit', code: LIT_INSTANCED_SHADER_WGSL + HUSK_WORLD_WGSL + GLASS_WGSL })
  const matDefaults = createHuskMaterialDefaults(device)
  // Group 1, made again only when a bound buffer, cubemap, or scene-color snapshot view changes (resize, preset).
  let world: {
    globals: GPUBuffer
    sunMap: GPUTextureView
    localLights: GPUBuffer
    envTex: GPUTextureView
    envSamp: GPUSampler
    skySh: GPUBuffer
    sceneColorTex: GPUTextureView
    sceneColorSamp: GPUSampler
    group: GPUBindGroup
  } | null = null
  const worldGroup = (w: HuskWorld) => {
    const sceneColorEnabled = Boolean(w.sceneColorEnabled && w.sceneColorTex)
    matDefaults.writeEnv(w.envProbe, w.skySh, sceneColorEnabled, w.sceneColorUvScale, w.sceneColorUvClamp)
    const envTex = w.envProbe?.texture ?? matDefaults.dummyEnvProbeView
    const envSamp = w.envProbe?.sampler ?? matDefaults.dummyEnvSampler
    const skySh = w.skySh?.shBuffer ?? matDefaults.dummySkySh
    const sceneColorTex = w.sceneColorTex ?? matDefaults.dummySceneColorView
    const sceneColorSamp = w.sceneColorSampler ?? matDefaults.dummySceneColorSampler
    if (!world || world.globals !== w.globals || world.sunMap !== w.sunMap || world.localLights !== w.localLights
      || world.envTex !== envTex || world.envSamp !== envSamp || world.skySh !== skySh
      || world.sceneColorTex !== sceneColorTex || world.sceneColorSamp !== sceneColorSamp) {
      world = {
        globals: w.globals, sunMap: w.sunMap, localLights: w.localLights, envTex, envSamp, skySh, sceneColorTex, sceneColorSamp,
        group: device.createBindGroup({ label: 'husk-world-bg', layout: worldLayout, entries: [
          { binding: 0, resource: { buffer: w.globals } }, { binding: 1, resource: w.sunMap }, { binding: 2, resource: { buffer: w.localLights } },
          { binding: 3, resource: envTex }, { binding: 4, resource: envSamp }, { binding: 5, resource: { buffer: skySh } },
          { binding: 6, resource: { buffer: matDefaults.envUniform } },
          { binding: 7, resource: sceneColorTex }, { binding: 8, resource: sceneColorSamp },
        ] }),
      }
    }
    return world.group
  }
  const vertex: GPUVertexState = {
    module, entryPoint: 'vs_nm',
    buffers: [
      { arrayStride: VERTEX_FLOATS * 4, attributes: [
        { shaderLocation: 0, offset: 0, format: 'float32x3' }, { shaderLocation: 1, offset: 12, format: 'float32x3' },
        { shaderLocation: 2, offset: 24, format: 'float32x2' }, { shaderLocation: 3, offset: 32, format: 'float32' },
      ] },
      { arrayStride: 36, attributes: [
        { shaderLocation: 4, offset: 0, format: 'float32x3' }, { shaderLocation: 5, offset: 12, format: 'float32x3' },
        { shaderLocation: 6, offset: 24, format: 'float32x3' },
      ] },
    ],
  }
  const primitive: GPUPrimitiveState = { topology: 'triangle-list', frontFace: 'ccw', cullMode: 'none' }
  const pipelines = new Map<string, GPURenderPipeline>()
  const pendingPipelines = new Map<string, Promise<GPURenderPipeline>>()
  let gpuDestroyed = false
  const describe = (kind: 'lit' | 'lit-solid' | 'glass' | 'glass-solid' | 'aux' | 'aux-carved', fmt: GPUTextureFormat, vel: boolean, role = false, indirect = false): GPURenderPipelineDescriptor => {
    const blend: GPUBlendState = { color: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha' }, alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha' } }
    const isAux = kind === 'aux' || kind === 'aux-carved'
    const isGlass = kind === 'glass' || kind === 'glass-solid'
    const isLit = kind === 'lit' || kind === 'lit-solid'
    const targets: GPUColorTargetState[] = isAux ? [{ format: VIS_NORMAL_FORMAT }]
      : isGlass ? [{ format: fmt, blend }, ...(vel ? [{ format: VELOCITY_FORMAT, writeMask: 0 }] : [])]
        : [{ format: fmt }, ...(vel ? [{ format: VELOCITY_FORMAT }] : [])]
    const entryPoint = kind === 'aux' ? 'fs_aux'
      : kind === 'aux-carved' ? 'fs_aux_carved'
        : kind === 'glass-solid' ? 'fs_glass_solid'
          : kind === 'glass' ? 'fs_glass'
            : kind === 'lit-solid' ? (vel ? 'fs_lit_vel_solid' : 'fs_lit_solid')
              : (vel ? 'fs_lit_vel' : 'fs_lit')
    const fragConstants: Record<string, number> = {}
    if ((isLit || isGlass) && role) fragConstants.ROLE_DEBUG = 1
    if (indirect) fragConstants.USE_INDIRECT_IDS = 1
    const hasFragConstants = Object.keys(fragConstants).length > 0
    return {
      layout,
      vertex: indirect ? { ...vertex, constants: { USE_INDIRECT_IDS: 1 } } : vertex,
      primitive,
      fragment: { module, entryPoint, targets, ...(hasFragConstants ? { constants: fragConstants } : {}) },
      depthStencil: { format: DEPTH, depthWriteEnabled: isLit, depthCompare: isAux ? 'greater-equal' : 'greater' },
    }
  }
  const pipelineFor = (kind: Parameters<typeof describe>[0], fmt: GPUTextureFormat, vel: boolean, role = false, indirect = false) => {
    const key = `${kind}:${fmt}:${vel ? 1 : 0}:${role ? 1 : 0}:${indirect ? 1 : 0}`
    let p = pipelines.get(key)
    if (p) return p
    p = createRenderPipeline(device, { ...describe(kind, fmt, vel, role, indirect), label: `husk-${key}` }, { warmPhase: 'first5m', allowSync: true })
    pipelines.set(key, p)
    return p
  }
  const warmPipelineFor = (kind: Parameters<typeof describe>[0], fmt: GPUTextureFormat, vel: boolean, role = false, indirect = false): Promise<GPURenderPipeline> => {
    const key = `${kind}:${fmt}:${vel ? 1 : 0}:${role ? 1 : 0}:${indirect ? 1 : 0}`
    const existing = pipelines.get(key)
    if (existing) return Promise.resolve(existing)
    const inflight = pendingPipelines.get(key)
    if (inflight) return inflight
    if (typeof (device as Partial<GPUDevice>).createRenderPipelineAsync !== 'function') {
      return Promise.resolve(pipelineFor(kind, fmt, vel, role, indirect))
    }
    const promise = createRenderPipelineAsync(
      device,
      { ...describe(kind, fmt, vel, role, indirect), label: `husk-${key}` },
      { warmPhase: 'first5m' },
    ).then((p) => {
      if (!gpuDestroyed && !pipelines.has(key)) pipelines.set(key, p)
      return pipelines.get(key) ?? p
    }).finally(() => {
      if (pendingPipelines.get(key) === promise) pendingPipelines.delete(key)
    })
    pendingPipelines.set(key, promise)
    return promise
  }

  const dummyVisibleIds = device.createBuffer({ label: 'husk-dummy-vis-ids', size: 16, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST })
  device.queue.writeBuffer(dummyVisibleIds, 0, new Uint32Array(4))
  const dummyMaterials = device.createBuffer({ label: 'husk-dummy-materials', size: 32, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST })
  device.queue.writeBuffer(dummyMaterials, 0, new Float32Array([0, 0, 0, 0, 1, 1, 1, 0]))
  // `partEdges` for hard texels and for distance maps (#2004); a bind group takes the one its texture set asks for.
  const partEdges = [0, 1].map((x) => {
    const b = device.createBuffer({ label: `husk-part-edges-${x}`, size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
    device.queue.writeBuffer(b, 0, new Float32Array([x, 0, 0, 0]))
    return b
  })

  const dummyOcc = device.createTexture({ label: 'husk-dummy-occ', size: [1, 1, 1], dimension: '3d', format: 'r8uint', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST })
  device.queue.writeTexture({ texture: dummyOcc }, new Uint8Array([1]), { bytesPerRow: 1, rowsPerImage: 1 }, [1, 1, 1])
  const dummyOccView = dummyOcc.createView({ dimension: '3d' })
  const dummyCrash = device.createTexture({ label: 'husk-dummy-crash', size: [1, 1, 1], dimension: '3d', format: 'rgba16float', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST })
  device.queue.writeTexture({ texture: dummyCrash }, new Uint16Array(4), { bytesPerRow: 8, rowsPerImage: 1 }, [1, 1, 1])
  const dummyCrashView = dummyCrash.createView({ dimension: '3d' })
  const crashSampler = device.createSampler({ magFilter: 'linear', minFilter: 'linear', addressModeU: 'clamp-to-edge', addressModeV: 'clamp-to-edge', addressModeW: 'clamp-to-edge' })

  // Normal maps are octahedral rg16float (#976, page/normal-oct.ts); the flat one is (u, v) = (0, 0).
  const normalGpu = createNormalOctGpu(device)
  const flatView = normalGpu.flat('husk-flat-normal').createView()
  // No mask: nothing is glass or lamp (alpha is stored inverted, so 255 is no reflector).
  const noMask = device.createTexture({ label: 'husk-no-mask', size: [1, 1], format: 'rgba8unorm', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST })
  device.queue.writeTexture({ texture: noMask }, new Uint8Array([0, 0, 0, 255]), { bytesPerRow: 4 }, [1, 1])
  const noMaskView = noMask.createView()

  // Lazily created depth-only shadow pipelines & cascade bindings for street LOD2/L3 shadow casters (#1141).
  interface HuskShadowBase {
    readonly cascadeLayout: GPUBindGroupLayout
    readonly modelLayout: GPUBindGroupLayout
    readonly shadowLayout: GPUPipelineLayout
    readonly shadowModule: GPUShaderModule
    readonly shadowVertexBufs: GPUVertexBufferLayout[]
    readonly depthStencil: GPUDepthStencilState
    readonly selBufs: readonly [GPUBuffer, GPUBuffer]
  }
  let shadowBase: HuskShadowBase | null = null
  let shadowGen = 0
  let shadowSolidPipe: GPURenderPipeline | null = null
  let shadowCarvedPipe: GPURenderPipeline | null = null
  let shadowSolidPending: Promise<GPURenderPipeline> | null = null
  let shadowCarvedPending: Promise<GPURenderPipeline> | null = null
  let shadowCascadeCache: { uniform: GPUBuffer; groups: readonly [GPUBindGroup, GPUBindGroup] } | null = null
  const shadowSelData = new Float32Array(4)
  const shadowSelU32 = new Uint32Array(shadowSelData.buffer)
  function ensureShadowBase(): HuskShadowBase {
    if (shadowBase) return shadowBase
    const cascadeLayout = device.createBindGroupLayout({
      label: 'husk-shadow-cascade-bgl',
      entries: [
        { binding: 0, visibility: GPUShaderStage.VERTEX, buffer: { type: 'uniform' } },
        { binding: 1, visibility: GPUShaderStage.VERTEX, buffer: { type: 'uniform', minBindingSize: 16 } },
      ],
    })
    const modelLayout = device.createBindGroupLayout({
      label: 'husk-shadow-model-bgl',
      entries: [
        { binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: 'read-only-storage' } },
        { binding: 1, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'uint', viewDimension: '3d' } },
        { binding: 2, visibility: GPUShaderStage.VERTEX, texture: { sampleType: 'float', viewDimension: '3d' } },
        { binding: 3, visibility: GPUShaderStage.VERTEX, sampler: { type: 'filtering' } },
      ],
    })
    const shadowLayout = device.createPipelineLayout({ label: 'husk-shadow-layout', bindGroupLayouts: [cascadeLayout, modelLayout] })
    const shadowModule = device.createShaderModule({ label: 'husk-shadow', code: HUSK_SHADOW_WGSL })
    const shadowVertexBufs: GPUVertexBufferLayout[] = [{
      arrayStride: VERTEX_FLOATS * 4,
      attributes: [
        { shaderLocation: 0, offset: 0, format: 'float32x3' },
        { shaderLocation: 1, offset: 12, format: 'float32x3' },
      ],
    }]
    const depthStencil: GPUDepthStencilState = {
      format: 'depth32float',
      depthWriteEnabled: true,
      depthCompare: 'less',
      depthBias: 1,
      depthBiasSlopeScale: 1.5,
    }
    const selBufs: readonly [GPUBuffer, GPUBuffer] = [
      device.createBuffer({ label: 'husk-shadow-sel-0', size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST }),
      device.createBuffer({ label: 'husk-shadow-sel-1', size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST }),
    ]
    shadowBase = { cascadeLayout, modelLayout, shadowLayout, shadowModule, shadowVertexBufs, depthStencil, selBufs }
    return shadowBase
  }
  const describeShadowPipeline = (kind: 'solid' | 'carved', base: HuskShadowBase): GPURenderPipelineDescriptor => (
    kind === 'solid'
      ? {
          label: 'husk-shadow-solid',
          layout: base.shadowLayout,
          vertex: { module: base.shadowModule, entryPoint: 'vs_shadow_solid', buffers: base.shadowVertexBufs },
          primitive: { topology: 'triangle-list', frontFace: 'ccw', cullMode: 'none' },
          depthStencil: base.depthStencil,
        }
      : {
          label: 'husk-shadow-carved',
          layout: base.shadowLayout,
          vertex: { module: base.shadowModule, entryPoint: 'vs_shadow_carved', buffers: base.shadowVertexBufs },
          fragment: { module: base.shadowModule, entryPoint: 'fs_shadow_carved', targets: [] },
          primitive: { topology: 'triangle-list', frontFace: 'ccw', cullMode: 'none' },
          depthStencil: base.depthStencil,
        }
  )
  const shadowPipelineIfReady = (kind: 'solid' | 'carved'): GPURenderPipeline | null => {
    const ready = kind === 'solid' ? shadowSolidPipe : shadowCarvedPipe
    if (ready) return ready
    void warmShadowPipelineFor(kind).catch(() => {})
    return null
  }
  const shadowPipelineFor = (kind: 'solid' | 'carved') => {
    const base = ensureShadowBase()
    if (kind === 'solid') {
      if (!shadowSolidPipe) shadowSolidPipe = createRenderPipeline(device, describeShadowPipeline('solid', base), { warmPhase: 'first5m', allowSync: true })
      return shadowSolidPipe
    }
    if (!shadowCarvedPipe) shadowCarvedPipe = createRenderPipeline(device, describeShadowPipeline('carved', base), { warmPhase: 'first5m', allowSync: true })
    return shadowCarvedPipe
  }
  const warmShadowPipelineFor = (kind: 'solid' | 'carved'): Promise<GPURenderPipeline> => {
    const existing = kind === 'solid' ? shadowSolidPipe : shadowCarvedPipe
    if (existing) return Promise.resolve(existing)
    const pending = kind === 'solid' ? shadowSolidPending : shadowCarvedPending
    if (pending) return pending
    if (typeof (device as Partial<GPUDevice>).createRenderPipelineAsync !== 'function') {
      return Promise.resolve(shadowPipelineFor(kind))
    }
    const base = ensureShadowBase()
    const gen = shadowGen
    const promise = createRenderPipelineAsync(device, describeShadowPipeline(kind, base), { warmPhase: 'first5m' }).then((p) => {
      if (gen === shadowGen) {
        if (kind === 'solid') {
          if (!shadowSolidPipe) shadowSolidPipe = p
          return shadowSolidPipe
        }
        if (!shadowCarvedPipe) shadowCarvedPipe = p
        return shadowCarvedPipe
      }
      return p
    }).finally(() => {
      if (gen === shadowGen) {
        if (kind === 'solid' && shadowSolidPending === promise) shadowSolidPending = null
        else if (kind === 'carved' && shadowCarvedPending === promise) shadowCarvedPending = null
      }
    })
    if (kind === 'solid') shadowSolidPending = promise
    else shadowCarvedPending = promise
    return promise
  }
  const shadowCascadeGroups = (uniformBuffer: GPUBuffer) => {
    const sg = ensureShadowBase()
    if (shadowCascadeCache && shadowCascadeCache.uniform === uniformBuffer) return shadowCascadeCache.groups
    const groups: readonly [GPUBindGroup, GPUBindGroup] = [0, 1].map((c) => device.createBindGroup({
      label: `husk-shadow-cascade-${c}`,
      layout: sg.cascadeLayout,
      entries: [
        { binding: 0, resource: { buffer: uniformBuffer } },
        { binding: 1, resource: { buffer: sg.selBufs[c] } },
      ],
    })) as unknown as readonly [GPUBindGroup, GPUBindGroup]
    shadowCascadeCache = { uniform: uniformBuffer, groups }
    return groups
  }
  const writeShadowCascadeSel = (cascade: 0 | 1, ox: number, oy: number, oz: number) => {
    const sg = ensureShadowBase()
    shadowSelData[0] = ox
    shadowSelData[1] = oy
    shadowSelData[2] = oz
    shadowSelU32[3] = cascade
    device.queue.writeBuffer(sg.selBufs[cascade], 0, shadowSelData)
  }
  const shadowModelGroup = (carsBuf: GPUBuffer, occView?: GPUTextureView | null, crashView?: GPUTextureView | null) => {
    const sg = ensureShadowBase()
    return device.createBindGroup({
      label: 'husk-shadow-model-bg',
      layout: sg.modelLayout,
      entries: [
        { binding: 0, resource: { buffer: carsBuf } },
        { binding: 1, resource: occView ?? dummyOccView },
        { binding: 2, resource: crashView ?? dummyCrashView },
        { binding: 3, resource: crashSampler },
      ],
    })
  }
  const destroyShadow = () => {
    gpuDestroyed = true
    shadowGen++
    pendingPipelines.clear()
    if (shadowBase) {
      shadowBase.selBufs[0].destroy()
      shadowBase.selBufs[1].destroy()
      shadowBase = null
    }
    shadowSolidPipe = null
    shadowCarvedPipe = null
    shadowSolidPending = null
    shadowCarvedPending = null
    shadowCascadeCache = null
    dummyVisibleIds.destroy()
    dummyMaterials.destroy()
    for (const b of partEdges) b.destroy()
  }

  const destroy = (l: HuskLoaded) => {
    l.cancel?.()
    l.vertex.destroy(); l.frame.destroy(); l.index.destroy(); for (const t of l.textures) t.destroy()
  }
  /**
   * Exercises already-compiled `lit-solid`, `glass-solid`, `lit` (carved), and `glass` (carved) pipelines
   * for `format` (both `vel=1` and `vel=0` when compiled) on a hidden warmup target with zero persistent state (#1658, #1924).
   */
  const warmDrawPipelines = (
    encoder: GPUCommandEncoder,
    ctx: {
      readonly colorView: GPUTextureView
      readonly velocityView: GPUTextureView
      readonly depthView: GPUTextureView
      readonly deferDestroy: (resource: { destroy(): void }) => void
    },
    world: HuskWorld,
    format: GPUTextureFormat,
    tubeLights: GPUBuffer,
    knobs: GPUBuffer,
  ): boolean => {
    if (gpuDestroyed) return false
    const velPipes: GPURenderPipeline[] = []
    const colPipes: GPURenderPipeline[] = []
    for (const indirect of [0, 1] as const) {
      for (const kind of ['lit-solid', 'glass-solid', 'lit', 'glass'] as const) {
        const pv = pipelines.get(`${kind}:${format}:1:0:${indirect}`)
        if (pv) velPipes.push(pv)
        const pc = pipelines.get(`${kind}:${format}:0:0:${indirect}`)
        if (pc) colPipes.push(pc)
      }
    }
    if (velPipes.length === 0 && colPipes.length === 0) return false
    const uniformBuf = device.createBuffer({ label: 'warmup-husk-u', size: LIT_WORDS * 4, usage: GPUBufferUsage.UNIFORM })
    const carBuf = device.createBuffer({ label: 'warmup-husk-car', size: CAR_REC_WORDS * 4, usage: GPUBufferUsage.STORAGE })
    const vbo0 = device.createBuffer({ label: 'warmup-husk-v0', size: 3 * VERTEX_FLOATS * 4, usage: GPUBufferUsage.VERTEX })
    const vbo1 = device.createBuffer({ label: 'warmup-husk-v1', size: 3 * 36, usage: GPUBufferUsage.VERTEX })
    const ibo = device.createBuffer({ label: 'warmup-husk-i', size: 12, usage: GPUBufferUsage.INDEX | GPUBufferUsage.COPY_DST })
    device.queue.writeBuffer(ibo, 0, new Uint32Array([0, 1, 2]))
    ctx.deferDestroy(uniformBuf)
    ctx.deferDestroy(carBuf)
    ctx.deferDestroy(vbo0)
    ctx.deferDestroy(vbo1)
    ctx.deferDestroy(ibo)
    const bg0 = device.createBindGroup({
      label: 'warmup-husk-bg0',
      layout: bindLayout,
      entries: [
        { binding: 0, resource: { buffer: uniformBuf } },
        { binding: 1, resource: noMaskView },
        { binding: 2, resource: sampler },
        { binding: 3, resource: { buffer: tubeLights } },
        { binding: 4, resource: { buffer: knobs } },
        { binding: 5, resource: flatView },
        { binding: 6, resource: noMaskView },
        { binding: 7, resource: { buffer: carBuf } },
        { binding: 8, resource: matDefaults.defaultMatView },
        { binding: 9, resource: dummyOccView },
        { binding: 10, resource: dummyCrashView },
        { binding: 11, resource: crashSampler },
        { binding: 12, resource: { buffer: dummyVisibleIds } },
        { binding: 13, resource: { buffer: dummyMaterials } },
        { binding: 14, resource: { buffer: partEdges[0]! } },
      ],
    })
    const bg1 = worldGroup(world)
    const drawBatch = (label: string, batch: readonly GPURenderPipeline[], colorAttachments: GPURenderPassColorAttachment[]) => {
      const pass = encoder.beginRenderPass({
        label,
        colorAttachments,
        depthStencilAttachment: { view: ctx.depthView, depthLoadOp: 'load', depthStoreOp: 'store' },
      })
      pass.setBindGroup(0, bg0, [0])
      pass.setBindGroup(1, bg1)
      pass.setVertexBuffer(0, vbo0)
      pass.setVertexBuffer(1, vbo1)
      pass.setIndexBuffer(ibo, 'uint32')
      for (let i = 0; i < batch.length; i++) {
        pass.setPipeline(batch[i])
        pass.drawIndexed(3)
      }
      pass.end()
    }
    if (velPipes.length > 0) {
      drawBatch('warmup-husk-vel', velPipes, [
        { view: ctx.colorView, loadOp: 'load', storeOp: 'store' },
        { view: ctx.velocityView, loadOp: 'load', storeOp: 'store' },
      ])
    }
    if (colPipes.length > 0) {
      drawBatch('warmup-husk-col', colPipes, [{ view: ctx.colorView, loadOp: 'load', storeOp: 'store' }])
    }
    return true
  }

  return {
    sampler, bindLayout, worldLayout, worldGroup, describe, pipelineFor, warmPipelineFor, warmDrawPipelines, pipelines, destroy,
    defaultMatView: matDefaults.defaultMatView, flatView, noMaskView, dummyOccView, dummyCrashView, crashSampler,
    dummyVisibleIds, dummyMaterials, partEdges,
    shadowPipelineFor, shadowPipelineIfReady, warmShadowPipelineFor, shadowCascadeGroups, writeShadowCascadeSel, shadowModelGroup, destroyShadow,
  }
}

/** Slots are consecutive after the body, left before right. Only a swung panel with
 * both a hinge and geometry at this level takes a slot. */
export function movingHuskDoors(loaded: HuskLoaded, level: number, car: HuskDoorPose): number {
  const open = huskOpenDoors(car)
  if (!open) return 0
  const hinges = loaded.header.doors
  const available = (hinges?.fl ? HUSK_ANIM_DOOR_FL : 0) | (hinges?.fr ? HUSK_ANIM_DOOR_FR : 0)
  return open & available & (loaded.levels.find(l => l.level === level)?.doorMask ?? 0)
}

/** The colour, velocity, workbench and shadow passes use identical pivots and slot order. */
export function writeHuskDoors(recs: Float32Array, body: number, mask: number, meta: HuskDoorsMeta,
  car: HuskDoorPose, prevLeft: number, prevRight: number) {
  const from = body * CAR_REC_WORDS
  let offset = from
  for (let group = HUSK_ANIM_DOOR_FL; group <= HUSK_ANIM_DOOR_FR; group++) {
    if (!(mask & group)) continue
    const left = group === HUSK_ANIM_DOOR_FL
    const hinge = (left ? meta.fl : meta.fr)!.hinge
    offset += CAR_REC_WORDS
    recs.copyWithin(offset, from, from + CAR_REC_WORDS)
    const world = recs.subarray(offset, offset + 16)
    const prev = recs.subarray(offset + 16, offset + 32)
    huskDoorModelMatrix(world, world, hinge, left ? (car.doorFL ?? 0) : -(car.doorFR ?? 0))
    huskDoorModelMatrix(prev, prev, hinge, left ? prevLeft : -prevRight)
  }
}

export function drawHuskRanges(pass: Pick<GPURenderPassEncoder, 'drawIndexed'>, d: Pick<HuskDraw, 'doorMask' | 'ranges' | 'firstIndex' | 'indexCount'>,
  body: number, doors: number, parts: number, glass: number, scratch: { firstIndex: number; indexCount: number }[]): number {
  const moving = doors & (d.doorMask ?? 0)
  if (!d.ranges?.length || (!moving && parts === 0xffffffff && !glass)) {
    pass.drawIndexed(d.indexCount, 1, d.firstIndex, 0, body)
    return 1
  }
  let draws = 0, slot = body
  for (let group = 0; group <= HUSK_ANIM_DOOR_FR; group++) {
    if (group && !(doors & group)) continue
    if (!group || (moving & group)) {
      const spans = huskVisibleRanges(d.ranges, parts, glass, scratch, group, moving)
      for (const span of spans) pass.drawIndexed(span.indexCount, 1, span.firstIndex, 0, slot)
      draws += spans.length
    }
    slot++
  }
  return draws
}
