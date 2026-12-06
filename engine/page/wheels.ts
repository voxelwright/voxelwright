// Animated 3D mechanical wheels for driven vehicles (#27): raw WebGPU instanced pass.
// Draws smooth tyres (rounded shoulders, lettered sidewalls, treaded crowns), alloy rims with shaped spokes in each
// vehicle's own style, fixed brake calipers, and rotating brake rotors that glow orange-red under sustained hard braking.
// Zero GPU work when no drivable wheeled vehicle is visible.
import { FAR, NEAR, shader, viewProjection, type Target } from '../probe/gpu.ts'
import { outsideAir } from './car-sculpt.ts'
import { deformPointCpu, type DeformState } from './deform.ts'
import type { Foot, Motor, WheelLook } from './living.ts'
import { VELOCITY_FORMAT, type OverlayTemporal, type View } from './march.ts'
import { LOCAL_LIGHTS_STRUCT, localLightsEval } from './lights.ts'
import { TUBE_LIGHTS_BYTES, TUBE_LIGHTS_EVAL_WGSL, TUBE_LIGHTS_STRUCT } from './tube-lights.ts'
import { releaseBuffer } from './wasm.ts'

/** Wheels drawn at once: 64 cars, so sleeping street cars drawn as their mesh (street-mesh.ts, within 80 m) keep theirs. */
const MAX_WHEELS = 256
const VERT_FLOATS = 15 // pos(3), normal(3), color(3), meta(4: spins, glowWeight, metallic, rough), finish(2: kind, along)
const INST_FLOATS = 32 // centerR(4), axisXW(4), axisYRoll(4), axisZHeat(4), prevCenterValid(4), prevAxPad(4), prevAyPad(4), prevAzPad(4)

/** What a face of the wheel is finished as, which the fragment shader draws its fine detail from (finish.x). */
const PLAIN = 0, TREAD = 1, SIDEWALL = 2, MACHINED = 3, ROTOR = 4, CAP_KIND = 5

const CODE = /* wgsl */ `
struct U {
  eye: vec3f, tanHalf: f32,
  right: vec3f, aspect: f32,
  up: vec3f, day: f32,
  forward: vec3f, pad1: f32,
  sun: vec3f, sunDay: f32,
  ndcJitter: vec2f, hasPrevCam: f32, pad2: f32,
  prevViewProj: mat4x4f,
}
@group(0) @binding(0) var<uniform> u: U;
${LOCAL_LIGHTS_STRUCT}
@group(0) @binding(1) var<uniform> localLights: LocalLights;
${TUBE_LIGHTS_STRUCT}
@group(0) @binding(2) var<uniform> tubeLights: TubeLights;
${localLightsEval()}
${TUBE_LIGHTS_EVAL_WGSL}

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
}

const NEAR = 1.0;
const FAR = 100000.0;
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
  let spinAngle = axisYRoll.w * props.x;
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

  let localPos = ax * (rx * rad) + ay * (ry * rad) + az * (pos.z * wid);
  let world = centerR.xyz + localPos - u.eye;
  let wn = normalize(ax * (rnx / rad) + ay * (rny / rad) + az * (normal.z / wid));

  let d = dot(world, u.forward);
  let clip = vec4f(
    dot(world, u.right) / (u.tanHalf * u.aspect),
    dot(world, u.up) / u.tanHalf,
    FAR / (FAR - NEAR) * (d - NEAR),
    d,
  );
  var out: Out;
  out.curClip = clip;
  out.pos = vec4f(clip.x - u.ndcJitter.x * clip.w, clip.y - u.ndcJitter.y * clip.w, clip.z, clip.w);
  let prevLocal = prevAxPad.xyz * (rx * rad) + prevAyPad.xyz * (ry * rad) + prevAzPad.xyz * (pos.z * wid);
  let prevWorld = prevCenterValid.xyz + prevLocal;
  out.prevClip = u.prevViewProj * vec4f(prevWorld, 1.0);
  out.hasPrev = prevCenterValid.w;
  out.colour = colour;
  out.n = wn;
  out.seen = world;
  out.fx = vec4f(axisZHeat.w, props.y, props.z, props.w);
  out.local = pos;
  out.finish = finish;
  // The fender hangs over the top of the wheel and the arch closes round its inner side: both see less sky and sun.
  out.arch = (1.0 - 0.55 * smoothstep(0.45, 1.0, ry)) * mix(0.45, 1.0, smoothstep(-0.4, 0.42, pos.z));
  return out;
}

fn hash2(p: vec2f) -> f32 { return fract(sin(dot(p, vec2f(127.1, 311.7))) * 43758.5453); }

// What a shiny face of the wheel mirrors: the sky, lighter at the horizon, and the street below it.
fn wheelEnv(r: vec3f) -> vec3f {
  let up = clamp(r.y, 0.0, 1.0);
  // (The sky's blue a third of the way to grey, as the body's paint has it: a grey wheel otherwise mirrors navy.)
  var sky = mix(vec3f(0.66, 0.69, 0.74), vec3f(0.30, 0.42, 0.62), sqrt(up));
  sky = mix(sky, vec3f(dot(sky, vec3f(0.2126, 0.7152, 0.0722))), 0.4);
  let ground = mix(vec3f(0.035, 0.034, 0.033), vec3f(0.17, 0.155, 0.14), smoothstep(-0.4, 0.0, r.y));
  return mix(ground, sky, smoothstep(-0.03, 0.05, r.y)) * mix(0.3, 1.0, u.day);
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
  if (kind == ${TREAD}u) {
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
    rough = mix(rough, 1.0, groove);
  } else if (kind == ${SIDEWALL}u) {
    // Sidewall: matte rubber with two fine moulded rings, and a band of raised lettering on two arcs of it.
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
    albedo *= 1.0 + 0.75 * raised;
  } else if (kind == ${MACHINED}u) {
    // Diamond-cut machined alloy: crisp radial lathe sheen on outer spoke faces with subtle dark chamfer contrast.
    let k = hash2(vec2f(floor(r * 420.0), 3.0));
    let fine = 1.0 - smoothstep(0.004, 0.025, px);
    let lathe = (k - 0.5) * 0.12 + 0.06 * sin(r * 260.0);
    let diamondFace = smoothstep(0.35, 0.43, p.z);
    let aniso = 0.90 + 0.20 * abs(cos(ang * 2.0 + 0.55));
    albedo *= (1.0 + lathe * fine) * mix(0.84, 1.16 * aniso, diamondFace);
    metal = mix(metal, 0.92, diamondFace * 0.65);
    rough = mix(rough, 0.18, diamondFace * 0.55);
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
    albedo *= mix(groove * brushAniso, 0.14, vent);
    metal = mix(0.88, 0.15, vent);
    rough = mix(0.30, 0.90, vent);
  } else if (kind == ${CAP_KIND}u && albedo.r > albedo.b * 2.0) {
    // Procedural infinite-resolution Ref-1 Richter metallic wheel center cap: outer chrome ring, brushed dark gunmetal
    // field, inner chrome ring, sweeping right-side anodized cobalt crescent, and centered radial-brushed crimson jewel!
    let capRadius = max(in.finish.y, 0.05);
    let cp = p.xy / capRadius;
    let cr = length(cp);
    let aa = max(px / capRadius * 1.4, 0.015);
    let capAng = atan2(cp.y, cp.x);
    let radAniso = 0.72 + 0.28 * abs(sin(capAng * 2.0 + 0.65));
    // Brushed gunmetal dark-alloy base with subtle diagonal metallic sheen
    let sheen = 0.5 + 0.5 * clamp((cp.x + cp.y) * 0.85, -1.0, 1.0);
    var capCol = mix(vec3f(0.024, 0.028, 0.038), vec3f(0.080, 0.092, 0.114), sheen * radAniso);
    // Sweeping right-side cobalt crescent (x > -0.18, wide open dark-metal gap on -x left!)
    let outerArc = 1.0 - smoothstep(0.73 - aa, 0.73 + aa, cr);
    let innerCut = smoothstep(0.61 - aa, 0.61 + aa, length(cp - vec2f(-0.155, 0.0)));
    let rightSide = smoothstep(-0.32, -0.10, cp.x);
    let crescent = outerArc * innerCut * rightSide;
    let blueCol = mix(vec3f(0.055, 0.22, 0.78), vec3f(0.22, 0.58, 1.00), sheen * 0.7 + radAniso * 0.3);
    capCol = mix(capCol, blueCol, crescent);
    // Centered metallic crimson disc with dark hairline rim
    let redRim = 1.0 - smoothstep(0.36 - aa, 0.36 + aa, cr);
    let redCore = 1.0 - smoothstep(0.32 - aa, 0.32 + aa, cr);
    let redCol = mix(vec3f(0.38, 0.020, 0.018), vec3f(0.98, 0.080, 0.060), (0.45 + 0.55 * radAniso) * (0.55 + 0.45 * sheen));
    capCol = mix(capCol, vec3f(0.008, 0.009, 0.012), redRim);
    capCol = mix(capCol, redCol, redCore);
    // Double concentric brushed-chrome bezel rings (outer 0.88..0.97, inner 0.78..0.84)
    let ringOut = (1.0 - smoothstep(0.97 - aa, 0.97 + aa, cr)) * smoothstep(0.87 - aa, 0.87 + aa, cr);
    let ringIn = (1.0 - smoothstep(0.83 - aa, 0.83 + aa, cr)) * smoothstep(0.76 - aa, 0.76 + aa, cr);
    let chromeCol = mix(vec3f(0.54, 0.58, 0.65), vec3f(1.00, 1.00, 1.00), sheen * 0.65 + radAniso * 0.35);
    let rings = max(ringOut, ringIn * 0.92);
    capCol = mix(capCol, chromeCol, rings);
    albedo = capCol;
    metal = mix(0.66, 0.94, rings);
    rough = mix(0.22, 0.11, rings);
  }

  // Negative in.fx.x sentinel (-1.0) marks an exploded charred wreck wheel: fire-scorched blackened soot/oxidized steel & deflated rubber on ALL 4 corners!
  let charred = in.fx.x < -0.5;
  if (charred) {
    let ashSpeck = smoothstep(0.32, 0.74, fract(sin(dot(in.local.xy * 19.3, vec2f(12.9898, 78.233))) * 43758.5453));
    let isRubber = kind == ${TREAD}u || kind == ${SIDEWALL}u;
    let isRotor = kind == ${ROTOR}u;
    if (isRubber) {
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

  // Light: the sun and the sky on the colour, and on the coat or metal a reflection of both (Schlick, Blinn).
  let ndl = max(dot(n, u.sun), 0.0);
  let nv = clamp(dot(n, v), 0.0, 1.0);
  let above = 0.5 + 0.5 * n.y;
  let sunCol = vec3f(1.0, 0.94, 0.84) * 2.4 * u.sunDay * in.arch;
  // (At night as much light as the street gives the body, so the wheels do not fall into holes beside it.)
  let skyAmb = mix(vec3f(0.10, 0.095, 0.09), vec3f(0.30, 0.38, 0.50), above) * mix(0.35, 1.0, u.day) * mix(0.4, 1.0, in.arch);
  // (Never below a dielectric's 4%: a black or graphite wheel is clear-coated, and a metal tinted near black would
  // otherwise reflect nothing and draw as a hole darker than its tyre, #584.)
  let f0 = max(mix(vec3f(0.04), albedo, metal), vec3f(0.04));
  let fres = (f0 + (vec3f(1.0) - f0) * pow(1.0 - nv, 5.0)) * select(1.0, 0.28, charred);
  let a2 = max(rough * rough * rough * rough, 0.0006);
  let shininess = 2.0 / a2 - 2.0;
  let h = normalize(u.sun + v);
  // (Held to a few times the sun, so a polished lip's highlight does not flare into the bloom as it turns.)
  let spec = min(pow(max(dot(n, h), 0.0), shininess) * (shininess + 8.0) / 25.13, 4.0) * ndl;
  let refl = reflect(rd, n);
  let blurred = normalize(mix(refl, n, rough * rough));
  let envKeep = 1.0 - min(tubeLights.header.w, 1.0) * 0.90;
  let env = wheelEnv(blurred) * mix(1.0, 0.55, rough) * mix(0.3, 1.0, in.arch) * envKeep;
  var col = (albedo * (1.0 - metal) * (ndl * sunCol + skyAmb) + fres * (spec * sunCol)) * envKeep + fres * env;

  // Thermal blackbody glow on brake rotors (and faint bounce inside the rim barrel) under hard braking.
  let heat = clamp(in.fx.x, 0.0, 1.0);
  let glowW = in.fx.y;
  if (heat > 0.02 && glowW > 0.01) {
    let h2 = heat * heat;
    let glowCol = mix(vec3f(1.45, 0.14, 0.015), vec3f(5.8, 1.55, 0.22), h2);
    col += glowCol * heat * glowW;
  }

  if (localLights.info.x > 0u) {
    col += evalLocalLights(in.seen + u.eye, n, rd, albedo, rough, metal * 0.65, 0.0);
  }
  if (tubeLights.header.x > 0.5) {
    col += evalTubeLights(in.seen + u.eye, n, rd, albedo, rough, metal, metal * 0.45, 0.0);
    // Subtle alloy/tire studio rim visibility lift in darkroom presets so spokes & center caps stay sculptural.
    if (tubeLights.header.y > 0.2 && in.fx.x >= 0.0) {
      let studioLift = mix(0.035, 0.12, metal) * mix(0.45, 1.0, in.arch) * tubeLights.header.y;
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
  if (in.hasPrev < 0.5 || in.curClip.w <= 1e-4 || in.prevClip.w <= 1e-4) {
    return WheelVelOut(col, vec2f(2.0, 2.0));
  }
  let curNdc = in.curClip.xy / in.curClip.w;
  let prevNdc = in.prevClip.xy / in.prevClip.w;
  let curUV = vec2f(curNdc.x * 0.5 + 0.5, 0.5 - curNdc.y * 0.5);
  let prevUV = vec2f(prevNdc.x * 0.5 + 0.5, 0.5 - prevNdc.y * 0.5);
  return WheelVelOut(col, prevUV - curUV);
}
`

