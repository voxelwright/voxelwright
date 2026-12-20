// The workbench source view for a generated car that is not in the registry (#961). Development only, behind
// `?husk=<name>` and the Studio workbench toggle; main.ts reaches it through stage-boot's joined import, so the player
// build never does. Not the #961 format: the first look at what the engine's light does with such a car.
//
// It draws an HSK1 pack (engine/sf/husk-pack.mjs: parts in the car's own frame, fine cells, x forward, y up, z right,
// y 0 the tyres' floor) with the source view's lit shader (oracle-glb.ts LIT_WGSL): `outside` with its colour, normal
// map and clear coat, `cabin` with its colour, rougher and uncoated (the vertex's kind), and the panes as dark glass,
// blended after everything opaque in the same overlay pass (premultiplied, no depth write, velocity untouched). On an
// uncut car (one sealed body, glass in its mask map) whose level carries a cabin (assemble/interior.py, #1214), the mask
// glass's pane ranges draw in that glass pass too (`huskMaskGlassSplit`); without a cabin they stay opaque mask glass. The
// engine's own stock wheels stand at the manifest's centres, from a second `wheels()` instance stepped with one parked
// vehicle. The car stands at the staged asset's middle, facing the staged car's front, on the podium floor.
import { CAR_REC_BOX_OFFSET, CAR_REC_STRUCT_WGSL, CAR_REC_WORDS, LIT_INSTANCED_SHADER_WGSL, LIT_WORDS, readContainer, writeLitSampling, writeLitViewProj, type SourceDisplayInput, type SourceDisplayPass } from './oracle-glb.ts'
import { CRASH_SHADING_WGSL } from './crash-field.ts'
import { createHuskMaterialDefaults, HUSK_DEFAULT_REF_LUM, HUSK_ENV_STRUCT_WGSL, VEHICLE_NEAR_FADE_END, VEHICLE_NEAR_FADE_START, writeCarPaintRec, type HuskEnvProbe, type HuskPaintOverride, type HuskSkySh } from './husk-materials.ts'
import { GLOBALS, LIGHT, SUNLIT, VELOCITY_FORMAT, VIS_NORMAL_FORMAT } from './march.ts'
import { DYN_SHADOW_STRUCTS_WGSL, NIGHT_SURFACE_WGSL, SKY_IRRADIANCE_WGSL } from './march-shade-wgsl.ts'
import { LOCAL_LIGHTS_STRUCT, localLightsEval } from './lights.ts'
import type { PreviewEdit, PreviewResult } from '../shader/preview.ts'
import type { createCarPreview } from './workbench-material.ts'
import type { Piece } from './pieces.ts'
import type { DriverDoor } from './car-entry.ts'
import { HERO_PART_ID } from './hero-limits.mjs'
import { HUSK_ANIM_DOOR_FL, HUSK_ANIM_DOOR_FR, huskDoorCount, huskExtraPaintVertices, huskDoorModelMatrix, huskOpenDoors, huskVisibleRanges, type HuskDoorPose, type HuskPartRange } from './husk-car.ts'
import { getCachedWheelPack } from './wheel-pack.ts'
import { wheels as createWheels, type WheelVehicle, type Wheels } from './wheels.ts'
import { ENV_PROBE_LOBE_WGSL } from './vehicle-pbr-interior.ts'
import { DEPTH, FAR, NEAR } from '../probe/gpu.ts'
import { DEVICE } from './bay.ts'
import { createNormalOctGpu, mipChainBytes, normalSourceSize, type NormalOctMeta, type NormalSource, type NormalUpload } from './normal-oct.ts'
import { compressedMipChainBytes, getTextureCompressor, type CompressedSpec } from './tex-compress.ts'
import type { HuskDecodeAsk, HuskDecodeReply } from './husk-decode.ts'
import { decodeHuskMips } from './husk-mips.ts'
import { createRenderPipeline, createRenderPipelineAsync } from './pipeline-registry.ts'

export const VERTEX_FLOATS = 9
const FINE = 0.25 // world cells per fine cell
const HUSK_VEHICLE_ID = -961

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
  /** Its mask map (sf/husk-pack.mjs, #961): R glass, G head lamp, B tail lamp, A reflector stored inverted. */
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
/** One level of the pack (sf/husk-pack.mjs `HUSK_LEVELS`): its parts' counts; sections `<part>.L<n>.*` (level 0: `<part>.*`). A version 1 pack has none. */
export interface HuskLevelMeta { level: number; triangles: number; parts: { name: string; kind: PartMeta['kind']; vertexCount: number; indexCount: number; triangles: number; frame: boolean; ranges?: readonly [number, number, number, number][]; animRanges?: readonly [number, number, number, number, number][] }[] }
export interface HuskHeader { parts: PartMeta[]; wheels: WheelMeta[]; lengthMm: number; wheelId?: string | null; lamps?: HuskLamps; exhaustTips?: readonly (readonly [number, number, number])[]; levels?: HuskLevelMeta[]; bindings?: HuskBindingsMeta; doors?: HuskDoorsMeta }
/** From this level the cabin is gone, the flat normal map is bound and panes draw as opaque dark parts. */
export const HUSK_FLAT_FROM = 2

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
// The part's mask map (#961, sf/husk-pack.mjs), alpha stored inverted; a part without one binds a texel of nothing.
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

/**
 * A level's parts in draw order (opaque, then glass) packed into one vertex, frame and index range: what the GPU loads.
 * The header's `parts` give each part's textures; the level's own list gives its counts. From `HUSK_FLAT_FROM` the
 * panes that are left draw as opaque parts (nothing sits behind them once the cabin is gone) and no normal map is read.
 */
