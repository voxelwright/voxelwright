// Animated 3D mechanical wheels for driven vehicles (#27): raw WebGPU instanced pass.
// Draws smooth tyres (rounded shoulders, lettered sidewalls, treaded crowns), alloy rims with shaped spokes in each
// vehicle's own style, fixed brake calipers, and rotating brake rotors that glow orange-red under sustained hard braking.
// Zero GPU work when no drivable wheeled vehicle is visible.
import { DEVICE } from './bay.ts'
import { DEPTH, FAR, NEAR, shader, viewProjection, type Target } from '../probe/gpu.ts'
import { crashGridShown, crashPointCpu, type CrashGridShown, type DeformState } from './crash-field.ts'
import { stepVehicleSurface, type VehicleSurface } from './vehicle-surface.ts'
import { HUSK_ENV_STRUCT_WGSL, HUSK_ENV_WORDS, HUSK_PBR_WGSL, type HuskEnvProbe, type HuskSkySh } from './husk-materials.ts'
import type { Foot, Motor, WheelLook } from './living.ts'
import { GLOBALS, GLOBALS_BYTES, LIGHT, SUNLIT, VELOCITY_FORMAT, type OverlayTemporal, type View } from './march.ts'
import { NIGHT_SURFACE_WGSL, SKY_IRRADIANCE_WGSL } from './march-shade-wgsl.ts'
import { LOCAL_LIGHTS_STRUCT, localLightsEval } from './lights.ts'
import { GI_ENV_BRDF_WGSL } from './gi/sample.ts'
import { TUBE_LIGHTS_BYTES, TUBE_LIGHTS_EVAL_WGSL, TUBE_LIGHTS_STRUCT } from './tube-lights.ts'
import { carveWheelWells, drawsWheels, fillTyres, filterCarvedSurface, rimMetal, rollsOnCarWheels, stripTyres, type FootProfile, type WheelProfile } from './wheel-carve.ts'
import { getCachedWheelPack, isValidWheelId, loadWheelPack, onWheelPackLoaded, type DecodedWheelPack, type WheelPackLodData } from './wheel-pack.ts'
import { releaseBuffer } from './wasm.ts'
import { LIP_OVER_SEAT, TYRE_CROWN } from './wheel-spec.ts'
import { createRenderPipeline, createRenderPipelineAsync } from './pipeline-registry.ts'
import { huskStreet } from './husk-car.ts'
import { ENV_PROBE_LOBE_WGSL } from './vehicle-pbr-interior.ts'

export { carveWheelWells, fillTyres, filterCarvedSurface, rimMetal, drawsWheels, rollsOnCarWheels, stripTyres, type FootProfile, type WheelProfile }

/** Wheels drawn at once: 64 cars, so sleeping street cars drawn as their mesh (street-mesh.ts, within 80 m) keep theirs. */
const MAX_WHEELS = 256
/** Maximum cached 3-LOD wheel GPU mesh sets on phones before evicting least-recently-used idle sets (#544). */
export const PHONE_MAX_WHEEL_MESHES = 8
const VERT_FLOATS = 15 // pos(3), normal(3), color(3), meta(4: spins, glowWeight, metallic, rough), finish(2: kind, along)
const INST_FLOATS = 32 // centerR(4), axisXW(4), axisYRoll(4), axisZHeat(4), prevCenterValid(4), prevAxLeft(4), prevAyRoll(4), prevAzPad(4)
const UNIFORM_BYTES = 192 // 48 floats (160 base + sunColour vec4f + ambient vec4f)

/** What a face of the wheel is finished as, which the fragment shader draws its fine detail from (finish.x). */
const PLAIN = 0, TREAD = 1, SIDEWALL = 2, MACHINED = 3, ROTOR = 4, CAP_KIND = 5, PLAIN_RUBBER = 6, CLEARCOAT_ALLOY = 7
/** Caliper angular span in radians around the wheel hub (upper rear arc on right-side wheels). */
const CALIPER_A_RAD = 2.34, CALIPER_B_RAD = 3.16
/** Clockwise rotation in radians (`cA + cB - pi`) mirroring static left-side caliper vertices back to upper rear. */
const LEFT_CALIPER_SHIFT_RAD = CALIPER_A_RAD + CALIPER_B_RAD - Math.PI

