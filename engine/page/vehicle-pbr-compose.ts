// Modular vehicle-agnostic WGSL composer for sculpted cars (#2163).
// Assembles deterministic COLOR & SHADOW WGSL from the frozen 28-bone `SculptedPose` layout,
// 32-float `SculptedMaterial` record, guaranteed zero-`discard` settled Early-Z entry points
// alongside separate `*_dither` cross-fade entry points, and the 7 subsystem hook modules
// (including `vehiclePbrWeatherSurface` for wet-clearcoat surface coupling) in uniform control flow.
// All fragment hooks execute in uniform control flow (safe for `fwidth`/`dpdx`/`textureSample`).
// Zero vehicle-specific constants or runtime interpolations live here.
import { HUSK_SHADOW_WGSL, HUSK_WORLD_WGSL } from './husk-view.ts'
import { GHOST_WGSL } from './ghost-look.ts'
import { LIT_INSTANCED_SHADER_WGSL } from './oracle-glb.ts'
import { VEHICLE_DAMAGE_VERTEX_WGSL, VEHICLE_DAMAGE_WGSL } from './vehicle-damage-wgsl.ts'
import { VEHICLE_PBR_GLASS_WGSL } from './vehicle-pbr-glass.ts'
import { VEHICLE_PBR_INTERIOR_WGSL } from './vehicle-pbr-interior.ts'
import { VEHICLE_PBR_LIGHTS_WGSL } from './vehicle-pbr-lights.ts'
import { VEHICLE_PBR_PAINT_WGSL } from './vehicle-pbr-paint.ts'
import { VEHICLE_PBR_PLATE_WGSL } from './vehicle-pbr-plate.ts'
import { PLATE_VERTEX_ROLE } from './vehicle-plate-mesh.ts'
import { VEHICLE_PBR_WHEELS_WGSL } from './vehicle-pbr-wheels.ts'

/**
 * Frozen bind-group slot reservations across `@group(0)` (color) and `@group(1)` (shadow)
 * so Waves 1–3 attach crash-grid deformation and glass refraction without slot collisions.
 */
export const SCULPTED_BINDINGS = Object.freeze({
  // Active @group(0) color bindings
  UNIFORM: 0,
  ALBEDO_TEX: 1,
  ALBEDO_SAMPLER: 2,
  TUBE_LIGHTS: 3,
  KNOBS: 4,
  NORMAL_TEX: 5,
  MATERIAL_TEX: 8,
  POSE_STORAGE: 15,
  MATERIAL_STORAGE: 16,
  EMISSIVE_TEX: 17,
  COAT_ROUGH_TEX: 18,
  SHEEN_TEX: 19,
  PALETTE_SAMPLER: 20,
  MODEL_PARAMS: 21,
  // Reserved @group(0) bindings for Waves 1.3a/1.3b & 2.1a/2.1b
  CRASH_GRID_TEX: 10,
  CRASH_SAMPLER: 11,
  SCENE_COLOR_TEX: 22,
  SCENE_DEPTH_TEX: 23,
  CRASH_META_STORAGE: 24,
  PREV_CRASH_GRID_TEX: 25,
  // Shadow @group(1) bindings (active + reserved for deformed shadow casters)
  SHADOW_CRASH_GRID_TEX: 2,
  SHADOW_CRASH_SAMPLER: 3,
  SHADOW_POSE_STORAGE: 4,
  SHADOW_CRASH_META_STORAGE: 5,
})

/** Shared frozen 28-bone `SculptedPose` struct (940 floats = 3760 bytes, 16-byte aligned). */
export const SCULPTED_POSE_WGSL = /* wgsl */ `
const SCULPTED_BONE_COUNT_U: u32 = 28u;
const SCULPTED_MAX_BONE_U: u32 = 27u;

struct SculptedPose {
  bone: array<mat4x4f, 28>,
  last: array<mat4x4f, 28>,
  bulbs: vec4f,
  surface: vec4f,
  rotor: vec4f,
  dash: vec4f,
  paintColor: vec4f,
  paintFinish: vec4f,
  glassCrack: vec4f,
  lampDamage: vec4f,
  tireDamage: vec4f,
  lodDither: vec4f,
  plate: vec4f,
}
`

/** Shared expanded 32-float `SculptedMaterial` struct (8 x vec4f = 128 bytes). */
export const SCULPTED_MATERIAL_WGSL = /* wgsl */ `
struct SculptedMaterial {
  albedo: vec4f,
  mr: vec4f,
  emission: vec4f,
  optics: vec4f,
  pile: vec4f,
  flags: vec4f,
  extra0: vec4f,
  extra1: vec4f,
}
`

/** Shared 16-float per-car crash metadata & pipeline specialization override (`#2179`). */
export const SCULPTED_CRASH_META_WGSL = /* wgsl */ `
override SCULPTED_CRASH_DEFORM: bool = false;

struct SculptedCrashMeta {
  crashOriginScale: vec4f,
  crashDimsTexel: vec4f,
  crashFlags: vec4f,
  prevDimsTexel: vec4f,
}
`