export function huskDrawPlan(header: HuskHeader, level = 0, separatePaintCorners = false) {
  const meta = new Map(header.parts.map((p) => [p.name, p]))
  const src = header.levels?.find((l) => l.level === level)?.parts ?? header.parts
  if (header.levels && !header.levels.some((l) => l.level === level)) throw new Error(`husk pack has no level ${level}`)
  const flat = level >= HUSK_FLAT_FROM
  const order = src.map((p) => ({
    ...meta.get(p.name)!,
    ...p,
    // Never inherit L0 `animRanges` onto coarser levels that omit them (#1409).
    animRanges: header.levels ? p.animRanges : meta.get(p.name)?.animRanges,
  })).sort((a, b) => Number(a.kind === 'glass') - Number(b.kind === 'glass'))
  let vertices = 0, indices = 0
  const stem = (name: string) => level === 0 ? name : `${name}.L${level}`
  const ranges = order.map((p) => {
    const separate = separatePaintCorners && huskExtraPaintVertices(p.kind, p.vertexCount, p.indexCount) > 0
    const r = { part: p, stem: stem(p.name), baseVertex: vertices, firstIndex: indices, separate }
    vertices += separate ? p.indexCount : p.vertexCount
    indices += p.indexCount
    return r
  })
  const paneZone = new Map<number, number>()
  const zoneIndex: Record<string, number> = { front: 0, rear: 1, left: 2, right: 3 }
  for (const pn of header.bindings?.panes ?? []) {
    const z = typeof pn.zone === 'number' ? pn.zone : zoneIndex[pn.zone]
    if (z !== undefined && z >= 0 && z < 4) paneZone.set(pn.id, z)
  }
  // One draw per texture set: the opaque parts each have their own; panes sharing a tint are one draw.
  const draws: { key: string; glass: boolean; opaque: boolean; firstIndex: number; indexCount: number; parts: string[]; colour: string | null; normal: string | null; normalMap: NormalOctMeta | null; mask: string | null; material: string | null; edges?: boolean; tint: number[] | null; ranges: HuskPartRange[] }[] = []
  // Mask glass (#1214): on an uncut car the glass is the mask map's panes over the paint part (bindings put them last
  // in its index buffer, part GLASS_FIXED). Where the level carries a cabin, those ranges draw as see-through glass so
  // the cabin shows; without a cabin, or from HUSK_FLAT_FROM, they stay opaque mask glass so no hollow shell shows.
  const seeThrough = !flat && order.some((p) => p.kind === 'cabin' && p.indexCount > 0)
  const maskGlass: HuskPartRange[] = []
  for (const r of ranges) {
    const glass = r.part.kind === 'glass'
    const key = glass ? `glass:${JSON.stringify(r.part.tint)}|${r.part.material ?? ''}` : `part:${r.part.name}`
    let partRanges: HuskPartRange[] = r.part.animRanges && r.part.animRanges.length > 0
      ? r.part.animRanges.map(([part, pane, anim, first, count]) => ({
        part, pane, zone: pane >= 0 ? (paneZone.get(pane) ?? -1) : -1,
        // Older packs have a movable left door and only a damage label on the right skin.
        anim: !header.doors?.fr && !anim && part === HERO_PART_ID.DOOR_FR ? undefined : anim, firstIndex: r.firstIndex + first, indexCount: count,
      }))
      : r.part.ranges && r.part.ranges.length > 0
        ? r.part.ranges.map(([part, pane, first, count]) => ({
          part, pane, zone: pane >= 0 ? (paneZone.get(pane) ?? -1) : -1, firstIndex: r.firstIndex + first, indexCount: count,
        }))
        : [{ part: 0, pane: -1, zone: -1, firstIndex: r.firstIndex, indexCount: r.part.indexCount }]
    let indexCount = r.part.indexCount
    if (seeThrough && r.part.kind === 'paint') {
      const split = huskMaskGlassSplit(partRanges, r.firstIndex, indexCount)
      if (split) { partRanges = split.paint; indexCount = split.paintCount; maskGlass.push(...split.glass) }
    }
    const last = draws[draws.length - 1]
    if (last && last.key === key && last.firstIndex + last.indexCount === r.firstIndex) {
      last.indexCount += indexCount; last.parts.push(r.part.name); last.ranges.push(...partRanges)
    } else {
      draws.push({ key, glass: glass && !flat, opaque: glass && flat, firstIndex: r.firstIndex, indexCount, parts: [r.part.name], colour: r.part.colour, normal: flat ? null : r.part.normal, normalMap: flat ? null : r.part.normalMap ?? null, mask: r.part.mask ?? null, material: r.part.material ?? null, edges: r.part.edges === 'distance', tint: r.part.tint, ranges: partRanges })
    }
  }
  for (const g of maskGlass) {
    const last = draws[draws.length - 1]
    if (last && last.key === 'glass:mask' && last.firstIndex + last.indexCount === g.firstIndex) { last.indexCount += g.indexCount; last.ranges.push(g); continue }
    draws.push({ key: 'glass:mask', glass: true, opaque: false, firstIndex: g.firstIndex, indexCount: g.indexCount, parts: ['outside'], colour: null, normal: null, normalMap: null, mask: null, material: null, tint: [...HUSK_MASK_GLASS_TINT], ranges: [g] })
  }
  return { level, order, ranges, draws, vertices, indices }
}

/** Sample just the moving door in the finest available level. Two side-on
 * rays hit the outer skin and the inside trim, including broad triangles
 * with no vertices near the hand. Keep only the contacts after upload.
 * Like the pack, the hinge here is relative to the floor's centre. */
export function huskDriverDoor(meta: HuskDoorMeta | undefined, plan: ReturnType<typeof huskDrawPlan>,
  section: (name: string) => Uint8Array, side: 'fl' | 'fr' = 'fl'): DriverDoor | undefined {
  const group = side === 'fl' ? HUSK_ANIM_DOOR_FL : HUSK_ANIM_DOOR_FR
  const inward = side === 'fl' ? 1 : -1
  if (!meta?.aperture || plan.level > 1) return undefined
  const [rear, front, bottom, belt, , halfWidth] = meta.aperture
  const [hx, hy, hz] = meta.hinge
  const span = front - rear
  if (!(span > 0 && belt > bottom && halfWidth > 0)) return undefined
  const contact = (inside: boolean): DriverDoor['outer'] => {
    const x = front - span * (inside ? 0.56 : 0.91)
    const y = belt - (belt - bottom) * (inside ? 0.18 : 0.08)
    let z: number | undefined
    for (const { part, stem } of plan.ranges) {
      if (!part.animRanges || part.kind !== (inside ? 'cabin' : 'paint')) continue
      const vb = section(`${stem}.vertex`), ib = section(`${stem}.index`)
      const v = new DataView(vb.buffer, vb.byteOffset, vb.byteLength)
      const ix = new DataView(ib.buffer, ib.byteOffset, ib.byteLength)
      for (const [, pane, anim, first, count] of part.animRanges) {
        if (anim !== group || pane >= 0 || first < 0 || first + count > ix.byteLength / 4) continue
        for (let i = first; i + 2 < first + count; i += 3) {
          const a = ix.getUint32(i * 4, true) * VERTEX_FLOATS * 4
          const b = ix.getUint32(i * 4 + 4, true) * VERTEX_FLOATS * 4
          const c = ix.getUint32(i * 4 + 8, true) * VERTEX_FLOATS * 4
          if (Math.max(a, b, c) + 12 > v.byteLength) continue
          const ax = v.getFloat32(a, true), ay = v.getFloat32(a + 4, true)
          const bx = v.getFloat32(b, true) - ax, by = v.getFloat32(b + 4, true) - ay
          const cx = v.getFloat32(c, true) - ax, cy = v.getFloat32(c + 4, true) - ay
          const det = bx * cy - by * cx
          if (Math.abs(det) < 1e-7) continue
          const u = ((x - ax) * cy - (y - ay) * cx) / det
          const w = (bx * (y - ay) - by * (x - ax)) / det
          if (u < 0 || w < 0 || u + w > 1) continue
          const hit = (1 - u - w) * v.getFloat32(a + 8, true) + u * v.getFloat32(b + 8, true) + w * v.getFloat32(c + 8, true)
          if (z === undefined || (hit - z) * inward * (inside ? 1 : -1) > 0) z = hit
        }
      }
    }
    // Gaps in a reduced panel still have the measured opening and hinge.
    return [(hx - x) * FINE, ((z ?? (inside ? -inward * halfWidth : hz)) - hz) * inward * FINE, (belt - y) * FINE]
  }
  return { hinge: [hx * FINE, hy * FINE, hz * FINE], length: (hx - rear) * FINE, top: belt * FINE,
    outer: contact(false), inner: contact(true) }
}

/** Byte budget for one sliced GPU geometry upload step (`Infinity` uploads the whole chunk; finite values align to 4 bytes). */
export const huskChunkBytes = (byteLength: number, budgetBytes: number): number =>
  Math.min(byteLength, Number.isFinite(budgetBytes) ? Math.max(4, Math.floor(budgetBytes / 4) * 4) : byteLength)

/** The tint of mask glass drawn see-through (#1214): tinted automotive glass (~52% see-through so seats/dash read cleanly). */
export const HUSK_MASK_GLASS_TINT = [0.03, 0.04, 0.05, 0.48]

/**
 * A paint part's ranges split into its paint (every range before the first pane range) and its mask-glass panes (a
 * contiguous tail of pane ranges, as husk-bindings.mjs `rangeIndices` orders them: GLASS_FIXED sorts after the body and
 * panels). Null when the part has no pane ranges, or they are not one tail (then the part draws as it did).
 */
export function huskMaskGlassSplit(ranges: readonly HuskPartRange[], firstIndex: number, indexCount: number): { paint: HuskPartRange[]; glass: HuskPartRange[]; paintCount: number } | null {
  const at = ranges.findIndex((r) => r.pane >= 0)
  if (at < 0 || ranges.slice(at).some((r) => r.pane < 0)) return null
  const glass = ranges.slice(at)
  const paintCount = glass[0].firstIndex - firstIndex
  if (paintCount < 0 || glass[glass.length - 1].firstIndex + glass[glass.length - 1].indexCount !== firstIndex + indexCount) return null
  return { paint: ranges.slice(0, at), glass: [...glass], paintCount }
}