/** The wheels' shader (exported for wgsl-dawn-check and the #948 wiring check). */
export const WHEELS_WGSL = /* wgsl */ `
struct U {
  eye: vec3f, tanHalf: f32,
  right: vec3f, aspect: f32,
  up: vec3f, day: f32,
  forward: vec3f, pad1: f32,
  sun: vec3f, sunDay: f32,
  ndcJitter: vec2f, hasPrevCam: f32, pad2: f32,
  prevViewProj: mat4x4f,
  sunColour: vec4f, // rgb: calibrated overlaySun, w: >0 enables calibrated solar/ambient parity with car body
  ambient: vec4f,   // rgb: calibrated overlayAmbient, w: exposure (default 1.0)
}
@group(0) @binding(0) var<uniform> u: U;
${LOCAL_LIGHTS_STRUCT}
@group(0) @binding(1) var<uniform> localLights: LocalLights;
${TUBE_LIGHTS_STRUCT}
@group(0) @binding(2) var<uniform> tubeLights: TubeLights;
${localLightsEval()}
${TUBE_LIGHTS_EVAL_WGSL}
// The world's shadow & IBL environment on the wheel (#948, #1094): march's sun maps, city envProbeTex cubemap,
// L2 sky SH irradiance, and calibrated ambientLight — matching husk-view.ts & hero-mesh.ts so wheels and body
// share one light scale across day sun, night street lamps, headlights/taillights, and Studio Podium.
${GLOBALS}
${HUSK_ENV_STRUCT_WGSL}
@group(1) @binding(0) var<uniform> g: Globals;
@group(1) @binding(1) var sunMap: texture_2d_array<f32>;
@group(1) @binding(2) var envProbeTex: texture_cube<f32>;
@group(1) @binding(3) var envProbeSampler: sampler;
@group(1) @binding(4) var<uniform> skySh: array<vec4f, 9>;
@group(1) @binding(5) var<uniform> wheelEnvU: HuskEnv;
${SUNLIT}
${LIGHT}
${SKY_IRRADIANCE_WGSL}
${NIGHT_SURFACE_WGSL}
${HUSK_PBR_WGSL}
${GI_ENV_BRDF_WGSL}

struct Out {
  @builtin(position) pos: vec4f,
  @location(0) colour: vec3f,
  @location(1) n: vec3f,
  @location(2) seen: vec3f,
  @location(3) @interpolate(flat) fx: vec4f, // heat, glowWeight, metallic, rough
  @location(4) local: vec3f,                 // the point on the unit wheel, turning with it: the tread, lettering and machining are drawn from it
  @location(5) finish: vec2f,                // kind (constant on a face), along (0 at the bead to 1 at the shoulder, on a sidewall)
  @location(6) arch: f32,                    // how much of the sky and sun the wheel arch leaves this point
  @location(7) @interpolate(flat) hasPrev: f32,
  @location(8) curClip: vec4f,
  @location(9) prevClip: vec4f,
  @location(10) radial: vec3f,
}

const NEAR = 1.0;
const FAR = 100000.0;
const PI_W = 3.14159265;
const TAU = 6.2831853;

@vertex fn vs(
  @location(0) pos: vec3f,
  @location(1) normal: vec3f,
  @location(2) colour: vec3f,
  @location(3) props: vec4f,
  @location(4) centerR: vec4f,
  @location(5) axisXW: vec4f,
  @location(6) axisYRoll: vec4f,
  @location(7) axisZHeat: vec4f,
  @location(8) finish: vec2f,
  @location(9) prevCenterValid: vec4f,
  @location(10) prevAxPad: vec4f,
  @location(11) prevAyPad: vec4f,
  @location(12) prevAzPad: vec4f,
) -> Out {
  // Radians: spinning parts roll by axisYRoll.w; static left-side calipers rotate by CALIPER_A_RAD + CALIPER_B_RAD - pi.
  let spinAngle = axisYRoll.w * props.x + prevAxPad.w * (1.0 - props.x) * ${LEFT_CALIPER_SHIFT_RAD.toFixed(7)};
  let cr = cos(spinAngle);
  let sr = sin(spinAngle);
  let rx = pos.x * cr + pos.y * sr;
  let ry = -pos.x * sr + pos.y * cr;
  let rnx = normal.x * cr + normal.y * sr;
  let rny = -normal.x * sr + normal.y * cr;

  let ax = axisXW.xyz;
  let ay = axisYRoll.xyz;
  let az = axisZHeat.xyz;
  let rad = centerR.w;
  let wid = axisXW.w;

  // Last frame's roll turns spinning parts where they were (#1682): pure rotation moves every point but the hub.
  // Calipers (props.x = 0) take the same fixed angle in both frames, so they keep only the wheel's own motion.
  let prevSpin = prevAyPad.w * props.x + prevAxPad.w * (1.0 - props.x) * ${LEFT_CALIPER_SHIFT_RAD.toFixed(7)};
  let pcr = cos(prevSpin);
  let psr = sin(prevSpin);
  let prx = pos.x * pcr + pos.y * psr;
  let pry = -pos.x * psr + pos.y * pcr;

  let localPos = ax * (rx * rad) + ay * (ry * rad) + az * (pos.z * wid);
  let world = centerR.xyz + localPos - u.eye;
  let wn = normalize(ax * (rnx / rad) + ay * (rny / rad) + az * (normal.z / wid));

  let d = dot(world, u.forward);
  let clip = vec4f(
    dot(world, u.right) / (u.tanHalf * u.aspect),
    dot(world, u.up) / u.tanHalf,
    NEAR,
    d,
  );
  var out: Out;
  out.curClip = clip;
  out.pos = vec4f(clip.x - u.ndcJitter.x * clip.w, clip.y - u.ndcJitter.y * clip.w, clip.z, clip.w);
  let prevLocal = prevAxPad.xyz * (prx * rad) + prevAyPad.xyz * (pry * rad) + prevAzPad.xyz * (pos.z * wid);
  let prevWorld = prevCenterValid.xyz + prevLocal;
  out.prevClip = u.prevViewProj * vec4f(prevWorld, 1.0);
  out.hasPrev = prevCenterValid.w;
  out.colour = colour;
  out.n = wn;
  out.seen = world;
  out.fx = vec4f(axisZHeat.w, props.y, props.z, props.w);
  out.local = pos;
  out.radial = ax * rx + ay * ry;
  out.finish = finish;
  // The fender hangs over the top of the wheel and the arch closes round its inner side: both see less sky and sun.
  out.arch = (1.0 - 0.55 * smoothstep(0.45, 1.0, ry)) * mix(0.45, 1.0, smoothstep(-0.4, 0.42, pos.z));
  return out;
}

fn hash2(p: vec2f) -> f32 { return fract(sin(dot(p, vec2f(127.1, 311.7))) * 43758.5453); }

fn wSchlickF(c: f32, f0: vec3f) -> vec3f {
  let x = 1.0 - clamp(c, 0.0, 1.0);
  let x2 = x * x;
  return f0 + (vec3f(1.0) - f0) * (x2 * x2 * x);
}

fn wSchlickRoughF(c: f32, f0: vec3f, rough: f32) -> vec3f {
  let x = 1.0 - clamp(c, 0.0, 1.0);
  let x2 = x * x;
  return f0 + (max(vec3f(1.0 - rough), f0) - f0) * (x2 * x2 * x);
}

fn wGgxSpec(rough: f32, nv: f32, nl: f32, nh: f32) -> f32 {
  let r = max(rough, 0.035);
  let a = r * r;
  let a2 = a * a;
  let nh2 = nh * nh;
  let d = (1.0 - nh2) + a2 * nh2;
  let gV = nl * sqrt(nv * nv * (1.0 - a2) + a2);
  let gL = nv * sqrt(nl * nl * (1.0 - a2) + a2);
  return a2 / (PI_W * d * d) * 0.5 / max(gV + gL, 1e-5);
}

${ENV_PROBE_LOBE_WGSL}
// Fallback procedural outdoor horizon when no city envProbeTex is bound (e.g. standalone viewer or unit tests).
fn wheelEnvFallback(r: vec3f, skyUp: vec3f, solar: vec3f, l: vec3f, rough: f32, arch: f32) -> vec3f {
  let ground = 0.058 * (skyUp + solar * max(l.y, 0.0) / PI_W);
  let building = 0.18 * (skyUp * 0.50 + solar * (0.35 + 0.20 * length(l.xz)) / PI_W);
  if (r.y < 0.0) {
    return mix(ground * 0.55, ground, smoothstep(-0.45, 0.0, r.y));
  }
  let horizonBounce = mix(ground, building, smoothstep(0.0, 0.12, r.y));
  let skyVis = smoothstep(0.16, 0.84, r.y) * arch;
  let hemi = mix(horizonBounce, skyUp, arch);
  return mix(horizonBounce, mix(skyUp * 1.35, hemi, envProbeBlur(rough)), skyVis);
}

fn evalFs(in: Out) -> vec4f {
  let n = normalize(in.n);
  let rd = normalize(in.seen);
  let v = -rd;
  let p = in.local;
  // Derivatives first, while every pixel of the quad is still here: how far a pixel is on the unit wheel.
  let px = max(length(fwidth(p.xy)), 1e-5);
  let pz = max(fwidth(p.z), 1e-5);
  let kind = u32(round(in.finish.x));
  let r = length(p.xy);
  let ang = atan2(p.y, p.x);

  var albedo = in.colour;
  var metal = in.fx.z;
  var rough = in.fx.w;
  var coat = 0.0;
  var coatR = 0.085;
  var rotorGlow = 1.0;
  var rubberSheen = 0.0;
  let isRubberKind = kind == ${TREAD}u || kind == ${SIDEWALL}u || kind == ${PLAIN_RUBBER}u;
  if (kind == ${TREAD}u && in.finish.y > 1.5) {
    // A slick's crown: matte-satin rubber, slightly smoother where scrubbed.
    rough = clamp(rough * 0.92, 0.72, 0.94);
  } else if (kind == ${TREAD}u && in.finish.y > 0.5) {
    // Blocks (an all-terrain tyre): staggered lugs across the crown parted by wide voids, fading to their mean far off.
    let z = p.z;
    let rows = 36.0;
    let u_ang = ang / TAU * rows;
    let lane = floor((z + 0.5) * 4.0);
    let a = fract(u_ang + lane * 0.5);
    let aw = px / max(r, 0.5) * rows / TAU;
    let gapA = 1.0 - smoothstep(0.16 - aw, 0.16 + aw, a) * (1.0 - smoothstep(0.84 - aw, 0.84 + aw, a));
    let lz = fract((z + 0.5) * 4.0);
    let gapZ = 1.0 - smoothstep(0.06 - pz * 4.0, 0.06 + pz * 4.0, lz) * (1.0 - smoothstep(0.94 - pz * 4.0, 0.94 + pz * 4.0, lz));
    let fine = (1.0 - smoothstep(0.15, 0.7, aw));
    let void_ = max(gapA, gapZ) * fine;
    albedo *= mix(1.0, 0.35, void_);
    rough = mix(rough, 0.98, void_);
  } else if (kind == ${TREAD}u) {
    // Tread: four ribs parted by three grooves round the tyre, cut across by sipes; it fades to its mean far off.
    let z = abs(p.z);
    let grooveW = 0.022;
    let groove = max(1.0 - smoothstep(grooveW - pz, grooveW + pz, abs(z - 0.13)), 1.0 - smoothstep(grooveW - pz, grooveW + pz, z));
    let cells = select(72.0, 96.0, z > 0.2);
    let a = fract(ang / TAU * cells + select(0.0, 0.5, p.z < 0.0) + z * 1.6);
    let aw = px / max(r, 0.5) * cells / TAU;
    let sipe = (1.0 - smoothstep(0.1 - aw, 0.1 + aw, a)) * step(0.06, z);
    let fine = (1.0 - smoothstep(0.15, 0.7, aw));
    albedo *= mix(1.0, 0.45, max(groove, sipe * 0.8) * fine);
    rough = mix(rough, 0.98, groove);
  } else if (kind == ${SIDEWALL}u) {
    // Sidewall: matte-satin vulcanized rubber with two moulded rings and raised sidewall lettering.
    let t = in.finish.y;
    let ringW = max(px * 1.5, 0.004);
    let ring = (1.0 - smoothstep(0.0, ringW * 4.0, abs(t - 0.16))) + (1.0 - smoothstep(0.0, ringW * 4.0, abs(t - 0.88)));
    var raised = ring * 0.5;
    let letters = 84.0;
    let ua = ang / TAU * letters;
    let cellPx = (TAU * r / letters) / px;
    let band = (t - 0.47) / 0.17;
    let arc = fract(ang / TAU * 2.0 + 0.1);
    if (band > 0.0 && band < 1.0 && arc < 0.36) {
      let cell = floor(ua);
      let inner = vec2f(fract(ua) / 0.72, band);
      let bit = floor(inner * vec2f(3.0, 4.0));
      let on = step(0.42, hash2(vec2f(cell * 7.0 + bit.x, bit.y + 13.0))) * step(inner.x, 1.0);
      raised = max(raised, mix(0.33, on, smoothstep(2.5, 7.0, cellPx)));
    }
    albedo *= 1.0 + 0.72 * raised;
    // Slight satin-rubber contrast on raised shoulder mouldings while staying strictly matte-satin (rough 0.76..0.88).
    rough = mix(rough, 0.76, raised * 0.35);
    // Concentric mould grain, and a satin shoulder against the matte tread (#2097). An unlettered tyre has its along offset by 2.
    let wallT = t - select(0.0, 2.0, t > 1.5);
    let shoulder = smoothstep(0.78, 1.0, wallT);
    let grain = sin(r * 310.0) * sin(r * 97.0 + 1.7) * (1.0 - smoothstep(0.004, 0.012, px));
    rough = clamp(rough + grain * 0.045 - shoulder * 0.08, 0.72, 0.94);
    rubberSheen = 0.35 + 0.45 * shoulder;
  } else if (kind == ${PLAIN_RUBBER}u) {
    rubberSheen = 0.25;
  } else if (kind == ${MACHINED}u) {
    // Diamond-cut machined alloy: crisp radial lathe sheen under factory automotive clearcoat.
    let k = hash2(vec2f(floor(r * 420.0), 3.0));
    let fine = 1.0 - smoothstep(0.004, 0.025, px);
    let lathe = (k - 0.5) * 0.12 + 0.06 * sin(r * 260.0);
    let diamondFace = smoothstep(0.34, 0.43, p.z);
    albedo *= (1.0 + lathe * fine) * mix(0.84, 1.14, diamondFace);
    metal = mix(metal, 0.92, diamondFace * 0.65);
    rough = mix(rough, 0.16, diamondFace * 0.55);
    coat = mix(0.45, 0.80, diamondFace);
    coatR = 0.075;
  } else if (kind == ${CLEARCOAT_ALLOY}u) {
    // Gloss-painted / clearcoated alloy spokes & painted brake calipers: deep clearcoat matching body paint optics.
    coat = 0.90;
    coatR = 0.075;
  } else if (kind == ${ROTOR}u) {
    // Performance ventilated brake disc: machined concentric pad-wear grooves, angled cooling slots, and cross-drilled holes.
    let fine = 1.0 - smoothstep(0.004, 0.032, px);
    let band = smoothstep(0.27, 0.31, r) * (1.0 - smoothstep(0.51, 0.55, r));
    let k = hash2(vec2f(floor(r * 340.0), 9.0));
    let groove = 0.84 + 0.16 * sin(r * 290.0) + (k - 0.5) * 0.22;
    let slotPhase = fract(ang / TAU * 8.0 - r * 1.6);
    let slotDist = abs(slotPhase - 0.5);
    let slotMask = (1.0 - smoothstep(0.012, 0.026, slotDist)) * band * fine;
    let holeRing = smoothstep(0.32, 0.34, r) * (1.0 - smoothstep(0.49, 0.51, r));
    let holeAng = fract(ang / TAU * 16.0 + floor((r - 0.30) * 26.0) * 0.25) - 0.5;
    let holeRad = fract((r - 0.30) * 24.0) - 0.5;
    let holeD = length(vec2f(holeAng * 1.25, holeRad));
    let drillMask = (1.0 - smoothstep(0.14, 0.24, holeD)) * holeRing * fine;
    let vent = max(slotMask * 0.82, drillMask * 0.86);
    let brushAniso = 0.86 + 0.24 * abs(sin(ang * 2.0 + 0.4));
    let faceMask = mix(0.28, 1.0, smoothstep(0.06, 0.102, abs(p.z - 0.085)));
    rotorGlow = clamp(in.finish.y, 0.2, 1.0) * faceMask * (1.0 - vent * 0.55);
    albedo *= mix(groove * brushAniso, 0.14, vent);
    metal = mix(0.88, 0.15, vent);
    rough = mix(0.28, 0.90, vent);
  } else if (kind == ${CAP_KIND}u && albedo.r > albedo.b * 2.0) {
    // Procedural infinite-resolution metallic wheel center cap with clearcoat bezel rings.
    let capRadius = max(in.finish.y, 0.05);
    let cp = p.xy / capRadius;
    let cr = length(cp);
    let aa = max(px / capRadius * 1.4, 0.015);
    let capAng = atan2(cp.y, cp.x);
    let radAniso = 0.72 + 0.28 * abs(sin(capAng * 2.0 + 0.65));
    let sheen = 0.5 + 0.5 * clamp((cp.x + cp.y) * 0.85, -1.0, 1.0);
    var capCol = mix(vec3f(0.024, 0.028, 0.038), vec3f(0.080, 0.092, 0.114), sheen * radAniso);
    let outerArc = 1.0 - smoothstep(0.73 - aa, 0.73 + aa, cr);
    let innerCut = smoothstep(0.61 - aa, 0.61 + aa, length(cp - vec2f(-0.155, 0.0)));
    let rightSide = smoothstep(-0.32, -0.10, cp.x);
    let crescent = outerArc * innerCut * rightSide;
    let blueCol = mix(vec3f(0.055, 0.22, 0.78), vec3f(0.22, 0.58, 1.00), sheen * 0.7 + radAniso * 0.3);
    capCol = mix(capCol, blueCol, crescent);
    let redRim = 1.0 - smoothstep(0.36 - aa, 0.36 + aa, cr);
    let redCore = 1.0 - smoothstep(0.32 - aa, 0.32 + aa, cr);
    let redCol = mix(vec3f(0.38, 0.020, 0.018), vec3f(0.98, 0.080, 0.060), (0.45 + 0.55 * radAniso) * (0.55 + 0.45 * sheen));
    capCol = mix(capCol, vec3f(0.008, 0.009, 0.012), redRim);
    capCol = mix(capCol, redCol, redCore);
    let ringOut = (1.0 - smoothstep(0.97 - aa, 0.97 + aa, cr)) * smoothstep(0.87 - aa, 0.87 + aa, cr);
    let ringIn = (1.0 - smoothstep(0.83 - aa, 0.83 + aa, cr)) * smoothstep(0.76 - aa, 0.76 + aa, cr);
    let chromeCol = mix(vec3f(0.54, 0.58, 0.65), vec3f(1.00, 1.00, 1.00), sheen * 0.65 + radAniso * 0.35);
    let rings = max(ringOut, ringIn * 0.92);
    capCol = mix(capCol, chromeCol, rings);
    albedo = capCol;
    metal = mix(0.66, 0.94, rings);
    rough = mix(0.20, 0.10, rings);
    coat = 0.85;
    coatR = 0.065;
  } else if (kind == ${CAP_KIND}u) {
    // Generic glossy wheel centre cap.
    coat = 0.80;
    coatR = 0.075;
  } else if (!isRubberKind && rough < 0.42) {
    // Smooth painted or satin-clearcoat non-rubber parts (e.g. painted calipers, gloss-black procedural rims).
    coat = select(0.55, 0.82, rough < 0.34);
    coatR = 0.085;
  }

  // Negative in.fx.x sentinel (-1.0) marks an exploded charred wreck wheel: fire-scorched blackened soot & deflated rubber.
  let charred = in.fx.x < -0.5;
  if (charred) {
    let ashSpeck = smoothstep(0.32, 0.74, fract(sin(dot(in.local.xy * 19.3, vec2f(12.9898, 78.233))) * 43758.5453));
    let isRotor = kind == ${ROTOR}u;
    coat = 0.0;
    if (isRubberKind) {
      albedo = mix(vec3f(0.018, 0.018, 0.020), vec3f(0.032, 0.031, 0.032), ashSpeck * 0.32);
      metal = 0.0;
      rough = 0.95;
    } else if (isRotor) {
      albedo = mix(vec3f(0.048, 0.046, 0.045), vec3f(0.075, 0.072, 0.068), ashSpeck * 0.38);
      metal = 0.20;
      rough = 0.82;
    } else {
      albedo = mix(vec3f(0.032, 0.031, 0.033), vec3f(0.062, 0.060, 0.062), ashSpeck * 0.42);
      metal = 0.14;
      rough = 0.86;
    }
  }

  // ── Car-grade PBR + envProbeTex IBL + Sky SH + Clearcoat (#1094) ──
  // Matches oracle-glb.ts + husk-view.ts light scale so wheels never diverge from the car body across
  // day sun, overcast, rainy night street lamps, headlights/taillights, and Studio Podium darkroom.
  let l = u.sun;
  let nl = max(dot(n, l), 0.0);
  let nv = max(dot(n, v), 0.001);
  let h0 = v + l;
  let h = h0 * inverseSqrt(max(dot(h0, h0), 1e-12));
  let nh = clamp(dot(n, h), 0.0, 1.0);
  let vh = clamp(dot(v, h), 0.0, 1.0);
  let anchorP = in.seen + u.eye;

  var sunSeen = 1.0;
  if (nl > 0.0) {
    let sunny = sunlit(anchorP, n, 0u);
    if (sunny >= 0.0) { sunSeen = sunny; }
  }
  let studio = 1.0 - min(tubeLights.header.w, 1.0) * 0.90;
  let hasCalibrated = u.sunColour.w > 0.001;
  let hasWorldGlobals = dot(g.lightSun.rgb, g.lightSun.rgb) > 1e-6 || dot(g.lightFill.rgb, g.lightFill.rgb) > 1e-6;
  let solarBase = select(vec3f(1.0, 0.94, 0.84) * 2.4 * u.sunDay * PI_W, u.sunColour.rgb * u.sunColour.w * PI_W, hasCalibrated);
  let sunIrrad = solarBase * studio * in.arch * sunSeen;

  let above = 0.5 + 0.5 * n.y;
  let fallbackAmb = select(
    mix(vec3f(0.10, 0.095, 0.09), vec3f(0.30, 0.38, 0.50), above) * mix(0.35, 1.0, u.day),
    u.ambient.rgb,
    hasCalibrated,
  );
  let rawAmb = select(fallbackAmb, ambientLight(n, nv, l, nl * sunSeen).irrad, hasWorldGlobals) * studio;
  let amb = rawAmb * mix(0.42, 1.0, in.arch);
  let exposure = select(1.0, u.ambient.w, hasCalibrated && u.ambient.w > 0.001);

  // Dielectric base F0: vulcanized matte-satin rubber = 0.024 (rich dark charcoal), coated alloys = 0.04.
  let dielectricF0 = select(vec3f(0.04), vec3f(0.024), isRubberKind);
  let f0 = mix(dielectricF0, albedo, metal);
  let coatF0 = vec3f(0.04);
  let coatV = wSchlickF(nv, coatF0).r * coat;
  let exitT = 1.0 - coatV;
  let entryTDiff = 1.0 - coat * wSchlickF(0.7, coatF0).r;
  let coatTransSpec = exitT * exitT;
  let coatTransDiff = exitT * entryTDiff;
  let baseF = wSchlickRoughF(nv, f0, rough) * select(1.0, 0.28, charred);

  // Direct sunlight: Cook-Torrance GGX base + clearcoat (energy-conserving, clamped gently against spinning bloom spikes).
  var directDiff = vec3f(0.0);
  var directBaseSpec = vec3f(0.0);
  var directCoat = vec3f(0.0);
  if (nl > 0.0 && any(sunIrrad > vec3f(0.0))) {
    let sunF = wSchlickF(vh, f0) * select(1.0, 0.28, charred);
    let tDir = (1.0 - coat * wSchlickF(nv, coatF0).r) * (1.0 - coat * wSchlickF(nl, coatF0).r);
    var baseGgx = min(wGgxSpec(rough, nv, nl, nh), 14.0);
    if (kind == ${MACHINED}u && !charred && r > 0.01) {
      // The brush direction rotates with each point on the rim. Keep the clearcoat isotropic.
      let slope = h - n * nh;
      let alignment = abs(dot(slope, in.radial)) / (r * max(length(slope), 0.001));
      baseGgx *= fn_brush(min(alignment, 1.0));
    }
    let coatGgx = min(wGgxSpec(coatR, nv, nl, nh), 18.0);
    directDiff = tDir * (1.0 - sunF) * (1.0 - metal) * albedo * (nl / PI_W) * sunIrrad;
    directBaseSpec = tDir * sunF * baseGgx * nl * sunIrrad;
    directCoat = coat * wSchlickF(vh, coatF0) * coatGgx * nl * sunIrrad;
  }

  // Indirect diffuse (Sky SH + ambientLight) & specular IBL (real city envProbeTex cubemap + Studio Podium softboxes/zebra).
  let refl = reflect(rd, n);
  let hasProbe = wheelEnvU.probe.x > 0.01;
  let skyBlend = clamp(wheelEnvU.sky.y, 0.0, 1.0);
  let skyExposure = wheelEnvU.sky.x * 0.45;
  var fill = amb;
  var skyUp = rawAmb;
  if (skyBlend > 0.0 && studio > 0.11) {
    skyUp = mix(rawAmb, evalSkyIrradianceSH(vec3f(0.0, 1.0, 0.0)) * (skyExposure / PI_W), skyBlend);
    let skyDiff = mix(rawAmb * above, evalSkyIrradianceSH(n) * (skyExposure / PI_W), skyBlend);
    let groundB = 0.058 * (skyUp + solarBase * max(l.y, 0.0) / PI_W);
    let bldgB = 0.18 * (skyUp * 0.50 + solarBase * (0.35 + 0.20 * length(l.xz)) / PI_W);
    let hemiFill = (skyDiff + groundB * (1.0 - above) + bldgB * (1.0 - abs(n.y)) * 0.40) * mix(0.45, 1.0, in.arch);
    fill = mix(amb, hemiFill, skyBlend);
  }

  let archVis = clamp(in.arch, 0.30, 1.0);
  let rawSpecAO = huskSpecularOcclusion(nv, archVis, rough);
  let rawCoatAO = huskSpecularOcclusion(nv, archVis, coatR);
  let specAO = select(rawSpecAO, mix(0.62, 1.0, rawSpecAO), hasProbe);
  let coatAO = select(rawCoatAO, mix(0.76, 1.0, rawCoatAO), hasProbe);

  var envBase = vec3f(0.0);
  var envCoat = vec3f(0.0);
  if (tubeLights.header.w > 1.2) {
    envBase = evalZebraDome(refl, rough * rough) * specAO;
    envCoat = evalZebraDome(refl, coatR * coatR) * coatAO;
  } else if (tubeLights.header.y > 0.15) {
    envBase = (amb + evalStudioSoftboxes(anchorP, refl, rough)) * specAO;
    envCoat = (amb + evalStudioSoftboxes(anchorP, refl, coatR)) * coatAO;
  } else if (studio > 0.11) {
    envBase = wheelEnvFallback(refl, skyUp, solarBase, l, rough, archVis);
    envCoat = wheelEnvFallback(refl, skyUp, solarBase, l, coatR, archVis);
    if (hasProbe) {
      let probeWeight = clamp(wheelEnvU.probe.x, 0.0, 1.0);
      let maxMip = wheelEnvU.probe.y;
      let probeExpo = wheelEnvU.probe.z;
      // The body's own mapping (#2212), so a rim and the door beside it blur the street alike.
      let baseMip = envProbeMip(rough, maxMip);
      let coatMip = envProbeMip(coatR, maxMip);
      let probeBase = textureSampleLevel(envProbeTex, envProbeSampler, refl, baseMip).rgb * probeExpo;
      let probeCoat = textureSampleLevel(envProbeTex, envProbeSampler, refl, coatMip).rgb * probeExpo;
      // Preserve legible metallic/alloy sky & street-horizon glints even when a vertical wheel faces shaded walls or night streets.
      let nightLift = mix(vec3f(0.040, 0.048, 0.068), vec3f(0.095, 0.105, 0.125), smoothstep(-0.15, 0.45, refl.y));
      let envFloor = max(skyUp * 0.38, nightLift) * select(0.15, 1.0, metal > 0.25 || coat > 0.30);
      envBase = max(mix(envBase, probeBase, probeWeight), envFloor);
      envCoat = max(mix(envCoat, probeCoat, probeWeight), envFloor * 1.15);
    }
    envBase *= specAO * studio;
    envCoat *= coatAO * studio;
  }

  let iblDiff = coatTransDiff * (1.0 - baseF) * (1.0 - metal) * albedo * fill;
  // A rough tyre loses much of the lobe to masking. Fresnel alone
  // would give its sidewall the full reflection of a polished wheel.
  let reflected = giSpecEnvBrdf(f0, rough, nv) * select(1.0, 0.28, charred);
  // Vulcanized rubber lifts a little at grazing angles, most at the shoulder. A charred tyre does not.
  let graze = 1.0 - nv;
  let sheen = 1.0 + select(rubberSheen, 0.0, charred) * graze * graze * graze * graze;
  let iblBaseSpec = coatTransSpec * reflected * envBase * sheen;
  let iblCoatSpec = coatV * envCoat;
  var col = (directDiff + directBaseSpec + directCoat + iblDiff + iblBaseSpec + iblCoatSpec) * exposure;

  // Thermal blackbody glow on brake rotors alone after sustained heavy braking.
  let heat = clamp(in.fx.x, 0.0, 1.0);
  let glowW = in.fx.y;
  if (heat > 0.22 && glowW > 0.01) {
    let t = smoothstep(0.22, 1.0, heat);
    let glowCol = mix(vec3f(0.45, 0.022, 0.003), vec3f(2.05, 0.36, 0.028), t * t);
    col += glowCol * pow(t, 0.85) * glowW * rotorGlow;
  }

  // Night street lamps, headlights, and taillights: energy-conserving metallic diffuse + calibrated clearcoat specular.
  // Note: evalLocalLights adds a broad coatFres lobe even at normal incidence, so scale coat conservatively on dark
  // painted rims to preserve rich gloss-black depth while giving metallic machined alloys crisp streetlamp glints.
  if (localLights.info.x > 0u) {
    let lumAlb = dot(albedo, vec3f(0.2126, 0.7152, 0.0722));
    let darkPaintClamp = mix(0.24, 0.65, smoothstep(0.03, 0.25, lumAlb));
    let localCoat = max(coat * darkPaintClamp, metal * mix(0.28, 0.70, smoothstep(0.05, 0.35, lumAlb)));
    let localDiff = albedo * (1.0 - metal) + albedo * metal * 0.22;
    col += evalLocalLights(anchorP, n, rd, localDiff, rough, localCoat, 0.0) * exposure;
  }
  if (tubeLights.header.x > 0.5) {
    col += evalTubeLights(anchorP, n, rd, albedo, rough, metal, max(coat * 0.8, metal * 0.45), 0.0) * exposure;
    if (coat > 0.35 || metal > 0.55) {
      let glassF = max(coatV, (baseF.r + baseF.g + baseF.b) * 0.28);
      col += evalTubeGlass(anchorP, n, rd, glassF) * mix(vec3f(1.0), albedo, metal * 0.5) * 0.65 * exposure;
    }
    if (tubeLights.header.y > 0.2 && in.fx.x >= 0.0) {
      let studioLift = mix(0.030, 0.10, max(metal, coat * 0.45)) * mix(0.45, 1.0, in.arch) * tubeLights.header.y;
      col += albedo * studioLift;
    }
  }

  return vec4f(max(col, vec3f(0.0)), 1.0);
}

struct WheelVelOut { @location(0) colour: vec4f, @location(1) velocity: vec2f }

@fragment fn fs(in: Out) -> @location(0) vec4f {
  return evalFs(in);
}

@fragment fn fs_vel(in: Out) -> WheelVelOut {
  let col = evalFs(in);
  if (u.hasPrevCam < 0.5) { return WheelVelOut(col, vec2f(0.0)); }
  if (in.hasPrev < 0.5 || in.curClip.w <= 1e-3 || in.prevClip.w <= 1e-3) {
    return WheelVelOut(col, vec2f(2.0, 2.0));
  }
  let curNdc = in.curClip.xy / in.curClip.w;
  let prevNdc = in.prevClip.xy / in.prevClip.w;
  let curUV = vec2f(curNdc.x * 0.5 + 0.5, 0.5 - curNdc.y * 0.5);
  let prevUV = vec2f(prevNdc.x * 0.5 + 0.5, 0.5 - prevNdc.y * 0.5);
  let v = prevUV - curUV;
  let ok = abs(v.x) < 1.45 && abs(v.y) < 1.45;
  return WheelVelOut(col, select(vec2f(2.0, 2.0), v, ok));
}
`

const FRONTS: readonly (readonly [number, number, number])[] = [
  [1, 0, 0],
  [-1, 0, 0],
  [0, 0, 1],
  [0, 0, -1],
]