const FRONTS: readonly (readonly [number, number, number])[] = [
  [1, 0, 0],
  [-1, 0, 0],
  [0, 0, 1],
  [0, 0, -1],
]

/** Measured wheel-well dimensions for a vehicle's fine look so 3D wheels sit flush without z-fighting. */
export interface FootProfile {
  centerLat: number
  restHubY: number
  minY: number
  maxBump: number
  radius: number
  width: number
}

export interface WheelProfile {
  feet: FootProfile[]
}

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
  /** Bitmask (`0..15`) of detached wheels (`1 << footIndex`); omitted or 0 keeps all wheels rendered. */
  detachedWheels?: number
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
  /** Culls visible wheels and uploads instance/uniform buffers before a render pass begins; returns true when at least one wheel will draw. */
  prepare(to: Target, view: View, temporal?: OverlayTemporal, advanceHistory?: boolean): boolean
  /** Records the prepared wheel instances into an active `(to.color, to.depth)` render pass. */
  record(pass: GPURenderPassEncoder): void
  /** Draws all visible active vehicle wheels. No GPU work when none are active/visible. */
  draw(encoder: GPUCommandEncoder, to: Target, view: View, sharedPass?: GPURenderPassEncoder): void
  /** Sets sun direction, ambient daylight and the horizon fade for direct sunlight. */
  light(sun: readonly number[], day: number, direct?: number): void
  /** Clears cached per-vehicle wheel state (e.g. on world reset). */
  clear(): void
  /** Cools one vehicle's brake rotors at once (a car held in a garage bay, features/garages.ts). */
  cool(id: number): void
  /** Number of wheel instances drawn on the last draw call. */
  readonly count: number
  /** Per-vehicle runtime wheel states for checks and debugging. */
  readonly state: ReadonlyMap<number, { steer: number; wheels: readonly WheelDebug[] }>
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

// ── Procedural 3D Wheel Mesh ────────────────────────────────────────────────

type V3 = [number, number, number]
type Meta = readonly [number, number, number, number]
/** A point of a profile turned round the axle: radius and axle position on the unit wheel, its colour, and its place along a sidewall. */
interface Ring { r: number; z: number; col: V3; along?: number }

interface MeshBuilder {
  /** A triangle with a normal at each corner (in the unit wheel's space: the vertex shader scales them to the world). */
  tri(a: V3, na: V3, b: V3, nb: V3, c: V3, nc: V3, col: readonly [V3, V3, V3], meta: Meta, kind: number, along?: readonly [number, number, number]): void
  quad(a: V3, na: V3, b: V3, nb: V3, c: V3, nc: V3, d: V3, nd: V3, col: readonly [V3, V3, V3, V3], meta: Meta, kind: number, along?: readonly [number, number, number, number]): void
  build(): Float32Array<ArrayBuffer>
}

function makeMeshBuilder(): MeshBuilder {
  const verts: number[] = []
  const push = (p: V3, n: V3, col: V3, meta: Meta, kind: number, along: number) => {
    verts.push(p[0], p[1], p[2], n[0], n[1], n[2], col[0], col[1], col[2], meta[0], meta[1], meta[2], meta[3], kind, along)
  }
  const tri: MeshBuilder['tri'] = (a, na, b, nb, c, nc, col, meta, kind, along = [0, 0, 0]) => {
    push(a, na, col[0], meta, kind, along[0])
    push(b, nb, col[1], meta, kind, along[1])
    push(c, nc, col[2], meta, kind, along[2])
  }
  const quad: MeshBuilder['quad'] = (a, na, b, nb, c, nc, d, nd, col, meta, kind, along = [0, 0, 0, 0]) => {
    tri(a, na, b, nb, c, nc, [col[0], col[1], col[2]], meta, kind, [along[0], along[1], along[2]])
    tri(a, na, c, nc, d, nd, [col[0], col[2], col[3]], meta, kind, [along[0], along[2], along[3]])
  }
  return {
    tri,
    quad,
    build() {
      const out = new Float32Array(new ArrayBuffer(verts.length * 4))
      out.set(verts)
      return out
    },
  }
}