/** The parked vehicle the wheels instance steps: the pack's wheels, in world cells, in a 0..size box as wheels.ts expects. */
export function huskWheelVehicle(header: HuskHeader, pos: readonly [number, number, number], rot: readonly [number, number, number, number]): WheelVehicle {
  const L = 80, W = 40
  const ws = header.wheels.map((w) => ({ x: w.centre[0] * FINE, y: w.centre[1] * FINE, z: w.centre[2] * FINE, r: w.radius * FINE, width: w.width * FINE, front: w.axle === 'front' }))
  return {
    id: HUSK_VEHICLE_ID, pos, rot, size: [L, 20, W], low: [0, 0, 0], bornLow: [0, 0, 0], bornCom: [L / 2, 0, W / 2],
    front: 0, steerLimit: 0.55, topSpeed: 0, hasFine: true, fwdSpeed: 0,
    ...(header.wheelId ? { look: { wheelId: header.wheelId } } : {}),
    feet: ws.map((w) => ({ at: [w.x + L / 2, w.y, w.z + W / 2] as [number, number, number], reach: 6, steers: w.front, drives: !w.front })),
    profile: { feet: ws.map((w) => ({ centerLat: w.z + W / 2, restHubY: w.y, minY: 0, maxBump: 0.85, radius: w.r, width: w.width })) },
  }
}

/** The world forward of a staged piece: its lamp state's front axis when it has one (1 +x, 2 -x, 3 +z, 4 -z), else +x. */
function pieceForward(piece: Piece): [number, number, number] {
  const axis = piece.lamps?.[3] ?? 1
  const local = axis === 2 ? [-1, 0, 0] : axis === 3 ? [0, 0, 1] : axis === 4 ? [0, 0, -1] : [1, 0, 0]
  const [x, y, z, w] = piece.rot
  const tx = 2 * (y * local[2] - z * local[1]), ty = 2 * (z * local[0] - x * local[2]), tz = 2 * (x * local[1] - y * local[0])
  return [local[0] + w * tx + (y * tz - z * ty), local[1] + w * ty + (z * tx - x * tz), local[2] + w * tz + (x * ty - y * tx)]
}

export interface HuskView extends SourceDisplayPass {
  inspectMaterial(u: number, v: number): ReturnType<typeof import('./workbench-material.ts').sampleBody>
  previewMaterial(edit: PreviewEdit): Promise<PreviewResult>
  cancelMaterial(clear?: boolean): void
  readonly appliedMaterial: PreviewEdit | undefined
  load(url: string, current?: () => boolean): Promise<{ bytes: number; parts: number; triangles: number; uploadMs: number; header: HuskHeader }>
  setDisplay(on: boolean): void
  /** The car's lamp state, as a street car's piece says it (pieces.ts `lamps`): head lamps 0..2, brake 0..1.5, optional reverse 0..1. */
  setLamps(head: number, brake: number, reverse?: number): void
  setDoors(left: number, right: number): boolean
  /** Optional per-instance paint tint and finish override (`null` restores baked livery). */
  setPaint(paint: HuskPaintOverride | null): void
  /** Where the car's middle stands (world cells, x and z): the staged asset's origin. Left unset, the piece's own. */
  setAnchor(xz: readonly [number, number] | null): void
  stats(): { draws: number; pipelines: number; wheelsDrawn: boolean }
  unload(): void
}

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
/** The upload of a pack in slices (#961): what is on the GPU, and the queue that puts the rest there a frame at a time. */
export interface HuskSlices {
  loaded: HuskLoaded
  bytes: number
  /** The level is on the GPU whole (level 2 and below: its geometry and the 512 px mips of its textures). */
  ready(level: number): boolean
  /** Does one upload: a geometry chunk of at most `budgetBytes`, or one mip level of a texture. Returns true while more is queued. */
  step(budgetBytes?: number): boolean
  /** Bytes of geometry and textures not yet on the GPU. */
  queueBytes(): number
  /** Resolves when everything is on the GPU (the caller keeps stepping); rejects if the GPU refused an upload. */
  whenReady(): Promise<void>
  failed(): string | null
}
/** Bytes of geometry a frame may upload, and the level order: the coarsest first, so every car is a mesh as soon as it can be. */
export const HUSK_UPLOAD_CHUNK = 1 << 20
/** Texels of a texture one frame copies (4 MB): a 2K mip goes in four bands. */
export const HUSK_COPY_PIXELS = 1 << 20
// A 4 MiB synchronous normalOct write held the page for up to 24 ms (#2017).
// Keep rg16uint staging to 1 MiB, sharing the compressed upload band limit.
const HUSK_STAGING_PIXELS = Math.min(HUSK_COPY_PIXELS, 262_144)

interface TexJob {
  label: string; bytes: Uint8Array; fmt: GPUTextureFormat; w: number; h: number; mips: number; tex: GPUTexture
  /** Compressed texture spec when encoded via `tex-compress.ts` (null for normal maps). */
  spec: CompressedSpec | null
  /** A normal map (#976): its source, and its upload once begun (a band of rows a step, the chain built on the GPU at the end). */
  normal: { source: NormalSource; upload: NormalUpload | null } | null
  cancelled: boolean
  /** The first mip of the view that level 2 and below sample from (mip 2: 512 px), until the whole chain is in. */
  lowBase: number
  state: 'idle' | 'decoding' | 'copying' | 'done'
  queue: { level: number; bitmap: ImageBitmap; y?: number }[]
  low: boolean; full: boolean
  sets: Set<HuskTextureSet>; slot: 'colour' | 'normal' | 'mask' | 'material'
  left: number
  error: string | null
  onRefLum?: (lum: number) => void
  /** Its pack was let go: whatever is still decoded for it is closed, not queued. */
  dropped?: boolean
  /** Last `performance.now()` timestamp when this job was decoded or stepped (prevents unstepped lowOnly stalls, #1613). */
  lastTouchedMs: number
}
interface LevelUpload { level: number; v: number; i: number; plan: ReturnType<typeof huskDrawPlan>; chunks: { buffer: GPUBuffer; at: number; data: Uint8Array }[]; assembled: boolean; geometryDone: boolean; jobs: TexJob[]; lowOnly: boolean; done: boolean; bytes: number }

const pngSize = (b: Uint8Array) => ({ w: (b[16] << 24 | b[17] << 16 | b[18] << 8 | b[19]) >>> 0, h: (b[20] << 24 | b[21] << 16 | b[22] << 8 | b[23]) >>> 0 })