/** Input snapshot for one wheeled vehicle in the current frame. */
export interface WheelVehicle {
  id: number
  pos: readonly [number, number, number]
  rot: readonly [number, number, number, number]
  size: readonly [number, number, number]
  low: readonly [number, number, number]
  bornLow: readonly [number, number, number]
  bornCom: readonly [number, number, number]
  front: number
  steerLimit: number
  topSpeed: number
  feet: readonly Foot[]
  /** How its drawn wheels look (its motor's `wheels`); left out, the stock wheel. */
  look?: WheelLook
  hasFine: boolean
  profile?: WheelProfile
  /** Live body deformation on part 0 (#61), so wheels move and bend with a crushed corner. */
  deform?: DeformState
  fineLow?: readonly [number, number, number]
  finePer?: number
  /** Live driver controls when this vehicle is actively ridden. */
  steerInput?: number
  /** Front steering angle (radians) reported by the physics core (`LIVE` record), preferred over `steerInput`. */
  steerRad?: number
  throttle?: number
  brake?: number
  handbrake?: boolean
  fwdSpeed?: number
  latSpeed?: number
  slip?: number
  drifting?: boolean
  burnout?: number
  /** The core is in a burnout itself and pins the steering wheels (living.rs `in_burnout`). */
  pinned?: boolean
  decel?: number
  /** Each wheel's own rim speed (cells a second) as the core turns it: locked, spinning or in the air. Left out, it is guessed. */
  rims?: ArrayLike<number>
  /** Each wheel's physics spring compression (`0..1` of `foot.reach`, static sag `0.4`) from `WHEELS.press`. */
  press?: ArrayLike<number>
  /** Each wheel's physics grounded flag (`1` grounded, `0` airborne) from `WHEELS.down`. */
  down?: ArrayLike<number>
  /** Bitmask (`0..15`) of detached wheels (`1 << footIndex`); omitted or 0 keeps all wheels rendered. */
  detachedWheels?: number
  /** Per-foot tire pressure `[0..1]` (`1` inflated, `0` flat; #2168, #2189) so suspension drops flat hubs onto the road. */
  tirePressure?: readonly number[]
  /** Per-foot shredded-tire bitmask (`1 << footIndex`; #2168, #2189) so bare rims rest on the asphalt instead of floating. */
  tireShredded?: number
  /** Exploded charred wreck hulk (`cutKind === 4`): squash/deflate tires, slump ride height, splay blown camber, matte soot char (#584). */
  wrecked?: boolean
  /** The vehicle the player rides: its wheels are drawn before any other's. */
  ridden?: boolean
}

export interface WheelDebug {
  roll: number
  susp: number
  heat: number
  steer: number
  /** Local hub displacement in coarse body cells from vehicle deformation (#61). */
  offset: readonly [number, number, number]
  /** Combined camber/toe tilt magnitude in radians from vehicle deformation (#61). */
  tilt: number
  /** Whether this wheel has been detached and skipped from rendering (#166). */
  detached: boolean
  /** Effective tire-radius vertical drop (coarse cells) already applied to `susp` for flat/shredded tires (#2168, #2189). */
  tireDropCells?: number
}

/** Pure helper checking whether wheel `footIndex` is marked detached in a `0..15` bitmask. */
export function isWheelDetached(detachedWheels: number | undefined, footIndex: number): boolean {
  if (!detachedWheels || footIndex < 0 || footIndex >= 4 || !Number.isInteger(footIndex)) return false
  return ((detachedWheels | 0) & (1 << footIndex)) !== 0
}

export interface Wheels {
  /** Updates wheel spin, steering, independent suspension compression, and brake rotor heat. */
  step(
    dt: number,
    vehicles: readonly WheelVehicle[],
    groundUnder: (x: number, y: number, z: number) => number,
    detachedByVehicle?: ReadonlyMap<number, number>,
  ): void
  /** Culls visible wheels and uploads instance/uniform buffers before a render pass begins; returns true when at least one wheel will draw. Optional `slot` (0 = main, 1 = reflected podium view) uses ring/dynamic offsets so both views record in one submit (#1495). */
  prepare(to: Target, view: View, temporal?: OverlayTemporal, advanceHistory?: boolean, slot?: 0 | 1, tubeLightsBuf?: GPUBuffer): boolean
  /** Records the prepared wheel instances into an active `(to.color, to.depth)` render pass. */
  record(pass: GPURenderPassEncoder): void
  /** Draws all visible active vehicle wheels. No GPU work when none are active/visible. */
  draw(encoder: GPUCommandEncoder, to: Target, view: View, sharedPass?: GPURenderPassEncoder): void
  /** Sets sun direction, ambient daylight, horizon fade, and optional calibrated solar/ambient colours matching the car body. */
  light(
    sun: readonly number[],
    day: number,
    direct?: number,
    sunColour?: readonly [number, number, number, number],
    ambient?: readonly [number, number, number, number],
  ): void
  /** Binds the city HDR environment cubemap & L2 sky SH irradiance (zero allocations; mirrors `HuskWorld`). */
  setEnv?(envProbe?: HuskEnvProbe | null, skySh?: HuskSkySh | null): void
  /** Clears cached per-vehicle wheel state (e.g. on world reset). */
  clear(): void
  /** Unsubscribes pack listeners and releases state when tearing down a standalone renderer. */
  destroy?(): void
  /** Cools one vehicle's brake rotors at once (a car held in a garage bay, features/garages.ts). */
  cool(id: number): void
  /** Number of wheel instances drawn on the last draw call. */
  readonly count: number
  /** Per-LOD visible wheel instance counts (`[lod0, lod1, lod2]`) from the last `prepare()`. */
  readonly lodCounts: readonly [number, number, number]
  /** Per-vehicle runtime wheel states for checks and debugging. */
  readonly state: ReadonlyMap<number, { steer: number; wheels: readonly WheelDebug[]; surface: VehicleSurface }>
  warm?(): Promise<void>
  /** Exercises `wheels-vel` and `wheels` pipelines on hidden warmup targets without mutating vehicle state (#1658, #1924). */
  warmDraw?(
    encoder: GPUCommandEncoder,
    ctx: {
      readonly colorView: GPUTextureView
      readonly velocityView: GPUTextureView
      readonly depthView: GPUTextureView
      readonly deferDestroy: (resource: { destroy(): void }) => void
    },
  ): boolean
}

const turned = (q: readonly number[], v: readonly number[]): [number, number, number] => {
  const [x, y, z, w] = q
  const tx = 2 * (y * v[2] - z * v[1])
  const ty = 2 * (z * v[0] - x * v[2])
  const tz = 2 * (x * v[1] - y * v[0])
  return [
    v[0] + w * tx + (y * tz - z * ty),
    v[1] + w * ty + (z * tx - x * tz),
    v[2] + w * tz + (x * ty - y * tx),
  ]
}

// ── Procedural 3D Wheel Mesh (3-tier Indexed LODs, CCW Outward Winding) ─────

/** Wheel detail level: 0 close-up (48 segs, full detail), 1 mid (16 segs), 2 far (8 segs). */
export type WheelLod = 0 | 1 | 2

/** Radial segment counts for each wheel LOD tier (#1180). */
export const WHEEL_LOD_SEGS: readonly [number, number, number] = [48, 16, 8]

/**
 * Projected screen-radius thresholds (in render-target pixels) with hysteresis bands (#1180).
 * - LOD 0 -> 1 below 26 px: 16-seg radial sagitta error = 26 * (1 - cos(pi/16)) = 0.50 px (< 1 px).
 * - LOD 1 -> 2 below 10 px: 8-seg radial sagitta error = 10 * (1 - cos(pi/8)) = 0.76 px (< 1 px).
 */
export const WHEEL_LOD_THRESHOLDS = {
  lod0OutPx: 26,
  lod0InPx: 30,
  lod1OutPx: 10,
  lod1InPx: 12,
} as const

/** Indexed wheel geometry contract shared by procedural wheels and future bespoke wheel packs (#1180, #1094). */
export interface WheelIndexedMesh {
  readonly vertices: Float32Array<ArrayBuffer>
  readonly indices: Uint16Array<ArrayBuffer> | Uint32Array<ArrayBuffer>
  readonly indexFormat: GPUIndexFormat
  readonly vertexCount: number
  readonly indexCount: number
  readonly lod: WheelLod
}

/**
 * Selects the wheel LOD tier from projected screen radius (render-target pixels), applying hysteresis when the
 * wheel's previous LOD is known so instances near a threshold never flicker (#1180).
 */
export function selectWheelLod(screenRadiusPx: number, prevLod?: WheelLod): WheelLod {
  if (prevLod === undefined) {
    if (screenRadiusPx >= (WHEEL_LOD_THRESHOLDS.lod0OutPx + WHEEL_LOD_THRESHOLDS.lod0InPx) * 0.5) return 0
    if (screenRadiusPx >= (WHEEL_LOD_THRESHOLDS.lod1OutPx + WHEEL_LOD_THRESHOLDS.lod1InPx) * 0.5) return 1
    return 2
  }
  if (prevLod === 0) {
    if (screenRadiusPx < WHEEL_LOD_THRESHOLDS.lod1OutPx) return 2
    if (screenRadiusPx < WHEEL_LOD_THRESHOLDS.lod0OutPx) return 1
    return 0
  }
  if (prevLod === 1) {
    if (screenRadiusPx >= WHEEL_LOD_THRESHOLDS.lod0InPx) return 0
    if (screenRadiusPx < WHEEL_LOD_THRESHOLDS.lod1OutPx) return 2
    return 1
  }
  if (screenRadiusPx >= WHEEL_LOD_THRESHOLDS.lod0InPx) return 0
  if (screenRadiusPx >= WHEEL_LOD_THRESHOLDS.lod1InPx) return 1
  return 2
}

type V3 = [number, number, number]
type Meta = readonly [number, number, number, number]
/** A point of a profile turned round the axle: radius and axle position on the unit wheel, its colour, and its place along a sidewall. */
interface Ring { r: number; z: number; col: V3; along?: number }

interface IndexedMeshBuilder {
  /** Emits one vertex (in the unit wheel's space) and returns its 0-based index. */
  vert(p: V3, n: V3, col: V3, meta: Meta, kind: number, along?: number): number
  /** Appends one CCW outward-facing triangle by vertex indices. */
  triIdx(a: number, b: number, c: number): void
  /** Appends two CCW outward-facing triangles (a, b, c) and (a, c, d) by vertex indices. */
  quadIdx(a: number, b: number, c: number, d: number): void
  /** Appends one unindexed triangle (flat-shaded or standalone face). */
  tri(a: V3, na: V3, b: V3, nb: V3, c: V3, nc: V3, col: readonly [V3, V3, V3], meta: Meta, kind: number, along?: readonly [number, number, number]): void
  /** Appends one quad sharing its 4 corner vertices across both triangles. */
  quad(a: V3, na: V3, b: V3, nb: V3, c: V3, nc: V3, d: V3, nd: V3, col: readonly [V3, V3, V3, V3], meta: Meta, kind: number, along?: readonly [number, number, number, number]): void
  /** Appends a flat triangle-soup vertex array (`VERT_FLOATS` per vertex), welding exact matching vertices. */
  appendSoup(soup: Float32Array): void
  build(lod: WheelLod): WheelIndexedMesh
}

function makeIndexedMeshBuilder(): IndexedMeshBuilder {
  const verts: number[] = []
  const idx: number[] = []
  let vertCount = 0
  const vert: IndexedMeshBuilder['vert'] = (p, n, col, meta, kind, along = 0) => {
    verts.push(p[0], p[1], p[2], n[0], n[1], n[2], col[0], col[1], col[2], meta[0], meta[1], meta[2], meta[3], kind, along)
    return vertCount++
  }
  const triIdx: IndexedMeshBuilder['triIdx'] = (a, b, c) => { idx.push(a, b, c) }
  const quadIdx: IndexedMeshBuilder['quadIdx'] = (a, b, c, d) => { idx.push(a, b, c, a, c, d) }
  const tri: IndexedMeshBuilder['tri'] = (a, na, b, nb, c, nc, col, meta, kind, along = [0, 0, 0]) => {
    const i0 = vert(a, na, col[0], meta, kind, along[0])
    const i1 = vert(b, nb, col[1], meta, kind, along[1])
    const i2 = vert(c, nc, col[2], meta, kind, along[2])
    idx.push(i0, i1, i2)
  }
  const quad: IndexedMeshBuilder['quad'] = (a, na, b, nb, c, nc, d, nd, col, meta, kind, along = [0, 0, 0, 0]) => {
    const i0 = vert(a, na, col[0], meta, kind, along[0])
    const i1 = vert(b, nb, col[1], meta, kind, along[1])
    const i2 = vert(c, nc, col[2], meta, kind, along[2])
    const i3 = vert(d, nd, col[3], meta, kind, along[3])
    idx.push(i0, i1, i2, i0, i2, i3)
  }
  const appendSoup: IndexedMeshBuilder['appendSoup'] = (soup) => {
    const count = soup.length / VERT_FLOATS
    const bits = new Uint32Array(soup.buffer, soup.byteOffset, soup.length)
    const dedup = new Map<string, number>()
    for (let v = 0; v < count; v++) {
      const o = v * VERT_FLOATS
      const key = `${bits[o]}:${bits[o + 1]}:${bits[o + 2]}:${bits[o + 3]}:${bits[o + 4]}:${bits[o + 5]}:${bits[o + 6]}:${bits[o + 7]}:${bits[o + 8]}:${bits[o + 9]}:${bits[o + 10]}:${bits[o + 11]}:${bits[o + 12]}:${bits[o + 13]}:${bits[o + 14]}`
      let vi = dedup.get(key)
      if (vi === undefined) {
        vi = vertCount++
        dedup.set(key, vi)
        for (let k = 0; k < VERT_FLOATS; k++) verts.push(soup[o + k])
      }
      idx.push(vi)
    }
  }
  return {
    vert,
    triIdx,
    quadIdx,
    tri,
    quad,
    appendSoup,
    build(lod) {
      const vertices = new Float32Array(new ArrayBuffer(verts.length * 4))
      vertices.set(verts)
      const use32 = vertCount > 65535
      const indices = use32
        ? new Uint32Array(new ArrayBuffer(idx.length * 4))
        : new Uint16Array(new ArrayBuffer(idx.length * 2))
      indices.set(idx)
      return {
        vertices,
        indices,
        indexFormat: use32 ? 'uint32' : 'uint16',
        vertexCount: vertCount,
        indexCount: idx.length,
        lod,
      }
    },
  }
}

const norm = (v: readonly number[]): V3 => { const l = Math.hypot(v[0], v[1], v[2]) || 1; return [v[0] / l, v[1] / l, v[2] / l] }
const cross = (a: readonly number[], b: readonly number[]): V3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]
const sub = (a: readonly number[], b: readonly number[]): V3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
const smooth = (e0: number, e1: number, x: number) => { const t = Math.max(0, Math.min(1, (x - e0) / (e1 - e0))); return t * t * (3 - 2 * t) }

/**
 * Turns a profile round the axle from angle `a0` to `a1` in `segs` steps, sharing vertices across rings and segments.
 * The profile runs so that its normal `(dz, -dr)` faces out of the solid, and triangles are wound CCW outward for
 * hardware back-face culling (`cullMode: 'back'`).
 */
function lathe(m: IndexedMeshBuilder, prof: readonly Ring[], segs: number, meta: Meta, kind: number, a0 = 0, a1 = Math.PI * 2) {
  const normals = prof.map((_, i) => {
    const a = prof[Math.max(0, i - 1)], b = prof[Math.min(prof.length - 1, i + 1)]
    const dr = b.r - a.r, dz = b.z - a.z, l = Math.hypot(dr, dz) || 1
    return [dz / l, -dr / l] as const
  })
  const closed = Math.abs(Math.abs(a1 - a0) - Math.PI * 2) < 1e-5
  const cols = closed ? segs : segs + 1
  const rows = prof.length
  const grid = new Int32Array(cols * rows)
  const poleIdx = new Int32Array(rows).fill(-1)
  for (let k = 0; k < rows; k++) {
    const P = prof[k]
    if (P.r < 1e-6) {
      const [, nz] = normals[k]
      poleIdx[k] = m.vert([0, 0, P.z], [0, 0, nz < 0 ? -1 : 1], P.col, meta, kind, P.along ?? 0)
    }
  }
  for (let s = 0; s < cols; s++) {
    const t = a0 + ((a1 - a0) * s) / segs
    const c = Math.cos(t), sn = Math.sin(t)
    for (let k = 0; k < rows; k++) {
      if (poleIdx[k] >= 0) {
        grid[s * rows + k] = poleIdx[k]
        continue
      }
      const P = prof[k]
      const [nr, nz] = normals[k]
      grid[s * rows + k] = m.vert(
        [P.r * c, P.r * sn, P.z],
        [nr * c, nr * sn, nz],
        P.col,
        meta,
        kind,
        P.along ?? 0,
      )
    }
  }
  const reverse = a1 < a0
  for (let s = 0; s < segs; s++) {
    const sNext = closed ? (s + 1) % segs : s + 1
    for (let k = 0; k + 1 < rows; k++) {
      const A = prof[k], B = prof[k + 1]
      if (Math.hypot(A.r - B.r, A.z - B.z) < 1e-6) continue
      const a0i = grid[s * rows + k]
      const b0i = grid[s * rows + k + 1]
      const b1i = grid[sNext * rows + k + 1]
      const a1i = grid[sNext * rows + k]
      if (A.r < 1e-6) {
        if (reverse) m.triIdx(a0i, b0i, b1i)
        else m.triIdx(a0i, b1i, b0i)
      } else if (B.r < 1e-6) {
        if (reverse) m.triIdx(a0i, b0i, a1i)
        else m.triIdx(a0i, a1i, b0i)
      } else if (reverse) {
        m.quadIdx(a0i, b0i, b1i, a1i)
      } else {
        m.quadIdx(a0i, a1i, b1i, b0i)
      }
    }
  }
}

/**
 * One spoke, shaped rather than boxed: a rounded crown over two flat flanks, swept from the hub (t = 0) to the rim
 * (t = 1) along `at(t)` = [radius, angle], `half(t)` wide either side and `face(t)` out along the axle.
 */