const norm = (v: readonly number[]): V3 => { const l = Math.hypot(v[0], v[1], v[2]) || 1; return [v[0] / l, v[1] / l, v[2] / l] }
const cross = (a: readonly number[], b: readonly number[]): V3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]
const sub = (a: readonly number[], b: readonly number[]): V3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
const smooth = (e0: number, e1: number, x: number) => { const t = Math.max(0, Math.min(1, (x - e0) / (e1 - e0))); return t * t * (3 - 2 * t) }

/**
 * Turns a profile round the axle from angle `a0` to `a1` in `segs` steps, smooth all the way round and along the
 * profile. The profile runs so that its normal, the tangent (dr, dz) turned to (dz, -dr), faces out of the solid.
 */
function lathe(m: MeshBuilder, prof: readonly Ring[], segs: number, meta: Meta, kind: number, a0 = 0, a1 = Math.PI * 2) {
  const normals = prof.map((_, i) => {
    const a = prof[Math.max(0, i - 1)], b = prof[Math.min(prof.length - 1, i + 1)]
    const dr = b.r - a.r, dz = b.z - a.z, l = Math.hypot(dr, dz) || 1
    return [dz / l, -dr / l] as const
  })
  for (let s = 0; s < segs; s++) {
    const t0 = a0 + ((a1 - a0) * s) / segs, t1 = a0 + ((a1 - a0) * (s + 1)) / segs
    const c0 = Math.cos(t0), s0 = Math.sin(t0), c1 = Math.cos(t1), s1 = Math.sin(t1)
    for (let k = 0; k + 1 < prof.length; k++) {
      const A = prof[k], B = prof[k + 1]
      if (Math.hypot(A.r - B.r, A.z - B.z) < 1e-6) continue
      const [ar, az] = normals[k], [br, bz] = normals[k + 1]
      m.quad(
        [A.r * c0, A.r * s0, A.z], [ar * c0, ar * s0, az],
        [B.r * c0, B.r * s0, B.z], [br * c0, br * s0, bz],
        [B.r * c1, B.r * s1, B.z], [br * c1, br * s1, bz],
        [A.r * c1, A.r * s1, A.z], [ar * c1, ar * s1, az],
        [A.col, B.col, B.col, A.col], meta, kind, [A.along ?? 0, B.along ?? 0, B.along ?? 0, A.along ?? 0],
      )
    }
  }
}

/**
 * One spoke, shaped rather than boxed: a rounded crown over two flat flanks, swept from the hub (t = 0) to the rim
 * (t = 1) along `at(t)` = [radius, angle], `half(t)` wide either side and `face(t)` out along the axle.
 */