/** What a pack's views share: the lit shader, its layout, its pipelines by target, and the pack loader. */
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
  const compressor = getTextureCompressor(device)
  const flatView = normalGpu.flat('husk-flat-normal').createView()
  // No mask: nothing is glass or lamp (alpha is stored inverted, so 255 is no reflector).
  const noMask = device.createTexture({ label: 'husk-no-mask', size: [1, 1], format: 'rgba8unorm', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST })
  device.queue.writeTexture({ texture: noMask }, new Uint8Array([0, 0, 0, 255]), { bytesPerRow: 4 }, [1, 1])
  const noMaskView = noMask.createView()
  const solid = (rgba: readonly number[], label: string) => {
    const tex = device.createTexture({ label, size: [1, 1], format: 'rgba8unorm-srgb', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST })
    // The glTF factor is linear: encode it to sRGB bytes so the texture decodes it back.
    const enc = (c: number) => Math.round(255 * (c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055))
    device.queue.writeTexture({ texture: tex }, new Uint8Array([enc(rgba[0]), enc(rgba[1]), enc(rgba[2]), Math.round(255 * (rgba[3] ?? 1))]), { bytesPerRow: 4 }, [1, 1])
    return tex
  }

  // The decode worker (husk-decode.ts), shared by every pack this GPU loads and made on the first texture. Chrome
  // resizes an ImageBitmap on the thread that asks, so the eleven mips of a 2K map are made there, not here (#961).
  // Where no worker can run (Node's checks) or it fails to start, a texture is decoded on this thread as before.
  let decoder: Worker | null = null, decoderDown = typeof Worker === 'undefined' || typeof document === 'undefined', decodeAsks = 0
  const decoding = new Map<number, TexJob>()
  const decodes = { worker: 0, thread: 0, fellBack: 0 }
  const live = new Set<TexJob>()
  // Serialize concurrent PNG/mip decodes on phone (1 active texture at a time; 2 on desktop) so multi-car
  // street loads never stack 10-20 full 2K ImageBitmap mip chains (~250 MB ImageIO spike) in WebKit (#1613).
  const activeTexDecodes = () => {
    const now = performance.now()
    let n = 0
    for (const j of live) {
      if (j.dropped || j.cancelled || j.state === 'done' || j.error) continue
      if (j.state === 'decoding') { n++; continue }
      // Only count queued bitmaps / normal uploads whose pack was stepped recently so an unstepped lowOnly
      // pack holding mips 1..0 can never stall subsequent car decodes (#1613).
      if ((j.queue.length > 0 || (j.state === 'copying' && j.normal?.upload)) && now - j.lastTouchedMs < 1500) n++
    }
    return n
  }
  const maxActiveTexDecodes = () => (DEVICE === 'phone' ? 1 : 2)
  const closeQueue = (job: TexJob) => { for (const m of job.queue) m.bitmap.close(); job.queue.length = 0 }
  const onDecoded = (m: HuskDecodeReply) => {
    const job = decoding.get(m.id)
    if (!job) { if ('bitmap' in m) m.bitmap.close(); return }
    // A decode the worker could not do is tried once here; this thread's own failure is the texture's error.
    if ('error' in m) { decoding.delete(m.id); retryHere(job); return }
    if ('done' in m) { decoding.delete(m.id); job.state = 'copying'; return }
    if (m.refLum !== undefined && job.onRefLum) { job.onRefLum(m.refLum); job.onRefLum = undefined }
    job.queue.push({ level: m.level, bitmap: m.bitmap })
    // The full size is the last mip: the job is the worker's no longer (a failure after it decodes nothing again).
    if (m.level === 0) { decoding.delete(m.id); job.state = 'copying' }
  }
  function decodeWorker(): Worker | null {
    if (decoder || decoderDown) return decoder
    try {
      const w = new Worker(new URL('./husk-decode.ts', import.meta.url), { type: 'module' })
      w.onmessage = (e: MessageEvent<HuskDecodeReply>) => onDecoded(e.data)
      w.onerror = (ev) => {
        ev.preventDefault?.()
        // A worker that will not start or has died: what it held is decoded again here, and so is every later texture.
        decoderDown = true; decoder = null; w.terminate()
        const held = [...decoding.values()]
        decoding.clear()
        for (const job of held) retryHere(job)
      }
      decoder = w
    } catch { decoderDown = true }
    return decoder
  }
  function retryHere(job: TexJob) { decodes.fellBack++; job.left = Math.round(job.w * job.h * 4 * 4 / 3); void decodeHere(job) }
  /** Decodes on this thread: where no worker runs, or as the worker's fallback (levels already copied are copied again). */
  async function decodeHere(job: TexJob) {
    decodes.thread++
    closeQueue(job)
    try {
      await decodeHuskMips(job.bytes.slice(), job.mips, job.onRefLum !== undefined, (level, bitmap, lum) => {
        if (job.dropped) { bitmap.close(); return }
        if (lum !== undefined && job.onRefLum) { job.onRefLum(lum); job.onRefLum = undefined }
        job.queue.push({ level, bitmap })
      })
      job.state = 'copying'
    } catch (e) { closeQueue(job); job.error = e instanceof Error ? e.message : String(e) }
  }
  /** Decodes a texture's PNG and its mips off the page's thread, smallest first, into its copy queue. */
  function decode(job: TexJob) {
    job.state = 'decoding'
    job.lastTouchedMs = performance.now()
    if (job.normal) {
      // A normal map: undone a band of rows a step into a staging texture, its chain built on the GPU (copyOne).
      void normalGpu.begin(job.tex, job.normal.source).then((upload) => {
        if (job.cancelled || job.dropped) { upload.cancel(); return }
        job.normal!.upload = upload
        job.state = 'copying'
      }, (e) => { job.error = e instanceof Error ? e.message : String(e) })
      return
    }
    const w = decodeWorker()
    if (!w) { void decodeHere(job); return }
    decodes.worker++
    const id = ++decodeAsks
    decoding.set(id, job)
    // A copy of the PNG's bytes goes (`job.bytes` is a view on the pack, which later levels' geometry still reads).
    const bytes = job.bytes.slice().buffer
    w.postMessage({ id, bytes, mips: job.mips, refLum: job.onRefLum !== undefined } satisfies HuskDecodeAsk, [bytes])
  }
  /**
   * A slice of a texture to the GPU: a mip level, or at most `HUSK_COPY_PIXELS` of its rows (a 2K mip is one
   * copy of 10 ms on an integrated GPU, which holds the page's thread). Its views are made as the 512 px mips and
   * then the whole chain are in.
   */
  function copyOne(job: TexJob) {
    const show = (view: GPUTextureView) => { for (const set of job.sets) { set[job.slot] = view; set.version++ } }
    const nu = job.normal?.upload
    if (nu) {
      let more: boolean
      const maxPx = job.normal?.source.kind === 'oct' ? HUSK_STAGING_PIXELS : HUSK_COPY_PIXELS
      try { more = nu.step(maxPx) } catch (e) { job.error = e instanceof Error ? e.message : String(e); nu.cancel(); return }
      job.left = Math.max(0, job.left - Math.min(Math.floor(maxPx / job.w) * job.w, job.w * job.h) * 4)
      // The chain is built in the step that takes the last rows: it goes on whole, like a colour map's mip 0.
      if (!more) { show(job.tex.createView()); job.low = job.full = true; job.state = 'done'; job.left = 0 }
      return
    }
    const m = job.queue[0]
    const spec = job.spec
    const mipW = Math.max(1, (spec ? spec.width : job.w) >> m.level)
    const mipH = Math.max(1, (spec ? spec.height : job.h) >> m.level)
    const y = m.y ?? 0
    // Cap compressed staging bands to <= 262K texels (~1 MiB) and align rows to blockH (#1613).
    const maxPx = spec?.compressed ? HUSK_STAGING_PIXELS : HUSK_COPY_PIXELS
    const rawRows = Math.max(1, Math.floor(maxPx / mipW))
    const stepRows = spec?.compressed
      ? Math.max(spec.blockH, Math.floor(rawRows / spec.blockH) * spec.blockH)
      : rawRows
    const rows = Math.min(mipH - y, stepRows)
    if (spec?.compressed) {
      compressor.encodeBand(m.bitmap, job.tex, spec, m.level, y, rows)
      job.left = Math.max(0, job.left - Math.ceil(mipW / spec.blockW) * Math.ceil(rows / spec.blockH) * spec.bytesPerBlock)
    } else {
      device.queue.copyExternalImageToTexture({ source: m.bitmap, origin: [0, y] }, { texture: job.tex, mipLevel: m.level, origin: [0, y] }, [mipW, rows])
      job.left = Math.max(0, job.left - mipW * rows * 4)
    }
    if (y + rows < mipH) { m.y = y + rows; return }
    job.queue.shift()
    m.bitmap.close()
    if (m.level === job.lowBase && job.lowBase > 0) { show(job.tex.createView({ baseMipLevel: job.lowBase })); job.low = true }
    if (m.level === 0) {
      show(job.tex.createView()); job.low = job.full = true; job.state = 'done'; job.left = 0
      if (activeTexDecodes() === 0) compressor.trim()
    }
  }

  /**
   * Puts a pack on the GPU in slices (#961). Everything is made empty first (buffers, textures, bind-group views), then
   * `step` fills it a frame at a time, the coarsest level first: a level's geometry in chunks, then its textures a mip a
   * frame, the 512 px mips first (level 2 and below samples nothing finer). Until a level is `ready` the street draws
   * the best ready level below it.
   */
  async function loadSliced(url: string): Promise<HuskSlices> {
    const res = await fetch(url)
    if (!res.ok) throw new Error(`husk pack fetch failed (${res.status}): ${url}`)
    let readSection: ((name: string) => Uint8Array) | null = null
    let packByteLength = 0
    const header = await (async () => {
      const raw = await res.arrayBuffer()
      packByteLength = raw.byteLength
      const p = readContainer(raw, 'HSK1')
      readSection = p.section
      return p.header as unknown as HuskHeader
    })()
    const section = (name: string) => {
      if (!readSection) throw new Error(`husk pack: section ${name} read after upload settled`)
      return readSection(name)
    }
    const levelNos = header.levels ? header.levels.map((l) => l.level) : [0]
    // On Intel UHD, shared indices intermittently give a face another UV or normal (#1818).
    // Separate only the closest painted shell at upload. Preserve all face, door and damage ranges.
    const intel = device.adapterInfo?.vendor === 'intel'
    const plans = levelNos.map((n, i) => huskDrawPlan(header, n, intel && i === 0))
    const totalVertices = plans.reduce((a, pl) => a + pl.vertices, 0), totalIndices = plans.reduce((a, pl) => a + pl.indices, 0)
    device.pushErrorScope('validation')
    const copySrc = GPUBufferUsage.COPY_SRC ?? 0
    const make = (label: string, size: number, usage: number) => device.createBuffer({ label, size: Math.max(16, size), usage: usage | GPUBufferUsage.COPY_DST | copySrc })
    const vertex = make('husk-vertex', totalVertices * VERTEX_FLOATS * 4, GPUBufferUsage.VERTEX)
    const frame = make('husk-frame', totalVertices * 36, GPUBufferUsage.VERTEX)
    const index = make('husk-index', totalIndices * 4, GPUBufferUsage.INDEX)
    const textures: GPUTexture[] = []
    const sets = new Map<string, HuskTextureSet>()
    const jobs = new Map<string, TexJob>()
    const job = (name: string, slot: TexJob['slot'], fmt: GPUTextureFormat, set: HuskTextureSet, normalMap?: NormalOctMeta | null): TexJob => {
      let j = jobs.get(`${slot}:${name}`)
      if (!j) {
        const bytes = section(name)
        // A normal map is an octahedral section when the part's meta says so (#976), else a legacy pack's 8-bit RGB PNG.
        const nm = slot === 'normal' ? (normalMap ?? null) : null
        const source: NormalSource | null = slot !== 'normal' ? null
          : nm ? { kind: 'oct', bytes, width: nm.width, height: nm.height } : { kind: 'png', bytes }
        const size = source ? normalSourceSize(source) : null
        const w = size ? size.width : pngSize(bytes).w, h = size ? size.height : pngSize(bytes).h
        // Keep semantic reflector/glass `mask` textures uncompressed `rgba8unorm` so inverted-alpha class boundaries stay exact (#1613).
        const spec = (source || slot === 'mask') ? null : compressor.choose(w, h, fmt === 'rgba8unorm-srgb', slot === 'colour' ? 'albedo' : 'detail')
        const mips = spec ? spec.mipLevelCount : Math.floor(Math.log2(Math.max(w, h))) + 1
        const tex = source ? normalGpu.texture(`husk-${slot}-${name}`, w, h)
          : device.createTexture({
              label: `husk-${slot}-${name}`,
              size: [spec ? spec.width : w, spec ? spec.height : h],
              format: spec ? spec.format : fmt,
              mipLevelCount: mips,
              usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | (spec?.compressed ? 0 : GPUTextureUsage.RENDER_ATTACHMENT),
            })
        textures.push(tex)
        const totalBytes = spec ? compressedMipChainBytes(spec) : mipChainBytes(w, h, 4)
        j = { label: name, bytes, fmt: tex.format, w, h, mips, tex, spec, normal: source ? { source, upload: null } : null, cancelled: false, lowBase: Math.min(2, mips - 1), state: 'idle', queue: [], low: false, full: false, sets: new Set(), slot, left: totalBytes, error: null, lastTouchedMs: 0 }
        jobs.set(`${slot}:${name}`, j)
      }
      j.sets.add(set)
      return j
    }
    const uploads: LevelUpload[] = []
    const levels: HuskLevelGpu[] = []
    const levelRanges: HuskLevelRange[] = []
    let vBase = 0, iBase = 0
    for (const plan of plans) {
      const draws: HuskDraw[] = [], lvJobs: TexJob[] = []
      for (const d of plan.draws) {
        const setKey = `${d.key}|${d.normal ? 'n' : 'f'}`
        let set = sets.get(setKey)
        if (!set) {
          set = { colour: noMaskView, normal: flatView, mask: noMaskView, material: matDefaults.defaultMatView, edges: !!d.edges, version: 0 }
          sets.set(setKey, set)
          if (d.glass || d.opaque) {
            const tintTex = solid(d.tint ?? [0.02, 0.025, 0.03, 0.75], `husk-tint-${d.parts[0]}`)
            textures.push(tintTex)
            set.colour = tintTex.createView()
          } else job(d.colour!, 'colour', 'rgba8unorm-srgb', set)
          if (d.normal) job(d.normal, 'normal', 'rg16float', set, d.normalMap)
          if (d.mask) job(d.mask, 'mask', 'rgba8unorm', set)
          if (d.material) job(d.material, 'material', 'rgba8unorm', set)
        }
        for (const j of jobs.values()) if (j.sets.has(set) && !lvJobs.includes(j)) lvJobs.push(j)
        const drawRanges = d.ranges.map((rng) => ({ ...rng, firstIndex: iBase + rng.firstIndex }))
        const doorMask = drawRanges.reduce((mask, r) => mask | (r.anim ?? 0), 0)
        draws.push({ glass: d.glass, firstIndex: iBase + d.firstIndex, indexCount: d.indexCount, set, tint: d.tint ?? null, ranges: drawRanges, doorMask, groups: [null, null], groupVersion: [-1, -1] })
      }
      levels.push({ level: plan.level, triangles: plan.indices / 3, draws, doorMask: draws.reduce((mask, d) => mask | (d.doorMask ?? 0), 0) })
      levelRanges.push({ level: plan.level, baseVertex: vBase, vertexCount: plan.vertices, firstIndex: iBase, indexCount: plan.indices })
      uploads.push({ level: plan.level, v: vBase, i: iBase, plan, chunks: [], assembled: false, geometryDone: false, jobs: lvJobs, lowOnly: plan.level >= HUSK_FLAT_FROM, done: false, bytes: 0 })
      vBase += plan.vertices; iBase += plan.indices
    }
    // A level's geometry, made when its turn comes (not all at once): its parts rebased into the shared buffers' ranges.
    const asF32 = (b: Uint8Array) => (b.byteOffset & 3) === 0 ? new Float32Array(b.buffer, b.byteOffset, b.byteLength >> 2) : new Float32Array(b.slice().buffer)
    const asU32 = (b: Uint8Array) => (b.byteOffset & 3) === 0 ? new Uint32Array(b.buffer, b.byteOffset, b.byteLength >> 2) : new Uint32Array(b.slice().buffer)
    const assemble = (u: LevelUpload) => {
      const { plan } = u
      const bytesOf = (a: Float32Array | Uint32Array) => new Uint8Array(a.buffer, a.byteOffset, a.byteLength)
      const add = (buffer: GPUBuffer, at: number, data: Uint8Array) => { for (let o = 0; o < data.byteLength; o += HUSK_UPLOAD_CHUNK) u.chunks.push({ buffer, at: at + o, data: data.subarray(o, Math.min(data.byteLength, o + HUSK_UPLOAD_CHUNK)) }) }
      const id = new Uint32Array(plan.indices)
      if (plan.ranges.length === 1 && plan.ranges[0].baseVertex === 0 && plan.vertices === plan.ranges[0].part.vertexCount) {
        // Single-part uncut level: stream vertex & tangent-frame bytes directly from the pack buffer with zero memcpy.
        const r = plan.ranges[0]
        const v = section(`${r.stem}.vertex`), ix = section(`${r.stem}.index`)
        if (v.byteLength !== r.part.vertexCount * VERTEX_FLOATS * 4 || ix.byteLength !== r.part.indexCount * 4) throw new Error(`husk pack: ${r.stem} does not match its header`)
        const src = asU32(ix), gv = u.v + r.baseVertex
        for (let k = 0; k < src.length; k++) id[k] = src[k] + gv
        add(vertex, u.v * VERTEX_FLOATS * 4, v)
        if (r.part.frame) {
          const f = section(`${r.stem}.frame`)
          if (f.byteLength !== r.part.vertexCount * 36) throw new Error(`husk pack: ${r.stem}.frame does not match its header`)
          add(frame, u.v * 36, f)
        } else if (plan.vertices > 0) {
          add(frame, u.v * 36, new Uint8Array(plan.vertices * 36))
        }
        add(index, u.i * 4, bytesOf(id))
      } else {
        const vd = new Float32Array(plan.vertices * VERTEX_FLOATS), fd = new Float32Array(plan.vertices * 9)
        for (const r of plan.ranges) {
          const v = section(`${r.stem}.vertex`), ix = section(`${r.stem}.index`)
          if (v.byteLength !== r.part.vertexCount * VERTEX_FLOATS * 4 || ix.byteLength !== r.part.indexCount * 4) throw new Error(`husk pack: ${r.stem} does not match its header`)
          const src = asU32(ix), gv = u.v + r.baseVertex
          const verts = asF32(v)
          // Parts without a normal map keep zero frames: the shader then falls back to the vertex normal.
          const frames = r.part.frame ? asF32(section(`${r.stem}.frame`)) : null
          if (frames && frames.length !== r.part.vertexCount * 9) throw new Error(`husk pack: ${r.stem}.frame does not match its header`)
          if (r.separate) {
            for (let k = 0; k < src.length; k++) {
              const at = src[k]
              if (at >= r.part.vertexCount) throw new Error(`husk pack: ${r.stem} index outside vertex range`)
              const dst = r.baseVertex + k
              for (let j = 0; j < VERTEX_FLOATS; j++) vd[dst * VERTEX_FLOATS + j] = verts[at * VERTEX_FLOATS + j]
              if (frames) for (let j = 0; j < 9; j++) fd[dst * 9 + j] = frames[at * 9 + j]
              id[r.firstIndex + k] = gv + k
            }
          } else {
            vd.set(verts, r.baseVertex * VERTEX_FLOATS)
            if (frames) fd.set(frames, r.baseVertex * 9)
            for (let k = 0; k < src.length; k++) id[r.firstIndex + k] = src[k] + gv
          }
        }
        add(vertex, u.v * VERTEX_FLOATS * 4, bytesOf(vd)); add(frame, u.v * 36, bytesOf(fd)); add(index, u.i * 4, bytesOf(id))
      }
      u.bytes = u.chunks.reduce((a, c) => a + c.data.byteLength, 0)
      if (plan.level === Math.min(...levelNos)) {
        loaded.driverDoor = huskDriverDoor(header.doors?.fl, plan, section)
        loaded.passengerDoor = huskDriverDoor(header.doors?.fr, plan, section, 'fr')
      }
      u.assembled = true
    }
    // Coarsest level first.
    const order = [...uploads].sort((a, b) => b.level - a.level)
    await device.queue.onSubmittedWorkDone()
    const error = await device.popErrorScope()
    if (error) throw new Error(`husk load: ${error.message}`)
    // Only a pack that was made whole is held for `destroy`: a rejected one keeps none of its jobs (or its buffer).
    for (const j of jobs.values()) live.add(j)
    const geometryBytes = plans.reduce((a, pl) => a + pl.vertices * (VERTEX_FLOATS + 9) * 4 + pl.indices * 4, 0)
    let failed: string | null = null, cancelled = false
    let resolveReady: (() => void) | null = null, rejectReady: ((e: Error) => void) | null = null
    const readyPromise = new Promise<void>((res, rej) => { resolveReady = res; rejectReady = rej })
    readyPromise.catch(() => {})
    const texturesOk = (u: LevelUpload) => u.jobs.every((j) => (u.lowOnly ? j.low : j.full))
    const EMPTY_BYTES = new Uint8Array(0)
    const settle = () => {
      let all = true
      for (const u of uploads) { u.done = u.geometryDone && texturesOk(u); if (!u.done) all = false }
      if (all) {
        // Release pack ArrayBuffer references once every level and texture mip is on the GPU (#961).
        readSection = null
        for (const j of jobs.values()) { j.bytes = EMPTY_BYTES; j.normal = null }
        resolveReady?.()
      }
    }
    const loaded: HuskLoaded = {
      vertex, frame, index, textures, draws: (levels.find((l) => l.level === 0) ?? levels[0]).draws, levels, levelRanges, header, paintRefLum: HUSK_DEFAULT_REF_LUM,
      cancel: () => {
        if (cancelled) return
        cancelled = true
        for (const j of jobs.values()) { j.cancelled = true; j.normal?.upload?.cancel() }
        if (!failed) {
          failed = 'cancelled'
          const err = new Error('husk load cancelled'); err.name = 'AbortError'
          rejectReady?.(err)
        }
      },
    }
    const outsideColour = jobs.get('colour:outside.colour') ?? [...jobs.values()].find((j) => j.slot === 'colour')
    if (outsideColour) outsideColour.onRefLum = (lum) => { loaded.paintRefLum = lum }
    function step(budgetBytes = HUSK_UPLOAD_CHUNK) {
      if (cancelled || failed) return false
      device.pushErrorScope('validation')
      let worked = false
      for (const u of order) {
        if (u.done) continue
        if (!u.assembled) assemble(u)
        if (u.chunks.length) {
          // One chunk a frame, at most the budget: a chunk bigger than it is cut and the rest kept.
          const c = u.chunks[0]
          const n = huskChunkBytes(c.data.byteLength, budgetBytes)
          device.queue.writeBuffer(c.buffer, c.at, c.data.buffer, c.data.byteOffset, n)
          if (n >= c.data.byteLength) u.chunks.shift(); else { c.at += n; c.data = c.data.subarray(n) }
          if (!u.chunks.length) u.geometryDone = true
          worked = true; break
        }
        u.geometryDone = true
        let copied = false
        let startedDecode = false
        for (const j of u.jobs) {
          if (j.error) { failed = `${j.label}: ${j.error}`; break }
          // Level 2 and below take the 512 px mips and go on; levels 0 and 1 wait for the whole chain.
          if (u.lowOnly ? j.low : j.full) continue
          j.lastTouchedMs = performance.now()
          if (j.queue.length || (j.state === 'copying' && j.normal?.upload)) { copyOne(j); copied = true; break }
          if (j.state === 'idle' && !startedDecode && activeTexDecodes() < maxActiveTexDecodes()) { decode(j); startedDecode = true }
        }
        if (copied) { worked = true; break }
        if (failed) break
        // Waiting on a decode: the next level's geometry can go meanwhile.
      }
      void device.popErrorScope().then((e) => { if (e && !failed) { failed = `husk upload: ${e.message}`; rejectReady?.(new Error(failed)) } })
      if (failed) { rejectReady?.(new Error(failed)); return false }
      settle()
      return worked || !uploads.every((u) => u.done)
    }
    const queueBytes = () => {
      let n = 0
      for (const u of uploads) {
        n += u.assembled ? u.chunks.reduce((a, c) => a + c.data.byteLength, 0) : (u.plan.vertices * (VERTEX_FLOATS + 9) + u.plan.indices) * 4
      }
      for (const j of jobs.values()) n += j.left
      return Math.max(0, Math.min(n, geometryBytes + [...jobs.values()].reduce((a, j) => a + (j.spec ? compressedMipChainBytes(j.spec) : mipChainBytes(j.w, j.h, 4)), 0)))
    }
    return {
      loaded, bytes: packByteLength, queueBytes, step, failed: () => failed, whenReady: () => readyPromise,
      ready: (level) => uploads.some((x) => x.level === level && x.done),
    }
  }

  /** The whole pack at once (the workbench view's): the same queue, drained. */
  async function load(url: string) {
    const t0 = performance.now()
    const s = await loadSliced(url)
    try {
      while (s.step(Infinity)) await new Promise<void>((r) => setTimeout(r, 0))
      await s.whenReady()
      await device.queue.onSubmittedWorkDone()
    } catch (error) {
      destroy(s.loaded)
      throw error
    }
    const { loaded, bytes } = s
    return { loaded, bytes, parts: loaded.header.parts.length, triangles: loaded.levels[0].triangles, levelTriangles: loaded.levels.map((l) => l.triangles), uploadMs: Math.round(performance.now() - t0), header: loaded.header }
  }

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
    compressor.trim()
  }

  const destroy = (l: HuskLoaded) => {
    l.cancel?.()
    // Its textures' decodes are let go too: queued mips closed, what the worker still sends for them closed as it comes.
    for (const job of live) {
      if (!l.textures.includes(job.tex)) continue
      job.dropped = true; closeQueue(job); live.delete(job)
      for (const [id, j] of decoding) if (j === job) decoding.delete(id)
    }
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
    sampler, bindLayout, worldLayout, worldGroup, describe, pipelineFor, warmPipelineFor, warmDrawPipelines, pipelines, load, loadSliced, destroy,
    /** Textures decoded in the worker, on this thread, and handed back to this thread when the worker failed. */
    decodeStats: () => ({ ...decodes }),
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

export function createHuskView(device: GPUDevice, world: () => HuskWorld, tubeLights: GPUBuffer, format: GPUTextureFormat): HuskView {
  const gpu = createHuskGpu(device)
  const { sampler, bindLayout, pipelineFor, pipelines } = gpu
  let loaded: HuskLoaded | null = null
  let preview: ReturnType<typeof createCarPreview> | undefined
  let request = 0
  void device.lost.then(() => cancelMaterial(true))
  function cancelMaterial(clear = false) {
    request++
    preview?.cancel()
    if (clear) {
      preview?.destroy()
      preview = undefined
    }
  }
  let displayOn = false
  let wheels: Wheels | null = null
  let wheelsPending: Promise<Wheels> | null = null
  let wheelsReady = false, wheelsDrawn = false
  let lastStep = 0
  let lampHead = 0, lampBrake = 0, lampReverse = 0
  let paintOverride: HuskPaintOverride | null = null
  let anchor: readonly [number, number] | null = null
  // The podium has one body and at most two moving panels.
  const pose = { doorFL: 0, doorFR: 0 }
  const doorMasks = [0, 0]
  const rangeScratch: { firstIndex: number; indexCount: number }[] = []
  let lastLeft = 0, lastRight = 0
  const slots = [0, 1].map((i) => ({ uniform: device.createBuffer({ label: `husk-u-${i}`, size: LIT_WORDS * 4, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST }), car: device.createBuffer({ label: `husk-car-${i}`, size: 3 * CAR_REC_WORDS * 4, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST }), tube: null as GPUBuffer | null, knobs: null as GPUBuffer | null }))
  const words = new Float32Array(LIT_WORDS), rec = new Float32Array(3 * CAR_REC_WORDS)
  const vp = new Float32Array(16), prevVp = new Float32Array(16), model = new Float32Array(16)
  const ZERO_DYN_OFFSET: readonly [number] = [0]
  const eye: [number, number, number] = [0, 0, 0], prevEye: [number, number, number] = [0, 0, 0]
  let active: { slot: number; lit: GPURenderPipeline; glass: GPURenderPipeline; wheels: boolean; bind?: (pass: GPURenderPassEncoder) => void } | null = null
  const hubs: { x: number; y: number; z: number; r: number }[] = []

  async function load(url: string, current = () => true) {
    const { loaded: next, ...rest } = await gpu.load(url)
    if (!current()) { gpu.destroy(next); return rest }
    unload()
    loaded = next
    wheelsDrawn = false
    pose.doorFL = pose.doorFR = lastLeft = lastRight = 0
    return rest
  }

  function unload() {
    cancelMaterial(true)
    active = null
    if (!loaded) return
    gpu.destroy(loaded)
    loaded = null
    wheels?.clear()
  }

  // Made on the first main frame shown, for that frame's scene format, so a page that never shows the car never pays.
  function ensureWheels(format: GPUTextureFormat) {
    if (wheels || wheelsPending) return
    wheelsPending = createWheels(device, format, world().localLights, tubeLights, { world })
    void wheelsPending.then((w) => { wheels = w; wheelsReady = true }).catch((e: unknown) => console.warn(`husk wheels: ${e instanceof Error ? e.message : String(e)}`))
  }

  let mainWidth = 0, mainHeight = 0
  function prepare(input: SourceDisplayInput): boolean {
    if (!displayOn || !loaded) return false
    if (input.main) ensureWheels(input.format)
    if (!input.reflected) { mainWidth = input.width; mainHeight = input.height }
    const si = input.reflected ? 1 : 0
    const slot = slots[si]
    if (slot.tube !== input.tubeLights || slot.knobs !== input.knobs) {
      for (const d of loaded.draws) d.groups[si] = null
      slot.tube = input.tubeLights; slot.knobs = input.knobs
    }
    for (const d of loaded.draws) {
      if (d.groups[si] && d.groupVersion[si] === d.set.version) continue
      d.groupVersion[si] = d.set.version
      d.groups[si] = device.createBindGroup({ layout: bindLayout, entries: [
        { binding: 0, resource: { buffer: slot.uniform } }, { binding: 1, resource: d.set.colour }, { binding: 2, resource: sampler },
        { binding: 3, resource: { buffer: input.tubeLights } }, { binding: 4, resource: { buffer: input.knobs } }, { binding: 5, resource: d.set.normal },
        { binding: 6, resource: d.set.mask }, { binding: 7, resource: { buffer: slot.car } }, { binding: 8, resource: d.set.material },
        { binding: 9, resource: gpu.dummyOccView }, { binding: 10, resource: gpu.dummyCrashView }, { binding: 11, resource: gpu.crashSampler },
        { binding: 12, resource: { buffer: gpu.dummyVisibleIds } }, { binding: 13, resource: { buffer: gpu.dummyMaterials } },
        { binding: 14, resource: { buffer: gpu.partEdges[d.set.edges ? 1 : 0]! } },
      ] })
    }
    const v = input.view
    const ox = Math.floor(v.eye[0] / 64) * 64, oy = Math.floor(v.eye[1] / 64) * 64, oz = Math.floor(v.eye[2] / 64) * 64
    eye[0] = v.eye[0] - ox; eye[1] = v.eye[1] - oy; eye[2] = v.eye[2] - oz
    const aspect = input.width / input.height
    writeLitViewProj(vp, eye, v, aspect, NEAR, FAR)
    // Its own pose (it has no bake): where the staged piece stands, turned to the piece's front, on the podium floor.
    // (With no staged piece, facing +x where the anchor and the stage's floor say.)
    const f = input.piece ? pieceForward(input.piece) : [1, 0, 0]
    const yaw = Math.atan2(-f[2], f[0]), c = Math.cos(yaw), s = Math.sin(yaw)
    const px = anchor?.[0] ?? input.piece?.pos[0] ?? 0, pz = anchor?.[1] ?? input.piece?.pos[2] ?? 0, floor = input.floorY ?? input.piece?.pos[1] ?? 0
    model.set([c * FINE, 0, -s * FINE, 0, 0, FINE, 0, 0, s * FINE, 0, c * FINE, 0, px - ox, floor - oy, pz - oz, 1])
    const usePrev = input.main && !input.cameraCut && input.prevView !== undefined
    if (usePrev && input.prevView) {
      const pv = input.prevView
      prevEye[0] = pv.eye[0] - ox; prevEye[1] = pv.eye[1] - oy; prevEye[2] = pv.eye[2] - oz
      writeLitViewProj(prevVp, prevEye, pv, input.prevAspect ?? aspect, NEAR, FAR)
    } else prevVp.set(vp)
    words.set(vp, 0); words.set(prevVp, 32)
    writeLitSampling(words, input)
    words[68] = eye[0]; words[69] = eye[1]; words[70] = eye[2]; words[71] = usePrev ? 1 : 0
    words.set(input.sun, 72); words.set(input.sunColour, 76); words.set(input.ambient, 80)
    words[84] = input.clipBelowY; words[85] = 0.35; words[86] = 1.0; words[87] = 0.04
    words[88] = 1; words[89] = 1
    device.queue.writeBuffer(slot.uniform, 0, words)
    rec.set(model, 0); rec.set(model, 16); rec[32] = lampHead; rec[33] = lampBrake; rec[34] = lampReverse; rec[35] = 0
    writeCarPaintRec(rec, 0, paintOverride, loaded.paintRefLum)
    const doors = doorMasks[si] = movingHuskDoors(loaded, loaded.levels[0].level, pose)
    if (doors) writeHuskDoors(rec, 0, doors, loaded.header.doors!, pose,
      usePrev ? lastLeft : pose.doorFL, usePrev ? lastRight : pose.doorFR)
    if (input.main) { lastLeft = pose.doorFL; lastRight = pose.doorFR }
    device.queue.writeBuffer(slot.car, 0, rec, 0, CAR_REC_WORDS * (1 + huskDoorCount(doors)))

    let drawWheels = false
    if (wheels && wheelsReady && input.target) {
      const rot: [number, number, number, number] = [0, Math.sin(yaw / 2), 0, Math.cos(yaw / 2)]
      const pos: [number, number, number] = [px, floor, pz]
      if (input.main) {
        const vehicle = huskWheelVehicle(loaded.header, pos, rot)
        hubs.length = 0
        for (let i = 0; i < vehicle.feet.length; i++) {
          const ft = vehicle.feet[i], pf = vehicle.profile!.feet[i]
          const lx = ft.at[0] - vehicle.bornCom[0], lz = pf.centerLat - vehicle.bornCom[2]
          hubs.push({ x: px + c * lx + s * lz, y: floor + pf.restHubY, z: pz - s * lx + c * lz, r: pf.radius })
        }
        // A floor under each tyre that leaves its hub where the manifest puts it (wheels.ts settles hubs onto it).
        const groundUnder = (x: number, _y: number, z: number) => {
          let best = hubs[0], bd = Infinity
          for (const h of hubs) { const d = (h.x - x) ** 2 + (h.z - z) ** 2; if (d < bd) { bd = d; best = h } }
          return best ? best.y - best.r - 0.04 : floor
        }
        const now = performance.now()
        wheels.step(lastStep ? Math.min(0.1, (now - lastStep) / 1000) : 1 / 60, [vehicle], groundUnder)
        lastStep = now
        wheels.light(input.sun, 1, 1, input.sunColour, input.ambient)
      }
      drawWheels = wheels.prepare(input.target, v, input.temporal, input.main, si, input.tubeLights)
    }
    const clipped = input.clipBelowY > -1e8
    const role = input.debug === 'role'
    const material = role ? undefined : preview?.current
    const lit = material?.pipelines.forPass(input.format, input.writeVelocity, clipped)
    active = { slot: si, lit: lit ?? pipelineFor(clipped ? 'lit' : 'lit-solid', input.format, input.writeVelocity, role), glass: pipelineFor(clipped ? 'glass' : 'glass-solid', input.format, input.writeVelocity, role), wheels: drawWheels, bind: lit ? material?.resources.bind : undefined }
    return true
  }

  function drawRange(pass: GPURenderPassEncoder, glass: boolean, slot: number) {
    if (!loaded) return
    pass.setBindGroup(1, gpu.worldGroup(world()))
    pass.setVertexBuffer(0, loaded.vertex)
    pass.setVertexBuffer(1, loaded.frame)
    pass.setIndexBuffer(loaded.index, 'uint32')
    for (const d of loaded.draws) {
      if (d.glass !== glass || !d.groups[slot]) continue
      pass.setBindGroup(0, d.groups[slot]!, ZERO_DYN_OFFSET)
      drawHuskRanges(pass, d, 0, doorMasks[slot], 0xffffffff, 0, rangeScratch)
    }
  }

  return {
    get active() { return displayOn && loaded !== null },
    // The staged hero's own wheels stand at its arches, not this car's: hide them and draw this car's.
    get bodyOnly() { return false },
    load,
    get standalone() { return displayOn },
    get appliedMaterial() { return preview?.current?.edit },
    async inspectMaterial(u, v) {
      const current = preview?.current
      if (!current || !displayOn) throw Error('Select a body first')
      const revision = current.edit.revision
      const path = ['./workbench-material', 'ts'].join('.')
      const { sampleBody } = await import(path) as typeof import('./workbench-material.ts')
      const pipeline = await current.pipelines.inspect()
      if (!displayOn || preview?.current?.edit.revision !== revision) throw Error('Surface changed')
      return sampleBody(device, pipeline, DEPTH, mainWidth, mainHeight, u, v, pass => {
        current.resources.bind(pass)
        drawRange(pass, false, 0)
      })
    },
    async previewMaterial(edit) {
      if (!displayOn || !loaded) return { status: 'cancelled' }
      const ticket = ++request
      if (!preview) {
        const path = ['./workbench-material', 'ts'].join('.')
        const mod = await import(path) as typeof import('./workbench-material.ts')
        if (ticket !== request) return { status: 'cancelled' }
        preview = mod.createCarPreview(device, gpu, format)
      }
      return preview.apply(edit)
    },
    cancelMaterial,
    setDisplay(on: boolean) { displayOn = on; if (!on) { active = null; cancelMaterial() } },
    setDoors(left, right) {
      if (!loaded) return false
      const requested = { doorFL: left, doorFR: right }
      if (movingHuskDoors(loaded, loaded.levels[0].level, requested) !== huskOpenDoors(requested)) return false
      Object.assign(pose, requested)
      return true
    },
    setLamps(head: number, brake: number, reverse = 0) { lampHead = Math.max(0, head); lampBrake = Math.max(0, brake); lampReverse = Math.max(0, reverse) },
    setPaint(paint: HuskPaintOverride | null) { paintOverride = paint },
    setAnchor(xz) { anchor = xz },
    stats() {
      const draws = loaded?.draws.length ?? 0
      return { draws, pipelines: pipelines.size, wheelsDrawn }
    },
    prepare,
    record(pass) {
      if (!active) return
      if (active.wheels && wheels) {
        wheels.record(pass)
        // A requested WHL1 can still be showing the temporary procedural wheel.
        const id = loaded?.header.wheelId
        wheelsDrawn = !id || !!getCachedWheelPack(id)
      }
      pass.setPipeline(active.lit)
      active.bind?.(pass)
      drawRange(pass, false, active.slot)
    },
    recordGlass(pass) {
      if (!active || !loaded?.draws.some((d) => d.glass)) return
      pass.setPipeline(active.glass)
      drawRange(pass, true, active.slot)
    },
    recordAux(pass) {
      if (!loaded || !loaded.draws[0]?.groups[0]) return
      const material = active?.bind ? preview?.current : undefined
      pass.setPipeline(material?.pipelines.aux ?? pipelineFor('aux', VIS_NORMAL_FORMAT, false))
      material?.resources.bind(pass)
      drawRange(pass, false, 0)
    },
    unload,
  }
}
