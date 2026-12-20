// Vehicle-agnostic glTF 2.0 PBR WGSL shader for sculpted cars (#2162).
// Reuses the engine's camera, sun shadow, sky SH, environment probe, exposure, studio softboxes,
// local street lights, GGX helpers, and rain/lacquer surface micro-detail.
// Zero vehicle-specific coordinates or constants live here: scale, display geometry, and gear
// indicator UVs are supplied per model via `SculptedModelParams` (@group(0) @binding(21)).
import { HUSK_SHADOW_WGSL, HUSK_WORLD_WGSL } from './husk-view.ts'
import { LIT_INSTANCED_SHADER_WGSL } from './oracle-glb.ts'

const SCULPTED_POSE_WGSL = /* wgsl */ `
struct SculptedPose {
  bone: array<mat4x4f, 16>,
  last: array<mat4x4f, 16>,
  bulbs: vec4f,
  surface: vec4f,
  rotor: vec4f,
  dash: vec4f,
}
`

export const SCULPTED_CAR_SHADOW_WGSL = HUSK_SHADOW_WGSL + SCULPTED_POSE_WGSL + /* wgsl */ `
@group(1) @binding(4) var<storage, read> shadowSculptedCars: array<SculptedPose>;

@vertex fn vs_sculpted_shadow(
  @location(0) p: vec3f,
  @location(5) ids: vec4u,
  @builtin(instance_index) car: u32,
) -> @builtin(position) vec4f {
  let point = shadowSculptedCars[car].bone[min(ids.x, 15u)] * vec4f(p, 1.0);
  return huskShadowProject(point.xyz);
}
`