function spoke(m: MeshBuilder, at: (t: number) => readonly [number, number], half: (t: number) => number, face: (t: number) => number, deep: (t: number) => number, col: V3, meta: Meta, tilt = 0) {
  const L = 6
  // Across the spoke: [lateral (in halves), down from the crown (unit z)].
  const cs = [[-1, 0.03], [-0.62, 0.0045], [0, 0], [0.62, 0.0045], [1, 0.03]] as const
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
    sides.push({ lat, back: [[cx - lat[0] * w, cy - lat[1] * w, z - deep(t) - 2 * tilt], [cx + lat[0] * w, cy + lat[1] * w, z - deep(t)]] })
  }
  // Normals on the crown from the grid's two tangents, turned to face out of the wheel (+z).
  const nrm = grid.map((row, i) => row.map((_, j) => {
    const tu = sub(grid[Math.min(L, i + 1)][j], grid[Math.max(0, i - 1)][j])
    const tv = sub(row[Math.min(row.length - 1, j + 1)], row[Math.max(0, j - 1)])
    const n = norm(cross(tu, tv))
    return n[2] < 0 ? [-n[0], -n[1], -n[2]] as V3 : n
  }))
  const c4 = [col, col, col, col] as const
  for (let i = 0; i < L; i++) {
    for (let j = 0; j + 1 < cs.length; j++) {
      m.quad(grid[i][j], nrm[i][j], grid[i + 1][j], nrm[i + 1][j], grid[i + 1][j + 1], nrm[i + 1][j + 1], grid[i][j + 1], nrm[i][j + 1], c4, meta, MACHINED)
    }
    // Flanks, flat, falling back from the crown's edges.
    const dark: V3 = [col[0] * 0.7, col[1] * 0.7, col[2] * 0.7]
    for (const [j, b, sign] of [[0, 0, -1], [cs.length - 1, 1, 1]] as const) {
      const n0: V3 = [sides[i].lat[0] * sign, sides[i].lat[1] * sign, 0], n1: V3 = [sides[i + 1].lat[0] * sign, sides[i + 1].lat[1] * sign, 0]
      m.quad(grid[i][j], n0, grid[i + 1][j], n1, sides[i + 1].back[b], n1, sides[i].back[b], n0, [col, col, dark, dark], meta, PLAIN)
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

export function buildWheelMesh(look: WheelLook = {}): Float32Array<ArrayBuffer> {
  const m = makeMeshBuilder()
  const TAU = Math.PI * 2
  const lin = (c: readonly number[]): V3 => [c[0] ** 2.2, c[1] ** 2.2, c[2] ** 2.2]
  const scale = (c: V3, k: number): V3 => [c[0] * k, c[1] * k, c[2] * k]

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
  const M_BARREL: Meta = [1, 0.28, 0.6, 0.5]
  const M_DUST: Meta = [0, 0, 0.25, 0.78]
  const M_ROTOR: Meta = [1, 1, 0.85, 0.42]
  const M_HAT: Meta = [1, 0.6, 0.4, 0.6]
  // Anodised calipers never glow: heat glow belongs to the rotor alone.
  const M_CALIPER: Meta = [0, 0, 0.28, 0.36]
  const M_CAP: Meta = [1, 0, 0.62, 0.22]

  // How much of the wheel the rim is (0.64 a tall tyre; 0.72 a low one): the bead seat's radius.
  const R = look.size ?? 0.64
  const SEG = 48
  const crown = 0.985, h = crown - R

  // 1. Tyre, inner bead to outer bead: inner sidewall, inner shoulder, crown, outer shoulder, outer sidewall.
  const sh = Math.min(0.1, h * 0.4), shZ = 0.17, flat = 0.3
  const ellipse = (from: number, to: number, sign: number, n: number): Ring[] => Array.from({ length: n + 1 }, (_, i) => {
    const phi = from + ((to - from) * i) / n
    return { r: crown - sh + sh * Math.cos(phi), z: sign * (flat + shZ * Math.sin(phi)), col: RUBBER_SIDE, along: 1 }
  })
  const top = crown - sh
  const wall = (f: number) => 0.47 + 0.014 * Math.sin(Math.PI * Math.min(1, f * 1.25)) - 0.045 * smooth(0.7, 1, f)
  const outerWall: Ring[] = [0, 0.25, 0.5, 0.75, 0.9, 1].map((f) => ({ r: top - (top - (R + 0.006)) * f, z: wall(f), col: RUBBER_SIDE, along: 1 - f }))
  lathe(m, [
    { r: R + 0.006, z: -0.425, col: RUBBER_SIDE },
    { r: R + (top - R) * 0.5, z: -0.482, col: RUBBER_SIDE },
    { r: top, z: -0.47, col: RUBBER_SIDE },
  ], SEG, M_RUBBER, PLAIN)
  lathe(m, ellipse(Math.PI / 2, 0, -1, 2), SEG, M_RUBBER, PLAIN)
  lathe(m, [{ r: crown, z: -flat, col: RUBBER_TREAD }, { r: crown, z: 0, col: RUBBER_TREAD }, { r: crown, z: flat, col: RUBBER_TREAD }], SEG, M_TREAD, TREAD)
  lathe(m, ellipse(0, Math.PI / 2, 1, 3), SEG, M_RUBBER, SIDEWALL)
  lathe(m, outerWall, SEG, M_RUBBER, SIDEWALL)

  // 2. Rim: the lip over the bead, its machined face, and the barrel going in to a dark back.
  lathe(m, [
    { r: R + 0.013, z: 0.428, col: LIP },
    { r: R + 0.016, z: 0.452, col: LIP },
    { r: R + 0.004, z: 0.47, col: LIP },
    { r: R - 0.022, z: 0.474, col: LIP },
    { r: R - 0.042, z: 0.464, col: LIP },
  ], SEG, M_LIP, MACHINED)
  lathe(m, [
    { r: R - 0.042, z: 0.464, col: LIP },
    { r: R - 0.054, z: 0.44, col: BARREL },
    { r: R - 0.065, z: -0.3, col: scale(BARREL, 0.3) },
  ], SEG, M_BARREL, PLAIN)
  // Inward-facing (-z) dark matte brake dust shield + inner rim flange (prevents flat beige specular disc on exposed wheels).
  lathe(m, [
    { r: 0.22 * R, z: -0.3, col: DUST_SHIELD },
    { r: R - 0.065, z: -0.3, col: DUST_SHIELD },
    { r: R + 0.006, z: -0.425, col: BACK },
  ], 24, M_DUST, PLAIN)

  // 3. Brake disc behind the spokes, inner rotor face, central spindle/CV axle stub & hub hat.
  const disc = 0.8 * R
  lathe(m, [
    { r: disc, z: -0.02, col: scale(DISC, 0.75) },
    { r: disc, z: 0.19, col: DISC },
    { r: 0.42 * R, z: 0.19, col: DISC },
  ], 40, M_ROTOR, ROTOR)
  lathe(m, [
    { r: 0.42 * R, z: -0.02, col: DISC },
    { r: disc, z: -0.02, col: DISC },
  ], 40, M_ROTOR, ROTOR)
  lathe(m, [{ r: 0.42 * R, z: 0.19, col: HAT }, { r: 0.38 * R, z: 0.25, col: HAT }, { r: 0.2 * R, z: 0.25, col: HAT }], 24, M_HAT, PLAIN)
  lathe(m, [
    { r: 0, z: -0.42, col: HAT },
    { r: 0.15 * R, z: -0.42, col: HAT },
    { r: 0.22 * R, z: -0.30, col: HAT },
  ], 20, M_HAT, PLAIN)

  // 4. Sculpted multi-piston brake caliper astride the disc's upper rear edge (chamfered metallic housing, does not spin).
  const cA = 2.34, cB = 3.16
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
    const at = (k: Ring): V3 => [k.r * Math.cos(ang), k.r * Math.sin(ang), k.z]
    for (let k = 1; k + 1 < caliper.length; k++) m.tri(at(caliper[0]), n, at(caliper[k]), n, at(caliper[k + 1]), n, [calEnd, calEnd, calEnd], M_CALIPER, PLAIN)
  }

  // 5. Spokes, dished out towards the lip, wider at the rim than at the hub; a paired look is a V of two arms.
  // A baked hero rim centre replaces only these procedural spokes; tyre, lip, barrel, rotor and caliper stay.
  const rimCentre = look.rimMesh ? decodeRimMesh(look.rimMesh) : undefined
  const SPOKES = look.spokes ?? 5
  const r0 = 0.2 * R, r1 = R - 0.03
  const face = (t: number) => 0.398 + 0.057 * t
  const deep = (t: number) => 0.11 - 0.05 * t
  const bend = look.swept ?? 0
  for (let s = 0; s < (rimCentre ? 0 : SPOKES); s++) {
    const ang = (s / SPOKES) * TAU
    if (look.paired) {
      for (const [k, drop] of [[-1, 0], [1, 0.004]] as const) {
        // The two arms share a stem out of the hub, then part in straight lines to the rim, 0.24 rad either side.
        const fork = 0.4 * R, split = (fork - r0) / (r1 - r0), end = ang + k * 0.24 + bend
        const x0 = fork * Math.cos(ang), y0 = fork * Math.sin(ang), x1 = r1 * Math.cos(end), y1 = r1 * Math.sin(end)
        const at = (t: number) => {
          if (t <= split) return [r0 + (r1 - r0) * t, ang] as const
          const f = (t - split) / (1 - split), x = x0 + (x1 - x0) * f, y = y0 + (y1 - y0) * f
          return [Math.hypot(x, y), Math.atan2(y, x)] as const
        }
        spoke(m, at, (t) => 0.048 + 0.014 * t, (t) => face(t) - drop, deep, ALLOY, M_ALLOY)
      }
    } else {
      const wide = look.wide ?? Math.min(0.06, 0.3 / SPOKES)
      const half = bend ? (t: number) => wide * (0.4 + 0.6 * t) : (t: number) => wide * (0.72 + 0.28 * t)
      spoke(m, (t) => [r0 + (r1 - r0) * t, ang + bend * t * t], half, face, deep, ALLOY, M_ALLOY, bend ? 0.03 : 0)
    }
  }

  // 6. Hub: its face over the spokes' roots, the cap, and five lug nuts between the spokes.
  // A paired look's hub is small, so the forks of its Vs show. A baked rim centre sculpts its own hub face and
  // recessed bolts, so only the roundel cap is laid over it.
  const hub = (look.paired ? 0.25 : 0.31) * R, capR = 0.12 * R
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
  for (let k = 0; k < (rimCentre ? 0 : 5); k++) {
    const a = (k / 5) * TAU + Math.PI / SPOKES
    const cx = lugR * Math.cos(a), cy = lugR * Math.sin(a)
    const corner = (j: number, z: number): V3 => [cx + nut * Math.cos((j / 6) * TAU), cy + nut * Math.sin((j / 6) * TAU), z]
    const up: V3 = [0, 0, 1]
    for (let j = 0; j < 6; j++) {
      const n0: V3 = [Math.cos(((j + 0.5) / 6) * TAU), Math.sin(((j + 0.5) / 6) * TAU), 0]
      m.quad(corner(j, 0.42), n0, corner(j + 1, 0.42), n0, corner(j + 1, 0.445), n0, corner(j, 0.445), n0, [LUG, LUG, LUG, LUG], M_LIP, PLAIN)
      m.tri([cx, cy, 0.449], up, corner(j, 0.445), norm([n0[0], n0[1], 2]), corner(j + 1, 0.445), norm([n0[0], n0[1], 2]), [LUG, LUG, LUG], M_LIP, PLAIN)
    }
  }

  const built = m.build()
  if (!rimCentre) return built
  const out = new Float32Array(new ArrayBuffer((built.length + rimCentre.length) * 4))
  out.set(built)
  out.set(rimCentre, built.length)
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

const carvedCache = new WeakMap<Uint16Array, { kinds: Uint16Array; profile: WheelProfile; carvedMask: Uint8Array }>()

/**
 * Drops baked surface corner entries touching any cell carved by `carveWheelWells` (#262) so freshly carved
 * wheel-well liner walls fall back cleanly to cell-based smoothing while untouched painted fender lips keep
 * their exact baked true surface.
 */
export function filterCarvedSurface(
  surface: Uint32Array,
  [w, h, d]: readonly [number, number, number],
  carvedMask: Uint8Array,
): Uint32Array<ArrayBuffer> {
  const cw = w + 1, cd = d + 1
  const packed = carvedMask.length < w * h * d
  const out = new Uint32Array(surface.length)
  try {
    let n = 0
    for (let i = 0; i + 1 < surface.length; i += 2) {
      const cIdx = surface[i]
      const cx = cIdx % cw, rem = (cIdx - cx) / cw, cz = rem % cd, cy = (rem - cz) / cd
      let hit = false
      for (let dy = -1; dy <= 0 && !hit; dy++) {
        const yy = cy + dy
        if (yy < 0 || yy >= h) continue
        for (let dz = -1; dz <= 0 && !hit; dz++) {
          const zz = cz + dz
          if (zz < 0 || zz >= d) continue
          for (let dx = -1; dx <= 0; dx++) {
            const xx = cx + dx
            if (xx >= 0 && xx < w) {
              const idx = (yy * d + zz) * w + xx
              if (packed ? (carvedMask[idx >> 3] & (1 << (idx & 7))) !== 0 : carvedMask[idx] !== 0) { hit = true; break }
            }
          }
        }
      }
      if (!hit) { out[n++] = cIdx; out[n++] = surface[i + 1] }
    }
    return out.slice(0, n)
  } finally {
    releaseBuffer(out.buffer)
  }
}

/**
 * Whether a driven thing rolls on car wheels this pass draws (and carves wells for): two or more feet and nothing
 * keeping it upright. A thing kept upright balances (`upright > 0`): legs (`steer` 0) or a two-wheeler, the
 * scooter and the moped, whose two centerline physics feet are not car wheels. Those keep their own sculpted wheels (#333).
 */
export const rollsOnCarWheels = (motor: Pick<Motor, 'feet' | 'upright'>, controls: string = 'drive') =>
  controls === 'drive' && motor.feet.length >= 2 && motor.upright === 0

/**
 * Visits each cell of a look that lies in one of a mesh car's tyre cylinders (#584), the cylinders this pass draws its
 * wheels in (`profile`, the record's `heroWheels`, about `motor.feet`' hubs along the car). `share` is the cell's
 * distance from the hub over the tyre's radius, `angle` its angle round the hub (radians). The one owner of which cells a wheel takes: the bake fills them
 * (`fillTyres`) and a woken car empties them (`stripTyres`) before its arches are carved.
 */
function eachTyreCell(
  size: readonly [number, number, number], per: number, low: readonly [number, number, number],
  motor: Pick<Motor, 'feet' | 'front'>, profile: WheelProfile, visit: (idx: number, share: number, angle: number) => void,
): void {
  const [w, h, d] = size
  const alongX = (motor.front & 3) < 2
  profile.feet.forEach((p, i) => {
    const foot = motor.feet[i]
    if (!foot) return
    const hub = alongX ? foot.at[0] : foot.at[2]
    const lowA = alongX ? low[0] : low[2], lowL = alongX ? low[2] : low[0]
    const a0 = Math.max(0, Math.floor((hub - p.radius - lowA) * per)), a1 = Math.min((alongX ? w : d) - 1, Math.ceil((hub + p.radius - lowA) * per))
    const l0 = Math.max(0, Math.floor((p.centerLat - p.width / 2 - lowL) * per)), l1 = Math.min((alongX ? d : w) - 1, Math.ceil((p.centerLat + p.width / 2 - lowL) * per))
    const y0 = Math.max(0, Math.floor((p.restHubY - p.radius - low[1]) * per)), y1 = Math.min(h - 1, Math.ceil((p.restHubY + p.radius - low[1]) * per))
    for (let y = y0; y <= y1; y++) {
      const up = (y + 0.5) / per + low[1] - p.restHubY
      for (let l = l0; l <= l1; l++) {
        if (Math.abs((l + 0.5) / per + lowL - p.centerLat) > p.width / 2) continue
        for (let a = a0; a <= a1; a++) {
          const da = (a + 0.5) / per + lowA - hub, r = Math.hypot(da, up)
          if (r > p.radius) continue
          visit(alongX ? (y * d + l) * w + a : (y * d + a) * w + l, r / p.radius, Math.atan2(up, da))
        }
      }
    }
  })
}

/**
 * Whether a cell of a wheel's rim disc (`share` of the tyre's radius, at `angle`) is metal: the hub, the lip and the
 * spokes as `look` draws them (`spokes`, `paired` arms 0.24 rad either side of each), the gaps between them dark. A
 * disc all of the rim's colour reads as a toy's hubcap (#584).
 */
export function rimMetal(share: number, angle: number, rimShare: number, look: Pick<WheelLook, 'spokes' | 'paired'> = {}): boolean {
  if (share <= rimShare * 0.28 || share >= rimShare * 0.86) return true
  const spokes = look.spokes ?? 5, step = (2 * Math.PI) / spokes
  // A spoke about 7 cm wide on a 25 cm rim: its half angle at this radius, never under a cell's worth.
  const half = Math.max(0.09, 0.075 / share)
  const off = (x: number) => { const m = ((x % step) + step) % step; return Math.min(m, step - m) }
  return look.paired ? Math.min(off(angle - 0.12), off(angle + 0.12)) < half * 0.6 : off(angle) < half
}

/**
 * Fills a mesh car's empty tyre cylinders in a look with `tyre` cells, and the inner `rim` share of each radius with
 * `rim` cells where it is metal (`rimMetal`), the rest `tyre`-dark (#584). A mesh car's arches are baked empty, for the
 * wheels this pass draws; but a parked car before it wakes, a traffic car and a garage portrait are drawn from its
 * looks alone, and without these they float. Only empty cells are filled. Returns how many it filled.
 */
export function fillTyres(
  kinds: Uint16Array, size: readonly [number, number, number], per: number, low: readonly [number, number, number],
  motor: Pick<Motor, 'feet' | 'front'>, profile: WheelProfile, tyre: number, rim: number, rimShare: number,
  look: Pick<WheelLook, 'spokes' | 'paired'> = {},
): number {
  let n = 0
  eachTyreCell(size, per, low, motor, profile, (idx, share, angle) => {
    if (kinds[idx]) return
    kinds[idx] = share <= rimShare && rimMetal(share, angle, rimShare, look) ? rim : tyre
    n++
  })
  return n
}

/**
 * A copy of a mesh car's look with every cell in its drawn wheels' cylinders emptied (#584): what a woken car is
 * carved from, so its tyres are drawn once, by this pass, and its arches are carved as they were before the bake
 * filled them (`fillTyres`). The look itself (shared with the parked car and the street) is never changed.
 */
export function stripTyres(
  kinds: Uint16Array, size: readonly [number, number, number], per: number, low: readonly [number, number, number],
  motor: Pick<Motor, 'feet' | 'front'>, profile: WheelProfile,
): Uint16Array {
  const out = kinds.slice()
  eachTyreCell(size, per, low, motor, profile, (idx) => { out[idx] = 0 })
  return out
}

/**
 * Carves static baked wheel voxels out of a drivable vehicle's outer `fine` look so animated 3D wheels
 * steer, spin, and compress cleanly inside the wheel arches with zero z-fighting or double-wheel clipping.
 * Returns a cached copy (never mutates the source buffer used by parked street cars or ghosts).
 */
export function carveWheelWells(
  kinds: Uint16Array,
  size: readonly [number, number, number],
  per: number,
  low: readonly [number, number, number],
  motor: Motor,
  thingSize: readonly [number, number, number],
  surface?: Uint32Array | null,
): { kinds: Uint16Array; profile: WheelProfile; surface?: Uint32Array<ArrayBuffer> } | null {
  if (!rollsOnCarWheels(motor)) return null
  // Only carve the full outside shell part, never an interior cabin sub-part.
  const spanX = size[0] / per, spanZ = size[2] / per
  if (spanX < thingSize[0] * 0.72 || spanZ < thingSize[2] * 0.72) return null

  const hit = carvedCache.get(kinds)
  if (hit) {
    return {
      kinds: hit.kinds,
      profile: hit.profile,
      ...(surface && surface.length ? { surface: filterCarvedSurface(surface, size, hit.carvedMask) } : {}),
    }
  }

  const [w, h, d] = size
  const alongX = motor.front < 2
  const out = kinds.slice()
  // Record which air cells were shut inside the watertight car shell before carving so we can seal the back of each
  // carved wheel-well arch with matte-black fender liner and keep `facesWithSmooth` outside-air flood out of the cabin/doors.
  const origOutside = outsideAir(kinds, size)
  // Pack carved cells as a 1-bit mask (8x smaller than Uint8Array, ~0.6 MB vs ~4.8 MB for fine car looks, #544).
  const carvedMask = new Uint8Array((out.length + 7) >> 3)
  const isCarvedCell = (idx: number) => (carvedMask[idx >> 3] & (1 << (idx & 7))) !== 0
  const markCarvedCell = (idx: number) => { carvedMask[idx >> 3] |= 1 << (idx & 7) }
  const minReach = Math.min(...motor.feet.map((f) => f.reach))
  const feetProfile: FootProfile[] = []
  try {

  // Detect dominant saturated hue of painted body panels so carving never bites into painted fenders.
  const hueCounts = new Int32Array(24)
  for (let i = 0; i < kinds.length; i += 4) {
    const k = kinds[i]
    const col = (k >> 8) & 255
    if (k && (k & 15) === 12 && col >= 16) hueCounts[Math.floor((col - 16) / 10) % 24]++
  }
  let bodyHue = -1, bestHueCount = 20
  for (let hu = 0; hu < 24; hu++) if (hueCounts[hu] > bestHueCount) { bestHueCount = hueCounts[hu]; bodyHue = hu }
  const isPaint = (k: number) => {
    if (bodyHue < 0) return false
    const col = (k >> 8) & 255
    if (col < 16) return false
    const hu = Math.floor((col - 16) / 10) % 24
    const diff = Math.abs(hu - bodyHue)
    return Math.min(diff, 24 - diff) <= 1
  }

  for (const foot of motor.feet) {
    const fAlong = alongX ? foot.at[0] : foot.at[2]
    const fLat = alongX ? foot.at[2] : foot.at[0]
    const latSpan = alongX ? thingSize[2] : thingSize[0]
    const sideLow = fLat < latSpan * 0.5

    // 1. Measure lowest occupied voxel (bottom of baked tire) and outermost lateral face near this foot.
    let minY = Infinity
    const aMin = Math.max(0, Math.floor((fAlong - 2.2 - (alongX ? low[0] : low[2])) * per))
    const aMax = Math.min((alongX ? w : d) - 1, Math.ceil((fAlong + 2.2 - (alongX ? low[0] : low[2])) * per))
    const lMin = Math.max(0, Math.floor((fLat - 3.0 - (alongX ? low[2] : low[0])) * per))
    const lMax = Math.min((alongX ? d : w) - 1, Math.ceil((fLat + 3.0 - (alongX ? low[2] : low[0])) * per))

    for (let y = 0; y < h; y++) {
      let found = false
      for (let l = lMin; l <= lMax && !found; l++) {
        for (let a = aMin; a <= aMax; a++) {
          const x = alongX ? a : l, z = alongX ? l : a
          if (kinds[(y * d + z) * w + x]) {
            minY = y / per + low[1]
            found = true
            break
          }
        }
      }
      if (found) break
    }
    if (!Number.isFinite(minY)) minY = low[1]

    // Outermost lateral face in the lower tire band [minY, minY + 3.0].
    let outerLat = sideLow ? Infinity : -Infinity
    const yScanHi = Math.min(h - 1, Math.ceil((minY + 3.0 - low[1]) * per))
    const yScanLo = Math.max(0, Math.floor((minY - low[1]) * per))
    for (let y = yScanLo; y <= yScanHi; y++) {
      for (let l = lMin; l <= lMax; l++) {
        for (let a = aMin; a <= aMax; a++) {
          const x = alongX ? a : l, z = alongX ? l : a
          if (!kinds[(y * d + z) * w + x]) continue
          const latPos = (l + (sideLow ? 0 : 1)) / per + (alongX ? low[2] : low[0])
          if (sideLow) outerLat = Math.min(outerLat, latPos)
          else outerLat = Math.max(outerLat, latPos)
        }
      }
    }
    if (!Number.isFinite(outerLat)) outerLat = sideLow ? 0 : latSpan

    // Measure baked rubber tire height (ROOFING dark grey >= 13) near this foot so cars with low foot mounts
    // (such as the Marconi 3 saloon & Richter K3 SUV) receive properly proportioned wheels that fill their real arches.
    let tyreTopY = minY
    const tLat0 = Math.max(0, Math.floor(((sideLow ? outerLat : outerLat - 1.4) - (alongX ? low[2] : low[0])) * per))
    const tLat1 = Math.min((alongX ? d : w) - 1, Math.ceil(((sideLow ? outerLat + 1.4 : outerLat) - (alongX ? low[2] : low[0])) * per))
    const tAlong0 = Math.max(0, Math.floor((fAlong - 1.2 - (alongX ? low[0] : low[2])) * per))
    const tAlong1 = Math.min((alongX ? w : d) - 1, Math.ceil((fAlong + 1.2 - (alongX ? low[0] : low[2])) * per))
    const tYMax = Math.min(h - 1, Math.ceil((minY + 9.2 - low[1]) * per))
    for (let y = yScanLo; y <= tYMax; y++) {
      let sawTyre = false
      for (let l = tLat0; l <= tLat1 && !sawTyre; l++) {
        for (let a = tAlong0; a <= tAlong1; a++) {
          const x = alongX ? a : l, z = alongX ? l : a
          const vk = kinds[(y * d + z) * w + x]
          if (vk && (vk & 15) === 14 && ((vk >> 8) & 255) >= 13) { sawTyre = true; break }
        }
      }
      if (sawTyre) tyreTopY = (y + 1) / per + low[1]
      else if (tyreTopY > minY + 3.0) break
    }
    const bakedR = tyreTopY > minY + 5.6 ? (tyreTopY - minY) * 0.47 : 0

    // 2. Derive universal wheel radius & width matching fineCar, SF saloons, SUVs, vans, and trucks.
    const baseMinY = Math.floor(minY)
    const maxCarR = thingSize[1] >= 16 ? 3.80 : 3.48
    const fitR = Math.max(foot.at[1] - baseMinY + 0.12, bakedR)
    const radius = thingSize[1] >= 22
      ? Math.min(4.7, Math.max(3.2, thingSize[1] * 0.135))
      : Math.max(2.9, Math.min(maxCarR, Math.min(fitR, minReach * 0.67)))
    const width = Math.max(2.2, Math.min(3.2, radius * 0.74))
    const centerLat = sideLow ? outerLat + width * 0.5 - 0.06 : outerLat - width * 0.5 + 0.06
    const restHubY = baseMinY + radius

    // 3. Carve the static tire & hub cylinder cleanly out of the outside look.
    const carveR = radius + 0.20
    const carveDepth = width + 0.25
    const latLo = sideLow ? outerLat - 0.25 : outerLat - carveDepth
    const latHi = sideLow ? outerLat + carveDepth : outerLat + 0.25
    const cx = fAlong
    const cy = restHubY

    const ca0 = Math.max(0, Math.floor((cx - carveR - 0.4 - (alongX ? low[0] : low[2])) * per))
    const ca1 = Math.min((alongX ? w : d) - 1, Math.ceil((cx + carveR + 0.4 - (alongX ? low[0] : low[2])) * per))
    const cl0 = Math.max(0, Math.floor((latLo - (alongX ? low[2] : low[0])) * per))
    const cl1 = Math.min((alongX ? d : w) - 1, Math.ceil((latHi - (alongX ? low[2] : low[0])) * per))
    const cy0 = Math.max(0, Math.floor((baseMinY - 0.2 - low[1]) * per))
    const cy1 = Math.min(h - 1, Math.ceil((cy + carveR + 0.25 - low[1]) * per))

    for (let y = cy0; y <= cy1; y++) {
      const by = (y + 0.5) / per + low[1]
      const dy = by - cy
      for (let l = cl0; l <= cl1; l++) {
        for (let a = ca0; a <= ca1; a++) {
          const ba = (a + 0.5) / per + (alongX ? low[0] : low[2])
          const r = Math.hypot(ba - cx, dy)
          // On painted cars (bodyHue >= 0), carve non-paint tire voxels generously so no jagged crescent remains in the arch;
          // on greyscale cars (bodyHue < 0), keep a tight top boundary so dark fender flares remain intact.
          const lim = dy > radius * 0.45 ? (bodyHue >= 0 ? carveR : radius + 0.05) : dy > 0 ? carveR : carveR + 0.14
          if (r > lim) continue
          const x = alongX ? a : l, z = alongX ? l : a
          const idx = (y * d + z) * w + x
          const k = out[idx]
          if (!k) {
            // Air that was outside already (a baked car's arch gap, #262) is not carved: the painted fender lip and
            // arch cladding round it keep their baked true surface, and with it their detail picture. Marked, every
            // corner touching the gap lost its smooth word and the lip was drawn as a stair of bare paint cells.
            if (!origOutside[idx]) markCarvedCell(idx)
            continue
          }
          // Preserve painted fender skin all around the arch so carving never bites a stair-step into the body (#61).
          if (r > radius - 0.15 && isPaint(k)) continue
          out[idx] = 0
          markCarvedCell(idx)
        }
      }
    }

    // Line exposed recessed wheel-well walls with dark matte liner (#61) so no bright painted inner bulkhead peeks out behind the bent fender.
    const LINER = 14 | ((1 + 13) << 8)
    const linerDepth = width + 1.0
    const ll0 = Math.max(0, Math.floor(((sideLow ? outerLat + width * 0.65 : outerLat - linerDepth) - (alongX ? low[2] : low[0])) * per))
    const ll1 = Math.min((alongX ? d : w) - 1, Math.ceil(((sideLow ? outerLat + linerDepth : outerLat - width * 0.65) - (alongX ? low[2] : low[0])) * per))
    const outStep = sideLow ? -1 : 1
    for (let y = cy0; y <= cy1; y++) {
      const by = (y + 0.5) / per + low[1]
      const dy = by - cy
      for (let l = ll0; l <= ll1; l++) {
        const bLat = (l + 0.5) / per + (alongX ? low[2] : low[0])
        const distIn = sideLow ? bLat - outerLat : outerLat - bLat
        if (distIn < width * 0.65) continue
        const lOut = l + outStep
        if (lOut < 0 || lOut >= (alongX ? d : w)) continue
        for (let a = ca0; a <= ca1; a++) {
          const ba = (a + 0.5) / per + (alongX ? low[0] : low[2])
          if (Math.hypot(ba - cx, dy) > carveR + 0.2) continue
          const x = alongX ? a : l, z = alongX ? l : a
          const idx = (y * d + z) * w + x
          const k = out[idx]
          if (!k) continue
          const mat = k & 15
          if (mat === 11 || mat === 15) continue
          const ox = alongX ? a : lOut, oz = alongX ? lOut : a
          if (!out[(y * d + oz) * w + ox]) out[idx] = LINER
        }
      }
    }

    // Seal every shut-interior air cell directly bordering the carved wheel-well cylinder with dark matte fender liner
    // so outside air cannot flood through the wheel arch into hollow doors, hood, or cabin and bend smooth panel normals.
    const sa0 = Math.max(0, ca0 - 1), sa1 = Math.min((alongX ? w : d) - 1, ca1 + 1)
    const sl0 = Math.max(0, cl0 - 1), sl1 = Math.min((alongX ? d : w) - 1, cl1 + 1)
    const sy0 = Math.max(0, cy0 - 1), sy1 = Math.min(h - 1, cy1 + 1)
    for (let y = sy0; y <= sy1; y++) {
      for (let l = sl0; l <= sl1; l++) {
        for (let a = sa0; a <= sa1; a++) {
          const x = alongX ? a : l, z = alongX ? l : a
          const idx = (y * d + z) * w + x
          if (isCarvedCell(idx) || out[idx] || origOutside[idx]) continue
          if (
            (x > 0 && isCarvedCell(idx - 1))
            || (x + 1 < w && isCarvedCell(idx + 1))
            || (z > 0 && isCarvedCell(idx - w))
            || (z + 1 < d && isCarvedCell(idx + w))
            || (y > 0 && isCarvedCell(idx - w * d))
            || (y + 1 < h && isCarvedCell(idx + w * d))
          ) {
            out[idx] = LINER
          }
        }
      }
    }

    feetProfile.push({
      centerLat,
      restHubY,
      minY,
      maxBump: Math.min(0.85, radius * 0.24),
      radius,
      width,
    })
  }
  } finally {
    releaseBuffer(origOutside.buffer)
  }

  const cached = { kinds: out, profile: { feet: feetProfile }, carvedMask }
  carvedCache.set(kinds, cached)
  return {
    kinds: out,
    profile: cached.profile,
    ...(surface && surface.length ? { surface: filterCarvedSurface(surface, size, carvedMask) } : {}),
  }
}

// ── Runtime Per-Vehicle Wheel State & Instanced WebGPU Pass ─────────────────

/** Physics-reported steering angles (radians) keyed by living body id, pushed from `LIVE` records in `living.ts` (#333). */
const reportedSteer = new Map<number, number>()

/** Records the physics core's steering angle (radians) for a rolling vehicle id. */
export function setVehicleSteer(id: number, rad: number): void {
  if (Number.isFinite(rad)) reportedSteer.set(id, rad)
}

/** Clears cached physics steering angles (one vehicle id, or all when omitted). */
export function clearVehicleSteer(id?: number): void {
  if (id === undefined) reportedSteer.clear()
  else reportedSteer.delete(id)
}

interface VehicleState {
  prevPos: [number, number, number] | null
  deformState?: DeformState
  deformRev: number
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
    init: boolean
    prevWorld: [number, number, number]
    prevAx: [number, number, number]
    prevAy: [number, number, number]
    prevAz: [number, number, number]
    prevInit: boolean
  }[]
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
  mesh: { buf: GPUBuffer; count: number; order: number }
  state: VehicleState['wheels'][number]
}

export async function wheels(device: GPUDevice, format: GPUTextureFormat, localLightsBuffer: GPUBuffer, tubeLightsBuffer?: GPUBuffer): Promise<Wheels> {
  const module = await shader(device, 'wheels', CODE)
  // One mesh a look of wheel (the stock one, and each vehicle's own that it asks for), made the first time it is seen.
  const meshes = new Map<string, { buf: GPUBuffer; count: number; order: number }>()
  // A baked rim centre is keyed by identity, so its base64 payload is never stringified per frame.
  const rimKeys = new WeakMap<object, number>()
  let rimCount = 0
  const keyOf = (look?: WheelLook) => {
    if (!look) return ''
    const { rimMesh, ...rest } = look
    if (!rimMesh) return JSON.stringify(rest)
    let rim = rimKeys.get(rimMesh)
    if (rim === undefined) rimKeys.set(rimMesh, rim = ++rimCount)
    return `${JSON.stringify(rest)}#rim${rim}`
  }
  const meshOf = (look?: WheelLook) => {
    const key = keyOf(look)
    let m = meshes.get(key)
    if (!m) {
      const mesh = buildWheelMesh(look)
      const buf = device.createBuffer({ size: mesh.byteLength, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST })
      device.queue.writeBuffer(buf, 0, mesh)
      m = { buf, count: mesh.length / VERT_FLOATS, order: meshes.size }
      meshes.set(key, m)
    }
    return m
  }
  meshOf()
  /** The wheels drawn last, a run of instances for each mesh. */
  const runs: { mesh: { buf: GPUBuffer; count: number; order: number }; first: number; count: number }[] = []

  const bindLayout = device.createBindGroupLayout({
    entries: [
      { binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: {} },
      { binding: 1, visibility: GPUShaderStage.FRAGMENT, buffer: {} },
      { binding: 2, visibility: GPUShaderStage.FRAGMENT, buffer: {} },
    ],
  })
  const pipelineLayout = device.createPipelineLayout({ bindGroupLayouts: [bindLayout] })
  const vertexState: GPUVertexState = {
    module,
    entryPoint: 'vs',
    buffers: [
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
    ],
  }
  const wheelColour = (targetFormat: GPUTextureFormat): GPURenderPipelineDescriptor => ({
    label: 'wheels',
    layout: pipelineLayout,
    vertex: vertexState,
    fragment: { module, entryPoint: 'fs', targets: [{ format: targetFormat }] },
    primitive: { topology: 'triangle-list', cullMode: 'none' },
    depthStencil: { format: 'depth24plus', depthWriteEnabled: true, depthCompare: 'less' },
  })
  const [pipeline, pipelineVel] = await Promise.all([
    device.createRenderPipelineAsync(wheelColour(format)),
    device.createRenderPipelineAsync({
      label: 'wheels-vel',
      layout: pipelineLayout,
      vertex: vertexState,
      fragment: { module, entryPoint: 'fs_vel', targets: [{ format }, { format: VELOCITY_FORMAT }] },
      primitive: { topology: 'triangle-list', cullMode: 'none' },
      depthStencil: { format: 'depth24plus', depthWriteEnabled: true, depthCompare: 'less' },
    }),
  ])

  const instBuf = device.createBuffer({ size: MAX_WHEELS * INST_FLOATS * 4, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST })
  const uniforms = device.createBuffer({ size: 160, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
  const fallbackTubes = tubeLightsBuffer ?? device.createBuffer({ label: 'wheels-tubes-fallback', size: TUBE_LIGHTS_BYTES, usage: GPUBufferUsage.UNIFORM })
  const bind = device.createBindGroup({ layout: bindLayout, entries: [{ binding: 0, resource: { buffer: uniforms } }, { binding: 1, resource: { buffer: localLightsBuffer } }, { binding: 2, resource: { buffer: fallbackTubes } }] })

  const instData = new Float32Array(new ArrayBuffer(MAX_WHEELS * INST_FLOATS * 4))
  const uniformData = new Float32Array(new ArrayBuffer(160))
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
  const debugView = new Map<number, { steer: number; wheels: readonly WheelDebug[] }>()
  const active: ActiveWheel[] = []
  let sun: [number, number, number] = [0.52, 0.62, 0.59]
  let sunLen = Math.hypot(sun[0], sun[1], sun[2])
  let day = 1
  let sunDay = 1
  let tick = 0
  let lastCount = 0
  let preparedWriteVel = false
  let alphaPipeline: GPURenderPipeline | undefined
  let preparedAlpha = false
  /** Where the eye was when the wheels were last drawn (cells): the nearest vehicles get wheels first. */
  let lastEye: [number, number, number] | null = null

  const self: Wheels = {
    get count() { return lastCount },
    get state() { return debugView },
    light(from, isDay, direct = 1) {
      sun = [from[0], from[1], from[2]]
      sunLen = Math.hypot(sun[0], sun[1], sun[2]) || 1
      day = isDay
      sunDay = isDay * direct
    },
    clear() {
      states.clear()
      debugView.clear()
      clearVehicleSteer()
      active.length = 0
      lastCount = 0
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
            prevPos: [v.pos[0], v.pos[1], v.pos[2]],
            deformState: undefined,
            deformRev: -1,
            wheels: v.feet.map(() => ({
              roll: 0, susp: 0, heat: 0, steer: 0, offset: [0, 0, 0] as [number, number, number],
              camber: 0, toe: 0, tilt: 0, detached: false, init: false,
              prevWorld: [0, 0, 0] as [number, number, number],
              prevAx: [1, 0, 0] as [number, number, number],
              prevAy: [0, 1, 0] as [number, number, number],
              prevAz: [0, 0, 1] as [number, number, number],
              prevInit: false,
            })),
            lastSeen: tick,
          }
          states.set(v.id, st)
          debugView.set(v.id, { steer: 0, wheels: st.wheels })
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
        if (movedDist > 50) for (const ws of st.wheels) { ws.init = false; ws.prevInit = false }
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
        const brake = v.brake ?? 0
        const handbrake = v.handbrake ?? false
        const slip = v.slip ?? 0
        const burnout = v.burnout ?? 0
        const pinned = v.pinned ?? false
        const decel = v.decel ?? 0

        // Use the physics core's reported steering angle (radians) directly; fall back to steerInput * steerLimit
        // only when a standalone caller did not supply core telemetry (#333).
        const coreSteer = v.steerRad !== undefined ? v.steerRad : reportedSteer.get(v.id)
        const steerLimit = v.steerLimit > 0 ? v.steerLimit : 0.55
        const maxSteer = steerLimit * 1.1
        const steerScale = calm ? 0.55 : 1.0
        const rawSteer = coreSteer !== undefined && Number.isFinite(coreSteer)
          ? coreSteer
          : (v.steerInput ?? 0) * steerLimit
        const targetSteer = Math.max(-maxSteer, Math.min(maxSteer, rawSteer * steerScale))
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
          const hasDeform = !!(v.deform && v.deform.dentCount > 0 && v.fineLow && v.finePer)
          const deformDirty = hasDeform ? (st.deformState !== v.deform || st.deformRev !== v.deform!.revision) : (st.deformRev !== -1)
          let bendX = 0, bendY = 0, bendZ = 0, camber = 0, toe = 0
          if (hasDeform && deformDirty) {
            const per = v.finePer!
            const flx = (hx - v.fineLow![0]) * per
            const fly = (restHubY - v.fineLow![1]) * per
            const flz = (hz - v.fineLow![2]) * per
            const longSign = (v.front & 1) === 0 ? 1 : -1
            const latAxis = alongX ? 2 : 0
            const longAxis = alongX ? 0 : 2
            const latOff = outLocalLat * width * 0.45 * per
            const longOff = longSign * radius * 0.70 * per
            const sample = (dLong: number, dUp: number, dLat: number): [number, number, number] => {
              const px = flx + (alongX ? dLong : dLat)
              const py = fly + dUp
              const pz = flz + (alongX ? dLat : dLong)
              const res = deformPointCpu([px, py, pz], [0, 1, 0], v.deform)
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
            const cornerIdx = (foot.steers ? 0 : 2) + (sideSign > 0 ? 1 : 0)
            const cDmg = v.deform!.cornerDamage[cornerIdx] ?? 0
            if (cDmg > 0.45) {
              const cd = Math.min(1, (cDmg - 0.45) / 0.55)
              rawCamber = Math.max(rawCamber, 0.14 + 0.04 * cd)
              rawToe += sideSign * (0.05 + 0.04 * cd)
              longShift -= longSign * (0.12 + 0.10 * cd)
              latShift -= 0.14 + 0.08 * cd
              vertShift += 0.08 + 0.06 * cd
            }
            bendX = alongX ? longShift : latShift * outLocalLat
            bendY = vertShift
            bendZ = alongX ? latShift * outLocalLat : longShift
            camber = Math.max(-0.34, Math.min(0.34, rawCamber))
            toe = Math.max(-0.30, Math.min(0.30, rawToe))
            ws.offset[0] = bendX; ws.offset[1] = bendY; ws.offset[2] = bendZ
            ws.camber = camber; ws.toe = toe
            ws.tilt = Math.hypot(camber, toe)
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
          const rayY = restW[1] + Math.max(2.5, radius * 0.9)
          const footSpan = Math.min(2.4, radius * 0.55)
          const gC = groundUnder(restW[0], rayY, restW[2])
          const gF = groundUnder(restW[0] + bodyFwd[0] * footSpan, rayY, restW[2] + bodyFwd[2] * footSpan)
          const gB = groundUnder(restW[0] - bodyFwd[0] * footSpan, rayY, restW[2] - bodyFwd[2] * footSpan)
          const groundY = Math.max(gC, Math.min(gC + 0.45, Math.max(gF, gB)))
          const minDroop = -Math.min(4.8, Math.max(4.2, foot.reach * 0.82))
          const rawDelta = (groundY + radius + 0.04 - restW[1]) / Math.max(0.35, bodyUp[1])
          const clampedDelta = Math.max(minDroop, Math.min(maxBump, rawDelta))
          if (!ws.init) {
            ws.susp = clampedDelta
            ws.init = true
          } else if (calm) {
            ws.susp += (Math.max(-4.5, Math.min(0.45, clampedDelta)) - ws.susp) * Math.min(1, clampedDt * 8)
          } else {
            const dampRate = clampedDelta > ws.susp ? 24 : 14
            ws.susp += (clampedDelta - ws.susp) * Math.min(1, clampedDt * dampRate)
          }

          // Roll integration: road speed + rear burnout/drift wheelspin + handbrake rear lockup.
          // During a burnout the core pins front steering brakes and spins only the rear wheels (#333).
          let omega = fwdSpeed / Math.max(1.5, radius)
          if (pinned && foot.steers) {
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

          // Brake rotor thermal heating under sustained hard braking (front biased; rear also heats on handbrake).
          const absSpd = Math.abs(fwdSpeed)
          const spdFactor = Math.max(0, Math.min(1, (absSpd - 8) / 55))
          const hardDecel = decel > 22 ? Math.min(1, (decel - 18) / 80) : 0
          const serviceBrake = Math.max(brake, hardDecel) * spdFactor * (foot.steers ? 1.0 : 0.8)
          const rearDrag = !foot.steers && handbrake ? spdFactor * 0.95 : 0
          const heatInput = Math.max(serviceBrake, rearDrag)
          if (heatInput > 0.06) {
            const heatRate = (calm ? 0.75 : 1.55) * heatInput
            ws.heat = Math.min(1, ws.heat + heatRate * clampedDt)
          } else {
            const coolRate = 0.14 + Math.min(0.18, absSpd * 0.001)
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
          const wheelSteer = (foot.steers ? targetSteer : 0) + toe + wreckToe
          ws.steer = wheelSteer
          const cs = Math.cos(wheelSteer), sn = Math.sin(wheelSteer)
          const ax: [number, number, number] = [
            (bodyFwd[0] * cs + bodyRight[0] * sn) * axScale,
            (bodyFwd[1] * cs + bodyRight[1] * sn) * axScale,
            (bodyFwd[2] * cs + bodyRight[2] * sn) * axScale,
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
            roll: ws.roll,
            heat: isWrecked ? -1.0 : ws.heat,
            mesh: meshOf(v.look),
            state: ws,
          })
        }
        const hasDeform = !!(v.deform && v.deform.dentCount > 0 && v.fineLow && v.finePer)
        st.deformState = hasDeform ? v.deform : undefined
        st.deformRev = hasDeform ? v.deform!.revision : -1
      }

      // Drop stale vehicle state entries once a vehicle breaks or vanishes.
      for (const [id, st] of states) {
        if (st.lastSeen !== tick) {
          states.delete(id)
          debugView.delete(id)
        }
      }
    },
    prepare(to, view, temporal, advanceHistory = true) {
      preparedAlpha = format !== 'rgba16float' && to.format === 'rgba16float'
      if (preparedAlpha) alphaPipeline ??= device.createRenderPipeline(wheelColour('rgba16float'))
      preparedWriteVel = Boolean(temporal?.writeVelocity)
      if (!active.length) {
        lastCount = 0
        return false
      }
      const ex = view.eye[0], ey = view.eye[1], ez = view.eye[2]
      if (advanceHistory) lastEye = [ex, ey, ez]
      const fx = view.forward[0], fy = view.forward[1], fz = view.forward[2]
      const ax0 = Math.floor(ex / 64) * 64
      const ay0 = Math.floor(ey / 64) * 64
      const az0 = Math.floor(ez / 64) * 64

      let n = 0
      runs.length = 0
      // Grouped by mesh, so each look of wheel is one draw (in place, and only when more than one look is about).
      if (meshes.size > 1) active.sort((a, b) => a.mesh.order - b.mesh.order)
      for (let i = 0; i < active.length; i++) {
        const w = active[i]
        const dx = w.world[0] - ex, dy = w.world[1] - ey, dz = w.world[2] - ez
        // Distance & behind-camera frustum cull: zero GPU work when no drivable vehicle is in view.
        const dist2 = dx * dx + dy * dy + dz * dz
        if (dist2 > 2600 * 2600) continue
        if (dx * fx + dy * fy + dz * fz < -w.radius * 3) continue

        const ws = w.state
        const pdx = w.world[0] - ws.prevWorld[0], pdy = w.world[1] - ws.prevWorld[1], pdz = w.world[2] - ws.prevWorld[2]
        const objValid = ws.prevInit && (pdx * pdx + pdy * pdy + pdz * pdz) <= 200 * 200
        const pw = objValid ? ws.prevWorld : w.world
        const pax = objValid ? ws.prevAx : w.ax
        const pay = objValid ? ws.prevAy : w.ay
        const paz = objValid ? ws.prevAz : w.az

        const o = n * INST_FLOATS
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
        instData[o + 23] = 0
        instData[o + 24] = pay[0]
        instData[o + 25] = pay[1]
        instData[o + 26] = pay[2]
        instData[o + 27] = 0
        instData[o + 28] = paz[0]
        instData[o + 29] = paz[1]
        instData[o + 30] = paz[2]
        instData[o + 31] = 0
        const last = runs[runs.length - 1]
        if (last && last.mesh === w.mesh) last.count++
        else runs.push({ mesh: w.mesh, first: n, count: 1 })
        n++
      }

      if (advanceHistory) for (let i = 0; i < active.length; i++) {
        const w = active[i]
        const ws = w.state
        ws.prevWorld[0] = w.world[0]; ws.prevWorld[1] = w.world[1]; ws.prevWorld[2] = w.world[2]
        ws.prevAx[0] = w.ax[0]; ws.prevAx[1] = w.ax[1]; ws.prevAx[2] = w.ax[2]
        ws.prevAy[0] = w.ay[0]; ws.prevAy[1] = w.ay[1]; ws.prevAy[2] = w.ay[2]
        ws.prevAz[0] = w.az[0]; ws.prevAz[1] = w.az[1]; ws.prevAz[2] = w.az[2]
        ws.prevInit = true
      }

      lastCount = n
      if (!n) return false

      const jx = temporal?.ndcJitter[0] ?? 0
      const jy = temporal?.ndcJitter[1] ?? 0
      const prevView = temporal?.prevView ?? null
      const hasPrevCam = prevView !== null
      uniformData.set([
        ex - ax0, ey - ay0, ez - az0, view.tanHalf,
        view.right[0], view.right[1], view.right[2], to.size[0] / to.size[1],
        view.up[0], view.up[1], view.up[2], day,
        fx, fy, fz, 0,
        sun[0] / sunLen, sun[1] / sunLen, sun[2] / sunLen, sunDay,
        jx, jy, hasPrevCam ? 1 : 0, 0,
      ])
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
      device.queue.writeBuffer(uniforms, 0, uniformData)
      device.queue.writeBuffer(instBuf, 0, instData, 0, n * INST_FLOATS)
      return true
    },
    record(pass) {
      if (!lastCount) return
      pass.setPipeline(preparedAlpha && alphaPipeline ? alphaPipeline : preparedWriteVel ? pipelineVel : pipeline)
      pass.setBindGroup(0, bind)
      pass.setVertexBuffer(1, instBuf)
      for (const r of runs) {
        pass.setVertexBuffer(0, r.mesh.buf)
        pass.draw(r.mesh.count, r.count, 0, r.first)
      }
    },
    draw(encoder, to, view, sharedPass) {
      if (!self.prepare(to, view)) return
      if (sharedPass) { self.record(sharedPass); return }
      const pass = encoder.beginRenderPass({
        colorAttachments: [{ view: to.color, loadOp: 'load', storeOp: 'store' }],
        depthStencilAttachment: { view: to.depth, depthLoadOp: 'load', depthStoreOp: 'store' },
      })
      pass.setViewport(0, 0, to.size[0], to.size[1], 0, 1)
      pass.setScissorRect(0, 0, to.size[0], to.size[1])
      self.record(pass)
      pass.end()
    },
  }
  return self
}