/**
 * COLOR-only previous-frame crumple position fallback stub (`#2179`).
 * Wave 1.3b defines `fn vehicleDamagePrevPosition(...)` in the COLOR-only tail of
 * `VEHICLE_DAMAGE_WGSL` (`vehicle-damage-wgsl.ts`), at which point the composer suppresses
 * this fallback automatically with zero edits to `vehicle-pbr-compose.ts`.
 * This is the ONLY hook allowed to sample `prevCrashGrid` (declared only in COLOR).
 */
export const SCULPTED_DAMAGE_PREV_VERTEX_FALLBACK_WGSL = /* wgsl */ `
fn vehicleDamagePrevPosition(
  p: vec3f,
  ids: vec4u,
  car: u32,
  bodyPose: mat4x4f,
  bonePose: mat4x4f,
  tireDamage: vec4f,
  currentPos: vec3f,
) -> vec3f {
  return currentPos;
}
`

export const SCULPTED_DAMAGE_TANGENT_FALLBACK_WGSL = /* wgsl */ `
fn vehicleDamageTangent(t: vec3f, bentNormal: vec3f) -> vec3f {
  return t;
}
`

const HAS_PREV_VERTEX_FN_RE = /(?:^|\n)\s*fn\s+vehicleDamagePrevPosition\s*\(/
const HAS_TANGENT_FN_RE = /(?:^|\n)\s*fn\s+vehicleDamageTangent\s*\(/

// Note: uses the exact same `sculptedPose` and `sculptedCrashMeta` storage names as COLOR
// (and `HUSK_SHADOW_WGSL` already declares `crashGrid` & `crashSampler`), so shared
// `vehicleDamageVertex` compiles identically in both passes.
// Contract for Wave 1.3b: all `crashGrid` / `sculptedCrashMeta` sampling inside
// `vehicleDamageVertex` MUST be guarded by `if (SCULPTED_CRASH_DEFORM) { ... }` so intact
// pipelines (`SCULPTED_CRASH_DEFORM = false`, even with deflated tires) perform zero 3D fetches.
// Never sample `prevCrashGrid` inside `vehicleDamageVertex` (SHADOW has no `prevCrashGrid` binding);
// use the COLOR-only `vehicleDamagePrevPosition` hook instead.
const SCULPTED_SHADOW_ENTRY_WGSL = /* wgsl */ `
@group(1) @binding(4) var<storage, read> sculptedPose: array<SculptedPose>;
@group(1) @binding(5) var<storage, read> sculptedCrashMeta: array<SculptedCrashMeta>;

@vertex fn vs_sculpted_shadow(
  @location(0) p: vec3f,
  @location(5) ids: vec4u,
  @builtin(instance_index) car: u32,
) -> @builtin(position) vec4f {
  let boneIdx = min(ids.x, SCULPTED_MAX_BONE_U);
  let bodyPose = sculptedPose[car].bone[0u];
  let bonePose = sculptedPose[car].bone[boneIdx];
  let deformOn = SCULPTED_CRASH_DEFORM || any(sculptedPose[car].tireDamage > vec4f(0.0));
  var shadowPos = p;
  if (deformOn) {
    let deform = vehicleDamageVertex(p, vec3f(0.0, 1.0, 0.0), ids, car, bodyPose, bonePose, sculptedPose[car].tireDamage);
    shadowPos = deform.pos;
  }
  let point = bonePose * vec4f(shadowPos, 1.0);
  return huskShadowProject(point.xyz);
}
`

const SCULPTED_COLOR_HEADER_WGSL = SCULPTED_MATERIAL_WGSL + /* wgsl */ `
struct SculptedModelParams {
  scale: vec4f,
  gearShift: vec4f,
  glyphUv: vec4f,
  displayOrigin: vec4f,
  displayPlane: vec4f,
  displayBounds: vec4f,
  displayColor: vec4f,
}

@group(0) @binding(15) var<storage, read> sculptedPose: array<SculptedPose>;
@group(0) @binding(16) var<storage, read> sculptedFinish: array<SculptedMaterial>;
@group(0) @binding(17) var emissiveTex: texture_2d<f32>;
@group(0) @binding(18) var coatRoughTex: texture_2d<f32>;
@group(0) @binding(19) var sheenTex: texture_2d<f32>;
@group(0) @binding(20) var paletteSampler: sampler;
@group(0) @binding(21) var<uniform> modelParams: SculptedModelParams;
@group(0) @binding(24) var<storage, read> sculptedCrashMeta: array<SculptedCrashMeta>;
@group(0) @binding(25) var prevCrashGrid: texture_3d<f32>;

struct SculptedV {
  @builtin(position) position: vec4f,
  @location(0) p: vec3f,
  @location(1) n: vec3f,
  @location(2) tangent: vec4f,
  @location(3) uv: vec2f,
  @location(4) color: vec4f,
  @location(5) @interpolate(flat) ids: vec4u,
  @location(6) cur: vec4f,
  @location(7) prev: vec4f,
  @location(8) rest: vec3f,
  @location(9) @interpolate(flat) car: u32,
  @location(10) strain: f32,
}

struct SculptedSurface {
  base: vec4f,
  n: vec3f,
  rough: f32,
  metal: f32,
  coat: f32,
  coatR: f32,
  spec: f32,
  f0: vec3f,
  pile: vec3f,
  emissive: vec3f,
  ao: f32,
  aniso: f32,
  wear: f32,
  variance: f32,
}

struct SculptedLighting {
  v: vec3f,
  l: vec3f,
  h: vec3f,
  r: vec3f,
  nv: f32,
  nl: f32,
  nh: f32,
  vh: f32,
  seen: f32,
  studio: f32,
  solar: vec3f,
  sunlight: vec3f,
  ambient: vec3f,
  fill: vec3f,
  sky: vec3f,
  lacquer: vec3f,
  exposure: f32,
  reflGain: f32,
}
`

const SCULPTED_COLOR_ENTRYPOINTS_WGSL = /* wgsl */ `
@vertex fn vs_sculpted(
  @location(0) p: vec3f,
  @location(1) n: vec4f,
  @location(2) t: vec4f,
  @location(3) uv: vec2f,
  @location(4) color: vec4f,
  @location(5) ids: vec4u,
  @builtin(instance_index) car: u32,
) -> SculptedV {
  let boneIdx = min(ids.x, SCULPTED_MAX_BONE_U);
  let bodyPose = sculptedPose[car].bone[0u];
  let pose = sculptedPose[car].bone[boneIdx];
  let deformOn = SCULPTED_CRASH_DEFORM || any(sculptedPose[car].tireDamage > vec4f(0.0));
  var point = p;
  var restPoint = p;
  var restN = n.xyz;
  var restT = t.xyz;
  var deformStrain = 0.0;
  if (deformOn) {
    let deform = vehicleDamageVertex(p, n.xyz, ids, car, bodyPose, pose, sculptedPose[car].tireDamage);
    point = deform.pos;
    restN = deform.normal;
    deformStrain = select(0.0, deform.strain, SCULPTED_CRASH_DEFORM);
    if (SCULPTED_CRASH_DEFORM) {
      restT = vehicleDamageTangent(t.xyz, restN);
    }
  }
  var prevPoint = point;
  if (SCULPTED_CRASH_DEFORM && sculptedCrashMeta[car].crashFlags.z > 0.5) {
    prevPoint = vehicleDamagePrevPosition(p, ids, car, bodyPose, pose, sculptedPose[car].tireDamage, point);
  }
  var st = uv;
  if (ids.z >= 6u) {
    let gear = sculptedPose[car].dash.x;
    if (ids.z == 6u && sculptedPose[car].bulbs.w > 0.5) {
      point = vec3f(0.0);
      restPoint = vec3f(0.0);
      prevPoint = vec3f(0.0);
    }
    if (ids.z == 7u && modelParams.gearShift.w > 0.5) {
      let shift = modelParams.gearShift.xyz * gear;
      point += shift;
      restPoint += shift;
      prevPoint += shift;
    }
    if (ids.z == ${PLATE_VERTEX_ROLE}u && sculptedPose[car].plate.w < 0.5) {
      point = vec3f(0.0);
      restPoint = vec3f(0.0);
      prevPoint = vec3f(0.0);
    }
    if (ids.z >= 8u && ids.z <= 11u && modelParams.glyphUv.w > 0.5) {
      let activeGlyph = f32(ids.z - 8u) == gear;
      st = vec2f(modelParams.glyphUv.x, select(modelParams.glyphUv.y, modelParams.glyphUv.z, activeGlyph));
    }
  }
  let w = pose * vec4f(point, 1.0);
  let cur = u.vp * w;
  let prev = u.prevVP * (sculptedPose[car].last[boneIdx] * vec4f(prevPoint, 1.0));
  return SculptedV(
    vec4f(cur.xy - u.jitter * cur.w, cur.zw),
    w.xyz,
    (pose * vec4f(restN, 0.0)).xyz,
    vec4f((pose * vec4f(restT, 0.0)).xyz, n.w),
    st,
    color,
    vec4u(boneIdx, ids.y, ids.z, ids.w),
    cur,
    prev,
    restPoint * modelParams.scale.x,
    car,
    deformStrain,
  );
}

// Complementary screen-door Interleaved Gradient Noise (IGN) with temporal frame offset.
// Outgoing mesh (mode < 0) keeps mask < cut; incoming mesh (mode > 0) keeps mask >= cut.
// Used exclusively by the dedicated *_dither entry points so settled pipelines contain zero discard.
// Mode -2: no cross-fade, but the car of somebody in passive mode, see-through by as much as the cut says (ghost-look.ts).
// Mode -3: the same one blended, by the entry points *_under and *_ghost once those are made: its solid parts are not
// drawn here, and its glass is thinned.
${GHOST_WGSL}
fn sculptedLodDitherReject(in: SculptedV, lodDither: vec4f) -> bool {
  let mode = lodDither.y;
  let pix = in.position.xy;
  if (mode < -2.5) { return false; }
  if (mode < -1.5) { return ghostGone(pix, lodDither.x, in.n, in.p - u.eye.xyz, lodDither.z); }
  var reject = false;
  if (abs(mode) >= 0.5) {
    let p = floor(pix) + vec2f(5.588238, 5.588238) * lodDither.z;
    let mask = fract(52.9829189 * fract(dot(p, vec2f(0.06711056, 0.00583715))));
    reject = select((mask < lodDither.x), (mask >= lodDither.x), (mode < 0.0));
  }
  return reject;
}

fn sculptedNormal(
  in: SculptedV,
  front: bool,
  m: SculptedMaterial,
  fw: f32,
  crackMod: VehicleGlassCrackMod,
  bulletHoleMod: VehicleGlassBulletHoleMod,
) -> vec3f {
  let viewDir = normalize(u.eye.xyz - in.p);
  var n = normalize(in.n);
  let raw = textureSampleBias(normalTex, albedoSampler, in.uv, u.albedoBias).xyz * 2.0 - 1.0;
  if (abs(in.tangent.w) > 0.5 && m.emission.w > 0.0) {
    let t = normalize(in.tangent.xyz - n * dot(n, in.tangent.xyz));
    let b = cross(n, t) * in.tangent.w;
    n = normalize(n * raw.z + (t * raw.x + b * raw.y) * m.emission.w);
  }
  n *= select(-1.0, 1.0, front);
  // Evaluate all normal-slope hooks unconditionally in uniform control flow (safe for fwidth/textureSample).
  let motion = sculptedPose[in.car].surface;
  let pose = sculptedPose[in.car].bone[in.ids.x];
  let localN = normalize((vec4f(n, 0.0) * pose).xyz);
  let panel = panelUV(in.rest, localN);
  let paintSlope = vehiclePbrPaintNormalSlope(panel, fw, m, motion);
  let weatherSlope = vehiclePbrWeatherNormalSlope(panel, fw, m, motion, dot(n, viewDir));
  if ((m.flags.x > 0.0 || m.optics.y > 0.0) && fw < 0.5 && m.flags.y < 0.5) {
    let glassSlope = clamp(crackMod.normalSlope + bulletHoleMod.normalSlope, vec2f(-0.55), vec2f(0.55));
    let slope = paintSlope + weatherSlope + select(vec2f(0.0), glassSlope, m.optics.y > 0.0);
    n = panelTilt(n, localN, pose, slope);
  }
  return n;
}

fn sculptedBase(in: SculptedV, m: SculptedMaterial) -> vec4f {
  let tex = textureSampleBias(albedoTex, albedoSampler, in.uv, u.albedoBias);
  // A license plate and its holder bind the one-channel lettering atlas here; only vehiclePbrPlateSurface reads it.
  return select(tex, vec4f(1.0), in.ids.z == ${PLATE_VERTEX_ROLE}u) * m.albedo * in.color;
}

// Single-exit PBR lighting composer for predictable Metal AGX compile times.
// Every subsystem hook is invoked unconditionally in uniform control flow so Wave 1-3 authors
// can freely call fwidth, dpdx/dpdy, and textureSample inside their own file.
fn sculptedLit(in: SculptedV, front: bool, glass: bool) -> vec4f {
  let m = sculptedFinish[in.ids.y];
  let base = sculptedBase(in, m);
  let mr = select(
    textureSampleBias(materialTex, albedoSampler, in.uv, u.albedoBias),
    textureSampleLevel(materialTex, paletteSampler, in.uv, 0.0),
    m.flags.z > 0.5,
  );
  let coatRmap = textureSampleLevel(coatRoughTex, paletteSampler, in.uv, 0.0).g;
  let pile = textureSampleLevel(sheenTex, paletteSampler, in.uv, 0.0).rgb * m.pile.rgb;
  let led = select(
    textureSampleBias(emissiveTex, albedoSampler, in.uv, u.albedoBias),
    textureSampleLevel(emissiveTex, paletteSampler, in.uv, 0.0),
    m.flags.z > 0.5,
  );
  let fw = max(length(dpdx(in.rest)), length(dpdy(in.rest)));
  // Glass damage is evaluated once per fragment and shared by the normal tilt and the glass shade (#2266).
  // Each helper returns its zero mod at once on undamaged or non-window surfaces (crack < eps, dash.w < 0.5).
  var crackMod = vehicleDamageGlassCrack(in, m, sculptedPose[in.car].glassCrack, fw);
  if (SCULPTED_CRASH_DEFORM) {
    crackMod = vehicleDamageLampCrack(in, sculptedPose[in.car].lampDamage, fw, crackMod);
  }
  let bulletHoleMod = vehicleDamageGlassBulletHole(in, m, sculptedPose[in.car].dash, fw);
  let n0 = sculptedNormal(in, front, m, fw, crackMod, bulletHoleMod);
  let dx = dpdx(n0);
  let dy = dpdy(n0);
  let variance = min(0.003, (dot(dx, dx) + dot(dy, dy)) * 0.07);
  let spec0 = m.optics.x * select(select(1.0, base.a, m.optics.z > 0.5), mr.a, m.optics.z > 1.5);
  let rough0 = clamp(pow(pow(m.mr.x * mr.g, 4.0) + variance, 0.25), 0.055, 1.0);
  let metal0 = m.mr.y * mr.b;
  let coat0 = m.mr.z * mix(1.0, mr.r, m.optics.w);
  let coatR0 = clamp(pow(pow(m.mr.w * coatRmap, 4.0) + variance, 0.25), 0.065, 1.0);
  let f0_0 = mix(vec3f(spec0), base.rgb, metal0);

  var surf = SculptedSurface(
    base,
    n0,
    rough0,
    metal0,
    coat0,
    coatR0,
    spec0,
    f0_0,
    pile,
    m.emission.rgb * led.rgb,
    1.0,
    0.0,
    in.strain,
    variance,
  );

  let bulbs = sculptedPose[in.car].bulbs;
  let motion = sculptedPose[in.car].surface;
  let rotorHeat = sculptedPose[in.car].rotor;
  let paintColor = sculptedPose[in.car].paintColor;
  let paintFinish = sculptedPose[in.car].paintFinish;
  let lampDamage = sculptedPose[in.car].lampDamage;
  let tireDamage = sculptedPose[in.car].tireDamage;

  let cabin = m.flags.y > 0.5;
  surf = vehiclePbrPaintSurface(in, m, surf, fw, paintColor, paintFinish);
  surf = vehiclePbrPlateSurface(in, m, surf, bulbs);
  surf = vehiclePbrInteriorSurface(in, m, surf, fw);
  surf = vehiclePbrWheelSurface(in, m, surf, fw, motion, rotorHeat, tireDamage);
  if (!glass && SCULPTED_CRASH_DEFORM) {
    surf = vehicleDamagePaintWear(in, m, surf, fw);
    surf = vehicleDamageLampWear(in, surf, crackMod);
    surf = vehicleDamageChar(in, surf, fw);
  }
  surf = vehiclePbrWeatherSurface(in, m, surf, fw, motion);

  let n = surf.n;
  let v = normalize(u.eye.xyz - in.p);
  let l = u.sun.xyz;
  let h = (l + v) * inverseSqrt(max(1e-7, dot(l + v, l + v)));
  let nv = clamp(dot(n, v), 0.001, 1.0);
  let nl = max(dot(n, l), 0.0);
  let nh = clamp(dot(n, h), 0.0, 1.0);
  let vh = clamp(dot(v, h), 0.0, 1.0);
  let seen = litSunSeen(in.p, n);
  let studio = 1.0 - min(tubeLights.header.w, 1.0) * 0.9;
  let solar = u.sunColour.rgb * u.sun.w * knobs.lighting0.y * PI * studio;
  let ambient = litAmbient(n, v, nl * seen, l, u.ambient.rgb) * knobs.lighting0.z * studio;
  let r = reflect(-v, n);
  let env = litEnv(n, v, r, l, solar, ambient, surf.rough, surf.coatR, in.rest.y);
  let ibl = knobs.lamps0.w * studio;
  var sky = env.skyBase * env.specAO * ibl;
  var lacquer = env.skyCoat * env.coatAO * ibl;
  var fill = env.fill;
  if (tubeLights.header.y > 0.15) {
    sky = ambient * ibl + (evalStudioSoftboxes(in.p, r, surf.rough) + vec3f(0.08 * surf.metal)) * knobs.lamps0.w * knobs.lighting0.w;
    lacquer = ambient * ibl + evalStudioSoftboxes(in.p, r, surf.coatR) * knobs.lamps0.w * knobs.lighting0.w;
  } else if (cabin && !glass) {
    // The street probe is traced outside the car. Shelter before the sheen and the spec lobes read it (#2212).
    let soft = vehiclePbrCabinSoftness(surf.rough, surf.metal);
    // A thin coat on hide or plastic is part of that finish; a thick one (piano black) is judged by its own roughness.
    let softCoat = max(vehiclePbrCabinSoftness(surf.coatR, 0.0), soft * (1.0 - smoothstep(0.15, 0.45, surf.coat)));
    sky = vehiclePbrCabinProbe(sky, env.fill * ibl, soft);
    lacquer = vehiclePbrCabinProbe(lacquer, env.fill * ibl, softCoat);
    fill = mix(env.fill, vehiclePbrCabinNeutral(env.fill), soft);
  }
  let exposure = u.ambient.w * knobs.lighting0.x;
  let reflGain = knobs.paint1.y;
  let sunlight = solar * nl * seen;
  let directF = schlickF(vh, surf.f0);
  let envF = schlickRoughF(nv, surf.f0, surf.rough);
  let clearF = schlickF(nv, vec3f(0.04)).r * surf.coat;
  let trans = 1.0 - clearF;
  let diffuse = surf.base.rgb * (1.0 - surf.metal);
  let directSpec = directF * ggxSpec(surf.rough, nv, nl, nh);
  let directCoat = surf.coat * schlickF(vh, vec3f(0.04)) * ggxSpec(surf.coatR, nv, nl, nh);
  let skySpec = sky * envF;
  let coatSpec = lacquer * clearF;

  let litEnvState = SculptedLighting(
    v,
    l,
    h,
    r,
    nv,
    nl,
    nh,
    vh,
    seen,
    studio,
    solar,
    sunlight,
    ambient,
    fill,
    sky,
    lacquer,
    exposure,
    reflGain,
  );

  var outColor = vec4f(0.0, 0.0, 0.0, 1.0);
  if (glass) {
    outColor = vehiclePbrGlassShade(
      in,
      m,
      surf,
      litEnvState,
      fw,
      envF,
      directSpec,
      directCoat,
      skySpec,
      coatSpec,
      bulbs,
      crackMod,
      bulletHoleMod,
      lampDamage,
    );
    if (SCULPTED_CRASH_DEFORM) {
      // Fire takes what is left of the lamp lenses too: a burnt-out car draws no glass at all (#2590).
      outColor *= 1.0 - clamp(sculptedCrashMeta[in.car].crashFlags.w - 1.0, 0.0, 1.0);
    }
  } else {
    var em = vehiclePbrLampEmissive(in, m, surf.emissive, fw, bulbs, lampDamage);
    em += vehiclePbrRotorEmissive(in, rotorHeat);
    var local = litLocal(in.p, n, -v, diffuse, surf.rough, surf.coat);
    if (cabin) {
      local = vehiclePbrCabinShelter(local, exposure, m.flags.z > 0.5, false);
    }
    let occlusion = vehiclePbrCabinOcclusion(in, m) * surf.ao;
    let directTransmission = trans * (1.0 - surf.coat * schlickF(nl, vec3f(0.04)).r);
    let sunTerm = sunlight * ((diffuse * (1.0 - directF) / PI + directSpec * reflGain) * directTransmission + directCoat * reflGain);
    let indirect = fill * diffuse * (1.0 - envF) * trans * (1.0 - surf.coat * 0.04);
    let sheen = vehiclePbrInteriorSheen(surf, litEnvState, m);
    let reflections = (skySpec * trans * trans + coatSpec) * reflGain;
    let tubes = evalTubeLights(in.p, n, -v, surf.base.rgb, surf.rough, surf.metal, 0.0, 0.0) * knobs.lighting0.w * 0.275;
    var lit = sunTerm * select(1.0, 0.22, cabin) + (indirect + sheen + reflections + tubes + local) * occlusion;
    lit = vehiclePbrPaintRadiance(in, m, surf, litEnvState, lit, paintFinish);
    outColor = vec4f(max(vec3f(0.0), (lit + em) * exposure), 1.0);
  }
  return outColor;
}

// ── Settled Early-Z entry points (guaranteed zero discard statements) ────────
@fragment fn fs_sculpted(in: SculptedV, @builtin(front_facing) front: bool) -> @location(0) vec4f {
  return sculptedLit(in, front, false);
}

@fragment fn fs_sculpted_vel(in: SculptedV, @builtin(front_facing) front: bool) -> LitVelOut {
  let color = sculptedLit(in, front, false);
  var velocity = vec2f(0.0);
  if (u.eye.w > 0.5 && min(in.prev.w, in.cur.w) > 0.0001) {
    velocity = (in.prev.xy / in.prev.w - in.cur.xy / in.cur.w) * vec2f(0.5, -0.5);
  }
  return LitVelOut(color, velocity);
}

@fragment fn fs_sculpted_glass(in: SculptedV, @builtin(front_facing) front: bool) -> @location(0) vec4f {
  return sculptedLit(in, front, true);
}

@fragment fn fs_sculpted_glass_vel(in: SculptedV, @builtin(front_facing) front: bool) -> LitVelOut {
  return LitVelOut(sculptedLit(in, front, true), vec2f(0.0));
}

@fragment fn fs_sculpted_aux(in: SculptedV) -> @location(0) vec4f {
  return vec4f(clamp(sculptedBase(in, sculptedFinish[in.ids.y]).rgb, vec3f(0.25), vec3f(1.0)), 0.0);
}

// ── Active LOD cross-fade entry points (complementary IGN dither after uniform shading) ──
fn sculptedBlended(in: SculptedV) -> bool { return sculptedPose[in.car].lodDither.y < -2.5; }
// (Thinner than a person: it is big enough to be seen all the same, and most of what one sees of it from the street, its bonnet and roof, is seen edge-on.)
fn sculptedGhostCover(in: SculptedV) -> f32 {
  let ghost = sculptedPose[in.car].lodDither.x;
  return ghostCover(ghost, in.n, in.p - u.eye.xyz) - 0.2 * clamp(ghost, 0.0, 1.0);
}
fn sculptedVelocity(in: SculptedV) -> vec2f {
  if (u.eye.w > 0.5 && min(in.prev.w, in.cur.w) > 0.0001) { return (in.prev.xy / in.prev.w - in.cur.xy / in.cur.w) * vec2f(0.5, -0.5); }
  return vec2f(0.0);
}
// A ghost's car: its depth alone, then its nearest surface once, blended over what stands behind (premultiplied, as the glass).
@fragment fn fs_sculpted_under(in: SculptedV) { if (!sculptedBlended(in)) { discard; } }
@fragment fn fs_sculpted_ghost(in: SculptedV, @builtin(front_facing) front: bool) -> @location(0) vec4f {
  let color = sculptedLit(in, front, false);
  if (!sculptedBlended(in)) { discard; }
  return vec4f(color.rgb, 1.0) * sculptedGhostCover(in);
}
@fragment fn fs_sculpted_ghost_vel(in: SculptedV, @builtin(front_facing) front: bool) -> LitVelOut {
  let color = sculptedLit(in, front, false);
  if (!sculptedBlended(in)) { discard; }
  return LitVelOut(vec4f(color.rgb, 1.0) * sculptedGhostCover(in), sculptedVelocity(in));
}
@fragment fn fs_sculpted_dither(in: SculptedV, @builtin(front_facing) front: bool) -> @location(0) vec4f {
  let color = sculptedLit(in, front, false);
  if (sculptedBlended(in) || sculptedLodDitherReject(in, sculptedPose[in.car].lodDither)) { discard; }
  return color;
}

@fragment fn fs_sculpted_vel_dither(in: SculptedV, @builtin(front_facing) front: bool) -> LitVelOut {
  let color = sculptedLit(in, front, false);
  if (sculptedBlended(in) || sculptedLodDitherReject(in, sculptedPose[in.car].lodDither)) { discard; }
  var velocity = vec2f(0.0);
  if (u.eye.w > 0.5 && min(in.prev.w, in.cur.w) > 0.0001) {
    velocity = (in.prev.xy / in.prev.w - in.cur.xy / in.cur.w) * vec2f(0.5, -0.5);
  }
  return LitVelOut(color, velocity);
}

@fragment fn fs_sculpted_glass_dither(in: SculptedV, @builtin(front_facing) front: bool) -> @location(0) vec4f {
  let color = sculptedLit(in, front, true);
  if (sculptedLodDitherReject(in, sculptedPose[in.car].lodDither)) { discard; }
  return color * select(1.0, sculptedGhostCover(in), sculptedBlended(in));
}

@fragment fn fs_sculpted_glass_vel_dither(in: SculptedV, @builtin(front_facing) front: bool) -> LitVelOut {
  let color = sculptedLit(in, front, true);
  if (sculptedLodDitherReject(in, sculptedPose[in.car].lodDither)) { discard; }
  return LitVelOut(color * select(1.0, sculptedGhostCover(in), sculptedBlended(in)), vec2f(0.0));
}

@fragment fn fs_sculpted_aux_dither(in: SculptedV) -> @location(0) vec4f {
  let out = vec4f(clamp(sculptedBase(in, sculptedFinish[in.ids.y]).rgb, vec3f(0.25), vec3f(1.0)), 0.0);
  if (sculptedLodDitherReject(in, sculptedPose[in.car].lodDither)) { discard; }
  return out;
}

// ── Workbench / Car Podium reflected-floor clip & flat role-ID debug entry points ──
@fragment fn fs_sculpted_clip(in: SculptedV, @builtin(front_facing) front: bool) -> @location(0) vec4f {
  let color = sculptedLit(in, front, false);
  if (in.p.y < u.clipState.x) { discard; }
  return color;
}

@fragment fn fs_sculpted_glass_clip(in: SculptedV, @builtin(front_facing) front: bool) -> @location(0) vec4f {
  let color = sculptedLit(in, front, true);
  if (in.p.y < u.clipState.x) { discard; }
  return color;
}

fn sculptedRoleColor(in: SculptedV, glass: bool) -> vec4f {
  let m = sculptedFinish[in.ids.y];
  let isCabin = m.flags.y > 0.5;
  let isPaint = m.flags.x > 0.5 && !isCabin && m.optics.y <= 0.001;
  let isWheel = (in.ids.x >= 3u && in.ids.x < 11u) || (in.ids.x >= 16u && in.ids.x < 20u);
  let isLamp = !isCabin && (
    (in.ids.z >= 1u && in.ids.z <= 3u) ||
    (m.flags.w >= 2.0 && m.flags.w <= 5.0)
  );
  let isWindow = (glass || m.flags.w == 1.0) && !isLamp && m.flags.w != 6.0 && m.flags.w != 7.0;
  var col = vec3f(0.23, 0.37, 0.71);
  if (m.mr.y >= 0.5) { col = vec3f(0.54, 0.57, 0.65); }
  if (isPaint) { col = vec3f(0.85, 0.21, 0.24); }
  if (isWheel) { col = vec3f(0.34, 0.32, 0.30); }
  if (isCabin) { col = vec3f(0.38, 0.24, 0.16); }
  if (isLamp) { col = vec3f(1.0, 0.67, 0.13); }
  if (isWindow) { col = vec3f(0.08, 0.65, 0.76); }
  return vec4f(col, 1.0);
}

@fragment fn fs_sculpted_role(in: SculptedV) -> @location(0) vec4f {
  return sculptedRoleColor(in, false);
}

@fragment fn fs_sculpted_role_vel(in: SculptedV) -> LitVelOut {
  return LitVelOut(sculptedRoleColor(in, false), vec2f(0.0));
}

@fragment fn fs_sculpted_role_glass(in: SculptedV) -> @location(0) vec4f {
  return sculptedRoleColor(in, true);
}

@fragment fn fs_sculpted_role_glass_vel(in: SculptedV) -> LitVelOut {
  return LitVelOut(sculptedRoleColor(in, true), vec2f(0.0));
}
`

export interface SculptedShaderModules {
  readonly damageVertex: string
  readonly damage: string
  readonly damagePrevVertex?: string
  readonly paint: string
  readonly plate: string
  readonly interior: string
  readonly wheels: string
  readonly lights: string
  readonly glass: string
}

export interface ComposedSculptedShaders {
  readonly color: string
  readonly shadow: string
}

function stripWgslFn(wgsl: string, fnName: string): string {
  const re = new RegExp(`(?:^|\\n)\\s*fn\\s+${fnName}\\s*\\(`)
  const m = re.exec(wgsl)
  if (!m) return wgsl
  const start = m.index
  const open = wgsl.indexOf('{', m.index + m[0].length)
  if (open < 0) return wgsl
  let depth = 0
  for (let i = open; i < wgsl.length; i++) {
    if (wgsl[i] === '{') depth++
    else if (wgsl[i] === '}' && --depth === 0) {
      return wgsl.slice(0, start) + wgsl.slice(i + 1)
    }
  }
  return wgsl
}

/**
 * Composes deterministic COLOR & SHADOW WGSL modules from the 7 PBR/damage hook files.
 * Optional `overrides` support unit-testing modular composition without mutating production WGSL.
 */
export function composeSculptedCarShaders(
  overrides: Partial<SculptedShaderModules> = {},
): ComposedSculptedShaders {
  const damageVertex = overrides.damageVertex ?? VEHICLE_DAMAGE_VERTEX_WGSL
  let damage = overrides.damage ?? VEHICLE_DAMAGE_WGSL
  if (overrides.damagePrevVertex !== undefined && overrides.damage === undefined) {
    damage = stripWgslFn(damage, 'vehicleDamagePrevPosition')
  }
  const damagePrevVertex =
    overrides.damagePrevVertex !== undefined
      ? overrides.damagePrevVertex
      : HAS_PREV_VERTEX_FN_RE.test(damage)
        ? ''
        : SCULPTED_DAMAGE_PREV_VERTEX_FALLBACK_WGSL
  const damageTangent = HAS_TANGENT_FN_RE.test(damage) ? '' : SCULPTED_DAMAGE_TANGENT_FALLBACK_WGSL
  const paint = overrides.paint ?? VEHICLE_PBR_PAINT_WGSL
  const plate = overrides.plate ?? VEHICLE_PBR_PLATE_WGSL
  const interior = overrides.interior ?? VEHICLE_PBR_INTERIOR_WGSL
  const wheels = overrides.wheels ?? VEHICLE_PBR_WHEELS_WGSL
  const lights = overrides.lights ?? VEHICLE_PBR_LIGHTS_WGSL
  const glass = overrides.glass ?? VEHICLE_PBR_GLASS_WGSL

  const shadow =
    HUSK_SHADOW_WGSL +
    SCULPTED_POSE_WGSL +
    SCULPTED_CRASH_META_WGSL +
    damageVertex +
    SCULPTED_SHADOW_ENTRY_WGSL

  const color =
    LIT_INSTANCED_SHADER_WGSL +
    HUSK_WORLD_WGSL +
    SCULPTED_POSE_WGSL +
    SCULPTED_CRASH_META_WGSL +
    SCULPTED_COLOR_HEADER_WGSL +
    damage +
    damagePrevVertex +
    damageTangent +
    paint +
    plate +
    interior +
    wheels +
    lights +
    glass +
    SCULPTED_COLOR_ENTRYPOINTS_WGSL

  return { color, shadow }
}