export const SCULPTED_CAR_COLOR_WGSL = LIT_INSTANCED_SHADER_WGSL + HUSK_WORLD_WGSL + SCULPTED_POSE_WGSL + /* wgsl */ `
struct SculptedMaterial {
  albedo: vec4f,
  mr: vec4f,
  emission: vec4f,
  optics: vec4f,
  pile: vec4f,
  flags: vec4f,
}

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
}

@vertex fn vs_sculpted(
  @location(0) p: vec3f,
  @location(1) n: vec4f,
  @location(2) t: vec4f,
  @location(3) uv: vec2f,
  @location(4) color: vec4f,
  @location(5) ids: vec4u,
  @builtin(instance_index) car: u32,
) -> SculptedV {
  let boneIdx = min(ids.x, 15u);
  let pose = sculptedPose[car].bone[boneIdx];
  var point = p;
  var st = uv;
  if (ids.z >= 6u) {
    let gear = sculptedPose[car].dash.x;
    if (ids.z == 6u && sculptedPose[car].bulbs.w > 0.5) {
      point = vec3f(0.0);
    }
    if (ids.z == 7u && modelParams.gearShift.w > 0.5) {
      point += modelParams.gearShift.xyz * gear;
    }
    if (ids.z >= 8u && modelParams.glyphUv.w > 0.5) {
      let activeGlyph = f32(ids.z - 8u) == gear;
      st = vec2f(modelParams.glyphUv.x, select(modelParams.glyphUv.y, modelParams.glyphUv.z, activeGlyph));
    }
  }
  let w = pose * vec4f(point, 1.0);
  let cur = u.vp * w;
  let prev = u.prevVP * (sculptedPose[car].last[boneIdx] * vec4f(point, 1.0));
  return SculptedV(
    vec4f(cur.xy - u.jitter * cur.w, cur.zw),
    w.xyz,
    (pose * vec4f(n.xyz, 0.0)).xyz,
    vec4f((pose * vec4f(t.xyz, 0.0)).xyz, n.w),
    st,
    color,
    vec4u(boneIdx, ids.y, ids.z, car),
    cur,
    prev,
    point * modelParams.scale.x,
  );
}

// Branchless bit-packed 7-segment digit mask (avoids dynamically-indexed local var arrays on Metal).
fn sculptedDigitBits(val: u32) -> u32 {
  let w0 = 63u | (6u << 7u) | (91u << 14u) | (79u << 21u);
  let w1 = 102u | (109u << 7u) | (125u << 14u) | (7u << 21u);
  let w2 = 127u | (111u << 7u);
  let word = select(select(w2, w1, val < 8u), w0, val < 4u);
  return (word >> ((val & 3u) * 7u)) & 127u;
}

// Generic 7-segment numeric readout in display-local millimetres, scaled to manifest display height.
fn sculptedSevenSeg(xy: vec2f, value: u32, centerY: f32, halfHeight: f32, footprint: f32) -> f32 {
  let digits = select(select(1u, 2u, value > 9u), 3u, value > 99u);
  let scale = 19.0 / max(halfHeight, 1.0);
  let sx = xy.x * scale;
  let sy = (xy.y - centerY) * scale;
  let stepX = select(23.2, 16.2, digits == 3u);
  let col = clamp(i32(floor(sx / stepX + f32(digits) * 0.5)), 0, i32(digits) - 1);
  let place = digits - 1u - u32(col);
  let val = (value / select(select(1u, 10u, place == 1u), 100u, place == 2u)) % 10u;
  let bits = sculptedDigitBits(val);
  let center = (f32(col) + 0.5 - f32(digits) * 0.5) * stepX;
  let x = sx - center;
  let y = sy;
  let hw = stepX * 0.316;
  let r = select(1.94, 1.62, digits == 3u);
  let a = max(0.16, min(2.2, footprint * scale * 0.5));
  let hmask = select(select(8u, 1u, y > 0.0), 64u, abs(y) < 7.4);
  let vmask = select(select(16u, 4u, x > 0.0), select(32u, 2u, x > 0.0), y > 0.0);
  let dh = length(vec2f(max(abs(x) - hw + 0.68, 0.0), min(abs(y), abs(abs(y) - 14.8))));
  let dv = length(vec2f(abs(x) - hw, max(abs(abs(y) - 7.4) - 6.33, 0.0)));
  let d = min(select(99.0, dh, (bits & hmask) != 0u), select(99.0, dv, (bits & vmask) != 0u));
  return 1.0 - smoothstep(r - a, r + a, d);
}

fn sculptedNormal(in: SculptedV, front: bool, m: SculptedMaterial, fw: f32) -> vec3f {
  let viewDir = normalize(u.eye.xyz - in.p);
  var n = normalize(in.n);
  let raw = textureSampleBias(normalTex, albedoSampler, in.uv, u.albedoBias).xyz * 2.0 - 1.0;
  if (abs(in.tangent.w) > 0.5 && m.emission.w > 0.0) {
    let t = normalize(in.tangent.xyz - n * dot(n, in.tangent.xyz));
    let b = cross(n, t) * in.tangent.w;
    n = normalize(n * raw.z + (t * raw.x + b * raw.y) * m.emission.w);
  }
  n *= select(-1.0, 1.0, front);
  if ((m.flags.x > 0.0 || m.optics.y > 0.0) && fw < 0.5 && m.flags.y < 0.5) {
    let motion = sculptedPose[in.ids.w].surface;
    let pose = sculptedPose[in.ids.w].bone[in.ids.x];
    let localN = normalize((vec4f(n, 0.0) * pose).xyz);
    let panel = panelUV(in.rest, localN);
    var slope = vec2f(0.0);
    if (m.flags.x > 0.0) {
      slope = lacquerSlope(panel, fw) * 0.035;
    }
    if (motion.w > 0.001) {
      let drop = rainSlope(panel, fw, motion.y, motion.w);
      slope += select(drop, wetPaneSlope(drop, dot(n, viewDir)), m.optics.y > 0.0);
    }
    n = panelTilt(n, localN, pose, slope);
  }
  return n;
}

fn sculptedBase(in: SculptedV, m: SculptedMaterial) -> vec4f {
  return textureSampleBias(albedoTex, albedoSampler, in.uv, u.albedoBias) * m.albedo * in.color;
}

// Soft luminance shoulder attenuating unoccluded local street/headlight beams inside the cabin.
fn sculptedCabinShelter(light: vec3f, exposure: f32, panel: bool, crystal: bool) -> vec3f {
  let peak = max(light.x, max(light.y, light.z)) * exposure;
  let transmission = select(select(0.30, 0.12, panel), 0.075, crystal);
  let limit = select(select(0.215, 0.047, panel), 0.018, crystal);
  return light * (transmission / (1.0 + peak * (transmission / limit)));
}

// Single-exit PBR lighting helper for predictable Metal AGX compile times.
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
  let n = sculptedNormal(in, front, m, fw);
  let dx = dpdx(n);
  let dy = dpdy(n);
  let variance = min(0.003, (dot(dx, dx) + dot(dy, dy)) * 0.07);
  let cabin = m.flags.y > 0.5;
  let v = normalize(u.eye.xyz - in.p);
  let l = u.sun.xyz;
  let h = (l + v) * inverseSqrt(max(1e-7, dot(l + v, l + v)));
  let nv = clamp(dot(n, v), 0.001, 1.0);
  let nl = max(dot(n, l), 0.0);
  let nh = clamp(dot(n, h), 0.0, 1.0);
  let vh = clamp(dot(v, h), 0.0, 1.0);
  let spec = m.optics.x * select(select(1.0, base.a, m.optics.z > 0.5), mr.a, m.optics.z > 1.5);
  let rough = clamp(pow(pow(m.mr.x * mr.g, 4.0) + variance, 0.25), 0.055, 1.0);
  let metal = m.mr.y * mr.b;
  let coat = m.mr.z * mix(1.0, mr.r, m.optics.w);
  let coatR = clamp(pow(pow(m.mr.w * coatRmap, 4.0) + variance, 0.25), 0.065, 1.0);
  let f0 = mix(vec3f(spec), base.rgb, metal);
  let seen = litSunSeen(in.p, n);
  let studio = 1.0 - min(tubeLights.header.w, 1.0) * 0.9;
  let solar = u.sunColour.rgb * u.sun.w * knobs.lighting0.y * PI * studio;
  let ambient = litAmbient(n, v, nl * seen, l, u.ambient.rgb) * knobs.lighting0.z * studio;
  let r = reflect(-v, n);
  let env = litEnv(n, v, r, l, solar, ambient, rough, coatR, in.rest.y);
  let ibl = knobs.lamps0.w * studio;
  var sky = env.skyBase * env.specAO * ibl;
  var lacquer = env.skyCoat * env.coatAO * ibl;
  if (tubeLights.header.y > 0.15) {
    sky = ambient * ibl + (evalStudioSoftboxes(in.p, r, rough) + vec3f(0.08 * metal)) * knobs.lamps0.w * knobs.lighting0.w;
    lacquer = ambient * ibl + evalStudioSoftboxes(in.p, r, coatR) * knobs.lamps0.w * knobs.lighting0.w;
  }
  let exposure = u.ambient.w * knobs.lighting0.x;
  let reflGain = knobs.paint1.y;
  let sunlight = solar * nl * seen;
  let directF = schlickF(vh, f0);
  let envF = schlickRoughF(nv, f0, rough);
  let clearF = schlickF(nv, vec3f(0.04)).r * coat;
  let trans = 1.0 - clearF;
  let diffuse = base.rgb * (1.0 - metal);
  let directSpec = directF * ggxSpec(rough, nv, nl, nh);
  let directCoat = coat * schlickF(vh, vec3f(0.04)) * ggxSpec(coatR, nv, nl, nh);
  let skySpec = sky * envF;
  let coatSpec = lacquer * clearF;
  let bulbs = sculptedPose[in.ids.w].bulbs;

  var outColor = vec4f(0.0, 0.0, 0.0, 1.0);
  if (glass) {
    let window = m.flags.w == 1.0;
    let projector = m.flags.w == 2.0;
    let alpha = clamp(1.0 - (1.0 - envF.g) * m.optics.y * select(0.988, 0.835, window), 0.025, 0.94);
    let tint = mix(vec3f(0.017, 0.025, 0.031), base.rgb * 0.08, select(0.28, 1.0, projector));
    let glassBody = tint * (ambient + sunlight / PI) * alpha;
    let reflection = skySpec + coatSpec + sunlight * (directSpec + directCoat) + evalTubeGlass(in.p, n, -v, envF.g) * knobs.lighting0.w;
    let beam = select(vec3f(0.0), vec3f(0.9, 0.965, 1.0) * bulbs.x * 4.6, projector && in.ids.z == 1u);
    var glassLit = litLocal(in.p, n, -v, tint * 0.1, rough, 0.45);
    if (cabin) {
      glassLit = sculptedCabinShelter(glassLit, exposure, false, true);
    }
    let rad = (glassBody + reflection * reflGain + glassLit * 0.6 + beam) * exposure;
    outColor = vec4f(rad, alpha);
  } else {
    var em = m.emission.rgb * led.rgb;
    if (cabin && bulbs.w > 0.5 && m.flags.z > 0.5 && modelParams.displayOrigin.w > 0.5) {
      let q = (in.rest * modelParams.scale.y - modelParams.displayOrigin.xyz) * 1000.0;
      let planeDist = abs(dot(modelParams.displayPlane.xyz, q) + modelParams.displayPlane.w);
      if (
        abs(q.z) < modelParams.displayBounds.x &&
        abs(q.y - modelParams.displayBounds.y) < modelParams.displayBounds.z &&
        planeDist < modelParams.displayBounds.w
      ) {
        em += modelParams.displayColor.rgb * sculptedSevenSeg(
          q.zy,
          u32(bulbs.w),
          modelParams.displayBounds.y,
          modelParams.displayBounds.z,
          fw * modelParams.scale.z,
        );
      }
    }
    if (in.ids.z == 1u) {
      em *= 0.62 + 0.42 * bulbs.x;
    }
    if (in.ids.z == 2u) {
      if (m.flags.w == 3.0) { em *= 0.55 + 1.35 * min(bulbs.x, 1.0) + 5.5 * bulbs.y; }
      if (m.flags.w == 4.0) { em *= 0.66 + min(bulbs.x, 1.0) + 1.9 * bulbs.y; }
      if (m.flags.w == 5.0) { em += vec3f(1.0, 0.985, 0.95) * bulbs.z * 4.4; }
    }
    if (in.ids.z == 3u) {
      em *= 0.28 + 0.53 * min(bulbs.x, 1.0);
    }
    if (in.ids.z == 4u) {
      let cornerIdx = select(0u, min((in.ids.x - 3u) / 2u, 3u), in.ids.x >= 3u);
      let heat = sculptedPose[in.ids.w].rotor[cornerIdx];
      em += vec3f(1.0, 0.135, 0.01) * smoothstep(0.46, 1.0, heat) * 1.85;
    }
    var local = litLocal(in.p, n, -v, diffuse, rough, coat);
    if (cabin) {
      local = sculptedCabinShelter(local, exposure, m.flags.z > 0.5, false);
    }
    let cabinHeight = smoothstep(12.0, 44.0, in.rest.y);
    let occlusion = select(1.0, 0.32 + 0.36 * cabinHeight, cabin);
    let directTransmission = trans * (1.0 - coat * schlickF(nl, vec3f(0.04)).r);
    let sunTerm = sunlight * ((diffuse * (1.0 - directF) / PI + directSpec * reflGain) * directTransmission + directCoat * reflGain);
    let indirect = env.fill * diffuse * (1.0 - envF) * trans * (1.0 - coat * 0.04);
    let sheen = pile * pow(1.0 - nv, 2.0) * (env.fill + sunlight * 0.30);
    let reflections = (skySpec * trans * trans + coatSpec) * reflGain;
    let tubes = evalTubeLights(in.p, n, -v, base.rgb, rough, metal, 0.0, 0.0) * knobs.lighting0.w * 0.275;
    let lit = sunTerm * select(1.0, 0.22, cabin) + (indirect + sheen + reflections + tubes + local) * occlusion;
    outColor = vec4f(max(vec3f(0.0), (lit + em) * exposure), 1.0);
  }
  return outColor;
}

@fragment fn fs_sculpted(in: SculptedV, @builtin(front_facing) front: bool) -> @location(0) vec4f {
  return sculptedLit(in, front, false);
}

@fragment fn fs_sculpted_vel(in: SculptedV, @builtin(front_facing) front: bool) -> LitVelOut {
  var velocity = vec2f(0.0);
  if (u.eye.w > 0.5 && min(in.prev.w, in.cur.w) > 0.0001) {
    velocity = (in.prev.xy / in.prev.w - in.cur.xy / in.cur.w) * vec2f(0.5, -0.5);
  }
  return LitVelOut(sculptedLit(in, front, false), velocity);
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
`