function spoke(
  m: IndexedMeshBuilder,
  at: (t: number) => readonly [number, number],
  half: (t: number) => number,
  face: (t: number) => number,
  deep: (t: number) => number,
  col: V3,
  meta: Meta,
  tilt = 0,
  detail: 'full' | 'mid' = 'full',
  lengthSteps?: number,
) {
  const L = lengthSteps ?? (detail === 'full' ? 6 : 2)
  // Across the spoke: [lateral (in halves), down from the crown (unit z)].
  const cs: readonly (readonly [number, number])[] = detail === 'full'
    ? [[-1, 0.03], [-0.62, 0.0045], [0, 0], [0.62, 0.0045], [1, 0.03]]
    : [[-1, 0.025], [0, 0], [1, 0.025]]
  const grid: V3[][] = []
  const sides: { lat: V3; back: V3[] }[] = []
  for (let i = 0; i <= L; i++) {
    const t = i / L
    const [r, a] = at(t)
    const [r2, a2] = at(Math.min(1, t + 0.01)), [r1, a1] = at(Math.max(0, t - 0.01))
    const along = norm([r2 * Math.cos(a2) - r1 * Math.cos(a1), r2 * Math.sin(a2) - r1 * Math.sin(a1), 0])
    const lat: V3 = [-along[1], along[0], 0]
    const cx = r * Math.cos(a), cy = r * Math.sin(a), w = half(t), z = face(t)
    // A tilted spoke (a turbine's blade) falls away towards its trailing edge, so its two halves catch the light apart.
    grid.push(cs.map(([u, dz]) => [cx + lat[0] * u * w, cy + lat[1] * u * w, z - dz - tilt * (1 - u)] as V3))
    if (detail === 'full') {
      sides.push({ lat, back: [[cx - lat[0] * w, cy - lat[1] * w, z - deep(t) - 2 * tilt], [cx + lat[0] * w, cy + lat[1] * w, z - deep(t)]] })
    }
  }
  // Normals on the crown from the grid's two tangents, turned to face out of the wheel (+z).
  const crownIds: number[][] = []
  for (let i = 0; i <= L; i++) {
    const rowIds: number[] = []
    const row = grid[i]
    for (let j = 0; j < cs.length; j++) {
      const tu = sub(grid[Math.min(L, i + 1)][j], grid[Math.max(0, i - 1)][j])
      const tv = sub(row[Math.min(row.length - 1, j + 1)], row[Math.max(0, j - 1)])
      const n0 = norm(cross(tu, tv))
      const n: V3 = n0[2] < 0 ? [-n0[0], -n0[1], -n0[2]] : n0
      rowIds.push(m.vert(row[j], n, col, meta, MACHINED))
    }
    crownIds.push(rowIds)
  }
  for (let i = 0; i < L; i++) {
    for (let j = 0; j + 1 < cs.length; j++) {
      m.quadIdx(crownIds[i][j], crownIds[i + 1][j], crownIds[i + 1][j + 1], crownIds[i][j + 1])
    }
  }
  if (detail === 'full') {
    // Flanks, flat, falling back from the crown's edges, wound CCW outward on both sides.
    const dark: V3 = [col[0] * 0.7, col[1] * 0.7, col[2] * 0.7]
    for (const [j, b, sign] of [[0, 0, -1], [cs.length - 1, 1, 1]] as const) {
      const frontIds: number[] = []
      const backIds: number[] = []
      for (let i = 0; i <= L; i++) {
        const n: V3 = [sides[i].lat[0] * sign, sides[i].lat[1] * sign, 0]
        frontIds.push(m.vert(grid[i][j], n, col, meta, PLAIN))
        backIds.push(m.vert(sides[i].back[b], n, dark, meta, PLAIN))
      }
      for (let i = 0; i < L; i++) {
        if (sign > 0) m.quadIdx(frontIds[i], frontIds[i + 1], backIds[i + 1], backIds[i])
        else m.quadIdx(frontIds[i], backIds[i], backIds[i + 1], frontIds[i + 1])
      }
    }
  }
}

/**
 * Builds one unit wheel mesh:
 * - X: forward (-1..1), Y: up (-1..1), Z: axle (-0.5 inner .. +0.5 outer).
 * - A tyre with a rounded shoulder, a bulging sidewall (lettered, in the shader) and a treaded crown, smooth all round.
 * - An alloy rim: a machined lip, a barrel going in, shaped spokes (straight, swept, or in pairs as a V), a hub with
 *   its cap and five lug nuts.
 * - A brake disc behind the spokes (glows orange-red when hot) and a caliper that does not turn.
 */
/** Decode a baked hero rim centre (`bakeHeroRimCenter`): `count` vertices of VERT_FLOATS little-endian f32. */
export function decodeRimMesh(rim: NonNullable<WheelLook['rimMesh']>): Float32Array<ArrayBuffer> {
  const binary = atob(rim.dataB64)
  if (!Number.isSafeInteger(rim.count) || rim.count <= 0 || rim.count % 3 || binary.length !== rim.count * VERT_FLOATS * 4) {
    throw new Error('Invalid wheel rimMesh')
  }
  const bytes = new Uint8Array(new ArrayBuffer(binary.length))
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  const out = new Float32Array(bytes.buffer)
  if (!out.every(Number.isFinite)) throw new Error('Invalid wheel rimMesh')
  return out
}

/** The look foot `foot` of a vehicle draws: a staggered car's rear look on the feet that do not steer. */
export function axleLook(look: WheelLook | undefined, foot: { steers?: boolean }): WheelLook | undefined {
  if (!look?.rear || foot.steers) return look
  let rear = rearLooks.get(look)
  // A baked rim centre or decoupled WHL1 wheelId is the car's, on both axles unless overridden.
  if (!rear) rearLooks.set(look, rear = {
    ...look.rear,
    ...(look.rimMesh && !look.rear.rimMesh ? { rimMesh: look.rimMesh } : {}),
    ...(look.wheelId && !look.rear.wheelId ? { wheelId: look.wheelId } : {}),
  })
  return rear
}
const rearLooks = new WeakMap<WheelLook, WheelLook>()

export function buildWheelMeshIndexed(look: WheelLook = {}, lod: WheelLod = 0): WheelIndexedMesh {
  const m = makeIndexedMeshBuilder()
  const TAU = Math.PI * 2
  const lin = (c: readonly number[]): V3 => [c[0] ** 2.2, c[1] ** 2.2, c[2] ** 2.2]
  const scale = (c: V3, k: number): V3 => [c[0] * k, c[1] * k, c[2] * k]
  const mix3 = (a: V3, b: V3, t: number): V3 => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t]

  // Linear colours: matte rubber a little lighter than the arch liner behind it, the alloy the look's own.
  const RUBBER_TREAD: V3 = [0.010, 0.0105, 0.011]
  const RUBBER_SIDE: V3 = [0.013, 0.0135, 0.0145]
  const ALLOY: V3 = look.rim ? lin(look.rim) : [0.40, 0.44, 0.49]
  const LIP: V3 = look.rim ? lin(look.rim.map((v) => Math.min(1, v * 1.1))) : [0.50, 0.53, 0.58]
  const BARREL: V3 = scale(ALLOY, 0.32)
  const CAP: V3 = look.cap ? lin(look.cap) : [0.09, 0.10, 0.12]
  const LUG: V3 = [0.30, 0.31, 0.33]
  const DISC: V3 = [0.22, 0.225, 0.23]
  const HAT: V3 = [0.07, 0.07, 0.075]
  const CALIPER: V3 = look.caliper ? lin(look.caliper) : [0.55, 0.045, 0.035]
  const BACK: V3 = [0.012, 0.012, 0.014]
  const DUST_SHIELD: V3 = [0.024, 0.025, 0.028]

  // Per vertex: [spins, glowWeight, metallic, rough].
  // Rubber is rough (#584): at 0.62 its broad sheen of the sky and the studio's tubes drew tyres mid-grey, lighter than
  // a black rim.
  const M_RUBBER: Meta = [1, 0, 0, 0.86]
  const M_TREAD: Meta = [1, 0, 0, 0.93]
  // The spokes' and lip's finish, the look's own when it has one (a painted wheel: [0, 0.5]).
  const M_ALLOY: Meta = look.rimFinish ? [1, 0, look.rimFinish[0], look.rimFinish[1]] : [1, 0, 0.78, 0.36]
  const M_LIP: Meta = look.rimFinish ? M_ALLOY : [1, 0, 0.92, 0.26]
  const M_BARREL: Meta = [1, 0, 0.6, 0.5]
  const M_DUST: Meta = [0, 0, 0.25, 0.78]
  const M_ROTOR: Meta = [1, 1, 0.85, 0.42]
  const M_HAT: Meta = [1, 0, 0.4, 0.6]
  // Anodised calipers never glow: heat glow belongs to the rotor alone.
  const M_CALIPER: Meta = [0, 0, 0.28, 0.36]
  const M_CAP: Meta = [1, 0, 0.62, 0.22]

  // How much of the wheel the rim is (0.64 a tall tyre; 0.72 a low one): the bead seat's radius. A car's wheel spec
  // derives it from its tyre size (page/wheel-spec.ts `rimShare`), with its tyre kind's tread, shoulder and lettering.
  const R = look.size ?? 0.64
  const SEG = WHEEL_LOD_SEGS[lod]
  const crown = TYRE_CROWN, h = crown - R
  // The crown's `along` tells the shader its tread (0 ribs, 1 blocks, 2 a slick's plain rubber); a sidewall without
  // lettering runs its `along` past 1, beyond the moulded rings and the lettering band.
  const treadAlong = look.tread === 'block' ? 1 : look.tread === 'slick' ? 2 : 0
  const letterOff = look.lettering === false ? 2 : 0
  const hubcap = look.hubcap === true || look.shape === 'steelie'

  // Far LOD (8 segments): closed rubber tyre shell + blended outer alloy disc + closed inner back cap.
  // Drops sidewall lettering, tread grooves, lug nuts, caliper, rotor, dust-shield rings, and spokes.
  if (lod === 2) {
    lathe(m, [
      { r: R, z: -0.45, col: RUBBER_SIDE },
      { r: crown, z: -0.35, col: RUBBER_TREAD },
      { r: crown, z: 0.35, col: RUBBER_TREAD },
      { r: R, z: 0.45, col: RUBBER_SIDE },
    ], SEG, M_RUBBER, PLAIN_RUBBER)
    const rimAvg = mix3(BARREL, ALLOY, hubcap ? 0.92 : 0.55)
    lathe(m, [
      { r: R + LIP_OVER_SEAT, z: 0.455, col: LIP },
      { r: R * 0.86, z: 0.44, col: rimAvg },
      { r: 0.14 * R, z: 0.43, col: CAP },
      { r: 0, z: 0.435, col: CAP },
    ], SEG, M_ALLOY, PLAIN)
    lathe(m, [
      { r: 0, z: -0.45, col: BACK },
      { r: R, z: -0.45, col: BACK },
    ], SEG, M_RUBBER, PLAIN_RUBBER)
    return m.build(lod)
  }

  // 1. Tyre, inner bead to outer bead: inner sidewall, inner shoulder, crown, outer shoulder, outer sidewall.
  // A round shoulder (an all-terrain's) runs further round onto the crown and down the wall than a square one.
  const sh = Math.min(0.1, h * 0.4) * (0.6 + 0.8 * (look.shoulder ?? 0.5)), shZ = 0.17, flat = 0.3
  const ellipse = (from: number, to: number, sign: number, n: number): Ring[] => Array.from({ length: n + 1 }, (_, i) => {
    const phi = from + ((to - from) * i) / n
    return { r: crown - sh + sh * Math.cos(phi), z: sign * (flat + shZ * Math.sin(phi)), col: RUBBER_SIDE, along: 1 + letterOff }
  })
  const top = crown - sh
  const wall = (f: number) => 0.47 + 0.014 * Math.sin(Math.PI * Math.min(1, f * 1.25)) - 0.045 * smooth(0.7, 1, f)
  if (lod === 0) {
    const outerWall: Ring[] = [0, 0.25, 0.5, 0.75, 0.9, 1].map((f) => ({ r: top - (top - (R + 0.006)) * f, z: wall(f), col: RUBBER_SIDE, along: 1 - f + letterOff }))
    lathe(m, [
      { r: R + 0.006, z: -0.425, col: RUBBER_SIDE },
      { r: R + (top - R) * 0.5, z: -0.482, col: RUBBER_SIDE },
      { r: top, z: -0.47, col: RUBBER_SIDE },
    ], SEG, M_RUBBER, PLAIN_RUBBER)
    lathe(m, ellipse(Math.PI / 2, 0, -1, 2), SEG, M_RUBBER, PLAIN_RUBBER)
    lathe(m, [{ r: crown, z: -flat, col: RUBBER_TREAD, along: treadAlong }, { r: crown, z: 0, col: RUBBER_TREAD, along: treadAlong }, { r: crown, z: flat, col: RUBBER_TREAD, along: treadAlong }], SEG, M_TREAD, TREAD)
    lathe(m, ellipse(0, Math.PI / 2, 1, 3), SEG, M_RUBBER, SIDEWALL)
    lathe(m, outerWall, SEG, M_RUBBER, SIDEWALL)
  } else {
    // Mid LOD (16 segments): compact rubber profile, drops sidewall lettering shader path while keeping explicit rubber tag.
    lathe(m, [
      { r: R + 0.006, z: -0.425, col: RUBBER_SIDE },
      { r: top, z: -0.47, col: RUBBER_SIDE },
      { r: crown, z: -flat, col: RUBBER_SIDE },
    ], SEG, M_RUBBER, PLAIN_RUBBER)
    lathe(m, [
      { r: crown, z: -flat, col: RUBBER_TREAD, along: treadAlong },
      { r: crown, z: flat, col: RUBBER_TREAD, along: treadAlong },
    ], SEG, M_TREAD, TREAD)
    lathe(m, [
      { r: crown, z: flat, col: RUBBER_SIDE },
      ...ellipse(0, Math.PI / 2, 1, 2).slice(1),
      { r: top - (top - (R + 0.006)) * 0.5, z: wall(0.5), col: RUBBER_SIDE },
      { r: R + 0.006, z: wall(1), col: RUBBER_SIDE },
    ], SEG, M_RUBBER, PLAIN_RUBBER)
  }

  // 2. Rim: the lip over the bead, its machined face, and the barrel going in to a dark back.
  if (lod === 0) {
    lathe(m, [
      { r: R + 0.013, z: 0.428, col: LIP },
      { r: R + LIP_OVER_SEAT, z: 0.452, col: LIP },
      { r: R + 0.004, z: 0.47, col: LIP },
      { r: R - 0.022, z: 0.474, col: LIP },
      { r: R - 0.042, z: 0.464, col: LIP },
    ], SEG, M_LIP, MACHINED)
    lathe(m, [
      { r: R - 0.042, z: 0.464, col: LIP },
      { r: R - 0.054, z: 0.44, col: BARREL },
      { r: R - 0.065, z: -0.3, col: scale(BARREL, 0.3) },
    ], SEG, M_BARREL, PLAIN)
    // Inward-facing (-z) dark matte brake dust shield + inner rim flange (overlapped past R+0.006/cos(pi/24) so the
    // stationary 24-seg shield seals the spinning 48-seg inner bead seam at every angle), plus outward (+z) backing plate
    // so hardware back-face culling never opens see-through gaps between the rotor and barrel (#1180).
    lathe(m, [
      { r: 0.22 * R, z: -0.3, col: DUST_SHIELD },
      { r: R - 0.065, z: -0.3, col: DUST_SHIELD },
      { r: R + 0.018, z: -0.425, col: BACK },
    ], 24, M_DUST, PLAIN)
    lathe(m, [
      { r: R - 0.065, z: -0.299, col: DUST_SHIELD },
      { r: 0, z: -0.299, col: DUST_SHIELD },
    ], 24, M_DUST, PLAIN)
  } else {
    // Mid LOD: compact rim lip + barrel + closed dual-facing back disc (drops multi-ring dust shield).
    lathe(m, [
      { r: R + 0.013, z: 0.428, col: LIP },
      { r: R + LIP_OVER_SEAT, z: 0.462, col: LIP },
      { r: R - 0.042, z: 0.464, col: LIP },
    ], SEG, M_LIP, MACHINED)
    lathe(m, [
      { r: R - 0.042, z: 0.464, col: BARREL },
      { r: R - 0.065, z: -0.3, col: scale(BARREL, 0.3) },
    ], SEG, M_BARREL, PLAIN)
    lathe(m, [
      { r: 0, z: -0.38, col: BACK },
      { r: R + 0.024, z: -0.425, col: BACK },
    ], SEG, M_DUST, PLAIN)
    lathe(m, [
      { r: R - 0.065, z: -0.299, col: DUST_SHIELD },
      { r: 0, z: -0.299, col: DUST_SHIELD },
    ], SEG, M_DUST, PLAIN)
  }

  // 3. Brake disc behind the spokes, inner rotor face, central spindle/CV axle stub & hub hat.
  const disc = 0.8 * R
  if (lod === 0) {
    lathe(m, [
      { r: disc, z: -0.02, col: scale(DISC, 0.75), along: 0.25 },
      { r: disc, z: 0.19, col: DISC, along: 0.25 },
      { r: 0.73 * R, z: 0.19, col: DISC, along: 1.0 },
      { r: 0.50 * R, z: 0.19, col: DISC, along: 1.0 },
      { r: 0.42 * R, z: 0.19, col: DISC, along: 0.2 },
    ], 40, M_ROTOR, ROTOR)
    lathe(m, [
      { r: 0.42 * R, z: -0.02, col: DISC, along: 0.2 },
      { r: 0.50 * R, z: -0.02, col: DISC, along: 1.0 },
      { r: 0.73 * R, z: -0.02, col: DISC, along: 1.0 },
      { r: disc, z: -0.02, col: DISC, along: 0.25 },
    ], 40, M_ROTOR, ROTOR)
    lathe(m, [{ r: 0.42 * R, z: 0.19, col: HAT }, { r: 0.38 * R, z: 0.25, col: HAT }, { r: 0.2 * R, z: 0.25, col: HAT }], 24, M_HAT, PLAIN)
    lathe(m, [
      { r: 0, z: -0.42, col: HAT },
      { r: 0.15 * R, z: -0.42, col: HAT },
      { r: 0.22 * R, z: -0.30, col: HAT },
    ], 20, M_HAT, PLAIN)
  } else {
    // Mid LOD: outer rotor ring keeps brake-disc silhouette and thermal glow while dropping inner face/hat/spindle.
    lathe(m, [
      { r: disc, z: 0.19, col: DISC, along: 0.9 },
      { r: 0.42 * R, z: 0.19, col: DISC, along: 0.9 },
    ], 12, M_ROTOR, ROTOR)
  }

  // 4. Sculpted multi-piston brake caliper astride the disc's upper rear edge (LOD 0 only; dropped on mid/far LODs).
  if (lod === 0) {
    const cA = CALIPER_A_RAD, cB = CALIPER_B_RAD
    const caliper: Ring[] = [
      { r: 0.59 * R, z: -0.04, col: scale(CALIPER, 0.34) },
      { r: 0.59 * R, z: 0.25, col: scale(CALIPER, 0.68) },
      { r: 0.615 * R, z: 0.305, col: scale(CALIPER, 0.92) },
      { r: 0.67 * R, z: 0.312, col: scale(CALIPER, 1.12) },
      { r: 0.72 * R, z: 0.295, col: scale(CALIPER, 0.62) },
      { r: 0.76 * R, z: 0.312, col: scale(CALIPER, 1.12) },
      { r: 0.825 * R, z: 0.305, col: scale(CALIPER, 0.88) },
      { r: 0.855 * R, z: 0.255, col: scale(CALIPER, 0.62) },
      { r: 0.855 * R, z: -0.04, col: scale(CALIPER, 0.34) },
    ].reverse()
    lathe(m, caliper, 14, M_CALIPER, PLAIN, cA, cB)
    const calEnd = scale(CALIPER, 0.72)
    for (const [ang, sign] of [[cA, -1], [cB, 1]] as const) {
      const n: V3 = [-Math.sin(ang) * sign, Math.cos(ang) * sign, 0]
      const capIds = caliper.map((k) => m.vert([k.r * Math.cos(ang), k.r * Math.sin(ang), k.z], n, calEnd, M_CALIPER, PLAIN))
      for (let k = 1; k + 1 < caliper.length; k++) {
        if (sign < 0) m.triIdx(capIds[0], capIds[k], capIds[k + 1])
        else m.triIdx(capIds[0], capIds[k + 1], capIds[k])
      }
    }
  }

  // 5. Spokes, dished out towards the lip, wider at the rim than at the hub; a paired look is a V of two arms.
  // A baked hero rim centre replaces only these procedural spokes on LOD 0; mid LOD falls back to lightweight procedural spokes.
  const rimCentre = lod === 0 && look.rimMesh ? decodeRimMesh(look.rimMesh) : undefined
  // A steel wheel's spokes are under its hubcap.
  const SPOKES = hubcap ? 0 : look.spokes ?? 5
  const r0 = 0.2 * R, r1 = R - 0.03
  // How far the hub sits in from the lip: a deep dish's spokes rise from well inside it.
  const dish = 0.057 * (0.6 + 1.4 * (look.dish ?? 0.3))
  const face = (t: number) => 0.455 - dish * (1 - t)
  const deep = (t: number) => 0.11 - 0.05 * t
  const bend = look.swept ?? 0
  // A mesh's arms part wide enough that a neighbour's nearly meets them.
  const part = look.shape === 'mesh' ? Math.PI / SPOKES * 0.82 : 0.24
  const spokeDetail = lod === 0 ? 'full' : 'mid'
  for (let s = 0; s < (rimCentre ? 0 : SPOKES); s++) {
    const ang = (s / SPOKES) * TAU
    if (look.paired) {
      for (const [k, drop] of [[-1, 0], [1, 0.004]] as const) {
        // The two arms share a stem out of the hub, then part in straight lines to the rim, `part` rad either side.
        const fork = 0.4 * R, split = (fork - r0) / (r1 - r0), end = ang + k * part + bend
        const x0 = fork * Math.cos(ang), y0 = fork * Math.sin(ang), x1 = r1 * Math.cos(end), y1 = r1 * Math.sin(end)
        const at = (t: number) => {
          if (t <= split) return [r0 + (r1 - r0) * t, ang] as const
          const f = (t - split) / (1 - split), x = x0 + (x1 - x0) * f, y = y0 + (y1 - y0) * f
          return [Math.hypot(x, y), Math.atan2(y, x)] as const
        }
        const thin = look.shape === 'mesh' ? 0.6 : 1
        spoke(m, at, (t) => (0.048 + 0.014 * t) * thin, (t) => face(t) - drop, deep, ALLOY, M_ALLOY, 0, spokeDetail, lod === 0 ? 6 : 2)
      }
    } else {
      const wide = look.wide ?? Math.min(0.06, 0.3 / SPOKES)
      const half = bend ? (t: number) => wide * (0.4 + 0.6 * t) : (t: number) => wide * (0.72 + 0.28 * t)
      spoke(m, (t) => [r0 + (r1 - r0) * t, ang + bend * t * t], half, face, deep, ALLOY, M_ALLOY, bend ? 0.03 : 0, spokeDetail, lod === 0 ? 6 : bend ? 2 : 1)
    }
  }

  // A hubcap: a pressed disc over the steel wheel, domed to its middle, with a ring of vents near its edge.
  if (hubcap && !rimCentre) {
    if (lod === 0) {
      lathe(m, [
        { r: R - 0.035, z: 0.40, col: scale(ALLOY, 0.7) },
        { r: R - 0.06, z: 0.43, col: ALLOY },
        { r: 0.62 * R, z: 0.436, col: scale(ALLOY, 0.85) },
        { r: 0.55 * R, z: 0.425, col: scale(ALLOY, 0.6) },
        { r: 0.45 * R, z: 0.44, col: ALLOY },
        { r: 0.12 * R, z: 0.452, col: ALLOY },
      ], SEG, M_ALLOY, MACHINED)
    } else {
      lathe(m, [
        { r: R - 0.035, z: 0.40, col: scale(ALLOY, 0.75) },
        { r: 0.6 * R, z: 0.435, col: ALLOY },
        { r: 0.12 * R, z: 0.452, col: ALLOY },
      ], SEG, M_ALLOY, PLAIN)
    }
  }

  // 6. Hub: its face over the spokes' roots, the cap, and five lug nuts between the spokes (lug nuts on LOD 0 only).
  // A paired look's hub is small, so the forks of its Vs show. A baked rim centre sculpts its own hub face and
  // recessed bolts, so only the roundel cap is laid over it.
  const hub = (look.paired ? 0.25 : 0.31) * R, capR = 0.12 * R
  if (lod === 0) {
    if (!rimCentre) lathe(m, [
      { r: hub, z: 0.392, col: ALLOY },
      { r: hub - 0.012, z: 0.424, col: ALLOY },
      { r: capR + 0.008, z: 0.43, col: scale(ALLOY, 0.8) },
      { r: capR + 0.002, z: 0.432, col: scale(ALLOY, 0.5) },
    ], 24, M_ALLOY, MACHINED)
    lathe(m, [
      { r: capR, z: 0.433, col: LIP, along: capR },
      { r: capR * 0.94, z: 0.447, col: CAP, along: capR },
      { r: capR * 0.5, z: 0.454, col: CAP, along: capR },
      { r: 0, z: 0.456, col: CAP, along: capR },
    ], 24, M_CAP, CAP_KIND)
    const lugR = (look.paired ? 0.19 : 0.235) * R, nut = look.paired ? 0.026 : 0.03
    for (let k = 0; k < (rimCentre || hubcap ? 0 : 5); k++) {
      const a = (k / 5) * TAU + Math.PI / SPOKES
      const cx = lugR * Math.cos(a), cy = lugR * Math.sin(a)
      const corner = (j: number, z: number): V3 => [cx + nut * Math.cos((j / 6) * TAU), cy + nut * Math.sin((j / 6) * TAU), z]
      const up: V3 = [0, 0, 1]
      const topCenter = m.vert([cx, cy, 0.449], up, LUG, M_LIP, PLAIN)
      const topRing: number[] = []
      for (let j = 0; j < 6; j++) {
        const ca = (j / 6) * TAU
        topRing.push(m.vert(corner(j, 0.445), norm([Math.cos(ca), Math.sin(ca), 2]), LUG, M_LIP, PLAIN))
      }
      for (let j = 0; j < 6; j++) {
        const n0: V3 = [Math.cos(((j + 0.5) / 6) * TAU), Math.sin(((j + 0.5) / 6) * TAU), 0]
        m.quad(corner(j, 0.42), n0, corner(j + 1, 0.42), n0, corner(j + 1, 0.445), n0, corner(j, 0.445), n0, [LUG, LUG, LUG, LUG], M_LIP, PLAIN)
        m.triIdx(topCenter, topRing[j], topRing[(j + 1) % 6])
      }
    }
    if (rimCentre) m.appendSoup(rimCentre)
  } else {
    lathe(m, [
      { r: hub, z: 0.41, col: ALLOY },
      { r: capR, z: 0.442, col: CAP },
      { r: 0, z: 0.456, col: CAP },
    ], 12, M_CAP, PLAIN)
  }

  return m.build(lod)
}

/**
 * Expands the LOD 0 indexed wheel mesh into a flat triangle-soup vertex array (`VERT_FLOATS` floats per vertex).
 * Kept for existing geometry/material inspection gates (`wheel-spec`, `brake-heat`, `hero-modules`, `sf/gates/tyres`).
 */
export function buildWheelMesh(look: WheelLook = {}): Float32Array<ArrayBuffer> {
  const indexed = buildWheelMeshIndexed(look, 0)
  const { vertices, indices, indexCount } = indexed
  const out = new Float32Array(new ArrayBuffer(indexCount * VERT_FLOATS * 4))
  for (let i = 0; i < indexCount; i++) {
    const src = indices[i] * VERT_FLOATS
    const dst = i * VERT_FLOATS
    for (let k = 0; k < VERT_FLOATS; k++) out[dst + k] = vertices[src + k]
  }
  return out
}

// ── Static Wheel-Well Carving for Fine Looks ────────────────────────────────

/**
 * Which vehicles get wheels this frame when there are more than `max` wheels to draw (#333): the ridden one first,
 * then the nearest `eye` (cells), each whole or not at all. In the order given otherwise, so one whose wheels are
 * carved out never goes without because it was made late.
 */
export function wheelsFirst<V extends Pick<WheelVehicle, 'pos' | 'feet' | 'ridden'>>(vehicles: readonly V[], eye: readonly number[] | null, max = MAX_WHEELS): V[] {
  const all = vehicles.filter((v) => v.feet.length >= 2)
  let wanted = 0
  for (const v of all) wanted += v.feet.length
  if (wanted <= max) return all
  const far = (v: V) => (eye ? (v.pos[0] - eye[0]) ** 2 + (v.pos[1] - eye[1]) ** 2 + (v.pos[2] - eye[2]) ** 2 : 0)
  const keyed = all.map((v) => ({ v, key: v.ridden ? -1 : far(v) })).sort((a, b) => a.key - b.key)
  const out: V[] = []
  let left = max
  for (const { v } of keyed) if (v.feet.length <= left) { out.push(v); left -= v.feet.length }
  return out
}

// ── Runtime Per-Vehicle Wheel State & Instanced WebGPU Pass ─────────────────

/** Physics-reported steering angles (radians) keyed by living body id, pushed from `LIVE` records in `living.ts` (#333). */
const reportedSteer = new Map<number, number>()

/** Records the physics core's steering angle (radians) for a rolling vehicle id. */
export function setVehicleSteer(id: number, rad: number): void {
  if (Number.isFinite(rad)) reportedSteer.set(id, rad)
}

/**
 * The least share of full lock the drawn front wheels show for steering held at full (#2260). The core fades the real
 * angle with speed (about 17° at 40 km/h, 7° at 60 and 3° at 100 on the launch cars), which is right for the tyres but
 * reads as no steering at all from the chase camera. Handling is untouched: this is only what is drawn.
 */
export const SHOWN_STEER_SHARE = 0.5
/** How fast (1/s) the drawn wheels follow a steering key, near the core's own ramp (steering.rs, 6.5 to 9.5/s). */
export const SHOWN_STEER_RATE = 8

/** How far (radians) the core's angle may turn against the steering held before the floor is gone (a held slide's catch). */
export const SHOWN_STEER_FADE = 0.05

/**
 * What the drawn steering eases toward (-1..1) for the key or stick `ask` while the core steers `coreRad`. In a held
 * slide the core turns the fronts against the key to catch it (20 to 40° on the launch cars): the floor eases away
 * over `SHOWN_STEER_FADE` of that, so the wheels show the counter-lock the car has and not the bend the key asks for.
 */
export function shownSteerAsk(ask: number, coreRad: number): number {
  const along = coreRad * Math.sign(ask)
  return along >= 0 ? ask : ask * Math.max(0, 1 + along / SHOWN_STEER_FADE)
}

/**
 * The front-wheel angle to draw (radians): the core's angle, with whatever it falls short of `SHOWN_STEER_SHARE` of
 * full lock for what is held (`held`, -1..1, eased) added the way the driver steers. Anything the core turns past that
 * (low speed, a slide), and counter-steer with nothing held, is drawn as the core has it. It is continuous in both.
 */
export function shownSteer(coreRad: number, held: number, limit: number): number {
  const floor = Math.max(-1, Math.min(1, held)) * limit * SHOWN_STEER_SHARE
  if (floor === 0) return coreRad
  const way = Math.sign(floor)
  return coreRad + way * Math.max(0, Math.abs(floor) - Math.max(0, coreRad * way))
}

/** Clears cached physics steering angles (one vehicle id, or all when omitted). */
export function clearVehicleSteer(id?: number): void {
  if (id === undefined) reportedSteer.clear()
  else reportedSteer.delete(id)
}

/** One wheel's place on its car, for `wheelCrashBend`: which way the car runs, which side the wheel is on (`outLocalLat`
 * -1 on the low side), `sideSign` and `longSign` as the frame loop finds them, and the tyre in body cells. */
export interface WheelBendGeometry { readonly alongX: boolean; readonly outLocalLat: number; readonly sideSign: number; readonly longSign: number; readonly radius: number; readonly width: number; readonly steers: boolean }
/** The bend `wheelCrashBend` writes: the hub's offset in body cells, and the axle's camber, toe and tilt in radians. */
export interface WheelBend { offset: [number, number, number]; camber: number; toe: number; tilt: number }
/**
 * Hub displacement and axle camber/toe from body damage (#61), into `out`. `hub` is the rest hub in the struck mesh's
 * fine cells and `per` its fine cells a body cell. The body's move round the tyre comes from `crashPointCpu`: the crash
 * grid on screen (which keeps a tyre's envelope still, so a struck corner bends its wheel by `cornerDamage` alone;
 * legacy 6-dent fallback retired in #1147).
 */
export function wheelCrashBend(deform: DeformState, hub: readonly [number, number, number], per: number, g: WheelBendGeometry, out: WheelBend): WheelBend {
  const { alongX, outLocalLat, sideSign, longSign, radius, width } = g
  const latAxis = alongX ? 2 : 0
  const longAxis = alongX ? 0 : 2
  const latOff = outLocalLat * width * 0.45 * per
  const longOff = longSign * radius * 0.70 * per
  const sample = (dLong: number, dUp: number, dLat: number): [number, number, number] => {
    const px = hub[0] + (alongX ? dLong : dLat)
    const py = hub[1] + dUp
    const pz = hub[2] + (alongX ? dLat : dLong)
    const res = crashPointCpu(deform, [px, py, pz], [0, 1, 0])
    return [(res.pos[0] - px) / per, (res.pos[1] - py) / per, (res.pos[2] - pz) / per]
  }
  const dHub = sample(0, 0, 0)
  const dOut = sample(0, 0, latOff)
  const dTop = sample(0, radius * 0.85 * per, latOff)
  const dBot = sample(0, -radius * 0.55 * per, latOff)
  const dFwd = sample(longOff, 0, latOff * 0.9)
  const dAft = sample(-longOff, 0, latOff * 0.9)
  const dFwdTop = sample(longOff, radius * 0.85 * per, latOff)
  const dAftTop = sample(-longOff, radius * 0.85 * per, latOff)
  // Signed displacement along outward lateral axis (negative = pushed inward toward car centerline).
  const latHub = dHub[latAxis] * outLocalLat
  const latOut = dOut[latAxis] * outLocalLat
  const latTop = dTop[latAxis] * outLocalLat
  const latBot = dBot[latAxis] * outLocalLat
  const latFwd = dFwd[latAxis] * outLocalLat
  const latAft = dAft[latAxis] * outLocalLat
  const latFwdTop = dFwdTop[latAxis] * outLocalLat
  const latAftTop = dAftTop[latAxis] * outLocalLat
  // Track the crushed fender/arch inward without swallowing the wheel deep inside the engine bay (keeps bent wheel planted & visible!).
  const rawLat = Math.min(latHub, latOut, latTop, latFwd, latAft, latFwdTop, latAftTop)
  let latShift = Math.max(-width * 0.34, Math.min(width * 0.20, rawLat * 0.65))
  let longShiftRaw = dHub[longAxis]
  for (const d of [dOut, dTop, dFwd, dAft, dFwdTop, dAftTop]) {
    if (Math.abs(d[longAxis]) > Math.abs(longShiftRaw)) longShiftRaw = d[longAxis]
  }
  let longShift = Math.max(-radius * 0.28, Math.min(radius * 0.28, longShiftRaw * 0.55))
  let vertShift = Math.max(-0.25, Math.min(0.35, dHub[1]))
  // Bent control arm camber (top tilts inward when pushed in) + vertical dent gradient, and impact toe-in/out.
  let rawCamber = ((latBot - Math.min(latTop, latFwdTop, latAftTop)) / Math.max(1, radius * 1.4)) * 0.70 + Math.max(0, -latShift) * 0.12
  let rawToe = (((latFwd - latAft) * sideSign) / Math.max(1, radius * 1.4)) * 0.85
  // High cornerDamage (> 0.45) adds unmistakable broken-suspension negative camber (~8-11 deg),
  // modest suspension slump, and slight rearward setback while staying strictly clear of the rear arch lip.
  const cornerIdx = (g.steers ? 0 : 2) + (sideSign > 0 ? 1 : 0)
  const cDmg = deform.cornerDamage[cornerIdx] ?? 0
  if (cDmg > 0.45) {
    const cd = Math.min(1, (cDmg - 0.45) / 0.55)
    rawCamber = Math.max(rawCamber, 0.14 + 0.04 * cd)
    rawToe += sideSign * (0.05 + 0.04 * cd)
    longShift -= longSign * (0.12 + 0.10 * cd)
    latShift -= 0.14 + 0.08 * cd
    vertShift += 0.08 + 0.06 * cd
  }
  out.offset[0] = alongX ? longShift : latShift * outLocalLat
  out.offset[1] = vertShift
  out.offset[2] = alongX ? latShift * outLocalLat : longShift
  out.camber = Math.max(-0.34, Math.min(0.34, rawCamber))
  out.toe = Math.max(-0.30, Math.min(0.30, rawToe))
  out.tilt = Math.hypot(out.camber, out.toe)
  return out
}
interface VehicleState {
  surface: VehicleSurface
  prevPos: [number, number, number] | null
  /** The steering held, eased toward `steerInput` at `SHOWN_STEER_RATE`, for `shownSteer`. */
  held: number
  deformState?: DeformState
  deformRev: number
  /** The crash grid the cached bend read (`crashGridShown`), or undefined before upload. */
  deformGrid?: CrashGridShown
  wheels: {
    roll: number
    susp: number
    heat: number
    steer: number
    offset: [number, number, number]
    camber: number
    toe: number
    tilt: number
    detached: boolean
    tireDropCells: number
    init: boolean
    lod: WheelLod
    prevWorld: [number, number, number]
    prevAx: [number, number, number]
    prevAy: [number, number, number]
    prevAz: [number, number, number]
    /** The roll the wheel was drawn at last frame (radians, side-signed as `ActiveWheel.roll`). */
    prevRoll: number
    prevInit: boolean
    gTick: number
    gY: number
    gCX: number
    gCZ: number
    gFX: number
    gFZ: number
    gBX: number
    gBZ: number
    gRes: number
  }[]
  lastSeen: number
}

interface WheelGpuMesh {
  readonly vbuf: GPUBuffer
  readonly ibuf: GPUBuffer
  readonly indexFormat: GPUIndexFormat
  readonly indexCount: number
  readonly vertexCount: number
  readonly order: number
  readonly lod: WheelLod
}

interface WheelLodSet {
  readonly lods: readonly [WheelGpuMesh, WheelGpuMesh, WheelGpuMesh]
  lastSeen: number
}

interface ActiveWheel {
  world: [number, number, number]
  radius: number
  width: number
  ax: [number, number, number]
  ay: [number, number, number]
  az: [number, number, number]
  roll: number
  heat: number
  /** 1 for left-side wheels (where ax is negated to keep det=+1), rotating static calipers back to upper rear (#1180). */
  leftSide: number
  lodSet: WheelLodSet
  chosen: WheelGpuMesh
  state: VehicleState['wheels'][number]
}

/** What the wheels read of the world for shadow & IBL (#948, #1094): march's globals, sun maps, and optional envProbe/skySh. */
export interface WheelsWorld {
  globals: GPUBuffer
  sunMap: GPUTextureView
  envProbe?: HuskEnvProbe | null
  skySh?: HuskSkySh | null
}

export async function wheels(device: GPUDevice, format: GPUTextureFormat, localLightsBuffer: GPUBuffer, tubeLightsBuffer?: GPUBuffer, options?: { defer?: boolean; world?: () => WheelsWorld; maxMeshes?: number }): Promise<Wheels> {
  // One 3-tier indexed LOD set per look or reusable WHL1 wheelId, built/uploaded on first sight.
  const meshes = new Map<string, WheelLodSet>()
  const whlPacksPending = new Set<string>()
  let tick = 0
  const maxMeshesCap = () => options?.maxMeshes ?? (DEVICE === 'phone' ? PHONE_MAX_WHEEL_MESHES : Infinity)
  const destroyLodSet = (set: WheelLodSet) => {
    const drop = () => {
      for (const lod of set.lods) {
        lod.vbuf.destroy()
        lod.ibuf.destroy()
      }
    }
    const done = device.queue.onSubmittedWorkDone?.()
    if (done) void done.then(drop, drop)
    else drop()
  }
  // A baked rim centre is keyed by identity, so its base64 payload is never stringified per frame.
  const rimKeys = new WeakMap<object, number>()
  let rimCount = 0
  let meshOrderCounter = 0
  const keyOf = (look?: WheelLook) => {
    if (!look) return ''
    // A front look's mesh does not depend on the rear axle's look it carries.
    const { rimMesh, rear: _rear, ...rest } = look
    if (!rimMesh) return JSON.stringify(rest)
    let rim = rimKeys.get(rimMesh)
    if (rim === undefined) rimKeys.set(rimMesh, rim = ++rimCount)
    return `${JSON.stringify(rest)}#rim${rim}`
  }
  const uploadLod = (mesh: WheelIndexedMesh, order: number, releaseSource = false): WheelGpuMesh => {
    const vbuf = device.createBuffer({ label: `wheels-vbuf-l${mesh.lod}`, size: mesh.vertices.byteLength, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST })
    device.queue.writeBuffer(vbuf, 0, mesh.vertices)
    const idxBytes = (mesh.indices.byteLength + 3) & ~3
    const ibuf = device.createBuffer({ label: `wheels-ibuf-l${mesh.lod}`, size: idxBytes, usage: (GPUBufferUsage.INDEX ?? 0x0010) | GPUBufferUsage.COPY_DST })
    if (mesh.indices.byteLength === idxBytes) {
      device.queue.writeBuffer(ibuf, 0, mesh.indices)
    } else {
      const padded = new Uint16Array(new ArrayBuffer(idxBytes))
      padded.set(mesh.indices as Uint16Array)
      device.queue.writeBuffer(ibuf, 0, padded)
      releaseBuffer(padded.buffer)
    }
    if (releaseSource) {
      releaseBuffer(mesh.vertices.buffer)
      releaseBuffer(mesh.indices.buffer)
    }
    return { vbuf, ibuf, indexFormat: mesh.indexFormat, indexCount: mesh.indexCount, vertexCount: mesh.vertexCount, order, lod: mesh.lod }
  }
  /** Rescales a pack's radial wheel coordinates from its authored `rimShare` to a car axle's target `size` (enables staggered axles & wheel swapping). */
  const rescalePackLod = (lod: WheelPackLodData, srcRim: number, dstRim: number): { mesh: WheelPackLodData; ownedVerts: boolean } => {
    if (Math.abs(dstRim - srcRim) <= 0.015 || srcRim <= 0.25 || srcRim >= 0.92) return { mesh: lod, ownedVerts: false }
    const out = new Float32Array(lod.vertices)
    const n = lod.vertexCount
    const invSrc = 1 / srcRim
    const invSrcTyre = 1 / Math.max(0.05, 1 - srcRim)
    for (let i = 0; i < n; i++) {
      const o = i * VERT_FLOATS
      const x = out[o], y = out[o + 1]
      const r = Math.hypot(x, y)
      if (r < 1e-5) continue
      const rNew = r <= srcRim
        ? r * dstRim * invSrc
        : dstRim + (r - srcRim) * (1 - dstRim) * invSrcTyre
      const s = rNew / r
      out[o] = x * s
      out[o + 1] = y * s
    }
    return { mesh: { ...lod, vertices: out }, ownedVerts: true }
  }
  const uploadWheelPack = (pack: DecodedWheelPack, targetRim?: number): WheelLodSet => {
    const baseOrder = (meshOrderCounter++) * 3
    const srcRim = pack.header.rimShare
    const dstRim = targetRim !== undefined ? Math.max(0.50, Math.min(0.84, targetRim)) : srcRim
    const uploadScaled = (lod: WheelPackLodData, order: number) => {
      const { mesh, ownedVerts } = rescalePackLod(lod, srcRim, dstRim)
      try {
        return uploadLod(mesh, order, false)
      } finally {
        if (ownedVerts) releaseBuffer(mesh.vertices.buffer)
      }
    }
    return {
      lods: [
        uploadScaled(pack.lods[0], baseOrder + 0),
        uploadScaled(pack.lods[1], baseOrder + 1),
        uploadScaled(pack.lods[2], baseOrder + 2),
      ],
      lastSeen: tick,
    }
  }
  const wantedPackIds = new Set<string>()
  let packVersion = 0
  const lookMeshCache = new WeakMap<WheelLook, { ver: number; set: WheelLodSet }>()
  const unsubWheelPack = onWheelPackLoaded((id) => {
    if (!wantedPackIds.has(id)) return
    // Invalidate look bindings lazily so only the exact `whl1:<id>` or `whl1:<id>@<rim>` key actually drawn is uploaded (#544).
    packVersion++
  })
  const evictIdleMeshes = () => {
    const cap = maxMeshesCap()
    if (!Number.isFinite(cap) || meshes.size <= cap) return
    let evicted = false
    while (meshes.size > cap) {
      let victimKey: string | null = null
      let victimSet: WheelLodSet | null = null
      for (const [k, set] of meshes) {
        if (set.lastSeen >= tick) continue
        if (!victimSet || set.lastSeen < victimSet.lastSeen) {
          victimKey = k
          victimSet = set
        }
      }
      if (victimKey === null || !victimSet) break
      meshes.delete(victimKey)
      destroyLodSet(victimSet)
      evicted = true
    }
    if (evicted) packVersion++
  }
  const meshSetOf = (look?: WheelLook): WheelLodSet => {
    if (look) {
      const fast = lookMeshCache.get(look)
      if (fast && fast.ver === packVersion) {
        fast.set.lastSeen = tick
        return fast.set
      }
    }
    const wid = look?.wheelId
    if (wid && isValidWheelId(wid)) {
      wantedPackIds.add(wid)
      const cached = getCachedWheelPack(wid)
      if (cached) {
        const wantRim = typeof look?.size === 'number' && Math.abs(look.size - cached.header.rimShare) > 0.015
          ? Math.round(Math.max(0.50, Math.min(0.84, look.size)) * 100) / 100
          : undefined
        const packKey = wantRim !== undefined ? `whl1:${wid}@${wantRim}` : `whl1:${wid}`
        let set = meshes.get(packKey)
        if (!set) {
          set = uploadWheelPack(cached, wantRim)
          meshes.set(packKey, set)
        } else {
          set.lastSeen = tick
        }
        if (look) lookMeshCache.set(look, { ver: packVersion, set })
        return set
      }
      if (!whlPacksPending.has(wid)) {
        whlPacksPending.add(wid)
        void loadWheelPack(wid).catch(() => {})
      }
    }
    const key = keyOf(look)
    let set = meshes.get(key)
    if (!set) {
      const baseOrder = (meshOrderCounter++) * 3
      set = {
        lods: [
          uploadLod(buildWheelMeshIndexed(look, 0), baseOrder + 0, true),
          uploadLod(buildWheelMeshIndexed(look, 1), baseOrder + 1, true),
          uploadLod(buildWheelMeshIndexed(look, 2), baseOrder + 2, true),
        ],
        lastSeen: tick,
      }
      meshes.set(key, set)
    } else {
      set.lastSeen = tick
    }
    if (look) lookMeshCache.set(look, { ver: packVersion, set })
    return set
  }
  if (!options?.defer) meshSetOf()
  /** Reusable pool of per-(look, lod) instanced draw runs (zero per-frame heap allocations). */
  const runs: { mesh: WheelGpuMesh; first: number; count: number }[] = []
  let runCount = 0
  const visible: ActiveWheel[] = []
  const lodCounts: [number, number, number] = [0, 0, 0]

  // Lightweight fallback IBL/SH resources (zero unused material textures; lazy-safe for both real WebGPU and minimal test mocks).
  const envWords = new Float32Array(new ArrayBuffer(HUSK_ENV_WORDS * 4))
  const envUniform = device.createBuffer({ label: 'wheels-env-uniform', size: HUSK_ENV_WORDS * 4, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
  const dummySkySh = device.createBuffer({ label: 'wheels-dummy-sky-sh', size: 9 * 16, usage: GPUBufferUsage.UNIFORM })
  const dummyEnvProbeTex = typeof device.createTexture === 'function'
    ? device.createTexture({
        label: 'wheels-dummy-env-probe',
        size: [1, 1, 6],
        format: 'rgba16float',
        usage: GPUTextureUsage.TEXTURE_BINDING,
      })
    : null
  const dummyEnvProbeView = dummyEnvProbeTex
    ? dummyEnvProbeTex.createView({ dimension: 'cube' })
    : ({} as GPUTextureView)
  const dummyEnvSampler = typeof device.createSampler === 'function'
    ? device.createSampler({ magFilter: 'linear', minFilter: 'linear', mipmapFilter: 'linear' })
    : ({} as GPUSampler)
  const writeWheelEnv = (probe?: HuskEnvProbe | null, skySh?: HuskSkySh | null) => {
    envWords[0] = probe ? (probe.weight ?? 1) : 0
    envWords[1] = probe ? probe.maxMip : 0
    envWords[2] = probe ? (probe.exposureScale ?? 1) : 1
    envWords[3] = probe ? (probe.softboxGain ?? 1) : 1
    envWords[4] = skySh ? skySh.exposure : 0
    envWords[5] = skySh ? skySh.blend : 0
    envWords[6] = 0
    envWords[7] = 0
    device.queue.writeBuffer(envUniform, 0, envWords)
  }
  let explicitEnvProbe: HuskEnvProbe | null | undefined = undefined
  let explicitSkySh: HuskSkySh | null | undefined = undefined

  const uniformAlign = Math.max(256, device.limits?.minUniformBufferOffsetAlignment ?? 256)
  const uniformStride = Math.ceil(UNIFORM_BYTES / uniformAlign) * uniformAlign
  const bindLayout = device.createBindGroupLayout({
    entries: [
      { binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: 'uniform', hasDynamicOffset: true, minBindingSize: UNIFORM_BYTES } },
      { binding: 1, visibility: GPUShaderStage.FRAGMENT, buffer: {} },
      { binding: 2, visibility: GPUShaderStage.FRAGMENT, buffer: {} },
    ],
  })
  // Group 1: world sun maps + city HDR envProbeTex cubemap + L2 sky SH irradiance (#948, #1094).
  const worldLayout = device.createBindGroupLayout({
    label: 'wheels-world-bgl',
    entries: [
      { binding: 0, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
      { binding: 1, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'unfilterable-float', viewDimension: '2d-array' } },
      { binding: 2, visibility: GPUShaderStage.FRAGMENT, texture: { viewDimension: 'cube' } },
      { binding: 3, visibility: GPUShaderStage.FRAGMENT, sampler: {} },
      { binding: 4, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
      { binding: 5, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
    ],
  })
  const pipelineLayout = device.createPipelineLayout({ bindGroupLayouts: [bindLayout, worldLayout] })
  let noWorld: WheelsWorld | null = null
  let noWorldSunTex: GPUTexture | null = null
  let worldBound: {
    globals: GPUBuffer
    sunMap: GPUTextureView
    envTex: GPUTextureView
    envSampler: GPUSampler
    skyBuf: GPUBuffer
    group: GPUBindGroup
  } | null = null
  const worldGroup = () => {
    const w = options?.world?.() ?? (noWorld ??= (() => {
      noWorldSunTex = device.createTexture({ label: 'wheels-no-world-sun', size: [1, 1, 1], format: 'r32float', usage: GPUTextureUsage.TEXTURE_BINDING })
      return {
        globals: device.createBuffer({ label: 'wheels-no-world-globals', size: GLOBALS_BYTES, usage: GPUBufferUsage.UNIFORM }),
        sunMap: noWorldSunTex.createView({ dimension: '2d-array' }),
      }
    })())
    const probe = explicitEnvProbe !== undefined ? explicitEnvProbe : ((w as WheelsWorld).envProbe ?? null)
    const sky = explicitSkySh !== undefined ? explicitSkySh : ((w as WheelsWorld).skySh ?? null)
    writeWheelEnv(probe, sky)
    const envTex = probe ? probe.texture : dummyEnvProbeView
    const envSampler = probe ? probe.sampler : dummyEnvSampler
    const skyBuf = sky ? sky.shBuffer : dummySkySh
    if (
      !worldBound ||
      worldBound.globals !== w.globals ||
      worldBound.sunMap !== w.sunMap ||
      worldBound.envTex !== envTex ||
      worldBound.envSampler !== envSampler ||
      worldBound.skyBuf !== skyBuf
    ) {
      worldBound = {
        globals: w.globals,
        sunMap: w.sunMap,
        envTex,
        envSampler,
        skyBuf,
        group: device.createBindGroup({
          label: 'wheels-world-bg',
          layout: worldLayout,
          entries: [
            { binding: 0, resource: { buffer: w.globals } },
            { binding: 1, resource: w.sunMap },
            { binding: 2, resource: envTex },
            { binding: 3, resource: envSampler },
            { binding: 4, resource: { buffer: skyBuf } },
            { binding: 5, resource: { buffer: envUniform } },
          ],
        }),
      }
    }
    return worldBound.group
  }
  const vertexBuffers: GPUVertexBufferLayout[] = [
    {
      arrayStride: VERT_FLOATS * 4,
      stepMode: 'vertex',
      attributes: [
        { shaderLocation: 0, offset: 0, format: 'float32x3' },
        { shaderLocation: 1, offset: 12, format: 'float32x3' },
        { shaderLocation: 2, offset: 24, format: 'float32x3' },
        { shaderLocation: 3, offset: 36, format: 'float32x4' },
        { shaderLocation: 8, offset: 52, format: 'float32x2' },
      ],
    },
    {
      arrayStride: INST_FLOATS * 4,
      stepMode: 'instance',
      attributes: [
        { shaderLocation: 4, offset: 0, format: 'float32x4' },
        { shaderLocation: 5, offset: 16, format: 'float32x4' },
        { shaderLocation: 6, offset: 32, format: 'float32x4' },
        { shaderLocation: 7, offset: 48, format: 'float32x4' },
        { shaderLocation: 9, offset: 64, format: 'float32x4' },
        { shaderLocation: 10, offset: 80, format: 'float32x4' },
        { shaderLocation: 11, offset: 96, format: 'float32x4' },
        { shaderLocation: 12, offset: 112, format: 'float32x4' },
      ],
    },
  ]
  const wheelColour = (mod: GPUShaderModule, targetFormat: GPUTextureFormat): GPURenderPipelineDescriptor => ({
    label: 'wheels',
    layout: pipelineLayout,
    vertex: { module: mod, entryPoint: 'vs', buffers: vertexBuffers },
    fragment: { module: mod, entryPoint: 'fs', targets: [{ format: targetFormat }] },
    primitive: { topology: 'triangle-list', frontFace: 'ccw', cullMode: 'back' },
    depthStencil: { format: DEPTH, depthWriteEnabled: true, depthCompare: 'greater' },
  })
  let wheelMod: GPUShaderModule | null = null
  let pipeline: GPURenderPipeline | null = null
  let pipelineVel: GPURenderPipeline | null = null
  let alphaPipeline: GPURenderPipeline | undefined
  let warming: Promise<void> | null = null
  const warm = (): Promise<void> => {
    if (pipeline && pipelineVel) return Promise.resolve()
    return (warming ??= shader(device, 'wheels', WHEELS_WGSL).then((mod) => {
      wheelMod = mod
      const vertexState: GPUVertexState = { module: mod, entryPoint: 'vs', buffers: vertexBuffers }
      return Promise.all([
        createRenderPipelineAsync(device, wheelColour(mod, format), { warmPhase: 'first5m' }),
        createRenderPipelineAsync(device, {
          label: 'wheels-vel',
          layout: pipelineLayout,
          vertex: vertexState,
          fragment: { module: mod, entryPoint: 'fs_vel', targets: [{ format }, { format: VELOCITY_FORMAT }] },
          primitive: { topology: 'triangle-list', frontFace: 'ccw', cullMode: 'back' },
          depthStencil: { format: DEPTH, depthWriteEnabled: true, depthCompare: 'greater' },
        }, { warmPhase: 'first5m' }),
      ])
    }).then(
      ([p, pv]) => {
        pipeline = p; pipelineVel = pv
        if (format !== 'rgba16float' && !alphaPipeline && wheelMod) {
          void createRenderPipelineAsync(device, wheelColour(wheelMod, 'rgba16float'), { warmPhase: 'first5m' }).then((ap) => {
            if (!alphaPipeline) alphaPipeline = ap
          }, () => {})
        }
      },
      (e) => { warming = null; console.error('wheels pipeline failed', e) },
    ))
  }
  if (!options?.defer) await warm()

  const instBuf = device.createBuffer({ label: 'wheels-instances', size: MAX_WHEELS * INST_FLOATS * 4, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST })
  let reflInstBuf: GPUBuffer | null = null
  const uniforms = device.createBuffer({ label: 'wheels-uniforms', size: uniformStride * 2, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
  const ownedFallbackTubes = tubeLightsBuffer ? null : device.createBuffer({ label: 'wheels-tubes-fallback', size: TUBE_LIGHTS_BYTES, usage: GPUBufferUsage.UNIFORM })
  const fallbackTubes = tubeLightsBuffer ?? ownedFallbackTubes!
  const makeBind = (tubes: GPUBuffer) =>
    device.createBindGroup({
      layout: bindLayout,
      entries: [
        { binding: 0, resource: { buffer: uniforms, offset: 0, size: UNIFORM_BYTES } },
        { binding: 1, resource: { buffer: localLightsBuffer } },
        { binding: 2, resource: { buffer: tubes } },
      ],
    })
  const bind = makeBind(fallbackTubes)
  let reflBind: GPUBindGroup | null = null
  let reflBindTubes: GPUBuffer | null = null
  let preparedSlot: 0 | 1 = 0
  let preparedTubes: GPUBuffer = fallbackTubes

  const instData = new Float32Array(new ArrayBuffer(MAX_WHEELS * INST_FLOATS * 4))
  const uniformData = new Float32Array(new ArrayBuffer(UNIFORM_BYTES))
  const prevCamEye: [number, number, number] = [0, 0, 0]
  const prevCamWrap = {
    eye: prevCamEye,
    forward: [0, 0, 1] as readonly [number, number, number],
    right: [1, 0, 0] as readonly [number, number, number],
    up: [0, 1, 0] as readonly [number, number, number],
    tanHalf: 1,
  }
  const reducedMotion = typeof matchMedia === 'function' ? matchMedia('(prefers-reduced-motion: reduce)') : null

  const states = new Map<number, VehicleState>()
  const debugView = new Map<number, { steer: number; wheels: readonly WheelDebug[]; surface: VehicleSurface }>()
  const active: ActiveWheel[] = []
  let sun: [number, number, number] = [0.52, 0.62, 0.59]
  let sunLen = Math.hypot(sun[0], sun[1], sun[2])
  let day = 1
  let sunDay = 1
  let calSunCol: [number, number, number, number] = [0, 0, 0, 0]
  let calAmbient: [number, number, number, number] = [0, 0, 0, 1]
  let lastCount = 0
  let preparedWriteVel = false
  let preparedAlpha = false
  /** Where the eye was when the wheels were last drawn (cells): the nearest vehicles get wheels first. */
  let lastEye: [number, number, number] | null = null

  const self: Wheels = {
    get count() { return lastCount },
    get lodCounts() { return lodCounts },
    get state() { return debugView },
    light(from, isDay, direct = 1, sunColour, ambient) {
      sun = [from[0], from[1], from[2]]
      sunLen = Math.hypot(sun[0], sun[1], sun[2]) || 1
      day = isDay
      sunDay = isDay * direct
      if (sunColour) {
        calSunCol[0] = sunColour[0]; calSunCol[1] = sunColour[1]; calSunCol[2] = sunColour[2]; calSunCol[3] = sunColour[3]
      } else {
        calSunCol[3] = 0
      }
      if (ambient) {
        calAmbient[0] = ambient[0]; calAmbient[1] = ambient[1]; calAmbient[2] = ambient[2]; calAmbient[3] = ambient[3]
      }
    },
    setEnv(envProbe, skySh) {
      explicitEnvProbe = envProbe ?? null
      explicitSkySh = skySh ?? null
    },
    clear() {
      states.clear()
      debugView.clear()
      clearVehicleSteer()
      active.length = 0
      visible.length = 0
      runCount = 0
      lodCounts[0] = 0; lodCounts[1] = 0; lodCounts[2] = 0
      lastCount = 0
    },
    destroy() {
      unsubWheelPack()
      self.clear()
      for (const set of meshes.values()) destroyLodSet(set)
      meshes.clear()
      instBuf.destroy()
      reflInstBuf?.destroy()
      reflInstBuf = null
      uniforms.destroy()
      ownedFallbackTubes?.destroy()
      envUniform.destroy()
      dummySkySh.destroy()
      dummyEnvProbeTex?.destroy()
      noWorld?.globals.destroy()
      noWorldSunTex?.destroy()
      noWorld = null
      noWorldSunTex = null
      worldBound = null
    },
    cool(id) {
      for (const w of states.get(id)?.wheels ?? []) if (w.heat > 0) w.heat = 0
    },
    step(dt, vehicles, groundUnder, detachedByVehicle) {
      tick++
      active.length = 0
      if (!vehicles.length) {
        lastCount = 0
        if (states.size) { states.clear(); debugView.clear() }
        return
      }
      const clampedDt = Math.max(0, Math.min(0.1, dt))
      const calm = reducedMotion?.matches === true

      for (const v of wheelsFirst(vehicles, lastEye)) {
        const detachedMask = ((v.detachedWheels ?? detachedByVehicle?.get(v.id) ?? 0) | 0) & 0x0f
        let st = states.get(v.id)
        if (!st || st.wheels.length !== v.feet.length) {
          st = {
            surface: { heat: 0, speedKmh: 0, grime: 0 },
            prevPos: [v.pos[0], v.pos[1], v.pos[2]],
            held: 0,
            deformState: undefined,
            deformRev: -1,
            wheels: v.feet.map(() => ({
              roll: 0, susp: 0, heat: 0, steer: 0, offset: [0, 0, 0] as [number, number, number],
              camber: 0, toe: 0, tilt: 0, detached: false, tireDropCells: 0, init: false, lod: 0 as WheelLod,
              prevWorld: [0, 0, 0] as [number, number, number],
              prevAx: [1, 0, 0] as [number, number, number],
              prevAy: [0, 1, 0] as [number, number, number],
              prevAz: [0, 0, 1] as [number, number, number],
              prevRoll: 0,
              prevInit: false,
              gTick: -99,
              gY: 0,
              gCX: 0,
              gCZ: 0,
              gFX: 0,
              gFZ: 0,
              gBX: 0,
              gBZ: 0,
              gRes: 0,
            })),
            lastSeen: tick,
          }
          states.set(v.id, st)
          debugView.set(v.id, { steer: 0, wheels: st.wheels, surface: st.surface })
        }
        st.lastSeen = tick

        const localFwd = FRONTS[v.front & 3]
        const localRight: [number, number, number] = [-localFwd[2], 0, localFwd[0]]
        const alongX = (v.front & 3) < 2
        const latSpan = alongX ? v.size[2] : v.size[0]
        const bodyFwd = turned(v.rot, localFwd)
        const bodyRight = turned(v.rot, localRight)
        const bodyUp = turned(v.rot, [0, 1, 0])

        // Estimate forward speed from live telemetry when driven, or from frame-to-frame motion when coasting/parked.
        const movedDist = st.prevPos ? Math.hypot(v.pos[0] - st.prevPos[0], v.pos[1] - st.prevPos[1], v.pos[2] - st.prevPos[2]) : 0
        if (movedDist > 50) for (const ws of st.wheels) { ws.init = false; ws.prevInit = false; ws.gTick = -99 }
        let fwdSpeed = v.fwdSpeed
        if (fwdSpeed === undefined) {
          if (st.prevPos && movedDist <= 50 && clampedDt > 0.001) {
            const dx = v.pos[0] - st.prevPos[0], dy = v.pos[1] - st.prevPos[1], dz = v.pos[2] - st.prevPos[2]
            const raw = (dx * bodyFwd[0] + dy * bodyFwd[1] + dz * bodyFwd[2]) / clampedDt
            fwdSpeed = Math.abs(raw) < 1500 ? raw : 0
          } else {
            fwdSpeed = 0
          }
        }
        st.prevPos = [v.pos[0], v.pos[1], v.pos[2]]

        const throttle = v.throttle ?? 0
        stepVehicleSurface(st.surface, clampedDt, fwdSpeed, throttle)
        const brake = v.brake ?? 0
        const handbrake = v.handbrake ?? false
        const slip = v.slip ?? 0
        const burnout = v.burnout ?? 0
        const pinned = v.pinned ?? false

        // Use the physics core's reported steering angle (radians) directly; fall back to steerInput * steerLimit
        // only when a standalone caller did not supply core telemetry (#333).
        const coreSteer = v.steerRad !== undefined ? v.steerRad : reportedSteer.get(v.id)
        const steerLimit = v.steerLimit > 0 ? v.steerLimit : 0.55
        const maxSteer = steerLimit * 1.1
        const steerScale = calm ? 0.55 : 1.0
        // A non-finite input is no steering, so neither angle nor the eased `held` can take a NaN and keep it (#2260).
        const ask = v.steerInput !== undefined && Number.isFinite(v.steerInput) ? Math.max(-1, Math.min(1, v.steerInput)) : 0
        const rawSteer = coreSteer !== undefined && Number.isFinite(coreSteer)
          ? coreSteer
          : ask * steerLimit
        st.held += (shownSteerAsk(ask, rawSteer) - st.held) * Math.min(1, clampedDt * SHOWN_STEER_RATE)
        if (!Number.isFinite(st.held)) st.held = 0
        const targetSteer = Math.max(-maxSteer, Math.min(maxSteer, rawSteer * steerScale))
        // The road wheels show the steering held (`shownSteer`); the cabin steering wheel (the sculpted rig's
        // `steerRatio` × this state's `steer`, 7 to 13.4) keeps the car's own angle, or at speed it would spin past half a turn.
        const shownTarget = Math.max(-maxSteer, Math.min(maxSteer, shownSteer(rawSteer, st.held, steerLimit) * steerScale))
        const dbg = debugView.get(v.id)
        if (dbg) dbg.steer = targetSteer

        const minReach = Math.min(...v.feet.map((f) => f.reach))
        const offX = (v.bornLow[0] - v.low[0]) + v.bornCom[0]
        const offY = (v.bornLow[1] - v.low[1]) + v.bornCom[1]
        const offZ = (v.bornLow[2] - v.low[2]) + v.bornCom[2]

        for (let i = 0; i < v.feet.length; i++) {
          const foot = v.feet[i]
          const ws = st.wheels[i]
          if (isWheelDetached(detachedMask, i)) {
            ws.detached = true
            ws.susp = 0
            ws.heat = 0
            ws.steer = 0
            ws.init = false
            ws.prevInit = false
            continue
          }
          // A wheel that comes back recomputes its bend: the grid may have arrived while it was off (#1147).
          const reattached = ws.detached
          ws.detached = false
          const prof = v.profile?.feet[i]

          const fLat = alongX ? foot.at[2] : foot.at[0]
          const sideLow = fLat < latSpan * 0.5
          // Right side in vehicle frame (+bodyRight): check dot of outward direction with localRight.
          const outLocalLat = sideLow ? -1 : 1
          const latDotRight = alongX ? localRight[2] : localRight[0]
          const sideSign = outLocalLat * latDotRight >= 0 ? 1 : -1

          // Radius, width, lateral placement, and rest hub height (from carved fine profile or coarse body fallback).
          let radius: number
          let width: number
          let wheelLat: number
          let restHubY: number
          let maxBump: number
          if (prof) {
            radius = prof.radius
            width = prof.width
            wheelLat = prof.centerLat
            restHubY = prof.restHubY
            maxBump = prof.maxBump
          } else {
            // Coarse `car` body (no fine look): proud outside the 1-cell static wheel to prevent z-fighting.
            radius = Math.max(3.05, Math.min(3.45, minReach * 0.55))
            width = Math.max(2.3, radius * 0.72)
            wheelLat = sideLow ? 0.8 : latSpan - 0.8
            restHubY = foot.at[1]
            maxBump = 0.85
          }

          // Wheel hub displacement and axle camber/toe tilt from vehicle body dents (#61), cached per deform revision so undamaged frames pay zero CPU.
          const hx = alongX ? foot.at[0] : wheelLat
          const hz = alongX ? wheelLat : foot.at[2]
          const hasDeform = !!(v.deform && v.deform.impactCount > 0 && v.fineLow && v.finePer)
          // Keyed on the grid on screen too: it lags the dents' revision while a rebuild waits, and replaces the dents
          // at the same revision when the renderer first builds it (#1147).
          const grid = hasDeform ? crashGridShown(v.deform) : undefined
          const deformDirty = hasDeform ? (reattached || st.deformState !== v.deform || st.deformRev !== v.deform!.revision || st.deformGrid !== grid) : (st.deformRev !== -1)
          let bendX = 0, bendY = 0, bendZ = 0, camber = 0, toe = 0
          if (hasDeform && deformDirty) {
            const per = v.finePer!
            wheelCrashBend(v.deform!, [(hx - v.fineLow![0]) * per, (restHubY - v.fineLow![1]) * per, (hz - v.fineLow![2]) * per], per,
              { alongX, outLocalLat, sideSign, longSign: (v.front & 1) === 0 ? 1 : -1, radius, width, steers: !!foot.steers }, ws)
            bendX = ws.offset[0]; bendY = ws.offset[1]; bendZ = ws.offset[2]
            camber = ws.camber; toe = ws.toe
          } else if (hasDeform) {
            bendX = ws.offset[0]; bendY = ws.offset[1]; bendZ = ws.offset[2]
            camber = ws.camber; toe = ws.toe
          } else if (deformDirty) {
            ws.offset[0] = 0; ws.offset[1] = 0; ws.offset[2] = 0
            ws.camber = 0; ws.toe = 0; ws.tilt = 0
          }

          const restOff = turned(v.rot, [hx + bendX - offX, restHubY + bendY - offY, hz + bendZ - offZ])
          const restW: [number, number, number] = [v.pos[0] + restOff[0], v.pos[1] + restOff[1], v.pos[2] + restOff[2]]

          // Independent per-wheel suspension compression sampled across the full tyre contact patch (center + front/back
          // footprint) so tires rest flush atop stepped hillside SF streets without clipping into uphill treads!
          // Cache the resolved height per wheel across unchanged quantized cells (8-tick TTL) to cut repeated
          // `world_under` + `world_road_top` FFI work on parked and slow vehicles (#2855).
          const rayY = restW[1] + Math.max(2.5, radius * 0.9)
          const footSpan = Math.min(2.4, radius * 0.55)
          const fxW = restW[0] + bodyFwd[0] * footSpan, fzW = restW[2] + bodyFwd[2] * footSpan
          const bxW = restW[0] - bodyFwd[0] * footSpan, bzW = restW[2] - bodyFwd[2] * footSpan
          const qy = Math.floor(rayY), qcx = Math.floor(restW[0]), qcz = Math.floor(restW[2])
          const qfx = Math.floor(fxW), qfz = Math.floor(fzW), qbx = Math.floor(bxW), qbz = Math.floor(bzW)
          let groundY: number
          if (!reattached && tick - ws.gTick < 8
            && ws.gY === qy && ws.gCX === qcx && ws.gCZ === qcz
            && ws.gFX === qfx && ws.gFZ === qfz && ws.gBX === qbx && ws.gBZ === qbz) {
            groundY = ws.gRes
          } else {
            const gC = groundUnder(restW[0], rayY, restW[2])
            const gF = groundUnder(fxW, rayY, fzW)
            const gB = groundUnder(bxW, rayY, bzW)
            groundY = Math.max(gC, Math.min(gC + 0.45, Math.max(gF, gB)))
            ws.gTick = tick; ws.gY = qy; ws.gCX = qcx; ws.gCZ = qcz
            ws.gFX = qfx; ws.gFZ = qfz; ws.gBX = qbx; ws.gBZ = qbz; ws.gRes = groundY
          }
          // A profiled tandem pair seats on its true radius and has short travel in both directions.
          const tandem = prof !== undefined && v.feet.length === 2 && wheelLat === latSpan * 0.5
          const minDroop = tandem ? -maxBump : -Math.min(1.35, Math.max(0.85, Math.min(radius * 0.34, foot.reach * 0.24)))
          const tireShredded = ((v.tireShredded ?? 0) & (1 << i)) !== 0
          const rawPressure = v.tirePressure && i < v.tirePressure.length ? v.tirePressure[i] : 1
          const tirePressure = Number.isFinite(rawPressure) ? Math.max(0, Math.min(1, rawPressure)) : 1
          const tireDropCells = tireShredded
            ? Math.min(radius * 0.28, 0.95)
            : tirePressure < 0.999
              ? (1 - tirePressure) * 0.85
              : 0
          ws.tireDropCells = tireDropCells
          const effectiveRadius = Math.max(0.5, radius - tireDropCells)
          const groundDelta = bodyUp[1] > 0.35 ? (groundY + effectiveRadius + (tandem ? 0 : 0.04) - restW[1]) / bodyUp[1] : 0
          // Prefer real physics spring compression (`WHEELS.press`, static sag 0.4 * foot.reach) when the core reports
          // it for the driven vehicle so bumpstop slams, dynamic ramps, and airborne droop match the solver directly,
          // while preventing flat rims or stepped hillside treads from clipping beneath static ground.
          const hasCorePress = bodyUp[1] > 0.35 && !!(v.press && i < v.press.length && Number.isFinite(v.press[i]))
          let rawDelta = groundDelta
          if (hasCorePress) {
            const isDown = !v.down || i >= v.down.length || v.down[i] !== 0
            // Align physics spring rest height (`foot.at[1] - 0.6 * foot.reach` at `press = 0.4`) with the
            // drawn tyre's rest bottom (`restHubY - radius`) so mismatched profiles never float above asphalt.
            const restOffset = (foot.at[1] - 0.6 * foot.reach) - (restHubY - radius)
            const physDelta = isDown ? (v.press![i] - 0.4) * foot.reach + restOffset : minDroop
            // Never let a grounded wheel sink below static ground; `maxBump` caps upward travel smoothly in the arch.
            rawDelta = isDown ? Math.max(physDelta, groundDelta) : physDelta
          }
          const clampedDelta = Math.max(minDroop, Math.min(maxBump, rawDelta))
          if (!ws.init) {
            ws.susp = clampedDelta
            ws.init = true
          } else if (calm) {
            ws.susp += (Math.max(Math.max(minDroop, -0.85 - tireDropCells), Math.min(0.45, clampedDelta)) - ws.susp) * Math.min(1, clampedDt * 8)
          } else {
            const dampRate = hasCorePress
              ? (clampedDelta > ws.susp ? 60 : 28)
              : (clampedDelta > ws.susp ? 24 : 14)
            ws.susp += (clampedDelta - ws.susp) * Math.min(1, clampedDt * dampRate)
          }

          // Roll integration: road speed + rear burnout/drift wheelspin + handbrake rear lockup.
          // During a burnout the core pins front steering brakes and spins only the rear wheels (#333).
          const rollRadius = tandem ? radius : Math.max(1.5, radius)
          let omega = fwdSpeed / rollRadius
          if (v.rims && i < v.rims.length) {
            omega = v.rims[i] / rollRadius
          } else if (pinned && foot.steers) {
            // The core holds the steering wheels still whenever it is in a burnout, whatever the burnout look says.
            omega = 0
          } else if (burnout > 0.05) {
            if (!foot.steers) omega = Math.max(omega, 18 + burnout * 20)
          } else if (foot.drives && slip > 0.25 && throttle > 0.35) {
            omega += slip * 12 * Math.sign(throttle)
          } else if (!foot.steers && handbrake && throttle <= 0.15) {
            omega *= 0.08
          } else if (brake > 0.7 && Math.abs(fwdSpeed) > 35) {
            omega *= 0.45
          }
          if (calm) omega *= 0.45
          ws.roll = (ws.roll + omega * clampedDt) % (Math.PI * 2)

          // Brake rotor thermal heating under sustained heavy braking (front biased; cooling airflow scales with speed).
          const absSpd = Math.abs(fwdSpeed)
          const spdFactor = Math.max(0, Math.min(1, (absSpd - 36) / 260))
          const brakeForce = brake > 0.15 ? brake * brake : 0
          const serviceBrake = (pinned && foot.steers ? 0 : brakeForce) * spdFactor * (foot.steers ? 1.0 : 0.6)
          const rearDrag = !foot.steers && handbrake && throttle <= 0.25 ? spdFactor * 0.45 : 0
          const heatInput = Math.max(serviceBrake, rearDrag)
          const coolRate = 0.075 + Math.min(0.14, absSpd * 0.0005)
          if (heatInput > 0.06) {
            const heatRate = (calm ? 0.26 : 0.44) * heatInput
            ws.heat = Math.min(1, ws.heat + Math.max(0, heatRate - coolRate * 0.35) * clampedDt)
          } else {
            ws.heat = Math.max(0, ws.heat - coolRate * clampedDt)
          }

          // Wheel steering yaw (front steerable wheels only) + impact toe/camber tilt (#61) + exploded wreck slump/deflation (#584).
          const isWrecked = !!v.wrecked
          let wreckCamber = 0
          let wreckToe = 0
          const axScale = isWrecked ? 1.06 : 1.0
          const ayScale = isWrecked ? 0.86 : 1.0
          const effR = radius * ayScale
          if (isWrecked) {
            const camPattern = [0.12, -0.10, -0.09, 0.11]
            const toePattern = [0.11, -0.08, -0.04, 0.05]
            wreckCamber = camPattern[i & 3] ?? 0.09
            wreckToe = toePattern[i & 3] ?? 0
            // Drop every deflated melted tire cleanly onto groundY so all 4 corners visibly meet the asphalt and support the hulk!
            const wreckSusp = (groundY + effR + 0.06 - restW[1]) / Math.max(0.35, bodyUp[1])
            ws.susp = Math.max(-1.25, Math.min(maxBump * 0.95, wreckSusp))
          }
          const wheelSteer = (foot.steers ? shownTarget : 0) + toe + wreckToe
          ws.steer = wheelSteer
          const cs = Math.cos(wheelSteer), sn = Math.sin(wheelSteer)
          // Multiplying ax by sideSign keeps det([ax, ay, az]) = +1 on both left and right sides so hardware
          // back-face culling (frontFace: 'ccw', cullMode: 'back') never turns left-side wheels inside-out (#1180).
          const ax: [number, number, number] = [
            (bodyFwd[0] * cs + bodyRight[0] * sn) * axScale * sideSign,
            (bodyFwd[1] * cs + bodyRight[1] * sn) * axScale * sideSign,
            (bodyFwd[2] * cs + bodyRight[2] * sn) * axScale * sideSign,
          ]
          const srX = bodyRight[0] * cs - bodyFwd[0] * sn
          const srY = bodyRight[1] * cs - bodyFwd[1] * sn
          const srZ = bodyRight[2] * cs - bodyFwd[2] * sn
          const az0: [number, number, number] = [srX * sideSign, srY * sideSign, srZ * sideSign]
          const totalCamber = camber + wreckCamber
          const cc = Math.cos(totalCamber), sc = Math.sin(totalCamber)
          const ay: [number, number, number] = [
            (bodyUp[0] * cc - az0[0] * sc) * ayScale,
            (bodyUp[1] * cc - az0[1] * sc) * ayScale,
            (bodyUp[2] * cc - az0[2] * sc) * ayScale,
          ]
          const az: [number, number, number] = [
            az0[0] * cc + bodyUp[0] * sc,
            az0[1] * cc + bodyUp[1] * sc,
            az0[2] * cc + bodyUp[2] * sc,
          ]
          const dropOff = 0
          // Advance wheel physics/suspension normally, while skipping stock wheel rendering for active sculpted cars that render their own wheels (#2162).
          if (huskStreet()?.ownsWheel?.(v.id)) continue
          const lodSet = meshSetOf(axleLook(v.look, foot))

          active.push({
            world: [
              restW[0] + bodyUp[0] * (ws.susp + dropOff),
              restW[1] + bodyUp[1] * (ws.susp + dropOff),
              restW[2] + bodyUp[2] * (ws.susp + dropOff),
            ],
            radius,
            width,
            ax,
            ay,
            az,
            roll: sideSign < 0 ? -ws.roll : ws.roll,
            heat: isWrecked ? -1.0 : ws.heat,
            leftSide: sideSign < 0 ? 1 : 0,
            lodSet,
            chosen: lodSet.lods[0],
            state: ws,
          })
        }
        const hasDeform = !!(v.deform && v.deform.impactCount > 0 && v.fineLow && v.finePer)
        st.deformState = hasDeform ? v.deform : undefined
        st.deformRev = hasDeform ? v.deform!.revision : -1
        st.deformGrid = hasDeform ? crashGridShown(v.deform) : undefined
      }

      // Drop stale vehicle state entries once a vehicle breaks or vanishes.
      for (const [id, st] of states) {
        if (st.lastSeen !== tick) {
          states.delete(id)
          debugView.delete(id)
        }
      }
      evictIdleMeshes()
    },
    warm,
    prepare(to, view, temporal, advanceHistory = true, slot: 0 | 1 = 0, tubeLightsBuf?: GPUBuffer) {
      preparedSlot = slot
      preparedTubes = tubeLightsBuf ?? fallbackTubes
      lodCounts[0] = 0; lodCounts[1] = 0; lodCounts[2] = 0
      if (!active.length || !pipeline || !pipelineVel || !wheelMod) {
        lastCount = 0
        runCount = 0
        if (active.length) void warm()
        return false
      }
      preparedAlpha = format !== 'rgba16float' && to.format === 'rgba16float'
      if (preparedAlpha) alphaPipeline ??= createRenderPipeline(device, wheelColour(wheelMod, 'rgba16float'), { warmPhase: 'first5m', allowSync: true })
      preparedWriteVel = Boolean(temporal?.writeVelocity)
      const ex = view.eye[0], ey = view.eye[1], ez = view.eye[2]
      if (advanceHistory) lastEye = [ex, ey, ez]
      const fx = view.forward[0], fy = view.forward[1], fz = view.forward[2]
      const rx = view.right[0], ry = view.right[1], rz = view.right[2]
      const ux = view.up[0], uy = view.up[1], uz = view.up[2]
      const tanY = view.tanHalf * 1.05, tanX = tanY * (to.size[0] / to.size[1])
      const ax0 = Math.floor(ex / 64) * 64
      const ay0 = Math.floor(ey / 64) * 64
      const az0 = Math.floor(ez / 64) * 64

      const projScale = to.size[1] / Math.max(1e-4, 2 * view.tanHalf)
      visible.length = 0
      for (let i = 0; i < active.length; i++) {
        const w = active[i]
        const dx = w.world[0] - ex, dy = w.world[1] - ey, dz = w.world[2] - ez
        // Distance & 4-side frustum cull: zero GPU work for off-screen wheels (#957).
        const dist2 = dx * dx + dy * dy + dz * dz
        const depth = dx * fx + dy * fy + dz * fz
        const pad = w.radius * 3
        const posD = depth > 0 ? depth : 0
        if (dist2 > 2600 * 2600 || depth < -pad
            || Math.abs(dx * rx + dy * ry + dz * rz) > posD * tanX + pad
            || Math.abs(dx * ux + dy * uy + dz * uz) > posD * tanY + pad) {
          if (advanceHistory) w.state.prevInit = false
          continue
        }
        // Match the shader's perspective divide (camera-space depth), keeping LOD 0 when near the near plane (#1180).
        const screenRadiusPx = (w.radius * projScale) / Math.max(depth, w.radius)
        const prevLod = w.state.lod
        const lod = selectWheelLod(screenRadiusPx, advanceHistory ? prevLod : undefined)
        if (advanceHistory) {
          if (w.state.prevInit && lod !== prevLod) w.state.prevInit = false
          w.state.lod = lod
        }
        w.chosen = w.lodSet.lods[lod]
        lodCounts[lod]++
        visible.push(w)
      }

      const n = visible.length
      lastCount = n
      runCount = 0
      if (!n) return false

      // Group visible wheels by (look, lod) so each shared LOD mesh issues one instanced drawIndexed call (#1180).
      if (n > 1) visible.sort((a, b) => a.chosen.order - b.chosen.order)
      for (let i = 0; i < n; i++) {
        const w = visible[i]
        const ws = w.state
        const pdx = w.world[0] - ws.prevWorld[0], pdy = w.world[1] - ws.prevWorld[1], pdz = w.world[2] - ws.prevWorld[2]
        const objValid = ws.prevInit && (pdx * pdx + pdy * pdy + pdz * pdz) <= 200 * 200
        const pw = objValid ? ws.prevWorld : w.world
        const pax = objValid ? ws.prevAx : w.ax
        const pay = objValid ? ws.prevAy : w.ay
        const paz = objValid ? ws.prevAz : w.az
        const proll = objValid ? ws.prevRoll : w.roll

        const o = i * INST_FLOATS
        instData[o + 0] = w.world[0] - ax0
        instData[o + 1] = w.world[1] - ay0
        instData[o + 2] = w.world[2] - az0
        instData[o + 3] = w.radius
        instData[o + 4] = w.ax[0]
        instData[o + 5] = w.ax[1]
        instData[o + 6] = w.ax[2]
        instData[o + 7] = w.width
        instData[o + 8] = w.ay[0]
        instData[o + 9] = w.ay[1]
        instData[o + 10] = w.ay[2]
        instData[o + 11] = w.roll
        instData[o + 12] = w.az[0]
        instData[o + 13] = w.az[1]
        instData[o + 14] = w.az[2]
        instData[o + 15] = w.heat
        instData[o + 16] = pw[0] - ax0
        instData[o + 17] = pw[1] - ay0
        instData[o + 18] = pw[2] - az0
        instData[o + 19] = objValid ? 1 : 0
        instData[o + 20] = pax[0]
        instData[o + 21] = pax[1]
        instData[o + 22] = pax[2]
        instData[o + 23] = w.leftSide
        instData[o + 24] = pay[0]
        instData[o + 25] = pay[1]
        instData[o + 26] = pay[2]
        instData[o + 27] = proll
        instData[o + 28] = paz[0]
        instData[o + 29] = paz[1]
        instData[o + 30] = paz[2]
        instData[o + 31] = 0
        const last = runCount > 0 ? runs[runCount - 1] : undefined
        if (last && last.mesh === w.chosen) {
          last.count++
        } else {
          let entry = runs[runCount]
          if (!entry) {
            entry = { mesh: w.chosen, first: i, count: 1 }
            runs.push(entry)
          } else {
            entry.mesh = w.chosen
            entry.first = i
            entry.count = 1
          }
          runCount++
        }
        if (advanceHistory) {
          ws.prevWorld[0] = w.world[0]; ws.prevWorld[1] = w.world[1]; ws.prevWorld[2] = w.world[2]
          ws.prevAx[0] = w.ax[0]; ws.prevAx[1] = w.ax[1]; ws.prevAx[2] = w.ax[2]
          ws.prevAy[0] = w.ay[0]; ws.prevAy[1] = w.ay[1]; ws.prevAy[2] = w.ay[2]
          ws.prevAz[0] = w.az[0]; ws.prevAz[1] = w.az[1]; ws.prevAz[2] = w.az[2]
          ws.prevRoll = w.roll
          ws.prevInit = true
        }
      }

      const jx = temporal?.ndcJitter[0] ?? 0
      const jy = temporal?.ndcJitter[1] ?? 0
      const prevView = temporal?.prevView ?? null
      const hasPrevCam = prevView !== null
      uniformData[0] = ex - ax0; uniformData[1] = ey - ay0; uniformData[2] = ez - az0; uniformData[3] = view.tanHalf
      uniformData[4] = view.right[0]; uniformData[5] = view.right[1]; uniformData[6] = view.right[2]; uniformData[7] = to.size[0] / to.size[1]
      uniformData[8] = view.up[0]; uniformData[9] = view.up[1]; uniformData[10] = view.up[2]; uniformData[11] = day
      uniformData[12] = fx; uniformData[13] = fy; uniformData[14] = fz; uniformData[15] = 0
      uniformData[16] = sun[0] / sunLen; uniformData[17] = sun[1] / sunLen; uniformData[18] = sun[2] / sunLen; uniformData[19] = sunDay
      uniformData[20] = jx; uniformData[21] = jy; uniformData[22] = hasPrevCam ? 1 : 0; uniformData[23] = 0
      if (hasPrevCam) {
        prevCamEye[0] = prevView.eye[0] - ax0
        prevCamEye[1] = prevView.eye[1] - ay0
        prevCamEye[2] = prevView.eye[2] - az0
        prevCamWrap.forward = prevView.forward
        prevCamWrap.right = prevView.right
        prevCamWrap.up = prevView.up
        prevCamWrap.tanHalf = prevView.tanHalf
        uniformData.set(viewProjection(prevCamWrap, temporal!.prevAspect, NEAR, FAR), 24)
      } else {
        uniformData.fill(0, 24, 40)
      }
      uniformData[40] = calSunCol[0]
      uniformData[41] = calSunCol[1]
      uniformData[42] = calSunCol[2]
      uniformData[43] = calSunCol[3]
      uniformData[44] = calAmbient[0]
      uniformData[45] = calAmbient[1]
      uniformData[46] = calAmbient[2]
      uniformData[47] = calAmbient[3]
      device.queue.writeBuffer(uniforms, preparedSlot * uniformStride, uniformData)
      if (preparedSlot === 1) {
        if (!reflInstBuf) {
          reflInstBuf = device.createBuffer({ label: 'wheels-instances-refl', size: MAX_WHEELS * INST_FLOATS * 4, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST })
        }
        device.queue.writeBuffer(reflInstBuf, 0, instData, 0, n * INST_FLOATS)
      } else {
        device.queue.writeBuffer(instBuf, 0, instData, 0, n * INST_FLOATS)
      }
      return true
    },
    record(pass) {
      if (!lastCount) return
      if (!pipeline || !pipelineVel) return
      let activeBind = bind
      if (preparedTubes !== fallbackTubes) {
        if (!reflBind || reflBindTubes !== preparedTubes) {
          reflBindTubes = preparedTubes
          reflBind = makeBind(preparedTubes)
        }
        activeBind = reflBind
      }
      pass.setPipeline(preparedAlpha && alphaPipeline ? alphaPipeline : preparedWriteVel ? pipelineVel : pipeline)
      pass.setBindGroup(0, activeBind, [preparedSlot * uniformStride])
      pass.setBindGroup(1, worldGroup())
      pass.setVertexBuffer(1, preparedSlot === 1 && reflInstBuf ? reflInstBuf : instBuf)
      for (let i = 0; i < runCount; i++) {
        const r = runs[i]
        pass.setVertexBuffer(0, r.mesh.vbuf)
        pass.setIndexBuffer(r.mesh.ibuf, r.mesh.indexFormat)
        pass.drawIndexed(r.mesh.indexCount, r.count, 0, 0, r.first)
      }
    },
    draw(encoder, to, view, sharedPass) {
      if (!self.prepare(to, view)) return
      if (sharedPass) { self.record(sharedPass); return }
      const pass = encoder.beginRenderPass({
        label: 'wheels',
        colorAttachments: [{ view: to.color, loadOp: 'load', storeOp: 'store' }],
        depthStencilAttachment: { view: to.depth, depthLoadOp: 'load', depthStoreOp: 'store' },
      })
      pass.setViewport(0, 0, to.size[0], to.size[1], 0, 1)
      pass.setScissorRect(0, 0, to.size[0], to.size[1])
      self.record(pass)
      pass.end()
    },
    warmDraw(encoder, ctx) {
      if (!pipeline || !pipelineVel) return false
      const vbuf = device.createBuffer({ label: 'warmup-wheels-vbo', size: 3 * VERT_FLOATS * 4, usage: GPUBufferUsage.VERTEX })
      const ibuf = device.createBuffer({ label: 'warmup-wheels-ibo', size: 8, usage: GPUBufferUsage.INDEX | GPUBufferUsage.COPY_DST })
      device.queue.writeBuffer(ibuf, 0, new Uint16Array([0, 1, 2, 0]))
      ctx.deferDestroy(vbuf)
      ctx.deferDestroy(ibuf)
      const wGroup = worldGroup()
      const velPass = encoder.beginRenderPass({
        label: 'warmup-wheels-vel',
        colorAttachments: [
          { view: ctx.colorView, loadOp: 'load', storeOp: 'store' },
          { view: ctx.velocityView, loadOp: 'load', storeOp: 'store' },
        ],
        depthStencilAttachment: { view: ctx.depthView, depthLoadOp: 'load', depthStoreOp: 'store' },
      })
      velPass.setPipeline(pipelineVel)
      velPass.setBindGroup(0, bind, [0])
      velPass.setBindGroup(1, wGroup)
      velPass.setVertexBuffer(0, vbuf)
      velPass.setVertexBuffer(1, instBuf)
      velPass.setIndexBuffer(ibuf, 'uint16')
      velPass.drawIndexed(3, 1)
      velPass.end()
      const colPass = encoder.beginRenderPass({
        label: 'warmup-wheels',
        colorAttachments: [{ view: ctx.colorView, loadOp: 'load', storeOp: 'store' }],
        depthStencilAttachment: { view: ctx.depthView, depthLoadOp: 'load', depthStoreOp: 'store' },
      })
      colPass.setPipeline(pipeline)
      colPass.setBindGroup(0, bind, [0])
      colPass.setBindGroup(1, wGroup)
      colPass.setVertexBuffer(0, vbuf)
      colPass.setVertexBuffer(1, instBuf)
      colPass.setIndexBuffer(ibuf, 'uint16')
      colPass.drawIndexed(3, 1)
      colPass.end()
      return true
    },
  }
  return self
}
